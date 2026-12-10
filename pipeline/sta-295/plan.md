# STA-295 plan: versioned migrations (PR A), with outlines for PR B, PR C and PR D

Planner: `plan-295`, step 3, 2026-12-07. Branch `feat/sta-295-versioned-migrations` at 43fb7203. Inputs: `requirements.md` (R1 to R57), `owner-questions.md` (F44 to F51), `decisions.md`, and the owner's plan `starkeep-internal:plans/plan-common-data-rename-and-versioning-2026-12-07.md`, whose section "Decisions" is settled. The owner answered F44 to F51 on 2026-12-08, each by its recommendation; F45, F49 and F50 came with a note, a question or an amendment, which `requirements.md` records as R24, R58, R59 and R60.

Updated by `impl-295a`, step 4, 2026-12-09, after the rebase onto main 61e644c8, which holds core #254, STA-148's #271 and STA-309's #273. Section "Collisions with open work" now records what merged, and D11 and D12 follow the merged `starkeep update` and bootstrap code.

## Problems

PR A solves these problems:

1. No store records its schema version, so no code can tell whether a store is behind the code that reads it.
2. Starkeep cannot ship a breaking change to stored data: the local schema has a fresh-start contract and the cloud fixes deployments in place.
3. A code and schema mismatch surfaces as a raw SQL error instead of the update to run.
4. Devices and the cloud agree on no sync version, so a mismatch would mix key layouts silently.
5. Nothing tells the cloud operator that the bootstrap stack is too old for the checkout.
6. The cloud has no maintenance window for an upgrade that changes stored data.

The later slices solve three more:

7. "Shared data" collides with person-to-person sharing (PR B renames code and docs, PR C renames stored names).
8. The `shared/` prefix and the `shared` schema carry the old term in every store (PR C).
9. One schema per app caps a deployment at about six apps under DSQL's limit of 10 schemas (STA-296, PR D).

## Probes

The planner ran these probes on 2026-12-07 in us-west-2 (account 026090522855, default profile) on a throwaway DSQL cluster `ezujjor36l7bim77ae7l7mtuya`, created for the probes and deleted afterwards, and on a throwaway CloudFormation stack `sta295-probe-outputs`, also deleted. No probe touched `sktest`, `sktest95` or the live stack. Scripts and logs sit in the planner's scratchpad and are not part of the change.

