/* eslint-disable camelcase -- the Agent backend API speaks snake_case JSON (run_id, instance_url...). */
/**
 * @file Salesforce requests the Orglyst Agent asks this extension to make.
 *
 * In extension mode (the backend's AGENT_AUTH_MODE=extension) the Agent holds no
 * Salesforce credential and needs no login app. When a question needs Salesforce,
 * the backend answers with the exact REST requests its reviewed tools built; the
 * extension makes them with its own Salesforce session, the way its other features
 * call the API, and posts back only Salesforce's answers. This browser's session
 * never leaves it.
 *
 * Every request is checked here, independently of the backend, before it runs:
 * - only the REST endpoints those tools use (the API's resource list, object list,
 *   describe, SOQL query, SOSL search, a record's relationship, recent records, and
 *   one record's create, update or delete), with plain names and Ids in the path;
 * - only on the org this tab is logged in to;
 * - changes only in a run the user started by confirming a change.
 *
 * Import-pure: the request itself is made by the caller's `execute`.
 */

export const MAX_CALLS_PER_BATCH = 40;
const MAX_BODY_CHARS = 100_000;

const VERSION = String.raw`/services/data/v\d{2,3}\.0`;
const NAME = String.raw`[A-Za-z][A-Za-z0-9_]{0,79}`;
const ID = String.raw`[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?`;
// Percent-encoded query text only: no raw "&", "#", "?", "/" or spaces.
const QUERY = String.raw`[A-Za-z0-9%._~-]+`;

/** The requests the Agent may ask for: method, path shape, and whether it changes data. */
const ALLOWED = [
  {method: "GET", pattern: new RegExp(`^${VERSION}/?$`)},
  {method: "GET", pattern: new RegExp(`^${VERSION}/sobjects$`)},
  {method: "GET", pattern: new RegExp(`^${VERSION}/sobjects/${NAME}/describe$`)},
  {method: "GET", pattern: new RegExp(`^${VERSION}/sobjects/${NAME}$`)},
  {method: "GET", pattern: new RegExp(`^${VERSION}/sobjects/${NAME}/${ID}/${NAME}$`)},
  {method: "GET", pattern: new RegExp(`^${VERSION}/(?:query|search)\\?q=${QUERY}$`)},
  {method: "POST", pattern: new RegExp(`^${VERSION}/sobjects/${NAME}$`), write: true},
  {method: "PATCH", pattern: new RegExp(`^${VERSION}/sobjects/${NAME}/${ID}$`), write: true},
  {method: "DELETE", pattern: new RegExp(`^${VERSION}/sobjects/${NAME}/${ID}$`), write: true}
];

function plainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

/**
 * Whether one requested call may run here.
 * @returns {{ok: true, write: boolean} | {ok: false, reason: string}}
 */
export function checkCall(call, {allowWrites = false} = {}) {
  if (!call || typeof call.id !== "string" || !/^[0-9a-f]{32}$/.test(call.id)) return {ok: false, reason: "malformed"};
  const path = typeof call.path === "string" ? call.path : "";
  const rule = ALLOWED.find(item => item.method === call.method && item.pattern.test(path));
  if (!rule) return {ok: false, reason: "not allowed"};
  const write = Boolean(rule.write);
  // The backend must say what the request does; a disagreement means something is wrong.
  if (Boolean(call.write) !== write) return {ok: false, reason: "mislabelled"};
  if (write && !allowWrites) return {ok: false, reason: "not confirmed"};
  if (call.method === "GET" || call.method === "DELETE") {
    if (call.body != null) return {ok: false, reason: "unexpected body"};
  } else if (!plainObject(call.body) || !Object.keys(call.body).length || JSON.stringify(call.body).length > MAX_BODY_CHARS) {
    return {ok: false, reason: "bad body"};
  }
  return {ok: true, write};
}

/**
 * "https://host" for the Salesforce API host this tab uses (its My Domain), else null.
 * The backend accepts only a My Domain; here it names the org a batch must belong to.
 */
export function orgOrigin(hostname) {
  const host = String(hostname || "").toLowerCase();
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)*\.salesforce\.(?:com|mil)$/.test(host) ? `https://${host}` : null;
}

