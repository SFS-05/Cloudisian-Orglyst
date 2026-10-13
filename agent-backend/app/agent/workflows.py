"""Deterministic Salesforce workflows over the authorized read-only tools.

The router decides *what* to read; this module decides *how*, without the
model: it validates the object against its real schema, builds bounded SOQL or
SOSL from known patterns, executes through the ToolExecutor (so authorization,
ownership, read-only policy, argument validation and evidence validation all
still apply), and parses results deterministically.

Every fact in a workflow answer is derived by code from a successful tool
result and cites that result's evidence. The model may add a short lead
sentence afterwards; grounding.py checks that sentence against the same facts.
"""

import asyncio
import re
from collections.abc import Iterable
from dataclasses import dataclass, field
from time import monotonic, perf_counter
from typing import Literal
from uuid import UUID

from pydantic import JsonValue

from app.agent.answers import ToolTrace
from app.agent.guardrails import ExecutionBudget
from app.agent.intent import DEFAULT_LIMIT, MAX_LIMIT, ConversationFocus, Intent, RoutedIntent
from app.agent.inventory import KINDS as INVENTORY_KINDS
from app.agent.inventory import InventoryKind, InventoryRequest, api_name_guess, like_literal
from app.agent.inventory import line as inventory_line
from app.agent.inventory import select as inventory_select
from app.agent.inventory import soql_literal as inventory_literal
from app.agent.inventory import where as inventory_where
from app.agent.tool_executor import ToolExecutor
from app.common.errors import FailureKind, ResourceLimitError, ToolValidationError
from app.intelligence.evidence import Evidence
from app.salesforce.connection_models import ConnectionRecord
from app.salesforce.mcp_results import FieldInfo, ObjectSchema, QueryResult, Scalar
from app.security.secrets import redact_text
from app.security.tenant import TenantContext
from app.tools.base import ToolResult

SCHEMA_TOOL, QUERY_TOOL, SEARCH_TOOL = "sf_schema", "sf_query", "sf_search"
NOT_VERIFIED = "I couldn't verify that from the connected Salesforce org."

Status = Literal["complete", "partial", "clarification", "unavailable"]

# Columns people expect to see, per object; only those present in the live
# schema are selected. "Account.Name" is a lookup traversal validated below.
DISPLAY_FIELDS: dict[str, tuple[str, ...]] = {
    # Email/phone values are withheld as personal data, so they are not requested.
    "Account": ("Name", "Type", "Industry", "BillingCity", "BillingCountry"),
    "Contact": ("Name", "Title", "Department", "Account.Name"),
    "Lead": ("Name", "Company", "Status"),
    "Opportunity": ("Name", "StageName", "Amount", "CloseDate", "Account.Name"),
    "Case": ("CaseNumber", "Subject", "Status", "Priority", "Account.Name"),
    "Campaign": ("Name", "Type", "Status", "StartDate"),
    "Contract": ("ContractNumber", "Status", "StartDate", "Account.Name"),
    "Task": ("Subject", "Status", "Priority", "ActivityDate"),
    "Event": ("Subject", "StartDateTime", "Location"),
    "User": ("Name", "Username", "Title", "IsActive"),
}
TITLE_FIELDS = ("Name", "CaseNumber", "Subject", "ContractNumber", "Title")
KEY_FIELD_HINTS = (
    "Name",
    "Type",
    "Industry",
    "OwnerId",
    "AccountId",
    "StageName",
    "Amount",
    "CloseDate",
    "Status",
    "Email",
    "Phone",
    "Website",
    "AnnualRevenue",
    "NumberOfEmployees",
    "BillingCity",
    "BillingCountry",
    "Title",
    "Company",
    "Subject",
    "Priority",
    "CreatedDate",
)
FILTERS: dict[str, dict[str, str]] = {
    "open": {
        "Opportunity": "IsClosed = false",
        "Case": "IsClosed = false",
        "Task": "IsClosed = false",
        "Lead": "IsConverted = false",
    },
    "closed": {
        "Opportunity": "IsClosed = true",
        "Case": "IsClosed = true",
        "Task": "IsClosed = true",
        "Lead": "IsConverted = true",
    },
    "won": {"Opportunity": "IsWon = true"},
    "lost": {"Opportunity": "IsClosed = true AND IsWon = false"},
    "escalated": {"Case": "IsEscalated = true"},
    "created_today": {"*": "CreatedDate = TODAY"},
    "created_this_week": {"*": "CreatedDate = THIS_WEEK"},
    "created_this_month": {"*": "CreatedDate = THIS_MONTH"},
    "created_last_month": {"*": "CreatedDate = LAST_MONTH"},
    "created_this_year": {"*": "CreatedDate = THIS_YEAR"},
}
FILTER_WORDS = {
    "open": "open",
    "closed": "closed",
    "won": "won",
    "lost": "lost",
    "escalated": "escalated",
    "created_today": "created today",
    "created_this_week": "created this week",
    "created_this_month": "created this month",
    "created_last_month": "created last month",
    "created_this_year": "created this year",
}
SEARCH_OBJECTS: dict[str, tuple[str, ...]] = {
    "Account": ("Id", "Name", "Type", "Industry"),
    "Contact": ("Id", "Name", "Title", "AccountId"),
    "Opportunity": ("Id", "Name", "StageName", "AccountId"),
    "Lead": ("Id", "Name", "Company", "Status"),
}
ACCOUNT_DETAIL_FIELDS = (
    "Name",
    "Type",
    "Industry",
    "Phone",
    "Website",
    "BillingCity",
    "BillingCountry",
    "AnnualRevenue",
    "NumberOfEmployees",
    "CreatedDate",
)


# --- query text safety -------------------------------------------------------


def soql_string(value: str) -> str:
    return "'" + value.replace("\\", "\\\\").replace("'", "\\'") + "'"


def soql_like(value: str) -> str:
    escaped = value.replace("\\", "\\\\").replace("'", "\\'").replace("%", "\\%")
    return "'%" + escaped.replace("_", "\\_") + "%'"


_SOSL_RESERVED = set("\\?&|!{}[]()^~*:\"'+-")


def sosl_term(value: str) -> str:
    return "".join("\\" + char if char in _SOSL_RESERVED else char for char in value)


def valid_id(value: object) -> bool:
    return isinstance(value, str) and bool(
        re.fullmatch(r"[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?", value)
    )


# --- schema cache ------------------------------------------------------------


@dataclass
class CachedSchema:
    schema: ObjectSchema
    evidence: Evidence
    fetched: float


class SchemaCache:
    """Per-connection describe cache so repeat questions skip getObjectSchema."""

    def __init__(self, ttl_seconds: float = 600, max_entries: int = 256) -> None:
        self.ttl_seconds, self.max_entries = ttl_seconds, max_entries
        self._entries: dict[tuple[UUID, str], CachedSchema] = {}
        # The org's custom objects by the words people use ("project" -> Project__c).
        self._vocabulary: dict[UUID, tuple[dict[str, str], float]] = {}
        # What metadata this connection may create (Salesforce's Tooling describe).
        self._capabilities: dict[UUID, tuple[dict[str, JsonValue], float]] = {}

    def get(self, connection_id: UUID, api_name: str) -> CachedSchema | None:
        entry = self._entries.get((connection_id, api_name.lower()))
        if entry is None or monotonic() - entry.fetched > self.ttl_seconds:
            return None
        return entry

    def put(self, connection_id: UUID, schema: ObjectSchema, evidence: Evidence) -> None:
        if len(self._entries) >= self.max_entries:
            oldest = min(self._entries, key=lambda key: self._entries[key].fetched)
            self._entries.pop(oldest, None)
        self._entries[(connection_id, schema.api_name.lower())] = CachedSchema(
            schema, evidence, monotonic()
        )

    def forget(self, connection_id: UUID) -> None:
        for key in [key for key in self._entries if key[0] == connection_id]:
            self._entries.pop(key, None)
        self._vocabulary.pop(connection_id, None)

    def invalidate(self, connection_id: UUID, api_name: str) -> None:
        """Metadata changed: the next read of this object goes to Salesforce."""
        self._entries.pop((connection_id, api_name.lower()), None)

    def vocabulary(self, connection_id: UUID) -> dict[str, str] | None:
        entry = self._vocabulary.get(connection_id)
        if entry is None or monotonic() - entry[1] > self.ttl_seconds:
            return None
        return entry[0]

    def set_vocabulary(self, connection_id: UUID, words: dict[str, str]) -> None:
        self._vocabulary[connection_id] = (words, monotonic())

    def forget_vocabulary(self, connection_id: UUID) -> None:
        self._vocabulary.pop(connection_id, None)

    def metadata_capabilities(self, connection_id: UUID) -> dict[str, JsonValue] | None:
        entry = self._capabilities.get(connection_id)
        if entry is None or monotonic() - entry[1] > self.ttl_seconds:
            return None
        return entry[0]

    def set_metadata_capabilities(self, connection_id: UUID, found: dict[str, JsonValue]) -> None:
        self._capabilities[connection_id] = (found, monotonic())


