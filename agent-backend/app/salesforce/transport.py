"""The single outbound path to Salesforce.

Every REST, Tooling and Metadata call goes through `SalesforceTransport`. That
is the point: authorization, host pinning, timeouts, retries, size bounds and
error translation are applied once, in one place, rather than re-implemented by
each client where one of them would eventually be forgotten.

Two rules this module exists to enforce:

1. **The target host comes from the verified connection, never from a caller.**
   Clients supply a *path*; the origin is taken from `ConnectionRecord` and
   re-validated here. There is no method that accepts a full URL, so no agent
   tool can be tricked into becoming an HTTP proxy.
2. **Tokens never leave.** The Authorization header is built inside `request`
   and is never logged, returned, or attached to an error.
"""

import asyncio
import random
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from urllib.parse import urlsplit

import httpx
from pydantic import JsonValue, TypeAdapter

from app.common.errors import (
    ApplicationError,
    AuthenticationError,
    AuthorizationError,
    ResourceLimitError,
    SalesforceError,
    SalesforceRateLimitError,
    SalesforceTimeoutError,
    TenantIsolationError,
)
from app.config.settings import Settings
from app.salesforce.api_models import ApiCallOutcome, ApiKind, SalesforceApiError
from app.salesforce.auth import SalesforceAuthProvider
from app.salesforce.models import SalesforceConnection
from app.security.tenant import TenantContext

# Only these are ever retried. An authorization failure, a malformed SOQL or an
# unknown sobject will fail identically on the second attempt; retrying them
# wastes org API budget and delays a real error reaching the caller.
RETRYABLE_STATUS = frozenset({429, 500, 502, 503, 504})
# Requests Salesforce rejected as written; a caller may opt in to receiving them.
CLIENT_ERROR_CATEGORIES = frozenset({"queryError", "invalidRequest", "notFound"})
MAX_RETRY_SLEEP_SECONDS = 8.0


class SalesforceNotFoundError(SalesforceError):
    status_code = 404
    code = "salesforce_not_found"
    public_message = "The requested Salesforce resource does not exist."


class SalesforceInvalidRequestError(SalesforceError):
    status_code = 400
    code = "salesforce_invalid_request"
    public_message = "Salesforce rejected the request as invalid."


class SalesforceQueryError(SalesforceInvalidRequestError):
    code = "salesforce_query_invalid"
    public_message = "Salesforce rejected the query."


class SalesforceUnsupportedError(SalesforceError):
    status_code = 422
    code = "salesforce_unsupported"
    public_message = "Salesforce does not support this capability in this org."


class SalesforceUnauthorizedError(AuthenticationError):
    """The session is no longer valid — the connection must be re-authorized."""

    code = "salesforce_unauthorized"
    public_message = "The Salesforce connection must be authorized again."


class SalesforceForbiddenError(AuthorizationError):
    """The session is valid but the Salesforce user lacks permission.

    Distinct from SalesforceUnauthorizedError: re-authorizing will not help, so
    telling the caller to reconnect would send them in circles.
    """

    code = "salesforce_forbidden"
    public_message = "The Salesforce user is not permitted to read this."


def _validate_origin(instance_url: str) -> str:
    """Re-check the connection origin at the moment of use.

    `ConnectionRecord` already validates this on construction. Re-validating
    here means a record mutated in memory, or built by internal code that
    bypassed the model, still cannot direct a request off-domain.
    """
    url = urlsplit(instance_url)
    host = url.hostname or ""
    if (
        url.scheme != "https"
        or url.username
        or url.password
        or url.query
        or url.fragment
        or url.path not in {"", "/"}
        or url.port not in {None, 443}
        or not host.endswith((".my.salesforce.com", ".my.salesforce.mil"))
        or any(character not in "abcdefghijklmnopqrstuvwxyz0123456789.-" for character in host)
    ):
        raise TenantIsolationError()
    return instance_url.rstrip("/")


def _validate_path(path: str) -> str:
    """Accept only a rooted Salesforce API path.

    Rejecting scheme, authority, traversal and protocol-relative forms here is
    what stops a caller from smuggling an absolute URL through the `path`
    argument and reaching another host.
    """
    if not path.startswith("/") or path.startswith("//"):
        raise TenantIsolationError()
    if ".." in path or "\\" in path or "@" in path:
        raise TenantIsolationError()
    parsed = urlsplit(path)
    if parsed.scheme or parsed.netloc:
        raise TenantIsolationError()
    if any(ord(character) < 0x20 for character in path):
        raise TenantIsolationError()
    return path


