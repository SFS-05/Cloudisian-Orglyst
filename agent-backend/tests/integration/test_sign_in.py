"""Sign in with Salesforce: each person reaches their own org, with their own identity.

Drives the FastAPI app over HTTP with a mock Salesforce that knows three
accounts in two orgs. What matters: whoever logs in at Salesforce gets exactly
their own connection; people never share or replace each other's connections;
a login cannot be planted in another browser; nothing secret reaches the page.
"""

from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr, ValidationError

from app.config.settings import Settings
from app.main import create_app
from app.salesforce.oauth_state import InMemoryStateStore, OAuthBusyError, OAuthStateError
from app.security.crypto import generate_key
from app.security.sessions import (
    SessionStore,
    SignInError,
    SignInResults,
    digest,
    salesforce_identity,
)

# code -> (org, user, username): who logs in at Salesforce.
ACCOUNTS = {
    "code-ada": ("00D000000000001", "005000000000001", "ada@first.example"),
    "code-bob": ("00D000000000001", "005000000000002", "bob@first.example"),
    "code-jyo": ("00D000000000002", "005000000000003", "jyoti@second.example"),
}
CLIENT_SECRET = "client-secret-never-expose"


def token_value(kind: str, code: str) -> str:
    return f"sf-{kind}-token-{code}-never-expose"


@pytest.fixture
def settings() -> Settings:
    return Settings(
        _env_file=None,
        environment="test",
        auth_mode="salesforce",
        salesforce_client_id="3MVG9example",
        salesforce_client_secret=SecretStr(CLIENT_SECRET),
        salesforce_redirect_uri="http://localhost:8000/api/v1/auth/salesforce/complete",
        token_encryption_key=SecretStr(generate_key()),
    )


@pytest.fixture
def seen() -> list[httpx.Request]:
    return []


