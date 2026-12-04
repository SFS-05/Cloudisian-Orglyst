import {describe, test} from "node:test";
import assert from "node:assert/strict";
import {
  PermissionAnalysisService, PERMISSION_MODES, PERMISSION_STATES,
  CacheStore, MemoryStorage, SalesforceError, ERROR_CATEGORIES,
  buildPermissionExplainContext
} from "../../addon/shared/index.js";

const ids = {
  john: "005000000000001",
  jane: "005000000000002",
  profile: "00e000000000001",
  profileSet: "0PS000000000001",
  sales: "0PS000000000002",
  duplicate: "0PS000000000003"
};

function sourceRecords() {
  return [
    {Id: ids.profileSet,
      Name: "Standard",
      Label: "Standard",
      IsOwnedByProfile: true,
      ProfileId: ids.profile,
      Profile: {Name: "Standard"},
      PermissionsModifyAllData: false,
      PermissionsViewAllData: false,
      PermissionsManageUsers: false,
      PermissionsCustomizeApplication: false,
      PermissionsApiEnabled: true},
    {Id: ids.sales,
      Name: "Sales_Admin",
      Label: "Sales Admin",
      IsOwnedByProfile: false,
      PermissionsModifyAllData: true,
      PermissionsViewAllData: true,
      PermissionsManageUsers: false,
      PermissionsCustomizeApplication: true,
      PermissionsApiEnabled: true},
    {Id: ids.duplicate,
      Name: "Account_Editor",
      Label: "Account Editor",
      IsOwnedByProfile: false,
      PermissionsModifyAllData: false,
      PermissionsViewAllData: false,
      PermissionsManageUsers: false,
      PermissionsCustomizeApplication: false,
      PermissionsApiEnabled: false}
  ];
}

function objectRows() {
  return [
    {Id: "110000000000001",
      ParentId: ids.profileSet,
      SobjectType: "Account",
      PermissionsRead: true,
      PermissionsCreate: false,
      PermissionsEdit: false,
      PermissionsDelete: false,
      PermissionsViewAllRecords: false,
      PermissionsModifyAllRecords: false},
    {Id: "110000000000002",
      ParentId: ids.sales,
      SobjectType: "Account",
      PermissionsRead: true,
      PermissionsCreate: true,
      PermissionsEdit: true,
      PermissionsDelete: false,
      PermissionsViewAllRecords: false,
      PermissionsModifyAllRecords: false},
    {Id: "110000000000003",
      ParentId: ids.duplicate,
      SobjectType: "Account",
      PermissionsRead: true,
      PermissionsCreate: false,
      PermissionsEdit: true,
      PermissionsDelete: false,
      PermissionsViewAllRecords: false,
      PermissionsModifyAllRecords: false}
  ];
}

function fieldRows() {
  return [
    {Id: "111000000000001",
      ParentId: ids.profileSet,
      SobjectType: "Account",
      Field: "Account.Secret__c",
      PermissionsRead: true,
      PermissionsEdit: false},
    {Id: "111000000000002",
      ParentId: ids.sales,
      SobjectType: "Account",
      Field: "Account.Secret__c",
      PermissionsRead: true,
      PermissionsEdit: true}
  ];
}

