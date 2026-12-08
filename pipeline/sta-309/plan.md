# STA-309 plan: platform database backups

Planner `plan-309`, step 3, 2026-12-08. Branch `feat/sta-309-database-backups` at 043f2c44 on main 102d94f1. Inputs: `requirements.md` (R1 to R29, slices A to C), `scenarios/backups.md`, CLOUD-SETUP-240 to CLOUD-SETUP-253 in `scenarios/cloud-setup.md`, CLI-060 in `scenarios/command-line.md`, `decisions.md`, `owner-questions.md` (F62 to F66, all Provisional), and STA-295's `pipeline/sta-295/plan.md` on `origin/feat/sta-295-versioned-migrations` (section "Probes", row "AWS Backup on-demand backup of a DSQL cluster", sections "D11" and "Outline: PR C"). The probe record is `pipeline/sta-309/probes.md`. The plan builds the recommendation of each of F62 to F66; section "What other answers change" says what each other answer changes.

## Problems

Slice A solves these problems from `requirements.md`:

1. A cloud deployment keeps no copy of its database (problem 1).
2. STA-295's release 2 needs a backup it can call on demand (problem 2).
3. A cloud operator cannot back up before a risky change of their own (problem 3).
4. A fixed schedule costs too much or keeps too little (problem 4).
5. A failed backup goes unseen (problem 5; Slice A warns in Starkeep's own views, Slice C emails).
6. Existing deployments must gain backups through their normal update (problem 6).
7. A teardown could silently destroy the last copy of members' records (problem 7).

The probes found one more:

8. No Starkeep identity can call AWS Backup today. No role, boundary or temp policy names an AWS Backup action or passes a role to `backup.amazonaws.com` (probe 1). Every design therefore needs one bootstrap update, with the terminal's AWS credentials, before an existing deployment can back up.

## Probes

The planner ran 22 probes on throwaway resources in us-west-2; `pipeline/sta-309/probes.md` holds each result. The ones that decide the design:

- AWS Backup schedules DSQL backups and selects a cluster by its `starkeep:stackPrefix` tag (probes 7, 17). A scheduled job carries the cron time as its creation time and finished about 20 minutes after it on an empty cluster. A plan whose selection matches no cluster ran and created no job (probe 18).
- A recovery point outlives its cluster, with its expiry unchanged (probe 21).
- The shortest interval is 60 minutes, the time kept runs from 1 to 36,500 days, and the start window takes 60 minutes or more, with the completion window 60 minutes longer (probes 4 to 6).
- `StartBackupJob` authorizes against the vault only. The backup role's `aws:ResourceTag` condition is what keeps another deployment's cluster out: a job for another prefix's cluster fails at once (probe 9).
- AWS queues a second backup of the same cluster until the first finishes (probe 10).
- The sign-in's candidate grants start, list and schedule backups, and AWS refuses restore, delete and copy (probes 8, 11, 15). `UpdateBackupPlan` accepts a copy action, and the `backup:CopyTargets` key does not stop it (probe 12).
- Creating a vault needs `backup-storage:MountCapsule` and five KMS actions through the backup service (probe 14).
- A vault with recovery points and a plan with a selection cannot be deleted; a DSQL recovery point deletes in seconds (probes 19, 20).

## Design

### D1. Where the backup resources live

The probe's finding 8 settles R2's question first: every placement needs one bootstrap update, because the bootstrap stack sets every Starkeep identity's ceiling and none allows AWS Backup today. R2's upgrade therefore needs `starkeep update --platform --bootstrap` with the terminal's AWS credentials once, in every alternative. An update without the credentials redeploys the cloud data server and leaves backups "not set up" (BACKUP-004).

- Choice: a split by lifetime.
  - The bootstrap stack holds what never changes after setup: the backup role `${StackPrefix}-backup-role` and the admin-app role's backup grants (D7).
  - The installer creates, with the admin session and create-if-missing, what holds the operator's settings or outlives the stack: the vault `${prefix}-backups`, the plan `${prefix}-backups` and its selection `${prefix}-database` (D3).
- Alternative 1, everything in the bootstrap stack. CloudFormation would own the plan's rule, and a later template change to the rule would overwrite the operator's frequency and time kept. A selection that "off" deletes outside CloudFormation would break the next stack update. A vault with `DeletionPolicy: Retain` would survive a teardown that keeps backups, and a new bootstrap with the same prefix would then fail on the vault's name.
- Alternative 2, everything in the cloud data server's Pulumi program. The foundational boundary would need AWS Backup actions and a `PassRole` to the backup service, and it has under 150 characters to spare (6,144 limit). Manager would have to mint a role trusted by a service principal, which no Manager path does today. `pulumi destroy` at the uninstall would either fail on the vault or need `retainOnDelete`, and a reinstall would then collide with the kept vault's name. The bootstrap update stays necessary for the boundary.
- The split keeps the stack's template static, lets the installer adopt a vault an earlier teardown kept, and keeps the cloud data server's uninstall from touching backups.

### D2. The backup role

- `${StackPrefix}-backup-role` in the bootstrap template: trusted by `backup.amazonaws.com` with `aws:SourceAccount` set to the account, with no permissions boundary (like the admin-app role, a fixed bootstrap role). An inline policy holds probe 3's actions, with `dsql:StartBackupJob` limited to clusters whose `starkeep:stackPrefix` tag equals the stack's prefix, `backup:DescribeBackupVault` limited to `${StackPrefix}-backups`, and no copy or restore action.
- Alternative: attach the managed `AWSBackupServiceRolePolicyForBackup`. It reaches every resource type in the account, so a sign-in could back up any EBS volume or DynamoDB table into the vault. The scoped policy keeps CLOUD-SETUP-253's last clause true.
- The cloud data server's cluster already carries `starkeep:stackPrefix` (`cloud-data-server-program.ts`, cluster tags), so the program needs no change.

### D3. Schedule, selection, on and off

- The plan `${prefix}-backups` holds one rule, `scheduled`, whose schedule and `Lifecycle.DeleteAfterDays` are the saved settings. The rule tags each recovery point `starkeep:backupKind=scheduled`.
- The selection `${prefix}-database` names `arn:aws:dsql:*:*:cluster/*` with the condition `aws:ResourceTag/starkeep:stackPrefix = <prefix>`, and passes the backup role.
- "On" means the selection exists; "off" deletes the selection and keeps the plan, so the rule keeps the frequency and the time kept for the next "on" (R5, BACKUP-013). "Not set up" means the plan is missing, or the sign-in may not read it.
- Choice: the plan is the only record of the settings. Alternative: a settings document under `/<prefix>/platform/backups` in SSM, written through Manager. Two records could disagree after a failed write, and the plan already survives a redeploy, a platform update and the cloud data server's uninstall (R3), because neither Pulumi nor the uninstall touches it. A full teardown removes the plan; the next install starts from the default, which R3 allows.
- The uninstall leaves the plan and the selection in place. With the cluster gone, the selection matches nothing, so no job runs and no job fails (R25, probe 18). A reinstall's new cluster carries the same tag, so the schedule resumes with the saved settings and no step.
- Amended at review 1 (decision "only the operator turns backups off (U3)"): contingency C4's plan tag `starkeep:backups=off` records "off". "Off" sets the tag, then deletes the selection; "on" creates the selection, then removes the tag. A plan without its selection and without the tag is a setup that stopped half way: it reads as "not set up", and the next `ensureBackups` creates the selection. The selection's create retries for about 30 seconds on a refusal that IAM propagation explains, as right after `--bootstrap`. The sign-in gains `backup:ListTags` on its own plans and `TagResource`/`UntagResource` of the one key `starkeep:backups` on them.

### D4. Frequencies

| Frequency     | Schedule (UTC)         | Interval for R16 |
| ------------- | ---------------------- | ---------------- |
| `hourly`      | `cron(0 * ? * * *)`    | 1 hour           |
| `twice-daily` | `cron(0 5,17 ? * * *)` | 12 hours         |
| `daily`       | `cron(0 5 ? * * *)`    | 1 day            |
| `weekly`      | `cron(0 5 ? * SUN *)`  | 7 days           |
| `monthly`     | `cron(0 5 1 * ? *)`    | 31 days          |

- Every rule sets `StartWindowMinutes: 60` and `CompletionWindowMinutes: 180`, the probed minimums plus room for a large cluster. The default start window of 8 hours would let an hourly job start hours late (probe 6) and make R16's warning fire on a healthy schedule.
- The settings reader maps a rule back to a frequency by its schedule expression. A rule someone changed in the AWS console reads as `custom`, and `cloud backup set` replaces it.
- Limits (R4, BACKUP-011) live in one module that the CLI and admin-web import: 1 to 3,650 days, and at least 7 days for weekly and 31 for monthly. The minimum for hourly, twice-daily and daily is 1 day, which already exceeds each interval.

### D5. The backup on demand (R8 to R11, STA-295's interface)

- `packages/admin-installer/src/backups.ts` exports `backUpCloudDatabase(ctx, input, emit)` and the operations registry gains `"back-up-database"`, so the CLI, admin-web and STA-295's update start it through `runCloud` like every other cloud step.

```ts
type BackUpInput = { kind: "on-demand" } | { kind: "before-upgrade"; upgradeId: string };
interface BackUpResult {
  backupId: string; // the recovery point ARN
  finishedAt: string; // ISO time
  expiresAt: string; // ISO time, from CalculatedLifecycle.DeleteAt
}
// Errors: OperationError("BACKUPS_NOT_SET_UP", <message with the command>)
//         OperationError("BACKUP_FAILED", "Backup failed: <AWS StatusMessage>.")
```

- The steps: read the plan's time kept (R7; it holds while the schedule is off); emit "Backups are off. Backing up before the upgrade." for `before-upgrade` while the selection is missing (F63 option 1); emit "Waiting for the running backup to finish." when `ListBackupJobs` shows a job of this cluster in `CREATED`, `PENDING` or `RUNNING` (R9); call `StartBackupJob` with the vault, the cluster's ARN (from `config.json`'s `auroraEndpoint`, whose first label is the cluster's ID), the backup role, the time kept, the windows of D4 and the tags `starkeep:backupKind` and `starkeep:upgradeId`; emit "Backing up the cloud database."; poll `DescribeBackupJob` every 10 seconds and emit its `PercentDone`; on `COMPLETED`, read `DescribeRecoveryPoint` and return; on `FAILED`, `ABORTED` or `EXPIRED`, raise `BACKUP_FAILED` with the job's `StatusMessage`.
- AWS queues a second job behind a running one (probe 10), so the operation needs no wait loop of its own; the message tells the operator why the backup takes longer.
- The operation keeps no state on the computer. A closed terminal leaves the job running in AWS, and `cloud backup` finds it through `ListBackupJobs` (R10, BACKUP-008). A failed job leaves no completed recovery point, so the caller cleans up nothing (R11).
- The operation takes no platform lock: it changes no deployment, AWS orders concurrent backups, and STA-295's update calls it while it holds the platform lock.
- Amended at review 1 (decision "a backup before an upgrade never follows", U2): the `before-upgrade` kind runs as its own operation, `back-up-before-upgrade`, in its own run slot, with the same input, result and errors. PR C calls `backUpBeforeUpgrade(io, upgradeId)` from `packages/cli/src/commands/backup.ts`, which runs it under the platform lock. `back-up-database` takes `on-demand` only.
- STA-295's PR C calls it in `applyPlatform` after it sets the maintenance flag and waits one cache period, and before `install-cloud-data-server` with `allowBreaking` (STA-295 D11 step 4). On `BACKUP_FAILED`, PR C clears the flag, prints "Backup failed: <reason>. The upgrade did not start." and "The cloud is back in service.", and exits 1 (CLOUD-SETUP-251). The `upgradeId` is the breaking migration's ID.
- Amended at review 3 (decision "a busy refusal carries the code BUSY"): `backUpBeforeUpgrade` refuses with the code `BUSY` while a run that an earlier update left going holds its slot (decision "a backup before an upgrade never adopts a leftover run"). Nothing started, and the same call may succeed once that run ends. Every other code means the backup failed or cannot run. PR C decides what the update does with the maintenance flag on `BUSY`.

### D6. Reading the backups (R14 to R16, R18)

- `readBackupState(ctx)` returns the settings (or `off`, or `not set up` with the command), the running job, the last scheduled job with its result and reason, the kept backups with each one's kind, time, expiry and ID, and the warning of R16.
- Sources: `ListBackupPlans` and `GetBackupPlan` for the settings, `ListBackupSelections` for on or off, `ListBackupJobs` by the cluster's ARN (never by `ByCreatedAfter` alone, which missed scheduled jobs in probe 17) since twice the interval for the running and the last job, and `ListRecoveryPointsByBackupVault` for the kept backups. A recovery point with `CreatedBy.BackupPlanId` counts as scheduled without a tag read; `ListTags` runs only for the others, which are few (probe 16).
- Each AWS call retries a throttle with the installer's existing retry, by the profile's `<transient errors>` rule.
- The warning (R16): the last scheduled job failed; or the schedule is on and the newest successful backup is older than twice the interval. A deployment whose plan is younger than twice the interval gets no "no backup" warning.
- Amended at review 1 (decision "the failed-backup warning (U5)"): the failure warning holds only while the schedule is on, and comes from the newest finished backup of any kind, so a later success clears it. "Last backup" names the newest finished backup. "Off" never warns.
- Text: `packages/admin-installer/src/backups-text.ts` holds every sentence the CLI and admin-web show, as `custom-domain-text.ts` does for the domain. Times format in the local zone with its name (R18).

### D7. The sign-in's grants (R21, R22)

The admin-app role gains these statements, in a managed policy `${StackPrefix}-admin-backups` attached to the role, so the role's inline policy keeps its 10,240-character room:

| Statement                   | Actions                                                                                                                                                                       | Resource and condition                                            |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `BackupsStartIntoOwnVault`  | `backup:StartBackupJob`, `backup:CreateBackupVault`, `backup:DescribeBackupVault`, `backup:ListRecoveryPointsByBackupVault`                                                   | `arn:aws:backup:*:*:backup-vault:${StackPrefix}-backups`          |
| `BackupsTagOwnVault`        | `backup:TagResource`                                                                                                                                                          | the vault, and plans with `aws:RequestTag/StackPrefix = <prefix>` |
| `BackupsVaultStorage`       | `backup-storage:MountCapsule`; `kms:CreateGrant`, `kms:GenerateDataKey`, `kms:Decrypt`, `kms:RetireGrant`, `kms:DescribeKey`                                                  | `*`, KMS under `kms:ViaService backup.*.amazonaws.com`            |
| `BackupsPassRole`           | `iam:PassRole`                                                                                                                                                                | the backup role, `iam:PassedToService backup.amazonaws.com`       |
| `BackupsCreatePlan`         | `backup:CreateBackupPlan`                                                                                                                                                     | `aws:RequestTag/StackPrefix = <prefix>`                           |
| `BackupsOwnPlan`            | `backup:GetBackupPlan`, `backup:UpdateBackupPlan`, `backup:ListBackupSelections`, `backup:GetBackupSelection`, `backup:CreateBackupSelection`, `backup:DeleteBackupSelection` | plans with `aws:ResourceTag/StackPrefix = <prefix>`               |
| `BackupsReadRecoveryPoints` | `backup:DescribeRecoveryPoint`, `backup:ListTags`                                                                                                                             | `arn:aws:backup:*:*:recovery-point:*`                             |
| `BackupsList`               | `backup:ListBackupPlans`, `backup:ListBackupJobs`, `backup:DescribeBackupJob`, `backup:DescribeRegionSettings`                                                                | `*` (these take no resource)                                      |

- No statement grants `StartRestoreJob`, `DeleteRecoveryPoint`, `StartCopyJob`, `DeleteBackupVault`, `DeleteBackupPlan`, `PutBackupVaultAccessPolicy` or `UpdateRecoveryPointLifecycle`. The foundational, per-app, User-Data-Owner, install-DDL and install-infra boundaries stay without any AWS Backup action, so Manager cannot hand one to a role it mints.
- Alternative: reach AWS Backup through Manager and a temp policy on the cloud data server's role, as installs do. That needs the foundational boundary change D1 rejects, and CLOUD-SETUP-253 asks what the sign-in's own credentials can do.
- `backup:ListRecoveryPointsByResource` stays out: the vault listing covers the need.

### D8. Setting backups up: install and update (R1 to R3)

- `ensureBackups(ctx, emit)` in `backups.ts`, idempotent: check the region's DSQL opt-in (D9); create the vault if missing (`AlreadyExistsException` counts as present); create the plan with the default (daily, 30 days) and the selection if the plan is missing; answer `{ created: boolean }`. An existing plan stays as it is, including "off".
- `install-cloud-data-server` calls it after the install's last step and prints "Backups: daily, kept 30 days." from the plan in its summary (CLOUD-SETUP-240), for the CLI, `starkeep setup --cloud` and the wizard's Deploy step alike.
- `applyPlatform` calls the operation `"ensure-backups"` after the cloud data server step, whether the cloud data server redeployed or was up to date, so a bootstrap update applied after the redeploy still sets backups up. When the result says `created`, the update prints "Backups: daily, kept 30 days. Change with `starkeep cloud backup set`." once (CLOUD-SETUP-241). A later run creates nothing and prints nothing.
- An `AccessDenied` on the first call means the bootstrap stack predates the grants. Both callers then print one line, "Backups: not set up. Run `starkeep update --platform --bootstrap` to set them up.", and go on; the install and the update still succeed, as #271 does for its cost grants on an older bootstrap.
- BACKUP-004's command: `starkeep update --platform --bootstrap` when the sign-in may not list plans, `starkeep update --platform` when it may but the plan is missing.

### D9. Region opt-in

`ensureBackups` reads `DescribeRegionSettings` and refuses with "AWS Backup is off for Aurora DSQL in <region>. Turn it on in the AWS Backup console's Settings, then run `starkeep update --platform`." when `ResourceTypeOptInPreference.DSQL` is false. The opt-in is an account-wide setting, so Starkeep never writes it. All three probed regions had it on (probe 2).

### D10. Teardown and uninstall (R25 to R29)

- The cloud data server's uninstall operation and `scripts/teardown-cloud-data-server.sh` delete nothing of the backups. After the cluster's removal each prints "Kept <n> backups of the database. The last expires on <date>." from the vault's listing, and the uninstall's warning gains "The database's backups are kept until they expire." (CLOUD-SETUP-243, CLOUD-SETUP-244). The script's `--dry-run` lists the kept backups. The plan and the selection stay (D3).
- `scripts/teardown-bootstrap.sh` gains `--delete-backups`. It always deletes the selection, then the plan (probe 19), and the backup role goes with the stack (the script's `delete_role` covers a leftover, and its managed-policy helper covers `${prefix}-admin-backups`). Without `--delete-backups`, it keeps the vault and its recovery points and prints CLOUD-SETUP-245's two lines. With it, it deletes each recovery point, waits until the vault is empty (seconds, probe 20), and deletes the vault (CLOUD-SETUP-246).
- The script finds every backup resource by name (`${prefix}-backups`, `${prefix}-database`, `${prefix}-backup-role`), never from the stack or the config, so a rerun after the stack is gone still finds the kept vault (CLOUD-SETUP-247). A missing resource is "Not found, skipping.", not a failure.
- `--dry-run` lists the plan, the role, and the backups as "kept" or "deleted" by the flag (R27).
- `--delete-backups` passes through to nothing else: the cloud data server's teardown never deletes backups.
- The e2e harness's `runTeardownScript` adds `--delete-backups` for `teardown-bootstrap.sh` (R28, CLOUD-SETUP-248). Under `STARKEEP_AWS_TEARDOWN=apps` and `none` the vault stays for the next run, which adopts it.

### D11. The doctor (R17, CLI-060)

`cloudChecks` gains a "Backups" line after the cloud data server's, from `readBackupState`: `ok` with the last backup's time, `off` without a warning, `warn` with the reason and `starkeep cloud backup now` as the fix, and `warn` with D8's command when backups are not set up. A read failure is a `warn` with `starkeep login --admin`, like the cloud data server's line.

### D12. The CLI (R8, R14, R15, R19)

`packages/cli/src/commands/backup.ts`, in the admin lane, after `domain.ts`'s pattern: `cloud backup`, `cloud backup list`, `cloud backup now`, `cloud backup set [--frequency <f>] [--keep <days>]`, `cloud backup off` and `cloud backup on`, each with `--json`. `set` with neither flag is a usage error (exit 2), and so is an invalid value (BACKUP-011). `list` ends with the restore document's path (BACKUP-018). `set` and `off` print "Backups already taken keep their expiry." and "Backups: off. <n> kept backups expire as scheduled." (BACKUP-010, F65 option 1).

### D13. The restore document (R23, F62 option 1)

`docs/restoring-a-backup.md`: find the backup's recovery point with `starkeep cloud backup list`; restore it into a new cluster with the AWS account's own credentials (console steps and the `aws backup start-restore-job` command with the recovery point's `cluster_id` metadata and a role that may restore); connect to the new cluster as `admin` with the account's credentials and read the rows; delete the new cluster when done. The document states that the cloud keeps running on its own database. The implementer runs the steps once on a throwaway cluster before the PR leaves draft (probe record, "Not probed").

## Modules touched by Slice A

- `packages/aws-bootstrap/src/bootstrap/bootstrap-template.ts`: `BackupRole`, `AdminBackupsPolicy` (managed policy attached to `AdminAppRole`). The output `BackupRoleArn` was dropped at review 2: no code reads it, and the template is near its inline cap.
- `packages/aws-bootstrap/src/bootstrap/backup-role-policy.ts` and `admin-backups-policy.ts` (new).
- `packages/admin-installer/src/backups.ts`, `backups-text.ts`, `backup-settings.ts` (frequencies, limits, cron mapping) (new).
- `packages/admin-installer/src/operations/index.ts`, new `back-up-database.ts` and `ensure-backups.ts`; `install-cloud-data-server.ts` (summary and ensure step); `uninstall-cloud-data-server.ts` (warning and kept line).
- `packages/cli/src/commands/backup.ts` (new), `commands/index.ts`, `commands/platform.ts` (ensure step and the one-time line), `commands/doctor.ts`.
- `scripts/teardown-bootstrap.sh`, `scripts/teardown-cloud-data-server.sh`.
- `e2e-aws/src/installers.ts` (`--delete-backups`), and an e2e-aws backup step in the journey.
- `docs/data-roles-and-permissions.md`, `docs/restoring-a-backup.md` (new), `packages/cli/README.md`.
- `scenarios/backups.md`, `scenarios/cloud-setup.md`, `scenarios/command-line.md`: `# Test:` lines and any wording the build changes.
- A changeset for `@starkeep/aws-bootstrap`, `@starkeep/admin-installer` and `@starkeep/cli`.

## Collisions with open work

| Open work                                                        | Shared files                                                                                                                                                                                                                                                                    | Handling                                                                                                                                                                                                                                               |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| #271 STA-148 cost source                                         | `admin-app-policy.ts`, `policies.test.ts`, `install-cloud-data-server.ts`, `uninstall-cloud-data-server.ts`, `builtin-installs.ts`, `teardown-cloud-data-server.sh` and its test, `cli/src/commands/index.ts`, `scenarios/cloud-setup.md`, `docs/data-roles-and-permissions.md` | The heaviest overlap. Slice A puts its grants in a new managed policy, so the admin-app inline policy stays #271's alone. Rebase onto main after #271 merges, before step 5. #271 sets the precedent of a grant with a fallback on an older bootstrap. |
| #272 STA-297/STA-299 site uninstall                              | `docs/data-roles-and-permissions.md`, `scenarios/cloud-setup.md`                                                                                                                                                                                                                | Different sections; a text rebase.                                                                                                                                                                                                                     |
| #254 STA-95 browser node                                         | `packages/cli/src/commands/update.ts`, `docs/data-roles-and-permissions.md`                                                                                                                                                                                                     | Slice A changes `platform.ts`, not `update.ts`; the doc's sections differ.                                                                                                                                                                             |
| STA-295 `feat/sta-295-versioned-migrations` (PR A planned, PR C) | `scenarios/cloud-setup.md` today; PR A's plan changes `applyPlatform` in `platform.ts` (D11 there) and `install-cloud-data-server.ts` (D8 there)                                                                                                                                | Slice A's ensure step goes after the cloud data server and Drive steps, where PR A adds nothing. Whichever merges second rebases. PR C calls `back-up-database` (D5) and owns CLOUD-SETUP-250 to CLOUD-SETUP-252's tests.                              |

## Test plan

### Scenario tests

| Scenario                                                   | Cheapest tier that observes it                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| BACKUP-001, BACKUP-002, BACKUP-003                         | Tier 1: `backup.ts` command tests with an `aws-sdk-client-mock` Backup client (status lines, warning, exit code); tier 3 for BACKUP-001's live read.                                                                                                                                                   |
| BACKUP-004                                                 | Tier 1: `AccessDenied` and missing-plan cases name the two commands of D8.                                                                                                                                                                                                                             |
| BACKUP-005, BACKUP-006                                     | Tier 1: the operation's events and result, and a `FAILED` job's reason and exit 1; tier 3: one live `cloud backup now`.                                                                                                                                                                                |
| BACKUP-007                                                 | Tier 1: a running job in `ListBackupJobs` gives the waiting line; the queueing itself is AWS's (probe 10).                                                                                                                                                                                             |
| BACKUP-008                                                 | Tier 1: `cloud backup` shows a `RUNNING` job from `ListBackupJobs` with no local state.                                                                                                                                                                                                                |
| BACKUP-009, BACKUP-011, BACKUP-012, BACKUP-013, BACKUP-014 | Tier 1: `backup-settings.ts` unit tests (limits, cron mapping) and command tests (the plan update, selection delete and create, the time kept under "off"); tier 3: `set`, `off`, `on` once live.                                                                                                      |
| BACKUP-010                                                 | Tier 1: `set --keep` and `off` call no delete and print F65's lines.                                                                                                                                                                                                                                   |
| BACKUP-017                                                 | Manual: the implementer runs `docs/restoring-a-backup.md` once on a throwaway cluster; `# Coverage: partial.` with the run in the PR.                                                                                                                                                                  |
| BACKUP-018                                                 | Tier 1: kinds from `CreatedBy` and tags, newest first, the document's path last; tier 3: the live list after `cloud backup now`.                                                                                                                                                                       |
| BACKUP-020 to BACKUP-027                                   | Slice B.                                                                                                                                                                                                                                                                                               |
| BACKUP-030 to BACKUP-032                                   | Slice C.                                                                                                                                                                                                                                                                                               |
| CLOUD-SETUP-240                                            | Tier 1: the install's summary line; tier 3 extended: a cold install has the plan, the selection and the vault.                                                                                                                                                                                         |
| CLOUD-SETUP-241                                            | Tier 1: `applyPlatform` prints the line once on `created` and nothing on a second run.                                                                                                                                                                                                                 |
| CLOUD-SETUP-242                                            | Tier 1: `ensureBackups` leaves an existing plan, and a plan without a selection, unchanged; tier 3 standard: a redeploy keeps a `set` value.                                                                                                                                                           |
| CLOUD-SETUP-243, CLOUD-SETUP-244                           | Tier 1: the uninstall's warning and kept line; `teardown-cloud-data-server-script.test.ts` with a stubbed `aws` for the dry-run list and the kept line.                                                                                                                                                |
| CLOUD-SETUP-245, CLOUD-SETUP-246, CLOUD-SETUP-247          | Tier 1: a new `teardown-bootstrap-script` test with a stubbed `aws` (kept and deleted, dry run, rerun after the stack is gone); tier 3 extended: the green run's teardown with `--delete-backups`.                                                                                                     |
| CLOUD-SETUP-248                                            | Tier 3 extended: after the teardown, no vault `${prefix}-backups` and no recovery point tagged with the prefix.                                                                                                                                                                                        |
| CLOUD-SETUP-250, CLOUD-SETUP-251, CLOUD-SETUP-252          | STA-295's PR C (the scenarios' notes say so). Slice A's tier-1 tests cover the operation's side: the off line for `before-upgrade` and the error code.                                                                                                                                                 |
| CLOUD-SETUP-253                                            | Tier 1: `packages/iam-permission-tests/test/admin-app-backups.test.ts` simulates each allowed action and the refused ones (restore, delete, copy, vault delete, plan delete, another prefix's vault and plan); tier 3: the live journey's backup step starts and lists with the sign-in's credentials. |
| CLI-060                                                    | Tier 1: `doctor` tests for ok, off, warn, not set up.                                                                                                                                                                                                                                                  |

### Further tests

- `backup-settings.ts`: every frequency's cron and its reverse mapping, `custom` for any other expression, the limit messages at 0, 1, 3,650, 3,651 and the weekly and monthly floors.
- `backUpCloudDatabase`: `ABORTED` and `EXPIRED` as failures; a `DescribeBackupJob` throttle retried; the tags for each kind; the time kept read while the selection is missing; `BACKUPS_NOT_SET_UP` with the right command.
- `ensureBackups`: `AlreadyExistsException` on the vault; an existing plan untouched; the opt-in refusal; `AccessDenied` mapped to "not set up".
- `readBackupState`: pagination of recovery points (a page of 1,000 and a second page); `ListTags` only for recovery points without `CreatedBy`; the R16 warning at exactly twice the interval, and none for a plan younger than that.
- Bootstrap template: `BackupRole`'s trust names only `backup.amazonaws.com` with `aws:SourceAccount`; its `StartBackupJob` carries the tag condition; the admin backups policy fits under 6,144 characters at the longest allowed prefix (`policies.test.ts`'s size guard); no policy anywhere names a refused AWS Backup action (a search test over every bootstrap policy).
- IAM simulation: the backup role refuses `dsql:StartBackupJob` on a cluster tagged with another prefix.
- Teardown scripts: the order selection, plan, recovery points, vault; with `--delete-backups`, a vault that still holds a point after the wait reports a failure and exits 1. Without the flag, a backup that finished during the run counts as kept, and the script prints the kept line instead of failing (review 1, U7).

### Tiers before the PR is ready

The restore run (pipeline step 7, BACKUP-017) also checks two things on the restored cluster, and `docs/restoring-a-backup.md` covers both (review 1, U6). First, whether the restored cluster carries the `starkeep:stackPrefix` tag: the selection would then back it up on the schedule, so the document removes the tag or says to delete the cluster before the next scheduled backup. Second, whether the restored cluster has deletion protection on: the document's delete step would then fail, so the document turns it off first.

Tier 1, integration and tier 2 on every push. Tier 3 extended once, because the slice changes the bootstrap stack, the install and the teardown; it runs on a fresh `sktest*` stack and covers CLOUD-SETUP-240, CLOUD-SETUP-248 and CLOUD-SETUP-253 live. Tier 3 standard on a warm stack covers the live `cloud backup` commands and CLOUD-SETUP-242's redeploy. Both journeys gain a backup step: `cloud backup now`, then `cloud backup list` and the sign-in's refused restore.

## Steps for Slice A

Each step is one commit, with its failing tests first.

1. `backup-settings.ts`: frequencies, cron mapping, limits and their messages, with unit tests.
2. Bootstrap: `backup-role-policy.ts`, `admin-backups-policy.ts`, the template's `BackupRole`, `AdminBackupsPolicy` and output, the template and size tests, and the IAM simulation tests (CLOUD-SETUP-253). The same commit adds the backup role, the managed policy and the plan, selection and vault handling to `scripts/teardown-bootstrap.sh` with `--delete-backups` and its test (lockstep rule, R29).
3. `backups.ts` and `backups-text.ts`: `ensureBackups`, `readBackupState`, `backUpCloudDatabase`, with mock-client tests.
4. Operations `ensure-backups` and `back-up-database` in the registry; the install's ensure step and summary line.
5. The CLI's `cloud backup` commands with their tests.
6. `applyPlatform`'s ensure step and the one-time line; BACKUP-004's commands.
7. The doctor's backups line.
8. The uninstall's warning and kept line; `teardown-cloud-data-server.sh`'s kept list and line, with its test.
9. The e2e harness: `--delete-backups` and the journey's backup step.
10. `docs/restoring-a-backup.md`, `docs/data-roles-and-permissions.md` (the backup role in "Identities", the vault and plan in "Supporting resources", the sign-in's grants in "The admin session"), `packages/cli/README.md`, and the changeset.
11. Scenario `# Test:` lines and marks; the implementer's run of the restore document.

## Order of slices

1. Slice A merges first, as one PR, because the teardown ships with the resources (R29), and STA-295's PR C waits for it.
2. Slice B (admin-web's Backups section, R20) follows on a branch stacked on Slice A, or after Slice A merges. Its routes call `readBackupState`, `back-up-database` and the settings functions, and show `backups-text.ts`'s words. "Backing up…" survives a reload because the route reads the running job from AWS (BACKUP-021). Its tests are admin-web component and route tests plus the tier-2 admin-web suite. It changes no permission.
3. Slice C (alerts, R24, F66 option 2) follows Slice A. Outline: an SNS topic `${prefix}-backup-alerts` and its policy, which lets `backup.amazonaws.com` publish, both in the bootstrap stack; `PutBackupVaultNotifications` with `BACKUP_JOB_FAILED` and `COPY_JOB_FAILED` on the vault from `ensureBackups`; a subscription for the cloud operator's address; `cloud backup` reads the subscription's `PendingConfirmation`. The sign-in gains `sns:Subscribe` and `sns:ListSubscriptionsByTopic` on the topic and `backup:PutBackupVaultNotifications` on the vault. Slice C needs a second bootstrap update, its own reachability pass, and its own lockstep change to the teardown. Its planner probes whether a DSQL job failure reaches the topic.

## Design rules

- "Every resource an install creates outside Pulumi state gets removed by each teardown path": the vault, the plan and the selection sit outside Pulumi state. `teardown-bootstrap.sh` removes the plan and the selection always and the vault and its backups under `--delete-backups`; keeping them otherwise is F64's answer, and the script says so and names the command. The cloud data server's teardown keeps all three on purpose (R25), and the full teardown is the path that removes them. The same rule's memory note, "skip ones with side effects", applies to the kept backups.
- "`scripts/teardown-bootstrap.sh` changes in lockstep with the bootstrap resources": step 2 changes the template and the script in one commit.
- `docs/data-roles-and-permissions.md` alignment: the backup role is a new identity whose only caller is AWS Backup, bounded to the deployment's cluster by its tag. The sign-in gains start, list and schedule, never restore, delete or copy, in line with the "Stance" principle that the admin session never reads members' rows. The admin session already reaches DSQL admin through Manager and the install-DDL role during installs, and this feature adds no new read path to rows: a backup's copy stays inside AWS Backup, and only the AWS account's own credentials restore it.

### Reachability pass

| Capability                                                                                                     | Where it lives                                    | Least-authenticated reachable caller                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Start a backup of the deployment's cluster into its vault (`StartBackupJob`, `PassRole` to the backup role)    | `admin-backups-policy.ts`; called by `backups.ts` | Any member of `starkeep-admins`, and any local program while the admin session lives (the session file). Spends money: each backup's storage until its expiry. Reads no row for the caller.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| The backup role's `dsql:StartBackupJob`                                                                        | `backup-role-policy.ts`                           | AWS Backup, on a job that the same admin set starts or schedules. Holds to clusters tagged with the deployment's prefix; another cluster's job fails (probe 9).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Change the schedule and the time kept, up to 36,500 days (`UpdateBackupPlan`)                                  | `admin-backups-policy.ts`                         | The same admin set. Spends money through the time kept. A copy action is accepted (probe 12); the copy runs as the backup role, which holds no copy grant, so the copy fails (probe 13), and a copy to another account needs AWS Organizations.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Turn scheduled backups off (`DeleteBackupSelection`)                                                           | `admin-backups-policy.ts`                         | The same admin set. Stops new backups; deletes none.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Set or remove the off mark on the deployment's own plan (`TagResource`, `UntagResource` of `starkeep:backups`) | `admin-backups-policy.ts`                         | The same admin set. Changes only whether the status reads "off" or "not set up"; `aws:TagKeys` keeps every other key, `StackPrefix` included, out of reach. Added at review 1 (U3).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Tag an untagged plan with the deployment's prefix (`TagResource`, `BackupsTagNewPlan`), then change it         | `admin-backups-policy.ts`                         | The same admin set. CreateBackupPlan needs the grant (probe 15), and no IAM condition tells a new plan from any untagged plan in the account, whose ID-only ARN gives no name to scope. The admin set can so claim a plan that the account owner made for other resources, rewrite its rules or delete its selections. A rewrite can stop that plan's backups, keep each new backup for one day before AWS deletes it, send new backups into another existing vault, the deployment's own included (probe 12), or copy them to another region with the plan's own role. Backups already taken keep their vault and expiry. Corrected at review 2. Another deployment's plan carries its own prefix and stays out of reach. Owner question F68. Found at review 1 (U4). |
| Create the vault (`CreateBackupVault`, `backup-storage:MountCapsule`, KMS through the backup service)          | `admin-backups-policy.ts`                         | The same admin set. Creates only `${prefix}-backups`; the KMS actions hold to calls that AWS Backup makes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| List backups, jobs and plans                                                                                   | `admin-backups-policy.ts`                         | The same admin set. Metadata only: times, sizes, states, tags, the cluster's ID. `ListBackupJobs` and `ListBackupPlans` take no resource, so they show other deployments' jobs and plans in the account too, as the cost reads show the account's costs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Restore, delete or copy a backup; delete the vault or plan                                                     | none                                              | The AWS account's own credentials only. No Starkeep role and no boundary allows any of them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Delete backups and the vault (`--delete-backups`)                                                              | `scripts/teardown-bootstrap.sh`                   | The operator with the AWS account's credentials in the terminal, after the script's confirmation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

## Risks

- The managed policy adds a ninth policy to the admin-app role's attachments; IAM allows ten managed policies per role, and the role holds none today.
- The KMS grants for the vault's creation are broader than the rest. The `kms:ViaService` condition holds them to calls AWS Backup makes on the caller's behalf. Contingency C2 moves the vault's creation off the sign-in if a review rejects them.
- `ListBackupJobs` and `ListBackupPlans` show other deployments' metadata in the same account. Several deployments in one account are test stacks today; the row records it.
- A cloud operator who never runs `--bootstrap` keeps a deployment without backups. The doctor's line and `cloud backup` say so on every run, and the update's preview already stops the cloud redeploys while a bootstrap change waits when the terminal has credentials.
- DSQL backups are full, so a large database kept hourly for 30 days stores 720 full copies. The cost shows in the Costs section under "AWSBackup" (decision "the backups' cost").
- STA-295's release 1 was to need no bootstrap update. #271 already adds a bootstrap grant, and Slice A adds a second. The merge order relative to STA-295's PR A is the coordinator's to set; Slice A's code works in either order.

## Contingencies

- C1. Trigger: the admin-app role's managed-policy attachment fails in tier 3 (an account-level quota). Action: move the statements into the inline policy, check the 10,240-character aggregate at the longest prefix in `policies.test.ts`, and log the deviation.
- C2. Trigger: a reviewer rejects the KMS grants on the sign-in. Action: the bootstrap step creates the vault with the terminal's AWS credentials, create-if-missing, in `runBootstrapUpdate` and the first setup, and the sign-in loses `CreateBackupVault`, `MountCapsule` and the KMS statement. `ensureBackups` then reports a missing vault as "not set up" with `starkeep update --platform --bootstrap`.
- C3. Trigger: the scheduled job of tier 3 never appears within the start window. Action: check the region's opt-in and the selection's condition against the cluster's tags with `aws backup list-protected-resources`; report a defect if both hold.
- C4. Trigger: a scheduled job of a removed cluster fails in tier 3 extended, against probe 18. Action: the uninstall deletes the selection, and the install creates it again from the plan, so "off" moves to a tag on the plan (`starkeep:backups=off`).
- C5. Trigger: `ListTags` throttles the list for a deployment with many backups on demand. Action: cache the kind per recovery point ARN in memory for the command's run, and page the list.
- C6. Trigger: #271 merges with a different admin-app policy layout. Action: rebase; the managed policy needs no change.

## Architecture questions

- A new AWS service (AWS Backup), a new bootstrap role trusted by a service principal, and a new managed policy on the admin-app role. The owner's F50 answer chose AWS Backup and the requirements chose these permissions (decision "what the sign-in may do with backups"). No new package or framework; `@aws-sdk/client-backup` joins `admin-installer`'s dependencies beside the other AWS SDK clients.
- The plan as the only record of the settings (D3) instead of an SSM document. Low cost to reverse.

## What other answers change

- F62 option 2: a `cloud backup restore <id>` command that starts a restore with the AWS account's credentials (never the sign-in's, by R22), prints the new cluster's endpoint, tags the new cluster `starkeep:restoredFrom`; `teardown-bootstrap.sh` and `teardown-cloud-data-server.sh` find and delete restored clusters by that tag. Option 3 is a separate design with device reconciliation, out of Slice A.
- F63 option 2 or 3: `backUpCloudDatabase` drops the "Backups are off" line and PR C asks or skips; Slice A's operation is otherwise the same.
- F64 option 2: `teardown-cloud-data-server.sh --force` and `teardown-bootstrap.sh --force` also delete the backups, and `--delete-backups` disappears. Option 3: `teardown-bootstrap.sh` always deletes them, and CLOUD-SETUP-245 and CLOUD-SETUP-247 go.
- F65 option 2: `cloud backup set --keep` and `off` gain a confirmation and delete expired-by-the-new-rule backups, which needs `backup:DeleteRecoveryPoint` on the sign-in, against R22; a new owner question would follow.
- F66 option 1: Slice C is dropped; Slice A does not change.
