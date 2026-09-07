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
  let johnName;
  let queries;
  let aiRequests;
  let aiEvidenceContext;

  const user = (id, name, username = "john@example.test") => ({
    Id: id,
    Name: name,
    Username: username,
    Email: username,
    IsActive: true,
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
    SObjectType: "Account",
    PermissionsRead: true,
    PermissionsCreate: false,
    PermissionsEdit: false,
    PermissionsDelete: false,
    PermissionsViewAllRecords: false,
    PermissionsModifyAllRecords: false
  }, {
    Id: "110000000000002",
    ParentId: ids.extraSet,
    SObjectType: "Account",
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
    SObjectType: "Account",
    Field: "Account.Industry",
    PermissionsRead: true,
    PermissionsEdit: false
  }, {
    Id: "120000000000002",
    ParentId: ids.extraSet,
    SObjectType: "Account",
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
      if (url.includes("/query/")) {
        const query = new URL(url).searchParams.get("q") || "";
        queries.push(query);
        if (/FROM User\b/i.test(query) && /Name LIKE|Username LIKE|Email LIKE/i.test(query)) {
          await fulfillSuccess(route, {records: [user(ids.john, johnName)], totalSize: 1, done: true});
          return;
        }
        if (/FROM User\b/i.test(query) && /WHERE Id =/i.test(query)) {
          await fulfillSuccess(route, {records: [user(ids.john, johnName)], totalSize: 1, done: true});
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
        if (/FROM PermissionSet\b/i.test(query)) {
          const records = matchingSets(query);
          await fulfillSuccess(route, {records, totalSize: records.length, done: true});
          return;
        }
        if (/FROM ObjectPermissions\b/i.test(query)) {
          if (failObjectPermissions) {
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
      }
      if (url.includes("/tooling/query")) {
        const query = new URL(url).searchParams.get("q") || "";
        queries.push(query);
        if (/FROM EntityDefinition\b/i.test(query)) {
          await fulfillSuccess(route, {records: [{DurableId: "Account", QualifiedApiName: "Account", Label: "Account"}], totalSize: 1, done: true});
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
    await expect(page.getByText("Enter a search above, choose a suggestion", {exact: false})).toBeVisible();
    return errors;
  }

  async function searchAndChoose(page, text, choice) {
    await page.getByLabel("Permission analysis search").fill(text);
    await page.locator(".permission-analysis__search-row").getByRole("button").first().click();
    await page.getByRole("option", {name: new RegExp(choice)}).click();
  }

  test("user mode combines Profile and Permission Set grants with source traces", async ({page, extensionId}) => {
    const errors = await openPage(page, extensionId);
    await searchAndChoose(page, "John", "John Admin");
    await expect(page.getByRole("heading", {name: "John Admin", exact: true})).toBeVisible();
    await expect(page.getByText("Profile-backed permission model", {exact: true})).toBeVisible();
    await expect(page.getByText("Permission Set", {exact: true})).toBeVisible();
    await expect(page.getByRole("heading", {name: "Effective object access", exact: true})).toBeVisible();
    await page.getByRole("button", {name: /Granted 2 sources/}).first().click();
    await expect(page.getByRole("heading", {name: /Read: Granted/})).toBeVisible();
    await page.getByRole("button", {name: "Copy Evidence"}).click();
    await expect(page.getByRole("button", {name: "Copied"})).toBeVisible();
    await page.getByRole("button", {name: /Not Granted 2 sources/}).first().click();
    await expect(page.getByText("this is not an explicit user denial", {exact: false})).toBeVisible();
    const salesforceLinks = page.getByRole("link", {name: /Open (in Salesforce|source)/});
    await expect(salesforceLinks.first()).toHaveAttribute("href", new RegExp(`^https://${mockHost}/`));
    expect(await salesforceLinks.first().getAttribute("href")).not.toContain(mockToken);
    expect(queries.some(query => /FROM PermissionSetAssignment/.test(query))).toBe(true);
    expect(queries.some(query => /FROM ObjectPermissions/.test(query))).toBe(true);
    expect(errors).toEqual([]);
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

  test("partial sources remain unknown and a failed refresh preserves successful data", async ({page, extensionId}) => {
    await openPage(page, extensionId);
    await searchAndChoose(page, "John", "John Admin");
    failObjectPermissions = true;
    await page.getByRole("button", {name: "Refresh", exact: true}).click();
    await expect(page.getByText("Refresh failed; the previous successful analysis is preserved.", {exact: false})).toBeVisible();
    await expect(page.getByRole("heading", {name: "John Admin", exact: true})).toBeVisible();

    await page.getByRole("tab", {name: /Object/}).click();
    failObjectPermissions = false;
    failAssignments = true;
    await searchAndChoose(page, "Account", "Account");
    await expect(page.getByText("Partial analysis.", {exact: false})).toBeVisible();
    await expect(page.getByText("missing evidence is not treated as denied", {exact: false})).toBeVisible();
  });

  test("renders Salesforce-supplied names as inert text", async ({page, extensionId}) => {
    johnName = '<img src=x onerror="window.permissionPwned=true">';
    await openPage(page, extensionId);
    await searchAndChoose(page, "img", "img src");
    await expect(page.getByText(johnName, {exact: true}).first()).toBeVisible();
    expect(await page.evaluate(() => window.permissionPwned)).toBeUndefined();
  });

  test("user focus requires a real object or field selection instead of free-form analysis", async ({page, extensionId}) => {
    await openPage(page, extensionId);
    await searchAndChoose(page, "John", "John Admin");
    await expect(page.getByText("This is not another user-name box.", {exact: false})).toBeVisible();
    await page.getByRole("group", {name: "Target type"}).getByRole("button", {name: "Field"}).click();
    await page.locator("#permission-focus-search").fill("AccountNumber");
    await page.getByRole("button", {name: "Find target"}).click();
    await page.locator(".permission-analysis__focus").getByRole("option", {name: /Account Number/}).click();
    await expect(page.getByText("Showing focused access for Account.AccountNumber", {exact: true})).toBeVisible();
    await expect(page.getByRole("heading", {name: "Field-level access", exact: true})).toBeVisible();
  });
});
