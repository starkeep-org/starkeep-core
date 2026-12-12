Reviewed head: 3f2311899aedf3a0bfc571671dfe57b389db975d

# STA-295 release 2: review D-2 (Reviewer B, step 6)

Reviewer: revB-295d, 2026-12-12. Scope: PR #288, `origin/feat/sta-295-release-2..3f231189`. "Observed" means that a run showed it, and "traced" means that the sequence comes from reading the code.

## Problems found

Six findings: one medium, five low. Four are fixed, and two are declined. No finding is open for the coordinator.

1. **Medium, fixed.** The upgrade journey stops an update and deletes an app's data, and no check in its code kept it from a stack that is no test stack.
2. **Low, fixed.** The cloud suites would have passed a move that took an app's right to delete its own rows.
3. **Low, fixed.** The comment that explains a stopped install stood above another function.
4. **Low, fixed.** A new scenario used the retired name "shared type".
5. **Low, declined.** An install by release 1's code that creates a table in the middle of the move can make every later run of the move fail.
6. **Low, declined.** An app with an ID over 36 characters can leave the cloud before the upgrade only through release 1's checkout.

## The four points of extra attention

1. **The ledger gate (02d44387) holds on every path that I found.**
   - The install, the count of kept rows, the deletion of kept data and `clear-user-cloud-data.ts` ask the ledger for a finished `0003_app_data` before their first change.
   - An uninstall touches no app table, so it works during the move.
   - Every entry point of the cloud data server calls `platformRefusal`, so no request reaches an app table while the cloud is held.
   - A fresh cloud runs every migration and records `0003_app_data` as finished, so its first install passes.
   - The CLI's status and admin-web read the registry and the ledger, not the app tables.
   - An install whose manifest adds a table passes the same gate and the same refusals as a first install.
2. **An app with an ID over 36 characters (d081e57a) is not stuck after the move.** Finding 6 holds the detail.
3. **The new cloud steps can fail, except one check, and one guard was missing.** Finding 2 is the check, and finding 1 is the guard. The full-database suite checks the prefix, this computer's deployments, the cluster's tag and its deletion protection before its first statement.
4. **The order of locks leaves one narrow window.** An install from this checkout cannot overlap the move, because the ledger refuses it until the move ended. Finding 5 holds the case of an install by release 1's code. Two runs of the move at once lost no table: 60 random interleavings on PGlite ended with the rows and names of an undisturbed run.

## 1. Are these the right problems?

No concerns. The plan's probes show both limits of Aurora DSQL, the eleventh schema and the table after the thousandth.

## 2. Are these the right solutions?

**Finding 6, question, traced: an app with an ID over 36 characters before the move.** The platform's own table `_starkeep_node_watermarks` gets a name over 63 characters, so the update refuses before its question and changes nothing. This checkout's uninstall and deletion then answer that the cloud database is behind, so the operator needs release 1's checkout. `docs/upgrading-to-common-data.md` says so and names the command. After the move, such an app can exist only when its install is older than the node watermarks. Its update is refused with "The app ID … is too long for the cloud, which allows 36 characters.", and its uninstall and its deletion work. F56 asks the owner about the refusal, and no known app has such an ID. Declined: an uninstall through this checkout on an old cloud would need the old schema's statements a second time, for a case that nobody has.

Each decision entry of steps 4 and 5 was checked against section "Owner questions" of the `development-process` skill. None of them needs the owner beyond F56.

## 3. Is the design sound?

**Finding 5, question, observed on PGlite: a table that returns during the move.** The sequence is:

1. Release 1's code runs an install for an app that the cloud already holds, and has passed its last statement on `shared.*` before its tables.
2. The update runs all of `0002_common_data`, and `0003_app_data` moves the app's table `a`.
3. The install runs `CREATE TABLE IF NOT EXISTS app_photos.a` before the move drops the schema `app_photos`.

The move stops with "the schema app_photos still holds a". Every later run stops with `relation "photos__a" already exists`, and the cloud stays held. A scratch test on PGlite showed both messages and that every row of the moved tables stays. The way out is to drop the empty table `app_data."photos$_a"` by hand.

Declined. The install must come from release 1's checkout, and its few statements for tables must last longer than the whole of `0002_common_data`, which took 4.5 seconds on `sktest95`. An install that begins its tables later stops at the missing schema `shared`. A rule that drops an empty table would add a deletion to a migration of stored rows, which is the larger risk.

The rest of the design holds:

- **Isolation.** An app's role holds rights on its own tables by name, `admin` owns them all, and no default privilege exists. Drive's bytes watermark is the one table that every role reads, as before.
- **Resumption.** The move continues from each statement, also for an app called `data`, and through `platform` on a database with ten schemas.
- **Refusals.** `appTablesRefusal` and `whyTablesCannotGather` run before the first change of an install and of an update.
- **The backup.** One backup covers both upgrades, because the hold names the first one and the cloud serves nothing in between.

### Reachability

| Capability                                      | Where it lives                                                   | Least-authenticated reachable caller                                                                    | Change                                           |
| ----------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Reads and writes an app's own cloud tables      | the cloud data server's broker path, as the app's database role  | any app with a valid HMAC signature and a user's credential, for that app's tables and that user's rows | None                                             |
| Reads Drive's bytes watermark                   | `byte-presence.ts` in the cloud data server                      | any installed app, for its request's user                                                               | None                                             |
| Learns the names of other apps' tables          | the catalog of `app_data`, through `USAGE`                       | the cloud data server as any app's role; no app code holds a database connection                        | New, names alone                                 |
| Creates, grants and drops app tables as `admin` | `dsql-ddl.ts`, through Manager's temporary policy                | the cloud operator's admin sign-in                                                                      | `admin` is no longer a member of each app's role |
| Moves every app's tables                        | `gather-app-tables.ts`, in the cloud data server's install       | the cloud operator's admin sign-in                                                                      | New                                              |
| Reads the catalog as the installer's role       | `whyUpgradesCannotRun` in the CLI, `cloudTables` in the registry | the cloud operator's admin sign-in                                                                      | New, names and grants alone                      |

## 4. Is the test coverage strong enough?

**Finding 1, defect, observed.** `common-data-upgrade.test.ts` now stops an update on purpose, leaves the cloud held and deletes Probe's data. Its `beforeAll` took any prefix that `STARKEEP_AWS_STACK_PREFIX` names, and only the README forbade a live one.

**Finding 2, defect, observed.** `appTableRights` in `e2e-aws/src/cloud-database.ts` asked for `SELECT`, `INSERT` and `UPDATE`. An app that cannot delete its rows would have passed both cloud suites.

## 5. Is it as simple as it can be?

**Finding 3, defect.** In `e2e-aws/src/installers.ts`, `updatePlatform` stood between `pulumiLockNote` and its comment.

No code can go without a change of behaviour.

## 6. Do the scenarios hold up?

**Finding 4, defect.** APP-DATA-162 ended with "although Drive reads every shared type". APP-DATA-005, which states the same on a computer, says "every type of common record".

The checker reports no errors. MIGRATE-035 carries F56.

## Fixed

1. **Finding 1, d0be91a7.** The journey calls `whyNotDisposable` before it takes the run lock and before any request to AWS. A run with a made-up prefix and unusable AWS credentials stopped with "madeupprefix is no test stack". The alternative, the cluster's tag and protection as well, needs a database that the journey's first step has not found yet.
2. **Finding 2, bd471b1a.** `appTableRights` asks for `DELETE` too. The unit test takes the right away and gives another app a right, and it failed before the fix.
3. **Finding 3, b2115d25.** The comment stands above its function again.
4. **Finding 4, 06ca0432.** APP-DATA-162 uses the words of APP-DATA-005.

## Declined

Findings 5 and 6, each with its reason in its section above. I agree with both findings that review D-1 declined.

## For the coordinator

No open finding. The project has no system constraints document yet. The two facts that the full-database suite found about Aurora DSQL's `indkey` and `relacl` therefore stand in `plan-release-2.md`, section "What the cloud run of PR D must check", and in the comments of `createMissingIndexes` and `packages/admin-installer/__tests__/helpers/dsql-on-pglite.ts` (ba2547ad). Both reads of `indkey` cut the list to `indnkeyatts`, so neither fact is a defect.

## Runs

- d0be91a7, with two test workers: unit 6701/0/0, integration 1162/0/0, tier 2 45/0/0. The commits after d0be91a7 change two comments, one scenario's wording and process files. The two integration files of the move passed again on 06ca0432, 36/0/0.
- 06ca0432: format, lint, typecheck and the scenario checker pass.
- The shipper's full-database suite passed on `sktest95`, 7/0/0 on 3f231189, and its marks are in this review's commit. The run covers the move's product code, which is the same on this head apart from one comment. The run does not cover the check for `DELETE` that bd471b1a added to the suite. The shipper's catalog read after the run (`database-after.txt`) shows the right on each of Probe's, Probe Site's and Drive's tables.
- The upgrade journey has not run since bd471b1a and d0be91a7 changed it.