function fakeCapabilities({fail = {}, assignments = null, sources = null, objects = null, fields = null} = {}) {
  const calls = [];
  const allSources = sources || sourceRecords();
  const allObjects = objects || objectRows();
  const allFields = fields || fieldRows();
  const allAssignments = assignments || [
    {Id: "0Pa000000000001",
      AssigneeId: ids.john,
      Assignee: {Id: ids.john,
        Name: "John Smith",
        Username: "john@example.com",
        Email: "john@example.com",
        IsActive: true},
      PermissionSetId: ids.sales,
      PermissionSet: {Name: "Sales_Admin", Label: "Sales Admin", IsOwnedByProfile: false}},
    {Id: "0Pa000000000002",
      AssigneeId: ids.john,
      Assignee: {Id: ids.john,
        Name: "John Smith",
        Username: "john@example.com",
        Email: "john@example.com",
        IsActive: true},
      PermissionSetId: ids.duplicate,
      PermissionSet: {Name: "Account_Editor", Label: "Account Editor", IsOwnedByProfile: false}}
  ];
  const cap = {calls};
  cap.searchPermissionUsers = async term => ({records: [{Id: ids.john,
    Name: `John ${term}`,
    Username: "john@example.com",
    IsActive: true,
    UserRoleId: "00E000000000001",
    UserRole: {Name: "Sales Manager"},
    ProfileId: ids.profile,
    Profile: {Name: "Standard"}}]});
  cap.listPermissionUsers = async () => ({records: [{Id: ids.john,
    Name: "John Smith",
    Username: "john@example.com",
    IsActive: true,
    UserType: "Standard",
    UserRoleId: "00E000000000001",
    UserRole: {Name: "Sales Manager"},
    ProfileId: ids.profile,
    Profile: {Name: "Standard"}}, {Id: ids.jane,
    Name: "Jane Doe",
    Username: "jane@example.com",
    IsActive: false,
    UserType: "Standard",
    UserRoleId: "00E000000000002",
    UserRole: {Name: "Sales Representative"},
    ProfileId: ids.profile,
    Profile: {Name: "Standard"}}]});
  cap.searchPermissionObjects = async () => ({records: [{DurableId: "Account", QualifiedApiName: "Account", Label: "Account"}]});
  // Salesforce's real shape: a custom field's DurableId holds its Id, not its name.
  cap.searchPermissionFields = async () => ({records: [{DurableId: "Account.00N000000000009",
    QualifiedApiName: "Secret__c",
    Label: "Secret",
    EntityDefinition: {QualifiedApiName: "Account"}}]});
  cap.getPermissionUser = async () => ({records: [{Id: ids.john,
    Name: "John Smith",
    Username: "john@example.com",
    Email: "john@example.com",
    IsActive: true,
    UserType: "Standard",
    UserRoleId: "00E000000000001",
    UserRole: {Name: "Sales Manager"},
    ProfileId: ids.profile,
    Profile: {Name: "Standard"}}]});
  cap.getPermissionAssignments = async () => {
    calls.push("assignments:user");
    if (fail.assignments) throw fail.assignments;
    return {records: allAssignments};
  };
  cap.getProfilePermissionSet = async () => {
    calls.push("profile");
    if (fail.profile) throw fail.profile;
    return {records: [allSources[0]]};
  };
  cap.getPermissionSetDetails = async batch => {
    calls.push({method: "details", batch});
    if (fail.details) throw fail.details;
    return {records: allSources.filter(item => batch.includes(item.Id))};
  };
  cap.getObjectPermissions = async batch => {
    calls.push({method: "objects", batch});
    if (fail.objects) throw fail.objects;
    return {records: allObjects.filter(item => batch.includes(item.ParentId))};
  };
  cap.getFieldPermissions = async batch => {
    calls.push({method: "fields", batch});
    if (fail.fields) throw fail.fields;
    return {records: allFields.filter(item => batch.includes(item.ParentId))};
  };
  cap.getObjectPermissionSources = async () => {
    calls.push("sources:object");
    if (fail.permissionRows) throw fail.permissionRows;
    return {records: allObjects};
  };
  cap.getFieldPermissionSources = async () => ({records: allFields});
  cap.getSystemPermissionSources = async field => ({records: allSources.filter(item => item[field] === true)});
  cap.getPermissionAssignmentsForSets = async batch => {
    calls.push({method: "assignmentSets", batch});
    if (fail.assignmentSets) throw fail.assignmentSets;
    return {records: allAssignments.filter(item => batch.includes(item.PermissionSetId))};
  };
  cap.getUsersByProfileIds = async batch => {
    calls.push({method: "profileUsers", batch});
    if (fail.profileUsers) throw fail.profileUsers;
    return {records: batch.includes(ids.profile) ? [{Id: ids.jane,
      Name: "Jane Doe",
      Username: "jane@example.com",
      Email: "jane@example.com",
      IsActive: true,
      ProfileId: ids.profile,
      Profile: {Name: "Standard"}}] : []};
  };
  return cap;
}

