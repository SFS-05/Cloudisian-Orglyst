"""The assistant as one unit: routing, workflows, evidence and the model's narrow role.

TEST ONLY: synthetic Salesforce-like MCP and a scripted model.
"""

import asyncio
from uuid import uuid4

import httpx

from app.agent.assistant import Assistant
from app.agent.conversation import ConversationStore
from app.agent.grounding import grounded
from app.agent.intent import Intent
from app.agent.workflows import SchemaCache, WorkflowOutcome
from app.llm.models import ChatMessage, LLMCapabilities, LLMResponse, ModelStatus
from app.salesforce.capabilities import HostedMCPProvider
from app.salesforce.mcp_client import HostedMCPClient
from tests.mcp_support import setup_mcp
from tests.workflow_support import SalesforceLikeServer


class ScriptedModel:
    """Records every prompt; replies with a fixed text (or sleeps)."""

    def __init__(self, reply: str = "", delay: float = 0.0) -> None:
        self.reply, self.delay = reply, delay
        self.prompts: list[tuple[ChatMessage, ...]] = []

    @property
    def capabilities(self) -> LLMCapabilities:
        return LLMCapabilities(provider="ollama", model="TEST ONLY")

    async def chat(self, messages, *, max_tokens=None) -> LLMResponse:
        self.prompts.append(messages)
        if self.delay:
            await asyncio.sleep(self.delay)
        return LLMResponse(text=self.reply)

    async def ready(self) -> bool:
        return True

    async def diagnostics(self) -> ModelStatus:
        return ModelStatus(
            reachable=True, available=True, model="TEST ONLY", tool_calling="advertised"
        )

    async def agent_chat(self, messages, tools, model, *, final=False) -> LLMResponse:
        return await self.chat(messages)


async def assistant(model: ScriptedModel, **settings_update):
    settings, context, record, _, base = await setup_mcp()
    settings = settings.model_copy(update=settings_update)
    server = SalesforceLikeServer()
    client = HostedMCPClient(settings, base.connections, lambda: httpx.MockTransport(server.handle))
    provider = HostedMCPProvider(settings, base.connections, client)
    helper = Assistant(model, settings, ConversationStore(), asyncio.Semaphore(1), SchemaCache())

    async def ask(question: str, conversation_id=None, connected: bool = True):
        return await helper.answer(
            context=context,
            question=question,
            conversation_id=conversation_id,
            record=record if connected else None,
            capabilities=provider if connected else None,
            request_id=uuid4(),
            trace_id=uuid4(),
        )

    return ask, server, provider


async def test_general_question_bypasses_salesforce_entirely():
    model = ScriptedModel("Kubernetes orchestrates containers.")
    ask, server, provider = await assistant(model)
    answer = await ask("What is Kubernetes?")
    assert answer.intent == Intent.GENERAL.value
    assert answer.answer == "Kubernetes orchestrates containers."
    assert not answer.salesforce_queried and not answer.tool_history
    assert server.methods == [], "no MCP handshake, discovery or call for a general question"
    await provider.client.close()


async def test_salesforce_answer_is_built_from_evidence_with_a_grounded_lead():
    model = ScriptedModel("Your Account object exposes 10 fields, including Name and Industry.")
    ask, server, provider = await assistant(model)
    answer = await ask("What fields does the Account object have?")
    assert answer.intent == Intent.SALESFORCE_SCHEMA.value
    assert answer.answer.startswith("Your Account object exposes 10 fields")
    assert "`AnnualRevenue`" in answer.answer
    assert answer.confirmed and answer.evidence
    assert answer.inferred and answer.inferred[0].grounding == "inferred"
    # The model saw compact facts, not the raw MCP payload.
    prompt = model.prompts[-1][-1].content
    assert "childRelationships" not in prompt and len(prompt) < 6500
    await provider.client.close()


async def test_invented_facts_in_the_models_lead_are_discarded():
    model = ScriptedModel("Account has 57 fields, including Loyalty_Score__c and PremiumTier.")
    ask, _, provider = await assistant(model)
    answer = await ask("What fields does the Account object have?")
    assert "57" not in answer.answer and "Loyalty_Score__c" not in answer.answer
    assert answer.answer.startswith("Account (Account) has 10 fields")
    assert any("replaced by the verified summary" in item for item in answer.limitations)
    assert not answer.inferred
    await provider.client.close()


