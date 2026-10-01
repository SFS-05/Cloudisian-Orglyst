/* global React */
/* eslint-disable react/prop-types -- React 15 here ships without the PropTypes package (same as other components). */
/**
 * Command: find anything, or do anything, from one search box.
 *
 * Empty, it is the product home: what is open, quick actions for it, pinned
 * and recent items, and the way into Intelligence, Monitor and the Agent.
 * Typing shows instant results (routing, tools, Setup pages), then Salesforce
 * groups as each one arrives. Every result opens an existing feature; records
 * also preview in place, with a confirmed quick edit.
 */
import {
  RESULT_GROUPS, routeQuestion, quickActions, contextResults, localResults, rememberRecent, describeContext, isQuestion
} from "../shared/command-catalog.js";
import {PAGE_KINDS, detectPageContext} from "../shared/page-context.js";
import {servicesFor, sessionState, localList} from "./popup-services.js";
import {Icon, AgentOrb} from "./PopupIcons.js";
import ThisPagePanel from "./ThisPagePanel.js";
import RecordPreview from "./RecordPreview.js";



const h = React.createElement;
const SEARCH_DELAY_MS = 300;
const IS_MAC = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || "");
const GROUP_ORDER = [RESULT_GROUPS.CONTEXT, RESULT_GROUPS.INTELLIGENCE, "Monitor", RESULT_GROUPS.RECORDS, RESULT_GROUPS.USERS,
  RESULT_GROUPS.OBJECTS, RESULT_GROUPS.FIELDS, RESULT_GROUPS.FLOWS, RESULT_GROUPS.APEX, RESULT_GROUPS.PERMISSIONS, RESULT_GROUPS.METADATA,
  RESULT_GROUPS.SETUP, RESULT_GROUPS.TOOLS, RESULT_GROUPS.AGENT];

/** Where a result link opens: the extension and the org in this tab (as configured), anything else in a new tab. */
function linkTarget(href, sfHost, target) {
  return /^https?:/i.test(href) && !href.startsWith(`https://${sfHost}/`) ? "_blank" : target;
}

export default class CommandPanel extends React.PureComponent {
  constructor(props) {
    super(props);
    this.recentKey = `${props.sfHost}_commandRecent`;
    this.pinsKey = `${props.sfHost}_commandPins`;
    this.state = {
      query: sessionState.get("commandQuery", ""),
      remote: {},
      active: -1,
      recent: localList.get(this.recentKey),
      pins: localList.get(this.pinsKey),
      preview: null,
      contextOpen: null
    };
    this.timer = null;
    this.controller = null;
    this.mounted = false;
    this.input = null;
  }

  componentDidMount() {
    this.mounted = true;
    if (this.state.query) this.scheduleSearch(this.state.query, 0);
    if (this.props.focusToken) this.focus();
  }

  componentDidUpdate(prevProps) {
    if (prevProps.focusToken !== this.props.focusToken) this.focus();
    if (prevProps.contextUrl !== this.props.contextUrl && this.state.query) this.scheduleSearch(this.state.query, 0);
  }

  componentWillUnmount() {
    this.mounted = false;
    clearTimeout(this.timer);
    this.controller?.abort();
  }

  focus() {
    this.input?.focus();
    this.input?.select();
  }

