"""Read-only Salesforce Tooling API client.

Kept generic — a caller supplies SOQL, not an endpoint — because the Tooling
objects later phases need (ApexClass, Flow, EntityDefinition, FieldDefinition,
MetadataComponentDependency) are too many to enumerate as methods, and hard-
coding one feature's query into the client is how a transport becomes a
feature.

Generic is not the same as open: `sobject` is validated against an allowlist,
SOQL is validated as a read, and there is no method that accepts a URL.
"""

from typing import Annotated, Protocol

from pydantic import Field

from app.common.errors import SalesforceError
from app.common.models import StrictModel
from app.config.settings import Settings
from app.salesforce.api_models import ApiKind, SalesforcePage, SalesforceQueryResult
from app.salesforce.models import SalesforceConnection
from app.salesforce.rest import ReadOnlySalesforceRESTClient, validate_api_name
from app.salesforce.transport import SalesforceTransport
from app.security.authorization import require_permission
from app.security.tenant import TenantContext

APIName = Annotated[str, Field(pattern=r"^[A-Za-z][A-Za-z0-9_]{0,79}$")]


class FieldReference(StrictModel):
    """An object/field pair used by dependency reads."""

    object_api_name: APIName
    field_api_name: APIName


# Tooling objects this client may be pointed at. An allowlist rather than a
# denylist: a new object is a deliberate addition, and an agent tool cannot
# reach a Tooling entity nobody reviewed.
READABLE_TOOLING_OBJECTS = frozenset(
    {
        "ApexClass",
        "ApexTrigger",
        "ApexCodeCoverageAggregate",
        "ApexTestResult",
        "EntityDefinition",
        "FieldDefinition",
        "Flow",
        "FlowDefinition",
        "FlowDefinitionView",
        "FlowVersionView",
        "Layout",
        "MetadataComponentDependency",
        "PermissionSet",
        "PermissionSetAssignment",
        "Profile",
        "ValidationRule",
        "CustomField",
        "CustomObject",
        "User",
        "UserRole",
        "ObjectPermissions",
        "FieldPermissions",
        "EmailTemplate",
        "StaticResource",
        "LightningComponentBundle",
        "AuraDefinitionBundle",
    }
)


class SalesforceToolingClient(Protocol):
    """Typed read contract; no arbitrary HTTP surface."""

    async def query(
        self,
        context: TenantContext,
        connection: SalesforceConnection,
        soql: str,
        *,
        sobject: str,
        max_records: int | None = ...,
        max_pages: int | None = ...,
    ) -> SalesforceQueryResult: ...


class ReadOnlyToolingClient:
    def __init__(
        self,
        transport: SalesforceTransport,
        settings: Settings,
        rest: ReadOnlySalesforceRESTClient,
    ) -> None:
        self._transport = transport
        self._settings = settings
        # The page walk, budget handling and locator validation are identical to
        # REST; reusing them keeps one implementation rather than two that drift.
        self._rest = rest

    @property
    def _version(self) -> str:
        return self._settings.salesforce_api_version

    async def query(
        self,
        context: TenantContext,
        connection: SalesforceConnection,
        soql: str,
        *,
        sobject: str,
        max_records: int | None = None,
        max_pages: int | None = None,
    ) -> SalesforceQueryResult:
        """Run a Tooling SOQL query against an allowlisted object."""
        require_permission(context, "salesforce:metadata:read")
        self._require_readable(sobject)
        return await self._rest._query(
            context,
            connection,
            soql,
            api=ApiKind.TOOLING,
            base=f"/services/data/v{self._version}/tooling/query",
            operation="tooling_query",
            max_records=max_records,
            max_pages=max_pages,
        )

    async def query_more(
        self, context: TenantContext, connection: SalesforceConnection, next_records_url: str
    ) -> SalesforcePage:
        require_permission(context, "salesforce:metadata:read")
        data, _ = await self._transport.request(
            context,
            connection,
            api=ApiKind.TOOLING,
            operation="tooling_query_more",
            path=self._rest._validate_locator(next_records_url),
        )
        return self._rest._page(data)

    async def get(
        self,
        context: TenantContext,
        connection: SalesforceConnection,
        *,
        sobject: str,
        record_id: str,
    ) -> dict[str, object]:
        """Read one Tooling record by id."""
        require_permission(context, "salesforce:metadata:read")
        self._require_readable(sobject)
        identifier = validate_api_name(record_id)
        data, _ = await self._transport.request(
            context,
            connection,
            api=ApiKind.TOOLING,
            operation="tooling_get",
            path=f"/services/data/v{self._version}/tooling/sobjects/{sobject}/{identifier}",
        )
        if not isinstance(data, dict):
            raise SalesforceError()
        return dict(data)

    @staticmethod
    def _require_readable(sobject: str) -> str:
        name = validate_api_name(sobject)
        if name not in READABLE_TOOLING_OBJECTS:
            # Unsupported rather than forbidden: the object may be perfectly
            # legitimate, it simply has not been reviewed for agent access.
            from app.salesforce.transport import SalesforceUnsupportedError

            raise SalesforceUnsupportedError()
        return name


class FieldDependencyQuery:
    """Builds the dependency SOQL later phases need, without embedding it in the client."""

    @staticmethod
    def for_field(object_api_name: str, field_api_name: str) -> str:
        validate_api_name(object_api_name)
        validate_api_name(field_api_name)
        return (
            "SELECT MetadataComponentId, MetadataComponentName, MetadataComponentType, "
            "RefMetadataComponentId, RefMetadataComponentName, RefMetadataComponentType "
            "FROM MetadataComponentDependency "
            f"WHERE RefMetadataComponentName = '{field_api_name}' "
            "AND RefMetadataComponentType = 'CustomField'"
        )


__all__ = [
    "APIName",
    "FieldReference",
    "FieldDependencyQuery",
    "READABLE_TOOLING_OBJECTS",
    "ReadOnlyToolingClient",
    "SalesforceToolingClient",
]
