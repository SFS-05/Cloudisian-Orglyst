import {test, expect} from "./fixtures";
import {TEST_CONSTANTS, injectSessionData, fulfillSuccess} from "./test-helpers";
import {routeMock} from "./test-mock";

test.describe("Metadata 360", () => {
  test.describe.configure({mode: "serial", timeout: 60_000});
  const {mockHost, mockToken, apiVersion} = TEST_CONSTANTS;
  const selectedId = "301000000000001AAA";
  let failUsedBy;
  let queries;
  let flowLabel;

  const selected = {DurableId: selectedId,
    ApiName: "Account_Automation",
    Label: "Account Automation",
    ProcessType: "AutoLaunchedFlow",
    IsActive: true,
    IsTemplate: false,
    ManageableState: "unmanaged",
    ActiveVersionId: "301000000000002AAA",
    LatestVersionId: "301000000000002AAA",
    VersionNumber: 1};

  test.beforeEach(async ({context}) => {
    failUsedBy = false;
    queries = [];
    flowLabel = selected.Label;
    await injectSessionData(context, {host: mockHost, token: mockToken, version: apiVersion});
    await context.route("**/*", async route => {
      const url = route.request().url();
      if (!TEST_CONSTANTS.mockEnabled || !url.includes(mockHost)) {
        if (await routeMock(route, mockHost)) return;
        await route.continue();
        return;
      }
      if (url.includes("/tooling/query/")) {
        const query = new URL(url).searchParams.get("q") || "";
        queries.push(query);
        if (/FROM MetadataComponentDependency\b/i.test(query)) {
          if (/WHERE RefMetadataComponentId/i.test(query) && failUsedBy) {
            await route.fulfill({status: 403,
              contentType: "application/json",
              body: JSON.stringify([{errorCode: "INSUFFICIENT_ACCESS", message: "dependency direction unavailable"}])});
            return;
          }
          const usedBy = /WHERE RefMetadataComponentId/i.test(query);
          const record = usedBy ? {
            MetadataComponentId: "01p000000000001AAA",
            MetadataComponentName: "AccountFlowCaller",
            MetadataComponentType: "ApexClass",
            RefMetadataComponentId: selectedId,
            RefMetadataComponentName: selected.ApiName,
            RefMetadataComponentType: "Flow"
          } : {
            MetadataComponentId: selectedId,
            MetadataComponentName: selected.ApiName,
            MetadataComponentType: "Flow",
            RefMetadataComponentId: "01p000000000002AAA",
            RefMetadataComponentName: "AccountHelper",
            RefMetadataComponentType: "ApexClass"
          };
          await fulfillSuccess(route, {records: [record], totalSize: 1, done: true});
          return;
        }
        await fulfillSuccess(route, {records: [], totalSize: 0, done: true});
        return;
      }
      if (url.includes("/query/")) {
        const query = new URL(url).searchParams.get("q") || "";
        queries.push(query);
        // The org row every page reads on load comes from the shared mock.
        if (/FROM Organization\b/i.test(query) && await routeMock(route, mockHost)) return;
        if (/FROM FlowDefinitionView\b/i.test(query)) {
          const records = /Missing Component/i.test(query) ? [] : [{...selected, Label: flowLabel}];
          await fulfillSuccess(route, {records, totalSize: records.length, done: true});
          return;
        }
        await fulfillSuccess(route, {records: [], totalSize: 0, done: true});
        return;
      }
      if (await routeMock(route, mockHost)) return;
      await fulfillSuccess(route, {});
    });
  });

  async function openAndSelect(page, extensionId) {
    await page.goto(`chrome-extension://${extensionId}/metadata-360.html?host=${mockHost}`);
    await expect(page.getByRole("heading", {name: "Metadata 360", exact: true}).first()).toBeVisible();
    await page.getByLabel("Name or Salesforce ID").fill("Account Automation");
    await page.getByRole("button", {name: "Search Salesforce"}).click();
    await expect(page.getByRole("option", {name: /Account Automation/})).toBeVisible();
    await page.getByRole("option", {name: /Account Automation/}).click();
    await expect(page.getByText("Selected component")).toBeVisible();
  }

  test("scoped live search opens the profile and all core evidence tabs", async ({page, extensionId}) => {
    await openAndSelect(page, extensionId);
    await expect(page.getByText("Account_Automation", {exact: true}).first()).toBeVisible();
    expect(queries.filter(query => /FROM FlowDefinitionView\b/i.test(query))).toHaveLength(2);
    expect(queries.some(query => /FROM Flow\b/i.test(query))).toBe(false);

    await page.getByRole("tab", {name: "Dependencies"}).click();
    await expect(page.getByText("AccountHelper", {exact: true})).toBeVisible();
    await page.getByRole("tab", {name: "Used By"}).click();
    await expect(page.getByText("AccountFlowCaller", {exact: true})).toBeVisible();
    await page.getByRole("tab", {name: "Impact"}).click();
    await expect(page.getByText("Medium", {exact: true}).first()).toBeVisible();
    await page.getByRole("tab", {name: "Evidence"}).click();
    await expect(page.getByText(/bounded evidence record/)).toBeVisible();
    await page.getByRole("tab", {name: "Dependencies"}).click();
    await page.getByRole("button", {name: "View component"}).click();
    await expect(page.getByRole("heading", {name: "AccountHelper", exact: true})).toBeVisible();
  });

  test("deep links from the popup open a component on a tab; a search term alone is only filled in", async ({page, extensionId}) => {
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const base = `chrome-extension://${extensionId}/metadata-360.html?host=${mockHost}`;
    await page.goto(`${base}&type=Flow&q=Account_Automation&tab=${encodeURIComponent("Used By")}`);
    await expect(page.getByText("Selected component")).toBeVisible();
    await expect(page.getByRole("tab", {name: "Used By"})).toHaveAttribute("aria-selected", "true");
    await expect(page.getByText("AccountFlowCaller", {exact: true})).toBeVisible();

    queries = [];
    await page.goto(`${base}&q=Acme`);
    await expect(page.getByLabel("Name or Salesforce ID")).toHaveValue("Acme");
    await expect(page.getByText("Selected component")).toHaveCount(0);
    expect(queries.some(query => /Acme/.test(query)), "no search runs without a type").toBe(false);
    expect(errors).toEqual([]);
  });

  test("unsupported access and supported usage are loaded only after tab selection", async ({page, extensionId}) => {
    await openAndSelect(page, extensionId);
    const dependencyCalls = () => queries.filter(query => /FROM MetadataComponentDependency\b/i.test(query)).length;
    expect(dependencyCalls()).toBe(2);
    await page.getByRole("tab", {name: "Access"}).click();
    await expect(page.getByText("Access analysis is not supported for this component type")).toBeVisible();
    expect(dependencyCalls()).toBe(2);
    await page.getByRole("tab", {name: "Usage"}).click();
    await expect(page.getByText(/No usage classification authorizes deletion/)).toBeVisible();
    expect(dependencyCalls()).toBeGreaterThanOrEqual(4);
  });

  test("empty search and partial dependency failure remain honest", async ({page, extensionId}) => {
    await page.goto(`chrome-extension://${extensionId}/metadata-360.html?host=${mockHost}`);
    await page.getByLabel("Name or Salesforce ID").fill("Missing Component");
    await page.getByRole("button", {name: "Search Salesforce"}).click();
    await expect(page.getByText(/No matching component was returned/)).toBeVisible();

    failUsedBy = true;
    await page.getByLabel("Name or Salesforce ID").fill("Account Automation");
    await page.getByRole("button", {name: "Search Salesforce"}).click();
    await page.getByRole("option", {name: /Account Automation/}).click();
    await page.getByRole("tab", {name: "Used By"}).click();
    await expect(page.getByText(/Used By unavailable/)).toBeVisible();
    await page.getByRole("tab", {name: "Impact"}).click();
    await expect(page.getByText("Unknown", {exact: true}).first()).toBeVisible();
  });

  test("Escape clears stale search results without another Salesforce request", async ({page, extensionId}) => {
    await page.goto(`chrome-extension://${extensionId}/metadata-360.html?host=${mockHost}`);
    const input = page.getByLabel("Name or Salesforce ID");
    await input.fill("Account Automation");
    await page.getByRole("button", {name: "Search Salesforce"}).click();
    await expect(page.getByRole("option", {name: /Account Automation/})).toBeVisible();
    const calls = queries.length;
    await input.press("Escape");
    await expect(input).toHaveValue("");
    await expect(page.getByRole("option", {name: /Account Automation/})).toHaveCount(0);
    expect(queries.length).toBe(calls);
  });

  test("Salesforce labels render as inert text and outbound links are safe", async ({page, extensionId}) => {
    flowLabel = "<img src=x onerror=alert(1)> Account Automation";
    await openAndSelect(page, extensionId);
    await expect(page.locator("img[src='x']")).toHaveCount(0);
    await expect(page.getByText("<img src=x onerror=alert(1)> Account Automation", {exact: true}).first()).toBeVisible();
    const link = page.getByRole("link", {name: "Open in Salesforce"});
    await expect(link).toHaveAttribute("rel", "noopener noreferrer");
    await expect(link).toHaveAttribute("href", new RegExp(`^https://${mockHost.replaceAll(".", "\\.")}/`));
  });
});
