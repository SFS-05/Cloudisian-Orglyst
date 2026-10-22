/**
 * Metadata 360 orchestration.
 *
 * Import-pure and transport-free: Salesforce access is injected through the
 * shared capability layer. Permission and usage work is delegated to the
 * existing feature services rather than reimplemented here.
 */
import {COMPONENT_TYPES, createComponent} from "./component-model.js";
import {createEvidence, EVIDENCE_CONFIDENCE, EVIDENCE_SOURCE_TYPES} from "./evidence-model.js";
import {CacheStore, CACHE_STATES, makeCacheEntry} from "./cache.js";
import {PERMISSION_MODES} from "./permission-analysis-service.js";
import {UNUSED_SUPPORTED_TYPES, buildNativeEvidence} from "./unused-metadata-service.js";

export const METADATA_360_TYPES = Object.freeze([
  COMPONENT_TYPES.FLOW,
  COMPONENT_TYPES.APEX_CLASS,
  COMPONENT_TYPES.APEX_TRIGGER,
  COMPONENT_TYPES.CUSTOM_OBJECT,
  COMPONENT_TYPES.CUSTOM_FIELD,
  COMPONENT_TYPES.VALIDATION_RULE,
  COMPONENT_TYPES.LAYOUT,
  COMPONENT_TYPES.PERMISSION_SET,
  COMPONENT_TYPES.PROFILE,
  COMPONENT_TYPES.USER,
  COMPONENT_TYPES.RECORD_TYPE,
  COMPONENT_TYPES.LIGHTNING_WEB_COMPONENT,
  COMPONENT_TYPES.AURA_COMPONENT,
  COMPONENT_TYPES.EMAIL_TEMPLATE,
  COMPONENT_TYPES.CUSTOM_LABEL,
  COMPONENT_TYPES.STATIC_RESOURCE
]);

export const METADATA_360_TYPE_LABELS = Object.freeze({
  Flow: "Flow",
  ApexClass: "Apex Class",
  ApexTrigger: "Apex Trigger",
  CustomObject: "Custom Object",
  CustomField: "Custom Field",
  ValidationRule: "Validation Rule",
  Layout: "Layout",
  PermissionSet: "Permission Set",
  Profile: "Profile",
  User: "User",
  RecordType: "Record Type",
  LightningWebComponent: "Lightning Web Component",
  AuraComponent: "Aura Component",
  EmailTemplate: "Email Template",
  CustomLabel: "Custom Label",
  StaticResource: "Static Resource"
});

export const METADATA_360_UNSUPPORTED_TYPES = Object.freeze({
  CustomMetadata: "Custom Metadata types and records require separate type discovery and record-query semantics.",
  WorkflowRule: "The current shared capability layer has no reliable scoped Workflow Rule search.",
  ProcessBuilder: "Process Builder definitions are represented through Flow when Salesforce exposes them.",
  NamedCredential: "The available APIs do not expose a consistent, permission-safe scoped contract across supported org versions.",
  ConnectedApp: "Connected App visibility and fields vary by administrative permission and API surface."
});

const SALESFORCE_ID = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;
const AUTOMATION_TYPES = new Set([
  COMPONENT_TYPES.FLOW, COMPONENT_TYPES.APEX_CLASS, COMPONENT_TYPES.APEX_TRIGGER, COMPONENT_TYPES.VALIDATION_RULE,
  "WorkflowRule"
]);
export const METADATA_360_RELATIONSHIP_LIMIT = 200;

