"""Official MCP SDK transport with persistent, owned sessions.

One MCP session is kept per (Salesforce connection, endpoint) and reused across
requests, so a question costs one ``tools/call`` round trip instead of a TCP/TLS
handshake, ``initialize`` and ``tools/list`` every time. Tools are discovered
once per session and cached.

Credentials: the session's HTTP client resolves the connection's current access
token on every request (``ConnectionAuth``), so proactive refresh applies
transparently and a 401 triggers one forced refresh and a single resend. Tokens
never appear in state, errors or logs; sessions are identified by a hash.

Recovery: a broken session (transport failure, server-side expiry, idle drop) is
replaced and the operation retried once. Only failures a new session can fix are
retried; authentication, policy and read-timeout failures are not.

Tool-definition integrity: every call is checked against the cached discovery.
The cache is re-listed when a session is replaced, when the server announces
``tools/list_changed``, or once ``mcp_discovery_ttl_seconds`` has passed.
"""

import asyncio
import hashlib
from collections.abc import AsyncGenerator, AsyncIterator, Awaitable, Callable, Iterator
from dataclasses import dataclass, field
from datetime import timedelta
from enum import StrEnum
from time import monotonic
from typing import Any, TypeVar
from uuid import UUID

import anyio
import httpx
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client
from mcp.shared.exceptions import McpError
from mcp.types import (
    CONNECTION_CLOSED,
    CallToolResult,
    ServerNotification,
    Tool,
    ToolListChangedNotification,
)

from app.common.errors import (
    ApplicationError,
    AuthorizationError,
    FailureKind,
    SalesforceError,
    SalesforceTimeoutError,
)
from app.config.settings import Settings
from app.salesforce.connection_models import ConnectionRecord
from app.salesforce.connections import SalesforceConnectionService
from app.security.tenant import TenantContext

T = TypeVar("T")

# The SDK reports a 404 (server-side session expiry) with this positive code.
_SESSION_TERMINATED = 32600


class MCPState(StrEnum):
    IDLE = "idle"
    CONNECTING = "connecting"
    CONNECTED = "connected"
    RECONNECTING = "reconnecting"
    UNAVAILABLE = "unavailable"


class MCPUnavailable(SalesforceError):
    code = "mcp_unavailable"
    failure = FailureKind.MCP_TRANSPORT_FAILURE
    public_message = (
        "Salesforce MCP is unavailable. Check server "
        "activation, OAuth scopes and JWT access tokens."
    )


class MCPScopeRequired(MCPUnavailable):
    code = "mcp_scope_required"
    failure = FailureKind.AUTH_FAILURE
    public_message = (
        "Salesforce connected without Hosted MCP access. Add the mcp_api scope "
        "to the External Client App and reconnect Salesforce."
    )


class MCPJWTRequired(MCPUnavailable):
    code = "mcp_jwt_required"
    failure = FailureKind.AUTH_FAILURE
    public_message = (
        "Salesforce returned a legacy access token. In the External Client App, "
        "enable named-user JWT access tokens, then reconnect Salesforce."
    )


class MCPAuthFailure(MCPUnavailable):
    code = "mcp_auth_failure"
    failure = FailureKind.AUTH_FAILURE
    public_message = (
        "Salesforce rejected the access token and it could not be refreshed. Reconnect Salesforce."
    )


class MCPTransportFailure(MCPUnavailable):
    code = "mcp_transport_failure"
    failure = FailureKind.MCP_TRANSPORT_FAILURE
    public_message = "The Salesforce MCP session disconnected and could not be re-established."


class MCPInitializationFailure(MCPUnavailable):
    code = "mcp_initialization_failure"
    failure = FailureKind.MCP_INITIALIZATION_FAILURE
    public_message = (
        "Salesforce MCP could not start a session. Check that the MCP server is "
        "enabled for this org."
    )


