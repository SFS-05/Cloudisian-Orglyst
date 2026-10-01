"""Platform / Setup actions through Salesforce Headless 360.

A different capability from records: custom objects, fields, users, permission
sets, Apex. The flow is Discover -> Describe -> decide. What happens next
depends only on what Salesforce actually returned:

  - Recipes that are guidance only (no executable steps or operations) cannot be
    dispatched: the agent says exactly that. It never builds an API path itself.
  - An executable recipe must be explicitly enabled by the operator
    (AGENT_AGENT_PLATFORM_OPERATIONS) and always needs confirmation.
  - Generic multi-step recipe execution is not implemented in this version, so
    an enabled recipe is reported as available-but-not-executable rather than
    attempted. Nothing is ever reported as done that did not happen.

Headless `dispatch` is a generic API proxy, so it is never offered to the model.
"""

from uuid import UUID

from pydantic import JsonValue

from app.agent.actions import ActionPlan
from app.agent.guardrails import ExecutionBudget
from app.agent.intent import ConversationFocus, Intent, RoutedIntent
from app.agent.policy import AgentPermissionPolicy, Capability
from app.agent.record_actions import PlanResult
from app.agent.tool_executor import ToolExecutor
from app.agent.workflows import SalesforceWorkflows, SchemaCache, WorkflowOutcome, _Run
from app.common.errors import FailureKind
from app.salesforce.connection_models import ConnectionRecord
from app.security.secrets import redact_text
from app.security.tenant import TenantContext

DISCOVER_TOOL, DESCRIBE_TOOL = "sf_discover", "sf_describe"
GOALS = {
    "CREATE_CUSTOM_OBJECT": "create a custom object",
    "CREATE_CUSTOM_FIELD": "create a custom field on an object",
    "ASSIGN_PERMISSION_SET": "assign a permission set to a user",
    "USER_ADMIN": "create or manage a user",
    "DEVELOPMENT": "create Apex code or developer configuration",
    "VALIDATION_RULE": "create a validation rule on an object",
    "PERMISSION_SET": "create a permission set",
    "CONFIGURATION": "change org configuration or deploy metadata",
}
CAPABILITY_NAMES = {
    "CREATE_CUSTOM_OBJECT": "custom-object metadata creation",
    "CREATE_CUSTOM_FIELD": "custom-field metadata creation",
    "ASSIGN_PERMISSION_SET": "permission set assignment",
    "USER_ADMIN": "user administration",
    "DEVELOPMENT": "Apex and developer configuration",
    "VALIDATION_RULE": "validation rule creation",
    "PERMISSION_SET": "permission set creation",
    "CONFIGURATION": "configuration changes and metadata deployment",
}
MANUAL_ROUTE = {
    "CREATE_CUSTOM_OBJECT": "Setup → Object Manager → Create → Custom Object, or deploy the "
    "object metadata with the Salesforce CLI",
    "CREATE_CUSTOM_FIELD": "Setup → Object Manager → the object → Fields & Relationships → New, "
    "or deploy the field metadata with the Salesforce CLI",
    "ASSIGN_PERMISSION_SET": "Setup → Users → the user → Permission Set Assignments",
    "USER_ADMIN": "Setup → Users",
    "DEVELOPMENT": "the Developer Console or the Salesforce CLI",
    "VALIDATION_RULE": "Setup → Object Manager → the object → Validation Rules → New",
    "PERMISSION_SET": "Setup → Permission Sets → New",
    "CONFIGURATION": "Setup, or a metadata deployment with the Salesforce CLI",
}
DESCRIBED_CANDIDATES = 3


def _candidates(data: JsonValue) -> list[dict[str, JsonValue]]:
    """Operation/recipe entries anywhere in a discover response."""
    found: list[dict[str, JsonValue]] = []

    def walk(value: JsonValue, depth: int = 0) -> None:
        if depth > 5 or len(found) >= 10:
            return
        if isinstance(value, dict):
            # Recipes carry sor_id; single API operations carry an operation id.
            key = next(
                (
                    k
                    for k in ("sor_id", "operation_id", "operationId", "id")
                    if isinstance(value.get(k), str)
                ),
                None,
            )
            if key is not None:
                found.append({**value, "id": value[key]})
                return
            for item in value.values():
                walk(item, depth + 1)
        elif isinstance(value, list):
            for item in value:
                walk(item, depth + 1)

    walk(data)
    return found


def executable_steps(described: JsonValue) -> list[str]:
    """API steps ("METHOD path") a described recipe or operation actually offers."""
    if not isinstance(described, dict):
        return []
    nested = described.get("sor")
    recipe = nested if isinstance(nested, dict) else described
    steps: list[str] = []
    raw_steps = recipe.get("steps")
    for step in raw_steps if isinstance(raw_steps, list) else []:
        if isinstance(step, dict):
            api = step.get("api") or " ".join(
                str(step.get(k)) for k in ("method", "path") if step.get(k)
            )
            if isinstance(api, str) and api.strip():
                steps.append(redact_text(api.strip())[:200])
    path, method = described.get("path"), described.get("method")
    if isinstance(path, str) and isinstance(method, str):
        steps.append(redact_text(f"{method} {path}")[:200])
    operations = described.get("referenced_operation_ids")
    if isinstance(operations, list) and operations and not steps:
        steps.extend(f"operation {redact_text(str(op))[:120]}" for op in operations[:10])
    return steps


