/**
 * Change tracking: snapshots of what matters in an org, saved in this
 * browser, and the exact differences between two of them.
 *
 * Salesforce's own change sources (Setup Audit Trail, LastModifiedDate) only
 * say that something changed recently. A snapshot records what *was there*,
 * so two snapshots show who gained Modify All Data, which flow got a new
 * active version, and which fields or classes appeared or disappeared, over
 * any period Monitor has run. Snapshots stay in this browser (IndexedDB) and
 * hold identities and settings only, never record data.
 *
 * A category that could not be read in either snapshot is reported as not
 * comparable; it is never shown as "no changes".
 */
import {ERROR_CATEGORIES} from "./errors.js";

export const SNAPSHOT_DB = Object.freeze({
  name: "sfiai_monitor",
  version: 1,
  stores: Object.freeze({snapshots: Object.freeze({maxEntries: 200, maxAgeMs: 120 * 24 * 3600_000})})
});
export const SNAPSHOT_STORE = "snapshots";
export const SNAPSHOTS_PER_ORG = 30;
const ROW_LIMIT = 5000;

/** System permissions whose holders are tracked, as PermissionSet fields. */
export const TRACKED_PERMISSIONS = Object.freeze([
  ["PermissionsModifyAllData", "Modify All Data"],
  ["PermissionsViewAllData", "View All Data"],
  ["PermissionsManageUsers", "Manage Users"],
  ["PermissionsCustomizeApplication", "Customize Application"],
  ["PermissionsAuthorApex", "Author Apex"]
]);

const CATEGORIES = Object.freeze(["access", "permissionSets", "flows", "fields", "apex"]);

function failure(error) {
  return {category: error?.category || ERROR_CATEGORIES.UNKNOWN, message: error?.message || "Salesforce did not answer."};
}

async function part(loader) {
  try {
    return {value: await loader(), error: null};
  } catch (error) {
    if (error?.category === ERROR_CATEGORIES.CANCELLED) throw error;
    return {value: null, error: failure(error)};
  }
}

