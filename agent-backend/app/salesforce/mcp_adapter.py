"""Normalize discovered MCP reads into the existing tool and evidence contracts."""

import json
import re
from dataclasses import replace
from datetime import UTC, datetime
from typing import Any, cast

from mcp.types import CallToolResult
from mcp.types import Tool as RemoteTool
from pydantic import BaseModel, Field, JsonValue, create_model

from app.agent.policy import TOOL_RISK, ActionRisk
from app.common.errors import ApplicationError, AuthorizationError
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
from app.salesforce.mcp_client import HostedMCPClient
from app.salesforce.mcp_policy import (
    ReadPolicy,
    ToolCapability,
    execution_schema,
    validate_arguments,
)
from app.salesforce.mcp_results import (
    parse_object_index,
    parse_object_schema,
    parse_query,
    parse_search,
)
from app.salesforce.metadata import ReadOnlyMetadataClient
from app.security.authorization import ToolRisk
from app.security.secrets import redact_text, sensitive_key
from app.tools.base import Tool, ToolDefinition, ToolOutput, ToolScope, ToolStatus


class MCPOutput(ToolOutput):
    result: JsonValue = None
    # Deterministic, typed extraction of the full (unprojected) response for
    # trusted workflow code. `result` stays the bounded model/UI projection.
    parsed: JsonValue = None


OBJECT_ARGUMENTS = ("objects", "object-name", "sobject-name")


def parse_result(name: str, data: JsonValue, arguments: dict[str, JsonValue]) -> JsonValue:
    """Tool-specific parsing; None when the shape is not recognized."""
    if name == "getObjectSchema":
        requested = next(
            (
                value
                for key in OBJECT_ARGUMENTS
                if isinstance(value := arguments.get(key), str) and value
            ),
            None,
        )
        if requested:
            schema = parse_object_schema(data, requested)
            return {
                "kind": "schema",
                "requested": requested,
                "schema": schema.model_dump(mode="json") if schema else None,
            }
        return {
            "kind": "index",
            "objects": [item.model_dump(mode="json") for item in parse_object_index(data)],
        }
    if name == "find":
        found = parse_search(data)
        return {"kind": "search", "result": found.model_dump(mode="json") if found else None}
    if name in {"soqlQuery", "getRelatedRecords", "listRecentSobjectRecords"}:
        rows = parse_query(data)
        return {"kind": "query", "result": rows.model_dump(mode="json") if rows else None}
    return None


class FlowLookupInput(StrictModel):
    flow_name: str = Field(min_length=1, max_length=255)


def compact(value: JsonValue, depth: int = 0) -> JsonValue:
    """Remote content is untrusted data, bounded and redacted before model/UI exposure."""
    if depth > 5:
        return "[omitted: depth budget]"
    if isinstance(value, dict):
        return {
            redact_text(key)[:100]: compact(item, depth + 1)
            for key, item in list(value.items())[:40]
            if not sensitive_key(key)
        }
    if isinstance(value, list):
        return [compact(item, depth + 1) for item in value[:25]]
    if isinstance(value, str):
        return redact_text(value)[:1500]
    return value


