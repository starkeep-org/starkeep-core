/**
 * A failed step's own account of what went wrong: the assertions that failed
 * and the state the step read once they had.
 *
 * Vitest prints a failing assertion to the run's output, and nothing keeps that
 * output. A Photos run on 2026-11-30 failed inside the row-ahead step, and its
 * assertion was lost with its log (#269). A step that leaves state behind
 * therefore writes the record into the run-state folder, under `failures/`,
 * which no run start empties, and prints it too.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach } from "vitest";
import type { TeardownMode } from "./teardown-setting.js";

/**
 * Whether a step failed the run, as an `afterEach` hook sees the step.
 *
 * Vitest turns an expected failure (`it.fails`) into a pass only after the hooks
 * ran, so a hook reads "fail" from a step that failed as expected, and "pass"
 * from one that passed although its marker expects a failure.
 */
export function stepFailedRun(task: {
  readonly fails?: boolean;
  readonly result?: { readonly state: string };
}): boolean {
  const state = task.result?.state;
  return state === (task.fails ? "pass" : "fail");
}

/** What `STARKEEP_AWS_TEARDOWN` asks a passing run to tear down (`teardown-setting.ts`). */
export type TeardownSetting = TeardownMode;

/** The script that tears a passing run's stack down. */
export type TeardownScript = "teardown-bootstrap.sh" | "teardown-cloud-data-server.sh";

/** A suite's run so far, as {@link trackRunOutcome} keeps it. */
export interface RunOutcome {
  /** Whether a step failed the run, or the suite marked the run failed. */
  readonly failed: boolean;
  /** Count the run as failed, as a `beforeAll` does before its own checks. */
  markFailed(): void;
  /** Judge the run by its steps again, once a `beforeAll`'s checks passed. */
  clearFailed(): void;
  /** The teardown script for `setting`, or undefined when the stack stays up. */
  teardownScript(setting: TeardownSetting): TeardownScript | undefined;
}

/**
 * Register the `afterEach` that judges each step with {@link stepFailedRun},
 * and return the run's outcome. Call it in the suite's `describe`, so every
 * cloud suite that tears down decides the same way: a step that fails as its
 * `it.fails` marker expects keeps the run passing (CLOUD-SETUP-372).
 */
export function trackRunOutcome(): RunOutcome {
  let failed = false;
  afterEach((ctx) => {
    if (stepFailedRun(ctx.task)) failed = true;
  });
  return {
    get failed() {
      return failed;
    },
    markFailed: () => {
      failed = true;
    },
    clearFailed: () => {
      failed = false;
    },
    // A setting that names no mode, such as a typo, tears nothing down.
    teardownScript: (setting) => {
      if (failed) return undefined;
      if (setting === "all") return "teardown-bootstrap.sh";
      if (setting === "apps") return "teardown-cloud-data-server.sh";
      return undefined;
    },
  };
}

/** One failed assertion, as vitest hands it to `onTestFailed`. */
export interface FailedAssertion {
  message?: string;
  stack?: string;
}

/** What a failure record holds. */
export interface FailureRecord {
  step: string;
  at: string;
  /** Each failed assertion's message, and the first frame of the harness that raised it. */
  failures: Array<{ message: string; where: string | null }>;
  /** Each probe's answer, or the error that probe met. */
  state: Record<string, unknown>;
}

/**
 * Read every probe, write the record to `<runStateDir>/failures/` and return
 * it with its path and a printable text.
 *
 * A probe that throws records its error and never stops the others: the record
 * describes a stack that just failed, so any read can fail too.
 */
export async function recordStepFailure(options: {
  runStateDir: string;
  step: string;
  errors: ReadonlyArray<FailedAssertion> | undefined;
  probes: Record<string, () => Promise<unknown>>;
  now?: Date;
}): Promise<{ record: FailureRecord; path: string; text: string }> {
  const at = (options.now ?? new Date()).toISOString();
  const state: Record<string, unknown> = {};
  for (const [name, read] of Object.entries(options.probes)) {
    try {
      state[name] = await read();
    } catch (err) {
      state[name] = { probeError: err instanceof Error ? err.message : String(err) };
    }
  }
  const failures = (options.errors ?? []).map((e) => ({
    message: e.message ?? "(no message)",
    where: harnessFrame(e.stack),
  }));
  if (failures.length === 0) failures.push({ message: "(vitest reported no error)", where: null });
  const record: FailureRecord = { step: options.step, at, failures, state };

  const dir = join(options.runStateDir, "failures");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${at.replace(/[:.]/g, "-")}-${slug(options.step)}.json`);
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`);

  const text = [
    `[e2e-aws] step failed: ${options.step}`,
    ...failures.map((f) => `  assertion: ${f.message}${f.where ? `\n    at ${f.where}` : ""}`),
    `  state: ${JSON.stringify(state, null, 2).replace(/\n/g, "\n  ")}`,
    `  record: ${path}`,
  ].join("\n");
  return { record, path, text };
}

/** The first stack frame in the e2e harness's own sources, or the first frame at all. */
function harnessFrame(stack: string | undefined): string | null {
  const frames = (stack ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("at "))
    .map((line) => line.slice(3));
  return frames.find((f) => /e2e-aws\/src\//.test(f)) ?? frames[0] ?? null;
}

function slug(step: string): string {
  return step
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
}
