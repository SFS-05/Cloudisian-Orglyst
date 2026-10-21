/* global React ReactDOM initButton */
import {sfConn, apiVersion} from "./inspector.js";
import {
  SalesforceCapabilityLayer, UnusedMetadataService, UNUSED_MODES,
  UNUSED_CLASSIFICATIONS, UNUSED_SUPPORTED_TYPES, summarizeUnusedResults,
  CacheStore, MemoryStorage, NativeIDBStore, IntelligenceRepository,
  DEFAULT_INTELLIGENCE_STORES, toDebugString, buildLikelyUnusedAIContext,
  buildAIRequestEnvelope
} from "./shared/index.js";
import {PageHeader} from "./components/PageHeader.js";
import {copyToClipboard, UserInfoModel} from "./utils.js";
import ContextualAiPanel from "./components/ContextualAiPanel.js";
import {createContextualAIProvider, contextualAIOptionsUrl} from "./contextual-ai.js";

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
function dateTime(value) { return value ? new Date(value).toLocaleString() : "Unavailable"; }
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

function salesforceLink(candidate) {
  if (!sfHost) return null;
  const base = `https://${sfHost}`;
  const id = candidate.component.id;
  const type = candidate.component.type;
  if (type === "Flow") return `${base}/lightning/setup/Flows/home`;
  if (type === "CustomObject") {
    return `${base}/lightning/setup/ObjectManager/${encodeURIComponent(candidate.component.qualifiedName)}/Details/view`;
  }
  if (type === "ApexClass" && id) return `${base}/lightning/setup/ApexClasses/page?address=${encodeURIComponent(`/${id}`)}`;
  if (type === "ApexTrigger" && id) return `${base}/lightning/setup/ApexTriggers/page?address=${encodeURIComponent(`/${id}`)}`;
  if (type === "CustomField") {
    const object = candidate.parentObject;
    return object && id ? `${base}/lightning/setup/ObjectManager/${encodeURIComponent(object)}/FieldsAndRelationships/${id}/view`
      : `${base}/lightning/setup/ObjectManager/home`;
  }
  if (type === "ValidationRule") {
    return candidate.parentObject ? `${base}/lightning/setup/ObjectManager/${encodeURIComponent(candidate.parentObject)}/ValidationRules/view`
      : `${base}/lightning/setup/ObjectManager/home`;
  }
  if (type === "Layout") {
    return candidate.parentObject ? `${base}/lightning/setup/ObjectManager/${encodeURIComponent(candidate.parentObject)}/PageLayouts/view`
      : `${base}/lightning/setup/ObjectManager/home`;
  }
  return null;
}

/** The component's own Metadata 360 page: objects and fields by API name, the others by their Id. */
function metadata360Link(candidate) {
  const component = candidate.component;
  const byName = component.type === "CustomObject" || component.type === "CustomField" || !component.id;
  const args = new URLSearchParams({host: sfHost || "", type: component.type, q: byName ? component.apiName : component.id});
  return `metadata-360.html?${args}`;
}

function isUnusedCandidate(result) {
  return result.classification === UNUSED_CLASSIFICATIONS.LIKELY_UNUSED || result.classification === UNUSED_CLASSIFICATIONS.POSSIBLY_UNUSED;
}

/** Each value with how many results have it, in the order given; values no result has are left out. */
function presentValues(results, valueOf, order = null) {
  const counts = new Map();
  for (const result of results) counts.set(valueOf(result), (counts.get(valueOf(result)) || 0) + 1);
  const values = order ? order.filter(value => counts.has(value)) : [...counts.keys()].sort();
  return values.map(value => [value, counts.get(value)]);
}

