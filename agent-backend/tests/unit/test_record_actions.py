"""Record create / update / delete through the real executor, policy and ledger.

TEST ONLY synthetic org. Every change is planned without writing, previewed,
executed only with a confirmation that matches the planned call, and verified by
reading Salesforce back.
"""

import asyncio
from uuid import uuid4

import httpx

from app.agent.actions import PendingActionStore
from app.agent.assistant import Assistant
from app.agent.conversation import ConversationStore
from app.agent.intent import ConversationFocus, SalesforceIntentRouter
from app.agent.policy import MODE_CAPABILITIES, ActionRisk, AgentMode, AgentPermissionPolicy
from app.agent.record_actions import RecordActions, _split_target
from app.agent.workflows import SchemaCache
from app.common.errors import FailureKind
from app.salesforce.capabilities import HostedMCPProvider
from app.salesforce.mcp_client import HostedMCPClient
from tests.mcp_support import setup_mcp
from tests.unit.test_grounding_and_assistant import ScriptedModel
from tests.workflow_support import SalesforceLikeServer

WRITE = "salesforce:mcp:write"


def policy(mode: AgentMode = AgentMode.FULL_AGENT) -> AgentPermissionPolicy:
    return AgentPermissionPolicy(mode, MODE_CAPABILITIES[mode], True, frozenset())


class Org:
    """A connected org with the write tools offered by policy."""

    async def start(self, mode: AgentMode = AgentMode.FULL_AGENT, server=None) -> "Org":
        settings, context, record, _, base = await setup_mcp()
        self.settings, self.record = settings, record
        self.context = context.model_copy(update={"permissions": context.permissions | {WRITE}})
        self.server = server or SalesforceLikeServer(writes=True)
        self.store, self.permission = PendingActionStore(), policy(mode)
        client = HostedMCPClient(
            settings, base.connections, lambda: httpx.MockTransport(self.server.handle)
        )
        self.provider = HostedMCPProvider(
            settings,
            base.connections,
            client,
            permission=self.permission,
            confirmations=self.store,
        )
        self.prepared = await self.provider.prepare(self.context, record)
        self.actions = RecordActions(self.prepared.executor, SchemaCache(), self.permission)
        return self

    async def plan(self, question: str, focus: ConversationFocus | None = None):
        focus = focus or ConversationFocus()
        routed = SalesforceIntentRouter().route(question, focus)
        return await self.actions.plan(routed, self.context, self.record, uuid4(), focus)

    async def run(self, planned, focus: ConversationFocus | None = None, *, confirm: bool = True):
        action = self.store.create(self.context, self.record.connection_id, uuid4(), planned.plan)
        if confirm:
            self.store.confirm(self.context, planned.plan.action_id, "button")
        return action, await self.actions.execute(
            planned.plan, self.context, self.record, uuid4(), focus or ConversationFocus()
        )

    def row(self, obj: str, name: str) -> dict:
        return next(row for row in self.server.tables[obj] if row["Name"] == name)

    async def close(self) -> None:
        await self.provider.client.close()


async def test_create_is_planned_without_writing_then_created_and_read_back():
    org = await Org().start()
    planned = await org.plan("Create a test Account named AI Agent Demo Test.")
    plan = planned.plan
    assert plan is not None and plan.requires_confirmation
    assert plan.risk is ActionRisk.WRITE
    assert plan.changes == {"Name": "AI Agent Demo Test"}
    assert plan.preview.confirm_label == "Create" and not plan.preview.warnings
    assert org.server.writes == [], "planning never writes"

    _, outcome = await org.run(planned)
    assert outcome.status == "complete", outcome.lead
    assert [name for name, _ in org.server.writes] == ["createSobjectRecord"]
    created = org.row("Account", "AI Agent Demo Test")
    assert f"`{created['Id']}`" in outcome.body
    assert outcome.lead == "Account created successfully."
    # Verified by filtering on the new Id and the requested values.
    assert (
        f"WHERE Id = '{created['Id']}' AND Name = 'AI Agent Demo Test' LIMIT 1"
        in org.server.queries[-1]
    )
    assert outcome.focus.last_record_ids == (created["Id"],)
    await org.close()


async def test_create_maps_named_fields_and_warns_about_existing_duplicates():
    org = await Org().start()
    planned = await org.plan(
        "Create an Account named Acme with phone 555 0100 and industry Energy."
    )
    assert planned.plan.changes == {"Name": "Acme", "Phone": "555 0100", "Industry": "Energy"}
    assert "already exist (001000000000001AAA)" in planned.plan.preview.warnings[0]
    assert org.server.writes == []
    await org.close()


