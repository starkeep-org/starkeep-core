import { configDefaults, defineConfig } from "vitest/config";
import { unitProject } from "../../vitest.shared.js";

/**
 * Unit tests, and one integration suite that boots a database engine. The
 * daemon and run tests that boot processes stay in admin-web's integration
 * suite, which drives this package through its routes.
 */
export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    projects: [
      unitProject({
        include: ["__tests__/**/*.test.ts"],
        exclude: [...configDefaults.exclude, "__tests__/integration/**"],
      }),
      {
        extends: true,
        test: { name: "integration", include: ["__tests__/integration/**/*.test.ts"] },
      },
    ],
  },
});
