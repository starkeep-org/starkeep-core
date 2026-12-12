# STA-295 decisions

### STA-295 · step 2 · 2026-12-07 19:36 — where the upgrade scenarios live

- Question: Which scenario file owns store upgrades, version refusals and the move's data outcomes?
- Alternatives: a new file `scenarios/data-upgrades.md` with the reserved `MIGRATE` prefix; spreading them over `local-data-server.md` (computers), `sync.md` (phones) and `cloud-setup.md` (the cloud).
- Choice: The new file, because phone upgrades and the cloud's database record have no owning file, and one file keeps each store's upgrade behaviour side by side. `sync.md` keeps the sync version gate (SYNC-075 to SYNC-088), `cloud-setup.md` keeps the update command's flow (CLOUD-SETUP-211 to CLOUD-SETUP-227), and `shared-data.md` keeps file and public links (SHARED-215 to SHARED-217). The reserved LDS, CLI and APP-DATA ranges stay unused.
- Cost to reverse: low, moving scenarios between files keeps their IDs only if the prefix table moves too.
- Tags: process, scenarios

### STA-295 · step 1 · 2026-12-07 19:36 — scenario IDs in PR B

- Question: Does PR B give the renamed `shared-data.md` a new ID prefix?
- Alternatives: keep the `SHARED` prefix and every ID, renaming only the file to `common-data.md`; introduce a `COMMON-DATA` prefix and renumber.
- Choice: Keep the prefix and IDs, because the standard forbids changing a committed ID and starkeep-apps cites 27 `SHARED-` IDs.
- Cost to reverse: medium, a renumbering touches every cross-repository link.
- Tags: process, scenarios

### STA-295 · step 2 · 2026-12-07 19:36 — wire names for the sync version

- Question: What are the header and the health field that carry the sync version called?
- Alternatives: `Starkeep-Sync-Version` and `syncProtocolVersion`; `X-Starkeep-Sync` and `sync`.
- Choice: `Starkeep-Sync-Version` and `syncProtocolVersion`, because they match the constant `SYNC_PROTOCOL_VERSION` and the existing health field style beside the protocol version.
- Cost to reverse: low before release 1 ships; after it ships, a rename needs a sync version bump.
- Tags: protocol

### STA-295 · step 2 · 2026-12-07 19:36 — copy and the backup's name

- Question: What does a computer and a phone show for the sync gate and a migration, and what is the backup file called?
- Alternatives: the copy in SYNC-075, SYNC-077 to SYNC-079 and MIGRATE-011 ("Update required" with one sentence naming the side to update, "Upgrading" on the badge) and `data.db.before-<migration ID>`; longer explanations and a timestamped backup name.
- Choice: The short copy, by the coordinator's UI copy rules (one short sentence only for a state a user would misread), and a backup name that says which upgrade it precedes.
- Cost to reverse: low, copy and a file name.
- Tags: ui

### STA-295 · step 1 · 2026-12-07 19:36 — admin-web's redeploy and breaking migrations

- Question: May admin-web's cloud redeploy run a pending breaking migration?
- Alternatives: refuse and name `starkeep update --platform` (CLOUD-SETUP-218); let admin-web run the whole breaking flow with its own confirmation and maintenance window.
- Choice: Refuse, because the plan runs release 2 through the command alone, and a second surface doubles the confirmation, the maintenance window and the restore refusal. Additive migrations still run from admin-web's redeploy.
- Cost to reverse: medium, admin-web would need the command's flow.
- Tags: ui, data

### STA-295 · step 1 · 2026-12-07 19:36 — the two bootstrap phases

- Question: How does one checkout pick between the phase-one and the phase-two bootstrap templates?
- Alternatives: phase two only after the cloud ledger records the cleanup (CLOUD-SETUP-226, CLOUD-SETUP-227); a separate release for phase two.
- Choice: Gate on the cleanup, because phase two before the cleanup would deny the cleanup's own deletes under `shared/`, and a separate release adds a third upgrade step for every operator.
- Cost to reverse: low, the planner may still split phase two into a later release.
- Tags: infrastructure

### STA-295 · step 1 · 2026-12-07 19:36 — release 1 and the bootstrap version

- Question: Does release 1 require a bootstrap update?
- Alternatives: no minimum in release 1, so a stack without the output passes (R25); require the first `BOOTSTRAP_VERSION` in release 1.
- Choice: No minimum, because release 1 changes no permission, and STA-148's answered F33 already keeps upgrades free of a required bootstrap step. The check still works without AWS credentials (CLOUD-SETUP-217), because CLOUD-SETUP-162 lets an update go on without them.
- Cost to reverse: low, one constant.
- Tags: infrastructure

### STA-295 · step 1 · 2026-12-07 19:36 — the phone in release 1, and app migrations

- Question: Does release 1 need a Photos mobile change, and which slice builds app-registered migrations?
- Alternatives: a dependent starkeep-apps change after core's release 1 (PR A-apps), with app namespaces in PR A's runner; leave the phone until release 2.
- Choice: PR A-apps with namespaces in PR A, because the plan needs every release-1 device to understand "Update required" before release 2, and the runner's interface for app migrations belongs with the runner.
- Cost to reverse: low.
- Tags: device, process

### STA-295 · step 1 · 2026-12-07 19:36 — user-visible words after the rename

