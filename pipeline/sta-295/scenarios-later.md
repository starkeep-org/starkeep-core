# STA-295 scenarios for later slices

Updated by the release-2 planner on 2026-12-11 to `plan-release-2.md`: PR B renamed `scenarios/common-data.md` to `scenarios/common-data.md`; CLOUD-SETUP-224 lost "and the old database tables"; MIGRATE-028 waits for the first upgrade that drops changes; MIGRATE-030, SYNC-089, CLOUD-SETUP-231, CLOUD-SETUP-232 and SHARED-218 are new. Each slice's first commit moves its blocks in the scenario standard's version 3, after core #285 merges.

This file holds the scenarios of PR C and PR D, off PR A's branch. STA-309's CLOUD-SETUP-250 to CLOUD-SETUP-252 already sit in `scenarios/cloud-setup.md` on main, and PR C's tests decide them. PR A's merge gate allows no related scenario with `# Result: no test yet`, and the scenario standard allows no scenario for a feature that nobody has started (`scenarios/README.md`, section "Intended behaviour"). Each slice's first commit moves its blocks into the named scenario file, with the section text given here. The IDs stay reserved for these scenarios. Decision "PR C's and PR D's scenarios leave PR A's branch" in `decisions.md` records the move.

## PR C: the breaking migration and the prefix move

### Section text

