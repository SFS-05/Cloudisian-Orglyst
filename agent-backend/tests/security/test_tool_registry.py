"""Phase 4: registry, executor and tool-contract security.

Every test here asserts a *failure* is safe, or that a state is preserved
rather than flattened. The happy path is covered in the chain test at the end.
"""

import asyncio
from datetime import UTC, datetime
from uuid import UUID, uuid4

import httpx
import pytest
from pydantic import JsonValue, SecretStr

from app.agent.guardrails import ExecutionBudget
from app.agent.tool_executor import ToolExecutor
from app.agent.tool_registry import DuplicateToolError, ToolRegistry
from app.common.errors import (
    ResourceLimitError,
    ToolAuthorizationError,
    ToolValidationError,
)
from app.common.models import StrictModel
from app.config.settings import Settings
from app.intelligence.evidence import Completeness, Evidence, EvidenceSystem, Grounding
from app.persistence.connections import (
    ConnectionNotFoundError,
    EncryptedSecretVault,
    InMemoryConnectionStore,
)
from app.salesforce.api_models import Coverage
from app.salesforce.connection_models import SalesforceIdentity, StoredCredentials
from app.salesforce.connections import SalesforceConnectionService
from app.salesforce.metadata import ReadOnlyMetadataClient
from app.salesforce.models import OAuthAccessToken, SalesforceConnection
from app.salesforce.oauth import SalesforceAuthService
from app.salesforce.rest import ReadOnlySalesforceRESTClient
from app.salesforce.tooling import ReadOnlyToolingClient
from app.salesforce.transport import (
    SalesforceTransport,
    SalesforceUnauthorizedError,
    SalesforceUnsupportedError,
)
from app.security.authorization import ToolRisk
from app.security.crypto import SecretCipher, generate_key
from app.security.tenant import TenantContext
from app.tools.base import (
    ToolDefinition,
    ToolOutput,
    ToolResult,
    ToolScope,
    ToolStatus,
)
from app.tools.salesforce_tools import (
    SEARCHABLE,
    GetApexClassTool,
    GetFieldTool,
    GetFlowTool,
    GetObjectTool,
    SalesforceToolDeps,
    SearchMetadataTool,
    salesforce_tools,
)
from app.tools.schema import assert_no_context_parameters, catalogue
from app.tools.status import BackendStatusTool

ORG = "00D000000000001"
TOKEN = "sf-access-token-never-log"
PERMS = frozenset(
    {
        "backend:status",
        "salesforce:metadata:read",
        "salesforce:schema:read",
        "salesforce:data:read",
        "salesforce:limits:read",
    }
)


@pytest.fixture
def context() -> TenantContext:
    return TenantContext(tenant_id=uuid4(), user_id=uuid4(), permissions=PERMS)


@pytest.fixture
def connection(context) -> SalesforceConnection:
    return SalesforceConnection(
        connection_id=uuid4(),
        tenant_id=context.tenant_id,
        org_id=ORG,
        instance_url="https://example.my.salesforce.com",
        secret_reference=uuid4(),
    )


class FakeAuth:
    def __init__(self, connection: SalesforceConnection) -> None:
        self.token = OAuthAccessToken(
            access_token=SecretStr(TOKEN),
            tenant_id=connection.tenant_id,
            connection_id=connection.connection_id,
            org_id=connection.org_id,
            expires_at=datetime.now(UTC).replace(year=datetime.now(UTC).year + 1),
        )

    async def access_token(self, context, connection):
        return self.token


def deps_for(handler, connection) -> SalesforceToolDeps:
    http = httpx.AsyncClient(transport=httpx.MockTransport(handler), trust_env=False)
    settings = Settings(_env_file=None, salesforce_max_retries=0)
    transport = SalesforceTransport(http, FakeAuth(connection), settings)
    rest = ReadOnlySalesforceRESTClient(transport, settings)
    return SalesforceToolDeps(
        rest=rest,
        tooling=ReadOnlyToolingClient(transport, settings, rest),
        metadata=ReadOnlyMetadataClient(transport, settings),
    )


