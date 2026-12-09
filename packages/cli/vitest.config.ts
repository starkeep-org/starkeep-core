import { configDefaults, defineConfig } from "vitest/config";
import { unitProject } from "../../vitest.shared.js";

/**
 * Unit tests run in `test` (tier 1, required in CI). Tests that boot a process
 * or a socket live in `__tests__/integration/` and run in `test:integration`.
 */
export default defineConfig({
  test: {
    testTimeout: 120_000,
    hookTimeout: 180_000,
    projects: [
      // Each project names the setup file, because a root-level one would run
      // before the shared unit setup.
      unitProject({
        setupFiles: ["./__tests__/setup.ts"],
        include: ["__tests__/**/*.test.ts"],
        exclude: [...configDefaults.exclude, "__tests__/integration/**"],
      }),
      {
        extends: true,
        test: {
          name: "integration",
          setupFiles: ["./__tests__/setup.ts"],
          include: ["__tests__/integration/**/*.test.ts"],
          globalSetup: ["./__tests__/integration/global-setup.ts"],
        },
      },
    ],
  },
});
