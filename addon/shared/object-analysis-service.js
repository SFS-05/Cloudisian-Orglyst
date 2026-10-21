/**
 * Object & impact analysis: one object, everything that decides what a change
 * to it would affect.
 *
 * What it is made of (describe), how many records it holds, everything that
 * runs when its records change (record-triggered flows, Apex triggers,
 * validation rules, approval processes), who can change it (object
 * permissions and the active users who hold them), what references it or its
 * custom fields (Salesforce's dependency index, which also works for
 * standard objects through their custom fields), and how full each field is
 * across all records. A change risk is scored from that evidence: every point
 * names its reason, and a part Salesforce did not answer is listed as unknown,
 * never counted as safe. Import-pure: Salesforce access comes through the
 * injected capabilities.
 */
import {ERROR_CATEGORIES} from "./errors.js";

const API_NAME = /^[A-Za-z][A-Za-z0-9_]{0,79}$/;
const ID_CHUNK = 100;
const FILL_BATCH = 40;
const MAX_LISTED = 200;
const APEX_TYPES = new Set(["ApexClass", "ApexTrigger"]);
const TYPE_LABELS = Object.freeze({
  ApexClass: "Apex classes",
  ApexTrigger: "Apex triggers",
  Flow: "Flows",
  FlowDefinition: "Flows",
  ValidationRule: "Validation rules",
  Layout: "Page layouts",
  FlexiPage: "Lightning pages",
  LightningComponentBundle: "Lightning components",
  AuraDefinitionBundle: "Aura components",
  ApexPage: "Visualforce pages",
  ApexComponent: "Visualforce components",
  EmailTemplate: "Email templates",
  Report: "Reports",
  WorkflowRule: "Workflow rules",
  WorkflowFieldUpdate: "Field updates",
  CustomField: "Formula and lookup fields",
  QuickActionDefinition: "Quick actions",
  GlobalValueSet: "Value sets"
});

function cancelled(error) {
  return error?.category === ERROR_CATEGORIES.CANCELLED;
}

async function part(work) {
  try {
    return {value: await work(), error: null};
  } catch (error) {
    if (cancelled(error)) throw error;
    return {value: null, error: {message: error?.message || "Salesforce did not answer."}};
  }
}

function plural(count, noun, nouns = `${noun}s`) {
  return `${count} ${count === 1 ? noun : nouns}`;
}

function soqlText(value) {
  return String(value).replaceAll("\\", "\\\\").replaceAll("'", "\\'");
}

/**
 * The change risk of an object, from evidence. Each source adds points with
 * the reason; a source that was not measured is listed under unknown.
 */
export function changeRisk({records = null, automation = null, references = null, apex = null, editors = null, requiredFields = null} = {}) {
  const reasons = [];
  const unknown = [];
  const add = (points, reason) => {
    if (points > 0) reasons.push({points, reason});
  };
  if (records == null) unknown.push("how many records it holds");
  else {
    add(records >= 1_000_000 ? 3 : (records >= 100_000 ? 2 : (records >= 1_000 ? 1 : 0)),
      `${records.toLocaleString()} records: a field or data change reaches all of them`);
  }
  if (automation == null) unknown.push("what runs when its records change");
  else {
    add(automation >= 5 ? 3 : (automation >= 2 ? 2 : (automation >= 1 ? 1 : 0)),
      `${plural(automation, "active automation")} run when its records change (flows, triggers, validation rules, approvals)`);
  }
  if (references == null) unknown.push("what references it");
  else {
    add(references >= 20 ? 3 : (references >= 5 ? 2 : (references >= 1 ? 1 : 0)),
      `${plural(references, "component")} reference it or its custom fields`);
  }
  if (apex) add(1, `${plural(apex, "Apex class or trigger", "Apex classes and triggers")} reference it: their tests must still pass`);
  if (editors == null) unknown.push("how many users can edit it");
  else add(editors >= 100 ? 2 : (editors >= 10 ? 1 : 0), `${plural(editors, "active user")} can edit its records`);
  if (requiredFields != null && requiredFields >= 10) add(1, `${requiredFields} required fields: new rules or fields are easy to break on save`);
  const score = reasons.reduce((sum, item) => sum + item.points, 0);
  const level = score >= 9 ? "Critical" : (score >= 6 ? "High" : (score >= 3 ? "Medium" : "Low"));
  return {level, score, reasons: reasons.sort((a, b) => b.points - a.points), unknown};
}

