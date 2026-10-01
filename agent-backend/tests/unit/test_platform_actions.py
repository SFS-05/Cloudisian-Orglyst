"""Setup / platform requests through Headless 360: Discover -> Describe -> decide.

TEST ONLY synthetic servers. The agent reports what Salesforce actually offers
and never dispatches: guidance recipes, unapproved operations and the generic
proxy all end with an honest "nothing was changed".
"""

from uuid import uuid4

import httpx

from app.agent.actions import PendingActionStore
from app.agent.intent import SalesforceIntentRouter
from app.agent.platform_actions import PlatformActions, executable_steps
from app.agent.policy import MODE_CAPABILITIES, AgentMode, AgentPermissionPolicy
from app.agent.workflows import SchemaCache
from app.common.errors import FailureKind
from app.salesforce.capabilities import HostedMCPProvider
from app.salesforce.mcp_client import HostedMCPClient
from tests.mcp_support import setup_mcp
from tests.workflow_support import (
    GUIDANCE_RECIPE,
    HEADLESS_URL,
    HeadlessLikeServer,
    SalesforceLikeServer,
    route,
)

EXECUTABLE = "platform-custom-object-tooling"
STEPS = [{"api": "POST /services/data/v67.0/tooling/sobjects/CustomObject"}]


async def platform(
    recipes=None,
    *,
    mode: AgentMode = AgentMode.FULL_AGENT,
    operations=(),
    headless: bool = True,
    connect: bool = True,
):
    settings, context, record, _, base = await setup_mcp()
    if headless:
        settings = settings.model_copy(update={"mcp_headless_url": HEADLESS_URL})
    data, remote = SalesforceLikeServer(writes=True), HeadlessLikeServer(recipes)
    client = HostedMCPClient(
        settings, base.connections, lambda: httpx.MockTransport(route(data, remote))
    )
    permission = AgentPermissionPolicy(mode, MODE_CAPABILITIES[mode], True, frozenset(operations))
    provider = HostedMCPProvider(
        settings,
        base.connections,
        client,
        permission=permission,
        confirmations=PendingActionStore(),
    )
    if headless and connect:
        await client.discover(context, record, HEADLESS_URL)
    prepared = await provider.prepare(context, record)
    actions = PlatformActions(
        prepared.executor, SchemaCache(), permission, prepared.platform_available
    )

    async def ask(question: str):
        routed = SalesforceIntentRouter().route(question)
        return await actions.plan(routed, context, record, uuid4(), question)

    return ask, prepared, data, remote, provider, (context, record)


def called(remote: HeadlessLikeServer) -> list[str]:
    return [call["name"] for call in remote.calls]


async def test_guidance_only_recipes_are_reported_as_unavailable_with_the_manual_route():
    ask, _, data, remote, provider, _ = await platform()
    result = await ask("Create a validation rule on Account.")
    assert result.plan is None
    outcome = result.outcome
    assert outcome.failure is FailureKind.PLATFORM_ACTION_UNAVAILABLE
    assert outcome.lead == (
        "I can manage Salesforce records through the active SObject MCP server, but "
        "validation rule creation is not currently exposed by the connected "
        "Salesforce MCP capabilities."
    )
    assert f"`{GUIDANCE_RECIPE}`" in outcome.body
    assert "no executable steps" in outcome.body and "Nothing was changed." in outcome.body
    assert "Setup → Object Manager" in outcome.body
    assert called(remote) == ["discover", "describe"]
    assert remote.calls[1]["arguments"] == {"id": GUIDANCE_RECIPE}
    assert data.writes == []
    assert outcome.claims and set(outcome.claims[0][1]).issubset(outcome.evidence)
    await provider.client.close()


