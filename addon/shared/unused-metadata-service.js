/**
 * Evidence-first Likely Unused Metadata analysis.
 *
 * This module is import-pure. Salesforce transport is injected through the
 * shared capability layer; persistence is injected through the shared
 * IntelligenceRepository. It never interprets a missing source as proof of
 * non-use.
 */
import {COMPONENT_TYPES, createComponent} from "./component-model.js";
import {createRelationship, RELATIONSHIP_TYPES} from "./relationship-model.js";
import {createEvidence, EVIDENCE_CONFIDENCE, EVIDENCE_SOURCE_TYPES} from "./evidence-model.js";
import {CacheStore, CACHE_STATES, makeCacheEntry} from "./cache.js";
import {ERROR_CATEGORIES, SalesforceError} from "./errors.js";
import {parseFlowMetadata} from "./flow-intelligence-service.js";

export const UNUSED_CLASSIFICATIONS = Object.freeze({
  REFERENCED: "Referenced",
  LIKELY_USED: "Likely Used",
  POSSIBLY_UNUSED: "Possibly Unused",
  LIKELY_UNUSED: "Likely Unused",
  INSUFFICIENT_EVIDENCE: "Insufficient Evidence",
  UNKNOWN: "Unknown"
});

export const UNUSED_MODES = Object.freeze({QUICK: "quick", DEEP: "deep"});

export const UNUSED_SUPPORTED_TYPES = Object.freeze([
  COMPONENT_TYPES.CUSTOM_OBJECT,
  COMPONENT_TYPES.CUSTOM_FIELD,
  COMPONENT_TYPES.FLOW,
  COMPONENT_TYPES.APEX_CLASS,
  COMPONENT_TYPES.APEX_TRIGGER,
  COMPONENT_TYPES.VALIDATION_RULE,
  COMPONENT_TYPES.LAYOUT
]);

const EXTERNAL_LIMITATION = "External integrations, API consumers, middleware, packages, deployment processes, and code outside the available evidence cannot be ruled out.";
const RUNTIME_LIMITATION = "Runtime usage evidence unavailable.";
const SALESFORCE_ID = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;

