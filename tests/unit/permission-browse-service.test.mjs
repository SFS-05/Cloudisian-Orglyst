import {describe, test} from "node:test";
import assert from "node:assert/strict";
import {
  PermissionBrowseService, objectItems, flowItems, permissionItems, codeItems, userItems, fieldItems, objectFieldItems, customPermissionItems,
  filterItems, since, BROWSE_TITLES, ERROR_CATEGORIES, SalesforceError
} from "../../addon/shared/index.js";

const NOW = Date.parse("2026-10-23T12:00:00Z");
const hoursAgo = hours => new Date(NOW - (hours * 3_600_000)).toISOString();

/** Capabilities answering in Salesforce's shapes; `fail` makes one of them refuse. */
function fakeCapabilities({fail = {}, ownCode = true} = {}) {
  const calls = [];
  const guard = (key, value) => {
    calls.push(key);
    if (fail[key]) throw fail[key];
    return value;
  };
  return {
    calls,
    // ObjectPermissions' SobjectType values: the objects that can carry object permissions.
    describeObject: async name => (name === "ObjectPermissions"
      ? guard("permissionable", {name: "ObjectPermissions",
        fields: [{name: "SobjectType",
          type: "picklist",
          picklistValues: [{value: "Account", label: "Account", active: true}, {value: "Project__c", label: "Project", active: true},
            {value: "Contact", label: "Contact", active: true}, {value: "AccountHistory", label: "Account History", active: true}]}]})
      : guard(`describe:${name}`, {name: "Account",
        label: "Account",
        fields: [{name: "Industry", label: "Industry", type: "picklist", custom: false, permissionable: true},
          {name: "Name", label: "Account Name", type: "string", custom: false, permissionable: false},
          {name: "Region__c", label: "Region", type: "picklist", custom: true, permissionable: true}]})),
    describeGlobal: async () => guard("global", {sobjects: [{name: "Account", label: "Account", custom: false, queryable: true, layoutable: true},
      {name: "Project__c", label: "Project", custom: true, queryable: true, layoutable: true},
      {name: "Contact", label: "Contact", custom: false, queryable: true, layoutable: true},
      {name: "Settings__c", label: "Settings", custom: true, queryable: true, layoutable: false, customSetting: true}]}),
    getRecordCounts: async () => guard("counts", [{name: "Contact", count: 900}, {name: "Account", count: 54000}]),
    recentlyActiveUsers: async options => guard("users", {records: [{Id: "005000000000001AAA",
      Name: "Jyoti Bhalse",
      Username: "jyoti@example.test",
      IsActive: true,
      Profile: {Name: "System Administrator"},
      UserRole: null,
      LastLoginDate: hoursAgo(2)}],
    options}),
    recentCustomFields: async () => guard("fields", {records: [
      {Id: "00N000000000001AAA", QualifiedApiName: "Region__c", EntityDefinition: {QualifiedApiName: "Account"}, LastModifiedDate: hoursAgo(26), LastModifiedBy: {Name: "Ada Admin"}},
      // Custom metadata fields carry no field permissions people grant.
      {Id: "00N000000000002AAA", QualifiedApiName: "Rate__c", EntityDefinition: {QualifiedApiName: "Tax__mdt"}, LastModifiedDate: hoursAgo(30)}]}),
    recentCode: async type => guard(`code:${type}`, {records: type === "ApexClass"
      ? [{Id: "01p000000000001AAA", Name: "AccountService", NamespacePrefix: null, Status: "Active", ApiVersion: 62, LastModifiedDate: hoursAgo(5), LastModifiedBy: {Name: "Dev"}}]
      : [{Id: "066000000000001AAA", Name: "InvoicePage", MasterLabel: "Invoice", NamespacePrefix: "acme", ApiVersion: 58, LastModifiedDate: hoursAgo(400)}],
    managedIncluded: !ownCode}),
    searchCustomPermissions: async (term, options) => guard("customPermissions", {records: [
      {Id: "0CP000000000002AAA", DeveloperName: "Run_Reports", MasterLabel: "Run reports", NamespacePrefix: null, Description: null},
      {Id: "0CP000000000001AAA", DeveloperName: "Approve", MasterLabel: "Approve refunds", NamespacePrefix: "acme", Description: "Lets support approve refunds."}],
    term,
    options}),
    // listFlowDefinitionViews' summaries (buildFlowDefinitionViewSummaries).
    listFlowDefinitionViews: async () => guard("flows", {records: [
      {DurableId: "300000000000002AAA",
        ApiName: "Close_Case",
        Label: "Close Case",
        Status: "Inactive",
        ProcessType: "Flow",
        TriggerType: "unavailable",
        PackageState: "unmanaged",
        LatestVersionNumber: 3,
        MetadataFullName: "Close_Case",
        IsTemplate: false},
      {DurableId: "300000000000001AAA",
        ApiName: "Account_Before_Save",
        Label: "Account Before Save",
        Status: "Active",
        ProcessType: "AutoLaunchedFlow",
        TriggerType: "RecordBeforeSave",
        PackageState: "unmanaged",
        LatestVersionNumber: 2,
        MetadataFullName: "Account_Before_Save",
        IsTemplate: false},
      {DurableId: "standard_approvals__ProcessAppvlSbms",
        ApiName: "ProcessAppvlSbms",
        Label: "Approvals Workflow: Process Approval Submission",
        Status: "Active",
        ProcessType: "Flow",
        TriggerType: "unavailable",
        PackageState: "installed",
        LatestVersionNumber: 1,
        MetadataFullName: "standard_approvals__ProcessAppvlSbms",
        NamespacePrefix: "standard_approvals",
        IsTemplate: false},
      {DurableId: "300000000000009AAA", ApiName: "Template_Flow", Label: "A Template", Status: "Active", ProcessType: "Flow", IsTemplate: true}]})
  };
}

