/**
 * Monitor: what changed in the org and what needs attention.
 *
 * Every number here is read from Salesforce (or from this browser's last
 * Likely Unused scan), with the source named. Anything Salesforce does not
 * expose to this API is reported as Unavailable with the reason; nothing is
 * estimated. Each source loads and fails on its own, only when Monitor asks.
 */
import {ERROR_CATEGORIES} from "./errors.js";
import {extensionLink, salesforceLink, MONITOR_FOCUS} from "./command-catalog.js";
import {diffSnapshots, pickBaseline, TRACKED_PERMISSIONS} from "./change-tracking.js";

export const MONITOR_WINDOW_DAYS = 7;
const WINDOW = `LAST_N_DAYS:${MONITOR_WINDOW_DAYS}`;

/** Neutral signal labels: a signal is never called an issue without evidence. */
export const SIGNALS = Object.freeze({
  HIGH_IMPACT: "High Impact",
  REVIEW: "Review Recommended",
  CHANGED: "Changed",
  DETECTED: "Detected",
  UNKNOWN: "Unknown"
});

export const MONITOR_SECTIONS = Object.freeze(["audit", "metadata", "security", "automation", "limits", "unused", "health", "logins", "tracking"]);

/** Salesforce Health Check ratings (Setup > Health Check). */
export function healthRating(score) {
  if (!Number.isFinite(score)) return null;
  if (score >= 90) return "Excellent";
  if (score >= 80) return "Very Good";
  if (score >= 70) return "Good";
  if (score >= 55) return "Poor";
  return "Very Poor";
}

const HEALTH_RISK_ORDER = Object.freeze({HIGH_RISK: 0, MEDIUM_RISK: 1, LOW_RISK: 2, INFORMATIONAL: 3});
export const LOGIN_LIMIT = 2000;
export const FAILED_LOGIN_THRESHOLD = 5;

/**
 * Deterministic reading of LoginHistory rows (newest first, as queried).
 * "New" means not seen for that user earlier in the same 7-day window; the
 * window is all the evidence there is, so nothing older is assumed.
 */
export function analyzeLogins(rows = [], {now = Date.now(), timeZoneHour = date => date.getHours()} = {}) {
  const ordered = [...rows].filter(row => row?.UserId && !Number.isNaN(Date.parse(row.LoginTime)))
    .sort((left, right) => Date.parse(left.LoginTime) - Date.parse(right.LoginTime));
  const success = row => String(row.Status || "").toLowerCase() === "success";
  const failures = ordered.filter(row => !success(row));
  const failuresByUser = new Map();
  const reasons = new Map();
  for (const row of failures) {
    failuresByUser.set(row.UserId, (failuresByUser.get(row.UserId) || 0) + 1);
    reasons.set(row.Status || "Unknown", (reasons.get(row.Status || "Unknown") || 0) + 1);
  }
  const seenIps = new Map();
  const seenCountries = new Map();
  const newIps = [];
  const newCountries = [];
  const dayAgo = now - 86_400_000;
  for (const row of ordered.filter(success)) {
    const at = Date.parse(row.LoginTime);
    const ips = seenIps.get(row.UserId) || new Set();
    const countries = seenCountries.get(row.UserId) || new Set();
    const hadHistory = ips.size > 0;
    if (hadHistory && at >= dayAgo && row.SourceIp && !ips.has(row.SourceIp)) {
      newIps.push({userId: row.UserId, ip: row.SourceIp, country: row.CountryIso || null, at: row.LoginTime});
    }
    if (hadHistory && at >= dayAgo && row.CountryIso && countries.size && !countries.has(row.CountryIso)) {
      newCountries.push({userId: row.UserId, country: row.CountryIso, ip: row.SourceIp || null, at: row.LoginTime});
    }
    if (row.SourceIp) ips.add(row.SourceIp);
    if (row.CountryIso) countries.add(row.CountryIso);
    seenIps.set(row.UserId, ips);
    seenCountries.set(row.UserId, countries);
  }
  const night = ordered.filter(success).filter(row => {
    const hour = timeZoneHour(new Date(row.LoginTime));
    return hour >= 0 && hour < 5;
  });
  return {
    total: ordered.length,
    successful: ordered.length - failures.length,
    failed: failures.length,
    users: new Set(ordered.map(row => row.UserId)).size,
    repeatedFailures: [...failuresByUser.entries()].filter(([, count]) => count >= FAILED_LOGIN_THRESHOLD)
      .sort((left, right) => right[1] - left[1]).map(([userId, count]) => ({userId, count})),
    failureReasons: [...reasons.entries()].sort((left, right) => right[1] - left[1]).slice(0, 5)
      .map(([reason, count]) => ({reason, count})),
    newIps: newIps.reverse(),
    newCountries: newCountries.reverse(),
    nightLogins: night.length,
    truncated: rows.length >= LOGIN_LIMIT
  };
}

