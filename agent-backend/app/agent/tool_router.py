"""Thin dispatch kept for the existing orchestrator path.

All behaviour lives in ToolExecutor; this preserves the Phase 1 call signature
so the orchestrator and its tests are unaffected while gaining timeouts,
structured status and observability.
"""

from pydantic import JsonValue

from app.agent.guardrails import ExecutionBudget
from app.agent.tool_executor import ToolExecutor
from app.agent.tool_registry import ToolRegistry
from app.tools.base import ToolOutput, ToolScope


class ToolRouter:
    def __init__(self, registry: ToolRegistry) -> None:
        self._executor = ToolExecutor(registry)

    async def execute(
        self,
        name: str,
        arguments: dict[str, JsonValue],
        scope: ToolScope,
        budget: ExecutionBudget,
    ) -> ToolOutput:
        _, _, output = await self._executor.execute_output(
            scope.context,
            name,
            arguments,
            budget,
            connection_id=scope.connection_id,
            request_id=scope.request_id,
        )
        return output
