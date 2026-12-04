/**
 * scripts/scenario-marks.mjs, which writes the scenarios' result marks from
 * Vitest and Playwright JSON reports by the rules in scenarios/README.md.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
