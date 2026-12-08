# STA-309 decisions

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