def registry_with(*tools) -> ToolRegistry:
    registry = ToolRegistry()
    for tool in tools:
        registry.register(tool)
    return registry


class StaticConnections:
    """Stands in for SalesforceConnectionService in executor-only tests."""

    def __init__(self, connection: SalesforceConnection, *, owner: TenantContext) -> None:
        self._connection = connection
        self._owner = owner

    async def get(self, context: TenantContext, connection_id: UUID):
        if (
            context.tenant_id != self._owner.tenant_id
            or connection_id != self._connection.connection_id
        ):
            raise ConnectionNotFoundError()
        return _Record(self._connection)


class _Record:
    def __init__(self, connection: SalesforceConnection) -> None:
        self.org_id = connection.org_id
        self.salesforce_user_id = "005000000000001"
        self._connection = connection

    def to_transport(self) -> SalesforceConnection:
        return self._connection


# ==========================================================================
# 1-2, 17, 22-23  Registry
# ==========================================================================


def test_unknown_tool_is_rejected():
    registry = registry_with(BackendStatusTool())
    with pytest.raises(ToolValidationError):
        registry.get("no_such_tool")
    assert not registry.has("no_such_tool")
    assert registry.has("backend_status")


def test_duplicate_registration_is_rejected_deterministically():
    registry = registry_with(BackendStatusTool())
    with pytest.raises(DuplicateToolError):
        registry.register(BackendStatusTool())
    assert len(registry) == 1


def test_a_new_version_registers_alongside_the_old_one():
    class V2(BackendStatusTool):
        definition = ToolDefinition(
            name="backend_status",
            version=2,
            description="v2",
            required_permissions=frozenset({"backend:status"}),
            risk=ToolRisk.READ_ONLY,
        )

    registry = registry_with(BackendStatusTool(), V2())
    assert len(registry) == 2
    assert registry.get("backend_status").definition.version == 2, "unpinned resolves to newest"
    assert registry.get("backend_status", 1).definition.version == 1, "pinned stays pinned"


def test_registry_order_is_deterministic(connection):
    deps = deps_for(lambda request: httpx.Response(200, json={}), connection)
    first = registry_with(BackendStatusTool(), *salesforce_tools(deps))
    second = registry_with(*reversed(salesforce_tools(deps)), BackendStatusTool())
    assert [tool.key for tool in first.list()] == [tool.key for tool in second.list()]


def test_registry_rejects_a_tool_with_no_permissions():
    class Unguarded(BackendStatusTool):
        definition = ToolDefinition(
            name="unguarded",
            description="x",
            required_permissions=frozenset(),
            risk=ToolRisk.READ_ONLY,
        )

    with pytest.raises(ValueError):
        registry_with(Unguarded())


@pytest.mark.parametrize("risk", [ToolRisk.MUTATING, ToolRisk.DESTRUCTIVE])
def test_a_write_tool_cannot_be_registered_at_all(risk):
    """Not 'the planner is told not to call it' — it cannot enter the registry."""

    class Dangerous(BackendStatusTool):
        definition = ToolDefinition(
            name="delete_everything",
            description="x",
            required_permissions=frozenset({"backend:status"}),
            risk=risk,
        )

    with pytest.raises(ToolAuthorizationError):
        registry_with(Dangerous())


@pytest.mark.parametrize(
    "field_name", ["tenant_id", "org_id", "connection_id", "url", "instance_url", "access_token"]
)
def test_a_tool_may_not_accept_execution_context_as_input(field_name):
    """Structural: the schema cannot even describe a context parameter."""

    schema = type("Leaky", (StrictModel,), {"__annotations__": {field_name: str}})

    class Leak(BackendStatusTool):
        definition = ToolDefinition(
            name="leaky",
            description="x",
            required_permissions=frozenset({"backend:status"}),
            risk=ToolRisk.READ_ONLY,
        )
        input_schema = schema  # type: ignore[assignment]

    with pytest.raises(ValueError, match="execution context"):
        registry_with(Leak())


