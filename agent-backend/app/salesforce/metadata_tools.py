"""Salesforce custom objects and fields through a closed set of Tooling API operations.

What the connected Hosted MCP servers offer (audited against the real org):

  - metadata-experts / execute_metadata_action *generates* metadata (Flow XML, UI
    component schemas). It does not deploy anything to the org.
  - headless-360 recipes for custom objects and fields are guidance only: no steps.
  - headless-360 dispatch / dispatch_readonly call the org's REST API as the
    running user. They are generic proxies, so they are never offered to the model.

These tools use dispatch as the transport for exactly five operations the backend
builds itself: look up a custom object and its custom fields, read one custom
field, create a custom object, create a custom field. No path, method or body
comes from the model or the user; every spec is validated before a request exists.
Salesforce still enforces the user's own permissions on every call.
"""

import json
import re
from dataclasses import replace
from datetime import UTC, datetime
from typing import Literal, cast

from mcp.types import CallToolResult
from mcp.types import Tool as RemoteTool
from pydantic import Field, JsonValue, field_validator, model_validator

from app.common.errors import AuthorizationError
from app.common.models import StrictModel
from app.intelligence.evidence import (
    Completeness,
    Evidence,
    EvidenceMethod,
    EvidenceSystem,
    Grounding,
)
from app.salesforce.api_models import Coverage
from app.salesforce.connection_models import ConnectionRecord
from app.salesforce.mcp_adapter import MCPOutput, compact
from app.salesforce.mcp_client import HostedMCPClient
from app.security.authorization import ToolRisk
from app.security.secrets import redact_text
from app.tools.base import Tool, ToolDefinition, ToolScope, ToolStatus

LOOKUP_TOOL = "sf_meta_lookup"
FIELD_TOOL = "sf_meta_field"
CREATE_OBJECT_TOOL = "sf_meta_create_object"
CREATE_FIELD_TOOL = "sf_meta_create_field"
METADATA_TOOLS = (LOOKUP_TOOL, FIELD_TOOL, CREATE_OBJECT_TOOL, CREATE_FIELD_TOOL)

# The dispatch contract these tools rely on (headless-360, audited live).
DISPATCH_ARGUMENTS = frozenset({"url", "method", "body", "queryParams"})

CUSTOM_NAME = re.compile(r"[A-Za-z][A-Za-z0-9]{0,37}(?:_[A-Za-z0-9]+)*__c")
STANDARD_NAME = re.compile(r"[A-Za-z][A-Za-z0-9]{0,39}")
RECORD_ID = re.compile(r"[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?")
FieldType = Literal[
    "Text",
    "TextArea",
    "LongTextArea",
    "Number",
    "Currency",
    "Percent",
    "Date",
    "DateTime",
    "Checkbox",
    "Email",
    "Phone",
    "Url",
    "Picklist",
    "Lookup",
]
NUMERIC_TYPES = frozenset({"Number", "Currency", "Percent"})


def _label(value: str) -> str:
    text = value.strip()
    if not text or len(text) > 40 or re.search(r"[<>\"{}]", text):
        raise ValueError("Labels are 1-40 characters without markup.")
    return text


def _custom_name(value: str) -> str:
    if not CUSTOM_NAME.fullmatch(value) or "__" in value.removesuffix("__c"):
        raise ValueError("Custom API names look like Budget__c: letters, digits, single _.")
    return value


def _object_name(value: str) -> str:
    if CUSTOM_NAME.fullmatch(value) or STANDARD_NAME.fullmatch(value):
        return value
    raise ValueError("Not a Salesforce object API name.")


class CustomObjectSpec(StrictModel):
    api_name: str
    label: str
    plural_label: str
    name_field_label: str
    description: str | None = Field(default=None, max_length=255)

    @field_validator("api_name")
    @classmethod
    def _api(cls, value: str) -> str:
        return _custom_name(value)

    @field_validator("label", "plural_label")
    @classmethod
    def _labels(cls, value: str) -> str:
        return _label(value)

    @field_validator("name_field_label")
    @classmethod
    def _name_label(cls, value: str) -> str:
        text = value.strip()
        if not text or len(text) > 80:
            raise ValueError("The record name label is 1-80 characters.")
        return text


