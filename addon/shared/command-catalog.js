/**
 * Command catalog: everything Command can offer without asking Salesforce.
 *
 * Extension tools, intelligence capabilities, Setup pages, question routing
 * and context quick actions. Pure and synchronous, so the popup shows these
 * instantly; Salesforce-backed results come from CommandSearchService.
 *
 * Routing is deterministic: a question is sent to the feature whose evidence
 * answers it. Anything else goes to the Agent (when the build includes it),
 * which asks before any change.
 */
import {PAGE_KINDS} from "./page-context.js";
import {AGENT_ENABLED} from "./features.js";

const API_NAME = /^[A-Za-z][A-Za-z0-9_]{0,79}$/;
const QUALIFIED_NAME = /^[A-Za-z][A-Za-z0-9_]{0,79}(?:\.[A-Za-z][A-Za-z0-9_]{0,79})?$/;
const SALESFORCE_ID = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;
export const DEFAULT_AGENT_URL = "http://localhost:5173/";
export const AGENT_URL_STORAGE_KEY = "agentAppUrl";

/** Result groups, in the order Command shows them. */
export const RESULT_GROUPS = Object.freeze({
  CONTEXT: "For this page",
  ACTIONS: "Quick actions",
  INTELLIGENCE: "Intelligence",
  RECORDS: "Records",
  USERS: "Users",
  OBJECTS: "Objects",
  FIELDS: "Fields",
  FLOWS: "Flows",
  APEX: "Apex",
  PERMISSIONS: "Permissions",
  METADATA: "Metadata",
  SETUP: "Setup pages",
  EXPLORE: "Explore",
  RECENT: "Recent",
  TOOLS: "Tools",
  AGENT: "Agent"
});

export const MONITOR_FOCUS = Object.freeze({
  ATTENTION: "attention",
  TIMELINE: "timeline",
  SECURITY: "security",
  HEALTH: "health",
  TRACKING: "tracking",
  AUTOMATION: "automation",
  METADATA: "metadata",
  DATA: "data"
});

export const EXTENSION_TOOLS = Object.freeze([
  {id: "data-export", label: "Data Export", detail: "Run SOQL and export records", page: "data-export", keywords: "soql query export csv excel"},
  {id: "data-import", label: "Data Import", detail: "Insert, update, upsert or delete records", page: "data-import", keywords: "import insert update upsert delete csv load"},
  {id: "debug-log", label: "Logs Viewer", detail: "Read Apex debug logs", page: "debug-log", keywords: "debug logs apex errors"},
  {id: "field-creator", label: "Field Creator", detail: "Create fields in bulk", page: "field-creator", keywords: "create new fields"},
  {id: "metadata-retrieve", label: "Download Metadata", detail: "Retrieve metadata as a package", page: "metadata-retrieve", keywords: "retrieve package xml download"},
  {id: "dependencies-explorer", label: "Dependencies Explorer", detail: "Browse native metadata dependencies", page: "dependencies-explorer", keywords: "dependency dependencies where used references"},
  {id: "limits", label: "Org Limits", detail: "API, storage and platform limits", page: "limits", keywords: "limits api storage usage"},
  {id: "explore-api", label: "Explore API", detail: "Browse the REST API", page: "explore-api", keywords: "rest api explore"},
  {id: "rest-explore", label: "REST Explorer", detail: "Send REST requests", page: "rest-explore", keywords: "rest request http call"},
  {id: "event-monitor", label: "Event Monitor", detail: "Subscribe to platform events and change data capture", page: "event-monitor", keywords: "platform events streaming cdc"},
  {id: "api-statistics", label: "API Statistics", detail: "Calls this extension made", page: "api-statistics", keywords: "api calls statistics"},
  {id: "options", label: "Options", detail: "Extension settings", page: "options", keywords: "settings preferences configure"},
  // Offered only where the popup offers it (the org has a Consumer Key in Options > API).
  {id: "generate-token",
    label: "Generate Access Token",
    detail: "For orgs with API Access Control: sign in once for an API token",
    keywords: "token oauth access api control connected app sign in",
    action: {type: "generate-token"},
    onlyWhenOffered: true}
]);

/** The intelligence capabilities (each opens its existing page). */
export const INTELLIGENCE_FEATURES = Object.freeze([
  {id: "flow-intelligence",
    label: "Flow Intelligence",
    detail: "Understand what a flow does, what it touches, and its risks",
    page: "flow-intelligence",
    keywords: "flow flows automation process builder logic"},
  {id: "permission-analysis",
    label: "Permission Analysis",
    detail: "Who can access what, and exactly which grant gives it",
    page: "permission-analysis",
    keywords: "permissions access security profile permission set user access 360 who can"},
  {id: "likely-unused",
    label: "Unused Metadata",
    detail: "Components with no evidence of use, with the evidence",
    page: "likely-unused",
    keywords: "unused cleanup technical debt likely unused"},
  {id: "dependencies-explorer",
    label: "Dependency Explorer",
    detail: "Trace references across metadata and code",
    page: "dependencies-explorer",
    keywords: "dependency dependencies references where used"},
  {id: "impact",
    label: "Impact Analysis",
    detail: "What a change to one component would affect",
    page: "impact-analysis",
    keywords: "impact change risk blast radius"},
  {id: "metadata-360",
    label: "Metadata 360",
    detail: "Everything about one component: dependencies, usage, access",
    page: "metadata-360",
    keywords: "component overview profile everything about used by"},
  {id: "ai-explain",
    label: "AI Explain",
    detail: "Explains verified evidence inside each feature; set up its provider",
    page: "options",
    params: {selectedTab: "contextual-ai"},
    keywords: "ai explain einstein prompt"}
]);