| Probe                                                                                                  | Result                                                                                                                                                                                                                                                                                                                                                   | Decides                                                                                                   |
| ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `ALTER TABLE shared.app_registry SET SCHEMA platform`                                                  | Works. Grants, rows and indexes move with the table; `PUBLIC`'s `SELECT` survives. The target schema needs its own `USAGE` grant.                                                                                                                                                                                                                        | PR C uses `renameTable` into another schema; `copyTable` is dropped.                                      |
| `ALTER SCHEMA shared RENAME TO common_data`                                                            | Works. Table grants, schema `USAGE` grants and asynchronous indexes survive.                                                                                                                                                                                                                                                                             | PR C renames `shared` to `common_data` and moves the platform tables out, with no transient extra schema. |
| `ALTER TABLE app_x.notes RENAME TO x__notes`, then `SET SCHEMA app_data`                               | Works, in two transactions, with grants kept.                                                                                                                                                                                                                                                                                                            | PR D's move of app tables.                                                                                |
| Table-level `GRANT` and `REVOKE`, logged in as a mapped role (`AWS IAM GRANT` to the probe's IAM user) | Enforced. The role read and wrote its own table and got 42501 on another table in the same schema and on `CREATE TABLE` in it. A `REVOKE` reached an open session as one 40001 (OC001) and a new session as 42501. The role sees other tables' names in `pg_tables`, not their rows. `SET ROLE` is unsupported (0A000).                                  | PR D's confinement by table grants (F48).                                                                 |
| `ALTER SCHEMA ... OWNER TO admin`; `DROP SCHEMA ... CASCADE`                                           | Both work. Tables that `admin` creates in an app's schema belong to `admin`.                                                                                                                                                                                                                                                                             | PR D's at-limit path; today's `runAppDataDeleteDdl` works as written.                                     |
| Schemas per database                                                                                   | `CREATE SCHEMA` fails with 54000 "more than 10 schemas not allowed" at the 11th schema besides `public`. `public` cannot be dropped and does not count.                                                                                                                                                                                                  | Schema budget below.                                                                                      |
| Tables per database                                                                                    | `CREATE TABLE` fails with 54000 "creating more than 1000 tables not allowed" at 1,000 tables across all schemas. One `CREATE TABLE` took about 180 ms.                                                                                                                                                                                                   | PR D's install capacity check (R54).                                                                      |
| Rows per transaction                                                                                   | An `INSERT` of 3,000 rows works and 3,001 fails with 54000 "transaction row limit exceeded". An `UPDATE` of 3,000 rows works, also on a primary-key column and on an indexed column; 6,000 fails. A batch `UPDATE ... WHERE (pk) IN (SELECT ... LIMIT 2500)` works.                                                                                      | `rewriteKeyPrefix` batches 1,000 rows, under the 3,000-row and 10 MiB limits.                             |
| AWS Backup on-demand backup of a DSQL cluster                                                          | Works with a backup vault and a service role holding `AWSBackupServiceRolePolicyForBackup`. A backup of a 1,000-table, 2 MB cluster took 3.6 minutes. The AWS documentation says a restore always creates a new cluster and that DSQL backups have no point-in-time restore. The account has no backup vault and no `AWSBackupDefaultServiceRole` today. | F50 for PR C.                                                                                             |
| DSQL quotas (AWS documentation)                                                                        | Every database limit is "Configurable: No": 10 schemas, 1,000 tables, 3,000 rows and 10 MiB per transaction, 5 minutes per transaction, 24 indexes and 255 columns per table, one DDL statement per transaction.                                                                                                                                         | Runner design.                                                                                            |
| A CloudFormation change set whose template adds only an output                                         | `CREATE_COMPLETE`, `AVAILABLE`, zero changes. `previewBootstrapUpdate` therefore returns a change, not "no-changes", and `starkeep update --platform` stops the cloud redeploys for a pending bootstrap change.                                                                                                                                          | The bootstrap version output waits for PR C (decision).                                                   |
| Key audit (code search)                                                                                | See section "Key audit".                                                                                                                                                                                                                                                                                                                                 | PR C's migration steps.                                                                                   |

The plan does not probe the abort of multipart uploads under `shared/`. The abort belongs to PR C, and PR C's tier-3 run checks that a device retries an aborted upload (R46).

### Key audit

A search of starkeep-core at 43fb7203 and of starkeep-apps at its local checkout found object keys stored in these places, beyond the cloud's `shared.records` and `shared.object_availability`:

- SQLite on every node: `shared_records.object_storage_key`, `shared_object_availability.object_storage_key`, `resident_keys.object_storage_key` (sync-engine), the upload queue's `key` and its sent table (sync-engine `upload-queue-store.ts`), and each app's `<app>_syncable__starkeep_sync_records` (`id` and `object_storage_key`). `libraryKeyColumns` in `packages/storage-sqlite/src/library-owner.ts` lists all but the upload queue, so PR C extends that list rather than writing a second one.
- The cloud's per-app `_starkeep_sync_records` hold keys under `apps/<appId>/`, which the prefix move leaves alone.
- Photos mobile: `media-alias.ts` and `motion-index.ts` key by `object_storage_key` (R48), and `library-binding.ts:58` builds a key by hand. `ui/LibraryViewer.tsx` names `shared/` only in a comment.
- No stored `/shared/` URL exists. Public shares store record IDs. `delegation.authorizations.requested_scope` holds OAuth scopes. `retained_app_data` holds table lists. Drive (`apps/drive`) and the Photos web app build no `/shared/` path.
- Code that names the prefix (R41) sits in `api-handler.ts` (about ten `startsWith("shared/")` checks), `public-shares.ts`, `temp-policies.ts`, `iam.ts`, `edge-functions.ts`, `cloud-data-server-program.ts` (S3 policy, CloudFront behaviour, event and inventory filters), both permission boundaries, `object-keys.ts`, `library-owner.ts`, `iam-permission-tests/src/contexts.ts`, and the scripts `clear-user-cloud-data.ts` and `cutover-clear-cloud.ts`.

The audit found nothing outside the tables the owner's plan names that PR A must handle. Other app repositories run their own audit in their dependent change of PR C (R49).

## Which scenarios merge with PR A

The merge gate allows no related scenario with `# Result: no test yet` unless the scenario carries `# Out of scope:`. The plan settles each group:

| Scenarios                                                                                                                                       | Disposition                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MIGRATE-023, MIGRATE-024, MIGRATE-028, SYNC-087, SYNC-088, CLOUD-SETUP-220 to CLOUD-SETUP-227, CLOUD-SETUP-229, SHARED-215 to SHARED-217 (PR C) | Moved off this branch in the planner's commit, into `pipeline/sta-295/scenarios-later.md` with their section text. PR C's first commit moves them back.                                                                                                                                                                                                    |
| APP-DATA-161 to APP-DATA-163, MIGRATE-025, MIGRATE-026 (PR D, new)                                                                              | Written into `scenarios-later.md` only.                                                                                                                                                                                                                                                                                                                    |
| MIGRATE-003, MIGRATE-015, MIGRATE-016, SYNC-078, SYNC-079, SYNC-080 (Photos on a phone)                                                         | Stay, and the implementer marks each `# Out of scope: <date>. The test lands with PR A-apps in starkeep-apps, after core's release 1, because committed app code uses published core.` This follows APP-LIFE-293's precedent. PR A-apps removes the line when it adds the test. Core still tests the runner on an op-sqlite-shaped driver (further tests). |
| SYNC-085 (a browser's offline copy, F45)                                                                                                        | Tested in PR A: #254 merged before step 4, so contingency C1 did not trigger.                                                                                                                                                                                                                                                                              |
| Every other PR A scenario                                                                                                                       | Gets a test in PR A (section "Test plan").                                                                                                                                                                                                                                                                                                                 |

Decision "PR C's and PR D's scenarios leave PR A's branch" records the choice.

## Design

### Overview

PR A adds one portable migration core, two runners over it (SQLite and DSQL), a ledger in every store, a maintenance flag in the cloud, an integer sync version with a gate on both sides, a bootstrap version check, and the `starkeep update --platform` flow that ties them together. Release 1 ships one migration per store, `0001_baseline`, and changes no data.

### D1. Where the migration code lives

- Choice: the store-agnostic core goes into `@starkeep/storage-adapter` (`src/migrations/`): the step-kind types, the ledger row type, `compareLedger(known, ledger)` and the version messages. The SQLite runner and its migrations go into `@starkeep/storage-sqlite` (`src/migrations/`). The DSQL runner and its migrations go into `@starkeep/admin-installer` (`src/dsql-migrations/`), beside `dsql-schema-init.ts`, with a dependency-free `catalog.ts` (IDs and kinds) that the cloud data server's bundle imports.
- Alternative 1: a new package `@starkeep/migrations`. A new package is an owner-level architecture question and a new release unit, and storage-adapter already sits under both runners and the sync engine.
- Alternative 2: everything in protocol-primitives. That package holds wire and data types, and the runner's ledger logic is storage, not protocol.
- Reason: no new package, and the phone and the browser already bundle storage-adapter and storage-sqlite.

### D2. Migration files and IDs

- Each store has numbered files `NNNN_<name>.ts` (`0001_baseline.ts`), and a migration's ID is its file name without the extension. App-registered migrations carry a namespace, `<app>/<NNNN>`.
- The ledger row records the ID, the kind (`additive` or `breaking`), the start and finish times and the build (`<commit>[-dirty]`).
- Reason: the `--to` guard (D11) reads the IDs at another commit with `git ls-tree`, without loading code. The ledger's own kind column lets a build judge a migration it does not know (R17).
- Alternative: a JSON index of IDs and kinds. A second list drifts from the files.

### D3. Step kinds in PR A

- PR A ships `baseline`, `createTable`, `createIndex` (non-unique), `addColumn` (nullable), `backfill`, `grant`, `renameTable` (in place or into another schema), `renameColumn` and `rewriteKeyPrefix`. `renameTable`, `renameColumn` and `rewriteKeyPrefix` mark a migration breaking.
- `moveObjects` and `dropSource` move to PR C, where the object movers and `starkeep update --cleanup` call them. `copyTable` is dropped, because the probes showed that DSQL moves and renames tables and schemas in place.
- `baseline` runs today's DDL function of the store. It is the one step kind that runs a whole function; every later migration uses typed steps.
- Alternative: ship every kind in PR A, as R4 first said. Movers and `dropSource` would sit unused until PR C, against the CLAUDE.md rule that anything built must be hooked up and tested. The breaking path itself still ships in PR A, exercised by a test-only breaking migration.
- Decision "Step kinds split between PR A and PR C" records the change to R4, R8 and R10.
- A breaking migration carries a required field `pendingChanges`: `"carried"`, or `{ drops: [<kind>, ...] }` with each kind's member-facing name (R58, promise 3). The type makes the field mandatory on every migration with a breaking step, and the runner refuses at load a breaking migration without it. The test-only breaking migration declares `"carried"` and its test asserts that a row of the upload queue survives it. PR C's real migrations each declare the field, and PR C builds the member's message for drops (MIGRATE-028).

### D4. The baseline and the stamp of an existing store

- `0001_baseline` holds today's full DDL for each store. The temporary guards (SQLite: `source_dir`, the original-date columns; DSQL: the stand-in columns, the original-date columns, the `app_registry` columns, the `delegation.grants` OAuth columns) leave the `CREATE TABLE` statements' neighbourhood and move into one `adopt` routine.
- A store with tables and no ledger runs `adopt`: the legacy guards (`ADD COLUMN IF NOT EXISTS` on DSQL, `pragma_table_info` checks on SQLite), then a read-only shape check, then the stamp of `0001_baseline`. A fresh store (no tables) runs `0001_baseline` and every later migration.
- The shape check compares every table and column of the baseline with the store. Extra tables pass, because modules and apps create their own. A store that lacks a baseline table or column after the guards, or that has tables but no `shared_records` (`shared.records` in the cloud), matches no known layout and is refused with the message of MIGRATE-005 or MIGRATE-006, unchanged.
- The expected shape comes from running the baseline on an empty store: in-memory SQLite on the local side, and a checked-in list for DSQL that a PGlite test regenerates and compares, so the list cannot drift from the DDL.
- Alternative: refuse a store that lacks the guard columns, as the owner's plan reads literally. An operator who skipped updates since before 2026-11-13 would then have no path but a fresh start. Running the guards adds nullable columns and changes no row, which keeps R3's "the stamp changes no data".
- The installer's IAM-to-Postgres mapping rebind and `ensureRole` at the end of `applySharedSchema` are not schema: a recreated role needs the rebind on every run. They stay outside the ledger as an every-run step (`ensureInstallerAccess`).

### D5. Which SQLite tables the ledger owns

- Choice: the baseline owns the tables `initializeLocalSchema` creates today. Module tables (sync-engine's `sync_state`, upload queue, resident set, settings cache; `library_owner`; the watcher's `watch_files`; app syncable tables) keep their `CREATE TABLE IF NOT EXISTS` at construction. A later change to a module table's shape goes through a ledger migration whose steps tolerate a missing table, as `libraryKeyColumns` already does.
- Alternative: move every module's DDL into the ledger. Each host builds a different subset of modules (the browser node has no watcher, the phone has its own tables), so a central list would create tables a host never uses, and the refactor touches every module for no release-1 benefit.

### D6. The SQLite runner

- `SqliteDatabaseAdapter.init()` calls `migrateLocalStore(db, options)` in place of `initializeLocalSchema`. New adapter options: `build`, `appMigrations`, `backupPath(id)` and `onProgress(event)`. The desktop, the phone and the browser node all open their database through this adapter, so one change gives every SQLite store a ledger (R1, R7, R24).
- Each migration runs in one transaction (`BEGIN IMMEDIATE` ... `COMMIT`), with the ledger row written inside it. A crash rolls the whole migration back, and the next start runs it again (R5).
- Before a breaking migration, the runner copies the database with `VACUUM INTO '<backupPath(id)>'`. `VACUUM INTO` works through any `SqliteDriver`, including op-sqlite and SQLite WASM, without file-system code in the runner. The local data server passes `<STARKEEP_DIR>/data.db.before-<id>`. The browser node passes none, because its migration runs in one transaction and its files stay in the cloud (decision "No backup for the browser's copy").
- App migrations run after the platform migrations of the same open, in registration order, once each (R9, MIGRATE-017).
- R58's first two promises follow from this design: no step kind deletes rows (PR A ships no `dropSource`, and PR C's `dropSource` runs only in the cloud), so a migration discards nothing it does not name; and a failed migration rolls back whole, leaving the old copy and its changes not yet synced for the next start or load to retry.
- A store with tables and no ledger runs `adopt` and then every later migration in the same open, so a store that skipped release 1 reaches the newest migration in one start (R59, MIGRATE-027).
- Alternative: copy the file with `node:fs`. The runner would need a file API per platform, and a copy of a WAL database while open can miss pages.

### D7. The DSQL runner

- The ledger lives in `platform.schema_migrations`, and the maintenance flag in `platform.maintenance` (one row: `upgrading_since`, `migration_id`, `build`). Before the first migration, the runner creates `platform` and both tables if absent, and grants `SELECT` on both to `PUBLIC` and `INSERT, UPDATE, DELETE` on `platform.maintenance` to the installer role.
- One DDL statement per transaction, as today. `rewriteKeyPrefix` updates 1,000 rows per transaction, selecting `WHERE key LIKE '<from>%'` with a primary-key `IN (... LIMIT 1000)` subquery, so a rerun continues where the last run stopped (R6). The batch stays under the probed 3,000 rows and the 10 MiB transaction size.
- A breaking migration writes its ledger row with `started_at` first and `finished_at` after the last step, so an interrupted run is visible (CLOUD-SETUP-216).
- The runner keeps `retryOnTransientDbError` around each statement, as `initializeSharedSchema` does.
- Integration tests run against PGlite, wrapped so that a transaction with more than one DDL statement fails as on DSQL (further test F7).

### D8. Where the cloud runs its migrations

- `installCloudDataServer` runs pending migrations before `pulumi up` when the cluster exists (the hostname from `config.json`'s `auroraEndpoint`, or the Pulumi stack's last outputs), and after `pulumi up` on a first install, as step 5 does today (R28). The install operation takes a new input `allowBreaking`. Without it, a pending breaking migration stops the install before any change with CLOUD-SETUP-218's message; admin-web's redeploy never passes it.
- The operation emits the progress lines of MIGRATE-004, CLOUD-SETUP-211 and CLOUD-SETUP-212.
- Alternative: run migrations from the CLI with its own DSQL connection. The installer already holds the `admin` connection through the role chain, and admin-web's redeploy needs the same additive path.

### D9. The maintenance flag (F51)

- Choice: the `platform.maintenance` row. The cloud data server reads the row and the ledger's head in one query, cached for 10 seconds per container. While the row exists, every route except `GET /health` and `GET /apps/{appId}/health` answers 503 `{"error":"upgrading"}` with `Retry-After: 30` (R27). The update waits one cache period after it sets the flag before the first breaking step.
- Alternative 1: an SSM parameter. The update would need a write permission and the Lambda a read permission on a new path, which changes the bootstrap boundaries and would force a bootstrap update in release 1, against the owner's decision.
- Alternative 2: a Lambda environment variable or reserved concurrency 0. Pulumi resets an environment variable on the next deploy, which runs inside the window, and concurrency 0 also takes `/health` down, so devices cannot tell an upgrade from an outage.
- A new table is an architecture question, so F51 asks the owner. PR A builds the recommendation.

### D10. Required versions (R15 to R17)

- Each consumer requires the newest migration its build knows: the cloud data server's bundle, admin-web, the installer, the local data server and the phone. `compareLedger` returns `current`, `behind` (pending migrations), `aheadAdditive` (passes) or `aheadBreaking` (refused), and the message functions give the copy of MIGRATE-012, MIGRATE-018, MIGRATE-019 and MIGRATE-021.
- Alternative: a hand-kept "needs" constant per consumer. A forgotten bump brings back the raw SQL errors this work removes, and every consumer ships from the same checkout as the migrations.
- The cloud data server checks at cold start and on each cache refresh. A store behind the code makes every route except the health routes answer 503 and log MIGRATE-021's line once per container.

### D11. `starkeep update --platform` (R26, R28 to R30, R59)

Main's `applyPlatform` (`packages/cli/src/commands/platform.ts`, after #271 and #273) runs: restart the local services, preview or apply the bootstrap change (`updateBootstrap`, which records the stack's outputs in `config.json` when the stack matches the template or after an apply), read the cloud state, run `install-cloud-data-server` when `platformNeedsDeploy`, run `install-drive`, and set up backups (`ensureBackupsStep`). PR A adds its steps into that order:

