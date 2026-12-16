import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CONFIGURED_PREFIX,
  DISPOSABLE_PREFIX,
  runSuiteChild,
  SUITE_CHILD_TEST_TIMEOUT_MS,
} from "../../e2e-aws/src/suite-child-run.js";

/**
 * The custom-domain suite, run for real in a child Vitest process against a
 * simulated target (see `e2e-aws/src/suite-child-run.ts`). The suite runs
 * under a derived prefix, and the refusal judges STARKEEP_AWS_STACK_PREFIX.
 */
const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SUITE = "src/custom-domain.test.ts";
const REFUSAL = "This suite changes a disposable test stack alone.";

describe("the custom-domain suite's refusal of a stack that is not disposable", () => {
  it(
    "the custom-domain suite stops before it changes anything on a stack that is not disposable, and goes on for a disposable one (CLOUD-SETUP-370)",
    async () => {
      const [notTest, configured, disposable] = await Promise.all([
        runSuiteChild({ packageDir: PACKAGE_DIR, file: SUITE, prefix: "starkeep" }),
        runSuiteChild({
          packageDir: PACKAGE_DIR,
          file: SUITE,
          prefix: CONFIGURED_PREFIX,
          configuredIn: "home",
        }),
        runSuiteChild({ packageDir: PACKAGE_DIR, file: SUITE, prefix: DISPOSABLE_PREFIX }),
      ]);

      for (const [result, reason] of [
        [notTest, `starkeep is no test stack: its prefix does not start with "sktest".`],
        [configured, `${CONFIGURED_PREFIX} is the deployment that ${configured.configPath} names.`],
      ] as const) {
        expect(result.requests, result.output).toEqual([]);
        expect(result.stateFolder, result.output).toBe(false);
        expect(result.exitCode, result.output).not.toBe(0);
        expect(result.exitCode, result.output).not.toBeNull();
        expect(result.output).toContain(`${REFUSAL} ${reason}`);
      }

      expect(disposable.output).not.toContain(REFUSAL);
      expect(disposable.requests.length, disposable.output).toBeGreaterThan(0);
    },
    SUITE_CHILD_TEST_TIMEOUT_MS,
  );
});
