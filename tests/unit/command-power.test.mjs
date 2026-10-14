import {describe, test} from "node:test";
import assert from "node:assert/strict";
import {
  RecordPreviewService, coerceValue, RiskOverviewService, SIGNALS, ERROR_CATEGORIES, SalesforceError, quickActions, PAGE_KINDS
} from "../../addon/shared/index.js";

const host = "acme.my.salesforce.com";
const RECORD = "001000000000001AAA";

const accountDescribe = {name: "Account",
  label: "Account",
  fields: [
    {name: "Id", label: "Account ID", type: "id"},
    {name: "Name", label: "Account Name", type: "string", nameField: true, updateable: true, nillable: false, length: 255},
    {name: "Phone", label: "Phone", type: "phone", updateable: true, nillable: true, length: 40},
    {name: "Rating",
      label: "Rating",
      type: "picklist",
      updateable: true,
      nillable: true,
      picklistValues: [{value: "Hot", label: "Hot"}, {value: "Cold", label: "Cold"}, {value: "Old", label: "Old", active: false}]},
    {name: "AnnualRevenue", label: "Annual Revenue", type: "currency", updateable: true, nillable: true},
    {name: "Score__c", label: "Score", type: "double", updateable: true, calculated: true},
    {name: "OwnerId", label: "Owner ID", type: "reference", relationshipName: "Owner", updateable: true},
    {name: "CreatedDate", label: "Created Date", type: "datetime", updateable: false}
  ]};

function previewCapabilities({layout = true, row = {Id: RECORD,
  Name: "Acme",
  Phone: "555",
  Rating: "Hot",
  AnnualRevenue: 1000,
  "Score__c": 3,
  OwnerId: "005000000000001AAA",
  Owner: {Name: "Jane Rep"}}} = {}) {
  const calls = [];
  return {
    calls,
    apiVersion: "66.0",
    describeGlobal: async () => ({sobjects: [{name: "Account", keyPrefix: "001"}]}),
    describeObject: async name => {
      calls.push(["describe", name]);
      return accountDescribe;
    },
    rest: async (url, options = {}) => {
      calls.push(["rest", url, options.method, options.body, options.headers]);
      if (url.includes("compactLayouts")) {
        if (!layout) throw new SalesforceError(ERROR_CATEGORIES.NOT_FOUND, "No compact layout");
        return {fieldItems: [{layoutComponents: [{value: "Phone"}]}, {layoutComponents: [{value: "Rating"}]},
          {layoutComponents: [{value: "AnnualRevenue"}]}, {layoutComponents: [{value: "Score__c"}]}]};
      }
      return null;
    },
    query: async soql => {
      calls.push(["query", soql]);
      return {records: row ? [row] : []};
    }
  };
}

