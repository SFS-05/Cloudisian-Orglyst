"""Connection lifecycle and authorized resolution.

This is the only supported way for later phases to obtain a usable Salesforce
connection. Tools never hold, refresh or even see token material: they ask this
service for an access token bound to a connection they are allowed to use, and
it resolves ownership, freshness and refresh on their behalf.

It also implements `SalesforceAuthProvider`, so the existing read-only REST
transport in rest.py works against it unchanged.
"""

import asyncio
from collections.abc import Mapping
from datetime import UTC, datetime, timedelta
from uuid import UUID

from pydantic import SecretStr

from app.common.errors import AuthorizationError, TenantIsolationError
from app.config.settings import DEFAULT_APP, SalesforceOrgApp
from app.persistence.connections import (
    ConnectionNotFoundError,
    EncryptedSecretVault,
    InMemoryConnectionStore,
)
from app.salesforce.connection_models import (
    TERMINAL_STATES,
    ConnectionRecord,
    ConnectionStatus,
    SalesforceIdentity,
    StoredCredentials,
)
from app.salesforce.models import OAuthAccessToken, SalesforceConnection
from app.salesforce.oauth import (
    OAuthConfigurationError,
    OAuthRefreshError,
    SalesforceAuthService,
)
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
        apps: Mapping[str, SalesforceOrgApp] | None = None,
    ) -> None:
        self._store = store
        self._vault = vault
        self._auth = auth
        self._login_base_url = login_base_url
        # Login apps by key: a grant is renewed and revoked through the app
        # that issued it (ConnectionRecord.oauth_app).
        self._apps = dict(apps or {})
        # Connections with a token refresh in flight, for status reporting.
        self._refreshing: set[UUID] = set()
        # The refresh in flight per connection; concurrent callers share it.
        self._inflight: dict[UUID, asyncio.Future[ConnectionRecord]] = {}

    def refreshing(self, connection_id: UUID) -> bool:
        return connection_id in self._refreshing

    def _app(self, record: ConnectionRecord) -> SalesforceOrgApp | None:
        """The login app that issued this grant (None: the configured default)."""
        app = self._apps.get(record.oauth_app)
        if app is None and record.oauth_app != DEFAULT_APP:
            # That org's app was removed from the settings: it cannot be renewed.
            raise OAuthConfigurationError()
        return app

    def _login_url(self, record: ConnectionRecord) -> str:
        app = self._apps.get(record.oauth_app)
        return app.login_base_url if app is not None else self._login_base_url

    # --- creation ----------------------------------------------------------

    async def establish(
        self,
        context: TenantContext,
        *,
        identity: SalesforceIdentity,
        credentials: StoredCredentials,
        scopes: tuple[str, ...],
        oauth_app: str = DEFAULT_APP,
    ) -> ConnectionRecord:
        """Persist one authorization per application user and Salesforce identity.

        Browser retries and repeated Connect clicks are idempotent. Reauthorizing
        the same Salesforce user updates the existing sealed grant instead of
        creating multiple active records that make agent routing ambiguous.
        """
        now = datetime.now(UTC)
        matches = [
            existing
            for existing in await self._store.list(context)
            if existing.org_id == identity.org_id
            and existing.salesforce_user_id == identity.user_id
            and existing.instance_url == identity.instance_url
        ]
        if matches:
            record = max(matches, key=lambda item: item.updated_at).model_copy(
                update={
                    "username": identity.username,
                    "scopes": scopes,
                    "status": ConnectionStatus.ACTIVE,
                    "updated_at": now,
                    "last_refresh_at": now,
                    "revoked_at": None,
                    "access_token_expires_at": credentials.expires_at,
                    "last_error": None,
                    "oauth_app": oauth_app,
                }
            )
        else:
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
                oauth_app=oauth_app,
            )
        await self._seal(context, record, credentials)
        await self._store.put(context, record)
        # One Salesforce identity per application user: logging in with another
        # account replaces the previous connection instead of leaving two that
        # make every question ambiguous.
        others = [
            existing
            for existing in await self._store.list(context)
            if existing.connection_id != record.connection_id
            and existing not in matches
            and existing.status not in TERMINAL_STATES
        ]
        for other in others:
            refresh = await self._read_secret(context, other, "refresh")
            if refresh is not None:
                await self._auth.revoke(token=refresh, login_base_url=self._login_url(other))
            await self._vault.destroy(other.secret_reference)
            await self._vault.destroy(_access_reference(other.secret_reference))
            await self._store.put(
                context,
                other.model_copy(
                    update={
                        "status": ConnectionStatus.DISCONNECTED,
                        "updated_at": now,
                        "revoked_at": now,
                        "access_token_expires_at": None,
                        "last_error": "Replaced by a newer Salesforce login.",
                    }
                ),
            )
        for duplicate in matches:
            if duplicate.connection_id == record.connection_id:
                continue
            await self._vault.destroy(duplicate.secret_reference)
            await self._vault.destroy(_access_reference(duplicate.secret_reference))
            await self._store.put(
                context,
                duplicate.model_copy(
                    update={
                        "status": ConnectionStatus.DISCONNECTED,
                        "updated_at": now,
                        "revoked_at": now,
                        "access_token_expires_at": None,
                        "last_error": "Superseded by reauthorization.",
                    }
                ),
            )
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
            await self._auth.revoke(token=refresh, login_base_url=self._login_url(record))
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

    async def refreshed_token(
        self, context: TenantContext, connection: SalesforceConnection
    ) -> OAuthAccessToken:
        """Used by the transport when Salesforce rejects a token before its expiry."""
        context.require_tenant(connection.tenant_id)
        record = await self._store.get(context, connection.connection_id)
        if record.org_id != connection.org_id:
            raise TenantIsolationError()
        return await self.force_refresh(context, record)

    async def force_refresh(
        self, context: TenantContext, record: ConnectionRecord
    ) -> OAuthAccessToken:
        """Refresh now, regardless of the local expiry clock.

        Used when Salesforce rejects an access token early (session policy,
        admin action). Ownership is re-checked exactly as for a normal read.
        """
        context.require_tenant(record.tenant_id)
        if record.user_id != context.user_id:
            raise AuthorizationError()
        current = await self._store.get(context, record.connection_id)
        if not current.is_usable():
            raise OAuthRefreshError()
        refreshed = await self._refresh(context, current)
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
        """Single-flight refresh per connection.

        Several MCP sessions can see the same expired token at once. Each running
        its own refresh with the same refresh token makes Salesforce reject all
        but one (invalid_grant), and a rejection used to mark the whole grant
        expired even though a sibling refresh had just succeeded. Concurrent
        callers now share one refresh and its result (or its error).
        """
        key = record.connection_id
        task = self._inflight.get(key)
        if task is None:
            task = asyncio.ensure_future(self._refresh_once(context, record))
            self._inflight[key] = task
            task.add_done_callback(lambda _: self._inflight.pop(key, None))
        # Shielded: one caller giving up must not cancel the refresh others await.
        return await asyncio.shield(task)

    async def _refresh_once(
        self, context: TenantContext, record: ConnectionRecord
    ) -> ConnectionRecord:
        self._refreshing.add(record.connection_id)
        try:
            current = await self._store.get(context, record.connection_id)
            if not current.is_usable():
                raise OAuthRefreshError()
            return await self._refresh_now(context, current)
        finally:
            self._refreshing.discard(record.connection_id)

    async def _refresh_now(
        self, context: TenantContext, record: ConnectionRecord
    ) -> ConnectionRecord:
        refresh = await self._read_secret(context, record, "refresh")
        if refresh is None:
            await self._mark_expired(context, record)
            raise OAuthRefreshError()
        try:
            credentials = await self._auth.refresh(
                refresh_token=refresh,
                login_base_url=self._login_url(record),
                app=self._app(record),
            )
        except OAuthRefreshError as refused:
            # Salesforce refused the refresh (invalid_grant: the grant was ended,
            # expired by policy, or its refresh token rotated away). Reflect that
            # locally, with the reason. A network failure is OAuthUnavailableError
            # and is deliberately not caught here: it must not end the grant.
            await self._mark_expired(context, record, refused.reason)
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
        self, context: TenantContext, record: ConnectionRecord, reason: str | None = None
    ) -> ConnectionRecord:
        expired = record.model_copy(
            update={
                "status": ConnectionStatus.EXPIRED,
                "updated_at": datetime.now(UTC),
                "access_token_expires_at": None,
                "last_error": (
                    "Salesforce refused to renew this authorization"
                    + (f" ({reason})" if reason else "")
                    + ". Reconnect Salesforce."
                ),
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
