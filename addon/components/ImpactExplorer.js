/* global React */
/* eslint-disable react/prop-types -- React 15 here ships without the PropTypes package (same as other components). */
/**
 * Impact Explorer: "what happens if I change this?" before the change is made.
 *
 * Pick a field, object, flow, Apex class, Apex trigger or validation rule (by
 * name, Object.Field or Id, or the page that is open). The answer: a change risk
 * built from evidence, a map of what it affects and what it needs, the code
 * that names it where Salesforce does not track it, who can edit it, how
 * many records hold a value, its test coverage, a checklist to tick off, and what
 * none of these sources can see. Any component in the reach opens in turn, with a
 * trail back. Every number names its source; nothing is guessed.
 */
import {servicesFor, sessionState} from "./popup-services.js";
import {Icon} from "./PopupIcons.js";
import {ago, Section, Tabs} from "./DashboardBlocks.js";
import {
  IMPACT_TYPES, impactTypeLabel, guessSubject, reachItems, reachGroups, impactRisk,
  impactSummary, impactChecklist, blindSpots, impactText
} from "../shared/impact-explorer-service.js";
import {contextImpactSubject, extensionLink, salesforceLink} from "../shared/command-catalog.js";
import {detectPageContext} from "../shared/page-context.js";
import {copyToClipboard} from "../utils.js";

const h = React.createElement;
const SUGGEST_DELAY_MS = 250;
const LEVELS = ["Low", "Medium", "High", "Critical"];
const LEVEL_TONES = Object.freeze({Low: "low", Medium: "medium", High: "high", Critical: "critical"});
const TYPE_ICONS = Object.freeze({CustomField: "edit", CustomObject: "cube", Flow: "flow", ApexClass: "bolt", ApexTrigger: "bolt", ValidationRule: "shield"});
const SPOT_MARKS = Object.freeze({covered: "✓", partial: "◐", missing: "✕"});
const REACH_LIST_LIMIT = 60;

/** The connection map's geometry: one pill per kind on each side of the subject, links into and out of it. */
const MAP = Object.freeze({width: 340, pill: 118, pillHeight: 24, step: 31, core: 33});
/** What an empty side of the map says, by the state of what was asked. */
const EMPTY_SIDE = Object.freeze({available: "Nothing found",
  unsupported: "Not tracked",
  unavailable: "Not available",
  notApplicable: "Nothing calls it",
  loading: "Reading…"});

function short(value, max) {
  const text = String(value || "");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A name on two short lines, broken between words where it can be: "Approvals" / "Workflow: E…". */
function twoLines(value, max) {
  const words = String(value || "").split(/\s+/).filter(Boolean);
  let first = "";
  while (words.length && `${first} ${words[0]}`.trim().length <= max) first = `${first} ${words.shift()}`.trim();
  if (!first) return [short(words.join(" "), max), ""];
  return [first, short(words.join(" "), max)];
}

/** A record count at a glance: 950, 12.3K, 4.5M. */
function compact(count) {
  if (count < 1000) return String(count);
  if (count < 1_000_000) return `${Math.round(count / 100) / 10}K`;
  return `${Math.round(count / 100_000) / 10}M`;
}

function plural(count, one, many = `${one}s`) {
  return `${Number(count).toLocaleString()} ${count === 1 ? one : many}`;
}

/**
 * How the subject is connected, read left to right: what it affects (a change to it can break
 * those) flows into it, and it flows into what it needs (a change to those can break it). One
 * pill per kind with its count; an empty side says why it is empty. `right` is null where Salesforce
 * has nothing to say (an object needs nothing on its own).
 */
function ConnectionMap({subject, left, right, selected, onSelect}) {
  const {width, pill, pillHeight, step, core} = MAP;
  const nodesOf = side => (side.groups.length ? side.groups : [{key: "empty", empty: true, short: EMPTY_SIDE[side.state] || EMPTY_SIDE.unavailable}]);
  const sides = [["left", left], ["right", right]].filter(([, side]) => side);
  const rows = Math.max(1, ...sides.map(([, side]) => nodesOf(side).length));
  const height = Math.max(92, (rows * step) + 16);
  const cy = height / 2;
  const cx = left && right ? width / 2 : (left ? 236 : 104);
  const curve = (x1, y1, x2, y2) => `M${x1} ${y1} C${x1 + 30} ${y1}, ${x2 - 30} ${y2}, ${x2} ${y2}`;
  const arrow = (x, y) => `M${x - 6} ${y - 3.5} L${x} ${y} L${x - 6} ${y + 3.5} Z`;
  const placed = sides.map(([name, side]) => {
    const nodes = nodesOf(side);
    const top = cy - (((nodes.length * step) - (step - pillHeight)) / 2);
    const x = name === "left" ? 0 : width - pill;
    return [name, nodes.map((node, index) => {
      const y = top + (index * step);
      // Each link meets the core at its own point on the edge, spread over a quarter turn.
      const angle = nodes.length > 1 ? ((index / (nodes.length - 1)) - 0.5) * (Math.PI / 2.2) : 0;
      const edge = {x: cx + ((name === "left" ? -1 : 1) * core * Math.cos(angle)), y: cy + (core * Math.sin(angle))};
      const link = name === "left" ? {from: {x: x + pill, y: y + (pillHeight / 2)}, to: edge} : {from: edge, to: {x, y: y + (pillHeight / 2)}};
      return {...node, x, y, link};
    })];
  });
  const select = (side, key) => onSelect(side, selected === `${side}:${key}` ? "all" : key);
  const pills = placed.flatMap(([side, nodes]) => nodes.map(node => {
    const key = `${side}:${node.key}`;
    const box = h("rect", {className: "sfi-ix-pill__box", x: node.x + 0.5, y: node.y + 0.5, width: pill - 1, height: pillHeight - 1, rx: 12});
    if (node.empty) {
      return h("g", {key, className: `sfi-ix-pill is-empty${node.short === EMPTY_SIDE.loading ? " is-loading" : ""}`},
        box, h("text", {className: "sfi-ix-pill__label", x: node.x + (pill / 2), y: node.y + 15.5, textAnchor: "middle"}, node.short));
    }
    const isSelected = selected === key;
    const sideLabel = side === "left" ? "What it affects" : "What it needs";
    return h("g", {key,
      className: `sfi-ix-pill sfi-ix-k--${node.key}${node.key === "text" ? " is-dashed" : ""}${isSelected ? " is-selected" : ""}`,
      role: "button",
      tabIndex: 0,
      "aria-pressed": isSelected ? "true" : "false",
      "aria-label": `${sideLabel}: ${node.label}, ${node.count}`,
      onClick: () => select(side, node.key),
      onKeyDown: event => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          select(side, node.key);
        }
      }},
    h("title", null, `${sideLabel}: ${node.label}, ${node.count}`),
    box,
    h("circle", {className: "sfi-ix-pill__dot", cx: node.x + 13, cy: node.y + 12, r: 4}),
    h("text", {className: "sfi-ix-pill__label", x: node.x + 23, y: node.y + 15.5}, node.short),
    h("text", {className: "sfi-ix-pill__count", x: node.x + pill - 11, y: node.y + 15.5, textAnchor: "end"}, node.count > 999 ? "999+" : String(node.count)));
  }));
  const links = placed.flatMap(([side, nodes]) => nodes.map(node => h("path", {key: `${side}:${node.key}:link`,
    className: `sfi-ix-link${node.empty ? " is-empty" : ` sfi-ix-k--${node.key}`}${node.key === "text" ? " is-dashed" : ""}`,
    d: curve(node.link.from.x, node.link.from.y, node.link.to.x, node.link.to.y)})));
  const arrows = placed.flatMap(([side, nodes]) => nodes.filter(node => !node.empty).map(node => h("path", {key: `${side}:${node.key}:arrow`,
    className: `sfi-ix-arrow sfi-ix-k--${node.key}`,
    d: arrow(node.link.to.x, node.link.to.y)})));
  const [nameTop, nameBottom] = twoLines(subject.label || subject.name, 10);
  return h("svg", {className: "sfi-ix-map", viewBox: `0 0 ${width} ${height}`, role: "group", "aria-label": `How ${subject.label} is connected`},
    h("defs", null, h("radialGradient", {id: "sfi-ix-core", cx: "35%", cy: "30%", r: "75%"},
      h("stop", {offset: "0%", className: "sfi-ix-map__core-a"}), h("stop", {offset: "100%", className: "sfi-ix-map__core-b"}))),
    links,
    h("circle", {className: "sfi-ix-map__core", cx, cy, r: core, fill: "url(#sfi-ix-core)"}, h("title", null, subject.label)),
    h("text", {className: "sfi-ix-map__core-name", x: cx, y: nameBottom ? cy - 6 : cy - 1, textAnchor: "middle"}, nameTop),
    nameBottom ? h("text", {className: "sfi-ix-map__core-name", x: cx, y: cy + 5, textAnchor: "middle"}, nameBottom) : null,
    h("text", {className: "sfi-ix-map__core-type", x: cx, y: nameBottom ? cy + 17 : cy + 11, textAnchor: "middle"}, impactTypeLabel(subject.type)),
    arrows,
    pills);
}

