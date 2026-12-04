/**
 * Who has access, and how: every assignment path to one object, field, system permission, Apex
 * class, Visualforce page, custom permission or flow.
 *
 * Salesforce grants access through three kinds of path: a user's profile, a permission set
 * assigned to the user, and a permission set group assigned to the user (which combines its
 * component permission sets, minus what its muting permission set removes). This reads which
 * permission sources grant the item (ObjectPermissions, FieldPermissions, PermissionSet's
 * system permissions, SetupEntityAccess), expands the groups, and resolves the users of each
 * path. A group whose component grants the item but whose combined permissions do not is shown
 * as "not passed on", with why (muting, or a group Salesforce is still recalculating), never as
 * a grant. Nothing that failed to load becomes "no access": each source reports its state.
 *
 * analyze() reads Salesforce once; accessPaths() and accessPathsCsv() are pure, so switching the
 * permission level (Read, Edit...) or the active-users filter needs no new request.
 */
import {ERROR_CATEGORIES, SalesforceError} from "./errors.js";
import {OBJECT_PERMISSION_FIELDS, FIELD_PERMISSION_FIELDS} from "./permission-analysis-service.js";

export const ACCESS_KINDS = Object.freeze({
  OBJECT: "object",
  FIELD: "field",
  PERMISSION: "permission",
  APEX_CLASS: "apexClass",
  VISUALFORCE: "visualforce",
  CUSTOM_PERMISSION: "customPermission",
  FLOW: "flow"
});

/** The kinds granted through SetupEntityAccess (the profile or permission set "enables" them). */
export const SETUP_ENTITY_KINDS = Object.freeze([ACCESS_KINDS.APEX_CLASS, ACCESS_KINDS.VISUALFORCE, ACCESS_KINDS.CUSTOM_PERMISSION, ACCESS_KINDS.FLOW]);

export const PATH_KINDS = Object.freeze({PROFILE: "profile", PERMISSION_SET: "permissionSet", GROUP: "group", NOT_PASSED: "notPassed"});

export const ACCESS_KIND_LABELS = Object.freeze({object: "Object",
  field: "Field",
  permission: "System permission",
  apexClass: "Apex class",
  visualforce: "Visualforce page",
  customPermission: "Custom permission",
  flow: "Flow"});

const SALESFORCE_ID = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;
const BATCH = 200;
const SETUP_SEARCH_TYPES = Object.freeze({apexClass: "ApexClass", visualforce: "ApexPage", flow: "Flow"});

