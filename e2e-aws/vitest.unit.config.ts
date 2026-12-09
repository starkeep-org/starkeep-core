import { defineConfig } from "vitest/config";
import { unitProject } from "../vitest.shared.js";
import journey from "./vitest.config.js";

/**
 * The unit run (`pnpm test`): the journey's settings, but only the unit test
 * files, under the shared unit setup, and each runs to the end. The journey's
 * `bail: 1` would hide every failure after the first, and unit tests do not
 * build on each other.
 */
export default defineConfig({
  ...journey,
  test: {
    ...journey.test,
    // A project's include adds to the root's, so the root names the files.
    include: ["src/**/*.unit.test.ts"],
    bail: 0,
    projects: [unitProject()],
  },
});
