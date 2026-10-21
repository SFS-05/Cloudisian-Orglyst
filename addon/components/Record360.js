/* global React */
/* eslint-disable react/prop-types -- React 15 here ships without the PropTypes package (same as other components). */
/**
 * Record 360 ("Inspect record"): one record, everything about it, in the popup.
 *
 * Fields: every field you can read with its value; lookups open the related
 * record here. Related: the records under it, counted per relationship, with
 * the latest of each. History: who changed which field and when. Access: your
 * access as Salesforce decides it, and why. Duplicates: records of the same
 * object with the same name. Compare: every field next to another record.
 * Each tab loads when opened; every part says when Salesforce did not answer.
 * Without a record it starts on a guide: find a record by name, Id or URL,
 * or pick one of the records you viewed last.
 */
import {servicesFor} from "./popup-services.js";
import {Icon} from "./PopupIcons.js";
import {ago, dateTime, count, initials, Badge, Section, PartError, Hero, Stats, Tabs} from "./DashboardBlocks.js";
import {recordIdFrom} from "../shared/record-360-service.js";

const h = React.createElement;
const FIELD_FILTERS = Object.freeze([["all", "All"], ["filled", "Filled"], ["empty", "Empty"], ["editable", "You can edit"], ["custom", "Custom"],
  ["formula", "Formula"], ["changed", "Changed"]]);
const FIELD_PAGE = 60;
const SEARCH_DELAY = 250;
/** The start screen's three steps, and what each tab of a record shows. */
const STEPS = Object.freeze([
  ["Find the record", "Type its name, or paste its Id or the URL from your browser's address bar."],
  ["See it at a glance", "The top shows the owner, how complete the record is, its related records and recent changes."],
  ["Go deeper with the tabs", "Click a lookup or a related record to open it here; Back takes you to the previous one."]]);
const TAB_GUIDE = Object.freeze([
  ["Fields", "layers", "Every field you can read with its value. Filter to empty, editable, custom or changed fields."],
  ["Related", "link", "The records under it, counted per related list. Open a list for its latest records."],
  ["History", "history", "Who changed which field and when: old value → new value."],
  ["Access", "lock", "Whether you can read, edit, delete and transfer it, and why."],
  ["Duplicates", "target", "Other records of the same object with the same name."],
  ["Compare", "compare", "Every field next to another record, with the differences marked."]]);
const OBJECT_TONES = Object.freeze({Account: 0, Contact: 1, Opportunity: 2, Lead: 3, Case: 4});

/** A color per object (0–5), the same every time, so records of one object look alike in a list. */
function objectTone(objectApiName) {
  const name = String(objectApiName || "");
  if (name in OBJECT_TONES) return OBJECT_TONES[name];
  return [...name].reduce((sum, character) => sum + character.charCodeAt(0), 0) % 6;
}

export default class Record360 extends React.Component {
  constructor(props) {
    super(props);
    const initial = props.initial || {};
    this.state = {input: initial.recordId || "",
      loading: false,
      error: null,
      view: null,
      tab: initial.tab || "fields",
      parts: {},
      relatedOpen: {},
      showEmpty: false,
      fieldText: "",
      fieldFilter: "all",
      fieldLimit: FIELD_PAGE,
      compareInput: "",
      showSame: false,
      copied: false,
      // The start screen: records matching what was typed, and the ones you viewed last.
      matches: null,
      active: 0,
      recent: null};
    // Records opened from one another (a lookup, a related record): Back walks back through them.
    this.trail = [];
    // Tab loads in flight (record:tab), so a tab is never loaded twice at once.
    this.inflight = new Set();
    this.controller = null;
    this.searchController = null;
    this.searchTimer = null;
    this.mounted = false;
  }

  componentDidMount() {
    this.mounted = true;
    const {initial} = this.props;
    if (initial?.recordId) this.open(initial.recordId, initial.objectApiName || null, initial.tab || "fields");
    else this.loadRecent();
  }

  componentWillUnmount() {
    this.mounted = false;
    clearTimeout(this.searchTimer);
    this.controller?.abort();
    this.searchController?.abort();
  }

  async loadRecent() {
    this.set({recent: {loading: true}});
    try {
      const {record360} = await this.services();
      this.set({recent: {rows: await record360.recentRecords()}});
    } catch (error) {
      if (error?.category !== "cancelled") this.set({recent: {error}});
    }
  }

