/**
 * @file Impact Analysis service.
 *
 * Answers "what would a change to this component affect?" by walking
 * Salesforce's native dependency index (Tooling API MetadataComponentDependency)
 * level by level, in both directions, and by deriving the references the index
 * does not record (lookup target objects, global value sets, controlling
 * picklists) from field definitions.
 *
 * Trust model: native index edges are CONFIRMED references; derived edges are
 * POSSIBLE references. Coverage and confidence are reported per metadata type,
 * and managed-package / standard-object / dynamic-reference limitations are
 * always stated explicitly. Absence of evidence is never reported as absence
 * of impact.
 *
 * Import-pure and transport-free (runs in Node unit tests): Salesforce access
 * is injected through the shared capability layer.
 */

import {EVIDENCE_CONFIDENCE} from "./evidence-model.js";

export const IMPACT_SCAN_DEFAULTS = Object.freeze({maxDepth: 2, maxNodes: 400, batchSize: 100});
export const IMPACT_MAX_DEPTH = 3;

/** Reference confidence: native dependency index vs derived from field definitions. */
export const IMPACT_CONFIDENCE = Object.freeze({
  CONFIRMED: "confirmed",
  POSSIBLE: "possible"
});

/**
 * How well Salesforce's dependency index covers each metadata type, stated so
 * the UI never has to guess. coverage: high | medium | low.
 */
export const IMPACT_TYPE_COVERAGE = Object.freeze({
  ApexClass: Object.freeze({coverage: "high",
    note: "Static references recorded by the Apex compiler are indexed; dynamic SOQL and runtime type references are not."}),
  ApexTrigger: Object.freeze({coverage: "high", note: "Trigger references to objects and fields are indexed."}),
  Flow: Object.freeze({coverage: "high", note: "Flow versions are indexed; Process Builder processes appear as Flow."}),
  ValidationRule: Object.freeze({coverage: "high", note: "Rule field references are indexed."}),
  Layout: Object.freeze({coverage: "high", note: "Layout field references are indexed."}),
  FlexiPage: Object.freeze({coverage: "medium",
    note: "Lightning pages are indexed as referencers; dynamic component wiring is not recorded."}),
  LightningWebComponent: Object.freeze({coverage: "high", note: "Bundle references are indexed."}),
  AuraComponent: Object.freeze({coverage: "high", note: "Bundle references are indexed."}),
  ApexPage: Object.freeze({coverage: "high", note: "Visualforce page references are indexed."}),
  ApexComponent: Object.freeze({coverage: "high", note: "Visualforce component references are indexed."}),
  CustomObject: Object.freeze({coverage: "medium",
    note: "Custom objects are indexed; standard objects never appear in the dependency index."}),
  CustomField: Object.freeze({coverage: "medium",
    note: "Custom fields are indexed; standard fields never appear in the dependency index."}),
  GlobalValueSet: Object.freeze({coverage: "medium",
    note: "Value set usage is derived from field definitions; the index does not record it directly."}),
  StaticResource: Object.freeze({coverage: "medium", note: "Name references are indexed; runtime-built URLs are not."}),
  EmailTemplate: Object.freeze({coverage: "medium", note: "Template references are indexed; merge fields in free text can be missed."}),
  CustomLabel: Object.freeze({coverage: "high", note: "Label references are indexed."}),
  WebLink: Object.freeze({coverage: "medium", note: "Buttons and links are indexed; URL-built references are not."}),
  WorkflowAlert: Object.freeze({coverage: "medium", note: "Email alerts are indexed; workflow rules are only partially represented."}),
  Report: Object.freeze({coverage: "low", note: "Reports and dashboards are only partially represented in the dependency index."}),
  PermissionSet: Object.freeze({coverage: "low",
    note: "Grants are not dependency edges; Permission Analysis reports access impact instead."}),
  Profile: Object.freeze({coverage: "low", note: "Grants are not dependency edges; Permission Analysis reports access impact instead."})
});

