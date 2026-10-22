/* global React */
/* eslint-disable react/prop-types -- React 15 here ships without the PropTypes package (same as other components). */
/**
 * Monitor: know what changed and what needs attention.
 *
 * Loads only when opened, one source at a time as each answers, and never
 * fills a gap with a guess: a source Salesforce does not expose says
 * "Unavailable" and why. Refresh reloads the sources without reopening
 * the popup.
 */
import {MONITOR_FOCUS} from "../shared/command-catalog.js";
import {monitorFor, loadEngines} from "./popup-services.js";
import {Icon} from "./PopupIcons.js";
import SupportBundlePanel from "./SupportBundlePanel.js";

const h = React.createElement;
const SOURCES = ["limits", "health", "security", "logins", "automation", "audit", "metadata", "unused", "tracking"];
const SECTIONS = Object.freeze([
  {id: MONITOR_FOCUS.HEALTH, label: "Security health", icon: "lock"},
  {id: MONITOR_FOCUS.SECURITY, label: "Security", icon: "shield"},
  {id: MONITOR_FOCUS.AUTOMATION, label: "Automation", icon: "flow"},
  {id: MONITOR_FOCUS.METADATA, label: "Metadata", icon: "layers"},
  {id: MONITOR_FOCUS.DATA, label: "Data / API", icon: "gauge"},
  {id: MONITOR_FOCUS.TRACKING, label: "Change tracking", icon: "compare"},
  {id: MONITOR_FOCUS.TIMELINE, label: "Recent changes", icon: "clock"}
]);

function day(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString([], {weekday: "short", month: "short", day: "numeric"});
}

function time(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"});
}

