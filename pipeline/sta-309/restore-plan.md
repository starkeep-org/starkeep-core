# STA-309 restore plan: getting data back from a backup (F62)

Planner `plan-309r`, step 3 support, 2026-12-08. Branch `feat/sta-309-database-backups` at be386253. Inputs: `pipeline/sta-309/requirements.md`, `plan.md`, `probes.md`, `decisions.md`, `owner-questions.md` (F62 and the owner's note on it, F64's note), `docs/restoring-a-backup.md`, the code cited below, the AWS Backup developer guide's page "Amazon Aurora DSQL restore", the Aurora DSQL user guide's page "Backup and restore for Amazon Aurora DSQL", and read-only AWS calls (`aws backup list-restore-jobs`, `aws backup get-supported-resource-types`, `aws pricing get-products`). The planner made no AWS writes and ran no tests. Paths are relative to the worktree ~/projects/starkeep/starkeep-core-sta-309.

## Problems

The owner asked for a specific plan before choosing among F62's options. The plan addresses that problem and the problems the investigation found:

1. The owner cannot choose a restore path without knowing what each path involves for the operator, the code, the teardown and members' devices.
2. A cloud switched to an older database does not stay at the backup's state. Members' computers, phones and browser copies re-send every change newer than the backup, deletions included, so a switch does not undo a mistake that reached any device.
3. A switch also rolls back the tables that exist only in the cloud: the app registry, the Postgres roles of apps installed after the backup, revoked delegations and deleted browser keys.
4. An operator who copies rows from a restored copy into the running database by hand bypasses sync's clocks and watermarks. Devices then never receive the change, or later overwrite it, and nothing reports the divergence.
5. The current restore document has four gaps. Its CLI step names a restore role that the account lacks; the restored cluster has deletion protection on, so the document's delete step fails; the CLI restore copies no tags; and an untagged, unprotected restored cluster gets deleted by any deployment's cloud data server teardown in the region.
6. A database backup holds rows only. File bytes, app-private files, the credential vault and the configuration live elsewhere, and a full teardown deletes every version of every file (the owner's note on F64).
7. Side finding: in a versioned files bucket, the reaper's delete leaves the bytes behind as a noncurrent version. S3 keeps that version and bills for it indefinitely, so the reaper frees no storage in a real deployment.

## How the cloud and devices hold data today

These facts decide what every restore approach does to members.

- Every member's library is replicated. The local data server on a computer holds the member's whole library; phones and browser copies hold what they synced. All of them sync with the cloud through one exchange protocol (section "A browser's offline copy" and section "The local data server" of `docs/data-roles-and-permissions.md`).
- Sync resolves conflicts by last writer wins over hybrid logical clock (HLC) stamps. Each row carries `updated_at` and `node_id` (`packages/admin-installer/src/dsql-schema-init.ts:229-258`). A delete is a tombstone that sets `deleted_at` and a new `updated_at` (`packages/storage-aurora-dsql/src/adapter.ts:344`, `packages/storage-aurora-dsql/src/app-syncable/apply.ts:280` and `:301`).
- The cloud stores its coverage in `shared.node_watermarks_records` and its siblings, one entry per member, type and author (`packages/admin-installer/src/dsql-schema-init.ts:283-297`, `packages/storage-aurora-dsql/src/node-watermarks.ts:14-16`).
- A device lowers its record of the cloud's coverage when the cloud reports less, and then re-sends everything above it. The code calls this "what lets the map move _down_ after peer-side loss" (`packages/sync-engine/src/sync-engine.ts:1315-1338`). The uploader does the same for files when the cloud's bytes watermark drops (`packages/sync-engine/src/uploader.ts:800`). Rows ship before their files (`packages/sync-engine/src/sync-engine.ts:1937`).
- The integrity check finds rows the cloud lost and arms a repair from the computer (SYNC-046, SYNC-047 in `scenarios/sync.md`). SYNC-046's note says "No product path deletes rows from the cloud's database behind sync's back."
- A deleted record stays in the Trash for `trash.retentionDays`, 30 days by default, and the Trash restores it (`apps/drive/src/routes/trash.ts`; the cloud route at `packages/admin-installer/builtin-apps/cloud-data-server/src/api-handler.ts:5861-5887`). The restore writes a new change through `planRecordRestore` and `applyRecordRestore` (`packages/shared-space-api/src/stand-ins/delete.ts:118`, `:200`), so sync carries it to every device. After the window, the reaper deletes the bytes but never the record row (`packages/sync-engine/src/reaper.ts:11`, `:41`), and SHARED-204 says the record is then gone for good.
- The cloud data server finds its database through one environment value, `AURORA_ENDPOINT`, built from the cluster's ID (`packages/admin-installer/src/builtin-programs/cloud-data-server-program.ts:344`, `:574`). Devices talk to the gateway and never learn the cluster's ID. The installer and the backup code read `auroraEndpoint` from `config.json` (`packages/admin-installer/src/backups.ts:134`, `:156`).
- IAM allows `dsql:DbConnect` on every cluster (`packages/aws-bootstrap/src/bootstrap/permissions-boundary.ts:95-99`, `packages/admin-installer/src/temp-policies.ts:1072-1076`). The database itself maps each app's IAM role to its Postgres role with `AWS IAM GRANT` (`packages/admin-installer/src/dsql-ddl.ts:197`, `:242`), and the mapping lives in the database's catalog.

### What a backup adds to these

Members' devices already recover two kinds of loss without a backup: rows the cloud lost that a computer still holds (SYNC-046, SYNC-047), and deletions inside the trash window (the Trash). A backup is the only copy in these cases:

- A deletion older than the trash window, whose record the reaper left as a tombstone.
- A wrong change that reached every device, such as a bulk overwrite by an app bug or a broken migration. Sync spreads the damage to every replica.
- Data that no device holds: a member with no computer, rows a cloud app wrote on the server that no device has synced yet, and app data that a separate delete action removed (section "Two classes of user data" of `docs/data-roles-and-permissions.md`).
- The tables that exist only in the cloud: `shared.access_grants`, `shared.app_registry`, `shared.app_install_steps`, `public_sharing.*`, `delegation.*` and `platform.*` (`packages/admin-installer/src/dsql-schema-init.ts:308-1074`).
- A lost database: a cluster deleted by mistake, or by `--force` at a teardown.

## What AWS does on a restore

The AWS documentation and the read-only calls establish these facts. No restore has run in the account (`list-restore-jobs` returns none).

- A restore always creates a new cluster and never overwrites the source: "When you restore Aurora DSQL clusters, AWS Backup always creates new clusters to preserve your source data" (Aurora DSQL user guide, section "Restoring your backups").
- A restore takes the whole cluster: "You can only back up and restore a whole Aurora DSQL cluster" (AWS Backup developer guide, "Aurora DSQL restore frequently asked questions"). Every member, every app schema and every platform table comes back together.
- Deletion protection is on by default: the console says "Deletion protection for your Aurora clusters is enabled by default", and the CLI applies `isDeletionProtectionEnabled = TRUE` when the metadata names no regional settings (AWS Backup developer guide, section "Restore Aurora DSQL single Region cluster" and the multi-Region CLI section).
- The CLI restore copies the source's tags only with `--copy-source-tags-to-restored-resource` (the developer guide's CLI example). The planner found no statement of the console's behavior; the step-7 restore run checks it.
- DSQL backups are full copies. Warm backup storage costs $0.10 per GB-month in US West (Oregon), and the pricing API lists no charge for a restore from warm storage (`USW2-WarmStorage-ByteHrs-DSQL`; only `Restore-ColdBytes-DSQL` carries a price). The restored cluster then costs DSQL storage and use until someone deletes it.
- The restore role must allow restores. The account holds no `AWSBackupDefaultServiceRole` (probe 2), and the deployment's backup role takes backups only (plan section "D2").
- Nobody measured a restore's duration. STA-295's probe backed up a small cluster in 3.6 minutes; a restore of a small cluster probably takes minutes too. The step-7 run measures it.

