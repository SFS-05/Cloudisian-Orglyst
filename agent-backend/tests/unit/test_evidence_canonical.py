"""Canonical evidence contract: no semantics lost in either direction.

The decisive test is `test_mapping_covers_every_extension_source_type`, which
parses the real addon/shared/evidence-model.js. If someone adds a tenth source
type to the extension, this suite fails until the adapter is taught about it —
the drift Phase 0 found cannot silently reappear.
"""

import re
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

import pytest
from pydantic import ValidationError

from app.common.errors import ToolValidationError
from app.intelligence.evidence import (
    Completeness,
    Evidence,
    EvidenceMethod,
    EvidenceSet,
    EvidenceSystem,
    Grounding,
)
from app.intelligence.evidence_adapters import (
    extension_source_types,
    from_extension_record,
    to_extension_record,
)

EXTENSION_MODEL = Path(__file__).resolve().parents[3] / "addon" / "shared" / "evidence-model.js"

RETRIEVED_AT_MS = 1_758_000_000_000


def extension_record(**overrides: object) -> dict[str, object]:
    record: dict[str, object] = {
        "kind": "evidence",
        "id": "apiQuery:Account.Customer_Tier__c:1",
        "sourceType": "apiQuery",
        "sourceComponent": {"key": "CustomField:Account.Customer_Tier__c"},
        "source": "/services/data/v66.0/query",
        "api": "/services/data/v66.0/query",
        "retrievedAt": RETRIEVED_AT_MS,
        "confidence": "high",
        "payload": {"api_name": "Customer_Tier__c"},
        "reference": "01I000000000001",
        "limitations": ["Managed package internals are not visible"],
    }
    record.update(overrides)
    return record


def convert(record: dict[str, object]) -> Evidence:
    return from_extension_record(
        record,  # type: ignore[arg-type]
        tenant_id=uuid4(),
        org_id="00D000000000001",
        connection_id=uuid4(),
    )


# --------------------------------------------------------------------------
# Exhaustiveness against the live extension source
# --------------------------------------------------------------------------


def parse_extension_source_types() -> frozenset[str]:
    source = EXTENSION_MODEL.read_text(encoding="utf-8")
    block = re.search(r"EVIDENCE_SOURCE_TYPES\s*=\s*Object\.freeze\(\{(.*?)\}\)", source, re.DOTALL)
    assert block, "EVIDENCE_SOURCE_TYPES not found in the extension evidence model"
    return frozenset(re.findall(r'^\s+[A-Z_]+:\s*"([^"]+)"', block.group(1), re.MULTILINE))


def test_extension_model_is_reachable():
    assert EXTENSION_MODEL.is_file(), f"expected the extension model at {EXTENSION_MODEL}"


def test_mapping_covers_every_extension_source_type():
    declared = parse_extension_source_types()
    assert declared, "parsed zero source types — the regex or the file shape changed"
    assert declared == extension_source_types(), (
        "Extension and adapter disagree on evidence source types. "
        f"Only in extension: {sorted(declared - extension_source_types())}. "
        f"Only in adapter: {sorted(extension_source_types() - declared)}."
    )


@pytest.mark.parametrize("source_type", sorted(parse_extension_source_types()))
def test_every_source_type_converts_without_loss(source_type):
    evidence = convert(extension_record(sourceType=source_type))
    assert evidence.method is not None
    assert evidence.method.value == source_type
    assert evidence.source_identifier == "/services/data/v66.0/query"
    assert evidence.structured_data == {"api_name": "Customer_Tier__c"}
    assert evidence.limitations == ("Managed package internals are not visible",)
    assert evidence.reference == "01I000000000001"
    assert evidence.component_key == "CustomField:Account.Customer_Tier__c"
    assert evidence.retrieved_at == datetime.fromtimestamp(RETRIEVED_AT_MS / 1000, tz=UTC)


@pytest.mark.parametrize("source_type", sorted(parse_extension_source_types()))
def test_round_trip_preserves_the_extension_shape(source_type):
    original = extension_record(sourceType=source_type)
    returned = to_extension_record(convert(original))
    for field in ("kind", "sourceType", "source", "api", "retrievedAt", "confidence"):
        assert returned[field] == original[field], f"{field} changed for {source_type}"
    assert returned["payload"] == original["payload"]
    assert returned["limitations"] == original["limitations"]


# --------------------------------------------------------------------------
# The two axes stay distinct
# --------------------------------------------------------------------------


def test_api_query_splits_rest_from_tooling_by_endpoint():
    """`apiQuery` alone cannot say REST or Tooling; the endpoint decides."""
    rest = convert(extension_record(api="/services/data/v66.0/query"))
    tooling = convert(extension_record(api="/services/data/v66.0/tooling/query"))
    assert rest.source_type is EvidenceSystem.SALESFORCE_REST
    assert tooling.source_type is EvidenceSystem.SALESFORCE_TOOLING
    assert rest.method is tooling.method is EvidenceMethod.API_QUERY