- Question: Which words replace "shared records" in user-visible copy in PR B?
- Alternatives: plain words such as "files" or "library" (Drive's "No shared records yet." becomes "No files yet."); "common records" in the UI.
- Choice: Plain words, because the plan reserves "common data" for code and allows a different end-user label, and UI copy stays minimal.
- Cost to reverse: low, copy.
- Tags: ui

### STA-295 · step 2 · 2026-12-07 19:36 — PR C's scenarios on this branch

- Question: Do PR B's and PR C's scenarios wait for their own branches?
- Alternatives: write PR C's scenarios now, marked `no test yet`, on this branch; write only PR A's.
- Choice: Write them now, because the brief asks for them and the owner's decisions settle their intent. They merge with PR A unless the planner moves them to PR C's branch; CLOUD-RUN-080's path edit waits for PR C, because the scenario passes today.
- Cost to reverse: low, moving scenarios between branches.
- Tags: process, scenarios

### STA-295 · step 1 · 2026-12-07 19:36 — devices that skip release 1

- Question: Should release 2's upgrade warn about devices that never sent a sync version?
- Alternatives: no warning, a non-goal; list such devices in the upgrade's report.
- Choice: No warning, because such a device keeps every change and recovers by updating, and the plan names no such report.
- Cost to reverse: low, an extra report line.
- Tags: data

### STA-295 · step 3 · 2026-12-07 20:02 — late requirement: STA-296 joins STA-295

- Question: Where does the fix for DSQL's limit of 10 schemas, which the owner folded into STA-295 through the coordinator, live?
- Alternatives: a fourth slice, PR D, with requirements R51 to R57 and scenarios APP-DATA-161 to APP-DATA-163, MIGRATE-025 and MIGRATE-026; folding the work into PR C.
- Choice: PR D, because the move of app tables is a separate breaking migration with its own grants and refusals, and PR C stays reviewable. The requirements went into `requirements.md` and the scenarios into `scenarios-later.md` in the same commit as the plan, by section "Requirements that arrive late" of the `development-process` skill. F48 and F49 hold the owner's choices.
- Cost to reverse: low, the slices can merge.
- Tags: data, process

### STA-295 · step 3 · 2026-12-07 20:02 — PR C's and PR D's scenarios leave PR A's branch

- Question: How does PR A's branch pass the merge gate, which allows no related scenario with `# Result: no test yet` unless it is out of scope?
- Alternatives: move PR C's scenarios into `pipeline/sta-295/scenarios-later.md` and write PR D's there; mark them `# Out of scope:` on PR A's branch.
- Choice: Move them, because the scenario standard allows no scenario for a feature that nobody has started, and an out-of-scope line would claim an owner choice that nobody made. The file keeps each block and its section text, so PR C and PR D restore them unchanged. The six Photos-on-a-phone scenarios stay and get `# Out of scope:` with PR A-apps named, after APP-LIFE-293's precedent, because their behaviour ships in release 1.
- Cost to reverse: low, the blocks move back.
- Tags: process, scenarios

### STA-295 · step 3 · 2026-12-07 20:02 — step kinds split between PR A and PR C

- Question: Does PR A ship every step kind, as R4 said?
- Alternatives: PR A ships the database step kinds and PR C ships `moveObjects` and `dropSource` with the code that calls them, and `copyTable` is dropped; PR A ships all eleven kinds.
- Choice: The split, because CLAUDE.md requires built code to be hooked up, and nothing in release 1 calls the object movers or the cleanup. The probe showed that DSQL moves and renames tables and schemas in place, so `copyTable` has no use. R4, R8 and R10 changed in `requirements.md`.
- Cost to reverse: low, the movers can land earlier.
- Tags: process, data

### STA-295 · step 3 · 2026-12-07 20:02 — the bootstrap version output waits for PR C

- Question: Does release 1's bootstrap template add the `BootstrapVersion` output, as R25 said?
- Alternatives: PR A ships the reader, the recording into `config.json` and a minimum of 0, and PR C's phase-one template adds the output and `BOOTSTRAP_VERSION`; PR A adds the output.
- Choice: Wait for PR C, because the probe showed that an output-only template change yields an executable change set, which `starkeep update --platform` treats as a pending bootstrap change. Adding the output in release 1 would force every operator through `--bootstrap`, against the owner's decision that release 1 needs no bootstrap update. R25 changed in `requirements.md`.
- Cost to reverse: low, one template output.
- Tags: infrastructure

### STA-295 · step 3 · 2026-12-07 20:02 — the sync header covers two routes

- Question: Which routes carry and check the sync version, given that starkeep-core holds no capability broker credential route?
- Alternatives: the header on the two sync transports and the gate on `/sync/exchange` and `/files/*`; the header and the gate on every route.
- Choice: The two sync routes, because only the platform's sync clients call them, and a gate on app routes would refuse apps built on an older app-client once release 2 counts a missing header as version 1. R19 changed in `requirements.md`.
- Cost to reverse: low, one route list.
- Tags: protocol

### STA-295 · step 3 · 2026-12-07 20:02 — the guards move into an adopt routine

- Question: What happens to a store whose tables predate the columns that today's temporary guards add?
- Alternatives: an adopt routine runs the old guards, checks the shape and stamps the baseline; the runner refuses such a store, as the owner's plan reads literally.
- Choice: The adopt routine, because an operator who skipped updates since before 2026-11-13 would otherwise have only a fresh start, and the guards add nullable columns without changing a row.
- Cost to reverse: low.
- Tags: data

### STA-295 · step 3 · 2026-12-07 20:02 — consumers require the newest migration they know

- Question: How does each consumer declare the migration it needs (R15)?
- Alternatives: the newest migration in its build; a hand-kept constant per consumer.
- Choice: The newest migration in its build, because a forgotten constant brings back raw SQL errors, and every consumer ships from the checkout that holds the migrations.
- Cost to reverse: low.
- Tags: data

### STA-295 · step 3 · 2026-12-07 20:02 — the local data server reports its upgrade through a state file

- Question: How does the Data Server card learn that the local data server is upgrading, or why it stopped?
- Alternatives: a state file in `STARKEEP_DIR` that the server writes while it migrates and on a failure; binding the port first and answering `/health` with 503.
- Choice: The state file, because admin-web's start button would spawn a second server on a 503, and a failure has to outlive the process that failed.
- Cost to reverse: low.
- Tags: ui, device

### STA-295 · step 3 · 2026-12-07 20:02 — no backup for the browser's copy

- Question: Does a browser's offline copy back up its database before a breaking migration?
- Alternatives: no backup; a `VACUUM INTO` copy in the browser's storage pool.
- Choice: No backup, because the browser's migration runs in one transaction that rolls back whole, and its files stay in the cloud. The copy's unsynced rows survive a failed migration through the rollback.
- Cost to reverse: low, one option.
- Tags: device

### STA-295 · step 3 · 2026-12-07 20:02 — app table names in the one schema

- Question: How are app tables named inside `app_data` (PR D)?
- Alternatives: `<app id>__<table>`; the SQLite form `<app id>_syncable_<table>`.
- Choice: `<app id>__<table>`, because Postgres truncates names at 63 bytes and the shorter separator leaves app IDs up to 36 characters room beside the longest platform table. Install refuses a name that passes 63 bytes or matches another app's table.
- Cost to reverse: low before PR D ships.
- Tags: data

### STA-295 · step 4 · 2026-12-09 22:20 — the bootstrap version check reads config.json only

- Question: Where does `starkeep update --platform` read the bootstrap stack's version (D12, R26)?
- Alternatives: `config.json`'s recorded value only, missing counting as 0; the live stack's output when the terminal has AWS credentials, and `config.json` otherwise, as the first plan said.
- Choice: `config.json` only, because main's `updateBootstrap` already records every known output into `config.json` whenever the stack matches the template or after an apply, and a pending change stops the update before the check. The live read would repeat a describe call that the update's own bootstrap step has just made, and would add a second code path for the same value.
- Cost to reverse: low, one reader.
- Tags: cloud, bootstrap

### STA-295 · step 4 · 2026-12-09 22:20 — the update clears the flag when the pre-upgrade backup cannot start

- Question: When PR C's call to `backUpBeforeUpgrade` returns `BUSY` because another backup runs, does the update keep the cloud upgrading and wait, or clear the flag and stop (STA-309 review 3 item C1)?
- Alternatives: clear the flag, stop with exit 1 and ask the cloud operator to run the update again once the other backup ends; keep the flag set and wait for the other backup, then take the pre-upgrade backup.
- Choice: Clear the flag and stop, because members then lose no service while a backup of unknown length runs, and the outcome matches the owner-confirmed CLOUD-SETUP-251 for a failed backup. The update changed no stored data, so the rerun starts clean. CLOUD-SETUP-229 states the behaviour for PR C.
- Cost to reverse: low, one branch in PR C's update and one scenario.
- Tags: cloud, backup

### STA-295 · step 4 · 2026-12-09 22:20 — the member's message for dropped offline changes waits for PR C

- Question: Which slice builds the member-facing message for changes not yet synced that an upgrade drops (owner's follow-up on F45)?
- Alternatives: PR C, with the first breaking migration, while PR A builds the runner promises and the required `pendingChanges` declaration; PR A, with a test-only migration that drops a kind of change.
- Choice: PR C, because PR A ships no migration that drops anything, and the message's wording depends on what a real migration drops. PR A makes the declaration mandatory, so no breaking migration can ship without stating it. MIGRATE-028 waits in `scenarios-later.md`.
- Cost to reverse: low, the scenario moves back and one UI state lands earlier.
- Tags: device, scenarios

### STA-295 · step 4 · 2026-12-09 22:20 — the flag clears before Drive's redeploy and the backup setup

- Question: Where in main's `applyPlatform` does the update clear the maintenance flag after a breaking migration?
- Alternatives: right after the cloud data server's install and the health and sample-read checks; at the end of the update, after `install-drive` and `ensureBackupsStep`.
- Choice: Right after the checks, because neither Drive's redeploy nor the backup setup reads stored data in the new layout through the gated routes, and members get the cloud back minutes sooner.
- Cost to reverse: low, one call moves.
- Tags: cloud

### STA-295 · step 4 · 2026-12-09 22:20 — the install callers that #271 added refuse a breaking migration

- Question: How do `starkeep cloud domain` and `starkeep cloud cost report`, which run `install-cloud-data-server` since #271, treat a pending breaking migration?
- Alternatives: refuse before any change with CLOUD-SETUP-218's message, as admin-web's redeploy does; run the full D11 flow with its question and maintenance window.
- Choice: Refuse, because a domain or cost-report change should never start a maintenance window as a side effect, and `starkeep update --platform` stays the one command that asks first.
- Cost to reverse: low, the commands pass `allowBreaking` after their own question.
- Tags: cloud, cli

### STA-295 · step 4 · 2026-12-09 23:40 — adopting a store creates baseline tables it lacks

- Question: When a store from before the ledger lacks a baseline table, does adopt refuse the store or create the table (plan D4)?
- Alternatives: create the missing tables with the baseline's `IF NOT EXISTS` statements, and refuse only a store without the records table or its key columns; refuse any store that lacks a baseline table.
- Choice: Create them, because earlier builds added tables over time, and an older store that lacks a later table is a real Starkeep store, not an unknown layout. The records table and its key columns still decide whether a store is Starkeep's (MIGRATE-005, MIGRATE-006).
- Cost to reverse: low, one check in each runner.
- Tags: local, cloud

### STA-295 · step 4 · 2026-12-09 23:40 — the runners' options and the crash test

- Question: How do callers pass the runner's options, and how does the test of a run that stopped stop the run (plan D4, further test F1)?
- Alternatives: one `migrate` option object on the SQLite adapter and on the schema initializer; separate options for the build, the migrations and the backup path. A failing step to stop the run; crash hooks in the runner.
- Choice: One option object and a failing step, because both keep test-only hooks out of the runner, and a failing step leaves the same unfinished ledger row that a crash leaves.
- Cost to reverse: low.
- Tags: tests

### STA-295 · step 4 · 2026-12-09 23:40 — the cloud baseline keeps its guards in place

- Question: Does the cloud's `0001_baseline` fold the `ADD COLUMN IF NOT EXISTS` guards into a separate adopt routine, as the SQLite runner does, or keep them inside the baseline's DDL?
- Alternatives: keep the guards in `applyBaselineDdl`, where the baseline runs them on adopt and they do nothing on a new cluster; move them to an adopt-only routine.
- Choice: Keep them in place, because the DSQL DDL interleaves the guards with backfills and grants in an order the live clusters already ran, and moving them risks a reorder on a live store for no gain. The baseline is released, and later layout changes go into new migrations.
- Cost to reverse: low, the guards move once a second runner needs them.
- Tags: cloud

### STA-295 · step 4 · 2026-12-09 23:40 — the cloud's shape check covers the records table only

- Question: What does the cloud runner check before it stamps a cluster from before the ledger (plan D4)?
- Alternatives: `shared.records` and its key columns; every baseline table and column, as the SQLite runner checks.
- Choice: The records table and its key columns, because the baseline's guards add every later column on adopt, and the full DDL needs DSQL's IAM mappings, which PGlite cannot run, so a full list could not be tested beside the DDL. The integration test runs the check against the cloud's PGlite schema.
- Cost to reverse: low, one list.
- Tags: cloud, tests

### STA-295 · step 4 · 2026-12-09 23:40 — batched cloud steps name their key

- Question: How does a DSQL backfill or key rewrite stay under 3,000 rows per transaction?
- Alternatives: each batched step names its key columns (`key` on `backfill`, already on `rewriteKeyPrefix`), and the runner updates 1,000 rows at a time by key; a cursor over `ctid`, which DSQL does not offer.
- Choice: Name the key, because DSQL tables have primary keys and the statement stays plain SQL. A DSQL backfill without a key fails before any change.
- Cost to reverse: low.
- Tags: cloud

### STA-295 · step 4 · 2026-12-09 23:40 — the early cloud migration runs before the sign-in clients

- Question: Where in `installCloudDataServer` do migrations on an existing cluster run (plan D8, "before `pulumi up`")?
- Alternatives: first, right after the manager role chain, before the sign-in clients and the app role's grants; just before `pulumi up`.
- Choice: First, because a refusal or a failure then leaves every part of the deployment as it was, and the app role, which holds the cluster's admin connect, exists on every existing deployment. A recorded hostname that no longer resolves, left by an uninstall, counts as no cluster, and the migrations run after `pulumi up` on the new one.
- Cost to reverse: low, one block moves.
- Tags: cloud

### STA-295 · step 4 · 2026-12-09 23:40 — migration refusals use the install's existing error codes

- Question: Which operation error codes carry the runner's refusals and failures?
- Alternatives: `REFUSED` for a refusal before any change and `INSTALL_FAILED` for a failed migration; a new code per migration error.
- Choice: The existing codes, because each caller shows the message, and the message names the next step. `starkeep update --platform` reads the ledger itself before the install and never meets `NEEDS_CONFIRMATION`.
- Cost to reverse: low.
- Tags: cloud, cli

### STA-295 · step 4 · 2026-12-09 23:50 — the cloud ledger's statements are plain parameterised SQL

- Question: Do the cloud runner and the ledger and flag reads use Kysely's builder, as the project's rule for new SQL asks, or plain parameterised SQL?
- Alternatives: plain parameterised SQL behind a one-function runner type, which `pg.Pool.query`, a Kysely connection and PGlite all fit; Kysely's builder with a typed database interface for the `platform` tables.
- Choice: Plain SQL, because the cloud data server's bundle, the operator's installer pool and the runner share the reads through `state.ts` without a Kysely instance, and the runner's DDL names tables and columns that come from each migration, which Kysely's builder does not type. Every value travels as a parameter, and every identifier passes a plain-identifier check.
- Cost to reverse: medium, the reads move to Kysely in each caller.
- Tags: cloud

### STA-295 · step 4 · 2026-12-10 00:10 — devices at sync version 1 send no version header

- Question: Do the sync transports send `Starkeep-Sync-Version: 1` on every request in release 1 (plan D13, further test F8)?
- Alternatives: send the header only above version 1; send it always, and add it to the CORS headers both data servers allow.
- Choice: Only above version 1, because a missing header counts as 1 (F44), so the header says nothing new at version 1, while a browser node on an own host that sends it to a cloud from before this release fails the CORS preflight, which breaks SYNC-084 for browsers. Both data servers now allow the header, so the first version above 1 can send it to any cloud updated since. The cloud's gate refuses a missing header exactly as it refuses version 1.
- Cost to reverse: low, one function.
- Tags: sync, device

### STA-295 · step 4 · 2026-12-10 00:50 — the cloud serves as before when it cannot read its platform state

- Question: What does the cloud data server answer when its read of the maintenance flag and the ledger fails (plan D9, D10)?
- Alternatives: serve the request as before the ledger, and log the failure; answer 503 until the read succeeds.
- Choice: Serve as before, because a failed read almost always means the database itself is failing, and the route then fails with today's error, while a 503 would turn a passing glitch in the read into an outage of every route. The update waits one cache period after it sets the flag, so a short read failure leaves at most a few requests through during an upgrade, and those meet the old layout or a clear database error.
- Cost to reverse: low, one branch in `platform-state.ts`.
- Tags: cloud

### STA-295 · step 4 · 2026-12-10 00:50 — the cloud's tests start at the current platform state

- Question: How do the cloud data server's existing handler tests, which script every AWS call, meet the new read of the platform state?
- Alternatives: a setup file that answers every test with the build's current ledger and no flag, through a test seam in `platform-state.ts`; a mock of the read in each test file.
- Choice: The setup file, because no existing test is about the platform state, and a per-file mock would touch 28 files. Tests of the state set their own reader.
- Cost to reverse: low.
- Tags: tests

### STA-295 · step 4 · 2026-12-10 02:10 — the computer's gate reads the cloud's root health, and "Sync now" asks at once

- Question: Which health route does the local data server's sync version gate read, and how does a person's "Sync now" meet a closed gate (plan D13)?
- Alternatives: the cloud's root `/health`, which needs no credential and touches no database, with "Sync now" asking it at once; the Drive channel's app-scoped health, which signs as Drive and opens a database connection on every poll.
- Choice: The root health, because it is the cheapest read, answers the same version, and keeps the gate working while the machine is signed out. "Sync now" refreshes the gate rather than waiting out the minute, because a person who presses it after updating expects sync to resume. The supervisor's test of channel credentials now leaves the root health out, since it is no channel.
- Cost to reverse: low, one URL.
- Tags: sync

### STA-295 · step 4 · 2026-12-10 03:00 — the install announces the redeploy after the database's line

- Question: How does `starkeep update --platform` print "Cloud database: upgraded …" before "Redeploying the cloud data server …" (CLOUD-SETUP-211), when the migrations run inside the install?
- Alternatives: the CLI passes the redeploy line to the install, which prints it once the existing cluster's migrations ran; the CLI runs the migrations itself before the install, which needs the install's role chain in the CLI; the CLI keeps printing the line first, against the scenario.
- Choice: The install prints the line the CLI passes, from a hook that the install calls after the early migration. The migrations keep one home, and admin-web's redeploy is unchanged.
- Cost to reverse: low.
- Tags: cli, install

### STA-295 · step 4 · 2026-12-10 03:00 — a held cloud that does not answer stays upgrading

- Question: What does the update do when the cloud fails its health and sample read after an upgrade that changes stored data (plan D11 step 6)?
- Alternatives: keep the flag set and exit 1 with the command to run again; clear the flag anyway.
- Choice: Keep the flag and exit 1, because a cloud that cannot read its data should not serve members, and the next update finishes from the flag (CLOUD-SETUP-216).
- Cost to reverse: low.
- Tags: cli

### STA-295 · step 4 · 2026-12-10 03:00 — `cloud domain` and `cloud cost report` refuse while the flag is set too

- Question: Should the two other callers of the install refuse only a pending breaking migration, or also a flag an earlier update left?
- Alternatives: refuse both; refuse the pending migration only and let the install run under a held cloud.
- Choice: Refuse both with "This update changes stored data. Run `starkeep update --platform`.", because only that command finishes a held upgrade and clears the flag.
- Cost to reverse: low.
- Tags: cli

### STA-295 · step 4 · 2026-12-10 03:00 — CLI tests read a stand-in cloud database through a global key

- Question: How do the CLI's unit tests keep every update path from opening a DSQL connection?
- Alternatives: a stand-in that the shared setup places under a `globalThis` symbol, which `cloud-database.ts` reads; a `vi.mock` in each of the many test files that reach an update; a setter that the setup imports, which loads the module before the test files' mocks and breaks them.
- Choice: The global key, set in `__tests__/setup.ts`, with a ledger at the checkout's newest migration by default.
- Cost to reverse: low.
- Tags: tests

### STA-295 · step 4 · 2026-12-10 03:40 — admin-web reads the sync wait from the local health, and the state file through the daemon status route

- Question: How does admin-web's Data Server card learn that sync waits for an update, and that the server upgrades or failed to?
- Alternatives: the local data server's health adds `updateRequired`, and the daemon status route adds the state file, so the card reads two routes it already calls; a new admin route that signs as an app to read `/sync/status`.
- Choice: The two existing routes. The card shows "Upgrading" only while the process runs, so a file a killed process left reads "Offline", and the next start finishes the upgrade. The card hides "Start Data Server" while it upgrades.
- Cost to reverse: low.
- Tags: admin-web

### STA-295 · step 4 · 2026-12-10 03:40 — admin-web's cloud list refuses a database on other upgrades with 409

- Question: Where do admin-web's cloud sections check the cloud database's upgrades (MIGRATE-018 to MIGRATE-020)?
- Alternatives: the cloud apps list route reads the ledger first and answers 409 with the message, which the Cloud Apps section shows; a separate status route that every cloud section reads.
- Choice: The list route, because every cloud section waits on its answer already. A cloud from before the ledger gets MIGRATE-019's message, since `starkeep update --platform` stamps it.
- Cost to reverse: low.
- Tags: admin-web

### STA-295 · step 4 rework · 2026-12-10 05:30 — a cloud from before the ledger takes two installs before a breaking upgrade

- Question: How does one `starkeep update --platform` take a cloud that skipped release 1 through an upgrade that changes stored data (R59, F49), when the cloud's code from before release 1 never reads the maintenance flag and the flag's table does not exist yet (review 1, finding A)?
- Alternatives: (1) the update runs a first install that stamps the baseline, runs the upgrades before the breaking one and deploys this checkout's code, which holds the cloud while the database is behind (MIGRATE-021); then it sets the flag and runs a second install with the breaking upgrade; (2) the runner creates the flag's table and runs the breaking upgrade in the one install, while the old code keeps serving against the changed layout until `pulumi up` replaces it; (3) refuse and ask the operator to update twice, against F49.
- Choice: (1). It keeps F49's single command and R27's window: members meet a 503 for the whole upgrade, never the old code against a new layout. The cost is a second deploy for that one case, which is quick because the code is unchanged. The question still comes before any change (CLOUD-SETUP-213). A run that stops between the installs leaves a stamped cloud on the new code, and the next update asks again and finishes.
- Cost to reverse: low; the runner's `stopBeforeBreaking` option and one branch of `applyPlatform`.
- Tags: cli, install, migrations

### STA-295 · step 4 rework · 2026-12-10 05:30 — the platform-state cache keeps the last state after a failed read

- Question: What does the cloud data server's per-container cache answer after a failed read of the flag and the ledger (plan F10; decision "the cloud serves as before when it cannot read its platform state"; review 1, finding D)?
- Alternatives: keep the last state and wait out the cache period before the next read, serving as before only when no read ever succeeded; return null and retry on every request, as before.
- Choice: Keep the last state and stamp the attempt, as F10 says. A database fault then costs one connection attempt per container per period, not one per request. A container with no successful read still serves as before, so the earlier decision holds for that case; an upgrading cloud stays held through a passing read failure.
- Cost to reverse: low.
- Tags: cloud

### STA-295 · step 4 rework · 2026-12-10 05:30 — "Update required" and "Reload" live in each app; STA-345 holds the browser apps

- Question: Where do the offline copy's "Update required" and "Reload" live (plan D13 and step 17 named core's offline shell; review 1, finding C)?
- Alternatives: each app renders them from the offline copy's `update-required` status; core's shell renders a banner into every app's page.
- Choice: Each app. The shell registers a service worker and renders nothing, and apps own their UI copy and styling. Photos mobile's banner stays in PR A-apps (R14). STA-345 adds the state to the example app and every other offline-ready browser app; SYNC-085's coverage line names it.
- Cost to reverse: low.
- Tags: app-client, apps

### STA-295 · step 4 rework · 2026-12-10 05:30 — a store from before the ledger "needs its first upgrade"

- Question: What does admin-web say about a cloud whose database records no upgrade yet, as every cloud does between an operator's `git pull` and the next `starkeep update --platform` (review 1, finding E)?
- Alternatives: "The cloud database needs its first upgrade. Run `starkeep update --platform`."; keep "is at no upgrade and this build needs 0001_baseline", which reads as an error on release 1's most common path; list the apps as before and say nothing.
- Choice: The first sentence. It names the command without suggesting damage. Listing as before would read a layout the checkout has not confirmed, which MIGRATE-019 rules out. MIGRATE-019's note records the sentence.
- Cost to reverse: low.
- Tags: admin-web, copy

### STA-295 · step 4 rework 2 · 2026-12-10 07:00 — the update deploys first whenever the cloud's code does not read the flag

- Question: How does `starkeep update --platform` decide to run the first of two installs before a breaking upgrade, when a first install that stopped after its migrations leaves a ledger beside code that never reads the flag (review 2, finding F)?
- Alternatives: (1) ask the cloud's `/health`: code that reports `syncProtocolVersion` reads the flag, because both arrived in one change, and a failed probe takes the two-install path; (2) check the deployed record's commit for `packages/admin-installer/src/dsql-migrations/catalog.ts` with `git ls-tree`, which needs the commit in this checkout and a readable deploy record; (3) record in the ledger whether the code deployed, which writes a new kind of row.
- Choice: (1), together with the absent ledger. It asks the running code itself, needs no git history and no new state, and a probe that fails costs only a second, quick deploy. The ledger still forces the first install, because a cloud with no ledger has no flag table. The decision "a cloud from before the ledger takes two installs before a breaking upgrade" keeps its flow; only the trigger changes. CLOUD-SETUP-230 states the recovered path.
- Cost to reverse: low; one probe in `cloud-database.ts`.
- Tags: cli, install

### STA-295 · step 4 rework 2 · 2026-12-10 07:00 — the window's S3 and dispatcher gap and the update's sample read wait for PR C

- Question: Do review 2's findings G (the flag holds no S3 availability events or jobs dispatcher) and H (the sample read names `shared.app_registry`) need code in PR A?
- Alternatives: fix both in PR A; record both as PR C's work, since release 1 ships no breaking migration and no move of `shared`.
- Choice: Record both in plan section "Outline: PR C, the breaking migration and the prefix move" and in `scenarios-later.md`. Neither fix is trivial: G is a design choice between holding the S3 path and narrowing R27, and H's new read must follow the layout PR C introduces.
- Cost to reverse: low.
- Tags: cloud, cli

### STA-295 · step 4 rework 3 · 2026-12-10 12:00 — the cloud's return to service is stated by its place, not as the last line

- Question: CLOUD-SETUP-214, 216, 228 and 230 said the output "ends with 'The cloud is back in service.'", but the flag clears before Drive's redeploy and the backup step, which print after it (review 3, finding I). Which changes, the wording or the flag's place?
- Alternatives: reword the Then clauses to say the line comes once the cloud data server serves again, before Drive's redeploy; clear the flag after Drive and the backups so the line is last, which the decision "the flag clears before Drive's redeploy and the backup setup" rejected; mark the scenarios `@intent:unclear` for the owner.
- Choice: Reword, and keep `# Intent: confirmed`. The person experiences the same thing the owner confirmed: the cloud answers again after the redeploy and the read. CLOUD-SETUP-214's "until the update ends" became "until the upgrade finishes" for the same reason. The CLI tests of 216, 228 and 230 now give the stand-in cloud a Drive to redeploy and check that the line comes before it.
- Cost to reverse: low.
- Tags: scenarios, cli

### STA-295 · step 4 rework 3 · 2026-12-10 12:00 — the local start waits for the data's upgrade and prints its lines

- Question: `starkeep update --platform --local` reported "Started" after 20 seconds while an upgrade still ran, and printed nothing about the data (review 3, finding J). Fix it in PR A or in PR C?
- Alternatives: (1) in PR A: the data server writes `{state:"ready", lines}` to its state file before it listens; the shared start keeps waiting past its 20 seconds while the file says `upgrading`; the CLI's start prints the data's lines before "Started", and a failed start shows the upgrade's message instead of the log's tail; (2) record it for PR C, whose key rewrite is the first long upgrade.
- Choice: (1). The fix is four small edits in the start path admin-web and the CLI share, and a failed start already exits 1 through `restartPlatformServices`. The data server no longer clears the state file once it listens; a "ready" file reads as no state on the Data Server card. MIGRATE-029 states the terminal's side; no test runs an upgrade past the 20 seconds.
- Cost to reverse: low.
- Tags: cli, local-data-server, operator

### STA-295 · step 4 rework 3 · 2026-12-10 12:00 — less copy on the card and the two-install path

- Question: Do the Data Server card's "Upgrading this computer's data." and the second "Redeploying the cloud data server…" line stay (review 3, finding K)?
- Alternatives: keep both; drop the card's sentence and leave the description empty while the badge says "Upgrading"; print the redeploy line once, at the first install, on the two-install path.
- Choice: Drop the sentence with an empty description, not the offline sentence, and print the redeploy line once. The owner wants minimal UI copy; the badge and "The cloud is upgrading." say the rest. Both changes are in the PR description's Risk Areas for the owner's visual review.
- Cost to reverse: low.
- Tags: admin-web, cli, copy

### STA-295 · step 4 rework 4 · 2026-12-10 02:13 — the early cloud migration connects as admin through install-ddl

- Question: Tier 3 refused every install on an existing cluster, because the early migration connected as the DSQL `admin` through the cloud data server's role, which holds only `dsql:DbConnect` until step 2 attaches `temp-install-cloud-data-server`. Which principal runs the migrations before the deploy?
- Alternatives: (1) the install-ddl role, under `temp-install-ddl-cloud-data-server`, which Manager attaches before the migrations and detaches right after them in every outcome; (2) attach `temp-install-cloud-data-server` before the early migration, which moves the wide provisioning policy, with its 60-second wait, ahead of a step meant to change nothing when it refuses; (3) give the cloud data server's role `DbConnectAdmin` standing, which `docs/data-roles-and-permissions.md` rules out.
- Choice: (1). It follows the document's "Install-DDL role" rule: install-ddl is the identity meant to connect as PG admin, under a small temporary policy held only for the DDL. The admin connection lasts the migrations, and the policy is gone before the sign-in clients, the role update and `pulumi up` start. Each attempt assumes a new session and retries DSQL's "access denied" while IAM propagates, as the app installs' DDL does. The new cluster's migrations still run in step 5 as the cloud data server's role inside its temporary policy, as on main. The document now names both paths, and review 1's reachability row names the install-ddl chain; its least-authenticated caller, the operator's admin session, is unchanged.
- Why the tests missed it: the unit tests mock the role chain and every connect succeeds; the integration tests run the migrations on PGlite, which has no IAM; tier 3's cold install takes the new-cluster path. Nothing modelled which IAM action a principal held at the moment of the admin connect. `early-cloud-migration.test.ts` now models it with the real temporary policy documents: the connect succeeds only for a role holding `dsql:DbConnectAdmin` from a policy attached before the session. The test fails on the old chain to the cloud data server's role.
- STA-346 (DSQL "access denied" read as an expired sign-in) stays its own ticket: the fix lies in the CLI's credential-failure signatures, which this rework does not touch.
- Cost to reverse: low; one module.
- Tags: admin-installer, iam, install

### STA-295 · step 3 (PR B) · 2026-12-10 14:44 — names bound to stored names

- Question: How does PR B name an identifier whose value is, or which refers to, a stored or deployed name that keeps `shared` until PR C?
- Alternatives: rename every identifier to the new term and keep every value; keep the old spelling for every identifier near a stored name; rename identifiers that mean the concept (keeping their values), and keep the spelling of identifiers bound one to one to a stored table or a deployed resource.
- Choice: The third, because a concept name such as `commonDataObjectPrefix` lets PR C change only the value, while a name such as `sharedFilePathFunctionCode` or `sharedRecordsIndexes` should move with the resource or table it names. `SHARED_DIGEST_SCOPE` becomes `COMMON_DATA_DIGEST_SCOPE` with the wire value `"shared"`, because a new value needs a sync version bump.
- Cost to reverse: low, identifier names only.
- Tags: naming, data

### STA-295 · step 3 (PR B) · 2026-12-10 14:44 — the cloud schema's setup functions

- Question: What do `initializeSharedSchema`, `applySharedSchema` and the PGlite helper `createSharedSchema` become?
- Alternatives: `initializeCommonDataSchema` and its siblings; `initializeCloudSchema`, `applyCloudSchema` and `createCloudSchema`.
- Choice: The cloud names, because the functions create four schemas and the platform tables, and PR C moves the platform tables out of `shared`, so a common-data name would mislead.
- Cost to reverse: low.
- Tags: naming

### STA-295 · step 3 (PR B) · 2026-12-10 14:44 — compound names in identifiers

- Question: Which compound does an identifier use, given that R34 forbids a plain `common`?
- Alternatives: `CommonData…` everywhere; `CommonRecord…` for one-record things and `CommonData…` for the set, its queries and its plane.
- Choice: The split, because R33 already fixes `CommonDataQueryPlan` for the set, and a route or store that handles one record reads better as `CommonRecordRouteContext` than as `CommonDataRecordRouteContext`.
- Cost to reverse: low.
- Tags: naming

### STA-295 · step 3 (PR B) · 2026-12-10 14:44 — renamed exports ship without aliases

- Question: Do the published packages keep deprecated aliases for the renamed exports?
- Alternatives: rename outright with a minor bump in each package's changeset; keep the old names as deprecated aliases for one release.
- Choice: Rename outright, because the owner's rule removes retired designs outright, the old package versions stay on npm for consumers that do not upgrade, and the dependent starkeep-apps change switches names in a few files.
- Cost to reverse: low, an alias is one line per name in a patch release.
- Tags: api, release

### STA-295 · step 3 (PR B) · 2026-12-10 14:44 — the new package's version line

- Question: Where does `@starkeep/common-data-api` start its versions?
- Alternatives: continue the old package's version line, with the folder's `CHANGELOG.md` moving along; start at 0.1.0 with a new changelog.
- Choice: Continue the line, because a consumer who switches packages then sees a newer version and the full history, and `git mv` keeps the changelog with no extra step.
- Cost to reverse: low before the first publish.
- Tags: release

### STA-295 · step 3 (PR B) · 2026-12-10 14:44 — PR B merges after release 1 is on npm

- Question: May PR B merge before the owner publishes release 1?
- Alternatives: merge only after release 1 is published, so release 1's changesets are consumed and PR B never edits them; merge earlier and rewrite the pending changesets to the new package name.
- Choice: After the release, because PR A must release alone, and a rewrite of release 1's changesets would put the rename into release 1.
- Cost to reverse: low, a scheduling rule.
- Tags: release, process

### STA-295 · step 3 (PR B) · 2026-12-10 14:44 — wording of the copy that said "shared with other apps"

- Question: What replaces "Records {name} shared with other apps stay." in admin-web's uninstall and delete-data dialogs and in the delete-data command output, and "shared-data UI" on Drive's card?
- Alternatives: "Files {name} added to Drive stay." and "File browser, installed with the core."; "{name}'s common records stay."; "Records other apps can read stay."
- Choice: The Drive wording, because R36 asks for plain words, Drive is where a person finds those records, and the copy stays short. Copy about person-to-person sharing keeps "shared".
- Cost to reverse: low, copy.
- Tags: ui

### STA-295 · step 3 (PR B) · 2026-12-10 14:44 — tier 3 extended for a rename

- Question: Does a behaviour-neutral rename need tier 3 extended as well as tier 3 standard?
- Alternatives: standard only, because nothing deploys differently; standard and extended, because PR B edits install and delete-data code.
- Choice: Both, because the project profile runs the extended tier on any change to install or delete-data code, and PR B renames the cloud schema's setup function on the install path and changes the delete-data output. The custom-domain tier does not run, because PR B leaves the domain code alone.
- Cost to reverse: low.
- Tags: tests

### STA-295 · step 3 (PR B) · 2026-12-10 14:44 — starkeep-apps' links to the scenario file

- Question: How do starkeep-apps' 27 links to `scenarios/shared-data.md` survive the file's rename?
- Alternatives: the dependent starkeep-apps change updates the links and merges right after PR B; core keeps a stub `shared-data.md` that points to `common-data.md`.
- Choice: The dependent change, because a stub area file without scenarios breaks the scenario folder's rules, and the links are documentation that a short gap does not harm.
- Cost to reverse: low.
- Tags: scenarios, process

### STA-295 · step 4 (PR B) · 2026-12-10 15:05 — commits joined

- Question: Does PR B keep the plan's nine code commits, or join neighbours?
- Alternatives: one commit per plan step 2 to 9; join steps 3 and 4 (the storage and sync layer), and steps 5 to 8 (the clients, servers, suites and copy).
- Choice: Join them, as section "Commit order" allows, because the identifier renames cross those packages' call sites and each joined commit still builds and passes alone. The package rename and the docs keep their own commits.
- Cost to reverse: low, history only.
- Tags: process

### STA-295 · step 4 (PR B) · 2026-12-10 15:05 — local names and abbreviations

- Question: Which names outside the plan's identifier map change, and which stay?
- Alternatives: rename only the mapped names; rename every local name in the common-data sense too.
- Choice: Rename local names in the common-data sense (`sharedKey`, `sharedObject`, `sharedFile`, `JourneySharedFile`, `sharedRecordId` and similar become `commonData…` or `commonRecord…`), and keep names in the ordinary sense (`sharedTime`, `sharedApp` in the edge function code, `sharedContentOf`, `fromSharedPage`). `sharedDirs` in the local cutover script stays, because it lists the stored `objects/shared` folder. The test abbreviations SR, AR and AW in sync-engine stay, because they label test titles across many files and carry no user-facing meaning.
- Cost to reverse: low, names only.
- Tags: naming

### STA-295 · step 4 (PR B) · 2026-12-10 15:05 — copy outside the plan's table

- Question: What replaces the copy that the plan's table missed: Drive's page description "Unified view of all your shared data." and the cloud install's log lines "Initializing shared schema…" and "Shared schema initialized."?
- Alternatives: the plan's plain words ("files", "cloud schema"); "common data".
- Choice: "Unified view of all your files.", "Initializing the cloud schema…" and "Cloud schema initialized.", by R36's plain words and the renamed `initializeCloudSchema`.
- Cost to reverse: low, copy.
- Tags: ui

### STA-295 · step 6 (PR B) · 2026-12-10 — the moved changelog takes the new package's heading

- Question: Does `packages/common-data-api/CHANGELOG.md` keep the heading `# @starkeep/shared-space-api` (review 1, finding A)?
- Alternatives: keep the file as history, unchanged; change the heading to `# @starkeep/common-data-api` and add one line saying the versions up to 0.11.0 shipped as `@starkeep/shared-space-api`.
- Choice: The new heading and the line (coordinator decision, 2026-12-10), because changesets adds each new entry under the existing heading, so the old heading would label 0.12.0 with the old name. Changesets 8.1.1 inserts a new entry before the first version heading, so the line stays directly under the heading. The version entries stay unchanged.
- Cost to reverse: low, two lines.
- Tags: release

### STA-295 · step 6 (PR B) · 2026-12-10 — no third review for PR B

- Question: Does PR B get a third review, as PR A did?
- Alternatives: a third reviewer before tier 3; tier 3 after two reviews.
- Choice: Two reviews, because PR B changes no behaviour, both reviews ran the stored-name guards and found no stored or wire change, and tier 3 runs the deployed paths.
- Cost to reverse: low, a review can run before the merge.
- Tags: process

### STA-295 · step 3 (release 2) · 2026-12-11 13:32 — one branch for planning PR C and PR D

- Question: Do PR C and PR D take one branch or two while they are planned? They release together in release 2, both change the DSQL schema layout, and the owner asked the coordinator to decide on combining once work starts.
- Alternatives: two branches planned separately, where each plan would assume the other's result and every merge forces a rebase of the other; one branch with one plan.
- Choice: One branch with one plan, for planning. The coordinator decides the PR split after the plan, from its risk and size.
- Cost to reverse: low, a branch can still split into stacked PRs.
- Tags: process

### STA-295 · step 3 (release 2) · 2026-12-11 13:46 — two step kinds more: `renameSchema` and `renameIndex` (R4)

- Question: How do the cloud's `shared` schema and SQLite's `idx_shared_…` indexes take their new names, when R4's list has no kind for either?
- Alternatives: per-table moves into a new `common_data` schema plus keeping index names; two new kinds, `renameSchema` (cloud) and `renameIndex` (SQLite).
- Choice: The new kinds. Per-table moves need an eleventh schema on a database at the limit, and decision 8 asks every stored identifier to spell the new term. R4 is amended.
- Cost to reverse: low; both kinds are idempotent steps in one file each.
- Tags: data, migration

### STA-295 · step 3 (release 2) · 2026-12-11 13:46 — the cleanup records itself in a ledger namespace of its own

- Question: How does the ledger record `starkeep update --cleanup`, so phase two of the bootstrap can read it?
- Alternatives: a catalog migration that `--platform` skips; a column on the ledger; a row `cleanup/0002_common_data`.
- Choice: The namespaced row, because `compareLedger` already counts only the consumer's namespace, so neither release's code reads a pending cleanup as "behind". The `--to` guard filters to the platform namespace. A database created after release 2 writes the row at creation.
- Cost to reverse: low.
- Tags: data, cli

### STA-295 · step 3 (release 2) · 2026-12-11 13:46 — the local platform tables without a prefix take `platform_`

- Question: Do the SQLite tables `app_syncable_namespaces` and `retained_app_data`, which R39 does not name, keep their names?
- Alternatives: keep them; rename them to `platform_…`.
- Choice: Rename, so the local rule mirrors the cloud in one line (common data under `common_data_`, platform tables under `platform_`, like `platform_schema_migrations`). They have 12 references.
- Cost to reverse: low before release 2; after it, another migration.
- Tags: data, naming

### STA-295 · step 3 (release 2) · 2026-12-11 13:46 — SQLite index names change too

- Question: Do the 11 SQLite indexes named `idx_shared_…` and `uq_shared_…` keep their names?
- Alternatives: keep them, since no person sees them; rebuild them under `common_data` names in the migration.
- Choice: Rebuild, because decision 8 covers every stored identifier, and 11 index builds cost seconds at one start. No DSQL index name holds `shared`.
- Cost to reverse: low.
- Tags: data, naming

### STA-295 · step 3 (release 2) · 2026-12-11 13:46 — MIGRATE-028 waits for the first upgrade that drops changes

- Question: Which release-2 test decides MIGRATE-028, the member's message about offline changes an upgrade dropped?
- Alternatives: a test with a test-only migration in PR C; keep the scenario for the first real migration that drops changes.
- Choice: Keep it, because release 2's migrations carry every change not yet synced (the upload queue's keys are rewritten), so no member meets the message in release 2. R58's third promise stays, and PR A's tests cover the declaration.
- Cost to reverse: low.
- Tags: scenarios

