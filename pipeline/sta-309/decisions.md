# STA-309 decisions

### STA-309 · step 3 · 2026-12-08 11:58 — where the backup resources live

- Question: Do the vault, the backup role and the schedule live in the bootstrap stack, in the cloud data server's Pulumi program, or elsewhere?
- Alternatives: the backup role and the sign-in's grants in the bootstrap stack, with the vault, the plan and the selection created by the installer with the admin session, create-if-missing; everything in the bootstrap stack; everything in the Pulumi program.
- Choice: The split, because the plan holds the operator's settings, which a CloudFormation update would overwrite, and the vault must outlive a teardown that keeps backups without blocking a new bootstrap of the same prefix. The Pulumi program would need the foundational boundary changed, which has under 150 characters to spare. Every alternative needs one bootstrap update, because no Starkeep identity may call AWS Backup today (plan, problem 8, and D1).
- Cost to reverse: medium, the resources move between the template and the installer, and the teardown follows.
- Tags: iam, data, upgrade

### STA-309 · step 3 · 2026-12-08 11:58 — the record of the backup settings

- Question: Where do the frequency, the time kept and "off" live?
- Alternatives: the AWS Backup plan itself, with "off" as a missing selection; a settings document in SSM under `/<prefix>/platform/backups`, written through Manager.
- Choice: The plan, because it survives redeploys, platform updates and the cloud data server's uninstall untouched, and a second record could disagree with it after a failed write.
- Cost to reverse: low, one reader and one writer.
- Tags: data

### STA-309 · step 3 · 2026-12-08 11:58 — the backup role's reach

- Question: Which permissions does the AWS Backup service role hold?
- Alternatives: a scoped inline policy that backs up only DSQL clusters tagged with the deployment's prefix; the managed `AWSBackupServiceRolePolicyForBackup`.
- Choice: The scoped policy, because `StartBackupJob` authorizes against the vault only, so the role's reach decides what a sign-in can back up, and the managed policy reaches every resource type in the account. The probe showed a job for another prefix's cluster fail at once.
- Cost to reverse: low, one policy.
- Tags: iam

### STA-309 · step 3 · 2026-12-08 11:58 — the sign-in's backup grants as a managed policy

- Question: Do the sign-in's backup grants join the admin-app role's inline policy or a managed policy of their own?
- Alternatives: a managed policy `${StackPrefix}-admin-backups` attached to the admin-app role; more statements in the inline policy.
- Choice: The managed policy, because the inline policy shares a 10,240-character quota that #271 also grows, and a separate policy keeps the two changes apart in review and in merges.
- Cost to reverse: low.
- Tags: iam

### STA-309 · step 3 · 2026-12-08 11:58 — what the uninstall does with the schedule

- Question: Does the cloud data server's uninstall delete the plan or the selection to stop the schedule?
- Alternatives: leave both, since the tag-based selection then matches no cluster and starts no job; delete the selection at the uninstall and create it at the install.
- Choice: Leave both, because a reinstall's cluster carries the same tag and resumes the saved schedule with no step, and the uninstall then needs no backup permission. Contingency C4 of the plan switches if a removed cluster's job fails in tier 3.
- Cost to reverse: low.
- Tags: data

### STA-309 · step 3 · 2026-12-08 11:58 — no platform lock for a backup

- Question: Does the backup on demand take the platform lock?
- Alternatives: no lock; the platform lock.
- Choice: No lock, because a backup changes no deployment, AWS queues concurrent backups of one cluster, and STA-295's update calls the backup while it holds the platform lock.
- Cost to reverse: low.
- Tags: cli

### STA-309 · step 2 · 2026-12-08 11:28 — where the backup scenarios live

