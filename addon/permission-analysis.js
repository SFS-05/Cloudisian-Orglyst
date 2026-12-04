/* global React ReactDOM initButton */
import {sfConn, apiVersion} from "./inspector.js";
import {
  SalesforceCapabilityLayer, PermissionAnalysisService, UserAccessService, PERMISSION_MODES,
  PERMISSION_STATES, CacheStore, MemoryStorage,
  buildPermissionExplainContext, buildPermissionAIContext, buildAIRequestEnvelope, toDebugString,
  AccessPathService, ACCESS_KINDS, SETUP_ENTITY_KINDS, PATH_KINDS, accessPaths, accessPathsCsv, accessNotes, defaultLevel,
  PermissionBrowseService, BROWSE_TITLES, filterItems
} from "./shared/index.js";
import {PageHeader} from "./components/PageHeader.js";
import {RecommendList, RECOMMEND_LIMIT} from "./components/RecommendList.js";
import {copyToClipboard, UserInfoModel, downloadCsvFile} from "./utils.js";
import ContextualAiPanel from "./components/ContextualAiPanel.js";
import {UserAccess360} from "./user-access-360.js";
import {createContextualAIProvider, contextualAIOptionsUrl} from "./contextual-ai.js";

const h = React.createElement;
const params = new URLSearchParams(location.search);
const sfHost = params.get("host");
const orgName = sfHost?.split(".")[0]?.toUpperCase() || "";
const modes = [PERMISSION_MODES.USER, PERMISSION_MODES.OBJECT, PERMISSION_MODES.FIELD, PERMISSION_MODES.PERMISSION,
  ACCESS_KINDS.APEX_CLASS, ACCESS_KINDS.VISUALFORCE, ACCESS_KINDS.CUSTOM_PERMISSION, ACCESS_KINDS.FLOW];
/** Modes answered only by "Who has access" (they have no per-user matrix). */
const PATH_ONLY = new Set(SETUP_ENTITY_KINDS);
/** Modes that need a typed name before searching. */
const NEEDS_TERM = new Set([PERMISSION_MODES.OBJECT, PERMISSION_MODES.FIELD, ACCESS_KINDS.APEX_CLASS, ACCESS_KINDS.VISUALFORCE, ACCESS_KINDS.FLOW]);
const PATH_KIND_LABELS = Object.freeze({profile: "Profile", permissionSet: "Permission set", group: "Permission set group", notPassed: "Not passed on"});
const PATH_USERS_SHOWN = 200;
const SUGGEST_DELAY_MS = 350;
// Deep links (e.g. from the popup's This Page): ?mode=object|field|permission|apexClass|visualforce|customPermission|flow&subject=<API name or Id>,
// or ?user=<User Id>&tab=<User Access 360 tab>&record=<record Id>.
const linkedMode = modes.includes(params.get("mode")) ? params.get("mode") : PERMISSION_MODES.USER;
const linkedSubject = /^[A-Za-z0-9_.]{1,255}$/.test(params.get("subject") || "") ? params.get("subject") : null;
const linkedUser = {initialUserId: params.get("user"),
  initialTab: params.get("tab"),
  initialRecordId: params.get("record"),
  initialSearch: params.get("find")};
const MODE_CONFIG = Object.freeze({
  [PERMISSION_MODES.USER]: Object.freeze({label: "User",
    question: "What can this user access?",
    inputLabel: "Find a Salesforce user",
    placeholder: "Name, username, email, User ID, or type 'users'",
    hint: "Search one person, or leave blank/type users to browse every visible user.",
    action: "Show users"}),
  [PERMISSION_MODES.OBJECT]: Object.freeze({label: "Object",
    question: "Who can access this object?",
    inputLabel: "Find a Salesforce object",
    placeholder: "Object label or API name",
    hint: "Example: Account",
    action: "Find object"}),
  [PERMISSION_MODES.FIELD]: Object.freeze({label: "Field",
    question: "Who can read or edit this field?",
    inputLabel: "Find a Salesforce field",
    placeholder: "Field label, API name, or Object.Field",
    hint: "Examples: Account Number, AccountNumber, or Account.AccountNumber",
    action: "Find field"}),
  [PERMISSION_MODES.PERMISSION]: Object.freeze({label: "System permission",
    question: "Who has a sensitive system permission?",
    inputLabel: "Find a supported system permission",
    placeholder: "Permission name (optional)",
    hint: "Leave blank to list all supported permissions, such as Modify All Data.",
    action: "Show permissions"}),
  [ACCESS_KINDS.APEX_CLASS]: Object.freeze({label: "Apex class",
    question: "Who can run this Apex class?",
    inputLabel: "Find an Apex class",
    placeholder: "Class name or Id",
    hint: "Example: AccountService",
    action: "Find class"}),
  [ACCESS_KINDS.VISUALFORCE]: Object.freeze({label: "Visualforce page",
    question: "Who can open this Visualforce page?",
    inputLabel: "Find a Visualforce page",
    placeholder: "Page name or Id",
    hint: "Example: InvoicePage",
    action: "Find page"}),
  [ACCESS_KINDS.CUSTOM_PERMISSION]: Object.freeze({label: "Custom permission",
    question: "Who has this custom permission?",
    inputLabel: "Find a custom permission",
    placeholder: "Label or API name (optional)",
    hint: "Leave blank to list custom permissions.",
    action: "Show custom permissions"}),
  [ACCESS_KINDS.FLOW]: Object.freeze({label: "Flow",
    question: "Who can run this flow?",
    inputLabel: "Find a flow",
    placeholder: "Flow label or API name",
    hint: "Example: Account_Before_Save",
    action: "Find flow"})
});

function title(value) {
  return String(value || "").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, character => character.toUpperCase());
}

function stateClass(state) {
  return String(state || "Unknown").replaceAll(" ", "-");
}

function dateTime(value) {
  return value ? new Date(value).toLocaleString() : "Unavailable";
}

function subjectComponent(subject) {
  return subject?.component || subject || null;
}

