# STA-295 PR A, review 1 (Reviewer A, pipeline step 5)

Reviewer: `rev1-295a`, 2026-12-09. Branch `feat/sta-295-versioned-migrations`, reviewed at be8e3cbb on main 61e644c8, the change `git diff origin/main...HEAD` (PR #282). Inputs: `requirements.md`, `plan.md` (sections "Steps for PR A", "Test plan" and "Design rules"), `decisions.md`, `owner-questions.md`, the commit messages and the PR description. The review ran by the `write-self-code-review` skill in autonomous mode.

## Findings

The review found eight problems. It fixed three and hands five to the implementer as design findings.

1. A stamp of a SQLite store from before the ledger that stopped partway left an empty ledger behind, so the next open ran the baseline without the legacy guards and logged an upgrade instead of the stamp. **Fixed** (32698119).
2. SYNC-082 cited its `it.each` test by the template name with `%s`, which no run reports, so the marks tool could never mark the scenario. **Fixed** (a5af4d8c).
3. SYNC-082's note named capability credential requests, which the cloud does not gate, and its cited test was a pure function that does not show the refusal before any read. **Fixed** (d4b762cb).
4. The breaking path of CLOUD-SETUP-228 fails: on a cloud from before the ledger, `starkeep update --platform` sets the maintenance flag before any code creates `platform.maintenance`, and the cloud's old code ignores the flag anyway. **Design finding A.**
5. Two commits do not stand alone under the rebase-only merge: b84fe663 fails the browser suite until a64c96b4, and ecea48e5 to 4ed2cbde fail `pnpm format:check` until 5296d647. **Design finding B.**
6. The offline copy's "Update required" with "Reload" (SYNC-085) moved from core's shell to an app change with no decision entry and no named owner, since PR A-apps covers Photos mobile only. **Design finding C.**
7. The cloud data server's platform-state cache retries a failed read on every request, and serves the request, instead of keeping the last state it read (plan further test F10). **Design finding D.**
8. Every existing cloud shows "The cloud database is at no upgrade and this build needs 0001_baseline." in admin-web between a checkout update and `starkeep update --platform`. **Design finding E.**

## Design findings for the implementer

### A. A cloud that skipped release 1 cannot take a breaking upgrade in one update (R59, CLOUD-SETUP-228)

- Where: `packages/cli/src/commands/platform.ts` (`applyPlatform`), `packages/cli/src/commands/cloud-database.ts` (`setCloudUpgrading`), `packages/admin-installer/src/dsql-migrations/state.ts` (`setMaintenance`), `packages/admin-installer/src/dsql-migrations/runner.ts` (`ensurePlatformTables`).
- Defect, by code reading. With no ledger, `compareLedger` lists the baseline and every later migration as pending. When a later one is breaking, `applyPlatform` asks and then calls `setCloudUpgrading`, whose `INSERT INTO platform.maintenance` meets a table that only the runner's `ensurePlatformTables` creates, inside the install that runs afterwards. The update then stops with a raw "relation does not exist" error. `readMaintenance` guards on `ledgerExists`, and `setMaintenance` does not.
- Even with the table in place, the cloud data server deployed from before release 1 never reads the flag, so it keeps serving members against a layout that the breaking migration changes under it. R59 promises one update for an operator who skipped releases, and R27 promises the window.
- The CLI test of CLOUD-SETUP-228 (`update-platform.test.ts`, "redeploys a cloud whose database lacks an upgrade, though its code matches the checkout") uses an additive catalog only, so no test covers the scenario's breaking Given and its "answers yes" step. Its `# Coverage: partial.` line names the two lines in one live run, not the breaking path.
- Suggested direction: let the install hold the cloud itself when the ledger is absent, for example a first pass that stamps the baseline, deploys the new code (which answers 503 while the database is behind, MIGRATE-021) and only then runs the breaking migration; or have the runner create the platform tables and set the flag before the first breaking migration when `allowBreaking` is set. Either changes the D11 flow, so the choice is the implementer's, and a gap in R59 is an owner question if neither fits release 1. A test with a breaking catalog and an absent ledger should drive the fix.

### B. Two commits fail CI alone (bisectability)

- The profile's `<merge method>` is rebase only, so every commit lands on main and must pass on its own.
- b84fe663 alone fails `pnpm test:browser` for `@starkeep/storage-sqlite`: its runner tests read their fixture and wrote copies through `node:fs`, and a64c96b4's message says the browser suite failed to import them.
- ecea48e5 adds `"NEEDS_CONFIRMATION"` to `MigrationErrorCode` in `packages/storage-adapter/src/migrations/index.ts` on one line that Prettier wraps, so ecea48e5 to 4ed2cbde fail `pnpm format:check`; 5296d647 only formats that line.
- Fix: fold a64c96b4 into b84fe663 and 5296d647 into ecea48e5 with `git rebase` fixups, rerun the tiers on the rewritten head, and force-push with lease. This review's brief allows no force-push, so the implementer or the shipper does it.

### C. SYNC-085's "Update required" and "Reload" have no recorded owner

- Plan D13 and step 17 put "Update required" with a "Reload" button into core's offline shell (`packages/app-client/src/browser/shell.ts`). The branch instead adds the status `update-required` to `OfflineStatus` (`packages/app-client/src/browser/client.ts`) and leaves the UI to the app. The shell registers a service worker and renders nothing, so the move is sound, but `state.md` lists it among deviations "each with a decision entry", and `decisions.md` holds none for it.
- SYNC-085's coverage line says the UI "waits for PR A-apps", while R14 and section "Slices" of `requirements.md` scope PR A-apps to Photos mobile. No requirement or ticket names the browser apps that render the status, such as Photos web or Drive.
- Fix: log the decision, and name the change that renders the status in each offline-ready browser app (a requirement in PR A-apps, or a ticket).

### D. The platform-state cache neither keeps the last state nor bounds retries after a failed read

- Where: `packages/admin-installer/builtin-apps/cloud-data-server/src/platform-state.ts` (`createPlatformStateCache`).
- On a failed read, `get` returns null and leaves the stale entry in place, so every following request opens a new DSQL connection as Drive's role until a read succeeds. Any request to a non-health route reaches the read, so during a database fault the anonymous internet drives one connection attempt per request instead of one per 10 seconds per container. The handler survives a throttled read, because a null state serves the request.
- Plan further test F10 says a failed read "keeps the last value and logs". Decision "the cloud serves as before when it cannot read its platform state" chose to serve. Returning the last state when one exists would hold an upgrading cloud through a passing read failure, which the decision accepts losing, and would serve normally otherwise. A cloud with no earlier read would still serve as before.
- The change contradicts a recorded decision, so it goes to the implementer. Suggested fix: on failure, keep the last state (or null when none) and stamp the attempt time, so the next read waits out the cache period.

### E. Every existing cloud reads "at no upgrade" after the checkout updates

- Where: `packages/storage-adapter/src/migrations/index.ts` (`behindMessage`), shown by `apps/admin-web/src/routes/apps-cloud-list.ts` (`cloudDatabaseRefusal`) and logged by `platformRefusal`.
- Every deployment that runs today's main has no ledger. Between an operator's `git pull` and the next `starkeep update --platform`, admin-web's Cloud Apps section shows "The cloud database is at no upgrade and this build needs 0001_baseline. Run `starkeep update --platform`." in place of the app list. The command is right, but "at no upgrade" reads as an error on the most common path of release 1.
- Suggested fix: give a store without a ledger its own sentence, such as "The cloud database needs its first upgrade. Run `starkeep update --platform`.", and add a note to MIGRATE-019. The copy is a judgment call, so it goes to the implementer.

## Fixed

### 1. The SQLite ledger appears with its first row (32698119)

- Where: `packages/storage-sqlite/src/migrations/runner.ts` (`migrateLocalStore`, `runMigration`).
- Before the fix, `migrateLocalStore` created `platform_schema_migrations` in autocommit, then ran the baseline in its own transaction. When that transaction rolled back on a store from before the ledger, an empty ledger stayed. The next open read `[]` rather than null, skipped `assertAdoptable` and `applyLegacyGuards`, ran `CREATE TABLE IF NOT EXISTS` against the old tables, stamped the baseline and logged "data.db: upgraded no upgrade → 0001_baseline." A store missing a guard column would then fail on its first query, which is the raw SQL error the feature removes (R3, R5).
- Test first: `migrations-baseline.test.ts` › "a store from before the ledger > is adopted at the next open after a stamp that stopped partway (R5)" failed with the upgrade line before the fix and passes after it.
- Options: treat an empty ledger like an absent one, which also needs the ledger table left out of the adopt check's table list, so a new store whose first baseline stopped is not refused; or create the ledger inside each migration's transaction. The second won, because it removes the state instead of interpreting it, and SQLite runs DDL inside a transaction on every driver the runner supports. The browser suite passed on Chromium and Firefox after the fix.
- The cloud runner does not share the defect: it writes the migration's ledger row before its first step, and the cloud baseline keeps its guards in place.

### 2. SYNC-082's tests are cited by the names they run under (a5af4d8c)

- `scenarios/sync.md` cited `"answers a device on sync version %s against a cloud at 2 …"`. Vitest reports the two cases as version 1 and version 3, and the marks run reported "no result" for the line. The scenario now cites both expanded names.
- Option considered: rename the test so one name covers both cases. Citing the two names keeps the test as written and states each example row.

### 3. SYNC-082's note and its proof of no change (d4b762cb)

- The note said the header travels on "capability credential requests" and that the cloud answers each the same way. R19 and the decision "the sync header covers two routes" leave credential routes out, and the decision "devices at sync version 1 send no version header" lets a version-1 device omit it. The note now says both.
- The scenario's Then "the member's cloud library stays unchanged" had no test. The handler test "refuses an exchange on another version before the signature check or any read" shows the refusal comes before any read or write, so it joins the citations, with a `# Coverage: partial.` line, because no test reads the library back.

## Declined

- A namespaced app migration, such as `example/0001`, would give the local data server's `upgradeCopyPath` a path with a slash, and `VACUUM INTO` would fail on the missing folder. The local data server passes no app migrations, so no path reaches it; the phone of PR A-apps passes its own `backupPath`. A fix now would add handling for a caller that does not exist.
- The cloud runner's `starkeepTableCount` passes a text array to `= ANY($1)`. PGlite accepts it, and DSQL's documented limits cover array column types, not array parameters. Tier 3's stamp of `sktest` (MIGRATE-004) exercises the statement, so the review records no defect from code reading alone.

## The six questions

### 1. Are these the right problems?

No concerns. The plan's six problems for PR A match `requirements.md` problems 1 to 5 and R27's maintenance window, and every requirement of PR A traces to a commit.

### 2. Are these the right solutions?

- The solutions cover R1 to R31, R58 and R59, apart from finding A (R59's breaking path) and finding C (SYNC-085's UI owner).
- The requirements that land in starkeep-apps (R14, R22's phone half) carry `# Out of scope:` lines on their six scenarios, as plan section "Which scenarios merge with PR A" settles.

### 3. Is the design sound?

- Findings A, D and the fixed finding 1 sit here.
- Design rules: PR A creates no AWS resource and changes no bootstrap resource, so neither teardown rule applies. `data-server-state.json` and `data.db.before-*` live in `STARKEEP_DIR`, which every local teardown removes.
- Robustness under throttles: the cloud's platform-state read serves the request on any failure, so a 429 or 503 from STS or DSQL never fails a member's request. The local gate treats any non-200 health as "no news" (SYNC-086). The CLI's `cloudServes` turns a failed check into "stays upgrading", which keeps the flag and exits 1 by decision "a held cloud that does not answer stays upgrading"; a throttle there costs a rerun, not data.

### 4. Is the test coverage strong enough?

- The fixed finding 1 adds the missing crash test of the adopt path.
- The CLI test of CLOUD-SETUP-228 misses the scenario's breaking path (finding A).
- MIGRATE-022 is partly covered, as the brief expected: the handler test shows the data routes answering 503 during the flag and answering again after it, with no step from the app, and its `# Coverage: partial.` line leaves Photos' own message to starkeep-apps.

### 5. Is it as simple as it can be?

No concerns. `initializeLocalSchema` stays as a thin wrapper over `migrateLocalStore`, and its doc comment names its remaining callers; the catalog and the migrations list are two lists by design (D1), and a test holds them equal.

### 6. Do the scenarios hold up?

- `pnpm check:scenarios:strict` reported "1972 scenarios in 16 files; 0 errors." on be8e3cbb and on the final head.
- Every in-scope scenario of MIGRATE-001 to MIGRATE-022, MIGRATE-027, SYNC-075 to SYNC-086, CLOUD-SETUP-211 to CLOUD-SETUP-219 and CLOUD-SETUP-228 cites tests, and each test that asserts part of its Then clauses carries `# Coverage: partial.`. The six phone scenarios carry `# Out of scope:`.
- The fixed findings 2 and 3 corrected SYNC-082. Finding A leaves CLOUD-SETUP-228's breaking path without a test, and finding C leaves SYNC-085's UI without an owner.

## `docs/data-roles-and-permissions.md` alignment

- `PUBLIC` already held `USAGE` on `platform` on main (`applyBaselineDdl`, for `platform.sign_in_handoffs` and `platform.browser_keys`), so the new `GRANT USAGE ON SCHEMA platform TO PUBLIC` changes nothing.
- `PUBLIC` gains `SELECT` on `platform.schema_migrations` and `platform.maintenance`. The rows hold migration IDs, kinds, times and build commits, no user data. No app issues SQL itself: the cloud data server reads them under Drive's role. The doc's new paragraph in section "How data access actually flows at runtime" records the grant and its reason, beside the precedent of `shared.app_label_keys`.
- The installer role gains `SELECT, INSERT, UPDATE, DELETE` on `platform.maintenance`, so the admin session sets and clears the flag without AWS credentials. The installer already writes `shared.app_registry` and the install ledger, so a member of `starkeep-admins` could already disrupt the cloud; the flag adds a cleaner way to do it, and the doc states the consequence ("A forged flag takes the cloud out of service until the next update clears it").
- Only the install's `admin` connection writes the ledger, through the same manager-to-app role chain that step 5 used on main.
- The change aligns with the document.

## Reachability pass

| Capability                                                                              | Where it lives                                                                                                                                                                                                                                                                                        | Least-authenticated reachable caller                                                                                                                                                                          |
| --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sets and clears `platform.maintenance`, which stops every non-health route of the cloud | `packages/cli/src/commands/cloud-database.ts` (`setCloudUpgrading`, `clearCloudUpgrading`) over `installerPool`; grant in `ensurePlatformTables`                                                                                                                                                      | A member of `starkeep-admins` signed in with `starkeep login --admin` on a machine that holds the deployment's `config.json`, through the installer role. Same party that can rewrite the app registry today. |
| Reads the ledger and the flag (`SELECT` to `PUBLIC`)                                    | `dsql-migrations/runner.ts` (`ensurePlatformTables`); read by `platform-state.ts`, `apps-cloud-list.ts`, `cloud-database.ts`                                                                                                                                                                          | Any Postgres role in the cluster. No app issues SQL; anonymous internet learns only whether the cloud is upgrading, from the 503 "upgrading" any route returns.                                               |
| Opens a DSQL connection as Drive's role to read the platform state                      | `cloud-data-server/src/api-handler.ts` (`platformStateFor`)                                                                                                                                                                                                                                           | Anonymous internet: any request to a non-health route of the API gateway, at most one successful read per 10 seconds per container, and one attempt per request while reads fail (finding D).                 |
| Runs the cloud's migrations as `admin`, before `pulumi up`                              | `packages/admin-installer/src/early-cloud-migration.ts` (`migrateExistingCloudDatabase`) through the manager and install-ddl role chain, under `temp-install-ddl-cloud-data-server` for the migrations only (rework 4; the first version chained to the cloud data server's role, which DSQL refused) | The cloud operator's admin session: `starkeep update --platform`, admin-web's redeploy (local-only), `starkeep cloud domain` and `starkeep cloud cost report`. Same chain as main's step 5.                   |
| Runs a breaking migration (`allowBreaking`)                                             | `operations/install-cloud-data-server.ts`; passed only by `packages/cli/src/commands/platform.ts`                                                                                                                                                                                                     | The cloud operator at a terminal who answers "Continue?" or passes `--yes`. admin-web's install route forwards only `costReport`.                                                                             |
| Refuses a sync request on another version (426)                                         | `cloud-data-server/src/platform-state.ts` (`syncVersionRefusalFor`)                                                                                                                                                                                                                                   | Anonymous internet, by sending `Starkeep-Sync-Version`. The refusal comes before the signature check and reaches no data; the cloud's version is public on `/health` already.                                 |
| Writes `data-server-state.json` and `data.db.before-<id>` (a full copy of the library)  | `apps/local-data-server/server.ts`, `packages/operator/src/data-server-state.ts`                                                                                                                                                                                                                      | The local data server's process, in `STARKEEP_DIR`, beside `data.db`. admin-web's daemon status route reads the state file for the operator on the local machine (loopback only).                             |

No row is weaker than the paths main already had. The flag's least-authenticated writer is the same admin session that can redeploy the cloud.

## Upgrade paths from today's main

- A computer's `data.db`: the first start of release 1 adopts it, adds any legacy guard column and missing baseline table, and stamps `0001_baseline` with no row changed (MIGRATE-001, integration on a fixture from 61e644c8). The fixed finding 1 makes a stamp that stopped partway finish at the next start. No manual step.
- A browser's offline copy: the same runner through `SqliteDatabaseAdapter`, in one transaction, with no backup by decision "no backup for the browser's copy".
- The cloud: `starkeep update --platform` reads no ledger, counts the baseline as pending and forces the install; the install stamps the cluster before `pulumi up`, then deploys. admin-web's redeploy stamps it too, because the baseline is additive. Until then admin-web's cloud list shows the message of finding E. No bootstrap update, because the minimum is 0. No manual step.
- Devices and clouds from before sync versions: a missing header and a missing health field count as version 1 (F44), so neither side refuses the other (SYNC-083, SYNC-084).
- A cloud that skips release 1 and takes a later breaking release: blocked by finding A.

## Tests run by this review

| Command                                                                                                                             | Commit                      | Result                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------- | ------------------------------------------------------- |
| `pnpm scenario-marks integration --filter @starkeep/local-data-server --workers 2`                                                  | be8e3cbb                    | 454 passed, 0 failed (41 files)                         |
| `pnpm test __tests__/migrations-baseline.test.ts -t "stopped partway"` in `packages/storage-sqlite`, before the fix                 | be8e3cbb plus the new test  | 1 failed, as expected                                   |
| `pnpm scenario-marks unit --filter @starkeep/storage-sqlite --filter @starkeep/builtin-cloud-data-server --workers 2`               | a5af4d8c                    | storage-sqlite 309 passed; cloud data server 836 passed |
| `STARKEEP_BROWSERS=chromium,firefox pnpm scenario-marks browser --filter @starkeep/storage-sqlite --workers 2`                      | 15762136                    | 622 passed, 2 skipped                                   |
| `pnpm turbo run lint typecheck --filter=@starkeep/storage-sqlite`, `pnpm format:check`, `pnpm changeset status --since=origin/main` | 15762136                    | passed                                                  |
| `pnpm scenario-marks integration --filter @starkeep/local-data-server --workers 2`, rerun after the fix                             | c5f39887                    | 454 passed, 0 failed                                    |
| `pnpm check:scenarios:strict`                                                                                                       | be8e3cbb and the final head | 0 errors                                                |

CI run 48474391805 on c9fbb607 failed its browser job once: Firefox timed out in `packages/app-client/__tests__/browser/offline.test.ts` › "the offline copy > gets the rows back from the cloud after the browser clears the copy (SYNC-071)", with repeated "socket hang up" errors. A rerun of the failed job on the same commit passed, and a local run of `STARKEEP_BROWSERS=chromium,firefox pnpm scenario-marks browser --filter @starkeep/app-client --workers 2` on c9fbb607 passed 92 Vitest tests and 26 Playwright tests. The timeout counts as an observed failure with no defect entry yet; the shipper should watch SYNC-071 in Firefox.

No AWS tier ran, and the review made no AWS call.
