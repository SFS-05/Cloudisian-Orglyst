/**
 * "This Page": intelligence about whatever the user has open in Salesforce.
 *
 * detectPageContext() reads the Salesforce URL (pure, no requests). The
 * service then builds a small, bounded summary for that kind of page by
 * reusing the shared engines (User Access 360, Flow Intelligence, the
 * capability layer). Every summary is evidence from Salesforce itself; the
 * running user's own access comes from Salesforce's verdicts (describe flags,
 * UserRecordAccess), never from a guess.
 */
import {ERROR_CATEGORIES, SalesforceError} from "./errors.js";
import {parseFlowMetadata, analyzeFlow} from "./flow-intelligence-service.js";
import {SUMMARY_PERMISSION_KEYS} from "./user-access-service.js";
import {PAGE_KINDS} from "./page-context.js";

export {PAGE_KINDS, detectPageContext} from "./page-context.js";

const ID = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;
const API_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const CUSTOM_OBJECT_PREFIX = "01I";
const CUSTOM_FIELD_PREFIX = "00N";
const OWNED_OBJECTS = Object.freeze(["Account", "Opportunity", "Case", "Lead"]);
const RECENT_LOGINS = 5;
const FORMULA_PREVIEW = 240;

/** Field types grouped the way people talk about them (describe "type" values). */
const FIELD_GROUPS = new Map([
  ["Text", ["string", "textarea", "email", "phone", "url", "encryptedstring"]],
  ["Number", ["double", "int", "long", "currency", "percent"]],
  ["Picklist", ["picklist", "multipicklist", "combobox"]],
  ["Lookup", ["reference"]],
  ["Date & time", ["date", "datetime", "time"]],
  ["Checkbox", ["boolean"]]
].flatMap(([group, types]) => types.map(type => [type, group])));

/** How many fields of each kind an object has, largest first. */
function fieldMix(fields) {
  const counts = new Map();
  for (const field of fields) {
    const group = FIELD_GROUPS.get(field.type) || "Other";
    counts.set(group, (counts.get(group) || 0) + 1);
  }
  return [...counts.entries()].map(([group, count]) => ({group, count})).sort((a, b) => b.count - a.count || a.group.localeCompare(b.group));
}