function salesforceLink(component) {
  if (!sfHost || !component) return null;
  const base = `https://${sfHost}`;
  const id = component.id;
  if (component.type === "User" && id) return `${base}/lightning/setup/ManageUsers/page?address=%2F${id}`;
  if (component.type === "PermissionSet" && id) return `${base}/lightning/setup/PermSets/${id}/summary`;
  if (component.type === "Profile" && id) return `${base}/lightning/setup/EnhancedProfiles/page?address=%2F${id}`;
  if (component.type === "CustomObject") return `${base}/lightning/setup/ObjectManager/${encodeURIComponent(component.apiName)}/Details/view`;
  if (component.type === "PermissionSetGroup" && id) return `${base}/lightning/setup/PermSetGroups/page?address=%2F${id}`;
  if (component.type === "CustomField") {
    const [objectName] = component.apiName.split(".");
    return `${base}/lightning/setup/ObjectManager/${encodeURIComponent(objectName)}/FieldsAndRelationships/view`;
  }
  return null;
}

class App extends React.Component {
  constructor(props) {
    super(props);
    this.state = {
      service: null,
      userAccess: null,
      mode: linkedMode,
      query: linkedMode !== PERMISSION_MODES.USER && linkedSubject ? linkedSubject : "",
      suggestions: [],
      // The query Salesforce's suggestions answer (typing may have moved on).
      suggestionsFor: "",
      // The list the search box opens: the question's real subjects (browse), an object's fields ("Account.").
      browseService: null,
      browse: null,
      fieldBrowse: null,
      pickerOpen: false,
      active: -1,
      userDirectory: [],
      userStatusFilter: "all",
      userDirectoryLimit: 100,
      selected: null,
      report: null,
      trace: null,
      searching: false,
      loading: false,
      error: null,
      refreshError: null,
      progress: null,
      userInfoLoading: false,
      copyState: "",
      visibleRowLimit: 200,
      searchComplete: false,
      // Who has access: every assignment path, for the chosen permission level.
      paths: null,
      level: defaultLevel(linkedMode),
      activeOnly: true,
      pathFilter: "",
      openPaths: {},
      aiOpen: false,
      aiContext: null,
      aiQuestion: "",
      aiResponse: null,
      aiError: null,
      aiGenerating: false
    };
    this.controller = null;
    this.pathController = null;
    this.browseController = null;
    this.fieldController = null;
    this.searchRow = null;
    this.suggestTimer = null;
    this.userInfoModel = null;
    this.aiProvider = null;
    this.aiController = null;
    this.mounted = false;
  }

  componentDidMount() {
    this.mounted = true;
    this.initialize();
  }

  componentWillUnmount() {
    this.mounted = false;
    clearTimeout(this.suggestTimer);
    this.controller?.abort();
    this.pathController?.abort();
    this.browseController?.abort();
    this.fieldController?.abort();
    this.aiController?.abort();
  }

  trackUserInfo = promise => {
    if (this.mounted) this.setState({userInfoLoading: true});
    Promise.resolve(promise).catch(() => null).then(() => this.mounted && this.setState({userInfoLoading: false}));
  };

  userProps() {
    if (!this.userInfoModel) return {userInitials: "", userFullName: "", userName: ""};
    const props = this.userInfoModel.getProps();
    return props.userError ? {...props,
      userFullName: "",
      userName: "",
      userError: "User information unavailable",
      userErrorDescription: ""} : props;
  }

  async initialize() {
    try {
      const cacheStore = new CacheStore({backend: new MemoryStorage()});
      const capabilities = new SalesforceCapabilityLayer({sfConn, apiVersion, cacheStore});
      await capabilities.getSession(sfHost);
      if (!this.mounted) return;
      this.userInfoModel = new UserInfoModel(this.trackUserInfo);
      this.aiProvider = createContextualAIProvider(sfHost);
      // One capability layer and cache for both: the classic modes and User Access 360.
      const service = new PermissionAnalysisService({capabilities, orgId: sfHost, cacheStore});
      this.setState({service,
        userAccess: new UserAccessService({capabilities, orgId: sfHost, cacheStore}),
        pathService: new AccessPathService({capabilities, permissionAnalysis: service}),
        browseService: new PermissionBrowseService({capabilities, permissionAnalysis: service})});
      if (linkedMode !== PERMISSION_MODES.USER && linkedSubject) await this.openLinkedSubject();
      // Read the question's list now, so it is there the moment the search box is clicked.
      else this.loadBrowse(linkedMode);
    } catch (error) {
      if (this.mounted) this.setState({error});
    }
  }

  /** Opens a deep-linked subject when the search returns exactly that API name. */
  async openLinkedSubject() {
    const results = await this.search();
    const wanted = linkedSubject.toLocaleLowerCase();
    const match = (results || []).find(item => {
      const objectName = item.record?.EntityDefinition?.QualifiedApiName;
      const names = [item.apiName, item.id, objectName && item.record?.QualifiedApiName ? `${objectName}.${item.record.QualifiedApiName}` : null];
      return names.some(name => name?.toLocaleLowerCase() === wanted);
    });
    if (match && this.mounted) this.choose(match);
  }

  changeMode = mode => {
    this.controller?.abort();
    this.pathController?.abort();
    this.loadBrowse(mode);
    this.setState({mode,
      paths: null,
      level: defaultLevel(mode),
      pathFilter: "",
      openPaths: {},
      query: "",
      suggestions: [],
      suggestionsFor: "",
      pickerOpen: false,
      active: -1,
      userDirectory: [],
      userStatusFilter: "all",
      userDirectoryLimit: 100,
      selected: null,
      report: null,
      trace: null,
      error: null,
      refreshError: null,
      progress: null,
      visibleRowLimit: 200,
      searchComplete: false});
  };

  search = async () => {
    const {service, mode, query} = this.state;
    if (!service || (NEEDS_TERM.has(mode) && !query.trim())) return null;
    this.setState({searching: true,
      error: null,
      // A search (typed, or the button) shows its answer in the list under the box.
      pickerOpen: mode !== PERMISSION_MODES.USER,
      active: -1,
      userDirectory: mode === PERMISSION_MODES.USER ? [] : this.state.userDirectory,
      searchComplete: false});
    try {
      const results = PATH_ONLY.has(mode) ? await this.state.pathService.search(mode, query) : await service.search(mode, query);
      // Typing went on while Salesforce answered: this answer is for an older query.
      if (this.mounted && (this.state.query !== query || this.state.mode !== mode)) {
        this.setState({searching: false});
        return results;
      }
      if (this.mounted) {
        this.setState({
          suggestions: mode === PERMISSION_MODES.USER ? [] : results,
          suggestionsFor: query.trim(),
          userDirectory: mode === PERMISSION_MODES.USER ? results : [],
          userDirectoryLimit: 100,
          searching: false,
          searchComplete: true
        });
      }
      return results;
    } catch (error) {
      if (this.mounted) this.setState({searching: false, error});
      return null;
    }
  };

