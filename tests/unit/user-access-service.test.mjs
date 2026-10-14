import {describe, test} from "node:test";
import assert from "node:assert/strict";
import {
  UserAccessService, ACCESS_STATES, COVERAGE, SOURCE_KINDS, combinePermission, compareUsers, explainAccess,
  buildUserAccessReport, userAccessCsv, CacheStore, MemoryStorage, SalesforceError, ERROR_CATEGORIES
} from "../../addon/shared/index.js";

const ids = {
  john: "005000000000001AAA",
  sarah: "005000000000002AAA",
  profile: "00e000000000001AAA",
  profileSet: "0PS000000000001AAA",
  accountEditor: "0PS000000000002AAA",
  groupSet: "0PS000000000003AAA",
  caseDeleter: "0PS000000000004AAA",
  muting: "0QM000000000001AAA",
  group: "0PG000000000001AAA",
  role: "00E000000000001AAA",
  roleGroup: "00G000000000009AAA",
  queue: "00G000000000001AAA",
  flowScreen: "300000000000001AAA",
  flowOpen: "300000000000002AAA",
  flowTriggered: "300000000000003AAA",
  flowGranted: "300000000000004AAA",
  apex: "01p000000000001AAA",
  page: "066000000000001AAA",
  app: "02u000000000001AAA",
  account: "001000000000001AAA",
  flowVersion: "301000000000001AAA",
  flowOpenVersion: "301000000000002AAA"
};

// PermissionSet describe: every Permissions* boolean is a system permission.
const DESCRIBE = {fields: [
  {name: "PermissionsApiEnabled", type: "boolean", label: "API Enabled"},
  {name: "PermissionsModifyAllData", type: "boolean", label: "Modify All Data"},
  {name: "PermissionsViewAllData", type: "boolean", label: "View All Data"},
  {name: "PermissionsAuthorApex", type: "boolean", label: "Author Apex"},
  {name: "PermissionsRunFlow", type: "boolean", label: "Run Flows"},
  {name: "PermissionsViewSetup", type: "boolean", label: "View Setup and Configuration"},
  {name: "Name", type: "string", label: "Name"}
]};

function permissionSet(id, overrides = {}) {
  return {Id: id,
    Name: id,
    Label: id,
    IsOwnedByProfile: false,
    PermissionsApiEnabled: false,
    PermissionsModifyAllData: false,
    PermissionsViewAllData: false,
    PermissionsAuthorApex: false,
    PermissionsRunFlow: false,
    PermissionsViewSetup: false,
    ...overrides};
}

const SETS = {
  [ids.profileSet]: permissionSet(ids.profileSet, {Name: "X00e000000000001",
    Label: "Sales User",
    IsOwnedByProfile: true,
    ProfileId: ids.profile,
    Profile: {Name: "Sales User"},
    PermissionsApiEnabled: true,
    PermissionsRunFlow: true}),
  [ids.accountEditor]: permissionSet(ids.accountEditor, {Name: "Account_Editor",
    Label: "Account Editor",
    PermissionsAuthorApex: true}),
  [ids.groupSet]: permissionSet(ids.groupSet, {Name: "Sales_Ops_Group",
    Label: "Sales Ops (group)",
    Type: "Group",
    PermissionSetGroupId: ids.group,
    PermissionsViewSetup: true,
    PermissionsApiEnabled: true}),
  [ids.caseDeleter]: permissionSet(ids.caseDeleter, {Name: "Case_Deleter", Label: "Case Deleter"})
};

function objectRow(parent, object, values) {
  return {Id: `110${parent.slice(3, 15)}${object.slice(0, 3)}`,
    ParentId: parent,
    SObjectType: object,
    PermissionsRead: false,
    PermissionsCreate: false,
    PermissionsEdit: false,
    PermissionsDelete: false,
    PermissionsViewAllRecords: false,
    PermissionsModifyAllRecords: false,
    ...values};
}

