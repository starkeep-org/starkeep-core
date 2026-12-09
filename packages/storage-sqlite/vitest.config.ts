import { configDefaults, defineConfig } from "vitest/config";
import { unitProject } from "../../vitest.shared.js";

export default defineConfig({
  test: {
    projects: [
      unitProject({
        // The browser test project's own files; see vitest.browser.config.ts.
        exclude: [...configDefaults.exclude, "__tests__/browser/**"],
      }),
    ],
  },
});
