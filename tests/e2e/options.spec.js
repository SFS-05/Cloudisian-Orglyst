import fs from "fs";
import path from "path";
import os from "os";
import {test, expect} from "./fixtures";
import {
  TEST_CONSTANTS,
  injectSessionData,
  createModelExposureSetup
} from "./test-helpers";
import {routeMock} from "./test-mock";

test.describe("Options", () => {
  const {mockHost, mockToken, apiVersion} = TEST_CONSTANTS;

  test.beforeEach(async ({context}) => {
    // 1. Inject Fake Session Data with model exposure setup
    await injectSessionData(context, {
      host: mockHost,
      token: mockToken,
      version: apiVersion,
      additionalSetup: createModelExposureSetup()
    });

    // 2. Mock Salesforce API Calls
    await context.route("**/*", async route => {
      //we check if we have a mock for this request
      if (await routeMock(route, mockHost)) {
        return;
      }

      await route.continue();
    });
  });

  async function initOptionsPage(page, extensionId, selectedTab = null, gotoTab = null) {
    await page.goto(`chrome-extension://${extensionId}/options.html?host=${mockHost}${selectedTab ? `&selectedTab=${selectedTab}` : ""}`);
    await page.waitForSelector(".sfir-options-tab-container", {timeout: 5000});
    if (gotoTab) {
      await page.locator(`a[role='tab']:has-text('${gotoTab}')`).click();
    }

    // Ensure we are on the gotoTab / selectedTab or General (the default section)
    await page.waitForSelector("a[role='tab']:has-text('" + (gotoTab || selectedTab || "General") + "')", {timeout: 5000});
    //check if the related tab is active
    await expect(page.locator(".options-tab:has-text('" + (gotoTab || selectedTab || "General") + "')")).toHaveClass(/slds-is-active/);
  }

  test.describe("User Experience", () => {
    test("Load Options Page", async ({page, extensionId}) => {
      // Set up console error listener to debug
      const consoleErrors = [];
      page.on("console", msg => {
        if (msg.type() === "error") {
          consoleErrors.push(msg.text());
        }
      });

      await initOptionsPage(page, extensionId);
      await expect(page).toHaveTitle("Orglyst Settings");

      // Wait for root element to exist
      await page.waitForSelector("#root", {timeout: 1000});

      // Wait for Options header to appear (indicates React has rendered)
      await page.waitForSelector("h1:has-text('Options'), .slds-text-heading_small:has-text('Options')", {timeout: 1000});

      // Verify header exists (use more specific selector to avoid multiple matches)
      await expect(page.locator(".slds-text-heading_small:has-text('Options')").first()).toBeVisible();
    });

    test("Verify Tabs Exist", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId);

      // Sections in the sidebar, grouped: Orglyst, Utilities (the general-purpose tools), Advanced.
      const groups = await page.locator(".sfir-options-group").allTextContents();
      expect(groups.map(group => group.trim().toLowerCase())).toEqual(["orglyst", "utilities", "advanced"]);
      const sections = await page.locator("a[role='tab']").allTextContents();
      expect(sections).toEqual(["General", "Appearance", "Command", "Org safety", "AI & Agent", "Data in this browser",
        "Data Export", "Data Import", "Field Creator", "Download Metadata", "Flow Scanner", "Debug Logs", "REST Explorer", "Inspect",
        "Custom Shortcuts", "API", "Cache", "Backup"]);
      // An internal QA switch of the original project is no longer offered.
      await page.locator("a[role='tab']:has-text('API')").click();
      await expect(page.getByText("QA Internal", {exact: true})).toHaveCount(0);
    });

    test("Toggle Option - Popup Dark Theme", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId);
      // The dark header lives in Appearance (Theme Studio), with the theme and Light / Dark.
      await page.locator("a[role='tab']:has-text('Appearance')").click();
      await expect(page.getByRole("group", {name: "Theme"}).getByRole("button", {name: "Ocean"})).toHaveAttribute("aria-pressed", "true");

      // Find Popup Dark theme checkbox by key
      const checkbox = page.locator("input#popupDarkTheme");
      await expect(checkbox).toBeVisible();

      // Get initial state
      const initialChecked = await checkbox.isChecked();

      // Find the parent container and click the toggle span
      const checkboxContainer = checkbox.locator("..").locator("..");
      const toggleSpan = checkboxContainer.locator("span.slds-checkbox_faux_container");
      await toggleSpan.click();

      // Wait for state to update
      await page.waitForTimeout(500);

      // Verify state changed
      const newChecked = await checkbox.isChecked();
      await expect(newChecked).toBe(!initialChecked);
    });

    test("MultiCheckboxButtonGroup - Popup Buttons", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, null, "Command");

      // The popup's optional buttons (New, API Explorer, Org Limits...) are a Command setting.
      const showButtonsText = page.locator("text=Popup buttons").first();
      await expect(showButtonsText).toBeVisible();

      const showButtonsGroup = showButtonsText.locator("..").locator("..");

      // Find "New" checkbox label (click the label instead of the input to avoid interception)
      const newCheckboxLabel = showButtonsGroup.locator("label:has-text('New')");
      await expect(newCheckboxLabel).toBeVisible();

      // Get the checkbox to check initial state
      const newCheckbox = showButtonsGroup.locator("input[type='checkbox'][name='new']");
      const initialChecked = await newCheckbox.isChecked();

      // Toggle "New" checkbox by clicking the label
      await newCheckboxLabel.click();

      // Wait for state to update
      await page.waitForTimeout(500);

      // Verify state changed
      const newChecked = await newCheckbox.isChecked();
      await expect(newChecked).toBe(!initialChecked);
    });

    test("MultiCheckboxButtonGroup - Metadata Shortcut Search Options", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, null, "Command");

      // Find "Searchable metadata in Shortcuts" checkbox group
      const metadataGroup = page.locator("text=Searchable metadata in Shortcuts").locator("..").locator("..");
      await expect(metadataGroup).toBeVisible();

      // Find "Apex Classes" checkbox label (click the label instead of the input to avoid interception)
      const apexClassesLabel = metadataGroup.locator("label:has-text('Apex Classes')");
      await expect(apexClassesLabel).toBeVisible();

      // Get the checkbox to check initial state
      const apexClassesCheckbox = metadataGroup.locator("input[type='checkbox'][name='classes']");
      const initialChecked = await apexClassesCheckbox.isChecked();

      // Toggle Apex Classes checkbox by clicking the label
      await apexClassesLabel.click();

      // Wait for state to update
      await page.waitForTimeout(500);

      // Verify state changed
      const newChecked = await apexClassesCheckbox.isChecked();
      expect(newChecked).toBe(!initialChecked);
    });

    test("Arrow Button Orientation and Position", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId);

      // Find arrow orientation select
      await page.waitForSelector("select[name='arrowPosition']", {timeout: 1000});

      const orientationSelect = page.locator("select[name='arrowPosition']");
      await expect(orientationSelect).toBeVisible();

      // Change orientation to horizontal
      await orientationSelect.selectOption("horizontal");

      // Verify value is changed
      await expect(orientationSelect).toHaveValue("horizontal");

      // Find position slider
      const positionSlider = page.locator("input#arrowPositionSlider");
      await expect(positionSlider).toBeVisible();

      // Change position
      await positionSlider.fill("50");

      // Verify value is set
      await expect(positionSlider).toHaveValue("50");
    });
  });

  test.describe("API", () => {
    test("Switch to API Tab", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, null, "API");

      // Verify API tab is active
      await expect(page.locator(".options-tab:has-text('API')")).toHaveClass(/slds-is-active/);

      // Verify API version input is visible (use more specific selector)
      await expect(page.locator("span:has-text('API Version')").first()).toBeVisible();
    });

    test("Change API Version", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, null, "API");

      // Wait for API version input
      await page.waitForSelector("#api input[type='number']", {timeout: 1000});

      // Find API version input
      const apiVersionInput = page.locator("#api input[type='number']").first();
      await expect(apiVersionInput).toBeVisible();

      // Change API version
      await apiVersionInput.fill("66");
      await apiVersionInput.press("Enter");

      // Wait for validation/update
      await page.waitForTimeout(1000);

      // Verify value is updated (or restored if invalid)
      const value = await apiVersionInput.inputValue();
      await expect(parseInt(value)).toBeGreaterThanOrEqual(60);
    });

    test("URL Parameter - Select Tab", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, "api");

      // Verify API tab is active by default
      await expect(page.locator(".options-tab:has-text('API')")).toHaveClass(/slds-is-active/);
    });

    test("Restore Default API Version", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, null, "API");

      // Wait for API version input
      await page.waitForSelector("#api input[type='number']", {timeout: 1000});

      // Change API version to non-default
      const apiVersionInput = page.locator("#api input[type='number']").first();
      await apiVersionInput.fill("66");
      await apiVersionInput.press("Enter");
      await page.waitForTimeout(1000);

      // Check if Restore Default button appears
      const restoreButton = page.locator("button:has-text('Restore Default')");
      if (await restoreButton.count() > 0) {
        await restoreButton.click();

        // Wait for restore
        await page.waitForTimeout(500);

        // Verify button is gone (version restored to default)
        await expect(restoreButton).not.toBeVisible();
      }
    });

    test("Delete Token Button", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, null, "API");

      // Wait for Delete Token button
      await page.waitForSelector("button:has-text('Delete Token')", {timeout: 1000});

      // Verify button exists
      const deleteTokenButton = page.locator("button:has-text('Delete Token')");
      await expect(deleteTokenButton).toBeVisible();

      // Note: Button may be disabled if no token exists, which is expected behavior
    });
  });

  test.describe("Data Export", () => {
    test("Switch to Data Export Tab", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, null, "Data Export");
      // Verify CSV Separator option is visible
      await expect(page.locator("text=CSV Separator")).toBeVisible();
    });

    test("Change CSV Separator", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, null, "Data Export");

      // Wait for CSV Separator input
      await page.waitForSelector("input#csvSeparatorInput", {timeout: 1000});

      // Find CSV Separator input
      const csvSeparatorInput = page.locator("input#csvSeparatorInput");
      await expect(csvSeparatorInput).toBeVisible();

      // Change separator
      await csvSeparatorInput.fill(";");

      // Verify value is set
      await expect(csvSeparatorInput).toHaveValue(";");
    });
  });

  test.describe("Data Import", () => {
    test("Switch to Data Import Tab", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, null, "Data Import");

      // Verify Default batch size option is visible
      await expect(page.locator("text=Default batch size")).toBeVisible();
    });

    test("Change Default Batch Size", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, null, "Data Import");

      // Wait for batch size input
      await page.waitForSelector("input[placeholder='200']", {timeout: 1000});

      // Find batch size input
      const batchSizeInput = page.locator("input[placeholder='200']");
      await expect(batchSizeInput).toBeVisible();

      // Change batch size
      await batchSizeInput.fill("500");

      // Verify value is set
      await expect(batchSizeInput).toHaveValue("500");
    });
  });

  test.describe("Field Creator", () => {
    test("Switch to Field Creator Tab", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, null, "Field Creator");

      // Verify Field Naming Convention option is visible
      await expect(page.locator("text=Field Naming Convention")).toBeVisible();
    });

    test("Change Field Naming Convention", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, null, "Field Creator");

      // Wait for Field Naming Convention select (find by looking for the text first)
      await page.waitForSelector("text=Field Naming Convention", {timeout: 1000});

      // Find Field Naming Convention select - look for select near the text
      const fieldNamingText = page.locator("text=Field Naming Convention").first();
      const namingSelect = fieldNamingText.locator("..").locator("..").locator("select.slds-select").first();
      await expect(namingSelect).toBeVisible();

      // Change to Underscores
      await namingSelect.selectOption("underscore");

      // Verify value is changed
      await expect(namingSelect).toHaveValue("underscore");
    });
  });

  test.describe("Contextual AI", () => {
    test("configures the host-scoped Salesforce Prompt Template name", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, null, "AI & Agent");
      const storageKey = `${mockHost}_contextualAiPrompt`;
      const input = page.locator(`[id="${storageKey}"]`);
      await expect(input).toHaveValue("ContextualExplain");
      await input.fill("Org_Contextual_Explain");
      await expect.poll(() => page.evaluate(key => localStorage.getItem(key), storageKey))
        .toBe("Org_Contextual_Explain");
    });
  });

  test.describe("Orglyst sections", () => {
    test("old links land on the section that holds their settings now", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, "contextual-ai", "AI & Agent");
      await expect(page.locator(".options-tab:has-text('AI & Agent')")).toHaveClass(/slds-is-active/);
      await page.goto(`chrome-extension://${extensionId}/options.html?host=${mockHost}&selectedTab=enable-logs`);
      await expect(page.locator(".options-tab:has-text('Debug Logs')")).toHaveClass(/slds-is-active/);
      await expect(page.locator("input#debugLogDebugLevel")).toBeVisible();
    });

    test("search finds settings across sections and edits them in place", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId);
      await page.getByLabel("Search settings").fill("prompt template");
      const results = page.getByRole("region", {name: "Search results"});
      await expect(results.locator(".sfir-options-results__head h2")).toHaveText(["OrglystAI & Agent"]);
      const template = results.locator(`[id="${mockHost}_flowScannerAgentForcePrompt"]`);
      await template.fill("Org_Flow_Review");
      await expect.poll(() => page.evaluate(key => localStorage.getItem(key), `${mockHost}_flowScannerAgentForcePrompt`)).toBe("Org_Flow_Review");
      await page.getByLabel("Search settings").fill("nothing like this");
      await expect(page.locator(".sfir-options-empty")).toHaveText('No setting matches "nothing like this".');
      await page.getByLabel("Search settings").fill("");
      await expect(page.locator(".options-tab:has-text('General')")).toHaveClass(/slds-is-active/);
    });

    test("Command: the 'On this page' card preference, and the Data Export context toggle on the key the popup reads", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, null, "Command");
      const card = page.locator("select#commandContextOpen");
      await expect(card).toHaveValue("auto");
      await card.selectOption("closed");
      expect(await page.evaluate(() => localStorage.getItem("commandContextOpen"))).toBe("false");
      await card.selectOption("auto");
      expect(await page.evaluate(() => localStorage.getItem("commandContextOpen"))).toBe(null);
      await page.locator("a[role='tab']:has-text('Data Export')").click();
      await expect(page.locator("input#useSObjectContextOnDataImportLink")).toBeAttached();
      expect(await page.evaluate(() => localStorage.getItem("useSObjectContextOnDataImportLink"))).toBe("true");
    });

    test("Data in this browser: per-org counts, clear one kind, clear everything after a confirmation", async ({page, extensionId}) => {
      await page.goto(`chrome-extension://${extensionId}/options.html?host=${mockHost}`);
      await page.evaluate(host => {
        localStorage.setItem(`${host}_commandRecent`, JSON.stringify([{key: "a", label: "A"}, {key: "b", label: "B"}]));
        localStorage.setItem(`${host}_investigationsSaved`, JSON.stringify([{id: "inv-1"}]));
        localStorage.setItem("other.my.salesforce.com_commandRecent", JSON.stringify([{key: "x", label: "X"}]));
      }, mockHost);
      await initOptionsPage(page, extensionId, "privacy", "Data in this browser");
      const row = what => page.locator("tr", {has: page.locator("td", {hasText: what})});
      await expect(row("Recently viewed").locator("td").nth(2)).toHaveText("2");
      await expect(row("Saved investigations").locator("td").nth(2)).toHaveText("1");
      await row("Recently viewed").getByRole("button", {name: "Clear Recently viewed"}).click();
      await expect(row("Recently viewed").locator("td").nth(2)).toHaveText("0");
      await page.getByRole("button", {name: "Clear everything for this org"}).click();
      await page.getByRole("button", {name: "Confirm: clear everything for this org"}).click();
      await expect(row("Saved investigations").locator("td").nth(2)).toHaveText("0");
      // Another org's lists are untouched.
      expect(await page.evaluate(() => localStorage.getItem("other.my.salesforce.com_commandRecent"))).not.toBe(null);
    });

    test("AI & Agent: testing the connection says exactly what to add when the backend does not answer", async ({page, extensionId}) => {
      await page.route("http://localhost:8000/**", route => route.abort());
      await initOptionsPage(page, extensionId, "agent", "AI & Agent");
      await page.getByRole("button", {name: "Test connection"}).click();
      await expect(page.locator(".sfir-agent-check__result")).toContainText("did not answer this extension");
      await expect(page.locator(".sfir-agent-check__line code")).toHaveText(`AGENT_EXTENSION_ORIGINS=chrome-extension://${extensionId}`);
    });
  });

  test.describe("Custom Shortcuts", () => {
    test("Switch to Custom Shortcuts Tab", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, null, "Custom Shortcuts");

      // Verify search input is visible
      await expect(page.locator("input[placeholder='Search shortcuts...']")).toBeVisible();
    });

    test("Add Custom Shortcut", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, null, "Custom Shortcuts");

      // Wait for shortcuts table
      await page.waitForSelector("table.slds-table", {timeout: 1000});

      // Click Add button
      const addButton = page.locator("button[title='Add Shortcut']");
      await addButton.click();

      // Wait for edit row to appear - look for input fields in the table row
      await page.waitForSelector("table.slds-table tbody tr input[type='text']", {timeout: 1000});

      // Fill in shortcut details - find inputs in the editing row
      const editingRow = page.locator("table.slds-table tbody tr").last();
      const labelInput = editingRow.locator("input[type='text']").first();
      await labelInput.fill("Test Shortcut");

      // Find link input (second input)
      const linkInput = editingRow.locator("input[type='text']").nth(1);
      await linkInput.fill("/test/path");

      // Find section input (third input)
      const sectionInput = editingRow.locator("input[type='text']").nth(2);
      await sectionInput.fill("Test Section");

      // Click Save button
      const saveButton = editingRow.locator("button[title='Save']");
      await saveButton.click();

      // Wait for save to complete
      await page.waitForTimeout(500);

      // Verify shortcut appears in table
      await expect(page.locator("text=Test Shortcut")).toBeVisible();
    });

    test("Edit Custom Shortcut", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, null, "Custom Shortcuts");

      // Wait for shortcuts table
      await page.waitForSelector("table.slds-table", {timeout: 1000});

      // First add a shortcut
      const addButton = page.locator("button[title='Add Shortcut']");
      await addButton.click();
      await page.waitForSelector("table.slds-table tbody tr input[type='text']", {timeout: 1000});

      const editingRow = page.locator("table.slds-table tbody tr").last();
      const labelInput = editingRow.locator("input[type='text']").first();
      await labelInput.fill("Original Label");
      const linkInput = editingRow.locator("input[type='text']").nth(1);
      await linkInput.fill("/original/path");
      const sectionInput = editingRow.locator("input[type='text']").nth(2);
      await sectionInput.fill("Original Section");

      await editingRow.locator("button[title='Save']").click();
      await page.waitForTimeout(500);

      // Now edit it
      const editButton = page.locator("button[title='Edit']").first();
      await editButton.click();

      // Wait for edit mode
      await page.waitForTimeout(500);

      // Find the editing row and change label
      const editRow = page.locator("table.slds-table tbody tr").first();
      const editLabelInput = editRow.locator("input[type='text']").first();
      await editLabelInput.fill("Updated Label");

      // Save
      await editRow.locator("button[title='Save']").click();
      await page.waitForTimeout(500);

      // Verify updated label appears
      await expect(page.locator("text=Updated Label")).toBeVisible();
    });

    test("Delete Custom Shortcut", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, null, "Custom Shortcuts");

      // Wait for shortcuts table
      await page.waitForSelector("table.slds-table", {timeout: 1000});

      // First add a shortcut
      const addButton = page.locator("button[title='Add Shortcut']");
      await addButton.click();
      await page.waitForSelector("table.slds-table tbody tr input[type='text']", {timeout: 1000});

      const editingRow = page.locator("table.slds-table tbody tr").last();
      const labelInput = editingRow.locator("input[type='text']").first();
      await labelInput.fill("To Delete");
      const linkInput = editingRow.locator("input[type='text']").nth(1);
      await linkInput.fill("/delete/path");
      const sectionInput = editingRow.locator("input[type='text']").nth(2);
      await sectionInput.fill("Delete Section");

      await editingRow.locator("button[title='Save']").click();
      await page.waitForTimeout(500);

      // Verify it exists
      await expect(page.locator("text=To Delete")).toBeVisible();

      // Delete it
      const deleteButton = page.locator("button[title='Delete']").first();
      await deleteButton.click();

      // Wait for deletion
      await page.waitForTimeout(500);

      // Verify it's gone
      await expect(page.locator("text=To Delete")).not.toBeVisible();
    });

    test("Search Custom Shortcuts", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, null, "Custom Shortcuts");

      // Wait for search input
      await page.waitForSelector("input[placeholder='Search shortcuts...']", {timeout: 1000});

      // Add a shortcut first
      const addButton = page.locator("button[title='Add Shortcut']");
      await addButton.click();
      await page.waitForSelector("table.slds-table tbody tr input[type='text']", {timeout: 1000});

      const editingRow = page.locator("table.slds-table tbody tr").last();
      const labelInput = editingRow.locator("input[type='text']").first();
      await labelInput.fill("Searchable Shortcut");
      const linkInput = editingRow.locator("input[type='text']").nth(1);
      await linkInput.fill("/searchable/path");
      const sectionInput = editingRow.locator("input[type='text']").nth(2);
      await sectionInput.fill("Search Section");

      await editingRow.locator("button[title='Save']").click();
      await page.waitForTimeout(500);

      // Search for it
      const searchInput = page.locator("input[placeholder='Search shortcuts...']");
      await searchInput.fill("Searchable");

      // Verify it's still visible
      await expect(page.locator("text=Searchable Shortcut")).toBeVisible();

      // Search for something that doesn't exist
      await searchInput.fill("NonExistent");

      // Verify it's hidden
      await expect(page.locator("text=Searchable Shortcut")).not.toBeVisible();
    });
  });

  test.describe("General", () => {
    test("Export Options", async ({page, extensionId}) => {
      await page.goto(`chrome-extension://${extensionId}/options.html?host=${mockHost}`);

      await page.waitForSelector("button[title='Export Options']", {timeout: 1000});

      // Set up download listener
      const downloadPromise = page.waitForEvent("download");

      // Click Export Options button
      await page.locator("button[title='Export Options']").click();

      // Wait for download
      const download = await downloadPromise;

      // Verify download filename
      expect(download.suggestedFilename()).toBe("orglyst-settings.json");
    });

    test("the settings file never carries credentials, either way", async ({page, extensionId}) => {
      await page.goto(`chrome-extension://${extensionId}/options.html?host=${mockHost}`);
      await page.waitForSelector("button[title='Export Options']", {timeout: 1000});
      await page.evaluate(host => {
        localStorage.setItem(`${host}_access_token`, "00Dsecret!token");
        localStorage.setItem(`${host}_code_verifier`, "verifier");
        localStorage.setItem("popupDarkTheme", "true");
      }, mockHost);
      const downloadPromise = page.waitForEvent("download");
      await page.locator("button[title='Export Options']").click();
      const download = await downloadPromise;
      const exported = JSON.parse(fs.readFileSync(await download.path(), "utf8"));
      expect(exported.popupDarkTheme).toBe("true");
      expect(Object.keys(exported).some(key => /_access_token$|_code_verifier$/.test(key))).toBe(false);

      // An imported file cannot set one either.
      const tempFile = path.join(os.tmpdir(), "orglyst-import-secrets.json");
      fs.writeFileSync(tempFile, JSON.stringify({[`${mockHost}_access_token`]: "injected", "popupDarkTheme": "false"}));
      try {
        await page.locator("input[type='file']").setInputFiles(tempFile);
      } finally {
        fs.unlinkSync(tempFile);
      }
      await expect(page.locator("text=Options Imported Successfully!")).toBeVisible({timeout: 2000});
      expect(await page.evaluate(host => localStorage.getItem(`${host}_access_token`), mockHost)).toBe("00Dsecret!token");
      expect(await page.evaluate(() => localStorage.getItem("popupDarkTheme"))).toBe("false");
    });

    test("Import Options", async ({page, extensionId}) => {
      await page.goto(`chrome-extension://${extensionId}/options.html?host=${mockHost}`);

      await page.waitForSelector("button[title='Import Options']", {timeout: 1000});

      // Create test options JSON
      const testOptions = {
        "scrollOnFlowBuilder": "true",
        "popupDarkTheme": "false"
      };

      // Set up file input - create a temporary file
      const fs = await import("fs");
      const path = await import("path");
      const os = await import("os");
      const tempFile = path.join(os.tmpdir(), "test-options.json");
      fs.writeFileSync(tempFile, JSON.stringify(testOptions));

      try {
        const fileInput = page.locator("input[type='file']");
        await fileInput.setInputFiles(tempFile);
      } finally {
        // Clean up temp file
        if (fs.existsSync(tempFile)) {
          fs.unlinkSync(tempFile);
        }
      }

      // Wait for toast notification
      await page.waitForSelector(".slds-notify", {timeout: 1000});

      // Verify success toast appears
      await expect(page.locator("text=Options Imported Successfully!")).toBeVisible({timeout: 1000});
    });
  });

  test.describe("Metadata", () => {
    test("Switch to Metadata Tab", async ({page, extensionId}) => {
      const optionsUrl = `chrome-extension://${extensionId}/options.html?host=${mockHost}`;
      await page.goto(optionsUrl);

      await page.waitForSelector(".sfir-options-tab-container", {timeout: 1000});

      // Click Metadata tab (use role="tab" to be specific)
      await page.locator("a[role='tab']:has-text('Metadata')").click();

      // Verify Metadata tab is active
      await expect(page.locator(".options-tab:has-text('Metadata')")).toHaveClass(/slds-is-active/);

      // Verify Include managed packages metadata option is visible
      await expect(page.locator("text=Include managed packages metadata")).toBeVisible();
    });

    test("Toggle Include Managed Packages Metadata", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, null, "Metadata");

      // Find Include managed packages metadata checkbox by key
      const checkbox = page.locator("input#includeManagedMetadata");
      await expect(checkbox).toBeVisible();

      // Get initial state
      const initialChecked = await checkbox.isChecked();

      // Find the parent container and click the toggle span
      const checkboxContainer = checkbox.locator("..").locator("..");
      const toggleSpan = checkboxContainer.locator("span.slds-checkbox_faux_container");
      await toggleSpan.click();

      // Wait for state to update
      await page.waitForTimeout(500);

      // Verify state changed
      const newChecked = await checkbox.isChecked();
      expect(newChecked).toBe(!initialChecked);
    });

    test("Change Sort Metadata By", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, null, "Metadata");

      // Wait for Sort metadata components text
      await page.waitForSelector("text=Sort metadata components", {timeout: 1000});

      // Find Sort metadata components select - look for select near the text
      const sortMetadataText = page.locator("text=Sort metadata components").first();
      const sortSelect = sortMetadataText.locator("..").locator("..").locator("select.slds-select").first();
      await expect(sortSelect).toBeVisible();

      // Change to Last Modified Date DESC
      await sortSelect.selectOption("lastModifiedDate");

      // Verify value is changed
      await expect(sortSelect).toHaveValue("lastModifiedDate");
    });
  });

  test.describe("Debug Logs", () => {
    test("Switch to Debug Logs Tab", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, null, "Debug Logs");

      // Verify Debug Logs tab is active
      await expect(page.locator(".options-tab:has-text('Debug Logs')")).toHaveClass(/slds-is-active/);

      // Verify Debug Level option is visible
      await expect(page.locator("text=Debug Level (DeveloperName)")).toBeVisible();
    });

    test("Change Debug Level", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, null, "Debug Logs");

      // Wait for debug level input
      await page.waitForSelector("input#debugLogDebugLevel", {timeout: 1000});

      // Find debug level input
      const debugLevelInput = page.locator("input#debugLogDebugLevel");
      await expect(debugLevelInput).toBeVisible();

      // Change debug level
      await debugLevelInput.fill("CustomDebugLevel");

      // Verify value is set
      await expect(debugLevelInput).toHaveValue("CustomDebugLevel");
    });

    test("Change Debug Log Time", async ({page, extensionId}) => {
      await initOptionsPage(page, extensionId, null, "Debug Logs");

      // Wait for debug log time input
      await page.waitForSelector("input#debugLogTimeMinutes", {timeout: 1000});

      // Find debug log time input
      const debugTimeInput = page.locator("input#debugLogTimeMinutes");
      await expect(debugTimeInput).toBeVisible();

      // Change debug log time
      await debugTimeInput.fill("30");

      // Verify value is set
      await expect(debugTimeInput).toHaveValue("30");
    });
  });
});
