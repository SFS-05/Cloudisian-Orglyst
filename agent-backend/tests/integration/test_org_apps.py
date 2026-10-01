"""Several orgs, each with its own login app (External Client App).

A local External Client App accepts only users of the org it was created in,
so every further org brings its own app. What matters: each person logs in
through their org's app, their grant is renewed and revoked through that same
app, and no app's credentials ever reach the page.

The mock Salesforce enforces what the real one does: an app's code is redeemed
only with that app's own client ID and secret, at its org's login host.
"""

import json
from datetime import UTC, datetime, timedelta
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr, ValidationError

from app.config.settings import Settings
from app.main import create_app
from app.salesforce.connection_models import ConnectionRecord
from app.security.crypto import generate_key
from app.security.sessions import salesforce_identity
from app.security.tenant import TenantContext

OWN_ORG = ("00D000000000001", "005000000000001", "adam@own.example")
CLOUD_ORG = ("00D000000000002", "005000000000003", "jyoti@cloud.example")
# client_id -> (secret, login host, the org whose users its codes belong to)
APPS = {
    "3MVG9own": ("own-secret-never-expose", "login.salesforce.com", OWN_ORG),
    "3MVG9cloud": ("cloud-secret-never-expose", "cloudisian.my.salesforce.com", CLOUD_ORG),
}
CLOUD_APP = {
    "key": "cloudisian",
    "label": "Cloudisian",
    "client_id": "3MVG9cloud",
    "client_secret": "cloud-secret-never-expose",
    "login_base_url": "https://cloudisian.my.salesforce.com",
}


def base_settings(**changes: object) -> Settings:
    return Settings(
        _env_file=None,
        environment="test",
        auth_mode="salesforce",
        salesforce_client_id="3MVG9own",
        salesforce_client_secret=SecretStr("own-secret-never-expose"),
        salesforce_redirect_uri="http://localhost:8000/api/v1/auth/salesforce/complete",
        token_encryption_key=SecretStr(generate_key()),
        salesforce_app_label="Adam org",
        **changes,
    )


@pytest.fixture
def seen() -> list[httpx.Request]:
    return []


