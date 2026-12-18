import { defineConfig, devices } from "@playwright/test";

const port = process.env.PORT ?? "4396";
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  expect: { timeout: 5_000 },
  fullyParallel: true,
  outputDir: "test-results",
  projects: [
    { name: "desktop-chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "mobile-chromium", use: { ...devices["Pixel 7"] } },
  ],
  reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report" }]],
  testDir: "tests",
  use: {
    baseURL,
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  webServer: {
    command: "node scripts/serve-static.mjs",
    env: { PORT: port },
    // Other local projects use nearby ports; never test whatever else happens to be listening.
    reuseExistingServer: false,
    timeout: 120_000,
    url: baseURL,
  },
  workers: 2,
});
