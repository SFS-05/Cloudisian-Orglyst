from uuid import UUID

from app.agent.guardrails import ExecutionBudget
from app.agent.tool_router import ToolRouter
from app.api.schemas import ChatResponse
from app.config.settings import Settings
from app.security.authorization import require_permission
from app.security.tenant import TenantContext
from app.tools.base import ToolScope


class FoundationOrchestrator:
    def __init__(self, router: ToolRouter, settings: Settings) -> None:
        self._router = router
        self._settings = settings

    async def chat(self, context: TenantContext, request_id: UUID, trace_id: UUID) -> ChatResponse:
        require_permission(context, "agent:chat")
        budget = ExecutionBudget(self._settings.max_agent_iterations, self._settings.max_tool_calls)
        budget.next_iteration()
        await self._router.execute("backend_status", {}, ToolScope(context), budget)
        # No model is allowed to invent Salesforce answers before evidence retrieval exists.
        return ChatResponse(
            answer="The backend foundation is available. Salesforce analysis and conversation "
            "handling are not implemented in Phase 1. No Salesforce data was retrieved.",
            request_id=request_id,
            trace_id=trace_id,
        )
