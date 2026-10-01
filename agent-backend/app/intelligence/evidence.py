"""Canonical evidence contract.

Phase 1 reconciles two models that had drifted apart:

    addon/shared/evidence-model.js   9 `sourceType` values
    app/intelligence/evidence.py     4 `source_type` values

Auditing both showed they were never competing lists. They describe **different
axes** that each side had collapsed into a single field:

    extension `sourceType`  -> HOW the fact was established   (provenance method)
    backend   `source_type` -> WHICH system produced it       (source system)

`apiQuery` and `salesforce_tooling` are not alternatives; a Tooling SOQL result
is *both*. Merging the two lists into one enum would have destroyed that
distinction and forced every future source to pick a lossy bucket.

The canonical model therefore keeps both axes as separate fields. It is a strict
semantic superset: every extension record and every existing backend record maps
in without loss, and `app/intelligence/evidence_adapters.py` proves it.

Compatibility: every field the Phase 1 foundation already used keeps its name,
type and meaning. New fields carry defaults, so existing constructors — the
`evidence` fixture, `EvidenceManager`, `ContextBuilder` — are unaffected.
"""

from datetime import datetime
from enum import StrEnum
from typing import Annotated, Literal
from uuid import UUID, uuid4

from pydantic import AwareDatetime, Field, JsonValue, model_validator

from app.common.models import StrictModel

OrgId = Annotated[str, Field(pattern=r"^00D[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$")]


class EvidenceSystem(StrEnum):
    """WHICH system produced the evidence.

    Carries the four values the backend already used, so existing records and
    tests validate unchanged. StrEnum rather than Literal so a new source is one
    line here instead of a change rippling through every annotation.
    """

    SALESFORCE_MCP = "salesforce_mcp"
    SALESFORCE_REST = "salesforce_rest"
    SALESFORCE_TOOLING = "salesforce_tooling"
    SALESFORCE_METADATA = "salesforce_metadata"
    ANALYSIS = "analysis"
    # Added to receive extension records that no backend value could express.
    LOCAL_HISTORY = "local_history"
    USER_REPORTED = "user_reported"


class EvidenceMethod(StrEnum):
    """HOW the fact was established — the extension's nine provenance classes.

    Ported verbatim from EVIDENCE_SOURCE_TYPES in addon/shared/evidence-model.js.
    Values are the extension's camelCase spellings so a record crossing the
    boundary needs no string translation.
    """

    NATIVE_DEPENDENCY = "nativeDependency"
    STATIC_REFERENCE = "staticReference"
    API_QUERY = "apiQuery"
    API_READ = "apiRead"
    LOCAL_ANALYSIS = "localAnalysis"
    RUNTIME_OBSERVATION = "runtimeObservation"
    LOCAL_HISTORY = "localHistory"
    USER_REPORTED = "userReported"
    AGGREGATE = "aggregate"


class Grounding(StrEnum):
    """How a claim relates to its evidence.

    Separate from `Completeness` on purpose: grounding is about whether the
    claim follows from what was retrieved, completeness is about how much was
    retrievable. A CONFIRMED claim over PARTIAL coverage is a real, common state
    and a single enum could not express it.
    """

    CONFIRMED = "confirmed"
    INFERRED = "inferred"
    UNKNOWN = "unknown"


class Completeness(StrEnum):
    """How much of the intended source was actually covered."""

    COMPLETE = "complete"
    PARTIAL = "partial"
    UNAVAILABLE = "unavailable"
    UNKNOWN = "unknown"


class Evidence(StrictModel):
    """One retrieved fact, bound to the tenant/org/connection that produced it.

    Tenancy fields are mandatory and are re-checked by `EvidenceManager` on every
    tool result, so a record cannot cross a tenant boundary even if a tool is
    wrong.
    """

    evidence_id: UUID = Field(default_factory=uuid4)

    # --- Provenance: the two axes -----------------------------------------
    source_type: EvidenceSystem
    method: EvidenceMethod | None = None
    source_identifier: str = Field(min_length=1, max_length=256)
    api: str | None = Field(default=None, max_length=512)
    reference: str | None = Field(default=None, max_length=256)
    component_key: str | None = Field(default=None, max_length=256)

    # --- Tenancy ----------------------------------------------------------
    tenant_id: UUID
    org_id: OrgId
    connection_id: UUID

    # --- Timing -----------------------------------------------------------
    retrieved_at: AwareDatetime

    # --- Payload ----------------------------------------------------------
    content: str = Field(default="", max_length=8192, repr=False)
    structured_data: dict[str, JsonValue] = Field(default_factory=dict, repr=False)

    # --- Interpretation ---------------------------------------------------
    claim: str | None = Field(default=None, max_length=1024)
    confidence: Literal["high", "medium", "low"]
    grounding: Grounding = Grounding.CONFIRMED
    completeness: Completeness = Completeness.UNKNOWN
    provenance: str = Field(min_length=1, max_length=512)
    limitations: tuple[str, ...] = ()

    # --- Relationships ----------------------------------------------------
    derived_from: tuple[UUID, ...] = Field(default=(), max_length=50)

    @model_validator(mode="after")
    def check_absence_is_not_proof(self) -> "Evidence":
        """Refuse records that turn missing data into certainty.

        A source that could not be retrieved, or a claim that could not be
        established, must never also assert CONFIRMED. This is the rule from
        the extension's intelligence core enforced at the schema boundary
        rather than left to each tool's discipline.
        """
        if self.completeness is Completeness.UNAVAILABLE:
            if self.grounding is Grounding.CONFIRMED:
                raise ValueError("Unavailable evidence cannot ground a confirmed claim")
            if not self.limitations:
                raise ValueError("Unavailable evidence must state why it is unavailable")
        if self.grounding is Grounding.UNKNOWN and self.confidence == "high":
            raise ValueError("Ungrounded evidence cannot carry high confidence")
        if self.evidence_id in self.derived_from:
            raise ValueError("Evidence cannot derive from itself")
        return self


class EvidenceSet(StrictModel):
    """Evidence bundled behind one analytical conclusion.

    Mirrors `createEvidenceSet` in addon/shared/evidence-model.js, which the
    backend had no equivalent for. The conclusion never encodes certainty on its
    own — grounding, completeness and limitations live on the items.
    """

    conclusion: str = Field(min_length=1, max_length=1024)
    items: tuple[Evidence, ...] = Field(default=(), max_length=100)
    generated_at: AwareDatetime
    grounding: Grounding = Grounding.UNKNOWN
    completeness: Completeness = Completeness.UNKNOWN

    @model_validator(mode="after")
    def check_conclusion_is_supported(self) -> "EvidenceSet":
        """A confirmed conclusion needs at least one item to rest on."""
        if self.grounding is Grounding.CONFIRMED and not self.items:
            raise ValueError("A confirmed conclusion requires supporting evidence")
        return self

    @property
    def limitations(self) -> tuple[str, ...]:
        """Every limitation carried by the items, de-duplicated, order kept."""
        seen: dict[str, None] = {}
        for item in self.items:
            for limitation in item.limitations:
                seen.setdefault(limitation, None)
        return tuple(seen)


def is_future_timestamp(value: datetime, now: datetime) -> bool:
    return (value - now).total_seconds() > 60