function text(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizeName(value) {
  return String(value || "").trim().toLocaleLowerCase();
}

function sourceError(error) {
  return {
    category: error?.category || error?.name || ERROR_CATEGORIES.UNKNOWN,
    message: error?.message || "Salesforce source failed"
  };
}

function throwIfCancelled(signal) {
  if (signal?.aborted) {
    throw new SalesforceError(ERROR_CATEGORIES.CANCELLED, "Analysis was cancelled.");
  }
}

function inventoryDescriptor(type) {
  return {
    [COMPONENT_TYPES.CUSTOM_OBJECT]: {method: "listCustomObjects", label: "Custom Objects"},
    [COMPONENT_TYPES.CUSTOM_FIELD]: {method: "listCustomFields", label: "Custom Fields"},
    [COMPONENT_TYPES.FLOW]: {method: "listFlowDefinitionViews", label: "Flows"},
    [COMPONENT_TYPES.APEX_CLASS]: {method: "listApexClasses", label: "Apex Classes"},
    [COMPONENT_TYPES.APEX_TRIGGER]: {method: "listApexTriggers", label: "Apex Triggers"},
    [COMPONENT_TYPES.VALIDATION_RULE]: {method: "listValidationRules", label: "Validation Rules"},
    [COMPONENT_TYPES.LAYOUT]: {method: "listLayouts", label: "Layouts"}
  }[type];
}

function objectName(record) {
  return text(record?.EntityDefinition?.QualifiedApiName)
    || (text(record?.TableEnumOrId) && !SALESFORCE_ID.test(record.TableEnumOrId) ? text(record.TableEnumOrId) : null);
}

function normalizeInventoryRecord(type, record, orgId, retrievedAt) {
  let id = text(record?.Id) || text(record?.DurableId) || null;
  let apiName = null;
  let label = null;
  let status = null;
  let active = null;
  let parentObject = objectName(record);
  let metadataFullName = null;

  if (type === COMPONENT_TYPES.CUSTOM_OBJECT) {
    // QualifiedApiName is the real API name (Invoice__c); the Tooling DeveloperName has no suffix (Invoice).
    apiName = text(record?.QualifiedApiName) || text(record?.DeveloperName) || id;
    label = text(record?.MasterLabel) || apiName;
    status = text(record?.DeploymentStatus);
    metadataFullName = apiName;
  } else if (type === COMPONENT_TYPES.CUSTOM_FIELD) {
    // QualifiedApiName is the real API name (Legacy__c); the Tooling DeveloperName has no suffix (Legacy).
    const fieldName = text(record?.QualifiedApiName) || text(record?.DeveloperName) || id;
    apiName = parentObject && fieldName ? `${parentObject}.${fieldName}` : fieldName;
    label = text(record?.MasterLabel) || apiName;
    metadataFullName = apiName;
  } else if (type === COMPONENT_TYPES.FLOW) {
    id = text(record?.DurableId) || id;
    apiName = text(record?.ApiName) || text(record?.DeveloperName) || id;
    label = text(record?.Label) || text(record?.MasterLabel) || apiName;
    status = text(record?.Status) || (record?.IsActive === true ? "Active" : (record?.IsActive === false ? "Inactive" : null));
    active = record?.IsActive === true || normalizeName(status) === "active"
      ? true : (record?.IsActive === false || ["inactive", "draft", "obsolete"].includes(normalizeName(status)) ? false : null);
    metadataFullName = text(record?.MetadataFullName) || apiName;
  } else if (type === COMPONENT_TYPES.VALIDATION_RULE) {
    const name = text(record?.ValidationName) || id;
    apiName = parentObject && name ? `${parentObject}.${name}` : name;
    label = apiName;
    active = typeof record?.Active === "boolean" ? record.Active : null;
    status = active == null ? null : (active ? "Active" : "Inactive");
    metadataFullName = apiName;
  } else {
    apiName = text(record?.Name) || text(record?.DeveloperName) || id;
    label = text(record?.MasterLabel) || apiName;
    status = text(record?.Status);
    // ApexClass Status is a deploy/compile state, not execution evidence.
    // ApexTrigger Status does describe whether the trigger can fire.
    active = type === COMPONENT_TYPES.APEX_TRIGGER && status
      ? normalizeName(status) === "active" : null;
    metadataFullName = type === COMPONENT_TYPES.LAYOUT && parentObject
      ? `${parentObject}-${apiName}` : (type === COMPONENT_TYPES.LAYOUT ? apiName : null);
  }
  if (!apiName) return null;
  const namespace = text(record?.NamespacePrefix);
  if (type === COMPONENT_TYPES.CUSTOM_OBJECT && namespace && !apiName.startsWith(`${namespace}__`)) {
    metadataFullName = `${namespace}__${apiName}`;
  }
  const component = createComponent({
    id,
    type,
    apiName,
    namespace,
    label,
    orgId,
    sourceReference: `Salesforce:${type}:${id || apiName}`,
    retrievedAt
  });
  return Object.freeze({
    kind: "unusedMetadataCandidate",
    component,
    status: status || "Unavailable",
    active,
    parentObject,
    packageState: text(record?.ManageableState) || "Unavailable",
    metadataFullName,
    flowVersionId: text(record?.LatestVersionId) || text(record?.ActiveVersionId),
    inventorySource: inventoryDescriptor(type).label,
    rawIdentity: Object.freeze({lastModifiedDate: text(record?.LastModifiedDate)})
  });
}

/** Salesforce Ids match on their 15-character form (Tooling may return either length). */
function sameId(left, right) {
  if (left === right) return true;
  const id = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;
  return id.test(left) && id.test(right) && left.slice(0, 15) === right.slice(0, 15);
}

function dependencyMatches(component, id, type, name) {
  if (component.id && id && sameId(String(component.id), String(id))) return true;
  if (type && normalizeName(type) !== normalizeName(component.type)) return false;
  const candidateNames = new Set([
    normalizeName(component.apiName), normalizeName(component.qualifiedName),
    normalizeName(component.apiName.split(".").pop())
  ]);
  return candidateNames.has(normalizeName(name));
}

function dependencyEndpoint(record, prefix, orgId, retrievedAt) {
  const isReference = prefix === "Ref";
  const id = text(record?.[`${prefix}MetadataComponentId`]);
  const apiName = text(record?.[`${prefix}MetadataComponentName`]) || id;
  const type = text(record?.[`${prefix}MetadataComponentType`]) || COMPONENT_TYPES.UNKNOWN;
  if (!apiName) return null;
  return createComponent({
    id,
    type,
    apiName,
    namespace: isReference ? text(record?.RefMetadataComponentNamespace) : null,
    orgId,
    sourceReference: `MetadataComponentDependency:${id || apiName}`,
    retrievedAt
  });
}

function buildNativeEvidence(candidate, records, sourceAvailable, retrievedAt) {
  const incoming = [];
  const outgoing = [];
  const evidence = [];
  const relationships = [];
  const seen = new Set();
  if (sourceAvailable) {
    for (const record of records) {
      const sourceMatch = dependencyMatches(candidate.component, record.MetadataComponentId,
        record.MetadataComponentType, record.MetadataComponentName);
      const targetMatch = dependencyMatches(candidate.component, record.RefMetadataComponentId,
        record.RefMetadataComponentType, record.RefMetadataComponentName);
      if (!sourceMatch && !targetMatch) continue;
      const source = sourceMatch ? candidate.component : dependencyEndpoint(record, "", candidate.component.orgId, retrievedAt);
      const target = targetMatch ? candidate.component : dependencyEndpoint(record, "Ref", candidate.component.orgId, retrievedAt);
      if (!source || !target) continue;
      const direction = targetMatch ? "usedBy" : "dependsOn";
      const item = createEvidence({
        id: `unused-native:${direction}:${source.key}:${target.key}`,
        sourceType: EVIDENCE_SOURCE_TYPES.NATIVE_DEPENDENCY,
        sourceComponent: source,
        source: "Salesforce Tooling API: MetadataComponentDependency",
        api: "tooling/query",
        retrievedAt,
        confidence: EVIDENCE_CONFIDENCE.HIGH,
        payload: {direction, source: source.apiName, sourceType: source.type, target: target.apiName, targetType: target.type},
        limitations: "Salesforce's dependency index does not cover every dynamic or external reference."
      });
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      const relationship = createRelationship({
        source,
        target,
        type: RELATIONSHIP_TYPES.NATIVE_DEPENDENCY,
        evidenceId: item.id,
        evidenceSource: item.source,
        confidence: EVIDENCE_CONFIDENCE.HIGH,
        timestamp: retrievedAt
      });
      evidence.push(item);
      relationships.push(relationship);
      (direction === "usedBy" ? incoming : outgoing).push(relationship);
    }
  }
  evidence.push(createEvidence({
    id: `unused-native-summary:${candidate.component.key}:${retrievedAt}`,
    sourceType: EVIDENCE_SOURCE_TYPES.AGGREGATE,
    sourceComponent: candidate.component,
    source: "Salesforce Tooling API: MetadataComponentDependency",
    retrievedAt,
    confidence: sourceAvailable ? EVIDENCE_CONFIDENCE.MEDIUM : EVIDENCE_CONFIDENCE.LOW,
    payload: {available: sourceAvailable, incomingReferences: incoming.length, outgoingDependencies: outgoing.length},
    limitations: sourceAvailable
      ? "No detected native dependency does not prove that a component is unused."
      : "The native dependency source could not be evaluated."
  }));
  return {incoming, outgoing, evidence, relationships};
}

/**
 * Index dependency endpoints once. The former candidate-by-candidate full scan
 * did candidates x dependency-record comparisons and became noticeable in
 * larger orgs even after Salesforce had already returned all data.
 */
function indexDependencyRecords(records) {
  const index = new Map();
  const add = (key, record) => {
    if (!key) return;
    if (!index.has(key)) index.set(key, new Set());
    index.get(key).add(record);
  };
  for (const record of records) {
    for (const prefix of ["MetadataComponent", "RefMetadataComponent"]) {
      const id = text(record?.[`${prefix}Id`]);
      const type = normalizeName(record?.[`${prefix}Type`]);
      const name = normalizeName(record?.[`${prefix}Name`]);
      if (id) add(`id:${id}`, record);
      if (name) add(`name:${type || "*"}:${name}`, record);
    }
  }
  return index;
}

function dependencyRecordsForCandidate(candidate, index) {
  const component = candidate.component;
  const records = new Set();
  const type = normalizeName(component.type);
  const names = new Set([
    normalizeName(component.apiName),
    normalizeName(component.qualifiedName),
    normalizeName(component.apiName.split(".").pop())
  ]);
  const collect = key => index.get(key)?.forEach(record => records.add(record));
  if (component.id) collect(`id:${component.id}`);
  names.forEach(name => {
    collect(`name:${type}:${name}`);
    collect(`name:*:${name}`);
  });
  return [...records];
}

function classify({incomingCount, sourceAvailable, active, mode, detailAvailable = false}) {
  if (incomingCount > 0) {
    return {classification: UNUSED_CLASSIFICATIONS.REFERENCED,
      confidence: EVIDENCE_CONFIDENCE.HIGH,
      reason: `${incomingCount} verified incoming reference${incomingCount === 1 ? " was" : "s were"} detected.`};
  }
  if (active === true) {
    return {classification: UNUSED_CLASSIFICATIONS.LIKELY_USED,
      confidence: EVIDENCE_CONFIDENCE.MEDIUM,
      reason: "Salesforce reports this executable component as active; no incoming reference is required for direct or scheduled execution."};
  }
  if (!sourceAvailable) {
    return {classification: UNUSED_CLASSIFICATIONS.INSUFFICIENT_EVIDENCE,
      confidence: EVIDENCE_CONFIDENCE.LOW,
      reason: "A required dependency evidence source could not be evaluated."};
  }
  if (mode === UNUSED_MODES.DEEP && active === false && detailAvailable) {
    return {classification: UNUSED_CLASSIFICATIONS.LIKELY_UNUSED,
      confidence: EVIDENCE_CONFIDENCE.MEDIUM,
      reason: "No native incoming reference was detected, Salesforce reports the component inactive, and its definition was inspected."};
  }
  return {classification: UNUSED_CLASSIFICATIONS.POSSIBLY_UNUSED,
    confidence: EVIDENCE_CONFIDENCE.LOW,
    reason: "No incoming reference was detected in the evaluated evidence, but important evidence remains unavailable."};
}

function resultForCandidate(candidate, native, context) {
  const decision = classify({
    incomingCount: native.incoming.length,
    sourceAvailable: context.nativeAvailable,
    active: candidate.active,
    mode: context.mode,
    detailAvailable: context.detailAvailable
  });
  const missingEvidence = [
    {source: "Runtime usage", state: "Unavailable"},
    {source: "External integration usage", state: "Unknown"}
  ];
  if (!context.nativeAvailable) missingEvidence.unshift({source: "Native dependency", state: "Unavailable"});
  if (context.mode === UNUSED_MODES.QUICK) {
    missingEvidence.push({source: "Definition/source inspection", state: "Not collected in Quick Scan"});
  } else if (!context.detailAvailable) {
    missingEvidence.push({source: "Definition/source inspection", state: "Pending candidate Deep Analysis"});
  }
  const inventoryEvidence = createEvidence({
    id: `unused-inventory:${candidate.component.key}:${context.analyzedAt}`,
    sourceType: EVIDENCE_SOURCE_TYPES.AGGREGATE,
    sourceComponent: candidate.component,
    source: `Salesforce inventory: ${candidate.inventorySource}`,
    retrievedAt: context.analyzedAt,
    confidence: EVIDENCE_CONFIDENCE.MEDIUM,
    payload: {
      status: candidate.status,
      active: candidate.active,
      parentObject: candidate.parentObject,
      packageState: candidate.packageState
    },
    limitations: "Inventory status and association are identity evidence; they do not prove runtime usage."
  });
  const evidence = [...native.evidence, inventoryEvidence];
  return Object.freeze({
    kind: "unusedMetadataAnalysis",
    id: `unused:${candidate.component.key}:${context.analyzedAt}`,
    componentKey: candidate.component.key,
    candidate,
    classification: decision.classification,
    conclusion: decision.classification,
    confidence: decision.confidence,
    reason: decision.reason,
    evidence: Object.freeze(evidence),
    evidenceIds: Object.freeze(evidence.map(item => item.id)),
    relationships: Object.freeze(native.relationships),
    impact: Object.freeze({dependsOn: native.outgoing,
      usedBy: native.incoming,
      incomplete: !context.nativeAvailable || context.mode === UNUSED_MODES.QUICK}),
    evidenceCounts: Object.freeze({
      nativeDependencies: native.incoming.length,
      flowReferences: native.incoming.filter(item => item.sourceComponent?.type === COMPONENT_TYPES.FLOW).length,
      apexReferences: native.incoming.filter(item => [COMPONENT_TYPES.APEX_CLASS, COMPONENT_TYPES.APEX_TRIGGER].includes(item.sourceComponent?.type)).length,
      validationReferences: native.incoming.filter(item => item.sourceComponent?.type === COMPONENT_TYPES.VALIDATION_RULE).length,
      layoutReferences: native.incoming.filter(item => item.sourceComponent?.type === COMPONENT_TYPES.LAYOUT).length
    }),
    missingEvidence: Object.freeze(missingEvidence),
    limitations: Object.freeze([EXTERNAL_LIMITATION, RUNTIME_LIMITATION]),
    mode: context.mode,
    analyzedAt: context.analyzedAt,
    generatedAt: context.analyzedAt,
    freshness: "live"
  });
}

function extractDetailReferences(candidate, detail) {
  const references = [];
  const add = (type, apiName, sourcePath) => {
    if (!apiName || references.some(item => item.type === type && item.apiName === apiName)) return;
    references.push({type, apiName, sourcePath});
  };
  if (!detail) return references;
  if (candidate.component.type === COMPONENT_TYPES.FLOW && detail.Metadata) {
    try {
      const definition = {ApiName: candidate.component.apiName, Label: candidate.component.label};
      const model = parseFlowMetadata({flowVersion: detail, definition, orgId: candidate.component.orgId});
      model.references.objects.forEach(name => add(COMPONENT_TYPES.CUSTOM_OBJECT, name, "Flow metadata"));
      model.references.fields.forEach(name => add(COMPONENT_TYPES.CUSTOM_FIELD, name, "Flow metadata"));
      model.references.apexActions.forEach(name => add(COMPONENT_TYPES.APEX_CLASS, name, "Flow action"));
      model.references.subflows.forEach(name => add(COMPONENT_TYPES.FLOW, name, "Flow subflow"));
    } catch {
      // The caller records the malformed/unavailable detail as missing evidence.
    }
    return references;
  }
  const metadata = detail.Metadata || detail;
  const body = text(detail.Body) || text(metadata.errorConditionFormula) || text(metadata.formula) || "";
  for (const match of body.matchAll(/\b([A-Za-z_][\w]*\.(?:[A-Za-z_][\w]*__c|[A-Z][A-Za-z0-9_]*))\b/g)) {
    add(COMPONENT_TYPES.CUSTOM_FIELD, match[1], "Static source token");
  }
  const visit = value => {
    if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === "object") {
      if (text(value.field)) add(COMPONENT_TYPES.CUSTOM_FIELD, value.field, "Metadata field entry");
      if (text(value.referenceTo)) add(COMPONENT_TYPES.CUSTOM_OBJECT, value.referenceTo, "Metadata referenceTo");
      Object.values(value).forEach(visit);
    }
  };
  visit(metadata);
  return references;
}

