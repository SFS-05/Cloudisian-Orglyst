"""Phase 2 security tests: OAuth state, tokens, tenancy, and leakage.

Every test here asserts a *failure* mode is safe. The flow working is table
stakes; what matters is that a hostile or confused caller cannot obtain a
connection, a token, or another tenant's data.

All Salesforce interaction is a local mock transport. Nothing here touches a
real org — see the validation status in the Phase 2 report.
"""

import asyncio
import json
import logging
from datetime import UTC, datetime, timedelta
from urllib.parse import parse_qs, urlsplit
from uuid import UUID, uuid4

import httpx
import pytest
from pydantic import SecretStr, ValidationError

from app.common.errors import AuthorizationError, TenantIsolationError
from app.config.settings import Settings
from app.persistence.connections import (
    ConnectionNotFoundError,
    EncryptedSecretVault,
    InMemoryConnectionStore,
)
from app.salesforce.connection_models import (
    ConnectionRecord,
    ConnectionStatus,
    ConnectionView,
    SalesforceIdentity,
    StoredCredentials,
)
from app.salesforce.connections import SalesforceConnectionService
from app.salesforce.oauth import (
    OAuthExchangeError,
    OAuthRefreshError,
    OAuthUnavailableError,
    SalesforceAuthService,
    code_challenge_of,
)
from app.salesforce.oauth_state import InMemoryStateStore, OAuthStateError
from app.security.crypto import SecretCipher, SecretDecryptionError, SecretScope, generate_key
from app.security.secrets import redact, redact_text
from app.security.tenant import TenantContext

ORG_ID = "00D000000000001"
SF_USER = "005000000000001"
INSTANCE = "https://example.my.salesforce.com"
ACCESS = "sf-access-token-never-log-this"
REFRESH = "sf-refresh-token-never-log-this"


@pytest.fixture
def key() -> SecretStr:
    return SecretStr(generate_key())


@pytest.fixture
def oauth_settings(key) -> Settings:
    return Settings(
        _env_file=None,
        environment="test",
        salesforce_client_id="3MVG9example",
        salesforce_client_secret=SecretStr("client-secret-never-log-this"),
        salesforce_redirect_uri="https://backend.example.com/api/v1/auth/salesforce/callback",
        token_encryption_key=key,
    )


def token_response(**overrides: object) -> dict[str, object]:
    body: dict[str, object] = {
        "access_token": ACCESS,
        "refresh_token": REFRESH,
        "instance_url": INSTANCE,
        "id": f"https://login.salesforce.com/id/{ORG_ID}/{SF_USER}",
        "expires_in": 3600,
    }
    body.update(overrides)
    return body


def identity_response() -> dict[str, object]:
    return {
        "organization_id": ORG_ID,
        "user_id": SF_USER,
        "username": "admin@example.com",
        "display_name": "Ada Admin",
    }


def transport(
    *,
    token_status: int = 200,
    token_body: dict[str, object] | None = None,
    identity_status: int = 200,
    identity_body: dict[str, object] | None = None,
    revoke_status: int = 200,
    seen: list[httpx.Request] | None = None,
) -> httpx.AsyncClient:
    def handle(request: httpx.Request) -> httpx.Response:
        if seen is not None:
            seen.append(request)
        path = request.url.path
        if path.endswith("/services/oauth2/token"):
            return httpx.Response(token_status, json=token_body or token_response())
        if path.endswith("/services/oauth2/revoke"):
            return httpx.Response(revoke_status)
        if "/id/" in path:
            return httpx.Response(identity_status, json=identity_body or identity_response())
        return httpx.Response(404)

    return httpx.AsyncClient(transport=httpx.MockTransport(handle), trust_env=False)


def service(settings: Settings, client: httpx.AsyncClient) -> SalesforceConnectionService:
    store = InMemoryConnectionStore()
    assert settings.token_encryption_key
    vault = EncryptedSecretVault(SecretCipher(settings.token_encryption_key), store)
    return SalesforceConnectionService(
        store=store,
        vault=vault,
        auth=SalesforceAuthService(client, settings),
        login_base_url=settings.salesforce_login_base_url,
    )


