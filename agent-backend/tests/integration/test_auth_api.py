"""Phase 2 API tests: the authorization endpoints over real HTTP.

These drive the FastAPI app with a mock Salesforce transport. They assert the
boundary an attacker actually reaches: unauthenticated callers, forged headers,
replayed callbacks, and responses that must never carry token material.
"""

import secrets
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr

from app.config.settings import Settings
from app.main import create_app
from app.salesforce.connection_models import ConnectionStatus
from app.security.crypto import generate_key
from app.security.tenant import TenantContext

ORG_ID = "00D000000000001"
SF_USER = "005000000000001"
INSTANCE = "https://example.my.salesforce.com"
ACCESS = "sf-access-token-never-expose"
REFRESH = "sf-refresh-token-never-expose"
BEARER = secrets.token_urlsafe(32)


@pytest.fixture
def settings() -> Settings:
    return Settings(
        _env_file=None,
        environment="test",
        auth_mode="development",
        dev_bearer_token=SecretStr(BEARER),
        dev_tenant_id=uuid4(),
        dev_user_id=uuid4(),
        salesforce_client_id="3MVG9example",
        salesforce_client_secret=SecretStr("client-secret-never-expose"),
        salesforce_redirect_uri="https://backend.example.com/api/v1/auth/salesforce/callback",
        token_encryption_key=SecretStr(generate_key()),
    )