/** The change risk on a four-step scale; while sources are still answering, it says so. */
function RiskMeter({level, loading}) {
  const reached = LEVELS.indexOf(level);
  return h("div", {className: `sfi-ix-meter${loading ? " is-loading" : ""}`, role: "img", "aria-label": loading ? "Measuring the change risk" : `Change risk: ${level} of Critical`},
    LEVELS.map((name, index) => h("span", {key: name,
      className: `sfi-ix-meter__step sfi-ix-meter__step--${LEVEL_TONES[name]}${!loading && index <= reached ? " is-on" : ""}`},
    h("small", null, name))));
}

export default class ImpactExplorer extends React.Component {
  constructor(props) {
    super(props);
    this.state = {input: "",
      suggestions: [],
      suggesting: false,
      active: -1,
      subject: null,
      resolving: false,
      error: null,
      parts: {},
      report: null,
      loading: false,
      tab: "reach",
      // The kind shown under Affects (kind) and under Needs (usesKind); "all" for every kind.
      kind: "all",
      usesKind: "all",
      reachText: "",
      showAllReasons: false,
      trail: [],
      copied: false,
      checks: {},
      // The search box has focus: with nothing typed, it shows what the org recommends.
      focused: false,
      recs: null,
      recActive: -1};
    this.controller = null;
    this.recsController = null;
    this.suggestController = null;
    this.suggestTimer = null;
    this.copiedTimer = null;
    this.input = null;
    this.mounted = false;
  }

  componentDidMount() {
    this.mounted = true;
    const subject = this.props.initial?.subject;
    if (subject?.type && subject?.q) this.open(subject);
    else this.input?.focus();
  }

  componentWillUnmount() {
    this.mounted = false;
    this.controller?.abort();
    this.suggestController?.abort();
    this.recsController?.abort();
    clearTimeout(this.suggestTimer);
    clearTimeout(this.copiedTimer);
  }

  set(update, callback) {
    if (this.mounted) this.setState(update, callback);
  }

  async service() {
    const {sfHost, sfConn, apiVersion} = this.props;
    return (await servicesFor(sfHost, sfConn, apiVersion)).impact;
  }

  link(page, params) {
    return extensionLink(page, params, this.props.sfHost);
  }

  pageSubject() {
    return contextImpactSubject(detectPageContext(this.props.contextUrl || ""));
  }

  // --- choosing ------------------------------------------------------------------------------

  /** Recommendations show while the box has focus and nothing (or one letter) is typed. */
  showRecs() {
    return this.state.focused && this.state.input.trim().length < 2 && !this.state.subject;
  }

  /** What the panel lists, in order: the open page's subject first, then the org's groups. */
  recGroups() {
    const onPage = this.pageSubject();
    const groups = this.state.recs?.groups || [];
    return [...(onPage ? [{key: "page",
      title: "On this page",
      items: [{...onPage,
        label: onPage.type === IMPACT_TYPES.FLOW ? "This flow" : onPage.q,
        kind: impactTypeLabel(onPage.type)}]}] : []), ...groups];
  }

  recItems() {
    return this.recGroups().flatMap(group => group.items);
  }

  onFocus = () => {
    this.set({focused: true});
    if (!this.state.recs) this.loadRecommendations();
  };

  onBlur = () => this.set({focused: false, recActive: -1});

  async loadRecommendations({forceRefresh = false} = {}) {
    this.recsController?.abort();
    this.recsController = new AbortController();
    const signal = this.recsController.signal;
    this.set({recs: {loading: true, groups: this.state.recs?.groups || [], failures: []}});
    try {
      const result = await (await this.service()).recommend({signal, forceRefresh});
      if (!signal.aborted) this.set({recs: {loading: false, ...result}});
    } catch (error) {
      if (!signal.aborted) this.set({recs: {loading: false, groups: [], failures: [error?.message || "Salesforce did not answer."]}});
    }
  }

  onInput = event => {
    const input = event.target.value;
    this.set({input, active: -1, error: null});
    clearTimeout(this.suggestTimer);
    this.suggestController?.abort();
    if (input.trim().length < 2) {
      this.set({suggestions: [], suggesting: false});
      return;
    }
    this.suggestTimer = setTimeout(() => this.suggest(input.trim()), SUGGEST_DELAY_MS);
  };

  async suggest(term) {
    this.suggestController = new AbortController();
    const signal = this.suggestController.signal;
    this.set({suggesting: true});
    try {
      const suggestions = await (await this.service()).suggest(term, {signal});
      if (!signal.aborted && this.state.input.trim() === term) this.set({suggestions, suggesting: false, active: suggestions.length ? 0 : -1});
    } catch {
      if (!signal.aborted) this.set({suggestions: [], suggesting: false});
    }
  }

  onKeyDown = event => {
    event.stopPropagation();
    const {suggestions, active, recActive} = this.state;
    const step = event.key === "ArrowDown" ? 1 : (event.key === "ArrowUp" ? -1 : 0);
    if (step && this.showRecs()) {
      const count = this.recItems().length;
      event.preventDefault();
      if (count) this.set({recActive: (recActive + step + count) % count});
    } else if (step && suggestions.length) {
      event.preventDefault();
      this.set({active: (active + step + suggestions.length) % suggestions.length});
    } else if (event.key === "Enter" && this.showRecs() && recActive >= 0) {
      // The box is empty, so the form's submit button is disabled and Enter would not submit it.
      const chosen = this.recItems()[recActive];
      event.preventDefault();
      if (chosen) this.open({type: chosen.type, q: chosen.q});
    } else if (event.key === "Escape" && this.showRecs()) {
      event.preventDefault();
      this.set({focused: false, recActive: -1});
    }
  };

