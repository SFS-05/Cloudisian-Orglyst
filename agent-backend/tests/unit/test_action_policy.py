"""Agent permission policy, risk model, confirmation ledger and field coercion.

Pure units: no transport. These are the rules that decide, in code, whether a
change can happen at all and exactly which call a confirmation unlocks.
"""

from datetime import date, timedelta
from uuid import uuid4

import pytest
from mcp.types import Tool, ToolAnnotations

from app.agent.actions import (
    ActionClosedError,
    ActionIntent,
    ActionNotFoundError,
    ActionPlan,
    ActionPreview,
    ActionState,
    PendingActionStore,
    PlannedCall,
    arguments_digest,
)
from app.agent.intent import ConversationFocus, Intent, SalesforceIntentRouter
from app.agent.policy import (
    MODE_CAPABILITIES,
    ActionRisk,
    AgentMode,
    AgentPermissionPolicy,
    Capability,
)
from app.agent.record_actions import FieldValueError, coerce, resolve_field
from app.agent.tool_registry import ToolRegistry
from app.common.errors import ToolAuthorizationError
from app.config.settings import Settings
from app.salesforce.mcp_policy import evaluate
from app.salesforce.mcp_results import FieldInfo, ObjectSchema
from app.security.authorization import ToolRisk
from app.security.tenant import TenantContext
from app.tools.base import ToolDefinition
from tests.workflow_support import headless_tools, write_tools


def policy(mode: AgentMode, *, confirm_writes: bool = True, operations=()) -> AgentPermissionPolicy:
    return AgentPermissionPolicy(
        mode, MODE_CAPABILITIES[mode], confirm_writes, frozenset(operations)
    )


def user() -> TenantContext:
    return TenantContext(tenant_id=uuid4(), user_id=uuid4(), permissions=frozenset({"agent:chat"}))


# --- modes and the risk ceiling ---------------------------------------------------


def test_default_settings_are_read_only():
    settings = Settings(_env_file=None, environment="test")
    permission = AgentPermissionPolicy.from_settings(settings)
    assert permission.mode is AgentMode.READ_ONLY
    assert permission.tool_risks == frozenset({ToolRisk.READ_ONLY, ToolRisk.ANALYSIS})
    assert not permission.allows(Capability.ALLOW_CREATE)


def test_each_mode_raises_the_ceiling_only_as_far_as_it_allows():
    assert ToolRisk.MUTATING in policy(AgentMode.SAFE_WRITE).tool_risks
    assert ToolRisk.DESTRUCTIVE in policy(AgentMode.SAFE_WRITE).tool_risks
    assert ToolRisk.ADMIN not in policy(AgentMode.SAFE_WRITE).tool_risks
    assert ToolRisk.ADMIN in policy(AgentMode.FULL_AGENT).tool_risks


def test_deletes_and_admin_always_need_a_human_even_when_writes_do_not():
    relaxed = policy(AgentMode.FULL_AGENT, confirm_writes=False)
    assert relaxed.requires_confirmation(ActionRisk.DESTRUCTIVE)
    assert relaxed.requires_confirmation(ActionRisk.ADMIN)
    assert not relaxed.requires_confirmation(ActionRisk.WRITE)
    assert policy(AgentMode.SAFE_WRITE).requires_confirmation(ActionRisk.WRITE)
    assert not relaxed.requires_confirmation(ActionRisk.READ)


def test_platform_operations_need_full_agent_and_an_explicit_allowlist():
    recipe = "platform-custom-object-generate"
    assert not policy(AgentMode.FULL_AGENT).platform_operation_enabled(recipe)
    assert policy(AgentMode.FULL_AGENT, operations=[recipe]).platform_operation_enabled(recipe)
    # An allowlist without the mode is not enough.
    assert not policy(AgentMode.SAFE_WRITE, operations=["*"]).platform_operation_enabled(recipe)


# --- discovered tool decisions ------------------------------------------------------


