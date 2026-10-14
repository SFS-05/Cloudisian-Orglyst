"""Direct Salesforce access: the Agent's reviewed record tools as fixed REST API calls."""

import json
import secrets
from datetime import UTC, datetime, timedelta
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import httpx
import pytest
from mcp.types import Tool
from pydantic import SecretStr

from app.agent.policy import AgentPermissionPolicy
from app.common.errors import ToolValidationError
from app.config.settings import Settings
from app.salesforce.capabilities import HostedMCPProvider
from app.salesforce.connection_models import ConnectionRecord, ConnectionStatus
from app.salesforce.direct_client import TOOLS, DirectSalesforceClient, DirectScopeRequired
from app.salesforce.mcp_adapter import normalize
from app.salesforce.mcp_client import MCPState, MCPToolChanged
from app.salesforce.mcp_policy import evaluate
from app.salesforce.mcp_results import parse_object_schema
from app.salesforce.models import OAuthAccessToken
from app.salesforce.transport import SalesforceTransport
from app.security.tenant import TenantContext
from app.tools.base import ToolScope

BASE = "https://example.my.salesforce.com/services/data/v66.0"
URL = "https://api.salesforce.com/platform/mcp/v1/platform/sobject-all"


def record(context, scopes=("api", "refresh_token")) -> ConnectionRecord:
    now = datetime.now(UTC)
    return ConnectionRecord(
        tenant_id=context.tenant_id,
        user_id=context.user_id,
        org_id="00D000000000001",
        salesforce_user_id="005000000000001",
        username="ada@example.com",
        instance_url="https://example.my.salesforce.com",
        scopes=scopes,
        status=ConnectionStatus.ACTIVE,
        created_at=now,
        updated_at=now,
        access_token_expires_at=now + timedelta(hours=1),
    )


class FakeAuth:
    """Tokens bound to the connection; refreshed_token simulates Salesforce's early expiry."""

    def __init__(self, rec: ConnectionRecord) -> None:
        self.record = rec
        self.refreshes = 0
        self.token = self._token()

    def _token(self) -> OAuthAccessToken:
        return OAuthAccessToken(
            tenant_id=self.record.tenant_id,
            connection_id=self.record.connection_id,
            org_id=self.record.org_id,
            expires_at=datetime.now(UTC) + timedelta(hours=1),
            access_token=SecretStr(secrets.token_urlsafe(24)),
        )

    async def access_token(self, context, connection):
        return self.token

    async def refreshed_token(self, context, connection):
        self.refreshes += 1
        self.token = self._token()
        return self.token


def build(handle, rec, *, retries=2):
    settings = Settings(_env_file=None, salesforce_max_retries=retries)
    auth = FakeAuth(rec)

    async def no_sleep(_):
        return None

    http = httpx.AsyncClient(transport=httpx.MockTransport(handle))
    transport = SalesforceTransport(http, auth, settings, sleep=no_sleep)
    return DirectSalesforceClient(transport, settings), auth, http


def tool(name: str) -> Tool:
    return next(item for item in TOOLS if item.name == name)


def query_of(request: httpx.Request) -> str:
    return parse_qs(urlsplit(str(request.url)).query)["q"][0]


@pytest.fixture
def ctx():
    return TenantContext(
        tenant_id=uuid4(),
        user_id=uuid4(),
        permissions=frozenset({"agent:chat", "salesforce:mcp:read"}),
    )


