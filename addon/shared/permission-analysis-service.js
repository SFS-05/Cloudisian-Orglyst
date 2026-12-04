/**
 * Evidence-first Salesforce permission analysis.
 *
 * Salesforce transport is injected through SalesforceCapabilityLayer. The
 * service aggregates additive grants locally and never converts missing rows
 * or failed queries into a denial.
 */
import {createComponent, COMPONENT_TYPES} from "./component-model.js";
import {createRelationship, RELATIONSHIP_TYPES} from "./relationship-model.js";
import {createEvidence, EVIDENCE_CONFIDENCE, EVIDENCE_SOURCE_TYPES} from "./evidence-model.js";
import {CacheStore, CACHE_STATES, makeCacheEntry} from "./cache.js";
import {ERROR_CATEGORIES, SalesforceError} from "./errors.js";

export const PERMISSION_MODES = Object.freeze({
  USER: "user",
  OBJECT: "object",
  FIELD: "field",
  PERMISSION: "permission"
});

export const PERMISSION_STATES = Object.freeze({
  GRANTED: "Granted",
  NOT_GRANTED: "Not Granted",
  NOT_DETECTED: "Not Detected",
  UNKNOWN: "Unknown",
  UNAVAILABLE: "Unavailable"
});

export const OBJECT_PERMISSION_FIELDS = Object.freeze({
  read: Object.freeze({field: "PermissionsRead", label: "Read"}),
  create: Object.freeze({field: "PermissionsCreate", label: "Create"}),
  edit: Object.freeze({field: "PermissionsEdit", label: "Edit"}),
  delete: Object.freeze({field: "PermissionsDelete", label: "Delete"}),
  viewAll: Object.freeze({field: "PermissionsViewAllRecords", label: "View All"}),
  modifyAll: Object.freeze({field: "PermissionsModifyAllRecords", label: "Modify All"})
});

export const FIELD_PERMISSION_FIELDS = Object.freeze({
  read: Object.freeze({field: "PermissionsRead", label: "Read"}),
  edit: Object.freeze({field: "PermissionsEdit", label: "Edit"})
});

export const SYSTEM_PERMISSIONS = Object.freeze({
  ModifyAllData: Object.freeze({field: "PermissionsModifyAllData", label: "Modify All Data", highPrivilege: true}),
  ViewAllData: Object.freeze({field: "PermissionsViewAllData", label: "View All Data", highPrivilege: true}),
  ManageUsers: Object.freeze({field: "PermissionsManageUsers", label: "Manage Users", highPrivilege: true}),
  CustomizeApplication: Object.freeze({field: "PermissionsCustomizeApplication", label: "Customize Application", highPrivilege: true}),
  ApiEnabled: Object.freeze({field: "PermissionsApiEnabled", label: "API Enabled", highPrivilege: false})
});

const SALESFORCE_ID = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;
const DATA_ACCESS_LIMITATION = "Effective record access can also depend on sharing, ownership, role hierarchy, teams, territories, restriction rules, licenses, and runtime context.";
const GROUP_LIMITATION = "Permission Set Group components and muting permission sets are not expanded in this version; group-derived evidence is marked unknown when encountered.";