async def connect(settings: Settings, context: TenantContext, client: httpx.AsyncClient):
    svc = service(settings, client)
    auth = SalesforceAuthService(client, settings)
    credentials, identity = await auth.exchange_code(
        code="valid-code", code_verifier="v" * 64, login_base_url=settings.salesforce_login_base_url
    )
    record = await svc.establish(
        context, identity=identity, credentials=credentials, scopes=("api", "refresh_token")
    )
    return svc, record


# ==========================================================================
# 1-3, 16-18  OAuth state: forged, expired, replayed, cross-user
# ==========================================================================


def test_unknown_state_is_rejected(context):
    store = InMemoryStateStore(600)
    with pytest.raises(OAuthStateError):
        store.redeem("never-issued", tenant_id=context.tenant_id, user_id=context.user_id)


def test_expired_state_is_rejected(context):
    store = InMemoryStateStore(600)
    issued = store.issue(
        tenant_id=context.tenant_id, user_id=context.user_id, login_base_url="https://x"
    )
    store._entries[issued.state] = issued.__class__(  # simulate the clock advancing
        **{**issued.__dict__, "expires_at": datetime.now(UTC) - timedelta(seconds=1)}
    )
    with pytest.raises(OAuthStateError):
        store.redeem(issued.state, tenant_id=context.tenant_id, user_id=context.user_id)


def test_state_is_single_use(context):
    store = InMemoryStateStore(600)
    issued = store.issue(
        tenant_id=context.tenant_id, user_id=context.user_id, login_base_url="https://x"
    )
    store.redeem(issued.state, tenant_id=context.tenant_id, user_id=context.user_id)
    with pytest.raises(OAuthStateError):
        store.redeem(issued.state, tenant_id=context.tenant_id, user_id=context.user_id)


def test_state_cannot_be_redeemed_by_another_identity(context):
    """User A must not be able to complete an authorization User B started."""
    store = InMemoryStateStore(600)
    issued = store.issue(
        tenant_id=context.tenant_id, user_id=context.user_id, login_base_url="https://x"
    )
    with pytest.raises(OAuthStateError):
        store.redeem(issued.state, tenant_id=uuid4(), user_id=context.user_id)
    with pytest.raises(OAuthStateError):
        store.redeem(issued.state, tenant_id=context.tenant_id, user_id=uuid4())


def test_state_values_are_unpredictable(context):
    store = InMemoryStateStore(600)
    issued = [
        store.issue(
            tenant_id=context.tenant_id, user_id=context.user_id, login_base_url="https://x"
        )
        for _ in range(64)
    ]
    assert len({entry.state for entry in issued}) == 64
    assert len({entry.code_verifier for entry in issued}) == 64
    assert all(len(entry.state) >= 40 for entry in issued)


def test_expired_states_do_not_accumulate(context):
    store = InMemoryStateStore(600)
    issued = store.issue(
        tenant_id=context.tenant_id, user_id=context.user_id, login_base_url="https://x"
    )
    store._entries[issued.state] = issued.__class__(
        **{**issued.__dict__, "expires_at": datetime.now(UTC) - timedelta(seconds=1)}
    )
    store.issue(tenant_id=context.tenant_id, user_id=context.user_id, login_base_url="https://x")
    assert len(store) == 1


# ==========================================================================
# PKCE
# ==========================================================================


def test_authorization_url_carries_s256_challenge_not_the_verifier(oauth_settings):
    auth = SalesforceAuthService(transport(), oauth_settings)
    verifier = "v" * 64
    url = auth.authorization_url(
        state="abc", code_verifier=verifier, login_base_url="https://login.salesforce.com"
    )
    assert "code_challenge_method=S256" in url
    assert code_challenge_of(verifier) in url
    assert verifier not in url, "the verifier must never leave the server"
    assert "client_secret" not in url
    # The user picks the account; an existing browser session is not reused silently.
    assert "prompt=select_account" in url
    assert "login_hint" not in url