def test_backend_records_predating_phase_1_still_validate(context):
    """The four original source_type values and the old field set are unchanged."""
    for value in ("salesforce_rest", "salesforce_tooling", "salesforce_metadata", "analysis"):
        item = Evidence(
            source_type=value,  # type: ignore[arg-type]
            source_identifier="Account.Name",
            tenant_id=context.tenant_id,
            org_id="00D000000000001",
            connection_id=uuid4(),
            retrieved_at=datetime.now(UTC),
            confidence="high",
            provenance="REST describe",
        )
        assert item.source_type.value == value
        assert item.method is None
        assert item.grounding is Grounding.CONFIRMED
        assert item.completeness is Completeness.UNKNOWN


# --------------------------------------------------------------------------
# Absence is never converted into proof
# --------------------------------------------------------------------------


def base(context, **overrides: object) -> dict[str, object]:
    record: dict[str, object] = dict(
        source_type=EvidenceSystem.ANALYSIS,
        source_identifier="dependency scan",
        tenant_id=context.tenant_id,
        org_id="00D000000000001",
        connection_id=uuid4(),
        retrieved_at=datetime.now(UTC),
        confidence="medium",
        provenance="aggregate over MetadataComponentDependency",
    )
    record.update(overrides)
    return record


def test_unavailable_source_cannot_ground_a_confirmed_claim(context):
    with pytest.raises(ValidationError):
        Evidence(
            **base(  # type: ignore[arg-type]
                context,
                completeness=Completeness.UNAVAILABLE,
                grounding=Grounding.CONFIRMED,
                limitations=("Tooling API returned 403",),
            )
        )


def test_unavailable_source_must_say_why(context):
    with pytest.raises(ValidationError):
        Evidence(
            **base(  # type: ignore[arg-type]
                context, completeness=Completeness.UNAVAILABLE, grounding=Grounding.UNKNOWN
            )
        )


def test_ungrounded_evidence_cannot_claim_high_confidence(context):
    with pytest.raises(ValidationError):
        Evidence(**base(context, grounding=Grounding.UNKNOWN, confidence="high"))  # type: ignore[arg-type]


def test_a_failed_source_is_representable_as_unavailable(context):
    """An API failure stays a failure — it does not become 'zero results'."""
    item = Evidence(
        **base(  # type: ignore[arg-type]
            context,
            completeness=Completeness.UNAVAILABLE,
            grounding=Grounding.UNKNOWN,
            confidence="low",
            limitations=("Tooling API returned 403 for this component",),
        )
    )
    assert item.completeness is Completeness.UNAVAILABLE
    assert item.limitations


def test_aggregate_over_nothing_is_inferred_not_confirmed():
    """Zero references is the classic absence-of-evidence case."""
    item = convert(extension_record(sourceType="aggregate", payload={}, confidence=None))
    assert item.grounding is Grounding.INFERRED
    assert item.confidence == "low"


def test_evidence_cannot_derive_from_itself(context):
    identifier = uuid4()
    with pytest.raises(ValidationError):
        Evidence(**base(context, evidence_id=identifier, derived_from=(identifier,)))  # type: ignore[arg-type]


# --------------------------------------------------------------------------
# Evidence sets
# --------------------------------------------------------------------------


def test_confirmed_conclusion_requires_supporting_items():
    with pytest.raises(ValidationError):
        EvidenceSet(
            conclusion="Customer_Tier__c is referenced by 14 components",
            items=(),
            generated_at=datetime.now(UTC),
            grounding=Grounding.CONFIRMED,
        )


def test_evidence_set_collects_limitations_without_duplicates(context):
    shared = "External middleware is not observable"
    first = Evidence(**base(context, limitations=(shared, "Managed internals hidden")))  # type: ignore[arg-type]
    second = Evidence(**base(context, limitations=(shared,)))  # type: ignore[arg-type]
    bundle = EvidenceSet(
        conclusion="Possibly Unused",
        items=(first, second),
        generated_at=datetime.now(UTC),
        grounding=Grounding.INFERRED,
        completeness=Completeness.PARTIAL,
    )
    assert bundle.limitations == (shared, "Managed internals hidden")


# --------------------------------------------------------------------------
# Untrusted input
# --------------------------------------------------------------------------


@pytest.mark.parametrize(
    "record",
    [
        {"kind": "notEvidence"},
        extension_record(sourceType="inventedType"),
        extension_record(retrievedAt="yesterday"),
        extension_record(retrievedAt=True),
        extension_record(source=""),
        extension_record(confidence="certain"),
        extension_record(limitations=[1, 2]),
    ],
)
def test_malformed_extension_records_are_rejected(record):
    with pytest.raises(ToolValidationError):
        convert(record)


def test_adapter_never_reads_tenancy_from_the_payload():
    """A hostile record cannot smuggle in a different tenant or org."""
    hostile = extension_record(
        tenant_id=str(uuid4()), org_id="00D000000000999", connection_id=str(uuid4())
    )
    tenant, connection = uuid4(), uuid4()
    evidence = from_extension_record(
        hostile,  # type: ignore[arg-type]
        tenant_id=tenant,
        org_id="00D000000000001",
        connection_id=connection,
    )
    assert evidence.tenant_id == tenant
    assert evidence.org_id == "00D000000000001"
    assert evidence.connection_id == connection


def test_future_timestamps_are_still_rejected_downstream(context):
    from app.intelligence.evidence import is_future_timestamp

    future = datetime.now(UTC) + timedelta(hours=1)
    assert is_future_timestamp(future, datetime.now(UTC))
