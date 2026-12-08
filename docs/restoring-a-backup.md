# Restoring a backup of the cloud database

AWS Backup keeps backups of the cloud database, a DSQL cluster, in the vault `<prefix>-backups`. A restore creates a new cluster from one backup. The cloud keeps serving members from its own database the whole time. You read the rows you need from the new cluster, then delete it.

Starkeep gives the cloud operator's sign-in no restore, delete or copy rights. The steps below use the AWS account's own credentials, such as an administrator profile.

## 1. Find the backup

Run `starkeep cloud backup list`. It lists every kept backup, newest first, with its time, its kind, its expiry and its ID. The ID is the backup's recovery point ARN. Copy the ID of the backup you want.

## 2. Restore it into a new cluster

### In the AWS console

1. Open AWS Backup in the deployment's region, and open the vault `<prefix>-backups`.
2. Select the recovery point whose ARN matches the ID, and choose "Restore".
3. Keep the default settings, which create a new cluster. Choose the role "Default role", or another role that may restore.
4. Choose "Restore backup". AWS Backup shows the restore job under "Jobs", "Restore jobs".

### With the AWS CLI

Read the backup's restore metadata, then start the restore with it:

```sh
REGION=<region>
VAULT=<prefix>-backups
POINT=<the backup's ID>

aws backup get-recovery-point-restore-metadata --region "$REGION" \
  --backup-vault-name "$VAULT" --recovery-point-arn "$POINT" \
  --query RestoreMetadata --output json > restore-metadata.json

aws backup start-restore-job --region "$REGION" \
  --recovery-point-arn "$POINT" \
  --metadata file://restore-metadata.json \
  --iam-role-arn "arn:aws:iam::<account>:role/service-role/AWSBackupDefaultServiceRole"
```

The role must allow AWS Backup to restore. The console creates `AWSBackupDefaultServiceRole` the first time someone uses "Default role". Starkeep's backup role, `<prefix>-backup-role`, takes backups only and cannot restore.

Wait for the job to finish:

```sh
aws backup describe-restore-job --region "$REGION" --restore-job-id <job id> \
  --query '[Status,CreatedResourceArn]'
```

The job ends with the status `COMPLETED` and names the new cluster's ARN. The cluster's ID is the ARN's last part.

## 3. Read the rows from the new cluster

The new cluster's endpoint is `<cluster id>.dsql.<region>.on.aws`. Connect as `admin` with a token from the account's credentials:

```sh
CLUSTER=<new cluster id>
HOST="$CLUSTER.dsql.$REGION.on.aws"
export PGPASSWORD=$(aws dsql generate-db-connect-admin-auth-token --region "$REGION" --hostname "$HOST")
psql "host=$HOST user=admin dbname=postgres sslmode=require"
```

The new cluster holds the database as it was when the backup was taken. Copy out the rows you need. The cloud's own database does not change.

## 4. Delete the new cluster

Delete the new cluster when you finish, so it costs nothing more:

```sh
aws dsql delete-cluster --region "$REGION" --identifier "$CLUSTER"
```

The backup stays in the vault until it expires.
