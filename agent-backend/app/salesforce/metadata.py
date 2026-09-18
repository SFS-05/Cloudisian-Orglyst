from typing import Protocol

from app.intelligence.evidence import Evidence
from app.salesforce.models import SalesforceConnection
from app.salesforce.tooling import APIName
from app.security.tenant import TenantContext


class SalesforceMetadataClient(Protocol):
    """Read-only contract; SOAP retrieval and normalization are deliberately deferred."""

    async def read_flow(
        self,
        context: TenantContext,
        connection: SalesforceConnection,
        flow_api_name: APIName,
    ) -> Evidence: ...
