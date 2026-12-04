import {describe, test} from "node:test";
import assert from "node:assert/strict";
import {
  AccessPathService, ACCESS_KINDS, PATH_KINDS, accessPaths, accessPathsCsv, accessLevels, defaultLevel, accessNotes,
  ERROR_CATEGORIES, SalesforceError
} from "../../addon/shared/index.js";

// Ids as Salesforce returns them (18 characters).
const ps = {profile: "0PS000000000001AAA",
  salesOps: "0PS000000000002AAA",
  legacy: "0PS000000000003AAA",
  salesBundle: "0PS000000000004AAA",
  supportBundle: "0PS000000000005AAA"};
const groups = {sales: "0PG000000000001AAA", support: "0PG000000000002AAA"};
const muting = "0QM000000000001AAA";
const profileId = "00e000000000001AAA";

const objectRow = (parentId, read, edit) => ({Id: `110${parentId.slice(3)}`,
  ParentId: parentId,
  SobjectType: "Account",
  PermissionsRead: read,
  PermissionsCreate: false,
  PermissionsEdit: edit,
  PermissionsDelete: false,
  PermissionsViewAllRecords: false,
  PermissionsModifyAllRecords: false});

/** PermissionSet rows as the identity query returns them: profiles, regular sets and groups' combined sets. */
const details = {
  [ps.profile]: {Id: ps.profile,
    Name: "X00e000000000001",
    Label: "00e000000000001",
    IsOwnedByProfile: true,
    ProfileId: profileId,
    Profile: {Name: "Standard User"},
    Type: "Profile",
    PermissionSetGroupId: null,
    HasActivationRequired: false},
  [ps.salesOps]: {Id: ps.salesOps, Name: "Sales_Ops", Label: "Sales Ops", IsOwnedByProfile: false, Type: "Regular", PermissionSetGroupId: null, HasActivationRequired: false},
  [ps.legacy]: {Id: ps.legacy, Name: "Legacy", Label: "Legacy Access", IsOwnedByProfile: false, Type: "Session", PermissionSetGroupId: null, HasActivationRequired: true},
  [ps.salesBundle]: {Id: ps.salesBundle, Name: "PSG_Sales", Label: "Sales Bundle", IsOwnedByProfile: false, Type: "Group", PermissionSetGroupId: groups.sales},
  [ps.supportBundle]: {Id: ps.supportBundle,
    Name: "PSG_Support",
    Label: "Support Bundle",
    IsOwnedByProfile: false,
    Type: "Group",
    PermissionSetGroupId: groups.support,
    PermissionsModifyAllData: false}
};

const user = (id, name, active = true) => ({Id: id, Name: name, Username: `${name.toLowerCase().replace(/\W+/g, ".")}@x.test`, IsActive: active, ProfileId: profileId});
const assignment = (userId, name, permissionSetId, groupId = null, active = true) => ({Id: `0Pa${userId.slice(3)}${permissionSetId.slice(-3)}`,
  AssigneeId: userId,
  Assignee: {Name: name, Username: `${name.toLowerCase()}@x.test`, IsActive: active},
  PermissionSetId: permissionSetId,
  PermissionSetGroupId: groupId});