function fakeCapabilities({fail = {}, userId = ids.john, assignments = null, unavailableFields = []} = {}) {
  const calls = [];
  const cap = {calls};
  const identity = {
    [ids.john]: {Id: ids.john,
      Name: "John Smith",
      FirstName: "John",
      LastName: "Smith",
      Username: "john@example.com",
      Email: "john@example.com",
      Alias: "jsmith",
      FederationIdentifier: "EMP-1",
      IsActive: true,
      UserType: "Standard",
      ProfileId: ids.profile,
      Profile: {Name: "Sales User", UserLicense: {Name: "Salesforce"}},
      UserRoleId: ids.role,
      UserRole: {Name: "Regional Sales Manager"},
      ManagerId: ids.sarah,
      Manager: {Name: "Sarah Lee"},
      Department: "Sales",
      Title: "Manager",
      LastLoginDate: "2026-09-28T10:00:00.000+0000",
      CreatedDate: "2025-01-01T00:00:00.000+0000",
      LastModifiedDate: "2026-09-01T00:00:00.000+0000"},
    [ids.sarah]: {Id: ids.sarah,
      Name: "Sarah Lee",
      Username: "sarah@example.com",
      IsActive: true,
      ProfileId: ids.profile,
      Profile: {Name: "Sales User"}}
  };
  const assigned = assignments || {
    [ids.john]: [
      {Id: "0Pa000000000001AAA", PermissionSetId: ids.profileSet, PermissionSet: {IsOwnedByProfile: true}},
      {Id: "0Pa000000000002AAA",
        PermissionSetId: ids.accountEditor,
        PermissionSet: {Name: "Account_Editor",
          Label: "Account Editor",
          IsOwnedByProfile: false}},
      {Id: "0Pa000000000003AAA",
        PermissionSetId: ids.groupSet,
        PermissionSetGroupId: ids.group,
        PermissionSet: {Name: "Sales_Ops_Group", Label: "Sales Ops (group)", IsOwnedByProfile: false}}
    ],
    [ids.sarah]: [
      {Id: "0Pa000000000009AAA", PermissionSetId: ids.profileSet, PermissionSet: {IsOwnedByProfile: true}},
      {Id: "0Pa000000000010AAA",
        PermissionSetId: ids.caseDeleter,
        PermissionSet: {Name: "Case_Deleter",
          Label: "Case Deleter",
          IsOwnedByProfile: false}}
    ]
  };
  const objects = [
    objectRow(ids.profileSet, "Account", {PermissionsRead: true, PermissionsCreate: true}),
    objectRow(ids.accountEditor, "Account", {PermissionsRead: true, PermissionsEdit: true}),
    objectRow(ids.groupSet, "Account", {PermissionsRead: true, PermissionsDelete: true, PermissionsEdit: true}),
    objectRow(ids.groupSet, "Opportunity", {PermissionsRead: true}),
    objectRow(ids.caseDeleter, "Account", {PermissionsRead: true, PermissionsEdit: true, PermissionsDelete: true}),
    objectRow(ids.caseDeleter, "Case", {PermissionsRead: true, PermissionsDelete: true, PermissionsEdit: true})
  ];
  const fields = [
    {Id: "01k000000000001AAA",
      ParentId: ids.profileSet,
      SObjectType: "Account",
      Field: "Account.AnnualRevenue",
      PermissionsRead: true,
      PermissionsEdit: false},
    {Id: "01k000000000002AAA",
      ParentId: ids.accountEditor,
      SObjectType: "Account",
      Field: "Account.Secret__c",
      PermissionsRead: true,
      PermissionsEdit: true}
  ];
  const guard = (key, value) => {
    calls.push(key);
    if (fail[key]) throw fail[key];
    return value;
  };
  cap.searchUsers = async (term, options) => guard("searchUsers", {records: [identity[ids.john], identity[ids.sarah]]
    .slice(0, options.limit),
  options,
  term});
  cap.getUserIdentity = async id => guard("identity", {records: identity[id] ? [identity[id]] : []});
  cap.getUserLogin = async () => guard("login", {records: [{IsFrozen: false, IsPasswordLocked: false}]});
  cap.getPermissionAssignments = async ({assigneeId}) => guard("assignments", {records: assigned[assigneeId] || []});
  cap.getPermissionSetDescribe = async () => guard("describe", DESCRIBE);
  cap.getPermissionSetLicenseAssignments = async () => guard("licenses", {records: [{PermissionSetLicenseId: "0PL000000000001AAA",
    PermissionSetLicense: {MasterLabel: "Sales Cloud Einstein"}}]});
  cap.getUserGroupMemberships = async () => guard("groups", {records: [{GroupId: ids.queue,
    Group: {Name: "Support Queue",
      Type: "Queue"}}]});
  cap.getProfilePermissionSet = async () => guard("profile", {records: [SETS[ids.profileSet]],
    unavailablePermissionFields: unavailableFields});
  cap.getPermissionSetDetails = async batch => guard("details", {records: batch.map(id => SETS[id]).filter(Boolean),
    unavailablePermissionFields: unavailableFields});
  cap.getPermissionSetGroups = async () => guard("psg", {records: [{Id: ids.group,
    DeveloperName: "Sales_Ops",
    MasterLabel: "Sales Ops",
    Description: "Sales operations persona",
    Status: "Updated"}]});
  cap.getPermissionSetGroupComponents = async () => guard("psgComponents", {records: [
    {PermissionSetGroupId: ids.group, PermissionSetId: ids.caseDeleter, PermissionSet: {Name: "Case_Deleter", Label: "Case Deleter"}},
    {PermissionSetGroupId: ids.group, PermissionSetId: ids.muting}
  ]});
  cap.getMutingPermissionSets = async () => guard("muting", {records: [{Id: ids.muting, MasterLabel: "Sales Ops muting"}]});
  cap.getObjectPermissions = async (batch, options = {}) => guard("objects", {records: objects.filter(row => batch.includes(row.ParentId)
    && (!options.objectApiNames || options.objectApiNames.includes(row.SObjectType)))});
  cap.getFieldPermissions = async (batch, options = {}) => guard("fields", {records: fields.filter(row => batch.includes(row.ParentId)
    && (!options.objectApiNames || options.objectApiNames.includes(row.SObjectType)))});
  cap.describeObject = async name => guard("describeObject", {name,
    fields: [
      {name: "Id", label: "Record ID", type: "id", permissionable: false, updateable: false, createable: false, nillable: false},
      {name: "Name",
        label: "Account Name",
        type: "string",
        permissionable: false,
        updateable: true,
        createable: true,
        nillable: false,
        defaultedOnCreate: false,
        nameField: true},
      {name: "AnnualRevenue",
        label: "Annual Revenue",
        type: "currency",
        permissionable: true,
        updateable: true,
        createable: true,
        nillable: true},
      {name: "Secret__c", label: "Secret", type: "string", permissionable: true, updateable: true, createable: true, nillable: true},
      {name: "Hidden__c", label: "Hidden", type: "string", permissionable: true, updateable: true, createable: true, nillable: true}
    ]});
  cap.getSetupEntityAccess = async batch => guard("setup", {records: [
    {ParentId: ids.accountEditor, SetupEntityId: ids.apex, SetupEntityType: "ApexClass"},
    {ParentId: ids.profileSet, SetupEntityId: ids.page, SetupEntityType: "ApexPage"},
    {ParentId: ids.groupSet, SetupEntityId: ids.flowGranted, SetupEntityType: "FlowDefinition"},
    {ParentId: ids.profileSet, SetupEntityId: ids.app, SetupEntityType: "TabSet"}
  ].filter(row => batch.includes(row.ParentId))});
  cap.getPermissionSetTabSettings = async () => guard("tabs", {records: [{ParentId: ids.profileSet,
    Name: "standard-Account",
    Visibility: "DefaultOn"}]});
  cap.getSetupEntityDetails = async type => guard(`entity:${type}`, {records: {
    ApexClass: [{Id: ids.apex, Name: "AccountService", NamespacePrefix: null, Status: "Active"}],
    ApexPage: [{Id: ids.page, Name: "AccountSummary", MasterLabel: "Account Summary"}],
    FlowDefinition: [{DurableId: ids.flowGranted, ApiName: "Lead_Assignment", Label: "Lead Assignment", ProcessType: "Flow"}],
    TabSet: [{DurableId: ids.app, DeveloperName: "Sales", Label: "Sales"}]
  }[type] || []});
  cap.listFlowDefinitionViews = async () => guard("flows", {records: [
    {DurableId: ids.flowScreen,
      ApiName: "Restricted_Screen",
      Label: "Restricted Screen",
      ProcessType: "Flow",
      TriggerType: "unavailable",
      Status: "Active",
      ActiveVersionId: ids.flowVersion},
    {DurableId: ids.flowOpen,
      ApiName: "Open_Screen",
      Label: "Open Screen",
      ProcessType: "Flow",
      TriggerType: "unavailable",
      Status: "Active",
      ActiveVersionId: ids.flowOpenVersion},
    {DurableId: ids.flowTriggered,
      ApiName: "Account_After_Save",
      Label: "Account After Save",
      ProcessType: "AutoLaunchedFlow",
      TriggerType: "RecordAfterSave",
      Status: "Active"},
    {DurableId: ids.flowGranted,
      ApiName: "Lead_Assignment",
      Label: "Lead Assignment",
      ProcessType: "Flow",
      TriggerType: "unavailable",
      Status: "Active"}
  ]});
  cap.getFlowVersion = async versionId => guard("flowVersion", versionId === ids.flowVersion
    ? {Id: versionId,
      ProcessType: "Flow",
      VersionNumber: 3,
      Metadata: {isAdditionalPermissionRequiredToRun: true,
        runInMode: "DefaultMode",
        recordLookups: [{object: "Case", queriedFields: ["Subject"]}],
        actionCalls: [{actionType: "apex", actionName: "CaseRouter"}],
        subflows: [{flowName: "Notify_Owner"}]}}
    : {Id: versionId, ProcessType: "Flow", VersionNumber: 1, Metadata: {isAdditionalPermissionRequiredToRun: false}});
  cap.describeGlobal = async () => guard("describeGlobal", {sobjects: [
    {name: "Account", label: "Account", keyPrefix: "001", queryable: true},
    {name: "Opportunity", label: "Opportunity", keyPrefix: "006", queryable: true},
    {name: "Case", label: "Case", keyPrefix: "500", queryable: true},
    {name: "Lead", label: "Lead", keyPrefix: "00Q", queryable: false}
  ]});
  cap.countUserRecords = async (object, relation) => {
    calls.push(`count:${object}:${relation}`);
    if (fail.count === `${object}:${relation}`) throw new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "No access");
    return {totalSize: {Account: {owned: 124, created: 73}, Opportunity: {owned: 47, created: 47}, Case: {owned: 19, created: 3}}[object]?.[relation] ?? 0};
  };
  cap.listUserRecords = async (object, relation, user, options) => guard("records", {records: Array.from({length: options.limit},
    (_, index) => ({Id: `001${String(index).padStart(15, "0")}`,
      Name: `Acme ${index}`,
      OwnerId: user,
      CreatedDate: "2026-01-01T00:00:00.000+0000",
      LastModifiedDate: "2026-02-01T00:00:00.000+0000"}))});
  cap.getUserRecordAccess = async () => guard("recordAccess", {records: [{RecordId: ids.account,
    HasReadAccess: true,
    HasEditAccess: true,
    HasDeleteAccess: false,
    HasTransferAccess: false,
    HasAllAccess: false,
    MaxAccessLevel: "Edit"}]});
  cap.getRecordOwner = async () => guard("owner", {records: [{Id: ids.account, OwnerId: ids.sarah}]});
  cap.getRoleGroups = async () => guard("roleGroups", {records: [{Id: ids.roleGroup, Type: "RoleAndSubordinates"}]});
  cap.getRecordShares = async () => guard("shares", {records: [
    {UserOrGroupId: ids.queue, AccountAccessLevel: "Edit", RowCause: "Manual"},
    {UserOrGroupId: ids.roleGroup, AccountAccessLevel: "Read", RowCause: "Rule"},
    {UserOrGroupId: "00G00000000OTHER", AccountAccessLevel: "Edit", RowCause: "Manual"}
  ]});
  cap.getLoginHistory = async () => guard("logins", {records: [{LoginTime: "2026-09-28T10:00:00.000+0000",
    LoginType: "Application",
    Status: "Success",
    Application: "Browser",
    SourceIp: "203.0.113.5"}]});
  cap.getSetupEntityAccessForEntity = async () => guard("entityAccess", {records: [{ParentId: ids.groupSet}]});
  cap.getPermissionAssignmentsForSets = async batch => guard("assignmentsForSets", {records: Object.values(assigned).flat()
    .filter(row => batch.includes(row.PermissionSetId)).map(row => ({...row,
      AssigneeId: Object.keys(assigned)
        .find(key => assigned[key].includes(row)),
      Assignee: {Name: "John Smith", Username: "john@example.com", IsActive: true}}))});
  cap.getUsersByProfileIds = async () => guard("profileUsers", {records: []});
  cap.getObjectPermissionSources = async object => guard("objectSources", {records: objects.filter(row => row.SObjectType === object)});
  cap.getSystemPermissionSources = async field => guard("systemSources", {records: Object.values(SETS).filter(row => row[field] === true)});
  cap.userId = userId;
  return cap;
}