  choose = suggestion => {
    this.setState({selected: suggestion,
      query: suggestion.label || suggestion.apiName,
      suggestions: [],
      suggestionsFor: "",
      pickerOpen: false,
      active: -1,
      trace: null,
      visibleRowLimit: 200,
      searchComplete: this.state.mode === PERMISSION_MODES.USER},
    () => {
      if (!PATH_ONLY.has(this.state.mode)) this.analyze(false);
      if (this.state.mode !== PERMISSION_MODES.USER) this.loadPaths();
    });
  };

  /** Who has access: reads every path to the chosen subject once; the level and filters then need no request. */
  loadPaths = async () => {
    const {pathService: service, mode, selected} = this.state;
    if (!service || !selected || mode === PERMISSION_MODES.USER) return;
    this.pathController?.abort();
    this.pathController = new AbortController();
    const signal = this.pathController.signal;
    this.setState(state => ({paths: {loading: true, report: state.paths?.report || null, error: null}, openPaths: {}}));
    try {
      let subject = {id: selected.id, apiName: selected.apiName, label: selected.label};
      if (mode === PERMISSION_MODES.PERMISSION) {
        const definitions = await this.state.service.systemPermissionDefinitions({signal});
        subject = {apiName: selected.apiName, label: selected.label, field: definitions[selected.apiName]?.field};
      }
      const report = await service.analyze({kind: mode, subject, signal, onProgress: progress => this.mounted && PATH_ONLY.has(mode) && this.setState({progress})});
      if (this.mounted && !signal.aborted) this.setState({paths: {loading: false, report, error: null}, progress: PATH_ONLY.has(mode) ? null : this.state.progress});
    } catch (error) {
      if (this.mounted && !signal.aborted && error?.category !== "cancelled") {
        this.setState(state => ({paths: {loading: false, report: state.paths?.report || null, error}, progress: null}));
      }
    }
  };

  exportPaths = () => {
    const {paths, level, activeOnly} = this.state;
    if (!paths?.report) return;
    const name = String(paths.report.subject.apiName || paths.report.subject.label || "access").replace(/[^A-Za-z0-9_.-]+/g, "_");
    downloadCsvFile(accessPathsCsv(paths.report, level, {activeOnly}), `who-has-access_${name}_${level}.csv`);
  };

  togglePath = key => this.setState(state => ({openPaths: {...state.openPaths, [key]: !state.openPaths[key]}}));

  analyze = async (forceRefresh = false) => {
    const {service, mode, selected, report} = this.state;
    if (!service || !selected) return;
    this.controller?.abort();
    this.controller = new AbortController();
    this.setState({loading: true, error: report ? null : this.state.error, refreshError: null, progress: null});
    try {
      const next = await service.analyze({mode,
        subject: [PERMISSION_MODES.OBJECT, PERMISSION_MODES.FIELD].includes(mode) ? selected.apiName : (selected.id || selected.apiName),
        forceRefresh,
        signal: this.controller.signal,
        onProgress: progress => this.mounted && this.setState({progress})});
      if (this.mounted) {
        this.setState({report: next,
          loading: false,
          trace: null,
          error: null,
          refreshError: next.refreshError || null,
          progress: null});
      }
    } catch (error) {
      if (!this.mounted) return;
      if (error?.category === "cancelled") this.setState({loading: false, progress: null});
      else if (report) this.setState({loading: false, refreshError: error, progress: null});
      else this.setState({loading: false, error, progress: null});
    }
  };

  /** Suggestions while typing: the list filters at once; Salesforce is searched once the typing pauses (two letters or more). */
  onQueryChange = event => {
    const query = event.target.value;
    this.setState({query,
      pickerOpen: true,
      active: -1,
      userDirectory: this.state.mode === PERMISSION_MODES.USER ? [] : this.state.userDirectory,
      searchComplete: false});
    // "Account." on a field question lists every field of Account.
    const object = this.state.mode === PERMISSION_MODES.FIELD ? query.trim().match(/^([A-Za-z][A-Za-z0-9_]{0,79})\./)?.[1] : null;
    if (object) this.loadObjectFields(object);
    clearTimeout(this.suggestTimer);
    if (query.trim().length >= 2) this.suggestTimer = setTimeout(() => this.state.query === query && this.search(), SUGGEST_DELAY_MS);
    else this.setState({suggestions: [], suggestionsFor: ""});
  };

  /** The question's real subjects from the org, read once (the service keeps them five minutes). */
  loadBrowse = async (mode = this.state.mode, forceRefresh = false) => {
    const service = this.state.browseService;
    if (!service || mode === PERMISSION_MODES.USER) return;
    const current = this.state.browse;
    if (!forceRefresh && current?.mode === mode && (current.loading || current.data)) return;
    this.browseController?.abort();
    this.browseController = new AbortController();
    const signal = this.browseController.signal;
    this.setState({browse: {mode, loading: true, data: null, error: null}});
    try {
      const data = await service.browse(mode, {signal, forceRefresh});
      if (this.mounted && !signal.aborted) this.setState({browse: {mode, loading: false, data, error: null}});
    } catch (error) {
      if (this.mounted && !signal.aborted && error?.category !== "cancelled") this.setState({browse: {mode, loading: false, data: null, error}});
    }
  };

  loadObjectFields = async object => {
    const service = this.state.browseService;
    const current = this.state.fieldBrowse;
    if (!service || current?.object.toLowerCase() === object.toLowerCase()) return;
    this.fieldController?.abort();
    this.fieldController = new AbortController();
    const signal = this.fieldController.signal;
    this.setState({fieldBrowse: {object, loading: true, data: null, error: null}});
    try {
      const data = await service.objectFields(object, {signal});
      if (this.mounted && !signal.aborted) this.setState({fieldBrowse: {object, loading: false, data, error: null}});
    } catch (error) {
      if (this.mounted && !signal.aborted && error?.category !== "cancelled") this.setState({fieldBrowse: {object, loading: false, data: null, error}});
    }
  };

  openPicker = () => {
    if (this.state.mode === PERMISSION_MODES.USER) return;
    if (!this.state.pickerOpen) this.setState({pickerOpen: true, active: -1});
    this.loadBrowse();
  };

  /** The list stays open while focus moves inside the search row (a row, the scrollbar, the button). */
  onSearchBlur = event => {
    if (!this.searchRow?.contains(event.relatedTarget)) this.setState({pickerOpen: false, active: -1});
  };

