from typing import Literal
from uuid import UUID

from pydantic import AwareDatetime, Field

from app.common.models import StrictModel
from app.intelligence.evidence import Evidence
from app.salesforce.connection_models import ConnectionView


class HealthResponse(StrictModel):
    status: Literal["ok"] = "ok"
    version: Literal["0.1.0"] = "0.1.0"


class DependencyStatus(StrictModel):
    status: Literal["disabled", "not_configured", "not_checked", "ready", "unavailable"]
    required: bool = False


class ReadyResponse(StrictModel):
    status: Literal["ready", "not_ready"]
    phase: Literal["foundation"] = "foundation"
    dependencies: dict[str, DependencyStatus]


class ChatRequest(StrictModel):
    message: str = Field(min_length=1, max_length=8000)


class ChatResponse(StrictModel):
    status: Literal["foundation_only"] = "foundation_only"
    answer: str
    evidence: tuple[Evidence, ...] = ()
    salesforce_queried: Literal[False] = False
    llm_used: Literal[False] = False
    request_id: UUID
    trace_id: UUID


class ErrorDetail(StrictModel):
    code: str
    message: str


class ErrorResponse(StrictModel):
    error: ErrorDetail
    request_id: UUID
    trace_id: UUID


# --- Salesforce authorization -------------------------------------------
# None of these carry token material. ConnectionView is built field by field
# from the stored record, so a field added to the record later cannot leak.


class SalesforceStartResponse(StrictModel):
    authorization_url: str
    state: str
    expires_at: AwareDatetime


class SalesforceCallbackResponse(StrictModel):
    status: Literal["connected"] = "connected"
    connection: ConnectionView


class ConnectionListResponse(StrictModel):
    connections: tuple[ConnectionView, ...] = ()


class DisconnectResponse(StrictModel):
    status: Literal["disconnected"] = "disconnected"
    connection: ConnectionView
