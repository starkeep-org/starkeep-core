# Owner questions: STA-309

## Needs an answer

## Proceeding on a recommendation

## Answered

### F66. How should a cloud operator learn that a backup failed? — STA-309, Provisional (answered)

A scheduled backup runs while nobody watches. A cloud operator may not open Starkeep's cloud views for weeks, and a backup that fails unseen protects nothing. AWS can email a failure through a notification topic, a new kind of AWS resource for the deployment. AWS sends the recipient a confirmation email first, and alerts arrive only after the recipient clicks its link.

- Option 1: Starkeep's own views only. `starkeep cloud backup`, `starkeep doctor` and admin-web's Backups section warn about a failed backup and about no backup for twice the interval.
- Option 2: Option 1, plus an email to the deployment's cloud operator address for every failed backup, after the cloud operator confirms the subscription once. `starkeep cloud backup` shows whether the address awaits confirmation.
- Recommendation: Option 2, because the email reaches a cloud operator who never opens Starkeep's views, and a successful backup sends nothing, so the email stays rare. Option 1 leaves the failure unseen until someone looks.
- Scope: Provisional. Option 1 drops Slice C, which no other slice depends on.

```gherkin
@cloud
Scenario: [BACKUP-030] A cloud operator gets an email when a backup fails
  # Intent: unclear F66
  # Result: no test yet
  Given the cloud operator confirmed the backup alerts for the deployment's cloud operator address
  When a scheduled backup fails
  Then the cloud operator receives an email that names the deployment, the backup's time and the reason
```

```gherkin
@cloud
Scenario: [BACKUP-031] A cloud operator sees that backup alerts await confirmation until the confirmation link is clicked
  # Intent: unclear F66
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
  # Intent: unclear F66
  # Result: no test yet
  Given the cloud operator confirmed the backup alerts
  When a scheduled backup succeeds
  Then the cloud operator receives no email about the backup
```

Answer: Option 2, conditional (owner, 2026-12-09). Owner, verbatim: "Option 2, but only if the email flow is uncomplicated to set up and doesn't require special developer intervention or AWS approvals, otherwise degrade to option 1 with suboptimal. Do a spike for this." The spike (`~/projects/starkeep/2026-12-09-sta-309-f66-email-alerts-spike.md`) found that SNS email needs no AWS approval or console step, and the operator confirms one link, so option 2 stands (coordinator decision, `pipeline/sta-309/decisions.md`, 2026-12-09). Slice C follows the spike's design and waits for STA-340.

### F62. How should a cloud operator get data back from a backup? — STA-309, Provisional (answered)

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

Owner, 2026-12-08, verbatim: "This an important problem. I think we need to come up with a more specific plan to apply the backup before deciding which of these options is best, it's hard to say until we know what would be involved." The restore plan answers this request; this entry replaces the earlier one.

Answer: Option 2 (owner, 2026-12-09). Owner, verbatim: "Option 2." Slice A ships the document; the recover command follows under its own ticket.

### F68. May the cloud operator's sign-in take over a backup plan in the AWS account that names no deployment? — STA-309, Provisional (answered)

Starkeep sets backups up with the cloud operator's own sign-in, which may create a backup plan only when the plan names the deployment. AWS treats that name as a second step, and the permission for the second step cannot tell a new plan from an older plan that names no deployment. The account owner may keep such a plan for other data in the same AWS account. Anyone holding the cloud operator's sign-in could then mark that plan as the deployment's, change its schedule, stop its backups, keep each new backup for as little as one day, send new backups into another vault in the account, or copy them to another region. Backups already taken keep their vault and their expiry, and other deployments' plans stay out of reach.

- Option 1: Keep the permission, and state the reach in the security documentation. Nothing changes for the cloud operator.
- Option 2: Create the backup plan with the bootstrap stack, which runs on the AWS account's own credentials, and take the plan-creating permission away from the sign-in. Every operator runs the bootstrap update again, and changes of the schedule drift from the bootstrap's copy of the plan.
- Option 3: Create the plan through a short-lived install step on its own role, and take the permission away from the sign-in. Installs and updates gain a role and a step.
- Recommendation: Option 1, because Starkeep's cloud operator holds the AWS account, the reach changes, moves or stops future backups but never deletes or moves one already taken, and options 2 and 3 add a bootstrap update or a role for a plan the cloud operator could stop with the account's own credentials anyway.
- Scope: Provisional. Option 2 or 3 moves the plan's creation and changes the bootstrap stack or the install, with a reachability pass of its own.