async def test_reconnecting_an_expired_login_asks_salesforce_for_that_account(
    oauth_settings, context
):
    """Not whichever Salesforce session the browser holds (possibly another org's)."""
    from app.api.routes.auth import reconnect_hint

    _, record = await connect(oauth_settings, context, transport())
    expired = record.model_copy(update={"status": ConnectionStatus.EXPIRED})
    hint = reconnect_hint((expired,))
    assert hint == record.username
    url = SalesforceAuthService(transport(), oauth_settings).authorization_url(
        state="abc",
        code_verifier="v" * 64,
        login_base_url="https://login.salesforce.com",
        login_hint=hint,
    )
    query = parse_qs(urlsplit(url).query)
    assert query["login_hint"] == [record.username]
    assert query["prompt"] == ["login"]

    # Connected (switching accounts), never connected, or disconnected on
    # purpose: the account chooser, with nothing pre-filled.
    assert reconnect_hint((record, expired)) is None
    assert reconnect_hint(()) is None
    disconnected = record.model_copy(update={"status": ConnectionStatus.DISCONNECTED})
    assert reconnect_hint((disconnected,)) is None


_INSTALLER = "https://login.salesforce.com/packaging/installPackage.apexp"


@pytest.mark.parametrize(
    "link",
    [
        "http://login.salesforce.com/packaging/installPackage.apexp?p0=04t000000000001",
        "https://evil.example.com/packaging/installPackage.apexp?p0=04t000000000001",
        "https://login.salesforce.com/secur/frontdoor.jsp?p0=04t000000000001",
        f"{_INSTALLER}?p0=001000000000001",
        f"{_INSTALLER}?p0=04t000000000001&retURL=x",
    ],
)
def test_only_salesforces_package_installer_is_accepted(link):
    with pytest.raises(ValidationError):
        Settings(_env_file=None, salesforce_package_install_url=link)


def test_a_package_install_link_is_accepted():
    link = f"{_INSTALLER}?p0=04t5g000000AbCdEFG"
    accepted = Settings(_env_file=None, salesforce_package_install_url=link)
    assert accepted.salesforce_package_install_url == link
    blank = Settings(_env_file=None, salesforce_package_install_url="")
    assert blank.salesforce_package_install_url is None


@pytest.mark.parametrize("hint", ["not a username", "<b>@x.com", "a@b", ""])
def test_a_malformed_login_hint_is_not_sent(oauth_settings, hint):
    url = SalesforceAuthService(transport(), oauth_settings).authorization_url(
        state="abc",
        code_verifier="v" * 64,
        login_base_url="https://login.salesforce.com",
        login_hint=hint,
    )
    query = parse_qs(urlsplit(url).query)
    assert "login_hint" not in query
    assert query["prompt"] == ["select_account"]


# ==========================================================================
# 4-6  Callback and exchange failures
# ==========================================================================


async def test_token_exchange_failure_is_generic(oauth_settings):
    auth = SalesforceAuthService(
        transport(token_status=400, token_body={"error": "invalid_grant"}), oauth_settings
    )
    with pytest.raises(OAuthExchangeError) as error:
        await auth.exchange_code(
            code="bad", code_verifier="v" * 64, login_base_url="https://login.salesforce.com"
        )
    assert "invalid_grant" not in str(error.value.public_message)


async def test_token_response_without_access_token_is_rejected(oauth_settings):
    auth = SalesforceAuthService(transport(token_body={"instance_url": INSTANCE}), oauth_settings)
    with pytest.raises(OAuthExchangeError):
        await auth.exchange_code(
            code="c", code_verifier="v" * 64, login_base_url="https://login.salesforce.com"
        )


async def test_identity_url_outside_salesforce_is_refused(oauth_settings):
    """A spoofed `id` must not cause the access token to be sent elsewhere."""
    auth = SalesforceAuthService(
        transport(token_body=token_response(id="https://evil.example.com/id/x/y")), oauth_settings
    )
    with pytest.raises(OAuthExchangeError):
        await auth.exchange_code(
            code="c", code_verifier="v" * 64, login_base_url="https://login.salesforce.com"
        )