# --- outcome -----------------------------------------------------------------


@dataclass
class WorkflowOutcome:
    intent: Intent
    workflow: str
    status: Status = "complete"
    lead: str = ""
    body: str = ""
    digest: dict[str, JsonValue] = field(default_factory=dict)
    claims: list[tuple[str, tuple[UUID, ...]]] = field(default_factory=list)
    evidence: dict[UUID, Evidence] = field(default_factory=dict)
    traces: list[ToolTrace] = field(default_factory=list)
    limitations: list[str] = field(default_factory=list)
    failure: FailureKind | None = None
    focus: ConversationFocus | None = None
    tool_ms: float = 0.0
    mcp_ms: float = 0.0
    summarize: bool = True
    # Whether a model-written lead adds meaning (schema/summary) or only
    # rephrases a verified list (records, plain search, related records).
    narrative: bool = True

    @property
    def verified(self) -> bool:
        return bool(self.evidence) and self.status in {"complete", "partial"}

    def unverified(self, reason: str) -> "WorkflowOutcome":
        self.status = "unavailable"
        self.lead = NOT_VERIFIED
        self.body = ""
        self.summarize = False
        if reason not in self.limitations:
            self.limitations.append(reason)
        return self


@dataclass
class _Run:
    context: TenantContext
    connection: ConnectionRecord
    request_id: UUID
    budget: ExecutionBudget
    outcome: WorkflowOutcome