function when(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString([], {month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"});
}

function signalClass(signal) {
  return `sfi-signal sfi-signal--${String(signal || "Unknown").toLowerCase().replace(/\s+/g, "-")}`;
}

export default class MonitorPanel extends React.PureComponent {
  constructor(props) {
    super(props);
    const focus = props.focus && props.focus !== MONITOR_FOCUS.ATTENTION ? props.focus : null;
    this.state = {sources: {}, open: focus ? {[focus]: true} : {}, engines: null, loadedAt: null, comparison: null, supportOpen: false};
    this.monitor = null;
    this.controller = null;
    this.mounted = false;
    this.sectionRefs = {};
  }

  componentDidMount() {
    this.mounted = true;
    if (this.props.isPopupExpanded) this.load(false);
  }

  componentDidUpdate(prevProps) {
    if (!prevProps.isPopupExpanded && this.props.isPopupExpanded) this.load(false);
    if (prevProps.focusToken !== this.props.focusToken && this.props.focus) this.reveal(this.props.focus);
  }

  componentWillUnmount() {
    this.mounted = false;
    this.controller?.abort();
  }

  reveal(focus) {
    if (focus === MONITOR_FOCUS.ATTENTION) {
      this.attention?.scrollIntoView?.({block: "nearest"});
      return;
    }
    this.setState(state => ({open: {...state.open, [focus]: true}}), () => this.sectionRefs[focus]?.scrollIntoView?.({block: "nearest"}));
  }

  async load(forceRefresh) {
    const {sfHost, sfConn, apiVersion} = this.props;
    this.controller?.abort();
    this.controller = new AbortController();
    const signal = this.controller.signal;
    this.setState(state => ({sources: Object.fromEntries(SOURCES.map(source => [source, {...state.sources[source], loading: true}]))}));
    try {
      const [monitor, engines] = await Promise.all([monitorFor(sfHost, sfConn, apiVersion), loadEngines()]);
      if (!this.mounted || signal.aborted) return;
      this.monitor = monitor;
      this.setState({engines, comparison: null});
      await Promise.all(SOURCES.map(async source => {
        try {
          const value = await monitor.load(source, {signal, forceRefresh});
          if (this.mounted && !signal.aborted) this.setSource(source, {loading: false, value, error: null});
        } catch (error) {
          if (this.mounted && !signal.aborted && error?.category !== "cancelled") {
            this.setSource(source, {loading: false, value: null, error: {message: error?.message || "Salesforce did not answer."}});
          }
        }
      }));
      if (this.mounted && !signal.aborted) this.setState({loadedAt: Date.now()}, () => this.reportSummary());
    } catch (error) {
      if (this.mounted && !signal.aborted) {
        this.setState({sources: Object.fromEntries(SOURCES.map(source => [source, {loading: false, value: null, error: {message: error.message}}]))});
      }
    }
    if (this.props.focus) this.reveal(this.props.focus);
  }

  setSource(source, value) {
    this.setState(state => ({sources: {...state.sources, [source]: value}}));
  }

  value(source) {
    return this.state.sources[source]?.value || null;
  }

  attentionItems() {
    const {engines} = this.state;
    if (!engines) return [];
    return engines.needsAttention({limits: this.value("limits"),
      security: this.value("security"),
      automation: this.value("automation"),
      audit: this.value("audit"),
      unused: this.value("unused"),
      health: this.value("health"),
      logins: this.value("logins"),
      tracking: this.value("tracking")}, {host: this.props.sfHost});
  }

  reportSummary() {
    const count = this.attentionItems().length;
    this.props.onSummary?.(count ? `${count} need${count === 1 ? "s" : ""} attention` : "Nothing needs attention");
  }

  toggle(id) {
    this.setState(state => ({open: {...state.open, [id]: !state.open[id]}}));
  }

  // --- pieces ------------------------------------------------------------------------

  link(item, label = "Open") {
    if (item.action) {
      return h("button", {type: "button", className: "sfi-open", onClick: () => this.props.onAction(item.action)}, label);
    }
    if (!item.href) return null;
    return h("a", {className: "sfi-open", href: item.href, target: item.external ? "_blank" : this.props.linkTarget, rel: "noopener"}, label);
  }

  unavailable(reason) {
    return h("p", {className: "sfi-unavailable"}, h("strong", null, "Unavailable"), reason ? ` · ${reason}` : "");
  }

  sourceState(source) {
    const state = this.state.sources[source];
    if (!state || (state.loading && !state.value)) return h("p", {className: "sfi-loading", role: "status"}, "Loading…");
    if (state.error) return this.unavailable(state.error.message);
    return null;
  }

  tiles() {
    const security = this.value("security");
    const automation = this.value("automation");
    const metadata = this.value("metadata");
    const limits = this.value("limits");
    const audit = this.value("audit");
    const loading = source => this.state.sources[source]?.loading && !this.value(source);
    const failed = source => Boolean(this.state.sources[source]?.error);
    const tile = (id, label, icon, source, value, sub) => ({id,
      label,
      icon,
      value: loading(source) ? "…" : (failed(source) || value == null ? "Unavailable" : value),
      sub: loading(source) || failed(source) ? null : sub});
    const grants = security?.recentGrants;
    const health = this.value("health");
    const holders = security?.holders?.find(item => item.permission === "Modify All Data")?.users;
    const deleted = (audit?.events || []).filter(event => event.deleted).length;
    const created = (metadata?.items || []).filter(item => item.change === "Created").length;
    return [
      tile(MONITOR_FOCUS.AUTOMATION, "Automation", "flow", "automation",
        automation?.flows?.recent ? `${automation.flows.recent.length} changed` : (automation?.flows ? `${automation.flows.active} active` : null),
        automation?.failedJobs ? `${automation.failedJobs.length} failed Apex job${automation.failedJobs.length === 1 ? "" : "s"}` : null),
      // Security leads with Salesforce's own Health Check score when this user can read it.
      Number.isFinite(health?.score)
        ? tile(MONITOR_FOCUS.HEALTH, "Security", "shield", "health", `Health ${health.score}%`,
          `${health.rating}${grants?.length ? ` · ${new Set(grants.map(grant => grant.userId)).size} to review` : ""}`)
        : tile(MONITOR_FOCUS.SECURITY, "Security", "shield", "security",
          grants ? (grants.length ? `${new Set(grants.map(grant => grant.userId)).size} to review` : "No new grants") : null,
          holders != null ? `${holders} with Modify All Data` : null),
      tile(MONITOR_FOCUS.METADATA, "Metadata", "layers", "metadata", metadata ? `${metadata.items.length} changed` : null,
        metadata ? `${created} new${audit ? ` · ${deleted} deleted` : ""}` : null),
      tile(MONITOR_FOCUS.DATA, "Data / API", "gauge", "limits", limits?.api ? `API ${limits.api.percent}% used` : null,
        limits?.dataStorage ? `Storage ${limits.dataStorage.percent}% used` : null)
    ];
  }

  renderSection(id) {
    switch (id) {
      case MONITOR_FOCUS.SECURITY: return this.renderSecurity();
      case MONITOR_FOCUS.HEALTH: return this.renderHealth();
      case MONITOR_FOCUS.TRACKING: return this.renderTracking();
      case MONITOR_FOCUS.AUTOMATION: return this.renderAutomation();
      case MONITOR_FOCUS.METADATA: return this.renderMetadata();
      case MONITOR_FOCUS.DATA: return this.renderData();
      default: return this.renderTimeline();
    }
  }

  renderSecurity() {
    const security = this.value("security");
    if (!security) return this.sourceState("security");
    return h("div", null,
      h("h4", {className: "sfi-sub"}, "High-impact access now (active users)"),
      h("ul", {className: "sfi-rows"}, security.holders.map(item => h("li", {key: item.field},
        h("span", null, item.permission),
        item.users == null ? h("span", {className: "sfi-muted", title: item.reason || ""}, "Unavailable")
        : h("a", {href: `permission-analysis.html?${new URLSearchParams({host: this.props.sfHost,
          mode: "permission",
          subject: item.field.replace(/^Permissions/, "")})}`,
        target: this.props.linkTarget}, `${item.users} user${item.users === 1 ? "" : "s"}`)))),
      h("h4", {className: "sfi-sub"}, "Gained or changed in 7 days"),
      security.recentGrants == null ? this.unavailable(security.recentGrantsReason)
      : (security.recentGrants.length ? h("ul", {className: "sfi-events"}, security.recentGrants.map(grant => h("li", {key: grant.key},
        h("span", {className: "sfi-signal sfi-signal--review-recommended"}, "Review Recommended"),
        h("strong", null, grant.user), h("span", null, `${grant.permissions.join(", ")} via ${grant.source}`),
        h("small", null, `${when(grant.at)} · PermissionSetAssignment`), this.link(grant, "View access"))))
      : h("p", {className: "sfi-muted"}, "No high-impact assignments created or changed.")),
      h("h4", {className: "sfi-sub"}, "High-impact permission sets and profiles changed"),
      security.changedSets == null ? this.unavailable(security.changedSetsReason)
      : (security.changedSets.length ? h("ul", {className: "sfi-events"}, security.changedSets.map(set => h("li", {key: set.key},
        h("span", {className: "sfi-signal sfi-signal--changed"}, "Changed"),
        h("strong", null, set.name), h("span", null, `Grants ${set.permissions.join(", ")}`),
        h("small", null, `${when(set.at)}${set.by ? ` by ${set.by}` : ""} · PermissionSet.LastModifiedDate`), this.link(set))))
      : h("p", {className: "sfi-muted"}, "None changed.")));
  }

  renderHealth() {
    const health = this.value("health");
    const logins = this.value("logins");
    const riskLabel = {HIGH_RISK: "High Impact", MEDIUM_RISK: "Review Recommended", LOW_RISK: "Detected"};
    const riskClass = {HIGH_RISK: "high-impact", MEDIUM_RISK: "review-recommended", LOW_RISK: "detected"};
    return h("div", null,
      h("h4", {className: "sfi-sub"}, "Salesforce Health Check"),
      !health ? this.sourceState("health") : h("div", null,
        Number.isFinite(health.score) ? h("div", {className: "sfi-score"},
          h("span", {className: "sfi-score__value"}, `${health.score}%`),
          h("span", {className: "sfi-score__text"}, h("strong", null, health.rating),
            h("small", null, `${health.counts.HIGH_RISK} high · ${health.counts.MEDIUM_RISK} medium · ${health.counts.LOW_RISK} low risk`)),
          h("span", {className: "sfi-meter__track sfi-score__track",
            role: "meter",
            "aria-valuemin": 0,
            "aria-valuemax": 100,
            "aria-valuenow": health.score,
            "aria-label": `Health Check score ${health.score}%`},
          h("span", {className: `sfi-meter__bar${health.score < 55 ? " is-high" : (health.score < 70 ? " is-warn" : "")}`,
            style: {width: `${health.score}%`}}))) : this.unavailable(health.scoreReason),
        health.risks == null ? this.unavailable(health.risksReason)
        : (health.risks.length ? h("ul", {className: "sfi-events"}, health.risks.slice(0, 8).map(risk => h("li", {key: risk.key},
          h("span", {className: `sfi-signal sfi-signal--${riskClass[risk.risk]}`}, riskLabel[risk.risk]),
          h("strong", null, risk.setting),
          h("span", null, `Yours: ${risk.orgValue ?? "not set"} · Baseline: ${risk.standardValue ?? "not set"}`),
          h("small", null, `${risk.group || "Setting"} · Health Check`))))
        : h("p", {className: "sfi-muted"}, "Every setting meets the baseline.")),
        h("a", {className: "sfi-open", href: health.href, target: "_blank", rel: "noopener"}, "Open Health Check")),
      h("h4", {className: "sfi-sub"}, "Logins in 7 days"),
      !logins ? this.sourceState("logins") : h("div", null,
        h("p", {className: "sfi-facts"}, `${logins.total.toLocaleString()} logins by ${logins.users} user${logins.users === 1 ? "" : "s"} · ${logins.failed} failed`
          + `${logins.nightLogins ? ` · ${logins.nightLogins} between midnight and 5am (your time zone)` : ""}`),
        logins.repeatedFailures.length ? h("ul", {className: "sfi-events"}, logins.repeatedFailures.slice(0, 5).map(item => h("li", {key: item.userId},
          h("span", {className: "sfi-signal sfi-signal--review-recommended"}, "Review Recommended"),
          h("strong", null, item.user), h("span", null, `${item.count} failed logins`),
          h("small", null, "LoginHistory"), this.link(item, "Login activity")))) : null,
        logins.newCountries.length || logins.newIps.length ? h("ul", {className: "sfi-events"},
          [...logins.newCountries.map(item => ({...item, key: `c:${item.userId}:${item.at}`, what: `New country: ${item.country}`})),
            ...logins.newIps.filter(item => !logins.newCountries.some(country => country.userId === item.userId && country.at === item.at))
              .map(item => ({...item, key: `i:${item.userId}:${item.at}`, what: `New IP: ${item.ip}${item.country ? ` (${item.country})` : ""}`}))]
            .slice(0, 8).map(item => h("li", {key: item.key},
              h("span", {className: "sfi-signal sfi-signal--detected"}, "Detected"),
              h("strong", null, item.user), h("span", null, item.what),
              h("small", null, `${when(item.at)} · not seen for this user earlier in the window`), this.link(item, "Login activity"))))
        : h("p", {className: "sfi-muted"}, "No IPs or countries new for a user in the last 24 hours."),
        logins.failureReasons.length ? h("p", {className: "sfi-evidence"}, "Failure reasons: ",
          logins.failureReasons.map(item => `${item.reason} (${item.count})`).join(", ")) : null,
        h("p", {className: "sfi-evidence"}, logins.evidence)));
  }

  /** Compares today's snapshot with another saved one. */
  async compareWith(key) {
    const tracking = this.value("tracking");
    if (!tracking?.current || !this.monitor?.tracker) return;
    const diff = key === tracking.baselineKey ? tracking.diff : await this.monitor.tracker.compareWith(key, tracking.current);
    if (this.mounted) this.setState({comparison: {key, diff}});
  }

  renderTracking() {
    const tracking = this.value("tracking");
    if (!tracking) return this.sourceState("tracking");
    if (!tracking.available) return this.unavailable(tracking.reason);
    const key = this.state.comparison?.key || tracking.baselineKey;
    const diff = this.state.comparison ? this.state.comparison.diff : tracking.diff;
    const earlier = tracking.history.filter(item => item.key !== tracking.current.key);
    const row = (key, signal, title, detail, href = null) => h("li", {key},
      h("span", {className: `sfi-signal sfi-signal--${signal}`}, signal === "high-impact" ? "High Impact" : (signal === "review-recommended"
        ? "Review Recommended" : "Changed")),
      h("strong", null, title), detail ? h("span", null, detail) : null,
      h("small", null, "Snapshot comparison"),
      href ? h("a", {className: "sfi-open", href, target: this.props.linkTarget}, "Open") : null);
    const host = this.props.sfHost;
    const link = (page, params) => `${page}.html?${new URLSearchParams({host, ...params})}`;
    const items = [];
    if (diff) {
      for (const change of diff.access || []) {
        change.gained.forEach(user => items.push(row(`g:${change.permission}:${user.id}`, "review-recommended", `${user.name} gained ${change.permission}`,
          null, link("permission-analysis", {user: user.id, tab: "risk"}))));
        change.lost.forEach(user => items.push(row(`l:${change.permission}:${user.id}`, "changed", `${user.name} lost ${change.permission}`,
          null, link("permission-analysis", {user: user.id, tab: "risk"}))));
      }
      const sets = diff.permissionSets || {};
      (sets.changed || []).forEach(set => items.push(row(`ps:${set.id}`, set.gained.length ? "review-recommended" : "changed", set.name,
        [set.gained.length ? `now grants ${set.gained.join(", ")}` : null, set.lost.length ? `no longer grants ${set.lost.join(", ")}` : null]
          .filter(Boolean).join("; "), link("metadata-360", {type: "PermissionSet", q: set.id, tab: "Access"}))));
      (sets.added || []).forEach(set => items.push(row(`psa:${set.id}`, "review-recommended", `New: ${set.name}`, `Grants ${set.permissions.join(", ")}`,
        link("metadata-360", {type: "PermissionSet", q: set.id, tab: "Access"}))));
      (sets.removed || []).forEach(set => items.push(row(`psr:${set.id}`, "changed", `Removed: ${set.name}`, null)));
      const flows = diff.flows || {};
      const flowLink = flow => link("flow-intelligence", {flowId: flow.activeVersionId || flow.latestVersionId || "", flowDefId: flow.id});
      (flows.newVersion || []).forEach(flow => items.push(row(`fv:${flow.id}`, "changed", flow.name, "New active version", flowLink(flow))));
      (flows.activated || []).forEach(flow => items.push(row(`fa:${flow.id}`, "changed", flow.name, "Activated", flowLink(flow))));
      (flows.deactivated || []).forEach(flow => items.push(row(`fd:${flow.id}`, "changed", flow.name, "Deactivated", flowLink(flow))));
      (flows.added || []).forEach(flow => items.push(row(`fn:${flow.id}`, "changed", flow.name, "New flow", flowLink(flow))));
      (flows.removed || []).forEach(flow => items.push(row(`fr:${flow.id}`, "changed", flow.name, "Flow deleted")));
      (diff.fields?.added || []).forEach(field => items.push(row(`cf:${field.id}`, "changed", field.name, "New custom field",
        link("metadata-360", {type: "CustomField", q: field.id}))));
      (diff.fields?.removed || []).forEach(field => items.push(row(`cfr:${field.id}`, "changed", field.name, "Custom field deleted")));
      (diff.apex?.added || []).forEach(cls => items.push(row(`aa:${cls.id}`, "changed", cls.name, "New Apex class",
        link("metadata-360", {type: "ApexClass", q: cls.id}))));
      (diff.apex?.modified || []).forEach(cls => items.push(row(`am:${cls.id}`, "changed", cls.name, "Apex class modified",
        link("metadata-360", {type: "ApexClass", q: cls.id}))));
      (diff.apex?.removed || []).forEach(cls => items.push(row(`ar:${cls.id}`, "changed", cls.name, "Apex class deleted")));
    }
    const notComparable = diff ? Object.entries(diff.comparable).filter(([, ok]) => !ok).map(([category]) => category) : [];
    const labels = {access: "High-impact access", permissionSets: "Permission sets", flows: "Flows", fields: "Custom fields", apex: "Apex classes"};
    return h("div", null,
      !earlier.length ? h("p", {className: "sfi-muted"}, `First snapshot saved ${day(tracking.current.retrievedAt)}. Changes appear the next day Monitor runs, `
        + "compared with this one.")
      : h("label", {className: "sfi-compare"}, "Compare today with ",
        h("select", {value: key || "", onChange: event => this.compareWith(event.target.value), "aria-label": "Compare with snapshot"},
          earlier.slice().reverse().map(item => h("option", {key: item.key, value: item.key}, day(item.retrievedAt))))),
      diff ? (items.length ? h("ul", {className: "sfi-events"}, items.slice(0, 40))
      : h("p", {className: "sfi-muted"}, `No changes since ${day(diff.from)} in what both snapshots could read.`)) : null,
      items.length > 40 ? h("p", {className: "sfi-evidence"}, `Showing 40 of ${items.length} changes.`) : null,
      notComparable.map(category => h("p", {key: category, className: "sfi-unavailable"}, h("strong", null, `${labels[category]}: not comparable`),
        diff.reasons?.[category] ? ` · ${diff.reasons[category]}` : " · not readable in one of the snapshots")),
      h("p", {className: "sfi-evidence"}, `${tracking.evidence}. ${tracking.history.length} kept.`));
  }

  renderAutomation() {
    const automation = this.value("automation");
    if (!automation) return this.sourceState("automation");
    const flows = automation.flows;
    return h("div", null,
      flows ? h("p", {className: "sfi-facts"}, `${flows.total} flows · ${flows.active} active · ${flows.inactive} inactive`)
      : this.unavailable(automation.flowsReason),
      h("h4", {className: "sfi-sub"}, "Flows changed in 7 days"),
      !flows ? null : (flows.recent == null ? this.unavailable(flows.recentReason)
      : (flows.recent.length ? h("ul", {className: "sfi-events"}, flows.recent.map(flow => h("li", {key: flow.key},
        h("span", {className: "sfi-signal sfi-signal--changed"}, "Changed"),
        h("strong", null, flow.name), h("span", null, `${flow.type || "Flow"}${flow.active ? "" : " · inactive"}`),
        h("small", null, `${when(flow.at)}${flow.by ? ` by ${flow.by}` : ""} · FlowDefinitionView`), this.link(flow, "Flow Intelligence"))))
      : h("p", {className: "sfi-muted"}, "No flows changed."))),
      flows?.sharedTriggers?.length ? h("div", null,
        h("h4", {className: "sfi-sub"}, "Several active flows on one trigger"),
        h("ul", {className: "sfi-events"}, flows.sharedTriggers.map(group => h("li", {key: group.key},
          h("span", {className: "sfi-signal sfi-signal--detected"}, "Detected"),
          h("strong", null, group.key), h("span", null, `${group.count} flows: ${group.flows.join(", ")}`),
          h("small", null, "Their order and combined effect are worth checking · FlowDefinitionView"), this.link(group, "Flow Intelligence"))))) : null,
      h("h4", {className: "sfi-sub"}, "Failed Apex jobs in 7 days"),
      automation.failedJobs == null ? this.unavailable(automation.failedJobsReason)
      : (automation.failedJobs.length ? h("ul", {className: "sfi-events"}, automation.failedJobs.map(job => h("li", {key: job.key},
        h("span", {className: "sfi-signal sfi-signal--detected"}, "Detected"),
        h("strong", null, job.name), h("span", null, job.detail || job.type),
        h("small", null, `${when(job.at)} · AsyncApexJob`))))
      : h("p", {className: "sfi-muted"}, "No failed Apex jobs.")),
      h("h4", {className: "sfi-sub"}, "Failed flow runs"),
      this.unavailable(automation.flowFailures.reason));
  }

  renderMetadata() {
    const metadata = this.value("metadata");
    const unused = this.value("unused");
    const audit = this.value("audit");
    const deleted = (audit?.events || []).filter(event => event.deleted);
    return h("div", null,
      !metadata ? this.sourceState("metadata") : h("div", null,
        metadata.items.length ? h("ul", {className: "sfi-events"}, metadata.items.slice(0, 25).map(item => h("li", {key: item.key},
          h("span", {className: "sfi-signal sfi-signal--changed"}, item.change),
          h("strong", null, item.name), h("span", null, item.type),
          h("small", null, `${when(item.at)}${item.by ? ` by ${item.by}` : ""} · LastModifiedDate`),
          this.link(item, item.external ? "Open" : "Impact & usage"))))
        : h("p", {className: "sfi-muted"}, "Nothing changed in the watched types."),
        metadata.sources.filter(source => !source.available).map(source => h("p", {key: source.label, className: "sfi-unavailable"},
          h("strong", null, `${source.label}: Unavailable`), source.reason ? ` · ${source.reason}` : ""))),
      h("h4", {className: "sfi-sub"}, "Deleted (Setup Audit Trail)"),
      audit ? (deleted.length ? h("ul", {className: "sfi-events"}, deleted.map(event => h("li", {key: event.id},
        h("span", {className: "sfi-signal sfi-signal--changed"}, "Deleted"), h("strong", null, event.display),
        h("small", null, `${when(event.at)}${event.by ? ` by ${event.by}` : ""} · SetupAuditTrail`))))
      : h("p", {className: "sfi-muted"}, "No deletions recorded.")) : this.sourceState("audit"),
      h("h4", {className: "sfi-sub"}, "Potentially unused"),
      !unused ? this.sourceState("unused") : (unused.scanned ? this.renderUnused(unused)
      : h("p", {className: "sfi-muted"}, `${unused.reason} `,
        h("a", {href: `likely-unused.html?${new URLSearchParams({host: this.props.sfHost})}`, target: this.props.linkTarget}, "Run a scan"))));
  }

  /** The last scan's unused components: each opens its own Metadata 360 page; the full list is Unused Metadata. */
  renderUnused(unused) {
    const total = (unused.counts["Likely Unused"] || 0) + (unused.counts["Possibly Unused"] || 0);
    const samples = unused.samples || [];
    return h("div", null,
      h("p", {className: "sfi-facts"}, `${total} of ${unused.analyzed} components without evidence of use · scan of ${new Date(unused.scannedAt).toLocaleDateString()}`),
      samples.length ? h("ul", {className: "sfi-events"}, samples.map(item => h("li", {key: item.key},
        h("span", {className: "sfi-signal sfi-signal--review-recommended"}, item.conclusion),
        h("strong", null, item.name), h("span", null, item.type.replace(/([a-z])([A-Z])/g, "$1 $2")),
        h("a", {className: "sfi-events__open", href: item.href, target: this.props.linkTarget, title: `${item.apiName} in Metadata 360`}, "Open")))) : null,
      total ? h("a", {className: "sfi-open", href: `likely-unused.html?${new URLSearchParams({host: this.props.sfHost})}`, target: this.props.linkTarget},
        `See all ${total} in Unused Metadata`) : null);
  }

  renderData() {
    const limits = this.value("limits");
    if (!limits) return this.sourceState("limits");
    // Salesforce's own numbers from REST /limits: used of the maximum, and what is left.
    const meterRow = (label, value, format, left) => h("li", {key: label, className: "sfi-meter"},
      h("span", null, label),
      value ? h("span", {className: "sfi-meter__track",
        role: "meter",
        "aria-valuemin": 0,
        "aria-valuemax": 100,
        "aria-valuenow": value.percent,
        "aria-label": `${label} ${value.percent}% used`},
      h("span", {className: `sfi-meter__bar${value.percent >= 90 ? " is-high" : (value.percent >= 80 ? " is-warn" : "")}`,
        style: {width: `${Math.min(100, value.percent)}%`}})) : null,
      h("strong", null, value ? `${value.percent}%` : "Not reported"),
      value ? h("small", {className: "sfi-meter__numbers"}, `${format(value.used)} of ${format(value.max)} used · ${format(value.remaining)} ${left}`) : null);
    const calls = number => number.toLocaleString();
    const megabytes = number => (number >= 1024 ? `${(number / 1024).toLocaleString(undefined, {maximumFractionDigits: 1})} GB`
      : `${number.toLocaleString()} MB`);
    return h("div", null,
      h("ul", {className: "sfi-meters"}, meterRow("Daily API requests", limits.api, calls, "left in the last 24 hours"),
        meterRow("Data storage", limits.dataStorage, megabytes, "free"),
        meterRow("File storage", limits.fileStorage, megabytes, "free")),
      h("p", {className: "sfi-evidence"}, limits.evidence, " · ",
        h("a", {href: `limits.html?${new URLSearchParams({host: this.props.sfHost})}`, target: this.props.linkTarget}, "All limits")),
      h("button", {type: "button", className: "sfi-open sfi-org-link", onClick: () => this.props.onAction({type: "tool", kind: "org"})},
        "Org details: edition, instance, API and logs"));
  }

  renderTimeline() {
    const {engines} = this.state;
    const audit = this.value("audit");
    const metadata = this.value("metadata");
    const auditState = this.state.sources.audit;
    if (!engines || (!audit && auditState?.loading)) return h("p", {className: "sfi-loading", role: "status"}, "Loading…");
    const days = engines.buildTimeline(audit, metadata, {host: this.props.sfHost});
    return h("div", null,
      !audit && auditState?.error ? h("p", {className: "sfi-unavailable"}, h("strong", null, "Setup Audit Trail unavailable"),
        ` · ${auditState.error.message}. Showing changed metadata instead.`) : null,
      days.length ? days.map(day => h("div", {key: day.label, className: "sfi-day"},
        h("h4", {className: "sfi-day__label"}, day.label),
        h("ol", {className: "sfi-timeline"}, day.events.map(event => h("li", {key: event.key},
          h("time", {dateTime: event.at}, time(event.at)),
          h("div", null,
            h("span", {className: "sfi-timeline__type"}, event.type),
            h("strong", null, event.change),
            event.component ? h("span", null, event.component) : null,
            h("small", null, `${event.by ? `${event.by} · ` : ""}${event.evidence}`)),
          event.open?.href ? h("a", {className: "sfi-open",
            href: event.open.href,
            target: event.open.external ? "_blank" : this.props.linkTarget,
            rel: "noopener",
            title: `Open in ${event.open.label}`}, "Open") : null)))))
      : h("p", {className: "sfi-muted"}, "No changes recorded in the last 7 days."));
  }

  render() {
    const items = this.attentionItems();
    const loadingAny = SOURCES.some(source => this.state.sources[source]?.loading);
    return h("div", {className: "sfi-monitor"},
      h("div", {className: "sfi-monitor__head"},
        h("span", null, "Last 7 days", this.state.loadedAt ? h("small", null, ` · checked ${time(this.state.loadedAt)}`) : null),
        h("button", {type: "button",
          className: "sfi-icon-button",
          onClick: () => this.load(true),
          disabled: loadingAny,
          "aria-label": "Refresh Monitor",
          title: "Refresh"}, h(Icon, {name: "refresh", size: 14}))),
      h("div", {className: "sfi-tiles", role: "list", "aria-label": "Org health"}, this.tiles().map(tile => h("button", {key: tile.id,
        type: "button",
        role: "listitem",
        className: "sfi-tile",
        onClick: () => this.reveal(tile.id),
        title: `Show ${tile.label}`},
      h("span", {className: "sfi-tile__label"}, h(Icon, {name: tile.icon, size: 12}), tile.label),
      h("strong", {className: tile.value === "Unavailable" ? "is-unavailable" : ""}, tile.value),
      tile.sub ? h("small", null, tile.sub) : null))),
      h("section", {className: "sfi-attention", ref: element => { this.attention = element; }, "aria-label": "Needs attention"},
        h("h3", {className: "sfi-section__title"}, "Needs attention"),
        items.length ? h("ul", {className: "sfi-events"}, items.map(item => h("li", {key: item.key},
          h("span", {className: signalClass(item.signal)}, item.signal),
          h("strong", null, item.title), item.detail ? h("span", null, item.detail) : null,
          h("small", null, `Evidence: ${item.evidence}`), this.link(item))))
        : h("p", {className: "sfi-muted", role: "status"}, loadingAny ? "Checking…"
        : "Nothing needs attention, based on the sources that answered.")),
      h("section", {className: "sfi-support", "aria-label": "Support Bundle"},
        h("div", {className: "sfi-support-launch"},
          h("div", null,
            h("strong", null, "Need help with an issue?"),
            h("p", {className: "sfi-muted"}, "Prepare a private, reviewable diagnostic report with your Salesforce context and reproduction notes.")),
          h("button", {type: "button", className: "sfi-open", onClick: () => this.setState(state => ({supportOpen: !state.supportOpen})),
            "aria-expanded": this.state.supportOpen ? "true" : "false"}, this.state.supportOpen ? "Close report setup" : "Create support report")),
        this.state.supportOpen ? h(SupportBundlePanel, {...this.props, onClose: () => this.setState({supportOpen: false})}) : null),
      SECTIONS.map(section => h("section", {key: section.id, className: "sfi-card sfi-collapsible", ref: element => { this.sectionRefs[section.id] = element; }},
        h("button", {type: "button",
          className: "sfi-disclosure",
          "aria-expanded": this.state.open[section.id] ? "true" : "false",
          onClick: () => this.toggle(section.id)},
        h(Icon, {name: "chevron", size: 12, className: `sfi-disclosure__chevron${this.state.open[section.id] ? " is-open" : ""}`}),
        h(Icon, {name: section.icon, size: 13}), h("span", {className: "sfi-disclosure__title"}, section.label)),
        this.state.open[section.id] ? h("div", {className: "sfi-collapsible__body"}, this.renderSection(section.id)) : null)));
  }
}
