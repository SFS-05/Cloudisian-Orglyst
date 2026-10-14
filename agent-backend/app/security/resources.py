import asyncio
import logging
from time import perf_counter
from uuid import uuid4

from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.common.logging import AuditEvent
from app.config.settings import Settings
from app.security.tenant import TenantContext


class ResourceMiddleware:
    """Per-process admission, bounded buffering and total deadline; streaming is deferred."""

    def __init__(self, app: ASGIApp, settings: Settings, logger: logging.Logger) -> None:
        self.app = app
        self.settings = settings
        self.logger = logger
        self.active = 0

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        state = scope.setdefault("state", {})
        request_id, trace_id = uuid4(), uuid4()
        state.update(request_id=request_id, trace_id=trace_id)
        started = perf_counter()
        status = 500
        response_started = False

        async def send_identified(message: Message) -> None:
            nonlocal status, response_started
            if message["type"] == "http.response.start":
                response_started = True
                status = message["status"]
                message["headers"] = [
                    *message.get("headers", []),
                    (b"x-request-id", str(request_id).encode()),
                    (b"x-trace-id", str(trace_id).encode()),
                    (b"cache-control", b"no-store"),
                    (b"x-content-type-options", b"nosniff"),
                ]
            await send(message)

        async def reject(code: str, message: str, status_code: int) -> None:
            response = JSONResponse(
                {
                    "error": {"code": code, "message": message},
                    "request_id": str(request_id),
                    "trace_id": str(trace_id),
                },
                status_code=status_code,
            )
            await response(scope, receive, send_identified)

        admitted = False
        try:
            if self.active >= self.settings.max_concurrent_requests:
                await reject("resource_limit", "Request capacity is temporarily exhausted.", 429)
                return
            self.active += 1
            admitted = True
            limit = self._body_limit(scope)
            try:
                async with asyncio.timeout(self.settings.request_timeout_seconds):
                    body = bytearray()
                    while True:
                        message = await receive()
                        if message["type"] == "http.disconnect":
                            status = 499
                            return
                        body.extend(message.get("body", b""))
                        if len(body) > limit:
                            await reject(
                                "body_too_large", "Request body exceeds the size limit.", 413
                            )
                            return
                        if not message.get("more_body", False):
                            break
                    delivered = False

                    async def replay() -> Message:
                        nonlocal delivered
                        if not delivered:
                            delivered = True
                            return {"type": "http.request", "body": bytes(body), "more_body": False}
                        return await receive()

                    pending: list[Message] = []
                    response_size = 0

                    async def buffer(message: Message) -> None:
                        nonlocal response_size
                        response_size += len(message.get("body", b""))
                        if response_size > self.settings.max_upstream_response_bytes:
                            raise ResponseTooLarge()
                        pending.append(message)

                    await self.app(scope, replay, buffer)
                    for message in pending:
                        await send_identified(message)
            except TimeoutError:
                if response_started:
                    # Headers cannot be replaced once sent; allow the server to close the socket.
                    raise
                await reject("request_timeout", "The request exceeded its time budget.", 504)
            except ResponseTooLarge:
                await reject("resource_limit", "Response exceeds the resource budget.", 429)
        finally:
            if admitted:
                self.active -= 1
            context = state.get("tenant_context")
            route = scope.get("route")
            operation = getattr(route, "name", "unmatched_request")
            event = AuditEvent(
                request_id=request_id,
                trace_id=trace_id,
                tenant_id=context.tenant_id if isinstance(context, TenantContext) else None,
                user_id=context.user_id if isinstance(context, TenantContext) else None,
                operation=operation,
                duration_ms=round((perf_counter() - started) * 1000, 3),
                status=status,
                error_type=state.get("error_type"),
            )
            self.logger.info("request", extra={"audit_event": event})

    def _body_limit(self, scope: Scope) -> int:
        """Salesforce's answers relayed by the extension (an object describe) need more room."""
        path = str(scope.get("path", ""))
        if (
            self.settings.salesforce_provider == "browser"
            and scope.get("method") == "POST"
            and path.startswith(BROWSER_RESULTS_PREFIX)
            and path.endswith("/results")
        ):
            return self.settings.browser_max_result_bytes
        return self.settings.max_request_body_bytes


BROWSER_RESULTS_PREFIX = "/api/v1/agent/runs/"


class ResponseTooLarge(RuntimeError):
    pass