// --- links -------------------------------------------------------------------------

/** An extension page link; empty parameters are left out. */
export function extensionLink(page, params = {}, host = null) {
  const query = new URLSearchParams();
  if (host) query.set("host", host);
  for (const [key, value] of Object.entries(params)) {
    if (value != null && value !== "") query.set(key, String(value));
  }
  return `${page}.html?${query}`;
}

/** A Salesforce URL on the org's own host (never another domain). */
export function salesforceLink(host, path) {
  if (!host || !/^[A-Za-z0-9.-]+$/.test(host) || !String(path).startsWith("/")) return null;
  return `https://${host}${path}`;
}

/** The Agent app URL: http(s) only, default the local Agent app. */
export function agentBaseUrl(value) {
  try {
    const url = new URL(value || DEFAULT_AGENT_URL);
    return ["http:", "https:"].includes(url.protocol) ? `${url.origin}${url.pathname}` : DEFAULT_AGENT_URL;
  } catch {
    return DEFAULT_AGENT_URL;
  }
}

/**
 * Opens the Agent with a question filled in but not sent. The question goes
 * in the fragment, which the browser never sends to a server; the Agent app
 * signs in to Salesforce itself, so no Salesforce session is passed.
 */
export function agentLink(question, baseUrl = DEFAULT_AGENT_URL) {
  const base = agentBaseUrl(baseUrl);
  const text = String(question || "").trim().slice(0, 2000);
  return text ? `${base}#ask=${encodeURIComponent(text)}` : base;
}

// --- context -------------------------------------------------------------------------

/** API names a context can safely put in links (never a raw Id where a name is needed). */
export function contextSubjects(context) {
  const objectRef = context?.objectApiName || context?.objectRef || null;
  const objectApiName = objectRef && API_NAME.test(objectRef) && !(SALESFORCE_ID.test(objectRef) && objectRef.startsWith("01I"))
    ? objectRef : null;
  const fieldRef = context?.fieldRef || null;
  const fieldApiName = fieldRef && API_NAME.test(fieldRef) && !(SALESFORCE_ID.test(fieldRef) && fieldRef.startsWith("00N"))
    ? fieldRef : null;
  return {objectApiName, fieldApiName, qualifiedField: objectApiName && fieldApiName ? `${objectApiName}.${fieldApiName}` : null};
}

/** A short, human label for the page that is open ("Account record", "Flow"...). */
export function describeContext(context) {
  const {objectApiName, qualifiedField} = contextSubjects(context);
  switch (context?.kind) {
    case PAGE_KINDS.RECORD: return objectApiName ? `${objectApiName} record` : "Record";
    case PAGE_KINDS.OBJECT: return objectApiName ? `${objectApiName} object` : "Object";
    case PAGE_KINDS.FIELD: return qualifiedField ? `${qualifiedField} field` : "Field";
    case PAGE_KINDS.FLOW: return "Flow";
    case PAGE_KINDS.USER: return "User";
    case PAGE_KINDS.PERMISSION_SET: return "Permission set";
    case PAGE_KINDS.PROFILE: return "Profile";
    default: return null;
  }
}

function metadata360(host, type, q, tab = null) {
  return extensionLink("metadata-360", {type, q, tab}, host);
}

function flowLink(host, context) {
  return extensionLink("flow-intelligence", {flowId: context.flowVersionId, flowDefId: context.flowDefinitionId}, host);
}

/** The component the open page is about, as Org Explorer 360 opens it ({type, q}), or null. */
export function contextComponent(context) {
  const {objectApiName, qualifiedField} = contextSubjects(context);
  switch (context?.kind) {
    case PAGE_KINDS.FIELD: return qualifiedField ? {type: "CustomField", q: qualifiedField} : (objectApiName ? {type: "CustomObject", q: objectApiName} : null);
    case PAGE_KINDS.RECORD:
    case PAGE_KINDS.OBJECT: return objectApiName ? {type: "CustomObject", q: objectApiName} : null;
    case PAGE_KINDS.FLOW: return context.flowDefinitionId ? {type: "Flow", q: context.flowDefinitionId} : null;
    case PAGE_KINDS.USER: return context.userId ? {type: "User", q: context.userId} : null;
    case PAGE_KINDS.PERMISSION_SET: return context.permissionSetId ? {type: "PermissionSet", q: context.permissionSetId} : null;
    case PAGE_KINDS.PROFILE: return context.profileId ? {type: "Profile", q: context.profileId} : null;
    default: return null;
  }
}

export const DEFAULT_QUICK_ACTIONS_ROW1 = Object.freeze(["inspect-record", "download-metadata", "logs-viewer"]);
export const DEFAULT_QUICK_ACTIONS_ROW2 = Object.freeze(["flow-intelligence", "likely-unused", "data-export"]);

export const FIXED_DEFAULT_ACTIONS = Object.freeze([
  {id: "inspect-record", label: "Inspect record", icon: "inspect", detail: "Record 360: every field, related record, change and access decision"},
  {id: "download-metadata", label: "Download metadata", icon: "download", detail: "Retrieve metadata as a package"},
  {id: "logs-viewer", label: "Logs Viewer", icon: "logs", detail: "Read and monitor Apex debug logs"}
]);

