/**
 * What Permission Analysis offers the moment its search box is clicked, before anything is typed:
 * each question's real subjects from the org, in an order that puts the likely ones first (the users
 * who signed in last, the objects that hold the most records, the code changed most recently...),
 * each with the facts that tell them apart (status, type, version, package, last change). One read
 * per question, kept five minutes; typing then filters the list without asking Salesforce again.
 * Import-pure: Salesforce access comes through the injected capabilities, and nothing here writes.
 */
import {ERROR_CATEGORIES} from "./errors.js";
import {PERMISSION_MODES} from "./permission-analysis-service.js";
import {ACCESS_KINDS} from "./access-path-service.js";
import {COMPONENT_TYPES} from "./component-model.js";
import {flowApiName, flowKind} from "./impact-explorer-service.js";

const SALESFORCE_ID = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;
const API_NAME = /^[A-Za-z][A-Za-z0-9_]{0,79}$/;
/** Objects people do not grant access to: history, sharing, feeds, events, metadata and big objects. */
const SYSTEM_OBJECTS = /(?:History|Share|Feed|ChangeEvent|__mdt|__e|__x|__b|__hd)$/;
const BROWSE_TTL_MS = 5 * 60_000;
const PACKAGE_STATES = Object.freeze({installed: "Managed-Installed",
  installedEditable: "Managed-Installed",
  unmanaged: "Unmanaged",
  released: "Managed-Released",
  beta: "Managed-Beta",
  deprecated: "Deprecated",
  deprecatedEditable: "Deprecated"});