- Question: Which scenario file owns the backup schedule, backups on demand, the backup list, warnings, alerts and restore?
- Alternatives: a new file `scenarios/backups.md` with its own `BACKUP` prefix; the reserved `CLOUD-SETUP` range in `cloud-setup.md`; `cloud-runtime.md`.
- Choice: The new file, because backups are an ongoing operation of a running cloud that no existing file covers, and `cloud-setup.md` covers bringing a deployment up and removing it. `cloud-setup.md` keeps what installs, updates, teardowns and the sign-in's permissions do with backups (CLOUD-SETUP-240 to CLOUD-SETUP-253), and `command-line.md` keeps the doctor's line (CLI-060). CLI-061 to CLI-069 stay unused.
- Cost to reverse: low, moving scenarios between files needs a prefix change before merge only.
- Tags: process, scenarios

### STA-309 · step 1 · 2026-12-08 11:28 — surfaces

- Question: Does the cloud operator manage backups in the CLI, in admin-web, or in both?
- Alternatives: both, with the CLI as the reference surface and admin-web in its own slice; the CLI only.
- Choice: Both, because the owner's request names the admin as the person who changes the schedule, and admin-web is where a wizard-deployed cloud's operator works. Admin-web ships as Slice B after the CLI, so STA-295 waits for neither admin-web nor the alerts.
- Cost to reverse: low, Slice B can be dropped before it is built.
- Tags: ui, cli

### STA-309 · step 1 · 2026-12-08 11:28 — command names and flags

- Question: What are the backup commands called?
- Alternatives: `starkeep cloud backup`, `cloud backup list`, `cloud backup now`, `cloud backup set [--frequency] [--keep]`, `cloud backup off`, `cloud backup on`; one `cloud backup` command with flags for every action.
- Choice: The subcommands, because they follow `starkeep cloud domain`, `cloud domain set`, `cloud domain apply` and `cloud domain remove`, where the bare command reads and each subcommand does one thing.
- Cost to reverse: low before release; after release, a rename breaks operators' scripts.
- Tags: cli

### STA-309 · step 1 · 2026-12-08 11:28 — frequencies and time kept

- Question: Which frequencies and times kept may the cloud operator choose?
- Alternatives: hourly, twice-daily, daily, weekly and monthly, with 1 to 3,650 days kept and at least the interval (7 days for weekly, 31 for monthly); a free cron expression with any retention.
- Choice: The fixed list, because each choice reads as one word in the CLI and in admin-web, and AWS Backup's shortest interval is one hour. A time kept shorter than the interval is refused, because the deployment would spend part of each interval with no backup.
- Cost to reverse: low, the list and the limits are constants.
- Tags: cli, ui

### STA-309 · step 1 · 2026-12-08 11:28 — what "off" turns off

- Question: What does turning backups off stop, and what stays?
- Alternatives: "off" stops scheduled backups only, keeps the saved frequency and time kept for the next "on", keeps the backup resources, and leaves backups on demand working; "off" removes every backup resource.
- Choice: Scheduled backups only, because the pre-upgrade backup and a cloud operator's backup on demand still need the resources, and the resources cost nothing without backups. Every backup on demand keeps the saved time kept, whether the schedule is on or off. What happens to backups already taken is F65.
- Cost to reverse: low.
- Tags: data

### STA-309 · step 1 · 2026-12-08 11:28 — existing deployments on update

- Question: Does an existing deployment get backups turned on at its next platform update, which adds a storage charge the cloud operator did not choose?
- Alternatives: the update turns on the default (daily, 30 days) and says so once with the command that changes it; the update leaves backups off and suggests turning them on.
- Choice: Turn on the default, because the owner's request makes daily backups the default for every deployment, and a deployment that stays unprotected until someone notices loses the protection the feature exists for. The one-time line tells the cloud operator about the charge's source.
- Cost to reverse: low, one step of the update.
- Tags: data, cost

### STA-309 · step 1 · 2026-12-08 11:28 — test deployments

- Question: Do test installs back up like real installs?
- Alternatives: test installs get the same default, and the tier-3 suites' teardown deletes their backups; test installs start with backups off.
- Choice: The same default, because the tier-3 suites then exercise the schedule every real deployment gets, and the teardown keeps test runs free of a storage charge (CLOUD-SETUP-248).
- Cost to reverse: low.
- Tags: test

### STA-309 · step 2 · 2026-12-08 11:28 — confirming "off"

