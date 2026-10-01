"""Record changes: plan -> (confirm) -> execute -> verify.

Planning resolves everything against Salesforce before anything changes: the
object's live schema, the exact target record, each field and the type of each
value. A plan carries the exact tool calls that may run. Execution goes through
the ToolExecutor with the plan's confirmation, and every change is verified by
a separate read before success is reported:

    create -> re-read the new record by Id and check the values
    update -> filter on Id AND the new values (no personal data read back)
    delete -> the Id no longer appears in a normal SOQL read (it is in the
              Recycle Bin)

A target is never guessed: zero or several exact matches stop the plan.
"""

import re
from dataclasses import dataclass
from datetime import date, timedelta
from time import perf_counter
from uuid import UUID

from pydantic import JsonValue

from app.agent.actions import ActionIntent, ActionPlan, ActionPreview, PlannedCall
from app.agent.answers import ToolTrace
from app.agent.guardrails import ExecutionBudget
from app.agent.intent import ConversationFocus, Intent, RoutedIntent
from app.agent.policy import ActionRisk, AgentPermissionPolicy, Capability
from app.agent.tool_executor import ToolExecutor
from app.agent.workflows import (
    SEARCH_TOOL,
    SalesforceWorkflows,
    SchemaCache,
    WorkflowOutcome,
    _plural,
    _Run,
    _title_field,
    soql_string,
    sosl_term,
    valid_id,
)
from app.common.errors import FailureKind, ResourceLimitError, ToolValidationError
from app.salesforce.connection_models import ConnectionRecord
from app.salesforce.mcp_results import FieldInfo, ObjectSchema, QueryResult, Scalar
from app.security.secrets import redact_text, sensitive_key
from app.security.tenant import TenantContext
from app.tools.base import ToolResult

CREATE_TOOL, UPDATE_TOOL, DELETE_TOOL = "sf_create", "sf_update", "sf_delete"
PERSON_OBJECTS = frozenset({"Contact", "Lead"})
SUBJECT_OBJECTS = frozenset({"Case", "Task", "Event"})
LOOKUP_OBJECTS = ("Account", "Contact", "Opportunity", "Lead")
# Administrative Setup objects: changing them is a platform (ADMIN) action,
# never an ordinary record write, even though the SObject API would accept it.
SETUP_OBJECTS = frozenset(
    {
        "User",
        "Profile",
        "PermissionSet",
        "PermissionSetAssignment",
        "PermissionSetGroup",
        "PermissionSetLicenseAssign",
        "Group",
        "GroupMember",
        "UserRole",
        "Organization",
        "ApexClass",
        "ApexTrigger",
        "CustomObject",
        "CustomField",
    }
)
FIELD_SYNONYMS: dict[str, str] = {
    "phone": "Phone",
    "phone number": "Phone",
    "telephone": "Phone",
    "mobile": "MobilePhone",
    "mobile phone": "MobilePhone",
    "cell": "MobilePhone",
    "website": "Website",
    "web site": "Website",
    "url": "Website",
    "employees": "NumberOfEmployees",
    "number of employees": "NumberOfEmployees",
    "headcount": "NumberOfEmployees",
    "revenue": "AnnualRevenue",
    "annual revenue": "AnnualRevenue",
    "stage": "StageName",
    "close date": "CloseDate",
    "email": "Email",
    "email address": "Email",
    "fax": "Fax",
    "account number": "AccountNumber",
    "lead source": "LeadSource",
}
# Words that end a field phrase in "<target> <field phrase>" updates.
_FIELD_WORDS = re.compile(
    r"\b(phone|number|website|url|industry|type|rating|description|email|title|stage|amount"
    r"|date|revenue|employees|fax|city|state|country|street|code|status|priority|subject"
    r"|company|source|name|mobile|department|site|ownership|__c)\s*$",
    re.I,
)
# First words of common two-word field labels ("billing city", "annual revenue").
_FIELD_MODIFIERS = frozenset(
    {
        "account",
        "annual",
        "billing",
        "business",
        "close",
        "contact",
        "expected",
        "first",
        "home",
        "last",
        "lead",
        "mailing",
        "next",
        "other",
        "shipping",
    }
)
# System-managed fields: never set by the agent.
_READ_ONLY_FIELDS = frozenset(
    {
        "id",
        "isdeleted",
        "createddate",
        "createdbyid",
        "lastmodifieddate",
        "lastmodifiedbyid",
        "systemmodstamp",
        "lastactivitydate",
        "lastvieweddate",
        "lastreferenceddate",
        "masterrecordid",
        "photourl",
        "jigsawcompanyid",
    }
)
_FILTER_UNSAFE_TYPES = frozenset({"textarea", "base64", "location", "address", "encryptedstring"})


def _norm(value: str) -> str:
    return re.sub(r"[^a-z0-9]", "", value.lower())


