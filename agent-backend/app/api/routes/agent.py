import asyncio
import json
from contextlib import suppress
from typing import Annotated, Literal, cast
from uuid import UUID

from fastapi import APIRouter, Depends, Request
from pydantic import Field, JsonValue

from app.agent.answers import AgentAnswer
from app.agent.assistant import _CONFIRM, Assistant
from app.agent.guardrails import ExecutionBudget
from app.agent.orchestrator import FoundationOrchestrator
from app.agent.platform_actions import _candidates, executable_steps
from app.agent.policy import AgentPermissionPolicy
from app.api.dependencies import tenant_context
from app.api.schemas import ChatRequest, ChatResponse
from app.common.errors import LLMUnavailableError, SalesforceError
from app.common.models import StrictModel
from app.config.settings import Settings
from app.llm.base import LLMProvider
from app.llm.models import ChatMessage, ModelStatus, ToolSpec
from app.salesforce.browser_relay import (
    BrowserCallsResponse,
    BrowserResults,
    BrowserRunNotFoundError,
    RelayRun,
    RelayRuns,
)
from app.salesforce.capabilities import HostedMCPProvider, SalesforceCapabilityProvider
from app.salesforce.connection_models import ConnectionRecord, ConnectionStatus
from app.salesforce.connections import SalesforceConnectionService
from app.salesforce.mcp_client import MCPState
from app.security.authorization import require_permission
from app.security.secrets import redact_text
from app.security.tenant import TenantContext

router = APIRouter(prefix="/api/v1/agent", tags=["agent"])


SalesforceState = Literal["connected", "disconnected", "refreshing", "error"]
MCPStateName = Literal["connected", "connecting", "reconnecting", "unavailable"]
OllamaState = Literal["connected", "disconnected"]
AgentState = Literal["ready", "degraded", "error"]


class MCPServerView(StrictModel):
    server: str
    role: Literal["data", "platform", "metadata", "api_context"]
    state: str
    discovered: int = 0
    allowed: int = 0
    failure: str | None = None


class AgentStatus(StrictModel):
    mode: str = "REAL"
    provider: str
    agent_ready: bool = False
    salesforce_connected: bool = False
    mcp_connected: bool = False
    # Separate component states: a transient MCP reconnect is not an agent outage.
    salesforce_state: SalesforceState = "disconnected"
    mcp_state: MCPStateName = "unavailable"
    ollama_state: OllamaState = "disconnected"
    agent_state: AgentState = "error"
    mcp_failure: str | None = None
    mcp_session: str | None = None
    # Data (sobject-all) and platform (headless-360) servers are tracked apart:
    # a platform outage degrades the agent but never stops record work.
    mcp_platform_state: Literal[
        "connected", "connecting", "reconnecting", "unavailable", "not_configured"
    ] = "not_configured"
    mcp_servers: tuple[MCPServerView, ...] = ()
    agent_mode: str = "read_only"
    model: ModelStatus = Field(default_factory=ModelStatus)
    mcp_server: str = "Salesforce Hosted MCP"
    discovered_count: int = 0
    allowed_count: int = 0
    blocked_count: int = 0
    discovered_tools: tuple[str, ...] = ()
    exposed_tools: tuple[str, ...] = ()
    limitations: tuple[str, ...] = ()


async def connection_for(request: Request, context: TenantContext) -> ConnectionRecord | None:
    connections = cast(SalesforceConnectionService | None, request.app.state.salesforce_connections)
    if connections is None:
        return None
    owned = [r for r in await connections.list(context) if r.is_usable()]
    if not owned:
        return None
    identities = {
        (record.org_id, record.salesforce_user_id, record.instance_url) for record in owned
    }
    # OAuth retries can leave duplicate grants for the same verified identity.
    # Resolve the newest one. Distinct orgs/users remain ambiguous and fail closed.
    return max(owned, key=lambda item: item.updated_at) if len(identities) == 1 else None


