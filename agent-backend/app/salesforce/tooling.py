from typing import Annotated, Protocol

from pydantic import Field

from app.common.models import StrictModel
from app.intelligence.evidence import Evidence
from app.salesforce.models import SalesforceConnection
from app.security.tenant import TenantContext

APIName = Annotated[str, Field(pattern=r"^[A-Za-z][A-Za-z0-9_]{0,79}$")]


class FieldReference(StrictModel):
    object_api_name: APIName
    field_api_name: APIName


class SalesforceToolingClient(Protocol):
    """Reserved typed read contract; no SOQL or arbitrary HTTP surface."""

    async def find_field_dependencies(
        self,
        context: TenantContext,
        connection: SalesforceConnection,
        field: FieldReference,
    ) -> tuple[Evidence, ...]: ...
