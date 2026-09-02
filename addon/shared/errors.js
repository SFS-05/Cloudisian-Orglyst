/**
 * @file Error normalization for the Salesforce capability layer.
 *
 * Normalizes failures from the existing `sfConn` transport into stable
 * categories so feature services and the request planner can reason about
 * errors without coupling to raw XHR/SOAP shapes.
 *
 * This module is import-pure (no browser globals at module scope) so it can
 * run in Node unit tests.
 */

/** Stable error categories. */
export const ERROR_CATEGORIES = Object.freeze({
  AUTHENTICATION: "authentication",
  AUTHORIZATION: "authorization",
  BAD_REQUEST: "badRequest",
  NOT_FOUND: "notFound",
  RATE_LIMITED: "rateLimited",
  SERVER_ERROR: "serverError",
  NETWORK_FAILURE: "networkFailure",
  TIMEOUT: "timeout",
  UNSUPPORTED_CAPABILITY: "unsupportedCapability",
  MALFORMED_RESPONSE: "malformedResponse",
  CANCELLED: "cancelled",
  BUDGET_EXCEEDED: "budgetExceeded",
  UNKNOWN: "unknown"
});

/**
 * Categories that may be retried with backoff. Authentication and
 * authorization failures are deliberately excluded: retrying them is pointless
 * and can mask a genuinely stale session.
 */
const TRANSIENT_CATEGORIES = new Set([
  ERROR_CATEGORIES.RATE_LIMITED,
  ERROR_CATEGORIES.SERVER_ERROR,
  ERROR_CATEGORIES.NETWORK_FAILURE,
  ERROR_CATEGORIES.TIMEOUT
]);

/**
 * Categorized Salesforce error.
 * Never hides the original error where it is useful for debugging: the
 * `original` error, status code, url, method and raw body are preserved.
 */
export class SalesforceError extends Error {
  constructor(category, message, {
    original = null,
    statusCode = null,
    url = null,
    method = null,
    body = null
  } = {}) {
    super(message);
    this.name = "SalesforceError";
    this.category = category;
    this.original = original;
    this.statusCode = statusCode;
    this.url = url;
    this.method = method;
    this.body = body;
    this.retryable = isTransientCategory(category);
  }
}

/** True when a category is transient and may be retried. */
export function isTransientCategory(category) {
  return TRANSIENT_CATEGORIES.has(category);
}

/** True when an error instance should be retried. */
export function isRetryableError(error) {
  return Boolean(error) && (error.retryable === true
    || isTransientCategory(error.category));
}

/** Categorize an HTTP status code into a category. */
export function categoryForStatus(statusCode) {
  switch (statusCode) {
    case 0:
      return ERROR_CATEGORIES.NETWORK_FAILURE;
    case 400:
      return ERROR_CATEGORIES.BAD_REQUEST;
    case 401:
      return ERROR_CATEGORIES.AUTHENTICATION;
    case 403:
      return ERROR_CATEGORIES.AUTHORIZATION;
    case 404:
      return ERROR_CATEGORIES.NOT_FOUND;
    case 429:
      return ERROR_CATEGORIES.RATE_LIMITED;
    default:
      if (statusCode >= 500 && statusCode < 600) {
        return ERROR_CATEGORIES.SERVER_ERROR;
      }
      return ERROR_CATEGORIES.UNKNOWN;
  }
}

/**
 * Normalize a `sfConn.rest` failure (XHR error / Unauthorized / Forbidden /
 * AbortError / network) into a categorized SalesforceError.
 *
 * @param {Error} error - Error thrown by sfConn.rest.
 * @param {Object} [context] - {url, method} for debugging.
 * @returns {SalesforceError}
 */
