"""What changed in the org, and who has access: fixed, read-only workflows.

TEST ONLY synthetic org data. Every query is one of a fixed set (WHERE + LIMIT 25,
or a COUNT), passes the same MCP policy as every other read, and every line of an
answer is a row Salesforce returned, cited to its evidence.
"""

import re

import httpx
import pytest

from app.agent.guardrails import ExecutionBudget
from app.agent.intent import ConversationFocus, Intent, SalesforceIntentRouter
from app.agent.workflows import CHANGE_QUERIES, NOT_VERIFIED, SalesforceWorkflows, SchemaCache
from app.salesforce.capabilities import HostedMCPProvider
from app.salesforce.mcp_client import HostedMCPClient
from app.salesforce.mcp_policy import validate_arguments
from tests.mcp_support import setup_mcp
from tests.workflow_support import SalesforceLikeServer, salesforce_tools

AUDIT = [
    {
        "CreatedDate": "2026-09-30T10:42:00.000+0000",
        "Section": "Flows",
        "Display": "Changed flow Opportunity_Auto_Update",
        "CreatedBy": {"Name": "Ada Admin"},
    },
    {
        "CreatedDate": "2026-09-30T09:31:00.000+0000",
        "Section": "Manage Users",
        "Display": "Permission set Sales_Operations: assigned to Jane",
        "CreatedBy": {"Name": "Ada Admin"},
    },
]
GRANTS = [
    {
        "Assignee": {"Name": "Jane Rep"},
        "PermissionSet": {"Label": "Admin Lite", "IsOwnedByProfile": False},
        "SystemModstamp": "2026-09-30T09:31:00.000+0000",
    },
]
FLOWS = [
    {
        "Label": "Opportunity Auto Update",
        "ProcessType": "AutoLaunchedFlow",
        "IsActive": True,
        "LastModifiedDate": "2026-09-30T10:42:00.000+0000",
        "LastModifiedBy": "Ada Admin",
    },
]
OBJECT_PERMISSIONS = [
    {"Parent": {"Label": "Sales Ops", "Name": "Sales_Ops", "IsOwnedByProfile": False}},
    {
        "Parent": {
            "Label": "X00e",
            "Name": "X00e",
            "IsOwnedByProfile": True,
            "Profile": {"Name": "Sales User"},
        }
    },
]
HOLDERS = [
    {
        "Assignee": {"Name": "Ada Admin"},
        "PermissionSet": {
            "Label": "X00e",
            "IsOwnedByProfile": True,
            "Profile": {"Name": "System Administrator"},
        },
    },
]


class OrgChangeServer(SalesforceLikeServer):
    """Adds the setup and permission objects these workflows read."""

    def __init__(self, denied: frozenset[str] = frozenset()) -> None:
        super().__init__()
        self.denied = denied

    def result_for(self, name: str, arguments: dict) -> dict:
        if name != "soqlQuery":
            return super().result_for(name, arguments)
        query = arguments["q"]
        source = re.search(r"\bFROM\s+(\w+)", query).group(1)
        rows = {
            "SetupAuditTrail": AUDIT,
            "FlowDefinitionView": FLOWS,
            "ObjectPermissions": OBJECT_PERMISSIONS,
        }.get(source)
        if source == "PermissionSetAssignment":
            if "COUNT(Id)" in query:
                self.queries.append(query)
                return {
                    "totalSize": 1,
                    "done": True,
                    "records": [{"attributes": {"type": "AggregateResult"}, "total": 3}],
                }
            rows = GRANTS if "SystemModstamp = LAST_N_DAYS:7" in query else HOLDERS
        if rows is None:
            return super().result_for(name, arguments)
        self.queries.append(query)
        if source in self.denied:
            return {
                "__error__": '[{"errorCode":"INVALID_TYPE",'
                '"message":"sObject type is not supported"}]'
            }
        return {
            "totalSize": len(rows),
            "done": True,
            "records": [{"attributes": {"type": source}, **row} for row in rows],
        }


async def org(denied: frozenset[str] = frozenset()):
    settings, context, record, _, base = await setup_mcp()
    server = OrgChangeServer(denied)
    client = HostedMCPClient(settings, base.connections, lambda: httpx.MockTransport(server.handle))
    provider = HostedMCPProvider(settings, base.connections, client)
    prepared = await provider.prepare(context, record)

    async def ask(question: str):
        routed = SalesforceIntentRouter().route(question, ConversationFocus())
        outcome = await SalesforceWorkflows(prepared.executor, SchemaCache()).run(
            routed,
            context,
            record,
            record.connection_id,
            ExecutionBudget(5, 6),
            ConversationFocus(),
        )
        return routed, outcome

    return server, ask, provider


def assert_cited(outcome):
    assert outcome.claims
    for _, ids in outcome.claims:
        assert ids and set(ids).issubset(outcome.evidence)


