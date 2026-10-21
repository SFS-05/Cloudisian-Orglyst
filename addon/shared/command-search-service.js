/**
 * Command's Salesforce-backed search: records, users, objects, fields, flows,
 * Apex, permissions and metadata, one group at a time.
 *
 * Every group reuses the shared capability layer (the same escaped searches
 * the intelligence features use) and reports as soon as it arrives, so a slow
 * or forbidden source never holds the others back. A failed group says why;
 * it never becomes an empty "no results".
 */
import {ERROR_CATEGORIES} from "./errors.js";
import {RESULT_GROUPS, contextSubjects, extensionLink, salesforceLink, isQuestion} from "./command-catalog.js";

const SALESFORCE_ID = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;
const API_NAME = /^[A-Za-z][A-Za-z0-9_]{0,79}$/;
const QUALIFIED = /^([A-Za-z][A-Za-z0-9_]{0,79})\.([A-Za-z0-9_]{0,80})$/;
/** Objects searched by name, and the fields that name their records. */
const RECORD_OBJECTS = Object.freeze([["Account", "Name"], ["Contact", "Name"], ["Opportunity", "Name"], ["Lead", "Name"],
  ["Case", "CaseNumber, Subject"]]);
const FIELD_WORDS = /^(?:fields?|columns?)$/i;
const AUTOMATION_WORDS = /^(?:flows?|automations?|triggers?|process(?:es)?)$/i;
export const REMOTE_MIN_LENGTH = 3;

