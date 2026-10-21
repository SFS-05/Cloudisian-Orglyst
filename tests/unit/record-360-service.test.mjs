/* eslint-disable camelcase -- Salesforce field API names (Region__c) */
import {describe, test} from "node:test";
import assert from "node:assert/strict";
import {
  Record360Service, recordIdFrom, formatFieldValue, recordCompleteness, fieldHistoryRows, duplicateSearchTerm, SalesforceError, ERROR_CATEGORIES
} from "../../addon/shared/index.js";

const ACCOUNT = "001000000000001AAA";
const OTHER = "001000000000002AAA";
const USER = "005000000000001AAA";
const RECORD_TYPE = "012000000000001AAA";

const describeAccount = {name: "Account",
  label: "Account",
  searchable: true,
  fields: [
    {name: "Id", label: "Account ID", type: "id", createable: false, updateable: false, nillable: false},
    {name: "Name", label: "Account Name", type: "string", nameField: true, createable: true, updateable: true, nillable: false},
    {name: "OwnerId",
      label: "Owner ID",
      type: "reference",
      referenceTo: ["User"],
      relationshipName: "Owner",
      createable: true,
      updateable: true,
      nillable: false,
      defaultedOnCreate: true},
    {name: "RecordTypeId", label: "Record Type ID", type: "reference", referenceTo: ["RecordType"], relationshipName: "RecordType", createable: true, updateable: true},
    {name: "Industry",
      label: "Industry",
      type: "picklist",
      createable: true,
      updateable: true,
      nillable: true,
      picklistValues: [{value: "Tech", label: "Technology", active: true}]},
    {name: "AnnualRevenue", label: "Annual Revenue", type: "currency", createable: true, updateable: true, nillable: true},
    {name: "Region__c", label: "Region", type: "string", custom: true, createable: true, updateable: true, nillable: false},
    {name: "Score__c", label: "Score", type: "double", custom: true, calculated: true, calculatedFormula: "1+1", createable: false, updateable: false},
    {name: "Secret__c", label: "Secret", type: "string", custom: true, createable: true, updateable: true},
    {name: "CreatedDate", label: "Created Date", type: "datetime"},
    {name: "LastModifiedDate", label: "Last Modified Date", type: "datetime"},
    {name: "CreatedById", label: "Created By ID", type: "reference", referenceTo: ["User"], relationshipName: "CreatedBy"},
    {name: "LastModifiedById", label: "Last Modified By ID", type: "reference", referenceTo: ["User"], relationshipName: "LastModifiedBy"}
  ],
  childRelationships: [
    {childSObject: "Contact", field: "AccountId", relationshipName: "Contacts"},
    {childSObject: "Opportunity", field: "AccountId", relationshipName: "Opportunities"},
    {childSObject: "Case", field: "AccountId", relationshipName: "Cases"},
    {childSObject: "AccountShare", field: "AccountId", relationshipName: "Shares"},
    {childSObject: "AccountHistory", field: "AccountId", relationshipName: "Histories"},
    {childSObject: "Hidden__c", field: "Account__c", relationshipName: "Hiddens__r"}
  ]};

// What the REST record resource returns: Secret__c is hidden by field-level security, so it is not there.
const accountValues = {attributes: {type: "Account"},
  Id: ACCOUNT,
  Name: "Acme Corp",
  OwnerId: USER,
  RecordTypeId: RECORD_TYPE,
  Industry: "Tech",
  AnnualRevenue: 1500000,
  Region__c: null,
  Score__c: 2,
  CreatedDate: "2026-10-01T08:00:00.000+0000",
  LastModifiedDate: "2026-10-14T08:00:00.000+0000",
  CreatedById: USER,
  LastModifiedById: USER};

