# Backups

This file specifies how a cloud operator keeps backups of the cloud database: the schedule, backups on demand, the list of kept backups, the warnings about a failed or missing backup, and the way back to data from a backup. The cloud operator works with the `starkeep cloud backup` commands, admin-web's Backups section and the AWS console. Each command and each action in the Backups section needs only the sign-in with cloud operator rights. The backups cover the cloud database only, never the file bucket or a computer's data.

Related files:

- [cloud-setup.md](cloud-setup.md): the default schedule that an install and a platform update set up, the backup before an upgrade that changes stored data, what each uninstall and teardown does with the backups, and what the sign-in's AWS credentials may do with backups.
- [command-line.md](command-line.md): the backups line of `starkeep doctor`, and the conventions every command shares, such as `--json` and the exit codes.
- [cloud-runtime.md](cloud-runtime.md): the Costs section, which lists AWS Backup's charges under the product code "AWSBackup".

## Seeing the backups from the terminal

`starkeep cloud backup` reads the backups and changes nothing. Times show in the terminal's local time zone, with the zone named.

```gherkin
@cloud
Scenario: [BACKUP-001] A cloud operator sees the backup schedule, the last backup, and the kept backups in the terminal
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-backup.test.ts › "starkeep cloud backup > shows the settings, the last backup and the kept backups, and changes nothing (BACKUP-001)"
  # Test: packages/admin-installer/__tests__/backups.test.ts › "readBackupState > reads the settings, the last backup and the kept backups (BACKUP-001)"
  # Result: passing since 2026-12-09 (unit, ee063cf8)
  Given the cloud backs up daily and keeps each backup for 30 days
  And the cloud holds 30 backups, and the newest succeeded
  When the cloud operator runs "starkeep cloud backup"
  Then the output says "Backups: daily, kept 30 days."
  And the output names the last backup's time and says it succeeded
  And the output says "Kept: 30 backups" with the oldest and the newest backup's time
  And the command changes nothing and exits with status 0
```

```gherkin
@cloud
Scenario: [BACKUP-002] A cloud operator whose last backup failed sees the reason and the command that backs up now, until a backup succeeds
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-backup.test.ts › "starkeep cloud backup > says the last backup failed, with AWS's reason and the command, until a later backup succeeds (BACKUP-002)"
  # Test: packages/admin-installer/__tests__/backups.test.ts › "readBackupState > warns when the last backup failed, with AWS's reason (BACKUP-002)"
  # Test: packages/admin-installer/__tests__/backups.test.ts › "readBackupState > clears the warning once a later backup succeeds, of any kind, and names that backup as the last (BACKUP-002)"
  # Result: passing since 2026-12-09 (unit, ee063cf8)
  # Note: Backups turned off give no such warning (BACKUP-003).
  Given the cloud backs up daily
  And the cloud's last backup failed
  When the cloud operator runs "starkeep cloud backup"
  Then the output says "Last backup: <time>, failed: <reason>."
  And the output says "Run `starkeep cloud backup now` to back up now."
  When the cloud operator runs "starkeep cloud backup now" and the backup succeeds
  Then "starkeep cloud backup" says "Last backup: <time>, succeeded." for that backup
  And the output gives no warning
```

```gherkin
@cloud
Scenario: [BACKUP-003] A cloud operator whose backups have not succeeded for twice the interval is warned
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-backup.test.ts › "starkeep cloud backup > warns when no backup succeeded for twice the interval, and not while off (BACKUP-003)"
  # Test: packages/admin-installer/__tests__/backups.test.ts › "readBackupState > warns when no backup succeeded for twice the interval, and not while off (BACKUP-003)"
  # Result: passing since 2026-12-09 (unit, ee063cf8)
  Given the cloud backs up daily
  And the newest successful backup is more than two days old
  When the cloud operator runs "starkeep cloud backup"
  Then the output says "No backup has succeeded since <time>."
  When the cloud operator turned backups off instead
  Then the output gives no such warning
```

