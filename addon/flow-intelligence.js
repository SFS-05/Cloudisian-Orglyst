/* global React ReactDOM */
import {sfConn, apiVersion} from "./inspector.js";
import {
  SalesforceCapabilityLayer,
  FlowIntelligenceService,
  ERROR_CATEGORIES,
  toDebugString
} from "./shared/index.js";
import {PageHeader} from "./components/PageHeader.js";
import {copyToClipboard, UserInfoModel} from "./utils.js";

const h = React.createElement;
const params = new URLSearchParams(location.search);
const sfHost = params.get("host");
const orgName = sfHost?.split(".")[0]?.toUpperCase() || "";
const requestedFlowId = params.get("flowId");
const requestedDefinitionId = params.get("flowDefId");
const discoveryDebugEnabled = params.get("debug") === "1";
const TABS = [
  ["overview", "Overview"],
  ["logic", "Logic"],
  ["dependencies", "Dependencies"],
  ["risks", "Risks"],
  ["source", "Source"]
];
const REFERENCE_GROUPS = [
  ["objects", "Objects"],
  ["fields", "Fields"],
  ["apexActions", "Apex Actions"],
  ["subflows", "Subflows"],
  ["otherMetadata", "Other Metadata"]
];

function isAvailable(value) {
  return value != null && value !== "" && String(value).toLowerCase() !== "unavailable";
}

function display(value, unavailable = "Unavailable") {
  return isAvailable(value) ? String(value) : unavailable;
}

function flowDisplayName(flow) {
  if (isAvailable(flow?.Label)) return String(flow.Label);
  if (isAvailable(flow?.ApiName)) return readableApiValue(flow.ApiName);
  return display(flow?.DurableId, "Unnamed Flow");
}

function normalizeSearchText(value) {
  return String(value ?? "").normalize("NFKC").replaceAll("_", " ").trim().replace(/\s+/g, " ").toLocaleLowerCase();
}

function isSearchableFlow(flow) {
  return [flow?.Label, flow?.ApiName].some(isAvailable);
}

function normalizedSearchDisplay(value) {
  return String(value ?? "").normalize("NFKC").trim().replace(/\s+/g, " ");
}

function packageStateDisplay(value) {
  if (!isAvailable(value)) return "Unavailable";
  switch (String(value).toLowerCase()) {
    case "installed": return "Managed-Installed";
    case "installededitable": return "Managed-Installed Editable";
    case "unmanaged": return "Unmanaged";
    default: return readableApiValue(value);
  }
}

function relativeAge(timestamp) {
  if (!Number.isFinite(timestamp)) return "at an unavailable time";
  const ageMs = Math.max(0, Date.now() - timestamp);
  if (ageMs < 60_000) return "less than a minute ago";
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours} hour${hours === 1 ? "" : "s"} ago`;
}

function timestampDisplay(timestamp) {
  return Number.isFinite(timestamp) ? new Date(timestamp).toLocaleString() : "Unavailable";
}

function searchMatchCounts(records, query, labelField, apiNameField) {
  const term = normalizeSearchText(query);
  if (!term) return {labelMatches: 0, apiNameMatches: 0, totalMatches: 0};
  let labelMatches = 0;
  let apiNameMatches = 0;
  let totalMatches = 0;
  records.forEach(record => {
    const labelMatch = normalizeSearchText(record?.[labelField]).includes(term);
    const apiNameMatch = normalizeSearchText(record?.[apiNameField]).includes(term);
    if (labelMatch) labelMatches += 1;
    if (apiNameMatch) apiNameMatches += 1;
    if (labelMatch || apiNameMatch) totalMatches += 1;
  });
  return {labelMatches, apiNameMatches, totalMatches};
}

function uniqueRawIdentifiers(diagnostics) {
  const rows = [...(diagnostics.rawDefinitionIdentifiers || []), ...(diagnostics.rawVersionIdentifiers || []),
    ...(diagnostics.metadataIdentifiers || [])];
  return [...new Map(rows.map((row, index) => {
    const key = row.id || `${row.label || ""}:${row.apiName || ""}:${index}`;
    return [key, row];
  })).values()];
}

function paginationTrace(pages) {
  if (!pages?.length) return "Unavailable";
  return pages.map(page => `page ${page.page}: ${page.recordCount} records, Salesforce total=${page.reportedTotalSize ?? "?"}, done=${page.done ? "YES" : "NO"}, next=${page.hasNextRecordsUrl ? "YES" : "NO"}, HTTP ${page.httpStatus ?? "?"}`)
    .join("\n");
}

function readableApiValue(value) {
  if (!isAvailable(value)) return "Unavailable";
  return String(value).replace(/([a-z0-9])([A-Z])/g, "$1 $2").replaceAll("_", " ");
}

function safeJson(value) {
  try {
    return JSON.stringify(value, null, 2);
  } catch (error) {
    return `Unable to serialize this value: ${error.message}`;
  }
}

function technicalError(error) {
  const details = [toDebugString(error)];
  if (error?.body != null) details.push(safeJson(error.body));
  if (error?.original?.detail != null) details.push(safeJson(error.original.detail));
  return [...new Set(details.filter(Boolean))].join("\n\n");
}

function friendlyError(error, fallback) {
  switch (error?.category) {
    case ERROR_CATEGORIES.AUTHENTICATION:
      return "Your Salesforce session is no longer valid. Reopen Inspector or generate a new access token, then retry.";
    case ERROR_CATEGORIES.AUTHORIZATION:
      return "Your Salesforce user cannot read the requested Tooling API Flow metadata.";
    case ERROR_CATEGORIES.BAD_REQUEST:
      return "Salesforce rejected the requested Flow metadata shape. Expand technical details for the original response.";
    case ERROR_CATEGORIES.RATE_LIMITED:
      return "Salesforce API limits temporarily blocked this request. Wait briefly, then retry.";
    case ERROR_CATEGORIES.NETWORK_FAILURE:
    case ERROR_CATEGORIES.TIMEOUT:
      return "The Salesforce request did not complete. Check the connection, then retry.";
    case ERROR_CATEGORIES.MALFORMED_RESPONSE:
      return "Salesforce returned Flow data that could not be read safely.";
    default:
      return fallback;
  }
}

function isSalesforceId(value, prefix = null) {
  return typeof value === "string"
    && /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/.test(value)
    && (!prefix || value.startsWith(prefix));
}

function selectedSalesforceTarget(result, selectedDefinition) {
  if (!sfHost) return null;
  const setupUrl = `https://${sfHost}/lightning/setup/Flows/home`;
  const id = result?.model?.identity?.definitionId || selectedDefinition?.DurableId;
  const packageState = String(selectedDefinition?.PackageState || "").toLowerCase();
  const canDeepLink = !result?.inventoryOnly
    && selectedDefinition?.IsTemplate !== true
    && (!packageState || packageState === "unmanaged")
    && isSalesforceId(id, "300");
  return canDeepLink
    ? {url: `https://${sfHost}/lightning/setup/Flows/page?address=${encodeURIComponent(`/${id}`)}`, label: "Open in Salesforce"}
    : {url: setupUrl, label: "Open Flows Setup"};
}