function fakes({namesFail = false, compositeError = false, historyNoDataType = false, searchable = true} = {}) {
  const calls = [];
  const capabilities = {
    apiVersion: "66.0",
    calls,
    describeGlobal: async () => ({sobjects: [
      {name: "Account", keyPrefix: "001", queryable: true, layoutable: true},
      {name: "Contact", labelPlural: "Contacts", keyPrefix: "003", queryable: true, layoutable: true},
      {name: "Opportunity", labelPlural: "Opportunities", keyPrefix: "006", queryable: true, layoutable: true},
      {name: "Case", labelPlural: "Cases", keyPrefix: "500", queryable: true, layoutable: true},
      {name: "AccountShare", queryable: true},
      {name: "Hidden__c", labelPlural: "Hiddens", queryable: false, custom: true}]}),
    describeObject: async name => {
      calls.push(`describe:${name}`);
      if (name === "Account") return {...describeAccount, searchable};
      return {name, fields: [{name: "Id", type: "id"}, {name: "Name", type: "string", nameField: true}, {name: "LastModifiedDate", type: "datetime"}]};
    },
    rest: async (url, options = {}) => {
      calls.push(`${options.method || "GET"} ${url.replace(/^\/services\/data\/v66\.0/, "")}`);
      if (url.endsWith(`/sobjects/Account/${ACCOUNT}`)) return accountValues;
      if (url.endsWith(`/sobjects/Account/${OTHER}`)) return {...accountValues, Id: OTHER, Name: "Acme Corporation", Industry: null, Region__c: "EMEA"};
      if (url.endsWith("/sobjects/Account/001000000000404AAA")) {
        throw Object.assign(new SalesforceError(ERROR_CATEGORIES.NOT_FOUND || "notFound", "The requested resource does not exist"), {statusCode: 404});
      }
      if (url.endsWith("/composite")) {
        capabilities.composite = options.body;
        if (compositeError) throw new SalesforceError(ERROR_CATEGORIES.SERVER_ERROR, "Composite failed");
        return {compositeResponse: options.body.compositeRequest.map(request => {
          const counts = {Contact: 3, Opportunity: 12, Case: 0};
          const object = /FROM%20(\w+)%20/.exec(request.url)[1];
          return object in counts ? {referenceId: request.referenceId, httpStatusCode: 200, body: {totalSize: counts[object], done: true, records: []}}
            : {referenceId: request.referenceId, httpStatusCode: 400, body: [{errorCode: "INVALID_TYPE", message: `${object} is not supported`}]};
        })};
      }
      if (url.includes("/search/")) {
        capabilities.sosl = decodeURIComponent(url.split("q=")[1]);
        return {searchRecords: [
          {Id: ACCOUNT, Name: "Acme Corp"},
          {Id: OTHER, Name: "Acme Corp", LastModifiedDate: "2026-10-10T08:00:00.000+0000"},
          {Id: "001000000000003AAA", Name: "Acme Corp (EU)"}]};
      }
      throw new Error(`unexpected ${url}`);
    },
    query: async soql => {
      calls.push(`query:${soql}`);
      if (/FROM Account WHERE Id/.test(soql) && /Owner\.Name/.test(soql)) {
        if (namesFail) throw new SalesforceError(ERROR_CATEGORIES.BAD_REQUEST, "No such column");
        return {records: [{Id: ACCOUNT,
          Owner: {Name: "Ada Admin"},
          RecordType: {Name: "Partner"},
          CreatedBy: {Name: "Ada Admin"},
          LastModifiedBy: {Name: "Ben Builder"}}]};
      }
      if (/FROM AccountHistory/.test(soql)) {
        if (historyNoDataType && /DataType/.test(soql)) throw new SalesforceError(ERROR_CATEGORIES.BAD_REQUEST, "No such column 'DataType'");
        return {records: [
          {CreatedDate: "2026-10-14T08:00:00.000+0000", CreatedBy: {Name: "Ben Builder"}, Field: "Owner", OldValue: "005000000000009AAA", NewValue: USER},
          {CreatedDate: "2026-10-14T08:00:00.000+0000", CreatedBy: {Name: "Ben Builder"}, Field: "Owner", OldValue: "Cy Sales", NewValue: "Ada Admin"},
          {CreatedDate: "2026-10-12T08:00:00.000+0000", CreatedBy: {Name: "Ada Admin"}, Field: "Industry", OldValue: null, NewValue: "Tech"},
          {CreatedDate: "2026-10-01T08:00:00.000+0000", CreatedBy: {Name: "Ada Admin"}, Field: "created", OldValue: null, NewValue: null}]};
      }
      if (/FROM Opportunity WHERE AccountId/.test(soql)) {
        return {records: [{Id: "006000000000001AAA", Name: "Big deal", LastModifiedDate: "2026-10-13T08:00:00.000+0000"}]};
      }
      throw new Error(`unexpected ${soql}`);
    }
  };
  return {capabilities, service: new Record360Service({capabilities, host: "acme.my.salesforce.com", now: () => 1_700_000_000_000})};
}

