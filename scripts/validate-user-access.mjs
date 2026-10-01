#!/usr/bin/env node
/* global process */
/**
 * Real-org validation for User Access 360.
 *
 * Runs the extension's own capability layer and UserAccessService against a
 * real org through the Salesforce CLI, then cross-checks the engine's
 * effective access against Salesforce's own per-user verdicts:
 *   - UserEntityAccess  (object Read / Create / Edit / Delete for that user)
 *   - UserFieldAccess   (field read / edit for that user)
 *
 * Authentication stays inside the Salesforce CLI (`sf org login web`); this
 * script never sees a token. It is read-only: only GET requests are sent.
 *
 *   node scripts/validate-user-access.mjs --org <alias> [--users 005...,005...] [--objects Account,Contact]
 *     [--fields-object Account] [--record 001...] [--out report.json]
 */
import {execFile} from "node:child_process";
import {writeFileSync} from "node:fs";
import {promisify} from "node:util";

import {SalesforceCapabilityLayer, UserAccessService, CacheStore, MemoryStorage, OBJECT_PERMISSION_FIELDS,
  ACCESS_STATES} from "../addon/shared/index.js";

const run = promisify(execFile);
const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, index, all) => {
  if (value.startsWith("--")) pairs.push([value.slice(2), all[index + 1] && !all[index + 1].startsWith("--") ? all[index + 1] : true]);
  return pairs;
}, []));
if (!args.org) {
  console.error("Usage: node scripts/validate-user-access.mjs --org <alias> [--users 005...,005...] [--objects Account,Contact]");
  process.exit(1);
}
const API_VERSION = args.api || "66.0";
const windows = process.platform === "win32";

/** sfConn stand-in: every request goes through `sf api request rest` (CLI-held auth, GET only). */
const sfConn = {
  apiVersion: API_VERSION,
  instanceHostname: null,
  sessionId: "held-by-salesforce-cli",
  async getSession() {},
  async rest(url, options = {}) {
    const method = (options.method || "GET").toUpperCase();
    if (method !== "GET") throw new Error(`Validation is read-only; refused ${method} ${url}`);
    const argv = ["api", "request", "rest", url, "--target-org", args.org, "--include"];
    let stdout = "";
    try {
      ({stdout} = await run("sf", windows ? argv.map(value => `"${value.replace(/"/g, '\\"')}"`) : argv,
        {shell: windows, maxBuffer: 256 * 1024 * 1024, windowsHide: true}));
    } catch (error) {
      stdout = error.stdout || "";
      if (!stdout) throw Object.assign(new Error(`Salesforce CLI failed: ${error.stderr || error.message}`), {name: "Error"});
    }
    const match = stdout.match(/HTTP\/[\d.]+ (\d{3})[^\n]*\n([\s\S]*?)\r?\n\r?\n([\s\S]*)$/);
    const status = match ? Number(match[1]) : 200;
    const body = match ? match[3] : stdout;
    let data = null;
    try {
      data = body.trim() ? JSON.parse(body) : null;
    } catch {
      data = body;
    }
    if (options.responseMeta) options.responseMeta.status = status;
    if (status >= 400) {
      const error = new Error(Array.isArray(data) ? data.map(item => item.message).join("; ") : String(body).slice(0, 300));
      error.name = status === 401 ? "Unauthorized" : (status === 403 ? "Forbidden" : "Error");
      error.status = status;
      error.statusCode = status;
      error.body = data;
      error.detail = data;
      throw error;
    }
    return data;
  }
};

const capabilities = new SalesforceCapabilityLayer({sfConn, apiVersion: API_VERSION});
const service = new UserAccessService({capabilities,
  orgId: args.org,
  cacheStore: new CacheStore({backend: new MemoryStorage()})});

const quote = values => values.map(value => `'${value.replaceAll("'", "\\'")}'`).join(", ");
const soql = async (query, tooling = false) => (await capabilities.query(query, {tooling, allPages: true})).records || [];

async function pickUsers() {
  if (args.users) return String(args.users).split(",").map(value => value.trim()).filter(Boolean);
  // Default: active standard users with the most permission set assignments first (varied access).
  const rows = await soql("SELECT AssigneeId, COUNT(Id) total FROM PermissionSetAssignment WHERE Assignee.IsActive = true "
    + "AND Assignee.UserType = 'Standard' GROUP BY AssigneeId ORDER BY COUNT(Id) DESC LIMIT 4");
  return rows.map(row => row.AssigneeId);
}

