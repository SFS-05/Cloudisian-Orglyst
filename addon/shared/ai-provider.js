/** Provider-independent execution and validation for Contextual AI Explain. */

export const AI_ERROR_CATEGORIES = Object.freeze({
  UNAVAILABLE: "unavailable",
  CONFIGURATION: "configuration",
  AUTHENTICATION: "authentication",
  AUTHORIZATION: "authorization",
  RATE_LIMITED: "rateLimited",
  TIMEOUT: "timeout",
  NETWORK: "network",
  MALFORMED_RESPONSE: "malformedResponse",
  CONTEXT_TOO_LARGE: "contextTooLarge",
  UNSUPPORTED_CONTEXT: "unsupportedContext",
  CANCELLED: "cancelled",
  UNKNOWN: "unknown"
});

const MAX_QUESTION_CHARS = 2_000;
const MAX_OUTPUT_CHARS = 24_000;

export class AIProviderError extends Error {
  constructor(message, category = AI_ERROR_CATEGORIES.UNKNOWN, details = {}) {
    super(message);
    this.name = "AIProviderError";
    this.category = category;
    this.status = details.status ?? null;
    this.provider = details.provider || null;
  }
}

function text(value) {
  return value == null ? "" : String(value);
}

function classifyError(error) {
  if (error instanceof AIProviderError) return error;
  if (error?.name === "AbortError") return new AIProviderError("AI generation was cancelled.", AI_ERROR_CATEGORIES.CANCELLED);
  const message = text(error?.message || error).toLowerCase();
  const status = Number(error?.status || error?.statusCode || 0) || null;
  if (status === 401 || /invalid[_\s-]?session|authentication|unauthorized/.test(message)) {
    return new AIProviderError("Salesforce AI authentication failed.", AI_ERROR_CATEGORIES.AUTHENTICATION, {status});
  }
  if (status === 403 || /insufficient.?access|forbidden|permission denied/.test(message)) {
    return new AIProviderError("The authenticated user cannot access Salesforce AI.", AI_ERROR_CATEGORIES.AUTHORIZATION, {status});
  }
  if (status === 429 || /rate.?limit|request.?limit|too many requests/.test(message)) {
    return new AIProviderError("Salesforce AI rate limit reached. Try again later.", AI_ERROR_CATEGORIES.RATE_LIMITED, {status});
  }
  if (status === 404 || /prompt template|not configured|not found|does not exist/.test(message)) {
    return new AIProviderError("Salesforce AI is not configured for this org.", AI_ERROR_CATEGORIES.CONFIGURATION, {status});
  }
  if (/timeout|timed out/.test(message)) {
    return new AIProviderError("Salesforce AI provider timed out.", AI_ERROR_CATEGORIES.TIMEOUT, {status});
  }
  if (/network|offline|failed to fetch/.test(message)) {
    return new AIProviderError("AI provider unavailable because the Salesforce request failed.", AI_ERROR_CATEGORIES.NETWORK, {status});
  }
  return new AIProviderError("Unable to generate explanation.", AI_ERROR_CATEGORIES.UNKNOWN, {status});
}

function parseProviderJson(raw) {
  let value = text(raw).trim();
  const tag = value.match(/<contextualExplain>([\s\S]*?)<\/contextualExplain>/i);
  if (tag) value = tag[1].trim();
  value = value.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  if (!value || value.length > MAX_OUTPUT_CHARS) {
    throw new AIProviderError(value ? "AI response exceeded the safe output limit." : "AI returned an empty response.",
      AI_ERROR_CATEGORIES.MALFORMED_RESPONSE);
  }
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected an object");
    return parsed;
  } catch {
    throw new AIProviderError("AI returned a malformed response.", AI_ERROR_CATEGORIES.MALFORMED_RESPONSE);
  }
}

function statement(item) {
  return text(typeof item === "string" ? item : item?.statement).trim();
}

function evidenceIds(item) {
  const ids = item?.evidenceIds || item?.basisEvidenceIds || [];
  return Array.isArray(ids) ? ids.map(text).filter(Boolean) : [];
}

function hasRuntimeFrequencyEvidence(context) {
  return (context?.verifiedEvidence || []).some(item => {
    const value = JSON.stringify(item.facts || {}).toLowerCase();
    return /runtime|execution.?count|frequency|runs.?per/.test(value);
  });
}

function containsRuntimeFrequencyClaim(value) {
  return /\b\d+(?:\.\d+)?\s*(?:times?|runs?|executions?)\s+(?:per|a)\s+(?:hour|day|week|month)\b/i.test(text(value));
}

