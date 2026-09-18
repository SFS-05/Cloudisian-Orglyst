from typing import Literal, cast

from fastapi import APIRouter, Request, Response

from app.api.schemas import DependencyStatus, HealthResponse, ReadyResponse
from app.llm.base import LLMProvider
from app.persistence.database import Database

router = APIRouter()


@router.get("/health", response_model=HealthResponse, tags=["health"])
@router.get("/api/v1/health", response_model=HealthResponse, tags=["health"])
async def health() -> HealthResponse:
    return HealthResponse()


@router.get("/ready", response_model=ReadyResponse, tags=["health"])
async def ready(request: Request, response: Response) -> ReadyResponse:
    provider = cast(LLMProvider, request.app.state.llm)
    database = cast(Database | None, request.app.state.database)
    llm_status: Literal["disabled", "ready", "unavailable"] = (
        "disabled"
        if provider.capabilities.provider == "disabled"
        else ("ready" if await provider.ready() else "unavailable")
    )
    db_ready = await database.ready() if database else True
    if not db_ready:
        response.status_code = 503
    return ReadyResponse(
        status="ready" if db_ready else "not_ready",
        dependencies={
            "database": DependencyStatus(
                status=("ready" if db_ready else "unavailable") if database else "disabled",
                required=database is not None,
            ),
            "llm": DependencyStatus(status=llm_status),
            "salesforce": DependencyStatus(status="not_configured"),
        },
    )