## Restore approaches

Each approach below lists the operator's steps, the code and tests, the teardown work, time and cost, what members see, and what can go wrong. Approaches A to C are F62's three options. Approaches D and E come from the code.

### A. A document only (F62 option 1)

The document exists: `docs/restoring-a-backup.md`. The operator restores a backup into a new cluster with the AWS account's own credentials, reads rows with `psql`, and deletes the cluster.

- The operator's steps: find the backup with `starkeep cloud backup list`; restore in the AWS Backup console, or with `aws backup start-restore-job`; wait; connect as `admin` with an account token; read; turn deletion protection off; delete the cluster.
- The code and tests: no code. The document needs four fixes (problem 5). First, the CLI step must create or name a role that may restore, or send the operator to the console, which creates `AWSBackupDefaultServiceRole` on first use. Second, the delete step must turn deletion protection off first (`aws dsql update-cluster --identifier <id> --no-deletion-protection-enabled`). Third, the restore must not copy the `starkeep:stackPrefix` tag, or the deployment's scheduled backups back the copy up too (plan section "Tiers before the PR is ready", U6). Fourth, the document must warn against turning protection off and leaving the copy: `scripts/teardown-cloud-data-server.sh:580-593` deletes every untagged cluster without protection in the region as "a disposable e2e cluster", for any prefix. The document also needs two new parts: the first-resort paths (the Trash, the integrity check's repair), and a warning never to write rows from the copy into the running database by hand (problem 4). The test is the manual run planned for step 7 (BACKUP-017, `# Coverage: partial.`).
- The teardown work: none. A copy the operator forgets keeps costing. A protected, untagged copy survives every teardown with a warning (`scripts/teardown-cloud-data-server.sh:583-588`).
- Time and cost: about 15 to 30 minutes of operator work for a small database, mostly waiting. The cost is the copy's DSQL storage for the hours it lives, cents for a small database.
- What members see: nothing. The cloud keeps its database, so watermarks, offline browser copies, phones and newer records stay as they are.
- What can go wrong: the operator reads the right rows and then cannot put them back safely. A hand-written `INSERT` or `UPDATE` with the copy's old `updated_at` loses to every device's newer tombstone, or never ships because every device's watermark already covers it. The cloud and the devices then disagree, and only the integrity check's row counts might notice. A hand-written row with a new stamp must also raise the watermark entry in the same transaction and fill `node_id`, the stand-in slot rules and the label and metadata rows. The approach serves reading and auditing; repair needs approach D.