describe("Command: record preview and quick edit", () => {
  test("preview shows compact layout fields with this user's edit rights", async () => {
    const capabilities = previewCapabilities();
    const preview = await new RecordPreviewService({capabilities, host}).preview(RECORD);
    assert.equal(preview.objectApiName, "Account", "object found from the Id prefix");
    assert.equal(preview.name, "Acme");
    assert.equal(preview.url, `https://${host}/${RECORD}`);
    const field = name => preview.fields.find(item => item.name === name);
    assert.deepEqual(preview.fields.map(item => item.name), ["Name", "Phone", "Rating", "AnnualRevenue", "Score__c", "OwnerId", "CreatedDate"]);
    assert.equal(field("Phone").editable, true);
    assert.equal(field("Score__c").editable, false, "formula fields are not edited inline");
    assert.equal(field("OwnerId").editable, false, "lookups need a picker");
    assert.equal(field("OwnerId").display, "Jane Rep");
    assert.deepEqual(field("Rating").picklistValues.map(option => option.value), ["Hot", "Cold"], "inactive values are not offered");
    assert.match(capabilities.calls.find(call => call[0] === "query")[1], /SELECT .*Owner\.Name.* FROM Account WHERE Id = '001000000000001AAA'/);
  });

  test("without a compact layout the name, owner and audit fields are shown", async () => {
    const preview = await new RecordPreviewService({capabilities: previewCapabilities({layout: false}), host}).preview(RECORD, "Account");
    assert.deepEqual(preview.fields.map(item => item.name), ["Name", "OwnerId", "CreatedDate"]);
  });

  test("a record the user cannot see is an authorization error, not an empty card", async () => {
    await assert.rejects(new RecordPreviewService({capabilities: previewCapabilities({row: null}), host}).preview(RECORD, "Account"),
      error => error.category === ERROR_CATEGORIES.AUTHORIZATION);
  });

  test("an update sends exactly one checked field, with the configured headers, then refreshes", async () => {
    const capabilities = previewCapabilities();
    const service = new RecordPreviewService({capabilities, host, updateHeaders: {"Sforce-Auto-Assign": "false"}});
    const preview = await service.preview(RECORD, "Account");
    await service.update(preview, "AnnualRevenue", "2,500");
    const patch = capabilities.calls.find(call => call[0] === "rest" && call[2] === "PATCH");
    assert.equal(patch[1], `/services/data/v66.0/sobjects/Account/${RECORD}`);
    assert.deepEqual(patch[3], {AnnualRevenue: 2500});
    assert.deepEqual(patch[4], {"Sforce-Auto-Assign": "false"});
    assert.equal(capabilities.calls.filter(call => call[0] === "query").length, 2, "refreshed after saving");
  });

  test("nothing is sent for a field the user cannot edit or a value that does not fit", async () => {
    const capabilities = previewCapabilities();
    const service = new RecordPreviewService({capabilities, host});
    const preview = await service.preview(RECORD, "Account");
    await assert.rejects(service.update(preview, "Score__c", "4"), /cannot be edited/);
    await assert.rejects(service.update(preview, "AnnualRevenue", "lots"), /needs a number/);
    await assert.rejects(service.update(preview, "Rating", "Old"), /not a value of Rating/);
    assert.equal(capabilities.calls.some(call => call[2] === "PATCH"), false);
  });

  test("values are checked by type before anything is saved", () => {
    const field = (type, extra = {}) => ({label: "F", type, nillable: true, ...extra});
    assert.equal(coerceValue(field("boolean"), "true"), true);
    assert.equal(coerceValue(field("int"), "42"), 42);
    assert.throws(() => coerceValue(field("int"), "4.2"), /whole number/);
    assert.equal(coerceValue(field("date"), "2026-10-01"), "2026-10-01");
    assert.throws(() => coerceValue(field("date"), "01/10/2026"), /YYYY-MM-DD/);
    assert.throws(() => coerceValue(field("string", {nillable: false}), " "), /cannot be empty/);
    assert.equal(coerceValue(field("string"), ""), null);
    assert.throws(() => coerceValue(field("string", {length: 3}), "abcd"), /3 characters/);
  });

  test("a record page offers Quick edit, opening the preview", () => {
    const actions = quickActions({kind: PAGE_KINDS.RECORD, recordId: RECORD, objectApiName: "Account"}, {host});
    assert.deepEqual(actions.find(action => action.key === "action:quick-edit").action, {type: "preview", recordId: RECORD, objectApiName: "Account"});
  });

  test("without the Agent (store build), quick actions leave out Explain with AI", () => {
    const context = {kind: PAGE_KINDS.RECORD, recordId: RECORD, objectApiName: "Account"};
    assert.ok(quickActions(context, {host}).some(action => action.key === "action:explain"));
    const actions = quickActions(context, {host, agent: false});
    assert.equal(actions.some(action => action.key === "action:explain"), false);
    assert.ok(actions.some(action => action.key === "action:quick-edit"));
  });
});

