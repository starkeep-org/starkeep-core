/**
 * The process that deploys the emulator's build, started on its own rather
 * than by `app-cloud-run.ts install --emulators`, which checks the stack first.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

describe("the emulator build's install, run on its own", () => {
  let dir: string;
  let home: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "emulator-install-"));
    home = join(dir, "home");
    mkdirSync(join(dir, "env"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** A complete configuration of a cloud, as its operator's folder holds it. */
  function configuration(folder: string, stackPrefix: string): string {
    mkdirSync(folder, { recursive: true });
    const path = join(folder, "config.json");
    writeFileSync(
      path,
      JSON.stringify({
        stackPrefix,
        accountId: "123456789012",
        userPoolId: "us-west-2_unit",
        userPoolClientId: "admin-client",
        deviceUserPoolClientId: "device-client",
        identityPoolId: "us-west-2:unit",
        cognitoDomain: "unit.auth.us-west-2.amazoncognito.com",
        deploymentName: "Unit",
      }),
    );
    return path;
  }

  /**
   * Run the script. The environment holds no AWS credentials, so a run that
   * passes the check of the stack stops at the operation's sign-in, before
   * any request.
   */
  function run(starkeepDir?: string) {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !/^(STARKEEP_|AWS_|VITEST)/.test(key)) env[key] = value;
    }
    Object.assign(env, {
      HOME: home,
      STARKEEP_ENV_DIR: join(dir, "env"),
      ...(starkeepDir ? { STARKEEP_DIR: starkeepDir } : {}),
      AWS_CONFIG_FILE: devNull,
      AWS_SHARED_CREDENTIALS_FILE: devNull,
      AWS_EC2_METADATA_DISABLED: "true",
    });
    return spawnSync(
      join(PACKAGE_DIR, "..", "node_modules", ".bin", "tsx"),
      ["src/emulator-cloud/install.ts"],
      { cwd: PACKAGE_DIR, env, encoding: "utf-8", timeout: 60_000 },
    );
  }

  it("refuses a live cloud, whichever folder names it (APP-DEV-462)", () => {
    const ownFolder = join(home, ".starkeep");
    const otherFolder = join(dir, "other");
    const rows = [
      {
        prefix: "starkeep",
        folder: ownFolder,
        reason: 'starkeep is no test stack: its prefix does not start with "sktest".',
      },
      {
        prefix: "sktestlive",
        folder: ownFolder,
        reason: `sktestlive is the deployment that ${join(ownFolder, "config.json")} names.`,
      },
      {
        // A live cloud whose configuration is not in the default folder.
        prefix: "sktestother",
        folder: otherFolder,
        reason: `No running preparation holds ${otherFolder}.`,
      },
    ];
    for (const { prefix, folder, reason } of rows) {
      rmSync(home, { recursive: true, force: true });
      const path = configuration(folder, prefix);
      const before = readFileSync(path, "utf-8");

      const child = run(folder === ownFolder ? undefined : folder);

      expect(child.stderr, prefix).toContain(
        `This suite changes a disposable test stack alone. ${reason}`,
      );
      expect(child.status, prefix).toBe(1);
      expect(readFileSync(path, "utf-8"), prefix).toBe(before);
    }
  });

  it("refuses a folder whose run lock a stopped process left behind", () => {
    const folder = join(dir, "other");
    configuration(folder, "sktestother");
    const stopped = spawnSync(process.execPath, ["-e", ""]);
    writeFileSync(
      join(folder, "run.lock"),
      JSON.stringify({ pid: stopped.pid, checkout: PACKAGE_DIR, startedAt: "2026-12-22" }),
    );

    const child = run(folder);

    expect(child.stderr).toContain(`No running preparation holds ${folder}.`);
    expect(child.status).toBe(1);
  });

  it("refuses a folder whose configuration names no stack, also while a run holds it", () => {
    const folder = join(dir, "state", "sktestunit");
    const path = configuration(folder, "sktestunit");
    const { stackPrefix: _named, ...unnamed } = JSON.parse(readFileSync(path, "utf-8"));
    writeFileSync(path, JSON.stringify(unnamed));
    writeFileSync(
      join(folder, "run.lock"),
      JSON.stringify({ pid: process.pid, checkout: PACKAGE_DIR, startedAt: "2026-12-22" }),
    );

    const child = run(folder);

    expect(child.stderr).toContain(`${path} has no stackPrefix.`);
    expect(child.status).not.toBe(0);
  });

  it("goes on to the install for a test stack that a running preparation holds", () => {
    const folder = join(dir, "state", "sktestunit");
    configuration(folder, "sktestunit");
    writeFileSync(
      join(folder, "run.lock"),
      JSON.stringify({ pid: process.pid, checkout: PACKAGE_DIR, startedAt: "2026-12-22" }),
    );

    const child = run(folder);

    expect(child.stderr).toContain("requires AWS_ACCESS_KEY_ID");
    expect(child.stderr).not.toContain("disposable test stack");
  });
});
