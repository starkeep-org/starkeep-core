/**
 * `starkeep doctor`'s cloud checks, with stand-ins for the admin session, the
 * terminal's AWS credentials, the bootstrap stack and the cloud read.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "cli-doctor-cloud-"));
process.env.STARKEEP_DIR = dir;

const world = vi.hoisted(() => ({
  signedIn: true,
  account: "123456789012" as string | null,
  bootstrapChanges: 3 as number | "no-changes",
  reads: [] as Array<Record<string, unknown>>,
  /** What the backups read returns, or the error it throws (STA-309). */
  backups: null as unknown,
  credentialReads: [] as Array<Record<string, unknown>>,
}));

vi.mock("@starkeep/operator/admin-session", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/admin-session")>()),
  adminSessionStatus: () =>
    world.signedIn ? { signedIn: true, email: "admin@example.com" } : { signedIn: false },
  adminCredentials: async (options: Record<string, unknown>) => {
    world.credentialReads.push(options);
    return { region: "us-east-2", stsCredentials: {} };
  },
}));
vi.mock("@starkeep/admin-installer/backups", async (original) => ({
  ...(await original<typeof import("@starkeep/admin-installer/backups")>()),
  backupAwsForAdmin: async () => ({}),
  readBackupState: async () => {
    if (world.backups instanceof Error) throw world.backups;
    return world.backups;
  },
}));
vi.mock("@starkeep/operator/bootstrap", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/bootstrap")>()),
  callerIdentity: async () => {
    if (!world.account) throw new Error("no credentials");
    return { account: world.account, arn: "arn:aws:iam::123456789012:user/me" };
  },
}));
vi.mock("../src/cloud", async (original) => ({
  ...(await original<typeof import("../src/cloud")>()),
  cloudInstalled: () => true,
}));
vi.mock("../src/commands/cloud", async (original) => ({
  ...(await original<typeof import("../src/commands/cloud")>()),
  bootstrapState: async () => ({ kind: "read", changes: world.bootstrapChanges }),
  readCloudState: async (_io: unknown, options: Record<string, unknown>) => {
    world.reads.push(options);
    return {
      platform: {
        kind: "behind",
        record: { commit: "abc12345", branch: "main", dirty: false },
        cloudLacks: [{ commit: "def", subject: "s" }],
      },
      drive: true,
      apps: [],
    };
  },
}));

const { cloudChecks } = await import("../src/commands/doctor");

process.env.TZ = "UTC";
const ON = {
  state: "on",
  frequency: "daily",
  keepDays: 30,
  planId: "p",
  planCreatedAt: null,
  selectionId: "s",
  scheduleExpression: "cron(0 5 ? * * *)",
};
function backupState(patch: Record<string, unknown>) {
  return {
    setup: ON,
    running: null,
    lastJob: null,
    kept: [],
    lastSucceededAt: new Date("2026-12-08T05:00:00Z"),
    warning: null,
    ...patch,
  };
}
const { createIo } = await import("../src/io");

const io = () =>
  createIo({ json: false, cwd: dir, interactive: false, stdout: () => {}, stderr: () => {} });

beforeEach(() => {
  world.signedIn = true;
  world.account = "123456789012";
  world.bootstrapChanges = 3;
  world.reads = [];
  world.credentialReads = [];
  world.backups = backupState({});
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({ userPoolId: "us-east-2_abc", accountId: "123456789012", stackPrefix: "sk" }),
  );
});

describe("the doctor's cloud checks", () => {
  it("warns about the bootstrap stack and a cloud data server behind the checkout, with each fix (CLI-029)", async () => {
    const results = await cloudChecks(io());
    expect(results.find((r) => r.name === "Bootstrap stack")).toMatchObject({
      level: "warn",
      fix: "starkeep cloud bootstrap-update",
    });
    expect(results.find((r) => r.name === "Cloud data server")).toMatchObject({
      level: "warn",
      fix: "starkeep update --platform --cloud",
    });
  });

  it("reads the cloud without a sign-in and without counting as a use of the session (CLI-029)", async () => {
    await cloudChecks(io());
    expect(world.reads).toEqual([{ signIn: false, markUsed: false }]);
  });

  it("without an admin session, says which checks it skips and still checks the AWS credentials and the bootstrap stack (CLI-029)", async () => {
    world.signedIn = false;
    const results = await cloudChecks(io());
    expect(results.find((r) => r.name === "Admin session")).toMatchObject({
      level: "warn",
      detail: "not signed in, so the cloud data server and Drive checks are skipped",
      fix: "starkeep login --admin",
    });
    expect(results.map((r) => r.name)).toEqual([
      "Admin session",
      "AWS credentials",
      "Bootstrap stack",
    ]);
    expect(world.reads).toEqual([]);
  });

  it("says only the bootstrap stack needs AWS credentials when the terminal has none", async () => {
    world.account = null;
    const results = await cloudChecks(io());
    expect(results.find((r) => r.name === "AWS credentials")).toMatchObject({
      level: "warn",
      detail: "this terminal has no AWS credentials; only the bootstrap stack needs them",
    });
  });
});

describe("the doctor's backups line (STA-309, CLI-060)", () => {
  const line = async () => (await cloudChecks(io())).find((r) => r.name === "Backups");

  it("says ok with the last backup's time, and reads without counting as a use of the session", async () => {
    expect(await line()).toEqual({
      name: "Backups",
      level: "ok",
      detail: "daily, kept 30 days; last backup 2026-12-08 05:00 UTC",
    });
    expect(world.credentialReads).toEqual([{ markUsed: false }]);
  });

  it("warns with the reason and the fix when the last scheduled backup failed", async () => {
    world.backups = backupState({
      warning: {
        kind: "failed",
        at: new Date("2026-12-08T05:00:00Z"),
        reason: "Cluster is not available.",
      },
    });
    expect(await line()).toEqual({
      name: "Backups",
      level: "warn",
      detail: "the last scheduled backup failed at 2026-12-08 05:00 UTC: Cluster is not available",
      fix: "starkeep cloud backup now",
    });
  });

  it("warns with the fix when no backup succeeded for twice the interval", async () => {
    world.backups = backupState({
      warning: { kind: "stale", since: new Date("2026-12-05T05:00:00Z") },
    });
    expect(await line()).toMatchObject({
      level: "warn",
      detail: "no backup has succeeded since 2026-12-05 05:00 UTC",
      fix: "starkeep cloud backup now",
    });
  });

  it("warns with the update command when backups are not set up", async () => {
    world.backups = backupState({
      setup: { state: "not-set-up", command: "starkeep update --platform --bootstrap" },
    });
    expect(await line()).toEqual({
      name: "Backups",
      level: "warn",
      detail: "not set up",
      fix: "starkeep update --platform --bootstrap",
    });
  });

  it("says off without a warning", async () => {
    world.backups = backupState({ setup: { ...ON, state: "off" } });
    expect(await line()).toEqual({ name: "Backups", level: "ok", detail: "off" });
  });

  it("warns with the sign-in when the backups cannot be read", async () => {
    world.backups = new Error("The security token included in the request is expired");
    expect(await line()).toMatchObject({
      level: "warn",
      detail: "could not read the backups: The security token included in the request is expired",
      fix: "starkeep login --admin",
    });
  });

  it("skips the line without an admin session", async () => {
    world.signedIn = false;
    expect(await line()).toBeUndefined();
  });
});
