import {test, expect} from "./fixtures";
import {TEST_CONSTANTS, injectSessionData, fulfillSuccess} from "./test-helpers";
import {routeMock} from "./test-mock";

test.describe("Impact Analysis", () => {
  test.describe.configure({mode: "serial", timeout: 60_000});
  const {mockHost, mockToken, apiVersion} = TEST_CONSTANTS;
  const selectedId = "301000000000001AAA";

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
        if (/FROM MetadataComponentDependency\b/i.test(query)) {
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
        if (/FROM Organization\b/i.test(query) && await routeMock(route, mockHost)) return;
        if (/FROM FlowDefinitionView\b/i.test(query)) {
          await fulfillSuccess(route, {records: [selected], totalSize: 1, done: true});
          return;
        }
        await fulfillSuccess(route, {records: [], totalSize: 0, done: true});
        return;
      }
      if (await routeMock(route, mockHost)) return;
      await fulfillSuccess(route, {});
    });
  });

  test("deep link scans the subject and reports graph, coverage and deployment scope", async ({page, extensionId}) => {
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`chrome-extension://${extensionId}/impact-analysis.html?host=${mockHost}&type=Flow&q=Account_Automation`);

    await expect(page.getByRole("heading", {name: "Account Automation"})).toBeVisible();
    await expect(page.locator(".ia-badge", {hasText: "Impact Medium"})).toBeVisible();
    await expect(page.locator(".ia-scan-meta")).toContainText("Scanned");

    // The confirmed referrer sits at level 1, grouped by type, with its confidence chip.
    await expect(page.getByRole("heading", {name: "Level 1 — direct"})).toBeVisible();
    await expect(page.locator(".ia-node__name", {hasText: "AccountFlowCaller"})).toBeVisible();
    await expect(page.locator(".ia-conf--confirmed").first()).toHaveText("Confirmed");

    // The other direction is one click away and shows the dependency.
    await page.getByRole("button", {name: /What it needs/}).click();
    await expect(page.locator(".ia-node__name", {hasText: "AccountHelper"})).toBeVisible();

    // Coverage, gaps, deployment scope and the trust footer are part of every report.
    await expect(page.getByRole("heading", {name: "Coverage & confidence by metadata type"})).toBeVisible();
    await expect(page.getByRole("heading", {name: "Coverage gaps — read before acting"})).toBeVisible();
    await expect(page.getByRole("heading", {name: "Deployment scope"})).toBeVisible();
    await expect(page.getByRole("heading", {name: "Evidence & trust"})).toBeVisible();
    await expect(page.getByRole("button", {name: "Download package.xml"})).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("search selects a component; a query without a type is only filled in", async ({page, extensionId}) => {
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const base = `chrome-extension://${extensionId}/impact-analysis.html?host=${mockHost}`;

    await page.goto(base);
    await page.getByLabel("Component type").selectOption("Flow");
    await page.getByLabel("Name or Salesforce ID").fill("Account Automation");
    await page.getByRole("button", {name: "Search Salesforce"}).click();
    await page.getByRole("option", {name: /Account Automation/}).click();
    await expect(page.getByRole("heading", {name: "Account Automation"})).toBeVisible();
    await expect(page.locator(".ia-node__name", {hasText: "AccountFlowCaller"})).toBeVisible();

    await page.goto(`${base}&q=Acme`);
    await expect(page.getByLabel("Name or Salesforce ID")).toHaveValue("Acme");
    await expect(page.locator(".ia-subject")).toHaveCount(0);
    expect(errors).toEqual([]);
  });
});
