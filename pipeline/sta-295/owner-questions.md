# STA-295 owner questions

## Needs an answer

## Proceeding on a recommendation

### F56. What should the cloud's upgrade do when two apps' tables would get one name? — STA-295, PR D step 4, Merge-safe

Problem: An operator whose cloud holds an app with a double hyphen in its ID, such as "planner--daily", and a second app whose table holds a double underscore cannot give both tables their new names. The same happens to a table whose new name passes the database's 63 characters. The platform keeps tables of its own for every app, so any app whose ID is longer than 36 characters stops the upgrade too. No app of the Starkeep repositories has such a name.

Release 2 moves every app's tables into one place and names each `<app>__<table>`. An install refuses such names before any change (R54), but an app installed before release 2 can already hold them.

Repository question: Q67 in `scenarios/questions.md`.

- Option 1: The update says which name two tables would share, changes nothing, and the cloud keeps running release 1. The operator deletes one app's data with release 1's checkout, or the app's developer renames the table.
- Option 2: The upgrade gives such a table a shortened name with a suffix, and the platform keeps a list of these names. Every read and write of an app's table then looks its name up, and the list becomes one more thing that can be wrong.
- Recommendation: Option 1, because no known app meets the case, and option 2 adds a lookup to every app's data path for it.
- Scope: Merge-safe. Option 2 is a later addition that changes no stored name that option 1 wrote.

```gherkin
Scenario: [MIGRATE-035] A cloud operator whose cloud apps hold tables that would meet in one place is told so before any change
  # Intent: unclear Q67
  # Result: no test yet
  # Note: Two app IDs meet only when one holds a double hyphen, such as "planner--daily", and the other app's table holds a double underscore.
  Given the cloud holds an app "planner" with the table "daily__notes" and an app "planner--daily" with the table "notes"
  When the cloud operator runs "starkeep update --platform"
  Then the output says "Upgrade 0003_app_data cannot run: it would give two tables the name planner__daily__notes. Nothing was changed."
  And every cloud app keeps working
  And the command exits with status 1
```

Answer:

## Answered

### F55. Must an update stop at once when a second computer takes the same cloud upgrade over? — STA-295, step 6, Provisional

Problem: An operator starts `starkeep update` on one computer, believes that it died, and starts the update again on a second computer. When the first update still runs, both go on until the first one reaches its end and stops there.

The guide says "Run the update on one computer at a time." On one computer, a lock already refuses the second update. The third review traced the case in the code and found no loss of a member's data, because each copy and each step of the upgrade can safely run twice. Four smaller harms remain: one update can stop with a database error or a refused file copy, the second update's backup can hold a database that the first one already changed, and members can meet "upgrading" for some seconds more. The first update's backup is sound. No run has shown the case.

- Option 1: Release 2 keeps the code. The operator runs one of the two updates again when it stops with an error. The check below can follow in a ticket of its own.
- Option 2: Release 2 waits for a check before each step and before the first change of the database. The update that lost the cloud then stops within seconds. The check changes the upgrade's code once more, so the code needs another review and another cloud run.
- Recommendation: Option 1, because the case needs two computers and a mistaken restart, loses no data, and ends with one more run of the update. Each change of this code so far brought new findings.
- Scope: Provisional. Option 2 adds one read of the hold to the steps of `applyPlatform` (`packages/cli/src/commands/platform.ts`) and one input to the install.

Answer: Option 1 (owner, 2026-12-12).

### F54. May an upgrade go on without a backup when AWS refuses the backup of a cloud that is already down? — STA-295, step 5, Provisional

Problem: A cloud operator's update stops after it took the cloud out of service, and an account policy refuses every backup. Each later update tries the backup first, fails, and leaves the cloud down. Members' cloud apps then answer no requests until somebody changes the policy.

The cloud cannot simply return to service, because its apps may already point at files that only the finished upgrade provides. A cloud that can still return does so after a failed backup, and its update asks nothing new.

- Option 1: At a terminal, the update asks "Continue without a backup?", with no as the default. With `--yes` or without a terminal, the update never continues without a backup and says what to do. After a yes, a failed upgrade has no copy of the old database from after the cloud went down.
- Option 2: The update never continues without a backup, and the guide names the account policy. An operator who cannot change the policy has no cloud.
- Recommendation: Option 1, because a person decides each time, and option 2 can leave members without a cloud for good.
- Scope: Provisional. The code holds option 1. Option 2 removes one question from `backUpHeldCloud` (`packages/cli/src/commands/cloud-upgrade.ts`) and the scenarios CLOUD-SETUP-235 to CLOUD-SETUP-237 in `scenarios/cloud-setup.md`.