function service(options = {}) {
  const capabilities = fakeCapabilities(options);
  return {capabilities,
    service: new UserAccessService({capabilities,
      orgId: options.orgId || "org-one.my.salesforce.com",
      cacheStore: options.cacheStore || new CacheStore({backend: new MemoryStorage()}),
      now: () => 1_700_000_000_000})};
}

async function loaded(options = {}) {
  const {service: svc, capabilities} = service(options);
  const core = await svc.loadCore(options.userId || ids.john);
  return {svc, capabilities, core};
}

describe("User Access 360: effective access engine", () => {
  test("combinePermission keeps the five states and never turns missing evidence into denial", () => {
    const profile = {id: "a", kind: SOURCE_KINDS.PROFILE, label: "Sales User"};
    const set = {id: "b", kind: SOURCE_KINDS.PERMISSION_SET, label: "Account Editor"};
    assert.equal(combinePermission([{source: profile, value: false}, {source: set, value: true}]).state, ACCESS_STATES.GRANTED);
    assert.deepEqual(combinePermission([{source: set, value: true}]).sources.map(item => item.label), ["Account Editor"]);
    assert.equal(combinePermission([{source: profile, value: false}]).state, ACCESS_STATES.NOT_GRANTED);
    assert.equal(combinePermission([]).state, ACCESS_STATES.NOT_DETECTED);
    assert.equal(combinePermission([{source: profile, value: null}]).state, ACCESS_STATES.UNKNOWN);
    assert.equal(combinePermission([{source: profile, value: false}], COVERAGE.PARTIAL).state, ACCESS_STATES.UNKNOWN);
    assert.equal(combinePermission([], COVERAGE.UNAVAILABLE).state, ACCESS_STATES.UNAVAILABLE);
    // A grant is a grant even when another source could not be read.
    assert.equal(combinePermission([{source: set, value: true}], COVERAGE.PARTIAL).state, ACCESS_STATES.GRANTED);
  });
});

