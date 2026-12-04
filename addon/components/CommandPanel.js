/* global React */
/* eslint-disable react/prop-types -- React 15 here ships without the PropTypes package (same as other components). */
/**
 * Search and Command: find it, navigate to it, start on it.
 *
 * One engine behind two tabs (the "mode" prop). Search is the universal box
 * (the Universal Finder): filters narrow it to one kind of result and search it
 * deeper; every group says what it searched; every result copies its Id or API
 * name; and a search that finds nothing says why (the search index, sharing,
 * access, the term), never that the thing does not exist. Empty, it shows
 * Recent (viewed, analyzed, changed, pinned). Command is the
 * Quick actions (each opens a full feature on the open page: Record 360,
 * Impact Explorer, Object & impact, access, dependencies, record compare,
 * Metadata 360) and the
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
  describeContext, isQuestion, MONITOR_FOCUS, commandTiles
} from "../shared/command-catalog.js";
import {SEARCH_FILTERS, searchFilter} from "../shared/command-search-service.js";
import {PAGE_KINDS, detectPageContext} from "../shared/page-context.js";
import {servicesFor, monitorFor, sessionState, localList} from "./popup-services.js";
import {allUtilities} from "../shared/utility-catalog.js";
import {copyToClipboard} from "../utils.js";
import {Icon, AgentOrb} from "./PopupIcons.js";
import ThisPagePanel from "./ThisPagePanel.js";
import RecordPreview from "./RecordPreview.js";
import OrgExplorer from "./OrgExplorer.js";
import InvestigationCenter from "./InvestigationCenter.js";
import Record360 from "./Record360.js";
import ObjectAnalysis from "./ObjectAnalysis.js";
import ImpactExplorer from "./ImpactExplorer.js";

const h = React.createElement;
const SEARCH_DELAY_MS = 300;
const FIELD_WORDS = /^(?:fields?|columns?)$/i;
const AUTOMATION_WORDS = /^(?:flows?|automations?|triggers?|process(?:es)?)$/i;
const SALESFORCE_ID = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;
const COPIED_MS = 1600;
/** A diagnosis check's mark: what was checked and found fine, found, worth knowing, or not checked. */
const CHECK_MARKS = Object.freeze({ok: "✓", found: "✓", info: "i", warn: "!"});
const ENTITY_GROUPS = [RESULT_GROUPS.RECORDS, RESULT_GROUPS.USERS, RESULT_GROUPS.OBJECTS, RESULT_GROUPS.FIELDS, RESULT_GROUPS.FLOWS,
  RESULT_GROUPS.CODE, RESULT_GROUPS.PERMISSIONS, RESULT_GROUPS.METADATA];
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

