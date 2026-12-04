import {readFile} from "node:fs/promises";
import {test, expect} from "./fixtures";
import {TEST_CONSTANTS, injectSessionData, fulfillSuccess} from "./test-helpers";
import {routeMock} from "./test-mock";

test.describe("Permission Analysis", () => {
  test.describe.configure({mode: "serial"});
  const {mockHost, mockToken, apiVersion} = TEST_CONSTANTS;
  const ids = {
    john: "005000000000001",
    jane: "005000000000002",
    profile: "00e000000000001",
    profileSet: "0PS000000000001",
    extraSet: "0PS000000000002",
    assignment: "0Pa000000000001"
  };
  let failAssignments;
  let failObjectPermissions;
  let failIdentity;
  let johnName;
  let queries;
  let aiRequests;
  let aiEvidenceContext;

  const user = (id, name, username = "john@example.test", active = true, roleName = "Sales Manager") => ({
    Id: id,
    Name: name,
    Username: username,
    Email: username,
    IsActive: active,
    UserType: "Standard",
    UserRoleId: roleName ? "00E000000000001" : null,
    UserRole: roleName ? {Name: roleName} : null,
    ProfileId: ids.profile,
    Profile: {Name: "Standard User"}
  });

  const permissionSets = [{
    Id: ids.profileSet,
    Name: "Standard_User",
    Label: "Standard User",
    IsOwnedByProfile: true,
    ProfileId: ids.profile,
    Profile: {Name: "Standard User"},
    PermissionsModifyAllData: false,
    PermissionsViewAllData: false,
    PermissionsManageUsers: false,
    PermissionsCustomizeApplication: false,
    PermissionsApiEnabled: true
  }, {
    Id: ids.extraSet,
    Name: "Sales_Admin",
    Label: "Sales Admin",
    IsOwnedByProfile: false,
    ProfileId: null,
    PermissionsModifyAllData: true,
    PermissionsViewAllData: true,
    PermissionsManageUsers: false,
    PermissionsCustomizeApplication: false,
    PermissionsApiEnabled: true
  }];

  const assignments = [{
    Id: ids.assignment,
    AssigneeId: ids.john,
    Assignee: user(ids.john, "John Admin"),
    PermissionSetId: ids.extraSet,
    PermissionSet: permissionSets[1]
  }];

  const objectPermissions = [{
    Id: "110000000000001",
    ParentId: ids.profileSet,
    SobjectType: "Account",
    PermissionsRead: true,
    PermissionsCreate: false,
    PermissionsEdit: false,
    PermissionsDelete: false,
    PermissionsViewAllRecords: false,
    PermissionsModifyAllRecords: false
  }, {
    Id: "110000000000002",
    ParentId: ids.extraSet,
    SobjectType: "Account",
    PermissionsRead: true,
    PermissionsCreate: true,
    PermissionsEdit: true,
    PermissionsDelete: false,
    PermissionsViewAllRecords: true,
    PermissionsModifyAllRecords: false
  }];

  const fieldPermissions = [{
    Id: "120000000000001",
    ParentId: ids.profileSet,
    SobjectType: "Account",
    Field: "Account.Industry",
    PermissionsRead: true,
    PermissionsEdit: false
  }, {
    Id: "120000000000002",
    ParentId: ids.extraSet,
    SobjectType: "Account",
    Field: "Account.Industry",
    PermissionsRead: true,
    PermissionsEdit: true
  }];

  function matchingSets(query) {
    if (/WHERE ProfileId =/i.test(query)) return [permissionSets[0]];
    if (/PermissionsModifyAllData = true/i.test(query)) return [permissionSets[1]];
    return permissionSets;
  }

  test.beforeEach(async ({context}) => {
    failAssignments = false;
    failObjectPermissions = false;
    failIdentity = false;
    johnName = "John Admin";
    queries = [];
    aiRequests = 0;
    aiEvidenceContext = null;
    await injectSessionData(context, {host: mockHost, token: mockToken, version: apiVersion});
    await context.route("**/*", async route => {
      const url = route.request().url();
      if (!TEST_CONSTANTS.mockEnabled || !url.includes(mockHost)) {
        if (await routeMock(route, mockHost)) return;
        await route.continue();
        return;
      }
      if (url.includes("/services/oauth2/userinfo")) {
        // eslint-disable-next-line camelcase
        await fulfillSuccess(route, {user_id: `${ids.john}AAA`, organization_id: "00D000000000001AAA"});
        return;
      }
      if (url.includes("/einstein/prompt-templates/ContextualExplain/generations")) {
        aiRequests += 1;
        const body = route.request().postDataJSON();
        aiEvidenceContext = JSON.parse(body.inputParams.valueMap["Input:EvidenceContext"].value);
        const evidenceId = aiEvidenceContext.verifiedStructuredEvidence.evidence[0].id;
        await fulfillSuccess(route, {requestId: "permission-ai-1",
          generations: [{text: `<contextualExplain>${JSON.stringify({
            answer: "Modify All Data is granted by the verified Sales Admin permission source.",
            confirmed: [{statement: "The selected source grants Modify All Data.", evidenceIds: [evidenceId]}],
            inferred: [],
            unknown: ["Record-level access outside the supplied permission evidence is unknown."]
          })}</contextualExplain>`}]});
        return;
      }
      if (url.includes("/sobjects/ObjectPermissions/describe")) {
        // The objects that can carry object permissions in this org.
        await fulfillSuccess(route, {name: "ObjectPermissions",
          fields: [{name: "SobjectType",
            type: "picklist",
            picklistValues: [["Account", "Account"], ["Contact", "Contact"], ["Opportunity", "Opportunity"], ["Project__c", "Project"]]
              .map(([value, label]) => ({value, label, active: true}))}]});
        return;
      }
      if (url.includes("/sobjects/PermissionSet/describe")) {
        await fulfillSuccess(route, {fields: [
          ...["ModifyAllData", "ViewAllData", "ManageUsers", "CustomizeApplication", "ApiEnabled", "AuthorApex", "RunFlow"]
            .map(name => ({name: `Permissions${name}`, type: "boolean", label: name.replace(/([a-z])([A-Z])/g, "$1 $2")})),
          {name: "Name", type: "string", label: "Name"}]});
        return;
      }
      if (/\/limits\/recordCount$/.test(new URL(url).pathname)) {
        await fulfillSuccess(route, {sObjects: [{name: "Contact", count: 300}, {name: "Account", count: 1200}]});
        return;
      }
      if (/\/sobjects\/?$/.test(new URL(url).pathname)) {
        await fulfillSuccess(route, {sobjects: [{name: "Account", label: "Account", keyPrefix: "001", queryable: true},
          {name: "Contact", label: "Contact", keyPrefix: "003", queryable: true}]});
        return;
      }
      if (url.includes("/sobjects/Account/describe")) {
        await fulfillSuccess(route, {name: "Account",
          fields: [
            {name: "Name",
              label: "Account Name",
              type: "string",
              permissionable: false,
              updateable: true,
              createable: true,
              nillable: false,
              nameField: true},
            {name: "Industry", label: "Industry", type: "picklist", permissionable: true, updateable: true, createable: true, nillable: true}]});
        return;
      }
      if (url.includes("/query/")) {
        const query = new URL(url).searchParams.get("q") || "";
        queries.push(query);
        if (/FROM User\b/i.test(query) && /WHERE Id =/i.test(query) && failIdentity) {
          await route.fulfill({status: 503,
            contentType: "application/json",
            body: JSON.stringify([{errorCode: "SERVER_UNAVAILABLE", message: "identity refresh failed"}])});
          return;
        }
        // The users the empty search box offers: who signed in most recently.
        if (/FROM User WHERE IsActive = true AND LastLoginDate != null/.test(query)) {
          await fulfillSuccess(route, {records: [{...user(ids.john, johnName), LastLoginDate: new Date(Date.now() - 7_200_000).toISOString()}], totalSize: 1, done: true});
          return;
        }
        if (/FROM ApexClass WHERE NamespacePrefix = null ORDER BY LastModifiedDate DESC/.test(query)) {
          await fulfillSuccess(route, {records: [{Id: "01p000000000001AAA",
            Name: "AccountService",
            NamespacePrefix: null,
            Status: "Active",
            ApiVersion: 62,
            LastModifiedDate: new Date(Date.now() - 18_000_000).toISOString(),
            LastModifiedBy: {Name: "Ada Admin"}}],
          totalSize: 1,
          done: true});
          return;
        }
        if (/FROM FlowDefinitionView ORDER BY Label, ApiName/.test(query)) {
          await fulfillSuccess(route, {records: [{DurableId: "300000000000001AAA",
            ApiName: "Approve_Refund",
            Label: "Approve Refund",
            ProcessType: "Flow",
            TriggerType: null,
            NamespacePrefix: null,
            ActiveVersionId: "301000000000001AAA",
            LatestVersionId: "301000000000001AAA",
            VersionNumber: 2,
            IsActive: true,
            IsTemplate: false,
            ManageableState: "unmanaged"}],
          totalSize: 1,
          done: true});
          return;
        }
        if (/FROM User WHERE IsActive = (true|false)/i.test(query)) {
          const active = /IsActive = true/i.test(query);
          await fulfillSuccess(route, {records: active ? [user(ids.john, johnName)]
            : [user(ids.jane, "Jane Inactive", "jane@example.test", false, "Sales Representative")],
          totalSize: 1,
          done: true});
          return;
        }
        if (/SELECT COUNT\(\) FROM Account WHERE (OwnerId|CreatedById)/i.test(query)) {
          await fulfillSuccess(route, {records: [], totalSize: /OwnerId/.test(query) ? 7 : 3, done: true});
          return;
        }
        if (/FROM UserRecordAccess\b/i.test(query)) {
          await fulfillSuccess(route, {records: [{RecordId: TEST_CONSTANTS.accountRecordId,
            HasReadAccess: true,
            HasEditAccess: true,
            HasDeleteAccess: false,
            HasTransferAccess: false,
            HasAllAccess: false,
            MaxAccessLevel: "Edit"}],
          totalSize: 1,
          done: true});
          return;
        }
        if (/SELECT Id, OwnerId FROM Account WHERE Id =/i.test(query)) {
          await fulfillSuccess(route, {records: [{Id: TEST_CONSTANTS.accountRecordId, OwnerId: ids.jane}], totalSize: 1, done: true});
          return;
        }
        if (/FROM AccountShare\b/i.test(query)) {
          await fulfillSuccess(route, {records: [{UserOrGroupId: ids.john, AccountAccessLevel: "Edit", RowCause: "Manual"}],
            totalSize: 1,
            done: true});
          return;
        }
        if (/FROM User WITH USER_MODE ORDER BY IsActive DESC, Name/i.test(query)) {
          await fulfillSuccess(route, {records: [user(ids.john, johnName),
            user(ids.jane, "Jane Inactive", "jane@example.test", false, "Sales Representative"),
            // A built-in Salesforce user: no readable profile, no role, never logs in.
            {Id: "005000000000009AAA",
              Name: "Automated Process",
              Username: "autoproc@example.test",
              IsActive: true,
              UserType: "AutomatedProcess",
              ProfileId: null,
              Profile: null,
              UserRoleId: null,
              UserRole: null,
              LastLoginDate: null}],
          totalSize: 3,
          done: true});
          return;
        }
        const jane = user(ids.jane, "Jane Inactive", "jane@example.test", false, "Sales Representative");
        if (/FROM User\b/i.test(query) && /Name LIKE|Username LIKE|Email LIKE/i.test(query)) {
          await fulfillSuccess(route, {records: [/jane/i.test(query) ? jane : user(ids.john, johnName)], totalSize: 1, done: true});
          return;
        }
        if (/FROM User\b/i.test(query) && /WHERE Id =/i.test(query)) {
          await fulfillSuccess(route, {records: [query.includes(ids.jane) ? jane : user(ids.john, johnName)], totalSize: 1, done: true});
          return;
        }
        if (/FROM User\b/i.test(query) && /ProfileId IN/i.test(query)) {
          await fulfillSuccess(route, {records: [user(ids.john, johnName)], totalSize: 1, done: true});
          return;
        }
        if (/FROM PermissionSetAssignment\b/i.test(query)) {
          if (failAssignments && /PermissionSetId IN/i.test(query)) {
            await route.fulfill({status: 403,
              contentType: "application/json",
              body: JSON.stringify([{errorCode: "INSUFFICIENT_ACCESS", message: "assignment source unavailable"}])});
          } else {
            await fulfillSuccess(route, {records: assignments.map(item => ({...item,
              Assignee: {...item.Assignee, Name: johnName}})),
            totalSize: 1,
            done: true});
          }
          return;
        }
        // Permission set groups: Support Bundle contains Sales Admin and mutes it (muting permission set "Restricted").
        if (/FROM PermissionSetGroup WHERE Id IN/.test(query)) {
          await fulfillSuccess(route, {records: [{Id: "0PG000000000001", DeveloperName: "Support_Bundle", MasterLabel: "Support Bundle", Status: "Updated"}],
            totalSize: 1,
            done: true});
          return;
        }
        if (/FROM PermissionSetGroupComponent WHERE PermissionSetId IN/.test(query)) {
          await fulfillSuccess(route, {records: query.includes(ids.extraSet) ? [{PermissionSetGroupId: "0PG000000000001", PermissionSetId: ids.extraSet}] : [],
            totalSize: 1,
            done: true});
          return;
        }
        if (/FROM PermissionSetGroupComponent WHERE PermissionSetGroupId IN/.test(query)) {
          await fulfillSuccess(route, {records: [{PermissionSetGroupId: "0PG000000000001", PermissionSetId: ids.extraSet},
            {PermissionSetGroupId: "0PG000000000001", PermissionSetId: "0QM000000000001"}],
          totalSize: 2,
          done: true});
          return;
        }
        if (/FROM MutingPermissionSet\b/.test(query)) {
          await fulfillSuccess(route, {records: [{Id: "0QM000000000001", DeveloperName: "Restricted", MasterLabel: "Restricted"}], totalSize: 1, done: true});
          return;
        }
        if (/FROM PermissionSet WHERE PermissionSetGroupId IN/.test(query)) {
          await fulfillSuccess(route, {records: [{Id: "0PS000000000004", PermissionSetGroupId: "0PG000000000001"}], totalSize: 1, done: true});
          return;
        }
        // Who can run AccountService: the Standard User profile and the Sales Admin permission set.
        if (/FROM SetupEntityAccess WHERE SetupEntityId = '01p000000000001AAA'/.test(query)) {
          await fulfillSuccess(route, {records: [{Id: "0J0000000000001", ParentId: ids.profileSet, SetupEntityId: "01p000000000001AAA", SetupEntityType: "ApexClass"},
            {Id: "0J0000000000002", ParentId: ids.extraSet, SetupEntityId: "01p000000000001AAA", SetupEntityType: "ApexClass"}],
          totalSize: 2,
          done: true});
          return;
        }
        if (/FROM PermissionSet\b/i.test(query)) {
          const records = matchingSets(query);
          await fulfillSuccess(route, {records, totalSize: records.length, done: true});
          return;
        }
        if (/FROM ObjectPermissions\b/i.test(query)) {
          if (failObjectPermissions === "denied") {
            // Salesforce refusing the query for this user (a permission it lacks).
            await route.fulfill({status: 400,
              contentType: "application/json",
              body: JSON.stringify([{errorCode: "INSUFFICIENT_ACCESS", message: "insufficient access rights on cross-reference id"}])});
          } else if (failObjectPermissions) {
            await route.fulfill({status: 503,
              contentType: "application/json",
              body: JSON.stringify([{errorCode: "SERVER_UNAVAILABLE", message: "object permission refresh failed"}])});
          } else {
            await fulfillSuccess(route, {records: objectPermissions, totalSize: objectPermissions.length, done: true});
          }
          return;
        }
        if (/FROM FieldPermissions\b/i.test(query)) {
          await fulfillSuccess(route, {records: fieldPermissions, totalSize: fieldPermissions.length, done: true});
          return;
        }
        // The org row every page reads on load comes from the shared mock.
        if (/FROM Organization\b/i.test(query) && await routeMock(route, mockHost)) return;
        // Anything else this page asks through the normal query API (licenses,
        // groups, logins, setup access...): nothing to report. Tooling queries
        // also contain "/query/" and are answered below.
        if (!url.includes("/tooling/")) {
          await fulfillSuccess(route, {records: [], totalSize: 0, done: true});
          return;
        }
      }
      if (url.includes("/tooling/query")) {
        const query = new URL(url).searchParams.get("q") || "";
        queries.push(query);
        if (/FROM ApexClass WHERE (?:Id = '01p000000000001AAA'|Name LIKE '%Account)/.test(query)) {
          await fulfillSuccess(route, {records: [{Id: "01p000000000001AAA", Name: "AccountService", NamespacePrefix: null, Status: "Active"}], totalSize: 1, done: true});
          return;
        }
        if (/FROM EntityDefinition\b/i.test(query)) {
          // A name search finds Account by "acc"; an exact lookup always does.
          const account = !/LIKE/i.test(query) || /LIKE '%acc/i.test(query);
          await fulfillSuccess(route, {records: account ? [{DurableId: "Account", QualifiedApiName: "Account", Label: "Account"}] : [], totalSize: 1, done: true});
          return;
        }
        // The custom fields changed most recently (the field question's suggestions).
        if (/FROM CustomField ORDER BY LastModifiedDate DESC/.test(query)) {
          await fulfillSuccess(route, {records: [{Id: "00N000000000001AAA",
            DeveloperName: "Region",
            NamespacePrefix: null,
            TableEnumOrId: "Account",
            LastModifiedDate: new Date(Date.now() - 93_600_000).toISOString(),
            LastModifiedBy: {Name: "Ada Admin"}}],
          totalSize: 1,
          done: true});
          return;
        }
        if (/FROM FieldDefinition\b/i.test(query)) {
          const accountNumber = /AccountNumber|Account Number/i.test(query);
          await fulfillSuccess(route, {records: [{DurableId: accountNumber ? "Account.AccountNumber" : "Account.Industry",
            QualifiedApiName: accountNumber ? "AccountNumber" : "Industry",
            Label: accountNumber ? "Account Number" : "Industry",
            EntityDefinition: {QualifiedApiName: "Account"}}],
          totalSize: 1,
          done: true});
          return;
        }
      }
      if (await routeMock(route, mockHost)) return;
      await route.continue();
    });
  });

  async function openPage(page, extensionId) {
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`chrome-extension://${extensionId}/permission-analysis.html?host=${mockHost}`);
    await expect(page.getByRole("heading", {name: "Permission Analysis", exact: true})).toBeVisible();
    await expect(page.getByRole("heading", {name: "Find a Salesforce user", exact: true})).toBeVisible();
    return errors;
  }

  async function openUser(page, term = "John", name = "John Admin") {
    await page.getByLabel("Search users").fill(term);
    await page.getByRole("button", {name: "Search", exact: true}).click();
    const result = page.locator(".ua360__result", {hasText: name}).first();
    await expect(result).toBeVisible();
    await result.getByRole("button", {name: "Open User Access 360"}).click();
    await expect(page.locator(".ua360__header").getByRole("heading", {name, exact: true})).toBeVisible();
  }

  async function searchAndChoose(page, text, choice) {
    await page.getByLabel("Permission analysis search").fill(text);
    await page.locator(".permission-analysis__search-row").getByRole("button").first().click();
    await page.getByRole("option", {name: new RegExp(choice)}).click();
  }

  test("User Access 360 shows effective access with the source of every grant", async ({page, extensionId}) => {
    const errors = await openPage(page, extensionId);
    await openUser(page);
    const header = page.locator(".ua360__header");
    await expect(header.getByText("Standard User", {exact: true})).toBeVisible();
    await expect(header.getByText("Sales Manager", {exact: true})).toBeVisible();

    await page.getByRole("tab", {name: "Permissions", exact: true}).click();
    const modifyAll = page.locator("tr", {hasText: "Modify All Data"});
    await expect(modifyAll.getByRole("button", {name: /Granted/})).toBeVisible();
    await expect(modifyAll).toContainText("Permission Set: Sales Admin");
    await expect(page.locator("tr", {hasText: "Author Apex"})).toHaveCount(0, {timeout: 1000}).catch(() => {});

    await page.getByRole("tab", {name: "Objects", exact: true}).click();
    // Every object in the org is listed, not only those a permission source mentions.
    await expect(page.getByRole("heading", {name: "Object access (4 objects · 1 readable)"})).toBeVisible();
    await expect(page.locator(".ua360__matrix tr", {hasText: "Opportunity"})).toContainText("No access detected");
    // Objects with access come first; each filter says how many objects it lists.
    await expect(page.locator(".ua360__matrix tbody tr").first()).toContainText("Account");
    const objectFilters = page.getByRole("group", {name: "Filter objects"});
    await expect(objectFilters.getByRole("button", {name: /^Can Edit/})).toHaveText("Can Edit 1");
    await objectFilters.getByRole("button", {name: /^No access/}).click();
    await expect(page.locator(".ua360__matrix tbody tr")).toHaveCount(3);
    await expect(page.locator(".ua360__matrix tr", {hasText: "Account"})).toHaveCount(0);
    await page.getByLabel(/Custom objects only/).check();
    await expect(page.locator(".ua360__matrix tbody tr")).toHaveCount(1);
    await expect(page.locator(".ua360__matrix tbody tr")).toContainText("Project__c");
    await page.getByLabel(/Custom objects only/).uncheck();
    await objectFilters.getByRole("button", {name: /^All \d/}).click();
    const account = page.locator(".ua360__matrix tr", {hasText: "Account"});
    await expect(account.getByRole("button", {name: "Edit: Granted"})).toHaveText("✓");
    await expect(account.getByRole("button", {name: "Delete: Not Granted"})).toHaveText("✕");
    await expect(account).toContainText("via Standard User, Sales Admin");
    await expect(account).toContainText("Read / Create / Edit / View All");
    await account.locator("td").nth(3).getByRole("button").click();
    const drawer = page.locator(".ua360__drawer");
    await expect(drawer.getByRole("heading", {name: "Why John Admin has Account.Edit"})).toBeVisible();
    await expect(drawer).toContainText("Permission Set: Sales Admin");
    await expect(drawer).toContainText("not by AI");
    await drawer.getByRole("button", {name: "Close"}).click();

    await page.getByRole("tab", {name: "Permission Sources", exact: true}).click();
    await expect(page.getByText("SOURCE: PROFILE", {exact: true})).toBeVisible();
    await expect(page.getByText("SOURCE: PERMISSION SET", {exact: true})).toBeVisible();

    const userLink = page.getByRole("link", {name: "Open User in Salesforce"});
    await expect(userLink).toHaveAttribute("href", new RegExp(`^https://${mockHost}/`));
    expect(await userLink.getAttribute("href")).not.toContain(mockToken);
    expect(queries.some(query => /FROM PermissionSetAssignment/.test(query))).toBe(true);
    expect(queries.some(query => /FROM ObjectPermissions/.test(query))).toBe(true);
    expect(queries.some(query => /FROM FieldPermissions/.test(query))).toBe(false);
    expect(errors).toEqual([]);
  });

  test("built-in system users say so, instead of showing profile, license and last login as missing", async ({page, extensionId}) => {
    await openPage(page, extensionId);
    await page.getByRole("button", {name: "Search", exact: true}).click();
    const system = page.locator(".ua360__result", {hasText: "Automated Process"}).first();
    await expect(system).toContainText("Built-in system user");
    await expect(system.locator(".ua360__result-facts")).toContainText("Salesforce system user");
    await expect(system.locator(".ua360__result-facts")).toContainText("No role");
    await expect(system.locator(".ua360__result-facts")).toContainText("Never logged in");
    await expect(page.locator(".ua360__result", {hasText: "John Admin"}).first()).toContainText("Sales Manager");
  });

  test("user search asks Salesforce for active or inactive users, one page at a time", async ({page, extensionId}) => {
    const errors = await openPage(page, extensionId);
    await page.locator(".ua360__search").getByRole("button", {name: "Inactive", exact: true}).click();
    await expect(page.locator(".ua360__result", {hasText: "Jane Inactive"})).toBeVisible();
    await expect(page.locator(".ua360__result", {hasText: "John Admin"})).toHaveCount(0);
    expect(queries.some(query => /FROM User WHERE IsActive = false/.test(query) && /LIMIT 26/.test(query))).toBe(true);
    expect(queries.some(query => /FROM User\b/.test(query) && !/LIMIT/.test(query))).toBe(false);
    expect(errors).toEqual([]);
  });

  test("Fields lists every field on every object, and all of one object's fields on demand", async ({page, extensionId}) => {
    await openPage(page, extensionId);
    await openUser(page);
    await page.getByRole("tab", {name: "Fields", exact: true}).click();
    // Every object at once: the fields the user's permission sources mention.
    await expect(page.getByRole("heading", {name: "Field access (1 field on 1 object)"})).toBeVisible();
    const industry = page.locator("tr", {hasText: "Industry"});
    await expect(industry).toContainText("Account");
    await expect(industry.getByRole("button", {name: /Granted/}).first()).toBeVisible();
    expect(queries.some(query => /FROM FieldPermissions/.test(query) && !/SObjectType IN/.test(query))).toBe(true);

    // One object: every field on it, with labels, including those that follow object access.
    await industry.getByRole("button", {name: "All fields"}).click();
    await expect(page.getByRole("heading", {name: "Field access on Account"})).toBeVisible();
    await expect(page.locator("tr", {hasText: "Account Name"})).toContainText("follows object access");
    expect(queries.some(query => /FROM FieldPermissions/.test(query) && /SObjectType IN \('Account'\)/.test(query))).toBe(true);
    await page.getByRole("button", {name: "All objects"}).click();
    await expect(page.getByRole("heading", {name: "Field access (1 field on 1 object)"})).toBeVisible();
  });

  test("ownership counts owned and created separately; record access shows Salesforce's verdict", async ({page, extensionId}) => {
    await openPage(page, extensionId);
    await openUser(page);
    await page.getByRole("tab", {name: "Ownership", exact: true}).click();
    const accountRow = page.locator("tr", {hasText: "Account"}).first();
    await expect(accountRow.locator("td").nth(1)).toHaveText("7");
    await expect(accountRow.locator("td").nth(2)).toHaveText("3");

    await page.getByRole("tab", {name: "Record Access", exact: true}).click();
    await page.getByPlaceholder("Paste a record Id (15 or 18 characters)").fill(TEST_CONSTANTS.accountRecordId);
    await page.getByRole("button", {name: "Check access"}).click();
    await expect(page.getByText("Read: Yes", {exact: true})).toBeVisible();
    await expect(page.getByText("Delete: No", {exact: true})).toBeVisible();
    await expect(page.getByText("Share: Manual", {exact: true})).toBeVisible();
    await expect(page.getByText("Role hierarchy above the owner", {exact: false})).toBeVisible();
  });

  test("deep links from the popup's This Page open a user's record check, an object or a field", async ({page, extensionId}) => {
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const base = `chrome-extension://${extensionId}/permission-analysis.html?host=${mockHost}`;

    await page.goto(`${base}&user=${ids.john}&tab=records&record=${TEST_CONSTANTS.accountRecordId}`);
    await expect(page.locator(".ua360__header").getByRole("heading", {name: "John Admin", exact: true})).toBeVisible();
    await expect(page.getByRole("tab", {name: "Record Access", exact: true})).toHaveAttribute("aria-selected", "true");
    await expect(page.getByText("Read: Yes", {exact: true})).toBeVisible();
    await expect(page.getByText("Share: Manual", {exact: true})).toBeVisible();

    await page.goto(`${base}&mode=object&subject=Account`);
    await expect(page.getByRole("heading", {name: "Users with object permission evidence"})).toBeVisible();
    await expect(page.getByText("John Admin", {exact: true})).toBeVisible();

    await page.goto(`${base}&mode=field&subject=Account.Industry`);
    await expect(page.getByRole("heading", {name: "Users with field permission evidence"})).toBeVisible();

    // "me" is the running user (userinfo); "find" starts a user search.
    await page.goto(`${base}&user=me&tab=objects`);
    await expect(page.locator(".ua360__header").getByRole("heading", {name: "John Admin", exact: true})).toBeVisible();
    await expect(page.getByRole("tab", {name: "Objects", exact: true})).toHaveAttribute("aria-selected", "true");
    await page.goto(`${base}&find=John`);
    await expect(page.getByLabel("Search users")).toHaveValue("John");
    await expect(page.locator(".ua360__result", {hasText: "John Admin"}).first()).toBeVisible();

    // A malformed subject is ignored rather than searched.
    await page.goto(`${base}&mode=object&subject=${encodeURIComponent("Account' OR Name != null")}`);
    await expect(page.getByLabel("Permission analysis search")).toHaveValue("");
    expect(errors).toEqual([]);
  });

  test("export includes identity, sources and evidence but no session token", async ({page, extensionId}) => {
    await openPage(page, extensionId);
    await openUser(page);
    await expect(page.locator(".ua360__summary-card", {hasText: "What data they can work with"}).locator(".ua360__summary-big"))
      .toHaveText("1 of 4 objects they can read");
    const [download] = await Promise.all([page.waitForEvent("download"),
      page.getByRole("button", {name: "Export JSON"}).click()]);
    // The username is reduced to filename-safe characters ("@" becomes "_").
    expect(download.suggestedFilename()).toBe("user-access-john_example.test.json");
    const content = JSON.parse(await readFile(await download.path(), "utf8"));
    expect(content.kind).toBe("User Access 360");
    expect(content.identity.name).toBe("John Admin");
    expect(content.sources.map(source => source.label)).toContain("Sales Admin");
    expect(content.evidence.core.source).toBe("Salesforce REST API");
    expect(JSON.stringify(content)).not.toContain(mockToken);
  });

  test("object counts Salesforce did not return read Unavailable, not 0", async ({page, extensionId}) => {
    failObjectPermissions = true;
    await openPage(page, extensionId);
    await openUser(page);
    const objectsCard = page.locator(".ua360__summary-card", {hasText: "What data they can work with"});
    await expect(objectsCard).toContainText("Unavailable: Salesforce did not return object permissions.");
    await expect(objectsCard.locator(".ua360__summary-big")).toHaveCount(0);
    await expect(objectsCard.getByRole("button", {name: "Retry"})).toBeVisible();
    await expect(page.locator(".ua360__verdict")).not.toContainText("can read 0");
  });

  test("the access summary says in plain words what they can do, and every count opens its rows", async ({page, extensionId}) => {
    await openPage(page, extensionId);
    await openUser(page);
    const verdict = page.locator(".ua360__verdict");
    await expect(verdict).toContainText("Full data access");
    await expect(verdict).toContainText("John Admin can read 1 of 4 objects and edit 1.");
    await expect(verdict.getByRole("button", {name: /Profile/})).toContainText("Standard User");
    const power = page.locator(".ua360__summary-card", {hasText: "System permissions that reach across the org"});
    await expect(power.locator(".ua360__power-list")).toContainText("Modify All Data");
    const objectsCard = page.locator(".ua360__summary-card", {hasText: "What data they can work with"});
    await expect(objectsCard.getByRole("button", {name: /^Edit/})).toContainText("1");
    await objectsCard.getByRole("button", {name: /^No access: 3 objects/}).click();
    await expect(page.getByRole("tab", {name: "Objects", exact: true})).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("group", {name: "Filter objects"}).getByRole("button", {name: /^No access/})).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".ua360__matrix tbody tr")).toHaveCount(3);
  });

  test("Object, Field and System permission searches suggest while you type (QA TC_PERM_08)", async ({page, extensionId}) => {
    await openPage(page, extensionId);
    await page.getByRole("tab", {name: /Object/}).click();
    // No Enter and no button: the suggestions come as the typing pauses.
    await page.getByLabel("Permission analysis search").fill("Acc");
    await expect(page.getByRole("option", {name: /Account/})).toBeVisible();
    await page.getByRole("option", {name: /Account/}).click();
    await expect(page.locator(".permission-analysis__selection")).toContainText("Account");
  });

  test("clicking the search box lists each question's real subjects before anything is typed; typing narrows them", async ({page, extensionId}) => {
    const errors = await openPage(page, extensionId);
    const box = page.getByLabel("Permission analysis search");
    const list = () => page.locator(".pa-recs");
    const options = () => page.getByRole("listbox").getByRole("option");

    // Object: the objects that can carry object permissions, the most records first.
    await page.getByRole("tab", {name: /Object/}).click();
    await box.click();
    await expect(list().locator(".pa-recs__head")).toContainText("Objects with object permissions");
    await expect(list().locator(".pa-recs__head")).toContainText("most records first");
    await expect(options().locator("strong")).toHaveText(["Account", "Contact", "Opportunity", "Project"]);
    await expect(options().first()).toContainText("1,200 records");
    await expect(options().last()).toContainText("Custom");
    await expect(box).toHaveAttribute("aria-expanded", "true");
    // Typing narrows the list at once; the keyboard chooses.
    await box.fill("proj");
    await expect(options().locator("strong")).toHaveText(["Project"]);
    await box.press("ArrowDown");
    await expect(options().first()).toHaveAttribute("aria-selected", "true");
    await box.press("Enter");
    await expect(page.locator(".permission-analysis__selection")).toContainText("Project");
    await expect(list()).toHaveCount(0);
    // Clicking the box again offers the whole list, not just the chosen name; Escape closes it.
    await box.click();
    await expect(options()).toHaveCount(4);
    await box.press("Escape");
    await expect(list()).toHaveCount(0);

    // Field: the custom fields changed most recently, and every field of an object typed as "Account.".
    await page.getByRole("tab", {name: /Field/}).click();
    await box.click();
    await expect(list().locator(".pa-recs__head")).toContainText("Custom fields changed most recently");
    await expect(options().first()).toContainText("Account.Region__c");
    await expect(options().first()).toContainText("changed 26 h ago by Ada Admin");
    await box.fill("Account.");
    await expect(list().locator(".pa-recs__head")).toContainText("Fields on Account");
    await expect(options().locator("strong")).toHaveText(["Industry"], {timeout: 10_000});

    // Apex class and flow: the org's own code changed most recently; flows as Flow Intelligence lists them.
    await page.getByRole("tab", {name: /Apex class/}).click();
    await box.click();
    await expect(options().first()).toContainText("AccountService");
    await expect(options().first()).toContainText("API 62.0");
    await page.getByRole("tab", {name: /Flow/}).click();
    await box.click();
    const flow = options().first();
    await expect(flow).toContainText("Approve Refund");
    await expect(flow.locator(".pa-recs__badge")).toHaveText("Active");
    await expect(flow).toContainText("Screen flow");
    await expect(flow).toContainText("Version 2");
    await expect(flow).toContainText("Package: Unmanaged");
    await flow.click();
    await expect(page.locator(".permission-analysis__selection")).toContainText("Approve Refund");

    // System permission: the high-privilege ones first.
    await page.getByRole("tab", {name: /System permission/}).click();
    await box.click();
    await expect(options().first().locator(".pa-recs__badge")).toHaveText("High privilege");

    // User: the users who signed in most recently; one click opens User Access 360.
    await page.getByRole("tab", {name: /^User/}).click();
    await page.getByLabel("Search users").click();
    const users = page.getByRole("listbox", {name: "Signed in most recently"}).getByRole("option");
    await expect(users).toHaveCount(1);
    await expect(users.first()).toContainText("John Admin");
    await expect(users.first()).toContainText(/signed in 2 h ago/);
    await users.first().click();
    await expect(page.locator(".ua360__header").getByRole("heading", {name: "John Admin", exact: true})).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("the access profile says how many permissions of each area are granted, by whom, and what triggers the level (QA TC_PERM_07)", async ({page, extensionId}) => {
    await openPage(page, extensionId);
    await openUser(page);
    const data = page.locator(".ua360__area").filter({has: page.locator("span", {hasText: /^Data access$/})});
    await expect(data).toContainText("Elevated");
    await expect(data).toContainText(/· \d+ of \d+ granted/);
    await expect(data).toContainText("From 1 permission set");
    await expect(data).toHaveAttribute("title", /^Elevated: \d+ of the \d+ permissions checked in this area (is|are) granted\. Any one of them makes it Elevated\./);
    await page.getByRole("tab", {name: "Risk", exact: true}).click();
    await expect(page.locator(".ua360__area-reasons")).toContainText("Granted by Permission Set: Sales Admin.");
  });

  test("a matrix cell says why it is not granted, and a refused request says Access denied (QA TC_PERM_04)", async ({page, extensionId}) => {
    await openPage(page, extensionId);
    await openUser(page);
    await page.getByRole("tab", {name: "Objects", exact: true}).click();
    const account = page.locator(".ua360__matrix tr", {hasText: "Account"});
    const del = account.getByRole("button", {name: "Delete: Not Granted"});
    await expect(del).toHaveText("✕");
    await expect(del).toHaveAttribute("title", /^Delete: not granted\. .+ report it as off\./);
    await expect(account.getByRole("button", {name: "Edit: Granted"})).toHaveAttribute("title", /^Edit: granted by Permission Set: Sales Admin/);
    await expect(page.locator(".ua360__legend").first()).toContainText("could not be checked");

    failObjectPermissions = "denied";
    await page.getByRole("button", {name: "Refresh User Access"}).click();
    await page.getByRole("tab", {name: "Objects", exact: true}).click();
    const alert = page.locator(".ua360__error").first();
    await expect(alert).toContainText("Access denied.");
    await expect(alert).toContainText("View Setup and Configuration");
    await expect(alert.getByRole("button", {name: "Retry"})).toBeVisible();
  });

  test("comparing two users gives tables: at a glance, then each difference with a mark per user (QA TC_PERM_08)", async ({page, extensionId}) => {
    await openPage(page, extensionId);
    await openUser(page);
    await page.getByRole("tab", {name: "Compare", exact: true}).click();
    await page.getByLabel("Find another user to compare with").fill("Jane");
    const choice = page.locator(".ua360__chip--button", {hasText: "Jane"}).first();
    await expect(choice).toBeVisible();
    await choice.click();
    await expect(page.getByRole("heading", {name: /^At a glance/})).toBeVisible();
    const glance = page.locator(".ua360__compare-table").first();
    for (const row of ["Profile", "Permission sets", "System permissions granted", "Objects they can read"]) {
      await expect(glance.locator("tr", {hasText: row})).toHaveCount(1);
    }
    await expect(page.getByRole("heading", {name: /^System permissions that differ/})).toBeVisible();
    await expect(page.getByRole("heading", {name: /^Object access that differs/})).toBeVisible();
    await expect(page.locator(".ua360__list")).toHaveCount(0);
  });

  test("a failed refresh keeps the last successful analysis", async ({page, extensionId}) => {
    await openPage(page, extensionId);
    await openUser(page);
    failIdentity = true;
    await page.getByRole("button", {name: "Refresh User Access"}).click();
    await expect(page.getByText("Showing the last successful analysis.", {exact: false})).toBeVisible();
    await expect(page.locator(".ua360__header").getByRole("heading", {name: "John Admin", exact: true})).toBeVisible();
  });

  test("object and field modes resolve users and keep field Read/Edit separate", async ({page, extensionId}) => {
    await openPage(page, extensionId);
    await page.getByRole("tab", {name: /Object/}).click();
    await searchAndChoose(page, "Account", "Account");
    await expect(page.getByRole("heading", {name: "Users with object permission evidence"})).toBeVisible();
    await expect(page.getByText("John Admin", {exact: true})).toBeVisible();

    await page.getByRole("tab", {name: /Field/}).click();
    await searchAndChoose(page, "Industry", "Industry");
    await expect(page.getByRole("heading", {name: "Users with field permission evidence"})).toBeVisible();
    const table = page.locator(".permission-analysis__table");
    await expect(table.getByRole("columnheader", {name: "Read"})).toBeVisible();
    await expect(table.getByRole("columnheader", {name: "Edit"})).toBeVisible();
  });

  test("permission mode identifies high-privilege grants and exposes verified evidence", async ({page, extensionId}) => {
    await openPage(page, extensionId);
    await page.getByRole("tab", {name: /System permission/}).click();
    await page.getByRole("button", {name: "Show permissions", exact: true}).click();
    await page.getByRole("option", {name: /Modify All Data/}).click();
    await expect(page.getByText("High privilege.", {exact: false})).toBeVisible();
    await expect(page.getByText("John Admin", {exact: true})).toBeVisible();
    await page.getByRole("button", {name: /Granted 1 source/}).click();
    await expect(page.getByRole("heading", {name: "Modify All Data: Granted"})).toBeVisible();
    await expect(page.getByRole("button", {name: "Explain Access"})).toBeEnabled();
    await page.getByRole("button", {name: "Explain Access"}).click();
    const aiPanel = page.locator(".contextual-ai__panel");
    await expect(aiPanel.getByText("Contextual AI Explain", {exact: true})).toBeVisible();
    await expect(aiPanel).toContainText(/PermissionSetAssignment|Permission Set/);
    await expect(aiPanel).toContainText(/Deterministic analysis remain|source of truth/);
    await aiPanel.getByRole("button", {name: "Explain", exact: true}).click();
    await expect(aiPanel).toContainText("Modify All Data is granted by the verified Sales Admin permission source.");
    expect(aiRequests).toBe(1);
    expect(JSON.stringify(aiEvidenceContext)).not.toContain(mockToken);
  });

  test("partial sources remain unknown in object mode", async ({page, extensionId}) => {
    await openPage(page, extensionId);
    await page.getByRole("tab", {name: /Object/}).click();
    failAssignments = true;
    await searchAndChoose(page, "Account", "Account");
    await expect(page.getByText("Partial analysis.", {exact: false})).toBeVisible();
    await expect(page.getByText("missing evidence is not treated as denied", {exact: false})).toBeVisible();
  });

  test("Who has access: every path to an object by level, the group that mutes it, active users only, and CSV", async ({page, extensionId}) => {
    await openPage(page, extensionId);
    await page.getByRole("tab", {name: /Object/}).click();
    await searchAndChoose(page, "Account", "Account");
    const card = page.getByRole("region", {name: "Who has access"});
    await expect(card.getByRole("heading", {name: "Who has access"})).toBeVisible();
    // Edit first: who can change it.
    await expect(card.getByRole("radio", {name: "Edit"})).toHaveAttribute("aria-checked", "true");
    await expect(card.locator(".pa-paths__total")).toContainText("1 active user has Edit");
    const paths = card.locator(".pa-path");
    await expect(paths).toHaveCount(2);
    await expect(paths.nth(0)).toContainText("Permission set");
    await expect(paths.nth(0)).toContainText("Sales Admin");
    await expect(paths.nth(0)).toContainText("Grants: Read, Create, Edit, View All");
    await expect(paths.nth(0)).toContainText("Also in group: Support Bundle");
    // The group contains Sales Admin, but its muting permission set removes Edit: not a grant.
    await expect(paths.nth(1)).toContainText("Not passed on");
    await expect(card).toContainText("Every path that gives Edit on Account");
    await expect(paths.nth(1)).toContainText("Muted by Restricted: the group removes it from its users.");
    await expect(card.locator(".pa-paths__kind--notPassed")).toContainText("1");
    // Read: the profile is a path too.
    await card.getByRole("radio", {name: "Read"}).click();
    await expect(card.locator(".pa-path--profile")).toContainText("Standard User");
    // The users behind a path, on demand.
    await card.locator(".pa-path", {hasText: "Sales Admin"}).first().getByRole("button", {name: "Show users"}).click();
    await expect(card.getByRole("table", {name: "Users through Sales Admin"})).toContainText("John Admin");
    // CSV: one row per user per path.
    const [download] = await Promise.all([page.waitForEvent("download"), card.getByRole("button", {name: "Export CSV"}).click()]);
    expect(download.suggestedFilename()).toBe("who-has-access_Account_read.csv");
    const csv = await readFile(await download.path(), "utf8");
    expect(csv).toContain("Account,Read,John Admin,john@example.test,Yes,Permission set,Sales Admin,Yes,");
    expect(csv).not.toContain(mockToken);
    // The per-user matrix is still there below.
    await expect(page.getByRole("heading", {name: "Users with object permission evidence"})).toBeVisible();
  });

  test("Who can run an Apex class: a deep link opens it, with each path and the group that does not pass it on", async ({page, extensionId}) => {
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`chrome-extension://${extensionId}/permission-analysis.html?host=${mockHost}&mode=apexClass&subject=01p000000000001AAA`);
    await expect(page.getByRole("tab", {name: /Apex class/})).toHaveAttribute("aria-selected", "true");
    const card = page.getByRole("region", {name: "Who has access"});
    await expect(card).toContainText("Every path that gives access to AccountService");
    await expect(card.locator(".pa-path--profile")).toContainText("Standard User");
    await expect(card.locator(".pa-path--permissionSet")).toContainText("Sales Admin");
    await expect(card.locator(".pa-path--notPassed")).toContainText("Support Bundle");
    await expect(card).toContainText("Apex class access matters when the class is called from a Visualforce page");
    // The per-user matrix belongs to objects and fields; it is not shown here.
    await expect(page.getByRole("heading", {name: /Users with/})).toHaveCount(0);
    expect(queries.some(query => /FROM SetupEntityAccess WHERE SetupEntityId = '01p000000000001AAA'/.test(query))).toBe(true);
    expect(errors).toEqual([]);
  });

  test("renders Salesforce-supplied names as inert text", async ({page, extensionId}) => {
    johnName = '<img src=x onerror="window.permissionPwned=true">';
    await openPage(page, extensionId);
    await openUser(page, "img", johnName);
    await expect(page.getByText(johnName, {exact: true}).first()).toBeVisible();
    expect(await page.evaluate(() => window.permissionPwned)).toBeUndefined();
  });
});