def normalize(
    result: CallToolResult,
    scope: ToolScope,
    server: str,
    name: str,
    arguments: dict[str, JsonValue] | None = None,
) -> MCPOutput:
    if result.isError:
        details = " ".join(
            item.text.replace("\r", " ").replace("\n", " ")
            for item in result.content
            if item.type == "text"
        )
        safe_detail = redact_text(details).strip()[:500]
        warning = "The remote MCP tool rejected the read request."
        if safe_detail:
            warning += " " + safe_detail
        return MCPOutput(
            status=ToolStatus.FAILED,
            coverage=Coverage.FAILED,
            warnings=(warning, "No Salesforce evidence was established by the failed read."),
        )
    if scope.org_id is None or scope.connection_id is None:
        raise AuthorizationError()
    data: JsonValue
    if result.structuredContent is not None:
        data = cast(dict[str, JsonValue], result.structuredContent)
    elif result.content and all(item.type == "text" for item in result.content):
        texts = [item.text for item in result.content if item.type == "text"]
        try:
            data = json.loads("\n".join(texts))
        except ValueError:
            data = {"text": "\n".join(texts)}
    else:
        return MCPOutput(
            status=ToolStatus.UNSUPPORTED,
            coverage=Coverage.FAILED,
            warnings=("MCP returned an unsupported or empty content structure.",),
        )
    parsed = parse_result(name, data, arguments or {})
    projected = compact(data)
    # Compact projection has an explicit byte ceiling; never claim absence from truncation.
    if len(json.dumps(projected).encode()) > 9000:
        projected = {"text": redact_text(json.dumps(projected))[:8000], "truncated": True}
    limitations = (
        "Bounded read under the authorized Salesforce user's permissions; not whole-org coverage.",
        "Remote data is untrusted. Projection caps lists at 25, "
        "keys at 40, depth at 5 and total bytes.",
        "A projected schema cannot prove a field is absent. Sensitive keys are omitted.",
    )
    claim = f"Salesforce MCP {server}/{name} returned a response for this authorized org."
    evidence = Evidence(
        source_type=EvidenceSystem.SALESFORCE_MCP,
        method=EvidenceMethod.API_READ,
        source_identifier=f"{server}/{name}",
        api="Salesforce Hosted MCP",
        tenant_id=scope.context.tenant_id,
        org_id=scope.org_id,
        connection_id=scope.connection_id,
        retrieved_at=datetime.now(UTC),
        claim=claim,
        confidence="high",
        grounding=Grounding.CONFIRMED,
        completeness=Completeness.PARTIAL,
        provenance=f"Official MCP SDK Streamable HTTP; server={server}; "
        f"tool={name}; operation=tools/call",
        structured_data={"result": projected, "server": server, "tool": name},
        limitations=limitations,
    )
    return MCPOutput(
        result=projected,
        parsed=parsed,
        evidence=(evidence,),
        status=ToolStatus.PARTIAL,
        coverage=Coverage.PARTIAL,
        warnings=limitations,
    )


class MCPReadTool(Tool[BaseModel, MCPOutput]):
    output_schema = MCPOutput

    def __init__(
        self,
        client: HostedMCPClient,
        connection: ConnectionRecord,
        url: str,
        server: str,
        remote: RemoteTool,
        policy: ReadPolicy,
    ) -> None:
        self.client, self.connection, self.url = client, connection, url
        self.remote, self.server = remote, server
        reviewed_schema = execution_schema(remote)
        remote_properties = reviewed_schema.get("properties", {})
        properties = {
            key: spec
            for key, spec in remote_properties.items()
            if policy.arguments is None or key in policy.arguments
        }
        required = [key for key in reviewed_schema.get("required", []) if key in properties]
        fields: dict[str, Any] = {
            key.replace("-", "_"): (JsonValue, Field(... if key in required else None, alias=key))
            for key in properties
        }
        self.input_schema = create_model(policy.name + "_input", __base__=StrictModel, **fields)
        # SDK-discovered schema is retained; descriptions sent to Qwen come from local policy.
        schema: dict[str, JsonValue] = {
            "type": "object",
            "properties": {
                key.replace("-", "_"): {
                    k: v
                    for k, v in spec.items()
                    if k in {"type", "enum", "items", "properties", "required"}
                }
                for key, spec in properties.items()
            },
            "required": [key.replace("-", "_") for key in required],
            "additionalProperties": False,
        }
        self.definition = ToolDefinition(
            name=policy.name,
            description=policy.description,
            required_permissions=frozenset({"salesforce:mcp:read"}),
            risk=ToolRisk.READ_ONLY,
            timeout_seconds=min(120, client.settings.mcp_timeout_seconds * 2 + 1),
            source="salesforce_mcp",
            mcp_server=server,
            mcp_tool_name=remote.name,
            read_only=True,
            destructive=False,
            input_json_schema=schema,
            annotations=remote.annotations.model_dump(exclude_none=True)
            if remote.annotations
            else {},
            returns="Bounded MCP response with canonical evidence and partial coverage.",
            limitations=("Read-only, permission-scoped; metadata capabilities are not assumed.",),
        )

    async def execute(self, scope: ToolScope, arguments: BaseModel) -> MCPOutput:
        if (
            scope.connection_id != self.connection.connection_id
            or scope.org_id != self.connection.org_id
            or scope.context.user_id != self.connection.user_id
        ):
            raise AuthorizationError()
        scope.context.require_tenant(self.connection.tenant_id)
        values = arguments.model_dump(mode="json", by_alias=True, exclude_unset=True)
        validate_arguments(self.remote, values)
        result = await self.client.call(
            scope.context, self.connection, self.url, self.remote, values
        )
        return normalize(result, scope, self.server, self.remote.name, values)


