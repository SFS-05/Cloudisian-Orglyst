"""Custom objects and fields: plan, preview, confirm, execute, verify, refresh.

The plan is built from the user's words (metadata_intents) and checked against
the org before anything is shown: does the object exist, which custom fields
does it already have, does a lookup's target exist. The preview lists every
step. After confirmation the steps run in order and each is verified by reading
Salesforce back; the first failure stops the run and the answer says exactly
which step failed and what had already been created. Afterwards the schema
cache and the object vocabulary are refreshed, so the next question sees the
new object and fields without a restart.
"""

import re
from time import perf_counter
from uuid import UUID

from pydantic import JsonValue

from app.agent.actions import ActionIntent, ActionPlan, ActionPreview, PlannedCall
from app.agent.answers import ToolTrace
from app.agent.guardrails import ExecutionBudget
from app.agent.intent import ConversationFocus, Intent, RoutedIntent, _object_for
from app.agent.metadata_intents import FieldRequest, label_of, plural
from app.agent.metadata_intents import api_name as to_api_name
from app.agent.policy import ActionRisk, AgentPermissionPolicy, Capability
from app.agent.record_actions import PlanResult
from app.agent.tool_executor import ToolExecutor
from app.agent.workflows import SalesforceWorkflows, SchemaCache, WorkflowOutcome, _Run
from app.common.errors import FailureKind, ResourceLimitError, ToolValidationError
from app.salesforce.connection_models import ConnectionRecord
from app.salesforce.metadata_tools import (
    CAPABILITY_TOOL,
    CREATE_FIELD_TOOL,
    CREATE_OBJECT_TOOL,
    FIELD_TOOL,
    GRANT_TOOL,
    LOOKUP_TOOL,
)
from app.security.secrets import redact_text
from app.security.tenant import TenantContext
from app.tools.base import ToolResult

STANDARD_OBJECTS = frozenset(
    {
        "Account",
        "Contact",
        "Lead",
        "Opportunity",
        "Case",
        "Campaign",
        "Contract",
        "Asset",
        "Product2",
        "Order",
        "Task",
        "Event",
        "User",
    }
)


def _type_line(field: FieldRequest) -> str:
    detail = field.type
    if field.type == "Picklist":
        detail += ": " + ", ".join(field.picklist_values)
        if field.default_values:
            detail += " (default values; say different ones to change them)"
    elif field.type == "Lookup":
        detail += f" → {field.reference_to}"
    if field.inferred_type:
        detail += " (type inferred from the name)"
    return detail


