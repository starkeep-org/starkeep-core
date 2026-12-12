# STA-295 requirements: versioned migrations, and renaming shared data to common data

Source: the owner's plan `starkeep-internal:plans/plan-common-data-rename-and-versioning-2026-12-07.md`. The owner's ten decisions of 2026-12-07 (plan section "Decisions") are settled. This document turns the plan into testable requirements and three slices. Owner questions F44 to F51 covered the gaps the plan left open and one departure from the plan's text. The owner answered all eight on 2026-12-08; `owner-questions.md` in this folder holds them with the answers, and section "Owner questions" below lists them.

## Problems

1. No data store records its schema version. A cloud operator, a local operator and the code itself cannot tell whether the cloud database, a computer's `data.db` or a phone's database is behind the code that reads it. All three people who run code against a store are affected: the cloud operator, the local operator and the member whose phone runs Photos.
2. Starkeep has no way to ship a breaking change to stored data. The local schema follows a fresh-start contract that tells the local operator to delete `data.db`, and the cloud follows "fix deployments in place". Other operators have run Starkeep since 2026-11-09, so a breaking change today would cost them their local data or a hand-run fix. The cloud operator and the local operator are affected.
3. A mismatch between code and schema surfaces as a raw SQL error, such as 42703, at the first query. The cloud operator reads an error that names a column, not the update to run.
4. Sync peers agree on no version. A migrated cloud and an unmigrated phone would mix old and new object keys without any error. The member loses files silently, and no device tells the member that an update is due.
5. Nothing tells the cloud operator that the bootstrap stack is too old for the checkout's code. A missing permission surfaces as an AccessDenied at runtime.
6. "Shared data" means cross-app data in Starkeep, while "sharing" conventionally means person-to-person sharing. App developers and the owner misread the term, and the planned account features add much more person-to-person sharing.
7. The `shared/` object-key prefix and the `shared` names in every store, the permission boundaries, the edge and the public file path carry the old term. Moving them breaks stored data on three kinds of object store and in app-private phone tables, so the move needs problems 1 to 5 solved first. The cloud operator, the local operator and the member are affected.
8. A cloud deployment holds about six apps, counting kept data, because every cloud install creates a schema and Aurora DSQL allows 10 schemas besides `public`. The cloud operator cannot install another app without deleting a kept app's data. Evidence: the step-3 probe of 2026-12-07 got 54000 "more than 10 schemas not allowed" at the eleventh schema (`plan.md`, section "Probes"), and the `sktest` cluster reached the limit (STA-296). Added by the release-2 planner on 2026-12-11 for the late requirement R51 to R57.

## Goals

- Every store carries a migration ledger: the cloud database, each computer's `data.db`, each phone's database, and each browser's offline copy of an offline-ready app (F45).
- One runner design applies typed, idempotent migration steps, additive and breaking, and resumes after a crash at any point.
- Each consumer declares the migration it needs, and a version mismatch produces one clear message that names the update to run.
- Devices and the cloud agree on an integer sync protocol version, and a mismatch stops sync without losing data and tells the person which side must update.
- The cloud operator learns before any change that the bootstrap stack is too old, and the release-2 upgrade runs in one command with a confirmation, a maintenance window and a separate, confirmed cleanup.
- The term "common data" replaces "shared data" in code, docs, scenarios, the npm package and finally the stored names and the object-key prefix.

## Non-goals

- No down migrations. A failed migration resumes forward, and a cloud upgrade has no rollback command (F47).
- No change to the app contract's `PROTOCOL_VERSION` from this feature (decision 3). Core #254 (STA-95) raises it to 1.2.0 for its own reasons, and SYNC-081 follows that value. The opaque-key contract rule stays out (plan section "The opaque-key rule").
- No version for the cloud data server stack, Cognito, the SSM build record or `config.json` (plan section "Needs no version").
- No migration of per-app schemas in the cloud or on computers. App-registered migrations exist only for app-private tables on the phone.
- No redirect from the old `/shared/<userId>/...` public file path (decision 4).
- No warning in the release-2 upgrade about devices that never ran release 1. Such a device stays refused, keeps its unsynced changes, and shows raw errors instead of "Update required" until it updates.
- No upgrade of the test stacks `sk95j`, `sk112`, `sk112p` and `sk95` (decision 9). The plan records all four as torn down on 2026-12-07, so us-west-2 holds only `sktest` and `sktest95`.
- No UI/UX design process; the coordinator's UI copy rules apply.

