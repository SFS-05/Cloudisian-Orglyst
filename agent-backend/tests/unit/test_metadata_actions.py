"""Custom objects and fields: plan -> preview -> confirm -> execute -> verify -> refresh.

TEST ONLY synthetic servers. The headless-360 double answers dispatch with the
envelopes captured from the real org, including its refusal to create
CustomObject through the Tooling API.
"""

import asyncio
from uuid import uuid4

import httpx
import pytest
from pydantic import ValidationError

from app.agent.actions import PendingActionStore
from app.agent.assistant import Assistant
from app.agent.conversation import ConversationStore
from app.agent.guardrails import ExecutionBudget
from app.agent.metadata_intents import metadata_request, parse_fields
from app.agent.policy import MODE_CAPABILITIES, AgentMode, AgentPermissionPolicy
from app.agent.runtime import AgentRuntime
from app.agent.workflows import SchemaCache
from app.common.errors import ConfirmationRequiredError
from app.salesforce.capabilities import HostedMCPProvider
from app.salesforce.mcp_client import HostedMCPClient
from app.salesforce.metadata_tools import CustomFieldSpec, CustomObjectSpec, field_body, object_body
from tests.mcp_support import setup_mcp
from tests.unit.test_grounding_and_assistant import ScriptedModel
from tests.workflow_support import HEADLESS_URL, HeadlessLikeServer, SalesforceLikeServer, route

ADMIN = {"salesforce:mcp:write", "salesforce:platform:admin"}


async def org(
    *,
    object_createable: bool = False,
    existing: dict[str, list[str]] | None = None,
    mode: AgentMode = AgentMode.FULL_AGENT,
):
    settings, context, record, _, base = await setup_mcp()
    settings = settings.model_copy(update={"mcp_headless_url": HEADLESS_URL})
    context = context.model_copy(update={"permissions": context.permissions | ADMIN})
    data = SalesforceLikeServer(writes=True)
    platform = HeadlessLikeServer(
        tooling=True, object_createable=object_createable, data=data, existing=existing
    )
    client = HostedMCPClient(
        settings, base.connections, lambda: httpx.MockTransport(route(data, platform))
    )
    store = PendingActionStore()
    permission = AgentPermissionPolicy(mode, MODE_CAPABILITIES[mode], True, frozenset())
    provider = HostedMCPProvider(
        settings, base.connections, client, permission=permission, confirmations=store
    )
    await client.discover(context, record, HEADLESS_URL)
    helper = Assistant(
        ScriptedModel("TEST ONLY"),
        settings,
        ConversationStore(),
        asyncio.Semaphore(1),
        SchemaCache(),
        actions=store,
        permission=permission,
    )

    async def ask(question: str, conversation_id=None):
        return await helper.answer(
            context=context,
            question=question,
            conversation_id=conversation_id,
            record=record,
            capabilities=provider,
            request_id=uuid4(),
            trace_id=uuid4(),
        )

    return ask, data, platform, provider, (context, record, settings)


def posts(platform: HeadlessLikeServer) -> list[str]:
    return [url for method, url in platform.dispatches if method == "POST"]


async def test_object_creation_refused_by_salesforce_is_reported_with_a_way_forward():
    ask, _, platform, provider, _ = await org(object_createable=False)
    answer = await ask("Create a custom object called Project with Budget currency.")
    assert answer.intent == "SALESFORCE_METADATA_CREATE"
    assert answer.status == "unavailable" and answer.pending_action is None
    assert answer.failure == "PLATFORM_ACTION_UNAVAILABLE"
    assert "do not currently expose custom-object creation" in answer.answer
    assert "Setup → Object Manager → Create → Custom Object" in answer.answer
    assert "'Add Budget currency to Project'" in answer.answer
    assert "`api` scope" in answer.answer
    assert posts(platform) == [], "nothing is attempted that Salesforce said it will refuse"
    await provider.client.close()


