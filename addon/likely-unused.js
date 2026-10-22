/* global React ReactDOM initButton */
import {sfConn, apiVersion} from "./inspector.js";
import {
  SalesforceCapabilityLayer, UnusedMetadataService, UNUSED_MODES,
  UNUSED_CLASSIFICATIONS, UNUSED_SUPPORTED_TYPES,
  CacheStore, MemoryStorage, NativeIDBStore, IntelligenceRepository,
  DEFAULT_INTELLIGENCE_STORES, toDebugString
} from "./shared/index.js";
import {PageHeader} from "./components/PageHeader.js";
import {Spinner} from "./components/Spinner.js";
import {UserInfoModel} from "./utils.js";

const h = React.createElement;
const params = new URLSearchParams(location.search);
const sfHost = params.get("host");
const orgName = sfHost?.split(".")[0]?.toUpperCase() || "";
const PAGE_SIZE = 200;
/** The classification filter's two groupings: what has no evidence of use (the default), and everything analyzed. */
const UNUSED_VIEW = "Unused candidates";
const ALL_VIEW = "All analyzed";
// ?view=all opens every analyzed component; otherwise the page opens on the unused candidates.
const initialClassification = params.get("view") === "all" ? ALL_VIEW : UNUSED_VIEW;

function cssValue(value) { return String(value || "").replaceAll(" ", "-"); }
function normalized(value) { return String(value || "").normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase(); }
function displayType(type) { return String(type || "").replace(/([a-z])([A-Z])/g, "$1 $2"); }
function evidenceTitle(item) {
  if (item.payload?.direction === "usedBy") return `${item.payload.sourceType}: ${item.payload.source}`;
  return item.sourceType === "aggregate" ? item.source : displayType(item.sourceType);
}

function resultSearchText(result) {
  const component = result.candidate.component;
  return normalized([component.label, component.apiName, component.qualifiedName, component.type,
    result.classification, result.confidence].join(" "));
}

function impactAnalysisLink(candidate) {
  const component = candidate.component;
  const args = new URLSearchParams({host: sfHost || "", type: component.type,
    q: component.apiName || component.qualifiedName || component.id || ""});
  return `impact-analysis.html?${args}`;
}

class App extends React.Component {
  constructor(props) {
    super(props);
    this.state = {
      service: null,
      report: null,
      selectedKey: null,
      loading: true,
      deepLoading: false,
      error: null,
      refreshError: null,
      progress: null,
      mode: UNUSED_MODES.QUICK,
      type: "All",
      status: "All",
      classification: initialClassification,
      confidence: "All",
      search: "",
      searchOpen: false,
      searchActiveIndex: -1,
      shown: PAGE_SIZE,
      userInfoLoading: false
    };
    this.userInfoModel = null;
    this.controller = null;
    this.mounted = false;
  }

  componentDidMount() { this.mounted = true; this.initialize(); }
  componentWillUnmount() { this.mounted = false; this.controller?.abort(); }

  trackUserInfo = promise => {
    if (this.mounted) this.setState({userInfoLoading: true});
    Promise.resolve(promise).catch(() => null).then(() => this.mounted && this.setState({userInfoLoading: false}));
  };

  userProps() {
    if (!this.userInfoModel) return {userInitials: "", userFullName: "", userName: ""};
    const props = this.userInfoModel.getProps();
    return props.userError ? {...props, userFullName: "", userName: "", userError: "User information unavailable", userErrorDescription: ""} : props;
  }

  async initialize() {
    try {
      const capabilities = new SalesforceCapabilityLayer({sfConn, apiVersion});
      await capabilities.getSession(sfHost);
      if (!this.mounted) return;
      this.userInfoModel = new UserInfoModel(this.trackUserInfo);
      let repository = null;
      try {
        const store = new NativeIDBStore({name: "sfir_intelligence", version: 1, stores: DEFAULT_INTELLIGENCE_STORES});
        repository = await new IntelligenceRepository({store}).open();
      } catch (error) {
        console.warn("Likely Unused local history is unavailable", error);
      }
      const service = new UnusedMetadataService({
        capabilities,
        orgId: sfHost,
        cacheStore: new CacheStore({backend: new MemoryStorage()}),
        repository
      });
      this.setState({service}, () => this.runScan(false));
    } catch (error) {
      if (this.mounted) this.setState({loading: false, error});
    }
  }