function dayKey(time) {
  const date = new Date(time);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function qualified(namespace, name) {
  return namespace ? `${namespace}__${name}` : name;
}

/** Reads the tracked categories from Salesforce. Each category succeeds or fails on its own. */
export async function collectSnapshot(capabilities, {host = null, signal = null, now = Date.now()} = {}) {
  const query = (soql, options = {}) => capabilities.query(soql, {signal, allPages: true, ...options}).then(result => result?.records || []);
  const fields = TRACKED_PERMISSIONS.map(([field]) => field);
  const [access, permissionSets, flows, customFields, customObjects, apex] = await Promise.all([
    part(() => query(`SELECT AssigneeId, Assignee.Name, ${fields.map(field => `PermissionSet.${field}`).join(", ")} FROM PermissionSetAssignment `
      + `WHERE Assignee.IsActive = true AND (${fields.map(field => `PermissionSet.${field} = true`).join(" OR ")}) LIMIT ${ROW_LIMIT}`)),
    part(() => query(`SELECT Id, Name, Label, IsOwnedByProfile, Profile.Name, ${fields.join(", ")} FROM PermissionSet `
      + `WHERE PermissionSetGroupId = null LIMIT ${ROW_LIMIT}`)),
    part(() => query("SELECT DurableId, ApiName, Label, IsActive, ActiveVersionId, LatestVersionId FROM FlowDefinitionView WHERE IsTemplate = false")),
    part(() => query(`SELECT Id, DeveloperName, NamespacePrefix, TableEnumOrId FROM CustomField LIMIT ${ROW_LIMIT}`, {tooling: true})),
    part(() => query(`SELECT Id, DeveloperName, NamespacePrefix FROM CustomObject LIMIT ${ROW_LIMIT}`, {tooling: true})),
    part(() => query(`SELECT Id, Name, NamespacePrefix, LengthWithoutComments, LastModifiedDate FROM ApexClass LIMIT ${ROW_LIMIT}`))
  ]);
  const objectNames = new Map((customObjects.value || []).map(row => [row.Id, `${qualified(row.NamespacePrefix, row.DeveloperName)}__c`]));
  const holders = {};
  for (const [field, label] of TRACKED_PERMISSIONS) {
    const users = new Map();
    for (const row of access.value || []) {
      if (row.PermissionSet?.[field] === true && row.AssigneeId) users.set(row.AssigneeId, row.Assignee?.Name || row.AssigneeId);
    }
    holders[label] = [...users.entries()].map(([id, name]) => ({id, name})).sort((left, right) => left.name.localeCompare(right.name));
  }
  return {
    key: `${host || "current-org"}|${dayKey(now)}`,
    host: host || "current-org",
    retrievedAt: now,
    access: access.value ? holders : null,
    permissionSets: permissionSets.value ? permissionSets.value.map(row => ({id: row.Id,
      name: row.IsOwnedByProfile ? `Profile: ${row.Profile?.Name || row.Name}` : (row.Label || row.Name),
      permissions: TRACKED_PERMISSIONS.filter(([field]) => row[field] === true).map(([, label]) => label)})) : null,
    flows: flows.value ? flows.value.map(row => ({id: row.DurableId,
      name: row.Label || row.ApiName,
      active: row.IsActive === true,
      activeVersionId: row.ActiveVersionId || null,
      latestVersionId: row.LatestVersionId || null})) : null,
    fields: customFields.value ? customFields.value.map(row => {
      const object = objectNames.get(row.TableEnumOrId) || row.TableEnumOrId;
      return {id: row.Id, name: `${object}.${qualified(row.NamespacePrefix, row.DeveloperName)}__c`};
    }) : null,
    apex: apex.value ? apex.value.map(row => ({id: row.Id,
      name: qualified(row.NamespacePrefix, row.Name),
      length: row.LengthWithoutComments ?? null,
      lastModified: row.LastModifiedDate || null})) : null,
    truncated: Object.fromEntries([["access", access], ["permissionSets", permissionSets], ["fields", customFields], ["apex", apex]]
      .map(([name, result]) => [name, (result.value?.length || 0) >= ROW_LIMIT])),
    reasons: Object.fromEntries([["access", access], ["permissionSets", permissionSets], ["flows", flows], ["fields", customFields], ["apex", apex]]
      .filter(([, result]) => result.error).map(([name, result]) => [name, result.error.message]))
  };
}

function byId(list) {
  return new Map((list || []).map(item => [item.id, item]));
}

function addedRemoved(before, after) {
  const old = byId(before);
  const now = byId(after);
  return {
    added: [...now.values()].filter(item => !old.has(item.id)),
    removed: [...old.values()].filter(item => !now.has(item.id))
  };
}

/** The exact differences between two snapshots (before → after). Pure. */
export function diffSnapshots(before, after) {
  const comparable = Object.fromEntries(CATEGORIES.map(category => [category, Boolean(before?.[category] && after?.[category])]));
  const diff = {from: before.retrievedAt, to: after.retrievedAt, comparable, reasons: {...before.reasons, ...after.reasons}};
  if (comparable.access) {
    diff.access = TRACKED_PERMISSIONS.map(([, label]) => {
      const {added, removed} = addedRemoved(before.access[label], after.access[label]);
      return {permission: label, gained: added, lost: removed};
    }).filter(item => item.gained.length || item.lost.length);
  }
  if (comparable.permissionSets) {
    const old = byId(before.permissionSets);
    const {added, removed} = addedRemoved(before.permissionSets, after.permissionSets);
    const changed = after.permissionSets.filter(item => old.has(item.id)).map(item => {
      const previous = old.get(item.id).permissions;
      return {id: item.id,
        name: item.name,
        gained: item.permissions.filter(permission => !previous.includes(permission)),
        lost: previous.filter(permission => !item.permissions.includes(permission))};
    }).filter(item => item.gained.length || item.lost.length);
    diff.permissionSets = {added: added.filter(item => item.permissions.length), removed: removed.filter(item => item.permissions.length), changed};
  }
  if (comparable.flows) {
    const old = byId(before.flows);
    const {added, removed} = addedRemoved(before.flows, after.flows);
    const kept = after.flows.filter(item => old.has(item.id));
    diff.flows = {added,
      removed,
      activated: kept.filter(item => item.active && !old.get(item.id).active),
      deactivated: kept.filter(item => !item.active && old.get(item.id).active),
      newVersion: kept.filter(item => item.active && old.get(item.id).active && item.activeVersionId
        && old.get(item.id).activeVersionId && item.activeVersionId !== old.get(item.id).activeVersionId)};
  }
  if (comparable.fields) diff.fields = addedRemoved(before.fields, after.fields);
  if (comparable.apex) {
    const old = byId(before.apex);
    diff.apex = {...addedRemoved(before.apex, after.apex),
      modified: after.apex.filter(item => old.has(item.id) && item.lastModified && old.get(item.id).lastModified
        && item.lastModified !== old.get(item.id).lastModified)};
  }
  diff.total = (diff.access || []).reduce((sum, item) => sum + item.gained.length + item.lost.length, 0)
    + Object.values(diff.permissionSets || {}).reduce((sum, list) => sum + list.length, 0)
    + Object.values(diff.flows || {}).reduce((sum, list) => sum + list.length, 0)
    + Object.values(diff.fields || {}).reduce((sum, list) => sum + list.length, 0)
    + Object.values(diff.apex || {}).reduce((sum, list) => sum + list.length, 0);
  return diff;
}

/** The snapshot to compare with: the latest one at least `days` old, else the oldest earlier one. */
export function pickBaseline(history, current, {days = 7} = {}) {
  const earlier = history.filter(item => item.key !== current.key && item.retrievedAt < current.retrievedAt)
    .sort((left, right) => left.retrievedAt - right.retrievedAt);
  const cutoff = current.retrievedAt - (days * 86_400_000);
  return [...earlier].reverse().find(item => item.retrievedAt <= cutoff) || earlier[0] || null;
}

/** Saves and compares snapshots for one org, on an IndexedDB facade (or the in-memory one in tests). */
export class ChangeTracker {
  constructor({capabilities, store, host = null, now = () => Date.now()} = {}) {
    if (!capabilities || !store) throw new TypeError("ChangeTracker requires capabilities and a store");
    this.capabilities = capabilities;
    this.store = store;
    this.host = host || "current-org";
    this.now = now;
  }

  /** This org's snapshots, oldest first. */
  async history() {
    return (await this.store.getAll(SNAPSHOT_STORE)).filter(item => item?.host === this.host)
      .sort((left, right) => left.retrievedAt - right.retrievedAt);
  }

  /** Takes today's snapshot (replacing an earlier one from today) and keeps the latest SNAPSHOTS_PER_ORG. */
  async record({signal = null} = {}) {
    const current = await collectSnapshot(this.capabilities, {host: this.host, signal, now: this.now()});
    if (CATEGORIES.every(category => current[category] == null)) {
      return {current, history: await this.history(), saved: false};
    }
    await this.store.put(SNAPSHOT_STORE, current.key, current);
    const history = await this.history();
    for (const old of history.slice(0, Math.max(0, history.length - SNAPSHOTS_PER_ORG))) {
      await this.store.delete(SNAPSHOT_STORE, old.key);
    }
    return {current, history: history.slice(-SNAPSHOTS_PER_ORG), saved: true};
  }

  async compareWith(key, current) {
    const baseline = (await this.history()).find(item => item.key === key);
    return baseline ? diffSnapshots(baseline, current) : null;
  }
}