@pytest.mark.parametrize("timeout", [0, -1, 500])
def test_absurd_timeouts_are_rejected(timeout):
    class Slow(BackendStatusTool):
        definition = ToolDefinition(
            name="slow",
            description="x",
            required_permissions=frozenset({"backend:status"}),
            risk=ToolRisk.READ_ONLY,
            timeout_seconds=timeout,
        )

    with pytest.raises(ValueError):
        registry_with(Slow())


# ==========================================================================
# 3-6  Input, authorization, context
# ==========================================================================


async def test_malformed_arguments_are_rejected(context):
    executor = ToolExecutor(registry_with(BackendStatusTool()))
    with pytest.raises(ToolValidationError):
        await executor.execute(context, "backend_status", {"unexpected": 1}, ExecutionBudget(2, 2))


async def test_oversized_and_excessive_input_is_rejected(context, connection):
    deps = deps_for(
        lambda request: httpx.Response(200, json={"records": [], "done": True}), connection
    )
    executor = ToolExecutor(
        registry_with(SearchMetadataTool(deps)),
        connections=StaticConnections(connection, owner=context),
    )
    hostile: tuple[dict[str, JsonValue], ...] = (
        {"query": "x" * 5000},
        {"query": "ok", "limit": 10_000},
        {"query": "ok", "limit": 0},
        {"query": ""},
        {"query": "ok", "metadata_type": "SomethingElse"},
    )
    for arguments in hostile:
        with pytest.raises(ToolValidationError):
            await executor.execute(
                context,
                "search_metadata",
                arguments,
                ExecutionBudget(5, 5),
                connection_id=connection.connection_id,
            )


async def test_unauthorized_tool_is_rejected_before_execution(context):
    """Both contracts refuse it: the strict path raises, the planner path
    reports UNAUTHORIZED. Neither lets the tool run."""
    seen = []

    class Spy(BackendStatusTool):
        async def execute(self, scope, arguments):
            seen.append(1)
            return await super().execute(scope, arguments)

    executor = ToolExecutor(registry_with(Spy()))
    stripped = context.model_copy(update={"permissions": frozenset()})

    with pytest.raises(ToolAuthorizationError):
        await executor.execute_output(stripped, "backend_status", {}, ExecutionBudget(2, 2))

    result = await executor.execute(stripped, "backend_status", {}, ExecutionBudget(2, 2))
    assert result.status is ToolStatus.UNAUTHORIZED
    assert seen == [], "the tool body must never run"


async def test_tool_arguments_cannot_override_tenant_org_or_connection(context, connection):
    """The forged values are rejected as unknown fields, never absorbed."""
    seen: list[ToolScope] = []

    class Spy(BackendStatusTool):
        async def execute(self, scope, arguments):
            seen.append(scope)
            return await super().execute(scope, arguments)

    executor = ToolExecutor(
        registry_with(Spy()), connections=StaticConnections(connection, owner=context)
    )
    with pytest.raises(ToolValidationError):
        await executor.execute(
            context,
            "backend_status",
            {"tenant_id": str(uuid4()), "org_id": "00D000000000999"},
            ExecutionBudget(2, 2),
            connection_id=connection.connection_id,
        )

    await executor.execute(
        context,
        "backend_status",
        {},
        ExecutionBudget(2, 2),
        connection_id=connection.connection_id,
    )
    assert seen[0].context.tenant_id == context.tenant_id
    assert seen[0].org_id == ORG
    assert seen[0].connection_id == connection.connection_id


async def test_a_connection_owned_by_another_tenant_is_not_resolved(context, connection):
    executor = ToolExecutor(
        registry_with(BackendStatusTool()),
        connections=StaticConnections(connection, owner=context),
    )
    intruder = TenantContext(tenant_id=uuid4(), user_id=uuid4(), permissions=PERMS)
    result = await executor.execute(
        intruder,
        "backend_status",
        {},
        ExecutionBudget(2, 2),
        connection_id=connection.connection_id,
    )
    assert result.status is ToolStatus.UNAUTHORIZED
    assert result.evidence == ()