@router.get("/status", response_model=AgentStatus)
async def status(
    request: Request,
    context: Annotated[TenantContext, Depends(tenant_context)],
) -> AgentStatus:
    """Cheap and stable: no MCP handshake per poll, cached model diagnostics.

    MCP recovery runs in the background and is reported as it happens, so the
    UI shows Reconnecting/Degraded instead of dropping to "not ready".
    """
    require_permission(context, "agent:chat")
    settings = cast(Settings, request.app.state.settings)
    model = await cast(LLMProvider, request.app.state.llm).diagnostics()
    ollama: OllamaState = "connected" if model.reachable and model.available else "disconnected"
    connections = cast(SalesforceConnectionService | None, request.app.state.salesforce_connections)
    record = await connection_for(request, context)
    result = AgentStatus(
        provider=settings.salesforce_provider,
        model=model,
        mcp_server=(
            "Salesforce REST API (direct)"
            if settings.salesforce_provider == "direct"
            else "Salesforce REST API (in your browser)"
            if settings.salesforce_provider == "browser"
            else "Salesforce " + settings.mcp_server_url.rsplit("/", 1)[-1]
        ),
        ollama_state=ollama,
        agent_mode=cast(AgentPermissionPolicy, request.app.state.permission).mode.value,
    )
    if record is None:
        owned = await connections.list(context) if connections else ()
        broken = any(
            item.status in {ConnectionStatus.EXPIRED, ConnectionStatus.ERROR} for item in owned
        )
        return result.model_copy(
            update={
                "salesforce_state": "error" if broken else "disconnected",
                "agent_state": "degraded" if ollama == "connected" else "error",
                "limitations": (
                    "Salesforce authorization expired. Reconnect Salesforce."
                    if broken
                    else "Connect exactly one Salesforce org with this backend identity.",
                ),
            }
        )
    refreshing = connections is not None and connections.refreshing(record.connection_id)
    salesforce: SalesforceState = "refreshing" if refreshing else "connected"
    capabilities = cast(SalesforceCapabilityProvider, request.app.state.capability_provider)
    view = await capabilities.status(context, record)
    mcp: MCPStateName
    # "direct" and "browser" report their REST access through the same state as an MCP session.
    if settings.salesforce_provider not in {"direct", "mcp", "browser"}:
        mcp = "unavailable"
    elif view.state is MCPState.IDLE:
        mcp = "connecting"
    else:
        mcp = cast(MCPStateName, view.state.value)
    if view.failure is not None and view.failure.value == "AUTH_FAILURE" and mcp == "unavailable":
        salesforce = "error"
    # Salesforce refused to renew the grant: say so plainly, with its reason.
    # Nothing downstream can connect until the user reconnects.
    expired = record.status is ConnectionStatus.EXPIRED and not refreshing
    if expired:
        salesforce = "error"
    # In the browser, Salesforce is reached only while a question runs: it loads then.
    if mcp == "connected" and settings.salesforce_provider in {"direct", "mcp"}:
        # Custom objects become routable words ("Projects") before the first question.
        cast(Assistant, request.app.state.assistant).warm_vocabulary(context, record, capabilities)
    platform_view = next((item for item in view.servers if item.role == "platform"), None)
    platform: str = "not_configured"
    if platform_view is not None:
        platform = (
            "connecting" if platform_view.state is MCPState.IDLE else platform_view.state.value
        )
    ready = (
        ollama == "connected"
        and salesforce in {"connected", "refreshing"}
        and mcp == "connected"
        and platform in {"connected", "not_configured"}
    )
    agent: AgentState = (
        "ready" if ready else "degraded" if ollama == "connected" or mcp == "connected" else "error"
    )
    limitations: list[str] = []
    if salesforce == "error":
        limitations.append(
            record.last_error or "Salesforce authorization expired. Select Reconnect Salesforce."
        )
    if mcp in {"connecting", "reconnecting"}:
        limitations.append("Salesforce MCP is (re)connecting; questions will retry automatically.")
    if mcp == "unavailable" and view.failure is not None and salesforce != "error":
        limitations.append(f"Salesforce MCP is unavailable ({view.failure.value}).")
    if ollama != "connected":
        limitations.append(
            "The local model is not reachable; Salesforce answers use verified summaries."
        )
    if platform == "unavailable":
        limitations.append(
            "Salesforce platform MCP (Headless 360) is unavailable; record operations continue."
        )
    return result.model_copy(
        update={
            "agent_ready": ready,
            "salesforce_connected": salesforce != "error",
            "mcp_connected": mcp == "connected",
            "salesforce_state": salesforce,
            "mcp_state": mcp,
            "agent_state": agent,
            "mcp_failure": view.failure.value if view.failure else None,
            "mcp_session": view.session,
            "discovered_tools": view.discovered,
            "discovered_count": len(view.discovered),
            "allowed_count": view.allowed_count,
            "blocked_count": view.blocked_count,
            "exposed_tools": view.exposed,
            "mcp_platform_state": platform,
            "mcp_servers": tuple(
                MCPServerView(
                    server=item.server,
                    role=item.role,
                    state=item.state.value,
                    discovered=item.discovered,
                    allowed=item.allowed,
                    failure=item.failure.value if item.failure else None,
                )
                for item in view.servers
            ),
            "limitations": tuple(limitations),
        }
    )