def classify(status: int, body: JsonValue | None) -> SalesforceApiError:
    """Map a Salesforce HTTP failure onto a machine-readable category.

    The Salesforce message is captured for operator diagnosis but is never
    surfaced: it routinely echoes the submitted SOQL and object names.
    """
    error_code, message = "", ""
    if isinstance(body, list) and body and isinstance(body[0], dict):
        first = body[0]
        error_code = str(first.get("errorCode", ""))[:128]
        message = str(first.get("message", ""))[:1024]
    elif isinstance(body, dict):
        error_code = str(body.get("errorCode", body.get("error", "")))[:128]
        message = str(body.get("message", body.get("error_description", "")))[:1024]

    if status == 401 or error_code in {"INVALID_SESSION_ID", "INVALID_AUTH_HEADER"}:
        category, retryable = "authentication", False
    elif status == 429 or error_code in {"REQUEST_LIMIT_EXCEEDED", "RATE_LIMIT_EXCEEDED"}:
        category, retryable = "rateLimit", True
    elif status == 403:
        # Salesforce reports the org API ceiling as 403 REQUEST_LIMIT_EXCEEDED,
        # which is a rate limit rather than a permission problem.
        if error_code == "REQUEST_LIMIT_EXCEEDED":
            category, retryable = "rateLimit", True
        else:
            category, retryable = "authorization", False
    elif status == 404 or error_code in {"NOT_FOUND", "INVALID_TYPE"}:
        category, retryable = "notFound", False
    elif status == 400 and error_code in {
        "MALFORMED_QUERY",
        "INVALID_FIELD",
        "INVALID_QUERY_FILTER_OPERATOR",
    }:
        category, retryable = "queryError", False
    elif status == 400:
        category, retryable = "invalidRequest", False
    elif status in RETRYABLE_STATUS:
        category, retryable = "transient", True
    else:
        category, retryable = "unknown", False
    return SalesforceApiError(
        category=category,
        status_code=status,
        error_code=error_code,
        message=message,
        retryable=retryable,
    )


def to_application_error(error: SalesforceApiError) -> ApplicationError:
    """Translate a categorized API error into the backend's typed error model."""
    mapping: dict[str, type[ApplicationError]] = {
        "authentication": SalesforceUnauthorizedError,
        "authorization": SalesforceForbiddenError,
        "rateLimit": SalesforceRateLimitError,
        "notFound": SalesforceNotFoundError,
        "queryError": SalesforceQueryError,
        "invalidRequest": SalesforceInvalidRequestError,
        "unsupported": SalesforceUnsupportedError,
    }
    return mapping.get(error.category, SalesforceError)()


def _retry_after(response: httpx.Response) -> float | None:
    raw = response.headers.get("Retry-After")
    if not raw:
        return None
    try:
        return max(0.0, min(float(raw), MAX_RETRY_SLEEP_SECONDS))
    except ValueError:
        return None


