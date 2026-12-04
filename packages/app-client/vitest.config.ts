import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The offline copy's browser tests run under vitest.browser.config.ts.
    exclude: ["**/node_modules/**", "**/dist/**", "__tests__/browser/**"],
  },
});
