"""Salesforce requests made by the Orglyst extension, in the user's browser.

AGENT_SALESFORCE_PROVIDER=browser. The backend holds no Salesforce credential
in this mode. The Agent's reviewed record tools still build each request here
(`DirectSalesforceClient`: fixed REST paths, every argument checked before it
becomes part of a path); instead of sending it, `BrowserTransport` hands it to
the extension that asked the question. The extension checks it against its own
allowlist, runs it with its own Salesforce session (exactly as its other
features call the API) and posts back only Salesforce's response. The
browser's session never reaches the backend.

A *run* is one question or one confirmation. It executes here as a task; each
HTTP exchange with the extension advances it to its next step: either the
final answer, or the batch of Salesforce requests the extension should make
next (`BrowserCallsResponse`). Requests that change data are marked, and are
accepted only in a run the user started by confirming a change.
"""

import asyncio
import json
from collections.abc import Awaitable, Callable
from contextvars import ContextVar
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from time import monotonic
from typing import Literal, cast
from uuid import UUID, uuid4

from mcp.types import Tool
from pydantic import Field, JsonValue

from app.common.errors import (
    ApplicationError,
    FailureKind,
    ResourceLimitError,
    SalesforceError,
    SalesforceTimeoutError,
)
from app.common.models import StrictModel
from app.config.settings import Settings
from app.salesforce.api_models import ApiKind
from app.salesforce.connection_models import ConnectionRecord
from app.salesforce.direct_client import TOOLS, DirectSalesforceClient, _Slot
from app.salesforce.mcp_client import MCPState
from app.salesforce.models import SalesforceConnection
from app.salesforce.transport import (
    CLIENT_ERROR_CATEGORIES,
    _validate_path,
    classify,
    to_application_error,
)
from app.security.tenant import TenantContext

#: Salesforce requests one run may make; a question that needs more is cut short.
MAX_CALLS_PER_RUN = 40
#: Runs one person may have open at once (one per popup tab, with room for retries).
MAX_RUNS_PER_USER = 4
#: An abandoned run (the popup was closed mid-question) is dropped after this long.
RUN_TTL = timedelta(minutes=10)
WRITE_METHODS = frozenset({"POST", "PATCH", "DELETE"})


class BrowserUnavailableError(SalesforceError):
    status_code = 409
    code = "salesforce_browser_required"
    public_message = (
        "Salesforce requests run in the Orglyst extension. Ask from the extension popup "
        "on a Salesforce tab."
    )
    failure = FailureKind.MCP_TRANSPORT_FAILURE


class BrowserSessionError(SalesforceError):
    """Salesforce refused this browser's session: logged out, or the session expired."""

    status_code = 409
    code = "salesforce_browser_session"
    public_message = (
        "Salesforce did not accept this browser's session. Reload the Salesforce tab "
        "(log in again if asked), then ask again."
    )
    failure = FailureKind.AUTH_FAILURE


class BrowserCallFailedError(SalesforceError):
    code = "salesforce_browser_call_failed"
    public_message = "The extension could not reach Salesforce for this request."
    failure = FailureKind.MCP_TRANSPORT_FAILURE


class BrowserCallTimeoutError(SalesforceTimeoutError):
    code = "salesforce_browser_timeout"
    public_message = "The extension did not return Salesforce's answer in time."


class BrowserWriteRefusedError(SalesforceError):
    status_code = 403
    code = "salesforce_browser_write_refused"
    public_message = "Changes run only after you confirm them."
    failure = FailureKind.CONFIRMATION_REQUIRED


class BrowserRunNotFoundError(ApplicationError):
    status_code = 404
    code = "agent_run_not_found"
    public_message = "This Agent request has ended. Ask again."


class BrowserRequest(StrictModel):
    """One Salesforce request for the extension to make. No credential, no host."""

    id: str
    operation: str
    method: Literal["GET", "POST", "PATCH", "DELETE"]
    # A rooted /services/data/... path; the extension adds its own org's origin.
    path: str
    body: dict[str, JsonValue] | None = None
    # Changes data: the extension runs it only in a run the user confirmed.
    write: bool = False