  runScan = async (forceRefresh = false) => {
    const {service, mode, report} = this.state;
    if (!service) return;
    this.controller?.abort();
    this.controller = new AbortController();
    this.setState({loading: true, error: report ? null : this.state.error, refreshError: null, progress: null});
    try {
      const next = await service.scan({
        mode,
        forceRefresh,
        signal: this.controller.signal,
        onProgress: progress => this.mounted && this.setState({progress})
      });
      if (!this.mounted) return;
      const selectedKey = next.results.some(item => item.componentKey === this.state.selectedKey)
        ? this.state.selectedKey : null;
      this.setState({report: next,
        selectedKey,
        loading: false,
        error: null,
        refreshError: next.refreshError || null,
        progress: null,
        shown: PAGE_SIZE});
    } catch (error) {
      if (!this.mounted) return;
      if (error?.category === "cancelled") this.setState({loading: false, progress: null});
      else if (report) this.setState({loading: false, refreshError: error, progress: null});
      else this.setState({loading: false, error, progress: null});
    }
  };

  selected() {
    return this.state.report?.results.find(item => item.componentKey === this.state.selectedKey) || null;
  }

  deepAnalyze = async () => {
    const selected = this.selected();
    if (!selected) return;
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    this.setState({deepLoading: true, refreshError: null, progress: null});
    try {
      const deep = await this.state.service.deepAnalyze(selected, {
        signal: controller.signal,
        onProgress: progress => this.mounted && this.controller === controller && this.setState({progress})
      });
      if (!this.mounted || this.controller !== controller) return;
      const results = this.state.report.results.map(item => item.componentKey === deep.componentKey ? deep : item);
      this.setState({report: {...this.state.report, results}, deepLoading: false, progress: null});
    } catch (error) {
      if (!this.mounted || this.controller !== controller) return;
      const refreshError = error?.category === "cancelled" ? null : error;
      this.setState({deepLoading: false, refreshError, progress: null});
    }
  };

  selectCandidate = (result, nextState = {}) => {
    const alreadyLoading = this.state.selectedKey === result.componentKey && this.state.deepLoading;
    this.setState({...nextState, selectedKey: result.componentKey}, () => {
      const selected = this.selected();
      if (!alreadyLoading && selected?.componentKey === result.componentKey && selected.mode !== UNUSED_MODES.DEEP) {
        this.deepAnalyze();
      }
    });
  };

  filteredResults() {
    const {report, type, status, classification, confidence, search} = this.state;
    return (report?.results || []).filter(result => {
      if (type !== "All" && result.candidate.component.type !== type) return false;
      if (status !== "All" && result.candidate.status !== status) return false;
      if (classification === "Used"
        && ![UNUSED_CLASSIFICATIONS.REFERENCED, UNUSED_CLASSIFICATIONS.LIKELY_USED].includes(result.classification)) return false;
      if (classification === "Unused"
        && ![UNUSED_CLASSIFICATIONS.POSSIBLY_UNUSED, UNUSED_CLASSIFICATIONS.LIKELY_UNUSED].includes(result.classification)) return false;
      if (confidence !== "All" && result.confidence !== confidence) return false;
      return !normalized(search) || resultSearchText(result).includes(normalized(search));
    });
  }

  applySearch = event => {
    event?.preventDefault();
    this.setState({
      selectedKey: null,
      searchOpen: Boolean(normalized(this.state.search)),
      searchActiveIndex: -1,
      shown: PAGE_SIZE
    });
  };