class CustomFieldSpec(StrictModel):
    object: str
    api_name: str
    label: str
    type: FieldType
    length: int | None = Field(default=None, ge=1, le=131072)
    precision: int | None = Field(default=None, ge=1, le=18)
    scale: int | None = Field(default=None, ge=0, le=17)
    picklist_values: list[str] = Field(default_factory=list, max_length=100)
    reference_to: str | None = None
    relationship_name: str | None = None
    description: str | None = Field(default=None, max_length=255)

    @field_validator("object")
    @classmethod
    def _object(cls, value: str) -> str:
        return _object_name(value)

    @field_validator("reference_to")
    @classmethod
    def _reference(cls, value: str | None) -> str | None:
        return None if value is None else _object_name(value)

    @field_validator("api_name")
    @classmethod
    def _api(cls, value: str) -> str:
        return _custom_name(value)

    @field_validator("label")
    @classmethod
    def _labels(cls, value: str) -> str:
        return _label(value)

    @field_validator("picklist_values")
    @classmethod
    def _values(cls, values: list[str]) -> list[str]:
        cleaned = [value.strip() for value in values]
        if any(not value or len(value) > 255 for value in cleaned):
            raise ValueError("Picklist values are 1-255 characters.")
        if len({value.lower() for value in cleaned}) != len(cleaned):
            raise ValueError("Picklist values must be unique.")
        return cleaned

    @field_validator("relationship_name")
    @classmethod
    def _relationship(cls, value: str | None) -> str | None:
        if value is not None and not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,39}", value):
            raise ValueError("Relationship names are letters, digits and _.")
        return value

    @model_validator(mode="after")
    def _shape(self) -> "CustomFieldSpec":
        if self.type == "Picklist" and not self.picklist_values:
            raise ValueError("A picklist needs at least one value.")
        if self.type != "Picklist" and self.picklist_values:
            raise ValueError("Only picklists take values.")
        if self.type == "Lookup" and not (self.reference_to and self.relationship_name):
            raise ValueError("A lookup needs the object it points to.")
        if self.type != "Lookup" and self.reference_to:
            raise ValueError("Only lookups point to another object.")
        if self.type in NUMERIC_TYPES:
            precision = self.precision or 18
            if (self.scale or 0) > precision:
                raise ValueError("Decimal places cannot exceed the total digits.")
        return self


def object_body(spec: CustomObjectSpec) -> dict[str, JsonValue]:
    metadata: dict[str, JsonValue] = {
        "label": spec.label,
        "pluralLabel": spec.plural_label,
        "nameField": {"label": spec.name_field_label, "type": "Text"},
        "deploymentStatus": "Deployed",
        "sharingModel": "ReadWrite",
    }
    if spec.description:
        metadata["description"] = spec.description
    return {"FullName": spec.api_name, "Metadata": metadata}


def field_body(spec: CustomFieldSpec) -> dict[str, JsonValue]:
    metadata: dict[str, JsonValue] = {"label": spec.label, "type": spec.type}
    if spec.type == "Text":
        metadata["length"] = min(spec.length or 255, 255)
    elif spec.type == "LongTextArea":
        metadata["length"] = max(256, spec.length or 32768)
        metadata["visibleLines"] = 3
    elif spec.type in NUMERIC_TYPES:
        metadata["precision"] = spec.precision or 18
        metadata["scale"] = (
            spec.scale if spec.scale is not None else (0 if spec.type == "Number" else 2)
        )
    elif spec.type == "Checkbox":
        metadata["defaultValue"] = "false"
    elif spec.type == "Picklist":
        metadata["valueSet"] = {
            "restricted": True,
            "valueSetDefinition": {
                "sorted": False,
                "value": [
                    {"fullName": value, "label": value, "default": False}
                    for value in spec.picklist_values
                ],
            },
        }
    elif spec.type == "Lookup":
        metadata["referenceTo"] = spec.reference_to
        metadata["relationshipName"] = spec.relationship_name
        metadata["relationshipLabel"] = spec.relationship_name
        metadata["deleteConstraint"] = "SetNull"
    if spec.description:
        metadata["description"] = spec.description
    return {"FullName": f"{spec.object}.{spec.api_name}", "Metadata": metadata}


