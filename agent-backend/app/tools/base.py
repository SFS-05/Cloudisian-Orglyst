from abc import ABC, abstractmethod
from dataclasses import dataclass
from uuid import UUID

from pydantic import BaseModel, Field

from app.common.models import StrictModel
from app.intelligence.evidence import Evidence
from app.security.authorization import ToolRisk
from app.security.tenant import TenantContext


class ToolOutput(StrictModel):
    evidence: tuple[Evidence, ...] = Field(default=(), max_length=100)


@dataclass(frozen=True)
class ToolDefinition:
    name: str
    description: str
    required_permissions: frozenset[str]
    risk: ToolRisk


@dataclass(frozen=True)
class ToolScope:
    context: TenantContext
    org_id: str | None = None
    connection_id: UUID | None = None


class Tool[InputT: BaseModel, OutputT: ToolOutput](ABC):
    definition: ToolDefinition
    input_schema: type[InputT]
    output_schema: type[OutputT]

    @abstractmethod
    async def execute(self, scope: ToolScope, arguments: InputT) -> OutputT: ...