### STA-295 · step 3 (release 2) · 2026-12-11 13:46 — the cloud's object work runs as the cloud data server's role under its own temporary policy

- Question: Which identity lists, copies, aborts and deletes objects in the files bucket during the upgrade and the cleanup? No identity of `starkeep update` may today.
- Alternatives: the operator's AWS account credentials; more verbs in `temp-install-cloud-data-server`; a separate `temp-move-objects-cloud-data-server` on the cloud data server's role, attached only around the new operations.
- Choice: The separate policy. Account credentials break R26's promise; widening the install policy lets every install read members' files. The foundational boundary already caps the role at the files bucket and gains only the tagging and multipart verbs in phase one. Contingency K1 covers the inline quota.
- Cost to reverse: medium; IAM and the operations.
- Tags: iam, cloud

### STA-295 · step 3 (release 2) · 2026-12-11 13:46 — each app's role policy is put again inside the window

- Question: How do apps installed before release 2, whose data roles name `shared/<userId>/…`, reach `common-data/` after the move?
- Alternatives: tell the operator to run `starkeep update --apps --redeploy-apps` after; grant both prefixes in new policies; put every registered app's policy again as Manager inside the window.
- Choice: Put them again inside the window (R61), because the other two leave every cloud app failing until a second command or cannot reach roles minted by release 1.
- Cost to reverse: low.
- Tags: iam, cloud