def _literal(value: str) -> str:
    return "'" + value.replace("\\", "\\\\").replace("'", "\\'") + "'"


def object_query(api_name: str) -> str:
    developer_name = _custom_name(api_name).removesuffix("__c")
    return (
        "SELECT Id, DeveloperName, NamespacePrefix FROM CustomObject "
        f"WHERE DeveloperName = {_literal(developer_name)}"
    )


def fields_query(table: str) -> str:
    """Custom fields of one object: its CustomObject Id, or a standard object's name."""
    if not (RECORD_ID.fullmatch(table) or STANDARD_NAME.fullmatch(table)):
        raise ValueError("Not an object reference.")
    return (
        "SELECT Id, DeveloperName, TableEnumOrId FROM CustomField "
        f"WHERE TableEnumOrId = {_literal(table)} ORDER BY DeveloperName"
    )


def field_query(field_id: str) -> str:
    # Tooling returns the Metadata column only when exactly one row is selected.
    if not RECORD_ID.fullmatch(field_id):
        raise ValueError("Not a field Id.")
    return (
        "SELECT Id, DeveloperName, TableEnumOrId, Metadata FROM CustomField "
        f"WHERE Id = {_literal(field_id)}"
    )


def unwrap(data: JsonValue) -> JsonValue:
    """Dispatch wraps the API response: {status_code, body}. On errors the body is
    Salesforce's JSON as a *string* ({error_code, message, status_code, body})."""
    if isinstance(data, dict):
        for key in ("body", "response", "data", "result"):
            inner = data.get(key)
            if isinstance(inner, str) and inner.strip()[:1] in {"[", "{"}:
                try:
                    inner = json.loads(inner)
                except ValueError:
                    continue
            if isinstance(inner, dict | list) and not {"records", "id", "errors"} & set(data):
                return unwrap(inner)
    return data


def _payload(result: CallToolResult) -> tuple[bool, JsonValue, str]:
    texts = [item.text for item in result.content if item.type == "text"]
    joined = "\n".join(texts)
    data: JsonValue
    if result.structuredContent is not None:
        data = cast(dict[str, JsonValue], result.structuredContent)
    else:
        try:
            data = json.loads(joined) if joined.strip() else None
        except ValueError:
            data = {"text": joined[:4000]}
    # Salesforce's reason can be in the text or in structured content: keep both.
    raw = joined
    if result.structuredContent is not None:
        raw += " " + json.dumps(result.structuredContent, default=str)
    if result.isError:
        others = [item.model_dump(mode="json") for item in result.content if item.type != "text"]
        if others:
            raw += " " + json.dumps(others, default=str)
        if result.meta:
            raw += " " + json.dumps(result.meta, default=str)
    detail = redact_text(raw.replace("\r", " ").replace("\n", " ")).strip()[:1500]
    return (not result.isError), unwrap(data), detail


def errors_of(data: JsonValue, detail: str) -> str:
    """Salesforce's error codes and messages, or the raw detail."""
    items = data if isinstance(data, list) else [data]
    found = []
    for item in items:
        if isinstance(item, dict) and (item.get("errorCode") or item.get("message")):
            found.append(f"{item.get('errorCode', '')}: {item.get('message', '')}".strip(": "))
    listed = data.get("errors") if isinstance(data, dict) else None
    if isinstance(listed, list):
        found += [redact_text(json.dumps(error))[:200] for error in listed[:5]]
    return redact_text("; ".join(found))[:900] if found else detail


