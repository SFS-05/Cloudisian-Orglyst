from datetime import UTC, datetime
from uuid import UUID

from app.common.errors import TenantIsolationError, ToolValidationError
from app.intelligence.evidence import Evidence, is_future_timestamp
from app.security.tenant import TenantContext


class EvidenceManager:
    def validate(
        self,
        context: TenantContext,
        items: tuple[Evidence, ...],
        org_id: str,
        connection_id: UUID,
    ) -> None:
        seen: set[UUID] = set()
        for item in items:
            context.require_tenant(item.tenant_id)
            if item.org_id != org_id or item.connection_id != connection_id:
                raise TenantIsolationError()
            if item.evidence_id in seen or is_future_timestamp(
                item.retrieved_at, datetime.now(UTC)
            ):
                raise ToolValidationError()
            seen.add(item.evidence_id)