### STA-295 · step 3 (release 2) · 2026-12-11 13:46 — the check after the upgrade reads the new layout, not a member's records (finding H)

- Question: What sample read replaces `cloudServes`' read of `shared.app_registry`?
- Alternatives: read records through a cloud route, which needs a member's credential the update lacks; give the installer `SELECT` on records; check `/health`'s sync version, `platform.app_registry` and the ledger's head.
- Choice: The layout check, because the other two need a credential or widen the installer's reach. MIGRATE-023's tier-3 test covers the member-facing read.
- Cost to reverse: low.
- Tags: cli, cloud

### STA-295 · step 3 (release 2) · 2026-12-11 13:46 — what the window holds beyond HTTP routes (finding G)

- Question: Do S3 events and the jobs dispatcher stop while the flag is set?
- Alternatives: both read the flag; neither; the dispatcher skips its tick and the S3 branch stays, with R27 worded for HTTP routes.
- Choice: The third. Release 1's code runs during release 2's window, so a change helps only later windows. A job against a half-migrated database could write rows a later migration misses, so the dispatcher skips its tick (R66). An S3 event that fails during the window is dropped either way; the catch-up copy (R62) and the reconcile cover it.
- Cost to reverse: low.
- Tags: cloud

### STA-295 · step 3 (release 2) · 2026-12-11 13:46 — the cleanup deletes no table, and CLOUD-SETUP-224 says so

- Question: CLOUD-SETUP-224's first line names "the old database tables". Which tables?
- Alternatives: keep the words; drop them.
- Choice: Drop them, because the rename in place leaves no old schema or table. The behaviour the owner confirmed, a separate confirmed deletion of the originals, stays.
- Cost to reverse: low.
- Tags: scenarios, cli

### STA-295 · step 3 (release 2) · 2026-12-11 13:46 — the bootstrap version lives in a parameter Manager reads

- Question: How does an admin's computer learn the stack's version, when `config.json` goes stale after another admin's bootstrap update?
- Alternatives: `config.json` only; an admin-app grant on `cloudformation:DescribeStacks`; a String parameter `/${stackPrefix}/platform/bootstrap-version` owned by the stack, read through Manager.
- Choice: The parameter, because Manager already reads that path, so no grant changes, and the stack deletes it with itself. A new stack starts at phase two; an update never lowers the phase (R63).
- Cost to reverse: low.
- Tags: bootstrap, iam

### STA-295 · step 3 (release 2) · 2026-12-11 13:46 — the digest scope's wire value changes with sync version 2

- Question: Does `COMMON_DATA_DIGEST_SCOPE` keep the wire value `"shared"`?
- Alternatives: keep it; change it to `"common-data"` in release 2.
- Choice: Change it, because sync version 2 already refuses every peer of the other version, so both sides change together, and PR B's decision deferred the value to this bump. The exchange-round model runs on the change.
- Cost to reverse: low until release 2; after it, a sync version bump.
- Tags: sync, naming

### STA-295 · step 3 (release 2) · 2026-12-11 13:46 — stored names in one module, guarded by a test

- Question: Do the stored names stay as literals at each site, as PR B left them?
- Alternatives: edit each literal; a module of names (`stored-names.ts`, the key-prefix constants) and a test that fails on old names outside migration files and old-layout fixtures.
- Choice: The module and the guard, because PR D, STA-351 and STA-359 merge around PR C, and an old name they bring back would otherwise pass review unseen. Migration files keep literals, because a released migration never changes.
- Cost to reverse: low.
- Tags: code, data

### STA-295 · step 3 (release 2) · 2026-12-11 13:46 — a new database runs breaking migrations without a question

- Question: The cloud runner refuses any pending breaking migration without `allowBreaking`, which every cold install after release 2 would meet. What should a new database do?
- Alternatives: pass `allowBreaking` from every install; let the runner run every migration on a database it created in the same run.
- Choice: The runner's rule (R65), because a database created in the same run holds nothing a breaking step could harm, and every install path then works alike.
- Cost to reverse: low.
- Tags: data, install

### STA-295 · step 3 (release 2) · 2026-12-11 14:35 — PR C and PR D ship as two stacked PRs

- Question: Do PR C and PR D ship as one PR or two?
- Alternatives: one PR of about 300 files, which saves one rebase and one review cycle but splits a reviewer's attention between two security arguments (IAM and edge vs database confinement); two stacked PRs, as the plan's section "One PR or two" recommends.
- Choice: Two PRs. PR C is on this branch, and PR D is on a branch stacked on it. They merge back to back and release together, with tier 3 once on PR D's head. The owner's preference for fewer PRs applies to slices that cannot merge alone, and PR C can.
- Cost to reverse: low until PR D's branch exists.
- Tags: process

### STA-295 · step 4 · 2026-12-11 15:48 — the release 2 branch sits on core #285's head

- Question: What does step 4 build on while core #285 (scenario standard version 3) is open?
- Alternatives: wait for the merge; write the scenarios in the old format and convert them later; rebase onto #285's head.
- Choice: Rebase onto #285's head 56fac5ba, because step C-0 then writes version 3 once. The four branch commits kept their patches, and the branch had changed no scenario file. Every scenario ID of every file is present after the rebase, so the marks merge driver (STA-360) dropped nothing. After #285 merges, `git rebase --onto origin/main 56fac5ba` drops its commits from this branch, and the ID check runs again.
- Cost to reverse: low.
- Tags: process, scenarios

### STA-295 · step 4 · 2026-12-11 15:54 — a new cloud database records its cleanups before its first migration

- Question: How does the runner recognise a database it created, when the run that created it stopped partway? `initializeCloudSchema` replays the whole run after a transient DSQL conflict (`OC001`), and the replay then finds a ledger with pending breaking migrations.
- Alternatives: record `cleanup/0002_common_data` after the migration, as plan C13 reads; a marker table; record `cleanup/<id>` for every breaking migration before the first migration runs.
- Choice: The rows come first. A pending breaking migration whose cleanup row already exists finds no older data, so the runner asks no question and needs no moved files. With the plan's order, one conflict during a cold install would end it with "Run `starkeep update --platform`". The new database therefore also holds `cleanup/0003_app_data` after PR D.
- Cost to reverse: low before release 2, and a ledger fix afterwards.
- Tags: data, robustness

### STA-295 · step 4 · 2026-12-11 15:54 — cleanup rows are additive

- Question: Which kind does a `cleanup/<id>` row carry?
- Alternatives: `breaking`, with the `--to` guard filtered to the platform's namespace (plan C1); `additive`, with the guard unchanged.
- Choice: `additive`. An admin whose checkout still runs release 1 may move to a release-2 commit with `starkeep update --to`, and release 1's guard refuses every breaking row that names no migration file. No change in release 2 can reach that guard. The guard then needs no filter, and a test holds it to that.
- Cost to reverse: low.
- Tags: data, compatibility

### STA-295 · step 4 · 2026-12-11 15:54 — a new SQLite store needs no mover

- Question: Does a new store refuse a `moveObjects` migration when its caller names no mover?
- Alternatives: refuse, as for an existing store; skip the move.
- Choice: Skip. A new store names no files, so the reason for the refusal (keys that name missing files) does not hold, and every test or tool that opens an in-memory store stays as it is. A caller's mover still runs on a new store, so a data folder that kept its files ends in the new layout.
- Cost to reverse: low.
- Tags: data

### STA-295 · step 4 · 2026-12-11 15:54 — `dropSource` waits for the cleanup

- Question: Does step C-2 add the `dropSource` step kind?
- Alternatives: add the kind now with no caller; add it with the operation that deletes the originals.
- Choice: With the operation (C-8 and C-10), because R4 ships the kind with the code that calls it, and a kind that no runner applies would be unconnected code. `renameIndex` also drops its planned `table` field, because an index name is unique in a SQLite store.
- Cost to reverse: low.
- Tags: scope

### STA-295 · step 4 · 2026-12-11 16:00 — the stored names live in protocol-primitives

- Question: Which package holds the module of stored names (plan C12)?
- Alternatives: `packages/storage-adapter/src/database/stored-names.ts`, as the plan names it; `packages/protocol-primitives/src/storage/stored-names.ts`, beside the object keys.
- Choice: protocol-primitives, because its own `pgMetadataTableName` and `sqliteMetadataTableName` need the names, and `packages/operator` and Drive depend on no storage package. Drive gains the dependency on protocol-primitives, which its `@starkeep/app-client` already brings.
- Cost to reverse: low.
- Tags: code structure

### STA-295 · step 4 · 2026-12-11 16:00 — the baselines spell their own names

- Question: How do the released baselines keep their tables when C-4 and C-5 change the constants? Both build the metadata tables, and the cloud's builds the watermark tables, through helpers that name today's table.
- Alternatives: copy the helpers into each baseline; pass the table's name to the helpers.
- Choice: Pass the name. `pgMetadataDdl`, `sqliteMetadataDdl` and `metadataIndexDdls` take the table, and each baseline passes `shared…` as a literal. Without it, the rename would silently rewrite `0001_baseline`, which CLAUDE.md forbids, and a new store would hold tables that `0002_common_data` does not find.
- Cost to reverse: low.
- Tags: data, code structure

### STA-295 · step 4 · 2026-12-11 16:00 — what C-3 leaves as literals

- Question: Does C-3 move every literal to the constants?
- Alternatives: every site; every site whose value a later step changes in place.
- Choice: C-3 leaves four groups. The runners' checks of a store from before the ledger keep `shared` for good. The permission boundaries and `packages/iam-permission-tests` wait for C-7, whose two phases name both prefixes. The digest scope waits for C-11, and the maintenance scripts wait for C-13.
- Cost to reverse: low.
- Tags: scope

### STA-295 · step 4 · 2026-12-11 16:44 — the copy before an upgrade stays until the next start

- Question: The data server deleted every `data.db.before-<upgrade>` as soon as it listened, the copy of the same start included, so MIGRATE-008 and MIGRATE-024 could not hold. Release 1 ships no breaking local migration, so no run showed the defect before C-4's integration test. What may the start delete?
- Alternatives: delete nothing and let the operator do it; delete only copies that an earlier start left.
- Choice: Only earlier starts' copies, as MIGRATE-009 states. `removeUpgradeCopies` takes the copies of the current start as a list to keep.
- Cost to reverse: low.
- Tags: data, defect

### STA-295 · step 4 · 2026-12-11 16:44 — a new SQLite store takes no copy before a breaking migration

- Question: A new store now runs a breaking migration at its first start. Does the runner copy it first?
- Alternatives: copy, as for every store; skip the copy.
- Choice: Skip, because the store holds no row yet and the copy would greet a new operator with a `data.db.before-0002_common_data` of an empty library.
- Cost to reverse: low.
- Tags: data

### STA-295 · step 4 · 2026-12-11 16:44 — what `0002_common_data` renames on SQLite

- Question: Which names and columns does the local migration cover beyond the plan's lists?
- Alternatives: the plan's lists alone; every name and column that a release-1 store holds.
- Choice: Every one. A release-1 store holds 12 indexes, not 11, because the image and video metadata tables each have one. `resident_keys.record_id` can hold a key, and so can the upload queue's `file_hash`, so both follow. The index on the access grants followed the plan's prefix in C-4; the coordinator's decision below corrects the name. The names of primary-key constraints (`pk_shared_…`) stay, because SQLite keeps them only inside a table's `CREATE TABLE` text, and a change needs a rebuild of the table.
- Cost to reverse: low before release 2, and a migration afterwards.
- Tags: data, naming

### STA-295 · step 4 · 2026-12-11 16:44 — the per-user cutover script works on the new layout

- Question: `apps/local-data-server/scripts/cutover-local-library.ts` reads the tables through `libraryKeyColumns`, which now names the new tables. How does it treat a store that has not upgraded?
- Alternatives: support both layouts; refuse a store that has not upgraded; delete the script.
- Choice: Refuse, with the instruction to start the server once first. The migration keeps the category layout that the script moves, so nothing is lost by upgrading first, and one layout keeps the script small.
- Cost to reverse: low.
- Tags: scope

### STA-295 · step 4 · 2026-12-11 16:59 — one refusal for a cloud database behind the checkout

- Question: The registry had two errors for a database that lacks something: no `source_commit` column, and no `retained_app_data` table. After C-5 a release-1 cloud lacks every table that the registry names, so an app install, an uninstall or a listing would print "relation platform.app_install_steps does not exist". What does the operator read?
- Alternatives: leave the database error until C-9; read the ledger before every registry call; turn a missing table into one refusal that names the command.
- Choice: One refusal, `CloudDatabaseBehindError`, because an install and an uninstall read the registry before they change anything, so the refusal costs no extra read. The two older errors go, because no cloud on the new layout can lack the column or the table. MIGRATE-031 states the behaviour, and C-9 must read no registry table before the upgrade runs, or the update would tell the operator to run itself.
- Cost to reverse: low.
- Tags: cli, error text

### STA-295 · step 4 · 2026-12-11 16:59 — the docs name the new tables with the tables

- Question: Do the table names in `docs/` change in C-5 or in C-16?
- Alternatives: C-16, as the plan lists it; C-5, with the code.
- Choice: C-5, because a doc that names `shared.records` beside code that names `common_data.records` misleads the next reader. C-16 keeps the new policies, the boundaries and the reachability pass.
- Cost to reverse: low.
- Tags: docs

### STA-295 · step 4 · 2026-12-11 17:11 — the boundaries allow both prefixes from C-6

- Question: C-6 makes each app's runtime policy name `common-data/`, and the two per-user boundaries allow `shared/` alone until C-7. The IAM tests then deny every common-data read. How does C-6 pass CI alone?
- Alternatives: leave `temp-policies.ts` on `shared/` until C-7; merge C-6 and C-7; add the new prefix to the two boundaries in C-6.
- Choice: The third. C-6 adds `common-data/` beside `shared/` in the per-app and the Drive boundary, which is phase one's content (C10). C-7 keeps the version, the output, the parameter, the phases and the verbs.
- Cost to reverse: low.
- Tags: iam, scope

### STA-295 · step 4 · 2026-12-11 17:11 — the two per-user boundaries render as JSON in the bootstrap template

- Question: Phase one's second prefix puts the worst-case bootstrap template at 51,558 bytes, over CloudFormation's 51,200-byte inline cap. The plan names no contingency. STA-340, which makes room in the template, has no branch. How does the template fit?
- Alternatives: wait for STA-340; shorten names and descriptions; render the two boundaries that this step changes with `renderPolicyDocumentJson`, as the two backup policies do.
- Choice: The third. The statements stay the same, the deployed policy loses only its `Sid`s, and the worst case falls to 48,556 bytes. The 2,644 bytes of headroom cover C-7's output, parameter and verbs.
- Cost to reverse: low.
- Tags: iam, bootstrap

### STA-295 · step 4 · 2026-12-11 17:11 — the teardown script deletes both names of the CloudFront function and cache policy

- Question: The teardown script finds the CloudFront function and the cache policy by name, and C-6 renames both. Which names does it look up?
- Alternatives: the new names alone; both.
- Choice: Both, because a checkout on release 2 can tear down a cloud on release 1, and a leftover account-wide name makes the next install of the prefix fail.
- Cost to reverse: low.
- Tags: teardown