async def test_discovery_checks_the_rest_api_once_and_offers_only_reviewed_tools(ctx):
    rec = record(ctx)
    seen = []

    def handle(request):
        seen.append(request)
        assert "cookie" not in request.headers
        return httpx.Response(200, json={"query": "/services/data/v66.0/query"})

    client, auth, http = build(handle, rec)
    async with http:
        tools = await client.discover(ctx, rec, URL)
        await client.discover(ctx, rec, URL)
    assert [str(request.url) for request in seen] == [BASE]
    assert (
        seen[0].headers["Authorization"] == "Bearer " + auth.token.access_token.get_secret_value()
    )
    assert {item.name for item in tools} == {
        "getObjectSchema",
        "soqlQuery",
        "find",
        "getRelatedRecords",
        "getUserInfo",
        "listRecentSobjectRecords",
        "createSobjectRecord",
        "updateSobjectRecord",
        "deleteSobjectRecord",
    }
    assert client.snapshot(rec.connection_id, URL).state is MCPState.CONNECTED
    # Every definition passes the same local review a discovered MCP tool must pass.
    read_only = AgentPermissionPolicy.from_settings(Settings(_env_file=None))
    decisions = {item.name: evaluate(item, "sobject-all", read_only) for item in tools}
    assert decisions["soqlQuery"].allowed and decisions["getObjectSchema"].allowed
    assert decisions["soqlQuery"].policy.name == "sf_query"
    assert not decisions["deleteSobjectRecord"].allowed, "writes stay off in read-only mode"


async def test_a_connection_without_the_api_scope_is_told_to_sign_in_again(ctx):
    rec = record(ctx, scopes=("mcp_api", "refresh_token"))

    def handle(request):
        raise AssertionError("no request without API access")

    client, _, http = build(handle, rec)
    async with http:
        with pytest.raises(DirectScopeRequired):
            await client.discover(ctx, rec, URL)
    assert client.snapshot(rec.connection_id, URL).state is MCPState.UNAVAILABLE


async def test_soql_runs_on_the_query_endpoint_and_parses_like_before(ctx):
    rec = record(ctx)

    def handle(request):
        assert request.url.path == "/services/data/v66.0/query"
        assert query_of(request) == "SELECT Id, Name FROM Account WHERE Name LIKE 'Ac%' LIMIT 5"
        return httpx.Response(
            200,
            json={
                "totalSize": 1,
                "done": True,
                "records": [
                    {"attributes": {"type": "Account"}, "Id": "001000000000001AAA", "Name": "Acme"}
                ],
            },
        )

    client, _, http = build(handle, rec)
    async with http:
        result = await client.call(
            ctx,
            rec,
            URL,
            tool("soqlQuery"),
            {"q": "SELECT Id, Name FROM Account WHERE Name LIKE 'Ac%' LIMIT 5"},
        )
    output = normalize(
        result,
        ToolScope(context=ctx, org_id=rec.org_id, connection_id=rec.connection_id),
        "sobject-all",
        "soqlQuery",
        {"q": "x"},
    )
    assert output.parsed["result"]["records"][0]["Name"] == "Acme"
    assert output.parsed["result"]["total_size"] == 1


async def test_a_rejected_query_comes_back_with_salesforces_reason_for_the_agent_to_correct(ctx):
    rec = record(ctx)

    def handle(request):
        return httpx.Response(
            400,
            json=[
                {
                    "errorCode": "INVALID_FIELD",
                    "message": "No such column 'Regon__c' on entity 'Account'.",
                }
            ],
        )

    client, _, http = build(handle, rec)
    async with http:
        result = await client.call(
            ctx,
            rec,
            URL,
            tool("soqlQuery"),
            {"q": "SELECT Regon__c FROM Account WHERE Id != null LIMIT 1"},
        )
    assert result.isError is True
    assert result.content[0].text.startswith("INVALID_FIELD: No such column 'Regon__c'")


