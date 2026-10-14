"""Salesforce authorization endpoints.

Application authentication and Salesforce authorization are separate concerns
and stay separate here. Authenticated routes resolve a verified application
identity first. The fixed browser redirect completes only a flow previously
started by an authenticated user and recovers that identity from short-lived,
single-use server-side OAuth state.

No response on this router contains token material.
"""

import json
import re
import secrets
from html import escape
from typing import Annotated, cast
from urllib.parse import urlsplit
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import HTMLResponse, PlainTextResponse

from app.api.dependencies import tenant_context
from app.api.schemas import (
    AuthModeResponse,
    ConnectionListResponse,
    DisconnectResponse,
    OrgChoice,
    SalesforceCallbackResponse,
    SalesforceStartResponse,
    SessionRequest,
    SessionResponse,
    SignInRequest,
    SignInStartResponse,
    SignOutResponse,
)
from app.common.errors import ApplicationError
from app.config.settings import SalesforceOrgApp, Settings
from app.salesforce.connection_models import (
    TERMINAL_STATES,
    ConnectionRecord,
    ConnectionStatus,
    ConnectionView,
)
from app.salesforce.connections import SalesforceConnectionService
from app.salesforce.oauth import (
    OAuthConfigurationError,
    OAuthDeniedError,
    SalesforceAuthService,
    denied_message,
)
from app.salesforce.oauth_state import AuthorizationState, InMemoryStateStore, OAuthStateError
from app.security.authorization import require_permission
from app.security.sessions import (
    SessionStore,
    SignInError,
    SignInOrgError,
    SignInRequiredError,
    SignInResults,
    SignInUnavailableError,
    salesforce_identity,
)
from app.security.tenant import TenantContext

router = APIRouter(prefix="/api/v1/auth/salesforce", tags=["salesforce-auth"])

# Salesforce authorization codes are opaque; bound and character-checked so a
# hostile callback cannot smuggle control characters or an oversized body in.
MAX_CODE_LENGTH = 512
MAX_STATE_LENGTH = 256


def _services(
    request: Request,
) -> tuple[SalesforceAuthService, SalesforceConnectionService, InMemoryStateStore, Settings]:
    state = request.app.state
    auth = cast(SalesforceAuthService | None, getattr(state, "salesforce_auth", None))
    connections = cast(
        SalesforceConnectionService | None, getattr(state, "salesforce_connections", None)
    )
    states = cast(InMemoryStateStore | None, getattr(state, "oauth_states", None))
    if auth is None or connections is None or states is None:
        raise OAuthConfigurationError()
    return auth, connections, states, cast(Settings, state.settings)


def _login_base_url(settings: Settings) -> str:
    return settings.salesforce_login_base_url


@router.get("/complete", include_in_schema=False, response_model=None)
async def browser_completion(
    request: Request,
    state: Annotated[str, Query(min_length=1, max_length=MAX_STATE_LENGTH)],
    code: Annotated[str | None, Query(max_length=MAX_CODE_LENGTH)] = None,
    error: Annotated[str | None, Query(max_length=128)] = None,
    error_description: Annotated[str | None, Query(max_length=512)] = None,
) -> HTMLResponse | PlainTextResponse:
    """Complete the fixed Salesforce browser redirect on the backend.

    OAuth state was issued only after application authentication and binds the
    flow to that tenant and user. Completing here removes the fragile popup to
    main-window code relay while keeping the authorization code and all token
    material on the backend.
    """
    settings = cast(Settings, request.app.state.settings)
    try:
        auth, connections, states, settings = _services(request)
        issued = states.redeem_redirect(state)
        if issued.purpose == "login":
            await _sign_in(
                request, auth, connections, settings, issued, code, error, error_description
            )
            return _browser_completion_page(
                settings,
                message="Signed in to Salesforce. You can close this window.",
                signal="salesforce-login-complete",
            )
        trusted_context = TenantContext(
            tenant_id=issued.tenant_id,
            user_id=issued.user_id,
            permissions=frozenset({"salesforce:connect"}),
        )
        if error:
            raise OAuthDeniedError(
                denied_message(
                    error,
                    error_description,
                    redirect_uri=settings.salesforce_redirect_uri,
                    known_username=known_username(await connections.list(trusted_context)),
                    install_url=settings.salesforce_package_install_url,
                )
            )
        if not code or not code.strip() or not _is_plausible_code(code):
            raise OAuthStateError()

        credentials, identity = await auth.exchange_code(
            code=code,
            code_verifier=issued.code_verifier,
            login_base_url=issued.login_base_url,
        )
        await connections.establish(
            trusted_context,
            identity=identity,
            credentials=credentials,
            scopes=tuple(settings.salesforce_scopes.split()),
        )
        await _fresh_start_all(request, connections, trusted_context)
    except ApplicationError as failure:
        return _browser_completion_page(
            settings,
            success=False,
            message=failure.public_message,
            status_code=failure.status_code,
        )
    return _browser_completion_page(settings)


