/* global React */
/* eslint-disable react/prop-types -- React 15 here ships without the PropTypes package (same as other components). */
/**
 * Search and Command: find it, navigate to it, start on it.
 *
 * One engine behind two tabs (the "mode" prop). Search is the universal box;
 * empty, it shows Recent (viewed, analyzed, changed, pinned). Command is the
 * Quick actions (each opens a full feature on the open page: Record 360,
 * Object & impact, access, dependencies, record compare, Metadata 360) and the
 * dashboard of the open Salesforce page ("On this page"; the popup header has
 * your own profile). The data, metadata and developer tools are found by
 * name in Search. Each tab keeps its own open workspace.
 * Typing shows instant results (questions, workspaces, recent items, Setup
 * pages), then Salesforce groups as each one arrives. Every result opens an
 * existing feature; components also open in Org Explorer 360, records preview
 * in place. Nothing that needs Salesforce loads until it is shown.
 */
import {
  RESULT_GROUPS, routeQuestion, contextResults, localResults, recentResults, rememberRecent,
  describeContext, isQuestion, MONITOR_FOCUS, commandTiles,
  DEFAULT_QUICK_ACTIONS_ROW2, AVAILABLE_CUSTOM_ACTIONS, FIXED_DEFAULT_ACTIONS, getStoredCustomRow2
} from "../shared/command-catalog.js";
import {PAGE_KINDS, detectPageContext} from "../shared/page-context.js";
import {servicesFor, monitorFor, sessionState, localList} from "./popup-services.js";
import {allUtilities} from "../shared/utility-catalog.js";
import {Icon, AgentOrb} from "./PopupIcons.js";
import ThisPagePanel from "./ThisPagePanel.js";
import RecordPreview from "./RecordPreview.js";
import OrgExplorer from "./OrgExplorer.js";
import InvestigationCenter from "./InvestigationCenter.js";
import Record360 from "./Record360.js";
import ObjectAnalysis from "./ObjectAnalysis.js";

const h = React.createElement;
const SEARCH_DELAY_MS = 300;
const FIELD_WORDS = /^(?:fields?|columns?)$/i;
const AUTOMATION_WORDS = /^(?:flows?|automations?|triggers?|process(?:es)?)$/i;
const ENTITY_GROUPS = [RESULT_GROUPS.RECORDS, RESULT_GROUPS.USERS, RESULT_GROUPS.OBJECTS, RESULT_GROUPS.FIELDS, RESULT_GROUPS.FLOWS,
  RESULT_GROUPS.APEX, RESULT_GROUPS.PERMISSIONS, RESULT_GROUPS.METADATA];
const QUESTION_ORDER = [RESULT_GROUPS.CONTEXT, RESULT_GROUPS.INTELLIGENCE, RESULT_GROUPS.EXPLORE, "Monitor", RESULT_GROUPS.RECENT,
  ...ENTITY_GROUPS, RESULT_GROUPS.SETUP, RESULT_GROUPS.TOOLS, RESULT_GROUPS.AGENT];
const NAME_ORDER = [RESULT_GROUPS.CONTEXT, RESULT_GROUPS.EXPLORE, RESULT_GROUPS.RECENT, ...ENTITY_GROUPS, RESULT_GROUPS.INTELLIGENCE,
  "Monitor", RESULT_GROUPS.SETUP, RESULT_GROUPS.TOOLS, RESULT_GROUPS.AGENT];
const ANALYZED_LIMIT = 10;
const CONTEXT_OPEN_KEY = "commandContextOpen";
/** Monitor's changed-metadata keys → the component type Org Explorer opens. */
const CHANGE_TYPES = Object.freeze({ApexClass: "ApexClass",
  ApexTrigger: "ApexTrigger",
  CustomField: "CustomField",
  ValidationRule: "ValidationRule",
  PermissionSet: "PermissionSet"});

/** Where a result link opens: the extension and the org in this tab (as configured), anything else in a new tab. */
function linkTarget(href, sfHost, target) {
  return /^https?:/i.test(href) && !href.startsWith(`https://${sfHost}/`) ? "_blank" : target;
}

function timeAgo(value) {
  const at = Date.parse(value);
  if (Number.isNaN(at)) return "";
  const minutes = Math.round((Date.now() - at) / 60_000);
  if (minutes < 60) return `${Math.max(minutes, 1)}m ago`;
  if (minutes < 1440) return `${Math.round(minutes / 60)}h ago`;
  return `${Math.round(minutes / 1440)}d ago`;
}

function storedFlag(key, fallback) {
  try {
    const value = localStorage.getItem(key);
    return value == null ? fallback : value === "true";
  } catch {
    return fallback;
  }
}

function storeFlag(key, value) {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // Only a preference.
  }
}

export default class CommandPanel extends React.PureComponent {
  constructor(props) {
    super(props);
    this.recentKey = `${props.sfHost}_commandRecent`;
    this.pinsKey = `${props.sfHost}_commandPins`;
    this.analyzedKey = `${props.sfHost}_commandAnalyzed`;
    const recent = localList.get(this.recentKey);
    const analyzed = localList.get(this.analyzedKey);
    this.state = {
      query: sessionState.get("commandQuery", ""),
      remote: {},
      // The term the Salesforce groups in `remote` belong to.
      remoteTerm: null,
      active: -1,
      recent,
      analyzed,
      pins: localList.get(this.pinsKey),
      preview: null,
      // An open workspace (Org Explorer 360 or the Investigation Center) survives switching sections in this tab.
      view: sessionState.get(this.viewKey(), null),
      // null: open on a Salesforce page, closed on Home, until the user chooses.
      contextOpen: storedFlag(CONTEXT_OPEN_KEY, null),
      recentTab: sessionState.get("commandRecentTab", recent.length || !analyzed.length ? "viewed" : "analyzed"),
      changed: null,
      utilitiesOpen: sessionState.get("commandUtilitiesOpen", false),
      customRow2: getStoredCustomRow2() || [...DEFAULT_QUICK_ACTIONS_ROW2],
      customizingQuickActions: false,
      draggedItem: null,
      dragOverSlotIndex: null,
      dragOverPool: false
    };
    this.timer = null;
    this.controller = null;
    this.changedController = null;
    this.mounted = false;
    this.input = null;
  }

