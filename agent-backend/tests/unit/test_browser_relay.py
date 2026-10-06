"""Browser provider: the Agent's Salesforce requests are made by the extension, never here."""

import asyncio
from datetime import UTC, datetime
from uuid import uuid4

import pytest
from mcp.types import Tool

from app.common.errors import ResourceLimitError
from app.config.settings import Settings
from app.persistence.connections import ConnectionNotFoundError
from app.salesforce.browser_connections import BrowserConnections, BrowserIdentity
from app.salesforce.browser_relay import (
    MAX_CALLS_PER_RUN,
    BrowserCallFailedError,
    BrowserCallsResponse,
    BrowserCallTimeoutError,
    BrowserRelay,
    BrowserResult,
    BrowserRunNotFoundError,
    BrowserSalesforceClient,
    BrowserSessionError,
    BrowserTransport,
    BrowserUnavailableError,
    BrowserWriteRefusedError,
    RelayRuns,
)
from app.salesforce.connection_models import ConnectionRecord, ConnectionStatus
from app.salesforce.direct_client import TOOLS
from app.salesforce.mcp_client import MCPState
from app.security.tenant import TenantContext

URL = "https://api.salesforce.com/platform/mcp/v1/platform/sobject-all"
IDENTITY = BrowserIdentity(
    org_id="00D000000000001",
    user_id="005000000000001",
    username="ada@example.com",
    instance_url="https://example.my.salesforce.com",
)


def person() -> TenantContext:
    return TenantContext(
        tenant_id=uuid4(),
        user_id=uuid4(),
        permissions=frozenset({"agent:chat", "salesforce:mcp:read"}),
    )


def record(context: TenantContext) -> ConnectionRecord:
    return BrowserConnections().register(context, IDENTITY)


def tool(name: str) -> Tool:
    return next(item for item in TOOLS if item.name == name)


def settings(**values) -> Settings:
    return Settings(_env_file=None, **values)


async def answer_calls(runs: RelayRuns, run, reply):
    """Play the extension: answer every batch with reply(call) until the run finishes."""
    step = await runs.step(run)
    batches = []
    while isinstance(step, BrowserCallsResponse):
        batches.append(step)
        run.relay.deliver(tuple(BrowserResult(id=c.id, **reply(c)) for c in step.calls))
        step = await runs.step(run)
    return step, batches


async def test_a_query_becomes_one_request_for_the_extension_and_its_answer_comes_back():
    context = person()
    rec = record(context)
    client = BrowserSalesforceClient(BrowserTransport(settings()), settings())
    runs = RelayRuns(settings())

    async def work():
        return await client.call(
            context, rec, URL, tool("soqlQuery"), {"q": "SELECT Id FROM Account"}
        )

    run = runs.open(context, rec, work, allow_writes=False)
    rows = {"totalSize": 1, "done": True, "records": [{"Id": "001000000000001AAA"}]}
    result, batches = await answer_calls(runs, run, lambda call: {"status": 200, "body": rows})

    assert result.isError is False
    assert result.structuredContent == rows
    [batch] = batches
    assert batch.instance_url == "https://example.my.salesforce.com"
    assert batch.org_id == "00D000000000001"
    [call] = batch.calls
    assert call.method == "GET" and call.write is False
    assert call.path == "/services/data/v66.0/query?q=SELECT%20Id%20FROM%20Account"
    # The run is gone once it answered.
    with pytest.raises(BrowserRunNotFoundError):
        runs.find(context, run.run_id)


async def test_requests_carry_no_credential_and_no_host():
    context = person()
    rec = record(context)
    client = BrowserSalesforceClient(BrowserTransport(settings()), settings())
    runs = RelayRuns(settings())

    async def work():
        return await client.call(context, rec, URL, tool("getObjectSchema"), {"objects": "Account"})

    run = runs.open(context, rec, work, allow_writes=False)
    step = await runs.step(run)
    assert isinstance(step, BrowserCallsResponse)
    dumped = step.model_dump_json()
    assert "Bearer" not in dumped and "token" not in dumped.lower()
    assert all(call.path.startswith("/services/data/") for call in step.calls)
    runs.cancel(run)


async def test_no_api_scope_needed_and_discovery_makes_no_request():
    context = person()
    rec = record(context)
    assert rec.scopes == ("browser",)
    client = BrowserSalesforceClient(BrowserTransport(settings()), settings())
    # Outside a run: nothing may reach Salesforce, and discovery does not try.
    assert await client.discover(context, rec, URL) == TOOLS
    assert client.snapshot(rec.connection_id, URL).state is MCPState.CONNECTED
    with pytest.raises(BrowserUnavailableError):
        await client.call(context, rec, URL, tool("soqlQuery"), {"q": "SELECT Id FROM Account"})


