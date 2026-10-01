from typing import Literal
from uuid import UUID

from pydantic import Field

from app.common.models import StrictModel
from app.intelligence.evidence import Evidence
from app.llm.models import ModelStatus


class AnswerClaim(StrictModel):
    text: str
    evidence_ids: tuple[UUID, ...]
    grounding: Literal["confirmed", "inferred"]


class ToolTrace(StrictModel):
    tool: str
    mcp_server: str | None = None
    mcp_tool: str | None = None
    duration_ms: float = 0
    arguments: dict[str, str] = Field(default_factory=dict)
    status: str
    evidence_ids: tuple[UUID, ...] = ()


class AgentTiming(StrictModel):
    backend_ms: float = Field(default=0, ge=0)
    router_ms: float = Field(default=0, ge=0)
    model_ms: float = Field(default=0, ge=0)
    tool_ms: float = Field(default=0, ge=0)
    mcp_ms: float = Field(default=0, ge=0)


class PendingActionView(StrictModel):
    """The preview a user confirms or cancels. Built from the stored plan."""

    action_id: UUID
    action: str
    target: str
    changes: tuple[str, ...] = ()
    risk: str
    impact: str
    warnings: tuple[str, ...] = ()
    confirm_label: str = "Confirm"
    expires_in_seconds: int


class AgentAnswer(StrictModel):
    status: Literal[
        "complete",
        "partial",
        "clarification",
        "unavailable",
        "confirmation_required",
        "cancelled",
    ]
    answer: str
    confirmed: tuple[AnswerClaim, ...] = ()
    inferred: tuple[AnswerClaim, ...] = ()
    evidence: tuple[Evidence, ...] = ()
    tool_history: tuple[ToolTrace, ...] = ()
    limitations: tuple[str, ...] = ()
    conversation_id: UUID | None = None
    model: ModelStatus = Field(default_factory=ModelStatus)
    salesforce_queried: bool = False
    llm_used: bool = False
    timing: AgentTiming = Field(default_factory=AgentTiming)
    # How the question was handled, for the UI and the audit trail.
    intent: str | None = None
    workflow: str | None = None
    # FailureKind value when a step failed, so the UI can say what to do.
    failure: str | None = None
    # A change waiting for the user's decision (status confirmation_required).
    pending_action: PendingActionView | None = None
    request_id: UUID
    trace_id: UUID


class DraftAnswer(StrictModel):
    answer: str = Field(min_length=1, max_length=4000)
    evidence_ids: tuple[UUID, ...] = Field(default=(), max_length=50)
    clarification: bool = False