function text(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function cancelled(error, signal) {
  return error?.category === ERROR_CATEGORIES.CANCELLED || Boolean(signal?.aborted);
}

/** How long ago, in a few characters: just now, 12 min ago, 3 h ago, 5 d ago, or the date. */
export function since(value, now = Date.now()) {
  const at = Date.parse(value || "");
  if (!Number.isFinite(at)) return null;
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`;
  if (minutes < 60 * 24 * 60) return `${Math.round(minutes / (60 * 24))} d ago`;
  return new Date(at).toLocaleDateString();
}

/** One row of the list: what choosing it needs (id, apiName, label, type) and what tells it apart. */
function item({id, apiName, label, type, sublabel = null, badges = [], meta = [], extra = {}}) {
  const shownBadges = badges.filter(badge => badge?.text);
  const shownMeta = meta.filter(Boolean);
  return {key: `${type}:${String(id).toLowerCase()}`,
    id,
    apiName,
    label: label || apiName,
    type,
    sublabel: sublabel && sublabel !== (label || apiName) ? sublabel : null,
    badges: shownBadges,
    meta: shownMeta,
    words: [label, sublabel, apiName, ...shownBadges.map(badge => badge.text), ...shownMeta].filter(Boolean).join(" ").toLowerCase(),
    ...extra};
}

function changed(record, now) {
  const when = since(record.LastModifiedDate, now);
  const by = text(typeof record.LastModifiedBy === "string" ? record.LastModifiedBy : record.LastModifiedBy?.Name);
  return when ? `changed ${when}${by ? ` by ${by}` : ""}` : null;
}

function withNamespace(namespace, name) {
  return namespace && name && !name.startsWith(`${namespace}__`) ? `${namespace}__${name}` : name;
}

// --- each question's list, from Salesforce's answers ---------------------------------------------

/** Active users, latest sign-in first. */
export function userItems(records, now = Date.now()) {
  return (records || []).filter(record => record?.Id).map(record => item({id: record.Id,
    apiName: text(record.Username) || record.Id,
    label: text(record.Name) || text(record.Username) || record.Id,
    type: COMPONENT_TYPES.USER,
    sublabel: text(record.Username),
    badges: [typeof record.IsActive === "boolean" ? {text: record.IsActive ? "Active" : "Inactive", tone: record.IsActive ? "ok" : "muted"} : null],
    meta: [text(record.Profile?.Name), text(record.UserRole?.Name), record.LastLoginDate ? `signed in ${since(record.LastLoginDate, now)}` : null],
    extra: {initials: String(text(record.Name) || "?").split(/\s+/).slice(0, 2).map(part => part[0]).join("").toUpperCase()}}));
}

/**
 * The objects that can carry object permissions (ObjectPermissions' SobjectType values, or the
 * org's objects when that is not readable), the ones with the most records first.
 */
export function objectItems({permissionable = null, sobjects = [], counts = []} = {}) {
  const described = new Map((sobjects || []).filter(entry => entry?.name).map(entry => [entry.name, entry]));
  const base = permissionable?.length ? permissionable
    : [...described.values()].filter(entry => entry.queryable !== false && entry.layoutable !== false && !entry.customSetting)
      .map(entry => ({apiName: entry.name, label: entry.label || entry.name}));
  const recordCount = new Map((counts || []).map(row => [row.name, row.count]));
  return base.filter(entry => API_NAME.test(entry.apiName || "") && !SYSTEM_OBJECTS.test(entry.apiName))
    .map(entry => {
      const custom = described.get(entry.apiName)?.custom ?? /__c$/.test(entry.apiName);
      const records = recordCount.get(entry.apiName);
      return item({id: entry.apiName,
        apiName: entry.apiName,
        label: entry.label || entry.apiName,
        type: COMPONENT_TYPES.CUSTOM_OBJECT,
        sublabel: entry.apiName,
        badges: [{text: custom ? "Custom" : "Standard", tone: custom ? "info" : "muted"}],
        meta: [Number.isFinite(records) ? `${records.toLocaleString()} ${records === 1 ? "record" : "records"}` : null],
        extra: {records: Number.isFinite(records) ? records : -1}});
    })
    .sort((left, right) => right.records - left.records || left.label.localeCompare(right.label));
}

/** Custom fields changed most recently, as Object.Field. */
export function fieldItems(records, now = Date.now()) {
  return (records || []).map(record => {
    const object = text(record.EntityDefinition?.QualifiedApiName);
    const field = text(record.QualifiedApiName);
    if (!object || !field || SYSTEM_OBJECTS.test(object)) return null;
    return item({id: `${object}.${field}`,
      apiName: `${object}.${field}`,
      label: `${object}.${field}`,
      type: COMPONENT_TYPES.CUSTOM_FIELD,
      badges: [{text: "Custom", tone: "info"}, record.NamespacePrefix ? {text: record.NamespacePrefix, tone: "muted"} : null],
      meta: [changed(record, now)]});
  }).filter(Boolean);
}

/** Every field of one object that has field-level security (the others have no field permissions to read). */
export function objectFieldItems(describe) {
  const object = text(describe?.name);
  if (!object) return [];
  return (describe.fields || []).filter(field => field?.name && field.permissionable !== false)
    .map(field => item({id: `${object}.${field.name}`,
      apiName: `${object}.${field.name}`,
      label: text(field.label) || field.name,
      type: COMPONENT_TYPES.CUSTOM_FIELD,
      sublabel: `${object}.${field.name}`,
      badges: [{text: field.custom ? "Custom" : "Standard", tone: field.custom ? "info" : "muted"}],
      meta: [text(field.type), field.calculated ? "formula" : null]}))
    .sort((left, right) => left.label.localeCompare(right.label));
}

/** System permissions, the high-privilege ones first. */
export function permissionItems(definitions) {
  return Object.entries(definitions || {}).map(([key, definition]) => item({id: key,
    apiName: key,
    label: definition.label || key,
    type: "SystemPermission",
    sublabel: key,
    badges: [definition.highPrivilege ? {text: "High privilege", tone: "warn"} : null],
    extra: {high: definition.highPrivilege === true}}))
    .sort((left, right) => Number(right.high) - Number(left.high) || left.label.localeCompare(right.label));
}

/** Apex classes or Visualforce pages, changed most recently first. */
export function codeItems(records, type, now = Date.now()) {
  const page = type === "ApexPage";
  return (records || []).filter(record => record?.Id && record.Name).map(record => {
    const name = withNamespace(record.NamespacePrefix, record.Name);
    return item({id: record.Id,
      apiName: name,
      label: page ? (text(record.MasterLabel) || name) : name,
      type,
      sublabel: page ? name : null,
      badges: [record.Status && record.Status !== "Active" ? {text: record.Status, tone: "muted"} : null,
        record.NamespacePrefix ? {text: record.NamespacePrefix, tone: "muted"} : null],
      meta: [Number.isFinite(Number(record.ApiVersion)) && record.ApiVersion != null ? `API ${Number(record.ApiVersion).toFixed(1)}` : null, changed(record, now)]});
  });
}

/** Custom permissions, A to Z. */
export function customPermissionItems(records) {
  return (records || []).filter(record => record?.Id).map(record => {
    const apiName = withNamespace(record.NamespacePrefix, record.DeveloperName);
    const description = text(record.Description);
    return item({id: record.Id,
      apiName,
      label: text(record.MasterLabel) || apiName,
      type: "CustomPermission",
      sublabel: apiName,
      badges: [record.NamespacePrefix ? {text: record.NamespacePrefix, tone: "muted"} : null],
      meta: [description ? (description.length > 70 ? `${description.slice(0, 69)}…` : description) : null]});
  }).sort((left, right) => left.label.localeCompare(right.label));
}

/** Flows (not templates), the active ones first, then A to Z; as Flow Intelligence lists them. */
export function flowItems(records) {
  const known = value => (value && value !== "unavailable" ? value : null);
  return (records || []).filter(record => record?.DurableId && record.IsTemplate !== true).map(record => {
    const active = record.Status === "Active" || record.IsActive === true;
    const inactive = record.Status === "Inactive" || record.IsActive === false;
    const apiName = record.MetadataFullName || flowApiName(record) || record.ApiName;
    const version = record.LatestVersionNumber ?? record.VersionNumber;
    const state = known(record.PackageState) || known(record.ManageableState);
    return item({id: record.DurableId,
      apiName,
      label: text(record.Label) || apiName,
      type: COMPONENT_TYPES.FLOW,
      sublabel: apiName,
      badges: [active ? {text: "Active", tone: "ok"} : (inactive ? {text: "Inactive", tone: "muted"} : null)],
      meta: [flowKind({ProcessType: known(record.ProcessType), TriggerType: known(record.TriggerType)}), version != null ? `Version ${version}` : null,
        state ? `Package: ${PACKAGE_STATES[state] || state}` : null,
        // Some flows Salesforce provides have a name, not an Id, as their DurableId: who can run them cannot be read.
        SALESFORCE_ID.test(record.DurableId) ? null : "access not readable"],
      extra: {active}});
  }).sort((left, right) => Number(right.active) - Number(left.active) || left.label.localeCompare(right.label));
}

/** The items whose shown text holds every word typed, in the list's own order. */
export function filterItems(items, query) {
  const words = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return items || [];
  return (items || []).filter(entry => words.every(word => entry.words.includes(word)));
}

/** What each question's list is called and how it is ordered. */
export const BROWSE_TITLES = Object.freeze({
  [PERMISSION_MODES.USER]: {title: "Signed in most recently", order: "active users, latest sign-in first"},
  [PERMISSION_MODES.OBJECT]: {title: "Objects with object permissions", order: "most records first"},
  [PERMISSION_MODES.FIELD]: {title: "Custom fields changed most recently",
    order: "newest change first",
    hint: "Type an object and a dot (Account.) to list every field on it."},
  [PERMISSION_MODES.PERMISSION]: {title: "System permissions", order: "high privilege first"},
  [ACCESS_KINDS.APEX_CLASS]: {title: "Your org's Apex classes", order: "changed most recently first"},
  [ACCESS_KINDS.VISUALFORCE]: {title: "Your org's Visualforce pages", order: "changed most recently first"},
  [ACCESS_KINDS.CUSTOM_PERMISSION]: {title: "Custom permissions", order: "A to Z"},
  [ACCESS_KINDS.FLOW]: {title: "Flows", order: "active first, then A to Z"}
});

export class PermissionBrowseService {
  constructor({capabilities, permissionAnalysis = null, now = () => Date.now(), ttlMs = BROWSE_TTL_MS} = {}) {
    if (!capabilities) throw new TypeError("PermissionBrowseService requires shared capabilities");
    this.capabilities = capabilities;
    this.permissionAnalysis = permissionAnalysis;
    this.now = now;
    this.ttlMs = ttlMs;
    this.cache = new Map();
  }

  /**
   * One question's list: {mode, title, order, hint, items, notes, retrievedAt}. Read once and kept
   * five minutes; a list Salesforce refuses throws, so the page can say why it is empty.
   */
  async browse(mode, {signal = null, forceRefresh = false} = {}) {
    if (!BROWSE_TITLES[mode]) throw new TypeError(`Nothing to browse for ${String(mode)}`);
    const cached = this.cache.get(mode);
    if (!forceRefresh && cached && this.now() - cached.retrievedAt < this.ttlMs) return cached;
    const {items, notes = []} = await this._read(mode, signal);
    const result = {mode, ...BROWSE_TITLES[mode], items, notes, retrievedAt: this.now()};
    if (!signal?.aborted) this.cache.set(mode, result);
    return result;
  }

  /** Every field with field-level security on one object (typed as "Account."), kept five minutes. */
  async objectFields(objectName, {signal = null} = {}) {
    if (!API_NAME.test(String(objectName || ""))) return null;
    const key = `fields:${objectName.toLowerCase()}`;
    const cached = this.cache.get(key);
    if (cached && this.now() - cached.retrievedAt < this.ttlMs) return cached;
    const describe = await this.capabilities.describeObject(objectName, {signal});
    const result = {title: `Fields on ${describe?.label || describe?.name || objectName}`,
      order: "with field-level security, A to Z",
      items: objectFieldItems(describe),
      notes: [],
      retrievedAt: this.now()};
    if (!signal?.aborted) this.cache.set(key, result);
    return result;
  }

  async _read(mode, signal) {
    const now = this.now();
    switch (mode) {
      case PERMISSION_MODES.USER:
        return {items: userItems((await this.capabilities.recentlyActiveUsers({limit: 25, signal}))?.records, now)};
      case PERMISSION_MODES.OBJECT: {
        // The object list matters; the record counts only order it: a count Salesforce refuses leaves A to Z.
        const [permissionable, sobjects, counts] = await Promise.all([
          this._optional(() => this._permissionableObjects(signal), signal),
          this._optional(async () => (await this.capabilities.describeGlobal({signal}))?.sobjects || [], signal),
          this._optional(() => this.capabilities.getRecordCounts({signal}), signal)]);
        if (!permissionable.value && !sobjects.value) throw permissionable.error || sobjects.error;
        return {items: objectItems({permissionable: permissionable.value, sobjects: sobjects.value || [], counts: counts.value || []}),
          notes: counts.error ? [`Record counts: not available (${counts.error.message || "Salesforce did not answer"}).`] : []};
      }
      case PERMISSION_MODES.FIELD:
        return {items: fieldItems((await this.capabilities.recentCustomFields({limit: 50, signal}))?.records, now)};
      case PERMISSION_MODES.PERMISSION: {
        if (!this.permissionAnalysis) throw new TypeError("System permissions need Permission Analysis");
        return {items: permissionItems(await this.permissionAnalysis.systemPermissionDefinitions({signal}))};
      }
      case ACCESS_KINDS.APEX_CLASS:
      case ACCESS_KINDS.VISUALFORCE: {
        const type = mode === ACCESS_KINDS.APEX_CLASS ? "ApexClass" : "ApexPage";
        const response = await this.capabilities.recentCode(type, {limit: 50, signal});
        return {items: codeItems(response?.records, type, now),
          notes: response?.managedIncluded ? ["The org has no code of its own: this lists installed packages' code."] : []};
      }
      case ACCESS_KINDS.CUSTOM_PERMISSION:
        return {items: customPermissionItems((await this.capabilities.searchCustomPermissions("", {limit: 100, signal}))?.records)};
      case ACCESS_KINDS.FLOW:
        return {items: flowItems((await this.capabilities.listFlowDefinitionViews({signal}))?.records)};
      default:
        return {items: []};
    }
  }

  /** ObjectPermissions' SobjectType values: exactly the objects that can carry object permissions. */
  async _permissionableObjects(signal) {
    const describe = await this.capabilities.describeObject("ObjectPermissions", {signal});
    const field = (describe?.fields || []).find(entry => String(entry.name).toLowerCase() === "sobjecttype");
    const values = (field?.picklistValues || []).filter(entry => entry.active !== false && API_NAME.test(text(entry.value) || ""))
      .map(entry => ({apiName: entry.value, label: text(entry.label) || entry.value}));
    return values.length ? values : null;
  }

  /** {value} or {error} (Salesforce's own): one source failing never hides the others. A cancellation still stops. */
  async _optional(work, signal) {
    try {
      return {value: await work()};
    } catch (error) {
      if (cancelled(error, signal)) throw error;
      return {value: null, error};
    }
  }
}
