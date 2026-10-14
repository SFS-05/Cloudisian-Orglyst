"""Security contract for mutations: nothing reaches Salesforce without a matching,
unused confirmation from the same user, and the model never sees a write tool.
"""

from uuid import uuid4

import httpx
import pytest

from app.agent.actions import (
    ActionIntent,
    ActionPlan,
    ActionPreview,
    PendingActionStore,
    PlannedCall,
)
from app.agent.conversation import ConversationStore
from app.agent.guardrails import ExecutionBudget
from app.agent.policy import MODE_CAPABILITIES, ActionRisk, AgentMode, AgentPermissionPolicy
from app.agent.runtime import AgentRuntime
from app.common.errors import ConfirmationRequiredError, ToolAuthorizationError, ToolValidationError
from app.salesforce.capabilities import HostedMCPProvider
from app.salesforce.mcp_client import HostedMCPClient
from app.security.tenant import TenantContext
from tests.mcp_support import TOKEN, setup_mcp
from tests.unit.test_grounding_and_assistant import ScriptedModel
from tests.workflow_support import SalesforceLikeServer

WRITE = "salesforce:mcp:write"
ACME = "001000000000001AAA"
UPDATE = {"sobject-name": "Account", "id": ACME, "body": {"Phone": "5550100"}}


async def armed(*, confirmations: bool = True, mode: AgentMode = AgentMode.FULL_AGENT):
    settings, context, record, _, base = await setup_mcp()
    context = context.model_copy(update={"permissions": context.permissions | {WRITE}})
    server = SalesforceLikeServer(writes=True)
    store = PendingActionStore() if confirmations else None
    permission = AgentPermissionPolicy(mode, MODE_CAPABILITIES[mode], True, frozenset())
    provider = HostedMCPProvider(
        settings,
        base.connections,
        HostedMCPClient(settings, base.connections, lambda: httpx.MockTransport(server.handle)),
        permission=permission,
        confirmations=store,
    )
    prepared = await provider.prepare(context, record)
    return settings, context, record, server, store, prepared.executor, provider


def plan(arguments=UPDATE, tool="sf_update") -> ActionPlan:
    return ActionPlan(
        intent=ActionIntent.UPDATE_RECORD,
        server="sobject-all",
        object="Account",
        operation="update",
        risk=ActionRisk.WRITE,
        requires_confirmation=True,
        target_id=ACME,
        target_name="Acme",
        calls=(PlannedCall(tool=tool, arguments=arguments, purpose="TEST ONLY"),),
        preview=ActionPreview(
            action="Update Account", target="Acme", risk=ActionRisk.WRITE, impact="TEST"
        ),
    )


async def attempt(executor, context, record, arguments=UPDATE, confirmation=None, tool="sf_update"):
    return await executor.execute_output(
        context,
        tool,
        arguments,
        ExecutionBudget(5, 5),
        connection_id=record.connection_id,
        request_id=uuid4(),
        confirmation=confirmation,
    )


async def test_a_mutation_without_a_confirmation_never_reaches_salesforce():
    _, context, record, server, store, executor, provider = await armed()
    with pytest.raises(ConfirmationRequiredError):
        await attempt(executor, context, record)
    # A made-up id is no better than none.
    with pytest.raises(ConfirmationRequiredError):
        await attempt(executor, context, record, confirmation=uuid4())
    # The non-raising path reports the same refusal as a failure, not a success.
    result = await executor.execute(
        context,
        "sf_update",
        UPDATE,
        ExecutionBudget(5, 5),
        connection_id=record.connection_id,
        confirmation=None,
    )
    assert not result.succeeded
    assert result.metadata.failure == "CONFIRMATION_REQUIRED"
    assert server.writes == []
    await provider.client.close()


async def test_a_confirmation_unlocks_only_its_own_arguments_once():
    _, context, record, server, store, executor, provider = await armed()
    action = store.create(context, record.connection_id, uuid4(), plan())
    store.confirm(context, action.plan.action_id, "button")
    changed = {**UPDATE, "body": {"Phone": "0000000"}}
    with pytest.raises(ConfirmationRequiredError):
        await attempt(executor, context, record, changed, action.plan.action_id)
    other = {**UPDATE, "id": "001000000000002AAA"}
    with pytest.raises(ConfirmationRequiredError):
        await attempt(executor, context, record, other, action.plan.action_id)
    await attempt(executor, context, record, confirmation=action.plan.action_id)
    assert len(server.writes) == 1
    with pytest.raises(ConfirmationRequiredError):
        await attempt(executor, context, record, confirmation=action.plan.action_id)
    assert len(server.writes) == 1
    await provider.client.close()


