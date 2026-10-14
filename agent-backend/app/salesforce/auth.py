from typing import Protocol
from uuid import UUID

from app.salesforce.models import OAuthAccessToken, SalesforceConnection
from app.security.tenant import TenantContext


class ConnectionRepository(Protocol):
    async def get(self, context: TenantContext, connection_id: UUID) -> SalesforceConnection: ...


class SalesforceAuthProvider(Protocol):
    """OAuth implementation must bind tokens to a verified tenant, connection and org.

    No browser cookies, username/password flow, or plaintext persistence is supported.
    OAuth registration/callback/refresh and encrypted vault implementation are Phase 2.
    """

    async def access_token(
        self,
        context: TenantContext,
        connection: SalesforceConnection,
    ) -> OAuthAccessToken: ...
