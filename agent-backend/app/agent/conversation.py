from dataclasses import dataclass, field
from time import monotonic
from uuid import UUID, uuid4

from app.agent.intent import ConversationFocus
from app.common.errors import AuthorizationError, ResourceLimitError
from app.security.tenant import TenantContext


@dataclass
class Conversation:
    tenant_id: UUID
    user_id: UUID
    connection_id: UUID | None
    touched: float
    questions: list[str] = field(default_factory=list)
    busy: bool = False
    # What follow-ups may refer to: object names, record names and ids only.
    focus: ConversationFocus = field(default_factory=ConversationFocus)


class ConversationStore:
    """Small per-app, expiring memory; no evidence, credentials or model answers are retained.

    A conversation may start before Salesforce is connected (general chat) and
    continue after; it is then bound to that connection and cannot move again.
    Someone else's conversation is refused; one that no longer exists (expired,
    or from before a restart) is replaced by a new one.
    """

    def __init__(self, max_entries: int = 128, ttl_seconds: float = 900) -> None:
        self.entries: dict[UUID, Conversation] = {}
        self.max_entries, self.ttl_seconds = max_entries, ttl_seconds

    def acquire(
        self,
        context: TenantContext,
        connection_id: UUID | None,
        conversation_id: UUID | None,
    ) -> tuple[UUID, Conversation]:
        now = monotonic()
        self.entries = {
            key: value
            for key, value in self.entries.items()
            if value.busy or now - value.touched < self.ttl_seconds
        }
        if conversation_id is not None and conversation_id not in self.entries:
            # Expired, or from before a restart: nothing of it is left to protect or
            # continue, so the question starts a new conversation (its id is returned).
            conversation_id = None
        if conversation_id is not None:
            value = self.entries[conversation_id]
            if (
                value.tenant_id != context.tenant_id
                or value.user_id != context.user_id
                or (
                    value.connection_id is not None
                    and connection_id is not None
                    and value.connection_id != connection_id
                )
            ):
                raise AuthorizationError()
            if value.connection_id is None:
                value.connection_id = connection_id
            if value.busy:
                raise ResourceLimitError()
        else:
            if len(self.entries) >= self.max_entries:
                raise ResourceLimitError()
            conversation_id = uuid4()
            value = Conversation(context.tenant_id, context.user_id, connection_id, now)
            self.entries[conversation_id] = value
        value.busy, value.touched = True, now
        return conversation_id, value
