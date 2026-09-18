"""Adapters between the extension's evidence records and the canonical model.

The extension is the client and keeps its own JavaScript model unchanged; this
module is the one place that knows how to read it. Conversion is explicit and
total: every one of the nine `EVIDENCE_SOURCE_TYPES` values maps to a
`(method, system)` pair, and `tests/unit/test_evidence_canonical.py` asserts the
table stays exhaustive.

Direction of trust: an extension record is **untrusted input**. It carries no
tenancy of its own — the browser has no concept of a backend tenant — so the
caller must supply the verified tenant, org and connection. The adapter never
infers them from the payload.
"""

from datetime import UTC, datetime
from typing import Literal, cast
from uuid import UUID

from pydantic import JsonValue

from app.common.errors import ToolValidationError
from app.intelligence.evidence import (
    Completeness,
    Evidence,
    EvidenceMethod,
    EvidenceSystem,
    Grounding,
)

# Every extension sourceType -> (how it was established, which system produced it).
#
# The system column is the *default* for that method. Where the extension also
# supplied an `api` string, `from_extension_record` refines REST vs Tooling from
# it, because `apiQuery` alone cannot distinguish the two.
_EXTENSION_SOURCE_TYPES: dict[str, tuple[EvidenceMethod, EvidenceSystem]] = {
    "nativeDependency": (EvidenceMethod.NATIVE_DEPENDENCY, EvidenceSystem.SALESFORCE_TOOLING),
    "staticReference": (EvidenceMethod.STATIC_REFERENCE, EvidenceSystem.SALESFORCE_METADATA),
    "apiQuery": (EvidenceMethod.API_QUERY, EvidenceSystem.SALESFORCE_REST),
    "apiRead": (EvidenceMethod.API_READ, EvidenceSystem.SALESFORCE_METADATA),
    "localAnalysis": (EvidenceMethod.LOCAL_ANALYSIS, EvidenceSystem.ANALYSIS),
    "runtimeObservation": (EvidenceMethod.RUNTIME_OBSERVATION, EvidenceSystem.SALESFORCE_REST),
    "localHistory": (EvidenceMethod.LOCAL_HISTORY, EvidenceSystem.LOCAL_HISTORY),
    "userReported": (EvidenceMethod.USER_REPORTED, EvidenceSystem.USER_REPORTED),
    "aggregate": (EvidenceMethod.AGGREGATE, EvidenceSystem.ANALYSIS),
}

# Methods that establish a fact directly vs. ones that reason over other facts.
# An aggregate over an empty set is the canonical "absence is not proof" case,
# so it is never CONFIRMED.
_INFERRED_METHODS = frozenset(
    {EvidenceMethod.LOCAL_ANALYSIS, EvidenceMethod.AGGREGATE, EvidenceMethod.STATIC_REFERENCE}
)


def extension_source_types() -> frozenset[str]:
    """The extension sourceType values this adapter can accept."""
    return frozenset(_EXTENSION_SOURCE_TYPES)


def _epoch_ms_to_datetime(value: object) -> datetime:
    """The extension stores `retrievedAt` as epoch milliseconds."""
    if not isinstance(value, int | float) or isinstance(value, bool):
        raise ToolValidationError()
    try:
        return datetime.fromtimestamp(value / 1000, tz=UTC)
    except (OverflowError, OSError, ValueError) as error:
        raise ToolValidationError() from error


def _limitations(value: object) -> tuple[str, ...]:
    """`limitations` is a string, a list of strings, or null on the JS side."""
    if value is None:
        return ()
    if isinstance(value, str):
        return (value,)
    if isinstance(value, list) and all(isinstance(item, str) for item in value):
        return tuple(value)
    raise ToolValidationError()


def _resolve_system(
    method: EvidenceMethod, default: EvidenceSystem, api: str | None
) -> EvidenceSystem:
    """Refine the source system using the endpoint the extension recorded."""
    if method is not EvidenceMethod.API_QUERY or not api:
        return default
    return EvidenceSystem.SALESFORCE_TOOLING if "/tooling/" in api else default


def from_extension_record(
    record: dict[str, JsonValue],
    *,
    tenant_id: UUID,
    org_id: str,
    connection_id: UUID,
) -> Evidence:
    """Convert one extension evidence record into canonical evidence.

    Tenancy is supplied by the caller from a verified context, never read from
    the record. Anything unrecognised raises rather than being coerced into a
    plausible-looking default.
    """
    if record.get("kind") != "evidence":
        raise ToolValidationError()

    raw_type = record.get("sourceType")
    if not isinstance(raw_type, str) or raw_type not in _EXTENSION_SOURCE_TYPES:
        raise ToolValidationError()
    method, default_system = _EXTENSION_SOURCE_TYPES[raw_type]

    api = record.get("api")
    if api is not None and not isinstance(api, str):
        raise ToolValidationError()

    source = record.get("source")
    if not isinstance(source, str) or not source.strip():
        raise ToolValidationError()

    payload = record.get("payload")
    structured: dict[str, JsonValue] = payload if isinstance(payload, dict) else {}

    reference = record.get("reference")
    component = record.get("sourceComponent")
    component_key = component.get("key") if isinstance(component, dict) else None

    # The extension allows a null confidence band; the canonical model requires
    # one. Null means "not asserted", which is lowest confidence, not high.
    raw_confidence = record.get("confidence")
    confidence: Literal["high", "medium", "low"]
    if raw_confidence is None:
        confidence = "low"
    elif raw_confidence in ("high", "medium", "low"):
        confidence = cast(Literal["high", "medium", "low"], raw_confidence)
    else:
        raise ToolValidationError()

    limitations = _limitations(record.get("limitations"))
    grounding = Grounding.INFERRED if method in _INFERRED_METHODS else Grounding.CONFIRMED

    return Evidence(
        source_type=_resolve_system(method, default_system, api),
        method=method,
        source_identifier=source[:256],
        api=api,
        reference=reference if isinstance(reference, str) else None,
        component_key=component_key if isinstance(component_key, str) else None,
        tenant_id=tenant_id,
        org_id=org_id,
        connection_id=connection_id,
        retrieved_at=_epoch_ms_to_datetime(record.get("retrievedAt")),
        structured_data=structured,
        confidence=confidence,
        grounding=grounding,
        # The extension does not model coverage; claiming COMPLETE here would
        # manufacture a guarantee it never made.
        completeness=Completeness.UNKNOWN,
        provenance=f"extension:{raw_type}",
        limitations=limitations,
    )


def to_extension_record(evidence: Evidence) -> dict[str, JsonValue]:
    """Project canonical evidence back into the extension's record shape.

    Tenancy is deliberately omitted: it is backend-internal and the extension
    has no use for it. `method` round-trips as `sourceType`; when absent the
    system is used as a best-effort label.
    """
    source_type = evidence.method.value if evidence.method else evidence.source_type.value
    return {
        "kind": "evidence",
        "id": str(evidence.evidence_id),
        "sourceType": source_type,
        "sourceComponent": None,
        "source": evidence.source_identifier,
        "api": evidence.api,
        "retrievedAt": int(evidence.retrieved_at.timestamp() * 1000),
        "confidence": evidence.confidence,
        "payload": dict(evidence.structured_data) or None,
        "reference": evidence.reference,
        "limitations": list(evidence.limitations) or None,
    }
