/**
 * `starkeep cloud backup` and its subcommands (STA-309): the status, the
 * list, a backup on demand, and the schedule's changes. The AWS Backup
 * client is the shared stand-in over one deployment's plan, selection,
 * vault and jobs; `now` runs the real operation in this process instead of
 * a detached run.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeBackupWorld } from "@starkeep/admin-installer/testing/fake-backup-client";

process.env.TZ = "UTC";
const dir = mkdtempSync(join(tmpdir(), "cli-cloud-backup-"));
process.env.STARKEEP_DIR = dir;

const NOW = new Date("2026-12-08T12:00:00Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(NOW.getTime() - ms);

const state = vi.hoisted(() => ({
  world: null as unknown as FakeBackupWorld,
  runs: [] as { name: string; input: unknown; lock: string }[],
  signIns: 0,
}));

vi.mock("../src/cloud", async (original) => {
  const { backUpCloudDatabase } = await import("@starkeep/admin-installer/backups");
  const { fakeBackupClient } = await import("@starkeep/admin-installer/testing/fake-backup-client");
  const { OperationError, exitCodeFor } =
    await import("@starkeep/admin-installer/operations/errors");
  const { CliError } = await import("../src/errors");
  return {
    ...(await original<typeof import("../src/cloud")>()),
    cloudInstalled: () => true,
    adminCredentialsOrSignIn: async () => {
      state.signIns++;
      return {
        region: "us-east-2",
        stsCredentials: { accessKeyId: "a", secretAccessKey: "s", sessionToken: "t" },
      };
    },
    runCloud: async (
      io: { event(e: unknown): void },
      run: { name: string; input: never; lock: string },
    ) => {
      state.runs.push({ name: run.name, input: run.input, lock: run.lock });
      try {
        return await backUpCloudDatabase(
          {
            client: fakeBackupClient(state.world),
            target: { stackPrefix: "sk", region: "us-east-2", accountId: "123", clusterId: "abc" },
            sleep: async () => {},
            now: () => NOW,
          },
          run.input,
          (e) => io.event(e),
        );
      } catch (err) {
        if (err instanceof OperationError) {
          throw new CliError(err.message, exitCodeFor(err.code), err.code);
        }
        throw err;
      }
    },
  };
});
vi.mock("@starkeep/admin-installer/backups", async (original) => {
  const real = await original<typeof import("@starkeep/admin-installer/backups")>();
  const { fakeBackupClient } = await import("@starkeep/admin-installer/testing/fake-backup-client");
  return {
    ...real,
    backupAwsForAdmin: async () => ({
      client: fakeBackupClient(state.world),
      target: { stackPrefix: "sk", region: "us-east-2", accountId: "123", clusterId: "abc" },
      sleep: async () => {},
      now: () => NOW,
    }),
  };
});

const { fakeBackupWorld } = await import("@starkeep/admin-installer/testing/fake-backup-client");
const { main } = await import("../src/main");
const { backUpBeforeUpgrade, backupBeforeUpgradeExists } = await import("../src/commands/backup");
const { RUN_SLOTS } = await import("@starkeep/operator/operation-runs");

const point = (n: number, at: Date, extra: Partial<FakeBackupWorld["recoveryPoints"][0]> = {}) => ({
  arn: `arn:aws:backup:us-east-2:123:recovery-point:rp-${n}`,
  createdAt: at,
  deleteAt: new Date(at.getTime() + 30 * DAY),
  scheduled: true,
  ...extra,
});

/** 30 daily backups, the newest 7 hours old, and the job that took it. */
function thirtyDaily(): Partial<FakeBackupWorld> {
  return {
    prefix: "sk",
    recoveryPoints: Array.from({ length: 30 }, (_, i) => point(i, ago(i * DAY + 7 * HOUR))),
    jobs: [{ id: "j0", state: "COMPLETED", createdAt: ago(7 * HOUR), scheduled: true }],
  };
}

async function run(argv: string[]) {
  let out = "";
  let err = "";
  const code = await main(argv, {
    cwd: dir,
    interactive: false,
    stdout: (t) => void (out += t),
    stderr: (t) => void (err += t),
  });
  const lines = out.split("\n").filter((l) => l.startsWith("{"));
  const result = lines.length > 0 ? (JSON.parse(lines.at(-1)!) as Record<string, any>) : null;
  return { code, out, err, result };
}

beforeEach(() => {
  state.world = fakeBackupWorld(thirtyDaily());
  state.runs = [];
  state.signIns = 0;
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      stackPrefix: "sk",
      userPoolId: "us-east-2_abc",
      accountId: "123",
      auroraEndpoint: "abc.dsql.us-east-2.on.aws",
    }),
  );
});

const writes = () =>
  state.world.calls.filter(
    (c) => /^(Create|Update|Delete|Start)/.test(c) && c !== "CreateBackupVault",
  );