class MetadataActions(SalesforceWorkflows):
    def __init__(
        self,
        executor: ToolExecutor,
        schemas: SchemaCache,
        permission: AgentPermissionPolicy,
        vocabulary: dict[str, str] | None = None,
    ) -> None:
        super().__init__(executor, schemas)
        self.permission = permission
        self.vocabulary = vocabulary or {}

    # --- planning -------------------------------------------------------------------

    def _ask(self, outcome: WorkflowOutcome, message: str) -> PlanResult:
        outcome.status = "clarification"
        outcome.failure = FailureKind.VALIDATION_ERROR
        outcome.lead = message
        return PlanResult(None, outcome)

    def _refuse(self, outcome: WorkflowOutcome, failure: FailureKind, message: str) -> PlanResult:
        outcome.status = "unavailable"
        outcome.failure = failure
        outcome.lead = message
        return PlanResult(None, outcome)

    def _resolve_object(self, word: str | None) -> str | None:
        if not word:
            return None
        if word.endswith("__c"):
            return word
        api = _object_for(word, self.vocabulary)
        if api:
            return api
        return to_api_name(label_of(word))

    async def _lookup(self, run: _Run, api: str) -> dict[str, JsonValue] | None:
        result = await self._call_with(run, LOOKUP_TOOL, {"object": api}, f"{api} metadata")
        if result is None:
            return None
        parsed = self._parsed(result)
        return parsed if isinstance(parsed, dict) else None

    async def plan(
        self,
        routed: RoutedIntent,
        context: TenantContext,
        connection: ConnectionRecord,
        request_id: UUID,
        focus: ConversationFocus,
    ) -> PlanResult:
        outcome = WorkflowOutcome(intent=Intent.SALESFORCE_METADATA_CREATE, workflow="metadata")
        outcome.summarize = False
        request = routed.metadata
        if request is None:
            return self._ask(outcome, "Tell me which custom object or field to create.")
        if not self.permission.allows(Capability.ALLOW_METADATA):
            return self._refuse(
                outcome,
                FailureKind.AUTHORIZATION_ERROR,
                f"The agent is in {self.permission.mode.value} mode, which does not allow "
                "metadata changes (custom objects and fields). Nothing was changed.",
            )
        needed = [LOOKUP_TOOL, FIELD_TOOL, GRANT_TOOL, CAPABILITY_TOOL, CREATE_FIELD_TOOL] + (
            [CREATE_OBJECT_TOOL] if request.kind == "CREATE_OBJECT" else []
        )
        if not all(self.executor.registry.has(name) for name in needed):
            return self._refuse(
                outcome,
                FailureKind.PLATFORM_ACTION_UNAVAILABLE,
                "Custom-object and custom-field changes need the Salesforce platform MCP server "
                "(Headless 360), which is not connected right now. Nothing was changed.",
            )
        if request.kind == "CREATE_OBJECT" and not request.object_word:
            return self._ask(
                outcome,
                "What should the new custom object be called? For example: "
                "'Create a custom object called Project with Budget currency and Status picklist'.",
            )
        if request.problems:
            return self._ask(outcome, " ".join(request.problems) + " Nothing was changed.")
        run = _Run(context, connection, request_id, ExecutionBudget(4, 16), outcome)
        try:
            if request.kind == "CREATE_OBJECT":
                return await self._plan_object(run, request.object_word or "", request.fields)
            return await self._plan_fields(run, routed.object, request.fields, created=False)
        except ResourceLimitError:
            return self._refuse(
                outcome,
                FailureKind.TOOL_FAILURE,
                "Planning this change needed more Salesforce reads than allowed. "
                "Nothing was changed.",
            )

    async def _plan_object(self, run: _Run, word: str, fields: list[FieldRequest]) -> PlanResult:
        outcome = run.outcome
        label = label_of(word)
        api = word if word.endswith("__c") else to_api_name(label)
        found = await self._lookup(run, api)
        if found is None:
            return self._refuse(
                outcome,
                FailureKind.PLATFORM_ACTION_UNAVAILABLE,
                f"Salesforce could not be asked whether {api} exists, so nothing was planned "
                "or changed.",
            )
        if found.get("exists"):
            if fields:
                outcome.limitations.append(
                    f"{api} already exists; only the new fields are planned."
                )
                return await self._plan_fields(run, api, fields, created=False)
            outcome.status = "complete"
            outcome.lead = (
                f"The custom object {api} already exists in your org. Nothing was changed."
            )
            outcome.body = (
                "Ask me to add fields to it, for example 'Add a Priority picklist to it'."
            )
            return PlanResult(None, outcome)
        capabilities = await self._capabilities(run)
        if capabilities.get("object_createable") is not True:
            return self._object_unavailable(outcome, label, api, fields)
        return await self._plan_fields(run, api, fields, created=True, label=label)

    async def _capabilities(self, run: _Run) -> dict[str, JsonValue]:
        """What Salesforce lets this connection create (cached per connection)."""
        connection_id = run.connection.connection_id
        cached = self.schemas.metadata_capabilities(connection_id)
        if cached is not None:
            return cached
        result = await self._call_with(run, CAPABILITY_TOOL, {}, "metadata capabilities")
        parsed = self._parsed(result) if result is not None else {}
        found = parsed if isinstance(parsed, dict) else {}
        if found:
            self.schemas.set_metadata_capabilities(connection_id, found)
        return found

    def _object_unavailable(
        self, outcome: WorkflowOutcome, label: str, api: str, fields: list[FieldRequest]
    ) -> PlanResult:
        wanted = ", ".join(
            f"{field.label} {field.type.lower()}"
            if field.type != "Lookup"
            else f"{field.reference_to} lookup"
            for field in fields
        )
        follow_up = (
            f"'Add {wanted} to {label}'" if wanted else f"'Add a Status picklist to {label}'"
        )
        outcome.status = "unavailable"
        outcome.failure = FailureKind.PLATFORM_ACTION_UNAVAILABLE
        outcome.lead = (
            "I can add custom fields to existing objects, but the connected Salesforce MCP "
            "capabilities do not currently expose custom-object creation. Nothing was changed."
        )
        outcome.body = (
            "Salesforce reports the CustomObject type as not creatable through the Tooling "
            "API for this connection (checked just now). The Metadata API, the other way to "
            "create objects, needs the OAuth `api` scope, which this connection was not "
            "granted.\n\n"
            f"To create {label} today: Setup → Object Manager → Create → Custom Object "
            f"(Label: {label}, Plural Label: {plural(label)}, Record Name: {label} Name). "
            f"Then ask me {follow_up}: I will plan the fields, ask you to confirm, create "
            "and verify them, and give you access to them."
        )
        outcome.claims.append(
            (
                "Salesforce's Tooling describe reports CustomObject as not creatable for "
                "this connection.",
                tuple(outcome.evidence),
            )
        )
        return PlanResult(None, outcome)

    async def _plan_fields(
        self,
        run: _Run,
        object_word: str | None,
        fields: list[FieldRequest],
        *,
        created: bool,
        label: str | None = None,
    ) -> PlanResult:
        outcome = run.outcome
        api = self._resolve_object(object_word)
        if api is None:
            return self._ask(
                outcome,
                "Which object should the fields go on? For example: "
                "'Add a Priority picklist to Project'.",
            )
        existing: set[str] = set()
        if not created:
            capabilities = await self._capabilities(run)
            if capabilities.get("field_createable") is not True:
                return self._refuse(
                    outcome,
                    FailureKind.PLATFORM_ACTION_UNAVAILABLE,
                    "The connected Salesforce MCP capabilities do not currently expose "
                    "custom-field creation for this connection. Nothing was changed.",
                )
            if not fields:
                return self._ask(
                    outcome,
                    f"Which field should I add to {api}, and of what type? For example: "
                    "'Add a Priority picklist'.",
                )
            found = await self._lookup(run, api)
            if found is None:
                return self._refuse(
                    outcome,
                    FailureKind.PLATFORM_ACTION_UNAVAILABLE,
                    f"Salesforce could not be asked about {api}, so nothing was planned.",
                )
            if found.get("exists") is False:
                name = label_of(api)
                return self._refuse(
                    outcome,
                    FailureKind.RECORD_NOT_FOUND,
                    f"There is no {api} object in your org. Create it first, for example: "
                    f"'Create a custom object called {name}'. Nothing was changed.",
                )
            listed = found.get("fields")
            if isinstance(listed, list):
                existing = {
                    str(item.get("api_name")).lower() for item in listed if isinstance(item, dict)
                }
        object_label = label or label_of(api)
        planned: list[FieldRequest] = []
        warnings: list[str] = []
        for field in fields:
            if field.api_name.lower() in existing:
                warnings.append(f"{field.api_name} already exists on {api}; skipped.")
                continue
            if field.type == "Lookup":
                target = self._resolve_object(field.reference_to)
                if target is None:
                    return self._ask(outcome, f"Which object should {field.label} look up to?")
                if target not in STANDARD_OBJECTS or target.endswith("__c"):
                    if target.endswith("__c"):
                        seen = await self._lookup(run, target)
                        if not seen or not seen.get("exists"):
                            return self._refuse(
                                outcome,
                                FailureKind.RECORD_NOT_FOUND,
                                f"The lookup target {target} does not exist in your org. "
                                "Nothing was changed.",
                            )
                field.reference_to = target
            if field.inferred_type:
                warnings.append(f"{field.api_name}: type {field.type} was inferred from its name.")
            if field.default_values:
                warnings.append(
                    f"{field.api_name}: default values {', '.join(field.picklist_values)}."
                )
            planned.append(field)
        if not planned and not created:
            outcome.status = "complete"
            outcome.lead = f"Every requested field already exists on {api}. Nothing was changed."
            outcome.limitations.extend(warnings)
            return PlanResult(None, outcome)
        calls: list[PlannedCall] = []
        changes: list[str] = []
        steps: list[str] = []
        if created:
            spec: dict[str, JsonValue] = {
                "api_name": api,
                "label": object_label,
                "plural_label": plural(object_label),
                "name_field_label": f"{object_label} Name",
            }
            calls.append(
                PlannedCall(tool=CREATE_OBJECT_TOOL, arguments=spec, purpose=f"Create {api}")
            )
            changes.append(
                f"{len(changes) + 1}. Create custom object {api} (label {object_label}, "
                f"plural {plural(object_label)}, record name '{object_label} Name')"
            )
            steps.append("create_custom_object")
        relationship = re.sub(r"[^A-Za-z0-9]", "", plural(object_label)) or "Children"
        for field in planned:
            arguments: dict[str, JsonValue] = {
                "object": api,
                "api_name": field.api_name,
                "label": field.label,
                "type": field.type,
            }
            if field.type == "Picklist":
                arguments["picklist_values"] = list(field.picklist_values)
            if field.type == "Lookup":
                arguments["reference_to"] = field.reference_to
                arguments["relationship_name"] = relationship
            calls.append(
                PlannedCall(
                    tool=CREATE_FIELD_TOOL,
                    arguments=arguments,
                    purpose=f"Add {field.api_name} to {api}",
                )
            )
            changes.append(f"{len(changes) + 1}. Add {field.api_name} — {_type_line(field)}")
            steps.append(f"create_field:{field.api_name}")
        grant: dict[str, JsonValue] = {
            "object": api,
            "fields": [field.api_name for field in planned],
            "object_permissions": created,
        }
        calls.append(PlannedCall(tool=GRANT_TOOL, arguments=grant, purpose="Grant access"))
        changes.append(
            f"{len(changes) + 1}. Give you access "
            + ("to the object and its new fields" if created else "to the new fields")
            + " through the permission set 'Inspector AI Access'"
        )
        steps += ["grant_access", "verify_metadata", "refresh_schema"]
        count = len(planned)
        action = (
            f"Create custom object {api}" + (f" with {count} fields" if count else "")
            if created
            else f"Add {count} field{'s' if count != 1 else ''} to {api}"
        )
        plan = ActionPlan(
            intent=ActionIntent.CREATE_METADATA,
            server="headless-360",
            object=api,
            operation="create_metadata",
            risk=ActionRisk.METADATA,
            requires_confirmation=True,
            target_name=object_label,
            changes={"object": api, "created": created, "fields": [f.api_name for f in planned]},
            steps=tuple(steps),
            calls=tuple(calls),
            preview=ActionPreview(
                action=action,
                target=f"{object_label} ({api})",
                changes=tuple(changes),
                risk=ActionRisk.METADATA,
                impact="Changes your org's configuration (metadata). Custom objects and fields "
                "stay until an admin deletes them; deleting records does not remove them.",
                warnings=tuple(warnings),
                confirm_label="Create",
            ),
        )
        outcome.status = "complete"
        return PlanResult(plan, outcome)

    # --- execution --------------------------------------------------------------------

    async def _apply(self, run: _Run, call: PlannedCall, action_id: UUID) -> ToolResult | str:
        """One confirmed step. Returns the result, or why it failed."""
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
            return "the request was rejected by the agent's validation before reaching Salesforce"
        elapsed = (perf_counter() - started) * 1000
        run.outcome.tool_ms += elapsed
        run.outcome.mcp_ms += elapsed
        run.outcome.traces.append(
            ToolTrace(
                tool=call.tool,
                mcp_server="headless-360",
                mcp_tool="dispatch",
                duration_ms=result.metadata.duration_ms,
                arguments={"action": call.purpose[:120]},
                status=result.status.value,
            )
        )
        if result.succeeded:
            return result
        parsed = self._parsed(result)
        detail = parsed.get("errors") if isinstance(parsed, dict) else None
        text = str(detail or " ".join(result.warnings) or "Salesforce did not complete it")
        return redact_text(text)[:900]

    async def execute(
        self,
        plan: ActionPlan,
        context: TenantContext,
        connection: ConnectionRecord,
        request_id: UUID,
        focus: ConversationFocus,
    ) -> WorkflowOutcome:
        outcome = WorkflowOutcome(intent=Intent.SALESFORCE_METADATA_CREATE, workflow="metadata")
        outcome.summarize = False
        run = _Run(context, connection, request_id, ExecutionBudget(6, 60), outcome)
        api = plan.object or ""
        done: list[str] = []
        for index, call in enumerate(plan.calls, 1):
            applied = await self._apply(run, call, plan.action_id)
            if isinstance(applied, str):
                return self._stopped(
                    connection.connection_id, outcome, plan, index, call, applied, done
                )
            verified = await self._verify_step(run, call, applied)
            if verified is not None:
                return self._stopped(
                    connection.connection_id, outcome, plan, index, call, verified, done
                )
            done.append(call.purpose)
        # New metadata must be visible to the next question without a restart.
        self.schemas.invalidate(connection.connection_id, api)
        self.schemas.forget_vocabulary(connection.connection_id)
        described = await self._describe(run, api)
        listed = plan.changes.get("fields")
        field_names = [str(name) for name in listed] if isinstance(listed, list) else []
        visible = {item.api_name.lower() for item in described[0].fields} if described else set()
        missing = [name for name in field_names if name.lower() not in visible]
        outcome.status = "complete"
        created = bool(plan.changes.get("created"))
        outcome.lead = (
            f"Created custom object {api}"
            + (f" with {len(field_names)} fields" if field_names else "")
            + "."
            if created
            else f"Added {len(field_names)} field{'s' if len(field_names) != 1 else ''} to {api}."
        )
        lines = [f"✓ {step}" for step in done]
        outcome.body = (
            "\n".join(f"- {line}" for line in lines)
            + "\n\n_Verified from Salesforce: each object and field was read back after "
            "it was created._"
        )
        if described is None:
            outcome.limitations.append(
                f"{api} exists in the metadata, but its schema was not readable yet; "
                "Salesforce can take a moment to publish new metadata."
            )
        elif missing:
            outcome.limitations.append(
                "Created and verified in metadata, but not yet visible to your user: "
                + ", ".join(missing)
            )
        outcome.claims.append(
            (
                f"{api} and its new fields exist in the org's metadata (verified by reads).",
                tuple(outcome.evidence),
            )
        )
        outcome.focus = ConversationFocus(
            last_intent=Intent.SALESFORCE_METADATA_CREATE,
            last_object=api,
            last_action="metadata",
        )
        return outcome

    async def _verify_step(self, run: _Run, call: PlannedCall, result: ToolResult) -> str | None:
        """None when Salesforce confirms the step; otherwise why not."""
        parsed = self._parsed(result)
        if call.tool == CREATE_OBJECT_TOOL:
            api = str(call.arguments.get("api_name"))
            found = await self._lookup(run, api)
            if not found or not found.get("exists"):
                return f"Salesforce accepted the request, but {api} was not found afterwards"
            return None
        if call.tool == CREATE_FIELD_TOOL:
            new_id = parsed.get("id") if isinstance(parsed, dict) else None
            if not isinstance(new_id, str):
                return "Salesforce returned no Id for the new field"
            read = await self._call_with(run, FIELD_TOOL, {"field_id": new_id}, "new field")
            field = self._parsed(read) if read is not None else {}
            expected = str(call.arguments.get("type"))
            if not isinstance(field, dict) or field.get("type") != expected:
                return (
                    f"the new field {call.arguments.get('api_name')} could not be read back "
                    f"as type {expected}"
                )
            if expected == "Lookup" and field.get("reference_to") not in (
                call.arguments.get("reference_to"),
                [call.arguments.get("reference_to")],
            ):
                return "the lookup's target object could not be verified"
            return None
        return None

    def _stopped(
        self,
        connection_id: UUID,
        outcome: WorkflowOutcome,
        plan: ActionPlan,
        index: int,
        call: PlannedCall,
        reason: str,
        done: list[str],
    ) -> WorkflowOutcome:
        outcome.status = "partial" if done else "unavailable"
        upper = reason.upper()
        outcome.failure = (
            FailureKind.AUTHORIZATION_ERROR
            if "INSUFFICIENT_ACCESS" in upper or "NOT_ALLOWED" in upper or "PERMISSION" in upper
            else FailureKind.VALIDATION_ERROR
            if "DUPLICATE" in upper or "INVALID" in upper or "FIELD_INTEGRITY" in upper
            else FailureKind.VERIFICATION_FAILED
            if "verified" in reason or "not found afterwards" in reason or "read back" in reason
            else FailureKind.TOOL_FAILURE
        )
        outcome.lead = (
            f"The metadata change stopped at step {index} of {len(plan.calls)} "
            f"({call.purpose}): {reason}."
        )
        outcome.body = (
            ("Completed before it:\n" + "\n".join(f"- ✓ {step}" for step in done) + "\n\n")
            if done
            else "Nothing was changed before this step.\n\n"
        ) + "The remaining steps were not run."
        # Earlier steps may have changed the org: never serve a stale schema.
        self.schemas.invalidate(connection_id, plan.object or "")
        self.schemas.forget_vocabulary(connection_id)
        return outcome
