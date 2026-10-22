/**
 * User Access Intelligence: exactly what a Salesforce user can access or do,
 * why, from which permission source, and with what evidence.
 *
 * Every conclusion is computed deterministically from Salesforce records
 * (never by a model) and keeps its provenance: each effective permission lists
 * the Profile, Permission Set or Permission Set Group that grants it. Missing
 * evidence is never a denial; the five-state model of Permission Analysis is
 * preserved (Granted, Not Granted, Not Detected, Unknown, Unavailable).
 *
 * The service is a set of reusable domain operations (SearchUsers,
 * GetUserAccess, GetObjectAccess, GetFieldAccess, GetFlowAccess,
 * GetRecordAccess, ExplainAccess, CompareUsers, FindUsersWith...) over the
 * shared capability layer, so the page and future agent tools share one engine.
 */
import {createComponent, COMPONENT_TYPES} from "./component-model.js";
import {CacheStore, CACHE_STATES, makeCacheEntry} from "./cache.js";
import {ERROR_CATEGORIES, SalesforceError} from "./errors.js";
import {
  PermissionAnalysisService, PERMISSION_MODES, PERMISSION_STATES, OBJECT_PERMISSION_FIELDS,
  FIELD_PERMISSION_FIELDS, SYSTEM_PERMISSIONS
} from "./permission-analysis-service.js";

export const ACCESS_STATES = PERMISSION_STATES;

export const SOURCE_KINDS = Object.freeze({
  PROFILE: "Profile",
  PERMISSION_SET: "Permission Set",
  PERMISSION_SET_GROUP: "Permission Set Group"
});

/** How complete the evidence behind a section is. */
export const COVERAGE = Object.freeze({
  COMPLETE: "complete",
  PARTIAL: "partial",
  UNAVAILABLE: "unavailable"
});

/**
 * Permissions with high impact when granted, keyed by the PermissionSet field
 * name without its "Permissions" prefix. Only those present in the org's
 * describe are evaluated. The wording is neutral: they need review, they are
 * not accusations.
 */
export const HIGH_IMPACT_PERMISSIONS = Object.freeze({
  ModifyAllData: {category: "Data access", why: "Create, edit and delete every record in the org, regardless of sharing."},
  ViewAllData: {category: "Data access", why: "Read every record in the org, regardless of sharing."},
  TransferAnyEntity: {category: "Data access", why: "Transfer ownership of any record."},
  BulkApiHardDelete: {category: "Data access", why: "Permanently delete records through the Bulk API, bypassing the Recycle Bin."},
  ExportReport: {category: "Data access", why: "Export report data out of Salesforce."},
  ViewEncryptedData: {category: "Data access", why: "See the values of encrypted fields."},
  ManageUsers: {category: "Administration", why: "Create and change users, reset passwords, and assign profiles and permission sets."},
  ManageInternalUsers: {category: "Administration", why: "Create and change internal users."},
  ManageProfilesPermissionsets: {category: "Administration", why: "Change what profiles and permission sets grant."},
  AssignPermissionSets: {category: "Administration", why: "Give permission sets, and the access they carry, to users."},
  ResetPasswords: {category: "Administration", why: "Reset other users' passwords."},
  ManageRoles: {category: "Administration", why: "Change the role hierarchy, which changes record visibility."},
  ManageSharing: {category: "Administration", why: "Change organization-wide defaults and sharing rules."},
  ViewAllUsers: {category: "Administration", why: "See every user in the org."},
  CustomizeApplication: {category: "Metadata", why: "Change org configuration such as objects, fields and page layouts."},
  ModifyMetadata: {category: "Metadata", why: "Change metadata through the Metadata API."},
  AuthorApex: {category: "Automation", why: "Write and run Apex code, which can run in system context."},
  ViewSetup: {category: "Administration", why: "View Setup and the org's configuration."},
  ManageRemoteAccess: {category: "Integration", why: "Manage connected apps that give external systems access."},
  ManageAuthProviders: {category: "Integration", why: "Manage authentication providers."},
  ManageEncryptionKeys: {category: "Integration", why: "Manage encryption keys."},
  InstallMultiforce: {category: "Metadata", why: "Install packages into the org."},
  ApiEnabled: {category: "API", why: "Access Salesforce data through the APIs."},
  UseAnyApiClient: {category: "API", why: "Use API clients the org has not installed or approved."},
  CanApproveUninstalledApps: {category: "API", why: "Approve and use connected apps the org has not installed."},
  EditReadonlyFields: {category: "Data access", why: "Edit fields marked read-only on page layouts."},
  ManageLoginAccessPolicies: {category: "Administration", why: "Change login access policies."}
});

/** Areas of the access profile summary and the permissions behind each. */
const ACCESS_AREAS = Object.freeze({
  "Administrative access": ["ManageUsers", "ManageInternalUsers", "ManageProfilesPermissionsets", "AssignPermissionSets",
    "ResetPasswords", "ManageRoles", "ManageSharing", "ViewSetup", "ManageLoginAccessPolicies"],
  "Data access": ["ModifyAllData", "ViewAllData", "TransferAnyEntity", "BulkApiHardDelete", "ExportReport", "ViewEncryptedData",
    "EditReadonlyFields"],
  "Automation access": ["RunFlow", "AuthorApex", "ManageFlow"],
  "API access": ["ApiEnabled", "ApiUserOnly", "UseAnyApiClient", "CanApproveUninstalledApps"],
  "Metadata access": ["CustomizeApplication", "ModifyMetadata", "AuthorApex", "InstallMultiforce"]
});

/** System permissions a user summary needs: every high-impact permission and every access-area permission. */
export const SUMMARY_PERMISSION_KEYS = Object.freeze([...new Set([...Object.keys(HIGH_IMPACT_PERMISSIONS),
  ...Object.values(ACCESS_AREAS).flat()])]);

/** Objects offered in Ownership by default (only those present and queryable are counted). */
export const DEFAULT_OWNERSHIP_OBJECTS = Object.freeze([
  "Account", "Contact", "Lead", "Opportunity", "Case", "Task", "Event", "Campaign"
]);