async def test_invalid_values_and_missing_required_fields_ask_before_writing():
    org = await Org().start()
    picklist = await org.plan("Create an Account named Test Co with industry Mining.")
    assert picklist.plan is None
    assert picklist.outcome.failure is FailureKind.VALIDATION_ERROR
    assert "'Mining' is not a Industry value" in picklist.outcome.lead
    required = await org.plan("Create an Opportunity named Big Deal.")
    assert required.plan is None
    assert "Stage (StageName)" in required.outcome.lead
    assert org.server.writes == []
    await org.close()


async def test_update_resolves_its_to_the_created_record_and_verifies_the_value():
    org = await Org().start()
    _, created = await org.run(await org.plan("Create an Account named AI Agent Demo Test."))
    planned = await org.plan("Update its phone number to 9999999999.", created.focus)
    record_id = org.row("Account", "AI Agent Demo Test")["Id"]
    assert planned.plan.target_id == record_id
    assert planned.plan.calls[0].arguments == {
        "sobject-name": "Account",
        "id": record_id,
        "body": {"Phone": "9999999999"},
    }

    _, outcome = await org.run(planned, created.focus)
    assert outcome.status == "complete", outcome.lead
    assert org.row("Account", "AI Agent Demo Test")["Phone"] == "9999999999"
    assert f"WHERE Id = '{record_id}' AND Phone = '9999999999'" in org.server.queries[-1]
    await org.close()


async def test_update_by_name_finds_the_single_matching_record():
    org = await Org().start()
    planned = await org.plan("Update Acme phone to 5550100.")
    assert planned.plan is not None, planned.outcome.lead
    assert (planned.plan.target_id, planned.plan.target_name) == ("001000000000001AAA", "Acme")
    await org.close()


def test_a_record_name_is_not_cut_short_by_the_field_phrase():
    assert _split_target("AI Agent Demo Test phone")[0] == ("AI Agent Demo Test", "phone")
    assert _split_target("Acme phone number")[0] == ("Acme", "phone number")
    assert _split_target("Acme billing city")[0] == ("Acme", "billing city")
    assert _split_target("Acme's annual revenue") == [("Acme", "annual revenue")]


async def test_a_multi_word_record_name_resolves_on_the_first_lookup():
    org = await Org().start()
    await org.run(await org.plan("Create an Account named AI Agent Demo Test."))
    searches = len(org.server.searches)
    planned = await org.plan("Update AI Agent Demo Test phone to 9999999999.")
    assert planned.plan.target_name == "AI Agent Demo Test"
    assert org.server.searches[searches:] == [
        "FIND {AI Agent Demo Test} IN NAME FIELDS RETURNING Account(Id, Name), "
        "Contact(Id, Name), Opportunity(Id, Name), Lead(Id, Name) LIMIT 20"
    ]
    await org.close()


async def test_delete_is_destructive_confirmed_and_verified_gone():
    org = await Org().start()
    planned = await org.plan("Delete Burlington Textiles.")
    plan = planned.plan
    assert plan.risk is ActionRisk.DESTRUCTIVE and plan.requires_confirmation
    assert "Recycle Bin" in plan.preview.impact
    assert org.server.writes == []

    _, outcome = await org.run(planned)
    assert outcome.status == "complete", outcome.lead
    assert all(row["Name"] != "Burlington Textiles" for row in org.server.tables["Account"])
    assert org.server.queries[-1].endswith("WHERE Id = '001000000000002AAA' LIMIT 1")
    assert outcome.lead == "Account deleted successfully."
    await org.close()


async def test_ambiguous_and_missing_targets_are_never_guessed():
    org = await Org().start()
    org.server.tables["Account"].append({"Id": "001000000000004AAA", "Name": "Acme"})
    ambiguous = await org.plan("Delete Acme.")
    assert ambiguous.plan is None
    assert ambiguous.outcome.failure is FailureKind.AMBIGUOUS_TARGET
    missing = await org.plan("Delete Nonexistent Corp.")
    assert missing.plan is None
    assert missing.outcome.failure is FailureKind.RECORD_NOT_FOUND
    assert org.server.writes == []
    await org.close()


async def test_an_unconfirmed_plan_is_refused_by_the_executor():
    org = await Org().start()
    planned = await org.plan("Delete Burlington Textiles.")
    _, outcome = await org.run(planned, confirm=False)
    assert outcome.failure is FailureKind.CONFIRMATION_REQUIRED
    assert org.server.writes == []
    assert any(row["Name"] == "Burlington Textiles" for row in org.server.tables["Account"])
    await org.close()


async def test_salesforce_rejections_are_mapped_to_specific_failures():
    org = await Org().start()
    for code, failure in [
        ("INSUFFICIENT_ACCESS_OR_READONLY", FailureKind.AUTHORIZATION_ERROR),
        ("FIELD_CUSTOM_VALIDATION_EXCEPTION", FailureKind.VALIDATION_ERROR),
        ("ENTITY_IS_DELETED", FailureKind.RECORD_NOT_FOUND),
    ]:
        org.server.write_error = f'[{{"errorCode":"{code}","message":"TEST ONLY {code}"}}]'
        _, outcome = await org.run(await org.plan("Update Acme phone to 5550100."))
        assert outcome.failure is failure, (code, outcome.lead)
        assert f"TEST ONLY {code}" in outcome.lead
        assert outcome.status != "complete"
    assert org.row("Account", "Acme").get("Phone") is None
    await org.close()