  componentDidMount() {
    this.mounted = true;
    if (this.searchMode() && this.state.query) this.scheduleSearch(this.state.query, 0);
    if (this.props.focusToken) this.focus();
    if (this.searchMode() && this.state.recentTab === "changed") this.loadChanged();
  }

  componentDidUpdate(prevProps) {
    if (prevProps.focusToken !== this.props.focusToken) {
      this.setView(null);
      this.focus();
    }
    if (prevProps.contextUrl !== this.props.contextUrl && this.searchMode() && this.state.query) this.scheduleSearch(this.state.query, 0);
    if (!prevProps.isPopupExpanded && this.props.isPopupExpanded && this.searchMode() && this.state.recentTab === "changed" && !this.state.changed) {
      this.loadChanged();
    }
  }

  componentWillUnmount() {
    this.mounted = false;
    clearTimeout(this.timer);
    this.controller?.abort();
    this.changedController?.abort();
  }

  focus() {
    this.input?.focus();
    this.input?.select();
  }

  searchMode() {
    return this.props.mode !== "command";
  }

  /** Each tab keeps its own open workspace in this browser tab. */
  viewKey() {
    return this.props.mode === "command" ? "commandView" : "searchView";
  }

  pageContext() {
    return detectPageContext(this.props.contextUrl || "");
  }

  setView(view) {
    sessionState.set(this.viewKey(), view);
    // A view (or Command again) starts at its top, not where the previous one was scrolled to.
    this.setState({view}, () => this.root?.closest(".main")?.scrollTo?.({top: 0}));
  }

  setRoot = element => {
    this.root = element;
  };

  // --- search ------------------------------------------------------------------------

  onQuery = event => {
    const query = event.target.value;
    this.setState({query, active: -1});
    sessionState.set("commandQuery", query);
    this.scheduleSearch(query, SEARCH_DELAY_MS);
  };

  scheduleSearch(query, delay) {
    clearTimeout(this.timer);
    this.controller?.abort();
    const term = query.trim();
    if (!term || !this.props.isPopupExpanded) {
      this.setState({remote: {}});
      return;
    }
    this.timer = setTimeout(() => this.search(term), delay);
  }

  async search(term) {
    const {sfHost, sfConn, apiVersion} = this.props;
    this.controller = new AbortController();
    const signal = this.controller.signal;
    try {
      const {command} = await servicesFor(sfHost, sfConn, apiVersion);
      if (signal.aborted) return;
      const planned = command.plan(term, this.pageContext()).map(([group]) => group);
      this.setState({remote: Object.fromEntries(planned.map(group => [group, {loading: true, items: [], error: null}])), remoteTerm: term});
      await command.search(term, {context: this.pageContext(),
        signal,
        onGroup: (group, {items, error}) => {
          if (this.mounted && !signal.aborted) this.setState(state => ({remote: {...state.remote, [group]: {loading: false, items, error}}}));
        }});
    } catch (error) {
      if (this.mounted && !signal.aborted) this.setState({remote: {[RESULT_GROUPS.RECORDS]: {loading: false, items: [], error}}, remoteTerm: term});
    }
  }

  /** Every result for the current query, grouped and ordered (questions put answers first; "fields" or "flows" put this page's first). */
  groups() {
    const {query, remote, recent, analyzed} = this.state;
    const {sfHost, setupLinks, agentUrl, agent} = this.props;
    const context = this.pageContext();
    const local = [...contextResults(query, {context, host: sfHost}), ...routeQuestion(query, {context, host: sfHost, agentUrl, agent}),
      ...localResults(query, {host: sfHost, setupLinks, toolLinks: this.toolLinks()}), ...recentResults(query, [...recent, ...analyzed])];
    const byGroup = new Map();
    for (const item of local) byGroup.set(item.group, {items: [...(byGroup.get(item.group)?.items || []), item], loading: false, error: null});
    for (const [group, value] of Object.entries(remote)) {
      const existing = byGroup.get(group);
      byGroup.set(group, {items: [...(existing?.items || []), ...value.items], loading: value.loading, error: value.error});
    }
    let order = isQuestion(query) ? QUESTION_ORDER : NAME_ORDER;
    const term = query.trim();
    const focus = FIELD_WORDS.test(term) ? RESULT_GROUPS.FIELDS : (AUTOMATION_WORDS.test(term) ? RESULT_GROUPS.FLOWS : null);
    if (focus && context.kind !== PAGE_KINDS.HOME) order = [RESULT_GROUPS.CONTEXT, focus, ...order.filter(group => group !== RESULT_GROUPS.CONTEXT && group !== focus)];
    return order.filter(group => byGroup.has(group)).map(group => ({group, ...byGroup.get(group)}))
      .filter(group => group.items.length || group.loading || group.error);
  }

  /** The popup's links to the tools (with the open page's context) and their keys, by tool id. */
  toolLinks() {
    return Object.fromEntries(allUtilities(this.props.utilities).map(item => [item.id, {href: item.href, shortcut: item.shortcut}]));
  }

  /** True once every search has answered and none found a match (an always-offered fallback is not one). */
  foundNothing(groups) {
    return !groups.some(group => group.loading || group.items.some(item => !item.fallback));
  }