describe("starkeep cloud backup", () => {
  it("shows the settings, the last backup and the kept backups, and changes nothing (BACKUP-001)", async () => {
    const { code, out } = await run(["cloud", "backup"]);
    expect(code).toBe(0);
    expect(out).toContain("Backups: daily, kept 30 days.");
    expect(out).toContain("Last backup: 2026-12-08 05:00 UTC, succeeded.");
    expect(out).toContain(
      "Kept: 30 backups, oldest 2026-11-09 05:00 UTC, newest 2026-12-08 05:00 UTC.",
    );
    expect(writes()).toEqual([]);
  });

  it("says the last backup failed, with AWS's reason and the command, until a later backup succeeds (BACKUP-002)", async () => {
    state.world.jobs = [
      {
        id: "j1",
        state: "FAILED",
        createdAt: ago(7 * HOUR),
        scheduled: true,
        reason: "Cluster is not available.",
      },
    ];
    const failed = await run(["cloud", "backup"]);
    expect(failed.code).toBe(0);
    expect(failed.out).toContain(
      "Last backup: 2026-12-08 05:00 UTC, failed: Cluster is not available.",
    );
    expect(failed.out).toContain("Run `starkeep cloud backup now` to back up now.");

    expect((await run(["cloud", "backup", "now"])).code).toBe(0);
    state.world.jobs.push({ id: "j2", state: "COMPLETED", createdAt: ago(HOUR) });
    const after = await run(["cloud", "backup"]);
    expect(after.out).toContain("Last backup: 2026-12-08 11:00 UTC, succeeded.");
    expect(after.out).not.toContain("failed");
    expect(after.out).not.toContain("Run `starkeep cloud backup now`");
  });

  it("warns when no backup succeeded for twice the interval, and not while off (BACKUP-003)", async () => {
    state.world.recoveryPoints = [point(1, ago(2 * DAY + 7 * HOUR))];
    state.world.jobs = [];
    const on = await run(["cloud", "backup"]);
    expect(on.out).toContain("No backup has succeeded since 2026-12-06 05:00 UTC.");
    state.world.selection = false;
    const off = await run(["cloud", "backup"]);
    expect(off.out).toContain("Backups: off.");
    expect(off.out).not.toContain("No backup has succeeded");
  });

  it("says backups are not set up with the update command, and exits 0 (BACKUP-004)", async () => {
    for (const [deny, command] of [
      [true, "starkeep update --platform --bootstrap"],
      [false, "starkeep update --platform"],
    ] as const) {
      state.world = fakeBackupWorld({ ...thirtyDaily(), deny, ...(deny ? {} : { plan: null }) });
      const { code, out } = await run(["cloud", "backup"]);
      expect(code).toBe(0);
      expect(out).toContain(`Backups: not set up. Run \`${command}\` to set them up.`);
    }
  });

  it("shows a backup still running after its terminal closed (BACKUP-008)", async () => {
    state.world.jobs.push({ id: "j2", state: "RUNNING", createdAt: ago(5 * 60 * 1000) });
    const { out } = await run(["cloud", "backup"]);
    expect(out).toContain("Running: backup started at 2026-12-08 11:55 UTC.");
  });

  it("gives a script the state as JSON", async () => {
    const { code, result } = await run(["cloud", "backup", "--json"]);
    expect(code).toBe(0);
    expect(result).toMatchObject({
      type: "result",
      ok: true,
      data: {
        state: "on",
        frequency: "daily",
        keepDays: 30,
        kept: 30,
        lastBackup: { at: "2026-12-08T05:00:00.000Z", state: "COMPLETED" },
        running: null,
        warning: null,
      },
    });
  });
});

describe("starkeep cloud backup list (BACKUP-018)", () => {
  it("lists every kept backup newest first, with its time, kind, expiry and ID, then the restore steps", async () => {
    state.world.recoveryPoints = [
      point(1, ago(3 * DAY)),
      point(2, ago(2 * DAY), { scheduled: false, tags: { "starkeep:backupKind": "on-demand" } }),
      point(3, ago(DAY), {
        scheduled: false,
        tags: { "starkeep:backupKind": "before-upgrade", "starkeep:upgradeId": "0007-move" },
      }),
    ];
    const { code, out } = await run(["cloud", "backup", "list"]);
    expect(code).toBe(0);
    const rows = out.split("\n").filter((l) => l.includes("recovery-point:"));
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatch(
      /^2026-12-07 12:00 UTC +before upgrade 0007-move +2027-01-06 +arn:aws:backup:us-east-2:123:recovery-point:rp-3$/,
    );
    expect(rows[1]).toMatch(/^2026-12-06 12:00 UTC +on demand +2027-01-05 +\S+rp-2$/);
    expect(rows[2]).toMatch(/^2026-12-05 12:00 UTC +scheduled +2027-01-04 +\S+rp-1$/);
    expect(out.trimEnd().split("\n").at(-1)).toMatch(
      /^Restore steps: \/.+\/docs\/restoring-a-backup\.md$/,
    );
    // One listing of the vault, and no job listing: the list needs neither twice.
    expect(state.world.calls.filter((c) => c === "ListRecoveryPointsByBackupVault")).toHaveLength(
      1,
    );
    expect(state.world.calls).not.toContain("ListBackupJobs");
  });

  it("says backups are not set up, lists nothing, and exits 0", async () => {
    state.world.plan = null;
    const { code, out } = await run(["cloud", "backup", "list"]);
    expect(code).toBe(0);
    expect(out).toContain("Backups: not set up. Run `starkeep update --platform` to set them up.");
    expect(out).not.toContain("Restore steps");
  });
});

