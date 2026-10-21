/* global React */
/* eslint-disable react/prop-types -- React 15 here ships without the PropTypes package (same as other components). */
/**
 * Object & impact ("Analyze object" and "Analyze impact" in one): what an
 * object is made of, and what a change to it would reach.
 *
 * Impact: a change risk scored from evidence, with every reason and what was
 * not measured, and the checklist to follow before changing it. Automation:
 * flows, Apex triggers, validation rules and approval processes that run on
 * it. Access: who holds each object permission. References: the components
 * that use it or its custom fields. Field health: how full every field is
 * across all records (measured on request). Every number names its source.
 */
import {servicesFor} from "./popup-services.js";
import {Icon} from "./PopupIcons.js";
import {ago, count, Section, PartError, Hero, Stats, Mix, Tabs} from "./DashboardBlocks.js";

const h = React.createElement;
const RISK_TONES = Object.freeze({Low: "ok", Medium: "warn", High: "high", Critical: "high"});
const FILL_FILTERS = Object.freeze([["all", "All"], ["empty", "Never filled"], ["low", "Under 10%"], ["full", "Always filled"]]);
const FIELD_GROUPS = new Map([
  ["Text", ["string", "textarea", "email", "phone", "url", "encryptedstring"]],
  ["Number", ["double", "int", "long", "currency", "percent"]],
  ["Picklist", ["picklist", "multipicklist", "combobox"]],
  ["Lookup", ["reference"]],
  ["Date & time", ["date", "datetime", "time"]],
  ["Checkbox", ["boolean"]]
].flatMap(([group, types]) => types.map(type => [type, group])));

function fieldMix(fields) {
  const counts = new Map();
  for (const field of fields) counts.set(FIELD_GROUPS.get(field.type) || "Other", (counts.get(FIELD_GROUPS.get(field.type) || "Other") || 0) + 1);
  return [...counts.entries()].map(([group, value]) => ({group, count: value})).sort((a, b) => b.count - a.count);
}

export default class ObjectAnalysis extends React.Component {
  constructor(props) {
    super(props);
    const initial = props.initial || {};
    this.state = {input: initial.objectApiName || "",
      objects: [],
      loading: false,
      error: null,
      analysis: null,
      tab: initial.tab || "impact",
      fill: null,
      fillFilter: "all",
      fieldText: ""};
    this.controller = null;
    this.mounted = false;
  }

  componentDidMount() {
    this.mounted = true;
    const {initial} = this.props;
    if (initial?.objectApiName) this.analyze(initial.objectApiName, initial.tab);
    else this.loadObjects();
  }

  componentWillUnmount() {
    this.mounted = false;
    this.controller?.abort();
  }

  set(update, callback) {
    if (this.mounted) this.setState(update, callback);
  }

  services() {
    const {sfHost, sfConn, apiVersion} = this.props;
    return servicesFor(sfHost, sfConn, apiVersion);
  }

  async loadObjects() {
    try {
      const {capabilities} = await this.services();
      const global = await capabilities.describeGlobal();
      const objects = (global?.sobjects || []).filter(item => item.queryable && (item.layoutable || item.custom) && !item.customSetting)
        .map(item => ({name: item.name, label: item.label}));
      this.set({objects});
    } catch {
      // The list only helps typing; an API name still works.
    }
  }

  async analyze(objectApiName, tab = "impact") {
    this.controller?.abort();
    this.controller = new AbortController();
    const signal = this.controller.signal;
    this.set({loading: true, error: null, analysis: null, fill: null, tab: tab || "impact", input: objectApiName});
    try {
      const {objectAnalysis} = await this.services();
      const analysis = await objectAnalysis.analyze(objectApiName, {signal});
      if (signal.aborted) return;
      this.props.onAnalyzed?.(analysis);
      this.set({analysis, loading: false}, () => (tab === "fields" ? this.measure() : null));
    } catch (error) {
      if (!signal.aborted && error?.category !== "cancelled") this.set({loading: false, error});
    }
  }

  async measure() {
    const {analysis} = this.state;
    if (!analysis) return;
    this.set({fill: {loading: true, progress: null}});
    try {
      const {objectAnalysis} = await this.services();
      const value = await objectAnalysis.fillRates(analysis, {signal: this.controller.signal,
        onProgress: progress => this.set({fill: {loading: true, progress}})});
      this.set({fill: {value}});
    } catch (error) {
      if (error?.category !== "cancelled") this.set({fill: {error}});
    }
  }

  link(page, params) {
    return `${page}.html?${new URLSearchParams({host: this.props.sfHost, ...params})}`;
  }

  // --- render ------------------------------------------------------------------------

