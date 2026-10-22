import {detectPageContext} from "./page-context.js";

export const SUPPORT_BUNDLE_VERSION = "1.0";
export const SUPPORT_BUNDLE_SETTINGS_KEY = "orglyst.supportBundle.settings";
export const SUPPORT_BUNDLE_TRACKING_KEY = "orglyst.supportBundle.tracking";
export const SUPPORT_BUNDLE_TRAIL_KEY = "orglyst.supportBundle.trail";
export const SUPPORT_BUNDLE_TRAIL_LIMIT = 20;

const DEFAULT_SETTINGS = Object.freeze({
  tracking: false,
  redact: false,
  maskRecordIds: false,
  maskOrgId: false,
  maskUsername: false
});

export function supportBundleSettings(storage = globalThis.localStorage) {
  try {
    const saved = JSON.parse(storage?.getItem(SUPPORT_BUNDLE_SETTINGS_KEY) || "{}");
    return {...DEFAULT_SETTINGS, ...saved};
  } catch {
    return {...DEFAULT_SETTINGS};
  }
}

export function saveSupportBundleSettings(settings, storage = globalThis.localStorage) {
  const clean = {...DEFAULT_SETTINGS, ...settings};
  storage?.setItem(SUPPORT_BUNDLE_SETTINGS_KEY, JSON.stringify(clean));
  return clean;
}

export function maskSalesforceId(value) {
  const id = String(value || "");
  return /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/.test(id) ? `${id.slice(0, 3)}${"*".repeat(id.length - 3)}` : value;
}

/** Keep the Salesforce host and path, removing query and fragment data by default. */
export function sanitizeSupportUrl(value, safeQueryKeys = []) {
  try {
    const url = new URL(value);
    const safe = new Set(safeQueryKeys);
    const query = new URLSearchParams();
    for (const key of safe) {
      for (const item of new URLSearchParams(url.search).getAll(key)) query.append(key, item);
    }
    return `${url.origin}${url.pathname}${query.size ? `?${query}` : ""}`;
  } catch {
    return "Not available: current page URL could not be parsed";
  }
}

export function isSalesforcePageUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && /(?:^|\.)(?:salesforce\.com|salesforce-setup\.com|salesforce\.mil|force\.com|force\.mil|cloudforce\.com|cloudforce\.mil|visualforce\.com|visualforce\.mil|crmforce\.mil|sfcrmapps\.cn|sfcrmproducts\.cn|salesforce-experience\.com|force\.com\.mcas\.ms)$/.test(url.hostname);
  } catch {
    return false;
  }
}

export function supportPageContext(value) {
  const context = detectPageContext(value);
  let url;
  try { url = new URL(value); } catch { url = null; }
  const path = url?.pathname || "";
  const pageType = /\/lightning\//.test(path)
    ? (/\/setup\//.test(path) ? "Setup" : "Lightning")
    : (/\/setup\//.test(path) || /\/p\/setup\//.test(path)
      ? "Setup" : (url && isSalesforcePageUrl(url.href) ? "Classic" : "Other"));
  return {url: sanitizeSupportUrl(value),
    pageType,
    objectApiName: context.objectApiName || null,
    recordId: context.recordId || null};
}

/** Defense-in-depth for both report text and user-entered notes. */
export function safetyScanSupportText(value) {
  const protectedHosts = [];
  return String(value ?? "")
    .replace(/\b(?:[a-z0-9-]+\.)*(?:salesforce\.com|salesforce-setup\.com|force\.com|visualforce\.com|cloudforce\.com)\b/gi,
      host => `\uE000ORG_HOST_${protectedHosts.push(host) - 1}\uE001`)
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[REDACTED EMAIL]")
    .replace(/(?<![A-Za-z0-9])(?:\+?\d{1,3}[-. ]?)?(?:\(\d{2,4}\)|\d{2,4})[-. ]\d{3,4}[-. ]\d{3,4}(?![A-Za-z0-9])|(?<![A-Za-z0-9])\d{10,15}(?![A-Za-z0-9])/g, "[REDACTED PHONE]")
    .replace(/\b(?:Bearer\s+)?[A-Za-z0-9._~+/-]{32,}={0,2}\b/g, "[REDACTED SECRET]")
    .replace(/\b[a-f0-9]{8}-[a-f0-9-]{27,}\b/gi, "[REDACTED SECRET]")
    .replace(/\uE000ORG_HOST_(\d+)\uE001/g, (_, index) => protectedHosts[Number(index)] || "[REDACTED HOST]");
}

export function sanitizeSupportValue(value, {redact = true, kind = "text", mask = true} = {}) {
  if (value == null || value === "") return "Not available";
  let result = String(value);
  if (kind === "id" && mask) result = maskSalesforceId(result);
  if (redact) result = safetyScanSupportText(result);
  return result;
}

export function appendSupportBreadcrumb(trail, event, limit = SUPPORT_BUNDLE_TRAIL_LIMIT) {
  const safeEvent = {
    at: event?.at || new Date().toISOString(),
    type: String(event?.type || "activity"),
    pageType: event?.pageType || "Not available",
    objectApiName: event?.objectApiName || null,
    feature: event?.feature || null,
    ...(event?.status != null ? {status: event.status} : {}),
    ...(event?.code ? {code: String(event.code).slice(0, 120)} : {}),
    ...(event?.message ? {message: safetyScanSupportText(String(event.message)).slice(0, 300)} : {}),
    ...(event?.recordId ? {recordId: event.recordId} : {})
  };
  return [...(Array.isArray(trail) ? trail : []), safeEvent].slice(-Math.max(0, limit));
}

export function formatSupportBundleMarkdown(bundle) {
  const redactionOptions = bundle.redactionOptions || {};
  const lines = ["# Orglyst Support Bundle", "", `- Schema version: ${bundle.schemaVersion}`,
    `- Generated: ${bundle.generatedAt}`, `- Redaction: ${bundle.redactionApplied ? "on" : "off"}`,
    `- Sensitive text masked: ${redactionOptions.sensitiveTextMasked ? "yes" : "no"}`,
    `- Record IDs masked: ${bundle.redactionOptions?.recordIdsMasked ? "yes" : "no"}`,
    `- Org ID masked: ${bundle.redactionOptions?.orgIdMasked ? "yes" : "no"}`,
    `- Username masked: ${bundle.redactionOptions?.usernameMasked ? "yes" : "no"}`, ""];
  for (const [key, section] of Object.entries(bundle.sections || {})) {
    if (!section?.included) continue;
    lines.push(`## ${section.label || key}`, "");
    if (section.data && typeof section.data === "object" && !Array.isArray(section.data)) {
      for (const [name, value] of Object.entries(section.data)) lines.push(`- **${name}:** ${typeof value === "object" ? JSON.stringify(value) : value}`);
    } else if (Array.isArray(section.data)) {
      if (!section.data.length) lines.push("- None");
      else {
        section.data.forEach(item => lines.push(typeof item === "object" && item?.type === "page navigation"
          ? `- ${item.at} · Visited ${item.pageType} page${item.objectApiName ? ` · ${item.objectApiName}` : ""}`
          : `- ${JSON.stringify(item)}`));
      }
    } else lines.push(String(section.error || section.data || "Not available"));
    lines.push("");
  }
  const report = lines.join("\n");
  return redactionOptions.sensitiveTextMasked ? safetyScanSupportText(report) : report;
}

export function finalSafetyScan(value) {
  return safetyScanSupportText(typeof value === "string" ? value : JSON.stringify(value, null, 2));
}
