/**
 * Org Explorer 360: understand any Salesforce component from one place.
 *
 * It owns no analysis. Search, dependencies, impact, access and usage come
 * from Metadata 360 (which delegates to Permission Analysis and Likely
 * Unused); who can read or edit comes from User Access 360; automation on an
 * object from the page context service; flow findings from Flow Intelligence;
 * recent changes from Monitor. Each part loads only when it is shown, and
 * every number names its source or says why it is unavailable. Import-pure:
 * Salesforce access comes through the injected services.
 */
import {findMetadata360Match, normalizeMetadata360SearchRecord, METADATA_360_TYPE_LABELS} from "./metadata-360-service.js";
import {extensionLink} from "./command-catalog.js";
import {parseFlowMetadata, analyzeFlow} from "./flow-intelligence-service.js";

const SALESFORCE_ID = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;
const API_NAME = /^[A-Za-z][A-Za-z0-9_]{0,79}$/;
const QUALIFIED = /^([A-Za-z][A-Za-z0-9_]{0,79})\.([A-Za-z][A-Za-z0-9_]{0,79})$/;
const CUSTOM_FIELD_ID = /^00N[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?$/;
const CUSTOM_OBJECT_ID = /^01I[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?$/;

/** How Org Explorer opens a component: objects and fields by API name (Object.Field), everything else by Id. */
export function explorerQuery(ref) {
  if (!ref) return null;
  if (ref.type === "CustomObject" && API_NAME.test(ref.apiName || "")) return ref.apiName;
  if (ref.type === "CustomField" && QUALIFIED.test(ref.apiName || "")) return ref.apiName;
  return ref.id || ref.apiName || null;
}

export const EXPLORER_SEARCH_TYPES = Object.freeze([
  {id: "All", label: "All"},
  {id: "CustomObject", label: "Objects"},
  {id: "CustomField", label: "Fields"},
  {id: "Flow", label: "Flows"},
  {id: "ApexClass", label: "Apex classes"},
  {id: "ApexTrigger", label: "Apex triggers"},
  {id: "PermissionSet", label: "Permission sets"},
  {id: "Profile", label: "Profiles"},
  {id: "User", label: "Users"},
  {id: "ValidationRule", label: "Validation rules"}
]);
const SEARCHABLE = EXPLORER_SEARCH_TYPES.slice(1).map(type => type.id);

export const EXPLORER_TABS = Object.freeze({
  OVERVIEW: "Overview",
  FIELDS: "Fields",
  DEPENDENCIES: "Dependencies",
  USED_BY: "Used By",
  ACCESS: "Access",
  AUTOMATION: "Automation",
  IMPACT: "Impact",
  CHANGES: "Changes"
});

/** The tabs that have evidence for a component type, in reading order. */
export function explorerTabs(type) {
  const tab = EXPLORER_TABS;
  switch (type) {
    case "CustomObject": return [tab.OVERVIEW, tab.FIELDS, tab.USED_BY, tab.DEPENDENCIES, tab.ACCESS, tab.AUTOMATION, tab.IMPACT, tab.CHANGES];
    case "CustomField": return [tab.OVERVIEW, tab.USED_BY, tab.DEPENDENCIES, tab.ACCESS, tab.AUTOMATION, tab.IMPACT, tab.CHANGES];
    case "Flow": return [tab.OVERVIEW, tab.AUTOMATION, tab.DEPENDENCIES, tab.USED_BY, tab.ACCESS, tab.IMPACT, tab.CHANGES];
    case "PermissionSet":
    case "Profile": return [tab.OVERVIEW, tab.ACCESS, tab.CHANGES];
    case "User": return [tab.OVERVIEW, tab.ACCESS];
    default: return [tab.OVERVIEW, tab.USED_BY, tab.DEPENDENCIES, tab.IMPACT, tab.CHANGES];
  }
}

export function explorerTypeLabel(type) {
  return {CustomObject: "Object", CustomField: "Field"}[type] || METADATA_360_TYPE_LABELS[type] || type || "Component";
}

/** A plain, storable reference to a component (for Recent and investigations): identity only, never data. */
export function componentRef(item) {
  const component = item?.component || item || {};
  return {type: component.type || null,
    id: component.id || null,
    apiName: component.apiName || null,
    label: component.label || component.apiName || null,
    parent: item?.parentObject || component.metadata?.parentObject || null};
}

/** Groups Used By (who references it) or Dependencies (what it references) by component type. */
export function referenceGroups(items, direction = "usedBy") {
  const groups = new Map();
  for (const item of items || []) {
    const other = direction === "usedBy" ? item.sourceComponent : item.targetComponent;
    if (!other?.apiName) continue;
    const type = other.type || "Unknown";
    if (!groups.has(type)) groups.set(type, {type, label: explorerTypeLabel(type), items: []});
    const group = groups.get(type);
    if (!group.items.some(existing => existing.key === other.key)) {
      group.items.push({key: other.key, type, id: other.id || null, apiName: other.apiName, label: other.label || other.apiName});
    }
  }
  return [...groups.values()].map(group => ({...group, count: group.items.length}))
    .sort((left, right) => right.count - left.count || left.label.localeCompare(right.label));
}

const USED_BY_KINDS = Object.freeze([
  ["flows", "Flows", ["Flow", "FlowDefinition"]],
  ["apex", "Apex", ["ApexClass", "ApexTrigger"]],
  ["validationRules", "Validation rules", ["ValidationRule"]],
  ["layouts", "Layouts", ["Layout", "FlexiPage"]]
]);

/**
 * The dependency numbers of a Metadata 360 profile: real counts from
 * Salesforce's dependency index, or Unavailable with the reason.
 */
export function dependencyMetrics(profile, {kinds = true} = {}) {
  if (!profile) return [];
  const usedByState = profile.sourceStates?.usedBy || {state: profile.usedBy?.state};
  const dependsOnState = profile.sourceStates?.dependsOn || {state: profile.dependencies?.state};
  const unavailable = state => state?.reason || state?.error?.message || "Salesforce's dependency index did not answer.";
  const metrics = [];
  if (usedByState.state === "available") {
    const count = usedByState.count ?? profile.usedBy.items.length;
    metrics.push({key: "usedBy",
      label: "Used by",
      value: count,
      detail: usedByState.truncated ? "list bounded; count is complete" : null,
      source: "MetadataComponentDependency",
      state: "available"});
    if (kinds) {
      const groups = referenceGroups(profile.usedBy.items, "usedBy");
      for (const [key, label, types] of USED_BY_KINDS) {
        const value = groups.filter(group => types.includes(group.type)).reduce((sum, group) => sum + group.count, 0);
        metrics.push({key, label, value, source: "MetadataComponentDependency", state: "available"});
      }
    }
  } else {
    metrics.push({key: "usedBy",
      label: "Used by",
      value: null,
      state: "unavailable",
      reason: unavailable(usedByState),
      source: "MetadataComponentDependency"});
  }
  metrics.push(dependsOnState.state === "available"
    ? {key: "dependsOn",
      label: "Depends on",
      value: dependsOnState.count ?? profile.dependencies.items.length,
      source: "MetadataComponentDependency",
      state: "available"}
    : {key: "dependsOn",
      label: "Depends on",
      value: null,
      state: "unavailable",
      reason: unavailable(dependsOnState),
      source: "MetadataComponentDependency"});
  return metrics;
}

/** Lookups and child relationships, from the object's describe. */
export function relationshipCounts(describe) {
  const lookups = (describe?.fields || []).filter(field => field.type === "reference").length;
  const children = (describe?.childRelationships || []).filter(child => child.relationshipName).length;
  return {lookups, children, total: lookups + children};
}

/** The question the Agent receives for "Explain with AI": the component and the evidence already shown, nothing invented. */
export function explainQuestion(item, metrics = []) {
  const ref = componentRef(item);
  const name = ref.apiName || ref.label || "this component";
  const known = metrics.filter(metric => metric.state === "available" && metric.value != null)
    .map(metric => `${metric.label}: ${metric.value} (${metric.source})`);
  return `Explain the Salesforce ${explorerTypeLabel(ref.type).toLowerCase()} ${name}: what it is for, what uses it, and the impact of changing it.`
    + (known.length ? ` Evidence already shown: ${known.join("; ")}.` : "");
}

/** Where each existing feature opens this component. */
export function featureLinks(item, host) {
  const ref = componentRef(item);
  const links = [];
  const q = ["CustomObject", "CustomField"].includes(ref.type) ? ref.apiName : (ref.id || ref.apiName);
  if (ref.type && q) links.push({id: "metadata-360", label: "Metadata 360", href: extensionLink("metadata-360", {type: ref.type, q}, host)});
  if (ref.type === "CustomObject" && API_NAME.test(ref.apiName || "")) {
    links.push({id: "permission-analysis", label: "Permission Analysis", href: extensionLink("permission-analysis", {mode: "object", subject: ref.apiName}, host)});
    links.push({id: "inspect", label: "Inspect object", href: extensionLink("inspect", {objectType: ref.apiName}, host)});
  }
  if (ref.type === "CustomField" && QUALIFIED.test(ref.apiName || "")) {
    links.push({id: "permission-analysis", label: "Permission Analysis", href: extensionLink("permission-analysis", {mode: "field", subject: ref.apiName}, host)});
  }
  if (ref.type === "User" && SALESFORCE_ID.test(ref.id || "")) {
    links.push({id: "user-access", label: "User Access 360", href: extensionLink("permission-analysis", {user: ref.id}, host)});
  }
  if (ref.type === "Flow") {
    const metadata = item?.component?.metadata || {};
    links.push({id: "flow-intelligence",
      label: "Flow Intelligence",
      href: extensionLink("flow-intelligence", {flowId: metadata.activeVersionId || metadata.latestVersionId || item?.flowVersionId, flowDefId: ref.id}, host)});
  }
  const legacy = dependencyExplorerHref(ref, host);
  if (legacy) links.push({id: "dependencies-explorer", label: "Dependencies Explorer", href: legacy});
  return links;
}

const DEPENDENCY_EXPLORER_TYPES = new Set(["ApexClass", "ApexTrigger", "CustomField", "ValidationRule", "Flow", "Layout",
  "LightningWebComponent", "EmailTemplate", "StaticResource", "CustomLabel"]);

/** The original Dependencies Explorer on the same component, when it supports the type. */
export function dependencyExplorerHref(ref, host) {
  if (!DEPENDENCY_EXPLORER_TYPES.has(ref?.type) || !SALESFORCE_ID.test(ref.id || "")) return null;
  return extensionLink("dependencies-explorer", {metadataType: ref.type, metadataItemId: ref.id}, host);
}

function soqlText(value) {
  return String(value).replaceAll("\\", "\\\\").replaceAll("'", "\\'");
}

async function settle(work) {
  try {
    return {value: await work(), error: null};
  } catch (error) {
    return {value: null, error};
  }
}

function reason(error) {
  return error?.message || "Salesforce did not answer.";
}

const SEVERITY = {high: 0, medium: 1, low: 2, info: 3};

export class OrgExplorerService {
  constructor({capabilities, metadata360, userAccess, pageService = null, monitor = null, host = null} = {}) {
    if (!capabilities || !metadata360 || !userAccess) throw new TypeError("OrgExplorerService needs capabilities, Metadata 360 and User Access");
    this.capabilities = capabilities;
    this.metadata360 = metadata360;
    this.userAccess = userAccess;
    this.pageService = pageService;
    // Monitor is created lazily by the popup; Changes asks for it only when shown.
    this.monitor = monitor;
    this.host = host;
  }

  /** Components by name, grouped by type (each type is one scoped Metadata 360 search; one failing type never hides the rest). */
  async search(term, {type = "All", signal = null} = {}) {
    const types = type === "All" ? SEARCHABLE : [type];
    const groups = await Promise.all(types.map(async current => {
      try {
        const response = await this.metadata360.search(term, {type: current, limit: type === "All" ? 4 : 15, signal});
        return {type: current, label: explorerTypeLabel(current), results: response.results, state: "available"};
      } catch (error) {
        if (signal?.aborted) throw error;
        return {type: current, label: explorerTypeLabel(current), results: [], state: "unavailable", reason: reason(error)};
      }
    }));
    return {term, groups: groups.filter(group => group.results.length || group.state !== "available")};
  }

  /** The component a link or a result means (type + API name or Id), as Metadata 360 resolves it. */
  async resolve({type, q}, {signal = null} = {}) {
    if (!type || !q) return null;
    // A field or custom object known only by its Id (a dependency row): FieldDefinition / EntityDefinition by DurableId.
    if ((type === "CustomField" && CUSTOM_FIELD_ID.test(q)) || (type === "CustomObject" && CUSTOM_OBJECT_ID.test(q))) {
      const soql = type === "CustomField"
        ? `SELECT DurableId, QualifiedApiName, Label, EntityDefinition.QualifiedApiName FROM FieldDefinition WHERE DurableId LIKE '%.${q.slice(0, 15)}'`
        : `SELECT DurableId, QualifiedApiName, Label FROM EntityDefinition WHERE DurableId = '${q.slice(0, 15)}'`;
      const record = (await this.capabilities.queryTooling(soql, {signal}))?.records?.[0];
      return record ? normalizeMetadata360SearchRecord(record, type, {source: "Tooling API"}) : null;
    }
    const response = await this.metadata360.search(q, {type, limit: 15, signal});
    return findMetadata360Match(response.results, q);
  }

  profile(item, {signal = null, forceRefresh = false} = {}) {
    return this.metadata360.loadProfile(item, {signal, forceRefresh});
  }

  /** Facts and counts that do not need the dependency index (describe, automation, grants). */
  async overview(item, {signal = null} = {}) {
    const ref = componentRef(item);
    if (ref.type === "CustomObject") return this._objectOverview(item, ref, signal);
    if (ref.type === "CustomField") return this._fieldOverview(item, ref, signal);
    const metadata = item.component.metadata || {};
    const facts = [];
    const add = (label, value) => {
      if (value != null && value !== "") facts.push({label, value: String(value)});
    };
    add("Status", item.status !== "Unavailable" ? item.status : null);
    if (ref.type === "Flow") {
      add("Type", metadata.processType);
      add("Trigger", metadata.triggerType);
      add("Object", metadata.triggerObject);
      add("Version", metadata.version);
    }
    if (ref.type === "User") add("Username", ref.apiName);
    add("Object", ref.type !== "Flow" ? ref.parent : null);
    add("Package", item.packageState !== "Unavailable" ? item.packageState : null);
    add("Last modified", item.lastModifiedDate ? new Date(item.lastModifiedDate).toLocaleString() : null);
    const metrics = [];
    if (ref.type === "PermissionSet" && SALESFORCE_ID.test(ref.id || "")) {
      metrics.push(await this._count("assigned", "Assigned users",
        `SELECT COUNT() FROM PermissionSetAssignment WHERE PermissionSetId = '${ref.id}' AND Assignee.IsActive = true`,
        "PermissionSetAssignment (active users)", signal));
    } else if (ref.type === "Profile" && SALESFORCE_ID.test(ref.id || "")) {
      metrics.push(await this._count("assigned", "Active users", `SELECT COUNT() FROM User WHERE ProfileId = '${ref.id}' AND IsActive = true`,
        "User.ProfileId (active users)", signal));
    }
    return {facts, metrics};
  }

  async _count(key, label, soql, source, signal) {
    const result = await settle(async () => (await this.capabilities.query(soql, {signal}))?.totalSize);
    if (signal?.aborted) throw new Error("cancelled");
    return Number.isFinite(result.value) ? {key, label, value: result.value, source, state: "available"}
      : {key, label, value: null, source, state: "unavailable", reason: reason(result.error)};
  }

  async _objectOverview(item, ref, signal) {
    const objectApiName = ref.apiName;
    const describe = await settle(() => this.capabilities.describeObject(objectApiName, {signal}));
    if (signal?.aborted) throw new Error("cancelled");
    const fields = describe.value?.fields || [];
    const facts = [{label: "API name", value: objectApiName}];
    if (describe.value) {
      facts.push({label: "Kind", value: describe.value.custom ? "Custom object" : "Standard object"});
      if (describe.value.keyPrefix) facts.push({label: "Key prefix", value: describe.value.keyPrefix});
    }
    const metrics = [];
    if (describe.value) {
      const relationships = relationshipCounts(describe.value);
      metrics.push({key: "fields",
        label: "Fields",
        value: fields.length,
        detail: `${fields.filter(field => field.custom).length} custom`,
        source: "Object describe",
        state: "available"});
      metrics.push({key: "relationships",
        label: "Relationships",
        value: relationships.total,
        detail: `${relationships.lookups} lookups · ${relationships.children} child`,
        source: "Object describe",
        state: "available"});
    } else {
      for (const [key, label] of [["fields", "Fields"], ["relationships", "Relationships"]]) {
        metrics.push({key, label, value: null, source: "Object describe", state: "unavailable", reason: reason(describe.error)});
      }
    }
    const [automation, grants] = await Promise.all([
      this.pageService ? settle(() => this.pageService.automation(objectApiName, describe.value?.label, {signal}))
      : Promise.resolve({value: null, error: new Error("Automation lookup is not available here.")}),
      this._count("grants", "Permission grants",
        `SELECT COUNT() FROM ObjectPermissions WHERE SobjectType = '${soqlText(objectApiName)}' AND PermissionsRead = true`,
        "ObjectPermissions (Read; permission sets and profiles)", signal)
    ]);
    if (signal?.aborted) throw new Error("cancelled");
    const flows = automation.value?.flows;
    const triggers = automation.value?.triggers;
    metrics.push(flows ? {key: "flows",
      label: "Flows",
      value: flows.length,
      detail: `${flows.filter(flow => flow.active).length} active · record-triggered`,
      source: "FlowDefinitionView",
      state: "available"}
      : {key: "flows",
        label: "Flows",
        value: null,
        source: "FlowDefinitionView",
        state: "unavailable",
        reason: reason(automation.value?.flowsError || automation.error)});
    metrics.push(triggers ? {key: "triggers",
      label: "Apex triggers",
      value: triggers.length,
      detail: `${triggers.filter(trigger => trigger.active).length} active`,
      source: "ApexTrigger",
      state: "available"}
      : {key: "triggers",
        label: "Apex triggers",
        value: null,
        source: "ApexTrigger",
        state: "unavailable",
        reason: reason(automation.value?.triggersError || automation.error)});
    metrics.push(grants);
    return {facts, metrics, describe: describe.value, automation: automation.value};
  }

  async _fieldOverview(item, ref, signal) {
    const [objectApiName, fieldName] = String(ref.apiName || "").split(".");
    const facts = [{label: "Object", value: objectApiName || ref.parent || "Unknown"}];
    const metrics = [];
    if (objectApiName && fieldName) {
      const describe = await settle(() => this.capabilities.describeObject(objectApiName, {signal}));
      if (signal?.aborted) throw new Error("cancelled");
      const field = (describe.value?.fields || []).find(entry => entry.name.toLowerCase() === fieldName.toLowerCase());
      if (field) {
        facts.push({label: "Type", value: field.type + (field.length ? ` (${field.length})` : "")});
        facts.push({label: "Label", value: field.label});
        if (field.calculatedFormula) facts.push({label: "Formula", value: "Yes"});
        facts.push({label: "Required", value: field.nillable === false && field.createable === true && field.defaultedOnCreate !== true ? "Yes" : "No"});
        facts.push({label: "Custom", value: field.custom ? "Yes" : "No"});
      } else if (describe.value) {
        facts.push({label: "Type", value: "Not visible to you (field-level security)"});
      }
      metrics.push(await this._count("grants", "Permission grants",
        `SELECT COUNT() FROM FieldPermissions WHERE Field = '${soqlText(ref.apiName)}' AND PermissionsRead = true`,
        "FieldPermissions (Read; permission sets and profiles)", signal));
    }
    return {facts, metrics};
  }

  /** An object's fields, from its describe (the same cached describe the rest of the popup uses). */
  async fields(item, {signal = null} = {}) {
    const describe = await this.capabilities.describeObject(componentRef(item).apiName, {signal});
    return (describe?.fields || []).map(field => ({name: field.name,
      label: field.label,
      type: field.type,
      custom: field.custom === true,
      reference: field.type === "reference" ? (field.referenceTo || []).join(", ") : null}))
      .sort((left, right) => Number(right.custom) - Number(left.custom) || left.label.localeCompare(right.label));
  }

  /** Who can reach it: User Access 360's reverse lookups, flow access, or what a permission set grants. */
  async access(item, profile, {signal = null} = {}) {
    const ref = componentRef(item);
    const users = result => ({count: result.users.length,
      sample: result.users.slice(0, 6).map(entry => entry.user?.label || entry.user?.apiName
      || entry.user?.name || String(entry.user || "")),
      unknown: result.unknown || 0});
    if (ref.type === "CustomObject" || ref.type === "CustomField") {
      const find = ref.type === "CustomObject" ? (permission => this.userAccess.findUsersWithObjectAccess(ref.apiName, permission, {signal}))
        : (permission => this.userAccess.findUsersWithFieldAccess(ref.apiName, permission, {signal}));
      // Read first: Edit reuses the same cached analysis, so there is one Salesforce load.
      const read = await find("read");
      const edit = await find("edit");
      return {kind: "users",
        read: users(read),
        edit: users(edit),
        limitations: read.report?.limitations || [],
        source: "Permission Analysis (profiles, permission sets and groups of active users)"};
    }
    if (ref.type === "Flow") {
      const result = await this.userAccess.findUsersWithFlowAccess(ref.id, {signal});
      return {kind: "flow",
        grantingSources: result.grantingSources,
        users: result.users.length,
        sample: result.users.slice(0, 6).map(entry => entry.user?.label || entry.user?.name || String(entry.user || "")),
        note: result.note,
        source: "SetupEntityAccess + assignments"};
    }
    if (ref.type === "PermissionSet") {
      const impact = await this.userAccess.permissionSetImpact(ref.id, {signal});
      return {kind: "grants",
        users: impact.users.length,
        activeUsers: impact.users.filter(user => user.active === true).length,
        highImpact: impact.systemPermissions.filter(permission => permission.highImpact).map(permission => permission.label),
        systemPermissions: impact.systemPermissions.length,
        objects: impact.objects.length,
        sample: impact.users.slice(0, 6).map(user => user.name),
        source: "PermissionSet + PermissionSetAssignment + ObjectPermissions"};
    }
    if (ref.type === "Profile" && this.pageService) {
      const summary = await this.pageService.profileSummary(ref.id, {signal});
      return {kind: "grants",
        users: summary.users,
        activeUsers: summary.activeUsers,
        highImpact: summary.highImpact,
        systemPermissions: summary.systemPermissions,
        objects: summary.objects,
        sample: [],
        source: summary.evidence};
    }
    return {kind: "link", note: "User Access 360 shows this user's full access, with every source."};
  }

  /** What runs: automation on an object, automation that references a field, or a flow's own findings. */
  async automation(item, profile, {signal = null} = {}) {
    const ref = componentRef(item);
    if (ref.type === "CustomObject") {
      const automation = this.pageService ? await this.pageService.automation(ref.apiName, item.component.label, {signal}) : null;
      return {kind: "object",
        flows: automation?.flows || null,
        flowsReason: automation?.flowsError ? reason(automation.flowsError) : null,
        triggers: automation?.triggers || null,
        triggersReason: automation?.triggersError ? reason(automation.triggersError) : null,
        note: automation?.note || null};
    }
    if (ref.type === "Flow") {
      const metadata = item.component.metadata || {};
      const versionId = metadata.activeVersionId || metadata.latestVersionId || item.flowVersionId;
      if (!versionId) return {kind: "flow", findings: null, reason: "Salesforce did not expose a version of this flow."};
      const version = await this.capabilities.getFlowVersion(versionId, {signal});
      const model = parseFlowMetadata({flowVersion: version, definition: {DurableId: ref.id, Label: ref.label}});
      const findings = (analyzeFlow(model).findings || [])
        .sort((left, right) => (SEVERITY[left.severity] ?? 9) - (SEVERITY[right.severity] ?? 9)).slice(0, 8)
        .map(finding => ({title: finding.title, severity: finding.severity, detail: finding.description || finding.detail || null}));
      return {kind: "flow", findings, version: metadata.activeVersionId ? "active version" : "latest version", source: "Flow Intelligence analysis"};
    }
    // A field (or anything else): the automation that references it, from the dependency index.
    const groups = profile?.usedBy?.state === "available"
      ? referenceGroups(profile.usedBy.items, "usedBy").filter(group => ["Flow", "ApexClass", "ApexTrigger", "ValidationRule", "WorkflowRule"].includes(group.type))
      : null;
    return {kind: "references", groups, reason: groups ? null : "Salesforce's dependency index did not answer for this component."};
  }

  usage(profile, {signal = null} = {}) {
    return this.metadata360.loadUsage(profile, {signal});
  }

  /**
   * Recent changes that name this component: Monitor's changed metadata (last
   * 7 days) and Setup Audit Trail entries that mention it.
   */
  async changes(item, {signal = null} = {}) {
    const ref = componentRef(item);
    const monitor = typeof this.monitor === "function" ? await this.monitor() : this.monitor;
    const lastModified = item.lastModifiedDate || item.component?.metadata?.lastModifiedDate || null;
    if (!monitor) return {lastModified, items: [], audit: [], reason: "Monitor is not available here."};
    const names = [ref.apiName, ref.label, ref.id].filter(Boolean).map(name => String(name).toLowerCase());
    const objectPrefix = ref.type === "CustomObject" ? `${String(ref.apiName).toLowerCase()}.` : null;
    const [metadata, audit] = await Promise.all([settle(() => monitor.load("metadata", {signal})), settle(() => monitor.load("audit", {signal}))]);
    const items = (metadata.value?.items || []).filter(change => {
      const name = String(change.name || "").toLowerCase();
      const id = String(change.key || "").split(":")[1]?.toLowerCase();
      return names.includes(name) || (id && names.includes(id)) || (objectPrefix && name.startsWith(objectPrefix));
    });
    const mentions = (audit.value?.events || []).filter(event => names.some(name => name.length > 3
      && String(event.display || "").toLowerCase().includes(name))).slice(0, 10);
    return {lastModified,
      items,
      itemsReason: metadata.error ? reason(metadata.error) : null,
      audit: mentions,
      auditReason: audit.error ? reason(audit.error) : null,
      evidence: "Monitor: LastModifiedDate (7 days) + Setup Audit Trail"};
  }
}
