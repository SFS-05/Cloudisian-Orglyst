/* global React */
/* eslint-disable react/prop-types -- React 15 here ships without the PropTypes package (same as other components). */

/**
 * Intelligence: the capabilities that explain a Salesforce org, each opening
 * its existing page. When the open page gives a subject (an object, a field,
 * a flow, a user), each capability also offers a direct link for it.
 * The org risk overview loads only when asked ("Analyze org"); the features
 * load their own evidence.
 */
import {INTELLIGENCE_FEATURES, extensionLink, contextSubjects, agentLink} from "../shared/command-catalog.js";
import {PAGE_KINDS, detectPageContext} from "../shared/page-context.js";
import {Icon} from "./PopupIcons.js";
import {AGENT_ENABLED} from "../shared/features.js";
import {risksFor} from "./popup-services.js";

const h = React.createElement;
const ICONS = Object.freeze({
  "flow-intelligence": "flow",
  "permission-analysis": "lock",
  "likely-unused": "target",
  "dependencies-explorer": "link",
  "impact": "bolt",
  "metadata-360": "cube",
  "ai-explain": "sparkles"
});

/** The subject-specific link a capability offers for the open page, if any. */
export function contextLinkFor(featureId, context, host, agentUrl, agent = AGENT_ENABLED) {
  const {objectApiName, qualifiedField} = contextSubjects(context);
  const kind = context?.kind;
  const component = kind === PAGE_KINDS.FIELD && qualifiedField ? {type: "CustomField", q: qualifiedField, name: qualifiedField}
    : (kind === PAGE_KINDS.FLOW && context.flowDefinitionId ? {type: "Flow", q: context.flowDefinitionId, name: "this flow"}
    : ((kind === PAGE_KINDS.RECORD || kind === PAGE_KINDS.OBJECT) && objectApiName ? {type: "CustomObject", q: objectApiName, name: objectApiName}
    : (kind === PAGE_KINDS.PERMISSION_SET ? {type: "PermissionSet", q: context.permissionSetId, name: "this permission set"} : null)));
  switch (featureId) {
    case "flow-intelligence":
      return kind === PAGE_KINDS.FLOW ? {label: "Open this flow",
        href: extensionLink("flow-intelligence", {flowId: context.flowVersionId, flowDefId: context.flowDefinitionId}, host)} : null;
    case "permission-analysis":
      if (kind === PAGE_KINDS.FIELD && qualifiedField) {
        return {label: `Who can edit ${qualifiedField}`, href: extensionLink("permission-analysis", {mode: "field", subject: qualifiedField}, host)};
      }
      if (kind === PAGE_KINDS.USER) return {label: "This user's access", href: extensionLink("permission-analysis", {user: context.userId}, host)};
      if (objectApiName) return {label: `Who can access ${objectApiName}`, href: extensionLink("permission-analysis", {mode: "object", subject: objectApiName}, host)};
      return {label: "My access", href: extensionLink("permission-analysis", {user: "me"}, host)};
    case "likely-unused":
      return kind === PAGE_KINDS.FIELD && qualifiedField
        ? {label: `Usage of ${qualifiedField}`, href: extensionLink("metadata-360", {type: "CustomField", q: qualifiedField, tab: "Usage"}, host)} : null;
    case "impact":
      return component ? {label: `Impact of ${component.name}`, href: extensionLink("metadata-360", {type: component.type, q: component.q, tab: "Impact"}, host)} : null;
    case "metadata-360":
      return component ? {label: `Open ${component.name}`, href: extensionLink("metadata-360", {type: component.type, q: component.q}, host)} : null;
    case "dependencies-explorer":
      return component ? {label: `Dependencies of ${component.name}`,
        href: extensionLink("metadata-360", {type: component.type, q: component.q, tab: "Dependencies"}, host)} : null;
    case "ai-explain":
      return agent && kind && kind !== PAGE_KINDS.HOME ? {label: "Ask the Agent about this page",
        href: agentLink("Explain what I am looking at in Salesforce.", agentUrl),
        newTab: true} : null;
    default:
      return null;
  }
}

function signalClass(signal) {
  return `sfi-signal sfi-signal--${String(signal || "Unknown").toLowerCase().replace(/\s+/g, "-")}`;
}

export default class IntelligencePanel extends React.PureComponent {
  constructor(props) {
    super(props);
    this.state = {risks: null, loading: false, error: null};
    this.mounted = false;
  }

