"""Persistent MCP sessions: reuse, recovery, token refresh and status.

TEST ONLY transport; these prove the manager's behaviour, not a real org.
"""

import asyncio
import json
import logging
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import httpx
import pytest
from pydantic import SecretStr

from app.agent.guardrails import ExecutionBudget
from app.config.settings import Settings
from app.persistence.connections import EncryptedSecretVault, InMemoryConnectionStore
from app.salesforce.capabilities import HostedMCPProvider
from app.salesforce.connection_models import (
    ConnectionStatus,
    SalesforceIdentity,
    StoredCredentials,
)
from app.salesforce.connections import SalesforceConnectionService
from app.salesforce.mcp_client import (
    HostedMCPClient,
    MCPState,
    MCPTransportFailure,
)
from app.salesforce.oauth import OAuthRefreshError, SalesforceAuthService
from app.security.crypto import SecretCipher, generate_key
from app.security.tenant import TenantContext
from app.tools.base import ToolStatus
from tests.mcp_support import TOKEN, MockMCPServer, setup_mcp

OLD = "eyJold.payload.signature"
NEW = "eyJnew.payload.signature"
REFRESH = "refresh-token-must-never-be-logged"


class AuthServer(MockMCPServer):
    """Accepts only listed tokens; can expire one session or fail transports."""

    def __init__(self, accepted: set[str]) -> None:
        super().__init__(TOKEN)
        self.accepted = accepted
        self.seen: list[str] = []
        self.expire_next_call = False

    def handle(self, request):
        token = request.headers["authorization"].removeprefix("Bearer ")
        self.seen.append(token)
        if token not in self.accepted:
            return httpx.Response(401)
        self.token = token
        if self.expire_next_call and request.method == "POST":
            body = json.loads(request.content)
            if body.get("method") == "tools/call":
                self.expire_next_call = False
                return httpx.Response(404)
        return super().handle(request)


async def refreshable(
    *,
    accepted: set[str],
    refresh_ok: bool = True,
    expires_in: timedelta = timedelta(hours=2),
):
    settings = Settings(
        _env_file=None,
        environment="test",
        salesforce_client_id="3MVG9test",
        salesforce_client_secret=SecretStr("client-secret"),
        salesforce_redirect_uri="http://localhost:8000/api/v1/auth/salesforce/complete",
        token_encryption_key=SecretStr(generate_key()),
    )
    context = TenantContext(
        tenant_id=uuid4(),
        user_id=uuid4(),
        permissions=frozenset({"agent:chat", "salesforce:mcp:read"}),
    )
    refreshes: list[str] = []

    def oauth(request: httpx.Request) -> httpx.Response:
        assert request.url.path.endswith("/services/oauth2/token")
        refreshes.append("refresh")
        if not refresh_ok:
            return httpx.Response(400, json={"error": "invalid_grant"})
        return httpx.Response(
            200,
            json={
                "access_token": NEW,
                "instance_url": "https://example.my.salesforce.com",
                "id": "https://login.salesforce.com/id/00D000000000001/005000000000001",
                "expires_in": 3600,
            },
        )

    http = httpx.AsyncClient(transport=httpx.MockTransport(oauth))
    store = InMemoryConnectionStore()
    connections = SalesforceConnectionService(
        store=store,
        vault=EncryptedSecretVault(SecretCipher(settings.token_encryption_key), store),  # type: ignore[arg-type]
        auth=SalesforceAuthService(http, settings),
        login_base_url=settings.salesforce_login_base_url,
    )
    now = datetime.now(UTC)
    record = await connections.establish(
        context,
        identity=SalesforceIdentity(
            org_id="00D000000000001",
            user_id="005000000000001",
            username="test-only",
            instance_url="https://example.my.salesforce.com",
        ),
        credentials=StoredCredentials(
            access_token=SecretStr(OLD),
            refresh_token=SecretStr(REFRESH),
            issued_at=now,
            expires_at=now + expires_in,
        ),
        scopes=("mcp_api", "refresh_token"),
    )
    server = AuthServer(accepted)
    client = HostedMCPClient(settings, connections, lambda: httpx.MockTransport(server.handle))
    provider = HostedMCPProvider(settings, connections, client)
    return settings, context, record, server, provider, connections, refreshes, http


async def schema_call(provider, context, record):
    prepared = await provider.prepare(context, record)
    return await prepared.executor.execute(
        context,
        "sf_schema",
        {"objects": "Account"},
        ExecutionBudget(3, 3),
        connection_id=record.connection_id,
    )


async def test_mid_session_transport_failure_reconnects_and_retries_once():
    _, context, record, server, provider = await setup_mcp()
    await provider.prepare(context, record)
    server.transport_failures = 1
    result = await schema_call(provider, context, record)
    assert result.succeeded
    assert server.methods.count("initialize") == 2
    assert server.methods.count("tools/call") == 1


