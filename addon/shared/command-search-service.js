/**
 * Search's Salesforce side, the Universal Finder: records, users, objects, fields, flows, code,
 * permissions and metadata, one group at a time, and why a search found nothing.
 *
 * Every group reuses the shared capability layer (the same escaped searches the intelligence
 * features use) and reports as soon as it arrives, so a slow or forbidden source never holds the
 * others back. Each group also says what it searched (its coverage: which objects, which fields,
 * whether there is more), so a short list is never mistaken for everything. A failed group says
 * why; it never becomes an empty "no results". When nothing is found, diagnose() checks the likely
 * causes (the search index, sharing, access, the term itself) and says "not found in what you can
 * see", never "does not exist".
 *
 * A filter (Records, Code, ...) searches only its own groups, and deeper.
 */
import {ERROR_CATEGORIES} from "./errors.js";
import {RESULT_GROUPS, contextSubjects, extensionLink, salesforceLink, isQuestion} from "./command-catalog.js";
import {flowApiName, flowKind} from "./impact-explorer-service.js";

const SALESFORCE_ID = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;
const API_NAME = /^[A-Za-z][A-Za-z0-9_]{0,79}$/;
const QUALIFIED = /^([A-Za-z][A-Za-z0-9_]{0,79})\.([A-Za-z0-9_]{0,80})$/;
const FIELD_WORDS = /^(?:fields?|columns?)$/i;
const AUTOMATION_WORDS = /^(?:flows?|automations?|triggers?|process(?:es)?)$/i;
export const REMOTE_MIN_LENGTH = 3;

/** The filters above the results: each shows (and searches) only its groups. */
export const SEARCH_FILTERS = Object.freeze([
  {id: "all", label: "All", groups: null},
  {id: "records", label: "Records", groups: [RESULT_GROUPS.RECORDS]},
  {id: "users", label: "Users", groups: [RESULT_GROUPS.USERS]},
  {id: "schema", label: "Objects & fields", groups: [RESULT_GROUPS.OBJECTS, RESULT_GROUPS.FIELDS]},
  {id: "flows", label: "Flows", groups: [RESULT_GROUPS.FLOWS]},
  {id: "code", label: "Code", groups: [RESULT_GROUPS.CODE]},
  {id: "access", label: "Access", groups: [RESULT_GROUPS.PERMISSIONS]},
  {id: "setup", label: "Setup", groups: [RESULT_GROUPS.METADATA, RESULT_GROUPS.SETUP, RESULT_GROUPS.TOOLS]}
].map(filter => Object.freeze({...filter, groups: filter.groups && Object.freeze(filter.groups)})));

export function searchFilter(id) {
  return SEARCH_FILTERS.find(filter => filter.id === id) || SEARCH_FILTERS[0];
}

/** The groups that ask Salesforce (the rest are instant: Setup pages, tools, questions). */
export const SALESFORCE_GROUPS = Object.freeze([RESULT_GROUPS.RECORDS, RESULT_GROUPS.USERS, RESULT_GROUPS.OBJECTS,
  RESULT_GROUPS.FIELDS, RESULT_GROUPS.FLOWS, RESULT_GROUPS.CODE, RESULT_GROUPS.PERMISSIONS, RESULT_GROUPS.METADATA]);

/** How many results each group shows: a few under All, many under its own filter. */
const LIMITS = Object.freeze({
  all: Object.freeze({objects: 5,
    recordObjects: 8,
    perObject: 3,
    records: 6,
    users: 5,
    fields: 8,
    flows: 5,
    code: 6,
    permissions: 7,
    metadata: 3}),
  deep: Object.freeze({objects: 25,
    recordObjects: 16,
    perObject: 10,
    records: 40,
    users: 25,
    fields: 25,
    flows: 25,
    code: 25,
    permissions: 25,
    metadata: 10})
});

/** Searched for records whatever the user's own search scope says (after it). */
const DEFAULT_RECORD_OBJECTS = Object.freeze(["Account", "Contact", "Opportunity", "Lead", "Case"]);
/** The fields that name a standard object's records. Custom objects use Name. */
const NAME_FIELDS = Object.freeze({
  Account: ["Name"],
  Contact: ["Name"],
  Lead: ["Name"],
  Opportunity: ["Name"],
  Case: ["CaseNumber", "Subject"],
  Campaign: ["Name"],
  Contract: ["ContractNumber"],
  Order: ["OrderNumber"],
  Product2: ["Name"],
  Asset: ["Name"],
  Quote: ["Name"],
  Task: ["Subject"],
  Event: ["Subject"],
  Solution: ["SolutionName"],
  WorkOrder: ["WorkOrderNumber"],
  Entitlement: ["Name"],
  ServiceContract: ["Name"],
  Pricebook2: ["Name"],
  Document: ["Name"],
  ContentVersion: ["Title"],
  Idea: ["Title"],
  Individual: ["Name"],
  Report: ["Name"],
  Dashboard: ["Title"]
});
/** Users have their own group. */
const NOT_RECORDS = new Set(["User"]);
/** Other standard objects: at most this many describes per search to find their name field. */
const NAME_DESCRIBES = 4;
/** Objects whose names diagnose() reads directly, without the search index. */
const DIRECT_CHECK_OBJECTS = 6;

/** Code, by Metadata 360 search type. */
const CODE_TYPES = Object.freeze({
  ApexClass: {label: "Apex class", setup: "ApexClasses", explore: true},
  ApexTrigger: {label: "Apex trigger", setup: "ApexTriggers", explore: true},
  ApexPage: {label: "Visualforce page", setup: "ApexPages"},
  ApexComponent: {label: "Visualforce component", setup: "ApexComponents"},
  LightningWebComponent: {label: "Lightning web component", metadata360: true, explore: true},
  AuraComponent: {label: "Aura component", metadata360: true}
});
/** Other components, by Metadata 360 search type. */
const METADATA_TYPES = Object.freeze({
  ValidationRule: {label: "Validation rule", name: record => record.ValidationName, explore: true},
  Layout: {label: "Page layout", name: record => record.Name},
  RecordType: {label: "Record type", name: record => record.Name, apiName: record => record.DeveloperName},
  EmailTemplate: {label: "Email template", name: record => record.Name},
  CustomLabel: {label: "Custom label", name: record => record.Name},
  StaticResource: {label: "Static resource", name: record => record.Name}
});
/** The Ids of components (not records): the type Metadata 360 finds by Id. */
const COMPONENT_PREFIXES = Object.freeze({
  "01p": "ApexClass",
  "01q": "ApexTrigger",
  "066": "ApexPage",
  "099": "ApexComponent",
  "0Rb": "LightningWebComponent",
  "0Ad": "AuraComponent",
  "300": "Flow",
  "03d": "ValidationRule",
  "00h": "Layout",
  "012": "RecordType",
  "00X": "EmailTemplate",
  "081": "StaticResource",
  "101": "CustomLabel",
  "0PS": "PermissionSet",
  "00e": "Profile"
});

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

