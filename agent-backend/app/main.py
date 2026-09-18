from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import httpx
from fastapi import FastAPI

from app.agent.orchestrator import FoundationOrchestrator
from app.agent.tool_registry import ToolRegistry
from app.agent.tool_router import ToolRouter
from app.api.errors import ERROR_HANDLERS
from app.api.routes.agent import router as agent_router
from app.api.routes.health import router as health_router
from app.api.schemas import ErrorResponse
from app.common.logging import configure_logging
from app.config.settings import Settings
from app.llm.factory import create_provider
from app.persistence.database import Database
from app.security.authentication import Authenticator, DenyAuthenticator, DevelopmentAuthenticator
from app.security.resources import ResourceMiddleware
from app.tools.status import BackendStatusTool


def create_app(
    settings: Settings | None = None,
    authenticator: Authenticator | None = None,
) -> FastAPI:
    settings = settings or Settings()
    logger = configure_logging()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        async with httpx.AsyncClient(
            trust_env=False,
            follow_redirects=False,
            limits=httpx.Limits(max_connections=settings.max_concurrent_requests),
        ) as client:
            database = (
                Database(settings.database_url.get_secret_value())
                if settings.database_url
                else None
            )
            app.state.database = database
            app.state.llm = create_provider(settings, client)
            try:
                yield
            finally:
                if database:
                    await database.close()

    app = FastAPI(
        title="Salesforce Agent Foundation",
        version="0.1.0",
        lifespan=lifespan,
        debug=False,
        responses={
            status: {"model": ErrorResponse}
            for status in (401, 403, 413, 422, 429, 500, 502, 503, 504)
        },
    )
    app.state.settings = settings
    app.state.authenticator = authenticator or (
        DevelopmentAuthenticator(settings)
        if settings.auth_mode == "development"
        else DenyAuthenticator()
    )
    registry = ToolRegistry()
    registry.register(BackendStatusTool())
    app.state.orchestrator = FoundationOrchestrator(ToolRouter(registry), settings)
    for exception_type, handler in ERROR_HANDLERS:
        app.add_exception_handler(exception_type, handler)
    app.add_middleware(ResourceMiddleware, settings=settings, logger=logger)
    app.include_router(health_router)
    app.include_router(agent_router)
    return app