  /**
   * What the list under the box shows: with nothing typed (or the chosen name still in the box), the
   * question's subjects from the org; while typing, the ones that match, then Salesforce's own
   * matches for the same words, each once.
   */
  pickerView() {
    const {mode, query, selected, browse, fieldBrowse, suggestions, suggestionsFor, searching} = this.state;
    const chosenName = selected ? (selected.label || selected.apiName) : null;
    const typed = query.trim() && query !== chosenName ? query.trim() : "";
    const qualified = mode === PERMISSION_MODES.FIELD ? typed.match(/^([A-Za-z][A-Za-z0-9_]{0,79})\.(.*)$/) : null;
    const objectList = qualified && fieldBrowse?.object.toLowerCase() === qualified[1].toLowerCase() ? fieldBrowse : null;
    const source = objectList || (browse?.mode === mode ? browse : null);
    const data = source?.data;
    const local = filterItems(data?.items || [], objectList ? qualified[2] : typed);
    const seen = new Set(local.map(entry => String(entry.apiName).toLowerCase()));
    const remote = typed && suggestionsFor === typed ? suggestions.filter(entry => !seen.has(String(entry.apiName).toLowerCase())).map(entry => ({...entry,
      key: `${entry.type}:${entry.id}`,
      sublabel: entry.apiName !== entry.label ? entry.apiName : null,
      badges: [],
      meta: [title(entry.type)],
      words: ""})) : [];
    const titles = BROWSE_TITLES[mode];
    return {title: objectList ? (data?.title || `Fields on ${qualified[1]}`) : (typed ? `Matches for “${typed}”` : (data?.title || titles.title)),
      order: objectList ? data?.order : (typed ? null : (data?.order || titles.order)),
      items: [...local, ...remote],
      loading: Boolean(source?.loading),
      error: source?.error || null,
      searching: Boolean(typed) && searching,
      notes: typed && !objectList ? [] : (data?.notes || []),
      hint: typed ? null : (data?.hint || titles.hint || null),
      empty: typed ? `Nothing matches “${typed}”. Try part of the name or the API name.` : "Salesforce returned nothing to list here."};
  }

  onSearchKey = event => {
    const step = event.key === "ArrowDown" ? 1 : (event.key === "ArrowUp" ? -1 : 0);
    if (step && this.state.mode !== PERMISSION_MODES.USER) {
      event.preventDefault();
      if (!this.state.pickerOpen) {
        this.openPicker();
        return;
      }
      const count = Math.min(this.pickerView().items.length, RECOMMEND_LIMIT);
      if (count) this.setState({active: (this.state.active + step + count) % count});
      return;
    }
    if (event.key === "Enter") {
      const chosen = this.state.pickerOpen && this.state.active >= 0 ? this.pickerView().items[this.state.active] : null;
      if (chosen) {
        event.preventDefault();
        this.choose(chosen);
        return;
      }
      clearTimeout(this.suggestTimer);
      this.search();
    }
    if (event.key === "Escape") {
      if (this.state.pickerOpen) {
        // A search box would also clear itself on Escape, and its input event would open the list again.
        event.preventDefault();
        this.setState({pickerOpen: false, active: -1});
        return;
      }
      this.setState({query: "",
        suggestions: [],
        userDirectory: [],
        selected: null,
        paths: null,
        report: null,
        trace: null,
        error: null,
        searchComplete: false});
    }
  };

  showTrace = (permission, subject, entry = null) => this.setState({trace: {permission, subject, entry}});

  copyEvidence = async () => {
    const {report, trace} = this.state;
    const context = buildPermissionExplainContext(report, trace?.entry);
    await copyToClipboard(JSON.stringify(context, null, 2));
    this.setState({copyState: "Copied"});
    setTimeout(() => this.mounted && this.setState({copyState: ""}), 1500);
  };

  openAI = () => {
    const {report, trace} = this.state;
    if (!report || !trace) return;
    const permissionContext = buildPermissionExplainContext(report, trace.entry);
    const evidenceIds = new Set(permissionContext.evidence.map(item => item.id));
    const relationships = (report.relationships || []).filter(item => evidenceIds.has(item.evidenceId));
    const aiContext = buildPermissionAIContext(permissionContext, {relationships,
      contextStatus: report.status});
    this.setState({aiOpen: true,
      aiContext,
      aiQuestion: "Why does this access have its current state, and which verified permission source explains it?",
      aiResponse: null,
      aiError: null});
  };

  closeAI = () => {
    if (!this.state.aiGenerating) this.setState({aiOpen: false});
  };

  cancelAI = () => this.aiController?.abort();

  explainAI = async () => {
    const {aiContext, aiQuestion, aiGenerating} = this.state;
    if (!this.aiProvider || !aiContext || !aiQuestion.trim() || aiGenerating) return;
    this.aiController?.abort();
    this.aiController = new AbortController();
    this.setState({aiGenerating: true, aiError: null});
    try {
      const envelope = buildAIRequestEnvelope(aiContext, aiQuestion);
      const aiResponse = await this.aiProvider.explain({context: aiContext,
        envelope,
        signal: this.aiController.signal});
      if (this.mounted) this.setState({aiResponse, aiGenerating: false, aiError: null});
    } catch (aiError) {
      if (this.mounted) this.setState({aiGenerating: false, aiError});
    }
  };

  renderProgress() {
    const progress = this.state.progress;
    if (!progress) return null;
    const percentage = progress.total ? Math.round(progress.completed / progress.total * 100) : 0;
    return h("div", {className: "permission-analysis__progress", role: "status", "aria-live": "polite"},
      `Loading permission data: ${progress.completed} / ${progress.total} · ${title(progress.stage)}`,
      h("div", {className: "permission-analysis__progress-track"},
        h("div", {className: "permission-analysis__progress-bar", style: {width: `${percentage}%`}})));
  }