function text(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function errorSummary(error) {
  return {category: error?.category || error?.name || "unknown",
    message: error?.message || "Salesforce source unavailable"};
}

function parentObject(record, type) {
  const entity = text(record?.EntityDefinition?.QualifiedApiName);
  if (type === COMPONENT_TYPES.CUSTOM_FIELD && !entity) {
    // "Account.Industry" or "Account.00N..."; a custom object's fields start with its Id, which is not a name.
    const prefix = text(record?.DurableId)?.split(".")[0];
    if (prefix && text(record?.DurableId).includes(".") && !SALESFORCE_ID.test(prefix)) return prefix;
  }
  return entity || text(record?.SobjectType)
    || (text(record?.TableEnumOrId) && !SALESFORCE_ID.test(record.TableEnumOrId) ? text(record.TableEnumOrId) : null);
}

/** A custom field's own Id inside a FieldDefinition DurableId ("Account.00N..." or "01I....00N..."). */
const CUSTOM_FIELD_ID = /^00N[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?$/;

function identity(record, type) {
  const parent = parentObject(record, type);
  if (type === COMPONENT_TYPES.FLOW) {
    return {id: text(record.DurableId) || text(record.Id),
      apiName: text(record.ApiName) || text(record.DeveloperName),
      label: text(record.Label) || text(record.MasterLabel)};
  }
  if (type === COMPONENT_TYPES.CUSTOM_OBJECT) {
    return {id: text(record.DurableId),
      apiName: text(record.QualifiedApiName),
      label: text(record.Label)};
  }
  if (type === COMPONENT_TYPES.CUSTOM_FIELD) {
    // Object.Field is the name every feature uses (Permission Analysis, links); the custom field's
    // own Id (00N...) is what Salesforce's dependency index knows it by.
    const durable = text(record.DurableId);
    const apiName = parent && text(record.QualifiedApiName) ? `${parent}.${record.QualifiedApiName}`
      : (durable || text(record.QualifiedApiName));
    const fieldId = durable?.split(".").pop();
    return {id: fieldId && CUSTOM_FIELD_ID.test(fieldId) ? fieldId : durable, apiName, label: text(record.Label) || apiName};
  }
  if (type === COMPONENT_TYPES.VALIDATION_RULE) {
    const name = text(record.ValidationName);
    return {id: text(record.Id), apiName: parent && name ? `${parent}.${name}` : name, label: name};
  }
  if (type === COMPONENT_TYPES.LAYOUT) {
    const name = text(record.Name);
    return {id: text(record.Id), apiName: parent && name ? `${parent}-${name}` : name, label: name};
  }
  if (type === COMPONENT_TYPES.USER) {
    return {id: text(record.Id),
      apiName: text(record.Username) || text(record.Id),
      label: text(record.Name) || text(record.Username)};
  }
  if (type === COMPONENT_TYPES.RECORD_TYPE) {
    return {id: text(record.Id),
      apiName: parent && text(record.DeveloperName) ? `${parent}.${record.DeveloperName}` : text(record.DeveloperName),
      label: text(record.Name) || text(record.DeveloperName)};
  }
  return {id: text(record.Id),
    apiName: text(record.Name) || text(record.DeveloperName),
    label: text(record.Label) || text(record.MasterLabel) || text(record.Name) || text(record.DeveloperName)};
}

export function normalizeMetadata360SearchRecord(record, type, {orgId = null, source = "Salesforce API",
  retrievedAt = Date.now()} = {}) {
  if (!METADATA_360_TYPES.includes(type)) throw new TypeError(`Unsupported Metadata 360 type: ${String(type)}`);
  const item = identity(record || {}, type);
  if (!item.apiName && !item.id) return null;
  const parent = parentObject(record, type);
  const status = text(record.Status) || (typeof record.IsActive === "boolean" ? (record.IsActive ? "Active" : "Inactive")
    : (typeof record.Active === "boolean" ? (record.Active ? "Active" : "Inactive") : null));
  const active = typeof record.IsActive === "boolean" ? record.IsActive
    : (typeof record.Active === "boolean" ? record.Active : (status ? status.toLocaleLowerCase() === "active" : null));
  const metadata = Object.freeze({
    status,
    active,
    parentObject: parent,
    packageState: text(record.ManageableState),
    processType: text(record.ProcessType),
    triggerType: text(record.TriggerType),
    triggerObject: text(record.TriggerObjectOrEventLabel),
    version: record.VersionNumber ?? null,
    latestVersionId: text(record.LatestVersionId),
    activeVersionId: text(record.ActiveVersionId),
    lastModifiedDate: text(record.LastModifiedDate),
    contentType: text(record.ContentType),
    cacheControl: text(record.CacheControl),
    profileId: text(record.ProfileId),
    profileName: text(record.Profile?.Name),
    isOwnedByProfile: typeof record.IsOwnedByProfile === "boolean" ? record.IsOwnedByProfile : null,
    isTemplate: typeof record.IsTemplate === "boolean" ? record.IsTemplate : null,
    source
  });
  const component = createComponent({id: item.id,
    type,
    apiName: item.apiName || item.id,
    namespace: text(record.NamespacePrefix),
    label: item.label || item.apiName || item.id,
    orgId,
    metadata,
    sourceReference: `${source}:${type}:${item.id || item.apiName}`,
    retrievedAt});
  return Object.freeze({component,
    // Object inventory rows have no active/inactive status; don't label them unavailable.
    status: status || (type === COMPONENT_TYPES.CUSTOM_OBJECT ? null : "Unavailable"),
    active,
    parentObject: parent,
    packageState: metadata.packageState || (component.namespace ? "Managed/Namespaced" : "Unavailable"),
    metadataFullName: component.qualifiedName,
    flowVersionId: metadata.latestVersionId || metadata.activeVersionId,
    lastModifiedDate: metadata.lastModifiedDate,
    inventorySource: `Metadata 360 scoped ${source}`});
}

/**
 * The search result a link means: an exact Id, API name, label or Object.Name
 * match, or the only result. Shared by Metadata 360 deep links and Org Explorer 360.
 */
export function findMetadata360Match(results, query) {
  const wanted = String(query || "").trim().toLowerCase();
  if (!wanted) return null;
  const names = item => {
    const component = item.component || {};
    const parent = item.parentObject || component.metadata?.parentObject;
    return [component.id, component.apiName, component.label, parent && component.apiName ? `${parent}.${component.apiName}` : null]
      .filter(Boolean).map(name => String(name).toLowerCase());
  };
  const list = results || [];
  return list.find(item => names(item).includes(wanted)) || (list.length === 1 ? list[0] : null);
}

export function describeMetadata360Component(item) {
  const component = item.component;
  const parent = item.parentObject;
  const statements = {
    Flow: `This is${item.active === true ? " an active" : " a"} ${component.metadata?.processType || "Salesforce"} Flow.`,
    ApexClass: "This is an Apex class exposed by the Salesforce Tooling API.",
    ApexTrigger: `This is an Apex trigger${parent ? ` associated with ${parent}` : ""}.`,
    CustomObject: "This is a Salesforce object definition.",
    CustomField: `This is a field${parent ? ` on ${parent}` : ""}.`,
    ValidationRule: `This is a validation rule${parent ? ` on ${parent}` : ""}.`,
    Layout: `This is a page layout${parent ? ` for ${parent}` : ""}.`,
    PermissionSet: component.metadata?.isOwnedByProfile ? "This is a profile-backed permission model." : "This is a Permission Set.",
    Profile: "This is a Salesforce Profile.",
    User: "This is a Salesforce user identity visible to the authenticated session.",
    RecordType: `This is a record type${parent ? ` for ${parent}` : ""}.`,
    LightningWebComponent: "This is a Lightning Web Component bundle.",
    AuraComponent: "This is an Aura component bundle.",
    EmailTemplate: "This is a Salesforce email template.",
    CustomLabel: "This is a Salesforce custom label.",
    StaticResource: "This is a Salesforce static resource."
  };
  return statements[component.type] || "This is a Salesforce metadata component.";
}

export function calculateMetadata360Impact({usedBy = [], usedByCount = usedBy.length,
  dependencyState = "available", evidenceId = null} = {}) {
  if (dependencyState !== "available") {
    return Object.freeze({level: "Unknown",
      reason: "Impact cannot be calculated because dependency evidence is incomplete.",
      evidenceIds: evidenceId ? [evidenceId] : []});
  }
  const count = usedByCount;
  const automationCount = usedBy.filter(item => AUTOMATION_TYPES.has(item.sourceComponent?.type)).length;
  const level = count >= 20 || automationCount >= 10 ? "Critical"
    : (count >= 10 || automationCount >= 5 ? "High" : (count >= 3 || automationCount >= 1 ? "Medium" : "Low"));
  return Object.freeze({level,
    reason: count
      ? `${count} verified component reference${count === 1 ? "" : "s"} were detected${automationCount ? `, including ${automationCount} automation reference${automationCount === 1 ? "" : "s"}` : ""}.`
      : "No incoming dependency was detected in the available Salesforce dependency index.",
    evidenceIds: evidenceId ? [evidenceId] : [],
    confirmedReferences: count,
    automationReferences: automationCount,
    limitation: "Salesforce's dependency index does not cover every dynamic, runtime, package, or external reference."
  });
}

function riskSignals(item, impact, dependencies, evidenceId) {
  const risks = [];
  const add = (level, title, reason) => risks.push(Object.freeze({level,
    title,
    reason,
    evidenceIds: evidenceId ? [evidenceId] : []}));
  if (impact.level === "Critical" || impact.level === "High") add(impact.level, "High dependency reach", impact.reason);
  if ((impact.automationReferences || 0) > 0) {
    add("Medium", "Referenced by automation",
      `${impact.automationReferences} verified automation reference${impact.automationReferences === 1 ? " was" : "s were"} detected.`);
  }
  if (item.active === false) add("Low", "Inactive component", "Salesforce reports this component as inactive.");
  if (dependencies.state !== "available") {
    add("Unknown", "Incomplete dependency evidence",
      "One or more dependency directions could not be retrieved.");
  }
  return Object.freeze(risks);
}

async function boundedMap(items, concurrency, worker) {
  const output = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({length: Math.min(concurrency, items.length)}, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      output[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return output;
}

export class Metadata360Service {
  constructor({capabilities, permissionService = null, unusedService = null, orgId = null,
    cacheStore = new CacheStore(), cacheMaxAgeMs = 3 * 60_000, now = () => Date.now()} = {}) {
    if (!capabilities) throw new TypeError("Metadata360Service requires shared capabilities");
    this.capabilities = capabilities;
    this.permissionService = permissionService;
    this.unusedService = unusedService;
    this.orgId = orgId;
    this.cacheStore = cacheStore;
    this.cacheMaxAgeMs = cacheMaxAgeMs;
    this.now = now;
  }

  async search(term, {type = COMPONENT_TYPES.FLOW, limit = 25, signal = null, forceRefresh = false,
    excludeStandardObjects = false} = {}) {
    const query = String(term || "").trim();
    if (!query || query.length > 255) throw new TypeError("Search must contain between 1 and 255 characters");
    const types = type === "All" ? METADATA_360_TYPES : [type];
    if (types.some(item => !METADATA_360_TYPES.includes(item))) throw new TypeError("Unsupported component type filter");
    const key = `metadata-360:search:${this.orgId || "current-org"}:${type}:${query.toLocaleLowerCase()}:${limit}`
      + (excludeStandardObjects ? ":custom-objects-only" : "");
    const cached = await this.cacheStore.read(key, {maxAgeMs: this.cacheMaxAgeMs, now: this.now()});
    if (!forceRefresh && cached.state === CACHE_STATES.FRESH) return {...cached.entry.data, cacheState: CACHE_STATES.FRESH};
    const states = {};
    const settled = await boundedMap(types, 3, async currentType => {
      if (signal?.aborted) throw new Error("Search cancelled");
      try {
        const response = await this.capabilities.searchMetadataComponents(currentType, query, {limit, signal, forceRefresh});
        const records = currentType === COMPONENT_TYPES.CUSTOM_OBJECT && excludeStandardObjects
          ? (response.records || []).filter(record => SALESFORCE_ID.test(text(record.DurableId) || ""))
          : response.records || [];
        states[currentType] = {state: "available",
          source: response.source || "Salesforce API",
          returnedCount: records.length,
          truncated: response.totalSize > records.length};
        return records.map(record => normalizeMetadata360SearchRecord(record, currentType, {
          orgId: this.orgId, source: response.source || "Salesforce API", retrievedAt: this.now()})).filter(Boolean);
      } catch (error) {
        if (signal?.aborted) throw error;
        states[currentType] = {state: "unavailable", error: errorSummary(error)};
        return [];
      }
    });
    if (signal?.aborted) throw new Error("Search cancelled");
    const uniqueResults = [...new Map(settled.flat().map(item => [item.component.key, item])).values()];
    const results = uniqueResults.sort((left, right) => String(left.component.label || left.component.apiName)
      .localeCompare(String(right.component.label || right.component.apiName))).slice(0, limit);
    if (!results.length && Object.values(states).every(state => state.state === "unavailable")) {
      throw new Error("Salesforce could not search the selected metadata source.");
    }
    const response = {query, type, results, sourceStates: states, retrievedAt: this.now(), cacheState: "network"};
    await this.cacheStore.set(key, makeCacheEntry(response, {now: response.retrievedAt,
      orgId: this.orgId,
      source: "Metadata 360 scoped search"}));
    return response;
  }

  async loadProfile(item, {forceRefresh = false, signal = null} = {}) {
    if (!item?.component) throw new TypeError("A selected Metadata 360 component is required");
    const key = `metadata-360:profile:${item.component.key}`;
    const cached = await this.cacheStore.read(key, {maxAgeMs: this.cacheMaxAgeMs, now: this.now()});
    if (!forceRefresh && cached.state === CACHE_STATES.FRESH) return {...cached.entry.data, cacheState: CACHE_STATES.FRESH};
    const retrievedAt = this.now();
    const inventoryEvidence = createEvidence({
      id: `metadata-360-inventory:${item.component.key}:${retrievedAt}`,
      sourceType: EVIDENCE_SOURCE_TYPES.API_QUERY,
      sourceComponent: item.component,
      source: item.inventorySource,
      api: item.component.metadata?.source || null,
      retrievedAt,
      confidence: EVIDENCE_CONFIDENCE.HIGH,
      payload: {type: item.component.type,
        apiName: item.component.apiName,
        label: item.component.label,
        status: item.status,
        parentObject: item.parentObject,
        packageState: item.packageState},
      limitations: "Scoped search provides component identity and lightweight metadata, not complete source metadata."
    });
    let dependencyRecords = [];
    let dependencyCounts = {dependsOn: 0, usedBy: 0};
    const sourceStates = {inventory: {state: "available", source: item.inventorySource}};
    if (item.component.id && SALESFORCE_ID.test(item.component.id)) {
      const settled = await Promise.allSettled([
        this.capabilities.getDependencies(item.component.id, {direction: "dependsOn", forceRefresh, signal}),
        this.capabilities.getDependencies(item.component.id, {direction: "usedBy", forceRefresh, signal})
      ]);
      if (signal?.aborted) throw new Error("Profile loading cancelled");
      const dependsOnRecords = settled[0].status === "fulfilled" ? (settled[0].value.records || []) : [];
      const usedByRecords = settled[1].status === "fulfilled" ? (settled[1].value.records || []) : [];
      dependencyCounts = {dependsOn: dependsOnRecords.length, usedBy: usedByRecords.length};
      const directionLimit = Math.floor(METADATA_360_RELATIONSHIP_LIMIT / 2);
      dependencyRecords = [...dependsOnRecords.slice(0, directionLimit), ...usedByRecords.slice(0, directionLimit)];
      sourceStates.dependsOn = settled[0].status === "fulfilled"
        ? {state: "available", count: dependsOnRecords.length, truncated: dependsOnRecords.length > directionLimit}
        : {state: "unavailable", error: errorSummary(settled[0].reason)};
      sourceStates.usedBy = settled[1].status === "fulfilled"
        ? {state: "available", count: usedByRecords.length, truncated: usedByRecords.length > directionLimit}
        : {state: "unavailable", error: errorSummary(settled[1].reason)};
    } else {
      sourceStates.dependsOn = {state: "unavailable", reason: "No Salesforce durable ID was exposed."};
      sourceStates.usedBy = {state: "unavailable", reason: "No Salesforce durable ID was exposed."};
    }
    const dependencyState = sourceStates.dependsOn.state === "available" && sourceStates.usedBy.state === "available";
    const native = buildNativeEvidence(item, dependencyRecords, dependencyState, retrievedAt);
    const summaryEvidence = native.evidence.find(evidence => evidence.id.startsWith("unused-native-summary:"));
    const impact = calculateMetadata360Impact({usedBy: native.incoming,
      usedByCount: dependencyCounts.usedBy,
      dependencyState: dependencyState ? "available" : "partial",
      evidenceId: summaryEvidence?.id});
    const profile = Object.freeze({
      kind: "metadata360Profile",
      item,
      component: item.component,
      overview: Object.freeze({description: describeMetadata360Component(item),
        status: item.status,
        active: item.active,
        parentObject: item.parentObject,
        packageState: item.packageState,
        lastModifiedDate: item.lastModifiedDate}),
      dependencies: Object.freeze({state: sourceStates.dependsOn.state,
        items: Object.freeze(native.outgoing),
        error: sourceStates.dependsOn.error || null}),
      usedBy: Object.freeze({state: sourceStates.usedBy.state,
        items: Object.freeze(native.incoming),
        error: sourceStates.usedBy.error || null}),
      relationships: Object.freeze(native.relationships),
      impact,
      risks: riskSignals(item, impact, {state: dependencyState ? "available" : "partial"}, summaryEvidence?.id),
      access: Object.freeze({state: "notRequested",
        supported: [COMPONENT_TYPES.CUSTOM_OBJECT,
          COMPONENT_TYPES.CUSTOM_FIELD, COMPONENT_TYPES.USER].includes(item.component.type)}),
      usage: Object.freeze({state: "notRequested", supported: UNUSED_SUPPORTED_TYPES.includes(item.component.type)}),
      evidence: Object.freeze([inventoryEvidence, ...native.evidence]),
      sourceStates: Object.freeze(sourceStates),
      retrievedAt,
      cacheState: "network",
      limitations: Object.freeze([
        "Salesforce dependency evidence does not cover every dynamic, runtime, package, or external reference.",
        dependencyCounts.dependsOn + dependencyCounts.usedBy > METADATA_360_RELATIONSHIP_LIMIT
          ? `The relationship display is bounded to ${METADATA_360_RELATIONSHIP_LIMIT} records; source counts remain visible.` : null,
        "Access and usage are loaded only when their tabs are opened."
      ].filter(Boolean))
    });
    await this.cacheStore.set(key, makeCacheEntry(profile, {now: retrievedAt,
      orgId: this.orgId,
      source: "Metadata 360 component profile"}));
    return profile;
  }

  async loadAccess(profile, {forceRefresh = false, signal = null} = {}) {
    if (!profile?.component) throw new TypeError("A Metadata 360 profile is required");
    if (!profile.access.supported || !this.permissionService) {
      return {state: "unsupported",
        reason: "Permission Analysis does not currently provide a reliable contract for this component type."};
    }
    const mode = profile.component.type === COMPONENT_TYPES.CUSTOM_OBJECT ? PERMISSION_MODES.OBJECT
      : (profile.component.type === COMPONENT_TYPES.CUSTOM_FIELD ? PERMISSION_MODES.FIELD : PERMISSION_MODES.USER);
    try {
      const report = await this.permissionService.analyze({mode,
        subject: mode === PERMISSION_MODES.USER ? profile.component.id : profile.component.apiName,
        forceRefresh,
        signal});
      return {state: report.status === "complete" ? "available" : "partial",
        report,
        summary: report.summary || null,
        limitations: report.limitations || []};
    } catch (error) {
      return {state: "unavailable",
        error: errorSummary(error),
        reason: "Permission evidence could not be retrieved; this does not mean that access is absent."};
    }
  }

  async loadUsage(profile, {forceRefresh = false, signal = null} = {}) {
    if (!profile?.component) throw new TypeError("A Metadata 360 profile is required");
    if (!profile.usage.supported || !this.unusedService) {
      return {state: "unsupported",
        classification: "Unknown",
        reason: "Likely Unused Metadata does not currently support this component type."};
    }
    try {
      const result = await this.unusedService.analyzeComponent(profile.item, {forceRefresh, signal});
      return {state: "available",
        result,
        classification: result.classification,
        confidence: result.confidence,
        reason: result.reason,
        limitations: result.limitations};
    } catch (error) {
      return {state: "unavailable",
        classification: "Unknown",
        error: errorSummary(error),
        reason: "Usage evidence could not be retrieved; the component is not classified as unused."};
    }
  }
}
