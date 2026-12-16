import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  recordStepFailure,
  stepFailedRun,
  trackRunOutcome,
  type FailedAssertion,
} from "./failure-record.js";

/** A real failed assertion, thrown and caught here, as vitest hands it to `onTestFailed`. */
function failedAssertion(): FailedAssertion {
  try {
    expect(3, "files still owed once the walk passed every row").toBe(0);
  } catch (err) {
    return { message: (err as Error).message, stack: (err as Error).stack };
  }
  throw new Error("the assertion passed");
}

describe("recordStepFailure", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "e2e-aws-failure-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("names the failed assertion, where it failed and the state the step read", async () => {
    const { record, path, text } = await recordStepFailure({
      runStateDir: dir,
      step: "a row reaches the cloud ahead of its file",
      errors: [failedAssertion()],
      probes: {
        cloudCoverage: async () => ({ bytes: { "test-node": "01a2:0000:test-node" } }),
      },
      now: new Date("2026-12-08T01:02:03.456Z"),
    });

    expect(record.failures).toHaveLength(1);
    expect(record.failures[0]!.message).toContain(
      "files still owed once the walk passed every row",
    );
    expect(record.failures[0]!.message).toContain("expected 3 to be +0");
    expect(record.failures[0]!.where).toMatch(/e2e-aws\/src\/failure-record\.unit\.test\.ts:\d+/);
    expect(record.state).toEqual({
      cloudCoverage: { bytes: { "test-node": "01a2:0000:test-node" } },
    });

    expect(text).toContain("files still owed once the walk passed every row");
    expect(text).toContain("01a2:0000:test-node");
    expect(text).toContain(path);
  });

  it("keeps the record under failures/ in the run-state folder, which no run start empties", async () => {
    const { path, record } = await recordStepFailure({
      runStateDir: dir,
      step: "a row reaches the cloud ahead of its file",
      errors: [failedAssertion()],
      probes: {},
      now: new Date("2026-12-08T01:02:03.456Z"),
    });

    expect(readdirSync(join(dir, "failures"))).toEqual([
      "2026-12-08T01-02-03-456Z-a-row-reaches-the-cloud-ahead-of-its-file.json",
    ]);
    expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual(record);
  });

  it("records a probe's error and still reads the other probes", async () => {
    const { record } = await recordStepFailure({
      runStateDir: dir,
      step: "step",
      errors: [failedAssertion()],
      probes: {
        broken: async () => {
          throw new Error("the cloud answered 503");
        },
        inS3: async () => ({ abc: false }),
      },
    });

    expect(record.state).toEqual({
      broken: { probeError: "the cloud answered 503" },
      inS3: { abc: false },
    });
  });

  it("says so when vitest hands over no error", async () => {
    const { record } = await recordStepFailure({
      runStateDir: dir,
      step: "step",
      errors: undefined,
      probes: {},
    });

    expect(record.failures).toEqual([{ message: "(vitest reported no error)", where: null }]);
  });
});

describe("stepFailedRun", () => {
  const seen: Record<string, boolean> = {};
  afterEach((ctx) => {
    seen[ctx.task.name] = stepFailedRun(ctx.task);
  });

  // STA-398: a fixture that fails on purpose, as a step marked as a known failure does.
  it.fails("a step that fails as expected", () => {
    expect(1).toBe(2);
  });

  it("a step that passes", () => {});

  it("counts neither of them as a failure of the run", () => {
    expect(seen).toEqual({
      "a step that fails as expected": false,
      "a step that passes": false,
    });
  });

  it("counts a plain failure, and an expected failure that passed", () => {
    expect(stepFailedRun({ result: { state: "fail" } })).toBe(true);
    expect(stepFailedRun({ fails: true, result: { state: "pass" } })).toBe(true);
    expect(stepFailedRun({ result: { state: "skip" } })).toBe(false);
  });
});

describe("trackRunOutcome", () => {
  const outcome = trackRunOutcome();

  it("tears down as the setting says while no step failed", () => {
    expect(outcome.failed).toBe(false);
    expect(outcome.teardownScript("all")).toBe("teardown-bootstrap.sh");
    expect(outcome.teardownScript("apps")).toBe("teardown-cloud-data-server.sh");
    expect(outcome.teardownScript("none")).toBeUndefined();
    expect(outcome.teardownScript("nonee" as "none")).toBeUndefined();
  });

  it("tears nothing down once the run is marked failed, until it is cleared", () => {
    outcome.markFailed();
    expect(outcome.failed).toBe(true);
    for (const setting of ["all", "apps", "none"] as const)
      expect(outcome.teardownScript(setting)).toBeUndefined();

    outcome.clearFailed();
    expect(outcome.teardownScript("all")).toBe("teardown-bootstrap.sh");
  });
});