  searchSuggestions() {
    return normalized(this.state.search) ? this.filteredResults().slice(0, 10) : [];
  }

  selectSearchSuggestion = result => {
    const component = result.candidate.component;
    this.selectCandidate(result, {
      search: component.qualifiedName || component.apiName || component.label,
      searchOpen: false,
      searchActiveIndex: -1,
      shown: PAGE_SIZE
    });
  };

  handleSearchKeyDown = event => {
    const suggestions = this.searchSuggestions();
    if (event.key === "ArrowDown" && suggestions.length) {
      event.preventDefault();
      this.setState({
        searchOpen: true,
        searchActiveIndex: Math.min(this.state.searchActiveIndex + 1, suggestions.length - 1)
      });
    } else if (event.key === "ArrowUp" && suggestions.length) {
      event.preventDefault();
      this.setState({
        searchOpen: true,
        searchActiveIndex: Math.max(this.state.searchActiveIndex - 1, 0)
      });
    } else if (event.key === "Enter" && this.state.searchOpen && this.state.searchActiveIndex >= 0) {
      event.preventDefault();
      this.selectSearchSuggestion(suggestions[this.state.searchActiveIndex]);
    } else if (event.key === "Escape") {
      event.preventDefault();
      this.setState({searchOpen: false, searchActiveIndex: -1});
    }
  };

  renderProgress() {
    const progress = this.state.progress;
    const {loading, deepLoading} = this.state;
    if (!progress && !loading && !deepLoading) return null;
    const percent = progress?.total ? Math.min(100, Math.round(progress.completed / progress.total * 100)) : 0;
    return h("div", {className: "likely-unused__progress", role: "status", "aria-live": "polite"},
      h(Spinner, {size: "x-small", type: "brand", text: "Loading metadata analysis", className: "slds-spinner_inline"}),
      h("span", null, progress
        ? `${progress.stage === "inventory" ? "Loading metadata inventories" : progress.stage === "deep" ? "Deep analysis" : progress.stage === "persist" ? "Saving local analysis" : "Analyzing"}: ${progress.completed} / ${progress.total}${progress.candidates != null ? ` · ${progress.candidates} components discovered` : ""}`
        : (deepLoading ? "Analyzing selected metadata..." : "Loading metadata...")),
      progress ? h("div", {className: "likely-unused__progress-track"}, h("div", {className: "likely-unused__progress-bar", style: {width: `${percent}%`}})) : null
    );
  }

