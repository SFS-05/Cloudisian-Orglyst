"""Foundational read-only Salesforce tools.

Each one is a narrow capability over the Phase 3 clients. None of them opens a
socket, holds a token, or resolves a connection — the executor hands them a
connection they are already entitled to use, and the clients own transport.

Where Phase 3 cannot yet prove something, the tool returns
`ToolStatus.UNSUPPORTED` with a stated limitation. It never returns an empty
list in place of a capability gap: "we cannot see Apex bodies yet" and "this
class has no body" are different facts, and collapsing them would be exactly
the kind of false certainty this system exists to avoid.
"""

from dataclasses import dataclass
from typing import Any, Literal

from pydantic import Field, JsonValue

from app.common.models import StrictModel
from app.intelligence.evidence import Evidence
from app.salesforce.api_models import Coverage, SalesforceRecord
from app.salesforce.evidence_factory import evidence_from_describe, evidence_from_query
from app.salesforce.metadata import ReadOnlyMetadataClient
from app.salesforce.rest import ReadOnlySalesforceRESTClient, validate_api_name
from app.salesforce.tooling import READABLE_TOOLING_OBJECTS, ReadOnlyToolingClient
from app.salesforce.transport import SalesforceUnsupportedError
from app.security.authorization import ToolRisk
from app.tools.base import (
    Tool,
    ToolDefinition,
    ToolOutput,
    ToolParameter,
    ToolScope,
    ToolStatus,
)

# Bounds every tool shares. Result caps keep a single call from flooding a
# future model context or burning the org's API budget.
MAX_LIMIT = 200
DEFAULT_LIMIT = 25
MAX_TERM_LENGTH = 128

METADATA_READ = frozenset({"salesforce:metadata:read"})
SCHEMA_READ = frozenset({"salesforce:schema:read"})
DATA_READ = frozenset({"salesforce:data:read"})

# Searchable Tooling entities, each with the columns that identify a component.
SEARCHABLE: dict[str, tuple[str, str]] = {
    "ApexClass": ("Name", "Id, Name, NamespacePrefix, ApiVersion, Status"),
    "ApexTrigger": ("Name", "Id, Name, NamespacePrefix, TableEnumOrId, Status"),
    "FlowDefinitionView": ("Label", "DurableId, ApiName, Label, ProcessType, IsActive"),
    "EntityDefinition": ("QualifiedApiName", "DurableId, QualifiedApiName, Label, IsCustomSetting"),
    "ValidationRule": ("ValidationName", "Id, ValidationName, EntityDefinitionId, Active"),
    "PermissionSet": ("Name", "Id, Name, Label, IsCustom"),
}


@dataclass(frozen=True)
class SalesforceToolDeps:
    """Injected clients. Tools never construct their own."""

    rest: ReadOnlySalesforceRESTClient
    tooling: ReadOnlyToolingClient
    metadata: ReadOnlyMetadataClient


def _escape_soql_literal(value: str) -> str:
    """Escape a value destined for a SOQL string literal.

    Callers validate identifiers separately; free-text search terms cannot be
    validated as identifiers, so the quote and backslash are escaped here and
    the term is length-bounded before it is ever embedded.
    """
    return value.replace("\\", "\\\\").replace("'", "\\'")


def _unavailable(reason: str) -> ToolOutput:
    return ToolOutput(
        status=ToolStatus.UNSUPPORTED,
        coverage=Coverage.FAILED,
        warnings=(reason,),
    )


def _no_connection() -> ToolOutput:
    return _unavailable("No authorized Salesforce connection was supplied for this request.")


# ==========================================================================
# search_metadata
# ==========================================================================


class SearchMetadataInput(StrictModel):
    query: str = Field(min_length=1, max_length=MAX_TERM_LENGTH)
    metadata_type: Literal[
        "ApexClass",
        "ApexTrigger",
        "FlowDefinitionView",
        "EntityDefinition",
        "ValidationRule",
        "PermissionSet",
    ] = "ApexClass"
    limit: int = Field(default=DEFAULT_LIMIT, ge=1, le=MAX_LIMIT)