```gherkin
@cloud
Scenario: [BACKUP-004] A cloud operator whose cloud has no backups set up yet is told the command that sets them up
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-backup.test.ts › "starkeep cloud backup > says backups are not set up with the update command, and exits 0 (BACKUP-004)"
  # Test: packages/admin-installer/__tests__/backups.test.ts › "readBackupState > names the update command when backups are not set up (BACKUP-004)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "applyPlatform: the database's backups (STA-309) > succeeds without the bootstrap's backup grants, and names the update that sets backups up (BACKUP-004)"
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp: backups (STA-309) > says backups are not set up, with the bootstrap update, and still succeeds on an older bootstrap (BACKUP-004)"
  # Test: packages/admin-installer/__tests__/backups.test.ts › "readBackupState > reads a plan without its selection and without the operator's off mark as not set up"
  # Test: packages/admin-installer/__tests__/backups.test.ts › "ensureBackups > finishes a setup that stopped between the plan and the selection, and says it set backups up"
  # Result: passing since 2026-12-09 (unit, ee063cf8)
  # Note: Only the cloud operator's own "starkeep cloud backup off" makes the status say "off".
  Given the cloud runs a commit from before database backups existed, or its update left out the part that sets backups up, or stopped before it finished
  When the cloud operator runs "starkeep cloud backup"
  Then the output says "Backups: not set up. Run `<command>` to set them up." with the update command that sets them up
  And the command exits with status 0
  When the cloud operator runs that command
  Then "starkeep cloud backup" shows the backups as set up
```

```gherkin
@cloud
Scenario: [BACKUP-018] A cloud operator lists every kept backup with its kind and expiry, and finds the restore steps
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-backup.test.ts › "starkeep cloud backup list (BACKUP-018) > lists every kept backup newest first, with its time, kind, expiry and ID, then the restore steps"
  # Test: packages/admin-installer/__tests__/backups.test.ts › "readBackupState > reads each backup's kind, with a tag read only for backups the schedule did not take (BACKUP-018)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > backs up the cloud database on demand, and lists the backup with its kind and expiry (BACKUP-005, BACKUP-018)"
  # Result: passing since 2026-12-09 (unit, a2335bbc)
  Given the cloud holds scheduled backups, a backup on demand, and a backup taken before an upgrade
  When the cloud operator runs "starkeep cloud backup list"
  Then the output lists every kept backup, newest first, with its time, its kind, its expiry, and its ID
  And the kinds read "scheduled", "on demand", and "before upgrade <upgrade>"
  And the output ends with the path of the document that gives the restore steps
```

## Backing up on demand

```gherkin
@cloud
Scenario: [BACKUP-005] A cloud operator backs up the cloud database on demand and waits for it to finish
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-backup.test.ts › "starkeep cloud backup now > backs up with the progress and says when the backup is kept until (BACKUP-005)"
  # Test: packages/admin-installer/__tests__/operations/backups.test.ts › "back-up-database > backs up the cluster the config names, and returns the backup's id, time and expiry (BACKUP-005)"
  # Test: packages/admin-installer/__tests__/backups.test.ts › "backUpCloudDatabase > starts a backup with the saved time kept, waits for it, and returns its id, time and expiry (BACKUP-005)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > backs up the cloud database on demand, and lists the backup with its kind and expiry (BACKUP-005, BACKUP-018)"
  # Result: passing since 2026-12-09 (unit, a2335bbc)
  Given the cloud keeps each backup for 30 days
  When the cloud operator runs "starkeep cloud backup now"
  Then the output says "Backing up the cloud database." and shows the backup's progress
  And the output says "Backup taken at <time>, kept until <date>." once the backup finishes, 30 days after it was taken
  And "starkeep cloud backup list" shows the backup with the kind "on demand"
  And the command exits with status 0
```

```gherkin
@cloud
Scenario: [BACKUP-006] A cloud operator whose backup on demand fails sees the reason and a failing exit status
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-backup.test.ts › "starkeep cloud backup now > says why a backup failed and exits 1 (BACKUP-006)"
  # Test: packages/admin-installer/__tests__/operations/backups.test.ts › "back-up-database > fails with AWS's reason (BACKUP-006)"
  # Result: passing since 2026-12-09 (unit, ee063cf8)
  Given AWS refuses or fails the backup
  When the cloud operator runs "starkeep cloud backup now"
  Then the output says "Backup failed: <reason>."
  And the command exits with status 1
```

```gherkin
@cloud
Scenario: [BACKUP-007] A cloud operator who backs up while another backup runs gets a backup of their own after the running one
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-backup.test.ts › "starkeep cloud backup now > waits for a running backup, then takes its own (BACKUP-007)"
  # Test: packages/admin-installer/__tests__/backups.test.ts › "backUpCloudDatabase > says it waits for a running backup, then takes its own (BACKUP-007)"
  # Result: passing since 2026-12-09 (unit, ee063cf8)
  # Coverage: partial. No test lists both backups afterwards.
  Given a scheduled backup is running
  When the cloud operator runs "starkeep cloud backup now"
  Then the output says "Waiting for the running backup to finish."
  And the command then takes its own backup and says "Backup taken at <time>, kept until <date>."
  And "starkeep cloud backup list" shows both backups
```