  render() {
    const {analysis, loading, error} = this.state;
    return h("section", {className: "sfi-workspace sfi-oa", "aria-label": "Object & impact"},
      h("div", {className: "sfi-workspace__bar"},
        h("button", {type: "button", className: "sfi-back", onClick: () => this.props.onBack(), "aria-label": `Back to ${this.props.backLabel || "Command"}`},
          h(Icon, {name: "back", size: 13}), h("span", {className: "sfi-back__label"}, this.props.backLabel || "Command")),
        h("h2", {className: "sfi-workspace__title"}, h(Icon, {name: "cube", size: 14}), "Object & impact")),
      loading ? h("p", {className: "sfi-loading", role: "status"}, "Reading the object, its automation, access and references…") : null,
      error ? h("p", {className: "tp-warning", role: "alert"}, error.message || "Salesforce did not answer.") : null,
      analysis ? this.renderAnalysis(analysis) : (loading ? null : this.renderChoose()));
  }

  renderChoose() {
    const {input, objects} = this.state;
    return h("form", {onSubmit: event => {
      event.preventDefault();
      if (input.trim()) this.analyze(input.trim());
    }},
    h("p", {className: "sfi-workspace__lede"}, "Everything that decides what a change to an object would affect: its records, automation, "
      + "access, references and field usage, with a change risk built from that evidence."),
    h("div", {className: "sfi-explorer__search"},
      h("input", {className: "sfi-explorer__input",
        list: "sfi-oa-objects",
        "aria-label": "Object API name",
        placeholder: "Account, Opportunity, Project__c…",
        value: input,
        onChange: event => this.set({input: event.target.value})}),
      h("datalist", {id: "sfi-oa-objects"}, objects.map(item => h("option", {key: item.name, value: item.name}, item.label))),
      h("button", {type: "submit", className: "sfi-action sfi-action--primary", disabled: !input.trim()}, "Analyze")));
  }

  renderAnalysis(analysis) {
    const {tab} = this.state;
    const {risk, counts, records, automation, references, access, layouts} = analysis;
    const referenced = references.value?.total;
    return h("div", {className: "sfi-oa__body"},
      h(Hero, {eyebrow: analysis.custom ? "Custom object" : "Standard object",
        title: analysis.label,
        code: analysis.objectApiName,
        chips: [{label: `Change risk: ${risk.level}`, tone: RISK_TONES[risk.level], title: `Score ${risk.score}, from the evidence below`},
          analysis.keyPrefix ? {label: `Prefix ${analysis.keyPrefix}`} : null]}),
      h(Stats, {items: [
        {label: "Records", value: records.value != null ? records.value.toLocaleString() : null, title: records.error?.message},
        {label: "Fields", value: counts.fields, hint: `${counts.custom} custom · ${counts.required} required`},
        {label: "Active automation", value: automation.active, hint: "flows, triggers, rules, approvals", tone: automation.active >= 5 ? "warn" : null},
        {label: "Referenced by", value: referenced ?? null, hint: references.value ? "components" : "not measured", title: references.error?.message},
        {label: "Users who can edit", value: access.editors?.value ?? null, hint: "active users", title: access.editors?.error?.message},
        {label: "Page layouts", value: layouts.value ?? null, hint: `${count(counts.recordTypes, "record type")}`}]}),
      h(Tabs, {label: "Object & impact sections",
        active: tab,
        onSelect: next => this.set({tab: next}),
        tabs: [{id: "impact", label: "Impact"},
          {id: "automation", label: "Automation", badge: automation.active},
          {id: "access", label: "Access"},
          {id: "references", label: "References", badge: referenced ?? null},
          {id: "fields", label: "Field health"}]}),
      h("div", {className: "sfi-x__panel", role: "tabpanel", "aria-label": tab}, this.renderTab(tab, analysis)),
      h("div", {className: "tp-actions", role: "group", "aria-label": "Object actions"},
        this.props.onAction ? h("button", {type: "button",
          className: "tp-action",
          onClick: () => this.props.onAction({type: "explore", component: {type: "CustomObject", q: analysis.objectApiName}})}, "Explore in Org Explorer") : null,
        h("a", {className: "tp-action", href: this.link("permission-analysis", {mode: "object", subject: analysis.objectApiName}), target: this.props.linkTarget, rel: "noopener"},
          "Who can access it"),
        h("a", {className: "tp-action", href: this.link("inspect", {objectType: analysis.objectApiName}), target: this.props.linkTarget, rel: "noopener"}, "Inspect object"),
        h("a", {className: "tp-action", href: this.link("metadata-360", {type: "CustomObject", q: analysis.objectApiName}), target: this.props.linkTarget, rel: "noopener"},
          "Metadata 360"),
        h("a", {className: "tp-action",
          href: `https://${this.props.sfHost}/lightning/setup/ObjectManager/${encodeURIComponent(analysis.objectApiName)}/Details/view`,
          target: this.props.linkTarget,
          rel: "noopener"}, "Object Manager")),
      h("p", {className: "tp-foot"}, `From Salesforce, not AI · read ${ago(analysis.retrievedAt)}`));
  }