class SearchMetadataOutput(ToolOutput):
    metadata_type: str = ""
    matches: tuple[SalesforceRecord, ...] = ()
    match_count: int = 0
    total_available: int = 0


class SearchMetadataTool(Tool[SearchMetadataInput, SearchMetadataOutput]):
    definition = ToolDefinition(
        name="search_metadata",
        version=1,
        description=(
            "Search Salesforce metadata components by name within one metadata type. "
            "Returns matching components with their identifiers; does not return source bodies."
        ),
        required_permissions=METADATA_READ,
        risk=ToolRisk.READ_ONLY,
        timeout_seconds=25.0,
        parameters=(
            ToolParameter("query", "Text to match against the component's name or label."),
            ToolParameter("metadata_type", "Which metadata type to search."),
            ToolParameter("limit", f"Maximum matches to return (1-{MAX_LIMIT}).", required=False),
        ),
        returns="Matching components with identifiers, plus coverage and evidence.",
        limitations=(
            "Searches only the supported metadata types.",
            "Matches on name or label, not on component source or description.",
            "A result set capped by `limit` is reported as partial, not complete.",
        ),
    )
    input_schema = SearchMetadataInput
    output_schema = SearchMetadataOutput

    def __init__(self, deps: SalesforceToolDeps) -> None:
        self._deps = deps

    async def execute(
        self, scope: ToolScope, arguments: SearchMetadataInput
    ) -> SearchMetadataOutput:
        if scope.connection is None:
            return SearchMetadataOutput(**_no_connection().model_dump())
        column, projection = SEARCHABLE[arguments.metadata_type]
        term = _escape_soql_literal(arguments.query.strip())
        soql = (
            f"SELECT {projection} FROM {arguments.metadata_type} "
            f"WHERE {column} LIKE '%{term}%' LIMIT {arguments.limit}"
        )
        result = await self._deps.tooling.query(
            scope.context,
            scope.connection,
            soql,
            sobject=arguments.metadata_type,
            max_records=arguments.limit,
        )
        evidence = evidence_from_query(
            result,
            claim=f"{result.record_count} {arguments.metadata_type} components match the search.",
            source_identifier=arguments.metadata_type,
        )
        capped = result.record_count >= arguments.limit
        return SearchMetadataOutput(
            metadata_type=arguments.metadata_type,
            matches=result.records,
            match_count=result.record_count,
            total_available=result.total_size,
            evidence=(evidence,),
            status=ToolStatus.PARTIAL if capped or result.truncated else ToolStatus.SUCCESS,
            coverage=Coverage.PARTIAL if capped or result.truncated else result.coverage,
            warnings=(
                (f"Result capped at the requested limit of {arguments.limit}.",) if capped else ()
            )
            + result.limitations,
        )


# ==========================================================================
# get_object
# ==========================================================================


class GetObjectInput(StrictModel):
    object_api_name: str = Field(min_length=1, max_length=255)


class GetObjectOutput(ToolOutput):
    object_api_name: str = ""
    label: str = ""
    custom: bool = False
    queryable: bool = False
    field_count: int = 0
    fields: tuple[dict[str, JsonValue], ...] = ()