class _Dispatching:
    """Shared plumbing: identity checks, the fixed request, evidence."""

    client: HostedMCPClient
    connection: ConnectionRecord
    url: str
    remote: RemoteTool
    api_version: str

    def _check(self, scope: ToolScope) -> None:
        if (
            scope.connection_id != self.connection.connection_id
            or scope.org_id != self.connection.org_id
            or scope.context.user_id != self.connection.user_id
        ):
            raise AuthorizationError()
        scope.context.require_tenant(self.connection.tenant_id)

    def _path(self, suffix: str) -> str:
        return f"/services/data/v{self.api_version}/tooling/{suffix}"

    async def _get(self, scope: ToolScope, soql: str) -> tuple[bool, JsonValue, str]:
        arguments: dict[str, object] = {
            "url": self._path("query"),
            "method": "GET",
            "queryParams": {"q": soql},
        }
        result = await self.client.call(
            scope.context, self.connection, self.url, self.remote, arguments
        )
        return _payload(result)

    async def _post(
        self, scope: ToolScope, sobject: str, body: dict[str, JsonValue]
    ) -> tuple[bool, JsonValue, str]:
        arguments: dict[str, object] = {
            "url": self._path(f"sobjects/{sobject}"),
            "method": "POST",
            "headers": {"Content-Type": "application/json"},
            "body": body,
        }
        # A create is never resent: a lost response could mean it exists.
        result = await self.client.call(
            scope.context, self.connection, self.url, self.remote, arguments, idempotent=False
        )
        return _payload(result)

    def _evidence(self, scope: ToolScope, identifier: str, claim: str, data: JsonValue) -> Evidence:
        if scope.org_id is None or scope.connection_id is None:
            raise AuthorizationError()
        return Evidence(
            source_type=EvidenceSystem.SALESFORCE_MCP,
            method=EvidenceMethod.API_READ,
            source_identifier=identifier[:256],
            api="Salesforce Tooling API via Hosted MCP headless-360",
            tenant_id=scope.context.tenant_id,
            org_id=scope.org_id,
            connection_id=scope.connection_id,
            retrieved_at=datetime.now(UTC),
            claim=claim,
            confidence="high",
            grounding=Grounding.CONFIRMED,
            completeness=Completeness.COMPLETE,
            provenance="Official MCP SDK Streamable HTTP; server=headless-360; "
            f"tool={self.remote.name}; fixed Tooling API operation",
            structured_data={"result": compact(data), "server": "headless-360"},
            limitations=("Read as the authorized Salesforce user.",),
        )


def _records(data: JsonValue) -> list[dict[str, JsonValue]]:
    rows = data.get("records") if isinstance(data, dict) else None
    return [item for item in rows if isinstance(item, dict)] if isinstance(rows, list) else []


class LookupInput(StrictModel):
    object: str

    @field_validator("object")
    @classmethod
    def _object(cls, value: str) -> str:
        return _object_name(value)


class FieldInput(StrictModel):
    field_id: str = Field(pattern=r"^[A-Za-z0-9]{15}([A-Za-z0-9]{3})?$")


