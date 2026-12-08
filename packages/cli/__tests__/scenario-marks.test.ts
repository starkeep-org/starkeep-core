/**
 * scripts/scenario-marks.mjs, which writes the scenarios' result marks from
 * Vitest and Playwright JSON reports by the rules in scenarios/README.md.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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
      })),
    })),
  };
  const path = join(root, `${name}.json`);
  writeFileSync(path, JSON.stringify(report));
  return path;
}

function marks(tier: string, reports: string[], commit: string, ...extra: string[]) {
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
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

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
    marks("unit", [report], "abc1234");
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
    marks(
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
    marks(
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
if (args.includes("build")) process.exit(0);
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
process.exit(Number(process.env.FAKE_PNPM_STATUS ?? "0"));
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
    if (key.startsWith("STARKEEP_AWS_") || key === "VITEST_MAX_WORKERS") delete env[key];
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

  it("warns while the merge driver for scenario marks is not installed", () => {
    const before = tool(["unit"], fakeEnv({ FAKE_VITEST_REPORT: passing() }));
    expect(before.stderr).toContain("pnpm scenario-marks install-merge-driver");
    const install = tool(["install-merge-driver"]);
    expect(install.status, install.stderr).toBe(0);
    expect(git("config", "--get", "merge.scenario-marks.driver")).toBe(
      "node scripts/scenario-marks.mjs merge-driver %O %A %B %P",
    );
    const after = tool(["unit"], fakeEnv({ FAKE_VITEST_REPORT: passing() }));
    expect(after.stderr).not.toContain("install-merge-driver");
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
    marks(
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
});

// ---------- the merge driver (STA-323) ----------

describe("scenario-marks merge driver", () => {
  const entry = (status: string, date: string, commit: string) => ({
    status,
    tier: "unit",
    commit,
    date,
  });

  function driver(path: string, base: string, ours: string, theirs: string) {
    const files = ["base", "ours", "theirs"].map((n) => join(root, `${n}.tmp`));
    [base, ours, theirs].forEach((text, i) => writeFileSync(files[i], text));
    const result = spawnSync(process.execPath, [SCRIPT, "merge-driver", ...files, path], {
      cwd: root,
      encoding: "utf8",
    });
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

  it("keeps the first run of a shared state, the latest of different states, and failing on a tie", () => {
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
      newer: entry("passing", "2026-12-07", "7777777"),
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
    git("config", "merge.scenario-marks.driver", `node ${SCRIPT} merge-driver %O %A %B %P`);
    git("checkout", "-q", "-b", "feature");
    marks(
      "unit",
      [vitestReport("unit", [{ file: "pkg/a.test.ts", titles: ["works"], status: "passed" }])],
      "aaaaaaa",
    );
    rmSync(join(root, "unit.json"));
    git("commit", "-q", "-am", "feature run");
    git("checkout", "-q", "main");
    marks(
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
    // Same day, different states: the failing state wins in both files.
    expect(area()).toContain(
      `# Result: failing since ${today()} (aws, bbbbbbb): test 1 fails: boom`,
    );
    const states = JSON.parse(readFileSync(join(root, "scenarios", "test-states.json"), "utf8"));
    expect(states["pkg/a.test.ts › works"].commit).toBe("bbbbbbb");
    expect(runLog()).toContain("| aaaaaaa | unit |");
    expect(runLog()).toContain("| bbbbbbb | aws |");
  });
});
