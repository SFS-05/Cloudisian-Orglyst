"""Durable connection records and their lifecycle.

`SalesforceConnection` in models.py stays the narrow value object the transport
layer consumes. This module adds the stored record around it: identity,
lifecycle state, timestamps, and a reference to the sealed token material —
never the tokens themselves.
"""

from datetime import datetime
from enum import StrEnum
from urllib.parse import urlsplit
from uuid import UUID, uuid4

from pydantic import AwareDatetime, Field, SecretStr, field_validator, model_validator

from app.common.models import StrictModel
from app.intelligence.evidence import OrgId
from app.salesforce.models import SalesforceConnection


class ConnectionStatus(StrEnum):
    """Explicit lifecycle. Absence of a value never stands in for a state."""

    PENDING = "pending"
    ACTIVE = "active"
    EXPIRED = "expired"
    REVOKED = "revoked"
    ERROR = "error"
    DISCONNECTED = "disconnected"


# States from which a connection can still be used or repaired. REVOKED and
# DISCONNECTED are terminal: re-authorization creates a new record rather than
# resurrecting one the user or the org deliberately ended.
USABLE_STATES = frozenset({ConnectionStatus.ACTIVE, ConnectionStatus.EXPIRED})
TERMINAL_STATES = frozenset({ConnectionStatus.REVOKED, ConnectionStatus.DISCONNECTED})


class SalesforceIdentity(StrictModel):
    """Identity as Salesforce reported it, never as the client claimed it."""

    org_id: OrgId
    user_id: str = Field(pattern=r"^005[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$")
    username: str = Field(min_length=1, max_length=255)
    display_name: str = Field(default="", max_length=255)
    instance_url: str

    @field_validator("instance_url")
    @classmethod
    def validate_instance(cls, value: str) -> str:
        return _require_my_domain(value)


class ConnectionRecord(StrictModel):
    """One authorized Salesforce connection owned by one tenant."""

    connection_id: UUID = Field(default_factory=uuid4)
    tenant_id: UUID
    # The application user who authorized it. Ownership is checked against this
    # as well as the tenant, so one tenant member cannot drive another's grant.
    user_id: UUID
    org_id: OrgId
    salesforce_user_id: str
    username: str
    instance_url: str
    scopes: tuple[str, ...] = ()
    status: ConnectionStatus = ConnectionStatus.PENDING
    secret_reference: UUID = Field(default_factory=uuid4)
    created_at: AwareDatetime
    updated_at: AwareDatetime
    last_refresh_at: AwareDatetime | None = None
    revoked_at: AwareDatetime | None = None
    access_token_expires_at: AwareDatetime | None = None
    last_error: str | None = Field(default=None, max_length=256)
    # The login app (settings.salesforce_apps) that issued this grant; its
    # refresh must use the same app. Older records are the default app's.
    oauth_app: str = Field(default="default", pattern=r"^[a-z][a-z0-9-]{1,31}$")

    @field_validator("instance_url")
    @classmethod
    def validate_instance(cls, value: str) -> str:
        return _require_my_domain(value)

    @model_validator(mode="after")
    def check_terminal_states_record_when(self) -> "ConnectionRecord":
        if self.status in TERMINAL_STATES and self.revoked_at is None:
            raise ValueError("A revoked or disconnected connection must record when it ended")
        return self

    def is_usable(self) -> bool:
        return self.status in USABLE_STATES

    def to_transport(self) -> SalesforceConnection:
        """Narrow to the value object the REST/Tooling transport accepts."""
        return SalesforceConnection(
            connection_id=self.connection_id,
            tenant_id=self.tenant_id,
            org_id=self.org_id,
            instance_url=self.instance_url,
            secret_reference=self.secret_reference,
        )


class StoredCredentials(StrictModel):
    """Token material in memory. Never persisted or serialized in this shape."""

    access_token: SecretStr
    refresh_token: SecretStr | None = None
    issued_at: AwareDatetime
    expires_at: AwareDatetime | None = None


class ConnectionView(StrictModel):
    """The only connection shape an API response may contain.

    No token, no secret reference, no refresh material. Deriving this from a
    record by explicit construction — rather than excluding fields from a dump —
    means a field added to the record later cannot leak by default.
    """

    connection_id: UUID
    org_id: str
    salesforce_user_id: str
    username: str
    instance_url: str
    scopes: tuple[str, ...]
    status: ConnectionStatus
    created_at: datetime
    updated_at: datetime
    last_refresh_at: datetime | None
    revoked_at: datetime | None
    # Why the connection stopped working, in fixed wording (never a token).
    last_error: str | None = None

    @classmethod
    def of(cls, record: ConnectionRecord) -> "ConnectionView":
        return cls(
            connection_id=record.connection_id,
            org_id=record.org_id,
            salesforce_user_id=record.salesforce_user_id,
            username=record.username,
            instance_url=record.instance_url,
            scopes=record.scopes,
            status=record.status,
            created_at=record.created_at,
            updated_at=record.updated_at,
            last_refresh_at=record.last_refresh_at,
            revoked_at=record.revoked_at,
            last_error=record.last_error,
        )


def _require_my_domain(value: str) -> str:
    url = urlsplit(value)
    host = url.hostname or ""
    if (
        url.scheme != "https"
        or url.username
        or url.password
        or url.query
        or url.fragment
        or url.path not in {"", "/"}
        or url.port not in {None, 443}
        or not host.endswith((".my.salesforce.com", ".my.salesforce.mil"))
        or any(char not in "abcdefghijklmnopqrstuvwxyz0123456789.-" for char in host)
    ):
        raise ValueError("Use a verified Salesforce My Domain HTTPS origin")
    return value.rstrip("/")
