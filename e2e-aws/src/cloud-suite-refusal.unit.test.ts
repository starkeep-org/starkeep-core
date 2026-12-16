import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CONFIGURED_PREFIX,
  DISPOSABLE_PREFIX,
  runSuiteChild,
  SUITE_CHILD_TEST_TIMEOUT_MS,
  type SuiteChildResult,
  type SuiteChildRun,
} from "./suite-child-run.js";

/**
 * Each cloud suite of this package, run for real in a child Vitest process
 * against a simulated target. A refused run must stop before its first AWS
 * call and before it writes the prefix's run state; a disposable target must
 * reach its first AWS call. A suite that drops the refusal, or makes it after
 * its run lock, fails here.
 */
const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REFUSAL = "This suite changes a disposable test stack alone.";
const NO_TEST_STACK = `starkeep is no test stack: its prefix does not start with "sktest".`;

const SUITES = {
  journey: "src/journey.test.ts",
  vault: "src/vault-rotation.test.ts",
  upgrade: "src/common-data-upgrade.test.ts",
  fullDatabase: "src/full-database.test.ts",
} as const;

function run(file: string, rest: Omit<SuiteChildRun, "packageDir" | "file">) {
  return runSuiteChild({ packageDir: PACKAGE_DIR, file, ...rest });
}

/** What a refused run must show: a failure, the message, no AWS call and no run state. */
function expectRefused(result: SuiteChildResult, reason: string, label: string): void {
  const context = `${label}:\n${result.output}`;
  expect(result.requests, context).toEqual([]);
  expect(result.stateFolder, context).toBe(false);
  expect(result.exitCode, context).not.toBe(0);
  expect(result.exitCode, context).not.toBeNull();
  expect(result.output, context).toContain(`${REFUSAL} ${reason}`);
}

describe("the refusal of a stack that is not disposable, in each cloud suite", () => {
  it(
    "a cloud suite pointed at a stack that is not disposable stops before it changes anything (CLOUD-SETUP-370)",
    async () => {
      const rows = [
        { label: "journey, starkeep", file: SUITES.journey, prefix: "starkeep" },
        {
          label: "journey, the prefix ~/.starkeep/config.json names",
          file: SUITES.journey,
          prefix: CONFIGURED_PREFIX,
          configuredIn: "home" as const,
        },
        {
          label: "journey, the prefix the STARKEEP_DIR configuration names",
          file: SUITES.journey,
          prefix: CONFIGURED_PREFIX,
          configuredIn: "starkeep-dir" as const,
        },
        { label: "vault rotation, starkeep", file: SUITES.vault, prefix: "starkeep" },
        { label: "upgrade from release 1, starkeep", file: SUITES.upgrade, prefix: "starkeep" },
        { label: "full database, starkeep", file: SUITES.fullDatabase, prefix: "starkeep" },
      ];
      const results = await Promise.all(rows.map(({ label: _, file, ...rest }) => run(file, rest)));
      rows.forEach((row, i) => {
        const result = results[i]!;
        const reason = row.configuredIn
          ? `${CONFIGURED_PREFIX} is the deployment that ${result.configPath} names.`
          : NO_TEST_STACK;
        expectRefused(result, reason, row.label);
      });
    },
    SUITE_CHILD_TEST_TIMEOUT_MS,
  );

  it(
    "a cloud suite pointed at a disposable test stack goes on to its first step (CLOUD-SETUP-370)",
    async () => {
      const files = Object.values(SUITES);
      const results = await Promise.all(
        files.map((file) => run(file, { prefix: DISPOSABLE_PREFIX })),
      );
      files.forEach((file, i) => {
        const result = results[i]!;
        expect(result.output, `${file}:\n${result.output}`).not.toContain(REFUSAL);
        expect(result.requests.length, `${file}:\n${result.output}`).toBeGreaterThan(0);
      });
    },
    SUITE_CHILD_TEST_TIMEOUT_MS,
  );

  it(
    "a refused run tears nothing down whatever STARKEEP_AWS_TEARDOWN says",
    async () => {
      const settings = [undefined, "apps", "none"] as const;
      const results = await Promise.all(
        settings.map((teardown) =>
          run(SUITES.journey, {
            prefix: "starkeep",
            ...(teardown ? { env: { STARKEEP_AWS_TEARDOWN: teardown } } : {}),
          }),
        ),
      );
      settings.forEach((teardown, i) => {
        const result = results[i]!;
        const label = `STARKEEP_AWS_TEARDOWN=${teardown ?? "(unset)"}`;
        expectRefused(result, NO_TEST_STACK, label);
        expect(result.output, label).not.toMatch(/teardown-(bootstrap|cloud-data-server)\.sh/);
      });
    },
    SUITE_CHILD_TEST_TIMEOUT_MS,
  );
});
