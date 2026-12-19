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
  existsSync,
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
import { NO_TERMINAL } from "./no-terminal";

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
 * workspace's marker files, a `pnpm` that logs each call, and a CLI that
 * prints what it found when it started.
 */
function standInCheckout(): { root: string; bin: string; dataDir: string } {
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
  // The CLI reports whether the install ran and the restart was pending
  // before it started.
  writeFileSync(
    join(root, "packages", "cli", "src", "bin.ts"),
    [
      'const { existsSync } = process.getBuiltinModule("node:fs");',
      'const { join } = process.getBuiltinModule("node:path");',
      "console.log(`installed=${existsSync(process.env.PNPM_LOG)}`);",
      'console.log(`pending=${existsSync(join(process.env.STARKEEP_DIR, "platform-restart-pending"))}`);',
      "",
    ].join("\n"),
  );
  writeFileSync(join(root, ".gitignore"), "node_modules\nbin\npnpm.log\n");
  const git = (...args: string[]) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("-c", "user.email=t@example.com", "-c", "user.name=T", "add", ".");
  git("-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "-m", "one");
  // A pnpm on PATH that logs its arguments and installs nothing.
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "pnpm"), '#!/bin/sh\necho "$@" >> "$PNPM_LOG"\nexit 0\n');
  chmodSync(join(bin, "pnpm"), 0o755);
  const dataDir = join(root, "data");
  mkdirSync(dataDir);
  return { root, bin, dataDir };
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

function headOf(root: string): string {
  return spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
}

function runWrapper(c: { root: string; bin: string; dataDir: string }, ...args: string[]) {
  return spawnSync(process.execPath, [join(c.root, "scripts", "starkeep.mjs"), ...args], {
    cwd: c.root,
    env: {
      ...process.env,
      PATH: `${c.bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
      INIT_CWD: c.root,
      STARKEEP_DIR: c.dataDir,
      PNPM_LOG: join(c.root, "pnpm.log"),
    },
    encoding: "utf8",
    ...NO_TERMINAL,
  });
}

const marker = (c: { dataDir: string }) => join(c.dataDir, "platform-restart-pending");
const pnpmCalls = (c: { root: string }) =>
  existsSync(join(c.root, "pnpm.log")) ? readFileSync(join(c.root, "pnpm.log"), "utf8") : "";

describe("the wrapper on a checkout that changed since its last install", () => {
  const warning =
    "Warning: the checkout changed since the last install, so the built packages may be stale.";

  it("warns before other commands and runs them as they are (CLI-009)", () => {
    const c = standInCheckout();
    record(c.root, "0".repeat(40));
    const run = runWrapper(c, "status");
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).toContain(warning);
    expect(run.stdout).toContain("installed=false");
    expect(existsSync(marker(c))).toBe(false);
  });

  it("installs before update --platform and update --all start, with the restart pending (LDS-132)", () => {
    for (const what of ["--platform", "--all"]) {
      const c = standInCheckout();
      record(c.root, "0".repeat(40));
      const run = runWrapper(c, "update", what);
      expect(run.status, run.stderr).toBe(0);
      expect(run.stderr).not.toContain(warning);
      expect(run.stderr).toContain("The checkout changed since its last install.");
      expect(pnpmCalls(c)).toBe("install\n");
      expect(run.stdout).toContain("installed=true");
      expect(run.stdout).toContain("pending=true");
    }
  });

  it("does the same for a checkout with no record of its last install (LDS-133)", () => {
    const c = standInCheckout();
    const run = runWrapper(c, "update", "--all", "--bootstrap", "--redeploy-apps");
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).toContain("The checkout has no record of its last install.");
    expect(pnpmCalls(c)).toBe("install\n");
    expect(run.stdout).toContain("installed=true");
    expect(run.stdout).toContain("pending=true");
  });

  it("neither warns nor installs under --no-install, whatever the record says (STA-404)", () => {
    for (const commit of ["0".repeat(40), undefined]) {
      for (const args of [["status"], ["update", "--all"]]) {
        const c = standInCheckout();
        if (commit) record(c.root, commit);
        const run = runWrapper(c, ...args, "--no-install");
        const label = `${commit ? "stale" : "no record"}, ${args.join(" ")}:\n${run.stderr}`;
        expect(run.status, label).toBe(0);
        expect(run.stderr, label).not.toContain(warning);
        expect(run.stderr, label).not.toContain("since its last install");
        expect(pnpmCalls(c), label).toBe("");
        expect(run.stdout, label).toContain("installed=false");
        expect(run.stdout, label).toContain("pending=false");
      }
    }
  });

  it("leaves other commands alone on a checkout with no record", () => {
    const c = standInCheckout();
    const run = runWrapper(c, "status");
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).not.toContain(warning);
    expect(pnpmCalls(c)).toBe("");
  });

  it("neither installs nor marks a restart when the install matches the checkout", () => {
    const c = standInCheckout();
    record(c.root, headOf(c.root));
    const run = runWrapper(c, "update", "--platform");
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).not.toContain(warning);
    expect(pnpmCalls(c)).toBe("");
    expect(run.stdout).toContain("pending=false");
  });

  it("stops before the CLI starts when the install fails, and an update again installs again", () => {
    const c = standInCheckout();
    record(c.root, "0".repeat(40));
    writeFileSync(join(c.bin, "pnpm"), '#!/bin/sh\necho "$@" >> "$PNPM_LOG"\nexit 1\n');
    const run = runWrapper(c, "update", "--platform");
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("pnpm install failed");
    expect(run.stdout).not.toContain("installed=");
    writeFileSync(join(c.bin, "pnpm"), '#!/bin/sh\necho "$@" >> "$PNPM_LOG"\nexit 0\n');
    const again = runWrapper(c, "update", "--platform");
    expect(again.status, again.stderr).toBe(0);
    expect(pnpmCalls(c)).toBe("install\ninstall\n");
    expect(again.stdout).toContain("pending=true");
  });
});