async function crossCheckObjects(userId, objects, names) {
  const salesforce = await soql("SELECT DurableId, EntityDefinition.QualifiedApiName, IsReadable, IsCreatable, IsEditable, IsDeletable "
    + `FROM UserEntityAccess WHERE UserId = '${userId}' AND EntityDefinition.QualifiedApiName IN (${quote(names)})`)
    .catch(error => ({error: error.message}));
  if (salesforce.error) return {error: salesforce.error};
  const keys = {read: "IsReadable", create: "IsCreatable", edit: "IsEditable", delete: "IsDeletable"};
  const results = [];
  for (const name of names) {
    const verdict = salesforce.find(row => row.EntityDefinition?.QualifiedApiName === name);
    const engine = objects.rows.find(row => row.apiName === name);
    for (const [key, field] of Object.entries(keys)) {
      const expected = verdict ? verdict[field] === true : false;
      const state = engine?.permissions[key]?.state || ACCESS_STATES.NOT_DETECTED;
      const actual = state === ACCESS_STATES.GRANTED;
      const undetermined = [ACCESS_STATES.UNKNOWN, ACCESS_STATES.UNAVAILABLE].includes(state);
      results.push({object: name,
        permission: OBJECT_PERMISSION_FIELDS[key].label,
        salesforce: expected,
        engine: state,
        match: undetermined ? "undetermined" : (expected === actual ? "match" : "MISMATCH")});
    }
  }
  return {results};
}

async function crossCheckFields(userId, fields, objectName) {
  const salesforce = await soql("SELECT DurableId, Field.QualifiedApiName, IsAccessible, IsUpdatable FROM UserFieldAccess "
    + `WHERE EntityDefinition.QualifiedApiName = '${objectName}' AND User.Id = '${userId}'`, true)
    .catch(error => ({error: error.message}));
  if (salesforce.error) return {error: salesforce.error};
  const results = [];
  for (const verdict of salesforce) {
    const name = `${objectName}.${verdict.Field?.QualifiedApiName}`;
    const engine = fields.rows.find(row => row.apiName === name);
    if (!engine) {
      results.push({field: name, salesforce: {read: verdict.IsAccessible, edit: verdict.IsUpdatable}, engine: null, match: "not listed"});
      continue;
    }
    for (const [key, field] of [["read", "IsAccessible"], ["edit", "IsUpdatable"]]) {
      const state = engine.permissions[key].state;
      const undetermined = [ACCESS_STATES.UNKNOWN, ACCESS_STATES.UNAVAILABLE].includes(state);
      const match = undetermined ? "undetermined" : ((verdict[field] === true) === (state === ACCESS_STATES.GRANTED) ? "match" : "MISMATCH");
      results.push({field: name,
        permission: key,
        salesforce: verdict[field] === true,
        engine: state,
        permissionable: engine.permissionable,
        match});
    }
  }
  return {results};
}

function summarize(check) {
  if (!check || check.error) return check?.error ? `unavailable (${check.error})` : "not run";
  const counts = check.results.reduce((acc, item) => ({...acc, [item.match]: (acc[item.match] || 0) + 1}), {});
  return Object.entries(counts).map(([key, value]) => `${value} ${key}`).join(", ");
}

const started = Date.now();
const report = {org: args.org, apiVersion: API_VERSION, startedAt: new Date(started).toISOString(), users: []};
const objectNames = String(args.objects || "Account,Contact,Opportunity,Case,Lead").split(",").map(value => value.trim());
const fieldObject = args["fields-object"] || "Account";

