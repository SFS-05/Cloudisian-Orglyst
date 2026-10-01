"""The single tool execution path.

Every execution follows the same sequence, and there is no other way in:

    resolve authenticated context
      -> look up tool
      -> authorize (permissions + risk)
      -> charge the execution budget
      -> resolve the Salesforce connection by ownership
      -> validate input strictly
      -> execute under a timeout
      -> re-validate output
      -> verify evidence tenancy
      -> return a typed ToolResult

`ToolRouter` delegates here, so the orchestrator's existing path gains all of
this without a second implementation.

The executor translates typed errors into a `ToolResult` status rather than
letting them escape as HTTP errors. That is deliberate: a planner needs to see
"this tool was unauthorized" as a result it can reason about, not as a request
failure. Errors that indicate the *caller* is wrong — a bad tool name, a
malformed argument, an exhausted budget — still raise, because those are bugs
rather than findings.
"""

import asyncio
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any, Protocol
from uuid import UUID, uuid4

from pydantic import JsonValue

from app.agent.evidence_manager import EvidenceManager
from app.agent.guardrails import ExecutionBudget
from app.agent.tool_registry import RegisteredTool, ToolRegistry
from app.common.errors import (
    ApplicationError,
    AuthenticationError,
    AuthorizationError,
    ConfirmationRequiredError,
    FailureKind,
    ResourceLimitError,
    SalesforceError,
    SalesforceRateLimitError,
    SalesforceTimeoutError,
    TenantIsolationError,
    ToolValidationError,
)
from app.persistence.connections import ConnectionNotFoundError
from app.salesforce.api_models import Coverage
from app.salesforce.transport import SalesforceUnsupportedError
from app.security.authorization import authorize_tool
from app.security.tenant import TenantContext
from app.tools.base import (
    ToolExecutionMetadata,
    ToolOutput,
    ToolRef,
    ToolResult,
    ToolScope,
    ToolStatus,
    project_data,
)


class ConfirmationLedger(Protocol):
    """Grants a mutating call only if the user confirmed exactly that call.

    `consume` returns True once per confirmed (tool, arguments) pair and marks it
    used, so a replayed or altered confirmation can never execute a mutation.
    """

    def consume(
        self,
        context: TenantContext,
        action_id: UUID,
        tool: str,
        arguments: dict[str, JsonValue],
    ) -> bool: ...


class ConnectionResolver(Protocol):
    """What the executor needs from Phase 2's connection service.

    Structural, and narrow on purpose: the executor resolves a connection and
    nothing else, so ownership enforcement stays in the service that owns the
    store. SalesforceConnectionService satisfies this without importing it.
    """

    async def get(self, context: TenantContext, connection_id: UUID) -> Any: ...


# Failures that describe a finding about the org or the grant, and should reach
# a planner as a status it can act on rather than as a transport error.
_STATUS_FOR_ERROR: tuple[tuple[type[ApplicationError], ToolStatus, str], ...] = (
    (SalesforceUnsupportedError, ToolStatus.UNSUPPORTED, "unsupported"),
    # A connection the caller cannot resolve is an ownership outcome, not an
    # unknown failure. It must never read as "the tool found nothing".
    (ConnectionNotFoundError, ToolStatus.UNAUTHORIZED, "connectionNotFound"),
    (SalesforceTimeoutError, ToolStatus.TIMEOUT, "timeout"),
    (SalesforceRateLimitError, ToolStatus.FAILED, "rateLimit"),
    (AuthenticationError, ToolStatus.UNAUTHORIZED, "authentication"),
    (TenantIsolationError, ToolStatus.UNAUTHORIZED, "tenantIsolation"),
    (AuthorizationError, ToolStatus.UNAUTHORIZED, "authorization"),
    (SalesforceError, ToolStatus.FAILED, "salesforce"),
)