  onSubmit = event => {
    event.preventDefault();
    const {suggestions, active, input, recActive} = this.state;
    const recommended = this.showRecs() ? this.recItems()[recActive] : null;
    const chosen = recommended || suggestions[active] || guessSubject(input) || suggestions[0];
    if (chosen) this.open({type: chosen.type, q: chosen.q});
    else if (input.trim()) this.set({error: {message: "Choose one of the suggestions, or type a field as Object.Field."}});
  };

  // --- analyzing ------------------------------------------------------------------------------

  /**
   * Opens a subject. `drill` puts the one on screen in the trail, so Back returns to it;
   * `keepTrail` (Back, Refresh) leaves the trail as it is; otherwise the trail starts over.
   */
  async open(subject, {drill = false, keepTrail = false} = {}) {
    this.controller?.abort();
    this.controller = new AbortController();
    const signal = this.controller.signal;
    const current = this.state.subject;
    const trail = drill && current ? [...this.state.trail, {type: current.type, q: current.q, label: current.apiName}]
      : (drill || keepTrail ? this.state.trail : []);
    this.set({resolving: true,
      error: null,
      subject: null,
      parts: {},
      report: null,
      loading: false,
      tab: "reach",
      kind: "all",
      usesKind: "all",
      reachText: "",
      showAllReasons: false,
      suggestions: [],
      trail});
    try {
      const service = await this.service();
      const resolved = await service.resolve(subject, {signal});
      if (signal.aborted) return;
      this.set({subject: resolved,
        resolving: false,
        loading: true,
        checks: sessionState.get(`impactChecks:${resolved.key}`, {}),
        tab: resolved.type === IMPACT_TYPES.APEX_TRIGGER || resolved.type === IMPACT_TYPES.VALIDATION_RULE ? "uses" : "reach"});
      const report = await service.analyze(resolved, {signal,
        onPart: (name, part) => {
          if (!signal.aborted) this.set(state => ({parts: {...state.parts, [name]: part}}));
        }});
      if (signal.aborted) return;
      this.set({report, parts: report.parts, loading: false});
      this.props.onAnalyzed?.(report);
    } catch (error) {
      if (!signal.aborted && error?.category !== "cancelled") this.set({resolving: false, loading: false, error});
    }
  }

  back = () => {
    const trail = [...this.state.trail];
    const previous = trail.pop();
    if (!previous) return;
    this.set({trail}, () => this.open(previous, {keepTrail: true}));
  };

  restart = () => {
    this.controller?.abort();
    this.set({subject: null, parts: {}, report: null, loading: false, resolving: false, error: null, trail: [], input: "", suggestions: []},
      () => this.input?.focus());
  };

  toggleCheck(index) {
    const {subject, checks} = this.state;
    const next = {...checks, [index]: !checks[index]};
    sessionState.set(`impactChecks:${subject.key}`, next);
    this.set({checks: next});
  }

  copySummary() {
    copyToClipboard(impactText(this.liveReport()));
    clearTimeout(this.copiedTimer);
    this.set({copied: true});
    this.copiedTimer = setTimeout(() => this.set({copied: false}), 1800);
  }

  /** The report as far as it has arrived (parts stream in; risk and checklist follow them). */
  liveReport() {
    const {report, subject, parts} = this.state;
    if (report) return report;
    const live = {subject, parts, retrievedAt: Date.now()};
    return {...live, risk: impactRisk(live)};
  }

  // --- render -----------------------------------------------------------------------------------

  render() {
    const {subject, resolving, error, trail} = this.state;
    return h("section", {className: "sfi-workspace sfi-ix", "aria-label": "Impact Explorer"},
      h("div", {className: "sfi-workspace__bar"},
        h("button", {type: "button", className: "sfi-back", onClick: () => this.props.onBack(), "aria-label": `Back to ${this.props.backLabel || "Command"}`},
          h(Icon, {name: "back", size: 13}), h("span", {className: "sfi-back__label"}, this.props.backLabel || "Command")),
        h("h2", {className: "sfi-workspace__title"}, h(Icon, {name: "target", size: 14}), "Impact Explorer"),
        subject || error ? h("button", {type: "button", className: "sfi-ix-new", onClick: this.restart, title: "Analyze something else"},
          h(Icon, {name: "search", size: 12}), "New") : null),
      trail.length ? h("button", {type: "button", className: "sfi-ix-trail", onClick: this.back},
        h(Icon, {name: "back", size: 11}), "Back to ", h("strong", null, trail[trail.length - 1].label)) : null,
      resolving ? h("p", {className: "sfi-loading", role: "status"}, "Finding it in Salesforce…") : null,
      error ? h("div", {className: "sfi-ix-error", role: "alert"},
        h("strong", null, error.category === "notFound" ? "Not found" : "Salesforce did not answer"),
        h("span", null, error.message || "Try again.")) : null,
      subject ? this.renderReport() : (resolving ? null : this.renderStart()));
  }

  renderStart() {
    const {input, suggestions, suggesting, active} = this.state;
    const showRecs = this.showRecs();
    // While the recommendations are open they list the page's subject first.
    const onPage = showRecs ? null : this.pageSubject();
    const recent = (this.props.recent || []).filter(item => item.action?.subject).slice(0, 5);
    return h("div", {className: "sfi-ix-start"},
      h("div", {className: "sfi-ix-intro"},
        h("span", {className: "sfi-ix-intro__icon", "aria-hidden": "true"}, h(Icon, {name: "target", size: 22})),
        h("div", null,
          h("h3", null, "What happens if I change this?"),
          h("p", null, "See everything a change to a field, object, flow or Apex would reach, before you make it."))),
      h("form", {className: "sfi-ix-find", onSubmit: this.onSubmit},
        h("div", {className: "sfi-ix-find__box"},
          h(Icon, {name: "search", size: 15, className: "sfi-ix-find__icon"}),
          h("input", {ref: element => { this.input = element; },
            className: "sfi-ix-find__input",
            type: "search",
            role: "combobox",
            "aria-label": "What do you want to change?",
            "aria-expanded": suggestions.length || showRecs ? "true" : "false",
            "aria-controls": showRecs ? "sfi-ix-recs" : "sfi-ix-suggestions",
            "aria-activedescendant": showRecs ? (this.state.recActive >= 0 ? `sfi-ix-rec-${this.state.recActive}` : undefined)
            : (active >= 0 ? `sfi-ix-suggestion-${active}` : undefined),
            autoComplete: "off",
            spellCheck: "false",
            placeholder: "Account.Industry, a flow, an Apex class…",
            value: input,
            onChange: this.onInput,
            onFocus: this.onFocus,
            onBlur: this.onBlur,
            onKeyDown: this.onKeyDown}),
          h("button", {type: "submit", className: "sfi-ix-find__go", disabled: !input.trim(), "aria-label": "Analyze"}, h(Icon, {name: "chevron", size: 14}))),
        showRecs ? this.renderRecommendations() : h("p", {className: "sfi-ix-find__hint"}, suggesting ? "Looking…" : "Type Object.Field for any field. An Id works too."),
        suggestions.length ? h("ul", {className: "sfi-ix-suggest", id: "sfi-ix-suggestions", role: "listbox", "aria-label": "Suggestions"},
          suggestions.map((item, index) => h("li", {key: `${item.type}:${item.q}`,
            id: `sfi-ix-suggestion-${index}`,
            role: "option",
            "aria-selected": index === active ? "true" : "false",
            className: index === active ? "is-active" : ""},
          h("button", {type: "button", onClick: () => this.open({type: item.type, q: item.q}), onMouseEnter: () => this.set({active: index})},
            h("span", {className: `sfi-ix-type sfi-ix-type--${item.type}`, "aria-hidden": "true"}, h(Icon, {name: TYPE_ICONS[item.type] || "layers", size: 12})),
            h("span", {className: "sfi-ix-suggest__text"}, h("strong", null, item.label), h("small", null, item.detail)))))) : null),
      onPage ? h("button", {type: "button", className: "sfi-ix-onpage", onClick: () => this.open(onPage)},
        h("span", {className: "sfi-ix-onpage__eyebrow"}, "On this page"),
        h("span", {className: "sfi-ix-onpage__text"}, "Analyze ", h("strong", null, onPage.type === IMPACT_TYPES.FLOW ? "this flow" : onPage.q)),
        h(Icon, {name: "chevron", size: 14})) : null,
      recent.length ? h("div", {className: "sfi-ix-recent"},
        h("h4", null, "Recently analyzed"),
        h("div", {className: "sfi-ix-recent__list"}, recent.map(item => h("button", {key: item.key, type: "button", className: "sfi-ix-recent__chip", onClick: () => this.open(item.action.subject)},
          h("span", {className: `sfi-ix-dot sfi-ix-dot--${String(item.detail || "").replace(/^.*: /, "").toLowerCase()}`, "aria-hidden": "true"}), item.label)))) : null,
      h("ul", {className: "sfi-ix-how", "aria-label": "What Impact Explorer checks"},
        [["link", "What it affects, what it needs", "Flows, Apex, rules, formulas, layouts and pages it is connected to, as Salesforce tracks them."],
          ["bolt", "Named in code", "Apex that names it where Salesforce does not track it, with the exact line."],
          ["users", "Who and how much", "Who can edit it, how many records hold a value, and test coverage."],
          ["help", "What it cannot see", "Reports, integrations and managed code, said plainly, never assumed safe."]]
          .map(([icon, title, text]) => h("li", {key: title},
            h("span", {className: "sfi-ix-how__icon", "aria-hidden": "true"}, h(Icon, {name: icon, size: 14})),
            h("span", null, h("strong", null, title), h("small", null, text))))));
  }

