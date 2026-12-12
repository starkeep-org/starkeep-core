# Data upgrades

This file specifies how Starkeep upgrades the data each store holds when the code changes the store's layout. The stores are the cloud's database, the database on each of a member's computers, and the database of Photos on each phone. Each store records which upgrades it has run, runs the missing ones in order, and resumes an upgrade that stopped partway. A local operator sees a computer's data server upgrade its data at start, a member sees Photos on a phone do the same at launch, and a cloud operator sees the cloud's database upgrade during `starkeep update --platform`. A store whose layout the code does not know produces one message that names the update to run. An app developer registers upgrades for an app's own phone tables. The last section states what the move from the old storage layout to the common data layout leaves on each device.

Related files:

- [cloud-setup.md](cloud-setup.md): `starkeep update --platform`, which runs the cloud's upgrades, the confirmation before an upgrade that changes stored data, the upgrading window, the bootstrap version, and the cleanup of the old layout
- [sync.md](sync.md): the sync version, "Update required" on a computer and a phone, and sync during the cloud's upgrade
- [local-data-server.md](local-data-server.md): starting and stopping the data server, and the Data Server card
- [common-data.md](common-data.md): file links and public links after the move to the common data layout

## Versions of stored data

```gherkin
@local
Scenario: [MIGRATE-001] A local operator's computer from before upgrade records keeps its library when the data server first starts on a build that records them
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/data-upgrades.test.ts › "a store from before the ledger > is stamped at the baseline with its rows kept (MIGRATE-001)"
  # Result: passing since 2026-12-10 (integration, a95ee2dd)
  # Coverage: partial. The test reads the rows in data.db after the start; the apps' views wait for tier 3.
  # Note: The data server stamps the existing database at the first upgrade, "0001_baseline", after it checks that the database has every column the earlier builds added.
  Given a member's computer holds a library written by a build from before upgrade records
  When the local operator starts the data server on a build that records upgrades
  Then the data server's log says "data.db: recorded at 0001_baseline."
  And the member's apps on the computer show the same documents, photos and app rows as before
```

```gherkin
@local
Scenario: [MIGRATE-002] A local operator's new computer starts with its data at the newest upgrade
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/data-upgrades.test.ts › "a first start > creates the store at the newest upgrade and reports the sync version (MIGRATE-002, SYNC-081)"
  # Result: passing since 2026-12-10 (integration, a95ee2dd)
  # Coverage: partial. The test reads the log and the health; the card's badge waits for admin-web's test.
  Given the computer has never run the data server
  When the local operator starts the data server
  Then the data server's log says "data.db: created at <newest upgrade>."
  And the Data Server card shows "Running"
```

```gherkin
@mobile
Scenario: [MIGRATE-003] A member keeps every photo on the phone after the Photos update that records upgrades
  # Intent: confirmed
  # Out of scope: 2026-12-09. The test lands with PR A-apps in starkeep-apps, after core's release 1, because committed app code uses published core.
  # Result: no test yet
  # Note: Photos stamps the phone's existing database at "0001_baseline" on the first launch of the new version.
  Given a member's phone runs a version of Photos from before upgrade records, with photos not yet synced
  When the member updates Photos and opens it
  Then Photos shows every photo it showed before
  And the photos not yet synced reach the member's computer after the next sync
```

```gherkin
@cloud
Scenario: [MIGRATE-004] A cloud operator's first update that records upgrades stamps the cloud's database and leaves members' data as it was
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/integration/dsql-migrations.test.ts › "a cluster from before the ledger > is stamped at the baseline with members' records unchanged (MIGRATE-004)"
  # Result: passing since 2026-12-10 (integration, 4003f7fc)
  # Coverage: partial. The test runs the cloud's runner on Postgres with the cloud's schema; the update command and Drive's listing wait for tier 3.
  Given a deployment installed before the cloud's database recorded upgrades
  When the cloud operator runs "starkeep update --platform"
  Then the output says "Cloud database: recorded at 0001_baseline."
  And Drive in the cloud lists the same files as before the update
```