function text(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function escapeLike(value) {
  return value.replaceAll("\\", "\\\\").replaceAll("'", "\\'").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

/** SOSL reserved characters are escaped; the term is then a prefix search. */
export function soslTerm(value) {
  const escaped = String(value).trim().slice(0, 100).replace(/[?&|!{}[\]()^~*:\\"'+-]/g, character => `\\${character}`);
  return escaped.length >= 2 ? `${escaped}*` : null;
}

function rank(label, term) {
  const name = String(label || "").toLowerCase();
  if (name === term) return 0;
  if (name.startsWith(term)) return 1;
  return name.includes(term) ? 2 : 3;
}

export class CommandSearchService {
  constructor({capabilities, host = null, pageService = null} = {}) {
    if (!capabilities) throw new TypeError("CommandSearchService requires shared capabilities");
    this.capabilities = capabilities;
    this.host = host;
    this.pageService = pageService;
  }

  /** The groups a term is searched in, each with its loader. */
  plan(term, context = null) {
    const value = term.trim();
    const lower = value.toLowerCase();
    const {objectApiName} = contextSubjects(context);
    const groups = [];
    if (SALESFORCE_ID.test(value)) return [[RESULT_GROUPS.RECORDS, signal => this.recordById(value, signal)]];
    if (objectApiName && FIELD_WORDS.test(lower)) groups.push([RESULT_GROUPS.FIELDS, signal => this.fieldsOf(objectApiName, "", signal)]);
    if (objectApiName && AUTOMATION_WORDS.test(lower)) groups.push([RESULT_GROUPS.FLOWS, signal => this.automationOn(objectApiName, signal)]);
    const qualified = value.match(QUALIFIED);
    if (qualified) {
      groups.push([RESULT_GROUPS.FIELDS, signal => this.fieldsOf(qualified[1], qualified[2], signal)]);
      return groups;
    }
    groups.push([RESULT_GROUPS.OBJECTS, signal => this.objects(lower, signal)]);
    if (value.length < REMOTE_MIN_LENGTH || isQuestion(value)) return groups;
    if (objectApiName && !FIELD_WORDS.test(lower) && API_NAME.test(value)) {
      groups.push([RESULT_GROUPS.FIELDS, signal => this.fieldsOf(objectApiName, value, signal)]);
    }
    groups.push([RESULT_GROUPS.RECORDS, signal => this.records(value, context, signal)]);
    groups.push([RESULT_GROUPS.USERS, signal => this.users(value, signal)]);
    if (!AUTOMATION_WORDS.test(lower)) groups.push([RESULT_GROUPS.FLOWS, signal => this.flows(value, signal)]);
    groups.push([RESULT_GROUPS.APEX, signal => this.apex(value, signal)]);
    groups.push([RESULT_GROUPS.PERMISSIONS, signal => this.permissions(value, signal)]);
    groups.push([RESULT_GROUPS.METADATA, signal => this.metadata(value, signal)]);
    return groups;
  }

  /**
   * Searches every planned group at once. onGroup(group, {items, error}) is
   * called as each one arrives; the promise resolves when all are done.
   */
  search(term, {context = null, signal = null, onGroup = null} = {}) {
    return Promise.all(this.plan(String(term || ""), context).map(async ([group, loader]) => {
      try {
        const items = await loader(signal);
        if (signal?.aborted) return {group, items: [], error: null};
        onGroup?.(group, {items, error: null});
        return {group, items, error: null};
      } catch (error) {
        if (error?.category === ERROR_CATEGORIES.CANCELLED || signal?.aborted) return {group, items: [], error: null};
        const failure = {category: error?.category || ERROR_CATEGORIES.UNKNOWN, message: error?.message || "Salesforce did not answer."};
        onGroup?.(group, {items: [], error: failure});
        return {group, items: [], error: failure};
      }
    }));
  }

  async _global(signal) {
    return (await this.capabilities.describeGlobal({signal}))?.sobjects || [];
  }

  async objects(term, signal) {
    const sobjects = await this._global(signal);
    return sobjects
      .filter(item => item.name && (item.name.toLowerCase().includes(term) || String(item.label || "").toLowerCase().includes(term)))
      .sort((left, right) => Math.min(rank(left.name, term), rank(left.label, term)) - Math.min(rank(right.name, term), rank(right.label, term))
        || String(left.label).localeCompare(String(right.label)))
      .slice(0, 5)
      .map(item => ({key: `object:${item.name}`,
        group: RESULT_GROUPS.OBJECTS,
        label: item.label || item.name,
        detail: `${item.name}${item.custom ? " · custom" : ""}`,
        href: extensionLink("inspect", {objectType: item.name}, this.host),
        explore: {type: "CustomObject", q: item.name},
        alt: [{label: "Impact", action: {type: "object-analysis", objectApiName: item.name}},
          {label: "Tools", action: {type: "tool", kind: "sobject", objectApiName: item.name}},
          {label: "Access", href: extensionLink("permission-analysis", {mode: "object", subject: item.name}, this.host)}]}));
  }

  async fieldsOf(objectApiName, fieldTerm, signal) {
    const describe = await this.capabilities.describeObject(objectApiName, {signal});
    const term = String(fieldTerm || "").toLowerCase();
    return (describe?.fields || [])
      .filter(field => !term || field.name.toLowerCase().includes(term) || String(field.label || "").toLowerCase().includes(term))
      .sort((left, right) => (term ? rank(left.name, term) - rank(right.name, term) : 0) || String(left.label).localeCompare(String(right.label)))
      .slice(0, 8)
      .map(field => {
        const qualified = `${describe.name || objectApiName}.${field.name}`;
        return {key: `field:${qualified}`,
          group: RESULT_GROUPS.FIELDS,
          label: qualified,
          detail: `${field.label || field.name} · ${field.type}${field.permissionable === true && field.updateable === false ? " · read-only for you" : ""}`,
          href: extensionLink("metadata-360", {type: "CustomField", q: qualified}, this.host),
          explore: {type: "CustomField", q: qualified},
          alt: {label: "Who can edit", href: extensionLink("permission-analysis", {mode: "field", subject: qualified}, this.host)}};
      });
  }

  async automationOn(objectApiName, signal) {
    if (!this.pageService) return [];
    const describe = await this.capabilities.describeObject(objectApiName, {signal});
    const automation = await this.pageService.automation(objectApiName, describe?.label, {signal});
    const flows = (automation.flows || []).map(flow => ({key: `flow:${flow.id}`,
      group: RESULT_GROUPS.FLOWS,
      label: flow.label,
      detail: `${flow.trigger || "Flow"} on ${objectApiName}${flow.active ? "" : " · inactive"}`,
      href: extensionLink("flow-intelligence", {flowId: flow.versionId, flowDefId: flow.id}, this.host),
      explore: {type: "Flow", q: flow.id}}));
    const triggers = (automation.triggers || []).map(trigger => ({key: `trigger:${trigger.id}`,
      group: RESULT_GROUPS.FLOWS,
      label: trigger.name,
      detail: `Apex trigger on ${objectApiName}${trigger.active ? "" : " · inactive"}`,
      href: extensionLink("metadata-360", {type: "ApexTrigger", q: trigger.id}, this.host),
      explore: {type: "ApexTrigger", q: trigger.id}}));
    return [...flows, ...triggers].slice(0, 8);
  }

  async recordById(id, signal) {
    const sobject = (await this._global(signal)).find(item => item.keyPrefix && id.startsWith(item.keyPrefix));
    if (!sobject) return [];
    if (sobject.name === "User") {
      return [{key: `user:${id}`,
        group: RESULT_GROUPS.USERS,
        label: id,
        detail: "User · open User Access 360",
        href: extensionLink("permission-analysis", {user: id}, this.host),
        explore: {type: "User", q: id}}];
    }
    return [{key: `record:${id}`,
      group: RESULT_GROUPS.RECORDS,
      label: id,
      detail: `${sobject.label || sobject.name} record`,
      href: salesforceLink(this.host, `/${id}`),
      external: true,
      alt: [{label: "Record 360", action: {type: "record360", recordId: id, objectApiName: sobject.name}},
        {label: "Preview", action: {type: "preview", recordId: id, objectApiName: sobject.name}},
        {label: "Tools", action: {type: "tool", kind: "sobject", recordId: id, objectApiName: sobject.name}},
        {label: "All data", href: extensionLink("inspect", {objectType: sobject.name, recordId: id}, this.host)}]}];
  }

  async records(term, context, signal) {
    const search = soslTerm(term);
    if (!search) return [];
    const searchable = new Set((await this._global(signal)).filter(item => item.searchable).map(item => item.name));
    const {objectApiName} = contextSubjects(context);
    const targets = RECORD_OBJECTS.filter(([name]) => searchable.has(name));
    if (objectApiName && /__c$/.test(objectApiName) && searchable.has(objectApiName)) targets.unshift([objectApiName, "Name"]);
    if (!targets.length) return [];
    const returning = targets.map(([name, fields]) => `${name}(Id, ${fields} LIMIT 3)`).join(", ");
    const sosl = `FIND {${search}} IN NAME FIELDS RETURNING ${returning} LIMIT 12`;
    const response = await this.capabilities.rest(`/services/data/v${this.capabilities.apiVersion}/search/?q=${encodeURIComponent(sosl)}`,
      {method: "GET", signal});
    return (response?.searchRecords || []).map(record => {
      const type = record.attributes?.type || "Record";
      const name = text(record.Name) || text(record.CaseNumber) || record.Id;
      return {key: `record:${record.Id}`,
        group: RESULT_GROUPS.RECORDS,
        label: name,
        detail: `${type}${text(record.Subject) ? ` · ${record.Subject}` : ""}`,
        href: salesforceLink(this.host, `/${record.Id}`),
        external: true,
        alt: [{label: "Record 360", action: {type: "record360", recordId: record.Id, objectApiName: type}},
          {label: "Preview", action: {type: "preview", recordId: record.Id, objectApiName: type}},
          {label: "Tools", action: {type: "tool", kind: "sobject", recordId: record.Id, objectApiName: type}},
          {label: "All data", href: extensionLink("inspect", {objectType: type, recordId: record.Id}, this.host)}]};
    }).slice(0, 6);
  }

  async users(term, signal) {
    const response = await this.capabilities.searchUsers(term, {limit: 5, signal});
    return (response?.records || []).map(user => ({key: `user:${user.Id}`,
      group: RESULT_GROUPS.USERS,
      label: user.Name || user.Username,
      detail: `${user.Username || ""}${user.Profile?.Name ? ` · ${user.Profile.Name}` : ""}${user.IsActive === false ? " · inactive" : ""}`,
      href: extensionLink("permission-analysis", {user: user.Id}, this.host),
      explore: {type: "User", q: user.Id},
      // Tools: the user box (Login as, reset password, debug logs, language, Setup).
      alt: [{label: "Tools", action: {type: "tool", kind: "users", userId: user.Id}},
        {label: "Setup",
          href: salesforceLink(this.host, `/lightning/setup/ManageUsers/page?address=${encodeURIComponent(`/${user.Id}?noredirect=1`)}`),
          external: true}]}));
  }

  async flows(term, signal) {
    const response = await this.capabilities.searchMetadataComponents("Flow", term, {limit: 5, signal});
    return (response?.records || []).map(flow => ({key: `flow:${flow.DurableId}`,
      group: RESULT_GROUPS.FLOWS,
      label: flow.Label || flow.ApiName,
      detail: `${flow.ApiName}${flow.ProcessType ? ` · ${flow.ProcessType}` : ""}${flow.IsActive === false ? " · inactive" : ""}`,
      href: extensionLink("flow-intelligence", {flowId: flow.ActiveVersionId || flow.LatestVersionId, flowDefId: flow.DurableId}, this.host),
      explore: {type: "Flow", q: flow.DurableId}}));
  }

  async apex(term, signal) {
    const [classes, triggers] = await Promise.all([
      this.capabilities.searchMetadataComponents("ApexClass", term, {limit: 4, signal}),
      this.capabilities.searchMetadataComponents("ApexTrigger", term, {limit: 3, signal})
    ]);
    const entry = (record, type, setupPage) => ({key: `${type}:${record.Id}`,
      group: RESULT_GROUPS.APEX,
      label: record.NamespacePrefix ? `${record.NamespacePrefix}__${record.Name}` : record.Name,
      detail: type === "ApexTrigger" ? `Apex trigger${record.TableEnumOrId ? ` on ${record.TableEnumOrId}` : ""}` : "Apex class",
      href: extensionLink("metadata-360", {type, q: record.Id}, this.host),
      explore: {type, q: record.Id},
      alt: {label: "Open in Setup",
        href: salesforceLink(this.host, `/lightning/setup/${setupPage}/page?address=${encodeURIComponent(`/${record.Id}`)}`),
        external: true}});
    return [...(classes?.records || []).map(record => entry(record, "ApexClass", "ApexClasses")),
      ...(triggers?.records || []).map(record => entry(record, "ApexTrigger", "ApexTriggers"))];
  }

  async permissions(term, signal) {
    const like = `'%${escapeLike(term)}%'`;
    const [sets, profiles, groups] = await Promise.all([
      this.capabilities.searchMetadataComponents("PermissionSet", term, {limit: 8, signal}),
      this.capabilities.searchMetadataComponents("Profile", term, {limit: 3, signal}),
      this.capabilities.query("SELECT Id, DeveloperName, MasterLabel, Status FROM PermissionSetGroup "
        + `WHERE MasterLabel LIKE ${like} OR DeveloperName LIKE ${like} ORDER BY MasterLabel LIMIT 3`, {signal})
    ]);
    return [
      ...(sets?.records || []).filter(set => set.IsOwnedByProfile !== true).slice(0, 4).map(set => ({key: `permset:${set.Id}`,
        group: RESULT_GROUPS.PERMISSIONS,
        label: set.Label || set.Name,
        detail: `Permission set · ${set.Name}`,
        href: extensionLink("metadata-360", {type: "PermissionSet", q: set.Id, tab: "Access"}, this.host),
        explore: {type: "PermissionSet", q: set.Id},
        alt: {label: "Open in Setup", href: salesforceLink(this.host, `/lightning/setup/PermSets/${set.Id}/summary`), external: true}})),
      ...(groups?.records || []).map(group => ({key: `psg:${group.Id}`,
        group: RESULT_GROUPS.PERMISSIONS,
        label: group.MasterLabel || group.DeveloperName,
        detail: `Permission set group${group.Status && group.Status !== "Updated" ? ` · ${group.Status}` : ""}`,
        href: salesforceLink(this.host, `/lightning/setup/PermSetGroups/page?address=${encodeURIComponent(`/${group.Id}`)}`),
        external: true})),
      ...(profiles?.records || []).map(profile => ({key: `profile:${profile.Id}`,
        group: RESULT_GROUPS.PERMISSIONS,
        label: profile.Name,
        detail: "Profile",
        href: extensionLink("metadata-360", {type: "Profile", q: profile.Id, tab: "Access"}, this.host),
        explore: {type: "Profile", q: profile.Id}}))
    ];
  }

  async metadata(term, signal) {
    const [rules, components] = await Promise.all([
      this.capabilities.searchMetadataComponents("ValidationRule", term, {limit: 3, signal}),
      this.capabilities.searchMetadataComponents("LightningWebComponent", term, {limit: 3, signal})
    ]);
    return [
      ...(rules?.records || []).map(rule => ({key: `rule:${rule.Id}`,
        group: RESULT_GROUPS.METADATA,
        label: rule.ValidationName,
        detail: `Validation rule${rule.EntityDefinition?.QualifiedApiName ? ` on ${rule.EntityDefinition.QualifiedApiName}` : ""}${rule.Active === false ? " · inactive" : ""}`,
        href: extensionLink("metadata-360", {type: "ValidationRule", q: rule.Id}, this.host),
        explore: {type: "ValidationRule", q: rule.Id}})),
      ...(components?.records || []).map(component => ({key: `lwc:${component.Id}`,
        group: RESULT_GROUPS.METADATA,
        label: component.DeveloperName,
        detail: "Lightning web component",
        href: extensionLink("metadata-360", {type: "LightningWebComponent", q: component.Id}, this.host),
        explore: {type: "LightningWebComponent", q: component.Id}})),
      // Always offered, so it is not a match: alone, the search found nothing (`fallback`).
      {key: `metadata-search:${term}`,
        group: RESULT_GROUPS.METADATA,
        label: `Search "${term}" in Metadata 360`,
        detail: "Layouts, record types, labels, email templates and more",
        href: extensionLink("metadata-360", {q: term}, this.host),
        fallback: true}
    ];
  }
}
