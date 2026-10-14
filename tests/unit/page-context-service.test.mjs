import {describe, test} from "node:test";
import assert from "node:assert/strict";
import {detectPageContext, PageContextService, PAGE_KINDS, SalesforceError, ERROR_CATEGORIES} from "../../addon/shared/index.js";

const host = "https://acme.lightning.force.com";
const setup = "https://acme.my.salesforce-setup.com";
const ids = {
  account: "001000000000001AAA",
  me: "005000000000001AAA",
  other: "005000000000002AAA",
  flowVersion: "301000000000001AAA",
  flowDefinition: "300000000000001AAA",
  permissionSet: "0PS000000000001AAA",
  profile: "00e000000000001AAA",
  customObject: "01I000000000001AAA",
  customField: "00N000000000001AAA",
  queue: "00G000000000001AAA"
};

describe("This Page: page detection", () => {
  const cases = [
    [`${host}/lightning/r/Account/${ids.account}/view`, {kind: PAGE_KINDS.RECORD, recordId: ids.account, objectApiName: "Account"}],
    [`${host}/lightning/r/User/${ids.other}/view`, {kind: PAGE_KINDS.USER, userId: ids.other}],
    [`${setup}/lightning/setup/ManageUsers/page?address=${encodeURIComponent(`/${ids.other}?noredirect=1`)}`,
      {kind: PAGE_KINDS.USER, userId: ids.other}],
    [`${host}/builder_platform_interaction/flowBuilder.app?flowId=${ids.flowVersion}`,
      {kind: PAGE_KINDS.FLOW, flowVersionId: ids.flowVersion}],
    [`${setup}/lightning/setup/Flows/page?address=${encodeURIComponent(`/${ids.flowDefinition}`)}`,
      {kind: PAGE_KINDS.FLOW, flowDefinitionId: ids.flowDefinition}],
    [`${setup}/lightning/setup/ObjectManager/Account/Details/view`, {kind: PAGE_KINDS.OBJECT, objectRef: "Account"}],
    [`${setup}/lightning/setup/ObjectManager/${ids.customObject}/Details/view`, {kind: PAGE_KINDS.OBJECT, objectRef: ids.customObject}],
    [`${setup}/lightning/setup/ObjectManager/Account/FieldsAndRelationships/Industry/view`,
      {kind: PAGE_KINDS.FIELD, objectRef: "Account", fieldRef: "Industry"}],
    [`${setup}/lightning/setup/ObjectManager/Account/FieldsAndRelationships/${ids.customField}/view`,
      {kind: PAGE_KINDS.FIELD, objectRef: "Account", fieldRef: ids.customField}],
    [`${setup}/lightning/setup/ObjectManager/Account/FieldsAndRelationships/view`, {kind: PAGE_KINDS.OBJECT, objectRef: "Account"}],
    [`${setup}/lightning/setup/PermSets/${ids.permissionSet}/summary`, {kind: PAGE_KINDS.PERMISSION_SET, permissionSetId: ids.permissionSet}],
    [`${setup}/lightning/setup/EnhancedProfiles/page?address=${encodeURIComponent(`/${ids.profile}`)}`,
      {kind: PAGE_KINDS.PROFILE, profileId: ids.profile}],
    [`${host}/lightning/o/Opportunity/list?filterName=Recent`, {kind: PAGE_KINDS.OBJECT, objectRef: "Opportunity"}],
    ["https://acme.my.salesforce.com/001000000000001", {kind: PAGE_KINDS.RECORD, recordId: "001000000000001", objectApiName: null}],
    [`${host}/lightning/page/home`, {kind: PAGE_KINDS.HOME}],
    [`${setup}/lightning/setup/SetupOneHome/home`, {kind: PAGE_KINDS.HOME}],
    ["not a url", {kind: PAGE_KINDS.HOME}],
    [`${host}/lightning/r/Account/${ids.account}'OR'1/view`, {kind: PAGE_KINDS.HOME}]
  ];
  for (const [url, expected] of cases) {
    test(`${expected.kind}: ${url.replace(/^https:\/\/[^/]+/, "")}`, () => {
      assert.deepEqual(detectPageContext(url), expected);
    });
  }
});