  onKeyDown = event => {
    // Typing here must never trigger the popup's single-key shortcuts.
    event.stopPropagation();
    const groups = this.groups();
    const items = this.foundNothing(groups) ? [] : groups.flatMap(group => group.items);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!items.length) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      this.setState(state => ({active: (state.active + step + items.length) % items.length}));
    } else if (event.key === "Enter") {
      const item = items[this.state.active] || items[0];
      if (item) {
        event.preventDefault();
        this.open(item);
      }
    } else if (event.key === "Escape" && this.state.query) {
      event.preventDefault();
      this.setState({query: "", remote: {}, active: -1});
      sessionState.set("commandQuery", "");
    }
  };

  /** Previews, Org Explorer 360 and investigations open here; every other action goes to the popup's navigation. */
  act(action) {
    if (action.type === "preview") {
      this.setState({preview: {recordId: action.recordId, objectApiName: action.objectApiName || null}});
    } else if (action.type === "explore") {
      this.setView({kind: "explore", initial: {component: action.component || null, tab: action.tab || null, searchType: action.searchType || "All"}});
    } else if (action.type === "investigate") {
      this.setView({kind: "investigate", initial: {question: action.question || "", open: action.open || null, run: action.run}});
    } else if (action.type === "record360") {
      this.setView({kind: "record360", initial: {recordId: action.recordId || null, objectApiName: action.objectApiName || null, tab: action.tab || "fields"}});
    } else if (action.type === "object-analysis") {
      this.setView({kind: "object-analysis", initial: {objectApiName: action.objectApiName || null, tab: action.tab || "impact"}});
    } else {
      this.props.onAction(action);
    }
  }

  /** Opens a result from the keyboard (a click on a link opens it natively). */
  open(item) {
    this.remember(item);
    if (item.action) {
      this.act(item.action);
      return;
    }
    const target = linkTarget(item.href, this.props.sfHost, this.props.linkTarget);
    const link = document.createElement("a");
    link.href = item.href;
    link.target = target;
    link.rel = "noopener";
    link.click();
  }

  remember(item) {
    // Workspaces and quick actions are not "viewed" items; what they open is.
    if (item.group === RESULT_GROUPS.ACTIONS || item.group === RESULT_GROUPS.EXPLORE) return;
    const recent = rememberRecent(this.state.recent, {...item, key: String(item.key).replace(/^recent:/, "")});
    localList.set(this.recentKey, recent);
    this.setState({recent});
  }

  /** Analyzed: a component opened in Org Explorer 360, or an investigation that ran. */
  rememberAnalyzed = entry => {
    const analyzed = [entry, ...this.state.analyzed.filter(item => item.key !== entry.key)].slice(0, ANALYZED_LIMIT);
    localList.set(this.analyzedKey, analyzed);
    this.setState({analyzed});
  };

  /** A record opened in Record 360: Recent > Analyzed, and Command returns to it. */
  openedRecord = view => {
    this.rememberAnalyzed({key: `record360:${view.recordId}`,
      group: "Record 360",
      label: view.name,
      detail: view.objectLabel,
      action: {type: "record360", recordId: view.recordId, objectApiName: view.objectApiName}});
    if (this.state.view?.kind === "record360") {
      sessionState.set(this.viewKey(), {kind: "record360", initial: {recordId: view.recordId, objectApiName: view.objectApiName, tab: "fields"}});
    }
  };

  /** An object analyzed in Object & impact: Recent > Analyzed. */
  analyzedObject = analysis => {
    this.rememberAnalyzed({key: `object-analysis:${analysis.objectApiName}`,
      group: "Object & impact",
      label: analysis.label,
      detail: `Change risk: ${analysis.risk.level}`,
      action: {type: "object-analysis", objectApiName: analysis.objectApiName}});
    if (this.state.view?.kind === "object-analysis") {
      sessionState.set(this.viewKey(), {kind: "object-analysis", initial: {objectApiName: analysis.objectApiName, tab: "impact"}});
    }
  };

  analyzedComponent = item => {
    const component = item.component;
    const q = ["CustomObject", "CustomField"].includes(component.type) ? component.apiName : (component.id || component.apiName);
    const typeLabel = {CustomObject: "Object", CustomField: "Field"}[component.type] || component.type;
    this.rememberAnalyzed({key: `explore:${component.type}:${q}`,
      group: "Org Explorer 360",
      label: component.label || component.apiName,
      detail: typeLabel,
      action: {type: "explore", component: {type: component.type, q}}});
    // Coming back to Command returns to this component.
    if (this.state.view?.kind === "explore") sessionState.set(this.viewKey(), {kind: "explore", initial: {component: {type: component.type, q}}});
  };

  isPinned(key) {
    return this.state.pins.some(pin => pin.key === key);
  }

  togglePin = item => {
    const pinned = this.isPinned(item.key);
    const pins = pinned ? this.state.pins.filter(pin => pin.key !== item.key) : rememberRecent(this.state.pins, item);
    localList.set(this.pinsKey, pins);
    this.setState({pins});
  };

  // --- recently changed (Monitor's own sources, loaded only when shown) ----------------

  async loadChanged() {
    if (!this.props.isPopupExpanded) return;
    const {sfHost, sfConn, apiVersion} = this.props;
    this.changedController?.abort();
    this.changedController = new AbortController();
    const signal = this.changedController.signal;
    this.setState({changed: {loading: true}});
    try {
      const monitor = await monitorFor(sfHost, sfConn, apiVersion);
      const [metadata, security] = await Promise.allSettled([monitor.load("metadata", {signal}), monitor.load("security", {signal})]);
      if (!this.mounted || signal.aborted) return;
      const items = [];
      for (const grant of security.status === "fulfilled" ? (security.value.recentGrants || []).slice(0, 3) : []) {
        items.push({key: `grant:${grant.key}`,
          label: `${grant.permissions.join(", ") || "High-impact access"}: ${grant.user}`,
          detail: `High-impact permission granted · ${timeAgo(grant.at)}`,
          signal: "High Impact",
          href: grant.href,
          openLabel: "User Access 360"});
      }
      for (const change of metadata.status === "fulfilled" ? metadata.value.items.slice(0, 6) : []) {
        const [prefix, id] = String(change.key).split(":");
        const type = CHANGE_TYPES[prefix];
        items.push({key: `change:${change.key}`,
          label: change.name,
          detail: `${change.type} ${change.change.toLowerCase()}${change.by ? ` by ${change.by}` : ""} · ${timeAgo(change.at)}`,
          action: type ? {type: "explore", component: {type, q: type === "CustomField" && change.name.includes(".") ? change.name : id}, tab: "Changes"} : null,
          href: type ? null : change.href});
      }
      this.setState({changed: {items,
        reasons: [metadata.status === "rejected" ? `Changed metadata: ${metadata.reason?.message}` : null,
          security.status === "rejected" ? `Access grants: ${security.reason?.message}` : null].filter(Boolean)}});
    } catch (error) {
      if (this.mounted && !signal.aborted) this.setState({changed: {items: [], reasons: [error.message]}});
    }
  }

  showRecentTab = tab => {
    sessionState.set("commandRecentTab", tab);
    this.setState({recentTab: tab});
    if (tab === "changed" && !this.state.changed?.items) this.loadChanged();
  };

  // --- render ------------------------------------------------------------------------

  renderItem(item, index) {
    const {sfHost} = this.props;
    const active = index === this.state.active;
    const body = [h("span", {key: "label", className: "sfi-result__label"}, item.label),
      item.detail ? h("span", {key: "detail", className: "sfi-result__detail"}, item.detail) : null];
    const main = item.action
      ? h("button", {type: "button", className: "sfi-result__main", onClick: () => this.open(item)}, ...body)
      : h("a", {className: "sfi-result__main",
        href: item.href,
        target: linkTarget(item.href, sfHost, this.props.linkTarget),
        rel: "noopener",
        onClick: () => this.remember(item)}, ...body,
      /^https?:/i.test(item.href || "") ? h(Icon, {key: "ext", name: "external", size: 11, className: "sfi-result__ext"}) : null);
    // Components open in Org Explorer 360 first; then preview, tools or another feature on the same subject.
    const alts = [...(item.explore ? [{label: "Explore", action: {type: "explore", component: item.explore}}] : []), ...[].concat(item.alt || [])];
    const pinnable = Boolean(item.href || item.action?.type === "tool" || item.action?.type === "preview" || item.action?.type === "explore");
    const pinned = this.isPinned(item.key);
    return h("li", {key: item.key,
      className: `sfi-result${active ? " is-active" : ""}`,
      id: `sfi-result-${index}`,
      role: "option",
      "aria-selected": active ? "true" : "false"},
    main,
    pinnable && ![RESULT_GROUPS.AGENT, RESULT_GROUPS.EXPLORE].includes(item.group) ? h("button", {type: "button",
      className: `sfi-pin${pinned ? " is-pinned" : ""}`,
      "aria-pressed": pinned ? "true" : "false",
      title: pinned ? "Unpin" : "Pin to Command",
      "aria-label": `${pinned ? "Unpin" : "Pin"} ${item.label}`,
      onClick: () => this.togglePin(item)}, pinned ? "★" : "☆") : null,
    alts.length ? h("div", {className: "sfi-result__alts"}, alts.map(alt => (alt.action
      ? h("button", {key: alt.label,
        type: "button",
        className: `sfi-result__alt${alt.label === "Explore" ? " sfi-result__alt--explore" : ""}`,
        title: `${alt.label}: ${item.label}`,
        onClick: () => {
          this.remember(item);
          this.act(alt.action);
        }}, alt.label)
      : (alt.href ? h("a", {key: alt.label,
        className: "sfi-result__alt",
        href: alt.href,
        target: linkTarget(alt.href, sfHost, this.props.linkTarget),
        rel: "noopener",
        onClick: () => this.remember(item)}, alt.label) : null)))) : null);
  }

  renderResults() {
    const groups = this.groups();
    let index = 0;
    if (!this.props.isPopupExpanded) return h("p", {className: "sfi-empty"}, "Open the popup on a Salesforce page to search.");
    if (this.foundNothing(groups)) {
      // Salesforce has not been asked yet (the pause after typing): not a "no results" yet.
      if (this.state.remoteTerm !== this.state.query.trim()) return h("p", {className: "sfi-loading", role: "status"}, "Searching…");
      // Every search has answered and none found anything: say so, and offer the Investigation Center.
      return this.renderNoResults(groups.filter(group => group.error), groups.flatMap(group => group.items).filter(item => item.fallback));
    }
    return h("div", {className: "sfi-results", id: "sfi-command-results", role: "listbox", "aria-label": "Command results"},
      groups.map(group => h("section", {key: group.group, className: "sfi-group", "aria-label": group.group},
        h("h3", {className: "sfi-group__title"}, group.group,
          group.loading ? h("span", {className: "sfi-group__status", role: "status"}, "Searching…") : null),
        group.error ? h("p", {className: "sfi-group__error"}, `Unavailable: ${group.error.message}`) : null,
        group.items.length ? h("ul", {className: "sfi-group__list"}, group.items.map(item => this.renderItem(item, index++))) : null)));
  }

  /** No result anywhere: a clear message, what to try, and the Investigation Center with the search as its question. */
  renderNoResults(failed, fallbacks = []) {
    const term = this.state.query.trim();
    return h("section", {className: "sfi-no-results", role: "status", "aria-label": "No results"},
      h("span", {className: "sfi-no-results__icon", "aria-hidden": "true"}, h(Icon, {name: "search", size: 22})),
      h("h3", {className: "sfi-no-results__title"}, "No results found"),
      h("p", {className: "sfi-no-results__text"}, `Nothing in this org matches “${term}”.`),
      h("p", {className: "sfi-no-results__hint"}, "Check the spelling, or try a record name, an API name such as Account.Industry, or a question."),
      h("button", {type: "button",
        className: "sfi-action sfi-action--primary sfi-no-results__action",
        onClick: () => this.act({type: "investigate", question: `Where is "${term}" used in this org?`, run: false})},
      h(Icon, {name: "investigate", size: 14}), "Investigate it in the Investigation Center"),
      h("p", {className: "sfi-no-results__hint"}, "The Investigation Center checks metadata, dependencies and access, and keeps the answer."),
      fallbacks.map(item => h("a", {key: item.key,
        className: "sfi-no-results__more",
        href: item.href,
        rel: "noopener",
        target: linkTarget(item.href, this.props.sfHost, this.props.linkTarget)}, `Or ${item.label.charAt(0).toLowerCase()}${item.label.slice(1)}`)),
      failed.length ? h("p", {className: "sfi-group__error"}, `Not searched: ${failed.map(group => `${group.group} (${group.error.message})`).join("; ")}`) : null);
  }

  /** An entry in a short list: a link or an action button. */
  entry(item) {
    const {sfHost, linkTarget: target} = this.props;
    return item.action ? h("button", {type: "button", onClick: () => this.open(item)}, item.label)
      : h("a", {href: item.href, rel: "noopener", target: linkTarget(item.href, sfHost, target), onClick: () => this.remember(item)}, item.label);
  }

  /** The dashboard of the Salesforce page that is open (record, object, field, flow, user…); nothing elsewhere. */
  renderContext(context) {
    const {sfHost, sfConn, apiVersion, linkTarget: target, contextUrl, isPopupExpanded} = this.props;
    if (context.kind === PAGE_KINDS.HOME) return null;
    const open = this.state.contextOpen ?? true;
    return h("section", {className: `sfi-card sfi-context${open ? " is-open" : ""}`, "aria-label": "On this page"},
      h("button", {type: "button",
        className: "sfi-disclosure",
        "aria-expanded": open ? "true" : "false",
        onClick: () => {
          storeFlag(CONTEXT_OPEN_KEY, !open);
          this.setState({contextOpen: !open});
        }},
      h(Icon, {name: "chevron", size: 12, className: `sfi-disclosure__chevron${open ? " is-open" : ""}`}),
      h("span", {className: "sfi-disclosure__title"}, "On this page"),
      h("span", {className: "sfi-disclosure__meta"}, describeContext(context))),
      open && isPopupExpanded ? h(ThisPagePanel, {sfHost,
        sfConn,
        apiVersion,
        linkTarget: target,
        contextUrl: contextUrl || "",
        onAction: action => this.act(action)}) : null);
  }

  renderRecent() {
    const {recentTab, recent, analyzed, pins, changed} = this.state;
    const tabs = [["viewed", "Viewed"], ["analyzed", "Analyzed"], ["changed", "Changed"], ...(pins.length ? [["pinned", "Pinned"]] : [])];
    const tab = tabs.some(([id]) => id === recentTab) ? recentTab : "viewed";
    const viewed = recent.filter(item => !this.isPinned(item.key)).slice(0, 6);
    let body;
    if (tab === "changed") {
      body = !changed || changed.loading ? h("p", {className: "sfi-loading", role: "status"}, "Loading recent changes…")
        : h("div", null,
          changed.items.length ? h("ul", {className: "sfi-recent sfi-recent--changed"}, changed.items.map(item => h("li", {key: item.key},
            item.action ? h("button", {type: "button", onClick: () => this.act(item.action)}, item.label)
            : h("a", {href: item.href, rel: "noopener", target: linkTarget(item.href || "", this.props.sfHost, this.props.linkTarget)}, item.label),
            h("span", null, item.signal ? h("span", {className: "sfi-signal sfi-signal--high-impact"}, item.signal) : null, item.detail))))
          : h("p", {className: "sfi-empty"}, "No high-impact grant or metadata change in the last 7 days."),
          (changed.reasons || []).map(reason => h("p", {key: reason, className: "sfi-group__error"}, `Unavailable: ${reason}`)),
          h("button", {type: "button", className: "sfi-link-button", onClick: () => this.props.onAction({type: "monitor", focus: MONITOR_FOCUS.TIMELINE})},
            "Open Monitor"));
    } else {
      const items = tab === "analyzed" ? analyzed.slice(0, 6) : (tab === "pinned" ? pins : viewed);
      const empty = {viewed: "Records and items you open from Search appear here.",
        analyzed: "Components you explore and questions you investigate appear here.",
        pinned: ""}[tab];
      body = items.length ? h("ul", {className: "sfi-recent"}, items.map(item => h("li", {key: item.key}, this.entry(item),
        h("span", null, item.detail && tab === "analyzed" ? item.detail : (item.group || "")),
        tab === "pinned" ? h("button", {type: "button",
          className: "sfi-pin is-pinned",
          "aria-label": `Unpin ${item.label}`,
          title: "Unpin",
          onClick: () => this.togglePin(item)}, "★") : null)))
        : h("p", {className: "sfi-empty"}, empty);
    }
    return h("section", {className: "sfi-section", "aria-label": "Recent"},
      h("div", {className: "sfi-section__head"},
        h("h3", {className: "sfi-section__title"}, "Recent"),
        h("div", {className: "sfi-seg", role: "tablist", "aria-label": "Recent"}, tabs.map(([id, label]) => h("button", {key: id,
          type: "button",
          role: "tab",
          className: `sfi-seg__item${tab === id ? " is-active" : ""}`,
          "aria-selected": tab === id ? "true" : "false",
          onClick: () => this.showRecentTab(id)}, label)))),
      h("div", {role: "tabpanel", "aria-label": tabs.find(([id]) => id === tab)[1]}, body));
  }

  renderUtilities() {
    const {utilities = [], linkTarget: target, onUtility} = this.props;
    const open = this.state.utilitiesOpen;
    const count = utilities.reduce((sum, group) => sum + group.items.length, 0);
    if (!count) return null;
    return h("section", {className: `sfi-utilities${open ? " is-open" : ""}`, "aria-label": "Utilities"},
      h("button", {type: "button",
        className: "sfi-disclosure sfi-utilities__toggle",
        "aria-expanded": open ? "true" : "false",
        "aria-controls": "sfi-utilities-list",
        onClick: () => {
          sessionState.set("commandUtilitiesOpen", !open);
          this.setState({utilitiesOpen: !open});
        }},
      h(Icon, {name: "chevron", size: 12, className: `sfi-disclosure__chevron${open ? " is-open" : ""}`}),
      h(Icon, {name: "wrench", size: 13, className: "sfi-utilities__icon"}),
      h("span", {className: "sfi-disclosure__title"}, "Utilities"),
      h("span", {className: "sfi-disclosure__meta"}, open ? `${count} tools` : "Data Export, Import, Logs, Metadata…")),
      open ? h("div", {id: "sfi-utilities-list", className: "sfi-utilities__groups"}, utilities.map(group => h("div", {key: group.id, className: "sfi-utilities__group"},
        h("h4", null, group.label),
        h("ul", null, group.items.map(item => h("li", {key: item.id},
          h("a", {href: item.href,
            target: item.external ? linkTarget(item.href, this.props.sfHost, target) : target,
            rel: "noopener",
            title: item.detail,
            onClick: item.action ? event => onUtility?.(item, event) : undefined},
          h("span", null, item.label),
          item.shortcut ? h("kbd", {title: `Shortcut: ${item.shortcut}`}, item.shortcut) : null))))))) : null);
  }

  saveCustomRow2(newRow2) {
    const clean = newRow2.filter(Boolean);
    try {
      localStorage.setItem("commandQuickActionsRow2", JSON.stringify(clean));
    } catch {
      // ignore
    }
    this.setState({customRow2: newRow2});
  }

  resetCustomQuickActions() {
    try {
      localStorage.removeItem("commandQuickActionsRow2");
    } catch {
      // ignore
    }
    this.setState({customRow2: [...DEFAULT_QUICK_ACTIONS_ROW2]});
  }

  handleDragStart(e, id, source, index) {
    const payload = {id, source, index};
    try {
      e.dataTransfer.setData("text/plain", JSON.stringify(payload));
      e.dataTransfer.effectAllowed = "move";
    } catch {
      // ignore
    }
    this.setState({draggedItem: payload});
  }

  handleDragEnd() {
    this.setState({draggedItem: null, dragOverSlotIndex: null, dragOverPool: false});
  }

  handleDragOverSlot(e, slotIndex) {
    e.preventDefault();
    try {
      e.dataTransfer.dropEffect = "move";
    } catch {
      // ignore
    }
    if (this.state.dragOverSlotIndex !== slotIndex) {
      this.setState({dragOverSlotIndex: slotIndex, dragOverPool: false});
    }
  }

  handleDragLeaveSlot(e, slotIndex) {
    if (this.state.dragOverSlotIndex === slotIndex) {
      this.setState({dragOverSlotIndex: null});
    }
  }

  handleDropSlot(e, targetIndex) {
    e.preventDefault();
    let payload = this.state.draggedItem;
    if (!payload) {
      try {
        payload = JSON.parse(e.dataTransfer.getData("text/plain") || "null");
      } catch {
        payload = null;
      }
    }
    if (!payload?.id) return;

    let next = [...(this.state.customRow2 || DEFAULT_QUICK_ACTIONS_ROW2)];
    while (next.length < 3) next.push(null);

    if (payload.source === "row2") {
      const srcIndex = payload.index;
      if (srcIndex != null && srcIndex !== targetIndex) {
        if (targetIndex >= next.length) {
          const item = next.splice(srcIndex, 1)[0];
          next.push(item);
        } else {
          const temp = next[targetIndex];
          next[targetIndex] = next[srcIndex];
          next[srcIndex] = temp;
        }
      }
    } else {
      const existingIndex = next.indexOf(payload.id);
      if (existingIndex !== -1 && existingIndex !== targetIndex) {
        next.splice(existingIndex, 1);
      }
      if (targetIndex >= next.length) {
        next.push(payload.id);
      } else {
        next[targetIndex] = payload.id;
      }
    }

    this.saveCustomRow2(next);
    this.setState({draggedItem: null, dragOverSlotIndex: null, dragOverPool: false});
  }

  handleDragOverPool(e) {
    e.preventDefault();
    try {
      e.dataTransfer.dropEffect = "move";
    } catch {
      // ignore
    }
    if (!this.state.dragOverPool) {
      this.setState({dragOverPool: true, dragOverSlotIndex: null});
    }
  }

  handleDragLeavePool() {
    this.setState({dragOverPool: false});
  }

  handleDropPool(e) {
    e.preventDefault();
    let payload = this.state.draggedItem;
    if (!payload) {
      try {
        payload = JSON.parse(e.dataTransfer.getData("text/plain") || "null");
      } catch {
        payload = null;
      }
    }
    if (payload && payload.source === "row2" && payload.index != null) {
      let next = [...(this.state.customRow2 || DEFAULT_QUICK_ACTIONS_ROW2)];
      if (next.length > 3) {
        next.splice(payload.index, 1);
      } else {
        next[payload.index] = null;
      }
      this.saveCustomRow2(next);
    }
    this.setState({draggedItem: null, dragOverSlotIndex: null, dragOverPool: false});
  }

  handleRemoveSlot(index) {
    let next = [...(this.state.customRow2 || DEFAULT_QUICK_ACTIONS_ROW2)];
    if (next.length > 3) {
      next.splice(index, 1);
    } else {
      next[index] = null;
    }
    this.saveCustomRow2(next);
  }

  handleAddFromPool(id) {
    let next = [...(this.state.customRow2 || DEFAULT_QUICK_ACTIONS_ROW2)];
    let emptyIndex = next.findIndex(item => !item);
    if (emptyIndex !== -1) {
      next[emptyIndex] = id;
    } else {
      next.push(id);
    }
    this.saveCustomRow2(next);
  }

  handleAddMoreSlot() {
    let next = [...(this.state.customRow2 || DEFAULT_QUICK_ACTIONS_ROW2)];
    next.push(null);
    this.setState({customRow2: next});
  }

  renderQuickActionsDndEditor() {
    const {agent} = this.props;
    const {customRow2, dragOverSlotIndex, dragOverPool, draggedItem} = this.state;
    const row2 = customRow2 || DEFAULT_QUICK_ACTIONS_ROW2;
    const available = AVAILABLE_CUSTOM_ACTIONS.filter(act => agent || !act.agentOnly);
    const currentActiveIds = new Set(row2.filter(Boolean));
    const poolItems = available.filter(act => !currentActiveIds.has(act.id));
    const isAllFilled = row2.length >= 3 && row2.every(Boolean);

    return h("div", {className: "sfi-dnd-view", role: "region", "aria-label": "Edit quick actions"},
      h("div", {className: "sfi-dnd-header"},
        h("div", {className: "sfi-dnd-title-group"},
          h("button", {
            type: "button",
            className: "sfi-dnd-back-btn",
            onClick: () => this.setState({customizingQuickActions: false}),
            title: "Back to Command"
          },
          h(Icon, {name: "back", size: 16}),
          h("span", null, "Edit")),
          h("span", {className: "sfi-dnd-count"}, `${currentActiveIds.size} active`)
        ),
        h("button", {
          type: "button",
          className: "sfi-dnd-reset-btn",
          onClick: () => this.resetCustomQuickActions(),
          title: "Reset second row to default"
        }, "Reset")
      ),

      h("div", {className: "sfi-dnd-section"},
        h("h4", {className: "sfi-dnd-section__title"}, "DRAG ICONS TO THIS AREA TO ADD"),

        h("div", {className: "sfi-dnd-grid sfi-dnd-grid--fixed"},
          FIXED_DEFAULT_ACTIONS.map(item =>
            h("div", {key: item.id, className: "sfi-dnd-item is-fixed", title: `${item.label} (Default)`},
              h("div", {className: "sfi-dnd-circle is-fixed"},
                h(Icon, {name: item.icon, size: 20}),
                h("span", {className: "sfi-dnd-circle__lock", title: "Default fixed item"},
                  h(Icon, {name: "lock", size: 10}))
              ),
              h("span", {className: "sfi-dnd-label"}, item.label)
            )
          )
        ),

        h("div", {className: `sfi-dnd-grid sfi-dnd-grid--slots${row2.length > 3 ? " has-extra" : ""}`, style: {marginTop: ".75rem"}},
          row2.map((currentId, slotIndex) => {
            const meta = currentId ? available.find(a => a.id === currentId) : null;
            const isDragOver = dragOverSlotIndex === slotIndex;
            const isDraggingThis = draggedItem?.source === "row2" && draggedItem?.index === slotIndex;

            if (meta) {
              return h("div", {
                key: `slot-${slotIndex}-${meta.id}`,
                className: `sfi-dnd-item sfi-dnd-slot${isDragOver ? " is-drag-over" : ""}${isDraggingThis ? " is-dragging" : ""}`,
                draggable: true,
                onDragStart: e => this.handleDragStart(e, meta.id, "row2", slotIndex),
                onDragEnd: () => this.handleDragEnd(),
                onDragOver: e => this.handleDragOverSlot(e, slotIndex),
                onDragLeave: e => this.handleDragLeaveSlot(e, slotIndex),
                onDrop: e => this.handleDropSlot(e, slotIndex),
                title: `Slot ${slotIndex + 1}: ${meta.label} (Drag to swap or drag down to remove)`
              },
              h("div", {className: "sfi-dnd-circle"},
                meta.icon === "agent" ? h(AgentOrb, {size: "sm"}) : h(Icon, {name: meta.icon, size: 20}),
                h("button", {
                  type: "button",
                  className: "sfi-dnd-circle__btn",
                  title: `Remove ${meta.label}`,
                  onClick: (e) => {
                    e.stopPropagation();
                    this.handleRemoveSlot(slotIndex);
                  }
                }, "−")
              ),
              h("span", {className: "sfi-dnd-label"}, meta.label));
            }

            return h("div", {
              key: `empty-${slotIndex}`,
              className: `sfi-dnd-item sfi-dnd-slot is-empty${isDragOver ? " is-drag-over" : ""}`,
              onDragOver: e => this.handleDragOverSlot(e, slotIndex),
              onDragLeave: e => this.handleDragLeaveSlot(e, slotIndex),
              onDrop: e => this.handleDropSlot(e, slotIndex),
              title: `Slot ${slotIndex + 1}: Empty (Drop icon here to add)`
            },
            h("div", {className: "sfi-dnd-circle is-slot"},
              h("span", {style: {fontSize: "1.2rem", color: "var(--sfir-brand-50, #0284c7)"}}, "+")
            ),
            h("span", {className: "sfi-dnd-label", style: {opacity: 0.6}}, `Slot ${slotIndex + 1}`));
          }),

          isAllFilled && poolItems.length > 0 ? h("div", {
            key: "add-more-btn",
            className: `sfi-dnd-item sfi-dnd-slot is-add-more${dragOverSlotIndex === row2.length ? " is-drag-over" : ""}`,
            onClick: () => this.handleAddMoreSlot(),
            onDragOver: e => this.handleDragOverSlot(e, row2.length),
            onDragLeave: e => this.handleDragLeaveSlot(e, row2.length),
            onDrop: e => this.handleDropSlot(e, row2.length),
            title: "Add more: click or drop an icon here to add another slot"
          },
          h("div", {className: "sfi-dnd-circle is-add-more"},
            h("span", {style: {fontSize: "1.3rem", fontWeight: 700, color: "var(--sfir-brand-40, #0176d3)"}}, "+")
          ),
          h("span", {className: "sfi-dnd-label", style: {fontWeight: 700, color: "var(--sfir-brand-40, #0176d3)"}}, "Add more")) : null
        )
      ),

      h("hr", {className: "sfi-dnd-divider"}),

      h("div", {
        className: `sfi-dnd-section sfi-dnd-section--pool${dragOverPool ? " is-drag-over" : ""}`,
        onDragOver: e => this.handleDragOverPool(e),
        onDragLeave: () => this.handleDragLeavePool(),
        onDrop: e => this.handleDropPool(e)
      },
      h("h4", {className: "sfi-dnd-section__title"}, "DRAG ICONS TO THIS AREA TO REMOVE"),
      h("div", {className: "sfi-dnd-grid sfi-dnd-grid--pool"},
        poolItems.map(item => {
          const isDraggingThis = draggedItem?.source === "pool" && draggedItem?.id === item.id;
          return h("div", {
            key: item.id,
            className: `sfi-dnd-item${isDraggingThis ? " is-dragging" : ""}`,
            draggable: true,
            onDragStart: e => this.handleDragStart(e, item.id, "pool"),
            onDragEnd: () => this.handleDragEnd(),
            onClick: () => this.handleAddFromPool(item.id),
            title: `Drag up or click to add ${item.label}`
          },
          h("div", {className: "sfi-dnd-circle"},
            item.icon === "agent" ? h(AgentOrb, {size: "sm"}) : h(Icon, {name: item.icon, size: 20}),
            h("button", {
              type: "button",
              className: "sfi-dnd-circle__btn sfi-dnd-circle__btn--add",
              title: `Add ${item.label}`,
              onClick: (e) => {
                e.stopPropagation();
                this.handleAddFromPool(item.id);
              }
            }, "+")
          ),
          h("span", {className: "sfi-dnd-label"}, item.label));
        })
      ))
    );
  }

  /** Quick actions: each opens a full feature, aimed at the page that is open. */
  renderQuickActions(context) {
    const {sfHost, linkTarget: target, agent} = this.props;
    const {customRow2} = this.state;
    const tiles = commandTiles(context, {host: sfHost, agent, customRow2});
    return h("section", {className: "sfi-section", "aria-label": "Quick actions"},
      h("div", {className: "sfi-section__head"},
        h("h3", {className: "sfi-section__title"}, "Quick actions"),
        h("button", {
          type: "button",
          className: "sfi-link-btn sfi-customize-btn",
          title: "Customize second row (drag and drop)",
          onClick: () => this.setState({customizingQuickActions: true})
        }, "Customize")),
      h("div", {className: "sfi-tiles-grid sfi-tiles-grid--3"}, tiles.map(tile => {
        const content = [
          h("span", {key: "icon", className: "sfi-tile-action__icon"},
            tile.icon === "agent" ? h(AgentOrb, {size: "xs"}) : h(Icon, {name: tile.icon, size: 16})),
          h("span", {key: "label", className: "sfi-tile-action__label"}, tile.label),
          tile.isNew ? h("span", {key: "new", className: "sfi-tile-action__new", title: "New in Orglyst"}, "NEW") : null
        ];
        return tile.action
          ? h("button", {key: tile.key, type: "button", className: "sfi-tile-action", title: tile.detail, onClick: () => this.act(tile.action)}, ...content)
          : h("a", {key: tile.key, className: "sfi-tile-action", title: tile.detail, href: tile.href, rel: "noopener", target: linkTarget(tile.href, sfHost, target)},
            ...content);
      })));
  }

  /** Command: the actions on the open page, and its dashboard. */
  renderHome() {
    if (this.state.customizingQuickActions) {
      return this.renderQuickActionsDndEditor();
    }
    const context = this.pageContext();
    return h("div", {className: "sfi-home"},
      this.renderQuickActions(context),
      this.renderContext(context));
  }

  renderView() {
    const {view} = this.state;
    const shared = {sfHost: this.props.sfHost,
      sfConn: this.props.sfConn,
      apiVersion: this.props.apiVersion,
      linkTarget: this.props.linkTarget,
      contextUrl: this.props.contextUrl,
      backLabel: this.searchMode() ? "Search" : "Command",
      onBack: () => this.setView(null),
      onAction: action => this.act(action)};
    if (view.kind === "explore") {
      return h(OrgExplorer, {...shared,
        key: JSON.stringify(view.initial || {}),
        initial: view.initial,
        onAnalyzed: this.analyzedComponent});
    }
    if (view.kind === "record360") {
      return h(Record360, {...shared, key: JSON.stringify(view.initial || {}), initial: view.initial, onOpened: this.openedRecord});
    }
    if (view.kind === "object-analysis") {
      return h(ObjectAnalysis, {...shared, key: JSON.stringify(view.initial || {}), initial: view.initial, onAnalyzed: this.analyzedObject});
    }
    return h(InvestigationCenter, {...shared,
      key: JSON.stringify(view.initial || {}),
      initial: view.initial,
      onAnalyzed: this.rememberAnalyzed,
      onExplore: component => this.act({type: "explore", component})});
  }

  render() {
    const {query, active, view, preview} = this.state;
    if (view && this.props.isPopupExpanded !== false) return h("div", {className: "sfi-command", ref: this.setRoot}, preview ? this.renderPreview(preview) : this.renderView());
    if (!this.searchMode()) return h("div", {className: "sfi-command", ref: this.setRoot}, preview ? this.renderPreview(preview) : this.renderHome());
    return h("div", {className: "sfi-command", ref: this.setRoot},
      h("div", {className: "sfi-search"},
        h(Icon, {name: "search", size: 17, className: "sfi-search__icon"}),
        h("input", {ref: element => { this.input = element; },
          type: "search",
          className: "sfi-search__input",
          placeholder: "Search for data or metadata",
          "aria-label": "Search Salesforce or ask a question",
          title: "Records, users, objects, fields, flows, Apex, permissions, metadata, or a question",
          role: "combobox",
          "aria-expanded": query.trim() ? "true" : "false",
          "aria-controls": "sfi-command-results",
          "aria-activedescendant": active >= 0 ? `sfi-result-${active}` : undefined,
          autoComplete: "off",
          spellCheck: "false",
          value: query,
          onChange: this.onQuery,
          onKeyDown: this.onKeyDown})),
      preview ? this.renderPreview(preview) : (query.trim() ? this.renderResults() : h("div", {className: "sfi-home"}, this.renderRecent())));
  }

  renderPreview(preview) {
    return h(RecordPreview, {sfHost: this.props.sfHost,
      sfConn: this.props.sfConn,
      apiVersion: this.props.apiVersion,
      linkTarget: this.props.linkTarget,
      subject: preview,
      pinned: this.isPinned(`record:${preview.recordId}`),
      onTogglePin: this.togglePin,
      onAction: action => this.act(action),
      onClose: () => this.setState({preview: null})});
  }
}
