/**
 * Investigation Center: a Salesforce question, answered from evidence, and kept.
 *
 * Question → Evidence → Analysis → Result → Related components. Each kind of
 * question runs on the feature that already answers it: User Access 360 for
 * "why can't" and "who can", Metadata 360's dependency profile for "where is
 * it used" and "what depends on", Likely Unused for "is it unused", Flow
 * Intelligence for a failing flow. A question none of them answers goes to
 * the Agent: nothing is guessed here. Import-pure.
 */
import {explainAccess} from "./user-access-service.js";
import {componentRef, referenceGroups, explorerTypeLabel} from "./org-explorer-service.js";
import {contextSubjects} from "./command-catalog.js";
import {PAGE_KINDS} from "./page-context.js";
import {AGENT_ENABLED} from "./features.js";

export const INVESTIGATION_KINDS = Object.freeze({
  ACCESS_WHY: "access-why",
  ACCESS_WHO: "access-who",
  USED_BY: "used-by",
  DEPENDS_ON: "depends-on",
  UNUSED: "unused",
  FLOW_FAILING: "flow-failing",
  AGENT: "agent"
});

export const INVESTIGATION_LIMITS = Object.freeze({recent: 10, saved: 30, summary: 600, evidence: 8});

export const INVESTIGATION_EXAMPLES = Object.freeze([
  "Why can't John edit Account?",
  "Where is AnnualRevenue used?",
  "What depends on Account?",
  "Is Account.Region__c potentially unused?",
  "Why is My_Flow failing?"
]);

const PERMISSION_WORDS = Object.freeze({read: "read",
  see: "read",
  view: "read",
  access: "read",
  open: "read",
  edit: "edit",
  update: "edit",
  modify: "edit",
  change: "edit",
  create: "create",
  delete: "delete"});
const VERBS = Object.keys(PERMISSION_WORDS).join("|");
const SELF = /^(?:i|me|my|myself)$/i;