describe("User Access 360: search and identity", () => {
  test("search is bounded, paged and reports whether more users exist", async () => {
    const {service: svc, capabilities} = service();
    const page = await svc.searchUsers("john", {limit: 1, offset: 25, status: "active"});
    assert.equal(page.users.length, 1);
    assert.equal(page.hasMore, true, "one extra row is requested to know whether another page exists");
    assert.equal(page.users[0].license, "Salesforce");
    assert.equal(page.users[0].alias, "jsmith");
    assert.equal(capabilities.calls.includes("searchUsers"), true);
  });

  test("identity carries profile, role, license, manager and login details", async () => {
    const {core} = await loaded();
    assert.equal(core.identity.name, "John Smith");
    assert.equal(core.identity.profileName, "Sales User");
    assert.equal(core.identity.roleName, "Regional Sales Manager");
    assert.equal(core.identity.license, "Salesforce");
    assert.equal(core.identity.managerName, "Sarah Lee");
    assert.equal(core.identity.federationId, "EMP-1");
    assert.equal(core.identity.frozen, false);
  });

  test("built-in system users are named, and an empty field Salesforce returned is told apart from one it did not", async () => {
    const {service: svc, capabilities} = service();
    capabilities.searchUsers = async () => ({records: [
      // Automated Process: no readable profile, no role, never logs in.
      {Id: "005000000000009AAA",
        Name: "Automated Process",
        UserType: "AutomatedProcess",
        IsActive: true,
        ProfileId: null,
        Profile: null,
        UserRoleId: null,
        UserRole: null,
        LastLoginDate: null},
      // A narrower query that did not return role or last login.
      {Id: "005000000000008AAA", Name: "Jane Doe", UserType: "Standard", IsActive: true, Profile: {Name: "Standard User"}}
    ]});
    const {users: [system, narrow]} = await svc.searchUsers("a");
    assert.equal(system.systemUser, "Automated Process");
    assert.equal(system.lastLoginRead, true, "returned and empty: never logged in");
    assert.equal(system.roleRead, true, "returned and empty: no role");
    assert.equal(narrow.systemUser, null);
    assert.equal(narrow.lastLoginRead, false, "not returned: not visible");
    assert.equal(narrow.roleRead, false);
  });

  test("only a User Id can be analysed", async () => {
    const {service: svc} = service();
    assert.throws(() => svc.loadCore("001000000000001AAA"), /User Id/);
  });
});