```gherkin
@cloud
Scenario: [BACKUP-008] A cloud operator whose terminal closes during a backup finds the backup still running, then finished
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-backup.test.ts › "starkeep cloud backup > shows a backup still running after its terminal closed (BACKUP-008)"
  # Test: packages/admin-installer/__tests__/backups.test.ts › "readBackupState > shows a running backup from AWS alone, with no state on this computer (BACKUP-008)"
  # Result: passing since 2026-12-09 (unit, ee063cf8)
  # Coverage: partial. No test lists the backup once it finishes.
  Given the cloud operator ran "starkeep cloud backup now"
  When the terminal closes before the backup finishes
  And the cloud operator runs "starkeep cloud backup" in a new terminal
  Then the output says "Running: backup started at <time>."
  And once the backup finishes, "starkeep cloud backup list" shows it with the kind "on demand"
```

```gherkin
@cloud
Scenario: [BACKUP-014] A cloud operator backs up on demand while scheduled backups are off
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-backup.test.ts › "starkeep cloud backup now > keeps the saved time kept while backups are off, and leaves them off (BACKUP-014)"
  # Test: packages/admin-installer/__tests__/backups.test.ts › "backUpCloudDatabase > keeps the saved time kept while the schedule is off (BACKUP-014, R7)"
  # Result: passing since 2026-12-09 (unit, ee063cf8)
  Given the cloud operator turned backups off after keeping them for 14 days
  When the cloud operator runs "starkeep cloud backup now"
  Then the output says "Backup taken at <time>, kept until <date>." with a date 14 days after the backup
  And "starkeep cloud backup" still shows "Backups: off."
```

## Changing the schedule from the terminal

```gherkin
@cloud
Scenario: [BACKUP-009] A cloud operator changes how often the cloud backs up and how long each backup stays
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-backup.test.ts › "starkeep cloud backup set, off and on > changes the frequency and the time kept, and either alone keeps the other (BACKUP-009)"
  # Test: packages/admin-installer/__tests__/backups.test.ts › "changing the schedule > changes the frequency and the time kept, and either alone keeps the other (BACKUP-009)"
  # Result: passing since 2026-12-09 (unit, ee063cf8)
  # Note: The frequencies are hourly, twice-daily, daily, weekly, and monthly. Either flag alone changes only its own setting.
  Given the cloud backs up daily and keeps each backup for 30 days
  When the cloud operator runs "starkeep cloud backup set --frequency weekly --keep 90"
  Then the output says "Backups: weekly, kept 90 days."
  And from then on, the cloud backs up once a week and keeps each new backup for 90 days
  When the cloud operator runs "starkeep cloud backup set --keep 60"
  Then the output says "Backups: weekly, kept 60 days."
```

```gherkin
@cloud
Scenario: [BACKUP-010] A cloud operator who turns backups off or keeps them for less time finds the backups already taken kept until their own expiry
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-backup.test.ts › "starkeep cloud backup set, off and on > says backups already taken keep their expiry, and deletes none (BACKUP-010)"
  # Test: packages/admin-installer/__tests__/backups.test.ts › "changing the schedule > turns scheduled backups off by marking the plan off, then deleting the selection only, and deletes no backup (BACKUP-010, BACKUP-012)"
  # Result: passing since 2026-12-09 (unit, ee063cf8)
  # Note: The owner's answer to F65 (2026-12-08): a settings change never deletes a backup already taken; each one keeps its own expiry.
  Given the deployment holds 30 daily backups, each kept for 30 days
  When the cloud operator runs "starkeep cloud backup set --keep 7"
  Then the output says "Backups already taken keep their expiry."
  And "starkeep cloud backup list" still shows the 30 backups, each with the expiry it had
  When the cloud operator runs "starkeep cloud backup off"
  Then the output says "Backups: off. 30 kept backups expire as scheduled."
  And the backups stay until each one's expiry
```

```gherkin
@cloud
Scenario Outline: [BACKUP-011] A cloud operator who gives a schedule the cloud cannot keep is told the limit, and nothing changes
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-backup.test.ts › "starkeep cloud backup set, off and on > refuses a schedule the cloud cannot keep with the limit, exits 2, and changes nothing (BACKUP-011)"
  # Test: packages/admin-installer/__tests__/backups.test.ts › "changing the schedule > refuses a time kept shorter than the interval, and changes nothing (BACKUP-011)"
  # Result: passing since 2026-12-09 (unit, ee063cf8)
  Given the cloud backs up daily and keeps each backup for 30 days
  When the cloud operator runs "starkeep cloud backup set <flags>"
  Then the output says "<message>"
  And the command exits with status 2
  And "starkeep cloud backup" still shows "Backups: daily, kept 30 days."

  Examples:
    | flags                           | message                                                                  |
    | --frequency fortnightly         | Frequency must be hourly, twice-daily, daily, weekly, or monthly.        |
    | --keep 0                        | Keep must be 1 to 3650 days.                                             |
    | --keep 4000                     | Keep must be 1 to 3650 days.                                             |
    | --frequency weekly --keep 3     | Keep backups at least 7 days for weekly backups.                         |
    | --frequency monthly --keep 30   | Keep backups at least 31 days for monthly backups.                       |
```

