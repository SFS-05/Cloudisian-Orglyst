/* global React */
/* eslint-disable react/prop-types -- React 15 here ships without the PropTypes package (same as other components). */
/**
 * Investigation Center: investigate a Salesforce question and keep the answer.
 *
 * Question → Evidence → Analysis → Result → Related components, shown as each
 * step completes. The answers come from the features that already know them
 * (InvestigationService routes each kind of question); a question none of them
 * answers is handed to the Agent. Investigations are kept in this browser, per
 * org: the question, the component's identity, the result and the names of
 * its evidence sources; never record data or lists of users.
 */
import {investigationsFor, loadEngines, localList} from "./popup-services.js";
import {detectPageContext} from "../shared/page-context.js";
import {Icon, AgentOrb} from "./PopupIcons.js";
import {AGENT_ENABLED} from "../shared/features.js";

const h = React.createElement;
const STEP_MARK = {done: "✓", running: "…", pending: "○", failed: "!", skipped: "–"};

function timeAgo(value) {
  const at = Number(value) || Date.parse(value);
  if (!at) return "";
  const minutes = Math.round((Date.now() - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.round(minutes / 60)}h ago`;
  return new Date(at).toLocaleDateString();
}

export default class InvestigationCenter extends React.Component {
  constructor(props) {
    super(props);
    this.recentKey = `${props.sfHost}_investigations`;
    this.savedKey = `${props.sfHost}_investigationsSaved`;
    const recent = localList.get(this.recentKey);
    const saved = localList.get(this.savedKey);
    const opened = props.initial?.open ? [...saved, ...recent].find(item => item.id === props.initial.open) || null : null;
    this.state = {question: props.initial?.question || "",
      live: null,
      running: false,
      viewing: opened,
      recent,
      saved,
      list: saved.length && !recent.length ? "saved" : "recent"};
    this.controller = null;
    this.mounted = false;
    this.lib = null;
  }

  componentDidMount() {
    this.mounted = true;
    loadEngines().then(lib => {
      this.lib = lib;
      if (this.mounted) this.forceUpdate();
      if (this.props.initial?.question && this.props.initial?.run !== false) this.run();
    });
    if (!this.props.initial?.question) this.input?.focus();
  }

  componentWillUnmount() {
    this.mounted = false;
    this.controller?.abort();
  }

  run = async event => {
    event?.preventDefault();
    const question = this.state.question.trim();
    if (!question || this.state.running) return;
    this.controller?.abort();
    this.controller = new AbortController();
    const signal = this.controller.signal;
    this.setState({running: true, viewing: null, live: null});
    try {
      const {sfHost, sfConn, apiVersion} = this.props;
      const service = await investigationsFor(sfHost, sfConn, apiVersion);
      const result = await service.run(question, {context: detectPageContext(this.props.contextUrl || ""),
        signal,
        onStep: live => this.mounted && !signal.aborted && this.setState({live})});
      if (!this.mounted || signal.aborted) return;
      const stored = this.lib.storableInvestigation(result);
      const recent = this.lib.rememberInvestigation(this.state.recent, stored, this.lib.INVESTIGATION_LIMITS.recent);
      localList.set(this.recentKey, recent);
      this.setState({live: result, running: false, recent, list: "recent"});
      this.props.onAnalyzed?.({key: `investigation:${result.id}`,
        group: "Investigation",
        label: result.title,
        detail: result.result?.headline || "Investigation",
        action: {type: "investigate", open: result.id}});
    } catch (error) {
      if (this.mounted && !signal.aborted) {
        this.setState({running: false,
          live: {question,
            status: "failed",
            steps: [],
            evidence: [],
            related: [],
            limitations: [],
            result: {headline: "The investigation could not run", summary: error.message}}});
      }
    }
  };

  isSaved(id) {
    return this.state.saved.some(item => item.id === id);
  }

  toggleSave = investigation => {
    const saved = this.isSaved(investigation.id) ? this.state.saved.filter(item => item.id !== investigation.id)
      : this.lib.rememberInvestigation(this.state.saved, investigation.steps ? this.lib.storableInvestigation(investigation, {saved: true})
      : {...investigation, saved: true}, this.lib.INVESTIGATION_LIMITS.saved);
    localList.set(this.savedKey, saved);
    this.setState({saved});
  };

  remove = investigation => {
    const recent = this.state.recent.filter(item => item.id !== investigation.id);
    const saved = this.state.saved.filter(item => item.id !== investigation.id);
    localList.set(this.recentKey, recent);
    localList.set(this.savedKey, saved);
    this.setState({recent, saved, viewing: this.state.viewing?.id === investigation.id ? null : this.state.viewing});
  };

  askAgent(investigation) {
    const component = investigation.component ? ` It concerns the ${investigation.component.type} ${investigation.component.apiName}.` : "";
    const found = investigation.result?.headline && investigation.status !== "agent" ? ` Orglyst's evidence so far: ${investigation.result.headline}.` : "";
    this.props.onAction({type: "agent", question: `${investigation.question}${component}${found}`});
  }

  // --- render ------------------------------------------------------------------------

  render() {
    const {question, running, live, viewing} = this.state;
    const examples = this.lib?.INVESTIGATION_EXAMPLES || [];
    return h("section", {className: "sfi-workspace sfi-investigations", "aria-label": "Investigation Center"},
      h("div", {className: "sfi-workspace__bar"},
        h("button", {type: "button", className: "sfi-back", onClick: this.props.onBack, "aria-label": `Back to ${this.props.backLabel || "Command"}`},
          h(Icon, {name: "back", size: 13}), h("span", {className: "sfi-back__label"}, this.props.backLabel || "Command")),
        h("h2", {className: "sfi-workspace__title"}, h(Icon, {name: "investigate", size: 14}), "Investigation Center")),
      h("form", {className: "sfi-inv__form", onSubmit: this.run},
        h("label", {className: "sfi-workspace__lede", htmlFor: "sfi-inv-question"},
          "Ask a Salesforce question. Orglyst gathers the evidence, analyzes it, and keeps the result."),
        h("div", {className: "sfi-inv__ask"},
          h("input", {id: "sfi-inv-question",
            ref: element => { this.input = element; },
            type: "text",
            className: "sfi-explorer__input",
            placeholder: "Why can't John edit Account?",
            value: question,
            onChange: event => this.setState({question: event.target.value}),
            onKeyDown: event => event.stopPropagation()}),
          h("button", {type: "submit", className: "sfi-primary", disabled: running || !question.trim()}, running ? "Investigating…" : "Investigate"))),
      !live && !viewing ? h("div", {className: "sfi-chips", "aria-label": "Example questions"}, examples.map(example => h("button", {key: example,
        type: "button",
        className: "sfi-chip",
        onClick: () => this.setState({question: example}, () => this.input?.focus())}, example))) : null,
      live ? this.renderInvestigation(live, {live: true}) : (viewing ? this.renderInvestigation(viewing, {live: false}) : null),
      this.renderLists());
  }

  renderInvestigation(investigation, {live}) {
    const result = investigation.result;
    const saved = investigation.id && this.isSaved(investigation.id);
    const finished = !live || ["complete", "partial", "failed", "agent", "unanswered"].includes(investigation.status);
    return h("article", {className: `sfi-inv sfi-inv--${investigation.status || "running"}`, "aria-label": "Investigation"},
      h("h3", {className: "sfi-inv__question"}, investigation.question),
      !live && investigation.at ? h("p", {className: "sfi-x__meta"}, `Investigated ${timeAgo(investigation.at)}${investigation.saved || saved ? " · saved" : ""}`) : null,
      live && investigation.steps?.length ? h("ol", {className: "sfi-inv__steps", "aria-label": "Steps"}, investigation.steps.map(step => h("li", {key: step.id,
        className: `sfi-inv__step is-${step.state}`},
      h("span", {className: "sfi-inv__mark", "aria-hidden": "true"}, STEP_MARK[step.state] || "○"),
      h("span", {className: "sfi-inv__step-label"}, step.label),
      step.detail ? h("span", {className: "sfi-inv__step-detail"}, step.detail) : null))) : null,
      result ? h("div", {className: "sfi-inv__result", role: "status"},
        h("strong", {className: "sfi-inv__headline"}, result.headline),
        result.summary ? h("p", null, result.summary) : null,
        (result.groups || []).length ? h("ul", {className: "sfi-x__list"}, result.groups.map(group => h("li", {key: group.label},
          h("span", null, `${group.count} ${group.label}`), h("span", {className: "sfi-x__meta"}, group.items.join(", "))))) : null,
        (result.findings || []).length ? h("ul", {className: "sfi-x__risks"}, result.findings.map(finding => h("li", {key: finding.title},
          h("span", {className: `sfi-signal sfi-signal--${finding.severity === "high" ? "high-impact" : "review-recommended"}`}, finding.severity),
          h("strong", null, finding.title)))) : null) : null,
      (investigation.evidence || []).length ? h("details", {className: "sfi-evidence", open: !live ? undefined : false},
        h("summary", null, `Evidence: ${investigation.evidence.length} reference${investigation.evidence.length === 1 ? "" : "s"}`),
        h("ul", null, investigation.evidence.map((item, index) => h("li", {key: index}, h("strong", null, item.source), item.detail ? ` · ${item.detail}` : "")))) : null,
      (investigation.limitations || []).map((note, index) => h("p", {key: index, className: "sfi-x__note"}, note)),
      (investigation.related || []).length ? h("div", {className: "sfi-chips", "aria-label": "Related components"},
        h("span", {className: "sfi-chips__label"}, "Related"),
        investigation.related.map((item, index) => this.renderRelated(item, index, investigation))) : null,
      finished ? h("div", {className: "sfi-inv__actions"},
        investigation.id ? h("button", {type: "button",
          className: `sfi-secondary${saved ? " is-on" : ""}`,
          "aria-pressed": saved ? "true" : "false",
          onClick: () => this.toggleSave(investigation)}, saved ? "Saved" : "Save investigation") : null,
        AGENT_ENABLED ? h("button", {type: "button", className: "sfi-secondary", onClick: () => this.askAgent(investigation)}, h(AgentOrb, {size: "xs"}), "Ask the Agent")
        : null,
        !live ? h("button", {type: "button", className: "sfi-secondary", onClick: () => this.setState({question: investigation.question}, () => this.run())}, "Run again")
        : null,
        !live ? h("button", {type: "button", className: "sfi-link-button", onClick: () => this.remove(investigation)}, "Delete") : null) : null);
  }

  renderRelated(item, index, investigation) {
    if (item.component) {
      return h("button", {key: index,
        type: "button",
        className: "sfi-chip",
        title: "Open in Org Explorer 360",
        onClick: () => this.props.onExplore({type: item.component.type, q: this.lib?.explorerQuery(item.component) || item.component.id || item.component.apiName})}, item.label);
    }
    if (item.href) {
      const params = new URLSearchParams({host: this.props.sfHost, ...item.href.params});
      return h("a", {key: index, className: "sfi-chip", href: `${item.href.page}.html?${params}`, target: this.props.linkTarget, rel: "noopener"}, item.label);
    }
    if (item.agent && AGENT_ENABLED) return h("button", {key: index, type: "button", className: "sfi-chip", onClick: () => this.askAgent(investigation)}, item.label);
    return null;
  }

  renderLists() {
    const {list, recent, saved} = this.state;
    const items = list === "saved" ? saved : recent;
    return h("section", {className: "sfi-inv__lists", "aria-label": "My investigations"},
      h("div", {className: "sfi-seg", role: "tablist", "aria-label": "My investigations"},
        [["recent", `Recent ${recent.length}`], ["saved", `Saved ${saved.length}`]].map(([id, label]) => h("button", {key: id,
          type: "button",
          role: "tab",
          className: `sfi-seg__item${list === id ? " is-active" : ""}`,
          "aria-selected": list === id ? "true" : "false",
          onClick: () => this.setState({list: id})}, label))),
      items.length ? h("ul", {className: "sfi-recent"}, items.map(item => h("li", {key: item.id},
        h("button", {type: "button", onClick: () => this.setState({viewing: item, live: null, question: item.question})}, item.title),
        h("span", null, `${item.status === "complete" ? "" : `${item.status} · `}${timeAgo(item.at)}`))))
      : h("p", {className: "sfi-empty"}, list === "saved" ? "Saved investigations appear here." : "Investigations you run appear here."));
  }
}