function evidenceForReference(result, group, apiName) {
  return (result.evidence || []).find(item => item?.payload?.referenceType === group
    && item.payload.apiName === apiName) || null;
}

class App extends React.Component {
  constructor(props) {
    super(props);
    this.state = {
      service: null,
      flows: [],
      listContext: null,
      selectedDefinition: null,
      selectedVersionId: requestedFlowId,
      result: null,
      retrievedAt: null,
      listRetrievedAt: null,
      tab: "overview",
      search: "",
      pickerOpen: false,
      highlightedIndex: 0,
      listLoading: true,
      flowLoading: false,
      userInfoLoading: false,
      listError: null,
      flowError: null,
      discoveryStatus: "loading",
      discoveryTrigger: "initial",
      discoveryStartedAt: Date.now(),
      discoveryCompletedAt: null,
      discoveryDurationMs: null,
      copyState: ""
    };
    this.listRequest = 0;
    this.analysisRequest = 0;
    this.mounted = false;
    this.userInfoModel = null;
    this.copyTimer = null;
    this.initialize = this.initialize.bind(this);
    this.loadFlowList = this.loadFlowList.bind(this);
    this.loadSelected = this.loadSelected.bind(this);
    this.chooseFlow = this.chooseFlow.bind(this);
    this.chooseVersion = this.chooseVersion.bind(this);
    this.handleSearch = this.handleSearch.bind(this);
    this.handlePickerKeyDown = this.handlePickerKeyDown.bind(this);
    this.selectTab = this.selectTab.bind(this);
    this.copySource = this.copySource.bind(this);
    this.downloadSource = this.downloadSource.bind(this);
    this.trackUserInfo = this.trackUserInfo.bind(this);
  }

  componentDidMount() {
    this.mounted = true;
    this.initialize();
  }

  componentWillUnmount() {
    this.mounted = false;
    this.listRequest += 1;
    this.analysisRequest += 1;
    if (this.copyTimer) clearTimeout(this.copyTimer);
  }

  trackUserInfo(promise) {
    if (this.mounted) this.setState({userInfoLoading: true});
    Promise.resolve(promise)
      .catch(error => console.error("Unable to load authenticated user information", error))
      .then(() => {
        if (this.mounted) this.setState({userInfoLoading: false});
      });
  }

  getUserHeaderProps() {
    if (!this.userInfoModel) {
      return {userInitials: "", userFullName: "", userName: ""};
    }
    const props = this.userInfoModel.getProps();
    if (!props.userError) return props;
    return {
      ...props,
      userFullName: "",
      userName: "",
      userError: "User information unavailable",
      userErrorDescription: ""
    };
  }

  async initialize() {
    const startedAt = Date.now();
    this.setState({listLoading: true,
      listError: null,
      listContext: null,
      flows: [],
      discoveryStatus: "loading",
      discoveryTrigger: "initialization",
      discoveryStartedAt: startedAt,
      discoveryCompletedAt: null,
      discoveryDurationMs: null});
    try {
      const capability = new SalesforceCapabilityLayer({
        sfConn,
        apiVersion,
        diagnostic: discoveryDebugEnabled
          ? (event, payload) => console.info(`[Flow Intelligence] ${event}`, payload)
          : null
      });
      await capability.getSession(sfHost);
      if (!this.mounted) return;
      if (!this.userInfoModel) {
        this.userInfoModel = new UserInfoModel(this.trackUserInfo);
      }
      const service = new FlowIntelligenceService({
        capabilities: capability,
        orgId: sfHost,
        scannerCore: window.lightningflowscanner
      });
      this.setState({service}, () => this.loadFlowList(service));
    } catch (error) {
      if (this.mounted) {
        const completedAt = Date.now();
        this.setState({listLoading: false,
          listError: error,
          discoveryStatus: "error",
          discoveryCompletedAt: completedAt,
          discoveryDurationMs: completedAt - startedAt});
      }
    }
  }

