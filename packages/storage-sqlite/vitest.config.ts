import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The browser test project's own files; see vitest.browser.config.ts.
    exclude: [...configDefaults.exclude, "__tests__/browser/**"],
  },
});