function hasInspectableDetail(candidate, detail) {
  if (!detail || typeof detail !== "object") return false;
  if (candidate.component.type === COMPONENT_TYPES.FLOW) {
    if (!detail.Metadata || typeof detail.Metadata !== "object") return false;
    try {
      parseFlowMetadata({flowVersion: detail,
        definition: {ApiName: candidate.component.apiName, Label: candidate.component.label},
        orgId: candidate.component.orgId});
      return true;
    } catch {
      return false;
    }
  }
  if ([COMPONENT_TYPES.APEX_CLASS, COMPONENT_TYPES.APEX_TRIGGER].includes(candidate.component.type)) {
    return typeof detail.Body === "string";
  }
  return Boolean(detail.Metadata && typeof detail.Metadata === "object") || Boolean(text(detail.fullName));
}

/** Main feature service. */
export class UnusedMetadataService {
  constructor({capabilities, orgId = null, cacheStore = new CacheStore(), repository = null,
    cacheMaxAgeMs = 5 * 60_000, now = () => Date.now()} = {}) {
    if (!capabilities) throw new TypeError("UnusedMetadataService requires shared capabilities");
    this.capabilities = capabilities;
    this.orgId = orgId;
    this.cacheStore = cacheStore;
    this.repository = repository;
    this.cacheMaxAgeMs = cacheMaxAgeMs;
    this.now = now;
  }

