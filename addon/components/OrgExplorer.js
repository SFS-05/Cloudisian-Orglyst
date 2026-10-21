/* global React */
/* eslint-disable react/prop-types -- React 15 here ships without the PropTypes package (same as other components). */
/**
 * Org Explorer 360: understand any Salesforce component from one place.
 *
 * Search, then one component: what it is, the numbers behind it (each with its
 * source, or Unavailable and why), and tabs that load only when opened. The
 * evidence comes from the existing features (Metadata 360, Permission
 * Analysis, User Access 360, Flow Intelligence, Likely Unused, Monitor), and
 * each tab links into the feature that goes deeper.
 */
import {explorerFor, loadEngines} from "./popup-services.js";
import {Icon, AgentOrb} from "./PopupIcons.js";
import {AGENT_ENABLED} from "../shared/features.js";

const h = React.createElement;
const SEARCH_DELAY_MS = 450;
const EXAMPLES = Object.freeze(["Account", "AnnualRevenue", "Opportunity", "Admin"]);

function timeAgo(value) {
  const at = Date.parse(value);
  if (Number.isNaN(at)) return "";
  const minutes = Math.round((Date.now() - at) / 60_000);
  if (minutes < 60) return `${Math.max(minutes, 1)}m ago`;
  if (minutes < 1440) return `${Math.round(minutes / 60)}h ago`;
  return new Date(at).toLocaleDateString();
}

export default class OrgExplorer extends React.Component {
  constructor(props) {
    super(props);
    this.state = {query: props.initial?.query || "",
      searchType: props.initial?.searchType || "All",
      searching: false,
      groups: null,
      searchError: null,
      resolving: Boolean(props.initial?.component),
      resolveError: null,
      item: null,
      profile: null,
      profileError: null,
      overview: null,
      overviewError: null,
      tab: null,
      tabs: {}};
    this.explorer = null;
    // Components opened from one another (a field from its object, a flow from Used By): Back walks back through them.
    this.history = [];
    this.timer = null;
    this.searchController = null;
    this.controller = null;
    this.mounted = false;
  }

  componentDidMount() {
    this.mounted = true;
    this.engines().then(() => this.mounted && this.forceUpdate());
    const {initial} = this.props;
    if (initial?.component) this.open(initial.component, initial.tab);
    else if (this.state.query) this.scheduleSearch(0);
    else this.input?.focus();
  }

  componentWillUnmount() {
    this.mounted = false;
    clearTimeout(this.timer);
    this.searchController?.abort();
    this.controller?.abort();
  }

  async service() {
    const {sfHost, sfConn, apiVersion} = this.props;
    this.explorer = this.explorer || await explorerFor(sfHost, sfConn, apiVersion);
    return this.explorer;
  }

  // --- search ------------------------------------------------------------------------

  onQuery = event => {
    // Scheduled once the new text is in state (setState is batched inside event handlers).
    this.setState({query: event.target.value}, () => this.scheduleSearch(SEARCH_DELAY_MS));
  };

  onType = event => {
    this.setState({searchType: event.target.value}, () => this.scheduleSearch(0));
  };

  scheduleSearch(delay) {
    clearTimeout(this.timer);
    this.searchController?.abort();
    if (this.state.query.trim().length < 2) {
      this.setState({groups: null, searching: false, searchError: null});
      return;
    }
    this.timer = setTimeout(() => this.search(), delay);
  }

  async search() {
    const term = this.state.query.trim();
    this.searchController = new AbortController();
    const signal = this.searchController.signal;
    this.setState({searching: true, searchError: null});
    try {
      const response = await (await this.service()).search(term, {type: this.state.searchType, signal});
      if (this.mounted && !signal.aborted) this.setState({groups: response.groups, searching: false});
    } catch (error) {
      if (this.mounted && !signal.aborted) this.setState({searching: false, searchError: error});
    }
  }

  // --- one component -----------------------------------------------------------------

  /** Opens a component from a link ({type, q}); an exact match, as Metadata 360 resolves its links. */
  async open(component, tab = null) {
    this.controller?.abort();
    this.controller = new AbortController();
    const signal = this.controller.signal;
    if (this.state.item) this.history.push(this.state.item);
    this.setState({resolving: true, resolveError: null, item: null});
    try {
      const item = await (await this.service()).resolve(component, {signal});
      if (!this.mounted || signal.aborted) return;
      if (!item) {
        this.setState({resolving: false,
          resolveError: `No ${component.type === "CustomObject" ? "object" : "component"} matching ${component.q} was found.`,
          query: this.state.query || String(component.q || ""),
          searchType: component.type || "All"});
        return;
      }
      this.select(item, tab);
    } catch (error) {
      if (this.mounted && !signal.aborted) this.setState({resolving: false, resolveError: error.message});
    }
  }