class SalesforceWorkflows:
    def __init__(self, executor: ToolExecutor, schemas: SchemaCache) -> None:
        self.executor, self.schemas = executor, schemas

    # --- entry point ---------------------------------------------------------

    async def run(
        self,
        routed: RoutedIntent,
        context: TenantContext,
        connection: ConnectionRecord,
        request_id: UUID,
        budget: ExecutionBudget,
        focus: ConversationFocus,
    ) -> WorkflowOutcome:
        outcome = WorkflowOutcome(intent=routed.intent, workflow=routed.intent.value.lower())
        run = _Run(context, connection, request_id, budget, outcome)
        if routed.clarification:
            outcome.workflow = "clarification"
            outcome.status = "clarification"
            outcome.lead = routed.clarification
            outcome.summarize = False
            return outcome
        try:
            if routed.intent is Intent.SALESFORCE_SCHEMA and routed.object:
                await self._schema_answer(run, routed.object)
            elif routed.intent is Intent.SALESFORCE_OBJECT_SUMMARY and routed.object:
                await self._object_summary(run, routed.object)
            elif routed.intent is Intent.SALESFORCE_RECORD_QUERY and routed.object:
                await self._records(run, routed)
            elif routed.intent is Intent.SALESFORCE_AGGREGATION and routed.object:
                if routed.related_object and routed.entity:
                    await self._related(run, routed, count_only=True)
                else:
                    await self._count(run, routed.object, routed.filter)
            elif routed.intent is Intent.SALESFORCE_SEARCH and routed.entity:
                await self._search(run, routed.entity, routed.object)
            elif routed.intent is Intent.SALESFORCE_CHANGES:
                await self._changes(run, routed.filter or "all")
            elif routed.intent is Intent.SALESFORCE_INVENTORY and routed.inventory:
                await self._inventory(run, routed.inventory)
            elif routed.intent is Intent.SALESFORCE_ACCESS and (routed.entity or routed.object):
                await self._access(run, routed)
            elif routed.intent is Intent.SALESFORCE_RELATIONSHIP and routed.related_object:
                if routed.entity:
                    await self._related(run, routed, count_only=False)
                else:
                    await self._schema_relationship(run, routed.object or "", routed.related_object)
            else:
                outcome.unverified("The question did not name a Salesforce object to read.")
        except ResourceLimitError:
            outcome.limitations.append("The workflow reached its tool-call budget.")
            if not outcome.evidence:
                outcome.unverified("No Salesforce read completed within the budget.")
        outcome.focus = self._next_focus(focus, routed, outcome)
        return outcome

    # --- tool execution --------------------------------------------------------

    def _parameter(self, tool: str) -> str | None:
        if not self.executor.registry.has(tool):
            return None
        schema = self.executor.registry.get(tool).definition.input_json_schema or {}
        properties = schema.get("properties")
        if isinstance(properties, dict) and len(properties) == 1:
            return next(iter(properties))
        return None

    async def _call(self, run: _Run, tool: str, value: str, label: str) -> ToolResult | None:
        parameter = self._parameter(tool)
        if parameter is None:
            run.outcome.limitations.append(
                f"The read-only capability for {label} is not available from Salesforce MCP."
            )
            run.outcome.failure = run.outcome.failure or FailureKind.TOOL_NOT_FOUND
            return None
        return await self._call_with(run, tool, {parameter: value}, label, shown=value)

    async def _call_with(
        self,
        run: _Run,
        tool: str,
        call_arguments: dict[str, JsonValue],
        label: str,
        *,
        shown: str | None = None,
    ) -> ToolResult | None:
        """One read through the executor, traced; failures become limitations."""
        outcome = run.outcome
        if not self.executor.registry.has(tool):
            outcome.limitations.append(
                f"The capability for {label} is not available from Salesforce MCP."
            )
            outcome.failure = outcome.failure or FailureKind.TOOL_NOT_FOUND
            return None
        started = perf_counter()
        try:
            result = await self.executor.execute(
                run.context,
                tool,
                call_arguments,
                run.budget,
                connection_id=run.connection.connection_id,
                request_id=run.request_id,
            )
        except ToolValidationError:
            outcome.traces.append(
                ToolTrace(tool=tool, status="rejected", arguments={"read": label})
            )
            outcome.limitations.append(
                f"The {label} read was rejected by the read-only query policy."
            )
            outcome.failure = outcome.failure or FailureKind.SALESFORCE_QUERY_FAILURE
            return None
        elapsed = (perf_counter() - started) * 1000
        definition = self.executor.registry.get(tool).definition
        outcome.tool_ms += elapsed
        if definition.mcp_server:
            outcome.mcp_ms += elapsed
        arguments = {"read": label}
        if tool in {QUERY_TOOL, SEARCH_TOOL} and shown is not None:
            arguments["query"] = redact_text(shown)[:400]
        outcome.traces.append(
            ToolTrace(
                tool=tool,
                mcp_server=definition.mcp_server,
                mcp_tool=definition.mcp_tool_name,
                duration_ms=result.metadata.duration_ms,
                arguments=arguments,
                status=result.status.value,
                evidence_ids=tuple(item.evidence_id for item in result.evidence),
            )
        )
        for item in result.evidence:
            outcome.evidence[item.evidence_id] = item
        if not result.succeeded:
            failure = result.metadata.failure
            outcome.failure = outcome.failure or (
                FailureKind(failure) if failure else FailureKind.TOOL_FAILURE
            )
            outcome.limitations.extend(
                redact_text(text)
                for text in result.warnings
                if not text.startswith("Execution ended with status")
            )
            return None
        return result

    @staticmethod
    def _parsed(result: ToolResult) -> dict[str, JsonValue]:
        parsed = result.data.get("parsed")
        return parsed if isinstance(parsed, dict) else {}

    @staticmethod
    def _cite(result: ToolResult | Evidence | None) -> tuple[UUID, ...]:
        if result is None:
            return ()
        if isinstance(result, Evidence):
            return (result.evidence_id,)
        return tuple(item.evidence_id for item in result.evidence)

    async def _describe(self, run: _Run, api_name: str) -> tuple[ObjectSchema, Evidence] | None:
        cached = self.schemas.get(run.connection.connection_id, api_name)
        if cached is not None:
            run.outcome.evidence[cached.evidence.evidence_id] = cached.evidence
            run.outcome.traces.append(
                ToolTrace(
                    tool=SCHEMA_TOOL,
                    status="cached",
                    arguments={"read": f"{api_name} schema"},
                    evidence_ids=(cached.evidence.evidence_id,),
                )
            )
            return cached.schema, cached.evidence
        result = await self._call(run, SCHEMA_TOOL, api_name, f"{api_name} schema")
        if result is None:
            return None
        parsed = self._parsed(result)
        raw = parsed.get("schema") if parsed.get("kind") == "schema" else None
        if not isinstance(raw, dict) or not result.evidence:
            run.outcome.limitations.append(
                f"Salesforce did not return a field-level schema for {api_name}; "
                "the object may not exist or may not be accessible to this user."
            )
            run.outcome.failure = run.outcome.failure or FailureKind.TOOL_FAILURE
            return None
        schema = ObjectSchema.model_validate(raw)
        if not schema.fields:
            run.outcome.limitations.append(
                f"Salesforce returned no accessible fields for {api_name}."
            )
            return None
        evidence = result.evidence[0]
        self.schemas.put(run.connection.connection_id, schema, evidence)
        return schema, evidence

    async def _query(
        self, run: _Run, soql: str, label: str
    ) -> tuple[QueryResult, ToolResult] | None:
        result = await self._call(run, QUERY_TOOL, soql, label)
        if result is None:
            return None
        parsed = self._parsed(result)
        raw = parsed.get("result") if parsed.get("kind") == "query" else None
        if not isinstance(raw, dict):
            run.outcome.limitations.append(
                f"Salesforce returned the {label} in a shape that could not be verified."
            )
            return None
        return QueryResult.model_validate(raw), result

    # --- schema ---------------------------------------------------------------

    async def _schema_answer(self, run: _Run, api_name: str) -> None:
        outcome = run.outcome
        described = await self._describe(run, api_name)
        if described is None:
            outcome.unverified(f"The {api_name} schema could not be read from Salesforce.")
            return
        schema, evidence = described
        custom = sum(1 for item in schema.fields if item.custom)
        label = schema.label or schema.api_name
        count_claim = (
            f"{label} ({schema.api_name}) has {len(schema.fields)} fields visible to this user"
            + (f", {custom} of them custom." if custom else ".")
        )
        outcome.claims.append((count_claim, (evidence.evidence_id,)))
        outcome.lead = count_claim
        outcome.body = "\n".join(
            [
                f"**{label}** — {len(schema.fields)} fields"
                + (f" ({custom} custom)" if custom else "")
                + ":",
                "",
                *(_field_line(item) for item in schema.fields),
            ]
        )
        outcome.digest = {
            "object": schema.api_name,
            "label": label,
            "field_count": len(schema.fields),
            "custom_field_count": custom,
            "key_fields": [_field_digest(item) for item in _key_fields(schema)],
        }
        outcome.limitations.append(
            "Field visibility reflects the connected user's permissions (field-level security)."
        )

    async def _object_summary(self, run: _Run, api_name: str) -> None:
        outcome = run.outcome
        described = await self._describe(run, api_name)
        if described is None:
            outcome.unverified(f"The {api_name} schema could not be read from Salesforce.")
            return
        schema, evidence = described
        label = schema.label or schema.api_name
        title = _title_field(schema)
        count_task = self._query(
            run,
            f"SELECT COUNT(Id) total FROM {schema.api_name} WHERE Id != null",
            f"{api_name} record count",
        )
        sample_task = (
            self._query(
                run,
                f"SELECT Id, {title} FROM {schema.api_name} WHERE {title} != null "
                f"ORDER BY {title} ASC LIMIT 5",
                f"{api_name} sample",
            )
            if title
            else None
        )
        counted, sampled = await asyncio.gather(count_task, sample_task if sample_task else _none())
        custom = sum(1 for item in schema.fields if item.custom)
        lookups = [item for item in schema.fields if item.reference_to][:12]
        children = list(schema.child_relationships)
        facts = [
            f"{label} ({schema.api_name}) has {len(schema.fields)} fields visible to this user"
            + (f", {custom} of them custom." if custom else ".")
        ]
        outcome.claims.append((facts[0], (evidence.evidence_id,)))
        lines = [f"**{label}** (`{schema.api_name}`)", ""]
        lines.append(
            f"- **Fields:** {len(schema.fields)} visible" + (f", {custom} custom" if custom else "")
        )
        key = _key_fields(schema)
        if key:
            lines.append("- **Key fields:** " + ", ".join(f"`{item.api_name}`" for item in key))
        if lookups:
            lines.append(
                "- **Looks up to:** "
                + ", ".join(
                    f"`{item.api_name}` → {', '.join(item.reference_to[:3])}" for item in lookups
                )
            )
        if children:
            names = [
                f"{item.relationship_name or item.child_object} ({item.child_object})"
                for item in children
                if item.relationship_name
            ][:12]
            if names:
                more = len([c for c in children if c.relationship_name]) - len(names)
                lines.append(
                    "- **Related lists:** "
                    + ", ".join(names)
                    + (f", and {more} more" if more > 0 else "")
                )
        record_count: int | None = None
        if counted is not None:
            rows, result = counted
            record_count = _aggregate(rows)
            if record_count is not None:
                claim = f"The org has {record_count} {label} records visible to this user."
                facts.append(claim)
                outcome.claims.append((claim, self._cite(result)))
                lines.append(f"- **Records visible to you:** {record_count}")
        sample_names: list[str] = []
        if sampled is not None and title:
            rows, result = sampled
            sample_names = [str(row.get(title)) for row in rows.records if row.get(title)]
            if sample_names:
                claim = f"Sample {label} records: " + ", ".join(sample_names) + "."
                outcome.claims.append((claim, self._cite(result)))
                lines.append(
                    "- **Sample records:** " + ", ".join(f"**{name}**" for name in sample_names)
                )
        outcome.lead = " ".join(facts)
        outcome.body = "\n".join(lines)
        outcome.digest = {
            "object": schema.api_name,
            "label": label,
            "field_count": len(schema.fields),
            "custom_field_count": custom,
            "key_fields": _strings(item.label or item.api_name for item in key),
            "looks_up_to": _strings(
                sorted({ref for item in lookups for ref in item.reference_to})[:10]
            ),
            "related_lists": _strings(
                [c.relationship_name for c in children if c.relationship_name][:10]
            ),
            "record_count": record_count,
            "sample_records": _strings(sample_names),
        }
        if counted is None or (sample_task is not None and sampled is None):
            outcome.status = "partial"
        outcome.limitations.append(
            "Counts and fields reflect what the connected user can see, not the whole org."
        )

    async def _schema_relationship(self, run: _Run, parent: str, child: str) -> None:
        outcome = run.outcome
        child_described = await self._describe(run, child)
        parent_described = await self._describe(run, parent) if parent else None
        if child_described is None and parent_described is None:
            outcome.unverified(f"Neither the {parent} nor the {child} schema could be read.")
            return
        facts: list[str] = []
        lines: list[str] = []
        if child_described is not None:
            schema, evidence = child_described
            lookups = [item for item in schema.fields if parent in item.reference_to]
            for item in lookups:
                fact = f"{schema.api_name}.{item.api_name} is a lookup to {parent}" + (
                    f" (relationship name {item.relationship_name})."
                    if item.relationship_name
                    else "."
                )
                facts.append(fact)
                outcome.claims.append((fact, (evidence.evidence_id,)))
                lines.append(
                    f"- `{schema.api_name}.{item.api_name}` → **{parent}**"
                    + (
                        f" (relationship `{item.relationship_name}`)"
                        if item.relationship_name
                        else ""
                    )
                )
        if parent_described is not None:
            schema, evidence = parent_described
            for relation in schema.child_relationships:
                if relation.child_object == child and relation.relationship_name:
                    fact = (
                        f"{parent} has a related list {relation.relationship_name} "
                        f"of {child} records"
                        + (f" through {child}.{relation.field}." if relation.field else ".")
                    )
                    facts.append(fact)
                    outcome.claims.append((fact, (evidence.evidence_id,)))
                    lines.append(
                        f"- **{parent}** → related list `{relation.relationship_name}` ({child})"
                    )
        if not facts:
            outcome.lead = (
                f"The verified schemas show no direct lookup between {parent} and {child} "
                "visible to this user."
            )
            outcome.status = "partial"
        else:
            outcome.lead = facts[0]
        outcome.body = "\n".join(lines)
        outcome.digest = {"parent": parent, "child": child, "facts": _strings(facts)}

    # --- records ----------------------------------------------------------------

    async def _records(self, run: _Run, routed: RoutedIntent) -> None:
        outcome = run.outcome
        # The verified list is the answer; a model rephrasing adds latency, not facts.
        outcome.narrative = False
        api_name = routed.object or ""
        described = await self._describe(run, api_name)
        if described is None:
            outcome.unverified(f"The {api_name} object could not be validated against its schema.")
            return
        schema, _ = described
        limit = min(routed.limit or DEFAULT_LIMIT, MAX_LIMIT)
        if routed.limit and routed.limit > MAX_LIMIT:
            outcome.limitations.append(f"Results are capped at {MAX_LIMIT} records per request.")
        columns = _columns(schema)
        where, filter_text = _where(schema, routed.filter)
        if routed.comparison:
            compared = _compare(schema, routed.comparison)
            if compared is None:
                phrase = routed.comparison[0]
                outcome.status = "clarification"
                outcome.lead = (
                    f"{schema.label or schema.api_name} has no number or currency field "
                    f"called '{phrase}' that I can compare. Which field did you mean?"
                )
                return
            where, filter_text = compared
            if compared[0].split()[0] not in columns:
                columns = [*columns, compared[0].split()[0]]
        order, order_text = _order(schema, routed)
        soql = (
            f"SELECT {', '.join(columns)} FROM {schema.api_name} WHERE {where}"
            f" ORDER BY {order} LIMIT {limit}"
        )
        queried = await self._query(run, soql, f"{api_name} records")
        label_plural = _plural(schema)
        described_set = (f"{filter_text} " if filter_text else "") + label_plural
        if queried is None:
            outcome.unverified(f"Salesforce did not return the requested {described_set}.")
            return
        rows, result = queried
        outcome.digest = {
            "object": schema.api_name,
            "filter": filter_text,
            "order": order_text,
            "returned": len(rows.records),
            "records": _strings(_record_title(schema, row) for row in rows.records),
        }
        if not rows.records:
            outcome.lead = f"Salesforce returned no {described_set} visible to this user."
            outcome.claims.append((outcome.lead, self._cite(result)))
            outcome.body = f"_Query: `{soql}`_"
            return
        ordinal = (
            "first "
            if not routed.filter and not routed.comparison and order_text.endswith("ascending")
            else ""
        )
        outcome.lead = (
            f"Here are the {ordinal}{len(rows.records)} {described_set} returned by Salesforce"
            f" ({order_text})."
        )
        outcome.claims.append(
            (
                f"Salesforce returned {len(rows.records)} {described_set}: "
                + ", ".join(_record_title(schema, row) for row in rows.records)
                + ".",
                self._cite(result),
            )
        )
        outcome.body = "\n".join(
            [
                *(
                    f"{index}. {_record_line(schema, row, columns)}"
                    for index, row in enumerate(rows.records, 1)
                ),
                "",
                f"_Query: `{soql}`_",
            ]
        )
        run.outcome.digest["ids"] = _strings(
            row.get("Id") for row in rows.records if valid_id(row.get("Id"))
        )

    async def _count(self, run: _Run, api_name: str, filter_name: str | None) -> None:
        outcome = run.outcome
        described = await self._describe(run, api_name)
        if described is None:
            outcome.unverified(f"The {api_name} object could not be validated against its schema.")
            return
        schema, _ = described
        where, filter_text = _where(schema, filter_name, default="Id != null")
        if filter_name and not filter_text:
            outcome.limitations.append(
                f"The '{filter_name}' condition does not apply to {api_name}; "
                "all records were counted."
            )
        soql = f"SELECT COUNT(Id) total FROM {schema.api_name} WHERE {where}"
        queried = await self._query(run, soql, f"{api_name} count")
        if queried is None:
            outcome.unverified(f"Salesforce did not return a {api_name} count.")
            return
        rows, result = queried
        total = _aggregate(rows)
        if total is None:
            outcome.unverified(f"Salesforce's {api_name} count response could not be verified.")
            return
        noun = _plural(schema)
        subject = (f"{filter_text} " if filter_text else "") + noun
        claim = f"There are {total} {subject} visible to this user in the connected org."
        outcome.lead = claim
        outcome.claims.append((claim, self._cite(result)))
        outcome.body = f"**{total}** {subject}\n\n_Query: `{soql}`_"
        outcome.digest = {"object": schema.api_name, "filter": filter_text, "count": total}
        outcome.summarize = False
        outcome.limitations.append("The count includes only records the connected user can see.")

    # --- org changes and access ------------------------------------------------------
    # Fixed, read-only queries (WHERE + LIMIT 25, or a COUNT) through the same MCP
    # policy as every other read. Each list line is a row Salesforce returned.

    # --- org components: flows, Apex, permission sets, reports... ---------------------
    # One fixed query shape per kind (app/agent/inventory.py); the question picks only
    # the kind, the active/inactive filter and a quoted name.

    async def _inventory(self, run: _Run, request: InventoryRequest) -> None:
        outcome = run.outcome
        outcome.summarize = False
        outcome.narrative = False
        kind = INVENTORY_KINDS[request.kind]
        if request.this:
            await self._this_component(run, kind, request)
            return
        if request.name:
            await self._find_component(run, kind, request.name, show_query=request.query)
            return
        condition = inventory_where(kind, request.state, request.object)
        adjective = "" if request.state == "all" else f"{request.state} "
        scoped = f" on {request.object}" if request.object and kind.object_field else ""
        subject = f"{adjective}{kind.plural}{scoped}"

        def there_are(count: int) -> str:
            noun = kind.singular if count == 1 else kind.plural
            return f"There {'is' if count == 1 else 'are'} {count} {adjective}{noun}{scoped}"

        total: int | None = None
        if kind.countable:
            counted = await self._query(
                run,
                f"SELECT COUNT(Id) total FROM {kind.entity} WHERE {condition}",
                f"{subject} count",
            )
            if counted is not None:
                total = _aggregate(counted[0])
                if total is not None:
                    claim = f"{there_are(total)} in this org."
                    outcome.claims.append((claim, self._cite(counted[1])))
        if request.count and total is not None:
            outcome.lead = f"{there_are(total)} in this org."
            outcome.digest = {"kind": kind.key, "state": request.state, "count": total}
            outcome.limitations.append("Only components visible to the connected user are counted.")
            return
        soql = inventory_select(kind, condition, MAX_LIMIT)
        queried = await self._query(run, soql, subject)
        if queried is None:
            outcome.unverified(f"Salesforce did not return the {subject}.")
            return
        rows, result = queried
        shown = len(rows.records)
        if total is not None:
            lead = f"{there_are(total)} in this org."
            if total > shown:
                lead += f" Here are the first {shown}."
        elif shown >= MAX_LIMIT:
            lead = f"Here are the first {shown} {subject}; there may be more."
        else:
            lead = f"{there_are(shown)} in this org."
        if not shown:
            lead = f"No {subject} were found in this org."
        outcome.claims.append((lead, self._cite(result)))
        listed = "\n".join(inventory_line(kind, row) for row in rows.records)
        if request.query:
            outcome.lead = f"Here's a SOQL query for {subject}. I ran it in your org: {lead}"
            outcome.body = _query_block(soql, listed)
        else:
            outcome.lead = lead
            outcome.body = listed
        outcome.digest = {"kind": kind.key, "state": request.state, "shown": shown, "total": total}
        if request.object and not kind.object_field:
            outcome.limitations.append(
                f"Salesforce's {kind.singular} list does not say which object each one works on, "
                f"so this is not filtered to {request.object}. Orglyst's Flow Intelligence and "
                "Metadata 360 show that."
            )
        outcome.limitations.append("Only components visible to the connected user are listed.")

    async def _this_component(
        self, run: _Run, kind: InventoryKind, request: InventoryRequest
    ) -> None:
        """The component the user's Salesforce page is on ("this flow"), by its Id."""
        outcome = run.outcome
        ident = request.record_id
        key = kind.name_field or kind.label_field
        if not ident:
            # No page Id came with the question: say how to give one, never guess.
            template = inventory_select(kind, f"{key} = 'Your_{kind.key.title()}_Name'", 1)
            outcome.status = "clarification"
            outcome.summarize = False
            outcome.lead = (
                f"Which {kind.singular} do you mean? Ask from its page in Salesforce with "
                f"“Include this page” ticked, or name it. A query for one {kind.singular} "
                "by its API name looks like this:"
            )
            outcome.body = f"`{template}`"
            return
        # A definition Id (300...) is the view's DurableId; a version Id (301...) is its
        # latest or active version. Separate queries: the view refuses OR.
        lookups = (
            [f"DurableId = {inventory_literal(ident)}"]
            if ident.startswith("300")
            else [
                f"LatestVersionId = {inventory_literal(ident)}",
                f"ActiveVersionId = {inventory_literal(ident)}",
            ]
        )
        for condition in lookups:
            soql = inventory_select(kind, condition, 1)
            queried = await self._query(run, soql, f"this {kind.singular}")
            if queried is None:
                continue
            rows, result = queried
            if not rows.records:
                continue
            row = rows.records[0]
            title = redact_text(str(row.get(kind.label_field) or row.get(key) or ident))[:120]
            listed = inventory_line(kind, row)
            if request.query:
                api_name = row.get(key)
                if isinstance(api_name, str) and api_name:
                    # The query people keep: by API name, which is the same in every org.
                    soql = inventory_select(kind, f"{key} = {inventory_literal(api_name)}", 1)
                outcome.lead = (
                    f"Here's a SOQL query for this {kind.singular}, “{title}”. I ran it in "
                    "your org and it returns it:"
                )
                body = _query_block(soql, listed)
                definition = row.get("DurableId")
                if kind.key == "flow" and isinstance(definition, str) and definition:
                    body += (
                        "\n\n**Its versions** (Tooling API, for example in the Developer "
                        "Console with “Use Tooling API” ticked)\n"
                        "`SELECT Id, VersionNumber, Status, LastModifiedDate FROM Flow "
                        f"WHERE DefinitionId = {inventory_literal(definition)} "
                        "ORDER BY VersionNumber DESC`"
                    )
                outcome.body = body
            else:
                outcome.lead = f"This {kind.singular} is “{title}”."
                outcome.body = listed
            outcome.claims.append((f"This {kind.singular} is “{title}”.", self._cite(result)))
            outcome.digest = {"kind": kind.key, "id": ident, "found": 1}
            return
        if outcome.evidence:
            outcome.lead = (
                f"Salesforce returned no {kind.singular} for the page you're on ({ident}). "
                "It may be a template or a version you can't see."
            )
            cited = next(iter(outcome.evidence.values()))
            outcome.claims.append((outcome.lead, self._cite(cited)))
            return
        outcome.unverified(f"Salesforce did not return this {kind.singular}.")

    async def _find_component(
        self, run: _Run, kind: InventoryKind, name: str, *, show_query: bool = False
    ) -> None:
        """Exact label, then API name, then a partial-name match."""
        outcome = run.outcome
        shown = redact_text(name)[:120]
        lookups = [(f"{kind.label_field} = {inventory_literal(name)}", "name")]
        if kind.name_field:
            guess = api_name_guess(name)
            if guess:
                lookups.append((f"{kind.name_field} = {inventory_literal(guess)}", "API name"))
        checked = False
        exact = inventory_select(kind, f"{kind.base_where} AND {lookups[0][0]}", 5)
        for condition, label in lookups:
            soql = inventory_select(kind, f"{kind.base_where} AND {condition}", 5)
            queried = await self._query(run, soql, f"{kind.singular} {label}")
            if queried is None:
                continue
            checked = True
            rows, result = queried
            if rows.records:
                found = f"Yes, there is a {kind.singular} named “{shown}” in this org."
                outcome.claims.append((found, self._cite(result)))
                listed = "\n".join(inventory_line(kind, row) for row in rows.records)
                if show_query:
                    outcome.lead = (
                        f"Here's a SOQL query for the {kind.singular} “{shown}”. I ran it in "
                        "your org and it returns it:"
                    )
                    outcome.body = _query_block(soql, listed)
                else:
                    outcome.lead = found
                    outcome.body = listed
                outcome.digest = {"kind": kind.key, "name": shown, "found": len(rows.records)}
                return
        # No exact match: names that contain it. Some entities (flows) may refuse a
        # partial match; then only the exact checks above stand.
        noted = len(outcome.limitations)
        failure = outcome.failure
        partial = await self._query(
            run,
            inventory_select(
                kind, f"{kind.base_where} AND {kind.label_field} LIKE {like_literal(name)}", 10
            ),
            f"{kind.plural} like {shown}",
        )
        if partial is not None and partial[0].records:
            rows, result = partial
            outcome.lead = (
                f"No {kind.singular} is named exactly “{shown}”, but "
                f"{len(rows.records)} {kind.plural if len(rows.records) != 1 else kind.singular} "
                "with a similar name exist."
            )
            outcome.claims.append((outcome.lead, self._cite(result)))
            outcome.body = "\n".join(inventory_line(kind, row) for row in rows.records)
            outcome.digest = {"kind": kind.key, "name": shown, "similar": len(rows.records)}
            return
        if partial is None and checked:
            del outcome.limitations[noted:]
            outcome.failure = failure
            outcome.limitations.append(
                f"Salesforce does not search {kind.plural} by part of a name here; "
                "only the exact name and API name were checked."
            )
        if partial is None and not checked:
            outcome.unverified(f"Salesforce did not return the {kind.plural} to check.")
            return
        outcome.lead = f"No {kind.singular} named “{shown}” was found in this org."
        cited = next(iter(outcome.evidence.values()), None)
        outcome.claims.append((outcome.lead, self._cite(cited)))
        if show_query:
            outcome.body = f"The query for it, once it exists:\n`{exact}`"
        outcome.digest = {"kind": kind.key, "name": shown, "found": 0}
        outcome.limitations.append(
            "Only components visible to the connected user are searched; check the spelling, "
            "or ask to list them."
        )

    async def _changes(self, run: _Run, focus: str) -> None:
        outcome = run.outcome
        outcome.summarize = False
        outcome.narrative = False
        sections: list[str] = []
        counts: dict[str, JsonValue] = {}
        if focus in {"all", "security", "metadata"}:
            queried = await self._query(run, CHANGE_QUERIES["audit"], "Setup Audit Trail")
            if queried is None:
                outcome.limitations.append(
                    "The Setup Audit Trail was not readable "
                    "(it needs View Setup and Configuration)."
                )
            else:
                rows, result = queried
                events = [
                    row
                    for row in rows.records
                    if focus != "security"
                    or _SECURITY_SECTION.search(str(row.get("Section") or ""))
                ]
                counts["setup_changes"] = len(events)
                plural = "s" if len(events) != 1 else ""
                claim = f"{len(events)} Setup change{plural} in the last 7 days."
                outcome.claims.append((claim, self._cite(result)))
                lines = [_audit_line(row) for row in events]
                sections.append(
                    "**Setup changes (Setup Audit Trail)**\n" + ("\n".join(lines) or "- None")
                )
        if focus in {"all", "security"}:
            queried = await self._query(run, CHANGE_QUERIES["grants"], "high-impact assignments")
            if queried is None:
                outcome.limitations.append(
                    "Recent high-impact permission assignments were not readable."
                )
            else:
                rows, result = queried
                counts["high_impact_grants"] = len(rows.records)
                claim = (
                    f"{len(rows.records)} high-impact permission assignment"
                    f"{'s' if len(rows.records) != 1 else ''} created or changed "
                    "in the last 7 days."
                )
                outcome.claims.append((claim, self._cite(result)))
                lines = [_grant_line(row) for row in rows.records]
                sections.append(
                    "**High-impact access gained or changed**\n" + ("\n".join(lines) or "- None")
                )
        if focus in {"all", "automation"}:
            queried = await self._query(run, CHANGE_QUERIES["flows"], "changed flows")
            if queried is None:
                outcome.limitations.append("Changed flows were not readable.")
            else:
                rows, result = queried
                counts["flows_changed"] = len(rows.records)
                plural = "s" if len(rows.records) != 1 else ""
                claim = f"{len(rows.records)} flow{plural} changed in the last 7 days."
                outcome.claims.append((claim, self._cite(result)))
                lines = [_flow_line(row) for row in rows.records]
                sections.append("**Flows changed**\n" + ("\n".join(lines) or "- None"))
        if not outcome.evidence:
            outcome.unverified("None of the change sources could be read for this user.")
            return
        outcome.lead = " ".join(claim for claim, _ in outcome.claims)
        outcome.body = "\n\n".join(sections)
        outcome.digest = {"focus": focus, **counts}
        outcome.limitations.append(
            "Lists show up to 25 items each. The extension's Monitor shows the full "
            "picture with evidence."
        )

    async def _access(self, run: _Run, routed: RoutedIntent) -> None:
        outcome = run.outcome
        outcome.summarize = False
        outcome.narrative = False
        if routed.entity:
            await self._permission_holders(run, routed.entity)
            return
        described = await self._describe(run, routed.object or "")
        if described is None:
            outcome.unverified(
                f"The {routed.object} object could not be validated against its schema."
            )
            return
        schema, _ = described
        right = routed.filter if routed.filter in {"Read", "Edit", "Create", "Delete"} else "Read"
        soql = (
            "SELECT Parent.Label, Parent.Name, Parent.IsOwnedByProfile, Parent.Profile.Name "
            f"FROM ObjectPermissions WHERE SobjectType = {soql_string(schema.api_name)} "
            f"AND Permissions{right} = true ORDER BY Parent.Label LIMIT 25"
        )
        queried = await self._query(run, soql, f"{schema.api_name} object permissions")
        if queried is None:
            outcome.unverified(
                f"Salesforce did not return who can {right.lower()} {schema.api_name}."
            )
            return
        rows, result = queried
        sources = [_source_name(row, "Parent") for row in rows.records]
        claim = (
            f"{len(sources)} profile{'s' if len(sources) != 1 else ''} or permission set"
            f"{'s' if len(sources) != 1 else ''} grant {right} on {schema.api_name}"
            f"{' (first 25)' if len(sources) == 25 else ''}."
        )
        outcome.lead = claim
        outcome.claims.append((claim, self._cite(result)))
        outcome.body = "\n".join(f"- {name}" for name in sources) or "- None"
        outcome.digest = {"object": schema.api_name, "right": right, "sources": len(sources)}
        outcome.limitations.append(
            "These are the profiles and permission sets that grant the right; users holding them, "
            "Modify All / View All Data, permission set groups with muting, and record sharing are "
            "not evaluated here. The extension's Permission Analysis shows every user "
            "and the exact grant."
        )

    async def _permission_holders(self, run: _Run, permission: str) -> None:
        outcome = run.outcome
        if not re.fullmatch(r"[A-Za-z]{3,40}", permission):
            outcome.unverified("That system permission is not one this workflow reads.")
            return
        where = f"WHERE Assignee.IsActive = true AND PermissionSet.Permissions{permission} = true"
        counted = await self._query(
            run, f"SELECT COUNT(Id) total FROM PermissionSetAssignment {where}", "assignment count"
        )
        listed = await self._query(
            run,
            "SELECT Assignee.Name, PermissionSet.Label, PermissionSet.IsOwnedByProfile, "
            f"PermissionSet.Profile.Name FROM PermissionSetAssignment {where} "
            "ORDER BY Assignee.Name LIMIT 25",
            "permission holders",
        )
        label = re.sub(r"(?<!^)([A-Z])", r" \1", permission)
        if counted is not None:
            total = _aggregate(counted[0])
            if total is not None:
                claim = (
                    f"{total} active assignment{'s' if total != 1 else ''} grant {label} "
                    "(a user can hold it through more than one source)."
                )
                outcome.claims.append((claim, self._cite(counted[1])))
        if listed is not None:
            rows, result = listed
            lines = [
                f"- {row.get('Assignee.Name') or 'User'}: via {_source_name(row, 'PermissionSet')}"
                for row in rows.records
            ]
            claim = f"Holders of {label} (first {len(lines)} by name)."
            outcome.claims.append((claim, self._cite(result)))
            outcome.body = "\n".join(lines) or "- None"
        if not outcome.evidence:
            outcome.unverified(f"Salesforce did not return who has {label}.")
            return
        outcome.lead = outcome.claims[0][0]
        outcome.digest = {"permission": permission}
        outcome.limitations.append(
            "Counts active users' assignments, including profiles and permission set groups."
        )

    # --- search and related records ---------------------------------------------

    async def _find_accounts(
        self, run: _Run, name: str
    ) -> tuple[list[dict[str, Scalar]], ToolResult] | None:
        exact = await self._query(
            run,
            f"SELECT Id, Name FROM Account WHERE Name = {soql_string(name)} "
            "ORDER BY Name ASC LIMIT 5",
            f"Account named {name}",
        )
        if exact is not None and exact[0].records:
            return list(exact[0].records), exact[1]
        fuzzy = await self._query(
            run,
            f"SELECT Id, Name FROM Account WHERE Name LIKE {soql_like(name)} "
            "ORDER BY Name ASC LIMIT 5",
            f"Accounts matching {name}",
        )
        if fuzzy is None:
            return None
        return list(fuzzy[0].records), fuzzy[1]

    async def _search(self, run: _Run, term: str, api_name: str | None) -> None:
        outcome = run.outcome
        # Plain matches need no narrative; an entity with details does (set below).
        outcome.narrative = False
        rows: list[dict[str, Scalar]] = []
        result: ToolResult | None = None
        how = ""
        if api_name:
            described = await self._describe(run, api_name)
            if described is None:
                outcome.unverified(f"The {api_name} object could not be validated.")
                return
            schema, _ = described
            title = _title_field(schema) or "Id"
            columns = _columns(schema)
            soql = (
                f"SELECT {', '.join(columns)} FROM {schema.api_name} "
                f"WHERE {title} LIKE {soql_like(term)}"
                f" ORDER BY {title} ASC LIMIT {DEFAULT_LIMIT}"
            )
            queried = await self._query(run, soql, f"{api_name} search")
            if queried is not None:
                rows = [
                    {**row, "__type": row.get("__type") or schema.api_name}
                    for row in queried[0].records
                ]
                result, how = queried[1], f"_Query: `{soql}`_"
        else:
            returning = ", ".join(
                f"{name}({', '.join(fields)})" for name, fields in SEARCH_OBJECTS.items()
            )
            sosl = f"FIND {{{sosl_term(term)}}} IN NAME FIELDS RETURNING {returning} LIMIT 20"
            searched = await self._call(run, SEARCH_TOOL, sosl, f"search for {term}")
            if searched is not None:
                parsed = self._parsed(searched)
                raw = parsed.get("result") if parsed.get("kind") == "search" else None
                if isinstance(raw, dict):
                    rows = list(QueryResult.model_validate(raw).records)
                    result, how = searched, f"_Search: `{sosl}`_"
            if result is None:
                # SOSL unavailable: fall back to the Account name, the most common target.
                found = await self._find_accounts(run, term)
                if found is not None:
                    rows = [{**row, "__type": "Account"} for row in found[0]]
                    result, how = found[1], "_Searched Account names._"
        if result is None:
            outcome.unverified(f'Salesforce search for "{term}" did not complete.')
            return
        outcome.digest = {
            "term": term,
            "matches": [
                {
                    "type": str(row.get("__type") or ""),
                    "name": str(row.get("Name") or row.get("Id")),
                }
                for row in rows[:10]
            ],
        }
        if not rows:
            outcome.lead = f'Salesforce returned no records matching "{term}".'
            outcome.claims.append((outcome.lead, self._cite(result)))
            outcome.body = how
            outcome.status = "complete"
            return
        by_type: dict[str, list[dict[str, Scalar]]] = {}
        for row in rows:
            by_type.setdefault(str(row.get("__type") or "Record"), []).append(row)
        summary = ", ".join(f"{len(items)} {kind}" for kind, items in by_type.items())
        outcome.lead = f'Salesforce found {len(rows)} records matching "{term}": {summary}.'
        outcome.claims.append((outcome.lead, self._cite(result)))
        lines: list[str] = []
        for kind, items in by_type.items():
            lines.append(f"**{kind}**")
            lines.extend(f"{index}. {_search_line(row)}" for index, row in enumerate(items[:10], 1))
            lines.append("")
        lines.append(how)
        outcome.body = "\n".join(lines)
        accounts = [
            row for row in rows if row.get("__type") == "Account" and valid_id(row.get("Id"))
        ]
        exact = [row for row in accounts if str(row.get("Name", "")).lower() == term.lower()]
        chosen = exact[:1] or accounts[:1]
        if chosen:
            outcome.digest["focus"] = {
                "name": str(chosen[0].get("Name")),
                "id": str(chosen[0].get("Id")),
            }
            if len(accounts) == 1 or exact:
                await self._account_details(run, str(chosen[0].get("Id")))

    async def _account_details(self, run: _Run, account_id: str) -> None:
        described = await self._describe(run, "Account")
        if described is None or not valid_id(account_id):
            return
        schema, _ = described
        fields = [name for name in ACCOUNT_DETAIL_FIELDS if schema.field(name)]
        soql = (
            f"SELECT Id, {', '.join(fields)} FROM Account "
            f"WHERE Id = {soql_string(account_id)} LIMIT 1"
        )
        queried = await self._query(run, soql, "Account details")
        if queried is None or not queried[0].records:
            return
        row = queried[0].records[0]
        details = [
            f"{(schema.field(name) or FieldInfo(api_name=name)).label or name}: {row[name]}"
            for name in fields
            if name != "Name" and row.get(name) not in (None, "")
        ]
        if details:
            run.outcome.body += "\n\n**Account details** — " + " · ".join(details)
            run.outcome.claims.append(
                (f"{row.get('Name')} details: " + "; ".join(details) + ".", self._cite(queried[1]))
            )
            run.outcome.digest["details"] = _strings(details)
            run.outcome.narrative = True

    async def _related(self, run: _Run, routed: RoutedIntent, *, count_only: bool) -> None:
        outcome = run.outcome
        outcome.narrative = False
        parent = routed.object or "Account"
        child = routed.related_object or ""
        name = routed.entity or ""
        if parent != "Account":
            outcome.unverified(f"Related-record lookups are supported from Accounts, not {parent}.")
            return
        found = await self._find_accounts(run, name)
        if found is None:
            outcome.unverified(f'Salesforce did not complete the Account lookup for "{name}".')
            return
        accounts, lookup = found
        accounts = [row for row in accounts if valid_id(row.get("Id"))]
        if not accounts:
            outcome.lead = f'Salesforce returned no Account matching "{name}".'
            outcome.claims.append((outcome.lead, self._cite(lookup)))
            outcome.status = "complete"
            outcome.summarize = False
            outcome.digest = {"account": name, "matches": 0}
            return
        described = await self._describe(run, child)
        if described is None:
            outcome.unverified(f"The {child} schema could not be read to find its Account lookup.")
            return
        schema, _ = described
        lookup_field = next(
            (
                item.api_name
                for item in schema.fields
                if item.api_name == "AccountId" and "Account" in item.reference_to
            ),
            None,
        ) or next((item.api_name for item in schema.fields if "Account" in item.reference_to), None)
        if lookup_field is None:
            outcome.unverified(f"{child} has no lookup to Account visible to this user.")
            return
        ids = ", ".join(soql_string(str(row["Id"])) for row in accounts[:5])
        names = [str(row.get("Name")) for row in accounts[:5]]
        parent_text = " / ".join(names)
        noun = _plural(schema)
        if count_only:
            soql = f"SELECT COUNT(Id) total FROM {child} WHERE {lookup_field} IN ({ids})"
            queried = await self._query(run, soql, f"{child} count for {name}")
            total = _aggregate(queried[0]) if queried else None
            if queried is None or total is None:
                outcome.unverified(f"Salesforce did not return a {child} count for {name}.")
                return
            claim = f"{parent_text} has {total} related {noun} visible to this user."
            outcome.lead = claim
            outcome.claims.append((claim, self._cite(lookup) + self._cite(queried[1])))
            outcome.body = f"**{total}** {noun} for **{parent_text}**\n\n_Query: `{soql}`_"
            outcome.digest = {"account": parent_text, "child": child, "count": total}
            outcome.summarize = False
        else:
            limit = min(routed.limit or MAX_LIMIT, MAX_LIMIT)
            columns = [c for c in _columns(schema) if not c.startswith("Account.")]
            title = _title_field(schema) or "Id"
            soql = (
                f"SELECT {', '.join(columns)} FROM {child} WHERE {lookup_field} IN ({ids})"
                f" ORDER BY {title} ASC LIMIT {limit}"
            )
            queried = await self._query(run, soql, f"{child} records for {name}")
            if queried is None:
                outcome.unverified(f"Salesforce did not return {noun} for {name}.")
                return
            rows, result = queried
            titles = [_record_title(schema, row) for row in rows.records]
            outcome.digest = {
                "account": parent_text,
                "child": child,
                "returned": len(titles),
                "records": _strings(titles),
            }
            if not rows.records:
                outcome.lead = f"Salesforce returned no {noun} related to {parent_text}."
                outcome.claims.append((outcome.lead, self._cite(lookup) + self._cite(result)))
                outcome.body = f"_Query: `{soql}`_"
            else:
                outcome.lead = f"Salesforce returned {len(titles)} {noun} related to {parent_text}."
                outcome.claims.append(
                    (
                        outcome.lead[:-1] + ": " + ", ".join(titles) + ".",
                        self._cite(lookup) + self._cite(result),
                    )
                )
                outcome.body = "\n".join(
                    [
                        *(
                            f"{index}. {_record_line(schema, row, columns)}"
                            for index, row in enumerate(rows.records, 1)
                        ),
                        "",
                        f"_Query: `{soql}`_",
                    ]
                )
        if len(accounts) > 1:
            outcome.limitations.append(
                f'"{name}" matched {len(accounts)} Accounts; results cover all of them.'
            )
        outcome.digest["focus"] = {"name": names[0], "id": str(accounts[0]["Id"])}

    # --- conversation focus -------------------------------------------------------

    @staticmethod
    def _next_focus(
        previous: ConversationFocus, routed: RoutedIntent, outcome: WorkflowOutcome
    ) -> ConversationFocus:
        focus = ConversationFocus(
            last_intent=routed.intent,
            last_object=routed.object or previous.last_object,
            last_entity=previous.last_entity,
            last_entity_object=previous.last_entity_object,
            last_record_ids=previous.last_record_ids,
            last_entities=previous.last_entities,
        )
        chosen = outcome.digest.get("focus")
        if isinstance(chosen, dict) and isinstance(chosen.get("name"), str):
            focus.last_entity = str(chosen["name"])
            focus.last_entity_object = "Account"
            focus.last_record_ids = (str(chosen.get("id")),)
            focus.last_entities = (str(chosen["name"]),)
        if routed.intent is Intent.SALESFORCE_RELATIONSHIP and routed.related_object:
            focus.last_object = (
                routed.related_object if not routed.entity else routed.related_object
            )
        ids = outcome.digest.get("ids")
        if isinstance(ids, list):
            focus.last_record_ids = tuple(str(item) for item in ids[:25])
        return focus