- Question: Does turning backups off ask for confirmation?
- Alternatives: admin-web asks "Turn off backups?" and the CLI asks nothing; both ask; neither asks.
- Choice: Admin-web asks and the CLI does not, because one click in admin-web can stop the protection by accident, while typing `starkeep cloud backup off` is a deliberate act. Turning off deletes nothing.
- Cost to reverse: low.
- Tags: ui, cli

### STA-309 · step 1 · 2026-12-08 11:28 — when the pre-upgrade backup runs

- Question: When does STA-295's update take its backup, and what does a failed backup do?
- Alternatives: after the cloud enters its upgrading state and before the first step that changes stored data, with a failure returning the cloud to service and exiting 1; before the upgrading state, while the cloud still accepts writes.
- Choice: Inside the upgrading state, because the backup then holds the exact state before the upgrade, with no write lost between the backup and the first breaking step. The backup's few minutes fall inside the window, as F50 expected.
- Cost to reverse: low, one step's position in STA-295's PR C.
- Tags: data

### STA-309 · step 1 · 2026-12-08 11:28 — a backup on demand during a running backup

- Question: What does a backup on demand do while another backup runs?
- Alternatives: wait for the running backup, then take its own; refuse with "A backup is already running."; return the running backup as the result.
- Choice: Wait, then take its own, because the caller asked for a backup from now, and STA-295's update must not fail because a scheduled backup happened to run.
- Cost to reverse: low.
- Tags: cli

### STA-309 · step 1 · 2026-12-08 11:28 — the backups' cost

- Question: Does Starkeep show what backups cost?
- Alternatives: the Costs section lists AWS Backup's charges under its product code, with no estimate elsewhere; a storage estimate in `starkeep cloud backup` and admin-web.
- Choice: The Costs section only, because CLOUD-RUN-008 already lists every other service under its product code, and an estimate needs a backup size and a price that the plan has not probed.
- Cost to reverse: low, a name mapping or an estimate line can follow.
- Tags: cost, ui

### STA-309 · step 1 · 2026-12-08 11:28 — uninstall and cloud data server teardown keep backups

- Question: Do the cloud data server's uninstall and `scripts/teardown-cloud-data-server.sh` delete the database's backups?
- Alternatives: both keep every backup, stop the schedule with the database and say until when; both delete the backups with the database.
- Choice: Keep, because both paths often precede a reinstall, and the backups then remain the copy of members' records for the new database. The full teardown's handling is F64.
- Cost to reverse: low, a flag on each path.
- Tags: data

### STA-309 · step 1 · 2026-12-08 11:28 — warnings and the doctor

- Question: When do the status, admin-web and the doctor warn?
- Alternatives: warn when the last scheduled backup failed or no backup succeeded for twice the interval, and treat "off" as a choice without a warning; also warn while backups are off.
- Choice: The first, because a warning on every doctor run for a deliberate choice teaches the cloud operator to ignore warnings. Twice the interval tolerates one late start of AWS's backup window.
- Cost to reverse: low.
- Tags: cli, ui

### STA-309 · step 1 · 2026-12-08 11:28 — what the sign-in may do with backups

- Question: Which backup actions does the cloud operator's sign-in carry?
- Alternatives: start, list and schedule only, with restore, delete and copy left to the AWS account's own credentials; every backup action.
- Choice: Start, list and schedule only, because a restore creates a database the restorer can read, and section "Stance" of `docs/data-roles-and-permissions.md` keeps members' rows out of the admin session's reach. Delete and copy stay out, so a stolen sign-in cannot destroy or exfiltrate the backups.
- Cost to reverse: medium, a permission change needs the reachability pass.
- Tags: iam, data

### STA-309 · step 1 · 2026-12-08 11:28 — times

- Question: In which time zone do backup times show?
- Alternatives: the terminal's or the browser's local zone, with the zone named; UTC.
- Choice: The local zone with its name, because the cloud operator reads times against their own day.
- Cost to reverse: low.
- Tags: ui, cli

### STA-309 · step 4 · 2026-12-08 — run slots and the lock for backups