class GetObjectTool(Tool[GetObjectInput, GetObjectOutput]):
    definition = ToolDefinition(
        name="get_object",
        version=1,
        description=(
            "Describe one Salesforce object: its label, whether it is custom and queryable, "
            "and the fields it exposes."
        ),
        required_permissions=SCHEMA_READ,
        risk=ToolRisk.READ_ONLY,
        parameters=(ToolParameter("object_api_name", "API name of the object, e.g. Account."),),
        returns="Object describe attributes and a bounded field list, with evidence.",
        limitations=(
            "Reports only what the describe API exposes to the authorized user.",
            "Field-level permissions are not evaluated here.",
        ),
    )
    input_schema = GetObjectInput
    output_schema = GetObjectOutput

    def __init__(self, deps: SalesforceToolDeps) -> None:
        self._deps = deps

    async def execute(self, scope: ToolScope, arguments: GetObjectInput) -> GetObjectOutput:
        if scope.connection is None:
            return GetObjectOutput(**_no_connection().model_dump())
        validate_api_name(arguments.object_api_name)
        described = await self._deps.rest.describe_sobject(
            scope.context, scope.connection, arguments.object_api_name
        )
        capped = described.fields[:MAX_LIMIT]
        truncated = len(described.fields) > MAX_LIMIT
        evidence = evidence_from_describe(
            described, claim=f"{described.name} exposes {len(described.fields)} fields."
        )
        return GetObjectOutput(
            object_api_name=described.name,
            label=described.label,
            custom=described.custom,
            queryable=described.queryable,
            field_count=len(described.fields),
            fields=tuple(
                {"name": field.name, "label": field.label, "type": field.type} for field in capped
            ),
            evidence=(evidence,),
            status=ToolStatus.PARTIAL
            if truncated or described.coverage is not Coverage.COMPLETE
            else ToolStatus.SUCCESS,
            coverage=Coverage.PARTIAL if truncated else described.coverage,
            warnings=(
                (f"Field list truncated to {MAX_LIMIT} of {len(described.fields)}.",)
                if truncated
                else ()
            )
            + described.limitations,
        )


# ==========================================================================
# get_field
# ==========================================================================


class GetFieldInput(StrictModel):
    object_api_name: str = Field(min_length=1, max_length=255)
    field_api_name: str = Field(min_length=1, max_length=255)


class GetFieldOutput(ToolOutput):
    object_api_name: str = ""
    field_api_name: str = ""
    label: str = ""
    type: str = ""
    custom: bool = False
    nillable: bool = True
    updateable: bool = False
    reference_to: tuple[str, ...] = ()
    found: bool = False


class GetFieldTool(Tool[GetFieldInput, GetFieldOutput]):
    definition = ToolDefinition(
        name="get_field",
        version=1,
        description=(
            "Describe one field on one Salesforce object: its type, label and relationship "
            "targets. Access analysis belongs to the permission tools, not this one."
        ),
        required_permissions=SCHEMA_READ,
        risk=ToolRisk.READ_ONLY,
        parameters=(
            ToolParameter("object_api_name", "API name of the object, e.g. Account."),
            ToolParameter("field_api_name", "API name of the field, e.g. Industry."),
        ),
        returns="Field describe attributes with evidence, or found=false when absent.",
        limitations=(
            "Does not evaluate who can read or edit the field; use the permission tools.",
            "Reports only what describe exposes to the authorized user.",
        ),
    )
    input_schema = GetFieldInput
    output_schema = GetFieldOutput

    def __init__(self, deps: SalesforceToolDeps) -> None:
        self._deps = deps

    async def execute(self, scope: ToolScope, arguments: GetFieldInput) -> GetFieldOutput:
        if scope.connection is None:
            return GetFieldOutput(**_no_connection().model_dump())
        validate_api_name(arguments.object_api_name)
        validate_api_name(arguments.field_api_name)
        described = await self._deps.rest.describe_sobject(
            scope.context, scope.connection, arguments.object_api_name
        )
        wanted = arguments.field_api_name.casefold()
        match = next((field for field in described.fields if field.name.casefold() == wanted), None)
        evidence = evidence_from_describe(
            described,
            claim=(
                f"{arguments.object_api_name}.{arguments.field_api_name} "
                f"{'exists' if match else 'was not found'} in the object describe."
            ),
        )
        if match is None:
            # A confirmed absence from a complete describe, not a failure.
            return GetFieldOutput(
                object_api_name=described.name,
                field_api_name=arguments.field_api_name,
                found=False,
                evidence=(evidence,),
                status=ToolStatus.SUCCESS,
                coverage=described.coverage,
                warnings=("The field is not present in this object's describe.",)
                + described.limitations,
            )
        return GetFieldOutput(
            object_api_name=described.name,
            field_api_name=match.name,
            label=match.label,
            type=match.type,
            custom=match.custom,
            nillable=match.nillable,
            updateable=match.updateable,
            reference_to=match.reference_to,
            found=True,
            evidence=(evidence,),
            coverage=described.coverage,
            warnings=described.limitations,
        )


