/**
 * `writeShellWorker`: the build step that writes an offline-ready app's shell
 * service worker (STA-95), exported from `@starkeep/app-client/web`.
 *
 * An app's bundle script calls it after the app's build, with the options it
 * passes to `createWebAppHandler`. It lists the files the worker keeps, hashes
 * them into a build id, and writes `<assetsDir>/shell-worker.js`: the build's
 * constants, then the prebuilt runtime (`dist/shell/runtime.js`, see
 * `src/shell/runtime.ts`). The app declares `/shell-worker.js` in its
 * handler's `publicPaths` and `staticAssetPaths`, so the server answers it
 * from disk with the revalidate header, and the browser's update check after
 * a navigation finds a new build.
 *
 * Paths in the list are relative to the worker's scope, so one output works
 * under `/apps/<appId>/` in the cloud and at any local mount.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { coveredByAny, pathCoveredBy } from "./path-match.js";
import { DEFAULT_SHELL_FILE, resolveAssetsDir } from "./static.js";

/** The most the worker keeps; a bigger list fails the build rather than the browser's install. */
export const SHELL_PRECACHE_LIMIT_BYTES = 25 * 1024 * 1024;

/** The worker script's name inside the assets directory and under the app's mount. */
export const SHELL_WORKER_FILE = "shell-worker.js";

export interface WriteShellWorkerOptions {
  /** The app's manifest, or the part with its id, name and offline flag. */
  manifest: {
    id: string;
    name?: string;
    infraRequirements?: { offline?: { replica?: boolean } };
  };
  /** The assets directory `createWebAppHandler` serves. */
  assetsDir: string | URL;
  /** `createWebAppHandler`'s `staticPaths`. */
  staticPaths?: string[];
  /** `createWebAppHandler`'s `shellPaths`; must cover `/`. */
  shellPaths: string[];
  /** `createWebAppHandler`'s `shellFile`; defaults to `index.html`. */
  shellFile?: string;
}

export interface ShellWorkerBuild {
  /** The written worker script. */
  path: string;
  buildId: string;
  /** App-relative paths of the kept files; `/` is the root shell. */
  precache: string[];
  /** The kept files' total size. */
  bytes: number;
}

/** The constants the runtime reads, as `src/shell/runtime.ts`'s `ShellConfig`. */
export interface ShellWorkerConstants {
  appId: string;
  appName: string;
  buildId: string;
  precache: string[];
  shellPaths: string[];
  staticPaths: string[];
  movingScript: string;
}

/** The worker script: the constants, then the runtime. */
export function shellWorkerSource(constants: ShellWorkerConstants, runtime: string): string {
  return `self.__starkeepShell = ${JSON.stringify(constants)};\n${runtime}`;
}

/** Every file under `dir`, as an app-relative path with `/` separators. */
async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => `/${relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/")}`)
    .sort();
}

/** `dist/shell/<name>`, from the built package or from the source tree in the package's tests. */
function shellScript(name: "runtime.js" | "moving.js"): string {
  const candidates = [
    new URL(`./shell/${name}`, import.meta.url),
    new URL(`../dist/shell/${name}`, import.meta.url),
  ].map((url) => fileURLToPath(url));
  const found = candidates.find((file) => existsSync(file));
  if (!found) throw new Error(`Starkeep shell worker: dist/shell/${name} is missing.`);
  return found;
}

/**
 * Copy the moving page's script into `_immutable/` under a name that its
 * content decides, so the precache keeps it (F4). Returns its app-relative path.
 */
async function copyMovingScript(assetsDir: string): Promise<string> {
  const script = await readFile(shellScript("moving.js"));
  const hash = createHash("sha256").update(script).digest("hex").slice(0, 16);
  const path = `/_immutable/starkeep-moving-${hash}.js`;
  await mkdir(join(assetsDir, "_immutable"), { recursive: true });
  await writeFile(join(assetsDir, "_immutable", `starkeep-moving-${hash}.js`), script);
  return path;
}

/**
 * List the files the worker keeps: the shell (as `/`), every file under
 * `_immutable/` and `_static/`, and every other file a static path covers,
 * without source maps and without the worker script itself.
 */
export async function shellPrecache(
  assetsDir: string,
  staticPaths: string[],
  shellFile: string,
): Promise<{ path: string; file: string }[]> {
  const shell = `/${shellFile.replace(/^\/+/, "")}`;
  const listed: { path: string; file: string }[] = [];
  for (const path of await filesUnder(assetsDir)) {
    const file = join(assetsDir, ...path.slice(1).split("/"));
    if (path === shell) {
      listed.unshift({ path: "/", file });
      continue;
    }
    if (path.endsWith(".map") || path === `/${SHELL_WORKER_FILE}`) continue;
    if (
      pathCoveredBy("/_immutable/*", path) ||
      pathCoveredBy("/_static/*", path) ||
      coveredByAny(staticPaths, path)
    ) {
      listed.push({ path, file });
    }
  }
  return listed;
}

/** Write `<assetsDir>/shell-worker.js` for an offline-ready app. */
export async function writeShellWorker(opts: WriteShellWorkerOptions): Promise<ShellWorkerBuild> {
  const { manifest } = opts;
  if (manifest.infraRequirements?.offline?.replica !== true) {
    throw new Error(`${manifest.id}'s manifest does not set infraRequirements.offline.replica.`);
  }
  const assetsDir = resolveAssetsDir(opts.assetsDir);
  if (!assetsDir) throw new Error("Starkeep shell worker: assetsDir is required.");
  if (!coveredByAny(opts.shellPaths, "/")) {
    throw new Error("Starkeep shell worker: shellPaths must cover /, the shell the worker keeps.");
  }
  const shellFile = opts.shellFile ?? DEFAULT_SHELL_FILE;
  if (!existsSync(join(assetsDir, shellFile))) {
    throw new Error(`Starkeep shell worker: the shell file ${shellFile} is missing.`);
  }

  const staticPaths = opts.staticPaths ?? [];
  const movingScript = await copyMovingScript(assetsDir);
  const listed = await shellPrecache(assetsDir, staticPaths, shellFile);
  let bytes = 0;
  for (const { file } of listed) bytes += (await stat(file)).size;
  if (bytes > SHELL_PRECACHE_LIMIT_BYTES) {
    throw new Error("The files to keep offline exceed 25 MB.");
  }

  const hash = createHash("sha256");
  for (const { path, file } of listed) {
    hash.update(`${path}\0`);
    hash.update(await readFile(file));
    hash.update("\0");
  }
  const buildId = hash.digest("hex").slice(0, 16);
  const precache = listed.map(({ path }) => path);

  const source = shellWorkerSource(
    {
      appId: manifest.id,
      appName: manifest.name ?? manifest.id,
      buildId,
      precache,
      shellPaths: opts.shellPaths,
      staticPaths,
      movingScript,
    },
    await readFile(shellScript("runtime.js"), "utf8"),
  );
  const path = join(assetsDir, SHELL_WORKER_FILE);
  await writeFile(path, source);
  return { path, buildId, precache, bytes };
}