  select = async (item, tab = null, {push = true} = {}) => {
    const previous = this.state.item;
    this.controller?.abort();
    this.controller = new AbortController();
    const signal = this.controller.signal;
    const [explorer, lib] = await Promise.all([this.service(), this.engines()]);
    if (!this.mounted || signal.aborted) return;
    const tabs = lib.explorerTabs(item.component.type);
    if (push && previous && previous.component.key !== item.component.key) this.history.push(previous);
    this.setState({item,
      resolving: false,
      resolveError: null,
      profile: null,
      profileError: null,
      overview: null,
      overviewError: null,
      tab: tab && tabs.includes(tab) ? tab : tabs[0],
      tabs: {},
      fieldFilter: ""});
    this.props.onAnalyzed?.(item);
    explorer.overview(item, {signal}).then(overview => {
      if (this.mounted && !signal.aborted) this.setState({overview});
    }, error => {
      if (this.mounted && !signal.aborted) this.setState({overviewError: error});
    });
    try {
      const profile = await explorer.profile(item, {signal});
      if (this.mounted && !signal.aborted) this.setState({profile}, () => this.loadTab(this.state.tab));
    } catch (error) {
      if (this.mounted && !signal.aborted) this.setState({profileError: error}, () => this.loadTab(this.state.tab));
    }
  };

  async engines() {
    this.lib = this.lib || await loadEngines();
    return this.lib;
  }

  showTab = tab => {
    this.setState({tab}, () => this.loadTab(tab));
  };

  /** Loads a tab's own evidence once (Overview, Used By and Dependencies need only the profile). */
  async loadTab(tab) {
    const {item, profile, tabs} = this.state;
    if (!item || tabs[tab]) return;
    const explorer = await this.service();
    const signal = this.controller?.signal;
    const loaders = {
      Fields: () => explorer.fields(item, {signal}),
      Access: () => explorer.access(item, profile, {signal}),
      Automation: () => explorer.automation(item, profile, {signal}),
      Impact: () => (profile?.usage?.supported ? explorer.usage(profile, {signal}) : Promise.resolve(null)),
      Changes: () => explorer.changes(item, {signal})
    };
    if (!loaders[tab] || (tab === "Impact" && !profile)) return;
    this.setState(state => ({tabs: {...state.tabs, [tab]: {loading: true}}}));
    try {
      const value = await loaders[tab]();
      if (this.mounted && !signal?.aborted) this.setState(state => ({tabs: {...state.tabs, [tab]: {value}}}));
    } catch (error) {
      if (this.mounted && !signal?.aborted) this.setState(state => ({tabs: {...state.tabs, [tab]: {error}}}));
    }
  }

  back = () => {
    if (this.history.length) {
      this.select(this.history.pop(), null, {push: false});
      return;
    }
    if ((this.state.item || this.state.resolveError) && !this.props.initial?.component) {
      this.controller?.abort();
      this.setState({item: null, resolveError: null});
      return;
    }
    this.props.onBack();
  };

  backLabel() {
    if (this.history.length) return this.history[this.history.length - 1].component.label || "Back";
    return (this.state.item || this.state.resolveError) && !this.props.initial?.component ? "Search" : (this.props.backLabel || "Command");
  }

  explain = () => {
    const metrics = this.metrics();
    this.props.onAction({type: "agent", question: this.lib.explainQuestion(this.state.item, metrics)});
  };

  metrics() {
    const {overview, profile} = this.state;
    const fromProfile = profile && this.lib ? this.lib.dependencyMetrics(profile, {kinds: this.state.item?.component.type === "CustomField"}) : [];
    // A field leads with where it is used; an object with what it is made of.
    return this.state.item?.component.type === "CustomField" ? [...fromProfile, ...(overview?.metrics || [])] : [...(overview?.metrics || []), ...fromProfile];
  }

  // --- render ------------------------------------------------------------------------

