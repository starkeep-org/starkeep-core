/**
 * The shell service worker's Playwright tests (STA-95): the fixture app built
 * with Vite and `writeShellWorker`, served by `__tests__/shell/server.ts`, in
 * Chromium, Firefox and WebKit, against the browser suite's stand-in cloud.
 *
 * These tests need real navigations, reloads and service workers, which the
 * vitest browser mode's iframe cannot give. `STARKEEP_BROWSERS` picks the
 * engines, as in `vitest.browser.config.ts`. One worker, because the stand-in
 * cloud's session switch is shared by every page.
 */
import { defineConfig } from "@playwright/test";

const engines = ["chromium", "firefox", "webkit"] as const;
type Engine = (typeof engines)[number];
const selected = (process.env["STARKEEP_BROWSERS"] ?? engines.join(","))
  .split(",")
  .map((name) => name.trim())
  .filter((name) => name !== "") as Engine[];

export default defineConfig({
  testDir: "__tests__/shell",
  testMatch: "*.spec.ts",
  outputDir: "node_modules/.cache/shell-test-results",
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  // `pnpm scenario-marks browser` names its report file in PLAYWRIGHT_JSON_OUTPUT_FILE
  // and passes no --reporter, which would replace this list.
  reporter: [
    ["list"],
    ...(process.env["CI"] ? [["github"] as const] : []),
    ...(process.env["PLAYWRIGHT_JSON_OUTPUT_FILE"] ? [["json"] as const] : []),
  ],
  projects: selected.map((browserName) => ({ name: browserName, use: { browserName } })),
});
