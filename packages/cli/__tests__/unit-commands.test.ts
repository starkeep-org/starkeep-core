/**
 * Every workspace package runs its unit tests with `pnpm test`, through a
 * vitest project named `unit` that `unitProject()` in vitest.shared.ts builds,
 * so every unit run starts with the shared guard in vitest.unit-setup.ts.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const CHECKOUT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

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
    "%s runs the unit project of a config built with unitProject()",
    (_name, { dir, test }) => {
      const match = /^vitest run(?: --config (\S+))? --project unit$/.exec(test);
      expect(test).toMatch(/^vitest run(?: --config \S+)? --project unit$/);
      const config = join(dir, match?.[1] ?? "vitest.config.ts");
      expect(readFileSync(config, "utf-8")).toMatch(/\bunitProject\(/);
    },
  );

  it("has a root command for every package's browser suites", () => {
    const root = JSON.parse(readFileSync(join(CHECKOUT, "package.json"), "utf-8")) as {
      scripts: Record<string, string>;
    };
    expect(root.scripts["test:browser"]).toBe("turbo run test:browser");
  });
});