describe("Record 360: reading what people paste and how values read", () => {
  test("an Id, a Lightning URL or a Classic URL gives the record Id; anything else gives none", () => {
    assert.equal(recordIdFrom(ACCOUNT), ACCOUNT);
    assert.equal(recordIdFrom(`https://acme.lightning.force.com/lightning/r/Account/${ACCOUNT}/view`), ACCOUNT);
    assert.equal(recordIdFrom("https://acme.my.salesforce.com/001000000000001"), "001000000000001");
    assert.equal(recordIdFrom("Acme Corp"), null);
    assert.equal(recordIdFrom("ABCDEFGHIJKLMNOPQR"), null, "an Id has digits");
  });

  test("values read as in Salesforce: lookups by name, picklists by label, dates without a time zone shift", () => {
    assert.equal(formatFieldValue({name: "OwnerId", type: "reference"}, USER, {OwnerId: "Ada Admin"}), "Ada Admin");
    assert.equal(formatFieldValue({name: "OwnerId", type: "reference"}, USER, {}), USER);
    assert.equal(formatFieldValue({type: "picklist", picklistValues: [{value: "Tech", label: "Technology"}]}, "Tech"), "Technology");
    assert.equal(formatFieldValue({type: "multipicklist", picklistValues: [{value: "a", label: "Alpha"}]}, "a;b"), "Alpha, b");
    assert.equal(formatFieldValue({type: "boolean"}, false), "No");
    assert.equal(formatFieldValue({type: "address"}, {street: "1 Main St", city: "Springfield", country: "US"}), "1 Main St, Springfield, US");
    assert.equal(formatFieldValue({type: "date"}, "2026-01-02"), new Date(Date.UTC(2026, 0, 2)).toLocaleDateString(undefined, {timeZone: "UTC"}));
    assert.equal(formatFieldValue({type: "string"}, ""), null);
  });

  test("a search term keeps the name's words and drops Salesforce search's reserved characters", () => {
    assert.equal(duplicateSearchTerm("Acme (EU) * Ltd!"), "Acme EU Ltd");
    assert.equal(duplicateSearchTerm("A"), null);
  });
});

