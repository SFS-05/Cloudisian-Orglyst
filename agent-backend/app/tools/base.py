"""The tool contract.

A tool is a narrow, named, versioned capability with a typed input schema, a
typed output schema, a declared risk level and explicit permissions. The future
planner will choose among these definitions; it will never reach past them to a
Salesforce client.

Two invariants shape everything here:

1. **Execution context is not an argument.** Tenant, org and connection are
   resolved from the authenticated request and handed to the tool in `ToolScope`.
   No tool input schema may contain them, so a model that invents a
   `connection_id` cannot redirect a read — `ToolRegistry.register` rejects such
   a schema at registration time.
2. **Absence of evidence is a state, not an empty result.** `ToolStatus`
   distinguishes UNSUPPORTED and UNAUTHORIZED from an honest empty SUCCESS, so a
   capability gap can never be read as "there is nothing there".
"""

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from datetime import datetime
from enum import StrEnum
from typing import Any
from uuid import UUID, uuid4

from pydantic import BaseModel, Field, JsonValue

from app.common.models import StrictModel
from app.intelligence.evidence import Evidence
from app.salesforce.api_models import Coverage
from app.salesforce.models import SalesforceConnection
from app.security.authorization import ToolRisk
from app.security.tenant import TenantContext

# Field names a tool may never accept as input. Execution context is resolved
# from the authenticated request; accepting any of these would let a caller —
# or a model — assert its own tenancy.
RESERVED_INPUT_FIELDS = frozenset(
    {
        "tenant_id",
        "org_id",
        "connection_id",
        "user_id",
        "access_token",
        "refresh_token",
        "instance_url",
        "url",
        "endpoint",
        "host",
        "request_id",
    }
)


class ToolStatus(StrEnum):
    """The real outcome of an execution.

    UNSUPPORTED and UNAUTHORIZED exist so a capability gap or a permission
    failure is never flattened into an empty successful result.
    """

    SUCCESS = "success"
    PARTIAL = "partial"
    UNSUPPORTED = "unsupported"
    FAILED = "failed"
    TIMEOUT = "timeout"
    UNAUTHORIZED = "unauthorized"


class ToolOutput(StrictModel):
    """Base class for every tool's typed payload.

    Subclasses add their own fields. These four are the envelope the executor
    promotes into `ToolResult`.
    """

    evidence: tuple[Evidence, ...] = Field(default=(), max_length=100)
    status: ToolStatus = ToolStatus.SUCCESS
    coverage: Coverage = Coverage.COMPLETE
    warnings: tuple[str, ...] = Field(default=(), max_length=20)


@dataclass(frozen=True)
class ToolParameter:
    """One input parameter, described for a future LLM schema adapter."""

    name: str
    description: str
    required: bool = True


@dataclass(frozen=True)
class ToolDefinition:
    """Everything the registry and a future planner need to know about a tool.

    Provider-neutral by design: nothing here is shaped for OpenAI, Anthropic,
    Ollama or vLLM. `app/tools/schema.py` converts it.
    """

    name: str
    description: str
    required_permissions: frozenset[str]
    risk: ToolRisk
    version: int = 1
    # Per-tool ceiling. The executor enforces it; a tool cannot opt out.
    timeout_seconds: float = 20.0
    parameters: tuple[ToolParameter, ...] = ()
    # What the caller gets back, in words — the planner reasons about this.
    returns: str = ""
    # What this tool cannot establish. Stated up front so a planner does not
    # ask it for something it will never be able to prove.
    limitations: tuple[str, ...] = ()

    source: str = "native"
    mcp_server: str | None = None
    mcp_tool_name: str | None = None
    read_only: bool = True
    destructive: bool = False
    # The executor refuses to run this tool without a confirmation that names
    # this exact tool and these exact arguments.
    requires_confirmation: bool = False
    input_json_schema: dict[str, JsonValue] | None = None
    annotations: dict[str, JsonValue] = field(default_factory=dict)

    @property
    def qualified_name(self) -> str:
        return f"{self.name}.v{self.version}"


@dataclass(frozen=True)
class ToolScope:
    """Authenticated execution context. Never assembled from tool arguments."""

    context: TenantContext
    org_id: str | None = None
    connection_id: UUID | None = None
    # Resolved by the executor through SalesforceConnectionService, which
    # enforces tenant and user ownership. A tool receives it already verified.
    connection: SalesforceConnection | None = None
    salesforce_user_id: str | None = None
    request_id: UUID = field(default_factory=uuid4)


class ToolRef(StrictModel):
    name: str = Field(max_length=64)
    version: int = Field(ge=1)


class ToolExecutionMetadata(StrictModel):
    """Observability for one execution.

    Carries identifiers and categories only — no arguments, no headers, no
    response body. Tool arguments can contain filter values.
    """

    request_id: UUID
    tenant_id: UUID
    org_id: str | None = None
    connection_id: UUID | None = None
    duration_ms: float = Field(ge=0)
    error_category: str | None = Field(default=None, max_length=64)
    # FailureKind value; a stable classification the UI and logs can act on.
    failure: str | None = Field(default=None, max_length=64)
    occurred_at: datetime


class ToolResult(StrictModel):
    """The single shape every execution returns."""

    tool: ToolRef
    status: ToolStatus
    data: dict[str, JsonValue] = Field(default_factory=dict)
    evidence: tuple[Evidence, ...] = Field(default=(), max_length=100)
    coverage: Coverage = Coverage.COMPLETE
    warnings: tuple[str, ...] = Field(default=(), max_length=20)
    metadata: ToolExecutionMetadata

    @property
    def succeeded(self) -> bool:
        return self.status in {ToolStatus.SUCCESS, ToolStatus.PARTIAL}


class Tool[InputT: BaseModel, OutputT: ToolOutput](ABC):
    definition: ToolDefinition
    input_schema: type[InputT]
    output_schema: type[OutputT]

    @abstractmethod
    async def execute(self, scope: ToolScope, arguments: InputT) -> OutputT: ...


def envelope_fields() -> frozenset[str]:
    """Names owned by `ToolOutput`, excluded from a result's `data`."""
    return frozenset(ToolOutput.model_fields)


def project_data(output: ToolOutput) -> dict[str, JsonValue]:
    """The tool-specific half of an output, with the envelope removed."""
    dumped: dict[str, Any] = output.model_dump(mode="json")
    reserved = envelope_fields()
    return {key: value for key, value in dumped.items() if key not in reserved}
