/**
 * Record preview and quick edit for Command.
 *
 * A preview shows the record's compact-layout fields (falling back to its
 * name, owner and audit fields) with the running user's own access: a field
 * is editable only when the describe says the user can update it and its type
 * can be edited safely inline. An update changes exactly one field, is only
 * sent after the UI has shown and confirmed the old and new value, and goes
 * through the existing connector like "Show all data" edits do.
 */
import {ERROR_CATEGORIES, SalesforceError} from "./errors.js";

const SALESFORCE_ID = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;
const API_NAME = /^[A-Za-z][A-Za-z0-9_]{0,79}$/;
const FIELD_LIMIT = 8;
/** Types that can be edited inline without a lookup picker or rich editor. */
export const EDITABLE_TYPES = Object.freeze(["string", "textarea", "email", "phone", "url", "picklist", "double", "currency", "percent",
  "int", "boolean", "date"]);
const FALLBACK_FIELDS = Object.freeze(["OwnerId", "CreatedDate", "LastModifiedDate"]);

function text(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** How a field value reads in the preview. */
export function displayValue(field, value, row) {
  if (value == null || value === "") return null;
  if (field.type === "reference" && field.relationshipName) return text(row?.[field.relationshipName]?.Name) || String(value);
  if (field.type === "boolean") return value ? "Yes" : "No";
  if (field.type === "datetime") return new Date(value).toLocaleString();
  if (field.type === "percent") return `${value}%`;
  return String(value);
}

/** Turns typed text into the value Salesforce expects for the field, or throws a clear message. */
export function coerceValue(field, input) {
  const raw = typeof input === "string" ? input.trim() : input;
  if (raw === "" || raw == null) {
    if (field.nillable === false && field.type !== "boolean") throw new TypeError(`${field.label} cannot be empty.`);
    return field.type === "boolean" ? false : null;
  }
  switch (field.type) {
    case "boolean": return raw === true || raw === "true";
    case "int": {
      if (!/^-?\d+$/.test(String(raw))) throw new TypeError(`${field.label} needs a whole number.`);
      return Number.parseInt(raw, 10);
    }
    case "double":
    case "currency":
    case "percent": {
      const number = Number(String(raw).replace(/,/g, ""));
      if (!Number.isFinite(number)) throw new TypeError(`${field.label} needs a number.`);
      return number;
    }
    case "date":
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(raw))) throw new TypeError(`${field.label} needs a date (YYYY-MM-DD).`);
      return String(raw);
    case "picklist":
      if (field.picklistValues?.length && !field.picklistValues.some(option => option.value === raw)) {
        throw new TypeError(`${raw} is not a value of ${field.label}.`);
      }
      return String(raw);
    default:
      if (field.length && String(raw).length > field.length) throw new TypeError(`${field.label} allows ${field.length} characters.`);
      return String(raw);
  }
}

export class RecordPreviewService {
  constructor({capabilities, host = null, updateHeaders = {}} = {}) {
    if (!capabilities) throw new TypeError("RecordPreviewService requires shared capabilities");
    this.capabilities = capabilities;
    this.host = host;
    this.updateHeaders = updateHeaders && typeof updateHeaders === "object" ? updateHeaders : {};
  }

  async _objectFor(recordId, objectApiName, signal) {
    if (objectApiName && API_NAME.test(objectApiName)) return objectApiName;
    const global = await this.capabilities.describeGlobal({signal});
    const match = (global?.sobjects || []).find(item => item.keyPrefix && recordId.startsWith(item.keyPrefix));
    if (!match) throw new SalesforceError(ERROR_CATEGORIES.MALFORMED_RESPONSE, "This record's object could not be identified.");
    return match.name;
  }

  async _layoutFields(objectApiName, describe, signal) {
    const known = new Map((describe.fields || []).map(field => [field.name, field]));
    let names = [];
    try {
      const layout = await this.capabilities.rest(
        `/services/data/v${this.capabilities.apiVersion}/sobjects/${objectApiName}/describe/compactLayouts/primary`, {method: "GET", signal});
      names = (layout?.fieldItems || []).flatMap(item => (item.layoutComponents || []).map(component => component.value)).filter(Boolean);
    } catch (error) {
      if (error?.category === ERROR_CATEGORIES.CANCELLED) throw error;
      names = [];
    }
    const nameField = (describe.fields || []).find(field => field.nameField)?.name;
    const wanted = [...new Set([nameField, ...names, ...FALLBACK_FIELDS])].filter(name => name && known.has(name));
    return wanted.slice(0, FIELD_LIMIT).map(name => known.get(name));
  }

  /** The record's key fields, with what this user may edit. */
  async preview(recordId, objectApiName = null, {signal = null} = {}) {
    if (!SALESFORCE_ID.test(String(recordId || ""))) throw new TypeError("A 15- or 18-character record Id is needed.");
    const object = await this._objectFor(recordId, objectApiName, signal);
    const describe = await this.capabilities.describeObject(object, {signal});
    const fields = await this._layoutFields(object, describe, signal);
    const select = [...new Set(["Id", ...fields.map(field => field.name),
      ...fields.filter(field => field.type === "reference" && field.relationshipName).map(field => `${field.relationshipName}.Name`)])];
    const row = (await this.capabilities.query(`SELECT ${select.join(", ")} FROM ${object} WHERE Id = '${recordId}' LIMIT 1`, {signal}))?.records?.[0];
    if (!row) throw new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "This record is not visible to you, or no longer exists.");
    const nameField = fields.find(field => field.nameField);
    return {
      recordId: row.Id || recordId,
      objectApiName: object,
      objectLabel: describe.label || object,
      name: nameField ? text(row[nameField.name]) : null,
      url: this.host ? `https://${this.host}/${row.Id || recordId}` : null,
      fields: fields.map(field => ({
        name: field.name,
        label: field.label || field.name,
        type: field.type,
        value: row[field.name] ?? null,
        display: displayValue(field, row[field.name], row),
        editable: field.updateable === true && EDITABLE_TYPES.includes(field.type) && !field.calculated,
        nillable: field.nillable !== false,
        length: field.length || null,
        picklistValues: field.type === "picklist" ? (field.picklistValues || []).filter(option => option.active !== false)
          .map(option => ({value: option.value, label: option.label || option.value})) : null
      }))
    };
  }

  /** Updates one field after the user confirmed it; returns the refreshed preview. */
  async update(preview, fieldName, input, {signal = null} = {}) {
    const field = preview?.fields?.find(item => item.name === fieldName);
    if (!field || !field.editable) throw new TypeError("This field cannot be edited here.");
    const value = coerceValue(field, input);
    await this.capabilities.rest(`/services/data/v${this.capabilities.apiVersion}/sobjects/${preview.objectApiName}/${preview.recordId}`,
      {method: "PATCH", body: {[fieldName]: value}, headers: this.updateHeaders, signal, useBudget: false});
    return this.preview(preview.recordId, preview.objectApiName, {signal});
  }
}
