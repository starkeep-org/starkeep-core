/**
 * The cloud database's backups on real AWS (STA-309), with the cloud
 * operator's sign-in credentials, as `starkeep cloud backup` uses them:
 *
 * - The install set backups up: daily, each kept 30 days (CLOUD-SETUP-240).
 * - A backup on demand finishes, and the list names it "on demand" with its
 *   expiry (BACKUP-005, BACKUP-018).
 * - The sign-in may start and list backups but never restore, delete or copy
 *   one (CLOUD-SETUP-253).
 * - The sign-in turns scheduled backups off and on through the plan's off
 *   mark, and may not remove the plan's prefix tag (BACKUP-012, BACKUP-013).
 *   The IAM simulator cannot evaluate the tag grants, so only this step
 *   checks them. The backup role's refusal of another resource
 *   starts a job that fails later, so the IAM simulator tests cover it
 *   (`iam-permission-tests`).
 *
 * The bootstrap teardown deletes the backups with `--delete-backups`
 * (`installers.ts`), so a test deployment leaves none behind (CLOUD-SETUP-248).
 */
import {
  BackupClient,
  DeleteRecoveryPointCommand,
  StartCopyJobCommand,
  StartRestoreJobCommand,
  TagResourceCommand,
  UntagResourceCommand,
} from "@aws-sdk/client-backup";
import {
  backUpCloudDatabase,
  backupAwsForAdmin,
  backupNames,
  listKeptBackups,
  readBackupSetup,
  readBackupState,
  setScheduledBackups,
  type BackupAws,
  type BackUpResult,
} from "@starkeep/admin-installer/backups";
import { expect, it } from "vitest";
import { REGION } from "./env.js";
import type { AdminSession } from "./installers.js";
import type { TestStackConfig } from "./run-state.js";

export interface BackupStepsContext {
  config: () => TestStackConfig;
  session: () => AdminSession;
}

/** A DSQL backup takes minutes; AWS may also queue it behind a scheduled one. */
const BACKUP_TIMEOUT_MS = 40 * 60 * 1000;

export function defineBackupSteps(s: BackupStepsContext): void {
  let aws: BackupAws;
  let taken: BackUpResult;
  const credentials = () => {
    const c = s.session().awsCredentials;
    return {
      accessKeyId: c.accessKeyId,
      secretAccessKey: c.secretAccessKey,
      sessionToken: c.sessionToken,
    };
  };
  const signInClient = () => new BackupClient({ region: REGION, credentials: credentials() });

  /** The AWS error name a sign-in call fails with, or "allowed". */
  async function refusal(command: object): Promise<string> {
    try {
      await signInClient().send(command as never);
      return "allowed";
    } catch (err) {
      return (err as { name?: string }).name ?? String(err);
    }
  }

  it("the install set up daily backups, each kept 30 days (CLOUD-SETUP-240)", async () => {
    const config = s.config() as unknown as Record<string, unknown> & { stackPrefix: string };
    aws = await backupAwsForAdmin(config, { region: REGION, stsCredentials: credentials() });
    const state = await readBackupState(aws);
    expect(state.setup).toMatchObject({ state: "on", frequency: "daily", keepDays: 30 });
  });

  it(
    "backs up the cloud database on demand, and lists the backup with its kind and expiry (BACKUP-005, BACKUP-018)",
    async () => {
      const progress: string[] = [];
      taken = await backUpCloudDatabase(aws, { kind: "on-demand" }, (e) => {
        if (e.type === "progress") progress.push(e.message);
      });
      expect(progress).toContain("Backing up the cloud database.");
      const keptDays =
        (Date.parse(taken.expiresAt) - Date.parse(taken.finishedAt)) / (24 * 60 * 60 * 1000);
      expect(Math.round(keptDays)).toBe(30);
      const kept = await listKeptBackups(aws, { kinds: true });
      expect(kept.find((k) => k.id === taken.backupId)).toMatchObject({
        kind: { kind: "on-demand" },
      });
    },
    BACKUP_TIMEOUT_MS,
  );

  it("the sign-in cannot restore, delete or copy a backup (CLOUD-SETUP-253)", async () => {
    const vault = backupNames(aws.target.stackPrefix).vault;
    const role = `arn:aws:iam::${aws.target.accountId}:role/${backupNames(aws.target.stackPrefix).role}`;
    expect(
      await refusal(
        new StartRestoreJobCommand({
          RecoveryPointArn: taken.backupId,
          IamRoleArn: role,
          Metadata: {},
        }),
      ),
    ).toBe("AccessDeniedException");
    expect(
      await refusal(
        new DeleteRecoveryPointCommand({
          BackupVaultName: vault,
          RecoveryPointArn: taken.backupId,
        }),
      ),
    ).toBe("AccessDeniedException");
    expect(
      await refusal(
        new StartCopyJobCommand({
          RecoveryPointArn: taken.backupId,
          SourceBackupVaultName: vault,
          DestinationBackupVaultArn: `arn:aws:backup:${REGION}:${aws.target.accountId}:backup-vault:Default`,
          IamRoleArn: role,
        }),
      ),
    ).toBe("AccessDeniedException");
  });

  it(
    "turns scheduled backups off and on, and may not untag the plan's prefix (BACKUP-012, BACKUP-013)",
    async () => {
      let on: Awaited<ReturnType<typeof setScheduledBackups>>;
      try {
        const off = await setScheduledBackups(aws, false);
        expect(off).toMatchObject({ state: "off", frequency: "daily", keepDays: 30 });
        expect((await readBackupSetup(aws)).state).toBe("off");
      } finally {
        // Backups go back on even when a check above fails: the standard run
        // keeps the stack, and the next run's first step expects them on.
        on = await setScheduledBackups(aws, true);
      }
      expect(on).toMatchObject({ state: "on", frequency: "daily", keepDays: 30 });
      if (on.state === "not-set-up") return;
      const untagged = await refusal(
        new UntagResourceCommand({ ResourceArn: on.planArn, TagKeyList: ["StackPrefix"] }),
      );
      if (untagged === "allowed") {
        // Put the prefix back, so the deployment keeps its plan.
        await signInClient().send(
          new TagResourceCommand({
            ResourceArn: on.planArn,
            Tags: { StackPrefix: aws.target.stackPrefix },
          }),
        );
      }
      expect(untagged).toBe("AccessDeniedException");
    },
    2 * 60 * 1000,
  );
}