async def test_a_slow_model_cannot_block_a_verified_salesforce_answer():
    model = ScriptedModel("late", delay=5)
    ask, _, provider = await assistant(model, llm_summary_timeout_seconds=0.05)
    answer = await ask("What fields does the Account object have?")
    assert answer.status == "complete"
    assert "`AnnualRevenue`" in answer.answer
    assert answer.answer.startswith("Account (Account) has 10 fields")
    assert any("Qwen timed out while summarizing" in item for item in answer.limitations)
    await provider.client.close()


async def test_record_lists_are_answered_without_a_model_round_trip():
    model = ScriptedModel("should not be used")
    ask, _, provider = await assistant(model)
    answer = await ask("Show me the first 10 Accounts.")
    assert "**Acme**" in answer.answer
    assert not model.prompts and not answer.llm_used
    await provider.client.close()


async def test_record_list_summaries_can_be_opted_into():
    model = ScriptedModel("Salesforce returned 3 Accounts, starting with Acme.")
    ask, _, provider = await assistant(model, llm_summarize_record_lists=True)
    answer = await ask("Show me the first 10 Accounts.")
    assert model.prompts and answer.llm_used
    assert answer.answer.startswith("Salesforce returned 3 Accounts, starting with Acme.")
    await provider.client.close()


async def test_follow_up_questions_use_conversation_context():
    ask, _, provider = await assistant(ScriptedModel("ok"))
    first = await ask("Tell me about the Account object.")
    second = await ask("How many fields does it have?", first.conversation_id)
    assert second.intent == Intent.SALESFORCE_SCHEMA.value
    assert "10 fields" in second.answer
    found = await ask("Show me Acme.", first.conversation_id)
    assert "**Acme**" in found.answer
    contacts = await ask("What Contacts does it have?", first.conversation_id)
    assert contacts.intent == Intent.SALESFORCE_RELATIONSHIP.value
    assert "Rose Gonzalez" in contacts.answer and "Jack Rogers" not in contacts.answer
    await provider.client.close()


async def test_how_many_after_a_related_list_counts_that_parents_children():
    ask, server, provider = await assistant(ScriptedModel("ok"))
    found = await ask("Find Acme.")
    await ask("Show its Contacts.", found.conversation_id)
    count = await ask("How many are there?", found.conversation_id)
    assert count.intent == Intent.SALESFORCE_AGGREGATION.value
    assert server.queries[-1] == (
        "SELECT COUNT(Id) total FROM Contact WHERE AccountId IN ('001000000000001AAA')"
    )
    assert "**2** Contacts for **Acme**" in count.answer
    await provider.client.close()


async def test_ambiguous_entity_is_classified_by_the_model_then_searched():
    model = ScriptedModel('{"label":"crm"}')
    ask, server, provider = await assistant(model)
    answer = await ask("Tell me about Acme.")
    assert answer.intent == Intent.SALESFORCE_SEARCH.value
    assert server.searches and "**Acme**" in answer.answer
    await provider.client.close()


async def test_salesforce_question_without_a_connection_says_so():
    ask, server, provider = await assistant(ScriptedModel("x"))
    answer = await ask("How many Accounts are in my org?", connected=False)
    assert answer.status == "unavailable" and answer.failure == "AUTH_FAILURE"
    assert "Connect Salesforce" in answer.answer
    assert server.methods == []
    await provider.client.close()


def outcome_with(**digest) -> WorkflowOutcome:
    outcome = WorkflowOutcome(intent=Intent.SALESFORCE_AGGREGATION, workflow="count")
    outcome.digest = digest
    outcome.lead = "There are 3 Accounts visible to this user in the connected org."
    outcome.claims = [(outcome.lead, (uuid4(),))]
    return outcome


def test_grounding_accepts_faithful_paraphrase():
    outcome = outcome_with(object="Account", count=3)
    assert grounded("Your org has 3 Accounts visible to you.", outcome, "How many Accounts?")


def test_grounding_rejects_new_numbers_names_and_api_identifiers():
    outcome = outcome_with(object="Account", count=3)
    question = "How many Accounts?"
    assert not grounded("Your org has 4 Accounts.", outcome, question)
    assert not grounded("There are 3 Accounts, mostly owned by Globex.", outcome, question)
    assert not grounded("There are 3 Accounts with Tier__c set.", outcome, question)
    assert not grounded("There are 3 Accounts; see AnnualRevenue.", outcome, question)
    assert not grounded("SELECT COUNT() FROM Account", outcome, question)
    assert not grounded("<think>3</think> There are 3 Accounts.", outcome, question)
