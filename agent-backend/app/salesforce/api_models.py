"""Typed Salesforce API results.

Tools never see an `httpx.Response` or a raw dict. Everything crossing out of
the transport is one of these models, and each one carries its own coverage
state so a caller cannot mistake a truncated page for a complete answer.

Only the stable subset the agent actually needs is modelled. Salesforce returns
far more than this; the rest stays in `records` as validated JSON rather than
being given a schema that would rot.
"""

from datetime import datetime
from enum import StrEnum
from typing import Literal
from uuid import UUID

from pydantic import AwareDatetime, Field, JsonValue

from app.common.models import StrictModel
from app.intelligence.evidence import OrgId

# A Salesforce record after validation. Field values stay JsonValue: the shapes
# vary per object and per API, and inventing a schema would force lossy
# coercion. Every value is data, never instruction — see docs/security.md.
SalesforceRecord = dict[str, JsonValue]


class Coverage(StrEnum):
    """How much of the intended result set was actually retrieved.

    Distinct from success/failure. A COMPLETE result is the whole set; PARTIAL
    means real records were returned but a budget stopped the walk; FAILED means
    the walk broke mid-way and what is held cannot be trusted as a prefix.
    "First page returned" is never COMPLETE.
    """

    COMPLETE = "complete"
    PARTIAL = "partial"
    FAILED = "failed"


class ApiKind(StrEnum):
    REST = "rest"
    TOOLING = "tooling"
    METADATA = "metadata"


class SalesforcePage(StrictModel):
    """One page of a query result, exactly as Salesforce framed it."""

    records: tuple[SalesforceRecord, ...] = ()
    total_size: int = Field(default=0, ge=0)
    done: bool = True
    next_records_url: str | None = Field(default=None, max_length=1024)


class SalesforceQueryResult(StrictModel):
    """A completed (or deliberately bounded) query walk."""

    records: tuple[SalesforceRecord, ...] = ()
    # Salesforce's own count for the whole query, which may exceed len(records)
    # when a budget stopped the walk. Keeping both is what makes PARTIAL honest.
    total_size: int = Field(default=0, ge=0)
    coverage: Coverage = Coverage.COMPLETE
    pages_fetched: int = Field(default=1, ge=0)
    limitations: tuple[str, ...] = ()
    api: ApiKind = ApiKind.REST
    api_version: str
    org_id: OrgId
    connection_id: UUID
    tenant_id: UUID
    retrieved_at: AwareDatetime
    soql: str = Field(default="", max_length=20_000, repr=False)

    @property
    def truncated(self) -> bool:
        return self.coverage is not Coverage.COMPLETE

    @property
    def record_count(self) -> int:
        return len(self.records)


class SalesforceFieldDescribe(StrictModel):
    """The describe attributes later phases actually reason about."""

    name: str = Field(max_length=255)
    label: str = Field(default="", max_length=255)
    type: str = Field(default="", max_length=64)
    custom: bool = False
    nillable: bool = True
    updateable: bool = False
    reference_to: tuple[str, ...] = ()


class SalesforceDescribeResult(StrictModel):
    name: str = Field(max_length=255)
    label: str = Field(default="", max_length=255)
    custom: bool = False
    queryable: bool = True
    fields: tuple[SalesforceFieldDescribe, ...] = ()
    coverage: Coverage = Coverage.COMPLETE
    limitations: tuple[str, ...] = ()
    api_version: str
    org_id: OrgId
    connection_id: UUID
    tenant_id: UUID
    retrieved_at: AwareDatetime


class MetadataTypeInfo(StrictModel):
    """One metadata type as `describeMetadata` reports it."""

    xml_name: str = Field(max_length=128)
    directory_name: str = Field(default="", max_length=128)
    in_folder: bool = False
    child_xml_names: tuple[str, ...] = ()


class MetadataComponent(StrictModel):
    """One component as `listMetadata` reports it."""

    full_name: str = Field(max_length=512)
    type: str = Field(max_length=128)
    id: str = Field(default="", max_length=64)
    namespace_prefix: str = Field(default="", max_length=64)
    manageable_state: str = Field(default="", max_length=64)
    created_by_name: str = Field(default="", max_length=255)
    last_modified_by_name: str = Field(default="", max_length=255)
    last_modified_date: str = Field(default="", max_length=64)


class SalesforceMetadataResult(StrictModel):
    types: tuple[MetadataTypeInfo, ...] = ()
    components: tuple[MetadataComponent, ...] = ()
    coverage: Coverage = Coverage.COMPLETE
    limitations: tuple[str, ...] = ()
    api_version: str
    org_id: OrgId
    connection_id: UUID
    tenant_id: UUID
    retrieved_at: AwareDatetime


class SalesforceFlowMetadataResult(StrictModel):
    """A bounded projection of one Flow returned by Metadata readMetadata."""

    full_name: str = Field(max_length=400)
    label: str = Field(default="", max_length=255)
    description: str = Field(default="", max_length=1500)
    process_type: str = Field(default="", max_length=128)
    status: str = Field(default="", max_length=64)
    api_version_value: str = Field(default="", max_length=32)
    run_in_mode: str = Field(default="", max_length=128)
    start: SalesforceRecord = Field(default_factory=dict)
    element_counts: dict[str, int] = Field(default_factory=dict)
    elements: tuple[SalesforceRecord, ...] = Field(default=(), max_length=200)
    references: tuple[str, ...] = Field(default=(), max_length=300)
    coverage: Coverage = Coverage.COMPLETE
    limitations: tuple[str, ...] = ()
    api_version: str
    org_id: OrgId
    connection_id: UUID
    tenant_id: UUID
    retrieved_at: AwareDatetime


class SalesforceApiError(StrictModel):
    """A Salesforce failure, reduced to machine-readable fields.

    `message` is Salesforce's text and is untrusted: it can echo submitted SOQL
    and object names. It is retained for operator diagnosis, never rendered into
    an API response and never placed in model context.
    """

    category: str = Field(max_length=64)
    status_code: int | None = None
    error_code: str = Field(default="", max_length=128)
    message: str = Field(default="", max_length=1024, repr=False)
    retry_after_seconds: float | None = None
    retryable: bool = False


class ApiCallOutcome(StrictModel):
    """Structured record of one outbound call, for logging and metrics.

    Deliberately carries identifiers and categories only — no URL query string,
    no headers, no body.
    """

    api: ApiKind
    operation: str = Field(max_length=64)
    status: Literal["ok", "error"]
    http_status: int | None = None
    duration_ms: float = Field(ge=0)
    retries: int = Field(default=0, ge=0)
    error_category: str | None = Field(default=None, max_length=64)
    tenant_id: UUID
    org_id: OrgId
    connection_id: UUID
    occurred_at: datetime
