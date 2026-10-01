/**
 * Org risk overview for Intelligence: the structural risks in an org, ranked,
 * each with its evidence and the feature that explains it.
 *
 * It reuses Monitor's sources (Health Check, high-impact access, flows, the
 * last Likely Unused scan) and Flow Intelligence's own analysis, and adds two
 * Salesforce facts: which permission sets hand high-impact access to the most
 * people, and Apex test coverage. There is no invented "risk score": items are
 * ranked by the same neutral signals Monitor uses.
 */
import {ERROR_CATEGORIES} from "./errors.js";
import {SIGNALS, WATCHED_PERMISSIONS} from "./monitor-service.js";
import {parseFlowMetadata, analyzeFlow} from "./flow-intelligence-service.js";
import {extensionLink} from "./command-catalog.js";

export const FLOWS_ANALYZED = 5;
const COVERAGE_TARGET = 75;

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

const ORDER = [SIGNALS.HIGH_IMPACT, SIGNALS.REVIEW, SIGNALS.DETECTED, SIGNALS.CHANGED, SIGNALS.UNKNOWN];

export class RiskOverviewService {
  constructor({capabilities, monitor, host = null, orgId = null, now = () => Date.now()} = {}) {
    if (!capabilities || !monitor) throw new TypeError("RiskOverviewService requires capabilities and Monitor");
    this.capabilities = capabilities;
    this.monitor = monitor;
    this.host = host;
    this.orgId = orgId || host;
    this.now = now;
  }

  async _broadGrants(signal) {
    const filter = WATCHED_PERMISSIONS.map(([field]) => `PermissionSet.${field} = true`).join(" OR ");
    const rows = (await this.capabilities.query("SELECT PermissionSetId, PermissionSet.Label, PermissionSet.IsOwnedByProfile, "
      + `PermissionSet.Profile.Name, COUNT(Id) total FROM PermissionSetAssignment WHERE Assignee.IsActive = true AND (${filter}) `
      + "GROUP BY PermissionSetId, PermissionSet.Label, PermissionSet.IsOwnedByProfile, PermissionSet.Profile.Name "
      + "ORDER BY COUNT(Id) DESC LIMIT 5", {signal}))?.records || [];
    return rows.map(row => ({id: row.PermissionSetId,
      name: row.IsOwnedByProfile || row.PermissionSet?.IsOwnedByProfile ? `Profile: ${row.Name || row.PermissionSet?.Profile?.Name || "profile"}`
      : (row.Label || row.PermissionSet?.Label || row.PermissionSetId),
      users: Number(row.total) || 0}));
  }

  async _coverage(signal) {
    const [org, classes] = await Promise.all([
      part(async () => (await this.capabilities.query("SELECT PercentCovered FROM ApexOrgWideCoverage", {signal, tooling: true}))?.records?.[0]?.PercentCovered),
      part(async () => (await this.capabilities.query("SELECT ApexClassOrTriggerId, ApexClassOrTrigger.Name, NumLinesCovered, NumLinesUncovered "
        + "FROM ApexCodeCoverageAggregate WHERE NumLinesUncovered > 0 ORDER BY NumLinesUncovered DESC LIMIT 8", {signal, tooling: true}))?.records || [])
    ]);
    if (org.error && classes.error) throw Object.assign(new Error(org.error.message), {category: org.error.category});
    return {
      percent: Number.isFinite(Number(org.value)) ? Number(org.value) : null,
      classes: (classes.value || []).map(row => {
        const covered = Number(row.NumLinesCovered) || 0;
        const uncovered = Number(row.NumLinesUncovered) || 0;
        return {id: row.ApexClassOrTriggerId,
          name: row.ApexClassOrTrigger?.Name || row.ApexClassOrTriggerId,
          uncovered,
          percent: covered + uncovered ? Math.round(covered / (covered + uncovered) * 100) : null};
      })
    };
  }

  async _flowFindings(automation, signal) {
    const recent = (automation?.flows?.recent || []).filter(flow => flow.active).slice(0, FLOWS_ANALYZED);
    const results = await Promise.all(recent.map(async flow => {
      const versionId = new URLSearchParams(flow.href.split("?")[1] || "").get("flowId");
      if (!versionId) return null;
      const analyzed = await part(async () => {
        const version = await this.capabilities.getFlowVersion(versionId, {signal});
        if (!version) return [];
        const model = parseFlowMetadata({flowVersion: version, definition: {DurableId: flow.key, Label: flow.name}, orgId: this.orgId});
        return (analyzeFlow(model).findings || []).filter(finding => ["high", "medium"].includes(finding.severity));
      });
      return {flow, findings: analyzed.value || [], error: analyzed.error};
    }));
    return results.filter(Boolean);
  }