function dependenciesLink(candidate) {
  const args = new URLSearchParams({host: sfHost || "", metadataType: candidate.component.type});
  if (candidate.component.id) args.set("metadataItemId", candidate.component.id);
  return `dependencies-explorer.html?${args}`;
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
      shown: PAGE_SIZE,
      userInfoLoading: false,
      copyState: "",
      aiOpen: false,
      aiContext: null,
      aiQuestion: "",
      aiResponse: null,
      aiError: null,
      aiGenerating: false
    };
    this.userInfoModel = null;
    this.aiProvider = null;
    this.aiController = null;
    this.controller = null;
    this.mounted = false;
  }

  componentDidMount() { this.mounted = true; this.initialize(); }
  componentWillUnmount() { this.mounted = false; this.controller?.abort(); this.aiController?.abort(); }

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
      this.aiProvider = createContextualAIProvider(sfHost);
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
        ? this.state.selectedKey : next.results[0]?.componentKey || null;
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

  setMode = mode => this.setState({mode}, () => this.runScan(false));

  selected() {
    return this.state.report?.results.find(item => item.componentKey === this.state.selectedKey) || null;
  }

  deepAnalyze = async () => {
    const selected = this.selected();
    if (!selected) return;
    this.controller?.abort();
    this.controller = new AbortController();
    this.setState({deepLoading: true, refreshError: null, progress: null});
    try {
      const deep = await this.state.service.deepAnalyze(selected, {
        signal: this.controller.signal,
        onProgress: progress => this.mounted && this.setState({progress})
      });
      if (!this.mounted) return;
      const results = this.state.report.results.map(item => item.componentKey === deep.componentKey ? deep : item);
      this.setState({report: {...this.state.report, results}, deepLoading: false, progress: null});
    } catch (error) {
      if (this.mounted) this.setState({deepLoading: false, refreshError: error, progress: null});
    }
  };

  filteredResults() {
    const {report, type, status, classification, confidence, search} = this.state;
    return (report?.results || []).filter(result => {
      if (type !== "All" && result.candidate.component.type !== type) return false;
      if (status !== "All" && result.candidate.status !== status) return false;
      if (classification === UNUSED_VIEW && !isUnusedCandidate(result)) return false;
      if (![UNUSED_VIEW, ALL_VIEW].includes(classification) && result.classification !== classification) return false;
      if (confidence !== "All" && result.confidence !== confidence) return false;
      return !normalized(search) || resultSearchText(result).includes(normalized(search));
    });
  }

  copyEvidence = async () => {
    const result = this.selected();
    if (!result) return;
    const payload = {
      component: result.candidate.component.qualifiedName,
      type: result.candidate.component.type,
      classification: result.classification,
      confidence: result.confidence,
      reason: result.reason,
      analyzedAt: new Date(result.analyzedAt).toISOString(),
      evidence: result.evidence.map(item => ({source: item.source, type: item.sourceType, payload: item.payload, limitations: item.limitations})),
      missingEvidence: result.missingEvidence,
      limitations: result.limitations
    };
    await copyToClipboard(JSON.stringify(payload, null, 2));
    this.setState({copyState: "Copied"});
    setTimeout(() => this.mounted && this.setState({copyState: ""}), 1500);
  };

  openAI = () => {
    const selected = this.selected();
    if (!selected) return;
    const aiContext = buildLikelyUnusedAIContext(selected);
    this.setState({aiOpen: true,
      aiContext,
      aiQuestion: "Why is this component classified this way, and what evidence is missing?",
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
    const percent = progress.total ? Math.min(100, Math.round(progress.completed / progress.total * 100)) : 0;
    return h("div", {className: "likely-unused__progress", role: "status", "aria-live": "polite"},
      `${progress.stage === "inventory" ? "Loading metadata inventories" : progress.stage === "deep" ? "Deep analysis" : progress.stage === "persist" ? "Saving local analysis" : "Analyzing"}: ${progress.completed} / ${progress.total}${progress.candidates != null ? ` · ${progress.candidates} components discovered` : ""}`,
      h("div", {className: "likely-unused__progress-track"}, h("div", {className: "likely-unused__progress-bar", style: {width: `${percent}%`}}))
    );
  }

  /** Filters that offer only what this scan found, each with its count; Status only when it tells components apart. */
  renderFilters() {
    const results = this.state.report?.results || [];
    const field = (label, control) => h("div", {className: "likely-unused__field"}, h("label", {htmlFor: `likely-unused-${label}`}, label), control);
    const select = (label, value, options, onChange) => h("select", {id: `likely-unused-${label}`, value, onChange},
      options.map(([option, text]) => h("option", {key: option, value: option}, text)));
    const counted = (values, label = displayType) => values.map(([value, count]) => [value, `${label(value)} (${count})`]);
    const set = key => event => this.setState({[key]: event.target.value, shown: PAGE_SIZE});
    const statuses = presentValues(results, result => result.candidate.status).filter(([status]) => status !== "Unavailable");
    const unused = results.filter(isUnusedCandidate).length;
    return h("section", {className: "likely-unused__card likely-unused__filters", "aria-label": "Analysis filters"},
      field("Show", select("Show", this.state.classification, [[UNUSED_VIEW, `${UNUSED_VIEW} (${unused})`], [ALL_VIEW, `${ALL_VIEW} (${results.length})`],
        ...counted(presentValues(results, result => result.classification, Object.values(UNUSED_CLASSIFICATIONS)), value => value)], set("classification"))),
      field("Type", select("Type", this.state.type, [["All", `All types (${results.length})`],
        ...counted(presentValues(results, result => result.candidate.component.type, UNUSED_SUPPORTED_TYPES))], set("type"))),
      statuses.length > 1 ? field("Status", select("Status", this.state.status, [["All", "Any status"], ...counted(statuses)], set("status"))) : null,
      field("Confidence", select("Confidence", this.state.confidence, [["All", "Any confidence"],
        ...counted(presentValues(results, result => result.confidence, ["high", "medium", "low"]), value => `${value[0].toUpperCase()}${value.slice(1)}`)],
      set("confidence"))),
      field("Search", h("input", {type: "search", value: this.state.search, placeholder: "Search metadata...", onChange: set("search")}))
    );
  }

  renderSummary() {
    const summary = summarizeUnusedResults(this.state.report?.results || []);
    const items = [
      ["Analyzed", summary.analyzed], ["Likely Unused", summary[UNUSED_CLASSIFICATIONS.LIKELY_UNUSED]],
      ["Possibly Unused", summary[UNUSED_CLASSIFICATIONS.POSSIBLY_UNUSED]],
      ["Referenced", summary[UNUSED_CLASSIFICATIONS.REFERENCED]],
      ["Likely Used", summary[UNUSED_CLASSIFICATIONS.LIKELY_USED]],
      ["Insufficient Evidence", summary[UNUSED_CLASSIFICATIONS.INSUFFICIENT_EVIDENCE]]
    ];
    return h("section", {className: "likely-unused__card likely-unused__summary", "aria-label": "Analysis summary"},
      items.map(([label, count]) => h("div", {className: "likely-unused__metric", key: label}, h("span", null, label), h("strong", null, count || 0))));
  }

  renderSourceStatus() {
    const report = this.state.report;
    const states = UNUSED_SUPPORTED_TYPES.map(type => ({type, ...(report.sourceStates?.[type] || {state: "unavailable", count: 0})}));
    return h("section", {className: "likely-unused__card likely-unused__source-status", "aria-label": "Evidence source status"},
      h("div", null, h("h2", null, "Salesforce evidence coverage"),
        h("p", {className: "likely-unused__muted"}, "Unavailable sources reduce confidence and never count as zero usage.")),
      h("div", {className: "likely-unused__source-grid"},
        states.map(item => h("div", {className: "likely-unused__source-item", key: item.type},
          h("strong", null, displayType(item.type)),
          h("span", null, item.state === "available" ? `${item.count} discovered` : "Unavailable"),
          item.error ? h("small", null, item.error.message) : null)),
        h("div", {className: "likely-unused__source-item"},
          h("strong", null, "Native Dependencies"),
          h("span", null, report.dependencyState?.state === "available"
            ? `${report.dependencyState.count} relationships` : "Unavailable"),
          report.dependencyState?.error ? h("small", null, report.dependencyState.error.message) : null)),
      h("p", {className: "likely-unused__muted likely-unused__history"},
        `Snapshot comparison: ${report.comparison?.added?.length || 0} added · ${report.comparison?.removed?.length || 0} removed since the previous local observation.`)
    );
  }

  renderList() {
    const filtered = this.filteredResults();
    const visible = filtered.slice(0, this.state.shown);
    return h("div", {className: "likely-unused__list"},
      h("div", {className: "likely-unused__list-header"}, h("h2", null, "Candidates"),
        h("p", {className: "likely-unused__muted"}, `${filtered.length} ${this.state.classification === UNUSED_VIEW ? "components with no evidence of use"
        : "matching components"} · classifications describe evidence, not deletion safety.`)),
      h("div", {className: "likely-unused__results"}, visible.length ? visible.map(result => {
        const component = result.candidate.component;
        return h("button", {type: "button",
          key: result.componentKey,
          className: `likely-unused__result ${this.state.selectedKey === result.componentKey ? "is-selected" : ""}`,
          onClick: () => this.setState({selectedKey: result.componentKey})},
        h("span", {className: "likely-unused__result-name"}, h("strong", null, component.label || component.apiName),
          h("span", null, `${component.apiName} · ${displayType(component.type)}`)),
        h("span", {className: "likely-unused__result-meta"},
          h("span", {className: `likely-unused__badge likely-unused__badge--${cssValue(result.classification)}`}, result.classification),
          h("small", null, `${displayType(result.confidence)} confidence`)));
      }) : h("div", {className: "likely-unused__empty"}, this.state.classification === UNUSED_VIEW && !this.state.search
        ? "No component is without evidence of use in this scan. Choose “All analyzed” to see every component." : "No candidates match the current filters.")),
      filtered.length > visible.length ? h("div", {className: "likely-unused__footer-note"},
        h("button", {type: "button", className: "slds-button slds-button_neutral", onClick: () => this.setState({shown: this.state.shown + PAGE_SIZE})}, `Show more (${filtered.length - visible.length} remaining)`)) : null
    );
  }

  renderDetail() {
    const result = this.selected();
    if (!result) return h("div", {className: "likely-unused__detail likely-unused__empty"}, "Select a candidate to inspect its evidence.");
    const candidate = result.candidate;
    const component = candidate.component;
    const link = salesforceLink(candidate);
    const evidence = result.evidence.filter(item => item.sourceType !== "aggregate"
      || item.payload?.incomingReferences
      || item.payload?.available === false
      || item.payload?.definitionInspected
      || item.source?.startsWith("Salesforce inventory:"));
    return h("aside", {className: "likely-unused__detail", "aria-label": "Candidate details"},
      h("div", {className: "likely-unused__detail-heading"},
        h("div", null, h("h2", null, component.label || component.apiName), h("div", {className: "likely-unused__identity"}, component.qualifiedName)),
        h("span", {className: `likely-unused__badge likely-unused__badge--${cssValue(result.classification)}`}, result.classification)),
      h("div", {className: "likely-unused__detail-grid"},
        // Only what Salesforce returned: a fact it did not return is left out, not shown as a placeholder.
        [["Type", displayType(component.type)], ["API name", component.apiName], ["Confidence", displayType(result.confidence)],
          ["Status", candidate.status], ["Object", candidate.parentObject], ["Package state", candidate.packageState],
          ["Analysis", displayType(result.mode)], ["Analyzed", dateTime(result.analyzedAt)]]
          .filter(([, value]) => value && value !== "Unavailable")
          .map(([label, value]) => h("div", {className: "likely-unused__fact", key: label}, h("span", null, label), h("strong", null, value)))),
      h("p", null, result.reason),
      h("section", {className: "likely-unused__section"}, h("h3", null, "Evidence coverage"),
        h("div", {className: "likely-unused__evidence-counts"}, [
          ["Native dependencies", result.evidenceCounts.nativeDependencies],
          ["Flow references", result.evidenceCounts.flowReferences],
          ["Apex references", result.evidenceCounts.apexReferences],
          ["Validation references", result.evidenceCounts.validationReferences],
          ["Layout references", result.evidenceCounts.layoutReferences]
        ].map(([label, count]) => h("div", {key: label}, h("span", null, label), h("strong", null, count))))),
      h("div", {className: "likely-unused__actions", style: {marginTop: ".8rem"}},
        h("button", {type: "button", className: "slds-button slds-button_brand", disabled: this.state.deepLoading, onClick: this.deepAnalyze}, this.state.deepLoading ? "Analyzing..." : "Deep Analysis"),
        h("a", {className: "slds-button slds-button_neutral", href: metadata360Link(candidate), target: "_blank", rel: "noopener noreferrer"}, "Open in Metadata 360"),
        h("a", {className: "slds-button slds-button_neutral", href: dependenciesLink(candidate), target: "_blank", rel: "noopener noreferrer"}, "Dependencies"),
        link ? h("a", {className: "slds-button slds-button_neutral", href: link, target: "_blank", rel: "noopener noreferrer"}, "Open in Salesforce") : null,
        h("button", {type: "button", className: "slds-button slds-button_neutral", onClick: this.copyEvidence}, this.state.copyState || "Copy Evidence"),
        h("button", {
          type: "button",
          className: "slds-button slds-button_neutral",
          onClick: this.openAI,
          title: "Explain this evidence-backed finding with Salesforce AI"
        }, "Explain Finding")),
      h("section", {className: "likely-unused__section"}, h("h3", null, "Evidence"),
        h("ul", {className: "likely-unused__evidence"}, evidence.length ? evidence.map(item => h("li", {key: item.id},
          h("strong", null, evidenceTitle(item)),
          h("small", null, `Source: ${item.source || "Unavailable"}`))) : h("li", null, "No positive references were detected in the evaluated sources."))),
      h("section", {className: "likely-unused__section"}, h("h3", null, "Impact"),
        h("p", null, `Used by: ${result.impact.usedBy.length} · Depends on: ${result.impact.dependsOn.length}`),
        result.impact.incomplete ? h("p", {className: "likely-unused__muted"}, "Impact analysis is incomplete because one or more static, runtime, or external sources are unavailable.") : null),
      h("section", {className: "likely-unused__section"}, h("h3", null, "Unknown / Missing Evidence"),
        h("ul", {className: "likely-unused__evidence"}, result.missingEvidence.map((item, index) => h("li", {key: `${item.source}:${index}`}, h("strong", null, item.source), h("small", null, item.state))))),
      h("section", {className: "likely-unused__section"}, h("h3", null, "Limitations"),
        h("ul", {className: "likely-unused__limitations"}, result.limitations.map(item => h("li", {key: item}, item))))
    );
  }

  render() {
    const {loading, deepLoading, error, refreshError, report, userInfoLoading, progress} = this.state;
    return h("main", {className: "likely-unused"},
      h(PageHeader, {pageTitle: "Likely Unused Metadata",
        orgName,
        sfLink: sfHost ? `https://${sfHost}` : "#",
        sfHost,
        spinnerCount: Number(loading) + Number(deepLoading) + Number(userInfoLoading),
        ...this.userProps()}),
      h("div", {className: "likely-unused__page"},
        h("section", {className: "likely-unused__card"},
          h("div", {className: "likely-unused__hero"},
            h("div", null, h("h1", null, "Likely Unused Metadata"),
              h("p", {className: "likely-unused__muted"}, "Find metadata that may be cleanup candidates based on currently available evidence."),
              h("p", {className: "likely-unused__muted"}, this.state.mode === UNUSED_MODES.QUICK
                ? "Quick Scan loads broad inventories and native dependencies without downloading every metadata body."
                : "Deep Mode enables richer, on-demand definition inspection for the selected candidate.")),
            h("div", {className: "likely-unused__actions"},
              h("div", {className: "likely-unused__mode", "aria-label": "Analysis mode"},
                h("button", {type: "button", className: this.state.mode === UNUSED_MODES.QUICK ? "is-active" : "", disabled: loading, onClick: () => this.setMode(UNUSED_MODES.QUICK)}, "Quick Scan"),
                h("button", {type: "button", className: this.state.mode === UNUSED_MODES.DEEP ? "is-active" : "", disabled: loading, onClick: () => this.setMode(UNUSED_MODES.DEEP)}, "Deep Mode")),
              h("button", {type: "button", className: "slds-button slds-button_brand", disabled: loading, onClick: () => this.runScan(true)}, "Refresh Analysis"),
              loading ? h("button", {type: "button", className: "slds-button slds-button_neutral", onClick: () => this.controller?.abort()}, "Cancel") : null)),
          this.renderProgress()),
        h("div", {className: "likely-unused__card likely-unused__notice"},
          h("strong", null, "Evidence-based candidates only. "), "No classification authorizes deletion. External and runtime usage cannot be ruled out."),
        refreshError ? h("div", {className: "likely-unused__card likely-unused__notice likely-unused__notice--error"},
          h("strong", null, "Refresh failed; the previous successful analysis is preserved. "), refreshError.message) : null,
        error ? h("section", {className: "likely-unused__card likely-unused__empty"}, h("h2", null, "Unable to analyze metadata"),
          h("p", null, error.message || "Salesforce did not return metadata inventories."),
          h("details", null, h("summary", null, "Technical details"), h("pre", null, toDebugString(error))),
          h("button", {type: "button", className: "slds-button slds-button_brand", onClick: () => this.runScan(false)}, "Retry")) : null,
        report ? [this.renderFilters(), this.renderSummary(), this.renderSourceStatus(),
          h("section", {className: "likely-unused__card likely-unused__workspace", key: "workspace"}, this.renderList(), this.renderDetail()),
          h("div", {className: "likely-unused__card likely-unused__footer-note", key: "freshness"},
            `${report.cacheState === "fresh" ? "Fresh local cache" : (report.cacheState === "stale" ? "Stale preserved analysis" : "Live Salesforce")} · Last analyzed ${dateTime(report.analyzedAt)} · Historical observation began ${dateTime(report.comparison?.historicalObservationBegan)}`)] : null,
        loading && !report && !error ? h("section", {className: "likely-unused__card likely-unused__empty", role: "status"},
          progress?.stage === "classify" ? "Evaluating live Salesforce evidence..."
          : progress?.stage === "persist" ? "Saving the completed analysis locally..."
          : "Loading live Salesforce metadata inventories...") : null),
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
      })
    );
  }
}

initButton(sfHost, true);
// eslint-disable-next-line react/no-deprecated -- this extension bundles React 15.
ReactDOM.render(h(App), document.getElementById("root"));