def resolve_field(schema: ObjectSchema, phrase: str) -> list[FieldInfo]:
    """Fields matching a user phrase: exact API name/label first, then label suffix."""
    words = [w for w in re.findall(r"[A-Za-z0-9_]+", phrase.lower()) if w not in {"the", "field"}]
    if not words:
        return []
    key = " ".join(words)
    synonym = FIELD_SYNONYMS.get(key) or FIELD_SYNONYMS.get(key.removesuffix(" number"))
    if synonym and schema.field(synonym):
        return [schema.field(synonym)]  # type: ignore[list-item]
    compact = _norm(key)
    exact = [
        item
        for item in schema.fields
        if compact
        in {_norm(item.api_name), _norm(item.api_name.removesuffix("__c")), _norm(item.label or "")}
    ]
    if exact:
        return exact
    trimmed = compact.removesuffix("number") or compact
    return [item for item in schema.fields if _norm(item.label or "").endswith(trimmed)]


class FieldValueError(ValueError):
    pass


def coerce(field: FieldInfo, raw: str) -> JsonValue:
    """Turn user text into a value of the field's type, or explain why it cannot."""
    kind = (field.type or "string").lower()
    value = raw.strip().strip("\"'").strip()
    label = field.label or field.api_name
    if kind == "boolean":
        lowered = value.lower()
        if lowered in {"true", "yes", "on", "checked", "1"}:
            return True
        if lowered in {"false", "no", "off", "unchecked", "0"}:
            return False
        raise FieldValueError(f"{label} must be true or false.")
    if kind in {"int", "double", "currency", "percent"}:
        clean = re.sub(r"[,$%\s]", "", value)
        multiplier = 1.0
        if clean[-1:].lower() in {"k", "m"}:
            multiplier = 1_000.0 if clean[-1:].lower() == "k" else 1_000_000.0
            clean = clean[:-1]
        try:
            number = float(clean) * multiplier
        except ValueError:
            raise FieldValueError(f"{label} must be a number.") from None
        return int(number) if kind == "int" or number.is_integer() else number
    if kind == "date":
        today = date.today()
        relative = {"today": 0, "tomorrow": 1, "yesterday": -1}
        if value.lower() in relative:
            return (today + timedelta(days=relative[value.lower()])).isoformat()
        if re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
            return value
        raise FieldValueError(f"{label} must be a date like 2026-12-31, today or tomorrow.")
    if kind == "datetime":
        if re.fullmatch(
            r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?", value
        ):
            return value
        raise FieldValueError(f"{label} must be an ISO date-time like 2026-12-31T09:00:00Z.")
    if kind == "reference":
        if valid_id(value):
            return value
        raise FieldValueError(f"{label} links to another record; give that record's Salesforce Id.")
    if kind in {"picklist", "multipicklist"} and field.picklist_values:
        chosen = []
        for part in re.split(r"\s*[;,]\s*", value) if kind == "multipicklist" else [value]:
            match = next((v for v in field.picklist_values if v.lower() == part.lower()), None)
            if match is None:
                sample = ", ".join(field.picklist_values[:12])
                raise FieldValueError(f"'{part}' is not a {label} value. Allowed: {sample}.")
            chosen.append(match)
        return ";".join(chosen)
    if field.length and len(value) > field.length:
        raise FieldValueError(f"{label} allows at most {field.length} characters.")
    return value


def literal(field: FieldInfo, value: JsonValue) -> str:
    kind = (field.type or "string").lower()
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int | float) and kind in {"int", "double", "currency", "percent"}:
        return str(value)
    if kind in {"date", "datetime"} and isinstance(value, str):
        return value
    return soql_string(str(value))


@dataclass
class PlanResult:
    plan: ActionPlan | None
    outcome: WorkflowOutcome