def salesforce_mock() -> httpx.MockTransport:
    def handle(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path.endswith("/services/oauth2/token"):
            return httpx.Response(
                200,
                json={
                    "access_token": ACCESS,
                    "refresh_token": REFRESH,
                    "instance_url": INSTANCE,
                    "id": f"https://login.salesforce.com/id/{ORG_ID}/{SF_USER}",
                    "expires_in": 3600,
                },
            )
        if path.endswith("/services/oauth2/revoke"):
            return httpx.Response(200)
        if "/id/" in path:
            return httpx.Response(
                200,
                json={
                    "organization_id": ORG_ID,
                    "user_id": SF_USER,
                    "username": "admin@example.com",
                    "display_name": "Ada Admin",
                },
            )
        return httpx.Response(404)

    return httpx.MockTransport(handle)


@pytest.fixture
def client(settings, monkeypatch):
    """Patch the lifespan HTTP client so no socket is ever opened."""
    real = httpx.AsyncClient

    def patched(*args: object, **kwargs: object) -> httpx.AsyncClient:
        kwargs.pop("transport", None)
        return real(**{**kwargs, "transport": salesforce_mock()})  # type: ignore[arg-type]

    monkeypatch.setattr("app.main.httpx.AsyncClient", patched)
    with TestClient(create_app(settings)) as test_client:
        yield test_client


def auth_header() -> dict[str, str]:
    return {"Authorization": f"Bearer {BEARER}"}


# ==========================================================================
# Application authentication gates Salesforce authorization
# ==========================================================================


@pytest.mark.parametrize(
    "method,path",
    [
        ("get", "/api/v1/auth/salesforce/start"),
        ("get", "/api/v1/auth/salesforce/callback?state=x&code=y"),
        ("get", "/api/v1/auth/salesforce/connections"),
        ("get", f"/api/v1/auth/salesforce/connections/{uuid4()}"),
        ("post", f"/api/v1/auth/salesforce/disconnect/{uuid4()}"),
    ],
)
def test_every_endpoint_requires_application_authentication(client, method, path):
    assert getattr(client, method)(path).status_code == 401


def test_a_valid_oauth_state_is_not_application_authentication(client):
    """Holding a state value must not substitute for knowing who the caller is."""
    started = client.get("/api/v1/auth/salesforce/start", headers=auth_header())
    assert started.status_code == 200
    state = started.json()["state"]
    # Same state, no bearer: still unauthenticated.
    assert client.get(f"/api/v1/auth/salesforce/callback?state={state}&code=c").status_code == 401


# ==========================================================================
# The extension's Salesforce session is never accepted
# ==========================================================================


@pytest.mark.parametrize("header", ["x-salesforce-session", "x-tenant-id"])
def test_forged_identity_headers_are_refused(client, header):
    response = client.get(
        "/api/v1/auth/salesforce/connections",
        headers={**auth_header(), header: "00D000000000001!forged"},
    )
    assert response.status_code == 403


def test_a_salesforce_sid_cookie_does_not_authenticate(client):
    response = client.get(
        "/api/v1/auth/salesforce/connections", cookies={"sid": "00D000000000001!sid-value"}
    )
    assert response.status_code == 401


# ==========================================================================
# Start
# ==========================================================================


def test_start_returns_a_salesforce_authorization_url_without_secrets(client):
    body = client.get("/api/v1/auth/salesforce/start", headers=auth_header()).json()
    url = body["authorization_url"]
    assert url.startswith("https://login.salesforce.com/services/oauth2/authorize?")
    assert "code_challenge_method=S256" in url
    assert "client_secret" not in url
    assert "code_verifier" not in url, "the PKCE verifier must stay on the server"


def test_start_issues_a_distinct_state_each_time(client):
    first = client.get("/api/v1/auth/salesforce/start", headers=auth_header()).json()["state"]
    second = client.get("/api/v1/auth/salesforce/start", headers=auth_header()).json()["state"]
    assert first != second


# ==========================================================================
# Callback
# ==========================================================================


def test_full_authorization_returns_a_connection_without_tokens(client):
    state = client.get("/api/v1/auth/salesforce/start", headers=auth_header()).json()["state"]
    response = client.get(
        f"/api/v1/auth/salesforce/callback?state={state}&code=valid-code", headers=auth_header()
    )
    assert response.status_code == 200
    body = response.text
    for secret in (ACCESS, REFRESH, "client-secret-never-expose"):
        assert secret not in body
    connection = response.json()["connection"]
    assert connection["org_id"] == ORG_ID
    assert connection["status"] == "active"
    assert "secret_reference" not in connection


def test_browser_redirect_completes_connection_without_popup_code_relay(client):
    state = client.get("/api/v1/auth/salesforce/start", headers=auth_header()).json()["state"]
    response = client.get(
        "/api/v1/auth/salesforce/complete",
        params={"state": state, "code": "valid-code"},
    )
    assert response.status_code == 200
    assert "Salesforce connected" in response.text
    assert "salesforce-oauth-connected" in response.text
    assert "valid-code" not in response.text
    for secret in (ACCESS, REFRESH, "client-secret-never-expose"):
        assert secret not in response.text

    listed = client.get("/api/v1/auth/salesforce/connections", headers=auth_header())
    assert listed.status_code == 200
    assert len(listed.json()["connections"]) == 1
    assert listed.json()["connections"][0]["org_id"] == ORG_ID

    replay = client.get(
        "/api/v1/auth/salesforce/complete",
        params={"state": state, "code": "valid-code"},
    )
    assert replay.status_code == 400
    assert "salesforce-oauth-failed" in replay.text


def test_a_refused_login_says_why_and_what_to_do(client):
    """Salesforce's own redirect when the user presses Deny: the reason is kept."""
    state = client.get("/api/v1/auth/salesforce/start", headers=auth_header()).json()["state"]
    response = client.get(
        "/api/v1/auth/salesforce/complete",
        params={
            "state": state,
            "error": "access_denied",
            "error_description": "end-user denied authorization",
        },
    )
    assert response.status_code == 400
    assert "Salesforce login did not complete" in response.text
    assert "You chose Deny" in response.text
    assert "salesforce-oauth-failed" in response.text
    assert "style-src 'nonce-" in response.headers["content-security-policy"]
    listed = client.get("/api/v1/auth/salesforce/connections", headers=auth_header()).json()
    assert listed["connections"] == []


def login(client) -> None:
    state = client.get("/api/v1/auth/salesforce/start", headers=auth_header()).json()["state"]
    completed = client.get(
        "/api/v1/auth/salesforce/complete", params={"state": state, "code": "valid-code"}
    )
    assert completed.status_code == 200


def test_a_login_from_another_org_names_the_account_that_works(client):
    """Salesforce blocks users of other orgs; the working connection is untouched."""
    login(client)
    state = client.get("/api/v1/auth/salesforce/start", headers=auth_header()).json()["state"]
    response = client.get(
        "/api/v1/auth/salesforce/complete",
        params={
            "state": state,
            "error": "OAUTH_AUTHORIZATION_BLOCKED",
            "error_description": (
                "Cross-org OAuth flows are not supported for this external client app"
            ),
        },
    )
    assert response.status_code == 400
    assert "different Salesforce org" in response.text
    assert "log in as admin@example.com" in response.text
    listed = client.get("/api/v1/auth/salesforce/connections", headers=auth_header()).json()
    assert [c["status"] for c in listed["connections"]] == ["active"]


def test_reconnect_after_expiry_asks_salesforce_for_the_same_account(client, settings):
    login(client)
    started = client.get("/api/v1/auth/salesforce/start", headers=auth_header()).json()
    assert "login_hint" not in parse_qs(urlsplit(started["authorization_url"]).query)

    owner = TenantContext(
        tenant_id=settings.dev_tenant_id,
        user_id=settings.dev_user_id,
        permissions=frozenset({"salesforce:connect"}),
    )
    connections = client.app.state.salesforce_connections
    (record,) = client.portal.call(connections.list, owner)
    expired = record.model_copy(update={"status": ConnectionStatus.EXPIRED})
    client.portal.call(connections._store.put, owner, expired)

    started = client.get("/api/v1/auth/salesforce/start", headers=auth_header()).json()
    query = parse_qs(urlsplit(started["authorization_url"]).query)
    assert query["login_hint"] == ["admin@example.com"]
    assert query["prompt"] == ["login"]


def test_markup_in_salesforces_reason_is_not_rendered(client):
    state = client.get("/api/v1/auth/salesforce/start", headers=auth_header()).json()["state"]
    response = client.get(
        "/api/v1/auth/salesforce/complete",
        params={
            "state": state,
            "error": "OAUTH_APPROVAL_ERROR_GENERIC",
            "error_description": "<script>alert(1)</script> not approved",
        },
    )
    assert response.status_code == 400
    assert "<script>alert" not in response.text
    assert "did not allow this user to use the app" in response.text


def test_repeated_browser_authorization_keeps_one_active_connection(client):
    for _ in range(2):
        state = client.get("/api/v1/auth/salesforce/start", headers=auth_header()).json()["state"]
        completed = client.get(
            "/api/v1/auth/salesforce/complete",
            params={"state": state, "code": "valid-code"},
        )
        assert completed.status_code == 200

    listed = client.get("/api/v1/auth/salesforce/connections", headers=auth_header()).json()
    active = [item for item in listed["connections"] if item["status"] == "active"]
    assert len(active) == 1


def test_callback_without_a_code_is_rejected(client):
    state = client.get("/api/v1/auth/salesforce/start", headers=auth_header()).json()["state"]
    assert (
        client.get(
            f"/api/v1/auth/salesforce/callback?state={state}", headers=auth_header()
        ).status_code
        == 400
    )


def test_callback_with_an_unknown_state_is_rejected(client):
    response = client.get(
        "/api/v1/auth/salesforce/callback?state=never-issued&code=c", headers=auth_header()
    )
    assert response.status_code == 400


def test_callback_replay_is_rejected(client):
    """A genuine code presented twice must fail the second time."""
    state = client.get("/api/v1/auth/salesforce/start", headers=auth_header()).json()["state"]
    path = f"/api/v1/auth/salesforce/callback?state={state}&code=valid-code"
    assert client.get(path, headers=auth_header()).status_code == 200
    assert client.get(path, headers=auth_header()).status_code == 400


def test_authorization_denial_consumes_the_state(client):
    state = client.get("/api/v1/auth/salesforce/start", headers=auth_header()).json()["state"]
    denied = client.get(
        f"/api/v1/auth/salesforce/callback?state={state}&error=access_denied",
        headers=auth_header(),
    )
    assert denied.status_code == 400
    # The state must not survive a denial for reuse with a stolen code.
    assert (
        client.get(
            f"/api/v1/auth/salesforce/callback?state={state}&code=valid-code",
            headers=auth_header(),
        ).status_code
        == 400
    )


@pytest.mark.parametrize(
    "code", ["https://evil.example.com/x", "code with space", "code\nwith-newline"]
)
def test_malformed_callback_codes_are_rejected(client, code):
    state = client.get("/api/v1/auth/salesforce/start", headers=auth_header()).json()["state"]
    response = client.get(
        "/api/v1/auth/salesforce/callback",
        params={"state": state, "code": code},
        headers=auth_header(),
    )
    assert response.status_code == 400


def test_oversized_callback_parameters_are_rejected(client):
    state = client.get("/api/v1/auth/salesforce/start", headers=auth_header()).json()["state"]
    response = client.get(
        "/api/v1/auth/salesforce/callback",
        params={"state": state, "code": "a" * 5000},
        headers=auth_header(),
    )
    assert response.status_code == 422


# ==========================================================================
# Connection listing, retrieval, disconnect
# ==========================================================================


def connect(client) -> str:
    state = client.get("/api/v1/auth/salesforce/start", headers=auth_header()).json()["state"]
    body = client.get(
        f"/api/v1/auth/salesforce/callback?state={state}&code=valid-code", headers=auth_header()
    ).json()
    return str(body["connection"]["connection_id"])


def test_connections_are_listed_without_token_material(client):
    connect(client)
    response = client.get("/api/v1/auth/salesforce/connections", headers=auth_header())
    assert response.status_code == 200
    assert len(response.json()["connections"]) == 1
    for secret in (ACCESS, REFRESH):
        assert secret not in response.text


def test_unknown_connection_id_is_not_found(client):
    assert (
        client.get(
            f"/api/v1/auth/salesforce/connections/{uuid4()}", headers=auth_header()
        ).status_code
        == 404
    )


def test_disconnect_marks_the_connection_revoked(client):
    connection_id = connect(client)
    response = client.post(
        f"/api/v1/auth/salesforce/disconnect/{connection_id}", headers=auth_header()
    )
    assert response.status_code == 200
    assert response.json()["connection"]["status"] == "revoked"
    assert response.json()["connection"]["revoked_at"] is not None


def test_health_and_ready_never_disclose_oauth_configuration(client):
    for path in ("/health", "/ready"):
        body = client.get(path).text
        assert "client-secret-never-expose" not in body
        assert "3MVG9example" not in body


def test_oauth_routes_fail_closed_when_not_configured(monkeypatch):
    """Without client credentials and a key, authorization is unavailable, not insecure."""
    unconfigured = Settings(
        _env_file=None,
        environment="test",
        auth_mode="development",
        dev_bearer_token=SecretStr(BEARER),
        dev_tenant_id=uuid4(),
        dev_user_id=uuid4(),
    )
    with TestClient(create_app(unconfigured)) as test_client:
        response = test_client.get("/api/v1/auth/salesforce/start", headers=auth_header())
        assert response.status_code == 503
        assert response.json()["error"]["code"] == "oauth_not_configured"