## Requirements

Each requirement names its slice. Scenario IDs follow each requirement where a scenario states the behaviour.

### The ledger and the baseline (PR A)

- R1. The cloud database keeps a ledger table `platform.schema_migrations`, each computer's `data.db` a table `platform_schema_migrations`, and each phone's database the same table through `SqliteDriver`. Each ledger row records the migration ID, the time it finished and the build that ran it. (MIGRATE-001 to MIGRATE-004)
- R2. Migration `0001_baseline` holds today's full DDL for each store. The two upgrade blocks in `packages/admin-installer/src/dsql-schema-init.ts` and the two temporary guards in `packages/storage-sqlite/src/schema/bootstrap.ts` fold into the `CREATE TABLE` statements. A fresh store runs every migration in order. (MIGRATE-002)
- R3. A store whose tables exist without a ledger gets stamped at `0001_baseline` after the runner checks for the columns the old guards add. The stamp changes no data. A store that matches no known shape gets refused with a message that names the store, and stays unchanged. (MIGRATE-001, MIGRATE-003, MIGRATE-004, MIGRATE-005, MIGRATE-006)

### Steps and runners (PR A)

- R4. A migration is a list of typed steps: `baseline`, `createTable`, `createIndex` (non-unique), `addColumn` (nullable), `backfill`, `grant`, `renameTable` (in place or into another schema), `renameColumn`, `rewriteKeyPrefix`, `renameSchema` (the cloud only), `renameIndex` (SQLite only), `moveObjects` and `dropSource`. A migration with any of the last seven steps is breaking. A runner given a `moveObjects` step without a way to move objects refuses before any change (release-2 plan, C2; `renameSchema` and `renameIndex` added on 2026-12-11). PR A ships the kinds up to `rewriteKeyPrefix`, each with unit tests and a test-only breaking migration that exercises the breaking path. PR C ships `moveObjects` and `dropSource` with the code that calls them, and the first real breaking migration. `copyTable` is dropped: the step-3 probe found that DSQL accepts `ALTER TABLE ... SET SCHEMA` and `ALTER SCHEMA ... RENAME` (plan section "Probes").
- R5. Every step is idempotent. A crash after any step leaves a state that the next run finishes, with no lost and no duplicated record. (MIGRATE-010, MIGRATE-016, CLOUD-SETUP-216)
- R6. The DSQL runner applies one DDL statement per transaction, batches row updates under DSQL's per-transaction row limit, and writes the ledger row after the last step.
- R7. The SQLite runner runs on `node:sqlite` and on op-sqlite through `SqliteDriver`. It applies each migration in one transaction, apart from object moves, which run first and are idempotent.
- R8. (PR C) The object movers sit behind `storage-s3`, `storage-fs` and the phone's Expo storage. The S3 mover copies, keeps the original and passes each object's storage class. The filesystem and phone movers rename.
- R9. The phone runner accepts migrations an app registers under its own namespace, such as `example/0001`. App migrations run after the platform migrations of the same launch, once each. (MIGRATE-017)
- R10. (PR C) `dropSource` runs only from `starkeep update --cleanup` (R47). Computers and phones need no `dropSource`.

### Migrations at start (PR A)

