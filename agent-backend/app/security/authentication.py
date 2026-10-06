import secrets
from typing import Protocol

from app.common.errors import AuthenticationError
from app.config.settings import Settings
from app.security.sessions import SessionStore
from app.security.tenant import TenantContext


class Authenticator(Protocol):
    async def authenticate(self, authorization: str | None) -> TenantContext: ...


class DenyAuthenticator:
    async def authenticate(self, authorization: str | None) -> TenantContext:
        raise AuthenticationError()


def identity_permissions(settings: Settings, *, salesforce_read: bool) -> frozenset[str]:
    """What an application identity may do; Salesforce still enforces its own permissions."""
    read_permissions: frozenset[str] = (
        frozenset(
            {
                "salesforce:metadata:read",
                "salesforce:schema:read",
                "salesforce:mcp:read",
                "salesforce:data:read",
                "salesforce:limits:read",
            }
        )
        if salesforce_read
        else frozenset()
    )
    # Write permissions follow the agent mode, so the identity cannot hold a
    # capability the policy has not enabled (a second, independent gate).
    if read_permissions and settings.agent_mode in {"safe_write", "full_agent"}:
        read_permissions |= {"salesforce:mcp:write"}
    if read_permissions and settings.agent_mode == "full_agent":
        read_permissions |= {"salesforce:platform:admin"}
    return read_permissions | frozenset(
        {
            "agent:chat",
            "backend:status",
            # Authorizing a Salesforce org is a user action, not a tool
            # action, so it is granted to the identity rather than
            # carried by ToolRisk.
            "salesforce:connect",
        }
    )


class DevelopmentAuthenticator:
    """One server-configured identity for loopback development; never a Salesforce token."""

    def __init__(self, settings: Settings) -> None:
        if settings.environment == "production" or settings.auth_mode != "development":
            raise ValueError("Development authentication is not enabled")
        if not settings.dev_bearer_token or not settings.dev_tenant_id or not settings.dev_user_id:
            raise ValueError("Incomplete development identity")
        self._token = settings.dev_bearer_token
        self._context = TenantContext(
            tenant_id=settings.dev_tenant_id,
            user_id=settings.dev_user_id,
            permissions=identity_permissions(
                settings, salesforce_read=settings.dev_salesforce_read_enabled
            ),
        )

    async def authenticate(self, authorization: str | None) -> TenantContext:
        scheme, _, token = (authorization or "").partition(" ")
        if scheme.lower() != "bearer" or not secrets.compare_digest(
            token.encode(), self._token.get_secret_value().encode()
        ):
            raise AuthenticationError()
        return self._context


class SalesforceSessionAuthenticator:
    """Backend sessions: each one is one Salesforce user in their own org.

    "salesforce": issued after Sign in with Salesforce. "extension": issued to
    the Orglyst extension for the org its browser is logged in to, whose
    Salesforce requests the extension then makes itself.
    """

    def __init__(self, settings: Settings, sessions: SessionStore) -> None:
        if settings.auth_mode not in {"salesforce", "extension"}:
            raise ValueError("Backend sessions are not enabled")
        self._sessions = sessions
        # Data access is the person's own: Salesforce enforces their profile,
        # permission sets, sharing and field-level security on every call.
        self._permissions = identity_permissions(settings, salesforce_read=True)

    async def authenticate(self, authorization: str | None) -> TenantContext:
        scheme, _, token = (authorization or "").partition(" ")
        session = self._sessions.resolve(token) if scheme.lower() == "bearer" else None
        if session is None:
            raise AuthenticationError()
        return TenantContext(
            tenant_id=session.tenant_id,
            user_id=session.user_id,
            permissions=self._permissions,
        )
