import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import cast

import httpx
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.agent.actions import PendingActionStore
from app.agent.assistant import Assistant
from app.agent.conversation import ConversationStore
from app.agent.orchestrator import FoundationOrchestrator
from app.agent.policy import AgentPermissionPolicy
from app.agent.runtime import AgentRuntime
from app.agent.tool_executor import ToolExecutor
from app.agent.tool_registry import ToolRegistry
from app.agent.tool_router import ToolRouter
from app.agent.workflows import SchemaCache
from app.api.errors import ERROR_HANDLERS
from app.api.routes.agent import router as agent_router
from app.api.routes.auth import router as salesforce_auth_router
from app.api.routes.extension import router as extension_auth_router
from app.api.routes.health import router as health_router
from app.api.schemas import ErrorResponse
from app.common.logging import configure_logging
from app.config.settings import Settings
from app.llm.factory import create_provider
from app.llm.ollama import OllamaProvider
from app.persistence.connections import (
    EncryptedSecretVault,
    FileConnectionStore,
    InMemoryConnectionStore,
)
from app.persistence.database import Database
from app.salesforce.browser_connections import BrowserConnections
from app.salesforce.browser_relay import BrowserSalesforceClient, BrowserTransport, RelayRuns
from app.salesforce.capabilities import HostedMCPProvider, NativeApiProvider
from app.salesforce.connections import SalesforceConnectionService
from app.salesforce.direct_client import DirectSalesforceClient
from app.salesforce.mcp_client import HostedMCPClient
from app.salesforce.metadata import ReadOnlyMetadataClient
from app.salesforce.oauth import SalesforceAuthService
from app.salesforce.oauth_state import InMemoryStateStore
from app.salesforce.rest import ReadOnlySalesforceRESTClient
from app.salesforce.tooling import ReadOnlyToolingClient
from app.salesforce.transport import SalesforceTransport
from app.security.authentication import (
    Authenticator,
    DenyAuthenticator,
    DevelopmentAuthenticator,
    SalesforceSessionAuthenticator,
)
from app.security.crypto import SecretCipher
from app.security.resources import ResourceMiddleware
from app.security.sessions import SessionStore, SignInResults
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
            app.state.permission = AgentPermissionPolicy.from_settings(settings)
            app.state.actions = PendingActionStore(settings.agent_confirmation_ttl_seconds)
            # Load the local model now rather than on the first question.
            warmup = (
                asyncio.create_task(app.state.llm.warm())
                if isinstance(app.state.llm, OllamaProvider)
                else None
            )
            # Salesforce authorization is wired only when the server holds both
            # client credentials and a token-encryption key. Without them the
            # routes fail closed with 503 rather than running unencrypted.
            auth_service = SalesforceAuthService(client, settings)
            browser = settings.salesforce_provider == "browser"
            if browser:
                # No OAuth at all: the extension makes every Salesforce request with
                # its own session (app/salesforce/browser_relay.py).
                browser_connections = BrowserConnections()
                app.state.browser_connections = browser_connections
                app.state.salesforce_connections = browser_connections
                app.state.browser_runs = RelayRuns(settings)
            elif auth_service.configured() and settings.token_encryption_key:
                store = (
                    FileConnectionStore(settings.connection_store_path)
                    if settings.connection_store_path is not None
                    else InMemoryConnectionStore()
                )
                vault = EncryptedSecretVault(SecretCipher(settings.token_encryption_key), store)
                app.state.salesforce_auth = auth_service
                app.state.oauth_states = InMemoryStateStore(settings.oauth_state_ttl_seconds)
                connections = SalesforceConnectionService(
                    store=store,
                    vault=vault,
                    auth=auth_service,
                    login_base_url=settings.salesforce_login_base_url,
                    apps={app.key: app for app in settings.salesforce_apps},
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
            app.state.capability_provider = (
                HostedMCPProvider(
                    settings,
                    # Same lookups the provider makes of a connection service: list and get.
                    cast(SalesforceConnectionService, app.state.browser_connections),
                    # Every client speaks the MCP manager's interface (discover, call, ...).
                    client=cast(
                        HostedMCPClient,
                        BrowserSalesforceClient(BrowserTransport(settings), settings),
                    ),
                    permission=app.state.permission,
                    confirmations=app.state.actions,
                )
                if browser
                else HostedMCPProvider(
                    settings,
                    app.state.salesforce_connections,
                    # Direct: the Salesforce REST API on the org's My Domain, like the extension.
                    client=cast(HostedMCPClient, DirectSalesforceClient(transport, settings))
                    if settings.salesforce_provider == "direct"
                    else None,
                    metadata=deps.metadata,
                    permission=app.state.permission,
                    confirmations=app.state.actions,
                )
                if settings.salesforce_provider in {"direct", "mcp"}
                and app.state.salesforce_connections
                else NativeApiProvider(app.state.tool_executor)
            )
            app.state.conversations = ConversationStore()
            app.state.inference_slots = asyncio.Semaphore(settings.max_concurrent_llm_requests)
            app.state.agent_runtime = AgentRuntime(
                app.state.llm,
                app.state.tool_executor,
                settings,
                app.state.conversations,
                app.state.inference_slots,
            )
            app.state.schemas = SchemaCache()
            app.state.assistant = Assistant(
                app.state.llm,
                settings,
                app.state.conversations,
                app.state.inference_slots,
                app.state.schemas,
                app.state.actions,
                app.state.permission,
            )
            try:
                yield
            finally:
                if warmup is not None and not warmup.done():
                    warmup.cancel()
                if isinstance(app.state.capability_provider, HostedMCPProvider):
                    await app.state.capability_provider.client.close()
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
    app.state.sessions = SessionStore(settings.session_ttl_seconds)
    app.state.sign_ins = SignInResults()
    app.state.browser_connections = None
    app.state.browser_runs = None
    app.state.authenticator = authenticator or (
        DevelopmentAuthenticator(settings)
        if settings.auth_mode == "development"
        else SalesforceSessionAuthenticator(settings, app.state.sessions)
        if settings.auth_mode in {"salesforce", "extension"}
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
    browser_origins = tuple(dict.fromkeys((*settings.demo_origins, *settings.extension_origins)))
    if browser_origins:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=list(browser_origins),
            allow_methods=["GET", "POST"],
            allow_headers=["Authorization", "Content-Type"],
        )
    app.include_router(health_router)
    app.include_router(agent_router)
    app.include_router(salesforce_auth_router)
    app.include_router(extension_auth_router)
    return app
