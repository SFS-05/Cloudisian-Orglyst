/* global React ReactDOM initButton dagre */
import {sfConn, apiVersion} from "./inspector.js";
import {
  SalesforceCapabilityLayer, Metadata360Service, METADATA_360_TYPES, METADATA_360_TYPE_LABELS, findMetadata360Match,
  ImpactAnalysisService, IMPACT_CONFIDENCE, IMPACT_SCAN_DEFAULTS, IMPACT_MAX_DEPTH, buildDeploymentScope,
  buildImpactGraphModel, layoutImpactGraph, GRAPH_BOX_LIMIT, GRAPH_BOX_KINDS,
  dependencyExplorerHref, CacheStore, MemoryStorage
} from "./shared/index.js";
import {PageHeader} from "./components/PageHeader.js";
import {UserInfoModel, generatePackageXml, copyToClipboard} from "./utils.js";

const h = React.createElement;
const params = new URLSearchParams(location.search);
const sfHost = params.get("host");
const orgName = sfHost?.split(".")[0]?.toUpperCase() || "";
const DIRECTIONS = {usedBy: "What it affects", dependsOn: "What it needs"};
// Deep links (popup, Metadata 360, Dependencies Explorer): ?type=<type>&q=<API name or Id>[&direction=usedBy|dependsOn][&depth=1..3]
const linked = {
  type: METADATA_360_TYPES.includes(params.get("type")) ? params.get("type") : null,
  query: (params.get("q") || "").trim().slice(0, 255),
  direction: ["usedBy", "dependsOn"].includes(params.get("direction")) ? params.get("direction") : null,
  depth: Number(params.get("depth")) || null
};

