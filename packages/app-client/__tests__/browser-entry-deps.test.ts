/**
 * `@starkeep/app-client/browser` runs on the app's page, and the copy runs in
 * the worker. The page entry imports no other package, so the page's bundle
 * carries no sync engine, SQLite driver, Kysely or protocol code: the worker
 * entry carries them.
 * Re-exporting the node from the page entry once grew a page bundle that
 * needs about 5 KB to about 180 KB, because bundlers keep a package's module
 * code when the package does not declare itself free of side effects.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../src");

/** The specifiers `file` imports for their values; type-only imports erase. */
function valueImports(file: string): string[] {
  const source = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  const specifiers: string[] = [];
  for (const match of source.matchAll(
    /(?:^|[\s;}])(import|export)\s+([^;]*?)\s*from\s*["']([^"']+)["']/g,
  )) {
    if (/^type\s/.test(match[2]!)) continue;
    specifiers.push(match[3]!);
  }
  return specifiers;
}

/** Every package the entry reaches through value imports. */
function packagesReached(entry: string): string[] {
  const seen = new Set<string>();
  const packages = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const spec of valueImports(file)) {
      if (spec.startsWith(".")) queue.push(resolve(dirname(file), spec.replace(/\.js$/, ".ts")));
      else packages.add(spec);
    }
  }
  return [...packages].sort();
}

describe("the browser page entry", () => {
  it("reaches no other package", () => {
    const reached = packagesReached(resolve(SRC, "browser/index.ts"));
    expect(reached).toEqual([]);
  });
});

describe("the path matcher", () => {
  it("reaches no other package, so the shell worker's runtime can use it", () => {
    expect(packagesReached(resolve(SRC, "path-match.ts"))).toEqual([]);
  });
});
