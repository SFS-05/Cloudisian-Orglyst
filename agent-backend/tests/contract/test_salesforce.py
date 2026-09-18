import secrets
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import httpx
import pytest
from pydantic import SecretStr, ValidationError

from app.common.errors import (
    AuthorizationError,
    SalesforceError,
    SalesforceRateLimitError,
    SalesforceTimeoutError,
    TenantIsolationError,
)
from app.config.settings import Settings
from app.salesforce.models import OAuthAccessToken, SalesforceConnection
from app.salesforce.rest import ReadOnlySalesforceRESTClient
from app.salesforce.tooling import FieldReference


@pytest.fixture
def connection(context):
    return SalesforceConnection(
        connection_id=uuid4(),
        tenant_id=context.tenant_id,
        org_id="00D000000000001",
        instance_url="https://example.my.salesforce.com",
        secret_reference=uuid4(),
    )


class FakeOAuth:
    def __init__(self, connection):
        self.calls = 0
        self.token = OAuthAccessToken(
            tenant_id=connection.tenant_id,
            connection_id=connection.connection_id,
            org_id=connection.org_id,
            expires_at=datetime.now(UTC) + timedelta(hours=1),
            access_token=SecretStr(secrets.token_urlsafe(32)),
        )

    async def access_token(self, context, connection):
        self.calls += 1
        return self.token


async def test_read_only_limits_wire_contract(context, connection):
    auth = FakeOAuth(connection)

    def handle(request):
        assert request.method == "GET"
        assert request.url == "https://example.my.salesforce.com/services/data/v66.0/limits/"
        assert (
            request.headers["Authorization"]
            == "Bearer " + auth.token.access_token.get_secret_value()
        )
        assert "cookie" not in request.headers
        return httpx.Response(200, json={"DailyApiRequests": {"Max": 15000, "Remaining": 14000}})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as http:
        result = await ReadOnlySalesforceRESTClient(
            http, auth, Settings(_env_file=None)
        ).read_limits(context, connection)
        assert result.values["DailyApiRequests"].remaining == 14000
        assert result.retrieved_at.tzinfo is not None


@pytest.mark.parametrize(
    "mode,error",
    [
        ("tenant", TenantIsolationError),
        ("permissions", AuthorizationError),
        ("token_org", TenantIsolationError),
        ("token_connection", TenantIsolationError),
        ("token_tenant", TenantIsolationError),
        ("expired", SalesforceError),
    ],
)
async def test_authorization_prevents_outbound_request(context, connection, mode, error):
    auth = FakeOAuth(connection)
    if mode == "tenant":
        context = context.model_copy(update={"tenant_id": uuid4()})
    elif mode == "permissions":
        context = context.model_copy(update={"permissions": frozenset()})
    elif mode == "token_org":
        auth.token = auth.token.model_copy(update={"org_id": "00D000000000002"})
    elif mode == "token_connection":
        auth.token = auth.token.model_copy(update={"connection_id": uuid4()})
    elif mode == "token_tenant":
        auth.token = auth.token.model_copy(update={"tenant_id": uuid4()})
    else:
        auth.token = auth.token.model_copy(
            update={"expires_at": datetime.now(UTC) - timedelta(seconds=1)}
        )

    def forbidden(request):
        pytest.fail("Tenant or authorization failure must happen before HTTP")

    async with httpx.AsyncClient(transport=httpx.MockTransport(forbidden)) as http:
        with pytest.raises(error):
            await ReadOnlySalesforceRESTClient(http, auth, Settings(_env_file=None)).read_limits(
                context, connection
            )
    if mode in {"tenant", "permissions"}:
        assert auth.calls == 0


@pytest.mark.parametrize(
    "url",
    [
        "http://example.my.salesforce.com",
        "https://localhost",
        "https://127.0.0.1",
        "https://example.my.salesforce.com.evil.test",
        "https://user:secret@example.my.salesforce.com",
        "https://example.my.salesforce.com/services/data",
        "https://example.my.salesforce.com?token=secret",
        "https://example.my.salesforce.com:444",
        "https://example.my.salesforce.com/#secret",
    ],
)
def test_untrusted_origins_rejected(connection, url):
    with pytest.raises(ValidationError):
        SalesforceConnection.model_validate({**connection.model_dump(), "instance_url": url})


@pytest.mark.parametrize(
    "status,error",
    [
        (401, SalesforceError),
        (403, SalesforceError),
        (429, SalesforceRateLimitError),
        (500, SalesforceError),
        (302, SalesforceError),
    ],
)
async def test_upstream_errors_safe(context, connection, status, error):
    requests = []

    def handle(request):
        requests.append(request)
        return httpx.Response(
            status, text="private-token", headers={"Location": "https://evil.test"}
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as http:
        with pytest.raises(error) as captured:
            await ReadOnlySalesforceRESTClient(
                http, FakeOAuth(connection), Settings(_env_file=None)
            ).read_limits(context, connection)
        assert "private-token" not in str(captured.value)
    assert len(requests) == 1


async def test_salesforce_timeout(context, connection):
    def handle(request):
        raise httpx.ReadTimeout("private-token")

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as http:
        with pytest.raises(SalesforceTimeoutError):
            await ReadOnlySalesforceRESTClient(
                http, FakeOAuth(connection), Settings(_env_file=None)
            ).read_limits(context, connection)


def test_typed_field_input_rejects_query_injection():
    with pytest.raises(ValidationError):
        FieldReference(object_api_name="Account' OR Id != null", field_api_name="Name")