  /** What the org recommends analyzing, from its own data: recent changes, automation on save, the largest objects. */
  renderRecommendations() {
    const {recs, recActive} = this.state;
    const groups = this.recGroups();
    const keep = event => event.preventDefault();
    let index = 0;
    return h("div", {className: "sfi-ix-recs"},
      h("div", {className: "sfi-ix-recs__head"},
        h("span", {className: "sfi-ix-recs__live", "aria-hidden": "true"}),
        h("strong", null, "Recommended from your org"),
        recs?.loading ? h("span", {className: "sfi-ix-recs__state", role: "status"}, "Reading…")
        : (recs?.retrievedAt ? h("button", {type: "button",
          className: "sfi-ix-recs__refresh",
          onMouseDown: keep,
          title: "Read them again from Salesforce",
          onClick: () => this.loadRecommendations({forceRefresh: true})}, `read ${ago(recs.retrievedAt)} · refresh`) : null)),
      groups.length ? h("ul", {className: "sfi-ix-recs__list", id: "sfi-ix-recs", role: "listbox", "aria-label": "Recommended from your org"},
        groups.map(group => h("li", {key: group.key, role: "presentation", className: "sfi-ix-recs__group"},
          h("span", {className: "sfi-ix-recs__title", role: "presentation"}, group.title),
          h("ul", {role: "presentation"}, group.items.map(item => {
            const position = index++;
            const meta = [item.kind,
              Number.isFinite(item.count) ? `${item.count.toLocaleString()} records` : null,
              item.at && group.key === "changed" ? `changed ${ago(item.at)}` : null,
              item.by && group.key === "changed" ? `by ${item.by}` : null].filter(Boolean).join(" · ");
            return h("li", {key: `${item.type}:${item.q}`,
              id: `sfi-ix-rec-${position}`,
              role: "option",
              "aria-selected": position === recActive ? "true" : "false",
              className: position === recActive ? "is-active" : ""},
            h("button", {type: "button",
              tabIndex: -1,
              onMouseDown: keep,
              onMouseEnter: () => this.set({recActive: position}),
              onClick: () => this.open({type: item.type, q: item.q})},
            h("span", {className: `sfi-ix-type sfi-ix-type--${item.type}`, "aria-hidden": "true"}, h(Icon, {name: TYPE_ICONS[item.type] || "layers", size: 12})),
            h("span", {className: "sfi-ix-suggest__text"}, h("strong", {title: item.label}, item.label), h("small", null, meta)),
            group.key === "objects" && Number.isFinite(item.count) ? h("span", {className: "sfi-ix-recs__count"}, compact(item.count)) : null));
          }))))) : null,
      recs?.loading && !groups.length ? h("div", {className: "sfi-ix-skeleton", "aria-hidden": "true"}, h("span", null), h("span", null), h("span", null)) : null,
      !recs?.loading && !groups.length ? h("p", {className: "sfi-ix-recs__empty"}, "Nothing to recommend yet: type the name of a field, object, flow or Apex class.") : null,
      recs?.failures?.length && !recs.loading ? h("p", {className: "sfi-ix-recs__note", title: recs.failures.join(" · ")},
        `Some sources did not answer (${recs.failures.length}). The rest is shown.`) : null,
      h("p", {className: "sfi-ix-recs__hint"}, "Or type a name, Object.Field or an Id."));
  }

  renderReport() {
    const {subject, loading, tab} = this.state;
    const report = this.liveReport();
    const groups = reachGroups(reachItems(report));
    return h("div", {className: "sfi-ix-report"},
      this.renderHeader(subject),
      this.renderVerdict(report),
      this.renderConnections(report, groups),
      h("div", {ref: element => { this.tabsElement = element; }},
        h(Tabs, {label: "Impact sections", active: tab, onSelect: next => this.set({tab: next}), tabs: this.tabs(report, groups)})),
      h("div", {className: "sfi-x__panel sfi-ix-panel", role: "tabpanel", "aria-label": tab}, this.renderTab(tab, report, groups)),
      this.renderActions(subject),
      h("p", {className: "tp-foot"}, loading ? "Reading from Salesforce…" : `From Salesforce, not AI · read ${ago(report.retrievedAt)} · `,
        loading ? null : h("button", {type: "button", className: "sfi-link-button sfi-ix-refresh", onClick: () => this.open({type: subject.type, q: subject.q}, {keepTrail: true})},
          "Refresh")));
  }

  renderHeader(subject) {
    const flow = subject.flow;
    const notes = [flow?.installed ? "Installed from a managed package: its steps can't be edited in this org, but it can be activated or deactivated." : null,
      flow?.template ? "A template: open it in Flow Builder and save a copy to change it." : null].filter(Boolean);
    return h("div", {className: "sfi-ix-hero"},
      h("span", {className: `sfi-ix-hero__icon sfi-ix-type--${subject.type}`, "aria-hidden": "true"}, h(Icon, {name: TYPE_ICONS[subject.type] || "layers", size: 18})),
      h("div", {className: "sfi-ix-hero__body"},
        h("small", null, `${subject.kindLabel || impactTypeLabel(subject.type)}${subject.parentLabel && subject.type !== IMPACT_TYPES.OBJECT ? ` on ${subject.parentLabel}` : ""}`),
        h("strong", {title: subject.label}, subject.label),
        h("code", null, subject.apiName),
        subject.description ? h("p", {className: "sfi-ix-hero__desc", title: subject.description}, subject.description) : null,
        subject.facts?.length ? h("dl", {className: "sfi-ix-facts"}, subject.facts.slice(0, 8).map(fact => h("div", {key: `${fact.label}:${fact.value}`, className: fact.wide ? "is-wide" : ""},
          h("dt", null, fact.label), h("dd", {title: fact.value}, fact.value)))) : null,
        notes.map(note => h("p", {key: note, className: "sfi-ix-hero__note"}, h(Icon, {name: "info", size: 11}), note))));
  }