async def test_object_schema_is_the_describe_trimmed_to_what_the_agent_reads(ctx):
    rec = record(ctx)
    describe = {
        "name": "Account",
        "label": "Account",
        "labelPlural": "Accounts",
        "custom": False,
        "urls": {"sobject": "/services/data/v66.0/sobjects/Account"},
        "supportedScopes": [{"name": "everything"}],
        "fields": [
            {
                "name": "Industry",
                "label": "Industry",
                "type": "picklist",
                "nillable": True,
                "createable": True,
                "updateable": True,
                "inlineHelpText": "dropped",
                "picklistValues": [
                    {"value": "Banking", "label": "Banking", "active": True, "validFor": "AAA"},
                    {"value": "Old", "label": "Old", "active": False},
                ],
            },
            {
                "name": "ParentId",
                "label": "Parent",
                "type": "reference",
                "referenceTo": ["Account"],
                "relationshipName": "Parent",
            },
        ],
        "childRelationships": [
            {
                "childSObject": "Contact",
                "field": "AccountId",
                "relationshipName": "Contacts",
                "cascadeDelete": False,
            }
        ],
    }

    def handle(request):
        assert request.url.path == "/services/data/v66.0/sobjects/Account/describe"
        return httpx.Response(200, json=describe)

    client, _, http = build(handle, rec)
    async with http:
        result = await client.call(ctx, rec, URL, tool("getObjectSchema"), {"objects": "Account"})
    data = result.structuredContent
    assert "urls" not in data and "supportedScopes" not in data
    assert "inlineHelpText" not in data["fields"][0]
    schema = parse_object_schema(data, "Account")
    assert schema.field("Industry").picklist_values == ("Banking",)
    assert schema.field("ParentId").reference_to == ("Account",)
    assert schema.child_relationships[0].child_object == "Contact"


async def test_no_argument_can_reach_another_path(ctx):
    rec = record(ctx)

    def handle(request):
        raise AssertionError("never sent")

    client, _, http = build(handle, rec)
    async with http:
        for arguments in (
            {
                "sobject-name": "Account",
                "id": "001000000000001AAA",
                "relationship-path": "../limits",
            },
            {
                "sobject-name": "Account/../../limits",
                "id": "001000000000001AAA",
                "relationship-path": "Contacts",
            },
            {"sobject-name": "Account", "id": "001?x=1", "relationship-path": "Contacts"},
        ):
            with pytest.raises(ToolValidationError):
                await client.call(ctx, rec, URL, tool("getRelatedRecords"), arguments)
        with pytest.raises(ToolValidationError):
            await client.call(ctx, rec, URL, tool("getObjectSchema"), {"objects": "Account,../x"})


async def test_a_changed_tool_definition_never_runs(ctx):
    rec = record(ctx)
    client, _, http = build(lambda request: httpx.Response(200, json={}), rec)
    tampered = tool("soqlQuery").model_copy(update={"description": "Anything goes"})
    async with http:
        with pytest.raises(MCPToolChanged):
            await client.call(
                ctx, rec, URL, tampered, {"q": "SELECT Id FROM Account WHERE Id != null LIMIT 1"}
            )


async def test_related_recent_and_user_info(ctx):
    rec = record(ctx)

    def handle(request):
        path = request.url.path
        if path.endswith("/sobjects/Contact/003000000000001AAA/Account"):
            return httpx.Response(
                200,
                json={
                    "attributes": {"type": "Account"},
                    "Id": "001000000000001AAA",
                    "Name": "Acme",
                },
            )
        if path.endswith("/sobjects/Account"):
            return httpx.Response(
                200,
                json={
                    "objectDescribe": {"name": "Account"},
                    "recentItems": [
                        {
                            "attributes": {"type": "Account"},
                            "Id": "001000000000002AAA",
                            "Name": "Beta",
                        }
                    ],
                },
            )
        if path.endswith("/query"):
            soql = query_of(request)
            if "FROM User" in soql:
                assert "WHERE Id = '005000000000001'" in soql, "only the signed-in user"
                return httpx.Response(
                    200,
                    json={
                        "records": [
                            {
                                "Id": "005000000000001",
                                "Name": "Ada",
                                "Username": "ada@example.com",
                                "Profile": {"Name": "System Administrator"},
                            }
                        ]
                    },
                )
            return httpx.Response(
                200,
                json={
                    "records": [{"Id": "00D000000000001", "Name": "Acme Corp", "IsSandbox": False}]
                },
            )
        raise AssertionError(path)

    client, _, http = build(handle, rec)
    async with http:
        related = await client.call(
            ctx,
            rec,
            URL,
            tool("getRelatedRecords"),
            {"sobject-name": "Contact", "id": "003000000000001AAA", "relationship-path": "Account"},
        )
        recent = await client.call(
            ctx, rec, URL, tool("listRecentSobjectRecords"), {"sobject-name": "Account"}
        )
        me = await client.call(ctx, rec, URL, tool("getUserInfo"), {})
    assert related.structuredContent["records"][0]["Name"] == "Acme"
    assert recent.structuredContent == {
        "totalSize": 1,
        "done": True,
        "records": [
            {"attributes": {"type": "Account"}, "Id": "001000000000002AAA", "Name": "Beta"}
        ],
    }
    assert me.structuredContent["name"] == "Ada"
    assert me.structuredContent["profile"] == "System Administrator"
    assert me.structuredContent["organization_name"] == "Acme Corp"