```gherkin
@local
Scenario: [MIGRATE-005] A local operator whose data matches no known Starkeep layout is told so, and the data stays untouched
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/data-upgrades.test.ts › "a store the server refuses > leaves the message for the card and the store unchanged when the layout is unknown (MIGRATE-005)"
  # Result: passing since 2026-12-10 (integration, a95ee2dd)
  # Coverage: partial. The test reads the state file the card shows; the card's text waits for admin-web's test.
  Given the computer's "data.db" holds tables that no Starkeep build wrote, or lacks a column that every known layout has
  When the local operator presses "Start Data Server"
  Then the Data Server card says "data.db matches no known Starkeep layout. Nothing was changed."
  And the local operator finds "data.db" unchanged, and no data server process running
```

```gherkin
@cloud
Scenario: [MIGRATE-006] A cloud operator whose cloud database matches no known Starkeep layout is told so before any change
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/integration/dsql-migrations.test.ts › "a cluster from before the ledger > is refused before any change when it matches no layout (MIGRATE-006)"
  # Result: passing since 2026-12-10 (integration, 4003f7fc)
  # Coverage: partial. The test runs the runner; the update command's exit status waits for its own test.
  Given the cloud's database holds tables that match no known Starkeep layout
  When the cloud operator runs "starkeep update --platform"
  Then the output says "The cloud database matches no known Starkeep layout. Nothing was changed."
  And the cloud operator finds the cloud's database and the cloud data server as they were
  And the command exits with status 1
```

## Upgrades on a computer

```gherkin
@local
Scenario: [MIGRATE-007] A local operator whose data server starts on a build with a new upgrade finds the library intact and the upgrade recorded
  # Intent: confirmed
  # Test: packages/storage-sqlite/__tests__/migrations-runner.test.ts › "a store one upgrade behind > runs the upgrade, keeps every row and records it (MIGRATE-007)"
  # Result: passing since 2026-12-10 (unit, 88f30e0b)
  # Coverage: partial. The test runs the store's upgrade, not the data server's start and its log.
  Given the computer's data is one upgrade behind the build the local operator just installed
  When the local operator starts the data server
  Then the data server's log says "data.db: upgraded <old upgrade> → <new upgrade>."
  And the member's apps on the computer show the same documents, photos and app rows as before
```

```gherkin
@local
Scenario: [MIGRATE-008] A local operator finds a copy of the data from before an upgrade that changes stored data
  # Intent: confirmed
  # Test: packages/storage-sqlite/__tests__/migrations-files.node.test.ts › "the copy before an upgrade that changes stored data > is taken beside the store and opens as the library from before (MIGRATE-008)"
  # Test: packages/storage-sqlite/__tests__/migrations-files.node.test.ts › "the copy before an upgrade that changes stored data > is taken again when a stopped run left a damaged one"
  # Test: packages/storage-sqlite/__tests__/migrations-files.node.test.ts › "the copy before an upgrade that changes stored data > is taken again after an upgrade that failed and rolled back"
  # Test: packages/storage-sqlite/__tests__/migrations-files.node.test.ts › "the copy before an upgrade that changes stored data > keeps the other process's copy when that one finishes the upgrade while this one copies"
  # Test: packages/storage-sqlite/__tests__/migrations-files.node.test.ts › "the copy before an upgrade that changes stored data > first deletes what stopped processes left unfinished, and leaves a running one's alone"
  # Result: passing since 2026-12-11 (unit, c5a981ba)
  # Coverage: partial. The test names the copy's path as the data server does, without starting the data server.
  # Note: An upgrade that only adds tables or columns makes no copy, because it cannot lose data.
  Given the build the local operator just installed holds an upgrade that renames or moves stored data
  When the local operator starts the data server
  Then the local operator finds "data.db.before-<upgrade>" beside "data.db" in the data folder
  And the copy opens as the library from before the upgrade
```

```gherkin
@local
Scenario: [MIGRATE-009] A local operator's copy from before an upgrade goes away at the next successful start
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/data-upgrades.test.ts › "the copy before an upgrade > goes away once the server listens again (MIGRATE-009)"
  # Result: passing since 2026-12-10 (integration, a95ee2dd)
  Given the data server finished an upgrade that left "data.db.before-<upgrade>" in the data folder
  When the local operator stops the data server and starts it again
  Then the local operator finds no "data.db.before-<upgrade>" in the data folder
```