  async scan({mode = UNUSED_MODES.QUICK, forceRefresh = false, signal = null, onProgress = null} = {}) {
    if (!Object.values(UNUSED_MODES).includes(mode)) throw new TypeError("Unsupported analysis mode");
    const key = `likely-unused:${this.orgId || "current-org"}:${mode}`;
    const cached = await this.cacheStore.read(key, {maxAgeMs: this.cacheMaxAgeMs, now: this.now()});
    if (!forceRefresh && cached.state === CACHE_STATES.FRESH) {
      return {...cached.entry.data, cacheState: CACHE_STATES.FRESH, freshness: "fresh"};
    }
    throwIfCancelled(signal);
    const analyzedAt = this.now();
    const descriptors = UNUSED_SUPPORTED_TYPES.map(type => ({type, ...inventoryDescriptor(type)}));
    // Native dependencies are independent of the inventories. Starting this
    // request now removes a complete Salesforce round trip from Quick Scan.
    const dependencyPromise = Promise.resolve().then(() => this.capabilities.listMetadataDependencies({
      componentTypes: UNUSED_SUPPORTED_TYPES, forceRefresh, signal
    })).then(value => ({status: "fulfilled", value}), reason => ({status: "rejected", reason}));
    const settled = await Promise.allSettled(descriptors.map(({method}) => {
      if (typeof this.capabilities[method] !== "function") throw new Error(`Capability unavailable: ${method}`);
      return this.capabilities[method]({forceRefresh, signal});
    }));
    const sourceStates = {};
    const candidates = [];
    settled.forEach((outcome, index) => {
      const descriptor = descriptors[index];
      if (outcome.status === "fulfilled") {
        const normalized = (outcome.value?.records || [])
          .map(record => normalizeInventoryRecord(descriptor.type, record, this.orgId, analyzedAt)).filter(Boolean);
        candidates.push(...normalized);
        sourceStates[descriptor.type] = {state: "available", count: normalized.length, source: descriptor.label};
      } else {
        sourceStates[descriptor.type] = {state: "unavailable",
          count: 0,
          source: descriptor.label,
          error: sourceError(outcome.reason)};
      }
      onProgress?.({stage: "inventory", completed: index + 1, total: descriptors.length, candidates: candidates.length});
    });
    const inventoryFailure = settled.find(item => item.status === "rejected");
    if (inventoryFailure && cached.entry?.data) {
      return {...cached.entry.data,
        cacheState: CACHE_STATES.STALE,
        freshness: CACHE_STATES.STALE,
        refreshError: sourceError(inventoryFailure.reason)};
    }
    if (!candidates.length && settled.every(item => item.status === "rejected")) {
      throw settled.find(item => item.status === "rejected").reason;
    }
    throwIfCancelled(signal);
    let dependencyRecords = [];
    let dependencyError = null;
    const dependencyOutcome = await dependencyPromise;
    if (dependencyOutcome.status === "fulfilled") {
      dependencyRecords = dependencyOutcome.value?.records || [];
    } else {
      dependencyError = sourceError(dependencyOutcome.reason);
    }
    if (dependencyError && cached.entry?.data) {
      return {...cached.entry.data,
        cacheState: CACHE_STATES.STALE,
        freshness: CACHE_STATES.STALE,
        refreshError: dependencyError};
    }
    const nativeAvailable = !dependencyError;
    const dependencyIndex = indexDependencyRecords(dependencyRecords);
    const results = [];
    const allRelationships = [];
    const allEvidence = [];
    for (let index = 0; index < candidates.length; index += 1) {
      throwIfCancelled(signal);
      const relevantDependencies = dependencyRecordsForCandidate(candidates[index], dependencyIndex);
      const native = buildNativeEvidence(candidates[index], relevantDependencies, nativeAvailable, analyzedAt);
      const result = resultForCandidate(candidates[index], native, {mode, nativeAvailable, analyzedAt, detailAvailable: false});
      results.push(result);
      allRelationships.push(...result.relationships);
      allEvidence.push(...result.evidence);
      if (index % 25 === 0 || index === candidates.length - 1) {
        onProgress?.({stage: "classify", completed: index + 1, total: candidates.length, candidates: candidates.length});
        await Promise.resolve();
      }
    }
    const previousSnapshot = this.repository ? await this.repository.getSnapshot(`likely-unused:${this.orgId || "current-org"}`) : null;
    const currentKeys = results.map(result => result.componentKey);
    const previousKeys = new Set(previousSnapshot?.componentKeys || []);
    const comparison = {
      added: currentKeys.filter(item => !previousKeys.has(item)),
      removed: (previousSnapshot?.componentKeys || []).filter(item => !currentKeys.includes(item)),
      historicalObservationBegan: previousSnapshot?.historicalObservationBegan || analyzedAt
    };
    const response = {
      mode,
      results,
      analyzedAt,
      retrievedAt: analyzedAt,
      freshness: "live",
      cacheState: "network",
      sourceStates,
      dependencyState: nativeAvailable ? {state: "available", count: dependencyRecords.length}
      : {state: "unavailable", error: dependencyError},
      comparison,
      limitations: [EXTERNAL_LIMITATION, RUNTIME_LIMITATION]
    };
    await this.cacheStore.set(key, makeCacheEntry(response, {now: analyzedAt,
      orgId: this.orgId,
      source: "Live Salesforce metadata inventories and MetadataComponentDependency"}));
    onProgress?.({stage: "persist", completed: 0, total: 1, candidates: candidates.length});
    await this.persist(response, allRelationships, allEvidence);
    onProgress?.({stage: "persist", completed: 1, total: 1, candidates: candidates.length});
    return response;
  }

