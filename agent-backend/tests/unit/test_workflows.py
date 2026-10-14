"""Deterministic Salesforce workflows over the real executor, policy and adapter.

TEST ONLY synthetic org data. The point is the contract: every fact comes from
a tool result and cites its evidence; queries are bounded and read-only.
"""

import re

import httpx
import pytest

from app.agent.guardrails import ExecutionBudget
from app.agent.intent import ConversationFocus, SalesforceIntentRouter
from app.agent.workflows import (
    NOT_VERIFIED,
    SalesforceWorkflows,
    SchemaCache,
    soql_like,
    soql_string,
)
from app.salesforce.capabilities import HostedMCPProvider
from app.salesforce.mcp_client import HostedMCPClient
from app.salesforce.mcp_policy import validate_arguments
from tests.mcp_support import setup_mcp
from tests.workflow_support import (
    ACCOUNTS,
    CONTACTS,
    DESCRIBES,
    SalesforceLikeServer,
    salesforce_tools,
)


async def org():
    settings, context, record, _, base = await setup_mcp()
    server = SalesforceLikeServer()
    client = HostedMCPClient(settings, base.connections, lambda: httpx.MockTransport(server.handle))
    provider = HostedMCPProvider(settings, base.connections, client)
    prepared = await provider.prepare(context, record)
    schemas = SchemaCache()

    async def ask(question: str, focus: ConversationFocus | None = None):
        routed = SalesforceIntentRouter().route(question, focus)
        workflows = SalesforceWorkflows(prepared.executor, schemas)
        outcome = await workflows.run(
            routed,
            context,
            record,
            record.connection_id,
            ExecutionBudget(5, 6),
            focus or ConversationFocus(),
        )
        return routed, outcome

    return server, ask, provider


def assert_cited(outcome):
    assert outcome.claims, "a verified answer must state at least one claim"
    for _, ids in outcome.claims:
        assert ids and set(ids).issubset(outcome.evidence), "every claim cites real evidence"


async def test_account_fields_come_from_the_account_describe():
    server, ask, provider = await org()
    routed, outcome = await ask("What fields does the Account object have?")
    assert routed.object == "Account"
    assert outcome.status == "complete"
    for item in DESCRIBES["Account"]["fields"]:
        assert f"`{item['name']}`" in outcome.body
    assert f"{len(DESCRIBES['Account']['fields'])} fields" in outcome.lead
    assert server.calls[0]["arguments"] == {"objects": "Account"}
    assert_cited(outcome)
    await provider.client.close()


async def test_field_extraction_never_reports_object_names_as_fields():
    server, ask, provider = await org()
    server.index_only = True  # Salesforce returns the org's object index
    _, outcome = await ask("What fields does the Account object have?")
    assert outcome.status == "unavailable"
    assert outcome.lead == NOT_VERIFIED
    for name in ("Contact", "Lead", "Opportunity"):
        assert name not in outcome.body
    assert not outcome.claims
    await provider.client.close()


async def test_first_ten_accounts_is_a_bounded_default_query():
    server, ask, provider = await org()
    routed, outcome = await ask("Show me the first 10 Accounts.")
    assert routed.limit == 10 and routed.clarification is None
    query = server.queries[-1]
    assert re.fullmatch(
        r"SELECT Id, Name, Type, Industry FROM Account WHERE Name != null "
        r"ORDER BY Name ASC LIMIT 10",
        query,
    )
    validate_arguments(salesforce_tools()[1], {"q": query})
    for account in ACCOUNTS:
        assert f"**{account['Name']}**" in outcome.body
    # Nothing beyond the returned records is listed.
    assert outcome.body.count("**") == 2 * len(ACCOUNTS)
    assert_cited(outcome)
    await provider.client.close()


async def test_account_count_uses_an_aggregate_query():
    server, ask, provider = await org()
    _, outcome = await ask("How many Accounts are in my org?")
    assert server.queries[-1] == "SELECT COUNT(Id) total FROM Account WHERE Id != null"
    assert f"There are {len(ACCOUNTS)} Accounts" in outcome.lead
    assert outcome.digest["count"] == len(ACCOUNTS)
    assert_cited(outcome)
    await provider.client.close()


async def test_open_opportunities_apply_the_verified_filter():
    server, ask, provider = await org()
    _, outcome = await ask("What are our open Opportunities?")
    assert "WHERE IsClosed = false" in server.queries[-1]
    assert "Acme - 200 Widgets" in outcome.body
    assert "Edge Emergency Generator" not in outcome.body
    await provider.client.close()