async def test_object_with_fields_is_planned_confirmed_created_verified_and_visible():
    ask, data, platform, provider, _ = await org(object_createable=True)
    preview = await ask(
        "Create a custom object called Project with Budget Currency, Status Picklist, "
        "Start Date and Account lookup."
    )
    assert preview.status == "confirmation_required", preview.answer
    pending = preview.pending_action
    assert pending.risk == "METADATA" and pending.confirm_label == "Create"
    changes = "\n".join(pending.changes)
    assert "1. Create custom object Project__c (label Project, plural Projects" in changes
    assert "Add Budget__c — Currency" in changes
    assert "Add Status__c — Picklist: Planned, In Progress, Completed (default values" in changes
    assert "Add Start_Date__c — Date" in changes
    assert "Add Account__c — Lookup → Account" in changes
    assert "Inspector AI Access" in changes
    assert posts(platform) == [], "a preview never changes the org"

    done = await ask("Confirm.", preview.conversation_id)
    assert done.status == "complete", done.answer
    assert "Created custom object Project__c with 4 fields." in done.answer
    assert "Project__c" in platform.objects
    created = {f["api"]: f for f in platform.fields.values() if f["object"] == "Project__c"}
    assert {name: f["type"] for name, f in created.items()} == {
        "Budget__c": "Currency",
        "Status__c": "Picklist",
        "Start_Date__c": "Date",
        "Account__c": "Lookup",
    }
    assert created["Account__c"]["referenceTo"] == "Account"
    assert created["Status__c"]["values"] == ["Planned", "In Progress", "Completed"]
    assert len(platform.records["FieldPermissions"]) == 4
    assert len(platform.records["ObjectPermissions"]) == 1
    assert len(platform.records["PermissionSetAssignment"]) == 1

    # The schema cache and vocabulary were refreshed: no restart needed.
    fields = await ask("What fields does Project have?", preview.conversation_id)
    assert fields.intent == "SALESFORCE_SCHEMA"
    for name in ("Budget__c", "Status__c", "Start_Date__c", "Account__c"):
        assert f"`{name}`" in fields.answer
    await provider.client.close()


async def test_follow_up_fields_go_to_the_object_just_created():
    ask, _, platform, provider, _ = await org(object_createable=True)
    first = await ask("Create a custom object called Project.")
    await ask("Confirm.", first.conversation_id)
    follow = await ask("Add a Priority picklist.", first.conversation_id)
    assert follow.status == "confirmation_required", follow.answer
    assert follow.pending_action.target == "Project (Project__c)"
    assert "Priority__c — Picklist: High, Medium, Low" in follow.pending_action.changes[0]
    await provider.client.close()


async def test_existing_fields_are_skipped_and_only_new_ones_created():
    ask, _, platform, provider, _ = await org(existing={"Project__c": ["Budget__c"]})
    preview = await ask("Add Budget currency and a Priority picklist to Project.")
    assert preview.status == "confirmation_required", preview.answer
    assert any("Budget__c already exists" in w for w in preview.pending_action.warnings)
    assert all("Budget__c" not in line for line in preview.pending_action.changes)
    done = await ask("Confirm.", preview.conversation_id)
    assert done.status == "complete", done.answer
    assert "Added 1 field to Project__c." in done.answer
    names = [f["api"] for f in platform.fields.values()]
    assert names.count("Budget__c") == 1 and "Priority__c" in names
    await provider.client.close()


async def test_a_failed_step_stops_the_change_and_names_the_step():
    ask, _, platform, provider, _ = await org(existing={"Project__c": []})
    platform.fail_field = "Status__c"
    preview = await ask("Add Budget currency, Status picklist and Start Date to Project.")
    done = await ask("Confirm.", preview.conversation_id)
    assert done.status == "partial"
    assert done.failure == "VALIDATION_ERROR"
    assert "stopped at step 2 of 4 (Add Status__c to Project__c)" in done.answer
    assert "DUPLICATE_DEVELOPER_NAME" in done.answer
    assert "✓ Add Budget__c to Project__c" in done.answer
    created = [f["api"] for f in platform.fields.values()]
    assert "Start_Date__c" not in created, "dependent steps are not run after a failure"
    assert platform.records["FieldPermissions"] == []
    await provider.client.close()


async def test_unknown_objects_and_missing_details_are_asked_about_not_guessed():
    ask, _, platform, provider, _ = await org()
    missing = await ask("Add a Priority picklist to Warehouse.")
    assert missing.failure == "RECORD_NOT_FOUND"
    assert "There is no Warehouse__c object" in missing.answer
    unnamed = await ask("Create an object.")
    assert unnamed.status == "clarification"
    assert "What should the new custom object be called?" in unnamed.answer
    values = await ask("Add a Region picklist to Account.")
    assert values.status == "clarification"
    assert "Which values should the Region picklist have?" in values.answer
    assert posts(platform) == []
    await provider.client.close()


