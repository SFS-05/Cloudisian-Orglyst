/**
 * What kind of Salesforce page a URL is, and the identifiers on it.
 *
 * Pure and dependency-free, so the popup can use it at startup without
 * loading the analysis engines (PageContextService re-exports it).
 */
export const PAGE_KINDS = Object.freeze({
  RECORD: "record",
  USER: "user",
  FLOW: "flow",
  OBJECT: "object",
  FIELD: "field",
  PERMISSION_SET: "permissionSet",
  PROFILE: "profile",
  HOME: "home"
});

const ID = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;
const API_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const FLOW_VERSION_PREFIX = "301";
const FLOW_DEFINITION_PREFIX = "300";
const USER_PREFIX = "005";
const PERMISSION_SET_PREFIX = "0PS";
const PROFILE_PREFIX = "00e";

function idKind(id) {
  if (!ID.test(id || "")) return null;
  const prefix = id.slice(0, 3);
  if (prefix === USER_PREFIX) return PAGE_KINDS.USER;
  if (prefix === FLOW_VERSION_PREFIX || prefix === FLOW_DEFINITION_PREFIX) return PAGE_KINDS.FLOW;
  if (prefix === PERMISSION_SET_PREFIX) return PAGE_KINDS.PERMISSION_SET;
  if (prefix === PROFILE_PREFIX) return PAGE_KINDS.PROFILE;
  return PAGE_KINDS.RECORD;
}

function fromId(id, objectApiName = null) {
  const kind = idKind(id);
  if (!kind) return {kind: PAGE_KINDS.HOME};
  if (kind === PAGE_KINDS.FLOW) {
    return id.startsWith(FLOW_VERSION_PREFIX) ? {kind, flowVersionId: id} : {kind, flowDefinitionId: id};
  }
  if (kind === PAGE_KINDS.USER) return {kind, userId: id};
  if (kind === PAGE_KINDS.PERMISSION_SET) return {kind, permissionSetId: id};
  if (kind === PAGE_KINDS.PROFILE) return {kind, profileId: id};
  return {kind, recordId: id, objectApiName: objectApiName && API_NAME.test(objectApiName) ? objectApiName : null};
}

/** What kind of Salesforce page a URL is, and the identifiers on it. Pure. */
export function detectPageContext(href) {
  let url;
  try {
    url = new URL(href);
  } catch {
    return {kind: PAGE_KINDS.HOME};
  }
  const path = url.pathname;
  if (path.includes("/builder_platform_interaction/flowBuilder.app")) {
    const flowId = url.searchParams.get("flowId");
    return flowId && ID.test(flowId) ? fromId(flowId) : {kind: PAGE_KINDS.HOME};
  }
  const objectManager = path.match(/^\/lightning\/setup\/ObjectManager\/([A-Za-z0-9_]+)(?:\/([A-Za-z]+)(?:\/([A-Za-z0-9_]+))?)?/);
  if (objectManager) {
    const [, objectRef, section, item] = objectManager;
    if (["FieldsAndRelationships"].includes(section) && item && item !== "view") {
      return {kind: PAGE_KINDS.FIELD, objectRef, fieldRef: item};
    }
    return {kind: PAGE_KINDS.OBJECT, objectRef};
  }
  const permSet = path.match(/^\/lightning\/setup\/PermSets\/(0PS[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?)\b/);
  if (permSet) return {kind: PAGE_KINDS.PERMISSION_SET, permissionSetId: permSet[1]};
  if (path.startsWith("/lightning/setup/")) {
    const address = url.searchParams.get("address");
    let decoded = "";
    try {
      decoded = address ? decodeURIComponent(address) : "";
    } catch {
      decoded = "";
    }
    const match = decoded.match(/^\/([a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?)(?:[/?]|$)/);
    return match ? fromId(match[1]) : {kind: PAGE_KINDS.HOME};
  }
  const lightningRecord = path.match(/^\/lightning\/r\/([A-Za-z0-9_]+)\/([a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?)(?:\/|$)/);
  if (lightningRecord) return fromId(lightningRecord[2], lightningRecord[1]);
  const lightningObject = path.match(/^\/lightning\/o\/([A-Za-z0-9_]+)\//);
  if (lightningObject) return {kind: PAGE_KINDS.OBJECT, objectRef: lightningObject[1]};
  const classic = path.match(/^\/([a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?)(?:\/|$)/);
  if (classic && /\.(salesforce|force)\.(com|mil)$/.test(url.hostname)) return fromId(classic[1]);
  return {kind: PAGE_KINDS.HOME};
}