  /** Loads every area (each on its own) and ranks the risks found. */
  async load({signal = null, forceRefresh = false} = {}) {
    const fromMonitor = section => part(() => this.monitor.load(section, {signal, forceRefresh}));
    const [health, security, automation, unused, grants, coverage] = await Promise.all([
      fromMonitor("health"), fromMonitor("security"), fromMonitor("automation"), fromMonitor("unused"),
      part(() => this._broadGrants(signal)), part(() => this._coverage(signal))
    ]);
    const flows = automation.value ? await part(() => this._flowFindings(automation.value, signal)) : {value: null, error: automation.error};
    const items = [];
    const add = item => items.push(item);
    const host = this.host;

    for (const risk of (health.value?.risks || []).filter(item => item.risk === "HIGH_RISK")) {
      add({key: `health:${risk.key}`,
        area: "Security",
        signal: SIGNALS.HIGH_IMPACT,
        title: risk.setting,
        detail: `Yours: ${risk.orgValue ?? "not set"} · Baseline: ${risk.standardValue ?? "not set"}`,
        evidence: "Salesforce Health Check",
        href: health.value.href,
        external: true});
    }
    for (const holder of (security.value?.holders || []).filter(item => item.users > 0)) {
      add({key: `holders:${holder.field}`,
        area: "Access",
        signal: holder.users > 5 ? SIGNALS.REVIEW : SIGNALS.DETECTED,
        title: `${holder.users} active user${holder.users === 1 ? "" : "s"} with ${holder.permission}`,
        detail: null,
        evidence: "PermissionSetAssignment (active users)",
        href: extensionLink("permission-analysis", {mode: "permission", subject: holder.field.replace(/^Permissions/, "")}, host)});
    }
    for (const grant of (grants.value || []).filter(item => item.users > 1)) {
      add({key: `grant:${grant.id}`,
        area: "Access",
        signal: SIGNALS.DETECTED,
        title: `${grant.name} grants high-impact access`,
        detail: `${grant.users} active assignments`,
        evidence: "PermissionSetAssignment grouped by permission set",
        href: extensionLink("metadata-360", {type: "PermissionSet", q: grant.id, tab: "Access"}, host)});
    }
    for (const result of flows.value || []) {
      for (const finding of result.findings.slice(0, 2)) {
        add({key: `flow:${result.flow.key}:${finding.title}`,
          area: "Automation",
          signal: finding.severity === "high" ? SIGNALS.HIGH_IMPACT : SIGNALS.REVIEW,
          title: `${result.flow.name}: ${finding.title}`,
          detail: finding.reason || null,
          evidence: "Flow Intelligence analysis of the active version",
          href: result.flow.href});
      }
    }
    for (const shared of automation.value?.flows?.sharedTriggers || []) {
      add({key: `shared:${shared.key}`,
        area: "Automation",
        signal: SIGNALS.DETECTED,
        title: `${shared.count} active flows on ${shared.key}`,
        detail: shared.flows.join(", "),
        evidence: "FlowDefinitionView",
        href: shared.href});
    }
    if (Number.isFinite(coverage.value?.percent) && coverage.value.percent < COVERAGE_TARGET) {
      add({key: "coverage:org",
        area: "Code",
        signal: SIGNALS.HIGH_IMPACT,
        title: `Org-wide Apex coverage ${coverage.value.percent}%`,
        detail: `Production deployments need ${COVERAGE_TARGET}%`,
        evidence: "ApexOrgWideCoverage (from the last test runs)",
        href: extensionLink("metadata-360", {type: "ApexClass"}, host)});
    }
    for (const cls of (coverage.value?.classes || []).filter(item => item.percent != null && item.percent < COVERAGE_TARGET).slice(0, 5)) {
      add({key: `coverage:${cls.id}`,
        area: "Code",
        signal: SIGNALS.REVIEW,
        title: `${cls.name}: ${cls.percent}% covered`,
        detail: `${cls.uncovered} lines not covered`,
        evidence: "ApexCodeCoverageAggregate",
        href: extensionLink("metadata-360", {type: "ApexClass", q: cls.id}, host)});
    }
    const unusedCount = (unused.value?.counts?.["Likely Unused"] || 0) + (unused.value?.counts?.["Possibly Unused"] || 0);
    if (unused.value?.scanned && unusedCount) {
      add({key: "unused",
        area: "Cleanup",
        signal: SIGNALS.REVIEW,
        title: `${unusedCount} components with no evidence of use`,
        detail: `Last scan ${new Date(unused.value.scannedAt).toLocaleDateString()}`,
        evidence: unused.value.evidence,
        href: extensionLink("likely-unused", {}, host)});
    }
    items.sort((left, right) => ORDER.indexOf(left.signal) - ORDER.indexOf(right.signal));
    const unavailable = [["Security", health], ["Access", security], ["Automation", flows], ["Code", coverage], ["Permission sets", grants]]
      .filter(([, result]) => result.error).map(([area, result]) => ({area, reason: result.error.message}));
    return {items,
      unavailable,
      unusedScanned: Boolean(unused.value?.scanned),
      flowsAnalyzed: (flows.value || []).length,
      retrievedAt: this.now()};
  }
}
