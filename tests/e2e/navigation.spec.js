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
  const records = list => ({records: list, totalSize: list.length, done: true});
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
          fields: [
            {name: "Id", label: "Account ID", type: "id"},
            {name: "Name", label: "Account Name", type: "string", nameField: true, updateable: true},
            {name: "AnnualRevenue", label: "Annual Revenue", type: "currency", updateable: true},
            {name: "OwnerId", label: "Owner ID", type: "reference", relationshipName: "Owner", updateable: true},
            {name: "LastModifiedDate", label: "Last Modified Date", type: "datetime"},
            {name: "LastModifiedById", label: "Last Modified By ID", type: "reference", relationshipName: "LastModifiedBy"}]});
        return;
      }
      if (url.includes("/tooling/query")) {
        const query = new URL(url).searchParams.get("q") || "";
        queries.push(query);
        if (/FROM EntityDefinition\b/i.test(query)) {
          await fulfillSuccess(route, records([{DurableId: "Account"}]));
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
        if (/FROM FlowDefinitionView\b/i.test(query) && (/TriggerObjectOrEventLabel =/i.test(query) || /IsTemplate = false/i.test(query)
          || /LIKE/i.test(query))) {
          await fulfillSuccess(route, records([flow]));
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
            UserRole: {Name: "Sales Manager"}}]));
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
        if (/SELECT COUNT\(\) FROM (\w+) WHERE OwnerId/i.test(query)) {
          await fulfillSuccess(route, {records: [], totalSize: 4, done: true});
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

  test("Command is home: search, quick actions and the way into every section; no Objects / Users / Shortcuts / Org row", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);

    // The brand bar: the Cloudisian logo and the product name, Orglyst.
    await expect(popup.getByRole("heading", {name: "Orglyst", exact: true})).toBeVisible();
    const logo = popup.getByRole("img", {name: "Cloudisian"});
    await expect(logo).toBeVisible();
    expect(await logo.evaluate(img => img.complete && img.naturalWidth > 0)).toBe(true);
    for (const name of ["Command", "Intelligence", "Monitor", "Agent"]) await expect(tab(popup, name)).toBeVisible();
    await expect(tab(popup, "Command")).toHaveAttribute("aria-selected", "true");
    await expect(tab(popup, "Monitor")).toHaveAttribute("title", /what changed and what needs attention/);
    await expect(search(popup)).toBeVisible();
    for (const label of ["View my access", "What changed recently", "Find unused metadata", "My user tools"]) {
      await expect(popup.locator(".sfi-actions").getByText(label, {exact: true})).toBeVisible();
    }
    await expect(popup.locator(".sfi-actions").getByText("View my access")).toHaveAttribute("href", `permission-analysis.html?host=${mockHost}&user=me`);
    // The old Objects / Users / Shortcuts / Org row is gone.
    await expect(popup.locator(".slds-tabs_scoped__nav")).toHaveCount(0);
    for (const name of ["Objects", "Users", "Shortcuts", "Org"]) await expect(popup.getByText(name, {exact: true})).toHaveCount(0);
    // Nothing from Monitor or the page card is fetched until asked for.
    expect(queries.some(query => /SetupAuditTrail|PermissionSetAssignment|UserRecordAccess/.test(query))).toBe(false);
    expect(errors).toEqual([]);
  });

  test("Ctrl+K focuses Command search from any section; arrow keys move between sections", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await tab(popup, "Intelligence").click();
    await expect(tab(popup, "Intelligence")).toHaveAttribute("aria-selected", "true");
    await popup.locator("body").press("Control+k");
    await expect(tab(popup, "Command")).toHaveAttribute("aria-selected", "true");
    await expect(search(popup)).toBeFocused();

    await tab(popup, "Command").focus();
    await tab(popup, "Command").press("ArrowRight");
    await expect(tab(popup, "Intelligence")).toHaveAttribute("aria-selected", "true");
    await expect(tab(popup, "Intelligence")).toBeFocused();
    await tab(popup, "Intelligence").press("End");
    await expect(tab(popup, "Agent")).toHaveAttribute("aria-selected", "true");
    expect(errors).toEqual([]);
  });

  test("universal search: grouped results arrive and open the existing features", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await search(popup).fill("acc");
    const group = name => popup.locator(".sfi-group", {has: popup.locator(".sfi-group__title", {hasText: name})});

    await expect(group("Objects").getByRole("option", {name: /Account/}).first()).toBeVisible();
    await expect(group("Objects").locator("a.sfi-result__main").first()).toHaveAttribute("href", `inspect.html?host=${mockHost}&objectType=Account`);
    await expect(group("Records").locator("a.sfi-result__main", {hasText: "Acme Corp"}))
      .toHaveAttribute("href", `https://${mockHost}/${accountRecordId}`);
    await expect(group("Users").locator("a.sfi-result__main", {hasText: "John Admin"}))
      .toHaveAttribute("href", `permission-analysis.html?host=${mockHost}&user=${me}`);
    await expect(group("Flows").locator("a.sfi-result__main", {hasText: "Account Before Save"}))
      .toHaveAttribute("href", `flow-intelligence.html?host=${mockHost}&flowId=301000000000001AAA&flowDefId=300000000000001AAA`);
    await expect(group("Metadata").getByText('Search "acc" in Metadata 360')).toBeVisible();
    expect(queries.some(query => /^FIND \{acc\*\} IN NAME FIELDS/.test(query || ""))).toBe(true);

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

  test("on a record: the page card, quick actions for it, and one-word context searches", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await showPage(page, recordUrl);

    const context = popup.locator(".sfi-context");
    await expect(context.locator(".sfi-disclosure")).toContainText("On this page");
    await expect(context.locator(".sfi-disclosure")).toContainText("Account record");
    await expect(context.locator(".tp-card")).toContainText("Acme Corp");
    await expect(context.locator(".tp-badge--yes", {hasText: "Edit"})).toBeVisible();
    await expect(popup.locator(".sfi-actions").getByText("View my access"))
      .toHaveAttribute("href", `permission-analysis.html?host=${mockHost}&user=me&tab=records&record=${accountRecordId}`);
    await expect(popup.locator(".sfi-actions").getByText("Check permissions"))
      .toHaveAttribute("href", `permission-analysis.html?host=${mockHost}&mode=object&subject=Account`);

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
    await popup.locator(".sfi-actions").getByText("Record tools", {exact: true}).click();
    await expect(title).toHaveText("Account tools");
    await expect(popup.locator(".slds-tabs_scoped__nav")).toHaveCount(0);
    await expect(tab(popup, "Command")).toHaveAttribute("aria-selected", "true");
    await popup.getByRole("button", {name: "Back to Command"}).click();
    await expect(search(popup)).toBeVisible();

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

  test("Intelligence lists every capability and links into its page, with the open page as subject", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await showPage(page, recordUrl);
    await tab(popup, "Intelligence").click();
    const features = popup.locator(".sfi-feature");
    await expect(features).toHaveCount(7);
    for (const name of ["Flow Intelligence", "Permission Analysis", "Unused Metadata", "Dependency Explorer", "Impact Analysis", "Metadata 360",
      "AI Explain"]) {
      await expect(features.filter({hasText: name}).first()).toBeVisible();
    }
    await expect(features.filter({hasText: "Flow Intelligence"}).locator(".sfi-feature__main"))
      .toHaveAttribute("href", `flow-intelligence.html?host=${mockHost}`);
    await expect(features.filter({hasText: "Permission Analysis"}).locator(".sfi-feature__context"))
      .toHaveAttribute("href", `permission-analysis.html?host=${mockHost}&mode=object&subject=Account`);
    await expect(features.filter({hasText: "Impact Analysis"}).locator(".sfi-feature__context"))
      .toHaveAttribute("href", `metadata-360.html?host=${mockHost}&type=CustomObject&q=Account&tab=Impact`);
    expect(errors).toEqual([]);
  });

  test("Monitor shows only evidence: health, needs attention, sections, and Unavailable where Salesforce says no", async ({page, extensionId}) => {
    forbidJobs = true;
    const {popup, errors} = await openPopup(page, extensionId);
    await tab(popup, "Monitor").click();

    const tiles = popup.locator(".sfi-tile");
    await expect(tiles).toHaveCount(4);
    await expect(tiles.filter({hasText: "Data / API"})).toContainText("API 90%");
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
    const {popup, errors} = await openPopup(page, extensionId, {storage: {agentAppUrl: "https://agent.example.test/app"}});
    await showPage(page, recordUrl);
    await tab(popup, "Agent").click();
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
    await tab(popup, "Agent").click();
    const box = popup.getByLabel("Ask the Agent");
    await box.fill("What changed today?");

    // Backend not reachable (or not allowing this extension): the exact line to add.
    await popup.getByRole("button", {name: "Chat here"}).click();
    await expect(popup.locator(".sfi-agent__setup code")).toHaveText(`AGENT_EXTENSION_ORIGINS=chrome-extension://${extensionId}`);

    // Sign in with Salesforce in its own window; the popup collects the backend session.
    backendUp = true;
    await popup.getByRole("button", {name: "Chat here"}).click();
    const signInWindow = page.waitForEvent("popup");
    await popup.getByRole("button", {name: "Sign in with Salesforce"}).click();
    const opened = await signInWindow;
    await expect.poll(() => opened.isClosed() ? "closed" : opened.url()).toMatch(/login\.salesforce\.com|closed/);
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
    await tab(again, "Agent").click();
    await expect(again.getByRole("list", {name: "Conversation"})).toContainText("Created Acme.");
    expect(errors).toEqual([]);
  });

  /* eslint-enable camelcase */

  test("the section and drafts survive navigating in the same tab", async ({page, extensionId}) => {
    const {popup} = await openPopup(page, extensionId);
    await tab(popup, "Agent").click();
    await popup.getByLabel("Ask the Agent").fill("Explain this flow.");
    await page.reload();
    await page.locator(".insext-btn").click();
    const again = page.frameLocator(".insext-popup");
    await expect(tab(again, "Agent")).toHaveAttribute("aria-selected", "true");
    await expect(again.getByLabel("Ask the Agent")).toHaveValue("Explain this flow.");
  });

  test("an old Options choice of the Objects tab now opens Command; a section choice opens that section", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId, {defaultTab: "sobject"});
    await expect(tab(popup, "Command")).toHaveAttribute("aria-selected", "true");
    await expect(popup.locator(".sfi-tool-view")).toHaveCount(0);
    await expect(search(popup)).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("Options offers only the four sections as the default and keeps a valid earlier choice", async ({page, extensionId}) => {
    const earlierChoice = [{label: "Object", name: "sobject"}, {label: "Users", name: "users", checked: true},
      {label: "Shortcuts", name: "shortcuts"}, {label: "Org", name: "org"}];
    const row = page.locator("div.slds-grid.slds-border_bottom", {hasText: "Default Popup Tab"});
    await page.goto(`chrome-extension://${extensionId}/options.html?host=${mockHost}`);
    await expect(row.locator("input[name='command']")).toBeChecked();
    for (const name of ["intelligence", "monitor", "agent"]) await expect(row.locator(`input[name='${name}']`)).not.toBeChecked();
    for (const name of ["sobject", "users", "shortcuts", "org"]) await expect(row.locator(`input[name='${name}']`)).toHaveCount(0);

    // A stored choice of a removed tab falls back to Command; a stored section is kept.
    await page.evaluate(stored => localStorage.setItem("defaultPopupTab", JSON.stringify(stored)), earlierChoice);
    await page.reload();
    await expect(row.locator("input[name='command']")).toBeChecked();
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
    const pinned = popup.locator(".sfi-section", {has: popup.locator(".sfi-section__title", {hasText: "Pinned"})});
    await expect(pinned).toContainText("Acme Corp");
    await pinned.getByRole("button", {name: "Unpin Acme Corp"}).click();
    await expect(pinned).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("Intelligence: the org risk overview loads on request and ranks evidence-backed risks", async ({page, extensionId}) => {
    const {popup, errors} = await openPopup(page, extensionId);
    await tab(popup, "Intelligence").click();
    const risks = popup.locator(".sfi-risks");
    expect(queries.some(query => /SecurityHealthCheck/.test(query)), "nothing loads until asked").toBe(false);
    await risks.getByRole("button", {name: "Analyze org"}).click();
    await expect(risks).toContainText("Require HttpOnly attribute");
    await expect(risks).toContainText("2 active users with Modify All Data");
    await expect(risks.locator(".sfi-signal").first()).toHaveText("High Impact");
    await expect(risks).toContainText("Evidence: Salesforce Health Check");
    await expect(risks).toContainText("Run Likely Unused to include cleanup candidates.");
    await expect(risks.getByRole("button", {name: "Refresh"})).toBeEnabled();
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
    for (const name of ["Command", "Intelligence", "Monitor", "Agent"]) {
      await tab(popup, name).click();
      await expect(tab(popup, name)).toHaveAttribute("aria-selected", "true");
      expect(await overflow(), `${name} overflows`).toBeLessThanOrEqual(0);
    }
    await tab(popup, "Command").click();
    await search(popup).fill("acc");
    await expect(popup.locator(".sfi-group").first()).toBeVisible();
    expect(await overflow()).toBeLessThanOrEqual(0);

    // A narrow window narrows the panel instead of pushing it off screen.
    await page.setViewportSize({width: 360, height: 720});
    await expect.poll(async () => Math.round((await page.locator(".insext-popup").boundingBox()).width)).toBe(320);
    expect((await page.locator(".insext-popup").boundingBox()).x).toBeGreaterThanOrEqual(0);
    for (const name of ["Command", "Intelligence", "Monitor", "Agent"]) {
      await tab(popup, name).click();
      expect(await overflow(), `${name} overflows at 320px`).toBeLessThanOrEqual(0);
    }
    expect(errors).toEqual([]);
  });
});
