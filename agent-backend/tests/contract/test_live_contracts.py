"""The reviewed tool contracts must match Salesforce's real Hosted MCP definitions.

The fixture is the live `tools/list` input schemas captured from a real org
(sobject-all, 2026-09-24): tool names and argument schemas only, no org data.
Before this test existed, the reviewed names (`query`, `search`, `object-name`)
had drifted from the real ones (`q`, `q`, `objects`); every mock agreed with the
wrong names, so the suite passed while every real query arrived empty.
"""

import json
from pathlib import Path

import pytest
from mcp.types import Tool

from app.salesforce.mcp_policy import (
    REVIEWED_INPUT_SCHEMAS,
    allowed,
    execution_schema,
    reviewed_contract_matches,
)

FIXTURE = json.loads(
    (Path(__file__).parents[1] / "fixtures" / "salesforce_mcp_contracts.json").read_text(
        encoding="utf-8"
    )
)
LIVE = {name: Tool(name=name, inputSchema=schema) for name, schema in FIXTURE["tools"].items()}
READS = {
    "getObjectSchema",
    "soqlQuery",
    "find",
    "getRelatedRecords",
    "getUserInfo",
    "listRecentSobjectRecords",
}


@pytest.mark.parametrize("name", sorted(REVIEWED_INPUT_SCHEMAS))
def test_every_reviewed_contract_matches_the_live_definition(name):
    assert name in LIVE, f"{name} is no longer offered by Salesforce"
    assert reviewed_contract_matches(LIVE[name])
    # Every argument we send is one Salesforce actually accepts.
    live_properties = LIVE[name].inputSchema.get("properties", {})
    assert set(execution_schema(LIVE[name]).get("properties", {})).issubset(live_properties)


def test_the_live_server_exposes_exactly_the_reviewed_reads():
    permitted = {name for name, tool in LIVE.items() if allowed(tool, "sobject-all")}
    assert permitted == READS


@pytest.mark.parametrize("name", sorted(set(FIXTURE["tools"]) - READS))
def test_every_live_write_tool_is_blocked(name):
    assert name.startswith(("create", "update", "delete"))
    assert allowed(LIVE[name], "sobject-all") is None


@pytest.mark.parametrize(
    "tool,argument",
    [("soqlQuery", "q"), ("find", "q"), ("getObjectSchema", "objects")],
)
def test_the_arguments_that_drifted_use_the_live_names(tool, argument):
    assert set(execution_schema(LIVE[tool])["properties"]) == {argument}


def test_a_renamed_live_argument_is_blocked_not_sent_empty():
    drifted = Tool(
        name="soqlQuery",
        inputSchema={
            "type": "object",
            "properties": {"soql": {"type": "string"}},
            "required": ["soql"],
        },
    )
    assert allowed(drifted, "sobject-all") is None
