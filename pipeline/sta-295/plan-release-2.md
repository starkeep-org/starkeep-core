# STA-295 plan for release 2: PR C (the breaking migration and the prefix move) and PR D (one schema for app tables)

Planner: `plan-295cd`, step 3, 2026-12-11. Branch `feat/sta-295-release-2` at 10c35064, on main abc29f21. Inputs: `requirements.md` (R38 to R60), `plan.md` sections "Probes", "One schema for app tables (STA-296)", "Outline: PR C, the breaking migration and the prefix move" and "Outline: PR D, one schema for every app's own tables", `scenarios-later.md`, `owner-questions.md` (F44 to F51, all answered), the owner's plan `starkeep-internal:plans/plan-common-data-rename-and-versioning-2026-12-07.md` (section "Decisions"), and STA-309's backup on demand (`back-up-before-upgrade`, `pipeline/sta-309/restore-plan.md`, STA-309 review 3's item C1). The full test and scenario inventory sits in `pipeline/sta-295/release-2-inventory.md`.

## Problems

Release 2 solves these problems from `requirements.md` (numbers as there):

6. "Shared data" collides with person-to-person sharing; PR B renamed code and docs, and release 2 renames what is stored.
7. The `shared/` prefix and the `shared` names in every store, the permission boundaries, the edge and the public file path carry the old term.
8. A cloud deployment holds about six apps, counting kept data, because every cloud install takes one of DSQL's 10 schemas (late requirement STA-296; this plan adds the number to `requirements.md`).

Release 2 is also the first release that uses release 1's answers to problems 2 and 4: a breaking change to stored data ships through the ledger, and a sync version mismatch stops sync instead of mixing key layouts.

This plan found four more problems that the outline did not name. Each is a defect the release would ship without a step here, and each now has a requirement (R61 to R66):

- A. Every installed app's data role keeps an inline policy that names `shared/<userId>/...` (`buildRuntimePolicy` in `packages/admin-installer/src/temp-policies.ts`, put at install by `packages/admin-installer/src/iam.ts`). After the move, an app in the cloud could not read or write a member's files until someone reinstalled it. Code reading; no run shows it yet.
- B. A device can finish a presigned upload into `shared/` for up to an hour after the flag is set (`expiresIn: 3600` in `api-handler.ts`, clamped to the session). Such a file lands after the copy, so the new layout lacks it, and the cleanup would delete its only copy. Code reading.
- C. No identity that `starkeep update` uses today may read, list or copy objects in the files bucket. The admin-app role has no standing access to common data, Manager has no S3, and `temp-install-cloud-data-server` reaches the bucket's objects only during an install (`docs/data-roles-and-permissions.md`, "Identities" and "Phase 2"). The foundational boundary also lacks the tagging and multipart verbs the move needs (`packages/aws-bootstrap/src/bootstrap/foundational-permissions-boundary.ts`). Code reading.
- D. A cloud that ran release 1 with an old bootstrap stack has no backup vault yet (`ensureBackupsStep` runs at the end of an update, after `--bootstrap` grants exist). Release 2's pre-upgrade backup would then fail with `BACKUPS_NOT_SET_UP` and stop the upgrade. Code reading.

## Probes

The plan relies on the probes of 2026-12-07 (`plan.md`, section "Probes") for DSQL: `ALTER SCHEMA ... RENAME` keeps table grants, schema `USAGE` grants and asynchronous indexes; `ALTER TABLE ... SET SCHEMA` moves rows, grants and indexes; 3,000 rows per transaction; 10 schemas; 1,000 tables; `ALTER SCHEMA ... OWNER TO admin`.

The planner ran one new probe on 2026-12-11 in us-west-2 (account 026090522855, default profile) on a throwaway bucket `sta295cd-probe-1797014052-16907`, tagged `starkeep:probe=sta295cd` and deleted at the end (`head-bucket` then answered 404). The script and its log sit in the planner's scratchpad (`plan-295cd/probe/s3-copy-probe.sh`, `s3-copy-probe.log`).

| Probe                                                                                                                           | Result                                                                                                                                                                                                        | Decides                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CopyObject` of a single-part object written with a SHA-256 checksum, a `starkeep:intent=archive` tag and `INTELLIGENT_TIERING` | The copy keeps the checksum (`FULL_OBJECT`, same value) and the tag, with or without `--checksum-algorithm SHA256`. The storage class follows only when the copy names it; without it the copy is `STANDARD`. | The mover passes each object's class from the listing, and needs `s3:GetObjectTagging` and `s3:PutObjectTagging` (C5).                                      |
| `CopyObject` of a two-part multipart object (composite checksum `…=-2`)                                                         | The copy carries a `FULL_OBJECT` SHA-256 of the whole object, which equals the file's own SHA-256, with or without `--checksum-algorithm`.                                                                    | `durability.ts` reads the copy as a plain SHA-256 and compares it with the record's `contentHash`; a cloud replica stays confirmed.                         |
| `ListMultipartUploads --prefix shared/`, then `AbortMultipartUpload`                                                            | The listing found the one upload in progress; after the abort it found none. A later part upload with the old upload ID failed.                                                                               | The abort of R46, under `s3:ListBucketMultipartUploads` and `s3:AbortMultipartUpload` (C5).                                                                 |
| `ListObjectsV2`                                                                                                                 | Each entry names its storage class. A new bucket lists no Intelligent-Tiering configuration.                                                                                                                  | The survey reads classes from the listing, and calls `HeadObject` for archive status only when the bucket has an Intelligent-Tiering archive configuration. |

Step C-1 ran the second probe on 2026-12-11 from an agent's shell, which reached port 5432 and answered TLS. The throwaway DSQL cluster was `bbujthaouckdaz5l6adhod7rpm` in us-west-2, tagged `starkeep:probe=sta295c` and deleted at the end (`get-cluster` then answered `ResourceNotFoundException`). The planner's earlier attempt on another throwaway cluster, `fbujsvzrhmcushzexrb6r5snsq`, timed out on that port and was deleted as well.

| Probe                                                                                                                                                                                                                                         | Result                                                                                                                                                                                                                                                                                  | Decides                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| A1: `ALTER DEFAULT PRIVILEGES IN SCHEMA shared GRANT ALL ON TABLES TO <role>`, then `ALTER SCHEMA shared RENAME TO common_data`, then a new table                                                                                             | `pg_default_acl` follows the schema to `common_data`. A table created after the rename grants the role all privileges, and the table from before the rename keeps its grants.                                                                                                           | C3 step 2 re-grants nothing.                                |
| A2: an app schema with today's install grants, renamed to `app_data` and given to `admin`, then `ALTER DEFAULT PRIVILEGES IN SCHEMA app_data REVOKE ALL ON TABLES FROM <role>`, `REVOKE ALL ON SCHEMA app_data FROM <role>` and `GRANT USAGE` | Before the revoke, a new table granted the role all privileges, so the revoke is necessary. The revoke removed the `pg_default_acl` row. A table created afterwards grants the role nothing, the app's own renamed table keeps its grants, and the role holds `USAGE` without `CREATE`. | D3 step 1 stands as written; contingency K4 does not apply. |

## Design

### C1. Migration IDs

- The cloud gets `0002_common_data` (PR C) and `0003_app_data` (PR D), both breaking. SQLite stores get `0002_common_data`. The IDs are fixed now so PR D can stack on PR C, and STA-351's first migration takes the next free ID (section "Collisions").
- The cleanup records itself as `cleanup/0002_common_data` in the cloud ledger. Alternatives: a catalog migration that `starkeep update --platform` skips; a column on the ledger; a row in a namespace of its own. The namespace wins: `compareLedger` in `packages/storage-adapter/src/migrations/index.ts` already counts only the consumer's namespace, so release 1's and release 2's code ignore the row without a change, and a pending cleanup never marks the cloud "behind". The `--to` guard (`refuseMoveBeforeBreaking` in `packages/cli/src/commands/cloud-database.ts`) filters to the platform namespace, which it does not do today.
- A database that a run creates from nothing writes `cleanup/0002_common_data` as well, because it never held the old layout. The bootstrap phase then needs one rule (C10).

### C2. Step kinds

PR A shipped `baseline` to `rewriteKeyPrefix`. Release 2 adds four kinds, all in `packages/storage-adapter/src/migrations/index.ts`, and amends R4:

| Kind                              | Breaking | Cloud runner                                                                                                                                                                            | SQLite runner                                                                                                                                          |
| --------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `renameSchema { from, to }`       | yes      | `ALTER SCHEMA from RENAME TO to`; skipped when `to` exists and `from` does not; refuses when both exist.                                                                                | Not used; refuses.                                                                                                                                     |
| `renameIndex { table, from, to }` | yes      | Not used; refuses (no DSQL index name holds `shared`).                                                                                                                                  | Reads the index's SQL from `sqlite_master`, drops it and creates it under the new name, in the migration's transaction; skipped when `from` is absent. |
| `moveObjects { from, to }`        | yes      | Checks that the caller moved the objects: the input names the migration in `objectsMoved`, or the run created the database. Otherwise refuses with `OBJECTS_NOT_MOVED` before any step. | Calls `options.objects.movePrefix(from, to)` before the transaction.                                                                                   |
| `dropSource { prefix }`           | yes      | Runs only in the cleanup namespace, from `starkeep update --cleanup` (R10, R47).                                                                                                        | Not used; refuses.                                                                                                                                     |

- `options.objects` of the SQLite runner is an `ObjectMover` or the literal `"none"`. A store that runs a migration with `moveObjects` and was given neither refuses with `OBJECTS_NOT_MOVED` before any change. Alternatives: skip the step when no mover is given; refuse. Refusing wins, because a skipped move beside a key rewrite leaves every key pointing at a missing file. The browser's offline copy passes `"none"`, because it holds no files (`NO_FILES` in `packages/app-client/src/browser/node.ts`).
- The movers already exist as patterns: the computer's `mergeDir` in `apps/local-data-server/library-binding.ts` and the phone's `MovableObjectStorage.movePrefix` in starkeep-apps `photos-mobile/src/library-binding.ts`. Both are synchronous and idempotent, so the SQLite runner stays synchronous.
- The cloud's object work runs outside the runner, in installer operations (C5), because the early migration connects as install-ddl, whose boundary allows nothing but DSQL. The runner only checks that the move happened.

### C3. The cloud migration `0002_common_data`

Steps, in order, each idempotent:

1. `moveObjects shared/ → common-data/` (the check of C2).
2. `renameSchema shared → common_data`. No transient schema, so the migration runs on a database at the 10-schema limit.
3. `renameTable common_data.<t> → platform.<t>` for `app_registry`, `access_grants`, `app_install_steps`, `app_syncable_namespaces`, `app_label_keys`, `app_mobile_identities` and `retained_app_data` (R38). `platform` already grants `USAGE` to `PUBLIC` (`ensurePlatformTables`), and the probe showed that table grants move with the table, so the migration re-grants nothing on the moved tables. Each moved table's grants are checked by an integration test instead (R38 amended).
4. `rewriteKeyPrefix shared/ → common-data/` on `common_data.records.object_storage_key` (key `user_id, id`) and `common_data.object_availability.object_storage_key` (its primary key), in batches of 1,000.
5. No step rewrites per-app `_starkeep_sync_records`, because their keys sit under `apps/<appId>/` (key audit).

`pendingChanges: "carried"`: the cloud holds no device's unsynced changes.

### C4. The local migration `0002_common_data`

1. `moveObjects shared/ → common-data/`: on a computer `objects/shared` merges into `objects/common-data`; on a phone the app's object root does the same.
2. `renameTable` for each `shared_` table: `shared_records` → `common_data_records`, `shared_record_labels` → `common_data_record_labels`, `shared_object_availability` → `common_data_object_availability`, each `shared_record_<category>_metadata` → `common_data_record_<category>_metadata`, and `shared_access_grants`, `shared_app_install_steps`, `shared_app_label_keys`, `shared_app_registry` → `platform_<rest>` (R39).
3. `renameTable` for the two unprefixed platform tables, `app_syncable_namespaces` → `platform_app_syncable_namespaces` and `retained_app_data` → `platform_retained_app_data`. Alternatives: leave them, since R39 names only `shared_` tables; rename them. Renaming wins, because the local rule then mirrors the cloud in one line (common data under `common_data_`, platform tables under `platform_`, as the ledger's `platform_schema_migrations` already is), and the two tables have 12 references (decision entry).
4. `renameIndex` for the 12 indexes whose names start `idx_shared_` or `uq_shared_` (`packages/storage-sqlite/src/schema/bootstrap.ts`). Each index follows its table's new name: 11 take `idx_common_data_…` or `uq_common_data_…`, and the index on the access grants becomes `idx_platform_access_grants_app`. Alternatives: keep index names, which the member never sees; rename. Renaming wins, because decision 8 asks every stored identifier to spell the new term, and rebuilding 12 indexes costs seconds at one start (decision entry).
5. `rewriteKeyPrefix shared/ → common-data/` on every key column: the columns of `libraryKeyColumns` (`packages/storage-sqlite/src/library-owner.ts`), which follow the renamed tables, plus the upload queue's key columns (`upload_queue`, `upload_sent` in `packages/sync-engine/src/upload-queue-store.ts`), which the key audit found missing from that list. `libraryKeyColumns` gains the upload queue, so the library binding covers it too.

`pendingChanges: "carried"`: the rewrite keeps every queued upload, now under its new key. A phone's or computer's remembered multipart session stays keyed by the old key and is never looked up again, so the upload starts over under the new key; S3's 7-day lifecycle rule aborts the old one. MIGRATE-028 therefore has no producer in release 2 (decision entry; `scenarios-later.md` keeps it for the first migration that drops changes).

### C5. Object work in the cloud

Three installer operations in `packages/admin-installer/src/operations/`, each run through `runCloud` under the platform lock, as the cloud data server's role (admin → Manager → cloud data server role) with a temporary policy `temp-move-objects-cloud-data-server` that Manager attaches before and detaches after, on every path:

| Operation             | Does                                                                                                                                                                                                                                                                                                | Verbs in the temporary policy                                                                                                                                                                                      |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `survey-old-layout`   | Lists `shared/`, sums count and bytes, and lists archived keys: `GLACIER` and `DEEP_ARCHIVE` from the listing, and Intelligent-Tiering archive tiers by `HeadObject` only when the bucket has an Intelligent-Tiering archive configuration. Read-only.                                              | `s3:ListBucket` (prefix `shared/`), `s3:GetObject` on `shared/*`, `s3:GetIntelligentTieringConfiguration`                                                                                                          |
| `move-objects`        | Lists and aborts uploads in progress under `shared/`, then copies every `shared/` object that lacks a `common-data/` twin of the same size, with its storage class, its tags and its checksum (probe). Runs 16 copies at a time and reports counts. Idempotent, so it doubles as the catch-up copy. | the above, plus `s3:ListBucket` (prefix `common-data/`), `s3:PutObject` on `common-data/*`, `s3:GetObjectTagging`, `s3:PutObjectTagging`, `s3:ListBucketMultipartUploads`, `s3:AbortMultipartUpload` on `shared/*` |
| `clean-up-old-layout` | Runs the catch-up copy, deletes every `shared/` object, then writes `cleanup/0002_common_data` to the ledger as install-ddl, under `temp-install-ddl-cloud-data-server`.                                                                                                                            | the above, plus `s3:DeleteObject` on `shared/*`                                                                                                                                                                    |

- Alternatives for the identity: run the copy with the operator's AWS account credentials (the bootstrap's); add the verbs to `temp-install-cloud-data-server`; a separate temporary policy on the cloud data server's role. The separate policy wins. Account credentials would break R26's promise that the update works without them. Adding the verbs to the install policy would let every ordinary install read members' files. The foundational boundary already caps the role at the files bucket.
- The role's inline policies share IAM's 10,240-character quota. The temporary policy is attached only while no other temporary policy is (the operations never overlap the install), and `policies.test.ts` checks the sum at the longest stack prefix. Contingency K1 covers an overflow.
- An object above 5 GiB cannot take `CopyObject`. The mover copies it with `UploadPartCopy` in 16 MiB parts with SHA-256 part checksums, the part size Photos mobile uploads in, so `durability.ts`'s composite check matches. The live deployment holds no such object (owner's plan, section "The prefix move"); a unit test covers the path, and contingency K3 covers a mismatch.
- The operations assume Manager again when its one-hour session has under five minutes left, so a large copy never fails on an expired session. The same rule fixes review 4's finding N for the install's detach of `temp-install-ddl-cloud-data-server` (`builtin-installs.ts`).

### C6. Each app's role reaches the new prefix (problem A, R61)

A fourth operation, `refresh-app-roles`, puts each registered app's `runtime` inline policy again as Manager, from the categories and `fileAccessAll` that the app's recorded manifest gives, through the same `buildRuntimePolicy` that now names `common-data/`. Drive's role takes the same refresh. Alternatives: ask the operator to run `starkeep update --apps --redeploy-apps` afterwards; grant both prefixes in the runtime policy; refresh inside the window. The refresh wins, because the other two either leave every cloud app broken until a second command or cannot reach roles minted by release 1. The refresh runs inside the maintenance window, so no app runs with the old policy against the new keys.

### C7. `starkeep update --platform` for release 2

The flow extends `applyPlatform` in `packages/cli/src/commands/platform.ts`. Numbers name the order:

1. The bootstrap check (R26) refuses a stack below version 1 (C10).
2. The update reads the cloud's state, ledger and flag, as today.
3. When a breaking migration is pending and no flag is set:
   1. `survey-old-layout` runs. Archived objects refuse the update with CLOUD-SETUP-221's message and the keys, and change nothing.
   2. The update prints CLOUD-SETUP-220's lines and asks "Continue? [y/N]". With two breaking migrations the existing line names both: "Upgrades 0002_common_data and 0003_app_data change stored data."
   3. The backups: when they are not set up, the update runs `ensure-backups` now (problem D, R64); when scheduled backups are off, it asks "Backups are off. Back up first? [Y/n]", and `--yes` answers yes (CLOUD-SETUP-252).
   4. The two-install path runs when the cloud's code does not read the flag, as in release 1 (CLOUD-SETUP-228, CLOUD-SETUP-230).
   5. The update sets the flag, prints "The cloud is upgrading." and waits for the cache, as today.
   6. The backup: `backUpBeforeUpgrade(io, "0002_common_data")`, unless the operator declined it or a backup tagged with this upgrade already exists. `BUSY` clears the flag and stops with CLOUD-SETUP-229's message; any other error clears the flag and stops with CLOUD-SETUP-251's (STA-309 review 3, C1; R60). No stored data has changed at either stop.
4. When a flag is already set, steps 3.1 to 3.5 are skipped (CLOUD-SETUP-216), and step 3.6 runs only when no backup of this upgrade exists.
5. `move-objects` aborts the uploads in progress (CLOUD-SETUP-223's line) and copies.
6. `refresh-app-roles` runs (C6).
7. `install-cloud-data-server` runs with `allowBreaking` and `objectsMoved: ["0002_common_data"]`: the early migration runs `0002_common_data` and `0003_app_data`, then Pulumi deploys the new code.
8. `move-objects` runs again as the catch-up copy (problem B, R62), and prints its line only when it copied anything.
9. The check after the upgrade (review 2, finding H): the cloud's `/health` reports sync version 2, and the installer connection reads `platform.app_registry` and finds the ledger at the newest migration. Alternatives: read records through a cloud route, which needs a member's credential the update does not hold; give the installer `SELECT` on records, which widens its reach. The layout check wins; MIGRATE-023's tier-3 test covers the member-facing read (decision entry). `cloudServes` follows the checkout's names through one constant (C12).
10. The update clears the flag and prints "The cloud is back in service." and CLOUD-SETUP-222's line about the originals, then redeploys Drive and ensures the backups, as today.

A failure at any step after 3.5 leaves the flag set, and the next `starkeep update --platform` resumes at step 4, as CLOUD-SETUP-216 states.

### C8. What the window holds (review 2, finding G)

During release 2's window the cloud still runs release 1's code until step 7's deploy. Release 2's code cannot change what that code does, so a change for the S3 event branch or the dispatcher helps only later windows. The plan therefore:

- states in R27 that the window holds HTTP routes;
- has the dispatcher in `dispatcher-handler.ts` read the platform state and skip its tick while the flag is set, because a job that runs against a half-migrated database in a later window could write rows the next migration then misses;
- leaves the S3 event branch as it is. An event for a late upload under `shared/` fails against the moved table during release 2's window, and S3 drops it after its retries; step 8's catch-up copy creates the `common-data/` twin, whose own event the new code records. The daily reconcile heals anything else.

Alternatives for the S3 branch: answer events with an error while the flag is set (S3 retries twice and drops them, the same outcome); leave it. Leaving it wins, because neither alternative records the event, and the catch-up copy already covers the one case that matters (decision entry).

### C9. `starkeep update --cleanup` (R47)

The command refuses unless the ledger records `0002_common_data` finished and no flag is set (CLOUD-SETUP-225). When the ledger already holds `cleanup/0002_common_data`, as a database created after release 2 does (C13), it says "Nothing to clean up: the cloud holds no files under shared/." and exits 0 (MIGRATE-030). It runs `survey-old-layout`, prints "The cleanup deletes <count> files (<size>) under shared/." and asks "Delete them? This cannot be undone. [y/N]". It then runs `clean-up-old-layout` (catch-up copy, delete, ledger row) and ends with "Next: run `starkeep update --bootstrap` to remove shared/ from the permission boundaries." The cleanup deletes no database table, because the rename left none behind, so CLOUD-SETUP-224's first line loses "and the old database tables" (decision entry).

### C10. The bootstrap phases and version (R25, R26, R44, R63)

- `packages/aws-bootstrap` builds the template for a phase. Phase one sets `BOOTSTRAP_VERSION` 1 and allows both prefixes; phase two sets 2 and allows only `common-data/`. `REQUIRED_BOOTSTRAP_VERSION` in `packages/operator/src/bootstrap.ts` becomes 1.
- Both phases add the `BootstrapVersion` output and a String parameter `/${stackPrefix}/platform/bootstrap-version` that the stack owns. Manager already reads `/${stackPrefix}/platform/*`, so an admin on any computer reads the stack's version without account credentials (R26). Alternatives: `config.json` only, which another admin's bootstrap update leaves stale; an admin-app grant on `cloudformation:DescribeStacks`. The parameter wins, because it needs no new grant (decision entry). `bootstrapVersionRefusal` reads the parameter through Manager and falls back to `config.json`.
- The changes per boundary: the per-app boundary (`permissions-boundary.ts`) and the User-Data-Owner boundary (`user-data-owner-permissions-boundary.ts`) name `common-data/${aws:PrincipalTag/starkeep:userId}/*` beside `shared/…` in phase one, and alone in phase two. The foundational boundary gains `s3:GetObjectTagging`, `s3:PutObjectTagging`, `s3:AbortMultipartUpload` on `files-*/*` and `s3:ListBucketMultipartUploads` on `files-*`, in both phases.
- The phase rule: a new stack takes phase two, because no data exists yet. An update takes phase two when the stack already reports 2 or the ledger holds `cleanup/0002_common_data`; otherwise phase one, with CLOUD-SETUP-226's line. A bootstrap update never lowers the version. When the update cannot read the ledger (no admin sign-in), it keeps the stack's current phase.
- `scripts/teardown-bootstrap.sh` needs no change: the stack owns the parameter.

### C11. Sync protocol version 2 and the upgrade path (R43)

`SYNC_PROTOCOL_VERSION` becomes 2 in `packages/protocol-primitives/src/protocol-version/index.ts`. The wire value of `COMMON_DATA_DIGEST_SCOPE` changes from `"shared"` to `"common-data"` in the same release, because both sides change together under version 2 (decision entry; PR B's decision "names bound to stored names" deferred it to the version bump).

How each pair meets, with release 1's gate (R19 to R23):

| Device                                                  | Cloud                   | What happens                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Release 1 (version 1)                                   | Release 2 (version 2)   | The device reads `/health`, sees 2, stops syncing and shows "Update required" naming the device's side; any request it still sends carries `Starkeep-Sync-Version: 1` and gets 426. Unsynced changes stay on the device with `shared/` keys. When the device updates, its migration renames its tables, moves its files and rewrites the queued keys, and sync resumes under `common-data/` (SYNC-088). |
| Release 2 (version 2)                                   | Release 1 (version 1)   | A device that updated first sees 1 on `/health` and stops, naming the cloud's side, until the cloud operator's update ends. Its local data already sits in the new layout, so nothing waits on the cloud.                                                                                                                                                                                               |
| Before release 1 (no header)                            | Release 2               | The missing header counts as 1, so the cloud answers 426, which that build shows as a raw error (non-goal).                                                                                                                                                                                                                                                                                             |
| A page of an offline-ready app loaded before the update | Its server on version 2 | The page's sync gets 426 and the app offers "Reload" (SYNC-085, per app; STA-345 for the browser apps). After the reload, the offline copy runs `0002_common_data` with `objects: "none"`.                                                                                                                                                                                                              |

A device of release 1 thus never writes a `shared/` key into a release-2 cloud: the gate refuses it before the broker reads the request. Photos mobile must ship release 1's banner (PR A-apps) before release 2 goes live, or phones show raw errors instead of "Update required"; starkeep-apps origin/main at 816fe89 holds no PR A-apps change yet (section "Collisions").

### C12. Names in code

- A module of stored names replaces literals where a name crosses packages: `COMMON_DATA_KEY_PREFIX = "common-data/"` and `COMMON_DATA_URL_PREFIX = "/common-data/"` in `packages/protocol-primitives/src/storage/object-keys.ts`, and the cloud and SQLite table names in `packages/protocol-primitives/src/storage/stored-names.ts`. Alternatives: edit each literal in place, as PR B did; a module. The module wins, because PR D, STA-351 and later migrations change names again, and a guard (C14) can then allow old names only in migration files. Migration files spell their names as literals, because a released migration never changes.
- Every site the key audit lists changes: `api-handler.ts` (about ten `startsWith("shared/")` checks and the presign refusal), `public-shares.ts`, `object-keys.ts`, `library-owner.ts`, `temp-policies.ts`, `iam.ts`, `cloud-data-server-program.ts` (the bucket policy, the CloudFront behaviour, the S3 event `filterPrefix`, the inventory filter), `edge-functions.ts`, both boundaries, `iam-permission-tests/src/contexts.ts`, the local data server, `sync-supervisor.ts`, and the scripts `clear-user-cloud-data.ts`, `cutover-clear-cloud.ts`, `cutover-local-library.ts`, `recreate-dsql-metadata-tables.ts`, `reship-stranded-metadata.ts`, `debug-dsql-inspect.ts` and `scripts/upgrade-app.sh`.
- The CloudFront function becomes `<prefix>-common-data-file-path` on `common-data/*`, and the cache policy `<prefix>-common-data-files-cache`. Pulumi replaces both in the redeploy. The signing key and key group keep their resources, so no other signed URL changes. The public path becomes `/common-data/<userId>/<category>/<hash>`; `/shared/…` answers an error with no redirect (decision 4, SHARED-216).

### C13. A new store runs breaking migrations without a question

A database that the run creates from nothing runs `0002_common_data` and `0003_app_data` without `allowBreaking`. The run records `cleanup/<id>` for each breaking migration before the first migration, so a replay after a transient conflict still recognises the new database (decision entry of step 4). Today's runner refuses any pending breaking migration without `allowBreaking`, which would break every cold install after release 2 (`migrateCloudDatabase`, "created" outcome). The SQLite runner already runs every migration on a new store. A new cluster beside a kept bucket with old `shared/` objects starts empty, and the cleanup refuses to touch those objects (corner condition 9).

### C14. A guard against old stored names

A unit test in `packages/protocol-primitives/__tests__/stored-names-guard.test.ts` reads the tree with `git grep` and fails on `shared.<table>`, `shared_<table>`, `idx_shared_`, `uq_shared_` and `shared/` keys outside an allow list: the migration folders, the baseline DDL (`applyBaselineDdl` on both sides), the movers' old-prefix constant, bootstrap phase one, and the old-layout fixtures of the migration tests. Alternatives: a one-off grep at review; a standing test. The standing test wins, because STA-351 and STA-359 merge around PR C and would otherwise bring old names back unseen (decision entry).

## PR D: one schema for app tables (R51 to R57)

The design of `plan.md`, section "One schema for app tables (STA-296)", stands. This plan settles its open details.

### D1. Names

`cloudAppTableName(appId, table)` in `packages/protocol-primitives` returns `<appId with hyphens as underscores>__<table>`, and `cloudAppTable(appId, table)` returns `app_data."<name>"`. Every site that builds `app_<appId>` today uses it: `dsql-ddl.ts` (three), `storage-aurora-dsql`'s `appSchemaName` and `byte-coverage.ts`, `app-syncable/apply.ts` (four), `owner-scope.ts`'s `isOwnedTable`, `node-watermarks.ts`'s `sourceOf`, and the scripts `debug-dsql-app-schema.ts` and `debug-dsql-inspect.ts`. No code parses a name back into an app and a table, because an app ID with `--` makes the split ambiguous: `isOwnedTable("app_data", …)` is true for every table, and `sourceOf` tells the platform's own per-app tables by their suffix (`__` + `_starkeep_byte_coverage` or `_starkeep_node_watermarks`).

### D2. Grants

The installer grants the app's role `USAGE` on `app_data` and its privileges table by table. The schema and every table belong to `admin`; no app role holds `CREATE` on `app_data`, and no default privileges in `app_data` name an app role. Drive's byte-coverage table keeps `SELECT` for `PUBLIC`.

### D3. The migration `0003_app_data`

1. When `app_data` does not exist and the database holds 10 schemas, the migration renames one app schema to `app_data`, gives it to `admin`, removes that app role's schema privileges and default privileges in it (`ALTER DEFAULT PRIVILEGES IN SCHEMA app_data REVOKE ALL ON TABLES FROM <role>`, `REVOKE ALL ON SCHEMA app_data FROM <role>`, then `GRANT USAGE`), and renames its tables to their new names. Otherwise it creates `app_data` owned by `admin`.
2. For each other `app_<id>` schema, installed or kept (from `platform.retained_app_data` and `platform.app_syncable_namespaces`), each table takes `RENAME TO <id>__<table>` and `SET SCHEMA app_data`, then the emptied schema is dropped.
3. A table already in `app_data` is skipped, so a run that stopped resumes.

The revoke in step 1 keeps D2's invariant on the renamed schema. Assumption A2 covers it, and an integration test checks that a table created after the migration grants nothing to the first app's role.

### D4. Install, uninstall, delete-data

- Install counts the database's tables and refuses before any change when the app's tables would pass 1,000, when a name would pass 63 bytes, or when a name matches another app's table (R54, APP-DATA-163).
- Uninstall keeps the app's tables (R55).
- Delete-data drops the tables `platform.retained_app_data` lists plus the platform's per-app tables, then the role (`runAppDataDeleteDdl`), and drops no schema.

### D5. Docs

`docs/system-design.md` and `docs/data-roles-and-permissions.md` describe `app_data.<app>__<table>`, confinement by table grants, and the schema budget (5 fixed, 5 spare). The install section's step 3 drops `CREATE SCHEMA … AUTHORIZATION` and the `GRANT "<app-pg-role>" TO admin` subtlety, which only `AUTHORIZATION` needed.

## Modules touched

### PR C

- `packages/storage-adapter`: step kinds, `ObjectMover`, `stored-names.ts`, migration types.
- `packages/protocol-primitives`: the key prefix, `SYNC_PROTOCOL_VERSION` 2, the stored-names guard test.
- `packages/storage-sqlite`: `0002_common_data`, `renameIndex`, `moveObjects`, `libraryKeyColumns`, every `shared_` name, `query-builder.ts`, `adapter.ts`.
- `packages/sync-engine`: the digest scope's value, upload queue key columns, `types.ts`, `round-cut.ts`.
- `packages/storage-aurora-dsql`: every `shared.` name.
- `packages/storage-s3`: a `copyObject` and `abortUploads` pair for the mover.
- `packages/admin-installer`: `0002_common_data` and the catalog, the runner's new kinds and the new-database rule, `dsql-ddl.ts`, `registry.ts`, `temp-policies.ts`, `iam.ts`, `builtin-installs.ts` (re-assume Manager), the four new operations, the cloud data server program, the edge function, the local registry, the scripts.
- `packages/admin-installer/builtin-apps/cloud-data-server`: `api-handler.ts`, `public-shares.ts`, `access-enforcer.ts`, `browser-keys.ts`, `job-manifest.ts`, `dispatcher-handler.ts`.
- `packages/aws-bootstrap`: phases, the output, the parameter, three boundaries.
- `packages/operator`: the required bootstrap version and its read, `cloud-registry.ts`.
- `packages/cli`: `platform.ts`, `cloud-database.ts`, `update.ts` (`--cleanup`), `backup.ts` reuse.
- `packages/common-data-api`, `packages/app-client` (`objects: "none"`), `packages/sdk`, `packages/admin-manifest`, `packages/iam-permission-tests`, `packages/testkit`.
- `apps/local-data-server` (`server.ts`, `library-binding.ts`, `sync-supervisor.ts`, the mover), `apps/admin-web` (the copy that names the old path, if any), `apps/drive` (`drive-client.ts`).
- `e2e`, `e2e-aws` (the release-2 upgrade journey), `docs/`, `CLAUDE.md` if it names a stored name, `scenarios/`.

### PR D

`packages/protocol-primitives` (`cloudAppTableName`), `packages/admin-installer` (`dsql-ddl.ts`, `0003_app_data`, the install capacity check, `cloud-app-data.ts`, `delete-app-data.ts`, the scripts), `packages/storage-aurora-dsql` (`apply.ts`, `byte-coverage.ts`, `owner-scope.ts`, `node-watermarks.ts`), the cloud data server where it names app tables, `docs/`, `scenarios/app-data.md`, `scenarios/data-upgrades.md`.

### PR C-apps (starkeep-apps)

`photos-mobile`: the platform's mover passed to the runner, `library-binding.ts:58` through `commonDataObjectPrefix`, `photos-mobile/0001` (keys in `MEDIA_ALIAS_TABLE` and `MOTION_INDEX_TABLE`, and the multipart sessions file's `shared/` entries dropped), the test fixtures (39 test files name the old names), `ui/LibraryViewer.tsx`'s comment. `photos`: the maintenance scripts `renormalize-video-capture-times.ts` and `reread-exif-capture-times.ts` (`shared_records`) and the comment in `src/vision/sidecars.ts`. Other app repositories run the same search in their own change (R49).

## Test plan

### What the cloud run of PR D must check

PGlite stands in for Aurora DSQL in every test of `0003_app_data`. The upgrade journey from release 1 (`e2e-aws/src/common-data-upgrade.test.ts`) must show the points below on the real database:

- Both migrations run in one window, and the output names both and ends at `0003_app_data`.
- `ALTER TABLE … RENAME TO`, `SET SCHEMA` by `admin` out of a schema that an app's role owns, and `RENAME CONSTRAINT` work, with names that hold a `$`.
- `relacl::text` and `indkey::text` read as PGlite prints them, for `admin` and for the installer's role. The install's check and the CLI's check before the question depend on them.
- Every app's rows are under `app_data`, no `app_<id>` schema remains, and each table's grants name its own app alone.
- An app's role is refused another app's table, and can write its own, through its real IAM role.
- An install over moved tables adds no index, and a reinstall finds kept rows.
- Delete-data drops the app's tables and its role, although `admin` is no longer a member of that role.
- Drive still reads and writes its bytes watermark, and every other app reads it.

Reviewer A completed the list on 2026-12-12 with the statements that PGlite accepts and neither a probe nor AWS's documentation shows for Aurora DSQL:

- `admin` renames a table, builds an index and drops one in a schema that an app's role owns. Postgres asks for `CREATE` on that schema, which `admin` has only as a member of the role. The role of an uninstalled app with kept data counts too.
- `DROP SCHEMA … CASCADE` takes the schema's default privileges with it, so `pg_default_acl` is empty afterwards.
- `pg_namespace.nspowner` of `app_data` is `admin`, and the installer's role reads `pg_roles`, `pg_class` and `pg_namespace` for schemas that it may not use.
- `REVOKE ALL ON SCHEMA` and `DROP ROLE` work for a role from release 1, of which `admin` is still a member, and for a role from this release.
- The count of tables leaves out every schema of Aurora DSQL's own, beside `sys`.
- A name that starts with a digit works in quotes, such as `app_data."2do__tasks"`.
- Two apps whose old index names are equal need `CREATE INDEX ASYNC`, `indisvalid` and `DROP INDEX` inside the move. No journey builds such a pair.

Two suites check the points since 2026-12-12 (`impl-295d`, finding 7 of `review-d-1.md`). The full-database suite passed on Aurora DSQL on 2026-12-12, 7/0/0 on 3f231189 (`sktest95`). The upgrade journey passed on 2026-12-12, 23/0/0 on 2f202d21, whose code equals 58f733bb. Section "What stays open after both runs" lists the rest.

- The upgrade journey shows the whole first list. Its new steps connect as an app's role through the real IAM role, install over moved tables, and reinstall over kept rows. The journey also shows the default privileges, the owner of `app_data`, the installer's catalog reads, the count of tables, and the deletion of a role from release 1.
- The suite `e2e-aws/src/full-database.test.ts` shows the two points that need a cloud of their own: the 54000 and the way through `platform`, and a cloud that took `0002_common_data` alone. Two made-up apps in that cloud, `2do` and `2do-list`, show names that start with a digit and a pair with equal index names.

Both suites also stop an update on purpose, as `handoff/7.md` asks:

- The journey stops the command once the flag is set and before the backup starts. It checks the 503 and that no file moved. The next update takes the hold over one millisecond later, takes the backup, and finishes both upgrades.
- The full-database suite kills the detached install while tables move. It checks the 503, the unfinished ledger row, and that a table or an app's schema is still on its way. The next update takes the hold over, asks nothing, takes no second backup, and finishes. Every row is then in `app_data`, and the hold is empty.

No step covers three points:

- No step uninstalls an app before the upgrade on purpose. The stack of the full-database run held one anyway: Probe was uninstalled, and the move took its five tables with their rows. Its role kept its rights on them.
- No step deletes the data of an app that this release installed first. Tier 3 standard covers the point, because its journey runs delete-data on a fresh install.
- No step compares the text of `relacl` and `indkey` with PGlite's. The shipper compared both by hand after the full-database suite, and two texts differ. DSQL's `indkey` of a primary key lists every column of the table, and PGlite's the key columns alone. DSQL prints all rights as `arwdDxt`, and PGlite as `arwdDxtm`. Both reads of `indkey` (`createMissingIndexes` and `renameIndex`) take only the first `indnkeyatts` columns, and the read of `relacl` looks for the right to insert alone.

#### What stays open after both runs

- Both runs met no table that returned during the move. The check's catalog read ran on Aurora DSQL for each table, and its `SELECT EXISTS` and its messages (MIGRATE-037) ran on PGlite alone.
- The journey's last step deletes the data of an app that release 1 installed first. Tier 3 covers an app that this release installed first.
- The refusals before the move (MIGRATE-035) and before an install without room (APP-DATA-163) have not run on Aurora DSQL. The facts that they read matched between `admin` and the installer's role on Aurora DSQL.

#### How the shipper runs them

1. Wait until PR C's run on `sktest95` ended and its agent released the stack. The stack must be up, on PR C's head.
2. In PR D's worktree, build once (`pnpm turbo run build`), and run the full-database suite first, because it needs a cloud without `0003_app_data`:

   ```bash
   STARKEEP_AWS_TESTS=1 STARKEEP_AWS_FULL_DATABASE=1 STARKEEP_AWS_TEARDOWN=none \
   STARKEEP_AWS_STACK_PREFIX=sktest95 pnpm scenario-marks aws -- src/full-database.test.ts
   ```

3. When a step fails, find the cause and run the same command again. It continues. Two steps may fail without a defect: the last one, and the stop, when the move ended before the suite saw a table on its way (`e2e-aws/README.md`, section "The upgrade of a full database").
4. Tear `sktest95` down, put it on release 1 again, and run the upgrade journey from PR D's worktree (`e2e-aws/README.md`, section "The upgrade from release 1"). Then run tier 3.

### Scenario tests

| Scenario                       | Tier                                                                                    | Test                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------ | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MIGRATE-023                    | tier 3 standard on sktest95                                                             | The release-2 upgrade journey: sktest95 runs release 1's layout with data (PR B's f0ab2636); the journey updates it with this branch and checks that Photos on the computer, Photos mobile's flow on the emulator (when PR C-apps is linked) and Drive in the cloud list every record and fetch its original. Integration in core: a two-node fake cloud upgrade in `apps/local-data-server/__tests__/integration/`. |
| MIGRATE-024                    | integration                                                                             | The local data server starts on a release-1 `data.db` and object folder, and the test finds `objects/common-data/`, no `objects/shared/`, and `data.db.before-0002_common_data`.                                                                                                                                                                                                                                     |
| MIGRATE-025                    | integration (PGlite) and tier 3                                                         | `0003_app_data` on a database with two installed apps and one kept; reads through `/app-data/db/<table>` and a reinstall.                                                                                                                                                                                                                                                                                            |
| MIGRATE-026                    | integration (PGlite, which has no schema limit, so the test forces the at-limit branch) | The branch renames one app schema and drops the rest; the revoke leaves the first role nothing on a later table.                                                                                                                                                                                                                                                                                                     |
| MIGRATE-030 (new)              | unit (CLI)                                                                              | A cold install after release 2 creates the database at `0003_app_data` with no question.                                                                                                                                                                                                                                                                                                                             |
| SYNC-087                       | tier 3 standard                                                                         | An upload in progress at the flag is aborted; the device's retry after its update lands under `common-data/`. Unit: `move-objects` aborts and reports the count.                                                                                                                                                                                                                                                     |
| SYNC-088                       | integration                                                                             | A release-1 device store with queued uploads updates after the cloud and syncs them under `common-data/`.                                                                                                                                                                                                                                                                                                            |
| SYNC-089 (new)                 | integration with the S3 stand-in                                                        | A presigned upload that lands under `shared/` after the first copy appears under `common-data/` after the catch-up copy.                                                                                                                                                                                                                                                                                             |
| CLOUD-SETUP-220, 221, 222, 223 | unit (CLI with the stand-in database and stand-in operations) and tier 3                | The survey's lines, the refusal for archived files, the copy with its class and the kept originals, the abort line.                                                                                                                                                                                                                                                                                                  |
| CLOUD-SETUP-224, 225           | unit and tier 3 extended                                                                | The cleanup's lines, the refusal before the move, the empty `shared/`.                                                                                                                                                                                                                                                                                                                                               |
| CLOUD-SETUP-226, 227           | unit (`packages/cli`, `packages/aws-bootstrap`) and tier 3 extended                     | The phase rule and the change sets.                                                                                                                                                                                                                                                                                                                                                                                  |
| CLOUD-SETUP-229, 250, 251, 252 | unit (CLI)                                                                              | `BUSY`, a failed backup, the backup line, the question when backups are off; tier 3 standard covers 250.                                                                                                                                                                                                                                                                                                             |
| CLOUD-SETUP-231 (new)          | unit (CLI)                                                                              | A cloud without a vault gets its backups set up before the pre-upgrade backup.                                                                                                                                                                                                                                                                                                                                       |
| CLOUD-SETUP-232 (new)          | unit (operator)                                                                         | The bootstrap version comes from the parameter that another admin's update set.                                                                                                                                                                                                                                                                                                                                      |
| CLOUD-SETUP-214                | unit                                                                                    | Gains a `# Test:` line for the check after a breaking upgrade in the new layout (finding H).                                                                                                                                                                                                                                                                                                                         |
| SHARED-215, 216, 217           | tier 3 standard                                                                         | File URLs under `/common-data/`, an old `/shared/` link fails, an old public link still works.                                                                                                                                                                                                                                                                                                                       |
| SHARED-218 (new)               | tier 3 standard; unit for `refresh-app-roles`                                           | An app in the cloud saves a photo right after the move (each app's role reaches the new prefix).                                                                                                                                                                                                                                                                                                                     |
| APP-DATA-161                   | integration (PGlite)                                                                    | Eleven apps install with their own tables. Tier 3 covers fewer apps.                                                                                                                                                                                                                                                                                                                                                 |
| APP-DATA-162                   | integration (PGlite with table grants) and `iam-permission-tests`                       | A Drive-signed request for another app's table fails.                                                                                                                                                                                                                                                                                                                                                                |
| APP-DATA-163                   | unit                                                                                    | The install refusal and its message.                                                                                                                                                                                                                                                                                                                                                                                 |
| CLOUD-RUN-080                  | existing test, new path                                                                 | The link path follows `/common-data/`.                                                                                                                                                                                                                                                                                                                                                                               |

### Further tests

- Unit, runners: each new step kind on both runners, including its idempotence after a stop at every step; `OBJECTS_NOT_MOVED` on both runners; the new-database rule; `cleanup/` rows ignored by `compareLedger` and by the `--to` guard; `renameSchema` refusing when both schemas exist.
- Unit, the SQLite migration on a release-1 fixture: every table and index renamed, every key column rewritten (upload queue included), the row counts equal, a crash between the move and the transaction resuming.
- Unit, the cloud migration against PGlite (`pg-cloud-schema.ts`): the schema renamed, the platform tables moved, every grant of the release-1 baseline still present on its moved table (R38 amended), keys rewritten in batches.
- Unit, the mover: storage class and tags passed, objects above 5 GiB through `UploadPartCopy` with 16 MiB parts, twins skipped, the abort, session renewal.
- Unit, IAM: `policies.test.ts` sizes with the new temporary policy at the longest prefix; `check-temp-vs-boundary.ts` shows every temporary verb under the foundational boundary; both phases of each boundary.
- Unit, the cloud data server: `startsWith` checks, the presign refusal text, the edge function's rewrite of `/common-data/<userId>/<category>/<hash>`, the dispatcher skipping its tick while the flag is set.
- Unit, the stored-names guard (C14).
- Integration, `iam-permission-tests`: a per-app session reaches `common-data/<own user>/` and not another user's; under phase two it no longer reaches `shared/`.
- Integration, PR D: owner scope and watermark raises for `app_data` tables; delete-data leaves no table and no schema.
- The exchange-round model: `./check-all.sh` in `specs/exchange-round`, because the digest scope's value changes.

### Tiers before the PRs are ready

Tier 1, unit, browser, integration, tier 2 and the exchange-round model on both heads. Tier 3 standard on sktest95 runs the release-2 upgrade from release 1's layout with data; it is the release's main evidence. Tier 3 extended on sktest runs a cold install of release 2, the lifecycle, the cleanup, the phase-two bootstrap update and the teardown. Both run on PR D's head when the PRs stack (section "One PR or two"). An upgrade run that must repeat needs sktest95 back on release 1's layout: tear it down and install it from a worktree at main's merge base with `STARKEEP_AWS_TEARDOWN=none` first (contingency K6). No test touches the live deployment; its dry run is the operator's step after merge (section "Assumptions").

## Removed or narrowed behaviour

- Every test and scenario that asserts an old stored name, key or path changes by the update rule in `pipeline/sta-295/release-2-inventory.md`, which lists all 141 test files with their counts per kind and the six scenarios with their updates.
- The public path `/shared/…` stops working (decision 4); SHARED-216 states it, and no existing scenario asserts that the old path works except CLOUD-RUN-080, whose path changes.
- CLOUD-SETUP-224's first line loses "and the old database tables" (C9).
- R27's window narrows to HTTP routes in its wording; the behaviour of release 1 does not change (C8).
- MIGRATE-028 leaves PR C, because no release-2 migration drops changes (C4); R58's third promise stays, tested by PR A's test-only migrations.
- PR D removes confinement by schema: APP-DATA-004's note changes, and every test of `dsql-ddl.ts` that asserts `CREATE SCHEMA app_<id>` or `ALTER DEFAULT PRIVILEGES IN SCHEMA app_<id>` asserts the table grants instead.

None of these needs an owner question: each follows an owner decision (4, 7, 8) or keeps what a member observes.

## Steps

Each step is one commit that passes CI alone. PR C:

- C-0. Move the PR C scenarios from `scenarios-later.md` into the scenario files in the v3 format, after core #285 merges, with the new scenarios of this plan; run the checker with the feature-questions flags.
- C-1. Done on 2026-12-11, before C-0: the probe of A1 and A2 on a throwaway DSQL cluster (section "Probes").
- C-2. Step kinds, `ObjectMover`, `OBJECTS_NOT_MOVED`, `cleanup/` filtering in the `--to` guard, the new-database rule, with unit tests on both runners.
- C-3. `stored-names.ts` and the key-prefix constants with today's values; every site reads them. No stored name changes yet.
- C-4. The local migration `0002_common_data`, the computer's mover, `libraryKeyColumns` with the upload queue, `objects: "none"` in app-client; the SQLite names switch to the new values in the same commit.
- C-5. The cloud migration `0002_common_data` and the catalog; the DSQL names switch.
- C-6. The key prefix switches: protocol-primitives, the cloud data server, the local data server, sync-engine, storage packages, the edge function and the CloudFront names.
- C-7. IAM: `temp-policies.ts`, `iam.ts`, `temp-move-objects-cloud-data-server`, the bootstrap phases, the output, the parameter, the boundaries, `REQUIRED_BOOTSTRAP_VERSION` 1, `iam-permission-tests`.
- C-8. The four operations and their S3 helpers in `storage-s3`.
- C-9. The update's release-2 flow in `platform.ts` and `cloud-database.ts`, the backups handling, the check after the upgrade, re-assuming Manager.
- C-10. `starkeep update --cleanup` and the bootstrap phase rule in `updateBootstrap`.
- C-11. `SYNC_PROTOCOL_VERSION` 2 and the digest scope's value; the exchange-round model.
- C-12. The dispatcher's tick skip (C8).
- C-13. The stored-names guard (C14) and the scripts. The step deletes `cutover-clear-cloud.ts` and `recreate-dsql-metadata-tables.ts` (coordinator, 2026-12-11).
- C-14. The test inventory's updates that the earlier commits did not already make, so every test names the new layout.
- C-15. The release-2 upgrade journey in `e2e-aws`.
- C-16. Docs: `docs/system-design.md`, `docs/data-roles-and-permissions.md` (the new temporary policy, the boundary verbs, the refresh), `docs/reachability-review-requirement.md`'s rows, `docs/restoring-a-backup.md` if it names `shared`; the reachability pass of R50 recorded in the PR body.
- C-17. Changesets: `protocol-primitives`, `storage-adapter`, `storage-sqlite`, `sync-engine`, `common-data-api`, `app-client`, `sdk` take a major bump where an export's value changes for consumers (the key prefix, the sync version); the rest minor.

Commits C-3 to C-6 keep the build green because C-3 moves every site to the constants before any value changes.

PR D, stacked on PR C:

- D-0. Move the PR D scenarios into `scenarios/app-data.md` and `scenarios/data-upgrades.md` in v3 format.
- D-1. `cloudAppTableName` and `cloudAppTable`, with every site switched; the per-app DDL grants by table.
- D-2. `0003_app_data` with both branches and the revoke.
- D-3. Install capacity check and refusals; delete-data.
- D-4. Owner scope and watermarks for `app_data`.
- D-5. Tests from the inventory's `app_<id>` column; docs; changesets.

PR C-apps (starkeep-apps, after core's release 2 is on npm, stacked on PR A-apps):

- A-1. Photos mobile passes its mover to the runner and registers `photos-mobile/0001`.
- A-2. `library-binding.ts:58` through `commonDataObjectPrefix`; the session file's old entries dropped.
- A-3. The `photos` maintenance scripts and comments; the 39 test files; the scenarios in `scenarios/photos-mobile-sync.md` (motion photos still play, media aliases still resolve after the update).

## Invariants

The project keeps no `<system constraints>` document yet; the invariants below come from `skill-profiles/development-process.md` (section "Design rules") and `docs/data-roles-and-permissions.md`.

- A member never loses a file or a record in the upgrade. The copy keeps originals until the cleanup, the cleanup copies late arrivals first, the backup runs before the first changed row, and every step resumes.
- An app reaches only its own rows and its granted files. PR C keeps the per-user and per-category prefixes in every policy; PR D replaces confinement by schema with table grants, and D3's revoke keeps no app role with `CREATE` or default privileges in `app_data`.
- Install-time power stays bracketed. The new temporary policy is attached only around its operation and detached on every path, as the install's policies are.
- Every resource an install creates outside Pulumi state goes with each teardown path. The parameter belongs to the bootstrap stack; the operations create nothing that outlives them.
- `scripts/teardown-bootstrap.sh` changes in lockstep with the bootstrap's resources. Nothing outside CloudFormation is added, so the script stays.
- Releases change stored data only through ledger migrations (decision 10).

## Assumptions

- A1. DSQL keeps a schema's default privileges across `ALTER SCHEMA … RENAME`. Confirmed on 2026-12-11 by step C-1 (section "Probes").
- A2. DSQL accepts `ALTER DEFAULT PRIVILEGES IN SCHEMA app_data REVOKE ALL ON TABLES FROM <role>` after the rename, and the revoke stops grants on later tables. Confirmed on 2026-12-11 by step C-1 (section "Probes").
- A3. CopyObject keeps checksum, tags and class as the probe showed. Confirmed on 2026-12-11.
- A4. The S3 event notification filter on `common-data/` fires for the catch-up copy's objects. Code reading of the program's `filterPrefix`; tier 3 confirms through SYNC-089's cloud leg.
- A5. Manager may `PutRolePolicy` on every `-app-*` role under its boundary. Code reading of `manager-policy.ts` and `iam.ts`, which does it at every install.
- A6. The live deployment holds no archived object and no object above 5 GiB (owner's plan, read-only check of 2026-12-07). The operator's dry run after merge reruns the survey, which attaches and detaches a temporary policy on the live stack, so it waits for the operator's own direction ("Modify the live stack" is on the profile's "Never" list).

## Corner conditions

1. A run stops between the local file move and the transaction. Planned test (C-4): the next start finds the move done and the tables old, and finishes.
2. A device updates before the cloud, with queued uploads. Planned test (SYNC-088's integration and the C11 table).
3. An upload lands under `shared/` after the first copy. Planned test (SYNC-089).
4. The pre-upgrade backup is busy, fails, or is declined. Planned tests (CLOUD-SETUP-229, 251, 252).
5. The update stops after the flag. Planned test (CLOUD-SETUP-216 with the new steps; the resume skips the backup when one exists).
6. Manager's session expires during a long copy or migration. Planned test (session renewal in the mover and the install's detach).
7. Two admins: another computer updated the bootstrap. Planned test (CLOUD-SETUP-232).
8. A cloud at the 10-schema limit. Planned test (MIGRATE-026).
9. A new cluster beside a kept bucket that still holds `shared/` objects. The cluster's records are gone, so no key reaches those objects, and they can be the only copy of members' files. Planned test (C-8): the cleanup refuses because the new cluster's ledger holds `cleanup/0002_common_data`, and deletes nothing.
10. A bootstrap update would lower the phase. Planned test (C10's rule).
11. An app ID with `--`, or a long app ID. Planned test (APP-DATA-163's refusals).
12. A browser's offline copy of an app migrates with no files. Planned test (`objects: "none"` in app-client's browser suite).
13. A release-1 cloud from before the ledger meets release 2 in one update (R59). Planned test (CLOUD-SETUP-228's breaking leg, now real, in the CLI unit suite and tier 3 when sktest95 is reinstalled from before the ledger).

## Contingencies

- K1. Trigger: the cloud data server role's inline policies pass 10,240 characters with the new temporary policy. Action: create the move policy as a managed policy in the bootstrap stack and attach it with `AttachRolePolicy` around each operation, as STA-309's contingency C1 planned for backups.
- K2. Trigger: DSQL refuses `ALTER SCHEMA … RENAME` while the old code's connections hold the schema (an `OC001` that persists). Action: the runner's existing retry covers transient conflicts; a lasting one leaves the flag set and the next update resumes. If tier 3 shows it twice, the update waits for the old code's connections to close (Lambda idle timeout) before the migration.
- K3. Trigger: `UploadPartCopy` copies of objects above 5 GiB fail `durability.ts`'s composite check. Action: the mover refuses such objects in the survey, as archived ones, with their keys and the instruction to download and re-add them, and this becomes an owner question.
- K4. Trigger: A2 fails. Action: in the at-limit branch, create `app_data` after dropping the first emptied app schema instead of renaming one: move the first app's tables into `platform` temporarily, drop its schema, create `app_data`, move them on. Each move is a probed `SET SCHEMA`.
- K5. Trigger: the per-app policy refresh fails for one app (a deleted role). Action: skip an app whose role is missing, report it, and continue; an app with no role has no cloud surface to break.
- K6. Trigger: the upgrade journey on sktest95 must rerun after a fix. Action: tear sktest95 down with the preview rule, reinstall it from a worktree at the merge base, fill it, and rerun.

## Architecture questions

None goes to the owner. Each question below meets the rules of section "Architecture questions" of `development-process` for an implementation decision, and has a decision entry:

- The cleanup's ledger namespace (C1).
- A separate temporary policy on the cloud data server's role for the object work (C5), which changes IAM within the existing roles and boundaries; R44 already brings a bootstrap change, and R50's reachability pass covers it.
- The bootstrap version parameter (C10), an SSM parameter on a path Manager already reads.
- The per-app role refresh (C6).
- The stored-names module and guard (C12, C14).

## One PR or two

Recommendation: two stacked PRs. PR C (about 120 source files, the 141 test files of the inventory, docs and scenarios) merges first, and PR D (about 15 source files, about 20 test files, docs and two scenario files) stacks on it and merges right after. Neither merge is released alone; the owner releases after both.

- Review: PR C changes IAM, the edge, the update flow and three stores; PR D changes how the database confines apps. Each needs a reachability pass. Two reviews keep each reviewer's diff inside one security argument; one review of about 300 files would split attention between them.
- Risk: PR C alone is a valid release, so a defect found in PR D does not hold PR C's fixes, and a revert of PR D leaves a consistent main.
- Cost: the stack costs one rebase of PR D after PR C merges, which touches only files PR C renamed. Tier 3 runs once, on PR D's head, because the upgrade runs both migrations in one window and sktest95 holds release 1's layout only once.
- Against: one PR saves that rebase and one review cycle, and the owner prefers fewer PRs when slices cannot merge alone. PR C can merge alone, so the preference does not apply.

The coordinator decides.

## Collisions

- Core #285 (STA-356, scenario format v3) merges first. PR C's and PR D's first commits move the scenarios in the v3 format. Until then they stay in `scenarios-later.md` in today's format.
- STA-359 (tests only, stacked on #285) may add tests that name `shared.` tables or `shared/` keys. Whichever of STA-359 and PR C merges second updates the other's tests; the stored-names guard (C14) fails on any it misses.
- STA-351 (per-app entitlements) must assume:
  - its cloud table lives in `platform` (which exists since release 1 and grants `USAGE` to `PUBLIC`), as `platform.<name>`, created by an additive cloud migration `0004_<name>` after PR D's `0003_app_data`, with explicit table grants, because `platform` has no default privileges;
  - its code names `platform.app_registry` and `platform.access_grants` (PR C's names), so its step 4 starts after PR C merges or stacks on PR C;
  - its SQLite table, if any, is `platform_<name>`, from a local migration `0003_<name>`, because local `0002_common_data` is PR C's;
  - the ledger namespace `cleanup/` is PR C's;
  - its additive migration runs in any update without the flag, so it can ship in release 2 or later;
  - per-app grants on its table, if any, follow PR D's rule: by table, never by schema default.
- PR A-apps (starkeep-apps) carries release 1's phone ledger, gate and banner, and has no branch on origin at 816fe89. PR C-apps stacks on it. Release 2 should go live only after PR A-apps' release reaches phones (C11).
- STA-353 (push sync) waits for PR C and PR D (owner, 2026-12-11).

## Owner questions

None. F44 to F51 are answered, and the plan found no question that meets section "Owner questions" of `development-process`: each choice either follows an owner decision or changes nothing a person observes. `decisions.md` holds 14 entries of this step.