async def test_identity_is_taken_from_salesforce_not_the_token_body(oauth_settings, context):
    """Org and user come from the identity endpoint, never from client input."""
    client = transport(identity_body={**identity_response(), "organization_id": ORG_ID})
    _, record = await connect(oauth_settings, context, client)
    assert record.org_id == ORG_ID
    assert record.salesforce_user_id == SF_USER
    assert record.username == "admin@example.com"


async def test_reauthorizing_same_salesforce_identity_is_idempotent(oauth_settings, context):
    svc, first = await connect(oauth_settings, context, transport())
    now = datetime.now(UTC)
    second = await svc.establish(
        context,
        identity=SalesforceIdentity(
            org_id=ORG_ID,
            user_id=SF_USER,
            username="admin@example.com",
            display_name="Ada Admin",
            instance_url=INSTANCE,
        ),
        credentials=StoredCredentials(
            access_token=SecretStr("replacement-access-token"),
            refresh_token=SecretStr("replacement-refresh-token"),
            issued_at=now,
            expires_at=now + timedelta(hours=1),
        ),
        scopes=("api", "refresh_token"),
    )

    assert second.connection_id == first.connection_id
    assert len([record for record in await svc.list(context) if record.is_usable()]) == 1
    token = await svc.authorized_token(context, second)
    assert token.access_token.get_secret_value() == "replacement-access-token"


async def test_malformed_identity_response_is_rejected(oauth_settings):
    auth = SalesforceAuthService(
        transport(identity_body={"organization_id": "not-an-org", "user_id": "nope"}),
        oauth_settings,
    )
    with pytest.raises(OAuthExchangeError):
        await auth.exchange_code(
            code="c", code_verifier="v" * 64, login_base_url="https://login.salesforce.com"
        )


# ==========================================================================
# 7-9  Token lifecycle: expiry, refresh failure, revocation
# ==========================================================================


async def test_expired_access_token_triggers_refresh(oauth_settings, context):
    seen: list[httpx.Request] = []
    client = transport(seen=seen)
    svc, record = await connect(oauth_settings, context, client)
    stale = record.model_copy(
        update={"access_token_expires_at": datetime.now(UTC) - timedelta(minutes=5)}
    )
    await svc._store.put(context, stale)
    before = sum(1 for r in seen if r.url.path.endswith("/token"))
    token = await svc.authorized_token(context, stale)
    after = sum(1 for r in seen if r.url.path.endswith("/token"))
    assert after == before + 1, "an expired token must be refreshed, not reused"
    assert token.expires_at > datetime.now(UTC)


async def test_concurrent_refreshes_share_one_call_to_salesforce(oauth_settings, context):
    """Several MCP sessions seeing one expired token must not race refreshes:
    Salesforce rejects all but one, and that rejection used to expire the grant."""
    calls: list[str] = []

    async def slow_token_endpoint(request: httpx.Request) -> httpx.Response:
        # A real token endpoint takes time, so the sessions' refreshes overlap.
        if request.url.path.endswith("/services/oauth2/token"):
            calls.append("token")
            await asyncio.sleep(0.05)
            return httpx.Response(200, json=token_response())
        return httpx.Response(200, json=identity_response())

    client = httpx.AsyncClient(transport=httpx.MockTransport(slow_token_endpoint))
    svc, record = await connect(oauth_settings, context, client)
    before = len(calls)
    tokens = await asyncio.gather(*(svc.force_refresh(context, record) for _ in range(4)))
    assert len(calls) == before + 1, "one refresh serves every waiting session"
    assert len({token.access_token.get_secret_value() for token in tokens}) == 1
    assert (await svc.get(context, record.connection_id)).status is ConnectionStatus.ACTIVE