  /** Filters that offer only what this scan found, each with its count; Status only when it tells components apart. */
  renderFilters() {
    const field = (label, control) => h("div", {className: "likely-unused__field"}, h("label", null, label), control);
    const select = (value, values, onChange) => h("select", {value, onChange}, values.map(item => h("option", {key: item, value: item}, displayType(item))));
    const setFilter = key => event => this.setState({[key]: event.target.value,
      selectedKey: null,
      searchOpen: false,
      searchActiveIndex: -1,
      shown: PAGE_SIZE});
    const statuses = [...new Set((this.state.report?.results || []).map(item => item.candidate.status))]
      .filter(status => normalized(status) !== "unavailable")
      .sort();
    const suggestions = this.searchSuggestions();
    const suggestionListId = "likely-unused-search-suggestions";
    return h("section", {className: "likely-unused__card likely-unused__filters", "aria-label": "Analysis filters"},
      field("Type", select(this.state.type, ["All", ...UNUSED_SUPPORTED_TYPES], setFilter("type"))),
      field("Status", select(this.state.status, ["All", ...statuses], setFilter("status"))),
      field("Classification", select(this.state.classification, ["All", "Used", "Unused"], setFilter("classification"))),
      field("Confidence", select(this.state.confidence, ["All", "high", "medium", "low"], setFilter("confidence"))),
      field("Evidence", select(this.state.evidence, ["All", "Referenced", "No detected references", "Missing source"], setFilter("evidence"))),
      field("Search", h("form", {className: "likely-unused__search-controls", onSubmit: this.applySearch},
        h("div", {className: "likely-unused__search-input"},
          h("input", {type: "search", value: this.state.search, placeholder: "Search metadata...",
            role: "combobox",
            "aria-autocomplete": "list",
            "aria-expanded": this.state.searchOpen,
            "aria-controls": suggestionListId,
            "aria-activedescendant": this.state.searchActiveIndex >= 0
              ? `likely-unused-search-option-${this.state.searchActiveIndex}` : undefined,
            onFocus: () => {
              if (normalized(this.state.search)) this.setState({searchOpen: true});
            },
            onBlur: () => this.setState({searchOpen: false, searchActiveIndex: -1}),
            onKeyDown: this.handleSearchKeyDown,
            onChange: event => this.setState({search: event.target.value,
              selectedKey: null,
              searchOpen: Boolean(normalized(event.target.value)),
              searchActiveIndex: -1,
              shown: PAGE_SIZE})}),
          this.state.searchOpen ? h("div", {id: suggestionListId,
            className: "likely-unused__suggestions",
            role: "listbox",
            "aria-label": "Metadata suggestions"},
          suggestions.length ? suggestions.map((result, index) => {
            const component = result.candidate.component;
            const label = component.label || component.apiName || component.qualifiedName;
            const apiName = component.apiName || component.qualifiedName;
            return h("button", {type: "button",
              id: `likely-unused-search-option-${index}`,
              key: result.componentKey,
              className: `likely-unused__suggestion ${index === this.state.searchActiveIndex ? "is-active" : ""}`,
              role: "option",
              "aria-selected": index === this.state.searchActiveIndex,
              onMouseDown: event => event.preventDefault(),
              onMouseEnter: () => this.setState({searchActiveIndex: index}),
              onClick: () => this.selectSearchSuggestion(result)},
            h("strong", null, label),
            h("span", null, [apiName && apiName !== label ? apiName : null, displayType(component.type)].filter(Boolean).join(" · ")));
          }) : h("div", {className: "likely-unused__suggestion-empty"}, "Not Found")) : null),
        h("button", {type: "submit", className: "likely-unused__icon-button", title: "Find metadata", "aria-label": "Find metadata"},
          h("svg", {className: "slds-icon slds-icon_x-small", "aria-hidden": "true"}, h("use", {xlinkHref: "symbols.svg#search"}))),
        h("button", {type: "button", className: "likely-unused__icon-button", title: "Refresh data", "aria-label": "Refresh data", disabled: this.state.loading, onClick: () => this.runScan(true)},
          h("svg", {className: "slds-icon slds-icon_x-small", "aria-hidden": "true"}, h("use", {xlinkHref: "symbols.svg#refresh"})))))
    );
  }

  renderSourceStatus() {
    const report = this.state.report;
    const filtered = this.filteredResults();
    const states = UNUSED_SUPPORTED_TYPES.map(type => {
      const source = report.sourceStates?.[type] || {state: "unavailable"};
      return {...source, type, count: filtered.filter(result => result.candidate.component.type === type).length};
    });
    const nativeDependencies = filtered.reduce((total, result) => total + (result.evidenceCounts?.nativeDependencies || 0), 0);
    return h("section", {className: "likely-unused__card likely-unused__source-status", "aria-label": "Metadata insights"},
      h("h2", null, "Meta-Data Insights"),
      h("div", {className: "likely-unused__source-grid"},
        h("div", {className: "likely-unused__source-item"},
          h("strong", null, "Total Metadata"),
          h("span", null, `${filtered.length} discovered`)),
        states.map(item => h("div", {className: "likely-unused__source-item", key: item.type},
          h("strong", null, displayType(item.type)),
          h("span", null, item.state === "available" ? `${item.count} discovered` : "Unavailable"),
          item.error ? h("small", null, item.error.message) : null)),
        h("div", {className: "likely-unused__source-item"},
          h("strong", null, "Native Dependencies"),
          h("span", null, report.dependencyState?.state === "available"
            ? `${nativeDependencies} relationships` : "Unavailable"),
          report.dependencyState?.error ? h("small", null, report.dependencyState.error.message) : null))
    );
  }