async def _none() -> None:
    return None


def _strings(values: Iterable[object]) -> list[JsonValue]:
    return [str(value) for value in values]


# --- deterministic formatting helpers ------------------------------------------


_HIGH_IMPACT = (
    "PermissionsModifyAllData",
    "PermissionsViewAllData",
    "PermissionsManageUsers",
    "PermissionsCustomizeApplication",
    "PermissionsAuthorApex",
)
CHANGE_QUERIES = {
    "audit": (
        "SELECT CreatedDate, Section, Display, CreatedBy.Name FROM SetupAuditTrail "
        "WHERE CreatedDate = LAST_N_DAYS:7 ORDER BY CreatedDate DESC LIMIT 25"
    ),
    "grants": (
        "SELECT Assignee.Name, PermissionSet.Label, PermissionSet.IsOwnedByProfile, "
        "PermissionSet.Profile.Name, SystemModstamp FROM PermissionSetAssignment "
        "WHERE SystemModstamp = LAST_N_DAYS:7 AND Assignee.IsActive = true AND ("
        + " OR ".join(f"PermissionSet.{name} = true" for name in _HIGH_IMPACT)
        + ") ORDER BY SystemModstamp DESC LIMIT 25"
    ),
    "flows": (
        "SELECT Label, ProcessType, IsActive, LastModifiedDate, LastModifiedBy "
        "FROM FlowDefinitionView WHERE LastModifiedDate = LAST_N_DAYS:7 "
        "ORDER BY LastModifiedDate DESC LIMIT 25"
    ),
}
_SECURITY_SECTION = re.compile(
    r"permission|profile|manage users|role|sharing|security|password|login|session", re.I
)