Answer: Option 1 (owner, 2026-12-12).

### F53. Should the cleanup keep an old file whose record sits in the Trash and whose copy is gone? — STA-295, step 5, Provisional

Problem: A member deletes a photo, then restores it from the Trash after the cloud operator ran `starkeep update --cleanup`. If the photo's copy under `common-data/` had gone missing, the cleanup has deleted the last copy under `shared/`, and the restored photo opens no file. A member has 30 days by default to restore.

A deletion in the cloud only marks the record, and no part of Starkeep deletes the cloud's file. Only an app that calls the file route itself can do so. No run has shown a missing copy, so the problem is a hypothesis. The cleanup's question names how many files it deletes without a copy.

- Option 1: The cleanup copies every old file that any record names, in the Trash or live. A file that an app deleted on purpose stays in the bucket, as every file in the Trash does today.
- Option 2: The cleanup deletes such a file. The file can be recovered from the bucket's hidden versions for 30 days, with AWS credentials.
- Recommendation: Option 1, because a spare copy costs some storage, and a wrong deletion costs a member's photo.
- Scope: Provisional. The code holds option 1. Option 2 adds one condition to `commonDataKeysInUse` (`packages/admin-installer/src/old-layout-records.ts`) and changes one scenario, SHARED-219 in `scenarios/common-data.md`. A cleanup that already ran cannot be undone after 30 days.

Answer: Option 1 (owner, 2026-12-12).

### F52. Should the cleanup free the cloud storage that the old files take? — STA-295, Provisional

Problem: After `starkeep update --cleanup`, the cloud operator would still pay for a second copy of every file, and the question "Delete them? This cannot be undone." would not be true.

The files bucket of a real deployment keeps every earlier version of a file, so that a delete or an overwrite can be recovered. A plain delete hides each file under `shared/` and keeps its content, and nothing ever removes that content. This comes from reading `cloud-data-server-program.ts`; no run shows it, because a test stack's bucket keeps no versions.

- Option 1: The cleanup hides the files and says so. The operator pays for two copies of the library until somebody deletes the versions in the AWS console. The code stays as planned.
- Option 2: The cleanup deletes every version at once. The cloud data server's permission boundary gains the right to delete versions of any member's file, which a test refuses today on purpose, and a mistake in the cleanup has no way back.
- Option 3: A lifecycle rule removes the hidden versions under `shared/` after 30 days. S3 does the deleting, so no role gains a right, and the operator can still recover a file for 30 days. The rule also removes the hidden versions of files that members deleted before the upgrade, which the bucket keeps without a limit today. The question becomes "Delete them? They can be recovered for 30 days."
- Recommendation: Option 3, because it frees the storage, as option 2 does, without a right to delete versions.
- Scope: Provisional. A different answer changes one lifecycle rule and one line of the cleanup's output. C-10 builds the recommendation.

Answer: Option 3 (owner, 2026-12-11).

### F51. Should the cloud's maintenance flag live in a table of the cloud database? — STA-295, Provisional

During an upgrade that changes stored data, the cloud answers every request except its health checks with 503 "upgrading" (R27). The flag needs a place that the update can write and the cloud data server can read. A new database table is an architecture question.

- Option 1: A one-row table `platform.maintenance`, which the update writes through the installer's connection and the cloud data server reads with the ledger, cached for 10 seconds. No permission changes, so release 1 needs no bootstrap update.
- Option 2: An SSM parameter. The update and the cloud data server need new permissions on a new path, which changes the bootstrap stack in release 1.
- Recommendation: Option 1, because release 1 then needs no bootstrap update, as the owner decided, and the read joins a query the cloud data server already makes.
- Scope: Provisional. PR A builds option 1. Option 2 adds a bootstrap change and a second read path.

Answer: Option 1 (owner, 2026-12-08).

### F50. Should the cloud update take an AWS Backup of the database before an upgrade that changes stored data? — STA-295, Provisional

The step-3 probe showed that AWS Backup takes on-demand backups of a DSQL cluster (3.6 minutes for a small one) and restores only into a new cluster. Release 2's upgrade rewrites every stored key in place, and the cloud keeps the `shared/` files but not the old rows. The account holds no backup vault or backup role today.

