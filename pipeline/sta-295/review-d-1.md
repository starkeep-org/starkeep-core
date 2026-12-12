Reviewed head: 73964bc1ec74f426dd562d19917e9e1c5c2bd958

# STA-295 release 2: review D-1 (Reviewer A, step 5)

Reviewer: revA-295d, 2026-12-12. Scope: PR #288, `origin/feat/sta-295-release-2..73964bc1`. PR C below it has its own reviews. Every behaviour finding marked "defect" has a test that failed before its fix. "Traced" means that the sequence comes from reading the code.

## Problems found

Ten findings: one high, two medium, seven low. Six are fixed, two are for the coordinator, and two are declined.

1. **High, fixed.** An app install beside the move of the apps' tables made that move fail at every later run, so the cloud stayed down.
2. **Medium, fixed.** A deletion of kept data beside the move, or after one that stopped, reported kept rows as none and went on to delete files.
3. **Low, fixed.** An install refused an app with an ID over 36 characters with a message about a table that the app's developer never declared.
4. **Low, fixed.** No test ran the CLI's real check of the database before an upgrade, only its stand-in.
5. **Low, fixed.** The guard's test for "one app's entries raised from another app's rows" passed with the check removed.
6. **Low, fixed.** A comment about the deletion of an app's data was a broken sentence.
7. **Medium, for the coordinator.** The upgrade journey has no step for three points that the plan says the cloud run must check.
8. **Low, for the coordinator (F56).** The question did not say that every app with an ID over 36 characters stops the upgrade.
9. **Low, declined.** Two installs of colliding apps, started at the same time on two computers, can pass the check together.
10. **Low, declined.** An index copy whose build fails on Aurora DSQL stops every later run of the move.

## 1. Are these the right problems?

No concerns. The two problems carry evidence: the probe's 54000 at the eleventh schema, and the probe's 54000 at 1,000 tables (`pipeline/sta-295/plan.md`, section "Probes").

## 2. Are these the right solutions?

The change covers R51 to R57. The three rulings of the coordinator hold:

- **An app ID that differs only by `-` or `_` is refused.** Both apps would have one Postgres role, so no grant could keep them apart. `validateManifest` refuses `_` in an ID today, so the refusal protects clouds with an app from before that rule.
- **One app's tables pass through `platform`.** The tables keep their own grants there, `platform` gives every role `USAGE` and no default privilege, and a stop at each statement resumes. Section "Rights during the move" below lists what each role reaches.
- **No second backup between the two upgrades.** The flag names the first upgrade, an update sets the flag only for an upgrade that has not run, and the cloud refuses members from the flag on. The backup under that flag therefore holds everything that `0003_app_data` finds. A cloud that takes `0003_app_data` alone has no such flag, so the update names `0003_app_data` in its question and takes a backup of its own.

**Finding 8, question, traced (`owner-questions.md`, F56).** The platform keeps `_starkeep_node_watermarks` for every app, so an app ID over 36 characters passes the 63-character limit whatever the app declares. Release 1 accepted such IDs. F56 spoke of "a table whose new name passes the limit" alone. F56 now names the 36 characters. The recommendation stands, because no app of the Starkeep repositories has such an ID.

## 3. Is the design sound?

**Finding 1, defect (`registry.ts`, `cloudTables`; T10 concurrency, T9 progress across runs).** The install asked whether the schema `app_data` exists. The move creates that schema in its first statement and fills it table by table. An install of `photos` in that window found no `photos__notes`, made an empty one, and the move's `RENAME TO photos__notes` then failed with `relation "photos__notes" already exists`. A scratch test showed the same failure at the second and the third run, with the member's rows left under `photos$_notes`. The update holds the lock `platform` and the run slot `cloud-data-server`, and an install holds `app-<id>` and the slot `app`, so nothing kept them apart, even on one computer. The fix asks the ledger whether `0003_app_data` finished (`requireAppDataMoved` in `dsql-migrations/state.ts`). The check has no gap: before the move's end the ledger says no, and after it no statement of the move follows.

