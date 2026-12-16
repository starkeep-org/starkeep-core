/**
 * scripts/scenario-marks.mjs against the real test runners: the real tool runs the
 * `example-app-unit` tier through the real pnpm on a temporary checkout whose example app
 * links this checkout's Vitest. These tests guard what the tool assumes of the runners.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const CHECKOUT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const SCRIPT = join(CHECKOUT, "scripts", "scenario-marks.mjs");
const VITEST = realpathSync(join(CHECKOUT, "node_modules", "vitest"));

let root: string;

const git = (...args: string[]) => {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

// The tool's environment, without the variables of the Vitest run that runs this file.
function env(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !k.startsWith("VITEST") && k !== "NODE_OPTIONS" && k !== "TEST",
    ),
  );
}

function writeTest(name: string, text: string): void {
  writeFileSync(join(root, "example-app", "tests", name), text);
}

function writeScenarios(body: string): void {
  writeFileSync(join(root, "scenarios", "area.md"), `# Area\n\n${body}`);
}

function scenario(id: string, tests: string[], extra: string[] = []): string {
  return [
    "```gherkin",
    `Scenario: [AREA-${id}] A member sees the outcome`,
    "  # Intent: confirmed",
    ...tests.map((t) => `  # Test: example-app/tests/${t}`),
    "  # Result: not run yet",
    ...extra.map((e) => `  ${e}`),
    "  Given a member",
    "  When the member acts",
    "  Then the member sees the outcome",
    "```",
    "",
  ].join("\n");
}

function commitAll(): void {
  git("add", ".");
  git("commit", "-q", "-m", "fixture");
}

function tool(...args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, "--root", root, "example-app-unit", ...args], {
    cwd: root,
    env: env(),
    encoding: "utf8",
  });
}

const area = () => readFileSync(join(root, "scenarios", "area.md"), "utf8");
const lastRow = () =>
  readFileSync(join(root, "scenarios", "run-log.md"), "utf8")
    .trim()
    .split("\n")
    .pop() ?? "";
const lastLine = (out: string) => out.trim().split("\n").pop() ?? "";
const report = () =>
  JSON.parse(
    readFileSync(join(root, "example-app", ".scenario-reports", "example-app-unit.json"), "utf8"),
  );

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "scenario-marks-runners-")));
  mkdirSync(join(root, "scenarios"));
  writeFileSync(
    join(root, "scenarios", "run-log.md"),
    "# Run log\n\n| Date | Commit | Tier | Command | Conclusive | Result |\n| --- | --- | --- | --- | --- | --- |\n",
  );
  const app = join(root, "example-app");
  mkdirSync(join(app, "tests"), { recursive: true });
  mkdirSync(join(app, "node_modules", ".bin"), { recursive: true });
  symlinkSync(VITEST, join(app, "node_modules", "vitest"));
  const bin = join(app, "node_modules", ".bin", "vitest");
  writeFileSync(
    bin,
    `#!/bin/sh\nexec "${process.execPath}" "${join(VITEST, "vitest.mjs")}" "$@"\n`,
  );
  chmodSync(bin, 0o755);
  writeFileSync(
    join(app, "package.json"),
    JSON.stringify({ name: "example-app", private: true, scripts: { test: "vitest run" } }),
  );
  writeFileSync(
    join(app, "vitest.config.mjs"),
    'export default { test: { include: ["tests/**/*.test.ts"], pool: "forks" } };\n',
  );
  writeFileSync(join(root, ".gitignore"), ".scenario-reports/\nnode_modules/\n");
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("config", "commit.gpgsign", "false");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("real runners", () => {
  it("a real Vitest run reports a failing it.fails test as passed with no message", () => {
    writeTest(
      "a.test.ts",
      'import { expect, it } from "vitest";\n// D1\nit.fails("known", () => {\n  expect(1).toBe(2);\n});\n',
    );
    writeScenarios(scenario("001", ['a.test.ts › "known"'], ["# Defect: D1. It breaks."]));
    commitAll();
    const result = tool();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const [file] = report().testResults;
    expect(file.assertionResults[0].status).toBe("passed");
    expect(file.assertionResults[0].failureMessages).toEqual([]);
    expect(area()).toContain(": fails as expected, D1");
  });

  it("a real Vitest run whose worker a signal stopped reads as inconclusive (TOOLS-362)", () => {
    writeTest(
      "a.test.ts",
      'import { expect, it } from "vitest";\nit("works", () => {\n  expect(1).toBe(1);\n});\n',
    );
    // The worker that runs this file dies by a signal, as a worker that the system stops.
    writeTest(
      "b.test.ts",
      'import { it } from "vitest";\nit("dies", async () => {\n  process.kill(process.pid, "SIGTERM");\n  await new Promise((r) => setTimeout(r, 5000));\n});\n',
    );
    writeScenarios(scenario("001", ['a.test.ts › "works"']));
    commitAll();
    const result = tool();
    expect(result.status, result.stdout + result.stderr).toBe(3);
    expect(area()).toContain("# Result: not run yet");
    expect(lastRow()).toContain("| no: a signal (SIGTERM) stopped a test worker of example-app |");
    expect(lastLine(result.stdout)).toBe(
      "The run was inconclusive: a signal (SIGTERM) stopped a test worker of example-app.",
    );
  });

  it("names a real Vitest file that imports a missing module (TOOLS-365)", () => {
    writeTest(
      "a.test.ts",
      'import { it } from "vitest";\nimport "./missing-module.js";\nit("never runs", () => {});\n',
    );
    writeTest("b.test.ts", 'import { it } from "vitest";\nit("works", () => {});\n');
    writeScenarios(
      scenario("001", ['a.test.ts › "never runs"']) +
        "\n" +
        scenario("002", ['b.test.ts › "works"']),
    );
    commitAll();
    const result = tool();
    expect(result.status, result.stdout + result.stderr).toBe(1);
    const named = result.stdout
      .split("\n")
      .filter((l) => l.startsWith("example-app/tests/a.test.ts"));
    expect(named).toHaveLength(1);
    expect(named[0]).toMatch(/^example-app\/tests\/a\.test\.ts failed to load: .*missing-module/);
    expect(result.stdout).not.toContain("no result for");
    expect(area()).toMatch(/AREA-001[^`]*# Result: not run yet/);
    expect(lastLine(result.stdout)).toBe("The run failed: 1 file failed to load.");
  });

  it("a real Ctrl-C stops a real Vitest run, and the tool logs it", async () => {
    const pidFile = join(root, "worker.pid");
    writeTest(
      "a.test.ts",
      `import { writeFileSync } from "node:fs";\nimport { it } from "vitest";\nit("waits", async () => {\n  writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n  await new Promise((r) => setTimeout(r, 60000));\n}, 120000);\n`,
    );
    writeScenarios(scenario("001", ['a.test.ts › "waits"']));
    commitAll();
    // A terminal's Ctrl-C reaches every process of its foreground group, so the tool runs in
    // a group of its own, and the test signals the group.
    const child = spawn(process.execPath, [SCRIPT, "--root", root, "example-app-unit"], {
      cwd: root,
      env: env(),
      detached: true,
    });
    let stdout = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", () => {});
    const exited = new Promise<number | null>((done) => child.on("exit", (code) => done(code)));
    while (!existsSync(pidFile) || !readFileSync(pidFile, "utf8"))
      await new Promise((r) => setTimeout(r, 50));
    const worker = Number(readFileSync(pidFile, "utf8"));
    process.kill(-child.pid!, "SIGINT");
    expect(await exited).toBe(130);
    expect(() => process.kill(worker, 0)).toThrow();
    expect(area()).toContain("# Result: not run yet");
    expect(lastRow()).toContain("| no: stopped by SIGINT |");
    expect(lastLine(stdout)).toBe(
      "Stopped by SIGINT: the run was inconclusive, and no mark changed.",
    );
  });
});