  render() {
    const {item, resolving} = this.state;
    return h("section", {className: "sfi-workspace sfi-explorer", "aria-label": "Org Explorer 360"},
      h("div", {className: "sfi-workspace__bar"},
        h("button", {type: "button", className: "sfi-back", onClick: this.back, "aria-label": `Back to ${this.backLabel()}`},
          h(Icon, {name: "back", size: 13}), h("span", {className: "sfi-back__label"}, this.backLabel())),
        h("h2", {className: "sfi-workspace__title"}, h(Icon, {name: "orbit", size: 14}), "Org Explorer 360")),
      resolving ? h("p", {className: "sfi-loading", role: "status"}, "Opening…")
      : (item ? this.renderComponent() : this.renderSearch()));
  }

  renderSearch() {
    const {query, searchType, searching, groups, searchError, resolveError} = this.state;
    const types = this.lib?.EXPLORER_SEARCH_TYPES || [{id: "All", label: "All"}];
    return h("div", {className: "sfi-explorer__search-view"},
      h("p", {className: "sfi-workspace__lede"}, "Understand any Salesforce component from one place: what it is, what uses it, who can reach it, and what a change would affect."),
      h("div", {className: "sfi-explorer__search"},
        h("input", {ref: element => { this.input = element; },
          type: "search",
          className: "sfi-explorer__input",
          placeholder: "Object, field, flow, Apex, permission set, user…",
          "aria-label": "Search components",
          value: query,
          onChange: this.onQuery,
          onKeyDown: event => event.stopPropagation()}),
        h("select", {className: "sfi-explorer__type", "aria-label": "Component type", value: searchType, onChange: this.onType},
          types.map(type => h("option", {key: type.id, value: type.id}, type.label)))),
      resolveError ? h("p", {className: "sfi-group__error"}, resolveError) : null,
      searchError ? h("p", {className: "sfi-group__error"}, `Unavailable: ${searchError.message}`) : null,
      searching ? h("p", {className: "sfi-loading", role: "status"}, "Searching…") : null,
      groups ? (groups.length ? h("div", {className: "sfi-results", role: "list", "aria-label": "Components"},
        groups.map(group => h("section", {key: group.type, className: "sfi-group", "aria-label": group.label},
          h("h3", {className: "sfi-group__title"}, group.label),
          group.state !== "available" ? h("p", {className: "sfi-group__error"}, `Unavailable: ${group.reason}`) : null,
          h("ul", {className: "sfi-group__list"}, group.results.map(result => h("li", {key: result.component.key, className: "sfi-result"},
            h("button", {type: "button", className: "sfi-result__main", onClick: () => this.select(result)},
              h("span", {className: "sfi-result__label"}, result.component.label || result.component.apiName),
              h("span", {className: "sfi-result__detail"}, [result.component.apiName, result.parentObject && !String(result.component.apiName).includes(".")
                ? result.parentObject : null, result.status !== "Unavailable" ? result.status : null].filter(Boolean).join(" · ")))))))))
      : (searching ? null : h("p", {className: "sfi-empty"}, "No components match. Try an API name or a label.")))
      : h("div", {className: "sfi-chips", "aria-label": "Examples"},
        EXAMPLES.map(example => h("button", {key: example,
          type: "button",
          className: "sfi-chip",
          onClick: () => this.setState({query: example}, () => this.scheduleSearch(0))}, example))));
  }