  renderTab(tab, analysis) {
    switch (tab) {
      case "automation": return this.renderAutomation(analysis.automation);
      case "access": return this.renderAccess(analysis);
      case "references": return this.renderReferences(analysis.references);
      case "fields": return this.renderFields(analysis);
      default: return this.renderImpact(analysis);
    }
  }

  renderImpact(analysis) {
    const {risk, checklist, references} = analysis;
    const groups = references.value?.groups || [];
    return h("div", null,
      h("div", {className: `sfi-oa__risk sfi-oa__risk--${risk.level.toLowerCase()}`},
        h("strong", null, risk.level),
        h("span", null, risk.reasons.length ? `Change risk, from ${count(risk.reasons.length, "reason")}` : "No risk found in the evidence that was read")),
      risk.reasons.length ? h("ul", {className: "sfi-oa__reasons"}, risk.reasons.map(item => h("li", {key: item.reason},
        h("span", {className: "sfi-oa__points", title: "Points toward the risk score"}, `+${item.points}`), item.reason))) : null,
      risk.unknown.length ? h("p", {className: "tp-muted tp-small"}, `Not measured: ${risk.unknown.join(", ")}. A part that was not measured is never counted as safe.`)
      : null,
      h(Section, {title: "Before you change it"},
        h("ol", {className: "sfi-oa__checklist"}, checklist.map(step => h("li", {key: step}, step)))),
      groups.length ? h(Section, {title: "What a change reaches", aside: count(references.value.total, "component")},
        h("ul", {className: "tp-bars"}, groups.slice(0, 8).map(group => h("li", {key: group.label},
          h("span", {className: "tp-bars__label"}, group.label),
          h("span", {className: "tp-bars__track"}, h("span", {className: "tp-bars__fill", style: {width: `${(group.count / groups[0].count) * 100}%`}})),
          h("strong", null, group.count))))) : null);
  }

  renderAutomation(automation) {
    const list = (title, items, error, render, empty) => h(Section, {title, aside: items ? `${items.filter(item => item.active).length} active of ${items.length}` : null},
      error && !items ? h(PartError, {error}) : null,
      items ? (items.length ? h("ul", {className: "sfi-oa__list"}, items.map(item => h("li", {key: item.id || item.name, className: item.active ? "" : "is-inactive"},
        render(item), item.active ? null : h("span", {className: "tp-chip"}, "Inactive")))) : h("p", {className: "tp-muted tp-small"}, empty)) : null);
    return h("div", null,
      list("Record-triggered flows", automation.flows, automation.flowsError,
        flow => h("a", {href: this.link("flow-intelligence", {flowId: flow.versionId || "", flowDefId: flow.id}), target: this.props.linkTarget, rel: "noopener"},
          flow.label, h("small", {className: "tp-muted"}, ` ${flow.trigger || ""}`)), "No record-triggered flow."),
      list("Apex triggers", automation.triggers, automation.triggersError, trigger => h("span", null, trigger.name), "No Apex trigger."),
      list("Validation rules", automation.validationRules, automation.validationRulesError,
        rule => h("span", null, h("strong", null, rule.name), rule.message ? h("small", {className: "tp-muted"}, ` · "${rule.message}"`) : null),
        "No validation rule."),
      list("Approval processes", automation.approvals, automation.approvalsError, process => h("span", null, process.name), "No approval process."));
  }

  renderAccess(analysis) {
    const {access} = analysis;
    const rows = [["read", "Read"], ["create", "Create"], ["edit", "Edit"], ["delete", "Delete"], ["viewAll", "View All"], ["modifyAll", "Modify All"]];
    return h("div", null,
      h(Stats, {items: [{label: "Active users who can read", value: access.readers?.value ?? null, title: access.readers?.error?.message},
        {label: "Active users who can edit", value: access.editors?.value ?? null, title: access.editors?.error?.message}]}),
      access.grants ? h("div", {className: "sfi-r360__compare-wrap"}, h("table", {className: "sfi-r360__compare sfi-oa__grants"},
        h("thead", null, h("tr", null, h("th", null, "Permission"), h("th", null, "Profiles"), h("th", null, "Permission sets"))),
        h("tbody", null, rows.map(([key, label]) => h("tr", {key},
          h("th", {scope: "row"}, label),
          h("td", null, access.grants[key].profiles),
          h("td", null, access.grants[key].permissionSets))))))
      : h(PartError, {error: access.grantsError}),
      h("p", {className: "tp-muted tp-small"}, access.note),
      h("a", {className: "tp-link", href: this.link("permission-analysis", {mode: "object", subject: analysis.objectApiName}), target: this.props.linkTarget, rel: "noopener"},
        "See every user and the exact grant in Permission Analysis →"));
  }