class MetadataLookupTool(_Dispatching, Tool[LookupInput, MCPOutput]):
    """Does a custom object exist, and which custom fields does an object have."""

    input_schema = LookupInput
    output_schema = MCPOutput

    def __init__(
        self,
        client: HostedMCPClient,
        connection: ConnectionRecord,
        url: str,
        remote: RemoteTool,
        api_version: str,
    ) -> None:
        self.client, self.connection, self.url = client, connection, url
        self.remote, self.api_version = remote, api_version
        self.definition = ToolDefinition(
            name=LOOKUP_TOOL,
            description="Look up a custom object's metadata and the custom fields of an object.",
            required_permissions=frozenset({"salesforce:mcp:read"}),
            risk=ToolRisk.READ_ONLY,
            timeout_seconds=min(60, client.settings.mcp_timeout_seconds * 2 + 5),
            source="salesforce_tooling_metadata",
            mcp_server="headless-360",
            mcp_tool_name=remote.name,
            read_only=True,
            returns="Whether the object exists (with its Id) and its custom fields.",
        )

    async def execute(self, scope: ToolScope, arguments: LookupInput) -> MCPOutput:
        self._check(scope)
        name = arguments.object
        found: dict[str, JsonValue] = {"object": name, "exists": None, "id": None, "fields": []}
        table = name
        if CUSTOM_NAME.fullmatch(name):
            ok, data, detail = await self._get(scope, object_query(name))
            if not ok or not isinstance(data, dict) or "records" not in data:
                return _failed("The custom-object lookup failed. " + errors_of(data, detail))
            local = [r for r in _records(data) if not r.get("NamespacePrefix")]
            found["exists"] = bool(local)
            if not local:
                return self._done(scope, found, f"No custom object {name} exists in the org.")
            table = str(local[0].get("Id"))
            found["id"] = table
        ok, data, detail = await self._get(scope, fields_query(table))
        if not ok or not isinstance(data, dict) or "records" not in data:
            return _failed("The custom-field lookup failed. " + errors_of(data, detail))
        found["exists"] = True if found["exists"] is None else found["exists"]
        found["fields"] = [
            {"id": record.get("Id"), "api_name": f"{record.get('DeveloperName')}__c"}
            for record in _records(data)
        ]
        count = len(cast(list[JsonValue], found["fields"]))
        return self._done(scope, found, f"{name} exists with {count} custom fields.")

    def _done(self, scope: ToolScope, found: dict[str, JsonValue], claim: str) -> MCPOutput:
        evidence = self._evidence(scope, f"tooling/CustomObject:{found['object']}", claim, found)
        return MCPOutput(
            status=ToolStatus.SUCCESS,
            coverage=Coverage.COMPLETE,
            result=found,
            parsed=found,
            evidence=(evidence,),
        )


class MetadataFieldTool(_Dispatching, Tool[FieldInput, MCPOutput]):
    """One custom field's metadata (type, label, lookup target) by Id."""

    input_schema = FieldInput
    output_schema = MCPOutput

    def __init__(
        self,
        client: HostedMCPClient,
        connection: ConnectionRecord,
        url: str,
        remote: RemoteTool,
        api_version: str,
    ) -> None:
        self.client, self.connection, self.url = client, connection, url
        self.remote, self.api_version = remote, api_version
        self.definition = replace(
            MetadataLookupTool(client, connection, url, remote, api_version).definition,
            name=FIELD_TOOL,
            description="Read one custom field's metadata by Id.",
            returns="The field's type, label and lookup target, read from Salesforce.",
        )

    async def execute(self, scope: ToolScope, arguments: FieldInput) -> MCPOutput:
        self._check(scope)
        ok, data, detail = await self._get(scope, field_query(arguments.field_id))
        records = _records(data)
        if not ok or len(records) != 1:
            return _failed("The custom-field read failed. " + errors_of(data, detail))
        record = records[0]
        raw = record.get("Metadata")
        metadata: dict[str, JsonValue] = raw if isinstance(raw, dict) else {}
        found: dict[str, JsonValue] = {
            "id": record.get("Id"),
            "api_name": f"{record.get('DeveloperName')}__c",
            "table": record.get("TableEnumOrId"),
            "type": metadata.get("type"),
            "label": metadata.get("label"),
            "reference_to": metadata.get("referenceTo"),
        }
        claim = f"Custom field {found['api_name']} exists with type {found['type']}."
        return MCPOutput(
            status=ToolStatus.SUCCESS,
            coverage=Coverage.COMPLETE,
            result=found,
            parsed=found,
            evidence=(self._evidence(scope, f"tooling/CustomField:{found['id']}", claim, found),),
        )