const permissionAnalysis = {systemPermissionDefinitions: async () => ({
  ApiEnabled: {field: "PermissionsApiEnabled", label: "API Enabled", highPrivilege: false},
  ModifyAllData: {field: "PermissionsModifyAllData", label: "Modify All Data", highPrivilege: true},
  AuthorApex: {field: "PermissionsAuthorApex", label: "Author Apex", highPrivilege: true}})};

function service(options = {}) {
  let now = NOW;
  const capabilities = fakeCapabilities(options);
  const browse = new PermissionBrowseService({capabilities, permissionAnalysis, now: () => now});
  return {browse, capabilities, advance: ms => { now += ms; }};
}

describe("Permission Analysis suggestions: each question's real subjects", () => {
  test("objects that can carry object permissions, the most records first, with what kind each is", async () => {
    const {browse} = service();
    const result = await browse.browse("object");
    assert.equal(result.title, "Objects with object permissions");
    assert.equal(result.order, "most records first");
    assert.deepEqual(result.items.map(item => `${item.label}|${item.badges.map(badge => badge.text).join(",")}|${item.meta.join(",")}`),
      ["Account|Standard|54,000 records", "Contact|Standard|900 records", "Project|Custom|"], "history objects are left out; no count sorts last");
    assert.deepEqual({id: result.items[0].id, apiName: result.items[0].apiName, type: result.items[0].type}, {id: "Account", apiName: "Account", type: "CustomObject"},
      "what choosing it needs, as the object search gives it");
  });

  test("without record counts the objects still list, and say what is missing; without ObjectPermissions the org's objects stand in", async () => {
    const denied = new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "No access to limits");
    const counted = await service({fail: {counts: denied}}).browse.browse("object");
    assert.deepEqual(counted.items.map(item => item.apiName), ["Account", "Contact", "Project__c"]);
    assert.deepEqual(counted.notes, ["Record counts: not available (No access to limits)."]);
    const fallback = await service({fail: {permissionable: denied}}).browse.browse("object");
    assert.deepEqual(fallback.items.map(item => item.apiName), ["Account", "Contact", "Project__c"], "custom settings are not objects people grant");
    await assert.rejects(service({fail: {permissionable: denied, global: denied}}).browse.browse("object"), /No access to limits/);
  });

  test("flows as Flow Intelligence lists them: active first, then A to Z, with type, version and package; templates left out", async () => {
    const result = await service().browse.browse("flow");
    assert.deepEqual(result.items.map(item => item.label), ["Account Before Save", "Approvals Workflow: Process Approval Submission", "Close Case"]);
    assert.deepEqual(result.items[0].badges, [{text: "Active", tone: "ok"}]);
    assert.deepEqual(result.items[0].meta, ["Record-triggered flow", "Version 2", "Package: Unmanaged"]);
    assert.deepEqual(result.items[1].meta, ["Screen flow", "Version 1", "Package: Managed-Installed", "access not readable"],
      "its DurableId is a name, so who can run it cannot be read");
    assert.equal(result.items[1].apiName, "standard_approvals__ProcessAppvlSbms");
    assert.deepEqual(result.items[2].badges, [{text: "Inactive", tone: "muted"}]);
  });

  test("system permissions, high privilege first; Apex and pages changed most recently; users who signed in last", async () => {
    const {browse} = service();
    const permissions = await browse.browse("permission");
    assert.deepEqual(permissions.items.map(item => `${item.label}${item.badges.length ? ` (${item.badges[0].text})` : ""}`),
      ["Author Apex (High privilege)", "Modify All Data (High privilege)", "API Enabled"]);
    assert.equal(permissions.items[1].id, "ModifyAllData");
    const classes = await browse.browse("apexClass");
    assert.deepEqual(classes.items[0].meta, ["API 62.0", "changed 5 h ago by Dev"]);
    assert.equal(classes.title, "Your org's Apex classes");
    const pages = await browse.browse("visualforce");
    assert.deepEqual({label: pages.items[0].label, apiName: pages.items[0].apiName, sublabel: pages.items[0].sublabel},
      {label: "Invoice", apiName: "acme__InvoicePage", sublabel: "acme__InvoicePage"});
    assert.match(pages.items[0].meta[1], /^changed /);
    const users = await browse.browse("user");
    assert.deepEqual({label: users.items[0].label, initials: users.items[0].initials, meta: users.items[0].meta},
      {label: "Jyoti Bhalse", initials: "JB", meta: ["System Administrator", "signed in 2 h ago"]});
  });

  test("custom fields changed most recently as Object.Field, and every field with field-level security on an object typed as Account.", async () => {
    const {browse} = service();
    const fields = await browse.browse("field");
    assert.deepEqual(fields.items.map(item => item.apiName), ["Account.Region__c"], "custom metadata fields are left out");
    assert.equal(fields.items[0].meta[0], "changed 26 h ago by Ada Admin");
    assert.match(fields.hint, /Account\./);
    const account = await browse.objectFields("Account");
    assert.equal(account.title, "Fields on Account");
    assert.deepEqual(account.items.map(item => item.apiName), ["Account.Industry", "Account.Region__c"], "Name has no field permissions to read");
    assert.equal(await browse.objectFields("Account; DELETE"), null);
  });

  test("custom permissions A to Z with their package and description", async () => {
    const {browse, capabilities} = service();
    const result = await browse.browse("customPermission");
    assert.deepEqual(result.items.map(item => `${item.label}|${item.apiName}|${item.meta.join("")}`),
      ["Approve refunds|acme__Approve|Lets support approve refunds.", "Run reports|Run_Reports|"]);
    assert.ok(capabilities.calls.includes("customPermissions"));
  });

  test("an installed package's code is listed only when the org has none of its own, and says so", async () => {
    const result = await service({ownCode: false}).browse.browse("apexClass");
    assert.deepEqual(result.notes, ["The org has no code of its own: this lists installed packages' code."]);
  });

  test("each list is read once and kept five minutes; Refresh reads it again", async () => {
    const {browse, capabilities, advance} = service();
    await browse.browse("flow");
    await browse.browse("flow");
    assert.equal(capabilities.calls.filter(call => call === "flows").length, 1);
    advance(6 * 60_000);
    await browse.browse("flow");
    assert.equal(capabilities.calls.filter(call => call === "flows").length, 2);
    await browse.browse("flow", {forceRefresh: true});
    assert.equal(capabilities.calls.filter(call => call === "flows").length, 3);
    await assert.rejects(browse.browse("nothing"), /Nothing to browse/);
    assert.deepEqual(Object.keys(BROWSE_TITLES).sort(), ["apexClass", "customPermission", "field", "flow", "object", "permission", "user", "visualforce"]);
  });
});