### STA-295 · step 4 · 2026-12-11 17:35 — every index follows its table's name (coordinator)

- Question: C-4 named the index on `platform_access_grants` `idx_common_data_access_grants_app`, after the plan's prefix. Which name ships?
- Alternatives: the plan's prefix; a name that follows the table, `idx_platform_access_grants_app`.
- Choice: The second, decided by the coordinator. Release 2 has not shipped, so the change costs one name today and a migration later. A check of the other 11 SQLite indexes found no second mismatch, and `migration-common-data.test.ts` now refuses one. The cloud's indexes name no schema (`idx_records_…`, `uq_records_…`), and the one index with a prefix, `idx_platform_browser_keys_user`, sits on a `platform` table.
- Cost to reverse: low before release 2, and a migration afterwards.
- Tags: data, naming

### STA-295 · step 4 · 2026-12-11 17:35 — the boundary change and the JSON form of C-6 stay (coordinator)

- Question: C-6 took the second prefix of the two per-user boundaries from C-7, and rendered both boundaries as JSON to fit the template. Do both stay?
- Alternatives: move the boundary change back into C-7; keep it in C-6.
- Choice: Both stay, decided by the coordinator, because C-6 cannot pass CI without the second prefix and the template cannot hold it without the JSON form.
- Cost to reverse: low.
- Tags: iam, bootstrap

### STA-295 · step 4 · 2026-12-11 17:35 — C-13 deletes the two one-time scripts (coordinator)

- Question: `cutover-clear-cloud.ts` and `recreate-dsql-metadata-tables.ts` drop tables and count on the installer to create them again, which a cloud with a ledger never does. Does C-13 guard them or delete them?
- Alternatives: refuse a cloud with a ledger; delete both scripts.
- Choice: Delete, decided by the coordinator. Both served one past change, and a cloud with a ledger would lose the tables for good. C-13 also corrects the places that mention them, such as `clear-user-cloud-data.ts` and `rerun-app-install-ddl.ts`.
- Cost to reverse: low, git keeps both.
- Tags: scripts, data

### STA-295 · step 4 · 2026-12-11 17:39 — how C-7's IAM changes fit the roles document

Written before the edit, from `docs/data-roles-and-permissions.md` (sections "Stance", "Identities", "Permissions boundaries" and "Phase 2 — Cloud-data-server deployment").

| Role                            | Gains                                                                                                                                                                                                                    | On                                                                            | For how long                               |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- | ------------------------------------------ |
| Cloud-data-server role, survey  | `s3:ListBucket` (prefix `shared/`), `s3:GetObject`, `s3:GetIntelligentTieringConfiguration`                                                                                                                              | `shared/*` in the files bucket, and the bucket's settings                     | `survey-old-layout` only                   |
| Cloud-data-server role, move    | the list and the read above without the settings read; `s3:ListBucket` (prefix `common-data/`), `s3:GetObjectTagging`, `s3:ListBucketMultipartUploads`, `s3:AbortMultipartUpload`; `s3:PutObject`, `s3:PutObjectTagging` | reads, the abort and the upload list on `shared/*`; writes on `common-data/*` | `move-objects` only                        |
| Cloud-data-server role, cleanup | the move's verbs and `s3:DeleteObject`                                                                                                                                                                                   | the delete on `shared/*`                                                      | `clean-up-old-layout` only                 |
| Foundational boundary           | the ceiling for the four verbs it lacks: `s3:GetObjectTagging`, `s3:PutObjectTagging`, `s3:AbortMultipartUpload`, `s3:ListBucketMultipartUploads`                                                                        | the files bucket and its objects, not the billing bucket                      | standing, and no standing policy uses them |
| Per-app and Drive boundaries    | nothing; phase two takes `shared/` away                                                                                                                                                                                  | the session's own user                                                        | standing                                   |
| Manager                         | nothing                                                                                                                                                                                                                  |                                                                               |                                            |

- Question: Does each grant fit the roles that the document states, and does a smaller grant work?
- Alternatives: Drive's role with one session per user; the install policy; a policy with one verb set for all three operations; a policy per operation that only the operation's own sessions can use.
- Choice: The last one. Principle 2 of the stance asks for dangerous power on a dedicated identity, for one purpose and a short time. The cloud data server's role is the only role whose boundary reaches the files bucket across users, and Manager already attaches and detaches its temporary policies.
  - Drive's role cannot do the work. Its boundary admits one user per session, lacks the tag read, the upload list and the abort, and needs a list of every user, so the files of a removed user would stay behind.
  - The install policy would hold the verbs through every later install.
  - Each operation takes its own verbs, so the survey writes nothing and only the cleanup deletes.
  - The deployed cloud data server runs as the same role, and the survey and the cleanup run while it serves members. Each statement therefore carries a condition on the session name that Manager's caller sets (`aws:userid` ends with `:starkeep-move-objects-…`). A Lambda's session carries the function's name, so the running broker never holds the verbs.
- The admin gains no reach. `temp-install-cloud-data-server` already grants `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` on every object of the files bucket during each install (statement `TempInstallS3FilesObjects`). The document says that the policy "reads no object in either bucket", and the plan repeats it as problem C. The statement is wrong today, and C-7 corrects it.
- The stack's parameter `platform/bootstrap-version` needs no grant: Manager already reads `platform/*`, and the document calls those parameters non-secret.
- Cost to reverse: low.
- Tags: iam, security

### STA-295 · step 4 · 2026-12-11 17:39 — the template takes its version as a required input

- Question: How does each caller of `generateBootstrapTemplate` choose phase one or phase two?
- Alternatives: a default of phase two; a default of phase one; a required input.
- Choice: A required input, `version`. A forgotten default of phase two would drop `shared/` from a live cloud before its cleanup, and a default of phase one would leave a new stack on the old prefix. A new stack takes version 2. An update takes the version that the stack reports, at least 1, and C-10 raises it after the cleanup. Admin-web's download for an existing deployment takes version 1 unless `config.json` records 2, because the page cannot read the ledger and a needless `shared/` in a boundary reaches nothing.
- Cost to reverse: low.
- Tags: bootstrap, iam

### STA-295 · step 4 · 2026-12-11 17:39 — the install refuses an old bootstrap stack too

- Question: R26 stops `starkeep update --platform` on an old bootstrap stack. What stops `starkeep setup --cloud` and admin-web, which install the cloud data server through the same operation? On a release-1 stack without a cloud data server, the install would succeed, and no app could read a file, because the boundaries allow `shared/` alone.
- Alternatives: the check in the update alone; the check in the install operation as well.
- Choice: Both. R25 says that the installer declares the minimum version its code needs, and the operation already reads its deploy record through Manager from the same parameter path. The operation refuses before its first change.
- Cost to reverse: low.
- Tags: bootstrap, installer

### STA-295 · step 4 · 2026-12-11 17:49 — an absent version parameter means version 0

- Question: What does an update do when the stack has no version parameter?
- Alternatives: fall back to the version that `config.json` records, as the plan's section C10 says; count the stack as version 0.
- Choice: Version 0, because every stack that records a version also holds the parameter, so the fallback could only hide a stack that lost it. A read that fails for another reason stops the update with the error. `config.json` still records the version, and only admin-web's template download uses the record.
- Cost to reverse: low.
- Tags: bootstrap

### STA-295 · step 4 · 2026-12-11 17:49 — admin-web's template download keeps the recorded version

- Question: Which version does admin-web's cloud setup render when the operator downloads the template again for an existing stack?
- Alternatives: always version 2, which would refuse a release-1 cloud its files; the version that `config.json` records, and version 1 without a record; a new route that reads the parameter.
- Choice: The recorded version, else version 1. A stack that admin-web created records none, so a later download allows `shared/` again. The boundary still holds each session to the session user's own files, and a new cloud keeps nothing under `shared/`. A new deployment's download renders version 2.
- Cost to reverse: low.
- Tags: bootstrap, admin-web

### STA-295 · step 4 · 2026-12-11 17:49 — CLOUD-SETUP-217 names release 2's numbers

- Question: The confirmed scenario named versions 2 and 1 as examples, while release 2 needs version 1. Does the scenario keep its numbers?
- Alternatives: keep them and raise the needed version in the test; name versions 1 and 0.
- Choice: Versions 1 and 0, so the test runs the checkout's own requirement. The behaviour stays the same.
- Cost to reverse: low.
- Tags: scenarios

### STA-295 · step 4 · 2026-12-11 17:49 — the temporary move policy grants named sessions only

- Question: The cloud data server runs as the role that takes the move's temporary policy, and the survey and the cleanup run while it serves. How does the policy keep the running server from gaining the grants?
- Alternatives: attach the policy and accept the wider server for that time; a separate role in the bootstrap stack, which needs template space; a condition on `aws:userid`, which ends with the session's name.
- Choice: The condition. Manager opens the sessions as `starkeep-move-objects-<time>`, while Lambda names its sessions after the function. `packages/iam-permission-tests/test/move-objects.test.ts` checks both.
- Cost to reverse: low.
- Tags: iam, security

### STA-295 · step 4 · 2026-12-11 18:09 — the object move's S3 code lives in the installer

- Question: The plan puts a `copyObject` and `abortUploads` pair into `packages/storage-s3`. Does the released package gain them?
- Alternatives: extend `storage-s3`, whose public API then carries a one-time move; keep the code in `packages/admin-installer/src/old-layout-objects.ts`, which already talks to S3 directly.
- Choice: The installer, because no other package copies inside a bucket, and the installer does not depend on `storage-s3`.
- Cost to reverse: low.
- Tags: packages

### STA-295 · step 4 · 2026-12-11 18:09 — the cleanup's catch-up copy skips files that members deleted

- Question: The plan's cleanup copies every original that lacks its copy, and then deletes the originals. An app may have deleted a copy under `common-data/` through the file route, while the original stays. A plain catch-up would bring that file back. What does the cleanup copy?
- Alternatives: copy everything without a copy; copy nothing, which loses a file whose upload ended after the update (SYNC-089); copy only the files that arrived since the move's end.
- Choice: Only the files that arrived since the end of `0002_common_data` in the ledger, less one hour for clock differences. Each pass deletes only the files its own listing saw, so a file that arrives during the cleanup gets its copy in the next pass.
- Corrected on 2026-12-11 23:48: the entry first said that a member's deletion deletes the copy. It does not: the deletion marks the record, and the file stays. The cleanup therefore also copies every older file that a record names, live or in the Trash (F53, entry of 2026-12-11 23:48).
- Cost to reverse: low.
- Tags: data, cleanup, privacy

### STA-295 · step 4 · 2026-12-11 18:09 — the move and the install remove each other's leftover policy

- Question: A failed cloud data server install keeps `temp-install-cloud-data-server` on the role by design, and the role's inline quota holds only one of the two temporary policies. The next `starkeep update --platform` then starts with the move. What happens to the leftover policy?
- Alternatives: let the attach fail on the quota, which blocks the resumed update for good; detach on every failed install, which makes each retry wait for IAM again; remove the other policy before each attach.
- Choice: Remove the other policy before each attach. The resumed install attaches its own again and waits for IAM.
- Cost to reverse: low.
- Tags: iam

### STA-295 · step 4 · 2026-12-11 18:09 — the role refresh reports an app that it cannot refresh

- Question: What does `refresh-app-roles` do for an app whose registry row predates the stored manifest, or whose role is gone?
- Alternatives: fail the update inside the maintenance window; go on and name the app.
- Choice: Go on and print "<app> cannot open files until you install it again.", because one old app must not keep the whole cloud down.
- Cost to reverse: low.
- Tags: iam, apps

### STA-295 · step 4 · 2026-12-11 18:09 — the role refresh finds the registry on either side of the migration

- Question: The refresh runs before the migration that moves the app registry, and again after a migration that stopped between its steps. Where does it read the registry?
- Alternatives: run the refresh after the install, which changes the order of the maintenance window; read the registry wherever the database holds it.
- Choice: Read it from `platform`, `shared` or `common_data`, whichever holds it, so the window keeps the plan's order. A test stops the migration at each step and reads the registry as the installer role.
- Cost to reverse: low.
- Tags: data, upgrade

### STA-295 · step 4 · 2026-12-11 18:09 — a long run renews the admin's credentials too

- Question: The plan assumes Manager again before its session ends. The admin's own credentials reach the operation through the environment and last one hour as well. What opens Manager's second session?
- Alternatives: rely on the environment's credentials, which end at about the same time; take new ones from the admin's signed-in session.
- Choice: New ones from the signed-in session. Without one, the run keeps the current credentials, and a rerun resumes the move.
- Cost to reverse: low.
- Tags: iam

### STA-295 · step 4 · 2026-12-11 18:16 — the store's copy is replaced by a whole new one

- Question: A run that stops during the copy leaves part of a file at the copy's path, and the next run trusted that file. How does the runner get a whole copy?
- Alternatives: check the found copy with `PRAGMA integrity_check`, which needs a second connection that no phone driver offers here, and which accepts a whole copy that is older than the data; delete the found copy and copy again, which leaves no copy when the second attempt fails; copy to `<path>.partial`, then rename over the old copy.
- Choice: The rename. A found copy is never trusted, stays until a whole one replaces it, and a failed copy stops the upgrade before any change and deletes its part. The runner reads the ledger again right before the copy: when another process finished the migration meanwhile, the earlier copy stays, because the store no longer holds the old data.
- API: `migrate.copies` replaces `migrate.backupPath`, because the runner needs each platform's delete and rename. An app that passed `backupPath` gets a type error instead of a copy that could be damaged. No published migration is breaking, so no copy of an installed app exists yet.
- Cost to reverse: low.
- Tags: data, upgrade, api

### STA-295 · step 4 · 2026-12-11 18:18 — every sync round waits for a version check in flight

- Question: A second caller during the first version check got "open" before the answer arrived. What do callers do while a check is in flight, the first one and each later one?
- Alternatives: only the first check holds its callers, and a later check answers from the last state; every check holds its callers.
- Choice: Every check holds its callers and they share one request. A cloud from before sync versions refuses no request, so a round beside the first check would reach it. A cloud that records its version answers 426 to another one, so a later check could answer from the last state safely, but two rules for one gate gain only the length of one health request.
- A check waits at most 10 seconds, because a hung request now holds every channel. A check without an answer leaves the gate as it was (SYNC-086), and until the cloud's first answer each round asks again instead of waiting for the one-minute poll.
- What stays open: when the first check fails and the round right after it succeeds, the round runs unchecked. Holding that round would show no sync error for a cloud that is down, which a member sees today. Only a cloud from before release 1 is exposed, because a release-1 cloud answers 426 to version 2 (`syncVersionRefusalFor`).
- The data server's uploaders started from the gate's initial state, before any check. They now wait for the check too. The integration test needs a computer on version 2 against a cloud without versions, so C-11 adds it.
- Cost to reverse: low.
- Tags: sync

### STA-295 · step 4 · 2026-12-11 18:23 — the update reads the cloud's app registry only after the upgrades

- Question: `starkeep update --platform` compared Drive with the checkout before it read the ledger. A release-1 database has no `platform.app_registry`, so that read would stop the very update that creates the table. When does the update read it?
- Alternatives: read the registry from either schema in every reader; read Drive's row after the install.
- Choice: After the install, right before Drive's step. Every other reader of the app list names the command: "The cloud database needs an upgrade before this checkout can use it. Run `starkeep update --platform`." (MIGRATE-019).
- Cost to reverse: low.
- Tags: upgrade, cli

### STA-295 · step 4 · 2026-12-11 18:23 — the first of two installs leaves the apps' addresses alone

- Question: A cloud from before the ledger takes two installs (CLOUD-SETUP-228). The first one ends with a sync of the apps' own addresses, which reads the app registry under the name that only the second install creates. What does the first install do?
- Alternatives: read the registry from either schema; skip the sync in an install that stops before the breaking upgrade.
- Choice: Skip it, because the second install of the same update syncs the addresses.
- Cost to reverse: low.
- Tags: upgrade, apps

### STA-295 · step 4 · 2026-12-11 18:23 — a resumed update takes the missing backup, and releases the cloud only when that is safe

- Question: An update that stopped after it held the cloud may have stopped before its backup, or after an operator declined one. The next update cannot tell the two apart when scheduled backups are off. Does it back up, and what does a failed backup then do?
- Alternatives: never back up on a resumed run; back up whenever none exists; ask again.
- Choice: Back up when no backup of this upgrade exists and the upgrade has not started, because a spare backup costs little and a missing one cannot be replaced. A database that the upgrade changed in part takes none, because the backup would not hold the data from before. A failed backup returns the cloud to service (CLOUD-SETUP-251), except on a resumed run with backups off: the earlier update may have declined the backup and pointed the apps' roles at `common-data/`, so a released cloud would serve apps that cannot open files. That run leaves the cloud held and names the command.
- Cost to reverse: low.
- Tags: upgrade, backups