function fakes({fail = {}} = {}) {
  const calls = [];
  const guard = (key, value) => {
    calls.push(key);
    if (fail[key]) throw fail[key];
    return value;
  };
  const accountDescribe = {name: "Account",
    label: "Account",
    custom: false,
    queryable: true,
    createable: true,
    updateable: true,
    deletable: false,
    fields: [
      {name: "Id", label: "Account ID", type: "id", permissionable: false},
      {name: "Name", label: "Account Name", type: "string", nameField: true, nillable: false, createable: true, updateable: true},
      {name: "OwnerId", label: "Owner ID", type: "reference", relationshipName: "Owner"},
      {name: "RecordTypeId", label: "Record Type", type: "reference"},
      {name: "LastModifiedDate", type: "datetime"}, {name: "LastModifiedById", type: "reference"},
      {name: "Industry", label: "Industry", type: "picklist", nillable: true, updateable: false, permissionable: true},
      {name: "Region__c", label: "Region", type: "string", custom: true, nillable: true, updateable: true, permissionable: true}
    ]};
  const capabilities = {
    calls,
    apiVersion: "66.0",
    rest: async url => {
      // eslint-disable-next-line camelcase -- Salesforce userinfo field names
      if (url === "/services/oauth2/userinfo") return guard("userinfo", {user_id: ids.me, organization_id: "00D000000000001AAA", name: "Ada Admin"});
      if (url.includes("/limits/recordCount")) return guard("recordCount", {sObjects: [{name: "Account", count: 1234}]});
      throw new Error(`unexpected ${url}`);
    },
    describeObject: async name => guard(`describe:${name}`, name === "Account" || name === "Project__c"
      ? {...accountDescribe, name, label: name === "Project__c" ? "Project" : "Account", custom: name === "Project__c"} : null),
    describeGlobal: async () => guard("describeGlobal", {sobjects: [{name: "Account", keyPrefix: "001"}]}),
    queryTooling: async soql => {
      calls.push(`tooling:${soql.slice(0, 40)}`);
      if (/FROM CustomObject WHERE Id/.test(soql)) return {records: [{DeveloperName: "Project", NamespacePrefix: null}]};
      if (/FROM CustomField WHERE Id/.test(soql)) return {records: [{DeveloperName: "Region", NamespacePrefix: null}]};
      if (/FROM EntityDefinition/.test(soql)) return {records: [{DurableId: "Account"}]};
      if (/FROM ApexTrigger/.test(soql)) {
        if (fail.triggers) throw fail.triggers;
        return {records: [{Id: "01q000000000001AAA", Name: "AccountTrigger", Status: "Active"}]};
      }
      throw new Error(`unexpected tooling ${soql}`);
    },
    query: async soql => {
      calls.push(`query:${soql.slice(0, 50)}`);
      if (/FROM FlowDefinitionView WHERE TriggerObjectOrEventLabel/.test(soql)) {
        return {records: [{DurableId: ids.flowDefinition,
          ApiName: "Account_After_Save",
          Label: "Account After Save",
          TriggerType: "RecordAfterSave",
          IsActive: true,
          ActiveVersionId: ids.flowVersion}]};
      }
      if (/FROM FlowDefinitionView WHERE DurableId/.test(soql)) return {records: [{DurableId: ids.flowDefinition, ActiveVersionId: ids.flowVersion}]};
      if (/FROM Account WHERE Id/.test(soql)) {
        return {records: [{Id: ids.account,
          Name: "Acme",
          OwnerId: ids.me,
          Owner: {Name: "Ada Admin"},
          RecordType: {Name: "Customer"},
          LastModifiedDate: "2026-09-01T00:00:00.000+0000",
          LastModifiedBy: {Name: "Bob"}}]};
      }
      if (/FROM PermissionSetAssignment/.test(soql)) return {records: []};
      if (/FROM PermissionSet WHERE ProfileId/.test(soql)) return {records: [{Id: ids.permissionSet}]};
      throw new Error(`unexpected query ${soql}`);
    },
    getUserIdentity: async id => guard("identity", {records: [{Id: id, Name: "Ada Admin", UserRoleId: null}]}),
    getUserGroupMemberships: async () => guard("groups", {records: [{GroupId: ids.queue, Group: {Name: "Support", Type: "Queue"}}]}),
    getFlowVersion: async id => guard("flowVersion", {Id: id,
      DefinitionId: ids.flowDefinition,
      MasterLabel: "Account After Save",
      Definition: {DeveloperName: "Account_After_Save"},
      Status: "Active",
      VersionNumber: 4,
      ProcessType: "AutoLaunchedFlow",
      Metadata: {processType: "AutoLaunchedFlow",
        runInMode: "SystemModeWithoutSharing",
        isAdditionalPermissionRequiredToRun: false,
        start: {object: "Account", triggerType: "RecordAfterSave"},
        recordDeletes: [{name: "Remove_Old", label: "Remove old", object: "Task"}],
        subflows: [{name: "Notify", label: "Notify", flowName: "Notify_Owner"}]}}),
    getSetupEntityAccessForEntity: async () => guard("flowAccess", {records: [{ParentId: ids.permissionSet}]}),
    getLoginHistory: async (userId, {limit}) => guard("logins", {records: [
      {LoginTime: "2026-10-14T08:00:00.000+0000", Status: "Success", LoginType: "Application", Browser: "Chrome 140"},
      {LoginTime: "2026-10-13T08:00:00.000+0000", Status: "Invalid Password", LoginType: "Application", Browser: "Chrome 140"}
    ].slice(0, limit)}),
    countUserRecords: async (object) => {
      calls.push(`count:${object}`);
      if (fail.count === object) throw new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "No access to Case");
      return {totalSize: {Account: 12, Opportunity: 3, Case: 0, Lead: 7}[object]};
    }
  };
  const userAccess = {
    calls: [],
    loadCore: async (userId, options) => {
      userAccess.calls.push(["loadCore", userId, options.permissionKeys]);
      return {identity: {id: userId, name: "Ada Admin", profileName: "System Administrator"},
        sources: [{kind: "Profile"}, {kind: "Permission Set"}, {kind: "Permission Set Group"}],
        licenses: [],
        groups: [],
        risk: {items: [{label: "Modify All Data", category: "Data access", sources: ["Profile: System Administrator"]}],
          areas: [{area: "Data access", level: "Elevated"}]},
        coverage: "complete",
        retrievedAt: 1};
    },
    explainRecordAccess: async (core, recordId) => {
      userAccess.calls.push(["explain", core.identity.id, core.groups.map(group => group.name), recordId]);
      return {verdict: {read: true, edit: true, delete: false, maxAccessLevel: "Edit"},
        mechanisms: [{mechanism: "Owner"}],
        explanation: "Explained"};
    },
    permissionSetImpact: async id => ({id,
      label: "Sales Admin",
      apiName: "Sales_Admin",
      isProfile: false,
      systemPermissions: [{label: "Modify All Data", highImpact: true}, {label: "Run Flows", highImpact: false}],
      objects: [{object: "Account"}],
      users: [{active: true}, {active: false, viaGroup: "0PG000000000001AAA"}]})
  };
  return {capabilities, userAccess, service: new PageContextService({capabilities, userAccess, now: () => 42})};
}