  async loadFlowList(service = this.state.service, forceRefresh = false) {
    if (!service) {
      this.initialize();
      return;
    }
    const request = ++this.listRequest;
    const startedAt = Date.now();
    this.setState({listLoading: true,
      listError: null,
      listContext: null,
      flows: [],
      discoveryStatus: "loading",
      discoveryTrigger: forceRefresh ? "manual refresh" : "initial load",
      discoveryStartedAt: startedAt,
      discoveryCompletedAt: null,
      discoveryDurationMs: null});
    try {
      const response = await service.listFlows({forceRefresh});
      if (!this.mounted || request !== this.listRequest) return;
      const flows = response.records || [];
      const completedAt = Date.now();
      const current = this.state.selectedDefinition;
      let selectedDefinition = current
        ? flows.find(flow => (current.DurableId && flow.DurableId === current.DurableId)
          || (current.ApiName && flow.ApiName === current.ApiName)
          || flow.ActiveVersionId === this.state.selectedVersionId
          || flow.LatestVersionId === this.state.selectedVersionId) || current
        : null;
      if (!selectedDefinition && (requestedDefinitionId || requestedFlowId)) {
        selectedDefinition = flows.find(flow => flow.DurableId === requestedDefinitionId
          || flow.ActiveVersionId === requestedFlowId || flow.LatestVersionId === requestedFlowId) || null;
      }
      if (!selectedDefinition && requestedFlowId) {
        selectedDefinition = {
          DurableId: requestedDefinitionId,
          ApiName: null,
          Label: null,
          ActiveVersionId: null,
          ActiveVersionNumber: null,
          LatestVersionId: requestedFlowId,
          LatestVersionNumber: null,
          Status: "unavailable",
          ProcessType: "unavailable",
          PackageState: null
        };
      }
      const selectedVersionId = this.state.selectedVersionId
        || selectedDefinition?.LatestVersionId || selectedDefinition?.ActiveVersionId || null;
      const search = selectedDefinition ? flowDisplayName(selectedDefinition) : this.state.search;
      this.setState({
        flows,
        listContext: response,
        listRetrievedAt: response.retrievedAt ?? null,
        selectedDefinition,
        selectedVersionId,
        search,
        listLoading: false,
        discoveryStatus: flows.length ? "success" : "empty",
        discoveryCompletedAt: completedAt,
        discoveryDurationMs: completedAt - startedAt,
        highlightedIndex: 0
      }, () => {
        if (selectedDefinition && selectedVersionId && !this.state.result) this.loadSelected(false);
      });
    } catch (error) {
      if (this.mounted && request === this.listRequest) {
        const completedAt = Date.now();
        this.setState({listLoading: false,
          listError: error,
          discoveryStatus: "error",
          discoveryCompletedAt: completedAt,
          discoveryDurationMs: completedAt - startedAt});
      }
    }
  }

  async loadSelected(forceRefresh = false) {
    const {service, selectedDefinition, selectedVersionId} = this.state;
    if (!service || !selectedDefinition || !selectedVersionId) return;
    const request = ++this.analysisRequest;
    this.setState({flowLoading: true, flowError: null, pickerOpen: false});
    try {
      const analysis = await service.analyze(
        selectedVersionId,
        selectedDefinition.DurableId || null,
        {forceRefresh, definition: selectedDefinition}
      );
      if (!this.mounted || request !== this.analysisRequest) return;
      const learnedDefinition = {
        ...selectedDefinition,
        DurableId: selectedDefinition.DurableId || analysis.model.identity.definitionId,
        ApiName: selectedDefinition.ApiName || analysis.model.identity.apiName,
        Label: selectedDefinition.Label || analysis.model.identity.label,
        ProcessType: isAvailable(selectedDefinition.ProcessType)
          ? selectedDefinition.ProcessType : analysis.model.identity.processType
      };
      this.setState({
        selectedDefinition: learnedDefinition,
        search: flowDisplayName(learnedDefinition),
        result: analysis,
        retrievedAt: analysis.retrievedAt,
        tab: "overview",
        flowLoading: false
      });
    } catch (error) {
      if (this.mounted && request === this.analysisRequest) {
        this.setState({result: null, flowLoading: false, flowError: error});
      }
    }
  }

  chooseFlow(flow) {
    const flowId = flow.LatestVersionId || flow.ActiveVersionId;
    if (!flowId) return;
    this.analysisRequest += 1;
    this.setState({
      selectedDefinition: flow,
      selectedVersionId: flowId,
      search: flowDisplayName(flow),
      pickerOpen: false,
      highlightedIndex: 0,
      result: null,
      flowError: null
    }, () => this.loadSelected(false));
  }

  chooseVersion(flowId) {
    if (!flowId || flowId === this.state.selectedVersionId) return;
    this.analysisRequest += 1;
    this.setState({selectedVersionId: flowId, result: null, flowError: null}, () => this.loadSelected(false));
  }

  handleSearch(event) {
    this.setState({search: event.target.value, pickerOpen: true, highlightedIndex: 0});
  }

  filteredFlows() {
    const term = normalizeSearchText(this.state.search);
    if (!term) return this.state.flows;
    return this.state.flows.filter(flow => [flow.Label, flow.ApiName]
      .filter(Boolean).some(value => normalizeSearchText(value).includes(term)));
  }