@pytest.fixture
def client(seen, monkeypatch):
    def handle(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        path = request.url.path
        if path.endswith("/services/oauth2/token"):
            form = {k: v[0] for k, v in parse_qs(request.content.decode()).items()}
            app = APPS.get(form.get("client_id", ""))
            if app is None or form.get("client_secret") != app[0] or request.url.host != app[1]:
                return httpx.Response(400, json={"error": "invalid_client"})
            org, user, _ = app[2]
            code = form.get("code") or form.get("refresh_token", "")
            return httpx.Response(
                200,
                json={
                    "access_token": f"access-{form['client_id']}-{code}",
                    "refresh_token": f"refresh-{form['client_id']}",
                    "instance_url": "https://example.my.salesforce.com",
                    "id": f"https://login.salesforce.com/id/{org}/{user}",
                    "expires_in": 3600,
                },
            )
        if path.endswith("/services/oauth2/revoke"):
            return httpx.Response(200)
        if path.startswith("/id/"):
            _, _, org, user = path.split("/")
            username = next(u for o, i, u in (OWN_ORG, CLOUD_ORG) if (o, i) == (org, user))
            return httpx.Response(
                200,
                json={"organization_id": org, "user_id": user, "username": username},
            )
        return httpx.Response(404)

    real = httpx.AsyncClient

    def patched(*args: object, **kwargs: object) -> httpx.AsyncClient:
        kwargs.pop("transport", None)
        return real(**{**kwargs, "transport": httpx.MockTransport(handle)})  # type: ignore[arg-type]

    monkeypatch.setattr("app.main.httpx.AsyncClient", patched)
    with TestClient(create_app(base_settings(salesforce_org_apps=[CLOUD_APP]))) as test_client:
        yield test_client


def sign_in(client: TestClient, org: str | None) -> tuple[dict[str, str], str]:
    started = client.post("/api/v1/auth/salesforce/login", json={"org": org} if org else None)
    assert started.status_code == 200
    body = started.json()
    page = client.get(
        "/api/v1/auth/salesforce/complete", params={"state": body["state"], "code": "a-code"}
    )
    assert page.status_code == 200, page.text
    finished = client.post(
        "/api/v1/auth/salesforce/session",
        json={"state": body["state"], "login_nonce": body["login_nonce"]},
    ).json()
    assert finished["status"] == "signed_in"
    return finished, body["authorization_url"]


def mine(client: TestClient, session: dict[str, str]) -> list[dict[str, str]]:
    headers = {"Authorization": f"Bearer {session['session_token']}"}
    return client.get("/api/v1/auth/salesforce/connections", headers=headers).json()["connections"]


def test_the_page_lists_each_org_by_name_only(client):
    response = client.get("/api/v1/auth/salesforce/mode")
    assert response.json() == {
        "auth_mode": "salesforce",
        "orgs": [
            {"key": "default", "label": "Adam org"},
            {"key": "cloudisian", "label": "Cloudisian"},
        ],
    }
    for secret in ("3MVG9cloud", "cloud-secret-never-expose", "own-secret-never-expose"):
        assert secret not in response.text


def test_each_org_logs_in_through_its_own_app(client, seen):
    jyoti, jyoti_url = sign_in(client, "cloudisian")
    adam, adam_url = sign_in(client, None)

    cloud = urlsplit(jyoti_url)
    assert cloud.netloc == "cloudisian.my.salesforce.com"
    assert parse_qs(cloud.query)["client_id"] == ["3MVG9cloud"]
    own = urlsplit(adam_url)
    assert own.netloc == "login.salesforce.com"
    assert parse_qs(own.query)["client_id"] == ["3MVG9own"]

    # Both people are connected at once, each to their own org.
    assert [(c["username"], c["org_id"], c["status"]) for c in mine(client, jyoti)] == [
        ("jyoti@cloud.example", CLOUD_ORG[0], "active")
    ]
    assert [(c["username"], c["status"]) for c in mine(client, adam)] == [
        ("adam@own.example", "active")
    ]
    for response in (jyoti_url, adam_url):
        assert "secret" not in response


def test_a_grant_is_renewed_and_revoked_through_the_app_that_issued_it(client, seen):
    jyoti, _ = sign_in(client, "cloudisian")
    tenant, user = salesforce_identity(CLOUD_ORG[0], CLOUD_ORG[1])
    person = TenantContext(
        tenant_id=tenant, user_id=user, permissions=frozenset({"salesforce:connect"})
    )
    connections = client.app.state.salesforce_connections
    (record,) = client.portal.call(connections.list, person)
    assert record.oauth_app == "cloudisian"

    stale = record.model_copy(
        update={"access_token_expires_at": datetime.now(UTC) - timedelta(minutes=5)}
    )
    client.portal.call(connections._store.put, person, stale)
    seen.clear()
    client.portal.call(connections.authorized_token, person, stale)
    (renewal,) = [r for r in seen if r.url.path.endswith("/services/oauth2/token")]
    form = parse_qs(renewal.content.decode())
    assert renewal.url.host == "cloudisian.my.salesforce.com"
    assert form["grant_type"] == ["refresh_token"] and form["client_id"] == ["3MVG9cloud"]

    seen.clear()
    signed_out = client.post(
        "/api/v1/auth/salesforce/logout",
        headers={"Authorization": f"Bearer {jyoti['session_token']}"},
    )
    assert signed_out.status_code == 200
    (revoke,) = [r for r in seen if r.url.path.endswith("/services/oauth2/revoke")]
    assert revoke.url.host == "cloudisian.my.salesforce.com"


def test_choosing_another_orgs_app_says_so(client):
    started = client.post("/api/v1/auth/salesforce/login", json={"org": "default"}).json()
    page = client.get(
        "/api/v1/auth/salesforce/complete",
        params={
            "state": started["state"],
            "error": "OAUTH_AUTHORIZATION_BLOCKED",
            "error_description": (
                "Cross-org OAuth flows are not supported for this external client app"
            ),
        },
    )
    assert page.status_code == 400
    assert "You chose Adam org" in page.text
    assert "Choose your own org in the list" in page.text


def test_an_unknown_org_is_refused(client):
    unknown = client.post("/api/v1/auth/salesforce/login", json={"org": "nope"})
    assert unknown.status_code == 400
    assert unknown.json()["error"]["code"] == "sign_in_org_unknown"
    assert client.post("/api/v1/auth/salesforce/login", json={"org": "Bad Key!"}).status_code == 422


def test_org_apps_come_from_one_env_line(monkeypatch):
    monkeypatch.setenv("AGENT_SALESFORCE_ORG_APPS", json.dumps([CLOUD_APP]))
    settings = base_settings()
    (app,) = settings.salesforce_org_apps
    assert (app.key, app.label, app.login_base_url) == (
        "cloudisian",
        "Cloudisian",
        "https://cloudisian.my.salesforce.com",
    )
    assert [a.key for a in settings.salesforce_apps] == ["default", "cloudisian"]
    assert "cloud-secret-never-expose" not in repr(settings)


@pytest.mark.parametrize(
    "apps",
    [
        [CLOUD_APP, CLOUD_APP],
        [{**CLOUD_APP, "key": "default"}],
        [{**CLOUD_APP, "login_base_url": "https://evil.example.com"}],
        [{**CLOUD_APP, "login_base_url": "http://cloudisian.my.salesforce.com"}],
        [{**CLOUD_APP, "unexpected": "field"}],
    ],
)
def test_org_apps_are_validated(apps):
    with pytest.raises(ValidationError):
        base_settings(salesforce_org_apps=apps)


def test_connections_from_before_org_apps_belong_to_the_default_app():
    now = datetime.now(UTC).isoformat()
    older = ConnectionRecord.model_validate(
        {
            "tenant_id": "6f1d4a52-3c8e-5b7a-9e21-4d0c8b7a6e35",
            "user_id": "6f1d4a52-3c8e-5b7a-9e21-4d0c8b7a6e36",
            "org_id": OWN_ORG[0],
            "salesforce_user_id": OWN_ORG[1],
            "username": OWN_ORG[2],
            "instance_url": "https://example.my.salesforce.com",
            "created_at": now,
            "updated_at": now,
        }
    )
    assert older.oauth_app == "default"
