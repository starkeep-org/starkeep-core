/**
 * The wrapper's install record, which its stale-build warning compares with
 * the checkout. The root `postinstall` writes it, so a `pnpm install` run by
 * hand, as the warning advises, clears the warning.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const CHECKOUT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const scratch = mkdtempSync(join(tmpdir(), "cli-wrapper-record-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("the wrapper's install record", () => {
  it("is written by the root postinstall", () => {
    const pkg = JSON.parse(readFileSync(join(CHECKOUT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.postinstall).toContain("node scripts/starkeep.mjs --record-install");
  });

  it("records the lockfile's hash under --record-install, without installing", () => {
    // A copy of the wrapper in a folder outside git, so the commit is null.
    mkdirSync(join(scratch, "scripts"));
    mkdirSync(join(scratch, "node_modules"));
    copyFileSync(
      join(CHECKOUT, "scripts", "starkeep.mjs"),
      join(scratch, "scripts", "starkeep.mjs"),
    );
    writeFileSync(join(scratch, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");

    const result = spawnSync(
      process.execPath,
      [join(scratch, "scripts", "starkeep.mjs"), "--record-install"],
      {
        // No pnpm on PATH: recording must not need one.
        env: { ...process.env, PATH: dirname(process.execPath) },
        encoding: "utf8",
      },
    );
    expect(result.status, result.stderr).toBe(0);
    const record = JSON.parse(
      readFileSync(join(scratch, "node_modules", ".starkeep-install.json"), "utf8"),
    ) as { commit: string | null; lockfile: string };
    expect(record.lockfile).toBe(
      createHash("sha256").update("lockfileVersion: '9.0'\n").digest("hex"),
    );
  });
});

/**
 * A stand-in checkout: a git repository with the wrapper, an installed
 * workspace's marker files, and a CLI that prints what the wrapper told it.
 */
function standInCheckout(): { root: string; bin: string } {
  const root = mkdtempSync(join(scratch, "checkout-"));
  mkdirSync(join(root, "scripts"));
  copyFileSync(join(CHECKOUT, "scripts", "starkeep.mjs"), join(root, "scripts", "starkeep.mjs"));
  writeFileSync(join(root, "package.json"), '{ "name": "stand-in", "private": true }\n');
  writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  mkdirSync(join(root, "node_modules", "tsx", "dist"), { recursive: true });
  writeFileSync(join(root, "node_modules", "tsx", "package.json"), '{ "name": "tsx" }\n');
  writeFileSync(join(root, "node_modules", "tsx", "dist", "loader.mjs"), "");
  mkdirSync(join(root, "packages", "app-client", "dist"), { recursive: true });
  mkdirSync(join(root, "packages", "cli", "src"), { recursive: true });
  writeFileSync(
    join(root, "packages", "cli", "src", "bin.ts"),
    'console.log(`stale=${process.env.STARKEEP_INSTALL_STALE ?? "unset"}`);\n',
  );
  writeFileSync(join(root, ".gitignore"), "node_modules\n");
  const git = (...args: string[]) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("-c", "user.email=t@example.com", "-c", "user.name=T", "add", ".");
  git("-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "one");
  // A pnpm on PATH, so the wrapper's check passes; nothing here installs.
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "pnpm"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "pnpm"), 0o755);
  return { root, bin };
}

function record(root: string, commit: string) {
  writeFileSync(
    join(root, "node_modules", ".starkeep-install.json"),
    JSON.stringify({
      commit,
      lockfile: createHash("sha256").update("lockfileVersion: '9.0'\n").digest("hex"),
    }),
  );
}

function runWrapper(c: { root: string; bin: string }, ...args: string[]) {
  return spawnSync(process.execPath, [join(c.root, "scripts", "starkeep.mjs"), ...args], {
    cwd: c.root,
    env: {
      ...process.env,
      PATH: `${c.bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
      INIT_CWD: c.root,
      // An inherited value never reaches the CLI unchecked.
      STARKEEP_INSTALL_STALE: "1",
    },
    encoding: "utf8",
  });
}

describe("the wrapper on a checkout that changed since its last install", () => {
  const warning =
    "Warning: the checkout changed since the last install, so the built packages may be stale.";

  it("warns before other commands, and tells the CLI (CLI-009)", () => {
    const c = standInCheckout();
    record(c.root, "0".repeat(40));
    const run = runWrapper(c, "status");
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).toContain(warning);
    expect(run.stdout).toContain("stale=1");
  });

  it("leaves the warning to update --platform and update --all, which install themselves (LDS-132)", () => {
    const c = standInCheckout();
    record(c.root, "0".repeat(40));
    for (const what of ["--platform", "--all"]) {
      const run = runWrapper(c, "update", what);
      expect(run.status, run.stderr).toBe(0);
      expect(run.stderr).not.toContain(warning);
      expect(run.stdout).toContain("stale=1");
    }
  });

  it("neither warns nor tells the CLI when the install matches the checkout", () => {
    const c = standInCheckout();
    const head = spawnSync("git", ["-C", c.root, "rev-parse", "HEAD"], { encoding: "utf8" });
    record(c.root, head.stdout.trim());
    const run = runWrapper(c, "update", "--platform");
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).not.toContain(warning);
    expect(run.stdout).toContain("stale=unset");
  });
});