async def test_read_only_mode_refuses_metadata_changes():
    ask, _, platform, provider, _ = await org(mode=AgentMode.READ_ONLY)
    answer = await ask("Add a Priority picklist to Account.")
    assert answer.failure == "AUTHORIZATION_ERROR"
    assert "read_only mode" in answer.answer
    assert posts(platform) == []
    await provider.client.close()


async def test_metadata_creates_need_the_matching_confirmation():
    _, _, platform, provider, (context, record, _) = await org(existing={"Project__c": []})
    prepared = await provider.prepare(context, record)
    with pytest.raises(ConfirmationRequiredError):
        await prepared.executor.execute_output(
            context,
            "sf_meta_create_field",
            {
                "object": "Project__c",
                "api_name": "Budget__c",
                "label": "Budget",
                "type": "Currency",
            },
            ExecutionBudget(2, 2),
            connection_id=record.connection_id,
            confirmation=uuid4(),
        )
    assert posts(platform) == []
    await provider.client.close()


@pytest.mark.parametrize(
    "question",
    ["Create a custom object called Project", "Add a Priority picklist to Account", "find Acme"],
)
async def test_the_model_is_never_offered_metadata_or_dispatch_tools(question):
    _, _, _, provider, (context, record, settings) = await org(object_createable=True)
    prepared = await provider.prepare(context, record)
    runtime = AgentRuntime(ScriptedModel(), prepared.executor, settings, ConversationStore())
    offered = {spec.name for spec in runtime.tools(context, question)}
    assert not {name for name in offered if name.startswith("sf_meta_")}
    assert "sf_dispatch" not in offered
    await provider.client.close()


def test_specs_are_validated_before_any_request_exists():
    for bad in (
        {"object": "Project__c", "api_name": "Bad__Name__c", "label": "X", "type": "Text"},
        {"object": "Project__c", "api_name": "Status__c", "label": "Status", "type": "Picklist"},
        {"object": "Project__c", "api_name": "Account__c", "label": "Account", "type": "Lookup"},
        {"object": "Project__c", "api_name": "Name__c", "label": "<b>x</b>", "type": "Text"},
        {"object": "../evil", "api_name": "X__c", "label": "X", "type": "Text"},
    ):
        with pytest.raises(ValidationError):
            CustomFieldSpec.model_validate(bad)
    picklist = field_body(
        CustomFieldSpec(
            object="Project__c",
            api_name="Status__c",
            label="Status",
            type="Picklist",
            picklist_values=["Planned", "Done"],
        )
    )
    assert picklist["FullName"] == "Project__c.Status__c"
    assert picklist["Metadata"]["valueSet"]["restricted"] is True  # type: ignore[index]
    lookup = field_body(
        CustomFieldSpec(
            object="Project__c",
            api_name="Account__c",
            label="Account",
            type="Lookup",
            reference_to="Account",
            relationship_name="Projects",
        )
    )
    assert lookup["Metadata"]["referenceTo"] == "Account"  # type: ignore[index]
    body = object_body(
        CustomObjectSpec(
            api_name="Project__c",
            label="Project",
            plural_label="Projects",
            name_field_label="Project Name",
        )
    )
    assert body["Metadata"]["deploymentStatus"] == "Deployed"  # type: ignore[index]


def test_field_phrases_become_typed_field_requests():
    fields, problems = parse_fields(
        "Budget Currency, Status Picklist, Start Date and Account lookup"
    )
    assert [(f.api_name, f.type) for f in fields] == [
        ("Budget__c", "Currency"),
        ("Status__c", "Picklist"),
        ("Start_Date__c", "Date"),
        ("Account__c", "Lookup"),
    ]
    assert not problems
    inferred, _ = parse_fields("Budget, Priority")
    assert inferred[0].inferred_type and inferred[1].default_values
    listed, _ = parse_fields("Category picklist (Internal, External)")
    assert listed[0].picklist_values == ("Internal", "External")
    multi = metadata_request(
        "Create Project__c with:\nName\nBudget__c currency\nStart_Date__c date"
    )
    assert multi is not None and [f.api_name for f in multi.fields] == [
        "Budget__c",
        "Start_Date__c",
    ]
