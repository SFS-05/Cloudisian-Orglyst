"""Org components by kind or name: flows, Apex, permission sets, reports...

TEST ONLY synthetic org data. Every answer lists what the fixed query returned and
cites it; nothing is written by the model. FlowDefinitionView here behaves as in
Salesforce: no OR, no partial-name match, no COUNT.
"""

import re

import httpx
import pytest

from app.agent.guardrails import ExecutionBudget
from app.agent.intent import ConversationFocus, Intent, SalesforceIntentRouter
from app.agent.workflows import SalesforceWorkflows, SchemaCache
from app.salesforce.capabilities import HostedMCPProvider
from app.salesforce.mcp_client import HostedMCPClient
from tests.mcp_support import setup_mcp
from tests.workflow_support import SalesforceLikeServer

route = SalesforceIntentRouter().route
REFUSED = '[{"errorCode":"MALFORMED_QUERY","message":"Disjunctions not supported"}]'


class OrgComponents(SalesforceLikeServer):
    def __init__(self) -> None:
        super().__init__()
        self.components = {
            "FlowDefinitionView": [
                {
                    "Label": "Add Case Comment",
                    "ApiName": "Add_Case_Comment",
                    "ProcessType": "AutoLaunchedFlow",
                    "IsActive": True,
                    "DurableId": "300000000000001AAA",
                    "LatestVersionId": "301000000000002AAA",
                    "ActiveVersionId": "301000000000001AAA",
                    "IsTemplate": False,
                    "LastModifiedDate": "2026-10-01T10:00:00.000+0000",
                },
                {
                    "Label": "Lead Assignment",
                    "ApiName": "Lead_Assignment",
                    "ProcessType": "Flow",
                    "IsActive": False,
                    "IsTemplate": False,
                    "LastModifiedDate": "2026-09-01T10:00:00.000+0000",
                },
            ],
            "ApexTrigger": [
                {"Name": "AccountTrigger", "TableEnumOrId": "Account", "Status": "Active"},
                {"Name": "CaseTrigger", "TableEnumOrId": "Case", "Status": "Active"},
            ],
        }

    def result_for(self, name: str, arguments: dict) -> dict:
        query = arguments.get("q", "")
        source = re.search(r"\bFROM\s+(\w+)", query)
        if name != "soqlQuery" or not source or source.group(1) not in self.components:
            return super().result_for(name, arguments)
        self.queries.append(query)
        flows = source.group(1) == "FlowDefinitionView"
        if " OR " in query or (flows and (" LIKE " in query or "COUNT(" in query)):
            return {"__error__": REFUSED}
        rows = list(self.components[source.group(1)])
        for field, value in re.findall(r"\b(\w+) = '((?:\\.|[^'\\])*)'", query):
            rows = [row for row in rows if str(row.get(field)) == value]
        for field, flag in re.findall(r"\b(\w+) = (true|false)\b", query):
            rows = [row for row in rows if row.get(field) is (flag == "true")]
        if "COUNT(Id)" in query:
            return {
                "totalSize": 1,
                "done": True,
                "records": [{"attributes": {"type": "AggregateResult"}, "total": len(rows)}],
            }
        kind = source.group(1)
        return {
            "totalSize": len(rows),
            "done": True,
            "records": [{"attributes": {"type": kind}, **row} for row in rows],
        }


async def org():
    settings, context, record, _, base = await setup_mcp()
    server = OrgComponents()
    client = HostedMCPClient(settings, base.connections, lambda: httpx.MockTransport(server.handle))
    provider = HostedMCPProvider(settings, base.connections, client)
    prepared = await provider.prepare(context, record)

    async def ask(question: str):
        routed = route(question)
        outcome = await SalesforceWorkflows(prepared.executor, SchemaCache()).run(
            routed,
            context,
            record,
            record.connection_id,
            ExecutionBudget(5, 6),
            ConversationFocus(),
        )
        return routed, outcome

    return server, ask


def cited(outcome) -> bool:
    return bool(outcome.claims) and all(
        ids and set(ids) <= set(outcome.evidence) for _, ids in outcome.claims
    )


@pytest.mark.parametrize(
    "question,kind,state,name",
    [
        ("Which flows are active in my org", "flow", "active", None),
        ("Show inactive flows", "flow", "inactive", None),
        ("Is there any flow name Add Case Comment", "flow", "all", "Add Case Comment"),
        ("Is there a flow named 'Add Case Comment'?", "flow", "all", "Add Case Comment"),
        ("Tell me about the flow Lead Assignment", "flow", "all", "Lead Assignment"),
        ("List all Apex triggers", "apex_trigger", "all", None),
        ("How many Apex classes do we have?", "apex_class", "all", None),
        ("Do we have a permission set called Sales Ops?", "permission_set", "all", "Sales Ops"),
        ("List the reports", "report", "all", None),
        ("Do we have a dashboard called Sales Overview?", "dashboard", "all", "Sales Overview"),
    ],
)
def test_component_questions_route_to_fixed_queries(question, kind, state, name):
    routed = route(question)
    assert routed.intent is Intent.SALESFORCE_INVENTORY
    assert routed.inventory is not None
    assert (routed.inventory.kind, routed.inventory.state, routed.inventory.name) == (
        kind,
        state,
        name,
    )