  handlePickerKeyDown(event) {
    const flows = this.filteredFlows();
    if (event.key === "Escape") {
      this.setState({pickerOpen: false});
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!flows.length) return;
      const direction = event.key === "ArrowDown" ? 1 : -1;
      const next = (this.state.highlightedIndex + direction + flows.length) % flows.length;
      this.setState({pickerOpen: true, highlightedIndex: next});
      return;
    }
    if (event.key === "Enter" && this.state.pickerOpen && flows[this.state.highlightedIndex]) {
      event.preventDefault();
      this.chooseFlow(flows[this.state.highlightedIndex]);
    }
  }

  selectTab(tab) {
    this.setState({tab});
  }

  handleTabKeyDown(event, index) {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    let next = index;
    if (event.key === "ArrowLeft") next = (index + TABS.length - 1) % TABS.length;
    if (event.key === "ArrowRight") next = (index + 1) % TABS.length;
    if (event.key === "Home") next = 0;
    if (event.key === "End") next = TABS.length - 1;
    this.setState({tab: TABS[next][0]}, () => document.getElementById(`flow-tab-${TABS[next][0]}`)?.focus());
  }

  copySource() {
    if (!this.state.result) return;
    copyToClipboard(safeJson(this.state.result.model.rawMetadata));
    if (this.copyTimer) clearTimeout(this.copyTimer);
    this.setState({copyState: "Copied"});
    this.copyTimer = setTimeout(() => {
      if (this.mounted) this.setState({copyState: ""});
    }, 1800);
  }

  downloadSource() {
    const {result} = this.state;
    if (!result) return;
    const apiName = display(result.model.identity.apiName, "flow").replace(/[^a-zA-Z0-9_-]/g, "_");
    const version = display(result.model.identity.version, "unknown").replace(/[^a-zA-Z0-9_-]/g, "_");
    const url = URL.createObjectURL(new Blob([safeJson(result.model.rawMetadata)], {type: "application/json"}));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${apiName}-v${version}-metadata.json`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  renderError(title, message, error, retry) {
    return h("section", {className: "flow-intelligence__state flow-intelligence__state--error", role: "alert"},
      h("div", {className: "flow-intelligence__state-icon", "aria-hidden": "true"}, "!"),
      h("div", {className: "flow-intelligence__state-body"},
        h("h2", null, title),
        h("p", null, friendlyError(error, message)),
        h("button", {type: "button", className: "slds-button slds-button_brand", onClick: retry}, "Retry"),
        h("details", {className: "flow-intelligence__technical"},
          h("summary", null, "Technical details"),
          h("pre", null, technicalError(error))
        )
      )
    );
  }

  renderDiscoveryDiagnostics() {
    const {flows, listContext, search, listError, discoveryStatus, discoveryTrigger,
      listRetrievedAt, discoveryDurationMs} = this.state;
    const diagnostics = listContext?.diagnostics || {};
    const searchableFlows = flows.filter(isSearchableFlow);
    const filtered = this.filteredFlows();
    const normalizedQuery = normalizeSearchText(search);
    const normalizedMatches = searchMatchCounts(flows, search, "Label", "ApiName");
    const rawIdentifiers = uniqueRawIdentifiers(diagnostics);
    const rawMatches = searchMatchCounts(rawIdentifiers, search, "label", "apiName");
    const rawEvidenceAvailable = diagnostics.rawEvidenceState === "live";
    const queryEntered = Boolean(normalizedQuery);
    const countUnavailable = discoveryStatus === "loading" || discoveryStatus === "error";
    const normalizedCount = diagnostics.normalizedCount ?? (countUnavailable ? "Unavailable" : flows.length);
    const cachedCount = diagnostics.cachedRecordCount ?? (countUnavailable ? "Unavailable" : flows.length);
    const searchableCount = countUnavailable ? "Unavailable" : searchableFlows.length;
    const statusText = discoveryStatus === "loading" ? "Loading Flows from Salesforce..."
      : (discoveryStatus === "success" ? `${normalizedCount} Flows discovered`
      : (discoveryStatus === "empty" ? "Salesforce returned 0 accessible Flows"
      : "Salesforce Flow discovery failed"));
    const queryPresence = (count, available = true) => !queryEntered ? "Enter a search query"
      : (!available ? "Unavailable — click Refresh Flows for live raw evidence" : (count > 0 ? "YES" : "NO"));
    const httpStatus = diagnostics.httpStatuses?.length
      ? diagnostics.httpStatuses.join(", ")
      : (listError?.statusCode ?? listError?.responseMeta?.status ?? "Unavailable");
    const requestDurationMs = diagnostics.requestDurationMs ?? listError?.responseMeta?.durationMs;
    const definitionTotal = diagnostics.definitionTotalSize ?? "Unavailable";
    const versionTotal = diagnostics.versionTotalSize ?? "Unavailable";
    const usingFlowDefinitionView = diagnostics.discoverySource === "FLOW_DEFINITION_VIEW";
    const definitionObject = diagnostics.definitionObject || "FlowDefinition";
    const paginationSummary = usingFlowDefinitionView
      ? `${diagnostics.flowDefinitionViewPageCount ?? diagnostics.definitionPageCount ?? "?"} FlowDefinitionView pages`
      : `${diagnostics.definitionPageCount ?? "?"} definition / ${diagnostics.versionPageCount ?? "?"} version pages`;
    const fullEndpoint = diagnostics.hostname
      ? `https://${diagnostics.hostname}${diagnostics.endpoint}`
      : display(diagnostics.endpoint, `/services/data/v${apiVersion}/${usingFlowDefinitionView ? "" : "tooling/"}query`);
    const errorState = listError
      ? `${listError.category || listError.name || "unknown"}: ${listError.message || "Unknown error"}` : "None";
    const sampleFlows = (queryEntered ? filtered : flows).slice(0, 5);
    return h("details", {className: "flow-intelligence__diagnostics", open: true},
      h("summary", null, "Flow discovery diagnostics — ", h("strong", null, discoveryStatus.toUpperCase())),
      h("div", {className: `flow-intelligence__diagnostic-state flow-intelligence__diagnostic-state--${discoveryStatus}`},
        h("strong", null, statusText),
        h("span", null, `Trigger: ${discoveryTrigger}`)),
      h("div", {className: "flow-intelligence__diagnostic-grid"},
        h("span", null, `${definitionObject} count`, h("strong", null, diagnostics.rawDefinitionCount ?? "Unavailable")),
        h("span", null, `Salesforce-reported ${definitionObject} total`, h("strong", null, definitionTotal)),
        h("span", null, "Setup-visible managed definitions", h("strong", null,
          diagnostics.flowDefinitionViewManagedCount ?? "Unavailable")),
        h("span", null, "Setup-visible templates", h("strong", null,
          diagnostics.flowDefinitionViewTemplateCount ?? "Unavailable")),
        h("span", null, "Raw Flow version count", h("strong", null, diagnostics.rawVersionCount ?? "Unavailable")),
        h("span", null, "Salesforce-reported Flow total", h("strong", null, versionTotal)),
        h("span", null, "Metadata API Flow components", h("strong", null, diagnostics.metadataComponentCount ?? "Unavailable")),
        h("span", null, "Metadata managed components", h("strong", null, diagnostics.metadataManagedComponentCount ?? "Unavailable")),
        h("span", null, "Normalized count", h("strong", null, normalizedCount)),
        h("span", null, "Cached count", h("strong", null, cachedCount)),
        h("span", null, "Searchable flows", h("strong", null, searchableCount)),
        h("span", null, "Pagination", h("strong", null, paginationSummary)),
        h("span", null, "Last refresh timestamp", h("strong", null, timestampDisplay(listRetrievedAt))),
        h("span", null, "Discovery duration", h("strong", null,
          Number.isFinite(discoveryDurationMs) ? `${discoveryDurationMs} ms` : "In progress")),
        h("span", null, "Salesforce request duration", h("strong", null,
          requestDurationMs == null ? "Unavailable" : `${Math.round(requestDurationMs)} ms`)),
        h("span", null, "HTTP status", h("strong", null, httpStatus)),
        h("span", null, "Metadata SOAP status", h("strong", null, diagnostics.metadataHttpStatus ?? "Unavailable")),
        h("span", null, "Error state", h("strong", null, errorState))
      ),
      h("h3", null, "Discovery source"),
      h("p", null, "Selected source: ", h("strong", null, diagnostics.primarySource || "Unavailable")),
      h("p", null, "Comparison/fallback: ", h("strong", null, diagnostics.fallbackSource || "Unavailable")),
      h("p", null, "Reason: ", diagnostics.sourceReason || "Unavailable"),
      diagnostics.metadataError ? h("p", {className: "flow-intelligence__diagnostic-help"},
        `Metadata API error: ${diagnostics.metadataError}`) : null,
      diagnostics.flowDefinitionViewError ? h("p", {className: "flow-intelligence__diagnostic-help"},
        `FlowDefinitionView fallback reason: ${diagnostics.flowDefinitionViewError}`) : null,
      h("h3", null, "Salesforce request"),
      h("p", null, "Endpoint: ", h("code", null, fullEndpoint)),
      h("p", null, "Objects: ", h("code", null,
        [definitionObject, diagnostics.versionObject].filter(Boolean).join(", "))),
      h("p", null, "Transport: ", h("code", null,
        `${diagnostics.transport || "sfConn.rest"} ${diagnostics.method || "GET"}; API mode=${diagnostics.apiMode || "normal"}; response=${diagnostics.responseType || "json"}; raw response=${diagnostics.rawResponse ? "yes" : "no"}; cache-buster=${diagnostics.cacheBuster ? "yes" : "no"}; list limit=${diagnostics.requestedDefinitionLimit ?? "none"}`)),
      h("p", null, `${definitionObject} SOQL`),
      h("pre", null, display(diagnostics.definitionSoql)),
      diagnostics.versionSoql ? h("p", null, "Flow SOQL") : null,
      diagnostics.versionSoql ? h("pre", null, display(diagnostics.versionSoql)) : null,
      h("p", null, "Metadata API operation: ", h("code", null,
        diagnostics.metadataOperation ? `${diagnostics.metadataOperation}(Flow) at ${diagnostics.metadataEndpoint}` : "Unavailable")),
      h("h3", null, "Search debug result"),
      h("div", {className: "flow-intelligence__diagnostic-grid"},
        h("span", null, "Normalized query", h("strong", null, normalizedQuery || "Empty")),
        h("span", null, "Label matches", h("strong", null, normalizedMatches.labelMatches)),
        h("span", null, "API-name matches", h("strong", null, normalizedMatches.apiNameMatches)),
        h("span", null, "Total matches", h("strong", null, queryEntered ? filtered.length : 0))
      ),
      h("table", {className: "flow-intelligence__diagnostic-table"},
        h("thead", null, h("tr", null, h("th", null, "Stage"), h("th", null, "Count / Result"))),
        h("tbody", null,
          h("tr", null, h("td", null, `Salesforce raw ${definitionObject} records`), h("td", null, diagnostics.rawDefinitionCount ?? "Unavailable")),
          h("tr", null, h("td", null, "Salesforce-reported definition total"), h("td", null, definitionTotal)),
          h("tr", null, h("td", null, "Salesforce raw versions"), h("td", null, diagnostics.rawVersionCount ?? "Unavailable")),
          h("tr", null, h("td", null, "Salesforce-reported version total"), h("td", null, versionTotal)),
          h("tr", null, h("td", null, "Metadata API Flow components"), h("td", null, diagnostics.metadataComponentCount ?? "Unavailable")),
          h("tr", null, h("td", null, "Paginated pages"), h("td", null, paginationSummary)),
          h("tr", null, h("td", null, "Normalized flows"), h("td", null, normalizedCount)),
          h("tr", null, h("td", null, "Cached flows"), h("td", null, cachedCount)),
          h("tr", null, h("td", null, "Searchable flows"), h("td", null, searchableCount)),
          h("tr", null, h("td", null, "Query in Salesforce raw identifiers"), h("td", null,
            queryPresence(rawMatches.totalMatches, rawEvidenceAvailable))),
          h("tr", null, h("td", null, "Query normalized"), h("td", null,
            queryPresence(normalizedMatches.totalMatches, !countUnavailable))),
          h("tr", null, h("td", null, "Query searchable"), h("td", null,
            queryPresence(filtered.length, !countUnavailable)))
        )
      ),
      h("h3", null, "Pagination trace"),
      h("p", null, definitionObject),
      h("pre", null, paginationTrace(diagnostics.definitionPages)),
      diagnostics.versionPages?.length ? h("p", null, "Flow") : null,
      diagnostics.versionPages?.length ? h("pre", null, paginationTrace(diagnostics.versionPages)) : null,
      h("h3", null, queryEntered ? "Matching normalized identifier samples" : "Normalized identifier samples"),
      sampleFlows.length ? h("ol", {className: "flow-intelligence__diagnostic-samples"},
        sampleFlows.map(flow => h("li", {key: flow.DurableId || flow.ApiName},
          h("span", null, "Label: ", h("strong", null, display(flow.Label))),
          h("span", null, "API: ", h("code", null, display(flow.ApiName)))
        ))) : h("p", null, queryEntered ? "No normalized identifier samples match this query." : "No normalized identifiers are available."),
      h("p", {className: "flow-intelligence__diagnostic-help"}, diagnostics.rawEvidenceState === "cache"
        ? "This list came from cache. Raw identifiers are intentionally not cached; click Refresh Flows to collect live raw evidence."
        : "Raw diagnostics contain only lightweight Flow identifiers. Credentials and Flow bodies are never included."),
      discoveryDebugEnabled ? h("p", {className: "flow-intelligence__diagnostic-help"},
        "The same safe raw-to-normalized trace is also logged in this page's developer console.") : null
    );
  }

  renderSelector() {
    const {listLoading, listError, flows, pickerOpen, highlightedIndex, listContext, listRetrievedAt} = this.state;
    const filtered = this.filteredFlows();
    const activeId = pickerOpen && filtered[highlightedIndex] ? `flow-option-${highlightedIndex}` : undefined;
    return h("section", {className: "flow-intelligence__card flow-intelligence__selector-card", "aria-labelledby": "flow-selector-title"},
      h("div", {className: "flow-intelligence__section-heading"},
        h("div", null,
          h("h1", {id: "flow-selector-title"}, "Find a Flow"),
          h("p", null, "Search lightweight Flow metadata by label or API name.")
        ),
        h("button", {type: "button",
          className: "slds-button slds-button_neutral",
          disabled: listLoading,
          onClick: () => this.loadFlowList(this.state.service, true)}, "Refresh Flows")
      ),
      h("label", {className: "flow-intelligence__input-label", htmlFor: "flow-search"}, "Search flows"),
      h("div", {
        className: "flow-intelligence__combobox",
        onBlur: () => setTimeout(() => this.mounted && this.setState({pickerOpen: false}), 120)
      },
      h("input", {
        id: "flow-search",
        className: "slds-input flow-intelligence__search",
        type: "search",
        value: this.state.search,
        placeholder: listLoading ? "Loading Flows from Salesforce..." : "Search flows...",
        disabled: listLoading || Boolean(listError),
        role: "combobox",
        "aria-autocomplete": "list",
        "aria-expanded": pickerOpen,
        "aria-controls": "flow-options",
        "aria-activedescendant": activeId,
        onFocus: () => this.setState({pickerOpen: true}),
        onChange: this.handleSearch,
        onKeyDown: this.handlePickerKeyDown
      }),
      pickerOpen && !listLoading && !listError ? h("div", {id: "flow-options", className: "flow-intelligence__options", role: "listbox"},
        filtered.length ? filtered.map((flow, index) => {
          const enabled = Boolean(flow.LatestVersionId || flow.ActiveVersionId);
          const selected = Boolean((flow.DurableId && flow.DurableId === this.state.selectedDefinition?.DurableId)
            || flow.ActiveVersionId === this.state.selectedVersionId
            || flow.LatestVersionId === this.state.selectedVersionId);
          return h("button", {
            id: `flow-option-${index}`,
            key: flow.DurableId || flow.LatestVersionId || flow.ActiveVersionId || flow.ApiName || index,
            type: "button",
            role: "option",
            "aria-selected": selected,
            disabled: !enabled,
            className: `flow-intelligence__option ${highlightedIndex === index ? "is-highlighted" : ""}`,
            onMouseDown: event => event.preventDefault(),
            onMouseEnter: () => this.setState({highlightedIndex: index}),
            onClick: () => this.chooseFlow(flow)
          },
          h("span", {className: "flow-intelligence__option-main"},
            h("strong", null, flowDisplayName(flow)),
            flow.ApiName && flow.ApiName !== flow.Label ? h("span", null, flow.ApiName) : null
          ),
          h("span", {className: "flow-intelligence__option-meta"},
            h("span", {className: "flow-intelligence__badge"}, readableApiValue(flow.Status)),
            h("span", null, readableApiValue(flow.ProcessType)),
            h("span", null, `Version ${display(flow.LatestVersionNumber)}`),
            flow.IsTemplate ? h("span", null, "Template") : null,
            h("span", null, `Package: ${packageStateDisplay(flow.PackageState)}`)
          ));
        }) : h("p", {className: "flow-intelligence__no-options"}, !flows.length
          ? "No Flows are available to this user."
          : (!flows.some(isSearchableFlow)
            ? "Flow discovery returned no searchable records."
            : `No Flows match "${normalizedSearchDisplay(this.state.search)}".`))
      ) : null),
      listLoading ? h("div", {className: "flow-intelligence__inline-status", role: "status", "aria-live": "polite"},
        h("span", {className: "flow-intelligence__spinner", "aria-hidden": "true"}), "Loading Flows from Salesforce...") : null,
      listError ? this.renderError("Unable to load Flows from Salesforce.", "Salesforce did not return the Flow list.", listError,
        () => this.loadFlowList()) : null,
      !listLoading && !listError && !flows.length ? h("div", {className: "flow-intelligence__inline-empty"},
        h("strong", null, "No Flows are available to this user."),
        h("span", null, "Salesforce returned zero Flow definitions visible to the authenticated user.")) : null,
      !listLoading && !listError && flows.length ? h("div", {className: "flow-intelligence__freshness", role: "status"},
        h("span", null, `${flows.length} Flows retrieved ${relativeAge(listRetrievedAt)}`),
        h("span", {className: "flow-intelligence__freshness-source"},
          listContext?.cacheState === "fresh" ? "Fresh cache" : "Live Salesforce")) : null,
      this.renderDiscoveryDiagnostics(),
      !listLoading && !listError && listContext?.limitations ? h("div", {className: "flow-intelligence__notice"},
        h("strong", null, "Some fields are unavailable. "), listContext.limitations) : null,
      !listLoading && !listError && listContext?.truncated ? h("div", {className: "flow-intelligence__notice"},
        "The requested Flow list limit was reached; refresh without a limit to retrieve the complete visible list.") : null
    );
  }

  renderSelectedSummary() {
    const {selectedDefinition: flow, selectedVersionId, result, flowLoading} = this.state;
    if (!flow) return null;
    const identity = result?.model?.identity;
    const versionContext = result?.versionContext || {};
    const activeId = versionContext.activeVersionId || flow.ActiveVersionId;
    const latestId = versionContext.latestVersionId || flow.LatestVersionId;
    const activeNumber = versionContext.activeVersionNumber ?? flow.ActiveVersionNumber;
    const latestNumber = versionContext.latestVersionNumber ?? flow.LatestVersionNumber;
    const salesforceTarget = selectedSalesforceTarget(result, flow);
    return h("section", {className: "flow-intelligence__card flow-intelligence__selected", "aria-labelledby": "selected-flow-title"},
      h("div", {className: "flow-intelligence__selected-main"},
        h("span", {className: "flow-intelligence__eyebrow"}, "Selected Flow"),
        h("h2", {id: "selected-flow-title"}, display(identity?.label || flow.Label || flow.ApiName, "Unnamed Flow")),
        h("code", null, display(identity?.apiName || flow.ApiName)),
        h("div", {className: "flow-intelligence__summary-meta"},
          h("span", {className: "flow-intelligence__badge"}, readableApiValue(identity?.status || flow.Status)),
          h("span", null, readableApiValue(identity?.processType || flow.ProcessType)),
          h("span", null, `Viewing version ${display(identity?.version ?? (selectedVersionId === activeId ? activeNumber : latestNumber))}`),
          result?.inventoryOnly ? h("span", {className: "flow-intelligence__badge"}, "Inventory only") : null
        )
      ),
      h("div", {className: "flow-intelligence__versions", "aria-label": "Flow versions"},
        h("div", null, h("span", null, "Active Version"), h("strong", null, display(activeNumber))),
        h("div", null, h("span", null, "Latest Version"), h("strong", null, display(latestNumber))),
        h("div", {className: "flow-intelligence__version-actions"},
          activeId ? h("button", {type: "button", className: "slds-button slds-button_neutral", disabled: flowLoading || selectedVersionId === activeId, onClick: () => this.chooseVersion(activeId)}, "View Active") : null,
          latestId ? h("button", {type: "button", className: "slds-button slds-button_neutral", disabled: flowLoading || selectedVersionId === latestId, onClick: () => this.chooseVersion(latestId)}, "View Latest") : null
        )
      ),
      h("div", {className: "flow-intelligence__actions"},
        h("button", {type: "button", className: "slds-button slds-button_brand", disabled: flowLoading, onClick: () => this.loadSelected(true)}, "Refresh"),
        salesforceTarget ? h("a", {
          className: "slds-button slds-button_neutral",
          href: salesforceTarget.url,
          target: "_blank",
          rel: "noopener noreferrer",
          title: salesforceTarget.label === "Open Flows Setup"
            ? "This installed or protected Flow cannot be deep-linked safely; open the Salesforce Flows Setup inventory."
            : "Open this Flow in Salesforce"
        }, salesforceTarget.label) : null
      )
    );
  }

  renderEvidence(evidence, key) {
    if (!evidence) return h("p", {key, className: "flow-intelligence__muted"}, "Evidence is unavailable.");
    return h("div", {key, className: "flow-intelligence__evidence"},
      h("dl", null,
        h("div", null, h("dt", null, "Source"), h("dd", null, display(evidence.source))),
        h("div", null, h("dt", null, "Evidence type"), h("dd", null, readableApiValue(evidence.sourceType))),
        h("div", null, h("dt", null, "Confidence"), h("dd", null, display(evidence.confidence)))
      ),
      evidence.payload != null ? h("pre", null, safeJson(evidence.payload)) : null,
      evidence.limitations?.length ? h("p", {className: "flow-intelligence__limitation"},
        `Limitations: ${evidence.limitations.join(" ")}`) : null
    );
  }

  renderOverview(result) {
    const {identity, start} = result.model;
    const retrieved = Number.isFinite(this.state.retrievedAt)
      ? new Date(this.state.retrievedAt).toLocaleString() : "Unavailable";
    const facts = [
      ["Flow", identity.label],
      ["API Name", identity.apiName],
      ["Status", readableApiValue(identity.status)],
      ["Version", identity.version],
      ["Type", readableApiValue(identity.processType)],
      ["Trigger", readableApiValue(start.triggerType)],
      ["Trigger Object", start.triggerObject],
      ["Last Retrieved", retrieved],
      ["Package State", packageStateDisplay(this.state.selectedDefinition?.PackageState)],
      ["Template", this.state.selectedDefinition?.IsTemplate === true ? "Yes" : "No"],
      ["Data Source", result.inventoryOnly
        ? (result.cacheState === "fresh" ? "Fresh FlowDefinitionView inventory cache" : "Live Salesforce FlowDefinitionView inventory")
        : (result.cacheState === "fresh" ? "Fresh local cache" : "Live Salesforce Flow metadata")]
    ];
    return h("div", {className: "flow-intelligence__facts"}, facts.map(([name, value]) =>
      h("div", {className: "flow-intelligence__fact", key: name},
        h("span", null, name), h("strong", null, display(value))
      )));
  }

  renderLogic(result) {
    if (result.inventoryOnly) {
      return h("div", {className: "flow-intelligence__inline-empty"},
        h("strong", null, "Flow logic is unavailable."),
        h("span", null, result.limitation));
    }
    const {start, elements} = result.model;
    return h("div", {className: "flow-intelligence__logic"},
      h("div", {className: "flow-intelligence__logic-note"},
        "Connections below reflect explicit references in Salesforce Flow metadata; layout does not imply runtime frequency."),
      result.model.scannerParseLimitation ? h("div", {className: "flow-intelligence__notice"},
        result.model.scannerParseLimitation) : null,
      h("ol", {className: "flow-intelligence__tree"},
        h("li", {className: "flow-intelligence__node flow-intelligence__node--start"},
          h("span", {className: "flow-intelligence__node-type"}, "Start"),
          h("strong", null, readableApiValue(start.triggerType)),
          isAvailable(start.triggerObject) ? h("span", null, ` on ${start.triggerObject}`) : null,
          start.connectors?.length ? h("ul", {className: "flow-intelligence__connectors"}, start.connectors.map((connector, index) =>
            h("li", {key: `${connector.target}:${connector.label || connector.type || index}`},
              connector.label ? h("span", {className: "flow-intelligence__branch"}, connector.label) : null,
              h("span", null, `${readableApiValue(connector.type)} to ${display(connector.target)}`)
            ))) : null
        ),
        elements.map(node => h("li", {className: "flow-intelligence__node", key: node.id},
          h("details", null,
            h("summary", null,
              h("span", {className: "flow-intelligence__node-type"}, node.type),
              h("strong", null, node.label)
            ),
            node.connectors?.length ? h("ul", {className: "flow-intelligence__connectors"}, node.connectors.map((connector, index) => {
              const target = typeof connector === "string" ? connector : connector.target;
              const label = typeof connector === "string" ? null : connector.label;
              const type = typeof connector === "string" ? null : connector.type;
              return h("li", {key: `${target || "unknown"}:${label || type || index}`},
                label ? h("span", {className: "flow-intelligence__branch"}, label) : null,
                h("span", null, `${type ? `${readableApiValue(type)} to ` : "Connects to "}${display(target)}`)
              );
            })) : h("p", {className: "flow-intelligence__muted"}, "No explicit connector is exposed for this element.")
          )
        ))
      ),
      !elements.length ? h("div", {className: "flow-intelligence__inline-empty"}, "No supported Flow elements were found in this version.") : null
    );
  }

  renderDependencies(result) {
    if (result.inventoryOnly) {
      return h("div", {className: "flow-intelligence__inline-empty"},
        h("strong", null, "Dependency analysis is unavailable."),
        h("span", null, result.limitation));
    }
    return h("div", {className: "flow-intelligence__groups"}, REFERENCE_GROUPS.map(([group, label]) => {
      const verified = (result.model.references[group] || []).map(apiName => ({
        apiName,
        evidence: evidenceForReference(result, group, apiName)
      })).filter(item => item.evidence);
      return h("section", {key: group, className: "flow-intelligence__dependency-group"},
        h("h3", null, label, h("span", {className: "flow-intelligence__count"}, verified.length)),
        verified.length ? h("ul", null, verified.map(item => h("li", {key: item.apiName},
          h("details", null,
            h("summary", null, item.apiName),
            this.renderEvidence(item.evidence, `${group}:${item.apiName}`)
          )
        ))) : h("p", {className: "flow-intelligence__muted"}, "No verified parsed references.")
      );
    }));
  }

  renderRisks(result) {
    if (result.inventoryOnly) {
      return h("div", {className: "flow-intelligence__inline-empty"},
        h("strong", null, "Deterministic findings are unavailable."),
        h("span", null, result.limitation));
    }
    const evidenceById = new Map((result.evidence || []).map(item => [item.id, item]));
    return h("div", {className: "flow-intelligence__findings"}, result.findings.length
      ? result.findings.map((finding, index) => h("article", {
        key: finding.evidenceId || `${finding.title}:${index}`,
        className: `flow-intelligence__finding flow-intelligence__finding--${finding.severity}`
      },
      h("div", {className: "flow-intelligence__finding-heading"},
        h("span", {className: "flow-intelligence__severity"}, finding.severity.toUpperCase()),
        h("h3", null, finding.title)
      ),
      h("p", null, finding.reason),
      h("details", null,
        h("summary", null, "View Evidence"),
        this.renderEvidence(evidenceById.get(finding.evidenceId), finding.evidenceId || index)
      )
      )) : h("div", {className: "flow-intelligence__inline-empty"}, "No deterministic findings were produced."));
  }

  renderSource(result) {
    if (result.inventoryOnly) {
      return h("div", {className: "flow-intelligence__inline-empty"},
        h("strong", null, "Flow source metadata is unavailable."),
        h("span", null, result.limitation));
    }
    return h("div", {className: "flow-intelligence__source"},
      h("div", {className: "flow-intelligence__source-heading"},
        h("div", null, h("h2", null, "Salesforce Flow metadata"),
          h("p", null, "Raw metadata for the selected Flow version.")),
        h("div", {className: "flow-intelligence__source-actions"},
          h("button", {type: "button", className: "slds-button slds-button_neutral", onClick: this.copySource}, this.state.copyState || "Copy"),
          h("button", {type: "button", className: "slds-button slds-button_neutral", onClick: this.downloadSource}, "Download")
        )
      ),
      h("pre", {className: "flow-intelligence__raw"}, safeJson(result.model.rawMetadata))
    );
  }

  renderResult() {
    const {result, tab} = this.state;
    if (!result) return null;
    let content = null;
    if (tab === "overview") content = this.renderOverview(result);
    if (tab === "logic") content = this.renderLogic(result);
    if (tab === "dependencies") content = this.renderDependencies(result);
    if (tab === "risks") content = this.renderRisks(result);
    if (tab === "source") content = this.renderSource(result);
    return h("section", {className: "flow-intelligence__card flow-intelligence__workspace"},
      result.inventoryOnly ? h("div", {className: "flow-intelligence__notice", role: "status"},
        h("strong", null, "Inventory-only Flow information. "), result.limitation) : null,
      h("div", {className: "flow-intelligence__tabs", role: "tablist", "aria-label": "Flow Intelligence sections"},
        TABS.map(([key, label], index) => h("button", {
          id: `flow-tab-${key}`,
          key,
          type: "button",
          role: "tab",
          "aria-selected": tab === key,
          "aria-controls": `flow-panel-${key}`,
          tabIndex: tab === key ? 0 : -1,
          className: tab === key ? "is-active" : "",
          onClick: () => this.selectTab(key),
          onKeyDown: event => this.handleTabKeyDown(event, index)
        }, label))
      ),
      h("div", {id: `flow-panel-${tab}`, className: "flow-intelligence__tabpanel", role: "tabpanel", "aria-labelledby": `flow-tab-${tab}`}, content)
    );
  }

  renderAnalysisState() {
    const {selectedDefinition, flowLoading, flowError, result} = this.state;
    if (!selectedDefinition) {
      return h("section", {className: "flow-intelligence__state flow-intelligence__state--empty"},
        h("div", {className: "flow-intelligence__state-icon", "aria-hidden": "true"}, "ƒ"),
        h("div", {className: "flow-intelligence__state-body"},
          h("h2", null, "No Flow selected"),
          h("p", null, "Search for a Flow above to inspect its logic, dependencies, deterministic risks, and source metadata.")
        )
      );
    }
    if (flowLoading) {
      return h("section", {className: "flow-intelligence__state", role: "status", "aria-live": "polite"},
        h("span", {className: "flow-intelligence__spinner", "aria-hidden": "true"}),
        h("div", {className: "flow-intelligence__state-body"},
          h("h2", null, "Loading Flow definition..."),
          h("p", null, "Retrieving metadata only for the selected Flow version.")
        )
      );
    }
    if (flowError) {
      return this.renderError("Unable to load Flow definition", "Salesforce could not return the selected Flow version.", flowError,
        () => this.loadSelected(false));
    }
    return result ? this.renderResult() : null;
  }

  render() {
    const {listLoading, flowLoading, userInfoLoading} = this.state;
    return h("main", {className: "flow-intelligence"},
      h(PageHeader, {
        pageTitle: "Flow Intelligence",
        orgName,
        sfLink: sfHost ? `https://${sfHost}` : "#",
        sfHost,
        spinnerCount: Number(listLoading) + Number(flowLoading) + Number(userInfoLoading),
        ...this.getUserHeaderProps()
      }),
      h("div", {className: "flow-intelligence__page"},
        this.renderSelector(),
        this.renderSelectedSummary(),
        this.renderAnalysisState()
      )
    );
  }
}

// eslint-disable-next-line react/no-deprecated -- this extension bundles React 15.
ReactDOM.render(h(App), document.getElementById("root"));
