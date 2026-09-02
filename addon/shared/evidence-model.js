/**
 * @file Evidence Model.
 *
 * Every analytical conclusion must be able to point at evidence. An evidence
 * record describes *where* a fact came from, *when* it was retrieved, how
 * confident we are, and what its limitations are.
 *
 * This module is import-pure (no browser globals) so it runs in Node tests.
 */

/** Provenance classes for evidence. */
export const EVIDENCE_SOURCE_TYPES = Object.freeze({
  /** Salesforce-reported dependency (Tooling MetadataComponentDependency). */
  NATIVE_DEPENDENCY: "nativeDependency",
  /** Found by parsing locally retrieved metadata (Flow XML, Apex, formulas...). */
  STATIC_REFERENCE: "staticReference",
  /** Result of a Salesforce query (REST/Tooling SOQL). */
  API_QUERY: "apiQuery",
  /** Result of a Salesforce read (describe / readMetadata / SOAP call). */
  API_READ: "apiRead",
  /** Produced by deterministic local analysis over verified data. */
  LOCAL_ANALYSIS: "localAnalysis",
  /** Observed runtime signal (e.g. a debug log or event). */
  RUNTIME_OBSERVATION: "runtimeObservation",
  /** Locally stored observation history (snapshots this extension took). */
  LOCAL_HISTORY: "localHistory",
  /** Explicitly entered/confirmed by the user. */
  USER_REPORTED: "userReported",
  /** Presence/absence computed over an aggregated evidence set. */
  AGGREGATE: "aggregate"
});

/** Confidence bands used across intelligence findings. */
export const EVIDENCE_CONFIDENCE = Object.freeze({
  HIGH: "high",
  MEDIUM: "medium",
  LOW: "low"
});

/** True when `confidence` is a supported band or null. */
export function isConfidence(confidence) {
  return confidence == null || Object.values(EVIDENCE_CONFIDENCE).includes(confidence);
}

/**
 * Create an evidence record.
 *
 * @param {Object} spec
 * @param {string} [spec.id] - Optional explicit id (defaults to generated).
 * @param {string} spec.sourceType - EVIDENCE_SOURCE_TYPES value.
 * @param {Object|null} [spec.sourceComponent] - Canonical component the evidence
 *   was retrieved from/for.
 * @param {string|null} [spec.source] - Stable source reference (endpoint,
 *   metadata full name or local observation key).
 * @param {string|null} [spec.api] - Salesforce API/endpoint that produced it
 *   (e.g. "/services/data/v66.0/tooling/query").
 * @param {number} [spec.retrievedAt] - Epoch ms the source data was retrieved.
 * @param {string|null} [spec.confidence] - EVIDENCE_CONFIDENCE value or null.
 * @param {*} [spec.payload] - Parsed/normalized payload (JSON-safe).
 * @param {string|null} [spec.reference] - Pointer to raw source when kept
 *   (e.g. record id, cache key). Never a large raw blob.
 * @param {string|string[]|null} [spec.limitations] - Stated limitations of the
 *   evidence (what it cannot prove).
 * @returns {Object} Frozen evidence record.
 */
export function createEvidence({
  id = null,
  sourceType,
  sourceComponent = null,
  source = null,
  api = null,
  retrievedAt = Date.now(),
  confidence = null,
  payload = null,
  reference = null,
  limitations = null
} = {}) {
  if (!Object.values(EVIDENCE_SOURCE_TYPES).includes(sourceType)) {
    throw new TypeError(`Unsupported evidence sourceType: ${String(sourceType)}`);
  }
  if (!isConfidence(confidence)) {
    throw new TypeError(`Unsupported confidence band: ${String(confidence)}`);
  }

  const evidenceId = id || [
    sourceType,
    sourceComponent?.key || "global",
    retrievedAt
  ].join(":");

  return Object.freeze({
    kind: "evidence",
    id: evidenceId,
    sourceType,
    sourceComponent: sourceComponent || null,
    source: source || api || sourceComponent?.key || null,
    api,
    retrievedAt,
    confidence,
    payload,
    reference,
    limitations: limitations == null ? null
    : (Array.isArray(limitations) ? limitations : [limitations])
  });
}

/** True when `value` looks like an evidence record. */
export function isEvidence(value) {
  return Boolean(value) && typeof value === "object" && value.kind === "evidence"
    && typeof value.sourceType === "string" && Number.isFinite(value.retrievedAt);
}

/**
 * Bundle a set of evidence records behind one analytical conclusion.
 * Example (Phase 4 "Likely Unused"): conclusion "Possibly Unused" backed by
 *   - zero native references  (aggregate over MetadataComponentDependency)
 *   - zero static references  (aggregate over parsed metadata)
 *   - no observed local runtime evidence (local history)
 *
 * @param {Object} spec
 * @param {string} spec.conclusion - The analytical statement (never encodes
 *   unsupported certainty on its own — confidence/limitations live on evidence).
 * @param {Object[]} spec.items - Evidence records.
 * @param {number} [spec.generatedAt] - Epoch ms.
 * @returns {Object} Frozen evidence set.
 */
export function createEvidenceSet({
  conclusion,
  items = [],
  generatedAt = Date.now()
} = {}) {
  if (typeof conclusion !== "string" || conclusion === "") {
    throw new TypeError("Evidence set requires a conclusion string");
  }
  if (!Array.isArray(items) || items.some(item => !isEvidence(item))) {
    throw new TypeError("Evidence set items must be evidence records");
  }
  return Object.freeze({
    kind: "evidenceSet",
    conclusion,
    items: [...items],
    generatedAt
  });
}
