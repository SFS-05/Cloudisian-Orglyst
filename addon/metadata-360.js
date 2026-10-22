/* global React ReactDOM initButton */
import {sfConn, apiVersion} from "./inspector.js";
import {
  SalesforceCapabilityLayer, Metadata360Service, METADATA_360_TYPES, METADATA_360_TYPE_LABELS, findMetadata360Match,
  METADATA_360_UNSUPPORTED_TYPES, PermissionAnalysisService, UnusedMetadataService,
  CacheStore, MemoryStorage, buildMetadata360AIContext, buildAIRequestEnvelope, toDebugString
} from "./shared/index.js";
import {PageHeader} from "./components/PageHeader.js";
import {UserInfoModel} from "./utils.js";
import ContextualAiPanel from "./components/ContextualAiPanel.js";
import {createContextualAIProvider, contextualAIOptionsUrl} from "./contextual-ai.js";

const h = React.createElement;
const params = new URLSearchParams(location.search);
const sfHost = params.get("host");
const orgName = sfHost?.split(".")[0]?.toUpperCase() || "";
const RECENT_KEY = `${sfHost || "unknown"}_metadata360Recent`;
const TABS = ["Overview", "Dependencies", "Used By", "Impact", "Access", "Usage", "Evidence"];
// Deep links (e.g. from the popup): ?type=<component type>&q=<API name or Id>&tab=<tab>.
// With a type, the search runs and an exact match opens; a query alone is only filled in.
const linked = {
  type: METADATA_360_TYPES.includes(params.get("type")) ? params.get("type") : null,
  query: (params.get("q") || "").trim().slice(0, 255),
  tab: TABS.includes(params.get("tab")) ? params.get("tab") : null
};

function dateTime(value) { return value ? new Date(value).toLocaleString() : "Unavailable"; }
function typeLabel(type) { return METADATA_360_TYPE_LABELS[type] || type || "Unknown"; }
function levelClass(value) { return String(value || "unknown").toLocaleLowerCase().replaceAll(" ", "-"); }
function safeRecent() {
  try {
    const value = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
    return Array.isArray(value) ? value.filter(item => item?.component?.key).slice(0, 8) : [];
  } catch { return []; }
}
function saveRecent(items) {
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(items.slice(0, 8))); } catch { /* optional convenience only */ }
}
function setupLink(item) {
  if (!sfHost || !item?.component) return null;
  const base = `https://${sfHost}`;
  const {type, id, apiName} = item.component;
  const parent = item.parentObject || item.component.metadata?.parentObject;
  if (type === "Flow") return `${base}/lightning/setup/Flows/home`;
  if (type === "ApexClass" && id) return `${base}/lightning/setup/ApexClasses/page?address=${encodeURIComponent(`/${id}`)}`;
  if (type === "ApexTrigger" && id) return `${base}/lightning/setup/ApexTriggers/page?address=${encodeURIComponent(`/${id}`)}`;
  if (type === "CustomObject") return `${base}/lightning/setup/ObjectManager/${encodeURIComponent(apiName)}/Details/view`;
  if (type === "CustomField" && parent) {
    return id && /^[a-zA-Z0-9]{15,18}$/.test(id)
      ? `${base}/lightning/setup/ObjectManager/${encodeURIComponent(parent)}/FieldsAndRelationships/${encodeURIComponent(id)}/view`
      : `${base}/lightning/setup/ObjectManager/${encodeURIComponent(parent)}/FieldsAndRelationships/view`;
  }
  if (type === "ValidationRule" && parent) return `${base}/lightning/setup/ObjectManager/${encodeURIComponent(parent)}/ValidationRules/view`;
  if (type === "Layout" && parent) return `${base}/lightning/setup/ObjectManager/${encodeURIComponent(parent)}/PageLayouts/view`;
  if (type === "RecordType" && parent) return `${base}/lightning/setup/ObjectManager/${encodeURIComponent(parent)}/RecordTypes/view`;
  if (type === "PermissionSet" && id) return `${base}/lightning/setup/PermSets/${encodeURIComponent(id)}/summary`;
  if (type === "Profile" && id) return `${base}/lightning/setup/EnhancedProfiles/page?address=${encodeURIComponent(`/${id}`)}`;
  if (type === "User" && id) return `${base}/lightning/setup/ManageUsers/page?address=${encodeURIComponent(`/${id}`)}`;
  return `${base}/lightning/setup/SetupOneHome/home`;
}
function featureLink(page, values = {}) {
  const query = new URLSearchParams({host: sfHost || "", ...values});
  return `${page}?${query}`;
}
function relatedItem(component) {
  return {component,
    status: component.metadata?.status || "Unavailable",
    active: component.metadata?.active ?? null,
    parentObject: component.metadata?.parentObject || null,
    packageState: component.namespace ? "Managed/Namespaced" : "Unavailable",
    metadataFullName: component.qualifiedName,
    lastModifiedDate: component.metadata?.lastModifiedDate || null,
    inventorySource: "Verified Salesforce dependency evidence"};
}