function riskCapabilities({failCoverage = false} = {}) {
  return {
    apiVersion: "66.0",
    query: async (soql, options = {}) => {
      if (/GROUP BY PermissionSetId/.test(soql)) {
        return {records: [{PermissionSetId: "0PS1", Label: "Admin Lite", IsOwnedByProfile: false, total: 9},
          {PermissionSetId: "0PS2", Label: "Solo", IsOwnedByProfile: false, total: 1}]};
      }
      if (/ApexOrgWideCoverage/.test(soql)) {
        if (failCoverage) throw new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "No coverage access");
        return {records: [{PercentCovered: 68}]};
      }
      if (/ApexCodeCoverageAggregate/.test(soql)) {
        if (failCoverage) throw new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "No coverage access");
        return {records: [{ApexClassOrTriggerId: "01p1", ApexClassOrTrigger: {Name: "LegacyBatch"}, NumLinesCovered: 10, NumLinesUncovered: 30},
          {ApexClassOrTriggerId: "01p2", ApexClassOrTrigger: {Name: "Mostly", NumLinesCovered: 90}, NumLinesCovered: 90, NumLinesUncovered: 10}]};
      }
      throw new Error(`unexpected ${soql} ${options.tooling}`);
    },
    getFlowVersion: async id => ({Id: id,
      DefinitionId: "300A",
      MasterLabel: "Cleanup",
      Status: "Active",
      VersionNumber: 2,
      ProcessType: "AutoLaunchedFlow",
      Metadata: {recordDeletes: [{name: "Delete_Old", object: "Account"}]}})
  };
}

const monitorFixture = {
  health: {risks: [{key: "s:h", risk: "HIGH_RISK", setting: "Require HttpOnly attribute", orgValue: "false", standardValue: "true"}],
    href: `https://${host}/lightning/setup/HealthCheck/home`},
  security: {holders: [{permission: "Modify All Data", field: "PermissionsModifyAllData", users: 7},
    {permission: "Author Apex", field: "PermissionsAuthorApex", users: 0}]},
  automation: {flows: {recent: [{key: "300A",
    name: "Cleanup",
    active: true,
    href: `flow-intelligence.html?host=${host}&flowId=301000000000002AAA&flowDefId=300A`}],
  sharedTriggers: [{key: "Account · RecordAfterSave", count: 2, flows: ["A", "B"], href: "flow-intelligence.html"}]}},
  unused: {scanned: true, scannedAt: Date.parse("2026-09-20"), counts: {"Likely Unused": 3}, evidence: "Last Likely Unused scan saved in this browser"}
};

function fakeMonitor(fail = {}) {
  return {load: async section => {
    if (fail[section]) throw fail[section];
    return monitorFixture[section];
  }};
}

describe("Intelligence: org risk overview", () => {
  test("ranks risks from every area, each with evidence and a link into the feature", async () => {
    const overview = await new RiskOverviewService({capabilities: riskCapabilities(), monitor: fakeMonitor(), host}).load();
    const keys = overview.items.map(item => item.key);
    assert.deepEqual(overview.items.map(item => item.signal).slice(0, 2), [SIGNALS.HIGH_IMPACT, SIGNALS.HIGH_IMPACT]);
    assert.ok(keys.includes("health:s:h"));
    assert.ok(keys.includes("coverage:org"));
    assert.ok(keys.includes("holders:PermissionsModifyAllData"));
    assert.equal(keys.includes("holders:PermissionsAuthorApex"), false, "nobody holds it");
    assert.ok(keys.includes("grant:0PS1"));
    assert.equal(keys.includes("grant:0PS2"), false, "a single assignment is not broad");
    assert.ok(keys.includes("coverage:01p1"));
    assert.equal(keys.includes("coverage:01p2"), false, "90% covered");
    assert.ok(keys.includes("Account · RecordAfterSave".replace(/^/, "shared:")));
    assert.ok(keys.includes("unused"));
    const flow = overview.items.find(item => item.area === "Automation" && item.key.startsWith("flow:"));
    assert.equal(flow.title, "Cleanup: Record deletion present");
    assert.equal(flow.evidence, "Flow Intelligence analysis of the active version");
    assert.equal(overview.flowsAnalyzed, 1);
    assert.ok(overview.items.every(item => item.evidence && item.href));
    assert.deepEqual(overview.unavailable, []);
  });

  test("an area that cannot be read is listed as unavailable, the rest still ranked", async () => {
    const denied = new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "View Health Check permission required");
    const overview = await new RiskOverviewService({capabilities: riskCapabilities({failCoverage: true}), monitor: fakeMonitor({health: denied}), host}).load();
    assert.deepEqual(overview.unavailable.map(item => item.area), ["Security", "Code"]);
    assert.equal(overview.items.some(item => item.area === "Code"), false);
    assert.ok(overview.items.some(item => item.area === "Access"));
  });
});