class _CreateBase(_Dispatching):
    def _write_definition(self, name: str, description: str) -> ToolDefinition:
        return ToolDefinition(
            name=name,
            description=description,
            required_permissions=frozenset({"salesforce:mcp:read", "salesforce:platform:admin"}),
            risk=ToolRisk.ADMIN,
            timeout_seconds=min(90, self.client.settings.mcp_timeout_seconds * 3 + 10),
            source="salesforce_tooling_metadata",
            mcp_server="headless-360",
            mcp_tool_name=self.remote.name,
            read_only=False,
            requires_confirmation=True,
            returns="Salesforce's response to one metadata change; a separate read verifies it.",
            limitations=("Subject to the user's Salesforce setup permissions.",),
        )

    def _write_output(self, ok: bool, data: JsonValue, detail: str, operation: str) -> MCPOutput:
        payload = data if isinstance(data, dict) else {}
        new_id = payload.get("id")
        success = ok and payload.get("success") is not False and isinstance(new_id, str)
        parsed: dict[str, JsonValue] = {
            "kind": "write",
            "operation": operation,
            "success": success,
            "id": new_id if success else None,
            "errors": None if success else errors_of(data, detail),
        }
        if success:
            return MCPOutput(
                status=ToolStatus.SUCCESS,
                coverage=Coverage.COMPLETE,
                result=compact(data),
                parsed=parsed,
                warnings=("Salesforce accepted the change; a separate read verifies it.",),
            )
        return MCPOutput(
            status=ToolStatus.FAILED,
            coverage=Coverage.FAILED,
            parsed=parsed,
            warnings=("Salesforce rejected the change. " + str(parsed["errors"]),),
        )


class CreateObjectTool(_CreateBase, Tool[CustomObjectSpec, MCPOutput]):
    input_schema = CustomObjectSpec
    output_schema = MCPOutput

    def __init__(
        self,
        client: HostedMCPClient,
        connection: ConnectionRecord,
        url: str,
        remote: RemoteTool,
        api_version: str,
    ) -> None:
        self.client, self.connection, self.url = client, connection, url
        self.remote, self.api_version = remote, api_version
        self.definition = self._write_definition(
            CREATE_OBJECT_TOOL, "Create one custom object (label, plural label, record name)."
        )

    async def execute(self, scope: ToolScope, arguments: CustomObjectSpec) -> MCPOutput:
        self._check(scope)
        ok, data, detail = await self._post(scope, "CustomObject", object_body(arguments))
        return self._write_output(ok, data, detail, "create_custom_object")


class CreateFieldTool(_CreateBase, Tool[CustomFieldSpec, MCPOutput]):
    input_schema = CustomFieldSpec
    output_schema = MCPOutput

    def __init__(
        self,
        client: HostedMCPClient,
        connection: ConnectionRecord,
        url: str,
        remote: RemoteTool,
        api_version: str,
    ) -> None:
        self.client, self.connection, self.url = client, connection, url
        self.remote, self.api_version = remote, api_version
        self.definition = self._write_definition(
            CREATE_FIELD_TOOL, "Create one custom field on an object."
        )

    async def execute(self, scope: ToolScope, arguments: CustomFieldSpec) -> MCPOutput:
        self._check(scope)
        ok, data, detail = await self._post(scope, "CustomField", field_body(arguments))
        return self._write_output(ok, data, detail, "create_custom_field")


def _failed(message: str) -> MCPOutput:
    return MCPOutput(
        status=ToolStatus.FAILED,
        coverage=Coverage.FAILED,
        warnings=(redact_text(message)[:700],),
    )


def dispatch_contract_ok(remote: RemoteTool) -> bool:
    """The live dispatch tool still takes the arguments these operations send."""
    schema = remote.inputSchema if isinstance(remote.inputSchema, dict) else {}
    properties = schema.get("properties")
    required = schema.get("required", [])
    return (
        isinstance(properties, dict)
        and {"url", "method"} <= set(properties)
        and ("queryParams" in properties or remote.name == "dispatch")
        and ("body" in properties or remote.name == "dispatch_readonly")
        and isinstance(required, list)
        and set(required) <= DISPATCH_ARGUMENTS
    )


GRANT_TOOL = "sf_meta_grant_access"
ACCESS_PERMISSION_SET = "Inspector_AI_Access"


class GrantInput(StrictModel):
    object: str
    fields: list[str] = Field(default_factory=list, max_length=50)
    object_permissions: bool = False

    @field_validator("object")
    @classmethod
    def _object(cls, value: str) -> str:
        return _object_name(value)

    @field_validator("fields")
    @classmethod
    def _fields(cls, values: list[str]) -> list[str]:
        return [_custom_name(value) for value in values]


