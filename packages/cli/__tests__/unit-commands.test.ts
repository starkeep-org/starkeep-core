/**
 * Every workspace package runs its unit tests with `pnpm test`, through a
 * vitest project named `unit` that `unitProject()` in vitest.shared.ts builds,
 * so every unit run starts with the shared guard in vitest.unit-setup.ts.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createVitest } from "vitest/node";

const CHECKOUT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const UNIT_SETUP = join(CHECKOUT, "vitest.unit-setup.ts");

/** The package folders that pnpm-workspace.yaml names. */
function workspacePackages(): string[] {
  const globs = readFileSync(join(CHECKOUT, "pnpm-workspace.yaml"), "utf-8")
    .split("\n")
    .map((line) => /^\s*-\s*"?([^"]+)"?\s*$/.exec(line)?.[1])
    .filter((g): g is string => g !== undefined);
  return globs.flatMap((glob) => {
    if (!glob.endsWith("/*")) return [join(CHECKOUT, glob)];
    const parent = join(CHECKOUT, glob.slice(0, -2));
    return readdirSync(parent, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => join(parent, d.name));
  });
}

const withUnitTests = workspacePackages()
  .filter((dir) => existsSync(join(dir, "package.json")))
  .map((dir) => ({
    dir,
    name: relative(CHECKOUT, dir),
    test: (
      JSON.parse(readFileSync(join(dir, "package.json"), "utf-8")) as {
        scripts?: Record<string, string>;
      }
    ).scripts?.test,
  }))
  .filter((p): p is { dir: string; name: string; test: string } => p.test !== undefined);

describe("the unit command of every package", () => {
  it("finds the packages", () => {
    expect(withUnitTests.map((p) => p.name)).toEqual(
      expect.arrayContaining(["packages/aws-bootstrap", "packages/iam-permission-tests"]),
    );
  });

  it.each(withUnitTests.map((p) => [p.name, p] as const))(
    "%s runs the unit project of its config, with the shared unit setup first",
    async (_name, { dir, test }) => {
      const match = /^vitest run(?: --config (\S+))? --project unit$/.exec(test);
      expect(test).toMatch(/^vitest run(?: --config \S+)? --project unit$/);
      // The config as vitest resolves it: a root-level setup file of a config whose
      // projects extend it runs before every project's own.
      const vitest = await createVitest(
        "test",
        {
          root: dir,
          config: join(dir, match?.[1] ?? "vitest.config.ts"),
          project: "unit",
          watch: false,
        },
        {},
        {},
      );
      try {
        const [unit, ...others] = vitest.projects;
        expect(others).toEqual([]);
        expect(unit?.name).toBe("unit");
        expect(unit?.config.setupFiles[0]).toBe(UNIT_SETUP);
        if (match?.[1]) {
          // A cloud harness's unit config runs its unit files, never the live journey.
          const files = (await vitest.globTestSpecifications()).map((f) =>
            relative(dir, f.moduleId),
          );
          expect(files.length).toBeGreaterThan(0);
          for (const file of files) expect(file).toMatch(/\.unit\.test\.ts$/);
        }
      } finally {
        await vitest.close();
      }
    },
  );

  it("has a root command for every package's browser suites", () => {
    const root = JSON.parse(readFileSync(join(CHECKOUT, "package.json"), "utf-8")) as {
      scripts: Record<string, string>;
    };
    expect(root.scripts["test:browser"]).toBe("turbo run test:browser");
  });
});