class RecordActions(SalesforceWorkflows):
    def __init__(
        self,
        executor: ToolExecutor,
        schemas: SchemaCache,
        permission: AgentPermissionPolicy,
        custom_objects: tuple[str, ...] = (),
    ) -> None:
        super().__init__(executor, schemas)
        self.permission = permission
        # The org's custom objects, so "AI Agent Demo" is found on Project__c too.
        self.custom_objects = custom_objects

    # --- planning ---------------------------------------------------------------

    async def plan(
        self,
        routed: RoutedIntent,
        context: TenantContext,
        connection: ConnectionRecord,
        request_id: UUID,
        focus: ConversationFocus,
    ) -> PlanResult:
        outcome = WorkflowOutcome(intent=routed.intent, workflow="record_action")
        outcome.summarize = False
        run = _Run(context, connection, request_id, ExecutionBudget(4, 12), outcome)
        if routed.object in SETUP_OBJECTS:
            self._refuse(
                outcome,
                FailureKind.AUTHORIZATION_ERROR,
                f"Changing {routed.object} records is an administrative Setup action, not an "
                "ordinary record change, so the agent does not do it through the record API. "
                "Nothing was changed.",
            )
            return PlanResult(None, outcome)
        try:
            if routed.intent is Intent.SALESFORCE_CREATE_RECORD:
                plan = await self._plan_create(run, routed)
            elif routed.intent is Intent.SALESFORCE_UPDATE_RECORD:
                plan = await self._plan_update(run, routed, focus)
            else:
                plan = await self._plan_delete(run, routed, focus)
        except ResourceLimitError:
            outcome.limitations.append("Planning reached its Salesforce read budget.")
            plan = None
        if plan is None and outcome.status != "clarification" and not outcome.lead:
            outcome.unverified("The change could not be planned.")
        return PlanResult(plan, outcome)

    def _refuse(
        self, outcome: WorkflowOutcome, failure: FailureKind, message: str, *, ask: bool = False
    ) -> None:
        outcome.failure = failure
        outcome.lead = message
        outcome.status = "clarification" if ask else "unavailable"

    def _available(self, outcome: WorkflowOutcome, tool: str, capability: Capability) -> bool:
        if not self.permission.allows(capability):
            self._refuse(
                outcome,
                FailureKind.AUTHORIZATION_ERROR,
                f"The agent is in {self.permission.mode.value} mode, which does not allow "
                f"{capability.value.removeprefix('ALLOW_').lower()} operations. Nothing was "
                "changed.",
            )
            return False
        if not self.executor.registry.has(tool):
            self._refuse(
                outcome,
                FailureKind.TOOL_NOT_FOUND,
                "The connected Salesforce MCP server does not currently expose this record "
                "operation. Nothing was changed.",
            )
            return False
        return True

    async def _schema(self, run: _Run, api_name: str) -> ObjectSchema | None:
        described = await self._describe(run, api_name)
        if described is None:
            self._refuse(
                run.outcome,
                FailureKind.SCHEMA_ERROR,
                f"Salesforce did not return a schema for {api_name}; the object may not exist "
                "or may not be accessible to you. Nothing was changed.",
            )
            return None
        return described[0]

    def _fields_from_text(
        self, schema: ObjectSchema, text: str
    ) -> tuple[dict[str, JsonValue], list[str]]:
        """ "phone 555 and industry Energy" -> {Phone: "555", Industry: "Energy"}."""
        body: dict[str, JsonValue] = {}
        problems: list[str] = []
        for part in re.split(r"\s*,\s*|\s+and\s+", text.strip()):
            part = re.sub(r"^(?:a|an|the|its|their)\s+", "", part.strip(), flags=re.I)
            words = part.replace("=", " ").replace(":", " ").split()
            matched = False
            for size in range(min(4, len(words) - 1), 0, -1):
                phrase, raw = " ".join(words[:size]), " ".join(words[size:])
                raw = re.sub(r"^(?:of|as|is|to)\s+", "", raw, flags=re.I)
                fields = resolve_field(schema, phrase)
                if len(fields) == 1 and raw:
                    field = fields[0]
                    try:
                        body[field.api_name] = coerce(field, raw)
                    except FieldValueError as error:
                        problems.append(str(error))
                    matched = True
                    break
            if not matched and part.strip():
                problems.append(f"'{part.strip()}' does not name a {schema.api_name} field.")
        return body, problems

    async def _plan_create(self, run: _Run, routed: RoutedIntent) -> ActionPlan | None:
        outcome = run.outcome
        api_name = routed.object or ""
        if not self._available(outcome, CREATE_TOOL, Capability.ALLOW_CREATE):
            return None
        schema = await self._schema(run, api_name)
        if schema is None:
            return None
        body: dict[str, JsonValue] = {}
        early_warnings: list[str] = []
        name = (routed.entity or "").strip()
        if name:
            if schema.api_name in PERSON_OBJECTS:
                parts = name.split()
                if len(parts) > 1 and schema.field("FirstName"):
                    body["FirstName"] = " ".join(parts[:-1])
                body["LastName"] = parts[-1]
            elif schema.api_name == "Task" and schema.field("Subject"):
                task, task_warnings = await self._task_details(run, name)
                body.update(task)
                early_warnings.extend(task_warnings)
            elif schema.api_name in SUBJECT_OBJECTS and schema.field("Subject"):
                about = re.search(r"\babout\s+(.+)$", name, re.I)
                body["Subject"] = about.group(1) if about else name
            elif schema.field("Name"):
                body["Name"] = name
        problems: list[str] = []
        if routed.action and routed.action.fields_text:
            extra, problems = self._fields_from_text(schema, routed.action.fields_text)
            body.update(extra)
        for key in list(body):
            field = schema.field(key)
            if field is None or key.lower() in _READ_ONLY_FIELDS:
                problems.append(f"{key} cannot be set on {schema.api_name}.")
                body.pop(key, None)
        missing = [
            item
            for item in schema.fields
            if item.required and item.api_name not in body and item.api_name.lower() != "id"
        ]
        if missing or problems:
            needs = ", ".join(f"{m.label or m.api_name} ({m.api_name})" for m in missing)
            detail = " ".join(problems)
            self._refuse(
                outcome,
                FailureKind.VALIDATION_ERROR,
                (
                    f"Salesforce requires {needs} to create a {schema.label or api_name}. "
                    if needs
                    else ""
                )
                + detail
                + " Nothing was created. Try, for example: "
                f'"Create a {schema.label or api_name} named Example with <field> <value>".',
                ask=True,
            )
            return None
        warnings: list[str] = list(early_warnings)
        title = _title_field(schema)
        title_value = body.get(title) if title else None
        if title and isinstance(title_value, str):
            existing = await self._query(
                run,
                f"SELECT Id, {title} FROM {schema.api_name} WHERE {title} = "
                f"{soql_string(title_value)} ORDER BY CreatedDate DESC LIMIT 5",
                f"existing {schema.api_name} named {title_value}",
            )
            if existing and existing[0].records:
                ids = ", ".join(str(r.get("Id")) for r in existing[0].records)
                warnings.append(
                    f"{len(existing[0].records)} {_plural(schema)} named '{title_value}' "
                    f"already exist ({ids}). Confirming creates another one."
                )
        label = schema.label or schema.api_name
        return self._make_plan(
            intent=ActionIntent.CREATE_RECORD,
            schema=schema,
            operation="create",
            risk=ActionRisk.WRITE,
            calls=(
                PlannedCall(
                    tool=CREATE_TOOL,
                    arguments={"sobject-name": schema.api_name, "body": body},
                    purpose=f"Create the {label}",
                ),
            ),
            changes=body,
            target_name=str(title_value) if title_value else None,
            preview=ActionPreview(
                action=f"Create {label}",
                target=f"New {label}" + (f" '{title_value}'" if title_value else ""),
                changes=tuple(self._change_lines(schema, body)),
                risk=ActionRisk.WRITE,
                impact=f"Creates one {label} record in your Salesforce org.",
                warnings=tuple(warnings),
                confirm_label="Create",
            ),
            steps=(
                "get_object_schema",
                "validate_fields",
                "duplicate_check",
                "create_record",
                "verify_record",
            ),
        )

    async def _task_details(self, run: _Run, text: str) -> tuple[dict[str, JsonValue], list[str]]:
        """ "for John tomorrow" -> WhoId (one matching Contact/Lead), ActivityDate, Subject."""
        body: dict[str, JsonValue] = {}
        warnings: list[str] = []
        rest = text.strip()
        when = re.search(r"\b(today|tomorrow|yesterday|on (\d{4}-\d{2}-\d{2}))\b", rest, re.I)
        if when:
            word = when.group(1).lower()
            offsets = {"today": 0, "tomorrow": 1, "yesterday": -1}
            body["ActivityDate"] = (
                when.group(2)
                if when.group(2)
                else (date.today() + timedelta(days=offsets[word])).isoformat()
            )
            rest = (rest[: when.start()] + rest[when.end() :]).strip()
        about = re.search(r"\babout\s+(.+)$", rest, re.I)
        subject = about.group(1).strip() if about else ""
        if about:
            rest = rest[: about.start()].strip()
        person = re.search(
            r"\b(?:for|with|to call|to email|call|email)\s+"
            r"([A-Z][\w'.-]*(?:\s+[A-Z][\w'.-]*){0,2})",
            rest,
        )
        if person:
            who = person.group(1).strip()
            matches: list[tuple[str, str]] = []
            for sobject in ("Contact", "Lead"):
                field = "Name" if " " in who else "FirstName"
                found = await self._query(
                    run,
                    f"SELECT Id, Name FROM {sobject} WHERE {field} = {soql_string(who)} LIMIT 3",
                    f"{sobject} named {who}",
                )
                for row in found[0].records if found else ():
                    matches.append((str(row.get("Id")), str(row.get("Name"))))
            if len(matches) == 1 and valid_id(matches[0][0]):
                body["WhoId"] = matches[0][0]
                subject = subject or f"Follow up with {matches[0][1]}"
            elif len(matches) > 1:
                names = ", ".join(name for _, name in matches[:5])
                warnings.append(
                    f"Several people match '{who}' ({names}); the task is not linked to anyone. "
                    "Name the person fully to link it."
                )
            else:
                warnings.append(
                    f"No Contact or Lead named '{who}' was found; the task is not linked."
                )
            subject = subject or f"Follow up with {who}"
        body["Subject"] = (subject or rest or "Follow up")[:255]
        return body, warnings

    async def _plan_update(
        self, run: _Run, routed: RoutedIntent, focus: ConversationFocus
    ) -> ActionPlan | None:
        outcome = run.outcome
        if not self._available(outcome, UPDATE_TOOL, Capability.ALLOW_UPDATE):
            return None
        action = routed.action
        assert action is not None
        text = action.fields_text or ""
        value_text = action.value or ""
        target: tuple[ObjectSchema, str, str] | None = None
        phrase = ""
        if action.uses_context:
            phrase = re.sub(
                r"^(?:its|it's|it|this record's|that record's|this|that)\s+", "", text, flags=re.I
            )
            target = await self._context_target(run, focus)
        else:
            for candidate_target, candidate_phrase in _split_target(text):
                if not candidate_target:
                    continue
                target = await self._named_target(run, candidate_target, routed.object, focus)
                if target is not None:
                    phrase = candidate_phrase
                    break
                if outcome.failure in {FailureKind.AMBIGUOUS_TARGET}:
                    return None
        if target is None:
            if not outcome.lead:
                self._refuse(
                    outcome,
                    FailureKind.RECORD_NOT_FOUND,
                    "I couldn't find the record to update. Name it exactly, for example "
                    '"Update Acme Technologies phone to 5551234". Nothing was changed.',
                    ask=True,
                )
            return None
        schema, record_id, record_name = target
        fields = resolve_field(schema, phrase)
        writable = [f for f in fields if f.api_name.lower() not in _READ_ONLY_FIELDS]
        if len(writable) != 1:
            options = ", ".join(f"{f.label} ({f.api_name})" for f in writable[:6])
            self._refuse(
                outcome,
                FailureKind.VALIDATION_ERROR,
                (
                    f"'{phrase}' matches several {schema.api_name} fields: {options}. Which one?"
                    if writable
                    else f"{schema.label or schema.api_name} has no field matching '{phrase}'."
                )
                + " Nothing was changed.",
                ask=True,
            )
            return None
        field = writable[0]
        try:
            value = coerce(field, value_text)
        except FieldValueError as error:
            self._refuse(
                outcome, FailureKind.VALIDATION_ERROR, f"{error} Nothing was changed.", ask=True
            )
            return None
        before = "withheld: personal data" if sensitive_key(field.api_name) else None
        if before is None and (field.type or "").lower() not in _FILTER_UNSAFE_TYPES | {"textarea"}:
            current = await self._query(
                run,
                f"SELECT Id, {field.api_name} FROM {schema.api_name} WHERE Id = "
                f"{soql_string(record_id)} LIMIT 1",
                f"current {field.api_name}",
            )
            if current and current[0].records:
                shown = current[0].records[0].get(field.api_name)
                before = "empty" if shown in (None, "") else str(shown)
        label = schema.label or schema.api_name
        change = f"{field.label or field.api_name} → {value}" + (
            f" (current value {before})" if before else ""
        )
        return self._make_plan(
            intent=ActionIntent.UPDATE_RECORD,
            schema=schema,
            operation="update",
            risk=ActionRisk.WRITE,
            calls=(
                PlannedCall(
                    tool=UPDATE_TOOL,
                    arguments={
                        "sobject-name": schema.api_name,
                        "id": record_id,
                        "body": {field.api_name: value},
                    },
                    purpose=f"Update {field.api_name} on {record_name}",
                ),
            ),
            changes={field.api_name: value},
            target_id=record_id,
            target_name=record_name,
            preview=ActionPreview(
                action=f"Update {label}",
                target=f"{record_name} ({record_id})",
                changes=(change,),
                risk=ActionRisk.WRITE,
                impact=f"Changes one field on one {label} record.",
                confirm_label="Update",
            ),
            steps=("resolve_record", "validate_field", "update_record", "verify_value"),
        )

    async def _plan_delete(
        self, run: _Run, routed: RoutedIntent, focus: ConversationFocus
    ) -> ActionPlan | None:
        outcome = run.outcome
        if not self._available(outcome, DELETE_TOOL, Capability.ALLOW_DELETE):
            return None
        action = routed.action
        if action is not None and action.uses_context:
            target = await self._context_target(run, focus)
        elif routed.entity:
            target = await self._named_target(run, routed.entity, routed.object, focus)
        else:
            self._refuse(
                outcome,
                FailureKind.AMBIGUOUS_TARGET,
                "Which record should I delete? Name it exactly, for example "
                '"Delete the Account called Demo Company". Nothing was deleted.',
                ask=True,
            )
            return None
        if target is None:
            return None
        schema, record_id, record_name = target
        label = schema.label or schema.api_name
        return self._make_plan(
            intent=ActionIntent.DELETE_RECORD,
            schema=schema,
            operation="delete",
            risk=ActionRisk.DESTRUCTIVE,
            calls=(
                PlannedCall(
                    tool=DELETE_TOOL,
                    arguments={"sobject-name": schema.api_name, "id": record_id},
                    purpose=f"Delete {record_name}",
                ),
            ),
            changes={},
            target_id=record_id,
            target_name=record_name,
            preview=ActionPreview(
                action=f"DELETE {label}",
                target=f"{record_name} ({record_id})",
                risk=ActionRisk.DESTRUCTIVE,
                impact=(
                    "This will remove the record from active Salesforce data and place it in "
                    "the Recycle Bin."
                ),
                confirm_label="Delete",
            ),
            steps=("resolve_record", "confirm", "delete_record", "verify_deleted"),
        )

    def _make_plan(
        self,
        *,
        intent: ActionIntent,
        schema: ObjectSchema,
        operation: str,
        risk: ActionRisk,
        calls: tuple[PlannedCall, ...],
        changes: dict[str, JsonValue],
        preview: ActionPreview,
        steps: tuple[str, ...],
        target_id: str | None = None,
        target_name: str | None = None,
    ) -> ActionPlan:
        return ActionPlan(
            intent=intent,
            server="sobject-all",
            object=schema.api_name,
            operation=operation,
            risk=risk,
            requires_confirmation=self.permission.requires_confirmation(risk),
            target_id=target_id,
            target_name=target_name,
            changes=changes,
            steps=steps,
            calls=calls,
            preview=preview,
        )

    @staticmethod
    def _change_lines(schema: ObjectSchema, body: dict[str, JsonValue]) -> list[str]:
        return [
            f"{(schema.field(key) or FieldInfo(api_name=key)).label or key} = {value}"
            for key, value in body.items()
        ]

    # --- targets ------------------------------------------------------------------

    async def _context_target(
        self, run: _Run, focus: ConversationFocus
    ) -> tuple[ObjectSchema, str, str] | None:
        if len(focus.last_record_ids) != 1 or not focus.last_entity_object:
            self._refuse(
                run.outcome,
                FailureKind.AMBIGUOUS_TARGET,
                'I\'m not sure which record "it" refers to. Name the record exactly. '
                "Nothing was changed.",
                ask=True,
            )
            return None
        schema = await self._schema(run, focus.last_entity_object)
        if schema is None:
            return None
        return schema, focus.last_record_ids[0], focus.last_entity or focus.last_record_ids[0]

    async def _named_target(
        self,
        run: _Run,
        name: str,
        object_hint: str | None,
        focus: ConversationFocus,
    ) -> tuple[ObjectSchema, str, str] | None:
        outcome = run.outcome
        # The record this conversation just worked with, by the same name.
        if (
            focus.last_entity
            and focus.last_entity.lower() == name.lower()
            and len(focus.last_record_ids) == 1
            and focus.last_entity_object
            and (object_hint is None or object_hint == focus.last_entity_object)
        ):
            schema = await self._schema(run, focus.last_entity_object)
            return (schema, focus.last_record_ids[0], focus.last_entity) if schema else None
        recent = [o for o in (focus.last_entity_object, focus.last_object) if o]
        searchable = list(dict.fromkeys([*recent, *self.custom_objects[:5], *LOOKUP_OBJECTS]))[:8]
        objects = [object_hint] if object_hint else searchable
        exact: list[tuple[str, dict[str, Scalar]]] = []
        near: list[tuple[str, dict[str, Scalar]]] = []
        if object_hint is None:
            returning = ", ".join(f"{o}(Id, Name)" for o in searchable)
            searched = await self._call(
                run,
                SEARCH_TOOL,
                f"FIND {{{sosl_term(name)}}} IN NAME FIELDS RETURNING {returning} LIMIT 20",
                f"records named {name}",
            )
            if searched is not None:
                raw = self._parsed(searched).get("result")
                rows = QueryResult.model_validate(raw).records if isinstance(raw, dict) else ()
                for row in rows:
                    kind = str(row.get("__type") or "")
                    target = (kind, dict(row))
                    (exact if str(row.get("Name", "")).lower() == name.lower() else near).append(
                        target
                    )
        if not exact:
            # Search indexing lags new records; exact SOQL is authoritative.
            for api in objects:
                schema = await self._schema(run, api)
                title = _title_field(schema) if schema else None
                if schema is None or title is None:
                    continue
                found = await self._query(
                    run,
                    f"SELECT Id, {title} FROM {schema.api_name} WHERE {title} = "
                    f"{soql_string(name)} LIMIT 5",
                    f"{schema.api_name} named {name}",
                )
                for row in found[0].records if found else ():
                    exact.append((schema.api_name, {**row, "Name": row.get(title)}))
                if exact:
                    break
        if len(exact) == 1:
            kind, row = exact[0]
            schema = await self._schema(run, kind)
            if schema is None or not valid_id(row.get("Id")):
                return None
            outcome.failure = None
            outcome.lead = ""
            return schema, str(row["Id"]), str(row.get("Name") or name)
        if len(exact) > 1:
            listing = "; ".join(f"{k} {r.get('Name')} ({r.get('Id')})" for k, r in exact[:8])
            self._refuse(
                outcome,
                FailureKind.AMBIGUOUS_TARGET,
                f"{len(exact)} records are named '{name}': {listing}. Which one? "
                "Nothing was changed.",
                ask=True,
            )
            return None
        suggestion = (
            " Did you mean: " + "; ".join(f"{k} {r.get('Name')}" for k, r in near[:5]) + "?"
            if near
            else ""
        )
        self._refuse(
            outcome,
            FailureKind.RECORD_NOT_FOUND,
            f"Salesforce returned no record named '{name}'.{suggestion} Nothing was changed.",
            ask=bool(near),
        )
        return None

    # --- execution and verification --------------------------------------------------

    async def execute(
        self,
        plan: ActionPlan,
        context: TenantContext,
        connection: ConnectionRecord,
        request_id: UUID,
        focus: ConversationFocus,
    ) -> WorkflowOutcome:
        intent = {
            ActionIntent.CREATE_RECORD: Intent.SALESFORCE_CREATE_RECORD,
            ActionIntent.UPDATE_RECORD: Intent.SALESFORCE_UPDATE_RECORD,
            ActionIntent.DELETE_RECORD: Intent.SALESFORCE_DELETE_RECORD,
        }.get(plan.intent, Intent.SALESFORCE_PLATFORM_ACTION)
        outcome = WorkflowOutcome(intent=intent, workflow="record_action")
        outcome.summarize = False
        run = _Run(context, connection, request_id, ExecutionBudget(4, 8), outcome)
        schema = await self._schema(run, plan.object or "")
        if schema is None:
            return outcome
        call = plan.calls[0]
        result = await self._mutate(run, call, plan.action_id)
        if result is None:
            return outcome
        parsed = self._parsed(result)
        label = schema.label or schema.api_name
        if plan.intent is ActionIntent.CREATE_RECORD:
            new_id = parsed.get("id")
            if not valid_id(new_id):
                outcome.failure = FailureKind.VERIFICATION_FAILED
                outcome.status = "partial"
                outcome.lead = (
                    f"Salesforce accepted the create but returned no record Id, so the new "
                    f"{label} could not be verified."
                )
                return outcome
            await self._verify(run, schema, str(new_id), plan.changes, created=True)
            if outcome.status == "complete":
                name = plan.target_name or str(new_id)
                outcome.lead = f"{label} created successfully."
                outcome.body = (
                    f"**Name:** {name}\n\n**Record ID:** `{new_id}`\n\n"
                    + "".join(
                        f"**{line}**\n\n"
                        for line in self._change_lines(
                            schema, {k: v for k, v in plan.changes.items() if k not in {"Name"}}
                        )
                    )
                    + "_Verified from Salesforce: the new record was read back after creation._"
                )
                outcome.focus = ConversationFocus(
                    last_intent=intent,
                    last_object=schema.api_name,
                    last_entity=name,
                    last_entity_object=schema.api_name,
                    last_record_ids=(str(new_id),),
                    last_entities=(name,),
                    last_action="create",
                )
        elif plan.intent is ActionIntent.UPDATE_RECORD:
            target = plan.target_id or ""
            await self._verify(run, schema, target, plan.changes, created=False)
            if outcome.status == "complete":
                outcome.lead = f"Updated {plan.target_name}."
                outcome.body = (
                    "".join(f"**{line}**\n\n" for line in self._change_lines(schema, plan.changes))
                    + "_Verified from Salesforce: the record now has this value._"
                )
                outcome.focus = self._keep_focus(focus, plan, schema, "update")
        else:
            target = plan.target_id or ""
            gone = await self._query(
                run,
                f"SELECT Id FROM {schema.api_name} WHERE Id = {soql_string(target)} LIMIT 1",
                "deletion check",
            )
            if gone is None:
                outcome.failure = FailureKind.VERIFICATION_FAILED
                outcome.status = "partial"
                outcome.lead = (
                    f"Salesforce accepted the delete, but the follow-up check could not run, "
                    f"so the deletion of {plan.target_name} is unverified."
                )
            elif gone[0].records:
                outcome.failure = FailureKind.VERIFICATION_FAILED
                outcome.status = "unavailable"
                outcome.lead = (
                    f"{plan.target_name} is still returned by Salesforce; it was not deleted."
                )
            else:
                outcome.lead = f"{label} deleted successfully."
                outcome.body = (
                    f"**Deleted:** {plan.target_name} (`{target}`)\n\n"
                    "_Verified from Salesforce: the record is no longer returned as active data. "
                    "It is in the Recycle Bin._"
                )
                outcome.claims.append(
                    (
                        f"{label} {plan.target_name} ({target}) is no longer returned "
                        "by Salesforce.",
                        self._cite(gone[1]),
                    )
                )
                outcome.focus = ConversationFocus(
                    last_intent=intent, last_object=schema.api_name, last_action="delete"
                )
        return outcome

    async def _mutate(self, run: _Run, call: PlannedCall, action_id: UUID) -> ToolResult | None:
        outcome = run.outcome
        started = perf_counter()
        try:
            result = await self.executor.execute(
                run.context,
                call.tool,
                call.arguments,
                run.budget,
                connection_id=run.connection.connection_id,
                request_id=run.request_id,
                confirmation=action_id,
            )
        except ToolValidationError:
            self._refuse(
                outcome,
                FailureKind.VALIDATION_ERROR,
                "The change was rejected by the agent's validation before reaching Salesforce. "
                "Nothing was changed.",
            )
            return None
        elapsed = (perf_counter() - started) * 1000
        definition = self.executor.registry.get(call.tool).definition
        outcome.tool_ms += elapsed
        outcome.mcp_ms += elapsed
        outcome.traces.append(
            ToolTrace(
                tool=call.tool,
                mcp_server=definition.mcp_server,
                mcp_tool=definition.mcp_tool_name,
                duration_ms=result.metadata.duration_ms,
                arguments={"action": call.purpose[:120]},
                status=result.status.value,
            )
        )
        if result.succeeded:
            return result
        parsed = self._parsed(result)
        errors = str(parsed.get("errors") or "")
        failure = result.metadata.failure
        if failure == FailureKind.CONFIRMATION_REQUIRED.value:
            self._refuse(
                outcome,
                FailureKind.CONFIRMATION_REQUIRED,
                "This change needs your confirmation first. Nothing was changed.",
            )
        elif re.search(r"INSUFFICIENT_ACCESS|NOT_ALLOWED|CANNOT_(?:INSERT|UPDATE|DELETE)", errors):
            self._refuse(
                outcome,
                FailureKind.AUTHORIZATION_ERROR,
                "Salesforce denied the change for your user: "
                + redact_text(_error_message(errors)),
            )
        elif re.search(
            r"REQUIRED_FIELD_MISSING|FIELD_CUSTOM_VALIDATION|INVALID_FIELD|STRING_TOO_LONG"
            r"|INVALID_TYPE|RESTRICTED_PICKLIST|DUPLICATE|FIELD_INTEGRITY|MALFORMED",
            errors,
        ):
            self._refuse(
                outcome,
                FailureKind.VALIDATION_ERROR,
                "Salesforce rejected the change: " + redact_text(_error_message(errors)),
            )
        elif re.search(r"ENTITY_IS_DELETED|NOT_FOUND|INVALID_CROSS_REFERENCE_KEY", errors):
            self._refuse(
                outcome,
                FailureKind.RECORD_NOT_FOUND,
                "Salesforce could not find that record anymore: "
                + redact_text(_error_message(errors)),
            )
        elif failure in {FailureKind.MCP_TRANSPORT_FAILURE.value, FailureKind.MCP_TIMEOUT.value}:
            self._refuse(
                outcome,
                FailureKind(failure),
                "The Salesforce connection dropped while sending the change, so its outcome is "
                "unknown. It was not resent automatically, to avoid a duplicate. Check the "
                "record before retrying.",
            )
        else:
            self._refuse(
                outcome,
                FailureKind.TOOL_FAILURE,
                "Salesforce did not complete the change"
                + (": " + redact_text(_error_message(errors)) if errors else ".")
                + " Nothing was verified as changed.",
            )
        return None

    async def _verify(
        self,
        run: _Run,
        schema: ObjectSchema,
        record_id: str,
        values: dict[str, JsonValue],
        *,
        created: bool,
    ) -> None:
        """Filter on the Id and the requested values: one row back proves them."""
        outcome = run.outcome
        checkable = {
            key: value
            for key, value in values.items()
            if (field := schema.field(key)) is not None
            and (field.type or "").lower() not in _FILTER_UNSAFE_TYPES
            and value is not None
        }
        conditions = [f"Id = {soql_string(record_id)}"] + [
            f"{key} = {literal(schema.field(key), value)}"  # type: ignore[arg-type]
            for key, value in checkable.items()
        ]
        verified = await self._query(
            run,
            f"SELECT Id FROM {schema.api_name} WHERE {' AND '.join(conditions)} LIMIT 1",
            "verification read",
        )
        label = schema.label or schema.api_name
        if verified is None:
            outcome.failure = FailureKind.VERIFICATION_FAILED
            outcome.status = "partial"
            outcome.lead = (
                f"Salesforce accepted the change, but the verification read failed, so the "
                f"{label} change is unverified."
            )
            return
        rows, result = verified
        if not rows.records:
            outcome.failure = FailureKind.VERIFICATION_FAILED
            outcome.status = "unavailable"
            outcome.lead = (
                f"Salesforce accepted the request, but reading the {label} back did not show "
                "the requested values. The change is not verified."
            )
            return
        outcome.status = "complete"
        unchecked = sorted(set(values) - set(checkable))
        claim = (
            f"{label} {record_id} {'exists' if created else 'now has'} "
            + ", ".join(f"{k} = {v}" for k, v in checkable.items())
            + " (verified by a Salesforce read)."
        )
        outcome.claims.append((claim, self._cite(result)))
        if unchecked:
            outcome.limitations.append(
                "Not filterable, so verified only by Salesforce's success response: "
                + ", ".join(unchecked)
                + "."
            )

    @staticmethod
    def _keep_focus(
        previous: ConversationFocus, plan: ActionPlan, schema: ObjectSchema, action: str
    ) -> ConversationFocus:
        return ConversationFocus(
            last_intent=previous.last_intent,
            last_object=schema.api_name,
            last_entity=plan.target_name,
            last_entity_object=schema.api_name,
            last_record_ids=(plan.target_id,) if plan.target_id else (),
            last_entities=(plan.target_name,) if plan.target_name else (),
            last_action=action,
        )


