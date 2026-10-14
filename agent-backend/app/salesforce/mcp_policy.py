"""Locally reviewed capabilities, independent of remote names/descriptions/annotations."""

import json
import re
from dataclasses import dataclass
from typing import Any, Literal

from jsonschema import Draft202012Validator
from jsonschema.exceptions import SchemaError
from mcp.types import Tool
from pydantic import JsonValue

from app.agent.policy import ActionRisk, AgentPermissionPolicy, Capability
from app.common.errors import ToolValidationError
from app.security.secrets import credential_key, sensitive_key
from app.tools.base import RESERVED_INPUT_FIELDS

MAX_REMOTE_TOOL_SCHEMA_CHARS = 240_000
_COUNT = re.compile(
    r"^SELECT\s+COUNT\(\s*(?:Id)?\s*\)(?:\s+[A-Za-z]\w{0,39})?\s+FROM\s+[A-Za-z]\w*\s+WHERE\s",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class ReadPolicy:
    name: str
    description: str
    arguments: frozenset[str] | None


READS = {
    "getObjectSchema": ReadPolicy(
        "sf_schema",
        "Read one object's fields and relationships. Set objects to its API name.",
        frozenset({"objects"}),
    ),
    "soqlQuery": ReadPolicy(
        "sf_query",
        "Read records. SELECT with WHERE and LIMIT 1..25. No subqueries.",
        frozenset({"q"}),
    ),
    "find": ReadPolicy(
        "sf_search", "Search records with SOSL FIND and final LIMIT 1..25.", frozenset({"q"})
    ),
    "getRelatedRecords": ReadPolicy(
        "sf_relationships",
        "Read a known record's child relationship.",
        frozenset({"sobject-name", "id", "relationship-path"}),
    ),
    "getUserInfo": ReadPolicy(
        "sf_user_info",
        "Read the authenticated Salesforce user's identity and org context.",
        frozenset(),
    ),
    "listRecentSobjectRecords": ReadPolicy(
        "sf_recent",
        "Read recently viewed records for one Salesforce object.",
        frozenset({"sobject-name"}),
    ),
}

# These contracts are reviewed locally and were verified against the live
# Salesforce Hosted MCP SObject server (tests/fixtures/salesforce_mcp_contracts.json).
# Remote descriptions and optional schema decorations are untrusted data and
# never decide what the model can call; `reviewed_contract_matches` blocks a
# tool whose live argument names drift from these.
REVIEWED_INPUT_SCHEMAS: dict[str, dict[str, Any]] = {
    "getObjectSchema": {
        "type": "object",
        # Comma-separated API names; omitted, Salesforce returns the object index.
        "properties": {"objects": {"type": "string"}},
        "additionalProperties": False,
    },
    "soqlQuery": {
        "type": "object",
        "properties": {"q": {"type": "string"}},
        "required": ["q"],
        "additionalProperties": False,
    },
    "find": {
        "type": "object",
        "properties": {"q": {"type": "string"}},
        "required": ["q"],
        "additionalProperties": False,
    },
    "getRelatedRecords": {
        "type": "object",
        "properties": {
            "sobject-name": {"type": "string"},
            "id": {"type": "string"},
            "relationship-path": {"type": "string"},
        },
        "required": ["sobject-name", "id", "relationship-path"],
        "additionalProperties": False,
    },
    "getUserInfo": {
        "type": "object",
        "properties": {},
        "additionalProperties": False,
    },
    "listRecentSobjectRecords": {
        "type": "object",
        "properties": {"sobject-name": {"type": "string"}},
        "required": ["sobject-name"],
        "additionalProperties": False,
    },
    "createSobjectRecord": {
        "type": "object",
        "properties": {"sobject-name": {"type": "string"}, "body": {"type": "object"}},
        "required": ["sobject-name", "body"],
        "additionalProperties": False,
    },
    "updateSobjectRecord": {
        "type": "object",
        "properties": {
            "sobject-name": {"type": "string"},
            "id": {"type": "string"},
            "body": {"type": "object"},
        },
        "required": ["sobject-name", "id", "body"],
        "additionalProperties": False,
    },
    "deleteSobjectRecord": {
        "type": "object",
        "properties": {"sobject-name": {"type": "string"}, "id": {"type": "string"}},
        "required": ["sobject-name", "id"],
        "additionalProperties": False,
    },
}
HEADLESS = {
    "discover": ReadPolicy(
        "sf_discover", "Discover available Headless 360 operations; data only.", None
    ),
    "describe": ReadPolicy("sf_describe", "Describe a discovered Headless 360 operation.", None),
    "dispatch_readonly": ReadPolicy(
        "sf_readonly", "Execute a described read-only Headless 360 operation.", None
    ),
    "dispatch": ReadPolicy(
        "sf_dispatch", "Execute a described Headless 360 operation that changes the org.", None
    ),
}
# Record mutations: offered only when AgentPermissionPolicy allows them, and the
# executor still refuses a confirmation-required call that was not confirmed.
WRITES = {
    "createSobjectRecord": ReadPolicy(
        "sf_create",
        "Create one record: sobject-name and body (field API name to value).",
        frozenset({"sobject-name", "body"}),
    ),
    "updateSobjectRecord": ReadPolicy(
        "sf_update",
        "Update one record by id: sobject-name, id and body (fields to change).",
        frozenset({"sobject-name", "id", "body"}),
    ),
    "deleteSobjectRecord": ReadPolicy(
        "sf_delete", "Delete one record by id.", frozenset({"sobject-name", "id"})
    ),
}


def schema_safe(value: object) -> bool:
    if isinstance(value, dict):
        if "$ref" in value or "$dynamicRef" in value:
            # No external resolution or recursive schemas in this small demo surface.
            return False
        properties = value.get("properties")
        if isinstance(properties, dict):
            if any(
                str(k).replace("-", "_") in RESERVED_INPUT_FIELDS or sensitive_key(str(k))
                for k in properties
            ):
                return False
        return all(schema_safe(item) for item in value.values())
    if isinstance(value, list):
        return all(schema_safe(item) for item in value)
    return True


SOBJECT_SERVERS = frozenset({"sobject-reads", "sobject-all"})


@dataclass(frozen=True)
class ToolCapability:
    """Locally reviewed metadata for one remote tool; never taken from the server."""

    category: Literal["DATA", "PLATFORM", "UI"]
    operation: str
    risk: ActionRisk
    read_only: bool
    requires_schema: bool = False
    # Safe to resend after a transport failure. Creates are not: a lost response
    # could mean the record exists, and a resend would duplicate it.
    supports_retry: bool = True
    supports_verification: bool = False


SOBJECT_CATALOG: dict[str, ToolCapability] = {
    "getObjectSchema": ToolCapability("DATA", "SCHEMA", ActionRisk.ANALYSIS, True),
    "soqlQuery": ToolCapability("DATA", "QUERY", ActionRisk.READ, True),
    "find": ToolCapability("DATA", "SEARCH", ActionRisk.READ, True),
    "getRelatedRecords": ToolCapability("DATA", "RELATIONSHIP", ActionRisk.READ, True),
    "getUserInfo": ToolCapability("DATA", "USER_INFO", ActionRisk.READ, True),
    "listRecentSobjectRecords": ToolCapability("DATA", "RECENT", ActionRisk.READ, True),
    "createSobjectRecord": ToolCapability(
        "DATA", "CREATE", ActionRisk.WRITE, False, True, False, True
    ),
    "updateSobjectRecord": ToolCapability(
        "DATA", "UPDATE", ActionRisk.WRITE, False, True, True, True
    ),
    "deleteSobjectRecord": ToolCapability(
        "DATA", "DELETE", ActionRisk.DESTRUCTIVE, False, False, True, True
    ),
    "updateRelatedRecord": ToolCapability("DATA", "UPDATE_RELATED", ActionRisk.WRITE, False),
    "deleteRelatedRecord": ToolCapability("DATA", "DELETE_RELATED", ActionRisk.DESTRUCTIVE, False),
}
PLATFORM_CATALOG: dict[str, ToolCapability] = {
    "discover": ToolCapability("PLATFORM", "DISCOVER", ActionRisk.ANALYSIS, True),
    "describe": ToolCapability("PLATFORM", "DESCRIBE", ActionRisk.ANALYSIS, True),
    "dispatch_readonly": ToolCapability("PLATFORM", "DISPATCH_READONLY", ActionRisk.READ, True),
    "dispatch": ToolCapability("PLATFORM", "DISPATCH", ActionRisk.ADMIN, False, True, False, True),
    "display_widget": ToolCapability("UI", "DISPLAY_WIDGET", ActionRisk.READ, True),
}
# Discovered and understood, deliberately not enabled.
NOT_ENABLED: dict[str, str] = {
    "updateRelatedRecord": (
        "Related-record writes are not reviewed for this agent; records are updated directly."
    ),
    "deleteRelatedRecord": (
        "Related-record deletes are not reviewed for this agent; records are deleted directly."
    ),
    "display_widget": (
        "Renders Salesforce UI widgets inside an MCP host; not applicable to this agent's UI."
    ),
}
_NEEDS: dict[str, Capability] = {
    "CREATE": Capability.ALLOW_CREATE,
    "UPDATE": Capability.ALLOW_UPDATE,
    "DELETE": Capability.ALLOW_DELETE,
    "DISPATCH": Capability.ALLOW_PLATFORM_ACTIONS,
}


@dataclass(frozen=True)
class ToolDecision:
    server: str
    name: str
    capability: ToolCapability | None
    policy: ReadPolicy | None
    reason: str

    @property
    def allowed(self) -> bool:
        return self.policy is not None


def evaluate(
    remote: Tool, server: str, permission: AgentPermissionPolicy | None = None
) -> ToolDecision:
    """Decide, with a stated reason, whether a discovered tool may be offered."""
    sobject = server in SOBJECT_SERVERS
    capability = (SOBJECT_CATALOG if sobject else PLATFORM_CATALOG).get(remote.name)

    def blocked(reason: str) -> ToolDecision:
        return ToolDecision(server, remote.name, capability, None, reason)

    if capability is None:
        return blocked("Not a reviewed Salesforce capability; unknown tools never execute.")
    if remote.name in NOT_ENABLED:
        return blocked(NOT_ENABLED[remote.name])
    needed = _NEEDS.get(capability.operation)
    if needed is not None and (permission is None or not permission.allows(needed)):
        mode = permission.mode.value if permission else "read_only"
        return blocked(
            f"{capability.risk.value} operation; agent mode '{mode}' does not include "
            f"{needed.value}."
        )
    policy = (READS | WRITES if sobject else HEADLESS).get(remote.name)
    if policy is None:
        return blocked("No reviewed contract exists for this tool.")
    reason = _structural_reason(remote, server, policy, capability)
    if reason is not None:
        return blocked(reason)
    return ToolDecision(
        server,
        remote.name,
        capability,
        policy,
        f"Allowed as {capability.category} {capability.operation} ({capability.risk.value}).",
    )


def allowed(remote: Tool, server: str) -> ReadPolicy | None:
    """Read-only decision (the default policy); kept for existing callers."""
    return evaluate(remote, server).policy


def _structural_reason(
    remote: Tool, server: str, policy: ReadPolicy, capability: ToolCapability
) -> str | None:
    annotations = remote.annotations
    # MCP annotations are advisory. Salesforce can omit/default readOnlyHint
    # for known query tools, so this exact local name/argument policy is
    # authoritative. An explicit destructive hint on a read tool fails closed.
    if capability.read_only and annotations and annotations.destructiveHint is True:
        return "A read tool announced itself as destructive; failing closed."
    schema = remote.inputSchema
    if remote.name in REVIEWED_INPUT_SCHEMAS and server in SOBJECT_SERVERS:
        if not isinstance(schema, dict) or len(json.dumps(schema)) > MAX_REMOTE_TOOL_SCHEMA_CHARS:
            return "The remote input schema is missing or too large."
        if not reviewed_contract_matches(remote):
            # The local contract no longer matches Salesforce's: a renamed
            # argument would otherwise be dropped silently by the server.
            return "The live argument names no longer match the reviewed contract."
        return None
    # Salesforce includes long human-readable guidance and examples in some
    # read-tool schemas. The MCP response already has a transport byte limit,
    # and MCPReadTool projects only structural keys into the model prompt.
    if (
        len(json.dumps(schema)) > MAX_REMOTE_TOOL_SCHEMA_CHARS
        or schema.get("type", "object") != "object"
    ):
        return "The remote input schema is too large or not an object."
    properties = schema.get("properties", {})
    if not isinstance(properties, dict) or len(properties) > 32:
        return "The remote input schema has too many or malformed properties."
    if policy.arguments is not None:
        # Salesforce can add optional parameters without expanding this local
        # model-facing surface. A new required parameter still fails closed.
        required = schema.get("required", [])
        if not isinstance(required, list) or not set(required).issubset(policy.arguments):
            return "The remote schema requires arguments this agent does not review."
        if not policy.arguments.issubset(properties):
            return "The remote schema lacks a reviewed argument."
        exposed = {key: properties[key] for key in policy.arguments}
        if not schema_safe({"type": "object", "properties": exposed}):
            return "A reviewed argument is unsafe (reference, context or credential field)."
    elif not schema_safe(schema):
        return "The remote schema contains references or context/credential fields."
    if any(not re.fullmatch(r"[a-zA-Z][a-zA-Z0-9_-]{0,63}", key) for key in properties):
        return "The remote schema has argument names outside the accepted pattern."
    try:
        Draft202012Validator.check_schema(schema)
    except SchemaError:
        return "The remote schema is not valid JSON Schema."
    return None


def reviewed_contract_matches(remote: Tool) -> bool:
    """Reviewed argument names exist remotely, and nothing remotely required is missing."""
    reviewed = REVIEWED_INPUT_SCHEMAS.get(remote.name)
    if reviewed is None:
        return True
    remote_properties = remote.inputSchema.get("properties", {})
    remote_required = remote.inputSchema.get("required", [])
    if not isinstance(remote_properties, dict) or not isinstance(remote_required, list):
        return False
    local = set(reviewed.get("properties", {}))
    return local.issubset(remote_properties) and set(remote_required).issubset(local)


def execution_schema(remote: Tool) -> dict[str, Any]:
    return REVIEWED_INPUT_SCHEMAS.get(remote.name, remote.inputSchema)


def validate_arguments(remote: Tool, arguments: dict[str, JsonValue]) -> None:
    schema = execution_schema(remote)
    if len(json.dumps(arguments)) > 6000 or not Draft202012Validator(schema).is_valid(arguments):
        raise ToolValidationError()
    if not set(arguments).issubset(schema.get("properties", {})):
        raise ToolValidationError()

    # Nested runtime values also cannot inject connection/credential/URL context.
    # A record body may name personal-data fields (Phone, Email) the user asked
    # to change, but never credential-like or execution-context fields.
    def check(value: JsonValue, *, body: bool = False) -> None:
        if isinstance(value, dict):
            for key, item in value.items():
                forbidden = credential_key(key) if body else sensitive_key(key)
                if key.replace("-", "_") in RESERVED_INPUT_FIELDS or forbidden:
                    raise ToolValidationError()
                check(item, body=body)
        elif isinstance(value, list):
            for item in value:
                check(item, body=body)

    for key, value in arguments.items():
        if key.replace("-", "_") in RESERVED_INPUT_FIELDS or sensitive_key(key):
            raise ToolValidationError()
        check(value, body=key == "body")
    if remote.name in {"createSobjectRecord", "updateSobjectRecord"}:
        body = arguments.get("body")
        if not isinstance(body, dict) or not 1 <= len(body) <= 50:
            raise ToolValidationError()
        for field_name, field_value in body.items():
            # Flat field -> scalar only: no Id overrides, relationships or nesting.
            if (
                not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,79}", field_name)
                or field_name.lower() == "id"
                or isinstance(field_value, dict | list)
                or (isinstance(field_value, str) and len(field_value) > 32_000)
            ):
                raise ToolValidationError()
    if remote.name in {"soqlQuery", "find"}:
        query = arguments.get("q")
        if not isinstance(query, str) or len(query) > 2000:
            raise ToolValidationError()
        # Literals are stripped before checking grammar/budgets; no read-lock side effects.
        clean = re.sub(r"'(?:\\.|[^'\\])*'", "''", query).strip()
        # A non-grouped COUNT returns exactly one row, and Salesforce rejects a
        # LIMIT on it; it is the only query exempt from the LIMIT requirement.
        counting = remote.name == "soqlQuery" and bool(_COUNT.match(clean))
        if counting:
            if re.search(r"\b(GROUP\s+BY|HAVING|ORDER\s+BY|LIMIT)\b", clean, re.I):
                raise ToolValidationError()
        else:
            limit = re.search(r"\bLIMIT\s+(\d+)\s*$", clean, re.I)
            if not limit or not 1 <= int(limit.group(1)) <= 25:
                raise ToolValidationError()
        if any(marker in clean for marker in (";", "--", "/*", "*/")):
            raise ToolValidationError()
        if re.search(r"\b(FOR\s+(UPDATE|VIEW|REFERENCE)|ALL\s+ROWS|OFFSET)\b", clean, re.I):
            raise ToolValidationError()
        if remote.name == "soqlQuery":
            if (
                not re.match(r"^SELECT\s", clean, re.I)
                or len(re.findall(r"\bSELECT\b", clean, re.I)) != 1
                or not re.search(r"\bWHERE\b", clean, re.I)
            ):
                raise ToolValidationError()
        elif not re.match(r"^FIND\s*\{[^{}]+\}\s", clean, re.I):
            raise ToolValidationError()
    for key in ("sobject-name", "relationship-path"):
        value = arguments.get(key)
        if value is not None and (
            not isinstance(value, str) or not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,79}", value)
        ):
            raise ToolValidationError()
    objects = arguments.get("objects")
    if objects is not None and (
        not isinstance(objects, str)
        or not re.fullmatch(
            r"[A-Za-z][A-Za-z0-9_]{0,79}(?:,[A-Za-z][A-Za-z0-9_]{0,79}){0,4}", objects
        )
    ):
        raise ToolValidationError()
    if "id" in arguments:
        # SObject tools take a record Id; Headless describe takes an operation or
        # recipe id such as "setup.platform.named-credential.getNamedCredentials".
        pattern = (
            r"[A-Za-z0-9][A-Za-z0-9._:\-]{0,199}"
            if remote.name == "describe"
            else r"[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?"
        )
        if not re.fullmatch(pattern, str(arguments["id"])):
            raise ToolValidationError()