@pytest.mark.parametrize(
    "question",
    [
        "What is a flow?",
        "How do flows work?",
        "Which flows changed this week?",
        "What permission sets does John have?",
        "Which users have the Sales Ops permission set?",
    ],
)
def test_concepts_changes_and_access_are_not_component_lists(question):
    assert route(question).intent is not Intent.SALESFORCE_INVENTORY


async def test_active_flows_are_listed_from_salesforce_without_or():
    server, ask = await org()
    _, outcome = await ask("Which flows are active in my org")
    assert outcome.status == "complete" and cited(outcome)
    assert outcome.lead == "There is 1 active flow in this org."
    assert "Add Case Comment" in outcome.body and "Lead Assignment" not in outcome.body
    assert all(" OR " not in query for query in server.queries)


async def test_a_flow_is_found_by_its_label_or_its_api_name():
    server, ask = await org()
    _, outcome = await ask("Is there any flow name Add Case Comment")
    assert outcome.lead == "Yes, there is a flow named “Add Case Comment” in this org."
    assert "active" in outcome.body and cited(outcome)
    assert len(server.queries) == 1

    server, ask = await org()
    _, outcome = await ask("Is there a flow named Add_Case_Comment")
    assert outcome.lead.startswith("Yes") and cited(outcome)


async def test_a_missing_flow_is_reported_without_a_partial_search_error():
    server, ask = await org()
    _, outcome = await ask("Is there a flow named Close Old Cases")
    assert outcome.status == "complete" and cited(outcome)
    assert outcome.lead == "No flow named “Close Old Cases” was found in this org."
    assert any("only the exact name" in text for text in outcome.limitations)
    assert not any("Disjunctions" in text for text in outcome.limitations)


async def test_triggers_on_an_object_are_counted_and_listed():
    server, ask = await org()
    _, outcome = await ask("Which triggers are on Account?")
    assert outcome.lead == "There is 1 Apex trigger on Account in this org."
    assert "AccountTrigger" in outcome.body and "CaseTrigger" not in outcome.body
    assert any("TableEnumOrId = 'Account'" in query for query in server.queries)


FLOW_PAGE = "\n\n(Context: I am looking at the Flow 301000000000001AAA in Salesforce.)"


@pytest.mark.parametrize(
    "question,intent",
    [
        ("write a small quire for this flow" + FLOW_PAGE, Intent.SALESFORCE_INVENTORY),
        ("Write a query to get active flows", Intent.SALESFORCE_INVENTORY),
        ("Write a SOQL query for Accounts", Intent.SALESFORCE_RECORD_QUERY),
        ("Write a SOQL query to find duplicate emails", Intent.GENERAL),
        # The page the question was asked from never changes what the question is.
        ("How many Accounts are there?" + FLOW_PAGE, Intent.SALESFORCE_AGGREGATION),
        ("What is salesforce" + FLOW_PAGE, Intent.GENERAL),
    ],
)
def test_query_requests_are_never_setup_changes(question, intent):
    assert route(question).intent is intent


def test_this_record_on_a_record_page_means_that_object():
    account = "\n\n(Context: I am looking at the Account record 001000000000001AAA in Salesforce.)"
    routed = route("What fields does it have?" + account)
    assert (routed.intent, routed.object) == (Intent.SALESFORCE_SCHEMA, "Account")


async def test_a_query_for_this_flow_is_written_run_and_shown():
    server, ask = await org()
    routed, outcome = await ask("write a small quire for this flow" + FLOW_PAGE)
    assert routed.inventory.record_id == "301000000000001AAA"
    assert outcome.status == "complete" and cited(outcome)
    assert outcome.lead.startswith("Here's a SOQL query for this flow, “Add Case Comment”")
    # The query to keep names the flow by API name; it was checked against Salesforce.
    assert "`SELECT Label, ApiName, ProcessType, IsActive, DurableId, LastModifiedDate " in (
        outcome.body
    )
    assert "WHERE ApiName = 'Add_Case_Comment'" in outcome.body
    assert "FROM Flow WHERE DefinitionId = '300000000000001AAA'" in outcome.body
    # Latest version first, then active version: no OR.
    assert [q for q in server.queries if "VersionId" in q][-1].count("ActiveVersionId =") == 1
    assert all(" OR " not in query for query in server.queries)


async def test_this_flow_without_a_page_asks_which_one_with_an_example():
    server, ask = await org()
    _, outcome = await ask("write a small query for this flow")
    assert outcome.status == "clarification"
    assert "Include this page" in outcome.lead
    assert "WHERE ApiName = 'Your_Flow_Name'" in outcome.body
    assert server.queries == []


async def test_a_query_for_a_named_flow_shows_the_query_it_ran():
    server, ask = await org()
    _, outcome = await ask("Give me a SOQL query for the flow named Add Case Comment")
    assert outcome.lead.startswith("Here's a SOQL query for the flow “Add Case Comment”")
    assert "WHERE IsTemplate = false AND Label = 'Add Case Comment'" in outcome.body
    assert "**What it returns now**" in outcome.body and cited(outcome)
