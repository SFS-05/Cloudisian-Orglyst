"""Salesforce authorization endpoints.

Application authentication and Salesforce authorization are separate concerns
and stay separate here. Every route below requires a verified application
identity *first* (`tenant_context`), and only then resolves which Salesforce
connection that identity is permitted to use. An OAuth state value is never
treated as proof of who is calling.

No response on this router contains token material.
"""

from typing import Annotated, cast
from urllib.parse import urlsplit
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Request

from app.api.dependencies import tenant_context
from app.api.schemas import (
    ConnectionListResponse,
    DisconnectResponse,
    SalesforceCallbackResponse,
    SalesforceStartResponse,
)
from app.config.settings import Settings
from app.salesforce.connection_models import ConnectionView
from app.salesforce.connections import SalesforceConnectionService
from app.salesforce.oauth import OAuthConfigurationError, OAuthDeniedError, SalesforceAuthService
from app.salesforce.oauth_state import InMemoryStateStore, OAuthStateError
from app.security.authorization import require_permission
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
    auth, _, states, settings = _services(request)
    if not auth.configured():
        raise OAuthConfigurationError()
    login_base_url = _login_base_url(settings)
    issued = states.issue(
        tenant_id=context.tenant_id, user_id=context.user_id, login_base_url=login_base_url
    )
    return SalesforceStartResponse(
        authorization_url=auth.authorization_url(
            state=issued.state,
            code_verifier=issued.code_verifier,
            login_base_url=login_base_url,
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
) -> SalesforceCallbackResponse:
    """Complete authorization.

    State is redeemed before the code is used, and redemption is single-use, so
    a replayed callback fails even when it carries a genuine code. A callback
    is never accepted merely because a `code` is present.
    """
    require_permission(context, "salesforce:connect")
    auth, connections, states, settings = _services(request)

    # Redeem first: an error response must still consume the state.
    issued = states.redeem(state, tenant_id=context.tenant_id, user_id=context.user_id)

    if error:
        raise OAuthDeniedError()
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
    return DisconnectResponse(connection=ConnectionView.of(record))


def _is_plausible_code(code: str) -> bool:
    """Reject anything that is not an opaque token-shaped value.

    Salesforce codes are URL-safe; a value containing whitespace, control
    characters or a URL is a malformed or hostile callback.
    """
    if any(character.isspace() or ord(character) < 0x20 for character in code):
        return False
    parsed = urlsplit(code)
    return not parsed.scheme and not parsed.netloc