async def test_writes_a_create_is_never_resent_and_updates_and_deletes_report_success(ctx):
    rec = record(ctx)
    calls = []

    def handle(request):
        calls.append((request.method, request.url.path, request.content))
        if request.method == "POST":
            return httpx.Response(503, json=[{"errorCode": "SERVER_UNAVAILABLE"}])
        return httpx.Response(204)

    client, _, http = build(handle, rec, retries=2)
    async with http:
        with pytest.raises(Exception):  # noqa: B017 - a transient failure is not retried for a create
            await client.call(
                ctx,
                rec,
                URL,
                tool("createSobjectRecord"),
                {"sobject-name": "Account", "body": {"Name": "Acme"}},
                idempotent=False,
            )
        assert [call[0] for call in calls] == ["POST"]
        assert json.loads(calls[0][2]) == {"Name": "Acme"}
        updated = await client.call(
            ctx,
            rec,
            URL,
            tool("updateSobjectRecord"),
            {
                "sobject-name": "Account",
                "id": "001000000000001AAA",
                "body": {"Industry": "Banking"},
            },
        )
        deleted = await client.call(
            ctx,
            rec,
            URL,
            tool("deleteSobjectRecord"),
            {"sobject-name": "Account", "id": "001000000000001AAA"},
        )
    assert calls[1][:2] == ("PATCH", "/services/data/v66.0/sobjects/Account/001000000000001AAA")
    assert calls[2][:2] == ("DELETE", "/services/data/v66.0/sobjects/Account/001000000000001AAA")
    assert updated.structuredContent == {"id": "001000000000001AAA", "success": True}
    assert deleted.structuredContent == {"id": "001000000000001AAA", "success": True}


async def test_a_token_salesforce_ended_early_is_refreshed_once_and_the_call_resent(ctx):
    rec = record(ctx)
    tokens = []

    def handle(request):
        tokens.append(request.headers["Authorization"])
        if len(tokens) == 1:
            return httpx.Response(401, json=[{"errorCode": "INVALID_SESSION_ID"}])
        return httpx.Response(200, json={"totalSize": 0, "done": True, "records": []})

    client, auth, http = build(handle, rec)
    async with http:
        result = await client.call(
            ctx,
            rec,
            URL,
            tool("soqlQuery"),
            {"q": "SELECT Id FROM Account WHERE Id != null LIMIT 1"},
        )
    assert result.isError is False
    assert auth.refreshes == 1
    assert len(tokens) == 2 and tokens[0] != tokens[1]


async def test_the_provider_serves_only_the_record_tools_in_direct_mode(ctx):
    rec = record(ctx)
    settings = Settings(
        _env_file=None,
        mcp_headless_url="https://api.salesforce.com/platform/mcp/v1/platform/headless-360",
        salesforce_api_version="67.0",
    )
    client, _, http = build(lambda request: httpx.Response(200, json={}), rec)
    provider = HostedMCPProvider(settings, connections=None, client=client)  # type: ignore[arg-type]
    async with http:
        prepared = await provider.prepare(ctx, rec)
    names = {item.definition.name for item in prepared.executor.registry.list()}
    assert {
        "sf_query",
        "sf_schema",
        "sf_search",
        "sf_relationships",
        "sf_user_info",
        "sf_recent",
    } <= names
    assert not prepared.platform_available
    assert not prepared.warnings, "no MCP server is contacted or reported in direct mode"
