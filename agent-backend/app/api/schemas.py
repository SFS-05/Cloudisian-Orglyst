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
    conversation_id: UUID | None = None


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


class OrgChoice(StrictModel):
    key: str
    label: str


class AuthModeResponse(StrictModel):
    auth_mode: Literal["disabled", "development", "salesforce", "extension"]
    # The orgs people can sign in to (names only), when there are several.
    orgs: tuple[OrgChoice, ...] = ()


class SignInRequest(StrictModel):
    org: str | None = Field(default=None, pattern=r"^[a-z][a-z0-9-]{1,31}$")
    # The My Domain host the extension is signed in to (e.g. acme.my.salesforce.com).
    # A hint only: used solely when it is a Salesforce My Domain (see routes/auth.py).
    login_host: str | None = Field(default=None, max_length=253, pattern=r"^[A-Za-z0-9.-]+$")


class SignInStartResponse(StrictModel):
    authorization_url: str
    state: str
    # Held only by the page that started the sign-in; see security/sessions.py.
    login_nonce: str
    expires_at: AwareDatetime


_OPAQUE = r"^[A-Za-z0-9_-]+$"


class SessionRequest(StrictModel):
    state: str = Field(min_length=20, max_length=256, pattern=_OPAQUE)
    login_nonce: str = Field(min_length=20, max_length=128, pattern=_OPAQUE)


class SessionResponse(StrictModel):
    # "pending": the person has not finished logging in at Salesforce yet.
    status: Literal["pending", "signed_in"]
    # A backend session credential, not a Salesforce token.
    session_token: str | None = None
    expires_at: AwareDatetime | None = None
    username: str | None = None


class SignOutResponse(StrictModel):
    disconnected: int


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
