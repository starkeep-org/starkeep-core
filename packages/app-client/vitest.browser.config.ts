/**
 * The offline copy's browser tests (STA-95): the real worker on the SQLite
 * WebAssembly build and the origin-private file system, in Chromium, Firefox
 * and WebKit, against the testkit's fake cloud (`__tests__/browser/global-setup.ts`).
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
  .filter((name) => name !== "") as Engine[];

// The stand-in cloud's port, picked here because the dev server's proxy needs
// it before the global setup runs.
process.env["STARKEEP_BROWSER_CLOUD_PORT"] ??= String(42000 + (process.pid % 3000));
const cloud = `http://127.0.0.1:${process.env["STARKEEP_BROWSER_CLOUD_PORT"]}`;

function instance(browser: Engine) {
  // Playwright's ephemeral WebKit context refuses IndexedDB and OPFS.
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
  server: { proxy: { "/apps": cloud, "/__stand-in-cloud": cloud } },
  optimizeDeps: {
    // The tests name the worker by URL, which Vite's dependency scan does not
    // follow. Without this entry, a run with a cold cache finds the worker's
    // dependencies only when the first worker starts, and reloads the tests.
    entries: ["src/browser/worker.ts"],
    exclude: ["@sqlite.org/sqlite-wasm"],
  },
  resolve: {
    // The page's functions for shared entries hold no key, as in the build (`tsup.config.ts`).
    alias: [{ find: /^\.\/signed-ask$/, replacement: here("./src/browser/signed-ask.ts") }],
  },
  worker: { format: "es" },
  test: {
    include: ["__tests__/browser/**/*.test.ts"],
    globalSetup: [here("./__tests__/browser/global-setup.ts")],
    testTimeout: 60_000,
    fileParallelism: false,
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: selected.map(instance),
    },
  },
});