- Question: Which run slot and lock do `back-up-database` and `ensure-backups` take?
- Alternatives: their own slots, `backup` and `backup-setup`, under the lock scope `backup`; the platform slot and the `platform` lock.
- Choice: Their own slots under `backup`, because a backup changes no deployment, STA-295's update calls the backup while it holds the platform lock, and AWS queues a second backup of one cluster. A second `cloud backup now` from the same computer follows the running one, as other cloud runs do.
- Cost to reverse: low, two map entries in `packages/operator/src/operation-runs.ts`.
- Tags: cli, concurrency

### STA-309 · step 4 · 2026-12-08 — the region's opt-in

- Question: What do the install and the update do when the account has AWS Backup off for DSQL in the region?
- Alternatives: succeed and say backups are not set up, with the console step and the update command; fail the install.
- Choice: Succeed with the D9 line, as for a sign-in without the grants (BACKUP-004), because the database works without backups and the operator fixes the opt-in once.
- Cost to reverse: low.
- Tags: cli, upgrade

### STA-309 · step 4 · 2026-12-08 — the bootstrap template's size

- Question: How do the backup role's policy and the admin's backup policy fit under CloudFormation's 51,200-byte inline template cap?
- Alternatives: render both as one-line JSON without statement IDs, merge statements, and drop the managed policy's description and the role's tags; upload the template to S3; move the grants into the admin-app role's inline policy.
- Choice: One-line JSON, which leaves the worst case at 50,709 bytes. An S3 upload changes how every bootstrap runs, and the inline policy collides with #271 (STA-148).
- Cost to reverse: low for the rendering; about 490 bytes of headroom remain, and #271 adds about 180, so the next bootstrap change likely needs the S3 upload.
- Tags: iam, bootstrap

### STA-309 · step 4 · 2026-12-08 — tagging a new plan

- Question: May the sign-in tag any backup plan with the deployment's prefix?
- Alternatives: tag a plan only in the request that creates it, with `aws:RequestTag/StackPrefix` and a `Null` condition on `aws:ResourceTag/StackPrefix`; tag any plan with that tag.
- Choice: The `Null` condition, a tightening beyond plan D4, so the sign-in cannot claim another deployment's or an untagged plan by tagging it. Tier 3 must confirm that `CreateBackupPlan` with tags passes; the fallback drops the `Null` condition.
- Cost to reverse: low, one condition in `admin-backups-policy.ts`.
- Tags: iam

### STA-309 · step 4 · 2026-12-08 — the simulator and TagResource

- Question: How do the tests cover `backup:TagResource`, which the IAM simulator cannot evaluate ("multiple.resource.types")?
- Alternatives: pin the statements in `policies.test.ts` and leave the action out of the simulator's expected calls; drop the action.
- Choice: Pin the statements; tier 3 exercises the real call when the install creates the vault and the plan.
- Cost to reverse: low.
- Tags: iam, tests

### STA-309 · step 4 · 2026-12-08 — the doctor's "off" line

- Question: Which level does the doctor give backups that the operator turned off?
- Alternatives: `ok` with the detail "off"; a new level.
- Choice: `ok` with "off", because the doctor has only ok, warn and fail, and CLI-060 asks for no warning.
- Cost to reverse: low.
- Tags: cli

### STA-309 · step 4 · 2026-12-08 — an empty vault at the bootstrap teardown

- Question: Does `teardown-bootstrap.sh` without `--delete-backups` delete a vault that holds no backups?
- Alternatives: delete it; keep it.
- Choice: Delete it, because an empty vault keeps nothing for the operator, and a kept empty vault would make a later teardown look unfinished.
- Cost to reverse: low.
- Tags: teardown

### STA-309 · step 4 · 2026-12-08 — the shared Backup stand-in

- Question: Where does the in-memory AWS Backup client for tests live, now that the CLI's tests use it too?
- Alternatives: `packages/admin-installer/src/testing/fake-backup-client.ts`, exported as a subpath of the private package; a copy in each package's tests.
- Choice: The subpath, because the package is private and one stand-in keeps the two suites' AWS model the same.
- Cost to reverse: low.
- Tags: tests

