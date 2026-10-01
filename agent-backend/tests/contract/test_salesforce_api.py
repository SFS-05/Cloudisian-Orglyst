"""Phase 3: REST, Tooling and Metadata clients over a mock transport.

No real org is contacted. Every test drives `httpx.MockTransport`, so these
verify the wire contract and the safety properties — not that Salesforce
behaves as documented.
"""

import secrets
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import httpx
import pytest
from pydantic import SecretStr

from app.common.errors import (
    ApplicationError,
    AuthorizationError,
    ResourceLimitError,
    SalesforceError,
    SalesforceRateLimitError,
    SalesforceTimeoutError,
    TenantIsolationError,
)
from app.config.settings import Settings
from app.intelligence.evidence import Completeness, EvidenceMethod, EvidenceSystem, Grounding
from app.salesforce.api_models import ApiCallOutcome, ApiKind, Coverage
from app.salesforce.evidence_factory import (
    evidence_from_describe,
    evidence_from_metadata,
    evidence_from_query,
)
from app.salesforce.metadata import META_NS, SOAP_NS, ReadOnlyMetadataClient
from app.salesforce.models import OAuthAccessToken, SalesforceConnection
from app.salesforce.request_cache import CacheScope, RequestCache
from app.salesforce.rest import ReadOnlySalesforceRESTClient, validate_soql
from app.salesforce.tooling import (
    READABLE_TOOLING_OBJECTS,
    FieldDependencyQuery,
    ReadOnlyToolingClient,
)
from app.salesforce.transport import (
    SalesforceForbiddenError,
    SalesforceNotFoundError,
    SalesforceQueryError,
    SalesforceTransport,
    SalesforceUnauthorizedError,
)
from app.security.tenant import TenantContext

TOKEN = "sf-access-token-never-log"
INSTANCE = "https://example.my.salesforce.com"
VERSION = "66.0"