def _when(value: Scalar) -> str:
    text = str(value or "")
    return text[:16].replace("T", " ") if text else "unknown time"


def _source_name(row: dict[str, Scalar], prefix: str) -> str:
    if row.get(f"{prefix}.IsOwnedByProfile") is True:
        name = row.get(f"{prefix}.Profile.Name") or row.get(f"{prefix}.Name") or "profile"
        return f"Profile: {name}"
    return str(row.get(f"{prefix}.Label") or row.get(f"{prefix}.Name") or "permission set")


def _audit_line(row: dict[str, Scalar]) -> str:
    who = row.get("CreatedBy.Name")
    return (
        f"- {_when(row.get('CreatedDate'))} · {row.get('Section') or 'Setup'}: "
        f"{row.get('Display') or 'change'}{f' ({who})' if who else ''}"
    )


def _grant_line(row: dict[str, Scalar]) -> str:
    return (
        f"- {_when(row.get('SystemModstamp'))} · {row.get('Assignee.Name') or 'User'} "
        f"via {_source_name(row, 'PermissionSet')}"
    )


def _flow_line(row: dict[str, Scalar]) -> str:
    state = "" if row.get("IsActive") is True else " (inactive)"
    who = row.get("LastModifiedBy")
    return (
        f"- {_when(row.get('LastModifiedDate'))} · {row.get('Label') or 'Flow'}{state}"
        f"{f' by {who}' if who else ''}"
    )