async def test_object_summary_combines_schema_count_and_sample():
    server, ask, provider = await org()
    _, outcome = await ask("Tell me about the Account object.")
    assert outcome.status == "complete"
    assert outcome.digest["record_count"] == len(ACCOUNTS)
    assert outcome.digest["sample_records"] == sorted(a["Name"] for a in ACCOUNTS)
    assert "Contacts (Contact)" in outcome.body
    assert "`ParentId` → Account" in outcome.body
    assert_cited(outcome)
    await provider.client.close()


async def test_search_uses_escaped_sosl_and_sets_follow_up_focus():
    server, ask, provider = await org()
    _, outcome = await ask("Find Acme.")
    assert server.searches[-1].startswith("FIND {Acme} IN NAME FIELDS RETURNING Account(")
    assert "**Acme**" in outcome.body
    assert outcome.focus is not None and outcome.focus.last_entity == "Acme"
    assert outcome.focus.last_record_ids == ("001000000000001AAA",)
    await provider.client.close()


async def test_related_contacts_resolve_the_account_then_its_contacts():
    server, ask, provider = await org()
    _, outcome = await ask("Show me Contacts related to Acme.")
    assert any("FROM Account WHERE Name = 'Acme'" in q for q in server.queries)
    assert "WHERE AccountId IN ('001000000000001AAA')" in server.queries[-1]
    acme = [c["Name"] for c in CONTACTS if c["AccountId"] == "001000000000001AAA"]
    for name in acme:
        assert f"**{name}**" in outcome.body
    assert "Jack Rogers" not in outcome.body
    assert_cited(outcome)
    await provider.client.close()


async def test_follow_up_uses_the_previous_record():
    _, ask, provider = await org()
    _, found = await ask("Show me Acme.")
    routed, outcome = await ask("What Contacts does it have?", found.focus)
    assert routed.entity == "Acme" and routed.related_object == "Contact"
    assert "Rose Gonzalez" in outcome.body
    await provider.client.close()


async def test_missing_parent_record_is_reported_not_invented():
    _, ask, provider = await org()
    _, outcome = await ask("Show me Contacts related to Globex.")
    assert outcome.lead == 'Salesforce returned no Account matching "Globex".'
    assert "Rose Gonzalez" not in outcome.body
    await provider.client.close()


async def test_schema_is_cached_across_questions():
    server, ask, provider = await org()
    await ask("What fields does the Account object have?")
    await ask("Show me the first 10 Accounts.")
    assert sum(1 for call in server.calls if call["name"] == "getObjectSchema") == 1
    await provider.client.close()


@pytest.mark.parametrize(
    "value", ["Acme' OR Name != '", "x'); DELETE FROM Account; --", "50%_off\\"]
)
def test_user_text_stays_inside_query_literals(value):
    for literal in (soql_string(value), soql_like(value)):
        query = f"SELECT Id FROM Account WHERE Name = {literal} LIMIT 5"
        stripped = re.sub(r"'(?:\\.|[^'\\])*'", "''", query)
        assert stripped == "SELECT Id FROM Account WHERE Name = '' LIMIT 5"


async def test_injection_attempt_never_leaves_the_literal():
    server, ask, provider = await org()
    await ask("Show me Contacts related to Acme' OR Name != '.")
    assert server.queries, "the lookup must still run, safely"
    for query in server.queries:
        assert " OR Name != " not in re.sub(r"'(?:\\.|[^'\\])*'", "''", query)
    await provider.client.close()


async def test_destructive_remote_tool_is_never_registered():
    _, _, provider = await org()
    assert provider._prepared
    prepared = next(iter(provider._prepared.values()))[1]
    names = {tool.definition.mcp_tool_name for tool in prepared.executor.registry.list()}
    assert "deleteSobjectRecord" not in names
    assert prepared.blocked_count == 1
    await provider.client.close()


async def test_personal_data_field_names_are_counted_but_values_withheld():
    """Phone is schema metadata in a describe; a Phone value in a record is personal data."""
    _, ask, provider = await org()
    _, outcome = await ask("What fields does the Account object have?")
    assert "`Phone`" in outcome.body
    assert outcome.digest["field_count"] == len(DESCRIBES["Account"]["fields"])
    await provider.client.close()


def test_record_values_for_personal_data_fields_are_withheld():
    from app.salesforce.mcp_results import parse_query

    parsed = parse_query(
        {
            "records": [
                {
                    "attributes": {"type": "Contact"},
                    "Name": "Ada",
                    "Email": "a@x.io",
                    "Phone": "555",
                    "MobilePhone": "556",
                }
            ]
        }
    )
    assert parsed is not None
    assert set(parsed.records[0]) == {"Name", "__type"}