function text(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function readablePermissionLabel(value) {
  return String(value || "Permission")
    .replace(/^Permissions/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replaceAll("_", " ");
}

function systemPermissionDefinitionsFromDescribe(description) {
  const knownByField = new Map(Object.values(SYSTEM_PERMISSIONS).map(item => [item.field, item]));
  const definitions = {};
  for (const field of description?.fields || []) {
    if (field?.type !== "boolean" || !/^Permissions[A-Za-z0-9_]+$/.test(field?.name || "")) continue;
    const key = field.name.slice("Permissions".length);
    const known = knownByField.get(field.name);
    definitions[key] = Object.freeze({field: field.name,
      label: text(field.label) || known?.label || readablePermissionLabel(field.name),
      highPrivilege: known?.highPrivilege === true});
  }
  return Object.keys(definitions).length ? Object.freeze(definitions) : SYSTEM_PERMISSIONS;
}

function sourceError(error) {
  return {category: error?.category || error?.name || ERROR_CATEGORIES.UNKNOWN,
    message: error?.message || "Permission source unavailable"};
}

function throwIfCancelled(signal) {
  if (signal?.aborted) throw new SalesforceError(ERROR_CATEGORIES.CANCELLED, "Permission analysis was cancelled.");
}

function chunks(values, size = 200) {
  const output = [];
  for (let offset = 0; offset < values.length; offset += size) output.push(values.slice(offset, offset + size));
  return output;
}

function uniqueSources(values) {
  const seen = new Set();
  return values.filter(item => {
    if (!item || seen.has(item.permissionSetId)) return false;
    seen.add(item.permissionSetId);
    return true;
  });
}

function userComponent(record, orgId, retrievedAt) {
  const source = record?.Assignee || record;
  const id = text(source?.Id) || text(record?.AssigneeId) || text(record?.Id);
  if (!id) return null;
  return createComponent({id,
    type: COMPONENT_TYPES.USER,
    apiName: text(source.Username) || id,
    label: text(source.Name) || text(record?.Name) || id,
    orgId,
    sourceReference: `User:${id}`,
    retrievedAt});
}

function normalizeUser(record, orgId, retrievedAt) {
  const component = userComponent(record, orgId, retrievedAt);
  if (!component) return null;
  const source = record?.Assignee || record;
  return Object.freeze({component,
    email: text(source.Email),
    username: text(source.Username) || component.apiName,
    active: typeof source.IsActive === "boolean" ? source.IsActive : null,
    userType: text(source.UserType),
    roleId: text(source.UserRoleId),
    roleName: text(source.UserRole?.Name),
    profileId: text(source.ProfileId) || text(record?.ProfileId),
    profileName: text(source.Profile?.Name) || text(record?.Profile?.Name)});
}

function normalizePermissionSource(record, orgId, retrievedAt, systemPermissionDefinitions = SYSTEM_PERMISSIONS) {
  const permissionSetId = text(record?.Id) || text(record?.PermissionSetId);
  if (!permissionSetId) return null;
  const relation = record?.PermissionSet || record;
  const isProfile = relation.IsOwnedByProfile === true || record?.IsOwnedByProfile === true;
  const profileId = text(relation.ProfileId) || text(record?.ProfileId);
  const profileName = text(relation.Profile?.Name) || text(record?.Profile?.Name);
  const name = isProfile ? (profileName || text(relation.Label) || text(relation.Name) || permissionSetId)
    : (text(relation.Name) || text(relation.Label) || permissionSetId);
  const component = createComponent({
    id: isProfile && profileId ? profileId : permissionSetId,
    type: isProfile ? COMPONENT_TYPES.PROFILE : COMPONENT_TYPES.PERMISSION_SET,
    apiName: name,
    label: isProfile ? (profileName || name) : (text(relation.Label) || name),
    orgId,
    sourceReference: `PermissionSet:${permissionSetId}`,
    retrievedAt
  });
  return Object.freeze({component,
    permissionSetId,
    isProfile,
    profileId,
    groupId: text(relation.PermissionSetGroupId) || text(record?.PermissionSetGroupId),
    description: text(relation.Description),
    namespace: text(relation.NamespacePrefix),
    licenseId: text(relation.LicenseId),
    licenseName: text(relation.License?.Name),
    activationRequired: typeof relation.HasActivationRequired === "boolean" ? relation.HasActivationRequired : null,
    permissionSetType: text(relation.Type),
    systemValues: Object.freeze(Object.fromEntries(Object.entries(systemPermissionDefinitions)
      .map(([key, definition]) => [key, typeof relation[definition.field] === "boolean" ? relation[definition.field] : null])))});
}

function objectTarget(apiName, orgId, retrievedAt) {
  return createComponent({type: COMPONENT_TYPES.CUSTOM_OBJECT,
    apiName,
    label: apiName,
    orgId,
    sourceReference: `ObjectPermissions:${apiName}`,
    retrievedAt});
}

function fieldTarget(apiName, orgId, retrievedAt) {
  return createComponent({type: COMPONENT_TYPES.CUSTOM_FIELD,
    apiName,
    label: apiName,
    orgId,
    sourceReference: `FieldPermissions:${apiName}`,
    retrievedAt});
}

function systemTarget(key, orgId, retrievedAt, definitions = SYSTEM_PERMISSIONS) {
  return createComponent({type: "SystemPermission",
    apiName: key,
    label: definitions[key]?.label || key,
    orgId,
    sourceReference: `PermissionSet:${definitions[key]?.field || key}`,
    retrievedAt});
}

function assignmentArtifacts(user, source, assignment, retrievedAt) {
  const via = source.isProfile ? "User.ProfileId" : "PermissionSetAssignment";
  const evidence = createEvidence({
    id: `permission-assignment:${user.component.key}:${source.component.key}:${assignment?.Id || via}:${retrievedAt}`,
    sourceType: EVIDENCE_SOURCE_TYPES.API_QUERY,
    sourceComponent: user.component,
    source: via,
    api: "/services/data/query",
    retrievedAt,
    confidence: EVIDENCE_CONFIDENCE.HIGH,
    payload: {relation: source.isProfile ? "profile" : "assignedPermissionSet",
      assignmentId: text(assignment?.Id),
      permissionSetId: source.permissionSetId,
      profileId: source.profileId},
    limitations: source.groupId ? GROUP_LIMITATION : null
  });
  const relationship = createRelationship({source: user.component,
    target: source.component,
    type: RELATIONSHIP_TYPES.PERMISSION,
    evidenceId: evidence.id,
    evidenceSource: evidence.source,
    confidence: EVIDENCE_CONFIDENCE.HIGH,
    timestamp: retrievedAt,
    payload: evidence.payload});
  return {evidence, relationship};
}

function permissionRowArtifacts(source, target, row, definitions, sourceName, retrievedAt) {
  const values = Object.fromEntries(Object.entries(definitions).map(([key, item]) => [key,
    typeof row?.[item.field] === "boolean" ? row[item.field] : null]));
  const evidence = createEvidence({
    id: `permission-grant:${source.component.key}:${target.key}:${text(row?.Id) || "row"}:${retrievedAt}`,
    sourceType: EVIDENCE_SOURCE_TYPES.API_QUERY,
    sourceComponent: source.component,
    source: sourceName,
    api: "/services/data/query",
    retrievedAt,
    confidence: EVIDENCE_CONFIDENCE.HIGH,
    payload: {target: target.apiName, values},
    limitations: "A false value means this source does not grant the permission; it is not an explicit user denial."
  });
  const granted = Object.entries(values).filter(([, value]) => value === true).map(([key]) => key);
  const relationship = granted.length ? createRelationship({source: source.component,
    target,
    type: RELATIONSHIP_TYPES.PERMISSION,
    evidenceId: evidence.id,
    evidenceSource: evidence.source,
    confidence: EVIDENCE_CONFIDENCE.HIGH,
    timestamp: retrievedAt,
    payload: {grants: granted}}) : null;
  return {evidence, relationship, values};
}

function aggregateAdditionalAccess(rows, sourceMap, orgId, retrievedAt) {
  const evidence = [];
  const relationships = [];
  const entries = new Map();
  for (const row of rows) {
    const source = sourceMap.get(row.ParentId);
    const id = text(row.SetupEntityId);
    if (!source || !id) continue;
    const type = text(row.SetupEntityType) || "SetupEntity";
    const apiName = text(row.SetupEntity?.Name) || id;
    const target = createComponent({id,
      type,
      apiName,
      label: text(row.SetupEntity?.Name) || apiName,
      orgId,
      sourceReference: `SetupEntityAccess:${text(row.Id) || id}`,
      retrievedAt});
    const itemEvidence = createEvidence({
      id: `permission-feature:${source.component.key}:${target.key}:${text(row.Id) || id}:${retrievedAt}`,
      sourceType: EVIDENCE_SOURCE_TYPES.API_QUERY,
      sourceComponent: source.component,
      source: "SetupEntityAccess",
      api: "/services/data/query",
      retrievedAt,
      confidence: EVIDENCE_CONFIDENCE.HIGH,
      payload: {setupEntityId: id, setupEntityType: type, apiName},
      limitations: "The setup entity relationship proves assignment through this source; runtime availability can require licenses or session activation."
    });
    const relationship = createRelationship({source: source.component,
      target,
      type: RELATIONSHIP_TYPES.PERMISSION,
      evidenceId: itemEvidence.id,
      evidenceSource: itemEvidence.source,
      confidence: EVIDENCE_CONFIDENCE.HIGH,
      timestamp: retrievedAt,
      payload: itemEvidence.payload});
    evidence.push(itemEvidence);
    relationships.push(relationship);
    const current = entries.get(target.key) || {target, sources: []};
    current.sources.push({component: source.component, evidenceId: itemEvidence.id});
    entries.set(target.key, current);
  }
  return {evidence,
    relationships,
    entries: [...entries.values()].sort((left, right) => left.target.type.localeCompare(right.target.type)
      || left.target.apiName.localeCompare(right.target.apiName))};
}

function aggregateTabSettings(rows, sourceMap, orgId, retrievedAt) {
  const evidence = [];
  const relationships = [];
  const entries = [];
  for (const row of rows) {
    const source = sourceMap.get(row.ParentId);
    const name = text(row.Name);
    if (!source || !name) continue;
    const visibility = text(row.Visibility) || "Unavailable";
    const target = createComponent({id: text(row.Id),
      type: "Tab",
      apiName: name,
      label: name,
      orgId,
      sourceReference: `PermissionSetTabSetting:${text(row.Id) || name}`,
      retrievedAt});
    const itemEvidence = createEvidence({
      id: `permission-tab:${source.component.key}:${target.key}:${text(row.Id) || name}:${retrievedAt}`,
      sourceType: EVIDENCE_SOURCE_TYPES.API_QUERY,
      sourceComponent: source.component,
      source: "PermissionSetTabSetting",
      api: "/services/data/query",
      retrievedAt,
      confidence: EVIDENCE_CONFIDENCE.HIGH,
      payload: {tab: name, visibility},
      limitations: "Tab visibility does not by itself grant access to the underlying object or records."
    });
    evidence.push(itemEvidence);
    relationships.push(createRelationship({source: source.component,
      target,
      type: RELATIONSHIP_TYPES.PERMISSION,
      evidenceId: itemEvidence.id,
      evidenceSource: itemEvidence.source,
      confidence: EVIDENCE_CONFIDENCE.HIGH,
      timestamp: retrievedAt,
      payload: itemEvidence.payload}));
    entries.push({target, visibility, source: source.component, evidenceId: itemEvidence.id});
  }
  entries.sort((left, right) => left.target.apiName.localeCompare(right.target.apiName));
  return {evidence, relationships, entries};
}

function effectivePermission(key, definition, sourceRows, coverage) {
  const applicable = sourceRows.filter(item => item.values[key] !== null);
  const granted = applicable.filter(item => item.values[key] === true);
  const explicitFalse = applicable.filter(item => item.values[key] === false);
  let state = PERMISSION_STATES.NOT_DETECTED;
  if (granted.length) state = PERMISSION_STATES.GRANTED;
  else if (coverage === "unavailable") state = PERMISSION_STATES.UNAVAILABLE;
  else if (coverage === "partial") state = PERMISSION_STATES.UNKNOWN;
  else if (explicitFalse.length) state = PERMISSION_STATES.NOT_GRANTED;
  return Object.freeze({key,
    label: definition.label,
    state,
    granted: state === PERMISSION_STATES.GRANTED,
    sources: Object.freeze((granted.length ? granted : explicitFalse).map(item => ({
      component: item.source.component,
      evidenceId: item.evidence.id,
      value: item.values[key]
    }))),
    semantics: state === PERMISSION_STATES.NOT_GRANTED
      ? "Every returned row explicitly reported false; this is not an explicit user denial."
      : (state === PERMISSION_STATES.NOT_DETECTED ? "No grant row was detected in the available evidence." : null)
  });
}

function effectiveTarget(target, definitions, sourceRows, coverage) {
  return Object.freeze({target,
    permissions: Object.freeze(Object.fromEntries(Object.entries(definitions)
      .map(([key, definition]) => [key, effectivePermission(key, definition, sourceRows, coverage)])))
  });
}

function reportStatus(states) {
  return Object.values(states).some(item => item?.state === "unavailable" || item?.state === "partial")
    ? "partial" : "success";
}

async function sequentialBatches(ids, loader, signal) {
  const records = [];
  for (const batch of chunks([...new Set(ids)])) {
    throwIfCancelled(signal);
    const response = await loader(batch);
    records.push(...(response?.records || []));
  }
  return records;
}

export class PermissionAnalysisService {
  constructor({capabilities, orgId = null, cacheStore = new CacheStore(), cacheMaxAgeMs = 5 * 60_000,
    now = () => Date.now()} = {}) {
    if (!capabilities) throw new TypeError("PermissionAnalysisService requires shared capabilities");
    this.capabilities = capabilities;
    this.orgId = orgId;
    this.cacheStore = cacheStore;
    this.cacheMaxAgeMs = cacheMaxAgeMs;
    this.now = now;
  }

  async search(mode, term, options = {}) {
    if (!Object.values(PERMISSION_MODES).includes(mode)) throw new TypeError("Unsupported permission analysis mode");
    if (mode === PERMISSION_MODES.PERMISSION) {
      const needle = String(term || "").trim().toLocaleLowerCase();
      const definitions = await this.systemPermissionDefinitions(options);
      return Object.entries(definitions)
        .filter(([key, item]) => !needle || `${key} ${item.label}`.toLocaleLowerCase().includes(needle))
        .map(([key, item]) => ({id: key, apiName: key, label: item.label, type: "SystemPermission"}));
    }
    const normalizedTerm = String(term || "").trim().toLocaleLowerCase();
    const browseUsers = mode === PERMISSION_MODES.USER
      && (!normalizedTerm || normalizedTerm === "users" || normalizedTerm === "all users");
    const method = browseUsers ? "listPermissionUsers"
      : (mode === PERMISSION_MODES.USER ? "searchPermissionUsers"
      : (mode === PERMISSION_MODES.OBJECT ? "searchPermissionObjects" : "searchPermissionFields"));
    const response = browseUsers ? await this.capabilities[method](options)
      : await this.capabilities[method](term, options);
    return (response?.records || []).map(record => {
      if (mode === PERMISSION_MODES.USER) {
        return {id: record.Id,
          apiName: record.Username || record.Id,
          label: record.Name || record.Username || record.Id,
          type: COMPONENT_TYPES.USER,
          active: typeof record.IsActive === "boolean" ? record.IsActive : null,
          roleName: text(record.UserRole?.Name),
          profileName: text(record.Profile?.Name),
          userType: text(record.UserType),
          record};
      }
      if (mode === PERMISSION_MODES.OBJECT) {
        return {id: record.DurableId || record.QualifiedApiName,
          apiName: record.QualifiedApiName,
          label: record.Label || record.QualifiedApiName,
          type: COMPONENT_TYPES.CUSTOM_OBJECT,
          record};
      }
      const objectName = record.EntityDefinition?.QualifiedApiName;
      // Object.Field by name: a custom field's DurableId holds its Id (Account.00N...), which no permission query accepts.
      const apiName = (objectName && record.QualifiedApiName ? `${objectName}.${record.QualifiedApiName}` : null)
        || (/^[A-Za-z][A-Za-z0-9_]*\.[A-Za-z][A-Za-z0-9_]*$/.test(record.DurableId || "") ? record.DurableId : null) || text(record.QualifiedApiName);
      return {id: apiName, apiName, label: record.Label || apiName, type: COMPONENT_TYPES.CUSTOM_FIELD, record};
    }).filter(item => item.id && item.apiName);
  }

  analyze({mode, subject, objectApiName = null, fieldApiName = null, forceRefresh = false,
    signal = null, onProgress = null} = {}) {
    if (!Object.values(PERMISSION_MODES).includes(mode)) throw new TypeError("Unsupported permission analysis mode");
    const identity = typeof subject === "string" ? subject : subject?.id || subject?.apiName;
    if (!identity) throw new TypeError("A selected permission subject is required");
    const key = `permission-analysis:${this.orgId || "current-org"}:${mode}:${identity}:${objectApiName || ""}:${fieldApiName || ""}`;
    return this._cached(key, forceRefresh, signal, async () => {
      if (mode === PERMISSION_MODES.USER) {
        return this._analyzeUser(identity, {objectApiName, fieldApiName, signal, onProgress, forceRefresh});
      }
      if (mode === PERMISSION_MODES.OBJECT) return this._analyzeObject(identity, {signal, onProgress, forceRefresh});
      if (mode === PERMISSION_MODES.FIELD) return this._analyzeField(identity, {signal, onProgress, forceRefresh});
      return this._analyzeSystemPermission(identity, {signal, onProgress, forceRefresh});
    });
  }

  async _cached(key, forceRefresh, signal, worker) {
    const cached = await this.cacheStore.read(key, {maxAgeMs: this.cacheMaxAgeMs, now: this.now()});
    if (!forceRefresh && cached.state === CACHE_STATES.FRESH) {
      return {...cached.entry.data, cacheState: CACHE_STATES.FRESH, freshness: "fresh"};
    }
    try {
      throwIfCancelled(signal);
      const report = await worker();
      if (cached.entry?.data && report.status === "partial") {
        return {...cached.entry.data,
          cacheState: CACHE_STATES.STALE,
          freshness: CACHE_STATES.STALE,
          refreshError: {category: ERROR_CATEGORIES.UNKNOWN, message: "Some permission sources failed during refresh."}};
      }
      await this.cacheStore.set(key, makeCacheEntry(report, {now: report.retrievedAt,
        orgId: this.orgId,
        source: "Live Salesforce permission objects"}));
      return report;
    } catch (error) {
      if (cached.entry?.data) {
        return {...cached.entry.data,
          cacheState: CACHE_STATES.STALE,
          freshness: CACHE_STATES.STALE,
          refreshError: sourceError(error)};
      }
      throw error;
    }
  }

  /** Users who receive any of these permission sources (profiles resolve to their users). */
  async usersForPermissionSources(permissionSetIds, {signal = null} = {}) {
    const retrievedAt = this.now();
    const sources = await this._sourceDetails(permissionSetIds, {signal, retrievedAt});
    return this._resolveUsers(sources, {signal, retrievedAt});
  }

  async _sourceDetails(ids, options) {
    const records = await sequentialBatches(ids,
      batch => this.capabilities.getPermissionSetDetails(batch, options), options.signal);
    return records.map(record => normalizePermissionSource(record, this.orgId, options.retrievedAt)).filter(Boolean);
  }

  async _resolveUsers(sources, options) {
    const assignmentIds = sources.filter(item => !item.isProfile).map(item => item.permissionSetId);
    const profileIds = sources.filter(item => item.isProfile && item.profileId).map(item => item.profileId);
    const states = {assignments: {state: "available"}, profileUsers: {state: "available"}};
    let assignments = [];
    let profileUsers = [];
    try {
      assignments = await sequentialBatches(assignmentIds,
        batch => this.capabilities.getPermissionAssignmentsForSets(batch, options), options.signal);
    } catch (error) {
      states.assignments = {state: "unavailable", error: sourceError(error)};
    }
    try {
      profileUsers = await sequentialBatches(profileIds,
        batch => this.capabilities.getUsersByProfileIds(batch, options), options.signal);
    } catch (error) {
      states.profileUsers = {state: "unavailable", error: sourceError(error)};
    }
    const userMap = new Map();
    const attach = (record, source, assignment = null) => {
      const user = normalizeUser(record, this.orgId, options.retrievedAt);
      if (!user || !source) return;
      const current = userMap.get(user.component.id) || {user, sources: [], assignments: []};
      if (!current.sources.some(item => item.permissionSetId === source.permissionSetId)) current.sources.push(source);
      if (assignment) current.assignments.push(assignment);
      userMap.set(user.component.id, current);
    };
    assignments.forEach(record => attach(record, sources.find(item => item.permissionSetId === record.PermissionSetId), record));
    profileUsers.forEach(record => attach(record, sources.find(item => item.profileId === record.ProfileId)));
    return {users: [...userMap.values()], assignments, states};
  }

  async _analyzeUser(userId, options) {
    if (!SALESFORCE_ID.test(userId)) throw new TypeError("User analysis requires a Salesforce User Id");
    const retrievedAt = this.now();
    const states = {};
    options.onProgress?.({stage: "identity", completed: 0, total: 8});
    const userResponse = await this.capabilities.getPermissionUser(userId, options);
    const user = normalizeUser(userResponse?.records?.[0], this.orgId, retrievedAt);
    if (!user) throw new SalesforceError(ERROR_CATEGORIES.MALFORMED_RESPONSE, "Salesforce did not return the selected user.");
    states.user = {state: "available"};
    options.onProgress?.({stage: "assignments", completed: 1, total: 8});
    let assignments = [];
    try {
      assignments = (await this.capabilities.getPermissionAssignments({assigneeId: userId,
        allPages: true,
        ...options})).records || [];
      states.assignments = {state: "available", count: assignments.length};
    } catch (error) {
      states.assignments = {state: "unavailable", error: sourceError(error)};
    }
    let systemPermissionDefinitions = SYSTEM_PERMISSIONS;
    try {
      const description = await this.capabilities.getPermissionSetDescribe({signal: options.signal,
        forceRefresh: options.forceRefresh});
      systemPermissionDefinitions = systemPermissionDefinitionsFromDescribe(description);
      states.systemPermissionSchema = {state: "available", count: Object.keys(systemPermissionDefinitions).length};
    } catch (error) {
      states.systemPermissionSchema = {state: "unavailable",
        error: sourceError(error),
        count: Object.keys(SYSTEM_PERMISSIONS).length};
    }
    const systemPermissionFields = Object.values(systemPermissionDefinitions).map(item => item.field);
    options.onProgress?.({stage: "permission sources", completed: 2, total: 8});
    let profileRecord = null;
    if (user.profileId) {
      try {
        profileRecord = (await this.capabilities.getProfilePermissionSet(user.profileId, {
          ...options,
          systemPermissionFields
        }))?.records?.[0] || null;
        states.profile = profileRecord ? {state: "available"} : {state: "unavailable",
          error: {category: ERROR_CATEGORIES.MALFORMED_RESPONSE, message: "Profile permission model was not returned."}};
      } catch (error) {
        states.profile = {state: "unavailable", error: sourceError(error)};
      }
    } else {
      states.profile = {state: "unavailable",
        error: {category: ERROR_CATEGORIES.AUTHORIZATION, message: "User ProfileId is unavailable."}};
    }
    const assignmentIds = assignments.map(item => item.PermissionSetId).filter(Boolean);
    let detailRecords = [];
    try {
      detailRecords = assignmentIds.length ? await sequentialBatches(assignmentIds,
        batch => this.capabilities.getPermissionSetDetails(batch, {...options,
          systemPermissionFields}), options.signal) : [];
      states.permissionSets = {state: "available", count: detailRecords.length};
    } catch (error) {
      states.permissionSets = {state: "unavailable", error: sourceError(error)};
      detailRecords = assignments.map(item => ({Id: item.PermissionSetId,
        Name: item.PermissionSet?.Name,
        Label: item.PermissionSet?.Label,
        IsOwnedByProfile: item.PermissionSet?.IsOwnedByProfile,
        PermissionSetGroupId: item.PermissionSetGroupId}));
    }
    const sources = uniqueSources([...(profileRecord ? [profileRecord] : []), ...detailRecords]
      .map(record => normalizePermissionSource(record, this.orgId, retrievedAt, systemPermissionDefinitions)).filter(Boolean));
    const sourceIds = [...new Set(sources.map(item => item.permissionSetId))];
    options.onProgress?.({stage: "object permissions", completed: 3, total: 8});
    let objectRows = [];
    try {
      objectRows = sourceIds.length ? await sequentialBatches(sourceIds,
        batch => this.capabilities.getObjectPermissions(batch, {
          objectApiNames: options.objectApiName ? [options.objectApiName] : null,
          allPages: true,
          ...options
        }), options.signal) : [];
      states.objectPermissions = {state: "available", count: objectRows.length};
    } catch (error) {
      states.objectPermissions = {state: "unavailable", error: sourceError(error)};
    }
    let fieldRows = [];
    try {
      fieldRows = sourceIds.length ? await sequentialBatches(sourceIds,
        batch => this.capabilities.getFieldPermissions(batch, {
          fieldApiNames: options.fieldApiName ? [options.fieldApiName] : null,
          allPages: true,
          ...options
        }), options.signal) : [];
      states.fieldPermissions = {state: "available", count: fieldRows.length};
    } catch (error) {
      states.fieldPermissions = {state: "unavailable", error: sourceError(error)};
    }
    options.onProgress?.({stage: "additional access", completed: 5, total: 8});
    let setupEntityRows = [];
    try {
      setupEntityRows = sourceIds.length ? await sequentialBatches(sourceIds,
        batch => this.capabilities.getSetupEntityAccess(batch, {...options, allPages: true}), options.signal) : [];
      states.setupEntityAccess = {state: "available", count: setupEntityRows.length};
    } catch (error) {
      states.setupEntityAccess = {state: "unavailable", error: sourceError(error)};
    }
    let tabRows = [];
    try {
      tabRows = sourceIds.length ? await sequentialBatches(sourceIds,
        batch => this.capabilities.getPermissionSetTabSettings(batch, {...options, allPages: true}), options.signal) : [];
      states.tabSettings = {state: "available", count: tabRows.length};
    } catch (error) {
      states.tabSettings = {state: "unavailable", error: sourceError(error)};
    }
    const artifacts = this._userArtifacts(user, sources, assignments, objectRows, fieldRows, states, retrievedAt,
      options.objectApiName, options.fieldApiName, systemPermissionDefinitions, setupEntityRows, tabRows);
    options.onProgress?.({stage: "aggregate", completed: 8, total: 8});
    return {kind: "permissionAnalysis",
      mode: PERMISSION_MODES.USER,
      subject: user,
      systemPermissionDefinitions,
      ...artifacts,
      status: reportStatus(states),
      sourceStates: states,
      retrievedAt,
      cacheState: "network",
      freshness: "live",
      limitations: [DATA_ACCESS_LIMITATION, GROUP_LIMITATION]};
  }

  _userArtifacts(user, sources, assignments, objectRows, fieldRows, states, retrievedAt, objectFilter, fieldFilter,
    systemPermissionDefinitions = SYSTEM_PERMISSIONS, setupEntityRows = [], tabRows = []) {
    const evidence = [];
    const relationships = [];
    sources.forEach(source => {
      const assignment = source.isProfile ? null : assignments.find(item => item.PermissionSetId === source.permissionSetId);
      const artifacts = assignmentArtifacts(user, source, assignment, retrievedAt);
      evidence.push(artifacts.evidence);
      relationships.push(artifacts.relationship);
    });
    const sourceMap = new Map(sources.map(item => [item.permissionSetId, item]));
    const objectArtifacts = this._permissionRows(objectRows, sourceMap, OBJECT_PERMISSION_FIELDS,
      row => objectTarget(row.SobjectType, this.orgId, retrievedAt), "ObjectPermissions", retrievedAt);
    const fieldArtifacts = this._permissionRows(fieldRows, sourceMap, FIELD_PERMISSION_FIELDS,
      row => fieldTarget(row.Field, this.orgId, retrievedAt), "FieldPermissions", retrievedAt);
    evidence.push(...objectArtifacts.evidence, ...fieldArtifacts.evidence);
    relationships.push(...objectArtifacts.relationships, ...fieldArtifacts.relationships);
    const objectNames = [...new Set(objectRows.map(item => item.SobjectType).filter(Boolean))];
    if (objectFilter && !objectNames.includes(objectFilter)) objectNames.push(objectFilter);
    const objectCoverage = states.objectPermissions.state === "available"
      && states.assignments.state === "available" && states.profile.state === "available"
      && states.permissionSets.state === "available" ? "available" : "partial";
    const objects = objectNames.sort().map(name => effectiveTarget(objectTarget(name, this.orgId, retrievedAt),
      OBJECT_PERMISSION_FIELDS, objectArtifacts.rows.filter(item => item.target.apiName === name), objectCoverage));
    const fieldNames = [...new Set(fieldRows.map(item => item.Field).filter(Boolean))];
    if (fieldFilter && !fieldNames.includes(fieldFilter)) fieldNames.push(fieldFilter);
    const fields = fieldNames.sort().map(name => effectiveTarget(fieldTarget(name, this.orgId, retrievedAt),
      FIELD_PERMISSION_FIELDS, fieldArtifacts.rows.filter(item => item.target.apiName === name),
      states.fieldPermissions.state === "available" ? objectCoverage : "unavailable"));
    const systemRows = [];
    for (const source of sources) {
      for (const [key, definition] of Object.entries(systemPermissionDefinitions)) {
        const value = source.systemValues[key];
        if (value == null) continue;
        const target = systemTarget(key, this.orgId, retrievedAt, systemPermissionDefinitions);
        const artifact = permissionRowArtifacts(source, target, {[definition.field]: value}, {[key]: definition},
          `PermissionSet.${definition.field}`, retrievedAt);
        systemRows.push({source, target, evidence: artifact.evidence, values: {[key]: value}});
        evidence.push(artifact.evidence);
        if (artifact.relationship) relationships.push(artifact.relationship);
      }
    }
    // Coverage is per permission: one field this org did not return makes only
    // that permission Unknown, not every permission.
    const sourcesAvailable = states.permissionSets.state === "available" && states.profile.state === "available";
    const systemPermissions = Object.fromEntries(Object.entries(systemPermissionDefinitions).map(([key, definition]) => {
      const observed = sources.every(source => typeof source.systemValues[key] === "boolean");
      return [key, effectivePermission(key, definition, systemRows.filter(row => key in row.values),
        sourcesAvailable && observed ? "available" : "partial")];
    }));
    const additional = aggregateAdditionalAccess(setupEntityRows, sourceMap, this.orgId, retrievedAt);
    const tabs = aggregateTabSettings(tabRows, sourceMap, this.orgId, retrievedAt);
    evidence.push(...additional.evidence, ...tabs.evidence);
    relationships.push(...additional.relationships, ...tabs.relationships);
    return {sources,
      objects,
      fields,
      systemPermissions,
      additionalAccess: additional.entries,
      tabSettings: tabs.entries,
      evidence,
      relationships,
      groupSupport: sources.some(item => item.groupId) ? {state: "unknown", limitation: GROUP_LIMITATION}
      : {state: "notDetected", limitation: GROUP_LIMITATION}};
  }

  _permissionRows(rows, sourceMap, definitions, targetBuilder, sourceName, retrievedAt) {
    const evidence = [];
    const relationships = [];
    const normalizedRows = [];
    for (const row of rows) {
      const source = sourceMap.get(row.ParentId);
      const target = targetBuilder(row);
      if (!source || !target?.apiName) continue;
      const artifact = permissionRowArtifacts(source, target, row, definitions, sourceName, retrievedAt);
      evidence.push(artifact.evidence);
      if (artifact.relationship) relationships.push(artifact.relationship);
      normalizedRows.push({source, target, evidence: artifact.evidence, values: artifact.values});
    }
    return {evidence, relationships, rows: normalizedRows};
  }

  async _analyzeObject(objectApiName, options) {
    return this._analyzeResource(PERMISSION_MODES.OBJECT, objectApiName, OBJECT_PERMISSION_FIELDS,
      "getObjectPermissionSources", (row, retrievedAt) => objectTarget(row.SobjectType, this.orgId, retrievedAt),
      "ObjectPermissions", options);
  }

  async _analyzeField(fieldApiName, options) {
    return this._analyzeResource(PERMISSION_MODES.FIELD, fieldApiName, FIELD_PERMISSION_FIELDS,
      "getFieldPermissionSources", (row, retrievedAt) => fieldTarget(row.Field, this.orgId, retrievedAt),
      "FieldPermissions", options);
  }

  async _analyzeResource(mode, apiName, definitions, capabilityMethod, targetBuilder, sourceName, options) {
    const retrievedAt = this.now();
    const states = {};
    options.onProgress?.({stage: "permissionSources", completed: 0, total: 4});
    const rows = (await this.capabilities[capabilityMethod](apiName, options)).records || [];
    states.permissions = {state: "available", count: rows.length};
    const sourceIds = [...new Set(rows.map(item => item.ParentId).filter(Boolean))];
    let sources = [];
    try {
      sources = sourceIds.length ? await this._sourceDetails(sourceIds, {...options, retrievedAt}) : [];
      states.permissionSets = {state: "available", count: sources.length};
    } catch (error) {
      states.permissionSets = {state: "unavailable", error: sourceError(error)};
      sources = sourceIds.map(id => normalizePermissionSource({Id: id, Name: id}, this.orgId, retrievedAt));
    }
    options.onProgress?.({stage: "users", completed: 2, total: 4});
    const resolution = await this._resolveUsers(sources, {...options, retrievedAt});
    Object.assign(states, resolution.states);
    const sourceMap = new Map(sources.map(item => [item.permissionSetId, item]));
    const rowArtifacts = this._permissionRows(rows, sourceMap, definitions,
      row => targetBuilder(row, retrievedAt), sourceName, retrievedAt);
    const evidence = [...rowArtifacts.evidence];
    const relationships = [...rowArtifacts.relationships];
    const coverage = reportStatus(states) === "success" ? "available" : "partial";
    const entries = resolution.users.map(item => {
      const assignmentEvidence = [];
      item.sources.forEach(source => {
        const assignment = item.assignments.find(row => row.PermissionSetId === source.permissionSetId);
        const artifact = assignmentArtifacts(item.user, source, assignment, retrievedAt);
        evidence.push(artifact.evidence);
        relationships.push(artifact.relationship);
        assignmentEvidence.push(artifact.evidence.id);
      });
      const sourceSet = new Set(item.sources.map(source => source.permissionSetId));
      const applicable = rowArtifacts.rows.filter(row => sourceSet.has(row.source.permissionSetId));
      const target = mode === PERMISSION_MODES.FIELD ? fieldTarget(apiName, this.orgId, retrievedAt)
        : objectTarget(apiName, this.orgId, retrievedAt);
      return Object.freeze({subject: item.user,
        access: effectiveTarget(target, definitions, applicable, coverage),
        assignmentEvidence: Object.freeze(assignmentEvidence)});
    });
    options.onProgress?.({stage: "aggregate", completed: 4, total: 4});
    return {kind: "permissionAnalysis",
      mode,
      subject: mode === PERMISSION_MODES.FIELD
        ? fieldTarget(apiName, this.orgId, retrievedAt) : objectTarget(apiName, this.orgId, retrievedAt),
      entries,
      sources,
      evidence,
      relationships,
      status: reportStatus(states),
      sourceStates: states,
      summary: this._summary(entries, definitions),
      retrievedAt,
      cacheState: "network",
      freshness: "live",
      limitations: [DATA_ACCESS_LIMITATION, GROUP_LIMITATION]};
  }

  /** Every system permission this org's PermissionSet describe exposes (core five as fallback). */
  async systemPermissionDefinitions({signal = null, forceRefresh = false} = {}) {
    try {
      return systemPermissionDefinitionsFromDescribe(await this.capabilities.getPermissionSetDescribe({signal, forceRefresh}));
    } catch {
      return SYSTEM_PERMISSIONS;
    }
  }

  async _analyzeSystemPermission(key, options) {
    const definitions = await this.systemPermissionDefinitions(options);
    const definition = definitions[key];
    if (!definition) throw new TypeError("Unsupported system permission");
    const retrievedAt = this.now();
    const states = {};
    const response = await this.capabilities.getSystemPermissionSources(definition.field, options);
    const records = response?.records || [];
    states.permissions = {state: "available", count: records.length};
    const sources = records.map(record => normalizePermissionSource(record, this.orgId, retrievedAt)).filter(Boolean);
    const resolution = await this._resolveUsers(sources, {...options, retrievedAt});
    Object.assign(states, resolution.states);
    const target = systemTarget(key, this.orgId, retrievedAt, definitions);
    const evidence = [];
    const relationships = [];
    const grantBySource = new Map();
    for (const source of sources) {
      const artifact = permissionRowArtifacts(source, target, {[definition.field]: true}, {[key]: definition},
        `PermissionSet.${definition.field}`, retrievedAt);
      grantBySource.set(source.permissionSetId, artifact);
      evidence.push(artifact.evidence);
      if (artifact.relationship) relationships.push(artifact.relationship);
    }
    const entries = resolution.users.map(item => {
      const traces = [];
      item.sources.forEach(source => {
        const assignment = item.assignments.find(row => row.PermissionSetId === source.permissionSetId);
        const artifact = assignmentArtifacts(item.user, source, assignment, retrievedAt);
        evidence.push(artifact.evidence);
        relationships.push(artifact.relationship);
        traces.push({component: source.component, evidenceId: grantBySource.get(source.permissionSetId)?.evidence.id});
      });
      return {subject: item.user,
        permission: {key,
          label: definition.label,
          state: PERMISSION_STATES.GRANTED,
          granted: true,
          sources: traces}};
    });
    return {kind: "permissionAnalysis",
      mode: PERMISSION_MODES.PERMISSION,
      subject: target,
      entries,
      sources,
      evidence,
      relationships,
      finding: definition.highPrivilege ? "High privilege" : "System permission",
      status: reportStatus(states),
      sourceStates: states,
      summary: {usersAnalyzed: entries.length, granted: entries.length},
      retrievedAt,
      cacheState: "network",
      freshness: "live",
      limitations: [DATA_ACCESS_LIMITATION, GROUP_LIMITATION]};
  }

  _summary(entries, definitions) {
    const summary = {usersAnalyzed: entries.length};
    for (const [key, definition] of Object.entries(definitions)) {
      summary[definition.label] = entries.filter(item => item.access.permissions[key].state === PERMISSION_STATES.GRANTED).length;
    }
    summary.unknown = entries.filter(item => Object.values(item.access.permissions)
      .some(permission => [PERMISSION_STATES.UNKNOWN, PERMISSION_STATES.UNAVAILABLE].includes(permission.state))).length;
    return summary;
  }
}

export function buildPermissionExplainContext(report, entry = null) {
  if (!report) return null;
  const evidenceIds = new Set();
  if (entry?.assignmentEvidence) entry.assignmentEvidence.forEach(id => evidenceIds.add(id));
  const permissionContainer = entry?.access?.permissions
    || (entry?.permission ? {[entry.permission.key]: entry.permission} : null)
    || report.systemPermissions || {};
  Object.values(permissionContainer).forEach(permission => permission.sources?.forEach(source => evidenceIds.add(source.evidenceId)));
  const subjectComponent = entry?.subject?.component || entry?.subject;
  const permissionSourceKeys = new Set(Object.values(permissionContainer)
    .flatMap(permission => permission.sources || [])
    .map(source => source.component?.key).filter(Boolean));
  (report.relationships || []).filter(relationship => relationship.source?.key === subjectComponent?.key
    && permissionSourceKeys.has(relationship.target?.key))
    .forEach(relationship => evidenceIds.add(relationship.evidenceId));
  return Object.freeze({
    feature: "Permission Analysis",
    mode: report.mode,
    subject: entry?.subject?.component?.qualifiedName || report.subject?.component?.qualifiedName
      || report.subject?.qualifiedName || null,
    retrievedAt: report.retrievedAt,
    status: report.status,
    permissions: Object.values(permissionContainer).map(item => ({permission: item.label,
      state: item.state,
      sources: item.sources.map(source => source.component?.qualifiedName || null),
      evidenceIds: item.sources.map(source => source.evidenceId).filter(Boolean)})),
    evidence: (report.evidence || []).filter(item => entry ? evidenceIds.has(item.id) : true).map(item => ({
      id: item.id,
      source: item.source,
      sourceType: item.sourceType,
      confidence: item.confidence,
      retrievedAt: item.retrievedAt,
      payload: item.payload,
      limitations: item.limitations
    })),
    limitations: report.limitations
  });
}

export {DATA_ACCESS_LIMITATION, GROUP_LIMITATION};
