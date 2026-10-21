/**
 * Who can run a flow, and what else runs on its object (Flow Intelligence's
 * Access & automation).
 *
 * Access: a flow that requires extra permission to run is opened to the
 * profiles and permission sets that list it (SetupEntityAccess); any other
 * flow runs for whoever has Run Flows (or Flow User), and a record-triggered
 * flow runs for whoever saves the record. Automation: the other record-
 * triggered flows, Apex triggers, workflow rules and validation rules on the
 * same object. Every part comes from Salesforce and fails on its own; nothing
 * is guessed. Import-pure: Salesforce access comes through the capabilities.
 */
import {ERROR_CATEGORIES} from "./errors.js";

const ID = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;
const API_NAME = /^[A-Za-z][A-Za-z0-9_]{0,79}$/;

function text(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function quoted(value) {
  return String(value).replaceAll("\\", "\\\\").replaceAll("'", "\\'");
}

async function part(work) {
  try {
    return {value: await work(), error: null};
  } catch (error) {
    if (error?.category === ERROR_CATEGORIES.CANCELLED) throw error;
    return {value: null, error: {message: error?.message || "Salesforce did not answer."}};
  }
}

/** How a flow runs, from its metadata: in whose context, and whether it needs extra permission to run. */
export function flowRunSettings(metadata = {}) {
  const mode = text(metadata?.runInMode);
  const restricted = typeof metadata?.isAdditionalPermissionRequiredToRun === "boolean" ? metadata.isAdditionalPermissionRequiredToRun : null;
  const runsAs = {
    SystemModeWithSharing: "System context with sharing: it sees records the running user can see",
    SystemModeWithoutSharing: "System context without sharing: it sees every record",
    DefaultMode: "Default: user or system context, depending on how the flow starts"
  }[mode || "DefaultMode"] || mode;
  return {mode: mode || "DefaultMode", runsAs, restricted};
}

/** The profiles and permission sets that list this flow (SetupEntityAccess), with their names. */
export async function flowAccessSources(capabilities, definitionId, {signal = null} = {}) {
  if (!ID.test(String(definitionId || ""))) return [];
  const rows = (await capabilities.getSetupEntityAccessForEntity(definitionId, {signal}))?.records || [];
  const ids = [...new Set(rows.map(row => row.ParentId).filter(id => ID.test(String(id || ""))))];
  if (!ids.length) return [];
  const sets = [];
  for (let offset = 0; offset < ids.length; offset += 200) {
    const batch = ids.slice(offset, offset + 200);
    const response = await capabilities.query("SELECT Id, Name, Label, IsOwnedByProfile, ProfileId, Profile.Name FROM PermissionSet "
      + `WHERE Id IN ('${batch.join("','")}')`, {signal});
    sets.push(...(response?.records || []));
  }
  return sets.map(set => (set.IsOwnedByProfile === true
    ? {id: set.Id, kind: "Profile", name: text(set.Profile?.Name) || text(set.Label) || set.Id, setupId: text(set.ProfileId)}
    : {id: set.Id, kind: "Permission set", name: text(set.Label) || text(set.Name) || set.Id, setupId: set.Id}))
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
}

/**
 * The automation that runs when records of this object change: record-triggered flows (matched by
 * the object's label, as FlowDefinitionView names it), Apex triggers, workflow rules, validation rules.
 */
export async function objectAutomation(capabilities, objectApiName, {signal = null} = {}) {
  if (!API_NAME.test(String(objectApiName || ""))) return null;
  const describe = await part(() => capabilities.describeObject(objectApiName, {signal}));
  const label = text(describe.value?.label) || objectApiName;
  const entity = await part(async () => (await capabilities.queryTooling(
    `SELECT DurableId FROM EntityDefinition WHERE QualifiedApiName = '${objectApiName}'`, {signal}))?.records?.[0]);
  const table = text(entity.value?.DurableId) || objectApiName;
  const [flows, triggers, workflowRules, validationRules] = await Promise.all([
    part(async () => ((await capabilities.query("SELECT DurableId, ApiName, Label, TriggerType, IsActive FROM FlowDefinitionView "
      + `WHERE TriggerObjectOrEventLabel = '${quoted(label)}' AND TriggerType != null ORDER BY Label`, {signal}))?.records || [])
      .map(row => ({id: row.DurableId, apiName: row.ApiName, label: text(row.Label) || row.ApiName, trigger: text(row.TriggerType), active: row.IsActive === true}))),
    part(async () => ((await capabilities.queryTooling(
      `SELECT Id, Name, Status FROM ApexTrigger WHERE TableEnumOrId = '${quoted(table)}' ORDER BY Name`, {signal}))?.records || [])
      .map(row => ({id: row.Id, name: row.Name, active: row.Status === "Active"}))),
    part(async () => ((await capabilities.queryTooling(
      `SELECT Id, Name FROM WorkflowRule WHERE TableEnumOrId = '${quoted(table)}' ORDER BY Name`, {signal}))?.records || [])
      .map(row => ({id: row.Id, name: row.Name}))),
    part(async () => ((await capabilities.queryTooling("SELECT Id, ValidationName, Active FROM ValidationRule "
      + `WHERE EntityDefinition.QualifiedApiName = '${objectApiName}' ORDER BY ValidationName`, {signal}))?.records || [])
      .map(row => ({id: row.Id, name: row.ValidationName, active: row.Active === true})))
  ]);
  return {object: objectApiName, label, flows, triggers, workflowRules, validationRules};
}