1. After `updateBootstrap` and before `readCloudState`, check the bootstrap version (D12). Refuse below the checkout's minimum with CLOUD-SETUP-217's message (R26). Release 1's minimum is 0.
2. With the cloud state, read the cloud ledger and the flag through the installer pool that `readCloudState` already opens (the admin session, no AWS credentials needed), and compare the ledger with the checkout's catalog (D10).
3. With the flag set by an earlier run, say "The cloud is still upgrading from an earlier update. Finishing upgrade <id>." and continue without asking (CLOUD-SETUP-216).
4. With a pending breaking migration, print CLOUD-SETUP-213's lines and ask (`--yes` answers). On "no", print CLOUD-SETUP-215's line and exit 1. On "yes", set the flag, print "The cloud is upgrading.", and wait one cache period. PR C inserts its pre-upgrade backup here (R60, CLOUD-SETUP-250 to CLOUD-SETUP-252, CLOUD-SETUP-229).
5. Run `install-cloud-data-server` with `allowBreaking` when a breaking migration is pending. Pending migrations of any kind force the install, even when `platformNeedsDeploy` says the deployed record matches the checkout, because an earlier run may have stopped between a migration and the deploy. The install's migrations print MIGRATE-004's, CLOUD-SETUP-211's and CLOUD-SETUP-212's lines; a cloud with no ledger prints the stamp line and then the upgrade line in the same run (R59, CLOUD-SETUP-228).
6. After the install, check `/health` and one sample read, clear the flag and print "The cloud is back in service." (CLOUD-SETUP-214). The flag clears before `install-drive` and `ensureBackupsStep`, which need no window.
7. Additive migrations run inside the install without the flag.