```gherkin
@local
Scenario: [MIGRATE-010] A local operator whose computer stopped during an upgrade finds the upgrade finished at the next start, with nothing lost or doubled
  # Intent: confirmed
  # Test: packages/storage-sqlite/__tests__/migrations-runner.test.ts › "a store that stopped during an upgrade > finishes the upgrade at the next open with nothing lost or doubled (MIGRATE-010)"
  # Result: passing since 2026-12-10 (unit, 88f30e0b)
  # Coverage: partial. The test stops the upgrade with a failing step, not a power loss, and does not start the data server.
  # Note: Every upgrade step can run again safely, so a stop after any step leaves data the next start finishes.
  Given the computer lost power while the data server was upgrading its data
  When the local operator starts the data server again
  Then the data server's log says "data.db: upgraded <old upgrade> → <new upgrade>."
  And the member's apps on the computer show every document and photo once
```

```gherkin
@local
Scenario: [MIGRATE-027] A local operator whose computer skipped the build that first recorded upgrades reaches the newest upgrade in one start
  # Intent: confirmed
  # Test: packages/storage-sqlite/__tests__/migrations-runner.test.ts › "a store that skipped the release that first recorded upgrades > is stamped and then upgraded in one open, with every row intact (MIGRATE-027)"
  # Result: passing since 2026-12-10 (unit, 88f30e0b)
  # Coverage: partial. The test runs the store's upgrades, not the data server's start and its log.
  # Note: The owner's question on F49 (2026-12-08): a store that skipped releases upgrades once, not once per release missed.
  Given a member's computer holds a library written by a build from before upgrade records
  And the build the local operator just installed holds a later upgrade
  When the local operator starts the data server
  Then the data server's log says "data.db: recorded at 0001_baseline." and then "data.db: upgraded 0001_baseline → <newest upgrade>."
  And the member's apps on the computer show the same documents, photos and app rows as before
```

```gherkin
@local
Scenario: [MIGRATE-011] A local operator sees the Data Server card say "Upgrading" while the data server upgrades its data
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/data-server-card.test.ts › "the Data Server card > shows Upgrading while the start upgrades the computer's data, with no time limit (MIGRATE-011)"
  # Result: passing since 2026-12-10 (unit, 88f30e0b)
  # Coverage: partial. The test reads the state file through the status route and derives the badge; the page's rendering waits for the owner's visual review.
  Given the build the local operator just installed holds an upgrade the computer's data lacks
  When the local operator presses "Start Data Server"
  Then the card's badge shows "Upgrading" until the upgrade finishes, however long it takes
  And the badge then changes to "Running"
```

```gherkin
@local
Scenario: [MIGRATE-012] A local operator who returned a computer to an older build is told to update instead of starting on data the build cannot read
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/data-upgrades.test.ts › "a store the server refuses > refuses a store ahead by an upgrade that changed stored data (MIGRATE-012)"
  # Result: passing since 2026-12-10 (integration, a95ee2dd)
  # Coverage: partial. The test reads the state file the card shows; the card's text waits for admin-web's test.
  # Note: The producing path is "starkeep update --platform --to <older commit>" past an upgrade that renamed or moved stored data.
  Given the computer's data holds an upgrade that renames or moves stored data
  And the local operator returned the computer to a build from before that upgrade
  When the local operator presses "Start Data Server"
  Then the Data Server card says "data.db holds upgrade <upgrade>, which this build does not know. Run `starkeep update --platform`."
  And the local operator finds "data.db" unchanged, and no data server process running
```

```gherkin
@local
Scenario: [MIGRATE-013] A local operator who returned a computer to an older build across an upgrade that only added tables starts the data server normally
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/data-upgrades.test.ts › "a store the server refuses > starts on a store ahead by an upgrade that only added (MIGRATE-013)"
  # Result: passing since 2026-12-10 (integration, a95ee2dd)
  # Coverage: partial. The test checks the server serves; the card's badge waits for admin-web's test.
  Given the computer's data holds an upgrade that only adds tables or columns
  And the local operator returned the computer to a build from before that upgrade
  When the local operator starts the data server
  Then the Data Server card shows "Running"
  And the member's apps on the computer show the same documents as before
```