```gherkin
@cloud
Scenario: [BACKUP-012] A cloud operator who turns backups off gets no more scheduled backups
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-backup.test.ts › "starkeep cloud backup set, off and on > turns scheduled backups off without asking (BACKUP-012)"
  # Test: packages/admin-installer/__tests__/backups.test.ts › "changing the schedule > turns scheduled backups off by marking the plan off, then deleting the selection only, and deletes no backup (BACKUP-010, BACKUP-012)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > turns scheduled backups off and on, and may not untag the plan's prefix (BACKUP-012, BACKUP-013)"
  # Result: passing since 2026-12-09 (unit, a2335bbc)
  # Note: Typing the command is the confirmation, so the command asks nothing. Admin-web asks first (BACKUP-024).
  Given the cloud backs up daily
  When the cloud operator runs "starkeep cloud backup off"
  Then the output starts with "Backups: off."
  And the cloud takes no scheduled backup from then on
  And "starkeep cloud backup" shows "Backups: off."
```

```gherkin
@cloud
Scenario: [BACKUP-013] A cloud operator who turns backups on again gets the schedule saved before they were turned off
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-backup.test.ts › "starkeep cloud backup set, off and on > turns them on again with the saved schedule (BACKUP-013)"
  # Test: packages/admin-installer/__tests__/backups.test.ts › "changing the schedule > turns scheduled backups on again with the saved settings (BACKUP-013)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > turns scheduled backups off and on, and may not untag the plan's prefix (BACKUP-012, BACKUP-013)"
  # Result: passing since 2026-12-09 (unit, a2335bbc)
  Given the cloud backed up weekly with each backup kept for 90 days, and the cloud operator turned backups off
  When the cloud operator runs "starkeep cloud backup on"
  Then the output says "Backups: weekly, kept 90 days."
  And the cloud takes scheduled backups again
```

## Getting data back from a backup

A restore always creates a new database. The cloud keeps running on its own database.

```gherkin
@cloud
Scenario: [BACKUP-017] A cloud operator restores a backup into a new database and reads its rows, while the cloud keeps running
  # Intent: confirmed
  # Result: no test yet
  # Note: No automated test. On 2026-12-09 the shipper followed `docs/restoring-a-backup.md` with the CLI on sktest, restored an on-demand backup into a new cluster, read its rows and deleted it (`~/projects/starkeep/coord/evidence-ship-309/restore-run.log`); the run corrected the document's metadata, role and delete steps.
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
  # Intent: confirmed
  # Result: no test yet
  # Note: The owner's answer to F62 (2026-12-09): option 2. STA-339 builds the recover command after slice A, which ships the restore document.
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
  # Intent: confirmed
  # Result: no test yet
  # Note: STA-339 builds the recover command (F62, option 2).
  Given a backup holds 200 photos and 3 documents that a member deleted since the backup
  When the cloud operator runs "starkeep cloud backup recover <backup> --member <email> --deleted" and declines
  Then the output lists "200 photos" and "3 documents" with the dates of their deletion
  And the member's library does not change
```

## Backups in admin-web

Admin-web's Backups section shows the facts of `starkeep cloud backup` and offers its actions, in the same words where both show text.

```gherkin
@cloud
Scenario: [BACKUP-020] A cloud operator sees the schedule, the last backup, and the kept backups in admin-web's Backups section
  # Intent: confirmed
  # Result: no test yet
  Given the cloud operator is signed in to admin-web with cloud operator rights
  And the cloud backs up daily, keeps each backup for 30 days, and holds 30 backups
  When the cloud operator opens the dashboard's Backups section
  Then the section shows "Schedule" as "Daily", "Kept" as "30 days", "Last backup" with its time, and "Backups" as 30
  And the section offers "Back up now", "Change", and "Turn off"
```

```gherkin
@cloud
Scenario: [BACKUP-021] A cloud operator backs up from admin-web and sees the new backup, even across a page reload
  # Intent: confirmed
  # Result: no test yet
  Given the cloud operator is signed in to admin-web with cloud operator rights
  When the cloud operator presses "Back up now"
  Then the button reads "Backing up…" and cannot be pressed again
  And a reload of the page still shows "Backing up…" while the backup runs
  And once the backup finishes, "Last backup" shows its time
```

