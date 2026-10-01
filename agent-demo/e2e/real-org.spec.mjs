// REAL browser acceptance: real UI, backend, Salesforce org, Hosted MCP and Qwen.
// Requires the backend on :8000 with an authorized connection and the UI on :5173.
// Run: npx playwright test --config agent-demo/e2e/playwright.config.mjs
import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

const envFile = path.resolve(import.meta.dirname, "../../agent-backend/.env");
const token = fs.readFileSync(envFile, "utf8").match(/^AGENT_DEV_BEARER_TOKEN=(.+)$/m)?.[1]?.trim();
const shots = path.resolve(import.meta.dirname, "../../test-results/agent-demo");

async function statusText(page) {
  return (await page.getByLabel("Runtime status").innerText()).replace(/\s+/g, " ");
}

async function authorize(page) {
  await page.goto("http://localhost:5173/");
  await page.getByLabel("Development token").fill(token);
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByText("Local backend authorized")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("status-mcp-data")).toContainText("Connected", { timeout: 60_000 });
}

async function ask(page, question) {
  const cards = page.locator("article.agent-message:not(.loading)");
  const before = await cards.count();
  await page.getByLabel("Ask your Salesforce question").fill(question);
  await page.getByLabel("Ask your Salesforce question").press("Enter");
  await expect(cards).toHaveCount(before + 1, { timeout: 180_000 });
  return cards.nth(before);
}

test("the demo answers real Salesforce and general questions with stable status", async ({ page }) => {
  test.skip(!token, "AGENT_DEV_BEARER_TOKEN missing from agent-backend/.env");
  fs.mkdirSync(shots, { recursive: true });
  await page.goto("http://localhost:5173/");
  await page.getByLabel("Development token").fill(token);
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByText("Local backend authorized")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("status-mcp-data")).toContainText("Connected", { timeout: 60_000 });

  const seen = new Set();
  const watch = setInterval(() => {
    statusText(page).then((text) => seen.add(text)).catch(() => {});
  }, 1_000);
  try {
    const fields = await ask(page, "What fields does the Account object have?");
    await expect(fields).toContainText("Verified from your Salesforce org");
    await expect(fields).toContainText("Account Name");
    await expect(fields.locator("code", { hasText: /^Name$/ })).toHaveCount(1);
    await expect(fields).not.toContainText("General answer");

    const accounts = await ask(page, "Show me the first 10 Accounts.");
    await expect(accounts).toContainText("returned by Salesforce");
    await expect(accounts).toContainText("LIMIT 10");
    await expect(accounts).not.toContainText("ranking field");

    const general = await ask(page, "What is Kubernetes?");
    await expect(general).toContainText("General answer · Salesforce not queried");

    // Chat history survives every request.
    await expect(page.locator("article.agent-message:not(.loading)")).toHaveCount(3);
    await page.screenshot({ path: path.join(shots, "real-org-acceptance.png"), fullPage: true });
  } finally {
    clearInterval(watch);
  }
  const observed = [...seen];
  fs.writeFileSync(path.join(shots, "observed-status.json"), JSON.stringify(observed, null, 2));
  for (const text of observed) {
    expect(text, "status must never regress to not ready or unavailable").not.toMatch(/Not ready|Unavailable|Error/);
  }
});

// Changes the connected org: creates one clearly named test Account, cancels an
// update, then deletes the record — every change only through the preview card.
test("record changes need the preview card's Confirm, and Cancel changes nothing", async ({ page }) => {
  test.skip(!token, "AGENT_DEV_BEARER_TOKEN missing from agent-backend/.env");
  fs.mkdirSync(shots, { recursive: true });
  await authorize(page);
  await expect(page.getByTestId("status-mcp-platform")).toContainText("Connected", { timeout: 60_000 });

  const cards = page.locator("article.agent-message:not(.loading)");
  const create = await ask(page, "Create a test Account named AI Agent Demo Test UI.");
  const preview = create.getByLabel("Action preview");
  await expect(preview).toContainText("Create Account");
  await expect(preview).toContainText("AI Agent Demo Test UI");
  await expect(preview).toContainText("WRITE");
  await expect(create).toContainText("Awaiting your confirmation · nothing changed yet");
  await page.screenshot({ path: path.join(shots, "action-preview.png"), fullPage: true });

  let before = await cards.count();
  await preview.getByRole("button", { name: "Create" }).click();
  await expect(cards).toHaveCount(before + 1, { timeout: 180_000 });
  const created = cards.nth(before);
  await expect(created).toContainText("Account created successfully.");
  await expect(created).toContainText(/001[A-Za-z0-9]{15}/);
  await expect(preview).toContainText("Confirmed");
  await expect(preview.getByRole("button")).toHaveCount(0);

  const update = await ask(page, "Update its phone number to 1112223333.");
  const updatePreview = update.getByLabel("Action preview");
  await expect(updatePreview).toContainText("1112223333");
  before = await cards.count();
  await updatePreview.getByRole("button", { name: "Cancel" }).click();
  await expect(cards).toHaveCount(before + 1, { timeout: 60_000 });
  await expect(cards.nth(before)).toContainText("Cancelled · nothing changed");

  const remove = await ask(page, "Delete it.");
  const deletePreview = remove.getByLabel("Action preview");
  await expect(deletePreview).toContainText("DESTRUCTIVE");
  await expect(deletePreview).toContainText("AI Agent Demo Test UI");
  before = await cards.count();
  await deletePreview.getByRole("button", { name: "Delete" }).click();
  await expect(cards).toHaveCount(before + 1, { timeout: 180_000 });
  await expect(cards.nth(before)).toContainText("Account deleted successfully.");
  await page.screenshot({ path: path.join(shots, "action-flow.png"), fullPage: true });
});