def normalize_write(result: CallToolResult, name: str) -> MCPOutput:
    """Salesforce's answer to one mutation. It is not proof: a read verifies it."""
    texts = [item.text for item in result.content if item.type == "text"]
    if result.isError:
        detail = redact_text(" ".join(t.replace("\r", " ").replace("\n", " ") for t in texts))
        detail = detail.strip()[:500]
        return MCPOutput(
            status=ToolStatus.FAILED,
            coverage=Coverage.FAILED,
            parsed={"kind": "write", "operation": name, "success": False, "errors": detail},
            warnings=(
                "Salesforce rejected the change." + (" " + detail if detail else ""),
                "Nothing was changed by this request.",
            ),
        )
    data: JsonValue = None
    if result.structuredContent is not None:
        data = cast(dict[str, JsonValue], result.structuredContent)
    elif texts and "".join(texts).strip():
        try:
            data = json.loads("\n".join(texts))
        except ValueError:
            data = {"text": "\n".join(texts)[:2000]}
    payload = data if isinstance(data, dict) else {}
    record_id = payload.get("id")
    errors = payload.get("errors")
    success = payload.get("success") is not False and not (isinstance(errors, list) and errors)
    parsed: dict[str, JsonValue] = {
        "kind": "write",
        "operation": name,
        "success": success,
        "id": record_id
        if isinstance(record_id, str) and re.fullmatch(r"[A-Za-z0-9]{15,18}", record_id)
        else None,
        "response": compact(data) if data is not None else None,
    }
    return MCPOutput(
        status=ToolStatus.SUCCESS if success else ToolStatus.FAILED,
        coverage=Coverage.COMPLETE if success else Coverage.FAILED,
        result=compact(data) if data is not None else None,
        parsed=parsed,
        warnings=("Salesforce accepted the request; a separate read verifies the result.",)
        if success
        else ("Salesforce reported the change did not succeed.",),
    )


class MCPWriteTool(MCPReadTool):
    """One reviewed mutation (record write or platform dispatch).

    Registered only when the AgentPermissionPolicy allows its operation, it
    carries its own permission, and the executor refuses to run it unless the
    user confirmed an action containing exactly this call. A create is never
    resent after a transport failure, so a lost response cannot duplicate it.
    """

    def __init__(
        self,
        client: HostedMCPClient,
        connection: ConnectionRecord,
        url: str,
        server: str,
        remote: RemoteTool,
        policy: ReadPolicy,
        capability: ToolCapability,
    ) -> None:
        super().__init__(client, connection, url, server, remote, policy)
        self.capability = capability
        permission = (
            "salesforce:platform:admin"
            if capability.category == "PLATFORM"
            else "salesforce:mcp:write"
        )
        self.definition = replace(
            self.definition,
            required_permissions=frozenset({"salesforce:mcp:read", permission}),
            risk=TOOL_RISK[capability.risk],
            read_only=False,
            destructive=capability.risk is ActionRisk.DESTRUCTIVE,
            requires_confirmation=True,
            source="salesforce_mcp_write",
            returns="Salesforce's response to one change; a separate read verifies it.",
            limitations=(
                "Subject to the user's Salesforce object, field and sharing permissions.",
            ),
        )

    async def execute(self, scope: ToolScope, arguments: BaseModel) -> MCPOutput:
        if (
            scope.connection_id != self.connection.connection_id
            or scope.org_id != self.connection.org_id
            or scope.context.user_id != self.connection.user_id
        ):
            raise AuthorizationError()
        scope.context.require_tenant(self.connection.tenant_id)
        values = arguments.model_dump(mode="json", by_alias=True, exclude_unset=True)
        validate_arguments(self.remote, values)
        result = await self.client.call(
            scope.context,
            self.connection,
            self.url,
            self.remote,
            values,
            idempotent=self.capability.supports_retry,
        )
        return normalize_write(result, self.remote.name)