/** Coverage for a type with no explicit model entry. */
export const DEFAULT_TYPE_COVERAGE = Object.freeze({coverage: "medium",
  note: "Indexed by Salesforce's dependency index; dynamic and runtime references are not recorded."});

const SALESFORCE_ID = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;
const AUTOMATION_TYPES = new Set(["Flow", "ApexClass", "ApexTrigger", "ValidationRule", "WorkflowRule"]);
const NON_DEPLOYABLE_TYPES = new Set(["Installed Package", "User", "PermissionSet", "Profile", "StandardEntity", "StandardField"]);

function text(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function endpoint(record, prefix) {
  const id = text(record?.[`${prefix}MetadataComponentId`]);
  const apiName = text(record?.[`${prefix}MetadataComponentName`]);
  const type = text(record?.[`${prefix}MetadataComponentType`]) || "Unknown";
  if (!id && !apiName) return null;
  return {id,
    apiName: apiName || id,
    type,
    namespace: prefix === "Ref" ? text(record?.RefMetadataComponentNamespace) : null};
}

function nodeKey(direction, endpointRef) {
  return `${direction}:${endpointRef.id || `${endpointRef.type}:${endpointRef.apiName}`}`;
}

function coverageRow(type, observed) {
  const model = IMPACT_TYPE_COVERAGE[type] || DEFAULT_TYPE_COVERAGE;
  return Object.freeze({type, coverage: model.coverage, observed, note: model.note});
}

/**
 * Deterministic impact level from confirmed incoming references, consistent
 * with Metadata 360's thresholds so both features agree on the same evidence.
 */
export function calculateImpactLevel({confirmedReferences = 0, automationReferences = 0, dependencyState = "available"} = {}) {
  if (dependencyState !== "available") {
    return {level: "Unknown", reason: "Impact cannot be rated because dependency evidence is incomplete."};
  }
  const level = confirmedReferences >= 20 || automationReferences >= 10 ? "Critical"
    : (confirmedReferences >= 10 || automationReferences >= 5 ? "High"
    : (confirmedReferences >= 3 || automationReferences >= 1 ? "Medium" : "Low"));
  const reason = confirmedReferences
    ? `${confirmedReferences} confirmed component reference${confirmedReferences === 1 ? "" : "s"} in Salesforce's dependency index`
      + `${automationReferences ? `, including ${automationReferences} automation reference${automationReferences === 1 ? "" : "s"}` : ""}.`
    : "No incoming reference was found in Salesforce's dependency index.";
  return {level, reason};
}

/**
 * The deployment scope of a scan: the subject plus the scanned members of one
 * direction, grouped for the shared package.xml generator. Derived (possible)
 * members are included — a lookup target or value set must deploy with its
 * field. Dynamic endpoints (no Salesforce id, no resolvable name) and
 * non-deployable types are excluded.
 */
export function buildDeploymentScope(subject, nodes, {direction = "dependsOn", includeManaged = false} = {}) {
  const membersByType = new Map();
  let excludedManaged = 0;
  let excludedUnresolved = 0;
  const add = (type, name) => {
    if (!type || !name) {
      excludedUnresolved += 1;
      return;
    }
    if (!membersByType.has(type)) membersByType.set(type, new Set());
    membersByType.get(type).add(name);
  };
  const consider = (type, name, namespace) => {
    if (NON_DEPLOYABLE_TYPES.has(type)) return;
    if (namespace && !includeManaged) {
      excludedManaged += 1;
      return;
    }
    add(type === "LookupFilter" ? "CustomField" : type, name);
  };
  if (subject?.type && subject?.apiName) consider(subject.type, subject.apiName, subject.namespace);
  for (const node of nodes || []) {
    if (node.direction !== direction) continue;
    if (node.dynamic && !node.apiName) {
      excludedUnresolved += 1;
      continue;
    }
    consider(node.type, node.apiName, node.namespace);
  }
  return {membersByType, excludedManaged, excludedUnresolved};
}

export class ImpactAnalysisService {
  constructor({capabilities, orgId = null, now = () => Date.now()} = {}) {
    if (!capabilities) throw new TypeError("ImpactAnalysisService requires shared capabilities");
    if (typeof capabilities.listDependenciesFor !== "function") {
      throw new TypeError("ImpactAnalysisService requires the listDependenciesFor capability");
    }
    this.capabilities = capabilities;
    this.orgId = orgId;
    this.now = now;
  }

  /**
   * Scan one component. `component` is a canonical component (component-model)
   * carrying a Salesforce `id`; without one the dependency index cannot be
   * queried and the report says so instead of implying zero impact.
   */
  async analyze(component, {depth = IMPACT_SCAN_DEFAULTS.maxDepth, maxNodes = IMPACT_SCAN_DEFAULTS.maxNodes,
    includeDerived = true, forceRefresh = false, signal = null} = {}) {
    if (!component || typeof component.type !== "string" || !component.type) {
      throw new TypeError("A subject component is required");
    }
    depth = Math.min(Math.max(Number(depth) || IMPACT_SCAN_DEFAULTS.maxDepth, 1), IMPACT_MAX_DEPTH);
    maxNodes = Math.min(Math.max(Number(maxNodes) || IMPACT_SCAN_DEFAULTS.maxNodes, 25), 2000);
    const scannedAt = this.now();
    const nodes = [];
    const edges = [];
    const sourceStates = {};
    const subjectKey = `subject:${component.id || component.apiName}`;

    if (!component.id || !SALESFORCE_ID.test(component.id)) {
      sourceStates.usedBy = {state: "unavailable", reason: "The component exposes no Salesforce ID, so the dependency index cannot be queried for it."};
      sourceStates.dependsOn = {state: "unavailable", reason: "The component exposes no Salesforce ID, so the dependency index cannot be queried for it."};
    } else {
      for (const direction of ["usedBy", "dependsOn"]) {
        await this._walkDirection({component, direction, depth, maxNodes, forceRefresh, signal, nodes, edges, sourceStates, subjectKey});
      }
    }

    await this._enhanceCustomFieldNames(nodes, {forceRefresh, signal});
    if (includeDerived) await this._deriveFieldReferences(nodes, edges, {forceRefresh, signal});

    const usedBy = nodes.filter(node => node.direction === "usedBy" && node.confidence === IMPACT_CONFIDENCE.CONFIRMED);
    const automation = usedBy.filter(node => AUTOMATION_TYPES.has(node.type));
    const managedCount = nodes.filter(node => node.namespace).length;
    const dependencyState = sourceStates.usedBy?.state === "available" ? "available" : "partial";
    const {level, reason} = calculateImpactLevel({confirmedReferences: usedBy.length,
      automationReferences: automation.length,
      dependencyState});
    const truncated = Object.values(sourceStates).some(state => state.truncated);

    return Object.freeze({
      kind: "impactAnalysis",
      subject: component,
      scannedAt,
      depth,
      maxNodes,
      nodes: Object.freeze(nodes),
      edges: Object.freeze(edges),
      sourceStates: Object.freeze(sourceStates),
      summary: Object.freeze({
        level,
        reason,
        directReferences: usedBy.filter(node => node.depth === 1).length,
        confirmedReferences: usedBy.length,
        possibleReferences: nodes.filter(node => node.confidence === IMPACT_CONFIDENCE.POSSIBLE).length,
        automationReferences: automation.length,
        managedReferences: managedCount,
        truncated
      }),
      coverage: this._buildCoverage(nodes, sourceStates, {managedCount, truncated, maxNodes, component}),
      limitations: Object.freeze([
        "Salesforce's dependency index does not record dynamic, runtime, package-internal or external references; a low count is not proof of safety.",
        "Possible references are derived from field definitions and need human confirmation before a change.",
        "No impact result authorizes a change or deletion by itself."
      ]),
      retrievedAt: scannedAt
    });
  }

  /** One direction of the walk: breadth-first, one batched query per level. */
  async _walkDirection({component, direction, depth, maxNodes, forceRefresh, signal, nodes, edges, sourceStates, subjectKey}) {
    const seen = new Set([component.id]);
    let frontier = [component.id];
    let levelsRun = 0;
    let truncated = false;
    try {
      for (let level = 1; level <= depth && frontier.length; level += 1) {
        if (signal?.aborted) throw new Error("Scan cancelled");
        if (nodes.length >= maxNodes) {
          truncated = true;
          break;
        }
        const response = await this.capabilities.listDependenciesFor(frontier, {direction, forceRefresh, signal});
        const records = response.records || [];
        const candidates = new Map();
        for (const record of records) {
          const referrer = endpoint(record, "");
          const referenced = endpoint(record, "Ref");
          if (!referrer || !referenced) continue;
          const other = direction === "usedBy" ? referrer : referenced;
          const neighbor = direction === "usedBy" ? referenced : referrer;
          const key = nodeKey(direction, other);
          const via = {id: neighbor.id, apiName: neighbor.apiName, type: neighbor.type};
          const existing = candidates.get(key) || nodes.find(node => node.key === key);
          if (existing) {
            if (!existing.via.some(entry => entry.apiName === via.apiName && entry.type === via.type)) existing.via.push(via);
            continue;
          }
          const repeated = Boolean(other.id && seen.has(other.id));
          candidates.set(key, {key,
            id: other.id,
            type: other.type,
            apiName: other.apiName,
            namespace: other.namespace,
            managed: Boolean(other.namespace),
            direction,
            depth: level,
            confidence: IMPACT_CONFIDENCE.CONFIRMED,
            via: [via],
            pills: [],
            dynamic: !other.id,
            repeated});
        }
        const next = [];
        for (const node of candidates.values()) {
          if (nodes.length >= maxNodes) {
            truncated = true;
            break;
          }
          nodes.push(node);
          edges.push(Object.freeze({
            source: direction === "usedBy" ? node.key : subjectKey,
            target: direction === "usedBy" ? subjectKey : node.key,
            direction,
            confidence: IMPACT_CONFIDENCE.CONFIRMED,
            sourceType: direction === "usedBy" ? node.type : component.type,
            targetType: direction === "usedBy" ? component.type : node.type
          }));
          if (node.id && !node.repeated) {
            seen.add(node.id);
            next.push(node.id);
          }
        }
        levelsRun = level;
        frontier = next;
        if (truncated) break;
      }
      sourceStates[direction] = {state: "available", levels: levelsRun, truncated};
    } catch (error) {
      if (signal?.aborted) throw error;
      sourceStates[direction] = {state: "unavailable",
        truncated,
        error: {category: error?.category || error?.name || "unknown", message: error?.message || "Dependency source unavailable"}};
    }
  }

  /**
   * The index names custom fields by DeveloperName only; prefix the owning
   * object ("Account.My_Field__c") so names are unambiguous and deployable.
   */
  async _enhanceCustomFieldNames(nodes, {forceRefresh = false, signal = null} = {}) {
    const fieldIds = [...new Set(nodes.filter(node => node.type === "CustomField" && node.id).map(node => node.id))];
    if (!fieldIds.length) return;
    try {
      const fields = await this.capabilities.queryTooling(
        `SELECT Id, TableEnumOrId FROM CustomField WHERE Id IN (${this._idList(fieldIds)})`,
        {key: `impact:field-entities:${fieldIds.length}`, allPages: true, forceRefresh, signal});
      const entityByField = {};
      for (const record of fields.records || []) entityByField[record.Id] = text(record.TableEnumOrId);
      const objectIds = [...new Set(Object.values(entityByField).filter(id => id && SALESFORCE_ID.test(id)))];
      const objectNames = {};
      if (objectIds.length) {
        const objects = await this.capabilities.queryTooling(
          `SELECT Id, DeveloperName, NamespacePrefix FROM CustomObject WHERE Id IN (${this._idList(objectIds)})`,
          {key: `impact:object-names:${objectIds.length}`, allPages: true, forceRefresh, signal});
        for (const record of objects.records || []) {
          objectNames[record.Id] = record.NamespacePrefix ? `${record.NamespacePrefix}__${record.DeveloperName}` : record.DeveloperName;
        }
      }
      for (const node of nodes) {
        if (node.type !== "CustomField" || !node.id || node.apiName.includes(".")) continue;
        const entity = entityByField[node.id];
        const objectName = entity && SALESFORCE_ID.test(entity) ? objectNames[entity] : entity;
        if (objectName) node.apiName = `${objectName}.${node.apiName}`;
      }
    } catch {
      // Enhancement is best-effort; unqualified field names remain visible.
    }
  }

  /**
   * References the index does not record, derived from field definitions:
   * lookup target objects, global value sets and controlling picklists. Every
   * derived edge is POSSIBLE confidence and attaches to the field it came from.
   */
  async _deriveFieldReferences(nodes, edges, {forceRefresh = false, signal = null} = {}) {
    const fields = nodes.filter(node => node.type === "CustomField"
      && node.confidence === IMPACT_CONFIDENCE.CONFIRMED
      && /__c$/.test(node.apiName.split(".").pop() || ""));
    if (!fields.length) return;
    const developerNames = [...new Set(fields.map(node => node.apiName.split(".").pop()))];
    let records = [];
    try {
      const response = await this.capabilities.queryTooling(
        "SELECT Id, DeveloperName, TableEnumOrId, Metadata FROM CustomField "
          + `WHERE DeveloperName IN (${developerNames.map(name => `'${name.replaceAll("'", "\\'")}'`).join(",")})`,
        {key: `impact:field-metadata:${developerNames.length}`, allPages: true, forceRefresh, signal});
      records = response.records || [];
    } catch {
      // Derivation is optional evidence; the scan stays valid without it.
      return;
    }
    const byField = this._matchFieldMetadata(fields, records);
    const lookupTargets = [...new Set(records.map(record => text(record?.Metadata?.referenceTo)).filter(Boolean))];
    const objectIds = lookupTargets.length ? await this._objectIdsByName(lookupTargets, {forceRefresh, signal}) : {};
    const seen = new Set();
    const addDerived = (field, target, pill) => {
      const key = nodeKey(field.direction, {id: target.id, type: target.type, apiName: target.apiName});
      if (seen.has(key) || nodes.some(node => node.key === key)) return;
      seen.add(key);
      const node = {key,
        id: target.id || null,
        type: target.type,
        apiName: target.apiName,
        namespace: null,
        managed: false,
        direction: field.direction,
        depth: field.depth,
        confidence: IMPACT_CONFIDENCE.POSSIBLE,
        via: [{id: field.id, apiName: field.apiName, type: field.type}],
        pills: [{label: pill}],
        dynamic: !target.id,
        repeated: false};
      nodes.push(node);
      edges.push(Object.freeze({source: field.key,
        target: key,
        direction: field.direction,
        confidence: IMPACT_CONFIDENCE.POSSIBLE,
        sourceType: field.type,
        targetType: target.type}));
    };
    for (const field of fields) {
      const metadata = byField.get(field.key);
      if (!metadata) continue;
      const referenceTo = text(metadata.referenceTo);
      if (referenceTo) addDerived(field, {id: objectIds[referenceTo] || null, type: "CustomObject", apiName: referenceTo}, "Object in lookup field");
      const valueSetName = text(metadata.valueSet?.valueSetName);
      if (valueSetName) addDerived(field, {id: null, type: "GlobalValueSet", apiName: valueSetName}, "Controlling global value set");
      const controllingField = text(metadata.valueSet?.controllingField);
      if (controllingField && field.apiName.includes(".")) {
        addDerived(field, {id: null, type: "CustomField", apiName: `${field.apiName.split(".")[0]}.${controllingField}`}, "Controlling picklist");
      }
    }
  }

  /**
   * Match tooling CustomField rows back to graph nodes. The Salesforce field
   * Id is exact; a bare DeveloperName match is only trusted when unambiguous,
   * because the same field name can exist on several objects.
   */
  _matchFieldMetadata(fields, records) {
    const byField = new Map();
    const byId = new Map(records.filter(record => record.Id).map(record => [record.Id, record]));
    for (const field of fields) {
      const exact = field.id ? byId.get(field.id) : null;
      if (exact) {
        byField.set(field.key, exact.Metadata || {});
        continue;
      }
      const developerName = field.apiName.split(".").pop();
      const candidates = records.filter(record => record.DeveloperName === developerName);
      if (candidates.length === 1) byField.set(field.key, candidates[0].Metadata || {});
    }
    return byField;
  }

  async _objectIdsByName(objectNames, {forceRefresh = false, signal = null} = {}) {
    const customNames = objectNames.filter(name => name.includes("__"));
    if (!customNames.length) return {};
    try {
      const names = customNames.map(name => `'${name.replaceAll("'", "\\'")}'`).join(",");
      const response = await this.capabilities.queryTooling(
        `SELECT Id, DeveloperName, NamespacePrefix FROM CustomObject WHERE DeveloperName IN (${names})`,
        {key: `impact:object-ids:${customNames.length}`, allPages: true, forceRefresh, signal});
      const map = {};
      for (const record of response.records || []) {
        map[record.NamespacePrefix ? `${record.NamespacePrefix}__${record.DeveloperName}` : record.DeveloperName] = record.Id;
      }
      return map;
    } catch {
      return {};
    }
  }

  _idList(ids) {
    return ids.map(id => `'${id}'`).join(",");
  }

  /** Per-type coverage table plus the gaps a reviewer must know before acting. */
  _buildCoverage(nodes, sourceStates, {managedCount, truncated, maxNodes, component}) {
    const observed = new Map();
    for (const node of nodes) observed.set(node.type, (observed.get(node.type) || 0) + 1);
    const types = Object.keys(IMPACT_TYPE_COVERAGE)
      .map(type => coverageRow(type, observed.get(type) || 0));
    for (const type of observed.keys()) {
      if (!IMPACT_TYPE_COVERAGE[type]) types.push(coverageRow(type, observed.get(type)));
    }
    types.sort((left, right) => left.type.localeCompare(right.type));
    const gaps = [
      "Standard objects and standard fields never appear in Salesforce's dependency index; references to them are invisible here.",
      "References built at runtime — dynamic SOQL or Apex, constructed URLs, and external integrations or middleware — are not recorded by the dependency index."
    ];
    if (managedCount > 0) {
      gaps.push(`${managedCount} reference${managedCount === 1 ? "" : "s"} involve managed packages. The index confirms the reference, `
        + "but package internals are opaque: a managed package can reference more than the index shows. The index reports namespaces "
        + "only for referenced components, so managed referrers may be understated.");
    }
    if (["PermissionSet", "Profile"].includes(component.type)) {
      gaps.push("Profiles and permission sets grant access rather than reference metadata; use Permission Analysis for access impact.");
    }
    if (truncated) {
      gaps.push(`The scan reached its ${maxNodes}-component bound and stopped early; rerun with a higher bound or lower depth for a fuller picture.`);
    }
    for (const [direction, state] of Object.entries(sourceStates)) {
      if (state.state !== "available") {
        gaps.push(`The ${direction === "usedBy" ? "Used by" : "Depends on"} direction could not be retrieved`
          + `${state.reason ? `: ${state.reason}` : ""}${state.error?.message ? `: ${state.error.message}` : ""} Results are incomplete, not empty.`);
      }
    }
    return Object.freeze({types: Object.freeze(types), gaps: Object.freeze(gaps)});
  }
}

/** Confidence from the shared evidence scale, for UI chips. */
export const IMPACT_CONFIDENCE_LABELS = Object.freeze({
  [IMPACT_CONFIDENCE.CONFIRMED]: EVIDENCE_CONFIDENCE.HIGH,
  [IMPACT_CONFIDENCE.POSSIBLE]: EVIDENCE_CONFIDENCE.MEDIUM
});