### STA-309 · step 5 · 2026-12-08 13:47 — review before the rebase onto #271

- Question: Does Reviewer A review slice A before or after the rebase onto #271?
- Alternatives: review before the rebase onto #271; hold step 5 until #271 merges.
- Choice: Review before the rebase, decided by the coordinator. #271 has not merged and waits on #272. The plan keeps slice A's bootstrap change in a separate managed policy so the rebase stays mechanical, and the template keeps about 490 bytes of headroom against #271's 180.
- Cost to reverse: a re-review of any non-mechanical rebase conflict.
- Tags: process

### STA-309 · step 4 (review 1) · 2026-12-08 — the setup's lock (U1)

- Question: Which lock does the update's `ensure-backups` step take?
- Alternatives: the `platform` lock, as the install's own setup step holds; keep the `backup` lock and report backups as unchanged when a backup on demand holds it.
- Choice: The `platform` lock, because the `backup` lock belongs to a backup on demand that may run for many minutes, and a redeploy that finished must not exit 1 over it. This amends "run slots and the lock for backups": the slots stay, and only the backup on demand holds `backup`.
- Cost to reverse: low, one argument in `ensureBackupsStep`.
- Tags: cli, concurrency

### STA-309 · step 4 (review 1) · 2026-12-08 — a backup before an upgrade never follows (U2)

- Question: How does STA-295's pre-upgrade backup avoid following a backup on demand that started before the maintenance flag?
- Alternatives: a second operation, `back-up-before-upgrade`, with the same input, result and errors, in its own run slot, called through `backUpBeforeUpgrade(io, upgradeId)` under the platform lock; one operation whose owner names the kind, with the follow limited to `on-demand`, which a busy slot would refuse instead of queueing.
- Choice: The second operation, because a separate slot neither follows nor refuses: AWS queues its job behind a running one (probe 10), and the update gets a backup of the state it upgrades from, listed as "before upgrade <id>". `back-up-database` refuses the `before-upgrade` kind, so no caller can reach the follow by mistake. D5's input, result and error codes stay as they were.
- Cost to reverse: low before PR C lands; afterwards PR C's one call changes.
- Tags: cli, concurrency, interface

### STA-309 · step 4 (review 1) · 2026-12-08 — the failed-backup warning (U5)

- Question: When does the status, and the doctor, warn that a backup failed?
- Alternatives: (a) the newest finished backup, of any kind, failed while the schedule is on, so a later success clears the warning and "Last backup" names the newest finished backup; (b) keep warning about a failing schedule, with the newest job as "Last backup" and the failure on its own line; (c) warn whenever the last scheduled backup failed, as built.
- Choice: (a), the coordinator's pick, because the warning's own advice, `starkeep cloud backup now`, then clears it, and the status agrees with the doctor while backups are off. Plan D6's "the last scheduled job failed" now reads "the newest finished backup failed". BACKUP-002, BACKUP-025 and CLI-060 say so.
- Cost to reverse: low, one condition in `readBackupState`.
- Tags: cli, ui

### STA-309 · step 4 (review 1) · 2026-12-08 — only the operator turns backups off (U3)

- Question: How does a plan without its selection stop reading as "off" when the setup failed half way, such as when IAM propagation refuses the selection right after `--bootstrap`?
- Alternatives: contingency C4's plan tag `starkeep:backups=off` with a retry of the selection's create; a retry alone, which still leaves "off" after a longer outage; a settings record outside the plan, which D3 refused.
- Choice: The tag and the retry, at the coordinator's request. "Off" tags the plan, then deletes the selection; "on" creates the selection, then removes the tag. A plan with neither reads as "not set up" with `starkeep update --platform`, and `ensureBackups` finishes it. The selection's create retries for about 30 seconds on the refusals `retryOnAccessDenied` treats as propagation, plus `InvalidParameterValueException`, with the module's injected wait. The sign-in gains `backup:ListTags` on its own plans and a `BackupsMarkOwnPlanOff` statement, which allows only the key `starkeep:backups`. The worst-case template now measures 50,992 of 51,200 bytes.
- Cost to reverse: medium; the IAM statement needs a bootstrap update to remove, and deployments that turned backups off would read "not set up" without the tag.
- Tags: iam, cli, data

