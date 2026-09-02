/**
 * @file Relationship Model.
 *
 * Typed relationships between canonical components. Not every relationship is a
 * native Salesforce dependency: we explicitly distinguish native dependencies
 * from static/derived references, runtime evidence, usage, permission and
 * containment.
 *
 * Import-pure (no browser globals) — runs in Node unit tests.
 */

import {isComponent} from "./component-model.js";

/** Relationship kinds supported by the intelligence core. */
export const RELATIONSHIP_TYPES = Object.freeze({
  /** Reported by Salesforce itself (e.g. Tooling MetadataComponentDependency). */
  NATIVE_DEPENDENCY: "nativeDependency",
  /** Found by parsing local metadata (Flow XML, Apex, formulas, layouts...). */
  STATIC_REFERENCE: "staticReference",
  /** Inferred by analysis over other relationships (never a raw claim). */
  DERIVED_REFERENCE: "derivedReference",
  /** Observed from runtime events/logs (e.g. Flow interview used an object). */
  RUNTIME_EVIDENCE: "runtimeEvidence",
  /** Aggregated usage evidence (e.g. row-count based field usage). */
  USAGE: "usage",
  /** Permission-grant relationship (user/permission-set/object/field). */
  PERMISSION: "permission",
  /** Compositional ownership (a flow contains elements; a layout contains fields). */
  CONTAINS: "containment",
  /** @deprecated Prefer CONTAINS; retained for Phase 1 compatibility. */
  CONTAINMENT: "containment"
});

/** True when `type` is a supported relationship kind. */
export function isRelationshipType(type) {
  return typeof type === "string" && Object.values(RELATIONSHIP_TYPES).includes(type);
}

/**
 * Stable key for a relationship (independent of timestamps where possible so
 * re-analysis yields comparable keys).
 */
export function relationshipKey(source, type, target) {
  return `${source.key}:${type}:${target.key}`;
}

/**
 * Create a typed relationship between two canonical components.
 *
 * @param {Object} rel
 * @param {Object} rel.source - Canonical component (createComponent).
 * @param {Object} rel.target - Canonical component (createComponent).
 * @param {string} rel.type - RELATIONSHIP_TYPES value.
 * @param {string|null} [rel.evidenceId] - Reference to an evidence record
 *   explaining why this relationship exists.
 * @param {string|null} [rel.evidenceSource] - Source pointer for evidence not
 *   represented by a persisted evidence record.
 * @param {string|null} [rel.confidence] - "high" | "medium" | "low" | null.
 * @param {number} [rel.timestamp] - Epoch ms when the relationship was built.
 * @param {*} [rel.payload] - Optional feature-specific payload reference.
 * @returns {Object} Frozen relationship object.
 */
export function createRelationship({
  source,
  target,
  type,
  evidenceId = null,
  evidenceSource = null,
  confidence = null,
  timestamp = Date.now(),
  payload = null
} = {}) {
  if (!isComponent(source)) {
    throw new TypeError("Relationship source must be a canonical component");
  }
  if (!isComponent(target)) {
    throw new TypeError("Relationship target must be a canonical component");
  }
  if (!isRelationshipType(type)) {
    throw new TypeError(`Unsupported relationship type: ${String(type)}`);
  }

  return Object.freeze({
    kind: "relationship",
    id: `${relationshipKey(source, type, target)}:${timestamp}`,
    source: source.key,
    sourceComponent: source,
    target: target.key,
    targetComponent: target,
    type,
    evidenceId,
    evidenceSource,
    confidence,
    timestamp,
    payload
  });
}

/** True when `value` looks like a canonical relationship. */
export function isRelationship(value) {
  return Boolean(value) && typeof value === "object" && value.kind === "relationship"
    && typeof value.type === "string" && typeof value.source === "string"
    && typeof value.target === "string";
}