  renderList() {
    const filtered = this.filteredResults();
    const visible = filtered.slice(0, this.state.shown);
    return h("div", {className: "likely-unused__list"},
      h("div", {className: "likely-unused__list-header"}, h("h2", null, "Candidates")),
      h("div", {className: "likely-unused__results"}, visible.length ? visible.map(result => {
        const component = result.candidate.component;
        const label = component.label || component.apiName || component.qualifiedName;
        const apiName = component.apiName || component.qualifiedName;
        return h("button", {type: "button",
          key: result.componentKey,
          className: `likely-unused__result ${this.state.selectedKey === result.componentKey ? "is-selected" : ""}`,
          onClick: () => this.selectCandidate(result)},
        h("span", {className: "likely-unused__result-name"}, h("strong", null, label),
          h("span", null, [apiName && apiName !== label ? apiName : null, displayType(component.type)].filter(Boolean).join(" · "))),
        h("span", {className: "likely-unused__result-meta"},
          h("span", {className: `likely-unused__badge likely-unused__badge--${cssValue(result.classification)}`}, result.classification),
          h("small", null, `${displayType(result.confidence)} confidence`)));
      }) : h("div", {className: "likely-unused__empty"}, this.state.search.trim()
        ? "Not Found"
        : this.state.classification === UNUSED_VIEW
          ? "No component is without evidence of use in this scan. Choose “All analyzed” to see every component."
          : "No candidates match the current filters.")),
      filtered.length > visible.length ? h("div", {className: "likely-unused__footer-note"},
        h("button", {type: "button", className: "slds-button slds-button_neutral", onClick: () => this.setState({shown: this.state.shown + PAGE_SIZE})}, `Show more (${filtered.length - visible.length} remaining)`)) : null
    );
  }