  renderSearch() {
    const config = MODE_CONFIG[this.state.mode];
    return h("section", {className: "permission-analysis__card permission-analysis__hero"},
      h("div", {className: "permission-analysis__hero-heading"},
        h("div", null,
          h("h1", null, "Permission Analysis"),
          h("p", {className: "permission-analysis__muted"}, "Understand who has access to what — and why.")),
        h("details", {className: "permission-analysis__guide"},
          h("summary", null, "How to use"),
          h("ol", null,
            h("li", null, "Choose the question you want to answer."),
            h("li", null, "Search, then select a result from the suggestion list."),
            h("li", null, "Review effective access and its permission sources."),
            h("li", null, "Select a colored result to inspect the evidence path.")))),
      h("div", {className: "permission-analysis__step-label"}, "Step 1 · Choose a question"),
      h("div", {className: "permission-analysis__modes", role: "tablist", "aria-label": "Analysis mode"},
        modes.map(mode => h("button", {type: "button",
          role: "tab",
          "aria-selected": this.state.mode === mode,
          key: mode,
          className: this.state.mode === mode ? "is-active" : "",
          onClick: () => this.changeMode(mode)},
        h("strong", null, MODE_CONFIG[mode].label),
        h("span", null, MODE_CONFIG[mode].question)))),
      h("div", {className: "permission-analysis__mode-help"}, config.question),
      this.state.mode === PERMISSION_MODES.USER ? null
      : h("div", {className: "permission-analysis__step-label"}, "Step 2 · Search and select a result"),
      this.state.mode === PERMISSION_MODES.USER ? null : this.renderSearchControls(config));
  }

  renderSearchControls(config) {
    const {pickerOpen, active} = this.state;
    const view = pickerOpen ? this.pickerView() : null;
    return h("div", null,
      h("label", {className: "permission-analysis__input-label", htmlFor: "permission-search"}, config.inputLabel),
      h("div", {className: "permission-analysis__search-row", ref: element => { this.searchRow = element; }},
        h("div", {className: "permission-analysis__search"},
          h("input", {id: "permission-search",
            type: "search",
            value: this.state.query,
            placeholder: config.placeholder,
            autoComplete: "off",
            role: "combobox",
            "aria-label": "Permission analysis search",
            "aria-autocomplete": "list",
            "aria-expanded": pickerOpen ? "true" : "false",
            "aria-controls": "pa-recs",
            "aria-activedescendant": pickerOpen && active >= 0 ? `pa-recs-${active}` : undefined,
            onFocus: this.openPicker,
            onClick: this.openPicker,
            onBlur: this.onSearchBlur,
            onChange: this.onQueryChange,
            onKeyDown: this.onSearchKey}),
          view ? h(RecommendList, {...view, id: "pa-recs", active, onChoose: this.choose, onActive: index => this.setState({active: index})}) : null),
        h("button", {type: "button",
          className: "slds-button slds-button_brand",
          disabled: this.state.searching
            || (NEEDS_TERM.has(this.state.mode) && !this.state.query.trim()),
          onClick: this.search}, this.state.searching ? "Searching..." : config.action),
        this.state.loading ? h("button", {type: "button",
          className: "slds-button slds-button_neutral",
          onClick: () => this.controller?.abort()}, "Cancel") : null),
      h("p", {className: "permission-analysis__search-hint"}, config.hint,
        " Click the box for suggestions from your org, or type to search; select one to run the analysis."),
      this.state.selected ? h("div", {className: "permission-analysis__selection", role: "status"},
        h("span", null, this.state.mode === PERMISSION_MODES.USER ? "User access profile" : "Current selection"),
        h("strong", null, this.state.selected.label || this.state.selected.apiName),
        h("code", null, this.state.selected.apiName)) : null,
      this.renderProgress());
  }

  renderLegend() {
    return h("details", {className: "permission-analysis__card permission-analysis__legend"},
      h("summary", null, "How to read the results"),
      h("div", {className: "permission-analysis__legend-grid"},
        h("div", null, h("span", {className: "permission-analysis__legend-state is-granted"}, "Granted"),
          h("p", null, "At least one verified Profile or Permission Set grants it.")),
        h("div", null, h("span", {className: "permission-analysis__legend-state is-not-granted"}, "Not granted"),
          h("p", null, "Every returned source reports false. This is not a Salesforce denial rule.")),
        h("div", null, h("span", {className: "permission-analysis__legend-state is-not-detected"}, "Not detected"),
          h("p", null, "No grant row was found in the evidence retrieved.")),
        h("div", null, h("span", {className: "permission-analysis__legend-state is-unknown"}, "Unknown / unavailable"),
          h("p", null, "Salesforce did not expose enough evidence to make a conclusion."))));
  }

  renderState(permission, subject, entry = null) {
    return h("button", {type: "button",
      className: `permission-analysis__state permission-analysis__state--${stateClass(permission.state)}`,
      title: "View source evidence",
      onClick: () => this.showTrace(permission, subject, entry)},
    permission.state,
    h("small", null, permission.sources?.length ? `${permission.sources.length} source${permission.sources.length === 1 ? "" : "s"}` : "View evidence"));
  }

  renderSummary() {
    const report = this.state.report;
    const values = [];
    if (report.mode === PERMISSION_MODES.USER) {
      values.push(["Sources", report.sources.length], ["Objects", report.objects.length],
        ["Fields", report.fields.length],
        ["System grants", Object.values(report.systemPermissions).filter(item => item.granted).length]);
    } else {
      Object.entries(report.summary || {}).forEach(([label, value]) => values.push([title(label), value]));
    }
    return h("section", {className: "permission-analysis__card permission-analysis__summary", "aria-label": "Analysis summary"},
      values.map(([label, value]) => h("div", {className: "permission-analysis__metric", key: label},
        h("span", null, label), h("strong", null, value))));
  }

  renderIdentity() {
    const report = this.state.report;
    const component = subjectComponent(report.subject);
    const link = salesforceLink(component);
    return h("section", {className: "permission-analysis__card"},
      report.status === "partial" ? h("div", {className: "permission-analysis__notice permission-analysis__notice--warning"},
        h("strong", null, "Partial analysis. "), "Some permission sources are unavailable; missing evidence is not treated as denied.") : null,
      h("div", {className: "permission-analysis__identity"},
        h("div", null, h("h2", null, component?.label || component?.apiName),
          h("div", {className: "permission-analysis__identity-code"}, component?.qualifiedName || "")),
        h("div", {className: "permission-analysis__actions"},
          h("button", {type: "button",
            className: "slds-button slds-button_brand",
            disabled: this.state.loading,
            onClick: () => this.analyze(true)}, "Refresh"),
          link ? h("a", {className: "slds-button slds-button_neutral",
            href: link,
            target: "_blank",
            rel: "noopener noreferrer"}, "Open in Salesforce") : null)),
      report.mode === PERMISSION_MODES.USER ? h("div", {className: "permission-analysis__facts"},
        [["Status", report.subject.active == null ? "Unavailable" : (report.subject.active ? "Active" : "Inactive")],
          ["Role", report.subject.roleName || "No role assigned"],
          ["Profile", report.subject.profileName || "Unavailable"],
          ["User type", report.subject.userType || "Unavailable"],
          ["Username", report.subject.username], ["Email", report.subject.email || "Unavailable"]]
          .map(([label, value]) => h("div", {className: "permission-analysis__fact", key: label},
            h("span", null, label), h("strong", null, value)))) : null,
      report.mode === PERMISSION_MODES.USER ? h("p", {className: "permission-analysis__identity-note"},
        "Role is shown as record-access context. Permission grants below come from the user’s Profile and assigned Permission Sets; record ownership, sharing, and role hierarchy can add runtime record access.") : null);
  }

