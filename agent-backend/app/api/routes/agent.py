from typing import Annotated, cast

from fastapi import APIRouter, Depends, Request

from app.agent.orchestrator import FoundationOrchestrator
from app.api.dependencies import tenant_context
from app.api.schemas import ChatRequest, ChatResponse
from app.security.tenant import TenantContext

router = APIRouter(prefix="/api/v1/agent", tags=["agent"])


@router.post("/chat", response_model=ChatResponse)
async def chat(
    body: ChatRequest,
    request: Request,
    context: Annotated[TenantContext, Depends(tenant_context)],
) -> ChatResponse:
    orchestrator = cast(FoundationOrchestrator, request.app.state.orchestrator)
    return await orchestrator.chat(context, request.state.request_id, request.state.trace_id)
