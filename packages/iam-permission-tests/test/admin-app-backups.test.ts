/**
 * The sign-in's backup grants and the backup role's reach (STA-309,
 * CLOUD-SETUP-253): the admin-app role starts, lists and schedules backups of
 * its own deployment, and nothing restores, deletes or copies a backup. The
 * backup role backs up only the deployment's own cluster.
 *
 * The simulator cannot evaluate `backup:TagResource`, which AWS defines on
 * several resource types ("multiple.resource.types"), so
 * `packages/aws-bootstrap/__tests__/policies.test.ts` pins those statements.
 */
import { describe, expect, test } from "vitest";
import { buildContext } from "../src/contexts";
import { simulateOne } from "../src/simulate";

const INPUT = { stackPrefix: "starkeep", accountId: "000000000000", region: "us-east-2" };
const ARN = `arn:aws:backup:${INPUT.region}:${INPUT.accountId}`;
const VAULT = `${ARN}:backup-vault:starkeep-backups`;
const OTHER_VAULT = `${ARN}:backup-vault:other-backups`;
const PLAN = `${ARN}:backup-plan:11111111-2222-3333-4444-555555555555`;
const RECOVERY_POINT = `${ARN}:recovery-point:abcd`;
const BACKUP_ROLE = `arn:aws:iam::${INPUT.accountId}:role/starkeep-backup-role`;
const OWN_PLAN = { "aws:ResourceTag/StackPrefix": "starkeep" };
const OTHER_PLAN = { "aws:ResourceTag/StackPrefix": "other" };

const admin = () => buildContext("admin-app", INPUT);

describe("admin-app: backups it may start, list and schedule", () => {
  test.each([
    ["backup:StartBackupJob", VAULT, {}],
    ["backup:CreateBackupVault", VAULT, {}],
    ["backup:DescribeBackupVault", VAULT, {}],
    ["backup:ListRecoveryPointsByBackupVault", VAULT, {}],
    ["backup:DescribeRecoveryPoint", RECOVERY_POINT, {}],
    ["backup:ListTags", RECOVERY_POINT, {}],
    ["backup:ListBackupPlans", "*", {}],
    ["backup:ListBackupJobs", "*", {}],
    ["backup:DescribeBackupJob", "*", {}],
    ["backup:DescribeRegionSettings", "*", {}],
    ["backup:CreateBackupPlan", "*", { "aws:RequestTag/StackPrefix": "starkeep" }],
    ["backup:GetBackupPlan", PLAN, OWN_PLAN],
    ["backup:UpdateBackupPlan", PLAN, OWN_PLAN],
    ["backup:ListBackupSelections", PLAN, OWN_PLAN],
    ["backup:CreateBackupSelection", PLAN, OWN_PLAN],
    ["backup:DeleteBackupSelection", PLAN, OWN_PLAN],
    ["iam:PassRole", BACKUP_ROLE, { "iam:PassedToService": "backup.amazonaws.com" }],
    ["kms:CreateGrant", "*", { "kms:ViaService": `backup.${INPUT.region}.amazonaws.com` }],
  ])("allows %s on %s", async (action, resource, context) => {
    const r = await simulateOne(admin(), INPUT.accountId, action, resource, context);
    expect(r.verdict).toBe("Allowed");
  });
});

describe("admin-app: what stays with the AWS account's own credentials", () => {
  test.each([
    ["backup:StartRestoreJob", RECOVERY_POINT, {}],
    ["backup:DeleteRecoveryPoint", RECOVERY_POINT, {}],
    ["backup:StartCopyJob", RECOVERY_POINT, {}],
    ["backup:UpdateRecoveryPointLifecycle", RECOVERY_POINT, {}],
    ["backup:DeleteBackupVault", VAULT, {}],
    ["backup:PutBackupVaultAccessPolicy", VAULT, {}],
    ["backup:DeleteBackupPlan", PLAN, OWN_PLAN],
  ])("refuses %s", async (action, resource, context) => {
    const r = await simulateOne(admin(), INPUT.accountId, action, resource, context);
    expect(r.verdict).toBe("ImplicitlyDenied");
  });
});

describe("admin-app: another deployment's backups", () => {
  test.each([
    ["backup:StartBackupJob", OTHER_VAULT, {}],
    ["backup:ListRecoveryPointsByBackupVault", OTHER_VAULT, {}],
    ["backup:UpdateBackupPlan", PLAN, OTHER_PLAN],
    ["backup:DeleteBackupSelection", PLAN, OTHER_PLAN],
    ["backup:CreateBackupPlan", "*", { "aws:RequestTag/StackPrefix": "other" }],
    [
      "iam:PassRole",
      `arn:aws:iam::${INPUT.accountId}:role/other-backup-role`,
      { "iam:PassedToService": "backup.amazonaws.com" },
    ],
    ["iam:PassRole", BACKUP_ROLE, { "iam:PassedToService": "lambda.amazonaws.com" }],
    ["kms:Decrypt", "*", { "kms:ViaService": `s3.${INPUT.region}.amazonaws.com` }],
  ])("refuses %s on %s", async (action, resource, context) => {
    const r = await simulateOne(admin(), INPUT.accountId, action, resource, context);
    expect(r.verdict).toBe("ImplicitlyDenied");
  });
});

describe("backup role: the deployment's own cluster only", () => {
  const cluster = `arn:aws:dsql:${INPUT.region}:${INPUT.accountId}:cluster/abc`;

  test("backs up a cluster tagged with the deployment's prefix", async () => {
    const r = await simulateOne(
      buildContext("backup-role", INPUT),
      INPUT.accountId,
      "dsql:StartBackupJob",
      cluster,
      { "aws:ResourceTag/starkeep:stackPrefix": "starkeep" },
    );
    expect(r.verdict).toBe("Allowed");
  });

  test.each<Record<string, string>>([{ "aws:ResourceTag/starkeep:stackPrefix": "other" }, {}])(
    "refuses a cluster tagged %j",
    async (context) => {
      const r = await simulateOne(
        buildContext("backup-role", INPUT),
        INPUT.accountId,
        "dsql:StartBackupJob",
        cluster,
        context,
      );
      expect(r.verdict).toBe("ImplicitlyDenied");
    },
  );

  test.each(["backup:StartCopyJob", "backup:StartRestoreJob", "backup:DeleteRecoveryPoint"])(
    "refuses %s",
    async (action) => {
      const r = await simulateOne(
        buildContext("backup-role", INPUT),
        INPUT.accountId,
        action,
        RECOVERY_POINT,
      );
      expect(r.verdict).toBe("ImplicitlyDenied");
    },
  );
});