async def test_logging_in_with_another_account_replaces_the_previous_connection(
    oauth_settings, context
):
    """One identity per user: two connections would make every question ambiguous."""
    seen: list[httpx.Request] = []
    svc, first = await connect(oauth_settings, context, transport(seen=seen))
    other = SalesforceIdentity(
        org_id="00D000000000002",
        user_id="005000000000002",
        username="other@example.com",
        display_name="Other",
        instance_url="https://other.my.salesforce.com",
    )
    now = datetime.now(UTC)
    second = await svc.establish(
        context,
        identity=other,
        credentials=StoredCredentials(
            access_token=SecretStr("TEST ONLY other access"),
            refresh_token=SecretStr("TEST ONLY other refresh"),
            issued_at=now,
            expires_at=now + timedelta(hours=1),
        ),
        scopes=("mcp_api", "refresh_token"),
    )
    replaced = await svc.get(context, first.connection_id)
    assert replaced.status is ConnectionStatus.DISCONNECTED
    assert replaced.last_error == "Replaced by a newer Salesforce login."
    assert (await svc.get(context, second.connection_id)).status is ConnectionStatus.ACTIVE
    assert any(r.url.path.endswith("/services/oauth2/revoke") for r in seen)
    usable = [r for r in await svc.list(context) if r.is_usable()]
    assert [r.connection_id for r in usable] == [second.connection_id]


def test_salesforce_denials_become_specific_next_steps():
    from app.salesforce.oauth import denied_message

    assert "You chose Deny" in denied_message("access_denied", "end-user denied authorization")
    assert "not available to the user you logged in with" in denied_message(
        "OAUTH_EC_APP_NOT_FOUND", "External client app is not installed in this org"
    )
    assert "callback URL must be exactly https://x/cb" in denied_message(
        "redirect_uri_mismatch", "redirect_uri must match configuration", "https://x/cb"
    )
    assert "did not allow this user" in denied_message(
        "OAUTH_APPROVAL_ERROR_GENERIC", "An unexpected error has occured during authentication."
    )
    assert "(unknown_error)" in denied_message("bad code with spaces", None)


def test_a_login_from_another_org_names_the_account_that_works():
    from app.salesforce.oauth import denied_message

    reason = "Cross-org OAuth flows are not supported for this external client app"
    named = denied_message("OAUTH_AUTHORIZATION_BLOCKED", reason, None, "admin@example.com")
    assert "different Salesforce org" in named
    assert "log in as admin@example.com" in named
    unnamed = denied_message("OAUTH_AUTHORIZATION_BLOCKED", reason)
    assert "log in with a user of that org" in unnamed
    hostile = denied_message("OAUTH_AUTHORIZATION_BLOCKED", reason, None, "<b>@x.com")
    assert "<b>" not in hostile
    # The same code for another reason is not called a cross-org login.
    # Packaged app: the fix is an install in the user's own org.
    link = "https://login.salesforce.com/packaging/installPackage.apexp?p0=04t000000000001"
    packaged = denied_message(
        "OAUTH_AUTHORIZATION_BLOCKED",
        reason,
        known_username="admin@example.com",
        install_url=link,
    )
    assert "has not installed this app" in packaged
    assert link in packaged
    assert "Until then, log in as admin@example.com." in packaged
    other = denied_message("OAUTH_AUTHORIZATION_BLOCKED", "Blocked by your administrator")
    assert "different Salesforce org" not in other
    assert "did not allow this user" in other


