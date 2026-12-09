# STA-309 requirements: platform database backups

Spec agent `spec-309`, steps 1 and 2, 2026-12-08. Branch `feat/sta-309-database-backups` at 97cf8128 on main 102d94f1. Inputs: the owner's request in `state.md`, Linear STA-309, STA-295's `pipeline/sta-295/plan.md` (section "Probes", row "AWS Backup on-demand backup of a DSQL cluster", and section "Outline: PR C, the breaking migration and the prefix move") and `pipeline/sta-295/owner-questions.md` "Answered" F47 and F50 on `origin/feat/sta-295-versioned-migrations`, `docs/data-roles-and-permissions.md`, `scripts/teardown-bootstrap.sh`, and the scenario files `scenarios/cloud-setup.md`, `scenarios/command-line.md` and `scenarios/cloud-runtime.md`.

## Problems

1. A cloud deployment keeps no copy of its database. A wrong migration, an app bug or an operator mistake that destroys members' records leaves nothing to recover from. The problem affects every member of a cloud deployment and its cloud operator.
2. STA-295's release 2 rewrites every stored key in place. The owner chose a backup before that upgrade (F50), and the upgrade needs a backup it can call on demand. The problem affects the cloud operator who runs the upgrade and the members whose records it rewrites.
3. A cloud operator cannot take a backup before a risky change of their own, such as a bulk delete or an app upgrade. The problem affects the cloud operator.
4. Backups cost storage, and deployments differ in size and in how much history their operator wants. A fixed schedule would either cost too much or keep too little. The problem affects the cloud operator who pays the AWS bill.
5. A backup that fails unseen protects nothing. Today nothing would tell the cloud operator about a failed backup. The problem affects the cloud operator and, through lost history, the members.
6. Other people already run Starkeep deployments. An existing deployment must gain backups through its normal update, or it stays unprotected. The problem affects every existing deployment's cloud operator.
7. Each teardown path must remove what the install adds, but backups are the last copy of members' data after a teardown. A teardown that removes them silently can destroy data a cloud operator meant to keep. The problem affects the cloud operator and the members.

## Goals

- Every cloud deployment backs up its database on a schedule, by default daily, with each backup kept for 30 days.
- The cloud operator takes a backup on demand, changes the schedule and the time each backup is kept, and turns scheduled backups off and on again.
- STA-295's platform update takes its pre-upgrade backup through the same on-demand backup.
- The cloud operator learns about a failed or missing backup.
- Each teardown path states what it does with the backups, and no teardown deletes a backup without the cloud operator's explicit request.
- The cloud operator knows how to recover data from a backup.

## Non-goals

- Backups of the files bucket. The bucket is versioned already (CLOUD-SETUP-060), and STA-295 keeps the `shared/` originals until its cleanup.
- Backups of a computer's local data. The local data server keeps its own snapshots (`backups/` in the data folder).
- A restore that switches the running cloud to a restored database, unless the owner answers F62 with option 3.
- A command or button that deletes single backups. The AWS console deletes a single backup with the AWS account's credentials.
- A cost estimate inside Starkeep. AWS Backup's charges appear in the Costs section under the product code "AWSBackup", as every other service's do (CLOUD-RUN-008).
- Backups across AWS accounts or regions, and AWS Backup vault lock.

## Requirements

### Schedule and settings

- R1. A new cloud deployment backs up its database daily and keeps each backup for 30 days, with no step by the cloud operator. The install's summary names the schedule (CLOUD-SETUP-240).
- R2. An existing deployment gets the same default at its next `starkeep update --platform`, and the update says so once, with the command that changes it (CLOUD-SETUP-241). When the update cannot set up backups without a step the update left out, such as the bootstrap update, `starkeep cloud backup` names the command that sets them up (BACKUP-004).
- R3. A redeploy, a platform update and a reinstall after an uninstall keep the cloud operator's saved settings, including "off" (CLOUD-SETUP-242).
- R4. The cloud operator picks the frequency from hourly, twice daily, daily, weekly and monthly, and the time kept from 1 to 3,650 days. A time kept shorter than the interval is refused, because the deployment would spend time with no backup (BACKUP-009, BACKUP-011).
- R5. The cloud operator turns scheduled backups off and on again. "Off" stops scheduled backups only. The saved frequency and time kept stay for the next "on", and backups on demand still work (BACKUP-012, BACKUP-013, BACKUP-014).
- R6. A change of settings or "off" never deletes a backup already taken. Each backup keeps the expiry it got when it was taken (BACKUP-010; F65, option 1, owner 2026-12-08).
- R7. Every backup on demand, the pre-upgrade backup included, keeps the saved time kept, whether scheduled backups are on or off.

