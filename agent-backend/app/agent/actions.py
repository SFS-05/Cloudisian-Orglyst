"""Action plans and the confirmation ledger.

A mutation is never executed from a model's words. The backend builds an
ActionPlan whose `calls` are the exact tool calls it will make, shows the user a
preview, and stores the plan here. Only after the user (or, for a policy that
auto-executes writes, the policy itself) confirms does the plan move to
CONFIRMED, and the ToolExecutor then asks this ledger before each mutating call:
the call must match a planned (tool, arguments) pair and may be used once.

The state machine is one-way, so a double-click or a retried request cannot
execute a mutation twice: a second confirmation returns the stored result.
"""

import hashlib
import json
from dataclasses import dataclass, field
from enum import StrEnum
from time import monotonic
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

from pydantic import Field, JsonValue

from app.agent.policy import ActionRisk
from app.common.errors import ApplicationError, FailureKind
from app.common.models import StrictModel
from app.security.tenant import TenantContext

if TYPE_CHECKING:
    from app.agent.answers import AgentAnswer


class ActionIntent(StrEnum):
    CREATE_RECORD = "CREATE_RECORD"
    UPDATE_RECORD = "UPDATE_RECORD"
    DELETE_RECORD = "DELETE_RECORD"
    PLATFORM_ACTION = "PLATFORM_ACTION"
    CREATE_METADATA = "CREATE_METADATA"


class PlannedCall(StrictModel):
    tool: str
    arguments: dict[str, JsonValue]
    purpose: str


class ActionPreview(StrictModel):
    """What the user sees before anything changes."""

    action: str
    target: str
    changes: tuple[str, ...] = ()
    risk: ActionRisk
    impact: str
    warnings: tuple[str, ...] = ()
    confirm_label: str = "Confirm"


class ActionPlan(StrictModel):
    action_id: UUID = Field(default_factory=uuid4)
    intent: ActionIntent
    server: str
    object: str | None = None
    operation: str
    risk: ActionRisk
    requires_confirmation: bool
    target_id: str | None = None
    target_name: str | None = None
    changes: dict[str, JsonValue] = Field(default_factory=dict)
    steps: tuple[str, ...] = ()
    calls: tuple[PlannedCall, ...]
    preview: ActionPreview
    # For platform actions: the discovered operation being dispatched.
    platform_operation: str | None = None


class ActionState(StrEnum):
    PENDING = "pending"
    CONFIRMED = "confirmed"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELLED = "cancelled"
    EXPIRED = "expired"


class ActionNotFoundError(ApplicationError):
    """Unknown action, or one owned by someone else (indistinguishable on purpose)."""

    status_code = 404
    code = "action_not_found"
    public_message = "No such pending action."
    failure = FailureKind.VALIDATION_ERROR


class ActionClosedError(ApplicationError):
    status_code = 409
    code = "action_closed"
    public_message = "This action was already cancelled or has expired. Ask again to start over."
    failure = FailureKind.CONFIRMATION_REQUIRED


def arguments_digest(tool: str, arguments: dict[str, JsonValue]) -> str:
    canonical = json.dumps({"tool": tool, "arguments": arguments}, sort_keys=True, default=str)
    return hashlib.sha256(canonical.encode()).hexdigest()


@dataclass
class PendingAction:
    plan: ActionPlan
    tenant_id: UUID
    user_id: UUID
    connection_id: UUID
    conversation_id: UUID | None
    created: float
    state: ActionState = ActionState.PENDING
    confirmed_by: str | None = None
    consumed: set[str] = field(default_factory=set)
    result: "AgentAnswer | None" = None

    @property
    def planned(self) -> set[str]:
        return {arguments_digest(call.tool, call.arguments) for call in self.plan.calls}


class PendingActionStore:
    """Per-process ledger of previews awaiting a decision. Holds no record data
    beyond the plan the user was shown, and never credentials."""

    def __init__(self, ttl_seconds: float = 600, max_entries: int = 256) -> None:
        self.ttl_seconds, self.max_entries = ttl_seconds, max_entries
        self._actions: dict[UUID, PendingAction] = {}

    def create(
        self,
        context: TenantContext,
        connection_id: UUID,
        conversation_id: UUID | None,
        plan: ActionPlan,
    ) -> PendingAction:
        self._expire()
        if len(self._actions) >= self.max_entries:
            oldest = min(self._actions, key=lambda key: self._actions[key].created)
            self._actions.pop(oldest)
        # A new preview in the same conversation supersedes an older pending one.
        for existing in self._actions.values():
            if (
                existing.conversation_id == conversation_id
                and existing.user_id == context.user_id
                and existing.state is ActionState.PENDING
            ):
                existing.state = ActionState.CANCELLED
        action = PendingAction(
            plan=plan,
            tenant_id=context.tenant_id,
            user_id=context.user_id,
            connection_id=connection_id,
            conversation_id=conversation_id,
            created=monotonic(),
        )
        self._actions[plan.action_id] = action
        return action

    def get(self, context: TenantContext, action_id: UUID) -> PendingAction:
        self._expire()
        action = self._actions.get(action_id)
        if (
            action is None
            or action.tenant_id != context.tenant_id
            or action.user_id != context.user_id
        ):
            raise ActionNotFoundError()
        return action

    def pending_for(self, context: TenantContext, conversation_id: UUID) -> PendingAction | None:
        self._expire()
        candidates = [
            action
            for action in self._actions.values()
            if action.conversation_id == conversation_id
            and action.user_id == context.user_id
            and action.tenant_id == context.tenant_id
            and action.state is ActionState.PENDING
        ]
        return max(candidates, key=lambda action: action.created) if candidates else None

    def confirm(self, context: TenantContext, action_id: UUID, by: str) -> PendingAction:
        """PENDING -> CONFIRMED once. Later calls return the action unchanged."""
        action = self.get(context, action_id)
        if action.state in {ActionState.CANCELLED, ActionState.EXPIRED}:
            raise ActionClosedError()
        if action.state is ActionState.PENDING:
            action.state = ActionState.CONFIRMED
            action.confirmed_by = by
        return action

    def cancel(self, context: TenantContext, action_id: UUID) -> PendingAction:
        action = self.get(context, action_id)
        if action.state is ActionState.PENDING:
            action.state = ActionState.CANCELLED
        return action

    def finish(self, action: PendingAction, answer: "AgentAnswer", *, ok: bool) -> None:
        action.result = answer
        action.state = ActionState.COMPLETED if ok else ActionState.FAILED

    # --- ConfirmationLedger -----------------------------------------------------

    def consume(
        self,
        context: TenantContext,
        action_id: UUID,
        tool: str,
        arguments: dict[str, JsonValue],
    ) -> bool:
        try:
            action = self.get(context, action_id)
        except ActionNotFoundError:
            return False
        if action.state is not ActionState.CONFIRMED:
            return False
        digest = arguments_digest(tool, arguments)
        if digest not in action.planned or digest in action.consumed:
            return False
        action.consumed.add(digest)
        return True

    def _expire(self) -> None:
        now = monotonic()
        for action in self._actions.values():
            if action.state is ActionState.PENDING and now - action.created > self.ttl_seconds:
                action.state = ActionState.EXPIRED