  /** What was typed: an Id or URL opens as it is; two or more letters search record names. */
  typed(value) {
    clearTimeout(this.searchTimer);
    this.searchController?.abort();
    const term = value.trim();
    if (recordIdFrom(term) || term.length < 2) {
      this.set({input: value, matches: null, active: 0});
      return;
    }
    this.set({input: value, active: 0, matches: {term, loading: true, rows: this.state.matches?.rows || []}});
    this.searchTimer = setTimeout(() => this.search(term), SEARCH_DELAY);
  }

  async search(term) {
    this.searchController?.abort();
    const controller = new AbortController();
    this.searchController = controller;
    try {
      const {record360} = await this.services();
      // Custom objects you viewed lately and the object you're on are searched too.
      const objects = [this.props.initial?.objectApiName, ...(this.state.recent?.rows || []).map(row => row.objectApiName)].filter(Boolean);
      const rows = await record360.findRecords(term, {objects, signal: controller.signal});
      if (!controller.signal.aborted) this.set({matches: {term, rows}, active: 0});
    } catch (error) {
      if (!controller.signal.aborted && error?.category !== "cancelled") this.set({matches: {term, rows: [], error}});
    }
  }

  pick(row) {
    clearTimeout(this.searchTimer);
    this.searchController?.abort();
    this.set({matches: null, active: 0});
    this.open(row.id, row.objectApiName || null);
  }

  submit = event => {
    event.preventDefault();
    const term = this.state.input.trim();
    if (!term) return;
    if (recordIdFrom(term)) {
      this.open(term);
      return;
    }
    const {matches, active} = this.state;
    const rows = matches?.rows || [];
    if (matches && !matches.loading && matches.term === term && rows.length) this.pick(rows[active] || rows[0]);
    else if (term.length >= 2) {
      clearTimeout(this.searchTimer);
      this.search(term);
    }
  };