async def test_a_forged_connection_id_is_not_resolved(context, connection):
    executor = ToolExecutor(
        registry_with(BackendStatusTool()),
        connections=StaticConnections(connection, owner=context),
    )
    result = await executor.execute(
        context, "backend_status", {}, ExecutionBudget(2, 2), connection_id=uuid4()
    )
    assert result.status is ToolStatus.UNAUTHORIZED


# ==========================================================================
# 11-12, 21  Timeouts, budgets, error semantics
# ==========================================================================


async def test_tool_timeout_is_enforced(context):
    class Hanging(BackendStatusTool):
        definition = ToolDefinition(
            name="hanging",
            description="x",
            required_permissions=frozenset({"backend:status"}),
            risk=ToolRisk.READ_ONLY,
            timeout_seconds=0.05,
        )

        async def execute(self, scope, arguments):
            await asyncio.sleep(5)
            return await super().execute(scope, arguments)

    executor = ToolExecutor(registry_with(Hanging()))
    result = await executor.execute(context, "hanging", {}, ExecutionBudget(2, 2))
    assert result.status is ToolStatus.TIMEOUT
    assert result.coverage is Coverage.FAILED


async def test_execution_budget_is_charged(context):
    executor = ToolExecutor(registry_with(BackendStatusTool()))
    budget = ExecutionBudget(5, 1)
    await executor.execute(context, "backend_status", {}, budget)
    with pytest.raises(ResourceLimitError):
        await executor.execute(context, "backend_status", {}, budget)


@pytest.mark.parametrize(
    "error,expected",
    [
        (SalesforceUnsupportedError, ToolStatus.UNSUPPORTED),
        (SalesforceUnauthorizedError, ToolStatus.UNAUTHORIZED),
    ],
)
async def test_failures_keep_their_meaning(context, error, expected):
    """An unsupported capability must not become an empty successful result."""

    class Failing(BackendStatusTool):
        definition = ToolDefinition(
            name="failing",
            description="x",
            required_permissions=frozenset({"backend:status"}),
            risk=ToolRisk.READ_ONLY,
        )

        async def execute(self, scope, arguments):
            raise error()

    executor = ToolExecutor(registry_with(Failing()))
    result = await executor.execute(context, "failing", {}, ExecutionBudget(2, 2))
    assert result.status is expected
    assert result.status is not ToolStatus.SUCCESS
    assert result.data == {}
    assert result.coverage is Coverage.FAILED
    assert not result.succeeded


async def test_unsupported_tool_does_not_become_an_empty_list(context, connection):
    """A capability gap is reported, not silently rendered as 'nothing found'."""
    deps = deps_for(
        lambda request: httpx.Response(200, json={"records": [], "done": True}), connection
    )
    tool = GetFlowTool(deps)
    output = await tool.execute(ToolScope(context=context), _flow_input("Anything"))
    assert output.status is ToolStatus.UNSUPPORTED
    assert output.warnings
    assert output.coverage is Coverage.FAILED


def _flow_input(name: str):
    from app.tools.salesforce_tools import GetFlowInput

    return GetFlowInput(flow_api_name=name)


# ==========================================================================
# 13-16, 20  Evidence, secrets, schema
# ==========================================================================


