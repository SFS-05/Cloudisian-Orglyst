"""Salesforce MCP gateway: one provider over the data and platform servers.

    sobject-all  (data, required)   -> records: schema, query, search, relationships,
                                       and create/update/delete when policy allows
    headless-360 (platform, optional) -> Setup/metadata/admin: discover, describe,
                                       dispatch (confirmed), dispatch_readonly

Every discovered tool is evaluated against the locally reviewed catalog and the
AgentPermissionPolicy; the decision and its reason are kept for the catalog
endpoint. A platform-server outage never blocks data questions: the platform
server is connected in the background and used only once it is up.
"""

from dataclasses import dataclass
from typing import Literal, Protocol
from uuid import UUID

from mcp.types import Tool

from app.agent.policy import AgentPermissionPolicy, Capability
from app.agent.tool_executor import ConfirmationLedger, ToolExecutor
from app.agent.tool_registry import ToolRegistry
from app.common.errors import ApplicationError, FailureKind
from app.config.settings import Settings
from app.salesforce.connection_models import ConnectionRecord
from app.salesforce.connections import SalesforceConnectionService
from app.salesforce.mcp_adapter import MCPFlowTool, MCPReadTool, MCPWriteTool
from app.salesforce.mcp_client import HostedMCPClient, MCPState
from app.salesforce.mcp_policy import SOBJECT_SERVERS, ToolDecision, evaluate
from app.salesforce.metadata import ReadOnlyMetadataClient
from app.salesforce.metadata_tools import (
    CreateFieldTool,
    CreateObjectTool,
    GrantAccessTool,
    MetadataCapabilityTool,
    MetadataFieldTool,
    MetadataLookupTool,
    dispatch_contract_ok,
)
from app.security.authorization import require_permission
from app.security.tenant import TenantContext

PLATFORM_SERVER = "headless-360"
ServerRole = Literal["data", "platform", "metadata", "api_context"]
ADDITIONAL_ROLES: dict[str, ServerRole] = {
    "metadata-experts": "metadata",
    "salesforce-api-context": "api_context",
}


def _label(server: str) -> str:
    if server == PLATFORM_SERVER:
        return "Salesforce platform MCP (Headless 360)"
    return f"Salesforce MCP server {server}"


@dataclass(frozen=True)
class PreparedCapabilities:
    executor: ToolExecutor
    discovered: tuple[str, ...] = ()
    allowed_count: int = 0
    blocked_count: int = 0
    warnings: tuple[str, ...] = ()
    decisions: tuple[ToolDecision, ...] = ()
    platform_available: bool = False
    # Reviewed metadata operations built on headless-360 dispatch: name -> why
    # it is available or not. Diagnostics only.
    metadata: tuple[tuple[str, bool, str], ...] = ()


@dataclass(frozen=True)
class ServerStatus:
    """One MCP server's state for status reporting. No credentials."""

    server: str
    role: ServerRole
    state: MCPState
    failure: FailureKind | None = None
    session: str | None = None
    discovered: int = 0
    allowed: int = 0


@dataclass(frozen=True)
class CapabilityStatus:
    """Status-poll view: no network, no credentials, last-known discovery kept."""

    state: MCPState
    discovered: tuple[str, ...] = ()
    allowed_count: int = 0
    blocked_count: int = 0
    failure: FailureKind | None = None
    session: str | None = None
    exposed: tuple[str, ...] = ()
    servers: tuple[ServerStatus, ...] = ()


class SalesforceCapabilityProvider(Protocol):
    async def prepare(
        self, context: TenantContext, connection: ConnectionRecord
    ) -> PreparedCapabilities: ...

    async def status(
        self, context: TenantContext, connection: ConnectionRecord
    ) -> CapabilityStatus: ...

    async def forget(self, connection_id: UUID) -> None: ...