  renderComponent() {
    const {item, overview, overviewError, profile, profileError, tab} = this.state;
    const lib = this.lib;
    const component = item.component;
    const metrics = this.metrics();
    const tabs = lib.explorerTabs(component.type);
    const links = lib.featureLinks(item, this.props.sfHost);
    return h("div", {className: "sfi-x"},
      h("div", {className: "sfi-x__hero"},
        h("span", {className: "sfi-x__type"}, lib.explorerTypeLabel(component.type)),
        h("h3", {className: "sfi-x__name"}, component.label || component.apiName),
        h("p", {className: "sfi-x__api"}, component.apiName + (item.parentObject && !String(component.apiName).includes(".") ? ` · ${item.parentObject}` : "")),
        AGENT_ENABLED ? h("button", {type: "button", className: "sfi-x__explain", onClick: this.explain, title: "The Agent explains it from this evidence"},
          h(AgentOrb, {size: "xs"}), "Explain with AI") : null),
      h("div", {className: "sfi-x__metrics", role: "list", "aria-label": "Key numbers"},
        metrics.length ? metrics.map(metric => h("div", {key: metric.key,
          role: "listitem",
          className: `sfi-x__metric${metric.state !== "available" ? " is-unavailable" : ""}`,
          title: metric.state === "available" ? `Source: ${metric.source}` : `Unavailable: ${metric.reason}`},
        h("span", {className: "sfi-x__metric-value"}, metric.state === "available" ? String(metric.value) : "—"),
        h("span", {className: "sfi-x__metric-label"}, metric.label),
        metric.detail || metric.state !== "available" ? h("span", {className: "sfi-x__metric-detail"}, metric.state === "available" ? metric.detail : "Unavailable")
        : null))
        : h("p", {className: "sfi-loading", role: "status"}, overviewError || profileError ? "Some numbers are unavailable." : "Loading evidence…")),
      h("div", {className: "sfi-x__tabs", role: "tablist", "aria-label": "Org Explorer sections"},
        tabs.map(name => h("button", {key: name,
          type: "button",
          role: "tab",
          className: `sfi-x__tab${name === tab ? " is-active" : ""}`,
          "aria-selected": name === tab ? "true" : "false",
          onClick: () => this.showTab(name)}, name))),
      h("div", {className: "sfi-x__panel", role: "tabpanel", "aria-label": tab}, this.renderTab(tab, {overview, profile, profileError})),
      links.length ? h("div", {className: "sfi-x__links", "aria-label": "Open in"},
        h("span", null, "Open in"),
        links.map(link => h("a", {key: link.id, href: link.href, target: this.props.linkTarget, rel: "noopener"}, link.label))) : null);
  }

  renderTab(tab, {overview, profile, profileError}) {
    const lib = this.lib;
    const state = this.state.tabs[tab];
    const needsProfile = ["Overview", "Used By", "Dependencies", "Impact"].includes(tab);
    if (needsProfile && !profile && !profileError) return h("p", {className: "sfi-loading", role: "status"}, "Loading…");
    if (state?.loading) return h("p", {className: "sfi-loading", role: "status"}, "Loading…");
    if (state?.error) return h("p", {className: "sfi-group__error"}, `Unavailable: ${state.error.message}`);
    switch (tab) {
      case "Overview": return this.renderOverview(overview, profile, profileError);
      case "Fields": return state ? this.renderFields(state.value) : null;
      case "Used By":
      case "Dependencies": {
        if (!profile) return h("p", {className: "sfi-group__error"}, `Unavailable: ${profileError?.message || "no dependency evidence"}`);
        const source = tab === "Used By" ? profile.usedBy : profile.dependencies;
        if (source.state !== "available") {
          const direction = tab === "Used By" ? "usedBy" : "dependsOn";
          return h("p", {className: "sfi-x__note"}, `Unavailable: ${profile.sourceStates?.[direction]?.reason || source.error?.message || "Salesforce's dependency index did not answer"}.`
            + " Salesforce indexes custom components; standard objects and fields are not in it.");
        }
        return this.renderReferences(lib.referenceGroups(source.items, tab === "Used By" ? "usedBy" : "dependsOn"),
          tab === "Used By" ? "Nothing in Salesforce's dependency index references it." : "It references nothing in Salesforce's dependency index.");
      }
      case "Access": return state ? this.renderAccess(state.value) : null;
      case "Automation": return state ? this.renderAutomation(state.value) : null;
      case "Impact": return this.renderImpact(profile, state?.value);
      case "Changes": return state ? this.renderChanges(state.value) : null;
      default: return null;
    }
  }

  renderOverview(overview, profile) {
    const facts = overview?.facts || [];
    return h("div", {className: "sfi-x__overview"},
      profile?.overview?.description ? h("p", {className: "sfi-x__lede"}, profile.overview.description) : null,
      facts.length ? h("dl", {className: "sfi-x__facts"}, facts.flatMap(fact => [h("dt", {key: `${fact.label}-t`}, fact.label), h("dd", {key: `${fact.label}-d`}, fact.value)]))
      : null,
      (profile?.risks || []).length ? h("ul", {className: "sfi-x__risks", "aria-label": "Signals"}, profile.risks.map(risk => h("li", {key: risk.title},
        h("span", {className: `sfi-signal sfi-signal--${risk.level === "Critical" || risk.level === "High" ? "high-impact" : "review-recommended"}`}, risk.level),
        h("strong", null, risk.title), h("span", null, risk.reason)))) : null,
      (profile?.limitations || []).length ? h("p", {className: "sfi-x__note"}, profile.limitations[0]) : null);
  }

