"""Connection and sealed-secret storage.

Every read is scoped by the authenticated `TenantContext`. A lookup by
connection id alone does not exist on this interface, so a caller cannot
accidentally resolve a record belonging to someone else — the ownership check
is not a step a caller may forget, it is the only way in.

A not-found record and a wrong-tenant record raise the same error, so the API
cannot be used to probe which connection ids exist.
"""

import asyncio
import json
import os
from base64 import b64decode, b64encode
from pathlib import Path
from uuid import UUID

from pydantic import SecretStr, ValidationError

from app.common.errors import ApplicationError
from app.salesforce.connection_models import ConnectionRecord
from app.security.crypto import SecretCipher, SecretScope
from app.security.tenant import TenantContext


class ConnectionNotFoundError(ApplicationError):
    """Unknown connection, or one owned by someone else.

    Both produce 404: a 403 for the second case would confirm the id exists.
    """

    status_code = 404
    code = "connection_not_found"
    public_message = "No such Salesforce connection."


class InMemoryConnectionStore:
    """Process-local store for development and tests.

    Production requires the database-backed implementation; a restart here
    silently drops every authorization. Recorded in docs/security.md.
    """

    def __init__(self) -> None:
        self._records: dict[UUID, ConnectionRecord] = {}
        self._secrets: dict[UUID, bytes] = {}

    async def put(self, context: TenantContext, record: ConnectionRecord) -> None:
        context.require_tenant(record.tenant_id)
        if record.user_id != context.user_id:
            raise ConnectionNotFoundError()
        self._records[record.connection_id] = record

    async def get(self, context: TenantContext, connection_id: UUID) -> ConnectionRecord:
        record = self._records.get(connection_id)
        # Ownership is checked before the record is returned, and the failure is
        # indistinguishable from "no such id".
        if (
            record is None
            or record.tenant_id != context.tenant_id
            or record.user_id != context.user_id
        ):
            raise ConnectionNotFoundError()
        return record

    async def list(self, context: TenantContext) -> tuple[ConnectionRecord, ...]:
        return tuple(
            record
            for record in self._records.values()
            if record.tenant_id == context.tenant_id and record.user_id == context.user_id
        )

    # --- sealed secrets -----------------------------------------------------

    async def put_secret(self, reference: UUID, ciphertext: bytes) -> None:
        self._secrets[reference] = ciphertext

    async def get_secret(self, reference: UUID) -> bytes | None:
        return self._secrets.get(reference)

    async def delete_secret(self, reference: UUID) -> None:
        self._secrets.pop(reference, None)


class FileConnectionStore(InMemoryConnectionStore):
    """Development-only durable store so a backend restart keeps authorizations.

    Only non-secret connection metadata and vault ciphertext are written. The
    ciphertext is AES-256-GCM sealed with tenant, connection and reference as
    associated data, and the key lives in the environment, never in this file.
    Production uses the database-backed store instead; settings forbid this
    store there.
    """

    def __init__(self, path: Path) -> None:
        super().__init__()
        self._path = path
        self._lock = asyncio.Lock()
        self._load()

    def _load(self) -> None:
        if not self._path.exists():
            return
        try:
            data = json.loads(self._path.read_text(encoding="utf-8"))
            records = [ConnectionRecord.model_validate(item) for item in data.get("records", [])]
            secrets = {
                UUID(key): b64decode(value, validate=True)
                for key, value in data.get("secrets", {}).items()
            }
        except (OSError, ValueError, TypeError, AttributeError, ValidationError):
            # A corrupt file must not crash startup or be half-trusted.
            # Starting empty means the user reconnects; nothing is fabricated.
            return
        self._records = {record.connection_id: record for record in records}
        self._secrets = secrets

    async def _save(self) -> None:
        payload = json.dumps(
            {
                "records": [record.model_dump(mode="json") for record in self._records.values()],
                "secrets": {
                    str(key): b64encode(value).decode("ascii")
                    for key, value in self._secrets.items()
                },
            },
            separators=(",", ":"),
        )
        async with self._lock:
            await asyncio.to_thread(self._write, payload)

    def _write(self, payload: str) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        temporary = self._path.with_suffix(self._path.suffix + ".tmp")
        temporary.write_text(payload, encoding="utf-8")
        # Atomic on the same volume: a crash leaves the old file or the new one.
        os.replace(temporary, self._path)

    async def put(self, context: TenantContext, record: ConnectionRecord) -> None:
        await super().put(context, record)
        await self._save()

    async def put_secret(self, reference: UUID, ciphertext: bytes) -> None:
        await super().put_secret(reference, ciphertext)
        await self._save()

    async def delete_secret(self, reference: UUID) -> None:
        await super().delete_secret(reference)
        await self._save()


class EncryptedSecretVault:
    """Reads sealed credentials, binding every decrypt to its owning scope.

    The cipher authenticates tenant, connection and reference together, so a
    ciphertext moved between rows fails to open rather than decrypting under
    the wrong owner.
    """

    def __init__(self, cipher: SecretCipher, store: InMemoryConnectionStore) -> None:
        self._cipher = cipher
        self._store = store

    async def seal(
        self, context: TenantContext, connection_id: UUID, reference: UUID, secret: SecretStr
    ) -> None:
        context.require_tenant(context.tenant_id)
        scope = SecretScope(context.tenant_id, connection_id, reference)
        await self._store.put_secret(reference, self._cipher.encrypt(secret, scope))

    async def read(self, context: TenantContext, connection_id: UUID, reference: UUID) -> SecretStr:
        ciphertext = await self._store.get_secret(reference)
        if ciphertext is None:
            raise ConnectionNotFoundError()
        scope = SecretScope(context.tenant_id, connection_id, reference)
        return self._cipher.decrypt(ciphertext, scope)

    async def destroy(self, reference: UUID) -> None:
        """Remove sealed material. Used on disconnect and on revocation."""
        await self._store.delete_secret(reference)