  /**
   * Reuse the same cautious classification engine for one already-selected
   * component. Metadata 360 uses this path so it never launches a full-org
   * cleanup scan merely to populate the Usage tab.
   */
  async analyzeComponent(componentInfo, {forceRefresh = false, signal = null} = {}) {
    const component = componentInfo?.component || componentInfo;
    if (!component || !UNUSED_SUPPORTED_TYPES.includes(component.type)) {
      throw new TypeError("The selected component type is not supported by Likely Unused Metadata");
    }
    throwIfCancelled(signal);
    const analyzedAt = this.now();
    const candidate = Object.freeze({
      kind: "unusedMetadataCandidate",
      component,
      status: componentInfo?.status || component.metadata?.status || "Unavailable",
      active: typeof componentInfo?.active === "boolean" ? componentInfo.active : null,
      parentObject: componentInfo?.parentObject || component.metadata?.parentObject || null,
      packageState: componentInfo?.packageState || component.metadata?.packageState || "Unavailable",
      metadataFullName: componentInfo?.metadataFullName || component.qualifiedName,
      flowVersionId: componentInfo?.flowVersionId || component.metadata?.latestVersionId || null,
      inventorySource: componentInfo?.inventorySource || "Metadata 360 scoped search",
      rawIdentity: Object.freeze({lastModifiedDate: componentInfo?.lastModifiedDate || null})
    });
    let records = [];
    let nativeAvailable = true;
    let nativeError = null;
    if (component.id && SALESFORCE_ID.test(component.id) && typeof this.capabilities.getDependencies === "function") {
      const settled = await Promise.allSettled([
        this.capabilities.getDependencies(component.id, {direction: "dependsOn", forceRefresh, signal}),
        this.capabilities.getDependencies(component.id, {direction: "usedBy", forceRefresh, signal})
      ]);
      records = settled.flatMap(item => item.status === "fulfilled" ? (item.value?.records || []) : []);
      const failure = settled.find(item => item.status === "rejected");
      if (failure) {
        nativeAvailable = false;
        nativeError = sourceError(failure.reason);
      }
    } else {
      nativeAvailable = false;
      nativeError = {category: ERROR_CATEGORIES.UNSUPPORTED_CAPABILITY,
        message: "No Salesforce durable ID was available for dependency evidence."};
    }
    const native = buildNativeEvidence(candidate, records, nativeAvailable, analyzedAt);
    return Object.freeze({...resultForCandidate(candidate, native, {
      mode: UNUSED_MODES.QUICK,
      nativeAvailable,
      analyzedAt,
      detailAvailable: false
    }),
    nativeError});
  }

