"""Direct Salesforce access for the Agent: the REST API, the way the extension uses it.

The Agent's reviewed record tools run here as fixed Salesforce REST API calls
on the connection's own My Domain, through `SalesforceTransport`, which owns
host pinning, token handling (including one refresh when Salesforce ends a
token early), timeouts, retries, size bounds and error translation. No MCP
server is contacted.

It speaks the contract the tools already use (reviewed tool definitions to
discover, one `CallToolResult` per call), so the catalog review, the
permission policy, confirmations, evidence and result parsing are unchanged.
Each tool maps to exactly one fixed request built here, and every path segment
taken from an argument (object, record Id, relationship) is checked against a
strict pattern first: no argument can reach another endpoint or host.
"""

import asyncio
import copy
import json
import re
from dataclasses import dataclass, field
from time import monotonic
from typing import Protocol
from urllib.parse import quote
from uuid import UUID

from mcp.types import CallToolResult, TextContent, Tool, ToolAnnotations
from pydantic import JsonValue

from app.common.errors import ApplicationError, FailureKind, SalesforceError, ToolValidationError
from app.config.settings import Settings
from app.salesforce.api_models import ApiKind
from app.salesforce.connection_models import ConnectionRecord
from app.salesforce.mcp_client import MCPSnapshot, MCPState, MCPToolChanged
from app.salesforce.mcp_policy import NOT_ENABLED, REVIEWED_INPUT_SCHEMAS, SOBJECT_CATALOG
from app.salesforce.models import SalesforceConnection
from app.security.secrets import redact_text
from app.security.tenant import TenantContext

API_NAME = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,79}")
RECORD_ID = re.compile(r"[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?")
OBJECT_LIST = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,79}(?:,[A-Za-z][A-Za-z0-9_]{0,79}){0,4}")
MAX_ERROR_TEXT = 500

DESCRIPTIONS: dict[str, str] = {
    "getObjectSchema": "Describe objects (fields, relationships); without objects, list them all.",
    "soqlQuery": "Run one SOQL query through the Salesforce REST API.",
    "find": "Run one SOSL search through the Salesforce REST API.",
    "getRelatedRecords": "Read a record's related records through one relationship.",
    "getUserInfo": "Read the signed-in Salesforce user's identity and org.",
    "listRecentSobjectRecords": "Read the recently viewed records of one object.",
    "createSobjectRecord": "Create one record.",
    "updateSobjectRecord": "Update one record by Id.",
    "deleteSobjectRecord": "Delete one record by Id.",
}

# Describe keys the result parser reads; the rest of a describe (URLs, layouts,
# supported scopes...) is dropped before it reaches the tools and the model.
_OBJECT_KEYS = (
    "name",
    "label",
    "labelPlural",
    "custom",
    "keyPrefix",
    "queryable",
    "createable",
    "updateable",
)
_FIELD_KEYS = (
    "name",
    "label",
    "type",
    "referenceTo",
    "relationshipName",
    "custom",
    "nillable",
    "createable",
    "updateable",
    "defaultedOnCreate",
    "filterable",
    "sortable",
    "length",
    "calculated",
)
_CHILD_KEYS = ("childSObject", "field", "relationshipName")


class DirectScopeRequired(SalesforceError):
    status_code = 403
    code = "salesforce_api_scope_required"
    failure = FailureKind.AUTH_FAILURE
    public_message = (
        "Salesforce connected without API access for the Agent. Add the "
        "'Manage user data via APIs (api)' scope to the External Client App, then sign in again."
    )


class RequestTransport(Protocol):
    """`SalesforceTransport.request`, the one call the tools make; the browser relay has it too."""

    async def request(
        self,
        context: TenantContext,
        connection: SalesforceConnection,
        *,
        api: ApiKind,
        operation: str,
        method: str = "GET",
        path: str,
        headers: dict[str, str] | None = None,
        content: bytes | None = None,
        accept: str = "application/json",
        max_bytes: int | None = None,
        max_retries: int | None = None,
        client_errors: bool = False,
    ) -> tuple[JsonValue | str, int]: ...


def _tool(name: str) -> Tool:
    capability = SOBJECT_CATALOG[name]
    return Tool(
        name=name,
        description=DESCRIPTIONS[name],
        inputSchema=copy.deepcopy(REVIEWED_INPUT_SCHEMAS[name]),
        annotations=ToolAnnotations(
            readOnlyHint=capability.read_only,
            destructiveHint=name == "deleteSobjectRecord",
            idempotentHint=capability.supports_retry,
        ),
    )