```gherkin
@cloud
Scenario: [BACKUP-022] A cloud operator whose backup from admin-web fails sees the reason
  # Intent: confirmed
  # Result: no test yet
  Given the cloud operator is signed in to admin-web with cloud operator rights
  And AWS refuses or fails the backup
  When the cloud operator presses "Back up now"
  Then the section shows "Backup failed: <reason>."
  And "Back up now" can be pressed again
```

```gherkin
@cloud
Scenario: [BACKUP-023] A cloud operator changes the schedule in admin-web, and a schedule the cloud cannot keep is refused
  # Intent: confirmed
  # Result: no test yet
  Given the cloud operator is signed in to admin-web with cloud operator rights
  When the cloud operator presses "Change"
  Then a dialog offers "Frequency" with "Hourly", "Twice daily", "Daily", "Weekly", and "Monthly", and "Keep (days)"
  When the cloud operator picks "Weekly", enters 90, and presses "Save"
  Then the section shows "Schedule" as "Weekly" and "Kept" as "90 days"
  When the cloud operator instead picks "Weekly" and enters 3
  Then the dialog says "Keep backups at least 7 days for weekly backups." and "Save" saves nothing
```

```gherkin
@cloud
Scenario: [BACKUP-024] A cloud operator confirms before turning backups off in admin-web, and can turn them on again
  # Intent: confirmed
  # Result: no test yet
  Given the cloud operator is signed in to admin-web with cloud operator rights
  When the cloud operator presses "Turn off"
  Then a dialog asks "Turn off backups?" with "Turn off" and "Cancel"
  When the cloud operator presses "Cancel"
  Then the schedule stays as it was
  When the cloud operator presses "Turn off" in the dialog
  Then the section shows "Schedule" as "Off" and offers "Turn on"
  When the cloud operator presses "Turn on"
  Then the section shows the schedule saved before backups were turned off
```

```gherkin
@cloud
Scenario: [BACKUP-025] A cloud operator sees in admin-web that the last backup failed or that no backup succeeded for twice the interval
  # Intent: confirmed
  # Result: no test yet
  Given the cloud operator is signed in to admin-web with cloud operator rights
  When the cloud's last backup failed while backups are on
  Then the Backups section shows "Last backup: <time>, failed: <reason>." as an error
  When instead no backup has succeeded for twice the interval while backups are on
  Then the Backups section shows "No backup has succeeded since <time>." as an error
```

```gherkin
@cloud
Scenario: [BACKUP-026] A cloud operator whose cloud has no backups set up yet sees "Not set up" in admin-web
  # Intent: confirmed
  # Result: no test yet
  Given the cloud operator is signed in to admin-web with cloud operator rights
  And the cloud runs a commit from before database backups existed
  When the cloud operator opens the dashboard's Backups section
  Then the section shows "Not set up" and offers no action
```

```gherkin
@cloud
Scenario: [BACKUP-027] A cloud operator without a sign-in reads "Sign in to view backups."
  # Intent: confirmed
  # Result: no test yet
  Given admin-web holds no sign-in with cloud operator rights
  When the cloud operator opens the dashboard's Backups section
  Then the section says "Sign in to view backups." and offers no action
```

## Alerts about failed backups

```gherkin
@cloud
Scenario: [BACKUP-030] A cloud operator gets an email when a backup fails
  # Intent: confirmed
  # Result: no test yet
  Given the cloud operator confirmed the backup alerts for the deployment's cloud operator address
  When a scheduled backup fails
  Then the cloud operator receives an email that names the deployment, the backup's time and the reason
```

```gherkin
@cloud
Scenario: [BACKUP-031] A cloud operator sees that backup alerts await confirmation until the confirmation link is clicked
  # Intent: confirmed
  # Result: no test yet
  Given the cloud operator has not clicked the link in AWS's confirmation email
  When the cloud operator runs "starkeep cloud backup"
  Then the output says "Alerts: <address>, awaiting confirmation. Click the link in AWS's email."
  When the cloud operator clicks the link and runs "starkeep cloud backup" again
  Then the output says "Alerts: <address>"
```

```gherkin
@cloud
Scenario: [BACKUP-032] A cloud operator gets no email for a backup that succeeds
  # Intent: confirmed
  # Result: no test yet
  Given the cloud operator confirmed the backup alerts
  When a scheduled backup succeeds
  Then the cloud operator receives no email about the backup
```