  componentDidMount() {
    this.mounted = true;
  }

  componentWillUnmount() {
    this.mounted = false;
  }

  async analyze(forceRefresh = false) {
    const {sfHost, sfConn, apiVersion} = this.props;
    this.setState({loading: true, error: null});
    try {
      const service = await risksFor(sfHost, sfConn, apiVersion);
      const risks = await service.load({forceRefresh});
      if (this.mounted) this.setState({risks, loading: false});
    } catch (error) {
      if (this.mounted) this.setState({loading: false, error});
    }
  }

  renderRisks() {
    const {risks, loading, error} = this.state;
    const {linkTarget, isPopupExpanded} = this.props;
    return h("section", {className: "sfi-card sfi-risks", "aria-label": "Org risk overview"},
      h("div", {className: "sfi-risks__head"},
        h("div", null, h("strong", null, "Org risk overview"),
          h("span", null, "Access, security, automation, code and cleanup, ranked, with evidence.")),
        h("button", {type: "button",
          className: "sfi-action sfi-action--primary",
          disabled: loading || !isPopupExpanded,
          onClick: () => this.analyze(Boolean(risks))}, loading ? "Analyzing…" : (risks ? "Refresh" : "Analyze org"))),
      error ? h("p", {className: "sfi-unavailable"}, h("strong", null, "Unavailable"), ` · ${error.message}`) : null,
      risks ? h("div", null,
        risks.items.length ? h("ul", {className: "sfi-events"}, risks.items.slice(0, 15).map(item => h("li", {key: item.key},
          h("span", {className: "sfi-risks__meta"}, h("span", {className: signalClass(item.signal)}, item.signal), h("small", null, item.area)),
          h("strong", null, item.title), item.detail ? h("span", null, item.detail) : null,
          h("small", null, `Evidence: ${item.evidence}`),
          item.href ? h("a", {className: "sfi-open", href: item.href, target: item.external ? "_blank" : linkTarget, rel: "noopener"}, "Open") : null)))
        : h("p", {className: "sfi-muted"}, "No risks found in the areas that could be read."),
        risks.items.length > 15 ? h("p", {className: "sfi-evidence"}, `Showing 15 of ${risks.items.length}.`) : null,
        risks.unavailable.map(item => h("p", {key: item.area, className: "sfi-unavailable"}, h("strong", null, `${item.area}: Unavailable`),
          ` · ${item.reason}`)),
        h("p", {className: "sfi-evidence"}, `Flows analyzed: the ${risks.flowsAnalyzed} most recently changed active flows. `
          + (risks.unusedScanned ? "Cleanup uses this browser's last Likely Unused scan." : "Run Likely Unused to include cleanup candidates.")))
      : h("p", {className: "sfi-muted sfi-risks__hint"}, "Reads Health Check, high-impact access, flows, Apex coverage and your last unused-metadata scan."));
  }

  render() {
    const {sfHost, contextUrl, linkTarget, agentUrl} = this.props;
    const context = detectPageContext(contextUrl || "");
    return h("div", {className: "sfi-intel"},
      h("p", {className: "sfi-lede"}, "Understand Salesforce: every answer comes with the evidence behind it."),
      this.renderRisks(),
      h("ul", {className: "sfi-features"}, INTELLIGENCE_FEATURES.map(feature => {
        const extra = contextLinkFor(feature.id, context, sfHost, agentUrl);
        return h("li", {key: feature.id, className: "sfi-feature"},
          h("a", {className: "sfi-feature__main", href: extensionLink(feature.page, feature.params || {}, sfHost), target: linkTarget},
            h("span", {className: "sfi-feature__icon"}, h(Icon, {name: ICONS[feature.id], size: 16})),
            h("span", {className: "sfi-feature__text"}, h("strong", null, feature.label), h("span", null, feature.detail))),
          extra ? h("a", {className: "sfi-feature__context", href: extra.href, target: extra.newTab ? "_blank" : linkTarget, rel: "noopener"},
            h(Icon, {name: "chevron", size: 11}), extra.label) : null);
      })),
      h("p", {className: "sfi-note"}, "AI Explain appears inside Flow Intelligence, Permission Analysis, Unused Metadata and Metadata 360, "
        + "and only explains evidence those features verified."));
  }
}