class App extends React.Component {
  constructor(props) {
    super(props);
    this.state = {service: null,
      query: "",
      type: "Flow",
      results: [],
      resultLimit: 30,
      sourceStates: {},
      searching: false,
      searchComplete: false,
      searchError: null,
      selected: null,
      profile: null,
      profileLoading: false,
      profileError: null,
      refreshError: null,
      tab: "Overview",
      access: null,
      accessLoading: false,
      usage: null,
      usageLoading: false,
      recent: safeRecent(),
      userInfoLoading: false,
      aiOpen: false,
      aiContext: null,
      aiQuestion: "",
      aiResponse: null,
      aiError: null,
      aiGenerating: false};
    this.userInfoModel = null;
    this.controller = null;
    this.lazyController = null;
    this.aiController = null;
    this.aiProvider = null;
    this.mounted = false;
  }

  componentDidMount() { this.mounted = true; this.initialize(); }
  componentWillUnmount() {
    this.mounted = false;
    this.controller?.abort();
    this.lazyController?.abort();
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
      const permissionService = new PermissionAnalysisService({capabilities, orgId: sfHost, cacheStore});
      const unusedService = new UnusedMetadataService({capabilities, orgId: sfHost, cacheStore});
      this.setState({service: new Metadata360Service({capabilities,
        permissionService,
        unusedService,
        orgId: sfHost,
        cacheStore})}, () => this.openLinked());
    } catch (profileError) {
      if (this.mounted) this.setState({profileError});
    }
  }

  /** Opens the deep-linked component when the search returns exactly it. */
  openLinked() {
    // A tab alone (e.g. "Impact Analysis") applies to the first component chosen.
    this.pendingTab = linked.tab;
    if (!linked.query) return;
    this.setState({query: linked.query, type: linked.type || this.state.type}, async () => {
      if (!linked.type) return;
      await this.search(false);
      const match = findMetadata360Match(this.state.results, linked.query);
      if (match && this.mounted) this.choose(match, linked.tab);
    });
  }

  search = async forceRefresh => {
    const {service, query, type, resultLimit} = this.state;
    if (!service || !query.trim()) return;
    this.controller?.abort();
    this.controller = new AbortController();
    this.setState({searching: true, searchComplete: false, results: [], sourceStates: {}, searchError: null});
    try {
      const response = await service.search(query, {type,
        forceRefresh,
        signal: this.controller.signal,
        limit: resultLimit});
      if (this.mounted) {
        this.setState({searching: false,
          searchComplete: true,
          results: response.results,
          sourceStates: response.sourceStates});
      }
    } catch (searchError) {
      if (this.mounted && !this.controller.signal.aborted) {
        this.setState({searching: false,
          searchComplete: true,
          searchError});
      }
    }
  };

  clearSearch = () => {
    this.controller?.abort();
    this.setState({query: "",
      results: [],
      resultLimit: 30,
      sourceStates: {},
      searchComplete: false,
      searchError: null});
  };

  choose = (item, linkedTab = null) => {
    const tab = linkedTab || this.pendingTab || null;
    this.pendingTab = null;
    const recent = [item, ...this.state.recent.filter(entry => entry.component.key !== item.component.key)].slice(0, 8);
    saveRecent(recent);
    this.setState({selected: item,
      query: item.component.label || item.component.apiName,
      results: [],
      recent,
      searchComplete: false,
      searchError: null,
      tab: "Overview",
      profile: null,
      profileError: null,
      refreshError: null,
      access: null,
      usage: null},
    async () => {
      await this.loadProfile(false);
      if (tab && tab !== "Overview" && this.mounted) this.setTab(tab);
    });
  };

  selectRelated = component => this.choose(relatedItem(component));

  loadProfile = async forceRefresh => {
    const {service, selected, profile} = this.state;
    if (!service || !selected) return;
    this.controller?.abort();
    this.controller = new AbortController();
    this.setState({profileLoading: true,
      profileError: profile ? null : this.state.profileError,
      refreshError: null});
    try {
      const next = await service.loadProfile(selected, {forceRefresh, signal: this.controller.signal});
      if (this.mounted) {
        this.setState({profile: next,
          profileLoading: false,
          profileError: null,
          refreshError: null,
          access: forceRefresh ? null : this.state.access,
          usage: forceRefresh ? null : this.state.usage});
      }
    } catch (error) {
      if (!this.mounted || this.controller.signal.aborted) return;
      if (profile) this.setState({profileLoading: false, refreshError: error});
      else this.setState({profileLoading: false, profileError: error});
    }
  };

  setTab = tab => this.setState({tab}, () => {
    if (tab === "Access" && !this.state.access) this.loadAccess();
    if (tab === "Usage" && !this.state.usage) this.loadUsage();
  });

  loadAccess = async () => {
    if (!this.state.profile || this.state.accessLoading) return;
    this.lazyController?.abort();
    this.lazyController = new AbortController();
    this.setState({accessLoading: true});
    const access = await this.state.service.loadAccess(this.state.profile, {signal: this.lazyController.signal});
    if (this.mounted && !this.lazyController.signal.aborted) this.setState({access, accessLoading: false});
  };

  loadUsage = async () => {
    if (!this.state.profile || this.state.usageLoading) return;
    this.lazyController?.abort();
    this.lazyController = new AbortController();
    this.setState({usageLoading: true});
    const usage = await this.state.service.loadUsage(this.state.profile, {signal: this.lazyController.signal});
    if (this.mounted && !this.lazyController.signal.aborted) this.setState({usage, usageLoading: false});
  };

  openAI = () => {
    const {profile, access, usage} = this.state;
    if (!profile) return;
    this.setState({aiOpen: true,
      aiContext: buildMetadata360AIContext(profile, {access, usage}),
      aiQuestion: "Explain this component, its verified dependencies, impact, and unknowns.",
      aiResponse: null,
      aiError: null});
  };
  closeAI = () => { if (!this.state.aiGenerating) this.setState({aiOpen: false}); };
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
      if (this.mounted) this.setState({aiResponse, aiGenerating: false});
    } catch (aiError) {
      if (this.mounted) this.setState({aiError, aiGenerating: false});
    }
  };

  renderSearch() {
    const unavailable = Object.entries(this.state.sourceStates).filter(([, state]) => state.state === "unavailable");
    return h("div", {className: "metadata-360__search-area"},
      h("section", {className: "metadata-360__card metadata-360__hero"},
        h("div", {className: "metadata-360__hero-head"},
          h("div", {className: "metadata-360__hero-copy"},
            h("span", {className: "metadata-360__eyebrow"}, "Salesforce metadata intelligence"),
            h("h1", null, "Metadata 360"),
            h("p", {className: "metadata-360__muted"}, "Find a component, follow its relationships, and understand impact from traceable Salesforce evidence.")),
          h("a", {href: featureLink("dependencies-explorer.html"),
            target: "_blank",
            rel: "noopener noreferrer",
            className: "slds-button slds-button_neutral metadata-360__explorer-link"},
          "Dependencies Explorer", h("span", {"aria-hidden": "true"}, " ↗"))),
        h("div", {className: "metadata-360__search-shell"},
          h("div", {className: "metadata-360__search-heading"},
            h("div", null,
              h("span", {className: "metadata-360__step"}, "Start here"),
              h("h2", null, "Search your Salesforce org")),
            h("span", {className: "metadata-360__live-badge"}, h("span", {"aria-hidden": "true"}), "Live Salesforce data")),
          h("div", {className: "metadata-360__search-grid"},
            h("div", {className: "metadata-360__field"}, h("label", {htmlFor: "metadata-360-type"}, "Component type"),
              h("select", {id: "metadata-360-type",
                value: this.state.type,
                onChange: event => this.setState({type: event.target.value,
                  results: [],
                  resultLimit: 30,
                  searchComplete: false})},
              h("option", {value: "All"}, "All supported types"),
              METADATA_360_TYPES.map(type => h("option", {key: type, value: type}, typeLabel(type))))),
            h("div", {className: "metadata-360__field"}, h("label", {htmlFor: "metadata-360-query"}, "Name or Salesforce ID"),
              h("input", {id: "metadata-360-query",
                type: "search",
                maxLength: 255,
                placeholder: "For example: Account, Account.Industry, MyFlow",
                value: this.state.query,
                onChange: event => this.setState({query: event.target.value, resultLimit: 30}),
                onKeyDown: event => {
                  if (event.key === "Enter") this.search(false);
                  if (event.key === "Escape") this.clearSearch();
                }})),
            h("div", {className: "metadata-360__actions"},
              this.state.query ? h("button", {type: "button",
                className: "slds-button slds-button_neutral",
                disabled: this.state.searching,
                onClick: this.clearSearch}, "Clear") : null,
              h("button", {type: "button",
                className: "slds-button slds-button_brand",
                disabled: !this.state.service || !this.state.query.trim() || this.state.searching,
                onClick: () => this.search(false)}, this.state.searching ? "Searching..." : "Search Salesforce"))),
          h("div", {className: "metadata-360__search-meta"},
            h("p", {className: "metadata-360__help"}, "Search by label, API name, or Salesforce ID. Choose a type for the fastest result."),
            h("span", null, "Enter to search · Esc to clear"))),
        h("div", {className: "metadata-360__trust-row", "aria-label": "Search characteristics"},
          h("span", null, h("strong", null, "Scoped"), " Queries only the source you choose"),
          h("span", null, h("strong", null, "Evidence-first"), " Conclusions link back to Salesforce data"),
          h("span", null, h("strong", null, "Private"), " No server-side extension database")),
        unavailable.length ? h("div", {className: "metadata-360__source-status", role: "status"},
          unavailable.map(([type]) => h("span", {key: type, className: "is-unavailable"}, `${typeLabel(type)} unavailable`))) : null,
        this.state.searchError ? h("div", {className: "metadata-360__notice metadata-360__notice--error", role: "alert"},
          h("strong", null, "Search unavailable. "),
          this.state.searchError.message || "Salesforce could not search the selected source.") : null,
        this.state.results.length ? h("div", {className: "metadata-360__results", role: "listbox", "aria-label": "Metadata search results"},
          this.state.results.map(item => h("button", {key: item.component.key,
            type: "button",
            role: "option",
            className: "metadata-360__result",
            onClick: () => this.choose(item)},
          h("strong", null, item.component.label || item.component.apiName),
          h("small", null, `${typeLabel(item.component.type)} · ${item.component.apiName} · ${item.status}`)))) : null,
        this.state.results.length >= this.state.resultLimit && this.state.resultLimit < 50
          ? h("button", {type: "button",
            className: "slds-button slds-button_neutral metadata-360__more",
            disabled: this.state.searching,
            onClick: () => this.setState({resultLimit: 50}, () => this.search(false))}, "Show up to 20 more results") : null,
        this.state.searchComplete && !this.state.results.length && !this.state.searchError
          ? h("div", {className: "metadata-360__notice"}, "No matching component was returned by the available Salesforce sources. This is not a claim that the component does not exist in an unavailable source.") : null),
      !this.state.profile && this.state.recent.length ? h("section", {className: "metadata-360__card metadata-360__recent"},
        h("div", {className: "metadata-360__section-head"},
          h("div", null, h("h2", null, "Recent components"), h("p", {className: "metadata-360__muted"}, "Continue where you left off in this org."))),
        h("div", {className: "metadata-360__chips"}, this.state.recent.map(item => h("button", {key: item.component.key,
          type: "button",
          className: "metadata-360__chip",
          onClick: () => this.choose(item)},
        h("span", {className: "metadata-360__chip-icon", "aria-hidden": "true"}, typeLabel(item.component.type).charAt(0)),
        h("span", {className: "metadata-360__chip-copy"},
          h("strong", null, item.component.label || item.component.apiName),
          h("small", null, `${typeLabel(item.component.type)} · ${item.component.apiName}`)),
        h("span", {className: "metadata-360__chip-arrow", "aria-hidden": "true"}, "→"))))) : null);
  }

  metric(label, value) {
    return h("div", {className: "metadata-360__metric", key: label}, h("small", null, label), h("strong", null, value ?? "Unavailable"));
  }

  renderOverview() {
    const {profile} = this.state;
    return h("div", null,
      h("div", {className: "metadata-360__statement"}, profile.overview.description),
      h("div", {className: "metadata-360__grid"},
        this.metric("Type", typeLabel(profile.component.type)),
        this.metric("API name", profile.component.apiName),
        this.metric("Salesforce ID", profile.component.id),
        this.metric("Namespace", profile.component.namespace || "Unmanaged / none"),
        this.metric("Status", profile.overview.status),
        this.metric("Parent object", profile.overview.parentObject),
        this.metric("Package", profile.overview.packageState),
        this.metric("Last modified", dateTime(profile.overview.lastModifiedDate)),
        this.metric("Retrieved", dateTime(profile.retrievedAt)),
        this.metric("Data source", profile.item.inventorySource),
        this.metric("Impact", profile.impact.level)));
  }

  renderRelationships(direction) {
    const group = direction === "Dependencies" ? this.state.profile.dependencies : this.state.profile.usedBy;
    const sourceState = this.state.profile.sourceStates[direction === "Dependencies" ? "dependsOn" : "usedBy"];
    if (group.state !== "available") {
      return h("div", {className: "metadata-360__notice metadata-360__notice--error"},
        h("strong", null, `${direction} unavailable. `), "Salesforce did not return this dependency direction. Absence is not inferred.");
    }
    return h("div", null,
      sourceState?.truncated ? h("div", {className: "metadata-360__notice"},
        `Showing a bounded subset. Salesforce returned ${sourceState.count} records for this direction.`) : null,
      group.items.length ? h("ul", {className: "metadata-360__list"}, group.items.map((relationship, index) => {
        const component = direction === "Dependencies" ? relationship.targetComponent : relationship.sourceComponent;
        return h("li", {key: relationship.id || index},
          h("div", {className: "metadata-360__list-info"},
            h("strong", null, component.label || component.apiName),
            h("small", null, `${typeLabel(component.type)} · ${component.apiName} · verified native dependency`)),
          h("button", {type: "button",
            className: "slds-button slds-button_neutral",
            onClick: () => this.selectRelated(component)}, "View component"));
      })) : h("div", {className: "metadata-360__empty"}, h("h3", null, `No ${direction.toLocaleLowerCase()} detected`),
        h("p", null, "This means no record was returned by the available Salesforce dependency index; dynamic, runtime, package, and external references may not be represented.")));
  }

  renderImpact() {
    const {impact, risks} = this.state.profile;
    const {component} = this.state.profile;
    return h("div", null,
      h("div", {className: "metadata-360__statement"},
        h("span", {className: `metadata-360__badge metadata-360__badge--${levelClass(impact.level)}`}, impact.level),
        h("p", null, impact.reason),
        impact.limitation ? h("small", null, impact.limitation) : null),
      h("div", {className: "metadata-360__grid"},
        this.metric("Verified incoming references", impact.confirmedReferences),
        this.metric("Automation references", impact.automationReferences),
        this.metric("Evidence state", impact.level === "Unknown" ? "Incomplete" : "Available")),
      h("p", null,
        h("a", {className: "slds-button slds-button_neutral",
          href: featureLink("impact-analysis.html", {type: component.type, q: component.apiName})}, "Open full Impact Analysis")),
      h("div", {className: "metadata-360__section-head"}, h("h3", null, "Deterministic risk signals")),
      risks.length ? risks.map((risk, index) => h("div", {key: index,
        className: `metadata-360__risk is-${levelClass(risk.level)}`},
      h("strong", null, `${risk.level}: ${risk.title}`), h("p", null, risk.reason),
      risk.evidenceIds?.length ? h("small", null, `Evidence: ${risk.evidenceIds.join(", ")}`) : null))
      : h("div", {className: "metadata-360__notice"}, "No deterministic risk signal was produced from the available evidence. This is not a guarantee of no risk."));
  }

  renderAccess() {
    const {access, accessLoading, profile} = this.state;
    if (accessLoading || !access) return h("div", {className: "metadata-360__empty", role: "status"}, "Loading permission evidence on demand...");
    if (access.state === "unsupported") {
      return h("div", {className: "metadata-360__empty"},
        h("h3", null, "Access analysis is not supported for this component type"), h("p", null, access.reason),
        h("a", {className: "slds-button slds-button_neutral",
          target: "_blank",
          rel: "noopener noreferrer",
          href: featureLink("permission-analysis.html")}, "Open Permission Analysis"));
    }
    if (access.state === "unavailable") {
      return h("div", {className: "metadata-360__notice metadata-360__notice--error"},
        h("strong", null, "Permission evidence unavailable. "), access.reason);
    }
    const summary = access.report?.summary || {};
    return h("div", null,
      h("div", {className: "metadata-360__notice"}, h("strong", null, "Grant evidence only. "),
        "Not detected does not mean denied, and Salesforce sharing/record access is outside this component-level view."),
      h("div", {className: "metadata-360__grid"}, Object.entries(summary).slice(0, 12).map(([label, value]) => this.metric(label, value))),
      h("a", {className: "slds-button slds-button_neutral",
        target: "_blank",
        rel: "noopener noreferrer",
        href: featureLink("permission-analysis.html", {mode: profile.component.type, q: profile.component.apiName})}, "Investigate in Permission Analysis"));
  }

  renderUsage() {
    const {usage, usageLoading} = this.state;
    if (usageLoading || !usage) return h("div", {className: "metadata-360__empty", role: "status"}, "Loading usage evidence on demand...");
    if (usage.state === "unsupported") {
      return h("div", {className: "metadata-360__empty"},
        h("h3", null, "Usage classification is not supported for this component type"), h("p", null, usage.reason),
        h("a", {className: "slds-button slds-button_neutral",
          target: "_blank",
          rel: "noopener noreferrer",
          href: featureLink("likely-unused.html")}, "Open Likely Unused Metadata"));
    }
    return h("div", null,
      h("div", {className: `metadata-360__statement ${usage.state === "unavailable" ? "metadata-360__notice--error" : ""}`},
        h("span", {className: "metadata-360__badge"}, usage.classification || "Unknown"),
        h("p", null, usage.reason), usage.confidence ? h("small", null, `Confidence: ${usage.confidence}`) : null),
      h("div", {className: "metadata-360__notice"}, "No usage classification authorizes deletion. Runtime and external usage may be unavailable."),
      h("a", {className: "slds-button slds-button_neutral",
        target: "_blank",
        rel: "noopener noreferrer",
        href: featureLink("likely-unused.html")}, "Investigate in Likely Unused Metadata"));
  }

  renderEvidence() {
    const {profile} = this.state;
    return h("div", null,
      h("div", {className: "metadata-360__notice"}, `${profile.evidence.length} bounded evidence record${profile.evidence.length === 1 ? "" : "s"}. Raw bodies, credentials, cookies, and Salesforce session values are not stored here.`),
      profile.evidence.map((evidence, index) => h("article", {key: evidence.id || index, className: "metadata-360__evidence"},
        h("strong", null, evidence.source || evidence.sourceType),
        h("code", null, evidence.id),
        h("small", null, `${evidence.sourceType} · confidence ${evidence.confidence || "unrated"} · ${dateTime(evidence.retrievedAt)}`),
        evidence.limitations?.length ? h("p", null, evidence.limitations.join(" ")) : null)),
      h("h3", null, "Known limitations"),
      h("ul", null, profile.limitations.map((item, index) => h("li", {key: index}, item))));
  }

  renderPanel() {
    switch (this.state.tab) {
      case "Dependencies": return this.renderRelationships("Dependencies");
      case "Used By": return this.renderRelationships("Used By");
      case "Impact": return this.renderImpact();
      case "Access": return this.renderAccess();
      case "Usage": return this.renderUsage();
      case "Evidence": return this.renderEvidence();
      default: return this.renderOverview();
    }
  }

  renderProfile() {
    const {profile} = this.state;
    if (!profile) return null;
    const link = setupLink(profile.item);
    return h("section", {className: "metadata-360__card"},
      h("div", {className: "metadata-360__profile-head"},
        h("div", {className: "metadata-360__identity"}, h("span", {className: "metadata-360__eyebrow"}, "Selected component"),
          h("h2", null, profile.component.label || profile.component.apiName),
          h("p", null, profile.component.apiName),
          h("div", {className: "metadata-360__badges"},
            h("span", {className: "metadata-360__badge"}, typeLabel(profile.component.type)),
            h("span", {className: "metadata-360__badge"}, profile.overview.status),
            h("span", {className: `metadata-360__badge metadata-360__badge--${levelClass(profile.impact.level)}`}, `Impact ${profile.impact.level}`))),
        h("div", {className: "metadata-360__actions"},
          h("button", {type: "button",
            className: "slds-button slds-button_brand",
            disabled: this.state.profileLoading,
            onClick: () => this.loadProfile(true)}, "Refresh"),
          h("button", {type: "button", className: "slds-button slds-button_neutral", onClick: this.openAI}, "Explain Component"),
          link ? h("a", {className: "slds-button slds-button_neutral",
            href: link,
            target: "_blank",
            rel: "noopener noreferrer"}, "Open in Salesforce") : null)),
      h("div", {className: "metadata-360__profile-summary", "aria-label": "Component summary"},
        h("div", null, h("small", null, "Dependencies"),
          h("strong", null, profile.dependencies.state === "available" ? profile.dependencies.items.length : "Unavailable")),
        h("div", null, h("small", null, "Used by"),
          h("strong", null, profile.usedBy.state === "available" ? profile.usedBy.items.length : "Unavailable")),
        h("div", null, h("small", null, "Impact"), h("strong", null, profile.impact.level)),
        h("div", null, h("small", null, "Evidence"), h("strong", null, profile.evidence.length))),
      h("nav", {className: "metadata-360__tabs", role: "tablist", "aria-label": "Component intelligence"},
        TABS.map(tab => h("button", {key: tab,
          type: "button",
          role: "tab",
          className: "metadata-360__tab",
          "aria-selected": this.state.tab === tab,
          onClick: () => this.setTab(tab)}, tab))),
      h("div", {className: "metadata-360__panel", role: "tabpanel"}, this.renderPanel()),
      h("div", {className: "metadata-360__footer"},
        `${profile.cacheState === "fresh" ? "Fresh local page cache" : "Live Salesforce"} · Retrieved ${dateTime(profile.retrievedAt)} · No server-side extension database`));
  }

  render() {
    const busy = Number(this.state.searching) + Number(this.state.profileLoading) + Number(this.state.accessLoading)
      + Number(this.state.usageLoading) + Number(this.state.userInfoLoading);
    return h("main", {className: "metadata-360"},
      h(PageHeader, {pageTitle: "Metadata 360",
        orgName,
        sfLink: sfHost ? `https://${sfHost}` : "#",
        sfHost,
        spinnerCount: busy,
        ...this.userProps()}),
      h("div", {className: "metadata-360__page"},
        this.renderSearch(),
        this.state.refreshError ? h("div", {className: "metadata-360__notice metadata-360__notice--error"},
          h("strong", null, "Refresh failed; the prior profile remains visible. "), this.state.refreshError.message) : null,
        this.state.profileError ? h("section", {className: "metadata-360__card metadata-360__empty"},
          h("h2", null, "Unable to load Metadata 360 data"),
          h("p", null, this.state.profileError.message || "A Salesforce source could not be read."),
          h("details", null, h("summary", null, "Technical details"), h("pre", null, toDebugString(this.state.profileError))),
          this.state.selected ? h("button", {type: "button",
            className: "slds-button slds-button_brand",
            onClick: () => this.loadProfile(false)}, "Retry") : null) : null,
        this.state.profileLoading && !this.state.profile && !this.state.profileError
          ? h("section", {className: "metadata-360__card metadata-360__empty", role: "status"}, "Loading selected component evidence...") : null,
        this.renderProfile(),
        !this.state.profile && !this.state.profileLoading && !this.state.profileError ? h("section", {className: "metadata-360__card metadata-360__empty metadata-360__welcome"},
          h("div", {className: "metadata-360__welcome-intro"},
            h("div", {className: "metadata-360__orbit", "aria-hidden": "true"},
              h("span", {className: "metadata-360__orbit-core"}, "360"),
              h("span", {className: "metadata-360__orbit-node metadata-360__orbit-node--one"}),
              h("span", {className: "metadata-360__orbit-node metadata-360__orbit-node--two"}),
              h("span", {className: "metadata-360__orbit-node metadata-360__orbit-node--three"})),
            h("div", null,
              h("span", {className: "metadata-360__eyebrow"}, "One component. Complete context."),
              h("h2", null, "Choose a component to begin"),
              h("p", null, "Search above to build an evidence-backed view of a component without downloading your entire org."))),
          h("div", {className: "metadata-360__capabilities"},
            h("article", null, h("span", {className: "metadata-360__capability-number"}, "01"),
              h("h3", null, "Understand"), h("p", null, "See identity, type, status, package, namespace, and other key details.")),
            h("article", null, h("span", {className: "metadata-360__capability-number"}, "02"),
              h("h3", null, "Trace"), h("p", null, "Follow verified dependencies and discover which components reference it.")),
            h("article", null, h("span", {className: "metadata-360__capability-number"}, "03"),
              h("h3", null, "Decide"), h("p", null, "Review impact, access, usage signals, limitations, and source evidence."))),
          h("details", {className: "metadata-360__scope"}, h("summary", null, "View supported and unsupported scope"),
            h("div", null,
              h("p", null, h("strong", null, "Supported: "), METADATA_360_TYPES.map(typeLabel).join(", "), "."),
              h("p", null, h("strong", null, "Not supported here: "), Object.entries(METADATA_360_UNSUPPORTED_TYPES).map(([type, reason]) => `${type} (${reason})`).join(" "))))) : null),
      h(ContextualAiPanel, {open: this.state.aiOpen,
        context: this.state.aiContext,
        question: this.state.aiQuestion,
        onQuestionChange: aiQuestion => this.setState({aiQuestion}),
        onExplain: this.explainAI,
        onCancel: this.cancelAI,
        onClose: this.closeAI,
        onViewEvidence: () => this.setState({aiOpen: false, tab: "Evidence"}),
        response: this.state.aiResponse,
        error: this.state.aiError,
        generating: this.state.aiGenerating,
        providerName: this.aiProvider?.name,
        settingsUrl: contextualAIOptionsUrl(sfHost)}));
  }
}


initButton(sfHost, true);
ReactDOM.render(h(App), document.getElementById("root"));