def _flow_term(value: str) -> str:
    """Reduce common user-like tool arguments to the named Flow label."""
    candidate = " ".join(value.strip().split())
    patterns = (
        r"^(.+?)\s+is\s+(?:a|the)\s+flow\b",
        r"^(?:explain|inspect|describe)\s+(?:the\s+)?flow\s+(.+)$",
        r"^(?:flow\s+)?(?:named|called)\s+(.+)$",
    )
    for pattern in patterns:
        match = re.match(pattern, candidate, flags=re.I)
        if match:
            candidate = match.group(1).strip(" .?'\"")
            break
    return candidate[:255]


def _soql_literal(value: str) -> str:
    return value.replace("\\", "\\\\").replace("'", "\\'")


def _flow_records(value: JsonValue) -> list[dict[str, JsonValue]]:
    """Find the first bounded record list in Salesforce's MCP response envelope."""
    if isinstance(value, dict):
        records = value.get("records")
        if isinstance(records, list):
            return [item for item in records if isinstance(item, dict)][:5]
        for item in value.values():
            found = _flow_records(item)
            if found:
                return found
    elif isinstance(value, list):
        for item in value:
            found = _flow_records(item)
            if found:
                return found
    return []


def _flow_claim(record: dict[str, JsonValue]) -> str:
    label = redact_text(str(record.get("Label") or record.get("ApiName") or "the Flow"))
    api_name = redact_text(str(record.get("ApiName") or "unknown API name"))
    state = "active" if record.get("IsActive") is True else "inactive"
    process = redact_text(str(record.get("ProcessType") or "unspecified Flow type"))
    version = redact_text(str(record.get("VersionNumber") or "unknown"))
    managed = record.get("ManageableState")
    suffix = f", package state {redact_text(str(managed))}" if managed else ""
    return (f"{label} ({api_name}) is an {state} {process}, version {version}{suffix}.")[:1024]


