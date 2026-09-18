from typing import Protocol

from app.salesforce.models import SalesforceConnection, SalesforceLimits
from app.security.tenant import TenantContext


class SalesforceRESTClient(Protocol):
    async def read_limits(
        self,
        context: TenantContext,
        connection: SalesforceConnection,
    ) -> SalesforceLimits: ...


class SalesforceClient(Protocol):
    @property
    def rest(self) -> SalesforceRESTClient: ...
