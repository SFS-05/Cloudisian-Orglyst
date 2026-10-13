import {test, expect} from "./fixtures";
import {TEST_CONSTANTS, injectSessionData} from "./test-helpers";
import {routeMock} from "./test-mock";

/**
 * The Orglyst button on Salesforce pages: one per tab. Lightning shows classic Setup pages
 * (and Visualforce pages) in frames, and the content script runs in every frame.
 */
test.describe("Page button", () => {
  const {mockHost, mockToken, apiVersion} = TEST_CONSTANTS;
  const page = (body, head = "") => ({status: 200, contentType: "text/html", body: `<!doctype html><html><head>${head}</head>${body}</html>`});
  const classicField = `https://${mockHost}/00N000000000001?isdtp=p1`;

  test.beforeEach(async ({context}) => {
    await injectSessionData(context, {host: mockHost, token: mockToken, version: apiVersion});
    await context.route("**/*", async route => {
      if (await routeMock(route, mockHost)) return;
      await route.continue();
    });
    // A classic Setup page (field detail), as Lightning embeds it.
    await context.route(classicField, route => route.fulfill(page("<body class=\"sfdcBody\"><h1>Account Number</h1></body>")));
  });

  test("a classic Setup page inside Lightning Setup: one button, on the Lightning page", async ({context}) => {
    const setupUrl = `https://${mockHost}/lightning/setup/ObjectManager/Account/FieldsAndRelationships/AccountNumber/view`;
    await context.route(setupUrl, route => route.fulfill(page(
      `<body><div id="auraLoadingBox"></div><iframe id="setup-frame" title="Field" src="${classicField}" style="width:800px;height:400px"></iframe></body>`)));
    const tab = await context.newPage();
    await tab.goto(setupUrl);
    await expect(tab.locator("#insext .insext-btn")).toHaveCount(1);
    const embedded = tab.frameLocator("#setup-frame");
    await expect(embedded.getByRole("heading", {name: "Account Number"})).toBeVisible();
    // Give the embedded page's content script time to decide.
    await tab.waitForTimeout(1500);
    await expect(embedded.locator(".insext-btn")).toHaveCount(0);
  });

  test("a Salesforce page inside a page that isn't Salesforce keeps its button", async ({context}) => {
    const outside = "https://portal.example.com/embedded";
    await context.route(outside, route => route.fulfill(page(`<body><iframe id="sf-frame" src="${classicField}" style="width:800px;height:400px"></iframe></body>`)));
    const tab = await context.newPage();
    await tab.goto(outside);
    await expect(tab.frameLocator("#sf-frame").locator(".insext-btn")).toHaveCount(1);
  });
});