### STA-295 · step 4 · 2026-12-11 18:23 — a resumed move after the migration runs only the second copy

- Question: The plan resumes every held update at `move-objects`. What does a run do whose migration already finished?
- Alternatives: run the full move and the role refresh again; run only the catch-up copy.
- Choice: The catch-up copy alone. The migration runs after the copy and the refresh, so a finished migration shows that both are done.
- Cost to reverse: low.
- Tags: upgrade

### STA-295 · step 4 · 2026-12-11 18:42 — the coordinator's rulings on the early review of C-3 to C-8

Author: coordinator, 2026-12-11. The review is `pipeline/sta-295/early-review-c.md`, and the numbers are its own.

- Question: Which findings does PR C fix, and how?
- Alternatives: for each finding, the review's fix, a smaller one, or none.
- Choice:
  1. The cleanup refuses when the ledger holds `cleanup/0002_common_data`. The size comparison comes before the age rule. The result counts the originals deleted without a copy, and the question before the cleanup names that number. The cleanup asks the database whether a live record names an older original only when an existing identity can read that without a new standing grant.
  2. No round runs while the cloud has never answered, and the failed check shows as the sync error. This overturns the entry "every sync round waits for a version check in flight" of 18:18. A device refuses an inbound common record whose key does not start with `common-data/`, if the check is small.
  3. C-11 comes before C-10. Until it lands, nobody may run this head beside release 1, and no cloud tier runs.
  4. C-10 builds option 3 of F52.
  5. The copy's partial name holds the process ID, and the ledger is read again before the rename.
  6. The local upgrade takes `BEGIN IMMEDIATE` before it moves the files.
  7. Returning to release 1 after a failed upgrade is not supported, and the files do not move back, because moving code in a failure path risks more than it saves. The error tells the operator to free space and start Starkeep again.
  8. A restored archive file's copy gets a readable class, because the cleanup deletes the only readable copy.
  9. The warning about a policy left behind survives an expired session.
  10. The named tests change, and the uploader start gets a test.
- Cost to reverse: low before release 2, high after a cleanup ran.
- Tags: upgrade, review

### STA-295 · step 4 · 2026-12-11 18:42 — the cleanup asks the database before it deletes an original without a copy

- Question: Does an existing identity read every member's records without a new standing grant?
- Alternatives: rely on the count alone; ask as the database's `admin`, through the install-ddl role and its temporary policy, which already records the cleanup.
- Choice: Ask as `admin`. The operation opens that connection only when an older original has no copy. A live record that names the file means that the copy went missing, so the cleanup copies the original again. The survey before the cleanup asks too, so the question names the number that the cleanup deletes.
- The survey's temporary policy now also lists `common-data/`, to compare the originals with their copies. The change fits `docs/data-roles-and-permissions.md`: Manager attaches the policy for one operation, the session-name condition holds, and the survey still writes nothing.
- Cost to reverse: low.
- Tags: upgrade, iam

### STA-295 · step 4 · 2026-12-11 18:45 — an unanswered version check fails the round

- Question: How does the gate hold rounds until the cloud's first answer, and still show that the cloud is down (ruling 2)?
- Alternatives: a third gate state that each node turns into an error; `allows()` rejects with the failed check.
- Choice: `allows()` rejects. A node already shows a round's error, backs off and tries again, so the failed check takes the same path. `refresh()` rejects too, so "Sync now" reports the round as incomplete. A check that fails after an earlier answer still leaves the gate as it was.
- The first round that the gate lets run starts the uploader, so no upload runs before the cloud's first answer either.
- The inbound check is small, so it is in: `createHttpSyncTransport` refuses an exchange answer with a record whose file key lies outside `common-data/`. The refusal stops the round before anything is stored, and no watermark moves, so nothing is skipped later. A record without a file keeps its empty key.
- Cost to reverse: low.
- Tags: sync

### STA-295 · step 4 · 2026-12-11 18:47 — the local upgrade holds the write lock while it moves files

- Question: How long does `BEGIN IMMEDIATE` before the file move hold other writers on a large library (ruling 6)?
- Alternatives: the lock around the move; a second move after the transaction.
- Choice: The lock. The move is one rename of the folder when `common-data/` does not exist yet, which is the normal case. A timing on 100,000 made-up files in a temporary folder took less than 1 ms. Only when the new folders exist already does the mover rename each file, which took 10.8 s for the same files. Readers go on meanwhile, because the store uses a write-ahead log.
- A store that another process is writing to fails to start its upgrade with the reason, and the next start tries again.
- Cost to reverse: low.
- Tags: upgrade

### STA-295 · step 4 · 2026-12-11 18:47 — a full disk names its remedy, and other failures do not

- Question: Which failures say "Free some space, then start Starkeep again." (ruling 7)?
- Alternatives: every failed upgrade; only a failure that SQLite or the system reports as a full disk.
- Choice: Only a full disk. Another cause, such as a missing table, has another remedy. The confirmed scenario MIGRATE-014 describes a full disk, so its text names the sentence.
- Cost to reverse: low.
- Tags: copy, upgrade

### STA-295 · step 4 · 2026-12-11 18:54 — the version check leaves an app's own upload alone

- Question: Plan D13 says that only sync clients call `/files/*`. Photos, the example app and Probe also call `POST /files/presign`, and they send no version header. At version 2 the cloud would answer every app's upload with 426. Which requests does the check cover?
- Alternatives: every app sends the header; the check covers only requests with the header; the check covers what a sync client sends, and the single upload route only with the header.
- Choice: The third. Apps stay free of the platform's sync version (SYNC-081 says so), and no app needs a release for the upgrade. A device from before the header that calls the single upload route names a `shared/` key, which the route refuses, because the key lies outside the member's `common-data/` prefix. The exchange, the batch and multipart uploads and the download routes still count a missing header as version 1.
- The check also leaves `GET /sync/exchange` and a plain `GET /files/<key>` to the signature check. No sync client sends them, and the installer's probe expects 401 or 403 there.
- `isSyncClientRequest` in `@starkeep/protocol-primitives` holds the rule for the cloud data server and the testkit's fake cloud.
- Cost to reverse: low.
- Tags: sync, protocol

### STA-295 · step 4 · 2026-12-11 18:54 — C-11 runs before C-10, and the version 1 scenarios keep unit tests

- Question: The coordinator moved C-11 forward. SYNC-083 and SYNC-084 describe devices and clouds on version 1. Which tests guard them once this build runs version 2?
- Alternatives: retire the scenarios; keep them on unit tests that set the version.
- Choice: Keep them on unit tests. The gate takes the version as a parameter, so a test can ask it as version 1. The integration test of SYNC-084 becomes the opposite case: a computer on version 2 sends nothing to a cloud from before sync versions, from its first start on (SYNC-075).
- Cost to reverse: low.
- Tags: sync, tests

### STA-295 · step 4 · 2026-12-11 18:58 — each copy first deletes the unfinished copies of stopped processes

- Question: The unfinished copy's name must be unique per run, use no Node global in shared code, and leave no file that nobody removes (ruling 5, and the coordinator's message about the lint failure). Who names it, and who removes a stopped run's file?
- Alternatives: a random name, with removal only after the next start that serves; a name from the caller that holds the process ID, with removal before the next copy.
- Choice: The second. `StoreCopies.begin(path)` comes from the caller, so the runner stays free of Node. `nodeStoreCopies`, which only `@starkeep/storage-sqlite/node` exports, deletes each unfinished copy whose process no longer runs, then names one after its own process. A random name could not tell a stopped run's file from a running one's, and each stopped start would leave another file the size of the store on a disk that may be full already.
- A platform where one process at a time opens the store, such as a phone, may answer one fixed name after deleting it.
- Cost to reverse: low, because no release holds `StoreCopies` yet.
- Tags: copy, upgrade

### STA-295 · step 4 · 2026-12-11 18:35 — a bootstrap update learns about the cleanup without a sign-in

- Question: The boundaries drop `shared/` only after the cleanup, which the cloud database records. A bootstrap update runs with the terminal's AWS credentials. How does it read the record?
- Alternatives: ask for the admin sign-in; store the cleanup in a stack parameter, which the cleanup's role may not write; read the ledger when an admin session is open, and otherwise keep the version that the stack reports.
- Choice: The third. A reader without a session, or of another deployment than this computer's, keeps both prefixes, which breaks no app. The next bootstrap update with an open session drops the old one. The change fits `docs/data-roles-and-permissions.md`, because it only narrows what the boundaries allow.
- Cost to reverse: low.
- Tags: iam, upgrade

### STA-295 · step 4 · 2026-12-11 18:35 — the cleanup goes alone

- Question: May `starkeep update --cleanup` join another update in one command?
- Alternatives: allow `--platform --cleanup`; refuse every combination.
- Choice: Refuse. The originals are the way back while members' devices move, so the operator deletes them after seeing those devices work, never in the command that moves the files.
- Cost to reverse: low.
- Tags: cli, upgrade

### STA-295 · step 4 · 2026-12-11 18:35 — a cleanup that finds no file left asks nothing

- Question: A cleanup can stop after its last delete and before its record. The next run finds no file. Does it ask?
- Alternatives: ask about 0 files; skip the question and write the record.
- Choice: Skip. The run deletes nothing, and without the record the bootstrap boundaries would keep the old prefix.
- Cost to reverse: low.
- Tags: cli

### STA-295 · step 4 · 2026-12-11 19:17 — the cleanup's answer on a cloud without the old layout

- Question: The command said "the cloud holds no files under shared/". A new database beside a kept bucket records the cleanup from the start, while the bucket can still hold such files. What does the command say?
- Alternatives: keep the sentence; use the operation's own refusal.
- Choice: The operation's refusal, "Nothing to clean up: the cloud never held the old layout, or the cleanup already ran." Both callers read one constant, and MIGRATE-030 quotes it.
- Cost to reverse: low.
- Tags: cli, copy

### STA-295 · step 4 · 2026-12-11 19:17 — the branch sits on main after core #285 merged

- Question: How does PR C move from the head of #285 to main?
- Alternatives: `git rebase --onto origin/main 56fac5ba`; a merge of main.
- Choice: The rebase, from 56fac5ba to 391985a6. Both trees are equal, so no commit conflicted. `git range-diff` shows all 29 commits as unchanged (`=`), and the tree equals the one of the old head 869f02a3. The scenario ID check finds every ID of main in each file of the branch (STA-360).
- Entries and notes above name commits by their hashes before the rebase.
- Cost to reverse: low.
- Tags: process

### STA-295 · step 4 · 2026-12-11 19:18 — no job starts while the cloud refuses its routes

- Question: The plan has the dispatcher skip its tick while the maintenance flag is set (C8). What about a manual run, and a database that the build does not match?
- Alternatives: skip ticks under the flag only; apply the routes' own rule to every dispatcher event.
- Choice: The routes' rule, `platformRefusal`. A manual run that was handed over just before the flag starts nothing, and its lease runs out, so the member can press Run now again. The dispatcher writes no outcome for it, because the upgrade may be rewriting that table. A state that cannot be read starts jobs, as the routes serve then.
- MIGRATE-032 states what the member gets. Its intent follows the plan's C8.
- Cost to reverse: low.
- Tags: jobs, upgrade

### STA-295 · step 4 · 2026-12-11 19:21 — what the stored-names guard searches

- Question: Where may the old names stay (C14)?
- Alternatives: allow each line; allow files; skip every test.
- Choice: Allow files, in groups that name the reason: migrations, the move of old files, and the tests of both. Every other test and document is searched, so a branch that merges late cannot bring an old name back unseen. The guard leaves out scenarios, changelogs, changesets and `pipeline/`, which describe the move in prose. Each pattern carries an example that it must find, because a pattern that finds nothing would pass forever.
- `rerun-app-install-ddl.ts` named one of the deleted scripts for its check. It names `debug-dsql-inspect.ts --app <appId>` now, which lists the role's grants.
- Cost to reverse: low.
- Tags: tests

### STA-295 · step 4 · 2026-12-11 19:44 — how the upgrade suite updates a test stack

- Question: `starkeep update --platform` deploys a hardened cloud data server, which S3 refuses on a test stack's files bucket (STA-349). How does C-15 run the real update?
- Alternatives: a flag of the command; an environment variable; a value that only a caller of `applyPlatform` can pass; the installer scripts without the update command.
- Choice: The value, `PlatformOptions.ephemeral`. `e2e-aws/src/update-platform.ts` passes it, so the suite runs the command's own order of steps. The command reads no flag and no variable for it, so an operator cannot remove a real deployment's protection by accident. `isEphemeralInstall` keeps the same rule for the installers.
- Cost to reverse: low.
- Tags: tests, cli, cloud

### STA-295 · step 4 · 2026-12-11 19:44 — release 1 writes the data of the upgrade suite

- Question: Who writes the old layout that the suite upgrades?
- Alternatives: SQL and S3 calls of the suite; a saved fixture; release 1's own code from a second checkout.
- Choice: Release 1's code. `STARKEEP_AWS_RELEASE_1_DIR` names an installed checkout of 391985a6, whose installer, data server and routes write the data. The suite writes only the rows of `object_availability` itself, because a test stack archives nothing. The suite skips itself without the variable, so the standard run is unchanged.
- The rule `starkeep-expire-old-layout` is not part of the suite. A test stack's bucket has neither versions nor lifecycle rules.
- Cost to reverse: low.
- Tags: tests, cloud

### STA-295 · step 4 · 2026-12-11 19:46 — the release bumps of release 2

- Question: The plan gives the packages whose exported values change a major bump (C-17). Every public package is below 1.0.0. Which bump do the changesets name?
- Alternatives: major, which releases 1.0.0 of seven packages; minor, which semver reads as the breaking bump below 1.0.0.
- Choice: Minor. Earlier renames without aliases took minor bumps, and a first 1.0.0 says more than this change means. Consumers pin `^0.x`, so no consumer takes the new version by itself.
- `.changeset/common-data-storage-names.md` said that stored names keep `shared`. Both changes ship in one release, so it states the new prefix and the new digest scope now.
- Cost to reverse: low until the release.
- Tags: release, packages

### STA-295 · step 4 · 2026-12-11 20:00 — the running code says which upgrade it needs

