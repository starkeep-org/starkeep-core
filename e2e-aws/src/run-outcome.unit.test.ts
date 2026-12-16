import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The teardown decision of the cloud suites, through the hook path they use.
 *
 * A fixture suite registers `trackRunOutcome()`, holds one step marked as a
 * known failure, and records `teardownScript(STARKEEP_AWS_TEARDOWN)` from its
 * `afterAll`. It runs in a child Vitest process under the journey's own config
 * (`vitest.config.ts`, with its `bail: 1`), because Vitest turns an expected
 * failure into a pass only after the hooks ran. A source check then keeps the
 * suites that tear down on that helper.
 */
const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(PACKAGE_DIR, "..");
const FAILURE_RECORD = join(PACKAGE_DIR, "src", "failure-record.ts");

/** What the fixture's last step does, apart from the step marked as a known failure. */
type Row = {
  readonly teardown?: "apps" | "none";
  readonly markedStepPasses?: boolean;
  readonly unmarkedStepFails?: boolean;
};

const FIXTURE = `import { writeFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { trackRunOutcome } from ${JSON.stringify(FAILURE_RECORD)};

describe("a cloud suite with a step marked as a known failure", () => {
  const outcome = trackRunOutcome();
  afterAll(() => {
    const setting = (process.env.STARKEEP_AWS_TEARDOWN ?? "all") as "all" | "apps" | "none";
    writeFileSync(
      process.env.OUTCOME_FILE!,
      JSON.stringify({ failed: outcome.failed, script: outcome.teardownScript(setting) ?? null }),
    );
  });

  it("a step that passes", () => {});

  // STA-398: a fixture step marked as a known failure, so the run can fail as expected.
  it.fails("a step marked as a known failure", () => {
    // Fails, as its marker expects, unless the row makes it pass.
    expect(process.env.MARKED_STEP_PASSES).toBe("1");
  });

  it("a step that carries no marker", () => {
    expect(process.env.UNMARKED_STEP_FAILS === "1").toBe(false);
  });
});
`;

let dir: string;

beforeAll(() => {
  // Under the package, so the fixture resolves vitest, and outside src/, so
  // the cloud suites' own include never collects it.
  dir = mkdtempSync(join(PACKAGE_DIR, ".run-outcome-"));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "fixture.test.ts"), FIXTURE);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function runFixture(
  row: Row,
  index: number,
): Promise<{ failed: boolean; script: string | null; exitCode: number | null; output: string }> {
  const outcomeFile = join(dir, `outcome-${index}.json`);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(STARKEEP_|AWS_|VITEST)/.test(key)) env[key] = value;
  }
  Object.assign(env, {
    NO_COLOR: "1",
    OUTCOME_FILE: outcomeFile,
    ...(row.teardown ? { STARKEEP_AWS_TEARDOWN: row.teardown } : {}),
    ...(row.markedStepPasses ? { MARKED_STEP_PASSES: "1" } : {}),
    ...(row.unmarkedStepFails ? { UNMARKED_STEP_FAILS: "1" } : {}),
  });
  const require = createRequire(join(PACKAGE_DIR, "package.json"));
  const vitest = join(dirname(require.resolve("vitest/package.json")), "vitest.mjs");
  const child = spawn(
    process.execPath,
    [vitest, "run", "--config", join(PACKAGE_DIR, "vitest.config.ts"), "--root", dir],
    { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const exitCode = await new Promise<number | null>((done) => child.on("close", done));
  if (!existsSync(outcomeFile)) throw new Error(`The fixture recorded no outcome:\n${output}`);
  const outcome = JSON.parse(readFileSync(outcomeFile, "utf-8")) as {
    failed: boolean;
    script: string | null;
  };
  return { ...outcome, exitCode, output };
}

describe("the teardown decision of a cloud suite with a known failure", () => {
  it("a run whose only failures are expected tears down as the teardown setting says (CLOUD-SETUP-372)", async () => {
    const rows: Array<{ row: Row; script: string | null; failed: boolean }> = [
      { row: {}, script: "teardown-bootstrap.sh", failed: false },
      { row: { teardown: "apps" }, script: "teardown-cloud-data-server.sh", failed: false },
      { row: { teardown: "none" }, script: null, failed: false },
      { row: { markedStepPasses: true }, script: null, failed: true },
      { row: { unmarkedStepFails: true }, script: null, failed: true },
    ];
    const results = await Promise.all(rows.map(({ row }, i) => runFixture(row, i)));
    rows.forEach(({ row, script, failed }, i) => {
      const result = results[i]!;
      const label = `${JSON.stringify(row)}:\n${result.output}`;
      expect(result.script, label).toBe(script);
      expect(result.failed, label).toBe(failed);
      expect(result.exitCode === 0, label).toBe(!failed);
    });
  });

  it("every cloud suite that tears down judges its steps with trackRunOutcome (CLOUD-SETUP-372)", () => {
    for (const file of [
      "e2e-aws/src/journey.ts",
      "e2e-aws/src/common-data-upgrade.test.ts",
      "e2e-aws-custom-domain/src/custom-domain.test.ts",
    ]) {
      const source = readFileSync(join(REPO_ROOT, file), "utf-8");
      expect(source, file).toMatch(/\btrackRunOutcome\(\)/);
      // A suite's own judgement of a step would read the hook-time state, which
      // counts an expected failure as a failure.
      expect(source, file).not.toMatch(/task\.result\??\.state/);
      expect(source, file).not.toMatch(/\banyFailed\b/);
    }
  });
});