  renderSources() {
    const report = this.state.report;
    return h("section", {className: "permission-analysis__section"}, h("h3", null, "Permission sources"),
      h("div", {className: "permission-analysis__sources"}, report.sources.length
        ? report.sources.map(source => {
          const link = salesforceLink(source.component);
          return h("div", {className: "permission-analysis__source", key: source.permissionSetId},
            h("strong", null, source.component.label || source.component.apiName),
            h("span", null, source.isProfile ? "Profile-backed permission model" : "Permission Set"),
            link ? h("a", {href: link, target: "_blank", rel: "noopener noreferrer"}, "Open source") : null);
        }) : h("p", {className: "permission-analysis__muted"}, "No permission sources were returned.")));
  }

  renderAccessTable(titleText, rows, definitions, subjectHeader) {
    const definitionEntries = Object.entries(definitions);
    const visibleRows = rows.slice(0, this.state.visibleRowLimit);
    return h("section", {className: "permission-analysis__section"}, h("h3", null, titleText),
      h("div", {className: "permission-analysis__table-wrap"},
        h("table", {className: "permission-analysis__table"},
          h("thead", null, h("tr", null, h("th", null, subjectHeader),
            definitionEntries.map(([, definition]) => h("th", {key: definition.label}, definition.label)))),
          h("tbody", null, visibleRows.length ? visibleRows.map(row => {
            const component = subjectComponent(row.subject);
            return h("tr", {key: component.key},
              h("td", {className: "permission-analysis__subject-name"}, h("strong", null, component.label || component.apiName),
                h("span", null, component.qualifiedName)),
              definitionEntries.map(([key]) => h("td", {key}, this.renderState(row.permissions[key], row.subject, row.entry))));
          }) : h("tr", null, h("td", {colSpan: definitionEntries.length + 1},
            "No rows were returned from the available permission evidence."))))),
      rows.length > visibleRows.length ? h("button", {type: "button",
        className: "slds-button slds-button_neutral permission-analysis__more",
        onClick: () => this.setState(state => ({visibleRowLimit: state.visibleRowLimit + 200}))},
      `Show 200 more (${rows.length - visibleRows.length} remaining)`) : null);
  }

  renderResourceReport() {
    const report = this.state.report;
    if (report.mode === PERMISSION_MODES.PERMISSION) {
      const rows = report.entries.map(entry => ({subject: entry.subject, permissions: {[entry.permission.key]: entry.permission}, entry}));
      return h("section", {className: "permission-analysis__card"},
        h("div", {className: "permission-analysis__notice"}, h("strong", null, `${report.finding}. `),
          report.entries.length ? `${report.subject.label} is granted by the Salesforce permission sources shown below.`
          : `No user grant for ${report.subject.label} was detected in the retrieved permission evidence.`),
        this.renderSources(),
        this.renderAccessTable("Users with detected grants", rows,
          {[report.subject.apiName]: {label: report.subject.label}}, "User"));
    }
    const definitions = report.entries[0]?.access?.permissions || {};
    const rows = report.entries.map(entry => ({subject: entry.subject,
      permissions: entry.access.permissions,
      entry}));
    return h("section", {className: "permission-analysis__card"},
      this.renderSources(),
      this.renderAccessTable(report.mode === PERMISSION_MODES.FIELD ? "Users with field permission evidence"
      : "Users with object permission evidence", rows, definitions, "User"));
  }