function plural(count, one, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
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
      // All, or one kind of result (Records, Code...), searched deeper.
      filter: searchFilter(sessionState.get("searchFilter", "all")).id,
      remote: {},
      // The term and filter the Salesforce groups in `remote` belong to, and the groups not searched for them.
      remoteTerm: null,
      remoteFilter: null,
      skipped: [],
      // Why the last search found nothing: {term, filter, checks, loading}.
      diagnosis: null,
      coverageOpen: false,
      // The copy button that just copied (`item key|label`), and what screen readers hear.
      copied: null,
      announce: "",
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
      changed: null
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
    clearTimeout(this.copiedTimer);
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
    // A new search starts at All; a filter stays while the term is being refined.
    const filter = query.trim() ? this.state.filter : "all";
    this.setState({query, active: -1, filter});
    sessionState.set("commandQuery", query);
    sessionState.set("searchFilter", filter);
    this.scheduleSearch(query, SEARCH_DELAY_MS, filter);
  };

  /** Shows (and searches deeper) one kind of result, or all of them again. */
  setFilter(id) {
    const filter = searchFilter(id).id;
    if (filter === this.state.filter) return;
    sessionState.set("searchFilter", filter);
    this.setState({filter, active: -1, coverageOpen: false});
    this.scheduleSearch(this.state.query, 0, filter);
    this.input?.focus();
  }

  scheduleSearch(query, delay, filter = this.state.filter) {
    clearTimeout(this.timer);
    this.controller?.abort();
    const term = query.trim();
    if (!term || !this.props.isPopupExpanded) {
      this.setState({remote: {}, remoteTerm: null, remoteFilter: null, skipped: [], diagnosis: null});
      return;
    }
    this.timer = setTimeout(() => this.search(term, filter), delay);
  }

  async search(term, filter = this.state.filter) {
    const {sfHost, sfConn, apiVersion} = this.props;
    this.controller = new AbortController();
    const signal = this.controller.signal;
    const context = this.pageContext();
    try {
      const {command} = await servicesFor(sfHost, sfConn, apiVersion);
      if (signal.aborted) return;
      const planned = command.plan(term, context, {filter}).map(([group]) => group);
      this.setState({remote: Object.fromEntries(planned.map(group => [group, {loading: true, items: [], error: null, coverage: null}])),
        remoteTerm: term,
        remoteFilter: filter,
        skipped: command.skipped(term, context, {filter}),
        diagnosis: null,
        coverageOpen: false});
      const results = await command.search(term, {context,
        filter,
        signal,
        onGroup: (group, {items, error, coverage}) => {
          if (this.mounted && !signal.aborted) this.setState(state => ({remote: {...state.remote, [group]: {loading: false, items, error, coverage}}}));
        }});
      if (this.mounted && !signal.aborted && this.foundNothing(this.groups())) await this.diagnose(command, term, filter, results, signal);
    } catch (error) {
      if (this.mounted && !signal.aborted) {
        this.setState({remote: {[RESULT_GROUPS.RECORDS]: {loading: false, items: [], error, coverage: null}}, remoteTerm: term, remoteFilter: filter});
      }
    }
  }

  /** Nothing found: the checks that say why stream in under "No results found". */
  async diagnose(command, term, filter, results, signal) {
    const current = state => state.diagnosis?.term === term && state.diagnosis?.filter === filter;
    this.setState({diagnosis: {term, filter, checks: [], loading: true}});
    try {
      await command.diagnose(term, {filter,
        results,
        signal,
        onCheck: check => {
          if (this.mounted && !signal.aborted) {
            this.setState(state => (current(state) ? {diagnosis: {...state.diagnosis, checks: [...state.diagnosis.checks, check]}} : null));
          }
        }});
    } catch {
      // The checks are extra evidence: what was found (nothing) and what was searched still stand.
    }
    if (this.mounted && !signal.aborted) this.setState(state => (current(state) ? {diagnosis: {...state.diagnosis, loading: false}} : null));
  }

  /** An Id names one thing: it is looked up whatever the filter, so the filters do not apply. */
  isIdQuery() {
    return SALESFORCE_ID.test(this.state.query.trim());
  }

  /**
   * Every result for the current query, grouped and ordered (questions put answers first; "fields"
   * or "flows" put this page's first). Results sit in their own group (an Id found in Records may
   * be a piece of code); a searched group keeps its loading state, error and coverage. Under a
   * filter, only its groups.
   */
  groups({filtered = true} = {}) {
    const {query, remote, recent, analyzed, filter} = this.state;
    const {sfHost, setupLinks, agentUrl, agent} = this.props;
    const context = this.pageContext();
    const local = [...contextResults(query, {context, host: sfHost}), ...routeQuestion(query, {context, host: sfHost, agentUrl, agent}),
      ...localResults(query, {host: sfHost, setupLinks, toolLinks: this.toolLinks()}), ...recentResults(query, [...recent, ...analyzed])];
    const byGroup = new Map();
    const entry = group => {
      if (!byGroup.has(group)) byGroup.set(group, {items: [], loading: false, error: null, coverage: null});
      return byGroup.get(group);
    };
    for (const item of local) entry(item.group).items.push(item);
    for (const [group, value] of Object.entries(remote)) {
      Object.assign(entry(group), {loading: value.loading, error: value.error, coverage: value.coverage || null});
      for (const item of value.items) entry(item.group || group).items.push(item);
    }
    let order = isQuestion(query) ? QUESTION_ORDER : NAME_ORDER;
    const term = query.trim();
    const focus = FIELD_WORDS.test(term) ? RESULT_GROUPS.FIELDS : (AUTOMATION_WORDS.test(term) ? RESULT_GROUPS.FLOWS : null);
    if (focus && context.kind !== PAGE_KINDS.HOME) order = [RESULT_GROUPS.CONTEXT, focus, ...order.filter(group => group !== RESULT_GROUPS.CONTEXT && group !== focus)];
    const wanted = filtered && !this.isIdQuery() ? searchFilter(filter).groups : null;
    return order.filter(group => byGroup.has(group) && (!wanted || wanted.includes(group))).map(group => ({group, ...byGroup.get(group)}))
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
      clearTimeout(this.timer);
      this.controller?.abort();
      this.setState({query: "", remote: {}, remoteTerm: null, remoteFilter: null, skipped: [], diagnosis: null, active: -1, filter: "all"});
      sessionState.set("commandQuery", "");
      sessionState.set("searchFilter", "all");
    }
  };

  /** Copies a result's Id or API name; the button says "Copied" for a moment, and screen readers hear it. */
  copy(item, alt) {
    copyToClipboard(alt.copy);
    clearTimeout(this.copiedTimer);
    this.setState({copied: `${item.key}|${alt.label}`, announce: `${alt.label.replace(/^Copy /, "")} copied: ${alt.copy}`});
    this.copiedTimer = setTimeout(() => {
      if (this.mounted) this.setState({copied: null});
    }, COPIED_MS);
  }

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
    } else if (action.type === "impact") {
      this.setView({kind: "impact", initial: {subject: action.subject?.type && action.subject?.q ? {type: action.subject.type, q: action.subject.q} : null}});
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

  /** A change analyzed in Impact Explorer: Recent > Analyzed, and Command returns to it. */
  analyzedImpact = report => {
    const {subject, risk} = report;
    this.rememberAnalyzed({key: `impact:${subject.key}`,
      group: "Impact Explorer",
      label: subject.apiName,
      detail: `Change risk: ${risk.incomplete ? "at least " : ""}${risk.level}`,
      action: {type: "impact", subject: {type: subject.type, q: subject.q}}});
    if (this.state.view?.kind === "impact") sessionState.set(this.viewKey(), {kind: "impact", initial: {subject: {type: subject.type, q: subject.q}}});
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

  /** A result row. `index`: its place in the keyboard list (none for rows outside it, like a diagnosis's finds). */
  renderItem(item, index = null) {
    const {sfHost} = this.props;
    const listed = index != null;
    const active = listed && index === this.state.active;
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
    // Components open in Org Explorer 360 first; then preview, tools or another feature on the same subject; then copy its Id or name.
    const alts = [...(item.explore ? [{label: "Explore", action: {type: "explore", component: item.explore}}] : []), ...[].concat(item.alt || []),
      ...(item.copy || []).filter(copy => copy.value).map(copy => ({label: copy.label, copy: copy.value}))];
    const pinnable = Boolean(item.href || item.action?.type === "tool" || item.action?.type === "preview" || item.action?.type === "explore");
    const pinned = this.isPinned(item.key);
    return h("li", {key: item.key,
      className: `sfi-result${active ? " is-active" : ""}`,
      ...(listed ? {id: `sfi-result-${index}`, role: "option", "aria-selected": active ? "true" : "false"} : {})},
    main,
    pinnable && ![RESULT_GROUPS.AGENT, RESULT_GROUPS.EXPLORE].includes(item.group) ? h("button", {type: "button",
      className: `sfi-pin${pinned ? " is-pinned" : ""}`,
      "aria-pressed": pinned ? "true" : "false",
      title: pinned ? "Unpin" : "Pin to Command",
      "aria-label": `${pinned ? "Unpin" : "Pin"} ${item.label}`,
      onClick: () => this.togglePin(item)}, pinned ? "★" : "☆") : null,
    alts.length ? h("div", {className: "sfi-result__alts"}, alts.map(alt => this.renderAlt(item, alt))) : null);
  }

  /** A result's secondary action: another feature on it, a link, or a copy button. */
  renderAlt(item, alt) {
    if (alt.copy) return this.renderCopy(item, alt);
    if (alt.action) {
      return h("button", {key: alt.label,
        type: "button",
        className: `sfi-result__alt${alt.label === "Explore" ? " sfi-result__alt--explore" : ""}`,
        title: `${alt.label}: ${item.label}`,
        onClick: () => {
          this.remember(item);
          this.act(alt.action);
        }}, alt.label);
    }
    return alt.href ? h("a", {key: alt.label,
      className: "sfi-result__alt",
      href: alt.href,
      target: linkTarget(alt.href, this.props.sfHost, this.props.linkTarget),
      rel: "noopener",
      onClick: () => this.remember(item)}, alt.label) : null;
  }

  renderCopy(item, alt) {
    const copied = this.state.copied === `${item.key}|${alt.label}`;
    return h("button", {key: alt.label,
      type: "button",
      className: `sfi-result__alt sfi-result__alt--copy${copied ? " is-copied" : ""}`,
      title: `${alt.label}: ${alt.copy}`,
      "aria-label": `${alt.label} of ${item.label}`,
      onClick: () => this.copy(item, alt)}, copied ? "Copied ✓" : alt.label);
  }

  /** How many results a filter shows; null while its groups are searching or when they were not searched under this filter. */
  filterCount(filter, groups) {
    const {remote, remoteFilter} = this.state;
    const searchedHere = remoteFilter === "all" || remoteFilter === filter.id;
    if (!searchedHere) return null;
    const mine = filter.groups ? groups.filter(group => filter.groups.includes(group.group)) : groups;
    if (mine.some(group => group.loading)) return null;
    const asked = filter.groups ? filter.groups.some(group => remote[group]) : Object.keys(remote).length > 0;
    const count = mine.reduce((sum, group) => sum + group.items.filter(item => !item.fallback).length, 0);
    if (!asked && !count) return null;
    return `${count}${mine.some(group => group.coverage?.more) ? "+" : ""}`;
  }

  renderFilters() {
    const {filter} = this.state;
    const groups = this.groups({filtered: false});
    return h("div", {className: "sfi-filters", role: "group", "aria-label": "Show only"}, SEARCH_FILTERS.map(item => {
      const count = this.filterCount(item, groups);
      const active = item.id === filter;
      return h("button", {key: item.id,
        type: "button",
        className: `sfi-filter${active ? " is-active" : ""}`,
        "aria-pressed": active ? "true" : "false",
        title: item.groups ? `Only ${item.label.toLowerCase()}, searched deeper` : "Every kind of result",
        onClick: () => this.setFilter(item.id)},
      item.label,
      count != null ? h("span", {className: "sfi-filter__count", "aria-label": `${count} results`}, count) : null);
    }));
  }

  /** The filter that shows a group (for "More …"). */
  filterFor(group) {
    return SEARCH_FILTERS.find(filter => filter.groups?.includes(group)) || null;
  }

  renderResults() {
    const groups = this.groups();
    let index = 0;
    if (!this.props.isPopupExpanded) return h("p", {className: "sfi-empty"}, "Open the popup on a Salesforce page to search.");
    const term = this.state.query.trim();
    const deep = this.state.filter !== "all";
    const filters = this.isIdQuery() ? null : this.renderFilters();
    if (this.foundNothing(groups)) {
      // Salesforce has not been asked yet (the pause after typing, or a new filter): not a "no results" yet.
      if (this.state.remoteTerm !== term || this.state.remoteFilter !== this.state.filter) {
        return h("div", null, filters, h("p", {className: "sfi-loading", role: "status"}, "Searching…"));
      }
      // Every search has answered and none found anything: say so, say why, and offer the Investigation Center.
      return h("div", null, filters,
        this.renderNoResults(groups.flatMap(group => group.items).filter(item => item.fallback)),
        this.renderCoverage());
    }
    return h("div", null, filters,
      h("div", {className: "sfi-results", id: "sfi-command-results", role: "listbox", "aria-label": "Command results"},
        groups.map(group => {
          const more = group.coverage?.more;
          const filter = this.filterFor(group.group);
          return h("section", {key: group.group, className: "sfi-group", "aria-label": group.group},
            h("h3", {className: "sfi-group__title"}, group.group,
              group.loading ? h("span", {className: "sfi-group__status", role: "status"}, "Searching…")
              : (group.coverage?.summary ? h("span", {className: "sfi-group__meta", title: group.coverage.scope}, group.coverage.summary) : null)),
            group.error ? h("p", {className: "sfi-group__error"}, `Unavailable: ${group.error.message}`) : null,
            group.items.length ? h("ul", {className: "sfi-group__list"}, group.items.map(item => this.renderItem(item, index++))) : null,
            more && !deep && filter ? h("button", {type: "button", className: "sfi-group__more", onClick: () => this.setFilter(filter.id)},
              `More ${filter.label.toLowerCase()} ›`) : null,
            more && deep ? h("p", {className: "sfi-group__note"}, `Showing the first ${group.items.filter(item => !item.fallback).length}. Add a word to narrow it down.`)
            : null);
        })),
      this.renderCoverage());
  }

  /** What was searched: each source's scope and caveats, and what was not searched and why. Folded by default. */
  renderCoverage() {
    const {remote, skipped, coverageOpen} = this.state;
    const searched = [...NAME_ORDER].filter(group => remote[group] && !remote[group].loading).map(group => ({group, ...remote[group]}));
    if (!searched.length && !skipped.length) return null;
    const failed = searched.filter(group => group.error).length;
    return h("section", {className: `sfi-coverage${coverageOpen ? " is-open" : ""}`, "aria-label": "What was searched"},
      h("button", {type: "button",
        className: "sfi-coverage__toggle",
        "aria-expanded": coverageOpen ? "true" : "false",
        onClick: () => this.setState({coverageOpen: !coverageOpen})},
      h(Icon, {name: "chevron", size: 11, className: `sfi-disclosure__chevron${coverageOpen ? " is-open" : ""}`}),
      h("span", {className: "sfi-coverage__title"}, "What was searched"),
      h("span", {className: "sfi-coverage__meta"}, [`${plural(searched.length - failed, "source")}`, failed ? `${failed} unavailable` : null,
        skipped.length ? `${skipped.length} not searched` : null].filter(Boolean).join(" · "))),
      coverageOpen ? h("div", {className: "sfi-coverage__body"},
        h("p", {className: "sfi-coverage__lead"}, "Only what your Salesforce access lets you see: a record or component you can't see is never listed."),
        h("ul", {className: "sfi-coverage__list"},
          searched.map(group => h("li", {key: group.group, className: group.error ? "is-failed" : ""},
            h("strong", null, group.group),
            group.error ? h("span", null, `Not searched: ${group.error.message}`) : h("span", null, group.coverage?.scope || "Searched."),
            (group.coverage?.notes || []).map(note => h("span", {key: note, className: "sfi-coverage__note"}, note)))),
          skipped.map(item => h("li", {key: `skipped:${item.group}`, className: "is-skipped"},
            h("strong", null, item.group),
            h("span", null, `Not searched${item.reason ? `: ${item.reason}` : ""}.`))))) : null);
  }

  /**
   * Nothing found: said as "not found in what you can see", with the checks that say why (the
   * search index, sharing, access, the term), then the Investigation Center with the search as its question.
   */
  renderNoResults(fallbacks = []) {
    const term = this.state.query.trim();
    const {diagnosis} = this.state;
    const current = diagnosis?.term === term ? diagnosis : null;
    const checks = current?.checks || [];
    const found = checks.some(check => check.status === "found");
    return h("section", {className: "sfi-no-results", "aria-label": "No results"},
      h("span", {className: "sfi-no-results__icon", "aria-hidden": "true"}, h(Icon, {name: "search", size: 22})),
      h("div", {role: "status", className: "sfi-no-results__head"},
        h("h3", {className: "sfi-no-results__title"}, found ? "Found outside search" : "No results found"),
        h("p", {className: "sfi-no-results__text"}, found ? `Search found nothing for “${term}”, but reading the records directly did.`
        : `Nothing matches “${term}” in what you can see in this org.`)),
      current ? h("div", {className: "sfi-checks"},
        h("h4", {className: "sfi-checks__title"}, "What Orglyst checked",
          current.loading ? h("span", {className: "sfi-group__status"}, "Checking…") : null),
        h("ul", {className: "sfi-checks__list", "aria-label": "What Orglyst checked"}, checks.map(check => h("li", {key: check.id,
          className: `sfi-check sfi-check--${check.status}`},
        h("span", {className: "sfi-check__mark", "aria-hidden": "true"}, CHECK_MARKS[check.status] || "i"),
        h("div", {className: "sfi-check__body"},
          h("strong", {className: "sfi-check__title"}, check.title),
          check.text ? h("span", {className: "sfi-check__text"}, check.text) : null,
          check.items?.length ? h("ul", {className: "sfi-group__list sfi-check__items"}, check.items.map(item => this.renderItem(item))) : null,
          this.renderCheckAction(check.action)))))) : null,
      h("button", {type: "button",
        className: "sfi-action sfi-action--primary sfi-no-results__action",
        onClick: () => this.act({type: "investigate", question: `Where is "${term}" used in this org?`, run: false})},
      h(Icon, {name: "investigate", size: 14}), "Investigate it in the Investigation Center"),
      h("p", {className: "sfi-no-results__hint"}, "The Investigation Center checks metadata, dependencies and access, and keeps the answer."),
      fallbacks.map(item => h("a", {key: item.key,
        className: "sfi-no-results__more",
        href: item.href,
        rel: "noopener",
        target: linkTarget(item.href, this.props.sfHost, this.props.linkTarget)}, `Or ${item.label.charAt(0).toLowerCase()}${item.label.slice(1)}`)));
  }

  renderCheckAction(action) {
    if (!action) return null;
    if (action.type === "filter") {
      return h("button", {type: "button", className: "sfi-link-button sfi-check__action", onClick: () => this.setFilter(action.filter)}, action.label);
    }
    return action.href ? h("a", {className: "sfi-check__action",
      href: action.href,
      rel: "noopener",
      target: linkTarget(action.href, this.props.sfHost, this.props.linkTarget)}, action.label) : null;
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

  /** Quick actions: each opens a full feature, aimed at the page that is open. */
  renderQuickActions(context) {
    const {sfHost, linkTarget: target, agent} = this.props;
    const tiles = commandTiles(context, {host: sfHost, agent});
    return h("section", {className: "sfi-section", "aria-label": "Quick actions"},
      h("h3", {className: "sfi-section__title"}, "Quick actions"),
      h("div", {className: `sfi-tiles-grid${tiles.length % 4 ? " sfi-tiles-grid--3" : ""}`}, tiles.map(tile => {
        const content = [h("span", {key: "icon", className: "sfi-tile-action__icon"},
          tile.icon === "agent" ? h(AgentOrb, {size: "xs"}) : h(Icon, {name: tile.icon, size: 16})),
        h("span", {key: "label", className: "sfi-tile-action__label"}, tile.label),
        tile.isNew ? h("span", {key: "new", className: "sfi-tile-action__new", title: "New in Orglyst"}, "NEW") : null];
        return tile.action
          ? h("button", {key: tile.key, type: "button", className: "sfi-tile-action", title: tile.detail, onClick: () => this.act(tile.action)}, ...content)
          : h("a", {key: tile.key, className: "sfi-tile-action", title: tile.detail, href: tile.href, rel: "noopener", target: linkTarget(tile.href, sfHost, target)},
            ...content);
      })));
  }

  /** Command: the actions on the open page, and its dashboard. */
  renderHome() {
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
    if (view.kind === "impact") {
      return h(ImpactExplorer, {...shared,
        key: JSON.stringify(view.initial || {}),
        initial: view.initial,
        recent: this.state.analyzed.filter(item => item.group === "Impact Explorer"),
        onAnalyzed: this.analyzedImpact});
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
          title: "Records, users, objects, fields, flows, code, permissions, metadata, an Id, or a question",
          role: "combobox",
          "aria-expanded": query.trim() ? "true" : "false",
          "aria-controls": "sfi-command-results",
          "aria-activedescendant": active >= 0 ? `sfi-result-${active}` : undefined,
          autoComplete: "off",
          spellCheck: "false",
          value: query,
          onChange: this.onQuery,
          onKeyDown: this.onKeyDown})),
      preview ? this.renderPreview(preview) : (query.trim() ? this.renderResults() : h("div", {className: "sfi-home"}, this.renderRecent())),
      h("p", {className: "sfi-sr-only", "aria-live": "polite"}, this.state.announce));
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
