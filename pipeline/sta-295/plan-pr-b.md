# STA-295 plan for PR B: the rename to common data

Planner: `plan-295b`, step 3, 2026-12-10. Branch `feat/sta-295-common-data-rename` from `origin/main` b0194a72, after PR A merged as core #282. Inputs: `requirements.md` (R32 to R37, section "Slices"), `plan.md` (sections "Outline: PR B, the rename in code and docs", "Outline: PR C, the breaking migration and the prefix move" and "Outline: PR D, one schema for every app's own tables"), `decisions.md`, and the owner's plan `starkeep-internal:plans/plan-common-data-rename-and-versioning-2026-12-07.md` (sections "Vocabulary", "Naming" and "Decisions").

## Problems

PR B solves these problems:

1. The term "shared data" collides with person-to-person sharing. A reader cannot tell whether "shared records" means the records every app reads or the records a person shared with a link.
2. The published package `@starkeep/shared-space-api` and its exports carry the old term into every consumer.
3. The scenario file `scenarios/shared-data.md` and its prose carry the old term, and 13 other scenario files link to the file.
4. User-visible copy says "shared records", "shared-data UI" and "records shared with other apps", although a person never shared anything.
5. A careless rename would change stored or deployed names, which only PR C may move, or would rename ordinary uses of "shared", such as the shared address.

## Inventory

The counts come from `git grep -niI shared` at b0194a72, without `pipeline/`, `pnpm-lock.yaml`, `CHANGELOG.md` files, `scenarios/test-states.json` and `scenarios/run-log.md`. A script sorted each line into the first category whose pattern matched, so a line that holds a stored name and a renamed identifier counts as stored. The counts are therefore approximate. In total, 4,379 lines in 584 files hold "shared"; the table covers 4,029 lines after the exclusions.

| Category                                                                                                     | Lines | Files | PR B                           |
| ------------------------------------------------------------------------------------------------------------ | ----: | ----: | ------------------------------ |
| Common-data sense: identifiers, comments, docs, test titles, scenario prose                                  | 1,764 |   351 | Renames                        |
| The package name `shared-space-api` and its API names                                                        |    32 |    14 | Renames (R33)                  |
| Stored: the DSQL schema `shared` (`shared.records`, `"shared".`)                                             |   536 |    85 | Stays (R35)                    |
| Stored: the `shared/` prefix, the `/shared/` path, `objects/shared`                                          |   533 |   178 | Stays (R35)                    |
| Stored: SQLite tables and indexes (`shared_records`, `idx_shared_…`)                                         |   249 |    57 | Stays (R35)                    |
| Stored: ledger IDs (`0002_rename_shared_tables` in test fixtures)                                            |     5 |     4 | Stays (R35)                    |
| Wire value: the digest scope `"shared"`                                                                      |     9 |     4 | Value stays                    |
| Deployed names: `shared-file-path`, `-shared-files-cache`, IAM Sids, key comments                            |    36 |    16 | Stays                          |
| Ordinary: the shared address, `HostMode`, `--shared-address`                                                 |   394 |    68 | Stays                          |
| Ordinary: shared infrastructure (API Gateway, `.pulumi/`, `AWS_SHARED_CREDENTIALS_FILE`, `vitest.shared.ts`) |    86 |    56 | Stays                          |
| Ordinary: person-to-person sharing, "shared by", "shared with" a link                                        |    80 |    49 | Stays                          |
| Ordinary: the manifest's `sharedResources`                                                                   |    15 |     5 | Stays                          |
| Scenario IDs `SHARED-nnn`                                                                                    |   290 |    16 | Stays (decision of 2026-12-07) |

The plan's term "user-share" appears nowhere in the tree, so the vocabulary's change from "user-share" to "share" needs no edit.