  /** Who has access: one row per path (profile, permission set, group), its users, and the groups that do not pass it on. */
  renderPaths() {
    const {paths, level, activeOnly, pathFilter, mode, selected} = this.state;
    if (!paths || mode === PERMISSION_MODES.USER) return null;
    if (!paths.report) {
      return h("section", {className: "permission-analysis__card pa-paths", key: "paths", "aria-label": "Who has access"},
        h("h2", null, "Who has access"),
        paths.loading ? h("p", {className: "permission-analysis__muted", role: "status"}, "Reading every profile, permission set and group that gives it…") : null,
        paths.error ? h("div", {className: "permission-analysis__notice permission-analysis__notice--error"},
          h("strong", null, "Who has access could not be read. "), paths.error.message || "Salesforce did not answer.", " ",
          h("button", {type: "button", className: "slds-button slds-button_neutral", onClick: this.loadPaths}, "Retry")) : null);
    }
    const report = paths.report;
    const view = accessPaths(report, level, {activeOnly});
    const levelLabel = report.levels.find(item => item.key === level)?.label || "Access";
    const needle = pathFilter.trim().toLowerCase();
    const shown = needle ? view.paths.filter(path => path.chain.some(step => step.label.toLowerCase().includes(needle))) : view.paths;
    const subjectName = selected?.label || report.subject.label;
    const unavailable = Object.entries(report.states).filter(([, item]) => item.state !== "available");
    const people = activeOnly ? view.summary.active : view.summary.users;
    return h("section", {className: "permission-analysis__card pa-paths", key: "paths", "aria-label": "Who has access"},
      h("div", {className: "pa-paths__head"},
        h("div", null,
          h("h2", null, "Who has access"),
          h("p", {className: "permission-analysis__muted"}, `Every path that gives ${levelLabel === "Access" ? "access to" : (levelLabel === "Run" ? "the right to run" : `${levelLabel} on`)} ${subjectName}: `,
            "a profile, a permission set, or a permission set group.")),
        report.levels.length > 1 ? h("div", {className: "pa-paths__levels", role: "radiogroup", "aria-label": "Permission"},
          report.levels.map(item => h("button", {key: item.key,
            type: "button",
            role: "radio",
            "aria-checked": item.key === level ? "true" : "false",
            className: item.key === level ? "is-active" : "",
            onClick: () => this.setState({level: item.key, openPaths: {}})}, item.label))) : null),
      h("div", {className: "pa-paths__summary"},
        h("div", {className: "pa-paths__total"},
          h("strong", null, people.toLocaleString()), " ",
          h("span", null, `${activeOnly ? "active " : ""}${people === 1 ? "user has" : "users have"} ${levelLabel === "Access" || levelLabel === "Run" ? "it" : levelLabel}`),
          view.summary.inactive ? h("small", null, activeOnly ? `${view.summary.inactive} inactive not counted` : `${view.summary.inactive} of them inactive`) : null),
        h("ul", {className: "pa-paths__kinds", "aria-label": "Paths by kind"},
          [["profile", "Profile", "Profiles", view.summary.profiles], ["group", "Group", "Groups", view.summary.groups],
            ["permissionSet", "Permission set", "Permission sets", view.summary.permissionSets], ["notPassed", "Not passed on", "Not passed on", view.summary.notPassed]]
            .map(([kind, one, many, value]) => h("li", {key: kind, className: `pa-paths__kind pa-paths__kind--${kind}`},
              h("strong", null, value), value === 1 ? one : many)))),
      h("div", {className: "pa-paths__tools"},
        h("label", {className: "pa-paths__toggle"},
          h("input", {type: "checkbox", checked: activeOnly, onChange: event => this.setState({activeOnly: event.target.checked})}),
          "Active users only"),
        h("input", {type: "search",
          className: "pa-paths__filter",
          "aria-label": "Filter paths",
          placeholder: "Filter paths by name",
          value: pathFilter,
          onChange: event => this.setState({pathFilter: event.target.value})}),
        h("button", {type: "button", className: "slds-button slds-button_neutral", disabled: !view.paths.length, onClick: this.exportPaths}, "Export CSV"),
        h("button", {type: "button", className: "slds-button slds-button_neutral", disabled: paths.loading, onClick: this.loadPaths}, paths.loading ? "Refreshing…" : "Refresh")),
      unavailable.length ? h("div", {className: "permission-analysis__notice permission-analysis__notice--warning", role: "status"},
        h("strong", null, "Partial answer. "), "Salesforce did not answer: ",
        unavailable.map(([name, item]) => `${title(name)} (${item.error?.message || "unavailable"})`).join("; "),
        ". Paths from these sources may be missing; that is not the same as no access.") : null,
      paths.error ? h("p", {className: "permission-analysis__notice permission-analysis__notice--error"}, `Refresh failed: ${paths.error.message}. Showing the last answer.`) : null,
      shown.length ? h("ul", {className: "pa-paths__list"}, shown.map(path => this.renderPath(path, report)))
      : h("p", {className: "pa-paths__empty"}, needle ? "No path matches the filter."
      : `No profile, permission set or group gives ${levelLabel === "Access" || levelLabel === "Run" ? "it" : levelLabel}.`),
      h("ul", {className: "pa-paths__notes"}, accessNotes(report.kind, level).map(note => h("li", {key: note}, note))),
      h("p", {className: "pa-paths__foot"}, `From Salesforce · read ${dateTime(report.retrievedAt)}`));
  }

  renderPath(path, report) {
    const open = Boolean(this.state.openPaths[path.key]);
    const component = path.kind === PATH_KINDS.PROFILE ? {type: "Profile", id: path.source.profileId}
      : (path.group ? {type: "PermissionSetGroup", id: path.group.id} : {type: "PermissionSet", id: path.source.id});
    const link = salesforceLink(component);
    const granted = path.source?.values && report.levels.length > 1
      ? report.levels.filter(item => path.source.values[item.key] === true).map(item => item.label) : [];
    const chainText = ["Users", ...path.chain.map(step => `${step.type}: ${step.label}`)].join(" ← ");
    return h("li", {key: path.key, className: `pa-path pa-path--${path.kind}`},
      h("div", {className: "pa-path__row"},
        h("span", {className: "pa-path__kind"}, PATH_KIND_LABELS[path.kind]),
        h("div", {className: "pa-path__body"},
          h("div", {className: "pa-path__chain", "aria-label": chainText, title: chainText},
            h("span", {className: "pa-path__users"}, "Users"),
            path.chain.map((step, index) => h("span", {key: `${step.type}:${step.label}:${index}`, className: "pa-path__step"},
              h("span", {className: "pa-path__arrow", "aria-hidden": "true"}, "←"),
              h("small", null, step.type), h("strong", null, step.label)))),
          h("div", {className: "pa-path__meta"},
            granted.length ? h("span", null, `Grants: ${granted.join(", ")}`) : null,
            path.source?.session ? h("span", {className: "pa-path__badge"}, "Needs session activation") : null,
            path.alsoIn?.length ? h("span", null, `Also in ${path.alsoIn.length === 1 ? "group" : "groups"}: ${path.alsoIn.join(", ")}`) : null,
            path.group?.status && path.group.status !== "Updated" && path.kind !== PATH_KINDS.NOT_PASSED
              ? h("span", {className: "pa-path__badge pa-path__badge--warn"}, `Group status: ${path.group.status}`) : null,
            link ? h("a", {href: link, target: "_blank", rel: "noopener noreferrer"}, "Open in Setup") : null),
          path.kind === PATH_KINDS.NOT_PASSED ? h("p", {className: "pa-path__reason"}, path.reason) : null),
        h("div", {className: "pa-path__count"},
          h("strong", null, (this.state.activeOnly ? path.counts.active : path.counts.total).toLocaleString()),
          h("span", null, this.state.activeOnly ? "active" : "users"),
          path.counts.inactive ? h("small", null, this.state.activeOnly ? `+${path.counts.inactive} inactive` : `${path.counts.inactive} inactive`) : null),
        h("button", {type: "button",
          className: "slds-button slds-button_neutral pa-path__open",
          "aria-expanded": open ? "true" : "false",
          disabled: !path.users.length,
          onClick: () => this.togglePath(path.key)}, open ? "Hide users" : "Show users")),
      open ? h("div", {className: "pa-path__users-wrap"},
        h("table", {className: "permission-analysis__table pa-path__table", "aria-label": `Users through ${path.label}`},
          h("thead", null, h("tr", null, h("th", null, "User"), h("th", null, "Username"), h("th", null, "Status"))),
          h("tbody", null, path.users.slice(0, PATH_USERS_SHOWN).map(user => h("tr", {key: user.id},
            h("td", null, user.name), h("td", null, user.username || ""), h("td", null, user.active === false ? "Inactive" : "Active"))))),
        path.users.length > PATH_USERS_SHOWN ? h("p", {className: "permission-analysis__muted"},
          `Showing ${PATH_USERS_SHOWN} of ${path.users.length.toLocaleString()}. Export CSV for all of them.`) : null) : null);
  }

