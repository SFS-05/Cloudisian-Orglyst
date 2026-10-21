/* global React ReactDOM initButton */
import {sfConn, apiVersion} from "./inspector.js";
import {
  SalesforceCapabilityLayer,
  FlowIntelligenceService,
  AI_CONTEXT_TYPES,
  buildFlowAIContext,
  buildAIRequestEnvelope,
  ERROR_CATEGORIES,
  toDebugString,
  flowAccessSources,
  objectAutomation,
  flowRunSettings
} from "./shared/index.js";
import {PageHeader} from "./components/PageHeader.js";
import {copyToClipboard, UserInfoModel} from "./utils.js";
import ContextualAiPanel from "./components/ContextualAiPanel.js";
import {createContextualAIProvider, contextualAIOptionsUrl} from "./contextual-ai.js";

const h = React.createElement;
const params = new URLSearchParams(location.search);
const sfHost = params.get("host");
const orgName = sfHost?.split(".")[0]?.toUpperCase() || "";
const requestedFlowId = params.get("flowId");
const requestedDefinitionId = params.get("flowDefId");
const discoveryDebugEnabled = params.get("debug") === "1";
const MAX_VISUAL_NODES = 400;
const TABS = [
  ["overview", "Overview"],
  ["diagram", "Diagram"],
  ["tree", "Tree"],
  ["dependencies", "Dependencies"],
  ["access", "Access & automation"],
  ["impact", "Impact"],
  ["risks", "Risks"],
  ["report", "Report"]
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

/**
 * Status filters for the Flow picker. `Status` comes straight from
 * FlowDefinitionView.IsActive and is "Active", "Inactive" or "unavailable" —
 * a definition whose status Salesforce did not report stays visible under
 * "All" rather than being silently dropped into either bucket.
 */
const FLOW_STATUS_FILTERS = Object.freeze([
  {key: "all", label: "All"},
  {key: "active", label: "Active"},
  {key: "inactive", label: "Inactive"}
]);

function matchesStatusFilter(flow, filter) {
  if (filter === "active") return flow?.Status === "Active";
  if (filter === "inactive") return flow?.Status === "Inactive";
  return true;
}

/** Bucket for definitions whose ProcessType Salesforce did not report. */
const PROCESS_TYPE_UNAVAILABLE = "unavailable";

function matchesProcessType(flow, filter) {
  if (!filter || filter === "all") return true;
  const key = isAvailable(flow?.ProcessType) ? String(flow.ProcessType) : PROCESS_TYPE_UNAVAILABLE;
  return key === filter;
}

function countByStatus(flows, filter) {
  return flows.reduce((total, flow) => total + (matchesStatusFilter(flow, filter) ? 1 : 0), 0);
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

function linesForValues(values) {
  return values?.length ? values.map(value => `- ${value}`) : ["- Unavailable"];
}

function buildFlowReport(result, selectedDefinition, retrievedAt) {
  const identity = result.model.identity;
  const metrics = result.metrics;
  const usedBy = result.nativeDependencies?.usedBy || [];
  const sections = [
    "FLOW REPORT",
    "",
    "IDENTITY",
    `Name: ${display(identity.label)}`,
    `API Name: ${display(identity.apiName)}`,
    `Type: ${readableApiValue(identity.processType)}`,
    `Status: ${readableApiValue(identity.status)}`,
    `Version: ${display(identity.version)}`,
    `Package: ${packageStateDisplay(selectedDefinition?.PackageState)}`,
    "",
    "EXECUTION",
    `Trigger: ${readableApiValue(result.model.start.triggerType)}`,
    `Trigger Object: ${display(result.model.start.triggerObject)}`,
    `Start Conditions: ${typeof result.model.start.conditions === "string"
      ? display(result.model.start.conditions) : safeJson(result.model.start.conditions)}`,
    "",
    "STRUCTURE",
    ...(metrics ? [
      `Total Elements: ${metrics.totalElements}`,
      `Decisions: ${metrics.decisions}`,
      `Loops: ${metrics.loops}`,
      `Assignments: ${metrics.assignments}`,
      `Get Records: ${metrics.getRecords}`,
      `Create Records: ${metrics.createRecords}`,
      `Update Records: ${metrics.updateRecords}`,
      `Delete Records: ${metrics.deleteRecords}`,
      `Apex Actions: ${metrics.apexActions}`,
      `Subflows: ${metrics.subflows}`,
      `Unsupported / Unknown: ${metrics.unsupported}`
    ] : ["Unavailable"]),
    "",
    "DEPENDENCIES",
    "Objects:", ...linesForValues(result.model.references.objects),
    "Fields:", ...linesForValues(result.model.references.fields),
    "Apex Actions:", ...linesForValues(result.model.references.apexActions),
    "Subflows:", ...linesForValues(result.model.references.subflows),
    "Other Metadata:", ...linesForValues(result.model.references.otherMetadata),
    "",
    "IMPACT / USED BY",
    ...linesForValues(usedBy.map(item => `${item.component.apiName} (${item.component.type})`)),
    "",
    "DETERMINISTIC FINDINGS",
    ...linesForValues((result.findings || []).map(finding => `${finding.title}: ${finding.reason}`)),
    "",
    "EVIDENCE",
    ...linesForValues((result.evidence || []).map(item => `${item.sourceType}: ${display(item.source)}`)),
    "",
    "LIMITATIONS",
    `- ${result.limitation || "Runtime usage and dynamic references are not proven by static metadata analysis."}`,
    ...Object.values(result.nativeDependencies?.errors || {}).filter(Boolean).map(error => `- ${error}`),
    "",
    `Retrieved: ${Number.isFinite(retrievedAt) ? new Date(retrievedAt).toLocaleString() : "Unavailable"}`
  ];
  return sections.join("\n");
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
      reportCopyState: "",
      catalogueMode: "flows",
      statusFilter: "all",
      processTypeFilter: "all",
      diagramZoom: 1,
      selectedNodeId: null,
      aiOpen: false,
      aiContext: null,
      aiQuestion: "",
      aiResponse: null,
      aiError: null,
      aiGenerating: false
    };
    this.listRequest = 0;
    this.analysisRequest = 0;
    this.mounted = false;
    this.userInfoModel = null;
    this.aiProvider = null;
    this.aiController = null;
    this.copyTimer = null;
    this.initialize = this.initialize.bind(this);
    this.loadFlowList = this.loadFlowList.bind(this);
    this.loadSelected = this.loadSelected.bind(this);
    this.chooseFlow = this.chooseFlow.bind(this);
    this.chooseVersion = this.chooseVersion.bind(this);
    this.handleSearch = this.handleSearch.bind(this);
    this.handlePickerKeyDown = this.handlePickerKeyDown.bind(this);
    this.selectTab = this.selectTab.bind(this);
    this.copyReport = this.copyReport.bind(this);
    this.downloadReport = this.downloadReport.bind(this);
    this.trackUserInfo = this.trackUserInfo.bind(this);
    this.openAI = this.openAI.bind(this);
    this.closeAI = this.closeAI.bind(this);
    this.explainAI = this.explainAI.bind(this);
    this.cancelAI = this.cancelAI.bind(this);
  }

  componentDidMount() {
    this.mounted = true;
    this.initialize();
  }

  componentWillUnmount() {
    this.mounted = false;
    this.listRequest += 1;
    this.analysisRequest += 1;
    this.aiController?.abort();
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
      this.capabilities = capability;
      const service = new FlowIntelligenceService({
        capabilities: capability,
        orgId: sfHost,
        scannerCore: window.lightningflowscanner
      });
      this.aiProvider = createContextualAIProvider(sfHost);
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
        diagramZoom: 1,
        selectedNodeId: null,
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
      selectedNodeId: null,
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

  /** Flows in the active catalogue tab, before the status filter and search. */
  catalogueFlows() {
    return this.state.flows.filter(flow => this.state.catalogueMode === "templates"
      ? flow.IsTemplate === true : flow.IsTemplate !== true);
  }

  /**
   * Process types present in the current catalogue, with counts, ordered by
   * frequency. Built from the org's own records rather than a hard-coded list:
   * FlowDefinitionView reports internal process types (Appointments,
   * FieldServiceMobile, RoutingFlow...) that Salesforce Setup's Flow list hides,
   * and that set differs per org depending on installed packages.
   */
  processTypeOptions() {
    const counts = new Map();
    this.catalogueFlows().forEach(flow => {
      const key = isAvailable(flow?.ProcessType) ? String(flow.ProcessType) : PROCESS_TYPE_UNAVAILABLE;
      counts.set(key, (counts.get(key) || 0) + 1);
    });
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
      .map(([key, count]) => ({key, count, label: readableApiValue(key)}));
  }

  filteredFlows() {
    const term = normalizeSearchText(this.state.search);
    const catalogue = this.catalogueFlows()
      .filter(flow => matchesStatusFilter(flow, this.state.statusFilter))
      .filter(flow => matchesProcessType(flow, this.state.processTypeFilter));
    if (!term) return catalogue;
    return catalogue.filter(flow => [flow.Label, flow.ApiName]
      .filter(Boolean).some(value => normalizeSearchText(value).includes(term)));
  }

  chooseStatusFilter(statusFilter) {
    if (statusFilter === this.state.statusFilter) return;
    this.setState({statusFilter, pickerOpen: true, highlightedIndex: 0});
  }

  chooseProcessType(processTypeFilter) {
    if (processTypeFilter === this.state.processTypeFilter) return;
    this.setState({processTypeFilter, pickerOpen: true, highlightedIndex: 0});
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
    this.setState({tab}, () => this.loadContext());
  }

  componentDidUpdate() {
    // Another flow while Access & automation is open: read its access and automation.
    this.loadContext();
  }

  /** The flow's definition and trigger object: what Access & automation is read for. */
  contextKey(result = this.state.result) {
    const definitionId = result?.model?.identity?.definitionId || this.state.selectedDefinition?.DurableId || null;
    return result && !result.inventoryOnly ? `${definitionId}:${result.model.start.triggerObject}` : null;
  }

  /** Who can run the flow and what else runs on its object, read once per flow when the tab opens. */
  async loadContext() {
    const {tab, result, context} = this.state;
    const key = this.contextKey();
    if (tab !== "access" || !key || !this.capabilities || context?.key === key) return;
    const definitionId = result.model.identity.definitionId || this.state.selectedDefinition?.DurableId;
    const objectApiName = /^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(result.model.start.triggerObject || "") ? result.model.start.triggerObject : null;
    this.setState({context: {key, loading: true}});
    const settle = promise => promise.then(value => ({value, error: null}), error => ({value: null, error}));
    const [access, automation] = await Promise.all([settle(flowAccessSources(this.capabilities, definitionId)),
      objectApiName ? settle(objectAutomation(this.capabilities, objectApiName)) : Promise.resolve({value: null, error: null})]);
    if (!this.mounted || this.contextKey() !== key) return;
    this.setState({context: {key, loading: false, access: access.value, accessError: access.error, automation: automation.value, automationError: automation.error}});
  }

  openAI() {
    const {result, selectedDefinition, tab} = this.state;
    if (!result || result.inventoryOnly) return;
    const focus = tab === "dependencies" ? AI_CONTEXT_TYPES.DEPENDENCY
      : (tab === "impact" ? AI_CONTEXT_TYPES.IMPACT : AI_CONTEXT_TYPES.FLOW);
    const aiContext = buildFlowAIContext(result, {selectedDefinition, focus});
    this.setState({aiOpen: true,
      aiContext,
      aiQuestion: focus === AI_CONTEXT_TYPES.DEPENDENCY
        ? "Explain this Flow's verified dependencies and their evidence."
        : (focus === AI_CONTEXT_TYPES.IMPACT
          ? "What could be affected if this Flow changes, based only on verified evidence?"
          : "What does this Flow do, based only on the verified metadata and evidence?"),
      aiResponse: null,
      aiError: null});
  }

  closeAI() {
    if (!this.state.aiGenerating) this.setState({aiOpen: false});
  }

  cancelAI() {
    this.aiController?.abort();
  }

  async explainAI() {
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

  reportText() {
    if (!this.state.result) return "";
    return buildFlowReport(this.state.result, this.state.selectedDefinition, this.state.retrievedAt);
  }

  copyReport() {
    if (!this.state.result) return;
    copyToClipboard(this.reportText());
    if (this.copyTimer) clearTimeout(this.copyTimer);
    this.setState({reportCopyState: "Copied"});
    this.copyTimer = setTimeout(() => {
      if (this.mounted) this.setState({reportCopyState: ""});
    }, 1800);
  }

  downloadReport() {
    const {result} = this.state;
    if (!result) return;
    const apiName = display(result.model.identity.apiName, "flow").replace(/[^a-zA-Z0-9_-]/g, "_");
    const url = URL.createObjectURL(new Blob([this.reportText()], {type: "text/plain;charset=utf-8"}));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${apiName}-flow-report.txt`;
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
      h("p", {className: "flow-intelligence__diagnostic-help"},
        "The same safe raw-to-normalized trace is also logged in this page's developer console.")
    );
  }

  renderSelector() {
    const {listLoading, listError, flows, pickerOpen, highlightedIndex, listContext, listRetrievedAt} = this.state;
    const filtered = this.filteredFlows();
    const catalogue = this.catalogueFlows();
    const processTypes = this.processTypeOptions();
    // Status counts are scoped to the selected process type so the two filters
    // always describe the same set of records.
    const statusScope = catalogue.filter(flow => matchesProcessType(flow, this.state.processTypeFilter));
    const templateCount = flows.filter(flow => flow.IsTemplate === true).length;
    const activeId = pickerOpen && filtered[highlightedIndex] ? `flow-option-${highlightedIndex}` : undefined;
    return h("section", {className: "flow-intelligence__card flow-intelligence__selector-card", "aria-labelledby": "flow-selector-title"},
      h("div", {className: "flow-intelligence__section-heading"},
        h("div", null,
          h("h1", {id: "flow-selector-title"}, "Find a Flow"),
          h("p", null, "Search lightweight Flow metadata by label or API name.")
        ),
        h("div", {className: "flow-intelligence__actions"},
          sfHost ? h("a", {
            className: "slds-button slds-button_neutral",
            href: `https://${sfHost}/lightning/setup/Flows/home`,
            target: "_blank",
            rel: "noopener noreferrer"
          }, "Create Flow in Salesforce") : null,
          h("button", {type: "button",
            className: "slds-button slds-button_neutral",
            disabled: listLoading,
            onClick: () => this.loadFlowList(this.state.service, true)}, "Refresh Flows"))
      ),
      h("div", {className: "flow-intelligence__catalogue-tabs", role: "tablist", "aria-label": "Flow catalogue"},
        h("button", {
          type: "button",
          role: "tab",
          "aria-selected": this.state.catalogueMode === "flows",
          className: this.state.catalogueMode === "flows" ? "is-active" : "",
          onClick: () => this.setState({catalogueMode: "flows", search: "", processTypeFilter: "all", pickerOpen: true, highlightedIndex: 0})
        }, `Flows (${flows.length - templateCount})`),
        h("button", {
          type: "button",
          role: "tab",
          "aria-selected": this.state.catalogueMode === "templates",
          className: this.state.catalogueMode === "templates" ? "is-active" : "",
          onClick: () => this.setState({catalogueMode: "templates", search: "", processTypeFilter: "all", pickerOpen: true, highlightedIndex: 0})
        }, `Templates (${templateCount})`)
      ),
      h("div", {className: "flow-intelligence__status-filter", role: "group", "aria-label": "Filter by activation status"},
        h("span", {className: "flow-intelligence__status-filter-label"}, "Status"),
        ...FLOW_STATUS_FILTERS.map(option => {
          const count = countByStatus(statusScope, option.key);
          return h("button", {
            key: option.key,
            type: "button",
            "aria-pressed": this.state.statusFilter === option.key,
            className: this.state.statusFilter === option.key ? "is-active" : "",
            onClick: () => this.chooseStatusFilter(option.key)
          }, `${option.label} (${count})`);
        }),
        processTypes.length > 1 ? h("label", {className: "flow-intelligence__process-type"},
          h("span", {className: "flow-intelligence__status-filter-label"}, "Process type"),
          h("select", {
            className: "slds-select",
            value: this.state.processTypeFilter,
            onChange: event => this.chooseProcessType(event.target.value)
          },
          h("option", {value: "all"}, `All types (${catalogue.length})`),
          ...processTypes.map(option => h("option", {key: option.key, value: option.key},
            `${option.label} (${option.count})`))
          )
        ) : null
      ),
      h("p", {className: "flow-intelligence__inventory-note"},
        `Salesforce returned ${flows.length} Flow definitions from FlowDefinitionView `
        + `(${flows.length - templateCount} Flows, ${templateCount} templates) across `
        + `${processTypes.length} process ${processTypes.length === 1 ? "type" : "types"} in this tab. `
        + "Setup's Flows list shows fewer because it hides internal process types such as Appointments "
        + "and Field Service; filter by process type above to reconcile the two."),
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
          : (this.state.catalogueMode === "templates" && templateCount === 0
            ? "Salesforce did not expose any Flow templates to this authenticated user."
            : (!flows.some(isSearchableFlow)
              ? "Flow discovery returned no searchable records."
              : (this.state.statusFilter !== "all" && countByStatus(statusScope, this.state.statusFilter) === 0
                ? `No ${this.state.statusFilter} ${this.state.catalogueMode === "templates" ? "templates" : "Flows"} in this org. Choose "All" to see every definition.`
                : `No Flows match "${normalizedSearchDisplay(this.state.search)}".`))))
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
      // The discovery report is for troubleshooting only: shown with ?debug=1 in the page address.
      discoveryDebugEnabled ? this.renderDiscoveryDiagnostics() : null,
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
        result ? h("button", {type: "button", className: "slds-button slds-button_neutral", onClick: this.copyReport},
          this.state.reportCopyState || "Copy") : null,
        h("button", {type: "button",
          className: "slds-button slds-button_neutral",
          disabled: flowLoading || !result || Boolean(result?.inventoryOnly),
          title: result?.inventoryOnly
            ? "Explain Flow requires implementation metadata that Salesforce did not expose for this Flow."
            : "Explain the selected verified Flow context with Salesforce AI",
          onClick: this.openAI}, "Explain Flow"),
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
    const metricLabels = {
      totalElements: "Total Elements",
      decisions: "Decisions",
      loops: "Loops",
      assignments: "Assignments",
      getRecords: "Get Records",
      createRecords: "Create Records",
      updateRecords: "Update Records",
      deleteRecords: "Delete Records",
      apexActions: "Apex Actions",
      subflows: "Subflows",
      unsupported: "Unsupported"
    };
    return h("div", null,
      h("div", {className: "flow-intelligence__facts"}, facts.map(([name, value]) =>
        h("div", {className: "flow-intelligence__fact", key: name},
          h("span", null, name), h("strong", null, display(value))
        ))),
      result.metrics ? h("section", {className: "flow-intelligence__metrics"},
        h("h3", null, "Measured Structure"),
        h("div", {className: "flow-intelligence__metric-grid"}, Object.entries(result.metrics).map(([key, value]) =>
          h("div", {key}, h("span", null, metricLabels[key] || readableApiValue(key)), h("strong", null, value))))
      ) : null
    );
  }

  renderDiagram(result) {
    if (result.inventoryOnly) {
      return h("div", {className: "flow-intelligence__inline-empty"},
        h("strong", null, "Flow diagram is unavailable."),
        h("span", null, result.limitation));
    }
    const visibleNodes = result.graph.nodes.slice(0, MAX_VISUAL_NODES);
    const visibleIds = new Set(visibleNodes.map(node => node.id));
    const graph = {
      nodes: visibleNodes,
      edges: result.graph.edges.filter(edge => visibleIds.has(edge.source) && visibleIds.has(edge.target))
    };
    const graphTruncated = result.graph.nodes.length > graph.nodes.length;
    const columns = 3;
    const nodeWidth = 220;
    const nodeHeight = 64;
    const columnGap = 55;
    const rowGap = 65;
    const positions = new Map(graph.nodes.map((node, index) => [node.id, {
      x: 30 + ((index % columns) * (nodeWidth + columnGap)),
      y: 30 + (Math.floor(index / columns) * (nodeHeight + rowGap))
    }]));
    const width = 850;
    const height = Math.max(180, 60 + (Math.ceil(graph.nodes.length / columns) * (nodeHeight + rowGap)));
    const selectedNode = graph.nodes.find(node => node.id === this.state.selectedNodeId) || null;
    const selectedEvidence = selectedNode ? (result.evidence || []).filter(item => {
      const serialized = safeJson(item.payload);
      return serialized.includes(selectedNode.id) || serialized.includes(selectedNode.label);
    }) : [];
    return h("div", {className: "flow-intelligence__diagram"},
      h("div", {className: "flow-intelligence__diagram-toolbar", "aria-label": "Diagram controls"},
        h("button", {type: "button",
          className: "slds-button slds-button_neutral",
          onClick: () => this.setState(state => ({diagramZoom: Math.max(.5, state.diagramZoom - .1)}))}, "Zoom out"),
        h("span", null, `${Math.round(this.state.diagramZoom * 100)}%`),
        h("button", {type: "button",
          className: "slds-button slds-button_neutral",
          onClick: () => this.setState(state => ({diagramZoom: Math.min(1.8, state.diagramZoom + .1)}))}, "Zoom in"),
        h("button", {type: "button",
          className: "slds-button slds-button_neutral",
          onClick: () => this.setState({diagramZoom: .85})}, "Fit to view")
      ),
      h("div", {className: "flow-intelligence__logic-note"},
        "Nodes and connectors come from the selected Salesforce Flow metadata. Screen position is a compact local layout, not runtime order."),
      graphTruncated ? h("div", {className: "flow-intelligence__notice"},
        `The interactive diagram is limited to ${MAX_VISUAL_NODES} nodes for browser responsiveness. The report and source retain the complete parsed model.`) : null,
      h("div", {className: "flow-intelligence__diagram-viewport"},
        h("svg", {
          className: "flow-intelligence__diagram-canvas",
          viewBox: `0 0 ${width} ${height}`,
          style: {width: `${width * this.state.diagramZoom}px`, height: `${height * this.state.diagramZoom}px`},
          role: "img",
          "aria-label": `Diagram for ${result.model.identity.label}`
        },
        h("defs", null, h("marker", {id: "flow-arrow", markerWidth: "8", markerHeight: "8", refX: "7", refY: "4", orient: "auto"},
          h("path", {d: "M0,0 L8,4 L0,8 z", className: "flow-intelligence__diagram-arrow"}))),
        graph.edges.map(edge => {
          const source = positions.get(edge.source);
          const target = positions.get(edge.target);
          if (!source || !target) return null;
          const x1 = source.x + (nodeWidth / 2);
          const y1 = source.y + nodeHeight;
          const x2 = target.x + (nodeWidth / 2);
          const y2 = target.y;
          return h("g", {key: edge.id},
            h("path", {d: `M${x1},${y1} C${x1},${(y1 + y2) / 2} ${x2},${(y1 + y2) / 2} ${x2},${y2}`,
              className: "flow-intelligence__diagram-edge",
              markerEnd: "url(#flow-arrow)"}),
            edge.label ? h("text", {x: ((x1 + x2) / 2) + 5,
              y: ((y1 + y2) / 2) - 5,
              className: "flow-intelligence__diagram-label"}, edge.label) : null
          );
        }),
        graph.nodes.map(node => {
          const position = positions.get(node.id);
          const selected = node.id === selectedNode?.id;
          return h("g", {key: node.id,
            transform: `translate(${position.x},${position.y})`,
            role: "button",
            tabIndex: 0,
            "aria-label": `${node.type}: ${node.label}`,
            className: `flow-intelligence__diagram-node ${selected ? "is-selected" : ""}`,
            onClick: () => this.setState({selectedNodeId: node.id}),
            onKeyDown: event => {
              if (event.key === "Enter" || event.key === " ") this.setState({selectedNodeId: node.id});
            }},
          h("rect", {width: nodeWidth, height: nodeHeight, rx: "7"}),
          h("text", {x: "12", y: "22", className: "flow-intelligence__diagram-node-type"}, node.type),
          h("text", {x: "12", y: "45", className: "flow-intelligence__diagram-node-label"},
            node.label.length > 30 ? `${node.label.slice(0, 29)}…` : node.label));
        }))
      ),
      selectedNode ? h("section", {className: "flow-intelligence__node-inspector"},
        h("h3", null, selectedNode.label),
        h("dl", null,
          h("div", null, h("dt", null, "Type"), h("dd", null, selectedNode.type)),
          h("div", null, h("dt", null, "Object"), h("dd", null, display(selectedNode.object)))
        ),
        h("details", null, h("summary", null, "Node metadata"), h("pre", null, safeJson(selectedNode.raw))),
        h("details", null, h("summary", null, `View Evidence (${selectedEvidence.length})`),
          selectedEvidence.length ? selectedEvidence.map((evidence, index) => this.renderEvidence(evidence, index))
          : h("p", {className: "flow-intelligence__muted"}, "No element-specific evidence record is available."))
      ) : h("p", {className: "flow-intelligence__muted"}, "Select a node to inspect its verified metadata."),
      !graph.nodes.length ? h("div", {className: "flow-intelligence__inline-empty"}, "No Flow nodes were returned.") : null
    );
  }

  renderTreeNode(graph, nodeId, visited = new Set()) {
    const node = graph.nodes.find(item => item.id === nodeId);
    if (!node) return null;
    if (visited.has(nodeId)) return h("li", {key: `cycle:${nodeId}`}, `${node.label} (cycle)`);
    const nextVisited = new Set(visited);
    nextVisited.add(nodeId);
    const outgoing = graph.edges.filter(edge => edge.source === nodeId);
    return h("li", {key: `${nodeId}:${visited.size}`, className: "flow-intelligence__tree-branch"},
      h("span", {className: "flow-intelligence__node-type"}, node.type),
      h("strong", null, node.label),
      outgoing.length ? h("ol", null, outgoing.map(edge => h("li", {key: edge.id},
        edge.label ? h("span", {className: "flow-intelligence__branch"}, edge.label) : null,
        this.renderTreeNode(graph, edge.target, nextVisited)
      ))) : null
    );
  }

  renderLogic(result) {
    if (result.inventoryOnly) {
      return h("div", {className: "flow-intelligence__inline-empty"},
        h("strong", null, "Flow tree is unavailable."),
        h("span", null, result.limitation));
    }
    const visibleNodes = result.graph.nodes.slice(0, MAX_VISUAL_NODES);
    const visibleIds = new Set(visibleNodes.map(node => node.id));
    const graph = {
      nodes: visibleNodes,
      edges: result.graph.edges.filter(edge => visibleIds.has(edge.source) && visibleIds.has(edge.target))
    };
    const reachable = new Set(["__start__"]);
    const queue = ["__start__"];
    while (queue.length) {
      const source = queue.shift();
      graph.edges.filter(edge => edge.source === source).forEach(edge => {
        if (reachable.has(edge.target)) return;
        reachable.add(edge.target);
        queue.push(edge.target);
      });
    }
    const unconnected = graph.nodes.filter(node => !reachable.has(node.id));
    return h("div", {className: "flow-intelligence__logic"},
      h("div", {className: "flow-intelligence__logic-note"},
        "Hierarchy follows explicit connector targets from the selected Flow metadata. Cycles are marked and not recursively expanded."),
      result.graph.nodes.length > graph.nodes.length ? h("div", {className: "flow-intelligence__notice"},
        `The interactive tree is limited to ${MAX_VISUAL_NODES} nodes for browser responsiveness. The report and source retain the complete parsed model.`) : null,
      h("ol", {className: "flow-intelligence__structure-tree"}, this.renderTreeNode(graph, "__start__")),
      unconnected.length ? h("details", {open: true}, h("summary", null, `Additional parsed elements (${unconnected.length})`),
        h("ol", {className: "flow-intelligence__structure-tree"}, unconnected.map(node =>
          this.renderTreeNode(graph, node.id)))) : null,
      h("details", {className: "flow-intelligence__tree-section"},
        h("summary", null, `Resources (${result.model.resources.length})`),
        result.model.resources.length ? h("ul", null, result.model.resources.map(resource =>
          h("li", {key: resource.id}, `${resource.type}: ${resource.label}`)))
        : h("p", {className: "flow-intelligence__muted"}, "No parsed resources.")),
      h("details", {className: "flow-intelligence__tree-section"},
        h("summary", null, "References"),
        h("pre", null, safeJson(result.model.references)))
    );
  }

  renderDependencies(result) {
    const nativeDependsOn = result.nativeDependencies?.dependsOn || [];
    const usedBy = result.nativeDependencies?.usedBy || [];
    const nativeSection = (title, sourceLabel, items, error) => h("section", {className: "flow-intelligence__dependency-group"},
      h("h3", null,
        h("span", null, title, h("span", {className: "flow-intelligence__source-badge"}, sourceLabel)),
        h("span", {className: "flow-intelligence__count"}, items.length)),
      items.length ? h("ul", null, items.map(item => h("li", {
        key: item.relationship.id,
        className: "flow-intelligence__dependency-item"
      },
      h("details", null,
        h("summary", {className: "flow-intelligence__dependency-summary"},
          h("span", {className: "flow-intelligence__dependency-name"},
            item.component.qualifiedName || item.component.apiName),
          h("span", {className: "flow-intelligence__dependency-type"},
            readableApiValue(item.component.type))),
        h("p", {className: "flow-intelligence__dependency-direction"}, item.description),
        item.component.namespace ? h("p", {className: "flow-intelligence__dependency-namespace"},
          `Namespace: ${item.component.namespace}`) : null,
        this.renderEvidence(item.evidence, item.evidence.id))))
      ) : h("p", {className: "flow-intelligence__muted"}, error
        ? `Salesforce native dependency evidence is unavailable: ${error}`
        : "Salesforce returned no native dependency records; this does not prove that no dependency exists."));
    const parsedGroups = result.inventoryOnly ? null : REFERENCE_GROUPS.map(([group, label]) => {
      const verified = (result.model.references[group] || []).map(apiName => ({
        apiName,
        evidence: evidenceForReference(result, group, apiName)
      })).filter(item => item.evidence);
      return h("section", {key: group, className: "flow-intelligence__dependency-group"},
        h("h3", null,
          h("span", null, `${label} referenced in Flow metadata`,
            h("span", {className: "flow-intelligence__source-badge"}, "Parsed metadata")),
          h("span", {className: "flow-intelligence__count"}, verified.length)),
        verified.length ? h("ul", null, verified.map(item => h("li", {key: item.apiName},
          h("details", null,
            h("summary", {className: "flow-intelligence__dependency-summary"},
              h("span", {className: "flow-intelligence__dependency-name"}, item.apiName),
              h("span", {className: "flow-intelligence__dependency-type"}, label.slice(0, -1) || label)),
            this.renderEvidence(item.evidence, `${group}:${item.apiName}`)
          )
        ))) : h("p", {className: "flow-intelligence__muted"}, "No verified parsed references.")
      );
    });
    return h("div", null,
      h("div", {className: "flow-intelligence__logic-note"},
        h("strong", null, "How to read dependencies: "),
        "Depends On lists components referenced by the selected Flow. Used By lists components that reference the selected Flow. ",
        "Salesforce native means Salesforce reported the relationship through MetadataComponentDependency; parsed metadata means it was found in the retrieved Flow definition."),
      h("div", {className: "flow-intelligence__groups"},
        nativeSection("Selected Flow depends on", "Salesforce native", nativeDependsOn,
          result.nativeDependencies?.errors?.dependsOn),
        nativeSection("Components that use this Flow", "Salesforce native", usedBy,
          result.nativeDependencies?.errors?.usedBy)),
      result.inventoryOnly ? h("div", {className: "flow-intelligence__notice"}, result.limitation) : null,
      parsedGroups ? h("div", {className: "flow-intelligence__groups flow-intelligence__groups--spaced"}, parsedGroups) : null
    );
  }

  /** Who can run the flow, in which context, and the other automation on its object (from Salesforce). */
  renderAccess(result) {
    if (result.inventoryOnly) {
      return h("div", {className: "flow-intelligence__inline-empty"}, "Access and automation need the Flow definition, which is not available for this Flow.");
    }
    const context = this.state.context?.key === this.contextKey() ? this.state.context : null;
    if (!context || context.loading) {
      return h("div", {className: "flow-intelligence__inline-empty", role: "status"}, "Reading access and automation from Salesforce...");
    }
    const run = flowRunSettings(result.model.rawMetadata);
    const trigger = String(result.model.start.triggerType || "");
    const automatic = /^Record|Scheduled|PlatformEvent/i.test(trigger);
    const sources = context.access || [];
    const setupLink = source => (source.setupId && sfHost
      ? `https://${sfHost}/lightning/setup/${source.kind === "Profile" ? "EnhancedProfiles" : "PermSets"}/page?address=${encodeURIComponent(`/${source.setupId}`)}`
      : null);
    const who = run.restricted === true
      ? "Only the profiles and permission sets below can run it: the flow requires extra permission to run."
      : (automatic ? `It starts by itself (${readableApiValue(trigger)}), for whoever causes the change; no one runs it by hand.`
      : "Anyone with the Run Flows permission (or a Flow User license) can run it.");
    const automation = context.automation;
    const list = (title, part, item) => h("section", {className: "flow-intelligence__dependency-group"},
      h("h3", null, h("span", null, title), h("span", {className: "flow-intelligence__count"}, part?.value ? part.value.length : "–")),
      part?.error ? h("p", {className: "flow-intelligence__muted"}, `Unavailable: ${part.error.message}`)
      : (part?.value?.length ? h("ul", null, part.value.map(entry => h("li", {key: entry.id || entry.name, className: "flow-intelligence__dependency-item"}, item(entry))))
      : h("p", {className: "flow-intelligence__muted"}, "None on this object.")));
    const state = active => h("span", {className: `flow-intelligence__run-state flow-intelligence__run-state--${active ? "active" : "inactive"}`}, active ? "Active" : "Inactive");
    return h("div", null,
      h("section", {className: "flow-intelligence__dependency-group flow-intelligence__access"},
        h("h3", null, h("span", null, "Who can run this flow", h("span", {className: "flow-intelligence__source-badge"}, "Salesforce"))),
        h("div", {className: "flow-intelligence__facts"},
          [["Runs in", run.runsAs], ["Restricted to listed profiles and permission sets", run.restricted == null ? "Not set in this version" : (run.restricted ? "Yes" : "No")]]
            .map(([name, value]) => h("div", {className: "flow-intelligence__fact", key: name}, h("span", null, name), h("strong", null, value)))),
        h("p", null, who),
        context.accessError ? h("p", {className: "flow-intelligence__muted"}, `Profiles and permission sets: unavailable (${context.accessError.message}).`)
        : (sources.length ? h("ul", {className: "flow-intelligence__access-list"}, sources.map(source => h("li", {key: source.id},
          h("span", {className: "flow-intelligence__source-badge"}, source.kind), h("strong", null, source.name),
          setupLink(source) ? h("a", {href: setupLink(source), target: "_blank", rel: "noopener noreferrer"}, "Open in Setup") : null)))
        : h("p", {className: "flow-intelligence__muted"}, "No profile or permission set lists this flow (SetupEntityAccess)."))),
      automation ? h("div", null,
        h("div", {className: "flow-intelligence__logic-note"},
          h("strong", null, `Other automation on ${automation.label}: `),
          "when a record is saved, Salesforce runs before-save flows, before triggers, validation rules, after triggers, workflow rules, then after-save flows."),
        h("div", {className: "flow-intelligence__groups"},
          list("Record-triggered flows", automation.flows, flow => [
            h("a", {key: "name", href: `flow-intelligence.html?${new URLSearchParams({host: sfHost || "", flowDefId: flow.id})}`}, flow.label),
            flow.id === (result.model.identity.definitionId || this.state.selectedDefinition?.DurableId) ? h("small", {key: "this"}, " · this flow") : null,
            h("small", {key: "trigger"}, ` · ${readableApiValue(flow.trigger)} `), h("span", {key: "state"}, state(flow.active))]),
          list("Apex triggers", automation.triggers, trigger => [h("strong", {key: "name"}, trigger.name), " ", h("span", {key: "state"}, state(trigger.active))]),
          list("Workflow rules", automation.workflowRules, rule => h("strong", null, rule.name)),
          list("Validation rules", automation.validationRules, rule => [h("strong", {key: "name"}, rule.name), " ", h("span", {key: "state"}, state(rule.active))])))
      : (context.automationError ? h("p", {className: "flow-intelligence__muted"}, `Object automation: unavailable (${context.automationError.message}).`)
      : h("p", {className: "flow-intelligence__muted"}, "This flow does not start from a record change, so there is no object automation to compare.")));
  }

  renderImpact(result) {
    const usedBy = result.nativeDependencies?.usedBy || [];
    const staticTargets = REFERENCE_GROUPS.flatMap(([group, label]) =>
      (result.model.references[group] || []).map(apiName => ({group: label, apiName})));
    return h("div", {className: "flow-intelligence__impact"},
      h("div", {className: "flow-intelligence__logic-note"},
        "Impact includes only Salesforce-reported reverse dependencies and components referenced by the selected Flow. It is not a complete blast radius."),
      h("section", {className: "flow-intelligence__impact-section"},
        h("h3", null, `Verified Used By (${usedBy.length})`),
        usedBy.length ? h("ul", null, usedBy.map(item => h("li", {key: item.relationship.id},
          h("strong", null, item.component.apiName),
          h("span", null, `${item.component.type} · Native Salesforce dependency`),
          this.renderEvidence(item.evidence, item.evidence.id))))
        : h("div", {className: "flow-intelligence__inline-empty"},
          h("strong", null, "No verified reverse dependencies were returned."),
          h("span", null, result.nativeDependencies?.errors?.usedBy
            || "This is incomplete evidence and does not prove that changing the Flow has no impact."))),
      h("section", {className: "flow-intelligence__impact-section"},
        h("h3", null, `Referenced Components (${staticTargets.length})`),
        staticTargets.length ? h("ul", null, staticTargets.map(item =>
          h("li", {key: `${item.group}:${item.apiName}`},
            h("strong", null, item.apiName), h("span", null, `${item.group} · Parsed/static reference`))))
        : h("p", {className: "flow-intelligence__muted"}, result.inventoryOnly
          ? result.limitation : "No parsed references were found; dynamic references may remain unresolved."))
    );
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

  renderReport(result) {
    const target = selectedSalesforceTarget(result, this.state.selectedDefinition);
    return h("div", {className: "flow-intelligence__report"},
      h("div", {className: "flow-intelligence__source-heading"},
        h("div", null, h("h2", null, "Developer/Admin Flow Report"),
          h("p", null, "Generated locally from verified Flow facts, relationships, evidence, and explicit limitations.")),
        h("div", {className: "flow-intelligence__source-actions"},
          h("button", {type: "button", className: "slds-button slds-button_neutral", onClick: this.copyReport},
            this.state.reportCopyState || "Copy Report"),
          h("button", {type: "button", className: "slds-button slds-button_neutral", onClick: this.downloadReport}, "Download Report"),
          target ? h("a", {className: "slds-button slds-button_neutral",
            href: target.url,
            target: "_blank",
            rel: "noopener noreferrer"}, target.label) : null
        )
      ),
      h("pre", {className: "flow-intelligence__report-output"}, this.reportText())
    );
  }

  renderResult() {
    const {result, tab} = this.state;
    if (!result) return null;
    let content = null;
    if (tab === "overview") content = this.renderOverview(result);
    if (tab === "diagram") content = this.renderDiagram(result);
    if (tab === "tree") content = this.renderLogic(result);
    if (tab === "dependencies") content = this.renderDependencies(result);
    if (tab === "access") content = this.renderAccess(result);
    if (tab === "impact") content = this.renderImpact(result);
    if (tab === "risks") content = this.renderRisks(result);
    if (tab === "report") content = this.renderReport(result);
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
          h("p", null, "Search for a Flow above to inspect its logic, dependencies, deterministic risks, and reports.")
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
      ),
      h(ContextualAiPanel, {
        open: this.state.aiOpen,
        context: this.state.aiContext,
        question: this.state.aiQuestion,
        onQuestionChange: aiQuestion => this.setState({aiQuestion}),
        onExplain: this.explainAI,
        onCancel: this.cancelAI,
        onClose: this.closeAI,
        onViewEvidence: () => this.setState({aiOpen: false,
          tab: this.state.aiContext?.contextType === AI_CONTEXT_TYPES.IMPACT ? "impact" : "dependencies"}),
        response: this.state.aiResponse,
        error: this.state.aiError,
        generating: this.state.aiGenerating,
        providerName: this.aiProvider?.name,
        settingsUrl: contextualAIOptionsUrl(sfHost)
      })
    );
  }
}

// eslint-disable-next-line react/no-deprecated -- this extension bundles React 15.
initButton(sfHost, true);
ReactDOM.render(h(App), document.getElementById("root"));
