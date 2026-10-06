"""Sessions for the Orglyst extension (AGENT_AUTH_MODE=extension).

No OAuth and no client credentials: the extension says which org and user its
browser is logged in to, and gets a backend session for that org. The backend
cannot verify the claim, and does not need to for safety: it holds no
Salesforce credential, and every Salesforce request for this session is made by
the extension with the browser's own Salesforce session (browser_relay.py), so
a false claim can only ever reach the caller's own Salesforce access. Each
session gets a fresh application identity, so no one can open another
person's conversations by naming their org and user.

This is why the mode is for one person's local backend (see settings).
"""

from typing import Annotated, cast
from uuid import uuid4

from fastapi import APIRouter, Depends, Request

from app.api.dependencies import tenant_context
from app.api.schemas import SessionResponse, SignOutResponse
from app.common.errors import AuthorizationError
from app.config.settings import Settings
from app.salesforce.browser_connections import BrowserConnections, BrowserIdentity
from app.security.sessions import SessionStore, SignInUnavailableError
from app.security.tenant import TenantContext

router = APIRouter(prefix="/api/v1/auth/extension", tags=["extension-auth"])


class ExtensionOriginError(AuthorizationError):
    code = "extension_origin_not_allowed"
    public_message = "Only the Orglyst extension allowed in AGENT_EXTENSION_ORIGINS can connect."


def _browser_connections(request: Request) -> tuple[Settings, BrowserConnections]:
    settings = cast(Settings, request.app.state.settings)
    connections = getattr(request.app.state, "browser_connections", None)
    if settings.auth_mode != "extension" or not isinstance(connections, BrowserConnections):
        raise SignInUnavailableError()
    return settings, connections


@router.post("/session", response_model=SessionResponse)
async def open_session(request: Request, body: BrowserIdentity) -> SessionResponse:
    """A session for the org the extension's browser is logged in to."""
    settings, connections = _browser_connections(request)
    # Browsers name the calling extension in Origin; anything else is turned away.
    if request.headers.get("origin") not in settings.extension_origins:
        raise ExtensionOriginError()
    tenant_id, user_id = uuid4(), uuid4()
    token, session = cast(SessionStore, request.app.state.sessions).issue(
        tenant_id=tenant_id, user_id=user_id, username=body.username
    )
    connections.register(
        TenantContext(tenant_id=tenant_id, user_id=user_id, permissions=frozenset()), body
    )
    return SessionResponse(
        status="signed_in",
        session_token=token,
        expires_at=session.expires_at,
        username=session.username,
    )


@router.post("/logout", response_model=SignOutResponse)
async def close_session(
    request: Request,
    context: Annotated[TenantContext, Depends(tenant_context)],
) -> SignOutResponse:
    """End this session and forget its org."""
    _, connections = _browser_connections(request)
    record = connections.forget(context)
    if record is not None:
        capabilities = getattr(request.app.state, "capability_provider", None)
        if capabilities is not None:
            await capabilities.forget(record.connection_id)
        schemas = getattr(request.app.state, "schemas", None)
        if schemas is not None:
            schemas.forget(record.connection_id)
    cast(SessionStore, request.app.state.sessions).revoke_user(context.tenant_id, context.user_id)
    return SignOutResponse(disconnected=1 if record is not None else 0)