### B. A command that restores into a new database (F62 option 2)

`starkeep cloud backup restore <backup>` runs approach A's restore and prints how to reach the copy.

- The operator's steps: run the command with the AWS account's credentials in the terminal; read the rows with the printed `psql` line; run `starkeep cloud backup restore --delete <cluster>` when done.
- The code and tests: a restore role (`${prefix}-restore-role` in the bootstrap stack, which needs a bootstrap update and the lockstep teardown change of R29, or a role the command creates with the account's credentials); `start-restore-job` with deletion protection on and a tag `starkeep:restoredFrom=<prefix>` in place of `starkeep:stackPrefix`, so the selection skips the copy; a wait with progress; a list of kept copies in `cloud backup`. The sign-in gains nothing, by R22 and decision "what the sign-in may do with backups". Tests: tier-1 command tests with mocked Backup and DSQL clients, and a tier-3 extended step that restores once on an `sktest` stack (minutes and cents per run).
- The teardown work: both teardown scripts find clusters tagged `starkeep:restoredFrom=<prefix>`, list them in `--dry-run`, and delete them after lifting protection. The tag must stay out of the "untagged" class of `scripts/teardown-cloud-data-server.sh:328-389`.
- Time and cost: the same as approach A for the operator, minus the console steps. About one to two days of building and testing.
- What members see: nothing, as in approach A.
- What can go wrong: the same repair problem as approach A. The command saves the operator some console steps and gives the teardown a way to find copies, and it adds a role and a teardown step.

### C. A command that restores and switches the cloud to the restored database (F62 option 3)

The cloud stops serving, a restore creates a new cluster, the cloud data server moves to it, and the cloud serves again.

- The operator's steps: run a command with the AWS account's credentials; confirm that members' changes since the backup and every cloud-only change will roll back; wait; check apps and sign-ins afterwards.
- The code and tests: approach B's restore; the maintenance state that STA-295's update uses; adoption of the new cluster in the cloud data server's Pulumi program, which creates and protects the cluster today (`packages/admin-installer/src/builtin-programs/cloud-data-server-program.ts:309-342`). The adoption needs a program input for an existing cluster ID with Pulumi's `import` option, the removal of the protected old cluster from Pulumi state, and a rule for whether the old cluster stays as a fallback. The switch then rewrites `AURORA_ENDPOINT` through a redeploy and `auroraEndpoint` in `config.json`, and moves the `starkeep:stackPrefix` tag, so the backup selection and the teardown follow the new cluster. It must also reconcile the cloud-only tables with what is deployed: rerun the install of each app installed after the backup, whose schema and Postgres role the restored database lacks (`packages/admin-installer/src/dsql-ddl.ts:190-246`), and remove registry rows of apps uninstalled since. Tests: tier-1 tests for each step, and a tier-3 extended run on an `sktest` stack with a local data server syncing, which checks that devices re-send their newer rows. The size is a separate design, several days to weeks.
- The teardown work: the teardown must handle an old and a new cluster for one prefix while both exist.
- Time and cost: downtime for the restore and the redeploy, probably 15 to 45 minutes for a small database. Every device then re-sends its changes since the backup.
- What members see:
  - Sync watermarks fall to the backup's values. On each device's next exchange, the device lowers its record of the cloud's coverage and re-sends every row above it (`packages/sync-engine/src/sync-engine.ts:1315-1338`), and the uploader offers files again (`packages/sync-engine/src/uploader.ts:800`).
  - Records newer than the backup come back from every computer, phone and browser copy that holds them. Records that only the cloud held, such as a cloud app's server writes that no device synced, are lost.
  - Deletions since the backup come back too. Each device that synced a deletion holds the tombstone with a newer stamp and re-sends it, so the record is deleted again. A switch undoes a mistake only where no device synced it.
  - Phones and offline browser copies behave like computers for what they hold. A device that stays offline re-sends its changes when it returns.
  - Cloud-only tables roll back. Apps installed since the backup fail until their install reruns. Delegations revoked since the backup read as active again (`packages/admin-installer/builtin-apps/cloud-data-server/src/delegation-store.ts:147-160` marks a revocation in the row). Browser keys deleted at a sign-out come back, though a key still needs a live session. Public shares and access grants return to their old state.
- What can go wrong: everything above, plus a failed adoption that leaves the cloud pointing at no database. A restored database from before STA-295's release 2 holds keys in the old format, and F47 settled upgrades as forward only, so the switch would need the release's migration to run again.
- When the approach fits: a lost or unusable database. With no newer cloud state left to lose, the devices' re-sending becomes the help it looks like: the cloud ends with the backup plus every device's newer changes. The cloud-only tables still roll back to the backup.

### D. A command that copies chosen rows back as new changes (from the code)

`starkeep cloud backup recover <backup> --member <email>` restores the backup into a side cluster, finds the member's rows that differ from the running database, and writes the chosen ones into the running cloud as new changes. Sync then carries them to every device like any other change, as the Trash's restore does today.

- The operator's steps: run the command with the AWS account's credentials, choosing a member and a scope (`--deleted` for rows deleted since the backup, `--changed` for rows changed since, optionally `--type` or `--app`); read the dry run's counts; confirm; wait. The command deletes the side cluster at the end.
- The code and tests:
  - Approach B's restore into a side cluster, tagged `starkeep:restoredFrom`.
  - An admin connection to both clusters with the account's credentials. The Stance in `docs/data-roles-and-permissions.md` keeps members' rows away from the admin session, and the command keeps that rule: the sign-in reads nothing.
  - A planner that compares one member's rows (every table leads with `user_id`, section "One deployment, many users"): records, labels, per-category metadata and availability, and the member's rows in each app schema.
  - An apply step that writes each chosen row with a fresh HLC stamp from a dedicated restore node, and raises the watermark entry in the same transaction. It reuses the Trash restore's rules for stand-in slots and derived children (`planRecordRestore`, `applyRecordRestore`) and the app-syncable write path for app rows. It retries DSQL's optimistic-concurrency conflicts and splits work under DSQL's per-transaction limits.
  - A file check for each recovered record: the object at `object_storage_key` exists, or its newest noncurrent version comes back by deleting the delete marker. A record whose bytes exist nowhere is reported and skipped by default.
  - Tests: tier-1 planner and apply tests over fixtures; integration tests against the Postgres fixture in `packages/storage-aurora-dsql/__tests__/pg-shared-schema.ts`; a tier-3 extended run on an `sktest` stack that deletes records past a shortened trash window, recovers them, and finds them on a syncing computer.
  - The size: about one to two weeks, after STA-295's PR C, because a backup from before release 2 holds keys in the old format and the command must translate them or refuse.
- The teardown work: approach B's, for a side cluster that a failed run leaves behind.
- Time and cost: the restore's minutes plus the copy, which scales with the member's rows. The cost is the side cluster's storage for an hour or so.
- What members see: the recovered records and rows arrive as ordinary new changes on their next sync, on computers, phones and browser copies, online or later. Sync watermarks only move forward. Records newer than the backup stay untouched unless `--changed` names them. A recovered row overwrites any change a device made to the same row while offline, because the recovery's stamp is newer.
- What can go wrong: the planner picks rows the member deleted on purpose, so the dry run lists counts by type and date before anything changes. A recovery that stops part way leaves some rows recovered; the next run skips them, because they no longer differ. A recovered record can point to bytes that no longer exist (section "What a database backup does not cover").

### E. Per-app and per-member scope, and a lost database

The code's ownership rules suggest two narrower forms. Neither needs a separate command.

- Per member: every owned table leads with `user_id`, so approach D's `--member` already scopes to one member. A whole-deployment recovery is the same command over every member.
- Per app: an app's rows live in its schema `app_<appId>`, so `--app` limits approach D to that schema. An app's cloud files under `apps/<appId>/<userId>/syncable/` sit in the files bucket and follow the file rules below.
- A lost database: approach C's switch fits only this case. A follow-up "adopt a restored database" step in the install (`starkeep setup --cloud --database-from-backup <backup>`) would cover it with less risk than a general switch, because no newer cloud state exists to lose. Until then, the document's last section can give the manual steps.

## What a database backup does not cover

| Data                              | Where it lives                                                                                                                     | Covered by the database backup | What protects it today                                                                                                                                             |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Records' file bytes               | Files bucket, `shared/<userId>/...`                                                                                                | No                             | Bucket versioning on real installs (`cloud-data-server-program.ts:426-434`), no noncurrent expiry; copies on members' computers. A teardown deletes every version. |
| App-private files                 | Files bucket, `apps/<appId>/<userId>/syncable/...`                                                                                 | No                             | The same versioning.                                                                                                                                               |
| App-private rows                  | `app_<appId>` schemas                                                                                                              | Yes                            | Also devices, for synced tables.                                                                                                                                   |
| The credential vault              | SSM SecureStrings at `/<prefix>/app-creds/_vault/...` (`packages/admin-installer/builtin-apps/cloud-data-server/src/vault.ts:6-7`) | No                             | SSM keeps 100 versions of a parameter; deleting the parameter deletes them all.                                                                                    |
| Signing keys, deployment settings | SSM `app-creds/_cloudfront-signing`, `app-creds/_delegation-signing`, `/<prefix>/platform/*`; Pulumi state                         | No                             | The Pulumi state bucket is versioned (`bootstrap-template.ts:599-603`); a cloud data server teardown keeps `/<prefix>/platform/`.                                  |
| Members' accounts                 | Cognito user pool                                                                                                                  | No                             | The bootstrap teardown deletes the pool. A restored database's `user_id` values are the old pool's subjects, so a new pool's members never match them.             |
| The operator's `config.json`      | The operator's computer                                                                                                            | No                             | Nothing.                                                                                                                                                           |

### Can a restored record point to a file that no longer exists?

Yes. A restored record names its bytes by `object_storage_key`. The bytes are missing in these cases:

- The deployment is a test install. Ephemeral installs have no versioning (`cloud-data-server-program.ts:159-164`), so the reaper's delete removes the bytes.
- A teardown emptied the bucket. `scripts/teardown-cloud-data-server.sh` deletes every version and delete marker (`:236-239`, `:1015-1021`). Database backups that F64 keeps then point to nothing in S3. Members' computers may still hold the bytes; whether devices re-upload bytes that a restored database lists as present is unverified.
- Rows ship before their files (`sync-engine.ts:1937`). A backup can hold a row whose file never reached the cloud, and the device that held it may have deleted it since.
- Someone deleted object versions with the account's credentials.

In a real deployment otherwise, the bytes survive as a noncurrent version. The reaper deletes through `S3StorageAdapter.delete`, which sends `DeleteObject` without a version ID (`packages/sync-engine/src/reaper.ts:263`, `packages/storage-s3/src/adapter.ts:358-365`), and the bucket's lifecycle rules hold no noncurrent expiry (`cloud-data-server-program.ts:492-528`). Approach D brings such bytes back by deleting the delete marker. The same fact is problem 7: the reaper reclaims no storage in a versioned bucket.

### Protecting files: a follow-up, sized

- Keep the files bucket at a teardown unless the operator passes `--delete-files`, as F64 keeps backups. This answers the owner's note on F64 most directly. Size: small, two teardown scripts and their tests; the rule "Every resource an install creates outside Pulumi state gets removed by each teardown path" (`skill-profiles/development-process.md:18`) needs the owner's approval for the kept bucket, and a reinstall must adopt the kept bucket by name.
- Add a noncurrent-version expiry to the files bucket, longer than the longest backup kept plus the trash window. This bounds problem 7's storage and keeps every backup's bytes reachable. Size: small to medium; the expiry must follow `cloud backup set --keep`.
- Back up the files bucket with AWS Backup into the deployment's vault. The vault then holds both halves, and F64's kept backups include files. AWS Backup for S3 needs versioning, which real installs have, plus S3 grants on the backup role and EventBridge for continuous backups. Warm storage costs about $0.05 per GB-month (AWS Backup pricing page, US East example), on top of the bucket's own storage. Size: medium, with a bootstrap update, a reachability pass and a lockstep teardown change.

## Comparison

| Approach                       | Undoes a deletion past the trash window | Undoes a mistake that reached devices | Members' devices affected      | Cloud-only tables       | New code                         | Teardown work           | Operator time          |
| ------------------------------ | --------------------------------------- | ------------------------------------- | ------------------------------ | ----------------------- | -------------------------------- | ----------------------- | ---------------------- |
| A. Document only               | Read only; repair by hand is unsafe     | Read only                             | No                             | Unchanged               | None (document fixes)            | None                    | 15 to 30 minutes       |
| B. Restore command             | Read only; repair by hand is unsafe     | Read only                             | No                             | Unchanged               | 1 to 2 days, plus a restore role | Find and delete copies  | Minutes                |
| C. Restore and switch          | Only where no device synced the delete  | No; devices re-send their state       | Every device re-sends          | Roll back to the backup | Days to weeks                    | Two clusters per prefix | Downtime, 15 to 45 min |
| D. Copy chosen rows back       | Yes, per member                         | Yes, per member and scope             | New changes, as from the Trash | Unchanged               | 1 to 2 weeks, after STA-295 PR C | Approach B's            | Minutes                |
| E. Adopt a backup after a loss | Not its purpose                         | Not its purpose                       | Every device re-sends          | Roll back to the backup | Days                             | Approach C's, smaller   | Downtime               |

## Recommendation

Ship approach A with Slice A, with the four fixes and two additions above, and file approach D as a follow-up ticket after STA-295's PR C. Approach D is the only one that undoes a mistake that reached members' devices without rolling back anything else, because it writes through the same clocks that sync and the Trash already use. Drop approach C as a general restore: the devices' re-sending defeats its purpose for mistakes, and its rollback of cloud-only tables breaks apps and revives revoked access. Keep its narrow form, approach E, as a possible later ticket for a lost database. Approach B adds little over approach A on its own; approach D contains it. File the files-bucket protection as its own ticket, with the kept bucket at teardown first, and file problem 7 as a defect.

## Draft replacement F62 entry

### F62. How should a cloud operator get data back from a backup? — STA-309, Provisional

A restore always creates a new database beside the running one, and only the AWS account's credentials may start it. The restore plan (`pipeline/sta-309/restore-plan.md`) found two facts that decide the choice. First, members' computers, phones and browser copies re-send every change newer than the cloud's database, deletions included, so a cloud switched to an older database ends up with the mistake again wherever a device synced it, and its cloud-only tables roll back: apps installed since fail, and revoked access returns. Second, rows copied by hand from a restored copy into the running database bypass sync's clocks, so devices never receive them or later overwrite them. Changes written with a new clock stamp, as the Trash's restore writes them, reach every device.

- Option 1: A document only. It restores a backup into a new database, reads its rows, lists the first-resort paths (the Trash, the integrity check's repair), and warns against writing rows into the running database by hand.
- Option 2: Option 1 now, and a follow-up command, `starkeep cloud backup recover <backup> --member <email>`, which restores into a side database, shows what differs for that member, and writes the chosen rows into the running cloud as new changes that sync carries to every device.
- Option 3: A command that restores a backup into a new database and prints how to reach it. The teardown finds and deletes such copies.
- Option 4: A command that restores a backup and switches the cloud to it. Every device re-sends its newer changes, deletions included, and the cloud-only tables roll back to the backup.
- Recommendation: Option 2, because it is the only path that undoes a mistake that reached members' devices without rolling anything else back, and the document covers reading a backup until the command exists. Option 3 saves console steps but repairs nothing. Option 4 fits only a lost database, and even then rolls back apps and access.
- Scope: Provisional. Slice A ships the document under every option. Option 2 adds a ticket after STA-295's PR C, because backups from before release 2 hold keys in the old format. Option 4 adds a separate design.

```gherkin
@cloud
Scenario: [BACKUP-017] A cloud operator restores a backup into a new database and reads its rows, while the cloud keeps running
  # Intent: unclear F62
  # Result: no test yet
  Given the cloud operator holds the AWS account's credentials
  And a member deleted records that a backup from yesterday holds
  When the cloud operator follows the restore steps that "starkeep cloud backup list" names, for yesterday's backup
  Then the cloud operator finds a new database that holds the deleted records as they were at the backup
  And the cloud keeps serving members from its own database, with no change
  And the cloud operator deletes the new database with the document's last step
```

```gherkin
@cloud
Scenario: [BACKUP-015] A member finds photos deleted past the trash window back on every device after the cloud operator recovers them from a backup
  # Intent: unclear F62
  # Result: no test yet
  Given the cloud operator keeps backups for 90 days and the trash window is 30 days
  And a member deleted 200 photos 40 days ago, and a backup from 41 days ago holds them
  And the cloud operator holds the AWS account's credentials
  When the cloud operator runs "starkeep cloud backup recover <backup> --member <email> --deleted" and confirms
  Then the output says "Recovered 200 records for <email>."
  And the member finds the 200 photos in Drive on a computer and on a phone after each one's next sync
  And the cloud operator finds no restored database left in the account
```

```gherkin
@cloud
Scenario: [BACKUP-016] A cloud operator sees what a recovery would change before it changes anything
  # Intent: unclear F62
  # Result: no test yet
  Given a backup holds 200 photos and 3 documents that a member deleted since the backup
  When the cloud operator runs "starkeep cloud backup recover <backup> --member <email> --deleted" and declines
  Then the output lists "200 photos" and "3 documents" with the dates of their deletion
  And the member's library does not change
```