  renderTrace() {
    const {report, trace} = this.state;
    if (!trace) return null;
    const component = subjectComponent(trace.subject);
    const entrySubject = subjectComponent(trace.entry?.subject);
    const evidence = (trace.permission.sources || []).map(source => {
      const assignment = report.relationships.find(relationship => relationship.source?.key === entrySubject?.key
        && relationship.target?.key === source.component?.key);
      return {source,
        permissionEvidence: report.evidence.find(item => item.id === source.evidenceId),
        assignmentEvidence: report.evidence.find(item => item.id === assignment?.evidenceId)};
    });
    return h("section", {className: "permission-analysis__card permission-analysis__trace", "aria-label": "Permission source trace"},
      h("div", {className: "permission-analysis__trace-head"},
        h("div", null, h("h2", null, `${trace.permission.label}: ${trace.permission.state}`),
          h("p", {className: "permission-analysis__muted"}, component?.label || component?.apiName)),
        h("div", {className: "permission-analysis__actions"},
          h("button", {type: "button",
            className: "slds-button slds-button_neutral",
            onClick: this.copyEvidence}, this.state.copyState || "Copy Evidence"),
          h("button", {type: "button",
            className: "slds-button slds-button_neutral",
            onClick: this.openAI,
            title: "Explain this verified access path with Salesforce AI"}, "Explain Access"))),
      trace.permission.semantics ? h("div", {className: "permission-analysis__notice"}, trace.permission.semantics) : null,
      h("ul", {className: "permission-analysis__trace-list"}, evidence.length
        ? evidence.map(({source, permissionEvidence, assignmentEvidence}, index) => {
          const link = salesforceLink(source.component);
          return h("li", {key: source.evidenceId || index},
            h("strong", null, source.component?.label || source.component?.apiName || "Permission source"),
            h("small", null, `Assignment evidence: ${assignmentEvidence?.source || "Unavailable"}`),
            h("small", null, `Permission evidence: ${permissionEvidence?.source || "Source record unavailable"}`),
            h("small", null, `Retrieved: ${dateTime(permissionEvidence?.retrievedAt || report.retrievedAt)}`),
            link ? h("a", {href: link, target: "_blank", rel: "noopener noreferrer"}, "Open source") : null);
        }) : h("li", null, trace.permission.state === PERMISSION_STATES.UNAVAILABLE
          ? "Permission evidence is unavailable." : "No granting source was detected in the available evidence.")));
  }

  render() {
    const {loading, searching, userInfoLoading, report, error, refreshError} = this.state;
    if (this.state.mode === PERMISSION_MODES.USER) {
      return h("main", {className: "permission-analysis"},
        h(PageHeader, {pageTitle: "Permission Analysis",
          orgName,
          sfLink: sfHost ? `https://${sfHost}` : "#",
          sfHost,
          spinnerCount: Number(userInfoLoading),
          ...this.userProps()}),
        h("div", {className: "permission-analysis__page"},
          this.renderSearch(),
          error ? h("section", {className: "permission-analysis__card permission-analysis__empty"},
            h("h2", null, "Unable to start Permission Analysis"), h("p", null, error.message || "The Salesforce session is unavailable."))
          : null,
          this.state.userAccess ? h(UserAccess360, {service: this.state.userAccess, browse: this.state.browseService, sfHost, ...linkedUser}) : null));
    }
    return h("main", {className: "permission-analysis"},
      h(PageHeader, {pageTitle: "Permission Analysis",
        orgName,
        sfLink: sfHost ? `https://${sfHost}` : "#",
        sfHost,
        spinnerCount: Number(loading) + Number(searching) + Number(userInfoLoading),
        ...this.userProps()}),
      h("div", {className: "permission-analysis__page"},
        this.renderSearch(),
        this.renderLegend(),
        refreshError ? h("div", {className: "permission-analysis__card permission-analysis__notice permission-analysis__notice--error"},
          h("strong", null, "Refresh failed; the previous successful analysis is preserved. "), refreshError.message) : null,
        error ? h("section", {className: "permission-analysis__card permission-analysis__empty"},
          h("h2", null, "Unable to load permission data"),
          h("p", null, error.message || "A Salesforce permission source failed."),
          h("details", null, h("summary", null, "Technical details"), h("pre", null, toDebugString(error))),
          this.state.selected ? h("button", {type: "button",
            className: "slds-button slds-button_brand",
            onClick: () => this.analyze(false)}, "Retry") : null) : null,
        PATH_ONLY.has(this.state.mode) ? this.renderPaths() : null,
        report ? [this.renderSummary(), this.renderIdentity(), this.renderPaths(),
          this.renderResourceReport(),
          this.renderTrace(),
          h("div", {className: "permission-analysis__card permission-analysis__footer", key: "freshness"},
            `${report.cacheState === "fresh" ? "Fresh local cache" : (report.cacheState === "stale" ? "Stale preserved analysis" : "Live Salesforce")} · Retrieved ${dateTime(report.retrievedAt)} · Who has access expands permission set groups and muting`)] : null,
        !report && !error && !loading && !(PATH_ONLY.has(this.state.mode) && this.state.paths) ? h("section", {className: "permission-analysis__card permission-analysis__empty"},
          h("h2", null, MODE_CONFIG[this.state.mode].question),
          h("p", null, "Enter a search above, choose a suggestion, and the analysis will start automatically.")) : null,
        loading && !report && !error ? h("section", {className: "permission-analysis__card permission-analysis__empty", role: "status"},
          "Loading permission data...") : null),
      h(ContextualAiPanel, {
        open: this.state.aiOpen,
        context: this.state.aiContext,
        question: this.state.aiQuestion,
        onQuestionChange: aiQuestion => this.setState({aiQuestion}),
        onExplain: this.explainAI,
        onCancel: this.cancelAI,
        onClose: this.closeAI,
        onViewEvidence: () => this.setState({aiOpen: false}),
        response: this.state.aiResponse,
        error: this.state.aiError,
        generating: this.state.aiGenerating,
        providerName: this.aiProvider?.name,
        settingsUrl: contextualAIOptionsUrl(sfHost)
      }));
  }
}

initButton(sfHost, true);
// eslint-disable-next-line react/no-deprecated -- this extension bundles React 15.
ReactDOM.render(h(App), document.getElementById("root"));