function text(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function failure(error) {
  return {category: error?.category || ERROR_CATEGORIES.UNKNOWN, message: error?.message || "Salesforce did not return this."};
}

/** Run a loader; a failure becomes {error} on that part only, never the whole card. */
async function part(loader) {
  try {
    return {value: await loader(), error: null};
  } catch (error) {
    if (error?.category === ERROR_CATEGORIES.CANCELLED) throw error;
    return {value: null, error: failure(error)};
  }
}

export class PageContextService {
  constructor({capabilities, userAccess, orgId = null, now = () => Date.now()} = {}) {
    if (!capabilities) throw new TypeError("PageContextService requires shared capabilities");
    this.capabilities = capabilities;
    this.userAccess = userAccess;
    this.orgId = orgId;
    this.now = now;
    this.me = null;
  }

  /** The running user (from Salesforce's userinfo endpoint). */
  async whoAmI({signal = null} = {}) {
    if (this.me) return this.me;
    const info = await this.capabilities.rest("/services/oauth2/userinfo", {method: "GET", signal});
    const id = text(info?.user_id);
    if (!id || !ID.test(id)) throw new SalesforceError(ERROR_CATEGORIES.MALFORMED_RESPONSE, "Salesforce did not say who you are.");
    this.me = {id, orgId: text(info.organization_id), name: text(info.name), username: text(info.preferred_username)};
    return this.me;
  }

  /** You, for the popup's My profile: name, username, role, manager and last login (one User query). */
  async myProfile({signal = null} = {}) {
    const me = await this.whoAmI({signal});
    const identity = await this.userAccess.loadIdentity(me.id, {signal});
    return {me, identity, retrievedAt: this.now()};
  }

  /** Summary for a detected context. */
  summarize(context, options = {}) {
    switch (context?.kind) {
      case PAGE_KINDS.RECORD: return this.recordSummary(context, options);
      case PAGE_KINDS.USER: return this.userSummary(context.userId, options);
      case PAGE_KINDS.FLOW: return this.flowSummary(context, options);
      case PAGE_KINDS.OBJECT: return this.objectSummary(context, options);
      case PAGE_KINDS.FIELD: return this.fieldSummary(context, options);
      case PAGE_KINDS.PERMISSION_SET: return this.permissionSetSummary(context.permissionSetId, options);
      case PAGE_KINDS.PROFILE: return this.profileSummary(context.profileId, options);
      default: return this.myDashboard(options);
    }
  }

  // --- objects ---------------------------------------------------------------------

  /** API name from an Object Manager path segment (a name, or a custom object Id). */
  async resolveObject(objectRef, {signal = null} = {}) {
    if (!objectRef) return null;
    if (ID.test(objectRef) && objectRef.startsWith(CUSTOM_OBJECT_PREFIX)) {
      const record = (await this.capabilities.queryTooling(
        `SELECT DeveloperName, NamespacePrefix FROM CustomObject WHERE Id = '${objectRef}'`, {signal}))?.records?.[0];
      if (!record?.DeveloperName) return null;
      return `${record.NamespacePrefix ? `${record.NamespacePrefix}__` : ""}${record.DeveloperName}__c`;
    }
    return API_NAME.test(objectRef) ? objectRef : null;
  }

  async _objectFromRecordId(recordId, hint, signal) {
    if (hint) return hint;
    const global = await this.capabilities.describeGlobal({signal});
    return (global?.sobjects || []).find(item => item.keyPrefix && recordId.startsWith(item.keyPrefix))?.name || null;
  }

  /** Flows and Apex triggers that run when records of this object change. */
  async automation(objectApiName, label, {signal = null} = {}) {
    const safeLabel = String(label || objectApiName).replaceAll("\\", "\\\\").replaceAll("'", "\\'");
    const [flows, triggers] = await Promise.all([
      part(async () => (await this.capabilities.query("SELECT DurableId, ApiName, Label, TriggerType, ProcessType, IsActive, "
        + `ActiveVersionId, LatestVersionId FROM FlowDefinitionView WHERE TriggerObjectOrEventLabel = '${safeLabel}' `
        + "AND TriggerType != null ORDER BY Label", {signal}))?.records || []),
      part(async () => {
        const entity = (await this.capabilities.queryTooling(
          `SELECT DurableId FROM EntityDefinition WHERE QualifiedApiName = '${objectApiName}'`, {signal}))?.records?.[0];
        const table = text(entity?.DurableId) || objectApiName;
        return (await this.capabilities.queryTooling(
          `SELECT Id, Name, Status, NamespacePrefix FROM ApexTrigger WHERE TableEnumOrId = '${table.replaceAll("'", "\\'")}' ORDER BY Name`,
          {signal}))?.records || [];
      })
    ]);
    return {
      flows: flows.value ? flows.value.map(row => ({id: row.DurableId,
        apiName: row.ApiName,
        label: row.Label,
        trigger: row.TriggerType,
        active: row.IsActive === true,
        versionId: row.ActiveVersionId || row.LatestVersionId})) : null,
      flowsError: flows.error,
      triggers: triggers.value ? triggers.value.map(row => ({id: row.Id,
        name: row.Name,
        active: row.Status === "Active",
        namespace: text(row.NamespacePrefix)})) : null,
      triggersError: triggers.error,
      note: "Record-triggered flows are matched by the object's label."
    };
  }

  async objectSummary(context, {signal = null} = {}) {
    const objectApiName = await this.resolveObject(context.objectRef, {signal});
    if (!objectApiName) throw new SalesforceError(ERROR_CATEGORIES.MALFORMED_RESPONSE, "This object could not be identified.");
    const describe = await this.capabilities.describeObject(objectApiName, {signal});
    const [count, automation] = await Promise.all([
      part(async () => (await this.capabilities.rest(
        `/services/data/v${this.capabilities.apiVersion}/limits/recordCount?sObjects=${encodeURIComponent(objectApiName)}`,
        {method: "GET", signal}))?.sObjects?.find(item => item.name === objectApiName)?.count ?? 0),
      part(() => this.automation(objectApiName, describe?.label, {signal}))
    ]);
    const fields = describe?.fields || [];
    const recordTypes = (describe?.recordTypeInfos || []).filter(item => item.master !== true && item.active !== false);
    return {kind: PAGE_KINDS.OBJECT,
      objectApiName,
      label: text(describe?.label) || objectApiName,
      custom: describe?.custom === true,
      keyPrefix: text(describe?.keyPrefix),
      fieldMix: fieldMix(fields),
      requiredFieldCount: fields.filter(field => field.nillable === false && field.createable === true && field.defaultedOnCreate !== true).length,
      formulaFieldCount: fields.filter(field => field.calculatedFormula).length,
      lookupCount: fields.filter(field => field.type === "reference").length,
      childRelationshipCount: (describe?.childRelationships || []).filter(item => item.relationshipName).length,
      recordTypeCount: recordTypes.length,
      // describe reports the running user's own object access.
      yourAccess: {read: describe?.queryable === true,
        create: describe?.createable === true,
        edit: describe?.updateable === true,
        delete: describe?.deletable === true},
      fieldCount: fields.length,
      customFieldCount: fields.filter(field => field.custom).length,
      recordCount: count.value,
      recordCountError: count.error,
      automation: automation.value,
      automationError: automation.error,
      retrievedAt: this.now(),
      evidence: "Object describe (your access) + record count + FlowDefinitionView + ApexTrigger"};
  }

  async fieldSummary(context, {signal = null} = {}) {
    const objectApiName = await this.resolveObject(context.objectRef, {signal});
    if (!objectApiName) throw new SalesforceError(ERROR_CATEGORIES.MALFORMED_RESPONSE, "This object could not be identified.");
    let fieldName = context.fieldRef;
    if (ID.test(fieldName) && fieldName.startsWith(CUSTOM_FIELD_PREFIX)) {
      const record = (await this.capabilities.queryTooling(
        `SELECT DeveloperName, NamespacePrefix FROM CustomField WHERE Id = '${fieldName}'`, {signal}))?.records?.[0];
      fieldName = record?.DeveloperName
        ? `${record.NamespacePrefix ? `${record.NamespacePrefix}__` : ""}${record.DeveloperName}__c` : null;
    }
    if (!fieldName || !API_NAME.test(fieldName)) {
      throw new SalesforceError(ERROR_CATEGORIES.MALFORMED_RESPONSE, "This field could not be identified.");
    }
    const describe = await this.capabilities.describeObject(objectApiName, {signal});
    const field = (describe?.fields || []).find(item => item.name.toLowerCase() === fieldName.toLowerCase()) || null;
    return {kind: PAGE_KINDS.FIELD,
      objectApiName,
      objectLabel: text(describe?.label) || objectApiName,
      fieldApiName: field?.name || fieldName,
      label: text(field?.label) || fieldName,
      type: text(field?.type),
      // A field missing from your describe is hidden from you by field-level security.
      yourAccess: field ? {read: true, edit: field.updateable === true} : {read: false, edit: false},
      visible: Boolean(field),
      required: field ? field.nillable === false && field.createable === true && field.defaultedOnCreate !== true : null,
      formula: field ? Boolean(field.calculatedFormula) : null,
      formulaText: field?.calculatedFormula ? String(field.calculatedFormula).slice(0, FORMULA_PREVIEW) : null,
      formulaTruncated: Boolean(field?.calculatedFormula && String(field.calculatedFormula).length > FORMULA_PREVIEW),
      permissionControlled: field ? field.permissionable !== false : null,
      custom: field ? field.custom === true : null,
      length: field?.length || null,
      precision: field?.precision || null,
      scale: field?.scale ?? null,
      referenceTo: field?.referenceTo?.length ? field.referenceTo : null,
      picklistValues: field?.picklistValues ? field.picklistValues.filter(item => item.active !== false).length : null,
      defaultValue: field?.defaultValue == null || typeof field.defaultValue === "object" ? null : String(field.defaultValue),
      helpText: text(field?.inlineHelpText),
      unique: field ? field.unique === true : null,
      externalId: field ? field.externalId === true : null,
      encrypted: field ? field.encrypted === true : null,
      retrievedAt: this.now(),
      evidence: "Object describe for the running user"};
  }

  // --- records ------------------------------------------------------------------------

  async _lightCore(userId, signal) {
    const [identity, groups, elevated] = await Promise.all([
      this.capabilities.getUserIdentity(userId, {signal}).then(result => result?.records?.[0] || {}),
      part(async () => (await this.capabilities.getUserGroupMemberships(userId, {signal}))?.records || []),
      part(async () => (await this.capabilities.query("SELECT PermissionSet.Label, PermissionSet.Name, "
        + "PermissionSet.PermissionsViewAllData, PermissionSet.PermissionsModifyAllData FROM PermissionSetAssignment "
        + `WHERE AssigneeId = '${userId}' AND (PermissionSet.PermissionsViewAllData = true `
        + "OR PermissionSet.PermissionsModifyAllData = true)", {signal}))?.records || [])
    ]);
    const grant = field => {
      const rows = (elevated.value || []).filter(row => row.PermissionSet?.[field] === true);
      return {state: rows.length ? "Granted" : (elevated.error ? "Unknown" : "Not Detected"),
        granted: rows.length > 0,
        sources: rows.map(row => ({kind: "Permission source", label: text(row.PermissionSet?.Label) || text(row.PermissionSet?.Name)}))};
    };
    return {identity: {id: userId, name: text(identity.Name) || userId, roleId: text(identity.UserRoleId)},
      groups: (groups.value || []).map(row => ({id: row.GroupId, name: text(row.Group?.Name) || row.GroupId, type: text(row.Group?.Type)})),
      systemPermissions: {ViewAllData: grant("PermissionsViewAllData"), ModifyAllData: grant("PermissionsModifyAllData")},
      systemDefinitions: {ViewAllData: {label: "View All Data"}, ModifyAllData: {label: "Modify All Data"}}};
  }

  async recordSummary(context, {signal = null} = {}) {
    const me = await this.whoAmI({signal});
    const objectApiName = await this._objectFromRecordId(context.recordId, context.objectApiName, signal);
    if (!objectApiName) throw new SalesforceError(ERROR_CATEGORIES.MALFORMED_RESPONSE, "This record's object could not be identified.");
    const describe = await this.capabilities.describeObject(objectApiName, {signal});
    const fields = new Map((describe?.fields || []).map(field => [field.name, field]));
    const nameField = (describe?.fields || []).find(field => field.nameField)?.name || null;
    const select = ["Id", nameField, fields.has("OwnerId") ? "OwnerId" : null,
      fields.get("OwnerId")?.relationshipName ? `${fields.get("OwnerId").relationshipName}.Name` : null,
      fields.has("RecordTypeId") ? "RecordType.Name" : null,
      fields.has("LastModifiedDate") ? "LastModifiedDate" : null, fields.has("LastModifiedById") ? "LastModifiedBy.Name" : null,
      fields.has("CreatedDate") ? "CreatedDate" : null, fields.has("CreatedById") ? "CreatedBy.Name" : null]
      .filter((value, index, all) => value && all.indexOf(value) === index);
    const [record, core] = await Promise.all([
      part(async () => (await this.capabilities.query(
        `SELECT ${select.join(", ")} FROM ${objectApiName} WHERE Id = '${context.recordId}' LIMIT 1`, {signal}))?.records?.[0] || null),
      this._lightCore(me.id, signal)
    ]);
    const access = await part(() => this.userAccess.explainRecordAccess(core, context.recordId, null, {signal, objectApiName}));
    const automation = await part(() => this.automation(objectApiName, describe?.label, {signal}));
    const row = record.value || {};
    return {kind: PAGE_KINDS.RECORD,
      recordId: context.recordId,
      objectApiName,
      objectLabel: text(describe?.label) || objectApiName,
      name: nameField ? text(row[nameField]) : null,
      owner: text(row.Owner?.Name),
      ownerId: text(row.OwnerId),
      youOwnIt: text(row.OwnerId)?.slice(0, 15) === me.id.slice(0, 15),
      recordType: text(row.RecordType?.Name),
      lastModified: text(row.LastModifiedDate),
      lastModifiedBy: text(row.LastModifiedBy?.Name),
      created: text(row.CreatedDate),
      createdBy: text(row.CreatedBy?.Name),
      recordError: record.error,
      yourAccess: access.value,
      yourAccessError: access.error,
      automation: automation.value,
      automationError: automation.error,
      me,
      retrievedAt: this.now(),
      evidence: "Record + UserRecordAccess (Salesforce's verdict for you) + share rows + FlowDefinitionView + ApexTrigger"};
  }

  // --- flows --------------------------------------------------------------------------

  async flowSummary(context, {signal = null} = {}) {
    let definitionId = context.flowDefinitionId || null;
    let versionId = context.flowVersionId || null;
    if (!versionId && definitionId) {
      const definition = (await this.capabilities.query("SELECT DurableId, ActiveVersionId, LatestVersionId FROM FlowDefinitionView "
        + `WHERE DurableId = '${definitionId}'`, {signal}))?.records?.[0];
      versionId = text(definition?.ActiveVersionId) || text(definition?.LatestVersionId);
    }
    if (!versionId) throw new SalesforceError(ERROR_CATEGORIES.MALFORMED_RESPONSE, "This flow has no version to read.");
    const version = await this.capabilities.getFlowVersion(versionId, {signal});
    if (!version) throw new SalesforceError(ERROR_CATEGORIES.MALFORMED_RESPONSE, "Salesforce did not return this flow.");
    definitionId = definitionId || text(version.DefinitionId);
    const metadata = version.Metadata || {};
    let findings = [];
    let analysisError = null;
    try {
      const model = parseFlowMetadata({flowVersion: version,
        definition: {DurableId: definitionId,
          ApiName: version.Definition?.DeveloperName,
          Label: version.MasterLabel},
        orgId: this.orgId});
      findings = analyzeFlow(model).findings || [];
    } catch (error) {
      analysisError = failure(error);
    }
    const access = definitionId ? await part(async () => (await this.capabilities.getSetupEntityAccessForEntity(definitionId, {signal}))
      ?.records?.length ?? 0) : {value: null, error: null};
    const order = {high: 0, medium: 1, low: 2, unknown: 3};
    const severityCounts = {high: 0, medium: 0, low: 0};
    for (const finding of findings) if (finding.severity in severityCounts) severityCounts[finding.severity] += 1;
    return {kind: PAGE_KINDS.FLOW,
      severityCounts,
      flowVersionId: versionId,
      flowDefinitionId: definitionId,
      label: text(version.MasterLabel) || text(metadata.label) || text(version.Definition?.DeveloperName),
      apiName: text(version.Definition?.DeveloperName),
      status: text(version.Status),
      version: version.VersionNumber ?? null,
      type: text(version.ProcessType) || text(metadata.processType),
      triggerObject: text(metadata.start?.object),
      triggerType: text(metadata.start?.triggerType),
      runInMode: text(metadata.runInMode) || "DefaultMode",
      restricted: typeof metadata.isAdditionalPermissionRequiredToRun === "boolean" ? metadata.isAdditionalPermissionRequiredToRun : null,
      explicitAccessSources: access.value,
      explicitAccessError: access.error,
      findings: findings.slice().sort((a, b) => (order[a.severity] ?? 9) - (order[b.severity] ?? 9)),
      analysisError,
      retrievedAt: this.now(),
      evidence: "Flow version metadata (Tooling API) + local Flow Intelligence analysis + SetupEntityAccess"};
  }

  // --- users and permission sets ------------------------------------------------------

  async userSummary(userId, {signal = null, forceRefresh = false} = {}) {
    // Only the permissions the summary shows (high-impact and access areas), not all ~450.
    const core = await this.userAccess.loadCore(userId, {signal,
      forceRefresh,
      permissionKeys: SUMMARY_PERMISSION_KEYS});
    const kinds = kind => core.sources.filter(source => source.kind === kind).length;
    return {kind: PAGE_KINDS.USER,
      userId,
      identity: core.identity,
      permissionSets: kinds("Permission Set"),
      permissionSetGroups: kinds("Permission Set Group"),
      licenses: core.licenses.length,
      groups: core.groups.length,
      highImpact: core.risk.items.map(item => ({label: item.label, category: item.category, sources: item.sources})),
      areas: core.risk.areas.map(area => ({area: area.area, level: area.level})),
      coverage: core.coverage,
      retrievedAt: core.retrievedAt,
      evidence: "User + permission assignments + high-impact system permissions (User Access 360 engine)"};
  }

  async permissionSetSummary(permissionSetId, {signal = null} = {}) {
    const impact = await this.userAccess.permissionSetImpact(permissionSetId, {signal});
    return {kind: PAGE_KINDS.PERMISSION_SET,
      permissionSetId,
      label: impact.label,
      apiName: impact.apiName,
      isProfile: impact.isProfile,
      systemPermissions: impact.systemPermissions.length,
      highImpact: impact.systemPermissions.filter(item => item.highImpact).map(item => item.label),
      objects: impact.objects.length,
      users: impact.users.length,
      activeUsers: impact.users.filter(user => user.active === true).length,
      viaGroups: impact.users.filter(user => user.viaGroup).length,
      retrievedAt: this.now(),
      evidence: "PermissionSet + PermissionSetAssignment + ObjectPermissions"};
  }

  async profileSummary(profileId, {signal = null} = {}) {
    const record = (await this.capabilities.query(`SELECT Id FROM PermissionSet WHERE ProfileId = '${profileId}' LIMIT 1`, {signal}))
      ?.records?.[0];
    if (!record?.Id) throw new SalesforceError(ERROR_CATEGORIES.MALFORMED_RESPONSE, "This profile's permissions are not visible to you.");
    const summary = await this.permissionSetSummary(record.Id, {signal});
    return {...summary, kind: PAGE_KINDS.PROFILE, profileId};
  }

  /** "You": the running user's own access dashboard. */
  async myDashboard({signal = null, forceRefresh = false} = {}) {
    const me = await this.whoAmI({signal});
    const summary = await this.userSummary(me.id, {signal, forceRefresh});
    const [owned, logins] = await Promise.all([
      Promise.all(OWNED_OBJECTS.map(async name => {
        const result = await part(async () => (await this.capabilities.countUserRecords(name, "owned", me.id, {signal}))?.totalSize);
        return {object: name, owned: Number.isFinite(result.value) ? result.value : null, error: result.error};
      })),
      // Your own recent sign-ins (LoginHistory): when, how and whether they succeeded.
      part(async () => ((await this.capabilities.getLoginHistory(me.id, {limit: RECENT_LOGINS, signal}))?.records || [])
        .map(record => ({time: text(record.LoginTime),
          status: text(record.Status),
          type: text(record.LoginType),
          application: text(record.Application),
          browser: text(record.Browser)})))
    ]);
    return {...summary, kind: PAGE_KINDS.HOME, me, owned, logins: logins.value, loginsError: logins.error};
  }
}
