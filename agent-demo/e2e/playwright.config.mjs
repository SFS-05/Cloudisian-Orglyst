// Browser acceptance for the standalone agent demo against the REAL local stack.
// Separate from the repository's extension e2e config, which loads the addon.
import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.mjs",
  timeout: 10 * 60 * 1000,
  workers: 1,
  reporter: [["list"]],
  outputDir: "../../test-results/agent-demo/artifacts",
  use: { ...devices["Desktop Chrome"], viewport: { width: 1600, height: 1000 }, trace: "retain-on-failure" },
});
