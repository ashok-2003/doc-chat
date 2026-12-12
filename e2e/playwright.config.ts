import { defineConfig } from "@playwright/test";

// Runs against the compose stack (docker compose up -d --build --wait, with AI_PROVIDER=fake) at E2E_BASE_URL.
// With BASE_URL set it runs against that stack instead (a hosted one) and skips the global setup, which clears the
// local Redis through docker compose; use it for the smoke test only: BASE_URL=https://... pnpm e2e smoke
const hostedUrl = process.env.BASE_URL;
export default defineConfig({
  testDir: ".",
  globalSetup: hostedUrl ? undefined : "./global-setup.ts",
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  outputDir: "./test-results",
  use: {
    baseURL: hostedUrl ?? process.env.E2E_BASE_URL ?? "http://localhost:3000",
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
});