  renderDetail() {
    const result = this.selected();
    if (!result) return h("div", {className: "likely-unused__detail likely-unused__empty"}, "Select a candidate to inspect its evidence.");
    const candidate = result.candidate;
    const component = candidate.component;
    const label = component.label || component.apiName || component.qualifiedName;
    const apiName = component.apiName || component.qualifiedName;
    const availableEvidence = result.evidence.filter(item => item.sourceType !== "aggregate"
      || item.payload?.incomingReferences
      || item.payload?.available === false
      || item.payload?.definitionInspected
      || item.source?.startsWith("Salesforce inventory:"));
    const seenSources = new Set();
    const evidence = [];
    availableEvidence.forEach(item => {
      const source = String(item.source || "Unavailable").trim().toLowerCase();
      if (item.sourceType === "aggregate" && seenSources.has(source)) return;
      const title = evidenceTitle(item);
      evidence.push({...item, showSource: !seenSources.has(source) && title !== item.source});
      seenSources.add(source);
    });
    const confidence = displayType(result.confidence);
    const confidenceLabel = confidence ? `${confidence[0].toUpperCase()}${confidence.slice(1)}` : "Unknown";
    const counts = result.evidenceCounts || {};
    const evidenceSummary = `${counts.flowReferences || 0} ${counts.flowReferences === 1 ? "flow" : "flows"}, ${counts.apexReferences || 0} Apex, ${counts.validationReferences || 0} validation ${counts.validationReferences === 1 ? "rule" : "rules"}, ${counts.layoutReferences || 0} ${counts.layoutReferences === 1 ? "layout" : "layouts"}`;
    return h("aside", {className: "likely-unused__detail", "aria-label": "Candidate details"},
      h("div", {className: "likely-unused__detail-heading"},
        h("div", null, h("h2", null, label), apiName && apiName !== label ? h("div", {className: "likely-unused__identity"}, apiName) : null),
        h("span", {className: `likely-unused__badge likely-unused__badge--${cssValue(result.classification)}`}, result.classification)),
      h("section", {className: "likely-unused__section likely-unused__impact", "aria-busy": this.state.deepLoading},
        h("div", {className: "likely-unused__impact-heading"},
          h("h3", null, "Impact"),
          h("a", {className: "slds-button slds-button_neutral likely-unused__impact-action",
            href: impactAnalysisLink(candidate), target: "_blank", rel: "noopener noreferrer"},
          h("svg", {className: "slds-button__icon slds-button__icon_left", "aria-hidden": "true"},
            h("use", {xlinkHref: "symbols.svg#link"})),
          "Analyze Impact")),
        h("div", {className: "likely-unused__impact-grid"}, [
          ["Used by", result.impact.usedBy.length],
          ["Depends on", result.impact.dependsOn.length]
        ].map(([label, count]) => h("div", {className: "likely-unused__impact-metric", key: label},
          h("span", null, label), h("strong", null, count)))),
        this.state.deepLoading
          ? h("p", {className: "likely-unused__impact-note likely-unused__busy", role: "status"},
            h(Spinner, {size: "x-small", type: "brand", text: "Updating impact analysis", className: "slds-spinner_inline"}),
            "Updating analysis...")
          : null),
      h("p", {className: "likely-unused__detail-summary"}, `${displayType(component.type)} | ${confidenceLabel} confidence`),
      h("section", {className: "likely-unused__section"}, h("h3", null, "Evidence"),
        h("p", {className: "likely-unused__evidence-summary"}, evidenceSummary),
        h("ul", {className: "likely-unused__evidence"}, evidence.length ? evidence.map(item => h("li", {key: item.id},
          h("strong", {className: "likely-unused__evidence-title"}, evidenceTitle(item)),
          item.showSource ? h("small", null, `Source: ${item.source || "Unavailable"}`) : null))
          : h("li", null, "No positive references were detected in the evaluated sources."))),
      h("section", {className: "likely-unused__section"}, h("h3", null, "Unknown / Missing Evidence"),
        h("p", {className: "likely-unused__missing-note"}, "Not checked: runtime usage, external integrations."))
    );
  }

  render() {
    const {loading, deepLoading, error, refreshError, report, userInfoLoading} = this.state;
    return h("main", {className: "likely-unused"},
      h(PageHeader, {pageTitle: "Likely Unused Metadata",
        orgName,
        sfLink: sfHost ? `https://${sfHost}` : "#",
        sfHost,
        spinnerCount: Number(loading) + Number(deepLoading) + Number(userInfoLoading),
        ...this.userProps()}),
      h("div", {className: "likely-unused__page"},
        refreshError ? h("div", {className: "likely-unused__card likely-unused__notice likely-unused__notice--error"},
          h("strong", null, "Refresh failed; the previous successful analysis is preserved. "), refreshError.message) : null,
        error ? h("section", {className: "likely-unused__card likely-unused__empty"}, h("h2", null, "Unable to analyze metadata"),
          h("p", null, error.message || "Salesforce did not return metadata inventories."),
          h("details", null, h("summary", null, "Technical details"), h("pre", null, toDebugString(error))),
          h("button", {type: "button", className: "slds-button slds-button_brand", onClick: () => this.runScan(false)}, "Retry")) : null,
        report ? this.renderProgress() : null,
        report ? [this.renderFilters(), this.renderSourceStatus(),
          h("section", {className: `likely-unused__card likely-unused__workspace ${this.selected() ? "" : "likely-unused__workspace--list-only"}`, key: "workspace"},
            this.renderList(), this.selected() ? this.renderDetail() : null)] : null,
        loading && !report && !error ? h("div", {className: "likely-unused__loading"},
          h(Spinner, {size: "large", type: "brand", text: "Loading metadata"})) : null)
    );
  }
}

initButton(sfHost, true);
// eslint-disable-next-line react/no-deprecated -- this extension bundles React 15.
ReactDOM.render(h(App), document.getElementById("root"));