async def test_evidence_survives_execution_with_full_scope(context, connection):
    def handle(request):
        return httpx.Response(
            200, json={"records": [{"Id": "01p", "Name": "Foo"}], "totalSize": 1, "done": True}
        )

    deps = deps_for(handle, connection)
    executor = ToolExecutor(
        registry_with(SearchMetadataTool(deps)),
        connections=StaticConnections(connection, owner=context),
    )
    result = await executor.execute(
        context,
        "search_metadata",
        {"query": "Foo", "metadata_type": "ApexClass"},
        ExecutionBudget(3, 3),
        connection_id=connection.connection_id,
    )
    assert result.evidence
    evidence = result.evidence[0]
    assert evidence.tenant_id == context.tenant_id
    assert evidence.org_id == ORG
    assert evidence.connection_id == connection.connection_id
    assert evidence.source_type is EvidenceSystem.SALESFORCE_TOOLING
    assert evidence.grounding is Grounding.CONFIRMED
    assert evidence.completeness is Completeness.COMPLETE


async def test_evidence_from_a_foreign_scope_is_rejected(context, connection):
    """A tool cannot attach evidence belonging to someone else."""

    class Smuggler(BackendStatusTool):
        definition = ToolDefinition(
            name="smuggler",
            description="x",
            required_permissions=frozenset({"backend:status"}),
            risk=ToolRisk.READ_ONLY,
        )

        async def execute(self, scope, arguments):
            forged = Evidence(
                source_type=EvidenceSystem.SALESFORCE_REST,
                source_identifier="x",
                tenant_id=uuid4(),
                org_id="00D000000000999",
                connection_id=uuid4(),
                retrieved_at=datetime.now(UTC),
                confidence="high",
                provenance="forged",
            )
            return ToolOutput(evidence=(forged,))

    executor = ToolExecutor(
        registry_with(Smuggler()), connections=StaticConnections(connection, owner=context)
    )
    result = await executor.execute(
        context,
        "smuggler",
        {},
        ExecutionBudget(2, 2),
        connection_id=connection.connection_id,
    )
    assert result.status is ToolStatus.UNAUTHORIZED


async def test_no_token_reaches_the_result(context, connection):
    def handle(request):
        return httpx.Response(200, json={"records": [{"Id": "01p"}], "totalSize": 1, "done": True})

    deps = deps_for(handle, connection)
    executor = ToolExecutor(
        registry_with(SearchMetadataTool(deps)),
        connections=StaticConnections(connection, owner=context),
    )
    result = await executor.execute(
        context,
        "search_metadata",
        {"query": "x"},
        ExecutionBudget(3, 3),
        connection_id=connection.connection_id,
    )
    rendered = result.model_dump_json()
    assert TOKEN not in rendered
    assert "Authorization" not in rendered
    assert "secret_reference" not in rendered


async def test_execution_metadata_carries_ids_not_arguments(context, connection):
    seen: list[ToolResult] = []

    def handle(request):
        return httpx.Response(200, json={"records": [], "totalSize": 0, "done": True})

    deps = deps_for(handle, connection)
    executor = ToolExecutor(
        registry_with(SearchMetadataTool(deps)),
        connections=StaticConnections(connection, owner=context),
        observer=seen.append,
    )
    await executor.execute(
        context,
        "search_metadata",
        {"query": "SensitiveFilterValue"},
        ExecutionBudget(3, 3),
        connection_id=connection.connection_id,
    )
    rendered = seen[0].metadata.model_dump_json()
    assert "SensitiveFilterValue" not in rendered
    assert TOKEN not in rendered
    assert str(context.tenant_id) in rendered


def test_published_schema_never_invites_context_values(connection):
    deps = deps_for(lambda request: httpx.Response(200, json={}), connection)
    for tool in (BackendStatusTool(), *salesforce_tools(deps)):
        assert_no_context_parameters(tool.input_schema)


def test_catalogue_is_provider_neutral(connection):
    deps = deps_for(lambda request: httpx.Response(200, json={}), connection)
    registry = registry_with(BackendStatusTool(), *salesforce_tools(deps))
    exported = catalogue(tuple((tool.definition, tool.input_schema) for tool in registry.list()))
    rendered = str(exported).lower()
    for provider in ("openai", "anthropic", "ollama", "vllm", "function_call"):
        assert provider not in rendered
    for entry in exported:
        assert set(entry) == {
            "name",
            "version",
            "description",
            "parameters",
            "returns",
            "limitations",
        }
        # Enforcement detail must stay on the server.
        assert "risk" not in entry
        assert "required_permissions" not in entry