  /** Up and down move through the matches; Enter opens the one marked. */
  keyDown = event => {
    const rows = this.state.matches?.rows || [];
    if (!rows.length || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
    event.preventDefault();
    const step = event.key === "ArrowDown" ? 1 : -1;
    this.set({active: (this.state.active + step + rows.length) % rows.length});
  };

  set(update, callback) {
    if (this.mounted) this.setState(update, callback);
  }

  async services() {
    const {sfHost, sfConn, apiVersion} = this.props;
    return servicesFor(sfHost, sfConn, apiVersion);
  }

  async open(input, objectApiName = null, tab = "fields", {push = false} = {}) {
    this.controller?.abort();
    this.controller = new AbortController();
    const signal = this.controller.signal;
    if (push && this.state.view) this.trail.push({recordId: this.state.view.recordId, objectApiName: this.state.view.objectApiName, tab: this.state.tab});
    // Another record starts at the top, not where the last one's fields were scrolled to.
    this.root?.closest(".main")?.scrollTo?.({top: 0});
    this.set({loading: true,
      error: null,
      view: null,
      parts: {},
      relatedOpen: {},
      tab,
      fieldText: "",
      fieldFilter: "all",
      fieldLimit: FIELD_PAGE,
      compareInput: "",
      copied: false});
    try {
      const {record360} = await this.services();
      const view = await record360.open(input, {objectApiName, signal});
      if (signal.aborted) return;
      this.props.onOpened?.(view);
      // The open tab first; History and Related also feed the header's numbers, so they load too.
      this.set({view, loading: false, input: view.recordId}, () => [tab, "history", "related"].forEach(name => this.load(name)));
    } catch (error) {
      if (!signal.aborted && error?.category !== "cancelled") this.set({loading: false, error});
    }
  }

  back = () => {
    const previous = this.trail.pop();
    if (previous) this.open(previous.recordId, previous.objectApiName, previous.tab);
    else this.props.onBack();
  };

  backLabel() {
    return this.trail.length ? "Previous record" : (this.props.backLabel || "Command");
  }

  showTab(tab) {
    this.set({tab});
    this.load(tab);
  }

  /** Loads a tab's evidence once; History also feeds the "Changed" field filter. */
  async load(tab) {
    const {view, parts} = this.state;
    const key = `${view?.recordId}:${tab}`;
    if (!view || parts[tab] || this.inflight.has(key)) return;
    const loaders = {
      related: services => services.record360.related(view, {signal: this.controller.signal}),
      history: services => services.record360.history(view, {signal: this.controller.signal}),
      duplicates: services => services.record360.duplicates(view, {signal: this.controller.signal}),
      access: services => services.page.recordSummary({kind: "record", recordId: view.recordId, objectApiName: view.objectApiName},
        {signal: this.controller.signal})
    };
    if (!loaders[tab]) return;
    this.inflight.add(key);
    this.setPart(tab, {loading: true});
    try {
      const value = await loaders[tab](await this.services());
      if (this.state.view?.recordId === view.recordId) this.setPart(tab, {value});
    } catch (error) {
      if (error?.category !== "cancelled" && this.state.view?.recordId === view.recordId) this.setPart(tab, {error});
    } finally {
      this.inflight.delete(key);
    }
  }

  setPart(tab, value) {
    if (!this.mounted) return;
    this.setState(state => ({parts: {...state.parts, [tab]: value}}));
  }

  async toggleRelated(relationship) {
    const key = relationship.relationshipName;
    const current = this.state.relatedOpen[key];
    if (current) {
      this.setState(state => ({relatedOpen: {...state.relatedOpen, [key]: null}}));
      return;
    }
    const setOpen = value => this.mounted && this.setState(state => ({relatedOpen: {...state.relatedOpen, [key]: value}}));
    setOpen({loading: true});
    try {
      const {record360} = await this.services();
      setOpen({rows: await record360.relatedRecords(this.state.view, relationship, {signal: this.controller.signal})});
    } catch (error) {
      if (error?.category !== "cancelled") setOpen({error});
    }
  }

  async compare(event) {
    event?.preventDefault();
    const {view, compareInput} = this.state;
    this.setPart("compare", {loading: true});
    try {
      const {record360} = await this.services();
      this.setPart("compare", {value: await record360.compare(view, compareInput, {signal: this.controller.signal})});
    } catch (error) {
      if (error?.category !== "cancelled") this.setPart("compare", {error});
    }
  }

  copyId() {
    const id = this.state.view?.recordId;
    if (!id) return;
    navigator.clipboard?.writeText(id).then(() => this.set({copied: true}), () => this.set({copied: false}));
  }

  link(page, params) {
    return `${page}.html?${new URLSearchParams({host: this.props.sfHost, ...params})}`;
  }

  // --- render ------------------------------------------------------------------------

  render() {
    const {view, loading, error} = this.state;
    return h("section", {className: "sfi-workspace sfi-r360", "aria-label": "Record 360", ref: element => { this.root = element; }},
      h("div", {className: "sfi-workspace__bar"},
        h("button", {type: "button", className: "sfi-back", onClick: this.back, "aria-label": `Back to ${this.backLabel()}`},
          h(Icon, {name: "back", size: 13}), h("span", {className: "sfi-back__label"}, this.backLabel())),
        h("h2", {className: "sfi-workspace__title"}, h(Icon, {name: "inspect", size: 14}), "Record 360")),
      loading ? h("p", {className: "sfi-loading", role: "status"}, "Reading the record from Salesforce…") : null,
      error ? h("p", {className: "tp-warning", role: "alert"}, error.message || "Salesforce did not return this record.") : null,
      view ? this.renderRecord(view) : (loading ? null : this.renderOpen()));
  }

  /** The start screen: find a record (name, Id or URL), your recent records, and how Record 360 works. */
  renderOpen() {
    const {input, matches, active, recent} = this.state;
    const term = input.trim();
    const id = recordIdFrom(term);
    const ready = id || (matches && !matches.loading && matches.rows.length);
    return h("div", {className: "sfi-r360__start"},
      h("form", {className: "sfi-r360__find", role: "search", onSubmit: this.submit},
        h("label", {className: "sfi-r360__find-title", htmlFor: "sfi-r360-find"}, "Which record do you want to see?"),
        h("p", {className: "sfi-r360__find-lede"}, "Every field, related record, change and access rule of one record, on one screen."),
        h("div", {className: "sfi-explorer__search"},
          h("input", {id: "sfi-r360-find",
            className: "sfi-explorer__input sfi-r360__find-input",
            type: "search",
            autoComplete: "off",
            autoFocus: true,
            placeholder: "Type a name, or paste an Id or URL",
            value: input,
            onChange: event => this.typed(event.target.value),
            onKeyDown: this.keyDown}),
          h("button", {type: "submit", className: "sfi-action sfi-action--primary", disabled: !term}, ready ? "Open" : "Find")),
        h("ul", {className: "sfi-r360__formats", "aria-label": "What you can enter"},
          h("li", null, h("small", null, "Name"), "Acme"),
          h("li", null, h("small", null, "Id"), "001…"),
          h("li", null, h("small", null, "URL"), "…/r/Account/001…/view"))),
      id ? h("ul", {className: "sfi-r360__picks"}, h("li", null, h("button", {type: "button", className: "sfi-r360__pick is-active", onClick: () => this.open(term)},
        h("span", {className: "sfi-r360__avatar", "aria-hidden": "true"}, h(Icon, {name: "inspect", size: 12})),
        h("span", {className: "sfi-r360__pick-text"}, h("strong", null, `Open record ${id}`), h("small", null, "Press Enter")),
        h(Icon, {name: "chevron", size: 11, className: "sfi-r360__pick-go"})))) : null,
      !id && matches ? this.renderMatches(matches, active) : null,
      !id && !matches ? this.renderRecent(recent) : null,
      this.renderGuide());
  }

  renderPick(row, {index = null, active = false, hint = null} = {}) {
    return h("li", {key: row.id},
      h("button", {type: "button",
        className: `sfi-r360__pick${active ? " is-active" : ""}`,
        onClick: () => this.pick(row),
        onMouseEnter: index == null ? undefined : () => this.set({active: index})},
      h("span", {className: `sfi-r360__avatar sfi-r360__avatar--${objectTone(row.objectApiName)}`, "aria-hidden": "true"}, initials(row.name)),
      h("span", {className: "sfi-r360__pick-text"},
        h("strong", null, row.name),
        h("small", null, [row.objectLabel || row.objectApiName, row.detail, hint].filter(Boolean).join(" · "))),
      h(Icon, {name: "chevron", size: 11, className: "sfi-r360__pick-go"})));
  }

  renderMatches({term, rows, loading, error}, active) {
    let body;
    if (error) body = h("p", {className: "tp-warning", role: "alert"}, `Salesforce search did not answer: ${error.message || "try again"}.`);
    else if (!rows.length && loading) body = h("p", {className: "sfi-loading", role: "status"}, "Searching Salesforce…");
    else if (!rows.length) {
      body = h("p", {className: "sfi-empty"}, `No record is named like "${term}". Check the spelling, or paste the record's Id or URL. `
        + "Search covers accounts, contacts, opportunities, leads, cases and more, plus the custom objects you viewed lately.");
    } else body = h("ul", {className: "sfi-r360__picks", "aria-label": "Matching records"}, rows.map((row, index) => this.renderPick(row, {index, active: index === active})));
    return h(Section, {title: "Matching records", aside: loading && rows.length ? "Updating…" : (rows.length ? "↑ ↓ to choose, Enter to open" : null)}, body);
  }

  renderRecent(recent) {
    if (!recent) return null;
    let body;
    if (recent.loading) body = h("p", {className: "sfi-loading", role: "status"}, "Loading the records you viewed last…");
    else if (recent.error) body = h("p", {className: "tp-muted tp-small"}, "Salesforce did not return your recent records. Find one by its name above.");
    else if (!recent.rows.length) body = h("p", {className: "tp-muted tp-small"}, "Records you open in Salesforce appear here, one click away.");
    else body = h("ul", {className: "sfi-r360__picks", "aria-label": "Recently viewed records"}, recent.rows.map(row => this.renderPick(row, {hint: ago(row.viewed)})));
    return h(Section, {title: "Recently viewed", aside: recent.rows?.length ? "from Salesforce" : null}, body);
  }

  renderGuide() {
    return h("div", {className: "sfi-r360__guide"},
      h(Section, {title: "How it works"},
        h("ol", {className: "sfi-r360__steps"}, STEPS.map(([title, body], index) => h("li", {key: title},
          h("span", {className: "sfi-r360__step-no", "aria-hidden": "true"}, index + 1),
          h("span", null, h("strong", null, title), h("small", null, body)))))),
      h(Section, {title: "What you'll see"},
        h("ul", {className: "sfi-r360__tab-guide"}, TAB_GUIDE.map(([title, icon, body]) => h("li", {key: title},
          h("span", {className: "sfi-r360__guide-icon", "aria-hidden": "true"}, h(Icon, {name: icon, size: 12})),
          h("span", null, h("strong", null, title), h("small", null, body)))))),
      h("p", {className: "sfi-r360__tip"}, h("strong", null, "Tip: "),
        "on a record page in Salesforce, Quick actions › Inspect record opens that record straight away."));
  }

  renderRecord(view) {
    const {tab, parts, copied} = this.state;
    const history = parts.history?.value;
    const related = parts.related?.value;
    const {completeness} = view;
    const tone = completeness.percent == null ? null : (completeness.percent >= 80 ? "ok" : (completeness.percent >= 50 ? "warn" : "high"));
    return h("div", {className: "sfi-r360__record"},
      h(Hero, {eyebrow: view.objectLabel,
        title: view.name,
        code: view.recordId,
        chips: [view.recordType ? {label: view.recordType} : null,
          view.owner ? {label: `Owner: ${view.owner}`} : null,
          completeness.percent != null ? {label: `${completeness.percent}% complete`, tone, title: `${completeness.filled} of ${completeness.total} fields people fill in have a value`} : null]}),
      h(Stats, {items: [
        {label: "Fields filled",
          value: `${completeness.filled}/${completeness.total}`,
          hint: completeness.emptyRequired.length ? `${count(completeness.emptyRequired.length, "required field")} empty` : null,
          tone: completeness.emptyRequired.length ? "warn" : null},
        {label: "Related records", value: related ? related.total.toLocaleString() : null, hint: related ? `in ${count(related.withRecords, "list")}` : "open Related"},
        {label: "Field changes",
          value: history ? (history.tracked ? history.rows.filter(row => !row.created).length : "Off") : null,
          hint: history ? (history.tracked ? `by ${history.people} ${history.people === 1 ? "person" : "people"}` : "history not tracked") : "open History"},
        {label: "Modified", value: ago(view.modified), hint: view.modifiedBy, title: dateTime(view.modified)},
        {label: "Created", value: ago(view.created), hint: view.createdBy, title: dateTime(view.created)}]}),
      h("div", {className: "tp-actions sfi-r360__actions", role: "group", "aria-label": "Record actions"},
        view.url ? h("a", {className: "tp-action", href: view.url, target: "_blank", rel: "noopener"}, "Open in Salesforce") : null,
        h("a", {className: "tp-action", href: this.link("inspect", {objectType: view.objectApiName, recordId: view.recordId}), target: this.props.linkTarget, rel: "noopener"},
          "Show all data"),
        this.props.onAction ? h("button", {type: "button",
          className: "tp-action",
          onClick: () => this.props.onAction({type: "preview", recordId: view.recordId, objectApiName: view.objectApiName})}, "Quick edit") : null,
        this.props.onAction ? h("button", {type: "button",
          className: "tp-action",
          onClick: () => this.props.onAction({type: "object-analysis", objectApiName: view.objectApiName})}, `Analyze ${view.objectLabel}`) : null,
        h("button", {type: "button", className: "tp-action", onClick: () => this.copyId()}, copied ? "Copied" : "Copy Id")),
      h(Tabs, {label: "Record 360 sections",
        active: tab,
        onSelect: next => this.showTab(next),
        tabs: [{id: "fields", label: "Fields", badge: view.fields.length},
          {id: "related", label: "Related", badge: related ? related.withRecords : null},
          {id: "history", label: "History", badge: history?.tracked ? history.rows.length : null},
          {id: "access", label: "Access"},
          {id: "duplicates", label: "Duplicates", badge: parts.duplicates?.value?.supported ? parts.duplicates.value.rows.length : null},
          {id: "compare", label: "Compare"}]}),
      h("div", {className: "sfi-x__panel", role: "tabpanel", "aria-label": tab}, this.renderTab(tab, view)),
      h("p", {className: "tp-foot"}, `From Salesforce, not AI · read ${ago(view.retrievedAt)}`));
  }

  renderTab(tab, view) {
    switch (tab) {
      case "related": return this.renderRelated();
      case "history": return this.renderHistory();
      case "access": return this.renderAccess();
      case "duplicates": return this.renderDuplicates();
      case "compare": return this.renderCompare(view);
      default: return this.renderFields(view);
    }
  }

  loadingOrError(part, label) {
    if (!part || part.loading) return h("p", {className: "sfi-loading", role: "status"}, label);
    if (part.error) return h("p", {className: "tp-warning", role: "alert"}, part.error.message || "Salesforce did not answer.");
    return null;
  }

  renderFields(view) {
    const {fieldText, fieldFilter, fieldLimit, parts} = this.state;
    const changed = new Set((parts.history?.value?.rows || []).filter(row => !row.created).map(row => row.field));
    const needle = fieldText.trim().toLowerCase();
    const matches = field => ({all: true,
      filled: field.display != null,
      empty: field.display == null,
      editable: field.editable,
      custom: field.custom,
      formula: field.formula,
      changed: changed.has(field.name)})[fieldFilter];
    const rows = view.fields.filter(field => matches(field)
      && (!needle || `${field.label} ${field.name} ${field.display || ""}`.toLowerCase().includes(needle)));
    const shown = rows.slice(0, fieldLimit);
    return h("div", null,
      h("input", {type: "search",
        className: "sfi-explorer__input sfi-r360__filter",
        "aria-label": "Search fields and values",
        placeholder: "Search fields and values",
        value: fieldText,
        onChange: event => this.set({fieldText: event.target.value, fieldLimit: FIELD_PAGE})}),
      h("div", {className: "sfi-chips", role: "group", "aria-label": "Filter fields"}, FIELD_FILTERS.map(([id, label]) => h("button", {key: id,
        type: "button",
        className: `sfi-chip${fieldFilter === id ? " is-active" : ""}`,
        "aria-pressed": fieldFilter === id ? "true" : "false",
        title: id === "changed" && !parts.history?.value ? "Fields changed in this record's field history (opens History first)" : undefined,
        onClick: () => {
          this.set({fieldFilter: id, fieldLimit: FIELD_PAGE});
          if (id === "changed") this.load("history");
        }}, label))),
      h("p", {className: "tp-muted tp-small"}, `${rows.length} of ${view.fields.length} fields`),
      shown.length ? h("ul", {className: "sfi-r360__fields"}, shown.map(field => h("li", {key: field.name, className: field.display == null ? "is-empty" : ""},
        h("div", {className: "sfi-r360__field-name"},
          h("strong", null, field.label),
          h("code", null, field.name),
          h("span", {className: "sfi-r360__marks"},
            field.required ? h("span", {className: `tp-chip${field.display == null ? " tp-chip--high" : ""}`, title: "Required"}, "Required") : null,
            field.formula ? h("span", {className: "tp-chip", title: "Formula: Salesforce calculates it"}, "ƒ") : null,
            field.editable ? null : h("span", {className: "tp-chip", title: "You cannot edit this field"}, "Read only"),
            changed.has(field.name) ? h("span", {className: "tp-chip tp-chip--warn", title: "Changed in field history"}, "Changed") : null)),
        h("div", {className: "sfi-r360__value", title: field.helpText || undefined},
          field.display == null ? h("span", {className: "tp-muted"}, "—")
          : (field.linkId ? h("button", {type: "button",
            className: "sfi-link-button",
            title: `Open ${field.display} in Record 360`,
            onClick: () => this.open(field.linkId, field.referenceTo?.length === 1 ? field.referenceTo[0] : null, "fields", {push: true})}, field.display)
          : h("span", {className: field.long ? "sfi-r360__long" : ""}, field.display)))))) : h("p", {className: "sfi-empty"}, "No fields match."),
      rows.length > shown.length ? h("button", {type: "button",
        className: "sfi-link-button",
        onClick: () => this.set({fieldLimit: fieldLimit + FIELD_PAGE})}, `Show ${Math.min(FIELD_PAGE, rows.length - shown.length)} more`) : null);
  }

  renderRelated() {
    const part = this.state.parts.related;
    const waiting = this.loadingOrError(part, "Counting related records…");
    if (waiting) return waiting;
    const {relationships, total, withRecords, checked, available} = part.value;
    const {showEmpty, relatedOpen} = this.state;
    const shown = relationships.filter(item => showEmpty || item.count !== 0);
    const top = relationships.filter(item => item.count > 0).slice(0, 6);
    return h("div", null,
      h(Stats, {items: [{label: "Related records", value: total.toLocaleString()},
        {label: "Lists with records", value: withRecords, hint: `${checked} of ${available} checked`}]}),
      top.length > 1 ? h(Section, {title: "Where the records are"},
        h("ul", {className: "tp-bars"}, top.map(item => h("li", {key: item.relationshipName},
          h("span", {className: "tp-bars__label"}, item.label),
          h("span", {className: "tp-bars__track"}, h("span", {className: "tp-bars__fill", style: {width: `${(item.count / top[0].count) * 100}%`}})),
          h("strong", null, item.count.toLocaleString()))))) : null,
      h("label", {className: "sfi-r360__toggle"},
        h("input", {type: "checkbox", checked: showEmpty, onChange: event => this.set({showEmpty: event.target.checked})}),
        " Show empty lists"),
      shown.length ? h("ul", {className: "sfi-r360__related"}, shown.map(item => {
        const open = relatedOpen[item.relationshipName];
        return h("li", {key: item.relationshipName},
          h("button", {type: "button",
            className: "sfi-r360__related-head",
            "aria-expanded": open ? "true" : "false",
            disabled: !item.count,
            onClick: () => this.toggleRelated(item)},
          h(Icon, {name: "chevron", size: 11, className: `sfi-disclosure__chevron${open ? " is-open" : ""}`}),
          h("span", null, item.label, h("small", null, ` ${item.childSObject}.${item.field}`)),
          h("strong", {title: item.reason || undefined}, item.count == null ? "—" : item.count.toLocaleString())),
          open ? (open.loading ? h("p", {className: "sfi-loading"}, "Loading…")
          : (open.error ? h("p", {className: "tp-warning"}, open.error.message)
          : h("ul", {className: "sfi-r360__records"}, open.rows.map(row => h("li", {key: row.id},
            h("button", {type: "button", className: "sfi-link-button", onClick: () => this.open(row.id, item.childSObject, "fields", {push: true})}, row.name),
            row.modified ? h("span", {className: "tp-muted"}, ` · ${ago(row.modified)}`) : null))))) : null);
      })) : h("p", {className: "sfi-empty"}, "No related records."),
      h("p", {className: "tp-muted tp-small"}, `Source: ${part.value.evidence}.`));
  }

  renderHistory() {
    const part = this.state.parts.history;
    const waiting = this.loadingOrError(part, "Reading field history…");
    if (waiting) return waiting;
    const {tracked, rows, fieldsChanged, limited} = part.value;
    if (!tracked) {
      return h("p", {className: "tp-muted"}, "Field history is not tracked for this object. Turn it on in Setup > Object Manager > "
        + "Fields & Relationships > Set History Tracking, and changes will appear here.");
    }
    if (!rows.length) return h("p", {className: "sfi-empty"}, "No tracked field has changed on this record yet.");
    return h("div", null,
      h(Stats, {items: [{label: "Changes", value: rows.filter(row => !row.created).length},
        {label: "Fields changed", value: fieldsChanged},
        {label: "People", value: part.value.people}]}),
      h("ol", {className: "sfi-r360__history"}, rows.map((row, index) => h("li", {key: `${row.at}:${row.field}:${index}`},
        h("span", {className: "sfi-r360__when", title: dateTime(row.at) || undefined}, ago(row.at)),
        h("div", null,
          h("strong", null, row.label),
          row.created ? null : h("span", {className: "sfi-r360__change"},
            h("span", {className: "sfi-r360__old"}, row.oldValue ?? "empty"), " → ", h("span", {className: "sfi-r360__new"}, row.newValue ?? "empty")),
          h("small", {className: "tp-muted"}, row.by ? `by ${row.by}` : ""))))),
      limited ? h("p", {className: "tp-muted tp-small"}, "Showing the latest 100 changes.") : null,
      h("p", {className: "tp-muted tp-small"}, `Source: ${part.value.evidence}.`));
  }

  renderAccess() {
    const part = this.state.parts.access;
    const waiting = this.loadingOrError(part, "Asking Salesforce about your access…");
    if (waiting) return waiting;
    const summary = part.value;
    const verdict = summary.yourAccess?.verdict;
    const mechanisms = (summary.yourAccess?.mechanisms || []).filter(item => !item.informational);
    const flows = summary.automation?.flows || [];
    const triggers = summary.automation?.triggers || [];
    return h("div", null,
      h(Section, {title: "Your access to this record"},
        verdict ? h("div", {className: "tp-badges"},
          h(Badge, {ok: verdict.read, label: "Read", unknown: verdict.read == null}),
          h(Badge, {ok: verdict.edit, label: "Edit", unknown: verdict.edit == null}),
          h(Badge, {ok: verdict.delete, label: "Delete", unknown: verdict.delete == null}),
          h(Badge, {ok: verdict.transfer, label: "Transfer", unknown: verdict.transfer == null})) : null,
        mechanisms.length ? h("ul", {className: "tp-list"}, mechanisms.slice(0, 6).map((item, index) => h("li", {key: index}, item.mechanism,
          item.detail ? h("span", {className: "tp-muted"}, ` · ${item.detail}`) : null))) : null,
        h(PartError, {error: summary.yourAccessError}),
        summary.me ? h("a", {className: "tp-link",
          target: this.props.linkTarget,
          href: this.link("permission-analysis", {user: summary.me.id, tab: "records", record: summary.recordId})}, "Explain every source in User Access 360 →") : null),
      h(Section, {title: `Runs when ${summary.objectLabel} changes`},
        h(Stats, {items: [{label: "Record-triggered flows", value: summary.automation?.flows ? flows.filter(flow => flow.active).length : null, hint: `${flows.length} in total`},
          {label: "Apex triggers", value: summary.automation?.triggers ? triggers.filter(trigger => trigger.active).length : null, hint: `${triggers.length} in total`}]}),
        h(PartError, {error: summary.automationError})));
  }

  renderDuplicates() {
    const part = this.state.parts.duplicates;
    const waiting = this.loadingOrError(part, "Searching for records with the same name…");
    if (waiting) return waiting;
    const {supported, rows, reason, term, exact} = part.value;
    if (!supported) return h("p", {className: "tp-muted"}, reason);
    return h("div", null,
      h("p", {className: "tp-small"}, rows.length
        ? `${count(rows.length, "record")} named like "${term}"${exact ? `, ${exact} with exactly the same name` : ""}.`
        : `No other ${this.state.view.objectLabel} is named like "${term}".`),
      rows.length ? h("ul", {className: "sfi-r360__records"}, rows.map(row => h("li", {key: row.id},
        h("button", {type: "button", className: "sfi-link-button", onClick: () => this.open(row.id, this.state.view.objectApiName, "compare", {push: true})}, row.name),
        row.exact ? h("span", {className: "tp-chip tp-chip--warn"}, "Same name") : null,
        row.modified ? h("span", {className: "tp-muted"}, ` · ${ago(row.modified)}`) : null,
        h("button", {type: "button",
          className: "sfi-link-button sfi-r360__compare-link",
          onClick: () => this.set({tab: "compare", compareInput: row.id}, () => this.compare())}, "Compare")))) : null,
      h("p", {className: "tp-muted tp-small"}, `Source: ${part.value.evidence}. Matching rules and duplicate rules may group records differently.`));
  }

  renderCompare(view) {
    const {compareInput, showSame} = this.state;
    const part = this.state.parts.compare;
    const result = part?.value;
    const rows = result ? result.rows.filter(row => showSame || !row.same) : [];
    return h("div", null,
      h("form", {className: "sfi-explorer__search", onSubmit: event => this.compare(event)},
        h("input", {className: "sfi-explorer__input",
          "aria-label": "Other record Id or URL",
          placeholder: `Another ${view.objectLabel}: Id or URL`,
          value: compareInput,
          onChange: event => this.set({compareInput: event.target.value})}),
        h("button", {type: "submit", className: "sfi-action sfi-action--primary", disabled: !compareInput.trim() || part?.loading}, "Compare")),
      part?.loading ? h("p", {className: "sfi-loading", role: "status"}, "Reading the other record…") : null,
      part?.error ? h("p", {className: "tp-warning", role: "alert"}, part.error.message) : null,
      result ? h("div", null,
        h("p", {className: "tp-small"}, h("strong", null, `${count(result.different, "field")} differ`), ` from ${result.other.name}.`),
        h("label", {className: "sfi-r360__toggle"},
          h("input", {type: "checkbox", checked: showSame, onChange: event => this.set({showSame: event.target.checked})}), " Show identical fields"),
        h("div", {className: "sfi-r360__compare-wrap"}, h("table", {className: "sfi-r360__compare"},
          h("thead", null, h("tr", null, h("th", null, "Field"), h("th", null, "This record"), h("th", null, result.other.name))),
          h("tbody", null, rows.map(row => h("tr", {key: row.name, className: row.same ? "" : "is-different"},
            h("th", {scope: "row"}, row.label),
            h("td", null, row.left ?? "—"),
            h("td", null, row.right ?? "—"))))))) : h("p", {className: "tp-muted tp-small"},
        "Paste another record of the same object, or pick one from Duplicates, to see every field side by side."));
  }
}