- `scenarios/data-upgrades.md` gets a last section "The move to the common data layout", and its introduction gets back the sentence "The last section states what the move from the old storage layout to the common data layout leaves on each device." The related-files list gets back the line "- [common-data.md](common-data.md): file links and public links after the move to the common data layout", and the `cloud-setup.md` line gets back ", and the cleanup of the old layout".
- `scenarios/cloud-setup.md` gets the section "### Moving to the common data layout", after CLOUD-SETUP-219, with this introduction: "The update that moves a deployment to the common data layout copies every stored file in the cloud from `shared/` to `common-data/`, upgrades the cloud's database, and keeps the originals until the cloud operator runs `starkeep update --cleanup`. The bootstrap stack allows both prefixes until the cleanup, and drops `shared/` at the next bootstrap update after it."
- `scenarios/common-data.md` gets the section "### File URLs after the move to the common data layout", before "## Deleting records", with this introduction: "The update that moves a deployment to the common data layout (CLOUD-SETUP-220 to CLOUD-SETUP-227 in [cloud-setup.md](cloud-setup.md)) moves the cloud's file paths from `/shared/` to `/common-data/`. Links under the old path stop working, with no redirect." SHARED-215 and SHARED-216 go there. SHARED-217 goes back to its place before the move, after the public-link scenario that precedes it (line 2919 at commit 43fb7203).
- `scenarios/sync.md` gets SYNC-087 and SYNC-088 after SYNC-086, and its related-files line for `data-upgrades.md` gets back ", and what the move to the common data layout leaves on each device".
- `scenarios/README.md` gets back the cover ", and the move to the common data layout" on the `data-upgrades.md` row.
- PR C also edits CLOUD-RUN-080's link path from `/shared/` to `/common-data/` (decision of step 2).
- MIGRATE-030 goes after MIGRATE-024. SYNC-089 goes after SYNC-088. CLOUD-SETUP-231 goes after CLOUD-SETUP-229, and CLOUD-SETUP-232 after CLOUD-SETUP-217. SHARED-218 goes after SHARED-215.
- PR C adds a Test line, or a scenario in the reserved CLOUD-SETUP range, for the update's check after the upgrade (CLOUD-SETUP-214's "The cloud is back in service."), once that check reads the new layout (plan section "Outline: PR C, the breaking migration and the prefix move", review 2's finding H). If PR C extends the maintenance window to S3 availability events and the jobs dispatcher, a scenario states what a member's upload during the window finds afterwards (finding G).
- MIGRATE-028 stays here, in section "Waiting for the first upgrade that drops changes": release 2's upgrades carry every change not yet synced (`plan-release-2.md`, C4). CLOUD-SETUP-229 goes after CLOUD-SETUP-252, beside STA-309's other pre-upgrade backup scenarios, which PR C's tests decide too (requirement R60).

### For `scenarios/data-upgrades.md`

```gherkin
@local @cloud @mobile
Scenario: [MIGRATE-023] A member finds every photo and document on every device after the move to the common data layout
  # Intent: confirmed
  # Result: no test yet
  Given the cloud operator ran the update that moves the deployment to the common data layout
  And the member's computer and phone then updated
  When the member opens Photos on the computer, Photos on the phone, and Drive in the cloud
  Then each shows every photo and document it showed before the update, each with its original file
```

```gherkin
@local
Scenario: [MIGRATE-024] A local operator finds the computer's stored files in the common data folder after the update
  # Intent: confirmed
  # Result: no test yet
  Given the local operator updated the computer to the build that moves to the common data layout
  When the local operator starts the data server
  Then the local operator finds the member's stored files under "objects/common-data/" in the data folder, and no "objects/shared/" folder
  And the local operator finds "data.db.before-<upgrade>" beside "data.db"
```

```gherkin
@cloud
Scenario: [MIGRATE-030] A cloud operator's new deployment starts on the common data layout without an upgrade question
  # Intent: confirmed
  # Result: no test yet
  # Note: A new database never held the old layout, so it has nothing to clean up either.
  Given the cloud operator has no cloud database yet
  When the cloud operator installs the cloud data server
  Then the output says "Cloud database: created at <newest upgrade>." and asks no question about stored data
  And "starkeep update --cleanup" then says "Nothing to clean up: the cloud holds no files under shared/."
```

### For `scenarios/sync.md`

```gherkin
@mobile @cloud
Scenario: [SYNC-087] A member's video uploading while the cloud moves to the common data layout reaches the cloud after the move
  # Intent: confirmed
  # Result: no test yet
  # Note: The update cancels uploads in progress before it moves stored files. The phone sends the video again once the phone runs the cloud's sync version.
  Given a member's phone was uploading a long video when the cloud operator's update started the move to the common data layout
  When the member updates Photos after the move
  Then Photos on the member's computer shows the video with its original after the next sync
```

```gherkin
@mobile @local @cloud
Scenario: [SYNC-088] A member's photos taken on a phone that updates long after the move to the common data layout reach the member's computer
  # Intent: confirmed
  # Result: no test yet
  Given the cloud moved to the common data layout
  And the member's phone kept an older Photos for weeks, showing "Update required", while the member took photos
  When the member updates Photos and opens it
  Then Photos on the member's computer shows every photo taken in those weeks after the next sync
```

```gherkin
@mobile @local @cloud
Scenario: [SYNC-089] A member's photo whose upload finished while the cloud moved to the common data layout reaches the member's computer
  # Intent: confirmed
  # Result: no test yet
  # Note: A device may finish an upload it started before the move. The update copies such files once more before the cloud serves again, and the cleanup copies any later one before it deletes the originals.
  Given a member's phone finished uploading a photo's file after the cloud operator's update had copied the stored files
  When the member updates Photos after the move, and the cloud operator later runs the cleanup
  Then Photos on the member's computer shows the photo with its original after the next sync
```

### For `scenarios/cloud-setup.md`

```gherkin
@cloud
Scenario: [CLOUD-SETUP-220] A cloud operator sees what the move to the common data layout copies before it starts
  # Intent: confirmed
  # Result: no test yet
  Given the cloud holds members' files under "shared/", none of them archived
  And the bootstrap stack allows both "shared/" and "common-data/"
  When the cloud operator runs "starkeep update --platform"
  Then the output says "The upgrade copies <count> files (<size>) from shared/ to common-data/ and keeps the originals. Devices stop syncing until they update."
  And the command asks "Continue? [y/N]" before it changes anything
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-221] A cloud operator whose cloud holds archived files is refused the move until they are restored
  # Intent: confirmed
  # Result: no test yet
  Given some files under "shared/" sit in an archive storage class that needs a restore before a copy
  When the cloud operator runs "starkeep update --platform"
  Then the output says "<count> files under shared/ are archived. Restore them, then run the update again." and lists their keys
  And the cloud operator finds the cloud's files, the cloud's database and the cloud data server as they were, and the cloud answering members
  And the command exits with status 1
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-222] A cloud operator finds every file copied to the common data layout, with the originals kept for the cleanup
  # Intent: confirmed
  # Result: no test yet
  Given the cloud operator answered yes to the move to the common data layout
  When the update ends
  Then the cloud operator finds each file under "common-data/" with its storage class, beside its original under "shared/"
  And the cloud's health reports "syncProtocolVersion" 2
  And the output says "Kept the originals under shared/. Once members' devices work, run `starkeep update --cleanup`."
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-223] A cloud operator sees the move cancel uploads in progress, which devices send again
  # Intent: confirmed
  # Result: no test yet
  # Note: [SYNC-087](sync.md) states what the member sees.
  Given a member's phone was uploading a long video when the cloud operator answered yes to the move
  When the update sets the cloud to upgrading
  Then the output says "Cancelled <count> uploads in progress. Devices send them again after the upgrade."
  And the cloud operator finds no unfinished upload under "shared/" once the update ends
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-224] A cloud operator deletes the originals of the old layout with a separate, confirmed cleanup
  # Intent: confirmed
  # Result: no test yet
  Given the update moved the cloud to the common data layout, and members' devices work
  When the cloud operator runs "starkeep update --cleanup" and answers yes to "Delete them? This cannot be undone. [y/N]"
  Then the output first says "The cleanup deletes <count> files (<size>) under shared/."
  And the cloud operator finds nothing under "shared/" in the cloud's bucket
  And the output ends with "Next: run `starkeep update --bootstrap` to remove shared/ from the permission boundaries."
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-225] A cloud operator cannot run the cleanup before the move to the common data layout finished
  # Intent: confirmed
  # Result: no test yet
  Given the cloud has not finished the move to the common data layout
  When the cloud operator runs "starkeep update --cleanup"
  Then the output says "Nothing to clean up yet: the cloud has not finished the move to the common data layout."
  And the cloud operator finds every file under "shared/" as it was
  And the command exits with status 1
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-226] A cloud operator's bootstrap update keeps the old prefix allowed until the cleanup ran
  # Intent: confirmed
  # Result: no test yet
  Given the cloud moved to the common data layout, and the cloud operator has not run the cleanup
  When the cloud operator runs "starkeep update --bootstrap"
  Then the output says "The permission boundaries keep shared/ until `starkeep update --cleanup` runs."
  And the change set leaves "shared/" in the permission boundaries
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-227] A cloud operator's bootstrap update after the cleanup removes the old prefix from the permission boundaries
  # Intent: confirmed
  # Result: no test yet
  Given the cloud operator ran "starkeep update --cleanup"
  When the cloud operator runs "starkeep update --bootstrap" and answers yes to "Apply this change set to <prefix>-bootstrap?"
  Then the change set removes "shared/" from the permission boundaries
  And members' apps in the cloud still open their files
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-229] A cloud operator whose pre-upgrade backup cannot start while another backup runs finds the cloud back in service, and is told to run the update again
  # Intent: confirmed
  # Result: no test yet
  # Note: STA-309 review 3 item C1. The update tells this refusal apart from a failed backup (CLOUD-SETUP-251), because the same update succeeds once the other backup ends.
  Given a backup on demand of the cloud database is running
  And the checkout holds an upgrade that renames or moves stored data, and the cloud's database lacks it
  When the cloud operator runs "starkeep update --platform" and answers yes
  Then the output says "Another backup is running. The upgrade did not start. Run the update again once it ends."
  And the output says "The cloud is back in service."
  And the cloud's database still lacks the upgrade
  And the command exits with status 1
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-231] A cloud operator whose cloud never set up backups gets them before the upgrade's backup
  # Intent: confirmed
  # Result: no test yet
  # Note: A cloud that last updated with an older bootstrap stack has no backup vault yet.
  Given the cloud's backups were never set up
  And the checkout holds an upgrade that renames or moves stored data, and the cloud's database lacks it
  When the cloud operator runs "starkeep update --platform --bootstrap" and answers yes
  Then "starkeep cloud backup list" shows the backup with the kind "before upgrade <upgrade>"
  And the output says "The cloud is back in service."
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-232] A cloud operator whose bootstrap stack another admin updated is not asked to update it again
  # Intent: confirmed
  # Result: no test yet
  Given another admin updated the bootstrap stack from another computer to the version this checkout needs
  When the cloud operator runs "starkeep update --platform" on this computer
  Then the output does not ask for "starkeep update --platform --bootstrap"
  And the update goes on to the cloud's database
```

### For `scenarios/common-data.md`

```gherkin
@cloud
Scenario: [SHARED-215] An app developer's app gets file URLs under the common data path after the cloud's move
  # Intent: confirmed
  # Result: no test yet
  Given the cloud moved to the common data layout
  And a member's library holds a photo that an app can read
  When the app asks the cloud for the photo's file URL
  Then the app receives a URL whose path starts with "/common-data/"
  And the app's page loads the photo's bytes from the URL without further sign-in
```

```gherkin
@cloud
Scenario: [SHARED-218] An app in the cloud saves a member's new photo right after the cloud's move
  # Intent: confirmed
  # Result: no test yet
  # Note: The update gives every installed app access to the new layout before the cloud serves again.
  Given the cloud moved to the common data layout a minute ago
  And an app in the cloud may add photos to the member's library
  When the member adds a photo in the app
  Then the photo appears in the member's library in Drive with its original
```

```gherkin
@cloud
Scenario: [SHARED-216] A member who opens a file link saved before the cloud's move gets no file
  # Intent: confirmed
  # Result: no test yet
  # Note: The owner chose no redirect from the old path. An app that asks again gets a working link (SHARED-215).
  Given a member saved a signed link to a photo on "https://cloud.example.com/shared/<link>" before the cloud moved to the common data layout
  When the member opens the saved link after the move
  Then the browser shows an error page
  And the browser receives none of the photo's bytes
```

```gherkin
@cloud
Scenario: [SHARED-217] A visitor opens a public link created before the cloud's move to the common data layout and sees its photos
  # Intent: confirmed
  # Result: no test yet
  # Note: A public link names records, not stored file paths, so the move leaves it working.
  Given a member created a public link to a photo before the cloud moved to the common data layout
  When a visitor opens the link after the move
  Then the visitor sees the photo
```

## PR D: one schema for every app's own tables (STA-296)

### Section text

- `scenarios/app-data.md` gets APP-DATA-161 to APP-DATA-163 in a new section "### App tables in the cloud", after the section that holds APP-DATA-005, with this introduction: "In the cloud, every app's own tables live in one place in the cloud's database, and each app reaches only its own. A deployment holds any number of apps, up to the database's 1,000 tables."
- `scenarios/data-upgrades.md` gets MIGRATE-025 and MIGRATE-026 in a section "## The move to one place for app tables", before PR C's section.

### For `scenarios/app-data.md`

```gherkin
@cloud
Scenario: [APP-DATA-161] A cloud operator installs more apps than one deployment held before, and each app keeps its own rows
  # Intent: confirmed
  # Result: no test yet
  # Note: Before the move, the cloud's database held at most ten schemas, which capped a deployment at about six apps with their kept data (STA-296).
  Given a deployment that holds ten apps in the cloud, each keeping rows in its own tables
  When the cloud operator installs another app that keeps rows in its own tables
  Then the install finishes
  And each of the eleven apps reads its own rows as before
```

```gherkin
@cloud
Scenario: [APP-DATA-162] Another app, even Drive, cannot read an app's own rows in the cloud
  # Intent: confirmed
  # Result: no test yet
  # Note: [APP-DATA-005](app-data.md) states the same on a computer.
  Given an app developer's app keeps notes in its own table in the cloud
  When the app developer signs a request for the app's notes table with Drive's credentials
  Then the request fails
  And Drive receives none of the app's notes, although Drive reads every shared type
```

```gherkin
@cloud
Scenario: [APP-DATA-163] A cloud operator whose cloud database has no room for an app's tables is refused before any change
  # Intent: confirmed
  # Result: no test yet
  # Note: The cloud's database holds at most 1,000 tables. Each app takes its own tables plus two or three that the platform keeps for it.
  Given the cloud's database has room for 5 more tables
  When the cloud operator runs "starkeep install <app> --cloud" for an app that needs 10 tables
  Then the output says "The cloud database has room for 5 more tables, and <app> needs 10. Delete an uninstalled app's data first."
  And the cloud operator finds the cloud's database and the cloud's apps as they were
  And the command exits with status 1
```

### For `scenarios/data-upgrades.md`

```gherkin
@cloud
Scenario: [MIGRATE-025] A member finds every app's own rows after the cloud's upgrade moves app tables into one place
  # Intent: confirmed
  # Result: no test yet
  Given a deployment whose cloud apps keep the member's rows in their own tables
  And the data of an uninstalled app was kept
  When the cloud operator runs the update that moves app tables into one place
  Then each cloud app shows the member's rows as before
  And a reinstall of the uninstalled app finds its kept rows
```

```gherkin
@cloud
Scenario: [MIGRATE-026] A cloud operator whose deployment reached the old app limit upgrades without deleting any app's data
  # Intent: confirmed
  # Result: no test yet
  # Note: The upgrade creates no schema before it frees one, so it runs on a database that holds ten schemas.
  Given the cloud's database holds ten schemas, the most it may hold
  When the cloud operator runs "starkeep update --platform" and answers yes
  Then the output ends with "The cloud is back in service."
  And every app's rows and kept data are as they were
```

## Waiting for the first upgrade that drops changes

R58's third promise needs this scenario once an upgrade drops a kind of change not yet synced. Release 2's upgrades carry every such change, so no slice of STA-295 has a producer for it (`plan-release-2.md`, C4). Its section text, for the slice that brings such an upgrade: MIGRATE-028 goes into a section "### Changes not yet synced" of `scenarios/data-upgrades.md`, after "Upgrades on a phone", with this introduction: "An upgrade that changes stored data never discards a device's changes not yet synced on its own. Each such upgrade carries them, or drops named kinds of them and tells the member which."

```gherkin
@cloud
Scenario: [MIGRATE-028] A member whose offline changes an upgrade cannot keep is told which changes did not reach the cloud
  # Intent: confirmed
  # Result: no test yet
  # Note: The owner's follow-up on F45 (2026-12-08): each upgrade that changes stored data declares which changes not yet synced it carries and which kinds it drops. Photos on a phone tells the member the same way.
  Given a member made changes offline in an offline-ready app
  And the cloud operator updated the cloud with an upgrade that drops one kind of change not yet synced
  When the member presses "Reload"
  Then the app says "<n> offline changes not kept: <the kind the upgrade names>."
  And the member's other offline changes reach the cloud
```
