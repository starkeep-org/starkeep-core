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
