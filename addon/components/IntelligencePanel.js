/* global React */
/* eslint-disable react/prop-types -- React 15 here ships without the PropTypes package (same as other components). */

/**
 * Intelligence: the tools that explain a Salesforce org (Flow Intelligence,
 * Permission Analysis, Unused Metadata, Dependency Explorer, Impact Analysis),
 * each a card that opens its page. When the open Salesforce page gives a
 * subject (a flow, an object, a field, a user), Open goes straight to it and
 * the card says so. Nothing loads here: each tool loads its own evidence.
 */
import {INTELLIGENCE_FEATURES, extensionLink, contextSubjects} from "../shared/command-catalog.js";
import {PAGE_KINDS, detectPageContext} from "../shared/page-context.js";
import {Icon} from "./PopupIcons.js";

const h = React.createElement;

/** The tools on this tab, in order, with their icons. */
export const INTELLIGENCE_TOOLS = Object.freeze([
  ["flow-intelligence", "flow"],
  ["permission-analysis", "users"],
  ["likely-unused", "target"],
  ["dependencies-explorer", "link"],
  ["impact", "target"]
]);

/** Where a tool opens for the open page's subject, with a short label for the card; null without a subject. */
export function subjectLinkFor(featureId, context, host) {
  const {objectApiName, qualifiedField} = contextSubjects(context);
  const kind = context?.kind;
  switch (featureId) {
    case "flow-intelligence":
      return kind === PAGE_KINDS.FLOW ? {label: "Opens this flow",
        href: extensionLink("flow-intelligence", {flowId: context.flowVersionId, flowDefId: context.flowDefinitionId}, host)} : null;
    case "permission-analysis":
      if (kind === PAGE_KINDS.FIELD && qualifiedField) {
        return {label: `Who can edit ${qualifiedField}`, href: extensionLink("permission-analysis", {mode: "field", subject: qualifiedField}, host)};
      }
      if (kind === PAGE_KINDS.USER) return {label: "This user's access", href: extensionLink("permission-analysis", {user: context.userId}, host)};
      return objectApiName ? {label: `Who can access ${objectApiName}`,
        href: extensionLink("permission-analysis", {mode: "object", subject: objectApiName}, host)} : null;
    case "dependencies-explorer": {
      const component = kind === PAGE_KINDS.FIELD && qualifiedField ? {type: "CustomField", q: qualifiedField}
        : (kind === PAGE_KINDS.FLOW && context.flowDefinitionId ? {type: "Flow", q: context.flowDefinitionId, name: "this flow"}
        : ((kind === PAGE_KINDS.RECORD || kind === PAGE_KINDS.OBJECT) && objectApiName ? {type: "CustomObject", q: objectApiName} : null));
      return component ? {label: `Dependencies of ${component.name || component.q}`,
        href: extensionLink("metadata-360", {type: component.type, q: component.q, tab: "Dependencies"}, host)} : null;
    }
    case "impact": {
      const component = kind === PAGE_KINDS.FIELD && qualifiedField ? {type: "CustomField", q: qualifiedField}
        : (kind === PAGE_KINDS.FLOW && context.flowDefinitionId ? {type: "Flow", q: context.flowDefinitionId}
        : ((kind === PAGE_KINDS.RECORD || kind === PAGE_KINDS.OBJECT) && objectApiName ? {type: "CustomObject", q: objectApiName} : null));
      return component ? {label: `Impact of changing ${component.q}`,
        href: extensionLink("impact-analysis", component, host)} : null;
    }
    default:
      return null;
  }
}

export default class IntelligencePanel extends React.PureComponent {
  render() {
    const {sfHost, contextUrl, linkTarget} = this.props;
    const context = detectPageContext(contextUrl || "");
    return h("section", {className: "sfi-intel", "aria-label": "Intelligence tools"},
      h("h3", {className: "sfi-section__title"}, "Intelligence tools"),
      h("ul", {className: "sfi-intel__list"}, INTELLIGENCE_TOOLS.map(([id, icon]) => {
        const feature = INTELLIGENCE_FEATURES.find(item => item.id === id);
        const subject = subjectLinkFor(id, context, sfHost);
        return h("li", {key: id},
          h("a", {className: "sfi-intel__card",
            href: subject?.href || extensionLink(feature.page, feature.params || {}, sfHost),
            target: linkTarget,
            rel: "noopener"},
          h("span", {className: "sfi-intel__icon", "aria-hidden": "true"}, h(Icon, {name: icon, size: 18})),
          h("span", {className: "sfi-intel__text"},
            h("strong", null, feature.label),
            h("span", null, `${feature.detail}.`),
            subject ? h("small", null, subject.label) : null),
          h("span", {className: "sfi-intel__open", "aria-hidden": "true"}, "Open", h(Icon, {name: "chevron", size: 12}))));
      })));
  }
}