  /**
   * A group chosen on the map is listed under the tabs: bring them into view. Only the panel's own
   * scroll area moves (scrollIntoView would also scroll the popup page and push its header away).
   */
  showList() {
    const target = this.tabsElement;
    let area = target?.parentElement;
    while (area && !(/auto|scroll/.test(getComputedStyle(area).overflowY) && area.scrollHeight > area.clientHeight)) area = area.parentElement;
    if (!target || !area) return;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    const top = area.scrollTop + target.getBoundingClientRect().top - area.getBoundingClientRect().top - 8;
    area.scrollTo({top: Math.max(0, top), behavior: reduce ? "auto" : "smooth"});
  }

  /** The two sides of the connection map: what it affects (with code that only names it) and what it needs. */
  connectionSides(report, groups) {
    const {usedBy, dependsOn} = report.parts;
    const left = {state: usedBy ? usedBy.state : "loading", groups, total: groups.reduce((sum, group) => sum + group.count, 0)};
    const right = this.expects("dependsOn") ? {state: dependsOn ? dependsOn.state : "loading",
      groups: dependsOn?.state === "available" ? reachGroups(dependsOn.items) : [],
      total: dependsOn?.state === "available" ? dependsOn.total : 0} : null;
    return {left, right};
  }

  renderConnections(report, groups) {
    const {left, right} = this.connectionSides(report, groups);
    const {tab, kind, usesKind} = this.state;
    const selected = tab === "reach" && kind !== "all" ? `left:${kind}` : (tab === "uses" && usesKind !== "all" ? `right:${usesKind}` : null);
    const count = side => {
      if (side.state === "loading") return "…";
      if (side.state === "notApplicable") return "–";
      return side.state === "available" || side.groups.length ? side.total.toLocaleString() : "?";
    };
    const head = (side, name) => h("div", {className: `sfi-ix-conn__side sfi-ix-conn__side--${name}`},
      h("strong", {className: "sfi-ix-conn__count"}, count(side)),
      h("span", null,
        h("b", null, name === "left" ? "What it affects" : "What it needs"),
        h("small", null, name === "right" ? "It can break if these change"
        : (side.state === "notApplicable" ? "Nothing calls it: it runs on save" : "These can break if you change it"))));
    return h("div", {className: "sfi-ix-card sfi-ix-conn"},
      h("div", {className: "sfi-ix-card__head"}, h("h3", null, "How it's connected")),
      h("div", {className: `sfi-ix-conn__head${right ? "" : " is-single"}`}, head(left, "left"), right ? head(right, "right") : null),
      h(ConnectionMap, {subject: report.subject,
        left,
        right,
        selected,
        onSelect: (side, key) => this.set(side === "left" ? {tab: "reach", kind: key} : {tab: "uses", usesKind: key}, () => this.showList())}),
      left.groups.length || right?.groups.length ? h("p", {className: "sfi-ix-reach__hint"}, "Select a group to list what is in it.") : null);
  }

  renderVerdict(report) {
    const {loading, showAllReasons} = this.state;
    const risk = report.risk;
    const total = Object.keys(this.expectedParts()).length;
    const arrived = Object.keys(report.parts).filter(name => this.expects(name)).length;
    if (loading) {
      return h("div", {className: "sfi-ix-card sfi-ix-verdict is-loading", role: "status"},
        h("div", {className: "sfi-ix-verdict__top"}, h("span", null, "Change risk"), h("strong", null, "Measuring…")),
        h(RiskMeter, {loading: true}),
        h("p", {className: "sfi-ix-verdict__summary"}, `Reading ${arrived} of ${total} sources from Salesforce…`));
    }
    const reasons = showAllReasons ? risk.reasons : risk.reasons.slice(0, 3);
    return h("div", {className: `sfi-ix-card sfi-ix-verdict sfi-ix-verdict--${LEVEL_TONES[risk.level]}`},
      h("div", {className: "sfi-ix-verdict__top"},
        h("span", null, "Change risk"),
        risk.incomplete ? h("em", {className: "sfi-ix-verdict__partial", title: `Not measured: ${risk.unknown.join("; ")}`}, "not fully measured") : null,
        h("strong", null, risk.level)),
      h(RiskMeter, {level: risk.level}),
      h("p", {className: "sfi-ix-verdict__summary"}, report.summary || impactSummary(report)),
      reasons.length ? h("ul", {className: "sfi-ix-reasons"}, reasons.map(item => h("li", {key: item.text},
        h("span", {className: "sfi-ix-reasons__points", title: "Points toward the change risk"}, `+${item.points}`), item.text))) : null,
      risk.reasons.length > 3 ? h("button", {type: "button", className: "sfi-link-button", onClick: () => this.set({showAllReasons: !showAllReasons})},
        showAllReasons ? "Show fewer reasons" : `Show all ${risk.reasons.length} reasons`) : null,
      risk.unknown.length ? h("p", {className: "sfi-ix-unknown"}, h("strong", null, "Not measured: "), `${risk.unknown.join("; ")}. `,
        "What was not measured is never counted as safe.") : null);
  }

  /** The parts this subject's analysis waits for (to say "3 of 4 sources"). */
  expectedParts() {
    const subject = this.state.subject;
    const map = {CustomField: ["usedBy", "code", "access", "data", ...(subject?.id ? ["dependsOn"] : [])],
      CustomObject: ["object"],
      Flow: ["usedBy", "dependsOn", "code", "access"],
      ApexClass: ["usedBy", "dependsOn", "code", "tests"],
      ApexTrigger: ["usedBy", "dependsOn", "tests"],
      ValidationRule: ["usedBy", "dependsOn", "access"]}[subject?.type] || [];
    return Object.fromEntries(map.map(name => [name, true]));
  }

  expects(part) {
    return part in this.expectedParts();
  }

  tabs(report, groups) {
    const {parts, subject} = report;
    const checklist = report.checklist || impactChecklist(report);
    const done = checklist.filter((step, index) => this.state.checks[index]).length;
    const list = [];
    if (parts.usedBy?.state !== "notApplicable") {
      list.push({id: "reach", label: "Affects", badge: parts.usedBy?.state === "available" ? groups.reduce((sum, group) => sum + group.count, 0) : null});
    }
    if (this.expects("dependsOn")) list.push({id: "uses", label: "Needs", badge: parts.dependsOn?.state === "available" ? parts.dependsOn.total : null});
    if (subject.type === IMPACT_TYPES.OBJECT) list.push({id: "automation", label: "Runs on save"});
    if ([IMPACT_TYPES.FIELD, IMPACT_TYPES.OBJECT, IMPACT_TYPES.FLOW, IMPACT_TYPES.VALIDATION_RULE].includes(subject.type)) list.push({id: "access", label: "Access"});
    if ([IMPACT_TYPES.FIELD, IMPACT_TYPES.OBJECT].includes(subject.type)) list.push({id: "data", label: "Data"});
    if ([IMPACT_TYPES.APEX_CLASS, IMPACT_TYPES.APEX_TRIGGER].includes(subject.type)) list.push({id: "tests", label: "Tests"});
    list.push({id: "checklist", label: "Checklist", badge: this.state.loading ? null : `${done}/${checklist.length}`});
    list.push({id: "blind", label: "Not checked"});
    return list;
  }

