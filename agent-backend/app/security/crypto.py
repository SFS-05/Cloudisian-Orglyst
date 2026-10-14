"""Authenticated encryption for secrets held at rest.

AES-256-GCM, with the owning tenant, connection and secret reference bound in
as additional authenticated data. That binding is the point: a ciphertext row
lifted from one tenant and replayed under another fails authentication rather
than decrypting, so a row-level mix-up cannot silently become cross-tenant
disclosure. Integrity is checked before any plaintext is produced.

The key never appears in a model, a log line, a response, or an exception.
"""

from base64 import urlsafe_b64decode, urlsafe_b64encode
from dataclasses import dataclass
from uuid import UUID

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from pydantic import SecretStr

from app.common.errors import ApplicationError

NONCE_BYTES = 12
KEY_BYTES = 32


class SecretDecryptionError(ApplicationError):
    """Raised when ciphertext fails authentication.

    Deliberately carries no detail: distinguishing "wrong key" from "wrong
    tenant" from "tampered ciphertext" would be an oracle.
    """

    status_code = 500
    code = "secret_unavailable"
    public_message = "A stored credential could not be read."


def _pad(value: str) -> str:
    return value + "=" * (-len(value) % 4)


def decode_key(value: SecretStr) -> bytes:
    material = urlsafe_b64decode(_pad(value.get_secret_value()))
    if len(material) != KEY_BYTES:
        raise ValueError("Token encryption key must decode to exactly 32 bytes")
    return material


def generate_key() -> str:
    """A fresh base64url key, for operators bootstrapping a deployment."""
    import os

    return urlsafe_b64encode(os.urandom(KEY_BYTES)).decode().rstrip("=")


@dataclass(frozen=True)
class SecretScope:
    """Everything a ciphertext is cryptographically bound to."""

    tenant_id: UUID
    connection_id: UUID
    reference: UUID

    def aad(self) -> bytes:
        return f"{self.tenant_id}:{self.connection_id}:{self.reference}".encode()


class SecretCipher:
    """Envelope encryption over a single data-encryption key.

    A key-management service would supply per-tenant data keys in production;
    the interface here is deliberately narrow enough to swap without touching
    callers. See docs/security.md.
    """

    def __init__(self, key: SecretStr) -> None:
        self._aead = AESGCM(decode_key(key))

    def encrypt(self, plaintext: SecretStr, scope: SecretScope) -> bytes:
        import os

        nonce = os.urandom(NONCE_BYTES)
        sealed = self._aead.encrypt(nonce, plaintext.get_secret_value().encode(), scope.aad())
        return nonce + sealed

    def decrypt(self, ciphertext: bytes, scope: SecretScope) -> SecretStr:
        if len(ciphertext) <= NONCE_BYTES:
            raise SecretDecryptionError()
        nonce, sealed = ciphertext[:NONCE_BYTES], ciphertext[NONCE_BYTES:]
        try:
            opened = self._aead.decrypt(nonce, sealed, scope.aad())
        except InvalidTag:
            raise SecretDecryptionError() from None
        return SecretStr(opened.decode())
