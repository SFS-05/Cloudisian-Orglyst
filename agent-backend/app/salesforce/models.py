from datetime import datetime
from urllib.parse import urlsplit
from uuid import UUID

from pydantic import AwareDatetime, Field, SecretStr, field_validator

from app.common.models import StrictModel
from app.intelligence.evidence import OrgId


class SalesforceConnection(StrictModel):
    connection_id: UUID
    tenant_id: UUID
    org_id: OrgId
    instance_url: str
    secret_reference: UUID

    @field_validator("instance_url")
    @classmethod
    def validate_instance(cls, value: str) -> str:
        url = urlsplit(value)
        host = url.hostname or ""
        # Extend explicitly for sovereign clouds only after deployment review.
        if (
            url.scheme != "https"
            or url.username
            or url.password
            or url.query
            or url.fragment
            or url.path not in {"", "/"}
            or url.port not in {None, 443}
            or not host.endswith(".my.salesforce.com")
            or any(char not in "abcdefghijklmnopqrstuvwxyz0123456789.-" for char in host)
        ):
            raise ValueError("Use a verified Salesforce My Domain HTTPS origin")
        return value.rstrip("/")


class OAuthAccessToken(StrictModel):
    access_token: SecretStr
    tenant_id: UUID
    connection_id: UUID
    org_id: OrgId
    expires_at: AwareDatetime


class SalesforceLimit(StrictModel):
    maximum: int = Field(ge=0)
    remaining: int = Field(ge=0)


class SalesforceLimits(StrictModel):
    values: dict[str, SalesforceLimit]
    retrieved_at: datetime