function fakeCapabilities({fail = {}, objectRows = null, setupRows = null, systemRows = null} = {}) {
  const calls = [];
  const guard = (key, value) => {
    calls.push(key);
    if (fail[key]) throw fail[key];
    return value;
  };
  return {
    calls,
    getObjectPermissionSources: async () => guard("object", {records: objectRows ?? [objectRow(ps.profile, true, false), objectRow(ps.salesOps, true, true),
      objectRow(ps.legacy, true, true), objectRow(ps.salesBundle, true, true),
      // Support Bundle's muting permission set removes Edit: its combined set says false.
      objectRow(ps.supportBundle, true, false)]}),
    getFieldPermissionSources: async () => guard("field", {records: []}),
    getSystemPermissionSources: async () => guard("system", {records: systemRows ?? [{...details[ps.salesOps], PermissionsModifyAllData: true}]}),
    getSetupEntityAccessForEntity: async () => guard("setup", {records: setupRows ?? [{ParentId: ps.profile}, {ParentId: ps.salesBundle}]}),
    getPermissionSetDetails: async (ids, options) => guard("details", {records: ids.map(id => details[id]).filter(Boolean)
      .map(record => (options?.systemPermissionFields ? {...record, PermissionsModifyAllData: false} : record))}),
    getGroupsContainingPermissionSets: async ids => guard("containing", {records: [
      {PermissionSetGroupId: groups.sales, PermissionSetId: ps.salesOps},
      {PermissionSetGroupId: groups.support, PermissionSetId: ps.legacy}].filter(row => ids.includes(row.PermissionSetId))}),
    getPermissionSetGroupStructure: async ids => guard("structure", {
      groups: [{Id: groups.sales, DeveloperName: "Sales_Bundle", MasterLabel: "Sales Bundle", Status: "Updated"},
        {Id: groups.support, DeveloperName: "Support_Bundle", MasterLabel: "Support Bundle", Status: "Updated"}].filter(row => ids.includes(row.Id)),
      components: [{PermissionSetGroupId: groups.sales, PermissionSetId: ps.salesOps}, {PermissionSetGroupId: groups.support, PermissionSetId: ps.legacy},
        {PermissionSetGroupId: groups.support, PermissionSetId: muting}],
      combined: [{Id: ps.salesBundle, PermissionSetGroupId: groups.sales}, {Id: ps.supportBundle, PermissionSetGroupId: groups.support}],
      muting: [{Id: muting, DeveloperName: "No_Edit", MasterLabel: "No Edit"}]}),
    getUsersByProfileIds: async () => guard("profileUsers", {records: [user("005000000000001AAA", "Ann"), user("005000000000002AAA", "Ben", false)]}),
    getPermissionAssignmentsForSets: async ids => guard("assignments", {records: [
      assignment("005000000000003AAA", "Cara", ps.salesOps),
      // Ann has Sales Ops too: two paths, counted once.
      assignment("005000000000001AAA", "Ann", ps.salesOps),
      assignment("005000000000004AAA", "Dan", ps.salesBundle, groups.sales),
      assignment("005000000000005AAA", "Eve", ps.supportBundle, groups.support)].filter(row => ids.includes(row.PermissionSetId))}),
    searchMetadataComponents: async (type, term) => guard(`search:${type}`, {records: {
      ApexClass: [{Id: "01p000000000001AAA", Name: "AccountService", NamespacePrefix: null}],
      ApexPage: [{Id: "066000000000001AAA", Name: "InvoicePage", MasterLabel: "Invoice", NamespacePrefix: "acme"}],
      Flow: [{DurableId: "300000000000001AAA", ApiName: "Approve_Refund", Label: "Approve Refund"},
        // A flow Salesforce provides: its DurableId is its namespaced name.
        {DurableId: "standard_approvals__EvaluateApproval", ApiName: "EvaluateApproval", NamespacePrefix: "standard_approvals", Label: "Evaluate Approval Requests"}]
    }[type] || [],
    term}),
    searchCustomPermissions: async term => guard("customPermissions", {records: [{Id: "0CP000000000001AAA", DeveloperName: "Approve_Refunds", MasterLabel: "Approve refunds"}],
      term})
  };
}

async function analyzeAccount(options) {
  const service = new AccessPathService({capabilities: fakeCapabilities(options), now: () => 1000});
  return service.analyze({kind: ACCESS_KINDS.OBJECT, subject: {apiName: "Account", label: "Account"}});
}

const summaryOf = (report, level, options) => accessPaths(report, level, options).summary;
const pathsOf = (report, level, options) => accessPaths(report, level, options).paths
  .map(path => `${path.kind}: ${path.chain.map(step => step.label).join(" > ")} (${path.counts.active}/${path.counts.total})`);