class MCPToolFailure(MCPUnavailable):
    code = "mcp_tool_failure"
    failure = FailureKind.TOOL_FAILURE
    public_message = "Salesforce MCP rejected the tool request."


class MCPToolChanged(MCPUnavailable):
    code = "mcp_tool_changed"
    failure = FailureKind.TOOL_NOT_FOUND
    public_message = (
        "The Salesforce MCP tool is no longer offered in its reviewed form; "
        "tools will be rediscovered."
    )


class MCPTimeout(SalesforceTimeoutError):
    code = "mcp_timeout"
    failure = FailureKind.MCP_TIMEOUT
    public_message = "Salesforce MCP did not respond within the time budget."


_ERROR_FOR: dict[FailureKind, type[ApplicationError]] = {
    FailureKind.AUTH_FAILURE: MCPAuthFailure,
    FailureKind.MCP_TRANSPORT_FAILURE: MCPTransportFailure,
    FailureKind.MCP_TIMEOUT: MCPTimeout,
    FailureKind.MCP_INITIALIZATION_FAILURE: MCPInitializationFailure,
    FailureKind.TOOL_FAILURE: MCPToolFailure,
}


class BoundedStream(httpx.AsyncByteStream):
    def __init__(self, stream: httpx.AsyncByteStream, limit: int) -> None:
        self.stream, self.limit = stream, limit

    async def __aiter__(self) -> AsyncIterator[bytes]:
        size = 0
        async for chunk in self.stream:
            size += len(chunk)
            if size > self.limit:
                raise MCPUnavailable()
            yield chunk

    async def aclose(self) -> None:
        await self.stream.aclose()


class BoundedTransport(httpx.AsyncBaseTransport):
    def __init__(self, url: str, limit: int, inner: httpx.AsyncBaseTransport | None = None) -> None:
        self.url, self.limit = url, limit
        self.inner = inner or httpx.AsyncHTTPTransport(retries=0, trust_env=False)

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        # Even an SDK change cannot send the connection credential to another endpoint.
        if str(request.url) != self.url:
            raise AuthorizationError()
        response = await self.inner.handle_async_request(request)
        assert isinstance(response.stream, httpx.AsyncByteStream)
        response.stream = BoundedStream(response.stream, self.limit)
        return response

    async def aclose(self) -> None:
        await self.inner.aclose()


class ConnectionAuth(httpx.Auth):
    """Attach the connection's current access token to each MCP request.

    Resolution goes through the connection service, so ownership is re-checked
    on every request and a near-expiry token is refreshed before use. A 401 means
    Salesforce ended the token early: refresh once and resend once.
    """

    def __init__(
        self,
        connections: SalesforceConnectionService,
        context: TenantContext,
        connection_id: UUID,
    ) -> None:
        self.connections, self.context, self.connection_id = connections, context, connection_id

    async def async_auth_flow(
        self, request: httpx.Request
    ) -> AsyncGenerator[httpx.Request, httpx.Response]:
        record = await self.connections.get(self.context, self.connection_id)
        token = await self.connections.authorized_token(self.context, record)
        _require_jwt(token.access_token.get_secret_value())
        request.headers["Authorization"] = "Bearer " + token.access_token.get_secret_value()
        response = yield request
        if response.status_code == 401:
            token = await self.connections.force_refresh(self.context, record)
            _require_jwt(token.access_token.get_secret_value())
            request.headers["Authorization"] = "Bearer " + token.access_token.get_secret_value()
            yield request


def _require_jwt(token: str) -> None:
    if token.count(".") != 2:
        raise MCPJWTRequired()