class GrantAccessTool(_Dispatching, Tool[GrantInput, MCPOutput]):
    """Give the running user access to new metadata, through one permission set.

    Fields created through the API have no field-level security, so without this
    even the user who created them cannot read or fill them. The grant is scoped:
    one dedicated permission set, assigned to the running user only, with object
    CRUD on a new custom object and read/edit on each new field.
    """

    input_schema = GrantInput
    output_schema = MCPOutput

    def __init__(
        self,
        client: HostedMCPClient,
        connection: ConnectionRecord,
        url: str,
        reader: RemoteTool,
        writer: RemoteTool,
        api_version: str,
    ) -> None:
        self.client, self.connection, self.url = client, connection, url
        self.remote, self.writer, self.api_version = reader, writer, api_version
        self.definition = ToolDefinition(
            name=GRANT_TOOL,
            description="Grant the running user access to new custom metadata.",
            required_permissions=frozenset({"salesforce:mcp:read", "salesforce:platform:admin"}),
            risk=ToolRisk.ADMIN,
            timeout_seconds=min(120, client.settings.mcp_timeout_seconds * 4 + 20),
            source="salesforce_tooling_metadata",
            mcp_server="headless-360",
            mcp_tool_name=writer.name,
            read_only=False,
            requires_confirmation=True,
            returns="The permission set used and what was granted.",
            limitations=("Only the running user is assigned; no profile is modified.",),
        )

    def _data(self, suffix: str) -> str:
        return f"/services/data/v{self.api_version}/{suffix}"

    async def _query(self, scope: ToolScope, soql: str) -> list[dict[str, JsonValue]] | None:
        arguments: dict[str, object] = {
            "url": self._data("query"),
            "method": "GET",
            "queryParams": {"q": soql},
        }
        result = await self.client.call(
            scope.context, self.connection, self.url, self.remote, arguments
        )
        ok, data, _ = _payload(result)
        return _records(data) if ok and isinstance(data, dict) and "records" in data else None

    async def _create(
        self, scope: ToolScope, sobject: str, body: dict[str, JsonValue]
    ) -> tuple[str | None, str]:
        arguments: dict[str, object] = {
            "url": self._data(f"sobjects/{sobject}"),
            "method": "POST",
            "headers": {"Content-Type": "application/json"},
            "body": body,
        }
        result = await self.client.call(
            scope.context, self.connection, self.url, self.writer, arguments, idempotent=False
        )
        ok, data, detail = _payload(result)
        new_id = data.get("id") if isinstance(data, dict) else None
        if ok and isinstance(new_id, str):
            return new_id, ""
        return None, errors_of(data, detail)

    async def execute(self, scope: ToolScope, arguments: GrantInput) -> MCPOutput:
        self._check(scope)
        user = self.connection.salesforce_user_id
        if not RECORD_ID.fullmatch(user):
            return _failed("The connected Salesforce user Id is not available.")
        done: list[str] = []
        rows = await self._query(
            scope,
            f"SELECT Id FROM PermissionSet WHERE Name = {_literal(ACCESS_PERMISSION_SET)} LIMIT 1",
        )
        if rows is None:
            return _failed("Could not read permission sets.")
        if rows:
            permission_set = str(rows[0].get("Id"))
        else:
            created, error = await self._create(
                scope,
                "PermissionSet",
                {
                    "Name": ACCESS_PERMISSION_SET,
                    "Label": "Inspector AI Access",
                    "Description": "Access to metadata created through Salesforce Inspector AI.",
                },
            )
            if created is None:
                return _failed("Creating the permission set failed. " + error)
            permission_set = created
            done.append("created permission set Inspector AI Access")
        assigned = await self._query(
            scope,
            "SELECT Id FROM PermissionSetAssignment WHERE PermissionSetId = "
            f"{_literal(permission_set)} AND AssigneeId = {_literal(user)} LIMIT 1",
        )
        if assigned is None:
            return _failed("Could not read permission set assignments.")
        if not assigned:
            created, error = await self._create(
                scope,
                "PermissionSetAssignment",
                {"PermissionSetId": permission_set, "AssigneeId": user},
            )
            if created is None:
                return _failed("Assigning the permission set failed. " + error)
            done.append("assigned it to you")
        if arguments.object_permissions:
            existing = await self._query(
                scope,
                "SELECT Id FROM ObjectPermissions WHERE ParentId = "
                f"{_literal(permission_set)} AND SobjectType = "
                f"{_literal(arguments.object)} LIMIT 1",
            )
            if existing is None:
                return _failed("Could not read object permissions.")
            if not existing:
                created, error = await self._create(
                    scope,
                    "ObjectPermissions",
                    {
                        "ParentId": permission_set,
                        "SobjectType": arguments.object,
                        "PermissionsRead": True,
                        "PermissionsCreate": True,
                        "PermissionsEdit": True,
                        "PermissionsDelete": True,
                    },
                )
                if created is None:
                    return _failed(f"Granting access to {arguments.object} failed. " + error)
                done.append(f"read/create/edit/delete on {arguments.object}")
        granted: list[str] = []
        for name in arguments.fields:
            qualified = f"{arguments.object}.{name}"
            created, error = await self._create(
                scope,
                "FieldPermissions",
                {
                    "ParentId": permission_set,
                    "SobjectType": arguments.object,
                    "Field": qualified,
                    "PermissionsRead": True,
                    "PermissionsEdit": True,
                },
            )
            if created is None and "DUPLICATE" not in error.upper():
                return _failed(f"Granting access to {qualified} failed. " + error)
            granted.append(name)
        if granted:
            done.append("read/edit on " + ", ".join(granted))
        summary: dict[str, JsonValue] = {
            "permission_set": permission_set,
            "permission_set_name": ACCESS_PERMISSION_SET,
            "granted": list(done),
        }
        return MCPOutput(
            status=ToolStatus.SUCCESS,
            coverage=Coverage.COMPLETE,
            result=summary,
            parsed={"kind": "write", "operation": "grant_access", "success": True, **summary},
            warnings=("Access was granted through one permission set assigned to you.",),
        )