function text(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function cancelled(error, signal) {
  return error?.category === ERROR_CATEGORIES.CANCELLED || Boolean(signal?.aborted);
}

function failure(error) {
  return {message: error?.message || "Salesforce did not answer.", category: error?.category || ERROR_CATEGORIES.UNKNOWN};
}

function same(left, right) {
  return Boolean(left) && String(left).slice(0, 15) === String(right || "").slice(0, 15);
}

/** The permission levels a kind has: Read, Create, Edit... for objects; Read and Edit for fields; one for the rest. */
export function accessLevels(kind) {
  if (kind === ACCESS_KINDS.OBJECT) return Object.entries(OBJECT_PERMISSION_FIELDS).map(([key, item]) => ({key, label: item.label, field: item.field}));
  if (kind === ACCESS_KINDS.FIELD) return Object.entries(FIELD_PERMISSION_FIELDS).map(([key, item]) => ({key, label: item.label, field: item.field}));
  return [{key: "access", label: kind === ACCESS_KINDS.FLOW ? "Run" : "Access", field: null}];
}

/** The level a kind opens on: Edit for objects and fields (who can change it), the only one otherwise. */
export function defaultLevel(kind) {
  return [ACCESS_KINDS.OBJECT, ACCESS_KINDS.FIELD].includes(kind) ? "edit" : "access";
}

/** Runs a loader over Ids in batches Salesforce accepts, one after the other. */
async function inBatches(ids, loader, signal) {
  const records = [];
  const unique = [...new Set(ids.filter(id => SALESFORCE_ID.test(String(id || ""))))];
  for (let offset = 0; offset < unique.length; offset += BATCH) {
    if (signal?.aborted) throw new SalesforceError(ERROR_CATEGORIES.CANCELLED, "Cancelled");
    const response = await loader(unique.slice(offset, offset + BATCH));
    records.push(...(Array.isArray(response) ? response : response?.records || []));
  }
  return records;
}

/** A permission source as a path starts from it: a profile, a permission set, or a group's combined set. */
function sourceOf(record, values) {
  const groupId = text(record.PermissionSetGroupId);
  const type = record.IsOwnedByProfile === true ? "profile" : (groupId || record.Type === "Group" ? "group" : "permissionSet");
  return {id: record.Id,
    type,
    label: type === "profile" ? (text(record.Profile?.Name) || text(record.Label) || record.Id) : (text(record.Label) || text(record.Name) || record.Id),
    apiName: text(record.Name),
    profileId: text(record.ProfileId),
    groupId,
    session: record.HasActivationRequired === true,
    license: text(record.License?.Name),
    namespace: text(record.NamespacePrefix),
    values: values || {}};
}

/**
 * The paths that give one permission level (Read, Edit... or the one level of the other kinds),
 * each with its users, plus the groups that contain a granting permission set but do not pass
 * it on. `activeOnly` keeps the paths and counts to active users.
 */
export function accessPaths(report, level, {activeOnly = false} = {}) {
  const grants = source => source?.values?.[level] === true;
  const byId = new Map((report?.sources || []).map(source => [source.id, source]));
  const keep = users => (activeOnly ? users.filter(user => user.active !== false) : users);
  const count = users => ({total: users.length, active: users.filter(user => user.active !== false).length, inactive: users.filter(user => user.active === false).length});
  const paths = [];
  for (const source of (report?.sources || []).filter(item => item.type === "profile" && grants(item))) {
    const users = (report.profileUsers || []).filter(user => same(user.profileId, source.profileId));
    paths.push({key: `profile:${source.id}`,
      kind: PATH_KINDS.PROFILE,
      label: source.label,
      source,
      chain: [{type: "Profile", label: source.label}],
      counts: count(users),
      allUsers: users,
      users: keep(users)});
  }
  for (const source of (report?.sources || []).filter(item => item.type === "permissionSet" && grants(item))) {
    // Directly assigned; an assignment through a group belongs to the group's path.
    const users = (report.assignments || []).filter(row => same(row.permissionSetId, source.id) && !row.groupId);
    const groups = (report.groups || []).filter(group => group.components.some(id => same(id, source.id))).map(group => group.label);
    paths.push({key: `permissionSet:${source.id}`,
      kind: PATH_KINDS.PERMISSION_SET,
      label: source.label,
      source,
      alsoIn: groups,
      chain: [{type: "Permission set", label: source.label}],
      counts: count(users),
      allUsers: users,
      users: keep(users)});
  }
  for (const group of report?.groups || []) {
    const via = group.components.map(id => byId.get(id) || [...byId.values()].find(source => same(source.id, id)))
      .filter(source => source?.type === "permissionSet" && grants(source));
    const combined = group.combinedId ? (byId.get(group.combinedId) || [...byId.values()].find(source => same(source.id, group.combinedId))) : null;
    const users = (report.assignments || []).filter(row => same(row.groupId, group.id) || (group.combinedId && same(row.permissionSetId, group.combinedId)));
    const unique = [...new Map(users.map(user => [user.id, user])).values()];
    const chain = [{type: "Group", label: group.label}, ...via.map(source => ({type: "Permission set", label: source.label}))];
    if (combined && grants(combined)) {
      paths.push({key: `group:${group.id}`,
        kind: PATH_KINDS.GROUP,
        label: group.label,
        group,
        via: via.map(source => source.label),
        chain,
        source: combined,
        counts: count(unique),
        allUsers: unique,
        users: keep(unique)});
    } else if (via.length) {
      paths.push({key: `notPassed:${group.id}`,
        kind: PATH_KINDS.NOT_PASSED,
        label: group.label,
        group,
        via: via.map(source => source.label),
        chain,
        reason: notPassedReason(group, combined, level),
        counts: count(unique),
        allUsers: unique,
        users: keep(unique)});
    }
  }
  const order = {profile: 0, group: 1, permissionSet: 2, notPassed: 3};
  paths.sort((left, right) => (left.kind === PATH_KINDS.NOT_PASSED) - (right.kind === PATH_KINDS.NOT_PASSED)
    || right.counts.active - left.counts.active || order[left.kind] - order[right.kind] || left.label.localeCompare(right.label));
  const granted = new Map();
  for (const path of paths.filter(item => item.kind !== PATH_KINDS.NOT_PASSED)) {
    for (const user of path.users) {
      const current = granted.get(user.id) || {...user, paths: []};
      current.paths.push(path.label);
      granted.set(user.id, current);
    }
  }
  // Everyone who has it, counted once whatever the filter (a user can have several paths).
  const all = new Map();
  for (const path of paths.filter(item => item.kind !== PATH_KINDS.NOT_PASSED)) path.allUsers.forEach(user => all.set(user.id, user));
  const everyone = [...all.values()];
  return {paths,
    users: [...granted.values()].sort((left, right) => String(left.name).localeCompare(String(right.name))),
    summary: {users: everyone.length,
      active: everyone.filter(user => user.active !== false).length,
      inactive: everyone.filter(user => user.active === false).length,
      profiles: paths.filter(path => path.kind === PATH_KINDS.PROFILE).length,
      permissionSets: paths.filter(path => path.kind === PATH_KINDS.PERMISSION_SET).length,
      groups: paths.filter(path => path.kind === PATH_KINDS.GROUP).length,
      notPassed: paths.filter(path => path.kind === PATH_KINDS.NOT_PASSED).length}};
}

/** Why a group does not pass on what one of its permission sets grants. */
function notPassedReason(group, combined, level) {
  const status = text(group.status);
  if (status && status !== "Updated") {
    return `Salesforce has not finished combining this group's permissions (status: ${status}). Recalculate it in Setup to see the final result.`;
  }
  if (group.muting.length) return `Muted by ${group.muting.join(", ")}: the group removes it from its users.`;
  if (combined && combined.values?.[level] === false) return "The group's combined permissions do not include it.";
  return "Salesforce returned no grant for the group's combined permissions, so its users do not get it through this group.";
}

/** Notes that keep the answer honest for each kind: what else gives access, and what these paths do not decide. */
export function accessNotes(kind, level) {
  const notes = [];
  if (kind === ACCESS_KINDS.OBJECT) {
    notes.push(`Users with View All Data${["edit", "delete", "create", "modifyAll"].includes(level) ? " or Modify All Data" : ""} also have this on every object: see System permission.`);
    notes.push("Sharing, ownership and the role hierarchy decide which records; these paths decide the object.");
  } else if (kind === ACCESS_KINDS.FIELD) {
    notes.push("Field access also needs access to its object. Required fields and some standard fields have no field permissions: everyone who can see the object sees them.");
  } else if (kind === ACCESS_KINDS.APEX_CLASS) {
    notes.push("Apex class access matters when the class is called from a Visualforce page, a Lightning component or a REST call. Triggers and most automation run it whoever the user is.");
  } else if (kind === ACCESS_KINDS.VISUALFORCE) {
    notes.push("Users also need access to the page's controller classes and to the objects it shows.");
  } else if (kind === ACCESS_KINDS.CUSTOM_PERMISSION) {
    notes.push("Code, validation rules and flows check custom permissions; what it allows depends on where it is checked.");
  } else if (kind === ACCESS_KINDS.FLOW) {
    notes.push("These paths matter only when the flow is restricted to chosen profiles and permission sets. A flow that is not restricted runs for every user with Run Flows; a record-triggered flow runs for whoever saves the record.");
  }
  notes.push("A session-based permission set gives access only while its session is activated.");
  return notes;
}

/** CSV of who has access through which path (one row per user per path), for the chosen level. */
export function accessPathsCsv(report, level, {activeOnly = false} = {}) {
  const {paths} = accessPaths(report, level, {activeOnly});
  const levelLabel = accessLevels(report.kind).find(item => item.key === level)?.label || level;
  const cell = value => {
    const textValue = value == null ? "" : String(value);
    // Formula-like text is neutralized so a spreadsheet never runs it.
    const safe = /^[=+\-@\t\r]/.test(textValue) ? `'${textValue}` : textValue;
    return /[",\n\r]/.test(safe) ? `"${safe.replaceAll("\"", "\"\"")}"` : safe;
  };
  const rows = [["Subject", "Access", "User", "Username", "Active", "Path type", "Path", "Gives access", "Note"]];
  const kindLabel = {profile: "Profile", permissionSet: "Permission set", group: "Permission set group", notPassed: "Permission set group"};
  for (const path of paths) {
    for (const user of path.users) {
      rows.push([report.subject.apiName || report.subject.label, levelLabel, user.name, user.username, user.active === false ? "No" : "Yes", kindLabel[path.kind],
        path.chain.map(step => step.label).join(" > "), path.kind === PATH_KINDS.NOT_PASSED ? "No" : "Yes",
        path.kind === PATH_KINDS.NOT_PASSED ? path.reason : (path.source?.session ? "Needs session activation" : "")]);
    }
  }
  return rows.map(row => row.map(cell).join(",")).join("\r\n");
}

export class AccessPathService {
  constructor({capabilities, permissionAnalysis = null, now = () => Date.now()} = {}) {
    if (!capabilities) throw new TypeError("AccessPathService requires shared capabilities");
    this.capabilities = capabilities;
    this.permissionAnalysis = permissionAnalysis;
    this.now = now;
  }

  /** Apex classes, Visualforce pages, custom permissions and flows by name (or Id), for the picker. */
  async search(kind, term, {signal = null} = {}) {
    const value = String(term || "").trim();
    if (kind === ACCESS_KINDS.CUSTOM_PERMISSION) {
      return ((await this.capabilities.searchCustomPermissions(value, {limit: 25, signal}))?.records || []).map(record => {
        const apiName = record.NamespacePrefix ? `${record.NamespacePrefix}__${record.DeveloperName}` : record.DeveloperName;
        return {id: record.Id, apiName, label: record.MasterLabel || apiName, type: "CustomPermission", detail: apiName};
      });
    }
    const type = SETUP_SEARCH_TYPES[kind];
    if (!type) throw new TypeError(`Unsupported kind: ${String(kind)}`);
    if (!value) return [];
    return ((await this.capabilities.searchMetadataComponents(type, value, {limit: 15, signal}))?.records || []).map(record => {
      if (kind === ACCESS_KINDS.FLOW) {
        const apiName = record.NamespacePrefix && record.ApiName && !record.ApiName.startsWith(`${record.NamespacePrefix}__`) ? `${record.NamespacePrefix}__${record.ApiName}` : record.ApiName;
        return {id: record.DurableId, apiName, label: record.Label || apiName, type: "Flow", detail: apiName};
      }
      const name = record.NamespacePrefix ? `${record.NamespacePrefix}__${record.Name}` : record.Name;
      return {id: record.Id, apiName: name, label: record.MasterLabel || name, type, detail: name};
    }).filter(item => item.id);
  }

  /**
   * Reads every path to the subject. subject: {apiName} for an object or a field (Object.Field),
   * {apiName: key, field: "Permissions..."} for a system permission, {id} for the rest.
   */
  async analyze({kind, subject, signal = null, onProgress = null} = {}) {
    if (!Object.values(ACCESS_KINDS).includes(kind)) throw new TypeError("Unsupported kind");
    const retrievedAt = this.now();
    const states = {};
    const progress = (stage, completed) => onProgress?.({stage, completed, total: 4});
    progress("grants", 0);
    const values = await this._grants(kind, subject, signal);
    states.grants = {state: "available", count: values.size};

    progress("sources", 1);
    const details = await inBatches([...values.keys()], ids => this.capabilities.getPermissionSetDetails(ids, {withSystemPermissions: false, signal}), signal);
    const sources = details.map(record => sourceOf(record, values.get(record.Id) || [...values.entries()].find(([id]) => same(id, record.Id))?.[1]));
    states.sources = {state: "available", count: sources.length};

    progress("groups", 2);
    const groups = await this._groups(kind, subject, sources, values, states, signal);

    progress("users", 3);
    const profileIds = sources.filter(source => source.type === "profile" && source.profileId).map(source => source.profileId);
    const assignmentIds = [...sources.filter(source => source.type === "permissionSet").map(source => source.id), ...groups.map(group => group.combinedId).filter(Boolean)];
    const [profileUsers, assignments] = await Promise.all([
      this._part(states, "profileUsers", () => inBatches(profileIds, ids => this.capabilities.getUsersByProfileIds(ids, {signal}), signal), signal),
      this._part(states, "assignments", () => inBatches(assignmentIds, ids => this.capabilities.getPermissionAssignmentsForSets(ids, {signal}), signal), signal)
    ]);
    progress("done", 4);
    return {kind,
      subject: {id: subject?.id || null,
        apiName: subject?.apiName || null,
        label: subject?.label || subject?.apiName || subject?.id || null,
        typeLabel: ACCESS_KIND_LABELS[kind]},
      levels: accessLevels(kind),
      sources,
      groups,
      profileUsers: (profileUsers || []).map(record => ({id: record.Id,
        name: text(record.Name) || record.Id,
        username: text(record.Username),
        active: typeof record.IsActive === "boolean" ? record.IsActive : null,
        profileId: text(record.ProfileId)})),
      assignments: (assignments || []).map(record => ({id: record.AssigneeId,
        name: text(record.Assignee?.Name) || record.AssigneeId,
        username: text(record.Assignee?.Username),
        active: typeof record.Assignee?.IsActive === "boolean" ? record.Assignee.IsActive : null,
        permissionSetId: record.PermissionSetId,
        groupId: text(record.PermissionSetGroupId)})).filter(row => row.id),
      states,
      status: Object.values(states).some(item => item.state !== "available") ? "partial" : "complete",
      notes: accessNotes(kind, defaultLevel(kind)),
      retrievedAt};
  }

  /** Which permission sources grant it, and how (one value per level): Map of parent Id → {level: true|false|null}. */
  async _grants(kind, subject, signal) {
    const values = new Map();
    const levels = accessLevels(kind);
    if (kind === ACCESS_KINDS.OBJECT || kind === ACCESS_KINDS.FIELD) {
      const response = kind === ACCESS_KINDS.OBJECT ? await this.capabilities.getObjectPermissionSources(subject.apiName, {signal})
        : await this.capabilities.getFieldPermissionSources(subject.apiName, {signal});
      for (const row of response?.records || []) {
        if (!row.ParentId) continue;
        values.set(row.ParentId, Object.fromEntries(levels.map(level => [level.key, typeof row[level.field] === "boolean" ? row[level.field] : null])));
      }
    } else if (kind === ACCESS_KINDS.PERMISSION) {
      if (!/^Permissions[A-Za-z0-9_]{1,80}$/.test(subject?.field || "")) throw new TypeError("A system permission field is required");
      for (const row of (await this.capabilities.getSystemPermissionSources(subject.field, {signal}))?.records || []) values.set(row.Id, {access: true});
    } else {
      if (!SALESFORCE_ID.test(String(subject?.id || ""))) {
        // Some flows Salesforce provides have a name, not an Id, as their DurableId (standard_approvals__EvaluateApproval).
        throw new TypeError(kind === ACCESS_KINDS.FLOW && subject?.id ? "Salesforce gives this flow no record Id, so which profiles and permission sets can run it cannot be read."
          : "Choose it from the suggestions first.");
      }
      for (const row of (await this.capabilities.getSetupEntityAccessForEntity(subject.id, {signal}))?.records || []) {
        if (row.ParentId) values.set(row.ParentId, {access: true});
      }
    }
    return values;
  }

  /**
   * The groups to show: those assigned through a granting combined permission set, and those that
   * contain a granting permission set (which may still not pass it on). Each with its name, status,
   * components, combined permission set and muting permission set.
   */
  async _groups(kind, subject, sources, values, states, signal) {
    const granting = sources.filter(source => source.type === "permissionSet" && Object.values(source.values).some(value => value === true));
    const containing = await this._part(states, "groups", () => inBatches(granting.map(source => source.id),
      ids => this.capabilities.getGroupsContainingPermissionSets(ids, {signal}), signal), signal) || [];
    const groupIds = [...new Set([...sources.filter(source => source.type === "group" && source.groupId).map(source => source.groupId),
      ...containing.map(row => row.PermissionSetGroupId)].filter(Boolean))];
    if (!groupIds.length) return [];
    const structure = await this._part(states, "groups", async () => {
      const parts = {groups: [], components: [], combined: [], muting: []};
      for (let offset = 0; offset < groupIds.length; offset += BATCH) {
        const batch = await this.capabilities.getPermissionSetGroupStructure(groupIds.slice(offset, offset + BATCH), {signal});
        for (const key of Object.keys(parts)) parts[key].push(...batch[key]);
      }
      return parts;
    }, signal);
    if (!structure) return [];
    const mutingName = new Map(structure.muting.map(row => [String(row.Id).slice(0, 15), row.MasterLabel || row.DeveloperName]));
    const groups = structure.groups.map(row => {
      const components = structure.components.filter(item => same(item.PermissionSetGroupId, row.Id)).map(item => item.PermissionSetId);
      return {id: row.Id,
        label: row.MasterLabel || row.DeveloperName || row.Id,
        apiName: row.DeveloperName,
        status: text(row.Status),
        components: components.filter(id => !/^0QM/.test(id || "")),
        muting: components.filter(id => /^0QM/.test(id || "")).map(id => mutingName.get(String(id).slice(0, 15)) || "a muting permission set"),
        combinedId: structure.combined.find(item => same(item.PermissionSetGroupId, row.Id))?.Id || null};
    });
    // A system permission's sources are only those granting it: read the groups' combined sets to tell muted from granted.
    if (kind === ACCESS_KINDS.PERMISSION) {
      const unknown = groups.map(group => group.combinedId).filter(id => id && ![...values.keys()].some(key => same(key, id)));
      if (unknown.length) {
        const combined = await this._part(states, "groups", () => inBatches(unknown,
          ids => this.capabilities.getPermissionSetDetails(ids, {systemPermissionFields: [subject.field], signal}), signal), signal) || [];
        for (const record of combined) {
          if (typeof record[subject.field] === "boolean" && !sources.some(source => same(source.id, record.Id))) {
            sources.push(sourceOf(record, {access: record[subject.field]}));
          }
        }
      }
    }
    return groups;
  }

  /** One source of the analysis: its value, or null with its state recorded (cancellation still stops it all). */
  async _part(states, name, work, signal) {
    try {
      const value = await work();
      if (!states[name] || states[name].state === "available") states[name] = {state: "available"};
      return value;
    } catch (error) {
      if (cancelled(error, signal)) throw error;
      states[name] = {state: "unavailable", error: failure(error)};
      return null;
    }
  }
}