/** System permissions Monitor watches, as PermissionSet fields (the same list change tracking records). */
export const WATCHED_PERMISSIONS = TRACKED_PERMISSIONS;

const PERMISSION_FILTER = WATCHED_PERMISSIONS.map(([field]) => `PermissionSet.${field} = true`).join(" OR ");
const PERMISSION_SET_FILTER = WATCHED_PERMISSIONS.map(([field]) => `${field} = true`).join(" OR ");
const PERMISSION_SELECT = WATCHED_PERMISSIONS.map(([field]) => field).join(", ");
const FLOW_FAILURES_REASON = "Salesforce does not expose failed flow runs through the API this extension uses; "
  + "they are reported by flow error emails or Event Monitoring (Flow Execution events).";

function text(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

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

/** A limit from REST /limits: used, the maximum, what is left (never below 0) and the percentage used (can pass 100). */
export function meter(limit) {
  const max = Number(limit?.Max);
  const remaining = Number(limit?.Remaining);
  if (!Number.isFinite(max) || !Number.isFinite(remaining) || max <= 0) return null;
  const used = Math.max(0, max - remaining);
  return {used, max, remaining: Math.max(0, remaining), percent: Math.round(used / max * 1000) / 10};
}

const UNUSED_SAMPLE = 8;

/** A component's own Metadata 360 page: objects and fields by API name, the others by their Id. */
export function metadata360ComponentLink(component, host) {
  const byName = component.type === "CustomObject" || component.type === "CustomField" || !component.id;
  return extensionLink("metadata-360", {type: component.type, q: byName ? component.apiName : component.id}, host);
}

function granted(record, prefix = "") {
  return WATCHED_PERMISSIONS.filter(([field]) => (prefix ? record?.[prefix]?.[field] : record?.[field]) === true).map(([, label]) => label);
}

/** Where a Setup Audit Trail entry is best examined. */
export function auditTarget(section, host) {
  const value = String(section || "");
  // "Company Profile" is company information, not a user profile.
  if (/company/i.test(value)) return {label: "Setup Audit Trail", href: salesforceLink(host, "/lightning/setup/SecurityEvents/home"), external: true};
  if (/flow|process|workflow/i.test(value)) return {label: "Flow Intelligence", href: extensionLink("flow-intelligence", {}, host)};
  if (/permission|profile|manage users|role|sharing|security|password|login|session|user/i.test(value)) {
    return {label: "Permission Analysis", href: extensionLink("permission-analysis", {}, host)};
  }
  if (/apex|custom object|customize|field|layout|validation|record type|lightning/i.test(value)) {
    return {label: "Metadata 360", href: extensionLink("metadata-360", {}, host)};
  }
  return {label: "Setup Audit Trail", href: salesforceLink(host, "/lightning/setup/SecurityEvents/home"), external: true};
}

export class MonitorService {
  constructor({capabilities, host = null, repository = null, tracker = null, now = () => Date.now()} = {}) {
    if (!capabilities) throw new TypeError("MonitorService requires shared capabilities");
    this.capabilities = capabilities;
    this.host = host;
    this.repository = repository;
    this.tracker = tracker;
    this.now = now;
    this.results = new Map();
  }

  /** Loads one section (cached for this popup session; forceRefresh reloads it). */
  load(section, {signal = null, forceRefresh = false} = {}) {
    if (!MONITOR_SECTIONS.includes(section)) throw new TypeError(`Unknown Monitor section: ${section}`);
    if (!forceRefresh && this.results.has(section)) return this.results.get(section);
    const promise = this[section]({signal}).then(value => ({...value, retrievedAt: this.now()}));
    this.results.set(section, promise);
    promise.catch(() => this.results.delete(section));
    return promise;
  }

  // --- sources -----------------------------------------------------------------------

  /** Setup changes, from Salesforce's own Setup Audit Trail. */
  async audit({signal}) {
    const response = await this.capabilities.query("SELECT Id, CreatedDate, Action, Section, Display, CreatedBy.Name, DelegateUser "
      + `FROM SetupAuditTrail WHERE CreatedDate = ${WINDOW} ORDER BY CreatedDate DESC LIMIT 100`, {signal});
    const events = (response?.records || []).map(row => ({id: row.Id,
      at: row.CreatedDate,
      section: text(row.Section) || "Setup",
      action: text(row.Action),
      display: text(row.Display) || text(row.Action) || "Setup change",
      by: text(row.CreatedBy?.Name) || text(row.DelegateUser),
      deleted: /\bdelet/i.test(`${row.Action || ""} ${row.Display || ""}`)}));
    return {events, evidence: `SetupAuditTrail, last ${MONITOR_WINDOW_DAYS} days (latest 100)`};
  }

  /** Components created or changed in the window, per metadata type. */
  async metadata({signal}) {
    const q = (soql, tooling = false) => () => this.capabilities.query(soql, {signal, tooling}).then(result => result?.records || []);
    const recent = `WHERE LastModifiedDate = ${WINDOW} ORDER BY LastModifiedDate DESC LIMIT 50`;
    const sources = {
      "Apex classes": q(`SELECT Id, Name, NamespacePrefix, CreatedDate, LastModifiedDate, LastModifiedBy.Name FROM ApexClass ${recent}`),
      "Apex triggers": q(`SELECT Id, Name, TableEnumOrId, CreatedDate, LastModifiedDate, LastModifiedBy.Name FROM ApexTrigger ${recent}`),
      "Custom fields": q("SELECT Id, DeveloperName, NamespacePrefix, TableEnumOrId, CreatedDate, LastModifiedDate, LastModifiedBy.Name "
        + `FROM CustomField ${recent}`, true),
      "Validation rules": q("SELECT Id, ValidationName, EntityDefinition.QualifiedApiName, Active, CreatedDate, LastModifiedDate, "
        + `LastModifiedBy.Name FROM ValidationRule ${recent}`, true),
      "Permission sets": q("SELECT Id, Name, Label, CreatedDate, LastModifiedDate, LastModifiedBy.Name FROM PermissionSet "
        + `WHERE IsOwnedByProfile = false AND Type != 'Group' AND LastModifiedDate = ${WINDOW} ORDER BY LastModifiedDate DESC LIMIT 50`),
      "Permission set groups": q("SELECT Id, DeveloperName, MasterLabel, Status, CreatedDate, LastModifiedDate, LastModifiedBy.Name "
        + `FROM PermissionSetGroup ${recent}`)
    };
    const settled = await Promise.all(Object.entries(sources).map(async ([label, loader]) => [label, await part(loader)]));
    const customObjectIds = [...new Set((settled.find(([label]) => label === "Custom fields")?.[1].value || [])
      .map(row => row.TableEnumOrId).filter(id => /^01I[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?$/.test(id || "")))];
    const objectNames = new Map();
    if (customObjectIds.length) {
      const objects = await part(q(`SELECT Id, DeveloperName, NamespacePrefix FROM CustomObject WHERE Id IN ('${customObjectIds.join("','")}')`, true));
      (objects.value || []).forEach(row => objectNames.set(row.Id,
        `${row.NamespacePrefix ? `${row.NamespacePrefix}__` : ""}${row.DeveloperName}__c`));
    }
    const since = this.now() - (MONITOR_WINDOW_DAYS * 86_400_000);
    const change = row => (Date.parse(row.CreatedDate) >= since ? "Created" : "Modified");
    const items = [];
    for (const [label, result] of settled) {
      for (const row of result.value || []) {
        const base = {at: row.LastModifiedDate, by: text(row.LastModifiedBy?.Name), change: change(row)};
        if (label === "Apex classes") {
          items.push({...base,
            key: `ApexClass:${row.Id}`,
            type: "Apex class",
            name: row.NamespacePrefix ? `${row.NamespacePrefix}__${row.Name}` : row.Name,
            href: extensionLink("metadata-360", {type: "ApexClass", q: row.Id}, this.host)});
        } else if (label === "Apex triggers") {
          items.push({...base,
            key: `ApexTrigger:${row.Id}`,
            type: "Apex trigger",
            name: row.Name,
            href: extensionLink("metadata-360", {type: "ApexTrigger", q: row.Id}, this.host)});
        } else if (label === "Custom fields") {
          const object = objectNames.get(row.TableEnumOrId) || (/^01I/.test(row.TableEnumOrId || "") ? null : row.TableEnumOrId);
          const field = `${row.NamespacePrefix ? `${row.NamespacePrefix}__` : ""}${row.DeveloperName}__c`;
          const qualified = object ? `${object}.${field}` : field;
          items.push({...base,
            key: `CustomField:${row.Id}`,
            type: "Custom field",
            name: qualified,
            href: extensionLink("metadata-360", {type: "CustomField", q: object ? qualified : row.Id}, this.host)});
        } else if (label === "Validation rules") {
          items.push({...base,
            key: `ValidationRule:${row.Id}`,
            type: "Validation rule",
            name: `${row.EntityDefinition?.QualifiedApiName ? `${row.EntityDefinition.QualifiedApiName}.` : ""}${row.ValidationName}`,
            href: extensionLink("metadata-360", {type: "ValidationRule", q: row.Id}, this.host)});
        } else if (label === "Permission sets") {
          items.push({...base,
            key: `PermissionSet:${row.Id}`,
            type: "Permission set",
            name: row.Label || row.Name,
            href: extensionLink("metadata-360", {type: "PermissionSet", q: row.Id, tab: "Access"}, this.host)});
        } else if (label === "Permission set groups") {
          items.push({...base,
            key: `PermissionSetGroup:${row.Id}`,
            type: "Permission set group",
            name: row.MasterLabel || row.DeveloperName,
            href: salesforceLink(this.host, `/lightning/setup/PermSetGroups/page?address=${encodeURIComponent(`/${row.Id}`)}`),
            external: true});
        }
      }
    }
    items.sort((left, right) => String(right.at).localeCompare(String(left.at)));
    return {items,
      sources: settled.map(([label, result]) => ({label, available: !result.error, count: result.value?.length ?? null, reason: result.error?.message || null})),
      evidence: `LastModifiedDate in the last ${MONITOR_WINDOW_DAYS} days (Tooling and REST queries, latest 50 per type)`};
  }

  /** High-impact access now, and what changed about it in the window. */
  async security({signal}) {
    const holders = await Promise.all(WATCHED_PERMISSIONS.map(async ([field, label]) => {
      const result = await part(async () => (await this.capabilities.query("SELECT COUNT_DISTINCT(AssigneeId) total FROM PermissionSetAssignment "
        + `WHERE Assignee.IsActive = true AND PermissionSet.${field} = true`, {signal}))?.records?.[0]?.total);
      return {permission: label, field, users: Number.isFinite(result.value) ? result.value : null, reason: result.error?.message || null};
    }));
    const assignments = await part(async () => (await this.capabilities.query("SELECT Id, AssigneeId, Assignee.Name, Assignee.Username, "
      + `PermissionSet.Label, PermissionSet.IsOwnedByProfile, PermissionSet.Profile.Name, ${WATCHED_PERMISSIONS.map(([field]) => `PermissionSet.${field}`).join(", ")}, `
      + `SystemModstamp FROM PermissionSetAssignment WHERE SystemModstamp = ${WINDOW} AND Assignee.IsActive = true AND (${PERMISSION_FILTER}) `
      + "ORDER BY SystemModstamp DESC LIMIT 50", {signal}))?.records || []);
    const changedSets = await part(async () => (await this.capabilities.query("SELECT Id, Name, Label, IsOwnedByProfile, Profile.Name, "
      + `LastModifiedDate, LastModifiedBy.Name, ${PERMISSION_SELECT} FROM PermissionSet WHERE LastModifiedDate = ${WINDOW} `
      + `AND (${PERMISSION_SET_FILTER}) ORDER BY LastModifiedDate DESC LIMIT 25`, {signal}))?.records || []);
    return {
      holders,
      recentGrants: assignments.value ? assignments.value.map(row => ({key: row.Id,
        userId: row.AssigneeId,
        user: text(row.Assignee?.Name) || row.AssigneeId,
        source: row.PermissionSet?.IsOwnedByProfile ? `Profile: ${text(row.PermissionSet?.Profile?.Name) || "profile"}`
        : `Permission set: ${text(row.PermissionSet?.Label) || "permission set"}`,
        permissions: granted(row, "PermissionSet"),
        at: row.SystemModstamp,
        href: extensionLink("permission-analysis", {user: row.AssigneeId, tab: "risk"}, this.host)})) : null,
      recentGrantsReason: assignments.error?.message || null,
      changedSets: changedSets.value ? changedSets.value.map(row => ({key: row.Id,
        name: row.IsOwnedByProfile ? `Profile: ${text(row.Profile?.Name) || row.Name}` : (row.Label || row.Name),
        permissions: granted(row),
        at: row.LastModifiedDate,
        by: text(row.LastModifiedBy?.Name),
        href: extensionLink("metadata-360", {type: "PermissionSet", q: row.Id, tab: "Access"}, this.host)})) : null,
      changedSetsReason: changedSets.error?.message || null,
      evidence: "PermissionSetAssignment (active users) + PermissionSet LastModifiedDate"
    };
  }

  /** Flows and failed Apex jobs; failed flow runs are not observable here. */
  async automation({signal}) {
    const flowFields = "DurableId, ApiName, Label, ProcessType, TriggerType, TriggerObjectOrEventLabel, IsActive, ActiveVersionId, LatestVersionId";
    let flows = await part(async () => (await this.capabilities.query(`SELECT ${flowFields}, LastModifiedDate, LastModifiedBy FROM FlowDefinitionView `
      + "WHERE IsTemplate = false", {signal, allPages: true}))?.records || []);
    let recentReason = null;
    if (flows.error) {
      // Some orgs do not return the audit fields on this view: totals still work without them.
      const totalsOnly = await part(async () => (await this.capabilities.query(`SELECT ${flowFields} FROM FlowDefinitionView WHERE IsTemplate = false`,
        {signal, allPages: true}))?.records || []);
      if (!totalsOnly.error) {
        recentReason = flows.error.message;
        flows = totalsOnly;
      }
    }
    const jobs = await part(async () => (await this.capabilities.query("SELECT Id, JobType, Status, ExtendedStatus, NumberOfErrors, CreatedDate, "
      + `ApexClass.Name FROM AsyncApexJob WHERE Status = 'Failed' AND CreatedDate = ${WINDOW} ORDER BY CreatedDate DESC LIMIT 20`, {signal}))?.records || []);
    const rows = flows.value || [];
    const since = this.now() - (MONITOR_WINDOW_DAYS * 86_400_000);
    const link = row => extensionLink("flow-intelligence", {flowId: row.ActiveVersionId || row.LatestVersionId, flowDefId: row.DurableId}, this.host);
    const shared = new Map();
    rows.filter(row => row.IsActive && row.TriggerType && row.TriggerObjectOrEventLabel).forEach(row => {
      const key = `${row.TriggerObjectOrEventLabel} · ${row.TriggerType}`;
      shared.set(key, [...(shared.get(key) || []), row]);
    });
    return {
      flows: flows.error ? null : {
        total: rows.length,
        active: rows.filter(row => row.IsActive === true).length,
        inactive: rows.filter(row => row.IsActive !== true).length,
        recent: recentReason ? null : rows.filter(row => Date.parse(row.LastModifiedDate) >= since)
          .sort((left, right) => String(right.LastModifiedDate).localeCompare(String(left.LastModifiedDate)))
          .slice(0, 20)
          .map(row => ({key: row.DurableId,
            name: row.Label || row.ApiName,
            type: row.ProcessType,
            active: row.IsActive === true,
            at: row.LastModifiedDate,
            by: text(row.LastModifiedBy),
            href: link(row)})),
        recentReason,
        // Several active flows on the same object and trigger: their order matters.
        sharedTriggers: [...shared.entries()].filter(([, list]) => list.length > 1)
          .map(([key, list]) => ({key, count: list.length, flows: list.map(row => row.Label || row.ApiName), href: link(list[0])}))
      },
      flowsReason: flows.error?.message || null,
      failedJobs: jobs.value ? jobs.value.map(row => ({key: row.Id,
        name: text(row.ApexClass?.Name) || row.JobType,
        type: row.JobType,
        detail: text(row.ExtendedStatus),
        at: row.CreatedDate})) : null,
      failedJobsReason: jobs.error?.message || null,
      flowFailures: {available: false, reason: FLOW_FAILURES_REASON},
      evidence: "FlowDefinitionView + AsyncApexJob (Status = Failed)"
    };
  }

  /** Salesforce's own Health Check: score and the settings that do not meet the baseline. */
  async health({signal}) {
    const [score, risks] = await Promise.all([
      part(async () => (await this.capabilities.query("SELECT Score FROM SecurityHealthCheck", {signal, tooling: true}))?.records?.[0]?.Score),
      part(async () => (await this.capabilities.query("SELECT RiskType, Setting, SettingGroup, SettingRiskCategory, OrgValue, StandardValue "
        + "FROM SecurityHealthCheckRisks", {signal, tooling: true}))?.records || [])
    ]);
    if (score.error && risks.error) throw Object.assign(new Error(score.error.message), {category: score.error.category});
    const numeric = Number.parseFloat(score.value);
    const rows = risks.value || [];
    const counts = {HIGH_RISK: 0, MEDIUM_RISK: 0, LOW_RISK: 0, MEETS_STANDARD: 0};
    rows.forEach(row => { if (row.RiskType in counts) counts[row.RiskType] += 1; });
    return {
      score: Number.isFinite(numeric) ? Math.round(numeric) : null,
      rating: healthRating(Number.isFinite(numeric) ? Math.round(numeric) : null),
      scoreReason: score.error?.message || null,
      counts,
      risks: risks.value ? rows.filter(row => ["HIGH_RISK", "MEDIUM_RISK", "LOW_RISK"].includes(row.RiskType))
        .sort((left, right) => (HEALTH_RISK_ORDER[left.RiskType] ?? 9) - (HEALTH_RISK_ORDER[right.RiskType] ?? 9))
        .map(row => ({key: `${row.SettingGroup}:${row.Setting}`,
          risk: row.RiskType,
          setting: text(row.Setting) || "Setting",
          group: text(row.SettingGroup),
          orgValue: row.OrgValue == null ? null : String(row.OrgValue),
          standardValue: row.StandardValue == null ? null : String(row.StandardValue)})) : null,
      risksReason: risks.error?.message || null,
      href: salesforceLink(this.host, "/lightning/setup/HealthCheck/home"),
      evidence: "Health Check (Tooling API: SecurityHealthCheck, SecurityHealthCheckRisks)"
    };
  }

  /** Login activity in the window: failures, and IPs or countries new for a user. */
  async logins({signal}) {
    const rows = (await this.capabilities.query("SELECT UserId, LoginTime, SourceIp, Status, LoginType, CountryIso, Application "
      + `FROM LoginHistory WHERE LoginTime = ${WINDOW} ORDER BY LoginTime DESC LIMIT ${LOGIN_LIMIT}`, {signal}))?.records || [];
    const analysis = analyzeLogins(rows, {now: this.now()});
    const flagged = [...new Set([...analysis.repeatedFailures, ...analysis.newIps, ...analysis.newCountries].map(item => item.userId))]
      .filter(id => /^005[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?$/.test(id)).slice(0, 50);
    const names = new Map();
    if (flagged.length) {
      const users = await part(async () => (await this.capabilities.query(`SELECT Id, Name FROM User WHERE Id IN ('${flagged.join("','")}')`,
        {signal}))?.records || []);
      (users.value || []).forEach(user => names.set(user.Id, user.Name));
    }
    const named = item => ({...item,
      user: names.get(item.userId) || item.userId,
      href: extensionLink("permission-analysis", {user: item.userId, tab: "activity"}, this.host)});
    return {...analysis,
      repeatedFailures: analysis.repeatedFailures.map(named),
      newIps: analysis.newIps.map(named),
      newCountries: analysis.newCountries.map(named),
      evidence: `LoginHistory, last ${MONITOR_WINDOW_DAYS} days${analysis.truncated ? ` (latest ${LOGIN_LIMIT})` : ""}`};
  }

  /** API calls and storage, from the org's own limits. */
  async limits({signal}) {
    const limits = await this.capabilities.rest(`/services/data/v${this.capabilities.apiVersion}/limits`, {method: "GET", signal});
    return {api: meter(limits?.DailyApiRequests),
      dataStorage: meter(limits?.DataStorageMB),
      fileStorage: meter(limits?.FileStorageMB),
      evidence: "REST /limits (DailyApiRequests, DataStorageMB, FileStorageMB)"};
  }

  /** Today's snapshot, saved in this browser, compared with an earlier one (a week back when there is one). */
  async tracking({signal}) {
    if (!this.tracker) return {available: false, reason: "Snapshots cannot be saved in this browser (IndexedDB is unavailable)."};
    const {current, history, saved} = await this.tracker.record({signal});
    const baseline = pickBaseline(history, current);
    return {available: true,
      saved,
      current,
      history: history.map(({key, retrievedAt}) => ({key, retrievedAt})),
      baselineKey: baseline?.key || null,
      diff: baseline ? diffSnapshots(baseline, current) : null,
      evidence: "Snapshots saved in this browser each day Monitor runs (identities and settings only)"};
  }

  /** The last Likely Unused scan saved in this browser, if one ran. */
  async unused() {
    if (!this.repository) return {scanned: false, reason: "Local scan history is not available in this browser."};
    const snapshot = await this.repository.getSnapshot(`likely-unused:${this.host || "current-org"}`);
    if (!snapshot) return {scanned: false, reason: "No Likely Unused scan has run for this org in this browser yet."};
    const keys = (snapshot.componentKeys || []).slice(0, 5000);
    const counts = {};
    // The first unused components, each with its own page (the full list is Unused Metadata).
    const samples = [];
    for (const key of keys) {
      const result = await this.repository.getAnalysisResult(`likely-unused:${key}`);
      if (result?.conclusion) counts[result.conclusion] = (counts[result.conclusion] || 0) + 1;
      if (samples.length < UNUSED_SAMPLE && ["Likely Unused", "Possibly Unused"].includes(result?.conclusion)) {
        const component = await this.repository.getComponent(key);
        if (component?.type && component.apiName) {
          samples.push({key,
            type: component.type,
            name: component.label || component.apiName,
            apiName: component.apiName,
            conclusion: result.conclusion,
            href: metadata360ComponentLink(component, this.host)});
        }
      }
    }
    return {scanned: true,
      scannedAt: snapshot.retrievedAt,
      analyzed: keys.length,
      counts,
      samples,
      evidence: "Last Likely Unused scan saved in this browser"};
  }
}

// --- derived views (pure) ------------------------------------------------------------------

/** Items that need attention, each with its evidence and where to look. */
export function needsAttention({limits = null, security = null, automation = null, audit = null, unused = null, health = null, logins = null,
  tracking = null} = {}, {host = null} = {}) {
  const items = [];
  const add = item => items.push(item);
  const gained = (tracking?.diff?.access || []).filter(item => item.gained.length);
  if (gained.length) {
    const users = new Set(gained.flatMap(item => item.gained.map(user => user.id))).size;
    add({key: "tracking:gained",
      signal: SIGNALS.REVIEW,
      title: `${users} user${users === 1 ? "" : "s"} gained high-impact access since ${new Date(tracking.diff.from).toLocaleDateString()}`,
      detail: gained.slice(0, 2).map(item => `${item.permission}: ${item.gained.slice(0, 2).map(user => user.name).join(", ")}`).join("; "),
      evidence: "Snapshot comparison (this browser)",
      action: {type: "monitor", focus: MONITOR_FOCUS.TRACKING}});
  }
  if (health?.counts?.HIGH_RISK) {
    add({key: "health:high",
      signal: SIGNALS.HIGH_IMPACT,
      title: `${health.counts.HIGH_RISK} high-risk security setting${health.counts.HIGH_RISK === 1 ? "" : "s"}`,
      detail: health.risks?.filter(risk => risk.risk === "HIGH_RISK").slice(0, 2).map(risk => risk.setting).join(", ") || null,
      evidence: health.evidence,
      href: health.href,
      external: true});
  }
  if (Number.isFinite(health?.score) && health.score < 70) {
    add({key: "health:score",
      signal: SIGNALS.REVIEW,
      title: `Health Check score ${health.score}% (${health.rating})`,
      detail: "Below Salesforce's Good rating (70%)",
      evidence: health.evidence,
      href: health.href,
      external: true});
  }
  if (logins?.repeatedFailures?.length) {
    const count = logins.repeatedFailures.length;
    add({key: "logins:failures",
      signal: SIGNALS.REVIEW,
      title: `${count} user${count === 1 ? "" : "s"} with ${FAILED_LOGIN_THRESHOLD}+ failed logins`,
      detail: logins.repeatedFailures.slice(0, 2).map(item => `${item.user} (${item.count})`).join(", "),
      evidence: logins.evidence,
      action: {type: "monitor", focus: MONITOR_FOCUS.HEALTH}});
  }
  if (logins?.newCountries?.length) {
    const count = logins.newCountries.length;
    add({key: "logins:countries",
      signal: SIGNALS.DETECTED,
      title: `${count} login${count === 1 ? "" : "s"} from a country new for that user`,
      detail: logins.newCountries.slice(0, 2).map(item => `${item.user} (${item.country})`).join(", "),
      evidence: `${logins.evidence}; new within the window`,
      action: {type: "monitor", focus: MONITOR_FOCUS.HEALTH}});
  }
  for (const [key, label] of [["api", "Daily API requests"], ["dataStorage", "Data storage"], ["fileStorage", "File storage"]]) {
    const value = limits?.[key];
    if (value && value.percent >= 80) {
      add({key: `limit:${key}`,
        signal: value.percent >= 95 ? SIGNALS.HIGH_IMPACT : SIGNALS.REVIEW,
        title: `${label} at ${value.percent}%`,
        detail: `${value.used.toLocaleString()} of ${value.max.toLocaleString()} used`,
        evidence: limits.evidence,
        href: extensionLink("limits", {}, host)});
    }
  }
  const grants = security?.recentGrants || [];
  if (grants.length) {
    const users = new Set(grants.map(grant => grant.userId)).size;
    add({key: "security:grants",
      signal: SIGNALS.REVIEW,
      title: `${users} user${users === 1 ? "" : "s"} gained or changed high-impact access`,
      detail: `${grants.length} assignment${grants.length === 1 ? "" : "s"} created or changed in ${MONITOR_WINDOW_DAYS} days`,
      evidence: "PermissionSetAssignment.SystemModstamp",
      action: {type: "monitor", focus: MONITOR_FOCUS.SECURITY}});
  }
  const sets = security?.changedSets || [];
  if (sets.length) {
    add({key: "security:sets",
      signal: SIGNALS.CHANGED,
      title: `${sets.length} permission set${sets.length === 1 ? "" : "s"} or profile${sets.length === 1 ? "" : "s"} with high-impact permissions changed`,
      detail: sets.slice(0, 2).map(set => set.name).join(", "),
      evidence: "PermissionSet.LastModifiedDate",
      action: {type: "monitor", focus: MONITOR_FOCUS.SECURITY}});
  }
  const jobs = automation?.failedJobs || [];
  if (jobs.length) {
    add({key: "automation:jobs",
      signal: SIGNALS.DETECTED,
      title: `${jobs.length} failed Apex job${jobs.length === 1 ? "" : "s"}`,
      detail: jobs.slice(0, 2).map(job => job.name).join(", "),
      evidence: "AsyncApexJob (Status = Failed)",
      href: salesforceLink(host, "/lightning/setup/AsyncApexJobs/home"),
      external: true});
  }
  const flows = automation?.flows?.recent || [];
  if (flows.length) {
    add({key: "automation:flows",
      signal: SIGNALS.CHANGED,
      title: `${flows.length} flow${flows.length === 1 ? "" : "s"} changed`,
      detail: flows.slice(0, 2).map(flow => flow.name).join(", "),
      evidence: "FlowDefinitionView.LastModifiedDate",
      action: {type: "monitor", focus: MONITOR_FOCUS.AUTOMATION}});
  }
  const permissionEvents = (audit?.events || []).filter(event => /permission|profile|manage users|role|sharing/i.test(event.section));
  if (permissionEvents.length) {
    add({key: "audit:permissions",
      signal: SIGNALS.CHANGED,
      title: `${permissionEvents.length} permission-related Setup change${permissionEvents.length === 1 ? "" : "s"}`,
      detail: permissionEvents[0].display,
      evidence: "SetupAuditTrail",
      action: {type: "monitor", focus: MONITOR_FOCUS.TIMELINE}});
  }
  const unusedCount = (unused?.counts?.["Likely Unused"] || 0) + (unused?.counts?.["Possibly Unused"] || 0);
  if (unused?.scanned && unusedCount) {
    add({key: "unused",
      signal: SIGNALS.REVIEW,
      title: `${unusedCount} component${unusedCount === 1 ? "" : "s"} with no evidence of use`,
      detail: `Last scan ${new Date(unused.scannedAt).toLocaleDateString()}`,
      evidence: unused.evidence,
      href: extensionLink("likely-unused", {}, host)});
  }
  const order = [SIGNALS.HIGH_IMPACT, SIGNALS.REVIEW, SIGNALS.DETECTED, SIGNALS.CHANGED, SIGNALS.UNKNOWN];
  return items.sort((left, right) => order.indexOf(left.signal) - order.indexOf(right.signal));
}

function dayKey(date) {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

/** Changes grouped by day ("Today", "Yesterday", then dates), newest first. */
export function buildTimeline(audit, metadata, {host = null, now = Date.now()} = {}) {
  const fromAudit = (audit?.events || []).map(event => ({key: `audit:${event.id}`,
    at: event.at,
    type: event.section,
    change: event.display,
    component: null,
    by: event.by,
    evidence: "Setup Audit Trail",
    open: auditTarget(event.section, host)}));
  // Without the audit trail, changed metadata still gives a (partial) timeline.
  const fromMetadata = audit ? [] : (metadata?.items || []).map(item => ({key: `metadata:${item.key}`,
    at: item.at,
    type: item.type,
    change: `${item.type} ${item.change.toLowerCase()}`,
    component: item.name,
    by: item.by,
    evidence: "LastModifiedDate",
    open: {label: "Open", href: item.href, external: Boolean(item.external)}}));
  const events = [...fromAudit, ...fromMetadata].filter(event => !Number.isNaN(Date.parse(event.at)))
    .sort((left, right) => Date.parse(right.at) - Date.parse(left.at));
  const today = new Date(now);
  const yesterday = new Date(now - 86_400_000);
  const days = [];
  for (const event of events) {
    const date = new Date(event.at);
    const label = dayKey(date) === dayKey(today) ? "Today" : (dayKey(date) === dayKey(yesterday) ? "Yesterday"
      : date.toLocaleDateString(undefined, {weekday: "short", month: "short", day: "numeric"}));
    if (days[days.length - 1]?.label !== label) days.push({label, events: []});
    days[days.length - 1].events.push(event);
  }
  return days;
}