export function normalizeRestError(error, {url = null, method = null} = {}) {
  if (error instanceof SalesforceError) {
    if (url && !error.url) {
      error.url = url;
    }
    if (method && !error.method) {
      error.method = method;
    }
    return error;
  }

  const name = error?.name || "";
  const statusCode = Number.isFinite(error?.status) ? error.status
    : (Number.isFinite(error?.statusCode) ? error.statusCode
    : (Number.isFinite(error?.xhr?.status) ? error.xhr.status : null));
  const message = error?.message || "Unknown Salesforce REST error";

  // Abort is never a transient failure.
  if (name === "AbortError" || name === "CanceledError") {
    return new SalesforceError(ERROR_CATEGORIES.CANCELLED, message, {
      original: error,
      url,
      method
    });
  }

  if (name === "SyntaxError" || name === "MalformedResponseError") {
    return new SalesforceError(ERROR_CATEGORIES.MALFORMED_RESPONSE, message, {
      original: error,
      statusCode,
      url,
      method
    });
  }

  if (name === "Unauthorized") {
    return new SalesforceError(ERROR_CATEGORIES.AUTHENTICATION, message, {
      original: error,
      statusCode: 401,
      url,
      method
    });
  }
  if (name === "Forbidden") {
    return new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, message, {
      original: error,
      statusCode: 403,
      url,
      method
    });
  }

  // XHR status 0 => network error / offline / timeout.
  if (statusCode === 0 || name === "NetworkError"
    || (name === "SalesforceRestError" && statusCode === 0)) {
    const isTimeout = /timeout|timed out/i.test(message);
    return new SalesforceError(
      isTimeout ? ERROR_CATEGORIES.TIMEOUT : ERROR_CATEGORIES.NETWORK_FAILURE,
      message,
      {original: error, statusCode: 0, url, method}
    );
  }

  const category = statusCode != null ? categoryForStatus(statusCode) : ERROR_CATEGORIES.UNKNOWN;
  return new SalesforceError(category, message, {
    original: error,
    statusCode,
    url,
    method,
    body: error?.detail ?? error?.body ?? null
  });
}

/** Map a SOAP fault code string to a category. */
export function categoryForFaultCode(faultCode, message) {
  const code = String(faultCode || "").trim();
  const text = String(message || "").toLowerCase();
  if (/^\s*INVALID_SESSION_ID\s*$/.test(faultCode) || /session expired or invalid/.test(text)) {
    return ERROR_CATEGORIES.AUTHENTICATION;
  }
  if (/insufficient_access|insufficient_privileges|readonly/i.test(code) || /insufficient access/i.test(text)) {
    return ERROR_CATEGORIES.AUTHORIZATION;
  }
  if (/request_limit_exceeded|api_limit|concurrent/i.test(code) || /rate.limit/i.test(text)) {
    return ERROR_CATEGORIES.RATE_LIMITED;
  }
  if (/invalid|cannot|malformed|save/i.test(code) || /unsupported/i.test(text)) {
    return ERROR_CATEGORIES.BAD_REQUEST;
  }
  if (/not.found|does not exist/i.test(text)) {
    return ERROR_CATEGORIES.NOT_FOUND;
  }
  return ERROR_CATEGORIES.UNKNOWN;
}

/**
 * Normalize a `sfConn.soap` failure (SFDC SOAP fault) into a categorized
 * SalesforceError.
 *
 * @param {Error} error - Error thrown by sfConn.soap (name "SalesforceSoapError",
 *   message = faultstring, detail = response XML document).
 * @param {Object} [context] - {method} for debugging.
 * @returns {SalesforceError}
 */
export function normalizeSoapError(error, {method = null} = {}) {
  if (error instanceof SalesforceError) {
    return error;
  }
  const name = error?.name || "";
  const message = error?.message || "Unknown Salesforce SOAP error";
  const faultCode = error?.faultCode || error?.faultcode
    || error?.detail?.querySelector?.("faultcode")?.textContent || null;
  const category = name === "SalesforceSoapError"
    ? categoryForFaultCode(faultCode, message)
    : ERROR_CATEGORIES.UNKNOWN;

  return new SalesforceError(category, message, {
    original: error,
    method: method || "soap",
    body: error?.detail ?? error?.response ?? null
  });
}

/**
 * Convenience factory for local failures produced by the intelligence core
 * itself (e.g. unsupported capability, budget exceeded, malformed local parse).
 */
export function createLocalError(category, message, original = null) {
  return new SalesforceError(category, message, {original});
}

/** Compact, safe representation of an error for debug surfaces/UI. */
export function toDebugString(error) {
  const e = error instanceof SalesforceError ? error : error || {};
  return [
    e.category || e.name || "UnknownError",
    e.message || "",
    e.statusCode != null ? `status=${e.statusCode}` : null,
    e.url ? `url=${e.url}` : null
  ].filter(Boolean).join(" | ");
}
