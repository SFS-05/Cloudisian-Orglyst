"""Agent permission policy: what the agent may do, decided in code before execution.

The demo began read-only by construction. Writes are now a *policy*, not an
absence: a mode picks the ceiling, confirmation rules pick what needs a human,
and platform (Setup/metadata/admin) actions need an explicit operation allowlist.

Salesforce remains the final authority: object permissions, field-level
security, sharing and user permissions still apply to every call, and a
Salesforce denial is reported as such.
"""

from dataclasses import dataclass
from enum import StrEnum

from app.config.settings import Settings
from app.security.authorization import ToolRisk


class ActionRisk(StrEnum):
    ANALYSIS = "ANALYSIS"  # schema, discovery, describe
    READ = "READ"  # records, queries, searches
    WRITE = "WRITE"  # create / update records
    DESTRUCTIVE = "DESTRUCTIVE"  # delete records
    METADATA = "METADATA"  # custom objects, fields: org configuration
    ADMIN = "ADMIN"  # metadata, users, permissions, Apex, Setup


class AgentMode(StrEnum):
    READ_ONLY = "read_only"
    SAFE_WRITE = "safe_write"
    FULL_AGENT = "full_agent"


class Capability(StrEnum):
    ALLOW_READ = "ALLOW_READ"
    ALLOW_SEARCH = "ALLOW_SEARCH"
    ALLOW_QUERY = "ALLOW_QUERY"
    ALLOW_RELATIONSHIP = "ALLOW_RELATIONSHIP"
    ALLOW_CREATE = "ALLOW_CREATE"
    ALLOW_UPDATE = "ALLOW_UPDATE"
    ALLOW_DELETE = "ALLOW_DELETE"
    ALLOW_PLATFORM_ACTIONS = "ALLOW_PLATFORM_ACTIONS"
    ALLOW_METADATA = "ALLOW_METADATA"


_READS = frozenset(
    {
        Capability.ALLOW_READ,
        Capability.ALLOW_SEARCH,
        Capability.ALLOW_QUERY,
        Capability.ALLOW_RELATIONSHIP,
    }
)
MODE_CAPABILITIES: dict[AgentMode, frozenset[Capability]] = {
    AgentMode.READ_ONLY: _READS,
    AgentMode.SAFE_WRITE: _READS
    | {Capability.ALLOW_CREATE, Capability.ALLOW_UPDATE, Capability.ALLOW_DELETE},
    AgentMode.FULL_AGENT: _READS
    | {
        Capability.ALLOW_CREATE,
        Capability.ALLOW_UPDATE,
        Capability.ALLOW_DELETE,
        Capability.ALLOW_PLATFORM_ACTIONS,
        Capability.ALLOW_METADATA,
    },
}
TOOL_RISK: dict[ActionRisk, ToolRisk] = {
    ActionRisk.ANALYSIS: ToolRisk.ANALYSIS,
    ActionRisk.READ: ToolRisk.READ_ONLY,
    ActionRisk.WRITE: ToolRisk.MUTATING,
    ActionRisk.DESTRUCTIVE: ToolRisk.DESTRUCTIVE,
    ActionRisk.METADATA: ToolRisk.ADMIN,
    ActionRisk.ADMIN: ToolRisk.ADMIN,
}


@dataclass(frozen=True)
class AgentPermissionPolicy:
    mode: AgentMode
    capabilities: frozenset[Capability]
    confirm_writes: bool
    # Platform (headless-360) operations explicitly enabled for dispatch.
    platform_operations: frozenset[str]

    @classmethod
    def from_settings(cls, settings: Settings) -> "AgentPermissionPolicy":
        mode = AgentMode(settings.agent_mode)
        return cls(
            mode=mode,
            capabilities=MODE_CAPABILITIES[mode],
            confirm_writes=settings.agent_confirm_writes,
            platform_operations=frozenset(settings.agent_platform_operations),
        )

    def allows(self, capability: Capability) -> bool:
        return capability in self.capabilities

    @property
    def tool_risks(self) -> frozenset[ToolRisk]:
        """The ceiling handed to the registry and executor."""
        risks = {ToolRisk.READ_ONLY, ToolRisk.ANALYSIS}
        if self.allows(Capability.ALLOW_CREATE) or self.allows(Capability.ALLOW_UPDATE):
            risks.add(ToolRisk.MUTATING)
        if self.allows(Capability.ALLOW_DELETE):
            risks.add(ToolRisk.DESTRUCTIVE)
        if self.allows(Capability.ALLOW_PLATFORM_ACTIONS) or self.allows(Capability.ALLOW_METADATA):
            risks.add(ToolRisk.ADMIN)
        return frozenset(risks)

    def requires_confirmation(self, risk: ActionRisk) -> bool:
        """Deletes, metadata and admin actions always need a human; writes by policy."""
        if risk in {ActionRisk.DESTRUCTIVE, ActionRisk.METADATA, ActionRisk.ADMIN}:
            return True
        return risk is ActionRisk.WRITE and self.confirm_writes

    def platform_operation_enabled(self, operation: str) -> bool:
        return self.allows(Capability.ALLOW_PLATFORM_ACTIONS) and (
            "*" in self.platform_operations or operation in self.platform_operations
        )
