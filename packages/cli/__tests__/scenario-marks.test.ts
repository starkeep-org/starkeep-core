/**
 * scripts/scenario-marks.mjs, which writes the scenarios' result marks from
 * Vitest and Playwright JSON reports by the rules in scenarios/README.md.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const CHECKOUT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const SCRIPT = join(CHECKOUT, "scripts", "scenario-marks.mjs");

let root: string;

function today(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function writeScenarios(body: string): void {
  writeFileSync(join(root, "scenarios", "area.md"), `# Area\n\n${body}`);
}

function scenario(id: string, tests: string[], result = "not run yet"): string {
  const lines = tests.map((t) => `  # Test: ${t}`).join("\n");
  return [
    "```gherkin",
    `Scenario: [AREA-${id}] A member sees the outcome`,
    "  # Intent: confirmed",
    lines,
    `  # Result: ${result}`,
    "  Given a member",
    "  When the member acts",
    "  Then the member sees the outcome",
    "```",
    "",
  ].join("\n");
}

type Result = {
  file: string;
  titles: string[];
  status: "passed" | "failed" | "skipped";
  message?: string;
  location?: { line: number; column: number };
  meta?: Record<string, unknown>;
};

function vitestReport(name: string, results: Result[]): string {
  const byFile = new Map<string, Result[]>();
  for (const r of results) byFile.set(r.file, [...(byFile.get(r.file) ?? []), r]);
  const report = {
    testResults: [...byFile].map(([file, rs]) => ({
      name: join(root, file),
      assertionResults: rs.map((r) => ({
        ancestorTitles: r.titles.slice(0, -1),
        title: r.titles[r.titles.length - 1],
        status: r.status,
        failureMessages: r.message ? [r.message] : [],
        ...(r.location ? { location: r.location } : {}),
        ...(r.meta ? { meta: r.meta } : {}),
      })),
    })),
  };
  const path = join(root, `${name}.json`);
  writeFileSync(path, JSON.stringify(report));
  return path;
}

// Runs the tool on saved reports and expects the exit status `status`.
function marksExit(
  status: number,
  tier: string,
  reports: string[],
  commit: string,
  ...extra: string[]
) {
  const result = spawnSync(
    process.execPath,
    [
      SCRIPT,
      tier,
      "--root",
      root,
      "--commit",
      commit,
      ...(reports.length ? ["--reports", ...reports] : []),
      // A row from saved reports names the command that wrote them.
      ...(extra.includes("--command") ? [] : ["--command", "vitest run"]),
      ...extra,
    ],
    { encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(status);
  return result.stdout;
}

const marks = (tier: string, reports: string[], commit: string, ...extra: string[]) =>
  marksExit(0, tier, reports, commit, ...extra);

const area = () => readFileSync(join(root, "scenarios", "area.md"), "utf8");
const runLog = () => readFileSync(join(root, "scenarios", "run-log.md"), "utf8");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scenario-marks-"));
  mkdirSync(join(root, "scenarios"));
  writeFileSync(
    join(root, "scenarios", "run-log.md"),
    "# Run log\n\n| Date | Commit | Tier | Command | Conclusive | Result |\n| --- | --- | --- | --- | --- | --- |\n",
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("scenario-marks", () => {
  it("marks a scenario passing with the run's date, tier and commit, and logs the run", () => {
    writeScenarios(scenario("001", ['pkg/a.test.ts › "group > works"']));
    const report = vitestReport("unit", [
      { file: "pkg/a.test.ts", titles: ["group", "works"], status: "passed" },
    ]);
    marks("unit", [report], "abc1234");
    expect(area()).toContain(`# Result: passing since ${today()} (unit, abc1234)`);
    expect(runLog()).toContain(`| ${today()} | abc1234 | unit |`);
    expect(runLog()).toContain("| yes | 1/0/0 |");
  });

  it("leaves the mark alone when a later run shows the same state", () => {
    writeScenarios(
      scenario("001", ['pkg/a.test.ts › "works"'], "passing since 2026-01-02 (unit, 1111111)"),
    );
    const report = vitestReport("unit", [
      { file: "pkg/a.test.ts", titles: ["works"], status: "passed" },
    ]);
    marks("unit", [report], "2222222");
    expect(area()).toContain("# Result: passing since 2026-01-02 (unit, 1111111)");
  });

  it("marks a scenario failing, naming the failing test by its position and the first line of the failure", () => {
    writeScenarios(
      scenario(
        "001",
        ['pkg/a.test.ts › "first"', 'pkg/a.test.ts › "second"'],
        "passing since 2026-01-02 (unit, 1111111)",
      ),
    );
    const report = vitestReport("unit", [
      { file: "pkg/a.test.ts", titles: ["first"], status: "passed" },
      {
        file: "pkg/a.test.ts",
        titles: ["second"],
        status: "failed",
        message: "AssertionError: expected 1 to be 2\n    at stack",
      },
    ]);
    marksExit(1, "unit", [report], "abc1234");
    expect(area()).toContain(
      `# Result: failing since ${today()} (unit, abc1234): test 2 fails: AssertionError: expected 1 to be 2`,
    );
  });

  it("keeps a scenario not run yet until every tier it cites has run, then marks it from all of them", () => {
    writeScenarios(
      scenario("001", [
        'pkg/a.test.ts › "unit part"',
        'e2e-aws/src/journey.test.ts › "journey > cloud part"',
      ]),
    );
    marks(
      "unit",
      [vitestReport("unit", [{ file: "pkg/a.test.ts", titles: ["unit part"], status: "passed" }])],
      "abc1234",
    );
    expect(area()).toContain("# Result: not run yet");
    marks(
      "aws",
      [
        vitestReport("aws", [
          {
            file: "e2e-aws/src/journey.test.ts",
            titles: ["journey", "cloud part"],
            status: "passed",
          },
        ]),
      ],
      "def5678",
    );
    expect(area()).toContain(`# Result: passing since ${today()} (aws, def5678)`);
  });

  it("keeps a failure from another tier when this tier's tests pass", () => {
    writeScenarios(
      scenario("001", [
        'pkg/a.test.ts › "unit part"',
        'e2e-aws/src/journey.test.ts › "journey > cloud part"',
      ]),
    );
    marksExit(
      1,
      "aws",
      [
        vitestReport("aws", [
          {
            file: "e2e-aws/src/journey.test.ts",
            titles: ["journey", "cloud part"],
            status: "failed",
            message: "timeout",
          },
        ]),
      ],
      "abc1234",
    );
    marks(
      "unit",
      [vitestReport("unit", [{ file: "pkg/a.test.ts", titles: ["unit part"], status: "passed" }])],
      "def5678",
    );
    expect(area()).toContain(
      `# Result: failing since ${today()} (aws, abc1234): test 2 fails: timeout`,
    );
  });

  it("stores only cited tests, and leaves a stored state alone while the test's state holds", () => {
    writeScenarios(scenario("001", ['pkg/a.test.ts › "works"']));
    const states = () =>
      JSON.parse(readFileSync(join(root, "scenarios", "test-states.json"), "utf8"));
    marks(
      "unit",
      [
        vitestReport("unit", [
          { file: "pkg/a.test.ts", titles: ["works"], status: "passed" },
          { file: "pkg/a.test.ts", titles: ["uncited"], status: "passed" },
        ]),
      ],
      "abc1234",
    );
    expect(Object.keys(states())).toEqual(["pkg/a.test.ts › works"]);
    marks(
      "unit",
      [vitestReport("unit", [{ file: "pkg/a.test.ts", titles: ["works"], status: "passed" }])],
      "def5678",
    );
    expect(states()["pkg/a.test.ts › works"].commit).toBe("abc1234");
  });

  it("adds a missing result line under each scenario's tests, in the right place", () => {
    const strip = (text: string) => text.replace(/\n {2}# Result: not run yet/, "");
    writeScenarios(
      strip(scenario("001", ['pkg/a.test.ts › "one"'])) +
        "\n" +
        strip(scenario("002", ['pkg/a.test.ts › "two"'])),
    );
    marksExit(
      1,
      "unit",
      [
        vitestReport("unit", [
          { file: "pkg/a.test.ts", titles: ["one"], status: "passed" },
          { file: "pkg/a.test.ts", titles: ["two"], status: "failed", message: "broken" },
        ]),
      ],
      "abc1234",
    );
    const text = area();
    expect(text).toContain(
      `# Test: pkg/a.test.ts › "one"\n  # Result: passing since ${today()} (unit, abc1234)`,
    );
    expect(text).toContain(
      `# Test: pkg/a.test.ts › "two"\n  # Result: failing since ${today()} (unit, abc1234): test 1 fails: broken`,
    );
  });

  it("changes nothing for a skipped test", () => {
    writeScenarios(scenario("001", ['pkg/a.test.ts › "works"']));
    marks(
      "unit",
      [vitestReport("unit", [{ file: "pkg/a.test.ts", titles: ["works"], status: "skipped" }])],
      "abc1234",
    );
    expect(area()).toContain("# Result: not run yet");
  });

  it("lists a test line whose file ran but whose test did not", () => {
    writeScenarios(scenario("001", ['pkg/a.test.ts › "renamed long ago"']));
    const out = marks(
      "unit",
      [vitestReport("unit", [{ file: "pkg/a.test.ts", titles: ["works"], status: "passed" }])],
      "abc1234",
    );
    expect(out).toContain("[AREA-001] no result for pkg/a.test.ts › renamed long ago");
  });

  it("logs an inconclusive run and changes no mark", () => {
    writeScenarios(scenario("001", ['pkg/a.test.ts › "works"']));
    marks("unit", [], "abc1234", "--inconclusive", "the database timed out under load");
    expect(area()).toContain("# Result: not run yet");
    expect(runLog()).toContain("| no: the database timed out under load |");
  });

  it("reads a Playwright report, naming tests by their describe titles", () => {
    writeScenarios(scenario("001", ['e2e/tests/flow.spec.ts › "sign-in › signs in"']));
    const report = {
      config: { rootDir: join(root, "e2e", "tests") },
      suites: [
        {
          title: "flow.spec.ts",
          file: "flow.spec.ts",
          specs: [],
          suites: [
            {
              title: "sign-in",
              file: "flow.spec.ts",
              specs: [
                {
                  title: "signs in",
                  file: "flow.spec.ts",
                  tests: [{ status: "expected", results: [] }],
                },
              ],
            },
          ],
        },
      ],
    };
    const path = join(root, "e2e.json");
    writeFileSync(path, JSON.stringify(report));
    marks("e2e", [path], "abc1234");
    expect(area()).toContain(`# Result: passing since ${today()} (e2e, abc1234)`);
  });
});

// ---------- runs, run records and logged commands (STA-323) ----------

const git = (...args: string[]) => {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

function initRepo(): void {
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(root, ".gitignore"), ".scenario-reports/\nbin/\n*.json.canned\ncalls.jsonl\n");
  git("add", ".");
  git("commit", "-q", "-m", "base");
}

// A stand-in for pnpm: records each call, and writes a canned report where the tool asks
// for one, as Vitest (--outputFile.json) or Playwright (PLAYWRIGHT_JSON_OUTPUT_FILE) would.
const FAKE_PNPM = `#!/usr/bin/env node
const { appendFileSync, copyFileSync, mkdirSync } = require("node:fs");
const { dirname, isAbsolute, join } = require("node:path");
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_PNPM_LOG, JSON.stringify({
  args,
  playwrightOutput: process.env.PLAYWRIGHT_JSON_OUTPUT_FILE ?? null,
}) + "\\n");
if (args.includes("build")) process.exit(Number(process.env.FAKE_BUILD_STATUS ?? "0"));
// A runner that runs until a signal stops it, and names its process in FAKE_PNPM_SLEEP.
if (process.env.FAKE_PNPM_SLEEP) {
  if (process.env.FAKE_PNPM_IGNORE_SIGNALS)
    for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => {});
  // A runner's own child, such as a test worker, that ignores every signal it can.
  if (process.env.FAKE_PNPM_GRANDCHILD) {
    const worker = require("node:child_process").spawn(
      process.execPath,
      ["-e", 'for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => {}); setTimeout(() => {}, 60000);'],
      { stdio: "ignore" },
    );
    require("node:fs").writeFileSync(process.env.FAKE_PNPM_GRANDCHILD, String(worker.pid));
  }
  require("node:fs").writeFileSync(process.env.FAKE_PNPM_SLEEP, String(process.pid));
  setTimeout(() => process.exit(0), 60000);
  return;
}
const out = args.find((a) => a.startsWith("--outputFile.json="));
let target = null;
let source = null;
if (out) {
  const p = out.slice("--outputFile.json=".length);
  target = isAbsolute(p) ? p : join(process.env.FAKE_PACKAGE_DIR, p);
  source = process.env.FAKE_VITEST_REPORT;
} else if (process.env.PLAYWRIGHT_JSON_OUTPUT_FILE) {
  target = process.env.PLAYWRIGHT_JSON_OUTPUT_FILE;
  source = process.env.FAKE_PLAYWRIGHT_REPORT;
}
if (target && source) {
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
}
// The status file that the tool's Vitest reporter writes beside the report.
if (out && process.env.FAKE_VITEST_RUN_STATUS) {
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(process.env.FAKE_VITEST_RUN_STATUS, target + ".status.json");
}
if (process.env.FAKE_PNPM_SIGNAL) process.kill(process.pid, process.env.FAKE_PNPM_SIGNAL);
process.exit(Number((out && process.env.FAKE_VITEST_STATUS) || process.env.FAKE_PNPM_STATUS || "0"));
`;

function fakeEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(join(root, "bin", "pnpm"), FAKE_PNPM);
  chmodSync(join(root, "bin", "pnpm"), 0o755);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${join(root, "bin")}:${process.env.PATH}`,
    FAKE_PNPM_LOG: join(root, "calls.jsonl"),
    FAKE_PACKAGE_DIR: join(root, "pkg"),
    ...extra,
  };
  for (const key of Object.keys(env))
    if (
      key.startsWith("STARKEEP_AWS_") ||
      key === "VITEST_MAX_WORKERS" ||
      key === "STARKEEP_ENV_DIR" ||
      key === "STARKEEP_BROWSERS"
    )
      delete env[key];
  return { ...env, ...extra };
}

function canned(name: string, results: Result[]): string {
  const path = vitestReport(name, results);
  const target = `${path}.canned`;
  copyFileSync(path, target);
  rmSync(path);
  return target;
}

function tool(args: string[], env: NodeJS.ProcessEnv = fakeEnv()) {
  return spawnSync(process.execPath, [SCRIPT, "--root", root, ...args], {
    cwd: root,
    env,
    encoding: "utf8",
  });
}

const calls = (): { args: string[]; playwrightOutput: string | null }[] =>
  existsSync(join(root, "calls.jsonl"))
    ? readFileSync(join(root, "calls.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))
    : [];
const lastRow = () => runLog().trim().split("\n").pop() ?? "";

describe("scenario-marks logs the command that ran", () => {
  beforeEach(() => {
    writeScenarios(scenario("001", ['pkg/a.test.ts › "works"']));
    initRepo();
  });

  const passing = () =>
    canned("unit", [{ file: "pkg/a.test.ts", titles: ["works"], status: "passed" }]);

  it("logs a plain full-tier run under the tier's command, as before", () => {
    const result = tool(["unit"], fakeEnv({ FAKE_VITEST_REPORT: passing() }));
    expect(result.status, result.stderr).toBe(0);
    const head = git("rev-parse", "--short", "HEAD");
    expect(lastRow()).toBe(
      `| ${today()} | ${head} | unit | \`pnpm turbo run test --continue --concurrency=2\` | yes | 1/0/0 |`,
    );
    expect(area()).toContain(`# Result: passing since ${today()} (unit, ${head})`);
  });

  it("runs and logs a package filter, a worker limit and runner arguments", () => {
    const result = tool(
      [
        "unit",
        "--filter",
        "@starkeep/cli",
        "--workers",
        "2",
        "--",
        "-t",
        "works well",
        "a.test.ts",
      ],
      fakeEnv({ FAKE_VITEST_REPORT: passing() }),
    );
    expect(result.status, result.stderr).toBe(0);
    const run = calls()[0].args;
    expect(run.slice(0, 7)).toEqual([
      "turbo",
      "run",
      "test",
      "--continue",
      "--concurrency=2",
      "--filter=@starkeep/cli",
      "--",
    ]);
    expect(run).toEqual(
      expect.arrayContaining(["--maxWorkers=2", "-t", "works well", "a.test.ts"]),
    );
    expect(lastRow()).toContain(
      "| `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/cli -- --maxWorkers=2 -t 'works well' a.test.ts` |",
    );
  });

  it("takes the worker limit from VITEST_MAX_WORKERS, which turbo would drop", () => {
    const result = tool(
      ["unit"],
      fakeEnv({ FAKE_VITEST_REPORT: passing(), VITEST_MAX_WORKERS: "3" }),
    );
    expect(result.status, result.stderr).toBe(0);
    expect(calls()[0].args).toContain("--maxWorkers=3");
    expect(lastRow()).toContain(
      "| `pnpm turbo run test --continue --concurrency=2 -- --maxWorkers=3` |",
    );
  });

  it("names the stack prefix, the region from .env.local and the teardown mode on a cloud row", () => {
    writeFileSync(join(root, ".env.local"), "# local\nSTARKEEP_AWS_E2E_REGION=us-west-2\n");
    const report = canned("aws", [{ file: "pkg/a.test.ts", titles: ["works"], status: "passed" }]);
    const result = tool(
      ["aws"],
      fakeEnv({
        FAKE_VITEST_REPORT: report,
        STARKEEP_AWS_TESTS: "1",
        STARKEEP_AWS_TEARDOWN: "none",
      }),
    );
    expect(result.status, result.stderr).toBe(0);
    expect(lastRow()).toContain(
      "| `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=none pnpm turbo run test:aws --continue` |",
    );
  });

  it("refuses saved reports without the command that wrote them", () => {
    const report = vitestReport("unit", [
      { file: "pkg/a.test.ts", titles: ["works"], status: "passed" },
    ]);
    const result = tool(["unit", "--reports", report, "--commit", "abc1234"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("--command");
    expect(area()).toContain("# Result: not run yet");
  });

  it("logs saved reports under the command the caller names", () => {
    const report = vitestReport("unit", [
      { file: "pkg/a.test.ts", titles: ["works"], status: "passed" },
    ]);
    const result = tool([
      "unit",
      "--reports",
      report,
      "--commit",
      "abc1234",
      "--command",
      "npx vitest run --project unit a.test.ts",
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(lastRow()).toBe(
      `| ${today()} | abc1234 | unit | \`npx vitest run --project unit a.test.ts\` | yes | 1/0/0 |`,
    );
  });

  it("refuses a HEAD newer than the saved reports unless the caller names the commit", () => {
    const report = vitestReport("unit", [
      { file: "pkg/a.test.ts", titles: ["works"], status: "passed" },
    ]);
    const hourAgo = new Date(Date.now() - 3_600_000);
    utimesSync(report, hourAgo, hourAgo);
    const result = tool(["unit", "--reports", report, "--command", "vitest run"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("--commit");
  });

  it("logs an inconclusive verdict on the tool's own run under the run's start commit and command", () => {
    const first = tool(
      ["unit", "--filter", "@starkeep/cli"],
      fakeEnv({ FAKE_VITEST_REPORT: passing() }),
    );
    expect(first.status, first.stderr).toBe(0);
    const ran = git("rev-parse", "--short", "HEAD");
    // The agent discards the tool's changes, and a commit lands before the verdict.
    git("checkout", "--", "scenarios");
    writeFileSync(join(root, "later.txt"), "later\n");
    git("add", "later.txt");
    git("commit", "-q", "-m", "later");
    const verdict = tool(["unit", "--inconclusive", "a test timed out under load"]);
    expect(verdict.status, verdict.stderr).toBe(0);
    expect(lastRow()).toBe(
      `| ${today()} | ${ran} | unit | \`pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/cli\` | no: a test timed out under load | 1/0/0 |`,
    );
    expect(area()).toContain("# Result: not run yet");
    // The record serves one verdict only.
    const again = tool(["unit", "--inconclusive", "again"]);
    expect(again.status).not.toBe(0);
    expect(again.stderr).toContain("--command");
  });

  it("marks from the tool's own saved reports under the run's start commit and command", () => {
    const first = tool(["unit"], fakeEnv({ FAKE_VITEST_REPORT: passing() }));
    expect(first.status, first.stderr).toBe(0);
    const ran = git("rev-parse", "--short", "HEAD");
    git("checkout", "--", "scenarios");
    writeFileSync(join(root, "later.txt"), "later\n");
    git("add", "later.txt");
    git("commit", "-q", "-m", "later");
    const report = join(root, "pkg", ".scenario-reports", "unit.json");
    const again = tool(["unit", "--reports", report]);
    expect(again.status, again.stderr).toBe(0);
    expect(lastRow()).toContain(
      `| ${ran} | unit | \`pnpm turbo run test --continue --concurrency=2\` | yes | 1/0/0 |`,
    );
    expect(area()).toContain(`# Result: passing since ${today()} (unit, ${ran})`);
  });

  it("does not take the record's run for a report that a later run overwrote", () => {
    const first = tool(["unit"], fakeEnv({ FAKE_VITEST_REPORT: passing() }));
    expect(first.status, first.stderr).toBe(0);
    git("checkout", "--", "scenarios");
    // A hand run writes the same report path after the tool's run ended.
    const report = join(root, "pkg", ".scenario-reports", "unit.json");
    copyFileSync(passing(), report);
    const later = new Date(Date.now() + 60_000);
    utimesSync(report, later, later);
    const again = tool(["unit", "--reports", report, "--commit", "abc1234"]);
    expect(again.status).not.toBe(0);
    expect(again.stderr).toContain("--command");
  });

  it("logs an inconclusive hand run under the caller's command and commit, and keeps the record", () => {
    const first = tool(
      ["unit", "--filter", "@starkeep/cli"],
      fakeEnv({ FAKE_VITEST_REPORT: passing() }),
    );
    expect(first.status, first.stderr).toBe(0);
    const ran = git("rev-parse", "--short", "HEAD");
    git("checkout", "--", "scenarios");
    const noCommit = tool(["unit", "--inconclusive", "hung", "--command", "vitest run a.test.ts"]);
    expect(noCommit.status).not.toBe(0);
    expect(noCommit.stderr).toContain("--commit");
    const hand = tool([
      "unit",
      "--inconclusive",
      "hung",
      "--command",
      "vitest run a.test.ts",
      "--commit",
      "def5678",
    ]);
    expect(hand.status, hand.stderr).toBe(0);
    expect(lastRow()).toBe(
      `| ${today()} | def5678 | unit | \`vitest run a.test.ts\` | no: hung | 0/0/0 |`,
    );
    const tools = tool(["unit", "--inconclusive", "timed out"]);
    expect(tools.status, tools.stderr).toBe(0);
    expect(lastRow()).toContain(
      `| ${ran} | unit | \`pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/cli\` |`,
    );
  });

  it("warns while the merge driver for scenario marks is not installed", () => {
    const before = tool(["unit"], fakeEnv({ FAKE_VITEST_REPORT: passing() }));
    expect(before.stderr).toContain("pnpm scenario-marks install-merge-driver");
    const install = tool(["install-merge-driver"]);
    expect(install.status, install.stderr).toBe(0);
    expect(git("config", "--get", "merge.scenario-marks.driver")).toBe(
      "node scripts/scenario-marks.mjs merge-driver %O %A %B %P %S %X %Y",
    );
    const after = tool(["unit"], fakeEnv({ FAKE_VITEST_REPORT: passing() }));
    expect(after.stderr).not.toContain("install-merge-driver");
  });
  it("takes an exported region over .env.local, .env.local over .env, and teardown all by default", () => {
    writeFileSync(join(root, ".env.local"), "STARKEEP_AWS_E2E_REGION=us-west-2\n");
    writeFileSync(
      join(root, ".env"),
      "STARKEEP_AWS_E2E_REGION=eu-west-1\nSTARKEEP_AWS_STACK_PREFIX=skbase\n",
    );
    const report = canned("aws", [{ file: "pkg/a.test.ts", titles: ["works"], status: "passed" }]);
    const fromFiles = tool(["aws"], fakeEnv({ FAKE_VITEST_REPORT: report }));
    expect(fromFiles.status, fromFiles.stderr).toBe(0);
    expect(lastRow()).toContain(
      "| `STARKEEP_AWS_STACK_PREFIX=skbase STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=all pnpm turbo run test:aws --continue` |",
    );
    const exported = tool(
      ["aws"],
      fakeEnv({ FAKE_VITEST_REPORT: report, STARKEEP_AWS_E2E_REGION: "ap-south-1" }),
    );
    expect(exported.status, exported.stderr).toBe(0);
    expect(lastRow()).toContain("STARKEEP_AWS_E2E_REGION=ap-south-1 ");
  });

  it("reads a cloud row's region where the harness reads it", () => {
    writeFileSync(
      join(root, ".env.local"),
      "STARKEEP_AWS_E2E_REGION=us-west-2 # the test region\n",
    );
    const empty = join(root, "empty.json.canned");
    writeFileSync(empty, JSON.stringify({ config: { rootDir: root }, suites: [] }));
    const env = { FAKE_PLAYWRIGHT_REPORT: empty, STARKEEP_AWS_TESTS: "1" };
    // Core's harness loads core's root files; dotenv drops an inline comment.
    const aws = tool(["aws"], fakeEnv({ ...env, FAKE_VITEST_REPORT: passing() }));
    expect(aws.status, aws.stderr).toBe(0);
    expect(lastRow()).toContain("STARKEEP_AWS_E2E_REGION=us-west-2 STARKEEP_AWS_TEARDOWN=all pnpm");
    // The example app keeps its own workspace, so its harness loads example-app/.env*.
    mkdirSync(join(root, "example-app"));
    writeFileSync(join(root, "example-app", ".env.local"), "STARKEEP_AWS_E2E_REGION=eu-west-1\n");
    const example = tool(["example-app-e2e-cloud"], fakeEnv(env));
    expect(example.status, example.stderr).toBe(0);
    expect(lastRow()).toContain(
      "STARKEEP_AWS_E2E_REGION=eu-west-1 STARKEEP_AWS_TEARDOWN=all pnpm --dir example-app run test:e2e:cloud",
    );
    // STARKEEP_ENV_DIR points every harness at another folder.
    mkdirSync(join(root, "envs"));
    writeFileSync(join(root, "envs", ".env"), "STARKEEP_AWS_E2E_REGION=ap-south-1\n");
    const moved = tool(
      ["aws"],
      fakeEnv({ ...env, FAKE_VITEST_REPORT: passing(), STARKEEP_ENV_DIR: join(root, "envs") }),
    );
    expect(moved.status, moved.stderr).toBe(0);
    expect(lastRow()).toContain("STARKEEP_AWS_E2E_REGION=ap-south-1 ");
  });

  it("escapes a pipe in the logged command, so the table row holds", () => {
    const result = tool(["unit", "--", "-t", "a|b"], fakeEnv({ FAKE_VITEST_REPORT: passing() }));
    expect(result.status, result.stderr).toBe(0);
    expect(lastRow()).toContain("-- -t 'a\\|b'` | yes |");
  });

  it("refuses run options on saved reports, and a filter on a tier outside turbo", () => {
    const report = vitestReport("unit", [
      { file: "pkg/a.test.ts", titles: ["works"], status: "passed" },
    ]);
    const saved = tool(["unit", "--reports", report, "--filter", "@starkeep/cli"]);
    expect(saved.status).not.toBe(0);
    expect(saved.stderr).toContain("apply only to a run");
    const example = tool(["example-app-e2e", "--filter", "@starkeep/cli"]);
    expect(example.status).not.toBe(0);
    expect(example.stderr).toContain("takes no --filter");
    expect(calls()).toEqual([]);
  });

  it("refuses --commit and --command on a run, which logs the commit and the command it ran", () => {
    for (const extra of [
      ["--commit", "abc1234"],
      ["--command", "vitest run"],
    ]) {
      const result = tool(["unit", ...extra], fakeEnv({ FAKE_VITEST_REPORT: passing() }));
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("apply only to saved reports");
    }
    expect(calls()).toEqual([]);
  });

  it("names the command of saved reports that are only partly the tool's own", () => {
    const first = tool(["unit"], fakeEnv({ FAKE_VITEST_REPORT: passing() }));
    expect(first.status, first.stderr).toBe(0);
    git("checkout", "--", "scenarios");
    const own = join(root, "pkg", ".scenario-reports", "unit.json");
    const other = vitestReport("other", [
      { file: "pkg/a.test.ts", titles: ["works"], status: "passed" },
    ]);
    const mixed = tool(["unit", "--reports", own, other, "--commit", "abc1234"]);
    expect(mixed.status).not.toBe(0);
    expect(mixed.stderr).toContain("--command");
  });
});

describe("scenario-marks reads what ran", () => {
  it("raises no warning for a report file with zero results", () => {
    writeScenarios(scenario("001", ['e2e-aws/src/region.unit.test.ts › "picks a region"']));
    const path = join(root, "aws.json");
    writeFileSync(
      path,
      JSON.stringify({
        testResults: [
          { name: join(root, "e2e-aws/src/region.unit.test.ts"), assertionResults: [] },
        ],
      }),
    );
    const out = marks("aws", [path], "abc1234");
    expect(out).not.toContain("no result for");
    expect(out).toContain("0 test lines without a result");
  });

  it("clears a failing mark once its failing test passes, while another cited test never ran", () => {
    writeScenarios(
      scenario("001", [
        'pkg/a.test.ts › "unit part"',
        'e2e-aws/src/journey.test.ts › "cloud part"',
      ]),
    );
    marksExit(
      1,
      "unit",
      [
        vitestReport("unit", [
          { file: "pkg/a.test.ts", titles: ["unit part"], status: "failed", message: "broken" },
        ]),
      ],
      "abc1234",
    );
    expect(area()).toContain(`# Result: failing since ${today()} (unit, abc1234): test 1 fails`);
    marks(
      "unit",
      [vitestReport("unit", [{ file: "pkg/a.test.ts", titles: ["unit part"], status: "passed" }])],
      "def5678",
    );
    expect(area()).toContain("# Result: not run yet");
  });
});

// ---------- Playwright tiers keep the config's reporters (STA-334) ----------

// Playwright's own CLI, which the example app's and core's e2e packages run.
const PLAYWRIGHT = realpathSync(join(CHECKOUT, "e2e", "node_modules", "@playwright", "test"));

// A stand-in for pnpm that runs the real Playwright CLI on a fixture config, with the
// arguments the tool passes after the tier's script name.
const PLAYWRIGHT_PNPM = `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_PNPM_LOG, JSON.stringify({
  args,
  playwrightOutput: process.env.PLAYWRIGHT_JSON_OUTPUT_FILE ?? null,
}) + "\\n");
const script = args.findIndex((a) => a.startsWith("test:"));
const run = spawnSync(
  process.execPath,
  [process.env.FAKE_PLAYWRIGHT_CLI, "test", "-c", process.env.FAKE_PLAYWRIGHT_CONFIG, ...args.slice(script + 1)],
  { cwd: process.env.FAKE_PLAYWRIGHT_DIR, stdio: "inherit" },
);
process.exit(run.status ?? 2);
`;

describe("scenario-marks example app's unit tier", () => {
  it("runs the example app's own test script with a report, and marks from it", () => {
    initRepo();
    writeScenarios(
      scenario("001", ['example-app/web/__tests__/jobs.test.ts › "jobs > flags a file"']),
    );
    const report = canned("example", [
      {
        file: "example-app/web/__tests__/jobs.test.ts",
        titles: ["jobs", "flags a file"],
        status: "passed",
      },
    ]);
    const result = tool(
      ["example-app-unit", "--workers", "2"],
      fakeEnv({ FAKE_VITEST_REPORT: report }),
    );
    expect(result.status, result.stderr).toBe(0);
    const [call] = calls();
    expect(call.args.slice(0, 4)).toEqual(["--dir", "example-app", "run", "test"]);
    expect(call.args).toContain("--outputFile.json=.scenario-reports/example-app-unit.json");
    const head = git("rev-parse", "--short", "HEAD");
    expect(area()).toContain(`# Result: passing since ${today()} (example-app-unit, ${head})`);
    expect(lastRow()).toContain(
      "| example-app-unit | `pnpm --dir example-app run test --maxWorkers=2` | yes | 1/0/0 |",
    );
  });
});

describe("scenario-marks Playwright tiers", () => {
  beforeEach(() => {
    // Playwright reports paths under the resolved temporary folder, such as /private/var
    // on macOS, so the tool must read the same root.
    root = realpathSync(root);
    initRepo();
  });

  it.each(["e2e", "example-app-e2e", "example-app-e2e-cloud"])(
    "passes %s no reporter, which would replace the config's reporters, and names the JSON report's file",
    (tier) => {
      const empty = join(root, "empty.json.canned");
      writeFileSync(empty, JSON.stringify({ config: { rootDir: root }, suites: [] }));
      const result = tool([tier], fakeEnv({ FAKE_PLAYWRIGHT_REPORT: empty }));
      expect(result.status, result.stderr).toBe(0);
      const [call] = calls();
      expect(call.args.filter((a) => a.startsWith("--reporter"))).toEqual([]);
      expect(call.playwrightOutput).toBe(join(root, ".scenario-reports", `${tier}.json`));
    },
  );

  it("logs a run that wrote no report as inconclusive and points at the json reporter convention", () => {
    const result = tool(["example-app-e2e"], fakeEnv());
    expect(result.status).toBe(3);
    expect(lastRow()).toContain("| no: the run wrote no report | 0/0/0 |");
    expect(result.stdout).toContain(
      'A Playwright run writes a report only when its config adds the json reporter while PLAYWRIGHT_JSON_OUTPUT_FILE is set, as scenarios/README.md, section "Tooling", says.',
    );
  });

  it("runs the config's own reporters, such as the cloud suite's finish step, and marks from the JSON report", () => {
    writeScenarios(scenario("001", ['example-app/e2e/tests/a.spec.mjs › "passes"']));
    const dir = join(root, "example-app", "e2e");
    mkdirSync(join(dir, "tests"), { recursive: true });
    // The convention every Playwright config follows: its own reporters, and the JSON
    // reporter while the tool names a report file.
    writeFileSync(
      join(dir, "playwright.config.mjs"),
      `export default {
  testDir: "./tests",
  reporter: [["list"], ["./finish-reporter.mjs"], ...(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE ? [["json"]] : [])],
};
`,
    );
    writeFileSync(
      join(dir, "finish-reporter.mjs"),
      `import { writeFileSync } from "node:fs";
export default class {
  onEnd(result) { writeFileSync(${JSON.stringify(join(root, "finished"))}, result.status); }
  printsToStdio() { return false; }
}
`,
    );
    writeFileSync(
      join(dir, "tests", "a.spec.mjs"),
      `import { expect, test } from ${JSON.stringify(join(PLAYWRIGHT, "index.mjs"))};
test("passes", () => { expect(1).toBe(1); });
`,
    );
    const env = fakeEnv({
      FAKE_PLAYWRIGHT_CLI: join(PLAYWRIGHT, "cli.js"),
      FAKE_PLAYWRIGHT_CONFIG: "playwright.config.mjs",
      FAKE_PLAYWRIGHT_DIR: dir,
    });
    writeFileSync(join(root, "bin", "pnpm"), PLAYWRIGHT_PNPM);
    const result = tool(["example-app-e2e-cloud"], env);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(root, "finished"), "utf8")).toBe("passed");
    const head = git("rev-parse", "--short", "HEAD");
    expect(area()).toContain(`# Result: passing since ${today()} (example-app-e2e-cloud, ${head})`);
  });
});

// Loads a real Playwright config in a child process and returns its reporters. The child
// stubs Playwright out, because the unit job installs neither the example app's workspace
// nor a browser.
function configReporters(config: string, env: Record<string, string>): unknown {
  const stub = join(root, "stub-playwright.mjs");
  writeFileSync(
    stub,
    `export async function resolve(specifier, context, next) {
  if (specifier !== "@playwright/test") return next(specifier, context);
  const source = "export const defineConfig = (c) => c; export const devices = new Proxy({}, { get: () => ({}) });";
  return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
}
`,
  );
  const load = `import { register } from "node:module";
register(${JSON.stringify(pathToFileURL(stub).href)});
const config = (await import(${JSON.stringify(pathToFileURL(join(CHECKOUT, config)).href)})).default;
console.log(JSON.stringify(config.reporter));
`;
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
  if (!("PLAYWRIGHT_JSON_OUTPUT_FILE" in env)) delete childEnv.PLAYWRIGHT_JSON_OUTPUT_FILE;
  // The shell config adds the github reporter on CI.
  delete childEnv.CI;
  const run = spawnSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", load],
    { cwd: CHECKOUT, env: childEnv, encoding: "utf8" },
  );
  expect(run.status, run.stderr).toBe(0);
  return JSON.parse(run.stdout);
}

describe("the Playwright configs that the marks tool's tiers run", () => {
  // A new Playwright tier adds its config here.
  it.each([
    ["e2e/playwright.config.ts", [["list"]]],
    ["packages/app-client/playwright.shell.config.ts", [["list"]]],
    ["example-app/e2e/playwright.config.ts", [["list"]]],
    ["example-app/e2e/playwright.cloud.config.ts", [["list"], ["./cloud-finish-reporter.ts"]]],
  ])(
    "%s adds the json reporter to its own reporters only while PLAYWRIGHT_JSON_OUTPUT_FILE is set",
    (config, own) => {
      const report = join(root, "report.json");
      expect(configReporters(config, { PLAYWRIGHT_JSON_OUTPUT_FILE: report })).toEqual([
        ...own,
        ["json"],
      ]);
      // CI runs the configs without the variable and keeps their own reporters.
      expect(configReporters(config, {})).toEqual(own);
    },
  );
});

describe("scenario-marks browser tier", () => {
  beforeEach(() => {
    initRepo();
    writeFileSync(join(root, "pnpm-workspace.yaml"), 'packages:\n  - "packages/*"\n');
    mkdirSync(join(root, "packages", "client"), { recursive: true });
    writeFileSync(
      join(root, "packages", "client", "package.json"),
      JSON.stringify({
        name: "@starkeep/client",
        scripts: {
          test: "vitest run",
          "test:browser":
            "vitest run --config vitest.browser.config.ts && playwright test --config playwright.shell.config.ts",
        },
      }),
    );
    mkdirSync(join(root, "packages", "other"), { recursive: true });
    writeFileSync(
      join(root, "packages", "other", "package.json"),
      JSON.stringify({ name: "@starkeep/other", scripts: { test: "vitest run" } }),
    );
  });

  it("runs each Vitest and Playwright part of test:browser with a report, and marks from both", () => {
    writeScenarios(
      scenario("001", [
        'packages/client/__tests__/keys.browser.test.ts › "keys > stay in the browser"',
        'packages/client/__tests__/shell/offline.spec.ts › "opens offline"',
      ]),
    );
    const vitest = canned("browser-vitest", [
      {
        file: "packages/client/__tests__/keys.browser.test.ts",
        titles: ["keys", "stay in the browser"],
        status: "passed",
      },
    ]);
    const playwright = join(root, "browser-playwright.json.canned");
    writeFileSync(
      playwright,
      JSON.stringify({
        config: { rootDir: join(root, "packages", "client", "__tests__", "shell") },
        suites: [
          {
            title: "offline.spec.ts",
            file: "offline.spec.ts",
            specs: [
              {
                title: "opens offline",
                file: "offline.spec.ts",
                tests: [
                  { status: "expected", results: [] },
                  { status: "expected", results: [] },
                ],
              },
            ],
          },
        ],
      }),
    );
    const result = tool(
      ["browser"],
      fakeEnv({ FAKE_VITEST_REPORT: vitest, FAKE_PLAYWRIGHT_REPORT: playwright }),
    );
    expect(result.status, result.stderr).toBe(0);
    const [build, vitestRun, playwrightRun] = calls();
    expect(build.args).toEqual(["turbo", "run", "build", "--filter=@starkeep/client"]);
    expect(vitestRun.args.slice(0, 7)).toEqual([
      "--filter",
      "@starkeep/client",
      "exec",
      "vitest",
      "run",
      "--config",
      "vitest.browser.config.ts",
    ]);
    expect(vitestRun.playwrightOutput).toBeNull();
    expect(playwrightRun.args.slice(0, 7)).toEqual([
      "--filter",
      "@starkeep/client",
      "exec",
      "playwright",
      "test",
      "--config",
      "playwright.shell.config.ts",
    ]);
    expect(playwrightRun.playwrightOutput).not.toBeNull();
    const head = git("rev-parse", "--short", "HEAD");
    expect(area()).toContain(`# Result: passing since ${today()} (browser, ${head})`);
    expect(lastRow()).toContain(
      "| browser | `pnpm turbo run build --filter=@starkeep/client; pnpm --filter @starkeep/client exec vitest run --config vitest.browser.config.ts; pnpm --filter @starkeep/client exec playwright test --config playwright.shell.config.ts` | yes | 2/0/0 |",
    );
  });

  it("passes -t to Vitest parts as -t and to Playwright parts as --grep, test files to both, and logs each part", () => {
    writeScenarios(scenario("001", ['packages/client/a.test.ts › "works"']));
    const vitest = canned("browser-vitest", [
      { file: "packages/client/a.test.ts", titles: ["works"], status: "passed" },
    ]);
    const result = tool(
      ["browser", "--", "-t", "opens offline", "--project", "chromium", "__tests__/shell"],
      fakeEnv({ FAKE_VITEST_REPORT: vitest, FAKE_PLAYWRIGHT_REPORT: vitest }),
    );
    expect(result.status, result.stderr).toBe(0);
    const [, vitestRun, playwrightRun] = calls();
    expect(vitestRun.args.slice(7)).toEqual(
      expect.arrayContaining(["-t", "opens offline", "--project", "chromium", "__tests__/shell"]),
    );
    expect(vitestRun.args).not.toContain("--grep");
    expect(playwrightRun.args.slice(7)).toEqual(
      expect.arrayContaining([
        "--grep",
        "opens offline",
        "--project",
        "chromium",
        "__tests__/shell",
      ]),
    );
    expect(playwrightRun.args).not.toContain("-t");
    expect(lastRow()).toContain(
      "pnpm --filter @starkeep/client exec vitest run --config vitest.browser.config.ts -t 'opens offline' --project chromium __tests__/shell; pnpm --filter @starkeep/client exec playwright test --config playwright.shell.config.ts --grep 'opens offline' --project chromium __tests__/shell`",
    );
  });

  it("names the engines that STARKEEP_BROWSERS picked in each test part of the row", () => {
    writeScenarios(scenario("001", ['packages/client/a.test.ts › "works"']));
    const vitest = canned("browser-vitest", [
      { file: "packages/client/a.test.ts", titles: ["works"], status: "passed" },
    ]);
    const result = tool(
      ["browser"],
      fakeEnv({
        FAKE_VITEST_REPORT: vitest,
        FAKE_PLAYWRIGHT_REPORT: vitest,
        STARKEEP_BROWSERS: "chromium,firefox",
      }),
    );
    expect(result.status, result.stderr).toBe(0);
    expect(lastRow()).toContain(
      "`pnpm turbo run build --filter=@starkeep/client; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/client exec vitest run --config vitest.browser.config.ts; STARKEEP_BROWSERS=chromium,firefox pnpm --filter @starkeep/client exec playwright test --config playwright.shell.config.ts`",
    );
  });

  it("names an empty STARKEEP_BROWSERS in the row, because a config reads it as no engine", () => {
    writeScenarios(scenario("001", ['packages/client/a.test.ts › "works"']));
    const vitest = canned("browser-vitest", [
      { file: "packages/client/a.test.ts", titles: ["works"], status: "passed" },
    ]);
    const result = tool(
      ["browser"],
      fakeEnv({
        FAKE_VITEST_REPORT: vitest,
        FAKE_PLAYWRIGHT_REPORT: vitest,
        STARKEEP_BROWSERS: "",
      }),
    );
    expect(result.status, result.stderr).toBe(0);
    expect(lastRow()).toContain(
      "`pnpm turbo run build --filter=@starkeep/client; STARKEEP_BROWSERS='' pnpm --filter @starkeep/client exec vitest run --config vitest.browser.config.ts; STARKEEP_BROWSERS='' pnpm --filter @starkeep/client exec playwright test --config playwright.shell.config.ts`",
    );
  });

  it("refuses a runner argument that a part's runner does not take, naming the part", () => {
    writeScenarios(scenario("001", ['packages/client/a.test.ts › "works"']));
    const vitestOnly = tool(["browser", "--", "--bail", "1"]);
    expect(vitestOnly.status).toBe(2);
    expect(vitestOnly.stderr).toContain("--bail");
    expect(vitestOnly.stderr).toContain("passes playwright only -t");
    expect(vitestOnly.stderr).toContain("playwright test --config playwright.shell.config.ts");
    const playwrightOnly = tool(["browser", "--", "--headed"]);
    expect(playwrightOnly.status).toBe(2);
    expect(playwrightOnly.stderr).toContain("--headed");
    expect(playwrightOnly.stderr).toContain("vitest run --config vitest.browser.config.ts");
    expect(calls()).toEqual([]);
  });

  it("refuses a test:browser part that is neither Vitest nor Playwright", () => {
    writeScenarios(scenario("001", ['packages/client/a.test.ts › "works"']));
    writeFileSync(
      join(root, "packages", "client", "package.json"),
      JSON.stringify({ name: "@starkeep/client", scripts: { "test:browser": "node run.js" } }),
    );
    const result = tool(["browser"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("node run.js");
  });
  it("refuses a filter that names no package with a test:browser script", () => {
    const result = tool(["browser", "--filter", "@starkeep/other"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("No package named @starkeep/other");
    expect(calls()).toEqual([]);
  });

  it("stops when the build fails, and logs no row", () => {
    writeScenarios(scenario("001", ['packages/client/a.test.ts › "works"']));
    git("add", ".");
    git("commit", "-q", "-m", "scenarios");
    const before = runLog();
    const result = tool(["browser"], fakeEnv({ FAKE_BUILD_STATUS: "2" }));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("The build exited 2");
    expect(calls()).toHaveLength(1);
    expect(runLog()).toBe(before);
  });

  it("logs an inconclusive verdict on a run that broke before it wrote a report", () => {
    writeScenarios(scenario("001", ['packages/client/a.test.ts › "works"']));
    git("add", ".");
    git("commit", "-q", "-m", "scenarios");
    const ran = git("rev-parse", "--short", "HEAD");
    expect(tool(["browser"], fakeEnv({ FAKE_BUILD_STATUS: "2" })).status).not.toBe(0);
    const verdict = tool(["browser", "--inconclusive", "the build failed"]);
    expect(verdict.status, verdict.stderr).toBe(0);
    expect(lastRow()).toContain(
      `| ${ran} | browser | \`pnpm turbo run build --filter=@starkeep/client; pnpm --filter @starkeep/client exec vitest run --config vitest.browser.config.ts; pnpm --filter @starkeep/client exec playwright test --config playwright.shell.config.ts\` | no: the build failed | 0/0/0 |`,
    );
  });

  it("logs a run as inconclusive, and changes no mark, when a part wrote no report", () => {
    writeScenarios(
      scenario("001", ['packages/client/__tests__/shell/offline.spec.ts › "opens offline"']),
    );
    const playwright = join(root, "browser-playwright.json.canned");
    writeFileSync(
      playwright,
      JSON.stringify({
        config: { rootDir: join(root, "packages", "client", "__tests__", "shell") },
        suites: [
          {
            title: "offline.spec.ts",
            file: "offline.spec.ts",
            specs: [
              {
                title: "opens offline",
                file: "offline.spec.ts",
                tests: [{ status: "expected", results: [] }],
              },
            ],
          },
        ],
      }),
    );
    // Vitest stops at its config with exit 1, the code it also uses for failing tests.
    const result = tool(
      ["browser"],
      fakeEnv({ FAKE_PLAYWRIGHT_REPORT: playwright, FAKE_VITEST_STATUS: "1" }),
    );
    expect(result.status, result.stderr).toBe(3);
    expect(lastRow()).toContain(
      "| no: pnpm --filter @starkeep/client exec vitest run --config vitest.browser.config.ts wrote no report | 1/0/0 |",
    );
    // Not even the part that reported gets a mark or a state.
    expect(area()).toContain("# Result: not run yet");
    expect(existsSync(join(root, "scenarios", "test-states.json"))).toBe(false);
  });

  it("logs a run as inconclusive, and changes no mark, when an earlier part broke and a later part passed", () => {
    writeScenarios(
      scenario("001", ['packages/client/__tests__/shell/offline.spec.ts › "opens offline"']),
    );
    const playwright = join(root, "browser-playwright.json.canned");
    writeFileSync(
      playwright,
      JSON.stringify({
        config: { rootDir: join(root, "packages", "client", "__tests__", "shell") },
        suites: [
          {
            title: "offline.spec.ts",
            file: "offline.spec.ts",
            specs: [
              {
                title: "opens offline",
                file: "offline.spec.ts",
                tests: [{ status: "expected", results: [] }],
              },
            ],
          },
        ],
      }),
    );
    const result = tool(
      ["browser"],
      fakeEnv({
        FAKE_PLAYWRIGHT_REPORT: playwright,
        FAKE_VITEST_REPORT: canned("browser-vitest", []),
        FAKE_VITEST_STATUS: "2",
      }),
    );
    expect(result.status, result.stderr).toBe(3);
    expect(lastRow()).toContain("| no: the command exited 2 |");
    // Not even the part that reported gets a mark or a state.
    expect(area()).toContain("# Result: not run yet");
    expect(existsSync(join(root, "scenarios", "test-states.json"))).toBe(false);
  });
});

// ---------- the merge driver (STA-323) ----------

describe("scenario-marks merge driver", () => {
  const entry = (status: string, date: string, commit: string) => ({
    status,
    tier: "unit",
    commit,
    date,
  });

  function driver(path: string, base: string, ours: string, theirs: string, labels: string[] = []) {
    const files = ["base", "ours", "theirs"].map((n) => join(root, `${n}.tmp`));
    [base, ours, theirs].forEach((text, i) => writeFileSync(files[i], text));
    const result = spawnSync(
      process.execPath,
      [SCRIPT, "merge-driver", ...files, path, ...labels],
      {
        cwd: root,
        encoding: "utf8",
      },
    );
    return { status: result.status, stderr: result.stderr, merged: readFileSync(files[1], "utf8") };
  }

  const json = (o: object) => `${JSON.stringify(o, null, 2)}\n`;

  it("merges test states per test, keeping each side's own changes", () => {
    const base = { a: entry("passing", "2026-12-01", "1111111") };
    const ours = { ...base, b: entry("passing", "2026-12-02", "2222222") };
    const theirs = {
      a: entry("failing", "2026-12-03", "3333333"),
      c: entry("passing", "2026-12-03", "3333333"),
    };
    const result = driver("scenarios/test-states.json", json(base), json(ours), json(theirs));
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.merged)).toEqual({
      a: entry("failing", "2026-12-03", "3333333"),
      b: entry("passing", "2026-12-02", "2222222"),
      c: entry("passing", "2026-12-03", "3333333"),
    });
    expect(Object.keys(JSON.parse(result.merged))).toEqual(["a", "b", "c"]);
  });

  it("keeps the first run of a shared state, and the failing state whenever the states differ", () => {
    const base = {};
    const ours = {
      same: entry("passing", "2026-12-05", "5555555"),
      newer: entry("passing", "2026-12-07", "7777777"),
      tie: entry("passing", "2026-12-04", "4444444"),
    };
    const theirs = {
      same: entry("passing", "2026-12-03", "3333333"),
      newer: entry("failing", "2026-12-06", "6666666"),
      tie: entry("failing", "2026-12-04", "4040404"),
    };
    const result = driver("scenarios/test-states.json", json(base), json(ours), json(theirs));
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.merged)).toEqual({
      same: entry("passing", "2026-12-03", "3333333"),
      // A later passing run on the other side does not hide a failure.
      newer: entry("failing", "2026-12-06", "6666666"),
      tie: entry("failing", "2026-12-04", "4040404"),
    });
  });

  it("resolves a conflict that holds only result lines, by the same rule", () => {
    const base = scenario("001", ['pkg/a.test.ts › "works"']);
    const ours = scenario(
      "001",
      ['pkg/a.test.ts › "works"'],
      "passing since 2026-12-03 (unit, 3333333)",
    );
    const theirs = scenario(
      "001",
      ['pkg/a.test.ts › "works"'],
      "failing since 2026-12-05 (aws, 5555555): test 1 fails: timeout",
    );
    const result = driver("scenarios/area.md", base, ours, theirs);
    expect(result.status, result.stderr).toBe(0);
    expect(result.merged).toBe(theirs);
  });

  it("leaves the file as it stands, and exits non-zero, when git cannot merge it as text", () => {
    // git merge-file refuses a file with a NUL byte, and exits 255 with no output.
    const base = "a\n\0base\n";
    const ours = "a\n\0ours\n";
    const result = driver("scenarios/area.md", base, ours, "a\n\0theirs\n");
    expect(result.status).not.toBe(0);
    expect(result.merged).toBe(ours);
  });

  it("leaves any other conflict for a person, and exits non-zero", () => {
    const base = scenario("001", ['pkg/a.test.ts › "works"']).replace("acts", "acts once");
    const ours = base.replace("acts once", "acts twice");
    const theirs = base.replace("acts once", "acts thrice");
    const result = driver("scenarios/area.md", base, ours, theirs);
    expect(result.status).toBe(1);
    expect(result.merged).toContain("<<<<<<<");
    expect(result.merged).toContain("acts twice");
    expect(result.merged).toContain("acts thrice");
  });

  it("lets a rebase through conflicting marks, states and run-log rows with no hand merge", () => {
    copyFileSync(join(CHECKOUT, ".gitattributes"), join(root, ".gitattributes"));
    writeScenarios(scenario("001", ['pkg/a.test.ts › "works"']));
    writeFileSync(join(root, "scenarios", "test-states.json"), "{}\n");
    initRepo();
    git(
      "config",
      "merge.scenario-marks.driver",
      `node ${SCRIPT} merge-driver %O %A %B %P %S %X %Y`,
    );
    git("checkout", "-q", "-b", "feature");
    marks(
      "unit",
      [vitestReport("unit", [{ file: "pkg/a.test.ts", titles: ["works"], status: "passed" }])],
      "aaaaaaa",
    );
    rmSync(join(root, "unit.json"));
    git("commit", "-q", "-am", "feature run");
    git("checkout", "-q", "main");
    marksExit(
      1,
      "aws",
      [
        vitestReport("aws", [
          { file: "pkg/a.test.ts", titles: ["works"], status: "failed", message: "boom" },
        ]),
      ],
      "bbbbbbb",
    );
    rmSync(join(root, "aws.json"));
    git("commit", "-q", "-am", "main run");
    git("checkout", "-q", "feature");
    const rebase = spawnSync("git", ["rebase", "main"], { cwd: root, encoding: "utf8" });
    expect(rebase.status, rebase.stderr + rebase.stdout).toBe(0);
    // Different states: the failing state wins in both files.
    expect(area()).toContain(
      `# Result: failing since ${today()} (aws, bbbbbbb): test 1 fails: boom`,
    );
    const states = JSON.parse(readFileSync(join(root, "scenarios", "test-states.json"), "utf8"));
    expect(states["pkg/a.test.ts › works"].commit).toBe("bbbbbbb");
    expect(runLog()).toContain("| aaaaaaa | unit |");
    expect(runLog()).toContain("| bbbbbbb | aws |");
  });

  it("resolves a result-only conflict and keeps a step conflict in the same file", () => {
    const two = (r1: string, step: string) =>
      scenario("001", ['pkg/a.test.ts › "works"'], r1) +
      "\n" +
      scenario("002", ['pkg/a.test.ts › "other"']).replace("the member acts", step);
    const base = two("not run yet", "the member acts");
    const ours = two("passing since 2026-12-03 (unit, 3333333)", "the member acts twice");
    const theirs = two(
      "failing since 2026-12-05 (aws, 5555555): test 1 fails: timeout",
      "the member acts thrice",
    );
    const result = driver("scenarios/area.md", base, ours, theirs);
    expect(result.status).toBe(1);
    expect(result.merged).toContain(
      '  # Test: pkg/a.test.ts › "works"\n  # Result: failing since 2026-12-05 (aws, 5555555): test 1 fails: timeout\n',
    );
    expect(result.merged).not.toContain("passing since 2026-12-03");
    expect(result.merged).toMatch(
      /<<<<<<< .*\n {2}When the member acts twice\n=======\n {2}When the member acts thrice\n>>>>>>> /,
    );
  });

  it("keeps a conflict whose hunk mixes a result line with a step change", () => {
    const base = scenario("001", ['pkg/a.test.ts › "works"']);
    const ours = scenario(
      "001",
      ['pkg/a.test.ts › "works"'],
      "passing since 2026-12-03 (unit, 3333333)",
    ).replace("Given a member", "Given a member with a phone");
    const theirs = scenario(
      "001",
      ['pkg/a.test.ts › "works"'],
      "failing since 2026-12-05 (aws, 5555555): test 1 fails: timeout",
    ).replace("Given a member", "Given a member with a laptop");
    const result = driver("scenarios/area.md", base, ours, theirs);
    expect(result.status).toBe(1);
    for (const line of [
      "passing since 2026-12-03",
      "failing since 2026-12-05",
      "with a phone",
      "with a laptop",
      "<<<<<<<",
      ">>>>>>>",
    ])
      expect(result.merged).toContain(line);
  });

  it("keeps a conflict whose sides differ in length, losing neither side's lines", () => {
    const base = scenario("001", ['pkg/a.test.ts › "works"']);
    const ours = scenario(
      "001",
      ['pkg/a.test.ts › "works"'],
      "passing since 2026-12-03 (unit, 3333333)",
    );
    const theirs = scenario(
      "001",
      ['pkg/a.test.ts › "works"'],
      "failing since 2026-12-05 (aws, 5555555): test 1 fails: timeout",
    ).replace("  Given a member\n", "  # Defect: STA-1\n  Given a member\n");
    const result = driver("scenarios/area.md", base, ours, theirs);
    expect(result.status).toBe(1);
    expect(result.merged).toContain("# Defect: STA-1");
    expect(result.merged).toContain("passing since 2026-12-03");
  });

  it("keeps a conflict between result lines at different indents", () => {
    const base = scenario("001", ['pkg/a.test.ts › "works"']);
    const ours = base.replace(
      "  # Result: not run yet",
      "  # Result: passing since 2026-12-03 (unit, 3333333)",
    );
    const theirs = base.replace(
      "  # Result: not run yet",
      "    # Result: passing since 2026-12-01 (unit, 1111111)",
    );
    const result = driver("scenarios/area.md", base, ours, theirs);
    expect(result.status).toBe(1);
    expect(result.merged).toContain("<<<<<<<");
  });

  it("prefers a dated result over not run yet, from either side", () => {
    const base = scenario(
      "001",
      ['pkg/a.test.ts › "works"'],
      "failing since 2026-12-01 (unit, 1111111): test 1 fails",
    );
    const dated = scenario(
      "001",
      ['pkg/a.test.ts › "works"'],
      "passing since 2026-12-03 (unit, 3333333)",
    );
    const undated = scenario("001", ['pkg/a.test.ts › "works"']);
    expect(driver("scenarios/area.md", base, undated, dated).merged).toBe(dated);
    expect(driver("scenarios/area.md", base, dated, undated).merged).toBe(dated);
  });

  it("keeps a test state that one side changed and the other side deleted", () => {
    const base = { a: entry("passing", "2026-12-01", "1111111") };
    const changed = { a: entry("failing", "2026-12-03", "3333333") };
    expect(
      JSON.parse(driver("scenarios/test-states.json", json(base), "{}\n", json(changed)).merged),
    ).toEqual(changed);
    expect(
      JSON.parse(driver("scenarios/test-states.json", json(base), json(changed), "{}\n").merged),
    ).toEqual(changed);
  });

  it("stops a rebase on a mixed conflict, after resolving the result-only conflict", () => {
    copyFileSync(join(CHECKOUT, ".gitattributes"), join(root, ".gitattributes"));
    const two = (r1: string, step: string) =>
      scenario("001", ['pkg/a.test.ts › "works"'], r1) +
      "\n" +
      scenario("002", ['pkg/a.test.ts › "other"']).replace("the member acts", step);
    writeScenarios(two("not run yet", "the member acts"));
    initRepo();
    git(
      "config",
      "merge.scenario-marks.driver",
      `node ${SCRIPT} merge-driver %O %A %B %P %S %X %Y`,
    );
    git("checkout", "-q", "-b", "feature");
    writeScenarios(two("passing since 2026-12-03 (unit, 3333333)", "the member acts twice"));
    git("commit", "-q", "-am", "feature");
    git("checkout", "-q", "main");
    writeScenarios(
      two("failing since 2026-12-05 (aws, 5555555): test 1 fails", "the member acts thrice"),
    );
    git("commit", "-q", "-am", "main");
    git("checkout", "-q", "feature");
    const rebase = spawnSync("git", ["rebase", "main"], { cwd: root, encoding: "utf8" });
    expect(rebase.status).not.toBe(0);
    expect(git("diff", "--name-only", "--diff-filter=U")).toBe("scenarios/area.md");
    const text = area();
    expect(text).toContain("# Result: failing since 2026-12-05 (aws, 5555555): test 1 fails\n");
    expect(text).toContain("When the member acts twice");
    expect(text).toContain("When the member acts thrice");
    expect(text.match(/<<<<<<</g)).toHaveLength(1);
    // The markers name the sides as git's own markers do in a rebase.
    expect(text).toMatch(/^<<<<<<< HEAD$/m);
    expect(text).toMatch(/^>>>>>>> [0-9a-f]+ \(feature\)$/m);
    spawnSync("git", ["rebase", "--abort"], { cwd: root });
  });

  it("labels the sides ours and theirs when git passes no labels", () => {
    const base = scenario("001", ['pkg/a.test.ts › "works"']).replace("acts", "acts once");
    const result = driver(
      "scenarios/area.md",
      base,
      base.replace("acts once", "acts twice"),
      base.replace("acts once", "acts thrice"),
      ["%S", "%X", "%Y"],
    );
    expect(result.status).toBe(1);
    expect(result.merged).toMatch(/^<<<<<<< ours$/m);
    expect(result.merged).toMatch(/^>>>>>>> theirs$/m);
  });

  it("merges a scenario's mark to agree with its merged test states", () => {
    // The scenario cites T1 (unit) and T2 (aws). The feature branch saw T1 fail on 12-03;
    // main saw T2 fail on 12-02 and pass on 12-04.
    copyFileSync(join(CHECKOUT, ".gitattributes"), join(root, ".gitattributes"));
    const tests = ['pkg/a.test.ts › "t1"', 'e2e-aws/src/journey.test.ts › "t2"'];
    const t1 = "pkg/a.test.ts › t1";
    const t2 = "e2e-aws/src/journey.test.ts › t2";
    const statesFile = join(root, "scenarios", "test-states.json");
    const writeStates = (o: object) => writeFileSync(statesFile, json(o));
    writeScenarios(scenario("001", tests, "passing since 2026-12-01 (unit, 1111111)"));
    writeStates({
      [t1]: entry("passing", "2026-12-01", "1111111"),
      [t2]: { ...entry("passing", "2026-12-01", "1111111"), tier: "aws" },
    });
    initRepo();
    git(
      "config",
      "merge.scenario-marks.driver",
      `node ${SCRIPT} merge-driver %O %A %B %P %S %X %Y`,
    );
    git("checkout", "-q", "-b", "feature");
    writeScenarios(
      scenario("001", tests, "failing since 2026-12-03 (unit, 3333333): test 1 fails: boom"),
    );
    writeStates({
      [t1]: { ...entry("failing", "2026-12-03", "3333333"), message: "boom" },
      [t2]: { ...entry("passing", "2026-12-01", "1111111"), tier: "aws" },
    });
    git("commit", "-q", "-am", "feature run");
    git("checkout", "-q", "main");
    writeScenarios(
      scenario("001", tests, "failing since 2026-12-02 (aws, 2222222): test 2 fails: timeout"),
    );
    writeStates({
      [t1]: entry("passing", "2026-12-01", "1111111"),
      [t2]: { ...entry("failing", "2026-12-02", "2222222"), tier: "aws", message: "timeout" },
    });
    git("commit", "-q", "-am", "main run 1");
    writeScenarios(scenario("001", tests, "passing since 2026-12-04 (aws, 4444444)"));
    writeStates({
      [t1]: entry("passing", "2026-12-01", "1111111"),
      [t2]: { ...entry("passing", "2026-12-04", "4444444"), tier: "aws" },
    });
    git("commit", "-q", "-am", "main run 2");
    git("checkout", "-q", "feature");
    const rebase = spawnSync("git", ["rebase", "main"], { cwd: root, encoding: "utf8" });
    expect(rebase.status, rebase.stderr + rebase.stdout).toBe(0);
    const states = JSON.parse(readFileSync(statesFile, "utf8"));
    expect(states[t1].status).toBe("failing");
    expect(states[t2].status).toBe("passing");
    expect(area()).toContain(
      "# Result: failing since 2026-12-03 (unit, 3333333): test 1 fails: boom",
    );
  });

  it("resolves a result-only conflict when git's conflict style shows the base", () => {
    initRepo();
    git("config", "merge.conflictStyle", "zdiff3");
    const tests = ['pkg/a.test.ts › "works"'];
    const base = scenario("001", tests, "failing since 2026-12-01 (unit, 1111111): test 1 fails");
    const ours = scenario("001", tests, "passing since 2026-12-03 (unit, 3333333)");
    const theirs = scenario(
      "001",
      tests,
      "failing since 2026-12-05 (aws, 5555555): test 1 fails: timeout",
    );
    const result = driver("scenarios/area.md", base, ours, theirs);
    expect(result.status, result.stderr).toBe(0);
    expect(result.merged).toBe(theirs);
  });

  it("runs the registered driver from a subfolder of a worktree whose path holds a space", () => {
    // The registered command names the script by a path relative to the worktree's root.
    mkdirSync(join(root, "scripts"));
    copyFileSync(SCRIPT, join(root, "scripts", "scenario-marks.mjs"));
    copyFileSync(join(CHECKOUT, ".gitattributes"), join(root, ".gitattributes"));
    const tests = ['pkg/a.test.ts › "works"'];
    writeScenarios(scenario("001", tests));
    initRepo();
    const install = tool(["install-merge-driver"]);
    expect(install.status, install.stderr).toBe(0);
    const worktree = join(root, "work tree");
    git("worktree", "add", "-q", "-b", "feature", worktree);
    const inWorktree = (...args: string[]) =>
      spawnSync("git", args, { cwd: worktree, encoding: "utf8" });
    writeFileSync(
      join(worktree, "scenarios", "area.md"),
      `# Area\n\n${scenario("001", tests, "failing since 2026-12-05 (aws, 5555555): test 1 fails")}`,
    );
    expect(inWorktree("commit", "-q", "-am", "feature's run").status).toBe(0);
    writeScenarios(scenario("001", tests, "passing since 2026-12-03 (unit, 3333333)"));
    git("commit", "-q", "-am", "main run");
    const rebase = spawnSync("git", ["rebase", "main"], {
      cwd: join(worktree, "scenarios"),
      encoding: "utf8",
    });
    expect(rebase.status, rebase.stderr + rebase.stdout).toBe(0);
    // The failing mark comes from the replayed commit, so the driver wrote the merge.
    expect(readFileSync(join(worktree, "scenarios", "area.md"), "utf8")).toContain(
      "# Result: failing since 2026-12-05 (aws, 5555555): test 1 fails\n",
    );
  });

  it("falls back to git's text merge, with both sides in conflict markers, when the driver is not registered", () => {
    copyFileSync(join(CHECKOUT, ".gitattributes"), join(root, ".gitattributes"));
    writeScenarios(scenario("001", ['pkg/a.test.ts › "works"']));
    initRepo();
    git("checkout", "-q", "-b", "feature");
    writeScenarios(
      scenario("001", ['pkg/a.test.ts › "works"'], "passing since 2026-12-03 (unit, 3333333)"),
    );
    git("commit", "-q", "-am", "feature");
    git("checkout", "-q", "main");
    writeScenarios(
      scenario("001", ['pkg/a.test.ts › "works"'], "failing since 2026-12-05 (aws, 5555555): x"),
    );
    git("commit", "-q", "-am", "main");
    git("checkout", "-q", "feature");
    const rebase = spawnSync("git", ["rebase", "main"], { cwd: root, encoding: "utf8" });
    expect(rebase.status).not.toBe(0);
    const text = area();
    expect(text).toContain("<<<<<<<");
    expect(text).toContain("passing since 2026-12-03");
    expect(text).toContain("failing since 2026-12-05");
    spawnSync("git", ["rebase", "--abort"], { cwd: root });
  });
});

describe("scenario-marks after a rebase", () => {
  /** Run git in the test's root, as a fixed author, and return its trimmed output. */
  function git(...args: string[]): string {
    const result = spawnSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
      },
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  }

  const STATES = () => join(root, "scenarios", "test-states.json");
  const readStates = () =>
    JSON.parse(readFileSync(STATES(), "utf8")) as Record<string, Record<string, string>>;

  type State = { status: string; tier: string; commit: string; date: string };
  const state = (tier: string, commit: string): State => ({
    status: "passing",
    tier,
    commit,
    date: "2026-01-02",
  });

  /**
   * A repository with a commit `dropped` that `main` does not hold, as a rebase or a rebase
   * merge leaves behind. `branch()` commits main's side and checks out a branch off it.
   */
  function history() {
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "start");
    const base = git("rev-parse", "--short", "HEAD");
    git("checkout", "-q", "-b", "old");
    git("commit", "-q", "--allow-empty", "-m", "before the rebase");
    const dropped = git("rev-parse", "--short", "HEAD");
    git("checkout", "-q", "main");
    return {
      base,
      dropped,
      /** Commit main's area file and stored states, branch off it, and return the head. */
      branch(main: { body: string; states?: Record<string, State> }): string {
        writeScenarios(main.body);
        writeFileSync(STATES(), JSON.stringify(main.states ?? {}));
        git("add", "-A");
        git("commit", "-q", "-m", "main's marks");
        git("checkout", "-q", "-b", "feature");
        git("commit", "-q", "--allow-empty", "-m", "the branch after its rebase");
        return git("rev-parse", "--short", "HEAD");
      },
    };
  }

  const passed = (...names: string[]) =>
    vitestReport(
      "unit",
      names.map((n) => ({ file: "pkg/a.test.ts", titles: [n], status: "passed" as const })),
    );

  it("rewrites the branch's own mark and state whose commit its rebase dropped", () => {
    const repo = history();
    const head = repo.branch({ body: scenario("001", ['pkg/a.test.ts › "works"']) });
    // The branch's run before its rebase wrote these.
    writeScenarios(
      scenario(
        "001",
        ['pkg/a.test.ts › "works"'],
        `passing since 2026-01-02 (unit, ${repo.dropped})`,
      ),
    );
    writeFileSync(
      STATES(),
      JSON.stringify({ "pkg/a.test.ts › works": state("unit", repo.dropped) }),
    );
    marks("unit", [passed("works")], head);
    expect(area()).toContain(`# Result: passing since ${today()} (unit, ${head})`);
    expect(readStates()["pkg/a.test.ts › works"]).toMatchObject({ commit: head, date: today() });
  });

  it("leaves a mark and a state inherited from main alone, though they name a rebase-merged commit", () => {
    // A rebase merge gave main a copy of `dropped`; main's marks still name the original.
    const repo = history();
    const mark = `passing since 2026-01-02 (unit, ${repo.dropped})`;
    const head = repo.branch({
      body: scenario("001", ['pkg/a.test.ts › "works"'], mark),
      states: { "pkg/a.test.ts › works": state("unit", repo.dropped) },
    });
    const out = marks("unit", [passed("works")], head);
    expect(area()).toContain(`# Result: ${mark}`);
    expect(readStates()["pkg/a.test.ts › works"]).toMatchObject({ commit: repo.dropped });
    expect(out).toContain("0 marks changed");
  });

  it.each([
    ["origin/main", "refs/remotes/origin/main", "refs/heads/main"],
    ["the local main", "refs/heads/main", "refs/remotes/origin/main"],
  ])(
    "leaves an inherited mark alone when %s lags the main the branch sits on",
    (_name, lagging, current) => {
      // One main ref was last updated before main gained the mark, so its merge base
      // predates the mark, and only the other ref's merge base shows the mark as inherited.
      const repo = history();
      const mark = `passing since 2026-01-02 (unit, ${repo.dropped})`;
      const head = repo.branch({
        body: scenario("001", ['pkg/a.test.ts › "works"'], mark),
        states: { "pkg/a.test.ts › works": state("unit", repo.dropped) },
      });
      git("update-ref", current, `${head}~1`);
      git("update-ref", lagging, repo.base);
      const out = marks("unit", [passed("works")], head);
      expect(area()).toContain(`# Result: ${mark}`);
      expect(readStates()["pkg/a.test.ts › works"]).toMatchObject({ commit: repo.dropped });
      expect(out).toContain("0 marks changed");
    },
  );

  it("rewrites the branch's own mark when a remote's main shares no history with the branch", () => {
    // A remote of another project, or of a fork that restarted its history.
    const repo = history();
    const head = repo.branch({ body: scenario("001", ['pkg/a.test.ts › "works"']) });
    git(
      "update-ref",
      "refs/remotes/other/main",
      git("commit-tree", "-m", "another project", `${repo.base}^{tree}`),
    );
    writeScenarios(
      scenario(
        "001",
        ['pkg/a.test.ts › "works"'],
        `passing since 2026-01-02 (unit, ${repo.dropped})`,
      ),
    );
    marks("unit", [passed("works")], head);
    expect(area()).toContain(`# Result: passing since ${today()} (unit, ${head})`);
  });

  it("rewrites no mark when the main refs' merge bases diverge", () => {
    // The branch merged two lines, and the local main and origin/main each name one of
    // them, so neither merge base descends from the other.
    const repo = history();
    const head = repo.branch({ body: scenario("001", ['pkg/a.test.ts › "works"']) });
    const tree = `${head}^{tree}`;
    const left = git("commit-tree", "-p", head, "-m", "left", tree);
    const right = git("commit-tree", "-p", head, "-m", "right", tree);
    const merge = git("commit-tree", "-p", left, "-p", right, "-m", "merge", tree);
    const tip = git("commit-tree", "-p", merge, "-m", "the branch", tree);
    git("update-ref", "refs/heads/main", left);
    git("update-ref", "refs/remotes/origin/main", right);
    const mark = `passing since 2026-01-02 (unit, ${repo.dropped})`;
    writeScenarios(scenario("001", ['pkg/a.test.ts › "works"'], mark));
    const out = marks("unit", [passed("works")], tip);
    expect(area()).toContain(`# Result: ${mark}`);
    expect(out).toContain("0 marks changed");
  });

  it("rewrites the branch's own mark when a main ref names no commit", () => {
    // A remote's main that points at a tree, as a hand-made or damaged ref might.
    const repo = history();
    const head = repo.branch({ body: scenario("001", ['pkg/a.test.ts › "works"']) });
    git("update-ref", "refs/remotes/odd/main", git("rev-parse", `${head}^{tree}`));
    writeScenarios(
      scenario(
        "001",
        ['pkg/a.test.ts › "works"'],
        `passing since 2026-01-02 (unit, ${repo.dropped})`,
      ),
    );
    marks("unit", [passed("works")], head);
    expect(area()).toContain(`# Result: passing since ${today()} (unit, ${head})`);
  });

  it("rewrites no mark when a main ref has two merge bases with the branch", () => {
    // A criss-cross: main and the branch each merged the same two lines, in opposite order.
    const repo = history();
    const head = repo.branch({ body: scenario("001", ['pkg/a.test.ts › "works"']) });
    const tree = `${head}^{tree}`;
    const x = git("commit-tree", "-p", head, "-m", "x", tree);
    const y = git("commit-tree", "-p", head, "-m", "y", tree);
    git("update-ref", "refs/heads/main", git("commit-tree", "-p", x, "-p", y, "-m", "xy", tree));
    const yx = git("commit-tree", "-p", y, "-p", x, "-m", "yx", tree);
    const tip = git("commit-tree", "-p", yx, "-m", "the branch", tree);
    const mark = `passing since 2026-01-02 (unit, ${repo.dropped})`;
    writeScenarios(scenario("001", ['pkg/a.test.ts › "works"'], mark));
    const out = marks("unit", [passed("works")], tip);
    expect(area()).toContain(`# Result: ${mark}`);
    expect(out).toContain("0 marks changed");
  });

  it("rewrites no mark when no main ref exists", () => {
    const repo = history();
    const head = repo.branch({ body: scenario("001", ['pkg/a.test.ts › "works"']) });
    git("branch", "-q", "-D", "main");
    const mark = `passing since 2026-01-02 (unit, ${repo.dropped})`;
    writeScenarios(scenario("001", ['pkg/a.test.ts › "works"'], mark));
    const out = marks("unit", [passed("works")], head);
    expect(area()).toContain(`# Result: ${mark}`);
    expect(out).toContain("0 marks changed");
  });

  it("rewrites no mark in a shallow clone that stops short of the merge base", () => {
    // A depth-1 clone holds each branch's tip only, so the branch and main share no commit.
    const repo = history();
    const head = repo.branch({ body: scenario("001", ['pkg/a.test.ts › "works"']) });
    const origin = root;
    git("clone", "-q", "--depth", "1", "--no-single-branch", `file://${origin}`, "clone");
    root = join(origin, "clone");
    try {
      const mark = `passing since 2026-01-02 (unit, ${repo.dropped})`;
      writeScenarios(scenario("001", ['pkg/a.test.ts › "works"'], mark));
      const out = marks("unit", [passed("works")], head);
      expect(area()).toContain(`# Result: ${mark}`);
      expect(out).toContain("0 marks changed");
    } finally {
      root = origin;
    }
  });

  it("never rewrites a tier-3 mark in a unit run, whatever its commit", () => {
    const tests = ['pkg/a.test.ts › "works"', 'pkg/journey.test.ts › "deploys"'];
    const repo = history();
    const head = repo.branch({ body: scenario("001", tests) });
    const mark = `passing since 2026-01-02 (aws, ${repo.dropped})`;
    writeScenarios(scenario("001", tests, mark));
    writeFileSync(
      STATES(),
      JSON.stringify({
        "pkg/a.test.ts › works": state("aws", repo.dropped),
        "pkg/journey.test.ts › deploys": state("aws", repo.dropped),
      }),
    );
    marks("unit", [passed("works")], head);
    expect(area()).toContain(`# Result: ${mark}`);
    expect(readStates()["pkg/journey.test.ts › deploys"]).toMatchObject({ commit: repo.dropped });
  });

  it("keeps the branch's own mark and state whose commit is an ancestor of the run's commit", () => {
    const repo = history();
    const head = repo.branch({ body: scenario("001", ['pkg/a.test.ts › "works"']) });
    const mark = `passing since 2026-01-02 (unit, ${repo.base})`;
    writeScenarios(scenario("001", ['pkg/a.test.ts › "works"'], mark));
    writeFileSync(STATES(), JSON.stringify({ "pkg/a.test.ts › works": state("unit", repo.base) }));
    marks("unit", [passed("works")], head);
    expect(area()).toContain(`# Result: ${mark}`);
    expect(readStates()["pkg/a.test.ts › works"]).toMatchObject({
      commit: repo.base,
      date: "2026-01-02",
    });
  });

  it("reports no change when the branch's own failing mark, rebuilt from an inherited state, repeats itself", () => {
    // Main's scenario cited only "fails"; the branch put "works" first, so its earlier run
    // turned main's mark into "test 2 fails", from main's stored state, which it keeps.
    const tests = ['pkg/a.test.ts › "works"', 'pkg/a.test.ts › "fails"'];
    const repo = history();
    const failing = (n: number) =>
      `failing since 2026-01-02 (unit, ${repo.dropped}): test ${n} fails: boom`;
    const head = repo.branch({
      body: scenario("001", ['pkg/a.test.ts › "fails"'], failing(1)),
      states: {
        "pkg/a.test.ts › fails": {
          ...state("unit", repo.dropped),
          status: "failing",
          message: "boom",
        } as State,
      },
    });
    writeScenarios(scenario("001", tests, failing(2)));
    const report = vitestReport("unit", [
      { file: "pkg/a.test.ts", titles: ["works"], status: "passed" },
      { file: "pkg/a.test.ts", titles: ["fails"], status: "failed", message: "boom" },
    ]);
    const out = marksExit(1, "unit", [report], head);
    expect(area()).toContain(`# Result: ${failing(2)}`);
    expect(out).toContain("0 marks changed");
  });

  it("reports no change for a failing mark that only another tier's run can correct", () => {
    // Test 2's failure comes from an aws run on a commit the rebase dropped; this unit run
    // covers only test 1, so the rebuilt mark names the same failure, word for word.
    const tests = ['pkg/a.test.ts › "works"', 'pkg/journey.test.ts › "deploys"'];
    const repo = history();
    const head = repo.branch({ body: scenario("001", tests) });
    const failing = `failing since 2026-01-02 (aws, ${repo.dropped}): test 2 fails: boom`;
    writeScenarios(scenario("001", tests, failing));
    writeFileSync(
      STATES(),
      JSON.stringify({
        "pkg/journey.test.ts › deploys": {
          ...state("aws", repo.dropped),
          status: "failing",
          message: "boom",
        },
      }),
    );
    const out = marks("unit", [passed("works")], head);
    expect(area()).toContain(`# Result: ${failing}`);
    expect(out).toContain("0 marks changed");
  });

  it("keeps a mark that this run does not cover, whatever its commit", () => {
    const repo = history();
    const head = repo.branch({ body: scenario("001", ['pkg/b.test.ts › "other"']) });
    const mark = `passing since 2026-01-02 (unit, ${repo.dropped})`;
    writeScenarios(scenario("001", ['pkg/b.test.ts › "other"'], mark));
    // The stored state alone would make the scenario passing; only a run of its test counts.
    writeFileSync(
      STATES(),
      JSON.stringify({ "pkg/b.test.ts › other": state("unit", repo.dropped) }),
    );
    marks("unit", [passed("works")], head);
    expect(area()).toContain(`# Result: ${mark}`);
  });

  // The replace rule needs every cited test reported, so each such test holds a passing or
  // failing state, and the scenario's state cannot be `not run yet`. The two tests below
  // cover the scenarios that the `not run yet` rule governs: the replace rule leaves them
  // to it, whatever the mark's commit.
  it("keeps the branch's own passing mark whose commit its rebase dropped while a cited test has no state", () => {
    const tests = ['pkg/a.test.ts › "works"', 'pkg/b.test.ts › "other"'];
    const repo = history();
    const head = repo.branch({ body: scenario("001", tests) });
    const mark = `passing since 2026-01-02 (unit, ${repo.dropped})`;
    writeScenarios(scenario("001", tests, mark));
    writeFileSync(
      STATES(),
      JSON.stringify({ "pkg/a.test.ts › works": state("unit", repo.dropped) }),
    );
    const out = marks("unit", [passed("works")], head);
    expect(area()).toContain(`# Result: ${mark}`);
    expect(out).toContain("0 marks changed");
    const states = readStates();
    expect(states["pkg/a.test.ts › works"]).toMatchObject({ status: "passing", commit: head });
    expect(states["pkg/b.test.ts › other"]).toBeUndefined();
  });

  it("clears the branch's own failing mark whose commit its rebase dropped once its failing test passes, while a cited test has no state", () => {
    const tests = ['pkg/a.test.ts › "works"', 'pkg/b.test.ts › "other"'];
    const repo = history();
    const head = repo.branch({ body: scenario("001", tests) });
    writeScenarios(
      scenario(
        "001",
        tests,
        `failing since 2026-01-02 (unit, ${repo.dropped}): test 1 fails: boom`,
      ),
    );
    writeFileSync(
      STATES(),
      JSON.stringify({
        "pkg/a.test.ts › works": { ...state("unit", repo.dropped), status: "failing" },
      }),
    );
    const out = marks("unit", [passed("works")], head);
    expect(area()).toContain("# Result: not run yet");
    expect(out).toContain("1 marks changed");
    const states = readStates();
    expect(states["pkg/a.test.ts › works"]).toMatchObject({ status: "passing", commit: head });
    expect(states["pkg/b.test.ts › other"]).toBeUndefined();
  });
});

