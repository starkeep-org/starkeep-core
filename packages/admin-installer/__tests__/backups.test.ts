/**
 * The cloud database's backups through AWS Backup (STA-309), against a mocked
 * Backup client: setting backups up, reading their state, changing the
 * schedule, and a backup on demand.
 */
import {
  BackupClient,
  CreateBackupPlanCommand,
  CreateBackupSelectionCommand,
  CreateBackupVaultCommand,
  DeleteBackupSelectionCommand,
  DescribeBackupJobCommand,
  DescribeRecoveryPointCommand,
  DescribeRegionSettingsCommand,
  GetBackupPlanCommand,
  ListBackupJobsCommand,
  ListBackupPlansCommand,
  ListBackupSelectionsCommand,
  ListRecoveryPointsByBackupVaultCommand,
  ListTagsCommand,
  StartBackupJobCommand,
  TagResourceCommand,
  UntagResourceCommand,
  UpdateBackupPlanCommand,
} from "@aws-sdk/client-backup";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import {
  backUpCloudDatabase,
  changeBackupSettings,
  ensureBackups,
  readBackupState,
  setScheduledBackups,
  type BackupAws,
} from "../src/backups";
import type { OperationEvent } from "../src/operations/events";

const backup = mockClient(BackupClient);
const NOW = new Date("2026-12-08T12:00:00Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const CLUSTER_ARN = "arn:aws:dsql:us-east-2:123456789012:cluster/abc123";
const ROLE_ARN = "arn:aws:iam::123456789012:role/sk-backup-role";

const aws = (): BackupAws => ({
  client: new BackupClient({ region: "us-east-2" }),
  target: {
    stackPrefix: "sk",
    region: "us-east-2",
    accountId: "123456789012",
    clusterId: "abc123",
  },
  sleep: async () => {},
  now: () => NOW,
});

const accessDenied = () =>
  Object.assign(new Error("User is not authorized"), { name: "AccessDeniedException" });

/** A plan with the given rule and, when `on`, its selection. */
const PLAN_ARN = "arn:aws:backup:us-east-2:123456789012:backup-plan:plan-1";

/**
 * A plan with the given rule and, when `on`, its selection. A plan without
 * its selection carries the operator's "off" tag unless `offTag` is false,
 * as a setup that stopped between the plan and the selection leaves it.
 */
function havePlan(
  opts: { schedule?: string; keep?: number; on?: boolean; createdAt?: Date; offTag?: boolean } = {},
) {
  backup.on(ListBackupPlansCommand).resolves({
    BackupPlansList: [
      { BackupPlanName: "other-backups", BackupPlanId: "other-plan" },
      {
        BackupPlanName: "sk-backups",
        BackupPlanId: "plan-1",
        BackupPlanArn: PLAN_ARN,
        CreationDate: opts.createdAt ?? ago(90 * DAY),
      },
    ],
  });
  backup.on(ListTagsCommand, { ResourceArn: PLAN_ARN }).resolves({
    Tags: {
      StackPrefix: "sk",
      ...((opts.offTag ?? opts.on === false) ? { "starkeep:backups": "off" } : {}),
    },
  });
  backup.on(GetBackupPlanCommand).resolves({
    BackupPlan: {
      BackupPlanName: "sk-backups",
      Rules: [
        {
          RuleName: "scheduled",
          TargetBackupVaultName: "sk-backups",
          ScheduleExpression: opts.schedule ?? "cron(0 5 ? * * *)",
          Lifecycle: { DeleteAfterDays: opts.keep ?? 30 },
        },
      ],
    },
  });
  backup.on(ListBackupSelectionsCommand).resolves({
    BackupSelectionsList:
      opts.on === false ? [] : [{ SelectionName: "sk-database", SelectionId: "sel-1" }],
  });
}

const point = (n: number, at: Date, scheduled: boolean) => ({
  RecoveryPointArn: `arn:aws:backup:us-east-2:123456789012:recovery-point:rp-${n}`,
  Status: "COMPLETED" as const,
  CreationDate: at,
  CalculatedLifecycle: { DeleteAt: new Date(at.getTime() + 30 * DAY) },
  ...(scheduled ? { CreatedBy: { BackupPlanId: "plan-1" } } : {}),
});

function haveRecoveryPoints(points: ReturnType<typeof point>[]) {
  backup.on(ListRecoveryPointsByBackupVaultCommand).resolves({ RecoveryPoints: points });
}

function haveJobs(jobs: Array<Record<string, unknown>>) {
  backup.on(ListBackupJobsCommand).resolves({ BackupJobs: jobs });
}

beforeEach(() => {
  backup.reset();
});

describe("ensureBackups", () => {
  beforeEach(() => {
    backup
      .on(DescribeRegionSettingsCommand)
      .resolves({ ResourceTypeOptInPreference: { DSQL: true } });
    backup.on(CreateBackupVaultCommand).resolves({});
  });

  it("creates the vault, then the plan with daily backups kept 30 days, then its selection (CLOUD-SETUP-240)", async () => {
    backup.on(CreateBackupPlanCommand).resolves({ BackupPlanId: "plan-1" });
    backup.on(CreateBackupSelectionCommand).resolves({ SelectionId: "sel-1" });
    havePlanAfterCreate();

    const result = await ensureBackups(aws());

    expect(result.created).toBe(true);
    expect(result.setup).toMatchObject({ state: "on", frequency: "daily", keepDays: 30 });
    expect(backup.commandCalls(CreateBackupVaultCommand)[0]!.args[0].input).toEqual({
      BackupVaultName: "sk-backups",
      BackupVaultTags: { StackPrefix: "sk", "starkeep:managed": "true" },
    });
    expect(backup.commandCalls(CreateBackupPlanCommand)[0]!.args[0].input).toEqual({
      BackupPlan: {
        BackupPlanName: "sk-backups",
        Rules: [
          {
            RuleName: "scheduled",
            TargetBackupVaultName: "sk-backups",
            ScheduleExpression: "cron(0 5 ? * * *)",
            ScheduleExpressionTimezone: "Etc/UTC",
            StartWindowMinutes: 60,
            CompletionWindowMinutes: 180,
            Lifecycle: { DeleteAfterDays: 30 },
            RecoveryPointTags: { "starkeep:backupKind": "scheduled" },
          },
        ],
      },
      BackupPlanTags: { StackPrefix: "sk", "starkeep:managed": "true" },
    });
    expect(backup.commandCalls(CreateBackupSelectionCommand)[0]!.args[0].input).toEqual({
      BackupPlanId: "plan-1",
      BackupSelection: {
        SelectionName: "sk-database",
        IamRoleArn: ROLE_ARN,
        Resources: ["arn:aws:dsql:*:*:cluster/*"],
        Conditions: {
          StringEquals: [
            { ConditionKey: "aws:ResourceTag/starkeep:stackPrefix", ConditionValue: "sk" },
          ],
        },
      },
    });
  });

  /** No plan at the first listing, then the plan the call created. */
  function havePlanAfterCreate() {
    backup
      .on(ListBackupPlansCommand)
      .resolvesOnce({ BackupPlansList: [] })
      .resolves({
        BackupPlansList: [
          { BackupPlanName: "sk-backups", BackupPlanId: "plan-1", CreationDate: NOW },
        ],
      });
    backup.on(GetBackupPlanCommand).resolves({
      BackupPlan: {
        BackupPlanName: "sk-backups",
        Rules: [
          {
            RuleName: "scheduled",
            TargetBackupVaultName: "sk-backups",
            ScheduleExpression: "cron(0 5 ? * * *)",
            Lifecycle: { DeleteAfterDays: 30 },
          },
        ],
      },
    });
    backup.on(ListBackupSelectionsCommand).resolves({
      BackupSelectionsList: [{ SelectionName: "sk-database", SelectionId: "sel-1" }],
    });
  }

  it("adopts a vault an earlier teardown kept", async () => {
    backup
      .on(CreateBackupVaultCommand)
      .rejects(Object.assign(new Error("exists"), { name: "AlreadyExistsException" }));
    havePlan();
    const result = await ensureBackups(aws());
    expect(result.created).toBe(false);
    expect(result.setup).toMatchObject({ state: "on" });
  });

  it("leaves an existing plan untouched, and an existing plan without a selection off (CLOUD-SETUP-242)", async () => {
    havePlan({ schedule: "cron(0 5 ? * SUN *)", keep: 90, on: false });
    const result = await ensureBackups(aws());
    expect(result).toMatchObject({
      created: false,
      setup: { state: "off", frequency: "weekly", keepDays: 90 },
    });
    expect(backup.commandCalls(CreateBackupPlanCommand)).toEqual([]);
    expect(backup.commandCalls(UpdateBackupPlanCommand)).toEqual([]);
    expect(backup.commandCalls(CreateBackupSelectionCommand)).toEqual([]);
  });

  it("retries the selection while the bootstrap's new grants propagate", async () => {
    backup.on(CreateBackupPlanCommand).resolves({ BackupPlanId: "plan-1" });
    backup
      .on(CreateBackupSelectionCommand)
      .rejectsOnce(accessDenied())
      .rejectsOnce(
        Object.assign(new Error("Role cannot be assumed"), {
          name: "InvalidParameterValueException",
        }),
      )
      .resolves({ SelectionId: "sel-1" });
    havePlanAfterCreate();
    const result = await ensureBackups(aws());
    expect(result).toMatchObject({ created: true, setup: { state: "on" } });
    expect(backup.commandCalls(CreateBackupSelectionCommand)).toHaveLength(3);
  });

  it("does not retry the selection on a refusal that propagation does not explain", async () => {
    backup.on(CreateBackupPlanCommand).resolves({ BackupPlanId: "plan-1" });
    backup
      .on(CreateBackupSelectionCommand)
      .rejects(Object.assign(new Error("Too many selections"), { name: "LimitExceededException" }));
    havePlanAfterCreate();
    await expect(ensureBackups(aws())).rejects.toThrow("Too many selections");
    expect(backup.commandCalls(CreateBackupSelectionCommand)).toHaveLength(1);
  });

  it("finishes a setup that stopped between the plan and the selection, and says it set backups up", async () => {
    havePlan({ on: false, offTag: false });
    backup.on(CreateBackupSelectionCommand).resolves({ SelectionId: "sel-1" });
    const result = await ensureBackups(aws());
    expect(result.created).toBe(true);
    expect(backup.commandCalls(CreateBackupSelectionCommand)).toHaveLength(1);
    expect(backup.commandCalls(CreateBackupPlanCommand)).toEqual([]);
  });

  it("reads a sign-in without the grants as not set up, with the bootstrap update (BACKUP-004)", async () => {
    backup.on(DescribeRegionSettingsCommand).rejects(accessDenied());
    const result = await ensureBackups(aws());
    expect(result).toEqual({
      created: false,
      setup: { state: "not-set-up", command: "starkeep update --platform --bootstrap" },
    });
  });

  it("leaves backups not set up where the account has AWS Backup off for DSQL", async () => {
    backup
      .on(DescribeRegionSettingsCommand)
      .resolves({ ResourceTypeOptInPreference: { DSQL: false } });
    const result = await ensureBackups(aws());
    expect(result.created).toBe(false);
    expect(result.setup).toEqual({
      state: "not-set-up",
      command: "starkeep update --platform",
      reason:
        "AWS Backup is off for Aurora DSQL in us-east-2. Turn it on in the AWS Backup console's Settings, then run `starkeep update --platform`.",
    });
    expect(backup.commandCalls(CreateBackupVaultCommand)).toEqual([]);
  });
});

describe("readBackupState", () => {
  it("reads the settings, the last backup and the kept backups (BACKUP-001)", async () => {
    havePlan();
    haveRecoveryPoints([point(1, ago(2 * DAY), true), point(2, ago(7 * HOUR), true)]);
    haveJobs([
      {
        BackupJobId: "j1",
        State: "COMPLETED",
        CreationDate: ago(7 * HOUR),
        CreatedBy: { BackupPlanId: "plan-1" },
      },
    ]);
    const state = await readBackupState(aws());
    expect(state.setup).toMatchObject({ state: "on", frequency: "daily", keepDays: 30 });
    expect(state.lastJob).toMatchObject({ id: "j1", state: "COMPLETED", scheduled: true });
    expect(state.kept.map((k) => k.id.slice(-4))).toEqual(["rp-2", "rp-1"]);
    expect(state.warning).toBeNull();
    expect(backup.commandCalls(ListBackupJobsCommand)[0]!.args[0].input).toMatchObject({
      ByResourceArn: CLUSTER_ARN,
    });
    // Without kinds asked for, the status reads no tags.
    expect(backup.commandCalls(ListTagsCommand)).toEqual([]);
  });

  it("warns when the last backup failed, with AWS's reason (BACKUP-002)", async () => {
    havePlan();
    haveRecoveryPoints([point(1, ago(30 * HOUR), true)]);
    haveJobs([
      {
        BackupJobId: "j2",
        State: "FAILED",
        StatusMessage: "Cluster is not available.",
        CreationDate: ago(7 * HOUR),
        CreatedBy: { BackupPlanId: "plan-1" },
      },
    ]);
    const state = await readBackupState(aws());
    expect(state.warning).toEqual({
      kind: "failed",
      at: ago(7 * HOUR),
      reason: "Cluster is not available.",
    });
  });

  it("clears the warning once a later backup succeeds, of any kind, and names that backup as the last (BACKUP-002)", async () => {
    havePlan();
    haveRecoveryPoints([point(1, ago(30 * HOUR), true), point(2, ago(HOUR), false)]);
    haveJobs([
      {
        BackupJobId: "j2",
        State: "FAILED",
        StatusMessage: "Cluster is not available.",
        CreationDate: ago(7 * HOUR),
        CreatedBy: { BackupPlanId: "plan-1" },
      },
      { BackupJobId: "j3", State: "COMPLETED", CreationDate: ago(HOUR) },
    ]);
    const state = await readBackupState(aws());
    expect(state.warning).toBeNull();
    expect(state.lastJob).toMatchObject({ id: "j3", state: "COMPLETED" });
  });

  it("warns when a backup on demand failed after the last success", async () => {
    havePlan();
    haveRecoveryPoints([point(1, ago(7 * HOUR), true)]);
    haveJobs([
      {
        BackupJobId: "j1",
        State: "COMPLETED",
        CreationDate: ago(7 * HOUR),
        CreatedBy: { BackupPlanId: "plan-1" },
      },
      { BackupJobId: "j4", State: "FAILED", StatusMessage: "Throttled.", CreationDate: ago(HOUR) },
    ]);
    expect((await readBackupState(aws())).warning).toEqual({
      kind: "failed",
      at: ago(HOUR),
      reason: "Throttled.",
    });
  });

  it("never warns while scheduled backups are off, even after a failed backup", async () => {
    havePlan({ on: false });
    haveRecoveryPoints([]);
    haveJobs([
      {
        BackupJobId: "j2",
        State: "FAILED",
        StatusMessage: "Cluster is not available.",
        CreationDate: ago(7 * HOUR),
        CreatedBy: { BackupPlanId: "plan-1" },
      },
    ]);
    const state = await readBackupState(aws());
    expect(state.warning).toBeNull();
    expect(state.lastJob).toMatchObject({ state: "FAILED" });
  });

  it.each(["EXPIRED", "ABORTED"])(
    "warns when the last scheduled backup ended %s, which leaves no backup",
    async (ended) => {
      havePlan();
      haveRecoveryPoints([point(1, ago(30 * HOUR), true)]);
      haveJobs([
        {
          BackupJobId: "j2",
          State: ended,
          CreationDate: ago(7 * HOUR),
          CreatedBy: { BackupPlanId: "plan-1" },
        },
      ]);
      expect((await readBackupState(aws())).warning).toEqual({
        kind: "failed",
        at: ago(7 * HOUR),
        reason: ended.toLowerCase(),
      });
    },
  );

  it("warns when no backup succeeded for twice the interval, and not while off (BACKUP-003)", async () => {
    havePlan();
    haveRecoveryPoints([point(1, ago(2 * DAY + HOUR), true)]);
    haveJobs([]);
    expect((await readBackupState(aws())).warning).toEqual({
      kind: "stale",
      since: ago(2 * DAY + HOUR),
    });

    backup.reset();
    havePlan({ on: false });
    haveRecoveryPoints([point(1, ago(2 * DAY + HOUR), true)]);
    haveJobs([]);
    expect((await readBackupState(aws())).warning).toBeNull();
  });

  it("does not warn at exactly twice the interval", async () => {
    havePlan();
    haveRecoveryPoints([point(1, ago(2 * DAY), true)]);
    haveJobs([]);
    expect((await readBackupState(aws())).warning).toBeNull();
  });

  it("does not warn about a plan younger than twice the interval", async () => {
    havePlan({ createdAt: ago(DAY) });
    haveRecoveryPoints([]);
    haveJobs([]);
    expect((await readBackupState(aws())).warning).toBeNull();
  });

  it("reads a plan without its selection and without the operator's off mark as not set up", async () => {
    havePlan({ on: false, offTag: false });
    haveRecoveryPoints([]);
    haveJobs([]);
    expect((await readBackupState(aws())).setup).toEqual({
      state: "not-set-up",
      command: "starkeep update --platform",
    });
  });

  it("names the update command when backups are not set up (BACKUP-004)", async () => {
    backup.on(ListBackupPlansCommand).rejects(accessDenied());
    expect((await readBackupState(aws())).setup).toEqual({
      state: "not-set-up",
      command: "starkeep update --platform --bootstrap",
    });
    backup.reset();
    backup.on(ListBackupPlansCommand).resolves({ BackupPlansList: [] });
    expect((await readBackupState(aws())).setup).toEqual({
      state: "not-set-up",
      command: "starkeep update --platform",
    });
  });

  it("shows a running backup from AWS alone, with no state on this computer (BACKUP-008)", async () => {
    havePlan();
    haveRecoveryPoints([point(1, ago(7 * HOUR), true)]);
    haveJobs([{ BackupJobId: "j3", State: "RUNNING", CreationDate: ago(5 * 60 * 1000) }]);
    const state = await readBackupState(aws());
    expect(state.running).toMatchObject({ id: "j3", createdAt: ago(5 * 60 * 1000) });
  });

  it("reads each backup's kind, with a tag read only for backups the schedule did not take (BACKUP-018)", async () => {
    havePlan();
    haveRecoveryPoints([
      point(1, ago(3 * DAY), true),
      point(2, ago(2 * DAY), false),
      point(3, ago(DAY), false),
    ]);
    haveJobs([]);
    backup
      .on(ListTagsCommand, { ResourceArn: point(2, NOW, false).RecoveryPointArn })
      .resolves({ Tags: { "starkeep:backupKind": "on-demand" } });
    backup.on(ListTagsCommand, { ResourceArn: point(3, NOW, false).RecoveryPointArn }).resolves({
      Tags: { "starkeep:backupKind": "before-upgrade", "starkeep:upgradeId": "0007-prefix-move" },
    });
    const state = await readBackupState(aws(), { kinds: true });
    expect(state.kept.map((k) => k.kind)).toEqual([
      { kind: "before-upgrade", upgradeId: "0007-prefix-move" },
      { kind: "on-demand" },
      { kind: "scheduled" },
    ]);
    expect(backup.commandCalls(ListTagsCommand)).toHaveLength(2);
  });

  it("pages through every kept backup", async () => {
    havePlan();
    const first = Array.from({ length: 1000 }, (_, i) => point(i, ago((i + 2) * HOUR), true));
    backup
      .on(ListRecoveryPointsByBackupVaultCommand)
      .resolvesOnce({ RecoveryPoints: first, NextToken: "page-2" })
      .resolvesOnce({ RecoveryPoints: [point(1000, ago(2000 * HOUR), true)] });
    haveJobs([]);
    const state = await readBackupState(aws());
    expect(state.kept).toHaveLength(1001);
    expect(
      backup.commandCalls(ListRecoveryPointsByBackupVaultCommand)[1]!.args[0].input,
    ).toMatchObject({ NextToken: "page-2" });
  });
});

describe("changing the schedule", () => {
  it("changes the frequency and the time kept, and either alone keeps the other (BACKUP-009)", async () => {
    havePlan();
    backup.on(UpdateBackupPlanCommand).resolves({});
    await changeBackupSettings(aws(), { frequency: "weekly", keepDays: 90 });
    await changeBackupSettings(aws(), { keepDays: 60 });
    const rules = backup
      .commandCalls(UpdateBackupPlanCommand)
      .map((c) => c.args[0].input.BackupPlan!.Rules![0]!);
    expect(rules.map((r) => [r.ScheduleExpression, r.Lifecycle?.DeleteAfterDays])).toEqual([
      ["cron(0 5 ? * SUN *)", 90],
      // The second change read the plan as daily (the mock), and kept it.
      ["cron(0 5 ? * * *)", 60],
    ]);
  });

  it("refuses a time kept shorter than the interval, and changes nothing (BACKUP-011)", async () => {
    havePlan();
    await expect(
      changeBackupSettings(aws(), { frequency: "monthly", keepDays: 30 }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: "Keep backups at least 31 days for monthly backups.",
    });
    expect(backup.commandCalls(UpdateBackupPlanCommand)).toEqual([]);
  });

  it("keeps a custom schedule under a change of the time kept alone", async () => {
    havePlan({ schedule: "cron(30 2 ? * * *)" });
    backup.on(UpdateBackupPlanCommand).resolves({});
    await changeBackupSettings(aws(), { keepDays: 14 });
    expect(
      backup.commandCalls(UpdateBackupPlanCommand)[0]!.args[0].input.BackupPlan!.Rules![0]!
        .ScheduleExpression,
    ).toBe("cron(30 2 ? * * *)");
  });

  it("turns scheduled backups off by marking the plan off, then deleting the selection only, and deletes no backup (BACKUP-010, BACKUP-012)", async () => {
    havePlan();
    backup.on(DeleteBackupSelectionCommand).resolves({});
    backup.on(TagResourceCommand).resolves({});
    await setScheduledBackups(aws(), false);
    expect(backup.commandCalls(TagResourceCommand)[0]!.args[0].input).toEqual({
      ResourceArn: PLAN_ARN,
      Tags: { "starkeep:backups": "off" },
    });
    const order = backup.calls().map((c) => c.args[0].constructor.name);
    expect(order.indexOf("TagResourceCommand")).toBeLessThan(
      order.indexOf("DeleteBackupSelectionCommand"),
    );
    expect(backup.commandCalls(DeleteBackupSelectionCommand)[0]!.args[0].input).toEqual({
      BackupPlanId: "plan-1",
      SelectionId: "sel-1",
    });
    const names = backup.calls().map((c) => c.args[0].constructor.name);
    expect(names.filter((n) => /Delete(RecoveryPoint|BackupPlan|BackupVault)/.test(n))).toEqual([]);
    expect(backup.commandCalls(UpdateBackupPlanCommand)).toEqual([]);
  });

  it("turns scheduled backups on again with the saved settings (BACKUP-013)", async () => {
    havePlan({ schedule: "cron(0 5 ? * SUN *)", keep: 90, on: false });
    backup.on(CreateBackupSelectionCommand).resolves({ SelectionId: "sel-2" });
    backup.on(UntagResourceCommand).resolves({});
    await setScheduledBackups(aws(), true);
    expect(backup.commandCalls(CreateBackupSelectionCommand)).toHaveLength(1);
    expect(backup.commandCalls(UntagResourceCommand)[0]!.args[0].input).toEqual({
      ResourceArn: PLAN_ARN,
      TagKeyList: ["starkeep:backups"],
    });
    // The mark goes last, so a half-done "on" still reads as "off", never as not set up.
    const order = backup.calls().map((c) => c.args[0].constructor.name);
    expect(order.indexOf("CreateBackupSelectionCommand")).toBeLessThan(
      order.indexOf("UntagResourceCommand"),
    );
    expect(backup.commandCalls(UpdateBackupPlanCommand)).toEqual([]);
  });
});

describe("backUpCloudDatabase", () => {
  const events: OperationEvent[] = [];
  const emit = (e: OperationEvent) => events.push(e);
  const progress = () =>
    events.filter((e) => e.type === "progress").map((e) => (e as { message: string }).message);
  const RP = "arn:aws:backup:us-east-2:123456789012:recovery-point:new";

  beforeEach(() => {
    events.length = 0;
    backup.on(StartBackupJobCommand).resolves({ BackupJobId: "job-1" });
    backup.on(DescribeRecoveryPointCommand).resolves({
      CompletionDate: new Date("2026-12-08T12:03:00Z"),
      CalculatedLifecycle: { DeleteAt: new Date("2027-01-07T12:03:00Z") },
    });
  });

  it("starts a backup with the saved time kept, waits for it, and returns its id, time and expiry (BACKUP-005)", async () => {
    havePlan();
    haveJobs([]);
    backup
      .on(DescribeBackupJobCommand)
      .resolvesOnce({ State: "CREATED" })
      .resolvesOnce({ State: "RUNNING", PercentDone: "40.0" })
      .resolves({ State: "COMPLETED", RecoveryPointArn: RP });

    const result = await backUpCloudDatabase(aws(), { kind: "on-demand" }, emit);

    expect(result).toEqual({
      backupId: RP,
      finishedAt: "2026-12-08T12:03:00.000Z",
      expiresAt: "2027-01-07T12:03:00.000Z",
    });
    expect(progress()).toEqual(["Backing up the cloud database.", "  40% done"]);
    expect(backup.commandCalls(StartBackupJobCommand)[0]!.args[0].input).toEqual({
      BackupVaultName: "sk-backups",
      ResourceArn: CLUSTER_ARN,
      IamRoleArn: ROLE_ARN,
      StartWindowMinutes: 60,
      CompleteWindowMinutes: 180,
      Lifecycle: { DeleteAfterDays: 30 },
      RecoveryPointTags: { "starkeep:backupKind": "on-demand" },
    });
  });

  it.each(["FAILED", "ABORTED", "EXPIRED"] as const)(
    "raises BACKUP_FAILED with AWS's reason for a %s job (BACKUP-006)",
    async (state) => {
      havePlan();
      haveJobs([]);
      backup
        .on(DescribeBackupJobCommand)
        .resolves({ State: state, StatusMessage: "Cluster is not available." });
      await expect(backUpCloudDatabase(aws(), { kind: "on-demand" }, emit)).rejects.toMatchObject({
        code: "BACKUP_FAILED",
        message: "Backup failed: Cluster is not available.",
      });
    },
  );

  it("raises BACKUP_FAILED when AWS refuses to start the backup", async () => {
    havePlan();
    haveJobs([]);
    backup
      .on(StartBackupJobCommand)
      .rejects(
        Object.assign(new Error("Invalid vault."), { name: "InvalidParameterValueException" }),
      );
    await expect(backUpCloudDatabase(aws(), { kind: "on-demand" }, emit)).rejects.toMatchObject({
      code: "BACKUP_FAILED",
      message: "Backup failed: Invalid vault.",
    });
  });

  it("says it waits for a running backup, then takes its own (BACKUP-007)", async () => {
    havePlan();
    haveJobs([{ BackupJobId: "sched", State: "RUNNING", CreationDate: ago(10 * 60 * 1000) }]);
    backup.on(DescribeBackupJobCommand).resolves({ State: "COMPLETED", RecoveryPointArn: RP });
    await backUpCloudDatabase(aws(), { kind: "on-demand" }, emit);
    expect(progress()[0]).toBe("Waiting for the running backup to finish.");
    expect(backup.commandCalls(StartBackupJobCommand)).toHaveLength(1);
  });

  it("keeps the saved time kept while the schedule is off (BACKUP-014, R7)", async () => {
    havePlan({ keep: 14, on: false });
    haveJobs([]);
    backup.on(DescribeBackupJobCommand).resolves({ State: "COMPLETED", RecoveryPointArn: RP });
    await backUpCloudDatabase(aws(), { kind: "on-demand" }, emit);
    expect(backup.commandCalls(StartBackupJobCommand)[0]!.args[0].input.Lifecycle).toEqual({
      DeleteAfterDays: 14,
    });
    expect(progress()).not.toContain("Backups are off. Backing up before the upgrade.");
  });

  it("tags a backup before an upgrade with the upgrade, and says when the schedule is off (CLOUD-SETUP-252, F63 option 1)", async () => {
    havePlan({ on: false });
    haveJobs([]);
    backup.on(DescribeBackupJobCommand).resolves({ State: "COMPLETED", RecoveryPointArn: RP });
    await backUpCloudDatabase(
      aws(),
      { kind: "before-upgrade", upgradeId: "0007-prefix-move" },
      emit,
    );
    expect(progress()[0]).toBe("Backups are off. Backing up before the upgrade.");
    expect(backup.commandCalls(StartBackupJobCommand)[0]!.args[0].input.RecoveryPointTags).toEqual({
      "starkeep:backupKind": "before-upgrade",
      "starkeep:upgradeId": "0007-prefix-move",
    });
  });

  it("retries a throttled poll", async () => {
    havePlan();
    haveJobs([]);
    backup
      .on(DescribeBackupJobCommand)
      .rejectsOnce(Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" }))
      .resolves({ State: "COMPLETED", RecoveryPointArn: RP });
    await expect(backUpCloudDatabase(aws(), { kind: "on-demand" }, emit)).resolves.toMatchObject({
      backupId: RP,
    });
  });

  it("raises BACKUPS_NOT_SET_UP with the command that sets them up", async () => {
    backup.on(ListBackupPlansCommand).rejects(accessDenied());
    await expect(backUpCloudDatabase(aws(), { kind: "on-demand" }, emit)).rejects.toMatchObject({
      code: "BACKUPS_NOT_SET_UP",
      message: "Backups: not set up. Run `starkeep update --platform --bootstrap` to set them up.",
    });
    expect(backup.commandCalls(StartBackupJobCommand)).toEqual([]);
  });
});