- R11. The local data server runs pending migrations at start, before it serves any request. (MIGRATE-007)
- R12. Before a breaking migration, a computer copies `data.db` to `data.db.before-<migration ID>` in the data folder, and a phone copies its database file the same way. The copy stays until the next successful start after the migration. (MIGRATE-008, MIGRATE-009)
- R13. During a migration at start, the Data Server card shows "Upgrading" and does not time out. A failed migration stops the start, shows the reason on the card, and the next start retries. (MIGRATE-011, MIGRATE-014)
- R14. Photos mobile runs pending migrations on launch, before it shows the library. This requirement lands in the dependent starkeep-apps change of PR A (section "Slices"). (MIGRATE-003, MIGRATE-015, MIGRATE-016)

### Required versions (PR A)

- R15. The cloud data server Lambda, admin-web and the installer declare the newest cloud-database migration they need. The local data server declares one for `data.db`, and Photos mobile one for the phone database.
- R16. A store behind its code produces one message of the form "The cloud database is at 0001 and this build needs 0002. Run `starkeep update --platform`." in place of a raw SQL error. (MIGRATE-019, MIGRATE-021)
- R17. A store ahead of its code passes when every unknown migration is additive, and gets refused with a message naming the update when any unknown migration is breaking. (MIGRATE-012, MIGRATE-013, MIGRATE-018, MIGRATE-020)

### The sync protocol version (PR A)

- R18. `@starkeep/protocol-primitives` exports an integer `SYNC_PROTOCOL_VERSION`, 1 in release 1. A breaking migration that changes what crosses the wire raises it.
- R19. Every device sends the version in a `Starkeep-Sync-Version` header on sync exchanges and file routes, the only routes the platform's sync clients call. starkeep-core holds no capability broker credential route at commit 43fb7203, so a later credential route sends the header when it lands. Both data servers report it as `syncProtocolVersion` on `GET /health`. (SYNC-081)
- R20. The cloud answers a request whose version differs from its own with HTTP 426 and a message that names which side must update. (SYNC-082)
- R21. A device reads the cloud's `/health` before syncing and stops syncing when the versions differ. Either refusal keeps every unsynced change on the device, and sync resumes without a restart once the versions match. (SYNC-075 to SYNC-080)
- R22. A computer shows "Update required" on the Data Server card with one sentence naming the side to update. Photos on a phone shows an "Update required" banner the same way. (SYNC-075, SYNC-077, SYNC-078, SYNC-079)
- R23. A missing header or a missing `/health` field counts as version 1 on both sides, so release 1 refuses no device and no cloud. This requirement departs from the plan's text ("A missing header counts as version 0"), and the owner chose it in F44 on 2026-12-08. (SYNC-083, SYNC-084)
- R24. A browser's offline copy of an offline-ready app takes part in the sync version and the migrations like a phone, and an old open page that meets a newer cloud offers a reload (F45). After the reload, the copy's changes made offline reach the cloud when the upgrade's migration carries them. The platform makes no general promise that every offline change survives every upgrade, because only the migration knows what its new layout can hold (owner's note on F45, 2026-12-08). (SYNC-085)
- R58. Every store that runs migrations, the browser's offline copy and the phone included, keeps three promises that no migration can give on its own (owner's follow-up on F45, 2026-12-08):
  1. The runner never discards changes not yet synced on its own. It hands them to the migration with the stored records.
  2. A failed migration leaves the old copy and its changes not yet synced untouched, so the next start or load retries the upgrade. (MIGRATE-010, MIGRATE-014)
  3. Each breaking migration declares what it does with changes not yet synced: it carries them, or it drops named kinds of them. The declaration is a required field of a breaking migration, and a test of each breaking migration covers it. A migration that drops changes tells the member which ones (MIGRATE-028). Release 2's migrations carry every change, so MIGRATE-028 waits for the first migration that drops one (release-2 plan, C4, 2026-12-11).

### The bootstrap version (PR A)