class _Session:
    """One live MCP session, owned by a dedicated task.

    anyio cancel scopes inside the SDK transport must be exited by the task that
    entered them, so the transport and ``ClientSession`` contexts are entered and
    left here while callers share the session for requests.
    """

    def __init__(
        self,
        url: str,
        http: httpx.AsyncClient,
        read_timeout: float,
        on_tools_changed: Callable[[], None],
    ) -> None:
        self.url, self._http, self._read_timeout = url, http, read_timeout
        self._on_tools_changed = on_tools_changed
        self.session: ClientSession | None = None
        self.error: BaseException | None = None
        self.opened = asyncio.Event()
        self.ended = asyncio.Event()
        self._stop = asyncio.Event()
        self._session_id: Callable[[], str | None] = lambda: None
        self.used = monotonic()
        self.task = asyncio.create_task(self._own(), name="salesforce-mcp-session")

    async def _notified(self, message: Any) -> None:
        if isinstance(message, ServerNotification) and isinstance(
            message.root, ToolListChangedNotification
        ):
            self._on_tools_changed()

    async def _own(self) -> None:
        try:
            async with (
                self._http,
                streamable_http_client(self.url, http_client=self._http) as (read, write, sid),
                ClientSession(
                    read,
                    write,
                    read_timeout_seconds=timedelta(seconds=self._read_timeout),
                    message_handler=self._notified,
                ) as session,
            ):
                await session.initialize()
                self.session, self._session_id = session, sid
                self.opened.set()
                await self._stop.wait()
        except BaseException as error:  # noqa: BLE001 - kept for classification by callers
            if not self._stop.is_set():
                self.error = error
        finally:
            self.session = None
            self.opened.set()
            self.ended.set()

    @property
    def alive(self) -> bool:
        return self.session is not None and not self.ended.is_set()

    @property
    def fingerprint(self) -> str | None:
        """A short hash of the server session id; the id itself is never exposed."""
        value = self._session_id()
        return hashlib.sha256(value.encode()).hexdigest()[:12] if value else None

    async def close(self) -> None:
        self._stop.set()
        if not self.alive:
            # Still handshaking (or already ended): nothing to drain.
            self.task.cancel()
        done, _ = await asyncio.wait({self.task}, timeout=5)
        if not done:
            self.task.cancel()
            await asyncio.wait({self.task}, timeout=2)


@dataclass
class _Slot:
    state: MCPState = MCPState.IDLE
    session: _Session | None = None
    tools: tuple[Tool, ...] = ()
    listed_at: float = 0.0
    generation: int = 0
    failure: FailureKind | None = None
    failed_at: float = 0.0
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)


@dataclass(frozen=True)
class MCPSnapshot:
    """What status reporting may know about a session. No credentials."""

    state: MCPState
    tool_count: int
    generation: int
    failure: FailureKind | None
    session: str | None