class SalesforceTransport:
    """Performs authenticated, bounded, retried Salesforce requests."""

    def __init__(
        self,
        client: httpx.AsyncClient,
        auth: SalesforceAuthProvider,
        settings: Settings,
        *,
        observer: Callable[[ApiCallOutcome], None] | None = None,
        sleep: Callable[[float], Awaitable[None]] | None = None,
    ) -> None:
        self._client = client
        self._auth = auth
        self._settings = settings
        self._observer = observer
        self._sleep = sleep or asyncio.sleep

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
        """Execute one authorized Salesforce call.

        `path` is a rooted API path; the origin comes from the connection. There
        is deliberately no variant of this method that takes a full URL.

        `max_retries` overrides the retry budget for this call (0 for a create,
        where a resend after a lost response could duplicate the record).
        `client_errors` returns Salesforce's answer to a request it rejected as
        written (a malformed query, an unknown field, a missing record) instead
        of raising, so the caller can report it; every other failure still raises.
        """
        context.require_tenant(connection.tenant_id)
        # Re-validate the connection object itself, including instances built by
        # internal code that never passed through the model.
        connection = SalesforceConnection.model_validate(connection.model_dump())
        origin = _validate_origin(connection.instance_url)
        url = origin + _validate_path(path)

        started = datetime.now(UTC)
        attempts = 0
        last: SalesforceApiError | None = None
        budget = self._settings.salesforce_max_retries if max_retries is None else max_retries
        # Salesforce can end a token before its local expiry (session policy, admin action):
        # refresh once and resend once, when the auth provider can.
        refresh = getattr(self._auth, "refreshed_token", None)
        force_refresh = False

        while True:
            token = await (
                refresh(context, connection)
                if force_refresh and refresh is not None
                else self._auth.access_token(context, connection)
            )
            context.require_tenant(token.tenant_id)
            if token.connection_id != connection.connection_id or token.org_id != connection.org_id:
                raise TenantIsolationError()
            if token.expires_at <= datetime.now(UTC):
                raise SalesforceUnauthorizedError()

            request_headers = {
                "Authorization": "Bearer " + token.access_token.get_secret_value(),
                "Accept": accept,
                **(headers or {}),
            }
            try:
                async with asyncio.timeout(self._settings.salesforce_timeout_seconds):
                    payload, status, retry_after = await self._send(
                        method, url, request_headers, content, accept, max_bytes
                    )
            except (TimeoutError, httpx.TimeoutException):
                self._observe(
                    api, operation, "error", None, started, attempts, "timeout", connection
                )
                raise SalesforceTimeoutError() from None
            except ResourceLimitError:
                # Oversized responses are a protection, not a Salesforce failure.
                self._observe(
                    api, operation, "error", None, started, attempts, "responseTooLarge", connection
                )
                raise
            except httpx.HTTPError:
                last = SalesforceApiError(category="network", retryable=True)
                status = 0
                retry_after = None
                payload = None

            if status and 200 <= status < 300:
                self._observe(api, operation, "ok", status, started, attempts, None, connection)
                return payload, status

            if status == 401 and refresh is not None and not force_refresh:
                force_refresh = True
                continue
            force_refresh = False

            if status:
                last = classify(status, payload if isinstance(payload, list | dict) else None)
                if retry_after is not None:
                    last = last.model_copy(update={"retry_after_seconds": retry_after})
                if client_errors and last.category in CLIENT_ERROR_CATEGORIES:
                    self._observe(
                        api,
                        operation,
                        "error",
                        status,
                        started,
                        attempts,
                        last.category,
                        connection,
                    )
                    return payload, status

            assert last is not None
            if not last.retryable or attempts >= budget:
                self._observe(
                    api,
                    operation,
                    "error",
                    status or None,
                    started,
                    attempts,
                    last.category,
                    connection,
                )
                raise to_application_error(last)

            attempts += 1
            await self._sleep(self._backoff(attempts, last.retry_after_seconds))

    async def _send(
        self,
        method: str,
        url: str,
        headers: dict[str, str],
        content: bytes | None,
        accept: str,
        max_bytes: int | None,
    ) -> tuple[JsonValue | str, int, float | None]:
        limit = max_bytes or self._settings.max_upstream_response_bytes
        async with self._client.stream(
            method,
            url,
            headers=headers,
            content=content,
            timeout=self._settings.salesforce_timeout_seconds,
            # A redirect could leave the pinned origin and carry the bearer with it.
            follow_redirects=False,
        ) as response:
            data = bytearray()
            async for chunk in response.aiter_bytes():
                data.extend(chunk)
                if len(data) > limit:
                    raise ResourceLimitError()
            body: JsonValue | str
            if accept.startswith("text/") or "xml" in accept:
                body = data.decode("utf-8", errors="replace")
            else:
                try:
                    import json

                    body = TypeAdapter(JsonValue).validate_python(json.loads(data or b"null"))
                except (ValueError, TypeError):
                    body = None
            return body, response.status_code, _retry_after(response)

    def _backoff(self, attempt: int, retry_after: float | None) -> float:
        if retry_after is not None:
            return retry_after
        # Full jitter: bounded, and spread so concurrent callers do not retry in
        # lockstep against an org that is already rate limiting us.
        ceiling = min(
            MAX_RETRY_SLEEP_SECONDS, self._settings.salesforce_retry_base_seconds * 2**attempt
        )
        return random.uniform(0, ceiling)  # noqa: S311 - jitter, not cryptography

    def _observe(
        self,
        api: ApiKind,
        operation: str,
        status: str,
        http_status: int | None,
        started: datetime,
        retries: int,
        error_category: str | None,
        connection: SalesforceConnection,
    ) -> None:
        if self._observer is None:
            return
        now = datetime.now(UTC)
        self._observer(
            ApiCallOutcome(
                api=api,
                operation=operation,
                status="ok" if status == "ok" else "error",
                http_status=http_status,
                duration_ms=max(0.0, (now - started).total_seconds() * 1000),
                retries=retries,
                error_category=error_category,
                tenant_id=connection.tenant_id,
                org_id=connection.org_id,
                connection_id=connection.connection_id,
                occurred_at=now,
            )
        )
