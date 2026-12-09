import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const PACKAGE_ROOT = resolve(import.meta.dirname, "..");
const scripts = (
  JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf-8")) as {
    scripts: Record<string, string>;
  }
).scripts;

/** The config file a package script runs vitest with: its `--config`, or vitest's default. */
function configOf(script: string): string {
  const match = /--config[= ](\S+)/.exec(scripts[script]!);
  return join(PACKAGE_ROOT, match ? match[1]! : "vitest.config.ts");
}

describe("the e2e-aws vitest configs", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  /** Run three failing unit test files under `config`, and return how many tests failed. */
  function failedTestsUnder(config: string): number {
    dir = mkdtempSync(join(tmpdir(), "vitest-config-"));
    mkdirSync(join(dir, "src"));
    const vitest = import.meta.resolve("vitest");
    for (const name of ["a", "b", "c"]) {
      writeFileSync(
        join(dir, "src", `${name}.unit.test.ts`),
        `import { expect, it } from ${JSON.stringify(vitest)};\n` +
          `it("${name} fails", () => { expect(1).toBe(2); });\n`,
      );
    }
    const report = join(dir, "report.json");
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")),
    );
    spawnSync(
      process.execPath,
      [
        join(PACKAGE_ROOT, "node_modules", "vitest", "vitest.mjs"),
        "run",
        "--config",
        config,
        "--root",
        dir,
        "--reporter=json",
        `--outputFile=${report}`,
      ],
      { cwd: PACKAGE_ROOT, env, encoding: "utf-8" },
    );
    return (JSON.parse(readFileSync(report, "utf-8")) as { numFailedTests: number }).numFailedTests;
  }

  it("lets the unit run report every failing test", () => {
    expect(failedTestsUnder(configOf("test"))).toBe(3);
  }, 60_000);

  it("stops the journey at its first failure", () => {
    expect(failedTestsUnder(configOf("test:aws"))).toBe(1);
  }, 60_000);
});