```gherkin
@local
Scenario: [MIGRATE-014] A local operator whose upgrade fails reads the reason on the card, and the next start tries again
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/data-server-card.test.ts › "the Data Server card > says why the upgrade failed, and leaves the start to the operator (MIGRATE-014)"
  # Test: packages/storage-sqlite/__tests__/migrations-runner.test.ts › "a store that stopped during an upgrade > reports a failed upgrade by its ID and reason, and retries it at the next open (MIGRATE-014)"
  # Test: apps/local-data-server/__tests__/integration/data-upgrades.test.ts › "a store the server refuses > tries again at the next start once the cause is gone, and clears the failure the card shows (MIGRATE-014)"
  # Test: packages/storage-sqlite/__tests__/migrations-files.node.test.ts › "the copy before an upgrade that changes stored data > stops the upgrade before any change when the disk is full, and keeps an earlier copy"
  # Result: passing since 2026-12-11 (unit, c5a981ba)
  # Coverage: partial. The tests fail the upgrade with a missing table, a stand-in for a full disk and a refused start, and derive the card from the state file rather than rendering the page.
  Given the computer's disk fills up while the data server upgrades its data
  When the local operator presses "Start Data Server"
  Then the Data Server card says "Upgrade <upgrade> failed: database or disk is full. Free some space, then start Starkeep again."
  And after the local operator frees disk space and presses "Start Data Server" again, the card shows "Running"
```

```gherkin
@local
Scenario: [MIGRATE-029] A local operator who updates the computer from the terminal reads what the start did to the computer's data
  # Intent: confirmed
  # Test: packages/cli/__tests__/start-data-server.test.ts › "starting the local data server > says what the start did to the computer's data before it says Started (MIGRATE-029)"
  # Test: packages/cli/__tests__/start-data-server.test.ts › "starting the local data server > ends the start with the failed upgrade's message (MIGRATE-029)"
  # Test: packages/operator/__tests__/data-server-state.test.ts › "the data server's state file > holds the data's lines once the data is ready, for the terminal that started the server (MIGRATE-029)"
  # Test: apps/local-data-server/__tests__/integration/data-upgrades.test.ts › "a first start > creates the store at the newest upgrade and reports the sync version (MIGRATE-002, SYNC-081)"
  # Result: passing since 2026-12-10 (unit, ff102ca6)
  # Coverage: partial. The CLI test stands in for the start, and no test runs an upgrade longer than the start's 20-second wait for the port.
  # Note: Review 3's finding J (2026-12-10). The start waits while the state file says the data server upgrades, so a long upgrade gets no "Started" before it ends, and a failed one ends the start with the upgrade's message.
  Given the build the local operator just installed holds an upgrade the computer's data lacks
  When the local operator runs `starkeep update --platform --local`
  Then the output says "data.db: upgraded <from> → <upgrade>." before it says "Started data-server"
  And the output says "Started data-server" only once the upgrade has finished, however long it takes
  And when the upgrade fails, the command prints "Upgrade <upgrade> failed: <reason>." and exits with status 1
```

## Upgrades on a phone

```gherkin
@mobile
Scenario: [MIGRATE-015] A member who opens Photos after an update that changes its stored data finds every photo
  # Intent: confirmed
  # Out of scope: 2026-12-09. The test lands with PR A-apps in starkeep-apps, after core's release 1, because committed app code uses published core.
  # Result: no test yet
  # Note: Photos copies the phone's database before an upgrade that renames or moves stored data, and keeps the copy until the next launch that opens the library.
  Given the new version of Photos holds an upgrade the phone's data lacks
  When the member opens Photos for the first time after the update
  Then Photos shows every photo it showed before the update
  And photos taken on the phone after the update reach the member's computer
```

```gherkin
@mobile
Scenario: [MIGRATE-016] A member whose phone closed Photos during an upgrade finds every photo once at the next launch
  # Intent: confirmed
  # Out of scope: 2026-12-09. The test lands with PR A-apps in starkeep-apps, after core's release 1, because committed app code uses published core.
  # Result: no test yet
  Given the phone closed Photos while Photos was upgrading its data
  When the member opens Photos again
  Then Photos shows every photo once
```

```gherkin
@mobile
Scenario: [MIGRATE-017] An app developer's own upgrades run once, after the platform's upgrades of the same launch
  # Intent: confirmed
  # Test: packages/storage-sqlite/__tests__/migrations-runner.test.ts › "an app's own upgrades > run after the platform's upgrades of the same open, see their values, and run once (MIGRATE-017)"
  # Result: passing since 2026-12-10 (unit, 88f30e0b)
  # Note: An app registers its upgrades under its own name, such as "example/0001", for tables the app keeps on the phone.
  Given an app developer's phone app registers the upgrade "example/0001" for one of its own tables
  And the app's new version also brings a platform upgrade that rewrites the platform's stored values
  When a member opens the app for the first time after the update
  Then the app's upgrade receives the platform's rewritten values
  And the app's upgrade does not run again at the next launch
```