describe("User Access 360: permission sources", () => {
  test("profile, permission set and permission set group are distinct sources", async () => {
    const {core} = await loaded();
    assert.deepEqual(core.sources.map(source => [source.kind, source.label]), [
      [SOURCE_KINDS.PROFILE, "Sales User"],
      [SOURCE_KINDS.PERMISSION_SET, "Account Editor"],
      [SOURCE_KINDS.PERMISSION_SET_GROUP, "Sales Ops"]
    ]);
    const group = core.sources.find(source => source.kind === SOURCE_KINDS.PERMISSION_SET_GROUP);
    assert.deepEqual(group.components.map(component => [component.label, component.kind]), [
      ["Case Deleter", "Permission set"],
      ["Sales Ops muting", "Muting permission set"]
    ]);
    assert.deepEqual(core.licenses.map(item => item.label), ["Sales Cloud Einstein"]);
    assert.deepEqual(core.groups.map(item => [item.name, item.type]), [["Support Queue", "Queue"]]);
  });

  test("every system permission in the org's describe is evaluated, with its sources", async () => {
    const {core} = await loaded();
    assert.equal(Object.keys(core.systemPermissions).length, 6);
    assert.equal(core.systemPermissions.AuthorApex.state, ACCESS_STATES.GRANTED);
    assert.deepEqual(core.systemPermissions.AuthorApex.sources.map(item => item.label), ["Account Editor"]);
    assert.deepEqual(core.systemPermissions.ApiEnabled.sources.map(item => item.label).sort(), ["Sales Ops", "Sales User"]);
    assert.equal(core.systemPermissions.ModifyAllData.state, ACCESS_STATES.NOT_GRANTED);
  });

  test("a source that could not be read makes missing grants Unknown, never Not Granted", async () => {
    const {core} = await loaded({fail: {details: new SalesforceError(ERROR_CATEGORIES.SERVER_ERROR, "Salesforce unavailable")}});
    assert.equal(core.coverage, COVERAGE.PARTIAL);
    assert.equal(core.systemPermissions.ApiEnabled.state, ACCESS_STATES.GRANTED, "the profile's grant still counts");
    assert.equal(core.systemPermissions.ModifyAllData.state, ACCESS_STATES.UNKNOWN);
    const missing = core.sources.filter(source => source.detailsMissing).map(source => source.label);
    assert.deepEqual(missing.sort(), ["Account Editor", "Sales Ops"], "the group keeps its Permission Set Group name");
  });

  test("a system permission field the org did not return is Unknown on its own", async () => {
    const {core} = await loaded({unavailableFields: ["PermissionsViewAllData"]});
    assert.equal(core.systemPermissions.ViewAllData.state, ACCESS_STATES.UNKNOWN);
    assert.equal(core.systemPermissions.ModifyAllData.state, ACCESS_STATES.NOT_GRANTED);
  });

  test("the profile's permissions are kept when its own query fails but its assignment row returns it", async () => {
    const {core} = await loaded({fail: {profile: new SalesforceError(ERROR_CATEGORIES.BAD_REQUEST, "URI too long")}});
    assert.equal(core.sources[0].kind, SOURCE_KINDS.PROFILE);
    assert.equal(core.sourceStates.profile.recoveredFrom, "PermissionSetAssignment");
    assert.equal(core.coverage, COVERAGE.COMPLETE);
  });

  test("when system permission fields cannot be read, the sources stay and object access is still complete", async () => {
    const {service: svc, capabilities} = service();
    const identityOnly = record => Object.fromEntries(Object.entries(record).filter(([key]) => !key.startsWith("Permissions")));
    const fieldFailure = () => new SalesforceError(ERROR_CATEGORIES.SERVER_ERROR, "Request header fields too large");
    capabilities.getProfilePermissionSet = async (profileId, {withSystemPermissions = true} = {}) => {
      if (withSystemPermissions) throw fieldFailure();
      return {records: [identityOnly(SETS[ids.profileSet])], unavailablePermissionFields: []};
    };
    capabilities.getPermissionSetDetails = async (batch, {withSystemPermissions = true} = {}) => {
      if (withSystemPermissions) throw fieldFailure();
      return {records: batch.map(id => SETS[id]).filter(Boolean).map(identityOnly), unavailablePermissionFields: []};
    };
    const core = await svc.loadCore(ids.john);
    assert.deepEqual(core.sources.map(source => source.kind), [SOURCE_KINDS.PROFILE, SOURCE_KINDS.PERMISSION_SET,
      SOURCE_KINDS.PERMISSION_SET_GROUP]);
    assert.equal(core.sourceStates.profile.state, "partial");
    assert.match(core.sourceStates.profile.error.message, /too large/);
    assert.equal(core.coverage, COVERAGE.PARTIAL, "system permissions are incomplete");
    assert.equal(core.sourceCoverage, COVERAGE.COMPLETE, "every source is known");
    assert.equal(core.systemPermissions.ModifyAllData.state, ACCESS_STATES.UNKNOWN, "unread, never denied");
    assert.match(core.evidence.reason, /Object, field and setup access are complete/);

    const objects = await svc.loadObjectAccess(core);
    assert.equal(objects.coverage, COVERAGE.COMPLETE);
    const account = objects.rows.find(row => row.apiName === "Account");
    assert.equal(account.permissions.read.state, ACCESS_STATES.GRANTED);
    assert.equal(account.permissions.modifyAll.state, ACCESS_STATES.NOT_GRANTED);
  });

  test("when the profile's record cannot be read at all, its assignment still makes it a source", async () => {
    const {service: svc, capabilities} = service({fail: {
      profile: new SalesforceError(ERROR_CATEGORIES.SERVER_ERROR, "Salesforce unavailable"),
      details: new SalesforceError(ERROR_CATEGORIES.SERVER_ERROR, "Salesforce unavailable")}});
    const core = await svc.loadCore(ids.john);
    const profile = core.sources.find(source => source.kind === SOURCE_KINDS.PROFILE);
    assert.equal(profile.id, ids.profileSet);
    assert.equal(profile.label, "Sales User");
    assert.equal(core.sourceStates.profile.recoveredFrom, "PermissionSetAssignment");
    const objects = await svc.loadObjectAccess(core);
    const account = objects.rows.find(row => row.apiName === "Account");
    assert.ok(account.permissions.read.sources.some(source => source.kind === SOURCE_KINDS.PROFILE),
      "the profile's object permissions are read through its permission set Id");
    assert.ok(capabilities.calls.includes("objects"));
  });

  test("high-impact permissions are listed neutrally with why they matter and where they come from", async () => {
    const {core} = await loaded();
    const apex = core.risk.items.find(item => item.key === "AuthorApex");
    assert.equal(apex.category, "Automation");
    assert.match(apex.why, /system context/);
    assert.deepEqual(apex.sources, ["Permission Set: Account Editor"]);
    const areas = Object.fromEntries(core.risk.areas.map(area => [area.area, area.level]));
    assert.equal(areas["API access"], "Elevated");
    assert.equal(areas["Data access"], "Standard");
    assert.equal(JSON.stringify(core.risk).includes("dangerous"), false);
  });
});

