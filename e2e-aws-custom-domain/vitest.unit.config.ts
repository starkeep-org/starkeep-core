import { defineConfig } from "vitest/config";
import { unitProject } from "../vitest.shared.js";

/**
 * The unit run (`pnpm test`): only the unit test files, under the shared unit
 * setup. The live suite's serial settings in vitest.config.ts stay out of it.
 */
export default defineConfig({
  test: { projects: [unitProject({ include: ["src/**/*.unit.test.ts"] })] },
});
