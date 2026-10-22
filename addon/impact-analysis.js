/* global React ReactDOM initButton */
import {sfConn, apiVersion} from "./inspector.js";
import {
  SalesforceCapabilityLayer, Metadata360Service, METADATA_360_TYPES, METADATA_360_TYPE_LABELS, findMetadata360Match,
  ImpactAnalysisService, IMPACT_CONFIDENCE,
  CacheStore, MemoryStorage
} from "./shared/index.js";
import {PageHeader} from "./components/PageHeader.js";
import {Spinner} from "./components/Spinner.js";
import {UserInfoModel} from "./utils.js";

const h = React.createElement;
const params = new URLSearchParams(location.search);
const sfHost = params.get("host");
const orgName = sfHost?.split(".")[0]?.toUpperCase() || "";
const DIRECTIONS = {usedBy: "What it affects", dependsOn: "What it needs"};
// Deep links (popup, Metadata 360, Dependencies Explorer): ?type=<type>&q=<API name or Id>[&direction=usedBy|dependsOn]
const linked = {
  type: METADATA_360_TYPES.includes(params.get("type")) ? params.get("type") : null,
  query: (params.get("q") || "").trim().slice(0, 255),
  direction: ["usedBy", "dependsOn"].includes(params.get("direction")) ? params.get("direction") : null
};

function dateTime(value) { return value ? new Date(value).toLocaleString() : "Unavailable"; }
function typeLabel(type) { return METADATA_360_TYPE_LABELS[type] || type || "Unknown"; }
function isSalesforceId(value) { return /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/.test(value || ""); }
function pdfText(value) {
  return String(value || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x20-\x7E]/g, "?").replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function wrapPdfText(value, width = 62) {
  const words = String(value || "").split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const word of words) {
    if (word.length > width) {
      if (line) lines.push(line);
      line = "";
      for (let index = 0; index < word.length; index += width) lines.push(word.slice(index, index + width));
    } else if (`${line} ${word}`.trim().length > width && line) {
      lines.push(line);
      line = word;
    } else line = `${line} ${word}`.trim();
  }
  if (line) lines.push(line);
  return lines.length ? lines : [""];
}