def _split_target(text: str) -> list[tuple[str, str]]:
    """Candidate (target, field phrase) splits of "<target> <field phrase>"."""
    possessive = re.match(r"^(?P<target>.+?)(?:'s|’s|')\s+(?P<field>.+)$", text)
    if possessive:
        return [(possessive.group("target").strip(), possessive.group("field").strip())]
    of = re.match(r"^(?:the\s+)?(?P<field>.+?)\s+(?:of|for|on)\s+(?P<target>.+)$", text, re.I)
    if of:
        return [(of.group("target").strip(), of.group("field").strip())]
    words = text.split()
    splits = []
    # "Acme phone number" -> try "phone number" first; "Demo Test phone" -> "phone"
    # first, so a record name ending in an ordinary word is not cut short.
    two_word = len(words) > 2 and (
        words[-2].lower() in _FIELD_MODIFIERS or bool(_FIELD_WORDS.search(words[-2]))
    )
    for size in (2, 1, 3) if two_word else (1, 2, 3):
        if size < len(words):
            target, phrase = " ".join(words[:-size]), " ".join(words[-size:])
            if _FIELD_WORDS.search(phrase):
                splits.append((target, phrase))
    return splits or ([(" ".join(words[:-1]), words[-1])] if len(words) > 1 else [])


def _error_message(errors: str) -> str:
    match = re.search(r'"message"\s*:\s*"([^"]+)"', errors)
    return (match.group(1) if match else errors)[:300]
