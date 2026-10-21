/**
 * Record 360: everything about one record, from Salesforce itself.
 *
 * Every field the running user can read with its value (lookups by name), how
 * complete the record is, its related records with counts, who changed which
 * field and when (field history), possible duplicates (Salesforce search on
 * its name) and a field-by-field comparison with another record. Values come
 * from the record's REST resource, so field-level security applies as in
 * Salesforce; nothing is guessed and every part fails on its own.
 * Import-pure: Salesforce access comes through the injected capabilities.
 */
import {ERROR_CATEGORIES, SalesforceError} from "./errors.js";

const SALESFORCE_ID = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;
const ID_VALUE = SALESFORCE_ID;
const API_NAME = /^[A-Za-z][A-Za-z0-9_]{0,79}$/;

/** Objects whose name field is not "Name" (for lookup display names). */
const NAME_FIELDS = Object.freeze({
  Case: "CaseNumber",
  Contract: "ContractNumber",
  Order: "OrderNumber",
  WorkOrder: "WorkOrderNumber",
  Solution: "SolutionName",
  Idea: "Title",
  Task: "Subject",
  Event: "Subject",
  ContentDocument: "Title",
  ContentVersion: "Title",
  Note: "Title"
});

/** Audit and system fields: present on every record, not part of how complete it is. */
const SYSTEM_FIELDS = new Set(["Id", "IsDeleted", "CreatedDate", "CreatedById", "LastModifiedDate", "LastModifiedById",
  "SystemModstamp", "LastActivityDate", "LastViewedDate", "LastReferencedDate", "MasterRecordId", "OwnerId", "RecordTypeId"]);
const NOT_FILLABLE_TYPES = new Set(["id", "base64", "address", "location"]);
/** Child objects that are plumbing rather than related records. */
const TECHNICAL_CHILD = /(?:Share|History|Feed|ChangeEvent|__hd|__Tag|__ka|__kav|__ViewStat|__VoteStat|__DataCategorySelection)$/;
const COMPOSITE_LIMIT = 25;
const RELATED_LIMIT = 50;
const RELATED_SAMPLE = 5;
const HISTORY_LIMIT = 100;
const DUPLICATE_LIMIT = 10;
const LONG_TEXT = 500;
const RECENT_LIMIT = 8;
/** Recently viewed items that are not records Record 360 can open. */
const NOT_RECORDS = new Set(["Report", "Dashboard", "ListView", "Folder"]);
/** Objects a name search always covers (when Salesforce search covers them in this org). */
const SEARCH_OBJECTS = Object.freeze(["Account", "Contact", "Opportunity", "Lead", "Case", "Campaign", "Contract", "Order", "Product2", "Asset"]);
const SEARCH_OBJECT_LIMIT = 15;
const SEARCH_PER_OBJECT = 5;
const SEARCH_LIMIT = 12;

function text(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function cancelled(error) {
  return error?.category === ERROR_CATEGORIES.CANCELLED;
}

/** Run a part; a failure becomes {error} for that part only. */
async function part(work) {
  try {
    return {value: await work(), error: null};
  } catch (error) {
    if (cancelled(error)) throw error;
    return {value: null, error: {message: error?.message || "Salesforce did not answer."}};
  }
}

/** The record Id in what the user pasted: an Id, a Lightning or Classic URL. */
export function recordIdFrom(input) {
  const tokens = String(input || "").split(/[^a-zA-Z0-9]+/);
  return tokens.find(token => (token.length === 18 || token.length === 15) && /\d/.test(token) && SALESFORCE_ID.test(token)) || null;
}

function sameId(left, right) {
  return Boolean(left && right) && String(left).slice(0, 15) === String(right).slice(0, 15);
}

function utcDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value));
  if (!match) return String(value);
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))).toLocaleDateString(undefined, {timeZone: "UTC"});
}

