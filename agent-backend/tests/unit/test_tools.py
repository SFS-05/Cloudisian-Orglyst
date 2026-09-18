from dataclasses import replace

import pytest

from app.agent.guardrails import ExecutionBudget
from app.agent.orchestrator import FoundationOrchestrator
from app.agent.tool_registry import ToolRegistry
from app.agent.tool_router import ToolRouter
from app.common.errors import ResourceLimitError, ToolAuthorizationError, ToolValidationError
from app.security.authorization import ToolRisk, authorize_tool
from app.tools.base import ToolScope
from app.tools.status import BackendStatusTool, StatusOutput


def registry():
    value = ToolRegistry()
    value.register(BackendStatusTool())
    return value


def test_registry_contract_and_duplicates():
    value = registry()
    assert value.names() == ("backend_status",)
    assert (
        value.get("backend_status").input_schema.model_json_schema()["additionalProperties"]
        is False
    )
    with pytest.raises(ValueError):
        value.register(BackendStatusTool())
    with pytest.raises(ToolValidationError):
        value.get("execute_any_salesforce_request")


@pytest.mark.parametrize("risk", [ToolRisk.MUTATING, ToolRisk.DESTRUCTIVE])
def test_writes_rejected_at_registration_and_execution(context, risk):
    tool = BackendStatusTool()
    tool.definition = replace(tool.definition, risk=risk)
    with pytest.raises(ToolAuthorizationError):
        ToolRegistry().register(tool)
    with pytest.raises(ToolAuthorizationError):
        authorize_tool(context, frozenset(), risk)


async def test_router_validates_arguments_and_authorization(context):
    router = ToolRouter(registry())
    scope = ToolScope(context)
    with pytest.raises(ToolValidationError):
        await router.execute(
            "backend_status", {"url": "https://example.com"}, scope, ExecutionBudget(1, 1)
        )
    with pytest.raises(ToolAuthorizationError):
        await router.execute(
            "backend_status",
            {},
            ToolScope(context.model_copy(update={"permissions": frozenset()})),
            ExecutionBudget(1, 1),
        )
    output = await router.execute("backend_status", {}, scope, ExecutionBudget(1, 1))
    assert output == StatusOutput()


async def test_invalid_tool_output_is_revalidated(context):
    class BadOutputTool(BackendStatusTool):
        async def execute(self, scope, arguments):
            # model_construct bypasses validation on purpose, so this fabricates
            # output no honest tool could produce; the router must reject it.
            return StatusOutput.model_construct(
                backend_state="invented",  # type: ignore[arg-type]
                salesforce_queried=True,  # type: ignore[arg-type]
            )

    value = ToolRegistry()
    value.register(BadOutputTool())
    with pytest.raises(ToolValidationError):
        await ToolRouter(value).execute(
            "backend_status", {}, ToolScope(context), ExecutionBudget(1, 1)
        )


async def test_call_and_iteration_limits(context):
    budget = ExecutionBudget(1, 1)
    budget.next_iteration()
    with pytest.raises(ResourceLimitError):
        budget.next_iteration()
    router = ToolRouter(registry())
    await router.execute("backend_status", {}, ToolScope(context), budget)
    with pytest.raises(ResourceLimitError):
        await router.execute("backend_status", {}, ToolScope(context), budget)


async def test_orchestrator_uses_request_local_budgets(context, settings):
    from uuid import uuid4

    orchestrator = FoundationOrchestrator(ToolRouter(registry()), settings)
    for _ in range(6):
        result = await orchestrator.chat(context, uuid4(), uuid4())
        assert not result.evidence and not result.llm_used and not result.salesforce_queried