  renderFields(fields) {
    const filter = (this.state.fieldFilter || "").toLowerCase();
    const shown = fields.filter(field => !filter || field.name.toLowerCase().includes(filter) || String(field.label).toLowerCase().includes(filter));
    const object = this.state.item.component.apiName;
    return h("div", {className: "sfi-x__fields"},
      h("input", {type: "search",
        className: "sfi-explorer__input",
        placeholder: `Filter ${fields.length} fields`,
        "aria-label": "Filter fields",
        value: this.state.fieldFilter || "",
        onChange: event => this.setState({fieldFilter: event.target.value}),
        onKeyDown: event => event.stopPropagation()}),
      h("ul", {className: "sfi-x__list"}, shown.slice(0, 60).map(field => h("li", {key: field.name},
        h("button", {type: "button", onClick: () => this.open({type: "CustomField", q: `${object}.${field.name}`})},
          h("span", null, field.label), h("code", null, field.name)),
        h("span", {className: "sfi-x__meta"}, field.type + (field.reference ? ` → ${field.reference}` : "") + (field.custom ? " · custom" : ""))))),
      shown.length > 60 ? h("p", {className: "sfi-x__note"}, `${shown.length - 60} more: filter to find them.`) : null);
  }

  renderReferences(groups, empty) {
    if (!groups.length) return h("p", {className: "sfi-x__note"}, empty);
    return h("div", {className: "sfi-x__refs"}, groups.map(group => h("section", {key: group.type},
      h("h4", null, `${group.label} `, h("span", {className: "sfi-count"}, group.count)),
      h("ul", {className: "sfi-x__list"}, group.items.slice(0, 12).map(entry => h("li", {key: entry.key},
        h("button", {type: "button", onClick: () => this.open({type: entry.type, q: this.lib.explorerQuery(entry)})}, h("span", null, entry.label)))),
      group.items.length > 12 ? h("li", {className: "sfi-x__meta"}, `${group.items.length - 12} more in Metadata 360`) : null))),
    h("p", {className: "sfi-x__note"}, "From Salesforce's dependency index (MetadataComponentDependency); dynamic references are not recorded."));
  }

  renderAccess(value) {
    if (!value) return null;
    if (value.kind === "users") {
      const row = (label, data) => h("div", {className: "sfi-x__access-row"},
        h("strong", null, `${data.count} ${data.count === 1 ? "user" : "users"}`), h("span", null, label),
        data.sample.length ? h("span", {className: "sfi-x__meta"}, data.sample.join(", ") + (data.count > data.sample.length ? "…" : "")) : null,
        data.unknown ? h("span", {className: "sfi-x__meta"}, `${data.unknown} could not be determined`) : null);
      return h("div", null, row("can read", value.read), row("can edit", value.edit),
        h("p", {className: "sfi-x__note"}, `Source: ${value.source}. Record-level sharing decides which records each reaches.`));
    }
    if (value.kind === "flow") {
      return h("div", null, h("div", {className: "sfi-x__access-row"}, h("strong", null, `${value.users} users`),
        h("span", null, `through ${value.grantingSources} profiles or permission sets that enable this flow`),
        value.sample.length ? h("span", {className: "sfi-x__meta"}, value.sample.join(", ")) : null), h("p", {className: "sfi-x__note"}, value.note));
    }
    if (value.kind === "grants") {
      return h("div", null,
        h("div", {className: "sfi-x__access-row"}, h("strong", null, `${value.users} assigned`), h("span", null, `${value.activeUsers} active`),
          value.sample.length ? h("span", {className: "sfi-x__meta"}, value.sample.join(", ")) : null),
        h("div", {className: "sfi-x__access-row"}, h("strong", null, `${value.systemPermissions} system permissions`),
          h("span", null, value.highImpact.length ? `High impact: ${value.highImpact.join(", ")}` : "none high impact")),
        h("div", {className: "sfi-x__access-row"}, h("strong", null, `${value.objects} objects`), h("span", null, "with object permissions")),
        h("p", {className: "sfi-x__note"}, `Source: ${value.source}.`));
    }
    return h("p", {className: "sfi-x__note"}, value.note);
  }