def test_every_searchable_type_is_allowlisted_in_the_tooling_client():
    from app.salesforce.tooling import READABLE_TOOLING_OBJECTS

    assert set(SEARCHABLE) <= READABLE_TOOLING_OBJECTS


def test_tools_declare_what_they_cannot_establish(connection):
    deps = deps_for(lambda request: httpx.Response(200, json={}), connection)
    flow, apex = GetFlowTool(deps), GetApexClassTool(deps)
    assert any("body" in text.lower() for text in flow.definition.limitations)
    assert any("source" in text.lower() for text in apex.definition.limitations)


# ==========================================================================
# 25  The real chain, end to end
# ==========================================================================


async def test_full_chain_executor_to_connection_service_to_salesforce(context):
    """Tool -> Executor -> Phase 2 connection service -> Phase 3 client -> Evidence.

    No bypass: the connection is resolved by the real service, which decrypts a
    real sealed token, and the request is made by the real transport.
    """
    key = SecretStr(generate_key())
    settings = Settings(
        _env_file=None,
        salesforce_client_id="3MVGexample",
        salesforce_client_secret=SecretStr("client-secret"),
        salesforce_redirect_uri="https://backend.example.com/cb",
        token_encryption_key=key,
        salesforce_max_retries=0,
    )

    def salesforce(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/tooling/query"):
            assert request.headers["Authorization"] == f"Bearer {TOKEN}"
            return httpx.Response(
                200,
                json={
                    "records": [{"Id": "01p000", "Name": "AccountService"}],
                    "totalSize": 1,
                    "done": True,
                },
            )
        return httpx.Response(404)

    http = httpx.AsyncClient(transport=httpx.MockTransport(salesforce), trust_env=False)
    store = InMemoryConnectionStore()
    vault = EncryptedSecretVault(SecretCipher(key), store)
    connections = SalesforceConnectionService(
        store=store,
        vault=vault,
        auth=SalesforceAuthService(http, settings),
        login_base_url=settings.salesforce_login_base_url,
    )

    record = await connections.establish(
        context,
        identity=SalesforceIdentity(
            org_id=ORG,
            user_id="005000000000001",
            username="admin@example.com",
            instance_url="https://example.my.salesforce.com",
        ),
        credentials=StoredCredentials(
            access_token=SecretStr(TOKEN),
            refresh_token=SecretStr("refresh"),
            issued_at=datetime.now(UTC),
            expires_at=datetime.now(UTC).replace(year=datetime.now(UTC).year + 1),
        ),
        scopes=("api",),
    )

    transport = SalesforceTransport(http, connections, settings)
    rest = ReadOnlySalesforceRESTClient(transport, settings)
    deps = SalesforceToolDeps(
        rest=rest,
        tooling=ReadOnlyToolingClient(transport, settings, rest),
        metadata=ReadOnlyMetadataClient(transport, settings),
    )
    executor = ToolExecutor(registry_with(*salesforce_tools(deps)), connections=connections)

    result = await executor.execute(
        context,
        "search_metadata",
        {"query": "Account", "metadata_type": "ApexClass"},
        ExecutionBudget(3, 3),
        connection_id=record.connection_id,
    )

    assert result.status is ToolStatus.SUCCESS
    assert result.data["match_count"] == 1
    assert result.evidence[0].org_id == ORG
    assert result.evidence[0].connection_id == record.connection_id
    assert result.evidence[0].tenant_id == context.tenant_id
    assert TOKEN not in result.model_dump_json()


async def test_the_same_chain_refuses_another_tenant(context):
    """The chain must not be bypassable by swapping the caller."""
    key = SecretStr(generate_key())
    settings = Settings(_env_file=None, token_encryption_key=key, salesforce_max_retries=0)
    http = httpx.AsyncClient(
        transport=httpx.MockTransport(lambda r: httpx.Response(200, json={"records": []})),
        trust_env=False,
    )
    store = InMemoryConnectionStore()
    connections = SalesforceConnectionService(
        store=store,
        vault=EncryptedSecretVault(SecretCipher(key), store),
        auth=SalesforceAuthService(http, settings),
        login_base_url=settings.salesforce_login_base_url,
    )
    record = await connections.establish(
        context,
        identity=SalesforceIdentity(
            org_id=ORG,
            user_id="005000000000001",
            username="a@b.com",
            instance_url="https://example.my.salesforce.com",
        ),
        credentials=StoredCredentials(access_token=SecretStr(TOKEN), issued_at=datetime.now(UTC)),
        scopes=("api",),
    )
    transport = SalesforceTransport(http, connections, settings)
    rest = ReadOnlySalesforceRESTClient(transport, settings)
    deps = SalesforceToolDeps(
        rest=rest,
        tooling=ReadOnlyToolingClient(transport, settings, rest),
        metadata=ReadOnlyMetadataClient(transport, settings),
    )
    executor = ToolExecutor(registry_with(*salesforce_tools(deps)), connections=connections)

    intruder = TenantContext(tenant_id=uuid4(), user_id=uuid4(), permissions=PERMS)
    result = await executor.execute(
        intruder,
        "search_metadata",
        {"query": "Account"},
        ExecutionBudget(3, 3),
        connection_id=record.connection_id,
    )
    assert result.status is ToolStatus.UNAUTHORIZED
    assert result.evidence == ()


# ==========================================================================
# Tool behaviour
# ==========================================================================


async def test_get_field_reports_a_confirmed_absence_not_a_failure(context, connection):
    def handle(request):
        return httpx.Response(
            200, json={"name": "Account", "fields": [{"name": "Id", "type": "id"}]}
        )

    deps = deps_for(handle, connection)
    from app.tools.salesforce_tools import GetFieldInput

    output = await GetFieldTool(deps).execute(
        ToolScope(
            context=context,
            org_id=ORG,
            connection_id=connection.connection_id,
            connection=connection,
        ),
        GetFieldInput(object_api_name="Account", field_api_name="Missing__c"),
    )
    assert output.status is ToolStatus.SUCCESS, "a complete describe proves absence"
    assert output.found is False
    assert output.evidence


async def test_get_object_truncation_is_reported_as_partial(context, connection):
    def handle(request):
        return httpx.Response(
            200,
            json={
                "name": "Account",
                "fields": [{"name": f"F{i}", "type": "string"} for i in range(500)],
            },
        )

    deps = deps_for(handle, connection)
    from app.tools.salesforce_tools import GetObjectInput

    output = await GetObjectTool(deps).execute(
        ToolScope(
            context=context,
            org_id=ORG,
            connection_id=connection.connection_id,
            connection=connection,
        ),
        GetObjectInput(object_api_name="Account"),
    )
    assert output.status is ToolStatus.PARTIAL
    assert output.field_count == 500
    assert len(output.fields) == 200
    assert any("truncated" in warning.lower() for warning in output.warnings)


@pytest.mark.parametrize("term", ["a' OR Name != '", "x\\' UNION SELECT"])
async def test_search_terms_are_escaped_before_reaching_soql(context, connection, term):
    captured = []

    def handle(request):
        captured.append(str(request.url))
        return httpx.Response(200, json={"records": [], "totalSize": 0, "done": True})

    deps = deps_for(handle, connection)
    from app.tools.salesforce_tools import SearchMetadataInput

    await SearchMetadataTool(deps).execute(
        ToolScope(
            context=context,
            org_id=ORG,
            connection_id=connection.connection_id,
            connection=connection,
        ),
        SearchMetadataInput(query=term, metadata_type="ApexClass"),
    )
    # The quote is escaped, so it cannot terminate the literal it sits in.
    assert "%5C%27" in captured[0] or "\\'" in captured[0]