The `--to` guard runs in `update.ts`'s platform move, before `moveRepo` calls `resetKeep`: it reads the cloud ledger's breaking IDs and the target commit's `packages/admin-installer/src/dsql-migrations/` file names with `git ls-tree`, and refuses with CLOUD-SETUP-219's message when the target lacks any (R30, F47).

Two more callers of `install-cloud-data-server` merged with #271: `starkeep cloud domain` and `starkeep cloud cost report` (`cloud-update.ts`). Neither passes `allowBreaking`, so both refuse a pending breaking migration before any change with CLOUD-SETUP-218's message, as admin-web's redeploy does (R30).

### D12. The bootstrap version

- Choice: PR A ships the reader (`bootstrapVersionOf(config)`, which reads `config.json`'s recorded `bootstrapVersion` and counts a missing value as 0), the minimum constant (0) and the check. The template output, its entry in `OPTIONAL_OUTPUTS` (`packages/operator/src/bootstrap.ts`) and the exported `BOOTSTRAP_VERSION` arrive with PR C's phase-one template, which needs a bootstrap update anyway.
- The update reads only `config.json`. Main's `updateBootstrap` already records every known output into `config.json` (`recordBootstrapOutputs`, merged before #271) whenever the stack matches the template or after an apply, and a pending change stops the update before the cloud step. With AWS credentials, `config.json` therefore holds the live stack's value whenever the check runs; without them, it holds the value of the last update that had them, which R26 accepts. Decision "The bootstrap version check reads config.json only" records the change from the first plan, which read the stack's output directly.
- Alternative: add the output in release 1, as R25 first said. The probe showed that an output-only template change yields a pending change set, so every operator would need `--bootstrap` in release 1, against the owner's decision that release 1 needs no bootstrap update.
- The no-credentials read in release 2 needs a source the admin session can read. `config.json` serves the operator's own machine; PR C decides whether another machine needs more (outline below), because only PR C's minimum ever refuses.

### D13. The sync version and the gate (R18 to R24, F44, F45)

- `@starkeep/protocol-primitives` exports `SYNC_PROTOCOL_VERSION = 1`, `SYNC_VERSION_HEADER = "Starkeep-Sync-Version"` and `readSyncVersion(value)`, where a missing or malformed value counts as 1 (F44).
- `HttpSyncTransport` and `HttpObjectStorageAdapter` send the header on every request. Only the platform's sync clients call `/sync/exchange` and `/files/*`, so the cloud gates exactly those routes: a different version answers 426 with SYNC-082's message, before any read or write (R20). App routes (`/data/*`, `/app-data/*`) carry no header and get no gate, so an app built on an older app-client keeps working.
- Both data servers add `syncProtocolVersion` to `GET /health`, and the cloud adds it to the app-scoped health too (R19).
- The sync engine gets `createSyncVersionGate({ healthUrl, fetch })`. A node's supervisor checks the gate before each round, polls `/health` every 60 seconds while blocked, and resumes without a restart when the versions match (R21). A 426 from either transport raises a typed `SyncVersionMismatchError`, which blocks the gate the same way. The gate's state names the side to update: `cloud` when the cloud's version is lower, `device` when higher.
- Unsynced changes stay in the node's own tables and upload queue, so a block loses nothing.
- The browser node builds on the same transports, so its exchanges carry the header with no extra code. The "Update required" state with a "Reload" button lands in the offline shell that #254 merged (`packages/app-client/src/browser/shell.ts`), and the browser node opens its replica through `SqliteDatabaseAdapter` (`node.ts`), so the copy gets the ledger and the runner of D6 (SYNC-085, F45).
- Alternative: one gate in the cloud only. A device would learn of a mismatch only from a 426 halfway through a round, and a device newer than an old cloud (SYNC-075) would get no refusal at all, because an old cloud has no gate.

### D14. The local data server at start (R11 to R13)

- Choice: migrations run before `server.listen`, as the schema does today, and the server writes `STARKEEP_DIR/data-server-state.json`: `{"state":"upgrading","migration":<id>}` while it migrates, `{"state":"failed","message":<text>}` before it exits on a failure or a refusal, and nothing once it listens (the file is deleted). After the first successful listen, the server deletes `data.db.before-*` files (MIGRATE-009).
- admin-web's daemon status route reads the file. The card shows "Upgrading" with no timeout while the state says so (MIGRATE-011), and the message on failure (MIGRATE-005, MIGRATE-012, MIGRATE-014).
- Alternative: bind the port first and answer `/health` with 503 "upgrading". admin-web's start button probes `/health` and would spawn a second server on a 503, the CLI's `requireDataServer` and apps would see a half-started server, and a failure still needs a record that outlives the process.
- `/sync/status` gains `updateRequired: "cloud" | "device" | null`, which the card shows as "Update required" with SYNC-075's or SYNC-077's sentence.

### D15. Copy

Every string comes from the scenarios: "Upgrading", "Update required", "The cloud needs an update.", "This computer needs an update. Run `starkeep update --platform`.", and the CLI lines of CLOUD-SETUP-211 to CLOUD-SETUP-219 and MIGRATE-004 to MIGRATE-021. Reviewer A counts the words by the coordinator's UI copy rules.

## One schema for app tables (STA-296)

This section answers the late requirement of 2026-12-07 (R51 to R57). F48 and F49 hold the owner's choices.

### What today's code assumes

- Every cloud install creates `app_<appId>` with `AUTHORIZATION <app role>` and grants the app's role everything in it through `ALTER DEFAULT PRIVILEGES` (`dsql-ddl.ts`), whether or not the app declares tables, because the platform's per-app tables (`_starkeep_byte_coverage`, `_starkeep_node_watermarks`, and `_starkeep_sync_records` for file-enabled apps) live there.
- Uninstall keeps the schema, its rows and the role (`runUninstallDdl`, `retained_app_data`). Only delete-data drops the schema (`runAppDataDeleteDdl`, `DROP SCHEMA ... CASCADE`, which the probe confirmed works). Kept data therefore holds a schema slot until someone deletes it.
- The schema name is built in eight places: `dsql-ddl.ts` (three), `storage-aurora-dsql`'s `appSchemaName`, `app-syncable/apply.ts` (four), `owner-scope.ts`'s `isOwnedTable` and `node-watermarks.ts` (`schema.startsWith("app_")`), plus `scripts/debug-dsql-app-schema.ts`.
- The app contract and the app API never name a schema. Apps address tables by manifest name through `/app-data/db/<table>`, and no app code holds a DSQL connection (`docs/data-roles-and-permissions.md`). Local SQLite already keeps every app's tables flat in one file as `<app>_syncable_<table>`.
- `docs/system-design.md` and `docs/data-roles-and-permissions.md` describe `app_<appId>.<table>` and confinement by schema.
- Teardown deletes the cluster with Pulumi, so it never counts schemas.

### Alternatives

1. One `app_data` schema, tables named `<app id>__<table>`, and per-app roles granted on their own tables only (recommended). The schema count stops depending on apps: 5 fixed schemas, 5 spare. Confinement moves from the schema to table grants, which the probe confirmed DSQL enforces; a role sees other apps' table names, as `USAGE` on Drive's schema already shows today, but no rows. The 1,000-table limit becomes the binding limit, shared with today's design.
2. A fixed set of grouped schemas, such as `app_data_0` to `app_data_4` by a hash of the app ID. Keeps five spare slots fewer, still needs table-level grants inside each group, and adds a mapping for no gain over alternative 1.
3. One DSQL cluster per app. Removes the limit per app but adds a cluster, an IAM mapping, a Pulumi resource and a connection pool per app, and an app's queries that join its tables with common data could no longer run in one database. The cost and the broken joins rule it out.
4. Keep one schema per app and refuse an install at the limit, with a message that names delete-data. Smallest change, but a deployment still stops at about six apps counting kept data, which fails STA-296's first done criterion.

### Recommended design (PR D)

- Name: the schema `app_data` follows the owner's naming rule (the full compound, never a bare word) and the app API's `/app-data/` routes. A table's name is `<app id with hyphens as underscores>__<manifest table name>`, built by one function `cloudAppTableName(appId, table)` in protocol-primitives, so the platform's per-app tables become, for example, `photos___starkeep_node_watermarks`.
- The coordinator's double-underscore separator wins over reusing SQLite's `<app>_syncable_<table>`, because Postgres truncates identifiers at 63 bytes and the shorter separator leaves app IDs up to 36 characters room for the longest platform table. Install refuses an app whose longest name passes 63 bytes, or whose name matches another app's table (an app ID with `--` can collide), before any change (R54).
- Grants: the installer grants the app's role `USAGE` on `app_data` and its privileges table by table. The schema and every table belong to `admin`, so no app role owns anything it could drop. Drive's byte-coverage table keeps `SELECT` for `PUBLIC`.
- Install capacity: before any DDL, the install counts the database's tables and refuses with APP-DATA-163's message when the app's tables do not fit (R54).
- The migration `000N_app_data` (breaking, cloud only): for each `app_<id>` schema, installed or kept, rename each table to its new name, `SET SCHEMA app_data`, grant `USAGE`, and drop the emptied schema. On a database at the schema limit, the migration first renames one app schema to `app_data` and gives it to `admin` (both probed), so it never needs a free slot (MIGRATE-026). Every step is idempotent: a table already in `app_data` is skipped.
- Delete-data drops the tables that `retained_app_data` lists plus the platform's per-app tables, then the role (R55).
- The local SQLite layout does not change.

### Schema budget for a deployment with every app installed

Starkeep offers Drive, Photos and the example app; test stacks also install Probe. DSQL allows 10 schemas besides `public`.

| Stage               | Fixed schemas                                                                                                | Per app                 | Every offered app (3) | With Probe (4) |
| ------------------- | ------------------------------------------------------------------------------------------------------------ | ----------------------- | --------------------- | -------------- |
| Today (origin/main) | 4: `shared`, `public_sharing`, `delegation`, `platform`                                                      | 1, kept after uninstall | 7                     | 8              |
| After PR A          | 4 (the ledger and the flag live in `platform`)                                                               | 1                       | 7                     | 8              |
| After PR C (rename) | 4: `common_data`, `public_sharing`, `delegation`, `platform` (`shared` renamed in place, no transient fifth) | 1                       | 7                     | 8              |
| After PR D          | 5: plus `app_data`                                                                                           | 0                       | 5                     | 5              |

Every kept app's data adds one schema until PR D. After PR D, tables bind instead: the platform holds about 35 tables, and each app adds 2 or 3 platform tables plus its own, out of 1,000. Folding `public_sharing` and `delegation` into `platform` would free two more slots; the plan leaves that out, because nothing needs the slots.

### Placement (F49)

The move changes stored data, so it needs PR A's ledger, runner and maintenance window. The plan recommends a separate PR D in release 2, beside PR C, so one `starkeep update --platform` runs both breaking migrations in one maintenance window, and operators update the cloud twice in total rather than three times. PR D touches the same files as PR B's rename (`dsql-ddl.ts`, `storage-aurora-dsql`, the docs), so PR D starts after PR B merges, and can merge before or after PR C.

## Modules touched by PR A

| Module                                                                                                                                                                                | Change                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `packages/protocol-primitives/src/protocol-version/index.ts`                                                                                                                          | `SYNC_PROTOCOL_VERSION`, header name, `readSyncVersion`                                           |
| `packages/storage-adapter/src/migrations/` (new folder)                                                                                                                               | Step types, ledger types, `compareLedger`, messages                                               |
| `packages/storage-sqlite/src/migrations/` (new), `src/schema/bootstrap.ts`, `src/adapter.ts`, `src/index.ts`                                                                          | SQLite runner, `0001_baseline`, adopt, backup, app namespaces; fresh-start contract removed (R31) |
| `packages/admin-installer/src/dsql-migrations/` (new), `src/dsql-schema-init.ts`, `src/builtin-installs.ts`, `src/operations/install-cloud-data-server.ts`                            | DSQL runner, ledger, flag table, baseline, adopt; migrations before `pulumi up`; `allowBreaking`  |
| `packages/admin-installer/builtin-apps/cloud-data-server/src/api-handler.ts`, new `platform-state.ts`                                                                                 | Health fields, maintenance 503, required-version 503, 426 gate                                    |
| `packages/sync-engine/src/transports/http-transport.ts`, `http-object-storage.ts`, new `sync-version-gate.ts`, `src/errors.ts`, `src/index.ts`                                        | Header, typed 426 error, gate                                                                     |
| `apps/local-data-server/server.ts`, `sync-supervisor.ts`                                                                                                                              | Migrations at start, state file, backup cleanup, `/health`, gate, `/sync/status`                  |
| `packages/operator/src/cloud-registry.ts`, `bootstrap.ts`, `config.ts`                                                                                                                | Ledger and flag reads over the installer pool, bootstrap version reader                           |
| `packages/cli/src/commands/platform.ts`, `update.ts`, `cloud.ts`                                                                                                                      | D11 flow, `--to` guard, `BootstrapVersion` recording                                              |
| `apps/admin-web/src/pages/Dashboard.tsx`, `src/routes/exec-daemon-status.ts`, `src/routes/apps-cloud-list.ts`, `src/routes/cloud-data-server-install.ts`, `src/lib/installer-dsql.ts` | Card states, cloud-section version check, redeploy refusal                                        |
| `packages/testkit/src/fake-cloud.ts`                                                                                                                                                  | Settable sync version, 426, maintenance 503                                                       |
| `packages/app-client/src/browser/` (after #254)                                                                                                                                       | "Update required" with "Reload"                                                                   |
| `CLAUDE.md`, `docs/system-design.md`, `docs/data-roles-and-permissions.md`                                                                                                            | Migration rule (R31), ledger and flag grants                                                      |
| `.changeset/`                                                                                                                                                                         | Minor bumps of the published packages that change                                                 |

### Collisions with open work

Core #254 (STA-95 PR 9), STA-148's #271 and STA-309's #273 merged before step 4. The branch rebased onto main 61e644c8 on 2026-12-09; only `scenarios/README.md` and `scenarios/cloud-setup.md` conflicted, by additions on both sides, and the rebase kept both. What merged changes PR A as follows:

- #254 (browser node): `PROTOCOL_VERSION` is 1.2.0, and SYNC-081 now names it. The browser node and its offline shell live in `packages/app-client/src/browser/`, and `node.ts` opens the replica through `SqliteDatabaseAdapter`, so SYNC-085 gets its test in PR A (contingency C1 did not trigger). The local data server, the sync transports, the cloud data server's handler and the testkit's fake cloud hold #254's changes; PR A edits them on main.
- #271 (STA-148: cost source, `starkeep update`, bootstrap): the install operation gained a cost-report preflight before the deploy guard, and `installCloudDataServer` resolves the cost report in a Pulumi preflight hook. The cloud data server's role credentials (`appCreds`) exist before step 4, `pulumi up`, so D8's migrations before `pulumi up` stay possible (contingency C2: the first step that deploys new Lambda code is still step 4). `starkeep cloud domain` and `starkeep cloud cost report` now also run `install-cloud-data-server` (`cloud-update.ts`); D11 records their refusal of a pending breaking migration.
- #273 (STA-309: database backups): `applyPlatform` ends with `ensureBackupsStep`, and `install-cloud-data-server` sets backups up after the addresses step. Both stay after PR A's steps, and the flag clears before them (D11 step 6). STA-309 ships `backUpBeforeUpgrade(io, upgradeId)` (`packages/cli/src/commands/backup.ts`) for PR C, and the scenarios CLOUD-SETUP-250 to CLOUD-SETUP-252 that PR C's tests decide. The backup vault, its role and their teardown belong to STA-309, so PR C adds no backup resource (section "Design rules").
- No merged change touches the storage packages, `dsql-schema-init.ts`'s DDL beyond what the baseline folds in, or the bootstrap template's outputs.

## Test plan

### Scenario tests

Tiers follow `scenarios/README.md`: `unit` (`pnpm test`), `integration` (`pnpm test:integration`), `e2e` (tier 2) and `aws` (tier 3 on `sktest`).

| Scenario                                                    | Cheapest tier            | Test                                                                                                                                                                                                                     |
| ----------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| MIGRATE-001                                                 | integration              | Local data server started on a fixture `data.db` from 43fb7203's schema with sample rows: log line, rows intact                                                                                                          |
| MIGRATE-002                                                 | integration              | Fresh `STARKEEP_DIR`: log line "created at"; card half in admin-web unit                                                                                                                                                 |
| MIGRATE-004                                                 | integration, then aws    | PGlite fixture built by 43fb7203's `applySharedSchema`: stamp line and rows intact; tier 3 stamps `sktest` and Drive lists the same files                                                                                |
| MIGRATE-005                                                 | integration              | Foreign `data.db`: exit, state-file message, file hash unchanged; card text in admin-web unit                                                                                                                            |
| MIGRATE-006                                                 | unit                     | CLI with stand-in cloud: message, exit 1; PGlite runner refusal as further test                                                                                                                                          |
| MIGRATE-007                                                 | unit                     | Runner with a fixture migration over a populated store; log formatting in the local data server's unit tests                                                                                                             |
| MIGRATE-008, MIGRATE-009                                    | unit                     | Node driver on a temp file: backup created by `VACUUM INTO` opens as the library; removal after the next successful start                                                                                                |
| MIGRATE-010                                                 | unit                     | Crash injected after each step, rerun, no lost or doubled row                                                                                                                                                            |
| MIGRATE-011                                                 | unit                     | State file drives the "Upgrading" badge with no timeout (admin-web); the server writes the file during a slow fixture migration                                                                                          |
| MIGRATE-012, MIGRATE-013                                    | integration              | Fixture `data.db` with a future breaking or additive ledger row: refusal with message, or a normal start                                                                                                                 |
| MIGRATE-014                                                 | unit                     | Failing step: state-file message; the next start retries and runs                                                                                                                                                        |
| MIGRATE-017                                                 | unit                     | App namespace migration runs after a platform migration, sees its rewritten values, and runs once                                                                                                                        |
| MIGRATE-018 to MIGRATE-020                                  | unit                     | admin-web cloud-list route with a stand-in ledger read                                                                                                                                                                   |
| MIGRATE-021                                                 | unit                     | Cloud data server handler with a stand-in platform state: 503 and the log line, no database error                                                                                                                        |
| MIGRATE-027                                                 | unit                     | Runner on a fixture library from before the ledger, with a test-only later migration: the stamp line, then the upgrade line, in one open; rows intact                                                                    |
| MIGRATE-022 (F46)                                           | unit                     | Handler answers 503 "upgrading" on data routes and 200 on health; `# Coverage: partial. Photos' own message belongs to starkeep-apps.`                                                                                   |
| SYNC-075 to SYNC-077                                        | integration              | Local data server against the testkit fake cloud with a settable version: `updateRequired`, local writes kept, resume without restart; card sentences in admin-web unit                                                  |
| SYNC-081                                                    | unit                     | Both health routes report `syncProtocolVersion` 1 beside the protocol version; tier 3 asserts the cloud's field too                                                                                                      |
| SYNC-082                                                    | unit                     | Handler outline: 426 and the message for 1 and 3 against a cloud at 2                                                                                                                                                    |
| SYNC-083, SYNC-084 (F44)                                    | unit, integration        | Handler accepts a request without the header; the local data server syncs with a fake cloud whose health lacks the field                                                                                                 |
| SYNC-085 (F45)                                              | app-client browser suite | The shell shows "Update required" and "Reload" against a fake cloud at another version, and offline rows sync after the reload once the versions match                                                                   |
| SYNC-086                                                    | integration              | Fake cloud in maintenance: local writes continue, no "Update required", catch-up after; `# Coverage: partial. The phone's half lands with PR A-apps.`                                                                    |
| CLOUD-SETUP-211 to CLOUD-SETUP-216                          | unit                     | `update-platform` tests with the stand-in cloud module and an injected migration catalog: output order, question, decline, flag set and cleared, resume; tier 3 shows 211's and 212's lines for the baseline on `sktest` |
| CLOUD-SETUP-228                                             | unit                     | `update-platform` test with a cloud ledger that is absent and an injected catalog with a breaking migration: stamp line, upgrade line, "The cloud is back in service."                                                   |
| CLOUD-SETUP-217                                             | unit                     | Injected minimum above the stack's version: message, nothing deployed, exit 1                                                                                                                                            |
| CLOUD-SETUP-218                                             | unit                     | Install operation without `allowBreaking` refuses before any change; admin-web route shows the message                                                                                                                   |
| CLOUD-SETUP-219 (F47)                                       | integration              | CLI harness git repository: `--to` a commit lacking a breaking ledger ID refuses, checkout unchanged                                                                                                                     |
| MIGRATE-003, MIGRATE-015, MIGRATE-016, SYNC-078 to SYNC-080 | none in core             | Out of scope for PR A; PR A-apps tests them                                                                                                                                                                              |

### Further tests

- F1. Each step kind on SQLite and on PGlite: applied twice gives one result; a crash between steps resumes.
- F2. `compareLedger` truth table: current, behind, ahead additive, ahead breaking, mixed, namespaced app IDs.
- F3. Baseline equivalence: the baseline on an empty store matches the schema that 43fb7203's `initializeLocalSchema` and `applySharedSchema` produce (checked-in snapshots), and the DSQL shape list matches its PGlite regeneration.
- F4. Adopt: a store missing each guard column gains it; a store with a ledger is not adopted again; a store without `shared_records` but with other tables is refused.
- F5. The SQLite runner on an op-sqlite-shaped driver (the emulated-`prepare` driver shape Photos mobile uses), including `VACUUM INTO`.
- F6. Module tables still appear after the adapter's `init`, and the upload queue and resident set work on a migrated store.
- F7. A PGlite wrapper that fails a second DDL statement in one transaction, applied to every DSQL test; `rewriteKeyPrefix` never updates more than 1,000 rows per transaction.
- F8. Every request of `HttpSyncTransport` and `HttpObjectStorageAdapter` carries the header; a 426 raises `SyncVersionMismatchError` with the side to update.
- F9. The gate: missing field counts as 1; blocked rounds do nothing; a 60-second poll resumes; a 503 does not block.
- F10. The handler's platform-state cache: 10-second TTL, both health routes exempt, a failed read does not take the cloud down (it keeps the last value and logs).
- F11. The state file: written while migrating, replaced on failure, deleted on listen; a stale file from a killed process is replaced at the next start.
- F12. The `--to` guard's `git ls-tree` parsing and the namespaced IDs it ignores.
- F13. `bootstrapVersionOf`: missing output is 0; `recordBootstrapOutputs` records the field.
- F14. Integration: admin-web's install route and the CLI share the install operation's refusal text.
- F15. The browser node opens a migrated replica (app-client browser suite, after #254).
- F16. The reachability table for the flag (D9) and the ledger grants, in Reviewer A's review.
- F17. A breaking migration without `pendingChanges` fails to load; the test-only breaking migration carries a row of the upload queue (R58).

### Tiers to run before the PR is ready

Tier 1, integration, tier 2 (every local start now runs the runner), tier 3 standard on `sktest` (stamps an existing database: MIGRATE-004, CLOUD-SETUP-211, CLOUD-SETUP-212, SYNC-081), and tier 3 extended, because PR A changes install code (a cold install runs the baseline on a new cluster). The exchange-round model does not change.

## Steps for PR A

Each step is one commit, with its failing tests first and its scenarios' `# Test:` lines in the same commit.

1. Rebase onto `main` after #254 and STA-148 merge; mark the six phone scenarios out of scope for PR A; update SYNC-081 to the protocol version `main` then holds. Done in step 4's first commit, with the owner's answers of 2026-12-08.
2. protocol-primitives: the sync version constant, header and reader.
3. storage-adapter: migration types with the required `pendingChanges` of a breaking migration, `compareLedger`, messages (F2, F17).
4. storage-sqlite: the ledger, `0001_baseline`, adopt and the shape check; `init` calls the runner; fresh-start text removed (F3, F4, F6; MIGRATE-001's unit half).
5. storage-sqlite: the step kinds and the crash-resume harness (F1, F5; MIGRATE-007, MIGRATE-010, MIGRATE-027).
6. storage-sqlite: breaking migrations' backup and app namespaces (MIGRATE-008, MIGRATE-009, MIGRATE-017).
7. admin-installer: DSQL runner, ledger and flag tables, baseline, adopt, `ensureInstallerAccess`, PGlite wrapper (F1, F3, F4, F7; MIGRATE-004 integration, MIGRATE-006).
8. admin-installer: migrations in the install sequence, `allowBreaking`, progress lines (CLOUD-SETUP-218 operation half).
9. sync-engine: header, typed 426 error, gate (F8, F9).
10. testkit: the fake cloud's version, 426 and maintenance.
11. Cloud data server: health fields, platform-state cache, maintenance 503, required-version 503, 426 gate (MIGRATE-021, MIGRATE-022, SYNC-081 to SYNC-083, F10).
12. Local data server: migrations at start, state file, backup cleanup, refusals (MIGRATE-001, MIGRATE-002, MIGRATE-005, MIGRATE-011 to MIGRATE-014, F11).
13. Local data server: the gate in the supervisor and `/sync/status` (SYNC-075 to SYNC-077, SYNC-084, SYNC-086).
14. operator and CLI: ledger reads, bootstrap version reader and check, the D11 flow, and the refusal in `cloud-update.ts` (CLOUD-SETUP-211 to CLOUD-SETUP-217, CLOUD-SETUP-228, F13).
15. CLI: the `--to` guard (CLOUD-SETUP-219, F12).
16. admin-web: card states, cloud-section version check, redeploy refusal (MIGRATE-005, MIGRATE-011, MIGRATE-018 to MIGRATE-020, CLOUD-SETUP-218, SYNC-075, SYNC-077 card halves, F14).
17. app-client: the browser shell's "Update required" with "Reload" (SYNC-085, F15).
18. Docs and rules: `CLAUDE.md` (R31), `docs/system-design.md`, `docs/data-roles-and-permissions.md`, the headers of `bootstrap.ts` and `dsql-schema-init.ts`; changesets.

The shipper (step 7 of the pipeline) runs the tiers and the marks tool.

## Design rules

The profile `skill-profiles/development-process.md` names two design rules.

- "Every resource an install creates outside Pulumi state gets removed by each teardown path": PR A creates no AWS resource. The ledger and flag tables live in the Pulumi-managed cluster and go with it. `data-server-state.json` and `data.db.before-*` live in `STARKEEP_DIR`, which every local teardown removes whole, and the server deletes the backup itself at the next start. PR C's pre-upgrade backup uses STA-309's backup on demand (R60), so its recovery points live in STA-309's vault, whose teardown STA-309 owns; PR C adds no resource.
- "`scripts/teardown-bootstrap.sh` changes in lockstep with the bootstrap resources": PR A changes no bootstrap resource (D12). PR C's phase-one and phase-two templates and any new output parameter change the script in the same commit.

`docs/data-roles-and-permissions.md` alignment: the ledger is readable by `PUBLIC` and holds migration IDs and builds only, like `shared.app_label_keys`. Only `admin` writes it, inside the install bracket. The flag is writable by the installer role, which the admin-app role maps to, and readable by `PUBLIC`; setting it is a denial of service on the data plane, so its least-authenticated caller is a member of `starkeep-admins`, the same caller who can already redeploy the cloud. Reviewer A records both in the reachability table.

## Contingencies

- C1 (did not trigger: #254 merged). Trigger: #254 has not merged when step 17 starts. Action: skip step 17, mark SYNC-085 `# Out of scope: <date>. The test lands with the follow-up after #254, because the browser shell lives there.`, and file a ticket.
- C2 (checked at step 4: the first step that deploys new Lambda code is still `pulumi up`). Trigger: STA-148's merged install sequence differs from `origin/feat/sta-148-cost-source` at 3a59b0ba. Action: re-place the migration call before the first step that deploys new Lambda code, and log the deviation.
- C3. Trigger: a DSQL behaviour that PGlite allows fails on `sktest` (tier 3). Action: confirm it on a throwaway cluster, add it to the PGlite wrapper, fix, rerun.
- C4. Trigger: `sktest`'s cluster still holds 10 schemas when tier 3 starts (STA-296). Action: delete the kept data of uninstalled apps on `sktest` with `starkeep delete-app-data`, or run the extended tier from a torn-down stack; report if the limit still blocks.
- C5. Trigger: adopt refuses `sktest`'s database as an unknown layout. Action: stop, record the missing tables or columns in the run log, and treat the gap as a baseline defect; the live database must pass the same read-only shape check before anyone updates it.
- C6. Trigger: `VACUUM INTO` fails on op-sqlite in PR A-apps. Action: the phone passes a file-copy backup in place of `backupPath`; core's runner accepts a `backup(id)` callback.
- C7. Trigger: tier 3 shows extra latency or throttling from the flag read. Action: raise the cache to 30 seconds and the update's wait to match.
- C8. Trigger: a `rewriteKeyPrefix` batch passes 10 MiB in a test with long keys. Action: lower the batch to 500.

## Architecture questions

- F51 (new table `platform.maintenance`). Answered 2026-12-08: option 1. The table needs no permission change.
- F48 (one `app_data` schema, a migration of existing records and a new pattern across modules). Answered 2026-12-08: option 1, PR D. Does not touch PR A.
- F49 (release placement of PR D). Answered 2026-12-08: option 1, with R59 for stores that skip a release.
- F50 (a backup before a breaking cloud migration). Answered 2026-12-08: option 1, amended to STA-309's backup on demand (R60).
- PR A adds no package, no framework and no authentication change. The ledger tables come from the owner's plan.

## Outline: PR B, the rename in code and docs

- Scope: R32 to R37. Vocabulary in code, docs and scenarios; `@starkeep/shared-space-api` published as `@starkeep/common-data-api`; `shared-data.md` becomes `common-data.md` with the `SHARED` prefix kept; plain words in user-visible copy; stored names unchanged.
- Order: after PR A merges and after every open core PR merges, because PR B edits about 460 files.
- Dependencies: the owner releases the new package and deprecates the old one; dependent changes in starkeep-apps and other app repositories switch packages and links.
- Risks: a search-and-replace that renames an ordinary "shared" (the shared origin, `sharedResources`, the shared API Gateway); renamed tests reset marks, so PR B runs the marks tool per tier; the release order across repositories.

## Outline: PR C, the breaking migration and the prefix move

- Scope: R4's `moveObjects` and `dropSource`, R8, R10, R38 to R50. The cloud migration renames `shared` to `common_data` with `ALTER SCHEMA ... RENAME`, moves the platform tables into `platform` with `SET SCHEMA` (both probed), grants again on every moved table, and rewrites keys in batches of 1,000. SQLite renames every `shared_` table and rewrites every key column, extending `libraryKeyColumns` with the upload queue. `SYNC_PROTOCOL_VERSION` becomes 2. The bootstrap phase-one template adds `BootstrapVersion`, both prefixes and an admin-readable copy of the version (an SSM parameter the admin-app role may read, or a recorded value; PR C's planner decides), and phase two follows the cleanup. `starkeep update --cleanup`, the multipart abort, the archived-object refusal, the edge path move, and Photos mobile's own migration (PR C-apps).
- The pre-upgrade backup (R60): after the flag and its wait, `backUpBeforeUpgrade(io, upgradeId)`; any error clears the flag and stops the update; `BUSY` gets CLOUD-SETUP-229's message, any other code CLOUD-SETUP-251's; scheduled backups off asks CLOUD-SETUP-252's question. The member's message for dropped offline changes (MIGRATE-028), if a PR C migration drops any.
- Order: after PR B. PR C and PR D release together as release 2.
- Dependencies: F47 (forward only), F50 as amended (STA-309's backup on demand, merged as #273), the `sktest` tier-3 run of the whole upgrade before any live update, a read-only dry run against the live stack by the operator, and the starkeep-apps release with Photos mobile's key rewrite.
- Work PR C must do, from PR A's review 2 (2026-12-10):
  - The maintenance window covers HTTP routes only. The cloud data server's S3 availability events (`api-handler.ts`, `handleEvent`, whose S3 branch returns before the platform-state check) and the jobs dispatcher (`dispatcher-handler.ts`) keep running while the flag is set. PR C renames `shared` while the old code runs, so S3 events in the window write to a table that has moved; S3 retries twice and drops the event, and the daily availability reconcile heals it within a day. PR C either lets the S3 branch and the dispatcher read the platform state and fail or defer while the flag is set, or records in R27 that the window covers HTTP routes and that the reconcile heals the S3 path, and decides which with a decision entry (review 2, finding G).
  - The update's sample read after the upgrade (`cloudServes` in `packages/cli/src/commands/cloud-database.ts`) reads `shared.app_registry`, which R38 moves into `platform`. After release 2's breaking upgrade the read fails, and every update would keep the cloud held. PR C reads through a cloud route that touches the records, or follows the checkout's layout, and keeps a member-facing read in the check that R28 asks for (review 2, finding H).
- Work PR C must do, from PR A's review 4 (2026-12-10): the early migration detaches `temp-install-ddl-cloud-data-server` with the Manager session that the install assumes for one hour at its start, so a breaking migration that runs past the hour fails the detach, stops the install and leaves the policy attached. PR C assumes Manager again after a long migration, or bounds a breaking migration's run below the hour (review 4, finding N).
- Risks: IAM boundary and edge changes (reachability pass, R50); devices that skipped release 1 show raw errors (a non-goal); S3 copies of 11 GB on the live stack with storage classes kept; Intelligent-Tiering objects restart in the frequent tier; a backup that takes minutes inside the window.

## Outline: PR D, one schema for every app's own tables

- Scope: R51 to R57 and section "One schema for app tables (STA-296)".
- Order: after PR B; merges before or after PR C; releases with PR C (F49).
- Dependencies: F48, F49; PR A's breaking runner and maintenance flow; the reachability pass for the grant change.
- Risks: identifier length and collisions (install refusals); the at-limit path of the migration; per-table grants replacing `ALTER DEFAULT PRIVILEGES`, so a platform table added for apps later must grant explicitly; scripts that list `app_%` schemas.