Files that hold at least one line in the common-data sense, by area (an estimate of the files PR B edits, before the package folder's move):

| Area                                                                                                                                        | Files to edit | Files with "shared" |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ------------: | ------------------: |
| `packages/admin-installer` (without the cloud data server)                                                                                  |            50 |                  75 |
| `packages/sync-engine`                                                                                                                      |            37 |                  53 |
| `packages/admin-installer/builtin-apps/cloud-data-server`                                                                                   |            26 |                  38 |
| `apps/local-data-server`                                                                                                                    |            25 |                  38 |
| `apps/admin-web`                                                                                                                            |            23 |                  31 |
| `packages/storage-aurora-dsql`                                                                                                              |            19 |                  24 |
| `packages/shared-space-api` (moves whole, 47 files)                                                                                         |            18 |                  27 |
| `packages/storage-adapter`                                                                                                                  |            17 |                  26 |
| `packages/app-client`                                                                                                                       |            15 |                  24 |
| `scenarios/`                                                                                                                                |            15 |                  16 |
| `packages/protocol-primitives`                                                                                                              |            14 |                  25 |
| `e2e-aws`                                                                                                                                   |            12 |                  13 |
| `packages/cli`                                                                                                                              |            11 |                  20 |
| `packages/storage-sqlite`                                                                                                                   |             9 |                  31 |
| `apps/drive`                                                                                                                                |             7 |                   8 |
| `example-app` (comments only)                                                                                                               |             6 |                   8 |
| `packages/aws-bootstrap` (comments only)                                                                                                    |             6 |                   9 |
| `packages/operator`                                                                                                                         |             6 |                   9 |
| Root files (`CLAUDE.md`, `README.md`, `SECURITY.md`, `eslint.config.js`)                                                                    |             5 |                   7 |
| `e2e`                                                                                                                                       |             5 |                   5 |
| `docs/`                                                                                                                                     |             3 |                   5 |
| Others (`admin-manifest`, `sdk`, `test-apps`, `iam-permission-tests`, `storage-s3`, `storage-fs`, `testkit`, `scripts`, `.github`, `specs`) |            19 |                  39 |
| Total                                                                                                                                       |     about 358 |                 584 |

The `.changeset/` folder holds four pending changesets of release 1 that mention the old term. PR B leaves them alone (section "Order and release").

## Design

### Vocabulary and spelling

PR B follows the owner's section "Vocabulary": "common data", "common records", "the common plane". Identifiers spell the full compound:

- A name for the whole set, a query over it or its plane uses `CommonData` / `commonData` / `COMMON_DATA`, such as `CommonDataQueryPlan` and `queryCommonData`.
- A name for one record, a record route or a record store uses `CommonRecord` / `commonRecord` / `COMMON_RECORD`, such as `CommonRecordRouteContext`.
- Files and folders use `common-data` or `common-records`, such as `packages/common-data-api/` and `src/common-records/routes.ts`.
- No new module, schema, folder, file, prefix or identifier is plain `common` (R34). The existing `example-app/common/` folder holds the example's data contract in the ordinary sense; PR B leaves the folder alone and creates nothing beside it.

### What stays, and why

- Stored names stay (R35). The DSQL schema `shared` and its table names, every SQLite table and index name (`shared_records`, `shared_app_registry`, `idx_shared_…`, `uq_shared_…`, `pk_shared_…`), the `shared/` object prefix, the local `objects/shared` folder, the `/shared/` public path, and the ledger IDs stay, in code, SQL text, Kysely table keys and test fixtures. PR C moves them in one breaking migration.
- Deployed names stay. The CloudFront function `<prefix>-shared-file-path` and its code, the cache policy `<prefix>-shared-files-cache`, the CloudFront public key and key group comments that `scripts/teardown-cloud-data-server.sh` matches, the IAM statement IDs `AllowCloudFrontSharedRead`, `AppS3SharedData`, `AppS3ListOwnAndShared`, `UserDataOwnerS3SharedData` and `UserDataOwnerS3ListOwnAndShared`, every Pulumi logical name, and every value line of the bootstrap template stay. A change to any of them changes a live stack, which PR B must not do. Full-line `#` comments in the bootstrap template may change, because `inlineTemplateBody` drops them and CloudFormation discards them.
- Wire values stay. The digest scope `"shared"` travels in `SyncExchangeResponse.digestScopes`; a new value would need a sync version bump, which belongs to PR C's release 2.
- Ordinary uses stay (R32): the shared address (`address: "shared"`, `HostMode`, `--shared-address`, `SHARED_ADDRESS_*`), the shared API Gateway and other shared infrastructure, the manifest's `sharedResources`, `SHARED_SETTINGS` in `packages/admin-installer/src/app-sign-in-clients.ts` (settings every sign-in client shares), "shared by" and "shared with" a link, `AWS_SHARED_CREDENTIALS_FILE`, `SharedArrayBuffer` and `vitest.shared.ts`.
- History stays. `CHANGELOG.md` files, `pipeline/` folders, `scenarios/run-log.md` and the pending release-1 changesets record past or already-written releases.

### Names bound to stored names

Some identifiers hold or name a stored name. PR B keeps every value and decides each name by what the name refers to:

- An identifier that means the concept is renamed, and its value keeps the stored name. PR C then changes the value only. Examples: `sharedObjectPrefix(userId)` becomes `commonDataObjectPrefix(userId)` and still returns `shared/<userId>/`; `SHARED_DIGEST_SCOPE` becomes `COMMON_DATA_DIGEST_SCOPE` and still holds `"shared"`; `OWNED_SHARED_TABLES` in `packages/storage-aurora-dsql/src/owner-scope.ts` becomes `OWNED_COMMON_DATA_TABLES`, because every table in it holds common data after PR C too.
- An identifier bound one to one to a stored table or a deployed resource keeps its spelling, so PR C renames the thing and its name in one edit. Examples: `sharedRecordsIndexes` and `sharedRecordLabelsIndexes` (the index lists of the `shared_records` and `shared_record_labels` tables), the Pulumi variables `sharedFilePath`, `sharedFilePathFunctionCode` and `sharedFilesCachePolicy`, and `SHARED_PATH_FN_NAME` in the teardown script.
- The functions that create the whole cloud schema, `initializeSharedSchema` and `applySharedSchema` in `packages/admin-installer/src/dsql-schema-init.ts` and the PGlite helper `createSharedSchema` in `packages/storage-aurora-dsql/__tests__/pg-shared-schema.ts`, become `initializeCloudSchema`, `applyCloudSchema` and `createCloudSchema` (file `pg-cloud-schema.ts`). They create four schemas and the platform tables, so a common-data name would mislead, and PR C splits the `shared` schema anyway.
- A comment next to a renamed identifier whose value holds a stored name says so in one line, such as "The stored prefix is still `shared/`." The comment names no PR.

### Identifier map

The map lists the published and widely used names. Every other name follows the rules above.

| Old                                                                                                                                                                   | New                                                                                                                                                            | Where                                                                          |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `@starkeep/shared-space-api`                                                                                                                                          | `@starkeep/common-data-api`                                                                                                                                    | package                                                                        |
| `packages/shared-space-api/`                                                                                                                                          | `packages/common-data-api/`                                                                                                                                    | folder                                                                         |
| `createSharedSpaceApi`, `SharedSpaceApi`, `SharedSpaceApiOptions`                                                                                                     | `createCommonDataApi`, `CommonDataApi`, `CommonDataApiOptions`                                                                                                 | common-data-api (R33)                                                          |
| `SharedQueryPlan`                                                                                                                                                     | `CommonDataQueryPlan`                                                                                                                                          | common-data-api (R33)                                                          |
| `src/shared-space-api.ts`, `src/query/shared-plan.ts`, `src/shared-records/`                                                                                          | `src/common-data-api.ts`, `src/query/common-data-plan.ts`, `src/common-records/`                                                                               | common-data-api                                                                |
| `answerSharedRecordRoute`, `SharedRecordRouteContext`, `SharedRecordAnswer`, `SharedRecordFiles`, `SharedRecordRequest`, `SharedRecordStore`                          | `answerCommonRecordRoute`, `CommonRecordRouteContext`, `CommonRecordAnswer`, `CommonRecordFiles`, `CommonRecordRequest`, `CommonRecordStore`                   | common-data-api                                                                |
| `DatabaseAdapter.queryShared`                                                                                                                                         | `DatabaseAdapter.queryCommonData`                                                                                                                              | storage-adapter, both storage packages, the mock                               |
| `SharedQueryTarget`, `SharedQueryDialect`                                                                                                                             | `CommonDataQueryTarget`, `CommonDataQueryDialect`                                                                                                              | storage-adapter                                                                |
| `sharedQuerySchema`, `sharedQueryTableName`, `sharedQueryExcludesSoftDeleted`, `sharedQueryDiscriminant`                                                              | `commonDataQuerySchema`, `commonDataQueryTableName`, `commonDataQueryExcludesSoftDeleted`, `commonDataQueryDiscriminant`                                       | storage-adapter                                                                |
| `src/database/shared-query-schemas.ts`                                                                                                                                | `src/database/common-data-query-schemas.ts`                                                                                                                    | storage-adapter                                                                |
| `SHARED_RECORD_COLUMNS`, `SHARED_RECORD_PROJECTION_ONLY`, `SHARED_RECORD_ORDER_ONLY`                                                                                  | `COMMON_RECORD_COLUMNS`, `COMMON_RECORD_PROJECTION_ONLY`, `COMMON_RECORD_ORDER_ONLY`                                                                           | storage-adapter                                                                |
| `sharedObjectPrefix`, `categoryFromSharedObjectKey`                                                                                                                   | `commonDataObjectPrefix`, `categoryFromCommonDataObjectKey`                                                                                                    | protocol-primitives                                                            |
| `syncSharedRecords` (option)                                                                                                                                          | `syncCommonRecords`                                                                                                                                            | sync-engine                                                                    |
| `SHARED_DIGEST_SCOPE`                                                                                                                                                 | `COMMON_DATA_DIGEST_SCOPE` (value `"shared"`)                                                                                                                  | sync-engine                                                                    |
| `pushSharedBlob`, `fetchSharedBlob`                                                                                                                                   | `pushCommonDataBlob`, `fetchCommonDataBlob`                                                                                                                    | sync-engine, local data server                                                 |
| `readSharedWatermarks`                                                                                                                                                | `readCommonDataWatermarks`                                                                                                                                     | storage-aurora-dsql                                                            |
| `OWNED_SHARED_TABLES`                                                                                                                                                 | `OWNED_COMMON_DATA_TABLES`                                                                                                                                     | storage-aurora-dsql, `packages/admin-installer/scripts/cutover-clear-cloud.ts` |
| the browser node's `shared` property, `sharedRecordContext`, `answerShared`                                                                                           | `commonRecords`, `commonRecordContext`, `answerCommonRecords`                                                                                                  | app-client, local data server                                                  |
| `signSharedCloudFrontUrl`, `signSharedKeyUrl`                                                                                                                         | `signCommonDataCloudFrontUrl`, `signCommonDataKeyUrl`                                                                                                          | cloud data server                                                              |
| `runSharedQuery`, `collectSharedRecords`, `checkOwnedSharedKey`                                                                                                       | `runCommonDataQuery`, `collectCommonRecords`, `checkOwnedCommonDataKey`                                                                                        | local data server, testkit, cloud data server                                  |
| `initializeSharedSchema`, `applySharedSchema`, `createSharedSchema`                                                                                                   | `initializeCloudSchema`, `applyCloudSchema`, `createCloudSchema`                                                                                               | admin-installer, storage-aurora-dsql tests                                     |
| test files `shared-query.test.ts`, `mock-shared-query.test.ts`, `shared-record-routes.test.ts`, `shared-space-api.test.ts`                                            | `common-data-query.test.ts`, `mock-common-data-query.test.ts`, `common-record-routes.test.ts`, `common-data-api.test.ts`                                       | local data server, storage-adapter, common-data-api                            |
| `shared-records-original-dates.test.ts` (title names the stored table `shared_records`)                                                                               | `common-records-original-dates.test.ts`; the title keeps `shared_records`                                                                                      | storage-sqlite                                                                 |
| `shared-file-path-function.test.ts`                                                                                                                                   | stays                                                                                                                                                          | admin-installer (names the deployed function)                                  |
| test titles "shared-plane query routes", "shared records across the wire", "the shared-record routes from the copy", "Part B: shared bytes via CloudFront signed URL" | "common-plane query routes", "common records across the wire", "the common-record routes from the copy", "Part B: common-data bytes via CloudFront signed URL" | as cited                                                                       |

### The package rename (R33)

- The implementer moves the folder with `git mv packages/shared-space-api packages/common-data-api`, so the history and `CHANGELOG.md` follow. `package.json` takes the new `name`, `repository.directory` and `homepage`.
- Every dependent `package.json` switches its `workspace:*` dependency: storage-sqlite, storage-aurora-dsql, app-client, sdk, testkit, admin-installer, the cloud data server and the local data server. `pnpm install` rewrites `pnpm-lock.yaml`. The relative imports in `apps/local-data-server/server.ts`, the path in `eslint.config.js` and the path in `scripts/check-browser-compat.sh` change too.
- The new package keeps the old version line. Its first published version is the next version after the last `@starkeep/shared-space-api` release, and a changeset entry says that the package was renamed from `@starkeep/shared-space-api` and lists the renamed exports.
- The renamed exports in every published package ship without aliases. Each package's changeset takes a minor bump and lists the renames. A package whose `src/` or `README.md` changes only in comments takes a patch changeset, because `pnpm changeset status --since=origin/main` checks those paths.
- The owner publishes the release and runs `npm deprecate @starkeep/shared-space-api "Renamed to @starkeep/common-data-api"`. The implementer lists both steps in the report, never in the PR body.

### Consumers in other repositories

- starkeep-apps imports `@starkeep/shared-space-api` in Photos mobile (`photos-mobile/package.json`, `src/node.ts`, `src/photos/albums.ts`, `src/photos/captions.ts`, `__tests__/photos-channel.test.ts`), passes `syncSharedRecords` in three files, and calls `sharedObjectPrefix` in `photos-mobile/src/library-binding.ts`. Six scenario files link 27 `SHARED-` IDs to `scenarios/shared-data.md`.
- Committed app code uses published core, so starkeep-apps keeps building on the old names until the owner releases PR B's packages. The dependent starkeep-apps change then switches the package, the option and the helper, and updates the six links to `common-data.md`. The link change merges as soon as PR B merges, because the old links break at that moment. PR C-apps later edits line 58 of `library-binding.ts` again; the two changes touch the same call, so PR C-apps rebases on the dependent change.
- Other app repositories make the matching change: a package switch and the scenario links. The audit found few files. PR B names no other app repository.
- The example app builds from published packages, so PR B changes only its comments. The example adopts the new names on a branch after the release, by the project's fixture rule.

### Scenarios (R37)

- `git mv scenarios/shared-data.md scenarios/common-data.md`. The file's title becomes "Common data", and the prefix stays `SHARED`. The files table in `scenarios/README.md` names `common-data.md` with the prefix `SHARED` and the cover "Common records, types, labels, deletion and trash, and public links".
- Links to `shared-data.md` change in the 13 other files that hold them (44 links).
- Headings, prose, titles and steps that say "shared records", "shared data", "the shared plane" or "the shared query grammar" change in the files R37 lists. Seven titles say "shared" in the common-data sense: APP-LIFE-141, APP-LIFE-154, ACCESS-100, ACCESS-251, ACCESS-252, DRIVE-016 and BYTES-032 ("a key outside the shared files"). SYNC-045 changes in a step ("120 shared records"). No `SHARED-` title says "shared". Thirteen other titles keep "shared" in the ordinary sense: the shared address (three in `app-lifecycle.md`, five in `cloud-setup.md`, one in `users-and-access.md`), person-to-person sharing (DRIVE-047, DRIVE-048 and ACCESS-190), APP-DEV-035 ("the shared names", names the manifest and the package share) and RESIDENCY-091 ("a shared file", bytes that several records share). Each edit of a title or steps removes the scenario's `# Reviewed:` lines; none exist at b0194a72.
- Scenarios that name a stored name or the `/shared/` path keep it: CLOUD-RUN-080 and SHARED-215 to SHARED-217. Scenarios about the shared address keep "shared address".
- About 47 `# Test:` lines change because a test file or a test title changes, in `common-data.md`, `app-development.md`, `public-sites.md`, `sync.md` and `users-and-access.md`. The cited tests belong to the unit, browser, integration and aws tiers. Each changed `# Test:` line resets its scenario's mark to `not run yet` in the same commit as the test rename, and the tier runs in section "Test plan" write the marks again. The matching `# Coverage:` lines follow the new titles.
- `pnpm check:scenarios` passes after every commit, and `pnpm check:scenarios:strict` passes on the head.

### User-visible copy (R36)

| Where                                                                         | Old                                                                                | New                                                                      | Scenario                     |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------- |
| `apps/drive/src/App.tsx`                                                      | "No shared records yet."                                                           | "No files yet."                                                          | DRIVE-016                    |
| `apps/admin-web/src/components/AppDataDialogs.tsx` (uninstall dialog)         | "Records {name} shared with other apps stay."                                      | "Files {name} added to Drive stay."                                      | APP-LIFE-138                 |
| `apps/admin-web/src/components/AppDataDialogs.tsx` (delete data dialog)       | "Records {name} shared with other apps stay, and other devices keep their copies." | "Files {name} added to Drive stay, and other devices keep their copies." | none cites the dialog's text |
| `packages/admin-installer/src/operations/delete-app-data.ts` (command output) | "Records the app shared with other apps stay."                                     | "Files the app added to Drive stay."                                     | APP-LIFE-160                 |
| `apps/admin-web/src/components/LocalDriveSection.tsx` (Drive card)            | "File browser and shared-data UI, installed with the core."                        | "File browser, installed with the core."                                 | prose of `drive.md`          |
| `apps/admin-web/src/components/CloudSetupWizard.tsx`                          | "shared-schema migrations"; "owns shared-record sync"                              | "database migrations"; "owns file sync"                                  | none                         |

Copy that means person-to-person sharing stays, such as "Anyone who has a valid link can view the shared content without signing in." and "cannot be shared until it is restored". Error messages that only app developers see, such as API errors, use "common record".

### Docs

`docs/system-design.md` (section "How data is classified" and its neighbours), `docs/data-roles-and-permissions.md`, `docs/authoring-an-app.md`, `docs/upgrading-to-own-addresses.md`, `docs/reachability-review-requirement.md`, `SECURITY.md`, `README.md`, `CLAUDE.md` (the line that points to "How data is classified"), the package READMEs, `e2e-aws/README.md`, the comment in `.github/workflows/ci.yml` and the comment in `specs/exchange-round/ExchangeRound.tla` change to the new vocabulary. Doc text that names a stored name keeps it, with one sentence in `docs/system-design.md` saying that stored names keep `shared` until the release-2 migration. PR B changes no IAM policy, grant or trust policy, so it needs no reachability pass; the edits to `docs/data-roles-and-permissions.md` change words, not grants.

### Work that PR B leaves alone

- PR C's work stays out: the stored names, the `shared/` prefix and every reference R41 lists, the `/shared/` path, the edge function and its code, the bootstrap phases, `rewriteKeyPrefix`, `moveObjects`, `dropSource`, `--cleanup`, `SYNC_PROTOCOL_VERSION`, the digest scope's value, and the update's sample read of `shared.app_registry` (`cloudServes` in `packages/cli/src/commands/cloud-database.ts`). PR B renames identifiers next to that code only by the rules above and changes no logic.
- PR D's work stays out: the `app_<appId>` schemas, their grants and the scripts that list `app_%` schemas.
- `pipeline/sta-295/scenarios-later.md` keeps its text; PR C's planner moves its scenarios into `common-data.md` and renames their wording then.

## Order and release

- PR B builds on main after PR A (#282). No other core PR was open at b0194a72. PR B rebases on main at the end, before the merge gate, and resolves conflicts with any PR opened meanwhile, such as the follow-ups STA-347 to STA-350.
- PR B merges only after the owner has published release 1. Release 1's changesets still name `@starkeep/shared-space-api`, and PR A must release alone. After the release, the pending changesets are gone, and PR B's rebase meets no changeset that names the old package. PR B never edits a pending release-1 changeset.
- The owner then releases PR B's packages on their own, with no schema, sync or bootstrap version change, and deprecates the old package name.

## Commit order

Each commit builds, passes lint, typecheck, format and the unit tests of the packages it touches, and passes `pnpm check:scenarios`. A rename and its call sites, its test renames and its `# Test:` lines land in one commit.

1. Scenarios first: the file move, the title, the README row, the links, the prose, titles and steps of R37 and the copy steps of section "User-visible copy (R36)". Marks of scenarios whose copy step changed reset to `not run yet`. No `# Test:` line changes here.
2. The package: the folder move, `package.json` files, the lockfile, the R33 exports, the package's own files and tests, every import, `eslint.config.js`, `scripts/check-browser-compat.sh`, and the changesets for the new package and its dependents. `# Test:` lines that cite `packages/shared-space-api/` move to `packages/common-data-api/`.
3. protocol-primitives and storage-adapter names, with every call site and their changesets.
4. sync-engine, storage-aurora-dsql and storage-sqlite names, with every call site and their changesets.
5. app-client, the sdk and testkit names.
6. The data servers and tools: the local data server, the cloud data server, admin-installer, the operator, the CLI and admin-web identifiers, test files and test titles.
7. The test suites: `e2e`, `e2e-aws`, `iam-permission-tests` and `test-apps` identifiers and titles.
8. User-visible copy (R36) with the tests that assert it.
9. Docs and remaining comments, with patch changesets for packages whose changes are comments only.
10. Marks: one commit per tier run, written by `pnpm scenario-marks <tier>`.
11. `pipeline/sta-295/state.md` notes.

The implementer may join neighbouring commits, as long as each commit still passes alone.

## Test plan

- Tier 1 on the head: `pnpm format:check`, `pnpm check:icons`, `pnpm turbo run lint typecheck`, `pnpm changeset status --since=origin/main`, and `pnpm scenario-marks unit --workers 2`, which includes the cloud data server's unit tests.
- Browser: `STARKEEP_BROWSERS=chromium,firefox pnpm scenario-marks browser --workers 2`, for the renamed browser tests in app-client and storage-sqlite.
- Integration: `pnpm scenario-marks integration --workers 2`, for the renamed local data server tests.
- Tier 2: `pnpm scenario-marks e2e`, because PR B changes platform and app-client code.
- Exchange-round model: `./check-all.sh` in `specs/exchange-round`, because PR B edits a comment in the specification.
- Tier 3 standard on `sktest95` (warm): `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_TEARDOWN=none STARKEEP_AWS_STACK_PREFIX=sktest95 pnpm scenario-marks aws`. PR B changes the cloud data server's code, and the journey's renamed "Part B" title needs a run to get its marks back. The run's install log must show Pulumi replacing and deleting no resource; only the Lambda code and its assets may update.
- Tier 3 extended on `sktest` from a torn-down stack: `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest pnpm scenario-marks aws`. PR B renames code on the install path (`initializeCloudSchema`) and changes the delete-data output, and the project profile runs the extended tier on any change to install or delete-data code. Both tier-3 runs need the coordinator's lock on the prefix.
- The custom-domain tier does not run: its suite holds only the shared address in the ordinary sense, and PR B leaves the cloud domain code alone.
- Guard 1, string literals: compare the string literals that hold "shared" in non-test source at b0194a72 and at the head, with `git grep -ohE "[\"'\`][^\"'\`]_[Ss]hared[^\"'\`]_[\"'\`]" <rev> -- packages apps ':!**/**tests**/**' ':!_.test._' | sort | uniq -c`. Every literal that disappears must be user-visible copy, a log or error message, or an import path. Every SQL text, key, path, resource name, Sid and function code must appear in both lists.
- Guard 2, the bootstrap template: `git diff b0194a72 -- packages/aws-bootstrap/src/bootstrap/bootstrap-template.ts` shows only full-line `#` comments changed inside the template string.
- Guard 3, ordinary uses: `git diff b0194a72 | grep -E '^-.*([Ss]hared[- ]?[Aa]ddress|HostMode|sharedResources|AWS_SHARED|vitest\.shared)'` shows no line that the same diff does not add back unchanged.

## Risks

1. A search-and-replace renames an ordinary "shared", such as the shared address or `sharedResources`. Guard 3 and the file-by-file edit (R32) catch it.
2. A rename changes a stored or deployed name, which would break existing data or change a live stack. Guards 1 and 2 and tier 3's Pulumi summary catch it.
3. Renamed tests reset about 47 marks across four tiers. The marks tool lists every `# Test:` line whose file ran without a result for it; the implementer corrects each such line before the commit.
4. PR B merges before release 1 is published, which would ship the rename inside release 1. Section "Order and release" forbids the merge until the release.
5. starkeep-apps' links to `shared-data.md` break between PR B's merge and the dependent change. The dependent change is ready before PR B merges.
6. PR B touches about 360 files, so any PR that merges first conflicts. The rebase at the end resolves the conflicts by the same rules.
7. A new name slips to plain `common` (R34). The review checks `git diff b0194a72 | grep -nE '\bcommon\b|Common[A-Z]|common[A-Z_]' | grep -vE 'common[-_ ]?[Dd]ata|[Cc]ommon[-_ ]?[Rr]ecord|COMMON_(DATA|RECORD)|common plane|example-app/common'`.

## Steps for the implementer

1. Run the worktree setup from `skill-profiles/development-process.md`. Check that the branch head is this plan's commit.
2. Write commit 1 (scenarios). Run `pnpm check:scenarios`. Push and open the draft PR with `**Not ready to merge:** waits for release 1 on npm; test tiers pending`, and a description written with the `write-pr-description` skill.
3. Write commits 2 to 9 in order. After each, run `pnpm turbo run lint typecheck --concurrency=2`, the touched packages' unit tests at 2 workers, `pnpm format:check` and `pnpm check:scenarios`, then push.
4. Run guards 1 to 3 and fix every finding.
5. Run the local tiers of section "Test plan" through `pnpm scenario-marks`, commit the marks per tier, and push.
6. Ask the coordinator for the locks, then run tier 3 standard on `sktest95` and tier 3 extended on `sktest`, and commit the marks.
7. Prepare the dependent starkeep-apps change on its own branch, with the package switch waiting for the owner's release, and the link change ready to merge with PR B.
8. Report the owner's two actions: the release of the renamed packages, and `npm deprecate @starkeep/shared-space-api "Renamed to @starkeep/common-data-api"`.

## Decisions and questions

`decisions.md` holds this step's nine decision entries, under the headings "STA-295 · step 3 (PR B) · 2026-12-10 14:44": names bound to stored names, the cloud schema's setup functions, compound names in identifiers, renamed exports without aliases, the new package's version line, the merge after release 1, the copy wording, tier 3 extended, and starkeep-apps' links. PR B raises no owner question: R32 to R37 and the decisions of 2026-12-07 settle every choice with an owner-level effect, and the remaining choices are naming, ordering and test choices.
