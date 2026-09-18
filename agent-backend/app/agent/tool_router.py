from pydantic import JsonValue

from app.agent.evidence_manager import EvidenceManager
from app.agent.guardrails import ExecutionBudget
from app.agent.tool_registry import ToolRegistry
from app.common.errors import ToolValidationError
from app.security.authorization import authorize_tool
from app.tools.base import ToolOutput, ToolScope


class ToolRouter:
    def __init__(self, registry: ToolRegistry) -> None:
        self._registry = registry

    async def execute(
        self,
        name: str,
        arguments: dict[str, JsonValue],
        scope: ToolScope,
        budget: ExecutionBudget,
    ) -> ToolOutput:
        tool = self._registry.get(name)
        authorize_tool(scope.context, tool.definition.required_permissions, tool.definition.risk)
        budget.next_tool_call()
        output = await tool.invoke(scope, arguments)
        if output.evidence:
            if scope.org_id is None or scope.connection_id is None:
                raise ToolValidationError()
            EvidenceManager().validate(
                scope.context,
                output.evidence,
                scope.org_id,
                scope.connection_id,
            )
        return output