describe("User Access 360: objects and fields", () => {
  test("object access combines profile, permission set and group grants and keeps each source", async () => {
    const {svc, core} = await loaded();
    const objects = await svc.loadObjectAccess(core);
    const account = objects.rows.find(row => row.apiName === "Account");
    assert.equal(account.summary, "Read / Create / Edit / Delete");
    assert.deepEqual(account.permissions.create.sources.map(item => item.label), ["Sales User"]);
    assert.deepEqual(account.permissions.edit.sources.map(item => item.label).sort(), ["Account Editor", "Sales Ops"]);
    const groupDelete = account.permissions.delete.sources.find(item => item.kind === SOURCE_KINDS.PERMISSION_SET_GROUP);
    assert.deepEqual(groupDelete.via.map(item => item.label), ["Case Deleter"], "the group's grant names its component");
    assert.equal(account.permissions.viewAll.state, ACCESS_STATES.NOT_GRANTED);
    assert.equal(objects.rows.some(row => row.apiName === "Case"), false, "Case is granted only to Sarah");
    assert.equal(objects.counts.delete, 1);
  });

  test("an object permission query failure is Unavailable, not no access", async () => {
    const {svc, core} = await loaded({fail: {objects: new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "Denied")}});
    const objects = await svc.loadObjectAccess(core, {objectApiName: "Account"});
    assert.equal(objects.coverage, COVERAGE.UNAVAILABLE);
    assert.equal(objects.rows[0].permissions.read.state, ACCESS_STATES.UNAVAILABLE);
  });

  test("field access is lazy per object and separates field security from object-controlled fields", async () => {
    const {svc, core, capabilities} = await loaded();
    assert.equal(capabilities.calls.includes("fields"), false, "no field rows before an object is opened");
    const objects = await svc.loadObjectAccess(core);
    const fields = await svc.loadFieldAccess(core, "Account", objects);
    const byName = Object.fromEntries(fields.rows.map(row => [row.apiName, row]));
    assert.equal(byName["Account.AnnualRevenue"].permissions.read.state, ACCESS_STATES.GRANTED);
    assert.equal(byName["Account.AnnualRevenue"].permissions.edit.state, ACCESS_STATES.NOT_GRANTED);
    assert.equal(byName["Account.Secret__c"].permissions.edit.state, ACCESS_STATES.GRANTED);
    assert.equal(byName["Account.Hidden__c"].permissions.read.state, ACCESS_STATES.NOT_DETECTED);
    assert.equal(byName["Account.Name"].permissionable, false);
    assert.equal(byName["Account.Name"].required, true);
    assert.equal(byName["Account.Name"].permissions.edit.state, ACCESS_STATES.GRANTED, "follows object Edit");
    assert.equal(byName["Account.Id"].permissions.edit.state, ACCESS_STATES.NOT_GRANTED, "read-only system field");
  });

  /** The org's objects that can carry object permissions, as Salesforce describes ObjectPermissions. */
  const withCatalog = (capabilities, names) => {
    const describe = capabilities.describeObject;
    capabilities.describeObject = async (name, options) => (name === "ObjectPermissions"
      ? {name, fields: [{name: "SobjectType", picklistValues: names.map(([value, label]) => ({value, label, active: true}))}]}
      : describe(name, options));
  };

  test("object access lists every object in the org; objects no source mentions are Not detected", async () => {
    const {svc, core, capabilities} = await loaded();
    withCatalog(capabilities, [["Account", "Account"], ["Contact", "Contact"], ["Project__c", "Project"], ["Opportunity", "Opportunity"]]);
    const objects = await svc.loadObjectAccess(core);
    assert.deepEqual(objects.rows.map(row => row.apiName), ["Account", "Opportunity"], "rows stay the objects a source mentions");
    assert.deepEqual(objects.listed.map(row => row.apiName), ["Account", "Contact", "Opportunity", "Project__c"], "sorted by label");
    const project = objects.listed.find(row => row.apiName === "Project__c");
    assert.equal(project.label, "Project");
    assert.equal(project.permissions.read.state, ACCESS_STATES.NOT_DETECTED);
    assert.equal(project.summary, "No access detected");
    assert.equal(objects.counts.read, 2, "counts are unchanged by the listing");
    assert.match(objects.evidence.method, /ObjectPermissions describe/);
  });

  test("with a permission source unreadable, unmentioned objects are Unknown; without the object list, only rows are listed", async () => {
    const partial = await loaded();
    withCatalog(partial.capabilities, [["Account", "Account"], ["Contact", "Contact"]]);
    const objects = await partial.svc.loadObjectAccess({...partial.core, coverage: COVERAGE.PARTIAL, sourceCoverage: COVERAGE.PARTIAL});
    assert.equal(objects.listed.find(row => row.apiName === "Contact").permissions.read.state, ACCESS_STATES.UNKNOWN);

    const {svc, core, capabilities} = await loaded();
    capabilities.describeObject = async () => {
      throw new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "Denied");
    };
    const fallback = await svc.loadObjectAccess(core);
    assert.deepEqual(fallback.listed.map(row => row.apiName), fallback.rows.map(row => row.apiName));
    assert.match(fallback.evidence.reason, /only objects with permission rows are listed/);
  });

  test("field access on every object combines each field's sources in one pass", async () => {
    const {svc, core, capabilities} = await loaded();
    const requested = [];
    const getFieldPermissions = capabilities.getFieldPermissions;
    capabilities.getFieldPermissions = async (batch, options = {}) => {
      requested.push(options.objectApiNames || null);
      return getFieldPermissions(batch, options);
    };
    const all = await svc.loadAllFieldAccess(core);
    assert.ok(requested.every(item => item === null), "no object filter: every object at once");
    assert.deepEqual(all.rows.map(row => row.apiName), ["Account.AnnualRevenue", "Account.Secret__c"]);
    const byName = Object.fromEntries(all.rows.map(row => [row.apiName, row]));
    assert.equal(byName["Account.AnnualRevenue"].object, "Account");
    assert.equal(byName["Account.AnnualRevenue"].field, "AnnualRevenue");
    assert.equal(byName["Account.AnnualRevenue"].permissions.edit.state, ACCESS_STATES.NOT_GRANTED);
    assert.deepEqual(byName["Account.Secret__c"].permissions.edit.sources.map(item => item.label), ["Account Editor"]);
    assert.deepEqual(all.counts, {readable: 2, editable: 1, objects: 1});
  });

  test("a field permission query failure on every object is Unavailable, never no access", async () => {
    const {svc, core} = await loaded({fail: {fields: new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "Denied")}});
    const all = await svc.loadAllFieldAccess(core);
    assert.equal(all.coverage, COVERAGE.UNAVAILABLE);
    assert.deepEqual(all.rows, []);
    assert.match(all.evidence.reason, /Denied/);
  });
});