class ToolCatalogEntry(StrictModel):
    server: str
    name: str
    category: str | None = None
    operation: str | None = None
    risk: str | None = None
    read_only: bool | None = None
    requires_confirmation: bool = False
    supports_retry: bool | None = None
    supports_verification: bool | None = None
    allowed: bool
    reason: str
    # Salesforce's own description, bounded; diagnostic data only.
    description: str | None = None
    # Salesforce-authored contract: returned as data for diagnostics, never
    # rendered as instructions or given to the model verbatim.
    input_schema: JsonValue = None


class ToolCatalog(StrictModel):
    agent_mode: str
    confirm_writes: bool
    platform_operations: tuple[str, ...]
    tools: tuple[ToolCatalogEntry, ...]
    warnings: tuple[str, ...] = ()


@router.get("/capabilities", response_model=ToolCatalog)
async def capabilities(
    request: Request,
    context: Annotated[TenantContext, Depends(tenant_context)],
) -> ToolCatalog:
    """Every discovered tool, its reviewed metadata, and why it is allowed or blocked."""
    require_permission(context, "agent:chat")
    permission = cast(AgentPermissionPolicy, request.app.state.permission)
    base = ToolCatalog(
        agent_mode=permission.mode.value,
        confirm_writes=permission.confirm_writes,
        platform_operations=tuple(sorted(permission.platform_operations)),
        tools=(),
    )
    record = await connection_for(request, context)
    provider = getattr(request.app.state, "capability_provider", None)
    if record is None or not isinstance(provider, HostedMCPProvider):
        return base.model_copy(update={"warnings": ("No Salesforce MCP connection.",)})
    prepared = await provider.prepare(context, record)
    entries = []
    for decision in prepared.decisions:
        capability = decision.capability
        remote = provider.remote_tool(record.connection_id, decision.server, decision.name)
        entries.append(
            ToolCatalogEntry(
                server=decision.server,
                name=decision.name,
                category=capability.category if capability else None,
                operation=capability.operation if capability else None,
                risk=capability.risk.value if capability else None,
                read_only=capability.read_only if capability else None,
                requires_confirmation=bool(capability)
                and capability is not None
                and permission.requires_confirmation(capability.risk),
                supports_retry=capability.supports_retry if capability else None,
                supports_verification=capability.supports_verification if capability else None,
                allowed=decision.allowed,
                reason=decision.reason,
                input_schema=cast(JsonValue, remote.inputSchema) if remote else None,
                description=redact_text(remote.description or "")[:600] or None if remote else None,
            )
        )
    return base.model_copy(update={"tools": tuple(entries), "warnings": prepared.warnings})


class PlatformDiscoveryRequest(StrictModel):
    query: str = Field(min_length=3, max_length=200)
    describe: int = Field(default=3, ge=0, le=5)
    limit: int = Field(default=5, ge=1, le=5)
    # Headless 360 filter: "endpoint" (single API operations) or "sor" (recipes).
    result_type: Literal["endpoint", "sor"] | None = None
    # Diagnostics: include a bounded, redacted copy of each describe result.
    raw: bool = False


class PlatformOperationView(StrictModel):
    id: str
    score: float | None = None
    description: str | None = None
    executable_steps: tuple[str, ...] = ()
    referenced_operations: tuple[str, ...] = ()
    raw_describe: str | None = None


class PlatformDiscovery(StrictModel):
    query: str
    operations: tuple[PlatformOperationView, ...]
    status: str = "complete"
    failure: str | None = None


