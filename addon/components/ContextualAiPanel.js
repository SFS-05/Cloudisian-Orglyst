/* global React */
/* eslint-disable react/prop-types */
import {aiErrorMessage} from "../shared/index.js";

const h = React.createElement;

function subjectName(context) {
  const subject = context?.subject || {};
  return subject.label || subject.name || subject.qualifiedName || subject.apiName || "Selected context";
}

function list(title, items, renderItem, empty) {
  return h("section", {className: "contextual-ai__section"},
    h("h3", null, title),
    items?.length ? h("ul", null, items.map(renderItem))
    : h("p", {className: "contextual-ai__muted"}, empty));
}

function responseList(title, className, items, includeEvidence = false) {
  return list(title, items, (item, index) => h("li", {key: `${title}:${index}`, className},
    h("span", null, typeof item === "string" ? item : item.statement),
    includeEvidence && item.evidenceIds?.length
      ? h("small", null, `Evidence: ${item.evidenceIds.join(", ")}`) : null,
    item?.reason ? h("small", null, item.reason) : null), "None returned.");
}

/** Compact, shared, inert-text drawer for evidence-grounded explanations. */
export default function ContextualAiPanel({open, context, question, onQuestionChange, onExplain, onCancel,
  onClose, onViewEvidence, response, error, generating, providerName = "Salesforce Agentforce/Einstein",
  settingsUrl = null}) {
  if (!open || !context) return null;
  const evidence = context.verifiedEvidence || [];
  const limitations = context.limitations || [];
  return h("div", {className: "contextual-ai__layer"},
    h("button", {type: "button",
      className: "contextual-ai__backdrop",
      onClick: generating ? undefined : onClose,
      "aria-label": "Close contextual explanation"}),
    h("aside", {className: "contextual-ai__panel",
      role: "dialog",
      "aria-modal": "true",
      "aria-labelledby": "contextual-ai-title"},
    h("header", {className: "contextual-ai__header"},
      h("div", null,
        h("span", {className: "contextual-ai__eyebrow"}, "Contextual AI Explain"),
        h("h2", {id: "contextual-ai-title"}, subjectName(context)),
        h("p", null, `Provider: ${providerName}`)),
      h("button", {type: "button",
        className: "slds-button slds-button_icon slds-button_icon-border-filled",
        disabled: generating,
        onClick: onClose,
        title: "Close"},
      h("span", {"aria-hidden": "true"}, "×"), h("span", {className: "slds-assistive-text"}, "Close"))),
    h("div", {className: "contextual-ai__body"},
      h("div", {className: "contextual-ai__trust-note"},
        h("strong", null, "Evidence-first explanation. "),
        "Salesforce and deterministic analysis remain the source of truth. Only the context shown below is sent to Salesforce AI."),
      context.truncation?.truncated ? h("div", {className: "contextual-ai__notice", role: "status"},
        "Only the relevant portion was provided to AI.") : null,
      h("section", {className: "contextual-ai__question"},
        h("label", {htmlFor: "contextual-ai-question"}, "Question"),
        h("textarea", {id: "contextual-ai-question",
          className: "slds-textarea",
          rows: 3,
          maxLength: 2000,
          value: question,
          disabled: generating,
          onChange: event => onQuestionChange(event.target.value)}),
        h("small", null, "Ask about the selected evidence. Follow-ups keep this same verified context.")),
      error ? h("div", {className: "contextual-ai__error", role: "alert"},
        h("strong", null, "AI explanation unavailable"),
        h("p", null, aiErrorMessage(error)),
        settingsUrl && error.category === "configuration"
          ? h("a", {href: settingsUrl, target: "_blank", rel: "noopener noreferrer"}, "Configure prompt template") : null) : null,
      generating ? h("div", {className: "contextual-ai__generating", role: "status", "aria-live": "polite"},
        h("span", {className: "contextual-ai__spinner", "aria-hidden": "true"}),
        h("strong", null, "Generating explanation..."),
        h("span", null, "The rest of the analysis remains available.")) : null,
      response ? h("div", {className: "contextual-ai__response", "aria-live": "polite"},
        h("section", {className: "contextual-ai__answer"}, h("h3", null, "Answer"),
          h("p", null, response.answer || "No summary was returned.")),
        responseList("Confirmed", "is-confirmed", response.confirmed, true),
        responseList("Inferred", "is-inferred", response.inferred, true),
        responseList("Unknown", "is-unknown", response.unknown),
        response.unsupported?.length ? responseList("Unsupported provider claims", "is-unsupported", response.unsupported)
        : null) : null,
      h("div", {className: "contextual-ai__context"},
        h("h3", null, "Evidence sent"),
        h("p", {className: "contextual-ai__muted"}, `${evidence.length} bounded evidence record${evidence.length === 1 ? "" : "s"}. Credentials, cookies, and Salesforce session values are excluded.`),
        list("Evidence", evidence.slice(0, 20), (item, index) => h("li", {key: item.id || index},
          h("strong", null, item.id), h("span", null, item.source),
          h("small", null, `${item.sourceType} · ${item.confidence}`)), "No evidence records are available."),
        list("Limitations", limitations, (item, index) => h("li", {key: `limitation:${index}`}, item),
          "No explicit limitations were supplied."))),
    h("footer", {className: "contextual-ai__footer"},
      onViewEvidence ? h("button", {type: "button",
        className: "slds-button slds-button_neutral",
        onClick: onViewEvidence}, "View Evidence") : null,
      generating ? h("button", {type: "button", className: "slds-button slds-button_neutral", onClick: onCancel}, "Cancel")
      : h("button", {type: "button",
        className: "slds-button slds-button_brand",
        disabled: !question.trim(),
        onClick: onExplain}, response ? "Explain Again" : "Explain"),
      h("button", {type: "button", className: "slds-button slds-button_neutral", disabled: generating, onClick: onClose}, "Close"))));
}