- R25. The installer and admin-web declare the minimum bootstrap version their code needs, and read the stack's version from the output `BootstrapVersion`, with a missing output counting as 0. Release 1's minimum is 0, so release 1 requires no bootstrap update. `packages/aws-bootstrap` exports the integer `BOOTSTRAP_VERSION` and writes the output from PR C's phase-one template on, and each later template change raises it. The step-3 probe showed that a template change to outputs alone yields an executable change set, which `starkeep update --platform` treats as a pending bootstrap change, so adding the output in release 1 would force a bootstrap update (decision "The bootstrap version output waits for PR C").
- R26. `starkeep update --platform` refuses before the cloud database and the cloud data server when the stack reports a version below the minimum, and names `starkeep update --platform --bootstrap`. The check works whether or not the terminal holds AWS credentials. (CLOUD-SETUP-217)

### The maintenance flag and `starkeep update` (PR A)

- R27. The cloud data server gains a maintenance flag, a one-row table `platform.maintenance` (F51, option 1, 2026-12-08). While the flag is set, every HTTP route except `/health` answers 503 "upgrading", and devices retry as they do for any 503. S3 events are not routes: the catch-up copy (R62) and the daily reconcile heal an event that fails during a window (release-2 plan, C8, 2026-12-11). (CLOUD-SETUP-214, SYNC-086)
- R28. `starkeep update --platform` applies pending cloud-database migrations before it redeploys the cloud data server. An additive migration runs without the flag. A breaking migration asks first, sets the flag, runs, deploys, clears the flag and checks `/health` and a sample read. An update clears only a flag that it set or took over, so it never ends the hold of an update on another computer. A cloud whose code needs a missing upgrade counts as held, also without a flag. (CLOUD-SETUP-239, MIGRATE-033) (CLOUD-SETUP-211 to CLOUD-SETUP-215)
- R29. An update that stopped during a breaking migration leaves the flag set, and the next `starkeep update --platform` finishes the migration and clears the flag. (CLOUD-SETUP-216)
- R30. `starkeep update --platform --to <commit>` refuses a commit whose code does not know a breaking migration the cloud database holds. The owner chose this in F47 on 2026-12-08. Admin-web's cloud redeploy, and `starkeep cloud domain` and `starkeep cloud cost report`, which also redeploy the cloud data server (core #271), refuse a pending breaking migration and name `starkeep update --platform`. (CLOUD-SETUP-218, CLOUD-SETUP-219)
- R31. PR A replaces the "migrations are not needed in development" line in `CLAUDE.md` with the rule that released schemas change only through ledger migrations, and removes the fresh-start contract from `packages/storage-sqlite/src/schema/bootstrap.ts` (decision 10).

### A store that skipped release 1 (PR A)