@pytest.mark.parametrize(
    "name", ["createSobjectRecord", "updateSobjectRecord", "deleteSobjectRecord"]
)
def test_record_writes_are_blocked_in_read_only_with_a_stated_reason(name):
    remote = next(tool for tool in write_tools() if tool.name == name)
    decision = evaluate(remote, "sobject-all", policy(AgentMode.READ_ONLY))
    assert not decision.allowed
    assert "read_only" in decision.reason
    # With no policy at all the default is still read-only.
    assert not evaluate(remote, "sobject-all").allowed
    assert evaluate(remote, "sobject-all", policy(AgentMode.SAFE_WRITE)).allowed


def test_delete_is_classified_destructive_and_create_as_a_non_retryable_write():
    tools = {tool.name: tool for tool in write_tools()}
    delete = evaluate(tools["deleteSobjectRecord"], "sobject-all", policy(AgentMode.SAFE_WRITE))
    create = evaluate(tools["createSobjectRecord"], "sobject-all", policy(AgentMode.SAFE_WRITE))
    assert delete.capability.risk is ActionRisk.DESTRUCTIVE
    assert create.capability.risk is ActionRisk.WRITE
    # A lost create response could mean the record exists: never resent.
    assert create.capability.supports_retry is False


@pytest.mark.parametrize("mode", list(AgentMode))
def test_generic_headless_dispatch_is_never_offered_in_any_mode(mode):
    permission = policy(mode, operations=["*"])
    for remote in headless_tools():
        decision = evaluate(remote, "headless-360", permission)
        if remote.name in {"dispatch", "dispatch_readonly", "display_widget"}:
            assert not decision.allowed, remote.name
            assert decision.reason
        else:
            assert decision.allowed, (remote.name, decision.reason)


def test_unknown_and_unreviewed_tools_are_blocked_with_reasons():
    stranger = Tool(
        name="deployMetadata",
        inputSchema={"type": "object"},
        annotations=ToolAnnotations(readOnlyHint=True),
    )
    full = policy(AgentMode.FULL_AGENT)
    assert "unknown tools never execute" in evaluate(stranger, "sobject-all", full).reason
    related = Tool(name="updateRelatedRecord", inputSchema={"type": "object"})
    assert "not reviewed" in evaluate(related, "sobject-all", full).reason


def test_a_write_tool_whose_contract_drifted_is_blocked():
    create = next(tool for tool in write_tools() if tool.name == "createSobjectRecord")
    drifted = create.model_copy(
        update={
            "inputSchema": {
                "type": "object",
                "properties": {"sobjectName": {"type": "string"}, "body": {"type": "object"}},
                "required": ["sobjectName", "body"],
            }
        }
    )
    decision = evaluate(drifted, "sobject-all", policy(AgentMode.SAFE_WRITE))
    assert not decision.allowed
    assert "no longer match" in decision.reason


def test_the_default_registry_refuses_a_write_tool():
    class Writer:
        definition = ToolDefinition(
            name="sf_create",
            description="TEST ONLY",
            risk=ToolRisk.MUTATING,
            required_permissions=frozenset({"salesforce:mcp:write"}),
            requires_confirmation=True,
        )

    with pytest.raises(ToolAuthorizationError):
        ToolRegistry().register(Writer())  # type: ignore[arg-type]


# --- the confirmation ledger ---------------------------------------------------------


def plan(arguments=None) -> ActionPlan:
    arguments = arguments or {"sobject-name": "Account", "id": "001000000000001AAA"}
    return ActionPlan(
        intent=ActionIntent.DELETE_RECORD,
        server="sobject-all",
        object="Account",
        operation="delete",
        risk=ActionRisk.DESTRUCTIVE,
        requires_confirmation=True,
        target_id="001000000000001AAA",
        target_name="Acme",
        calls=(PlannedCall(tool="sf_delete", arguments=arguments, purpose="Delete Acme"),),
        preview=ActionPreview(
            action="Delete Account", target="Acme", risk=ActionRisk.DESTRUCTIVE, impact="TEST"
        ),
    )