  renderReferences(references) {
    if (!references.value) return h(PartError, {error: references.error});
    const {groups, total, fieldsChecked} = references.value;
    return h("div", null,
      h("p", {className: "tp-small"}, total
        ? `${count(total, "component")} reference this object or one of its ${count(fieldsChecked, "custom field")}.`
        : "Nothing references this object's custom fields in Salesforce's dependency index."),
      references.note ? h("p", {className: "tp-muted tp-small"}, references.note) : null,
      groups.map(group => h(Section, {key: group.label, title: group.label, aside: String(group.count)},
        h("ul", {className: "sfi-oa__list"}, group.items.slice(0, 25).map(item => h("li", {key: item.id},
          h("span", null, item.name), item.via ? h("small", {className: "tp-muted"}, ` uses ${item.via}`) : null))),
        group.items.length > 25 ? h("p", {className: "tp-muted tp-small"}, `and ${group.count - 25} more`) : null)),
      h("p", {className: "tp-muted tp-small"}, "Source: MetadataComponentDependency (Salesforce's dependency index). It does not list reports or "
        + "references from code it cannot parse."));
  }

  renderFields(analysis) {
    const {fill, fillFilter, fieldText} = this.state;
    const records = analysis.records.value;
    const mix = fieldMix(analysis.fields);
    const value = fill?.value;
    const needle = fieldText.trim().toLowerCase();
    const rows = value ? value.rows.filter(row => ({all: true,
      empty: row.filled === 0,
      low: row.percent != null && row.percent < 10,
      full: row.percent === 100})[fillFilter] && (!needle || `${row.label} ${row.name}`.toLowerCase().includes(needle))) : [];
    return h("div", null,
      h(Section, {title: "Field types", aside: count(analysis.fields.length, "field")}, h(Mix, {parts: mix})),
      h(Section, {title: "How full each field is"},
        value ? null : h("p", {className: "tp-small"}, "Counts how many records have a value in each field, across all "
          + `${records != null ? records.toLocaleString() : ""} records. Fields nobody fills are candidates for cleanup.`),
        !value && !fill?.loading ? h("button", {type: "button", className: "sfi-action sfi-action--primary", onClick: () => this.measure()},
          records != null && records > 2_000_000 ? "Measure (large object: this can take a while)" : "Measure field fill rate") : null,
        fill?.loading ? h("p", {className: "sfi-loading", role: "status"},
          fill.progress ? `Counting… ${fill.progress.done} of ${count(fill.progress.total, "batch", "batches")}` : "Counting…") : null,
        fill?.error ? h("p", {className: "tp-warning", role: "alert"}, fill.error.message) : null,
        value ? h("div", null,
          h(Stats, {items: [{label: "Fields measured", value: value.measured},
            {label: "Never filled", value: value.empty, tone: value.empty ? "warn" : null},
            {label: "Always filled", value: value.full},
            {label: "Records counted", value: value.total != null ? value.total.toLocaleString() : null}]}),
          h("div", {className: "sfi-chips", role: "group", "aria-label": "Filter by fill rate"}, FILL_FILTERS.map(([id, label]) => h("button", {key: id,
            type: "button",
            className: `sfi-chip${fillFilter === id ? " is-active" : ""}`,
            "aria-pressed": fillFilter === id ? "true" : "false",
            onClick: () => this.set({fillFilter: id})}, label))),
          h("input", {type: "search",
            className: "sfi-explorer__input sfi-r360__filter",
            "aria-label": "Search fields",
            placeholder: "Search fields",
            value: fieldText,
            onChange: event => this.set({fieldText: event.target.value})}),
          h("ul", {className: "tp-bars sfi-oa__fill"}, rows.map(row => h("li", {key: row.name, title: row.error || `${row.name}: ${row.filled ?? "?"} of ${row.total ?? "?"}`},
            h("span", {className: "tp-bars__label"}, row.label, row.custom ? h("small", null, " custom") : null),
            h("span", {className: "tp-bars__track"}, row.percent ? h("span", {className: `tp-bars__fill${row.percent < 10 ? " tp-bars__fill--warn" : ""}`,
              style: {width: `${row.percent}%`}}) : null),
            h("strong", null, row.percent == null ? "—" : `${row.percent}%`)))),
          value.skipped ? h("p", {className: "tp-muted tp-small"}, `${count(value.skipped, "field")} cannot be counted (long text, formulas Salesforce does not aggregate).`)
          : null,
          h("p", {className: "tp-muted tp-small"}, `Source: ${value.evidence}.`)) : null));
  }
}