// ---------- expected failures (STA-359) ----------

// Vitest's own CLI, which every unit and integration tier runs.
const VITEST = realpathSync(
  join(CHECKOUT, "packages", "cli", "node_modules", "vitest", "vitest.mjs"),
);

// A stand-in for pnpm that runs the real Vitest CLI on a fixture folder, with the arguments
// the tool passes after turbo's "--". The child drops the outer run's Vitest variables.
const VITEST_PNPM = `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_PNPM_LOG, JSON.stringify({ args, playwrightOutput: null }) + "\\n");
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("VITEST")));
const run = spawnSync(
  process.execPath,
  [process.env.FAKE_VITEST_CLI, "run", ...args.slice(args.indexOf("--") + 1)],
  { cwd: process.env.FAKE_VITEST_DIR, env, stdio: "inherit" },
);
process.exit(run.status ?? 2);
`;

// A scenario whose tests cite a defect, with its lines in the standard's order.
function scenarioWithDefect(id: string, tests: string[], result: string, defect?: string): string {
  return scenario(id, tests, result).replace(
    `  # Result: ${result}\n`,
    `  # Result: ${result}\n${defect ? `  # Defect: ${defect}. The member sees nothing.\n` : ""}`,
  );
}

describe("scenario-marks expected failures", () => {
  const STATES = () => join(root, "scenarios", "test-states.json");
  const readStates = () => JSON.parse(readFileSync(STATES(), "utf8"));
  const source = (file: string, text: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };

  it("marks a Vitest it.fails test that fails as expected, naming the scenario's defect, wherever the test is defined", () => {
    root = realpathSync(root);
    initRepo();
    writeScenarios(
      [
        scenarioWithDefect(
          "001",
          ['pkg/a.test.ts › "known > shows the outcome"'],
          "not run yet",
          "STA-7",
        ),
        scenario("002", ['pkg/a.test.ts › "fixed > shows the outcome"']),
        scenarioWithDefect(
          "003",
          ['pkg/a.test.ts › "repaired > shows the outcome"'],
          "not run yet",
          "STA-8",
        ),
        scenarioWithDefect(
          "004",
          ['pkg/a.test.ts › "journey > leaves probe uninstalled"'],
          "not run yet",
          "STA-9",
        ),
      ].join("\n"),
    );
    // Two tests share a title, and only one of them carries the marker.
    source("pkg/vitest.config.mjs", "export default {};\n");
    // As e2e-aws/src/journey.ts of starkeep-core does: another file than the test file
    // defines the test, and picks the marker by a condition.
    source(
      "pkg/journey.ts",
      `import { expect, it } from "vitest";

export function defineJourney(app: string, skip: boolean) {
  (skip ? it.skip : it.fails)(\`leaves ${"$"}{app} uninstalled\`, () => {
    expect(1).toBe(2);
  });
}
`,
    );
    source(
      "pkg/a.test.ts",
      `import { describe, expect, it } from "vitest";
import { defineJourney } from "./journey.js";

describe("journey", () => defineJourney("probe", false));
describe("known", () => {
  // STA-7
  it.fails("shows the outcome", () => {
    expect(1).toBe(2);
  });
});
describe("fixed", () => {
  it("shows the outcome", () => {
    expect(1).toBe(1);
  });
});
describe("repaired", () => {
  // STA-8
  it.fails("shows the outcome", () => {
    expect(1).toBe(1);
  });
});
`,
    );
    const env = fakeEnv({ FAKE_VITEST_CLI: VITEST, FAKE_VITEST_DIR: join(root, "pkg") });
    writeFileSync(join(root, "bin", "pnpm"), VITEST_PNPM);
    const result = tool(["unit"], env);
    expect(result.status, result.stderr).toBe(1);
    const head = git("rev-parse", "--short", "HEAD");
    expect(area()).toContain(
      `# Result: failing since ${today()} (unit, ${head}): fails as expected, STA-7`,
    );
    expect(area()).toContain(
      `# Result: failing since ${today()} (unit, ${head}): fails as expected, STA-9`,
    );
    expect(area()).toContain(`# Result: passing since ${today()} (unit, ${head})`);
    // An expected failure that passes fails the run, so the fixed defect shows.
    expect(area()).toContain(
      `# Result: failing since ${today()} (unit, ${head}): test 1 fails: Error: Expect test to fail`,
    );
    expect(readStates()["pkg/a.test.ts › known > shows the outcome"]).toMatchObject({
      status: "failing",
      expected: true,
    });
    expect(readStates()["pkg/a.test.ts › fixed > shows the outcome"].expected).toBeUndefined();
  });

  it("marks a Playwright test.fail() test that fails as expected, and fails one that passes", () => {
    root = realpathSync(root);
    initRepo();
    writeScenarios(
      [
        scenarioWithDefect(
          "001",
          ['e2e/tests/a.spec.mjs › "flow › shows the outcome"'],
          "not run yet",
          "STA-7",
        ),
        scenarioWithDefect(
          "002",
          ['e2e/tests/a.spec.mjs › "flow › keeps the outcome"'],
          "not run yet",
          "STA-8",
        ),
      ].join("\n"),
    );
    const dir = join(root, "e2e");
    source(
      "e2e/playwright.config.mjs",
      `export default {
  testDir: "./tests",
  reporter: [["list"], ...(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE ? [["json"]] : [])],
};
`,
    );
    source(
      "e2e/tests/a.spec.mjs",
      `import { expect, test } from ${JSON.stringify(join(PLAYWRIGHT, "index.mjs"))};
test.describe("flow", () => {
  test("shows the outcome", () => {
    test.fail(); // STA-7
    expect(1).toBe(2);
  });
  test("keeps the outcome", () => {
    test.fail(); // STA-8
    expect(1).toBe(1);
  });
});
`,
    );
    const env = fakeEnv({
      FAKE_PLAYWRIGHT_CLI: join(PLAYWRIGHT, "cli.js"),
      FAKE_PLAYWRIGHT_CONFIG: "playwright.config.mjs",
      FAKE_PLAYWRIGHT_DIR: dir,
    });
    writeFileSync(join(root, "bin", "pnpm"), PLAYWRIGHT_PNPM);
    const result = tool(["example-app-e2e"], env);
    expect(result.status, result.stderr).toBe(1);
    const head = git("rev-parse", "--short", "HEAD");
    expect(area()).toContain(
      `# Result: failing since ${today()} (example-app-e2e, ${head}): fails as expected, STA-7`,
    );
    expect(area()).toContain(
      `# Result: failing since ${today()} (example-app-e2e, ${head}): test 1 fails: Expected to fail, but passed.`,
    );
  });

  it("turns an expected failure that now passes into a plain failing mark from the run that showed it", () => {
    writeScenarios(
      scenarioWithDefect(
        "001",
        ['pkg/a.test.ts › "shows the outcome"'],
        "failing since 2026-01-02 (unit, 1111111): fails as expected, STA-7",
        "STA-7",
      ),
    );
    writeFileSync(
      STATES(),
      JSON.stringify({
        "pkg/a.test.ts › shows the outcome": {
          status: "failing",
          expected: true,
          tier: "unit",
          commit: "1111111",
          date: "2026-01-02",
        },
      }),
    );
    source("pkg/a.test.ts", 'it.fails("shows the outcome", () => {});\n');
    const report = vitestReport("unit", [
      {
        file: "pkg/a.test.ts",
        titles: ["shows the outcome"],
        status: "failed",
        message: "Error: Expect test to fail\n    at runTest",
      },
    ]);
    marksExit(1, "unit", [report], "abc1234");
    expect(area()).toContain(
      `# Result: failing since ${today()} (unit, abc1234): test 1 fails: Error: Expect test to fail`,
    );
    expect(readStates()["pkg/a.test.ts › shows the outcome"].expected).toBeUndefined();
  });

  it("keeps an expected failure's date while the test still fails as expected", () => {
    writeScenarios(
      scenarioWithDefect(
        "001",
        ['pkg/a.test.ts › "shows the outcome"'],
        "failing since 2026-01-02 (unit, 1111111): fails as expected, STA-7",
        "STA-7",
      ),
    );
    writeFileSync(
      STATES(),
      JSON.stringify({
        "pkg/a.test.ts › shows the outcome": {
          status: "failing",
          expected: true,
          tier: "unit",
          commit: "1111111",
          date: "2026-01-02",
        },
      }),
    );
    source("pkg/a.test.ts", 'it.fails("shows the outcome", () => {});\n');
    const report = vitestReport("unit", [
      { file: "pkg/a.test.ts", titles: ["shows the outcome"], status: "passed" },
    ]);
    const out = marks("unit", [report], "abc1234");
    expect(out).toContain("0 marks changed");
    expect(area()).toContain(
      "# Result: failing since 2026-01-02 (unit, 1111111): fails as expected, STA-7",
    );
  });

  it("finds the marker by the test's title in a saved Vitest report without locations", () => {
    writeScenarios(
      [
        scenarioWithDefect(
          "001",
          ['pkg/a.test.ts › "group > shows the outcome"'],
          "not run yet",
          "STA-7",
        ),
        scenario("002", ['pkg/a.test.ts › "group > keeps the outcome"']),
      ].join("\n"),
    );
    source(
      "pkg/a.test.ts",
      `describe("group", () => {
  it.fails(
    'shows the outcome',
    () => {},
  );
  it("keeps the outcome", () => {});
});
`,
    );
    const report = vitestReport("unit", [
      { file: "pkg/a.test.ts", titles: ["group", "shows the outcome"], status: "passed" },
      { file: "pkg/a.test.ts", titles: ["group", "keeps the outcome"], status: "passed" },
    ]);
    marks("unit", [report], "abc1234");
    expect(area()).toContain(
      `# Result: failing since ${today()} (unit, abc1234): fails as expected, STA-7`,
    );
    expect(area()).toContain(`# Result: passing since ${today()} (unit, abc1234)`);
  });

  it("refuses a saved report whose test moved in the file since the run, rather than marking the expected failure passing", () => {
    writeScenarios(
      scenarioWithDefect("001", ['pkg/a.test.ts › "shows the outcome"'], "not run yet", "STA-7"),
    );
    // The run saw `it.fails` on line 1; a comment now stands there.
    source("pkg/a.test.ts", '// STA-7\nit.fails("shows the outcome", () => {});\n');
    const report = vitestReport("unit", [
      {
        file: "pkg/a.test.ts",
        titles: ["shows the outcome"],
        status: "passed",
        location: { line: 1, column: 4 },
      },
    ]);
    const before = area();
    const result = tool([
      "unit",
      "--commit",
      "abc1234",
      "--command",
      "vitest run",
      "--reports",
      report,
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("pkg/a.test.ts changed since the run");
    expect(area()).toBe(before);
  });

  // A Playwright report of one test of e2e/a.spec.ts, with its status in one project.
  const playwrightReport = (name: string, expectedStatus: string, status: string) => {
    const path = join(root, `${name}.json`);
    const file = "e2e/a.spec.ts";
    const specs = [{ title: "shows the outcome", file, tests: [{ expectedStatus, status }] }];
    writeFileSync(
      path,
      JSON.stringify({ config: { rootDir: root }, suites: [{ title: file, file, specs }] }),
    );
    return path;
  };

  it.each(["first", "last"])(
    "keeps an expected failure that another report of the same test passes, with the expected failure %s",
    (place) => {
      writeScenarios(
        scenarioWithDefect("001", ['e2e/a.spec.ts › "shows the outcome"'], "not run yet", "STA-7"),
      );
      const reports = [
        playwrightReport("marked", "failed", "expected"),
        playwrightReport("plain", "passed", "expected"),
      ];
      marks("e2e", place === "first" ? reports : reports.reverse(), "abc1234");
      expect(area()).toContain(
        `# Result: failing since ${today()} (e2e, abc1234): fails as expected, STA-7`,
      );
    },
  );

  it("marks a Playwright expected failure that passed on one attempt as failing, not passing", () => {
    writeScenarios(
      scenarioWithDefect("001", ['e2e/a.spec.ts › "shows the outcome"'], "not run yet", "STA-7"),
    );
    marks("e2e", [playwrightReport("e2e", "failed", "flaky")], "abc1234");
    expect(area()).toContain(
      `# Result: failing since ${today()} (e2e, abc1234): fails as expected, STA-7`,
    );
  });

  it("names a failure that no marker expects over an expected failure", () => {
    writeScenarios(
      scenarioWithDefect(
        "001",
        ['pkg/a.test.ts › "shows the outcome"', 'pkg/a.test.ts › "keeps the outcome"'],
        "not run yet",
        "STA-7",
      ),
    );
    source(
      "pkg/a.test.ts",
      'it.fails("shows the outcome", () => {});\nit("keeps the outcome", () => {});\n',
    );
    const report = vitestReport("unit", [
      { file: "pkg/a.test.ts", titles: ["shows the outcome"], status: "passed" },
      { file: "pkg/a.test.ts", titles: ["keeps the outcome"], status: "failed", message: "boom" },
    ]);
    marksExit(1, "unit", [report], "abc1234");
    expect(area()).toContain(
      `# Result: failing since ${today()} (unit, abc1234): test 2 fails: boom`,
    );
  });

  it("says when an expected failure's scenario names no defect, and names the defect once a line does", () => {
    writeScenarios(scenario("001", ['pkg/a.test.ts › "shows the outcome"']));
    source("pkg/a.test.ts", 'it.fails("shows the outcome", () => {});\n');
    const report = vitestReport("unit", [
      { file: "pkg/a.test.ts", titles: ["shows the outcome"], status: "passed" },
    ]);
    marks("unit", [report], "abc1234");
    const first = `failing since ${today()} (unit, abc1234)`;
    expect(area()).toContain(
      `# Result: ${first}: test 1 fails as expected, and the scenario names no defect`,
    );
    writeScenarios(
      scenarioWithDefect(
        "001",
        ['pkg/a.test.ts › "shows the outcome"'],
        `${first}: test 1 fails as expected, and the scenario names no defect`,
        "STA-7",
      ),
    );
    marks("unit", [report], "def5678");
    expect(area()).toContain(`# Result: ${first}: fails as expected, STA-7`);
  });
});

// ---------- exit statuses (STA-397) ----------

const lastLine = (out: string) => out.trim().split("\n").pop() ?? "";

describe("scenario-marks exit status", () => {
  beforeEach(() => {
    writeScenarios(
      scenario("001", ['pkg/a.test.ts › "works"']) +
        "\n" +
        scenario("002", ['pkg/a.test.ts › "known"']).replace(
          "  # Intent: confirmed",
          "  # Intent: confirmed\n  # Defect: D7",
        ),
    );
    initRepo();
  });

  it("exits 1 after writing the marks when a test without a marker fails (TOOLS-360)", () => {
    const report = canned("unit", [
      { file: "pkg/a.test.ts", titles: ["works"], status: "failed", message: "broke" },
    ]);
    const result = tool(["unit"], fakeEnv({ FAKE_VITEST_REPORT: report, FAKE_VITEST_STATUS: "1" }));
    expect(result.status, result.stderr).toBe(1);
    const head = git("rev-parse", "--short", "HEAD");
    expect(area()).toContain(
      `# Result: failing since ${today()} (unit, ${head}): test 1 fails: broke`,
    );
    expect(lastRow()).toContain("| yes | 0/1/0 |");
    expect(lastLine(result.stdout)).toBe("The run failed: 1 test failed.");
  });

  it("exits 1 after writing the marks when an expected failure passes (TOOLS-360)", () => {
    // Vitest fails an it.fails test whose body passes.
    const report = canned("unit", [
      {
        file: "pkg/a.test.ts",
        titles: ["known"],
        status: "failed",
        message: "Expect test to fail",
        meta: { expectedFailure: true },
      },
    ]);
    const result = tool(["unit"], fakeEnv({ FAKE_VITEST_REPORT: report, FAKE_VITEST_STATUS: "1" }));
    expect(result.status, result.stderr).toBe(1);
    const head = git("rev-parse", "--short", "HEAD");
    expect(area()).toContain(
      `# Result: failing since ${today()} (unit, ${head}): test 1 fails: Expect test to fail`,
    );
    expect(lastRow()).toContain("| yes | 0/1/0 |");
    expect(lastLine(result.stdout)).toBe("The run failed: 1 test failed.");
  });

  it("exits 1 after writing the marks when the runner exits 1 and no test failed (TOOLS-360)", () => {
    // A turbo task that is not a test, such as a build, failed.
    const report = canned("unit", [{ file: "pkg/a.test.ts", titles: ["works"], status: "passed" }]);
    const result = tool(["unit"], fakeEnv({ FAKE_VITEST_REPORT: report, FAKE_VITEST_STATUS: "1" }));
    expect(result.status, result.stderr).toBe(1);
    const head = git("rev-parse", "--short", "HEAD");
    expect(area()).toContain(`# Result: passing since ${today()} (unit, ${head})`);
    expect(lastRow()).toContain("| yes | 1/0/0 |");
    expect(lastLine(result.stdout)).toBe(
      "The run failed: the runner exited 1, though no test in its reports failed.",
    );
  });

  it("exits 0 when every test passes or fails under its marker and every line of the branch has a result (TOOLS-361)", () => {
    const report = canned("unit", [
      { file: "pkg/a.test.ts", titles: ["works"], status: "passed" },
      {
        file: "pkg/a.test.ts",
        titles: ["known"],
        status: "passed",
        meta: { expectedFailure: true },
      },
    ]);
    const result = tool(["unit"], fakeEnv({ FAKE_VITEST_REPORT: report }));
    expect(result.status, result.stderr).toBe(0);
    const head = git("rev-parse", "--short", "HEAD");
    expect(area()).toContain(`# Result: passing since ${today()} (unit, ${head})`);
    expect(area()).toContain(
      `# Result: failing since ${today()} (unit, ${head}): fails as expected, D7`,
    );
    expect(result.stdout).not.toContain("no result for");
    expect(lastLine(result.stdout)).toBe("The run passed.");
  });

  it("exits 1 on saved reports with a failing test, and under --dry-run writes nothing", () => {
    const report = vitestReport("unit", [
      { file: "pkg/a.test.ts", titles: ["works"], status: "failed", message: "broke" },
    ]);
    const before = area();
    const out = marksExit(1, "unit", [report], "abc1234", "--dry-run");
    expect(lastLine(out)).toBe("The run failed: 1 test failed.");
    expect(area()).toBe(before);
    marksExit(1, "unit", [report], "abc1234");
    expect(area()).toContain(
      `# Result: failing since ${today()} (unit, abc1234): test 1 fails: broke`,
    );
  });
});

// Runs the tool until its runner started, sends the tool `signal`, and waits for its exit.
async function stopTool(signal: NodeJS.Signals, env: NodeJS.ProcessEnv, args = ["unit"]) {
  // In bin/, which the test repository's .gitignore leaves out.
  const pidFile = join(root, "bin", "runner.pid");
  const child = spawn(process.execPath, [SCRIPT, "--root", root, ...args], {
    cwd: root,
    env: { ...env, FAKE_PNPM_SLEEP: pidFile },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const exited = new Promise<number | null>((done) => child.on("exit", (code) => done(code)));
  while (!existsSync(pidFile) || !readFileSync(pidFile, "utf8"))
    await new Promise((r) => setTimeout(r, 20));
  const runner = Number(readFileSync(pidFile, "utf8"));
  const started = Date.now();
  child.kill(signal);
  const status = await exited;
  return { status, stdout, stderr, runner, took: Date.now() - started };
}

const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

// A status file as the tool's Vitest reporter writes it.
function runStatusFile(status: object): string {
  const path = join(root, "run-status.json.canned");
  writeFileSync(path, JSON.stringify(status));
  return path;
}

describe("scenario-marks exit status", () => {
  beforeEach(() => {
    writeScenarios(scenario("001", ['pkg/a.test.ts › "works"']));
    initRepo();
  });

  const passing = () =>
    canned("unit", [{ file: "pkg/a.test.ts", titles: ["works"], status: "passed" }]);

  // Every inconclusive run leaves the mark and the states alone, logs a row with the cause,
  // exits above 1 and names the cause last.
  function expectInconclusive(result: ReturnType<typeof tool>, cause: string, status = 3) {
    expect(result.status, result.stderr).toBe(status);
    expect(area()).toContain("# Result: not run yet");
    expect(existsSync(join(root, "scenarios", "test-states.json"))).toBe(false);
    expect(lastRow()).toContain(`| no: ${cause} |`);
    expect(lastLine(result.stdout)).toBe(`The run was inconclusive: ${cause}.`);
  }

  it("logs a part that wrote no report as inconclusive and exits 3 (TOOLS-362)", () => {
    expectInconclusive(
      tool(["unit"], fakeEnv({ FAKE_VITEST_STATUS: "1" })),
      "the run wrote no report",
    );
  });

  it("logs a runner exit above 1 as inconclusive and exits 3 (TOOLS-362)", () => {
    expectInconclusive(
      tool(["unit"], fakeEnv({ FAKE_VITEST_REPORT: passing(), FAKE_VITEST_STATUS: "2" })),
      "the command exited 2",
    );
  });

  it("logs a run whose test worker a signal stopped as inconclusive though the runner exited 1 (TOOLS-362)", () => {
    const status = runStatusFile({
      startedAt: "2026-12-15T10:00:00.000Z",
      endedAt: "2026-12-15T10:00:05.000Z",
      reason: "failed",
      signals: ["SIGTERM"],
    });
    expectInconclusive(
      tool(
        ["unit"],
        fakeEnv({
          FAKE_VITEST_REPORT: passing(),
          FAKE_VITEST_RUN_STATUS: status,
          FAKE_VITEST_STATUS: "1",
        }),
      ),
      "a signal (SIGTERM) stopped a test worker of pkg",
    );
  });

  it("logs a run as inconclusive when a Vitest status file has no end", () => {
    const status = runStatusFile({ startedAt: "2026-12-15T10:00:00.000Z" });
    expectInconclusive(
      tool(
        ["unit"],
        fakeEnv({
          FAKE_VITEST_REPORT: passing(),
          FAKE_VITEST_RUN_STATUS: status,
          FAKE_VITEST_STATUS: "1",
        }),
      ),
      "the Vitest run of pkg stopped before its end",
    );
  });

  it("logs a run as inconclusive when a Vitest status file names an interrupted end reason", () => {
    const status = runStatusFile({
      startedAt: "2026-12-15T10:00:00.000Z",
      endedAt: "2026-12-15T10:00:05.000Z",
      reason: "interrupted",
      signals: [],
    });
    expectInconclusive(
      tool(["unit"], fakeEnv({ FAKE_VITEST_REPORT: passing(), FAKE_VITEST_RUN_STATUS: status })),
      "the Vitest run of pkg was interrupted",
    );
  });

  it("marks a run that --bail ended after a failing test as red, though Vitest calls it interrupted", () => {
    // Vitest ends a run that --bail cancels with the reason "interrupted".
    const status = runStatusFile({
      startedAt: "2026-12-15T10:00:00.000Z",
      bail: 1,
      endedAt: "2026-12-15T10:00:05.000Z",
      reason: "interrupted",
      signals: [],
    });
    const red = canned("unit", [{ file: "pkg/a.test.ts", titles: ["works"], status: "failed" }]);
    const result = tool(
      ["unit"],
      fakeEnv({ FAKE_VITEST_REPORT: red, FAKE_VITEST_RUN_STATUS: status, FAKE_VITEST_STATUS: "1" }),
    );
    expect(result.status, result.stderr).toBe(1);
    expect(lastRow()).toContain("| yes | 0/1/0 |");
    expect(lastLine(result.stdout)).toBe("The run failed: 1 test failed.");
  });

  it("marks a run whose Vitest status file shows a whole run", () => {
    const status = runStatusFile({
      startedAt: "2026-12-15T10:00:00.000Z",
      endedAt: "2026-12-15T10:00:05.000Z",
      reason: "passed",
      signals: [],
    });
    const result = tool(
      ["unit"],
      fakeEnv({ FAKE_VITEST_REPORT: passing(), FAKE_VITEST_RUN_STATUS: status }),
    );
    expect(result.status, result.stderr).toBe(0);
    expect(lastRow()).toContain("| yes | 1/0/0 |");
  });

  it("logs a run whose report cannot be read as inconclusive, and lets a person log it again", () => {
    // A runner that a signal stopped while it wrote its report leaves half a report.
    const broken = join(root, "broken.json.canned");
    writeFileSync(broken, '{"testResults": [');
    const result = tool(["unit"], fakeEnv({ FAKE_VITEST_REPORT: broken, FAKE_VITEST_STATUS: "1" }));
    expect(result.status, result.stderr).toBe(3);
    expect(area()).toContain("# Result: not run yet");
    expect(existsSync(join(root, "scenarios", "test-states.json"))).toBe(false);
    const cause = "the report pkg/.scenario-reports/unit.json cannot be read";
    expect(lastRow()).toContain(`| no: ${cause}: `);
    expect(lastLine(result.stdout)).toMatch(`The run was inconclusive: ${cause}: `);
    // The run's record still names the run, so a person's verdict on it logs too.
    const verdict = tool(["unit", "--inconclusive", "the runner was stopped"]);
    expect(verdict.status, verdict.stderr).toBe(0);
    expect(lastRow()).toContain("| no: the runner was stopped | 0/0/0 |");
  });

  it("logs a run as inconclusive when a Playwright result was interrupted", () => {
    root = realpathSync(root);
    writeScenarios(scenario("001", ['example-app/e2e/tests/a.spec.mjs › "flow"']));
    const report = join(root, "interrupted.json.canned");
    writeFileSync(
      report,
      JSON.stringify({
        config: { rootDir: join(root, "example-app", "e2e", "tests") },
        suites: [
          {
            title: "a.spec.mjs",
            file: "a.spec.mjs",
            specs: [
              {
                title: "flow",
                file: "a.spec.mjs",
                tests: [
                  {
                    expectedStatus: "passed",
                    status: "skipped",
                    results: [{ status: "interrupted", errors: [] }],
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    expectInconclusive(
      tool(["example-app-e2e"], fakeEnv({ FAKE_PLAYWRIGHT_REPORT: report, FAKE_PNPM_STATUS: "1" })),
      "Playwright interrupted example-app/e2e/tests/a.spec.mjs › flow",
    );
  });

  it("logs a run as inconclusive when a signal stopped a Playwright worker", () => {
    root = realpathSync(root);
    writeScenarios(scenario("001", ['example-app/e2e/tests/a.spec.mjs › "flow"']));
    const report = join(root, "killed.json.canned");
    writeFileSync(
      report,
      JSON.stringify({
        config: { rootDir: join(root, "example-app", "e2e", "tests") },
        suites: [
          {
            title: "a.spec.mjs",
            file: "a.spec.mjs",
            specs: [
              {
                title: "flow",
                file: "a.spec.mjs",
                tests: [
                  {
                    expectedStatus: "passed",
                    status: "unexpected",
                    results: [
                      {
                        status: "failed",
                        errors: [
                          {
                            message:
                              "Error: worker process exited unexpectedly (code=null, signal=SIGKILL)",
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    expectInconclusive(
      tool(["example-app-e2e"], fakeEnv({ FAKE_PLAYWRIGHT_REPORT: report, FAKE_PNPM_STATUS: "1" })),
      "a signal (SIGKILL) stopped the Playwright worker of example-app/e2e/tests/a.spec.mjs › flow",
    );
  });

  it("logs a run as inconclusive when a child the tool started died by a signal", () => {
    expectInconclusive(
      tool(["unit"], fakeEnv({ FAKE_VITEST_REPORT: passing(), FAKE_PNPM_SIGNAL: "SIGTERM" })),
      "pnpm turbo run test --continue --concurrency=2 was stopped by SIGTERM",
    );
  });

  it("stops the runner, logs the run as inconclusive and exits 130 on Ctrl-C (TOOLS-362)", async () => {
    const result = await stopTool("SIGINT", fakeEnv({ FAKE_VITEST_REPORT: passing() }));
    expect(result.status, result.stderr).toBe(130);
    expect(gone(result.runner)).toBe(true);
    expect(area()).toContain("# Result: not run yet");
    expect(existsSync(join(root, "scenarios", "test-states.json"))).toBe(false);
    expect(lastRow()).toContain("| no: stopped by SIGINT |");
    expect(lastLine(result.stdout)).toBe(
      "Stopped by SIGINT: the run was inconclusive, and no mark changed.",
    );
  });

  it("writes every row through one logging function", async () => {
    // A marks run, a run without a report, a person's verdict, a stopped run and a run
    // without markers.
    expect(tool(["unit"], fakeEnv({ FAKE_VITEST_REPORT: passing() })).status).toBe(0);
    expect(tool(["unit"], fakeEnv({ FAKE_VITEST_STATUS: "1" })).status).toBe(3);
    expect(tool(["unit", "--inconclusive", "the laptop slept"]).status).toBe(0);
    expect((await stopTool("SIGINT", fakeEnv())).status).toBe(130);
    expect(tool(["unit", "--markers-off"], fakeEnv({ FAKE_VITEST_REPORT: passing() })).status).toBe(
      0,
    );
    const head = git("rev-parse", "--short", "HEAD");
    const rows = runLog().trim().split("\n").slice(4);
    const cells = rows.map((row) => row.split(" | ").slice(1, -1).join(" | "));
    expect(cells).toEqual([
      `${head} | unit | \`pnpm turbo run test --continue --concurrency=2\` | yes`,
      `${head} | unit | \`pnpm turbo run test --continue --concurrency=2\` | no: the run wrote no report`,
      `${head} | unit | \`pnpm turbo run test --continue --concurrency=2\` | no: the laptop slept`,
      `${head} | unit | \`pnpm turbo run test --continue --concurrency=2\` | no: stopped by SIGINT`,
      `${head} | unit | \`pnpm turbo run test --continue --concurrency=2\` | no: markers off, no mark changed`,
    ]);
    for (const row of rows)
      expect(row).toMatch(new RegExp(`^\\| ${today()} \\| .+ \\| \\d+/\\d+/\\d+ \\|$`));
  });

  it("stops the runner's own children when a signal reaches the tool alone", async () => {
    // As under `kill <tool>`: the signal reaches the tool, not its runner's process group.
    const worker = join(root, "bin", "worker.pid");
    const result = await stopTool(
      "SIGTERM",
      fakeEnv({ FAKE_PNPM_GRANDCHILD: worker, SCENARIO_MARKS_STOP_GRACE_MS: "500" }),
    );
    expect(result.status, result.stderr).toBe(143);
    expect(gone(result.runner)).toBe(true);
    // The killed worker's new parent reaps it soon after.
    const pid = Number(readFileSync(worker, "utf8"));
    for (let i = 0; i < 40 && !gone(pid); i++) await new Promise((r) => setTimeout(r, 50));
    expect(gone(pid)).toBe(true);
    expect(lastRow()).toContain("| no: stopped by SIGTERM |");
  });

  it("kills a runner that ignores the forwarded signal after the grace period", async () => {
    const result = await stopTool(
      "SIGTERM",
      fakeEnv({ FAKE_PNPM_IGNORE_SIGNALS: "1", SCENARIO_MARKS_STOP_GRACE_MS: "500" }),
    );
    expect(result.status, result.stderr).toBe(143);
    expect(result.took).toBeGreaterThanOrEqual(500);
    expect(gone(result.runner)).toBe(true);
    expect(lastRow()).toContain("| no: stopped by SIGTERM |");
  });

  it("keeps exit status 0 for an inconclusive verdict that a person logs", () => {
    const result = tool([
      "unit",
      "--inconclusive",
      "the laptop slept",
      "--command",
      "pnpm test",
      "--commit",
      "abc1234",
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(lastRow()).toContain("| no: the laptop slept |");
  });
});

// ---------- files that fail to load (STA-397) ----------

describe("scenario-marks test lines", () => {
  // A Vitest or Jest report entry for a file, with its own status and message.
  function fileReport(name: string, files: object[]): string {
    const path = join(root, `${name}.json`);
    writeFileSync(path, JSON.stringify({ testResults: files }));
    return path;
  }

  it("names a file that failed to load once, keeps its scenarios' marks and exits 1 (TOOLS-365)", () => {
    writeScenarios(
      scenario(
        "001",
        ['pkg/a.test.ts › "group > one"', 'pkg/a.test.ts › "group > two"'],
        "passing since 2026-01-02 (unit, 1111111)",
      ) +
        "\n" +
        scenario("002", ['pkg/b.test.ts › "works"']),
    );
    const report = fileReport("unit", [
      {
        name: join(root, "pkg/a.test.ts"),
        status: "failed",
        message:
          "Failed to load url ./missing-module.js (resolved id: ./missing-module.js) in pkg/a.test.ts. Does the file exist?\n    at loadAndTransform",
        assertionResults: [],
      },
      {
        name: join(root, "pkg/b.test.ts"),
        status: "passed",
        message: "",
        assertionResults: [
          { ancestorTitles: [], title: "works", status: "passed", failureMessages: [] },
        ],
      },
    ]);
    const out = marksExit(1, "unit", [report], "abc1234");
    const named = out.split("\n").filter((l) => l.includes("pkg/a.test.ts"));
    expect(named).toEqual([
      "pkg/a.test.ts failed to load: Failed to load url ./missing-module.js (resolved id: ./missing-module.js) in pkg/a.test.ts. Does the file exist?",
    ]);
    expect(out).not.toContain("no result for");
    expect(area()).toContain("# Result: passing since 2026-01-02 (unit, 1111111)");
    expect(area()).toContain("# Result: passing since " + today() + " (unit, abc1234)");
    expect(lastLine(out)).toBe("The run failed: 1 file failed to load.");
  });

  it("prints the message of a file that failed after its tests ran, and exits 1", () => {
    writeScenarios(scenario("001", ['pkg/a.test.ts › "works"']));
    const report = fileReport("unit", [
      {
        name: join(root, "pkg/a.test.ts"),
        status: "failed",
        message: "Error: afterAll broke\n    at stack",
        assertionResults: [
          { ancestorTitles: [], title: "works", status: "passed", failureMessages: [] },
        ],
      },
    ]);
    const out = marksExit(1, "unit", [report], "abc1234");
    expect(out).toContain("pkg/a.test.ts failed after its tests ran: Error: afterAll broke");
    expect(area()).toContain(`# Result: passing since ${today()} (unit, abc1234)`);
    expect(lastLine(out)).toBe("The run failed: 1 file failed after the tests ran.");
  });

  // main holds `onMain`; the branch "feature" changes the scenarios to `onBranch`.
  function branch(onMain: string, onBranch: string, commit = true): void {
    writeScenarios(onMain);
    initRepo();
    git("checkout", "-q", "-b", "feature");
    writeScenarios(onBranch);
    if (commit) git("commit", "-q", "-am", "feature");
  }

  const groupWorks = () =>
    canned("unit", [{ file: "pkg/a.test.ts", titles: ["group", "works"], status: "passed" }]);

  it("lists the branch's own line with the wrong separator, names the runner's name and exits 1 (TOOLS-363)", () => {
    branch(
      scenario("001", ['pkg/a.test.ts › "group > works"']),
      scenario("001", ['pkg/a.test.ts › "group > works"']) +
        "\n" +
        scenario("002", ['pkg/a.test.ts › "group › works"']),
    );
    const result = tool(
      ["unit", "--", "pkg/a.test.ts"],
      fakeEnv({ FAKE_VITEST_REPORT: groupWorks() }),
    );
    expect(result.status, result.stderr).toBe(1);
    const out = result.stdout;
    expect(out).toContain(
      'Test lines of this branch without a result:\nscenarios/area.md:16: [AREA-002] no result for pkg/a.test.ts › group › works\n  the runner reports: pkg/a.test.ts › "group > works"',
    );
    expect(out).not.toContain("Test lines from main without a result:\nscenarios");
    expect(lastLine(out)).toBe("The run failed: 1 test line of this branch has no result.");
  });

  it("lists an inherited unmatched line apart and keeps exit 0 (TOOLS-364)", () => {
    const stale = scenario("002", ['pkg/a.test.ts › "group > renamed long ago"']);
    branch(
      scenario("001", ['pkg/a.test.ts › "group > works"']) + "\n" + stale,
      scenario("001", ['pkg/a.test.ts › "group > works"'], "not run yet") + "\n" + stale + "\n",
    );
    const result = tool(
      ["unit", "--", "pkg/a.test.ts"],
      fakeEnv({ FAKE_VITEST_REPORT: groupWorks() }),
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      "Test lines from main without a result:\nscenarios/area.md:16: [AREA-002] no result for pkg/a.test.ts › group > renamed long ago",
    );
    expect(result.stdout).not.toContain("Test lines of this branch without a result:");
    expect(lastLine(result.stdout)).toBe("The run passed.");
  });

  it("treats every unmatched line as inherited, and says so, when no merge base resolves", () => {
    branch(
      scenario("001", ['pkg/a.test.ts › "group > works"']),
      scenario("001", ['pkg/a.test.ts › "group > works"', 'pkg/a.test.ts › "group › works"']),
    );
    git("branch", "-q", "-D", "main");
    const result = tool(["unit"], fakeEnv({ FAKE_VITEST_REPORT: groupWorks() }));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      "No merge base with main resolves, so every test line counts as inherited.\nscenarios/area.md:7: [AREA-001] no result for pkg/a.test.ts › group › works",
    );
  });

  it("counts a line that main gained during a rebase as inherited", () => {
    const base = scenario("001", ['pkg/a.test.ts › "group > works"']);
    const gained = scenario("002", ['pkg/a.test.ts › "group › gained on main"']);
    branch(base, base + "\n" + scenario("003", ['pkg/a.test.ts › "group > works"']));
    git("checkout", "-q", "main");
    writeScenarios(base + "\n" + gained);
    git("commit", "-q", "-am", "main gains a line");
    git("checkout", "-q", "feature");
    const rebase = spawnSync("git", ["rebase", "-q", "main"], { cwd: root, encoding: "utf8" });
    // The two sides add different scenarios at the same place, so a person merges them.
    if (rebase.status !== 0) {
      writeScenarios(
        base + "\n" + gained + "\n" + scenario("003", ['pkg/a.test.ts › "group > works"']),
      );
      git("add", ".");
      spawnSync("git", ["-c", "core.editor=true", "rebase", "--continue"], { cwd: root });
    }
    const result = tool(["unit"], fakeEnv({ FAKE_VITEST_REPORT: groupWorks() }));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      "Test lines from main without a result:\nscenarios/area.md:16: [AREA-002] no result for pkg/a.test.ts › group › gained on main",
    );
  });

  it("counts an uncommitted new line as the branch's own", () => {
    branch(
      scenario("001", ['pkg/a.test.ts › "group > works"']),
      scenario("001", ['pkg/a.test.ts › "group > works"', 'pkg/a.test.ts › "group > missing"']),
      false,
    );
    const result = tool(["unit"], fakeEnv({ FAKE_VITEST_REPORT: groupWorks() }));
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain(
      "Test lines of this branch without a result:\nscenarios/area.md:7: [AREA-001] no result for pkg/a.test.ts › group > missing",
    );
  });

  it("counts an own line under a name pattern only when the pattern matches it", () => {
    root = realpathSync(root);
    const spec = 'e2e/tests/a.spec.mjs › "flow › ';
    branch(
      scenario("001", [`${spec}opens"`]),
      scenario("001", [`${spec}opens"`, `${spec}closes"`, `${spec}opens twice"`]),
    );
    // Playwright leaves a test that --grep filters out of its report.
    const report = join(root, "grep.json.canned");
    writeFileSync(
      report,
      JSON.stringify({
        config: { rootDir: join(root, "e2e", "tests") },
        suites: [
          {
            title: "a.spec.mjs",
            file: "a.spec.mjs",
            suites: [
              {
                title: "flow",
                file: "a.spec.mjs",
                specs: [
                  {
                    title: "opens",
                    file: "a.spec.mjs",
                    tests: [{ status: "expected", results: [{ status: "passed", errors: [] }] }],
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    const result = tool(
      ["e2e", "--", "--grep", "opens"],
      fakeEnv({ FAKE_PLAYWRIGHT_REPORT: report }),
    );
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain("no result for e2e/tests/a.spec.mjs › flow › opens twice");
    expect(result.stdout).not.toContain("flow › closes");
  });

  it("keeps the exit status of a red, an inconclusive and an own-line run under --dry-run", () => {
    branch(
      scenario("001", ['pkg/a.test.ts › "group > works"']),
      scenario("001", ['pkg/a.test.ts › "group > works"', 'pkg/a.test.ts › "group > missing"']),
    );
    const before = area();
    const own = tool(["unit", "--dry-run"], fakeEnv({ FAKE_VITEST_REPORT: groupWorks() }));
    expect(own.status, own.stderr).toBe(1);
    const red = tool(
      ["unit", "--dry-run"],
      fakeEnv({
        FAKE_VITEST_REPORT: canned("red", [
          { file: "pkg/a.test.ts", titles: ["group", "works"], status: "failed", message: "x" },
        ]),
        FAKE_VITEST_STATUS: "1",
      }),
    );
    expect(red.status, red.stderr).toBe(1);
    const broken = tool(["unit", "--dry-run"], fakeEnv({ FAKE_VITEST_STATUS: "2" }));
    expect(broken.status, broken.stderr).toBe(3);
    expect(area()).toBe(before);
    expect(runLog()).not.toContain("| unit |");
  });

  it("reads a Playwright spec that failed to load from the report's errors", () => {
    root = realpathSync(root);
    writeScenarios(scenario("001", ['e2e/a.spec.mjs › "flow"']));
    const report = join(root, "e2e.json");
    writeFileSync(
      report,
      JSON.stringify({
        config: { rootDir: join(root, "e2e") },
        suites: [],
        errors: [
          {
            message: `Error: Cannot find module '${root}/e2e/missing.mjs' imported from ${root}/e2e/a.spec.mjs`,
            location: { file: "<anonymous>", line: 1, column: 1 },
          },
        ],
      }),
    );
    const none = join(root, "none.json");
    writeFileSync(
      none,
      JSON.stringify({
        config: { rootDir: join(root, "e2e") },
        suites: [],
        errors: [{ message: "Error: No tests found." }],
      }),
    );
    // A part whose test files match no spec loads nothing and fails nothing.
    expect(marksExit(0, "e2e", [none], "abc1234")).not.toContain("failed to load");
    const out = marksExit(1, "e2e", [report], "abc1234");
    expect(out).toContain(
      `e2e/a.spec.mjs failed to load: Error: Cannot find module '${root}/e2e/missing.mjs' imported from ${root}/e2e/a.spec.mjs`,
    );
    expect(area()).toContain("# Result: not run yet");
  });
});

// ---------- the run without markers (STA-397) ----------

// The tool's exports, which the tests of the matcher, the line reader and the classifier use.
const tool397 = (await import(pathToFileURL(SCRIPT).href)) as {
  matchesRecorded: (recorded: string, actual: string) => boolean;
  failsWithLines: (s: { tests: { ref: string }[]; failsWith: string[] }) => Map<string, string[]>;
  classify: (r: Record<string, unknown>) => { outcome: string; failure: string };
};

// A scenario about known failures: a defect and one "# Fails with:" line per entry.
function knownScenario(id: string, tests: string[], failsWith: string[] = []): string {
  return scenario(id, tests).replace(
    "  # Intent: confirmed\n",
    `  # Intent: confirmed\n  # Defect: D${id}. It breaks.\n${failsWith.map((f) => `  # Fails with: ${f}\n`).join("")}`,
  );
}

const off = { expectedFailure: true, markersOff: true };

describe("scenario-marks markers off", () => {
  function run(results: Result[], scenarios: string, args: string[] = []) {
    writeScenarios(scenarios);
    initRepo();
    return tool(
      ["unit", "--markers-off", ...args],
      fakeEnv({ FAKE_VITEST_REPORT: canned("unit-markers-off", results), FAKE_VITEST_STATUS: "1" }),
    );
  }

  it("reports each known failure as failing for its recorded reason and exits 0 (TOOLS-366)", () => {
    const result = run(
      [
        {
          file: "pkg/a.test.ts",
          titles: ["group", "known"],
          status: "failed",
          message:
            "AssertionError: expected 1 to be 2 // Object.is equality\n    at pkg/a.test.ts:4:15",
          meta: off,
        },
        {
          file: "pkg/a.test.ts",
          titles: ["other"],
          status: "failed",
          message:
            "\u001b[31mAssertionError: expected 'Read 1 file; 1 could not be read; none…' to contain '1 has no bytes'\u001b[39m",
          meta: off,
        },
        { file: "pkg/a.test.ts", titles: ["plain"], status: "passed" },
      ],
      knownScenario(
        "001",
        ['pkg/a.test.ts › "group > known"', 'pkg/a.test.ts › "other"'],
        [
          'a.test.ts › "group > known": expected 1 to be 2 // Object.is equality',
          "pkg/a.test.ts › \"other\": expected 'Read 1 file; 1 could not be read; none…' to contain '1 has no bytes'",
        ],
      ),
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      "Known failures without their markers:\n[AREA-001] pkg/a.test.ts › group > known: same\n[AREA-001] pkg/a.test.ts › other: same\n",
    );
    expect(lastLine(result.stdout)).toBe(
      "The run passed: every known failure fails for its recorded reason.",
    );
    const [call] = calls();
    expect(call.args).toContain(
      `--reporter=${join(CHECKOUT, "scripts", "vitest-markers-off-reporter.mjs")}`,
    );
    expect(call.args).toContain("--outputFile.json=.scenario-reports/unit-markers-off.json");
  });

  const known = (message: string, extra: Partial<Result> = {}): Result => ({
    file: "pkg/a.test.ts",
    titles: ["known"],
    status: "failed",
    message,
    meta: off,
    ...extra,
  });
  const recorded = (failure: string) =>
    knownScenario("001", ['pkg/a.test.ts › "known"'], [`a.test.ts › "known": ${failure}`]);

  it("reports a different failure with both failures (TOOLS-367)", () => {
    const result = run(
      [known("AssertionError: expected 1 to be 3 // Object.is equality")],
      recorded("expected 1 to be 2 // Object.is equality"),
    );
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain(
      "[AREA-001] pkg/a.test.ts › known: different\n  recorded: expected 1 to be 2 // Object.is equality\n  actual:   AssertionError: expected 1 to be 3 // Object.is equality",
    );
    expect(lastLine(result.stdout)).toBe("The run failed: 1 known failure was not confirmed.");
  });

  it("reports a timeout as timed out (TOOLS-367)", () => {
    const result = run(
      [
        known(
          "Error: Test timed out in 5000ms.\nIf this is a long-running test, pass a timeout value.",
        ),
      ],
      recorded("expected 1 to be 2"),
    );
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain(
      "[AREA-001] pkg/a.test.ts › known: timed out\n  Error: Test timed out in 5000ms.",
    );
  });

  it("reports a setup failure as failing in setup (TOOLS-367)", () => {
    const result = run(
      [
        known("", {
          status: "skipped",
          meta: { expectedFailure: true, setupError: "left dirty by an earlier test" },
        }),
      ],
      recorded("expected 1 to be 2"),
    );
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain(
      "[AREA-001] pkg/a.test.ts › known: failing in setup\n  left dirty by an earlier test",
    );
  });

  it("reports a passing known failure as passing (TOOLS-367)", () => {
    const result = run([known("", { status: "passed" })], recorded("expected 1 to be 2"));
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain(
      "[AREA-001] pkg/a.test.ts › known: passing, so the known defect may be fixed",
    );
  });

  it("reports a timeout as timed out though the recorded line names a timeout (TOOLS-367)", () => {
    const result = run(
      [known("Error: Test timed out in 5000ms.")],
      recorded("Error: Test timed out in 5000ms."),
    );
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain("[AREA-001] pkg/a.test.ts › known: timed out");
    expect(result.stdout).not.toContain(": same");
  });

  it("reports a known failure once per scenario that cites it, each against its own line", () => {
    const result = run(
      [known("AssertionError: expected 1 to be 2")],
      recorded("expected 1 to be 2") +
        "\n" +
        knownScenario("002", ['pkg/a.test.ts › "known"'], ['"known": expected 1 to be 3']),
    );
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain("[AREA-001] pkg/a.test.ts › known: same");
    expect(result.stdout).toContain(
      "[AREA-002] pkg/a.test.ts › known: different\n  recorded: expected 1 to be 3",
    );
  });

  it("counts each known failure once in its summary, however many scenarios cite it", () => {
    const result = run(
      [
        known("AssertionError: expected 1 to be 2"),
        { ...known("AssertionError: expected 3 to be 4"), titles: ["other"] },
      ],
      recorded("expected 1 to be 2") +
        "\n" +
        knownScenario(
          "002",
          ['pkg/a.test.ts › "known"', 'pkg/a.test.ts › "other"'],
          ['"known": expected 1 to be 2', '"other": expected 3 to be 5'],
        ),
    );
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain(
      "2 known failures, with 3 outcomes for the scenarios that cite them: 2 same, 1 different; 0 unexpected failures.",
    );
    expect(lastLine(result.stdout)).toBe("The run failed: 1 known failure was not confirmed.");
  });

  it("reports a known failure that no scenario cites as not recorded", () => {
    const result = run(
      [
        known("AssertionError: expected 1 to be 2\n    at stack"),
        {
          file: "pkg/a.test.ts",
          titles: ["uncited"],
          status: "failed",
          message: "boom",
          meta: off,
        },
      ],
      recorded("expected 1 to be 2"),
    );
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain(
      'pkg/a.test.ts › uncited (no scenario cites it): not recorded\n  # Fails with: pkg/a.test.ts › "uncited": boom',
    );
  });

  it("prints a ready line for a known failure whose scenario records none (TOOLS-367)", () => {
    const result = run(
      [known(`AssertionError: ${"x".repeat(300)}`)],
      knownScenario("001", ['pkg/a.test.ts › "known"']),
    );
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain("[AREA-001] pkg/a.test.ts › known: not recorded\n");
    const ready = result.stdout.split("\n").find((l) => l.startsWith("  # Fails with:")) ?? "";
    expect(ready).toMatch(/^ {2}# Fails with: pkg\/a\.test\.ts › "known": AssertionError: x+…$/);
    expect(ready.trim()).toHaveLength(200);
  });

  it("reports an unmarked failing test as an unexpected failure and exits 1", () => {
    const result = run(
      [
        known("AssertionError: expected 1 to be 2"),
        { file: "pkg/a.test.ts", titles: ["plain"], status: "failed", message: "Error: broke" },
      ],
      recorded("expected 1 to be 2"),
    );
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain("Unexpected failure: pkg/a.test.ts › plain: Error: broke");
    expect(lastLine(result.stdout)).toBe("The run failed: 1 test without a marker failed.");
  });

  it("reads a stored expected failure as known when the test runs without a marker", () => {
    writeFileSync(
      join(root, "scenarios", "test-states.json"),
      JSON.stringify({
        "pkg/a.test.ts › known": {
          status: "failing",
          expected: true,
          tier: "unit",
          commit: "1111111",
          date: "2026-01-02",
        },
      }),
    );
    const result = run(
      [{ file: "pkg/a.test.ts", titles: ["known"], status: "passed" }],
      recorded("expected 1 to be 2"),
    );
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain("[AREA-001] pkg/a.test.ts › known: passing");
  });

  it("logs an inconclusive run when a known Vitest failure kept its marker", () => {
    const result = run(
      [known("", { status: "passed", meta: { expectedFailure: true } })],
      recorded("expected 1 to be 2"),
    );
    expect(result.status, result.stderr).toBe(3);
    expect(lastRow()).toContain("| no: markers off, the markers stayed on in pkg/a.test.ts |");
  });

  it("writes no mark, no test state, no run record and no scenario file, and logs one markers-off row (TOOLS-368)", () => {
    const result = run(
      [known("AssertionError: expected 1 to be 2")],
      recorded("expected 1 to be 2"),
    );
    expect(result.status, result.stderr).toBe(0);
    expect(git("status", "--porcelain")).toBe("M scenarios/run-log.md");
    expect(existsSync(join(root, ".scenario-reports", "unit.run.json"))).toBe(false);
    expect(existsSync(join(root, "pkg", ".scenario-reports", "unit-markers-off.json"))).toBe(true);
    const rows = runLog().trim().split("\n").slice(4);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain(
      "| unit | `pnpm turbo run test --continue --concurrency=2` | no: markers off, no mark changed | 0/1/0 |",
    );
  });

  it("leaves the working tree unchanged outside the run log when Ctrl-C stops the run (TOOLS-368)", async () => {
    writeScenarios(recorded("expected 1 to be 2"));
    initRepo();
    const result = await stopTool("SIGINT", fakeEnv(), ["unit", "--markers-off"]);
    expect(result.status, result.stderr).toBe(130);
    expect(gone(result.runner)).toBe(true);
    expect(git("status", "--porcelain")).toBe("M scenarios/run-log.md");
    expect(lastRow()).toContain("| no: markers off, stopped by SIGINT |");
  });

  it("refuses the aws tier, the example-app-e2e-cloud tier and a -t pattern before any test runs (TOOLS-369)", () => {
    writeScenarios(recorded("expected 1 to be 2"));
    initRepo();
    const before = runLog();
    for (const [args, reason] of [
      [
        ["aws", "--markers-off"],
        "A run without markers refuses the aws tier, because it runs against a cloud.",
      ],
      [
        ["example-app-e2e-cloud", "--markers-off"],
        "A run without markers refuses the example-app-e2e-cloud tier, because it runs against a cloud.",
      ],
      [
        ["unit", "--markers-off", "--", "-t", "known"],
        "A run without markers runs every test of each file it runs, so it takes no -t. Name test files after -- instead.",
      ],
    ] as const) {
      const result = tool([...args]);
      expect(result.status).toBe(2);
      expect(result.stderr.trim()).toBe(reason);
    }
    expect(calls()).toEqual([]);
    expect(runLog()).toBe(before);
  });

  it("refuses --markers-off with --reports or --inconclusive", () => {
    writeScenarios(recorded("expected 1 to be 2"));
    initRepo();
    const report = vitestReport("unit", [known("x")]);
    for (const extra of [
      ["--reports", report],
      ["--inconclusive", "slept"],
    ]) {
      const result = tool(["unit", "--markers-off", ...extra, "--command", "vitest run"]);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(
        "A run without markers runs its tier, so it takes no --reports or --inconclusive.",
      );
    }
  });

  it("prints the help with --markers-off and the exit statuses", () => {
    const result = tool(["--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("scenario-marks <tier> --markers-off");
    expect(result.stdout).toContain("Exit status, with the verdict on the last line:");
    expect(result.stdout).toMatch(/^ {2}3 {5}an inconclusive run/m);
  });
});

describe("scenario-marks markers off, the browser tier", () => {
  beforeEach(() => {
    mkdirSync(join(root, "packages", "client"), { recursive: true });
    writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    writeFileSync(
      join(root, "packages", "client", "package.json"),
      JSON.stringify({
        name: "@starkeep/client",
        scripts: {
          "test:browser":
            "vitest run --config vitest.browser.config.ts && playwright test --config playwright.shell.config.ts",
        },
      }),
    );
    writeScenarios(scenario("001", ['packages/client/a.test.ts › "works"']));
    initRepo();
  });

  it("passes the markers-off reporter to every Vitest part, the browser tier's included", () => {
    tool(["browser", "--markers-off"], fakeEnv());
    const vitestCall = calls().find((c) => c.args.includes("vitest"));
    expect(vitestCall?.args).toContain(
      `--reporter=${join(CHECKOUT, "scripts", "vitest-markers-off-reporter.mjs")}`,
    );
    expect(vitestCall?.args).toContain(
      `--outputFile.json=${join(root, ".scenario-reports", "browser-markers-off-1.json")}`,
    );
    const playwrightCall = calls().find((c) => c.args.includes("playwright"));
    expect(playwrightCall?.playwrightOutput).toBe(
      join(root, ".scenario-reports", "browser-markers-off-2.json"),
    );
  });
});

describe("scenario-marks markers off, its parts", () => {
  it("matches a recorded failure across white space, ANSI codes, stack frames and elisions", () => {
    const { matchesRecorded } = tool397;
    const actual =
      "\u001b[31mAssertionError: broken: expected 'Read 1 file; 1 could not be read; non…' to contain '1 has no bytes'\u001b[39m\n    at Object.<anonymous> (a.test.ts:3:4)\n ❯ a.test.ts:3:4";
    expect(
      matchesRecorded(
        "expected 'Read 1 file; 1 could not   be read; non…' to contain '1 has no bytes'",
        actual,
      ),
    ).toBe(true);
    expect(
      matchesRecorded("broken: expected 'Read 1 file…' to contain '1 has no bytes'", actual),
    ).toBe(true);
    expect(matchesRecorded("expected 'Read 1 file; 1 could not…", actual)).toBe(true);
    expect(matchesRecorded("expected 'Read 1 file; 1 could not...", actual)).toBe(true);
    expect(matchesRecorded("expected 'Read 2 files", actual)).toBe(false);
    expect(
      matchesRecorded("expected 200 to be 403", "AssertionError: expected 200 to be 404"),
    ).toBe(false);
    expect(matchesRecorded("", "anything")).toBe(false);
  });

  it("assigns each recorded line to its test by path, base name or bare name", () => {
    const { failsWithLines } = tool397;
    const lines = failsWithLines({
      tests: [
        { ref: "pkg/__tests__/a.test.ts › group > one" },
        { ref: "pkg/__tests__/a.test.ts › group > two" },
        { ref: "mobile/b.test.tsx › screen › shows it" },
      ],
      failsWith: [
        'pkg/__tests__/a.test.ts › "group > one": expected 1 to be 2',
        'a.test.ts › "group > two": expected 3 to be 4',
        '"group > one": expected 5 to be 6',
        'mobile/b.test.tsx › "screen › shows it": Expected: "a"',
        'other.test.ts › "nothing": ignored',
      ],
    });
    expect(Object.fromEntries(lines)).toEqual({
      "pkg/__tests__/a.test.ts › group > one": ["expected 1 to be 2", "expected 5 to be 6"],
      "pkg/__tests__/a.test.ts › group > two": ["expected 3 to be 4"],
      "mobile/b.test.tsx › screen › shows it": ['Expected: "a"'],
    });
  });

  it("classifies timeouts, setup failures and passes of each runner", () => {
    const { classify } = tool397;
    const outcome = (r: Record<string, unknown>) => classify(r).outcome;
    expect(
      outcome({ runner: "vitest", status: "fail", message: "Error: Test timed out in 100ms." }),
    ).toBe("timed out");
    expect(
      outcome({ runner: "vitest", status: "fail", message: "Error: Hook timed out in 100ms." }),
    ).toBe("failing in setup");
    expect(outcome({ runner: "vitest", status: "skip", meta: { setupError: "broke" } })).toBe(
      "failing in setup",
    );
    expect(outcome({ runner: "vitest", status: "skip", meta: {} })).toBe("skipped");
    expect(outcome({ runner: "vitest", status: "pass" })).toBe("passing");
    expect(outcome({ runner: "vitest", status: "fail", message: "expected 1 to be 2" })).toBe(
      "failing",
    );
    expect(
      outcome({
        runner: "jest",
        status: "fail",
        message: 'thrown: "Exceeded timeout of 5000 ms for a test.',
      }),
    ).toBe("timed out");
    expect(
      outcome({
        runner: "jest",
        status: "fail",
        message: 'thrown: "Exceeded timeout of 5000 ms for a hook.',
      }),
    ).toBe("failing in setup");
    expect(
      outcome({
        runner: "jest",
        status: "fail",
        message:
          "Error: broke\n    at _callCircusHook (node_modules/jest-circus/build/run.js:281:40)",
      }),
    ).toBe("failing in setup");
    expect(
      outcome({
        runner: "jest",
        status: "fail",
        message:
          "Error: broke\n    at _callCircusTest (node_modules/jest-circus/build/run.js:316:40)",
      }),
    ).toBe("failing");
    expect(
      outcome({
        runner: "playwright",
        marked: true,
        status: "fail",
        attempt: "timedOut",
        message: "Test timeout of 100ms exceeded.",
      }),
    ).toBe("timed out");
    expect(
      outcome({
        runner: "playwright",
        marked: false,
        status: "fail",
        attempt: "failed",
        message: "Error: in beforeEach",
      }),
    ).toBe("failing in setup");
    expect(
      outcome({
        runner: "playwright",
        marked: true,
        status: "pass",
        attempt: "failed",
        message: "expected 1 to be 2",
      }),
    ).toBe("failing");
    expect(outcome({ runner: "playwright", marked: true, status: "fail", attempt: "passed" })).toBe(
      "passing",
    );
    expect(outcome({ loadFailure: "Cannot find module" })).toBe("failing in setup");
  });
});
