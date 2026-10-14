"""The org each extension session works in (AGENT_AUTH_MODE=extension).

When the Orglyst extension opens a session it says which Salesforce org and
user its browser is logged in to. That becomes the session's connection
record, so conversations, schemas and evidence are scoped exactly as for a
signed-in connection. There are no credentials here: every Salesforce request
for it is made by the extension (app/salesforce/browser_relay.py), with the
browser's own session, so Salesforce decides what that request may see.
"""

from datetime import UTC, datetime
from typing import Annotated
from uuid import UUID

from pydantic import Field, field_validator

from app.common.models import StrictModel
from app.intelligence.evidence import OrgId
from app.persistence.connections import ConnectionNotFoundError
from app.salesforce.connection_models import ConnectionRecord, ConnectionStatus, _require_my_domain
from app.security.tenant import TenantContext

#: Scope marker: this connection's requests run in the browser, not with a grant.
BROWSER_SCOPE = "browser"
MAX_CONNECTIONS = 1_000


class BrowserIdentity(StrictModel):
    """Which org and user the extension's browser is logged in to, as it reports them."""

    org_id: OrgId
    user_id: Annotated[str, Field(pattern=r"^005[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$")]
    username: Annotated[str, Field(min_length=1, max_length=255)]
    display_name: Annotated[str, Field(max_length=255)] = ""
    instance_url: str

    @field_validator("instance_url")
    @classmethod
    def validate_instance(cls, value: str) -> str:
        return _require_my_domain(value)


class BrowserConnections:
    """One connection record per extension session; in memory, like the sessions."""

    def __init__(self) -> None:
        self._records: dict[tuple[UUID, UUID], ConnectionRecord] = {}

    def register(self, context: TenantContext, identity: BrowserIdentity) -> ConnectionRecord:
        now = datetime.now(UTC)
        while len(self._records) >= MAX_CONNECTIONS:
            oldest = min(self._records, key=lambda key: self._records[key].updated_at)
            del self._records[oldest]
        record = ConnectionRecord(
            tenant_id=context.tenant_id,
            user_id=context.user_id,
            org_id=identity.org_id,
            salesforce_user_id=identity.user_id,
            username=identity.username,
            instance_url=identity.instance_url,
            scopes=(BROWSER_SCOPE,),
            status=ConnectionStatus.ACTIVE,
            created_at=now,
            updated_at=now,
        )
        self._records[(context.tenant_id, context.user_id)] = record
        return record

    async def list(self, context: TenantContext) -> tuple[ConnectionRecord, ...]:
        record = self._records.get((context.tenant_id, context.user_id))
        return (record,) if record is not None else ()

    async def get(self, context: TenantContext, connection_id: UUID) -> ConnectionRecord:
        record = self._records.get((context.tenant_id, context.user_id))
        if record is None or record.connection_id != connection_id:
            raise ConnectionNotFoundError()
        return record

    def refreshing(self, connection_id: UUID) -> bool:
        # Nothing to refresh: the browser's session is Salesforce's to manage.
        return False

    def forget(self, context: TenantContext) -> ConnectionRecord | None:
        return self._records.pop((context.tenant_id, context.user_id), None)