for (const userId of await pickUsers()) {
  const entry = {userId};
  try {
    const core = await service.loadCore(userId, {onProgress: progress => process.stderr.write(`  ${userId}: ${progress.stage}\n`)});
    const objects = await service.loadObjectAccess(core);
    const fields = await service.loadFieldAccess(core, fieldObject, objects);
    const setup = await service.loadSetupAccess(core);
    const flows = await service.loadFlowAccess(core, setup);
    const ownership = await service.loadOwnership(core, objectNames);
    const firstFlow = flows.rows.find(row => !row.automatic && row.activeVersionId) || null;
    const flowDetail = firstFlow ? await service.loadFlowDetail(core, firstFlow, setup, objects) : null;
    const record = args.record ? await service.explainRecordAccess(core, String(args.record), objects) : null;
    Object.assign(entry, {
      name: core.identity.name,
      username: core.identity.username,
      profile: core.identity.profileName,
      role: core.identity.roleName,
      license: core.identity.license,
      coverage: core.coverage,
      sourceStates: core.sourceStates,
      sources: core.sources.map(source => `${source.kind}: ${source.label}${source.components?.length
        ? ` [${source.components.map(item => `${item.kind}: ${item.label}`).join("; ")}]` : ""}`),
      systemPermissions: {evaluated: Object.keys(core.systemPermissions).length,
        granted: Object.entries(core.systemPermissions).filter(([, item]) => item.granted).map(([key, item]) =>
          `${core.systemDefinitions[key].label} <- ${item.sources.map(source => source.label).join(", ")}`),
        unknown: Object.entries(core.systemPermissions).filter(([, item]) => item.state === ACCESS_STATES.UNKNOWN).map(([key]) => key)},
      highImpact: core.risk.items.map(item => `${item.label} (${item.sources.join("; ")})`),
      objects: {count: objects.rows.length,
        coverage: objects.coverage,
        sample: objects.rows.filter(row => objectNames.includes(row.apiName)).map(row => `${row.apiName}: ${row.summary}`)},
      fields: {object: fieldObject, readable: fields.counts.readable, editable: fields.counts.editable, total: fields.rows.length},
      setup: {apexClasses: setup.apexClasses.length,
        pages: setup.pages.length,
        flows: setup.flows.length,
        apps: setup.apps.length,
        tabs: setup.tabs.length,
        other: setup.other.map(item => item.type)},
      flows: {...flows.counts,
        total: flows.rows.length,
        detail: flowDetail ? {flow: firstFlow.apiName,
          restricted: flowDetail.restricted,
          runInMode: flowDetail.runInMode,
          run: flowDetail.row.run.state} : null},
      ownership: ownership.rows.map(row => `${row.object}: owned ${row.owned ?? row.ownedError?.message}, created ${row.created ?? row.createdError?.message}`),
      record: record ? {object: record.object,
        verdict: record.verdict,
        mechanisms: record.mechanisms.map(item => item.mechanism),
        explanation: record.explanation} : null,
      crossCheck: {
        objects: await crossCheckObjects(userId, objects, objectNames),
        fields: await crossCheckFields(userId, fields, fieldObject)
      }
    });
  } catch (error) {
    entry.error = error.message;
  }
  report.users.push(entry);
  console.log(`\n${entry.name || userId} (${entry.profile || "?"})`);
  if (entry.error) {
    console.log(`  ERROR: ${entry.error}`);
    continue;
  }
  console.log(`  sources: ${entry.sources.join(" | ")}`);
  console.log(`  system permissions: ${entry.systemPermissions.evaluated} evaluated, ${entry.systemPermissions.granted.length} granted, ${entry.systemPermissions.unknown.length} unknown`);
  console.log(`  objects: ${entry.objects.count} (${entry.objects.coverage}); ${entry.objects.sample.join("; ")}`);
  console.log(`  ${fieldObject} fields: ${entry.fields.readable} readable / ${entry.fields.editable} editable of ${entry.fields.total}`);
  console.log(`  flows: ${entry.flows.total} (${entry.flows.runnable} runnable, ${entry.flows.unknown} unclear, ${entry.flows.automatic} automatic)`);
  console.log(`  cross-check objects vs UserEntityAccess: ${summarize(entry.crossCheck.objects)}`);
  console.log(`  cross-check ${fieldObject} fields vs UserFieldAccess: ${summarize(entry.crossCheck.fields)}`);
}
report.durationSeconds = Math.round((Date.now() - started) / 1000);
if (args.out) writeFileSync(String(args.out), JSON.stringify(report, null, 2));
const mismatches = report.users.flatMap(user => [...(user.crossCheck?.objects?.results || []), ...(user.crossCheck?.fields?.results || [])])
  .filter(item => item.match === "MISMATCH");
console.log(`\n${report.users.length} users in ${report.durationSeconds}s; ${mismatches.length} mismatches with Salesforce's own verdicts.`);
for (const item of mismatches.slice(0, 40)) {
  console.log(`  MISMATCH ${item.object || item.field} ${item.permission}: Salesforce=${item.salesforce} engine=${item.engine}`);
}
process.exit(mismatches.length ? 2 : 0);