  renderAutomation(value) {
    if (!value) return null;
    if (value.kind === "object") {
      const list = (title, rows, reason, render) => h("section", null, h("h4", null, `${title} `, h("span", {className: "sfi-count"}, rows ? rows.length : "—")),
        rows ? (rows.length ? h("ul", {className: "sfi-x__list"}, rows.map(render)) : h("p", {className: "sfi-x__note"}, "None."))
        : h("p", {className: "sfi-group__error"}, `Unavailable: ${reason}`));
      return h("div", {className: "sfi-x__refs"},
        list("Record-triggered flows", value.flows, value.flowsReason, flow => h("li", {key: flow.id},
          h("button", {type: "button", onClick: () => this.open({type: "Flow", q: flow.id})}, h("span", null, flow.label)),
          h("span", {className: "sfi-x__meta"}, `${flow.trigger || ""}${flow.active ? "" : " · inactive"}`))),
        list("Apex triggers", value.triggers, value.triggersReason, trigger => h("li", {key: trigger.id},
          h("button", {type: "button", onClick: () => this.open({type: "ApexTrigger", q: trigger.id})}, h("span", null, trigger.name)),
          h("span", {className: "sfi-x__meta"}, trigger.active ? "active" : "inactive"))),
        value.note ? h("p", {className: "sfi-x__note"}, value.note) : null);
    }
    if (value.kind === "flow") {
      if (!value.findings) return h("p", {className: "sfi-x__note"}, value.reason);
      return h("div", null,
        value.findings.length ? h("ul", {className: "sfi-x__risks"}, value.findings.map(finding => h("li", {key: finding.title},
          h("span", {className: `sfi-signal sfi-signal--${finding.severity === "high" ? "high-impact" : "review-recommended"}`}, finding.severity), h("strong", null, finding.title),
          finding.detail ? h("span", null, finding.detail) : null)))
        : h("p", {className: "sfi-x__note"}, "Flow Intelligence found no issues in this version."),
        h("p", {className: "sfi-x__note"}, `${value.source} of the ${value.version}.`));
    }
    if (!value.groups) return h("p", {className: "sfi-x__note"}, `Unavailable: ${value.reason}`);
    return this.renderReferences(value.groups, "No flow, Apex or validation rule references it in Salesforce's dependency index.");
  }

  renderImpact(profile, usage) {
    if (!profile) return h("p", {className: "sfi-group__error"}, "Unavailable: no dependency evidence.");
    const impact = profile.impact;
    return h("div", {className: "sfi-x__overview"},
      h("div", {className: "sfi-x__impact"}, h("span", {className: `sfi-x__level sfi-x__level--${String(impact.level).toLowerCase()}`}, impact.level),
        h("span", null, impact.reason)),
      usage ? h("div", {className: "sfi-x__access-row"}, h("strong", null, "Likely usage"), h("span", null, usage.classification),
        usage.reason ? h("span", {className: "sfi-x__meta"}, usage.reason) : null) : null,
      impact.limitation ? h("p", {className: "sfi-x__note"}, impact.limitation) : null);
  }

  renderChanges(value) {
    if (!value) return null;
    return h("div", {className: "sfi-x__refs"},
      value.lastModified ? h("p", null, `Last modified ${new Date(value.lastModified).toLocaleString()}.`) : null,
      h("section", null, h("h4", null, "Changed in the last 7 days"),
        value.itemsReason ? h("p", {className: "sfi-group__error"}, `Unavailable: ${value.itemsReason}`)
        : (value.items.length ? h("ul", {className: "sfi-x__list"}, value.items.map(change => h("li", {key: change.key},
          h("span", null, change.name), h("span", {className: "sfi-x__meta"}, `${change.type} ${change.change.toLowerCase()}${change.by ? ` by ${change.by}` : ""} · ${timeAgo(change.at)}`))))
        : h("p", {className: "sfi-x__note"}, "No change detected in the last 7 days."))),
      value.audit.length ? h("section", null, h("h4", null, "Setup Audit Trail mentions"),
        h("ul", {className: "sfi-x__list"}, value.audit.map(event => h("li", {key: event.id}, h("span", null, event.display),
          h("span", {className: "sfi-x__meta"}, `${event.by || ""} · ${timeAgo(event.at)}`))))) : null,
      h("button", {type: "button", className: "sfi-link-button", onClick: () => this.props.onAction({type: "monitor", focus: "timeline"})}, "Open Monitor timeline"),
      h("p", {className: "sfi-x__note"}, `Evidence: ${value.evidence}.`));
  }
}