class PlatformActions(SalesforceWorkflows):
    def __init__(
        self,
        executor: ToolExecutor,
        schemas: SchemaCache,
        permission: AgentPermissionPolicy,
        platform_available: bool,
    ) -> None:
        super().__init__(executor, schemas)
        self.permission, self.platform_available = permission, platform_available

    async def plan(
        self,
        routed: RoutedIntent,
        context: TenantContext,
        connection: ConnectionRecord,
        request_id: UUID,
        question: str,
    ) -> PlanResult:
        outcome = WorkflowOutcome(intent=Intent.SALESFORCE_PLATFORM_ACTION, workflow="platform")
        outcome.summarize = False
        kind = (routed.action.platform_kind if routed.action else None) or ""
        capability = CAPABILITY_NAMES.get(kind, "this Setup operation")
        unavailable = (
            "I can manage Salesforce records through the active SObject MCP server, but "
            f"{capability} is not currently exposed by the connected Salesforce MCP capabilities."
        )
        if not self.platform_available or not self.executor.registry.has(DISCOVER_TOOL):
            outcome.failure = FailureKind.PLATFORM_ACTION_UNAVAILABLE
            outcome.status = "unavailable"
            outcome.lead = unavailable
            outcome.body = "The Salesforce platform MCP server (Headless 360) is not connected."
            return PlanResult(None, outcome)
        run = _Run(context, connection, request_id, ExecutionBudget(4, 6), outcome)
        goal = GOALS.get(kind, question)
        discovered = await self._call_with(
            run, DISCOVER_TOOL, {"query": goal, "limit": 5}, f"platform operations to {goal}"
        )
        if discovered is None:
            outcome.status = "unavailable"
            outcome.failure = outcome.failure or FailureKind.PLATFORM_ACTION_UNAVAILABLE
            outcome.lead = "Salesforce platform discovery did not complete. Nothing was changed."
            return PlanResult(None, outcome)
        candidates = _candidates(discovered.data.get("result"))
        found: list[tuple[str, list[str]]] = []
        for candidate in candidates[:DESCRIBED_CANDIDATES]:
            recipe_id = str(candidate["id"])
            described = await self._call_with(
                run, DESCRIBE_TOOL, {"id": recipe_id}, f"platform operation {recipe_id}"
            )
            if described is not None:
                found.append((recipe_id, executable_steps(described.data.get("result"))))
        outcome.failure = FailureKind.PLATFORM_ACTION_UNAVAILABLE
        outcome.status = "unavailable"
        executable = [(recipe, steps) for recipe, steps in found if steps]
        manual = MANUAL_ROUTE.get(kind)
        if not executable:
            outcome.lead = unavailable
            guidance = ", ".join(f"`{recipe}`" for recipe, _ in found) or "no matching operation"
            outcome.body = (
                f"Salesforce Headless 360 returned {guidance} for this request. "
                + (
                    "These are guidance recipes with no executable steps, so there is nothing "
                    "the agent can safely dispatch. "
                    if found
                    else ""
                )
                + "Nothing was changed."
                + (f"\n\nTo do this today: {manual}." if manual else "")
            )
            outcome.claims.append(
                (
                    f"Headless 360 offers no executable operation for {capability}; "
                    f"described recipes: {guidance}.",
                    tuple(outcome.evidence),
                )
            )
            return PlanResult(None, outcome)
        recipe, steps = executable[0]
        listing = "\n".join(f"- `{step}`" for step in steps[:8])
        if not self.permission.platform_operation_enabled(recipe):
            outcome.failure = FailureKind.AUTHORIZATION_ERROR
            mode = self.permission.mode.value
            outcome.lead = (
                f"Salesforce offers `{recipe}` for {capability}, but this platform operation is "
                f"not enabled for the agent (mode {mode}). Nothing was changed."
            )
            outcome.body = (
                f"Steps Salesforce described:\n\n{listing}\n\n"
                "An administrator can enable it after review with "
                f'`AGENT_AGENT_MODE=full_agent` and `AGENT_AGENT_PLATFORM_OPERATIONS=["{recipe}"]`.'
                + (f"\n\nTo do this manually: {manual}." if manual else "")
            )
            if not self.permission.allows(Capability.ALLOW_PLATFORM_ACTIONS):
                outcome.limitations.append(f"Platform changes are disabled in {mode} mode.")
            return PlanResult(None, outcome)
        outcome.lead = (
            f"`{recipe}` is enabled, but executing multi-step Setup recipes is not implemented "
            "in this version of the agent. Nothing was changed."
        )
        outcome.body = f"Steps Salesforce described:\n\n{listing}" + (
            f"\n\nTo do this manually: {manual}." if manual else ""
        )
        return PlanResult(None, outcome)

    async def execute(
        self,
        plan: ActionPlan,
        context: TenantContext,
        connection: ConnectionRecord,
        request_id: UUID,
        focus: ConversationFocus,
    ) -> WorkflowOutcome:
        # plan() never produces a platform ActionPlan in this version.
        outcome = WorkflowOutcome(intent=Intent.SALESFORCE_PLATFORM_ACTION, workflow="platform")
        outcome.failure = FailureKind.PLATFORM_ACTION_UNAVAILABLE
        outcome.status = "unavailable"
        outcome.lead = "Platform execution is not implemented. Nothing was changed."
        return outcome