- Question: After a failed backup, the update may call the cloud back in service only when the deployed code serves without the pending upgrade (`coord/evidence-295c/lens-trial-1.md`, finding 1; the coordinator's ruling). How does the update learn what the deployed code needs?
- Alternatives: this run's history, which forgets an install that an earlier run made; the deploy record's commit, which a deploy that stopped partway leaves behind and which a dirty checkout does not describe; the sync version, which need not change with an upgrade; a field of the public health check.
- Choice: `/health` reports `databaseUpgrade`, the newest migration of the running build's catalog. The update reads the ledger again and releases the flag only when the ledger holds that migration. Release 1 has no such field and reports sync version 1, so it counts as code that needs the baseline alone. Every other answer without the field, and no answer, keeps the cloud held.
- The migration's ID is public source, so the open health check reveals no secret.
- CLOUD-SETUP-233 states what the operator and the members see. The CLI's stand-in cloud now answers members by `platformRefusal`, and every test of `update-platform.test.ts` fails when the update calls a refusing cloud back in service.
- Cost to reverse: low. A later release can drop the field once no update reads it.
- Tags: cli, cloud, upgrade

### STA-295 · step 4 · 2026-12-11 20:00 — which backup a resumed upgrade accepts, and when a resume releases the cloud

- Question: A resumed update accepted any kept backup of the same upgrade, and released the cloud after a failed backup when scheduled backups were on (findings 2 and 3; the coordinator's rulings).
- Alternatives: a clock margin of some minutes on the backup's time; no margin. For the release: today's backup setting; never on a resume.
- Choice: The backup must hold the current cluster and must date from `maintenance.upgradingSince` or later, without a margin. A resumed update never releases the cloud. A wrong refusal costs one more backup, and a wrong acceptance costs members' writes.
- Cost to reverse: low.
- Tags: cli, backup, upgrade

### STA-295 · step 4 · 2026-12-11 20:00 — the bootstrap update names a state it could not read

- Question: `starkeep update --bootstrap` said "Nothing to do." when it could not read whether the cleanup ran (finding 4). When does it say so?
- Alternatives: only after a failed read; whenever nobody read the state and the previewed template keeps `shared/`.
- Choice: The second, which also covers a deployment that this computer does not hold. A stack that already dropped `shared/` gets no line, because no read could change its template. CLOUD-SETUP-234 states the line.
- Cost to reverse: low.
- Tags: cli, copy

### STA-295 · step 4 · 2026-12-11 20:00 — where the operator reads the steps of release 2

- Question: Offline-ready web apps need their own update before their members sync (finding 5). Where does the operator read that?
- Alternatives: the update's output; a changeset; a document like `docs/upgrading-to-own-addresses.md`.
- Choice: `docs/upgrading-to-common-data.md`, with every step of the upgrade in order. The output stays as it is, by the coordinator's ruling.
- Cost to reverse: low.
- Tags: docs, upgrade

### STA-295 · step 4 · 2026-12-11 20:16 — rebase onto main 05cefbdd (#287, STA-359)

- Question: How did the branch move onto the main that holds #287?
- Alternatives: a merge of main; a rebase, as the repository requires.
- Choice: `git rebase --onto origin/main 391985a6`, from the pre-rebase head bd8e7527 with 41 commits. `git range-diff 391985a6..bd8e7527 05cefbdd..<rebased head>` reported 36 commits unchanged and 5 changed. Two of the five add rows to `scenarios/run-log.md`, two meet #287's lines in `e2e-aws/README.md` and `scenarios/test-states.json`, and one is C-7.
- C-7 had the one conflict, in `packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts`. Both sides add test groups, and the result keeps both.
- Two tests of #287 carried old stored names, which the guard of C-13 found: `apps/drive/__tests__/fake-lds.ts` and `apps/admin-web/__tests__/stand-ins-section.test.tsx`. They use the new names now, so their expected failures fail for the tickets' reasons.
- The upgrade journey uses `stepFailedRun` of #287 for its teardown rule, as the journey does.
- Cost to reverse: low.
- Tags: git, tests

### STA-295 · step 4 · 2026-12-11 20:16 — the upgrade journey refuses a backup through the vault's policy

- Question: The journey needs an update whose backup fails, then one that finishes, without a second cold install. How does the first backup fail?
- Alternatives: stop the backup's job while it runs, which AWS Backup refuses for several Aurora engines; hold the CLI's run slot, which shows no AWS refusal; a policy on the backup vault that denies `backup:StartBackupJob` for the length of one update.
- Choice: The vault's policy. The refusal comes from AWS, arrives at once, and the test removes the policy in a `finally` block. The step proves CLOUD-SETUP-251 on real AWS. CLOUD-SETUP-229 and CLOUD-SETUP-233 keep their tests against stand-ins, because the second needs a cloud from before release 1.
- The first run of the step found that the CLI printed "The upgrade did not start." behind the log file's path. The sentence now follows the reason, and the log keeps its own line.
- Cost to reverse: low.
- Tags: e2e, aws, backup

### STA-295 · step 4 · 2026-12-11 20:31 — the upgrade journey can continue on its stack

- Question: A stop after the update costs a teardown and a cold install of release 1 before the next run. Run 5 upgraded sktest95 without an error, then stopped on a DNS lookup that failed once on the test machine. How does a run survive that?
- Alternatives: a full reset after every stop; retries of every request, answers included; a saved journey that continues, with retries only for requests that got no answer.
- Choice: The last. The suite saves what it made and the names of the steps that passed, and `STARKEEP_AWS_UPGRADE_CONTINUE=1` skips those steps. A file request that gets no answer has two more tries, and an answer of any status counts as the result.
- A continued run is evidence for its own steps alone. The run that the PR cites as green starts on release 1.
- Cost to reverse: low.
- Tags: e2e, aws

### STA-295 · step 4 · 2026-12-11 20:36 — how the upgrade journey opens a public link

- Question: Every public link of an app approved for images alone answers 500. The page sorts by capture time, the sort joins the images' and the videos' metadata tables, and the app's role may read only the first. Release 1 has the same query. Probe, the only app that may publish on a test stack, is such an app. How does the journey cover SHARED-217?
- Alternatives: fix the query in this PR; leave SHARED-217 without a test; install an app with both types; grant the missing read to Probe's role for the length of the check.
- Choice: The grant. Release 1's seed gives Probe's role the read that a photo app's role has, the visitor opens the link before and after the move, and the step revokes the grant. The grant also proves that a grant follows its table. The defect itself is older than this feature and goes to the coordinator as a ticket of its own.
- Cost to reverse: low.
- Tags: e2e, aws, public-sharing

### STA-295 · step 4 · 2026-12-11 21:44 — the late upload's URL in the upgrade journey

- Question: Run 10's update finished, and its second copy found no late file. The suite had asked for the upload URL six minutes earlier. The cloud signs with a cached 15-minute session and renews it one minute before its end, so a URL may live for half a minute. CloudTrail and the function's log show that the signing container held a session that ended at 02:32 UTC, and the upload left at 02:37. How does the suite hold a URL long enough?
- Alternatives: sign with the operator's own credentials, which no device has; retry the upload with a new URL, which a held cloud refuses; ask the cloud until it answers a URL that lives longer than eight minutes.
- Choice: The last, right before the update. The suite now also shows the upload's own answer before it compares the output, because run 10 had thrown that answer away.
- The product stays as it is. A device whose URL expired asks for another one after the move (SYNC-087).
- Cost to reverse: low.
- Tags: e2e, aws, uploads

### STA-295 · step 5 · 2026-12-11 23:43 — a resumed upgrade always runs the install

- Question: A cloud from before release 1 takes two installs, and the first one records this checkout's code. When the second install stops behind its migration, neither the record nor the ledger shows unfinished work, and the next update skipped the install. What tells the next update to finish it?
- Alternatives: leave the record unwritten in an install that stops before a breaking upgrade, which lets an older checkout deploy over the new code; add a "complete" field to the record, which every reader must then know; run the install whenever the cloud is still held.
- Choice: The last. It costs one more redeploy when only the second copy of the files was missing, and it needs no new state. The choice "a resumed move after the migration runs only the second copy" still holds for the files.
- Cost to reverse: low.
- Tags: upgrade, cli

### STA-295 · step 5 · 2026-12-11 23:43 — the decision on files that members deleted becomes F53

- Question: Does the entry "the cleanup's catch-up copy skips files that members deleted" of 2026-12-11 18:09 belong to the owner?
- Alternatives: keep the entry; change the code now; ask the owner.
- Choice: Ask the owner, because the answer decides which member data the cleanup deletes, and the entry's reason does not match the code. The code keeps its present behaviour until the implementer builds the recommendation.
- Cost to reverse: low.
- Tags: data, cleanup

### STA-295 · step 5 · 2026-12-11 23:48 — the cleanup copies every old file that a record names (F53, option 1)

- Question: Which old files without a copy does the cleanup copy before it deletes the originals?
- Alternatives: those that a live record names; those that any record names, the Trash included; all of them.
- Choice: Those that any record names, the recommendation of F53. The number in the cleanup's question needs no new words: it counts the files that get no copy, and "no record names them" was wrong for a file in the Trash until now.
- Cost to reverse: low before a cleanup ran, high 30 days after one.
- Tags: data, cleanup

### STA-295 · step 5 · 2026-12-11 23:48 — a held cloud may upgrade without a backup after a person's yes (F54, option 1)

- Question: When does the update ask "Continue without a backup?"
- Alternatives: after every failed backup; only when the cloud cannot return to service; only in an update that resumes another one.
- Choice: Only when the cloud cannot return to service, which includes the first update of a cloud from before release 1. A cloud that can return does so (CLOUD-SETUP-251), and its operator can turn scheduled backups off and decline the backup there (CLOUD-SETUP-252).
- A backup that waits for another one brings no question, because a later update can take it. `--yes` answers the update's other questions and never this one. The final message repeats the reason after a no, so CLOUD-SETUP-233 keeps its text.
- A resumed update no longer stops when AWS refuses the list of kept backups. It counts as no backup, and the backup that follows fails with AWS's reason, where the question is.
- Cost to reverse: low.
- Tags: upgrade, backup, cli

### STA-295 · step 5 · 2026-12-11 23:48 — the guide advises release 1 first, and the command does not enforce it

Author: coordinator, 2026-12-11. The review is `pipeline/sta-295/review-c-1.md`, finding 8.

- Question: Must a cloud from before release 1 get release 1 before release 2?
- Alternatives: refuse the direct upgrade; advise release 1 first in the guide.
- Choice: Advise. CLOUD-SETUP-228 and R59 promise that an operator who skipped releases updates once. A refusal at the cloud step would come after this computer's store took the upgrade, which a release 1 checkout refuses. The direct path fails safe: a failure leaves the cloud held, with its data.
- The direct path costs members a longer pause, and only tests against stand-ins cover it.
- Cost to reverse: low.
- Tags: upgrade, docs

### STA-295 · step 6 · 2026-12-12 00:29 — an unanswered release stops the update

- Question: A failed backup returns the cloud to service, and the request to clear the flag gets no answer. Does the update still offer to continue without a backup?
- Alternatives: offer it, as before; read the flag again and decide; stop.
- Choice: Stop, and say that the cloud stays upgrading. The clear may have worked, and an upgrade must not start on a cloud that serves members. The next update reads the flag.
- Cost to reverse: low.
- Tags: upgrade, backup, cli

### STA-295 · step 6 · 2026-12-12 00:29 — every step that stops a held upgrade says that the cloud stays upgrading

- Question: Which failures name the cloud's state and the command?
- Alternatives: the backup and the health check alone; every step after the hold.
- Choice: Every step after the hold (CLOUD-SETUP-238). The text is the one that a failed backup already used.
- Cost to reverse: low.
- Tags: copy, upgrade, cli

### STA-295 · step 6 · 2026-12-12 00:29 — a held cloud goes on to its backup when backups cannot be set up

- Question: F54 offers a way past a failed backup. Does it also cover a failed setup of backups?
- Alternatives: stop at the setup; warn and go on to the backup, whose failure brings the offer.
- Choice: Warn and go on. The same account policy usually refuses both, and the operator had no way past the first.
- Cost to reverse: low.
- Tags: upgrade, backup, cli

### STA-295 · step 6 · 2026-12-12 00:29 — a question drops what the terminal already holds

- Question: Does the fix for a line typed ahead cover one question or all of them?
- Alternatives: only "Continue without a backup?"; every question.
- Choice: Every question, in `question()` of `packages/cli/src/io.ts` (CLI-041). An answer to a question that nobody has seen is no answer. Piped input never reached a question, so no script changes.
- Cost to reverse: low.
- Tags: cli

### STA-295 · step 6 · 2026-12-12 00:29 — the script that clears a member's cloud data refuses an older database

- Question: What does `clear-user-cloud-data.ts` do on a cloud that awaits upgrade `0002_common_data`?
- Alternatives: support both layouts; refuse before any deletion.
- Choice: Refuse, and name `starkeep update --platform`. The script serves maintenance, and support for both layouts would outlive its use.
- Cost to reverse: low.
- Tags: data, scripts

### STA-295 · step 6 · 2026-12-12 00:36 — the coordinator's rulings on findings 7 to 10 of review C-2

Author: coordinator, 2026-12-12. The implementer added the parts under "How". The review is `pipeline/sta-295/review-c-2.md`, and the numbers are its own.

- Question: Which of the four design findings does PR C fix, and how?
- Alternatives: for each finding, the review's fix, a smaller one, or a ticket.
- Choice:
  1. Finding 7: an update clears the "upgrading" flag only while the flag carries the time that this update set. One statement checks and clears. The end of an upgrade follows the same rule. Otherwise the update says that another update holds the cloud, and exits 1.
  2. Finding 8: an update takes the resume path on a cloud that cannot serve without the upgrade, also without a flag.
  3. Finding 10: a yes to "Continue without a backup?" also prints the failed backup's log path.
  4. Finding 9: the message of a failed first install names the cloud's state where the code can tell. No ticket was needed.
- How, finding 7: the check alone does not stop the review's sequence, because the second update left the first one's time in the flag. An update that resumes another one now takes the flag over and adds one millisecond to its time. The time still tells a backup from before the hold from one after it, so no valid backup is taken twice. An update that finds a flag where it wanted to set one stops before any change.
- How, finding 8: only a cloud that names a missing upgrade in its health counts as down. Without an answer, the update asks "Continue?" as before, because the resume path asks nothing.
- How, finding 9: the update says "The cloud stays upgrading." when the cloud names the missing upgrade. Without an answer, or with the old code still running, the error stands alone.
- What stays: "Backup failed: <reason>. The upgrade did not start." still opens the message of a cloud that stays held, because CLOUD-SETUP-233 states it. The next line always says that the cloud stays upgrading.
- Cost to reverse: low. The flag's table keeps its columns.
- Tags: upgrade, backup, cli

### STA-295 · step 6 · 2026-12-12 01:05 — a hold whose answer got lost

- Question: The connection drops while an update takes a serving cloud out of service. What does the update say of the cloud?
- Alternatives: the error alone, as before; always "The cloud stays upgrading."; read the flag again; repeat the write.
- Choice: Read the flag again, and add "The cloud stays upgrading." only when the flag is there (CLOUD-SETUP-270). When the second read fails too, the error stands alone, as for a failed first install (MIGRATE-034). A repeated write would meet the update's own flag and report another update.
- Cost to reverse: low.
- Tags: copy, upgrade, cli

### STA-295 · step 6 · 2026-12-12 01:05 — the end of PR C's reviews, and its cloud runs

Author: coordinator, 2026-12-12.

- Question: What happens with finding 3 of `review-c-3.md`, does PR C need a fourth review, and when does PR C meet the cloud?
- Alternatives: fix finding 3 before the cloud runs; a fourth review of the last three fixes; tier 3 standard and extended on PR C's head alone.
- Choice: Finding 3 goes to the owner as F55, with the recommendation to keep the code. The last fixes get no fourth review, because each is a few lines with a test that failed first, and the full unit and integration tiers passed after them. PR C runs the upgrade journey from release 1 on its own head, because the statements of the hold have not met Aurora DSQL. Tier 3 standard and extended run once on PR D's head, as the entry of 2026-12-11 14:35 says. PR C therefore stays a draft until those runs pass, and PR D starts now on a branch stacked on PR C.
- Cost to reverse: low.
- Tags: process, upgrade
- Review exemption: 0512db54381a — a small fix of the third review with a test that failed first; the coordinator read the diff
- Review exemption: 862dc30181c9 — a small fix of the third review with a test that failed first; the coordinator read the diff
- Review exemption: 5ead61da84f0 — one sentence of the upgrade guide, no code
- Review exemption: 95e01ebe7fcc — records of a run, no code
- Review exemption: 6a40565a8c11 — the third review itself and its records, no code

### STA-295 · step 7 · 2026-12-12 02:42 — the upgrade journey starts from a release 1 run with one failed step

- Question: Release 1's own journey failed one step near its end, on the known STA-337. Does the upgrade journey start from that stack?
- Alternatives: tear the stack down and install release 1 again, about 40 minutes; run release 1's journey again on the kept stack.
- Choice: Start from that stack. The failed step reads an app's row after a reinstall, and every step that installs release 1 and fills it passed. The upgrade suite checks release 1's layout itself before it changes anything, and it passed.
- Cost to reverse: low. Another run needs a teardown and release 1's journey.
- Tags: process, upgrade

### STA-295 · step 4 · 2026-12-12 01:40 — how PR D's grants fit the roles document

- Question: Every app's role now reaches the one schema `app_data`. How does one app stay out of another's tables, as principle 1 of `docs/data-roles-and-permissions.md` asks?
- Alternatives: grants on each table by name; one owner role per app for its tables; a view per app.
- Choice: Grants on each table by name. `admin` owns the schema and every table, an app's role holds `USAGE` on `app_data` and `SELECT, INSERT, UPDATE, DELETE` on its own tables, and nothing grants on all tables or by default. A table that a later install makes is therefore closed to every earlier app. `packages/admin-installer/__tests__/integration/cloud-app-data.test.ts` and `cloud-app-data-migration.test.ts` try both with real roles. Two things change against one schema per app: `USAGE` lets a role learn the names of other apps' tables, as it already did in `common_data`, and `admin` is no longer a member of each app's role, which only `CREATE SCHEMA … AUTHORIZATION` needed. A moved table keeps the rights that release 1 granted on it. The section "App tables share one schema, and each table's grants confine it" of the document states the rules.
- Cost to reverse: medium, a change of grants on live tables.
- Tags: security, data, upgrade

### STA-295 · step 4 · 2026-12-12 01:40 — a cloud with ten schemas frees one through `platform`

- Question: `app_data` is an eleventh schema on a full cloud. Plan step D3.1 renames one app's schema to `app_data` and then takes the app's rights in it back.
- Alternatives: rename one app's schema, as the plan says; move the tables of the app with the fewest tables into `platform` for the moment, drop the app's schema, create `app_data`.
- Choice: The second, which is the plan's fallback K4. A renamed schema keeps its owner's rights and default privileges until four more statements ran, and a run that stops between them leaves an app's role with rights on later tables. The moved tables keep their own grants in `platform`, and their names hold a `$`, which no app ID and no declared table holds, so a resumed run finds them. An app called `data`, whose schema is already named `app_data`, takes the same way.
- Cost to reverse: low, the migration is not released.
- Tags: upgrade, data

### STA-295 · step 4 · 2026-12-12 01:40 — names of keys and indexes hold a `$`

- Question: Release 1 named an index after its schema and table. Two apps, such as `a` with the table `b__c` and `a__b` with `c`, can ask for one index name in one schema, and `CREATE INDEX IF NOT EXISTS` would then skip the second app's index silently.
- Alternatives: the table's name and the columns joined by `_`; joined by `$`, shortened with a hash over 63 characters.
- Choice: `$`, as in `planner__notes$user_id$updated_at`, because no table and no column name holds one. The install looks for an index by its columns, not its name, so a moved app gains no second index. The move renames the primary keys and leaves an index its old name unless two would collide.
- Cost to reverse: low.
- Tags: data, upgrade

### STA-295 · step 4 · 2026-12-12 01:40 — an upgrade that cannot run is refused before the question

- Question: Two old tables can ask for one new name (F56). When does the operator learn of it?
- Alternatives: in the migration, after the backup and with the cloud held; before the question, and again in the migration.
- Choice: Before the question. The CLI asks the database through the installer's connection, which reads the catalog alone, and the migration checks again before its first change. F56 asks the owner what the upgrade should do with such a table.
- Cost to reverse: low.
- Tags: upgrade, process

### STA-295 · step 4 · 2026-12-12 01:40 — an install refuses an app whose ID gives another app's table names

- Question: `day-planner` and `day_planner` both become `day_planner__<table>`. Release 1 gave both one schema and one role as well.
- Alternatives: leave the case to the check of each table; refuse the second app by its ID.
- Choice: Refuse by its ID, with "The cloud cannot hold day_planner beside day-planner, because it gives both the same table names." The check of each table reads whose a table is from its grants, and both apps have the same role name, so that check cannot tell them apart and the second app would read the first one's rows.
- Cost to reverse: low, a refusal that a later release can lift.
- Tags: security, data

### STA-295 · step 4 · 2026-12-12 01:40 — a table's owner is read from its grants

- Question: The install and the deletion of an app's data must know which tables are an app's, and a name such as `a__b__c` does not say it.
- Alternatives: a list in `platform`; the table's access list.
- Choice: The access list: the app's table is the one that the app's role may insert into. A list could disagree with the grants, and the grants are what protects the table. Delete-data therefore also drops a table that the manifest no longer declares.
- Cost to reverse: low.
- Tags: data

### STA-295 · step 4 · 2026-12-12 01:40 — each statement of the move tries again after a conflict

- Question: Aurora DSQL refuses a statement with 40001 when another transaction changed the catalog. The migration's own retry allows five attempts for a whole run of about 100 statements.
- Alternatives: the run's five attempts; five attempts for each statement.
- Choice: Five for each statement, because every statement is a transaction of its own and the run resumes at each one.
- Cost to reverse: low.
- Tags: upgrade

### STA-295 · step 4 · 2026-12-12 01:40 — one backup covers both upgrades of one update

- Question: An update that stops between `0002_common_data` and `0003_app_data` leaves a held cloud. Does the next update back up again, and which upgrade does it name?
- Alternatives: a second backup before `0003_app_data`; the first backup alone.
- Choice: The first backup alone. The flag names the first upgrade of the update, and once that upgrade started, its backup holds everything that members wrote, because the cloud is held since. The output names the upgrade that still has to run.
- Cost to reverse: low.
- Tags: upgrade

### STA-295 · step 5 · 2026-12-12 02:27 — the coordinator accepts three choices of PR D

- Question: Do three choices of step 4 stand: an install refuses an app whose ID differs from another app's only by `-` or `_`, one app's tables pass through `platform` on a database with ten schemas, and a resumed update takes no second backup between `0002_common_data` and `0003_app_data`?
- Alternatives: the choices as built; the other options of their entries of step 4.
- Choice: As built (coordinator, 2026-12-12). Reviewer A looked for a reason against each and found none. Two such IDs share one Postgres role, so no grant keeps the apps apart. The tables keep their own grants in `platform`, which has no default privileges, and the move passes as a role that is no superuser. The flag names the first upgrade, and members wrote nothing since, so the first backup covers both.
- Cost to reverse: low, until the release.
- Tags: security, data, upgrade

### STA-295 · step 5 · 2026-12-12 02:27 — an install and a data deletion ask the ledger whether the move ended

- Question: `app_data` exists from the move's first statement on. What keeps an install or a data deletion away until the last table is in it?
- Alternatives: the update takes every app's lock; the install reads the maintenance flag; both ask the ledger for a finished `0003_app_data`.
- Choice: The ledger. A lock holds on one computer alone, and the flag can be absent on a cloud that a stopped update left behind (MIGRATE-033). The operator reads the same message as on a cloud from before the move.
- Cost to reverse: low.
- Tags: data, upgrade

### STA-295 · step 4 · 2026-12-12 02:38 — the upgrade of a full cloud database gets a suite of its own

- Question: Two points of PR D need a cloud that no journey builds: one with ten schemas, and one that took `0002_common_data` alone. How does the shipper check them?
- Alternatives: steps in the upgrade journey; a script with statements to run by hand; a suite of its own behind `STARKEEP_AWS_FULL_DATABASE=1`.
- Choice: A suite of its own, `e2e-aws/src/full-database.test.ts`. The journey starts from release 1 and cannot hold the second state. A suite records its result in the scenario marks, and the same command continues a run that stopped. Its SQL runs in a unit test on PGlite with DSQL's schema limit.
- Cost to reverse: low.
- Tags: test

### STA-295 · step 4 · 2026-12-12 02:38 — the full-database suite brings the harness's first coded guard for disposable stacks

- Question: The follow-up asks for the harness's existing guard. The harness has none in its TypeScript code: the rule "a prefix that starts with `sktest` is disposable" stands in `skill-profiles/test-changes.md`, and the teardown script goes by the cluster's deletion protection. What refuses a real stack?
- Alternatives: the prefix rule alone; the prefix rule, the live deployments on this computer, and the cluster's tag and deletion protection.
- Choice: All four, in `whyNotDisposable` of `e2e-aws/src/full-database.ts`. The prefix and the live deployments are checked before any request to AWS, and the cluster before any statement. The journeys keep their behaviour.
- Cost to reverse: low.
- Tags: test, security

### STA-295 · step 4 · 2026-12-12 02:38 — a missed sighting in the platform schema fails the last step alone

- Question: The tables wait in `platform` for seconds. The check that they went through it can miss them on a correct upgrade. Is the sighting a check or a log line?
- Alternatives: a log line; a check in the middle of the suite; a check as the last step, after the cleanup.
- Choice: The last step. The stack is clean by then, every other result is recorded, and a red step asks the shipper to look. The refused schema and the new `app_data` show the way indirectly.
- Cost to reverse: low.
- Tags: test

### STA-295 · step 4 · 2026-12-12 02:50 — the full-database suite kills the detached install, not the command

- Question: The coordinator asks for one option that stops a CLI call at a line of its output, and for a stop while tables move. The install runs detached and goes on after its command dies, and it prints no line while tables move. How does the suite stop the move?
- Alternatives: a new line in the install's output, which is product code; a stop of the command alone; a kill of the detached run once the database shows a table on its way.
- Choice: Both tools, each where it fits. `stopAtLine` of `runCliProcess` stops the command in the journey, where nothing runs detached. `killDetachedRun` ends the install in the full-database suite with SIGKILL, as a lost computer does. The database upgrade runs before Pulumi starts, so the kill leaves no Pulumi lock.
- Cost to reverse: low.
- Tags: test, upgrade

### STA-295 · step 4 · 2026-12-12 02:50 — made-up apps hold the rows of the stopped move

- Question: PR C's journey uninstalled Probe and deleted its data, so `sktest95` holds Drive's app tables alone. An install of this checkout refuses a cloud before the move. Which app brings rows?
- Alternatives: install Probe from PR C's checkout first; two made-up apps, written as release 1 laid an app out.
- Choice: The made-up apps `2do` and `2do-list`, with ten tables and a row in each. They need no second checkout, they cover the names and equal index names that no real app has, and ten tables give the move the length that a stop needs. The journey moves Probe's and Drive's real rows.
- Cost to reverse: low.
- Tags: test

### STA-295 · step 4 · 2026-12-12 02:50 — PR C's records come in by a merge

- Question: PR C's branch gained one commit of records, b1fcfb6c. Does PR D rebase onto it or merge it?
- Alternatives: rebase, which gives every commit of PR D a new SHA; merge.
- Choice: Merge. The marks, the run log and `review-d-1.md` cite PR D's commits by SHA. The rebase after PR C landed removes the merge commit.
- Cost to reverse: low.
- Tags: process

### STA-295 · step 6 · 2026-12-12 03:53 — one check for each table, before its first rename, finds a second table

- Question: Finding 1 of `review-d-3.md` asks for a check before each of the two renames of `gather-app-tables.ts`. Where does it stand, and does the third rename, `SET SCHEMA`, need it?
- Alternatives: a check before every statement that gives a table a new name or schema; one check for each table and each start of its way, over every name that the table still needs.
- Choice: One check, `refuseSecondTable`. It stands where a run takes up a table: in an app's schema, in `platform`, and under its name on the way in `app_data`. One catalog read shows both tables at one moment, so the table that a second update moves at the same time never counts twice. Only when two tables exist does the check read them, with `SELECT EXISTS`. The early check leaves both tables under the names that the message gives.
- The third rename needs it. Observed on PGlite before the fix, with a run that stopped while `notes` waited in `platform`: `relation "a$_notes" already exists in schema "platform"`. The same happened to an app called `data`. A table that waits in `platform` can also meet its second one in `app_data`, after its last rename.
- Observed: the key keeps the second state of the review rare. Release 1 names the key of a table, and Postgres refuses the second table while the first one, still in the app's schema, holds that name. The state needs a key that the move renamed already, as two apps with equal index names have. The test reaches it that way and by hand. Aurora DSQL was not asked.
- Not covered: an install for an app called `data`, after the move replaced the schema `app_data`, makes an empty table `app_data.notes` that no rename meets. The update finishes and the table stays. No known app has that ID.
- A normal run keeps its statements. A scratch test recorded every statement of the move on dec7ec38 and with the fix, for a cloud without apps, five apps with equal index names among them, an app called `data`, and ten schemas. Without the new catalog reads, the two lists are equal, statement by statement: 19, 145, 74 and 159 statements, plus 0, 21, 14 and 28 checks, and no `SELECT EXISTS`. Two moves at once ended whole in 60 of 60 random interleavings on PGlite, and none of them reported a second table. The catalog read has not run on Aurora DSQL yet. The upgrade journey on the final head will run it.
- Cost to reverse: low.
- Tags: data, upgrade

### STA-295 · step 6 · 2026-12-12 03:53 — with rows in both tables, the message names no way out

- Question: What does the operator read when both tables hold rows?
- Alternatives: steps to merge the rows; a message that says to drop neither, and why.
- Choice: The message alone. No known sequence fills the second table, because the cloud answers no writes while it is held. Steps for a merge would be untested instructions over stored rows.
- Cost to reverse: low, one message and one sentence of the guide.
- Tags: data, upgrade, copy

### STA-295 · step 8 · 2026-12-12 04:46 — PR C waits for three answers alone

Author: coordinator, 2026-12-12.

- Question: What does PR C still need before its merge?
- Alternatives: another cloud run on PR C's head; a merge with the questions open.
- Choice: The answers to F53, F54 and F55, which move to "Needs an answer". The upgrade journey passed on PR C's code (17/0/0 on 427912e8), and the upgrade, full-database and extended runs passed on PR D's head, which holds PR C's code. PR C and PR D merge one right after the other.
- Cost to reverse: low.
- Tags: process
- Review exemption: b1fcfb6c5dc3 — records of a cloud run, no code

### STA-295 · step 8 · 2026-12-12 04:47 — PR D's last fix gets no fourth review, and the custom-domain tier runs

Author: coordinator, 2026-12-12.

- Question: Does the fix of finding 1 of `review-d-3.md` need a fourth review, do the cloud runs on earlier commits count, and which tier still has to run?
- Alternatives: a fourth review; a second extended run on the last head; leave CLOUD-RUN-080 without a run.
- Choice: No fourth review. The fix is small, its tests failed first, one of them stops the move at every statement, the coordinator read the diff, and the full unit and integration tiers passed on it. The upgrade journey ran on this code. The extended run on 50cba65b counts, because a fresh cloud has no old tables to move, and the fix changes the move alone. The custom-domain tier runs once, because PR C changed the edge function that answers file links, and CLOUD-RUN-080 has had no run since.
- Cost to reverse: low.
- Tags: process, test
- Review exemption: 58f733bb560c — a small fix of the third review with tests that failed first; the full unit and integration tiers passed on it, and the coordinator read the diff
- Review exemption: 2f202d21bdef — marks and records of a run, no code
- Review exemption: 68ff2d24de87 — marks and records of a run, no code
- Review exemption: b21bd8b90c3a — a repository question and a run-log row, no code

### STA-295 · step 8 · 2026-12-12 05:38 — the marks of the custom-domain run need no review

Author: coordinator, 2026-12-12.

- Question: Does the commit with the marks of the custom-domain run need a review?
- Alternatives: a review of three changed record files.
- Choice: No. It changes `state.md`, one mark and one run-log row. The run passed 40/0/0 on 11f02027.
- Cost to reverse: low.
- Tags: process
- Review exemption: 7d35365d2a58 — marks and records of a run, no code

### STA-295 · step 8 · 2026-12-12 08:24 — the owner's answers match the code

Author: coordinator, 2026-12-12.

- Question: What do the owner's answers to F53, F54 and F55 change?
- Alternatives: none. The owner chose option 1 three times, and the code holds option 1.
- Choice: SHARED-219 and CLOUD-SETUP-235 to CLOUD-SETUP-237 become confirmed. No code changes.
- Cost to reverse: low.
- Tags: process
- Review exemption: 44e6d95a510f — the owner's answers in scenario marks, no code

### STA-295 · step 8 · 2026-12-12 08:37 — rebase onto main d1159664 (#286, PR C)

Author: coordinator, 2026-12-12.

- Question: How does PR D move onto main after PR C's merge, and does the move need a review?
- Alternatives: a merge of main; a rebase, as the repository requires.
- Choice: A rebase without PR C's commits and without the two merge commits, from fbdeac13 to 11c467d4. Both trees are equal, so the cloud runs, the local tiers and the three reviews cover the same code. `git range-diff` shows 23 commits unchanged and 6 changed, whose differences lie in `pipeline/sta-295/` and `scenarios/` alone. One new commit, 11c467d4, brings the records together. No code conflicted.
- Entries and notes above name commits by their hashes before the rebase.
- Cost to reverse: low.
- Tags: process
- Review exemption: f5cd610121f4 — the rebase removed the reviewed head from the branch; the tree equals the reviewed and tested tree, apart from the commits below
- Review exemption: 74634853cad4 — one sentence of the upgrade output, exempt before the rebase as 58f733bb
- Review exemption: 0776363d07c5 — records of the unit and integration runs, no code
- Review exemption: 6ca2c0c31724 — records of a cloud run, no code
- Review exemption: 88d1f566857c — a repository question and a run-log row, no code
- Review exemption: ba6c862d2e08 — records of a cloud run, no code
- Review exemption: 11c467d4773d — the records brought together after the rebase, no code