async def test_a_confirmation_for_an_update_does_not_authorize_a_delete():
    _, context, record, server, store, executor, provider = await armed()
    action = store.create(context, record.connection_id, uuid4(), plan())
    store.confirm(context, action.plan.action_id, "button")
    delete = {"sobject-name": "Account", "id": ACME}
    with pytest.raises(ConfirmationRequiredError):
        await attempt(executor, context, record, delete, action.plan.action_id, "sf_delete")
    assert server.writes == []
    await provider.client.close()


async def test_another_user_cannot_use_someone_elses_confirmation():
    _, owner, record, server, store, executor, provider = await armed()
    action = store.create(owner, record.connection_id, uuid4(), plan())
    store.confirm(owner, action.plan.action_id, "button")
    intruder = TenantContext(
        tenant_id=owner.tenant_id, user_id=uuid4(), permissions=owner.permissions
    )
    with pytest.raises(ToolAuthorizationError):
        await attempt(executor, intruder, record, confirmation=action.plan.action_id)
    assert server.writes == []
    await provider.client.close()


async def test_without_a_ledger_confirmation_required_tools_are_inert():
    _, context, record, server, _, executor, provider = await armed(confirmations=False)
    with pytest.raises(ConfirmationRequiredError):
        await attempt(executor, context, record, confirmation=uuid4())
    assert server.writes == []
    await provider.client.close()


async def test_write_permission_is_required_even_in_full_agent_mode():
    _, context, record, server, store, executor, provider = await armed()
    reader = context.model_copy(update={"permissions": context.permissions - {WRITE}})
    action = store.create(reader, record.connection_id, uuid4(), plan())
    store.confirm(reader, action.plan.action_id, "button")
    with pytest.raises(ToolAuthorizationError):
        await attempt(executor, reader, record, confirmation=action.plan.action_id)
    assert server.writes == []
    await provider.client.close()


@pytest.mark.parametrize(
    "body",
    [
        {"Id": "001000000000002AAA"},
        {"access_token": "x"},
        {"Phone": {"nested": "object"}},
        {},
        {f"Field{i}__c": "x" for i in range(51)},
    ],
)
async def test_unsafe_record_bodies_are_rejected_before_any_call(body):
    _, context, record, server, store, executor, provider = await armed()
    arguments = {**UPDATE, "body": body}
    action = store.create(context, record.connection_id, uuid4(), plan(arguments))
    store.confirm(context, action.plan.action_id, "button")
    with pytest.raises(ToolValidationError):
        await attempt(executor, context, record, arguments, action.plan.action_id)
    assert server.writes == []
    await provider.client.close()


@pytest.mark.parametrize(
    "question",
    [
        "Create an Account named Acme",
        "Update Acme phone to 555",
        "Delete Acme",
        "find and delete duplicate accounts",
        "search for Acme and update the schema",
        "What permission does this user have?",
    ],
)
async def test_the_model_tool_loop_is_never_offered_a_write_tool(question):
    settings, context, _, _, _, executor, provider = await armed()
    runtime = AgentRuntime(ScriptedModel(), executor, settings, ConversationStore())
    offered = {spec.name for spec in runtime.tools(context, question)}
    assert not offered & {"sf_create", "sf_update", "sf_delete", "sf_dispatch"}
    await provider.client.close()


async def test_write_tool_schemas_carry_no_context_or_credentials():
    _, _, _, _, _, executor, provider = await armed()
    for name in ("sf_create", "sf_update", "sf_delete"):
        tool = executor.registry.get(name)
        definition = tool.definition
        assert definition.requires_confirmation
        schema = str(definition.input_json_schema or {})
        for forbidden in ("tenant", "connection", "token", "url", TOKEN):
            assert forbidden.lower() not in schema.lower(), (name, forbidden)
    await provider.client.close()
