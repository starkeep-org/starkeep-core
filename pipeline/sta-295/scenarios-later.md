# STA-295 scenarios for later slices

PR C's scenarios sit in `scenarios/` since step C-0 (2026-12-11). This file holds the scenarios of PR D, in the form of the scenario standard's version 3; PR D's first commit moves them into the named files, with the section text given here. The IDs stay reserved. Decision "PR C's and PR D's scenarios leave PR A's branch" in `decisions.md` records why they wait here.

## PR D: one schema for every app's own tables (STA-296)

### Section text

- `scenarios/app-data.md` gets APP-DATA-161 to APP-DATA-163 in a new section "### App tables in the cloud", after the section that holds APP-DATA-005, with this introduction: "In the cloud, every app's own tables live in one place in the cloud's database, and each app reaches only its own. A deployment holds any number of apps, up to the database's 1,000 tables."
- `scenarios/data-upgrades.md` gets MIGRATE-025 and MIGRATE-026 in a section "## The move to one place for app tables", before the section "## The move to the common data layout".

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