  async deepAnalyze(result, {forceRefresh = true, signal = null, onProgress = null} = {}) {
    if (!result?.candidate?.component) throw new TypeError("A candidate analysis result is required");
    const candidate = result.candidate;
    throwIfCancelled(signal);
    onProgress?.({stage: "deep", completed: 0, total: 3});
    let records = [];
    let nativeAvailable = true;
    let nativeError = null;
    if (candidate.component.id && SALESFORCE_ID.test(candidate.component.id)
      && typeof this.capabilities.getDependencies === "function") {
      const settled = await Promise.allSettled([
        this.capabilities.getDependencies(candidate.component.id, {direction: "dependsOn", forceRefresh, signal}),
        this.capabilities.getDependencies(candidate.component.id, {direction: "usedBy", forceRefresh, signal})
      ]);
      records = settled.flatMap(item => item.status === "fulfilled" ? (item.value?.records || []) : []);
      const failure = settled.find(item => item.status === "rejected");
      if (failure) {
        nativeAvailable = false;
        nativeError = sourceError(failure.reason);
      }
    } else {
      nativeAvailable = false;
      nativeError = {category: ERROR_CATEGORIES.UNSUPPORTED_CAPABILITY, message: "No Salesforce durable ID was available."};
    }
    onProgress?.({stage: "deep", completed: 1, total: 3});
    throwIfCancelled(signal);
    let detail = null;
    let detailError = null;
    if (typeof this.capabilities.getUnusedMetadataDetail === "function") {
      try {
        detail = await this.capabilities.getUnusedMetadataDetail({
          type: candidate.component.type,
          id: candidate.component.id,
          apiName: candidate.component.apiName,
          flowVersionId: candidate.flowVersionId,
          metadataFullName: candidate.metadataFullName,
          forceRefresh,
          signal
        });
      } catch (error) {
        detailError = sourceError(error);
      }
    }
    onProgress?.({stage: "deep", completed: 2, total: 3});
    const analyzedAt = this.now();
    const native = buildNativeEvidence(candidate, records, nativeAvailable, analyzedAt);
    const staticReferences = extractDetailReferences(candidate, detail);
    const detailAvailable = hasInspectableDetail(candidate, detail);
    for (const reference of staticReferences) {
      const target = createComponent({type: reference.type,
        apiName: reference.apiName,
        orgId: this.orgId,
        sourceReference: reference.sourcePath,
        retrievedAt: analyzedAt});
      const evidence = createEvidence({
        id: `unused-static:${candidate.component.key}:${target.key}:${analyzedAt}`,
        sourceType: EVIDENCE_SOURCE_TYPES.STATIC_REFERENCE,
        sourceComponent: candidate.component,
        source: reference.sourcePath,
        retrievedAt: analyzedAt,
        confidence: EVIDENCE_CONFIDENCE.MEDIUM,
        payload: {direction: "dependsOn", target: target.apiName, targetType: target.type},
        limitations: "Static extraction does not resolve dynamic references or implement a complete Apex compiler."
      });
      native.evidence.push(evidence);
      native.relationships.push(createRelationship({source: candidate.component,
        target,
        type: RELATIONSHIP_TYPES.STATIC_REFERENCE,
        evidenceId: evidence.id,
        evidenceSource: evidence.source,
        confidence: EVIDENCE_CONFIDENCE.MEDIUM,
        timestamp: analyzedAt}));
    }
    native.outgoing = native.relationships.filter(item => item.source === candidate.component.key);
    const deep = resultForCandidate(candidate, native, {
      mode: UNUSED_MODES.DEEP, nativeAvailable, analyzedAt, detailAvailable
    });
    const missingEvidence = deep.missingEvidence
      .filter(item => item.source !== "Definition/source inspection");
    if (!detailAvailable) missingEvidence.push({source: "Definition/source inspection", state: "Unavailable", error: detailError});
    const sourceDetail = detailAvailable
      ? {state: "available", referenceCount: staticReferences.length}
      : {state: "unavailable", error: detailError};
    const detailEvidence = detailAvailable ? createEvidence({
      id: `unused-detail-inspection:${candidate.component.key}:${analyzedAt}`,
      sourceType: EVIDENCE_SOURCE_TYPES.AGGREGATE,
      sourceComponent: candidate.component,
      source: candidate.component.type === COMPONENT_TYPES.FLOW
        ? "Shared Flow Intelligence parser" : "Selected Salesforce metadata detail",
      retrievedAt: analyzedAt,
      confidence: EVIDENCE_CONFIDENCE.MEDIUM,
      payload: {definitionInspected: true, referencesDetected: staticReferences.length},
      limitations: candidate.component.type === COMPONENT_TYPES.FLOW
        ? "Flow parsing covers locally available definition metadata; protected or dynamic behavior may remain unavailable."
        : "Static inspection is deliberately narrow and does not provide runtime or external usage evidence."
    }) : null;
    const evidence = detailEvidence ? [...deep.evidence, detailEvidence] : [...deep.evidence];
    const completed = Object.freeze({...deep,
      missingEvidence: Object.freeze(missingEvidence),
      evidence: Object.freeze(evidence),
      evidenceIds: Object.freeze(evidence.map(item => item.id)),
      sourceDetail,
      impact: Object.freeze({...deep.impact,
        dependsOn: native.outgoing,
        incomplete: !nativeAvailable || !detailAvailable}),
      detailError,
      nativeError
    });
    onProgress?.({stage: "deep", completed: 3, total: 3});
    await this.persist({results: [completed], analyzedAt}, completed.relationships, completed.evidence);
    return completed;
  }