function dateTime(value) { return value ? new Date(value).toLocaleString() : "Unavailable"; }
function typeLabel(type) { return METADATA_360_TYPE_LABELS[type] || type || "Unknown"; }
function levelClass(value) { return String(value || "unknown").toLowerCase().replaceAll(" ", "-"); }
function isSalesforceId(value) { return /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/.test(value || ""); }
function truncateLabel(value, max = 30) {
  const text = String(value || "");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
function edgePath(points) {
  return points.map((point, index) => `${index ? "L" : "M"}${point.x} ${point.y}`).join(" ");
}

/** Setup URL for a scanned component, or null when Salesforce has no stable page for it. */
function setupUrl(component) {
  if (!sfHost) return null;
  const base = `https://${sfHost}`;
  const {type, id, apiName} = component;
  const parent = typeof apiName === "string" && apiName.includes(".") ? apiName.split(".")[0] : null;
  switch (type) {
    case "Flow": return `${base}/lightning/setup/Flows/home`;
    case "ApexClass": return id ? `${base}/lightning/setup/ApexClasses/page?address=${encodeURIComponent(`/${id}`)}` : null;
    case "ApexTrigger": return id ? `${base}/lightning/setup/ApexTriggers/page?address=${encodeURIComponent(`/${id}`)}` : null;
    case "CustomObject": return apiName ? `${base}/lightning/setup/ObjectManager/${encodeURIComponent(apiName)}/Details/view` : null;
    case "CustomField": return parent
      ? (id && isSalesforceId(id)
        ? `${base}/lightning/setup/ObjectManager/${encodeURIComponent(parent)}/FieldsAndRelationships/${encodeURIComponent(id)}/view`
        : `${base}/lightning/setup/ObjectManager/${encodeURIComponent(parent)}/FieldsAndRelationships/view`)
      : null;
    case "ValidationRule": return parent ? `${base}/lightning/setup/ObjectManager/${encodeURIComponent(parent)}/ValidationRules/view` : null;
    case "Layout": return parent ? `${base}/lightning/setup/ObjectManager/${encodeURIComponent(parent)}/PageLayouts/view` : null;
    case "ApexPage": return id ? `${base}/lightning/setup/VisualforcePages/page?address=${encodeURIComponent(`/${id}`)}` : null;
    case "ApexComponent": return id ? `${base}/lightning/setup/VisualforceComponents/page?address=${encodeURIComponent(`/${id}`)}` : null;
    case "StaticResource": return id ? `${base}/lightning/setup/StaticResources/page?address=${encodeURIComponent(`/${id}`)}` : null;
    case "AuraComponent": return id ? `${base}/lightning/setup/LightningComponents/page?address=${encodeURIComponent(`/${id}`)}` : null;
    case "LightningWebComponent": return id ? `${base}/lightning/setup/LightningWebComponents/page?address=${encodeURIComponent(`/${id}`)}` : null;
    case "EmailTemplate": return id ? `${base}/lightning/setup/EmailTemplates/page?address=${encodeURIComponent(`/${id}`)}` : null;
    case "CustomLabel": return id ? `${base}/lightning/setup/CustomLabels/page?address=${encodeURIComponent(`/${id}`)}` : null;
    case "FlexiPage": return id ? `${base}/lightning/setup/FlexiPages/page?address=${encodeURIComponent(`/${id}`)}` : null;
    case "GlobalValueSet": return `${base}/lightning/setup/PicklistValueSets/home`;
    case "PermissionSet": return id ? `${base}/lightning/setup/PermSets/${encodeURIComponent(id)}/summary` : null;
    case "Profile": return id ? `${base}/lightning/setup/EnhancedProfiles/page?address=${encodeURIComponent(`/${id}`)}` : null;
    default: return null;
  }
}

function metadata360Link(component) {
  if (!METADATA_360_TYPES.includes(component.type)) return null;
  const q = component.apiName || component.id;
  if (!q) return null;
  const query = new URLSearchParams({host: sfHost || "", type: component.type, q});
  return `metadata-360.html?${query}`;
}

class App extends React.Component {
  constructor(props) {
    super(props);
    this.state = {service: null,
      impactService: null,
      query: "",
      type: "All",
      results: [],
      sourceStates: {},
      searching: false,
      searchComplete: false,
      searchError: null,
      subject: null,
      subjectLabel: null,
      analysis: null,
      analyzing: false,
      analysisError: null,
      direction: linked.direction || "usedBy",
      depth: linked.depth || IMPACT_SCAN_DEFAULTS.maxDepth,
      includeManaged: false,
      copied: false,
      collapsed: new Set(),
      viewMode: "graph",
      expandedGroups: new Set(),
      graphOverride: false,
      userInfoLoading: false};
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
      this.setState({service: new Metadata360Service({capabilities, orgId: sfHost, cacheStore}),
        impactService: new ImpactAnalysisService({capabilities, orgId: sfHost})},
      () => this.openLinked());
    } catch (analysisError) {
      if (this.mounted) this.setState({analysisError});
    }
  }

  /** Opens the deep-linked component when the search returns exactly it. */
  openLinked() {
    if (!linked.query) return;
    this.setState({query: linked.query, type: linked.type || this.state.type}, async () => {
      if (!linked.type) return;
      await this.search(false);
      const match = findMetadata360Match(this.state.results, linked.query);
      if (match && this.mounted) this.choose(match);
    });
  }

  search = async forceRefresh => {
    const {service, query, type} = this.state;
    if (!service || !query.trim()) return;
    this.controller?.abort();
    this.controller = new AbortController();
    this.setState({searching: true, searchComplete: false, results: [], sourceStates: {}, searchError: null});
    try {
      const response = await service.search(query, {type, forceRefresh, signal: this.controller.signal, limit: 30});
      if (this.mounted) {
        this.setState({searching: false,
          searchComplete: true,
          results: response.results,
          sourceStates: response.sourceStates});
      }
    } catch (searchError) {
      if (this.mounted && !this.controller.signal.aborted) {
        this.setState({searching: false, searchComplete: true, searchError});
      }
    }
  };

  clearSearch = () => {
    this.controller?.abort();
    this.setState({query: "", results: [], sourceStates: {}, searchComplete: false, searchError: null});
  };

  choose = item => {
    const component = item.component;
    this.setState({subject: {id: component.id,
      type: component.type,
      apiName: component.apiName,
      namespace: component.namespace || null},
    subjectLabel: component.label || component.apiName,
    results: [],
    searchComplete: false,
    analysis: null,
    analysisError: null,
    copied: false,
    collapsed: new Set(),
    expandedGroups: new Set(),
    graphOverride: false},
    () => this.analyze(false));
  };

  /** Re-centers the scan on a graph node — the explorer's drill-down, one click away. */
  recenter = node => {
    this.setState({subject: {id: node.id, type: node.type, apiName: node.apiName, namespace: node.namespace || null},
      subjectLabel: node.apiName,
      analysis: null,
      analysisError: null,
      copied: false,
      collapsed: new Set(),
      expandedGroups: new Set(),
      graphOverride: false},
    () => this.analyze(false));
  };

  analyze = async forceRefresh => {
    const {impactService, subject, depth} = this.state;
    if (!impactService || !subject) return;
    this.controller?.abort();
    this.controller = new AbortController();
    this.setState({analyzing: true, analysisError: null, copied: false});
    try {
      const analysis = await impactService.analyze(subject, {depth, forceRefresh, signal: this.controller.signal});
      if (this.mounted && !this.controller.signal.aborted) this.setState({analysis, analyzing: false});
    } catch (analysisError) {
      if (this.mounted && !this.controller.signal.aborted) this.setState({analyzing: false, analysisError});
    }
  };

  setDirection = direction => this.setState({direction, copied: false});

  setDepth = event => this.setState({depth: Number(event.target.value) || IMPACT_SCAN_DEFAULTS.maxDepth}, () => this.analyze(false));

  toggleGroup = key => {
    const collapsed = new Set(this.state.collapsed);
    if (collapsed.has(key)) collapsed.delete(key);
    else collapsed.add(key);
    this.setState({collapsed});
  };

  toggleGraphGroup = groupKey => {
    const expandedGroups = new Set(this.state.expandedGroups);
    if (expandedGroups.has(groupKey)) expandedGroups.delete(groupKey);
    else expandedGroups.add(groupKey);
    this.setState({expandedGroups});
  };

  deploymentScope() {
    const {analysis, direction, includeManaged} = this.state;
    if (!analysis) return null;
    return buildDeploymentScope(analysis.subject, analysis.nodes, {direction, includeManaged});
  }

  packageXml() {
    const scope = this.deploymentScope();
    if (!scope) return "";
    return generatePackageXml(scope.membersByType, {includeXmlDeclaration: true, sortTypes: true, skipEmptyTypes: true});
  }

  copyPackageXml = () => {
    copyToClipboard(this.packageXml());
    this.setState({copied: true});
  };

  downloadPackageXml = () => {
    const packageXml = this.packageXml();
    if (!packageXml) return;
    const blob = new Blob([packageXml], {type: "text/xml"});
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    const name = String(this.state.subject?.apiName || "component").replace(/[^a-zA-Z0-9]/g, "_");
    anchor.download = `package_impact_${name}_${this.state.direction}_${new Date().toISOString().split("T")[0]}.xml`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);
  };

  // --- rendering -----------------------------------------------------------------

  renderSearch() {
    const unavailable = Object.entries(this.state.sourceStates).filter(([, state]) => state.state === "unavailable");
    return h("section", {className: "ia-card ia-hero"},
      h("div", {className: "ia-hero__head"},
        h("div", {className: "ia-hero__copy"},
          h("span", {className: "ia-eyebrow"}, "Salesforce change intelligence"),
          h("h1", null, "Impact Analysis"),
          h("p", {className: "ia-muted"},
            "Pick a component to see what a change would affect: a dependency graph with confirmed and possible references, "
            + "coverage and confidence by metadata type, and the deployment scope — every claim linked to its Salesforce source."))),
      h("div", {className: "ia-search"},
        h("div", {className: "ia-search__heading"},
          h("div", null, h("span", {className: "ia-step"}, "Start here"), h("h2", null, "Choose a component")),
          h("span", {className: "ia-live"}, h("span", {"aria-hidden": "true"}), "Live Salesforce data")),
        h("div", {className: "ia-search__grid"},
          h("div", {className: "ia-field"}, h("label", {htmlFor: "ia-type"}, "Component type"),
            h("select", {id: "ia-type",
              value: this.state.type,
              onChange: event => this.setState({type: event.target.value, results: [], searchComplete: false})},
            h("option", {value: "All"}, "All supported types"),
            METADATA_360_TYPES.map(type => h("option", {key: type, value: type}, typeLabel(type))))),
          h("div", {className: "ia-field"}, h("label", {htmlFor: "ia-query"}, "Name or Salesforce ID"),
            h("input", {id: "ia-query",
              type: "search",
              maxLength: 255,
              placeholder: "For example: Account.Industry, Account, MyFlow",
              value: this.state.query,
              onChange: event => this.setState({query: event.target.value}),
              onKeyDown: event => {
                if (event.key === "Enter") this.search(false);
                if (event.key === "Escape") this.clearSearch();
              }})),
          h("div", {className: "ia-search__actions"},
            this.state.query ? h("button", {type: "button",
              className: "slds-button slds-button_neutral",
              disabled: this.state.searching,
              onClick: this.clearSearch}, "Clear") : null,
            h("button", {type: "button",
              className: "slds-button slds-button_brand",
              disabled: !this.state.service || !this.state.query.trim() || this.state.searching,
              onClick: () => this.search(false)}, this.state.searching ? "Searching..." : "Search Salesforce"))),
        h("div", {className: "ia-search__meta"},
          h("p", {className: "ia-muted"}, "Search by label, API name, or Salesforce ID. Any component with a Salesforce ID can be scanned."),
          h("span", null, "Enter to search · Esc to clear"))),
      unavailable.length ? h("div", {className: "ia-notice", role: "status"},
        unavailable.map(([type]) => h("span", {key: type, className: "ia-badge ia-badge--unknown"}, `${typeLabel(type)} unavailable`))) : null,
      this.state.searchError ? h("div", {className: "ia-notice ia-notice--error", role: "alert"},
        h("strong", null, "Search unavailable. "),
        this.state.searchError.message || "Salesforce could not search the selected source.") : null,
      this.state.results.length ? h("div", {className: "ia-results", role: "listbox", "aria-label": "Component search results"},
        this.state.results.map(item => h("button", {key: item.component.key,
          type: "button",
          role: "option",
          className: "ia-result",
          onClick: () => this.choose(item)},
        h("strong", null, item.component.label || item.component.apiName),
        h("small", null, `${typeLabel(item.component.type)} · ${item.component.apiName} · ${item.status}`)))) : null,
      this.state.searchComplete && !this.state.results.length && !this.state.searchError
        ? h("div", {className: "ia-notice"}, "No matching component was returned by the available Salesforce sources. This is not a claim that the component does not exist in an unavailable source.") : null);
  }

  metric(label, value, title = null) {
    return h("div", {className: "ia-metric", key: label, title: title || undefined},
      h("small", null, label), h("strong", null, value));
  }

  renderSubject() {
    const {subject, subjectLabel, analysis, analyzing} = this.state;
    const summary = analysis?.summary;
    const classicLink = subject && dependencyExplorerHref({type: subject.type, id: subject.id, apiName: subject.apiName}, sfHost);
    const m360 = subject ? metadata360Link(subject) : null;
    const setup = subject ? setupUrl(subject) : null;
    return h("section", {className: "ia-card"},
      h("div", {className: "ia-subject"},
        h("div", {className: "ia-subject__head"},
          h("div", {className: "ia-subject__identity"},
            h("span", {className: "ia-eyebrow"}, "Subject"),
            h("h2", null, subjectLabel || subject.apiName),
            h("p", {className: "ia-subject__api"}, subject.apiName),
            h("div", {className: "ia-subject__badges"},
              h("span", {className: "ia-badge"}, typeLabel(subject.type)),
              subject.namespace ? h("span", {className: "ia-badge ia-badge--managed"}, `Managed · ${subject.namespace}`) : null,
              summary ? h("span", {className: `ia-badge ia-badge--${levelClass(summary.level)}`}, `Impact ${summary.level}`) : null)),
          h("div", {className: "ia-subject__actions"},
            h("button", {type: "button",
              className: "slds-button slds-button_brand",
              disabled: analyzing,
              onClick: () => this.analyze(true)}, analyzing ? "Scanning..." : "Rescan"),
            setup ? h("a", {className: "ia-link", href: setup, target: "_blank", rel: "noopener noreferrer"}, "Open in Salesforce") : null,
            m360 ? h("a", {className: "ia-link", href: m360, target: "_blank", rel: "noopener noreferrer"}, "Metadata 360") : null,
            classicLink ? h("a", {className: "ia-link", href: classicLink, target: "_blank", rel: "noopener noreferrer"}, "Classic explorer") : null)),
        summary ? h("div", {className: "ia-statement"},
          h("span", {className: `ia-badge ia-badge--${levelClass(summary.level)}`}, summary.level),
          h("p", null, summary.reason, " ", "A low count is not proof of safety — see coverage and gaps below.")) : null,
        analysis ? h("p", {className: "ia-scan-meta"},
          `Scanned ${dateTime(analysis.scannedAt)} · ${analysis.depth} level${analysis.depth === 1 ? "" : "s"} deep · Sources: Tooling API MetadataComponentDependency, Tooling API field definitions`)
        : null),
      analysis ? h("div", {className: "ia-metrics", role: "list", "aria-label": "Impact summary"},
        this.metric("Confirmed references", summary.confirmedReferences, "Components the native dependency index records as referencing this one"),
        this.metric("Direct (level 1)", summary.directReferences, "Confirmed references one hop away"),
        this.metric("Possible references", summary.possibleReferences, "Derived from field definitions; confirm before a change"),
        this.metric("Automation", summary.automationReferences, "Confirmed references from flows, Apex and validation rules"),
        this.metric("Managed", summary.managedReferences, "References involving a managed package namespace")) : null);
  }

  renderControls() {
    const {analysis, direction, depth, viewMode} = this.state;
    const counts = {usedBy: 0, dependsOn: 0};
    for (const node of analysis.nodes) counts[node.direction] += 1;
    return h("div", {className: "ia-controls"},
      h("div", {className: "ia-segment", role: "group", "aria-label": "Dependency direction"},
        Object.entries(DIRECTIONS).map(([value, label]) => h("button", {key: value,
          type: "button",
          "aria-pressed": direction === value ? "true" : "false",
          onClick: () => this.setDirection(value)},
        label, " ", h("span", {className: "ia-count"}, counts[value])))),
      h("label", {className: "ia-depth"}, "Scan depth",
        h("select", {value: depth, onChange: this.setDepth, "aria-label": "Scan depth"},
          Array.from({length: IMPACT_MAX_DEPTH}, (_, index) => index + 1)
            .map(value => h("option", {key: value, value}, `${value} level${value === 1 ? "" : "s"}`)))),
      h("div", {className: "ia-segment ia-segment--view", role: "group", "aria-label": "View"},
        ["graph", "list"].map(value => h("button", {key: value,
          type: "button",
          "aria-pressed": viewMode === value ? "true" : "false",
          onClick: () => this.setState({viewMode: value})},
        value === "graph" ? "Graph" : "List"))),
      h("span", {className: "ia-muted"}, direction === "usedBy"
        ? "Components that reference the subject: what could break."
        : "Components the subject references: what it cannot work without."));
  }

  renderNode(node) {
    const setup = setupUrl(node);
    const m360 = metadata360Link(node);
    return h("li", {key: node.key, className: "ia-node"},
      h("div", {className: "ia-node__main"},
        h("span", {className: "ia-node__name", title: node.apiName}, node.apiName),
        h("span", {className: "ia-node__via"},
          `${node.direction === "usedBy" ? "references" : "referenced by"} ${node.via.map(via => via.apiName).slice(0, 3).join(", ")}${node.via.length > 3 ? ` +${node.via.length - 3} more` : ""}`),
        h("span", {className: "ia-node__chips"},
          h("span", {className: `ia-conf ia-conf--${node.confidence}`,
            title: node.confidence === IMPACT_CONFIDENCE.CONFIRMED
              ? "Recorded in Salesforce's native dependency index"
              : "Derived from field definitions — confirm before relying on it"},
          node.confidence === IMPACT_CONFIDENCE.CONFIRMED ? "Confirmed" : "Possible"),
          node.namespace ? h("span", {className: "ia-badge ia-badge--managed", title: "Managed package namespace"}, node.namespace) : null,
          node.repeated ? h("span", {className: "ia-pill", title: "Also reached through another path; not expanded again"}, "seen earlier") : null,
          node.dynamic ? h("span", {className: "ia-pill", title: "No Salesforce ID exposed; cannot be traced further"}, "not traceable") : null,
          node.pills.map(pill => h("span", {key: pill.label, className: "ia-pill"}, pill.label)))),
      h("div", {className: "ia-node__actions"},
        node.id ? h("button", {type: "button", className: "ia-link", onClick: () => this.recenter(node)}, "Analyze") : null,
        setup ? h("a", {className: "ia-link", href: setup, target: "_blank", rel: "noopener noreferrer"}, "Salesforce") : null,
        m360 ? h("a", {className: "ia-link", href: m360, target: "_blank", rel: "noopener noreferrer"}, "360") : null));
  }

  /** One box in the graph: the subject, a component, or an expandable level × type group. */
  renderBox(box) {
    const isGroup = box.kind === GRAPH_BOX_KINDS.GROUP;
    const isSubject = box.kind === GRAPH_BOX_KINDS.SUBJECT;
    const node = box.node;
    const clickable = isGroup || (node && node.id);
    const classes = ["ia-box", `ia-box--${box.kind}`];
    if (node?.dynamic) classes.push("ia-box--dynamic");
    const viaText = node?.via?.length ? ` — via ${node.via.map(via => via.apiName).slice(0, 3).join(", ")}` : "";
    const title = isGroup
      ? `${box.count} ${typeLabel(box.type)} components — click to expand`
      : isSubject ? "Scan subject" : `${box.label} (${typeLabel(box.sublabel)})${viaText}${node?.dynamic ? " — no Salesforce ID; cannot be traced further" : ""}`;
    return h("g", {key: box.key,
      className: classes.join(" "),
      transform: `translate(${box.x}, ${box.y})`,
      onClick: isGroup ? () => this.toggleGraphGroup(box.groupKey)
        : clickable ? () => this.recenter(node) : undefined,
      role: clickable ? "button" : undefined,
      tabIndex: clickable ? 0 : undefined,
      onKeyDown: clickable ? event => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        if (isGroup) this.toggleGraphGroup(box.groupKey);
        else this.recenter(node);
      } : undefined},
    h("title", null, title),
    h("rect", {width: box.width, height: box.height, rx: 8}),
    h("circle", {className: "ia-port", cx: box.width / 2, cy: 0, r: 4}),
    h("circle", {className: "ia-port", cx: box.width / 2, cy: box.height, r: 4}),
    h("text", {className: "ia-box__label", x: box.width / 2, y: box.height / 2 - 5},
      isGroup ? `+ ${typeLabel(box.label)}` : truncateLabel(box.label)),
    h("text", {className: "ia-box__sub", x: box.width / 2, y: box.height / 2 + 14},
      isGroup ? box.sublabel : typeLabel(box.sublabel)));
  }

  /** The layered graph picture; dagre lays it out, SVG draws it. */
  renderGraphView(model) {
    const layout = layoutImpactGraph(model, dagre);
    return h("div", null,
      h("div", {className: "ia-canvas"},
        h("svg", {className: "ia-graphviz",
          width: layout.width,
          height: layout.height,
          viewBox: `0 0 ${layout.width} ${layout.height}`,
          role: "img",
          "aria-label": "Dependency graph"},
        h("defs", null,
          h("marker", {id: "ia-arrow",
            viewBox: "0 0 10 10",
            refX: 9,
            refY: 5,
            markerWidth: 7,
            markerHeight: 7,
            orient: "auto-start-reverse"},
          h("path", {d: "M 0 0 L 10 5 L 0 10 z", className: "ia-edge__head"}))),
        layout.edges.map((edge, index) => h("path", {key: index,
          className: `ia-edge ia-edge--${edge.confidence}`,
          d: edgePath(edge.points),
          fill: "none",
          markerEnd: "url(#ia-arrow)"})),
        layout.boxes.map(box => this.renderBox(box)))),
      h("p", {className: "ia-legend"},
        h("span", null, h("span", {className: "ia-legend__line"}), " Confirmed — in Salesforce's dependency index"),
        h("span", null, h("span", {className: "ia-legend__line ia-legend__line--possible"}), " Possible — derived, confirm before acting"),
        model.groupedTypes ? h("span", null, "Dashed boxes group many components; click to expand.") : null));
  }

  /** Graph when it is readable, the list when honesty requires it. */
  renderGraphPanel() {
    const {analysis, direction, viewMode, graphOverride} = this.state;
    const nodes = analysis.nodes.filter(node => node.direction === direction);
    const state = analysis.sourceStates[direction];
    if (state?.state === "unavailable") {
      return h("div", {className: "ia-empty"},
        h("h3", null, `${DIRECTIONS[direction]}: unavailable`),
        h("p", null, state.reason || state.error?.message || "Salesforce did not return this dependency direction.",
          " Absence is not inferred — the other direction and the coverage gaps below still apply."));
    }
    if (!nodes.length) {
      return h("div", {className: "ia-empty"},
        h("h3", null, direction === "usedBy" ? "No confirmed references" : "No confirmed dependencies"),
        h("p", null, "Salesforce's dependency index returned nothing for this direction at the scanned depth. ",
          "Standard objects and fields, dynamic references, managed-package internals and external integrations are not in the index — see coverage and gaps below."));
    }
    const model = buildImpactGraphModel(analysis, direction, this.state.expandedGroups);
    const overLimit = model.boxes.length > GRAPH_BOX_LIMIT;
    if (viewMode === "list" || (overLimit && !graphOverride)) {
      return h("div", null,
        overLimit && viewMode === "graph" && !graphOverride ? h("div", {className: "ia-notice"},
          `${model.boxes.length} boxes even after grouping — a graph this size would not be readable, so the list is shown. `,
          "Narrow the scan depth, or ",
          h("button", {type: "button", className: "ia-link", onClick: () => this.setState({graphOverride: true})}, "show the graph anyway"),
          ".") : null,
        this.renderList());
    }
    return h("div", null,
      this.renderGraphView(model),
      state?.truncated ? h("div", {className: "ia-notice"}, "This direction hit the scan bound and is truncated; the real graph is larger.") : null);
  }

  renderList() {
    const {analysis, direction, collapsed} = this.state;
    const nodes = analysis.nodes.filter(node => node.direction === direction);
    const state = analysis.sourceStates[direction];
    const levels = [...new Set(nodes.map(node => node.depth))].sort((left, right) => left - right);
    return h("div", {className: "ia-graph"},
      levels.map(level => {
        const levelNodes = nodes.filter(node => node.depth === level);
        const byType = new Map();
        for (const node of levelNodes) {
          if (!byType.has(node.type)) byType.set(node.type, []);
          byType.get(node.type).push(node);
        }
        const groups = [...byType.entries()].sort((left, right) => right[1].length - left[1].length || left[0].localeCompare(right[0]));
        return h("div", {key: level, className: "ia-level"},
          h("div", {className: "ia-level__head"},
            h("h3", null, `Level ${level} — ${level === 1 ? "direct" : "downstream"}`),
            h("span", {className: "ia-level__hint"}, `${levelNodes.length} component${levelNodes.length === 1 ? "" : "s"}`)),
          groups.map(([type, groupNodes]) => {
            const groupKey = `${direction}:${level}:${type}`;
            const isCollapsed = collapsed.has(groupKey);
            return h("div", {key: groupKey, className: "ia-group"},
              h("button", {type: "button",
                className: "ia-group__head",
                "aria-expanded": isCollapsed ? "false" : "true",
                onClick: () => this.toggleGroup(groupKey)},
              h("span", {className: `ia-group__arrow${isCollapsed ? "" : " is-open"}`, "aria-hidden": "true"}, "▶"),
              h("span", {className: "ia-group__type"}, typeLabel(type)),
              h("span", {className: "ia-group__count"}, groupNodes.length)),
              isCollapsed ? null : h("ul", {className: "ia-nodes"}, groupNodes.map(node => this.renderNode(node))));
          }));
      }),
      state?.truncated ? h("div", {className: "ia-notice"}, "This direction hit the scan bound and is truncated; the real graph is larger.") : null);
  }

  renderCoverage() {
    const {analysis} = this.state;
    return h("section", {className: "ia-card ia-coverage"},
      h("h2", null, "Coverage & confidence by metadata type"),
      h("p", {className: "ia-muted"}, "How much of each metadata type Salesforce's dependency index can see. ",
        "Observed counts come from this scan; coverage and notes are the standing behavior of the index."),
      h("table", {className: "ia-coverage__table"},
        h("thead", null, h("tr", null,
          h("th", null, "Metadata type"),
          h("th", null, "Coverage"),
          h("th", null, "Observed"),
          h("th", null, "What it means"))),
        h("tbody", null, analysis.coverage.types.map(row => h("tr", {key: row.type},
          h("td", null, typeLabel(row.type)),
          h("td", null, h("span", {className: `ia-cov ia-cov--${row.coverage}`}, row.coverage)),
          h("td", null, row.observed || "—"),
          h("td", {className: "ia-coverage__note"}, row.note))))),
      h("div", {className: "ia-gaps"},
        h("h3", null, "Coverage gaps — read before acting"),
        h("ul", null, analysis.coverage.gaps.map((gap, index) => h("li", {key: index}, gap)))));
  }

  renderDeployment() {
    const scope = this.deploymentScope();
    if (!scope) return null;
    const packageXml = this.packageXml();
    const types = [...scope.membersByType.entries()].sort((left, right) => left[0].localeCompare(right[0]));
    return h("section", {className: "ia-card ia-deploy"},
      h("div", {className: "ia-deploy__bar"},
        h("div", null,
          h("h2", null, "Deployment scope"),
          h("p", {className: "ia-muted"},
            `package.xml for the subject plus its "${DIRECTIONS[this.state.direction]}" graph — retrieve or deploy the set together.`)),
        h("div", {className: "ia-deploy__actions"},
          h("label", {className: "ia-check"},
            h("input", {type: "checkbox",
              checked: this.state.includeManaged,
              onChange: event => this.setState({includeManaged: event.target.checked, copied: false})}),
            "Include managed package members"),
          h("button", {type: "button", className: "slds-button slds-button_neutral", onClick: this.copyPackageXml},
            this.state.copied ? "Copied" : "Copy"),
          h("button", {type: "button", className: "slds-button slds-button_brand", onClick: this.downloadPackageXml}, "Download package.xml"))),
      types.length ? h("div", {className: "ia-deploy__types"},
        types.map(([type, members]) => h("span", {key: type, className: "ia-badge", title: `${members.size} member${members.size === 1 ? "" : "s"}`},
          `${typeLabel(type)} · ${members.size}`)))
      : h("div", {className: "ia-notice"}, "Nothing deployable in this direction's graph."),
      scope.excludedManaged || scope.excludedUnresolved ? h("p", {className: "ia-muted"},
        [
          scope.excludedManaged ? `${scope.excludedManaged} managed member${scope.excludedManaged === 1 ? "" : "s"} excluded` : null,
          scope.excludedUnresolved ? `${scope.excludedUnresolved} member${scope.excludedUnresolved === 1 ? "" : "s"} without a deployable name excluded` : null
        ].filter(Boolean).join(" · ") + ".") : null,
      packageXml ? h("pre", {className: "ia-deploy__xml"}, packageXml) : null);
  }

  renderTrust() {
    const {analysis} = this.state;
    return h("section", {className: "ia-card ia-trust"},
      h("h2", null, "Evidence & trust"),
      h("dl", null,
        h("dt", null, "Scanned at"), h("dd", null, dateTime(analysis.scannedAt)),
        h("dt", null, "Sources"), h("dd", null, "Tooling API · MetadataComponentDependency; Tooling API · CustomField definitions"),
        h("dt", null, "Directions"), h("dd", null, Object.entries(analysis.sourceStates)
          .map(([direction, state]) => `${DIRECTIONS[direction]}: ${state.state === "available" ? `available${state.truncated ? " (truncated)" : ""}, ${state.levels} level${state.levels === 1 ? "" : "s"}` : `unavailable${state.error?.message ? ` (${state.error.message})` : ""}`}`)
          .join(" · "))),
      h("h3", null, "Known limitations"),
      h("ul", null, analysis.limitations.map((item, index) => h("li", {key: index}, item))));
  }

  renderAnalysis() {
    const {subject, analysis, analyzing, analysisError} = this.state;
    if (!subject) return null;
    return h("div", null,
      this.renderSubject(),
      analyzing && !analysis ? h("section", {className: "ia-card ia-empty", role: "status"}, "Scanning the dependency graph...") : null,
      analysisError ? h("section", {className: "ia-card ia-empty"},
        h("h2", null, "Unable to scan this component"),
        h("p", null, analysisError.message || "A Salesforce source could not be read."),
        h("button", {type: "button", className: "slds-button slds-button_brand", onClick: () => this.analyze(false)}, "Retry")) : null,
      analysis ? h("section", {className: "ia-card"}, this.renderControls(), this.renderGraphPanel()) : null,
      analysis ? this.renderCoverage() : null,
      analysis ? this.renderDeployment() : null,
      analysis ? this.renderTrust() : null);
  }

  renderWelcome() {
    return h("section", {className: "ia-card ia-empty"},
      h("span", {className: "ia-eyebrow"}, "Before you change it, know what it touches"),
      h("h2", null, "Choose a component to scan"),
      h("p", null, "Teams rarely know what a field or configuration item is connected to before changing it — references are spread across flows, formulas, validation rules, layouts, reports, Apex, packages and integrations. ",
        "Impact Analysis walks Salesforce's dependency index in both directions, derives the references the index does not record, and says plainly what it could not see."));
  }

  render() {
    const busy = Number(this.state.searching) + Number(this.state.analyzing) + Number(this.state.userInfoLoading);
    return h("main", {className: "impact-analysis"},
      h(PageHeader, {pageTitle: "Impact Analysis",
        orgName,
        sfLink: sfHost ? `https://${sfHost}` : "#",
        sfHost,
        spinnerCount: busy,
        ...this.userProps()}),
      h("div", {className: "ia-page"},
        this.renderSearch(),
        this.renderAnalysis(),
        !this.state.subject ? this.renderWelcome() : null,
        h("p", {className: "ia-footer"}, "Impact Analysis combines the Dependencies Explorer's graph walk with change-impact evidence. "
          + "No server-side extension database; every scan is live.")));
  }
}

initButton(sfHost, true);
ReactDOM.render(h(App), document.getElementById("root"));
