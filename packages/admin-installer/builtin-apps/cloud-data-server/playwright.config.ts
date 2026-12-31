/**
 * The page of a public link in Chromium, Firefox and WebKit, whose rules for a
 * page's scripts differ. `STARKEEP_BROWSERS` picks the engines, as in
 * app-client's `vitest.browser.config.ts`.
 */
import { defineConfig } from "@playwright/test";

const engines = ["chromium", "firefox", "webkit"] as const;
type Engine = (typeof engines)[number];
const selected = (process.env["STARKEEP_BROWSERS"] ?? engines.join(","))
  .split(",")
  .map((name) => name.trim())
  .filter((name) => name !== "") as Engine[];

export default defineConfig({
  testDir: "__tests__/browser",
  outputDir: "node_modules/.cache/browser-test-results",
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  reporter: [["list"], ...(process.env["CI"] ? [["github"] as const] : [])],
  projects: selected.map((browserName) => ({ name: browserName, use: { browserName } })),
});
