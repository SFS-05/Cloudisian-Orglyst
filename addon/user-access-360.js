/* global React */
/* eslint-disable react/prop-types -- React 15 here ships without the PropTypes package (same as components/). */
/**
 * User Access 360: search a Salesforce user, then see exactly what they can
 * access or do, why, from which permission source, and with what evidence.
 *
 * All access is computed by UserAccessService (shared/user-access-service.js).
 * This module only presents it: every section loads on its own, so a slow
 * section never blocks the page, and every result keeps its evidence.
 */
import {
  ACCESS_STATES, COVERAGE, SOURCE_KINDS, DEFAULT_OWNERSHIP_OBJECTS, OBJECT_PERMISSION_FIELDS, accessOutcome, ERROR_CATEGORIES,
  explainAccess, compareUsers, buildUserAccessReport, userAccessCsv
} from "./shared/index.js";
import {copyToClipboard} from "./utils.js";
import {RecommendList, RECOMMEND_LIMIT} from "./components/RecommendList.js";

const h = React.createElement;

const SALESFORCE_ID = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;

const TABS = Object.freeze([
  ["overview", "Overview"], ["identity", "Identity"], ["permissions", "Permissions"], ["objects", "Objects"],
  ["fields", "Fields"], ["flows", "Flows"], ["apex", "Apex & Pages"], ["apps", "Apps & Tabs"],
  ["ownership", "Ownership"], ["records", "Record Access"], ["sources", "Permission Sources"], ["risk", "Risk"],
  ["activity", "Activity"], ["compare", "Compare"], ["evidence", "Evidence"]
]);

const OBJECT_FILTERS = Object.freeze([
  ["all", "All"], ["read", "Can Read"], ["create", "Can Create"], ["edit", "Can Edit"], ["delete", "Can Delete"],
  ["viewAll", "View All"], ["modifyAll", "Modify All"], ["none", "No access"], ["unknown", "Unknown"]
]);

/** Filters for field access on every object (fields some permission source mentions). */
const ALL_FIELD_FILTERS = Object.freeze([
  ["all", "All"], ["readable", "Readable"], ["editable", "Editable"], ["readOnly", "Read only"], ["unknown", "Unknown"]
]);

const FIELD_FILTERS = Object.freeze([
  ["all", "All"], ["readable", "Readable"], ["editable", "Editable"], ["notReadable", "Not readable"],
  ["notEditable", "Not editable"], ["unknown", "Unknown"]
]);

const FLOW_FILTERS = Object.freeze([
  ["all", "All"], ["runnable", "Can run"], ["notRunnable", "Cannot run"], ["unknown", "Unclear"], ["active", "Active"],
  ["inactive", "Inactive"], ["automatic", "Runs automatically"]
]);

const PERMISSION_FILTERS = Object.freeze([
  ["granted", "Granted"], ["highImpact", "High impact"], ["unknown", "Unknown"], ["all", "All"]
]);

const UNKNOWN_STATES = [ACCESS_STATES.UNKNOWN, ACCESS_STATES.UNAVAILABLE];

function stateClass(state) {
  return String(state || ACCESS_STATES.UNKNOWN).replaceAll(" ", "-");
}

function dateTime(value) {
  if (!value) return "Unavailable";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

/**
 * Last login, profile, role and license of a user (search result or identity). An empty value
 * Salesforce returned is a fact; a field it did not return is "Not visible".
 */
function lastLogin(user) {
  if (user.lastLoginDate) return dateTime(user.lastLoginDate);
  return user.lastLoginRead === false ? "Not visible" : "Never logged in";
}

function profileText(user) {
  return user.profileName || (user.systemUser ? "Salesforce system user" : "Not visible");
}

function roleText(user) {
  return user.roleName || (user.roleRead === false ? "Not visible" : "No role");
}

function licenseText(user) {
  return user.license || user.systemUser || "Not visible";
}

function initials(name) {
  return String(name || "U").split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]).join("").toUpperCase();
}

function sourceText(sources) {
  return (sources || []).map(source => `${source.kind}: ${source.label}${source.via?.length
    ? ` (via ${source.via.map(item => item.label).join(", ")})` : ""}`).join("; ");
}