export const AVAILABLE_CUSTOM_ACTIONS = Object.freeze([
  {id: "flow-intelligence", label: "Flow intelligence", icon: "flow", detail: "Analyze Flows for best practices and issues"},
  {id: "likely-unused", label: "Unused metadata", icon: "trash", detail: "Evidence-based unused metadata scan"},
  {id: "data-export", label: "Data export", icon: "export", detail: "Run SOQL and export records"},
  {id: "data-import", label: "Data import", icon: "import", detail: "Insert, update, upsert or delete records"},
  {id: "impact-analysis", label: "Impact analysis", icon: "target", detail: "Metadata blast radius and dependency walk"},
  {id: "permission-analysis", label: "Permission Analysis", icon: "shield", detail: "Investigate user, object and record access"},
  {id: "dependencies-explorer", label: "Dependency Explorer", icon: "link", detail: "Browse native metadata dependencies"},
  {id: "limits", label: "Org limits", icon: "gauge", detail: "API, storage and platform limits"},
  {id: "event-monitor", label: "Event monitor", icon: "monitor", detail: "Platform events and change data capture"},
  {id: "field-creator", label: "Field creator", icon: "edit", detail: "Create custom fields in bulk"},
  {id: "explore-api", label: "API Explorer", icon: "explore", detail: "Browse the REST API"},
  {id: "rest-explore", label: "REST Explorer", icon: "command", detail: "Send REST requests"},
  {id: "flow-scanner", label: "Flow scanner", icon: "flow", detail: "Scan Flows for issues and best practices"}
]);

export function getStoredCustomRow2() {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem("commandQuickActionsRow2");
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) return parsed;
  } catch {
    return null;
  }
  return null;
}

/**
 * Command's quick actions:
 * - Upper line (default / fixed): Inspect record, Download metadata, Logs Viewer
 * - Below line (customizable): defaults to Flow intelligence, Unused metadata, Data export
 *   and can be customized and changed with other features.
 */
export function commandTiles(context, {host = null, agent = AGENT_ENABLED, customRow2 = null} = {}) {
  const {objectApiName, qualifiedField} = contextSubjects(context);
  const component = contextComponent(context);
  const onRecord = context?.kind === PAGE_KINDS.RECORD;
  const usedFirst = component && ["CustomObject", "CustomField"].includes(component.type);
  const describe = describeContext(context);
  const tile = (id, label, icon, detail, target) => ({key: `tile:${id}`, id, group: RESULT_GROUPS.ACTIONS, label, icon, detail, ...target});
  const access = (() => {
    switch (context?.kind) {
      case PAGE_KINDS.RECORD: return {href: extensionLink("permission-analysis", {user: "me", tab: "records", record: context.recordId}, host),
        detail: "Your access to this record, and why"};
      case PAGE_KINDS.USER: return {href: extensionLink("permission-analysis", {user: context.userId}, host), detail: "This user's access: User Access 360"};
      case PAGE_KINDS.FIELD: return qualifiedField ? {href: extensionLink("permission-analysis", {mode: "field", subject: qualifiedField}, host),
        detail: `Who can read or edit ${qualifiedField}`} : null;
      case PAGE_KINDS.OBJECT: return objectApiName ? {href: extensionLink("permission-analysis", {mode: "object", subject: objectApiName}, host),
        detail: `Who can access ${objectApiName}`} : null;
      default: return null;
    }
  })() || {href: extensionLink("permission-analysis", {user: "me"}, host), detail: "Your access: User Access 360"};
  const question = component
    ? `Explain ${describe ? `this ${describe}` : "this component"}${component.type === "CustomObject" && !onRecord ? "" : ` (${component.q})`}: what it is for, what uses it, and what to watch out for.`
    : "What should I know about this Salesforce org?";

  function buildTile(id) {
    switch (id) {
      case "inspect-record":
        return tile("inspect-record", "Inspect record", "inspect",
          onRecord ? "Record 360: every field, related record, change and access decision" : "Record 360: open a record by Id or URL",
          {action: {type: "record360", recordId: onRecord ? context.recordId : null, objectApiName: onRecord ? objectApiName : null}});
      case "download-metadata":
      case "metadata-retrieve":
        return tile("download-metadata", "Download metadata", "download",
          "Retrieve metadata as a package",
          {href: extensionLink("metadata-retrieve", {}, host)});
      case "logs-viewer":
      case "debug-log":
        return tile("logs-viewer", "Logs Viewer", "logs",
          "Read and monitor Apex debug logs",
          {href: extensionLink("debug-log", {}, host)});
      case "flow-intelligence":
        return tile("flow-intelligence", "Flow intelligence", "flow",
          "Analyze Flows for best practices and issues",
          {href: extensionLink("flow-intelligence", {}, host)});
      case "likely-unused":
      case "unused-metadata":
        return tile("likely-unused", "Unused metadata", "trash",
          "Evidence-based unused metadata scan",
          {href: extensionLink("likely-unused", {}, host)});
      case "data-export":
        return tile("data-export", "Data export", "export",
          "Run SOQL and export records",
          {href: extensionLink("data-export", {}, host)});
      case "data-import":
        return tile("data-import", "Data import", "import",
          "Insert, update, upsert or delete records",
          {href: extensionLink("data-import", {}, host)});
      case "analyze-object":
        return tile("analyze-object", "Object & impact", "cube",
          objectApiName ? `${objectApiName}: change risk, automation, access, references and field health` : "Choose an object: change risk and impact",
          {action: {type: "object-analysis", objectApiName: objectApiName || null}});
      case "check-access":
        return tile("check-access", "Check access", "shield", access.detail, {href: access.href});
      case "permission-analysis":
        return tile("permission-analysis", "Permission Analysis", "shield",
          "Investigate user, object and record access",
          {href: extensionLink("permission-analysis", {user: "me"}, host)});
      case "dependencies-explorer":
        return tile("dependencies-explorer", "Dependency Explorer", "link",
          "Browse native metadata dependencies",
          {href: extensionLink("dependencies-explorer", {}, host)});
      case "find-dependencies":
        return tile("find-dependencies", "Dependencies", "link",
          component ? `${usedFirst ? "What uses" : "What it uses:"} ${component.q}` : "Choose a component",
          {action: {type: "explore", component, tab: usedFirst ? "Used By" : "Dependencies"}});
      case "compare-records":
        return tile("compare-records", "Compare records", "compare",
          onRecord ? "This record next to another, field by field" : "Two records of one object, field by field",
          {action: {type: "record360", recordId: onRecord ? context.recordId : null, objectApiName: onRecord ? objectApiName : null, tab: "compare"}});
      case "metadata-360":
        return tile("metadata-360", "Metadata 360", "layers",
          component ? `${component.q} in Metadata 360` : "Everything about one component",
          {href: component && component.type !== "User" ? extensionLink("metadata-360", {type: component.type, q: component.q}, host)
          : extensionLink("metadata-360", {}, host)});
      case "impact-analysis":
        return tile("impact-analysis", "Impact analysis", "target",
          "Blast radius and dependency walk",
          {href: extensionLink("impact-analysis", {}, host)});
      case "limits":
        return tile("limits", "Org limits", "gauge",
          "API, storage and platform limits",
          {href: extensionLink("limits", {}, host)});
      case "event-monitor":
        return tile("event-monitor", "Event monitor", "monitor",
          "Platform events and change data capture",
          {href: extensionLink("event-monitor", {}, host)});
      case "field-creator":
        return tile("field-creator", "Field creator", "edit",
          "Create custom fields in bulk",
          {href: extensionLink("field-creator", {}, host)});
      case "explore-api":
        return tile("explore-api", "API Explorer", "explore",
          "Browse the REST API",
          {href: extensionLink("explore-api", {}, host)});
      case "rest-explore":
        return tile("rest-explore", "REST Explorer", "command",
          "Send REST requests",
          {href: extensionLink("rest-explore", {}, host)});
      case "flow-scanner":
        return tile("flow-scanner", "Flow scanner", "flow",
          "Scan Flows for issues and best practices",
          {href: extensionLink("flow-scanner", {}, host)});
      case "explain-ai":
        return agent ? tile("explain-ai", "Explain with AI", "sparkles",
          component ? `The Agent explains ${describe || "this page"}` : "Ask the Agent about this org",
          {action: {type: "agent", question}}) : null;
      case "ask-agent":
        return agent ? tile("ask-agent", "Ask Agent", "agent",
          "Ask, explain and act, with evidence",
          {action: {type: "agent"}}) : null;
      default:
        return null;
    }
  }

  const row1Ids = DEFAULT_QUICK_ACTIONS_ROW1;
  const row2Ids = customRow2 || getStoredCustomRow2() || DEFAULT_QUICK_ACTIONS_ROW2;

  const row1Tiles = row1Ids.map(buildTile).filter(Boolean);
  const row2Tiles = row2Ids.map(buildTile).filter(Boolean).filter(item => agent || !AGENT_TILES.has(item.id));

  return [...row1Tiles, ...row2Tiles];
}

