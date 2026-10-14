import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    setupFiles: "./src/test/setup.ts",
    // e2e/ holds Playwright browser tests against the real stack; not unit tests.
    include: ["src/**/*.test.{ts,tsx}"],
  },
});