- Option 1: The update takes an on-demand backup before the first breaking step and keeps it for 30 days. The bootstrap stack gains a vault and a role, and the teardown deletes both. A restore serves manual recovery into a new cluster, in line with F47's forward-only answer.
- Option 2: No backup. A failed upgrade finishes forward by running the update again (F47), and a wrong migration has no copy of the old rows.
- Recommendation: Option 1, because a wrong key rewrite would otherwise leave no copy of members' records, and the cost is a few minutes inside the window and a small storage charge.
- Scope: Provisional. PR C builds option 1; option 2 removes one step and the bootstrap resources. PR A does not depend on the answer.

Answer: Option 1, amended (owner, 2026-12-08). Owner, verbatim: "Option 1, however instead of a one-off we should add a platform level database backup feature as a preliminary, and then use it. The feature could default to a daily backup with 30 days retention and support backup on demand; the admin could change the backup frequency and retention or turn off the feature completely." Coordinator's reading: a platform database backup feature becomes its own feature ahead of PR C (ticket STA-309). PR C's pre-upgrade backup uses that feature's backup on demand in place of a one-off step. Open for that feature's spec: whether an upgrade still takes a backup when the operator turned the feature off.

### F49. Should the move of app tables ship in release 2 with the rename, in one maintenance window? — STA-296 folded into STA-295, Provisional

The move of app tables changes stored data, so it needs release 1's ledger and maintenance window. Release 2 already holds one such change, the rename to common data. Until the move ships, a deployment stays limited to about six apps.

- Option 1: A separate PR D in release 2, beside the rename's PR C. One `starkeep update --platform` runs both upgrades in one maintenance window, and operators update the cloud twice in total.
- Option 2: Its own release between release 1 and release 2. Deployments get relief one release earlier, at the cost of a second maintenance window and a third upgrade for every operator.
- Recommendation: Option 1, because members see one upgrade window instead of two, and PR D is built after the rename's code change either way, since both edit the same files.
- Scope: Provisional. Option 2 moves PR D's release forward and adds one release to the plan.

Answer: Option 1, with a question (owner, 2026-12-08). Owner, verbatim: "\"operators update the cloud twice in total\" -> will operators actually need to perform 2 updates, even after release 2 is ready?" Coordinator's answer, sent in chat: "twice in total" counts one update per release for an operator who updates at each release. The plan does not yet say that a cloud still on a pre-release-1 version reaches release 2 in one update. The next STA-295 agent adds that requirement (one `starkeep update --platform` runs release 1's stamp and release 2's migrations in order) with a scenario, unless the owner says otherwise.

### F48. Should one `app_data` schema hold every app's own tables in the cloud, in place of one schema per app? — STA-296 folded into STA-295, Provisional

Aurora DSQL allows at most 10 schemas per database besides `public`, and AWS does not raise the limit. Every cloud install creates a schema, and uninstall keeps it with the app's data, so a deployment holds about six apps, counting kept data, and the `sktest` cluster already hit the limit. The step-3 probe confirmed that DSQL enforces table-level grants, so apps can share a schema and still reach only their own rows. Plan section "One schema for app tables (STA-296)" holds the details.

- Option 1: One schema `app_data` holds every app's tables, named `<app id>__<table>`, and each app's role holds grants on its own tables only. A deployment holds any number of apps up to the database's 1,000 tables. An app's role can see other apps' table names but none of their rows. A breaking migration moves existing tables in release 2.
- Option 2: Keep one schema per app, and refuse an install at the limit with a message that names delete-data. Nothing moves, but a deployment still stops at about six apps counting kept data.
- Option 3: One database cluster per app. No limit per app, but a cluster, a mapping and a pool per app, and an app's tables could no longer join common data in one query.
- Recommendation: Option 1, because members can keep every app they install and the confinement of rows stays enforced by the database. Option 2 keeps the limit that STA-296 asks to end.
- Scope: Provisional. PR D builds option 1. Option 2 replaces PR D with an install refusal; option 3 changes the deployment's infrastructure. PR A does not depend on the answer.

Answer: Option 1 (owner, 2026-12-08).

### F47. How should a cloud operator recover from an upgrade that changed stored data, and may `--to` return past it? — STA-295, Provisional

The plan keeps the cloud's `shared/` originals until the cleanup, "so a failed upgrade can roll back until then", but names no rollback step, and the plan's steps have no reverse. Every step can run again, so a failed upgrade can always finish forward. A return to the old code also has to deal with members' computers and phones, which upgrade on their own at start and would then hold data that the old cloud cannot read. `starkeep update --platform --to <commit>` today returns the cloud to older code, and would deploy code that cannot read the upgraded database.