function clean(value) {
  return String(value || "").trim().replace(/^["'`]+|["'`]+$/g, "").replace(/^(?:the|a|an)\s+/i, "").trim();
}

/** "this field" / "this object" / "this flow" / "this user" from the page that is open, else the words as written. */
function subject(raw, context) {
  const value = clean(raw).replace(/\s+(?:object|field|flow|records?|user|component|class|trigger)$/i, "").trim();
  const words = clean(raw).toLowerCase();
  const {objectApiName, qualifiedField} = contextSubjects(context);
  if (/^this\b|^current\b/.test(words)) {
    if (/field/.test(words) && qualifiedField) return {type: "CustomField", q: qualifiedField, fromPage: true};
    if (/flow/.test(words) && context?.flowDefinitionId) return {type: "Flow", q: context.flowDefinitionId, fromPage: true};
    if (/user/.test(words) && context?.userId) return {type: "User", q: context.userId, fromPage: true};
    if (qualifiedField && context?.kind === PAGE_KINDS.FIELD) return {type: "CustomField", q: qualifiedField, fromPage: true};
    if (objectApiName) return {type: "CustomObject", q: objectApiName, fromPage: true};
    return {type: null, q: null, fromPage: true};
  }
  return {type: /^[A-Za-z][A-Za-z0-9_]*\.[A-Za-z][A-Za-z0-9_]*$/.test(value) ? "CustomField" : null, q: value || null, fromPage: false};
}

/**
 * What a question asks, and about what: pure, so the Center can show its
 * understanding before any request is made.
 */
export function classifyInvestigation(question, context = null) {
  const text = String(question || "").trim().replace(/\s+/g, " ").replace(/[?.!]+$/, "");
  const base = {question: String(question || "").trim()};
  let match = text.match(new RegExp(`^why\\s+(?:can(?:'|no)?t|cannot|can|does(?:n't| not)?|is(?:n't| not)?)\\s+(.+?)\\s+(?:able\\s+to\\s+)?(${VERBS})\\s+(.+)$`, "i"));
  if (match) {
    const who = clean(match[1]);
    return {...base,
      kind: INVESTIGATION_KINDS.ACCESS_WHY,
      user: SELF.test(who) ? {self: true} : (/^this user$/i.test(who) && context?.userId ? {id: context.userId} : {name: who}),
      permission: PERMISSION_WORDS[match[2].toLowerCase()],
      verb: match[2].toLowerCase(),
      target: subject(match[3], context)};
  }
  match = text.match(new RegExp(`^who\\s+(?:can|is able to|has (?:permission|access) to)\\s+(${VERBS})\\s+(.+)$`, "i"))
    || text.match(/^who\s+has\s+access\s+to\s+()(.+)$/i);
  if (match) {
    return {...base,
      kind: INVESTIGATION_KINDS.ACCESS_WHO,
      permission: PERMISSION_WORDS[(match[1] || "read").toLowerCase()],
      verb: (match[1] || "access").toLowerCase(),
      target: subject(match[2], context)};
  }
  match = text.match(/^what\s+does\s+(.+?)\s+(?:depend\s+on|reference|use|call)$/i);
  if (match) return {...base, kind: INVESTIGATION_KINDS.DEPENDS_ON, target: subject(match[1], context)};
  match = text.match(/^(?:where\s+is\s+(.+?)\s+(?:used|referenced)(?:\s+in)?|what\s+(?:uses|references|depends\s+on|calls)\s+(.+)|(?:who|what)\s+is\s+using\s+(.+))$/i);
  if (match) return {...base, kind: INVESTIGATION_KINDS.USED_BY, target: subject(match[1] || match[2] || match[3], context)};
  match = text.match(/^is\s+(.+?)\s+(?:potentially\s+|likely\s+|still\s+|really\s+)?(?:unused|used|in\s+use|needed)(?:\s+anymore)?$/i);
  if (match) return {...base, kind: INVESTIGATION_KINDS.UNUSED, target: subject(match[1], context)};
  match = text.match(/^why\s+(?:is|does|did)\s+(.+?)\s+(?:failing|fail|failed|erroring|error|broken|not\s+working|break)$/i);
  if (match) {
    const target = subject(match[1], context);
    return {...base, kind: INVESTIGATION_KINDS.FLOW_FAILING, target: {...target, type: target.type || "Flow"}};
  }
  return {...base, kind: INVESTIGATION_KINDS.AGENT};
}

/** A short title for a list. */
export function investigationTitle(question) {
  const text = String(question || "").trim().replace(/\s+/g, " ");
  return text.length > 80 ? `${text.slice(0, 77)}…` : text;
}

function truncate(value, limit) {
  const text = String(value || "");
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

/**
 * What is kept in this browser: the question, the component's identity, the
 * result and the names of the evidence sources. No record data, no user lists.
 */
export function storableInvestigation(investigation, {saved = false} = {}) {
  return {id: investigation.id,
    title: investigation.title || investigationTitle(investigation.question),
    question: truncate(investigation.question, 500),
    kind: investigation.kind,
    at: investigation.finishedAt || investigation.startedAt,
    status: investigation.status,
    saved,
    component: investigation.component ? {type: investigation.component.type,
      id: investigation.component.id,
      apiName: investigation.component.apiName,
      label: investigation.component.label} : null,
    result: {headline: truncate(investigation.result?.headline, 200), summary: truncate(investigation.result?.summary, INVESTIGATION_LIMITS.summary)},
    evidence: (investigation.evidence || []).slice(0, INVESTIGATION_LIMITS.evidence)
      .map(item => ({source: truncate(item.source, 120), detail: truncate(item.detail, 160)})),
    related: (investigation.related || []).filter(item => item.component)
      .map(item => ({label: truncate(item.label, 120), component: item.component})).slice(0, 6)};
}

/** Newest first, one entry per investigation, bounded. */
export function rememberInvestigation(list, investigation, limit) {
  return [investigation, ...(list || []).filter(item => item.id !== investigation.id)].slice(0, limit);
}

function newId(now) {
  return `inv-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

const TYPE_ORDER = ["CustomObject", "CustomField", "Flow", "ApexClass", "ApexTrigger", "ValidationRule", "PermissionSet", "Profile", "User"];

export class InvestigationService {
  constructor({explorer, userAccess, capabilities, now = () => Date.now(), agent = AGENT_ENABLED} = {}) {
    if (!explorer || !userAccess || !capabilities) throw new TypeError("InvestigationService needs the explorer, User Access and capabilities");
    this.agent = agent;
    this.explorer = explorer;
    this.userAccess = userAccess;
    this.capabilities = capabilities;
    this.now = now;
  }

  /**
   * Runs one investigation. onStep receives the investigation as each step
   * completes, so the Center shows Question → Evidence → Analysis → Result live.
   */
  async run(question, {context = null, signal = null, onStep = () => {}} = {}) {
    const plan = classifyInvestigation(question, context);
    const startedAt = this.now();
    const investigation = {id: newId(startedAt),
      question: plan.question,
      title: investigationTitle(plan.question),
      kind: plan.kind,
      startedAt,
      finishedAt: null,
      status: "running",
      steps: [
        {id: "question", label: "Question", state: "done", detail: understanding(plan)},
        {id: "evidence", label: "Evidence", state: "running", detail: null},
        {id: "analysis", label: "Analysis", state: "pending", detail: null},
        {id: "result", label: "Result", state: "pending", detail: null}
      ],
      component: null,
      result: null,
      evidence: [],
      related: [],
      limitations: []};
    const step = (id, state, detail = null) => {
      const entry = investigation.steps.find(item => item.id === id);
      entry.state = state;
      if (detail) entry.detail = detail;
      onStep({...investigation, steps: investigation.steps.map(item => ({...item}))});
    };
    onStep({...investigation});
    try {
      const runner = {
        [INVESTIGATION_KINDS.ACCESS_WHY]: () => this._accessWhy(plan, investigation, step, signal),
        [INVESTIGATION_KINDS.ACCESS_WHO]: () => this._accessWho(plan, investigation, step, signal),
        [INVESTIGATION_KINDS.USED_BY]: () => this._references(plan, investigation, step, signal, "usedBy"),
        [INVESTIGATION_KINDS.DEPENDS_ON]: () => this._references(plan, investigation, step, signal, "dependsOn"),
        [INVESTIGATION_KINDS.UNUSED]: () => this._unused(plan, investigation, step, signal),
        [INVESTIGATION_KINDS.FLOW_FAILING]: () => this._flowFailing(plan, investigation, step, signal)
      }[plan.kind];
      if (!runner && this.agent) {
        investigation.status = "agent";
        investigation.result = {headline: "This needs the Agent",
          summary: "No Orglyst feature answers this kind of question from evidence on its own. The Agent can reason across sources; "
            + "it reads Salesforce itself and shows its evidence."};
        investigation.related.push({label: "Ask the Agent", agent: true});
        step("evidence", "skipped", "No deterministic evidence source for this question");
        step("analysis", "skipped");
      } else if (!runner) {
        investigation.status = "unanswered";
        investigation.result = {headline: "Orglyst can't answer this kind of question yet",
          summary: "Investigations answer why a user can or can't access something, who has access, what uses or depends on a "
            + "component, which metadata looks unused, and why a flow is failing. Ask one of those, or open Org Explorer 360."};
        step("evidence", "skipped", "No deterministic evidence source for this question");
        step("analysis", "skipped");
      } else {
        await runner();
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      investigation.status = "failed";
      investigation.result = {headline: "The evidence could not be gathered", summary: error?.message || "Salesforce did not answer."};
      for (const item of investigation.steps) if (item.state === "running" || item.state === "pending") item.state = item.id === "result" ? "done" : "failed";
    }
    investigation.finishedAt = this.now();
    if (investigation.status === "running") investigation.status = "complete";
    investigation.steps.find(item => item.id === "result").state = "done";
    onStep({...investigation, steps: investigation.steps.map(item => ({...item}))});
    return investigation;
  }

  // --- resolution ------------------------------------------------------------------

  async _object(name, signal) {
    const sobjects = (await this.capabilities.describeGlobal({signal}))?.sobjects || [];
    const wanted = String(name || "").toLowerCase();
    const singular = wanted.replace(/s$/, "");
    return sobjects.find(item => item.name.toLowerCase() === wanted) || sobjects.find(item => String(item.label).toLowerCase() === wanted)
      || sobjects.find(item => item.name.toLowerCase() === singular || String(item.label).toLowerCase() === singular) || null;
  }

  /** The component a question names: an exact match, preferring the open page's object; alternatives are reported, not guessed between. */
  async _component(target, signal) {
    if (!target?.q) return {item: null, alternatives: [], reason: "The question does not name a component, and none is open on this page."};
    if (target.type) {
      const item = await this.explorer.resolve({type: target.type, q: target.q}, {signal});
      return {item, alternatives: [], reason: item ? null : `No ${explorerTypeLabel(target.type).toLowerCase()} named ${target.q} was found.`};
    }
    const object = await this._object(target.q, signal);
    if (object) {
      const item = await this.explorer.resolve({type: "CustomObject", q: object.name}, {signal});
      if (item) return {item, alternatives: [], reason: null};
    }
    const response = await this.explorer.search(target.q, {signal});
    const wanted = target.q.toLowerCase();
    const exact = response.groups.flatMap(group => group.results)
      .filter(item => {
        const names = [item.component.apiName, item.component.label].filter(Boolean).map(name => String(name).toLowerCase());
        return names.includes(wanted) || names.some(name => name.endsWith(`.${wanted}`));
      })
      .sort((left, right) => TYPE_ORDER.indexOf(left.component.type) - TYPE_ORDER.indexOf(right.component.type));
    if (!exact.length) return {item: null, alternatives: [], reason: `Nothing named ${target.q} was found among objects, fields, flows, Apex, validation rules or permissions.`};
    return {item: exact[0], alternatives: exact.slice(1, 4).map(componentRef), reason: null};
  }

  async _user(user, signal) {
    if (user.self) {
      const id = await this.userAccess.currentUserId({signal});
      return {id, name: "You", alternatives: []};
    }
    if (user.id) return {id: user.id, name: user.id, alternatives: []};
    const result = await this.userAccess.searchUsers(user.name, {limit: 5, signal});
    const wanted = user.name.toLowerCase();
    const users = result.users;
    const exact = users.filter(item => item.name.toLowerCase() === wanted || item.username?.toLowerCase() === wanted);
    const pick = exact[0] || (users.length === 1 ? users[0] : users.find(item => item.active !== false) || null);
    return pick ? {id: pick.id, name: pick.name, alternatives: users.filter(item => item.id !== pick.id).slice(0, 3).map(item => item.name)}
      : null;
  }

  /** Object, or Object.Field, with real API names. */
  async _accessTarget(target, signal) {
    if (!target?.q) return null;
    const [objectName, fieldName] = target.type === "CustomField" ? target.q.split(".") : [target.q, null];
    const object = await this._object(objectName, signal);
    if (!object) return null;
    if (!fieldName) return {objectApiName: object.name, label: object.label || object.name};
    const describe = await this.capabilities.describeObject(object.name, {signal});
    const field = (describe?.fields || []).find(item => item.name.toLowerCase() === fieldName.toLowerCase());
    return {objectApiName: object.name, fieldApiName: `${object.name}.${field?.name || fieldName}`, label: `${object.name}.${field?.name || fieldName}`};
  }

  // --- kinds -------------------------------------------------------------------------

  async _accessWhy(plan, investigation, step, signal) {
    const [user, target] = await Promise.all([this._user(plan.user, signal), this._accessTarget(plan.target, signal)]);
    if (!user) throw new Error(`No user matching "${plan.user.name}" was found.`);
    if (!target) throw new Error(`No object matching "${plan.target?.q || "the question"}" was found.`);
    if (target.fieldApiName && !["read", "edit"].includes(plan.permission)) plan.permission = "edit";
    const core = await this.userAccess.loadCore(user.id, {signal});
    const objects = await this.userAccess.loadObjectAccess(core, {signal, objectApiName: target.objectApiName});
    const fields = target.fieldApiName ? await this.userAccess.loadFieldAccess(core, target.objectApiName, objects, {signal}) : null;
    const userName = core.identity?.name || user.name;
    investigation.evidence.push({source: "User Access 360: permission sources", detail: `${core.sources.length} sources checked for ${userName} (profile, permission sets, groups)`});
    investigation.evidence.push({source: target.fieldApiName ? "FieldPermissions + ObjectPermissions" : "ObjectPermissions",
      detail: `${target.label}: coverage ${objects.coverage || "unknown"}`});
    step("evidence", "done", `${core.sources.length} permission sources for ${userName}`);
    const answer = explainAccess({core, objects, fields}, {kind: target.fieldApiName ? "field" : "object",
      target: target.fieldApiName || target.objectApiName,
      permission: plan.permission});
    step("analysis", "done", answer.state);
    const action = `${plan.verb} ${target.label}`;
    investigation.result = {headline: answer.granted ? `${userName} can ${action}` : (answer.state === "Unknown" || answer.state === "Unavailable"
      ? `Not determined: ${userName} / ${action}` : `${userName} cannot ${action}`),
    summary: answer.summary,
    verdict: answer.granted ? "granted" : (answer.state === "Unknown" || answer.state === "Unavailable" ? "unknown" : "denied")};
    for (const contributor of answer.contributors) {
      investigation.evidence.push({source: `${contributor.kind}: ${contributor.label}`, detail: contributor.via ? `via ${contributor.via}` : "grants it"});
    }
    investigation.limitations.push(...answer.caveats);
    if (user.alternatives.length) investigation.limitations.push(`Also matched: ${user.alternatives.join(", ")}. Name the user exactly to choose another.`);
    investigation.component = {type: "CustomObject", id: null, apiName: target.objectApiName, label: target.objectApiName};
    investigation.related.push({label: target.objectApiName, component: investigation.component});
    if (target.fieldApiName) investigation.related.push({label: target.fieldApiName, component: {type: "CustomField", id: null, apiName: target.fieldApiName, label: target.fieldApiName}});
    investigation.related.push({label: `${userName} in User Access 360`, href: {page: "permission-analysis", params: {user: user.id}}});
    if (answer.state === "Unknown" || answer.state === "Unavailable") investigation.status = "partial";
  }

  async _accessWho(plan, investigation, step, signal) {
    const target = await this._accessTarget(plan.target, signal);
    if (!target) throw new Error(`No object matching "${plan.target?.q || "the question"}" was found.`);
    const permission = target.fieldApiName && !["read", "edit"].includes(plan.permission) ? "edit" : plan.permission;
    const result = target.fieldApiName ? await this.userAccess.findUsersWithFieldAccess(target.fieldApiName, permission, {signal})
      : await this.userAccess.findUsersWithObjectAccess(target.objectApiName, permission, {signal});
    step("evidence", "done", "Permission Analysis of active users");
    investigation.evidence.push({source: "Permission Analysis", detail: `${target.label}: ${result.report?.entries?.length ?? "?"} active users analyzed`});
    step("analysis", "done");
    const names = result.users.slice(0, 5).map(entry => entry.user?.label || entry.user?.apiName || String(entry.user || ""));
    investigation.result = {headline: `${result.users.length} active user${result.users.length === 1 ? "" : "s"} can ${plan.verb} ${target.label}`,
      summary: result.users.length ? `Including ${names.join(", ")}${result.users.length > names.length ? " and others" : ""}.`
      : "No active user has this permission through a profile, permission set or permission set group.",
      sample: names};
    if (result.unknown) {
      investigation.limitations.push(`${result.unknown} user${result.unknown === 1 ? "'s" : "s'"} access could not be determined.`);
      investigation.status = "partial";
    }
    investigation.limitations.push("Record-level sharing decides which records each of them reaches.");
    investigation.component = target.fieldApiName ? {type: "CustomField", id: null, apiName: target.fieldApiName, label: target.fieldApiName}
      : {type: "CustomObject", id: null, apiName: target.objectApiName, label: target.objectApiName};
    investigation.related.push({label: target.label, component: investigation.component});
    investigation.related.push({label: "Permission Analysis",
      href: {page: "permission-analysis",
        params: {mode: target.fieldApiName ? "field" : "object", subject: target.fieldApiName || target.objectApiName}}});
  }

  async _references(plan, investigation, step, signal, direction) {
    const found = await this._component(plan.target, signal);
    if (!found.item) throw new Error(found.reason);
    const item = found.item;
    investigation.component = componentRef(item);
    const profile = await this.explorer.profile(item, {signal});
    const state = direction === "usedBy" ? profile.usedBy : profile.dependencies;
    const name = item.component.apiName;
    if (state.state !== "available") {
      step("evidence", "failed", "Dependency index unavailable");
      step("analysis", "skipped");
      investigation.status = "partial";
      investigation.result = {headline: `Not determined for ${name}`,
        summary: `Salesforce's dependency index did not answer for this ${explorerTypeLabel(item.component.type).toLowerCase()}: `
          + `${profile.sourceStates?.[direction]?.reason || state.error?.message || "unavailable"}. Standard objects and fields are not in the index.`};
      investigation.related.push({label: name, component: investigation.component});
      return;
    }
    const groups = referenceGroups(state.items, direction);
    const count = profile.sourceStates?.[direction]?.count ?? state.items.length;
    investigation.evidence.push({source: "MetadataComponentDependency (Tooling API)", detail: `${count} ${direction === "usedBy" ? "incoming references" : "dependencies"} for ${name}`});
    step("evidence", "done", `${count} ${direction === "usedBy" ? "references" : "dependencies"}`);
    step("analysis", "done", groups.map(group => `${group.count} ${group.label}`).join(" · ") || "none");
    const breakdown = groups.map(group => `${group.count} ${group.label.toLowerCase()}`).join(", ");
    investigation.result = {headline: direction === "usedBy"
      ? (count ? `${count} component${count === 1 ? "" : "s"} reference ${name}` : `Nothing in the dependency index references ${name}`)
      : (count ? `${name} depends on ${count} component${count === 1 ? "" : "s"}` : `${name} has no recorded dependencies`),
    summary: count ? `${breakdown}.${direction === "usedBy" ? ` Impact: ${profile.impact.level}. ${profile.impact.reason}` : ""}`
    : "The index covers declarative and Apex references; dynamic references (string-built SOQL, reflection) are not recorded.",
    groups: groups.map(group => ({label: group.label, count: group.count, items: group.items.slice(0, 5).map(entry => entry.label)}))};
    investigation.limitations.push(profile.impact.limitation || "Salesforce's dependency index does not cover every dynamic, runtime, package, or external reference.");
    if (found.alternatives.length) investigation.limitations.push(`Also named ${plan.target.q}: ${found.alternatives.map(ref => `${explorerTypeLabel(ref.type)} ${ref.apiName}`).join(", ")}.`);
    investigation.related.push({label: name, component: investigation.component});
    for (const group of groups.slice(0, 2)) {
      for (const entry of group.items.slice(0, 2)) investigation.related.push({label: entry.label, component: {type: entry.type, id: entry.id, apiName: entry.apiName, label: entry.label}});
    }
  }

  async _unused(plan, investigation, step, signal) {
    const found = await this._component(plan.target, signal);
    if (!found.item) throw new Error(found.reason);
    const item = found.item;
    investigation.component = componentRef(item);
    const profile = await this.explorer.profile(item, {signal});
    const usage = await this.explorer.usage(profile, {signal});
    step("evidence", "done", usage.state === "available" ? "Likely Unused evidence" : usage.reason);
    step("analysis", "done", usage.classification);
    const name = item.component.apiName;
    investigation.evidence.push({source: "Likely Unused Metadata", detail: `${usage.classification}${usage.confidence ? ` (confidence ${usage.confidence})` : ""}`});
    if (profile.usedBy.state === "available") {
      investigation.evidence.push({source: "MetadataComponentDependency", detail: `${profile.sourceStates?.usedBy?.count ?? profile.usedBy.items.length} incoming references`});
    }
    investigation.result = {headline: `${name}: ${usage.classification}`, summary: usage.reason || "", verdict: usage.classification};
    investigation.limitations.push(...(usage.limitations || []));
    if (usage.state !== "available") investigation.status = "partial";
    investigation.related.push({label: name, component: investigation.component});
  }

  async _flowFailing(plan, investigation, step, signal) {
    const found = await this._component({...plan.target, type: "Flow"}, signal);
    if (!found.item) throw new Error(found.reason);
    const item = found.item;
    investigation.component = componentRef(item);
    const automation = await this.explorer.automation(item, null, {signal});
    step("evidence", "done", automation.findings ? `${automation.findings.length} findings in the ${automation.version}` : automation.reason);
    const risky = (automation.findings || []).filter(finding => ["high", "medium"].includes(finding.severity));
    step("analysis", "done", `${risky.length} high or medium risks`);
    investigation.evidence.push({source: "Flow Intelligence analysis", detail: `${(automation.findings || []).length} findings in the ${automation.version || "flow"}`});
    investigation.result = {headline: risky.length ? `${risky.length} likely cause${risky.length === 1 ? "" : "s"} in ${item.component.label}`
      : `No high or medium risk found in ${item.component.label}`,
    summary: (risky.length ? `Flow Intelligence flags: ${risky.slice(0, 4).map(finding => finding.title).join("; ")}. ` : "")
      + "Salesforce does not expose failed flow runs through the API: the error itself is in the flow error email, "
      + "Setup > Paused and Failed Flow Interviews, or Event Monitoring.",
    findings: (automation.findings || []).slice(0, 6)};
    investigation.status = "partial";
    investigation.limitations.push("Failed runs are not readable here; these are risks in the flow's design, not the run's error.");
    investigation.related.push({label: item.component.label, component: investigation.component});
  }
}

function understanding(plan) {
  const target = plan.target?.q ? `${plan.target.q}${plan.target.fromPage ? " (this page)" : ""}` : "the open page";
  switch (plan.kind) {
    case INVESTIGATION_KINDS.ACCESS_WHY: return `Access: ${plan.user.self ? "you" : (plan.user.name || "this user")} · ${plan.verb} · ${target}`;
    case INVESTIGATION_KINDS.ACCESS_WHO: return `Who can ${plan.verb} ${target}`;
    case INVESTIGATION_KINDS.USED_BY: return `What references ${target}`;
    case INVESTIGATION_KINDS.DEPENDS_ON: return `What ${target} depends on`;
    case INVESTIGATION_KINDS.UNUSED: return `Usage of ${target}`;
    case INVESTIGATION_KINDS.FLOW_FAILING: return `Why the flow ${target} fails`;
    default: return "Needs reasoning across sources";
  }
}