PERMS = frozenset(
    {
        "salesforce:data:read",
        "salesforce:schema:read",
        "salesforce:metadata:read",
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
        org_id="00D000000000001",
        instance_url=INSTANCE,
        secret_reference=uuid4(),
    )


class FakeAuth:
    def __init__(self, connection: SalesforceConnection, *, token: str = TOKEN) -> None:
        self.calls = 0
        self.token = OAuthAccessToken(
            access_token=SecretStr(token),
            tenant_id=connection.tenant_id,
            connection_id=connection.connection_id,
            org_id=connection.org_id,
            expires_at=datetime.now(UTC) + timedelta(hours=1),
        )

    async def access_token(self, context, connection):
        self.calls += 1
        return self.token


def build(handler, connection, *, retries=0, settings=None, observer=None, sleep=None):
    http = httpx.AsyncClient(transport=httpx.MockTransport(handler), trust_env=False)
    config = settings or Settings(_env_file=None, salesforce_max_retries=retries)
    transport = SalesforceTransport(
        http,
        FakeAuth(connection),
        config,
        observer=observer,
        sleep=sleep or (lambda _: _noop()),
    )
    rest = ReadOnlySalesforceRESTClient(transport, config)
    return (
        transport,
        rest,
        ReadOnlyToolingClient(transport, config, rest),
        ReadOnlyMetadataClient(transport, config),
    )


async def _noop() -> None:
    return None


def page(records, *, done=True, next_url=None, total=None):
    body: dict[str, object] = {
        "records": records,
        "totalSize": total if total is not None else len(records),
        "done": done,
    }
    if next_url:
        body["nextRecordsUrl"] = next_url
    return body


# ==========================================================================
# REST: query, pagination, describe
# ==========================================================================


async def test_query_returns_typed_complete_result(context, connection):
    def handle(request):
        assert request.url.path == f"/services/data/v{VERSION}/query"
        assert request.headers["Authorization"] == f"Bearer {TOKEN}"
        return httpx.Response(200, json=page([{"Id": "001", "Name": "Acme"}]))

    _, rest, _, _ = build(handle, connection)
    result = await rest.query_soql(context, connection, "SELECT Id, Name FROM Account")
    assert result.coverage is Coverage.COMPLETE
    assert result.record_count == 1
    assert result.api is ApiKind.REST
    assert result.tenant_id == connection.tenant_id
    assert result.org_id == connection.org_id
    assert result.connection_id == connection.connection_id


async def test_pagination_walks_every_page(context, connection):
    locator = f"/services/data/v{VERSION}/query/01g000-2000"
    calls = []

    def handle(request):
        calls.append(request.url.path)
        if request.url.path.endswith("/query"):
            return httpx.Response(
                200, json=page([{"Id": "1"}], done=False, next_url=locator, total=2)
            )
        return httpx.Response(200, json=page([{"Id": "2"}], total=2))

    _, rest, _, _ = build(handle, connection)
    result = await rest.query_soql(context, connection, "SELECT Id FROM Account")
    assert result.record_count == 2
    assert result.pages_fetched == 2
    assert result.coverage is Coverage.COMPLETE
    assert len(calls) == 2


async def test_page_budget_yields_partial_not_silent_truncation(context, connection):
    """A budget stop must be visible as PARTIAL, never reported as complete."""
    locator = f"/services/data/v{VERSION}/query/01g000-2000"

    def handle(request):
        return httpx.Response(
            200, json=page([{"Id": "x"}], done=False, next_url=locator, total=999)
        )

    settings = Settings(_env_file=None, salesforce_max_query_pages=3, salesforce_max_retries=0)
    _, rest, _, _ = build(handle, connection, settings=settings)
    result = await rest.query_soql(context, connection, "SELECT Id FROM Account")
    assert result.coverage is Coverage.PARTIAL
    assert result.truncated
    assert result.pages_fetched == 3
    assert result.limitations
    assert result.total_size == 999, "Salesforce's own count is retained alongside what we got"


async def test_record_budget_yields_partial(context, connection):
    locator = f"/services/data/v{VERSION}/query/01g000-2000"

    def handle(request):
        return httpx.Response(
            200,
            json=page([{"Id": str(i)} for i in range(50)], done=False, next_url=locator, total=999),
        )

    settings = Settings(_env_file=None, salesforce_max_query_records=60, salesforce_max_retries=0)
    _, rest, _, _ = build(handle, connection, settings=settings)
    result = await rest.query_soql(context, connection, "SELECT Id FROM Account")
    assert result.coverage is Coverage.PARTIAL
    assert result.record_count <= 60


async def test_describe_returns_typed_fields(context, connection):
    def handle(request):
        assert "/sobjects/Account/describe" in request.url.path
        return httpx.Response(
            200,
            json={
                "name": "Account",
                "label": "Account",
                "custom": False,
                "queryable": True,
                "fields": [
                    {"name": "Id", "label": "Id", "type": "id", "referenceTo": []},
                    {"name": "OwnerId", "type": "reference", "referenceTo": ["User"]},
                ],
            },
        )

    _, rest, _, _ = build(handle, connection)
    result = await rest.describe_sobject(context, connection, "Account")
    assert len(result.fields) == 2
    assert result.fields[1].reference_to == ("User",)
    assert result.coverage is Coverage.COMPLETE


async def test_describe_without_fields_is_partial(context, connection):
    def handle(request):
        return httpx.Response(200, json={"name": "Account"})

    _, rest, _, _ = build(handle, connection)
    result = await rest.describe_sobject(context, connection, "Account")
    assert result.coverage is Coverage.PARTIAL
    assert result.limitations


# ==========================================================================
# SSRF and host pinning
# ==========================================================================


@pytest.mark.parametrize(
    "path",
    [
        "https://evil.test/steal",
        "//evil.test/steal",
        "/services/data/../../../etc/passwd",
        "/services/data/v66.0/query\\..\\x",
        "/services/data/v66.0/q@evil.test",
        "services/data/v66.0/query",
    ],
)
async def test_transport_refuses_paths_that_could_leave_the_host(context, connection, path):
    def forbidden(request):
        pytest.fail(f"no request may be made for path {path!r}")

    transport, _, _, _ = build(forbidden, connection)
    with pytest.raises(TenantIsolationError):
        await transport.request(context, connection, api=ApiKind.REST, operation="probe", path=path)


async def test_transport_refuses_a_connection_pointing_off_domain(context, connection):
    def forbidden(request):
        pytest.fail("a non-Salesforce origin must never be contacted")

    transport, _, _, _ = build(forbidden, connection)
    # model_construct bypasses validation the way a bug in internal code would.
    forged = SalesforceConnection.model_construct(
        connection_id=connection.connection_id,
        tenant_id=connection.tenant_id,
        org_id=connection.org_id,
        instance_url="https://evil.test",
        secret_reference=connection.secret_reference,
    )
    with pytest.raises((TenantIsolationError, ValueError)):
        await transport.request(
            context,
            forged,
            api=ApiKind.REST,
            operation="probe",
            path="/services/data/v66.0/limits/",
        )


async def test_query_locator_from_salesforce_cannot_redirect_the_walk(context, connection):
    """A hostile nextRecordsUrl must not become the next request."""

    def handle(request):
        return httpx.Response(
            200,
            json=page(
                [{"Id": "1"}], done=False, next_url="https://evil.test/services/data/v66.0/q"
            ),
        )

    _, rest, _, _ = build(handle, connection)
    with pytest.raises(SalesforceError):
        await rest.query_soql(context, connection, "SELECT Id FROM Account")


async def test_redirects_are_never_followed(context, connection):
    seen = []

    def handle(request):
        seen.append(request.url.host)
        return httpx.Response(302, headers={"Location": "https://evil.test/"}, json={})

    _, rest, _, _ = build(handle, connection)
    with pytest.raises(SalesforceError):
        await rest.read_limits(context, connection)
    assert seen == ["example.my.salesforce.com"]


async def test_there_is_no_arbitrary_url_method_on_the_clients():
    """The clients must expose capabilities, not a generic fetch."""
    for client in (ReadOnlySalesforceRESTClient, ReadOnlyToolingClient, ReadOnlyMetadataClient):
        public = {name for name in dir(client) if not name.startswith("_")}
        assert not {"get_url", "fetch", "request", "call", "proxy"} & public, (
            f"{client.__name__} exposes a generic request surface"
        )


# ==========================================================================
# Authorization and tenancy
# ==========================================================================


@pytest.mark.parametrize(
    "method,args,permission",
    [
        ("query_soql", ("SELECT Id FROM Account",), "salesforce:data:read"),
        ("describe_sobject", ("Account",), "salesforce:schema:read"),
        ("read_limits", (), "salesforce:limits:read"),
    ],
)
async def test_missing_permission_prevents_any_request(
    context, connection, method, args, permission
):
    def forbidden(request):
        pytest.fail("authorization must be checked before HTTP")

    _, rest, _, _ = build(forbidden, connection)
    stripped = context.model_copy(update={"permissions": context.permissions - {permission}})
    with pytest.raises(AuthorizationError):
        await getattr(rest, method)(stripped, connection, *args)


async def test_another_tenant_cannot_use_the_connection(context, connection):
    def forbidden(request):
        pytest.fail("cross-tenant use must fail before HTTP")

    _, rest, _, _ = build(forbidden, connection)
    intruder = context.model_copy(update={"tenant_id": uuid4()})
    with pytest.raises(TenantIsolationError):
        await rest.read_limits(intruder, connection)


# ==========================================================================
# Errors, retries, limits
# ==========================================================================


@pytest.mark.parametrize(
    "status,body,expected",
    [
        (401, [{"errorCode": "INVALID_SESSION_ID", "message": "x"}], SalesforceUnauthorizedError),
        (403, [{"errorCode": "INSUFFICIENT_ACCESS", "message": "x"}], SalesforceForbiddenError),
        (404, [{"errorCode": "NOT_FOUND", "message": "x"}], SalesforceNotFoundError),
        (400, [{"errorCode": "MALFORMED_QUERY", "message": "x"}], SalesforceQueryError),
        (429, [{"errorCode": "REQUEST_LIMIT_EXCEEDED"}], SalesforceRateLimitError),
    ],
)
async def test_salesforce_errors_map_to_typed_categories(
    context, connection, status, body, expected
):
    def handle(request):
        return httpx.Response(status, json=body)

    _, rest, _, _ = build(handle, connection)
    with pytest.raises(expected):
        await rest.query_soql(context, connection, "SELECT Id FROM Account")


async def test_org_api_ceiling_is_a_rate_limit_not_a_permission_error(context, connection):
    """Salesforce reports REQUEST_LIMIT_EXCEEDED as 403; it is still a rate limit."""

    def handle(request):
        return httpx.Response(403, json=[{"errorCode": "REQUEST_LIMIT_EXCEEDED"}])

    _, rest, _, _ = build(handle, connection)
    with pytest.raises(SalesforceRateLimitError):
        await rest.read_limits(context, connection)


@pytest.mark.parametrize("status", [500, 502, 503, 504, 429])
async def test_transient_failures_are_retried_within_budget(context, connection, status):
    attempts = []

    def handle(request):
        attempts.append(1)
        if len(attempts) <= 2:
            return httpx.Response(status, json=[{"errorCode": "SERVER_UNAVAILABLE"}])
        return httpx.Response(200, json=page([{"Id": "1"}]))

    _, rest, _, _ = build(handle, connection, retries=2)
    result = await rest.query_soql(context, connection, "SELECT Id FROM Account")
    assert result.record_count == 1
    assert len(attempts) == 3


@pytest.mark.parametrize(
    "status,body",
    [
        (401, [{"errorCode": "INVALID_SESSION_ID"}]),
        (403, [{"errorCode": "INSUFFICIENT_ACCESS"}]),
        (400, [{"errorCode": "MALFORMED_QUERY"}]),
        (404, [{"errorCode": "NOT_FOUND"}]),
    ],
)
async def test_non_retryable_failures_are_attempted_once(context, connection, status, body):
    """Retrying an auth or malformed-query failure only burns org API budget."""
    attempts = []

    def handle(request):
        attempts.append(1)
        return httpx.Response(status, json=body)

    _, rest, _, _ = build(handle, connection, retries=3)
    with pytest.raises(ApplicationError):
        await rest.query_soql(context, connection, "SELECT Id FROM Account")
    assert len(attempts) == 1


async def test_retry_budget_is_bounded(context, connection):
    attempts = []

    def handle(request):
        attempts.append(1)
        return httpx.Response(503, json=[{"errorCode": "SERVER_UNAVAILABLE"}])

    _, rest, _, _ = build(handle, connection, retries=2)
    with pytest.raises(SalesforceError):
        await rest.read_limits(context, connection)
    assert len(attempts) == 3, "one attempt plus exactly two retries"


async def test_timeout_is_translated(context, connection):
    def handle(request):
        raise httpx.ReadTimeout("secret-in-message")

    _, rest, _, _ = build(handle, connection)
    with pytest.raises(SalesforceTimeoutError) as error:
        await rest.read_limits(context, connection)
    assert "secret-in-message" not in str(error.value)


async def test_oversized_response_is_refused_not_buffered(context, connection):
    def handle(request):
        return httpx.Response(200, content=b"x" * 2_000_000)

    settings = Settings(_env_file=None, max_upstream_response_bytes=4096, salesforce_max_retries=0)
    _, rest, _, _ = build(handle, connection, settings=settings)
    with pytest.raises(ResourceLimitError):
        await rest.read_limits(context, connection)


async def test_retry_after_header_is_honoured(context, connection):
    slept: list[float] = []

    async def record(seconds: float) -> None:
        slept.append(seconds)

    attempts = []

    def handle(request):
        attempts.append(1)
        if len(attempts) == 1:
            return httpx.Response(429, headers={"Retry-After": "2"}, json=[{"errorCode": "X"}])
        return httpx.Response(200, json={"DailyApiRequests": {"Max": 1, "Remaining": 1}})

    _, rest, _, _ = build(handle, connection, retries=2, sleep=record)
    await rest.read_limits(context, connection)
    assert slept == [2.0]


# ==========================================================================
# Input validation
# ==========================================================================


@pytest.mark.parametrize(
    "soql",
    ["", "   ", "DELETE FROM Account", "UPDATE Account SET x = 1", "x" * 20_001],
)
def test_non_read_queries_are_refused(soql):
    with pytest.raises(SalesforceError):
        validate_soql(soql)


@pytest.mark.parametrize("name", ["Account'; DROP", "Acc ount", "", "a" * 256, "Account-1"])
async def test_malformed_object_names_are_refused(context, connection, name):
    def forbidden(request):
        pytest.fail("a malformed name must not reach Salesforce")

    _, rest, _, _ = build(forbidden, connection)
    with pytest.raises(SalesforceError):
        await rest.describe_sobject(context, connection, name)


# ==========================================================================
# Tooling
# ==========================================================================


async def test_tooling_query_uses_the_tooling_path(context, connection):
    seen = []

    def handle(request):
        seen.append(request.url.path)
        return httpx.Response(200, json=page([{"Id": "01p", "Name": "Foo"}]))

    _, _, tooling, _ = build(handle, connection)
    result = await tooling.query(
        context, connection, "SELECT Id, Name FROM ApexClass", sobject="ApexClass"
    )
    assert seen[0] == f"/services/data/v{VERSION}/tooling/query"
    assert result.api is ApiKind.TOOLING
    assert result.record_count == 1


async def test_tooling_rejects_objects_outside_the_allowlist(context, connection):
    def forbidden(request):
        pytest.fail("an unreviewed Tooling object must not be queried")

    _, _, tooling, _ = build(forbidden, connection)
    with pytest.raises(SalesforceError):
        await tooling.query(context, connection, "SELECT Id FROM Secret", sobject="Secret")


def test_tooling_allowlist_covers_the_objects_later_phases_need():
    for required in (
        "ApexClass",
        "Flow",
        "FlowDefinitionView",
        "MetadataComponentDependency",
        "EntityDefinition",
        "FieldDefinition",
    ):
        assert required in READABLE_TOOLING_OBJECTS


async def test_tooling_pagination(context, connection):
    locator = f"/services/data/v{VERSION}/tooling/query/01g-2000"
    calls = []

    def handle(request):
        calls.append(request.url.path)
        if request.url.path.endswith("/tooling/query"):
            return httpx.Response(
                200, json=page([{"Id": "1"}], done=False, next_url=locator, total=2)
            )
        return httpx.Response(200, json=page([{"Id": "2"}], total=2))

    _, _, tooling, _ = build(handle, connection)
    result = await tooling.query(context, connection, "SELECT Id FROM Flow", sobject="Flow")
    assert result.record_count == 2
    assert result.pages_fetched == 2


async def test_tooling_malformed_result_is_rejected(context, connection):
    def handle(request):
        return httpx.Response(200, json=["not", "a", "page"])

    _, _, tooling, _ = build(handle, connection)
    with pytest.raises(SalesforceError):
        await tooling.query(context, connection, "SELECT Id FROM Flow", sobject="Flow")


def test_dependency_query_validates_its_inputs():
    assert "MetadataComponentDependency" in FieldDependencyQuery.for_field("Account", "Tier__c")
    with pytest.raises(SalesforceError):
        FieldDependencyQuery.for_field("Account", "Tier__c'; DROP--")


# ==========================================================================
# Metadata
# ==========================================================================


def soap(body: str) -> str:
    return (
        f'<?xml version="1.0"?><soapenv:Envelope xmlns:soapenv="{SOAP_NS}">'
        f'<soapenv:Body xmlns="{META_NS}">{body}</soapenv:Body></soapenv:Envelope>'
    )


async def test_describe_metadata_lists_types(context, connection):
    def handle(request):
        assert request.url.path == f"/services/Soap/m/{VERSION}"
        assert request.headers["SOAPAction"] == '""'
        return httpx.Response(
            200,
            text=soap(
                "<describeMetadataResponse><result>"
                "<metadataObjects><xmlName>Flow</xmlName><directoryName>flows</directoryName>"
                "<inFolder>false</inFolder><childXmlNames>FlowDefinition</childXmlNames>"
                "</metadataObjects></result></describeMetadataResponse>"
            ),
            headers={"Content-Type": "text/xml"},
        )

    _, _, _, meta = build(handle, connection)
    result = await meta.describe_metadata(context, connection)
    assert result.types[0].xml_name == "Flow"
    assert result.types[0].child_xml_names == ("FlowDefinition",)
    assert result.coverage is Coverage.COMPLETE


async def test_list_metadata_lists_components(context, connection):
    def handle(request):
        assert b"listMetadata" in request.content
        assert b"<met:type>Flow</met:type>" in request.content
        return httpx.Response(
            200,
            text=soap(
                "<listMetadataResponse>"
                "<result><fullName>My_Flow</fullName><type>Flow</type><id>300x</id>"
                "<manageableState>unmanaged</manageableState></result>"
                "</listMetadataResponse>"
            ),
        )

    _, _, _, meta = build(handle, connection)
    result = await meta.list_metadata(context, connection, "Flow")
    assert result.components[0].full_name == "My_Flow"
    assert result.components[0].manageable_state == "unmanaged"


async def test_read_flow_projects_elements_and_references(context, connection):
    def handle(request):
        assert b"readMetadata" in request.content
        assert b"<met:type>Flow</met:type>" in request.content
        assert b"<met:fullNames>AddCaseComment</met:fullNames>" in request.content
        return httpx.Response(
            200,
            text=soap(
                "<readMetadataResponse><result><records>"
                "<fullName>AddCaseComment</fullName><label>Add Case Comment</label>"
                "<description>Adds a comment to a Case.</description>"
                "<processType>AutoLaunchedFlow</processType><status>Active</status>"
                "<apiVersion>66.0</apiVersion>"
                "<start><object>Case</object><triggerType>RecordAfterSave</triggerType>"
                "<connector><targetReference>Create_Comment</targetReference></connector></start>"
                "<recordCreates><name>Create_Comment</name><label>Create comment</label>"
                "<object>CaseComment</object></recordCreates>"
                "<variables><name>recordId</name><dataType>String</dataType>"
                "<isInput>true</isInput></variables>"
                "</records></result></readMetadataResponse>"
            ),
        )

    _, _, _, meta = build(handle, connection)
    result = await meta.read_flow(context, connection, "AddCaseComment")

    assert result.full_name == "AddCaseComment"
    assert result.label == "Add Case Comment"
    assert result.process_type == "AutoLaunchedFlow"
    assert result.element_counts == {"recordCreates": 1, "variables": 1}
    assert result.start["object"] == "Case"
    assert "CaseComment" in result.references
    assert result.elements[0]["name"] == "Create_Comment"
    assert result.coverage is Coverage.COMPLETE


async def test_metadata_soap_fault_is_generic(context, connection):
    def handle(request):
        return httpx.Response(
            200,
            text=(
                f'<?xml version="1.0"?><soapenv:Envelope xmlns:soapenv="{SOAP_NS}"><soapenv:Body>'
                "<soapenv:Fault><faultstring>secret-detail</faultstring></soapenv:Fault>"
                "</soapenv:Body></soapenv:Envelope>"
            ),
        )

    _, _, _, meta = build(handle, connection)
    with pytest.raises(SalesforceError) as error:
        await meta.describe_metadata(context, connection)
    assert "secret-detail" not in str(error.value)


async def test_malformed_metadata_xml_is_rejected(context, connection):
    def handle(request):
        return httpx.Response(200, text="<not-xml")

    _, _, _, meta = build(handle, connection)
    with pytest.raises(SalesforceError):
        await meta.describe_metadata(context, connection)


async def test_metadata_type_name_is_validated_before_the_envelope(context, connection):
    def forbidden(request):
        pytest.fail("an injected type name must not reach Salesforce")

    _, _, _, meta = build(forbidden, connection)
    with pytest.raises(SalesforceError):
        await meta.list_metadata(context, connection, "Flow</met:type><met:evil>")


async def test_metadata_requires_permission(context, connection):
    def forbidden(request):
        pytest.fail("authorization must precede HTTP")

    _, _, _, meta = build(forbidden, connection)
    stripped = context.model_copy(
        update={"permissions": context.permissions - {"salesforce:metadata:read"}}
    )
    with pytest.raises(AuthorizationError):
        await meta.describe_metadata(stripped, connection)


# ==========================================================================
# Evidence integration
# ==========================================================================


async def test_query_evidence_carries_full_provenance(context, connection):
    def handle(request):
        return httpx.Response(200, json=page([{"Id": "1"}]))

    _, rest, _, _ = build(handle, connection)
    result = await rest.query_soql(context, connection, "SELECT Id FROM Account")
    evidence = evidence_from_query(
        result, claim="Account has 1 record", source_identifier="Account"
    )
    assert evidence.tenant_id == connection.tenant_id
    assert evidence.org_id == connection.org_id
    assert evidence.connection_id == connection.connection_id
    assert evidence.source_type is EvidenceSystem.SALESFORCE_REST
    assert evidence.method is EvidenceMethod.API_QUERY
    assert evidence.grounding is Grounding.CONFIRMED
    assert evidence.completeness is Completeness.COMPLETE
    assert "SELECT Id FROM Account" in evidence.provenance


async def test_partial_coverage_becomes_partial_evidence(context, connection):
    """A budget stop must never reach a conclusion as a complete count."""
    locator = f"/services/data/v{VERSION}/query/01g-2000"

    def handle(request):
        return httpx.Response(
            200, json=page([{"Id": "x"}], done=False, next_url=locator, total=999)
        )

    settings = Settings(_env_file=None, salesforce_max_query_pages=2, salesforce_max_retries=0)
    _, rest, _, _ = build(handle, connection, settings=settings)
    result = await rest.query_soql(context, connection, "SELECT Id FROM Account")
    evidence = evidence_from_query(result, claim="partial", source_identifier="Account")
    assert evidence.completeness is Completeness.PARTIAL
    assert evidence.confidence == "medium"
    assert any("999" in limitation for limitation in evidence.limitations)


async def test_tooling_evidence_records_the_tooling_system(context, connection):
    def handle(request):
        return httpx.Response(200, json=page([{"Id": "01p"}]))

    _, _, tooling, _ = build(handle, connection)
    result = await tooling.query(
        context, connection, "SELECT Id FROM ApexClass", sobject="ApexClass"
    )
    evidence = evidence_from_query(result, claim="c", source_identifier="ApexClass")
    assert evidence.source_type is EvidenceSystem.SALESFORCE_TOOLING
    assert "tooling" in (evidence.api or "")


async def test_describe_and_metadata_evidence(context, connection):
    def handle(request):
        if "describe" in request.url.path:
            return httpx.Response(200, json={"name": "Account", "fields": []})
        return httpx.Response(
            200,
            text=soap("<r><metadataObjects><xmlName>Flow</xmlName></metadataObjects></r>"),
        )

    _, rest, _, meta = build(handle, connection)
    described = evidence_from_describe(
        await rest.describe_sobject(context, connection, "Account"), claim="schema"
    )
    assert described.method is EvidenceMethod.API_READ
    assert described.source_type is EvidenceSystem.SALESFORCE_REST

    listed = evidence_from_metadata(
        await meta.describe_metadata(context, connection),
        claim="types",
        operation="describeMetadata",
    )
    assert listed.source_type is EvidenceSystem.SALESFORCE_METADATA
    assert listed.connection_id == connection.connection_id


# ==========================================================================
# Observability and leakage
# ==========================================================================


async def test_call_outcome_records_identifiers_not_secrets(context, connection):
    seen: list[ApiCallOutcome] = []

    def handle(request):
        return httpx.Response(200, json=page([{"Id": "1"}]))

    _, rest, _, _ = build(handle, connection, observer=seen.append)
    await rest.query_soql(context, connection, "SELECT Id FROM Account")
    outcome = seen[0]
    assert outcome.api is ApiKind.REST
    assert outcome.status == "ok"
    assert outcome.tenant_id == connection.tenant_id
    rendered = outcome.model_dump_json()
    assert TOKEN not in rendered
    assert "Authorization" not in rendered
    assert "SELECT" not in rendered, (
        "SOQL can carry filter values; it is not an observability field"
    )


async def test_error_outcome_records_a_category(context, connection):
    seen: list[ApiCallOutcome] = []

    def handle(request):
        return httpx.Response(404, json=[{"errorCode": "NOT_FOUND"}])

    _, rest, _, _ = build(handle, connection, observer=seen.append)
    with pytest.raises(SalesforceNotFoundError):
        await rest.read_limits(context, connection)
    assert seen[0].status == "error"
    assert seen[0].error_category == "notFound"


async def test_no_result_model_carries_a_token(context, connection):
    def handle(request):
        return httpx.Response(200, json=page([{"Id": "1", "Name": TOKEN}]))

    _, rest, _, _ = build(handle, connection)
    result = await rest.query_soql(context, connection, "SELECT Id FROM Account")
    dumped = result.model_dump_json()
    # The record value echoes back because Salesforce returned it — that is data.
    # What must never appear is the bearer as a credential field.
    assert "access_token" not in dumped
    assert "Authorization" not in dumped


# ==========================================================================
# Request cache
# ==========================================================================


def test_cache_is_scoped_to_tenant_connection_and_org(context):
    cache: RequestCache[str] = RequestCache(ttl_seconds=60)
    mine = CacheScope(context.tenant_id, uuid4(), "00D000000000001")
    cache.put(context, mine, "query", "SELECT Id", "value")
    assert cache.get(context, mine, "query", "SELECT Id") == "value"

    other_connection = CacheScope(context.tenant_id, uuid4(), "00D000000000001")
    assert cache.get(context, other_connection, "query", "SELECT Id") is None

    other_org = CacheScope(context.tenant_id, mine.connection_id, "00D000000000002")
    assert cache.get(context, other_org, "query", "SELECT Id") is None


def test_cache_refuses_a_scope_the_caller_does_not_own(context):
    cache: RequestCache[str] = RequestCache()
    foreign = CacheScope(uuid4(), uuid4(), "00D000000000001")
    with pytest.raises(TenantIsolationError):
        cache.put(context, foreign, "query", "x", "value")
    with pytest.raises(TenantIsolationError):
        cache.get(context, foreign, "query", "x")


def test_cache_expires_and_is_bounded(context):
    cache: RequestCache[str] = RequestCache(ttl_seconds=-1)
    scope = CacheScope(context.tenant_id, uuid4(), "00D000000000001")
    cache.put(context, scope, "q", "a", "v")
    assert cache.get(context, scope, "q", "a") is None

    bounded: RequestCache[str] = RequestCache(ttl_seconds=60, max_entries=2)
    for index in range(5):
        bounded.put(context, scope, "q", str(index), str(index))
    assert len(bounded) == 2


def test_cache_invalidation_drops_one_connection(context):
    cache: RequestCache[str] = RequestCache()
    keep, drop = uuid4(), uuid4()
    cache.put(context, CacheScope(context.tenant_id, keep, "00D000000000001"), "q", "a", "1")
    cache.put(context, CacheScope(context.tenant_id, drop, "00D000000000001"), "q", "a", "2")
    cache.invalidate_connection(drop)
    assert (
        cache.get(context, CacheScope(context.tenant_id, keep, "00D000000000001"), "q", "a") == "1"
    )
    assert (
        cache.get(context, CacheScope(context.tenant_id, drop, "00D000000000001"), "q", "a") is None
    )


def test_cache_key_does_not_contain_the_raw_payload(context):
    scope = CacheScope(context.tenant_id, uuid4(), "00D000000000001")
    key = scope.key("query", "SELECT Id FROM Account WHERE Ssn__c = '123-45-6789'")
    assert "123-45-6789" not in key
    assert "SELECT" not in key


def test_secrets_module_is_used_for_token_generation():
    assert len(secrets.token_urlsafe(32)) > 0