describe("Permission Analysis suggestions: shaping and filtering", () => {
  test("typing keeps the rows whose shown text holds every word, in the list's order", () => {
    const items = flowItems([{DurableId: "300000000000001AAA",
      Label: "Account Before Save",
      MetadataFullName: "Account_Before_Save",
      Status: "Active",
      ProcessType: "AutoLaunchedFlow",
      TriggerType: "RecordBeforeSave"}, {DurableId: "300000000000002AAA", Label: "Close Case", MetadataFullName: "Close_Case", Status: "Inactive", ProcessType: "Flow"}]);
    assert.deepEqual(filterItems(items, "account save").map(item => item.label), ["Account Before Save"]);
    assert.deepEqual(filterItems(items, "inactive").map(item => item.label), ["Close Case"], "the shown facts are searched too");
    assert.deepEqual(filterItems(items, "  ").length, 2);
  });

  test("since says how long ago in a few characters", () => {
    assert.equal(since(hoursAgo(0), NOW), "just now");
    assert.equal(since(new Date(NOW - (12 * 60_000)).toISOString(), NOW), "12 min ago");
    assert.equal(since(hoursAgo(30), NOW), "30 h ago");
    assert.equal(since(hoursAgo(24 * 5), NOW), "5 d ago");
    assert.equal(since("not a date", NOW), null);
  });

  test("each shape keeps what choosing it needs: id, apiName, label, type", () => {
    for (const entry of [...objectItems({permissionable: [{apiName: "Account", label: "Account"}]}), ...permissionItems({X: {label: "X"}}),
      ...codeItems([{Id: "01p000000000001AAA", Name: "A"}], "ApexClass"), ...userItems([{Id: "005000000000001AAA", Name: "A"}]),
      ...fieldItems([{QualifiedApiName: "F__c", EntityDefinition: {QualifiedApiName: "Account"}}]), ...objectFieldItems({name: "Account", fields: [{name: "Industry"}]}),
      ...customPermissionItems([{Id: "0CP000000000001AAA", DeveloperName: "D"}])]) {
      assert.ok(entry.id && entry.apiName && entry.label && entry.type && entry.key, JSON.stringify(entry));
    }
  });
});
