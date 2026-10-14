import json
import logging
from datetime import UTC, datetime
from uuid import UUID

from pydantic import JsonValue

from app.common.models import StrictModel
from app.security.secrets import redact


class AuditEvent(StrictModel):
    request_id: UUID
    trace_id: UUID
    tenant_id: UUID | None = None
    user_id: UUID | None = None
    operation: str
    duration_ms: float
    status: int
    error_type: str | None = None
    tool: str | None = None
    mcp_tool: str | None = None
    # Per-request agent trace. Identifiers, categories and timings only.
    connection_id: UUID | None = None
    intent: str | None = None
    workflow: str | None = None
    mcp_session: str | None = None
    router_ms: float | None = None
    mcp_ms: float | None = None
    model_ms: float | None = None
    evidence_count: int | None = None
    result_status: str | None = None


class SafeJSONFormatter(logging.Formatter):
    """Do not serialize arbitrary messages, arguments, headers, payloads or tracebacks."""

    def format(self, record: logging.LogRecord) -> str:
        event = getattr(record, "audit_event", None)
        payload: dict[str, JsonValue] = (
            event.model_dump(mode="json")
            if isinstance(event, AuditEvent)
            else {
                "operation": "server_event",
                "level": record.levelname,
            }
        )
        payload["timestamp"] = datetime.now(UTC).isoformat()
        return json.dumps(redact(payload))


def configure_logging() -> logging.Logger:
    handler = logging.StreamHandler()
    handler.setFormatter(SafeJSONFormatter())
    for name in (
        "agent.audit",
        "uvicorn",
        "uvicorn.error",
        "uvicorn.access",
        "mcp",
        "httpx",
        "httpcore",
        "sqlalchemy.engine",
        "sqlalchemy.pool",
    ):
        logger = logging.getLogger(name)
        logger.handlers = [handler]
        logger.propagate = False
        logger.setLevel(logging.INFO if name == "agent.audit" else logging.WARNING)
    return logging.getLogger("agent.audit")