## Required versions in the cloud

```gherkin
@cloud
Scenario: [MIGRATE-018] A cloud operator whose checkout is older than the cloud's database by an upgrade that changed stored data is told to update this checkout
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-database-version.test.ts › "the cloud sections' database check > names the upgrade this checkout does not know, and the command (MIGRATE-018)"
  # Result: passing since 2026-12-10 (unit, 88f30e0b)
  Given another computer's update upgraded the cloud's database with an upgrade that renames or moves stored data
  And this computer's checkout predates that upgrade
  When the cloud operator opens admin-web's cloud sections on this computer
  Then admin-web says "The cloud database holds upgrade <upgrade>, which this checkout does not know. Run `starkeep update --platform`."
```

```gherkin
@cloud
Scenario: [MIGRATE-019] A cloud operator whose checkout needs a newer cloud database is told the command, not a database error
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-database-version.test.ts › "the cloud sections' database check > names the upgrade the cloud database lacks, and the command, with no database error (MIGRATE-019)"
  # Test: apps/admin-web/__tests__/cloud-database-version.test.ts › "the cloud sections' database check > sends a cloud from before the ledger to the command without naming a missing upgrade (MIGRATE-019)"
  # Test: packages/operator/__tests__/cloud-apps-behind.test.ts › "the cloud's app list > names the command when the cloud database lacks the registry's new name (MIGRATE-019)"
  # Result: passing since 2026-12-11 (unit, c5a981ba)
  # Note: A cloud whose database records no upgrade yet, as every cloud does before its first update with this build, reads "The cloud database needs its first upgrade. Run `starkeep update --platform`." instead.
  Given this computer's checkout holds an upgrade that the cloud's database lacks
  When the cloud operator opens admin-web's cloud sections on this computer
  Then admin-web says "The cloud database is at <old upgrade> and this build needs <new upgrade>. Run `starkeep update --platform`."
  And admin-web shows no database error
```

```gherkin
@cloud
Scenario: [MIGRATE-031] A cloud operator who installs an app from a checkout that needs a newer cloud database is told the command, not a database error
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/integration/registry-pglite.test.ts › "a cloud database on release 1 > answers every registry call with the command, not a database error (MIGRATE-031)"
  # Result: passing since 2026-12-11 (integration, b85b64cc)
  # Coverage: partial. The test calls the app registry that an install and an uninstall read first, not the CLI.
  Given this computer's checkout holds an upgrade that the cloud's database lacks
  When the cloud operator installs or uninstalls a cloud app from this computer
  Then the output says "The cloud database needs an upgrade before this checkout can use it. Run `starkeep update --platform`."
  And the cloud keeps its apps as they were
```

```gherkin
@cloud
Scenario: [MIGRATE-020] A cloud operator whose checkout is older than the cloud's database by an upgrade that only added tables works as before
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-database-version.test.ts › "the cloud sections' database check > lists the cloud's apps as before when the database is ahead by upgrades that only add tables (MIGRATE-020)"
  # Result: passing since 2026-12-10 (unit, 88f30e0b)
  # Coverage: partial. The test covers the apps list; the users list reads no ledger.
  Given the cloud's database holds an upgrade that only adds tables or columns
  And this computer's checkout predates that upgrade
  When the cloud operator opens admin-web's cloud sections on this computer
  Then admin-web lists the cloud's apps and users as before
```

```gherkin
@cloud
Scenario: [MIGRATE-021] A cloud operator whose cloud data server needs a newer database reads the command in the cloud's log, not a database error
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-platform-state.test.ts › "a database that disagrees with the build > answers 503 and logs the command once, not a database error (MIGRATE-021)"
  # Result: passing since 2026-12-10 (unit, 88f30e0b)
  # Note: The producing path is a cloud data server deployed without its database upgrade, such as an upgrade that failed before the deploy finished.
  Given the cloud data server runs code that needs an upgrade the cloud's database lacks
  When a member opens a cloud app
  Then the cloud operator finds in the cloud data server's log "The cloud database is at <old upgrade> and this build needs <new upgrade>. Run `starkeep update --platform`."
  And the log holds no database error for the member's request
```

