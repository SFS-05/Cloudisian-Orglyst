from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID, uuid4

from pydantic import AwareDatetime, Field, JsonValue

from app.common.models import StrictModel

OrgId = Annotated[str, Field(pattern=r"^00D[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$")]


class Evidence(StrictModel):
    evidence_id: UUID = Field(default_factory=uuid4)
    source_type: Literal["salesforce_rest", "salesforce_tooling", "salesforce_metadata", "analysis"]
    source_identifier: str = Field(min_length=1, max_length=256)
    tenant_id: UUID
    org_id: OrgId
    connection_id: UUID
    retrieved_at: AwareDatetime
    content: str = Field(default="", max_length=8192, repr=False)
    structured_data: dict[str, JsonValue] = Field(default_factory=dict, repr=False)
    confidence: Literal["high", "medium", "low"]
    provenance: str = Field(min_length=1, max_length=512)
    limitations: tuple[str, ...] = ()


def is_future_timestamp(value: datetime, now: datetime) -> bool:
    return (value - now).total_seconds() > 60