@router.get("/start", response_model=SalesforceStartResponse)
async def start(
    request: Request,
    context: Annotated[TenantContext, Depends(tenant_context)],
) -> SalesforceStartResponse:
    """Begin authorization.

    The authorization URL is returned as data rather than as a 302 so the
    extension controls navigation and no redirect is issued to an unverified
    caller. The login host comes from server settings, never from the request.
    """
    require_permission(context, "salesforce:connect")
    auth, connections, states, settings = _services(request)
    if settings.auth_mode == "salesforce":
        # Signed-in people reconnect by signing in again (POST /login), so a
        # session can never gain a connection to someone else's Salesforce user.
        raise SignInRequiredError()
    if not auth.configured():
        raise OAuthConfigurationError()
    login_base_url = _login_base_url(settings)
    hint = reconnect_hint(await connections.list(context))
    issued = states.issue(
        tenant_id=context.tenant_id, user_id=context.user_id, login_base_url=login_base_url
    )
    return SalesforceStartResponse(
        authorization_url=auth.authorization_url(
            state=issued.state,
            code_verifier=issued.code_verifier,
            login_base_url=login_base_url,
            login_hint=hint,
        ),
        state=issued.state,
        expires_at=issued.expires_at,
    )


@router.get("/callback", response_model=SalesforceCallbackResponse)
async def callback(
    request: Request,
    context: Annotated[TenantContext, Depends(tenant_context)],
    state: Annotated[str, Query(min_length=1, max_length=MAX_STATE_LENGTH)],
    code: Annotated[str | None, Query(max_length=MAX_CODE_LENGTH)] = None,
    error: Annotated[str | None, Query(max_length=128)] = None,
    error_description: Annotated[str | None, Query(max_length=512)] = None,
) -> SalesforceCallbackResponse:
    """Complete authorization.

    State is redeemed before the code is used, and redemption is single-use, so
    a replayed callback fails even when it carries a genuine code. A callback
    is never accepted merely because a `code` is present.
    """
    require_permission(context, "salesforce:connect")
    auth, connections, states, settings = _services(request)
    if settings.auth_mode == "salesforce":
        raise SignInRequiredError()

    # Redeem first: an error response must still consume the state.
    issued = states.redeem(state, tenant_id=context.tenant_id, user_id=context.user_id)

    if error:
        raise OAuthDeniedError(
            denied_message(
                error,
                error_description,
                redirect_uri=settings.salesforce_redirect_uri,
                known_username=known_username(await connections.list(context)),
                install_url=settings.salesforce_package_install_url,
            )
        )
    if not code or not code.strip() or not _is_plausible_code(code):
        raise OAuthStateError()

    credentials, identity = await auth.exchange_code(
        code=code,
        code_verifier=issued.code_verifier,
        login_base_url=issued.login_base_url,
    )
    record = await connections.establish(
        context,
        identity=identity,
        credentials=credentials,
        scopes=tuple(settings.salesforce_scopes.split()),
    )
    await _fresh_start_all(request, connections, context)
    return SalesforceCallbackResponse(connection=ConnectionView.of(record))


@router.get("/connections", response_model=ConnectionListResponse)
async def list_connections(
    request: Request,
    context: Annotated[TenantContext, Depends(tenant_context)],
) -> ConnectionListResponse:
    require_permission(context, "salesforce:connect")
    _, connections, _, _ = _services(request)
    records = await connections.list(context)
    return ConnectionListResponse(connections=tuple(ConnectionView.of(r) for r in records))


@router.get("/connections/{connection_id}", response_model=ConnectionView)
async def get_connection(
    request: Request,
    context: Annotated[TenantContext, Depends(tenant_context)],
    connection_id: UUID,
) -> ConnectionView:
    """Ownership is resolved in the store; a foreign id is indistinguishable
    from an unknown one (404), so this cannot be used to enumerate."""
    require_permission(context, "salesforce:connect")
    _, connections, _, _ = _services(request)
    return ConnectionView.of(await connections.get(context, connection_id))