class BrowserResult(StrictModel):
    """Salesforce's answer to one request, as the extension received it."""

    id: str = Field(pattern=r"^[0-9a-f]{32}$")
    # 0: the extension could not make the request (blocked, offline, wrong org).
    status: int = Field(ge=0, le=599)
    body: JsonValue = None


class BrowserResults(StrictModel):
    results: tuple[BrowserResult, ...] = Field(default=(), max_length=MAX_CALLS_PER_RUN)


class BrowserCallsResponse(StrictModel):
    """The run's next step: these requests, made in the browser, then POST .../results."""

    status: Literal["salesforce_calls"] = "salesforce_calls"
    run_id: UUID
    # The org the run belongs to; the extension refuses to answer from another one.
    instance_url: str
    org_id: str
    calls: tuple[BrowserRequest, ...]


#: The relay of the run whose task is executing (set inside the task, so it
#: follows the run through every await and nothing outside it can see it).
CURRENT_RELAY: ContextVar["BrowserRelay | None"] = ContextVar("browser_relay", default=None)


class BrowserRelay:
    """The requests one run is waiting on, and their answers."""

    def __init__(self, *, allow_writes: bool, timeout_seconds: float) -> None:
        self.allow_writes = allow_writes
        self._timeout = timeout_seconds
        self._pending: dict[str, tuple[BrowserRequest, asyncio.Future[tuple[JsonValue, int]]]] = {}
        self._unsent: list[str] = []
        self.calls = 0
        self.changed = asyncio.Event()

    async def request(
        self, *, operation: str, method: str, path: str, body: dict[str, JsonValue] | None
    ) -> tuple[JsonValue, int]:
        write = method in WRITE_METHODS
        if write and not self.allow_writes:
            raise BrowserWriteRefusedError()
        if method not in WRITE_METHODS | {"GET"}:
            raise BrowserUnavailableError()
        if self.calls >= MAX_CALLS_PER_RUN:
            raise ResourceLimitError()
        self.calls += 1
        call = BrowserRequest(
            id=uuid4().hex,
            operation=operation[:64],
            method=cast(Literal["GET", "POST", "PATCH", "DELETE"], method),
            path=path,
            body=body,
            write=write,
        )
        future: asyncio.Future[tuple[JsonValue, int]] = asyncio.get_running_loop().create_future()
        self._pending[call.id] = (call, future)
        self._unsent.append(call.id)
        self.changed.set()
        try:
            async with asyncio.timeout(self._timeout):
                return await future
        except TimeoutError:
            raise BrowserCallTimeoutError() from None
        finally:
            self._pending.pop(call.id, None)

    def take(self) -> tuple[BrowserRequest, ...]:
        """The requests not yet handed to the extension."""
        calls = tuple(self._pending[key][0] for key in self._unsent if key in self._pending)
        self._unsent.clear()
        self.changed.clear()
        return calls

    def deliver(self, results: tuple[BrowserResult, ...]) -> None:
        """Answers for requests this run is waiting on; anything else is ignored."""
        for result in results:
            entry = self._pending.get(result.id)
            if entry is not None and not entry[1].done():
                entry[1].set_result((result.body, result.status))


class BrowserTransport:
    """`SalesforceTransport.request`, carried out by the extension (see the module doc)."""

    def __init__(self, settings: Settings) -> None:
        self._settings = settings

    async def request(
        self,
        context: TenantContext,
        connection: SalesforceConnection,
        *,
        api: ApiKind,
        operation: str,
        method: str = "GET",
        path: str,
        headers: dict[str, str] | None = None,
        content: bytes | None = None,
        accept: str = "application/json",
        max_bytes: int | None = None,
        max_retries: int | None = None,
        client_errors: bool = False,
    ) -> tuple[JsonValue | str, int]:
        context.require_tenant(connection.tenant_id)
        relay = CURRENT_RELAY.get()
        if relay is None or api is not ApiKind.REST or accept != "application/json":
            raise BrowserUnavailableError()
        body: JsonValue = json.loads(content) if content else None
        if body is not None and not isinstance(body, dict):
            raise BrowserUnavailableError()
        payload, status = await relay.request(
            operation=operation, method=method.upper(), path=_validate_path(path), body=body
        )
        limit = max_bytes or self._settings.max_upstream_response_bytes
        if len(json.dumps(payload, default=str)) > limit:
            raise ResourceLimitError()
        if 200 <= status < 300:
            return payload, status
        if status == 0:
            raise BrowserCallFailedError()
        error = classify(status, payload if isinstance(payload, list | dict) else None)
        if error.category == "authentication":
            raise BrowserSessionError()
        if client_errors and error.category in CLIENT_ERROR_CATEGORIES:
            return payload, status
        raise to_application_error(error)


