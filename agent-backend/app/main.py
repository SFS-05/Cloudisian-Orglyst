from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import httpx
from fastapi import FastAPI

from app.agent.orchestrator import FoundationOrchestrator
from app.agent.tool_executor import ToolExecutor
from app.agent.tool_registry import ToolRegistry
from app.agent.tool_router import ToolRouter
from app.api.errors import ERROR_HANDLERS
from app.api.routes.agent import router as agent_router
from app.api.routes.auth import router as salesforce_auth_router
from app.api.routes.health import router as health_router
from app.api.schemas import ErrorResponse
from app.common.logging import configure_logging
from app.config.settings import Settings
from app.llm.factory import create_provider
from app.persistence.connections import EncryptedSecretVault, InMemoryConnectionStore
from app.persistence.database import Database
from app.salesforce.connections import SalesforceConnectionService
from app.salesforce.metadata import ReadOnlyMetadataClient
from app.salesforce.oauth import SalesforceAuthService
from app.salesforce.oauth_state import InMemoryStateStore
from app.salesforce.rest import ReadOnlySalesforceRESTClient
from app.salesforce.tooling import ReadOnlyToolingClient
from app.salesforce.transport import SalesforceTransport
from app.security.authentication import Authenticator, DenyAuthenticator, DevelopmentAuthenticator
from app.security.crypto import SecretCipher
from app.security.resources import ResourceMiddleware
from app.tools.salesforce_tools import SalesforceToolDeps, salesforce_tools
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
            # Salesforce authorization is wired only when the server holds both
            # client credentials and a token-encryption key. Without them the
            # routes fail closed with 503 rather than running unencrypted.
            auth_service = SalesforceAuthService(client, settings)
            if auth_service.configured() and settings.token_encryption_key:
                store = InMemoryConnectionStore()
                vault = EncryptedSecretVault(SecretCipher(settings.token_encryption_key), store)
                app.state.salesforce_auth = auth_service
                app.state.oauth_states = InMemoryStateStore(settings.oauth_state_ttl_seconds)
                connections = SalesforceConnectionService(
                    store=store,
                    vault=vault,
                    auth=auth_service,
                    login_base_url=settings.salesforce_login_base_url,
                )
                app.state.salesforce_connections = connections
                # Salesforce tools are registered only when a real connection
                # service exists. Without one they would be callable but unable
                # to prove anything, which is worse than not being offered.
                transport = SalesforceTransport(client, connections, settings)
                rest = ReadOnlySalesforceRESTClient(transport, settings)
                deps = SalesforceToolDeps(
                    rest=rest,
                    tooling=ReadOnlyToolingClient(transport, settings, rest),
                    metadata=ReadOnlyMetadataClient(transport, settings),
                )
                for tool in salesforce_tools(deps):
                    registry.register(tool)
                app.state.tool_executor = ToolExecutor(registry, connections=connections)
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
    app.state.salesforce_auth = None
    app.state.oauth_states = None
    app.state.salesforce_connections = None
    app.state.authenticator = authenticator or (
        DevelopmentAuthenticator(settings)
        if settings.auth_mode == "development"
        else DenyAuthenticator()
    )
    registry = ToolRegistry()
    registry.register(BackendStatusTool())
    app.state.tool_registry = registry
    app.state.tool_executor = ToolExecutor(registry)
    app.state.orchestrator = FoundationOrchestrator(ToolRouter(registry), settings)
    for exception_type, handler in ERROR_HANDLERS:
        app.add_exception_handler(exception_type, handler)
    app.add_middleware(ResourceMiddleware, settings=settings, logger=logger)
    app.include_router(health_router)
    app.include_router(agent_router)
    app.include_router(salesforce_auth_router)
    return app
