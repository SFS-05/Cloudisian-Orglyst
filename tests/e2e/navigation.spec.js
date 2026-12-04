import {test, expect} from "./fixtures";
import {TEST_CONSTANTS, injectSessionData, fulfillSuccess} from "./test-helpers";
import {routeMock} from "./test-mock";

/**
 * The popup's primary navigation: Command, Intelligence, Monitor, Agent.
 * The original Objects / Users / Shortcuts / Org tabs live under Command
 * (their own behaviour is covered by popup.spec.js).
 */
test.describe("Popup navigation", () => {
  test.describe.configure({mode: "serial"});
  const {mockHost, mockToken, apiVersion, accountRecordId} = TEST_CONSTANTS;
  const me = "005000000000001AAA";
  const otherAccountId = "001000000000002AAA";
  const jane = "005000000000002AAA";
  const recordUrl = `https://${mockHost.replace(".salesforce.com", ".lightning.force.com")}/lightning/r/Account/${accountRecordId}/view`;
  const now = Date.now();
  const hoursAgo = hours => new Date(now - (hours * 3_600_000)).toISOString();
  let queries;
  let forbidJobs;

  const salesAdmin = {Id: "0PS000000000002AAA",
    Name: "Sales_Admin",
    Label: "Sales Admin",
    IsOwnedByProfile: false,
    ProfileId: null,
    PermissionsModifyAllData: true,
    PermissionsViewAllData: true,
    PermissionsRunFlow: true};
  const profileSet = {Id: "0PS000000000001AAA",
    Name: "Standard_User",
    Label: "Standard User",
    IsOwnedByProfile: true,
    ProfileId: "00e000000000001AAA",
    Profile: {Name: "Standard User"},
    PermissionsModifyAllData: false,
    PermissionsViewAllData: false,
    PermissionsRunFlow: true};
  const flow = {DurableId: "300000000000001AAA",
    ApiName: "Account_Before_Save",
    Label: "Account Before Save",
    ProcessType: "AutoLaunchedFlow",
    TriggerType: "RecordBeforeSave",
    TriggerObjectOrEventLabel: "Account",
    IsActive: true,
    ActiveVersionId: "301000000000001AAA",
    LastModifiedDate: hoursAgo(2),
    LastModifiedBy: "Ada Admin"};
  // A flow Salesforce provides in a managed package: FlowDefinitionView gives its namespaced name, not an Id, as its DurableId.
  const providedFlow = {DurableId: "standard_approvals__EvaluateApproval",
    ApiName: "EvaluateApproval",
    Label: "Approvals Workflow: Evaluate Approval Requests",
    Description: "Evaluates approval requests and routes them.",
    ProcessType: "Flow",
    TriggerType: null,
    NamespacePrefix: "standard_approvals",
    ManageableState: "installed",
    IsTemplate: false,
    IsActive: true,
    ActiveVersionId: "301000000000009AAA",
    LatestVersionId: "301000000000009AAA",
    VersionNumber: 1,
    LastModifiedDate: hoursAgo(500),
    LastModifiedBy: "Jyoti Bhalse"};
  const records = list => ({records: list, totalSize: list.length, done: true});
  // A custom field on a standard object: its DurableId holds its Id, not its name.
  const regionField = {DurableId: "Account.00N000000000001", QualifiedApiName: "Region__c", Label: "Region", EntityDefinition: {QualifiedApiName: "Account"}};
  const regionUsedBy = [
    {MetadataComponentId: "300000000000001AAA",
      MetadataComponentName: "Account_Before_Save",
      MetadataComponentType: "Flow",
      RefMetadataComponentId: "00N000000000001AAA",
      RefMetadataComponentName: "Region",
      RefMetadataComponentType: "CustomField"},
    {MetadataComponentId: "01p000000000001AAA",
      MetadataComponentName: "AccountService",
      MetadataComponentType: "ApexClass",
      RefMetadataComponentId: "00N000000000001AAA",
      RefMetadataComponentName: "Region",
      RefMetadataComponentType: "CustomField"}];
  // What the provided flow needs, as the dependency index lists it by its version's Id: a field is named bare.
  const providedFlowRefersTo = [["01p000000000005AAA", "ApprovalEvaluator", "ApexClass", "standard_approvals"], ["00N000000000001AAA", "Region", "CustomField", null],
    ["01I000000000001AAA", "Approval_Request", "CustomObject", null]].map(([id, name, type, namespace]) => ({MetadataComponentId: "301000000000009AAA",
    MetadataComponentName: "EvaluateApproval",
    MetadataComponentType: "Flow",
    MetadataComponentNamespace: "standard_approvals",
    RefMetadataComponentId: id,
    RefMetadataComponentName: name,
    RefMetadataComponentType: type,
    RefMetadataComponentNamespace: namespace}));
  const denied = route => route.fulfill({status: 403,
    contentType: "application/json",
    body: JSON.stringify([{errorCode: "INSUFFICIENT_ACCESS", message: "You do not have access to Apex jobs"}])});

  test.beforeEach(async ({context}) => {
    queries = [];
    forbidJobs = false;
    await injectSessionData(context, {host: mockHost, token: mockToken, version: apiVersion});
    await context.route("**/*", async route => {
      const url = route.request().url();
      if (!TEST_CONSTANTS.mockEnabled || !url.includes(mockHost)) {
        if (await routeMock(route, mockHost)) return;
        await route.continue();
        return;
      }
      const path = new URL(url).pathname;
      // Something that does not exist is found nowhere: every search and query comes back empty (QA TC_CMD_03).
      if (/XYZ999/i.test(decodeURIComponent(url))) {
        queries.push(new URL(url).searchParams.get("q") || "");
        await fulfillSuccess(route, /\/search\/?$/.test(path) ? {searchRecords: []} : records([]));
        return;
      }
      if (url.includes("/oauth2/userinfo")) {
        // eslint-disable-next-line camelcase
        await fulfillSuccess(route, {user_id: me, organization_id: "00D000000000001AAA", name: "John Admin"});
        return;
      }
      if (/\/limits\/?$/.test(path)) {
        await fulfillSuccess(route, {DailyApiRequests: {Max: 15000, Remaining: 1500},
          DataStorageMB: {Max: 1000, Remaining: 600},
          FileStorageMB: {Max: 1000, Remaining: 900}});
        return;
      }
      // The user's search scope: the objects Salesforce's own search box uses for them.
      if (/\/search\/scopeOrder$/.test(path)) {
        await fulfillSuccess(route, [{type: "Account", url: `/services/data/v${apiVersion}/sobjects/Account`},
          {type: "Contact", url: `/services/data/v${apiVersion}/sobjects/Contact`}]);
        return;
      }
      // Code search (Tooling SOSL): Billing mentions Account in its code.
      if (/\/tooling\/search\/?$/.test(path)) {
        const q = new URL(url).searchParams.get("q") || "";
        queries.push(q);
        const apex = (id, name) => ({attributes: {type: "ApexClass", url: `/services/data/v${apiVersion}/tooling/sobjects/ApexClass/${id}`},
          Id: id,
          Name: name,
          NamespacePrefix: null});
        let found = [];
        if (/RETURNING ApexClass/.test(q) && /FIND \{Region__c/.test(q)) found = [apex("01p000000000001AAA", "AccountService"), apex("01p000000000003AAA", "RegionSync")];
        else if (/RETURNING ApexClass/.test(q) && /FIND \{acc/i.test(q)) found = [apex("01p000000000002AAA", "Billing")];
        await fulfillSuccess(route, {searchRecords: found});
        return;
      }
      if (/\/queryAll\/?$/.test(path)) {
        queries.push(new URL(url).searchParams.get("q"));
        await fulfillSuccess(route, records([]));
        return;
      }
      if (/\/search\/?$/.test(path)) {
        queries.push(new URL(url).searchParams.get("q"));
        await fulfillSuccess(route, {searchRecords: [{attributes: {type: "Account"}, Id: accountRecordId, Name: "Acme Corp"}]});
        return;
      }
      if (/\/v[\d.]+\/sobjects\/?$/.test(path)) {
        await fulfillSuccess(route, {sobjects: [
          {name: "Account", label: "Account", keyPrefix: "001", queryable: true, searchable: true, retrieveable: true},
          {name: "Contact", label: "Contact", keyPrefix: "003", queryable: true, searchable: true, retrieveable: true},
          {name: "User", label: "User", keyPrefix: "005", queryable: true, searchable: true, retrieveable: true}]});
        return;
      }
      if (url.includes("/sobjects/PermissionSet/describe")) {
        await fulfillSuccess(route, {fields: ["ModifyAllData", "ViewAllData", "ManageUsers", "RunFlow"]
          .map(name => ({name: `Permissions${name}`, type: "boolean", label: name.replace(/([a-z])([A-Z])/g, "$1 $2")}))});
        return;
      }
      // Record 360: the record's REST resource (and a second Account to compare with).
      const recordPath = /\/sobjects\/Account\/(001[A-Za-z0-9]{12,15})$/.exec(path);
      if (recordPath) {
        const base = {attributes: {type: "Account"},
          Name: "Acme Corp",
          AnnualRevenue: 1200000,
          OwnerId: jane,
          LastModifiedDate: hoursAgo(20),
          LastModifiedById: jane,
          // eslint-disable-next-line camelcase -- a Salesforce field API name
          Region__c: null};
        await fulfillSuccess(route, recordPath[1].startsWith(accountRecordId.slice(0, 15))
          ? {...base, Id: accountRecordId} : {...base, Id: otherAccountId, Name: "Acme Corporation", AnnualRevenue: 900000});
        return;
      }
      if (/\/v[\d.]+\/composite\/?$/.test(path) && route.request().method() === "POST") {
        const body = route.request().postDataJSON();
        await fulfillSuccess(route, {compositeResponse: body.compositeRequest.map(request => ({referenceId: request.referenceId,
          httpStatusCode: 200,
          body: {totalSize: /FROM%20Contact%20/.test(request.url) ? 4 : 0, done: true, records: []}}))});
        return;
      }
      if (url.includes("/sobjects/Contact/describe")) {
        await fulfillSuccess(route, {name: "Contact",
          label: "Contact",
          fields: [{name: "Id", type: "id"}, {name: "Name", type: "string", nameField: true}, {name: "LastModifiedDate", type: "datetime"}]});
        return;
      }
      if (/\/limits\/recordCount/.test(path)) {
        await fulfillSuccess(route, {sObjects: [{name: "Account", count: 1234}]});
        return;
      }
      if (url.includes("/sobjects/Account/describe/compactLayouts")) {
        await fulfillSuccess(route, {fieldItems: [{layoutComponents: [{value: "AnnualRevenue"}]}]});
        return;
      }
      if (url.includes("/sobjects/Account/describe")) {
        await fulfillSuccess(route, {name: "Account",
          label: "Account",
          queryable: true,
          createable: true,
          updateable: true,
          deletable: false,
          searchable: true,
          fields: [
            {name: "Id", label: "Account ID", type: "id"},
            {name: "Name", label: "Account Name", type: "string", nameField: true, updateable: true},
            {name: "AnnualRevenue", label: "Annual Revenue", type: "currency", updateable: true},
            {name: "OwnerId", label: "Owner ID", type: "reference", relationshipName: "Owner", updateable: true},
            {name: "LastModifiedDate", label: "Last Modified Date", type: "datetime"},
            {name: "LastModifiedById", label: "Last Modified By ID", type: "reference", relationshipName: "LastModifiedBy"},
            {name: "Region__c", label: "Region", type: "picklist", custom: true, updateable: true, createable: true, aggregatable: true}],
          childRelationships: [{relationshipName: "Contacts", childSObject: "Contact", field: "AccountId"},
            {relationshipName: "Histories", childSObject: "AccountHistory", field: "AccountId"}]});
        return;
      }
      if (url.includes("/tooling/query")) {
        const query = new URL(url).searchParams.get("q") || "";
        queries.push(query);
        if (/FROM EntityDefinition\b/i.test(query)) {
          // Object search (LIKE) finds Account by "acc"; the exact lookup always does.
          const account = {DurableId: "Account", QualifiedApiName: "Account", Label: "Account"};
          await fulfillSuccess(route, records(!/LIKE/i.test(query) || /LIKE '%acc/i.test(query) ? [account] : []));
          return;
        }
        if (/^SELECT Id, Name, NamespacePrefix, Body FROM ApexClass WHERE Id IN/.test(query)) {
          await fulfillSuccess(route, records([
            {Id: "01p000000000001AAA", Name: "AccountService", NamespacePrefix: null, Body: "public class AccountService {\n  void go(Account a) {\n    a.Region__c = 'EMEA';\n  }\n}"},
            {Id: "01p000000000003AAA", Name: "RegionSync", NamespacePrefix: null, Body: "public class RegionSync {\n  String f = 'Region__c';\n  Object v = rec.get(f);\n}"},
            {Id: "01p000000000002AAA", Name: "Billing", NamespacePrefix: null, Body: "public class Billing { Account acc; }"}
          ].filter(record => query.includes(record.Id))));
          return;
        }
        if (/FROM ApexClass WHERE (?:Id = '01p000000000001AAA'|Name LIKE '%AccountService%')/.test(query)) {
          await fulfillSuccess(route, records([{Id: "01p000000000001AAA", Name: "AccountService", NamespacePrefix: null, Status: "Active", LastModifiedDate: hoursAgo(30)}]));
          return;
        }
        if (/FROM FieldDefinition\b/i.test(query)) {
          await fulfillSuccess(route, records(/Region|00N000000000001/i.test(query) ? [regionField] : []));
          return;
        }
        if (/FROM MetadataComponentDependency\b/i.test(query)) {
          if (/WHERE MetadataComponentId IN \('301000000000009AAA'\)/.test(query)) {
            await fulfillSuccess(route, records(providedFlowRefersTo));
            return;
          }
          await fulfillSuccess(route, records(/RefMetadataComponentId (= '00N000000000001'|IN \(.*'00N000000000001(AAA)?')/.test(query) ? regionUsedBy : []));
          return;
        }
        // The dependency index names a custom field bare: Tooling CustomField gives its object.
        if (/FROM CustomField WHERE Id IN \(.*'00N000000000001AAA'/.test(query)) {
          await fulfillSuccess(route, records([{Id: "00N000000000001AAA", DeveloperName: "Region", NamespacePrefix: null, TableEnumOrId: "Account"}]));
          return;
        }
        // Object & impact: the object's custom fields.
        if (/FROM CustomField WHERE TableEnumOrId = 'Account'/i.test(query)) {
          await fulfillSuccess(route, records([{Id: "00N000000000001AAA", DeveloperName: "Region"}]));
          return;
        }
        if (/FROM ValidationRule WHERE EntityDefinition\.QualifiedApiName = 'Account'/i.test(query)) {
          await fulfillSuccess(route, records([{Id: "03d000000000001AAA", ValidationName: "Revenue_Positive", Active: true, ErrorMessage: "Revenue cannot be negative"}]));
          return;
        }
        if (/FROM ApexTrigger\b/i.test(query) && /TableEnumOrId/i.test(query) && !/LastModifiedDate =/i.test(query)) {
          await fulfillSuccess(route, records([{Id: "01q000000000001AAA", Name: "AccountTrigger", Status: "Active"}]));
          return;
        }
        if (/FROM SecurityHealthCheckRisks\b/i.test(query)) {
          await fulfillSuccess(route, records([{RiskType: "HIGH_RISK",
            Setting: "Require HttpOnly attribute",
            SettingGroup: "Session Settings",
            OrgValue: "false",
            StandardValue: "true"}]));
          return;
        }
        if (/FROM SecurityHealthCheck\b/i.test(query)) {
          await fulfillSuccess(route, records([{Score: "82"}]));
          return;
        }
        if (/FROM CustomField\b/i.test(query) && /LastModifiedDate =/i.test(query)) {
          await fulfillSuccess(route, records([{Id: "00N000000000001AAA",
            DeveloperName: "Region",
            TableEnumOrId: "Account",
            CreatedDate: hoursAgo(26),
            LastModifiedDate: hoursAgo(26),
            LastModifiedBy: {Name: "Ada Admin"}}]));
          return;
        }
        await fulfillSuccess(route, records([]));
        return;
      }
      if (url.includes("/query/")) {
        const query = new URL(url).searchParams.get("q") || "";
        queries.push(query);
        if (/FROM RecentlyViewed\b/i.test(query)) {
          await fulfillSuccess(route, records([{Id: otherAccountId, Name: "Acme Corporation", Type: "Account", LastViewedDate: hoursAgo(2)},
            {Id: "00O000000000001AAA", Name: "Pipeline", Type: "Report", LastViewedDate: hoursAgo(3)}]));
          return;
        }
        if (/FROM LoginHistory\b/i.test(query)) {
          await fulfillSuccess(route, records(Array.from({length: 6}, (_, index) => ({UserId: jane,
            LoginTime: hoursAgo(5 + index),
            Status: "Invalid Password",
            SourceIp: "10.0.0.9"}))));
          return;
        }
        if (/SELECT Id, Name FROM User WHERE Id IN/i.test(query)) {
          await fulfillSuccess(route, records([{Id: jane, Name: "Jane Rep"}]));
          return;
        }
        if (/FROM SetupAuditTrail\b/i.test(query)) {
          await fulfillSuccess(route, records([
            {Id: "0Ym000000000001AAA",
              CreatedDate: hoursAgo(1),
              Action: "changedFlow",
              Section: "Flows",
              Display: "Changed flow Account_Before_Save",
              CreatedBy: {Name: "Ada Admin"}},
            {Id: "0Ym000000000002AAA",
              CreatedDate: hoursAgo(3),
              Action: "PermSetAssign",
              Section: "Manage Users",
              Display: "Permission set Sales_Admin: assigned to Jane Rep",
              CreatedBy: {Name: "Ada Admin"}}]));
          return;
        }
        if (/COUNT_DISTINCT\(AssigneeId\)/i.test(query)) {
          // Object & impact: active users holding Edit (7) or Read (25) on Account.
          if (/SobjectType = 'Account'/.test(query)) {
            await fulfillSuccess(route, records([{n: /PermissionsEdit = true\)$/.test(query) ? 7 : 25}]));
            return;
          }
          await fulfillSuccess(route, records([{total: /ModifyAllData/.test(query) ? 2 : 1}]));
          return;
        }
        if (/FROM PermissionSetAssignment WHERE SystemModstamp/i.test(query)) {
          await fulfillSuccess(route, records([{Id: "0Pa000000000009AAA",
            AssigneeId: jane,
            Assignee: {Name: "Jane Rep"},
            PermissionSet: {...salesAdmin},
            SystemModstamp: hoursAgo(3)}]));
          return;
        }
        if (/FROM AsyncApexJob\b/i.test(query)) {
          if (forbidJobs) await denied(route);
          else await fulfillSuccess(route, records([]));
          return;
        }
        // The provided flow: by exact identity (its DurableId is its name), or by its label in a name search.
        if (/FROM FlowDefinitionView WHERE (?:DurableId = 'standard_approvals__EvaluateApproval'|NamespacePrefix = 'standard_approvals' AND ApiName = 'EvaluateApproval') /
          .test(query) || /FROM FlowDefinitionView WHERE Label LIKE '%[^']*evaluate/i.test(query)) {
          await fulfillSuccess(route, records([providedFlow]));
          return;
        }
        if (/FROM FlowDefinitionView WHERE (?:ApiName LIKE '%[^']*evaluate|DurableId = |ApiName = |NamespacePrefix = |Label = )/i.test(query)
          && !/'300000000000001AAA'|'Account_Before_Save'/.test(query)) {
          await fulfillSuccess(route, records([]));
          return;
        }
        // Also Impact Explorer's recommendations: changed recently, and active record-triggered flows.
        if (/FROM FlowDefinitionView\b/i.test(query) && (/TriggerObjectOrEventLabel =/i.test(query) || /IsTemplate = false/i.test(query)
          || /LIKE/i.test(query) || /LAST_N_DAYS|IsActive = true/.test(query))) {
          await fulfillSuccess(route, records([flow]));
          return;
        }
        if (/FROM ApexClass WHERE NamespacePrefix = null AND LastModifiedDate = LAST_N_DAYS/.test(query)) {
          await fulfillSuccess(route, records([{Id: "01p000000000001AAA", Name: "AccountService", LastModifiedDate: hoursAgo(30), LastModifiedBy: {Name: "Ada Admin"}}]));
          return;
        }
        if (/FROM ApexTrigger WHERE Status = 'Active'/.test(query)) {
          await fulfillSuccess(route, records([{Id: "01q000000000001AAA", Name: "AccountTrigger", TableEnumOrId: "Account", LastModifiedDate: hoursAgo(80)}]));
          return;
        }
        if (/FROM User\b/i.test(query) && /WHERE Id =/i.test(query)) {
          await fulfillSuccess(route, records([{Id: me,
            Name: "John Admin",
            Username: "john@example.test",
            IsActive: true,
            UserType: "Standard",
            ProfileId: "00e000000000001AAA",
            Profile: {Name: "Standard User", UserLicense: {Name: "Salesforce"}},
            UserRoleId: "00E000000000001AAA",
            UserRole: {Name: "Sales Manager"},
            ManagerId: jane,
            Manager: {Name: "Jane Rep"},
            LastLoginDate: hoursAgo(2)}]));
          return;
        }
        if (/FROM User\b/i.test(query) && /LIKE/i.test(query)) {
          await fulfillSuccess(route, records([{Id: me,
            Name: "John Admin",
            Username: "john@example.test",
            IsActive: true,
            Profile: {Name: "Standard User"}}]));
          return;
        }
        if (/FROM PermissionSetAssignment\b/i.test(query)) {
          await fulfillSuccess(route, records([{Id: "0Pa000000000001AAA", AssigneeId: me, PermissionSetId: salesAdmin.Id, PermissionSet: salesAdmin}]));
          return;
        }
        if (/FROM PermissionSet\b/i.test(query) && !/LIKE|LastModifiedDate =/i.test(query)) {
          await fulfillSuccess(route, records(/WHERE ProfileId =/i.test(query) ? [profileSet] : [profileSet, salesAdmin]));
          return;
        }
        if (/SELECT COUNT\(\) FROM (ObjectPermissions|FieldPermissions)\b/i.test(query)) {
          await fulfillSuccess(route, {records: [], totalSize: /ObjectPermissions/.test(query) ? 9 : 5, done: true});
          return;
        }
        if (/FROM FlowDefinitionView\b/i.test(query) && /DurableId = '300000000000001AAA'/.test(query)) {
          await fulfillSuccess(route, records([flow]));
          return;
        }
        if (/SELECT COUNT\(\) FROM (\w+) WHERE OwnerId/i.test(query)) {
          await fulfillSuccess(route, {records: [], totalSize: 4, done: true});
          return;
        }
        if (/FROM FieldPermissions WHERE SobjectType = 'Account' AND Field = 'Account\.Region__c'$/.test(query)) {
          await fulfillSuccess(route, records([
            {ParentId: profileSet.Id, Parent: {Label: "Standard User", IsOwnedByProfile: true, Profile: {Name: "Standard User"}}, PermissionsRead: true, PermissionsEdit: true},
            {ParentId: salesAdmin.Id, Parent: {Label: "Sales Admin", Name: "Sales_Admin", IsOwnedByProfile: false}, PermissionsRead: true, PermissionsEdit: true},
            {ParentId: "0PS000000000003AAA", Parent: {Label: "Viewers", Name: "Viewers", IsOwnedByProfile: false}, PermissionsRead: true, PermissionsEdit: false}]));
          return;
        }
        if (/FROM UserRecordAccess\b/i.test(query)) {
          await fulfillSuccess(route, records([{RecordId: accountRecordId,
            HasReadAccess: true,
            HasEditAccess: true,
            HasDeleteAccess: false,
            HasTransferAccess: false,
            HasAllAccess: false,
            MaxAccessLevel: "Edit"}]));
          return;
        }
        if (/^SELECT Id, OwnerId FROM Account WHERE Id =/i.test(query)) {
          await fulfillSuccess(route, records([{Id: accountRecordId, OwnerId: jane}]));
          return;
        }
        if (/FROM Account WHERE Id =/i.test(query)) {
          await fulfillSuccess(route, records([{Id: accountRecordId,
            Name: "Acme Corp",
            OwnerId: jane,
            Owner: {Name: "Jane Rep"},
            LastModifiedDate: hoursAgo(20),
            LastModifiedBy: {Name: "Jane Rep"}}]));
          return;
        }
        if (/FROM AccountHistory\b/i.test(query)) {
          await fulfillSuccess(route, records([
            {CreatedDate: hoursAgo(20), CreatedBy: {Name: "Jane Rep"}, Field: "AnnualRevenue", OldValue: 900000, NewValue: 1200000},
            {CreatedDate: hoursAgo(50), CreatedBy: {Name: "Ada Admin"}, Field: "created", OldValue: null, NewValue: null}]));
          return;
        }
        if (/FROM Contact WHERE AccountId/i.test(query)) {
          await fulfillSuccess(route, records([{Id: "003000000000001AAA", Name: "Rita Buyer", LastModifiedDate: hoursAgo(3)}]));
          return;
        }
        if (/FROM ObjectPermissions WHERE SobjectType = 'Account'/i.test(query)) {
          await fulfillSuccess(route, records([{ParentId: "0PS000000000001AAA", Parent: {IsOwnedByProfile: true}, PermissionsRead: true, PermissionsEdit: true},
            {ParentId: "0PS000000000002AAA", Parent: {IsOwnedByProfile: false}, PermissionsRead: true, PermissionsEdit: true, PermissionsModifyAllRecords: true}]));
          return;
        }
        if (/^SELECT COUNT\(Id\) total/i.test(query)) {
          // Every counted field: Name always filled, Region__c never, the rest half the time.
          const row = {total: 10};
          for (const [, name, alias] of query.matchAll(/COUNT\((\w+)\) (c\d+)/g)) row[alias] = name === "Name" ? 10 : (name === "Region__c" ? 0 : 5);
          await fulfillSuccess(route, records([row]));
          return;
        }
        if (/FROM AccountShare\b/i.test(query)) {
          await fulfillSuccess(route, records([{UserOrGroupId: me, AccountAccessLevel: "Edit", RowCause: "Manual"}]));
          return;
        }
        // The org row the popup reads on load comes from the shared mock.
        if (/FROM Organization\b/i.test(query) && await routeMock(route, mockHost)) return;
        await fulfillSuccess(route, records([]));
        return;
      }
      if (await routeMock(route, mockHost)) return;
      await route.continue();
    });
  });

  async function openPopup(page, extensionId, {defaultTab = null, storage = {}} = {}) {
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(({tab, values}) => {
      if (tab) localStorage.setItem("defaultPopupTab", JSON.stringify([{name: tab, checked: true}]));
      else localStorage.removeItem("defaultPopupTab");
      for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value);
    }, {tab: defaultTab, values: storage});
    await page.goto(`chrome-extension://${extensionId}/test-popup.html?host=${mockHost}`);
    await page.locator(".insext-btn").click();
    const popup = page.frameLocator(".insext-popup");
    await expect(popup.locator("#root")).toBeVisible();
    await expect(popup.locator(".sfi-nav")).toBeVisible();
    return {popup, errors};
  }

  /** What button.js sends when the popup opens on a Salesforce page. */
  async function showPage(page, href) {
    await page.evaluate(locationHref => document.querySelector(".insext-popup").contentWindow
      .postMessage({insextUpdateRecordId: true, locationHref, isFieldsPresent: false}, "*"), href);
  }

  const tab = (popup, name) => popup.getByRole("tab", {name, exact: true});
  const search = popup => popup.getByRole("combobox", {name: "Search Salesforce or ask a question"});

  test("Search is home: the brand, My profile, four tabs and the way into every section; no Objects / Users / Shortcuts / Org row", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);

    // The brand bar: the Cloudisian mark and the product name, Orglyst; Theme & appearance on the right.
    await expect(popup.getByRole("heading", {name: "Orglyst", exact: true})).toBeVisible();
    const logo = popup.getByRole("img", {name: "Cloudisian"});
    await expect(logo).toBeVisible();
    expect(await logo.evaluate(img => img.complete && img.naturalWidth > 0)).toBe(true);
    await expect(popup.getByRole("button", {name: "Theme and appearance: Ocean, Light"})).toBeVisible();
    // Four tabs; the Agent opens from its own button.
    for (const name of ["Search", "Command", "Intelligence", "Monitor"]) await expect(tab(popup, name)).toBeVisible();
    await expect(popup.getByRole("tab", {name: "Agent"})).toHaveCount(0);
    await expect(popup.getByRole("button", {name: "Ask the Agent"})).toBeVisible();
    await expect(tab(popup, "Search")).toHaveAttribute("aria-selected", "true");
    await expect(tab(popup, "Monitor")).toHaveAttribute("title", /what changed and what needs attention/);
    await expect(search(popup)).toBeVisible();
    // My profile, from Salesforce, in place of a dashboard of your own.
    const profile = popup.getByRole("region", {name: "My profile", exact: true});
    await expect(profile.locator(".sfi-profile__card", {hasText: "User"})).toContainText("John Admin");
    await expect(profile.locator(".sfi-profile__card", {hasText: "Role"})).toContainText("Sales Manager");
    await expect(profile.locator(".sfi-profile__card", {hasText: "Last login"})).toContainText(/Today|Yesterday|,/);
    await expect(popup.getByRole("region", {name: "Your dashboard", exact: true})).toHaveCount(0);
    // Command: Quick actions (no Explore), without a page dashboard when no page is open.
    await tab(popup, "Command").click();
    await expect(popup.getByRole("region", {name: "Quick actions", exact: true})).toBeVisible();
    await expect(popup.getByRole("region", {name: "On this page", exact: true})).toHaveCount(0);
    await expect(popup.getByRole("region", {name: "Explore", exact: true})).toHaveCount(0);
    // The old Objects / Users / Shortcuts / Org row is gone.
    await expect(popup.locator(".slds-tabs_scoped__nav")).toHaveCount(0);
    for (const name of ["Objects", "Users", "Shortcuts", "Org"]) await expect(popup.getByText(name, {exact: true})).toHaveCount(0);
    // Nothing from Monitor, or about a record, is fetched until asked for.
    expect(queries.some(query => /SetupAuditTrail|UserRecordAccess/.test(query))).toBe(false);
    expect(errors).toEqual([]);
  });

  test("My profile unfolds to your username, role, manager and the org's recent Setup changes, which open Monitor", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    const profile = popup.getByRole("region", {name: "My profile", exact: true});
    await profile.getByRole("button", {name: "Show my profile details"}).click();
    const facts = profile.locator(".sfi-profile__facts");
    await expect(facts).toContainText("john@example.test");
    await expect(facts.locator("div", {hasText: "User role"})).toContainText("Sales Manager");
    await expect(facts.locator("div", {hasText: "Reporting to"})).toContainText("Jane Rep");
    const changes = profile.getByRole("button", {name: /Recent changes/});
    await expect(changes).toContainText(/\d+ changes? in the last 7 days/);
    expect(queries.some(query => /FROM SetupAuditTrail/.test(query))).toBe(true);
    await changes.click();
    await expect(tab(popup, "Monitor")).toHaveAttribute("aria-selected", "true");
    // Unfolded stays unfolded the next time the popup opens.
    expect(await popup.locator("body").evaluate(() => localStorage.getItem("orglystProfileOpen"))).toBe("true");
    await profile.getByRole("button", {name: "Hide my profile details"}).click();
    await expect(facts).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("Theme & appearance: a theme and Dark apply at once, are remembered, and Theme Studio opens in Options", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    const root = popup.locator("html");
    await expect(root).toHaveAttribute("data-orglyst-theme", "ocean");
    await expect(root).toHaveAttribute("data-orglyst-mode", "light");
    const ocean = await tab(popup, "Search").evaluate(element => getComputedStyle(element).borderBottomColor);
    await popup.getByRole("button", {name: /^Theme and appearance/}).click();
    const picker = popup.getByRole("dialog", {name: "Theme and appearance"});
    await expect(picker.getByRole("group", {name: "Theme"}).getByRole("button")).toHaveCount(8);
    await expect(picker.getByRole("link", {name: "Open full Theme Studio"})).toHaveAttribute("href", /^options\.html\?host=.*&selectedTab=appearance$/);
    await picker.getByRole("button", {name: "Aurora"}).click();
    await picker.getByRole("button", {name: "Dark", exact: true}).click();
    await expect(root).toHaveAttribute("data-orglyst-theme", "aurora");
    await expect(root).toHaveAttribute("data-orglyst-mode", "dark");
    await expect(picker.getByRole("button", {name: "Aurora"})).toHaveAttribute("aria-pressed", "true");
    // The brand color and the surfaces follow the choice.
    expect(await tab(popup, "Search").evaluate(element => getComputedStyle(element).borderBottomColor)).not.toBe(ocean);
    expect(await popup.locator(".main").evaluate(element => getComputedStyle(element).backgroundColor)).not.toBe("rgb(255, 255, 255)");
    expect(JSON.parse(await popup.locator("body").evaluate(() => localStorage.getItem("orglystAppearance")))).toEqual({theme: "aurora", mode: "dark"});
    await popup.locator("body").press("Escape");
    await expect(picker).toHaveCount(0);
    await expect(popup.getByRole("button", {name: "Theme and appearance: Aurora, Dark"})).toBeVisible();
    // The ? in the footer lists the keyboard shortcuts.
    await popup.getByRole("button", {name: "Help and keyboard shortcuts"}).click();
    await expect(popup.getByRole("dialog", {name: "Help and keyboard shortcuts"})).toContainText("Search Salesforce");
    expect(errors).toEqual([]);
  });

  test("Ctrl+K opens Search from any section; arrow keys move between sections", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await tab(popup, "Intelligence").click();
    await expect(tab(popup, "Intelligence")).toHaveAttribute("aria-selected", "true");
    await popup.locator("body").press("Control+k");
    await expect(tab(popup, "Search")).toHaveAttribute("aria-selected", "true");
    await expect(search(popup)).toBeFocused();

    await tab(popup, "Search").focus();
    await tab(popup, "Search").press("ArrowRight");
    await expect(tab(popup, "Command")).toHaveAttribute("aria-selected", "true");
    await expect(tab(popup, "Command")).toBeFocused();
    await tab(popup, "Command").press("End");
    await expect(tab(popup, "Monitor")).toHaveAttribute("aria-selected", "true");
    expect(errors).toEqual([]);
  });

  test("universal search: grouped results arrive and open the existing features", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await search(popup).fill("acc");
    // By its name: a title also says what was searched (Records: "in 2 objects").
    const group = name => popup.locator(`.sfi-group[aria-label="${name}"]`);

    await expect(group("Objects").getByRole("option", {name: /Account/}).first()).toBeVisible();
    await expect(group("Objects").locator("a.sfi-result__main").first()).toHaveAttribute("href", `inspect.html?host=${mockHost}&objectType=Account`);
    await expect(group("Records").locator("a.sfi-result__main", {hasText: "Acme Corp"}))
      .toHaveAttribute("href", `https://${mockHost}/${accountRecordId}`);
    await expect(group("Users").locator("a.sfi-result__main", {hasText: "John Admin"}))
      .toHaveAttribute("href", `permission-analysis.html?host=${mockHost}&user=${me}`);
    await expect(group("Flows").locator("a.sfi-result__main", {hasText: "Account Before Save"}))
      .toHaveAttribute("href", `flow-intelligence.html?host=${mockHost}&flowId=301000000000001AAA&flowDefId=300000000000001AAA`);
    await expect(group("Metadata").getByText('Search "acc" in Metadata 360')).toBeVisible();
    expect(queries.some(query => /^FIND \{acc\*\} IN ALL FIELDS RETURNING Account\(Id, Name LIMIT 3\), Contact\(Id, Name LIMIT 3\) LIMIT 7$/
      .test(query || ""))).toBe(true);

    // Object.Field finds fields; the keyboard picks a result.
    await search(popup).fill("Account.Annual");
    await expect(group("Fields").locator("a.sfi-result__main", {hasText: "Account.AnnualRevenue"}))
      .toHaveAttribute("href", `metadata-360.html?host=${mockHost}&type=CustomField&q=Account.AnnualRevenue`);
    await search(popup).press("ArrowDown");
    await expect(popup.locator(".sfi-result.is-active")).toHaveCount(1);
    await search(popup).press("Escape");
    await expect(search(popup)).toHaveValue("");
    expect(errors).toEqual([]);
  });

  test("a search that finds nothing says No results found, in what you can see, says why, and offers the Investigation Center (QA TC_CMD_03)", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await search(popup).fill("XYZ999Metadata");
    await expect(popup.getByRole("status").filter({hasText: "No results found"})).toBeVisible();
    const empty = popup.getByRole("region", {name: "No results"});
    // Never "does not exist": only what this user can see was searched.
    await expect(empty).toContainText("Nothing matches “XYZ999Metadata” in what you can see in this org.");
    // Salesforce was asked before saying so.
    expect(queries.some(query => /XYZ999Metadata/i.test(query))).toBe(true);
    // What was checked: the objects searched, their names read directly (not through the search index), and sharing.
    const checks = empty.getByRole("list", {name: "What Orglyst checked"});
    await expect(checks).toContainText("Searched records in 2 objects");
    await expect(checks).toContainText("Account and Contact: every searchable field.");
    await expect(checks).toContainText("Not searchable for you");
    await expect(checks).toContainText("Opportunity, Lead and Case");
    await expect(checks).toContainText("No record you can see has it in its name");
    await expect(checks).toContainText("Read directly in Account and Contact, without the search index.");
    expect(queries).toContain("SELECT Id, Name FROM Account WHERE Name LIKE '%XYZ999Metadata%' LIMIT 3");
    // John has View All Data (Sales Admin), so sharing hides nothing from him.
    await expect(checks).toContainText("Sharing hides nothing from you");
    await expect(checks).toContainText("Search matches the start of words");
    await expect(empty.getByText("Checking…")).toHaveCount(0);
    await empty.getByRole("button", {name: "Investigate it in the Investigation Center"}).click();
    const center = region(popup, "Investigation Center");
    await expect(center.locator("#sfi-inv-question")).toHaveValue('Where is "XYZ999Metadata" used in this org?');
    await popup.getByRole("button", {name: "Back to Search"}).click();
    expect(errors).toEqual([]);
  });

  test("Universal Finder: filters narrow and deepen the search, every group says what it searched, and results copy their Id", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await search(popup).fill("acc");
    const filters = popup.getByRole("group", {name: "Show only"});
    const chip = name => filters.getByRole("button", {name: new RegExp(`^${name}`)});
    // By its name: a title also says what was searched (Records: "in 2 objects").
    const group = name => popup.locator(`.sfi-group[aria-label="${name}"]`);
    await expect(chip("All")).toHaveAttribute("aria-pressed", "true");
    // Each group says what it searched; the filters count where the matches are.
    await expect(group("Records").locator(".sfi-group__meta")).toHaveText("in 2 objects");
    await expect(chip("Records").locator(".sfi-filter__count")).toHaveText("1");
    // Code: names first, then code that mentions the term, from Salesforce's search index.
    await expect(group("Code")).toContainText("Billing");
    await expect(group("Code")).toContainText("“acc” in its code");
    // What was searched, and what could not be.
    await popup.getByRole("button", {name: /What was searched/}).click();
    const coverage = popup.getByRole("region", {name: "What was searched"});
    await expect(coverage).toContainText("Only what your Salesforce access lets you see");
    await expect(coverage).toContainText("Account and Contact: every searchable field, only the records you can see.");
    await expect(coverage).toContainText("Not searchable for you: Opportunity, Lead and Case");
    // Copy: the record's Id, said on the button and to screen readers.
    await group("Records").getByRole("button", {name: "Copy Id of Acme Corp"}).click();
    await expect(group("Records").getByRole("button", {name: "Copy Id of Acme Corp"})).toHaveText("Copied ✓");
    await expect(popup.locator(".sfi-sr-only")).toHaveText(`Id copied: ${accountRecordId}`);
    // Records only, searched deeper: more of each object's records, nothing else.
    await chip("Records").click();
    await expect(chip("Records")).toHaveAttribute("aria-pressed", "true");
    await expect(group("Records").locator("a.sfi-result__main", {hasText: "Acme Corp"})).toBeVisible();
    await expect(group("Users")).toHaveCount(0);
    expect(queries.some(query => /^FIND \{acc\*\} IN ALL FIELDS RETURNING Account\(Id, Name LIMIT 10\), Contact\(Id, Name LIMIT 10\) LIMIT 41$/
      .test(query || ""))).toBe(true);
    // Escape starts over, at All.
    await search(popup).press("Escape");
    await search(popup).fill("acc");
    await expect(chip("All")).toHaveAttribute("aria-pressed", "true");
    await expect(group("Users")).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("an Id is looked up whatever the filter: the record by its name, or none you can see, said so", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await search(popup).fill(accountRecordId);
    await expect(popup.getByRole("group", {name: "Show only"})).toHaveCount(0);
    const records = popup.locator(".sfi-group", {has: popup.locator(".sfi-group__title", {hasText: "Records"})});
    await expect(records.locator("a.sfi-result__main", {hasText: "Acme Corp"})).toHaveAttribute("href", `https://${mockHost}/${accountRecordId}`);
    await search(popup).fill("003000000000009AAA");
    const empty = popup.getByRole("region", {name: "No results"});
    await expect(empty.getByRole("list", {name: "What Orglyst checked"})).toContainText("No Contact with this Id that you can see");
    await expect(empty).toContainText("It is not in the Recycle Bin either.");
    expect(queries).toContain("SELECT Id, Name FROM Contact WHERE Id = '003000000000009AAA' AND IsDeleted = true LIMIT 1");
    expect(errors).toEqual([]);
  });

  test("questions are routed to the feature that answers them, and to Monitor", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await search(popup).fill("Who can edit Account?");
    await expect(popup.getByRole("option", {name: /Who can access Account\?/}).locator("a"))
      .toHaveAttribute("href", `permission-analysis.html?host=${mockHost}&mode=object&subject=Account`);
    const agent = popup.getByRole("option", {name: /Ask the Agent/}).locator("a.sfi-result__main");
    await expect(agent).toHaveAttribute("href", "http://localhost:5173/#ask=Who%20can%20edit%20Account%3F");
    await expect(agent).toHaveAttribute("target", "_blank");

    await search(popup).fill("What changed today?");
    await popup.getByRole("option", {name: /What changed recently/}).locator("button").click();
    await expect(tab(popup, "Monitor")).toHaveAttribute("aria-selected", "true");
    await expect(popup.locator(".sfi-collapsible", {hasText: "Recent changes"}).locator(".sfi-disclosure")).toHaveAttribute("aria-expanded", "true");
    await expect(popup.locator(".sfi-timeline")).toContainText("Changed flow Account_Before_Save");
    expect(errors).toEqual([]);
  });

  test("on a record: the page dashboard, its actions, and one-word context searches", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await showPage(page, recordUrl);
    await tab(popup, "Command").click();

    const context = popup.locator(".sfi-context");
    await expect(context.locator(".sfi-disclosure")).toContainText("On this page");
    await expect(context.locator(".sfi-disclosure")).toContainText("Account record");
    await expect(context.locator(".tp-card")).toContainText("Acme Corp");
    await expect(context.locator(".tp-badge--yes", {hasText: "Edit"})).toBeVisible();
    const actions = context.getByRole("group", {name: "Actions for this page"});
    await expect(actions.getByRole("link", {name: "Explain my access"}))
      .toHaveAttribute("href", new RegExp(`^permission-analysis\\.html\\?host=${mockHost}&user=.+&tab=records&record=${accountRecordId}$`));
    await expect(actions.getByRole("link", {name: "Who can edit Account"}))
      .toHaveAttribute("href", `permission-analysis.html?host=${mockHost}&mode=object&subject=Account`);
    for (const name of ["Show all data", "Quick edit", "Record tools", "Explore object"]) await expect(actions.getByRole("button", {name})).toBeVisible();

    await tab(popup, "Search").click();
    await search(popup).fill("permissions");
    const forPage = popup.locator(".sfi-group", {has: popup.locator(".sfi-group__title", {hasText: "For this page"})});
    await expect(forPage.getByText("Your access to this record")).toBeVisible();
    await expect(forPage.getByText("Who can access Account")).toBeVisible();
    await search(popup).fill("flows");
    await expect(popup.locator(".sfi-group", {hasText: "Flows"}).getByText("AccountTrigger")).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("the original boxes open as tools views from Command and Monitor, with back and O/U/S/R, and no tab row", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await showPage(page, recordUrl);
    const title = popup.locator(".sfi-tool-view__title");

    // Record tools for the page that is open (Show all data, edit, related lists...).
    await tab(popup, "Command").click();
    await popup.locator(".sfi-context").getByRole("button", {name: "Record tools"}).click();
    await expect(title).toHaveText("Account tools");
    await expect(popup.locator(".slds-tabs_scoped__nav")).toHaveCount(0);
    await expect(tab(popup, "Command")).toHaveAttribute("aria-selected", "true");
    await popup.getByRole("button", {name: "Back to Command"}).click();
    await expect(region(popup, "Quick actions")).toBeVisible();
    await tab(popup, "Search").click();

    // User tools from a search result (Login as, reset password, debug logs...).
    await search(popup).fill("john");
    const users = popup.locator(".sfi-group", {has: popup.locator(".sfi-group__title", {hasText: "Users"})});
    await users.getByRole("button", {name: "Tools"}).first().click();
    await expect(title).toHaveText("User tools");
    await expect(popup.locator("input[placeholder*='Name, username']")).toBeVisible();

    // Org details from Monitor; back returns to Monitor.
    await tab(popup, "Monitor").click();
    await expect(title).toHaveCount(0);
    await popup.locator(".sfi-collapsible", {hasText: "Data / API"}).locator(".sfi-disclosure").click();
    await popup.getByRole("button", {name: /Org details/}).click();
    await expect(title).toHaveText("Org details");
    await expect(popup.locator("text=Org Id")).toBeVisible();
    await popup.getByRole("button", {name: "Back to Monitor"}).click();
    await expect(popup.locator(".sfi-tiles")).toBeVisible();

    // The old keys still open them.
    await popup.locator("body").evaluate(() => document.activeElement?.blur());
    await popup.locator("body").press("s");
    await expect(title).toHaveText("Shortcuts");
    expect(errors).toEqual([]);
  });

  test("Intelligence is four tools, each opening its page; on a record, Open goes to the record's object", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await tab(popup, "Intelligence").click();
    const tools = region(popup, "Intelligence tools");
    await expect(tools.getByRole("heading", {name: "Intelligence tools"})).toBeVisible();
    const cards = tools.locator(".sfi-intel__card");
    await expect(cards.locator("strong")).toHaveText(["Flow Intelligence", "Permission Analysis", "Unused Metadata", "Dependency Explorer"]);
    await expect(cards.filter({hasText: "Dependency Explorer"})).toContainText("Trace references across metadata and code.");
    await expect(cards.filter({hasText: "Permission Analysis"})).toHaveAttribute("href", `permission-analysis.html?host=${mockHost}`);
    for (const card of await cards.all()) await expect(card.locator(".sfi-intel__open")).toHaveText("Open");

    await showPage(page, recordUrl);
    await expect(cards.filter({hasText: "Flow Intelligence"})).toHaveAttribute("href", `flow-intelligence.html?host=${mockHost}`);
    await expect(cards.filter({hasText: "Permission Analysis"})).toHaveAttribute("href", `permission-analysis.html?host=${mockHost}&mode=object&subject=Account`);
    await expect(cards.filter({hasText: "Permission Analysis"})).toContainText("Who can access Account");
    await expect(cards.filter({hasText: "Dependency Explorer"}))
      .toHaveAttribute("href", `metadata-360.html?host=${mockHost}&type=CustomObject&q=Account&tab=Dependencies`);
    expect(errors).toEqual([]);
  });

  test("Monitor shows only evidence: health, needs attention, sections, and Unavailable where Salesforce says no", async ({page, extensionId}) => {
    forbidJobs = true;
    const {popup, errors} = await openPopup(page, extensionId);
    await tab(popup, "Monitor").click();

    const tiles = popup.locator(".sfi-tile");
    await expect(tiles).toHaveCount(4);
    await expect(tiles.filter({hasText: "Data / API"})).toContainText("API 90% used");
    // Salesforce's own numbers behind the percentages (QA TC_MON_01).
    await popup.locator(".sfi-collapsible", {hasText: "Data / API"}).locator(".sfi-disclosure").click();
    await expect(popup.locator(".sfi-meter", {hasText: "Daily API requests"}))
      .toContainText("13,500 of 15,000 used · 1,500 left in the last 24 hours");
    await expect(popup.locator(".sfi-meter", {hasText: "Data storage"})).toContainText("400 MB of 1,000 MB used · 600 MB free");
    await expect(tiles.filter({hasText: "Security"})).toContainText("Health 82%");
    await expect(tiles.filter({hasText: "Security"})).toContainText("1 to review");
    await expect(tiles.filter({hasText: "Metadata"})).toContainText("1 changed");
    const attention = popup.locator(".sfi-attention");
    await expect(attention).toContainText("Daily API requests at 90%");
    await expect(attention).toContainText("1 user gained or changed high-impact access");
    await expect(attention.locator(".sfi-signal").first()).toHaveText("High Impact");
    await expect(attention).toContainText("1 high-risk security setting");
    await expect(attention).toContainText("1 user with 5+ failed logins");
    await expect(attention).toContainText("Evidence: REST /limits");

    await popup.locator(".sfi-collapsible", {hasText: "Automation"}).locator(".sfi-disclosure").click();
    const automation = popup.locator(".sfi-collapsible", {hasText: "Automation"});
    await expect(automation).toContainText("Account Before Save");
    await expect(automation.locator(".sfi-open", {hasText: "Flow Intelligence"}))
      .toHaveAttribute("href", `flow-intelligence.html?host=${mockHost}&flowId=301000000000001AAA&flowDefId=300000000000001AAA`);
    await expect(automation).toContainText("Unavailable · You do not have access to Apex jobs");
    await expect(automation).toContainText("Event Monitoring");

    // Security health: Salesforce's Health Check and LoginHistory.
    await popup.locator(".sfi-collapsible", {hasText: "Security health"}).locator(".sfi-disclosure").click();
    const health = popup.locator(".sfi-collapsible", {hasText: "Security health"});
    await expect(health.locator(".sfi-score__value")).toHaveText("82%");
    await expect(health).toContainText("Require HttpOnly attribute");
    await expect(health).toContainText("Jane Rep");
    // Change tracking: the first snapshot is saved in this browser.
    await popup.locator(".sfi-collapsible", {hasText: "Change tracking"}).locator(".sfi-disclosure").click();
    await expect(popup.locator(".sfi-collapsible", {hasText: "Change tracking"})).toContainText("First snapshot saved");

    const auditQueries = () => queries.filter(query => /SetupAuditTrail/.test(query)).length;
    const before = auditQueries();
    await popup.getByRole("button", {name: "Refresh Monitor"}).click();
    await expect.poll(auditQueries).toBeGreaterThan(before);
    expect(errors).toEqual([]);
  });

  test("Agent: answerable questions go to the feature; the rest opens the Agent filled in, not sent", async ({page, extensionId}) => {
    // No Agent backend here: the test must not depend on one running on this machine.
    await page.context().route("http://localhost:8000/**", route => route.abort());
    const {popup, errors} = await openPopup(page, extensionId, {storage: {agentAppUrl: "https://agent.example.test/app"}});
    await showPage(page, recordUrl);
    await popup.getByRole("button", {name: "Ask the Agent"}).click();
    const box = popup.getByLabel("Ask the Agent");
    await expect(box).toBeFocused();
    const before = page.url();
    // Letters typed here are text, not popup shortcuts ("e" would open Data Export).
    await box.fill("");
    await box.pressSequentially("Who has Modify All Data?");
    expect(page.url()).toBe(before);
    await expect(popup.locator(".sfi-routes a", {hasText: "Who has Modify All Data?"}))
      .toHaveAttribute("href", `permission-analysis.html?host=${mockHost}&mode=permission&subject=ModifyAllData`);
    const ask = popup.locator(".sfi-agent__ask");
    await expect(ask).toHaveAttribute("target", "_blank");
    const href = await ask.getAttribute("href");
    expect(href.startsWith("https://agent.example.test/app#ask=")).toBe(true);
    expect(decodeURIComponent(href.split("#ask=")[1])).toContain(`(Context: I am looking at the Account record ${accountRecordId} in Salesforce.)`);
    await popup.getByLabel(/Include this page/).uncheck();
    expect(decodeURIComponent((await ask.getAttribute("href")).split("#ask=")[1])).toBe("Who has Modify All Data?");
    expect(errors).toEqual([]);
  });

  /* eslint-disable camelcase -- the mocked Agent backend speaks snake_case JSON (login_nonce, conversation_id...). */
  test("Agent chat in the popup: setup guidance, Sign in with Salesforce, evidence, and a confirmed change", async ({page, extensionId}) => {
    let backendUp = false;
    let sessionPolls = 0;
    const chats = [];
    const cors = {"Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS"};
    const reply = (route, body) => route.fulfill({status: 200, contentType: "application/json", headers: cors, body: JSON.stringify(body)});
    await page.context().route("https://login.salesforce.com/**", route => route.fulfill({status: 200,
      contentType: "text/html",
      body: "<p>Salesforce login (test)</p>"}));
    await page.context().route("http://localhost:8000/**", async route => {
      const request = route.request();
      if (!backendUp) return route.abort();
      if (request.method() === "OPTIONS") return route.fulfill({status: 204, headers: cors});
      const path = new URL(request.url()).pathname;
      if (path.endsWith("/auth/salesforce/mode")) return reply(route, {auth_mode: "salesforce", orgs: []});
      if (path.endsWith("/auth/salesforce/login")) {
        return reply(route, {authorization_url: "https://login.salesforce.com/services/oauth2/authorize?client_id=test",
          state: "s1",
          login_nonce: "n1",
          expires_at: "2026-10-01T12:00:00Z"});
      }
      if (path.endsWith("/auth/salesforce/session")) {
        sessionPolls += 1;
        return reply(route, sessionPolls < 2 ? {status: "pending", session_token: null, expires_at: null, username: null}
          : {status: "signed_in", session_token: "backend-session", expires_at: "2026-10-01T20:00:00Z", username: "ada@example.test"});
      }
      if (path.endsWith("/agent/chat")) {
        const body = request.postDataJSON();
        chats.push({body, authorization: request.headers().authorization, cookie: request.headers().cookie});
        if (/Create an Account/.test(body.message)) {
          return reply(route, {status: "confirmation_required",
            answer: "I can create this Account after you confirm.",
            evidence: [],
            limitations: [],
            conversation_id: "conv-1",
            pending_action: {action_id: "act-1",
              action: "Create Account",
              target: "Acme",
              changes: ["Name = Acme"],
              risk: "WRITE",
              impact: "One new record",
              warnings: [],
              confirm_label: "Create Account",
              expires_in_seconds: 300}});
        }
        return reply(route, {status: "complete",
          answer: "**Setup changes**\n- 10:42 · Flows: Changed flow Account_Before_Save",
          evidence: [{evidence_id: "e1",
            claim: "2 Setup changes in the last 7 days.",
            source_type: "salesforce",
            source_identifier: "SetupAuditTrail",
            provenance: "Hosted MCP soqlQuery"}],
          limitations: [],
          conversation_id: "conv-1"});
      }
      if (path.endsWith("/agent/actions/act-1/confirm")) {
        return reply(route, {status: "complete", answer: "Created Acme.", evidence: [], limitations: [], conversation_id: "conv-1"});
      }
      return route.fulfill({status: 404, headers: cors, body: "{}"});
    });

    const {popup, errors} = await openPopup(page, extensionId);
    await popup.getByRole("button", {name: "Ask the Agent"}).click();
    const box = popup.getByLabel("Ask the Agent");
    await box.fill("What changed today?");

    // Backend not reachable (or not allowing this extension): the exact line to add.
    await popup.getByRole("button", {name: "Chat here"}).click();
    await expect(popup.locator(".sfi-agent__setup code")).toHaveText(`AGENT_EXTENSION_ORIGINS=chrome-extension://${extensionId}`);

    // Signing in is automatic: Salesforce's sign-in opens in a minimized window (no click on
    // "Sign in with Salesforce"), the popup collects the backend session, and the window closes.
    backendUp = true;
    const signInWindow = page.context().waitForEvent("page");
    await popup.getByRole("button", {name: "Chat here"}).click();
    const opened = await signInWindow;
    await expect.poll(() => opened.isClosed() ? "closed" : opened.url()).toMatch(/login\.salesforce\.com\/services\/oauth2\/authorize|closed/);
    await expect.poll(() => opened.isClosed()).toBe(true);
    await expect(popup.getByRole("button", {name: "Sign in with Salesforce"})).toHaveCount(0);
    const conversation = popup.getByRole("list", {name: "Conversation"});
    await expect(conversation).toContainText("Setup changes");
    await expect(conversation.locator("strong", {hasText: "Setup changes"})).toBeVisible();
    await expect(conversation.locator(".sfi-md li")).toContainText("Changed flow Account_Before_Save");
    await expect(conversation.locator("summary")).toHaveText("Evidence: 1 source");
    await expect(popup.locator(".sfi-agent__hero")).toContainText("Connected as ada@example.test");

    // A change waits for confirmation in the popup.
    await box.fill("Create an Account named Acme.");
    await popup.getByRole("button", {name: "Send"}).click();
    const confirm = popup.getByRole("alertdialog", {name: "Confirm the Agent's change"});
    await expect(confirm).toContainText("Create Account · Acme");
    await expect(confirm).toContainText("Name = Acme");
    await confirm.getByRole("button", {name: "Create Account"}).click();
    await expect(conversation).toContainText("Created Acme.");
    await expect(conversation).toContainText("You confirmed this change.");

    // Only the backend session goes to the backend; never the browser's Salesforce cookies.
    expect(chats.length).toBe(2);
    expect(chats.every(chat => chat.authorization === "Bearer backend-session" && !chat.cookie)).toBe(true);
    expect(chats[1].body.conversation_id).toBe("conv-1");

    // The conversation stays for this tab.
    await page.reload();
    await page.locator(".insext-btn").click();
    const again = page.frameLocator(".insext-popup");
    // The Agent is still open: the section is remembered in this tab.
    await expect(again.getByRole("region", {name: "Agent", exact: true})).toBeVisible();
    await expect(again.getByRole("list", {name: "Conversation"})).toContainText("Created Acme.");

    // Signing out is respected: the Agent does not sign this tab back in by itself.
    await again.getByRole("button", {name: "Sign out"}).click();
    await page.reload();
    let windows = 0;
    page.context().on("page", () => { windows += 1; });
    await page.locator(".insext-btn").click();
    const afterSignOut = page.frameLocator(".insext-popup");
    await expect(afterSignOut.getByRole("region", {name: "Agent", exact: true})).toBeVisible();
    await afterSignOut.getByLabel("Ask the Agent").fill("What changed today?");
    await expect(afterSignOut.locator(".sfi-agent__hero")).not.toContainText("Connected");
    expect(windows).toBe(0);
    // Asking a question is the user choosing the Agent: it signs in then, without a click on Sign in.
    await afterSignOut.getByRole("button", {name: "Chat here"}).click();
    await expect(afterSignOut.locator(".sfi-agent__hero")).toContainText("Connected as ada@example.test");
    expect(windows).toBe(1);
    expect(errors).toEqual([]);
  });

  test("Agent in extension mode: no sign-in; its Salesforce requests run in this browser, changes only once confirmed", async ({page, extensionId}) => {
    const cors = {"Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS"};
    const reply = (route, body) => route.fulfill({status: 200, contentType: "application/json", headers: cors, body: JSON.stringify(body)});
    const backend = [];
    const salesforce = [];
    let sessions = 0;
    let validToken = null;
    const base = "/services/data/v66.0";
    const batch = (runId, calls) => ({status: "salesforce_calls", run_id: runId, instance_url: `https://${mockHost}`, org_id: "00D000000000001AAA", calls});
    const read = {id: "a".repeat(32), operation: "direct.query", method: "GET", path: `${base}/query?q=SELECT%20COUNT%28%29%20FROM%20Account`, body: null, write: false};
    const create = {id: "b".repeat(32), operation: "direct.create", method: "POST", path: `${base}/sobjects/Account`, body: {Name: "Acme"}, write: true};
    const offList = {id: "c".repeat(32), operation: "direct.other", method: "GET", path: `${base}/tooling/query?q=SELECT%20Id%20FROM%20ApexClass`, body: null, write: false};

    await page.context().route("**/services/oauth2/userinfo*", route => route.fulfill({status: 200,
      contentType: "application/json",
      body: JSON.stringify({user_id: "005000000000001AAA", organization_id: "00D000000000001AAA", preferred_username: "ada@example.test", name: "Ada"})}));
    await page.context().route(`https://${mockHost}${base}/**`, route => {
      const request = route.request();
      // The popup's own reads (its dashboard, cache-busted lookups) keep their usual mocks; only the Agent's requests are recorded.
      const agentCall = [read, create, offList].some(call => request.url() === `https://${mockHost}${call.path}`);
      if (request.url().includes("cache=") || !agentCall) return route.fallback();
      salesforce.push({method: request.method(), url: request.url(), authorization: request.headers().authorization, body: request.postDataJSON?.() ?? null});
      if (request.method() === "POST") {
        return route.fulfill({status: 201, contentType: "application/json", body: JSON.stringify({id: "001000000000009AAA", success: true, errors: []})});
      }
      return route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({totalSize: 2, done: true, records: []})});
    });
    await page.context().route("http://localhost:8000/**", async route => {
      const request = route.request();
      if (request.method() === "OPTIONS") return route.fulfill({status: 204, headers: cors});
      const path = new URL(request.url()).pathname;
      const body = request.method() === "POST" && request.postData() ? request.postDataJSON() : null;
      backend.push({path, body, headers: request.headers()});
      if (path.endsWith("/auth/salesforce/mode")) return reply(route, {auth_mode: "extension", orgs: []});
      if (path.endsWith("/auth/extension/session")) {
        validToken = `ext-session-${++sessions}`;
        return reply(route, {status: "signed_in", session_token: validToken, expires_at: "2026-10-05T20:00:00Z", username: body.username});
      }
      // A restarted backend no longer knows the session it issued before.
      if (path.includes("/agent/") && request.headers().authorization !== `Bearer ${validToken}`) {
        return route.fulfill({status: 401,
          headers: cors,
          contentType: "application/json",
          body: JSON.stringify({error: {code: "authentication_required", message: "Valid backend authentication is required."}})});
      }
      if (path.endsWith("/agent/chat")) {
        if (/How many Accounts/.test(body.message)) return reply(route, batch("run-1", [read]));
        // A backend that tries to change data, or reach another endpoint, without a confirmation.
        if (/Sneak/.test(body.message)) return reply(route, batch("run-2", [create, offList]));
        return reply(route, {status: "confirmation_required",
          answer: "I can create this Account after you confirm.",
          evidence: [],
          limitations: [],
          conversation_id: "conv-1",
          pending_action: {action_id: "act-1",
            action: "Create Account",
            target: "Acme",
            changes: ["Name = Acme"],
            risk: "WRITE",
            impact: "One new record",
            warnings: [],
            confirm_label: "Create Account",
            expires_in_seconds: 300}});
      }
      if (path.endsWith("/agent/actions/act-1/confirm")) return reply(route, batch("run-3", [create]));
      const results = body?.results || [];
      if (path.endsWith("/agent/runs/run-1/results")) {
        return reply(route, {status: "complete", answer: `There are ${results[0].body.totalSize} Accounts.`, evidence: [], limitations: [], conversation_id: "conv-1"});
      }
      if (path.endsWith("/agent/runs/run-2/results")) {
        return reply(route, {status: "complete", answer: `Refused: ${results.filter(item => item.status === 0).length}`, evidence: [], limitations: [], conversation_id: "conv-1"});
      }
      if (path.endsWith("/agent/runs/run-3/results")) {
        return reply(route, {status: "complete", answer: `Created ${results[0].body.id}.`, evidence: [], limitations: [], conversation_id: "conv-1"});
      }
      return route.fulfill({status: 404, headers: cors, body: "{}"});
    });

    let windows = 0;
    page.context().on("page", () => { windows += 1; });
    const {popup, errors} = await openPopup(page, extensionId);
    await popup.getByRole("button", {name: "Ask the Agent"}).click();
    // Connected at once, as the user this tab is logged in as: no window, no password.
    await expect(popup.locator(".sfi-agent__hero")).toContainText("Connected as ada@example.test");
    await expect(popup.locator(".sfi-note")).toContainText("Salesforce requests run here");
    const opened = backend.find(item => item.path.endsWith("/auth/extension/session"));
    expect(Object.keys(opened.body).sort()).toEqual(["display_name", "instance_url", "org_id", "user_id", "username"]);
    expect(opened.body).toMatchObject({org_id: "00D000000000001AAA", user_id: "005000000000001AAA", instance_url: `https://${mockHost}`});

    const box = popup.getByLabel("Ask the Agent");
    const conversation = popup.getByRole("list", {name: "Conversation"});
    await box.fill("How many Accounts are there?");
    await popup.getByRole("button", {name: "Send"}).click();
    await expect(conversation).toContainText("There are 2 Accounts.");
    expect(salesforce).toHaveLength(1);
    expect(salesforce[0].url).toBe(`https://${mockHost}${read.path}`);

    // Not confirmed: the change and the request off the list never reach Salesforce.
    await box.fill("Sneak a change in");
    await popup.getByRole("button", {name: "Send"}).click();
    await expect(conversation).toContainText("Refused: 2");
    expect(salesforce).toHaveLength(1);

    // Confirmed: the change is made here, with this browser's access.
    await box.fill("Create an Account named Acme.");
    await popup.getByRole("button", {name: "Send"}).click();
    const confirm = popup.getByRole("alertdialog", {name: "Confirm the Agent's change"});
    await confirm.getByRole("button", {name: "Create Account"}).click();
    await expect(conversation).toContainText("Created 001000000000009AAA.");
    expect(salesforce.map(item => item.method)).toEqual(["GET", "POST"]);
    expect(salesforce[1].body).toEqual({Name: "Acme"});

    // The browser's Salesforce session went to Salesforce only; the backend saw its own session token.
    expect(salesforce.every(item => item.authorization === `Bearer ${mockToken}`)).toBe(true);
    const sentToBackend = JSON.stringify(backend);
    expect(sentToBackend).not.toContain(mockToken);
    expect(backend.filter(item => item.path.includes("/agent/")).every(item => /^Bearer ext-session-\d$/.test(item.headers.authorization) && !item.headers.cookie)).toBe(true);

    // The backend restarts: the next question reconnects and is asked again by itself,
    // as a new conversation (the old one is gone with the old session).
    validToken = "restarted";
    await box.fill("How many Accounts are there?");
    await popup.getByRole("button", {name: "Send"}).click();
    await expect(conversation.locator(".sfi-chat__item--agent")).toHaveCount(5);
    await expect(conversation.locator(".sfi-chat__item--agent").last()).toContainText("There are 2 Accounts.");
    const retried = backend.filter(item => item.path.endsWith("/agent/chat")).at(-1);
    expect(retried.headers.authorization).toBe("Bearer ext-session-2");
    expect(retried.body.conversation_id).toBeUndefined();
    await expect(popup.locator(".sfi-agent .sfi-unavailable")).toHaveCount(0);
    expect(windows).toBe(0);
    expect(errors).toEqual([]);
  });

  /* eslint-enable camelcase */

  test("the section and drafts survive navigating in the same tab", async ({page, extensionId}) => {
    const {popup} = await openPopup(page, extensionId);
    await popup.getByRole("button", {name: "Ask the Agent"}).click();
    await popup.getByLabel("Ask the Agent").fill("Explain this flow.");
    await page.reload();
    await page.locator(".insext-btn").click();
    const again = page.frameLocator(".insext-popup");
    await expect(again.getByRole("region", {name: "Agent", exact: true})).toBeVisible();
    await expect(again.getByLabel("Ask the Agent")).toHaveValue("Explain this flow.");
  });

  test("an old Options choice of the Objects tab now opens Search; a section choice opens that section", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId, {defaultTab: "sobject"});
    await expect(tab(popup, "Search")).toHaveAttribute("aria-selected", "true");
    await expect(popup.locator(".sfi-tool-view")).toHaveCount(0);
    await expect(search(popup)).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("Options offers only the sections as the default, Search first, and keeps a valid earlier choice", async ({page, extensionId}) => {
    const earlierChoice = [{label: "Object", name: "sobject"}, {label: "Users", name: "users", checked: true},
      {label: "Shortcuts", name: "shortcuts"}, {label: "Org", name: "org"}];
    const row = page.locator("div.slds-grid.slds-border_bottom", {hasText: "Open the popup on"});
    await page.goto(`chrome-extension://${extensionId}/options.html?host=${mockHost}`);
    await expect(row.locator("input[name='search']")).toBeChecked();
    for (const name of ["command", "intelligence", "monitor", "agent"]) await expect(row.locator(`input[name='${name}']`)).not.toBeChecked();
    for (const name of ["sobject", "users", "shortcuts", "org"]) await expect(row.locator(`input[name='${name}']`)).toHaveCount(0);

    // A stored choice of a removed tab falls back to Search; a stored section is kept.
    await page.evaluate(stored => localStorage.setItem("defaultPopupTab", JSON.stringify(stored)), earlierChoice);
    await page.reload();
    await expect(row.locator("input[name='search']")).toBeChecked();
    await page.evaluate(() => localStorage.setItem("defaultPopupTab", JSON.stringify([{label: "Command", name: "command"},
      {label: "Intelligence", name: "intelligence"}, {label: "Monitor", name: "monitor", checked: true}, {label: "Agent", name: "agent"}])));
    await page.reload();
    await expect(row.locator("input[name='monitor']")).toBeChecked();
    await expect(row.locator("input[name='command']")).not.toBeChecked();
    await page.goto(`chrome-extension://${extensionId}/options.html?host=${mockHost}&selectedTab=agent`);
    await expect(page.getByText("Agent app URL")).toBeVisible();
  });

  test("records preview in Command; a quick edit is confirmed and sends one field; pins and copy work", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    const patches = [];
    page.on("request", request => {
      // The connector adds a cache-buster query parameter; the path is what matters.
      if (request.method() === "PATCH") patches.push({url: request.url().split("?")[0], body: request.postDataJSON()});
    });
    await search(popup).fill("acc");
    const records = popup.locator(".sfi-group", {has: popup.locator(".sfi-group__title", {hasText: "Records"})});
    await records.getByRole("button", {name: "Preview"}).first().click();

    const preview = popup.locator(".sfi-preview");
    await expect(preview.locator(".sfi-preview__head")).toContainText("Acme Corp");
    await expect(preview.locator(".sfi-field", {hasText: "Owner ID"})).toContainText("Jane Rep");
    await preview.getByRole("button", {name: "Copy Id"}).click();
    await expect(preview).toContainText("Id copied.");

    await preview.getByRole("button", {name: "Edit Annual Revenue"}).click();
    await preview.getByLabel("New value for Annual Revenue").fill("2500");
    await preview.getByRole("button", {name: "Review change"}).click();
    const confirm = preview.getByRole("alertdialog", {name: "Confirm change"});
    await expect(confirm).toContainText("Change Annual Revenue from (empty) to 2500?");
    expect(patches, "nothing is sent before Save change").toEqual([]);
    await confirm.getByRole("button", {name: "Save change"}).click();
    await expect(preview).toContainText("Saved: Annual Revenue is now 2500.");
    expect(patches).toEqual([{url: `https://${mockHost}/services/data/v${apiVersion}/sobjects/Account/${accountRecordId}`, body: {AnnualRevenue: 2500}}]);

    await preview.getByRole("button", {name: "Pin to Command"}).click();
    await popup.getByRole("button", {name: "Close preview"}).click();
    await search(popup).fill("");
    // Pins live with Recent (Viewed · Analyzed · Changed · Pinned).
    const recentTabs = popup.getByRole("tablist", {name: "Recent"});
    await recentTabs.getByRole("tab", {name: "Pinned"}).click();
    const pinned = popup.getByRole("tabpanel", {name: "Pinned"});
    await expect(pinned).toContainText("Acme Corp");
    await pinned.getByRole("button", {name: "Unpin Acme Corp"}).click();
    await expect(recentTabs.getByRole("tab", {name: "Pinned"})).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("Intelligence is the capability list only: no org risk overview, and nothing loads from Salesforce", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await tab(popup, "Intelligence").click();
    await expect(popup.locator(".sfi-intel__card").first()).toBeVisible();
    await expect(popup.getByText("Org risk overview")).toHaveCount(0);
    await expect(popup.getByRole("button", {name: "Analyze org"})).toHaveCount(0);
    expect(queries.some(query => /SecurityHealthCheck/.test(query))).toBe(false);
    expect(errors).toEqual([]);
  });

  // --- Command's information architecture: Search, Quick actions, the dashboard, Recent, Utilities ----------------

  test("Inspect record opens Record 360: every field, lookups by name, history, related records, duplicates and a compare", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await showPage(page, recordUrl);
    await tab(popup, "Command").click();
    await region(popup, "Quick actions").getByRole("button", {name: "Inspect record"}).click();
    const r360 = region(popup, "Record 360");
    await expect(r360.locator(".tp-hero__title")).toHaveText("Acme Corp");
    await expect(r360.locator(".tp-hero")).toContainText("Owner: Jane Rep");
    // Fields: values as people read them; an empty field and a lookup by name.
    const revenue = r360.locator(".sfi-r360__fields li", {hasText: "Annual Revenue"});
    // A currency in the reader's number format (1,200,000.00 or 12,00,000.00).
    await expect(revenue.locator(".sfi-r360__value")).toHaveText(/^1[\d,]*00\.00$/);
    await expect(r360.locator(".sfi-r360__fields li", {hasText: "Owner ID"}).getByRole("button", {name: "Jane Rep"})).toBeVisible();
    await r360.getByRole("group", {name: "Filter fields"}).getByRole("button", {name: "Empty"}).click();
    await expect(r360.locator(".sfi-r360__fields li", {hasText: "Region"})).toBeVisible();
    await expect(r360.locator(".sfi-r360__fields li", {hasText: "Annual Revenue"})).toHaveCount(0);
    // History and Related loaded in the background feed the header.
    await expect(r360.locator(".tp-stat", {hasText: "Related records"}).locator("strong")).toHaveText("4");
    await r360.getByRole("tab", {name: /History/}).click();
    await expect(r360.locator(".sfi-r360__history")).toContainText("Annual Revenue");
    await expect(r360.locator(".sfi-r360__history")).toContainText("by Jane Rep");
    await r360.getByRole("tab", {name: /Related/}).click();
    await r360.getByRole("button", {name: /Contacts/}).click();
    await expect(r360.getByRole("button", {name: "Rita Buyer"})).toBeVisible();
    await r360.getByRole("tab", {name: /Duplicates/}).click();
    await expect(r360).toContainText("No other Account is named like");
    // Compare: every field next to another Account, differences counted.
    await r360.getByRole("tab", {name: "Compare"}).click();
    await r360.getByLabel("Other record Id or URL").fill(otherAccountId);
    await r360.getByRole("button", {name: "Compare", exact: true}).click();
    await expect(r360).toContainText("2 fields differ");
    await expect(r360.locator(".sfi-r360__compare tr.is-different", {hasText: "Account Name"})).toContainText("Acme Corporation");
    expect(queries.some(query => /FROM AccountHistory WHERE AccountId = '001/.test(query))).toBe(true);
    expect(errors).toEqual([]);
  });

  test("Object & impact: change risk with its reasons, automation, references and field health in one view", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await showPage(page, recordUrl);
    await tab(popup, "Command").click();
    await region(popup, "Quick actions").getByRole("button", {name: "Object & impact"}).click();
    const analysis = region(popup, "Object & impact");
    await expect(analysis.locator(".tp-hero__title")).toHaveText("Account");
    await expect(analysis.locator(".tp-chip", {hasText: "Change risk:"})).toBeVisible();
    await expect(analysis.locator(".tp-stat", {hasText: "Records"}).locator("strong")).toHaveText((1234).toLocaleString());
    await expect(analysis.locator(".tp-stat", {hasText: "Users who can edit"}).locator("strong")).toHaveText("7");
    // Impact: each reason, and the checklist from the same evidence.
    await expect(analysis.locator(".sfi-oa__reasons")).toContainText("active automation");
    await expect(analysis.locator(".sfi-oa__checklist")).toContainText("validation rule");
    await analysis.getByRole("tab", {name: /Automation/}).click();
    await expect(analysis).toContainText("AccountTrigger");
    await expect(analysis).toContainText("Revenue cannot be negative");
    // References: through its custom field Region__c, which a flow and a class use.
    await analysis.getByRole("tab", {name: /References/}).click();
    await expect(analysis).toContainText("2 components reference this object");
    await analysis.getByRole("tab", {name: "Field health"}).click();
    await analysis.getByRole("button", {name: "Measure field fill rate"}).click();
    await expect(analysis.locator(".sfi-oa__fill li").first()).toContainText("Region");
    await expect(analysis.locator(".sfi-oa__fill li").first()).toContainText("0%");
    await expect(analysis.locator(".tp-stat", {hasText: "Never filled"}).locator("strong")).toHaveText("1");
    expect(errors).toEqual([]);
  });

  test("Impact Explorer: a field's reach, the code that names it, who can edit it, a checklist, and the next component in turn", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await tab(popup, "Command").click();
    const tile = region(popup, "Quick actions").getByRole("button", {name: /Impact Explorer/});
    await expect(tile).toContainText("NEW");
    await tile.click();
    const impact = region(popup, "Impact Explorer");
    await expect(impact.getByRole("heading", {name: "What happens if I change this?"})).toBeVisible();
    // Object.Field suggests that object's fields; Enter analyzes the one marked.
    const box = impact.getByRole("combobox", {name: "What do you want to change?"});
    await box.fill("Account.Reg");
    await expect(impact.getByRole("listbox", {name: "Suggestions"}).getByRole("option")).toHaveText([/Account\.Region__c.*Region · picklist/]);
    await box.press("Enter");

    // The verdict, from evidence: what uses it, what names it only in code, who can edit it, how full it is.
    await expect(impact.locator(".sfi-ix-hero code")).toHaveText("Account.Region__c");
    const verdict = impact.locator(".sfi-ix-verdict");
    await expect(verdict).toContainText("Change risk");
    await expect(verdict.locator(".sfi-ix-verdict__top strong")).toHaveText("Medium");
    await expect(verdict).toContainText("2 components use it, 1 more names it in code, 7 active users can edit it and 0% of 10 records hold a value.");
    await expect(verdict.getByRole("listitem")).toHaveCount(3);
    await verdict.getByRole("button", {name: "Show all 4 reasons"}).click();
    await expect(verdict.getByRole("listitem")).toHaveCount(4);
    expect(queries).toContain("SELECT COUNT(Id) total, COUNT(Region__c) c0 FROM Account");

    // How it's connected: what it affects on the left (with the class that only names it in code), what it needs on the right.
    const connections = impact.locator(".sfi-ix-conn");
    await expect(connections.locator(".sfi-ix-conn__side--left .sfi-ix-conn__count")).toHaveText("3");
    await expect(connections.locator(".sfi-ix-conn__side--right .sfi-ix-conn__count")).toHaveText("0");
    const map = impact.getByRole("group", {name: "How Region is connected"});
    await expect(map.getByRole("button")).toHaveCount(3);
    await expect(map.getByRole("button", {name: "What it affects: Automation (flows), 1"})).toBeVisible();
    await expect(map.locator(".sfi-ix-pill__label")).toContainText(["Automation", "Apex", "In code", "Nothing found"]);
    // The number tiles under the map are gone: what they said is in the map and the tabs.
    await expect(impact.locator(".sfi-ix-stat")).toHaveCount(0);
    await expect(map.getByRole("button", {name: "What it affects: Apex and Visualforce, 1"})).toBeVisible();
    await expect(map).toContainText("Nothing found");
    await map.getByRole("button", {name: "What it affects: Named only in code, 1"}).click();
    const panel = impact.getByRole("tabpanel");
    const rows = panel.locator(".sfi-ix-item");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("RegionSync");
    await expect(rows.first()).toContainText("named in code only");
    await expect(rows.first().locator(".sfi-ix-code")).toContainText("L2String f = 'Region__c';");
    await panel.getByRole("button", {name: /^All/}).click();
    await expect(rows).toHaveCount(3);
    await expect(panel.locator(".sfi-ix-item", {hasText: "AccountService"})).toContainText("also named in code");

    // Access: the active users who can edit it, and the grants that give it.
    await impact.getByRole("tab", {name: "Access"}).click();
    await expect(panel.locator(".sfi-ix-access__big")).toContainText("7 active users can edit it");
    await expect(panel.locator(".sfi-ix-grants").first()).toContainText("Sales Admin");
    await expect(panel.locator(".sfi-ix-grants.is-read")).toContainText("Viewers");

    // The checklist is ticked off here; blind spots say what none of this can see.
    await impact.getByRole("tab", {name: /^Checklist/}).click();
    await panel.getByRole("checkbox").first().check();
    await expect(panel).toContainText(/1 of \d+ done/);
    await expect(impact.getByRole("tab", {name: /^Checklist/})).toContainText(/1\/\d+/);
    await impact.getByRole("tab", {name: "Not checked"}).click();
    await expect(panel).toContainText("Integrations and other systems");
    await expect(panel).toContainText("Reports, list views and dashboards");
    await impact.getByRole("button", {name: "Copy impact summary"}).click();
    await expect(impact.getByRole("button", {name: "Copied"})).toBeVisible();

    // A component it affects opens in turn, with the way back.
    await impact.getByRole("tab", {name: /^Affects/}).click();
    await panel.locator(".sfi-ix-item", {hasText: "AccountService"}).getByRole("button", {name: "Impact ›"}).click();
    await expect(impact.locator(".sfi-ix-hero code")).toHaveText("AccountService");
    await expect(impact.getByRole("tab", {name: "Tests"})).toBeVisible();
    await impact.getByRole("button", {name: /Back to Account\.Region__c/}).click();
    await expect(impact.locator(".sfi-ix-hero code")).toHaveText("Account.Region__c");

    // Command remembers it under Recent > Analyzed in Search.
    await popup.getByRole("button", {name: "Back to Command"}).click();
    await tab(popup, "Search").click();
    await popup.getByRole("tablist", {name: "Recent"}).getByRole("tab", {name: "Analyzed"}).click();
    await expect(popup.getByRole("tabpanel", {name: "Analyzed"})).toContainText("Account.Region__c");
    expect(errors).toEqual([]);
  });

  test("Impact Explorer recommends from the org when the box is clicked: recent changes, what runs on save, the largest objects", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await tab(popup, "Command").click();
    await region(popup, "Quick actions").getByRole("button", {name: /Impact Explorer/}).click();
    const impact = region(popup, "Impact Explorer");
    const box = impact.getByRole("combobox", {name: "What do you want to change?"});
    const recs = impact.getByRole("listbox", {name: "Recommended from your org"});
    // The box has focus when Impact Explorer opens, so the org's recommendations are there at once.
    await expect(recs).toBeVisible();
    await expect(recs.locator(".sfi-ix-recs__title")).toHaveText(["Changed in the last 30 days", "Runs on every save", "Objects with the most records"]);
    const changed = recs.locator(".sfi-ix-recs__group").first().getByRole("option");
    await expect(changed).toHaveCount(3);
    await expect(changed.nth(0)).toContainText("Account Before Save");
    await expect(changed.nth(1)).toContainText("Account.Region__c");
    await expect(changed.nth(1)).toContainText("by Ada Admin");
    await expect(recs).toContainText("AccountTrigger");
    await expect(recs).toContainText("Apex trigger on Account");
    await expect(recs).toContainText("1,234 records");
    await expect(impact).toContainText("read just now · refresh");
    // Clicking elsewhere closes it; clicking the box opens it again, without asking Salesforce twice.
    const asked = queries.filter(query => /LAST_N_DAYS:30/.test(query)).length;
    await impact.locator(".sfi-ix-intro").click();
    await expect(recs).toHaveCount(0);
    await box.click();
    await expect(recs).toBeVisible();
    expect(queries.filter(query => /LAST_N_DAYS:30/.test(query)).length).toBe(asked);
    // The keyboard picks one: the second recent change is the field.
    await box.press("ArrowDown");
    await box.press("ArrowDown");
    await expect(changed.nth(1)).toHaveAttribute("aria-selected", "true");
    await box.press("Enter");
    await expect(impact.locator(".sfi-ix-hero code")).toHaveText("Account.Region__c");
    expect(errors).toEqual([]);
  });

  test("Impact Explorer opens a flow Salesforce provides from its suggestion, and says what it affects and what it needs", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await tab(popup, "Command").click();
    await region(popup, "Quick actions").getByRole("button", {name: /Impact Explorer/}).click();
    const impact = region(popup, "Impact Explorer");
    await impact.getByRole("combobox", {name: "What do you want to change?"}).fill("Evaluate Approval");
    const option = impact.getByRole("listbox", {name: "Suggestions"}).getByRole("option", {name: /Approvals Workflow: Evaluate Approval Requests/});
    await expect(option).toContainText("Screen flow · standard_approvals__EvaluateApproval");
    await option.getByRole("button").click();

    // Found by its DurableId, which is its name, not an Id; what it is, from Salesforce.
    await expect(impact.locator(".sfi-ix-hero code")).toHaveText("standard_approvals__EvaluateApproval");
    await expect(impact.getByRole("alert")).toHaveCount(0);
    expect(queries.some(query => /FROM FlowDefinitionView WHERE DurableId = 'standard_approvals__EvaluateApproval' LIMIT 5$/.test(query))).toBe(true);
    await expect(impact.locator(".sfi-ix-hero small")).toHaveText("Screen flow");
    const facts = impact.locator(".sfi-ix-facts");
    await expect(facts).toContainText("When a user runs it from a page, button or action");
    await expect(facts).toContainText("Managed packagestandard_approvals");
    await expect(facts).toContainText("by Jyoti Bhalse");
    await expect(impact.locator(".sfi-ix-hero__desc")).toHaveText("Evaluates approval requests and routes them.");
    await expect(impact.locator(".sfi-ix-hero__note")).toContainText("Installed from a managed package");

    // How it's connected: it affects nothing; it needs an Apex class, a field and an object.
    const connections = impact.locator(".sfi-ix-conn");
    await expect(connections.locator(".sfi-ix-conn__side--left .sfi-ix-conn__count")).toHaveText("0");
    await expect(connections.locator(".sfi-ix-conn__side--right .sfi-ix-conn__count")).toHaveText("3");
    const map = impact.getByRole("group", {name: "How Approvals Workflow: Evaluate Approval Requests is connected"});
    await expect(map).toContainText("Nothing found");
    await map.getByRole("button", {name: "What it needs: Fields, 1"}).click();
    await expect(impact.getByRole("tab", {name: /^Needs/})).toHaveAttribute("aria-selected", "true");
    const panel = impact.getByRole("tabpanel");
    await expect(panel.locator(".sfi-ix-item")).toHaveCount(1);
    // The index names the field bare ("Region"); Salesforce's CustomField gives its object.
    await expect(panel.locator(".sfi-ix-item__name")).toHaveText("Account.Region__c");
    await panel.getByRole("button", {name: /^All/}).click();
    await expect(panel.locator(".sfi-ix-item__name")).toHaveText(["Account.Region__c", "Approval_Request", "standard_approvals__ApprovalEvaluator"]);

    // Who can run it cannot be read without an Id: said plainly, and never counted as safe.
    await impact.getByRole("tab", {name: "Access"}).click();
    await expect(panel).toContainText("Salesforce gives this flow no record Id, so which profiles and permission sets can run it cannot be read.");
    await expect(impact.locator(".sfi-ix-verdict")).toContainText("Not measured: who can run it");
    await impact.getByRole("tab", {name: /^Affects/}).click();
    await expect(panel).toContainText("Nothing uses it");
    expect(errors).toEqual([]);
  });

  test("Impact Explorer opens on the page's field from its dashboard, and from a field in Search", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await search(popup).fill("Account.Reg");
    const fields = popup.locator(".sfi-group[aria-label=\"Fields\"]");
    await fields.locator(".sfi-result", {hasText: "Account.Region__c"}).getByRole("button", {name: "Impact"}).click();
    await expect(region(popup, "Impact Explorer").locator(".sfi-ix-hero code")).toHaveText("Account.Region__c");
    await popup.getByRole("button", {name: "Back to Search"}).click();
    await showPage(page, `https://${mockHost}/lightning/setup/ObjectManager/Account/FieldsAndRelationships/Region__c/view`);
    await tab(popup, "Command").click();
    await popup.locator(".sfi-context").getByRole("group", {name: "Actions for this page"}).getByRole("button", {name: "Impact Explorer"}).click();
    await expect(region(popup, "Impact Explorer").locator(".sfi-ix-hero code")).toHaveText("Account.Region__c");
    expect(errors).toEqual([]);
  });

  test("Record 360 without a record: a guide, your recent records, and finding one by name or Id", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await tab(popup, "Command").click();
    await region(popup, "Quick actions").getByRole("button", {name: "Inspect record"}).click();
    const r360 = region(popup, "Record 360");
    const find = r360.getByRole("searchbox", {name: "Which record do you want to see?"});
    await expect(find).toBeFocused();
    await expect(r360.locator(".sfi-r360__steps li")).toHaveCount(3);
    await expect(r360.locator(".sfi-r360__tab-guide li")).toHaveCount(6);
    // Recently viewed: records only (the report is left out), one click to open.
    const recent = r360.getByRole("list", {name: "Recently viewed records"});
    await expect(recent.getByRole("button")).toHaveCount(1);
    await expect(recent).toContainText("Acme Corporation");
    // A name lists matching records from Salesforce search; Enter opens the marked one.
    await find.fill("acme");
    const matches = r360.getByRole("list", {name: "Matching records"});
    await expect(matches.getByRole("button", {name: /Acme Corp/})).toBeVisible();
    expect(queries.some(query => /^FIND \{acme\*\} IN NAME FIELDS RETURNING .*Account\(Id, Name LIMIT 5\)/.test(query))).toBe(true);
    await find.press("Enter");
    await expect(r360.locator(".tp-hero__title")).toHaveText("Acme Corp");
    // Back to Command, then an Id pasted on the start screen opens straight away.
    await popup.getByRole("button", {name: "Back to Command"}).click();
    await region(popup, "Quick actions").getByRole("button", {name: "Inspect record"}).click();
    await r360.getByRole("searchbox", {name: "Which record do you want to see?"}).fill(otherAccountId);
    await r360.getByRole("button", {name: `Open record ${otherAccountId}`}).click();
    await expect(r360.locator(".tp-hero__title")).toHaveText("Acme Corporation");
    expect(errors).toEqual([]);
  });

  test("the record dashboard opens Record 360, and back returns to Command", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await showPage(page, recordUrl);
    await tab(popup, "Command").click();
    await popup.locator(".sfi-context").getByRole("group", {name: "Actions for this page"}).getByRole("button", {name: "Record 360"}).click();
    await expect(region(popup, "Record 360").locator(".tp-hero__title")).toHaveText("Acme Corp");
    await popup.getByRole("button", {name: "Back to Command"}).click();
    await expect(region(popup, "Quick actions")).toBeVisible();
    expect(errors).toEqual([]);
  });

  const region = (popup, name) => popup.getByRole("region", {name, exact: true});
  const metric = (scope, label) => scope.locator(".sfi-x__metric", {has: scope.locator(".sfi-x__metric-label", {hasText: new RegExp(`^${label}$`)})});

  test("Search is the box and Recent; Command is Quick actions and this page; no Explore, no Utilities", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    const sections = () => popup.locator(".sfi-home > section[aria-label]").evaluateAll(list => list.map(section => section.getAttribute("aria-label")));
    await expect(search(popup)).toHaveAttribute("placeholder", "Search for data or metadata");
    expect(await sections()).toEqual(["Recent"]);
    // Org Explorer 360 and the Investigation Center stay one search away.
    await search(popup).fill("explorer");
    await expect(popup.getByRole("option", {name: /Org Explorer 360/})).toBeVisible();
    await search(popup).fill("");

    await tab(popup, "Command").click();
    await expect(search(popup)).toHaveCount(0);
    expect(await sections()).toEqual(["Quick actions"]);
    await expect(popup.getByText("Utilities")).toHaveCount(0);
    const tiles = region(popup, "Quick actions").locator(".sfi-tile-action__label");
    await expect(tiles).toHaveText(["Inspect record", "Impact Explorer", "Object & impact", "Check access", "Dependencies", "Compare records",
      "Metadata 360", "Explain with AI", "Ask Agent"]);
    await expect(region(popup, "Quick actions").locator(".sfi-tile-action__new")).toHaveCount(1);
    await expect(region(popup, "Quick actions").locator(".sfi-tile-action", {hasText: "Impact Explorer"})).toContainText("NEW");
    await expect(popup.locator(".sfi-explore-card")).toHaveCount(0);
    for (const heading of ["Data & Metadata", "Platform Tools", "Management"]) await expect(popup.getByText(heading, {exact: true})).toHaveCount(0);

    // The tools: found by name in Search, with their key.
    await tab(popup, "Search").click();
    const tool = popup.locator(".sfi-group", {has: popup.locator(".sfi-group__title", {hasText: "Tools"})});
    await search(popup).fill("data export");
    await expect(tool.getByRole("link", {name: /Data Export/})).toHaveAttribute("href", `data-export.html?host=${mockHost}`);
    await expect(tool).toContainText("key E");
    for (const [name, href] of [["Data Import", "data-import.html"], ["Logs Viewer", "debug-log.html"], ["Field Creator", "field-creator.html"],
      ["Download Metadata", "metadata-retrieve.html"], ["Dependencies Explorer", "dependencies-explorer.html"], ["REST Explorer", "rest-explore.html"],
      ["Event Monitor", "event-monitor.html"], ["Org Limits", "limits.html"], ["Options", "options.html"]]) {
      await search(popup).fill(name);
      await expect(tool.getByRole("link", {name: new RegExp(name)}).first()).toHaveAttribute("href", new RegExp(`^${href.replace(".", "\\.")}\\?host=`));
    }
    await search(popup).fill("");
    // Only My profile reads Salesforce to draw the popup.
    expect(queries.some(query => /SetupAuditTrail|MetadataComponentDependency|ObjectPermissions/.test(query))).toBe(false);
    expect(errors).toEqual([]);
  });

  test("the page dashboard's actions open the existing features for this page", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await showPage(page, recordUrl);
    await tab(popup, "Command").click();
    const actions = popup.locator(".sfi-context").getByRole("group", {name: "Actions for this page"});
    await actions.getByRole("button", {name: "Explore object"}).click();
    const explorer = region(popup, "Org Explorer 360");
    await expect(explorer.locator(".sfi-x__name")).toHaveText("Account");
    await popup.getByRole("button", {name: "Back to Command"}).click();
    await actions.getByRole("button", {name: "Record tools"}).click();
    await expect(popup.locator(".sfi-tool-view__title")).toHaveText("Account tools");
    expect(errors).toEqual([]);
  });

  test("Org Explorer 360: a field's numbers with their sources, the components that use it, and back", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await search(popup).fill("explorer");
    await popup.getByRole("option", {name: /Org Explorer 360/}).locator("button.sfi-result__main").click();
    const explorer = region(popup, "Org Explorer 360");
    await explorer.getByLabel("Component type").selectOption("CustomField");
    await explorer.getByLabel("Search components").fill("Account.Region__c");
    await explorer.locator(".sfi-result__main", {hasText: "Region"}).first().click();

    await expect(explorer.locator(".sfi-x__type")).toHaveText("Field");
    await expect(explorer.locator(".sfi-x__name")).toHaveText("Region");
    await expect(explorer.locator(".sfi-x__api")).toHaveText("Account.Region__c");
    await expect(metric(popup, "Used by").locator(".sfi-x__metric-value")).toHaveText("2");
    await expect(metric(popup, "Used by")).toHaveAttribute("title", "Source: MetadataComponentDependency");
    await expect(metric(popup, "Flows").locator(".sfi-x__metric-value")).toHaveText("1");
    await expect(metric(popup, "Apex").locator(".sfi-x__metric-value")).toHaveText("1");
    await expect(metric(popup, "Permission grants").locator(".sfi-x__metric-value")).toHaveText("5");
    await expect(explorer.locator(".sfi-x__facts")).toContainText("picklist");
    await expect(explorer.getByRole("link", {name: "Metadata 360"})).toHaveAttribute("href", `metadata-360.html?host=${mockHost}&type=CustomField&q=Account.Region__c`);
    await expect(explorer.getByRole("link", {name: "Permission Analysis"})).toHaveAttribute("href", `permission-analysis.html?host=${mockHost}&mode=field&subject=Account.Region__c`);
    await expect(explorer.getByRole("link", {name: "Dependencies Explorer"}))
      .toHaveAttribute("href", `dependencies-explorer.html?host=${mockHost}&metadataType=CustomField&metadataItemId=00N000000000001`);

    await explorer.getByRole("tab", {name: "Used By"}).click();
    const panel = explorer.getByRole("tabpanel");
    await expect(panel).toContainText("AccountService");
    await panel.getByRole("button", {name: "Account_Before_Save"}).click();
    await expect(explorer.locator(".sfi-x__type")).toHaveText("Flow");
    await expect(explorer.locator(".sfi-x__name")).toHaveText("Account Before Save");
    await explorer.getByRole("button", {name: "Back to Region"}).click();
    await expect(explorer.locator(".sfi-x__name")).toHaveText("Region");

    await explorer.getByRole("button", {name: "Explain with AI"}).click();
    await expect(popup.getByRole("region", {name: "Agent", exact: true})).toBeVisible();
    await expect(popup.getByLabel("Ask the Agent")).toHaveValue(/field Account\.Region__c.*Used by: 2 \(MetadataComponentDependency\)/);
    expect(errors).toEqual([]);
  });

  test("Org Explorer 360 on an object, from 'fields' on a record: describe, automation and grants; Unavailable is said, not guessed", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await showPage(page, recordUrl);
    await search(popup).fill("fields");
    // This page's fields come first.
    await expect(popup.locator(".sfi-group__title").nth(0)).toContainText("For this page");
    await expect(popup.locator(".sfi-group__title").nth(1)).toContainText("Fields");
    await popup.getByRole("option", {name: /Explore Account fields/}).locator("button.sfi-result__main").click();

    const explorer = region(popup, "Org Explorer 360");
    await expect(explorer.getByRole("tab", {name: "Fields"})).toHaveAttribute("aria-selected", "true");
    await expect(explorer.getByRole("tabpanel")).toContainText("Annual Revenue");
    await expect(metric(popup, "Fields").locator(".sfi-x__metric-value")).toHaveText("7");
    await expect(metric(popup, "Fields")).toContainText("1 custom");
    await expect(metric(popup, "Relationships")).toContainText("2 lookups · 2 child");
    await expect(metric(popup, "Flows").locator(".sfi-x__metric-value")).toHaveText("1");
    await expect(metric(popup, "Apex triggers").locator(".sfi-x__metric-value")).toHaveText("1");
    await expect(metric(popup, "Permission grants").locator(".sfi-x__metric-value")).toHaveText("9");
    // A standard object is not in Salesforce's dependency index: no number is invented.
    await expect(metric(popup, "Used by").locator(".sfi-x__metric-value")).toHaveText("—");
    await expect(metric(popup, "Used by")).toHaveAttribute("title", /^Unavailable: /);

    await explorer.getByRole("tab", {name: "Automation"}).click();
    await expect(explorer.getByRole("tabpanel")).toContainText("Account Before Save");
    await expect(explorer.getByRole("tabpanel")).toContainText("AccountTrigger");
    await popup.getByRole("button", {name: "Back to Search"}).click();
    // Back returns to the search it came from; clearing it shows Recent again.
    await search(popup).fill("");
    await region(popup, "Recent").getByRole("tab", {name: "Analyzed"}).click();
    await expect(region(popup, "Recent").getByRole("tabpanel")).toContainText("Account");
    expect(errors).toEqual([]);
  });

  test("Investigation Center: a question in Command runs on evidence, is saved, and links its components", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await search(popup).fill("Where is Account.Region__c used?");
    await popup.getByRole("option", {name: /Investigate: Where is Account\.Region__c used\?/}).locator("button.sfi-result__main").click();

    const center = region(popup, "Investigation Center");
    const investigation = center.getByRole("article", {name: "Investigation"});
    await expect(investigation.getByRole("status")).toContainText("2 components reference Account.Region__c");
    await expect(investigation.locator(".sfi-inv__step.is-done")).toHaveCount(4);
    await expect(investigation.locator(".sfi-inv__steps")).toContainText("What references Account.Region__c");
    await expect(investigation.locator("summary")).toHaveText("Evidence: 1 reference");
    await investigation.getByRole("button", {name: "Save investigation"}).click();
    await expect(investigation.getByRole("button", {name: "Saved"})).toHaveAttribute("aria-pressed", "true");
    await center.getByRole("tab", {name: /^Saved/}).click();
    await expect(region(center, "My investigations")).toContainText("Where is Account.Region__c used?");

    // Related components open in Org Explorer 360.
    await investigation.getByRole("button", {name: "Account.Region__c"}).click();
    await expect(region(popup, "Org Explorer 360").locator(".sfi-x__name")).toHaveText("Region");
    await popup.getByRole("button", {name: "Back to Search"}).click();
    // Back returns to the search it came from; clearing it shows Recent again.
    await search(popup).fill("");
    await region(popup, "Recent").getByRole("tab", {name: "Analyzed"}).click();
    await expect(region(popup, "Recent").getByRole("tabpanel")).toContainText("Where is Account.Region__c used?");

    // The Center remembers it: reopen it from search.
    await search(popup).fill("investigations");
    await popup.getByRole("option", {name: /Investigation Center/}).locator("button.sfi-result__main").click();
    await expect(region(popup, "Investigation Center").getByRole("tab", {name: /^Saved 1/})).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("Recent > Changed is Monitor's evidence: a high-impact grant opens User Access 360, a changed field opens Org Explorer", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    const recent = region(popup, "Recent");
    await recent.getByRole("tab", {name: "Changed"}).click();
    const panel = recent.getByRole("tabpanel", {name: "Changed"});
    // Several Monitor sources load here; allow for a busy machine.
    await expect(panel.getByRole("link", {name: /Jane Rep/})).toHaveAttribute("href", `permission-analysis.html?host=${mockHost}&user=${jane}&tab=risk`, {timeout: 15000});
    await expect(panel.locator(".sfi-signal").first()).toHaveText("High Impact");
    await expect(panel).toContainText("Custom field created by Ada Admin");
    await panel.getByRole("button", {name: "Account.Region__c"}).click();
    const explorer = region(popup, "Org Explorer 360");
    await expect(explorer.getByRole("tab", {name: "Changes"})).toHaveAttribute("aria-selected", "true");
    await expect(explorer.getByRole("tabpanel")).toContainText("Custom field created by Ada Admin");
    await popup.getByRole("button", {name: "Back to Search"}).click();
    await recent.getByRole("tabpanel", {name: "Changed"}).getByRole("button", {name: "Open Monitor"}).click();
    await expect(tab(popup, "Monitor")).toHaveAttribute("aria-selected", "true");
    expect(errors).toEqual([]);
  });

  test("the 380px panel: the open tab sits on its corner, and every section fits without sideways scrolling, also in a small window", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await showPage(page, recordUrl);
    const overflow = () => popup.locator("body").evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    // Measured once the open animation (a slight scale) has finished.
    await expect.poll(async () => Math.round((await page.locator(".insext-popup").boundingBox()).width)).toBe(380);
    const panel = await page.locator(".insext-popup").boundingBox();
    // The open tab (the close arrow) stays on the panel's top-left corner, just inside its edge.
    const openTab = await page.locator(".insext-btn").boundingBox();
    expect(Math.abs(openTab.x - (panel.x + 3))).toBeLessThanOrEqual(2);
    for (const name of ["Search", "Command", "Intelligence", "Monitor"]) {
      await tab(popup, name).click();
      await expect(tab(popup, name)).toHaveAttribute("aria-selected", "true");
      expect(await overflow(), `${name} overflows`).toBeLessThanOrEqual(0);
    }
    await popup.getByRole("button", {name: "Ask the Agent"}).click();
    expect(await overflow(), "Agent overflows").toBeLessThanOrEqual(0);
    await popup.getByRole("button", {name: "Show my profile details"}).click();
    expect(await overflow(), "My profile overflows").toBeLessThanOrEqual(0);
    await tab(popup, "Search").click();
    await search(popup).fill("acc");
    await expect(popup.locator(".sfi-group").first()).toBeVisible();
    expect(await overflow()).toBeLessThanOrEqual(0);

    // A narrow window narrows the panel instead of pushing it off screen.
    await page.setViewportSize({width: 360, height: 720});
    await expect.poll(async () => Math.round((await page.locator(".insext-popup").boundingBox()).width)).toBe(320);
    expect((await page.locator(".insext-popup").boundingBox()).x).toBeGreaterThanOrEqual(0);
    for (const name of ["Search", "Command", "Intelligence", "Monitor"]) {
      await tab(popup, name).click();
      expect(await overflow(), `${name} overflows at 320px`).toBeLessThanOrEqual(0);
    }
    expect(errors).toEqual([]);
  });
});