### Backup on demand

- R8. `starkeep cloud backup now` starts a backup, prints its progress, waits for the backup to finish and prints its time and expiry. The command exits 1 when the backup fails, with AWS's reason (BACKUP-005, BACKUP-006).
- R9. A backup on demand that meets a running backup waits for that backup to finish, then takes its own (BACKUP-007).
- R10. A backup keeps running in AWS when the terminal closes, and `starkeep cloud backup` shows it as running (BACKUP-008).
- R11. The installer exposes the backup on demand as one operation that the CLI, admin-web and STA-295's update call. The operation takes the admin session and a kind (`on demand`, or `before upgrade <upgrade ID>`), waits for the backup to finish, and returns the backup's ID, its finish time and its expiry. On failure the operation raises an error that carries AWS's reason and leaves no partial state for the caller to clean up. The kind appears in the backup list, so the cloud operator finds the pre-upgrade backup by its upgrade (BACKUP-018).
- R12. STA-295's update takes the pre-upgrade backup after the cloud enters its upgrading state and before the first step that changes stored data, so the backup holds the exact state before the upgrade. A failed backup stops the update before any such step, returns the cloud to service with its data unchanged, and exits 1 (CLOUD-SETUP-250, CLOUD-SETUP-251).
- R13. When scheduled backups are off, the update asks "Backups are off. Back up first? [Y/n]" before an upgrade that changes stored data, with Yes as the default, and `--yes` takes the backup (CLOUD-SETUP-252; F63, option 2, owner 2026-12-08). STA-295's PR C builds the step.

### Seeing backups

- R14. `starkeep cloud backup` shows the schedule and the time kept (or "off"), the last backup with its time and result, any running backup, and the number of kept backups with the oldest and newest. The command changes nothing (BACKUP-001).
- R15. `starkeep cloud backup list` lists every kept backup, newest first, with its time, its kind, its expiry and its ID (BACKUP-018).
- R16. The status warns when the last scheduled backup failed, and when no backup has succeeded for twice the interval while scheduled backups are on (BACKUP-002, BACKUP-003).
- R17. `starkeep doctor` shows a backups line: a warning with the fix for a failed, missing or not-yet-set-up backup, and no warning for backups the cloud operator turned off (CLI-060).
- R18. Times show in the terminal's or the browser's local time zone, with the zone named.

### Surfaces and credentials

- R19. The CLI is the reference surface: `starkeep cloud backup`, `cloud backup list`, `cloud backup now`, `cloud backup set [--frequency <f>] [--keep <days>]`, `cloud backup off` and `cloud backup on`, with `--json` by the shared conventions (CLI-022 to CLI-024).
- R20. Admin-web's cloud sections hold a Backups section with the same facts and actions as the CLI, in the CLI's words where both show text (BACKUP-020 to BACKUP-027). Admin-web asks before "Turn off"; the CLI's `off` asks nothing, because typing the command is the confirmation.
- R21. Every backup action needs only the cloud operator's sign-in, never the terminal's AWS credentials, except a step the bootstrap update owns (R2).
- R22. The cloud operator's sign-in may start, list and schedule backups, but may not restore, delete or copy a backup. No Starkeep identity other than the AWS Backup service role reads the database for a backup, and the sign-in gains no path to members' rows (CLOUD-SETUP-253). Section "Stance" of `docs/data-roles-and-permissions.md` holds the principle: the admin session never reads members' data. The planner runs the reachability pass of `docs/reachability-review-requirement.md` for every new permission, and records the new identities and grants in `docs/data-roles-and-permissions.md`.