def test_a_confirmation_unlocks_exactly_the_planned_call_once():
    store, context = PendingActionStore(), user()
    action = store.create(context, uuid4(), uuid4(), plan())
    call = action.plan.calls[0]
    # Pending is not confirmed.
    assert not store.consume(context, action.plan.action_id, call.tool, call.arguments)
    store.confirm(context, action.plan.action_id, "button")
    altered = {**call.arguments, "id": "001000000000002AAA"}
    assert not store.consume(context, action.plan.action_id, call.tool, altered)
    assert not store.consume(context, action.plan.action_id, "sf_update", call.arguments)
    assert store.consume(context, action.plan.action_id, call.tool, call.arguments)
    # Used once; a replay is refused.
    assert not store.consume(context, action.plan.action_id, call.tool, call.arguments)


def test_another_user_or_tenant_cannot_see_confirm_or_consume_an_action():
    store, owner = PendingActionStore(), user()
    action = store.create(owner, uuid4(), uuid4(), plan())
    store.confirm(owner, action.plan.action_id, "button")
    call = action.plan.calls[0]
    for stranger in (
        user(),
        TenantContext(tenant_id=owner.tenant_id, user_id=uuid4()),
        TenantContext(tenant_id=uuid4(), user_id=owner.user_id),
    ):
        with pytest.raises(ActionNotFoundError):
            store.get(stranger, action.plan.action_id)
        with pytest.raises(ActionNotFoundError):
            store.confirm(stranger, action.plan.action_id, "button")
        assert not store.consume(stranger, action.plan.action_id, call.tool, call.arguments)


def test_cancelled_and_expired_actions_cannot_be_confirmed():
    store, context = PendingActionStore(), user()
    cancelled = store.create(context, uuid4(), uuid4(), plan())
    store.cancel(context, cancelled.plan.action_id)
    with pytest.raises(ActionClosedError):
        store.confirm(context, cancelled.plan.action_id, "button")

    expiring = PendingActionStore(ttl_seconds=0)
    stale = expiring.create(context, uuid4(), uuid4(), plan())
    stale.created -= 1
    with pytest.raises(ActionClosedError):
        expiring.confirm(context, stale.plan.action_id, "button")
    assert stale.state is ActionState.EXPIRED


def test_confirming_twice_is_idempotent_and_a_new_preview_supersedes_the_old():
    store, context, conversation = PendingActionStore(), user(), uuid4()
    first = store.create(context, uuid4(), conversation, plan())
    assert store.confirm(context, first.plan.action_id, "button") is first
    assert store.confirm(context, first.plan.action_id, "button").state is ActionState.CONFIRMED

    older = store.create(context, uuid4(), conversation, plan())
    newer = store.create(context, uuid4(), conversation, plan())
    assert older.state is ActionState.CANCELLED
    assert store.pending_for(context, conversation) is newer


def test_argument_digests_ignore_key_order_but_not_values():
    one = arguments_digest("sf_update", {"id": "1", "body": {"Phone": "1", "Name": "A"}})
    same = arguments_digest("sf_update", {"body": {"Name": "A", "Phone": "1"}, "id": "1"})
    other = arguments_digest("sf_update", {"id": "1", "body": {"Phone": "2", "Name": "A"}})
    assert one == same != other


# --- routing change requests ----------------------------------------------------------