async def test_an_executable_recipe_that_is_not_allowlisted_is_refused_with_instructions():
    ask, _, data, remote, provider, _ = await platform({EXECUTABLE: STEPS})
    result = await ask("Create a validation rule on Account.")
    assert result.plan is None
    outcome = result.outcome
    assert outcome.failure is FailureKind.AUTHORIZATION_ERROR
    assert f"`{EXECUTABLE}`" in outcome.lead and "not enabled" in outcome.lead
    assert "POST /services/data/v67.0/tooling/sobjects/CustomObject" in outcome.body
    assert "AGENT_AGENT_PLATFORM_OPERATIONS" in outcome.body
    assert "dispatch" not in called(remote)
    await provider.client.close()


async def test_safe_write_mode_states_that_platform_changes_are_disabled():
    ask, _, _, remote, provider, _ = await platform(
        {EXECUTABLE: STEPS}, mode=AgentMode.SAFE_WRITE, operations=[EXECUTABLE]
    )
    outcome = (await ask("Create a validation rule on Account.")).outcome
    assert outcome.failure is FailureKind.AUTHORIZATION_ERROR
    assert "Platform changes are disabled in safe_write mode." in outcome.limitations
    assert "dispatch" not in called(remote)
    await provider.client.close()


async def test_an_enabled_recipe_is_still_not_executed_in_this_version():
    ask, _, _, remote, provider, _ = await platform({EXECUTABLE: STEPS}, operations=[EXECUTABLE])
    outcome = (await ask("Create a validation rule on Account.")).outcome
    assert outcome.failure is FailureKind.PLATFORM_ACTION_UNAVAILABLE
    assert "not implemented in this version" in outcome.lead
    assert "Nothing was changed." in outcome.lead
    assert "dispatch" not in called(remote)
    await provider.client.close()


async def test_without_the_platform_server_the_answer_says_so_and_records_still_work():
    ask, prepared, _, remote, provider, _ = await platform(headless=False)
    outcome = (await ask("Assign the Sales permission set to Jane.")).outcome
    assert outcome.failure is FailureKind.PLATFORM_ACTION_UNAVAILABLE
    assert "permission set assignment is not currently exposed" in outcome.lead
    assert "not connected" in outcome.body
    assert remote.calls == []
    assert prepared.executor.registry.has("sf_create")
    await provider.client.close()


async def test_a_platform_server_still_connecting_never_blocks_record_capabilities():
    _, prepared, _, _, provider, _ = await platform(connect=False)
    assert not prepared.platform_available
    assert any("Headless 360" in warning for warning in prepared.warnings)
    assert prepared.executor.registry.has("sf_query")
    await provider.client.close()


async def test_the_generic_dispatch_proxy_is_never_registered_and_says_why():
    _, prepared, _, _, provider, (context, record) = await platform(operations=["*"])
    registry = prepared.executor.registry
    assert registry.has("sf_discover") and registry.has("sf_describe")
    assert not registry.has("sf_dispatch") and not registry.has("sf_readonly")
    reasons = {d.name: d.reason for d in prepared.decisions if d.server == "headless-360"}
    assert "context/credential" in reasons["dispatch"]
    assert "context/credential" in reasons["dispatch_readonly"]
    assert "MCP host" in reasons["display_widget"]
    status = await provider.status(context, record)
    roles = {server.role: server for server in status.servers}
    assert roles["platform"].discovered == 5 and roles["platform"].allowed == 2
    assert roles["data"].allowed >= 5
    await provider.client.close()


def test_executable_steps_reads_recipes_and_operations_but_not_guidance():
    assert executable_steps({"sor": {"steps": []}, "referenced_operation_ids": []}) == []
    assert executable_steps({"sor": {"steps": STEPS}}) == [STEPS[0]["api"]]
    assert executable_steps({"sor": {"steps": [{"method": "PATCH", "path": "/x"}]}}) == ["PATCH /x"]
    assert executable_steps({"referenced_operation_ids": ["op-1"]}) == ["operation op-1"]
    assert executable_steps("not a recipe") == []