/** The quick actions that open the Agent. */
const AGENT_TILES = new Set(["explain-ai", "ask-agent"]);

/** Quick actions for the page that is open. Each opens an existing feature. */
export function quickActions(context, {host = null, agentUrl = DEFAULT_AGENT_URL, agent = AGENT_ENABLED} = {}) {
  const {objectApiName, qualifiedField} = contextSubjects(context);
  const actions = [];
  const add = (key, label, detail, target) => actions.push({key: `action:${key}`, group: RESULT_GROUPS.ACTIONS, label, detail, ...target});
  const explain = question => agent && add("explain", "Explain with AI", "Opens the Agent with this question", {href: agentLink(question, agentUrl), external: true});
  // Tools views: the original record / user boxes (Show all data, New, Login As, debug logs...).
  const tool = (key, label, detail, subject) => add(key, label, detail, {action: {type: "tool", ...subject}});
  switch (context?.kind) {
    case PAGE_KINDS.RECORD:
      tool("record-tools", "Record tools", "Show all data, edit, related lists and more", {kind: "sobject", recordId: context.recordId, objectApiName});
      add("quick-edit", "Quick edit", "Key fields of this record; edit one with a confirmation", {
        action: {type: "preview", recordId: context.recordId, objectApiName}});
      add("inspect-record", "Show all data", "Every field and value of this record", {action: {type: "object-action", name: "clickAllDataBtn"}});
      if (objectApiName) {
        add("inspect-object", "Inspect object", `${objectApiName} fields and describe`, {href: extensionLink("inspect", {objectType: objectApiName}, host)});
        add("inspect-fields", "Inspect fields", "Object Manager fields", {
          href: salesforceLink(host, `/lightning/setup/ObjectManager/${objectApiName}/FieldsAndRelationships/view`), external: true});
      }
      add("my-access", "View my access", "Why you can or cannot edit this record", {
        href: extensionLink("permission-analysis", {user: "me", tab: "records", record: context.recordId}, host)});
      if (objectApiName) {
        add("permissions", "Check permissions", `Who can access ${objectApiName}`, {
          href: extensionLink("permission-analysis", {mode: "object", subject: objectApiName}, host)});
        add("dependencies", "Find dependencies", `What ${objectApiName} depends on`, {href: metadata360(host, "CustomObject", objectApiName, "Dependencies")});
        add("impact", "Analyze impact", `What a change to ${objectApiName} would affect`, {href: extensionLink("impact-analysis", {type: "CustomObject", q: objectApiName}, host)});
      }
      explain(`Explain this ${objectApiName || "Salesforce"} record (${context.recordId}).`);
      break;
    case PAGE_KINDS.OBJECT:
      if (objectApiName) {
        tool("object-tools", "Object tools", "Fields, list views, new record and more", {kind: "sobject", objectApiName});
        add("inspect-object", "Inspect object", `${objectApiName} fields and describe`, {href: extensionLink("inspect", {objectType: objectApiName}, host)});
        add("permissions", "Check permissions", `Who can access ${objectApiName}`, {
          href: extensionLink("permission-analysis", {mode: "object", subject: objectApiName}, host)});
        add("dependencies", "Find dependencies", "What it depends on", {href: metadata360(host, "CustomObject", objectApiName, "Dependencies")});
        add("impact", "Analyze impact", "What a change would affect", {href: extensionLink("impact-analysis", {type: "CustomObject", q: objectApiName}, host)});
        add("metadata", "Open in Metadata 360", "Overview, usage and access", {href: metadata360(host, "CustomObject", objectApiName)});
        explain(`Tell me everything about the ${objectApiName} object.`);
      }
      break;
    case PAGE_KINDS.FIELD:
      if (qualifiedField) {
        add("permissions", "Check permissions", `Who can read or edit ${qualifiedField}`, {
          href: extensionLink("permission-analysis", {mode: "field", subject: qualifiedField}, host)});
        add("used-by", "Where is it used?", "Flows, Apex and layouts that reference it", {href: metadata360(host, "CustomField", qualifiedField, "Used By")});
        add("impact", "Analyze impact", "What a change would affect", {href: extensionLink("impact-analysis", {type: "CustomField", q: qualifiedField}, host)});
        add("usage", "Is it unused?", "Usage evidence for this field", {href: metadata360(host, "CustomField", qualifiedField, "Usage")});
        explain(`Explain the ${qualifiedField} field and where it is used.`);
      }
      break;
    case PAGE_KINDS.FLOW:
      add("open-flow", "Open in Flow Intelligence", "Logic, dependencies and risks", {href: flowLink(host, context)});
      if (context.flowDefinitionId) {
        add("dependencies", "Find dependencies", "What this flow depends on", {href: metadata360(host, "Flow", context.flowDefinitionId, "Dependencies")});
        add("impact", "Analyze impact", "What a change would affect", {href: extensionLink("impact-analysis", {type: "Flow", q: context.flowDefinitionId}, host)});
      }
      explain("Explain this flow: what starts it, what it changes, and its risks.");
      break;
    case PAGE_KINDS.USER:
      tool("user-tools", "User tools", "Login as, reset password, debug logs, language", {kind: "users", userId: context.userId});
      add("user-access", "View user access", "User Access 360", {href: extensionLink("permission-analysis", {user: context.userId}, host)});
      add("user-activity", "Login activity", "Recent logins", {href: extensionLink("permission-analysis", {user: context.userId, tab: "activity"}, host)});
      add("user-risk", "High-impact access", "Sensitive permissions and their sources", {
        href: extensionLink("permission-analysis", {user: context.userId, tab: "risk"}, host)});
      explain("Why does this user have the access they have?");
      break;
    case PAGE_KINDS.PERMISSION_SET:
    case PAGE_KINDS.PROFILE: {
      const type = context.kind === PAGE_KINDS.PROFILE ? "Profile" : "PermissionSet";
      const id = context.permissionSetId || context.profileId;
      add("access", "Who has it", "Assigned users and what it grants", {href: metadata360(host, type, id, "Access")});
      add("metadata", "Open in Metadata 360", "Overview and evidence", {href: metadata360(host, type, id)});
      break;
    }
    default:
      add("my-access", "View my access", "Your permissions and where they come from", {href: extensionLink("permission-analysis", {user: "me"}, host)});
      add("changes", "What changed recently", "Setup changes and metadata in the last 7 days", {action: {type: "monitor", focus: MONITOR_FOCUS.TIMELINE}});
      add("unused", "Find unused metadata", "Components with no evidence of use", {href: extensionLink("likely-unused", {}, host)});
      tool("my-user-tools", "My user tools", "Your user record, debug logs, language and locale", {kind: "users"});
  }
  return actions;
}