Step 7 (2026-12-09): the first tier-3 run showed that AWS refused every plan create under this grant, because AWS reads a new plan's request tags as its own while it creates the plan. The grant now needs the deployment's prefix both in the request and on the plan. A probe on sktest showed that the create passes and that the sign-in can no longer tag an untagged plan or another deployment's plan (`~/projects/starkeep/coord/evidence-ship-309/probe-plan-tagging.log`). The reach this question describes no longer exists, so the coordinator may withdraw the question.

Answer: Option 1 (owner, 2026-12-09). Owner, verbatim: "Option 1." The permission stays, and `docs/data-roles-and-permissions.md` states its reach: since step 7 the grant needs the prefix in the request and on the plan, so the sign-in can no longer tag an untagged plan or another deployment's plan.

### F65. What should happen to backups already taken when the cloud operator turns backups off or keeps them for less time? — STA-309, Provisional (answered)

A cloud operator turns backups off or shortens the time kept, often to cut storage cost. Backups already taken are copies of members' records. Each backup gets an expiry when it is taken.

- Option 1: Backups already taken keep their own expiry. The change applies to backups taken from then on, and the output says how many stay and until when.
- Option 2: The change applies to backups already taken too. A shorter time kept deletes the older backups at once, and "off" deletes every backup.
- Recommendation: Option 1, because a settings change never destroys a copy of members' records, and the storage charge still ends within the old time kept. Option 2 turns a routine settings change into a deletion that cannot be undone.
- Scope: Provisional. Option 2 adds a deletion step to the settings change and a confirmation for it.

```gherkin
@cloud
Scenario: [BACKUP-010] A cloud operator who turns backups off or keeps them for less time finds the backups already taken kept until their own expiry
  # Intent: unclear F65
  # Result: no test yet
  Given the deployment holds 30 daily backups, each kept for 30 days
  When the cloud operator runs "starkeep cloud backup set --keep 7"
  Then the output says "Backups already taken keep their expiry."
  And "starkeep cloud backup list" still shows the 30 backups, each with the expiry it had
  When the cloud operator runs "starkeep cloud backup off"
  Then the output says "Backups: off. 30 kept backups expire as scheduled."
  And the backups stay until each one's expiry
```

Answer: Option 1 (owner, 2026-12-08).

### F64. What should the full teardown do with the database's backups? — STA-309, Provisional (answered)

`scripts/teardown-bootstrap.sh` removes everything the install created, and with `--force` it deletes even a protected database (CLOUD-SETUP-133). After that, the backups are the last copy of members' records. A teardown is also one of the mistakes backups protect against. Kept backups still cost storage, but each one expires on its own after its time kept, so the charge ends at the last expiry.

- Option 1: The teardown removes the schedule and the backup role, keeps the backups unless the cloud operator passes `--delete-backups`, and says how many it kept, when the last one expires and the command that deletes them sooner. A rerun with `--delete-backups` deletes them even after the stack is gone.
- Option 2: The backups follow the database. `--force`, which deletes a protected database, deletes the backups too.
- Option 3: The teardown always deletes the backups with the rest.
- Recommendation: Option 1, because a cloud operator who tears down by mistake, or tears down to rebuild, keeps a copy of members' records, and the kept backups stop costing on their own. Option 2 ties the last copy to the flag that already deletes the database, so one flag destroys both.
- Scope: Provisional. Each option changes the teardown script and its tests; no stored data or contract depends on the answer.

```gherkin
@cloud
Scenario: [CLOUD-SETUP-245] A cloud operator who tears down everything keeps the database's backups until they expire, and is told how to delete them sooner
  # Intent: unclear F64
  # Result: no test yet
  Given the deployment holds 30 backups, and the newest expires on 2027-01-07
  When the cloud operator runs "scripts/teardown-bootstrap.sh" without "--delete-backups" and confirms
  Then the teardown removes the backup schedule and the backup role with the rest of the bootstrap layer
  And the output says "Kept 30 backups of the database. The last expires on 2027-01-07."
  And the output names "scripts/teardown-bootstrap.sh --delete-backups --prefix <prefix> --region <region>" to delete them sooner
  And a dry run lists the 30 backups as kept and deletes nothing
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-246] A cloud operator who tears down everything with --delete-backups finds no backup left
  # Intent: unclear F64
  # Result: no test yet
  Given the deployment holds 30 backups
  When the cloud operator runs "scripts/teardown-bootstrap.sh --delete-backups" and confirms
  Then the cloud operator finds no backup of the deployment's database and no backup vault in the account
  And a dry run with "--delete-backups" lists the 30 backups as deleted and deletes nothing
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-247] A cloud operator deletes kept backups by running the teardown again after the deployment is gone
  # Intent: unclear F64
  # Result: no test yet
  Given an earlier teardown removed the deployment and kept its backups
  When the cloud operator runs "scripts/teardown-bootstrap.sh --delete-backups" with the same prefix and region
  Then the cloud operator finds the kept backups and their vault deleted
  And the teardown succeeds
```

