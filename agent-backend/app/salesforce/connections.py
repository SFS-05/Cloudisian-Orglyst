"""Connection lifecycle and authorized resolution.

This is the only supported way for later phases to obtain a usable Salesforce
connection. Tools never hold, refresh or even see token material: they ask this
service for an access token bound to a connection they are allowed to use, and
it resolves ownership, freshness and refresh on their behalf.

It also implements `SalesforceAuthProvider`, so the existing read-only REST
transport in rest.py works against it unchanged.
"""

from datetime import UTC, datetime, timedelta
from uuid import UUID

from pydantic import SecretStr

from app.common.errors import AuthorizationError, TenantIsolationError
from app.persistence.connections import (
    ConnectionNotFoundError,
    EncryptedSecretVault,
    InMemoryConnectionStore,
)
from app.salesforce.connection_models import (
    ConnectionRecord,
    ConnectionStatus,
    SalesforceIdentity,
    StoredCredentials,
)
from app.salesforce.models import OAuthAccessToken, SalesforceConnection
from app.salesforce.oauth import OAuthRefreshError, SalesforceAuthService
from app.security.tenant import TenantContext

# Refresh slightly early so a token does not expire mid-request.
REFRESH_SKEW = timedelta(seconds=120)


class SalesforceConnectionService:
    def __init__(
        self,
        *,
        store: InMemoryConnectionStore,
        vault: EncryptedSecretVault,
        auth: SalesforceAuthService,
        login_base_url: str,
    ) -> None:
        self._store = store
        self._vault = vault
        self._auth = auth
        self._login_base_url = login_base_url

    # --- creation ----------------------------------------------------------

    async def establish(
        self,
        context: TenantContext,
        *,
        identity: SalesforceIdentity,
        credentials: StoredCredentials,
        scopes: tuple[str, ...],
    ) -> ConnectionRecord:
        """Persist a newly authorized connection and seal its tokens."""
        now = datetime.now(UTC)
        record = ConnectionRecord(
            tenant_id=context.tenant_id,
            user_id=context.user_id,
            org_id=identity.org_id,
            salesforce_user_id=identity.user_id,
            username=identity.username,
            instance_url=identity.instance_url,
            scopes=scopes,
            status=ConnectionStatus.ACTIVE,
            created_at=now,
            updated_at=now,
            last_refresh_at=now,
            access_token_expires_at=credentials.expires_at,
        )
        await self._seal(context, record, credentials)
        await self._store.put(context, record)
        return record

    # --- reads -------------------------------------------------------------

    async def list(self, context: TenantContext) -> tuple[ConnectionRecord, ...]:
        return await self._store.list(context)

    async def get(self, context: TenantContext, connection_id: UUID) -> ConnectionRecord:
        return await self._store.get(context, connection_id)

    # --- lifecycle ---------------------------------------------------------

    async def disconnect(self, context: TenantContext, connection_id: UUID) -> ConnectionRecord:
        """Revoke at Salesforce where possible, then destroy local material.

        Local teardown happens even if the remote revoke fails, so a network
        problem cannot leave a usable credential behind on this server.
        """
        record = await self._store.get(context, connection_id)
        refresh = await self._read_secret(context, record, "refresh")
        if refresh is not None:
            await self._auth.revoke(token=refresh, login_base_url=self._login_base_url)
        await self._vault.destroy(record.secret_reference)
        await self._vault.destroy(_access_reference(record.secret_reference))
        now = datetime.now(UTC)
        ended = record.model_copy(
            update={
                "status": ConnectionStatus.REVOKED,
                "updated_at": now,
                "revoked_at": now,
                "access_token_expires_at": None,
            }
        )
        await self._store.put(context, ended)
        return ended

    async def mark_error(
        self, context: TenantContext, record: ConnectionRecord, reason: str
    ) -> ConnectionRecord:
        updated = record.model_copy(
            update={
                "status": ConnectionStatus.ERROR,
                "updated_at": datetime.now(UTC),
                # A fixed reason string; upstream messages can echo submitted values.
                "last_error": reason[:256],
            }
        )
        await self._store.put(context, updated)
        return updated

    # --- authorized access -------------------------------------------------

    async def access_token(
        self, context: TenantContext, connection: SalesforceConnection
    ) -> OAuthAccessToken:
        """`SalesforceAuthProvider` implementation used by the REST transport."""
        context.require_tenant(connection.tenant_id)
        record = await self._store.get(context, connection.connection_id)
        if record.org_id != connection.org_id:
            raise TenantIsolationError()
        return await self.authorized_token(context, record)

    async def authorized_token(
        self, context: TenantContext, record: ConnectionRecord
    ) -> OAuthAccessToken:
        """Return a live access token, refreshing first when it is near expiry."""
        context.require_tenant(record.tenant_id)
        if record.user_id != context.user_id:
            raise AuthorizationError()
        if not record.is_usable():
            # Revoked, disconnected or errored connections are never silently revived.
            raise OAuthRefreshError()

        now = datetime.now(UTC)
        expires_at = record.access_token_expires_at
        if expires_at is not None and expires_at - REFRESH_SKEW > now:
            access = await self._read_secret(context, record, "access")
            if access is not None:
                return OAuthAccessToken(
                    access_token=access,
                    tenant_id=record.tenant_id,
                    connection_id=record.connection_id,
                    org_id=record.org_id,
                    expires_at=expires_at,
                )

        refreshed = await self._refresh(context, record)
        access = await self._read_secret(context, refreshed, "access")
        if access is None or refreshed.access_token_expires_at is None:
            raise OAuthRefreshError()
        return OAuthAccessToken(
            access_token=access,
            tenant_id=refreshed.tenant_id,
            connection_id=refreshed.connection_id,
            org_id=refreshed.org_id,
            expires_at=refreshed.access_token_expires_at,
        )

    async def _refresh(self, context: TenantContext, record: ConnectionRecord) -> ConnectionRecord:
        refresh = await self._read_secret(context, record, "refresh")
        if refresh is None:
            await self._mark_expired(context, record)
            raise OAuthRefreshError()
        try:
            credentials = await self._auth.refresh(
                refresh_token=refresh, login_base_url=self._login_base_url
            )
        except OAuthRefreshError:
            # An invalid_grant means the user or an admin ended the grant at
            # Salesforce. Reflect that locally instead of retrying forever.
            await self._mark_expired(context, record)
            raise
        now = datetime.now(UTC)
        updated = record.model_copy(
            update={
                "status": ConnectionStatus.ACTIVE,
                "updated_at": now,
                "last_refresh_at": now,
                "access_token_expires_at": credentials.expires_at,
                "last_error": None,
            }
        )
        await self._seal(context, updated, credentials)
        await self._store.put(context, updated)
        return updated

    async def _mark_expired(
        self, context: TenantContext, record: ConnectionRecord
    ) -> ConnectionRecord:
        expired = record.model_copy(
            update={
                "status": ConnectionStatus.EXPIRED,
                "updated_at": datetime.now(UTC),
                "access_token_expires_at": None,
            }
        )
        await self._store.put(context, expired)
        return expired

    # --- sealed material ---------------------------------------------------

    async def _seal(
        self, context: TenantContext, record: ConnectionRecord, credentials: StoredCredentials
    ) -> None:
        await self._vault.seal(
            context,
            record.connection_id,
            _access_reference(record.secret_reference),
            credentials.access_token,
        )
        if credentials.refresh_token is not None:
            await self._vault.seal(
                context, record.connection_id, record.secret_reference, credentials.refresh_token
            )

    async def _read_secret(
        self, context: TenantContext, record: ConnectionRecord, kind: str
    ) -> SecretStr | None:
        reference = (
            record.secret_reference
            if kind == "refresh"
            else _access_reference(record.secret_reference)
        )
        try:
            return await self._vault.read(context, record.connection_id, reference)
        except ConnectionNotFoundError:
            return None


def _access_reference(refresh_reference: UUID) -> UUID:
    """A distinct, deterministic reference for the access token.

    Derived rather than stored so the record carries one reference, while the
    two secrets remain separately sealed and separately destroyable.
    """
    return UUID(int=refresh_reference.int ^ 0x5F5F5F5F_5F5F5F5F_5F5F5F5F_5F5F5F5F)