/** How a value reads: lookups by name, picklists by label, numbers and dates in the reader's format. */
export function formatFieldValue(field, value, names = {}) {
  if (value == null || value === "") return null;
  switch (field.type) {
    case "reference": return names[field.name] || String(value);
    case "boolean": return value ? "Yes" : "No";
    case "date": return utcDate(value);
    case "datetime": return Number.isNaN(Date.parse(value)) ? String(value) : new Date(value).toLocaleString();
    case "percent": return `${Number(value).toLocaleString()}%`;
    case "currency": return Number(value).toLocaleString(undefined, {minimumFractionDigits: 2, maximumFractionDigits: 2});
    case "double":
    case "int":
    case "long": return typeof value === "number" ? value.toLocaleString() : String(value);
    case "picklist": return field.picklistValues?.find(option => option.value === value)?.label || String(value);
    case "multipicklist": return String(value).split(";").map(item => field.picklistValues?.find(option => option.value === item)?.label || item).join(", ");
    case "address": return typeof value === "object"
      ? [value.street, value.city, value.state || value.stateCode, value.postalCode, value.country || value.countryCode].filter(Boolean).join(", ") || null
      : String(value);
    case "location": return typeof value === "object" ? `${value.latitude}, ${value.longitude}` : String(value);
    case "base64": return "(file content)";
    default: return typeof value === "object" ? JSON.stringify(value) : String(value);
  }
}

/** Whether a field counts toward how complete a record is (data people enter, not formulas or system fields). */
function fillable(field) {
  return !field.calculated && !field.autoNumber && !SYSTEM_FIELDS.has(field.name) && !NOT_FILLABLE_TYPES.has(field.type)
    && (field.createable === true || field.updateable === true);
}

/** How many of the fields people fill in have a value. */
export function recordCompleteness(fields) {
  const counted = fields.filter(field => field.fillable);
  const filled = counted.filter(field => field.display != null).length;
  return {filled,
    total: counted.length,
    percent: counted.length ? Math.round((filled / counted.length) * 100) : null,
    emptyRequired: counted.filter(field => field.required && field.display == null).map(field => field.label)};
}

/** Fields whose values differ between two records of the same object (the same field list on both sides). */
export function diffRecords(left, right) {
  const rightByName = new Map(right.fields.map(field => [field.name, field]));
  return left.fields.filter(field => field.name !== "Id" && rightByName.has(field.name)).map(field => {
    const other = rightByName.get(field.name);
    return {name: field.name,
      label: field.label,
      type: field.type,
      left: field.display,
      right: other.display,
      same: String(field.value ?? "") === String(other.value ?? "")};
  });
}

function historyValue(field, value) {
  if (value == null || value === "") return null;
  return field && field.type !== "reference" ? formatFieldValue(field, value) : String(value);
}

/** A history value that is a record Id (a lookup change is stored once with Ids, once with names). */
function looksLikeId(value) {
  const textValue = String(value ?? "");
  return ID_VALUE.test(textValue) && /\d/.test(textValue);
}

/**
 * Field history as people read it: a lookup change is stored twice (Ids and
 * names), so the Id row is dropped when the name row is there.
 */
export function fieldHistoryRows(records, fieldsByName = new Map()) {
  const rows = records.map(record => ({at: text(record.CreatedDate),
    by: text(record.CreatedBy?.Name) || text(record.CreatedById),
    field: text(record.Field) || "",
    dataType: text(record.DataType),
    oldValue: record.OldValue,
    newValue: record.NewValue}));
  const named = new Set(rows.filter(row => !(looksLikeId(row.oldValue) || looksLikeId(row.newValue)))
    .map(row => `${row.at}|${row.field}`));
  return rows.filter(row => {
    if (row.dataType === "EntityId") return false;
    const ids = looksLikeId(row.oldValue) || looksLikeId(row.newValue);
    return !(ids && named.has(`${row.at}|${row.field}`));
  }).map(row => {
    const field = fieldsByName.get(row.field);
    const created = row.field.toLowerCase() === "created";
    return {at: row.at,
      by: row.by,
      field: row.field,
      label: created ? "Record created" : (field?.label || row.field.replace(/([a-z])([A-Z])/g, "$1 $2")),
      // Read as in the Fields tab (numbers, dates, Yes/No); a lookup's name row is already text.
      oldValue: historyValue(field, row.oldValue),
      newValue: historyValue(field, row.newValue),
      created};
  });
}