Answer: Option 1 (owner, 2026-12-08). Owner, verbatim: "This seems somewhat immaterial given that the more valuable S3 files would be destroyed, but I have no objection to Option 1".

### F63. Should an upgrade that changes stored data take a backup when scheduled backups are off? — STA-309, Provisional (answered)

STA-295's update takes a backup before an upgrade that rewrites stored data (F50). A cloud operator may have turned scheduled backups off, often to save storage. The upgrade's risk comes from Starkeep's own change, not from the cloud operator's use.

- Option 1: The update takes the backup anyway and says so. The backup keeps the saved time kept, 30 days by default.
- Option 2: The update asks "Backups are off. Back up first? [Y/n]", and `--yes` takes the backup.
- Option 3: The update takes no backup and says "Backups are off. No backup taken."
- Recommendation: Option 1, because the upgrade is the riskiest moment for members' records and a wrong rewrite would otherwise leave no copy, and one backup's storage ends at its expiry. Option 2 adds a second question to an update that already asks one (CLOUD-SETUP-213), and an operator who answers in a hurry loses the copy.
- Scope: Provisional. Each option changes one step of STA-295's PR C; this feature's on-demand backup works the same either way.

```gherkin
@cloud
Scenario: [CLOUD-SETUP-252] A cloud operator whose scheduled backups are off still gets a backup before an upgrade that changes stored data
  # Intent: unclear F63
  # Result: no test yet
  # Note: STA-295's PR C builds the update's upgrade; its tests decide this scenario.
  Given the cloud operator turned scheduled backups off
  And the checkout holds an upgrade that renames or moves stored data, and the cloud's database lacks it
  When the cloud operator runs "starkeep update --platform" and answers yes
  Then the output says "Backups are off. Backing up before the upgrade."
  And "starkeep cloud backup list" shows the backup with the kind "before upgrade <upgrade>"
  And scheduled backups stay off
```

Answer: Option 2 (owner, 2026-12-08). Owner, verbatim: "Option 2, I don't think we should force users to have something they don't want. Backups are on by default and the default answer to the prompt is Yes, so the user has to make two deliberate choices to avoid the backup, we shouldn't override that." The update asks "Backups are off. Back up first? [Y/n]" with Yes as the default, and `--yes` takes the backup. CLOUD-SETUP-252 changes to match; STA-295's PR C builds the step.

### F67. Which release should carry STA-309's slice A, which needs a bootstrap update? — STA-309, Merge-safe (answered)

Slice A adds a backup role and a managed policy to the bootstrap stack, because no Starkeep identity can call AWS Backup today (plan section "D2"). Each operator then runs `starkeep update --platform --bootstrap` once; without it, backups show "not set up" and nothing else breaks. Core #271 (STA-148, the cost source) already adds a bootstrap grant and needs the same update. STA-295 planned release 1 without a bootstrap update, and its release 2 (PR C) needs this feature's backup on demand.

- Option 1: Ship slice A in the same release as #271. Operators update the bootstrap once for both. If that release is STA-295's release 1, release 1 needs a bootstrap update after all.
- Option 2: Ship slice A with STA-295's release 2. Release 2 then needs a bootstrap update, and members get scheduled backups only from release 2 on.
- Option 3: Ship slice A in its own release as soon as it merges. Backups arrive earliest, at the cost of one more bootstrap update for operators.
- Recommendation: Option 1, because #271 already forces one bootstrap update, and slice A adds nothing more for the operator to do in that release.
- Scope: Merge-safe. The code is the same under every option; the answer sets the release grouping.

Answer: Option 1 (owner, 2026-12-08). Slice A ships in the same release as #271, so operators update the bootstrap once for both.