/** What to check before changing the object, from the same evidence. */
export function changeChecklist({automation = null, references = null, editors = null, records = null} = {}) {
  const steps = [];
  const flows = (automation?.flows || []).filter(flow => flow.active).length;
  const triggers = (automation?.triggers || []).filter(trigger => trigger.active).length;
  const rules = (automation?.validationRules || []).filter(rule => rule.active).length;
  if (flows) steps.push(`Review the ${plural(flows, "active record-triggered flow")} for the fields you change.`);
  if (triggers) steps.push(`Read the ${plural(triggers, "active Apex trigger")} and run their tests.`);
  if (rules) steps.push(`Check the ${plural(rules, "active validation rule")}: a new required value can block saves.`);
  const apex = (references?.groups || []).filter(group => APEX_TYPES.has(group.type)).reduce((sum, group) => sum + group.count, 0);
  if (apex) steps.push(`Run the tests of the ${plural(apex, "Apex class or trigger", "Apex classes and triggers")} that reference it.`);
  const layouts = (references?.groups || []).find(group => group.type === "Layout")?.count;
  if (layouts) steps.push(`Update the ${plural(layouts, "page layout")} that show its fields.`);
  if (editors) steps.push(`Tell the ${plural(editors, "active user")} who edit its records before the change goes live.`);
  if (records != null && records >= 100_000) steps.push("Test the change in a full sandbox: a data change here touches many records.");
  steps.push("Deploy from a sandbox and keep a rollback (the previous metadata) ready.");
  return steps;
}

/** One COUNT(field) query per batch of fields that Salesforce can count (describe "aggregatable"). */
export function fillRateQueries(objectApiName, fields, batchSize = FILL_BATCH) {
  const eligible = fields.filter(field => field.aggregatable && field.name !== "Id" && API_NAME.test(field.name));
  const batches = [];
  for (let start = 0; start < eligible.length; start += batchSize) {
    const batch = eligible.slice(start, start + batchSize).map(field => field.name);
    batches.push({fields: batch,
      soql: `SELECT COUNT(Id) total, ${batch.map((name, index) => `COUNT(${name}) c${index}`).join(", ")} FROM ${objectApiName}`});
  }
  return batches;
}

/** How full each field is across all records, emptiest first. */
export function fillRates(fields, answers) {
  const byName = new Map(fields.map(field => [field.name, field]));
  const rows = [];
  for (const answer of answers) {
    for (const [index, name] of answer.fields.entries()) {
      const field = byName.get(name);
      const total = answer.row?.total ?? null;
      const filled = answer.row ? answer.row[`c${index}`] ?? null : null;
      rows.push({name,
        label: field?.label || name,
        type: field?.type || null,
        custom: field?.custom === true,
        filled,
        total,
        percent: total && filled != null ? Math.round((filled / total) * 1000) / 10 : null,
        error: answer.error || null});
    }
  }
  return rows.sort((a, b) => (a.percent ?? 101) - (b.percent ?? 101) || a.label.localeCompare(b.label));
}