@router.post("/disconnect/{connection_id}", response_model=DisconnectResponse)
async def disconnect(
    request: Request,
    context: Annotated[TenantContext, Depends(tenant_context)],
    connection_id: UUID,
) -> DisconnectResponse:
    require_permission(context, "salesforce:connect")
    _, connections, _, _ = _services(request)
    record = await connections.disconnect(context, connection_id)
    await _fresh_start(request, connection_id)
    return DisconnectResponse(connection=ConnectionView.of(record))


@router.get("/mode", response_model=AuthModeResponse)
async def auth_mode(request: Request) -> AuthModeResponse:
    """How people get into this backend. Public: it tells the page which login to show."""
    settings = cast(Settings, request.app.state.settings)
    apps = settings.salesforce_apps
    orgs = (
        tuple(OrgChoice(key=app.key, label=app.label) for app in apps)
        if settings.auth_mode == "salesforce" and len(apps) > 1
        else ()
    )
    return AuthModeResponse(auth_mode=settings.auth_mode, orgs=orgs)


# Salesforce's shared login hosts: an app configured with one may start on the org's My Domain.
GENERIC_LOGIN_HOSTS = frozenset(
    {"login.salesforce.com", "test.salesforce.com", "login.salesforce.mil", "test.salesforce.mil"}
)
_MY_DOMAIN = re.compile(
    r"[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)*\.my\.salesforce\.(?:com|mil)"
)


def my_domain_origin(host: str | None) -> str | None:
    """The https origin of a Salesforce My Domain host, or None for anything else."""
    value = (host or "").strip().lower()
    return f"https://{value}" if len(value) <= 253 and _MY_DOMAIN.fullmatch(value) else None


def _sign_in_app(settings: Settings, body: SignInRequest | None) -> tuple[SalesforceOrgApp, str]:
    """The login app, and the host the sign-in starts on.

    Each org's users log in through that org's own app. When the page says
    which My Domain the browser is signed in to, an app configured with the
    shared login host starts there instead: Salesforce then recognizes the
    browser's existing session, so nobody types a password again. Only a
    Salesforce My Domain is ever used; anything else is ignored.
    """
    hint = my_domain_origin(body.login_host if body else None)
    if body and body.org:
        app = settings.salesforce_app(body.org)
    else:
        app = next(
            (item for item in settings.salesforce_apps if hint and item.login_base_url == hint),
            None,
        ) or settings.salesforce_app("default")
    if app is None:
        raise SignInOrgError()
    if hint and urlsplit(app.login_base_url).hostname in GENERIC_LOGIN_HOSTS:
        return app, hint
    return app, app.login_base_url


@router.post("/login", response_model=SignInStartResponse)
async def sign_in(request: Request, body: SignInRequest | None = None) -> SignInStartResponse:
    """Start signing in with Salesforce.

    No application identity exists yet: whoever logs in at Salesforce becomes
    one. The login nonce goes only to this caller; the session is issued
    only to a caller that presents it (POST /session).
    """
    settings = cast(Settings, request.app.state.settings)
    if settings.auth_mode != "salesforce":
        raise SignInUnavailableError()
    auth, _, states, settings = _services(request)
    if not auth.configured():
        raise OAuthConfigurationError()
    app, login_base_url = _sign_in_app(settings, body)
    issued, nonce = states.issue_login(login_base_url=login_base_url, oauth_app=app.key)
    return SignInStartResponse(
        authorization_url=auth.authorization_url(
            state=issued.state,
            code_verifier=issued.code_verifier,
            login_base_url=login_base_url,
            app=app,
        ),
        state=issued.state,
        login_nonce=nonce,
        expires_at=issued.expires_at,
    )


@router.post("/session", response_model=SessionResponse)
async def create_session(request: Request, body: SessionRequest) -> SessionResponse:
    """Collect this page's sign-in: pending, signed in, or why it failed.

    Only the page holding the sign-in's nonce gets its result, and a
    session is issued once. Every response is already no-store.
    """
    settings = cast(Settings, request.app.state.settings)
    if settings.auth_mode != "salesforce":
        raise SignInUnavailableError()
    _, _, states, _ = _services(request)
    results = cast(SignInResults, request.app.state.sign_ins)
    result = results.collect(body.state, body.login_nonce)
    if result is None:
        if states.pending_login(body.state, body.login_nonce):
            return SessionResponse(status="pending")
        raise SignInError()
    if result.status == "working":
        return SessionResponse(status="pending")
    if result.status == "failed" or result.tenant_id is None or result.user_id is None:
        raise OAuthDeniedError(result.message or None)
    token, session = cast(SessionStore, request.app.state.sessions).issue(
        tenant_id=result.tenant_id, user_id=result.user_id, username=result.username
    )
    return SessionResponse(
        status="signed_in",
        session_token=token,
        expires_at=session.expires_at,
        username=session.username,
    )