async def test_server_side_session_expiry_is_recovered_with_a_fresh_session():
    _, context, record, server, provider, _, _, http = await refreshable(accepted={OLD})
    await provider.prepare(context, record)
    server.expire_next_call = True
    result = await schema_call(provider, context, record)
    assert result.succeeded
    assert server.methods.count("initialize") == 2
    await provider.client.close()
    await http.aclose()


async def test_persistent_transport_failure_is_bounded_and_reported_unavailable():
    settings, context, record, server, provider = await setup_mcp()
    server.transport_failures = 100
    with pytest.raises(MCPTransportFailure):
        await provider.prepare(context, record)
    # One attempt plus exactly one retry on a fresh session.
    assert server.transport_failures == 98
    snapshot = provider.client.snapshot(record.connection_id, settings.mcp_server_url)
    assert snapshot.state is MCPState.UNAVAILABLE
    assert snapshot.failure is not None and snapshot.failure.value == "MCP_TRANSPORT_FAILURE"


async def test_rejected_token_is_refreshed_once_and_the_request_resent(caplog):
    caplog.set_level(logging.DEBUG)
    *_, http = setup = await refreshable(accepted={NEW})
    _, context, record, server, provider, connections, refreshes, _ = setup
    result = await schema_call(provider, context, record)
    assert result.succeeded
    assert refreshes == ["refresh"]
    assert server.seen[0] == OLD and set(server.seen[1:]) == {NEW}
    stored = await connections.get(context, record.connection_id)
    assert stored.status is ConnectionStatus.ACTIVE
    for secret in (REFRESH, OLD, NEW):
        assert secret not in caplog.text
        assert secret not in result.model_dump_json()
    await provider.client.close()
    await http.aclose()


async def test_expired_access_token_is_refreshed_before_any_request():
    *_, http = setup = await refreshable(accepted={NEW}, expires_in=timedelta(seconds=-5))
    _, context, record, server, provider, _, refreshes, _ = setup
    result = await schema_call(provider, context, record)
    assert result.succeeded
    assert refreshes == ["refresh"]
    assert OLD not in server.seen  # never presented the expired token
    await provider.client.close()
    await http.aclose()


async def test_failed_refresh_is_an_auth_failure_and_is_not_retried():
    *_, http = setup = await refreshable(accepted=set(), refresh_ok=False)
    _, context, record, server, provider, connections, refreshes, _ = setup
    with pytest.raises(OAuthRefreshError):
        await provider.prepare(context, record)
    assert refreshes == ["refresh"]
    assert (await connections.get(context, record.connection_id)).status is ConnectionStatus.EXPIRED
    assert not server.methods
    await provider.client.close()
    await http.aclose()


async def test_concurrent_requests_share_one_session():
    _, context, record, server, provider = await setup_mcp()
    results = await asyncio.gather(*(schema_call(provider, context, record) for _ in range(4)))
    assert all(item.succeeded for item in results)
    assert server.methods.count("initialize") == 1


async def test_status_reports_reconnecting_and_keeps_last_discovery_until_recovered():
    settings, context, record, server, provider = await setup_mcp()
    first = await provider.status(context, record)
    assert first.state in {MCPState.IDLE, MCPState.CONNECTING}
    for _ in range(100):
        await asyncio.sleep(0.01)
        if provider.client.snapshot(record.connection_id, settings.mcp_server_url).state is (
            MCPState.CONNECTED
        ):
            break
    connected = await provider.status(context, record)
    assert connected.state is MCPState.CONNECTED
    assert connected.allowed_count == 2 and connected.blocked_count == 1
    # The live session drops (idle timeout, network change...).
    slot = provider.client._slots[(record.connection_id, settings.mcp_server_url)]
    assert slot.session is not None
    await slot.session.close()
    dropped = await provider.status(context, record)
    assert dropped.state is MCPState.RECONNECTING
    assert dropped.allowed_count == 2, "discovery counts must not drop to zero while recovering"
    for _ in range(100):
        await asyncio.sleep(0.01)
        if provider.client.snapshot(record.connection_id, settings.mcp_server_url).state is (
            MCPState.CONNECTED
        ):
            break
    assert (await provider.status(context, record)).state is MCPState.CONNECTED
    assert server.methods.count("initialize") == 2


async def test_a_rejected_call_on_a_healthy_session_keeps_mcp_connected():
    settings, context, record, server, provider = await setup_mcp()
    server.error = True
    result = await schema_call(provider, context, record)
    assert result.status == ToolStatus.FAILED
    snapshot = provider.client.snapshot(record.connection_id, settings.mcp_server_url)
    assert snapshot.state is MCPState.CONNECTED