@pytest.fixture
def client(settings, seen, monkeypatch):
    def handle(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        path = request.url.path
        if path.endswith("/services/oauth2/token"):
            code = parse_qs(request.content.decode())["code"][0]
            org, user, _ = ACCOUNTS[code]
            return httpx.Response(
                200,
                json={
                    "access_token": token_value("access", code),
                    "refresh_token": token_value("refresh", code),
                    "instance_url": "https://example.my.salesforce.com",
                    "id": f"https://login.salesforce.com/id/{org}/{user}",
                    "expires_in": 3600,
                },
            )
        if path.endswith("/services/oauth2/revoke"):
            return httpx.Response(200)
        if path.startswith("/id/"):
            _, _, org, user = path.split("/")
            username = next(u for o, i, u in ACCOUNTS.values() if (o, i) == (org, user))
            return httpx.Response(
                200,
                json={
                    "organization_id": org,
                    "user_id": user,
                    "username": username,
                    "display_name": username,
                },
            )
        return httpx.Response(404)

    real = httpx.AsyncClient

    def patched(*args: object, **kwargs: object) -> httpx.AsyncClient:
        kwargs.pop("transport", None)
        return real(**{**kwargs, "transport": httpx.MockTransport(handle)})  # type: ignore[arg-type]

    monkeypatch.setattr("app.main.httpx.AsyncClient", patched)
    with TestClient(create_app(settings)) as test_client:
        yield test_client


def start(client: TestClient) -> dict[str, str]:
    started = client.post("/api/v1/auth/salesforce/login")
    assert started.status_code == 200
    return started.json()


def login_window(client: TestClient, state: str, code: str) -> httpx.Response:
    """What the popup shows after Salesforce redirects back."""
    return client.get("/api/v1/auth/salesforce/complete", params={"state": state, "code": code})


def collect(
    client: TestClient, started: dict[str, str], nonce: str | None = None
) -> httpx.Response:
    """What the page does while the login window is open: ask for its result."""
    return client.post(
        "/api/v1/auth/salesforce/session",
        json={"state": started["state"], "login_nonce": nonce or started["login_nonce"]},
    )


def sign_in(client: TestClient, code: str) -> dict[str, str]:
    started = start(client)
    page = login_window(client, started["state"], code)
    assert page.status_code == 200
    assert "salesforce-login-complete" in page.text
    finished = collect(client, started)
    assert finished.status_code == 200
    assert finished.headers["cache-control"] == "no-store"
    assert finished.json()["status"] == "signed_in"
    return finished.json()


def bearer(session: dict[str, str]) -> dict[str, str]:
    return {"Authorization": f"Bearer {session['session_token']}"}


def connections(client: TestClient, session: dict[str, str]) -> list[dict[str, str]]:
    listed = client.get("/api/v1/auth/salesforce/connections", headers=bearer(session))
    assert listed.status_code == 200
    return listed.json()["connections"]


def test_the_page_can_tell_which_login_to_show(client):
    # One login app: no org to choose.
    assert client.get("/api/v1/auth/salesforce/mode").json() == {
        "auth_mode": "salesforce",
        "orgs": [],
    }


def test_each_person_signs_in_to_their_own_org_at_the_same_time(client):
    ada = sign_in(client, "code-ada")
    bob = sign_in(client, "code-bob")
    jyoti = sign_in(client, "code-jyo")
    assert ada["username"] == "ada@first.example"

    # Nobody replaced anybody: three people, three active connections.
    for session, (org, _, username) in (
        (ada, ACCOUNTS["code-ada"]),
        (bob, ACCOUNTS["code-bob"]),
        (jyoti, ACCOUNTS["code-jyo"]),
    ):
        mine = connections(client, session)
        assert [(c["username"], c["org_id"], c["status"]) for c in mine] == [
            (username, org, "active")
        ]


def test_the_account_chooser_is_shown_and_no_account_is_suggested(client):
    query = parse_qs(urlsplit(start(client)["authorization_url"]).query)
    assert query["prompt"] == ["select_account"]
    assert "login_hint" not in query


def test_signing_in_again_keeps_one_connection_per_person(client):
    first = sign_in(client, "code-ada")
    again = sign_in(client, "code-ada")
    assert first["session_token"] != again["session_token"]
    active = [c for c in connections(client, again) if c["status"] == "active"]
    assert len(active) == 1


def test_the_page_waits_while_the_person_logs_in(client):
    started = start(client)
    waiting = collect(client, started)
    assert waiting.status_code == 200
    assert waiting.json()["status"] == "pending"
    assert waiting.json()["session_token"] is None


def test_a_login_cannot_be_planted_in_another_browser(client):
    """A sign-in's result goes only to the page holding its nonce."""
    started = start(client)
    login_window(client, started["state"], "code-ada")
    other_page = start(client)["login_nonce"]
    assert collect(client, started, nonce=other_page).status_code == 400
    # The wrong nonce discarded the result: the right one is now too late.
    assert collect(client, started).status_code == 400


def test_a_waiting_sign_in_is_not_revealed_to_another_page(client):
    started = start(client)
    assert collect(client, started, nonce=start(client)["login_nonce"]).status_code == 400


def test_a_sign_in_is_collected_once(client):
    started = start(client)
    login_window(client, started["state"], "code-ada")
    assert collect(client, started).status_code == 200
    assert collect(client, started).status_code == 400


def test_the_login_window_carries_no_secret(client):
    started = start(client)
    page = login_window(client, started["state"], "code-ada").text
    for secret in (
        token_value("access", "code-ada"),
        token_value("refresh", "code-ada"),
        CLIENT_SECRET,
        started["login_nonce"],
        "code-ada",
    ):
        assert secret not in page
    assert "sfs_" not in page, "the session is issued only to the page that holds the nonce"
    assert "session_token" not in page


@pytest.mark.parametrize(
    "authorization",
    [None, "Bearer sfs_forged-session-token", "Bearer not-a-session", "Basic abc"],
)
def test_without_a_real_session_nothing_is_reachable(client, authorization):
    headers = {"Authorization": authorization} if authorization else {}
    assert client.get("/api/v1/auth/salesforce/connections", headers=headers).status_code == 401


def test_the_connect_flow_for_one_shared_identity_is_closed(client):
    ada = sign_in(client, "code-ada")
    started = client.get("/api/v1/auth/salesforce/start", headers=bearer(ada))
    assert started.status_code == 409
    assert started.json()["error"]["code"] == "use_sign_in"
    callback = client.get(
        "/api/v1/auth/salesforce/callback", params={"state": "x", "code": "y"}, headers=bearer(ada)
    )
    assert callback.status_code == 409


def test_signing_out_ends_the_session_and_the_orgs_access(client, seen):
    ada = sign_in(client, "code-ada")
    jyoti = sign_in(client, "code-jyo")
    out = client.post("/api/v1/auth/salesforce/logout", headers=bearer(ada))
    assert out.status_code == 200
    assert out.json() == {"disconnected": 1}
    assert client.get("/api/v1/auth/salesforce/connections", headers=bearer(ada)).status_code == 401
    revoked = [r for r in seen if r.url.path.endswith("/services/oauth2/revoke")]
    assert any(token_value("refresh", "code-ada") in r.content.decode() for r in revoked)
    # Another person is not affected.
    assert [c["status"] for c in connections(client, jyoti)] == ["active"]


def test_a_refused_login_says_why_and_signs_nobody_in(client):
    started = start(client)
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
    assert "different Salesforce org" in page.text
    # The page learns why even if the login window cannot message it.
    refused = collect(client, started)
    assert refused.status_code == 400
    assert "different Salesforce org" in refused.json()["error"]["message"]
    assert collect(client, started).status_code == 400, "reported once"


def test_sign_in_needs_the_login_app_and_a_page_to_return_to():
    with pytest.raises(ValidationError):
        Settings(_env_file=None, auth_mode="salesforce")
    with pytest.raises(ValidationError):
        Settings(
            _env_file=None,
            auth_mode="salesforce",
            salesforce_client_id="3MVG9example",
            salesforce_client_secret=SecretStr("x"),
            salesforce_redirect_uri="http://localhost:8000/api/v1/auth/salesforce/complete",
            token_encryption_key=SecretStr(generate_key()),
            demo_origins=(),
        )


def test_other_modes_do_not_offer_sign_in(monkeypatch):
    settings = Settings(_env_file=None, environment="test", auth_mode="disabled")
    with TestClient(create_app(settings)) as plain:
        assert plain.post("/api/v1/auth/salesforce/login").status_code == 404
        assert plain.get("/api/v1/auth/salesforce/mode").json() == {
            "auth_mode": "disabled",
            "orgs": [],
        }


# --------------------------------------------------------------------------
# Units
# --------------------------------------------------------------------------


def test_identity_comes_from_the_salesforce_org_and_user():
    assert salesforce_identity("00D000000000001AAA", "005000000000001AAA") == salesforce_identity(
        "00D000000000001", "005000000000001"
    )
    same_org = salesforce_identity("00D000000000001", "005000000000002")
    other_org = salesforce_identity("00D000000000002", "005000000000001")
    ada = salesforce_identity("00D000000000001", "005000000000001")
    assert same_org[0] == ada[0] and same_org[1] != ada[1]
    assert other_org[0] != ada[0] and other_org[1] != ada[1]


def test_sessions_are_stored_as_digests_and_expire():
    store = SessionStore(ttl_seconds=3600)
    tenant, user = salesforce_identity("00D000000000001", "005000000000001")
    token, _ = store.issue(tenant_id=tenant, user_id=user, username="ada@first.example")
    assert token not in repr(store._sessions)
    assert store.resolve(token).username == "ada@first.example"
    assert store.revoke_user(tenant, user) == 1
    assert store.resolve(token) is None
    expired = SessionStore(ttl_seconds=0)
    token, _ = expired.issue(tenant_id=tenant, user_id=user, username="x@y.example")
    assert expired.resolve(token) is None


def test_the_oldest_session_gives_way_when_full():
    store = SessionStore(ttl_seconds=3600, max_sessions=2)
    tenant, user = salesforce_identity("00D000000000001", "005000000000001")
    first, _ = store.issue(tenant_id=tenant, user_id=user, username="a@b.example")
    store.issue(tenant_id=tenant, user_id=user, username="a@b.example")
    store.issue(tenant_id=tenant, user_id=user, username="a@b.example")
    assert len(store) == 2
    assert store.resolve(first) is None


def test_sign_in_results_belong_to_their_nonce():
    results = SignInResults()
    assert results.collect("state-1", "n1") is None, "nothing back from Salesforce yet"
    results.begin("state-1", digest("n1"))
    assert results.collect("state-1", "n1").status == "working"
    assert results.collect("state-1", "n1").status == "working", "still there while working"
    tenant, user = salesforce_identity("00D000000000001", "005000000000001")
    results.succeed("state-1", tenant_id=tenant, user_id=user, username="a@b.example")
    done = results.collect("state-1", "n1")
    assert (done.status, done.user_id, done.username) == ("done", user, "a@b.example")
    assert results.collect("state-1", "n1") is None, "handed out once"

    results.begin("state-2", digest("n2"))
    with pytest.raises(SignInError):
        results.collect("state-2", "wrong")
    assert results.collect("state-2", "n2") is None, "a wrong nonce discards the result"


def test_a_sign_in_state_cannot_finish_a_connect_callback():
    states = InMemoryStateStore(600)
    issued, _ = states.issue_login(login_base_url="https://login.salesforce.com")
    tenant, user = salesforce_identity("00D000000000001", "005000000000001")
    with pytest.raises(OAuthStateError):
        states.redeem(issued.state, tenant_id=tenant, user_id=user)


def test_pending_logins_are_bounded():
    states = InMemoryStateStore(600, max_entries=2)
    states.issue_login(login_base_url="https://login.salesforce.com")
    states.issue_login(login_base_url="https://login.salesforce.com")
    with pytest.raises(OAuthBusyError):
        states.issue_login(login_base_url="https://login.salesforce.com")


def test_sign_in_starts_on_the_org_my_domain_the_extension_names(client, seen):
    """A browser signed in to its org needs no password: Salesforce knows the session."""
    started = client.post(
        "/api/v1/auth/salesforce/login", json={"login_host": "Acme.my.salesforce.com"}
    ).json()
    assert started["authorization_url"].startswith(
        "https://acme.my.salesforce.com/services/oauth2/authorize?"
    )
    login_window(client, started["state"], "code-ada")
    finished = collect(client, started)
    assert finished.json()["status"] == "signed_in"
    token_requests = [r for r in seen if r.url.path.endswith("/services/oauth2/token")]
    # The code is redeemed where it was issued: the same My Domain.
    assert [r.url.host for r in token_requests] == ["acme.my.salesforce.com"]


@pytest.mark.parametrize(
    "hint",
    [
        "evil.example.com",
        "acme.my.salesforce.com.evil.example.com",
        "acme.lightning.force.com",
        "login.salesforce.com",
    ],
)
def test_anything_but_a_salesforce_my_domain_is_ignored(client, hint):
    started = client.post("/api/v1/auth/salesforce/login", json={"login_host": hint})
    assert started.status_code == 200
    assert started.json()["authorization_url"].startswith(
        "https://login.salesforce.com/services/oauth2/authorize?"
    )


def test_a_login_hint_that_is_not_a_host_is_rejected(client):
    bad = client.post(
        "/api/v1/auth/salesforce/login", json={"login_host": "https://acme.my.salesforce.com/x"}
    )
    assert bad.status_code == 422