@router.post("/logout", response_model=SignOutResponse)
async def sign_out(
    request: Request,
    context: Annotated[TenantContext, Depends(tenant_context)],
) -> SignOutResponse:
    """Sign out everywhere and end this backend's access to the person's org."""
    settings = cast(Settings, request.app.state.settings)
    if settings.auth_mode != "salesforce":
        raise SignInUnavailableError()
    require_permission(context, "salesforce:connect")
    _, connections, _, _ = _services(request)
    disconnected = 0
    for record in await connections.list(context):
        if record.status not in TERMINAL_STATES:
            await connections.disconnect(context, record.connection_id)
            await _fresh_start(request, record.connection_id)
            disconnected += 1
    cast(SessionStore, request.app.state.sessions).revoke_user(context.tenant_id, context.user_id)
    return SignOutResponse(disconnected=disconnected)


async def _sign_in(
    request: Request,
    auth: SalesforceAuthService,
    connections: SalesforceConnectionService,
    settings: Settings,
    issued: AuthorizationState,
    code: str | None,
    error: str | None,
    error_description: str | None,
) -> None:
    """Someone logged in at Salesforce: connect their org as their own identity.

    The identity comes from Salesforce's identity service, called by the
    backend with the token it just redeemed, so the browser cannot choose
    whose org it gets. The outcome is recorded for the page that started
    the sign-in (POST /session).
    """
    if settings.auth_mode != "salesforce" or issued.login_nonce_digest is None:
        raise OAuthStateError()
    results = cast(SignInResults, request.app.state.sign_ins)
    results.begin(issued.state, issued.login_nonce_digest)
    try:
        tenant_id, user_id, username = await _connect_person(
            request, auth, connections, settings, issued, code, error, error_description
        )
    except ApplicationError as failure:
        results.fail(issued.state, failure.public_message)
        raise
    except Exception:
        # Never leave the page waiting on a sign-in that cannot finish.
        results.fail(issued.state, SignInError.public_message)
        raise
    results.succeed(issued.state, tenant_id=tenant_id, user_id=user_id, username=username)


async def _connect_person(
    request: Request,
    auth: SalesforceAuthService,
    connections: SalesforceConnectionService,
    settings: Settings,
    issued: AuthorizationState,
    code: str | None,
    error: str | None,
    error_description: str | None,
) -> tuple[UUID, UUID, str]:
    app = _flow_app(settings, issued)
    if error:
        several = len(settings.salesforce_apps) > 1
        raise OAuthDeniedError(
            denied_message(
                error,
                error_description,
                redirect_uri=settings.salesforce_redirect_uri,
                install_url=settings.salesforce_package_install_url,
                org_label=app.label if several else None,
            )
        )
    if not code or not code.strip() or not _is_plausible_code(code):
        raise OAuthStateError()
    credentials, identity = await auth.exchange_code(
        code=code,
        code_verifier=issued.code_verifier,
        login_base_url=issued.login_base_url,
        app=app,
    )
    tenant_id, user_id = salesforce_identity(identity.org_id, identity.user_id)
    person = TenantContext(
        tenant_id=tenant_id,
        user_id=user_id,
        permissions=frozenset({"salesforce:connect"}),
    )
    await connections.establish(
        person,
        identity=identity,
        credentials=credentials,
        scopes=tuple(settings.salesforce_scopes.split()),
        oauth_app=app.key,
    )
    await _fresh_start_all(request, connections, person)
    return tenant_id, user_id, identity.username


def _flow_app(settings: Settings, issued: AuthorizationState) -> SalesforceOrgApp:
    app = settings.salesforce_app(issued.oauth_app)
    if app is None:
        # The org's app was removed while its login was in progress.
        raise OAuthConfigurationError()
    return app


def known_username(records: tuple[ConnectionRecord, ...]) -> str | None:
    """The Salesforce account this user connected most recently, if any."""
    latest = max(records, key=lambda record: record.updated_at, default=None)
    return latest.username if latest else None