  renderTab(tab, report, groups) {
    switch (tab) {
      case "uses": return this.renderUses(report.parts.dependsOn, report.subject);
      case "automation": return this.renderAutomation(report.parts.automation);
      case "access": return this.renderAccess(report.parts.access, report.subject);
      case "data": return this.renderData(report.parts.data, report.subject);
      case "tests": return this.renderTests(report.parts.tests);
      case "checklist": return this.renderChecklist(report);
      case "blind": return this.renderBlindSpots(report);
      default: return this.renderReach(report, groups);
    }
  }

  pending(part, label) {
    return !part ? h("div", {className: "sfi-ix-skeleton", role: "status", "aria-label": `Reading ${label}`}, h("span", null), h("span", null), h("span", null)) : null;
  }

  unavailable(part, fallback) {
    if (!part || part.state === "available") return null;
    return h("div", {className: `sfi-ix-note sfi-ix-note--${part.state === "unavailable" ? "warn" : "info"}`},
      h("strong", null, part.state === "unavailable" ? "Not available" : "Not covered"),
      h("span", null, part.reason || part.error?.message || fallback));
  }

  /** All + one chip per kind, each with its count: which kinds the list below shows. */
  renderKinds(groups, active, onChoose) {
    if (groups.length < 2) return null;
    return h("div", {className: "sfi-chips sfi-ix-kinds", role: "group", "aria-label": "Show only"},
      [{key: "all", short: "All", count: groups.reduce((sum, group) => sum + group.count, 0)}, ...groups].map(group => h("button", {key: group.key,
        type: "button",
        className: `sfi-chip sfi-ix-kind${active === group.key ? " is-active" : ""}`,
        "aria-pressed": active === group.key ? "true" : "false",
        onClick: () => onChoose(group.key)},
      group.key !== "all" ? h("span", {className: `sfi-ix-dot sfi-ix-k--${group.key}`, "aria-hidden": "true"}) : null,
      group.short, h("span", {className: "sfi-ix-kind__count"}, group.count))));
  }

  renderReach(report, groups) {
    const {kind, reachText} = this.state;
    const {usedBy, code} = report.parts;
    const waiting = this.pending(usedBy, "what it affects");
    if (waiting) return waiting;
    const items = groups.filter(group => kind === "all" || group.key === kind).flatMap(group => group.items);
    const needle = reachText.trim().toLowerCase();
    const shown = needle ? items.filter(item => `${item.name} ${item.typeLabel}`.toLowerCase().includes(needle)) : items;
    return h("div", null,
      this.unavailable(usedBy, "Salesforce did not say what uses it."),
      usedBy.note ? h("p", {className: "tp-muted tp-small"}, usedBy.note) : null,
      items.length ? h("p", {className: "sfi-ix-lede"}, "These use it: if you change it, they can break.") : null,
      this.renderKinds(groups, kind, next => this.set({kind: next})),
      items.length > 8 ? h("input", {type: "search",
        className: "sfi-explorer__input sfi-ix-filter",
        "aria-label": "Filter components",
        placeholder: "Filter by name",
        value: reachText,
        onChange: event => this.set({reachText: event.target.value})}) : null,
      shown.length ? h("ul", {className: "sfi-ix-list"}, shown.slice(0, REACH_LIST_LIMIT).map(item => this.renderItem(item))) : null,
      shown.length > REACH_LIST_LIMIT ? h("p", {className: "tp-muted tp-small"}, `And ${shown.length - REACH_LIST_LIMIT} more. Filter by name to find one.`) : null,
      usedBy.state === "available" && !items.length ? h("div", {className: "sfi-ix-empty"},
        h("strong", null, "Nothing uses it"),
        h("span", null, `Nothing that Salesforce tracks uses it${code?.state === "available" ? ", and no Apex names it in code" : ""}. `
          + "Reports, integrations and other systems are not tracked: see Not checked.")) : null,
      usedBy.truncated ? h("p", {className: "sfi-ix-note sfi-ix-note--warn"}, h("strong", null, "More than listed"),
        h("span", null, "Salesforce answered its maximum of 2,000 rows: some references are not shown.")) : null,
      code ? (code.state === "available" ? (code.note ? h("p", {className: "tp-muted tp-small"}, code.note) : null)
      : this.unavailable(code, "The code text search did not answer.")) : this.pending(code, "code"),
      code?.truncated ? h("p", {className: "tp-muted tp-small"}, "The code search matched more classes than were read; the first 15 were checked.") : null);
  }

  renderItem(item) {
    const open = item.href ? h("a", {className: "sfi-ix-item__open", href: item.href, target: this.props.linkTarget, rel: "noopener", title: `Open ${item.name}`},
      "Open") : null;
    const drill = item.impact ? h("button", {type: "button",
      className: "sfi-ix-item__drill",
      title: `What a change to ${item.name} would reach`,
      onClick: () => this.open(item.impact, {drill: true})}, "Impact ›") : null;
    return h("li", {key: item.key, className: `sfi-ix-item${item.kind === "text" ? " is-text" : ""}`},
      h("span", {className: `sfi-ix-dot sfi-ix-k--${item.kind}`, "aria-hidden": "true"}),
      h("div", {className: "sfi-ix-item__body"},
        h("span", {className: "sfi-ix-item__name", title: item.name}, item.name),
        h("span", {className: "sfi-ix-item__meta"}, item.typeLabel,
          item.kind === "text" ? h("span", {className: "sfi-ix-badge sfi-ix-badge--text", title: "Salesforce does not list this reference: it was found by reading the code"},
            "named in code only") : null,
          item.lines && item.kind !== "text" ? h("span", {className: "sfi-ix-badge"}, "also named in code") : null,
          item.via ? h("span", null, ` · through ${item.via}`) : null),
        item.lines?.length ? h("div", {className: "sfi-ix-code", role: "group", "aria-label": `Where ${item.name} names it`},
          item.lines.map(line => h("code", {key: line.line}, h("b", null, `L${line.line}`), line.text))) : null),
      h("div", {className: "sfi-ix-item__actions"}, drill, open));
  }

  renderUses(dependsOn, subject) {
    const waiting = this.pending(dependsOn, "what it needs");
    if (waiting) return waiting;
    const formula = subject.rule?.formula ? h(Section, {title: "Formula"}, h("pre", {className: "sfi-ix-formula"}, subject.rule.formula)) : null;
    if (dependsOn.state !== "available") return h("div", null, formula, this.unavailable(dependsOn, "Salesforce did not say what it needs."));
    const {usesKind} = this.state;
    const groups = reachGroups(dependsOn.items);
    const shown = groups.filter(group => usesKind === "all" || group.key === usesKind);
    return h("div", null,
      formula,
      dependsOn.total ? h("p", {className: "sfi-ix-lede"}, `It needs ${plural(dependsOn.total, "component")}: if one of them changes or is deleted, it can break.`)
      : h("div", {className: "sfi-ix-empty"}, h("strong", null, "It needs nothing Salesforce tracks"),
        h("span", null, "Salesforce lists no field, object, class or other component that it relies on.")),
      this.renderKinds(groups, usesKind, next => this.set({usesKind: next})),
      shown.map(group => h(Section, {key: group.key, title: group.label, aside: String(group.count)},
        h("ul", {className: "sfi-ix-list"}, group.items.slice(0, REACH_LIST_LIMIT).map(item => this.renderItem(item))))),
      dependsOn.truncated ? h("p", {className: "sfi-ix-note sfi-ix-note--warn"}, h("strong", null, "More than listed"),
        h("span", null, "Salesforce answered its maximum of 2,000 rows: some are not shown.")) : null);
  }