describe("User Access 360: Apex, pages, apps and flows", () => {
  test("setup entity access names Apex classes, pages, flows and apps with their sources", async () => {
    const {svc, core} = await loaded();
    const setup = await svc.loadSetupAccess(core);
    assert.deepEqual(setup.apexClasses.map(item => [item.label, item.access.sources[0].label]), [["AccountService", "Account Editor"]]);
    assert.deepEqual(setup.pages.map(item => item.label), ["Account Summary"]);
    assert.deepEqual(setup.apps.map(item => item.label), ["Sales"]);
    assert.deepEqual(setup.flows.map(item => item.apiName), ["Lead_Assignment"]);
    assert.deepEqual(setup.tabs.map(item => [item.name, item.visibility]), [["standard-Account", "DefaultOn"]]);
  });

  test("Run Flows alone does not prove access to a flow that may be restricted", async () => {
    const {svc, core} = await loaded();
    const setup = await svc.loadSetupAccess(core);
    const flows = await svc.loadFlowAccess(core, setup);
    const byName = Object.fromEntries(flows.rows.map(row => [row.apiName, row]));
    assert.equal(byName.Lead_Assignment.run.state, ACCESS_STATES.GRANTED, "enabled through the group");
    assert.deepEqual(byName.Lead_Assignment.run.sources.map(item => item.label), ["Sales Ops"]);
    assert.equal(byName.Open_Screen.run.state, ACCESS_STATES.UNKNOWN, "restriction not read yet");
    assert.equal(byName.Account_After_Save.automatic, true);
    assert.equal(byName.Account_After_Save.run.granted, false);

    const restricted = await svc.loadFlowDetail(core, byName.Restricted_Screen, setup, await svc.loadObjectAccess(core));
    assert.equal(restricted.restricted, true);
    assert.equal(restricted.row.run.state, ACCESS_STATES.NOT_DETECTED);
    assert.deepEqual(restricted.objects, ["Case"]);
    assert.deepEqual(restricted.apex, ["CaseRouter"]);
    assert.deepEqual(restricted.subflows, ["Notify_Owner"]);
    assert.deepEqual(restricted.failureReasons, ["No effective Read on Case detected."]);

    const open = await svc.loadFlowDetail(core, byName.Open_Screen, setup);
    assert.equal(open.restricted, false);
    assert.equal(open.row.run.state, ACCESS_STATES.GRANTED);
    assert.deepEqual(open.row.run.sources.map(item => item.label), ["Sales User"], "Run Flows comes from the profile");
  });
});

describe("User Access 360: ownership, records and activity", () => {
  test("owned and created records are counted separately and only for queryable objects", async () => {
    const {svc, core} = await loaded({fail: {count: "Case:created"}});
    const ownership = await svc.loadOwnership(core, ["Account", "Opportunity", "Case", "Lead", "Nope__c"]);
    const byObject = Object.fromEntries(ownership.rows.map(row => [row.object, row]));
    assert.deepEqual([byObject.Account.owned, byObject.Account.created], [124, 73]);
    assert.equal(byObject.Case.owned, 19);
    assert.equal(byObject.Case.created, null);
    assert.equal(byObject.Case.createdError.category, ERROR_CATEGORIES.AUTHORIZATION);
    assert.equal("Lead" in byObject, false, "not queryable");
    assert.equal("Nope__c" in byObject, false, "not in this org");
    assert.equal(ownership.evidence.coverage, COVERAGE.PARTIAL, "counts use the running user's visibility");
  });

  test("record lists are bounded and use the object's name field", async () => {
    const {svc, core} = await loaded();
    const page = await svc.listUserRecords(core, "Account", "owned", {limit: 5});
    assert.equal(page.rows.length, 5);
    assert.equal(page.hasMore, true);
    assert.equal(page.nameField, "Name");
    assert.equal(page.rows[0].name, "Acme 0");
  });

  test("record access uses Salesforce's verdict and explains it with observable mechanisms", async () => {
    const {svc, core} = await loaded();
    const objects = await svc.loadObjectAccess(core);
    const result = await svc.explainRecordAccess(core, ids.account, objects);
    assert.equal(result.object, "Account");
    assert.equal(result.verdict.maxAccessLevel, "Edit");
    assert.equal(result.verdict.delete, false);
    const mechanisms = result.mechanisms.map(item => item.mechanism);
    assert.ok(mechanisms.includes("Share: Manual"), "shared manually to the user's queue");
    assert.ok(mechanisms.includes("Share: Rule"), "sharing rule to the user's role");
    assert.equal(result.mechanisms.filter(item => item.mechanism === "Share: Manual").length, 1, "other groups ignored");
    assert.equal(result.explanation, "Explained");
    assert.match(result.caveat, /Role hierarchy/);
  });

  test("a known object skips the global describe; an invalid hint falls back to it", async () => {
    const {svc, capabilities, core} = await loaded();
    const known = await svc.explainRecordAccess(core, ids.account, null, {objectApiName: "Account"});
    assert.equal(known.object, "Account");
    assert.equal(capabilities.calls.includes("describeGlobal"), false);
    const fallback = await svc.explainRecordAccess(core, ids.account, null, {objectApiName: "Account' OR Id != null"});
    assert.equal(fallback.object, "Account");
    assert.equal(capabilities.calls.includes("describeGlobal"), true);
  });

  test("login history is returned newest first", async () => {
    const {svc, core} = await loaded();
    const logins = await svc.loadLoginHistory(core);
    assert.equal(logins.rows[0].status, "Success");
  });
});