@router.post("/platform/discover", response_model=PlatformDiscovery)
async def platform_discover(
    body: PlatformDiscoveryRequest,
    request: Request,
    context: Annotated[TenantContext, Depends(tenant_context)],
) -> PlatformDiscovery:
    """Read-only: what Headless 360 offers for a goal (discover, then describe the top few).

    Only the analysis tools run; dispatch is never called from here.
    """
    require_permission(context, "agent:chat")
    record = await connection_for(request, context)
    provider = getattr(request.app.state, "capability_provider", None)
    if record is None or not isinstance(provider, HostedMCPProvider):
        return PlatformDiscovery(query=body.query, operations=())
    prepared = await provider.prepare(context, record)
    registry = prepared.executor.registry
    if not registry.has("sf_discover"):
        raise SalesforceError()
    budget = ExecutionBudget(2, 2 + body.describe)
    found = await prepared.executor.execute(
        context,
        "sf_discover",
        # Recipes carry long descriptions: more than a few overflow the response
        # cap and arrive truncated (unparseable), so ask for the top five.
        cast(
            dict[str, JsonValue],
            {"query": body.query, "limit": body.limit}
            | ({"resultType": body.result_type} if body.result_type else {}),
        ),
        budget,
        connection_id=record.connection_id,
    )
    if not found.succeeded:
        return PlatformDiscovery(
            query=body.query,
            operations=(),
            status=found.status.value,
            failure=found.metadata.failure,
        )
    views = []
    result_value = found.data.get("result")
    truncated = isinstance(result_value, dict) and result_value.get("truncated") is True
    for index, candidate in enumerate(_candidates(result_value)):
        steps: list[str] = []
        operations: list[str] = []
        raw_text: str | None = None
        if index < body.describe and registry.has("sf_describe"):
            described = await prepared.executor.execute(
                context,
                "sf_describe",
                {"id": str(candidate["id"])},
                budget,
                connection_id=record.connection_id,
            )
            result = described.data.get("result")
            steps = executable_steps(result)
            raw_text = redact_text(json.dumps(result, default=str))[:6000] if body.raw else None
            referenced = (
                result.get("referenced_operation_ids") if isinstance(result, dict) else None
            )
            if isinstance(referenced, list):
                operations = [str(op)[:160] for op in referenced[:20]]
        score = candidate.get("score")
        text = candidate.get("description") or candidate.get("agent_description")
        views.append(
            PlatformOperationView(
                id=str(candidate["id"])[:200],
                score=float(score) if isinstance(score, int | float) else None,
                description=redact_text(str(text))[:300] if text else None,
                executable_steps=tuple(steps),
                referenced_operations=tuple(operations),
                raw_describe=raw_text if index < body.describe else None,
            )
        )
    return PlatformDiscovery(
        query=body.query,
        operations=tuple(views),
        status=found.status.value,
        failure="RESPONSE_TRUNCATED" if truncated else None,
    )


class MetadataLookup(StrictModel):
    object: str
    status: str
    result: JsonValue = None
    warnings: tuple[str, ...] = ()


@router.get("/metadata/{object_name}", response_model=MetadataLookup)
async def metadata_lookup(
    object_name: str,
    request: Request,
    context: Annotated[TenantContext, Depends(tenant_context)],
) -> MetadataLookup:
    """Read-only: whether a custom object exists and which custom fields an object has."""
    require_permission(context, "agent:chat")
    record = await connection_for(request, context)
    provider = getattr(request.app.state, "capability_provider", None)
    if record is None or not isinstance(provider, HostedMCPProvider):
        return MetadataLookup(object=object_name[:80], status="unavailable")
    prepared = await provider.prepare(context, record)
    if not prepared.executor.registry.has("sf_meta_lookup"):
        return MetadataLookup(
            object=object_name[:80],
            status="unavailable",
            warnings=tuple(note for name, ok, note in prepared.metadata if not ok),
        )
    found = await prepared.executor.execute(
        context,
        "sf_meta_lookup",
        {"object": object_name},
        ExecutionBudget(1, 2),
        connection_id=record.connection_id,
    )
    return MetadataLookup(
        object=object_name[:80],
        status=found.status.value,
        result=found.data.get("result"),
        warnings=tuple(redact_text(text)[:600] for text in found.warnings),
    )


async def _decide(
    request: Request, context: TenantContext, action_id: UUID, decision: str
) -> AgentAnswer | BrowserCallsResponse:
    require_permission(context, "agent:chat")
    assistant = cast(Assistant, request.app.state.assistant)
    record = await connection_for(request, context)

    async def run() -> AgentAnswer:
        return await assistant.resolve_action(
            context=context,
            action_id=action_id,
            decision=decision,
            record=record,
            capabilities=cast(
                SalesforceCapabilityProvider | None,
                getattr(request.app.state, "capability_provider", None),
            ),
            request_id=request.state.request_id,
            trace_id=request.state.trace_id,
        )

    runs = cast(RelayRuns | None, request.app.state.browser_runs)
    if runs is None or record is None:
        return await run()
    # The confirmed change is made by the extension; only a confirmation may change data.
    return await _advance(
        request, runs, runs.open(context, record, run, allow_writes=decision == "confirm")
    )


@router.post("/actions/{action_id}/confirm", response_model=AgentAnswer | BrowserCallsResponse)
async def confirm_action(
    action_id: UUID,
    request: Request,
    context: Annotated[TenantContext, Depends(tenant_context)],
) -> AgentAnswer | BrowserCallsResponse:
    """Execute exactly the previewed change; a repeat returns the stored result."""
    return await _decide(request, context, action_id, "confirm")