async def test_changes_are_refused_unless_the_run_was_a_confirmation():
    relay = BrowserRelay(allow_writes=False, timeout_seconds=5)
    with pytest.raises(BrowserWriteRefusedError):
        await relay.request(operation="direct.create", method="POST", path="/x", body={"a": 1})
    assert relay.take() == ()

    context = person()
    rec = record(context)
    client = BrowserSalesforceClient(BrowserTransport(settings()), settings())
    runs = RelayRuns(settings())

    async def create():
        return await client.call(
            context,
            rec,
            URL,
            tool("createSobjectRecord"),
            {"sobject-name": "Account", "body": {"Name": "Acme"}},
            idempotent=False,
        )

    run = runs.open(context, rec, create, allow_writes=True)
    created = {"id": "001000000000009AAA", "success": True}
    result, [batch] = await answer_calls(runs, run, lambda call: {"status": 201, "body": created})
    [call] = batch.calls
    assert (call.method, call.write, call.body) == ("POST", True, {"Name": "Acme"})
    assert call.path == "/services/data/v66.0/sobjects/Account"
    assert result.structuredContent == created


async def test_salesforce_refusals_are_reported_like_the_direct_client():
    context = person()
    rec = record(context)
    client = BrowserSalesforceClient(BrowserTransport(settings()), settings())
    runs = RelayRuns(settings())

    async def query():
        return await client.call(context, rec, URL, tool("soqlQuery"), {"q": "SELECT Nope FROM X"})

    # A query Salesforce rejects as written: its reason, as a tool result.
    run = runs.open(context, rec, query, allow_writes=False)
    rejected = [{"errorCode": "INVALID_FIELD", "message": "No such column 'Nope'"}]
    result, _ = await answer_calls(runs, run, lambda call: {"status": 400, "body": rejected})
    assert result.isError is True
    assert "INVALID_FIELD" in result.content[0].text

    # The browser's session was refused: say how to fix it.
    run = runs.open(context, rec, query, allow_writes=False)
    expired = [{"errorCode": "INVALID_SESSION_ID", "message": "Session expired"}]
    with pytest.raises(BrowserSessionError):
        await answer_calls(runs, run, lambda call: {"status": 401, "body": expired})

    # The extension could not make the request at all (blocked, offline, another org).
    run = runs.open(context, rec, query, allow_writes=False)
    with pytest.raises(BrowserCallFailedError):
        await answer_calls(runs, run, lambda call: {"status": 0, "body": None})


async def test_oversized_answers_are_refused():
    context = person()
    rec = record(context)
    small = settings(mcp_max_response_bytes=65_536)
    client = BrowserSalesforceClient(BrowserTransport(small), small)
    runs = RelayRuns(small)

    async def query():
        return await client.call(
            context, rec, URL, tool("soqlQuery"), {"q": "SELECT Id FROM Account"}
        )

    run = runs.open(context, rec, query, allow_writes=False)
    huge = {"records": [{"Name": "x" * 70_000}]}
    with pytest.raises(ResourceLimitError):
        await answer_calls(runs, run, lambda call: {"status": 200, "body": huge})


async def test_a_run_belongs_to_its_session_only():
    owner, other = person(), person()
    rec = record(owner)
    runs = RelayRuns(settings())
    relay_started = asyncio.Event()

    async def work():
        relay_started.set()
        await asyncio.sleep(3600)

    run = runs.open(owner, rec, work, allow_writes=False)
    await relay_started.wait()
    assert runs.find(owner, run.run_id) is run
    with pytest.raises(BrowserRunNotFoundError):
        runs.find(other, run.run_id)
    runs.cancel(run)
    with pytest.raises(BrowserRunNotFoundError):
        runs.find(owner, run.run_id)


async def test_an_unanswered_request_times_out():
    relay = BrowserRelay(allow_writes=False, timeout_seconds=0.05)
    with pytest.raises(BrowserCallTimeoutError):
        await relay.request(operation="direct.query", method="GET", path="/x", body=None)


async def test_answers_for_unknown_requests_are_ignored_and_runs_are_bounded():
    relay = BrowserRelay(allow_writes=False, timeout_seconds=5)
    relay.deliver((BrowserResult(id=uuid4().hex, status=200, body={"x": 1}),))
    relay.calls = MAX_CALLS_PER_RUN
    with pytest.raises(ResourceLimitError):
        await relay.request(operation="direct.query", method="GET", path="/x", body=None)


def test_identity_must_be_a_salesforce_org_user_and_my_domain():
    with pytest.raises(ValueError):
        BrowserIdentity(**{**IDENTITY.model_dump(), "instance_url": "https://evil.example.com"})
    with pytest.raises(ValueError):
        BrowserIdentity(**{**IDENTITY.model_dump(), "org_id": "not-an-org"})
    with pytest.raises(ValueError):
        BrowserIdentity(**{**IDENTITY.model_dump(), "user_id": "00D000000000001"})


async def test_connections_are_per_session_and_carry_no_secret():
    connections = BrowserConnections()
    first, second = person(), person()
    rec = connections.register(first, IDENTITY)
    assert await connections.list(first) == (rec,)
    assert await connections.list(second) == ()
    assert await connections.get(first, rec.connection_id) is rec
    with pytest.raises(ConnectionNotFoundError):
        await connections.get(second, rec.connection_id)
    assert rec.status is ConnectionStatus.ACTIVE
    assert rec.access_token_expires_at is None
    assert rec.created_at <= datetime.now(UTC)
    assert connections.forget(first) is rec
    assert await connections.list(first) == ()