// The parts of an object list and a describe the Agent reads (the backend's compact_describe
// keeps the same); the rest (URLs, layouts, scopes...) is dropped here, so a large org's
// answers stay small on the way to the backend.
const LIST_KEYS = ["name", "label", "custom", "queryable"];
const OBJECT_KEYS = ["name", "label", "labelPlural", "custom", "keyPrefix", "queryable", "createable", "updateable"];
const FIELD_KEYS = ["name", "label", "type", "referenceTo", "relationshipName", "custom", "nillable", "createable",
  "updateable", "defaultedOnCreate", "filterable", "sortable", "length", "calculated"];
const CHILD_KEYS = ["childSObject", "field", "relationshipName"];

function pick(item, keys) {
  const kept = {};
  for (const key of keys) if (plainObject(item) && key in item) kept[key] = item[key];
  return kept;
}

/** Salesforce's answer, trimmed to what the Agent uses (object lists and describes only). */
export function compactForAgent(path, body) {
  if (!plainObject(body)) return body;
  if (new RegExp(`^${VERSION}/sobjects$`).test(path) && Array.isArray(body.sobjects)) {
    return {sobjects: body.sobjects.filter(plainObject).map(item => pick(item, LIST_KEYS))};
  }
  if (new RegExp(`^${VERSION}/sobjects/${NAME}/describe$`).test(path)) {
    const fields = (Array.isArray(body.fields) ? body.fields : []).filter(plainObject).map(field => {
      const entry = pick(field, FIELD_KEYS);
      if (Array.isArray(field.picklistValues) && field.picklistValues.length) {
        entry.picklistValues = field.picklistValues.slice(0, 500).filter(plainObject).map(value => pick(value, ["value", "label", "active"]));
      }
      return entry;
    });
    const children = (Array.isArray(body.childRelationships) ? body.childRelationships : []).filter(plainObject).map(item => pick(item, CHILD_KEYS));
    return {...pick(body, OBJECT_KEYS), fields, childRelationships: children};
  }
  return body;
}

/**
 * Makes one batch of requests, in order, and returns Salesforce's answers.
 * A request that is refused or cannot be made is answered with status 0.
 *
 * @param {{run_id: string, instance_url: string, calls: object[]}} batch
 * @param {{execute: (call: object) => Promise<{status: number, body: any}>, allowWrites?: boolean, hostname: string}} options
 */
export async function runBrowserCalls(batch, {execute, allowWrites = false, hostname}) {
  const calls = Array.isArray(batch?.calls) ? batch.calls.slice(0, MAX_CALLS_PER_BATCH) : [];
  const sameOrg = Boolean(orgOrigin(hostname)) && batch?.instance_url === orgOrigin(hostname);
  const results = [];
  for (const call of calls) {
    const id = typeof call?.id === "string" && /^[0-9a-f]{32}$/.test(call.id) ? call.id : null;
    if (!id) continue;
    const check = sameOrg ? checkCall(call, {allowWrites}) : {ok: false, reason: "another org"};
    if (!check.ok) {
      results.push({id, status: 0, body: null});
      continue;
    }
    try {
      const answer = await execute({method: call.method, path: call.path, body: call.body ?? undefined});
      const status = Number.isInteger(answer?.status) && answer.status >= 0 && answer.status <= 599 ? answer.status : 0;
      const body = answer?.body ?? null;
      results.push({id, status, body: status >= 200 && status < 300 ? compactForAgent(call.path, body) : body});
    } catch {
      results.push({id, status: 0, body: null});
    }
  }
  return results;
}

/** Who this tab is logged in as, from Salesforce's userinfo, in the shape the backend expects. */
export function identityFrom(userinfo, hostname) {
  const origin = orgOrigin(hostname);
  const org = String(userinfo?.organization_id || "");
  const user = String(userinfo?.user_id || "");
  const username = String(userinfo?.preferred_username || "").slice(0, 255);
  if (!origin || !/^00D[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/.test(org) || !/^005[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/.test(user) || !username) {
    return null;
  }
  return {org_id: org, user_id: user, username, display_name: String(userinfo?.name || "").slice(0, 255), instance_url: origin};
}
