/* global React ReactDOM initButton */
import {sfConn, apiVersion} from "./inspector.js";
import {
  SalesforceCapabilityLayer, PermissionAnalysisService, PERMISSION_MODES,
  PERMISSION_STATES, CacheStore, MemoryStorage,
  buildPermissionExplainContext, buildPermissionAIContext, buildAIRequestEnvelope, toDebugString
} from "./shared/index.js";
import {PageHeader} from "./components/PageHeader.js";
import {copyToClipboard, UserInfoModel} from "./utils.js";
import ContextualAiPanel from "./components/ContextualAiPanel.js";
import {createContextualAIProvider, contextualAIOptionsUrl} from "./contextual-ai.js";

const h = React.createElement;
const params = new URLSearchParams(location.search);
const sfHost = params.get("host");
const orgName = sfHost?.split(".")[0]?.toUpperCase() || "";
const modes = [PERMISSION_MODES.USER, PERMISSION_MODES.OBJECT, PERMISSION_MODES.FIELD, PERMISSION_MODES.PERMISSION];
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
    action: "Show permissions"})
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
      mode: PERMISSION_MODES.USER,
      query: "",
      focus: "",
      focusMode: PERMISSION_MODES.OBJECT,
      focusSuggestions: [],
      focusSelected: null,
      focusSearching: false,
      focusComplete: false,
      focusError: null,
      suggestions: [],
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
      aiOpen: false,
      aiContext: null,
      aiQuestion: "",
      aiResponse: null,
      aiError: null,
      aiGenerating: false
    };
    this.controller = null;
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
    this.controller?.abort();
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
      this.setState({service: new PermissionAnalysisService({capabilities, orgId: sfHost, cacheStore})});
    } catch (error) {
      if (this.mounted) this.setState({error});
    }
  }

  changeMode = mode => {
    this.controller?.abort();
    this.setState({mode,
      query: "",
      focus: "",
      focusMode: PERMISSION_MODES.OBJECT,
      focusSuggestions: [],
      focusSelected: null,
      focusSearching: false,
      focusComplete: false,
      focusError: null,
      suggestions: [],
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
    if (!service || ([PERMISSION_MODES.OBJECT, PERMISSION_MODES.FIELD].includes(mode) && !query.trim())) return;
    this.setState({searching: true,
      error: null,
      suggestions: [],
      userDirectory: mode === PERMISSION_MODES.USER ? [] : this.state.userDirectory,
      searchComplete: false});
    try {
      const results = await service.search(mode, query);
      if (this.mounted) {
        this.setState({
          suggestions: mode === PERMISSION_MODES.USER ? [] : results,
          userDirectory: mode === PERMISSION_MODES.USER ? results : [],
          userDirectoryLimit: 100,
          searching: false,
          searchComplete: true
        });
      }
    } catch (error) {
      if (this.mounted) this.setState({searching: false, error});
    }
  };

  choose = suggestion => {
    this.setState({selected: suggestion,
      query: suggestion.label || suggestion.apiName,
      suggestions: [],
      trace: null,
      focus: "",
      focusSuggestions: [],
      focusSelected: null,
      focusComplete: false,
      focusError: null,
      visibleRowLimit: 200,
      searchComplete: this.state.mode === PERMISSION_MODES.USER},
    () => this.analyze(false));
  };

  analyze = async (forceRefresh = false) => {
    const {service, mode, selected, focusMode, focusSelected, report} = this.state;
    if (!service || !selected) return;
    this.controller?.abort();
    this.controller = new AbortController();
    const fieldApiName = mode === PERMISSION_MODES.USER && focusMode === PERMISSION_MODES.FIELD
      ? focusSelected?.apiName || null : null;
    const objectApiName = mode === PERMISSION_MODES.USER
      ? (fieldApiName ? fieldApiName.split(".")[0]
      : (focusMode === PERMISSION_MODES.OBJECT ? focusSelected?.apiName || null : null)) : null;
    this.setState({loading: true, error: report ? null : this.state.error, refreshError: null, progress: null});
    try {
      const next = await service.analyze({mode,
        subject: selected.id || selected.apiName,
        objectApiName,
        fieldApiName,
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

  changeFocusMode = focusMode => {
    this.setState({focusMode,
      focus: "",
      focusSuggestions: [],
      focusSelected: null,
      focusComplete: false,
      focusError: null});
  };

  searchFocus = async () => {
    const {service, focusMode, focus} = this.state;
    if (!service || !focus.trim()) return;
    this.setState({focusSearching: true,
      focusSuggestions: [],
      focusComplete: false,
      focusError: null});
    try {
      const focusSuggestions = await service.search(focusMode, focus);
      if (this.mounted) {
        this.setState({focusSuggestions,
          focusSearching: false,
          focusComplete: true});
      }
    } catch (error) {
      if (this.mounted) this.setState({focusSearching: false, focusError: error});
    }
  };

  chooseFocus = suggestion => {
    this.setState({focusSelected: suggestion,
      focus: suggestion.apiName,
      focusSuggestions: [],
      focusComplete: false,
      focusError: null,
      trace: null,
      visibleRowLimit: 200}, () => this.analyze(false));
  };

  showUserOverview = () => {
    this.setState({focus: "",
      focusSelected: null,
      focusSuggestions: [],
      focusComplete: false,
      focusError: null}, () => this.analyze(false));
  };

  onSearchKey = event => {
    if (event.key === "Enter") this.search();
    if (event.key === "Escape") {
      this.setState({query: "",
        suggestions: [],
        userDirectory: [],
        selected: null,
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
      h("div", {className: "permission-analysis__step-label"}, "Step 2 · Search and select a result"),
      h("label", {className: "permission-analysis__input-label", htmlFor: "permission-search"}, config.inputLabel),
      h("div", {className: "permission-analysis__search-row"},
        h("div", {className: "permission-analysis__search"},
          h("input", {id: "permission-search",
            type: "search",
            value: this.state.query,
            placeholder: config.placeholder,
            "aria-label": "Permission analysis search",
            onChange: event => this.setState({query: event.target.value,
              userDirectory: this.state.mode === PERMISSION_MODES.USER ? [] : this.state.userDirectory,
              searchComplete: false}),
            onKeyDown: this.onSearchKey}),
          this.state.mode !== PERMISSION_MODES.USER && this.state.suggestions.length
            ? h("div", {className: "permission-analysis__suggestions", role: "listbox"},
              this.state.suggestions.map(item => h("button", {type: "button",
                role: "option",
                className: "permission-analysis__suggestion",
                key: `${item.type}:${item.id}`,
                onClick: () => this.choose(item)},
              h("strong", null, item.label), h("span", null, `${item.apiName} · ${title(item.type)}`))))
            : (this.state.mode !== PERMISSION_MODES.USER && this.state.searchComplete
              ? h("div", {className: "permission-analysis__no-results", role: "status"},
                "No matching permission subject was returned.") : null)),
        h("button", {type: "button",
          className: "slds-button slds-button_brand",
          disabled: this.state.searching
            || ([PERMISSION_MODES.OBJECT, PERMISSION_MODES.FIELD].includes(this.state.mode) && !this.state.query.trim()),
          onClick: this.search}, this.state.searching ? "Searching..." : config.action),
        this.state.loading ? h("button", {type: "button",
          className: "slds-button slds-button_neutral",
          onClick: () => this.controller?.abort()}, "Cancel") : null),
      h("p", {className: "permission-analysis__search-hint"}, config.hint,
        " Select a suggestion to run the analysis."),
      this.state.mode === PERMISSION_MODES.USER && this.state.searchComplete ? this.renderUserDirectory() : null,
      this.state.selected ? h("div", {className: "permission-analysis__selection", role: "status"},
        h("span", null, "Current selection"),
        h("strong", null, this.state.selected.label || this.state.selected.apiName),
        h("code", null, this.state.selected.apiName)) : null,
      this.state.mode === PERMISSION_MODES.USER && this.state.selected ? this.renderFocusSelector() : null,
      this.renderProgress());
  }

  renderUserDirectory() {
    const {userDirectory, userStatusFilter, userDirectoryLimit, selected} = this.state;
    const activeCount = userDirectory.filter(item => item.active === true).length;
    const inactiveCount = userDirectory.filter(item => item.active === false).length;
    const unknownCount = userDirectory.length - activeCount - inactiveCount;
    const filtered = userDirectory.filter(item => userStatusFilter === "all"
      || (userStatusFilter === "active" && item.active === true)
      || (userStatusFilter === "inactive" && item.active === false));
    const visible = filtered.slice(0, userDirectoryLimit);
    const filters = [["all", "All", userDirectory.length], ["active", "Active", activeCount],
      ["inactive", "Inactive", inactiveCount]];
    return h("section", {className: "permission-analysis__directory", "aria-label": "Salesforce user directory"},
      h("div", {className: "permission-analysis__directory-head"},
        h("div", null,
          h("h2", null, "Salesforce users"),
          h("p", null, `${userDirectory.length} visible users returned by the authenticated org`)),
        h("div", {className: "permission-analysis__status-filters", role: "group", "aria-label": "Filter users by status"},
          filters.map(([value, label, count]) => h("button", {type: "button",
            key: value,
            className: userStatusFilter === value ? "is-active" : "",
            "aria-pressed": userStatusFilter === value,
            onClick: () => this.setState({userStatusFilter: value, userDirectoryLimit: 100})},
          `${label} ${count}`)))),
      unknownCount ? h("p", {className: "permission-analysis__directory-warning"},
        `${unknownCount} users have an unavailable status because Salesforce did not expose IsActive.`) : null,
      visible.length ? h("div", {className: "permission-analysis__user-grid",
        role: "listbox",
        "aria-label": "Choose a Salesforce user"},
      visible.map(item => {
        const isSelected = selected?.id === item.id;
        const status = item.active == null ? "Status unavailable" : (item.active ? "Active" : "Inactive");
        return h("button", {type: "button",
          role: "option",
          "aria-selected": isSelected,
          className: `permission-analysis__user-card${isSelected ? " is-selected" : ""}`,
          key: item.id,
          onClick: () => this.choose(item)},
        h("span", {className: "permission-analysis__user-avatar", "aria-hidden": "true"},
          String(item.label || "U").split(/\s+/).slice(0, 2).map(part => part[0]).join("").toUpperCase()),
        h("span", {className: "permission-analysis__user-main"},
          h("strong", null, item.label),
          h("small", null, item.apiName)),
        h("span", {className: "permission-analysis__user-detail"},
          h("small", null, "Role"), h("strong", null, item.roleName || "No role assigned")),
        h("span", {className: "permission-analysis__user-detail"},
          h("small", null, "Profile"), h("strong", null, item.profileName || "Unavailable")),
        h("span", {className: `permission-analysis__status permission-analysis__status--${item.active == null ? "unknown" : (item.active ? "active" : "inactive")}`}, status));
      })) : h("div", {className: "permission-analysis__directory-empty", role: "status"},
        userDirectory.length ? `No ${userStatusFilter} users match this filter.` : "No matching users were returned."),
      filtered.length > visible.length ? h("button", {type: "button",
        className: "slds-button slds-button_neutral permission-analysis__more",
        onClick: () => this.setState(state => ({userDirectoryLimit: state.userDirectoryLimit + 100}))},
      `Show 100 more (${filtered.length - visible.length} remaining)`) : null);
  }

  renderFocusSelector() {
    const fieldMode = this.state.focusMode === PERMISSION_MODES.FIELD;
    return h("section", {className: "permission-analysis__focus", "aria-label": "Optional user access target"},
      h("div", {className: "permission-analysis__focus-heading"},
        h("div", null,
          h("h2", null, "Check a specific target for this user (optional)"),
          h("p", null, "Choose a real Salesforce object or field. This is not another user-name box.")),
        this.state.focusSelected ? h("button", {type: "button",
          className: "slds-button slds-button_neutral",
          disabled: this.state.loading,
          onClick: this.showUserOverview}, "Back to user overview") : null),
      h("div", {className: "permission-analysis__focus-types", role: "group", "aria-label": "Target type"},
        [PERMISSION_MODES.OBJECT, PERMISSION_MODES.FIELD].map(mode => h("button", {type: "button",
          key: mode,
          className: this.state.focusMode === mode ? "is-active" : "",
          onClick: () => this.changeFocusMode(mode)}, mode === PERMISSION_MODES.OBJECT ? "Object" : "Field"))),
      h("label", {className: "permission-analysis__input-label", htmlFor: "permission-focus-search"},
        fieldMode ? "Find a field to check" : "Find an object to check"),
      h("div", {className: "permission-analysis__focus-search"},
        h("div", {className: "permission-analysis__search"},
          h("input", {id: "permission-focus-search",
            type: "search",
            value: this.state.focus,
            placeholder: fieldMode ? "Example: Account.Industry" : "Example: Account",
            onChange: event => this.setState({focus: event.target.value,
              focusSelected: null,
              focusComplete: false,
              focusError: null}),
            onKeyDown: event => {
              if (event.key === "Enter") this.searchFocus();
              if (event.key === "Escape") {
                this.setState({focus: "",
                  focusSuggestions: [],
                  focusSelected: null,
                  focusComplete: false,
                  focusError: null});
              }
            }}),
          this.state.focusSuggestions.length
            ? h("div", {className: "permission-analysis__suggestions", role: "listbox"},
              this.state.focusSuggestions.map(item => h("button", {type: "button",
                role: "option",
                className: "permission-analysis__suggestion",
                key: `${item.type}:${item.id}`,
                onClick: () => this.chooseFocus(item)},
              h("strong", null, item.label), h("span", null, item.apiName))))
            : (this.state.focusComplete ? h("div", {className: "permission-analysis__no-results", role: "status"},
              `No matching Salesforce ${fieldMode ? "field" : "object"} was returned.`) : null)),
        h("button", {type: "button",
          className: "slds-button slds-button_neutral",
          disabled: this.state.focusSearching || !this.state.focus.trim(),
          onClick: this.searchFocus}, this.state.focusSearching ? "Searching..." : "Find target")),
      this.state.focusSelected ? h("div", {className: "permission-analysis__focus-selected"},
        `Showing focused access for ${this.state.focusSelected.apiName}`) : null,
      this.state.focusError ? h("div", {className: "permission-analysis__focus-error", role: "alert"},
        h("strong", null, "Unable to find that target. "), this.state.focusError.message) : null);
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

  renderUserReport() {
    const report = this.state.report;
    const objectDefinitions = report.objects[0]?.permissions || {};
    const objectRows = report.objects.map(access => ({subject: access.target,
      permissions: access.permissions,
      entry: {subject: report.subject, access}}));
    const fieldRows = report.fields.map(access => ({subject: access.target,
      permissions: access.permissions,
      entry: {subject: report.subject, access}}));
    const systemRows = [{subject: {component: report.subject.component},
      permissions: report.systemPermissions,
      entry: {subject: report.subject, access: {permissions: report.systemPermissions}}}];
    return h("section", {className: "permission-analysis__card"},
      this.renderSources(),
      this.renderAccessTable("Effective object access", objectRows, objectDefinitions, "Object"),
      report.fields.length ? this.renderAccessTable("Field-level access", fieldRows, report.fields[0].permissions, "Field")
      : h("section", {className: "permission-analysis__section"}, h("h3", null, "Field-level access"),
        h("p", {className: "permission-analysis__muted"},
          report.sourceStates?.fieldPermissions?.state === "unavailable"
            ? "Field permission evidence is unavailable for this user. Missing evidence is not treated as no access."
            : "Salesforce returned no explicit FieldPermissions rows for this user’s Profile or assigned Permission Sets.")),
      this.renderAccessTable("Supported system permissions", systemRows, report.systemPermissions, "User"));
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
    const {loading, searching, focusSearching, userInfoLoading, report, error, refreshError} = this.state;
    return h("main", {className: "permission-analysis"},
      h(PageHeader, {pageTitle: "Permission Analysis",
        orgName,
        sfLink: sfHost ? `https://${sfHost}` : "#",
        sfHost,
        spinnerCount: Number(loading) + Number(searching) + Number(focusSearching) + Number(userInfoLoading),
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
        report ? [this.renderSummary(), this.renderIdentity(),
          report.mode === PERMISSION_MODES.USER ? this.renderUserReport() : this.renderResourceReport(),
          this.renderTrace(),
          h("div", {className: "permission-analysis__card permission-analysis__footer", key: "freshness"},
            `${report.cacheState === "fresh" ? "Fresh local cache" : (report.cacheState === "stale" ? "Stale preserved analysis" : "Live Salesforce")} · Retrieved ${dateTime(report.retrievedAt)} · Permission Set Groups/muting not expanded`)] : null,
        !report && !error && !loading ? h("section", {className: "permission-analysis__card permission-analysis__empty"},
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
