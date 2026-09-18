import secrets
from typing import Protocol

from app.common.errors import AuthenticationError
from app.config.settings import Settings
from app.security.tenant import TenantContext


class Authenticator(Protocol):
    async def authenticate(self, authorization: str | None) -> TenantContext: ...


class DenyAuthenticator:
    async def authenticate(self, authorization: str | None) -> TenantContext:
        raise AuthenticationError()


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
            permissions=frozenset(
                {
                    "agent:chat",
                    "backend:status",
                    # Authorizing a Salesforce org is a user action, not a tool
                    # action, so it is granted to the identity rather than
                    # carried by ToolRisk.
                    "salesforce:connect",
                }
            ),
        )

    async def authenticate(self, authorization: str | None) -> TenantContext:
        scheme, _, token = (authorization or "").partition(" ")
        if scheme.lower() != "bearer" or not secrets.compare_digest(
            token.encode(), self._token.get_secret_value().encode()
        ):
            raise AuthenticationError()
        return self._context