/** Validate provider output before any UI renders it. */
export function validateAIResponse(raw, context) {
  const parsed = typeof raw === "string" ? parseProviderJson(raw) : raw;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AIProviderError("AI returned a malformed response.", AI_ERROR_CATEGORIES.MALFORMED_RESPONSE);
  }
  const validEvidenceIds = new Set((context?.verifiedEvidence || []).map(item => item.id));
  const unsupported = [];
  const confirmed = [];
  (Array.isArray(parsed.confirmed) ? parsed.confirmed : []).forEach(item => {
    const value = statement(item);
    const ids = evidenceIds(item);
    const validIds = ids.filter(id => validEvidenceIds.has(id));
    if (!value) return;
    if (!validIds.length || (containsRuntimeFrequencyClaim(value) && !hasRuntimeFrequencyEvidence(context))) {
      unsupported.push({statement: value, reason: "No supplied evidence supports this as a confirmed fact."});
      return;
    }
    confirmed.push({statement: value, evidenceIds: validIds});
  });
  const inferred = (Array.isArray(parsed.inferred) ? parsed.inferred : []).map(item => ({
    statement: statement(item),
    evidenceIds: evidenceIds(item).filter(id => validEvidenceIds.has(id))
  })).filter(item => item.statement);
  const unknown = (Array.isArray(parsed.unknown) ? parsed.unknown : []).map(statement).filter(Boolean);
  let answer = text(parsed.answer).trim();
  if (containsRuntimeFrequencyClaim(answer) && !hasRuntimeFrequencyEvidence(context)) {
    unsupported.push({statement: answer, reason: "Runtime frequency is unavailable in the supplied evidence."});
    answer = "The provider returned a runtime claim that could not be verified from the supplied evidence.";
  }
  if (!answer && !confirmed.length && !inferred.length && !unknown.length) {
    throw new AIProviderError("AI returned a malformed response.", AI_ERROR_CATEGORIES.MALFORMED_RESPONSE);
  }
  if (!unknown.length && context?.limitations?.length) unknown.push("See the verified limitations supplied with this explanation.");
  return Object.freeze({
    answer: answer.slice(0, 4_000),
    confirmed: Object.freeze(confirmed.slice(0, 30)),
    inferred: Object.freeze(inferred.slice(0, 30)),
    unknown: Object.freeze(unknown.slice(0, 30)),
    unsupported: Object.freeze(unsupported.slice(0, 30)),
    provider: "Salesforce Agentforce/Einstein"
  });
}

function withTimeout(promise, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = callback => value => {
      if (settled) return undefined;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      callback(value);
      return undefined;
    };
    const onAbort = () => finish(reject)(new AIProviderError("AI generation was cancelled.", AI_ERROR_CATEGORIES.CANCELLED));
    const timer = setTimeout(() => finish(reject)(new AIProviderError("AI provider timed out.", AI_ERROR_CATEGORIES.TIMEOUT)), timeoutMs);
    signal?.addEventListener("abort", onAbort, {once: true});
    if (signal?.aborted) onAbort();
    else Promise.resolve(promise).then(finish(resolve), finish(reject));
  });
}

/** Salesforce-native provider that delegates transport to the existing PromptTemplate client. */
export class SalesforceNativeAIProvider {
  constructor({generate, templateName = "ContextualExplain", timeoutMs = 30_000} = {}) {
    if (typeof generate !== "function") throw new TypeError("SalesforceNativeAIProvider requires a PromptTemplate generate adapter");
    this.generate = generate;
    this.templateName = templateName;
    this.timeoutMs = timeoutMs;
    this.name = "Salesforce Agentforce/Einstein";
    this.activeRequest = null;
  }

  async explain({context, envelope, signal} = {}) {
    if (this.activeRequest) return this.activeRequest;
    const request = this._explain({context, envelope, signal});
    this.activeRequest = request;
    try {
      return await request;
    } finally {
      if (this.activeRequest === request) this.activeRequest = null;
    }
  }

  async _explain({context, envelope, signal} = {}) {
    if (!context || !envelope) {
      throw new AIProviderError("This explanation context is unsupported.", AI_ERROR_CATEGORIES.UNSUPPORTED_CONTEXT);
    }
    const question = text(envelope.userQuestion).trim();
    if (!question || question.length > MAX_QUESTION_CHARS) {
      throw new AIProviderError("The AI question is empty or too large.", AI_ERROR_CATEGORIES.CONTEXT_TOO_LARGE);
    }
    const serializedContext = JSON.stringify({
      verifiedStructuredEvidence: envelope.verifiedStructuredEvidence,
      untrustedSalesforceContent: envelope.untrustedSalesforceContent
    });
    if (serializedContext.length > 50_000) {
      throw new AIProviderError("AI request was too large.", AI_ERROR_CATEGORIES.CONTEXT_TOO_LARGE);
    }
    try {
      const result = await withTimeout(this.generate(this.templateName, {
        Instructions: `${envelope.systemInstructions}\n${envelope.applicationRules.join("\n")}`,
        EvidenceContext: serializedContext,
        UserQuestion: question
      }, {signal}), this.timeoutMs, signal);
      if (!result?.success) throw new Error(result?.error || "Salesforce AI provider unavailable");
      return validateAIResponse(result.result, context);
    } catch (error) {
      throw classifyError(error);
    }
  }
}

export function aiErrorMessage(error) {
  switch (error?.category) {
    case AI_ERROR_CATEGORIES.CONFIGURATION:
      return "Salesforce AI is not configured for this org. Deterministic analysis is still available.";
    case AI_ERROR_CATEGORIES.AUTHENTICATION:
      return "Salesforce AI authentication failed. Deterministic analysis is still available.";
    case AI_ERROR_CATEGORIES.AUTHORIZATION:
      return "This Salesforce user cannot access the configured AI prompt. Deterministic analysis is still available.";
    case AI_ERROR_CATEGORIES.RATE_LIMITED:
      return "Salesforce AI rate limit reached. Try again later.";
    case AI_ERROR_CATEGORIES.TIMEOUT:
      return "AI provider timed out. Deterministic analysis is still available.";
    case AI_ERROR_CATEGORIES.NETWORK:
      return "AI provider unavailable. Deterministic analysis is still available.";
    case AI_ERROR_CATEGORIES.CONTEXT_TOO_LARGE:
      return "AI request was too large. Deterministic analysis is still available.";
    case AI_ERROR_CATEGORIES.MALFORMED_RESPONSE:
      return "Unable to generate explanation because the provider response was malformed.";
    case AI_ERROR_CATEGORIES.CANCELLED:
      return "AI generation was cancelled.";
    default:
      return "AI explanation unavailable. Deterministic analysis is still available.";
  }
}
