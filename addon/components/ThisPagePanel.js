/* global React */
/* eslint-disable react/prop-types -- React 15 here ships without the PropTypes package (same as other components). */
/**
 * "This Page" popup tab: intelligence about the Salesforce page that is open,
 * plus "You", the signed-in user's own access dashboard.
 *
 * The engines are loaded on first use (dynamic import), so opening the popup
 * costs nothing extra until this tab is shown. Every card is built from
 * Salesforce evidence by PageContextService; nothing here guesses.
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

function Badge({ok, label, unknown = false}) {
  const tone = unknown ? "unknown" : (ok ? "yes" : "no");
  return h("span", {className: `tp-badge tp-badge--${tone}`, title: unknown ? `${label}: unknown` : `${label}: ${ok ? "yes" : "no"}`},
    unknown ? "?" : (ok ? "✓" : "✗"), " ", label);
}

function Fact({label, value}) {
  if (value == null || value === "") return null;
  return h("div", {className: "tp-fact"}, h("span", null, label), h("strong", null, String(value)));
}

function Section({title, children}) {
  return h("div", {className: "tp-section"}, title ? h("h4", null, title) : null, ...React.Children.toArray(children));
}

function PartError({error}) {
  return error ? h("p", {className: "tp-muted tp-small"}, `Not available: ${error.message}`) : null;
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

  async load(forceRefresh = false) {
    const {sfHost, sfConn, apiVersion, contextUrl} = this.props;
    this.controller?.abort();
    this.controller = new AbortController();
    const signal = this.controller.signal;
    try {
      const {engines, page} = await servicesFor(sfHost, sfConn, apiVersion);
      const context = engines.detectPageContext(contextUrl || "");
      const home = context.kind === engines.PAGE_KINDS.HOME;
      // A new page shows its own card; a refresh keeps the current view.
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

  // --- cards -------------------------------------------------------------------

  renderRecord(summary) {
    const {linkTarget} = this.props;
    const access = summary.yourAccess;
    const verdict = access?.verdict;
    const why = (access?.mechanisms || []).filter(item => !item.informational).slice(0, 3);
    return h("div", null,
      h("div", {className: "tp-title"}, h("small", null, summary.objectLabel), h("strong", null, summary.name || summary.recordId)),
      h("div", {className: "tp-facts"},
        h(Fact, {label: "Owner", value: summary.owner ? `${summary.owner}${summary.youOwnIt ? " (you)" : ""}` : null}),
        h(Fact, {label: "Record type", value: summary.recordType}),
        h(Fact, {label: "Last modified",
          value: summary.lastModified ? `${dateTime(summary.lastModified)}${summary.lastModifiedBy
            ? ` by ${summary.lastModifiedBy}` : ""}` : null})),
      h(Section, {title: "Your access to this record"},
        verdict ? h("div", {className: "tp-badges"},
          h(Badge, {ok: verdict.read, label: "Read", unknown: verdict.read == null}),
          h(Badge, {ok: verdict.edit, label: "Edit", unknown: verdict.edit == null}),
          h(Badge, {ok: verdict.delete, label: "Delete", unknown: verdict.delete == null}),
          h(Badge, {ok: verdict.transfer, label: "Transfer", unknown: verdict.transfer == null})) : null,
        why.length ? h("p", {className: "tp-small"}, "Why: ", why.map(item => item.mechanism).join(" · ")) : null,
        h(PartError, {error: summary.yourAccessError}),
        summary.me ? h("a", {className: "tp-link",
          target: linkTarget,
          href: this.link("permission-analysis", {user: summary.me.id, tab: "records", record: summary.recordId})},
        "Explain fully →") : null),
      this.renderAutomation(summary.automation, summary.automationError, summary.objectLabel),
      h(Section, null,
        h("a", {className: "tp-link", target: linkTarget, href: this.link("permission-analysis", {mode: "object", subject: summary.objectApiName})},
          `Who can edit ${summary.objectLabel} records? →`)));
  }

  renderAutomation(automation, error, label) {
    if (error) return h(Section, {title: "Automation"}, h(PartError, {error}));
    if (!automation) return null;
    const flows = automation.flows || [];
    const triggers = automation.triggers || [];
    return h(Section, {title: `Runs when ${label} changes`},
      h("p", {className: "tp-small"}, `${automation.flows ? flows.length : "?"} record-triggered flow${flows.length === 1 ? "" : "s"} · `
        + `${automation.triggers ? triggers.length : "?"} Apex trigger${triggers.length === 1 ? "" : "s"}`),
      flows.length ? h("ul", {className: "tp-list"}, flows.slice(0, 4).map(flow => h("li", {key: flow.id},
        h("a", {target: this.props.linkTarget, href: this.link("flow-intelligence", {flowId: flow.versionId || "", flowDefId: flow.id})},
          flow.label), h("span", {className: "tp-muted"}, ` ${flow.trigger || ""}${flow.active ? "" : " (inactive)"}`)))) : null,
      triggers.length ? h("ul", {className: "tp-list"}, triggers.slice(0, 4).map(trigger => h("li", {key: trigger.id},
        trigger.name, h("span", {className: "tp-muted"}, trigger.active ? " (Apex trigger)" : " (inactive trigger)")))) : null,
      h(PartError, {error: automation.flowsError}), h(PartError, {error: automation.triggersError}));
  }

  renderObject(summary) {
    const {linkTarget} = this.props;
    const access = summary.yourAccess;
    return h("div", null,
      h("div", {className: "tp-title"}, h("small", null, summary.custom ? "Custom object" : "Standard object"),
        h("strong", null, summary.label), h("code", null, summary.objectApiName)),
      h("div", {className: "tp-facts"},
        h(Fact, {label: "Records", value: summary.recordCount != null ? `≈ ${summary.recordCount.toLocaleString()}` : null}),
        h(Fact, {label: "Fields", value: `${summary.fieldCount} (${summary.customFieldCount} custom)`})),
      h(Section, {title: "Your access"}, h("div", {className: "tp-badges"},
        h(Badge, {ok: access.read, label: "Read"}), h(Badge, {ok: access.create, label: "Create"}),
        h(Badge, {ok: access.edit, label: "Edit"}), h(Badge, {ok: access.delete, label: "Delete"}))),
      this.renderAutomation(summary.automation, summary.automationError, summary.label),
      h(Section, null,
        h("a", {className: "tp-link", target: linkTarget, href: this.link("permission-analysis", {mode: "object", subject: summary.objectApiName})},
          "Who can access this object? →"),
        h("a", {className: "tp-link", target: linkTarget, href: this.link("likely-unused", {})}, "Open Likely Unused Metadata →")));
  }

  renderField(summary) {
    const {linkTarget} = this.props;
    const qualified = `${summary.objectApiName}.${summary.fieldApiName}`;
    return h("div", null,
      h("div", {className: "tp-title"}, h("small", null, summary.objectLabel), h("strong", null, summary.label), h("code", null, qualified)),
      h("div", {className: "tp-facts"},
        h(Fact, {label: "Type", value: summary.type}),
        h(Fact, {label: "Required", value: summary.required == null ? null : (summary.required ? "Yes" : "No")}),
        h(Fact, {label: "Formula", value: summary.formula ? "Yes" : null})),
      h(Section, {title: "Your access"},
        summary.visible ? h("div", {className: "tp-badges"}, h(Badge, {ok: summary.yourAccess.read, label: "Read"}),
          h(Badge, {ok: summary.yourAccess.edit, label: "Edit"}))
        : h("p", {className: "tp-warning"}, "This field is hidden from you by field-level security."),
        summary.permissionControlled === false ? h("p", {className: "tp-muted tp-small"},
          "Not controlled by field-level security: it follows object access.") : null),
      h(Section, null,
        h("a", {className: "tp-link", target: linkTarget, href: this.link("permission-analysis", {mode: "field", subject: qualified})},
          "Who can read or edit this field? →")));
  }

  renderFlow(summary) {
    const {linkTarget} = this.props;
    // "unknown" findings describe what the analysis cannot see (e.g. run frequency), not issues in this flow.
    const findings = summary.findings.filter(finding => finding.severity !== "unknown");
    return h("div", null,
      h("div", {className: "tp-title"}, h("small", null, summary.type || "Flow"), h("strong", null, summary.label), h("code", null, summary.apiName)),
      h("div", {className: "tp-facts"},
        h(Fact, {label: "Status", value: summary.status ? `${summary.status}${summary.version ? ` · v${summary.version}` : ""}` : null}),
        h(Fact, {label: "Runs on", value: summary.triggerObject ? `${summary.triggerObject} (${summary.triggerType || "trigger"})` : null}),
        h(Fact, {label: "Run mode", value: summary.runInMode === "DefaultMode" ? "Default (user context for screen flows)" : summary.runInMode}),
        h(Fact, {label: "Restricts access",
          value: summary.restricted == null ? "Not stated" : (summary.restricted
            ? "Yes: enabled profiles/permission sets only" : "No")}),
        h(Fact, {label: "Granted explicitly by",
          value: summary.explicitAccessSources == null ? null
          : `${summary.explicitAccessSources} profile/permission set${summary.explicitAccessSources === 1 ? "" : "s"}`})),
      h(Section, {title: `Findings (${findings.length})`},
        findings.length ? h("ul", {className: "tp-list"}, findings.slice(0, 5).map((finding, index) => h("li", {key: index},
          h("span", {className: `tp-severity tp-severity--${finding.severity}`}, finding.severity), " ", finding.title)))
        : h("p", {className: "tp-muted tp-small"}, "No findings in the structural analysis."),
        h(PartError, {error: summary.analysisError})),
      h(Section, null,
        h("a", {className: "tp-link",
          target: linkTarget,
          href: this.link("flow-intelligence", {flowId: summary.flowVersionId, flowDefId: summary.flowDefinitionId || ""})},
        "Open in Flow Intelligence →")));
  }

  renderUser(summary, {mine = false} = {}) {
    const {linkTarget} = this.props;
    const identity = summary.identity;
    return h("div", null,
      h("div", {className: "tp-title"}, h("small", null, mine ? "You" : "User"), h("strong", null, identity.name),
        h("span", {className: `tp-badge tp-badge--${identity.active === false ? "no" : "yes"}`}, identity.active === false ? "Inactive" : "Active")),
      h("div", {className: "tp-facts"},
        h(Fact, {label: "Profile", value: identity.profileName}), h(Fact, {label: "Role", value: identity.roleName}),
        h(Fact, {label: "License", value: identity.license}),
        h(Fact, {label: "Last login", value: dateTime(identity.lastLoginDate) || "Never, or not visible"}),
        h(Fact, {label: "Permission sets", value: summary.permissionSets}),
        h(Fact, {label: "Permission set groups", value: summary.permissionSetGroups})),
      h(Section, {title: "Access profile"}, h("div", {className: "tp-areas"}, summary.areas.map(area => h("span", {key: area.area,
        className: `tp-area tp-area--${area.level.toLowerCase()}`}, area.area.replace(" access", ""), h("strong", null, area.level))))),
      h(Section, {title: `High-impact permissions (${summary.highImpact.length})`},
        summary.highImpact.length ? h("ul", {className: "tp-list"}, summary.highImpact.slice(0, 5).map(item => h("li", {key: item.label},
          h("strong", null, item.label), h("span", {className: "tp-muted"}, ` · ${item.sources.join("; ")}`))))
        : h("p", {className: "tp-muted tp-small"}, "None granted.")),
      summary.owned ? h(Section, {title: "Records you own"}, h("div", {className: "tp-facts"}, summary.owned.map(item => h(Fact, {key: item.object,
        label: item.object,
        value: item.owned != null ? item.owned.toLocaleString() : "—"})))) : null,
      h(Section, null, h("a", {className: "tp-link", target: linkTarget, href: this.link("permission-analysis", {user: summary.userId || identity.id})},
        mine ? "Open my User Access 360 →" : "Open User Access 360 →")));
  }

  renderPermissionSet(summary) {
    return h("div", null,
      h("div", {className: "tp-title"}, h("small", null, summary.kind === "profile" ? "Profile" : "Permission set"),
        h("strong", null, summary.label), summary.apiName ? h("code", null, summary.apiName) : null),
      h("div", {className: "tp-facts"},
        h(Fact, {label: "Users", value: `${summary.users} (${summary.activeUsers} active)`}),
        h(Fact, {label: "Through a group", value: summary.viaGroups || null}),
        h(Fact, {label: "System permissions", value: summary.systemPermissions}),
        h(Fact, {label: "Objects", value: summary.objects})),
      h(Section, {title: `High-impact permissions (${summary.highImpact.length})`},
        summary.highImpact.length ? h("ul", {className: "tp-list"}, summary.highImpact.map(item => h("li", {key: item}, item)))
        : h("p", {className: "tp-muted tp-small"}, "None granted.")),
      h("p", {className: "tp-muted tp-small"}, `Changing it affects these ${summary.users} users.`));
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
    return h("div", {className: "tp", "aria-live": "polite"},
      h("div", {className: "tp-switch", role: "group", "aria-label": "This Page view"},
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
        youLoading ? h("p", {className: "tp-muted", role: "status"}, "Loading your access...") : null,
        youError ? h("p", {className: "tp-warning", role: "alert"}, youError.message) : null,
        you && !youLoading ? this.renderUser(you, {mine: true}) : null),
      h("p", {className: "tp-foot"}, "From Salesforce records, not AI."));
  }
}