function words(term) {
  return String(term || "").toLowerCase().split(/\s+/).filter(Boolean);
}

/** True when any word of the term is in one of the values. */
function mentions(values, term) {
  const list = words(term);
  return !list.length || values.some(value => list.some(word => String(value || "").toLowerCase().includes(word)));
}

function cancelled(error, signal) {
  return error?.category === ERROR_CATEGORIES.CANCELLED || Boolean(signal?.aborted);
}

/** {value} or {error}: one source failing never fails its group. A cancellation still stops it. */
async function attempt(promise, signal) {
  try {
    return {value: await promise};
  } catch (error) {
    if (cancelled(error, signal)) throw error;
    return {error};
  }
}

function plural(count, one, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

function listText(names) {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** Code whose access Permission Analysis traces, path by path (its "Who has access" modes). */
const ACCESS_MODES = Object.freeze({ApexClass: "apexClass", ApexPage: "visualforce"});

/** Code Impact Explorer analyzes. */
const IMPACT_CODE = new Set(["ApexClass", "ApexTrigger"]);

/** "Impact": what a change to this result would reach, in Impact Explorer. */
function impactAlt(type, q) {
  return {label: "Impact", action: {type: "impact", subject: {type, q}}};
}

function nameFieldsFor(objectApiName) {
  if (NAME_FIELDS[objectApiName]) return NAME_FIELDS[objectApiName];
  if (/__(?:c|x)$/i.test(objectApiName)) return ["Name"];
  if (/__kav$/i.test(objectApiName)) return ["Title"];
  return null;
}

export class CommandSearchService {
  constructor({capabilities, host = null, pageService = null} = {}) {
    if (!capabilities) throw new TypeError("CommandSearchService requires shared capabilities");
    this.capabilities = capabilities;
    this.host = host;
    this.pageService = pageService;
  }

  /** The groups a term is searched in (under a filter: only its groups), each with its loader. */
  plan(term, context = null, {filter = "all"} = {}) {
    const value = String(term || "").trim();
    const lower = value.toLowerCase();
    const limits = filter === "all" ? LIMITS.all : LIMITS.deep;
    const deep = filter !== "all";
    const wanted = searchFilter(filter).groups;
    const {objectApiName} = contextSubjects(context);
    const groups = [];
    const add = (group, loader) => {
      if ((!wanted || wanted.includes(group)) && !groups.some(([planned]) => planned === group)) groups.push([group, loader]);
    };
    if (!value) return groups;
    // An Id names one thing: it is looked up, whatever the filter.
    if (SALESFORCE_ID.test(value)) return [[RESULT_GROUPS.RECORDS, signal => this.byId(value, signal)]];
    if (objectApiName && FIELD_WORDS.test(lower)) add(RESULT_GROUPS.FIELDS, signal => this.objectFields(objectApiName, "", signal, limits));
    if (objectApiName && AUTOMATION_WORDS.test(lower)) add(RESULT_GROUPS.FLOWS, signal => this.automationOn(objectApiName, signal));
    const qualified = value.match(QUALIFIED);
    if (qualified) {
      add(RESULT_GROUPS.FIELDS, signal => this.objectFields(qualified[1], qualified[2], signal, limits));
      return groups;
    }
    add(RESULT_GROUPS.OBJECTS, signal => this.objects(lower, signal, limits));
    if (value.length < REMOTE_MIN_LENGTH || isQuestion(value)) return groups;
    add(RESULT_GROUPS.FIELDS, signal => this.fields(value, context, signal, limits, deep));
    add(RESULT_GROUPS.RECORDS, signal => this.records(value, context, signal, limits));
    add(RESULT_GROUPS.USERS, signal => this.users(value, signal, limits));
    add(RESULT_GROUPS.FLOWS, signal => this.flows(value, signal, limits));
    add(RESULT_GROUPS.CODE, signal => this.code(value, signal, limits, deep));
    add(RESULT_GROUPS.PERMISSIONS, signal => this.permissions(value, signal, limits, deep));
    add(RESULT_GROUPS.METADATA, signal => this.metadata(value, signal, limits, deep));
    return groups;
  }

  /** The Salesforce groups a term is not searched in under this filter, and why (for the coverage line). */
  skipped(term, context = null, {filter = "all"} = {}) {
    const value = String(term || "").trim();
    if (!value || SALESFORCE_ID.test(value)) return [];
    const planned = new Set(this.plan(value, context, {filter}).map(([group]) => group));
    let reason = null;
    if (QUALIFIED.test(value)) reason = "Object.Field searches that object's fields only";
    else if (value.length < REMOTE_MIN_LENGTH) reason = `Type at least ${REMOTE_MIN_LENGTH} characters`;
    else if (isQuestion(value)) reason = "A question is answered, not searched by name";
    const wanted = searchFilter(filter).groups;
    return SALESFORCE_GROUPS.filter(group => (!wanted || wanted.includes(group)) && !planned.has(group))
      .map(group => ({group, reason}));
  }

  /**
   * Searches every planned group at once. onGroup(group, {items, error, coverage}) is called as each
   * one arrives; the promise resolves when all are done.
   */
  search(term, {context = null, filter = "all", signal = null, onGroup = null} = {}) {
    return Promise.all(this.plan(String(term || ""), context, {filter}).map(async ([group, loader]) => {
      try {
        const answer = await loader(signal);
        if (signal?.aborted) return {group, items: [], error: null, coverage: null};
        const result = Array.isArray(answer) ? {group, items: answer, error: null, coverage: null}
          : {group, items: answer?.items || [], error: null, coverage: answer?.coverage || null};
        onGroup?.(group, result);
        return result;
      } catch (error) {
        if (cancelled(error, signal)) return {group, items: [], error: null, coverage: null};
        const failure = {category: error?.category || ERROR_CATEGORIES.UNKNOWN, message: error?.message || "Salesforce did not answer."};
        onGroup?.(group, {items: [], error: failure, coverage: null});
        return {group, items: [], error: failure, coverage: null};
      }
    }));
  }

  async _global(signal) {
    return (await this.capabilities.describeGlobal({signal}))?.sobjects || [];
  }

  // --- objects and fields ----------------------------------------------------------------

  objectItem(sobject) {
    return {key: `object:${sobject.name}`,
      group: RESULT_GROUPS.OBJECTS,
      label: sobject.label || sobject.name,
      detail: `${sobject.name}${sobject.custom ? " · custom" : ""}`,
      href: extensionLink("inspect", {objectType: sobject.name}, this.host),
      explore: {type: "CustomObject", q: sobject.name},
      copy: [{label: "Copy API name", value: sobject.name}],
      alt: [{label: "Impact", action: {type: "object-analysis", objectApiName: sobject.name}},
        {label: "Tools", action: {type: "tool", kind: "sobject", objectApiName: sobject.name}},
        {label: "Access", href: extensionLink("permission-analysis", {mode: "object", subject: sobject.name}, this.host)}]};
  }

  async objects(term, signal, limits = LIMITS.all) {
    const sobjects = await this._global(signal);
    const matches = sobjects
      .filter(item => item.name && (item.name.toLowerCase().includes(term) || String(item.label || "").toLowerCase().includes(term)))
      .sort((left, right) => Math.min(rank(left.name, term), rank(left.label, term)) - Math.min(rank(right.name, term), rank(right.label, term))
        || String(left.label).localeCompare(String(right.label)));
    return {items: matches.slice(0, limits.objects).map(item => this.objectItem(item)),
      coverage: {summary: `all ${plural(sobjects.length, "object")}`,
        scope: `All ${sobjects.length} objects you can see, by label and API name.`,
        more: matches.length > limits.objects}};
  }

  fieldItem(objectApiName, field) {
    const qualified = `${objectApiName}.${field.name}`;
    return {key: `field:${qualified}`,
      group: RESULT_GROUPS.FIELDS,
      label: qualified,
      detail: `${field.label || field.name} · ${field.type}${field.permissionable === true && field.updateable === false ? " · read-only for you" : ""}`,
      href: extensionLink("metadata-360", {type: "CustomField", q: qualified}, this.host),
      explore: {type: "CustomField", q: qualified},
      copy: [{label: "Copy API name", value: field.name}],
      alt: [impactAlt("CustomField", qualified),
        {label: "Who can edit", href: extensionLink("permission-analysis", {mode: "field", subject: qualified}, this.host)}]};
  }

  /** One object's fields whose name or label contains the term (all of them for no term), best match first. */
  async fieldsOf(objectApiName, fieldTerm, signal, limit = 8) {
    const describe = await this.capabilities.describeObject(objectApiName, {signal});
    const term = String(fieldTerm || "").toLowerCase();
    const matches = (describe?.fields || [])
      .filter(field => !term || field.name.toLowerCase().includes(term) || String(field.label || "").toLowerCase().includes(term))
      .sort((left, right) => (term ? Math.min(rank(left.name, term), rank(left.label, term)) - Math.min(rank(right.name, term), rank(right.label, term)) : 0)
        || String(left.label).localeCompare(String(right.label)));
    return {items: matches.slice(0, limit).map(field => this.fieldItem(describe.name || objectApiName, field)), more: matches.length > limit};
  }

  /** "Object.Field", or "fields" on an object's page: that object's fields only. */
  async objectFields(objectApiName, fieldTerm, signal, limits = LIMITS.all) {
    const {items, more} = await this.fieldsOf(objectApiName, fieldTerm, signal, limits.fields);
    return {items,
      coverage: {summary: `on ${objectApiName}`, scope: `Every field on ${objectApiName} you can see, by API name and label.`, more}};
  }

  customFieldItem(record) {
    const objectName = record.EntityDefinition?.QualifiedApiName;
    const qualified = `${objectName}.${record.QualifiedApiName}`;
    return {key: `field:${qualified}`,
      group: RESULT_GROUPS.FIELDS,
      label: qualified,
      detail: `Custom field${record.NamespacePrefix ? ` · ${record.NamespacePrefix} package` : ""}`,
      href: extensionLink("metadata-360", {type: "CustomField", q: qualified}, this.host),
      explore: {type: "CustomField", q: qualified},
      copy: [{label: "Copy API name", value: record.QualifiedApiName}, {label: "Copy Id", value: record.Id}],
      alt: [impactAlt("CustomField", qualified),
        {label: "Who can edit", href: extensionLink("permission-analysis", {mode: "field", subject: qualified}, this.host)}]};
  }

  /**
   * Fields anywhere: custom fields on every object by API name (one Tooling query), and every field
   * of the open page's object. Under its own filter, also the standard fields of the main objects.
   */
  async fields(term, context, signal, limits = LIMITS.all, deep = false) {
    const {objectApiName} = contextSubjects(context);
    const onPage = objectApiName && API_NAME.test(objectApiName) ? [objectApiName] : [];
    const described = deep ? [...new Set([...onPage, ...DEFAULT_RECORD_OBJECTS])] : onPage;
    const [custom, ...objects] = await Promise.all([
      attempt(this.capabilities.searchCustomFields(term, {limit: limits.fields + 1, signal}), signal),
      ...described.map(name => attempt(this.fieldsOf(name, term, signal, limits.fields + 1), signal))
    ]);
    if (custom.error && objects.every(object => object.error)) throw custom.error;
    const seen = new Set();
    const items = [];
    for (const item of [...objects.flatMap(object => object.value?.items || []),
      ...(custom.value?.records || []).filter(record => record.QualifiedApiName && API_NAME.test(record.EntityDefinition?.QualifiedApiName || ""))
        .map(record => this.customFieldItem(record))]) {
      const key = item.label.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(item);
    }
    const notes = [];
    if (custom.error) notes.push(`Custom fields on other objects: unavailable (${custom.error.message}).`);
    objects.forEach((object, index) => {
      if (object.error) notes.push(`Fields on ${described[index]}: unavailable (${object.error.message}).`);
    });
    const objectScope = described.length ? `; every field on ${listText(described)}, by API name and label` : "";
    return {items: items.slice(0, limits.fields),
      coverage: {summary: described.length ? `custom fields + ${described.length === 1 ? described[0] : `${described.length} objects`}` : "custom fields",
        scope: `Custom fields on every object, by API name${objectScope}.${deep ? "" : " Standard fields: choose Objects & fields, or type Object.Field."}`,
        notes,
        more: items.length > limits.fields || objects.some(object => object.value?.more)}};
  }

  // --- records ------------------------------------------------------------------------------

  /**
   * The objects records are searched in: the open page's object, the user's own search scope (the
   * objects Salesforce's search box uses for them, most used first), then the main standard ones.
   * Each with the fields that name its records. `unavailable`: the ones they cannot search.
   */
  async recordTargets(context, limit, signal) {
    const sobjects = await this._global(signal);
    const byName = new Map(sobjects.map(item => [item.name, item]));
    const {objectApiName} = contextSubjects(context);
    let scope = [];
    try {
      scope = await this.capabilities.searchScopeOrder?.({signal}) || [];
    } catch (error) {
      if (cancelled(error, signal)) throw error;
    }
    const unavailable = [];
    const usable = [];
    for (const name of new Set([objectApiName, ...scope, ...DEFAULT_RECORD_OBJECTS].filter(Boolean))) {
      const sobject = byName.get(name);
      if (NOT_RECORDS.has(name)) continue;
      if (!sobject || !sobject.searchable || sobject.queryable === false) {
        if (name === objectApiName || DEFAULT_RECORD_OBJECTS.includes(name)) unavailable.push(sobject?.label || name);
        continue;
      }
      usable.push(sobject);
    }
    return {targets: await this._nameFields(usable.slice(0, limit), signal), unavailable};
  }

  /** Objects with the fields that name their records; one whose name field cannot be found is left out. */
  async _nameFields(sobjects, signal) {
    let describes = NAME_DESCRIBES;
    const targets = await Promise.all(sobjects.map(async sobject => {
      const target = {name: sobject.name, label: sobject.label || sobject.name};
      const known = nameFieldsFor(sobject.name);
      if (known) return {...target, fields: known};
      if (describes-- <= 0) return null;
      const described = await attempt(this.capabilities.describeObject(sobject.name, {signal}), signal);
      const nameField = described.value?.fields?.find(field => field.nameField)?.name;
      return nameField ? {...target, fields: [nameField]} : null;
    }));
    return targets.filter(Boolean);
  }

  recordItem(record, target, term, note = null) {
    const type = record.attributes?.type || target?.name || "Record";
    const values = (target?.fields || ["Name"]).map(field => text(record[field])).filter(Boolean);
    const inName = !term || mentions(values, term);
    return {key: `record:${record.Id}`,
      group: RESULT_GROUPS.RECORDS,
      label: values[0] || record.Id,
      detail: [target?.label || type, ...values.slice(1), note || (inName ? null : "matched in another field")].filter(Boolean).join(" · "),
      href: salesforceLink(this.host, `/${record.Id}`),
      external: true,
      copy: [{label: "Copy Id", value: record.Id}],
      alt: [{label: "Record 360", action: {type: "record360", recordId: record.Id, objectApiName: type}},
        {label: "Preview", action: {type: "preview", recordId: record.Id, objectApiName: type}},
        {label: "Tools", action: {type: "tool", kind: "sobject", recordId: record.Id, objectApiName: type}},
        {label: "All data", href: extensionLink("inspect", {objectType: type, recordId: record.Id}, this.host)}]};
  }

  async records(term, context, signal, limits = LIMITS.all) {
    const search = soslTerm(term);
    if (!search) return {items: [], coverage: null};
    const {targets, unavailable} = await this.recordTargets(context, limits.recordObjects, signal);
    const notes = ["Salesforce adds new and changed records to search after a few minutes."];
    if (unavailable.length) notes.push(`Not searchable for you: ${listText(unavailable)} (no access, or search is off for the object).`);
    if (!targets.length) {
      return {items: [], coverage: {summary: "no objects", scope: "No object you can search.", notes, targets, unavailable}};
    }
    const returning = targets.map(target => `${target.name}(Id, ${target.fields.join(", ")} LIMIT ${limits.perObject})`).join(", ");
    const sosl = `FIND {${search}} IN ALL FIELDS RETURNING ${returning} LIMIT ${limits.records + 1}`;
    const response = await this.capabilities.rest(`/services/data/v${this.capabilities.apiVersion}/search/?q=${encodeURIComponent(sosl)}`,
      {method: "GET", signal});
    const found = response?.searchRecords || [];
    const byName = new Map(targets.map(target => [target.name, target]));
    return {items: found.slice(0, limits.records).map(record => this.recordItem(record, byName.get(record.attributes?.type), term)),
      coverage: {summary: `in ${plural(targets.length, "object")}`,
        scope: `${listText(targets.map(target => target.label))}: every searchable field, only the records you can see.`,
        notes,
        more: found.length > limits.records,
        targets,
        unavailable}};
  }

  // --- an Id ------------------------------------------------------------------------------

  /** An Id: the record (or the Recycle Bin, or nothing you can see), or the component it names. */
  async byId(id, signal) {
    const prefix = id.slice(0, 3);
    const coverage = extra => ({summary: "by Id", scope: "The record or component with this Id.", ...extra});
    if (COMPONENT_PREFIXES[prefix]) return this.componentById(id, COMPONENT_PREFIXES[prefix], signal, coverage);
    if (prefix === "00N") {
      const field = (await this.capabilities.searchCustomFields(id, {limit: 1, signal}))?.records?.[0];
      return field?.EntityDefinition?.QualifiedApiName ? {items: [this.customFieldItem(field)], coverage: coverage()}
        : {items: [], coverage: coverage({lookup: {component: "Custom field", notFound: true}})};
    }
    if (prefix === "01I") {
      const name = await this.capabilities.customObjectById(id, {signal});
      const sobject = name ? (await this._global(signal)).find(item => item.name === name) || {name, label: name, custom: true} : null;
      return sobject ? {items: [this.objectItem(sobject)], coverage: coverage()}
        : {items: [], coverage: coverage({lookup: {component: "Custom object", notFound: true}})};
    }
    if (prefix === "301") {
      return {items: [{key: `flow-version:${id}`,
        group: RESULT_GROUPS.FLOWS,
        label: `Flow version ${id}`,
        detail: "Open it in Flow Intelligence",
        href: extensionLink("flow-intelligence", {flowId: id}, this.host),
        copy: [{label: "Copy Id", value: id}]}],
      coverage: coverage()};
    }
    const sobject = (await this._global(signal)).find(item => item.keyPrefix === prefix);
    if (!sobject) return {items: [], coverage: coverage({lookup: {prefix, unknown: true}})};
    if (sobject.name === "User") {
      return {items: [{key: `user:${id}`,
        group: RESULT_GROUPS.USERS,
        label: id,
        detail: "User · open User Access 360",
        href: extensionLink("permission-analysis", {user: id}, this.host),
        explore: {type: "User", q: id},
        copy: [{label: "Copy Id", value: id}]}],
      coverage: coverage()};
    }
    const label = sobject.label || sobject.name;
    const [target] = await this._nameFields([sobject], signal);
    const fields = target?.fields || [];
    const read = sobject.queryable === false ? {error: {message: "this object can't be queried"}}
      : await attempt(this.capabilities.query(`SELECT Id${fields.map(field => `, ${field}`).join("")} FROM ${sobject.name} WHERE Id = '${id}' LIMIT 1`,
        {signal}), signal);
    const record = read.value?.records?.[0];
    if (record) return {items: [this.recordItem(record, target || {name: sobject.name, label, fields: []}, null)], coverage: coverage()};
    if (read.error) {
      // Salesforce did not answer the read: the link still opens the record in Salesforce, which will.
      return {items: [{...this.recordItem({Id: id, attributes: {type: sobject.name}}, {name: sobject.name, label, fields: []}, null,
        `not checked: ${read.error.message}`),
      label: id}],
      coverage: coverage()};
    }
    const deleted = await attempt(this.capabilities.findDeletedRecord(sobject.name, id, fields, {signal}), signal);
    if (deleted.value) {
      const item = this.recordItem(deleted.value, target || {name: sobject.name, label, fields: []}, null, "in the Recycle Bin");
      return {items: [{...item, href: salesforceLink(this.host, "/lightning/o/DeleteEvent/home"), alt: []}], coverage: coverage()};
    }
    return {items: [], coverage: coverage({lookup: {object: label, objectApiName: sobject.name, notFound: true}})};
  }

  async componentById(id, type, signal, coverage) {
    const response = await this.capabilities.searchMetadataComponents(type, id, {limit: 1, signal});
    // Salesforce answers with the 18-character Id; a pasted one may be the 15-character form.
    const record = (response?.records || []).find(row => String(row.Id || row.DurableId || "").slice(0, 15) === id.slice(0, 15));
    const item = record ? this.componentItem(type, record) : null;
    const label = CODE_TYPES[type]?.label || METADATA_TYPES[type]?.label || {Flow: "Flow", PermissionSet: "Permission set", Profile: "Profile"}[type];
    return item ? {items: [item], coverage: coverage()} : {items: [], coverage: coverage({lookup: {component: label, notFound: true}})};
  }

  componentItem(type, record) {
    if (CODE_TYPES[type]) return this.codeItem(type, record);
    if (METADATA_TYPES[type]) return this.metadataItem(type, record);
    if (type === "Flow") return this.flowItem(record);
    if (type === "PermissionSet") return this.permissionSetItem(record);
    return type === "Profile" ? this.profileItem(record) : null;
  }

  // --- users, flows, code, access, metadata ---------------------------------------------------

  async users(term, signal, limits = LIMITS.all) {
    const response = await this.capabilities.searchUsers(term, {limit: limits.users + 1, signal});
    const found = response?.records || [];
    return {items: found.slice(0, limits.users).map(user => ({key: `user:${user.Id}`,
      group: RESULT_GROUPS.USERS,
      label: user.Name || user.Username,
      detail: `${user.Username || ""}${user.Profile?.Name ? ` · ${user.Profile.Name}` : ""}${user.IsActive === false ? " · inactive" : ""}`,
      href: extensionLink("permission-analysis", {user: user.Id}, this.host),
      explore: {type: "User", q: user.Id},
      copy: [{label: "Copy Id", value: user.Id}, ...(user.Username ? [{label: "Copy username", value: user.Username}] : [])],
      // Tools: the user box (Login as, reset password, debug logs, language, Setup).
      alt: [{label: "Tools", action: {type: "tool", kind: "users", userId: user.Id}},
        {label: "Setup",
          href: salesforceLink(this.host, `/lightning/setup/ManageUsers/page?address=${encodeURIComponent(`/${user.Id}?noredirect=1`)}`),
          external: true}]})),
    coverage: {summary: "by name, username, email",
      scope: "Active and inactive users by name, username, email, alias, federation ID, profile, role and license.",
      more: found.length > limits.users}};
  }

  flowItem(flow) {
    const apiName = flowApiName(flow);
    // Some flows Salesforce provides have a name, not an Id, as their DurableId: who can run them cannot be read.
    const hasId = SALESFORCE_ID.test(String(flow.DurableId || ""));
    return {key: `flow:${flow.DurableId}`,
      group: RESULT_GROUPS.FLOWS,
      label: flow.Label || apiName,
      detail: `${apiName}${flow.ProcessType || flow.TriggerType ? ` · ${flowKind(flow)}` : ""}${flow.IsActive === false ? " · inactive" : ""}`,
      href: extensionLink("flow-intelligence", {flowId: flow.ActiveVersionId || flow.LatestVersionId, flowDefId: flow.DurableId}, this.host),
      explore: {type: "Flow", q: flow.DurableId},
      alt: [impactAlt("Flow", flow.DurableId),
        ...(hasId ? [{label: "Who can run", href: extensionLink("permission-analysis", {mode: "flow", subject: flow.DurableId}, this.host)}] : [])],
      copy: apiName ? [{label: "Copy API name", value: apiName}] : []};
  }

  async flows(term, signal, limits = LIMITS.all) {
    const response = await this.capabilities.searchMetadataComponents("Flow", term, {limit: limits.flows + 1, signal});
    const found = response?.records || [];
    return {items: found.slice(0, limits.flows).map(flow => this.flowItem(flow)),
      coverage: {summary: "by label, API name", scope: "Flows by label and API name, active and inactive.", more: found.length > limits.flows}};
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
    return {items: [...flows, ...triggers].slice(0, 8),
      coverage: {summary: `on ${objectApiName}`, scope: `Record-triggered flows and Apex triggers on ${objectApiName}.`}};
  }

  /** One piece of code. `term` (a code search's match): says when it was found in the code, not the name. */
  codeItem(type, record, term = null) {
    const kind = CODE_TYPES[type];
    const base = record.Name || record.DeveloperName;
    const name = record.NamespacePrefix ? `${record.NamespacePrefix}__${base}` : base;
    const inCode = term && !mentions([name], term);
    const href = kind.setup ? salesforceLink(this.host, `/lightning/setup/${kind.setup}/page?address=${encodeURIComponent(`/${record.Id}`)}`) : null;
    const inMetadata360 = type === "ApexClass" || type === "ApexTrigger" || kind.metadata360;
    return {key: `${type}:${record.Id}`,
      group: RESULT_GROUPS.CODE,
      label: name,
      detail: `${kind.label}${type === "ApexTrigger" && record.TableEnumOrId ? ` on ${record.TableEnumOrId}` : ""}${inCode ? ` · “${term.trim()}” in its code` : ""}`,
      href: inMetadata360 ? extensionLink("metadata-360", {type, q: record.Id}, this.host) : href,
      external: !inMetadata360,
      ...(kind.explore ? {explore: {type, q: record.Id}} : {}),
      copy: [{label: "Copy name", value: name}, {label: "Copy Id", value: record.Id}],
      alt: [...(IMPACT_CODE.has(type) ? [impactAlt(type, record.Id)] : []),
        ...(ACCESS_MODES[type] ? [{label: "Who has access", href: extensionLink("permission-analysis", {mode: ACCESS_MODES[type], subject: record.Id}, this.host)}] : []),
        ...(inMetadata360 && href ? [{label: "Open in Setup", href, external: true}] : [])]};
  }

  /**
   * Code by name (classes, triggers and Lightning web components; under its own filter also
   * Visualforce and Aura), then code whose body mentions the term, from Salesforce's search index.
   */
  async code(term, signal, limits = LIMITS.all, deep = false) {
    const named = deep ? ["ApexClass", "ApexTrigger", "LightningWebComponent", "AuraComponent", "ApexPage", "ApexComponent"]
      : ["ApexClass", "ApexTrigger", "LightningWebComponent"];
    const perType = deep ? limits.code + 1 : {ApexClass: 4, ApexTrigger: 3, LightningWebComponent: 3};
    const [body, ...byName] = await Promise.all([
      attempt(this.capabilities.searchCode(term, {limit: limits.code + 1, kinds: deep ? ["apex", "visualforce"] : ["apex"], signal}), signal),
      ...named.map(type => attempt(this.capabilities.searchMetadataComponents(type, term, {limit: deep ? perType : perType[type], signal}), signal))
    ]);
    if (body.error && byName.every(source => source.error)) throw body.error;
    const seen = new Set();
    const items = [];
    const push = item => {
      if (seen.has(item.key)) return;
      seen.add(item.key);
      items.push(item);
    };
    byName.forEach((source, index) => (source.value?.records || []).forEach(record => push(this.codeItem(named[index], record))));
    for (const record of body.value?.records || []) {
      const type = record.attributes?.type;
      if (CODE_TYPES[type] && record.Id) push(this.codeItem(type, record, term));
    }
    const notes = ["Searching inside code uses Salesforce's search index: code saved in the last few minutes may not be found yet."];
    if (body.error) notes.push(`Searching inside code is unavailable (${body.error.message}): names only.`);
    for (const failure of body.value?.failures || []) {
      notes.push(`Searching inside ${failure.kind === "visualforce" ? "Visualforce" : "Apex"} code is unavailable (${failure.message}): names only.`);
    }
    byName.forEach((source, index) => {
      if (source.error) notes.push(`${CODE_TYPES[named[index]].label} names: unavailable (${source.error.message}).`);
    });
    return {items: items.slice(0, limits.code),
      coverage: {summary: "names and code",
        scope: deep ? "Apex classes, triggers, Visualforce pages and components by name and inside their code; Lightning web and Aura components by name."
        : "Apex classes and triggers by name and inside their code; Lightning web components by name. Visualforce and Aura: choose Code.",
        notes,
        more: items.length > limits.code}};
  }

  permissionSetItem(set) {
    return {key: `permset:${set.Id}`,
      group: RESULT_GROUPS.PERMISSIONS,
      label: set.Label || set.Name,
      detail: set.IsOwnedByProfile ? `The ${set.Profile?.Name || "profile"}'s permission set` : `Permission set · ${set.Name}`,
      href: extensionLink("metadata-360", {type: "PermissionSet", q: set.Id, tab: "Access"}, this.host),
      explore: {type: "PermissionSet", q: set.Id},
      copy: [{label: "Copy API name", value: set.Name}, {label: "Copy Id", value: set.Id}],
      alt: {label: "Open in Setup", href: salesforceLink(this.host, `/lightning/setup/PermSets/${set.Id}/summary`), external: true}};
  }

  profileItem(profile) {
    return {key: `profile:${profile.Id}`,
      group: RESULT_GROUPS.PERMISSIONS,
      label: profile.Name,
      detail: "Profile",
      href: extensionLink("metadata-360", {type: "Profile", q: profile.Id, tab: "Access"}, this.host),
      explore: {type: "Profile", q: profile.Id},
      copy: [{label: "Copy name", value: profile.Name}, {label: "Copy Id", value: profile.Id}]};
  }

  async permissions(term, signal, limits = LIMITS.all, deep = false) {
    const like = `'%${escapeLike(term)}%'`;
    const [sets, profiles, groups, custom] = await Promise.all([
      attempt(this.capabilities.searchMetadataComponents("PermissionSet", term, {limit: deep ? limits.permissions + 1 : 8, signal}), signal),
      attempt(this.capabilities.searchMetadataComponents("Profile", term, {limit: deep ? 10 : 3, signal}), signal),
      attempt(this.capabilities.query("SELECT Id, DeveloperName, MasterLabel, Status FROM PermissionSetGroup "
        + `WHERE MasterLabel LIKE ${like} OR DeveloperName LIKE ${like} ORDER BY MasterLabel LIMIT ${deep ? 10 : 3}`, {signal}), signal),
      deep ? attempt(this.capabilities.query("SELECT Id, DeveloperName, MasterLabel, NamespacePrefix FROM CustomPermission "
        + `WHERE MasterLabel LIKE ${like} OR DeveloperName LIKE ${like} ORDER BY MasterLabel LIMIT 10`, {signal}), signal) : {value: null}
    ]);
    const sources = [[sets, "Permission sets"], [profiles, "Profiles"], [groups, "Permission set groups"], [custom, "Custom permissions"]];
    if (sources.every(([source]) => source.error || source.value === null)) throw sets.error;
    const ownSets = (sets.value?.records || []).filter(set => set.IsOwnedByProfile !== true);
    const items = [
      ...ownSets.slice(0, deep ? limits.permissions : 4).map(set => this.permissionSetItem(set)),
      ...(groups.value?.records || []).map(group => ({key: `psg:${group.Id}`,
        group: RESULT_GROUPS.PERMISSIONS,
        label: group.MasterLabel || group.DeveloperName,
        detail: `Permission set group${group.Status && group.Status !== "Updated" ? ` · ${group.Status}` : ""}`,
        href: salesforceLink(this.host, `/lightning/setup/PermSetGroups/page?address=${encodeURIComponent(`/${group.Id}`)}`),
        external: true,
        copy: [{label: "Copy API name", value: group.DeveloperName}, {label: "Copy Id", value: group.Id}]})),
      ...(profiles.value?.records || []).map(profile => this.profileItem(profile)),
      ...(custom.value?.records || []).map(permission => {
        const name = permission.NamespacePrefix ? `${permission.NamespacePrefix}__${permission.DeveloperName}` : permission.DeveloperName;
        return {key: `custom-permission:${permission.Id}`,
          group: RESULT_GROUPS.PERMISSIONS,
          label: permission.MasterLabel || name,
          detail: `Custom permission · ${name}`,
          href: salesforceLink(this.host, `/lightning/setup/CustomPermissions/page?address=${encodeURIComponent(`/${permission.Id}`)}`),
          external: true,
          alt: [{label: "Who has it", href: extensionLink("permission-analysis", {mode: "customPermission", subject: permission.Id}, this.host)}],
          copy: [{label: "Copy API name", value: name}, {label: "Copy Id", value: permission.Id}]};
      })
    ];
    const notes = sources.filter(([source]) => source.error).map(([source, label]) => `${label}: unavailable (${source.error.message}).`);
    return {items: items.slice(0, limits.permissions),
      coverage: {summary: "sets, groups, profiles",
        scope: `Permission sets, permission set groups and profiles${deep ? ", and custom permissions," : ""} by name and label.`,
        notes,
        more: items.length > limits.permissions || ownSets.length > (deep ? limits.permissions : 4)}};
  }

  metadataItem(type, record) {
    const kind = METADATA_TYPES[type];
    const name = kind.name(record) || record.Id;
    const object = record.EntityDefinition?.QualifiedApiName || record.SobjectType;
    const apiName = kind.apiName?.(record);
    return {key: `${type}:${record.Id}`,
      group: RESULT_GROUPS.METADATA,
      label: name,
      detail: `${kind.label}${object ? ` on ${object}` : ""}${record.Active === false || record.IsActive === false ? " · inactive" : ""}`,
      href: extensionLink("metadata-360", {type, q: record.Id}, this.host),
      ...(kind.explore ? {explore: {type, q: record.Id}} : {}),
      ...(type === "ValidationRule" ? {alt: [impactAlt(type, record.Id)]} : {}),
      copy: [{label: apiName ? "Copy API name" : "Copy name", value: apiName || name}, {label: "Copy Id", value: record.Id}]};
  }

  /** Validation rules (under its own filter also layouts, record types, labels, templates, resources), and Metadata 360 for the rest. */
  async metadata(term, signal, limits = LIMITS.all, deep = false) {
    const types = deep ? Object.keys(METADATA_TYPES) : ["ValidationRule"];
    const sources = await Promise.all(types.map(type => attempt(this.capabilities.searchMetadataComponents(type, term,
      {limit: limits.metadata + 1, signal}), signal)));
    if (sources.every(source => source.error)) throw sources[0].error;
    const found = sources.flatMap((source, index) => (source.value?.records || []).map(record => this.metadataItem(types[index], record)));
    const perType = sources.some(source => (source.value?.records || []).length > limits.metadata);
    return {items: [...found.slice(0, deep ? limits.metadata * 3 : limits.metadata),
      // Always offered, so it is not a match: alone, the search found nothing (`fallback`).
      {key: `metadata-search:${term}`,
        group: RESULT_GROUPS.METADATA,
        label: `Search "${term}" in Metadata 360`,
        detail: "Layouts, record types, labels, email templates and more",
        href: extensionLink("metadata-360", {q: term}, this.host),
        fallback: true}],
    coverage: {summary: deep ? "6 kinds, by name" : "validation rules",
      scope: deep ? "Validation rules, page layouts, record types, custom labels, email templates and static resources by name."
      : "Validation rules by name. Layouts, record types, labels, email templates and static resources: choose Setup, or Metadata 360.",
      notes: sources.filter(source => source.error)
        .map(source => `${METADATA_TYPES[types[sources.indexOf(source)]].label}s: unavailable (${source.error.message}).`),
      more: perType || found.length > (deep ? limits.metadata * 3 : limits.metadata)}};
  }

  // --- nothing found: why ---------------------------------------------------------------------

  /**
   * Why a search found nothing. Each check says what was checked and what Salesforce answered:
   * {id, status: "ok" | "info" | "warn" | "found", title, text, items?, action?}. onCheck(check)
   * streams them; the promise resolves with all of them. Nothing here guesses: a check that
   * cannot be made is left out.
   */
  async diagnose(term, {filter = "all", results = [], signal = null, onCheck = null} = {}) {
    const value = String(term || "").trim();
    const checks = [];
    const report = check => {
      if (signal?.aborted) return;
      checks.push(check);
      onCheck?.(check);
    };
    if (!value) return checks;
    if (filter !== "all" && !SALESFORCE_ID.test(value)) {
      report({id: "filter",
        status: "info",
        title: `Only ${searchFilter(filter).label} searched`,
        text: "The other kinds of results were not searched.",
        action: {type: "filter", filter: "all", label: "Search everything"}});
    }
    for (const result of results.filter(item => item.error)) {
      report({id: `failed:${result.group}`, status: "warn", title: `${result.group}: not searched`, text: result.error.message});
    }
    if (SALESFORCE_ID.test(value)) {
      await this._diagnoseId(results, report, signal);
      return checks;
    }
    if (QUALIFIED.test(value)) {
      const [, objectName] = value.match(QUALIFIED);
      report({id: "qualified",
        status: "info",
        title: `Only ${objectName}'s fields searched`,
        text: `“${value}” reads as Object.Field. Check the object's API name, or search the field's name alone.`});
      return checks;
    }
    if (value.length < REMOTE_MIN_LENGTH) {
      report({id: "short",
        status: "warn",
        title: "Too short to search Salesforce",
        text: `Only object names were searched. Type at least ${REMOTE_MIN_LENGTH} characters to search records, users, fields, flows, code and access.`});
      return checks;
    }
    if (isQuestion(value)) {
      report({id: "question",
        status: "info",
        title: "A question is answered, not searched",
        text: "To find something by name, remove the question mark and question words."});
      return checks;
    }
    const records = results.find(result => result.group === RESULT_GROUPS.RECORDS && !result.error && result.coverage);
    if (!records) return checks;
    const {targets = [], unavailable = []} = records.coverage;
    report(targets.length ? {id: "searched",
      status: "ok",
      title: `Searched records in ${plural(targets.length, "object")}`,
      text: `${listText(targets.map(target => target.label))}: every searchable field.`}
      : {id: "searched", status: "warn", title: "No object to search records in", text: "You can't search any of the main objects."});
    if (unavailable.length) {
      report({id: "objects",
        status: "info",
        title: "Not searchable for you",
        text: `${listText(unavailable)}: you have no access to ${unavailable.length === 1 ? "it" : "them"}, or Salesforce search is off for ${unavailable.length === 1 ? "it" : "them"}.`});
    }
    // Both run at once; they are reported in this order.
    const [direct, sharing] = await Promise.all([this._directCheck(value, targets, signal), this._sharingCheck(signal)]);
    [...direct, sharing].filter(Boolean).forEach(report);
    if (!/\s/.test(value)) {
      report({id: "words",
        status: "info",
        title: "Search matches the start of words",
        text: "“acme” finds “Acme Corp”, and so does “corp”, but “cme” does not. Try the first letters of a word."});
    }
    return checks;
  }

  /** Reads the records' names directly (not through the search index), in the objects searched. Its checks. */
  async _directCheck(value, targets, signal) {
    const like = escapeLike(value.slice(0, 100));
    const checked = targets.slice(0, DIRECT_CHECK_OBJECTS);
    const reads = await Promise.all(checked.map(target => attempt(this.capabilities.query(
      `SELECT Id, ${target.fields.join(", ")} FROM ${target.name} WHERE ${target.fields.map(field => `${field} LIKE '%${like}%'`).join(" OR ")} LIMIT 3`,
      {signal, key: `search-direct:${target.name}:${value}`}), signal)));
    if (signal?.aborted) return [];
    const read = checked.filter((target, index) => !reads[index].error).map(target => target.label);
    const failed = checked.filter((target, index) => reads[index].error).map(target => target.label);
    const found = checked.flatMap((target, index) => (reads[index].value?.records || []).map(record => ({record, target})));
    const first = value.toLowerCase().split(/\s+/)[0];
    const startsWord = name => String(name || "").toLowerCase().split(/[^a-z0-9]+/i).some(word => word.startsWith(first));
    const checks = [];
    if (found.length) {
      const indexed = found.some(({record, target}) => target.fields.some(field => startsWord(record[field])));
      checks.push({id: "direct",
        status: "found",
        title: `Found ${plural(found.length, "record")} by reading the names directly`,
        text: indexed ? "Search had not found them: Salesforce adds new and changed records to search after a few minutes."
        : `Search had not found them: it matches the start of words, and these have “${value}” inside a word.`,
        items: found.map(({record, target}) => this.recordItem(record, target, null, indexed ? "not in search yet" : "inside a word"))});
    } else if (read.length) {
      checks.push({id: "direct",
        status: "ok",
        title: "No record you can see has it in its name",
        text: `Read directly in ${listText(read)}, without the search index.`});
    }
    if (failed.length) {
      checks.push({id: "direct-failed", status: "warn", title: "Could not read every object directly", text: `${listText(failed)}: Salesforce did not answer.`});
    }
    return checks;
  }

  /** Sharing: whether some records are hidden from this user (View All Data says none are). Null when not known. */
  async _sharingCheck(signal) {
    if (!this.pageService?.whoAmI) return null;
    let viewAll;
    try {
      const me = await this.pageService.whoAmI({signal});
      const response = await this.capabilities.query("SELECT Id FROM PermissionSetAssignment "
        + `WHERE AssigneeId = '${me.id}' AND PermissionSet.PermissionsViewAllData = true LIMIT 1`, {signal});
      viewAll = (response?.records || []).length > 0;
    } catch (error) {
      if (cancelled(error, signal)) throw error;
      // Not known: said nothing rather than guessed.
      return null;
    }
    return viewAll
      ? {id: "sharing", status: "ok", title: "Sharing hides nothing from you", text: "You have View All Data, so every record in the searched objects was included."}
      : {id: "sharing",
        status: "info",
        title: "Only records shared with you",
        text: "Search, like every list in Salesforce, shows only the records you can see. A record that exists but isn't shared with you never appears.",
        action: {label: "Check your access", href: extensionLink("permission-analysis", {user: "me", tab: "records"}, this.host)}};
  }

  async _diagnoseId(results, report, signal) {
    const lookup = results.find(result => result.coverage?.lookup)?.coverage.lookup;
    if (!lookup) return;
    if (lookup.unknown) {
      report({id: "prefix",
        status: "warn",
        title: "No object you can see uses this Id",
        text: `No object in this org starts its Ids with “${lookup.prefix}” for you: the Id may come from another org (a sandbox or production), or its object isn't available to you.`});
    } else if (lookup.component) {
      report({id: "component",
        status: "info",
        title: `No ${lookup.component.toLowerCase()} with this Id`,
        text: "Salesforce returned nothing for it: it may have been deleted, or it belongs to another org."});
    } else if (lookup.notFound) {
      report({id: "record",
        status: "info",
        title: `No ${lookup.object} with this Id that you can see`,
        text: "It is not in the Recycle Bin either. It may have been deleted for good, belong to another org, or not be shared with you."});
      const sharing = await this._sharingCheck(signal);
      if (sharing) report(sharing);
    }
  }
}