describe("starkeep cloud backup now", () => {
  it("backs up with the progress and says when the backup is kept until (BACKUP-005)", async () => {
    state.world.jobStates = [{ State: "RUNNING", PercentDone: "60.0" }, { State: "COMPLETED" }];
    const { code, out } = await run(["cloud", "backup", "now"]);
    expect(code).toBe(0);
    expect(state.runs).toEqual([
      { name: "back-up-database", input: { kind: "on-demand" }, lock: "backup" },
    ]);
    expect(out).toContain("Backing up the cloud database.");
    expect(out).toContain("60% done");
    expect(out).toContain("Backup taken at 2026-12-08 12:03 UTC, kept until 2027-01-07.");
  });

  it("says why a backup failed and exits 1 (BACKUP-006)", async () => {
    state.world.jobStates = [{ State: "FAILED", StatusMessage: "Cluster is not available." }];
    const { code, out, err } = await run(["cloud", "backup", "now"]);
    expect(code).toBe(1);
    expect(out + err).toContain("Backup failed: Cluster is not available.");
  });

  it("waits for a running backup, then takes its own (BACKUP-007)", async () => {
    state.world.jobs.push({ id: "sched", state: "RUNNING", createdAt: ago(10 * 60 * 1000) });
    const { code, out } = await run(["cloud", "backup", "now"]);
    expect(code).toBe(0);
    expect(out).toContain("Waiting for the running backup to finish.");
    expect(out).toContain("Backup taken at");
  });

  it("keeps the saved time kept while backups are off, and leaves them off (BACKUP-014)", async () => {
    state.world.plan!.keepDays = 14;
    state.world.selection = false;
    const { code } = await run(["cloud", "backup", "now"]);
    expect(code).toBe(0);
    expect(state.world.inputs.StartBackupJob?.[0]).toMatchObject({
      Lifecycle: { DeleteAfterDays: 14 },
    });
    expect((await run(["cloud", "backup"])).out).toContain("Backups: off.");
  });
});

describe("starkeep cloud backup set, off and on", () => {
  it("changes the frequency and the time kept, and either alone keeps the other (BACKUP-009)", async () => {
    const both = await run(["cloud", "backup", "set", "--frequency", "weekly", "--keep", "90"]);
    expect(both.code).toBe(0);
    expect(both.out).toContain("Backups: weekly, kept 90 days.");
    const keep = await run(["cloud", "backup", "set", "--keep", "60"]);
    expect(keep.out).toContain("Backups: weekly, kept 60 days.");
    expect(state.world.plan).toMatchObject({ schedule: "cron(0 5 ? * SUN *)", keepDays: 60 });
  });

  it("says backups already taken keep their expiry, and deletes none (BACKUP-010)", async () => {
    const set = await run(["cloud", "backup", "set", "--keep", "7"]);
    expect(set.out).toContain("Backups already taken keep their expiry.");
    const off = await run(["cloud", "backup", "off"]);
    expect(off.out).toContain("Backups: off. 30 kept backups expire as scheduled.");
    expect(
      state.world.calls.filter((c) => /Delete(RecoveryPoint|BackupVault|BackupPlan)/.test(c)),
    ).toEqual([]);
  });

  it("refuses a schedule the cloud cannot keep with the limit, exits 2, and changes nothing (BACKUP-011)", async () => {
    for (const [flags, message] of [
      [
        ["--frequency", "fortnightly"],
        "Frequency must be hourly, twice-daily, daily, weekly, or monthly.",
      ],
      [["--keep", "0"], "Keep must be 1 to 3650 days."],
      [["--keep", "4000"], "Keep must be 1 to 3650 days."],
      [
        ["--frequency", "weekly", "--keep", "3"],
        "Keep backups at least 7 days for weekly backups.",
      ],
      [
        ["--frequency", "monthly", "--keep", "30"],
        "Keep backups at least 31 days for monthly backups.",
      ],
    ] as const) {
      const { code, out, err } = await run(["cloud", "backup", "set", ...flags]);
      expect(code, flags.join(" ")).toBe(2);
      expect(out + err).toContain(message);
      expect(writes()).toEqual([]);
      expect((await run(["cloud", "backup"])).out).toContain("Backups: daily, kept 30 days.");
    }
  });

  it("refuses set with neither flag as a usage error", async () => {
    const { code } = await run(["cloud", "backup", "set"]);
    expect(code).toBe(2);
    expect(writes()).toEqual([]);
  });

  it("turns scheduled backups off without asking (BACKUP-012)", async () => {
    const { code, out } = await run(["cloud", "backup", "off"]);
    expect(code).toBe(0);
    expect(out.startsWith("Backups: off.")).toBe(true);
    expect(state.world.selection).toBe(false);
    expect((await run(["cloud", "backup"])).out).toContain("Backups: off.");
  });

  it("turns them on again with the saved schedule (BACKUP-013)", async () => {
    state.world.plan!.schedule = "cron(0 5 ? * SUN *)";
    state.world.plan!.keepDays = 90;
    state.world.selection = false;
    const { code, out } = await run(["cloud", "backup", "on"]);
    expect(code).toBe(0);
    expect(out).toContain("Backups: weekly, kept 90 days.");
    expect(state.world.selection).toBe(true);
  });

  it("names the update command when backups are not set up, and exits 1", async () => {
    state.world.plan = null;
    const { code, out, err } = await run(["cloud", "backup", "off"]);
    expect(code).toBe(1);
    expect(out + err).toContain(
      "Backups: not set up. Run `starkeep update --platform` to set them up.",
    );
  });
});