class BrowserSalesforceClient(DirectSalesforceClient):
    """The reviewed record tools, with every Salesforce request made by the extension.

    There is nothing to verify ahead of time: the browser's session is checked
    by Salesforce on each request, and a refusal is reported as it happens.
    """

    requires_api_scope = False

    async def discover(
        self, context: TenantContext, record: ConnectionRecord, url: str
    ) -> tuple[Tool, ...]:
        context.require_tenant(record.tenant_id)
        slot = self._slots.setdefault((record.connection_id, url), _Slot())
        if slot.state is not MCPState.CONNECTED:
            slot.generation += 1
            slot.state, slot.failure, slot.verified_at = MCPState.CONNECTED, None, monotonic()
        return TOOLS


@dataclass
class RelayRun:
    run_id: UUID
    tenant_id: UUID
    user_id: UUID
    instance_url: str
    org_id: str
    relay: BrowserRelay
    task: "asyncio.Task[object]"
    started: datetime = field(default_factory=lambda: datetime.now(UTC))


class RelayRuns:
    """Open runs, each owned by the session that started it."""

    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._runs: dict[UUID, RelayRun] = {}

    def open(
        self,
        context: TenantContext,
        record: ConnectionRecord,
        work: Callable[[], Awaitable[object]],
        *,
        allow_writes: bool,
    ) -> RelayRun:
        self._evict()
        owned = sorted(
            (run for run in self._runs.values() if _owned(run, context)),
            key=lambda run: run.started,
        )
        if len(owned) >= MAX_RUNS_PER_USER:
            # A new question supersedes the oldest one still waiting on its popup.
            self.cancel(owned[0])
        relay = BrowserRelay(
            allow_writes=allow_writes, timeout_seconds=self._settings.browser_call_timeout_seconds
        )

        async def execute() -> object:
            CURRENT_RELAY.set(relay)
            return await work()

        run = RelayRun(
            run_id=uuid4(),
            tenant_id=context.tenant_id,
            user_id=context.user_id,
            instance_url=record.instance_url,
            org_id=record.org_id,
            relay=relay,
            task=asyncio.create_task(execute()),
        )
        self._runs[run.run_id] = run
        return run

    def find(self, context: TenantContext, run_id: UUID) -> RelayRun:
        run = self._runs.get(run_id)
        # Someone else's run is indistinguishable from one that does not exist.
        if run is None or not _owned(run, context):
            raise BrowserRunNotFoundError()
        return run

    async def step(self, run: RelayRun) -> object:
        """Wait for the run's next step: its result, or requests for the extension."""
        if not run.relay.changed.is_set():
            waiter = asyncio.create_task(run.relay.changed.wait())
            try:
                await asyncio.wait({run.task, waiter}, return_when=asyncio.FIRST_COMPLETED)
            finally:
                waiter.cancel()
        if run.task.done():
            self._runs.pop(run.run_id, None)
            return run.task.result()
        return BrowserCallsResponse(
            run_id=run.run_id,
            instance_url=run.instance_url,
            org_id=run.org_id,
            calls=run.relay.take(),
        )

    def cancel(self, run: RelayRun) -> None:
        self._runs.pop(run.run_id, None)
        run.task.cancel()

    def _evict(self) -> None:
        cutoff = datetime.now(UTC) - RUN_TTL
        for run in [run for run in self._runs.values() if run.started < cutoff]:
            self.cancel(run)


def _owned(run: RelayRun, context: TenantContext) -> bool:
    return run.tenant_id == context.tenant_id and run.user_id == context.user_id