  async persist(response, relationships = [], evidence = []) {
    if (!this.repository) return;
    const results = response.results || [];
    const components = results.map(result => result.candidate.component);
    const analysisResults = results.map(result => ({
      id: `likely-unused:${result.componentKey}`,
      componentKey: result.componentKey,
      conclusion: result.classification,
      confidence: result.confidence,
      evidenceIds: result.evidenceIds,
      generatedAt: result.analyzedAt,
      limitations: result.limitations
    }));
    // Each collection is validated by the repository and committed with one
    // transaction/bounds pass. This replaces thousands of per-record scans.
    await Promise.all([
      this.repository.putComponents(components),
      this.repository.putAnalysisResults(analysisResults),
      this.repository.putRelationships(relationships),
      this.repository.putEvidenceBatch(evidence)
    ]);
    if (results.length > 1) {
      const id = `likely-unused:${this.orgId || "current-org"}`;
      const previous = await this.repository.getSnapshot(id);
      await this.repository.putSnapshot({
        id,
        scope: `LikelyUnusedMetadata:${this.orgId || "current-org"}`,
        retrievedAt: response.analyzedAt,
        historicalObservationBegan: previous?.historicalObservationBegan || response.analyzedAt,
        componentKeys: results.map(item => item.componentKey),
        relationshipIds: relationships.map(item => item.id),
        evidenceIds: evidence.map(item => item.id)
      });
    }
  }
}

export function summarizeUnusedResults(results = []) {
  const summary = {analyzed: results.length};
  Object.values(UNUSED_CLASSIFICATIONS).forEach(value => { summary[value] = 0; });
  results.forEach(result => { summary[result.classification] = (summary[result.classification] || 0) + 1; });
  return summary;
}

export {EXTERNAL_LIMITATION, RUNTIME_LIMITATION, extractDetailReferences, buildNativeEvidence};