### STA-309 · step 4 (review 1) · 2026-12-08 — the plan-claim reach (U4)

- Question: Can an IAM condition stop `BackupsTagNewPlan` from tagging an untagged plan that the deployment did not create?
- Alternatives: a condition on the request tag and the resource tag, which cannot tell creation from a later tag because both see an untagged plan, and plan ARNs carry only an ID; `aws:CalledVia`, which AWS Backup does not set; moving the plan's creation to the bootstrap stack or an install role.
- Choice: No IAM condition closes it without a design change, so the reach stays, recorded in the plan's reachability pass and in `docs/data-roles-and-permissions.md`, section "The database's backups". Owner question F68 (Provisional) offers the two moves, with option 1, keep the reach, as the recommendation. Nothing was probed on AWS under this step's locks.
- Cost to reverse: by F68's options 2 or 3, a bootstrap or install change.
- Tags: iam, security

### STA-309 · step 6 · 2026-12-08 14:45 — a backup before an upgrade never adopts a leftover run

- Question: What does `backUpBeforeUpgrade` do when its slot still runs a backup before an upgrade that an earlier update started, after that update's process died?
- Alternatives: follow the run and return its backup, as built at review 1, because every call carried the same owner; wait for the run to end, then start a backup of its own; refuse with the slot's busy message until the run ends.
- Choice: Refuse, by an owner that names the upgrade and the calling process. The leftover backup may predate this update's maintenance flag, or belong to another upgrade, so following it breaks R12. The refusal stops the update before any change to stored data, and its message says to wait for the run to end. Waiting first would need a second follow path in `backUpBeforeUpgrade` for a rare crash case. A backup on demand still never meets this slot (U2).
- Cost to reverse: low, one owner string in `backUpBeforeUpgrade`.
- Tags: cli, concurrency, interface

### STA-309 · step 6 · 2026-12-08 15:13 — a busy refusal carries the code BUSY

- Question: How does STA-295's PR C tell a `backUpBeforeUpgrade` call that refused, because an earlier update's run still holds the slot, from a backup that failed?
- Alternatives: no code, as built at review 2, so PR C reads the absence of a code as "busy", which any later codeless error would also match; a code on the slot's refusal only; a code on both refusals in `runCloud`, the busy slot and the lock that another process holds.
- Choice: The code `BUSY` on both refusals, with exit 1 as before. Both mean that nothing started and the same call may succeed once the other operation ends. The `--json` failure result of every cloud command gains the code where it had none; no consumer reads its absence.
- Cost to reverse: low, two arguments in `runCloud` in `packages/cli/src/cloud.ts`.
- Tags: cli, interface

### STA-309 · step 6 · 2026-12-08 15:23 — no further review after Reviewer C

- Question: Does Reviewer C's logic commit 42e078ec (both busy refusals of `runCloud` carry the code `BUSY`, exit 1 unchanged) need a fourth review?
- Alternatives: a fresh reviewer on 42e078ec; close the chain.
- Choice: Close the chain, because the change adds an error code to two existing refusals, changes no control flow or exit code, carries its own tests, and tier 3 runs the busy path's callers at step 7. Reviewer C's open items go to their homes: C1 (whether an update clears the maintenance flag on `BUSY`) to STA-295's PR C, recorded in that feature's state; C2 (the busy message names an admin-web view that slice A does not build) to slice B. Decided by the coordinator.
- Cost to reverse: one short review.

### STA-309 · step 7 · 2026-12-09 11:55 — the rebase keeps main's warning words and fake AWS state changes

