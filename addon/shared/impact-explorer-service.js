/**
 * Impact Explorer: "what happens if I change this?" for one field, object, flow,
 * Apex class, Apex trigger or validation rule, answered in one place.
 *
 * What uses it (Salesforce's dependency index), what mentions it only in code
 * (a text search of Apex, confirmed line by line, for the dynamic references
 * the index cannot see), who can edit or run it, how many records hold a value,
 * which tests cover it, and what it relies on. A change risk is scored from
 * that evidence: every point names its reason, and a part Salesforce did not
 * answer is listed as unknown, never counted as safe. It also says what none of
 * these sources can see (reports, integrations, managed code...), so a short
 * list is never read as "safe to change". Import-pure: Salesforce access comes
 * through the injected capabilities; objects reuse Object & impact's analysis.
 */
import {ERROR_CATEGORIES, SalesforceError} from "./errors.js";
import {extensionLink} from "./command-catalog.js";

export const IMPACT_TYPES = Object.freeze({
  FIELD: "CustomField",
  OBJECT: "CustomObject",
  FLOW: "Flow",
  APEX_CLASS: "ApexClass",
  APEX_TRIGGER: "ApexTrigger",
  VALIDATION_RULE: "ValidationRule"
});

const TYPE_LABELS = Object.freeze({CustomField: "Field",
  CustomObject: "Object",
  Flow: "Flow",
  ApexClass: "Apex class",
  ApexTrigger: "Apex trigger",
  ValidationRule: "Validation rule"});

export function impactTypeLabel(type) {
  return TYPE_LABELS[type] || type || "Component";
}

/** The kinds of component a change can reach, in the order the reach map draws them. */
export const REACH_KINDS = Object.freeze([
  {key: "flows", label: "Automation (flows)", short: "Automation", types: ["Flow", "FlowDefinition"]},
  {key: "rules",
    label: "Validation and workflow rules",
    short: "Rules",
    types: ["ValidationRule", "WorkflowRule", "WorkflowFieldUpdate", "WorkflowAlert", "WorkflowTask", "AssignmentRule", "DuplicateRule", "MatchingRule",
      "EscalationRule", "AutoResponseRule", "ApprovalProcess"]},
  {key: "fields", label: "Fields", short: "Fields", types: ["CustomField"]},
  {key: "objects", label: "Objects", short: "Objects", types: ["CustomObject", "StandardEntity"]},
  {key: "code", label: "Apex and Visualforce", short: "Apex", types: ["ApexClass", "ApexTrigger", "ApexPage", "ApexComponent"]},
  {key: "ui",
    label: "UI (layouts, pages and components)",
    short: "UI",
    types: ["Layout", "FlexiPage", "CompactLayout", "QuickActionDefinition", "LightningComponentBundle", "AuraDefinitionBundle", "ListView", "WebLink"]},
  {key: "reports", label: "Reports and dashboards", short: "Reports", types: ["Report", "ReportType", "Dashboard"]},
  {key: "other", label: "Other components", short: "Other", types: []},
  {key: "text", label: "Named only in code", short: "In code", types: []}
].map(kind => Object.freeze({...kind, types: Object.freeze(kind.types)})));

const KIND_BY_TYPE = new Map(REACH_KINDS.flatMap(kind => kind.types.map(type => [type, kind.key])));
const AUTOMATION_KINDS = new Set(["flows", "rules"]);

export function reachKind(type) {
  return KIND_BY_TYPE.get(type) || "other";
}

const DEPENDENCY_TYPE_LABELS = Object.freeze({Flow: "Flow",
  FlowDefinition: "Flow",
  ValidationRule: "Validation rule",
  WorkflowRule: "Workflow rule",
  WorkflowFieldUpdate: "Field update",
  WorkflowAlert: "Email alert",
  CustomField: "Field",
  CustomObject: "Object",
  StandardEntity: "Object",
  ApexClass: "Apex class",
  ApexTrigger: "Apex trigger",
  ApexPage: "Visualforce page",
  ApexComponent: "Visualforce component",
  Layout: "Page layout",
  FlexiPage: "Lightning page",
  CompactLayout: "Compact layout",
  QuickActionDefinition: "Quick action",
  LightningComponentBundle: "Lightning web component",
  AuraDefinitionBundle: "Aura component",
  Report: "Report",
  ReportType: "Report type",
  Dashboard: "Dashboard",
  EmailTemplate: "Email template",
  StaticResource: "Static resource",
  GlobalValueSet: "Global value set",
  ListView: "List view",
  WebLink: "Button or link"});

/** Dependency types Metadata 360 opens by Id, and the type name it uses for them. */
const METADATA_360_TYPES = Object.freeze({ApexClass: "ApexClass",
  ApexTrigger: "ApexTrigger",
  ValidationRule: "ValidationRule",
  Layout: "Layout",
  EmailTemplate: "EmailTemplate",
  StaticResource: "StaticResource",
  LightningComponentBundle: "LightningWebComponent",
  AuraDefinitionBundle: "AuraComponent"});

const SALESFORCE_ID = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;
const API_NAME = /^[A-Za-z][A-Za-z0-9_]{0,79}$/;
const QUALIFIED = /^([A-Za-z][A-Za-z0-9_]{0,79})\.([A-Za-z][A-Za-z0-9_]{0,79})$/;
const PARTIAL_QUALIFIED = /^([A-Za-z][A-Za-z0-9_]{0,79})\.([A-Za-z0-9_]{0,80})$/;
const ID_TYPES = Object.freeze({"00N": "CustomField", "01I": "CustomObject", "300": "Flow", "01p": "ApexClass", "01q": "ApexTrigger", "03d": "ValidationRule"});
/** The dependency index answers at most this many rows per question. */
export const DEPENDENCY_ROW_LIMIT = 2000;
/** Apex read to confirm a text match, at most. */
const CODE_CANDIDATES = 15;
/** Field names too common to search for as text: nearly every class would match. */
const COMMON_FIELDS = new Set(["id", "name", "ownerid", "createddate", "createdbyid", "lastmodifieddate", "lastmodifiedbyid", "systemmodstamp",
  "isdeleted", "recordtypeid", "currencyisocode"]);
const TRIGGER_EVENTS = Object.freeze([["UsageBeforeInsert", "before insert"], ["UsageAfterInsert", "after insert"], ["UsageBeforeUpdate", "before update"],
  ["UsageAfterUpdate", "after update"], ["UsageBeforeDelete", "before delete"], ["UsageAfterDelete", "after delete"], ["UsageAfterUndelete", "after undelete"]]);
const AUTOMATIC_FLOWS = /^(?:RecordBeforeSave|RecordAfterSave|RecordBeforeDelete|Scheduled|PlatformEvent)/;
const DEPLOY_COVERAGE = 75;
/** A namespace before a name: standard_approvals__EvaluateApproval. API names have no other double underscore. */
const NAMESPACE_PREFIX = /^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)*__/;
const PROCESS_TYPES = Object.freeze({Flow: "Screen flow",
  AutoLaunchedFlow: "Autolaunched flow",
  Workflow: "Process Builder process",
  CustomEvent: "Process Builder process",
  InvocableProcess: "Process Builder process",
  LoginFlow: "Login flow",
  Orchestrator: "Orchestration"});
const RECORD_EVENTS = Object.freeze({Create: "is created", Update: "is updated", CreateAndUpdate: "is created or updated", Delete: "is deleted"});