**Finding 2, defect (`dsql-ddl.ts`, `readAppTables`; `scripts/clear-user-cloud-data.ts`; T2 error classification).** The same question about the schema let `countRetainedAppDataDsql` report a table on its way as zero rows. The person then approved a deletion on wrong counts, and the app's files went before the tables. The maintenance script had the same gap. The same fix covers both.

**Finding 3, defect (`cloud-app-tables.ts`, `appTablesRefusal`).** The refusal now says "The app ID <app> is too long for the cloud, which allows 36 characters."

**Finding 9, declined, traced (`orchestrator.ts`).** The check runs before the first change, and the tables follow some minutes later. Two installs of, for example, `planner` with `daily__notes` and `planner--daily` with `notes` could both pass it, and the second app would then get rights on the first one's table. One computer runs one app install at a time (slot `app`), so the case needs two computers, two IDs made to collide, and one moment. A second check inside the DDL would shorten the window and not close it.

**Finding 10, declined, traced (`gather-app-tables.ts`, `renameIndex`).** Aurora DSQL leaves an index `INVALID` after a failed build (AWS, "Asynchronous indexes in Aurora DSQL"), `IF NOT EXISTS` then skips it, and each later run waits ten minutes and fails. The path runs only for two apps whose old index names are equal, and a plain index has no uniqueness to violate. The error names the index, so an operator can drop it. Reading `sys.jobs` for this case would add code that no test can run on PGlite.

### Rights during the move

| Moment                                      | What an app's role reaches                                                                                                     |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Before                                      | Its own schema, which it owns, with rights by default on each table made there. Every role reads Drive's bytes watermark.      |
| A table renamed in the app's schema         | The same table.                                                                                                                |
| A table in `platform`                       | The same table, through the `USAGE` that `PUBLIC` holds and the table's own grants. No default privilege exists in `platform`. |
| A table in `app_data`, before the last step | Nothing, because the role has no `USAGE` yet. The cloud answers no request then.                                               |
| After                                       | `USAGE` on `app_data`, the table's own grants, and Drive's bytes watermark. No `CREATE`, no ownership, no default privilege.   |

For an app called `data`, its role owns a schema named `app_data` at the start. The move empties and drops that schema before any other app's table enters the new one.

A moved table keeps `ALL` from release 1's default privileges, which is wider than the four rights that a new table gets. The rights name the app's own role alone.

### Order of the refusals

`applyPlatform` asks `whyUpgradesCannotRun` before the question, the backup, the flag and the copy of the files. The runner asks again before its first statement, over every pending migration, so `0002_common_data` does not start either. An update with `--bootstrap` changes the bootstrap stack first, after a question of its own.

## 4. Is the test coverage strong enough?

The tests stop the move before each statement, for four kinds of clouds. A scratch copy broke 33 behaviours, one at a time. The tests caught 31 of them:

- The install's refusals, the delete by grants, the `USAGE` grant, the conflict retry, the resume through `platform`, the CLI's refusal, its order, and the single backup all have a test that fails without them.
- **Finding 4, defect (`cloud-database.ts`, `whyUpgradesCannotRun`).** An answer of null in every case passed the whole CLI suite, because each test replaces the function. `cloud-database.test.ts` now runs the real one over a stand-in catalog, and fails without the answer, without the filter by ID, and with a wrong role name.
- **Finding 5, defect (`node-watermarks.test.ts`).** The forged statement named the other app's table in one of two places, so the guard refused the form and never reached the check of the app. The test now changes both, with two IDs of one length.

PGlite's own user is a superuser, so no test showed whether `admin` may move the tables. A new test runs the move as a role with `CREATEROLE` alone, which is a member of each app's role, as release 1 left it. The move passed, `admin` owns every table, and no default privilege remains.