def _query_block(soql: str, results: str) -> str:
    """A query to keep, then what it returned when it was run."""
    return f"**Query**\n`{soql}`\n\n**What it returns now**\n{results or '- No rows'}"


def _aggregate(rows: QueryResult) -> int | None:
    if rows.records:
        row = rows.records[0]
        for key in ("total", "expr0"):
            value = row.get(key)
            if isinstance(value, int) and not isinstance(value, bool):
                return value
            if isinstance(value, float) and value.is_integer():
                return int(value)
    return None


def _plural(schema: ObjectSchema) -> str:
    """The describe carries no plural label; derive a readable one."""
    if schema.label_plural:
        return schema.label_plural
    label = schema.label or schema.api_name
    if label.endswith("y") and label[-2:-1] not in set("aeiou"):
        return label[:-1] + "ies"
    if label.endswith(("s", "x", "ch", "sh")):
        return label + "es"
    return label + "s"


def _title_field(schema: ObjectSchema) -> str | None:
    return next((name for name in TITLE_FIELDS if schema.field(name)), None)


def _columns(schema: ObjectSchema) -> list[str]:
    wanted = DISPLAY_FIELDS.get(schema.api_name) or tuple(
        name for name in (*TITLE_FIELDS[:1], "CreatedDate") if schema.field(name)
    )
    columns = ["Id"]
    for name in wanted:
        if "." in name:
            relation, target = name.split(".", 1)
            lookup = schema.field(relation + "Id")
            if lookup is not None and lookup.relationship_name == relation and target == "Name":
                columns.append(name)
        elif schema.field(name) and name not in columns:
            columns.append(schema.field(name).api_name)  # type: ignore[union-attr]
    title = _title_field(schema)
    if title and title not in columns:
        columns.insert(1, title)
    return columns


