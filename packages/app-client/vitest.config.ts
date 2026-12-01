import { configDefaults, defineConfig } from "vitest/config";
import { unitProject } from "../../vitest.shared.js";

export default defineConfig({
  test: {
    projects: [
      // The offline copy's browser tests run under vitest.browser.config.ts.
      unitProject({ exclude: [...configDefaults.exclude, "__tests__/browser/**"] }),
    ],
  },
});