- Question: How does the rebase onto main (9946352c) join this branch with #271's uninstall warning, #271's refusing runs and #278's dry-run marks and fake AWS state changes?
- Alternatives: take this branch's side in each conflict; take main's side and drop this branch's additions; keep main's mechanism and add this branch's behaviour to it.
- Choice: Main's mechanism with this branch's behaviour. The uninstall warning keeps #271's words (CLOUD-SETUP-065) and appends "The database's backups are kept until they expire." (CLOUD-SETUP-243). The bootstrap teardown's listing marks the backup role, the admin's backup policy and the backup schedule present, absent or unknown, like every other bootstrap line; the vault counts toward "Nothing to delete" only under `--delete-backups`, because kept backups are not deleted. The fake AWS CLI's `arrivals` gives way to #278's `changes`, with the late backup passed through `data`. #271's refusals of a run that must not follow another now carry `BUSY` too, so every busy refusal of `runCloud` carries the code, as the step-6 decision intended.
- Cost to reverse: low, each is a few lines in `scripts/teardown-bootstrap.sh`, `packages/cli/src/cloud.ts` or the tests.
- Tags: teardown, cli, rebase

### STA-309 · step 7 · 2026-12-09 11:55 — the teardown finds the vault in the list of vaults

- Question: How does `find_backups` tell a missing vault from one it may not read? The preview of sktest's teardown showed that AWS Backup answers `describe-backup-vault` and `list-recovery-points-by-backup-vault` for a vault that does not exist with AccessDeniedException ("Insufficient privileges to perform this action."), even for an administrator, so every teardown of a deployment without a vault failed.
- Alternatives: treat AccessDeniedException as "no vault", which hides a real refusal and may skip kept backups; find the vault by name in `list-backup-vaults`, which returns an empty list for a missing vault.
- Choice: `list-backup-vaults` with a name filter; a failed list stays a recorded failure. The fake AWS CLI now answers reads of a missing vault with AccessDeniedException, as AWS does, and a new test covers a deployment that never had a vault.
- Cost to reverse: low, one lookup in `scripts/teardown-common.sh`.
- Tags: teardown, aws

### STA-309 · step 7 · 2026-12-09 12:20 — a new plan's tag needs the prefix in the request and on the plan

- Question: How does the sign-in's grant to tag a new backup plan pass on AWS? The first tier-3 run on sktest showed `CreateBackupPlan` refused: "not authorized to perform: backup:TagResource on resource: ...:backup-plan:\*". The statement `BackupsTagNewPlan` required `Null: aws:ResourceTag/StackPrefix`, and AWS reads a new plan's request tags as its own while it creates the plan, so the condition never held and no deployment could set backups up with the sign-in.
- Alternatives: drop the `Null` condition, which lets the sign-in tag any plan, another deployment's included; require `StackPrefix=<prefix>` both in the request and on the plan.
- Choice: Both tags, because a probe role on sktest showed that the create passes, a tag of an untagged plan fails, and a tag of another deployment's plan fails (`~/projects/starkeep/coord/evidence-ship-309/probe-plan-tagging.log`). The step-4 decision "the plan-claim reach (U4)" assumed both checks see an untagged plan; AWS shows otherwise, so the reach behind F68 is gone. The worst-case template grows by 3 bytes, to 30 bytes of headroom.
- Cost to reverse: medium, an IAM statement in the bootstrap template, which takes a bootstrap update.
- Tags: iam, security, aws

### STA-309 · step 7 · 2026-12-09 12:53 — F66 stands at option 2 after the spike

- Question: Does the owner's condition on F66 ("only if the email flow is uncomplicated to set up and doesn't require special developer intervention or AWS approvals") hold, given that Slice C first needs STA-340 to make room in the bootstrap template?
- Alternatives: option 2, with STA-340 first; option 1, with BACKUP-030 to BACKUP-032 marked `@suboptimal`.
- Choice: Option 2, because the spike (`~/projects/starkeep/2026-12-09-sta-309-f66-email-alerts-spike.md`) found that SNS email needs no AWS approval or console step and the operator confirms one link, and the owner's condition covers the operator's setup, while STA-340 is ordinary development work. Decided by the coordinator; recorded by the shipper.
- Cost to reverse: Slice C drops, and BACKUP-030 to BACKUP-032 become `@suboptimal` option 1 scenarios.
- Tags: alerts, process
