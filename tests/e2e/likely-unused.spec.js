import {test, expect} from "./fixtures";
import {TEST_CONSTANTS, injectSessionData, fulfillSuccess} from "./test-helpers";
import {routeMock} from "./test-mock";

test.describe("Likely Unused Metadata", () => {
  test.describe.configure({mode: "serial"});
  const {mockHost, mockToken, apiVersion} = TEST_CONSTANTS;
  let failRefresh;
  let inventoryRequests;
  let aiRequests;
  let aiEvidenceContext;

  const records = {
    // As the Tooling API returns them: DeveloperName without the __c of the API name.
    CustomObject: [{
      Id: "01I000000000001",
      DeveloperName: "Invoice",
      MasterLabel: "Invoice",
      NamespacePrefix: null,
      DeploymentStatus: "Deployed",
      ManageableState: "unmanaged"
    }],
    CustomField: [{Id: "00N000000000001", DeveloperName: "Legacy", TableEnumOrId: "Account", NamespacePrefix: null}],
    Flow: [{DurableId: "300000000000001",
      ApiName: "Order_Flow",
      Label: "Order Flow",
      ProcessType: "AutoLaunchedFlow",
      LatestVersionId: "301000000000001",
      IsActive: true,
      ManageableState: "unmanaged"}],
    ApexClass: [{Id: "01p000000000001", Name: "OrderService", NamespacePrefix: null, Status: "Active"}],
    ApexTrigger: [{Id: "01q000000000001", Name: "OrderTrigger", NamespacePrefix: null, Status: "Active", TableEnumOrId: "Account"}],
    ValidationRule: [{Id: "03d000000000001",
      ValidationName: "Legacy Check",
      NamespacePrefix: null,
      EntityDefinition: {QualifiedApiName: "Account"},
      Active: false}],
    Layout: [{Id: "00h000000000001",
      Name: "Account Layout",
      NamespacePrefix: null,
      EntityDefinition: {QualifiedApiName: "Account"}}]
  };

  const dependencies = [{
    MetadataComponentId: records.Flow[0].DurableId,
    MetadataComponentName: "Order_Flow",
    MetadataComponentType: "Flow",
    RefMetadataComponentId: records.CustomField[0].Id,
    RefMetadataComponentName: "Account.Legacy__c",
    RefMetadataComponentType: "CustomField",
    RefMetadataComponentNamespace: null
  }];

  test.beforeEach(async ({context}) => {
    failRefresh = false;
    inventoryRequests = 0;
    aiRequests = 0;
    aiEvidenceContext = null;
    records.ApexClass[0].Name = "OrderService";
    await injectSessionData(context, {host: mockHost, token: mockToken, version: apiVersion});
    await context.route("**/*", async route => {
      const request = route.request();
      const url = request.url();
      if (!TEST_CONSTANTS.mockEnabled || !url.includes(mockHost)) {
        if (await routeMock(route, mockHost)) return;
        await route.continue();
        return;
      }
      if (url.includes("/einstein/prompt-templates/ContextualExplain/generations")) {
        aiRequests += 1;
        const body = request.postDataJSON();
        aiEvidenceContext = JSON.parse(body.inputParams.valueMap["Input:EvidenceContext"].value);
        const evidenceId = aiEvidenceContext.verifiedStructuredEvidence.evidence[0].id;
        await fulfillSuccess(route, {requestId: "unused-ai-1",
          generations: [{text: `<contextualExplain>${JSON.stringify({
            answer: "The field is referenced by a verified Flow dependency.",
            confirmed: [{statement: "A Flow dependency references this field.", evidenceIds: [evidenceId]}],
            inferred: [],
            unknown: ["Runtime and external usage remain unknown."]
          })}</contextualExplain>`}]});
        return;
      }
      if (url.includes("/query/") && !url.includes("/tooling/")) {
        const query = decodeURIComponent((url.split("q=")[1] || "").split("&")[0]);
        if (/FROM FlowDefinitionView\b/i.test(query)) {
          inventoryRequests += 1;
          if (failRefresh) {
            await route.fulfill({status: 503,
              contentType: "application/json",
              body: JSON.stringify([{errorCode: "SERVER_UNAVAILABLE", message: "refresh failed"}])});
          } else {
            await fulfillSuccess(route, {records: records.Flow, totalSize: records.Flow.length, done: true});
          }
          return;
        }
      }
      if (url.includes("/tooling/query")) {
        const query = decodeURIComponent((url.split("q=")[1] || "").split("&")[0]);
        const type = ["CustomObject", "CustomField", "ApexClass", "ApexTrigger", "ValidationRule", "Layout"]
          .find(name => new RegExp(`FROM ${name}\\b`, "i").test(query));
        if (type) {
          inventoryRequests += 1;
          if (failRefresh && !/\bWHERE\b/i.test(query)) {
            await route.fulfill({status: 503,
              contentType: "application/json",
              body: JSON.stringify([{errorCode: "SERVER_UNAVAILABLE", message: "refresh failed"}])});
            return;
          }
          if (type === "ValidationRule" && /\bMetadata\b/.test(query)) {
            await fulfillSuccess(route, {records: [{...records.ValidationRule[0], Metadata: {formula: "Account.Legacy__c"}}], totalSize: 1, done: true});
          } else {
            await fulfillSuccess(route, {records: records[type], totalSize: records[type].length, done: true});
          }
          return;
        }
        if (/FROM MetadataComponentDependency\b/i.test(query)) {
          await fulfillSuccess(route, {records: dependencies, totalSize: dependencies.length, done: true});
          return;
        }
      }
      if (await routeMock(route, mockHost)) return;
      await route.continue();
    });
  });

  /** Opens every analyzed component (view=all); the page itself opens on the unused candidates. */
  async function openPage(page, extensionId, expectedCount = 7) {
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`chrome-extension://${extensionId}/likely-unused.html?host=${mockHost}&view=all`);
    await expect(page.getByRole("heading", {name: "Likely Unused Metadata", exact: true})).toBeVisible();
    await expect(page.getByText(`${expectedCount} matching components`, {exact: false})).toBeVisible();
    return errors;
  }

  test("opens on the components with no evidence of use; filters offer only what the scan found, with counts", async ({page, extensionId}) => {
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`chrome-extension://${extensionId}/likely-unused.html?host=${mockHost}`);
    const show = page.getByLabel("Show");
    await expect(show).toHaveValue("Unused candidates");
    const unusedOption = await show.locator("option[value='Unused candidates']").textContent();
    const unused = Number(/\((\d+)\)/.exec(unusedOption)[1]);
    await expect(page.getByText(`${unused} components with no evidence of use`, {exact: false})).toBeVisible();
    await expect(page.locator(".likely-unused__result")).toHaveCount(unused);
    // The field a flow uses is Referenced: not an unused candidate. Its real API name has __c.
    await expect(page.locator(".likely-unused__result", {hasText: "Account.Legacy__c"})).toHaveCount(0);
    await expect(show.locator("option[value='All analyzed']")).toHaveText("All analyzed (7)");
    // Only the types and confidences the scan found, each with its count; no Evidence filter.
    const types = await page.getByLabel("Type").locator("option").allTextContents();
    expect(types[0]).toBe("All types (7)");
    expect(types.every(type => /\(\d+\)$/.test(type))).toBe(true);
    await expect(page.locator(".likely-unused__filters label")).toHaveText(["Show", "Type", "Status", "Confidence", "Search"]);
    // Each component opens its own Metadata 360 page.
    await page.locator(".likely-unused__result").first().click();
    await expect(page.getByRole("link", {name: "Open in Metadata 360"})).toHaveAttribute("href", /^metadata-360\.html\?host=.+&type=\w+&q=.+/);
    await show.selectOption("All analyzed");
    await page.getByText("Account.Legacy__c", {exact: true}).first().click();
    await expect(page.getByRole("link", {name: "Open in Metadata 360"}))
      .toHaveAttribute("href", `metadata-360.html?host=${mockHost}&type=CustomField&q=Account.Legacy__c`);
    expect(errors).toEqual([]);
  });

  test("loads seven live metadata types and renders explainable classifications", async ({page, extensionId}) => {
    const errors = await openPage(page, extensionId);
    await expect(page.getByText("Account.Legacy__c", {exact: true}).first()).toBeVisible();
    await page.getByText("Account.Legacy__c", {exact: true}).first().click();
    await expect(page.locator(".likely-unused__detail .likely-unused__badge")).toHaveText("Referenced");
    await expect(page.getByText("Flow: Order_Flow", {exact: true})).toBeVisible();
    await expect(page.getByText("Salesforce inventory: Custom Fields", {exact: true})).toBeVisible();
    await expect(page.getByRole("heading", {name: "Evidence coverage", exact: true})).toBeVisible();
    await expect(page.locator(".likely-unused__evidence-counts").getByText("1", {exact: true}).first()).toBeVisible();
    await expect(page.getByText("External integration usage", {exact: true})).toBeVisible();
    await expect(page.getByText("Runtime usage", {exact: true})).toBeVisible();
    await expect(page.getByRole("button", {name: "Explain Finding"})).toBeEnabled();
    await page.getByRole("button", {name: "Explain Finding"}).click();
    await expect(page.getByText("Contextual AI Explain", {exact: true})).toBeVisible();
    await expect(page.getByText(/Runtime usage/, {exact: false}).first()).toBeVisible();
    await expect(page.getByText(/Only the context shown below is sent to Salesforce AI/, {exact: false})).toBeVisible();
    const aiPanel = page.locator(".contextual-ai__panel");
    await aiPanel.getByRole("button", {name: "Explain", exact: true}).click();
    await expect(aiPanel).toContainText("The field is referenced by a verified Flow dependency.");
    expect(aiRequests).toBe(1);
    expect(JSON.stringify(aiEvidenceContext)).not.toContain(mockToken);
    await expect(page.getByRole("button", {name: "Deep Analysis"})).toBeVisible();
    expect(inventoryRequests).toBeGreaterThanOrEqual(7);
    expect(errors).toEqual([]);
  });

  test("search and filters operate locally without new Salesforce requests", async ({page, extensionId}) => {
    await openPage(page, extensionId);
    const initialRequests = inventoryRequests;
    const typeFilter = page.locator(".likely-unused__field").filter({hasText: "Type"}).locator("select");
    await typeFilter.selectOption("CustomObject");
    await expect(page.getByText("Invoice", {exact: true}).first()).toBeVisible();
    await expect(page.getByText("1 matching components", {exact: false})).toBeVisible();
    await typeFilter.selectOption("All");
    await page.getByPlaceholder("Search metadata...").fill("legacy check");
    await expect(page.getByText("1 matching components", {exact: false})).toBeVisible();
    await expect(page.getByText("Account.Legacy Check", {exact: true}).first()).toBeVisible();
    expect(inventoryRequests).toBe(initialRequests);
    await page.getByLabel("Show").selectOption("Referenced");
    await expect(page.getByText("No candidates match the current filters.")).toBeVisible();
  });

  test("deep analysis strengthens only an inspected inactive candidate and exposes impact", async ({page, extensionId}) => {
    await openPage(page, extensionId);
    await page.getByPlaceholder("Search metadata...").fill("legacy check");
    await page.getByText("Account.Legacy Check", {exact: true}).first().click();
    await page.getByRole("button", {name: "Deep Analysis"}).click();
    await expect(page.locator(".likely-unused__detail .likely-unused__badge")).toHaveText("Likely Unused");
    await expect(page.getByText("Used by: 0 · Depends on: 1", {exact: true})).toBeVisible();
    await expect(page.getByRole("link", {name: "Dependencies"})).toHaveAttribute("href", /dependencies-explorer\.html/);
    await expect(page.getByRole("link", {name: "Open in Metadata 360"}))
      .toHaveAttribute("href", `metadata-360.html?host=${mockHost}&type=ValidationRule&q=03d000000000001`);
  });

  test("failed refresh preserves the previous successful analysis", async ({page, extensionId}) => {
    await openPage(page, extensionId);
    failRefresh = true;
    await page.getByRole("button", {name: "Refresh Analysis"}).click();
    await expect(page.getByText("Refresh failed; the previous successful analysis is preserved.", {exact: false})).toBeVisible();
    await expect(page.getByText("7 matching components", {exact: false})).toBeVisible();
  });

  test("a 627-component org finishes local persistence and displays the completed report", async ({page, extensionId}) => {
    const originalClasses = records.ApexClass;
    records.ApexClass = Array.from({length: 621}, (_, index) => ({
      Id: `01p${String(index).padStart(12, "0")}`,
      Name: `InventoryClass_${index}`,
      NamespacePrefix: null,
      Status: "Active"
    }));
    try {
      const errors = await openPage(page, extensionId, 627);
      await expect(page.getByText("627 matching components", {exact: false})).toBeVisible();
      await expect(page.getByText("Saving the completed analysis locally...", {exact: true})).toBeHidden();
      expect(errors).toEqual([]);
    } finally {
      records.ApexClass = originalClasses;
    }
  });

  test("React renders malicious metadata labels as inert text", async ({page, extensionId}) => {
    records.ApexClass[0].Name = '<img src=x onerror="window.unusedPwned=true">';
    await openPage(page, extensionId);
    await page.getByPlaceholder("Search metadata...").fill("img src");
    await expect(page.getByText(records.ApexClass[0].Name, {exact: true}).first()).toBeVisible();
    expect(await page.evaluate(() => window.unusedPwned)).toBeUndefined();
    records.ApexClass[0].Name = "OrderService";
  });
});