function buildPdf(report) {
  const pageWidth = 842;
  const pageHeight = 595;
  const left = 50;
  const right = pageWidth - left;
  const pages = [];
  let page;
  let y;
  const startPage = first => {
    page = [];
    pages.push(page);
    if (first) {
      y = 525;
      page.push(`BT /F2 22 Tf 0.13 0.17 0.23 rg 1 0 0 1 ${left} ${y} Tm (${pdfText("Impact Analysis")}) Tj ET`);
      const badge = String(report.impact || "Unknown");
      const badgeColor = badge === "Low" ? "0.88 0.97 0.92" : ["High", "Critical"].includes(badge) ? "1 0.91 0.89" : badge === "Medium" ? "1 0.95 0.78" : "0.92 0.94 0.96";
      const badgeText = ["High", "Critical"].includes(badge) ? "0.65 0.22 0.12" : badge === "Medium" ? "0.68 0.31 0.04" : "0.19 0.25 0.32";
      page.push(`${badgeColor} rg 650 516 142 30 re f`);
      page.push(`BT /F2 10 Tf ${badgeText} rg 1 0 0 1 660 527 Tm (${pdfText(`Impact: ${badge}`)}) Tj ET`);
      page.push(`BT /F1 10 Tf 0.38 0.42 0.48 rg 1 0 0 1 ${left} 497 Tm (${pdfText(`${report.subject}  |  ${report.subjectType}`)}) Tj ET`);
      page.push(`BT /F1 10 Tf 0.38 0.42 0.48 rg 1 0 0 1 ${left} 469 Tm (${pdfText(`Scanned: ${report.scannedAt}`)}) Tj ET`);
      y = 430;
    } else {
      y = 548;
      page.push(`BT /F2 11 Tf 0.13 0.17 0.23 rg 1 0 0 1 ${left} ${y} Tm (${pdfText("Impact Analysis")}) Tj ET`);
      page.push(`BT /F1 9 Tf 0.38 0.42 0.48 rg 1 0 0 1 172 ${y} Tm (${pdfText(report.subject)}) Tj ET`);
      page.push(`0.86 0.88 0.91 RG 0.7 w ${left} 533 m ${right} 533 l S`);
      y = 510;
    }
  };
  const ensureSpace = height => {
    if (y - height < 55) {
      startPage(false);
      return true;
    }
    return false;
  };
  const drawSectionTitle = (section, continued = false) => {
    ensureSpace(56);
    const title = `${section.title.toUpperCase()} (${section.nodes.length})${continued ? " - CONTINUED" : ""}`;
    page.push(`BT /F2 9 Tf 0.40 0.44 0.50 rg 1 0 0 1 ${left} ${y} Tm (${pdfText(title)}) Tj ET`);
    page.push(`0.84 0.87 0.90 RG 0.7 w ${left} ${y - 13} m ${right} ${y - 13} l S`);
    y -= 30;
  };
  const drawTableHeader = () => {
    ensureSpace(35);
    page.push(`0.965 0.972 0.98 rg ${left} ${y - 22} ${right - left} 30 re f`);
    for (const [label, x] of [["NAME", 62], ["TYPE", 520], ["STATUS", 645]]) {
      page.push(`BT /F2 8 Tf 0.40 0.44 0.50 rg 1 0 0 1 ${x} ${y - 10} Tm (${label}) Tj ET`);
    }
    y -= 30;
  };
  startPage(true);
  for (const section of report.sections) {
    drawSectionTitle(section);
    if (section.state?.state === "unavailable") {
      if (ensureSpace(24)) drawSectionTitle(section, true);
      const message = section.state.reason || section.state.error?.message || "Salesforce did not return this dependency direction.";
      page.push(`BT /F1 10 Tf 0.20 0.24 0.29 rg 1 0 0 1 ${left} ${y} Tm (${pdfText(`Unavailable: ${message}`)}) Tj ET`);
      y -= 24;
    } else if (!section.nodes.length) {
      if (ensureSpace(24)) drawSectionTitle(section, true);
      const emptyText = section.direction === "dependsOn"
        ? "No dependencies returned. This component does not depend on other components."
        : "No dependencies returned. No components reference this component.";
      page.push(`BT /F1 10 Tf 0.20 0.24 0.29 rg 1 0 0 1 ${left} ${y} Tm (${pdfText(emptyText)}) Tj ET`);
      y -= 24;
    } else {
      drawTableHeader();
      for (const node of section.nodes) {
        const nameLines = wrapPdfText(node.apiName, 62);
        const typeLines = wrapPdfText(node.type, 17);
        const rowHeight = Math.max(34, nameLines.length * 14 + 12, typeLines.length * 14 + 12);
        if (y - rowHeight < 55) {
          startPage(false);
          drawSectionTitle(section, true);
          drawTableHeader();
        }
        nameLines.forEach((line, index) => page.push(`BT /F1 10 Tf 0.16 0.20 0.25 rg 1 0 0 1 62 ${y - 12 - index * 14} Tm (${pdfText(line)}) Tj ET`));
        typeLines.forEach((line, index) => page.push(`BT /F1 10 Tf 0.16 0.20 0.25 rg 1 0 0 1 520 ${y - 12 - index * 14} Tm (${pdfText(line)}) Tj ET`));
        const status = node.confidence === IMPACT_CONFIDENCE.CONFIRMED ? "Confirmed" : "Possible";
        page.push(`BT /F1 10 Tf 0.16 0.20 0.25 rg 1 0 0 1 645 ${y - 12} Tm (${status}) Tj ET`);
        y -= rowHeight;
        page.push(`0.86 0.88 0.91 RG 0.6 w ${left} ${y} m ${right} ${y} l S`);
      }
    }
    y -= 22;
  }
  const objects = [];
  const pageIds = pages.map((_, index) => 5 + index * 2);
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  objects[4] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>";
  pages.forEach((page, index) => {
    const pageId = pageIds[index];
    const contentId = pageId + 1;
    page.push(`0.84 0.87 0.90 RG 0.6 w ${left} 38 m ${right} 38 l S`);
    page.push(`BT /F1 8 Tf 0.48 0.52 0.57 rg 1 0 0 1 ${left} 23 Tm (${pdfText(`Page ${index + 1} of ${pages.length}`)}) Tj ET`);
    const body = page.join("\n");
    objects[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`;
    objects[contentId] = `<< /Length ${body.length} >>\nstream\n${body}\nendstream`;
  });
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (let id = 1; id < objects.length; id += 1) {
    offsets[id] = pdf.length;
    pdf += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id += 1) pdf += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  return `${pdf}trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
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

class App extends React.Component {
  constructor(props) {
    super(props);
    this.state = {service: null,
      impactService: null,
      initializing: true,
      initializationError: null,
      query: "",
      type: "All",
      results: [],
      recentSubjects: [],
      searchFocused: false,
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
      collapsed: new Set(),
      userInfoLoading: false};
    this.userInfoModel = null;
    this.searchController = null;
    this.analysisController = null;
    this.searchTimer = null;
    this.mounted = false;
  }

  componentDidMount() { this.mounted = true; this.initialize(); }
  componentWillUnmount() {
    this.mounted = false;
    clearTimeout(this.searchTimer);
    this.searchController?.abort();
    this.analysisController?.abort();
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
    if (this.mounted) this.setState({initializing: true, initializationError: null});
    try {
      const cacheStore = new CacheStore({backend: new MemoryStorage()});
      const capabilities = new SalesforceCapabilityLayer({sfConn, apiVersion, cacheStore});
      await capabilities.getSession(sfHost);
      if (!this.mounted) return;
      this.userInfoModel = new UserInfoModel(this.trackUserInfo);
      this.setState({service: new Metadata360Service({capabilities, orgId: sfHost, cacheStore}),
        impactService: new ImpactAnalysisService({capabilities, orgId: sfHost}), initializing: false},
      () => this.openLinked());
    } catch (analysisError) {
      if (this.mounted) this.setState({initializationError: analysisError, initializing: false});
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
    clearTimeout(this.searchTimer);
    if (!service || query.trim().length < 2) return;
    this.searchController?.abort();
    const controller = new AbortController();
    this.searchController = controller;
    this.setState({searching: true, searchComplete: false, results: [], sourceStates: {}, searchError: null});
    try {
      const response = await service.search(query, {type, forceRefresh, signal: controller.signal, limit: 30,
        excludeStandardObjects: true});
      if (this.mounted && !controller.signal.aborted) {
        this.setState({searching: false,
          searchComplete: true,
          results: response.results,
          sourceStates: response.sourceStates});
      }
    } catch (searchError) {
      if (this.mounted && !controller.signal.aborted) {
        this.setState({searching: false, searchComplete: true, searchError});
      }
    }
  };

  handleQueryChange = event => {
    const query = event.target.value;
    clearTimeout(this.searchTimer);
    this.searchController?.abort();
    this.searchController = null;
    this.setState({query, searching: false, searchComplete: false, results: [], sourceStates: {}, searchError: null}, () => {
      if (query.trim().length < 2) return;
      this.searchTimer = setTimeout(() => this.search(false), 300);
    });
  };

  clearSearch = () => {
    clearTimeout(this.searchTimer);
    this.searchController?.abort();
    this.searchController = null;
    this.setState({query: "", searching: false, results: [], sourceStates: {}, searchComplete: false, searchError: null});
  };

  choose = item => {
    const component = item.component;
    const recentSubject = {
      key: component.key || `${component.type}:${component.id || component.apiName}`,
      id: component.id,
      type: component.type,
      apiName: component.apiName,
      namespace: component.namespace || null,
      label: component.label || component.apiName
    };
    const recentSubjects = [recentSubject,
      ...this.state.recentSubjects.filter(recent => recent.key !== recentSubject.key)].slice(0, 6);
    this.setState({subject: {id: component.id,
      type: component.type,
      apiName: component.apiName,
      namespace: component.namespace || null},
    subjectLabel: component.label || component.apiName,
    query: "",
    recentSubjects,
    searchFocused: false,
    results: [],
    searchComplete: false,
    analysis: null,
    analysisError: null,
    collapsed: new Set()},
    () => this.analyze(false));
  };

  /** Makes a dependency the new subject and adds it to the recent suggestions. */
  recenter = node => this.choose({component: node});

  analyze = async forceRefresh => {
    const {impactService, subject} = this.state;
    if (!impactService || !subject) return;
    this.analysisController?.abort();
    const controller = new AbortController();
    this.analysisController = controller;
    this.setState({analyzing: true, analysisError: null});
    try {
      const analysis = await impactService.analyze(subject, {forceRefresh, signal: controller.signal});
      if (this.mounted && !controller.signal.aborted) this.setState({analysis, analyzing: false});
    } catch (analysisError) {
      if (this.mounted && !controller.signal.aborted) this.setState({analyzing: false, analysisError});
    }
  };

  setDirection = direction => this.setState({direction});

  toggleGroup = key => {
    const collapsed = new Set(this.state.collapsed);
    if (collapsed.has(key)) collapsed.delete(key);
    else collapsed.add(key);
    this.setState({collapsed});
  };

  pdfReport() {
    const {analysis, subject} = this.state;
    if (!analysis || !subject) return null;
    return {
      subject: subject.apiName,
      subjectType: typeLabel(subject.type),
      scannedAt: dateTime(analysis.scannedAt),
      impact: analysis.summary.level,
      sections: Object.entries(DIRECTIONS).map(([direction, title]) => ({
        direction,
        title,
        state: analysis.sourceStates[direction],
        nodes: analysis.nodes.filter(node => node.direction === direction)
          .sort((left, right) => left.type.localeCompare(right.type) || left.apiName.localeCompare(right.apiName))
          .map(node => ({apiName: node.apiName, type: typeLabel(node.type), confidence: node.confidence}))
      }))
    };
  }

  downloadPdf = () => {
    const report = this.pdfReport();
    if (!report) return;
    const pdf = buildPdf(report);
    const blob = new Blob([pdf], {type: "application/pdf"});
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    const name = String(this.state.subject?.apiName || "component").replace(/[^a-zA-Z0-9]/g, "_");
    anchor.href = url;
    anchor.download = `impact-analysis_${name}_${new Date().toISOString().split("T")[0]}.pdf`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);
  };

  // --- rendering -----------------------------------------------------------------

  renderSearch() {
    const unavailable = Object.entries(this.state.sourceStates).filter(([, state]) => state.state === "unavailable");
    const recentMatches = this.state.recentSubjects.filter(item =>
      `${item.label} ${item.apiName} ${typeLabel(item.type)}`.toLowerCase().includes(this.state.query.trim().toLowerCase()));
    const recentSuggestions = this.state.searchFocused && !this.state.query.trim() && recentMatches.length
      ? h("div", {id: "ia-search-suggestions", className: "ia-results ia-recent", role: "listbox", "aria-label": "Recently selected subjects"},
        h("div", {className: "ia-recent__label"}, "Recently selected"),
        recentMatches.map(item => {
          const label = item.label || item.apiName;
          const subtitle = [typeLabel(item.type)];
          if (item.apiName && item.apiName !== label) subtitle.push(item.apiName);
          return h("button", {key: item.key,
            type: "button", role: "option", className: "ia-result",
            onClick: () => this.choose({component: item})},
          h("strong", null, label),
          h("small", null, subtitle.join(" · ")));
        }))
      : null;
    const resultSuggestions = this.state.results.length
      ? h("div", {id: "ia-search-suggestions", className: "ia-results", role: "listbox", "aria-label": "Component search results"},
        this.state.results.map(item => {
          const component = item.component;
          const label = component.label || component.apiName;
          const subtitle = [typeLabel(component.type)];
          if (component.apiName && component.apiName !== label) subtitle.push(component.apiName);
          if (item.status) subtitle.push(item.status);
          return h("button", {key: component.key,
            type: "button", role: "option", className: "ia-result",
            onClick: () => this.choose(item)},
          h("strong", null, label),
          h("small", null, subtitle.join(" · ")));
        }))
      : null;
    return h("section", {className: "ia-card ia-search"},
        h("div", {className: "ia-search__grid"},
          h("div", {className: "ia-field"}, h("label", {htmlFor: "ia-type"}, "Component type"),
            h("select", {id: "ia-type",
              value: this.state.type,
              onChange: event => {
                clearTimeout(this.searchTimer);
                this.searchController?.abort();
                const type = event.target.value;
                this.setState({type, searching: false, results: [], sourceStates: {}, searchComplete: false, searchError: null}, () => {
                  if (this.state.query.trim().length >= 2) this.search(false);
                });
              }},
            h("option", {value: "All"}, "All supported types"),
            METADATA_360_TYPES.map(type => h("option", {key: type, value: type}, typeLabel(type))))),
          h("div", {className: "ia-field"}, h("label", {htmlFor: "ia-query"}, "Name or Salesforce ID"),
            h("input", {id: "ia-query",
              type: "search",
              maxLength: 255,
              placeholder: "Search metadata...",
              value: this.state.query,
              "aria-autocomplete": "list",
              "aria-controls": "ia-search-suggestions",
              "aria-expanded": Boolean((this.state.searchFocused && !this.state.query.trim() && recentMatches.length)
                || this.state.searching || this.state.results.length),
              onFocus: () => this.setState({searchFocused: true}),
              onChange: this.handleQueryChange,
              onKeyDown: event => {
                if (event.key === "Enter") { event.preventDefault(); this.search(false); }
                if (event.key === "Escape") this.clearSearch();
              }})),
          h("div", {className: "ia-search__actions"},
            this.state.query ? h("button", {type: "button",
              className: "slds-button slds-button_neutral",
              disabled: this.state.searching,
              onClick: this.clearSearch}, "Clear") : null,
            h("button", {type: "button",
              className: "slds-button slds-button_brand",
              disabled: !this.state.service || this.state.query.trim().length < 2 || this.state.searching,
              onClick: () => this.search(false)},
            "Search"))),
      recentSuggestions,
      this.state.searching && this.state.query.trim().length >= 2
        ? h("div", {id: "ia-search-suggestions", className: "ia-searching ia-busy", role: "status"},
          h(Spinner, {size: "x-small", type: "brand", text: "Searching Salesforce", className: "slds-spinner_inline"}),
          h("span", null, "Searching Salesforce...")) : null,
      unavailable.length ? h("div", {className: "ia-notice", role: "status"},
        unavailable.map(([type]) => h("span", {key: type, className: "ia-badge ia-badge--unknown"}, `${typeLabel(type)} unavailable`))) : null,
      this.state.searchError ? h("div", {className: "ia-notice ia-notice--error", role: "alert"},
        h("strong", null, "Search unavailable. "),
        this.state.searchError.message || "Salesforce could not search the selected source.") : null,
      resultSuggestions,
      this.state.searchComplete && !this.state.results.length && !this.state.searchError
        ? h("div", {className: "ia-not-found", role: "status"}, "Not Found") : null);
  }

  renderSubject() {
    const {subject, subjectLabel, analysis, analyzing} = this.state;
    const subjectUrl = setupUrl(subject);
    return h("section", {className: "ia-card ia-subject"},
      h("div", {className: "ia-subject__head"},
        h("div", {className: "ia-subject__identity"},
          h("h2", null, subjectLabel || subject.apiName),
          h("p", {className: "ia-subject__api"}, typeLabel(subject.type))),
        h("div", {className: "ia-subject__actions"},
          subjectUrl ? h("a", {className: "slds-button slds-button_neutral", href: subjectUrl, target: "_blank", rel: "noopener noreferrer"}, "Open in Salesforce") : null,
          h("button", {type: "button", className: "slds-button slds-button_neutral",
            disabled: analyzing, onClick: () => this.analyze(true)},
          analyzing ? h(Spinner, {size: "x-small", type: "brand", text: "Scanning dependencies", className: "slds-spinner_inline"}) : null,
          analyzing ? "Scanning..." : "Refresh"),
          analysis ? h("button", {type: "button", className: "slds-button slds-button_brand", onClick: this.downloadPdf}, "Download PDF") : null)));
  }

  renderControls() {
    const {analysis, direction} = this.state;
    const counts = {usedBy: 0, dependsOn: 0};
    for (const node of analysis.nodes) counts[node.direction] += 1;
    return h("div", {className: "ia-controls"},
      h("div", {className: "ia-segment", role: "group", "aria-label": "Dependency direction"},
        Object.entries(DIRECTIONS).map(([value, label]) => h("button", {key: value,
          type: "button",
          "aria-pressed": direction === value ? "true" : "false",
          onClick: () => this.setDirection(value)},
        label, " ", h("span", {className: "ia-count"}, counts[value])))));
  }

  renderNode(node) {
    const setup = setupUrl(node);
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
        setup ? h("a", {className: "ia-link", href: setup, target: "_blank", rel: "noopener noreferrer"}, "Salesforce") : null));
  }

  renderDependencies() {
    const {analysis, direction, collapsed} = this.state;
    const nodes = analysis.nodes.filter(node => node.direction === direction);
    const state = analysis.sourceStates[direction];
    if (state?.state === "unavailable") {
      return h("div", {className: "ia-empty"},
        h("h3", null, `${DIRECTIONS[direction]}: unavailable`),
        h("p", null, state.reason || state.error?.message || "Salesforce did not return this dependency direction."));
    }
    if (!nodes.length) {
      return h("div", {className: "ia-empty"},
        h("h3", null, direction === "usedBy" ? "No dependencies found" : "No required dependencies found"));
    }
    const byType = new Map();
    for (const node of nodes) {
      if (!byType.has(node.type)) byType.set(node.type, []);
      byType.get(node.type).push(node);
    }
    const groups = [...byType.entries()].sort((left, right) => right[1].length - left[1].length || left[0].localeCompare(right[0]));
    return h("div", {className: "ia-dependencies"},
      groups.map(([type, groupNodes]) => {
        const groupKey = `${direction}:${type}`;
        const isCollapsed = collapsed.has(groupKey);
        return h("div", {key: groupKey, className: "ia-group"},
          h("button", {type: "button", className: "ia-group__head",
            "aria-expanded": isCollapsed ? "false" : "true", onClick: () => this.toggleGroup(groupKey)},
          h("span", {className: `ia-group__arrow${isCollapsed ? "" : " is-open"}`, "aria-hidden": "true"}, "▶"),
          h("span", {className: "ia-group__type"}, typeLabel(type)),
          h("span", {className: "ia-group__count"}, groupNodes.length)),
          isCollapsed ? null : h("ul", {className: "ia-nodes"}, groupNodes.map(node => this.renderNode(node))));
      }),
      state?.truncated ? h("div", {className: "ia-notice"}, "This dependency list reached the scan bound and is incomplete.") : null);
  }

  renderAnalysis() {
    const {subject, analysis, analyzing, analysisError} = this.state;
    if (!subject) return null;
    return h("div", null,
      this.renderSubject(),
      analyzing && analysis ? h("div", {className: "ia-card ia-analysis-loading ia-busy", role: "status"},
        h(Spinner, {size: "small", type: "brand", text: "Refreshing dependencies", className: "slds-spinner_inline"}),
        h("span", null, "Refreshing dependencies...")) : null,
      analyzing && !analysis ? h("section", {className: "ia-card ia-empty ia-busy", role: "status"},
        h(Spinner, {size: "medium", type: "brand", text: "Scanning dependencies", className: "slds-spinner_inline"}),
        h("span", null, "Scanning dependencies...")) : null,
      analysisError ? h("section", {className: "ia-card ia-empty"},
        h("h2", null, "Unable to scan this component"),
        h("p", null, analysisError.message || "A Salesforce source could not be read."),
        h("button", {type: "button", className: "slds-button slds-button_brand", onClick: () => this.analyze(false)}, "Retry")) : null,
      analysis ? h("section", {className: "ia-card"}, this.renderControls(), this.renderDependencies()) : null);
  }

  render() {
    const busy = Number(this.state.initializing) + Number(this.state.searching) + Number(this.state.analyzing) + Number(this.state.userInfoLoading);
    return h("main", {className: "impact-analysis"},
      h(PageHeader, {pageTitle: "",
        orgName,
        sfLink: sfHost ? `https://${sfHost}` : "#",
        sfHost,
        spinnerCount: busy,
        ...this.userProps()}),
      h("div", {className: "ia-page"},
        this.state.initializing ? h("div", {className: "ia-initial-loading ia-busy", role: "status"},
          h(Spinner, {size: "medium", type: "brand", text: "Loading Impact Analysis", className: "slds-spinner_inline"}),
          h("span", null, "Loading Impact Analysis...")) : null,
        this.state.initializationError ? h("section", {className: "ia-card ia-empty", role: "alert"},
          h("h2", null, "Impact Analysis could not connect to Salesforce"),
          h("p", null, this.state.initializationError.message || "Salesforce session initialization failed."),
          h("button", {type: "button", className: "slds-button slds-button_brand", onClick: this.initialize}, "Retry connection")) : null,
        this.renderSearch(),
        this.renderAnalysis()));
  }
}

initButton(sfHost, true);
ReactDOM.render(h(App), document.getElementById("root"));