## During the cloud's upgrade

```gherkin
@cloud
Scenario: [MIGRATE-022] A member using a cloud app while the cloud upgrades finds the app working again afterwards without a reload
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-platform-state.test.ts › "the maintenance flag > answers a cloud app's data routes again once the flag clears, with no step from the app (MIGRATE-022)"
  # Result: passing since 2026-12-10 (unit, 88f30e0b)
  # Coverage: partial. The test covers the cloud data server's answers during and after the flag; Photos' own message belongs to starkeep-apps.
  # Note: [SYNC-086](sync.md) states what a member's computer and phone do during the upgrade.
  Given a member has Photos open in the cloud
  When the cloud operator's update sets the cloud to upgrading for a few minutes
  Then Photos shows its own message for a cloud it cannot reach while the upgrade runs
  And Photos shows the member's photos again after the upgrade, without a reload
```

```gherkin
@cloud
Scenario: [MIGRATE-032] A member whose background job comes due while the cloud upgrades gets its run after the upgrade
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/dispatcher.test.ts › "while the cloud upgrades > starts no due job and writes nothing, and the first tick afterwards runs it (MIGRATE-032)"
  # Result: passing since 2026-12-11 (integration, b85b64cc)
  # Coverage: partial. The test hands the dispatcher the cloud's state; no test runs a job around a real upgrade.
  # Note: An upgrade runs with the cloud's code from before it, so this holds from the first upgrade after release 2 on.
  Given a member turned on an app's daily job
  And the cloud operator's update holds the cloud at the time the job comes due
  When the update finishes
  Then the job runs within five minutes
  And the job did not run during the upgrade
```

```gherkin
@cloud
Scenario: [MIGRATE-033] A cloud operator whose first update stopped between the cloud's two redeploys finishes the upgrade with the next update
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > a first install that left the cloud on code which needs the upgrade > finishes in the next update without asking again (MIGRATE-033)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > a first install that left the cloud on code which needs the upgrade > stays held when the next update cannot back it up either, and the update says so (MIGRATE-033)"
  # Result: passing since 2026-12-12 (unit, 68d1539f)
  # Coverage: partial. The tests stand in for the cloud; no real cloud from before release 1 stopped there.
  # Note: The first redeploy brings code that answers no member until the upgrade ends, so the next update treats the cloud as one that an earlier update left upgrading ([CLOUD-SETUP-216](cloud-setup.md)). A backup that fails then has the outcomes of [CLOUD-SETUP-233](cloud-setup.md) and [CLOUD-SETUP-235](cloud-setup.md).
  Given a deployment installed before the cloud's database recorded upgrades
  And the cloud operator approved an upgrade that renames or moves stored data
  And that update stopped after the first of two redeploys, before it said "The cloud is upgrading."
  When the cloud operator runs "starkeep update --platform" again
  Then the output says "The cloud is still upgrading from an earlier update. Finishing upgrade <upgrade>."
  And the update asks no question about the upgrade
  And the update takes a backup before the upgrade changes any stored data
  And the output says "The cloud is back in service."
```

```gherkin
@cloud
Scenario: [MIGRATE-034] A cloud operator whose update fails in the first of two redeploys reads whether members' cloud apps already wait
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > a first install that left the cloud on code which needs the upgrade > says that the cloud stays upgrading when that install itself fails behind its deploy (MIGRATE-034)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > a first install that left the cloud on code which needs the upgrade > says nothing of an upgrade when that install fails before its deploy, because the old code serves (MIGRATE-034)"
  # Result: passing since 2026-12-12 (unit, 68d1539f)
  # Coverage: partial. The tests stand in for the cloud.
  # Note: The update asks the cloud which upgrade its code needs. When the cloud gives no answer, the update prints the error alone.
  Given a deployment installed before the cloud's database recorded upgrades
  And the checkout holds an upgrade that renames or moves stored data
  When the cloud operator's update fails in the first of two redeploys, after the cloud runs the new code
  Then the output says "The cloud stays upgrading. Run `starkeep update --platform` again."
  When the update instead fails before the cloud runs the new code
  Then the output names the error and does not say that the cloud stays upgrading
  And members' cloud apps work as before
```

