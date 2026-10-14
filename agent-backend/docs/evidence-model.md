# Canonical evidence model

Phase 1 reconciled two evidence models that had drifted apart.

| | Before Phase 1 | Values |
|---|---|---|
| Extension | `addon/shared/evidence-model.js` | 9 `sourceType` values |
| Backend | `app/intelligence/evidence.py` | 4 `source_type` values |

## The finding

The two lists were never competing. Auditing both showed they describe
**different axes**, each collapsed into a single field:

```
extension sourceType   ->  HOW the fact was established   (provenance method)
backend   source_type  ->  WHICH system produced it       (source system)
```

A Tooling SOQL result is `apiQuery` **and** `salesforce_tooling`. Picking one
list and discarding the other, or merging them into a single nine-or-thirteen
value enum, would have destroyed that distinction and forced every future source
into a lossy bucket.

The canonical model keeps both axes as separate fields. It is a strict semantic
superset: every extension record and every pre-Phase-1 backend record converts
without loss.

## Schema

`app/intelligence/evidence.py`

| Field | Type | Origin | Notes |
|---|---|---|---|
| `evidence_id` | `UUID` | backend | |
| `source_type` | `EvidenceSystem` | backend | Which system produced it |
| `method` | `EvidenceMethod \| None` | **extension** | How it was established |
| `source_identifier` | `str` | backend | |
| `api` | `str \| None` | **extension** (`api`) | Endpoint that produced it |
| `reference` | `str \| None` | **extension** | Pointer to raw source, never a blob |
| `component_key` | `str \| None` | **extension** (`sourceComponent.key`) | |
| `tenant_id` | `UUID` | backend | Re-checked on every tool result |
| `org_id` | `OrgId` | backend | |
| `connection_id` | `UUID` | backend | |
| `retrieved_at` | `AwareDatetime` | both | Extension sends epoch ms |
| `content` | `str` ≤8192 | backend | |
| `structured_data` | `dict` | both | Extension `payload` |
| `claim` | `str \| None` | **new** | The statement this evidence supports |
| `confidence` | `high\|medium\|low` | both | Extension allows null → `low` |
| `grounding` | `Grounding` | **new** | confirmed / inferred / unknown |
| `completeness` | `Completeness` | **new** | complete / partial / unavailable / unknown |
| `provenance` | `str` | backend | |
| `limitations` | `tuple[str, ...]` | both | |
| `derived_from` | `tuple[UUID, ...]` | **new** | Links to supporting evidence |

`EvidenceSet` mirrors the extension's `createEvidenceSet`: a conclusion plus the
items backing it, with its own grounding and completeness.

### Why grounding and completeness are separate

`Grounding` answers *does the claim follow from what we retrieved?*
`Completeness` answers *how much were we able to retrieve?*

They are independent. A **confirmed** claim over **partial** coverage is a real
and common state — "these 14 references are confirmed, but managed package
internals were not visible". One enum could not express it without lying about
one axis or the other.

## Mapping: extension → canonical

All nine values, exhaustively. `tests/unit/test_evidence_canonical.py` parses the
live `evidence-model.js` and fails if this table ever stops covering it.

| Extension `sourceType` | → `method` | → `source_type` (default) | Grounding |
|---|---|---|---|
| `nativeDependency` | `NATIVE_DEPENDENCY` | `salesforce_tooling` | confirmed |
| `staticReference` | `STATIC_REFERENCE` | `salesforce_metadata` | inferred |
| `apiQuery` | `API_QUERY` | `salesforce_rest` † | confirmed |
| `apiRead` | `API_READ` | `salesforce_metadata` | confirmed |
| `localAnalysis` | `LOCAL_ANALYSIS` | `analysis` | inferred |
| `runtimeObservation` | `RUNTIME_OBSERVATION` | `salesforce_rest` | confirmed |
| `localHistory` | `LOCAL_HISTORY` | `local_history` ‡ | confirmed |
| `userReported` | `USER_REPORTED` | `user_reported` ‡ | confirmed |
| `aggregate` | `AGGREGATE` | `analysis` | inferred |

† `apiQuery` alone cannot distinguish REST from Tooling. When the extension
supplied an `api` endpoint containing `/tooling/`, the adapter resolves to
`salesforce_tooling`.

‡ `local_history` and `user_reported` were **added** to `EvidenceSystem`. No
pre-existing backend value could express them, and dropping them would have lost
extension semantics.

Methods in `_INFERRED_METHODS` (`localAnalysis`, `aggregate`, `staticReference`)
map to `INFERRED`, never `CONFIRMED`. An aggregate over an empty set is the
canonical absence-of-evidence case.

## Backward compatibility

Pre-Phase-1 backend records validate unchanged. The four original `source_type`
strings still work, every existing field kept its name and meaning, and all new
fields carry defaults. `EvidenceSystem` is a `StrEnum`, so `"salesforce_rest"`
still validates as a plain string.

## Absence is never proof

Enforced by schema validators, not left to each tool's discipline:

- An `UNAVAILABLE` source cannot ground a `CONFIRMED` claim.
- An `UNAVAILABLE` source must state why — empty `limitations` is rejected.
- `UNKNOWN` grounding cannot carry `high` confidence.
- Evidence cannot derive from itself.

A failed API call is representable as `completeness=UNAVAILABLE` with the reason
in `limitations`. It never becomes "zero results".

## Adapters

`app/intelligence/evidence_adapters.py`

- `from_extension_record(record, *, tenant_id, org_id, connection_id)`
- `to_extension_record(evidence)`

An extension record is **untrusted input**. It carries no tenancy of its own —
the browser has no concept of a backend tenant — so the caller supplies the
verified tenant, org and connection. The adapter never reads them from the
payload; `test_adapter_never_reads_tenancy_from_the_payload` proves a hostile
record cannot smuggle in a different tenant.

## What the extension does not send

The extension is unchanged in Phase 1 and does not yet produce `claim`,
`grounding` or `completeness`. Converted records get `completeness=UNKNOWN`
rather than `COMPLETE`, because claiming complete coverage would manufacture a
guarantee the extension never made.
