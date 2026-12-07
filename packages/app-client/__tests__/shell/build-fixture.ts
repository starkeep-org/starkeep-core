/**
 * Builds the fixture app twice for the shell worker's Playwright tests
 * (STA-95): build A with Vite, and build B, a copy of A whose shell names
 * build B, each with its own `shell-worker.js` from `writeShellWorker`.
 */
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { writeShellWorker } from "../../src/web.js";
import { DICE_MANIFEST } from "../browser/fixture.js";

export const STATIC_PATHS = ["/_immutable/*", "/shell-worker.js"];
export const SHELL_PATHS = ["/", "/notes/*"];

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export interface FixtureBuilds {
  a: { dir: string; buildId: string };
  b: { dir: string; buildId: string };
}

export async function buildFixture(outDir: string): Promise<FixtureBuilds> {
  const a = join(outDir, "a");
  const b = join(outDir, "b");
  rmSync(outDir, { recursive: true, force: true });
  await build({
    configFile: false,
    logLevel: "warn",
    root: here("./fixture"),
    base: "/apps/dice/",
    worker: { format: "es" },
    build: {
      outDir: a,
      assetsDir: "_immutable",
      target: "es2022",
      emptyOutDir: true,
      sourcemap: false,
    },
  });
  cpSync(a, b, { recursive: true });
  const shell = join(b, "index.html");
  writeFileSync(
    shell,
    readFileSync(shell, "utf8").replace('<p id="build">A</p>', '<p id="build">B</p>'),
  );
  const worker = (dir: string) =>
    writeShellWorker({
      manifest: DICE_MANIFEST,
      assetsDir: dir,
      staticPaths: STATIC_PATHS,
      shellPaths: SHELL_PATHS,
    });
  return {
    a: { dir: a, buildId: (await worker(a)).buildId },
    b: { dir: b, buildId: (await worker(b)).buildId },
  };
}
