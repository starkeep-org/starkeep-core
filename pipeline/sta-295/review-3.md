# STA-295 PR A, review 3 (Reviewer C, pipeline step 7)

Reviewer: `rev3-295a`, 2026-12-10. Branch `feat/sta-295-versioned-migrations`, reviewed at 0a845411 on main 61e644c8, the change `git diff origin/main...HEAD` (PR #282). Inputs: `requirements.md`, `plan.md`, `decisions.md`, `owner-questions.md`, and the code. The review ran by the `write-self-code-review` skill in autonomous mode. The reviewer formed the findings from the code and from an end-to-end run of the local side, and read `review-1.md` and `review-2.md` afterwards. The review's focus: a run of the local paths, test strength, simplicity and the upgrade's copy.

## Findings

The review found eight problems. It fixed five and hands three to the implementer as design findings.

1. A first cloud install that stopped between the creation of the ledger's table and the flag's table left every later `starkeep update --platform` failing on "relation does not exist", before the install that would finish the tables. **Fixed** (e23dd455).
2. MIGRATE-014's second Then, the next start after a failed upgrade, had no test, and its coverage line left it to tier 3, which never starts a local data server. The runner's retry test retried a different upgrade. **Fixed** (0722ca7c).
3. MIGRATE-013's test checked the health of a store that held no record, so "the same documents as before" held trivially. **Fixed** (0722ca7c).
4. The Lambda bundle carried a test-only fixture, `currentPlatformState`, with made-up times and a "test" build. **Fixed** (0680f1f1).
5. CLOUD-SETUP-230 is the only scenario in the repository without a tag. **Fixed** (c97b94e4).
6. Four confirmed scenarios say the output "ends with" "The cloud is back in service.", while decision "the flag clears before Drive's redeploy and the backup setup" prints Drive's lines after it, and the CLI test of CLOUD-SETUP-214 asserts that order. **Design finding I.**
7. `starkeep update --platform` restarts the local data server without a word about its data's upgrade, and reports "Started" after 20 seconds whether or not the upgrade finished or failed. **Design finding J.**
8. Two lines of upgrade copy repeat themselves: the Data Server card's description while it upgrades, and the redeploy line on the two-install path. **Design finding K**, for the owner's visual review.

## Design findings for the implementer

### I. "The output ends with 'The cloud is back in service.'" contradicts the flag's place in the update

- Where: `scenarios/cloud-setup.md` (CLOUD-SETUP-214, CLOUD-SETUP-216, CLOUD-SETUP-228, CLOUD-SETUP-230), `packages/cli/src/commands/platform.ts` (`applyPlatform`), `packages/cli/__tests__/update-platform.test.ts` ("asks before an upgrade that changes stored data, holds the cloud through it, and serves again before Drive").
- Defect in the scenarios' text, by code reading and the cited test. The flag clears right after the cloud data server's checks, and Drive's redeploy and the backup step follow (decision "the flag clears before Drive's redeploy and the backup setup"). With Drive to redeploy, the output continues with "Redeploying Drive…" and Drive's lines, and the CLOUD-SETUP-214 test asserts exactly that order. The other three tests pass "ends with" only because their stand-in cloud has nothing after the flag. The top-level `starkeep update` also prints the apps' part after the platform.
- The scenarios are confirmed, so the reviewer leaves the wording to the implementer. Suggested fix: "the output then says 'The cloud is back in service.' after the cloud data server redeploys", which keeps the owner's intent (the cloud returns to service after the redeploy and the read) and matches the decision. If the owner meant the last line literally, the flag clears after Drive and the backups instead, which the decision rejected.

### J. The local update says nothing about the data's upgrade

- Where: `packages/cli/src/commands/platform.ts` (`restartPlatformServices`), `packages/operator/src/daemons.ts` (`spawnDaemon`, `START_BIND_TIMEOUT_MS`), `apps/local-data-server/server.ts` (`main`).
- Observed in the end-to-end run (section "End-to-end run"): `starkeep update --platform --local` printed "Stopping data-server…", "Starting data-server…" and "Started data-server on http://localhost:19833.", and exited 0. The stamp line "data.db: recorded at 0001_baseline." went only to the server's log.
- By code reading: the start waits up to 20 seconds for the port, then reports success while the process lives. The data server listens only after its migrations, so an upgrade longer than 20 seconds, such as PR C's key rewrite on a large library, gets "Started" while it still runs, and a failure after the 20 seconds never reaches the terminal; the person learns of it from admin-web's card or `starkeep status`. A failure within 20 seconds reaches the terminal as the log's tail, which holds the right message.
- No scenario covers the terminal's side of a local upgrade, and release 1's baseline takes milliseconds, so the gap opens with PR C. Suggested direction: while `data-server-state.json` says `upgrading`, the start keeps waiting and prints one line, such as "Upgrading this computer's data…", and a `failed` state ends the start with its message. A scenario in `data-upgrades.md` should state it. The choice touches the shared start path of admin-web and the CLI, so it goes to the implementer, and it can wait for PR C.

### K. Two small copy points for the owner's visual review

- Where: `apps/admin-web/src/pages/Dashboard.tsx` (the Data Server card's description), `packages/cli/src/commands/platform.ts` (`REDEPLOY_LINE`).
- The card shows the badge "Upgrading" and the description "Upgrading this computer's data.", which says the badge again. Dropping the sentence would bring back "The local data server must be running for local features to work.", which reads wrong during an upgrade, so the sentence earns its place unless the description goes empty. The implementer may keep it.
- The two-install path prints "Redeploying the cloud data server. This takes 10 to 20 minutes." twice, once per install, with nothing between them that says why. The path waits for PR C's first breaking upgrade. A shorter second line, or none, would read better; the reviewer makes no change, because CLOUD-SETUP-211 names the line and the two installs print it from one hook.

## Fixed

### 1. The flag reads as unset where its table does not exist yet (e23dd455)

- Where: `packages/admin-installer/src/dsql-migrations/state.ts` (`readMaintenance`).
- `ensurePlatformTables` creates `platform.schema_migrations` and then `platform.maintenance` in two transactions, as DSQL allows one DDL statement per transaction. `readMaintenance` checked for the ledger's table before reading the flag's. A first install that stopped between the two statements therefore left a ledger with no flag table. `starkeep update --platform` reads the flag (`readCloudDatabase`) before it runs the install that would create the table, so every later update stopped with "relation "platform.maintenance" does not exist", and `starkeep cloud domain` and `starkeep cloud cost report` stopped the same way. Only admin-web's redeploy, whose runner reads no flag, would have recovered the cloud.
- Review 2 declined a neighbouring case, an empty ledger after the same stop, because only a log line differs. This case differs: the update cannot proceed at all.
- Test first: `dsql-migrations.test.ts` › "the maintenance flag > reads as unset after a first run that stopped between the ledger's table and the flag's, and the next run creates it" failed with the relation error before the fix and passes after it.
- Options: create the flag's table before the ledger's, so the ledger implies the flag; or have `readMaintenance` check the flag's own table. The second won, because it makes the read depend on the table it reads rather than on an order in another function, and the cost stays one catalog query.

### 2. MIGRATE-014's retry and MIGRATE-013's rows have tests (0722ca7c)

- Where: `packages/storage-sqlite/__tests__/migrations-runner.test.ts` ("reports a failed upgrade by its ID and reason, and retries it at the next open (MIGRATE-014)"), `apps/local-data-server/__tests__/integration/data-upgrades.test.ts`, `scenarios/data-upgrades.md` (MIGRATE-014).
- The runner test now fails an upgrade on a missing table, checks the exact message and that the ledger holds only the baseline, then fixes the cause and retries the same upgrade, which records and fills its column. Before, the retry ran a different upgrade.
- A new local data server test refuses a start, removes the cause, starts again, and finds health 200, no failure in the state file and the "current" line. MIGRATE-014 cites both tests, and its coverage line now names what stays untested (a real full disk and the rendered page) rather than tier 3.
- MIGRATE-013's test now starts on a store ahead by an additive upgrade that holds a record, and reads the record back after the start.
- These change tests only, so no test failed first; both runs passed on the fixed head.

### 3. The platform state fixture lives with the tests (0680f1f1)

- Where: `packages/admin-installer/builtin-apps/cloud-data-server/src/platform-state.ts`, new `__tests__/platform-state-fixtures.ts`.
- `currentPlatformState` built a ledger with fixed 2026-12-09 times and the build "test", and only the setup file and the handler tests called it. It now sits in a fixture file beside them. Behaviour stays the same: the cloud data server's 838 unit tests, its typecheck and its lint pass.

### 4. CLOUD-SETUP-230 carries `@cloud` (c97b94e4)

- Where: `scenarios/cloud-setup.md`. The checker accepts a scenario without a tag, so `pnpm check:scenarios:strict` passed before and after.
- Every other scenario in `scenarios/` carries at least one tag from the README's tags table. CLOUD-SETUP-230 runs entirely in the cloud.

## Declined

- `cloudCodeReadsFlag` and `cloudServes` in `packages/cli/src/commands/cloud-database.ts` each fetch the cloud's `/health` and read `syncProtocolVersion`. A shared helper would save about six lines and add a name to learn; two short blocks read more simply.
- `readPlatformState` in the cloud data server and `readCloudDatabase` in the CLI compose the same two reads, and each refresh runs four small queries (two catalog checks and two reads). One combined statement would save round trips nobody has measured; plan contingency C7 already covers a measured cost from tier 3.
- The update waits one cache period after it sets the flag even on the two-install path, where the first install's code already holds the cloud as behind (MIGRATE-021). The wait costs 10 seconds on a path that runs once per release at most, and a separate branch would add a case to test.

## Review 1's and review 2's design findings

- A (review 1), the two-install path for a cloud from before the ledger: answered, and the answer holds up in code reading. The second install runs under the flag, and the first install's code holds the cloud while the database is behind.
- D (review 1), the platform-state cache: answered. The cache now keeps the last state and waits out the period after a failed read, with tests on a fake clock.
- F (review 2), a first install that stopped before its deploy: answered with the `/health` probe. The probe's premise holds: commit 7b8d01ec added `syncProtocolVersion` to the cloud's health and the flag check together, and a probe that fails takes the safe path. Fixed finding 1 closes a second stop inside the same first install, which F's answer did not cover because the update failed before reaching the probe.
- G and H (review 2), the S3 and dispatcher gap and the sample read: recorded for PR C in the plan's outline. H's note is right that `cloudServes` reads `shared.app_registry` through the installer, so CLOUD-SETUP-214's "a member's records read back" is not what release 1 checks either; PR C's fix should make the read a member-facing one, and CLOUD-SETUP-214's coverage line should say so until then.
- B, C and E: answered, as review 2 records.

## The six questions

### 1. Are these the right problems?

No concerns. PR A's six problems match `requirements.md` problems 1 to 5 and R27's window.

### 2. Are these the right solutions?

- The solutions cover R1 to R31, R58 and R59.
- Design finding J names a gap no requirement states: the terminal's side of a long local upgrade.

### 3. Is the design sound?

- Fixed finding 1 and design finding J sit here.
- Design rules: PR A creates no AWS resource and changes no bootstrap resource, so neither teardown rule applies. The review's fixes change no grant, so `docs/data-roles-and-permissions.md` and the reachability tables of reviews 1 and 2 stand.
- Robustness under throttles: the review's fix adds one catalog query to a read that already fails soft in the cloud data server and stops the CLI with an error that names nothing new.

### 4. Is the test coverage strong enough?

The review checked each scenario in the reserved ranges with a `# Test:` line against its Then clauses.

- Fixed finding 2 covers MIGRATE-014's retry and MIGRATE-013's rows.
- Design finding I: CLOUD-SETUP-214's cited test asserts an order its scenario's text rules out.
- These citations assert the Then clauses themselves, within what their coverage lines leave out: MIGRATE-001, MIGRATE-002, MIGRATE-004 to MIGRATE-010, MIGRATE-012, MIGRATE-017, MIGRATE-027, SYNC-084, SYNC-086, CLOUD-SETUP-211 to CLOUD-SETUP-213, CLOUD-SETUP-215 to CLOUD-SETUP-219 and CLOUD-SETUP-228. CLOUD-SETUP-230's "members' cloud apps answer no requests" rests on the flag being set during the second install and on the deployed code reading it, which is the mechanism, and its coverage line says a live run waits.
- These assert a proxy, and each carries a `# Coverage: partial.` line that names the gap: MIGRATE-011 and SYNC-075 and SYNC-077's card halves derive the card from a function rather than render the page; MIGRATE-021 calls `platformRefusal` rather than the handler, though the handler's own path is the one CLOUD-SETUP-214's handler test drives; SYNC-082's two example rows call `syncVersionRefusalFor`, and only version 2 goes through the handler; SYNC-085 stands in a reopen for the reload. None asserts known-wrong behaviour.
- CLOUD-SETUP-214's Then "a member's records read back" has a stand-in `serves` in the CLI test, and release 1's real check reads the app registry through the installer (review 2, H). The coverage line does not say so; the implementer should add it with finding I's rewording.

### 5. Is it as simple as it can be?

- The two-install path, `stopBeforeBreaking` and `cloudCodeReadsFlag` each carry their weight. `stopBeforeBreaking` cannot fold into the absence of `allowBreaking`: admin-web's redeploy must leave a cloud with a pending breaking upgrade unchanged (CLOUD-SETUP-218), so it may not stamp or run the additive upgrades before refusing. `cloudCodeReadsFlag` cannot replace the check of an absent ledger: a cold install whose schema step failed runs the new code with no flag table.
- The platform-state cache is one closure with two test seams. Fixed finding 3 moved the one test-only function out.
- Section "Declined" records three simplifications the review weighed and left.

### 6. Do the scenarios hold up?

- `pnpm check:scenarios:strict` reported 0 errors on the final head (section "Tests run by this review").
- Fixed finding 4 tags CLOUD-SETUP-230. Design finding I rewords four Then clauses.

## End-to-end run

The run used a scratch `HOME`, scratch `STARKEEP_DIR` folders and ports 19831 to 19837 under the session's scratchpad. It never touched the owner's `~/.starkeep` or the owner's data server on port 9820, and every server it started was stopped. No cloud was configured, so the cloud side ran only through the unit and PGlite tests.

1. Main's build (61e644c8, in a scratch worktree) started a data server on an empty store, watched a folder of four files, and stopped. The store held four records and no ledger.
2. The branch's data server (0a845411) started on a copy of that store, logged "data.db: recorded at 0001_baseline.", and served. The ledger held one row, `0001_baseline`, additive, build `0a845411b7dd`. `/health` answered `{"status":"ok","protocolVersion":"1.2.0","syncProtocolVersion":1,"updateRequired":null}`. The four records stayed, and no `data-server-state.json` remained.
3. A second start logged "data.db: current, 0001_baseline.".
4. `starkeep update --platform --local --yes`, run from main's CLI in a scratch branch whose upstream is the feature branch, pulled 61e644c8 → 0a845411, installed, restarted the running data server, and exited 0. The restarted server stamped the store at the baseline with its four records. The terminal showed no line about the stamp (design finding J).
5. `starkeep update --platform --local --to 61e644c8 --yes` returned the checkout to main, and main's data server started on the stamped store and served the four files. A pull back to 0a845411 started with "data.db: current, 0001_baseline.".
6. A store with a ledger row `0002_rename` of kind breaking: the start exited 1 with "data.db holds upgrade 0002_rename, which this build does not know. Run `starkeep update --platform`.", the state file held the same message as `failed`, and the file's hash stayed the same.
7. A foreign SQLite file with one table: the start exited 1 with "data.db matches no known Starkeep layout. Nothing was changed.", with the same state file and an unchanged hash.
8. An empty folder: "data.db: created at 0001_baseline." and the same `/health`.

The local data server's two STA-295 integration files (`data-upgrades.test.ts`, `sync-version.test.ts`) also passed, 9 tests, on 0a845411, before the review's changes.

## Tests run by this review

| Command                                                                                                                                                                      | Commit                         | Result                                                                                                             |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `pnpm exec vitest run --project integration --maxWorkers=2` of `data-upgrades.test.ts` and `sync-version.test.ts` in `apps/local-data-server`                                | 0a845411                       | 9 passed                                                                                                           |
| `pnpm exec vitest run --project integration --maxWorkers=2 __tests__/integration/dsql-migrations.test.ts -t "stopped between"` in `packages/admin-installer`, before the fix | 0a845411 plus the new test     | 1 failed, as expected                                                                                              |
| The same file, whole, after the fix                                                                                                                                          | e23dd455's tree                | 16 passed                                                                                                          |
| `pnpm exec vitest run --project unit --maxWorkers=2` in `packages/admin-installer`                                                                                           | e23dd455's tree                | 1214 passed                                                                                                        |
| `pnpm test -- --maxWorkers=2` in the cloud data server                                                                                                                       | e23dd455's tree, then 0680f1f1 | 838 passed, twice                                                                                                  |
| `pnpm exec vitest run --project unit --maxWorkers=2 __tests__/migrations-runner.test.ts` in `packages/storage-sqlite`                                                        | 0722ca7c's tree                | 11 passed                                                                                                          |
| `pnpm exec vitest run --project integration --maxWorkers=2 __tests__/integration/data-upgrades.test.ts` in `apps/local-data-server`                                          | 0722ca7c's tree                | 7 passed                                                                                                           |
| typecheck and lint of the cloud data server                                                                                                                                  | 0680f1f1                       | passed                                                                                                             |
| `pnpm scenario-marks unit --filter @starkeep/storage-sqlite --filter @starkeep/admin-installer --filter @starkeep/builtin-cloud-data-server --workers 2`                     | 0680f1f1                       | storage-sqlite 309, cloud data server 838, admin-installer 1214 passed; 0 failed; 0 marks changed                  |
| `pnpm scenario-marks integration --filter @starkeep/local-data-server --workers 2 -- __tests__/integration/data-upgrades.test.ts`                                            | 0680f1f1                       | 7 passed, 0 failed                                                                                                 |
| `pnpm scenario-marks integration --filter @starkeep/admin-installer --workers 2 -- __tests__/integration/dsql-migrations.test.ts`                                            | 0680f1f1                       | 16 passed, 0 failed; marked MIGRATE-004, MIGRATE-006, CLOUD-SETUP-216, CLOUD-SETUP-218 and CLOUD-SETUP-228 passing |
| `pnpm check:scenarios:strict`                                                                                                                                                | c97b94e4                       | 1973 scenarios in 16 files; 0 errors                                                                               |

No AWS tier ran, the review made no AWS call, and it held no lock.
