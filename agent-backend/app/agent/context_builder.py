import json
from dataclasses import dataclass
from uuid import UUID

from app.agent.evidence_manager import EvidenceManager
from app.common.errors import ContextLimitError, ToolValidationError
from app.intelligence.evidence import Evidence
from app.llm.models import ChatMessage
from app.security.prompt_injection import separate_messages
from app.security.secrets import redact, redact_text, sensitive_key
from app.security.tenant import TenantContext


@dataclass(frozen=True)
class BuiltContext:
    messages: tuple[ChatMessage, ...]
    evidence_ids: tuple[UUID, ...]
    byte_count: int


class ContextBuilder:
    def __init__(self, max_bytes: int, max_items: int) -> None:
        self.max_bytes = max_bytes
        self.max_items = max_items

    def build(
        self,
        context: TenantContext,
        question: str,
        evidence: tuple[Evidence, ...],
        relevant_ids: frozenset[UUID],
        allowed_fields: frozenset[str],
        org_id: str,
        connection_id: UUID,
    ) -> BuiltContext:
        EvidenceManager().validate(context, evidence, org_id, connection_id)
        if not relevant_ids.issubset({item.evidence_id for item in evidence}):
            raise ToolValidationError()
        selected = tuple(item for item in evidence if item.evidence_id in relevant_ids)
        if len(selected) > self.max_items:
            raise ContextLimitError()
        # Projection is supplied by trusted tool code, never a model or the HTTP caller.
        # Raw metadata/free-form content is deliberately excluded in Phase 1.
        records = [
            {
                "evidence_id": str(item.evidence_id),
                "source_type": item.source_type,
                "source_identifier": redact_text(item.source_identifier),
                "retrieved_at": item.retrieved_at.isoformat(),
                "confidence": item.confidence,
                "provenance": redact_text(item.provenance),
                "limitations": [redact_text(value) for value in item.limitations],
                "data": redact(
                    {
                        key: value
                        for key, value in item.structured_data.items()
                        if key in allowed_fields and not sensitive_key(key)
                    }
                ),
            }
            for item in selected
        ]
        messages = separate_messages(redact_text(question), json.dumps(records, ensure_ascii=True))
        byte_count = sum(len(message.content.encode("utf-8")) for message in messages)
        if byte_count > self.max_bytes:
            raise ContextLimitError()
        return BuiltContext(messages, tuple(item.evidence_id for item in selected), byte_count)