@pytest.mark.parametrize(
    ("question", "intent", "obj"),
    [
        (
            "Create a test Account named AI Agent Demo Test.",
            Intent.SALESFORCE_CREATE_RECORD,
            "Account",
        ),
        (
            "Create an Account named Acme Two with phone 555.",
            Intent.SALESFORCE_CREATE_RECORD,
            "Account",
        ),
        ("Update AI Agent Demo Test phone to 9999999999.", Intent.SALESFORCE_UPDATE_RECORD, None),
        ("Delete AI Agent Demo Test.", Intent.SALESFORCE_DELETE_RECORD, None),
        ("Create a custom object Project__c.", Intent.SALESFORCE_METADATA_CREATE, "Project__c"),
        ("Create an object.", Intent.SALESFORCE_METADATA_CREATE, None),
        ("Add a Priority picklist to Project.", Intent.SALESFORCE_METADATA_CREATE, "Project"),
        ("Create a validation rule.", Intent.SALESFORCE_PLATFORM_ACTION, None),
        ("Deploy this metadata.", Intent.SALESFORCE_PLATFORM_ACTION, None),
        ("What is a custom object?", Intent.GENERAL, None),
        ("Assign the Sales permission set to Jane.", Intent.SALESFORCE_PLATFORM_ACTION, None),
        ("Create a user named Bob.", Intent.SALESFORCE_PLATFORM_ACTION, None),
        ("Show me Accounts named Acme", Intent.SALESFORCE_SEARCH, "Account"),
        ("What is Kubernetes?", Intent.GENERAL, None),
    ],
)
def test_change_requests_route_deterministically(question, intent, obj):
    routed = SalesforceIntentRouter().route(question)
    assert routed.intent is intent
    assert routed.object == obj


def test_pronouns_resolve_to_the_record_just_created():
    focus = ConversationFocus(
        last_intent=Intent.SALESFORCE_CREATE_RECORD,
        last_object="Account",
        last_entity="AI Agent Demo Test",
        last_entity_object="Account",
        last_record_ids=("001000000000901AAA",),
        last_entities=("AI Agent Demo Test",),
        last_action="create",
    )
    router = SalesforceIntentRouter()
    update = router.route("Update its phone number to 9999999999.", focus)
    assert update.intent is Intent.SALESFORCE_UPDATE_RECORD
    assert update.action.uses_context and update.action.value == "9999999999"
    delete = router.route("Delete it.", focus)
    assert delete.intent is Intent.SALESFORCE_DELETE_RECORD
    assert (delete.object, delete.entity) == ("Account", "AI Agent Demo Test")


# --- field resolution and value coercion ------------------------------------------------


def schema() -> ObjectSchema:
    return ObjectSchema(
        api_name="Account",
        label="Account",
        fields=(
            FieldInfo(api_name="Name", label="Account Name", type="string", length=10),
            FieldInfo(api_name="Phone", label="Account Phone", type="phone"),
            FieldInfo(
                api_name="Industry",
                label="Industry",
                type="picklist",
                picklist_values=("Energy", "Apparel"),
            ),
            FieldInfo(api_name="AnnualRevenue", label="Annual Revenue", type="currency"),
            FieldInfo(api_name="IsActive__c", label="Active", type="boolean"),
            FieldInfo(api_name="SLAExpirationDate__c", label="SLA Expiration Date", type="date"),
            FieldInfo(api_name="ParentId", label="Parent Account ID", type="reference"),
        ),
    )


def test_user_phrases_resolve_to_field_api_names():
    account = schema()
    assert [f.api_name for f in resolve_field(account, "phone number")] == ["Phone"]
    assert [f.api_name for f in resolve_field(account, "annual revenue")] == ["AnnualRevenue"]
    assert [f.api_name for f in resolve_field(account, "the industry field")] == ["Industry"]
    assert resolve_field(account, "favourite colour") == []


def test_values_are_coerced_to_the_field_type_or_explained():
    fields = {f.api_name: f for f in schema().fields}
    assert coerce(fields["AnnualRevenue"], "$2.5m") == 2_500_000
    assert coerce(fields["IsActive__c"], "yes") is True
    assert coerce(fields["Industry"], "energy") == "Energy"
    tomorrow = (date.today() + timedelta(days=1)).isoformat()
    assert coerce(fields["SLAExpirationDate__c"], "tomorrow") == tomorrow
    for field, raw, message in [
        ("Industry", "Mining", "not a Industry value"),
        ("AnnualRevenue", "lots", "must be a number"),
        ("IsActive__c", "maybe", "true or false"),
        ("SLAExpirationDate__c", "next week", "must be a date"),
        ("ParentId", "Acme", "Salesforce Id"),
        ("Name", "x" * 11, "at most 10"),
    ]:
        with pytest.raises(FieldValueError, match=message):
            coerce(fields[field], raw)