## The move to one place for app tables

One upgrade of the cloud's database moves every cloud app's own tables into one place. Before it, each app took one of the ten places that the database allows.

```gherkin
@cloud
Scenario: [MIGRATE-025] A member finds every app's own rows after the cloud's upgrade moves app tables into one place
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/integration/cloud-app-data-migration.test.ts › "the move of every app's tables into app_data > keeps each table's rows, keys, indexes and rights, and leaves one schema (MIGRATE-025)"
  # Test: packages/admin-installer/__tests__/integration/cloud-app-data-migration.test.ts › "a cloud of release 1 > takes both moves in one run, the second over what the first left (MIGRATE-025)"
  # Test: packages/admin-installer/__tests__/integration/cloud-app-data.test.ts › "an app from before the move to app_data > updates in place, with its rows, its rights and no second index (MIGRATE-025)"
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > every app's rows are in the one place, and each table answers its own app alone (MIGRATE-025, APP-DATA-162)"
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > an install over an app's moved tables keeps their rows and adds no index (MIGRATE-025)"
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > a reinstall finds the rows that the uninstall kept (MIGRATE-025)"
  # Result: passing since 2026-12-12 (aws, 2f202d21)
  # Coverage: partial. The tests read the rows from the database and from the cloud data server; none opens an app's page after the upgrade. The cloud journey uninstalls the app after the upgrade, not before it.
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
  # Test: packages/admin-installer/__tests__/integration/cloud-app-data-migration.test.ts › "the move of every app's tables into app_data > moves a cloud that holds all 10 schemas of the database (MIGRATE-026)"
  # Test: e2e-aws/src/full-database.test.ts › "the move of the apps' tables on a database with no schema left, on a real AWS account > holds every app's rows in app_data, with nothing left behind but the suite's schemas (MIGRATE-026)"
  # Result: passing since 2026-12-12 (aws, 3f231189)
  # Coverage: partial. The cloud suite calls the update's code through the harness and answers no question, and empty schemas fill its database.
  # Note: The upgrade creates no schema before it frees one, so it runs on a database that holds ten schemas.
  Given the cloud's database holds ten schemas, the most it may hold
  When the cloud operator runs "starkeep update --platform" and answers yes
  Then the output ends with "The cloud is back in service."
  And every app's rows and kept data are as they were
```

```gherkin
@cloud
Scenario: [MIGRATE-035] A cloud operator whose cloud apps hold tables that would meet in one place is told so before any change
  # Intent: unclear Q67
  # Test: packages/admin-installer/__tests__/integration/cloud-app-data-migration.test.ts › "a cloud whose tables cannot all have their new names > is refused before any change: two tables with one name (MIGRATE-035)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "the cloud database's upgrade (STA-295) > the move to the common data layout > changes nothing when the database cannot take an upgrade (MIGRATE-035)"
  # Result: passing since 2026-12-12 (integration, 968e7c08)
  # Note: Two app IDs meet only when one holds a double hyphen, such as "planner--daily", and the other app's table holds a double underscore.
  Given the cloud holds an app "planner" with the table "daily__notes" and an app "planner--daily" with the table "notes"
  When the cloud operator runs "starkeep update --platform"
  Then the output says "Upgrade 0003_app_data cannot run: it would give two tables the name planner__daily__notes. Nothing was changed."
  And every cloud app keeps working
  And the command exits with status 1
```

```gherkin
@cloud
Scenario: [MIGRATE-036] A cloud operator who installs an app while the cloud's upgrade moves app tables is refused before any change
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/integration/cloud-app-data.test.ts › "what an install checks in the cloud database > says so while the move still runs, and changes no table (MIGRATE-036)"
  # Result: passing since 2026-12-12 (integration, fd8ac735)
  # Coverage: partial. The test asks the database's check that every install and data deletion makes first, with the move marked as running. No test runs an install beside an upgrade.
  # Note: The same holds after an upgrade that stopped partway, and for the deletion of an uninstalled app's data. An install in the middle of the move would make an app's tables empty, under the names that the move still needs.
  Given an update moves the cloud apps' tables into one place, and has not finished
  When the cloud operator runs "starkeep install <app> --cloud" in another terminal
  Then the output says "The cloud database needs an upgrade before this checkout can use it. Run `starkeep update --platform`."
  And the upgrade finishes with every app's rows as they were
```