@pytest.mark.parametrize(
    ("question", "intent", "focus"),
    [
        ("What changed today?", Intent.SALESFORCE_CHANGES, "all"),
        ("Are there any security changes?", Intent.SALESFORCE_CHANGES, "security"),
        ("Any high-impact permission changes?", Intent.SALESFORCE_CHANGES, "security"),
        ("Show recent Flow changes.", Intent.SALESFORCE_CHANGES, "automation"),
        ("What metadata changed recently?", Intent.SALESFORCE_CHANGES, "metadata"),
        ("What needs attention?", Intent.SALESFORCE_CHANGES, "all"),
    ],
)
def test_org_change_questions_route_to_the_changes_workflow(question, intent, focus):
    routed = SalesforceIntentRouter().route(question)
    assert routed.intent is intent
    assert routed.filter == focus


def test_access_questions_route_with_the_right_and_object():
    router = SalesforceIntentRouter()
    who_can = router.route("Who can edit Account?")
    assert (who_can.intent, who_can.object, who_can.filter) == (
        Intent.SALESFORCE_ACCESS,
        "Account",
        "Edit",
    )
    assert router.route("Which users can see contacts").filter == "Read"
    who_has = router.route("Who has Modify All Data?")
    assert (who_has.intent, who_has.entity) == (Intent.SALESFORCE_ACCESS, "ModifyAllData")
    # Records changed today and real changes keep their own paths.
    assert router.route("Show accounts changed today").intent is Intent.SALESFORCE_RECORD_QUERY
    assert router.route("Create an Account named Acme").intent is Intent.SALESFORCE_CREATE_RECORD


def test_every_fixed_query_passes_the_mcp_read_policy():
    query_tool = next(tool for tool in salesforce_tools() if tool.name == "soqlQuery")
    for soql in CHANGE_QUERIES.values():
        validate_arguments(query_tool, {"q": soql})
        assert re.search(r"LIMIT 25$", soql)


async def test_what_changed_lists_setup_changes_grants_and_flows_with_evidence():
    server, ask, provider = await ask_org()
    _, outcome = await ask("What changed today?")
    assert outcome.status == "complete"
    assert "2 Setup changes in the last 7 days." in outcome.lead
    assert "1 high-impact permission assignment created or changed" in outcome.lead
    assert "Changed flow Opportunity_Auto_Update (Ada Admin)" in outcome.body
    assert "Jane Rep via Admin Lite" in outcome.body
    assert "Opportunity Auto Update by Ada Admin" in outcome.body
    assert outcome.summarize is False, "verified lists are not rewritten by the model"
    assert_cited(outcome)
    assert all(query in server.queries for query in CHANGE_QUERIES.values())
    await provider.client.close()


async def test_security_changes_keep_only_security_sections_and_skip_flows():
    server, ask, provider = await ask_org()
    _, outcome = await ask("Are there any security changes?")
    assert "1 Setup change in the last 7 days." in outcome.lead
    assert "Opportunity_Auto_Update" not in outcome.body
    assert CHANGE_QUERIES["flows"] not in server.queries
    await provider.client.close()


async def test_a_source_salesforce_refuses_is_a_limitation_not_an_empty_list():
    server, ask, provider = await ask_org(frozenset({"SetupAuditTrail"}))
    _, outcome = await ask("What changed today?")
    assert outcome.status == "complete"
    assert "Setup changes" not in outcome.body
    assert any("Setup Audit Trail was not readable" in item for item in outcome.limitations)
    assert "1 flow changed" in outcome.lead
    await provider.client.close()


async def test_nothing_readable_is_not_verified():
    _, ask, provider = await ask_org(
        frozenset({"SetupAuditTrail", "PermissionSetAssignment", "FlowDefinitionView"})
    )
    _, outcome = await ask("What changed today?")
    assert outcome.status == "unavailable"
    assert outcome.lead == NOT_VERIFIED
    await provider.client.close()


async def test_who_can_edit_lists_the_granting_profiles_and_sets():
    server, ask, provider = await ask_org()
    _, outcome = await ask("Who can edit Account?")
    assert outcome.lead == "2 profiles or permission sets grant Edit on Account."
    assert "- Sales Ops" in outcome.body
    assert "- Profile: Sales User" in outcome.body
    assert any("Permission Analysis" in item for item in outcome.limitations)
    assert any(
        "SobjectType = 'Account' AND PermissionsEdit = true" in query for query in server.queries
    )
    assert_cited(outcome)
    await provider.client.close()


async def test_who_has_a_system_permission_counts_and_lists_holders():
    server, ask, provider = await ask_org()
    _, outcome = await ask("Who has Modify All Data?")
    assert outcome.lead.startswith("3 active assignments grant Modify All Data")
    assert "- Ada Admin: via Profile: System Administrator" in outcome.body
    assert any("PermissionSet.PermissionsModifyAllData = true" in query for query in server.queries)
    assert_cited(outcome)
    await provider.client.close()


async def ask_org(denied: frozenset[str] = frozenset()):
    return await org(denied)