### Restore

- R23. The restore path follows F62, answered with option 2 (owner, 2026-12-09). Slice A ships a document in `docs/` gives the steps that restore a backup into a new database with the AWS account's own credentials and read its rows, and states that the cloud keeps running on its own database (BACKUP-017). `starkeep cloud backup list` prints the document's path. STA-339 then builds `starkeep cloud backup recover` (BACKUP-015, BACKUP-016).

### Failure alerts

- R24. The alert channel follows F66. On the recommendation, AWS emails the deployment's cloud operator address when a scheduled or on-demand backup fails, after the cloud operator confirms the subscription once; `starkeep cloud backup` shows whether the address awaits confirmation (BACKUP-030 to BACKUP-032).

### Teardown and uninstall

- R25. The cloud data server's uninstall and `scripts/teardown-cloud-data-server.sh` keep every backup, stop the schedule with the database, and say how many backups they kept and when the last one expires. No failure alert follows the database's removal (CLOUD-SETUP-243, CLOUD-SETUP-244).
- R26. `scripts/teardown-bootstrap.sh` removes the schedule, the backup role and every other backup resource the install created, and follows F64 for the backups themselves. By the owner's answer (option 1, 2026-12-08), the teardown keeps the backups unless the cloud operator passes `--delete-backups`, says how many it kept and when the last one expires, and names the command that deletes them sooner. Kept backups expire on their own, so their storage charge ends at the last expiry (CLOUD-SETUP-245 to CLOUD-SETUP-247).
- R27. `--dry-run` of each teardown lists the backups it would keep or delete, and deletes nothing (CLOUD-SETUP-245, CLOUD-SETUP-246).
- R28. The tier-3 test suites' teardown deletes the test deployment's backups, so test runs leave no storage charge behind (CLOUD-SETUP-248).
- R29. `scripts/teardown-bootstrap.sh` changes in lockstep with every backup resource the bootstrap stack gains, by the design rule of `skill-profiles/development-process.md`.

## Slices

- Slice A: R1 to R19, R21 to R23, and R25 to R29. The backup resources, the default schedule, the settings, the backup on demand with STA-295's interface, the status and doctor lines, the upgrade path, the restore document and every teardown path. The teardown ships with the resources by the lockstep rule, so the slice merges as one PR. STA-295's PR C waits for this slice.
- Slice B: R20, admin-web's Backups section. Slice B follows Slice A and blocks nothing.
- Slice C: R24, the failure alerts. The owner answered F66 with option 2 on a condition (2026-12-09): the email flow must be simple to set up, with no special developer step or AWS approval, or Slice C degrades to option 1 with `@suboptimal`. The spike found that the email flow meets the condition, so option 2 stands. Slice C follows the spike's design and waits for STA-340, which makes room in the bootstrap template. Slice C follows Slice A and blocks nothing.

## Notes for the planner

- STA-295's probe confirmed that AWS Backup backs up a DSQL cluster with a vault and a service role holding `AWSBackupServiceRolePolicyForBackup` (3.6 minutes for a small cluster), and that a restore always creates a new cluster. The account holds no vault and no `AWSBackupDefaultServiceRole` today. The plan probes the rest: scheduled backup rules for DSQL, the shortest supported interval, whether a recovery point outlives its source cluster, whether DSQL backups are full or incremental (the storage cost), the start window that keeps an hourly schedule's warning of R16 honest, and the permissions `StartBackupJob` needs (`iam:PassRole` on the backup role).
- Where the vault, the role and the plan live (the bootstrap stack, or the cloud data server's Pulumi program) changes whether R2's upgrade needs `--bootstrap` and the terminal's AWS credentials. The plan names the choice with its alternatives. A vault that holds backups cannot be deleted, so a vault in the bootstrap stack needs a retain policy or the teardown's own handling under F64.
- `scripts/teardown-cloud-data-server.sh` keeps the deployment settings under `/<prefix>/platform/`; R3's saved settings survive an uninstall if they live there.