class MCPConnectionManager:
    """Persistent, per-connection Salesforce Hosted MCP sessions."""

    IDLE_PING_SECONDS = 240.0
    RETRY_BACKOFF_SECONDS = 10.0

    def __init__(
        self,
        settings: Settings,
        connections: SalesforceConnectionService,
        transport_factory: Callable[[], httpx.AsyncBaseTransport] | None = None,
    ) -> None:
        self.settings, self.connections = settings, connections
        self.transport_factory = transport_factory
        self._slots: dict[tuple[UUID, str], _Slot] = {}
        self._warming: dict[tuple[UUID, str], asyncio.Task[None]] = {}

    # --- public API ---------------------------------------------------------

    async def discover(
        self, context: TenantContext, record: ConnectionRecord, url: str
    ) -> tuple[Tool, ...]:
        """Tools for this session, from cache when fresh."""

        async def cached(slot: _Slot, _: _Session) -> tuple[Tool, ...]:
            return slot.tools

        return await self._run(context, record, url, cached)

    async def call(
        self,
        context: TenantContext,
        record: ConnectionRecord,
        url: str,
        remote: Tool,
        arguments: dict[str, object],
        *,
        idempotent: bool = True,
    ) -> CallToolResult:
        async def operation(slot: _Slot, session: _Session) -> CallToolResult:
            # Never call a tool whose definition differs from the one the local
            # policy reviewed; the registry must be rebuilt from new discovery.
            same = [item for item in slot.tools if item.name == remote.name]
            if len(same) != 1 or same[0].model_dump() != remote.model_dump():
                raise MCPToolChanged()
            live = session.session
            if live is None:
                raise anyio.ClosedResourceError()
            return await live.call_tool(remote.name, arguments)

        return await self._run(context, record, url, operation, idempotent=idempotent)

    def snapshot(self, connection_id: UUID, url: str) -> MCPSnapshot:
        slot = self._slots.get((connection_id, url))
        if slot is None:
            return MCPSnapshot(MCPState.IDLE, 0, 0, None, None)
        state = slot.state
        session = slot.session
        if state is MCPState.CONNECTED and (session is None or not session.alive):
            # Dropped while idle: the next use (or warm()) reconnects.
            state = MCPState.RECONNECTING
        return MCPSnapshot(
            state,
            len(slot.tools),
            slot.generation,
            slot.failure,
            session.fingerprint if session and session.alive else None,
        )

    def cached_tool(self, connection_id: UUID, url: str, name: str) -> Tool | None:
        """A discovered definition from the session cache; no network."""
        slot = self._slots.get((connection_id, url))
        if slot is None:
            return None
        return next((tool for tool in slot.tools if tool.name == name), None)

    def warm(self, context: TenantContext, record: ConnectionRecord, url: str) -> None:
        """Start (re)connecting in the background; never blocks a status poll."""
        key = (record.connection_id, url)
        slot = self._slots.setdefault(key, _Slot())
        if slot.session is not None and slot.session.alive:
            return
        if key in self._warming or slot.lock.locked():
            return
        if (
            slot.state is MCPState.UNAVAILABLE
            and monotonic() - slot.failed_at < self.RETRY_BACKOFF_SECONDS
        ):
            return
        task = asyncio.create_task(self._warm(context, record, url))
        self._warming[key] = task
        task.add_done_callback(lambda _: self._warming.pop(key, None))

    async def health_check(self, connection_id: UUID, url: str) -> bool:
        slot = self._slots.get((connection_id, url))
        if slot is None or slot.session is None or not slot.session.alive:
            return False
        return await self._ping(slot.session)

    async def forget(self, connection_id: UUID) -> None:
        """Close every session for a connection, e.g. after disconnect."""
        for key in [key for key in self._slots if key[0] == connection_id]:
            slot = self._slots.pop(key)
            if slot.session is not None:
                await slot.session.close()

    async def close(self) -> None:
        for task in list(self._warming.values()):
            task.cancel()
        for slot in self._slots.values():
            if slot.session is not None:
                await slot.session.close()
        self._slots.clear()

    # --- internals ----------------------------------------------------------

    async def _warm(self, context: TenantContext, record: ConnectionRecord, url: str) -> None:
        try:
            await self.discover(context, record, url)
        except (ApplicationError, TimeoutError):
            pass  # Recorded on the slot for status; the next request retries.

    async def _authorize(
        self, context: TenantContext, record: ConnectionRecord, url: str
    ) -> ConnectionRecord:
        if url not in self.settings.mcp_endpoint_urls:
            raise AuthorizationError()
        # Re-resolve rather than trusting a previously obtained record after disconnect.
        current = await self.connections.get(context, record.connection_id)
        if current.org_id != record.org_id:
            raise AuthorizationError()
        if "mcp_api" not in current.scopes:
            raise MCPScopeRequired()
        return current

    async def _run(
        self,
        context: TenantContext,
        record: ConnectionRecord,
        url: str,
        operation: Callable[[_Slot, _Session], Awaitable[T]],
        *,
        idempotent: bool = True,
    ) -> T:
        current = await self._authorize(context, record, url)
        slot = self._slots.setdefault((current.connection_id, url), _Slot())
        for attempt in range(2):
            session: _Session | None = None
            try:
                session = await self._live(context, current, url, slot, replace=attempt > 0)
                async with asyncio.timeout(self.settings.mcp_timeout_seconds):
                    result = await _unless_ended(session, operation(slot, session))
                session.used = monotonic()
                return result
            except asyncio.CancelledError:
                raise
            except Exception as error:  # noqa: BLE001 - classified below, never leaked
                cause = await self._cause(session, error)
                own = _application_error(cause)
                kind = own.failure if own is not None else _classify(cause)
                retry = own is None and kind is FailureKind.MCP_TRANSPORT_FAILURE
                # A non-idempotent call that may have reached Salesforce is never
                # resent: its outcome is verified instead of risking a duplicate.
                if not idempotent and session is not None:
                    retry = False
                if attempt == 0 and retry:
                    slot.state = MCPState.RECONNECTING
                    continue
                # A rejected call on a healthy session leaves MCP connected;
                # only a session that could not be (re)established is unavailable.
                healthy = slot.session is not None and slot.session.alive
                slot.state = MCPState.CONNECTED if healthy else MCPState.UNAVAILABLE
                slot.failure, slot.failed_at = kind, monotonic()
                if own is not None:
                    raise own from None
                raise _ERROR_FOR.get(kind or FailureKind.TOOL_FAILURE, MCPToolFailure)() from None
        raise MCPTransportFailure()  # pragma: no cover - the loop always returns or raises

    async def _live(
        self,
        context: TenantContext,
        current: ConnectionRecord,
        url: str,
        slot: _Slot,
        *,
        replace: bool,
    ) -> _Session:
        async with slot.lock:
            existing = slot.session
            if existing is not None and existing.alive and not replace:
                if monotonic() - existing.used > self.IDLE_PING_SECONDS and not await self._ping(
                    existing
                ):
                    replace = True
                else:
                    if monotonic() - slot.listed_at > self.settings.mcp_discovery_ttl_seconds:
                        self._remember(slot, await self._list_tools(existing))
                    return existing
            slot.session = None
            slot.state = MCPState.RECONNECTING if slot.generation else MCPState.CONNECTING
            if existing is not None:
                await existing.close()
            fresh = await self._open(context, current, url, slot)
            slot.session, slot.state, slot.failure = fresh, MCPState.CONNECTED, None
            return fresh

    async def _open(
        self, context: TenantContext, current: ConnectionRecord, url: str, slot: _Slot
    ) -> _Session:
        # Validate the credential shape before any byte leaves this process.
        token = await self.connections.authorized_token(context, current)
        _require_jwt(token.access_token.get_secret_value())
        inner = self.transport_factory() if self.transport_factory else None
        http = httpx.AsyncClient(
            auth=ConnectionAuth(self.connections, context, current.connection_id),
            timeout=httpx.Timeout(
                self.settings.mcp_timeout_seconds,
                connect=self.settings.mcp_connect_timeout_seconds,
            ),
            follow_redirects=False,
            trust_env=False,
            transport=BoundedTransport(url, self.settings.mcp_max_response_bytes, inner),
        )

        def stale() -> None:
            slot.listed_at = 0.0

        session = _Session(url, http, self.settings.mcp_timeout_seconds, stale)
        try:
            async with asyncio.timeout(self.settings.mcp_timeout_seconds):
                await session.opened.wait()
                if not session.alive:
                    raise session.error or MCPInitializationFailure()
                self._remember(slot, await self._list_tools(session))
        except BaseException:
            await session.close()
            raise
        return session

    @staticmethod
    async def _list_tools(session: _Session) -> tuple[Tool, ...]:
        live = session.session
        if live is None:
            raise anyio.ClosedResourceError()
        found: list[Tool] = []
        cursor: str | None = None
        for _ in range(3):
            result = await live.list_tools(cursor=cursor)
            found.extend(result.tools)
            if len(found) > 30:
                raise MCPUnavailable()
            if not result.nextCursor:
                return tuple(found)
            cursor = result.nextCursor
        raise MCPUnavailable()

    @staticmethod
    def _remember(slot: _Slot, tools: tuple[Tool, ...]) -> None:
        if slot.generation == 0 or [t.model_dump() for t in tools] != [
            t.model_dump() for t in slot.tools
        ]:
            slot.generation += 1
        slot.tools, slot.listed_at = tools, monotonic()

    @staticmethod
    async def _ping(session: _Session) -> bool:
        live = session.session
        if live is None:
            return False
        try:
            async with asyncio.timeout(5):
                await live.send_ping()
        except Exception:  # noqa: BLE001 - any failure means "replace the session"
            return False
        session.used = monotonic()
        return True

    @staticmethod
    async def _cause(session: _Session | None, error: BaseException) -> BaseException:
        """Prefer the transport's own failure over the session's generic echo of it."""
        if session is None:
            return error
        closed = isinstance(error, anyio.ClosedResourceError | anyio.BrokenResourceError) or (
            isinstance(error, McpError) and error.error.code == CONNECTION_CLOSED
        )
        if closed and not session.ended.is_set():
            # The owning task records why the transport ended moments later.
            try:
                await asyncio.wait_for(session.ended.wait(), timeout=1)
            except TimeoutError:
                pass
        return session.error or error