CAPABILITY_TOOL = "sf_meta_capabilities"


class NoInput(StrictModel):
    pass


class MetadataCapabilityTool(_Dispatching, Tool[NoInput, MCPOutput]):
    """Which metadata types this connection may create, as Salesforce reports it.

    The Tooling describe of each type says `createable` for the running session.
    Audited on the real org: CustomField is createable; CustomObject is not (it
    needs the Metadata API, which this MCP grant does not include).
    """

    input_schema = NoInput
    output_schema = MCPOutput

    def __init__(
        self,
        client: HostedMCPClient,
        connection: ConnectionRecord,
        url: str,
        remote: RemoteTool,
        api_version: str,
    ) -> None:
        self.client, self.connection, self.url = client, connection, url
        self.remote, self.api_version = remote, api_version
        self.definition = replace(
            MetadataLookupTool(client, connection, url, remote, api_version).definition,
            name=CAPABILITY_TOOL,
            description="Report whether custom objects and custom fields can be created.",
            returns="createable flags for CustomObject and CustomField, from Salesforce.",
        )

    async def _createable(self, scope: ToolScope, sobject: str) -> bool | None:
        arguments: dict[str, object] = {
            "url": self._path(f"sobjects/{sobject}/describe"),
            "method": "GET",
        }
        result = await self.client.call(
            scope.context, self.connection, self.url, self.remote, arguments
        )
        ok, data, _ = _payload(result)
        if not ok or not isinstance(data, dict) or "createable" not in data:
            return None
        return data.get("createable") is True

    async def execute(self, scope: ToolScope, arguments: NoInput) -> MCPOutput:
        self._check(scope)
        found: dict[str, JsonValue] = {
            "object_createable": await self._createable(scope, "CustomObject"),
            "field_createable": await self._createable(scope, "CustomField"),
        }
        claim = (
            f"CustomObject createable: {found['object_createable']}; "
            f"CustomField createable: {found['field_createable']}."
        )
        return MCPOutput(
            status=ToolStatus.SUCCESS,
            coverage=Coverage.COMPLETE,
            result=found,
            parsed=found,
            evidence=(
                self._evidence(scope, "tooling/describe:CustomObject,CustomField", claim, found),
            ),
        )
