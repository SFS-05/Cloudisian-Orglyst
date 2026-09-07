/**
 * @file Canonical Component Model.
 *
 * A minimal, stable identity representation for Salesforce components. Feature
 * logic never reaches into `sfConn` directly; it reasons about components via
 * this model.
 *
 * Import-pure (no browser globals) — runs in Node unit tests.
 */

/** Well-known component types the intelligence core understands. */
export const COMPONENT_TYPES = Object.freeze({
  CUSTOM_OBJECT: "CustomObject",
  CUSTOM_FIELD: "CustomField",
  APEX_CLASS: "ApexClass",
  APEX_TRIGGER: "ApexTrigger",
  FLOW: "Flow",
  VALIDATION_RULE: "ValidationRule",
  LAYOUT: "Layout",
  PERMISSION_SET: "PermissionSet",
  PROFILE: "Profile",
  USER: "User",
  LIGHTNING_PAGE: "LightningPage",
  LIGHTNING_WEB_COMPONENT: "LightningWebComponent",
  AURA_COMPONENT: "AuraComponent",
  RECORD_TYPE: "RecordType",
  EMAIL_TEMPLATE: "EmailTemplate",
  CUSTOM_LABEL: "CustomLabel",
  STATIC_RESOURCE: "StaticResource",
  UNKNOWN: "Unknown"
});

/** True when `type` refers to a known component type. */
export function isKnownComponentType(type) {
  return typeof type === "string" && Object.values(COMPONENT_TYPES).includes(type);
}

/** Qualify an api name with an optional namespace. */
export function qualifiedName(apiName, namespace) {
  return namespace ? `${namespace}__${apiName}` : apiName;
}

/**
 * Build the canonical stable identifier for a component.
 * Shape: `{orgId}:{type}:{qualifiedApiName}` (orgId optional, ignored when null).
 */
export function componentKey(type, apiName, namespace, orgId) {
  const qualified = qualifiedName(apiName, namespace);
  return [orgId, type, qualified].filter(v => v != null && v !== "").join(":");
}

/**
 * Create a canonical component. Returns a frozen plain object (JSON-safe).
 *
 * @param {Object} spec
 * @param {string|null} spec.id - Salesforce record id when available.
 * @param {string} spec.type - Component type (COMPONENT_TYPES or custom string).
 * @param {string} spec.apiName - API/developer name (e.g. "Customer_Tier__c").
 * @param {string|null} [spec.namespace] - Managed-package namespace when available.
 * @param {string|null} [spec.label] - Human-readable label when available.
 * @param {string|null} [spec.orgId] - Org identifier/context when known.
 * @param {*} [spec.metadata] - Optional reference to feature-specific metadata
 *   (kept as a reference; core model stays thin).
 * @param {string|null} [spec.sourceReference] - Stable source pointer such as
 *   a metadata full name or Tooling durable id (not a raw metadata payload).
 * @param {number} [spec.retrievedAt] - Epoch ms the component data was retrieved.
 * @returns {Object} Frozen canonical component.
 */
export function createComponent({
  id = null,
  type,
  apiName,
  namespace = null,
  label = null,
  orgId = null,
  metadata = null,
  sourceReference = null,
  retrievedAt = Date.now()
} = {}) {
  if (typeof type !== "string" || type === "") {
    throw new TypeError("Component type is required");
  }
  if (typeof apiName !== "string" || apiName === "") {
    if (id == null) {
      throw new TypeError("Component requires apiName (or id)");
    }
    apiName = String(id);
  }
  if (namespace != null && namespace !== "" && typeof namespace !== "string") {
    throw new TypeError("Component namespace must be a string or null");
  }

  const key = componentKey(type, apiName, namespace, orgId);
  return Object.freeze({
    kind: "component",
    id,
    type,
    apiName,
    namespace,
    qualifiedName: qualifiedName(apiName, namespace),
    label,
    orgId,
    metadata,
    sourceReference,
    retrievedAt,
    key
  });
}

/** True when `value` looks like a canonical component. */
export function isComponent(value) {
  return Boolean(value) && typeof value === "object" && value.kind === "component"
    && typeof value.key === "string" && typeof value.type === "string";
}

/** True when two components are the same canonical entity. */
export function sameComponent(a, b) {
  return Boolean(isComponent(a) && isComponent(b)) && a.key === b.key;
}
