/**
 * The backup operations (STA-309): `back-up-database`, which the CLI,
 * admin-web and STA-295's update start, and `ensure-backups`, which a
 * platform update runs after the cloud data server step.
 */
import { describe, expect, it } from "vitest";
import { OPERATIONS } from "../../src/operations/index.js";
import {
  INSTALLED_CONFIG,
  fakeBackupClient,
  fakeBackupWorld,
  starkeepDirWith,
  testContext,
  withCode,
} from "./helpers.js";

const backUp = OPERATIONS["back-up-database"];
const ensure = OPERATIONS["ensure-backups"];
const backUpBeforeUpgrade = OPERATIONS["back-up-before-upgrade"];

describe("back-up-database", () => {
  it("backs up the cluster the config names, and returns the backup's id, time and expiry (BACKUP-005)", async () => {
    const world = fakeBackupWorld({
      jobStates: [{ State: "RUNNING", PercentDone: "50.0" }, { State: "COMPLETED" }],
    });
    const t = testContext(starkeepDirWith(INSTALLED_CONFIG), {
      backupClient: fakeBackupClient(world),
    });
    const result = await backUp(t.ctx, { kind: "on-demand" }, t.emit);
    expect(result).toEqual({
      backupId: "arn:aws:backup:us-east-1:123456789012:recovery-point:new",
      finishedAt: "2026-12-08T12:03:00.000Z",
      expiresAt: "2027-01-07T12:03:00.000Z",
    });
    expect(t.lanes).toEqual(["us-east-1"]);
    expect(world.inputs.StartBackupJob?.[0]).toMatchObject({
      BackupVaultName: "sktest-backups",
      ResourceArn: "arn:aws:dsql:us-east-1:123456789012:cluster/abc",
      IamRoleArn: "arn:aws:iam::123456789012:role/sktest-backup-role",
    });
    expect(t.progress()).toContain("Backing up the cloud database.");
    expect(t.progress()).toContain("50% done");
  });

  it("fails with AWS's reason (BACKUP-006)", async () => {
    const world = fakeBackupWorld({
      jobStates: [{ State: "FAILED", StatusMessage: "Cluster is not available." }],
    });
    const t = testContext(starkeepDirWith(INSTALLED_CONFIG), {
      backupClient: fakeBackupClient(world),
    });
    await expect(backUp(t.ctx, { kind: "on-demand" }, t.emit)).rejects.toEqual(
      expect.objectContaining({
        code: "BACKUP_FAILED",
        message: "Backup failed: Cluster is not available.",
      }),
    );
  });

  it.each([
    {},
    { kind: "nightly" },
    { kind: "before-upgrade" },
    { kind: "before-upgrade", upgradeId: "" },
  ])("refuses the input %j", async (input) => {
    const t = testContext(starkeepDirWith(INSTALLED_CONFIG));
    await expect(backUp(t.ctx, input as never, t.emit)).rejects.toEqual(withCode("INVALID_INPUT"));
  });
});

describe("back-up-before-upgrade (STA-295's interface, plan D5)", () => {
  it("takes its own backup, tagged with the upgrade", async () => {
    const world = fakeBackupWorld();
    const t = testContext(starkeepDirWith(INSTALLED_CONFIG), {
      backupClient: fakeBackupClient(world),
    });
    const result = await backUpBeforeUpgrade(
      t.ctx,
      { kind: "before-upgrade", upgradeId: "0007-prefix-move" },
      t.emit,
    );
    expect(result.backupId).toMatch(/recovery-point:new$/);
    expect(world.inputs.StartBackupJob?.[0]).toMatchObject({
      RecoveryPointTags: {
        "starkeep:backupKind": "before-upgrade",
        "starkeep:upgradeId": "0007-prefix-move",
      },
    });
  });

  it("is the only operation that takes a backup before an upgrade, so the update never follows a backup on demand", async () => {
    const t = testContext(starkeepDirWith(INSTALLED_CONFIG));
    await expect(
      backUp(t.ctx, { kind: "before-upgrade", upgradeId: "0007-prefix-move" }, t.emit),
    ).rejects.toEqual(withCode("INVALID_INPUT"));
    await expect(
      backUpBeforeUpgrade(t.ctx, { kind: "on-demand" } as never, t.emit),
    ).rejects.toEqual(withCode("INVALID_INPUT"));
  });
});

describe("ensure-backups", () => {
  it("sets up daily backups kept 30 days once, and says so (CLOUD-SETUP-241)", async () => {
    const world = fakeBackupWorld({ plan: null, selection: false });
    const t = testContext(starkeepDirWith(INSTALLED_CONFIG), {
      backupClient: fakeBackupClient(world),
    });
    expect(await ensure(t.ctx, {}, t.emit)).toEqual({
      created: true,
      state: "on",
      line: "Backups: daily, kept 30 days.",
      setUpLine: "Backups: daily, kept 30 days. Change with `starkeep cloud backup set`.",
    });
    expect(await ensure(t.ctx, {}, t.emit)).toEqual({
      created: false,
      state: "on",
      line: "Backups: daily, kept 30 days.",
    });
    expect(world.calls.filter((c) => c === "CreateBackupPlan")).toHaveLength(1);
  });

  it("names the bootstrap update for a sign-in without the grants, and succeeds (BACKUP-004)", async () => {
    const t = testContext(starkeepDirWith(INSTALLED_CONFIG), {
      backupClient: fakeBackupClient(fakeBackupWorld({ deny: true })),
    });
    expect(await ensure(t.ctx, {}, t.emit)).toMatchObject({
      created: false,
      line: "Backups: not set up. Run `starkeep update --platform --bootstrap` to set them up.",
    });
  });
});