class ToolExecutor:
    def __init__(
        self,
        registry: ToolRegistry,
        *,
        connections: ConnectionResolver | None = None,
        observer: Callable[[ToolResult], None] | None = None,
        confirmations: ConfirmationLedger | None = None,
    ) -> None:
        self._registry = registry
        self._connections = connections
        self._observer = observer
        self._confirmations = confirmations

    @property
    def registry(self) -> ToolRegistry:
        return self._registry

    async def execute_output(
        self,
        context: TenantContext,
        name: str,
        arguments: dict[str, JsonValue],
        budget: ExecutionBudget,
        *,
        version: int | None = None,
        connection_id: UUID | None = None,
        request_id: UUID | None = None,
        confirmation: UUID | None = None,
    ) -> tuple[RegisteredTool, ToolScope, ToolOutput]:
        """Run a tool and return its concrete typed output.

        Raises on every failure. `execute` wraps this and converts failures into
        a status instead — one path, two contracts, so the strict caller and the
        planner-facing caller cannot drift apart.
        """
        correlation = request_id or uuid4()
        tool = self._registry.get(name, version)
        authorize_tool(
            context,
            tool.definition.required_permissions,
            tool.definition.risk,
            self._registry.allowed_risks,
        )
        if tool.definition.requires_confirmation and (
            confirmation is None
            or self._confirmations is None
            or not self._confirmations.consume(
                context, confirmation, tool.definition.name, arguments
            )
        ):
            raise ConfirmationRequiredError()
        budget.next_tool_call()

        scope = await self._scope(context, connection_id, correlation)
        async with asyncio.timeout(tool.definition.timeout_seconds):
            output = await tool.invoke(scope, arguments)
        self._verify_evidence(scope, output)
        return tool, scope, output

    async def execute(
        self,
        context: TenantContext,
        name: str,
        arguments: dict[str, JsonValue],
        budget: ExecutionBudget,
        *,
        version: int | None = None,
        connection_id: UUID | None = None,
        request_id: UUID | None = None,
        confirmation: UUID | None = None,
    ) -> ToolResult:
        started = datetime.now(UTC)
        correlation = request_id or uuid4()

        # An unknown tool, a malformed argument or an exhausted budget is a
        # caller error, not a finding: those still raise.
        try:
            tool, scope, output = await self.execute_output(
                context,
                name,
                arguments,
                budget,
                version=version,
                connection_id=connection_id,
                request_id=correlation,
                confirmation=confirmation,
            )
        except (ToolValidationError, ResourceLimitError):
            raise
        except asyncio.CancelledError:
            raise
        except TimeoutError:
            return self._failure(
                self._registry.get(name, version),
                ToolScope(context=context, request_id=correlation),
                started,
                ToolStatus.TIMEOUT,
                "timeout",
                failure=FailureKind.MCP_TIMEOUT,
                detail="The Salesforce read exceeded its time budget.",
            )
        except ApplicationError as error:
            status, category = self._classify(error)
            return self._failure(
                self._registry.get(name, version),
                ToolScope(context=context, request_id=correlation),
                started,
                status,
                category,
                failure=error.failure,
                # Public messages are written for callers; never upstream text.
                detail=error.public_message,
            )
        return self._success(tool, scope, started, output)

    # --- internals ---------------------------------------------------------

    async def _scope(
        self, context: TenantContext, connection_id: UUID | None, request_id: UUID
    ) -> ToolScope:
        """Build the scope, resolving the connection through its owner service.

        The connection id comes from the authenticated request, never from tool
        arguments, and ownership is enforced inside the service. A tool receives
        a connection it is already entitled to use, or the lookup raises.
        """
        if connection_id is None or self._connections is None:
            return ToolScope(context=context, request_id=request_id)
        record = await self._connections.get(context, connection_id)
        connection = getattr(record, "to_transport", lambda: record)()
        return ToolScope(
            context=context,
            org_id=getattr(record, "org_id", None),
            connection_id=connection_id,
            connection=connection,
            salesforce_user_id=getattr(record, "salesforce_user_id", None),
            request_id=request_id,
        )

    def _verify_evidence(self, scope: ToolScope, output: ToolOutput) -> None:
        """Evidence must belong to the scope that produced it."""
        if not output.evidence:
            return
        if scope.org_id is None or scope.connection_id is None:
            raise ToolValidationError()
        EvidenceManager().validate(
            scope.context, output.evidence, scope.org_id, scope.connection_id
        )

    @staticmethod
    def _classify(error: ApplicationError) -> tuple[ToolStatus, str]:
        for error_type, status, category in _STATUS_FOR_ERROR:
            if isinstance(error, error_type):
                return status, category
        return ToolStatus.FAILED, "unknown"

    def _metadata(
        self,
        scope: ToolScope,
        started: datetime,
        category: str | None,
        failure: FailureKind | None = None,
    ) -> ToolExecutionMetadata:
        now = datetime.now(UTC)
        return ToolExecutionMetadata(
            request_id=scope.request_id,
            tenant_id=scope.context.tenant_id,
            org_id=scope.org_id,
            connection_id=scope.connection_id,
            duration_ms=max(0.0, (now - started).total_seconds() * 1000),
            error_category=category,
            failure=failure.value if failure else None,
            occurred_at=now,
        )

    def _success(
        self, tool: RegisteredTool, scope: ToolScope, started: datetime, output: ToolOutput
    ) -> ToolResult:
        result = ToolResult(
            tool=ToolRef(name=tool.definition.name, version=tool.definition.version),
            status=output.status,
            data=project_data(output),
            evidence=output.evidence,
            coverage=output.coverage,
            warnings=output.warnings,
            metadata=self._metadata(scope, started, None),
        )
        self._emit(result)
        return result

    def _failure(
        self,
        tool: RegisteredTool,
        scope: ToolScope,
        started: datetime,
        status: ToolStatus,
        category: str,
        *,
        failure: FailureKind | None = None,
        detail: str | None = None,
    ) -> ToolResult:
        warnings: tuple[str, ...] = (f"Execution ended with status {status.value}.",)
        if detail:
            warnings += (detail,)
        result = ToolResult(
            tool=ToolRef(name=tool.definition.name, version=tool.definition.version),
            status=status,
            data={},
            evidence=(),
            # A failure establishes nothing about the org, so coverage is
            # UNAVAILABLE rather than an empty COMPLETE.
            coverage=Coverage.FAILED,
            warnings=warnings,
            metadata=self._metadata(scope, started, category, failure),
        )
        self._emit(result)
        return result

    def _emit(self, result: ToolResult) -> None:
        if self._observer is not None:
            self._observer(result)