const SALESFORCE_ID = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;
const USER_ID = /^005[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?$/;
const API_NAME = /^[A-Za-z][A-Za-z0-9_]{0,79}$/;
const RECORD_ACCESS_CAVEAT = "Role hierarchy above the owner, territory assignment, implicit parent/child sharing and "
  + "Apex-managed sharing are not fully observable through the API; the verdict above is Salesforce's own.";
const OWNERSHIP_VISIBILITY = "Counted with the running user's own record visibility; records the running user cannot "
  + "see are not included.";

function text(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Text, treating the shared flow list's "unavailable" placeholder as missing. */
function known(value) {
  const found = text(value);
  return found && found !== "unavailable" ? found : null;
}

function bool(value) {
  return typeof value === "boolean" ? value : null;
}

function throwIfCancelled(signal) {
  if (signal?.aborted) throw new SalesforceError(ERROR_CATEGORIES.CANCELLED, "User access analysis was cancelled.");
}

/** Cancellation always stops the analysis; it is never recorded as missing evidence. */
function rethrowCancel(error) {
  if (error?.category === ERROR_CATEGORIES.CANCELLED) throw error;
}

function failure(error) {
  return {category: error?.category || error?.name || ERROR_CATEGORIES.UNKNOWN,
    message: error?.message || "Salesforce did not return this information."};
}

function chunks(values, size = 200) {
  const output = [];
  for (let offset = 0; offset < values.length; offset += size) output.push(values.slice(offset, offset + size));
  return output;
}

async function inBatches(ids, loader, signal) {
  const records = [];
  for (const batch of chunks([...new Set(ids)])) {
    throwIfCancelled(signal);
    const response = await loader(batch);
    records.push(...(response?.records || []));
  }
  return records;
}

/** Attach evidence metadata to one section's result. */
export function sectionEvidence({source, method, retrievedAt, coverage = COVERAGE.COMPLETE, reason = null,
  confidence = null}) {
  return Object.freeze({source,
    method,
    retrievedAt,
    coverage,
    confidence: confidence || (coverage === COVERAGE.COMPLETE ? "high" : (coverage === COVERAGE.PARTIAL ? "medium" : "low")),
    reason});
}

// ---------------------------------------------------------------------------
// Effective access engine (pure, deterministic, provenance-preserving)
// ---------------------------------------------------------------------------

/**
 * Combine contributions to one permission into its effective state.
 *
 * @param {Array<{source: Object, value: boolean|null, via?: Array}>} contributions
 *   one per source row that mentions the permission; `null` = not observed.
 * @param {string} coverage whether every source that could grant it was read.
 * @returns {{state: string, granted: boolean, sources: Array, notes: string|null}}
 */
export function combinePermission(contributions, coverage = COVERAGE.COMPLETE) {
  const granted = contributions.filter(item => item.value === true);
  if (granted.length) {
    return Object.freeze({state: ACCESS_STATES.GRANTED,
      granted: true,
      sources: Object.freeze(granted.map(sourceRef)),
      notes: null});
  }
  const unobserved = contributions.some(item => item.value !== true && item.value !== false);
  if (coverage === COVERAGE.UNAVAILABLE) {
    return Object.freeze({state: ACCESS_STATES.UNAVAILABLE,
      granted: false,
      sources: Object.freeze([]),
      notes: "The permission sources could not be read."});
  }
  if (coverage === COVERAGE.PARTIAL || unobserved) {
    return Object.freeze({state: ACCESS_STATES.UNKNOWN,
      granted: false,
      sources: Object.freeze([]),
      notes: "Not every permission source could be read; no grant was found in the part that was."});
  }
  if (contributions.length) {
    return Object.freeze({state: ACCESS_STATES.NOT_GRANTED,
      granted: false,
      sources: Object.freeze(contributions.map(sourceRef)),
      notes: "Every source that mentions it reports false. This is not an explicit denial."});
  }
  return Object.freeze({state: ACCESS_STATES.NOT_DETECTED,
    granted: false,
    sources: Object.freeze([]),
    notes: "No source grants it in the evidence retrieved."});
}

function sourceRef(item) {
  return Object.freeze({sourceId: item.source.id,
    kind: item.source.kind,
    label: item.source.label,
    via: Object.freeze(item.via || [])});
}

/**
 * Effective access for one target (object or field) across permission keys.
 * `rows` are Salesforce permission rows already matched to their source.
 */
export function effectiveTargetAccess(definitions, rows, coverage) {
  return Object.freeze(Object.fromEntries(Object.entries(definitions).map(([key, definition]) => [key,
    combinePermission(rows.map(row => ({source: row.source,
      via: row.via,
      value: bool(row.record?.[definition.field])})), coverage)])));
}

/** A readable summary of granted keys, e.g. "Read / Create / Edit". */
export function accessSummary(permissions, definitions) {
  const granted = Object.entries(definitions).filter(([key]) => permissions[key]?.granted).map(([, item]) => item.label);
  if (granted.length) return granted.join(" / ");
  const states = Object.values(permissions).map(item => item.state);
  if (states.includes(ACCESS_STATES.UNAVAILABLE)) return "Unavailable";
  if (states.includes(ACCESS_STATES.UNKNOWN)) return "Unknown";
  return "No access detected";
}

// ---------------------------------------------------------------------------
// Explanation (why / why not) — pure over already-retrieved evidence
// ---------------------------------------------------------------------------

/**
 * ExplainAccess(user, resource) over retrieved evidence.
 *
 * @param {Object} access {core, objects?, fields?, flows?}
 * @param {Object} question {kind: "object"|"field"|"system"|"flow", target, permission}
 */
export function explainAccess(access, question) {
  const core = access?.core;
  if (!core) throw new TypeError("explainAccess needs a loaded user access core");
  const user = core.identity.name;
  const {kind, target, permission} = question || {};
  let entry = null;
  let definitions = null;
  let label = null;
  if (kind === "system") {
    entry = core.systemPermissions[target];
    label = core.systemDefinitions[target]?.label || target;
    if (!entry) return unanswerable(user, `${label} is not a permission this org exposes.`);
    return explanation(user, label, entry, core, [], {recordLevel: false});
  }
  if (kind === "object") {
    const row = access.objects?.rows?.find(item => item.apiName === target);
    definitions = OBJECT_PERMISSION_FIELDS;
    label = `${target}.${definitions[permission]?.label || permission}`;
    if (!access.objects) return unanswerable(user, "Object access has not been loaded yet.");
    entry = row?.permissions?.[permission]
      || combinePermission([], access.objects.coverage);
    const others = row ? Object.entries(definitions).filter(([key]) => key !== permission)
      .map(([key, item]) => ({permission: item.label, state: row.permissions[key].state})) : [];
    return explanation(user, label, entry, core, others, {recordLevel: true});
  }
  if (kind === "field") {
    const field = access.fields?.rows?.find(item => item.apiName === target);
    definitions = FIELD_PERMISSION_FIELDS;
    label = `${target} ${definitions[permission]?.label || permission}`;
    if (!field) return unanswerable(user, "Field access for this object has not been loaded yet.");
    return explanation(user, label, field.permissions[permission], core, [], {recordLevel: true, note: field.note});
  }
  if (kind === "flow") {
    const flow = access.flows?.rows?.find(item => item.id === target || item.apiName === target);
    if (!flow) return unanswerable(user, "Flow access has not been loaded yet.");
    return explanation(user, `Run ${flow.label || flow.apiName}`, flow.run, core, [], {recordLevel: true, note: flow.reason});
  }
  throw new TypeError("Unsupported explain question");
}

function unanswerable(user, reason) {
  return Object.freeze({user,
    state: ACCESS_STATES.UNKNOWN,
    granted: false,
    contributors: [],
    checked: [],
    missing: reason,
    caveats: [],
    summary: reason});
}

function explanation(user, label, entry, core, others, {recordLevel = false, note = null} = {}) {
  const contributors = (entry?.sources || []).filter(() => entry.granted).map(source => ({
    kind: source.kind,
    label: source.label,
    via: source.via?.length ? source.via.map(item => item.label).join(", ") : null
  }));
  const checked = core.sources.map(source => `${source.kind}: ${source.label}`);
  const caveats = [];
  if (recordLevel) caveats.push("Record-level sharing can further limit which records the user can reach.");
  if (core.coverage !== COVERAGE.COMPLETE) caveats.push("Some permission sources could not be read.");
  if (note) caveats.push(note);
  const summary = entry?.granted
    ? `${user} has ${label} (granted by ${contributors.map(item => `${item.kind}: ${item.label}`).join("; ")}).`
    : (entry?.state === ACCESS_STATES.NOT_GRANTED || entry?.state === ACCESS_STATES.NOT_DETECTED
      ? `No effective ${label} permission detected for ${user}. Sources checked: ${checked.join("; ") || "none"}.`
      : `${label} is ${entry?.state || ACCESS_STATES.UNKNOWN} for ${user}: ${entry?.notes || "the evidence is incomplete."}`);
  return Object.freeze({user,
    permission: label,
    state: entry?.state || ACCESS_STATES.UNKNOWN,
    granted: Boolean(entry?.granted),
    contributors: Object.freeze(contributors),
    checked: Object.freeze(checked),
    missing: entry?.granted ? null : (entry?.notes || null),
    others: Object.freeze(others || []),
    caveats: Object.freeze(caveats),
    summary,
    retrievedAt: core.retrievedAt});
}

// ---------------------------------------------------------------------------
// Comparison (pure)
// ---------------------------------------------------------------------------

/** CompareUsers over two loaded accesses ({core, objects?, flows?}). */
/** What a permission state means for access: yes, no, or not known. */
export function accessOutcome(state) {
  if (state === ACCESS_STATES.GRANTED) return "yes";
  return [ACCESS_STATES.UNKNOWN, ACCESS_STATES.UNAVAILABLE].includes(state) ? "unknown" : "no";
}

/** One user's access in numbers, for a side-by-side comparison (null where the evidence was not read). */
function accessSummaryOf(access) {
  const identity = access.core.identity;
  const kinds = kind => access.core.sources.filter(source => source.kind === kind).length;
  const objects = permission => (access.objects && access.objects.coverage !== COVERAGE.UNAVAILABLE
    ? access.objects.rows.filter(row => row.permissions[permission]?.granted).length : null);
  return {profile: identity.profileName || null,
    role: identity.roleName || null,
    license: identity.license || null,
    permissionSets: kinds(SOURCE_KINDS.PERMISSION_SET),
    permissionSetGroups: kinds(SOURCE_KINDS.PERMISSION_SET_GROUP),
    systemPermissions: Object.values(access.core.systemPermissions).filter(item => item.granted).length,
    highImpact: access.core.risk.items.length,
    objectsRead: objects("read"),
    objectsEdit: objects("edit"),
    objectsDelete: objects("delete")};
}

export function compareUsers(left, right) {
  const grantedSystem = access => new Set(Object.entries(access.core.systemPermissions)
    .filter(([, item]) => item.granted).map(([key]) => key));
  const leftSystem = grantedSystem(left);
  const rightSystem = grantedSystem(right);
  const label = key => left.core.systemDefinitions[key]?.label || right.core.systemDefinitions[key]?.label || key;
  const sourceNames = access => new Set(access.core.sources.map(source => `${source.kind}: ${source.label}`));
  const leftSources = sourceNames(left);
  const rightSources = sourceNames(right);
  const objectDiffs = [];
  if (left.objects && right.objects) {
    const names = new Set([...left.objects.rows.map(row => row.apiName), ...right.objects.rows.map(row => row.apiName)]);
    for (const name of [...names].sort()) {
      const leftRow = left.objects.rows.find(row => row.apiName === name);
      const rightRow = right.objects.rows.find(row => row.apiName === name);
      // A difference of access: one has it and the other not (or one is unknown), not two wordings of "no".
      const differences = Object.entries(OBJECT_PERMISSION_FIELDS).map(([key, definition]) => ({
        permission: definition.label,
        left: leftRow?.permissions[key]?.state || ACCESS_STATES.NOT_DETECTED,
        right: rightRow?.permissions[key]?.state || ACCESS_STATES.NOT_DETECTED
      })).filter(item => accessOutcome(item.left) !== accessOutcome(item.right));
      if (differences.length) objectDiffs.push({object: name, differences});
    }
  }
  const flowDiffs = [];
  if (left.flows && right.flows) {
    const byId = new Map();
    for (const row of left.flows.rows) byId.set(row.id, {flow: row.label || row.apiName, left: row.run.state, right: null});
    for (const row of right.flows.rows) {
      const current = byId.get(row.id) || {flow: row.label || row.apiName, left: null};
      current.right = row.run.state;
      byId.set(row.id, current);
    }
    for (const item of byId.values()) if (item.left !== item.right) flowDiffs.push(item);
  }
  const only = (a, b) => [...a].filter(item => !b.has(item)).sort();
  return Object.freeze({
    left: left.core.identity.name,
    right: right.core.identity.name,
    summary: {left: accessSummaryOf(left), right: accessSummaryOf(right)},
    profiles: {left: left.core.identity.profileName,
      right: right.core.identity.profileName,
      same: left.core.identity.profileId === right.core.identity.profileId},
    sources: {onlyLeft: only(leftSources, rightSources),
      onlyRight: only(rightSources, leftSources),
      shared: [...leftSources].filter(item => rightSources.has(item)).sort()},
    systemPermissions: {onlyLeft: only(leftSystem, rightSystem).map(label),
      onlyRight: only(rightSystem, leftSystem).map(label),
      shared: [...leftSystem].filter(key => rightSystem.has(key)).map(label).sort()},
    objects: objectDiffs,
    flows: flowDiffs,
    coverage: [left.core.coverage, right.core.coverage].every(item => item === COVERAGE.COMPLETE)
      ? COVERAGE.COMPLETE : COVERAGE.PARTIAL
  });
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

/** A User Access 360 report for export (identity, sources, access, evidence). */
export function buildUserAccessReport(access) {
  const core = access.core;
  return {
    kind: "User Access 360",
    generatedAt: new Date(core.retrievedAt).toISOString(),
    identity: core.identity,
    sources: core.sources.map(source => ({kind: source.kind,
      label: source.label,
      apiName: source.apiName,
      id: source.id,
      components: source.components?.map(item => item.label) || []})),
    permissionSetLicenses: core.licenses,
    systemPermissions: Object.entries(core.systemPermissions).filter(([, item]) => item.state !== ACCESS_STATES.NOT_GRANTED)
      .map(([key, item]) => ({permission: core.systemDefinitions[key]?.label || key,
        state: item.state,
        sources: item.sources.map(source => `${source.kind}: ${source.label}`)})),
    highImpact: core.risk.items.map(item => ({permission: item.label,
      category: item.category,
      why: item.why,
      sources: item.sources})),
    objects: access.objects?.rows.map(row => ({object: row.apiName,
      effective: row.summary,
      ...Object.fromEntries(Object.entries(row.permissions).map(([key, item]) => [key, item.state])),
      sources: [...new Set(Object.values(row.permissions).flatMap(item => item.granted ? item.sources : [])
        .map(source => `${source.kind}: ${source.label}`))]})) || null,
    fields: access.fields ? {object: access.fields.object,
      rows: access.fields.rows.map(row => ({field: row.apiName,
        read: row.permissions.read.state,
        edit: row.permissions.edit.state}))} : null,
    flows: access.flows?.rows.map(row => ({flow: row.apiName,
      run: row.run.state,
      sources: row.run.sources.map(source => `${source.kind}: ${source.label}`)})) || null,
    ownership: access.ownership?.rows || null,
    evidence: {core: core.evidence, objects: access.objects?.evidence || null, flows: access.flows?.evidence || null},
    limitations: core.limitations
  };
}

function csvCell(value) {
  const textValue = value == null ? "" : String(value);
  // Neutralize spreadsheet formulas and quote every cell.
  const safe = /^[=+\-@\t\r]/.test(textValue) ? `'${textValue}` : textValue;
  return `"${safe.replaceAll("\"", "\"\"")}"`;
}

/** Flat CSV (section, subject, permission, state, sources) of a report. */
export function userAccessCsv(report) {
  const rows = [["Section", "Subject", "Permission", "State", "Sources"]];
  for (const item of report.systemPermissions || []) {
    rows.push(["System permission", report.identity.username, item.permission, item.state, item.sources.join("; ")]);
  }
  for (const item of report.objects || []) {
    for (const key of Object.keys(OBJECT_PERMISSION_FIELDS)) {
      rows.push(["Object", item.object, OBJECT_PERMISSION_FIELDS[key].label, item[key], item.sources.join("; ")]);
    }
  }
  for (const item of report.fields?.rows || []) {
    rows.push(["Field", item.field, "Read", item.read, ""], ["Field", item.field, "Edit", item.edit, ""]);
  }
  for (const item of report.flows || []) rows.push(["Flow", item.flow, "Run", item.run, item.sources.join("; ")]);
  for (const item of report.ownership || []) {
    rows.push(["Ownership", item.object, "Owned", item.owned ?? "", ""], ["Ownership", item.object, "Created", item.created ?? "", ""]);
  }
  return rows.map(row => row.map(csvCell).join(",")).join("\r\n");
}

// ---------------------------------------------------------------------------
// Normalization helpers
// ---------------------------------------------------------------------------

function systemDefinitionsFromDescribe(description) {
  const definitions = {};
  for (const field of description?.fields || []) {
    if (field?.type !== "boolean" || !/^Permissions[A-Za-z0-9_]+$/.test(field?.name || "")) continue;
    const key = field.name.slice("Permissions".length);
    definitions[key] = Object.freeze({field: field.name,
      label: text(field.label) || key,
      highImpact: Boolean(HIGH_IMPACT_PERMISSIONS[key])});
  }
  return Object.keys(definitions).length ? Object.freeze(definitions) : null;
}

/**
 * Salesforce's built-in users, by UserType: their profile is not readable through the API and they
 * never log in interactively (Automated Process, Data.com Clean, Platform Integration...).
 */
export const SYSTEM_USER_TYPES = Object.freeze({
  AutomatedProcess: "Automated Process",
  CloudIntegrationUser: "Cloud Integration"
});

/** Which user fields Salesforce returned: a field it returned empty is a fact (no role, never logged in). */
function returned(record, field) {
  return Object.prototype.hasOwnProperty.call(record, field);
}

function identityOf(record) {
  if (!record?.Id) return null;
  return Object.freeze({
    id: record.Id,
    name: text(record.Name) || record.Id,
    firstName: text(record.FirstName),
    lastName: text(record.LastName),
    username: text(record.Username),
    email: text(record.Email),
    alias: text(record.Alias),
    nickname: text(record.CommunityNickname),
    federationId: text(record.FederationIdentifier),
    active: bool(record.IsActive),
    userType: text(record.UserType),
    profileId: text(record.ProfileId),
    profileName: text(record.Profile?.Name),
    profileUserType: text(record.Profile?.UserType),
    license: text(record.Profile?.UserLicense?.Name),
    roleId: text(record.UserRoleId),
    roleName: text(record.UserRole?.Name),
    managerId: text(record.ManagerId),
    managerName: text(record.Manager?.Name),
    department: text(record.Department),
    title: text(record.Title),
    company: text(record.CompanyName),
    division: text(record.Division),
    locale: text(record.LocaleSidKey),
    language: text(record.LanguageLocaleKey),
    timeZone: text(record.TimeZoneSidKey),
    emailEncoding: text(record.EmailEncodingKey),
    createdDate: text(record.CreatedDate),
    createdBy: text(record.CreatedBy?.Name),
    lastModifiedDate: text(record.LastModifiedDate),
    lastModifiedBy: text(record.LastModifiedBy?.Name),
    lastLoginDate: text(record.LastLoginDate),
    lastLoginRead: returned(record, "LastLoginDate"),
    roleRead: returned(record, "UserRoleId"),
    systemUser: SYSTEM_USER_TYPES[text(record.UserType)] || null,
    lastPasswordChangeDate: text(record.LastPasswordChangeDate)
  });
}

function searchResult(record) {
  return Object.freeze({id: record.Id,
    name: text(record.Name) || record.Id,
    username: text(record.Username),
    email: text(record.Email),
    alias: text(record.Alias),
    federationId: text(record.FederationIdentifier),
    active: bool(record.IsActive),
    userType: text(record.UserType),
    profileName: text(record.Profile?.Name),
    roleName: text(record.UserRole?.Name),
    license: text(record.Profile?.UserLicense?.Name),
    lastLoginDate: text(record.LastLoginDate),
    lastLoginRead: returned(record, "LastLoginDate"),
    roleRead: returned(record, "UserRoleId"),
    systemUser: SYSTEM_USER_TYPES[text(record.UserType)] || null});
}

function sourceComponent(source, orgId, retrievedAt) {
  const type = source.kind === SOURCE_KINDS.PROFILE ? COMPONENT_TYPES.PROFILE : COMPONENT_TYPES.PERMISSION_SET;
  return createComponent({id: source.kind === SOURCE_KINDS.PROFILE && source.profileId ? source.profileId : source.id,
    type,
    apiName: source.apiName || source.id,
    label: source.label || source.id,
    orgId,
    sourceReference: `PermissionSet:${source.id}`,
    retrievedAt});
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class UserAccessService {
  constructor({capabilities, orgId = null, cacheStore = new CacheStore(), cacheMaxAgeMs = 5 * 60_000,
    now = () => Date.now()} = {}) {
    if (!capabilities) throw new TypeError("UserAccessService requires shared capabilities");
    this.capabilities = capabilities;
    this.orgId = orgId;
    this.cacheStore = cacheStore;
    this.cacheMaxAgeMs = cacheMaxAgeMs;
    this.now = now;
    this.analysis = new PermissionAnalysisService({capabilities, orgId, cacheStore, cacheMaxAgeMs, now});
  }

  /** The running user's Id, from Salesforce's userinfo endpoint (for "my access" links). */
  async currentUserId({signal = null} = {}) {
    const info = await this.capabilities.rest("/services/oauth2/userinfo", {method: "GET", signal});
    const id = typeof info?.user_id === "string" ? info.user_id.trim() : "";
    if (!USER_ID.test(id)) throw new SalesforceError(ERROR_CATEGORIES.MALFORMED_RESPONSE, "Salesforce did not say who you are.");
    return id;
  }

  /** One user's identity only (name, username, profile, role, manager, last login): one query, no permissions. */
  async loadIdentity(userId, {signal = null} = {}) {
    if (!USER_ID.test(String(userId || ""))) throw new TypeError("A Salesforce User Id (005...) is required");
    const identity = identityOf((await this.capabilities.getUserIdentity(userId, {signal}))?.records?.[0]);
    if (!identity) throw new SalesforceError(ERROR_CATEGORIES.MALFORMED_RESPONSE, "Salesforce did not return this user.");
    return identity;
  }

  // --- SearchUsers -----------------------------------------------------------

  async searchUsers(term = "", {limit = 25, offset = 0, status = "all", signal = null} = {}) {
    const response = await this.capabilities.searchUsers(term, {limit: limit + 1, offset, status, signal});
    const records = response?.records || [];
    return Object.freeze({users: Object.freeze(records.slice(0, limit).map(searchResult)),
      hasMore: records.length > limit,
      offset,
      limit,
      term: String(term || "").trim(),
      status});
  }

  // --- GetUserAccess (core: identity, sources, system permissions, risk) ----

  /**
   * `permissionKeys` limits the system permissions read (e.g. to the
   * high-impact ones for a quick summary); it is cached separately from the
   * full analysis so a light result never stands in for a complete one.
   */
  loadCore(userId, {signal = null, forceRefresh = false, onProgress = null, permissionKeys = null} = {}) {
    if (!USER_ID.test(String(userId || ""))) throw new TypeError("User Access 360 needs a Salesforce User Id (005...)");
    const scope = permissionKeys ? `limited:${[...permissionKeys].sort().join(",")}` : "all";
    return this._cached(`user-access-core:${this.orgId || "current-org"}:${userId}:${scope}`, forceRefresh,
      () => this._loadCore(userId, {signal, forceRefresh, onProgress, permissionKeys}));
  }

  async _loadCore(userId, {signal, forceRefresh, onProgress, permissionKeys = null}) {
    const retrievedAt = this.now();
    const states = {};
    const step = (stage, completed) => onProgress?.({stage, completed, total: 6});
    step("identity", 0);
    const identityResponse = await this.capabilities.getUserIdentity(userId, {signal});
    const identity = identityOf(identityResponse?.records?.[0]);
    if (!identity) throw new SalesforceError(ERROR_CATEGORIES.MALFORMED_RESPONSE, "Salesforce did not return this user.");
    states.identity = {state: "available", fieldProfile: identityResponse.queryProfile ?? 0};
    throwIfCancelled(signal);

    step("permission assignments", 1);
    const [assignments, describe, licenses, groups, login] = await Promise.all([
      this._optional(states, "assignments", () => this.capabilities.getPermissionAssignments(
        {assigneeId: userId, allPages: true, signal}).then(result => result?.records || [])),
      this._optional(states, "systemPermissionSchema", () => this.capabilities.getPermissionSetDescribe(
        {signal, forceRefresh})),
      this._optional(states, "permissionSetLicenses", () => this.capabilities.getPermissionSetLicenseAssignments(
        userId, {signal}).then(result => result?.records || [])),
      this._optional(states, "groupMemberships", () => this.capabilities.getUserGroupMemberships(
        userId, {signal}).then(result => result?.records || [])),
      this._optional(states, "loginState", () => this.capabilities.getUserLogin(userId, {signal})
        .then(result => result?.records?.[0] || null))
    ]);
    const allDefinitions = systemDefinitionsFromDescribe(describe) || SYSTEM_PERMISSIONS;
    const systemDefinitions = permissionKeys
      ? Object.freeze(Object.fromEntries(Object.entries(allDefinitions).filter(([key]) => permissionKeys.includes(key))))
      : allDefinitions;
    if (!describe) states.systemPermissionSchema.limitation = "Only the five core system permissions can be evaluated.";
    const permissionFields = Object.values(systemDefinitions).map(item => item.field);

    step("profile and permission sets", 2);
    // Object, field and setup access need only each source's Id: when its system permission fields
    // cannot be read, the source is kept and only its system permissions are Unknown.
    const SYSTEM_UNREAD = "System permissions could not be read for this source; they show as Unknown.";
    const loadProfile = withSystemPermissions => this.capabilities.getProfilePermissionSet(identity.profileId,
      {signal, systemPermissionFields: permissionFields, withSystemPermissions})
      .then(result => ({record: result?.records?.[0] || null,
        unavailable: withSystemPermissions ? result?.unavailablePermissionFields || [] : permissionFields}));
    let profileRecord = identity.profileId ? await this._optional(states, "profile", () => loadProfile(true)) : null;
    if (identity.profileId && !profileRecord) {
      const failed = states.profile;
      profileRecord = await this._optional(states, "profile", () => loadProfile(false));
      if (profileRecord?.record) states.profile = {state: "partial", error: failed?.error, limitation: SYSTEM_UNREAD};
    }
    if (!identity.profileId) {
      states.profile = {state: "unavailable",
        error: {category: ERROR_CATEGORIES.AUTHORIZATION,
          message: "This user's ProfileId is not visible to the running user."}};
    }
    if (profileRecord && !profileRecord.record) {
      states.profile = {state: "unavailable",
        error: {category: ERROR_CATEGORIES.MALFORMED_RESPONSE,
          message: "The profile's permission record was not returned."}};
    }
    const assignedIds = [...new Set((assignments || []).map(item => item.PermissionSetId).filter(Boolean))]
      .filter(id => id !== profileRecord?.record?.Id);
    const loadDetails = withSystemPermissions => async () => {
      const unavailable = withSystemPermissions ? [] : [...permissionFields];
      const records = await inBatches(assignedIds, batch => this.capabilities.getPermissionSetDetails(batch,
        {signal, systemPermissionFields: permissionFields, withSystemPermissions}).then(result => {
        if (withSystemPermissions) unavailable.push(...(result?.unavailablePermissionFields || []));
        return result;
      }), signal);
      return {records, unavailable};
    };
    let detail = assignedIds.length ? await this._optional(states, "permissionSets", loadDetails(true)) : {records: [], unavailable: []};
    if (assignedIds.length && !detail) {
      const failed = states.permissionSets;
      detail = await this._optional(states, "permissionSets", loadDetails(false));
      if (detail) states.permissionSets = {state: "partial", error: failed?.error, limitation: SYSTEM_UNREAD};
    }
    if (!assignedIds.length) states.permissionSets = {state: "available", count: 0};
    throwIfCancelled(signal);

    step("permission set groups", 3);
    const groupIds = [...new Set([...(assignments || []).map(item => item.PermissionSetGroupId),
      ...(detail?.records || []).map(item => item.PermissionSetGroupId)].filter(value => SALESFORCE_ID.test(value || "")))];
    const groupInfo = groupIds.length ? await this._optional(states, "permissionSetGroups",
      () => this._groupDetails(groupIds, signal)) : new Map();
    if (!groupIds.length) states.permissionSetGroups = {state: "available", count: 0};

    const sources = [];
    // The profile's permission set normally comes from its own query; every
    // user also has an assignment row for it, so it can arrive with the
    // assigned permission sets when that query failed.
    const profileSetRecord = profileRecord?.record
      || (detail?.records || []).find(record => record.IsOwnedByProfile === true) || null;
    if (profileSetRecord) {
      sources.push(this._source(profileSetRecord, systemDefinitions, {kind: SOURCE_KINDS.PROFILE,
        profileName: identity.profileName,
        retrievedAt}));
      if (!profileRecord?.record) {
        states.profile = states.permissionSets?.state === "partial"
          ? {state: "partial", recoveredFrom: "PermissionSetAssignment", limitation: SYSTEM_UNREAD}
          : {state: "available", recoveredFrom: "PermissionSetAssignment"};
      }
    }
    for (const record of detail?.records || []) {
      if (record.IsOwnedByProfile === true) continue;
      const assignment = (assignments || []).find(item => item.PermissionSetId === record.Id);
      const groupId = text(record.PermissionSetGroupId) || text(assignment?.PermissionSetGroupId);
      sources.push(this._source(record, systemDefinitions, {
        kind: groupId ? SOURCE_KINDS.PERMISSION_SET_GROUP : SOURCE_KINDS.PERMISSION_SET,
        group: groupId ? groupInfo?.get?.(groupId) || {id: groupId} : null,
        assignmentId: text(assignment?.Id),
        retrievedAt}));
    }
    // Assignments whose details did not load are still sources (values unknown).
    for (const assignment of assignments || []) {
      if (!assignment.PermissionSetId || sources.some(source => source.id === assignment.PermissionSetId)) continue;
      if (assignment.PermissionSet?.IsOwnedByProfile === true) {
        if (sources.some(source => source.kind === SOURCE_KINDS.PROFILE)) continue;
        // The profile's own record did not load: its permission set Id still lets object and field access be read.
        sources.push(this._source({Id: assignment.PermissionSetId,
          Name: assignment.PermissionSet?.Name,
          Label: assignment.PermissionSet?.Label}, systemDefinitions, {kind: SOURCE_KINDS.PROFILE,
          profileName: identity.profileName,
          assignmentId: text(assignment.Id),
          retrievedAt,
          detailsMissing: true}));
        states.profile = {state: "partial", error: states.profile?.error, recoveredFrom: "PermissionSetAssignment", limitation: SYSTEM_UNREAD};
        continue;
      }
      const groupId = text(assignment.PermissionSetGroupId);
      sources.push(this._source({Id: assignment.PermissionSetId,
        Name: assignment.PermissionSet?.Name,
        Label: assignment.PermissionSet?.Label}, systemDefinitions, {
        kind: groupId ? SOURCE_KINDS.PERMISSION_SET_GROUP : SOURCE_KINDS.PERMISSION_SET,
        group: groupId ? groupInfo?.get?.(groupId) || {id: groupId} : null,
        assignmentId: text(assignment.Id),
        retrievedAt,
        detailsMissing: true}));
    }

    step("system permissions", 4);
    const sourceKeys = ["assignments", "profile", "permissionSets"];
    const sourcesComplete = sourceKeys.every(key => states[key]?.state === "available");
    // Every source is known (some without their system permission values): object, field and setup
    // access, which are read per source Id, are complete.
    const sourcesKnown = sourceKeys.every(key => ["available", "partial"].includes(states[key]?.state));
    const unavailableFields = new Set([...(profileRecord?.unavailable || []), ...(detail?.unavailable || [])]);
    const systemPermissions = Object.freeze(Object.fromEntries(Object.entries(systemDefinitions).map(([key, definition]) => {
      const contributions = sources.map(source => ({source, value: source.systemValues[key]}));
      const coverage = !sourcesComplete ? COVERAGE.PARTIAL
        : (unavailableFields.has(definition.field) ? COVERAGE.PARTIAL : COVERAGE.COMPLETE);
      return [key, combinePermission(contributions, coverage)];
    })));

    step("risk", 5);
    const risk = this._risk(systemPermissions, systemDefinitions);
    const coverage = sourcesComplete && states.identity.state === "available" ? COVERAGE.COMPLETE : COVERAGE.PARTIAL;
    const sourceCoverage = sourcesKnown && states.identity.state === "available" ? COVERAGE.COMPLETE : COVERAGE.PARTIAL;
    const reason = coverage === COVERAGE.COMPLETE ? null : (sourceCoverage === COVERAGE.COMPLETE
      ? "System permissions could not be read for every permission source, so some are Unknown. Object, field and setup access are complete."
      : "Some permission sources could not be read; affected results are Unknown.");
    const loginRecord = login || null;
    step("done", 6);
    return Object.freeze({
      kind: "userAccessCore",
      identity: Object.freeze({...identity,
        frozen: bool(loginRecord?.IsFrozen),
        passwordLocked: bool(loginRecord?.IsPasswordLocked)}),
      sources: Object.freeze(sources),
      licenses: Object.freeze((licenses || []).map(item => ({id: item.PermissionSetLicenseId,
        label: text(item.PermissionSetLicense?.MasterLabel) || text(item.PermissionSetLicense?.DeveloperName)
          || item.PermissionSetLicenseId}))),
      groups: Object.freeze((groups || []).map(item => ({id: item.GroupId,
        name: text(item.Group?.Name)
        || text(item.Group?.DeveloperName) || item.GroupId,
        type: text(item.Group?.Type)}))),
      systemDefinitions,
      systemPermissions,
      risk,
      coverage,
      sourceCoverage,
      sourceStates: Object.freeze(states),
      evidence: sectionEvidence({source: "Salesforce REST API",
        method: "User + PermissionSetAssignment + PermissionSet (profile and assigned) + PermissionSetGroupComponent",
        retrievedAt,
        coverage,
        reason}),
      retrievedAt,
      cacheState: "network",
      limitations: Object.freeze([
        "Record-level access also depends on sharing, ownership, role hierarchy, teams and territories.",
        "Muted permissions are already excluded from a Permission Set Group's effective permissions; individual muted permissions are not listed."
      ])
    });
  }

  async _groupDetails(groupIds, signal) {
    const groups = new Map();
    const groupRecords = await inBatches(groupIds, batch => this.capabilities.getPermissionSetGroups(batch, {signal}), signal);
    for (const record of groupRecords) {
      groups.set(record.Id, {id: record.Id,
        label: text(record.MasterLabel) || text(record.DeveloperName) || record.Id,
        apiName: text(record.DeveloperName),
        description: text(record.Description),
        status: text(record.Status),
        components: []});
    }
    const components = await inBatches(groupIds,
      batch => this.capabilities.getPermissionSetGroupComponents(batch, {signal}), signal);
    const unresolved = [];
    for (const row of components) {
      const group = groups.get(row.PermissionSetGroupId) || {id: row.PermissionSetGroupId,
        label: row.PermissionSetGroupId,
        components: []};
      const label = text(row.PermissionSet?.Label) || text(row.PermissionSet?.Name);
      const component = {id: row.PermissionSetId,
        label: label || row.PermissionSetId,
        apiName: text(row.PermissionSet?.Name),
        kind: text(row.PermissionSet?.Type) === "Muting" ? "Muting permission set" : (label ? "Permission set" : "Component")};
      if (!label) unresolved.push(row.PermissionSetId);
      group.components.push(component);
      groups.set(group.id, group);
    }
    const unresolvedIds = [...new Set(unresolved.filter(value => SALESFORCE_ID.test(value || "")))];
    if (unresolvedIds.length) {
      try {
        const muting = await inBatches(unresolvedIds, batch => this.capabilities.getMutingPermissionSets(batch, {signal}), signal);
        const byId = new Map(muting.map(item => [item.Id, item]));
        for (const group of groups.values()) {
          for (const component of group.components) {
            const found = byId.get(component.id);
            if (found) {
              Object.assign(component, {kind: "Muting permission set",
                label: text(found.MasterLabel) || text(found.DeveloperName) || component.id});
            }
          }
        }
      } catch (skipped) {
        rethrowCancel(skipped);
        // Unresolved components stay labeled "Component"; nothing is guessed.
      }
    }
    return groups;
  }

  _source(record, systemDefinitions, {kind, group = null, profileName = null, assignmentId = null, retrievedAt,
    detailsMissing = false}) {
    const isGroup = kind === SOURCE_KINDS.PERMISSION_SET_GROUP;
    const label = kind === SOURCE_KINDS.PROFILE
      ? (text(record.Profile?.Name) || profileName || text(record.Label) || record.Id)
      : (isGroup ? (group?.label || text(record.Label) || text(record.Name) || record.Id)
      : (text(record.Label) || text(record.Name) || record.Id));
    const source = {
      id: record.Id,
      kind,
      label,
      apiName: isGroup ? (group?.apiName || text(record.Name)) : text(record.Name),
      description: isGroup ? (group?.description || null) : text(record.Description),
      namespace: text(record.NamespacePrefix),
      license: text(record.License?.Name),
      profileId: text(record.ProfileId),
      groupId: isGroup ? (group?.id || text(record.PermissionSetGroupId)) : null,
      groupStatus: isGroup ? (group?.status || null) : null,
      components: isGroup ? Object.freeze(group?.components || []) : null,
      assignmentId,
      detailsMissing,
      // A field that was not read (details missing, or unavailable in this org)
      // is unobserved: null, so the permission can only be Granted or Unknown.
      systemValues: Object.freeze(Object.fromEntries(Object.entries(systemDefinitions).map(([key, definition]) => [key,
        detailsMissing ? null : bool(record[definition.field])])))
    };
    source.component = sourceComponent(source, this.orgId, retrievedAt);
    return Object.freeze(source);
  }

  _risk(systemPermissions, definitions) {
    const items = [];
    for (const [key, meta] of Object.entries(HIGH_IMPACT_PERMISSIONS)) {
      const entry = systemPermissions[key];
      if (!entry?.granted || !definitions[key]) continue;
      items.push(Object.freeze({key,
        label: definitions[key].label,
        category: meta.category,
        why: meta.why,
        sources: entry.sources.map(source => `${source.kind}: ${source.label}`),
        singleSource: entry.sources.length === 1,
        multipleSources: entry.sources.length > 1}));
    }
    const areas = Object.entries(ACCESS_AREAS).map(([area, keys]) => {
      const present = keys.filter(key => definitions[key]);
      const granted = present.filter(key => systemPermissions[key]?.granted);
      const unknown = present.filter(key => [ACCESS_STATES.UNKNOWN, ACCESS_STATES.UNAVAILABLE]
        .includes(systemPermissions[key]?.state));
      const level = granted.length ? "Elevated" : (unknown.length ? "Unknown" : "Standard");
      // The profiles and permission sets that grant any of this area's permissions.
      const sources = new Map();
      for (const key of granted) {
        for (const ref of systemPermissions[key]?.sources || []) sources.set(`${ref.kind}:${ref.label}`, Object.freeze({kind: ref.kind, label: ref.label}));
      }
      return Object.freeze({area,
        level,
        granted: granted.map(key => definitions[key].label),
        unknown: unknown.map(key => definitions[key].label),
        checked: present.map(key => definitions[key].label),
        sources: Object.freeze([...sources.values()])});
    });
    const review = items.filter(item => ["Data access", "Administration", "Metadata"].includes(item.category))
      .map(item => Object.freeze({label: item.label,
        finding: item.multipleSources ? "Multiple sources" : "Review recommended",
        detail: item.multipleSources
          ? `Granted by ${item.sources.length} sources; removing one would not remove it.`
          : `Granted only by ${item.sources[0]}.`}));
    return Object.freeze({items: Object.freeze(items), areas: Object.freeze(areas), review: Object.freeze(review)});
  }

  // --- GetObjectAccess (object matrix) ----------------------------------------

  async loadObjectAccess(core, {signal = null, objectApiName = null} = {}) {
    const retrievedAt = this.now();
    const ids = core.sources.map(source => source.id);
    const componentIds = [...new Set(core.sources.flatMap(source => (source.components || [])
      .filter(component => component.kind === "Permission set").map(component => component.id)))]
      .filter(id => !ids.includes(id));
    // Every object that can carry object permissions, so objects no source mentions are listed too.
    const catalogLoad = objectApiName ? Promise.resolve({catalog: null, error: null}) : this._permissionableObjects(signal);
    let rows = [];
    let coverage = core.sourceCoverage || core.coverage;
    let error = null;
    try {
      rows = ids.length ? await inBatches(ids, batch => this.capabilities.getObjectPermissions(batch,
        {objectApiNames: objectApiName ? [objectApiName] : null, allPages: true, signal}), signal) : [];
    } catch (caught) {
      rethrowCancel(caught);
      coverage = COVERAGE.UNAVAILABLE;
      error = failure(caught);
    }
    // Component rows explain which permission set inside a group grants it.
    let componentRows = [];
    if (componentIds.length && coverage !== COVERAGE.UNAVAILABLE) {
      try {
        componentRows = await inBatches(componentIds, batch => this.capabilities.getObjectPermissions(batch,
          {objectApiNames: objectApiName ? [objectApiName] : null, allPages: true, signal}), signal);
      } catch (skipped) {
        rethrowCancel(skipped);
        componentRows = [];
      }
    }
    const bySource = new Map(core.sources.map(source => [source.id, source]));
    const byObject = new Map();
    for (const record of rows) {
      const source = bySource.get(record.ParentId);
      // Salesforce's answer spells the field SobjectType; SOQL accepts any spelling, the JSON does not.
      const name = text(record.SobjectType);
      if (!source || !name) continue;
      const via = source.kind === SOURCE_KINDS.PERMISSION_SET_GROUP ? (source.components || [])
        .filter(component => componentRows.some(row => row.ParentId === component.id && row.SobjectType === name))
        .map(component => ({id: component.id,
          label: component.label,
          record: componentRows
            .find(row => row.ParentId === component.id && row.SobjectType === name)})) : [];
      const current = byObject.get(name) || [];
      current.push({source, record, via});
      byObject.set(name, current);
    }
    if (objectApiName && !byObject.has(objectApiName)) byObject.set(objectApiName, []);
    const {catalog, error: catalogError} = await catalogLoad;
    const labels = new Map((catalog || []).map(entry => [entry.apiName, entry.label]));
    const objectRow = (name, sourceRows) => {
      const permissions = Object.fromEntries(Object.entries(OBJECT_PERMISSION_FIELDS).map(([key, definition]) => [key,
        combinePermission(sourceRows.map(row => ({source: row.source,
          value: bool(row.record[definition.field]),
          via: row.via.filter(item => item.record?.[definition.field] === true).map(item => ({id: item.id, label: item.label}))
        })), coverage)]));
      return Object.freeze({apiName: name,
        label: labels.get(name) || name,
        permissions: Object.freeze(permissions),
        summary: accessSummary(permissions, OBJECT_PERMISSION_FIELDS)});
    };
    const tableRows = [...byObject.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, sourceRows]) => objectRow(name, sourceRows));
    // `rows` stays the objects some source mentions (exports, comparisons, counts); `listed` adds
    // every other object in the org, whose access is then Not detected (or Unknown when evidence is missing).
    const listed = catalog
      ? [...tableRows, ...catalog.filter(entry => !byObject.has(entry.apiName)).map(entry => objectRow(entry.apiName, []))]
        .sort((a, b) => a.label.localeCompare(b.label) || a.apiName.localeCompare(b.apiName))
      : tableRows;
    const counts = Object.fromEntries(Object.keys(OBJECT_PERMISSION_FIELDS).map(key => [key,
      tableRows.filter(row => row.permissions[key].granted).length]));
    const reasons = [error?.message || (coverage === COVERAGE.COMPLETE ? null
      : "Some permission sources could not be read; missing grants are Unknown."),
    catalogError ? "The org's list of objects was unavailable, so only objects with permission rows are listed." : null].filter(Boolean);
    return Object.freeze({rows: Object.freeze(tableRows),
      listed: Object.freeze(listed),
      counts,
      coverage,
      error,
      evidence: sectionEvidence({source: "Salesforce REST API",
        method: "ObjectPermissions for the user's profile, permission sets and permission set groups"
          + (catalog ? ", and every object that can have object permissions (ObjectPermissions describe)" : ""),
        retrievedAt,
        coverage,
        reason: reasons.join(" ") || null})});
  }

  /** The org's objects that can carry object permissions: the SobjectType picklist of ObjectPermissions. */
  async _permissionableObjects(signal) {
    try {
      const describe = await this.capabilities.describeObject("ObjectPermissions", {signal});
      const field = (describe?.fields || []).find(item => String(item.name).toLowerCase() === "sobjecttype");
      const catalog = (field?.picklistValues || []).filter(entry => entry.active !== false && API_NAME.test(text(entry.value) || ""))
        .map(entry => Object.freeze({apiName: entry.value, label: text(entry.label) || entry.value}));
      return {catalog: catalog.length ? catalog : null, error: null};
    } catch (caught) {
      rethrowCancel(caught);
      return {catalog: null, error: failure(caught)};
    }
  }

  // --- GetFieldAccess (lazy, one object) --------------------------------------

  async loadFieldAccess(core, objectApiName, objectAccess = null, {signal = null} = {}) {
    const retrievedAt = this.now();
    const ids = core.sources.map(source => source.id);
    let describe = null;
    let describeError = null;
    try {
      describe = await this.capabilities.describeObject(objectApiName, {signal});
    } catch (caught) {
      rethrowCancel(caught);
      describeError = failure(caught);
    }
    let rows = [];
    let coverage = core.sourceCoverage || core.coverage;
    let error = null;
    try {
      rows = ids.length ? await inBatches(ids, batch => this.capabilities.getFieldPermissions(batch,
        {objectApiNames: [objectApiName], allPages: true, signal}), signal) : [];
    } catch (caught) {
      rethrowCancel(caught);
      coverage = COVERAGE.UNAVAILABLE;
      error = failure(caught);
    }
    const bySource = new Map(core.sources.map(source => [source.id, source]));
    const byField = new Map();
    for (const record of rows) {
      const source = bySource.get(record.ParentId);
      const name = text(record.Field);
      if (!source || !name) continue;
      const current = byField.get(name) || [];
      current.push({source, record});
      byField.set(name, current);
    }
    const objectRow = objectAccess?.rows?.find(row => row.apiName === objectApiName) || null;
    const describedFields = describe?.fields || [];
    const names = describedFields.length
      ? describedFields.map(field => `${objectApiName}.${field.name}`)
      : [...byField.keys()];
    const fieldRows = names.map(qualified => {
      const [, fieldName] = qualified.split(".");
      const field = describedFields.find(item => item.name === fieldName) || null;
      const required = field ? field.nillable === false && field.createable === true && field.defaultedOnCreate !== true : null;
      if (field && field.permissionable === false) {
        // Not controlled by field-level security: follows object access.
        const read = objectRow?.permissions.read || combinePermission([], objectAccess ? objectAccess.coverage : COVERAGE.PARTIAL);
        const editable = field.updateable === true || field.createable === true;
        const edit = editable ? (objectRow?.permissions.edit || combinePermission([], objectAccess ? objectAccess.coverage
          : COVERAGE.PARTIAL)) : combinePermission([{source: {id: "field", kind: "Field", label: "Read-only field"},
          value: false}], COVERAGE.COMPLETE);
        return Object.freeze({apiName: qualified,
          label: text(field.label) || fieldName,
          type: text(field.type),
          required,
          permissionable: false,
          permissions: Object.freeze({read, edit}),
          note: editable ? "This field is not controlled by field-level security; it follows object access."
          : "This field is read-only (system or calculated); nobody edits it directly."});
      }
      const sourceRows = byField.get(qualified) || [];
      const permissions = Object.freeze(Object.fromEntries(Object.entries(FIELD_PERMISSION_FIELDS).map(([key, definition]) => [key,
        combinePermission(sourceRows.map(row => ({source: row.source, value: bool(row.record[definition.field])})), coverage)])));
      return Object.freeze({apiName: qualified,
        label: text(field?.label) || fieldName,
        type: text(field?.type),
        required,
        permissionable: field ? field.permissionable !== false : null,
        permissions,
        note: null});
    });
    return Object.freeze({object: objectApiName,
      rows: Object.freeze(fieldRows),
      coverage,
      error,
      describeError,
      counts: {readable: fieldRows.filter(row => row.permissions.read.granted).length,
        editable: fieldRows.filter(row => row.permissions.edit.granted).length},
      evidence: sectionEvidence({source: "Salesforce REST API",
        method: `FieldPermissions (${objectApiName}) + object describe`,
        retrievedAt,
        coverage,
        reason: error?.message || (describeError
          ? "The object describe was unavailable; only fields with permission rows are listed." : null)})});
  }

  /**
   * Field access on every object at once: each field one of the user's permission sources mentions
   * (FieldPermissions has no rows for fields nobody can read). Labels and fields without any row need
   * the object's describe, so they come with loadFieldAccess for one object.
   */
  async loadAllFieldAccess(core, {signal = null} = {}) {
    const retrievedAt = this.now();
    const ids = core.sources.map(source => source.id);
    let rows = [];
    let coverage = core.sourceCoverage || core.coverage;
    let error = null;
    try {
      rows = ids.length ? await inBatches(ids, batch => this.capabilities.getFieldPermissions(batch, {allPages: true, signal}), signal) : [];
    } catch (caught) {
      rethrowCancel(caught);
      coverage = COVERAGE.UNAVAILABLE;
      error = failure(caught);
    }
    const bySource = new Map(core.sources.map(source => [source.id, source]));
    const byField = new Map();
    for (const record of rows) {
      const source = bySource.get(record.ParentId);
      const name = text(record.Field);
      if (!source || !name || !name.includes(".")) continue;
      const current = byField.get(name) || [];
      current.push({source, record});
      byField.set(name, current);
    }
    const fieldRows = [...byField.entries()].map(([qualified, sourceRows]) => {
      const [object, ...rest] = qualified.split(".");
      const permissions = Object.freeze(Object.fromEntries(Object.entries(FIELD_PERMISSION_FIELDS).map(([key, definition]) => [key,
        combinePermission(sourceRows.map(row => ({source: row.source, value: bool(row.record[definition.field])})), coverage)])));
      return Object.freeze({apiName: qualified, object, field: rest.join("."), permissions, note: null});
    }).sort((a, b) => a.object.localeCompare(b.object) || a.field.localeCompare(b.field));
    return Object.freeze({rows: Object.freeze(fieldRows),
      coverage,
      error,
      counts: {readable: fieldRows.filter(row => row.permissions.read.granted).length,
        editable: fieldRows.filter(row => row.permissions.edit.granted).length,
        objects: new Set(fieldRows.map(row => row.object)).size},
      evidence: sectionEvidence({source: "Salesforce REST API",
        method: "FieldPermissions on every object, for the user's profile, permission sets and permission set groups",
        retrievedAt,
        coverage,
        reason: error?.message || (coverage === COVERAGE.COMPLETE ? null
        : "Some permission sources could not be read; missing grants are Unknown.")})});
  }

  // --- Setup entity access: Apex, Visualforce, flows, apps, custom permissions

  async loadSetupAccess(core, {signal = null} = {}) {
    const retrievedAt = this.now();
    const ids = core.sources.map(source => source.id);
    let rows = [];
    let tabs = [];
    let coverage = core.sourceCoverage || core.coverage;
    let error = null;
    try {
      rows = ids.length ? await inBatches(ids, batch => this.capabilities.getSetupEntityAccess(batch,
        {allPages: true, signal}), signal) : [];
    } catch (caught) {
      rethrowCancel(caught);
      coverage = COVERAGE.UNAVAILABLE;
      error = failure(caught);
    }
    let tabError = null;
    try {
      tabs = ids.length ? await inBatches(ids, batch => this.capabilities.getPermissionSetTabSettings(batch,
        {allPages: true, signal}), signal) : [];
    } catch (caught) {
      rethrowCancel(caught);
      tabError = failure(caught);
    }
    const bySource = new Map(core.sources.map(source => [source.id, source]));
    const byType = new Map();
    for (const record of rows) {
      const source = bySource.get(record.ParentId);
      const id = text(record.SetupEntityId);
      if (!source || !id) continue;
      const type = text(record.SetupEntityType) || "SetupEntity";
      const perType = byType.get(type) || new Map();
      const current = perType.get(id) || {id, type, name: text(record.SetupEntity?.Name), sources: []};
      current.sources.push(source);
      perType.set(id, current);
      byType.set(type, perType);
    }
    const details = new Map();
    for (const [type, entries] of byType.entries()) {
      const entityIds = [...entries.keys()];
      try {
        const records = await inBatches(entityIds, batch => this.capabilities.getSetupEntityDetails(type, batch, {signal}), signal);
        for (const record of records) details.set(record.Id || record.DurableId, record);
      } catch (skipped) {
        rethrowCancel(skipped);
        // Unsupported or unreadable type: entries keep their Id and SetupEntity name.
      }
    }
    const describeEntity = (entry) => {
      const record = details.get(entry.id) || {};
      return Object.freeze({id: entry.id,
        type: entry.type,
        label: text(record.Label) || text(record.MasterLabel) || text(record.Name) || entry.name || entry.id,
        apiName: text(record.ApiName) || text(record.DeveloperName) || text(record.Name) || entry.name || null,
        namespace: text(record.NamespacePrefix),
        status: text(record.Status),
        record,
        access: combinePermission(entry.sources.map(source => ({source, value: true})), coverage)});
    };
    const list = type => [...(byType.get(type)?.values() || [])].map(describeEntity)
      .sort((a, b) => String(a.label).localeCompare(String(b.label)));
    const known = new Set(["ApexClass", "ApexPage", "FlowDefinition", "TabSet", "CustomPermission", "ConnectedApplication"]);
    const other = [...byType.keys()].filter(type => !known.has(type)).flatMap(type => list(type));
    const tabRows = tabs.map(record => ({name: text(record.Name),
      visibility: text(record.Visibility),
      source: bySource.get(record.ParentId)})).filter(item => item.name && item.source)
      .sort((a, b) => a.name.localeCompare(b.name));
    return Object.freeze({apexClasses: list("ApexClass"),
      pages: list("ApexPage"),
      flows: list("FlowDefinition"),
      apps: list("TabSet"),
      customPermissions: list("CustomPermission"),
      connectedApps: list("ConnectedApplication"),
      other,
      tabs: Object.freeze(tabRows),
      coverage,
      error,
      tabError,
      evidence: sectionEvidence({source: "Salesforce REST API",
        method: "SetupEntityAccess + PermissionSetTabSetting for the user's permission sources",
        retrievedAt,
        coverage,
        reason: error?.message || null}),
      limitations: Object.freeze([
        "Apex classes, Visualforce pages and apps are listed when a permission source grants them explicitly.",
        "Tab visibility does not by itself grant access to the object or its records."
      ])});
  }

  // --- GetFlowAccess ------------------------------------------------------------

  /**
   * Flow access. A flow granted to one of the user's permission sources can be
   * run. Otherwise Run Flows lets the user run it only if the flow does not
   * restrict access to enabled profiles or permission sets; that flag lives in
   * the flow's metadata and is read per flow (loadFlowDetail), so until then
   * such flows are Unknown, never assumed runnable.
   */
  async loadFlowAccess(core, setupAccess, {signal = null} = {}) {
    const retrievedAt = this.now();
    let flows = [];
    let error = null;
    try {
      flows = (await this.capabilities.listFlowDefinitionViews({signal}))?.records || [];
    } catch (caught) {
      rethrowCancel(caught);
      error = failure(caught);
    }
    const runFlows = core.systemPermissions.RunFlow || null;
    const specific = new Map((setupAccess?.flows || []).map(item => [item.id, item]));
    const rows = flows.map(flow => this._flowRow(flow, specific.get(flow.DurableId), runFlows, setupAccess, null));
    // Flows granted explicitly but missing from the list (e.g. not visible) still show.
    for (const [id, item] of specific.entries()) {
      if (!rows.some(row => row.id === id)) {
        rows.push(this._flowRow({DurableId: id, ApiName: item.apiName, Label: item.label}, item, runFlows, setupAccess, null));
      }
    }
    rows.sort((a, b) => String(a.label).localeCompare(String(b.label)));
    const coverage = error ? COVERAGE.UNAVAILABLE : (setupAccess?.coverage || COVERAGE.PARTIAL);
    return Object.freeze({rows: Object.freeze(rows),
      runFlows,
      coverage,
      error,
      counts: {runnable: rows.filter(row => row.run.granted).length,
        unknown: rows.filter(row => row.run.state === ACCESS_STATES.UNKNOWN).length,
        automatic: rows.filter(row => row.automatic).length},
      evidence: sectionEvidence({source: "Salesforce REST API",
        method: "FlowDefinitionView + SetupEntityAccess (FlowDefinition) + PermissionSet.PermissionsRunFlow",
        retrievedAt,
        coverage,
        reason: error?.message || null})});
  }

  _flowRow(flow, specific, runFlows, setupAccess, restricted) {
    const automatic = Boolean(known(flow.TriggerType)) || ["Workflow", "CustomEvent", "InvocableProcess"]
      .includes(known(flow.ProcessType));
    const setupCoverage = setupAccess?.coverage || COVERAGE.PARTIAL;
    let run;
    let reason;
    if (specific?.access?.granted) {
      run = specific.access;
      reason = "Enabled for this user by a profile or permission set (flow access).";
    } else if (automatic) {
      run = Object.freeze({state: ACCESS_STATES.NOT_DETECTED,
        granted: false,
        sources: Object.freeze([]),
        notes: "Runs automatically (record change, schedule or event), not started by a user."});
      reason = run.notes;
    } else if (runFlows?.granted) {
      if (restricted === false) {
        run = Object.freeze({...runFlows, notes: "Run Flows is granted and this flow does not restrict access."});
        reason = run.notes;
      } else if (restricted === true) {
        run = combinePermission([], setupCoverage);
        reason = "This flow restricts access to enabled profiles or permission sets, and none of the user's grants it.";
      } else {
        run = Object.freeze({state: ACCESS_STATES.UNKNOWN,
          granted: false,
          sources: Object.freeze([]),
          notes: "Run Flows is granted, but this flow may restrict access to enabled profiles or permission sets. Open the flow to check."});
        reason = run.notes;
      }
    } else if (runFlows && [ACCESS_STATES.UNKNOWN, ACCESS_STATES.UNAVAILABLE].includes(runFlows.state)) {
      run = Object.freeze({state: runFlows.state,
        granted: false,
        sources: Object.freeze([]),
        notes: "Run Flows could not be determined for this user."});
      reason = run.notes;
    } else {
      run = combinePermission([], setupCoverage);
      reason = "No flow access and no Run Flows permission detected.";
    }
    return Object.freeze({id: text(flow.DurableId),
      apiName: text(flow.ApiName),
      label: text(flow.Label) || text(flow.ApiName),
      type: known(flow.ProcessType),
      trigger: known(flow.TriggerType),
      active: bool(flow.IsActive) ?? (flow.Status === "Active" ? true : (flow.Status === "Inactive" ? false : null)),
      activeVersionId: text(flow.ActiveVersionId),
      latestVersionId: text(flow.LatestVersionId),
      version: flow.LatestVersionNumber ?? flow.VersionNumber ?? null,
      lastModified: text(flow.LastModifiedDate),
      specificAccess: Boolean(specific?.access?.granted),
      specificSources: specific?.access?.sources || [],
      automatic,
      restricted,
      run,
      reason});
  }

  /** One flow: restriction flag, run mode, referenced objects/Apex/subflows, likely failure reasons. */
  async loadFlowDetail(core, flowRow, setupAccess, objectAccess = null, {signal = null} = {}) {
    const versionId = flowRow.activeVersionId || flowRow.latestVersionId;
    const retrievedAt = this.now();
    if (!versionId) {
      return Object.freeze({row: flowRow,
        error: {category: ERROR_CATEGORIES.MALFORMED_RESPONSE,
          message: "This flow has no version to read."}});
    }
    let version = null;
    try {
      version = await this.capabilities.getFlowVersion(versionId, {signal});
    } catch (caught) {
      rethrowCancel(caught);
      return Object.freeze({row: flowRow, error: failure(caught)});
    }
    const metadata = version?.Metadata || {};
    const restricted = typeof metadata.isAdditionalPermissionRequiredToRun === "boolean"
      ? metadata.isAdditionalPermissionRequiredToRun : null;
    const runFlows = core.systemPermissions.RunFlow || null;
    const specific = (setupAccess?.flows || []).find(item => item.id === flowRow.id);
    const row = this._flowRow({DurableId: flowRow.id,
      ApiName: flowRow.apiName,
      Label: flowRow.label,
      ProcessType: version?.ProcessType || flowRow.type,
      TriggerType: flowRow.trigger,
      IsActive: flowRow.active,
      ActiveVersionId: flowRow.activeVersionId,
      LatestVersionId: flowRow.latestVersionId,
      VersionNumber: version?.VersionNumber ?? flowRow.version}, specific, runFlows, setupAccess, restricted);
    const list = value => Array.isArray(value) ? value : (value ? [value] : []);
    const objects = new Set();
    for (const key of ["recordLookups", "recordCreates", "recordUpdates", "recordDeletes"]) {
      for (const element of list(metadata[key])) if (text(element?.object)) objects.add(element.object);
    }
    const apex = [...new Set(list(metadata.actionCalls).filter(item => item?.actionType === "apex")
      .map(item => text(item.actionName)).filter(Boolean))];
    const subflows = [...new Set(list(metadata.subflows).map(item => text(item?.flowName)).filter(Boolean))];
    const fields = [...new Set(list(metadata.recordLookups).flatMap(item => list(item?.queriedFields)
      .map(field => item.object ? `${item.object}.${field}` : null)).filter(Boolean))];
    const runInMode = text(metadata.runInMode) || "DefaultMode";
    const userContext = runInMode === "DefaultMode" && (row.type === "Flow" || row.type === "ScreenFlow" || !row.automatic);
    const failureReasons = [];
    if (userContext && objectAccess) {
      for (const object of objects) {
        const access = objectAccess.rows.find(item => item.apiName === object);
        if (!access?.permissions.read.granted) failureReasons.push(`No effective Read on ${object} detected.`);
      }
    }
    return Object.freeze({row,
      restricted,
      runInMode,
      userContext,
      objects: [...objects].sort(),
      apex,
      subflows,
      fields,
      failureReasons,
      description: text(metadata.description),
      evidence: sectionEvidence({source: "Salesforce Tooling API",
        method: "Flow.Metadata (one version)",
        retrievedAt,
        coverage: restricted === null ? COVERAGE.PARTIAL : COVERAGE.COMPLETE,
        reason: restricted === null ? "The flow's metadata did not state whether access is restricted." : null})});
  }

  // --- Ownership / created records ---------------------------------------------

  async loadOwnership(core, objectApiNames = DEFAULT_OWNERSHIP_OBJECTS, {signal = null} = {}) {
    const retrievedAt = this.now();
    let global = null;
    try {
      global = await this.capabilities.describeGlobal({signal});
    } catch (skipped) {
      rethrowCancel(skipped);
      global = null;
    }
    const known = new Map((global?.sobjects || []).map(item => [item.name, item]));
    const rows = [];
    for (const name of objectApiNames) {
      throwIfCancelled(signal);
      const described = known.get(name);
      if (global && (!described || described.queryable === false)) continue;
      const counts = await Promise.all(["owned", "created"].map(relation => this.capabilities
        .countUserRecords(name, relation, core.identity.id, {signal})
        .then(result => ({relation, count: Number.isFinite(result?.totalSize) ? result.totalSize : null, error: null}))
        .catch(error => ({relation, count: null, error: failure(error)}))));
      const owned = counts.find(item => item.relation === "owned");
      const created = counts.find(item => item.relation === "created");
      rows.push(Object.freeze({object: name,
        label: text(described?.label) || name,
        owned: owned.count,
        created: created.count,
        ownedError: owned.error,
        createdError: created.error}));
    }
    return Object.freeze({rows: Object.freeze(rows),
      evidence: sectionEvidence({source: "Salesforce REST API",
        method: "SELECT COUNT() ... WHERE OwnerId / CreatedById",
        retrievedAt,
        coverage: COVERAGE.PARTIAL,
        reason: OWNERSHIP_VISIBILITY})});
  }

  async listUserRecords(core, objectApiName, relation, {limit = 25, offset = 0, signal = null} = {}) {
    let nameField = null;
    try {
      const describe = await this.capabilities.describeObject(objectApiName, {signal});
      nameField = (describe?.fields || []).find(field => field.nameField === true)?.name || null;
    } catch (skipped) {
      rethrowCancel(skipped);
      nameField = null;
    }
    const response = await this.capabilities.listUserRecords(objectApiName, relation, core.identity.id,
      {nameField, limit: limit + 1, offset, signal});
    const records = response?.records || [];
    return Object.freeze({object: objectApiName,
      relation,
      nameField,
      offset,
      limit,
      hasMore: records.length > limit,
      rows: Object.freeze(records.slice(0, limit).map(record => ({id: record.Id,
        name: nameField ? text(record[nameField]) : null,
        ownerId: text(record.OwnerId),
        createdById: text(record.CreatedById),
        createdDate: text(record.CreatedDate),
        lastModifiedDate: text(record.LastModifiedDate)})))});
  }

  // --- GetRecordAccess (why can this user see this record?) --------------------

  async explainRecordAccess(core, recordId, objectAccess = null, {signal = null, objectApiName: knownObject = null} = {}) {
    if (!SALESFORCE_ID.test(String(recordId || ""))) throw new TypeError("Enter a 15- or 18-character record Id");
    const retrievedAt = this.now();
    // A caller that already knows the object (e.g. from a record page URL) skips the global describe.
    let objectApiName = API_NAME.test(String(knownObject || "")) ? knownObject : null;
    if (!objectApiName) {
      try {
        const global = await this.capabilities.describeGlobal({signal});
        objectApiName = (global?.sobjects || []).find(item => item.keyPrefix && recordId.startsWith(item.keyPrefix))?.name || null;
      } catch (skipped) {
        rethrowCancel(skipped);
        objectApiName = null;
      }
    }
    const verdictResponse = await this.capabilities.getUserRecordAccess(core.identity.id, [recordId], {signal});
    const verdict = verdictResponse?.records?.[0] || null;
    const mechanisms = [];
    const unobserved = [];
    if (objectApiName) {
      try {
        const owner = (await this.capabilities.getRecordOwner(objectApiName, recordId, {signal}))?.records?.[0];
        if (owner?.OwnerId && owner.OwnerId.slice(0, 15) === core.identity.id.slice(0, 15)) {
          mechanisms.push({mechanism: "Owner", detail: "The user owns this record.", verified: true});
        } else if (owner?.OwnerId) {
          mechanisms.push({mechanism: "Not the owner", detail: `Owned by ${owner.OwnerId}.`, verified: true, informational: true});
        }
      } catch (error) {
        rethrowCancel(error);
        unobserved.push(`Record owner: ${failure(error).message}`);
      }
      let roleGroups = [];
      if (core.identity.roleId) {
        try {
          roleGroups = (await this.capabilities.getRoleGroups(core.identity.roleId, {signal}))?.records || [];
        } catch (skipped) {
          rethrowCancel(skipped);
          roleGroups = [];
        }
      }
      const principals = new Map([[core.identity.id.slice(0, 15), "the user directly"],
        ...core.groups.map(group => [String(group.id).slice(0, 15), `${group.type || "Group"}: ${group.name}`]),
        ...roleGroups.map(group => [String(group.Id).slice(0, 15), `the user's role (${group.Type})`])]);
      try {
        const shares = (await this.capabilities.getRecordShares(objectApiName, recordId, {signal}))?.records || [];
        for (const share of shares) {
          const who = principals.get(String(share.UserOrGroupId || "").slice(0, 15));
          if (!who) continue;
          const level = Object.entries(share).find(([key]) => /AccessLevel$/.test(key))?.[1] || null;
          mechanisms.push({mechanism: `Share: ${share.RowCause || "Unknown reason"}`,
            detail: `${level || "Access"} granted to ${who}.`,
            verified: true});
        }
      } catch (error) {
        rethrowCancel(error);
        unobserved.push(`Share rows: ${failure(error).message}`);
      }
      const objectRow = objectAccess?.rows?.find(row => row.apiName === objectApiName);
      if (objectRow?.permissions.modifyAll.granted) {
        mechanisms.push({mechanism: "Modify All (object)",
          detail: `Granted by ${objectRow.permissions.modifyAll.sources
            .map(source => source.label).join(", ")}.`,
          verified: true});
      } else if (objectRow?.permissions.viewAll.granted) {
        mechanisms.push({mechanism: "View All (object)",
          detail: `Granted by ${objectRow.permissions.viewAll.sources
            .map(source => source.label).join(", ")}.`,
          verified: true});
      }
    } else {
      unobserved.push("The record's object could not be identified from its Id prefix.");
    }
    for (const key of ["ModifyAllData", "ViewAllData"]) {
      const entry = core.systemPermissions[key];
      if (entry?.granted) {
        mechanisms.push({mechanism: core.systemDefinitions[key]?.label || key,
          detail: `Granted by ${entry.sources.map(source => source.label).join(", ")}.`,
          verified: true});
      }
    }
    const explaining = mechanisms.filter(item => !item.informational);
    const hasAccess = verdict?.HasReadAccess === true;
    const explained = !hasAccess || explaining.length > 0;
    return Object.freeze({recordId,
      object: objectApiName,
      verdict: verdict ? Object.freeze({read: bool(verdict.HasReadAccess),
        edit: bool(verdict.HasEditAccess),
        delete: bool(verdict.HasDeleteAccess),
        transfer: bool(verdict.HasTransferAccess),
        all: bool(verdict.HasAllAccess),
        maxAccessLevel: text(verdict.MaxAccessLevel)}) : null,
      mechanisms: Object.freeze(mechanisms),
      unobserved: Object.freeze(unobserved),
      explanation: hasAccess ? (explaining.length ? "Explained" : "Partially explained") : "No access",
      caveat: RECORD_ACCESS_CAVEAT,
      evidence: sectionEvidence({source: "Salesforce REST API",
        method: "UserRecordAccess (Salesforce's verdict) + owner + share rows + group/role membership",
        retrievedAt,
        coverage: verdict ? (explained ? COVERAGE.COMPLETE : COVERAGE.PARTIAL) : COVERAGE.UNAVAILABLE,
        reason: explained ? null : "Salesforce grants access through a mechanism not observable here (see caveat)."})});
  }

  // --- Activity ----------------------------------------------------------------------

  async loadLoginHistory(core, {limit = 20, signal = null} = {}) {
    const retrievedAt = this.now();
    const response = await this.capabilities.getLoginHistory(core.identity.id, {limit, signal});
    return Object.freeze({rows: Object.freeze((response?.records || []).map(record => ({time: text(record.LoginTime),
      type: text(record.LoginType),
      status: text(record.Status),
      application: text(record.Application),
      browser: text(record.Browser),
      platform: text(record.Platform),
      sourceIp: text(record.SourceIp),
      loginUrl: text(record.LoginUrl)}))),
    evidence: sectionEvidence({source: "Salesforce REST API", method: "LoginHistory (most recent first)", retrievedAt})});
  }

  // --- Reverse lookups -------------------------------------------------------------

  /** Who can <permission> on an object ("Who can edit Account?"). */
  async findUsersWithObjectAccess(objectApiName, permission = "read", options = {}) {
    const report = await this.analysis.analyze({mode: PERMISSION_MODES.OBJECT, subject: objectApiName, ...options});
    return reverseResult(report, permission);
  }

  /** Who can read / edit a field ("Who can edit Account.AnnualRevenue?"). */
  async findUsersWithFieldAccess(fieldApiName, permission = "read", options = {}) {
    const report = await this.analysis.analyze({mode: PERMISSION_MODES.FIELD, subject: fieldApiName, ...options});
    return reverseResult(report, permission);
  }

  /** Who holds a system permission, any the org exposes ("Who has API Enabled?"). */
  async findUsersWithSystemPermission(key, options = {}) {
    const report = await this.analysis.analyze({mode: PERMISSION_MODES.PERMISSION, subject: key, ...options});
    return Object.freeze({report,
      users: report.entries.map(entry => ({user: entry.subject,
        sources: entry.permission.sources.map(source => source.component?.label || source.component?.apiName)}))});
  }

  /**
   * Who can run a flow through flow access (profiles / permission sets that
   * enable it). Users with only Run Flows can also run it when the flow does
   * not restrict access; that population is the Run Flows system permission.
   */
  async findUsersWithFlowAccess(flowDefinitionId, {signal = null} = {}) {
    const rows = (await this.capabilities.getSetupEntityAccessForEntity(flowDefinitionId, {signal}))?.records || [];
    const parentIds = [...new Set(rows.map(row => row.ParentId).filter(Boolean))];
    const report = parentIds.length ? await this.analysis.usersForPermissionSources(parentIds, {signal})
      : {users: [], states: {}};
    return Object.freeze({flowDefinitionId,
      grantingSources: parentIds.length,
      users: report.users.map(item => ({user: item.user,
        sources: item.sources.map(source => source.component.label || source.component.apiName)})),
      states: report.states,
      note: "Users with Run Flows can also run this flow when it does not restrict access to enabled profiles or permission sets."});
  }

  /** What a permission set grants, and who receives it. */
  async permissionSetImpact(permissionSetId, {signal = null} = {}) {
    const definitions = await this._systemDefinitions(signal);
    const detail = (await this.capabilities.getPermissionSetDetails([permissionSetId],
      {signal, systemPermissionFields: Object.values(definitions).map(item => item.field)}))?.records?.[0];
    if (!detail) throw new SalesforceError(ERROR_CATEGORIES.MALFORMED_RESPONSE, "Salesforce did not return this permission set.");
    const [assignments, objects, setup] = await Promise.all([
      this.capabilities.getPermissionAssignmentsForSets([permissionSetId], {signal}).then(result => result?.records || []),
      this.capabilities.getObjectPermissions([permissionSetId], {allPages: true, signal}).then(result => result?.records || []),
      this.capabilities.getSetupEntityAccess([permissionSetId], {allPages: true, signal}).then(result => result?.records || [])
    ]);
    return Object.freeze({id: detail.Id,
      label: text(detail.Label) || text(detail.Name),
      apiName: text(detail.Name),
      isProfile: detail.IsOwnedByProfile === true,
      systemPermissions: Object.entries(definitions).filter(([, item]) => detail[item.field] === true)
        .map(([key, item]) => ({key, label: item.label, highImpact: Boolean(HIGH_IMPACT_PERMISSIONS[key])})),
      objects: objects.map(row => ({object: row.SobjectType,
        ...Object.fromEntries(Object.entries(OBJECT_PERMISSION_FIELDS)
          .map(([key, item]) => [key, row[item.field] === true]))})),
      setupEntities: setup.length,
      users: assignments.map(row => ({id: row.AssigneeId,
        name: text(row.Assignee?.Name) || row.AssigneeId,
        username: text(row.Assignee?.Username),
        active: bool(row.Assignee?.IsActive),
        viaGroup: text(row.PermissionSetGroupId)})),
      note: "Users receive these permissions directly or through a Permission Set Group that contains it."});
  }

  async _systemDefinitions(signal) {
    try {
      return systemDefinitionsFromDescribe(await this.capabilities.getPermissionSetDescribe({signal})) || SYSTEM_PERMISSIONS;
    } catch (skipped) {
      rethrowCancel(skipped);
      return SYSTEM_PERMISSIONS;
    }
  }

  // --- internals ----------------------------------------------------------------------

  async _optional(states, key, loader) {
    try {
      const value = await loader();
      states[key] = {state: "available", count: Array.isArray(value) ? value.length : undefined};
      return value;
    } catch (error) {
      rethrowCancel(error);
      if (error?.category === ERROR_CATEGORIES.CANCELLED) throw error;
      states[key] = {state: "unavailable", error: failure(error)};
      return null;
    }
  }

  async _cached(key, forceRefresh, worker) {
    const cached = await this.cacheStore.read(key, {maxAgeMs: this.cacheMaxAgeMs, now: this.now()});
    if (!forceRefresh && cached.state === CACHE_STATES.FRESH) {
      return {...cached.entry.data, cacheState: CACHE_STATES.FRESH};
    }
    try {
      const result = await worker();
      await this.cacheStore.set(key, makeCacheEntry(result, {now: result.retrievedAt,
        orgId: this.orgId,
        source: "Live Salesforce user access"}));
      return result;
    } catch (error) {
      rethrowCancel(error);
      if (cached.entry?.data && error?.category !== ERROR_CATEGORIES.CANCELLED) {
        return {...cached.entry.data, cacheState: CACHE_STATES.STALE, refreshError: failure(error)};
      }
      throw error;
    }
  }
}

function reverseResult(report, permission) {
  return Object.freeze({report,
    permission,
    users: report.entries.filter(entry => entry.access.permissions[permission]?.state === ACCESS_STATES.GRANTED)
      .map(entry => ({user: entry.subject,
        sources: entry.access.permissions[permission].sources
          .map(source => source.component?.label || source.component?.apiName)})),
    unknown: report.entries.filter(entry => [ACCESS_STATES.UNKNOWN, ACCESS_STATES.UNAVAILABLE]
      .includes(entry.access.permissions[permission]?.state)).length});
}