_NUMERIC = frozenset({"currency", "double", "int", "percent", "long"})
_OP_WORDS = {">": "above", ">=": "at least", "<": "below", "<=": "at most", "=": "equal to"}


def _compare(schema: ObjectSchema, comparison: tuple[str, str, str]) -> tuple[str, str] | None:
    """("budget", ">", "25000") -> ("Budget__c > 25000", "with Budget above 25,000")."""
    phrase, operator, value = comparison
    compact = re.sub(r"[^a-z0-9]", "", phrase.lower())
    candidates = [
        item
        for item in schema.fields
        if (item.type or "").lower() in _NUMERIC
        and compact
        in {
            re.sub(r"[^a-z0-9]", "", (item.label or "").lower()),
            re.sub(r"[^a-z0-9]", "", item.api_name.lower().removesuffix("__c")),
        }
    ]
    if len(candidates) != 1 or not re.fullmatch(r"\d+(?:\.\d+)?", value):
        return None
    field = candidates[0]
    shown = f"{float(value):,.0f}" if float(value).is_integer() else value
    return (
        f"{field.api_name} {operator} {value}",
        f"with {field.label or field.api_name} {_OP_WORDS[operator]} {shown}",
    )


def _where(
    schema: ObjectSchema, filter_name: str | None, default: str | None = None
) -> tuple[str, str]:
    options = FILTERS.get(filter_name or "", {})
    clause = options.get(schema.api_name) or options.get("*")
    if clause:
        referenced = re.findall(r"\b([A-Z][A-Za-z]+)\s*(?:=|!=)", clause)
        if all(schema.field(name) for name in referenced):
            return clause, FILTER_WORDS.get(filter_name or "", "")
    title = _title_field(schema)
    return default or (f"{title} != null" if title else "Id != null"), ""


