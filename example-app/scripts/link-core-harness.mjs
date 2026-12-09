#!/usr/bin/env node
/**
 * Link starkeep-core's end-to-end harness into this app, before any e2e command.
 *
 * The harness (`@starkeep/e2e`, and `@starkeep/e2e-aws` for the cloud suite)
 * boots a real platform from core's source, so it exists only in a
 * starkeep-core checkout. Nothing in `package.json` names that checkout:
 * `pnpm install` never needs it, and a copy of this app installs anywhere.
 * This script finds core when a test needs it, checks it is usable, and links
 * the two harness packages into `node_modules/@starkeep/`.
 *
 * Where it looks, in order:
 *
 * 1. `STARKEEP_CORE_DIR`, when set.
 * 2. An enclosing starkeep-core checkout. The example app sits inside core, at
 *    `example-app`.
 * 3. `starkeep-core` beside this repository's root.
 *
 * It prints the checkout and its commit first, so a run's log names the
 * harness it ran. When the link moves to another checkout, it deletes Vitest's
 * module cache (`node_modules/.vitest-cache`). That cache keeps each test file
 * with the resolved paths of its imports, so an unchanged test file would
 * otherwise import the harness of the checkout linked before.
 *
 * Copy this file into your own app, unchanged. Run it as
 * `node scripts/link-core-harness.mjs` before `playwright test`, or import
 * `coreDir()` from a test config that needs core's path.
 */

import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
/** The folder holding the app's root `package.json`. */
const appRoot = resolve(here, "..");

function isCoreCheckout(dir) {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "e2e", "package.json"), "utf8"));
    return pkg.name === "@starkeep/e2e";
  } catch {
    return false;
  }
}

function enclosingCore(start) {
  for (let dir = start; ; dir = dirname(dir)) {
    if (isCoreCheckout(dir)) return dir;
    if (dirname(dir) === dir) return null;
  }
}

function repoRoot() {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: appRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return appRoot;
  }
}

/**
 * The starkeep-core checkout the e2e suites run against. Throws with the path
 * it tried and the fix when no usable checkout is found.
 */
export function coreDir() {
  const fromEnv = process.env.STARKEEP_CORE_DIR;
  const candidate = fromEnv
    ? resolve(fromEnv)
    : (enclosingCore(appRoot) ?? resolve(repoRoot(), "..", "starkeep-core"));
  const fix = fromEnv
    ? "Point STARKEEP_CORE_DIR at a starkeep-core checkout, and run pnpm install there."
    : "Set STARKEEP_CORE_DIR to a starkeep-core checkout, or run pnpm install there.";
  if (!isCoreCheckout(candidate)) {
    throw new Error(
      `The e2e suites need a starkeep-core checkout. Looked in ${candidate} and found no e2e/package.json naming @starkeep/e2e. ${fix}`,
    );
  }
  // The harness's own dependencies, installed by `pnpm install` in core.
  if (!existsSync(join(candidate, "e2e", "node_modules", "@starkeep", "testkit"))) {
    throw new Error(
      `The e2e suites need a starkeep-core checkout with dependencies installed. Looked in ${candidate} and found no e2e/node_modules/@starkeep/testkit. ${fix}`,
    );
  }
  return candidate;
}

/** The commit `core` has checked out, with its branch, or "an unknown commit" outside git. */
function describeCommit(core) {
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: core,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  try {
    const commit = git("rev-parse", "--short", "HEAD");
    const branch = git("rev-parse", "--abbrev-ref", "HEAD");
    const dirty = git("status", "--porcelain", "--untracked-files=no")
      ? ", with uncommitted changes"
      : "";
    return `commit ${commit} (${branch === "HEAD" ? "detached" : branch}${dirty})`;
  } catch {
    return "an unknown commit";
  }
}

/** The real path `at` points to, or null when `at` is no usable link. */
function linkTarget(at) {
  try {
    return realpathSync(resolve(dirname(at), readlinkSync(at)));
  } catch {
    return null;
  }
}

/**
 * Point `node_modules/@starkeep/<name>` at core's harness folder. Returns true
 * when the link pointed elsewhere before, or was missing.
 */
function link(core, name, folder) {
  const scope = join(appRoot, "node_modules", "@starkeep");
  mkdirSync(scope, { recursive: true });
  const at = join(scope, name);
  const target = join(core, folder);
  const moved = linkTarget(at) !== (existsSync(target) ? realpathSync(target) : target);
  try {
    lstatSync(at);
    rmSync(at, { recursive: true, force: true });
  } catch {
    // Nothing there yet.
  }
  symlinkSync(target, at, "dir");
  return moved;
}

/**
 * Delete every Vitest module cache from this app's folder up to its
 * repository's root. Vitest keeps the cache in `node_modules/.vitest-cache` at
 * the workspace root, which is this app's folder or a folder above it.
 * Returns the folders it deleted.
 */
function clearVitestCaches() {
  const top = repoRoot();
  // A git variable such as GIT_WORK_TREE can name a repository that does not
  // hold this app. The walk then stays in the app's folder.
  const fromTop = relative(top, appRoot);
  const outside = fromTop === ".." || fromTop.startsWith(`..${sep}`) || isAbsolute(fromTop);
  const last = outside ? appRoot : top;
  const cleared = [];
  for (let dir = appRoot; ; dir = dirname(dir)) {
    const cache = join(dir, "node_modules", ".vitest-cache");
    if (existsSync(cache)) {
      rmSync(cache, { recursive: true, force: true });
      cleared.push(cache);
    }
    if (dir === last || dirname(dir) === dir) return cleared;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const core = coreDir();
    console.log(`Linking the e2e harness from ${core}, ${describeCommit(core)}`);
    const moved = [link(core, "e2e", "e2e"), link(core, "e2e-aws", "e2e-aws")].some(Boolean);
    if (moved) {
      for (const cache of clearVitestCaches()) {
        console.log(`Deleted Vitest's module cache ${cache}, because the harness moved to ${core}`);
      }
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
