import type { IamStatement } from "../iam-utils.js";

/**
 * Inline policy statements for the ${StackPrefix}-backup-role, the role AWS
 * Backup assumes to back up the deployment's DSQL cluster (STA-309, plan D2).
 *
 * `backup:StartBackupJob` authorizes against the vault only, so this role's
 * reach decides what a backup can read. Its `dsql:StartBackupJob` holds to
 * clusters tagged with the deployment's `starkeep:stackPrefix`: a job for any
 * other cluster fails at once (probe 9). The role holds no copy and no
 * restore grant, so a copy action someone adds to the plan fails too
 * (probe 13). It replaces the managed `AWSBackupServiceRolePolicyForBackup`,
 * which reaches every resource type in the account.
 */
export function backupRolePolicyStatements(stackPrefix: string): IamStatement[] {
  return [
    {
      Sid: "BackupRoleStartOwnClusterBackup",
      Effect: "Allow",
      Action: "dsql:StartBackupJob",
      Resource: "arn:aws:dsql:*:*:cluster/*",
      Condition: {
        StringEquals: { "aws:ResourceTag/starkeep:stackPrefix": stackPrefix },
      },
    },
    {
      Sid: "BackupRoleReadClusters",
      Effect: "Allow",
      Action: [
        "dsql:GetBackupJob",
        "dsql:StopBackupJob",
        "dsql:GetCluster",
        "dsql:ListClusters",
        "dsql:ListTagsForResource",
        "tag:GetResources",
      ],
      Resource: "*",
    },
    {
      Sid: "BackupRoleDecryptThroughDsql",
      Effect: "Allow",
      Action: "kms:Decrypt",
      Resource: "*",
      Condition: { StringLike: { "kms:ViaService": "dsql.*.amazonaws.com" } },
    },
    {
      Sid: "BackupRoleOwnVault",
      Effect: "Allow",
      Action: "backup:DescribeBackupVault",
      Resource: `arn:aws:backup:*:*:backup-vault:${stackPrefix}-backups`,
    },
    {
      Sid: "BackupRoleTagRecoveryPoints",
      Effect: "Allow",
      Action: "backup:TagResource",
      Resource: "arn:aws:backup:*:*:recovery-point:*",
    },
  ];
}