- Option 1: Forward only. A failed upgrade stays "upgrading" until the next `starkeep update --platform` finishes it (CLOUD-SETUP-216). `--to` refuses a commit from before an upgrade that changed stored data. The originals and the database backup, if DSQL supports one, serve manual recovery only.
- Option 2: A rollback command. `starkeep update --platform --to <commit>` past such an upgrade runs reverse steps (rename back, rewrite keys back, deploy the old code), and computers and phones that already upgraded restore their own copy from before the upgrade.
- Recommendation: Option 1, because members' devices never meet a cloud that went back to a layout their data has left, and a failed upgrade still ends in a working cloud by running the update again. Option 2 needs reverse steps for every upgrade kind and a device-side restore, and a member's changes made after the upgrade would be lost on each restored device.
- Scope: Provisional. PR A's `--to` guard and PR C follow option 1. Option 2 adds reverse steps, a device restore and a `--to` path, which changes the design of PR C.

The scenario this question leaves unclear:

```gherkin
@cloud
Scenario: [CLOUD-SETUP-219] A cloud operator cannot return the cloud to code from before an upgrade that changed stored data
  # Intent: unclear F47
  # Result: no test yet
  Given the cloud's database holds an upgrade that renamed or moved stored data
  When the cloud operator runs "starkeep update --platform --to <commit from before that upgrade>"
  Then the output says "The cloud database holds upgrade <upgrade>, which <commit> does not know. Pick a later commit."
  And the cloud operator finds the checkout, the cloud's database and the cloud data server as they were
  And the command exits with status 1
```

Answer: Option 1 (owner, 2026-12-08).

### F46. What should a member see in a cloud app while the cloud upgrades? — STA-295, Provisional

During an upgrade that changes stored data, the cloud answers every request except its health check with 503 "upgrading" for a few minutes. The plan covers devices, which wait and retry, but not a member who has a cloud app open in a browser. The app's page loads, but the app's data requests fail until the upgrade ends.

- Option 1: The member sees the app's own message for an unreachable cloud, as in any short outage, and the app recovers after the upgrade without a reload. An offline-ready app keeps working from its browser copy.
- Option 2: The cloud's edge replaces every cloud app's page with a platform page, "Upgrading", that reloads itself when the upgrade ends.
- Recommendation: Option 1, because the member keeps the open page and any unsaved input in it, and an offline-ready app keeps working. Option 2 gives a clearer message but swaps out the page the member works in and interrupts offline-ready apps that could have carried on.
- Scope: Provisional. PR A builds option 1, which needs no edge change. Option 2 adds an edge rule that the update turns on and off, and changes one scenario.

The scenario this question leaves unclear:

```gherkin
@cloud
Scenario: [MIGRATE-022] A member using a cloud app while the cloud upgrades finds the app working again afterwards without a reload
  # Intent: unclear F46
  # Result: no test yet
  # Note: [SYNC-086](sync.md) states what a member's computer and phone do during the upgrade.
  Given a member has Photos open in the cloud
  When the cloud operator's update sets the cloud to upgrading for a few minutes
  Then Photos shows its own message for a cloud it cannot reach while the upgrade runs
  And Photos shows the member's photos again after the upgrade, without a reload
```

Answer: Option 1 (owner, 2026-12-08).

### F45. How should a browser's offline copy of an app take part in sync versions and upgrades? — STA-295, Provisional

The plan versions three stores: the cloud, each computer and each phone. An offline-ready cloud app keeps a fourth kind of store, a copy of the member's data in each browser, which syncs with the cloud like a phone (SYNC-064 to SYNC-066) and holds records with their stored file paths. The plan does not say whether the browser copy records upgrades, sends the sync version, or moves to the common data layout in release 2. The browser loads the app's code from the cloud, so a browser usually runs the cloud's version, except for a page left open, or opened offline, across a cloud update.

- Option 1: Treat the browser copy like a phone. The copy keeps the same upgrade record and runs upgrades on the first load of the app's new version, sends the sync version, and a page older than the cloud shows "Update required" with a "Reload" button. Offline changes survive and sync after the reload.
- Option 2: Treat the browser copy as a cache. On a version change, the browser discards its copy and fetches it again from the cloud. Offline changes made in a page older than the cloud are lost.
- Recommendation: Option 1, because a member's offline edits never get lost (SYNC-066 promises they survive a closed browser), and the same runner already serves the phone. Option 2 loses edits a member made offline.
- Scope: Provisional. PR A's sync gate and PR C's upgrade cover browser copies by option 1. Option 2 replaces the browser's upgrade with a discard, and changes one scenario.

