/* global React */
/* eslint-disable react/prop-types -- React 15 here ships without the PropTypes package (same as other components). */

/**
 * Intelligence: the capabilities that explain a Salesforce org, each opening
 * its existing page. When the open page gives a subject (an object, a field,
 * a flow, a user), each capability also offers a direct link for it.
 * Nothing loads here: each feature loads its own evidence on its page.
 */
import {INTELLIGENCE_FEATURES, extensionLink, contextSubjects, agentLink} from "../shared/command-catalog.js";
import {PAGE_KINDS, detectPageContext} from "../shared/page-context.js";
import {Icon} from "./PopupIcons.js";
import {AGENT_ENABLED} from "../shared/features.js";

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

export default class IntelligencePanel extends React.PureComponent {
  render() {
    const {sfHost, contextUrl, linkTarget, agentUrl} = this.props;
    const context = detectPageContext(contextUrl || "");
    return h("div", {className: "sfi-intel"},
      h("p", {className: "sfi-lede"}, "Understand Salesforce: every answer comes with the evidence behind it."),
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