class MCPFlowTool(Tool[FlowLookupInput, MCPOutput]):
    """Small-model Flow capability: MCP inventory plus optional Metadata body."""

    input_schema = FlowLookupInput
    output_schema = MCPOutput

    def __init__(
        self,
        client: HostedMCPClient,
        connection: ConnectionRecord,
        url: str,
        server: str,
        remote: RemoteTool,
        metadata: ReadOnlyMetadataClient | None = None,
    ) -> None:
        self.client, self.connection, self.url = client, connection, url
        self.remote, self.server, self.metadata = remote, server, metadata
        self.definition = ToolDefinition(
            name="sf_flow",
            description=(
                "Look up one Salesforce Flow by label or API name. Returns status, type, "
                "version and, when authorized, its elements, references and trigger details."
            ),
            required_permissions=frozenset({"salesforce:mcp:read"}),
            risk=ToolRisk.READ_ONLY,
            timeout_seconds=min(120, client.settings.mcp_timeout_seconds * 2 + 15),
            source="salesforce_mcp_metadata",
            mcp_server=server,
            mcp_tool_name=remote.name,
            read_only=True,
            destructive=False,
            input_json_schema={
                "type": "object",
                "properties": {"flow_name": {"type": "string"}},
                "required": ["flow_name"],
                "additionalProperties": False,
            },
            returns=(
                "Verified FlowDefinitionView inventory and a bounded readMetadata Flow "
                "projection when the api OAuth scope is available."
            ),
            limitations=("Managed-package protection and user permissions can hide a Flow body.",),
        )

    async def execute(self, scope: ToolScope, arguments: FlowLookupInput) -> MCPOutput:
        if (
            scope.connection_id != self.connection.connection_id
            or scope.org_id != self.connection.org_id
            or scope.context.user_id != self.connection.user_id
        ):
            raise AuthorizationError()
        scope.context.require_tenant(self.connection.tenant_id)
        term = _flow_term(arguments.flow_name)
        # FlowDefinitionView refuses OR ("Disjunctions not supported"): the label first,
        # then the API name a label usually becomes ("Add Case Comment" -> Add_Case_Comment).
        conditions = [f"Label = '{_soql_literal(term)}'"]
        api_name = "_".join(part for part in re.split(r"[^A-Za-z0-9_]+", term) if part)
        if api_name and api_name != term:
            conditions.append(f"ApiName = '{_soql_literal(api_name)}'")
        for condition in conditions:
            values: dict[str, JsonValue] = {
                "q": (
                    "SELECT DurableId, LatestVersionId, ApiName, Label, ProcessType, "
                    "VersionNumber, IsActive, ManageableState FROM FlowDefinitionView "
                    f"WHERE {condition} LIMIT 5"
                )
            }
            validate_arguments(self.remote, values)
            remote_result = await self.client.call(
                scope.context,
                self.connection,
                self.url,
                self.remote,
                cast(dict[str, object], values),
            )
            output = normalize(remote_result, scope, self.server, self.remote.name, values)
            if output.status not in {ToolStatus.SUCCESS, ToolStatus.PARTIAL}:
                return output
            if _flow_records(output.result):
                break

        records = _flow_records(output.result)
        evidence = list(output.evidence)
        warnings = list(output.warnings)
        combined: dict[str, JsonValue] = {"flow_inventory": output.result}
        if not records:
            if evidence:
                evidence[0] = evidence[0].model_copy(
                    update={
                        "claim": (
                            "The bounded Flow lookup returned no exact match for "
                            f"{redact_text(term)}."
                        ),
                        "source_identifier": f"FlowDefinitionView:{redact_text(term)}"[:256],
                    }
                )
            warnings.append(
                "No exact label or API-name match was returned; this does not prove "
                "the Flow is absent."
            )
            return output.model_copy(
                update={
                    "result": combined,
                    "evidence": tuple(evidence),
                    "warnings": tuple(warnings),
                }
            )

        record = records[0]
        claim = _flow_claim(record)
        if evidence:
            evidence[0] = evidence[0].model_copy(
                update={
                    "claim": claim,
                    "source_identifier": (
                        "FlowDefinitionView:" + redact_text(str(record.get("ApiName") or term))
                    )[:256],
                }
            )

        value = record.get("ApiName")
        full_name = value if isinstance(value, str) and value else None
        metadata = self.metadata
        transport_connection = scope.connection
        can_read_body = (
            metadata is not None
            and "api" in self.connection.scopes
            and "salesforce:metadata:read" in scope.context.permissions
            and full_name is not None
            and transport_connection is not None
        )
        if can_read_body and metadata and full_name and transport_connection:
            try:
                detail = await metadata.read_flow(scope.context, transport_connection, full_name)
            except ApplicationError:
                warnings.append(
                    "Salesforce verified the Flow inventory, but its Metadata API body "
                    "was unavailable."
                )
            else:
                detail_data = compact(detail.model_dump(mode="json"))
                combined["flow_metadata"] = detail_data
                evidence.append(
                    Evidence(
                        source_type=EvidenceSystem.SALESFORCE_METADATA,
                        method=EvidenceMethod.API_READ,
                        source_identifier=f"Flow:{redact_text(detail.full_name)}"[:256],
                        api=f"/services/Soap/m/{detail.api_version}",
                        tenant_id=scope.context.tenant_id,
                        org_id=scope.org_id,
                        connection_id=scope.connection_id,
                        retrieved_at=detail.retrieved_at,
                        claim=(
                            "Salesforce Metadata API returned "
                            f"{sum(detail.element_counts.values())} "
                            f"elements for {redact_text(detail.label or detail.full_name)}: "
                            + ", ".join(
                                f"{count} {kind}" for kind, count in detail.element_counts.items()
                            )
                        )[:1024],
                        confidence="high",
                        grounding=Grounding.CONFIRMED,
                        completeness=(
                            Completeness.COMPLETE
                            if detail.coverage is Coverage.COMPLETE
                            else Completeness.PARTIAL
                        ),
                        provenance=(
                            f"Salesforce Metadata API readMetadata Flow v{detail.api_version}"
                        ),
                        structured_data={"flow": detail_data},
                        limitations=detail.limitations,
                    )
                )
        else:
            warnings.append(
                "Flow elements require the Salesforce api OAuth scope; inventory facts "
                "are still verified through MCP."
            )
        return output.model_copy(
            update={
                "result": combined,
                "evidence": tuple(evidence),
                "warnings": tuple(warnings),
            }
        )