function text(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function plural(count, one, many = `${one}s`) {
  return `${count.toLocaleString()} ${count === 1 ? one : many}`;
}

/** The verb that agrees with a count: one flow "uses", two flows "use". */
function agree(count, one, many) {
  return count === 1 ? one : many;
}

function listText(names) {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function cancelled(error, signal) {
  return error?.category === ERROR_CATEGORIES.CANCELLED || Boolean(signal?.aborted);
}

function failure(error) {
  return {message: error?.message || "Salesforce did not answer.", category: error?.category || ERROR_CATEGORIES.UNKNOWN};
}

/** {value} or {error}: one source failing never fails the analysis. A cancellation still stops it. */
async function attempt(work, signal) {
  try {
    return {value: await work()};
  } catch (error) {
    if (cancelled(error, signal)) throw error;
    return {error: failure(error)};
  }
}

function same(left, right) {
  return String(left || "").slice(0, 15) === String(right || "").slice(0, 15) && Boolean(left);
}

/** The same flow DurableId: an Id compares on its first 15 characters, a name (standard_approvals__X) whole. */
function sameDurableId(left, right) {
  const [a, b] = [String(left || ""), String(right || "")];
  if (!a || !b) return false;
  return SALESFORCE_ID.test(a) && SALESFORCE_ID.test(b) ? a.slice(0, 15) === b.slice(0, 15) : a.toLowerCase() === b.toLowerCase();
}

/** A flow's API name with its namespace, as Flow Builder and Apex write it. */
export function flowApiName(flow) {
  const name = text(flow?.ApiName) || "";
  const namespace = text(flow?.NamespacePrefix);
  return namespace && name && !name.startsWith(`${namespace}__`) ? `${namespace}__${name}` : name;
}

/** What kind of flow it is, in Setup's words: Record-triggered flow, Screen flow... */
export function flowKind(flow) {
  const trigger = text(flow?.TriggerType) || "";
  if (/^Record/.test(trigger)) return "Record-triggered flow";
  if (trigger === "Scheduled") return "Schedule-triggered flow";
  if (trigger === "PlatformEvent") return "Platform event-triggered flow";
  const type = text(flow?.ProcessType);
  return PROCESS_TYPES[type] || (type ? type.replace(/([a-z])([A-Z])/g, "$1 $2") : "Flow");
}

/** When it starts, in a sentence; null when the flow's type does not say. */
export function flowStart(flow) {
  const trigger = text(flow?.TriggerType);
  if (trigger === "RecordBeforeSave" || trigger === "RecordAfterSave") {
    return `When a record ${RECORD_EVENTS[flow.RecordTriggerType] || "is saved"}, ${trigger === "RecordBeforeSave" ? "before" : "after"} it is saved`;
  }
  if (trigger === "RecordBeforeDelete") return "Before a record is deleted";
  if (trigger === "Scheduled") return "On a schedule";
  if (trigger === "PlatformEvent") return "When a platform event arrives";
  if (!trigger && flow?.ProcessType === "Flow") return "When a user runs it from a page, button or action";
  if (!trigger && flow?.ProcessType === "AutoLaunchedFlow") return "When Apex, another flow or the API calls it";
  return null;
}

/** A Salesforce type and Id, guessed from what someone typed (Object.Field, an Id). */
export function guessSubject(value) {
  const term = String(value || "").trim();
  if (QUALIFIED.test(term)) return {type: IMPACT_TYPES.FIELD, q: term};
  if (SALESFORCE_ID.test(term) && ID_TYPES[term.slice(0, 3)]) return {type: ID_TYPES[term.slice(0, 3)], q: term};
  return null;
}

/** The lines of code that mention a name as a whole word (not inside a longer name); at most `limit`. */
export function findMentions(source, name, limit = 2) {
  const body = typeof source === "string" ? source : "";
  if (!body || !name) return [];
  const escaped = String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(^|[^A-Za-z0-9_])${escaped}($|[^A-Za-z0-9_])`, "i");
  const lines = [];
  body.split(/\r?\n/).some((line, index) => {
    if (pattern.test(line)) lines.push({line: index + 1, text: line.trim().slice(0, 160)});
    return lines.length >= limit;
  });
  return lines;
}

/** What a dependency row points at, from the side of the subject (usedBy: who references it; dependsOn: what it references). */
export function dependencyItem(row, direction, host = null) {
  const usedBy = direction === "usedBy";
  const id = usedBy ? row.MetadataComponentId : row.RefMetadataComponentId;
  const type = (usedBy ? row.MetadataComponentType : row.RefMetadataComponentType) || "Unknown";
  const name = (usedBy ? row.MetadataComponentName : row.RefMetadataComponentName) || id;
  const namespace = usedBy ? row.MetadataComponentNamespace : row.RefMetadataComponentNamespace;
  return {key: `${type}:${String(id).slice(0, 15)}`,
    id,
    type,
    typeLabel: DEPENDENCY_TYPE_LABELS[type] || type,
    name: namespace && !String(name).startsWith(`${namespace}__`) ? `${namespace}__${name}` : name,
    kind: reachKind(type),
    source: "index",
    ...componentLinks(type, id, name, host)};
}

/** Where a component opens (its own page) and whether Impact Explorer can analyze it in turn. */
export function componentLinks(type, id, name, host = null) {
  const links = {};
  if (!SALESFORCE_ID.test(String(id || ""))) return links;
  if (type === "Flow") {
    links.href = extensionLink("flow-intelligence", {flowId: id}, host);
    if (API_NAME.test(String(name || ""))) links.impact = {type: IMPACT_TYPES.FLOW, q: name};
  } else if (type === "FlowDefinition") {
    links.href = extensionLink("flow-intelligence", {flowDefId: id}, host);
    links.impact = {type: IMPACT_TYPES.FLOW, q: id};
  } else if (METADATA_360_TYPES[type]) {
    links.href = extensionLink("metadata-360", {type: METADATA_360_TYPES[type], q: id}, host);
  }
  if (type === "CustomField") links.impact = {type: IMPACT_TYPES.FIELD, q: id};
  if (["ApexClass", "ApexTrigger", "ValidationRule"].includes(type)) links.impact = {type, q: id};
  return links;
}

/** Reach items grouped by kind, in the reach map's order, each kind with its items. */
export function reachGroups(items) {
  const groups = new Map();
  for (const item of items || []) {
    const kind = REACH_KINDS.find(entry => entry.key === item.kind) || REACH_KINDS.find(entry => entry.key === "other");
    if (!groups.has(kind.key)) groups.set(kind.key, {key: kind.key, label: kind.label, short: kind.short, count: 0, items: []});
    const group = groups.get(kind.key);
    group.count += 1;
    group.items.push(item);
  }
  return REACH_KINDS.filter(kind => groups.has(kind.key)).map(kind => groups.get(kind.key));
}

/** Apex that mentions it by name in its code but is not in the dependency index's list (dynamic or string references). */
export function textOnlyMentions(parts) {
  if (parts?.code?.state !== "available") return [];
  const listed = new Set(parts.usedBy?.state === "available" ? parts.usedBy.items.map(item => item.key) : []);
  return parts.code.items.filter(item => !listed.has(item.key));
}

/**
 * Everything a change reaches: what uses it in the index (with the matching code lines when the
 * text search found them too), then what mentions it only in code.
 */
export function reachItems(report) {
  const parts = report?.parts || {};
  const lines = new Map((parts.code?.state === "available" ? parts.code.items : []).map(item => [item.key, item.lines]));
  const usedBy = (parts.usedBy?.state === "available" ? parts.usedBy.items : []).map(item => (lines.has(item.key) ? {...item, lines: lines.get(item.key)} : item));
  return [...usedBy, ...textOnlyMentions(parts).map(item => ({...item, kind: "text"}))];
}

function riskLevel(score) {
  return score >= 9 ? "Critical" : (score >= 6 ? "High" : (score >= 3 ? "Medium" : "Low"));
}

/**
 * The change risk, from evidence. Each source adds points with its reason; a source that was not
 * measured is listed under unknown, and the level is then a floor (`incomplete`), never "safe".
 */
export function impactRisk(report) {
  const {subject, parts = {}} = report || {};
  const reasons = [];
  const unknown = [];
  const add = (points, reason) => {
    if (points > 0) reasons.push({points, text: reason});
  };
  const objectRisk = subject?.type === IMPACT_TYPES.OBJECT ? parts.object?.risk : null;
  if (subject?.type === IMPACT_TYPES.OBJECT) {
    // Object & impact already scores records, automation, references, Apex and editors.
    if (objectRisk) {
      reasons.push(...objectRisk.reasons.map(item => ({points: item.points, text: item.reason})));
      unknown.push(...objectRisk.unknown);
    } else {
      unknown.push("what uses it, what runs on it and who can edit it");
    }
  }
  const usedBy = subject?.type === IMPACT_TYPES.OBJECT ? null : parts.usedBy;
  if (usedBy?.state === "available") {
    const total = usedBy.total;
    add(total >= 20 ? 3 : (total >= 5 ? 2 : (total >= 1 ? 1 : 0)), `${plural(total, "component")} ${agree(total, "uses", "use")} it`);
    const groups = reachGroups(usedBy.items);
    const automation = groups.filter(group => AUTOMATION_KINDS.has(group.key)).reduce((sum, group) => sum + group.count, 0);
    add(automation >= 5 ? 2 : (automation >= 1 ? 1 : 0),
      `${plural(automation, "flow or rule", "flows and rules")} ${agree(automation, "uses", "use")} it: a change can make ${agree(automation, "it", "them")} fail when records are saved`);
    const code = groups.find(group => group.key === "code")?.count || 0;
    add(code ? 1 : 0, `${plural(code, "Apex class or Visualforce page", "Apex classes and Visualforce pages")} ${agree(code, "uses", "use")} it: deployments and tests can fail`);
  } else if (usedBy && usedBy.state !== "notApplicable") {
    unknown.push(usedBy.unknown || "what uses it");
  }
  const code = parts.code;
  if (code?.state === "available") {
    const extra = textOnlyMentions(parts).length;
    add(extra ? 1 + (extra >= 5 ? 1 : 0) : 0,
      `${plural(extra, "more class or trigger", "more classes and triggers")} ${agree(extra, "names", "name")} it in code that Salesforce does not track: a change can break ${agree(extra, "it", "them")} without warning`);
  } else if (code && code.state !== "notApplicable") {
    unknown.push("code that names it");
  }
  const access = subject?.type === IMPACT_TYPES.OBJECT ? null : parts.access;
  if (access?.state === "available" && Number.isFinite(access.users)) {
    add(access.users >= 100 ? 2 : (access.users >= 10 ? 1 : 0), `${plural(access.users, "active user")} ${access.verb || "can edit it"}`);
  } else if (access && !["available", "notApplicable"].includes(access.state)) {
    unknown.push(access.unknown || "who can edit it");
  }
  const data = subject?.type === IMPACT_TYPES.OBJECT ? null : parts.data;
  if (data?.state === "available") {
    if (Number.isFinite(data.filled)) {
      add(data.filled >= 100_000 ? 2 : (data.filled >= 1_000 ? 1 : 0), `${plural(data.filled, "record")} ${agree(data.filled, "holds", "hold")} a value: a type or value change must handle ${agree(data.filled, "it", "them")}`);
    }
    if (data.inactive?.length) add(1, `${plural(data.inactive.length, "value")} in your data ${data.inactive.length === 1 ? "is" : "are"} not active in the picklist`);
  } else if (data && data.state === "unavailable") {
    unknown.push("how many records hold a value");
  }
  if (subject?.field?.required) add(1, "It is required: every save must set it");
  if (subject?.type === IMPACT_TYPES.FLOW && subject.flow?.active && subject.flow.automatic) {
    add(1, `It runs automatically${subject.flow.object ? ` on ${subject.flow.object} records` : ""}`);
  }
  if (subject?.type === IMPACT_TYPES.VALIDATION_RULE && subject.rule?.active) add(1, "It is active: a change can block or allow saves at once");
  if (subject?.type === IMPACT_TYPES.APEX_TRIGGER && subject.trigger?.active) add(1, `It runs on every ${subject.trigger.object || ""} save it handles`.replace("  ", " "));
  const tests = parts.tests;
  if (tests?.state === "available") {
    if (tests.percent == null) {
      unknown.push("test coverage (no test has run against it)");
    } else {
      if (tests.percent < DEPLOY_COVERAGE) add(2, `Test coverage is ${tests.percent}%: a deployment needs ${DEPLOY_COVERAGE}%`);
      if (!tests.tests.length) add(1, "No test class covers it in the last test run");
    }
  } else if (tests && tests.state === "unavailable") {
    unknown.push("test coverage");
  }
  const score = reasons.reduce((sum, item) => sum + item.points, 0);
  return {level: riskLevel(score), score, reasons: reasons.sort((left, right) => right.points - left.points), unknown, incomplete: unknown.length > 0};
}

/** One sentence: the level and the facts behind it. */
export function impactSummary(report) {
  const {parts = {}, subject} = report || {};
  const risk = report?.risk || impactRisk(report);
  const facts = [];
  const usedBy = parts.usedBy;
  if (usedBy?.state === "available") facts.push(usedBy.total ? `${plural(usedBy.total, "component")} ${agree(usedBy.total, "uses", "use")} it` : "nothing that Salesforce tracks uses it");
  const extra = textOnlyMentions(parts).length;
  if (extra) facts.push(`${extra} more ${agree(extra, "names", "name")} it in code`);
  if (parts.access?.state === "available" && Number.isFinite(parts.access.users)) facts.push(`${plural(parts.access.users, "active user")} ${parts.access.verb || "can edit it"}`);
  if (parts.data?.state === "available" && parts.data.percent != null) {
    facts.push(`${parts.data.percent}% of ${plural(parts.data.total, "record")} hold a value`);
  } else if (parts.data?.state === "available" && Number.isFinite(parts.data.records)) {
    facts.push(`it holds ${plural(parts.data.records, "record")}`);
  }
  if (parts.tests?.state === "available" && parts.tests.percent != null) facts.push(`its tests cover ${parts.tests.percent}%`);
  const level = `${risk.level} change risk${risk.incomplete ? " on what could be measured" : ""}`;
  if (!facts.length) return `${level}${subject ? ` for ${subject.apiName}` : ""}.`;
  const sentence = listText(facts);
  return `${level}: ${sentence}.`;
}

/** What to check before the change, from the same evidence, most specific first. */
export function impactChecklist(report) {
  const {subject, parts = {}} = report || {};
  const steps = [];
  const groups = reachGroups(parts.usedBy?.state === "available" ? parts.usedBy.items : []);
  const countOf = key => groups.find(group => group.key === key)?.count || 0;
  if (countOf("flows")) steps.push(`Open the ${plural(countOf("flows"), "flow")} that ${agree(countOf("flows"), "uses", "use")} it and check every element that reads or sets it.`);
  if (countOf("rules")) steps.push(`Check the ${plural(countOf("rules"), "rule")} that ${agree(countOf("rules"), "uses", "use")} it: a changed value can block or allow saves.`);
  if (countOf("fields")) steps.push(`Recheck the ${plural(countOf("fields"), "field")} whose formula or filter uses it.`);
  if (countOf("code")) steps.push(`Update the ${plural(countOf("code"), "Apex class or Visualforce page", "Apex classes and Visualforce pages")} that ${agree(countOf("code"), "uses", "use")} it, and run ${agree(countOf("code"), "its", "their")} tests.`);
  const extra = textOnlyMentions(parts);
  if (extra.length) {
    steps.push(`Read the ${plural(extra.length, "class", "classes")} that ${agree(extra.length, "names", "name")} it only in code (${listText(extra.slice(0, 3).map(item => item.name))}${extra.length > 3 ? "…" : ""}): `
      + `Salesforce does not track ${agree(extra.length, "it", "them")}, so a break is silent.`);
  }
  if (countOf("ui")) steps.push(`Update the ${plural(countOf("ui"), "layout or Lightning page", "layouts and Lightning pages")} that ${agree(countOf("ui"), "shows", "show")} it.`);
  if (countOf("reports")) steps.push(`Check the ${plural(countOf("reports"), "report or dashboard", "reports and dashboards")} that ${agree(countOf("reports"), "uses", "use")} it.`);
  if (parts.data?.inactive?.length) {
    steps.push(`Map the ${plural(parts.data.inactive.length, "value")} in your data that ${parts.data.inactive.length === 1 ? "is" : "are"} not active in the picklist before you change the list.`);
  }
  if (parts.data?.state === "available" && parts.data.filled) {
    steps.push(`Plan how the ${plural(parts.data.filled, "record")} that ${agree(parts.data.filled, "holds", "hold")} a value will be updated.`);
  }
  if (parts.tests?.state === "available") {
    if (parts.tests.tests.length) {
      steps.push(`Run the ${plural(parts.tests.tests.length, "test class", "test classes")} that ${agree(parts.tests.tests.length, "covers", "cover")} it and keep coverage at ${DEPLOY_COVERAGE}% or more.`);
    } else steps.push(`Write a test that covers it: a deployment needs ${DEPLOY_COVERAGE}% coverage.`);
  }
  if (parts.access?.state === "available" && parts.access.users) steps.push(`Tell the ${plural(parts.access.users, "active user")} who can ${parts.access.verbShort || "edit it"} before the change goes live.`);
  if (subject?.type === IMPACT_TYPES.FIELD || subject?.type === IMPACT_TYPES.OBJECT) {
    steps.push("Check reports, list views and integrations by hand: Salesforce's dependency data does not list them all.");
  }
  steps.push("Make the change in a sandbox first, and keep the current metadata so you can roll back.");
  return steps;
}

/** What the evidence cannot see, and how far each source reaches. state: covered | partial | missing. */
export function blindSpots(report) {
  const {subject, parts = {}} = report || {};
  const spots = [];
  const usedBy = parts.usedBy;
  if (usedBy?.state === "available") {
    spots.push({key: "index",
      state: usedBy.truncated ? "partial" : "covered",
      title: "References Salesforce tracks",
      text: usedBy.truncated ? `Salesforce answered its maximum of ${DEPENDENCY_ROW_LIMIT.toLocaleString()} rows: there are more references than listed.`
      : "Flows, Apex, Visualforce, rules, formulas, layouts and Lightning pages that use it by name."});
  } else if (usedBy && usedBy.state !== "notApplicable") {
    spots.push({key: "index", state: "missing", title: "References Salesforce tracks", text: usedBy.reason || usedBy.error?.message || usedBy.unknown || "Salesforce did not answer."});
  }
  const code = parts.code;
  if (code?.state === "available") {
    spots.push({key: "dynamic",
      state: "partial",
      title: "Names built while code runs",
      text: `${plural(code.searched, "class or trigger was", "classes and triggers were")} read for the name. A name code puts together from pieces while it runs can still be missed.`});
  } else if (code && code.state !== "notApplicable") {
    spots.push({key: "dynamic", state: "missing", title: "Names built while code runs", text: code.reason || code.error?.message || "The code search did not answer."});
  }
  if (code?.hidden) spots.push({key: "managed", state: "missing", title: "Managed package code", text: `${plural(code.hidden, "class is", "classes are")} hidden by their package, so their code could not be read.`});
  if (subject?.flow?.packageName || subject?.flow?.installed) {
    spots.push({key: "package",
      state: "partial",
      title: "Inside its package",
      text: `It comes from ${subject.flow.packageName ? `the ${subject.flow.packageName} package` : "a package"}: what the package's own hidden components do with it may not be listed.`});
  }
  if ([IMPACT_TYPES.FIELD, IMPACT_TYPES.OBJECT].includes(subject?.type)) {
    spots.push({key: "reports", state: "missing", title: "Reports, list views and dashboards", text: "The dependency index does not list them reliably. Search them in Salesforce by hand."});
  }
  spots.push({key: "external",
    state: "missing",
    title: "Integrations and other systems",
    text: "Data loaders, middleware and other apps that use it through the API leave no trace in Salesforce's metadata."});
  if (parts.data?.state === "available" && parts.data.total != null) {
    spots.push({key: "sharing", state: "partial", title: "Records you can see", text: "The counts include only the records your sharing lets you see."});
  }
  if (parts.tests?.state === "available") {
    spots.push({key: "tests", state: "partial", title: "Test coverage", text: "Coverage comes from the last test run in this org. Run the tests again to refresh it."});
  }
  return spots;
}

/** The analysis as plain text, for a change ticket or a message. */
export function impactText(report) {
  const {subject, parts = {}} = report;
  const risk = report.risk || impactRisk(report);
  const lines = [`Impact of changing ${subject.apiName} (${impactTypeLabel(subject.type)}${subject.parentLabel ? ` on ${subject.parentLabel}` : ""})`,
    `Change risk: ${risk.level}${risk.incomplete ? " (not fully measured)" : ""}`,
    `Read from Salesforce: ${new Date(report.retrievedAt).toLocaleString()}`, ""];
  if (parts.usedBy?.state === "available") {
    const groups = reachGroups(parts.usedBy.items);
    lines.push(`What it affects (${parts.usedBy.total}): ${groups.length ? groups.map(group => `${group.label} ${group.count}`).join(" · ") : "nothing that Salesforce tracks"}`);
    for (const group of groups) lines.push(...group.items.slice(0, 10).map(item => `  - ${item.typeLabel}: ${item.name}`));
  }
  const extra = textOnlyMentions(parts);
  if (extra.length) lines.push(`Named only in code (${extra.length}): ${extra.map(item => item.name).join(", ")}`);
  if (parts.dependsOn?.state === "available") {
    const groups = reachGroups(parts.dependsOn.items);
    lines.push(`What it needs (${parts.dependsOn.total}): ${groups.length ? groups.map(group => `${group.label} ${group.count}`).join(" · ") : "nothing that Salesforce tracks"}`);
    for (const group of groups) lines.push(...group.items.slice(0, 10).map(item => `  - ${item.typeLabel}: ${item.name}`));
  }
  if (parts.access?.state === "available" && Number.isFinite(parts.access.users)) lines.push(`Access: ${plural(parts.access.users, "active user")} ${parts.access.verb || "can edit it"}`);
  if (parts.data?.state === "available" && parts.data.percent != null) {
    lines.push(`Data: ${parts.data.percent}% of ${plural(parts.data.total, "record")} hold a value`);
  } else if (parts.data?.state === "available" && Number.isFinite(parts.data.records)) {
    lines.push(`Data: ${plural(parts.data.records, "record")}`);
  }
  if (parts.tests?.state === "available" && parts.tests.percent != null) lines.push(`Test coverage: ${parts.tests.percent}% (${plural(parts.tests.tests.length, "test class", "test classes")})`);
  if (risk.reasons.length) lines.push("", "Why:", ...risk.reasons.map(item => `  - ${item.text}`));
  if (risk.unknown.length) lines.push(`Not measured: ${risk.unknown.join(", ")}`);
  lines.push("", "Before you change it:", ...impactChecklist(report).map((step, index) => `  ${index + 1}. ${step}`));
  const missing = blindSpots(report).filter(spot => spot.state !== "covered");
  if (missing.length) lines.push("", "Not covered by this analysis:", ...missing.map(spot => `  - ${spot.title}: ${spot.text}`));
  lines.push("", "From Salesforce metadata and data, read with your own access (Orglyst Impact Explorer).");
  return lines.join("\n");
}

/** Object & impact's analysis as Impact Explorer's parts: what references it, who can edit, how many records, what runs on save. */
export function objectParts(object, subject, host = null) {
  if (object?.state !== "available") {
    const error = object?.error || {message: "Salesforce did not answer."};
    return {usedBy: {state: "unavailable", error, unknown: "what uses it"},
      access: {state: "unavailable", error, unknown: "who can edit it"},
      data: {state: "unavailable", error}};
  }
  const references = object.references || {};
  const items = (references.value?.groups || []).flatMap(group => group.items.map(entry => ({key: `${group.type}:${String(entry.id).slice(0, 15)}`,
    id: entry.id,
    type: group.type,
    typeLabel: DEPENDENCY_TYPE_LABELS[group.type] || group.type,
    name: entry.name,
    via: entry.via || null,
    kind: reachKind(group.type),
    source: "index",
    ...componentLinks(group.type, entry.id, entry.name, host)})));
  const editors = object.access?.editors;
  return {usedBy: references.value ? {state: "available",
    items,
    total: references.value.total,
    truncated: false,
    note: references.note || (subject.custom ? null : `Salesforce does not track references to standard objects themselves: this lists what uses ${subject.label}'s custom fields.`),
    source: "MetadataComponentDependency (Tooling API)"}
    : {state: "unavailable", error: references.error || {message: "Salesforce did not answer."}, unknown: "what uses it"},
  access: Number.isFinite(editors?.value) ? {state: "available",
    kind: "object",
    users: editors.value,
    readers: object.access.readers?.value ?? null,
    grants: object.access.grants,
    verb: "can edit its records",
    verbShort: "edit its records",
    sources: [],
    note: object.access.note,
    source: "ObjectPermissions + PermissionSetAssignment (active users)"}
  : {state: "unavailable", error: editors?.error || object.access?.grantsError || {message: "Salesforce did not answer."}, unknown: "who can edit it"},
  data: Number.isFinite(object.records?.value) ? {state: "available", records: object.records.value, total: null, source: "Record count (Salesforce limits API)"}
  : {state: "unavailable", error: object.records?.error || {message: "Salesforce did not answer."}},
  automation: {state: "available", ...object.automation}};
}

/** How long recommendations are kept before the org is read again. */
const RECOMMEND_TTL_MS = 5 * 60_000;
/** Objects that are not changed by people: history, sharing, feeds, events, metadata types. */
const SYSTEM_OBJECTS = /(?:History|Share|Feed|ChangeEvent|__mdt|__e|__x|__b|__hd)$/;

/**
 * What to analyze, from the org itself: what changed most recently (people are about to change it
 * again), what runs on every save (a change there reaches every record saved), and the objects with
 * the most records (a change there reaches the most data). Pure: it shapes Salesforce's answers.
 */
export function recommendations({changes = null, automation = null, counts = null, sobjects = []} = {}) {
  const changed = [];
  const rows = kind => changes?.records?.[kind] || [];
  for (const record of rows("CustomField")) {
    const object = record.EntityDefinition?.QualifiedApiName;
    if (!object || !record.QualifiedApiName) continue;
    changed.push({type: IMPACT_TYPES.FIELD,
      q: `${object}.${record.QualifiedApiName}`,
      label: `${object}.${record.QualifiedApiName}`,
      kind: "Custom field",
      at: record.LastModifiedDate,
      by: text(record.LastModifiedBy?.Name)});
  }
  for (const flow of rows("Flow")) {
    changed.push({type: IMPACT_TYPES.FLOW,
      q: flow.DurableId,
      label: flow.Label || flow.ApiName,
      kind: flow.IsActive === false ? "Flow · inactive" : "Flow",
      at: flow.LastModifiedDate,
      by: text(typeof flow.LastModifiedBy === "string" ? flow.LastModifiedBy : flow.LastModifiedBy?.Name)});
  }
  for (const record of rows("ApexClass")) {
    changed.push({type: IMPACT_TYPES.APEX_CLASS, q: record.Id, label: record.Name, kind: "Apex class", at: record.LastModifiedDate, by: text(record.LastModifiedBy?.Name)});
  }
  for (const record of rows("ApexTrigger")) {
    changed.push({type: IMPACT_TYPES.APEX_TRIGGER,
      q: record.Id,
      label: record.Name,
      kind: `Apex trigger${record.TableEnumOrId ? ` on ${record.TableEnumOrId}` : ""}`,
      at: record.LastModifiedDate,
      by: text(record.LastModifiedBy?.Name)});
  }
  for (const record of rows("ValidationRule")) {
    const object = record.EntityDefinition?.QualifiedApiName;
    changed.push({type: IMPACT_TYPES.VALIDATION_RULE,
      q: record.Id,
      label: object ? `${object}.${record.ValidationName}` : record.ValidationName,
      kind: `Validation rule${record.Active === false ? " · inactive" : ""}`,
      at: record.LastModifiedDate,
      by: text(record.LastModifiedBy?.Name)});
  }
  changed.sort((left, right) => String(right.at || "").localeCompare(String(left.at || "")));
  const runs = [
    ...(automation?.records?.Flow || []).map(flow => ({type: IMPACT_TYPES.FLOW,
      q: flow.DurableId,
      label: flow.Label || flow.ApiName,
      kind: `Record-triggered flow${flow.TriggerObjectOrEventLabel ? ` on ${flow.TriggerObjectOrEventLabel}` : ""}`,
      at: flow.LastModifiedDate})),
    ...(automation?.records?.ApexTrigger || []).map(trigger => ({type: IMPACT_TYPES.APEX_TRIGGER,
      q: trigger.Id,
      label: trigger.Name,
      kind: `Apex trigger${trigger.TableEnumOrId ? ` on ${trigger.TableEnumOrId}` : ""}`,
      at: trigger.LastModifiedDate}))
  ].sort((left, right) => String(right.at || "").localeCompare(String(left.at || "")));
  const visible = new Map(sobjects.filter(item => item?.name && item.queryable !== false && item.layoutable !== false && !item.customSetting
    && !SYSTEM_OBJECTS.test(item.name)).map(item => [item.name, item]));
  const largest = (counts || []).filter(row => visible.has(row.name) && row.count > 0).sort((left, right) => right.count - left.count)
    .map(row => ({type: IMPACT_TYPES.OBJECT, q: row.name, label: visible.get(row.name).label || row.name, kind: `Object · ${row.name}`, count: row.count}));
  const unique = list => list.filter((item, index) => list.findIndex(other => `${other.type}:${other.q}` === `${item.type}:${item.q}`) === index);
  return [
    {key: "changed", title: "Changed in the last 30 days", items: unique(changed).slice(0, 5)},
    {key: "automation", title: "Runs on every save", items: unique(runs).slice(0, 3)},
    {key: "objects", title: "Objects with the most records", items: largest.slice(0, 3)}
  ].filter(group => group.items.length);
}

export class ImpactExplorerService {
  constructor({capabilities, objectAnalysis = null, userAccess = null, host = null, now = () => Date.now()} = {}) {
    if (!capabilities) throw new TypeError("ImpactExplorerService requires shared capabilities");
    this.capabilities = capabilities;
    this.objectAnalysis = objectAnalysis;
    this.userAccess = userAccess;
    this.host = host;
    this.now = now;
    // The org's recommendations, read once and kept a few minutes (see recommend()).
    this.recommended = null;
  }

  // --- choosing what to analyze --------------------------------------------------------------

  /**
   * Recommendations from the org (see recommendations()), read once and kept for five minutes.
   * Each source answers on its own; what Salesforce refused is listed in `failures`, never hidden.
   */
  async recommend({signal = null, forceRefresh = false} = {}) {
    if (!forceRefresh && this.recommended && this.now() - this.recommended.retrievedAt < RECOMMEND_TTL_MS) return this.recommended;
    const [changes, automation, counts, global] = await Promise.all([
      attempt(() => this.capabilities.recentComponentChanges({days: 30, limit: 4, signal}), signal),
      attempt(() => this.capabilities.activeSaveAutomation({limit: 3, signal}), signal),
      attempt(() => this.capabilities.getRecordCounts({signal}), signal),
      attempt(() => this.capabilities.describeGlobal({signal}), signal)
    ]);
    const failures = [...(changes.value?.failures || []), ...(automation.value?.failures || [])].map(item => item.message);
    for (const source of [changes, automation, counts]) {
      if (source.error) failures.push(source.error.message);
    }
    const result = {groups: recommendations({changes: changes.value, automation: automation.value, counts: counts.value, sobjects: global.value?.sobjects || []}),
      failures: [...new Set(failures)],
      retrievedAt: this.now()};
    this.recommended = result;
    return result;
  }

  /** Fields, objects, flows, Apex and validation rules whose name matches, for the picker. */
  async suggest(term, {signal = null} = {}) {
    const value = String(term || "").trim();
    if (value.length < 2) return [];
    const partial = value.match(PARTIAL_QUALIFIED);
    if (partial) return this._fieldSuggestions(partial[1], partial[2], signal);
    const byId = guessSubject(value);
    if (byId) return [{type: byId.type, q: byId.q, label: value, detail: `${impactTypeLabel(byId.type)}, by Id`}];
    const lower = value.toLowerCase();
    const found = await Promise.all([
      attempt(async () => ((await this.capabilities.describeGlobal({signal}))?.sobjects || [])
        .filter(item => item.queryable !== false && !item.customSetting && (item.name.toLowerCase().includes(lower) || String(item.label || "").toLowerCase().includes(lower)))
        .sort((left, right) => Number(!left.name.toLowerCase().startsWith(lower)) - Number(!right.name.toLowerCase().startsWith(lower))
          || String(left.label).localeCompare(String(right.label)))
        .slice(0, 3)
        .map(item => ({type: IMPACT_TYPES.OBJECT, q: item.name, label: item.label || item.name, detail: `Object · ${item.name}`})), signal),
      attempt(async () => ((await this.capabilities.searchCustomFields(value, {limit: 4, signal}))?.records || [])
        .filter(record => record.EntityDefinition?.QualifiedApiName && record.QualifiedApiName)
        .map(record => {
          const q = `${record.EntityDefinition.QualifiedApiName}.${record.QualifiedApiName}`;
          return {type: IMPACT_TYPES.FIELD, q, label: q, detail: "Custom field"};
        }), signal),
      attempt(async () => ((await this.capabilities.searchMetadataComponents("Flow", value, {limit: 3, signal}))?.records || [])
        .filter(flow => flow.DurableId)
        .map(flow => ({type: IMPACT_TYPES.FLOW,
          q: flow.DurableId,
          label: flow.Label || flowApiName(flow),
          detail: `${flowKind(flow)} · ${flowApiName(flow)}${flow.IsActive === false ? " · inactive" : ""}`})), signal),
      ...[["ApexClass", 3], ["ApexTrigger", 2], ["ValidationRule", 2]].map(([type, limit]) => attempt(async () => (
        (await this.capabilities.searchMetadataComponents(type, value, {limit, signal}))?.records || []).map(record => ({type,
        q: record.Id,
        label: record.ValidationName || (record.NamespacePrefix ? `${record.NamespacePrefix}__${record.Name}` : record.Name),
        detail: type === "ValidationRule" ? `Validation rule${record.EntityDefinition?.QualifiedApiName ? ` on ${record.EntityDefinition.QualifiedApiName}` : ""}`
        : (type === "ApexTrigger" ? `Apex trigger${record.TableEnumOrId ? ` on ${record.TableEnumOrId}` : ""}` : "Apex class")})), signal))
    ]);
    return found.flatMap(result => result.value || []);
  }

  async _fieldSuggestions(objectName, fieldTerm, signal) {
    const describe = await attempt(() => this.capabilities.describeObject(objectName, {signal}), signal);
    if (!describe.value) return [];
    const term = String(fieldTerm || "").toLowerCase();
    return (describe.value.fields || [])
      .filter(field => !term || field.name.toLowerCase().includes(term) || String(field.label || "").toLowerCase().includes(term))
      .sort((left, right) => Number(!left.name.toLowerCase().startsWith(term)) - Number(!right.name.toLowerCase().startsWith(term))
        || String(left.label).localeCompare(String(right.label)))
      .slice(0, 8)
      .map(field => ({type: IMPACT_TYPES.FIELD,
        q: `${describe.value.name}.${field.name}`,
        label: `${describe.value.name}.${field.name}`,
        detail: `${field.label} · ${field.type}${field.custom ? " · custom" : ""}`}));
  }

  /** The component a type and a name or Id mean, with its facts; a clear error when there is none you can see. */
  async resolve({type, q}, {signal = null} = {}) {
    const value = String(q || "").trim();
    if (!value) throw new TypeError("Choose a field, object, flow or Apex class.");
    switch (type) {
      case IMPACT_TYPES.FIELD: return this._resolveField(value, signal);
      case IMPACT_TYPES.OBJECT: return this._resolveObject(value, signal);
      case IMPACT_TYPES.FLOW: return this._resolveFlow(value, signal);
      case IMPACT_TYPES.APEX_CLASS:
      case IMPACT_TYPES.APEX_TRIGGER:
      case IMPACT_TYPES.VALIDATION_RULE: return this._resolveComponent(type, value, signal);
      default: throw new TypeError(`Impact Explorer does not analyze ${String(type)}.`);
    }
  }

  _notFound(message) {
    return new SalesforceError(ERROR_CATEGORIES.NOT_FOUND, message);
  }

  async _resolveField(value, signal) {
    let objectName = null;
    let fieldName = null;
    if (/^00N/.test(value) && SALESFORCE_ID.test(value)) {
      const record = (await this.capabilities.searchCustomFields(value, {limit: 1, signal}))?.records?.[0];
      if (!record?.EntityDefinition?.QualifiedApiName) throw this._notFound("No custom field with this Id that you can see.");
      objectName = record.EntityDefinition.QualifiedApiName;
      fieldName = record.QualifiedApiName;
    } else {
      const match = value.match(QUALIFIED);
      if (!match) throw new TypeError("Write a field as Object.Field, for example Account.Industry.");
      [, objectName, fieldName] = match;
    }
    const describe = await this.capabilities.describeObject(objectName, {signal});
    const field = (describe?.fields || []).find(entry => entry.name.toLowerCase() === fieldName.toLowerCase());
    if (!field) {
      throw this._notFound(`${describe?.name || objectName}.${fieldName} is not a field you can see: it may not exist, or field-level security hides it from you.`);
    }
    const object = describe.name || objectName;
    const definition = field.custom ? await attempt(() => this.capabilities.getFieldDefinition(object, field.name, {signal}), signal) : {value: null};
    const durable = text(definition.value?.records?.[0]?.DurableId);
    const ownId = durable?.split(".").pop();
    const picklist = (field.picklistValues || []).filter(entry => entry.active !== false).map(entry => entry.value);
    const required = field.nillable === false && field.createable === true && field.defaultedOnCreate !== true;
    const facts = [{label: "Type", value: `${field.type}${field.length ? ` (${field.length})` : ""}`},
      {label: "Object", value: describe.label && describe.label !== object ? `${describe.label} (${object})` : object},
      {label: "Custom", value: field.custom ? "Yes" : "No, standard"},
      {label: "Required", value: required ? "Yes" : "No"},
      field.unique ? {label: "Unique", value: "Yes"} : null,
      field.externalId ? {label: "External Id", value: "Yes"} : null,
      field.calculated ? {label: "Formula", value: "Yes, calculated"} : null,
      picklist.length ? {label: "Picklist values", value: `${picklist.length} active`} : null,
      field.dependentPicklist && field.controllerName ? {label: "Controlled by", value: field.controllerName} : null,
      field.type === "reference" ? {label: "Looks up", value: (field.referenceTo || []).join(", ") || "Unknown"} : null].filter(Boolean);
    return {type: IMPACT_TYPES.FIELD,
      key: `${IMPACT_TYPES.FIELD}:${object}.${field.name}`.toLowerCase(),
      q: `${object}.${field.name}`,
      id: ownId && /^00N/.test(ownId) && SALESFORCE_ID.test(ownId) ? ownId : null,
      apiName: `${object}.${field.name}`,
      name: field.name,
      label: field.label || field.name,
      parent: object,
      parentLabel: describe.label || object,
      custom: field.custom === true,
      field: {name: field.name,
        type: field.type,
        required,
        calculated: field.calculated === true,
        aggregatable: field.aggregatable === true,
        groupable: field.groupable === true,
        permissionable: field.permissionable !== false,
        picklist,
        referenceTo: field.referenceTo || []},
      facts};
  }

  async _resolveObject(value, signal) {
    let objectName = value;
    if (/^01I/.test(value) && SALESFORCE_ID.test(value)) {
      objectName = await this.capabilities.customObjectById(value, {signal});
      if (!objectName) throw this._notFound("No custom object with this Id that you can see.");
    }
    if (!API_NAME.test(objectName)) throw new TypeError("Choose an object by its API name, for example Account.");
    const describe = await this.capabilities.describeObject(objectName, {signal});
    const object = describe?.name || objectName;
    // Every field the describe returns says whether it is custom; the rest (Id, Name, Owner, audit fields...) are standard.
    const fields = describe?.fields || [];
    const customFields = fields.filter(field => field?.custom === true).length;
    return {type: IMPACT_TYPES.OBJECT,
      key: `${IMPACT_TYPES.OBJECT}:${object}`.toLowerCase(),
      q: object,
      id: null,
      apiName: object,
      name: object,
      label: describe?.label || object,
      parent: null,
      custom: describe?.custom === true,
      facts: [{label: "Kind", value: describe?.custom ? "Custom object" : "Standard object"},
        {label: "Custom fields", value: customFields.toLocaleString()},
        {label: "Standard fields", value: (fields.length - customFields).toLocaleString()},
        describe?.keyPrefix ? {label: "Id prefix", value: describe.keyPrefix} : null].filter(Boolean)};
  }

  /**
   * A flow by its DurableId (what suggestions pass), its API name with or without the namespace, or
   * its label: the exact one first, then a name search. Some flows Salesforce provides have a name,
   * not an Id, as their DurableId (standard_approvals__EvaluateApproval): they resolve all the same,
   * and what needs an Id says plainly that it has none.
   */
  async _resolveFlow(value, signal) {
    const exact = await attempt(() => this.capabilities.findFlowDefinition(value, {signal}), signal);
    let records = exact.value?.records || [];
    if (!records.length) records = (await this.capabilities.searchMetadataComponents("Flow", value, {limit: 5, signal}))?.records || [];
    const lower = value.toLowerCase();
    const flow = records.find(record => sameDurableId(record.DurableId, value))
      || records.find(record => [record.ApiName, flowApiName(record)].some(name => String(name || "").toLowerCase() === lower))
      || records.find(record => String(record.Label || "").toLowerCase() === lower) || (records.length === 1 ? records[0] : null);
    if (!flow) throw this._notFound(`No flow named “${value}” that you can see.`);
    const durableId = text(flow.DurableId);
    const id = SALESFORCE_ID.test(durableId || "") ? durableId : null;
    const apiName = flowApiName(flow) || durableId;
    const namespace = text(flow.NamespacePrefix);
    const trigger = text(flow.TriggerType);
    const installed = /^installed/i.test(String(flow.ManageableState || ""));
    const packageName = text(flow.InstalledPackageName) || namespace;
    const changedBy = text(typeof flow.LastModifiedBy === "string" ? flow.LastModifiedBy : flow.LastModifiedBy?.Name);
    const start = flowStart(flow);
    return {type: IMPACT_TYPES.FLOW,
      key: `${IMPACT_TYPES.FLOW}:${id ? id.slice(0, 15) : (durableId || apiName)}`.toLowerCase(),
      q: durableId || apiName,
      id,
      durableId,
      ids: [...new Set([id, flow.ActiveVersionId, flow.LatestVersionId].filter(entry => SALESFORCE_ID.test(String(entry || ""))))],
      apiName,
      // The name code uses: Apex writes the namespace apart (Flow.Interview.createInterview(ns, name, ...)).
      name: apiName.replace(NAMESPACE_PREFIX, ""),
      label: text(flow.Label) || apiName,
      kindLabel: flowKind(flow),
      description: text(flow.Description),
      parent: null,
      namespace,
      flow: {active: flow.IsActive === true,
        automatic: AUTOMATIC_FLOWS.test(trigger || ""),
        object: text(flow.TriggerObjectOrEventLabel),
        processType: text(flow.ProcessType),
        triggerType: trigger,
        start,
        installed,
        template: flow.IsTemplate === true,
        packageName,
        versionId: [flow.ActiveVersionId, flow.LatestVersionId].find(entry => SALESFORCE_ID.test(String(entry || ""))) || null},
      facts: [start ? {label: "Starts", value: start, wide: true} : null,
        flow.TriggerObjectOrEventLabel ? {label: trigger === "PlatformEvent" ? "Event" : "Object", value: flow.TriggerObjectOrEventLabel} : null,
        {label: "Status", value: flow.IsActive ? "Active" : "Inactive"},
        flow.VersionNumber ? {label: "Version", value: String(flow.VersionNumber)} : null,
        packageName || installed ? {label: installed ? "Managed package" : "Package", value: packageName || "Installed"} : null,
        flow.IsTemplate === true ? {label: "Template", value: "Yes"} : null,
        flow.LastModifiedDate ? {label: "Last changed", value: `${new Date(flow.LastModifiedDate).toLocaleDateString()}${changedBy ? ` by ${changedBy}` : ""}`} : null]
        .filter(Boolean)};
  }

  async _resolveComponent(type, value, signal) {
    const records = (await this.capabilities.searchMetadataComponents(type, value, {limit: 5, signal}))?.records || [];
    const lower = value.toLowerCase();
    const nameOf = record => record.ValidationName || record.Name;
    const record = records.find(entry => same(entry.Id, value)) || records.find(entry => String(nameOf(entry) || "").toLowerCase() === lower)
      || (records.length === 1 ? records[0] : null);
    if (!record) throw this._notFound(`No ${impactTypeLabel(type).toLowerCase()} named “${value}” that you can see.`);
    const name = record.NamespacePrefix ? `${record.NamespacePrefix}__${nameOf(record)}` : nameOf(record);
    const parent = text(record.EntityDefinition?.QualifiedApiName) || text(record.TableEnumOrId);
    const subject = {type,
      key: `${type}:${String(record.Id).slice(0, 15)}`.toLowerCase(),
      q: record.Id,
      id: record.Id,
      apiName: type === IMPACT_TYPES.VALIDATION_RULE && parent ? `${parent}.${name}` : name,
      name,
      label: name,
      parent,
      namespace: record.NamespacePrefix || null,
      facts: [parent ? {label: "Object", value: parent} : null,
        record.Status ? {label: "Status", value: record.Status} : null,
        typeof record.Active === "boolean" ? {label: "Status", value: record.Active ? "Active" : "Inactive"} : null,
        record.NamespacePrefix ? {label: "Package", value: record.NamespacePrefix} : null,
        record.LastModifiedDate ? {label: "Last modified", value: new Date(record.LastModifiedDate).toLocaleDateString()} : null].filter(Boolean)};
    if (type === IMPACT_TYPES.APEX_TRIGGER) {
      const detail = await attempt(async () => (await this.capabilities.getApexTriggerDetail(record.Id, {signal}))?.records?.[0], signal);
      const events = detail.value ? TRIGGER_EVENTS.filter(([field]) => detail.value[field] === true).map(([, label]) => label) : [];
      subject.trigger = {active: (detail.value?.Status || record.Status) === "Active", object: parent, events};
      if (events.length) subject.facts.push({label: "Runs", value: events.join(", ")});
    }
    if (type === IMPACT_TYPES.VALIDATION_RULE) {
      const detail = await attempt(async () => (await this.capabilities.getValidationRuleDetail(record.Id, {signal}))?.records?.[0], signal);
      subject.rule = {active: (detail.value?.Active ?? record.Active) === true,
        message: text(detail.value?.ErrorMessage),
        formula: text(detail.value?.Metadata?.errorConditionFormula),
        displayField: text(detail.value?.ErrorDisplayField)};
      if (subject.rule.message) subject.facts.push({label: "Error message", value: subject.rule.message});
    }
    return subject;
  }

  // --- the analysis ------------------------------------------------------------------------------

  /**
   * Everything a change to the subject would reach. onPart(name, part) reports each part as it
   * arrives; the promise resolves with the whole report, its risk, checklist and blind spots.
   */
  async analyze(subject, {signal = null, onPart = null} = {}) {
    if (!subject?.type) throw new TypeError("Resolve the component first.");
    const parts = {};
    const run = (name, work) => (async () => {
      let part;
      try {
        part = await work();
      } catch (error) {
        if (cancelled(error, signal)) throw error;
        part = {state: "unavailable", error: failure(error)};
      }
      if (signal?.aborted) return;
      parts[name] = part;
      onPart?.(name, part);
    })();
    await Promise.all(this._plan(subject, signal).map(([name, work]) => run(name, work)));
    if (signal?.aborted) throw new SalesforceError(ERROR_CATEGORIES.CANCELLED, "Cancelled");
    if (subject.type === IMPACT_TYPES.OBJECT) {
      for (const [name, part] of Object.entries(objectParts(parts.object, subject, this.host))) {
        parts[name] = part;
        onPart?.(name, part);
      }
    }
    const report = {subject, parts, retrievedAt: this.now()};
    report.risk = impactRisk(report);
    report.summary = impactSummary(report);
    report.checklist = impactChecklist(report);
    report.blindSpots = blindSpots(report);
    return report;
  }

  /** The parts of the analysis for the subject's type: [name, work]. */
  _plan(subject, signal) {
    const plan = [];
    const add = (name, work) => plan.push([name, work]);
    switch (subject.type) {
      case IMPACT_TYPES.FIELD:
        add("usedBy", () => (subject.id ? this._dependencies([subject.id], "usedBy", signal)
          : {state: "unsupported",
            unknown: "what uses it (Salesforce does not track references to standard fields)",
            reason: "Salesforce does not track references to standard fields."}));
        // A formula, lookup filter or default value refers to other fields; Salesforce tracks that for custom fields.
        if (subject.id) add("dependsOn", () => this._dependencies([subject.id], "dependsOn", signal));
        add("code", () => (COMMON_FIELDS.has(subject.name.toLowerCase())
          ? {state: "unsupported", reason: `“${subject.name}” is on every object, so a text search of code would match almost everything.`}
          : this._codeMentions(subject.name, {exclude: [], signal, sameName: !subject.custom})));
        add("access", () => this._fieldAccess(subject, signal));
        add("data", () => this._fieldData(subject, signal));
        break;
      case IMPACT_TYPES.OBJECT:
        add("object", () => this._object(subject, signal));
        // A standard object's name (Account) is in nearly every class: only a custom object's is worth a text search.
        if (subject.custom) add("code", () => this._codeMentions(subject.name, {exclude: [], signal}));
        break;
      case IMPACT_TYPES.FLOW:
        add("usedBy", () => this._dependencies(subject.ids, "usedBy", signal));
        add("dependsOn", () => this._dependencies(subject.ids, "dependsOn", signal));
        add("code", () => this._codeMentions(subject.name, {exclude: [], signal}));
        add("access", () => this._flowAccess(subject, signal));
        break;
      case IMPACT_TYPES.APEX_CLASS:
        add("usedBy", () => this._dependencies([subject.id], "usedBy", signal));
        add("dependsOn", () => this._dependencies([subject.id], "dependsOn", signal));
        add("code", () => this._codeMentions(subject.name.replace(/^\w+__/, ""), {exclude: [subject.id], signal}));
        add("tests", () => this._tests(subject, signal));
        break;
      case IMPACT_TYPES.APEX_TRIGGER:
        add("usedBy", () => ({state: "notApplicable", reason: `Nothing calls a trigger: it runs when ${subject.parent || "its object's"} records are saved.`}));
        add("dependsOn", () => this._dependencies([subject.id], "dependsOn", signal));
        add("tests", () => this._tests(subject, signal));
        break;
      case IMPACT_TYPES.VALIDATION_RULE:
        add("usedBy", () => ({state: "notApplicable", reason: `Nothing references a validation rule: it runs when ${subject.parent || "its object's"} records are saved.`}));
        add("dependsOn", () => this._dependencies([subject.id], "dependsOn", signal));
        if (subject.parent && this.objectAnalysis) add("access", () => this._ruleAccess(subject, signal));
        break;
      default:
        break;
    }
    return plan;
  }

  async _dependencies(ids, direction, signal) {
    const list = (ids || []).filter(id => SALESFORCE_ID.test(String(id || "")));
    if (!list.length) {
      return {state: "unsupported",
        unknown: direction === "usedBy" ? "what uses it" : "what it needs",
        reason: "Salesforce gives it no record Id, so its references cannot be looked up."};
    }
    const response = await this.capabilities.getDependenciesFor(list, {direction, signal});
    const rows = response?.records || [];
    const own = new Set(list.map(id => id.slice(0, 15)));
    const seen = new Set();
    const items = [];
    for (const row of rows) {
      const item = dependencyItem(row, direction, this.host);
      // A flow's own versions reference each other; that is not something else using it.
      if (!item.id || own.has(String(item.id).slice(0, 15)) || seen.has(item.key)) continue;
      seen.add(item.key);
      items.push(item);
    }
    await this._nameFields(items, signal);
    items.sort((left, right) => REACH_KINDS.findIndex(kind => kind.key === left.kind) - REACH_KINDS.findIndex(kind => kind.key === right.kind)
      || String(left.name).localeCompare(String(right.name)));
    return {state: "available",
      items,
      total: items.length,
      truncated: response?.done === false || rows.length >= DEPENDENCY_ROW_LIMIT,
      source: "MetadataComponentDependency (Tooling API)"};
  }

  /** The dependency index names a custom field bare ("Region"): each gets its object (Account.Region__c) when Salesforce says. */
  async _nameFields(items, signal) {
    const fields = items.filter(item => item.type === "CustomField" && SALESFORCE_ID.test(String(item.id || "")));
    if (!fields.length) return;
    const named = await attempt(() => this.capabilities.getCustomFieldNames(fields.slice(0, 200).map(item => item.id), {signal}), signal);
    const names = new Map((named.value?.records || []).filter(record => record.EntityDefinition?.QualifiedApiName && record.QualifiedApiName)
      .map(record => [String(record.Id).slice(0, 15), `${record.EntityDefinition.QualifiedApiName}.${record.QualifiedApiName}`]));
    for (const item of fields) {
      const name = names.get(String(item.id).slice(0, 15));
      if (name) item.name = name;
    }
  }

  /**
   * Apex that mentions the name in its code: Salesforce's search index finds candidates, then each
   * one's code is read and only those with the name as a whole word are kept, with the lines.
   */
  async _codeMentions(name, {exclude = [], signal = null, sameName = false} = {}) {
    if (!name || name.length < 3) return {state: "unsupported", reason: "The name is too short to search for."};
    const found = await this.capabilities.searchCode(name, {limit: 25, kinds: ["apex"], signal});
    const candidates = (found?.records || []).filter(record => ["ApexClass", "ApexTrigger"].includes(record.attributes?.type) && record.Id
      && !exclude.some(id => same(id, record.Id)));
    if (!candidates.length && found?.failures?.length) {
      return {state: "unavailable", error: {message: found.failures[0].message}, reason: `Salesforce could not search code: ${found.failures[0].message}`};
    }
    const byType = {ApexClass: [], ApexTrigger: []};
    for (const record of candidates.slice(0, CODE_CANDIDATES)) byType[record.attributes.type].push(record.Id);
    const sources = [];
    for (const [type, ids] of Object.entries(byType)) {
      if (ids.length) sources.push(...((await this.capabilities.getApexSources(type, ids, {signal}))?.records || []).map(record => ({...record, type})));
    }
    let hidden = 0;
    const items = [];
    for (const source of sources) {
      if (!source.Body || /^\(hidden\)$/i.test(String(source.Body).trim())) {
        hidden += 1;
        continue;
      }
      const lines = findMentions(source.Body, name);
      if (!lines.length) continue;
      const fullName = source.NamespacePrefix ? `${source.NamespacePrefix}__${source.Name}` : source.Name;
      items.push({key: `${source.type}:${String(source.Id).slice(0, 15)}`,
        id: source.Id,
        type: source.type,
        typeLabel: DEPENDENCY_TYPE_LABELS[source.type],
        name: fullName,
        kind: "code",
        source: "text",
        lines,
        ...componentLinks(source.type, source.Id, fullName, this.host)});
    }
    return {state: "available",
      items,
      searched: sources.length,
      hidden,
      truncated: candidates.length > CODE_CANDIDATES,
      note: sameName ? `A standard field's name can also be a field of another object: “${name}” in code may mean another object's field.` : null,
      source: "Tooling search, then each class's code read for the name"};
  }

  async _fieldAccess(subject, signal) {
    const {parent: object, field} = subject;
    if (!field.permissionable) {
      const objectAccess = this.objectAnalysis ? await this.objectAnalysis.access(object, {signal}) : null;
      const users = objectAccess?.editors?.value;
      return {state: Number.isFinite(users) ? "available" : "unavailable",
        kind: "object",
        users: Number.isFinite(users) ? users : null,
        verb: "can edit it",
        verbShort: "edit it",
        sources: [],
        note: `Salesforce does not control this field's access separately: everyone who can edit ${subject.parentLabel} records can edit it.`,
        unknown: "who can edit it",
        error: objectAccess?.editors?.error || null};
    }
    const [grants, editors] = await Promise.all([
      attempt(() => this.capabilities.getFieldGrants(object, field.name, {signal}), signal),
      attempt(() => this.capabilities.countFieldEditors(object, field.name, {signal}), signal)
    ]);
    if (grants.error && editors.error) return {state: "unavailable", error: grants.error, unknown: "who can edit it"};
    const sources = (grants.value?.records || []).map(row => ({id: row.ParentId,
      label: row.Parent?.IsOwnedByProfile ? (row.Parent?.Profile?.Name || row.Parent?.Label || row.ParentId) : (row.Parent?.Label || row.Parent?.Name || row.ParentId),
      kind: row.Parent?.IsOwnedByProfile ? "Profile" : "Permission set",
      read: row.PermissionsRead === true,
      edit: row.PermissionsEdit === true}))
      .sort((left, right) => Number(right.edit) - Number(left.edit) || left.kind.localeCompare(right.kind) || left.label.localeCompare(right.label));
    const editing = sources.filter(source => source.edit);
    return {state: "available",
      kind: "field",
      users: Number.isFinite(editors.value) ? editors.value : null,
      usersError: editors.error || null,
      verb: "can edit it",
      verbShort: "edit it",
      sources,
      grantsError: grants.error || null,
      profiles: editing.filter(source => source.kind === "Profile").length,
      permissionSets: editing.filter(source => source.kind !== "Profile").length,
      readers: sources.filter(source => source.read).length,
      note: `Edit on the field also needs Edit on ${subject.parentLabel}. Users with Modify All Data can edit it too; sharing still decides which records.`,
      source: "FieldPermissions + PermissionSetAssignment (active users)"};
  }

  async _fieldData(subject, signal) {
    const {parent: object, field} = subject;
    if (!field.aggregatable) {
      return {state: "unsupported", reason: `Salesforce cannot count ${field.type} fields, so how many records hold a value is not known.`};
    }
    const listed = ["picklist", "boolean"].includes(field.type) && field.groupable;
    const [counts, values] = await Promise.all([
      attempt(() => this.capabilities.countFieldValues(object, field.name, {signal}), signal),
      listed ? attempt(() => this.capabilities.topFieldValues(object, field.name, {limit: 25, signal}), signal) : Promise.resolve({value: null})
    ]);
    if (counts.error) return {state: "unavailable", error: counts.error};
    const {total, filled} = counts.value;
    const active = new Set(field.picklist.map(value => String(value)));
    const rows = (values.value || []).map(row => ({value: String(row.value),
      count: row.count,
      inactive: field.type === "picklist" && active.size > 0 && !active.has(String(row.value))}));
    return {state: "available",
      total,
      filled,
      percent: total && Number.isFinite(filled) ? Math.round((filled / total) * 1000) / 10 : (total === 0 ? 0 : null),
      values: rows,
      valuesError: values.error || null,
      inactive: rows.filter(row => row.inactive).map(row => row.value),
      source: "COUNT() and GROUP BY over the records you can see"};
  }

  async _object(subject, signal) {
    if (!this.objectAnalysis) return {state: "unavailable", error: {message: "Object analysis is not available here."}};
    const analysis = await this.objectAnalysis.analyze(subject.apiName, {signal});
    return {state: "available", ...analysis};
  }

  async _flowAccess(subject, signal) {
    if (subject.flow.automatic) {
      return {state: "available",
        kind: "automatic",
        users: null,
        verb: "runs it",
        automatic: true,
        note: /^Record/.test(subject.flow.triggerType || "")
          ? `It starts by itself${subject.flow.object ? ` on ${subject.flow.object}` : ""}${subject.flow.start ? `: ${subject.flow.start.toLowerCase()}` : ""}. `
            + "It runs for whoever changes the record, whatever their access."
          : `It starts by itself${subject.flow.start ? ` (${subject.flow.start.toLowerCase()})` : ""}: no one starts it by hand, so who can run it does not apply.`};
    }
    if (!subject.id) {
      return {state: "unsupported",
        unknown: "who can run it",
        reason: "Salesforce gives this flow no record Id, so which profiles and permission sets can run it cannot be read."};
    }
    if (!this.userAccess) return {state: "unavailable", error: {message: "Access lookup is not available here."}};
    const result = await this.userAccess.findUsersWithFlowAccess(subject.id, {signal});
    return {state: "available",
      kind: "flow",
      users: result.grantingSources ? result.users.length : null,
      verb: "can run it",
      verbShort: "run it",
      sources: [],
      grantingSources: result.grantingSources,
      note: result.grantingSources ? result.note : "It is not restricted to chosen profiles or permission sets: every user with Run Flows can run it.",
      source: "SetupEntityAccess + assignments"};
  }

  async _ruleAccess(subject, signal) {
    const access = await this.objectAnalysis.access(subject.parent, {signal});
    const users = access?.editors?.value;
    return {state: Number.isFinite(users) ? "available" : "unavailable",
      kind: "object",
      users: Number.isFinite(users) ? users : null,
      verb: `can save ${subject.parent} records it checks`,
      verbShort: `save ${subject.parent} records`,
      sources: [],
      note: `Everyone who can edit ${subject.parent} records is checked by it on save.`,
      unknown: "who it can block",
      error: access?.editors?.error || null};
  }

  async _tests(subject, signal) {
    const coverage = await this.capabilities.getApexTestCoverage(subject.id, {signal});
    const lines = Number.isFinite(coverage.covered) && Number.isFinite(coverage.uncovered) ? coverage.covered + coverage.uncovered : null;
    return {state: "available",
      covered: coverage.covered,
      uncovered: coverage.uncovered,
      percent: lines ? Math.round((coverage.covered / lines) * 1000) / 10 : null,
      tests: coverage.tests,
      source: "ApexCodeCoverageAggregate + ApexCodeCoverage (last test run)"};
  }
}