class IgnoringServer(SalesforceLikeServer):
    """Reports success for writes but changes nothing."""

    def _write(self, name, arguments):
        self.writes.append((name, arguments))
        return {"success": True}


async def test_a_success_response_that_salesforce_does_not_reflect_is_not_reported_done():
    org = await Org().start(server=IgnoringServer(writes=True))
    _, outcome = await org.run(await org.plan("Update Acme phone to 5550100."))
    assert outcome.failure is FailureKind.VERIFICATION_FAILED
    assert "not verified" in outcome.lead
    _, deleted = await org.run(await org.plan("Delete Edge Communications."))
    assert deleted.failure is FailureKind.VERIFICATION_FAILED
    assert "was not deleted" in deleted.lead
    await org.close()


async def test_read_only_mode_offers_no_write_tools_and_refuses_the_plan():
    org = await Org().start(AgentMode.READ_ONLY)
    registry = org.prepared.executor.registry
    assert not any(registry.has(name) for name in ("sf_create", "sf_update", "sf_delete"))
    planned = await org.plan("Create an Account named Blocked Co.")
    assert planned.plan is None
    assert planned.outcome.failure is FailureKind.AUTHORIZATION_ERROR
    assert "read_only mode" in planned.outcome.lead
    assert org.server.writes == []
    await org.close()


async def test_setup_objects_are_refused_on_the_record_path():
    org = await Org().start()
    planned = await org.plan("Delete the user jsmith.")
    assert planned.plan is None
    assert planned.outcome.failure is FailureKind.AUTHORIZATION_ERROR
    assert "administrative Setup action" in planned.outcome.lead
    assert org.server.writes == [] and org.server.calls == [], "nothing is even read"
    await org.close()


# --- the assistant: previews, typed replies and idempotent confirmation ------------


async def chat(mode: AgentMode = AgentMode.FULL_AGENT):
    org = await Org().start(mode)
    helper = Assistant(
        ScriptedModel("TEST ONLY"),
        org.settings,
        ConversationStore(),
        asyncio.Semaphore(1),
        SchemaCache(),
        actions=org.store,
        permission=org.permission,
    )

    async def ask(question: str, conversation_id=None):
        return await helper.answer(
            context=org.context,
            question=question,
            conversation_id=conversation_id,
            record=org.record,
            capabilities=org.provider,
            request_id=uuid4(),
            trace_id=uuid4(),
        )

    async def decide(action_id, decision: str):
        return await helper.resolve_action(
            context=org.context,
            action_id=action_id,
            decision=decision,
            record=org.record,
            capabilities=org.provider,
            request_id=uuid4(),
            trace_id=uuid4(),
        )

    return org, ask, decide


async def test_typed_confirm_creates_once_and_a_repeat_confirmation_is_idempotent():
    org, ask, decide = await chat()
    preview = await ask("Create a test Account named AI Agent Demo Test.")
    assert preview.status == "confirmation_required"
    pending = preview.pending_action
    assert pending.risk == "WRITE" and pending.confirm_label == "Create"
    assert org.server.writes == []

    done = await ask("Confirm.", preview.conversation_id)
    assert done.status == "complete", done.answer
    assert "Account created successfully." in done.answer
    again = await decide(pending.action_id, "confirm")
    assert again.answer == done.answer
    assert len(org.server.writes) == 1, "a second confirmation never writes again"

    follow = await ask("Update its phone number to 9999999999.", preview.conversation_id)
    assert follow.status == "confirmation_required"
    assert "AI Agent Demo Test" in follow.pending_action.target
    await org.close()


async def test_cancel_changes_nothing_and_closes_the_action():
    org, ask, decide = await chat()
    preview = await ask("Delete Burlington Textiles.")
    assert preview.pending_action.risk == "DESTRUCTIVE"
    cancelled = await ask("Cancel.", preview.conversation_id)
    assert cancelled.status == "cancelled"
    assert org.server.writes == []
    closed = await decide(preview.pending_action.action_id, "cancel")
    assert closed.status == "cancelled"
    await org.close()


async def test_read_only_assistant_explains_instead_of_previewing():
    org, ask, _ = await chat(AgentMode.READ_ONLY)
    answer = await ask("Delete Burlington Textiles.")
    assert answer.status != "confirmation_required" and answer.pending_action is None
    assert answer.failure == FailureKind.AUTHORIZATION_ERROR.value
    assert "read_only" in answer.answer
    assert org.server.writes == []
    await org.close()