#: The reviewed record tools, in catalog order; related-record writes stay off (see NOT_ENABLED).
TOOLS: tuple[Tool, ...] = tuple(
    _tool(name) for name in SOBJECT_CATALOG if name not in NOT_ENABLED and name in DESCRIPTIONS
)
_BY_NAME = {tool.name: tool for tool in TOOLS}


def _segment(value: object, pattern: re.Pattern[str]) -> str:
    """An argument that becomes a path segment: it must match its pattern exactly."""
    if not isinstance(value, str) or not pattern.fullmatch(value):
        raise ToolValidationError()
    return value


def _pick(item: dict[str, JsonValue], keys: tuple[str, ...]) -> dict[str, JsonValue]:
    return {key: item[key] for key in keys if key in item}


def compact_describe(describe: JsonValue) -> JsonValue:
    """The parts of an object describe the Agent uses: fields, picklists, relationships."""
    if not isinstance(describe, dict):
        return describe
    fields: list[JsonValue] = []
    raw_fields = describe.get("fields")
    for item in raw_fields if isinstance(raw_fields, list) else []:
        if not isinstance(item, dict):
            continue
        entry = _pick(item, _FIELD_KEYS)
        picklist = item.get("picklistValues")
        if isinstance(picklist, list) and picklist:
            entry["picklistValues"] = [
                _pick(value, ("value", "label", "active"))
                for value in picklist[:500]
                if isinstance(value, dict)
            ]
        fields.append(entry)
    raw_children = describe.get("childRelationships")
    children: list[JsonValue] = [
        _pick(item, _CHILD_KEYS)
        for item in (raw_children if isinstance(raw_children, list) else [])
        if isinstance(item, dict)
    ]
    return {**_pick(describe, _OBJECT_KEYS), "fields": fields, "childRelationships": children}


def _ok(data: dict[str, JsonValue]) -> CallToolResult:
    return CallToolResult(
        content=[TextContent(type="text", text=json.dumps(data, default=str))],
        structuredContent=data,
        isError=False,
    )


def _rejected(payload: JsonValue, status: int) -> CallToolResult:
    """Salesforce's own reason for a request it rejected as written, redacted and bounded."""
    first = payload[0] if isinstance(payload, list) and payload else payload
    code = message = ""
    if isinstance(first, dict):
        code = str(first.get("errorCode") or first.get("error") or "")
        message = str(first.get("message") or first.get("error_description") or "")
    detail = redact_text(" ".join(part for part in (code + ":" if code else "", message) if part))
    detail = detail.replace("\r", " ").replace("\n", " ").strip()[:MAX_ERROR_TEXT]
    return CallToolResult(
        content=[
            TextContent(type="text", text=detail or f"Salesforce rejected the request ({status}).")
        ],
        isError=True,
    )


@dataclass
class _Slot:
    state: MCPState = MCPState.IDLE
    generation: int = 0
    failure: FailureKind | None = None
    verified_at: float = 0.0
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)