describe("This Page: summaries", () => {
  test("a record: your own access from Salesforce's verdict, owner, and the automation that runs on it", async () => {
    const {service, userAccess} = fakes();
    const summary = await service.summarize(detectPageContext(`${host}/lightning/r/Account/${ids.account}/view`));
    assert.equal(summary.name, "Acme");
    assert.equal(summary.owner, "Ada Admin");
    assert.equal(summary.youOwnIt, true);
    assert.equal(summary.recordType, "Customer");
    assert.equal(summary.yourAccess.verdict.maxAccessLevel, "Edit");
    assert.deepEqual(userAccess.calls.find(call => call[0] === "explain"), ["explain", ids.me, ["Support"], ids.account]);
    assert.deepEqual(summary.automation.flows.map(flow => flow.apiName), ["Account_After_Save"]);
    assert.deepEqual(summary.automation.triggers.map(trigger => trigger.name), ["AccountTrigger"]);
  });

  test("one failing part (Apex triggers) does not break the card", async () => {
    const {service} = fakes({fail: {triggers: new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "No Tooling access")}});
    const summary = await service.summarize(detectPageContext(`${host}/lightning/o/Account/list?filterName=Recent`));
    assert.equal(summary.automation.triggers, null);
    assert.match(summary.automation.triggersError.message, /No Tooling access/);
    assert.equal(summary.automation.flows.length, 1);
  });

  test("an object: your access from describe, record count, fields, and a custom object Id resolved to its API name", async () => {
    const {service} = fakes();
    const account = await service.summarize({kind: PAGE_KINDS.OBJECT, objectRef: "Account"});
    assert.deepEqual(account.yourAccess, {read: true, create: true, edit: true, delete: false});
    assert.equal(account.recordCount, 1234);
    assert.equal(account.customFieldCount, 1);
    // The dashboard's field mix and key numbers come from the same describe.
    assert.deepEqual(account.fieldMix.map(item => [item.group, item.count]),
      [["Lookup", 3], ["Text", 2], ["Date & time", 1], ["Other", 1], ["Picklist", 1]]);
    assert.equal(account.requiredFieldCount, 1);
    assert.equal(account.lookupCount, 3);
    assert.equal(account.recordTypeCount, 0);
    const project = await service.summarize({kind: PAGE_KINDS.OBJECT, objectRef: ids.customObject});
    assert.equal(project.objectApiName, "Project__c");
    assert.equal(project.label, "Project");
  });

  test("a field: visible or hidden from you, editable or not, with custom field Ids resolved", async () => {
    const {service} = fakes();
    const industry = await service.summarize({kind: PAGE_KINDS.FIELD, objectRef: "Account", fieldRef: "Industry"});
    assert.deepEqual(industry.yourAccess, {read: true, edit: false});
    const region = await service.summarize({kind: PAGE_KINDS.FIELD, objectRef: "Account", fieldRef: ids.customField});
    assert.equal(region.fieldApiName, "Region__c");
    assert.equal(region.yourAccess.edit, true);
    assert.equal(region.custom, true);
    assert.equal(region.formulaText, null);
    assert.equal(industry.type, "picklist");
    const hidden = await service.summarize({kind: PAGE_KINDS.FIELD, objectRef: "Account", fieldRef: "Secret__c"});
    assert.equal(hidden.visible, false);
    assert.deepEqual(hidden.yourAccess, {read: false, edit: false});
  });

  test("a flow: version, trigger, restriction, explicit access and Flow Intelligence findings (highest first)", async () => {
    const {service} = fakes();
    const summary = await service.summarize({kind: PAGE_KINDS.FLOW, flowDefinitionId: ids.flowDefinition});
    assert.equal(summary.flowVersionId, ids.flowVersion);
    assert.equal(summary.triggerObject, "Account");
    assert.equal(summary.restricted, false);
    assert.equal(summary.runInMode, "SystemModeWithoutSharing");
    assert.equal(summary.explicitAccessSources, 1);
    assert.ok(summary.findings.some(finding => finding.title === "Record deletion present"));
    assert.equal(summary.findings[0].severity, "medium", "medium findings come before low ones");
    assert.ok(summary.severityCounts.medium >= 1);
    assert.equal(summary.severityCounts.high, 0);
  });

  test("a user page uses the light User Access core (only the permissions the summary shows)", async () => {
    const {service, userAccess} = fakes();
    const summary = await service.summarize({kind: PAGE_KINDS.USER, userId: ids.other});
    assert.equal(summary.identity.profileName, "System Administrator");
    assert.equal(summary.permissionSets, 1);
    assert.equal(summary.permissionSetGroups, 1);
    assert.deepEqual(summary.highImpact.map(item => item.label), ["Modify All Data"]);
    const keys = userAccess.calls[0][2];
    for (const key of ["ModifyAllData", "ManageUsers", "RunFlow", "ManageFlow", "ApiUserOnly", "CustomizeApplication"]) {
      assert.ok(keys.includes(key), `${key} is requested: every high-impact and access-area permission`);
    }
    assert.ok(keys.length < 60, "not every system permission in the org");
  });

  test("a permission set and a profile show what they grant and to how many users", async () => {
    const {service} = fakes();
    const set = await service.summarize({kind: PAGE_KINDS.PERMISSION_SET, permissionSetId: ids.permissionSet});
    assert.deepEqual([set.users, set.activeUsers, set.viaGroups, set.systemPermissions], [2, 1, 1, 2]);
    assert.deepEqual(set.highImpact, ["Modify All Data"]);
    const profile = await service.summarize({kind: PAGE_KINDS.PROFILE, profileId: ids.profile});
    assert.equal(profile.kind, PAGE_KINDS.PROFILE);
    assert.equal(profile.label, "Sales Admin");
  });

  test("You: your own dashboard, with owned records per object and a failure on one object only", async () => {
    const {service} = fakes({fail: {count: "Case"}});
    const mine = await service.summarize({kind: PAGE_KINDS.HOME});
    assert.equal(mine.me.id, ids.me);
    assert.equal(mine.identity.name, "Ada Admin");
    const owned = Object.fromEntries(mine.owned.map(item => [item.object, item]));
    assert.equal(owned.Account.owned, 12);
    assert.equal(owned.Case.owned, null);
    assert.match(owned.Case.error.message, /No access to Case/);
    // Your own recent sign-ins, newest first, failures included.
    assert.deepEqual(mine.logins.map(login => login.status), ["Success", "Invalid Password"]);
    assert.equal(mine.loginsError, null);
  });
});