def _order(schema: ObjectSchema, routed: RoutedIntent) -> tuple[str, str]:
    if routed.order_by:
        phrase = re.sub(r"[^a-z0-9]", "", routed.order_by.lower())
        match = next(
            (
                item
                for item in schema.fields
                if item.sortable is not False
                and phrase
                in {
                    re.sub(r"[^a-z0-9]", "", (item.label or "").lower()),
                    re.sub(r"[^a-z0-9]", "", item.api_name.lower()),
                }
            ),
            None,
        )
        if match is not None:
            return (
                f"{match.api_name} DESC NULLS LAST",
                f"by {match.label or match.api_name}, highest first",
            )
    if routed.filter == "recent" and schema.field("CreatedDate"):
        return "CreatedDate DESC", "newest first"
    if routed.filter == "oldest" and schema.field("CreatedDate"):
        return "CreatedDate ASC", "oldest first"
    title = _title_field(schema)
    if title and (schema.field(title) or FieldInfo(api_name=title)).sortable is not False:
        return f"{title} ASC", f"ordered by {title} ascending"
    return "CreatedDate DESC", "newest first"


def _key_fields(schema: ObjectSchema) -> list[FieldInfo]:
    chosen = [schema.field(name) for name in KEY_FIELD_HINTS]
    found = [item for item in chosen if item is not None]
    return (found or list(schema.fields[:8]))[:10]


def _field_line(item: FieldInfo) -> str:
    detail = item.type or "unknown type"
    if item.reference_to:
        detail += " → " + ", ".join(item.reference_to[:3])
    label = f" — {item.label}" if item.label and item.label != item.api_name else ""
    return f"- `{item.api_name}`{label} ({detail})"


def _field_digest(item: FieldInfo) -> dict[str, JsonValue]:
    return {"api_name": item.api_name, "label": item.label, "type": item.type}


def _record_title(schema: ObjectSchema, row: dict[str, Scalar]) -> str:
    title = _title_field(schema)
    value = row.get(title) if title else None
    return str(value if value not in (None, "") else row.get("Id"))


def _record_line(schema: ObjectSchema, row: dict[str, Scalar], columns: Iterable[str]) -> str:
    title = _title_field(schema)
    parts = [
        f"{_column_label(schema, name)}: {_display(row[name])}"
        for name in columns
        if name not in {"Id", title} and row.get(name) not in (None, "")
    ]
    return f"**{_record_title(schema, row)}**" + (" — " + " · ".join(parts) if parts else "")


def _display(value: Scalar) -> str:
    """Readable values: 7548.0 -> 7,548; 1234.5 -> 1,234.50."""
    if isinstance(value, bool):
        return "Yes" if value else "No"
    if isinstance(value, float):
        return f"{int(value):,}" if value.is_integer() else f"{value:,.2f}"
    if isinstance(value, int):
        return f"{value:,}"
    return str(value)


def _column_label(schema: ObjectSchema, name: str) -> str:
    if "." in name:
        return name.split(".", 1)[0]
    item = schema.field(name)
    return item.label if item and item.label else name


def _search_line(row: dict[str, Scalar]) -> str:
    title = row.get("Name") or row.get("Subject") or row.get("Id")
    extras = [
        str(row[key])
        for key in ("Type", "Industry", "Title", "StageName", "Company", "Status")
        if row.get(key) not in (None, "")
    ]
    return f"**{title}**" + (" — " + " · ".join(extras) if extras else "")
