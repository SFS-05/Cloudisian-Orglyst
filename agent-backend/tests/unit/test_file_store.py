"""The development file store keeps authorizations across a restart without
ever writing token plaintext."""

import secrets
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from pydantic import SecretStr, ValidationError

from app.config.settings import Settings
from app.persistence.connections import (
    ConnectionNotFoundError,
    EncryptedSecretVault,
    FileConnectionStore,
)
from app.salesforce.connection_models import ConnectionRecord, ConnectionStatus
from app.security.crypto import SecretCipher, generate_key

ACCESS = "00D000000000001!access-token-must-never-reach-disk"


def record(context) -> ConnectionRecord:
    now = datetime.now(UTC)
    return ConnectionRecord(
        tenant_id=context.tenant_id,
        user_id=context.user_id,
        org_id="00D000000000001",
        salesforce_user_id="005000000000001",
        username="admin@example.com",
        instance_url="https://example.my.salesforce.com",
        scopes=("mcp_api", "refresh_token"),
        status=ConnectionStatus.ACTIVE,
        created_at=now,
        updated_at=now,
        access_token_expires_at=now + timedelta(hours=1),
    )


async def test_a_restart_keeps_the_connection_and_its_sealed_token(tmp_path, context):
    path = tmp_path / "connections.json"
    cipher = SecretCipher(SecretStr(generate_key()))
    first = FileConnectionStore(path)
    stored = record(context)
    await first.put(context, stored)
    await EncryptedSecretVault(cipher, first).seal(
        context, stored.connection_id, stored.secret_reference, SecretStr(ACCESS)
    )

    # A new process: same file, same key.
    second = FileConnectionStore(path)
    assert await second.get(context, stored.connection_id) == stored
    vault = EncryptedSecretVault(cipher, second)
    opened = await vault.read(context, stored.connection_id, stored.secret_reference)
    assert opened.get_secret_value() == ACCESS


async def test_token_plaintext_never_reaches_disk(tmp_path, context):
    path = tmp_path / "connections.json"
    store = FileConnectionStore(path)
    stored = record(context)
    await store.put(context, stored)
    await EncryptedSecretVault(SecretCipher(SecretStr(generate_key())), store).seal(
        context, stored.connection_id, stored.secret_reference, SecretStr(ACCESS)
    )
    raw = path.read_bytes()
    assert ACCESS.encode() not in raw
    assert b"access-token" not in raw


async def test_a_different_key_cannot_open_persisted_tokens(tmp_path, context):
    path = tmp_path / "connections.json"
    store = FileConnectionStore(path)
    stored = record(context)
    await store.put(context, stored)
    await EncryptedSecretVault(SecretCipher(SecretStr(generate_key())), store).seal(
        context, stored.connection_id, stored.secret_reference, SecretStr(ACCESS)
    )
    reopened = EncryptedSecretVault(
        SecretCipher(SecretStr(generate_key())), FileConnectionStore(path)
    )
    with pytest.raises(Exception):  # noqa: B017 - any decrypt failure is acceptable, success is not
        await reopened.read(context, stored.connection_id, stored.secret_reference)


async def test_ownership_still_applies_after_reload(tmp_path, context):
    path = tmp_path / "connections.json"
    stored = record(context)
    await FileConnectionStore(path).put(context, stored)
    other = context.model_copy(update={"user_id": uuid4()})
    with pytest.raises(ConnectionNotFoundError):
        await FileConnectionStore(path).get(other, stored.connection_id)


async def test_destroyed_secrets_stay_destroyed_after_reload(tmp_path, context):
    path = tmp_path / "connections.json"
    store = FileConnectionStore(path)
    stored = record(context)
    await store.put(context, stored)
    await store.put_secret(stored.secret_reference, b"ciphertext")
    await store.delete_secret(stored.secret_reference)
    assert await FileConnectionStore(path).get_secret(stored.secret_reference) is None


def test_a_corrupt_file_starts_empty_instead_of_crashing(tmp_path):
    path = tmp_path / "connections.json"
    path.write_text("{not json", encoding="utf-8")
    store = FileConnectionStore(path)
    assert store._records == {}


def test_the_file_store_is_forbidden_in_production(tmp_path):
    with pytest.raises(ValidationError):
        Settings(
            _env_file=None,
            environment="production",
            auth_mode="disabled",
            connection_store_path=tmp_path / "connections.json",
            dev_bearer_token=SecretStr(secrets.token_urlsafe(32)),
        )
