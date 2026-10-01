import {test, expect} from "./fixtures";
import {TEST_CONSTANTS, injectSessionData} from "./test-helpers";
import {routeMock} from "./test-mock";

test.describe("Inspector popup on intelligence pages", () => {
  const {mockHost, mockToken, apiVersion} = TEST_CONSTANTS;
  const pages = [
    ["flow-intelligence", "Flow Intelligence"],
    ["likely-unused", "Likely Unused Metadata"],
    ["permission-analysis", "Permission Analysis"],
    ["metadata-360", "Metadata 360"]
  ];

  test.beforeEach(async ({context}) => {
    await injectSessionData(context, {host: mockHost, token: mockToken, version: apiVersion});
    await context.route("**/*", async route => {
      if (await routeMock(route, mockHost)) return;
      await route.continue();
    });
  });

  for (const [pageName, pageTitle] of pages) {
    test(`${pageTitle} exposes the standard Inspector popup`, async ({page, extensionId}) => {
      const pageErrors = [];
      page.on("pageerror", error => pageErrors.push(error.message));

      await page.goto(`chrome-extension://${extensionId}/${pageName}.html?host=${mockHost}`);

      const launcher = page.locator("#insext");
      const launcherButton = launcher.locator("button.insext-btn");
      await expect(launcherButton).toBeVisible();
      await expect(launcher).not.toHaveClass(/insext-active/);

      await launcherButton.click();
      await expect(launcher).toHaveClass(/insext-active/);
      await expect(page.frameLocator("iframe.insext-popup")
        .getByRole("heading", {name: "Orglyst", exact: true})).toBeVisible();

      await launcherButton.click();
      await expect(launcher).not.toHaveClass(/insext-active/);
      expect(pageErrors).toEqual([]);
    });
  }
});