- R59. A store that never ran release 1 reaches the newest migration in one start or one update: the runner stamps `0001_baseline` and then runs every later migration in order, in the same run. For the cloud, one `starkeep update --platform` does both; a release whose code needs a newer bootstrap version needs `--bootstrap` in the same command (R26). An operator who skipped releases therefore updates once, not once per release missed (owner's question on F49, 2026-12-08). PR A builds and tests the path with a test-only later migration. (MIGRATE-027, CLOUD-SETUP-228)

### The rename in code, docs and scenarios (PR B)

- R32. PR B renames the term in code, docs and scenarios by the plan's section "Vocabulary": "common data", "common records", "the common plane". Uses of "shared" with the ordinary meaning stay: the shared API Gateway, the shared origin (`address: "shared"`, `HostMode`), "shared by", and the manifest's `sharedResources`. The edit is semantic, file by file, not a search and replace.
- R33. PR B publishes `@starkeep/shared-space-api` under the new name `@starkeep/common-data-api`, with `createCommonDataApi`, `CommonDataApi` and `CommonDataQueryPlan`. The release and `npm deprecate` of the old name are owner actions, listed in the report.
- R34. PR B never names a module, schema, folder or prefix plain `common`.
- R35. PR B leaves every stored name unchanged: the DSQL schema `shared`, the SQLite table names, the `shared/` prefix, the `/shared/` public path and the ledger IDs. Release 1's ledger, sync version and bootstrap version stay as they are.
- R36. User-visible copy avoids "shared" in the common-data sense and uses plain words, such as "files" or "library", not "common data". Drive's empty Library view changes from "No shared records yet." to "No files yet." (DRIVE-016).
- R37. PR B renames the scenarios as follows, and keeps every scenario ID, because IDs never change and starkeep-apps links to 27 `SHARED-` IDs:
  - `scenarios/shared-data.md` becomes `scenarios/common-data.md`, titled "Common data", and keeps the `SHARED` prefix. The README's files table names the new file with the prefix `SHARED` and the cover "Common records, types, labels, deletion and trash, and public links".
  - Headings and prose that say "shared records", "shared data" or "the shared query grammar" change in `common-data.md` (289 lines hold "shared"), `app-data.md`, `app-lifecycle.md`, `users-and-access.md`, `sync.md`, `drive.md`, `residency-and-stand-ins.md`, `uploads-and-file-bytes.md`, `cloud-runtime.md`, `cloud-setup.md`, `app-development.md`, `public-sites.md`, `README.md` and `questions.md`.
  - Scenario titles or steps change in at least APP-LIFE-141, APP-LIFE-154, ACCESS-100, DRIVE-016 and SYNC-045 ("120 shared records"), plus every `SHARED-` scenario whose title says "shared". Each such edit removes the scenario's `# Reviewed:` lines.
  - A renamed test file or test name changes its `# Test:` line, which resets the mark to `not run yet`; PR B runs the marks tool for each affected tier.
  - Links to `shared-data.md` from starkeep-apps and other app repositories change in a dependent change per repository (section "Slices").
  - Scenarios that name stored names or the `/shared/` path (CLOUD-RUN-080, SHARED-215 to SHARED-217) keep them until PR C.

### The breaking migration and the prefix move (PR C)

- R38. The cloud migration splits the `shared` schema: `common_data` takes `records`, `record_labels`, `object_availability`, the per-category metadata tables and the node watermark tables; `platform` takes `app_registry`, `access_grants`, `app_install_steps`, `app_syncable_namespaces`, `app_label_keys`, `app_mobile_identities` and `retained_app_data`. The `shared` schema becomes `common_data` by `ALTER SCHEMA ... RENAME`, and the platform tables move by `SET SCHEMA`. The step-3 probe showed that both keep every grant, so the migration grants nothing again, and a test checks that every grant of the release-1 baseline holds on its moved table (amended 2026-12-11).
- R39. The SQLite tables follow: `shared_records` becomes `common_data_records`, `shared_app_registry` becomes `platform_app_registry`, and so on for every `shared_` table. The unprefixed platform tables `app_syncable_namespaces` and `retained_app_data` take the `platform_` prefix, and every index named `idx_shared_…` or `uq_shared_…` takes `common_data` in place of `shared` (release-2 plan, C4, 2026-12-11).
- R40. Every key column on every store, the upload queue's included, moves from `shared/` to `common-data/` through `rewriteKeyPrefix`, and the objects move through `moveObjects`: S3 copies, `~/.starkeep/objects/shared` renames to `objects/common-data` on a computer, and the phone's object directory renames. (MIGRATE-023, MIGRATE-024)
- R41. Every reference to the prefix changes: the bootstrap permission boundaries, `temp-policies.ts`, the per-app S3 policy, the CloudFront behaviour, the S3 event notification filter, the inventory and lifecycle filters, the `shared-file-path` edge function, the `startsWith("shared/")` checks, and `sharedObjectPrefix`, `userIdFromObjectKey` and `rebindObjectKey`.
- R42. The public file path becomes `/common-data/<userId>/...`, and `/shared/...` stops working without a redirect. Stored `/shared/` URLs found by the audit get rewritten by the migration. Public share links keep working, because they store record IDs. (SHARED-215, SHARED-216, SHARED-217)
- R43. `SYNC_PROTOCOL_VERSION` becomes 2 in release 2, and the digest scope's wire value changes from `"shared"` to `"common-data"` with it. (SYNC-077, SYNC-079, SYNC-088)
- R44. The bootstrap template has two phases. Phase one allows both prefixes, and release 2's code requires the phase-one `BOOTSTRAP_VERSION`. Phase two drops `shared/`, and `starkeep update --bootstrap` applies phase two only after the cloud ledger records the cleanup. Phase one also adds the object verbs the move needs to the foundational boundary: tagging reads and writes, the multipart listing and the abort (release-2 plan, C5). (CLOUD-SETUP-217, CLOUD-SETUP-226, CLOUD-SETUP-227)
- R45. Before it copies, `starkeep update --platform` reports the object count, the size and the archived objects under `shared/`, and asks to continue. The command refuses, and changes nothing, while any object needs a restore. (CLOUD-SETUP-220, CLOUD-SETUP-221)
- R46. The upgrade runs the plan's section "Release 2: the rename" steps 3 to 7 in order: set the flag, abort in-progress multipart uploads under `shared/`, copy the objects, migrate the database, deploy, clear the flag and check. A device retries an aborted upload, and the retry lands under `common-data/`. (CLOUD-SETUP-222, CLOUD-SETUP-223, SYNC-087)
- R47. `starkeep update --cleanup` reports what it deletes (the `shared/` originals; the rename leaves no old schema or table), asks for confirmation, copies any original that still lacks its twin (R62) and that arrived since the move or that any record names, live or in the Trash (F53, Provisional; SHARED-219), runs `dropSource`, records the cleanup in the ledger, and names the phase-two bootstrap update. The command refuses before the release-2 upgrade finished. A lifecycle rule removes the hidden versions under `shared/` after 30 days, and the command's question reads "Delete them? They can be recovered for 30 days." (owner's answer to F52, 2026-12-11: option 3). (CLOUD-SETUP-224, CLOUD-SETUP-225)
- R48. Photos mobile replaces the hand-built key at `photos-mobile/src/library-binding.ts:58` with the platform helper, adopts the platform's release-2 migration, and registers its own migration `photos-mobile/0001` that rewrites the keys in its media alias table and its motion index. This requirement lands in the dependent starkeep-apps change of PR C.
- R49. The audit in the plan's section "Verification needed before building" confirms that no app or core module stores keys or `/shared/` URLs outside the tables named here, including Drive's local state, the Photos web URL builder, delegation scopes and `retained_app_data`. A finding adds a step to the migration.
- R60. PR C's pre-upgrade backup uses the platform's database backup on demand (STA-309, core #273) in place of a one-off backup step (owner's amendment to F50, 2026-12-08). After it sets the flag and before the first breaking step, the update calls `backUpBeforeUpgrade(io, upgradeId)` and waits for the backup. The update stops on any error from that call, clears the flag and changes no stored data. When the cloud cannot serve without the upgrade, the flag stays, and the update asks "Continue without a backup? [y/N]" at a terminal; `--yes` never approves that (F54, Provisional; CLOUD-SETUP-233, CLOUD-SETUP-235 to CLOUD-SETUP-237). It tells two refusals apart: `BUSY`, when another backup holds the backup's slot, asks the cloud operator to run the update again once that backup ends (CLOUD-SETUP-229); any other code, such as `BACKUP_FAILED`, reports the backup's failure (CLOUD-SETUP-251). When scheduled backups are off, the update asks "Backups are off. Back up first? [Y/n]", with Yes as the default, and `--yes` takes the backup (STA-309's F63, option 2, 2026-12-08; CLOUD-SETUP-252). PR C waits for STA-309, which merged as core #273. (CLOUD-SETUP-250 to CLOUD-SETUP-252, CLOUD-SETUP-229)
- R50. PR C changes IAM boundaries and an edge function, so PR C needs the reachability pass in `docs/reachability-review-requirement.md` and alignment with `docs/data-roles-and-permissions.md`.

The release-2 planner added R61 to R66 on 2026-12-11 for the problems A to D of `plan-release-2.md`, section "Problems".

- R61. (PR C) Within the maintenance window, the update puts every registered app's data role policy again, Drive's included, so each app's role reaches `common-data/` before the cloud serves again. An app whose role is missing is reported and skipped. (SHARED-218)
- R62. (PR C) The update copies once more, after the deploy and before it clears the flag, every `shared/` object that still lacks its `common-data/` twin, and the cleanup does the same before it deletes. A file that a device finished uploading under `shared/` during the window therefore reaches the new layout and survives the cleanup. (SYNC-089)
- R63. (PR C) The bootstrap stack keeps its version in a parameter that an admin's sign-in reads, so the check of R26 holds on every admin's computer. A new stack starts at phase two. A bootstrap update never lowers the version, and keeps the current phase when it cannot read the ledger. (CLOUD-SETUP-232, CLOUD-SETUP-226)
- R64. (PR C) When the cloud's backups are not set up, the update sets them up before the pre-upgrade backup. An update that resumes a held upgrade takes the backup only when no backup of that upgrade exists. (CLOUD-SETUP-231, CLOUD-SETUP-216)
- R65. (PR C) A cloud database that a run creates from nothing runs every migration, breaking ones included, without a question, and records that no old layout needs a cleanup. (MIGRATE-030)
- R66. (PR C) The jobs dispatcher skips its tick while the maintenance flag is set.

## Slices

The slices follow the plan's section "Delivery". Each PR updates its scenarios first.

1. **PR A, the versioning foundation (release 1).** R1 to R31. The PR merges and releases alone. R58's runner promises and R59 belong to PR A too. Its scenarios: MIGRATE-001 to MIGRATE-022, MIGRATE-027, SYNC-075 to SYNC-086, CLOUD-SETUP-211 to CLOUD-SETUP-219 and CLOUD-SETUP-228. PR A builds on main after core #254 (STA-95 PR 9), STA-148's #271 and STA-309's #273 merged.
   - **PR A-apps, a dependent starkeep-apps change.** Photos mobile adopts the phone ledger and runner, the baseline stamp, the `Starkeep-Sync-Version` header, the `/health` check and the "Update required" banner (R14, R21, R22). The change follows core's release 1, because committed app code uses published core. The phone's scenarios that name Photos (SYNC-078 to SYNC-080, MIGRATE-003, MIGRATE-015, MIGRATE-016) get their tests in this change.
2. **PR B, the rename with stored names unchanged.** R32 to R37. The PR merges alone and waits for every open core PR to merge, because it touches the whole tree. Dependent changes in starkeep-apps and other app repositories move to `@starkeep/common-data-api` once the owner releases it, and update their links to `common-data.md`.
3. **PR C, the breaking migration and the prefix move (release 2).** R4's `renameSchema`, `renameIndex`, `moveObjects` and `dropSource`, R8, R10, R38 to R50, R60 and R61 to R66. Its scenarios: MIGRATE-023, MIGRATE-024, MIGRATE-030, SYNC-087 to SYNC-089, CLOUD-SETUP-220 to CLOUD-SETUP-227, CLOUD-SETUP-229, CLOUD-SETUP-231, CLOUD-SETUP-232, SHARED-218, the tests of STA-309's CLOUD-SETUP-250 to CLOUD-SETUP-252, SHARED-215 to SHARED-217, and an edit of CLOUD-RUN-080's link path from `/shared/` to `/common-data/`. The scenarios wait in `pipeline/sta-295/scenarios-later.md` until PR C starts.
   - **PR C-apps, a dependent starkeep-apps change.** Photos mobile's key rewrite and the platform helper (R48), released with release 2. Its scenarios belong in starkeep-apps `scenarios/photos-mobile-sync.md`: a member's motion photos still play and media aliases still resolve after the update. Other app repositories make the matching changes the audit finds.

4. **PR D, one schema for every app's own tables (release 2, STA-296).** R51 to R57. Its scenarios: APP-DATA-161 to APP-DATA-163, MIGRATE-025 and MIGRATE-026, waiting in `pipeline/sta-295/scenarios-later.md`. PR D follows PR B, and its migration runs in the same maintenance window as PR C's (F49).

## Verification before building

Step 3 runs the plan's probes on `sktest` or with uniquely named objects: DSQL `ALTER TABLE ... SET SCHEMA` and `ALTER SCHEMA ... RENAME`, DSQL's per-transaction row limit, AWS Backup on-demand backups of DSQL, the key audit (R49), and the abort of multipart uploads.

### One schema for every app's own tables (PR D, late requirement STA-296)

The owner folded STA-296 into this feature on 2026-12-07. Aurora DSQL holds at most 10 schemas per database besides `public`, a limit AWS does not raise, and every cloud install creates a schema `app_<appId>` that uninstall keeps. A deployment therefore holds about six apps, counting kept data. The plan's section "One schema for app tables (STA-296)" holds the design, and F48 and F49 hold the owner's choices.

- R51. The cloud database keeps every app's own tables, the platform's per-app tables included, in one schema `app_data`, named `<app id>__<table>` with hyphens as underscores. No install creates a schema. (APP-DATA-161, MIGRATE-025)
- R52. Each app's Postgres role holds `USAGE` on `app_data` and grants on its own tables only. Drive's byte-coverage table keeps its `SELECT` for `PUBLIC`. Another app's role reaches none of an app's rows. (APP-DATA-162)
- R53. A breaking cloud migration moves every `app_<appId>` schema's tables, for installed apps and for kept data alike, into `app_data` with a rename and `SET SCHEMA`, keeps their grants and rows, and drops each emptied schema. The migration creates no schema before it frees one, so it runs on a database at the schema limit. (MIGRATE-025, MIGRATE-026)
- R54. A cloud install refuses before any change when the app's tables would pass the database's 1,000 tables, when a table name would pass 63 bytes, or when a name matches another app's table, and the message names the cause. (APP-DATA-163)
- R55. Uninstall keeps an app's tables, as today. Deleting an uninstalled app's data drops the app's tables and its Postgres role, and leaves no schema.
- R56. `docs/system-design.md` and `docs/data-roles-and-permissions.md` describe the new layout. PR D changes Postgres grants, so PR D needs the reachability pass and the alignment check of R50.
- R57. PR D's migration runs in the same release and maintenance window as PR C's, unless the owner answers F49 otherwise.

## Owner questions

`owner-questions.md` in this folder holds each question with its options, the scenarios it left unclear, and the owner's answer of 2026-12-08.

- F44. Should a missing sync version count as version 1, so release 1 refuses no device and no cloud? Answered: option 1. (R23, SYNC-083, SYNC-084)
- F45. How should a browser's offline copy of an app take part in sync versions and migrations? Answered: option 1, with a note and a follow-up. (R24, R58, SYNC-085, MIGRATE-028)
- F46. What should a member see in a cloud app while the cloud upgrades? Answered: option 1. (MIGRATE-022)
- F47. How should a cloud operator recover from a breaking upgrade that fails, and may `--to` return past a breaking migration? Answered: option 1, forward only. (R30, CLOUD-SETUP-219)
- F48. Should one `app_data` schema hold every app's own tables in the cloud, in place of one schema per app? Answered: option 1. (PR D)
- F49. Should the move of app tables ship in release 2 with the rename, in one maintenance window? Answered: option 1, with a question that R59 answers. (R57, R59)
- F50. Should the cloud update take an AWS Backup of the database before an upgrade that changes stored data? Answered: option 1, amended to use STA-309's backup on demand. (R60)
- F51. Should the cloud's maintenance flag live in a table of the cloud database? Answered: option 1. (R27)