describe("Permission Analysis service", () => {
  test("User mode combines Profile and PermissionSetAssignment grants with source traces", async () => {
    const report = await new PermissionAnalysisService({capabilities: fakeCapabilities(), orgId: "org"}).analyze({
      mode: PERMISSION_MODES.USER, subject: ids.john, fieldApiName: "Account.Secret__c"
    });
    assert.equal(report.subject.profileName, "Standard");
    assert.equal(report.subject.roleName, "Sales Manager");
    assert.equal(report.subject.userType, "Standard");
    assert.equal(report.sources.filter(item => item.isProfile).length, 1);
    assert.equal(report.sources.filter(item => !item.isProfile).length, 2);
    const account = report.objects.find(item => item.target.apiName === "Account");
    assert.equal(account.permissions.read.state, PERMISSION_STATES.GRANTED);
    assert.equal(account.permissions.edit.state, PERMISSION_STATES.GRANTED);
    assert.equal(account.permissions.edit.sources.length, 2);
    assert.equal(report.fields[0].permissions.edit.state, PERMISSION_STATES.GRANTED);
    assert.ok(report.relationships.some(item => item.sourceComponent.type === "User" && item.targetComponent.type === "Profile"));
    assert.ok(report.relationships.some(item => item.sourceComponent.type === "User" && item.targetComponent.type === "PermissionSet"));
  });

  test("duplicate grants yield one effective permission with multiple evidence sources", async () => {
    const report = await new PermissionAnalysisService({capabilities: fakeCapabilities()}).analyze({
      mode: PERMISSION_MODES.USER, subject: ids.john
    });
    const edit = report.objects.find(item => item.target.apiName === "Account").permissions.edit;
    assert.equal(edit.state, PERMISSION_STATES.GRANTED);
    assert.deepEqual(new Set(edit.sources.map(item => item.component.apiName)), new Set(["Sales_Admin", "Account_Editor"]));
    assert.equal(report.fields[0].target.apiName, "Account.Secret__c");
    assert.equal(report.sourceStates.fieldPermissions.state, "available");
  });

  test("explicit false is Not Granted, never Denied", async () => {
    const cap = fakeCapabilities({assignments: [],
      sources: sourceRecords().slice(0, 1),
      objects: objectRows().slice(0, 1),
      fields: fieldRows().slice(0, 1)});
    const report = await new PermissionAnalysisService({capabilities: cap}).analyze({
      mode: PERMISSION_MODES.USER, subject: ids.john, fieldApiName: "Account.Secret__c"
    });
    assert.equal(report.objects[0].permissions.edit.state, PERMISSION_STATES.NOT_GRANTED);
    assert.equal(report.fields[0].permissions.edit.state, PERMISSION_STATES.NOT_GRANTED);
    assert.doesNotMatch(JSON.stringify(report), /denied/i);
  });

  test("an assignment-source failure preserves positive Profile grants but makes missing grants Unknown", async () => {
    const report = await new PermissionAnalysisService({capabilities: fakeCapabilities({fail: {
      assignments: new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "assignment denied")
    }})}).analyze({mode: PERMISSION_MODES.USER, subject: ids.john});
    assert.equal(report.status, "partial");
    assert.equal(report.objects[0].permissions.read.state, PERMISSION_STATES.GRANTED);
    assert.equal(report.objects[0].permissions.edit.state, PERMISSION_STATES.UNKNOWN);
    assert.equal(report.sourceStates.assignments.state, "unavailable");
  });

  test("Object mode answers who has access and retains Profile/Permission Set provenance", async () => {
    const report = await new PermissionAnalysisService({capabilities: fakeCapabilities()}).analyze({
      mode: PERMISSION_MODES.OBJECT, subject: "Account"
    });
    assert.equal(report.entries.length, 2);
    assert.equal(report.summary.Edit, 1);
    const john = report.entries.find(item => item.subject.component.id === ids.john);
    assert.equal(john.access.permissions.edit.state, PERMISSION_STATES.GRANTED);
    assert.ok(john.access.permissions.edit.sources.some(item => item.component.apiName === "Sales_Admin"));
    const jane = report.entries.find(item => item.subject.component.id === ids.jane);
    assert.equal(jane.access.permissions.edit.state, PERMISSION_STATES.NOT_GRANTED);
  });

  test("Field mode keeps Read and Edit separate", async () => {
    const report = await new PermissionAnalysisService({capabilities: fakeCapabilities()}).analyze({
      mode: PERMISSION_MODES.FIELD, subject: "Account.Secret__c"
    });
    assert.equal(report.summary.Read, 2);
    assert.equal(report.summary.Edit, 1);
    assert.equal(report.entries.find(item => item.subject.component.id === ids.jane).access.permissions.edit.state,
      PERMISSION_STATES.NOT_GRANTED);
  });

  test("Permission mode identifies evidence-backed high privilege users", async () => {
    const report = await new PermissionAnalysisService({capabilities: fakeCapabilities()}).analyze({
      mode: PERMISSION_MODES.PERMISSION, subject: "ModifyAllData"
    });
    assert.equal(report.finding, "High privilege");
    assert.equal(report.entries.length, 1);
    assert.equal(report.entries[0].permission.state, PERMISSION_STATES.GRANTED);
    assert.equal(report.entries[0].permission.sources[0].component.apiName, "Sales_Admin");
  });

  test("failed permission row query is an error, not a no-access result", async () => {
    const service = new PermissionAnalysisService({capabilities: fakeCapabilities({fail: {
      permissionRows: new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "object permissions unavailable")
    }})});
    await assert.rejects(() => service.analyze({mode: PERMISSION_MODES.OBJECT, subject: "Account"}),
      error => error.category === ERROR_CATEGORIES.AUTHORIZATION);
  });

  test("partial user resolution is explicit and never changes missing evidence into Not Granted", async () => {
    const report = await new PermissionAnalysisService({capabilities: fakeCapabilities({fail: {
      profileUsers: new SalesforceError(ERROR_CATEGORIES.SERVER_ERROR, "profile users unavailable")
    }})}).analyze({mode: PERMISSION_MODES.OBJECT, subject: "Account"});
    assert.equal(report.status, "partial");
    assert.equal(report.sourceStates.profileUsers.state, "unavailable");
    assert.equal(report.entries.some(item => Object.values(item.access.permissions)
      .some(permission => permission.state === PERMISSION_STATES.UNKNOWN)), true);
  });

  test("cache deduplicates analysis and failed refresh preserves the last result as stale", async () => {
    const cap = fakeCapabilities();
    const service = new PermissionAnalysisService({capabilities: cap,
      cacheStore: new CacheStore({backend: new MemoryStorage()})});
    const first = await service.analyze({mode: PERMISSION_MODES.OBJECT, subject: "Account"});
    const calls = cap.calls.length;
    const cached = await service.analyze({mode: PERMISSION_MODES.OBJECT, subject: "Account"});
    assert.equal(cached.cacheState, "fresh");
    assert.equal(cap.calls.length, calls);
    cap.getObjectPermissionSources = async () => { throw new Error("refresh failed"); };
    const stale = await service.analyze({mode: PERMISSION_MODES.OBJECT, subject: "Account", forceRefresh: true});
    assert.equal(stale.cacheState, "stale");
    assert.equal(stale.entries.length, first.entries.length);
    assert.match(stale.refreshError.message, /refresh failed/);
  });

  test("source resolution batches more than 200 permission sets with bounded sequential requests", async () => {
    const sources = Array.from({length: 201}, (_, index) => ({Id: `0PS${String(index).padStart(12, "0")}`,
      Name: `Set_${index}`,
      Label: `Set ${index}`,
      IsOwnedByProfile: false}));
    const objects = sources.map((source, index) => ({Id: `110${String(index).padStart(12, "0")}`,
      ParentId: source.Id,
      SobjectType: "Account",
      PermissionsRead: true,
      PermissionsEdit: false}));
    const cap = fakeCapabilities({sources, objects, assignments: []});
    await new PermissionAnalysisService({capabilities: cap}).analyze({mode: PERMISSION_MODES.OBJECT, subject: "Account"});
    const batches = cap.calls.filter(item => item.method === "details").map(item => item.batch.length);
    assert.deepEqual(batches, [200, 1]);
  });

  test("search is mode-specific and system permissions are an explicit supported list", async () => {
    const service = new PermissionAnalysisService({capabilities: fakeCapabilities()});
    assert.equal((await service.search(PERMISSION_MODES.USER, "Smith"))[0].type, "User");
    const directory = await service.search(PERMISSION_MODES.USER, "users");
    assert.deepEqual(directory.map(item => [item.label, item.active, item.roleName]), [
      ["John Smith", true, "Sales Manager"],
      ["Jane Doe", false, "Sales Representative"]
    ]);
    assert.equal((await service.search(PERMISSION_MODES.OBJECT, "Acc"))[0].apiName, "Account");
    const [field] = await service.search(PERMISSION_MODES.FIELD, "Secret");
    assert.equal(field.apiName, "Account.Secret__c", "Object.Field by name, never the custom field's Id (Account.00N...)");
    assert.equal(field.id, "Account.Secret__c", "the permission queries take the name");
    assert.deepEqual((await service.search(PERMISSION_MODES.PERMISSION, "modify all")).map(item => item.id), ["ModifyAllData"]);
  });

  test("Explain Access context contains verified evidence but no credentials or raw records", async () => {
    const report = await new PermissionAnalysisService({capabilities: fakeCapabilities()}).analyze({
      mode: PERMISSION_MODES.USER, subject: ids.john
    });
    const context = buildPermissionExplainContext(report);
    assert.equal(context.feature, "Permission Analysis");
    assert.ok(context.evidence.length > 0);
    assert.equal(JSON.stringify(context).includes("sessionId"), false);
    assert.equal(JSON.stringify(context).includes("accessToken"), false);
  });

  test("malicious Salesforce strings remain inert normalized text", async () => {
    const malicious = '<img src=x onerror="globalThis.permissionPwned=true">';
    const cap = fakeCapabilities();
    cap.getPermissionUser = async () => ({records: [{Id: ids.john,
      Name: malicious,
      Username: "john@example.com",
      IsActive: true,
      ProfileId: ids.profile,
      Profile: {Name: "Standard"}}]});
    const report = await new PermissionAnalysisService({capabilities: cap}).analyze({
      mode: PERMISSION_MODES.USER, subject: ids.john
    });
    assert.equal(report.subject.component.label, malicious);
    assert.equal(globalThis.permissionPwned, undefined);
  });
});
