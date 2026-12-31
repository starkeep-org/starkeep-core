# Restoring a backup of the cloud database

AWS Backup keeps backups of the cloud database, a DSQL cluster, in the vault `<prefix>-backups`. A restore creates a new cluster from one backup. The cloud keeps serving members from its own database the whole time. You read the rows you need from the new cluster, then delete it.

Starkeep gives the cloud operator's sign-in no restore, delete or copy rights. The steps below use the AWS account's own credentials, such as an administrator profile.

## Before you restore

Try these first, because they put records back on every member's device:

- A member restores a deleted record from Drive's Trash within the trash window, 30 days by default.
- The integrity check finds rows that the cloud lost and repairs them from a member's computer.

Never write rows from the restored cluster into the cloud's own database by hand. Sync compares each row's clock, so a row written with its old clock loses to the newer deletion on every device, and devices may never receive it. `starkeep cloud backup recover` (STA-339) will write chosen rows back as new changes that sync carries to every device.

A backup from before an upgrade holds the tables under the names of that time. Upgrade `0002_common_data` renamed the schema of the common records and moved the platform's own tables into the schema `platform`. Upgrade `0003_app_data` moved each app's tables from the app's own schema `app_<appId>` into the schema `app_data`, where a table `notes` of the app `planner` is `planner__notes`. So list the schemas of the restored cluster before you query it.

## 1. Find the backup

Run `starkeep cloud backup list`. It lists every kept backup, newest first, with its time, its kind, its expiry and its ID. The ID is the backup's recovery point ARN. Copy the ID of the backup you want.

## 2. Restore it into a new cluster

### In the AWS console

1. Open AWS Backup in the deployment's region, and open the vault `<prefix>-backups`.
2. Select the recovery point whose ARN matches the ID, and choose "Restore".
3. Keep the default settings, which create a new cluster. Choose the role "Default role", or another role that may restore.
4. Choose "Restore backup". AWS Backup shows the restore job under "Jobs", "Restore jobs".

### With the AWS CLI

AWS Backup needs a role that may restore. Starkeep's backup role, `<prefix>-backup-role`, takes backups only and cannot restore. The console creates `AWSBackupDefaultServiceRole` the first time someone chooses "Default role". Create the role when the account lacks it:

```sh
aws iam get-role --role-name AWSBackupDefaultServiceRole >/dev/null 2>&1 || {
  aws iam create-role --role-name AWSBackupDefaultServiceRole --path /service-role/ \
    --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"backup.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
  aws iam attach-role-policy --role-name AWSBackupDefaultServiceRole \
    --policy-arn arn:aws:iam::aws:policy/service-role/AWSBackupServiceRolePolicyForRestores
}
```

A new role takes a few seconds before AWS Backup may use it. Then start the restore:

```sh
REGION=<region>
ACCOUNT=<account id>
POINT=<the backup's ID>

aws backup start-restore-job --region "$REGION" \
  --recovery-point-arn "$POINT" \
  --metadata '{}' \
  --iam-role-arn "arn:aws:iam::$ACCOUNT:role/service-role/AWSBackupDefaultServiceRole"
```

The empty metadata restores the backup into a new cluster in the same region. AWS refuses the metadata that `aws backup get-recovery-point-restore-metadata` returns, because it names the original cluster.

Wait for the job to finish:

```sh
aws backup describe-restore-job --region "$REGION" --restore-job-id <job id> \
  --query '[Status,CreatedResourceArn,StatusMessage]'
```

The job ends with the status `COMPLETED` and names the new cluster's ARN, usually within a few minutes for a small database. The cluster's ID is the ARN's last part. The new cluster has deletion protection on and carries no tags, so the deployment's scheduled backups never back it up, and no teardown deletes it.

## 3. Read the rows from the new cluster

The new cluster's endpoint is `<cluster id>.dsql.<region>.on.aws`. Connect as `admin` with a token from the account's credentials, with `psql` or any other Postgres client:

```sh
CLUSTER=<new cluster id>
HOST="$CLUSTER.dsql.$REGION.on.aws"
export PGPASSWORD=$(aws dsql generate-db-connect-admin-auth-token --region "$REGION" --hostname "$HOST")
psql "host=$HOST user=admin dbname=postgres sslmode=require"
```

The new cluster holds the database as it was when the backup was taken. Copy out the rows you need. The cloud's own database does not change.

Never copy a row of `platform.library_views` back. Each row lets one member view another member's library, and the owner may have ended the view after the backup.

A table whose name contains `___starkeep_set_` holds the entries that all users of one app keep together. Copy such a row back into the same table alone, and keep `set-everyone` in `user_id` and the value of `created_by`. Never copy it into a person's rows, and never copy a person's row into such a table, because every user of the app would read the row.

A table whose name contains `___starkeep_group_` holds entries that belong to groups, and `user_id` holds the ID of the group. Copy such a row back into the same table alone, and keep `user_id` and `created_by`. With another group in `user_id`, other people would read the row. Copy no row for a group that has gone since the backup, because nobody could open it.

Never copy a row of `platform.app_groups` or `platform.app_group_members` back. The rows say who reads a group, and the owner may have taken a right away or deleted the group after the backup.

The table `<app>___starkeep_shared_files` lists the files that all users of one app keep together, and the files of its groups. `user_id` holds `set-everyone` or the ID of the group. A backup of the database holds no bytes. A file that a member removed after the backup stands in the restored table, and the files bucket holds its bytes only as an earlier version, under `apps/<app>/<user_id>/syncable/<id>`. Never copy such a row back. To bring the file back, download the earlier version in the S3 console, and attach the file in the app again.

## 4. Delete the new cluster

Delete the new cluster when you finish, so it costs nothing more. Turn its deletion protection off first, because AWS refuses to delete a protected cluster:

```sh
aws dsql update-cluster --region "$REGION" --identifier "$CLUSTER" --no-deletion-protection-enabled
aws dsql delete-cluster --region "$REGION" --identifier "$CLUSTER"
```

Never leave the cluster with its protection off. A teardown of any Starkeep deployment in the region deletes every untagged cluster without protection.

The backup stays in the vault until it expires. Delete `AWSBackupDefaultServiceRole` too if you created it only for this restore.