// --- question routing -------------------------------------------------------------------

const VERBS = "access|read|see|view|edit|update|create|delete|modify|run";

function subjectOrContext(raw, context) {
  const cleaned = String(raw || "").replace(/^(?:the|this)\s+/i, "").replace(/\s+(?:object|field|records?)$/i, "").trim();
  if (/^(?:object|record|field|page)$/i.test(cleaned) || !cleaned) {
    const {objectApiName, qualifiedField} = contextSubjects(context);
    return context?.kind === PAGE_KINDS.FIELD ? qualifiedField : objectApiName;
  }
  return QUALIFIED_NAME.test(cleaned) ? cleaned : null;
}

function titleCaseKey(words) {
  const key = String(words).trim().split(/\s+/).map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()).join("");
  return /^[A-Za-z][A-Za-z0-9]{1,79}$/.test(key) ? key : null;
}

/** True when text reads like a question or an instruction rather than a name. */
export function isQuestion(text) {
  const value = String(text || "").trim();
  return /\?$/.test(value) || (/\s/.test(value)
    && /^(?:who|what|why|how|where|when|which|is|are|can|could|does|do|show|list|find|explain|tell|create|add|update|change|set|delete|remove|give|help)\b/i.test(value));
}

/**
 * Routes a question to the features that answer it with evidence.
 * Returns [{key, group, label, detail, href|action}], best first. Ends with
 * "Ask the Agent" for questions when the build includes the Agent, since it can
 * do what routing cannot.
 */