The scenario this question leaves unclear:

```gherkin
@cloud
Scenario: [SYNC-085] A member whose open offline-ready app meets a cloud with a newer sync version reloads the app and keeps every offline change
  # Intent: unclear F45
  # Result: no test yet
  # Note: The browser's copy upgrades its stored data on the first load of the app's new version, as a phone does.
  Given a member has an offline-ready app open in a browser, with changes made offline
  And the cloud operator updated the cloud to a newer sync version meanwhile
  When the browser reconnects
  Then the app shows "Update required" with a "Reload" button
  And after the member presses "Reload", the member's offline changes reach the cloud
```

Answer: Option 1, with a note (owner, 2026-12-08). Owner, verbatim: "Regarding \"offline changes survive and sync after the reload\", it seems that would be a responsibility of the migration done as part of the change, not something we can guarantee generally, I believe". Coordinator's reading: the platform runs the browser copy's upgrades as it runs a phone's, and each upgrade's migration must carry the copy's offline changes; the platform makes no general promise that offline changes survive every upgrade. The next STA-295 agent records this in the requirements and rewords SYNC-085 so its outcome rests on the migration. Follow-up agreed with the owner in chat (2026-12-08): the platform still promises three things that no migration can give. (1) The upgrade never discards the copy's pending changes on its own; the runner hands them to the migration with the stored records. (2) A failed migration leaves the old copy and its pending changes untouched, so the upgrade can be retried. (3) Each breaking migration states what it does with pending changes (carries them, or drops named ones), and a migration test covers that. The same holds for phones. SYNC-085 becomes "after Reload, the offline changes reach the cloud when the upgrade's migration carries them", and a second scenario covers a migration that drops some pending changes and what the member is told.

### F44. Should a missing sync version count as version 1, so the first release with sync versions refuses no device and no cloud? — STA-295, Provisional

The plan says "A missing header counts as version 0", and decision 2 requires an exact match. Release 1 sets the sync version to 1 and changes nothing that devices and the cloud exchange. Read literally, a release-1 cloud refuses every computer and phone that has not updated yet, and those devices do not understand the refusal, so they show raw errors. A release-1 phone, updated from the app store, likewise stops syncing against every cloud whose operator has not updated yet. Release 1 exists so that devices understand "Update required" before release 2; refusing old devices in release 1 brings forward the breakage that release 1 is meant to soften.

- Option 1: A missing header, and a missing field on `/health`, count as version 1. The exact-match rule stays. Release 1 refuses nobody, and release 2 (version 2) refuses old and release-1 devices alike, with "Update required" on every device that runs release 1.
- Option 2: Keep the plan's text: missing counts as 0. Release 1 cuts off every device and cloud that has not updated, and the operator must update the cloud and every device together. Old devices see raw errors until they update, and lose no data.
- Recommendation: Option 1, because members keep syncing through release 1, which changes nothing on the wire, and release 2 still refuses every mismatched device. Option 2 stops members' sync for no data reason.
- Scope: Provisional. PR A builds option 1. Option 2 changes one constant and two scenarios.

The scenarios this question leaves unclear:

```gherkin
@local @cloud
Scenario: [SYNC-083] A member's computer from before sync versions keeps syncing with a cloud that runs sync version 1
  # Intent: unclear F44
  # Result: no test yet
  # Note: Such a computer sends no sync version. The first build with sync versions changes nothing that devices and the cloud exchange.
  Given the cloud operator updated the cloud to the first build with sync versions
  And a member's computer still runs a build from before sync versions
  When the member adds a document on the computer
  Then the document reaches the cloud and the member's other devices
```

```gherkin
@local @cloud
Scenario: [SYNC-084] A member's computer updated to sync version 1 keeps syncing with a cloud from before sync versions
  # Intent: unclear F44
  # Result: no test yet
  # Note: Such a cloud reports no sync version on its health.
  Given the local operator updated a member's computer to the first build with sync versions
  And the cloud still runs a build from before sync versions
  When the member adds a document on the computer
  Then the document reaches the cloud and the member's other devices
  And the Data Server card shows no "Update required"
```

Answer: Option 1 (owner, 2026-12-08).