**Finding 7, question (`e2e-aws/src/common-data-upgrade.test.ts`).** The journey reads each table's grants, but no step connects as an app's role and meets a refusal. No step installs an app again over moved tables and counts its indexes, and none reinstalls an app with kept rows. `plan-release-2.md`, section "What the cloud run of PR D must check", now marks these points. Either the journey gains the steps, or the person who runs the journey checks the points by hand on the standing stack.

### Aurora DSQL against PGlite

AWS documents `RENAME TO`, `RENAME CONSTRAINT` with its index, `SET SCHEMA` with its indexes, and `indisvalid` for an index build ("ALTER TABLE" and "Asynchronous indexes in Aurora DSQL"). The plan's probes showed `SET SCHEMA`, the 54000 at the eleventh schema and the 54000 at 1,000 tables. The completed list in the plan holds what neither source shows.

## 5. Is it as simple as it can be?

No concerns. The shared check replaced three different probes of the schema.

## 6. Do the scenarios hold up?

- New: MIGRATE-036 for findings 1 and 2, and APP-DATA-165 for finding 3.
- Each of R51 to R57 has a scenario, or is a rule about documents or order that needs none.
- APP-DATA-162 states a signed request with Drive's credentials, and its coverage line says that no test signs one.
- `pnpm check:scenarios` passes.

Decision entries: eight entries of step 4 explain the two deviations from the plan (K4 in place of the rename, and the names of keys and indexes). None meets a condition for an owner question beyond F56.

## New and changed messages

The rule is section "UI copy rules": one short sentence, for errors. Two messages have a second sentence. One gives the way out, and the other says that nothing changed.

| Words | Sentences | File                  | Message                                                                                                                                   |
| ----- | --------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 15    | one       | `cloud-app-tables.ts` | The cloud cannot hold &lt;app&gt; beside &lt;app&gt;, because it gives both the same table names.                                         |
| 14    | one       | `cloud-app-tables.ts` | The app ID &lt;app&gt; is too long for the cloud, which allows 36 characters.                                                             |
| 12    | one       | `cloud-app-tables.ts` | &lt;app&gt;'s table &lt;table&gt; has a name too long for the cloud database.                                                             |
| 13    | one       | `cloud-app-tables.ts` | &lt;app&gt;'s table &lt;table&gt; has the same name as another app's in the cloud.                                                        |
| 19    | two       | `cloud-app-tables.ts` | The cloud database has room for &lt;n&gt; more tables, and &lt;app&gt; needs &lt;n&gt;. Delete an uninstalled app's data first.           |
| 17    | one       | `stored-names.ts`     | The cloud cannot hold tables for the app ID "&lt;app&gt;": use lower-case letters, digits, "-" and "\_".                                  |
| 15    | two       | `migrations/index.ts` | Upgrade &lt;id&gt; cannot run: it would give two tables the name &lt;name&gt;. Nothing was changed.                                       |
| 21    | two       | `migrations/index.ts` | Upgrade &lt;id&gt; cannot run: the name &lt;name&gt; is longer than the 63 characters that the cloud database keeps. Nothing was changed. |

## Fixed

- **Findings 1 and 2** (02d44387, a change of logic). Alternatives: the update takes the lock of every app; the install reads the maintenance flag; both ask the ledger. The ledger won, because a lock holds on one computer alone, and the flag is absent after a first install that stopped (MIGRATE-033).
- **Finding 3** (d081e57a, a change of logic). Alternatives: hide the platform's table names in the message; name the ID and its limit. The second won, because the developer can act on it.
- **Findings 4 and 5** (acc719c1, tests alone).
- **The move as `admin`** (f5d50233, a test alone).
- **Finding 6** (fd8ac735, a comment).

## Declined

Findings 9 and 10, for the reasons above.

## For the coordinator

Findings 7 and 8. Neither blocks the next review.

## Test runs

Both tiers ran on fd8ac735, the last commit that changes code, with `pnpm scenario-marks <tier> --workers 2`:

- unit: 6695 passed, 0 failed, 0 skipped.
- integration: 1162 passed, 0 failed, 0 skipped.

No browser, tier 2 or AWS run followed these fixes. Nothing here has met Aurora DSQL.