export function routeQuestion(text, {context = null, host = null, agentUrl = DEFAULT_AGENT_URL, agent = AGENT_ENABLED} = {}) {
  // Sentence punctuation is not part of a name ("...about this object.").
  const original = String(text || "").trim();
  const query = original.replace(/[.!]+$/, "").trim();
  if (!query) return [];
  const lower = query.toLowerCase();
  const routes = [];
  const add = (key, label, detail, target, group = RESULT_GROUPS.INTELLIGENCE) =>
    routes.push({key: `route:${key}`, group, label, detail, ...target});
  const {objectApiName, qualifiedField} = contextSubjects(context);

  // Who can <verb> <Object|Object.Field>?
  const who = query.match(new RegExp(`^(?:who|which users?)\\s+(?:can|could|has|have)\\s+(?:${VERBS})(?:\\s+(?:to|access to|on))?\\s+(.+?)\\s*\\??$`, "i"));
  const whoSubject = who ? subjectOrContext(who[1], context) : null;
  if (whoSubject) {
    add("who-can", `Who can access ${whoSubject}?`, "Permission Analysis: every user, with the grant behind it",
      {href: extensionLink("permission-analysis", {mode: whoSubject.includes(".") ? "field" : "object", subject: whoSubject}, host)});
  }
  // Who has <system permission>? ("Who has Modify All Data?")
  const whoHas = !whoSubject && query.match(/^(?:who|which users?)\s+(?:has|have)\s+(?:the\s+)?(.+?)(?:\s+permission)?\s*\??$/i);
  if (whoHas) {
    const key = titleCaseKey(whoHas[1]);
    if (key) {
      add("who-has", `Who has ${whoHas[1].trim()}?`, "Permission Analysis: system permission holders",
        {href: extensionLink("permission-analysis", {mode: "permission", subject: key}, host)});
    }
  }
  // Why can('t) <user> <verb> <thing>?  / Why does this user have access?
  const why = query.match(new RegExp(`^why\\s+(?:can(?:'t|not)?|cannot|does(?:n't)?|doesn't|is(?:n't)?)\\s+(.+?)\\s+(?:not\\s+)?(?:able\\s+to\\s+)?(?:${VERBS}|have(?:\\s+access)?)\\b\\s*(.*?)\\s*\\??$`, "i"));
  if (why) {
    const person = why[1].trim();
    if (/^(?:this user|the user|he|she|they)$/i.test(person)) {
      if (context?.kind === PAGE_KINDS.USER) {
        add("why-user", "Explain this user's access", "User Access 360: every grant and its source",
          {href: extensionLink("permission-analysis", {user: context.userId, tab: "sources"}, host)});
      }
    } else if (/^(?:i|me)$/i.test(person)) {
      add("why-me", "Explain my access", "User Access 360 for you", {href: extensionLink("permission-analysis", {user: "me"}, host)});
    } else if (!/^(?:this|that|the|a|an|my|our)\b/i.test(person) && /^[\p{L}\p{N} .'@_-]{2,80}$/u.test(person)) {
      // A person's name ("John", "Jane Smith"); "this flow" and the like are not people.
      add("why-user", `Look up ${person}'s access`, "User Access 360: find the user, then Objects or Explain",
        {href: extensionLink("permission-analysis", {find: person}, host)});
    }
  }
  // Where is X used? / What uses X?
  const used = query.match(/^(?:where\s+(?:is|are)\s+(.+?)\s+used|what\s+uses\s+(.+?)|what\s+references\s+(.+?))\s*\??$/i);
  if (used) {
    const raw = (used[1] || used[2] || used[3] || "").trim();
    const subject = subjectOrContext(raw, context);
    if (subject) {
      const qualified = subject.includes(".") ? subject : (objectApiName && !/__c$/i.test(subject) ? `${objectApiName}.${subject}` : subject);
      const type = qualified.includes(".") ? "CustomField" : (/__c$/i.test(qualified) ? "CustomObject" : "CustomField");
      add("used-by", `Where is ${qualified} used?`, "Metadata 360: Used By, from native dependencies and references",
        {href: metadata360(host, type, qualified, "Used By")});
      add("dependencies", "Dependency Explorer", "Browse native metadata dependencies", {href: extensionLink("dependencies-explorer", {}, host)});
    }
  }
  // Unused / cleanup.
  if (/\bunused\b|\bnot used\b|\bnever used\b|\bclean\s?up\b/i.test(lower)) {
    if (/\bthis field\b/.test(lower) && qualifiedField) {
      add("field-usage", `Is ${qualifiedField} unused?`, "Metadata 360: usage evidence for this field", {href: metadata360(host, "CustomField", qualifiedField, "Usage")});
    }
    add("unused", "Find likely unused metadata", "Unused Metadata: components with no evidence of use", {href: extensionLink("likely-unused", {}, host)});
  }
  // Flows.
  if (/\bflows?\b/.test(lower) && /\b(explain|why|what does|how does|understand)\b/.test(lower)) {
    add("flow", context?.kind === PAGE_KINDS.FLOW ? "Explain this flow" : "Open Flow Intelligence", "Flow Intelligence: logic, dependencies, risks",
      {href: context?.kind === PAGE_KINDS.FLOW ? flowLink(host, context) : extensionLink("flow-intelligence", {}, host)});
  }
  // Everything about X.
  const about = query.match(/(?:tell me\s+)?(?:everything|all)\s+about\s+(.+?)\s*\??$/i);
  if (about) {
    const subject = subjectOrContext(about[1], context);
    if (subject) {
      const type = subject.includes(".") ? "CustomField" : "CustomObject";
      add("about", `Everything about ${subject}`, "Metadata 360: overview, dependencies, usage, access", {href: metadata360(host, type, subject)});
    }
  }
  // Impact / dependencies.
  if (/\bimpact\b/.test(lower)) {
    const subject = qualifiedField || objectApiName;
    add("impact", subject ? `Impact of changing ${subject}` : "Impact Analysis", "What a change would affect, with coverage and confidence",
      {href: subject ? extensionLink("impact-analysis", {type: qualifiedField ? "CustomField" : "CustomObject", q: subject}, host) : extensionLink("impact-analysis", {}, host)});
  }
  if (/\bdepend(?:s|ency|encies)\b/.test(lower) && !used) {
    add("dependencies", "Dependency Explorer", "Browse native metadata dependencies", {href: extensionLink("dependencies-explorer", {}, host)});
  }
  // Monitor questions: answered with this org's change and health data.
  const monitor = focus => ({action: {type: "monitor", focus}});
  if (/\bneeds? attention\b|\bwhat should i (?:look at|check)\b|\borg health\b/.test(lower)) {
    add("attention", "What needs attention", "Monitor: evidence-backed items to review", monitor(MONITOR_FOCUS.ATTENTION), "Monitor");
  }
  if (/\bsince last (?:week|month|time)\b|\bwho gained\b|\bgained (?:access|modify|admin)|\bcompare snapshots?\b|\bchange tracking\b/.test(lower)) {
    add("tracking", "What changed since the last snapshot", "Monitor: exact before/after differences", monitor(MONITOR_FOCUS.TRACKING), "Monitor");
  }
  if (/\bhealth ?check\b|\bsecurity health\b|\bfailed logins?\b|\bsuspicious logins?\b|\blogins? from\b/.test(lower)) {
    add("health", "Security health", "Monitor: Health Check score, risky settings and login anomalies", monitor(MONITOR_FOCUS.HEALTH), "Monitor");
  }
  if (/\b(?:changed|changes|modified|happened)\b/.test(lower)) {
    if (/\bsecurity\b|\bpermission|\baccess\b/.test(lower)) {
      add("security", "Security and permission changes", "Monitor: new high-impact grants and permission changes", monitor(MONITOR_FOCUS.SECURITY), "Monitor");
    } else if (/\bflows?\b|\bautomation\b/.test(lower)) {
      add("automation", "Recent automation changes", "Monitor: flows changed in the last 7 days", monitor(MONITOR_FOCUS.AUTOMATION), "Monitor");
    } else if (/\bmetadata\b|\bfields?\b|\bapex\b/.test(lower)) {
      add("metadata", "Recent metadata changes", "Monitor: components changed in the last 7 days", monitor(MONITOR_FOCUS.METADATA), "Monitor");
    } else {
      add("timeline", "What changed recently", "Monitor: Setup Audit Trail and changed metadata", monitor(MONITOR_FOCUS.TIMELINE), "Monitor");
    }
  } else if (/\bhigh[- ]impact\b|\bsecurity\b/.test(lower)) {
    add("security", "Security signals", "Monitor: high-impact access and recent grants", monitor(MONITOR_FOCUS.SECURITY), "Monitor");
  }
  // Fields of an object.
  const fields = query.match(/^(?:what|which|show|list)?\s*(?:me\s+)?(?:the\s+)?fields?\s+(?:does|on|of|in)?\s*([A-Za-z][A-Za-z0-9_]*)?(?:\s+have)?\s*\??$/i);
  if (fields) {
    const subject = fields[1] && API_NAME.test(fields[1]) && !/^(does|on|of|in)$/i.test(fields[1]) ? fields[1] : objectApiName;
    if (subject) add("fields", `Fields of ${subject}`, "Inspect: every field with its type and your access", {href: extensionLink("inspect", {objectType: subject}, host)});
  }
  if (agent && (isQuestion(query) || routes.length)) {
    const writes = /^(?:create|add|insert|new|update|change|set|delete|remove|deploy)\b/i.test(query);
    routes.push({key: "route:agent",
      group: RESULT_GROUPS.AGENT,
      label: "Ask the Agent",
      detail: writes ? "The Agent shows the change and asks before making it" : "General and Salesforce questions, analysis and actions",
      href: agentLink(original, agentUrl),
      external: true,
      question: original});
  }
  return routes;
}

/**
 * One-word searches read in the context of the open page: on an Account
 * record, "permissions" means access to Account and to this record.
 */
export function contextResults(text, {context = null, host = null} = {}) {
  const term = String(text || "").trim().toLowerCase();
  const {objectApiName, qualifiedField} = contextSubjects(context);
  const results = [];
  const add = (key, label, detail, target) => results.push({key: `context:${key}`, group: RESULT_GROUPS.CONTEXT, label, detail, ...target});
  if (/^(?:permissions?|access|security|sharing|who)$/.test(term)) {
    if (context?.kind === PAGE_KINDS.FIELD && qualifiedField) {
      add("field-access", `Who can read or edit ${qualifiedField}`, "Permission Analysis",
        {href: extensionLink("permission-analysis", {mode: "field", subject: qualifiedField}, host)});
    }
    if (context?.kind === PAGE_KINDS.RECORD) {
      add("record-access", "Your access to this record", "Salesforce's verdict for you, and why",
        {href: extensionLink("permission-analysis", {user: "me", tab: "records", record: context.recordId}, host)});
    }
    if (objectApiName) {
      add("object-access", `Who can access ${objectApiName}`, "Permission Analysis: every user and the grant behind it",
        {href: extensionLink("permission-analysis", {mode: "object", subject: objectApiName}, host)});
    }
    if (context?.kind === PAGE_KINDS.USER) {
      add("user-access", "This user's access", "User Access 360", {href: extensionLink("permission-analysis", {user: context.userId}, host)});
    }
  }
  if (/^(?:fields?|columns?)$/.test(term) && objectApiName) {
    add("explore-fields", `Explore ${objectApiName} fields`, "Org Explorer 360: types, relationships and where each is used",
      {action: {type: "explore", component: {type: "CustomObject", q: objectApiName}, tab: "Fields"}});
    add("fields", `All ${objectApiName} fields`, "Inspect: every field, its type and your access",
      {href: extensionLink("inspect", {objectType: objectApiName}, host)});
  }
  if (/^(?:dependencies|dependency|used|usage|where used|impact)$/.test(term)) {
    const component = contextComponent(context);
    if (component) {
      add("explore-used", `What uses ${component.q}`, "Org Explorer 360: references and impact",
        {action: {type: "explore", component, tab: term === "impact" ? "Impact" : "Used By"}});
    }
  }
  if (/^(?:flows?|automations?|triggers?|process(?:es)?)$/.test(term) && context?.kind === PAGE_KINDS.FLOW) {
    add("flow", "This flow in Flow Intelligence", "Logic, dependencies and risks", {href: flowLink(host, context)});
  }
  return results;
}

// --- local search ------------------------------------------------------------------------

function score(label, keywords, term) {
  const name = label.toLowerCase();
  if (name === term) return 100;
  if (name.startsWith(term)) return 80;
  if (name.split(/[\s>/-]+/).some(word => word.startsWith(term))) return 60;
  if (name.includes(term)) return 40;
  return keywords && keywords.toLowerCase().split(/\s+/).some(word => word.startsWith(term)) ? 20 : 0;
}

function best(items, term, limit, toResult) {
  return items.map(item => ({item, score: score(item.label, item.keywords, term)}))
    .filter(entry => entry.score > 0)
    .sort((left, right) => right.score - left.score || left.item.label.localeCompare(right.item.label))
    .slice(0, limit)
    .map(entry => toResult(entry.item));
}

/** Orglyst's own workspaces in Command, found by name or by what they do. */
export const COMMAND_WORKSPACES = Object.freeze([
  {id: "org-explorer",
    label: "Org Explorer 360",
    detail: "Understand any Salesforce component from one place",
    keywords: "explore explorer component overview 360 understand",
    action: {type: "explore"}},
  {id: "investigations",
    label: "Investigation Center",
    detail: "Investigate a Salesforce question and keep the answer",
    keywords: "investigate investigation investigations saved evidence",
    action: {type: "investigate"}}
]);

/** Recent items whose name matches (opened, analyzed or investigated in this browser). */
export function recentResults(text, recent = [], limit = 3) {
  const term = String(text || "").trim().toLowerCase();
  if (term.length < 2) return [];
  return recent.filter(item => String(item.label || "").toLowerCase().includes(term)).slice(0, limit)
    .map(item => ({...item, key: `recent:${item.key}`, group: RESULT_GROUPS.RECENT, detail: item.detail || item.group || null}));
}

/** Instant results: tools, intelligence capabilities and Setup pages. */
/**
 * Results that need no Salesforce call. `toolLinks` (id → {href, shortcut}) are the popup's own links to the
 * tools, which carry the open page (Data Export on this record) and the tool's single-key shortcut.
 */
export function localResults(text, {host = null, setupLinks = [], toolLinks = {}} = {}) {
  const term = String(text || "").trim().toLowerCase();
  if (!term) return [];
  const question = isQuestion(text);
  return [
    // A question can always become an investigation (Investigation Center runs it on evidence).
    ...(question ? [{key: "investigate",
      group: RESULT_GROUPS.EXPLORE,
      label: `Investigate: ${String(text).trim()}`,
      detail: "Investigation Center: evidence, analysis and a result you can keep",
      action: {type: "investigate", question: String(text).trim()}}] : []),
    ...(question ? [] : best(COMMAND_WORKSPACES, term, 2, workspace => ({key: `workspace:${workspace.id}`,
      group: RESULT_GROUPS.EXPLORE,
      label: workspace.label,
      detail: workspace.detail,
      action: workspace.action}))),
    ...best(INTELLIGENCE_FEATURES, term, 3, feature => ({key: `feature:${feature.id}`,
      group: RESULT_GROUPS.INTELLIGENCE,
      label: feature.label,
      detail: feature.detail,
      href: extensionLink(feature.page, feature.params || {}, host)})),
    ...best(setupLinks.filter(link => link?.label && String(link.link || "").startsWith("/")), term, 5,
      link => ({key: `setup:${link.link}`,
        group: RESULT_GROUPS.SETUP,
        label: link.label,
        detail: link.section || "Setup",
        href: salesforceLink(host, link.link),
        external: true})),
    ...best(EXTENSION_TOOLS.filter(tool => !tool.onlyWhenOffered || toolLinks[tool.id]), term, 3, tool => ({key: `tool:${tool.id}`,
      group: RESULT_GROUPS.TOOLS,
      label: tool.label,
      detail: toolLinks[tool.id]?.shortcut ? `${tool.detail} · key ${toolLinks[tool.id].shortcut}` : tool.detail,
      ...(tool.action ? {action: tool.action} : {href: toolLinks[tool.id]?.href || extensionLink(tool.page, {}, host)})}))
  ];
}

// --- recent --------------------------------------------------------------------------------

export const RECENT_LIMIT = 8;

/** Adds an opened result to the front of the recent list (no duplicates, bounded). */
export function rememberRecent(recent, result) {
  if (!result?.key || !result.label) return recent || [];
  const entry = {key: result.key,
    group: result.group,
    label: result.label,
    detail: result.detail || null,
    href: result.href || null,
    external: Boolean(result.external),
    action: result.action || null,
    explore: result.explore || null};
  return [entry, ...(recent || []).filter(item => item.key !== entry.key)].slice(0, RECENT_LIMIT);
}