/** Dependency rows grouped by the kind of component that references the object. */
export function objectReferenceGroups(rows) {
  const groups = new Map();
  const seen = new Set();
  for (const row of rows) {
    const id = row.MetadataComponentId;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const type = row.MetadataComponentType || "Unknown";
    const label = TYPE_LABELS[type] || type;
    if (!groups.has(label)) groups.set(label, {type, label, count: 0, items: []});
    const group = groups.get(label);
    group.count += 1;
    if (group.items.length < MAX_LISTED) {
      group.items.push({id, name: row.MetadataComponentName || id, via: row.RefMetadataComponentName || null});
    }
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

export class ObjectAnalysisService {
  constructor({capabilities, pageService = null, now = () => Date.now()} = {}) {
    if (!capabilities) throw new TypeError("ObjectAnalysisService requires shared capabilities");
    this.capabilities = capabilities;
    this.pageService = pageService;
    this.now = now;
  }

  get base() {
    return `/services/data/v${this.capabilities.apiVersion}`;
  }

  /** The whole analysis; each part fails on its own and says why. */
  async analyze(objectApiName, {signal = null} = {}) {
    if (!API_NAME.test(String(objectApiName || ""))) throw new TypeError("Choose an object by its API name.");
    const describe = await this.capabilities.describeObject(objectApiName, {signal});
    const object = describe?.name || objectApiName;
    const label = describe?.label || object;
    const fields = (describe?.fields || []).map(field => ({name: field.name,
      label: field.label || field.name,
      type: field.type,
      custom: field.custom === true,
      required: field.nillable === false && field.createable === true && field.defaultedOnCreate !== true,
      formula: Boolean(field.calculatedFormula),
      aggregatable: field.aggregatable === true,
      reference: field.type === "reference" ? (field.referenceTo || []).join(", ") : null}));
    const entity = await part(async () => (await this.capabilities.queryTooling(
      `SELECT DurableId, QualifiedApiName FROM EntityDefinition WHERE QualifiedApiName = '${object}'`, {signal}))?.records?.[0] || null);
    const table = entity.value?.DurableId || object;
    const [records, automation, validationRules, approvals, layouts, customFields, access] = await Promise.all([
      part(async () => (await this.capabilities.rest(`${this.base}/limits/recordCount?sObjects=${encodeURIComponent(object)}`, {method: "GET", signal}))
        ?.sObjects?.find(item => item.name === object)?.count ?? 0),
      this.pageService ? part(() => this.pageService.automation(object, label, {signal}))
      : Promise.resolve({value: null, error: {message: "Automation lookup is not available here."}}),
      part(async () => ((await this.capabilities.queryTooling("SELECT Id, ValidationName, Active, ErrorMessage FROM ValidationRule "
        + `WHERE EntityDefinition.QualifiedApiName = '${object}' ORDER BY ValidationName`, {signal}))?.records || [])
        .map(rule => ({id: rule.Id, name: rule.ValidationName, active: rule.Active === true, message: rule.ErrorMessage || null}))),
      part(async () => ((await this.capabilities.query("SELECT Id, Name, State FROM ProcessDefinition "
        + `WHERE TableEnumOrId = '${object}' AND Type = 'Approval' ORDER BY Name`, {signal}))?.records || [])
        .map(process => ({id: process.Id, name: process.Name, active: process.State === "Active"}))),
      part(async () => (await this.capabilities.queryTooling(`SELECT COUNT() FROM Layout WHERE TableEnumOrId = '${soqlText(table)}'`, {signal}))?.totalSize ?? 0),
      part(async () => (await this.capabilities.queryTooling(
        `SELECT Id, DeveloperName, NamespacePrefix FROM CustomField WHERE TableEnumOrId = '${soqlText(table)}'`, {signal, allPages: true}))?.records || []),
      this.access(object, {signal})
    ]);
    const references = await this.references(object, entity.value?.DurableId, customFields.value, {signal});
    const flows = automation.value?.flows || null;
    const triggers = automation.value?.triggers || null;
    const activeAutomation = flows && triggers && validationRules.value
      ? flows.filter(flow => flow.active).length + triggers.filter(trigger => trigger.active).length
        + validationRules.value.filter(rule => rule.active).length + (approvals.value || []).filter(process => process.active).length
      : null;
    const apex = references.value ? references.value.groups.filter(group => APEX_TYPES.has(group.type)).reduce((sum, group) => sum + group.count, 0) : null;
    const requiredFields = fields.filter(field => field.required).length;
    const editors = access.editors?.value ?? null;
    const automationParts = {flows, triggers, validationRules: validationRules.value, approvals: approvals.value};
    return {
      objectApiName: object,
      label,
      labelPlural: describe?.labelPlural || label,
      custom: describe?.custom === true,
      keyPrefix: describe?.keyPrefix || null,
      fields,
      counts: {fields: fields.length,
        custom: fields.filter(field => field.custom).length,
        required: requiredFields,
        formulas: fields.filter(field => field.formula).length,
        lookups: fields.filter(field => field.type === "reference").length,
        children: (describe?.childRelationships || []).filter(child => child.relationshipName).length,
        recordTypes: (describe?.recordTypeInfos || []).filter(item => item.master !== true && item.active !== false).length},
      records,
      automation: {...automationParts,
        flowsError: automation.value?.flowsError || automation.error,
        triggersError: automation.value?.triggersError || automation.error,
        validationRulesError: validationRules.error,
        approvalsError: approvals.error,
        active: activeAutomation},
      layouts,
      references,
      access,
      risk: changeRisk({records: records.value, automation: activeAutomation, references: references.value?.total ?? null, apex, editors, requiredFields}),
      checklist: changeChecklist({automation: automationParts, references: references.value, editors, records: records.value}),
      retrievedAt: this.now()
    };
  }

  /** Components that reference the object (custom objects) or any of its custom fields. */
  async references(object, objectId, customFields, {signal = null} = {}) {
    const ids = [...(objectId && /^01I/.test(objectId) ? [objectId] : []), ...(customFields || []).map(field => field.Id).filter(Boolean)];
    if (!ids.length) {
      return {value: {groups: [], total: 0, fieldsChecked: 0},
        error: null,
        note: customFields ? "It has no custom fields, and Salesforce's dependency index does not list references to standard objects." : null};
    }
    return part(async () => {
      const rows = [];
      for (let start = 0; start < ids.length; start += ID_CHUNK) {
        const chunk = ids.slice(start, start + ID_CHUNK).map(id => `'${id}'`).join(", ");
        const response = await this.capabilities.queryTooling("SELECT MetadataComponentId, MetadataComponentName, MetadataComponentType, "
          + `RefMetadataComponentId, RefMetadataComponentName FROM MetadataComponentDependency WHERE RefMetadataComponentId IN (${chunk})`, {signal});
        rows.push(...(response?.records || []));
      }
      // A field of the object referencing another field of the same object is part of the object, not a dependent.
      const own = new Set(ids.map(id => id.slice(0, 15)));
      const outside = rows.filter(row => !own.has(String(row.MetadataComponentId || "").slice(0, 15)));
      const groups = objectReferenceGroups(outside);
      return {groups, total: groups.reduce((sum, group) => sum + group.count, 0), fieldsChecked: (customFields || []).length};
    });
  }

  /** Who can change it: the profiles and permission sets granting each object permission, and the active users holding Edit. */
  async access(object, {signal = null} = {}) {
    const [grants, editors, readers] = await Promise.all([
      part(async () => (await this.capabilities.query("SELECT ParentId, Parent.IsOwnedByProfile, PermissionsRead, PermissionsCreate, PermissionsEdit, "
        + `PermissionsDelete, PermissionsViewAllRecords, PermissionsModifyAllRecords FROM ObjectPermissions WHERE SobjectType = '${object}'`,
      {signal, allPages: true}))?.records || []),
      part(() => this._holders(object, "PermissionsEdit", signal)),
      part(() => this._holders(object, "PermissionsRead", signal))
    ]);
    const tally = key => {
      const rows = (grants.value || []).filter(row => row[key] === true);
      return {profiles: rows.filter(row => row.Parent?.IsOwnedByProfile === true).length,
        permissionSets: rows.filter(row => row.Parent?.IsOwnedByProfile !== true).length};
    };
    return {grants: grants.value ? Object.fromEntries([["read", "PermissionsRead"], ["create", "PermissionsCreate"], ["edit", "PermissionsEdit"],
      ["delete", "PermissionsDelete"], ["viewAll", "PermissionsViewAllRecords"], ["modifyAll", "PermissionsModifyAllRecords"]]
      .map(([name, key]) => [name, tally(key)])) : null,
    grantsError: grants.error,
    editors,
    readers,
    note: "Users with Modify All Data can also edit every record; record-level sharing still applies to the rest."};
  }

  async _holders(object, permission, signal) {
    const response = await this.capabilities.query("SELECT COUNT_DISTINCT(AssigneeId) n FROM PermissionSetAssignment WHERE Assignee.IsActive = true "
      + `AND PermissionSetId IN (SELECT ParentId FROM ObjectPermissions WHERE SobjectType = '${object}' AND ${permission} = true)`, {signal});
    const value = response?.records?.[0]?.n;
    if (!Number.isFinite(value)) throw new Error("Salesforce did not return the count of users.");
    return value;
  }

  /** How full each field is across all records: one COUNT query per 40 fields. */
  async fillRates(analysis, {signal = null, onProgress = null} = {}) {
    const batches = fillRateQueries(analysis.objectApiName, analysis.fields);
    const answers = [];
    for (const [index, batch] of batches.entries()) {
      onProgress?.({done: index, total: batches.length});
      const result = await part(async () => (await this.capabilities.query(batch.soql, {signal}))?.records?.[0] || null);
      answers.push({fields: batch.fields, row: result.value, error: result.error?.message || null});
    }
    onProgress?.({done: batches.length, total: batches.length});
    const rows = fillRates(analysis.fields, answers);
    const measured = rows.filter(row => row.percent != null);
    return {rows,
      measured: measured.length,
      empty: measured.filter(row => row.filled === 0).length,
      full: measured.filter(row => row.percent === 100).length,
      total: answers.find(answer => answer.row)?.row?.total ?? null,
      // Fields Salesforce cannot count (long text and the like); the record Id is not one people fill.
      skipped: analysis.fields.filter(field => field.name !== "Id").length - rows.length,
      evidence: "COUNT(field) across all records (aggregate SOQL)"};
  }
}