@router.post("/actions/{action_id}/cancel", response_model=AgentAnswer | BrowserCallsResponse)
async def cancel_action(
    action_id: UUID,
    request: Request,
    context: Annotated[TenantContext, Depends(tenant_context)],
) -> AgentAnswer | BrowserCallsResponse:
    return await _decide(request, context, action_id, "cancel")


@router.post("/runs/{run_id}/results", response_model=AgentAnswer | BrowserCallsResponse)
async def browser_results(
    run_id: UUID,
    body: BrowserResults,
    request: Request,
    context: Annotated[TenantContext, Depends(tenant_context)],
) -> AgentAnswer | BrowserCallsResponse:
    """Salesforce's answers to a run's requests, made by the extension; then its next step."""
    require_permission(context, "agent:chat")
    runs = cast(RelayRuns | None, request.app.state.browser_runs)
    if runs is None:
        raise BrowserRunNotFoundError()
    run = runs.find(context, run_id)
    run.relay.deliver(body.results)
    return await _advance(request, runs, run)


async def _advance(
    request: Request, runs: RelayRuns, run: RelayRun
) -> AgentAnswer | BrowserCallsResponse:
    """The run's next step; a caller that goes away ends the run."""
    step = asyncio.create_task(runs.step(run))
    try:
        while not step.done():
            if await request.is_disconnected():
                runs.cancel(run)
                raise asyncio.CancelledError()
            await asyncio.wait({step}, timeout=0.1)
        return cast(AgentAnswer | BrowserCallsResponse, await step)
    finally:
        if not step.done():
            step.cancel()
            with suppress(asyncio.CancelledError):
                await step


@router.post("/model-check", response_model=ModelStatus)
async def model_check(
    request: Request,
    context: Annotated[TenantContext, Depends(tenant_context)],
) -> ModelStatus:
    require_permission(context, "agent:chat")
    provider = cast(LLMProvider, request.app.state.llm)
    async with request.app.state.inference_slots:
        model = await provider.diagnostics()
        if not model.available or not model.model:
            return model
        try:
            response = await provider.agent_chat(
                (
                    ChatMessage(
                        role="user",
                        content="Call the diagnostic_echo tool with value ok. Do not "
                        "answer in text.",
                    ),
                ),
                (
                    ToolSpec(
                        name="diagnostic_echo",
                        description="Local diagnostic. Return value ok.",
                        parameters={
                            "type": "object",
                            "properties": {"value": {"type": "string"}},
                            "required": ["value"],
                            "additionalProperties": False,
                        },
                    ),
                ),
                model.model,
            )
            passed = (
                len(response.tool_calls) == 1
                and response.tool_calls[0].name == "diagnostic_echo"
                and response.tool_calls[0].arguments == {"value": "ok"}
            )
            return model.model_copy(update={"tool_calling": "passed" if passed else "failed"})
        except LLMUnavailableError:
            return model.model_copy(update={"tool_calling": "failed"})


@router.post("/chat", response_model=AgentAnswer | ChatResponse | BrowserCallsResponse)
async def chat(
    body: ChatRequest,
    request: Request,
    context: Annotated[TenantContext, Depends(tenant_context)],
) -> AgentAnswer | ChatResponse | BrowserCallsResponse:
    require_permission(context, "agent:chat")
    settings = cast(Settings, request.app.state.settings)
    if settings.llm_provider == "disabled":
        orchestrator = cast(FoundationOrchestrator, request.app.state.orchestrator)
        return await orchestrator.chat(context, request.state.request_id, request.state.trace_id)
    record = await connection_for(request, context)
    assistant = cast(Assistant, request.app.state.assistant)
    capabilities = cast(
        SalesforceCapabilityProvider | None, getattr(request.app.state, "capability_provider", None)
    )

    async def run() -> AgentAnswer:
        return await assistant.answer(
            context=context,
            question=body.message,
            conversation_id=body.conversation_id,
            record=record,
            capabilities=capabilities,
            request_id=request.state.request_id,
            trace_id=request.state.trace_id,
        )

    runs = cast(RelayRuns | None, request.app.state.browser_runs)
    if runs is not None and record is not None:
        # Salesforce requests go to the extension; a typed "yes" may confirm a pending change.
        allow_writes = bool(_CONFIRM.match(body.message))
        return await _advance(
            request, runs, runs.open(context, record, run, allow_writes=allow_writes)
        )
    task = asyncio.create_task(run())
    try:
        while not task.done():
            if await request.is_disconnected():
                task.cancel()
                raise asyncio.CancelledError()
            await asyncio.wait({task}, timeout=0.1)
        return await task
    finally:
        if not task.done():
            task.cancel()
        with suppress(asyncio.CancelledError):
            await task