# Kept for existing imports: the manager is the Hosted MCP client.
HostedMCPClient = MCPConnectionManager


async def _unless_ended[R](session: _Session, work: Awaitable[R]) -> R:
    """Run `work`, but fail fast if the session's transport ends meanwhile.

    A request in flight when the transport dies would otherwise wait for its
    read timeout; ending it immediately lets the retry start on a new session.
    """
    task = asyncio.ensure_future(work)
    ended = asyncio.ensure_future(session.ended.wait())
    try:
        done, _ = await asyncio.wait({task, ended}, return_when=asyncio.FIRST_COMPLETED)
        if task in done:
            return task.result()
        task.cancel()
        raise anyio.ClosedResourceError()
    finally:
        for pending in (task, ended):
            if not pending.done():
                pending.cancel()
        await asyncio.gather(task, ended, return_exceptions=True)


def _classify(error: BaseException) -> FailureKind:
    leaves = list(_leaves(error))
    for leaf in leaves:
        if isinstance(leaf, httpx.HTTPStatusError):
            status = leaf.response.status_code
            if status in {401, 403}:
                return FailureKind.AUTH_FAILURE
            if status == 404 or status >= 500:
                return FailureKind.MCP_TRANSPORT_FAILURE
    # Nothing was sent on a connect failure, so a fresh session is a safe retry.
    if any(isinstance(leaf, httpx.ConnectTimeout) for leaf in leaves):
        return FailureKind.MCP_TRANSPORT_FAILURE
    for leaf in leaves:
        if isinstance(leaf, TimeoutError | httpx.TimeoutException):
            return FailureKind.MCP_TIMEOUT
        if isinstance(leaf, McpError) and leaf.error.code == httpx.codes.REQUEST_TIMEOUT:
            return FailureKind.MCP_TIMEOUT
    for leaf in leaves:
        if isinstance(
            leaf,
            httpx.TransportError
            | anyio.ClosedResourceError
            | anyio.BrokenResourceError
            | anyio.EndOfStream,
        ):
            return FailureKind.MCP_TRANSPORT_FAILURE
        if isinstance(leaf, McpError) and leaf.error.code in {
            CONNECTION_CLOSED,
            _SESSION_TERMINATED,
        }:
            return FailureKind.MCP_TRANSPORT_FAILURE
    return FailureKind.TOOL_FAILURE


def _application_error(error: BaseException) -> ApplicationError | None:
    """Our own typed errors already carry a specific public message and kind."""
    return next((leaf for leaf in _leaves(error) if isinstance(leaf, ApplicationError)), None)


def _leaves(error: BaseException) -> Iterator[BaseException]:
    if isinstance(error, BaseExceptionGroup):
        for item in error.exceptions:
            yield from _leaves(item)
    else:
        yield error
