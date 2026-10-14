from uuid import UUID

from app.common.errors import TenantIsolationError
from app.common.models import StrictModel


class TenantContext(StrictModel):
    tenant_id: UUID
    user_id: UUID
    permissions: frozenset[str] = frozenset()

    def require_tenant(self, tenant_id: UUID) -> None:
        if self.tenant_id != tenant_id:
            raise TenantIsolationError()