  renderAutomation(automation) {
    const waiting = this.pending(automation, "what runs on save");
    if (waiting) return waiting;
    const list = (title, items, error, render) => h(Section, {key: title, title, aside: items ? `${items.filter(item => item.active).length} active of ${items.length}` : null},
      !items ? h("p", {className: "tp-muted tp-small"}, `Not available: ${error?.message || "Salesforce did not answer."}`)
      : (items.length ? h("ul", {className: "sfi-ix-list sfi-ix-list--plain"}, items.map(item => h("li", {key: item.id || item.name, className: item.active ? "" : "is-inactive"},
        h("span", {className: `sfi-ix-dot ${item.active ? "sfi-ix-k--flows" : "sfi-ix-dot--off"}`, "aria-hidden": "true"}), render(item),
        item.active ? null : h("span", {className: "sfi-ix-badge"}, "inactive")))) : h("p", {className: "tp-muted tp-small"}, "None.")));
    return h("div", null,
      h("p", {className: "tp-small"}, "These run whenever its records are saved, so a field or data change passes through them."),
      list("Record-triggered flows", automation.flows, automation.flowsError, flow => h("span", null, flow.label, h("small", {className: "tp-muted"}, ` ${flow.trigger || ""}`))),
      list("Apex triggers", automation.triggers, automation.triggersError, trigger => h("span", null, trigger.name)),
      list("Validation rules", automation.validationRules, automation.validationRulesError, rule => h("span", null, rule.name)),
      list("Approval processes", automation.approvals, automation.approvalsError, process => h("span", null, process.name)));
  }

  renderAccess(access, subject) {
    const waiting = this.pending(access, "who can edit it");
    if (waiting) return waiting;
    if (access.state !== "available") return this.unavailable(access, "Salesforce did not say who can edit it.");
    const editing = (access.sources || []).filter(source => source.edit);
    const reading = (access.sources || []).filter(source => !source.edit && source.read);
    const permissionLink = [IMPACT_TYPES.FIELD, IMPACT_TYPES.OBJECT].includes(subject.type)
      ? this.link("permission-analysis", {mode: subject.type === IMPACT_TYPES.FIELD ? "field" : "object", subject: subject.apiName})
      : (subject.type === IMPACT_TYPES.FLOW && subject.id ? this.link("permission-analysis", {mode: "flow", subject: subject.id}) : null);
    return h("div", null,
      access.kind === "automatic" ? h("div", {className: "sfi-ix-note sfi-ix-note--info"}, h("strong", null, "Runs by itself"), h("span", null, access.note))
      : h("div", {className: "sfi-ix-access"},
        h("div", {className: "sfi-ix-access__big"},
          h("strong", null, Number.isFinite(access.users) ? access.users.toLocaleString() : "?"), " ",
          h("span", null, `active ${access.users === 1 ? "user" : "users"} ${access.verb || "can edit it"}`)),
        access.kind === "field" ? h("div", {className: "sfi-ix-access__split"},
          h("span", null, h("b", null, access.profiles), access.profiles === 1 ? " profile" : " profiles"),
          h("span", null, h("b", null, access.permissionSets), access.permissionSets === 1 ? " permission set" : " permission sets"),
          h("span", null, h("b", null, access.readers), " can read")) : null),
      access.usersError ? h("p", {className: "tp-muted tp-small"}, `Active users: not available (${access.usersError.message}).`) : null,
      access.grantsError ? h("p", {className: "tp-muted tp-small"}, `Grants: not available (${access.grantsError.message}).`) : null,
      editing.length ? h(Section, {title: "Who grants Edit", aside: String(editing.length)},
        h("ul", {className: "sfi-ix-grants"}, editing.slice(0, 40).map(source => h("li", {key: source.id},
          h("span", {className: "sfi-ix-grants__kind"}, source.kind === "Profile" ? "Profile" : "Perm set"), source.label)))) : null,
      reading.length ? h(Section, {title: "Read only", aside: String(reading.length)},
        h("ul", {className: "sfi-ix-grants is-read"}, reading.slice(0, 20).map(source => h("li", {key: source.id},
          h("span", {className: "sfi-ix-grants__kind"}, source.kind === "Profile" ? "Profile" : "Perm set"), source.label)))) : null,
      access.grants ? h(Section, {title: "Object permissions"},
        h("div", {className: "sfi-r360__compare-wrap"}, h("table", {className: "sfi-r360__compare sfi-oa__grants"},
          h("thead", null, h("tr", null, h("th", null, "Permission"), h("th", null, "Profiles"), h("th", null, "Permission sets"))),
          h("tbody", null, [["read", "Read"], ["create", "Create"], ["edit", "Edit"], ["delete", "Delete"], ["viewAll", "View All"], ["modifyAll", "Modify All"]]
            .map(([key, label]) => h("tr", {key}, h("th", {scope: "row"}, label), h("td", null, access.grants[key].profiles), h("td", null, access.grants[key].permissionSets))))))) : null,
      access.note && access.kind !== "automatic" ? h("p", {className: "tp-muted tp-small"}, access.note) : null,
      permissionLink ? h("a", {className: "tp-link", href: permissionLink, target: this.props.linkTarget, rel: "noopener"},
        "Who has access, path by path, in Permission Analysis →") : null);
  }

  renderData(data, subject) {
    const waiting = this.pending(data, "the data");
    if (waiting) return waiting;
    if (data.state !== "available") return this.unavailable(data, "Salesforce did not count the records.");
    if (data.percent == null) {
      return h("div", {className: "sfi-ix-access"}, h("div", {className: "sfi-ix-access__big"},
        h("strong", null, Number.isFinite(data.records) ? data.records.toLocaleString() : "?"), " ",
        h("span", null, `${subject.label} records in the org`)));
    }
    const max = Math.max(1, ...data.values.map(row => row.count));
    return h("div", null,
      h("div", {className: "sfi-ix-fill"},
        h("div", {className: "sfi-ix-fill__ring",
          // React 15 cannot set a CSS variable inline, so the ring's share is drawn here.
          style: {background: `conic-gradient(var(--sfir-brand-50) ${Math.min(100, data.percent)}%, var(--sfir-n-100) 0)`},
          role: "img",
          "aria-label": `${data.percent}% hold a value`},
        h("strong", null, `${data.percent}%`)),
        h("div", null,
          h("strong", null, `${data.filled.toLocaleString()} of ${data.total.toLocaleString()} records`),
          h("span", null, "hold a value in this field. A change of type, length or values must handle them."))),
      data.values.length ? h(Section, {title: "Values in your data", aside: data.inactive.length ? `${data.inactive.length} not active` : `${data.values.length} shown`},
        h("ul", {className: "tp-bars sfi-ix-values"}, data.values.slice(0, 12).map(row => h("li", {key: row.value, title: `${row.value}: ${row.count.toLocaleString()} records`},
          h("span", {className: "tp-bars__label"}, row.value, row.inactive ? h("span", {className: "sfi-ix-badge sfi-ix-badge--warn"}, "not active") : null),
          h("span", {className: "tp-bars__track"}, h("span", {className: `tp-bars__fill${row.inactive ? " tp-bars__fill--warn" : ""}`, style: {width: `${(row.count / max) * 100}%`}})),
          h("strong", null, row.count.toLocaleString()))))) : null,
      data.valuesError ? h("p", {className: "tp-muted tp-small"}, `Values: not available (${data.valuesError.message}).`) : null,
      h("p", {className: "tp-muted tp-small"}, "Counts only the records your sharing lets you see."));
  }