class HostedMCPProvider:
    def __init__(
        self,
        settings: Settings,
        connections: SalesforceConnectionService,
        client: HostedMCPClient | None = None,
        metadata: ReadOnlyMetadataClient | None = None,
        *,
        permission: AgentPermissionPolicy | None = None,
        confirmations: ConfirmationLedger | None = None,
    ) -> None:
        self.settings, self.connections = settings, connections
        # HostedMCPClient (opt-in MCP provider) or DirectSalesforceClient: the same interface.
        self.client = client or HostedMCPClient(settings, connections)
        self.metadata = metadata
        self.permission = permission or AgentPermissionPolicy.from_settings(settings)
        self.confirmations = confirmations
        # Built registries, reused until discovery or the grant changes.
        self._prepared: dict[UUID, tuple[tuple[object, ...], PreparedCapabilities]] = {}

    def _endpoints(self) -> list[tuple[str, str, ServerRole]]:
        primary_server = self.settings.mcp_server_url.rsplit("/", 1)[-1]
        endpoints: list[tuple[str, str, ServerRole]] = [
            (primary_server, self.settings.mcp_server_url, "data")
        ]
        if not getattr(self.client, "supports_platform", True):
            # Direct REST access serves the record tools only; no MCP server is contacted.
            return endpoints
        if self.settings.mcp_headless_url:
            endpoints.append((PLATFORM_SERVER, self.settings.mcp_headless_url, "platform"))
        for name, url in self.settings.mcp_additional_urls:
            endpoints.append((name, url, ADDITIONAL_ROLES[name]))
        return endpoints

    async def status(
        self, context: TenantContext, connection: ConnectionRecord
    ) -> CapabilityStatus:
        url = self.settings.mcp_server_url
        snapshot = self.client.snapshot(connection.connection_id, url)
        prepared: PreparedCapabilities | None = None
        if snapshot.state is MCPState.CONNECTED:
            try:
                prepared = await self.prepare(context, connection)
            except ApplicationError:
                snapshot = self.client.snapshot(connection.connection_id, url)
        else:
            # Recover in the background; the poll reports the transition.
            self.client.warm(context, connection, url)
        if prepared is None:
            cached = self._prepared.get(connection.connection_id)
            prepared = cached[1] if cached else None
        exposed = (
            tuple(
                tool.definition.name
                for tool in prepared.executor.registry.list()
                if tool.definition.required_permissions.issubset(context.permissions)
            )
            if prepared
            else ()
        )
        servers = []
        for server, server_url, role in self._endpoints():
            view = self.client.snapshot(connection.connection_id, server_url)
            decisions = [d for d in (prepared.decisions if prepared else ()) if d.server == server]
            servers.append(
                ServerStatus(
                    server=server,
                    role=role,
                    state=view.state,
                    failure=view.failure,
                    session=view.session,
                    discovered=len(decisions),
                    allowed=sum(1 for d in decisions if d.allowed),
                )
            )
        return CapabilityStatus(
            state=snapshot.state,
            discovered=prepared.discovered if prepared else (),
            allowed_count=prepared.allowed_count if prepared else 0,
            blocked_count=prepared.blocked_count if prepared else 0,
            failure=snapshot.failure,
            session=snapshot.session,
            exposed=exposed,
            servers=tuple(servers),
        )

    async def forget(self, connection_id: UUID) -> None:
        self._prepared.pop(connection_id, None)
        await self.client.forget(connection_id)

    async def prepare(
        self, context: TenantContext, connection: ConnectionRecord
    ) -> PreparedCapabilities:
        require_permission(context, "salesforce:mcp:read")
        warnings: list[str] = []
        found: list[tuple[str, str, tuple[Tool, ...]]] = []
        platform_available = False
        for server, url, role in self._endpoints():
            if role != "data":
                # Never make a data question wait for a secondary server.
                if self.client.snapshot(connection.connection_id, url).state is not (
                    MCPState.CONNECTED
                ):
                    self.client.warm(context, connection, url)
                    warnings.append(
                        f"{_label(server)} is not connected; record operations remain available."
                    )
                    continue
            try:
                remote_tools = await self.client.discover(context, connection, url)
            except ApplicationError:
                if role == "data":
                    raise
                warnings.append(
                    f"{_label(server)} is unavailable; record operations remain available."
                )
                continue
            platform_available = platform_available or role == "platform"
            found.append((server, url, remote_tools))
        key: tuple[object, ...] = (
            connection.scopes,
            self.permission,
            tuple(
                (url, self.client.snapshot(connection.connection_id, url).generation)
                for _, url, _ in found
            ),
            tuple(warnings),
        )
        cached = self._prepared.get(connection.connection_id)
        if cached is not None and cached[0] == key:
            return cached[1]
        registry = ToolRegistry(self.permission.tool_risks)
        decisions: list[ToolDecision] = []
        for server, url, remote_tools in found:
            for remote in remote_tools:
                decision = evaluate(remote, server, self.permission)
                decisions.append(decision)
                if decision.policy is None or decision.capability is None:
                    continue
                if decision.capability.read_only:
                    registry.register(
                        MCPReadTool(self.client, connection, url, server, remote, decision.policy)
                    )
                else:
                    registry.register(
                        MCPWriteTool(
                            self.client,
                            connection,
                            url,
                            server,
                            remote,
                            decision.policy,
                            decision.capability,
                        )
                    )
                if server in SOBJECT_SERVERS and remote.name == "soqlQuery":
                    registry.register(
                        MCPFlowTool(self.client, connection, url, server, remote, self.metadata)
                    )
        metadata = self._register_metadata(connection, found, registry)
        allowed_count = sum(1 for d in decisions if d.allowed)
        prepared = PreparedCapabilities(
            ToolExecutor(registry, connections=self.connections, confirmations=self.confirmations),
            # Names are bounded for diagnostics; never display untrusted descriptions.
            tuple(f"{d.server}/{d.name[:64]}" for d in decisions),
            allowed_count,
            len(decisions) - allowed_count,
            tuple(warnings),
            tuple(decisions),
            platform_available,
            metadata,
        )
        self._prepared[connection.connection_id] = (key, prepared)
        return prepared

    def _register_metadata(
        self,
        connection: ConnectionRecord,
        found: list[tuple[str, str, tuple[Tool, ...]]],
        registry: ToolRegistry,
    ) -> tuple[tuple[str, bool, str], ...]:
        """Custom objects and fields over headless-360 dispatch, fixed operations only."""
        platform = next(
            ((url, tools) for server, url, tools in found if server == PLATFORM_SERVER), None
        )
        if platform is None:
            return (("metadata", False, "Headless 360 is not connected."),)
        url, tools = platform
        by_name = {tool.name: tool for tool in tools}
        version = self.settings.salesforce_api_version
        notes: list[tuple[str, bool, str]] = []
        reader = by_name.get("dispatch_readonly")
        if reader is not None and dispatch_contract_ok(reader):
            registry.register(MetadataLookupTool(self.client, connection, url, reader, version))
            registry.register(MetadataFieldTool(self.client, connection, url, reader, version))
            registry.register(MetadataCapabilityTool(self.client, connection, url, reader, version))
            notes.append(("metadata read", True, "Fixed Tooling API reads via dispatch_readonly."))
        else:
            notes.append(("metadata read", False, "dispatch_readonly is missing or changed."))
        writer = by_name.get("dispatch")
        if writer is None or not dispatch_contract_ok(writer):
            notes.append(("metadata create", False, "dispatch is missing or changed."))
        elif not self.permission.allows(Capability.ALLOW_METADATA):
            notes.append(
                (
                    "metadata create",
                    False,
                    f"Agent mode '{self.permission.mode.value}' does not include ALLOW_METADATA.",
                )
            )
        else:
            registry.register(CreateObjectTool(self.client, connection, url, writer, version))
            registry.register(CreateFieldTool(self.client, connection, url, writer, version))
            if reader is not None and dispatch_contract_ok(reader):
                registry.register(
                    GrantAccessTool(self.client, connection, url, reader, writer, version)
                )
            notes.append(
                ("metadata create", True, "Custom object/field creation; always confirmed.")
            )
        return tuple(notes)

    def remote_tool(self, connection_id: UUID, server: str, name: str) -> Tool | None:
        """The discovered definition of one tool, from the manager's cache."""
        for endpoint, url, _ in self._endpoints():
            if endpoint == server:
                return self.client.cached_tool(connection_id, url, name)
        return None


class NativeApiProvider:
    def __init__(self, executor: ToolExecutor) -> None:
        self.executor = executor

    async def prepare(
        self, context: TenantContext, connection: ConnectionRecord
    ) -> PreparedCapabilities:
        context.require_tenant(connection.tenant_id)
        return PreparedCapabilities(
            self.executor,
            warnings=("Native API provider explicitly selected; this is not an MCP demo run.",),
        )

    async def status(
        self, context: TenantContext, connection: ConnectionRecord
    ) -> CapabilityStatus:
        context.require_tenant(connection.tenant_id)
        names = tuple(tool.definition.name for tool in self.executor.registry.list())
        return CapabilityStatus(MCPState.IDLE, names, len(names), 0, exposed=names)

    async def forget(self, connection_id: UUID) -> None:
        return None
