/* global React */
/* eslint-disable react/prop-types -- React 15 here ships without the PropTypes package (same as other components). */
/**
 * "On this page": a dashboard for the Salesforce page that is open (record, object, field,
 * flow, user, permission set or profile), plus "You", the signed-in user's own dashboard.
 *
 * The engines are loaded on first use (dynamic import), so opening the popup costs nothing
 * extra until this card is shown. Every number is built from Salesforce evidence by
 * PageContextService; nothing here guesses. Each dashboard ends with the actions that
 * fit its page (inspect, tools, Org Explorer 360, Permission Analysis...).
 */
import {servicesFor} from "./popup-services.js";

const h = React.createElement;

const KIND_TITLES = Object.freeze({
  record: "Record",
  user: "User",
  flow: "Flow",
  object: "Object",
  field: "Field",
  permissionSet: "Permission set",
  profile: "Profile",
  home: "You"
});

function dateTime(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

/** "5 min ago", "3 h ago", "2 d ago"; older dates as a date. */
function ago(value) {
  if (!value) return null;
  const time = new Date(value).getTime();
  if (Number.isNaN(time)) return String(value);
  const minutes = Math.round((Date.now() - time) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`;
  if (minutes < 30 * 24 * 60) return `${Math.round(minutes / (24 * 60))} d ago`;
  return new Date(time).toLocaleDateString();
}

function count(value, noun) {
  return `${value} ${noun}${value === 1 ? "" : "s"}`;
}

function initials(name) {
  return String(name || "?").split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]).join("").toUpperCase();
}

function Badge({ok, label, unknown = false}) {
  const tone = unknown ? "unknown" : (ok ? "yes" : "no");
  return h("span", {className: `tp-badge tp-badge--${tone}`, title: unknown ? `${label}: unknown` : `${label}: ${ok ? "yes" : "no"}`},
    unknown ? "?" : (ok ? "✓" : "✗"), " ", label);
}

function Fact({label, value}) {
  if (value == null || value === "") return null;
  return h("div", {className: "tp-fact"}, h("span", null, label), h("strong", null, String(value)));
}

function Section({title, aside, children}) {
  return h("div", {className: "tp-section"},
    title ? h("div", {className: "tp-section__head"}, h("h4", null, title), aside ? h("span", {className: "tp-muted tp-small"}, aside) : null) : null,
    ...React.Children.toArray(children));
}

function PartError({error}) {
  return error ? h("p", {className: "tp-muted tp-small"}, `Not available: ${error.message}`) : null;
}

/** The dashboard's header: what the page is, its name and API name, and its status chips. */
function Hero({eyebrow, title, code, chips = [], avatar = null}) {
  return h("div", {className: "tp-hero"},
    avatar ? h("span", {className: "tp-hero__avatar", "aria-hidden": "true"}, avatar) : null,
    h("div", {className: "tp-hero__body"},
      h("small", {className: "tp-hero__eyebrow"}, eyebrow),
      h("strong", {className: "tp-hero__title"}, title),
      code ? h("code", {className: "tp-hero__code"}, code) : null,
      chips.filter(Boolean).length ? h("div", {className: "tp-chips"}, chips.filter(Boolean).map(chip => h("span", {key: chip.label,
        className: `tp-chip${chip.tone ? ` tp-chip--${chip.tone}` : ""}`,
        title: chip.title || undefined}, chip.label))) : null));
}

/** Key numbers as tiles. A tile without a value is left out; "—" says Salesforce did not answer. */
function Stats({items}) {
  const shown = items.filter(item => item && item.value !== undefined);
  return shown.length ? h("div", {className: "tp-stats"}, shown.map(item => h("div", {key: item.label,
    className: `tp-stat${item.tone ? ` tp-stat--${item.tone}` : ""}`,
    title: item.title || undefined},
  h("strong", null, item.value == null ? "—" : item.value),
  h("span", null, item.label),
  item.hint ? h("small", null, item.hint) : null))) : null;
}

/** Shares of a whole as one stacked bar with its legend (e.g. an object's field types). */
function Mix({parts}) {
  const total = parts.reduce((sum, item) => sum + item.count, 0);
  if (!total) return null;
  return h("div", {className: "tp-mix"},
    h("div", {className: "tp-mix__bar", role: "img", "aria-label": parts.map(item => `${item.group} ${item.count}`).join(", ")},
      parts.map((item, index) => h("span", {key: item.group,
        className: `tp-mix__part tp-mix__part--${index}`,
        style: {width: `${(item.count / total) * 100}%`},
        title: `${item.group}: ${item.count}`}))),
    h("ul", {className: "tp-mix__legend"}, parts.map((item, index) => h("li", {key: item.group},
      h("span", {className: `tp-mix__dot tp-mix__part--${index}`, "aria-hidden": "true"}), item.group, h("strong", null, item.count)))));
}

/** Counts compared on one scale (e.g. records you own per object). */
function Bars({rows}) {
  const max = Math.max(1, ...rows.map(row => row.value || 0));
  return h("ul", {className: "tp-bars"}, rows.map(row => h("li", {key: row.label},
    h("span", {className: "tp-bars__label"}, row.label),
    h("span", {className: "tp-bars__track"}, row.value ? h("span", {className: "tp-bars__fill", style: {width: `${(row.value / max) * 100}%`}}) : null),
    h("strong", null, row.value == null ? "—" : row.value.toLocaleString()))));
}

export default class ThisPagePanel extends React.PureComponent {
  constructor(props) {
    super(props);
    this.state = {view: "page",
      context: null,
      summary: null,
      loading: false,
      error: null,
      you: null,
      youLoading: false,
      youError: null};
    this.controller = null;
    this.mounted = false;
  }

  componentDidMount() {
    this.mounted = true;
    this.load();
  }

  componentDidUpdate(prevProps) {
    if (prevProps.contextUrl !== this.props.contextUrl) this.load();
  }

  componentWillUnmount() {
    this.mounted = false;
    this.controller?.abort();
  }

  set(update) {
    if (this.mounted) this.setState(update);
  }

  link(page, params) {
    const query = new URLSearchParams({host: this.props.sfHost, ...params});
    return `${page}.html?${query}`;
  }

  salesforce(path) {
    return `https://${this.props.sfHost}${path}`;
  }

  async load(forceRefresh = false) {
    const {sfHost, sfConn, apiVersion, contextUrl} = this.props;
    this.controller?.abort();
    this.controller = new AbortController();
    const signal = this.controller.signal;
    try {
      const {engines, page} = await servicesFor(sfHost, sfConn, apiVersion);
      const context = engines.detectPageContext(contextUrl || "");
      const home = context.kind === engines.PAGE_KINDS.HOME;
      // A new page shows its own dashboard; a refresh keeps the current view.
      this.set({context,
        view: home ? "you" : (forceRefresh ? this.state.view : "page"),
        loading: !home,
        error: null,
        summary: forceRefresh ? this.state.summary : null});
      if (home) {
        this.loadYou(forceRefresh);
        return;
      }
      const summary = await page.summarize(context, {signal, forceRefresh});
      if (!signal.aborted) this.set({summary, loading: false});
    } catch (error) {
      if (!signal.aborted && error?.category !== "cancelled") this.set({loading: false, error});
    }
  }

  async loadYou(forceRefresh = false) {
    const {sfHost, sfConn, apiVersion} = this.props;
    if (this.state.youLoading || (this.state.you && !forceRefresh)) return;
    this.set({youLoading: true, youError: null});
    try {
      const {page} = await servicesFor(sfHost, sfConn, apiVersion);
      const you = await page.myDashboard({forceRefresh});
      this.set({you, youLoading: false});
    } catch (error) {
      this.set({youLoading: false, youError: error});
    }
  }

  showView(view) {
    this.set({view});
    if (view === "you") this.loadYou();
  }

  /**
   * The actions for this page: links open their page; an action opens a popup view
   * (record tools, quick edit, Org Explorer 360...) through Command.
   */
  renderActions(actions) {
    const {linkTarget, onAction} = this.props;
    const shown = actions.filter(item => item && (item.href || (item.action && onAction)));
    if (!shown.length) return null;
    return h("div", {className: "tp-actions", role: "group", "aria-label": "Actions for this page"}, shown.map(item => (item.action
      ? h("button", {key: item.label, type: "button", className: "tp-action", title: item.title, onClick: () => onAction(item.action)}, item.label)
      : h("a", {key: item.label, className: "tp-action", title: item.title, href: item.href, target: linkTarget, rel: "noopener"}, item.label))));
  }

  // --- dashboards ------------------------------------------------------------------

  renderRecord(summary) {
    const access = summary.yourAccess;
    const verdict = access?.verdict;
    const why = (access?.mechanisms || []).filter(item => !item.informational).slice(0, 3);
    return h("div", null,
      h(Hero, {eyebrow: summary.objectLabel,
        title: summary.name || summary.recordId,
        code: summary.recordId,
        chips: [summary.recordType ? {label: summary.recordType} : null, summary.youOwnIt ? {label: "You own it", tone: "ok"} : null]}),
      h(Stats, {items: [
        {label: "Owner", value: summary.owner ? `${summary.owner}${summary.youOwnIt ? " (you)" : ""}` : null},
        {label: "Created", value: ago(summary.created), hint: summary.createdBy, title: dateTime(summary.created)},
        {label: "Modified", value: ago(summary.lastModified), hint: summary.lastModifiedBy, title: dateTime(summary.lastModified)}]}),
      h(PartError, {error: summary.recordError}),
      h(Section, {title: "Your access to this record"},
        verdict ? h("div", {className: "tp-badges"},
          h(Badge, {ok: verdict.read, label: "Read", unknown: verdict.read == null}),
          h(Badge, {ok: verdict.edit, label: "Edit", unknown: verdict.edit == null}),
          h(Badge, {ok: verdict.delete, label: "Delete", unknown: verdict.delete == null}),
          h(Badge, {ok: verdict.transfer, label: "Transfer", unknown: verdict.transfer == null})) : null,
        why.length ? h("p", {className: "tp-small"}, "Why: ", why.map(item => item.mechanism).join(" · ")) : null,
        h(PartError, {error: summary.yourAccessError})),
      this.renderAutomation(summary.automation, summary.automationError, summary.objectLabel),
      this.renderActions([
        {label: "Show all data", title: "Every field and value of this record", action: {type: "object-action", name: "clickAllDataBtn"}},
        {label: "Quick edit", title: "Key fields; a change is confirmed first", action: {type: "preview", recordId: summary.recordId, objectApiName: summary.objectApiName}},
        {label: "Record tools", action: {type: "tool", kind: "sobject", recordId: summary.recordId, objectApiName: summary.objectApiName}},
        summary.me ? {label: "Explain my access",
          href: this.link("permission-analysis", {user: summary.me.id, tab: "records", record: summary.recordId})} : null,
        {label: `Who can edit ${summary.objectLabel}`, href: this.link("permission-analysis", {mode: "object", subject: summary.objectApiName})},
        {label: "Explore object", action: {type: "explore", component: {type: "CustomObject", q: summary.objectApiName}}}]));
  }

  renderAutomation(automation, error, label) {
    if (error) return h(Section, {title: "Automation"}, h(PartError, {error}));
    if (!automation) return null;
    const flows = automation.flows || [];
    const triggers = automation.triggers || [];
    const activeFlows = flows.filter(flow => flow.active).length;
    const activeTriggers = triggers.filter(trigger => trigger.active).length;
    return h(Section, {title: `Runs when ${label} changes`},
      h(Stats, {items: [
        {label: "Record-triggered flows", value: automation.flows ? activeFlows : null, hint: automation.flows ? `${flows.length} in total` : null},
        {label: "Apex triggers", value: automation.triggers ? activeTriggers : null, hint: automation.triggers ? `${triggers.length} in total` : null}]}),
      flows.length ? h("ul", {className: "tp-list"}, flows.slice(0, 5).map(flow => h("li", {key: flow.id},
        h("a", {target: this.props.linkTarget, href: this.link("flow-intelligence", {flowId: flow.versionId || "", flowDefId: flow.id})},
          flow.label), h("span", {className: "tp-muted"}, ` ${flow.trigger || ""}${flow.active ? "" : " (inactive)"}`)))) : null,
      triggers.length ? h("ul", {className: "tp-list"}, triggers.slice(0, 5).map(trigger => h("li", {key: trigger.id},
        trigger.name, h("span", {className: "tp-muted"}, trigger.active ? " (Apex trigger)" : " (inactive trigger)")))) : null,
      h(PartError, {error: automation.flowsError}), h(PartError, {error: automation.triggersError}));
  }

  renderObject(summary) {
    const access = summary.yourAccess;
    const api = summary.objectApiName;
    return h("div", null,
      h(Hero, {eyebrow: summary.custom ? "Custom object" : "Standard object",
        title: summary.label,
        code: api,
        chips: [summary.keyPrefix ? {label: `Prefix ${summary.keyPrefix}`, title: "The first three characters of this object's record Ids"} : null]}),
      h(Stats, {items: [
        {label: "Records", value: summary.recordCount != null ? `≈ ${summary.recordCount.toLocaleString()}` : null, title: "Salesforce's record count"},
        {label: "Fields", value: summary.fieldCount, hint: `${summary.customFieldCount} custom`},
        {label: "Required fields", value: summary.requiredFieldCount},
        {label: "Lookups", value: summary.lookupCount, hint: `${summary.childRelationshipCount ?? 0} child relationships`},
        {label: "Formula fields", value: summary.formulaFieldCount},
        {label: "Record types", value: summary.recordTypeCount}]}),
      summary.fieldMix?.length ? h(Section, {title: "Field types", aside: count(summary.fieldCount, "field")}, h(Mix, {parts: summary.fieldMix})) : null,
      h(Section, {title: "Your access"}, h("div", {className: "tp-badges"},
        h(Badge, {ok: access.read, label: "Read"}), h(Badge, {ok: access.create, label: "Create"}),
        h(Badge, {ok: access.edit, label: "Edit"}), h(Badge, {ok: access.delete, label: "Delete"}))),
      this.renderAutomation(summary.automation, summary.automationError, summary.label),
      this.renderActions([
        {label: "Inspect object", href: this.link("inspect", {objectType: api})},
        {label: "Explore in Org Explorer", title: "Dependencies, impact, automation and grants", action: {type: "explore", component: {type: "CustomObject", q: api}}},
        {label: "Metadata 360", href: this.link("metadata-360", {type: "CustomObject", q: api})},
        {label: "Who can access it", href: this.link("permission-analysis", {mode: "object", subject: api})},
        {label: "Object tools", action: {type: "tool", kind: "sobject", objectApiName: api}},
        {label: "Fields in Setup", href: this.salesforce(`/lightning/setup/ObjectManager/${encodeURIComponent(api)}/FieldsAndRelationships/view`)}]));
  }

  renderField(summary) {
    const qualified = `${summary.objectApiName}.${summary.fieldApiName}`;
    const size = summary.precision ? `${summary.precision}${summary.scale ? `, ${summary.scale}` : ""}` : (summary.length ? String(summary.length) : null);
    return h("div", null,
      h(Hero, {eyebrow: summary.objectLabel,
        title: summary.label,
        code: qualified,
        chips: [summary.type ? {label: size ? `${summary.type} (${size})` : summary.type} : null,
          summary.custom == null ? null : {label: summary.custom ? "Custom" : "Standard"},
          summary.required ? {label: "Required", tone: "warn"} : null,
          summary.formula ? {label: "Formula"} : null,
          summary.unique ? {label: "Unique"} : null,
          summary.externalId ? {label: "External ID"} : null,
          summary.encrypted ? {label: "Encrypted"} : null]}),
      h(Stats, {items: [
        summary.referenceTo ? {label: "Looks up", value: summary.referenceTo.join(", ")} : null,
        summary.picklistValues != null && summary.picklistValues > 0 ? {label: "Picklist values", value: summary.picklistValues} : null,
        summary.defaultValue ? {label: "Default", value: summary.defaultValue} : null]}),
      h(Section, {title: "Your access"},
        summary.visible ? h("div", {className: "tp-badges"}, h(Badge, {ok: summary.yourAccess.read, label: "Read"}),
          h(Badge, {ok: summary.yourAccess.edit, label: "Edit"}))
        : h("p", {className: "tp-warning"}, "This field is hidden from you by field-level security."),
        summary.permissionControlled === false ? h("p", {className: "tp-muted tp-small"},
          "Not controlled by field-level security: it follows object access.") : null),
      summary.helpText ? h(Section, {title: "Help text"}, h("p", {className: "tp-small"}, summary.helpText)) : null,
      summary.formulaText ? h(Section, {title: "Formula"},
        h("pre", {className: "tp-code"}, `${summary.formulaText}${summary.formulaTruncated ? " …" : ""}`)) : null,
      this.renderActions([
        {label: "Where it's used", href: this.link("metadata-360", {type: "CustomField", q: qualified, tab: "Usage"})},
        {label: "Explore in Org Explorer", action: {type: "explore", component: {type: "CustomField", q: qualified}, tab: "Used By"}},
        {label: "Who can read or edit it", href: this.link("permission-analysis", {mode: "field", subject: qualified})},
        {label: "Inspect object", href: this.link("inspect", {objectType: summary.objectApiName})}]));
  }

  renderFlow(summary) {
    // "unknown" findings describe what the analysis cannot see (e.g. run frequency), not issues in this flow.
    const findings = summary.findings.filter(finding => finding.severity !== "unknown");
    const severity = summary.severityCounts || {};
    return h("div", null,
      h(Hero, {eyebrow: summary.type || "Flow",
        title: summary.label,
        code: summary.apiName,
        chips: [summary.status ? {label: `${summary.status}${summary.version ? ` · v${summary.version}` : ""}`, tone: summary.status === "Active" ? "ok" : null} : null,
          summary.restricted ? {label: "Restricted access", title: "Only enabled profiles and permission sets can run it"} : null]}),
      h(Stats, {items: [
        {label: "High findings", value: severity.high ?? 0, tone: severity.high ? "high" : null},
        {label: "Medium findings", value: severity.medium ?? 0, tone: severity.medium ? "warn" : null},
        {label: "Low findings", value: severity.low ?? 0}]}),
      h("div", {className: "tp-facts"},
        h(Fact, {label: "Runs on", value: summary.triggerObject ? `${summary.triggerObject} (${summary.triggerType || "trigger"})` : null}),
        h(Fact, {label: "Run mode", value: summary.runInMode === "DefaultMode" ? "Default (user context for screen flows)" : summary.runInMode}),
        h(Fact, {label: "Restricts access",
          value: summary.restricted == null ? "Not stated" : (summary.restricted ? "Yes: enabled profiles/permission sets only" : "No")}),
        h(Fact, {label: "Granted explicitly by",
          value: summary.explicitAccessSources == null ? null : count(summary.explicitAccessSources, "profile/permission set")})),
      h(Section, {title: `Findings (${findings.length})`},
        findings.length ? h("ul", {className: "tp-list"}, findings.slice(0, 6).map((finding, index) => h("li", {key: index},
          h("span", {className: `tp-severity tp-severity--${finding.severity}`}, finding.severity), " ", finding.title)))
        : h("p", {className: "tp-muted tp-small"}, "No findings in the structural analysis."),
        h(PartError, {error: summary.analysisError})),
      this.renderActions([
        {label: "Open in Flow Intelligence", href: this.link("flow-intelligence", {flowId: summary.flowVersionId, flowDefId: summary.flowDefinitionId || ""})},
        summary.flowDefinitionId ? {label: "Flow Scanner", href: this.link("flow-scanner", {flowDefId: summary.flowDefinitionId, flowId: summary.flowVersionId})} : null,
        summary.flowDefinitionId ? {label: "Explore in Org Explorer", action: {type: "explore", component: {type: "Flow", q: summary.flowDefinitionId}}} : null]));
  }

  renderUser(summary, {mine = false} = {}) {
    const identity = summary.identity;
    const owned = summary.owned || null;
    const ownedTotal = owned ? owned.reduce((sum, item) => sum + (item.owned || 0), 0) : 0;
    const userId = summary.userId || identity.id;
    return h("div", null,
      h(Hero, {eyebrow: mine ? "You" : "User",
        title: identity.name,
        code: identity.username,
        avatar: initials(identity.name),
        chips: [{label: identity.active === false ? "Inactive" : "Active", tone: identity.active === false ? "high" : "ok"},
          identity.frozen ? {label: "Frozen", tone: "high"} : null,
          identity.profileName ? {label: identity.profileName} : null,
          identity.roleName ? {label: identity.roleName} : null]}),
      h(Stats, {items: [
        {label: "Permission sets", value: summary.permissionSets},
        {label: "Permission set groups", value: summary.permissionSetGroups},
        {label: "High-impact permissions", value: summary.highImpact.length, tone: summary.highImpact.length ? "warn" : null},
        {label: "Permission set licenses", value: summary.licenses},
        {label: "Groups & queues", value: summary.groups},
        {label: "Last login", value: ago(identity.lastLoginDate) || "Never", title: dateTime(identity.lastLoginDate) || undefined}]}),
      h(Section, {title: "Access profile", aside: identity.license ? `${identity.license} license` : null},
        h("div", {className: "tp-areas"}, summary.areas.map(area => h("span", {key: area.area,
          className: `tp-area tp-area--${area.level.toLowerCase()}`}, area.area.replace(" access", ""), h("strong", null, area.level))))),
      h(Section, {title: `High-impact permissions (${summary.highImpact.length})`},
        summary.highImpact.length ? h("ul", {className: "tp-list"}, summary.highImpact.slice(0, 6).map(item => h("li", {key: item.label},
          h("strong", null, item.label), h("span", {className: "tp-muted"}, ` · ${item.sources.join("; ")}`))))
        : h("p", {className: "tp-muted tp-small"}, "None granted.")),
      owned ? h(Section, {title: "Records you own", aside: ownedTotal ? ownedTotal.toLocaleString() : null},
        h(Bars, {rows: owned.map(item => ({label: item.object, value: item.owned}))})) : null,
      mine ? this.renderLogins(summary) : null,
      this.renderActions([
        {label: mine ? "My User Access 360" : "User Access 360", href: this.link("permission-analysis", {user: userId})},
        {label: mine ? "My user tools" : "User tools", action: {type: "tool", kind: "users", ...(mine ? {} : {userId})}},
        mine ? {label: "Security in Monitor", action: {type: "monitor", focus: "security"}} : null,
        mine ? {label: "Find unused metadata", href: this.link("likely-unused", {})} : null]));
  }

  renderLogins(summary) {
    if (summary.loginsError) return h(Section, {title: "Recent sign-ins"}, h(PartError, {error: summary.loginsError}));
    if (!summary.logins) return null;
    return h(Section, {title: "Recent sign-ins", aside: "LoginHistory"},
      summary.logins.length ? h("ul", {className: "tp-logins"}, summary.logins.map((login, index) => h("li", {key: `${login.time}:${index}`},
        h("span", {className: `tp-dot tp-dot--${login.status === "Success" ? "ok" : "high"}`, "aria-hidden": "true"}),
        h("span", {title: dateTime(login.time) || undefined}, ago(login.time)),
        h("span", {className: "tp-muted"}, [login.type, login.browser || login.application].filter(Boolean).join(" · ")),
        login.status === "Success" ? null : h("strong", {className: "tp-logins__failed"}, login.status || "Failed"))))
      : h("p", {className: "tp-muted tp-small"}, "No sign-ins recorded."));
  }

  renderPermissionSet(summary) {
    return h("div", null,
      h(Hero, {eyebrow: summary.kind === "profile" ? "Profile" : "Permission set",
        title: summary.label,
        code: summary.apiName}),
      h(Stats, {items: [
        {label: "Users", value: summary.users, hint: `${summary.activeUsers} active`},
        {label: "Through a group", value: summary.viaGroups},
        {label: "System permissions", value: summary.systemPermissions},
        {label: "Objects", value: summary.objects},
        {label: "High-impact", value: summary.highImpact.length, tone: summary.highImpact.length ? "warn" : null}]}),
      h(Section, {title: `High-impact permissions (${summary.highImpact.length})`},
        summary.highImpact.length ? h("ul", {className: "tp-list"}, summary.highImpact.map(item => h("li", {key: item}, item)))
        : h("p", {className: "tp-muted tp-small"}, "None granted.")),
      h("p", {className: "tp-muted tp-small"}, `Changing it affects these ${count(summary.users, "user")}.`));
  }

  renderSummary(summary) {
    switch (summary.kind) {
      case "record": return this.renderRecord(summary);
      case "object": return this.renderObject(summary);
      case "field": return this.renderField(summary);
      case "flow": return this.renderFlow(summary);
      case "user": return this.renderUser(summary);
      case "permissionSet":
      case "profile": return this.renderPermissionSet(summary);
      default: return null;
    }
  }

  render() {
    const {view, context, summary, loading, error, you, youLoading, youError} = this.state;
    const onPage = context && context.kind !== "home";
    const shown = view === "you" ? you : summary;
    return h("div", {className: "tp", "aria-live": "polite"},
      h("div", {className: "tp-switch", role: "group", "aria-label": "Dashboard view"},
        h("button", {type: "button",
          className: view === "page" ? "is-active" : "",
          disabled: !onPage,
          title: onPage ? "" : "Open a record, object, flow, user or permission set to see it here",
          onClick: () => this.showView("page")},
        onPage ? KIND_TITLES[context.kind] : "This page"),
        h("button", {type: "button", className: view === "you" ? "is-active" : "", onClick: () => this.showView("you")}, "You"),
        h("button", {type: "button",
          className: "tp-refresh",
          title: "Refresh",
          "aria-label": "Refresh",
          onClick: () => (view === "you" ? this.loadYou(true) : this.load(true))}, "↻")),
      view === "page" ? h("div", {className: "tp-card"},
        loading ? h("p", {className: "tp-muted", role: "status"}, "Reading this page from Salesforce...") : null,
        error ? h("p", {className: "tp-warning", role: "alert"}, error.message || "Salesforce did not return this page's details.") : null,
        !loading && !error && summary ? this.renderSummary(summary) : null,
        !onPage ? h("p", {className: "tp-muted"}, "Open a record, object, field, flow, user or permission set to see it here.") : null)
      : h("div", {className: "tp-card"},
        youLoading ? h("p", {className: "tp-muted", role: "status"}, "Loading your dashboard...") : null,
        youError ? h("p", {className: "tp-warning", role: "alert"}, youError.message) : null,
        you && !youLoading ? this.renderUser(you, {mine: true}) : null),
      h("p", {className: "tp-foot"}, `From Salesforce records, not AI${shown?.retrievedAt ? ` · updated ${ago(shown.retrievedAt)}` : ""}.`));
  }
}