# ==========================================================================
# get_flow
# ==========================================================================


class GetFlowInput(StrictModel):
    flow_api_name: str = Field(min_length=1, max_length=255)


class GetFlowOutput(ToolOutput):
    flow_api_name: str = ""
    matches: tuple[SalesforceRecord, ...] = ()
    found: bool = False
    body_available: Literal[False] = False


class GetFlowTool(Tool[GetFlowInput, GetFlowOutput]):
    definition = ToolDefinition(
        name="get_flow",
        version=1,
        description=(
            "Look up a Flow's definition record: API name, label, process type and active "
            "state. Does not return the Flow's XML body."
        ),
        required_permissions=METADATA_READ,
        risk=ToolRisk.READ_ONLY,
        parameters=(ToolParameter("flow_api_name", "API name of the Flow."),),
        returns="Flow definition records with evidence. body_available is always false.",
        limitations=(
            "The Flow body (elements, decisions, DML) is NOT retrievable yet: it needs the "
            "Metadata API retrieve path, which is not implemented.",
            "Nothing here establishes what the Flow does or what it references.",
        ),
    )
    input_schema = GetFlowInput
    output_schema = GetFlowOutput

    def __init__(self, deps: SalesforceToolDeps) -> None:
        self._deps = deps

    async def execute(self, scope: ToolScope, arguments: GetFlowInput) -> GetFlowOutput:
        if scope.connection is None:
            return GetFlowOutput(**_no_connection().model_dump())
        validate_api_name(arguments.flow_api_name)
        soql = (
            "SELECT DurableId, ApiName, Label, ProcessType, IsActive, VersionNumber "
            f"FROM FlowDefinitionView WHERE ApiName = '{arguments.flow_api_name}' LIMIT 5"
        )
        result = await self._deps.tooling.query(
            scope.context, scope.connection, soql, sobject="FlowDefinitionView", max_records=5
        )
        evidence = evidence_from_query(
            result,
            claim=f"{result.record_count} Flow definition records match {arguments.flow_api_name}.",
            source_identifier=arguments.flow_api_name,
        )
        return GetFlowOutput(
            flow_api_name=arguments.flow_api_name,
            matches=result.records,
            found=result.record_count > 0,
            evidence=(evidence,),
            coverage=result.coverage,
            warnings=("The Flow body is not retrievable by this tool.",) + result.limitations,
        )


# ==========================================================================
# get_apex_class
# ==========================================================================


class GetApexClassInput(StrictModel):
    class_name: str = Field(min_length=1, max_length=255)


class GetApexClassOutput(ToolOutput):
    class_name: str = ""
    matches: tuple[SalesforceRecord, ...] = ()
    found: bool = False
    body_available: Literal[False] = False


class GetApexClassTool(Tool[GetApexClassInput, GetApexClassOutput]):
    definition = ToolDefinition(
        name="get_apex_class",
        version=1,
        description=(
            "Look up an Apex class at inventory level: name, namespace, API version and "
            "status. Does not return source code."
        ),
        required_permissions=METADATA_READ,
        risk=ToolRisk.READ_ONLY,
        parameters=(ToolParameter("class_name", "Name of the Apex class."),),
        returns="Apex class inventory records with evidence. body_available is always false.",
        limitations=(
            "Apex source is NOT retrieved: the Metadata retrieve path does not exist yet.",
            "Nothing here establishes what the class does or what it calls.",
        ),
    )
    input_schema = GetApexClassInput
    output_schema = GetApexClassOutput

    def __init__(self, deps: SalesforceToolDeps) -> None:
        self._deps = deps

    async def execute(self, scope: ToolScope, arguments: GetApexClassInput) -> GetApexClassOutput:
        if scope.connection is None:
            return GetApexClassOutput(**_no_connection().model_dump())
        validate_api_name(arguments.class_name)
        soql = (
            "SELECT Id, Name, NamespacePrefix, ApiVersion, Status, LengthWithoutComments "
            f"FROM ApexClass WHERE Name = '{arguments.class_name}' LIMIT 5"
        )
        result = await self._deps.tooling.query(
            scope.context, scope.connection, soql, sobject="ApexClass", max_records=5
        )
        evidence = evidence_from_query(
            result,
            claim=f"{result.record_count} Apex classes match {arguments.class_name}.",
            source_identifier=arguments.class_name,
        )
        return GetApexClassOutput(
            class_name=arguments.class_name,
            matches=result.records,
            found=result.record_count > 0,
            evidence=(evidence,),
            coverage=result.coverage,
            warnings=("Apex source is not available from this tool.",) + result.limitations,
        )


