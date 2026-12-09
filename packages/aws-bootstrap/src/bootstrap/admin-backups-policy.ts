import type { IamStatement } from "../iam-utils.js";

/**
 * The cloud operator's backup grants: the managed policy
 * ${StackPrefix}-admin-backups, attached to the admin-app role (STA-309, plan
 * D7). A managed policy of its own keeps the admin-app role's inline policy,
 * and its 10,240-character quota, apart.
 *
 * The sign-in may start, list and schedule backups of its own deployment. It
 * may never restore, delete or copy a backup, nor delete the vault or the
 * plan: a restore creates a database the restorer can read, and the admin
 * session never reads members' rows (section "Stance" of
 * docs/data-roles-and-permissions.md). Those actions stay with the AWS
 * account's own credentials.
 *
 * Plans carry a random id in their ARN, so the plan statements hold to plans
 * tagged `StackPrefix=<prefix>`, and a new plan must carry that tag. Tagging
 * a plan needs the tag both in the request and on the plan. While
 * CreateBackupPlan tags the new plan, AWS reads the request's tags as the
 * plan's own, so the create passes; a later TagResource on an untagged plan or
 * another deployment's plan fails, so the sign-in cannot claim either (probe
 * at step 7, 2026-12-09).
 */
export function adminBackupsPolicyStatements(stackPrefix: string): IamStatement[] {
  const vault = `arn:aws:backup:*:*:backup-vault:${stackPrefix}-backups`;
  const plans = "arn:aws:backup:*:*:backup-plan:*";
  return [
    {
      Sid: "BackupsStartIntoOwnVault",
      Effect: "Allow",
      Action: [
        "backup:StartBackupJob",
        "backup:CreateBackupVault",
        "backup:DescribeBackupVault",
        "backup:ListRecoveryPointsByBackupVault",
        "backup:TagResource",
      ],
      Resource: vault,
    },
    {
      Sid: "BackupsTagNewPlan",
      Effect: "Allow",
      Action: "backup:TagResource",
      Resource: plans,
      Condition: {
        StringEquals: {
          "aws:RequestTag/StackPrefix": stackPrefix,
          "aws:ResourceTag/StackPrefix": stackPrefix,
        },
      },
    },
    {
      Sid: "BackupsVaultKeyThroughBackup",
      Effect: "Allow",
      Action: [
        "kms:CreateGrant",
        "kms:GenerateDataKey",
        "kms:Decrypt",
        "kms:RetireGrant",
        "kms:DescribeKey",
      ],
      Resource: "*",
      Condition: { StringLike: { "kms:ViaService": "backup.*.amazonaws.com" } },
    },
    {
      Sid: "BackupsPassRole",
      Effect: "Allow",
      Action: "iam:PassRole",
      Resource: `arn:aws:iam::*:role/${stackPrefix}-backup-role`,
      Condition: { StringEquals: { "iam:PassedToService": "backup.amazonaws.com" } },
    },
    {
      Sid: "BackupsCreatePlan",
      Effect: "Allow",
      Action: "backup:CreateBackupPlan",
      Resource: "*",
      Condition: { StringEquals: { "aws:RequestTag/StackPrefix": stackPrefix } },
    },
    {
      Sid: "BackupsOwnPlan",
      Effect: "Allow",
      Action: [
        "backup:GetBackupPlan",
        "backup:UpdateBackupPlan",
        "backup:ListBackupSelections",
        "backup:GetBackupSelection",
        "backup:CreateBackupSelection",
        "backup:DeleteBackupSelection",
        "backup:ListTags",
      ],
      Resource: plans,
      Condition: { StringEquals: { "aws:ResourceTag/StackPrefix": stackPrefix } },
    },
    {
      // "Off" marks the plan `starkeep:backups=off` (contingency C4), so a
      // plan without its selection reads as "off" only by the operator's
      // choice. The mark is the only key the sign-in may set or remove.
      Sid: "BackupsMarkOwnPlanOff",
      Effect: "Allow",
      Action: ["backup:TagResource", "backup:UntagResource"],
      Resource: plans,
      Condition: {
        StringEquals: { "aws:ResourceTag/StackPrefix": stackPrefix },
        "ForAllValues:StringEquals": { "aws:TagKeys": ["starkeep:backups"] },
      },
    },
    {
      Sid: "BackupsReadRecoveryPoints",
      Effect: "Allow",
      Action: ["backup:DescribeRecoveryPoint", "backup:ListTags"],
      Resource: "arn:aws:backup:*:*:recovery-point:*",
    },
    {
      Sid: "BackupsList",
      Effect: "Allow",
      Action: [
        "backup:ListBackupPlans",
        "backup:ListBackupJobs",
        "backup:DescribeBackupJob",
        "backup:DescribeRegionSettings",
        // CreateBackupVault mounts the vault's storage (probe 14).
        "backup-storage:MountCapsule",
      ],
      Resource: "*",
    },
  ];
}

/** AWS Backup actions no Starkeep identity may hold (R22, CLOUD-SETUP-253). */
export const REFUSED_BACKUP_ACTIONS = [
  "backup:StartRestoreJob",
  "backup:DeleteRecoveryPoint",
  "backup:StartCopyJob",
  "backup:DeleteBackupVault",
  "backup:DeleteBackupPlan",
  "backup:PutBackupVaultAccessPolicy",
  "backup:UpdateRecoveryPointLifecycle",
] as const;