describe("a backup before an upgrade (STA-295's interface, plan D5)", () => {
  it("runs in its own slot under the platform lock, so it never follows a backup on demand", async () => {
    let out = "";
    const { createIo } = await import("../src/io");
    const io = createIo({
      json: false,
      cwd: dir,
      interactive: false,
      stdout: (t) => void (out += t),
      stderr: () => {},
    });
    const result = await backUpBeforeUpgrade(io, "0007-prefix-move");
    expect(result.backupId).toMatch(/recovery-point:new$/);
    expect(state.runs).toEqual([
      {
        name: "back-up-before-upgrade",
        input: { kind: "before-upgrade", upgradeId: "0007-prefix-move" },
        lock: "platform",
      },
    ]);
    expect(RUN_SLOTS["back-up-before-upgrade"]).not.toBe(RUN_SLOTS["back-up-database"]);
    expect(state.world.inputs.StartBackupJob?.[0]).toMatchObject({
      RecoveryPointTags: { "starkeep:backupKind": "before-upgrade" },
    });
    expect(out).toContain("Backing up the cloud database.");
  });
});

describe("the backup that a resumed upgrade accepts", () => {
  const HELD_SINCE = ago(HOUR);
  const before = (n: number, at: Date, upgradeId: string, clusterId?: string) =>
    point(n, at, {
      scheduled: false,
      tags: { "starkeep:backupKind": "before-upgrade", "starkeep:upgradeId": upgradeId },
      ...(clusterId ? { clusterId } : {}),
    });
  const accepts = async (...points: ReturnType<typeof point>[]) => {
    const { createIo } = await import("../src/io");
    state.world = fakeBackupWorld({ prefix: "sk", recoveryPoints: points });
    const handle = createIo({ json: false, cwd: dir, interactive: false, stdout: () => {} });
    return backupBeforeUpgradeExists(handle, "0002_common_data", HELD_SINCE.toISOString());
  };

  it("is one taken for this upgrade since the cloud was held", async () => {
    expect(await accepts(before(1, HELD_SINCE, "0002_common_data"))).toBe(true);
  });

  it("is none from before the cloud was held, after which members wrote", async () => {
    expect(await accepts(before(1, ago(HOUR + 1), "0002_common_data"))).toBe(false);
  });

  it("is none of another cluster, another upgrade or another kind", async () => {
    expect(
      await accepts(
        before(1, NOW, "0002_common_data", "earlier-cluster"),
        before(2, NOW, "0003_app_data"),
        point(3, NOW),
      ),
    ).toBe(false);
  });

  it("is none when AWS refuses the list, so the update tries a backup and its failure says why", async () => {
    state.world = fakeBackupWorld({ prefix: "sk", deny: true });
    const { createIo } = await import("../src/io");
    const handle = createIo({ json: false, cwd: dir, interactive: false, stdout: () => {} });
    expect(
      await backupBeforeUpgradeExists(handle, "0002_common_data", HELD_SINCE.toISOString()),
    ).toBe(false);
  });
});