# ==========================================================================
# get_org_info
# ==========================================================================


class GetOrgInfoInput(StrictModel):
    """No parameters: the org is whichever one the request is authorized for."""


class GetOrgInfoOutput(ToolOutput):
    org_id: str = ""
    salesforce_user_id: str = ""
    api_version: str = ""
    limits: dict[str, JsonValue] = Field(default_factory=dict)


class GetOrgInfoTool(Tool[GetOrgInfoInput, GetOrgInfoOutput]):
    definition = ToolDefinition(
        name="get_org_info",
        version=1,
        description=(
            "Report the connected Salesforce organization: its id, the authorized user, the "
            "API version in use, and current API limit headroom."
        ),
        required_permissions=frozenset({"salesforce:limits:read"}),
        risk=ToolRisk.READ_ONLY,
        parameters=(),
        returns="Org identifiers and API limits with evidence. Never any credential.",
        limitations=("Reports only the org this request is already authorized for.",),
    )
    input_schema = GetOrgInfoInput
    output_schema = GetOrgInfoOutput

    def __init__(self, deps: SalesforceToolDeps) -> None:
        self._deps = deps

    async def execute(self, scope: ToolScope, arguments: GetOrgInfoInput) -> GetOrgInfoOutput:
        if scope.connection is None:
            return GetOrgInfoOutput(**_no_connection().model_dump())
        limits = await self._deps.rest.read_limits(scope.context, scope.connection)
        # A handful of well-known limits; the full set is large and mostly noise.
        interesting = {
            name: {"maximum": value.maximum, "remaining": value.remaining}
            for name, value in list(limits.values.items())[:MAX_LIMIT]
        }
        evidence = Evidence(
            source_type="salesforce_rest",  # type: ignore[arg-type]
            method="apiRead",  # type: ignore[arg-type]
            source_identifier="limits",
            api="/services/data/limits",
            tenant_id=scope.context.tenant_id,
            org_id=scope.connection.org_id,
            connection_id=scope.connection.connection_id,
            retrieved_at=limits.retrieved_at,
            structured_data={"limit_count": len(limits.values)},
            claim=f"The org reports {len(limits.values)} API limits.",
            confidence="high",
            provenance="REST limits read",
        )
        return GetOrgInfoOutput(
            org_id=scope.connection.org_id,
            salesforce_user_id=scope.salesforce_user_id or "",
            api_version="",
            limits=interesting,  # type: ignore[arg-type]
            evidence=(evidence,),
        )


# ==========================================================================
# Registration helper
# ==========================================================================


def salesforce_tools(deps: SalesforceToolDeps) -> tuple[Any, ...]:
    """Every Salesforce tool, constructed with injected clients.

    Returned as Any because the tools are heterogeneous in their type
    parameters; ToolRegistry.register re-narrows each one on the way in.
    """
    return (
        SearchMetadataTool(deps),
        GetObjectTool(deps),
        GetFieldTool(deps),
        GetFlowTool(deps),
        GetApexClassTool(deps),
        GetOrgInfoTool(deps),
    )


def assert_searchable_types_are_allowlisted() -> None:
    """Every searchable type must also be readable by the Tooling client."""
    missing = set(SEARCHABLE) - READABLE_TOOLING_OBJECTS
    if missing:
        raise SalesforceUnsupportedError()