describe("Who has access: the paths to an object", () => {
  test("Edit: a permission set assigned directly, a group that passes it on, and a group whose muting removes it", async () => {
    const report = await analyzeAccount();
    assert.equal(report.status, "complete");
    assert.deepEqual(pathsOf(report, "edit"), [
      "permissionSet: Sales Ops (2/2)",
      "group: Sales Bundle > Sales Ops (1/1)",
      "permissionSet: Legacy Access (0/0)",
      "notPassed: Support Bundle > Legacy Access (1/1)"]);
    const muted = accessPaths(report, "edit").paths.find(path => path.kind === PATH_KINDS.NOT_PASSED);
    assert.equal(muted.reason, "Muted by No Edit: the group removes it from its users.");
    assert.deepEqual(muted.users.map(user => user.name), ["Eve"], "Eve is assigned the group, but gets no Edit through it");
    // Ann has Sales Ops and her profile: counted once. Eve's group does not pass Edit on.
    assert.deepEqual(summaryOf(report, "edit"), {users: 3, active: 3, inactive: 0, profiles: 0, permissionSets: 2, groups: 1, notPassed: 1});
    const legacy = accessPaths(report, "edit").paths.find(path => path.label === "Legacy Access");
    assert.equal(legacy.source.session, true, "a session-based permission set says so");
    assert.deepEqual(accessPaths(report, "edit").paths.find(path => path.label === "Sales Ops").alsoIn, ["Sales Bundle"]);
  });

  test("Read: the profile path too, and the muted group passes Read on; active users only", async () => {
    const report = await analyzeAccount();
    assert.deepEqual(pathsOf(report, "read"), [
      "permissionSet: Sales Ops (2/2)",
      "profile: Standard User (1/2)",
      "group: Sales Bundle > Sales Ops (1/1)",
      "group: Support Bundle > Legacy Access (1/1)",
      "permissionSet: Legacy Access (0/0)"]);
    assert.deepEqual(summaryOf(report, "read"), {users: 5, active: 4, inactive: 1, profiles: 1, permissionSets: 2, groups: 2, notPassed: 0});
    const profile = accessPaths(report, "read", {activeOnly: true}).paths.find(path => path.kind === PATH_KINDS.PROFILE);
    assert.deepEqual(profile.users.map(user => user.name), ["Ann"], "Ben is inactive");
    assert.deepEqual(profile.counts, {total: 2, active: 1, inactive: 1}, "the counts still say how many are left out");
  });

  test("CSV: one row per user per path, with the path and whether it gives access; formula-like names are neutralized", async () => {
    const report = await analyzeAccount();
    const csv = accessPathsCsv(report, "edit").split("\r\n");
    assert.equal(csv[0], "Subject,Access,User,Username,Active,Path type,Path,Gives access,Note");
    assert.ok(csv.includes("Account,Edit,Cara,cara@x.test,Yes,Permission set,Sales Ops,Yes,"));
    assert.ok(csv.includes("Account,Edit,Dan,dan@x.test,Yes,Permission set group,Sales Bundle > Sales Ops,Yes,"));
    assert.ok(csv.some(line => line.startsWith("Account,Edit,Eve,eve@x.test,Yes,Permission set group,Support Bundle > Legacy Access,No,Muted by No Edit")));
    report.assignments[0].name = "=HYPERLINK(\"http://x\")";
    assert.ok(accessPathsCsv(report, "edit").includes("\"'=HYPERLINK(\"\"http://x\"\")\""), "a spreadsheet never runs it");
  });

  test("a source Salesforce refuses makes the answer partial, never 'no access'", async () => {
    const denied = new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "No access to assignments");
    const report = await analyzeAccount({fail: {assignments: denied}});
    assert.equal(report.status, "partial");
    assert.deepEqual(report.states.assignments, {state: "unavailable", error: {message: "No access to assignments", category: ERROR_CATEGORIES.AUTHORIZATION}});
    assert.equal(accessPaths(report, "edit").paths.length, 4, "the paths are still listed");
  });

  test("a group Salesforce is still recalculating is not called muted", async () => {
    const capabilities = fakeCapabilities();
    const structure = capabilities.getPermissionSetGroupStructure;
    capabilities.getPermissionSetGroupStructure = async ids => {
      const value = await structure(ids);
      return {...value, groups: value.groups.map(group => ({...group, Status: "Outdated"})), muting: []};
    };
    const report = await new AccessPathService({capabilities}).analyze({kind: ACCESS_KINDS.OBJECT, subject: {apiName: "Account"}});
    const notPassed = accessPaths(report, "edit").paths.find(path => path.kind === PATH_KINDS.NOT_PASSED);
    assert.match(notPassed.reason, /has not finished combining this group's permissions \(status: Outdated\)/);
  });
});

