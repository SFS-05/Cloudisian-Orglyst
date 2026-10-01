import re
from typing import Protocol
from uuid import UUID

from pydantic import JsonValue, SecretStr

from app.security.tenant import TenantContext


def sensitive_key(key: str) -> bool:
    normalized = re.sub(r"[^a-z0-9]", "", key.lower())
    return any(
        part in normalized
        for part in (
            "token",
            "secret",
            "password",
            "authorization",
            "cookie",
            "sessionid",
            "apikey",
            "credential",
            "privatekey",
            "email",
            "phone",
            "ssn",
        )
    )


CREDENTIAL_PARTS = (
    "token",
    "secret",
    "password",
    "authorization",
    "cookie",
    "sessionid",
    "apikey",
    "credential",
    "privatekey",
)


def credential_key(key: str) -> bool:
    """Credential-like names. Unlike sensitive_key, personal-data fields
    (email, phone) are legitimate record fields a user may ask to change."""
    normalized = re.sub(r"[^a-z0-9]", "", key.lower())
    return any(part in normalized for part in CREDENTIAL_PARTS)


def redact_text(value: str) -> str:
    value = re.sub(r"(?i)\bBearer\s+\S+", "Bearer [REDACTED]", value)
    value = re.sub(r"\b00D[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?![A-Za-z0-9._-]+", "[REDACTED]", value)
    value = re.sub(r"\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", "[REDACTED]", value)
    value = re.sub(r"\bsk-[A-Za-z0-9_-]+", "[REDACTED]", value)
    return re.sub(
        r"(?i)\b(access[_-]?token|refresh[_-]?token|client[_-]?secret|api[_-]?key|password|"
        r"session[_-]?id|authorization|cookie)\s*[:=]\s*[^\s,;]+",
        r"\1=[REDACTED]",
        value,
    )


def redact(value: JsonValue) -> JsonValue:
    if isinstance(value, dict):
        return {
            key: "[REDACTED]" if sensitive_key(key) else redact(item) for key, item in value.items()
        }
    if isinstance(value, list):
        return [redact(item) for item in value]
    return redact_text(value) if isinstance(value, str) else value


class SecretVault(Protocol):
    """Implementations must enforce tenant ownership and decrypt outside normal persistence."""

    async def read(
        self, context: TenantContext, connection_id: UUID, reference: UUID
    ) -> SecretStr: ...