  pageContext() {
    return detectPageContext(this.props.contextUrl || "");
  }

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
      this.setState({remote: Object.fromEntries(planned.map(group => [group, {loading: true, items: [], error: null}]))});
      await command.search(term, {context: this.pageContext(),
        signal,
        onGroup: (group, {items, error}) => {
          if (this.mounted && !signal.aborted) this.setState(state => ({remote: {...state.remote, [group]: {loading: false, items, error}}}));
        }});
    } catch (error) {
      if (this.mounted && !signal.aborted) this.setState({remote: {[RESULT_GROUPS.RECORDS]: {loading: false, items: [], error}}});
    }
  }

  /** Every result for the current query, grouped and ordered (questions put answers first). */
  groups() {
    const {query, remote} = this.state;
    const {sfHost, setupLinks, agentUrl} = this.props;
    const context = this.pageContext();
    const local = [...contextResults(query, {context, host: sfHost}), ...routeQuestion(query, {context, host: sfHost, agentUrl}),
      ...localResults(query, {host: sfHost, setupLinks})];
    const byGroup = new Map();
    for (const item of local) byGroup.set(item.group, {items: [...(byGroup.get(item.group)?.items || []), item], loading: false, error: null});
    for (const [group, value] of Object.entries(remote)) {
      const existing = byGroup.get(group);
      byGroup.set(group, {items: [...(existing?.items || []), ...value.items], loading: value.loading, error: value.error});
    }
    const order = isQuestion(query) ? GROUP_ORDER : GROUP_ORDER.filter(group => group !== RESULT_GROUPS.INTELLIGENCE)
      .flatMap(group => (group === RESULT_GROUPS.SETUP ? [RESULT_GROUPS.INTELLIGENCE, group] : [group]));
    return order.filter(group => byGroup.has(group)).map(group => ({group, ...byGroup.get(group)}))
      .filter(group => group.items.length || group.loading || group.error);
  }

  onKeyDown = event => {
    // Typing here must never trigger the popup's single-key shortcuts.
    event.stopPropagation();
    const items = this.groups().flatMap(group => group.items);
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

  /** Record previews open here; every other action goes to the popup's navigation. */
  act(action) {
    if (action.type === "preview") this.setState({preview: {recordId: action.recordId, objectApiName: action.objectApiName || null}});
    else this.props.onAction(action);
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
    const recent = rememberRecent(this.state.recent, item);
    localList.set(this.recentKey, recent);
    this.setState({recent});
  }

  isPinned(key) {
    return this.state.pins.some(pin => pin.key === key);
  }

  togglePin = item => {
    const pinned = this.isPinned(item.key);
    const pins = pinned ? this.state.pins.filter(pin => pin.key !== item.key) : rememberRecent(this.state.pins, item);
    localList.set(this.pinsKey, pins);
    this.setState({pins});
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
    const alts = [].concat(item.alt || []);
    const pinnable = Boolean(item.href || item.action?.type === "tool" || item.action?.type === "preview");
    const pinned = this.isPinned(item.key);
    return h("li", {key: item.key,
      className: `sfi-result${active ? " is-active" : ""}`,
      id: `sfi-result-${index}`,
      role: "option",
      "aria-selected": active ? "true" : "false"},
    main,
    pinnable && item.group !== RESULT_GROUPS.AGENT ? h("button", {type: "button",
      className: `sfi-pin${pinned ? " is-pinned" : ""}`,
      "aria-pressed": pinned ? "true" : "false",
      title: pinned ? "Unpin" : "Pin to Command",
      "aria-label": `${pinned ? "Unpin" : "Pin"} ${item.label}`,
      onClick: () => this.togglePin(item)}, pinned ? "★" : "☆") : null,
    // Secondary links: preview, a tools view (record / user tools) or another feature on the same subject.
    alts.length ? h("div", {className: "sfi-result__alts"}, alts.map(alt => (alt.action
      ? h("button", {key: alt.label,
        type: "button",
        className: "sfi-result__alt",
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
    if (!groups.length) {
      return h("p", {className: "sfi-empty"}, this.props.isPopupExpanded ? "No matches yet. Try a name, an API name, or a question."
        : "Open the popup on a Salesforce page to search.");
    }
    return h("div", {className: "sfi-results", id: "sfi-command-results", role: "listbox", "aria-label": "Command results"},
      groups.map(group => h("section", {key: group.group, className: "sfi-group", "aria-label": group.group},
        h("h3", {className: "sfi-group__title"}, group.group,
          group.loading ? h("span", {className: "sfi-group__status", role: "status"}, "Searching…") : null),
        group.error ? h("p", {className: "sfi-group__error"}, `Unavailable: ${group.error.message}`) : null,
        group.items.length ? h("ul", {className: "sfi-group__list"}, group.items.map(item => this.renderItem(item, index++))) : null)));
  }

  renderHome() {
    const {sfHost, sfConn, apiVersion, linkTarget: target, contextUrl, isPopupExpanded, agentUrl} = this.props;
    const context = this.pageContext();
    const onPage = context.kind !== PAGE_KINDS.HOME;
    const contextOpen = this.state.contextOpen ?? onPage;
    const actions = quickActions(context, {host: sfHost, agentUrl});
    const recent = this.state.recent.filter(item => !this.isPinned(item.key)).slice(0, 5);
    const pins = this.state.pins;
    const entry = item => (item.action ? h("button", {type: "button", onClick: () => this.open(item)}, item.label)
      : h("a", {href: item.href, rel: "noopener", target: linkTarget(item.href, sfHost, target), onClick: () => this.remember(item)}, item.label));
    return h("div", {className: "sfi-home"},
      h("section", {className: "sfi-card sfi-context"},
        h("button", {type: "button",
          className: "sfi-disclosure",
          "aria-expanded": contextOpen ? "true" : "false",
          onClick: () => this.setState({contextOpen: !contextOpen})},
        h(Icon, {name: "chevron", size: 12, className: `sfi-disclosure__chevron${contextOpen ? " is-open" : ""}`}),
        h("span", {className: "sfi-disclosure__title"}, onPage ? "On this page" : "Your access"),
        h("span", {className: "sfi-disclosure__meta"}, onPage ? describeContext(context) : "Permissions and records you own")),
        contextOpen && isPopupExpanded ? h(ThisPagePanel, {sfHost, sfConn, apiVersion, linkTarget: target, contextUrl: contextUrl || ""}) : null),
      actions.length ? h("section", {className: "sfi-section", "aria-label": "Quick actions"},
        h("h3", {className: "sfi-section__title"}, "Quick actions"),
        h("div", {className: "sfi-actions"}, actions.map(action => (action.action
          ? h("button", {key: action.key, type: "button", className: "sfi-action", title: action.detail, onClick: () => this.open(action)}, action.label)
          : h("a", {key: action.key,
            className: "sfi-action",
            title: action.detail,
            href: action.href,
            rel: "noopener",
            target: linkTarget(action.href, sfHost, target),
            onClick: () => this.remember(action)}, action.label))))) : null,
      pins.length ? h("section", {className: "sfi-section", "aria-label": "Pinned"},
        h("h3", {className: "sfi-section__title"}, "Pinned"),
        h("ul", {className: "sfi-recent"}, pins.map(item => h("li", {key: item.key}, entry(item), item.group ? h("span", null, item.group) : null,
          h("button", {type: "button",
            className: "sfi-pin is-pinned",
            "aria-label": `Unpin ${item.label}`,
            title: "Unpin",
            onClick: () => this.togglePin(item)}, "★"))))) : null,
      recent.length ? h("section", {className: "sfi-section", "aria-label": "Recent"},
        h("h3", {className: "sfi-section__title"}, "Recent"),
        h("ul", {className: "sfi-recent"}, recent.map(item => h("li", {key: item.key}, entry(item), item.group ? h("span", null, item.group) : null)))) : null,
      h("section", {className: "sfi-jump", "aria-label": "Sections"},
        h("button", {type: "button", onClick: () => this.props.onSection("intelligence")}, h(Icon, {name: "intelligence", size: 14}),
          h("span", null, "Intelligence")),
        h("button", {type: "button", onClick: () => this.props.onSection("monitor")}, h(Icon, {name: "monitor", size: 14}),
          h("span", null, this.props.monitorSummary || "What changed")),
        h("button", {type: "button", className: "sfi-jump__agent", onClick: () => this.props.onSection("agent")}, h(AgentOrb, {size: "xs"}),
          h("span", null, "Ask the Agent"))));
  }

  render() {
    const {query, active} = this.state;
    return h("div", {className: "sfi-command"},
      h("div", {className: "sfi-search"},
        h(Icon, {name: "command", size: 15, className: "sfi-search__icon"}),
        h("input", {ref: element => { this.input = element; },
          type: "search",
          className: "sfi-search__input",
          placeholder: "Search or ask a question",
          "aria-label": "Search Salesforce or ask a question",
          role: "combobox",
          "aria-expanded": query.trim() ? "true" : "false",
          "aria-controls": "sfi-command-results",
          "aria-activedescendant": active >= 0 ? `sfi-result-${active}` : undefined,
          autoComplete: "off",
          spellCheck: "false",
          value: query,
          onChange: this.onQuery,
          onKeyDown: this.onKeyDown}),
        h("kbd", {className: "sfi-search__kbd", title: "Focus search from anywhere in the popup"}, IS_MAC ? "⌘K" : "Ctrl K")),
      this.state.preview ? h(RecordPreview, {sfHost: this.props.sfHost,
        sfConn: this.props.sfConn,
        apiVersion: this.props.apiVersion,
        linkTarget: this.props.linkTarget,
        subject: this.state.preview,
        pinned: this.isPinned(`record:${this.state.preview.recordId}`),
        onTogglePin: this.togglePin,
        onAction: action => this.act(action),
        onClose: () => this.setState({preview: null})})
      : (query.trim() ? this.renderResults() : this.renderHome()));
  }
}