  renderTests(tests) {
    const waiting = this.pending(tests, "test coverage");
    if (waiting) return waiting;
    if (tests.state !== "available") return this.unavailable(tests, "Salesforce did not return test coverage.");
    const percent = tests.percent;
    return h("div", null,
      percent != null ? h("div", {className: "sfi-ix-cover"},
        h("div", {className: "sfi-ix-cover__bar", role: "img", "aria-label": `${percent}% covered; a deployment needs 75%`},
          h("span", {className: `sfi-ix-cover__fill${percent < 75 ? " is-low" : ""}`, style: {width: `${Math.min(100, percent)}%`}}),
          h("span", {className: "sfi-ix-cover__mark", title: "A deployment needs 75%"})),
        h("div", {className: "sfi-ix-cover__legend"},
          h("strong", null, `${percent}% covered`),
          h("span", null, `${tests.covered.toLocaleString()} of ${(tests.covered + tests.uncovered).toLocaleString()} lines · deploy needs 75%`)))
      : h("div", {className: "sfi-ix-note sfi-ix-note--warn"}, h("strong", null, "No coverage yet"), h("span", null, "No test has run against it in this org. Run its tests to measure it.")),
      h(Section, {title: "Test classes that cover it", aside: String(tests.tests.length)},
        tests.tests.length ? h("ul", {className: "sfi-ix-list sfi-ix-list--plain"}, tests.tests.map(test => h("li", {key: test.id},
          h("span", {className: "sfi-ix-dot sfi-ix-k--code", "aria-hidden": "true"}),
          h("span", null, test.name, h("small", {className: "tp-muted"}, ` · ${plural(test.methods.length, "method")}`)))))
        : h("p", {className: "tp-muted tp-small"}, "None in the last test run.")),
      h("p", {className: "tp-muted tp-small"}, "From the last test run in this org."));
  }

  renderChecklist(report) {
    if (this.state.loading) return this.pending(null, "the checklist");
    const steps = report.checklist || impactChecklist(report);
    const done = steps.filter((step, index) => this.state.checks[index]).length;
    return h("div", null,
      h("div", {className: "sfi-ix-progress"},
        h("span", {className: "sfi-ix-progress__track"}, h("span", {className: "sfi-ix-progress__fill", style: {width: `${(done / steps.length) * 100}%`}})),
        h("span", null, `${done} of ${steps.length} done`)),
      h("ol", {className: "sfi-ix-checklist"}, steps.map((step, index) => h("li", {key: step, className: this.state.checks[index] ? "is-done" : ""},
        h("label", null,
          h("input", {type: "checkbox", checked: Boolean(this.state.checks[index]), onChange: () => this.toggleCheck(index)}),
          h("span", null, step))))),
      h("p", {className: "tp-muted tp-small"}, "Built from the evidence above. Ticks are kept for this browser tab."));
  }

  renderBlindSpots(report) {
    if (this.state.loading) return this.pending(null, "the blind spots");
    const spots = report.blindSpots || blindSpots(report);
    return h("div", null,
      h("p", {className: "tp-small"}, "No source sees everything. Here is what this analysis covers, and what to check by hand."),
      h("ul", {className: "sfi-ix-spots"}, spots.map(spot => h("li", {key: spot.key, className: `sfi-ix-spot sfi-ix-spot--${spot.state}`},
        h("span", {className: "sfi-ix-spot__mark", "aria-hidden": "true"}, SPOT_MARKS[spot.state]),
        h("div", null,
          h("strong", null, spot.title, h("span", {className: "sfi-ix-spot__state"}, {covered: "covered", partial: "partly", missing: "not covered"}[spot.state])),
          h("span", null, spot.text))))));
  }

  renderActions(subject) {
    const {sfHost, linkTarget} = this.props;
    const links = [];
    const add = (label, href, external = false) => href && links.push(h("a", {key: label, className: "tp-action", href, target: external ? "_blank" : linkTarget, rel: "noopener"}, label));
    const metadataType = subject.type;
    const q = [IMPACT_TYPES.FIELD, IMPACT_TYPES.OBJECT].includes(subject.type) ? subject.apiName : subject.id;
    add("Metadata 360", q ? this.link("metadata-360", {type: metadataType, q}) : null);
    if (subject.type === IMPACT_TYPES.FLOW) {
      add("Flow Intelligence", this.link("flow-intelligence", {flowId: subject.flow?.versionId || "", flowDefId: subject.durableId || subject.id || ""}));
      if (subject.flow?.versionId) add("Open in Flow Builder", salesforceLink(sfHost, `/builder_platform_interaction/flowBuilder.app?flowId=${encodeURIComponent(subject.flow.versionId)}`), true);
    }
    if (subject.type === IMPACT_TYPES.APEX_CLASS && subject.id) add("Who has access", this.link("permission-analysis", {mode: "apexClass", subject: subject.id}));
    if (subject.type === IMPACT_TYPES.FIELD) {
      add("Object Manager", salesforceLink(sfHost, `/lightning/setup/ObjectManager/${encodeURIComponent(subject.parent)}/FieldsAndRelationships/${encodeURIComponent(subject.id || subject.name)}/view`));
    } else if (subject.type === IMPACT_TYPES.OBJECT) {
      add("Object Manager", salesforceLink(sfHost, `/lightning/setup/ObjectManager/${encodeURIComponent(subject.apiName)}/Details/view`));
    } else if (subject.type === IMPACT_TYPES.APEX_CLASS || subject.type === IMPACT_TYPES.APEX_TRIGGER) {
      add("Open in Setup", salesforceLink(sfHost, `/lightning/setup/${subject.type === IMPACT_TYPES.APEX_CLASS ? "ApexClasses" : "ApexTriggers"}/page?address=${encodeURIComponent(`/${subject.id}`)}`));
    } else if (subject.type === IMPACT_TYPES.VALIDATION_RULE && subject.parent) {
      add("Open in Setup", salesforceLink(sfHost, `/lightning/setup/ObjectManager/${encodeURIComponent(subject.parent)}/ValidationRules/${encodeURIComponent(subject.id)}/view`));
    }
    const explore = this.props.onAction && [IMPACT_TYPES.FIELD, IMPACT_TYPES.OBJECT, IMPACT_TYPES.FLOW, IMPACT_TYPES.APEX_CLASS, IMPACT_TYPES.APEX_TRIGGER,
      IMPACT_TYPES.VALIDATION_RULE].includes(subject.type) && q;
    return h("div", {className: "sfi-ix-actions", role: "group", "aria-label": "Impact actions"},
      h("button", {type: "button",
        className: `sfi-action sfi-action--primary sfi-ix-copy${this.state.copied ? " is-copied" : ""}`,
        disabled: this.state.loading,
        onClick: () => this.copySummary()}, h(Icon, {name: this.state.copied ? "check" : "inspect", size: 13}), this.state.copied ? "Copied" : "Copy impact summary"),
      h("div", {className: "tp-actions"},
        explore ? h("button", {type: "button", className: "tp-action", onClick: () => this.props.onAction({type: "explore", component: {type: subject.type, q}})},
          "Org Explorer") : null,
        ...links),
      h("p", {className: "sfi-sr-only", "aria-live": "polite"}, this.state.copied ? "Impact summary copied" : ""));
  }
}
