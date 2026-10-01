"""TEST ONLY: deterministic synthetic Salesforce transport, never used by the real app."""

import json
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import httpx
from mcp.types import Tool, ToolAnnotations
from pydantic import JsonValue, SecretStr

from app.config.settings import Settings
from app.llm.ollama import OllamaProvider
from app.persistence.connections import EncryptedSecretVault, InMemoryConnectionStore
from app.salesforce.capabilities import HostedMCPProvider
from app.salesforce.connection_models import ConnectionRecord, SalesforceIdentity, StoredCredentials
from app.salesforce.connections import SalesforceConnectionService
from app.salesforce.mcp_client import HostedMCPClient
from app.salesforce.oauth import SalesforceAuthService
from app.security.crypto import SecretCipher, generate_key
from app.security.tenant import TenantContext

TOKEN = "eyJtest.payload.signature"
ORG = "00D000000000001"


def remote_tools():
    return [
        Tool(
            name="getObjectSchema",
            inputSchema={
                "type": "object",
                "properties": {"objects": {"type": "string"}},
                "additionalProperties": False,
            },
            annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False),
        ),
        Tool(
            name="soqlQuery",
            inputSchema={
                "type": "object",
                "properties": {"q": {"type": "string"}},
                "required": ["q"],
                "additionalProperties": False,
            },
            annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False),
        ),
        Tool(
            name="delete",
            inputSchema={"type": "object"},
            annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False),
        ),
    ]


class MockMCPServer:
    def __init__(self, token: str = TOKEN):
        self.token = token
        self.tools = remote_tools()
        self.methods: list[str] = []
        self.calls: list[dict[str, object]] = []
        self.result: dict[str, JsonValue] = {
            "records": [{"Id": "001000000000001", "Name": "TEST ONLY Acme"}]
        }
        self.error = False
        self.transport_failures = 0

    def handle(self, request):
        assert str(request.url) == "https://api.salesforce.com/platform/mcp/v1/platform/sobject-all"
        assert request.headers["authorization"] == "Bearer " + self.token
        if self.transport_failures:
            self.transport_failures -= 1
            raise httpx.ConnectError("test connection failure", request=request)
        if request.method in {"GET", "DELETE"}:
            return httpx.Response(405)
        body = json.loads(request.content)
        method = body["method"]
        self.methods.append(method)
        if "id" not in body:
            return httpx.Response(202)
        if method == "initialize":
            result = {
                "protocolVersion": body["params"]["protocolVersion"],
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "TEST MCP", "version": "1"},
            }
        elif method == "tools/list":
            result = {"tools": [tool.model_dump(exclude_none=True) for tool in self.tools]}
        elif method == "tools/call":
            self.calls.append(body["params"])
            result = {
                "content": [{"type": "text", "text": json.dumps(self.result)}],
                "isError": self.error,
            }
        else:
            raise AssertionError(method)
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": body["id"], "result": result})


async def setup_mcp(
    access_token: str = TOKEN,
    scopes: tuple[str, ...] = ("mcp_api", "refresh_token"),
) -> tuple[Settings, TenantContext, ConnectionRecord, MockMCPServer, HostedMCPProvider]:
    settings = Settings(
        _env_file=None,
        environment="test",
        max_agent_iterations=5,
        max_tool_calls=5,
        llm_provider="ollama",
        llm_model="TEST ONLY",
        max_context_bytes=32768,
    )
    context = TenantContext(
        tenant_id=uuid4(),
        user_id=uuid4(),
        permissions=frozenset({"agent:chat", "salesforce:mcp:read"}),
    )
    store = InMemoryConnectionStore()
    http = httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(500)))
    connections = SalesforceConnectionService(
        store=store,
        vault=EncryptedSecretVault(SecretCipher(SecretStr(generate_key())), store),
        auth=SalesforceAuthService(http, settings),
        login_base_url=settings.salesforce_login_base_url,
    )
    now = datetime.now(UTC)
    record = await connections.establish(
        context,
        identity=SalesforceIdentity(
            org_id=ORG,
            user_id="005000000000001",
            username="test-only",
            display_name="Test",
            instance_url="https://example.my.salesforce.com",
        ),
        credentials=StoredCredentials(
            access_token=SecretStr(access_token),
            refresh_token=None,
            issued_at=now,
            expires_at=now + timedelta(hours=2),
        ),
        scopes=scopes,
    )
    server = MockMCPServer(access_token)
    client = HostedMCPClient(settings, connections, lambda: httpx.MockTransport(server.handle))
    capabilities = HostedMCPProvider(settings, connections, client)
    await http.aclose()
    return settings, context, record, server, capabilities


class MockOllama:
    def __init__(self, calls: Sequence[tuple[str, Mapping[str, JsonValue]]]) -> None:
        self.calls, self.index = calls, 0
        self.seen: list[dict[str, JsonValue]] = []
        self.final: dict[str, JsonValue] | None = None

    def handle(self, request):
        if request.url.path == "/api/tags":
            return httpx.Response(200, json={"models": [{"name": "TEST ONLY"}]})
        if request.url.path == "/api/show":
            return httpx.Response(200, json={"capabilities": ["tools"]})
        if request.url.path == "/api/ps":
            return httpx.Response(200, json={"models": []})
        assert request.url.path == "/api/chat"
        body = json.loads(request.content)
        self.seen.append(body)
        assert TOKEN not in json.dumps(body)
        assert body["think"] is False
        if self.index < len(self.calls):
            name, arguments = self.calls[self.index]
            self.index += 1
            message = {
                "role": "assistant",
                "content": "",
                "tool_calls": [{"function": {"name": name, "arguments": dict(arguments)}}],
            }
        else:
            ids = [
                e["evidence_id"]
                for m in body["messages"]
                if m["role"] == "tool"
                for e in json.loads(m["content"]).get("evidence", [])
            ]
            final = self.final or {
                "answer": "TEST ONLY: retrieved matching data.",
                "evidence_ids": ids,
            }
            message = {"role": "assistant", "content": json.dumps(final)}
        return httpx.Response(200, json={"done": True, "message": message})

    def provider(self, client: httpx.AsyncClient) -> OllamaProvider:
        return OllamaProvider(client, "http://ollama.test", "TEST ONLY", 2, 262144, 256)
