/**
 * The browser test project: the package's own suites on the SQLite
 * WebAssembly build, in Chromium, Firefox and WebKit, plus the OPFS worker
 * tests.
 *
 * The suites import `node:sqlite` and the Node driver. The plugin below swaps
 * both for shims over the WebAssembly driver, so the test files run unchanged.
 *
 * `STARKEEP_BROWSERS` picks the engines, as a comma-separated list. It defaults
 * to all three.
 */

import { fileURLToPath } from "node:url";
import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

const engines = ["chromium", "firefox", "webkit"] as const;
type Engine = (typeof engines)[number];

const selected = (process.env["STARKEEP_BROWSERS"] ?? engines.join(","))
  .split(",")
  .map((name) => name.trim())
  .filter((name) => name !== "");
for (const name of selected) {
  if (!(engines as readonly string[]).includes(name)) {
    throw new Error(`STARKEEP_BROWSERS names an unknown engine: ${name}`);
  }
}

function instance(browser: Engine) {
  // Playwright's ephemeral WebKit context refuses IndexedDB and OPFS with
  // `UnknownError`, so WebKit runs in a persistent profile. A persistent
  // profile needs the files to run one at a time; see `fileParallelism`.
  if (browser === "webkit") {
    return {
      browser,
      provider: playwright({
        persistentContext: here("./node_modules/.cache/browser-test-profiles/webkit"),
      }),
    };
  }
  return { browser };
}

export default defineConfig({
  plugins: [
    {
      name: "swap-node-sqlite",
      enforce: "pre",
      resolveId(id, importer) {
        if (id === "node:sqlite") return here("./__tests__/browser/node-sqlite-shim.ts");
        if (id.endsWith("/node-driver.js") && importer?.startsWith(here("./__tests__/"))) {
          return here("./__tests__/browser/node-driver-shim.ts");
        }
        return null;
      },
    },
  ],
  // Vite's dependency optimizer would move the module away from its
  // `sqlite3.wasm`, which it loads by a URL relative to itself.
  optimizeDeps: { exclude: ["@sqlite.org/sqlite-wasm"] },
  worker: { format: "es" },
  test: {
    include: ["__tests__/**/*.test.ts"],
    // Tests that write files, which the browser has no system for.
    exclude: ["**/node_modules/**", "__tests__/**/*.node.test.ts"],
    setupFiles: [here("./__tests__/browser/setup.ts")],
    testTimeout: 60_000,
    // WebKit's persistent profile is ignored when files run in parallel.
    fileParallelism: false,
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: selected.map((name) => instance(name as Engine)),
    },
  },
});