def reconnect_hint(records: tuple[ConnectionRecord, ...]) -> str | None:
    """Re-authorizing an expired account: pre-fill its username at Salesforce.

    Only when nothing is active: connecting again while connected (switching
    accounts) gets the account chooser instead.
    """
    if any(record.status is ConnectionStatus.ACTIVE for record in records):
        return None
    ended = [
        record
        for record in records
        if record.status in {ConnectionStatus.EXPIRED, ConnectionStatus.ERROR}
    ]
    latest = max(ended, key=lambda record: record.updated_at, default=None)
    return latest.username if latest else None


async def _fresh_start_all(
    request: Request, connections: SalesforceConnectionService, context: TenantContext
) -> None:
    """After a login: every connection of this user starts from nothing.

    The new grant gets fresh MCP sessions; connections it replaced (another
    account, or an expired grant) lose theirs.
    """
    for record in await connections.list(context):
        await _fresh_start(request, record.connection_id)


async def _fresh_start(request: Request, connection_id: UUID) -> None:
    """Drop MCP sessions and cached schemas made with an old grant.

    After a reconnect this lets every MCP server connect with the new token
    at once, instead of waiting out the back-off from the failed attempts.
    """
    capabilities = getattr(request.app.state, "capability_provider", None)
    if capabilities is not None:
        await capabilities.forget(connection_id)
    schemas = getattr(request.app.state, "schemas", None)
    if schemas is not None:
        schemas.forget(connection_id)


def _is_plausible_code(code: str) -> bool:
    """Reject anything that is not an opaque token-shaped value.

    Salesforce codes are URL-safe; a value containing whitespace, control
    characters or a URL is a malformed or hostile callback.
    """
    if any(character.isspace() or ord(character) < 0x20 for character in code):
        return False
    parsed = urlsplit(code)
    return not parsed.scheme and not parsed.netloc


def _browser_completion_page(
    settings: Settings,
    *,
    success: bool = True,
    message: str = "Salesforce connected. You can close this window.",
    status_code: int = 200,
    signal: str | None = None,
) -> HTMLResponse | PlainTextResponse:
    if not settings.demo_origins:
        return PlainTextResponse(message, status_code=status_code)
    nonce = secrets.token_urlsafe(18)
    target = json.dumps(settings.demo_origins[0])
    # A hint only: a sign-in's result is collected by its page (POST /session).
    if not success:
        signal = "salesforce-oauth-failed"
    elif signal is None:
        signal = "salesforce-oauth-connected"
    payload = {"type": signal, "message": message}
    safe_message = escape(message)
    script_payload = json.dumps(payload).replace("<", "\\u003c")
    title = "Salesforce connected" if success else "Salesforce login did not complete"
    hint = (
        "This window closes by itself."
        if success
        else "You can close this window. The app shows the same message."
    )
    html = f"""<!doctype html>
<html><head><meta charset="utf-8"><title>Salesforce authorization</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style nonce="{nonce}">
body {{ margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f4f6fb;
  font-family: "Segoe UI", system-ui, -apple-system, sans-serif; color: #0f172a; }}
main {{ max-width: 460px; margin: 24px; padding: 24px 26px; background: #fff; border-radius: 16px;
  border: 1px solid #e2e6f0; box-shadow: 0 10px 30px rgba(15,23,42,.08); }}
h1 {{ margin: 0 0 10px; font-size: 18px; color: {"#047857" if success else "#b91c1c"}; }}
p {{ margin: 0 0 10px; line-height: 1.5; font-size: 14px; }}
.hint {{ color: #5d6781; font-size: 12px; margin: 0; }}
</style></head>
<body><main><h1>{escape(title)}</h1><p>{safe_message}</p><p class="hint">{escape(hint)}</p></main>
<script nonce="{nonce}">
history.replaceState(null, "", window.location.pathname);
const targetOrigin = {target};
if (window.opener) {{
  window.opener.postMessage({script_payload}, targetOrigin);
  {"window.setTimeout(() => window.close(), 250);" if success else ""}
}}
</script></body></html>"""
    return HTMLResponse(
        html,
        status_code=status_code,
        headers={
            "Content-Security-Policy": (
                f"default-src 'none'; script-src 'nonce-{nonce}'; style-src 'nonce-{nonce}'"
            ),
            "Referrer-Policy": "no-referrer",
        },
    )