/** The fields a name search returns for an object: its name field, and the subject of a case. */
function searchFields(objectApiName) {
  return objectApiName === "Case" ? "CaseNumber, Subject" : (NAME_FIELDS[objectApiName] || "Name");
}

/** A search term Salesforce accepts: the name's words, without SOSL's reserved characters. */
export function duplicateSearchTerm(name) {
  const words = String(name || "").replace(/[?&|!{}[\]()^~*:\\"'+-]/g, " ").split(/\s+/).filter(Boolean).slice(0, 5);
  const joined = words.join(" ");
  return joined.length >= 2 ? joined : null;
}

export class Record360Service {
  constructor({capabilities, host = null, now = () => Date.now()} = {}) {
    if (!capabilities) throw new TypeError("Record360Service requires shared capabilities");
    this.capabilities = capabilities;
    this.host = host;
    this.now = now;
  }

  get base() {
    return `/services/data/v${this.capabilities.apiVersion}`;
  }

  async objectFor(recordId, objectApiName = null, {signal = null} = {}) {
    if (objectApiName && API_NAME.test(objectApiName)) return objectApiName;
    const global = await this.capabilities.describeGlobal({signal});
    const match = (global?.sobjects || []).find(item => item.keyPrefix && recordId.startsWith(item.keyPrefix));
    if (!match) throw new SalesforceError(ERROR_CATEGORIES.MALFORMED_RESPONSE, "This record's object could not be identified from its Id.");
    return match.name;
  }

  /** The records you viewed last in Salesforce (RecentlyViewed), to open one with a click. */
  async recentRecords({limit = RECENT_LIMIT, signal = null} = {}) {
    const response = await this.capabilities.query("SELECT Id, Name, Type, LastViewedDate FROM RecentlyViewed "
      + `WHERE LastViewedDate != null ORDER BY LastViewedDate DESC LIMIT ${limit + 10}`, {signal});
    return (response?.records || []).filter(row => SALESFORCE_ID.test(row.Id || "") && !NOT_RECORDS.has(row.Type))
      .slice(0, limit)
      .map(row => ({id: row.Id, name: text(row.Name) || row.Id, objectApiName: text(row.Type), viewed: text(row.LastViewedDate)}));
  }

  /**
   * Records whose name starts with what was typed (Salesforce search on name fields), in the
   * common objects and the extra ones given (the object you're on, custom objects you viewed).
   */
  async findRecords(term, {objects = [], signal = null} = {}) {
    const words = duplicateSearchTerm(term);
    if (!words) return [];
    const global = await this.capabilities.describeGlobal({signal});
    const known = new Map((global?.sobjects || []).filter(item => item.searchable && item.queryable).map(item => [item.name, item]));
    const extra = objects.filter(name => typeof name === "string" && (/__c$/.test(name) || NAME_FIELDS[name] || SEARCH_OBJECTS.includes(name)));
    const targets = [...new Set([...extra, ...SEARCH_OBJECTS])].filter(name => API_NAME.test(name) && known.has(name)).slice(0, SEARCH_OBJECT_LIMIT);
    if (!targets.length) return [];
    const returning = targets.map(name => `${name}(Id, ${searchFields(name)} LIMIT ${SEARCH_PER_OBJECT})`).join(", ");
    const sosl = `FIND {${words}*} IN NAME FIELDS RETURNING ${returning} LIMIT ${SEARCH_LIMIT}`;
    const response = await this.capabilities.rest(`${this.base}/search/?q=${encodeURIComponent(sosl)}`, {method: "GET", signal});
    const needle = words.toLowerCase();
    return (response?.searchRecords || []).filter(row => SALESFORCE_ID.test(row.Id || "")).map(row => {
      const objectApiName = row.attributes?.type || null;
      const nameField = NAME_FIELDS[objectApiName] || "Name";
      const name = text(String(row[nameField] ?? "")) || row.Id;
      return {id: row.Id,
        name,
        objectApiName,
        objectLabel: known.get(objectApiName)?.label || objectApiName,
        detail: objectApiName === "Case" ? text(row.Subject) : null,
        rank: name.toLowerCase() === needle ? 0 : (name.toLowerCase().startsWith(needle) ? 1 : 2)};
    }).sort((left, right) => left.rank - right.rank).slice(0, SEARCH_LIMIT);
  }

  /** The record: every field you can read, with lookups by name, its header and how complete it is. */
  async open(input, {objectApiName = null, signal = null} = {}) {
    const recordId = recordIdFrom(input);
    if (!recordId) throw new TypeError("Paste a 15- or 18-character record Id, or a Salesforce record URL.");
    const object = await this.objectFor(recordId, objectApiName, {signal});
    const describe = await this.capabilities.describeObject(object, {signal});
    let values;
    try {
      values = await this.capabilities.rest(`${this.base}/sobjects/${object}/${recordId}`, {method: "GET", signal});
    } catch (error) {
      if (cancelled(error)) throw error;
      if (error?.statusCode === 404 || /NOT_FOUND|ENTITY_IS_DELETED|INSUFFICIENT_ACCESS/.test(error?.message || "")) {
        throw new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "This record is not visible to you, or no longer exists.");
      }
      throw error;
    }
    const names = await this._lookupNames(object, describe, values, recordId, signal);
    const nameField = (describe.fields || []).find(field => field.nameField)?.name || null;
    const fields = (describe.fields || []).filter(field => Object.prototype.hasOwnProperty.call(values || {}, field.name)).map(field => ({
      name: field.name,
      label: field.label || field.name,
      type: field.type,
      value: values[field.name] ?? null,
      display: formatFieldValue(field, values[field.name], names),
      long: field.type === "textarea" && String(values[field.name] || "").length > LONG_TEXT,
      custom: field.custom === true,
      formula: Boolean(field.calculatedFormula) || field.calculated === true,
      editable: field.updateable === true && !field.calculated,
      required: field.nillable === false && field.createable === true && field.defaultedOnCreate !== true,
      fillable: fillable(field),
      helpText: text(field.inlineHelpText),
      referenceTo: field.type === "reference" ? field.referenceTo || [] : null,
      linkId: field.type === "reference" && ID_VALUE.test(String(values[field.name] || "")) ? values[field.name] : null
    })).sort((left, right) => (left.name === nameField ? -1 : right.name === nameField ? 1 : left.label.localeCompare(right.label)));
    const byName = name => fields.find(field => field.name === name);
    const id = values?.Id || recordId;
    return {
      recordId: id,
      objectApiName: object,
      objectLabel: describe.label || object,
      name: nameField ? text(values?.[nameField]) || id : id,
      nameField,
      url: this.host ? `https://${this.host}/${id}` : null,
      owner: byName("OwnerId")?.display || null,
      recordType: byName("RecordTypeId")?.display || null,
      created: text(values?.CreatedDate),
      createdBy: byName("CreatedById")?.display || null,
      modified: text(values?.LastModifiedDate),
      modifiedBy: byName("LastModifiedById")?.display || null,
      fields,
      completeness: recordCompleteness(fields),
      searchable: describe.searchable === true,
      childRelationships: describe.childRelationships || [],
      historyRelationship: (describe.childRelationships || []).find(child => child.relationshipName === "Histories") || null,
      retrievedAt: this.now(),
      evidence: "Record REST resource (your field-level security) + object describe"
    };
  }

  /** Lookup values by name, in one query; without names when Salesforce refuses it. */
  async _lookupNames(object, describe, values, recordId, signal) {
    const lookups = (describe.fields || []).filter(field => field.type === "reference" && field.relationshipName && values?.[field.name]);
    if (!lookups.length) return {};
    const path = field => {
      const target = field.referenceTo?.length === 1 ? field.referenceTo[0] : null;
      return `${field.relationshipName}.${target ? NAME_FIELDS[target] || "Name" : "Name"}`;
    };
    const select = [...new Set(lookups.map(path))];
    try {
      const row = (await this.capabilities.query(`SELECT Id, ${select.join(", ")} FROM ${object} WHERE Id = '${recordId}' LIMIT 1`, {signal}))
        ?.records?.[0] || {};
      return Object.fromEntries(lookups.map(field => {
        const [relationship, name] = path(field).split(".");
        return [field.name, text(row[relationship]?.[name])];
      }).filter(([, name]) => name));
    } catch (error) {
      if (cancelled(error)) throw error;
      return {};
    }
  }

  /**
   * Related records: the count for each child relationship (up to 50), in
   * composite requests of 25 counts. One count that fails says so; the rest stay.
   */
  async related(view, {signal = null} = {}) {
    const global = await part(() => this.capabilities.describeGlobal({signal}));
    const known = new Map((global.value?.sobjects || []).map(item => [item.name, item]));
    const seen = new Set();
    const relationships = view.childRelationships.filter(child => {
      if (!child.relationshipName || !child.field || TECHNICAL_CHILD.test(child.childSObject)) return false;
      const meta = known.get(child.childSObject);
      if (known.size && (!meta || meta.queryable === false)) return false;
      const key = `${child.childSObject}.${child.field}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).map(child => ({relationshipName: child.relationshipName,
      childSObject: child.childSObject,
      field: child.field,
      label: known.get(child.childSObject)?.labelPlural || child.relationshipName,
      custom: known.get(child.childSObject)?.custom === true,
      layoutable: known.get(child.childSObject)?.layoutable === true}))
      // Business records first (custom, then on page layouts), then the rest.
      .sort((a, b) => Number(b.custom) - Number(a.custom) || Number(b.layoutable) - Number(a.layoutable) || a.label.localeCompare(b.label))
      .slice(0, RELATED_LIMIT);
    for (let start = 0; start < relationships.length; start += COMPOSITE_LIMIT) {
      const batch = relationships.slice(start, start + COMPOSITE_LIMIT);
      const response = await part(() => this.capabilities.rest(`${this.base}/composite`, {method: "POST",
        signal,
        body: {allOrNone: false,
          compositeRequest: batch.map((item, index) => ({method: "GET",
            referenceId: `r${start + index}`,
            url: `${this.base}/query?q=${encodeURIComponent(`SELECT COUNT() FROM ${item.childSObject} WHERE ${item.field} = '${view.recordId}'`)}`}))}}));
      const byReference = new Map((response.value?.compositeResponse || []).map(item => [item.referenceId, item]));
      batch.forEach((item, index) => {
        const answer = byReference.get(`r${start + index}`);
        if (answer && answer.httpStatusCode >= 200 && answer.httpStatusCode < 300 && Number.isFinite(answer.body?.totalSize)) {
          item.count = answer.body.totalSize;
        } else {
          item.count = null;
          item.reason = response.error?.message || (Array.isArray(answer?.body) ? answer.body[0]?.message : null) || "Salesforce did not count these.";
        }
      });
    }
    const counted = relationships.filter(item => item.count != null);
    return {relationships: relationships.sort((a, b) => (b.count ?? -1) - (a.count ?? -1) || a.label.localeCompare(b.label)),
      total: counted.reduce((sum, item) => sum + item.count, 0),
      withRecords: counted.filter(item => item.count > 0).length,
      checked: relationships.length,
      available: view.childRelationships.filter(child => child.relationshipName && child.field && !TECHNICAL_CHILD.test(child.childSObject)).length,
      evidence: "COUNT() per child relationship (Composite API)"};
  }

  /** The latest records of one relationship, by name. */
  async relatedRecords(view, relationship, {signal = null} = {}) {
    const describe = await this.capabilities.describeObject(relationship.childSObject, {signal});
    const nameField = (describe.fields || []).find(field => field.nameField)?.name || "Id";
    const hasModified = (describe.fields || []).some(field => field.name === "LastModifiedDate");
    const soql = `SELECT Id${nameField !== "Id" ? `, ${nameField}` : ""}${hasModified ? ", LastModifiedDate" : ""} FROM ${relationship.childSObject} `
      + `WHERE ${relationship.field} = '${view.recordId}'${hasModified ? " ORDER BY LastModifiedDate DESC" : ""} LIMIT ${RELATED_SAMPLE}`;
    const rows = (await this.capabilities.query(soql, {signal}))?.records || [];
    return rows.map(row => ({id: row.Id, name: text(String(row[nameField] ?? "")) || row.Id, modified: text(row.LastModifiedDate)}));
  }

  /** Who changed which field, and when (the object's field history, newest first). */
  async history(view, {signal = null} = {}) {
    const relationship = view.historyRelationship;
    if (!relationship) return {tracked: false, rows: []};
    const select = ["Id", "Field", "OldValue", "NewValue", "CreatedDate", "CreatedById", "CreatedBy.Name"];
    const where = `WHERE ${relationship.field} = '${view.recordId}' ORDER BY CreatedDate DESC LIMIT ${HISTORY_LIMIT}`;
    let records;
    try {
      records = (await this.capabilities.query(`SELECT ${[...select, "DataType"].join(", ")} FROM ${relationship.childSObject} ${where}`, {signal}))?.records;
    } catch (error) {
      if (cancelled(error)) throw error;
      // Some history objects have no DataType.
      records = (await this.capabilities.query(`SELECT ${select.join(", ")} FROM ${relationship.childSObject} ${where}`, {signal}))?.records;
    }
    const fieldsByName = new Map(view.fields.map(field => [field.name, field]));
    const rows = fieldHistoryRows(records || [], fieldsByName);
    return {tracked: true,
      rows,
      fieldsChanged: new Set(rows.filter(row => !row.created).map(row => row.field)).size,
      people: new Set(rows.map(row => row.by).filter(Boolean)).size,
      limited: (records || []).length >= HISTORY_LIMIT,
      evidence: `${relationship.childSObject} (field history tracking)`};
  }

  /** Records of the same object whose name matches this one (Salesforce search), for duplicate checks. */
  async duplicates(view, {signal = null} = {}) {
    if (!view.searchable || !view.nameField) return {supported: false, rows: [], reason: "Salesforce search does not cover this object."};
    const term = duplicateSearchTerm(view.name);
    if (!term) return {supported: false, rows: [], reason: "The record's name is too short to search for."};
    const sosl = `FIND {"${term}"} IN NAME FIELDS RETURNING ${view.objectApiName}(Id, ${view.nameField}, LastModifiedDate `
      + `WHERE Id != '${view.recordId}' ORDER BY LastModifiedDate DESC LIMIT ${DUPLICATE_LIMIT})`;
    const response = await this.capabilities.rest(`${this.base}/search/?q=${encodeURIComponent(sosl)}`, {method: "GET", signal});
    const rows = (response?.searchRecords || []).filter(row => !sameId(row.Id, view.recordId)).map(row => ({id: row.Id,
      name: text(String(row[view.nameField] ?? "")) || row.Id,
      modified: text(row.LastModifiedDate),
      exact: String(row[view.nameField] || "").trim().toLowerCase() === String(view.name || "").trim().toLowerCase()}));
    return {supported: true, term, rows, exact: rows.filter(row => row.exact).length, evidence: "Salesforce search (SOSL) on name fields"};
  }

  /** Every field of this record next to another record of the same object, differences first. */
  async compare(view, otherInput, {signal = null} = {}) {
    const otherId = recordIdFrom(otherInput);
    if (!otherId) throw new TypeError("Paste the other record's Id or URL.");
    if (sameId(otherId, view.recordId)) throw new TypeError("That is this record. Paste a different one.");
    const other = await this.open(otherId, {objectApiName: view.objectApiName, signal});
    if (other.objectApiName !== view.objectApiName) {
      throw new TypeError(`That record is a ${other.objectLabel}; compare it with another ${view.objectLabel}.`);
    }
    const rows = diffRecords(view, other);
    return {other: {recordId: other.recordId, name: other.name},
      rows,
      different: rows.filter(row => !row.same).length,
      evidence: "Record REST resource for both records"};
  }
}