class DirectSalesforceClient:
    """Runs the reviewed record tools as direct REST calls; same interface the providers use."""

    #: Only the record tools exist here; Setup/metadata servers are not part of direct access.
    supports_platform = False
    #: The backend's own OAuth grant must include API access (not so when the browser calls).
    requires_api_scope = True

    def __init__(self, transport: RequestTransport, settings: Settings) -> None:
        self.transport, self.settings = transport, settings
        self._slots: dict[tuple[UUID, str], _Slot] = {}
        self._warming: dict[tuple[UUID, str], asyncio.Task[None]] = {}

    # --- provider interface -------------------------------------------------

    async def discover(
        self, context: TenantContext, record: ConnectionRecord, url: str
    ) -> tuple[Tool, ...]:
        """The reviewed tools, once this connection is known to reach the REST API."""
        context.require_tenant(record.tenant_id)
        slot = self._slots.setdefault((record.connection_id, url), _Slot())
        if self.requires_api_scope and "api" not in record.scopes:
            slot.state, slot.failure = MCPState.UNAVAILABLE, FailureKind.AUTH_FAILURE
            raise DirectScopeRequired()
        fresh = monotonic() - slot.verified_at < self.settings.mcp_discovery_ttl_seconds
        if slot.state is MCPState.CONNECTED and fresh:
            return TOOLS
        async with slot.lock:
            if slot.state is MCPState.CONNECTED and monotonic() - slot.verified_at < (
                self.settings.mcp_discovery_ttl_seconds
            ):
                return TOOLS
            try:
                # The smallest authorized request: the API's own resource list.
                await self.transport.request(
                    context,
                    record.to_transport(),
                    api=ApiKind.REST,
                    operation="direct.verify",
                    path=self._base(),
                )
            except ApplicationError as error:
                slot.state, slot.failure = MCPState.UNAVAILABLE, error.failure
                raise
            if slot.state is not MCPState.CONNECTED:
                slot.generation += 1
            slot.state, slot.failure, slot.verified_at = MCPState.CONNECTED, None, monotonic()
        return TOOLS

    async def call(
        self,
        context: TenantContext,
        record: ConnectionRecord,
        url: str,
        remote: Tool,
        arguments: dict[str, object],
        *,
        idempotent: bool = True,
    ) -> CallToolResult:
        context.require_tenant(record.tenant_id)
        reviewed = _BY_NAME.get(remote.name)
        # A tool whose definition differs from the reviewed one never runs.
        if reviewed is None or reviewed.model_dump() != remote.model_dump():
            raise MCPToolChanged()
        if self.requires_api_scope and "api" not in record.scopes:
            raise DirectScopeRequired()
        handler = getattr(self, f"_{remote.name}")
        result: CallToolResult = await handler(
            context, record, record.to_transport(), dict(arguments), idempotent
        )
        return result

    def snapshot(self, connection_id: UUID, url: str) -> MCPSnapshot:
        slot = self._slots.get((connection_id, url))
        if slot is None:
            return MCPSnapshot(MCPState.IDLE, 0, 0, None, None)
        connected = slot.state is MCPState.CONNECTED
        return MCPSnapshot(
            slot.state,
            len(TOOLS) if connected else 0,
            slot.generation,
            slot.failure,
            "direct" if connected else None,
        )

    def cached_tool(self, connection_id: UUID, url: str, name: str) -> Tool | None:
        slot = self._slots.get((connection_id, url))
        return _BY_NAME.get(name) if slot is not None and slot.state is MCPState.CONNECTED else None

    def warm(self, context: TenantContext, record: ConnectionRecord, url: str) -> None:
        """Check the connection in the background; never blocks a status poll."""
        key = (record.connection_id, url)
        if key in self._warming:
            return

        async def check() -> None:
            try:
                await self.discover(context, record, url)
            except (ApplicationError, TimeoutError):
                return

        task = asyncio.create_task(check())
        self._warming[key] = task
        task.add_done_callback(lambda _: self._warming.pop(key, None))

    async def health_check(self, connection_id: UUID, url: str) -> bool:
        slot = self._slots.get((connection_id, url))
        return slot is not None and slot.state is MCPState.CONNECTED

    async def forget(self, connection_id: UUID) -> None:
        for key in [key for key in self._slots if key[0] == connection_id]:
            self._slots.pop(key, None)

    async def close(self) -> None:
        for task in list(self._warming.values()):
            task.cancel()
        self._slots.clear()

    # --- requests -----------------------------------------------------------

    def _base(self) -> str:
        return f"/services/data/v{self.settings.salesforce_api_version}"

    async def _get(
        self, context: TenantContext, connection: SalesforceConnection, operation: str, path: str
    ) -> tuple[JsonValue | str, int]:
        return await self.transport.request(
            context,
            connection,
            api=ApiKind.REST,
            operation=operation,
            path=path,
            max_bytes=self.settings.mcp_max_response_bytes,
            client_errors=True,
        )

    async def _getObjectSchema(  # noqa: N802 - named after the reviewed tool
        self,
        context: TenantContext,
        record: ConnectionRecord,
        connection: SalesforceConnection,
        arguments: dict[str, object],
        idempotent: bool,
    ) -> CallToolResult:
        objects = arguments.get("objects")
        if not objects:
            payload, status = await self._get(
                context, connection, "direct.objects", f"{self._base()}/sobjects"
            )
            if status >= 400:
                return _rejected(payload, status)
            sobjects = payload.get("sobjects") if isinstance(payload, dict) else None
            index: list[JsonValue] = [
                _pick(item, ("name", "label", "custom", "queryable"))
                for item in (sobjects if isinstance(sobjects, list) else [])
                if isinstance(item, dict)
            ]
            return _ok({"sobjects": index})
        names = _segment(objects, OBJECT_LIST).split(",")
        describes: list[JsonValue] = []
        for name in names:
            payload, status = await self._get(
                context, connection, "direct.describe", f"{self._base()}/sobjects/{name}/describe"
            )
            if status >= 400:
                return _rejected(payload, status)
            describes.append(compact_describe(payload))
        if len(describes) == 1 and isinstance(describes[0], dict):
            return _ok(describes[0])
        return _ok({"objects": describes})

    async def _soqlQuery(  # noqa: N802
        self,
        context: TenantContext,
        record: ConnectionRecord,
        connection: SalesforceConnection,
        arguments: dict[str, object],
        idempotent: bool,
    ) -> CallToolResult:
        query = arguments.get("q")
        if not isinstance(query, str) or not query.strip():
            raise ToolValidationError()
        payload, status = await self._get(
            context, connection, "direct.query", f"{self._base()}/query?q={quote(query, safe='')}"
        )
        if status >= 400:
            return _rejected(payload, status)
        return _ok(payload if isinstance(payload, dict) else {"records": []})

    async def _find(
        self,
        context: TenantContext,
        record: ConnectionRecord,
        connection: SalesforceConnection,
        arguments: dict[str, object],
        idempotent: bool,
    ) -> CallToolResult:
        query = arguments.get("q")
        if not isinstance(query, str) or not query.strip():
            raise ToolValidationError()
        payload, status = await self._get(
            context, connection, "direct.search", f"{self._base()}/search?q={quote(query, safe='')}"
        )
        if status >= 400:
            return _rejected(payload, status)
        return _ok(
            payload
            if isinstance(payload, dict)
            else {"searchRecords": payload if isinstance(payload, list) else []}
        )

    async def _getRelatedRecords(  # noqa: N802
        self,
        context: TenantContext,
        record: ConnectionRecord,
        connection: SalesforceConnection,
        arguments: dict[str, object],
        idempotent: bool,
    ) -> CallToolResult:
        sobject = _segment(arguments.get("sobject-name"), API_NAME)
        record_id = _segment(arguments.get("id"), RECORD_ID)
        relationship = _segment(arguments.get("relationship-path"), API_NAME)
        payload, status = await self._get(
            context,
            connection,
            "direct.related",
            f"{self._base()}/sobjects/{sobject}/{record_id}/{relationship}",
        )
        if status >= 400:
            return _rejected(payload, status)
        if isinstance(payload, dict) and isinstance(payload.get("records"), list):
            return _ok(payload)
        # A lookup relationship answers with the one related record.
        rows: list[JsonValue] = [payload] if isinstance(payload, dict) else []
        return _ok({"totalSize": len(rows), "done": True, "records": rows})

    async def _listRecentSobjectRecords(  # noqa: N802
        self,
        context: TenantContext,
        record: ConnectionRecord,
        connection: SalesforceConnection,
        arguments: dict[str, object],
        idempotent: bool,
    ) -> CallToolResult:
        sobject = _segment(arguments.get("sobject-name"), API_NAME)
        payload, status = await self._get(
            context, connection, "direct.recent", f"{self._base()}/sobjects/{sobject}"
        )
        if status >= 400:
            return _rejected(payload, status)
        recent = payload.get("recentItems") if isinstance(payload, dict) else None
        rows: list[JsonValue] = [
            item for item in (recent if isinstance(recent, list) else []) if isinstance(item, dict)
        ]
        return _ok({"totalSize": len(rows), "done": True, "records": rows})

    async def _getUserInfo(  # noqa: N802
        self,
        context: TenantContext,
        record: ConnectionRecord,
        connection: SalesforceConnection,
        arguments: dict[str, object],
        idempotent: bool,
    ) -> CallToolResult:
        # The signed-in user is known from the connection; nothing comes from the arguments.
        user_id = _segment(record.salesforce_user_id, RECORD_ID)
        user_query = (
            "SELECT Id, Name, Username, Profile.Name, UserRole.Name, LanguageLocaleKey, "
            f"LocaleSidKey, TimeZoneSidKey FROM User WHERE Id = '{user_id}' LIMIT 1"
        )
        org_query = (
            "SELECT Id, Name, OrganizationType, IsSandbox, InstanceName FROM Organization LIMIT 1"
        )
        user_payload, user_status = await self._get(
            context,
            connection,
            "direct.user",
            f"{self._base()}/query?q={quote(user_query, safe='')}",
        )
        if user_status >= 400:
            return _rejected(user_payload, user_status)
        org_payload, org_status = await self._get(
            context, connection, "direct.org", f"{self._base()}/query?q={quote(org_query, safe='')}"
        )
        user = _first(user_payload)
        org = _first(org_payload) if org_status < 400 else {}
        profile_value, role_value = user.get("Profile"), user.get("UserRole")
        profile = profile_value if isinstance(profile_value, dict) else {}
        role = role_value if isinstance(role_value, dict) else {}
        return _ok(
            {
                "user_id": user.get("Id") or user_id,
                "name": user.get("Name"),
                "preferred_username": user.get("Username") or record.username,
                "profile": profile.get("Name"),
                "role": role.get("Name"),
                "language": user.get("LanguageLocaleKey"),
                "locale": user.get("LocaleSidKey"),
                "time_zone": user.get("TimeZoneSidKey"),
                "organization_id": org.get("Id") or record.org_id,
                "organization_name": org.get("Name"),
                "organization_type": org.get("OrganizationType"),
                "is_sandbox": org.get("IsSandbox"),
                "instance_name": org.get("InstanceName"),
            }
        )

    async def _write(
        self,
        context: TenantContext,
        connection: SalesforceConnection,
        *,
        operation: str,
        method: str,
        path: str,
        body: dict[str, object] | None,
        idempotent: bool,
    ) -> tuple[JsonValue | str, int]:
        return await self.transport.request(
            context,
            connection,
            api=ApiKind.REST,
            operation=operation,
            method=method,
            path=path,
            headers={"Content-Type": "application/json"} if body is not None else None,
            content=json.dumps(body).encode("utf-8") if body is not None else None,
            # A create is never resent: a lost response could mean the record already exists.
            max_retries=None if idempotent else 0,
            client_errors=True,
        )

    async def _createSobjectRecord(  # noqa: N802
        self,
        context: TenantContext,
        record: ConnectionRecord,
        connection: SalesforceConnection,
        arguments: dict[str, object],
        idempotent: bool,
    ) -> CallToolResult:
        sobject = _segment(arguments.get("sobject-name"), API_NAME)
        body = arguments.get("body")
        if not isinstance(body, dict) or not body:
            raise ToolValidationError()
        payload, status = await self._write(
            context,
            connection,
            operation="direct.create",
            method="POST",
            path=f"{self._base()}/sobjects/{sobject}",
            body=body,
            idempotent=idempotent,
        )
        if status >= 400:
            return _rejected(payload, status)
        return _ok(payload if isinstance(payload, dict) else {"success": True})

    async def _updateSobjectRecord(  # noqa: N802
        self,
        context: TenantContext,
        record: ConnectionRecord,
        connection: SalesforceConnection,
        arguments: dict[str, object],
        idempotent: bool,
    ) -> CallToolResult:
        sobject = _segment(arguments.get("sobject-name"), API_NAME)
        record_id = _segment(arguments.get("id"), RECORD_ID)
        body = arguments.get("body")
        if not isinstance(body, dict) or not body:
            raise ToolValidationError()
        payload, status = await self._write(
            context,
            connection,
            operation="direct.update",
            method="PATCH",
            path=f"{self._base()}/sobjects/{sobject}/{record_id}",
            body=body,
            idempotent=idempotent,
        )
        if status >= 400:
            return _rejected(payload, status)
        # Salesforce answers a successful update with 204 and no body.
        return _ok({"id": record_id, "success": True})

    async def _deleteSobjectRecord(  # noqa: N802
        self,
        context: TenantContext,
        record: ConnectionRecord,
        connection: SalesforceConnection,
        arguments: dict[str, object],
        idempotent: bool,
    ) -> CallToolResult:
        sobject = _segment(arguments.get("sobject-name"), API_NAME)
        record_id = _segment(arguments.get("id"), RECORD_ID)
        payload, status = await self._write(
            context,
            connection,
            operation="direct.delete",
            method="DELETE",
            path=f"{self._base()}/sobjects/{sobject}/{record_id}",
            body=None,
            idempotent=idempotent,
        )
        if status >= 400:
            return _rejected(payload, status)
        return _ok({"id": record_id, "success": True})


def _first(payload: JsonValue | str) -> dict[str, JsonValue]:
    records = payload.get("records") if isinstance(payload, dict) else None
    first = records[0] if isinstance(records, list) and records else None
    return first if isinstance(first, dict) else {}