function download(filename, type, content) {
  const url = URL.createObjectURL(new Blob([content], {type}));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Deep links into Salesforce Setup; only for Ids Salesforce itself returned. */
export function setupLink(sfHost, kind, id, extra = null) {
  if (!sfHost || !id) return null;
  const base = `https://${sfHost}`;
  const address = value => `page?address=${encodeURIComponent(`/${value}`)}`;
  switch (kind) {
    case "user": return `${base}/lightning/setup/ManageUsers/${address(id)}`;
    case SOURCE_KINDS.PROFILE: return `${base}/lightning/setup/EnhancedProfiles/${address(id)}`;
    case SOURCE_KINDS.PERMISSION_SET: return `${base}/lightning/setup/PermSets/${address(id)}`;
    case SOURCE_KINDS.PERMISSION_SET_GROUP: return `${base}/lightning/setup/PermSetGroups/${address(id)}`;
    case "object": return `${base}/lightning/setup/ObjectManager/${encodeURIComponent(id)}/Details/view`;
    case "flow": return extra ? `${base}/builder_platform_interaction/flowBuilder.app?flowId=${encodeURIComponent(extra)}` : null;
    case "apex": return `${base}/lightning/setup/ApexClasses/${address(id)}`;
    case "record": return `${base}/${encodeURIComponent(id)}`;
    default: return null;
  }
}

function link(href, label) {
  return href ? h("a", {href, target: "_blank", rel: "noopener noreferrer", className: "ua360__link"}, label) : null;
}

function StateBadge({permission, onClick, compact = false}) {
  const state = permission?.state || ACCESS_STATES.UNKNOWN;
  const count = permission?.granted ? permission.sources?.length || 0 : 0;
  return h(onClick ? "button" : "span", {type: onClick ? "button" : undefined,
    className: `permission-analysis__state permission-analysis__state--${stateClass(state)}${compact ? " ua360__state--compact" : ""}`,
    title: permission?.granted ? sourceText(permission.sources) : (permission?.notes || state),
    onClick},
  state, !compact && count ? h("small", null, `${count} source${count === 1 ? "" : "s"}`) : null);
}

/**
 * One cell of an access matrix: ✓ granted, ✕ not granted, ! could not be checked. The tooltip says why,
 * from the evidence: the sources that grant it, the sources that report it off, or why it is unknown.
 */
const ACCESS_MARKS = Object.freeze({
  [ACCESS_STATES.GRANTED]: ["✓", "yes", "granted"],
  [ACCESS_STATES.NOT_GRANTED]: ["✕", "no", "not granted"],
  [ACCESS_STATES.NOT_DETECTED]: ["✕", "no", "not granted"],
  [ACCESS_STATES.UNKNOWN]: ["!", "unknown", "could not be checked"],
  [ACCESS_STATES.UNAVAILABLE]: ["!", "unknown", "could not be checked"]
});

/** Why a permission has its state, in a sentence (the cell's tooltip). */
function accessReason(permission, label) {
  const state = permission?.state || ACCESS_STATES.UNKNOWN;
  const sources = sourceText(permission?.sources);
  if (state === ACCESS_STATES.GRANTED) return `${label}: granted by ${sources}.`;
  if (state === ACCESS_STATES.NOT_GRANTED) return `${label}: not granted. ${sources || "Their sources"} report it as off.`;
  if (state === ACCESS_STATES.NOT_DETECTED) return `${label}: not granted. None of their profile or permission sets grants it.`;
  return `${label}: could not be checked. ${permission?.notes || "Salesforce did not return the permission evidence."}`;
}

function AccessMark({permission, label, onClick}) {
  const state = permission?.state || ACCESS_STATES.UNKNOWN;
  const [mark, tone, words] = ACCESS_MARKS[state] || ACCESS_MARKS[ACCESS_STATES.UNKNOWN];
  return h("button", {type: "button",
    className: `ua360__mark ua360__mark--${tone}`,
    "aria-label": `${label}: ${state}`,
    "data-state": words,
    title: `${accessReason(permission, label)} Click for the full explanation.`,
    onClick}, mark);
}

/** What the marks mean, above each matrix. */
function AccessLegend() {
  return h("p", {className: "ua360__legend"},
    h("span", {className: "ua360__mark ua360__mark--yes", "aria-hidden": "true"}, "✓"), " granted ",
    h("span", {className: "ua360__mark ua360__mark--no", "aria-hidden": "true"}, "✕"), " not granted by their profile or permission sets ",
    h("span", {className: "ua360__mark ua360__mark--unknown", "aria-hidden": "true"}, "!"), " could not be checked (Salesforce did not return it). "
      + "Point at a mark for the reason; click it for the full explanation.");
}

/** Where an object's access comes from: the sources behind any of its granted permissions. */
function grantingSources(row) {
  const labels = new Set(Object.values(row.permissions).filter(item => item.granted).flatMap(item => item.sources.map(source => source.label)));
  return [...labels];
}

function rowUnknown(row) {
  return Object.values(row.permissions).some(item => UNKNOWN_STATES.includes(item.state));
}

function rowNoAccess(row) {
  return !rowUnknown(row) && !Object.values(row.permissions).some(item => item.granted);
}

/** Object counts per permission, of every object in the org; null when Salesforce did not return them (never 0). */
function objectCountsOf(objects) {
  if (!objects || objects.coverage === COVERAGE.UNAVAILABLE) return null;
  const all = objects.listed || objects.rows;
  return {...objects.counts, total: all.length, none: all.filter(rowNoAccess).length, unknown: all.filter(rowUnknown).length};
}

function num(value) {
  return value == null ? null : value.toLocaleString();
}

/** A labeled count with a bar, for the access summary; a click opens what it counts. */
function SummaryBar({label, value, max, hint, onClick, tone = null}) {
  const width = value && max ? Math.max(2, Math.round((value / max) * 100)) : 0;
  return h("li", null, h("button", {type: "button", className: "ua360__bar-row", onClick, title: hint || undefined},
    h("span", {className: "ua360__bar-label"}, label),
    h("span", {className: "ua360__bar-track", "aria-hidden": "true"},
      h("span", {className: `ua360__bar-fill${tone ? ` ua360__bar-fill--${tone}` : ""}`, style: {width: `${width}%`}})),
    h("strong", null, value == null ? "…" : num(value))));
}

function EvidenceNote({evidence}) {
  if (!evidence) return null;
  return h("p", {className: `ua360__evidence ua360__evidence--${evidence.coverage}`},
    h("strong", null, evidence.coverage === COVERAGE.COMPLETE ? "Verified" : (evidence.coverage === COVERAGE.PARTIAL
      ? "Partial coverage" : "Unavailable")),
    ` · ${evidence.source} · ${evidence.method} · Retrieved ${dateTime(evidence.retrievedAt)}`,
    evidence.reason ? h("span", {className: "ua360__evidence-reason"}, ` — ${evidence.reason}`) : null);
}

/** What sets an access area's level, said plainly (the card's tooltip and help line). */
function areaExplanation(area) {
  const checked = area.checked || [];
  if (area.level === "Elevated") {
    const verb = area.granted.length === 1 ? "is" : "are";
    return `Elevated: ${area.granted.length} of the ${checked.length} permissions checked in this area ${verb} granted. `
      + `Any one of them makes it Elevated. Checked: ${checked.join(", ")}.`;
  }
  if (area.level === "Unknown") {
    return `Unknown: Salesforce did not return ${area.unknown.join(", ")}, so the level cannot be decided. None of the others is granted.`;
  }
  return `Standard: none of the ${checked.length} permissions checked in this area is granted (${checked.join(", ")}).`;
}

/** "1 profile, 2 permission sets": who grants an area's permissions. */
function sourceCounts(sources = []) {
  const kinds = [[SOURCE_KINDS.PROFILE, "profile"], [SOURCE_KINDS.PERMISSION_SET, "permission set"],
    [SOURCE_KINDS.PERMISSION_SET_GROUP, "permission set group"]];
  return kinds.map(([kind, noun]) => [sources.filter(source => source.kind === kind).length, noun]).filter(([count]) => count)
    .map(([count, noun]) => plural(count, noun)).join(", ");
}

/** One access area: its level, the numbers behind it, and what triggers it. */
function AreaCard({area, onClick = null}) {
  const checked = (area.checked || []).length;
  const counts = sourceCounts(area.sources);
  const numbers = area.level === "Unknown" ? ` · ${area.unknown.length} not returned` : ` · ${area.granted.length} of ${checked} granted`;
  return h(onClick ? "button" : "div", {type: onClick ? "button" : undefined,
    className: `ua360__area ua360__area--${area.level.toLowerCase()}`,
    title: areaExplanation(area),
    onClick},
  h("span", null, area.area),
  h("strong", null, area.level, h("em", {className: "ua360__area-count"}, numbers)),
  counts ? h("small", {className: "ua360__area-sources"}, `From ${counts}`) : null,
  h("small", null, area.granted.length ? area.granted.join(", ") : (area.unknown.length ? `Unknown: ${area.unknown.join(", ")}` : "No elevated permission detected")));
}

function Section({title, actions = null, children, evidence = null}) {
  return h("section", {className: "permission-analysis__card ua360__section"},
    h("div", {className: "ua360__section-head"}, h("h2", null, title), actions),
    ...React.Children.toArray(children),
    h(EvidenceNote, {evidence}));
}

function Loading({label}) {
  return h("p", {className: "ua360__loading", role: "status"}, label || "Loading from Salesforce...");
}

/** True when Salesforce refused the request for this user (a permission it lacks), not when it failed. */
function accessDenied(error) {
  return error?.category === ERROR_CATEGORIES.AUTHORIZATION
    || /INSUFFICIENT_ACCESS|insufficient access|not have access|not authorized|not permitted/i.test(error?.message || "");
}

function ErrorNote({error, retry}) {
  if (!error) return null;
  const denied = accessDenied(error);
  return h("div", {className: "permission-analysis__notice permission-analysis__notice--error ua360__error", role: "alert"},
    h("strong", null, denied ? "Access denied. " : "Salesforce did not return this section. "),
    denied ? "Salesforce refused this request for your user, so this part cannot be shown. Reading permissions needs the "
      + "View Setup and Configuration permission; user details need View All Users or Manage Users. " : null,
    h("span", {className: "ua360__error-detail"}, error.message || String(error)),
    retry ? h("button", {type: "button", className: "slds-button slds-button_neutral ua360__retry", onClick: retry}, "Retry") : null);
}

/** Which permission sources failed to load, and why, in one line (empty when none did). */
function sourceProblems(core) {
  const names = {
    assignments: "Permission set assignments",
    profile: "Profile",
    permissionSets: "Permission sets",
    permissionSetGroups: "Permission set groups"
  };
  return Object.entries(core.sourceStates || {}).filter(([key, entry]) => names[key] && entry?.state !== "available")
    .map(([key, entry]) => `${names[key]}: ${entry.limitation || entry.error?.message || "not read"}`
      + (entry.limitation && entry.error?.message ? ` (${entry.error.message})` : "")).join(" · ");
}

/** "1 field", "3 fields". */
function plural(value, noun) {
  return `${value} ${noun}${value === 1 ? "" : "s"}`;
}

function Filters({options, value, onChange, label, counts = null}) {
  return h("div", {className: "permission-analysis__status-filters ua360__filters", role: "group", "aria-label": label},
    options.map(([key, text]) => h("button", {type: "button",
      key,
      className: value === key ? "is-active" : "",
      "aria-pressed": value === key,
      onClick: () => onChange(key)}, text, counts?.[key] != null ? h("span", {className: "ua360__filter-count"}, ` ${num(counts[key])}`) : null)));
}

export class UserAccess360 extends React.Component {
  constructor(props) {
    super(props);
    this.state = this.initialState();
    this.searchTimer = null;
    this.compareTimer = null;
    this.searchController = null;
    this.userController = null;
    this.recentController = null;
    this.searchRow = null;
    this.mounted = false;
  }

  initialState() {
    return {
      term: "",
      // The list the empty search box opens: the users who signed in most recently, from Salesforce.
      recent: null,
      recentOpen: false,
      recentActive: -1,
      status: "all",
      results: [],
      hasMore: false,
      offset: 0,
      searching: false,
      searchError: null,
      searched: false,
      sort: "relevance",
      searchOpen: true,
      userId: null,
      core: null,
      coreLoading: false,
      coreError: null,
      progress: null,
      tab: "overview",
      objects: null,
      objectsLoading: false,
      objectsError: null,
      objectText: "",
      objectFilter: "all",
      objectCustom: false,
      objectLimit: 100,
      fieldsObject: "",
      fields: null,
      fieldsLoading: false,
      fieldsError: null,
      fieldText: "",
      fieldFilter: "all",
      fieldView: "all",
      fieldPick: "",
      fieldsAll: null,
      fieldsAllLoading: false,
      fieldsAllError: null,
      allFieldText: "",
      allFieldFilter: "all",
      allFieldLimit: 100,
      setup: null,
      setupLoading: false,
      setupError: null,
      flows: null,
      flowsLoading: false,
      flowsError: null,
      flowText: "",
      flowFilter: "all",
      permissionText: "",
      permissionFilter: "granted",
      ownership: null,
      ownershipLoading: false,
      ownershipError: null,
      extraObject: "",
      records: null,
      recordsLoading: false,
      recordId: "",
      recordAccess: null,
      recordLoading: false,
      recordError: null,
      logins: null,
      loginsLoading: false,
      loginsError: null,
      drawer: null,
      compareTerm: "",
      compareResults: [],
      compareSearching: false,
      compareUser: null,
      compareDiff: null,
      compareLoading: false,
      compareError: null,
      copied: ""
    };
  }

  componentDidMount() {
    this.mounted = true;
    // Deep link (e.g. from the popup): open a user ("me" = you), a tab, and a record to explain,
    // or start with a user search already filled in.
    const {initialUserId, initialTab, initialRecordId, initialSearch} = this.props;
    const options = {
      tab: TABS.some(([key]) => key === initialTab) ? initialTab : null,
      recordId: initialRecordId && SALESFORCE_ID.test(initialRecordId) ? initialRecordId : null
    };
    if (initialUserId === "me") {
      this.props.service.currentUserId()
        .then(userId => this.mounted && this.openUser(userId, false, options))
        .catch(searchError => this.set({searchError, searched: true}));
    } else if (initialUserId && SALESFORCE_ID.test(initialUserId)) {
      this.openUser(initialUserId, false, options);
    } else if (initialSearch && initialSearch.trim()) {
      this.set({term: initialSearch.trim().slice(0, 80)}, () => this.search(0));
    } else {
      // Read them now, so they are there the moment the search box is clicked.
      this.loadRecent();
    }
  }

  componentWillUnmount() {
    this.mounted = false;
    clearTimeout(this.searchTimer);
    clearTimeout(this.compareTimer);
    this.searchController?.abort();
    this.userController?.abort();
    this.recentController?.abort();
  }

  // --- the users the empty search box offers -----------------------------------------

  loadRecent = async (forceRefresh = false) => {
    const {browse} = this.props;
    if (!browse || (!forceRefresh && (this.state.recent?.loading || this.state.recent?.data))) return;
    this.recentController?.abort();
    this.recentController = new AbortController();
    const signal = this.recentController.signal;
    this.set({recent: {loading: true, data: null, error: null}});
    try {
      const data = await browse.browse("user", {signal, forceRefresh});
      if (!signal.aborted) this.set({recent: {loading: false, data, error: null}});
    } catch (error) {
      if (!signal.aborted && error?.category !== "cancelled") this.set({recent: {loading: false, data: null, error}});
    }
  };

  /** Open while the box is empty; typing hands over to the full search below. */
  openRecent = () => {
    if (!this.props.browse || this.state.term.trim()) return;
    if (!this.state.recentOpen) this.set({recentOpen: true, recentActive: -1});
    this.loadRecent();
  };

  onSearchBlur = event => {
    if (!this.searchRow?.contains(event.relatedTarget)) this.set({recentOpen: false, recentActive: -1});
  };

  chooseRecent = user => {
    this.set({recentOpen: false, recentActive: -1});
    this.openUser(user.id);
  };

  onSearchKey = event => {
    const {recentOpen, recentActive, recent} = this.state;
    const items = recent?.data?.items || [];
    const step = event.key === "ArrowDown" ? 1 : (event.key === "ArrowUp" ? -1 : 0);
    if (step && !this.state.term.trim()) {
      event.preventDefault();
      if (!recentOpen) {
        this.openRecent();
        return;
      }
      const count = Math.min(items.length, RECOMMEND_LIMIT);
      if (count) this.set({recentActive: (recentActive + step + count) % count});
    } else if (event.key === "Enter") {
      if (recentOpen && recentActive >= 0 && items[recentActive]) {
        event.preventDefault();
        this.chooseRecent(items[recentActive]);
      } else this.search(0);
    } else if (event.key === "Escape" && recentOpen) {
      event.preventDefault();
      this.set({recentOpen: false, recentActive: -1});
    }
  };

  set(update, callback) {
    if (this.mounted) this.setState(update, callback);
  }

  // --- search ------------------------------------------------------------------

  onTermChange = event => {
    const term = event.target.value;
    // Typing hands over to the full search; clearing the box brings the recent users back.
    this.set({term, recentOpen: !term.trim() && Boolean(this.props.browse), recentActive: -1});
    clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => this.search(0), 350);
  };

  search = async (offset = 0) => {
    const {service} = this.props;
    if (!service) return;
    clearTimeout(this.searchTimer);
    this.searchController?.abort();
    this.searchController = new AbortController();
    const signal = this.searchController.signal;
    this.set({searching: true, searchError: null});
    try {
      const page = await service.searchUsers(this.state.term, {limit: 25, offset, status: this.state.status, signal});
      if (signal.aborted) return;
      this.set(state => ({results: offset ? [...state.results, ...page.users] : page.users,
        hasMore: page.hasMore,
        offset,
        searching: false,
        searched: true}));
    } catch (error) {
      if (error?.category === "cancelled" || signal.aborted) return;
      this.set({searching: false, searchError: error, searched: true});
    }
  };

  // --- user workspace ------------------------------------------------------------

  openUser = (userId, forceRefresh = false, {tab = null, recordId = null} = {}) => {
    const {service} = this.props;
    this.userController?.abort();
    this.userController = new AbortController();
    const signal = this.userController.signal;
    const reset = {userId,
      core: forceRefresh ? this.state.core : null,
      coreLoading: true,
      coreError: null,
      progress: null,
      objects: null,
      objectsError: null,
      fields: null,
      fieldsObject: "",
      fieldsAll: null,
      fieldsAllError: null,
      fieldView: "all",
      fieldPick: "",
      setup: null,
      setupError: null,
      flows: null,
      flowsError: null,
      ownership: null,
      records: null,
      recordAccess: null,
      logins: null,
      drawer: null,
      compareUser: null,
      compareDiff: null,
      tab: forceRefresh ? this.state.tab : "overview",
      searchOpen: false};
    this.set(reset);
    service.loadCore(userId, {signal, forceRefresh, onProgress: progress => this.set({progress})})
      .then(core => {
        if (signal.aborted) return;
        this.set({core, coreLoading: false, progress: null, ...(recordId ? {recordId} : {})}, () => {
          if (tab) this.selectTab(tab);
          if (recordId) this.checkRecord();
          this.prefetch(signal);
        });
      })
      .catch(error => {
        if (signal.aborted || error?.category === "cancelled") return;
        this.set({coreLoading: false, coreError: error, progress: null});
      });
  };

  /** Background prefetch after the core: objects, then setup access. One at a time. */
  async prefetch(signal) {
    await this.loadObjects(signal);
    if (!signal.aborted) await this.loadSetup(signal);
  }

  loadObjects(signal = this.userController?.signal) {
    return this.shared("objects", signal, core => this.props.service.loadObjectAccess(core, {signal}));
  }

  loadAllFields(signal = this.userController?.signal) {
    return this.shared("fieldsAll", signal, core => this.props.service.loadAllFieldAccess(core, {signal}));
  }

  /** Field access for one object: every field of it, including those without access. */
  showObjectFields(apiName) {
    this.set({fieldView: "object", fieldPick: apiName});
    if (this.state.fieldsObject !== apiName || (!this.state.fields && !this.state.fieldsLoading)) this.loadFields(apiName);
  }

  loadSetup(signal = this.userController?.signal) {
    return this.shared("setup", signal, core => this.props.service.loadSetupAccess(core, {signal}));
  }

  /**
   * One in-flight load per section and user: a second caller (a tab, a
   * record check, a comparison) waits for the same request instead of
   * starting another or proceeding without the data.
   */
  shared(section, signal, loader) {
    const {core} = this.state;
    if (!core) return Promise.resolve(null);
    this.inflight = this.inflight || {};
    const key = `${section}:${core.identity.id}`;
    if (this.inflight[key]) return this.inflight[key];
    this.set({[`${section}Loading`]: true, [`${section}Error`]: null});
    const run = loader(core).then(result => {
      if (!signal?.aborted) this.set({[section]: result, [`${section}Loading`]: false});
      return result;
    }, error => {
      if (!signal?.aborted) this.set({[`${section}Loading`]: false, [`${section}Error`]: error});
      return null;
    }).finally(() => {
      delete this.inflight[key];
    });
    this.inflight[key] = run;
    return run;
  }

  async loadFlows() {
    const {service} = this.props;
    const signal = this.userController?.signal;
    if (!this.state.core || this.state.flowsLoading) return;
    const setup = this.state.setup || await this.loadSetup(signal);
    this.set({flowsLoading: true, flowsError: null});
    try {
      const flows = await service.loadFlowAccess(this.state.core, setup, {signal});
      if (!signal?.aborted) this.set({flows, flowsLoading: false});
    } catch (error) {
      if (!signal?.aborted) this.set({flowsLoading: false, flowsError: error});
    }
  }

  async loadFields(objectApiName) {
    const {service} = this.props;
    const signal = this.userController?.signal;
    if (!this.state.core || !objectApiName) return;
    this.set({fieldsObject: objectApiName,
      fieldsLoading: true,
      fieldsError: null,
      fields: null,
      fieldText: "",
      fieldFilter: "all"});
    try {
      const fields = await service.loadFieldAccess(this.state.core, objectApiName, this.state.objects, {signal});
      if (!signal?.aborted) this.set({fields, fieldsLoading: false});
    } catch (error) {
      if (!signal?.aborted) this.set({fieldsLoading: false, fieldsError: error});
    }
  }

  async loadOwnership(extra = null) {
    const {service} = this.props;
    const signal = this.userController?.signal;
    if (!this.state.core) return;
    const names = [...new Set([...DEFAULT_OWNERSHIP_OBJECTS, ...(this.state.ownership?.rows || []).map(row => row.object),
      ...(extra ? [extra] : [])])];
    this.set({ownershipLoading: true, ownershipError: null});
    try {
      const ownership = await service.loadOwnership(this.state.core, names, {signal});
      if (!signal?.aborted) this.set({ownership, ownershipLoading: false, extraObject: ""});
    } catch (error) {
      if (!signal?.aborted) this.set({ownershipLoading: false, ownershipError: error});
    }
  }

  async loadRecords(object, relation, offset = 0) {
    const {service} = this.props;
    const signal = this.userController?.signal;
    this.set({recordsLoading: true, records: offset ? this.state.records : {object, relation, rows: [], error: null}});
    try {
      const page = await service.listUserRecords(this.state.core, object, relation, {limit: 25, offset, signal});
      if (signal?.aborted) return;
      this.set(state => ({recordsLoading: false,
        records: {...page,
          rows: offset ? [...(state.records?.rows || []), ...page.rows] : page.rows,
          error: null}}));
    } catch (error) {
      if (!signal?.aborted) this.set({recordsLoading: false, records: {object, relation, rows: [], error}});
    }
  }

  checkRecord = async () => {
    const {service} = this.props;
    const signal = this.userController?.signal;
    const recordId = this.state.recordId.trim();
    this.set({recordLoading: true, recordError: null, recordAccess: null});
    try {
      const objects = this.state.objects || await this.loadObjects(signal);
      const recordAccess = await service.explainRecordAccess(this.state.core, recordId, objects, {signal});
      if (!signal?.aborted) this.set({recordAccess, recordLoading: false});
    } catch (error) {
      if (!signal?.aborted) this.set({recordLoading: false, recordError: error});
    }
  };

  async loadLogins() {
    const {service} = this.props;
    const signal = this.userController?.signal;
    this.set({loginsLoading: true, loginsError: null});
    try {
      const logins = await service.loadLoginHistory(this.state.core, {limit: 25, signal});
      if (!signal?.aborted) this.set({logins, loginsLoading: false});
    } catch (error) {
      if (!signal?.aborted) this.set({loginsLoading: false, loginsError: error});
    }
  }

  selectTab = tab => {
    this.set({tab});
    if (tab === "flows" && !this.state.flows && !this.state.flowsLoading) this.loadFlows();
    if (["apex", "apps"].includes(tab) && !this.state.setup && !this.state.setupLoading) this.loadSetup();
    if (tab === "ownership" && !this.state.ownership && !this.state.ownershipLoading) this.loadOwnership();
    if (tab === "activity" && !this.state.logins && !this.state.loginsLoading) this.loadLogins();
    if (["objects", "fields", "compare"].includes(tab) && !this.state.objects && !this.state.objectsLoading) this.loadObjects();
    if (tab === "fields" && !this.state.fieldsAll && !this.state.fieldsAllLoading) this.loadAllFields();
  };

  /** The Objects tab, filtered to what a summary count counted. */
  showObjects(filter) {
    this.set({objectFilter: filter, objectCustom: false, objectText: "", objectLimit: 100});
    this.selectTab("objects");
  }

  // --- drawers ------------------------------------------------------------------------

  explain(question) {
    const {core, objects, fields, fieldsAll, flows} = this.state;
    // A field from the every-object list may be on an object whose fields are not loaded.
    const fieldSet = question.kind === "field" && !fields?.rows?.some(row => row.apiName === question.target) ? fieldsAll : fields;
    const answer = explainAccess({core, objects, fields: fieldSet, flows}, question);
    this.set({drawer: {kind: "explain", answer}});
  }

  async openObject(apiName) {
    this.set({drawer: {kind: "object", apiName}});
    if (this.state.fieldsObject !== apiName) await this.loadFields(apiName);
  }

  async openFlow(row) {
    const {service} = this.props;
    const signal = this.userController?.signal;
    this.set({drawer: {kind: "flow", row, loading: true}});
    try {
      const objects = this.state.objects || await this.loadObjects(signal);
      const setup = this.state.setup || await this.loadSetup(signal);
      const detail = await service.loadFlowDetail(this.state.core, row, setup, objects, {signal});
      if (signal?.aborted) return;
      // The flow's restriction is now known: update its row in the list too.
      this.set(state => ({drawer: {kind: "flow", row: detail.row || row, detail, loading: false},
        flows: state.flows && detail.row ? {...state.flows,
          rows: state.flows.rows.map(item => item.id === detail.row.id ? detail.row : item)} : state.flows}));
    } catch (error) {
      if (!signal?.aborted) this.set({drawer: {kind: "flow", row, loading: false, error}});
    }
  }

  async flowUsers(row) {
    const {service} = this.props;
    this.set(state => ({drawer: {...state.drawer, usersLoading: true}}));
    try {
      const users = await service.findUsersWithFlowAccess(row.id, {signal: this.userController?.signal});
      this.set(state => ({drawer: {...state.drawer, users, usersLoading: false}}));
    } catch (error) {
      this.set(state => ({drawer: {...state.drawer, usersError: error, usersLoading: false}}));
    }
  }

  async openSource(source) {
    const {service} = this.props;
    this.set({drawer: {kind: "source", source, loading: true}});
    try {
      const impact = await service.permissionSetImpact(source.id, {signal: this.userController?.signal});
      this.set({drawer: {kind: "source", source, impact, loading: false}});
    } catch (error) {
      this.set({drawer: {kind: "source", source, loading: false, error}});
    }
  }

  async objectUsers(apiName, permission) {
    const {service} = this.props;
    this.set(state => ({drawer: {...state.drawer, whoLoading: true, who: null, whoError: null, whoPermission: permission}}));
    try {
      const who = await service.findUsersWithObjectAccess(apiName, permission, {signal: this.userController?.signal});
      this.set(state => ({drawer: {...state.drawer, who, whoLoading: false}}));
    } catch (error) {
      this.set(state => ({drawer: {...state.drawer, whoError: error, whoLoading: false}}));
    }
  }

  // --- compare --------------------------------------------------------------------------

  /** Suggestions while typing (from two letters), as the user search does. */
  typeCompare = event => {
    const compareTerm = event.target.value;
    this.set({compareTerm});
    clearTimeout(this.compareTimer);
    if (compareTerm.trim().length >= 2) this.compareTimer = setTimeout(() => this.searchCompare(), 350);
    else this.set({compareResults: []});
  };

  searchCompare = async () => {
    const {service} = this.props;
    clearTimeout(this.compareTimer);
    this.set({compareSearching: true, compareError: null});
    try {
      const page = await service.searchUsers(this.state.compareTerm, {limit: 10});
      this.set({compareResults: page.users.filter(user => user.id !== this.state.userId), compareSearching: false});
    } catch (error) {
      this.set({compareSearching: false, compareError: error});
    }
  };

  compareWith = async user => {
    const {service} = this.props;
    const signal = this.userController?.signal;
    this.set({compareUser: user, compareLoading: true, compareError: null, compareDiff: null});
    try {
      const objects = this.state.objects || await this.loadObjects(signal);
      const otherCore = await service.loadCore(user.id, {signal});
      const otherObjects = await service.loadObjectAccess(otherCore, {signal});
      const compareDiff = compareUsers({core: this.state.core, objects},
        {core: otherCore, objects: otherObjects});
      if (!signal?.aborted) this.set({compareDiff, compareLoading: false});
    } catch (error) {
      if (!signal?.aborted) this.set({compareLoading: false, compareError: error});
    }
  };

  // --- actions --------------------------------------------------------------------------

  copyId = async () => {
    await copyToClipboard(this.state.core.identity.id);
    this.set({copied: "Copied"});
    setTimeout(() => this.set({copied: ""}), 1500);
  };

  exportAs(format) {
    const {core, objects, fields, flows, ownership} = this.state;
    const report = buildUserAccessReport({core, objects, fields, flows, ownership});
    const name = `user-access-${(core.identity.username || core.identity.id).replace(/[^A-Za-z0-9._-]/g, "_")}`;
    if (format === "json") download(`${name}.json`, "application/json", JSON.stringify(report, null, 2));
    else download(`${name}.csv`, "text/csv", userAccessCsv(report));
  }

  // --- render: search ------------------------------------------------------------------

  renderSearch() {
    const {term, status, results, hasMore, searching, searchError, searched, sort, userId, core, searchOpen} = this.state;
    if (core && !searchOpen) {
      return h("section", {className: "permission-analysis__card ua360__search ua360__search--compact"},
        h("span", null, "Viewing ", h("strong", null, core.identity.name), ` · ${core.identity.username || core.identity.id}`),
        h("button", {type: "button", className: "slds-button slds-button_neutral", onClick: () => this.set({searchOpen: true})},
          "Change user"));
    }
    const sorted = sort === "name" ? [...results].sort((a, b) => a.name.localeCompare(b.name))
      : (sort === "lastLogin" ? [...results].sort((a, b) => String(b.lastLoginDate || "").localeCompare(String(a.lastLoginDate || "")))
      : results);
    return h("section", {className: "permission-analysis__card ua360__search"},
      h("div", {className: "ua360__section-head"},
        h("div", null, h("h2", null, "Find a Salesforce user"),
          h("p", {className: "permission-analysis__muted"},
            "Search by name, username, email, alias, federation ID, profile, role, license, or paste a User Id (005…)."))),
      h("div", {className: "ua360__search-row", ref: element => { this.searchRow = element; }},
        h("div", {className: "ua360__search-box"},
          h("input", {type: "search",
            value: term,
            placeholder: "e.g. faizan, john@company.com, 005…",
            autoComplete: "off",
            role: "combobox",
            "aria-label": "Search users",
            "aria-autocomplete": "list",
            "aria-expanded": this.state.recentOpen ? "true" : "false",
            "aria-controls": "ua360-recent",
            "aria-activedescendant": this.state.recentOpen && this.state.recentActive >= 0 ? `ua360-recent-${this.state.recentActive}` : undefined,
            onFocus: this.openRecent,
            onClick: this.openRecent,
            onBlur: this.onSearchBlur,
            onChange: this.onTermChange,
            onKeyDown: this.onSearchKey}),
          this.state.recentOpen ? h(RecommendList, {id: "ua360-recent",
            title: this.state.recent?.data?.title || "Signed in most recently",
            order: this.state.recent?.data?.order || "active users, latest sign-in first",
            items: this.state.recent?.data?.items || [],
            loading: Boolean(this.state.recent?.loading),
            error: this.state.recent?.error || null,
            active: this.state.recentActive,
            hint: "Type a name, username, email or Id to search every user.",
            empty: "No active user has signed in yet, or Salesforce does not show their sign-ins to you.",
            onChoose: this.chooseRecent,
            onActive: index => this.set({recentActive: index})}) : null),
        h(Filters, {label: "Status",
          value: status,
          options: [["all", "All"], ["active", "Active"], ["inactive", "Inactive"]],
          onChange: value => this.set({status: value}, () => this.search(0))}),
        h("select", {value: sort, "aria-label": "Sort users", onChange: event => this.set({sort: event.target.value})},
          h("option", {value: "relevance"}, "Active first, by name"), h("option", {value: "name"}, "Name"),
          h("option", {value: "lastLogin"}, "Last login")),
        h("button", {type: "button", className: "slds-button slds-button_brand", disabled: searching, onClick: () => this.search(0)},
          searching ? "Searching..." : "Search")),
      h(ErrorNote, {error: searchError, retry: () => this.search(0)}),
      searched && !searching && !results.length && !searchError
        ? h("p", {className: "ua360__empty"}, "No users match. Try part of a name, the email or the username.") : null,
      results.length ? h("div", {className: "ua360__results", role: "list"}, sorted.map(user => h("div", {role: "listitem",
        key: user.id,
        className: `ua360__result${user.id === userId ? " is-selected" : ""}`},
      h("span", {className: "permission-analysis__user-avatar", "aria-hidden": "true"}, initials(user.name)),
      h("div", {className: "ua360__result-main"}, h("strong", null, user.name), h("small", null, user.username),
        user.email && user.email !== user.username ? h("small", null, user.email) : null,
        user.systemUser ? h("span", {className: "ua360__system-user",
          title: "Built into Salesforce: its profile is not readable and it does not log in."}, "Built-in system user") : null),
      h("div", {className: "ua360__result-facts"},
        h("span", null, h("small", null, "Profile"), profileText(user)),
        h("span", null, h("small", null, "Role"), roleText(user)),
        h("span", null, h("small", null, "License"), licenseText(user)),
        h("span", null, h("small", null, "Last login"), lastLogin(user)),
        h("span", null, h("small", null, "User ID"), h("code", null, user.id))),
      h("span", {className: `permission-analysis__status permission-analysis__status--${user.active == null ? "unknown"
      : (user.active ? "active" : "inactive")}`}, user.active == null ? "Unknown" : (user.active ? "Active" : "Inactive")),
      h("button", {type: "button", className: "slds-button slds-button_brand", onClick: () => this.openUser(user.id)},
        "Open User Access 360")))) : null,
      hasMore ? h("button", {type: "button",
        className: "slds-button slds-button_neutral permission-analysis__more",
        disabled: searching,
        onClick: () => this.search(this.state.offset + 25)}, "Load more users") : null);
  }

  // --- render: workspace ------------------------------------------------------------------

  renderHeader() {
    const {core, copied} = this.state;
    const {sfHost} = this.props;
    const identity = core.identity;
    return h("section", {className: "permission-analysis__card ua360__header"},
      h("div", {className: "ua360__identity"},
        h("span", {className: "permission-analysis__user-avatar ua360__avatar", "aria-hidden": "true"}, initials(identity.name)),
        h("div", null,
          h("span", {className: "ua360__eyebrow"}, "User Access 360"),
          h("h2", null, identity.name),
          h("div", {className: "ua360__chips"},
            h("span", {className: `permission-analysis__status permission-analysis__status--${identity.active == null ? "unknown"
            : (identity.active ? "active" : "inactive")}`}, identity.active == null ? "Status unknown" : (identity.active ? "Active" : "Inactive")),
            identity.frozen ? h("span", {className: "permission-analysis__status permission-analysis__status--inactive"}, "Frozen") : null,
            h("span", {className: "ua360__chip"}, identity.profileName || (identity.systemUser ? "Salesforce system user" : "Profile not visible")),
            h("span", {className: "ua360__chip"}, roleText(identity)),
            h("span", {className: "ua360__chip"}, identity.license || identity.systemUser || "License not visible"))),
        h("div", {className: "permission-analysis__actions ua360__header-actions"},
          link(setupLink(sfHost, "user", identity.id), "Open User in Salesforce"),
          h("button", {type: "button", className: "slds-button slds-button_neutral", onClick: this.copyId}, copied || "Copy User ID"),
          h("button", {type: "button", className: "slds-button slds-button_neutral", onClick: () => this.exportAs("json")}, "Export JSON"),
          h("button", {type: "button", className: "slds-button slds-button_neutral", onClick: () => this.exportAs("csv")}, "Export CSV"),
          h("button", {type: "button",
            className: "slds-button slds-button_brand",
            disabled: this.state.coreLoading,
            onClick: () => this.openUser(identity.id, true)}, "Refresh User Access"))),
      h("dl", {className: "ua360__header-facts"},
        [["User ID", identity.id], ["Username", identity.username], ["Email", identity.email], ["Last login", lastLogin(identity)],
          ["Department", identity.department], ["Title", identity.title], ["Manager", identity.managerName]]
          .map(([label, value]) => h("div", {key: label}, h("dt", null, label), h("dd", null, value || "—")))),
      core.coverage !== COVERAGE.COMPLETE ? h("div", {className: "permission-analysis__notice permission-analysis__notice--warning"},
        h("strong", null, "Partial analysis. "),
        `${core.evidence?.reason || "Some permission sources could not be read."} Missing evidence is shown as Unknown, never as denied.`,
        sourceProblems(core) ? h("small", {className: "ua360__source-problems"}, sourceProblems(core)) : null)
      : null,
      core.cacheState === "stale" ? h("div", {className: "permission-analysis__notice permission-analysis__notice--warning"},
        h("strong", null, "Showing the last successful analysis. "), core.refreshError?.message || "The refresh failed.") : null);
  }

  renderTabs() {
    return h("nav", {className: "ua360__tabs", role: "tablist", "aria-label": "User Access 360 sections"},
      TABS.map(([key, label]) => h("button", {type: "button",
        role: "tab",
        key,
        "aria-selected": this.state.tab === key,
        className: this.state.tab === key ? "is-active" : "",
        onClick: () => this.selectTab(key)}, label)));
  }

  /**
   * The access summary in plain language: one verdict, then what data they can work with, which
   * powerful permissions they hold, and the setup items given to them by name. Every count opens
   * the tab with the rows it counted.
   */
  renderOverview() {
    const {core} = this.state;
    return h("div", null,
      h(Section, {title: "Access summary", evidence: core.evidence},
        this.renderVerdict(),
        h("div", {className: "ua360__summary"}, this.renderObjectSummary(), this.renderPowerSummary(), this.renderSetupSummary())),
      h(Section, {title: "Access profile"},
        h("div", {className: "ua360__areas"}, core.risk.areas.map(area => h(AreaCard, {key: area.area, area, onClick: () => this.selectTab("risk")}))),
        h("p", {className: "permission-analysis__muted ua360__note"},
          "Elevated: at least one permission of the area is granted. Standard: none is. Unknown: Salesforce did not return one of them. "
          + "Hover a card for the details.")),
      this.renderSourceMap());
  }

  /** One sentence on how far their data access reaches, the sources behind it, and whether every source was read. */
  renderVerdict() {
    const {core, objects} = this.state;
    const identity = core.identity;
    const has = key => core.systemPermissions[key]?.granted === true;
    const counts = objectCountsOf(objects);
    const those = counts ? "those objects" : "the objects they can use";
    const verdict = has("ModifyAllData")
      ? {tone: "full", title: "Full data access", text: `With Modify All Data, they can see, change and delete every record of ${those}, whatever the sharing settings.`}
      : (has("ViewAllData")
        ? {tone: "view", title: "Can see all records", text: `With View All Data, they can see every record of ${those}, whatever the sharing settings.`}
        : {tone: "standard", title: "Standard access", text: `Sharing settings and record ownership decide which records of ${those} they see.`});
    const unknown = Object.values(core.systemPermissions).filter(item => UNKNOWN_STATES.includes(item.state)).length;
    const complete = core.coverage === COVERAGE.COMPLETE && !unknown;
    const kinds = kind => core.sources.filter(source => source.kind === kind);
    const profile = kinds(SOURCE_KINDS.PROFILE)[0];
    const sets = kinds(SOURCE_KINDS.PERMISSION_SET).length;
    const groups = kinds(SOURCE_KINDS.PERMISSION_SET_GROUP).length;
    return h("div", {className: `ua360__verdict ua360__verdict--${verdict.tone}`},
      h("div", {className: "ua360__verdict-text"},
        h("strong", null, verdict.title),
        h("p", null, counts
          ? `${identity.name} can read ${num(counts.read)} of ${num(counts.total)} objects and edit ${num(counts.edit)}. ${verdict.text}`
          : verdict.text)),
      h("div", {className: "ua360__verdict-chips"},
        h("button", {type: "button", className: "ua360__pill", onClick: () => this.selectTab("sources")},
          h("small", null, "Profile"), profile?.label || profileText(identity)),
        h("button", {type: "button", className: "ua360__pill", onClick: () => this.selectTab("sources")},
          h("small", null, "Permission sets"), num(sets)),
        h("button", {type: "button", className: "ua360__pill", onClick: () => this.selectTab("sources")},
          h("small", null, "Permission set groups"), num(groups)),
        h("button", {type: "button",
          className: `ua360__pill ua360__pill--${complete ? "ok" : "warn"}`,
          onClick: () => this.selectTab(complete ? "evidence" : "permissions")},
        complete ? "✓ Every permission source was read" : `${num(unknown)} permission${unknown === 1 ? "" : "s"} could not be determined`)));
  }

  renderObjectSummary() {
    const {objects, objectsError} = this.state;
    const counts = objectCountsOf(objects);
    let body;
    if (!objects && !objectsError) body = h(Loading, {label: "Reading object permissions..."});
    else if (!counts) {
      body = h("div", null, h("p", {className: "ua360__summary-missing"}, "Unavailable: Salesforce did not return object permissions. "
        + "Nothing is shown as 0."), h(ErrorNote, {error: objects?.error || objectsError, retry: () => this.loadObjects()}));
    } else {
      const ofRead = `of the ${num(counts.read)} objects they can read`;
      body = h("div", null,
        h("p", {className: "ua360__summary-big"}, h("strong", null, num(counts.read)), ` of ${num(counts.total)} objects they can read`),
        h("ul", {className: "ua360__bars"},
          h(SummaryBar, {label: "Read",
            value: counts.read,
            max: counts.total,
            hint: `Objects in this org they can read: ${num(counts.read)} of ${num(counts.total)}`,
            onClick: () => this.showObjects("read")}),
          h(SummaryBar, {label: "Create", value: counts.create, max: counts.read, hint: ofRead, onClick: () => this.showObjects("create")}),
          h(SummaryBar, {label: "Edit", value: counts.edit, max: counts.read, hint: ofRead, onClick: () => this.showObjects("edit")}),
          h(SummaryBar, {label: "Delete", value: counts.delete, max: counts.read, hint: ofRead, onClick: () => this.showObjects("delete")}),
          h(SummaryBar, {label: "View All records",
            value: counts.viewAll,
            max: counts.read,
            hint: `Every record of the object, whatever the sharing; ${ofRead}`,
            onClick: () => this.showObjects("viewAll")}),
          h(SummaryBar, {label: "Modify All records",
            value: counts.modifyAll,
            max: counts.read,
            hint: `Change every record of the object; ${ofRead}`,
            onClick: () => this.showObjects("modifyAll")})),
        h("div", {className: "ua360__summary-links"},
          h("button", {type: "button", className: "ua360__link-button", onClick: () => this.showObjects("none")},
            `No access: ${num(counts.none)} object${counts.none === 1 ? "" : "s"} →`),
          counts.unknown ? h("button", {type: "button", className: "ua360__link-button ua360__link-button--warn", onClick: () => this.showObjects("unknown")},
            `Could not be determined: ${num(counts.unknown)} →`) : null));
    }
    return h("div", {className: "ua360__summary-card"},
      h("div", {className: "ua360__summary-head"}, h("h3", null, "Objects"), h("small", null, "What data they can work with")),
      body);
  }

  renderPowerSummary() {
    const {core} = this.state;
    const granted = Object.values(core.systemPermissions).filter(item => item.granted).length;
    const items = core.risk.items;
    const shown = items.slice(0, 8);
    return h("div", {className: "ua360__summary-card"},
      h("div", {className: "ua360__summary-head"}, h("h3", null, "Powerful permissions"), h("small", null, "System permissions that reach across the org")),
      h("p", {className: "ua360__summary-big"}, h("strong", null, num(granted)), " system permissions granted"),
      h("button", {type: "button", className: "ua360__bar-row ua360__bar-row--plain", onClick: () => this.selectTab("risk")},
        h("span", {className: "ua360__bar-label"}, "High impact"),
        h("span", {className: `ua360__count-badge${items.length ? " ua360__count-badge--warn" : ""}`}, num(items.length)),
        h("small", null, items.length ? "can change data, users or configuration org-wide" : "none granted")),
      shown.length ? h("ul", {className: "ua360__power-list"}, shown.map(item => h("li", {key: item.key},
        h("button", {type: "button", title: item.why, onClick: () => this.selectTab("risk")}, item.label)))) : null,
      items.length > shown.length ? h("button", {type: "button", className: "ua360__link-button", onClick: () => this.selectTab("risk")},
        `+${num(items.length - shown.length)} more high-impact permissions →`) : null,
      h("button", {type: "button", className: "ua360__link-button", onClick: () => this.selectTab("permissions")}, "See every system permission →"));
  }

  renderSetupSummary() {
    const {setup, setupError, ownership, flows} = this.state;
    const size = list => (setup ? (list || []).length : (setupError ? null : undefined));
    const value = list => {
      const result = size(list);
      return result === undefined ? "…" : (result == null ? "—" : num(result));
    };
    const row = (label, list, tab, hint) => h("li", {key: label}, h("button", {type: "button", className: "ua360__bar-row ua360__bar-row--plain", title: hint, onClick: () => this.selectTab(tab)},
      h("span", {className: "ua360__bar-label"}, label), h("strong", null, value(list))));
    const owned = ownership?.rows.find(item => item.object === "Account")?.owned;
    return h("div", {className: "ua360__summary-card"},
      h("div", {className: "ua360__summary-head"}, h("h3", null, "Apps, code & automation"), h("small", null, "Setup items given to them by name")),
      h("ul", {className: "ua360__bars"},
        row("Apex classes", setup?.apexClasses, "apex", "Apex classes their profile or permission sets let them run"),
        row("Visualforce pages", setup?.pages, "apex", "Visualforce pages their profile or permission sets let them open"),
        row("Flows given by name", setup?.flows, "flows", "Most flows run with the Run Flows permission; this counts flows "
          + "restricted to chosen profiles or permission sets that include theirs"),
        row("Apps", setup?.apps, "apps", "Apps assigned to their profile or permission sets"),
        row("Custom permissions", setup?.customPermissions, "apps", "Custom permissions their profile or permission sets grant"),
        h("li", {key: "owned"}, h("button", {type: "button", className: "ua360__bar-row ua360__bar-row--plain", onClick: () => this.selectTab("ownership")},
          h("span", {className: "ua360__bar-label"}, "Accounts they own"), h("strong", null, owned == null ? "Count →" : num(owned))))),
      flows ? h("p", {className: "ua360__summary-note"}, `Flows they can run: ${num(flows.counts.runnable)}`
        + (flows.counts.unknown ? `, ${num(flows.counts.unknown)} unclear` : "")) : null,
      setupError ? h("p", {className: "ua360__summary-missing"}, "Unavailable: Salesforce did not return setup access.") : null);
  }

  /** The provenance graph: user → sources (→ group components) → what each grants. */
  renderSourceMap() {
    const {core, objects} = this.state;
    const grants = source => {
      const system = Object.values(core.systemPermissions).filter(item => item.granted
        && item.sources.some(ref => ref.sourceId === source.id)).length;
      const objectCount = objects ? objects.rows.filter(row => Object.values(row.permissions)
        .some(item => item.granted && item.sources.some(ref => ref.sourceId === source.id))).length : null;
      return `${system} system permission${system === 1 ? "" : "s"} · ${objectCount == null ? "objects loading" : `${objectCount} object${objectCount === 1 ? "" : "s"}`}`;
    };
    return h(Section, {title: "Where access comes from"},
      h("div", {className: "ua360__graph"},
        h("div", {className: "ua360__graph-user"}, h("strong", null, core.identity.name), h("small", null, "User")),
        h("div", {className: "ua360__graph-sources"}, core.sources.map(source => h("button", {type: "button",
          key: source.id,
          className: `ua360__graph-node ua360__graph-node--${source.kind.replaceAll(" ", "-").toLowerCase()}`,
          onClick: () => this.openSource(source)},
        h("small", null, source.kind), h("strong", null, source.label), h("span", null, grants(source)),
        source.components?.length ? h("ul", null, source.components.map(component => h("li", {key: component.id},
          `${component.kind}: ${component.label}`))) : null))),
        h("div", {className: "ua360__graph-effective"}, h("strong", null, "Effective access"),
          h("small", null, "The union of every source's grants. Click a source for what it grants and who else has it."))));
  }

  renderIdentity() {
    const {core} = this.state;
    const identity = core.identity;
    const rows = [["Salesforce ID", identity.id], ["Name", identity.name], ["First name", identity.firstName],
      ["Last name", identity.lastName], ["Username", identity.username], ["Email", identity.email], ["Alias", identity.alias],
      ["Nickname", identity.nickname], ["Federation ID", identity.federationId],
      ["Active", identity.active == null ? null : (identity.active ? "Yes" : "No")],
      ["Frozen", identity.frozen == null ? "Not visible" : (identity.frozen ? "Yes" : "No")],
      ["Password locked", identity.passwordLocked == null ? "Not visible" : (identity.passwordLocked ? "Yes" : "No")],
      ["User type", identity.userType], ["User license", licenseText(identity)], ["Profile", profileText(identity)],
      ["Role", identity.roleName], ["Manager", identity.managerName], ["Department", identity.department],
      ["Title", identity.title], ["Company", identity.company], ["Division", identity.division], ["Locale", identity.locale],
      ["Language", identity.language], ["Time zone", identity.timeZone], ["Email encoding", identity.emailEncoding],
      ["Created", identity.createdDate ? `${dateTime(identity.createdDate)}${identity.createdBy ? ` by ${identity.createdBy}` : ""}` : null],
      ["Last modified", identity.lastModifiedDate ? `${dateTime(identity.lastModifiedDate)}${identity.lastModifiedBy
        ? ` by ${identity.lastModifiedBy}` : ""}` : null],
      ["Last login", lastLogin(identity)], ["Last password change", identity.lastPasswordChangeDate
        ? dateTime(identity.lastPasswordChangeDate) : null]];
    return h(Section, {title: "Identity", evidence: core.evidence},
      h("dl", {className: "ua360__facts"}, rows.map(([label, value]) => h("div", {key: label}, h("dt", null, label),
        h("dd", null, value || "Unavailable")))),
      h("p", {className: "permission-analysis__muted ua360__note"}, "Credentials and other secrets are never read or shown."));
  }

  renderPermissions() {
    const {core, permissionText, permissionFilter} = this.state;
    const needle = permissionText.trim().toLowerCase();
    const rows = Object.entries(core.systemPermissions).map(([key, entry]) => ({key,
      entry,
      definition: core.systemDefinitions[key],
      risk: core.risk.items.find(item => item.key === key)}))
      .filter(row => !needle || `${row.key} ${row.definition?.label}`.toLowerCase().includes(needle))
      .filter(row => permissionFilter === "all" || (permissionFilter === "granted" && row.entry.granted)
        || (permissionFilter === "highImpact" && row.risk) || (permissionFilter === "unknown" && UNKNOWN_STATES.includes(row.entry.state)))
      .sort((a, b) => Number(b.entry.granted) - Number(a.entry.granted) || String(a.definition?.label).localeCompare(String(b.definition?.label)));
    const entries = Object.values(core.systemPermissions);
    const permissionCounts = {granted: entries.filter(entry => entry.granted).length,
      highImpact: core.risk.items.length,
      unknown: entries.filter(entry => UNKNOWN_STATES.includes(entry.state)).length,
      all: entries.length};
    return h(Section, {title: `System permissions (${Object.keys(core.systemPermissions).length} in this org)`,
      evidence: core.evidence,
      actions: h(Filters, {label: "Filter permissions",
        value: permissionFilter,
        options: PERMISSION_FILTERS,
        counts: permissionCounts,
        onChange: value => this.set({permissionFilter: value})})},
    h("input", {type: "search",
      className: "ua360__filter-input",
      placeholder: "Filter permissions",
      value: permissionText,
      onChange: event => this.set({permissionText: event.target.value})}),
    h("div", {className: "permission-analysis__table-wrap"}, h("table", {className: "permission-analysis__table"},
      h("thead", null, h("tr", null, h("th", null, "Permission"), h("th", null, "Effective state"), h("th", null, "Source(s)"),
        h("th", null, "Impact"))),
      h("tbody", null, rows.length ? rows.map(row => h("tr", {key: row.key},
        h("td", null, h("strong", null, row.definition?.label || row.key), h("small", {className: "ua360__api"}, row.definition?.field)),
        h("td", null, h(StateBadge, {permission: row.entry, onClick: () => this.explain({kind: "system", target: row.key})})),
        h("td", null, row.entry.granted ? sourceText(row.entry.sources) : (row.entry.notes || "—")),
        h("td", null, row.risk ? h("span", {className: "ua360__impact", title: row.risk.why}, "High impact") : "")))
      : h("tr", null, h("td", {colSpan: 4}, "No permissions match this filter."))))));
  }

  renderObjects() {
    const {objects, objectsLoading, objectsError, objectText, objectFilter, objectCustom, objectLimit} = this.state;
    if (!objects) {
      return h(Section, {title: "Object access"}, objectsLoading ? h(Loading, {label: "Loading object permissions..."})
        : h(ErrorNote, {error: objectsError, retry: () => this.loadObjects()}));
    }
    const needle = objectText.trim().toLowerCase();
    // Every object in the org (`listed`), not only those a permission source mentions.
    const all = objects.listed || objects.rows;
    const matches = (row, filter) => (filter === "all" ? true : (filter === "unknown" ? rowUnknown(row)
      : (filter === "none" ? rowNoAccess(row) : row.permissions[filter]?.granted === true)));
    const searched = all.filter(row => (!needle || `${row.apiName} ${row.label || ""}`.toLowerCase().includes(needle))
      && (!objectCustom || row.apiName.endsWith("__c")));
    // Each filter shows how many objects it would list, within the search.
    const filterCounts = Object.fromEntries(OBJECT_FILTERS.map(([key]) => [key, searched.filter(row => matches(row, key)).length]));
    // Objects with access first, then those not determined, then those without access; by name within each.
    const rank = row => (Object.values(row.permissions).some(item => item.granted) ? 0 : (rowUnknown(row) ? 1 : 2));
    const rows = searched.filter(row => matches(row, objectFilter)).map((row, index) => ({row, index}))
      .sort((a, b) => rank(a.row) - rank(b.row) || a.index - b.index).map(item => item.row);
    const visible = rows.slice(0, objectLimit);
    const keys = Object.entries(OBJECT_PERMISSION_FIELDS);
    const customCount = all.filter(row => row.apiName.endsWith("__c")).length;
    const effective = row => (keys.every(([key]) => row.permissions[key]?.granted) ? "Full access" : row.summary);
    return h(Section, {title: `Object access (${plural(all.length, "object")} · ${num(objects.counts.read)} readable)`,
      evidence: objects.evidence},
    // Salesforce refused or failed the permission query: say why here, above cells that can only show "!".
    objects.error ? h(ErrorNote, {error: objects.error, retry: () => this.loadObjects()}) : null,
    h(Filters, {label: "Filter objects",
      value: objectFilter,
      options: OBJECT_FILTERS,
      counts: filterCounts,
      onChange: value => this.set({objectFilter: value, objectLimit: 100})}),
    h("div", {className: "ua360__object-tools"},
      h("input", {type: "search",
        className: "ua360__filter-input",
        placeholder: "Search objects, or type an API name to check one",
        value: objectText,
        onChange: event => this.set({objectText: event.target.value, objectLimit: 100})}),
      h("label", {className: "ua360__toggle"},
        h("input", {type: "checkbox", checked: objectCustom, onChange: event => this.set({objectCustom: event.target.checked, objectLimit: 100})}),
        ` Custom objects only (${num(customCount)})`)),
    h(AccessLegend, null),
    needle && !rows.length && /^[A-Za-z][A-Za-z0-9_]*$/.test(objectText.trim()) ? h("p", {className: "ua360__empty"},
      `No permission source grants anything on ${objectText.trim()}. `,
      h("button", {type: "button",
        className: "slds-button slds-button_neutral",
        onClick: () => this.explain({kind: "object", target: objectText.trim(), permission: "read"})}, "Why not?")) : null,
    h("div", {className: "permission-analysis__table-wrap"}, h("table", {className: "permission-analysis__table ua360__matrix"},
      h("thead", null, h("tr", null, h("th", null, "Object"), keys.map(([key, item]) => h("th", {key, className: "ua360__matrix-mark"}, item.label)),
        h("th", null, "Their access"), h("th", null, ""))),
      h("tbody", null, visible.map(row => {
        const via = grantingSources(row);
        return h("tr", {key: row.apiName, className: rank(row) === 2 ? "is-none" : ""},
          h("td", null, h("button", {type: "button", className: "ua360__link-button", onClick: () => this.openObject(row.apiName)},
            row.label || row.apiName), row.label && row.label !== row.apiName ? h("small", {className: "ua360__api"}, row.apiName) : null),
          keys.map(([key, item]) => h("td", {key, className: "ua360__matrix-mark"}, h(AccessMark, {permission: row.permissions[key],
            label: item.label,
            onClick: () => this.explain({kind: "object", target: row.apiName, permission: key})}))),
          h("td", null, h("strong", {className: "ua360__effective"}, effective(row)),
            via.length ? h("small", {className: "ua360__via"}, `via ${via.slice(0, 2).join(", ")}${via.length > 2 ? ` +${via.length - 2}` : ""}`) : null),
          h("td", null, h("button", {type: "button",
            className: "ua360__link-button",
            onClick: () => this.openObject(row.apiName)}, "Details →")));
      })))),
    !rows.length && !needle ? h("p", {className: "ua360__empty"}, "No object matches this filter.") : null,
    rows.length > visible.length ? h("button", {type: "button",
      className: "slds-button slds-button_neutral permission-analysis__more",
      onClick: () => this.set({objectLimit: objectLimit + 100})}, `Show 100 more (${num(rows.length - visible.length)} remaining)`) : null);
  }

  renderFieldTable(fields) {
    const {fieldText, fieldFilter} = this.state;
    const needle = fieldText.trim().toLowerCase();
    const rows = fields.rows.filter(row => !needle || `${row.apiName} ${row.label}`.toLowerCase().includes(needle))
      .filter(row => fieldFilter === "all" || (fieldFilter === "readable" && row.permissions.read.granted)
        || (fieldFilter === "editable" && row.permissions.edit.granted)
        || (fieldFilter === "notReadable" && !row.permissions.read.granted && !UNKNOWN_STATES.includes(row.permissions.read.state))
        || (fieldFilter === "notEditable" && !row.permissions.edit.granted && !UNKNOWN_STATES.includes(row.permissions.edit.state))
        || (fieldFilter === "unknown" && (UNKNOWN_STATES.includes(row.permissions.read.state)
          || UNKNOWN_STATES.includes(row.permissions.edit.state))));
    return h("div", null,
      h("div", {className: "ua360__toolbar"},
        h("input", {type: "search",
          className: "ua360__filter-input",
          placeholder: "Search fields",
          value: fieldText,
          onChange: event => this.set({fieldText: event.target.value})}),
        h(Filters, {label: "Filter fields", value: fieldFilter, options: FIELD_FILTERS, onChange: value => this.set({fieldFilter: value})})),
      h("p", {className: "permission-analysis__muted"}, `${fields.counts.readable} readable · ${fields.counts.editable} editable of ${fields.rows.length} fields`),
      h(AccessLegend, null),
      h("div", {className: "permission-analysis__table-wrap"}, h("table", {className: "permission-analysis__table"},
        h("thead", null, h("tr", null, ["Field", "API name", "Type", "Read", "Edit", "Required", "Source"]
          .map(label => h("th", {key: label}, label)))),
        h("tbody", null, rows.map(row => h("tr", {key: row.apiName},
          h("td", null, row.label), h("td", null, h("code", null, row.apiName.split(".")[1])), h("td", null, row.type || "—"),
          [["read", "Read"], ["edit", "Edit"]].map(([key, name]) => h("td", {key, className: "ua360__matrix-mark"}, h(AccessMark, {permission: row.permissions[key],
            label: name,
            onClick: () => this.explain({kind: "field", target: row.apiName, permission: key})}))),
          h("td", null, row.required == null ? "—" : (row.required ? "Yes" : "No")),
          h("td", null, row.note ? h("small", null, row.note) : (row.permissions.read.granted
            ? sourceText(row.permissions.read.sources) : "—"))))))),
      h(EvidenceNote, {evidence: fields.evidence}));
  }

  renderFields() {
    const {objects, fieldView, fieldPick, fieldsObject, fields, fieldsLoading, fieldsError} = this.state;
    const options = (objects?.listed || objects?.rows || []).map(row => row.apiName);
    const pick = fieldPick.trim();
    const picker = h("div", {className: "ua360__toolbar"},
      h("label", {htmlFor: "ua360-field-object"}, "Object"),
      h("input", {id: "ua360-field-object",
        list: "ua360-objects",
        className: "ua360__filter-input",
        value: fieldPick,
        placeholder: "All objects, or choose one to see every field on it",
        onChange: event => this.set({fieldPick: event.target.value}),
        onKeyDown: event => {
          if (event.key === "Enter" && pick) this.showObjectFields(pick);
        }}),
      h("datalist", {id: "ua360-objects"}, options.map(name => h("option", {key: name, value: name}))),
      h("button", {type: "button",
        className: "slds-button slds-button_brand",
        disabled: !pick || (fieldsLoading && fieldsObject === pick),
        onClick: () => this.showObjectFields(pick)}, "Show its fields"),
      fieldView === "object" ? h("button", {type: "button",
        className: "slds-button slds-button_neutral",
        onClick: () => this.set({fieldView: "all", fieldPick: ""})}, "All objects") : null);
    if (fieldView !== "object") return this.renderAllFields(picker);
    return h(Section, {title: `Field access on ${fieldsObject}`},
      picker,
      fieldsLoading ? h(Loading, {label: `Loading field permissions for ${fieldsObject}...`}) : null,
      h(ErrorNote, {error: fieldsError, retry: () => this.loadFields(fieldsObject)}),
      fields && !fieldsLoading ? this.renderFieldTable(fields) : null);
  }

  /** Every field a permission source of this user mentions, on every object (like the Flows list). */
  renderAllFields(picker) {
    const {fieldsAll, fieldsAllLoading, fieldsAllError, allFieldText, allFieldFilter, allFieldLimit} = this.state;
    if (!fieldsAll) {
      return h(Section, {title: "Field access"}, picker, fieldsAllLoading ? h(Loading, {label: "Loading field permissions on every object..."})
        : h(ErrorNote, {error: fieldsAllError, retry: () => this.loadAllFields()}));
    }
    const needle = allFieldText.trim().toLowerCase();
    const unknown = row => UNKNOWN_STATES.includes(row.permissions.read.state) || UNKNOWN_STATES.includes(row.permissions.edit.state);
    const rows = fieldsAll.rows.filter(row => !needle || row.apiName.toLowerCase().includes(needle))
      .filter(row => allFieldFilter === "all" || (allFieldFilter === "readable" && row.permissions.read.granted)
        || (allFieldFilter === "editable" && row.permissions.edit.granted)
        || (allFieldFilter === "readOnly" && row.permissions.read.granted && !row.permissions.edit.granted)
        || (allFieldFilter === "unknown" && unknown(row)));
    const visible = rows.slice(0, allFieldLimit);
    const {counts} = fieldsAll;
    const noFields = fieldsAll.coverage === COVERAGE.COMPLETE ? "No permission source of this user grants access to any field."
      : "This user's permission sources could not be read, so field access is Unknown.";
    const empty = fieldsAll.rows.length ? "No fields match this search or filter." : noFields;
    return h(Section, {title: `Field access (${plural(fieldsAll.rows.length, "field")} on ${plural(counts.objects, "object")})`,
      evidence: fieldsAll.evidence,
      actions: h(Filters, {label: "Filter fields",
        value: allFieldFilter,
        options: ALL_FIELD_FILTERS,
        onChange: value => this.set({allFieldFilter: value, allFieldLimit: 100})})},
    picker,
    h("div", {className: "permission-analysis__notice"},
      h("strong", null, `${counts.readable} readable · ${counts.editable} editable. `),
      "Lists every field one of this user's permission sources mentions. Fields no source mentions are not readable by "
        + "this user and are not listed; choose an object to see all of its fields, with their labels."),
    h("input", {type: "search",
      className: "ua360__filter-input",
      placeholder: "Search fields or objects",
      value: allFieldText,
      onChange: event => this.set({allFieldText: event.target.value, allFieldLimit: 100})}),
    h(AccessLegend, null),
    h("div", {className: "permission-analysis__table-wrap"}, h("table", {className: "permission-analysis__table"},
      h("thead", null, h("tr", null, ["Field", "Object", "Read", "Edit", "Source", ""].map(label => h("th", {key: label}, label)))),
      h("tbody", null, visible.length ? visible.map(row => h("tr", {key: row.apiName},
        h("td", null, h("code", null, row.field)),
        h("td", null, h("button", {type: "button", className: "ua360__link-button", onClick: () => this.showObjectFields(row.object)},
          row.object)),
        [["read", "Read"], ["edit", "Edit"]].map(([key, name]) => h("td", {key, className: "ua360__matrix-mark"}, h(AccessMark, {permission: row.permissions[key],
          label: name,
          onClick: () => this.explain({kind: "field", target: row.apiName, permission: key})}))),
        h("td", null, row.permissions.read.granted ? sourceText(row.permissions.read.sources) : "—"),
        h("td", null, h("button", {type: "button",
          className: "slds-button slds-button_neutral",
          onClick: () => this.showObjectFields(row.object)}, "All fields"))))
      : h("tr", null, h("td", {colSpan: 6}, empty))))),
    rows.length > visible.length ? h("button", {type: "button",
      className: "slds-button slds-button_neutral permission-analysis__more",
      onClick: () => this.set({allFieldLimit: allFieldLimit + 100})}, `Show 100 more (${rows.length - visible.length} remaining)`) : null);
  }

  renderFlows() {
    const {flows, flowsLoading, flowsError, flowText, flowFilter} = this.state;
    if (!flows) {
      return h(Section, {title: "Flow access"}, flowsLoading ? h(Loading, {label: "Loading flows and flow access..."})
        : h(ErrorNote, {error: flowsError, retry: () => this.loadFlows()}));
    }
    const needle = flowText.trim().toLowerCase();
    const rows = flows.rows.filter(row => !needle || `${row.label} ${row.apiName}`.toLowerCase().includes(needle))
      .filter(row => flowFilter === "all" || (flowFilter === "runnable" && row.run.granted)
        || (flowFilter === "notRunnable" && !row.run.granted && !UNKNOWN_STATES.includes(row.run.state) && !row.automatic)
        || (flowFilter === "unknown" && UNKNOWN_STATES.includes(row.run.state)) || (flowFilter === "active" && row.active === true)
        || (flowFilter === "inactive" && row.active === false) || (flowFilter === "automatic" && row.automatic));
    return h(Section, {title: `Flow access (${flows.rows.length} flows)`,
      evidence: flows.evidence,
      actions: h(Filters, {label: "Filter flows", value: flowFilter, options: FLOW_FILTERS, onChange: value => this.set({flowFilter: value})})},
    h("div", {className: "permission-analysis__notice"},
      h("strong", null, "Run Flows: "), flows.runFlows ? `${flows.runFlows.state}${flows.runFlows.granted
        ? ` (${sourceText(flows.runFlows.sources)})` : ""}` : "Not exposed by this org",
      ". Run Flows alone does not prove access to a flow that restricts access to enabled profiles or permission sets; "
        + "open a flow to check it."),
    h("input", {type: "search",
      className: "ua360__filter-input",
      placeholder: "Search flows",
      value: flowText,
      onChange: event => this.set({flowText: event.target.value})}),
    h("div", {className: "permission-analysis__table-wrap"}, h("table", {className: "permission-analysis__table"},
      h("thead", null, h("tr", null, ["Flow", "Type", "Status", "Can run?", "Access source", ""].map(label => h("th", {key: label}, label)))),
      h("tbody", null, rows.map(row => h("tr", {key: row.id || row.apiName},
        h("td", null, h("strong", null, row.label), h("small", {className: "ua360__api"}, row.apiName)),
        h("td", null, row.automatic ? `${row.type || "Flow"} (automatic)` : (row.type || "—")),
        h("td", null, row.active == null ? "—" : (row.active ? "Active" : "Inactive")),
        h("td", null, h(StateBadge, {permission: row.run, compact: true, onClick: () => this.explain({kind: "flow", target: row.id})})),
        h("td", null, row.run.granted ? sourceText(row.run.sources) : h("small", null, row.reason)),
        h("td", null, h("button", {type: "button", className: "slds-button slds-button_neutral", onClick: () => this.openFlow(row)},
          "Details"))))))));
  }

  renderEntityTable(title, entries, kindLink) {
    const {sfHost} = this.props;
    return h("div", {className: "ua360__subsection"}, h("h3", null, `${title} (${entries.length})`),
      entries.length ? h("div", {className: "permission-analysis__table-wrap"}, h("table", {className: "permission-analysis__table"},
        h("thead", null, h("tr", null, ["Name", "Namespace", "Access", "Source(s)", ""].map(label => h("th", {key: label}, label)))),
        h("tbody", null, entries.map(entry => h("tr", {key: entry.id},
          h("td", null, h("strong", null, entry.label), entry.apiName && entry.apiName !== entry.label
            ? h("small", {className: "ua360__api"}, entry.apiName) : null),
          h("td", null, entry.namespace || "—"),
          h("td", null, h(StateBadge, {permission: entry.access, compact: true})),
          h("td", null, sourceText(entry.access.sources)),
          h("td", null, kindLink ? link(setupLink(sfHost, kindLink, entry.id), "Open") : null))))))
      : h("p", {className: "ua360__empty"}, "None granted explicitly by the user's permission sources."));
  }

  renderApex() {
    const {setup, setupLoading, setupError} = this.state;
    if (!setup) {
      return h(Section, {title: "Apex & Visualforce"}, setupLoading ? h(Loading, null)
        : h(ErrorNote, {error: setupError, retry: () => this.loadSetup()}));
    }
    return h(Section, {title: "Apex classes & Visualforce pages", evidence: setup.evidence},
      this.renderEntityTable("Apex classes", setup.apexClasses, "apex"),
      this.renderEntityTable("Visualforce pages", setup.pages, null),
      h("p", {className: "permission-analysis__muted ua360__note"}, setup.limitations[0],
        " Lightning components have no per-user access record, so they are not listed."));
  }

  renderApps() {
    const {setup, setupLoading, setupError} = this.state;
    if (!setup) {
      return h(Section, {title: "Apps & Tabs"}, setupLoading ? h(Loading, null)
        : h(ErrorNote, {error: setupError, retry: () => this.loadSetup()}));
    }
    return h(Section, {title: "Apps, tabs and other access", evidence: setup.evidence},
      this.renderEntityTable("Apps", setup.apps, null),
      this.renderEntityTable("Custom permissions", setup.customPermissions, null),
      this.renderEntityTable("Connected apps", setup.connectedApps, null),
      setup.other.length ? this.renderEntityTable("Other setup access", setup.other, null) : null,
      h("div", {className: "ua360__subsection"}, h("h3", null, `Tab visibility (${setup.tabs.length})`),
        setup.tabError ? h(ErrorNote, {error: setup.tabError}) : null,
        setup.tabs.length ? h("div", {className: "permission-analysis__table-wrap"}, h("table", {className: "permission-analysis__table"},
          h("thead", null, h("tr", null, h("th", null, "Tab"), h("th", null, "Visibility"), h("th", null, "Source"))),
          h("tbody", null, setup.tabs.map((tab, index) => h("tr", {key: `${tab.name}:${index}`}, h("td", null, tab.name),
            h("td", null, tab.visibility), h("td", null, `${tab.source.kind}: ${tab.source.label}`))))))
        : h("p", {className: "ua360__empty"}, "No tab settings were returned for the user's permission sources."),
        h("p", {className: "permission-analysis__muted ua360__note"}, setup.limitations[1])));
  }

  renderOwnership() {
    const {ownership, ownershipLoading, ownershipError, extraObject, records, recordsLoading} = this.state;
    const {sfHost} = this.props;
    return h("div", null,
      h(Section, {title: "Records owned and created",
        evidence: ownership?.evidence,
        actions: h("div", {className: "ua360__toolbar"},
          h("input", {className: "ua360__filter-input",
            placeholder: "Add an object, e.g. Project__c",
            value: extraObject,
            onChange: event => this.set({extraObject: event.target.value})}),
          h("button", {type: "button",
            className: "slds-button slds-button_neutral",
            disabled: !/^[A-Za-z][A-Za-z0-9_]*$/.test(extraObject.trim()) || ownershipLoading,
            onClick: () => this.loadOwnership(extraObject.trim())}, "Count"))},
      ownershipLoading ? h(Loading, {label: "Counting records..."}) : null,
      h(ErrorNote, {error: ownershipError, retry: () => this.loadOwnership()}),
      ownership ? h("div", {className: "permission-analysis__table-wrap"}, h("table", {className: "permission-analysis__table"},
        h("thead", null, h("tr", null, ["Object", "Owned", "Created", ""].map(label => h("th", {key: label}, label)))),
        h("tbody", null, ownership.rows.map(row => h("tr", {key: row.object},
          h("td", null, row.label),
          h("td", null, row.ownedError ? h("small", null, row.ownedError.message) : row.owned),
          h("td", null, row.createdError ? h("small", null, row.createdError.message) : row.created),
          h("td", null, h("div", {className: "permission-analysis__actions"},
            h("button", {type: "button",
              className: "slds-button slds-button_neutral",
              disabled: !row.owned,
              onClick: () => this.loadRecords(row.object, "owned")}, "View owned"),
            h("button", {type: "button",
              className: "slds-button slds-button_neutral",
              disabled: !row.created,
              onClick: () => this.loadRecords(row.object, "created")}, "View created")))))))) : null,
      h("p", {className: "permission-analysis__muted ua360__note"},
        "Owned and created are different: a user can own records someone else created, and the reverse.")),
      records ? h(Section, {title: `${records.relation === "owned" ? "Owned" : "Created"} ${records.object} records`},
        h(ErrorNote, {error: records.error}),
        records.rows?.length ? h("div", {className: "permission-analysis__table-wrap"}, h("table", {className: "permission-analysis__table"},
          h("thead", null, h("tr", null, ["Record", "Id", "Created", "Last modified", "Owner"].map(label => h("th", {key: label}, label)))),
          h("tbody", null, records.rows.map(row => h("tr", {key: row.id},
            h("td", null, link(setupLink(sfHost, "record", row.id), row.name || row.id)), h("td", null, h("code", null, row.id)),
            h("td", null, dateTime(row.createdDate)), h("td", null, dateTime(row.lastModifiedDate)),
            h("td", null, row.ownerId ? h("code", null, row.ownerId) : "—")))))) : (recordsLoading ? h(Loading, null) : null),
        records.hasMore ? h("button", {type: "button",
          className: "slds-button slds-button_neutral permission-analysis__more",
          disabled: recordsLoading,
          onClick: () => this.loadRecords(records.object, records.relation, records.offset + records.limit)},
        "Load 25 more") : null) : null);
  }

  renderRecordAccess() {
    const {recordId, recordAccess, recordLoading, recordError} = this.state;
    const {sfHost} = this.props;
    return h(Section, {title: "Why can this user see this record?", evidence: recordAccess?.evidence},
      h("div", {className: "ua360__toolbar"},
        h("input", {className: "ua360__filter-input",
          placeholder: "Paste a record Id (15 or 18 characters)",
          value: recordId,
          onChange: event => this.set({recordId: event.target.value}),
          onKeyDown: event => event.key === "Enter" && this.checkRecord()}),
        h("button", {type: "button",
          className: "slds-button slds-button_brand",
          disabled: recordLoading || !SALESFORCE_ID.test(recordId.trim()),
          onClick: this.checkRecord},
        recordLoading ? "Checking..." : "Check access")),
      h("p", {className: "permission-analysis__muted ua360__note"},
        "Object permissions say what the user may do with a kind of record; record access says which records. Salesforce decides record access; this shows its verdict and the mechanisms that can be observed."),
      h(ErrorNote, {error: recordError}),
      recordAccess ? h("div", {className: "ua360__record"},
        h("div", {className: "ua360__record-verdict"},
          h("strong", null, recordAccess.object || "Unknown object"), " ",
          link(setupLink(sfHost, "record", recordAccess.recordId), recordAccess.recordId),
          recordAccess.verdict ? h("div", {className: "ua360__chips"},
            [["Read", "read"], ["Edit", "edit"], ["Delete", "delete"], ["Transfer", "transfer"]].map(([label, key]) => h("span", {key,
              className: `ua360__verdict ua360__verdict--${recordAccess.verdict[key] == null ? "unknown" : String(recordAccess.verdict[key])}`},
            `${label}: ${recordAccess.verdict[key] == null ? "Unknown" : (recordAccess.verdict[key] ? "Yes" : "No")}`)),
            h("span", {className: "ua360__chip"}, `Max access: ${recordAccess.verdict.maxAccessLevel || "Unknown"}`))
          : h("p", null, "Salesforce did not return a verdict for this record.")),
        h("h3", null, `Why: ${recordAccess.explanation}`),
        recordAccess.mechanisms.length ? h("ul", {className: "ua360__list"}, recordAccess.mechanisms.map((item, index) =>
          h("li", {key: index}, h("strong", null, item.mechanism), ` — ${item.detail}`)))
        : h("p", {className: "ua360__empty"}, "No observable mechanism explains it."),
        recordAccess.unobserved.length ? h("ul", {className: "ua360__list ua360__list--muted"}, recordAccess.unobserved
          .map((item, index) => h("li", {key: index}, item))) : null,
        h("p", {className: "permission-analysis__muted ua360__note"}, recordAccess.caveat)) : null);
  }

  renderSources() {
    const {core} = this.state;
    const {sfHost} = this.props;
    return h("div", null,
      h(Section, {title: `Permission sources (${core.sources.length})`, evidence: core.evidence},
        h("div", {className: "ua360__source-grid"}, core.sources.map(source => h("div", {key: source.id,
          className: `ua360__source ua360__source--${source.kind.replaceAll(" ", "-").toLowerCase()}`},
        h("span", {className: "ua360__source-kind"}, `SOURCE: ${source.kind.toUpperCase()}`),
        h("strong", null, source.label),
        source.apiName ? h("small", {className: "ua360__api"}, source.apiName) : null,
        source.description ? h("p", null, source.description) : null,
        source.license ? h("small", null, `License: ${source.license}`) : null,
        source.detailsMissing ? h("small", {className: "ua360__warning"}, "Details could not be read; its grants are Unknown.") : null,
        source.components?.length ? h("div", null, h("small", null, "Contains:"), h("ul", null, source.components.map(component =>
          h("li", {key: component.id}, `${component.kind}: ${component.label}`)))) : null,
        h("div", {className: "permission-analysis__actions"},
          h("button", {type: "button", className: "slds-button slds-button_neutral", onClick: () => this.openSource(source)},
            "What it grants · Who has it"),
          link(setupLink(sfHost, source.kind, source.kind === SOURCE_KINDS.PROFILE ? source.profileId
          : (source.kind === SOURCE_KINDS.PERMISSION_SET_GROUP ? source.groupId : source.id)), "Open in Salesforce")))))),
      h(Section, {title: "Licenses, groups and queues"},
        h("div", {className: "ua360__two-col"},
          h("div", null, h("h3", null, `Permission set licenses (${core.licenses.length})`),
            core.licenses.length ? h("ul", {className: "ua360__list"}, core.licenses.map(item => h("li", {key: item.id}, item.label)))
            : h("p", {className: "ua360__empty"}, core.sourceStates.permissionSetLicenses?.state === "unavailable"
              ? "Not visible to the running user." : "None assigned.")),
          h("div", null, h("h3", null, `Public groups and queues (${core.groups.length})`),
            core.groups.length ? h("ul", {className: "ua360__list"}, core.groups.map(item => h("li", {key: item.id},
              `${item.name}${item.type ? ` (${item.type})` : ""}`)))
            : h("p", {className: "ua360__empty"}, core.sourceStates.groupMemberships?.state === "unavailable"
              ? "Not visible to the running user." : "No direct memberships.")))));
  }

  renderRisk() {
    const {core} = this.state;
    return h("div", null,
      h(Section, {title: "Access profile", evidence: core.evidence},
        h("div", {className: "ua360__areas"}, core.risk.areas.map(area => h(AreaCard, {key: area.area, area}))),
        h("ul", {className: "ua360__list ua360__area-reasons"}, core.risk.areas.map(area => h("li", {key: area.area},
          h("strong", null, `${area.area}: `), areaExplanation(area),
          area.sources?.length ? ` Granted by ${area.sources.map(source => `${source.kind}: ${source.label}`).join("; ")}.` : "")))),
      h(Section, {title: `High-impact permissions (${core.risk.items.length})`},
        core.risk.items.length ? h("div", {className: "permission-analysis__table-wrap"}, h("table", {className: "permission-analysis__table"},
          h("thead", null, h("tr", null, ["Permission", "Category", "Why it matters", "Source(s)"].map(label => h("th", {key: label}, label)))),
          h("tbody", null, core.risk.items.map(item => h("tr", {key: item.key},
            h("td", null, h("button", {type: "button",
              className: "ua360__link-button",
              onClick: () => this.explain({kind: "system", target: item.key})}, item.label)),
            h("td", null, item.category), h("td", null, item.why), h("td", null, item.sources.join("; ")))))))
        : h("p", {className: "ua360__empty"}, "No high-impact permission is granted in the evidence retrieved.")),
      h(Section, {title: "Access review"},
        core.risk.review.length ? h("ul", {className: "ua360__list"}, core.risk.review.map(item => h("li", {key: item.label},
          h("strong", null, `${item.finding}: `), `${item.label} — ${item.detail}`)))
        : h("p", {className: "ua360__empty"}, "Nothing to review in the evidence retrieved."),
        h("p", {className: "permission-analysis__muted ua360__note"},
          "Review items are prompts for an administrator, not conclusions: this analysis does not see how permissions are used.")));
  }

  renderActivity() {
    const {logins, loginsLoading, loginsError} = this.state;
    return h(Section, {title: "Recent logins", evidence: logins?.evidence},
      loginsLoading ? h(Loading, null) : null,
      h(ErrorNote, {error: loginsError, retry: () => this.loadLogins()}),
      loginsError ? h("p", {className: "permission-analysis__muted"}, "Login history needs the Manage Users permission.") : null,
      logins ? (logins.rows.length ? h("div", {className: "permission-analysis__table-wrap"}, h("table", {className: "permission-analysis__table"},
        h("thead", null, h("tr", null, ["Time", "Status", "Login type", "Application", "Browser", "Platform", "Source IP"]
          .map(label => h("th", {key: label}, label)))),
        h("tbody", null, logins.rows.map((row, index) => h("tr", {key: index}, h("td", null, dateTime(row.time)), h("td", null, row.status),
          h("td", null, row.type), h("td", null, row.application), h("td", null, row.browser), h("td", null, row.platform),
          h("td", null, row.sourceIp)))))) : h("p", {className: "ua360__empty"}, "No logins recorded.")) : null);
  }

  renderCompare() {
    const {compareTerm, compareResults, compareSearching, compareUser, compareDiff, compareLoading, compareError, core} = this.state;
    return h(Section, {title: "Compare users"},
      h("div", {className: "ua360__toolbar"},
        h("input", {className: "ua360__filter-input",
          placeholder: "Type a name to compare with another user",
          "aria-label": "Find another user to compare with",
          value: compareTerm,
          onChange: this.typeCompare,
          onKeyDown: event => event.key === "Enter" && this.searchCompare()}),
        h("button", {type: "button", className: "slds-button slds-button_neutral", disabled: compareSearching, onClick: this.searchCompare},
          compareSearching ? "Searching..." : "Find")),
      compareResults.length ? h("div", {className: "ua360__chips"}, compareResults.map(user => h("button", {type: "button",
        key: user.id,
        className: `ua360__chip ua360__chip--button${compareUser?.id === user.id ? " is-active" : ""}`,
        onClick: () => this.compareWith(user)},
      `${user.name} · ${user.profileName || "Profile unavailable"}`))) : null,
      compareLoading ? h(Loading, {label: `Loading ${compareUser?.name}'s access...`}) : null,
      h(ErrorNote, {error: compareError}),
      compareDiff ? this.renderComparison(compareDiff, core) : null);
  }

  /** The comparison as tables: both users at a glance, then each difference with a mark per user. */
  renderComparison(diff, core) {
    const yes = label => h("span", {className: "ua360__mark ua360__mark--yes", role: "img", "aria-label": `${label}: has it`}, "✓");
    const no = label => h("span", {className: "ua360__mark ua360__mark--no", role: "img", "aria-label": `${label}: does not have it`}, "—");
    const mark = (state, label) => {
      const outcome = accessOutcome(state);
      if (outcome === "unknown") return h("span", {className: "ua360__mark ua360__mark--unknown", role: "img", "aria-label": `${label}: ${state}`, title: state}, "?");
      return outcome === "yes" ? yes(label) : no(label);
    };
    const table = (title, columns, rows, empty) => h("div", {className: "ua360__compare-block"},
      // A difference table counts its rows; the summary table does not.
      h("h3", null, empty ? `${title} (${rows.length})` : title),
      rows.length ? h("div", {className: "permission-analysis__table-wrap"}, h("table", {className: "permission-analysis__table ua360__compare-table"},
        h("thead", null, h("tr", null, columns.map(column => h("th", {key: column}, column)))),
        h("tbody", null, rows))) : h("p", {className: "ua360__empty"}, empty));
    const {left, right} = diff.summary;
    const glance = [["Profile", "profile"], ["Role", "role"], ["License", "license"], ["Permission sets", "permissionSets"],
      ["Permission set groups", "permissionSetGroups"], ["System permissions granted", "systemPermissions"], ["High-impact permissions", "highImpact"],
      ["Objects they can read", "objectsRead"], ["Objects they can edit", "objectsEdit"], ["Objects they can delete", "objectsDelete"]];
    const show = value => (value == null ? "—" : (typeof value === "number" ? num(value) : value));
    const differs = list => [...list.onlyLeft.map(name => [name, true, false]), ...list.onlyRight.map(name => [name, false, true])]
      .sort((a, b) => a[0].localeCompare(b[0]));
    return h("div", null,
      h("p", {className: "permission-analysis__notice"}, h("strong", null, `${core.identity.name} vs ${diff.right}. `),
        diff.profiles.same ? "Same profile." : `Profiles differ: ${diff.profiles.left || "?"} vs ${diff.profiles.right || "?"}.`,
        diff.coverage === COVERAGE.COMPLETE ? "" : " Partial evidence for at least one user: what could not be read shows as ?."),
      table("At a glance", ["", diff.left, diff.right], glance.map(([label, key]) => h("tr", {key, className: show(left[key]) !== show(right[key]) ? "is-different" : ""},
        h("th", {scope: "row"}, label), h("td", null, show(left[key])), h("td", null, show(right[key])))), ""),
      table("System permissions that differ", ["Permission", diff.left, diff.right], differs(diff.systemPermissions).map(([name, inLeft, inRight]) => h("tr", {key: name},
        h("th", {scope: "row"}, name), h("td", null, inLeft ? yes(diff.left) : no(diff.left)), h("td", null, inRight ? yes(diff.right) : no(diff.right)))),
      "They have the same system permissions."),
      table("Permission sources that differ", ["Profile or permission set", diff.left, diff.right], differs(diff.sources).map(([name, inLeft, inRight]) => h("tr", {key: name},
        h("th", {scope: "row"}, name), h("td", null, inLeft ? yes(diff.left) : no(diff.left)), h("td", null, inRight ? yes(diff.right) : no(diff.right)))),
      "They get access from the same profile and permission sets."),
      table("Object access that differs", ["Object", "Permission", diff.left, diff.right],
        diff.objects.flatMap(item => item.differences.map(change => h("tr", {key: `${item.object}:${change.permission}`},
          h("th", {scope: "row"}, item.object), h("td", null, change.permission), h("td", null, mark(change.left, diff.left)), h("td", null, mark(change.right, diff.right))))),
        "Their object access is the same."));
  }

  renderEvidence() {
    const {core, objects, fields, setup, flows, ownership, recordAccess, logins} = this.state;
    const rows = [["User & permission sources", core.evidence], ["Object access", objects?.evidence], ["Field access", fields?.evidence],
      ["Apex, pages, apps", setup?.evidence], ["Flows", flows?.evidence], ["Ownership", ownership?.evidence],
      ["Record access", recordAccess?.evidence], ["Logins", logins?.evidence]].filter(([, evidence]) => evidence);
    return h(Section, {title: "Evidence"},
      h("div", {className: "permission-analysis__table-wrap"}, h("table", {className: "permission-analysis__table"},
        h("thead", null, h("tr", null, ["Section", "Source", "Method", "Retrieved", "Coverage", "Confidence", "Reason"]
          .map(label => h("th", {key: label}, label)))),
        h("tbody", null, rows.map(([label, evidence]) => h("tr", {key: label}, h("td", null, label), h("td", null, evidence.source),
          h("td", null, evidence.method), h("td", null, dateTime(evidence.retrievedAt)), h("td", null, evidence.coverage),
          h("td", null, evidence.confidence), h("td", null, evidence.reason || "—")))))),
      h("h3", null, "Source states"),
      h("ul", {className: "ua360__list"}, Object.entries(core.sourceStates).map(([key, value]) => h("li", {key},
        h("strong", null, `${key}: `), value.state, value.error ? ` — ${value.error.message}` : ""))),
      h("h3", null, "Limitations"),
      h("ul", {className: "ua360__list"}, core.limitations.map((item, index) => h("li", {key: index}, item))));
  }

  // --- drawer -----------------------------------------------------------------------------

  renderDrawer() {
    const {drawer} = this.state;
    if (!drawer) return null;
    const close = h("button", {type: "button", className: "slds-button slds-button_neutral", onClick: () => this.set({drawer: null})}, "Close");
    let body = null;
    let title = "";
    if (drawer.kind === "explain") ({title, body} = this.explainBody(drawer.answer));
    if (drawer.kind === "object") ({title, body} = this.objectBody(drawer));
    if (drawer.kind === "flow") ({title, body} = this.flowBody(drawer));
    if (drawer.kind === "source") ({title, body} = this.sourceBody(drawer));
    return h("aside", {className: "ua360__drawer", role: "dialog", "aria-label": title},
      h("div", {className: "ua360__drawer-head"}, h("h2", null, title), close),
      h("div", {className: "ua360__drawer-body"}, body));
  }

  explainBody(answer) {
    return {title: answer.granted ? `Why ${answer.user} has ${answer.permission}` : `Why ${answer.user} doesn't have ${answer.permission}`,
      body: h("div", null,
        h("p", {className: `ua360__answer ua360__answer--${stateClass(answer.state)}`}, h("strong", null, answer.state), ` — ${answer.summary}`),
        answer.contributors.length ? h("div", null, h("h3", null, "Contributors"), h("ul", {className: "ua360__list"},
          answer.contributors.map((item, index) => h("li", {key: index}, `${item.kind}: ${item.label}${item.via ? ` (via ${item.via})` : ""}`))))
        : null,
        !answer.granted ? h("div", null, h("h3", null, "Sources checked"), h("ul", {className: "ua360__list"},
          answer.checked.map(item => h("li", {key: item}, item)))) : null,
        answer.others?.length ? h("div", null, h("h3", null, "Other permissions on this object"), h("ul", {className: "ua360__list"},
          answer.others.map(item => h("li", {key: item.permission}, `${item.permission}: ${item.state}`)))) : null,
        answer.caveats.length ? h("div", null, h("h3", null, "Caveats"), h("ul", {className: "ua360__list ua360__list--muted"},
          answer.caveats.map((item, index) => h("li", {key: index}, item)))) : null,
        h("p", {className: "permission-analysis__muted ua360__note"}, `Evidence retrieved ${dateTime(answer.retrievedAt)}. `
          + "Computed from Salesforce permission records, not by AI."))};
  }

  objectBody(drawer) {
    const {objects, fields, fieldsLoading, fieldsError, fieldsObject} = this.state;
    const {sfHost} = this.props;
    const row = objects?.rows.find(item => item.apiName === drawer.apiName);
    const keys = Object.entries(OBJECT_PERMISSION_FIELDS);
    return {title: drawer.apiName,
      body: h("div", null,
        h("div", {className: "permission-analysis__actions"}, link(setupLink(sfHost, "object", drawer.apiName), "Open object in Salesforce")),
        h("h3", null, "Object access"),
        h("table", {className: "permission-analysis__table"}, h("tbody", null, keys.map(([key, item]) => h("tr", {key},
          h("td", null, item.label),
          h("td", null, h(StateBadge, {permission: row?.permissions[key],
            onClick: () => this.explain({kind: "object",
              target: drawer.apiName,
              permission: key})})),
          h("td", null, row?.permissions[key]?.granted ? sourceText(row.permissions[key].sources) : ""))))),
        h("div", {className: "permission-analysis__actions ua360__who"}, h("span", null, "Who else can:"),
          ["read", "edit", "delete"].map(permission => h("button", {type: "button",
            key: permission,
            className: "slds-button slds-button_neutral",
            onClick: () => this.objectUsers(drawer.apiName, permission)}, OBJECT_PERMISSION_FIELDS[permission].label))),
        drawer.whoLoading ? h(Loading, {label: "Finding users..."}) : null,
        h(ErrorNote, {error: drawer.whoError}),
        drawer.who ? h("div", null, h("h3", null, `Users with ${OBJECT_PERMISSION_FIELDS[drawer.whoPermission].label} on ${drawer.apiName} (${drawer.who.users.length})`),
          h("ul", {className: "ua360__list"}, drawer.who.users.slice(0, 50).map(item => h("li", {key: item.user.component.id},
            `${item.user.component.label} — ${item.sources.join(", ")}`))),
          drawer.who.unknown ? h("p", {className: "permission-analysis__muted"}, `${drawer.who.unknown} users could not be fully evaluated.`) : null) : null,
        h("h3", null, "Field access"),
        fieldsLoading && fieldsObject === drawer.apiName ? h(Loading, {label: "Loading field permissions..."}) : null,
        h(ErrorNote, {error: fieldsObject === drawer.apiName ? fieldsError : null}),
        fields && fields.object === drawer.apiName ? this.renderFieldTable(fields) : null)};
  }

  flowBody(drawer) {
    const {sfHost} = this.props;
    const row = drawer.row;
    const detail = drawer.detail;
    return {title: row.label || row.apiName,
      body: h("div", null,
        h("div", {className: "permission-analysis__actions"},
          link(setupLink(sfHost, "flow", row.id, row.activeVersionId || row.latestVersionId), "Open in Flow Builder")),
        h("dl", {className: "ua360__facts"}, [["API name", row.apiName], ["Type", row.type], ["Status", row.active == null ? null
        : (row.active ? "Active" : "Inactive")], ["Version", row.version], ["Runs", row.automatic ? "Automatically" : "When started by a user"],
        ["Restricts access", detail ? (detail.restricted == null ? "Not stated" : (detail.restricted ? "Yes — enabled profiles/permission sets only" : "No"))
        : "Checking..."], ["Run mode", detail?.runInMode]].map(([label, value]) => h("div", {key: label}, h("dt", null, label),
          h("dd", null, value == null ? "—" : String(value))))),
        drawer.loading ? h(Loading, {label: "Reading the flow's metadata..."}) : null,
        h(ErrorNote, {error: drawer.error}),
        h("h3", null, "Can this user run it?"),
        h("p", null, h(StateBadge, {permission: row.run}), " ", row.reason),
        row.run.granted ? h("p", null, `Access source: ${sourceText(row.run.sources)}`) : null,
        detail ? h("div", null,
          detail.description ? h("p", {className: "permission-analysis__muted"}, detail.description) : null,
          h("div", {className: "ua360__two-col"},
            h("div", null, h("h3", null, "Objects it works with"), detail.objects.length ? h("ul", {className: "ua360__list"},
              detail.objects.map(item => h("li", {key: item}, item))) : h("p", {className: "ua360__empty"}, "None detected")),
            h("div", null, h("h3", null, "Invocable Apex and subflows"), detail.apex.length || detail.subflows.length
              ? h("ul", {className: "ua360__list"}, [...detail.apex.map(item => `Apex: ${item}`), ...detail.subflows.map(item => `Subflow: ${item}`)]
                .map(item => h("li", {key: item}, item))) : h("p", {className: "ua360__empty"}, "None detected"))),
          detail.failureReasons.length ? h("div", {className: "permission-analysis__notice permission-analysis__notice--warning"},
            h("strong", null, "Potential reasons this could fail for the user: "), detail.failureReasons.join(" "))
          : null,
          detail.userContext ? h("p", {className: "permission-analysis__muted ua360__note"},
            "Runs in the user's context: the user's object and field access applies.")
          : h("p", {className: "permission-analysis__muted ua360__note"}, "Runs in system context: object and field access is not the limit."),
          h(EvidenceNote, {evidence: detail.evidence})) : null,
        h("div", {className: "permission-analysis__actions ua360__who"},
          h("button", {type: "button",
            className: "slds-button slds-button_neutral",
            disabled: drawer.usersLoading,
            onClick: () => this.flowUsers(row)}, "Who else can run this flow?")),
        drawer.usersLoading ? h(Loading, null) : null,
        h(ErrorNote, {error: drawer.usersError}),
        drawer.users ? h("div", null, h("h3", null, `Users with flow access (${drawer.users.users.length})`),
          h("ul", {className: "ua360__list"}, drawer.users.users.slice(0, 50).map(item => h("li", {key: item.user.component.id},
            `${item.user.component.label} — ${item.sources.join(", ")}`))),
          h("p", {className: "permission-analysis__muted"}, drawer.users.note)) : null)};
  }

  sourceBody(drawer) {
    const {sfHost} = this.props;
    const source = drawer.source;
    const impact = drawer.impact;
    return {title: `${source.kind}: ${source.label}`,
      body: h("div", null,
        h("div", {className: "permission-analysis__actions"}, link(setupLink(sfHost, source.kind, source.kind === SOURCE_KINDS.PROFILE
          ? source.profileId : (source.kind === SOURCE_KINDS.PERMISSION_SET_GROUP ? source.groupId : source.id)), "Open in Salesforce")),
        source.components?.length ? h("div", null, h("h3", null, "Included permission sets"), h("ul", {className: "ua360__list"},
          source.components.map(component => h("li", {key: component.id}, `${component.kind}: ${component.label}`))),
        h("p", {className: "permission-analysis__muted"}, "A Permission Set Group's effective permissions already exclude what its muting permission set removes."))
        : null,
        drawer.loading ? h(Loading, null) : null,
        h(ErrorNote, {error: drawer.error}),
        impact ? h("div", null,
          h("h3", null, `System permissions it grants (${impact.systemPermissions.length})`),
          impact.systemPermissions.length ? h("ul", {className: "ua360__list"}, impact.systemPermissions.map(item => h("li", {key: item.key},
            item.label, item.highImpact ? h("span", {className: "ua360__impact"}, " High impact") : null)))
          : h("p", {className: "ua360__empty"}, "None"),
          h("h3", null, `Object permissions (${impact.objects.length})`),
          impact.objects.length ? h("div", {className: "permission-analysis__table-wrap"}, h("table", {className: "permission-analysis__table"},
            h("thead", null, h("tr", null, h("th", null, "Object"), Object.values(OBJECT_PERMISSION_FIELDS).map(item => h("th", {key: item.label}, item.label)))),
            h("tbody", null, impact.objects.map(row => h("tr", {key: row.object}, h("td", null, row.object),
              Object.keys(OBJECT_PERMISSION_FIELDS).map(key => h("td", {key}, row[key] ? "✓" : "—")))))))
          : h("p", {className: "ua360__empty"}, "None"),
          h("h3", null, `Assigned users (${impact.users.length})`),
          impact.isProfile ? h("p", {className: "permission-analysis__muted"}, "Every user with this profile receives it.") : null,
          h("ul", {className: "ua360__list"}, impact.users.slice(0, 100).map(user => h("li", {key: `${user.id}:${user.viaGroup || ""}`},
            `${user.name}${user.username ? ` (${user.username})` : ""}${user.viaGroup ? " — via a Permission Set Group" : ""}`))),
          h("p", {className: "permission-analysis__muted ua360__note"}, `Changing this ${source.kind.toLowerCase()} would affect these users. ${impact.note}`))
        : null)};
  }

  renderWorkspace() {
    const {tab} = this.state;
    const views = {overview: () => this.renderOverview(),
      identity: () => this.renderIdentity(),
      permissions: () => this.renderPermissions(),
      objects: () => this.renderObjects(),
      fields: () => this.renderFields(),
      flows: () => this.renderFlows(),
      apex: () => this.renderApex(),
      apps: () => this.renderApps(),
      ownership: () => this.renderOwnership(),
      records: () => this.renderRecordAccess(),
      sources: () => this.renderSources(),
      risk: () => this.renderRisk(),
      activity: () => this.renderActivity(),
      compare: () => this.renderCompare(),
      evidence: () => this.renderEvidence()};
    return h("div", {className: "ua360__workspace"}, this.renderHeader(), this.renderTabs(),
      h("div", {className: "ua360__panel", role: "tabpanel"}, views[tab]()), this.renderDrawer());
  }

  render() {
    const {core, coreLoading, coreError, progress, userId} = this.state;
    return h("div", {className: "ua360"},
      this.renderSearch(),
      coreLoading && !core ? h("section", {className: "permission-analysis__card permission-analysis__progress", role: "status"},
        `Loading user access${progress ? `: ${progress.stage} (${progress.completed}/${progress.total})` : "..."}`,
        h("div", {className: "permission-analysis__progress-track"}, h("div", {className: "permission-analysis__progress-bar",
          style: {width: `${progress ? Math.round(progress.completed / progress.total * 100) : 5}%`}})),
        h("button", {type: "button",
          className: "slds-button slds-button_neutral ua360__retry",
          onClick: () => this.userController?.abort() || this.set({coreLoading: false})}, "Cancel")) : null,
      coreError ? h("section", {className: "permission-analysis__card"}, h(ErrorNote, {error: coreError, retry: () => this.openUser(userId)}))
      : null,
      core ? this.renderWorkspace() : null);
  }
}