async def test_a_network_failure_during_refresh_does_not_end_the_grant(oauth_settings, context):
    """Nothing was refused, so the grant is intact: a later refresh may succeed."""
    svc, record = await connect(oauth_settings, context, transport())

    def unreachable(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("TEST ONLY network down", request=request)

    offline = service(oauth_settings, httpx.AsyncClient(transport=httpx.MockTransport(unreachable)))
    offline._store = svc._store
    offline._vault = svc._vault
    stale = record.model_copy(
        update={"access_token_expires_at": datetime.now(UTC) - timedelta(minutes=5)}
    )
    await offline._store.put(context, stale)
    with pytest.raises(OAuthUnavailableError):
        await offline.authorized_token(context, stale)
    assert (await offline.get(context, record.connection_id)).status is ConnectionStatus.ACTIVE


async def test_a_refused_refresh_records_salesforces_reason(oauth_settings, context):
    svc, record = await connect(oauth_settings, context, transport())
    refusing = service(
        oauth_settings,
        transport(
            token_status=400,
            token_body={"error": "invalid_grant", "error_description": "TEST ONLY"},
        ),
    )
    refusing._store = svc._store
    refusing._vault = svc._vault
    stale = record.model_copy(
        update={"access_token_expires_at": datetime.now(UTC) - timedelta(minutes=5)}
    )
    await refusing._store.put(context, stale)
    with pytest.raises(OAuthRefreshError):
        await refusing.authorized_token(context, stale)
    ended = await refusing.get(context, record.connection_id)
    assert ended.status is ConnectionStatus.EXPIRED
    assert ended.last_error == (
        "Salesforce refused to renew this authorization (invalid_grant). Reconnect Salesforce."
    )
    assert ConnectionView.of(ended).last_error == ended.last_error
    assert REFRESH not in json.dumps(ConnectionView.of(ended).model_dump(mode="json"))


async def test_refresh_failure_marks_connection_expired(oauth_settings, context):
    svc, record = await connect(oauth_settings, context, transport())
    failing = service(oauth_settings, transport(token_status=400))
    failing._store = svc._store
    failing._vault = svc._vault
    stale = record.model_copy(
        update={"access_token_expires_at": datetime.now(UTC) - timedelta(minutes=5)}
    )
    await failing._store.put(context, stale)
    with pytest.raises(OAuthRefreshError):
        await failing.authorized_token(context, stale)
    assert (await failing.get(context, record.connection_id)).status is ConnectionStatus.EXPIRED


async def test_revoked_connection_cannot_produce_a_token(oauth_settings, context):
    svc, record = await connect(oauth_settings, context, transport())
    ended = await svc.disconnect(context, record.connection_id)
    assert ended.status is ConnectionStatus.REVOKED
    assert ended.revoked_at is not None
    with pytest.raises(OAuthRefreshError):
        await svc.authorized_token(context, ended)


async def test_disconnect_destroys_sealed_material_even_if_revoke_fails(oauth_settings, context):
    """A network failure at Salesforce must not leave a usable local credential."""
    svc, record = await connect(oauth_settings, context, transport(revoke_status=500))
    await svc.disconnect(context, record.connection_id)
    assert await svc._store.get_secret(record.secret_reference) is None


async def test_refresh_token_is_carried_forward_when_salesforce_omits_it(oauth_settings, context):
    svc, record = await connect(oauth_settings, context, transport())
    rotating = service(
        oauth_settings, transport(token_body=token_response(refresh_token=None, expires_in=3600))
    )
    rotating._store = svc._store
    rotating._vault = svc._vault
    stale = record.model_copy(
        update={"access_token_expires_at": datetime.now(UTC) - timedelta(minutes=5)}
    )
    await rotating._store.put(context, stale)
    await rotating.authorized_token(context, stale)
    # Still refreshable a second time: the original refresh token survived.
    again = await rotating.get(context, record.connection_id)
    assert again.status is ConnectionStatus.ACTIVE


# ==========================================================================
# 10-12  Tenant and user isolation
# ==========================================================================


async def test_tenant_b_cannot_read_tenant_a_connection(oauth_settings, context):
    svc, record = await connect(oauth_settings, context, transport())
    intruder = TenantContext(
        tenant_id=uuid4(), user_id=uuid4(), permissions=frozenset({"salesforce:connect"})
    )
    with pytest.raises(ConnectionNotFoundError):
        await svc.get(intruder, record.connection_id)
    assert await svc.list(intruder) == ()


async def test_user_b_in_the_same_tenant_cannot_use_user_a_connection(oauth_settings, context):
    """Tenancy alone is not enough: the grant belongs to the user who made it."""
    svc, record = await connect(oauth_settings, context, transport())
    sibling = TenantContext(
        tenant_id=context.tenant_id,
        user_id=uuid4(),
        permissions=frozenset({"salesforce:connect"}),
    )
    with pytest.raises(ConnectionNotFoundError):
        await svc.get(sibling, record.connection_id)
    with pytest.raises(AuthorizationError):
        await svc.authorized_token(sibling, record)


async def test_forged_connection_id_is_not_found(oauth_settings, context):
    svc, _ = await connect(oauth_settings, context, transport())
    with pytest.raises(ConnectionNotFoundError):
        await svc.get(context, uuid4())


async def test_access_token_rejects_a_mismatched_org(oauth_settings, context):
    svc, record = await connect(oauth_settings, context, transport())
    forged = record.to_transport().model_copy(update={"org_id": "00D000000000999"})
    with pytest.raises(TenantIsolationError):
        await svc.access_token(context, forged)


async def test_access_token_rejects_a_mismatched_tenant(oauth_settings, context):
    svc, record = await connect(oauth_settings, context, transport())
    forged = record.to_transport().model_copy(update={"tenant_id": uuid4()})
    with pytest.raises(TenantIsolationError):
        await svc.access_token(context, forged)


# ==========================================================================
# Encryption at rest
# ==========================================================================


def test_ciphertext_is_bound_to_its_tenant_connection_and_reference(key):
    cipher = SecretCipher(key)
    scope = SecretScope(uuid4(), uuid4(), uuid4())
    sealed = cipher.encrypt(SecretStr(REFRESH), scope)
    assert REFRESH.encode() not in sealed
    assert cipher.decrypt(sealed, scope).get_secret_value() == REFRESH
    for wrong in (
        SecretScope(uuid4(), scope.connection_id, scope.reference),
        SecretScope(scope.tenant_id, uuid4(), scope.reference),
        SecretScope(scope.tenant_id, scope.connection_id, uuid4()),
    ):
        with pytest.raises(SecretDecryptionError):
            cipher.decrypt(sealed, wrong)


def test_tampered_ciphertext_is_rejected(key):
    cipher = SecretCipher(key)
    scope = SecretScope(uuid4(), uuid4(), uuid4())
    sealed = bytearray(cipher.encrypt(SecretStr(ACCESS), scope))
    sealed[-1] ^= 0x01
    with pytest.raises(SecretDecryptionError):
        cipher.decrypt(bytes(sealed), scope)


def test_a_different_key_cannot_open_the_ciphertext():
    scope = SecretScope(uuid4(), uuid4(), uuid4())
    sealed = SecretCipher(SecretStr(generate_key())).encrypt(SecretStr(ACCESS), scope)
    with pytest.raises(SecretDecryptionError):
        SecretCipher(SecretStr(generate_key())).decrypt(sealed, scope)


def test_short_ciphertext_is_rejected(key):
    with pytest.raises(SecretDecryptionError):
        SecretCipher(key).decrypt(b"\x00" * 4, SecretScope(uuid4(), uuid4(), uuid4()))


# ==========================================================================
# 13-15  Leakage: responses, logs, exceptions, settings
# ==========================================================================


async def test_connection_view_contains_no_token_material(oauth_settings, context):
    _, record = await connect(oauth_settings, context, transport())
    view = ConnectionView.of(record).model_dump(mode="json")
    payload = json.dumps(view)
    # No secret *value* may appear anywhere in the serialized response.
    for secret in (ACCESS, REFRESH, "client-secret-never-log-this"):
        assert secret not in payload
    # No secret-bearing *key* may exist. Checked against keys rather than the
    # text, because "refresh_token" legitimately appears as a granted OAuth
    # scope and "last_refresh_at" is a timestamp.
    assert {"secret_reference", "access_token", "refresh_token"}.isdisjoint(view)
    assert view["scopes"] == ["api", "refresh_token"]


def test_connection_view_has_no_secret_fields():
    """Built field by field, so a field added to the record cannot leak by default."""
    forbidden = {"secret_reference", "access_token", "refresh_token"}
    assert forbidden.isdisjoint(ConnectionView.model_fields)


def test_settings_never_print_their_secrets(oauth_settings):
    rendered = repr(oauth_settings) + str(oauth_settings)
    assert "client-secret-never-log-this" not in rendered
    assert oauth_settings.token_encryption_key
    assert oauth_settings.token_encryption_key.get_secret_value() not in rendered


def test_stored_credentials_never_print_their_secrets():
    credentials = StoredCredentials(
        access_token=SecretStr(ACCESS),
        refresh_token=SecretStr(REFRESH),
        issued_at=datetime.now(UTC),
        expires_at=datetime.now(UTC) + timedelta(hours=1),
    )
    rendered = repr(credentials) + str(credentials)
    assert ACCESS not in rendered
    assert REFRESH not in rendered


def test_redaction_removes_oauth_material_from_log_text():
    line = (
        f"POST /services/oauth2/token access_token={ACCESS} "
        f"refresh_token={REFRESH} client_secret=abc Authorization: Bearer {ACCESS}"
    )
    cleaned = redact_text(line)
    assert ACCESS not in cleaned
    assert REFRESH not in cleaned
    assert "abc" not in cleaned


def test_redaction_removes_token_keys_from_structured_logs():
    cleaned = redact(
        {"access_token": ACCESS, "refresh_token": REFRESH, "nested": {"client_secret": "abc"}}
    )
    assert cleaned == {
        "access_token": "[REDACTED]",
        "refresh_token": "[REDACTED]",
        "nested": {"client_secret": "[REDACTED]"},
    }


async def test_exchange_failure_logs_no_secret(oauth_settings, caplog):
    auth = SalesforceAuthService(
        transport(token_status=400, token_body={"error_description": f"bad {ACCESS}"}),
        oauth_settings,
    )
    with caplog.at_level(logging.DEBUG), pytest.raises(OAuthExchangeError):
        await auth.exchange_code(
            code="c", code_verifier="v" * 64, login_base_url="https://login.salesforce.com"
        )
    assert ACCESS not in caplog.text
    assert "client-secret-never-log-this" not in caplog.text


# ==========================================================================
# Configuration hardening
# ==========================================================================


@pytest.mark.parametrize(
    "value",
    [
        "http://evil.example.com/callback",
        "https://user:pass@backend.example.com/cb",
        "https://backend.example.com/cb#frag",
        "not-a-url",
    ],
)
def test_unsafe_redirect_uris_are_refused(value):
    with pytest.raises(ValidationError):
        Settings(_env_file=None, environment="test", salesforce_redirect_uri=value)


def test_loopback_http_redirect_is_allowed_for_development():
    settings = Settings(
        _env_file=None,
        environment="test",
        salesforce_redirect_uri="http://localhost:8000/api/v1/auth/salesforce/callback",
    )
    assert settings.salesforce_redirect_uri


@pytest.mark.parametrize(
    "value",
    [
        "https://evil.example.com",
        "http://login.salesforce.com",
        "https://login.salesforce.com.evil.test",
    ],
)
def test_login_host_must_be_salesforce(value):
    with pytest.raises(ValidationError):
        Settings(_env_file=None, environment="test", salesforce_login_base_url=value)


@pytest.mark.parametrize("value", ["short", "!!!!", ""])
def test_malformed_encryption_keys_are_refused(value):
    with pytest.raises(ValidationError):
        Settings(_env_file=None, environment="test", token_encryption_key=value)


def test_connection_record_requires_a_timestamp_for_terminal_states(context):
    now = datetime.now(UTC)
    with pytest.raises(ValidationError):
        ConnectionRecord(
            tenant_id=context.tenant_id,
            user_id=context.user_id,
            org_id=ORG_ID,
            salesforce_user_id=SF_USER,
            username="a@b.com",
            instance_url=INSTANCE,
            status=ConnectionStatus.REVOKED,
            created_at=now,
            updated_at=now,
        )


@pytest.mark.parametrize(
    "value",
    [
        "http://example.my.salesforce.com",
        "https://example.my.salesforce.com.evil.test",
        "https://example.my.salesforce.com/services",
        "https://user:pass@example.my.salesforce.com",
    ],
)
def test_identity_rejects_untrusted_instance_urls(value):
    with pytest.raises(ValidationError):
        SalesforceIdentity(org_id=ORG_ID, user_id=SF_USER, username="a@b.com", instance_url=value)


def test_vault_read_of_unknown_reference_is_not_found(key):
    store = InMemoryConnectionStore()
    vault = EncryptedSecretVault(SecretCipher(key), store)

    async def check() -> None:
        with pytest.raises(ConnectionNotFoundError):
            await vault.read(
                TenantContext(tenant_id=uuid4(), user_id=uuid4()), uuid4(), UUID(int=0)
            )

    import asyncio

    asyncio.run(check())