```gherkin
@cloud
Scenario: [MIGRATE-037] A cloud operator whose upgrade stops at a second, empty table of an app reads which of the two to drop
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/integration/cloud-app-data-migration.test.ts › "a table that an older install makes again during the move > is the one that the update says to drop, wherever the two tables are (MIGRATE-037)"
  # Test: packages/admin-installer/__tests__/integration/cloud-app-data-migration.test.ts › "a table that an older install makes again during the move > is never named for a drop once it holds rows too (MIGRATE-037)"
  # Result: passing since 2026-12-12 (integration, 58f733bb)
  # Coverage: partial. The tests read the message from the database's upgrade. No test makes the second table with an older release's install, or reads the output of the command.
  # Note: An install from an older checkout makes such a table when it runs during the upgrade. When both tables hold rows, the message names both and says to drop neither.
  Given an upgrade stopped after it moved the table "albums" of the app "photos" with the member's rows
  And an install from an older checkout made an empty table "albums" for "photos" again
  When the cloud operator runs "starkeep update --platform"
  Then the output says that two tables need the name photos__albums, and names both
  And the output says to drop "app_photos"."albums", which has no rows, and to run the update again
  And both tables are as they were
  When the cloud operator drops that table and runs the update again
  Then the output ends with "The cloud is back in service."
  And the app "photos" shows the member's rows as before
```

## The move to the common data layout

```gherkin
@local @cloud @mobile
Scenario: [MIGRATE-023] A member finds every photo and document on every device after the move to the common data layout
  # Intent: confirmed
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > the cloud database keeps every row in its new table, and every key names the new layout (MIGRATE-023)"
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > the member opens every record's file through Drive in the cloud (MIGRATE-023, SHARED-215)"
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > the computer that held release 1's store updates, and its waiting photos reach the cloud (MIGRATE-023, SYNC-087, SYNC-088)"
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > the cleanup deletes the originals, after a copy of a file that arrived since (CLOUD-SETUP-224, SYNC-089)"
  # Result: passing since 2026-12-11 (aws, 0302c7e0)
  # Coverage: partial. Drive in the cloud and a computer open every file; no test opens Photos on a phone.
  Given the cloud operator ran the update that moves the deployment to the common data layout
  And the member's computer and phone then updated
  When the member opens Photos on the computer, Photos on the phone, and Drive in the cloud
  Then each shows every photo and document it showed before the update, each with its original file
```

```gherkin
@local
Scenario: [MIGRATE-024] A local operator finds the computer's stored files in the common data folder after the update
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/data-upgrades.test.ts › "the move to the common data layout > moves the stored files to objects/common-data and keeps the copy until the next start (MIGRATE-024)"
  # Result: passing since 2026-12-11 (integration, b85b64cc)
  Given the local operator updated the computer to the build that moves to the common data layout
  When the local operator starts the data server
  Then the local operator finds the member's stored files under "objects/common-data/" in the data folder, and no "objects/shared/" folder
  And the local operator finds "data.db.before-<upgrade>" beside "data.db"
```

```gherkin
@cloud
Scenario: [MIGRATE-030] A cloud operator's new deployment starts on the common data layout without an upgrade question
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/integration/dsql-migrations.test.ts › "a new cluster whose build holds upgrades that change stored data > runs every upgrade without a question and records that no old layout needs a cleanup (MIGRATE-030)"
  # Test: packages/admin-installer/__tests__/integration/cloud-common-data.test.ts › "the cloud's move to the common data layout > runs on a new cloud with no question and no files to move (MIGRATE-030)"
  # Test: packages/cli/__tests__/cloud-cleanup.test.ts › "starkeep update --cleanup > says that nothing is left on a cloud that never held the old layout (MIGRATE-030)"
  # Result: passing since 2026-12-11 (unit, c5a981ba)
  # Note: A new database never held the old layout, so it has nothing to clean up either.
  Given the cloud operator has no cloud database yet
  When the cloud operator installs the cloud data server
  Then the output says "Cloud database: created at <newest upgrade>." and asks no question about stored data
  And "starkeep update --cleanup" then says "Nothing to clean up: the cloud never held the old layout, or the cleanup already ran."
```
