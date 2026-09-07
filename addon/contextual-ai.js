import {Constants, PromptTemplate} from "./utils.js";
import {SalesforceNativeAIProvider} from "./shared/index.js";

export const CONTEXTUAL_AI_TEMPLATE_STORAGE_SUFFIX = "_contextualAiPrompt";

/**
 * Create the optional AI provider without creating a new Salesforce client or
 * authentication path. PromptTemplate delegates to the already-authenticated sfConn.
 */
export function createContextualAIProvider(sfHost, options = {}) {
  const configuredName = localStorage.getItem(`${sfHost}${CONTEXTUAL_AI_TEMPLATE_STORAGE_SUFFIX}`)?.trim();
  const templateName = configuredName || Constants.PromptTemplateContextualAI;
  return new SalesforceNativeAIProvider({
    templateName,
    timeoutMs: options.timeoutMs,
    generate: (name, params, requestOptions) => new PromptTemplate(name).generate(params, requestOptions)
  });
}

export function contextualAIOptionsUrl(sfHost) {
  return `options.html?selectedTab=contextual-ai&host=${encodeURIComponent(sfHost || "")}`;
}
