# STA-295 PR A, review 2 (Reviewer B, pipeline step 6)

Reviewer: `rev2-295a`, 2026-12-10. Branch `feat/sta-295-versioned-migrations`, reviewed at 88f30e0b on main 61e644c8, the change `git diff origin/main...HEAD` (PR #282). Inputs: `requirements.md`, `plan.md`, `decisions.md`, `owner-questions.md`, the commit messages and the PR description. The review ran by the `write-self-code-review` skill in autonomous mode. The reviewer formed the findings below from the code first, and read `review-1.md` afterwards.

## Findings

The review found six problems. It fixed three and hands three to the implementer as design findings.

1. On a cluster with no mapping row, such as a new one, the install's schema step granted the installer's IAM mapping twice, and `AWS IAM GRANT` fails on a present row. A cold install would stop at its schema step. **Fixed** (bd4da62a).
2. The install operation's migration tests sat inside the backups' describe block, so the citations of CLOUD-SETUP-211 and CLOUD-SETUP-218 named tests that no run reports. **Fixed** (13fb75f8).
3. The cloud runner wraps a failed step's error, so the install's DDL retry stopped retrying socket errors such as EPIPE and ECONNREFUSED, which it retried before the ledger. **Fixed** (a95ee2dd).
4. A cloud from before the ledger whose first install stamps the database and then fails before its deploy keeps code that ignores the maintenance flag. The next update reads a ledger, skips the first install, and runs the breaking upgrade while that old code serves members. **Design finding F.**
5. The maintenance flag holds the HTTP routes only. S3 availability events and the jobs dispatcher keep writing to the cloud database during the window. **Design finding G** (latent until PR C).
6. The update's sample read after an upgrade names `shared.app_registry`, which PR C moves into `platform` (R38). After release 2's upgrade, the check would fail and keep the cloud held. **Design finding H** (latent until PR C).

## Design findings for the implementer

### F. A stopped first install leaves a cloud from before the ledger unheld for the breaking upgrade

- Where: `packages/cli/src/commands/platform.ts` (`applyPlatform`, the branch on `database.ledger === null`), `packages/admin-installer/src/builtin-installs.ts` (`installCloudDataServer`, the early migration).
- Defect, by code reading. The first install of the two-install path runs its migrations before the sign-in clients and `pulumi up` (decision "the early cloud migration runs before the sign-in clients"). When `pulumi up`, the cost-report preflight or any later step fails, the database holds a ledger at `0001_baseline` and the cloud still runs code from before the ledger, which never reads `platform.maintenance`. The next `starkeep update --platform` reads a ledger, so it skips the first install, sets the flag, waits and runs the breaking upgrade in one install, again before `pulumi up`. Members then meet the old code against the changed layout for the whole migration and deploy, which decision "a cloud from before the ledger takes two installs before a breaking upgrade" set out to prevent. That decision's recovery note covers a stop between the installs, not a stop inside the first.
- Release 1 ships no breaking migration, so the path opens with the first release that ships one, and it needs a deploy failure in between. The update's question comes before any change, so the operator cannot tell this case from the safe one.
- Suggested direction: decide the first install by what the deployed code reads, not by the ledger. Two signals exist today. The cloud's `/health` reports `syncProtocolVersion` exactly when the deployed code checks the flag, because commit 7b8d01ec added both; `cloudServes` already fetches that route. The deployed record's commit can also be checked for `packages/admin-installer/src/dsql-migrations/catalog.ts` with `filesAt`. A health probe that fails should take the two-install path, which is safe. A CLI test with a ledger at `0001_baseline`, a breaking catalog and a deployed record from before the ledger should drive the fix. The choice changes plan D11's flow, so it goes to the implementer.

### G. The flag does not hold S3 availability events or the jobs dispatcher

- Where: `packages/admin-installer/builtin-apps/cloud-data-server/src/api-handler.ts` (`handleEvent`: the S3 branch returns before the platform-state check), `dispatcher-handler.ts`.
- R27 says every route but `/health` answers 503 while the flag is set, and the code does that for HTTP routes. An S3 event writes `shared.object_availability` as Drive before any check, and the dispatcher reads and writes `delegation.jobs` and the enrolments on its own schedule.
- PR A ships no breaking migration, and PR C does not move the `delegation` tables. PR C renames the `shared` schema (R38) while the old code still runs, so S3 events in the window write to a table that has moved. S3 retries a failed asynchronous invoke twice and then drops the event; the daily availability reconcile is the backstop, so the cost is availability rows that stay stale for up to a day, not lost files.
- Suggested direction for PR C: let the S3 branch and the dispatcher read the platform state and fail or defer while the flag is set, or record in R27 that the window covers HTTP routes only and that the reconcile heals the S3 path. Either is a design choice, so it goes to the implementer; PR A can carry it as a note in `plan.md`'s PR C outline.

### H. The update's sample read names a table that PR C moves

- Where: `packages/cli/src/commands/cloud-database.ts` (`cloudServes`: `SELECT count(*) FROM shared.app_registry`).
- R38 moves `app_registry` into `platform`. After release 2's breaking upgrade, the sample read would fail, `cloudServes` would return false, and the update would keep the cloud held with "The cloud did not answer after the upgrade" on every run.
- The read also goes through the installer's pool, so it proves the database answers the installer, not that the cloud data server serves a member. R28 asks for "/health and a sample read".
- Suggested direction: read through a cloud route that touches the records, or have the sample read follow the checkout's layout, so PR C's migration cannot break it. A note in `plan.md`'s PR C outline is the least the fix needs.

## Fixed

### 1. The installer's mapping is granted once per run (bd4da62a)

- Where: `packages/admin-installer/src/dsql-schema-init.ts` (`ensureInstallerMapping`).
- The split of `applySharedSchema` into the baseline and `ensureInstallerMapping` (d8612897) left the probe's revoke and the grant twice at the end of the function. With a mapping row present, the run revoked, granted, revoked and granted, which works. With no row, the run granted twice, and the second `AWS IAM GRANT` meets a present row, which the function's own comment says DSQL refuses. A new cluster, as in a cold install or tier 3 extended, has no row, so its schema step would fail after `pulumi up` created the cluster.
- Test first: `dsql-schema-init.test.ts` › "the installer's IAM mapping" asserted only that some grant and no revoke appeared. Both tests now assert the exact mapping statements: one grant with no row, a revoke then a grant with a row. Both failed before the fix, with the doubled statements in the diff, and pass after it.
- Option considered: none besides deleting the copy; the copy was a merge leftover with no purpose.

### 2. The install's migration tests run under the names the scenarios cite (13fb75f8)

- Where: `packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts`, `scenarios/cloud-setup.md` (CLOUD-SETUP-211, CLOUD-SETUP-218).
- The describe block "the cloud database's migrations (STA-295)" sat inside "installCloudDataServerOp: backups (STA-309)". The review's unit run reported "no result" for the three citations, so the two scenarios could never be marked from these tests.
- Options: cite the nested name, or move the block out. The block has nothing to do with backups and uses no setup of the backups' block, so it now stands on its own as "installCloudDataServerOp: the cloud database's migrations (STA-295)", and the citations name it. The rerun marked CLOUD-SETUP-211 passing; CLOUD-SETUP-218 waits for its admin-web citation's run.

### 3. A socket error inside a failed cloud migration is retried (a95ee2dd)

- Where: `packages/admin-installer/src/retry-on-access-denied.ts` (`isTransientConnectionError`), reached through `initializeSharedSchema`'s `retryOnTransientDbError`.
- `migrateCloudDatabase` wraps every failure of a step in `MigrationError("FAILED")`, whose `code` replaces the socket's. The retry predicate matched timeouts and "connection terminated" by message, but EPIPE, ECONNREFUSED, ENETUNREACH and EAI_AGAIN only by code, so a migration that met one of them failed the install where main's schema step retried.
- Test first: `retry-on-transient-db-error.test.ts` holds a wrapped EPIPE as transient, a wrapped 42703 as not, and a wrapped ECONNREFUSED retried to success. The first and third failed before the fix.
- Options: unwrap transient errors in the runner, which would lose "Upgrade <id> failed" when the retries run out; or follow `cause` in the predicate, as it already follows an AggregateError's `errors`. The second won, because it keeps the runner's message and every caller gains the same reading of a wrapped error.

## Declined

- The cloud runner treats an empty ledger as a ledger and skips the shape check, which a stop between `ensurePlatformTables` and the baseline's ledger row would leave. The cloud baseline keeps its guards, the first run already passed the shape check, and only the log line differs ("upgraded no upgrade → 0001_baseline" in place of "recorded at 0001_baseline"), so a fix would buy one line of output.
- The browser's offline copy opens its adapter with no `migrate` options, so a refusal would name "data.db". Release 1's only migration is the baseline, which a copy from #254 always passes, and the store label belongs with STA-345's UI work.

## Review 1's design findings A to E

- A, the breaking path of a cloud from before the ledger: answered with two installs in one update (decision of 2026-12-10 05:30), the runner's `stopBeforeBreaking`, and the CLI and PGlite tests that CLOUD-SETUP-228 cites. The cloud between the installs runs this checkout's code against a database behind it, so every route but health answers 503 (MIGRATE-021), and the flag holds it through the second install. A stop between the installs, during the wait, or inside the second install recovers at the next update: the flag or the deployed code holds the cloud, and the update finishes without asking. A stop inside the first install after its migration does not (finding F).
- B, bisectability: answered. `pnpm format:check` passes on every commit from 08649eb1 to 88f30e0b. The affected unit suites pass alone on three commits from the middle of the range (section "Tests run by this review").
- C, the owner of "Update required" and "Reload": answered with a decision entry, STA-345, and SYNC-085's coverage line, which names it.
- D, the platform-state cache: answered. `createPlatformStateCache` stamps a failed attempt and returns the last state, so a database fault costs one attempt per container per 10 seconds, and an upgrading cloud stays held through a passing read failure. Two tests cover the failure with and without an earlier state, with a fake clock. A container that never read the state still serves as before, as decided.
- E, the first upgrade: answered. `behindMessage` gives a store with no ledger "needs its first upgrade" in admin-web's cloud list and the cloud's log, MIGRATE-019 cites a test of the sentence and carries a note, and the PR's risk section names it.

## The six questions

### 1. Are these the right problems?

No concerns. PR A's six problems match `requirements.md` problems 1 to 5 and R27's window.

### 2. Are these the right solutions?

- The solutions cover R1 to R31, R58 and R59. Finding F leaves one stop of R59's breaking path unheld, and finding G narrows R27's window to HTTP routes.
- The owner's F49 answer holds: a cloud that skipped release 1 reaches a later breaking release in one `starkeep update --platform`, with `--bootstrap` in the same command when the release needs a newer stack (CLOUD-SETUP-217 runs before the database).

### 3. Is the design sound?

- Findings F, G and H and the fixed findings 1 and 3 sit here.
- Design rules: PR A creates no AWS resource and changes no bootstrap resource, so neither teardown rule applies.
- Robustness under throttles: the platform-state read keeps the last state after a throttled read (finding D's answer), the local gate treats any non-200 health as no news, and the install's DDL retry now covers a wrapped socket error (fixed finding 3). No new polling loop lacks a retry.

### 4. Is the test coverage strong enough?

- The fixed finding 1 replaced two weak assertions, which let the doubled grant pass, with exact statement lists.
- The fixed finding 2 makes CLOUD-SETUP-211's and CLOUD-SETUP-218's operation tests count toward their marks.
- Finding F needs a test with a stamped ledger and a deployed record from before the ledger.

### 5. Is it as simple as it can be?

No concerns. `stopBeforeBreaking` adds one option and one slice in the runner, and the platform-state cache stays one closure.

### 6. Do the scenarios hold up?

- `pnpm check:scenarios:strict` reported "1972 scenarios in 16 files; 0 errors." on the final head.
- The review's unit run found the three unreported citations of fixed finding 2. Every other citation in the files that ran reported a result.
- CLOUD-SETUP-228's Then names the stamp line and the upgrade line, which the two installs print in that order, one from each install.

## `docs/data-roles-and-permissions.md` alignment

The review's fixes change no grant, role or trust policy. The fixed finding 1 restores main's single rebind of the installer's mapping, which the document already describes. Review 1's alignment section stands.

## Reachability pass

The fixes add no privileged path. Review 1's table stands, with one change to its row on Drive's DSQL connection: since the rework, a failed read waits out the cache period, so while reads fail the anonymous internet drives at most one connection attempt per 10 seconds per container, not one per request.

## Upgrade paths from today's main

- A computer's `data.db`: the first start adopts it, adds any legacy guard column and missing baseline table, and stamps `0001_baseline` with no row changed. A refused store keeps its bytes, and the Data Server card shows the message. No manual step.
- A browser's offline copy: the same runner through `SqliteDatabaseAdapter`, in one transaction.
- A cloud, by `starkeep update --platform`: the bootstrap check passes at version 0, the update reads no ledger, forces the install, and the install stamps the cluster before `pulumi up` and deploys. admin-web's redeploy, `starkeep cloud domain` and `starkeep cloud cost report` stamp it too, because the baseline is additive. No bootstrap update and no manual step. Until the update, admin-web's Cloud Apps section says the database needs its first upgrade.
- A cloud that skips release 1 and takes a later breaking release: one update with two installs; finding F covers the one stop that leaves it unheld.
- Devices and clouds from before sync versions: a missing header and a missing health field count as version 1, so neither side refuses the other.
- A new cloud (cold install): blocked before fixed finding 1, which removed the second grant of the installer's mapping.

## Tests run by this review

| Command                                                                                                                    | Commit                     | Result                                                     |
| -------------------------------------------------------------------------------------------------------------------------- | -------------------------- | ---------------------------------------------------------- |
| `pnpm scenario-marks unit --filter <the 12 touched packages> --workers 2`                                                  | 88f30e0b                   | 5347 passed, 0 failed (2 expected failures in sync-engine) |
| `pnpm exec vitest run --project unit __tests__/dsql-schema-init.test.ts -t "IAM mapping"` in `packages/admin-installer`    | 88f30e0b plus the new test | 2 failed, as expected                                      |
| `pnpm exec vitest run --project unit __tests__/retry-on-transient-db-error.test.ts` in `packages/admin-installer`          | 13fb75f8 plus the new test | 2 failed, as expected                                      |
| `pnpm scenario-marks unit --filter @starkeep/admin-installer --workers 2 -- <the install operation and schema-init files>` | 13fb75f8                   | 72 passed, 0 failed                                        |
| `pnpm exec vitest run --project unit` of the retry, pool and schema-init files in `packages/admin-installer`               | a95ee2dd                   | 42 passed, 0 failed                                        |
| `pnpm turbo run typecheck lint --filter=@starkeep/admin-installer`                                                         | a95ee2dd                   | passed                                                     |
| `pnpm format:check` on each commit from 08649eb1 to 88f30e0b, in a separate worktree                                       | 26 commits                 | passed on every commit                                     |
| `pnpm turbo run test --filter=@starkeep/storage-sqlite -- --maxWorkers=2`                                                  | 27c344e5                   | 308 passed                                                 |
| `STARKEEP_BROWSERS=chromium,firefox pnpm turbo run test:browser --filter=@starkeep/storage-sqlite`                         | 27c344e5                   | 620 passed, 2 skipped                                      |
| `pnpm turbo run test --filter=@starkeep/builtin-cloud-data-server -- --maxWorkers=2`                                       | 7b8d01ec                   | 835 passed                                                 |
| `pnpm turbo run test --filter=@starkeep/cli -- --maxWorkers=2`                                                             | 0508bce6                   | 402 passed                                                 |
| `pnpm scenario-marks integration --filter @starkeep/local-data-server --workers 2`                                         | a95ee2dd                   | 454 passed, 0 failed (41 files)                            |
| `pnpm check:scenarios:strict`                                                                                              | final head                 | 0 errors                                                   |

The first run of the CLI suite on 0508bce6 failed 18 files with "Cannot find package" errors, because the separate worktree's dependencies came from an install at 7b8d01ec, before 0508bce6 added `@starkeep/storage-adapter` to the CLI's dependencies. After `pnpm install --frozen-lockfile --offline` at 0508bce6, the suite passed; the failure says nothing about the commit.

No AWS tier ran, and the review made no AWS call and held no lock.