describe("Who has access: system permissions, Apex, pages, custom permissions and flows", () => {
  test("a system permission: a group's combined set is read to tell a grant from one it does not pass on", async () => {
    const capabilities = fakeCapabilities();
    const service = new AccessPathService({capabilities});
    const report = await service.analyze({kind: ACCESS_KINDS.PERMISSION, subject: {apiName: "ModifyAllData", field: "PermissionsModifyAllData", label: "Modify All Data"}});
    assert.deepEqual(pathsOf(report, "access"), ["permissionSet: Sales Ops (2/2)", "notPassed: Sales Bundle > Sales Ops (1/1)"]);
    assert.equal(accessPaths(report, "access").paths[1].reason, "The group's combined permissions do not include it.");
    await assert.rejects(service.analyze({kind: ACCESS_KINDS.PERMISSION, subject: {apiName: "x", field: "Name"}}), /system permission field/);
  });

  test("an Apex class (SetupEntityAccess): the profile and a group that enables it", async () => {
    const service = new AccessPathService({capabilities: fakeCapabilities()});
    const report = await service.analyze({kind: ACCESS_KINDS.APEX_CLASS, subject: {id: "01p000000000001AAA", apiName: "AccountService"}});
    assert.deepEqual(pathsOf(report, "access"), ["profile: Standard User (1/2)", "group: Sales Bundle (1/1)"]);
    assert.equal(report.subject.typeLabel, "Apex class");
    await assert.rejects(service.analyze({kind: ACCESS_KINDS.FLOW, subject: {apiName: "No_Id"}}), /suggestions/);
  });

  test("nothing grants it: no paths, and the notes still say what else can give access", async () => {
    const service = new AccessPathService({capabilities: fakeCapabilities({setupRows: []})});
    const report = await service.analyze({kind: ACCESS_KINDS.FLOW, subject: {id: "300000000000001AAA"}});
    assert.deepEqual(accessPaths(report, "access").paths, []);
    assert.ok(accessNotes(ACCESS_KINDS.FLOW, "access").some(note => /not restricted runs for every user with Run Flows/.test(note)));
    assert.deepEqual(accessLevels(ACCESS_KINDS.FLOW), [{key: "access", label: "Run", field: null}]);
    assert.equal(defaultLevel(ACCESS_KINDS.OBJECT), "edit");
    assert.equal(defaultLevel(ACCESS_KINDS.APEX_CLASS), "access");
  });

  test("the picker finds Apex classes, Visualforce pages, custom permissions and flows by name", async () => {
    const service = new AccessPathService({capabilities: fakeCapabilities()});
    assert.deepEqual(await service.search(ACCESS_KINDS.APEX_CLASS, "account"), [{id: "01p000000000001AAA",
      apiName: "AccountService",
      label: "AccountService",
      type: "ApexClass",
      detail: "AccountService"}]);
    assert.equal((await service.search(ACCESS_KINDS.VISUALFORCE, "invoice"))[0].apiName, "acme__InvoicePage");
    assert.equal((await service.search(ACCESS_KINDS.FLOW, "refund"))[0].id, "300000000000001AAA");
    assert.equal((await service.search(ACCESS_KINDS.FLOW, "refund"))[1].apiName, "standard_approvals__EvaluateApproval", "a namespaced flow by its full name");
    assert.equal((await service.search(ACCESS_KINDS.CUSTOM_PERMISSION, ""))[0].label, "Approve refunds", "an empty term lists them");
    assert.deepEqual(await service.search(ACCESS_KINDS.APEX_CLASS, ""), [], "classes need a name");
  });

  test("a flow whose DurableId is a name, not an Id, says plainly that who can run it cannot be read", async () => {
    const service = new AccessPathService({capabilities: fakeCapabilities()});
    await assert.rejects(service.analyze({kind: ACCESS_KINDS.FLOW, subject: {id: "standard_approvals__EvaluateApproval"}}),
      /Salesforce gives this flow no record Id, so which profiles and permission sets can run it cannot be read/);
    await assert.rejects(service.analyze({kind: ACCESS_KINDS.APEX_CLASS, subject: {}}), /Choose it from the suggestions first/);
  });

  test("a cancelled analysis stops", async () => {
    const controller = new AbortController();
    controller.abort();
    const capabilities = fakeCapabilities({fail: {object: new SalesforceError(ERROR_CATEGORIES.CANCELLED, "Cancelled")}});
    await assert.rejects(new AccessPathService({capabilities}).analyze({kind: ACCESS_KINDS.OBJECT, subject: {apiName: "Account"}, signal: controller.signal}),
      error => error.category === ERROR_CATEGORIES.CANCELLED);
  });
});