describe("User Access 360: explain, compare, reverse lookups, export", () => {
  test("why and why-not answers come from evidence, with the sources that were checked", async () => {
    const {svc, core} = await loaded();
    const objects = await svc.loadObjectAccess(core);
    const why = explainAccess({core, objects}, {kind: "object", target: "Account", permission: "edit"});
    assert.equal(why.granted, true);
    assert.deepEqual(why.contributors.map(item => item.label).sort(), ["Account Editor", "Sales Ops"]);
    const whyNot = explainAccess({core, objects}, {kind: "object", target: "Account", permission: "viewAll"});
    assert.equal(whyNot.granted, false);
    assert.equal(whyNot.state, ACCESS_STATES.NOT_GRANTED);
    assert.match(whyNot.summary, /No effective Account.View All permission detected/);
    assert.ok(whyNot.checked.includes("Profile: Sales User"));
    assert.ok(whyNot.others.some(item => item.permission === "Edit" && item.state === ACCESS_STATES.GRANTED));
    assert.ok(whyNot.caveats.some(item => /Record-level sharing/.test(item)));
    const system = explainAccess({core}, {kind: "system", target: "AuthorApex"});
    assert.deepEqual(system.contributors.map(item => item.label), ["Account Editor"]);
  });

  test("comparing two users shows what only one of them has", async () => {
    const john = await loaded();
    const sarah = await loaded({userId: ids.sarah});
    const left = {core: john.core, objects: await john.svc.loadObjectAccess(john.core)};
    const right = {core: sarah.core, objects: await sarah.svc.loadObjectAccess(sarah.core)};
    const diff = compareUsers(left, right);
    assert.deepEqual(diff.systemPermissions.onlyLeft.sort(), ["Author Apex", "View Setup and Configuration"]);
    assert.ok(diff.sources.onlyRight.includes("Permission Set: Case Deleter"));
    assert.ok(diff.objects.some(item => item.object === "Case"
      && item.differences.some(change => change.permission === "Delete" && change.right === ACCESS_STATES.GRANTED)));
    assert.equal(diff.profiles.same, true);
  });

  test("reverse lookups: who can edit an object, who has a permission, who can run a flow", async () => {
    const {svc} = await loaded();
    const editors = await svc.findUsersWithObjectAccess("Account", "edit");
    assert.ok(editors.users.length >= 1);
    const apex = await svc.findUsersWithSystemPermission("AuthorApex");
    assert.equal(apex.report.entries.length, 1, "any describe permission, not only the core five");
    const flow = await svc.findUsersWithFlowAccess(ids.flowGranted);
    assert.equal(flow.grantingSources, 1);
    assert.match(flow.note, /Run Flows/);
  });

  test("the export has identity, sources, access and evidence, and the CSV neutralizes formulas", async () => {
    const {svc, core} = await loaded();
    const objects = await svc.loadObjectAccess(core);
    const report = buildUserAccessReport({core, objects});
    assert.equal(report.identity.username, "john@example.com");
    assert.ok(report.sources.some(item => item.kind === SOURCE_KINDS.PERMISSION_SET_GROUP));
    assert.ok(report.objects.some(item => item.object === "Account"));
    assert.equal(report.evidence.core.coverage, COVERAGE.COMPLETE);
    const csv = userAccessCsv({...report, systemPermissions: [{permission: "=HYPERLINK(\"x\")", state: "Granted", sources: []}]});
    assert.match(csv, /"'=HYPERLINK\(""x""\)"/);
    assert.equal(JSON.stringify(report).includes("sessionId"), false);
  });
});

describe("User Access 360: cancellation, caching and isolation", () => {
  test("a cancelled analysis stops with a cancellation error", async () => {
    const {service: svc} = service();
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(() => svc.loadObjectAccess({sources: [{id: ids.profileSet}], coverage: COVERAGE.COMPLETE},
      {signal: controller.signal}), error => error.category === ERROR_CATEGORIES.CANCELLED);
  });

  test("the core is cached per org and user; refresh reloads; a failed refresh keeps the last result as stale", async () => {
    const cacheStore = new CacheStore({backend: new MemoryStorage()});
    const first = service({cacheStore});
    await first.service.loadCore(ids.john);
    const before = first.capabilities.calls.filter(call => call === "identity").length;
    const cached = await first.service.loadCore(ids.john);
    assert.equal(cached.cacheState, "fresh");
    assert.equal(first.capabilities.calls.filter(call => call === "identity").length, before);

    const failing = service({cacheStore, fail: {identity: new SalesforceError(ERROR_CATEGORIES.SERVER_ERROR, "Down")}});
    const stale = await failing.service.loadCore(ids.john, {forceRefresh: true});
    assert.equal(stale.cacheState, "stale");
    assert.equal(stale.identity.name, "John Smith");

    const otherOrg = service({cacheStore,
      orgId: "org-two.my.salesforce.com",
      fail: {identity: new SalesforceError(ERROR_CATEGORIES.SERVER_ERROR, "Down")}});
    await assert.rejects(() => otherOrg.service.loadCore(ids.john), /Down/, "another org never sees this org's cache");
  });
});