describe("Record 360: one record", () => {
  test("every field you can read, lookups by name, the header and how complete it is", async () => {
    const {service} = fakes();
    const view = await service.open(`https://acme.lightning.force.com/lightning/r/Account/${ACCOUNT}/view`);
    assert.equal(view.objectApiName, "Account", "found from the Id's prefix");
    assert.equal(view.name, "Acme Corp");
    assert.equal(view.owner, "Ada Admin");
    assert.equal(view.recordType, "Partner");
    assert.equal(view.modifiedBy, "Ben Builder");
    assert.equal(view.url, `https://acme.my.salesforce.com/${ACCOUNT}`);
    assert.equal(view.fields[0].name, "Name", "the name field leads");
    assert.equal(view.fields.some(field => field.name === "Secret__c"), false, "a field hidden by field-level security is not listed");
    const owner = view.fields.find(field => field.name === "OwnerId");
    assert.equal(owner.display, "Ada Admin");
    assert.equal(owner.linkId, USER, "a lookup opens its record");
    assert.equal(view.fields.find(field => field.name === "Industry").display, "Technology");
    assert.equal(view.fields.find(field => field.name === "Score__c").formula, true);
    // Name, Industry, AnnualRevenue and Region__c are what people fill in; Region__c is required and empty.
    assert.deepEqual(view.completeness, {filled: 3, total: 4, percent: 75, emptyRequired: ["Region"]});
    assert.equal(view.historyRelationship.childSObject, "AccountHistory");
  });

  test("when Salesforce refuses the lookup names, the Ids stay; a missing record says so", async () => {
    const {service} = fakes({namesFail: true});
    const view = await service.open(ACCOUNT, {objectApiName: "Account"});
    assert.equal(view.fields.find(field => field.name === "OwnerId").display, USER);
    await assert.rejects(() => service.open("001000000000404AAA", {objectApiName: "Account"}), /not visible to you, or no longer exists/);
    await assert.rejects(() => service.open("not an id"), /Paste a 15- or 18-character record Id/);
  });

  test("records counted per relationship in one composite call; plumbing objects are skipped; a refused count says so", async () => {
    const {service, capabilities} = fakes();
    const view = await service.open(ACCOUNT, {objectApiName: "Account"});
    const related = await service.related(view);
    const requested = capabilities.composite.compositeRequest.map(request => decodeURIComponent(request.url.split("q=")[1]));
    assert.deepEqual(requested.map(soql => /FROM (\w+)/.exec(soql)[1]).sort(), ["Case", "Contact", "Opportunity"],
      "no Share, History or unqueryable children");
    assert.ok(requested.every(soql => soql.endsWith(`WHERE AccountId = '${ACCOUNT}'`)));
    assert.deepEqual(related.relationships.map(item => [item.childSObject, item.count]), [["Opportunity", 12], ["Contact", 3], ["Case", 0]]);
    assert.equal(related.total, 15);
    assert.equal(related.withRecords, 2);
    const latest = await service.relatedRecords(view, related.relationships[0]);
    assert.deepEqual(latest.map(row => row.name), ["Big deal"]);
  });

  test("a composite call that fails leaves every count unknown, not zero", async () => {
    const {service} = fakes({compositeError: true});
    const view = await service.open(ACCOUNT, {objectApiName: "Account"});
    const related = await service.related(view);
    assert.ok(related.relationships.every(item => item.count === null));
    assert.match(related.relationships[0].reason, /Composite failed/);
    assert.equal(related.total, 0);
  });

  test("field history: newest first, a lookup change shown once by name, the creation kept", async () => {
    const {service} = fakes({historyNoDataType: true});
    const view = await service.open(ACCOUNT, {objectApiName: "Account"});
    const history = await service.history(view);
    assert.equal(history.tracked, true);
    assert.deepEqual(history.rows.map(row => [row.label, row.oldValue, row.newValue]), [
      ["Owner", "Cy Sales", "Ada Admin"], ["Industry", null, "Tech"], ["Record created", null, null]]);
    assert.equal(history.fieldsChanged, 2);
    assert.equal(history.people, 2);
    assert.equal(fieldHistoryRows([{Field: "Owner", OldValue: "a", NewValue: "b", DataType: "EntityId"}]).length, 0, "Id rows marked by DataType are dropped");
  });

  test("possible duplicates: same-object records named like this one, never itself", async () => {
    const {service, capabilities} = fakes();
    const view = await service.open(ACCOUNT, {objectApiName: "Account"});
    const duplicates = await service.duplicates(view);
    assert.match(capabilities.sosl, /^FIND \{"Acme Corp"\} IN NAME FIELDS RETURNING Account\(Id, Name, LastModifiedDate WHERE Id != '001000000000001AAA'/);
    assert.deepEqual(duplicates.rows.map(row => [row.name, row.exact]), [["Acme Corp", true], ["Acme Corp (EU)", false]]);
    assert.equal(duplicates.exact, 1);
    const {service: unsearchable} = fakes({searchable: false});
    const other = await unsearchable.open(ACCOUNT, {objectApiName: "Account"});
    assert.equal((await unsearchable.duplicates(other)).supported, false);
  });

  test("compare: every field next to another record of the same object, differences counted", async () => {
    const {service} = fakes();
    const view = await service.open(ACCOUNT, {objectApiName: "Account"});
    const result = await service.compare(view, OTHER);
    assert.equal(result.other.name, "Acme Corporation");
    const different = result.rows.filter(row => !row.same).map(row => row.name).sort();
    assert.deepEqual(different, ["Industry", "Name", "Region__c"]);
    assert.equal(result.different, 3);
    await assert.rejects(() => service.compare(view, ACCOUNT), /That is this record/);
    assert.deepEqual(recordCompleteness([{fillable: true, display: "x"}, {fillable: true, display: null, required: true, label: "R"}, {fillable: false}]),
      {filled: 1, total: 2, percent: 50, emptyRequired: ["R"]});
  });
});

describe("Record 360: finding a record to open", () => {
  function finder({searchFails = false} = {}) {
    const seen = {};
    const capabilities = {
      apiVersion: "66.0",
      describeGlobal: async () => ({sobjects: [
        {name: "Account", label: "Account", keyPrefix: "001", queryable: true, searchable: true},
        {name: "Contact", label: "Contact", keyPrefix: "003", queryable: true, searchable: true},
        {name: "Case", label: "Case", keyPrefix: "500", queryable: true, searchable: true},
        {name: "Lead", label: "Lead", keyPrefix: "00Q", queryable: true, searchable: false},
        {name: "Project__c", label: "Project", keyPrefix: "a01", queryable: true, searchable: true, custom: true},
        {name: "Report", label: "Report", keyPrefix: "00O", queryable: true, searchable: true}]}),
      query: async soql => {
        seen.soql = soql;
        return {records: [
          {Id: "001000000000001AAA", Name: "Acme Corp", Type: "Account", LastViewedDate: "2026-10-15T08:00:00.000+0000"},
          {Id: "00O000000000001AAA", Name: "Pipeline", Type: "Report", LastViewedDate: "2026-10-15T07:00:00.000+0000"},
          {Id: "a01000000000001AAA", Name: "Rollout", Type: "Project__c", LastViewedDate: "2026-10-14T08:00:00.000+0000"},
          {Id: "003000000000001AAA", Name: null, Type: "Contact", LastViewedDate: "2026-10-13T08:00:00.000+0000"}]};
      },
      rest: async url => {
        seen.sosl = decodeURIComponent(url.split("q=")[1]);
        if (searchFails) throw new SalesforceError(ERROR_CATEGORIES.BAD_REQUEST, "search failed");
        return {searchRecords: [
          {attributes: {type: "Account"}, Id: "001000000000002AAA", Name: "The Acme Group"},
          {attributes: {type: "Case"}, Id: "500000000000001AAA", CaseNumber: "00001026", Subject: "Acme cannot log in"},
          {attributes: {type: "Account"}, Id: "001000000000001AAA", Name: "Acme"},
          {attributes: {type: "Project__c"}, Id: "a01000000000002AAA", Name: "Acme rollout"}]};
      }
    };
    return {seen, service: new Record360Service({capabilities})};
  }

  test("recently viewed: records only, newest first, a missing name falls back to the Id", async () => {
    const {seen, service} = finder();
    const rows = await service.recentRecords();
    assert.match(seen.soql, /FROM RecentlyViewed .*ORDER BY LastViewedDate DESC/);
    assert.deepEqual(rows.map(row => [row.name, row.objectApiName]),
      [["Acme Corp", "Account"], ["Rollout", "Project__c"], ["003000000000001AAA", "Contact"]]);
  });

  test("a name search covers the common objects Salesforce search covers, plus the custom objects given", async () => {
    const {seen, service} = finder();
    const rows = await service.findRecords("acme", {objects: ["Project__c", "Report", "Bad Name__c"]});
    assert.match(seen.sosl, /^FIND \{acme\*\} IN NAME FIELDS RETURNING Project__c\(Id, Name LIMIT 5\), Account\(Id, Name LIMIT 5\), /);
    assert.match(seen.sosl, /Case\(Id, CaseNumber, Subject LIMIT 5\)/);
    assert.doesNotMatch(seen.sosl, /Lead|Report|Bad Name/, "objects search does not cover, and odd names, are left out");
    assert.deepEqual(rows.map(row => [row.name, row.objectLabel, row.detail]), [
      ["Acme", "Account", null],
      ["Acme rollout", "Project", null],
      ["The Acme Group", "Account", null],
      ["00001026", "Case", "Acme cannot log in"]], "exact name first, then names that start with it");
  });

  test("reserved characters are dropped, a one-letter term searches nothing, a failed search says so", async () => {
    const {seen, service} = finder();
    await service.findRecords("Acme (EU) & co");
    assert.match(seen.sosl, /^FIND \{Acme EU co\*\} /);
    assert.deepEqual(await finder().service.findRecords("a"), []);
    await assert.rejects(() => finder({searchFails: true}).service.findRecords("acme"), /search failed/);
  });
});
