# STA-295 release 2: tests and scenarios that assert the old stored names

This inventory backs section "Removed or narrowed behaviour" of `pipeline/sta-295/plan-release-2.md`. The planner built it on 2026-12-11 at commit 10c35064 with the commands below. Each count is the number of matching lines; a line may hold a comment rather than an assertion. The implementer reruns the commands after each rebase, because other branches (STA-351, STA-359) add tests.

```sh
git grep -cIP '"?\bshared"?\.[a-z_]+\b(?!\.ts)' -- '*.ts' '*.tsx' '*.mjs' '*.js'
git grep -cIP '\bshared_(records|record_|object_avail|app_|access_grants|retained|node_water|install|syncable|label|mobile)|idx_shared_|uq_shared_' -- '*.ts' '*.tsx' '*.mjs' '*.js'
git grep -cIP 'shared/(?!\*\*)|objects/shared|/shared/' -- '*.ts' '*.tsx' '*.mjs' '*.js' '*.sh'
git grep -cIP 'app_\$\{|`app_[a-z]|"app_[a-z]+\.|app_%|startsWith\("app_"\)|app_<' -- '*.ts' '*.tsx'
```

Each command keeps only paths under `__tests__/`, `*.test.*`, `e2e*`, `testkit`, `test-apps` and `fixtures`, and drops the `vitest.*.config.ts` false positives.

## The update rule

- A test that asserts a stored name, a key or a path as data changes the expected value to the new name: `common_data.<table>` or `platform.<table>` in the cloud, `common_data_<table>` or `platform_<table>` on SQLite, `common-data/` in keys, `/common-data/` in file paths, and `app_data.<app>__<table>` for app tables (PR D).
- A test that builds a store in the old layout on purpose keeps the old names. These are the migration tests (`migrations-runner.test.ts`, `dsql-migrations.test.ts`, the adopt fixtures in `baseline-shape`), which build a release-1 store and migrate it.
- A test whose title names a stored name changes its title, and the scenario that cites it changes its `# Test:` line and resets its mark to `not run yet`.
- PR D's column covers `app_<id>` schemas only; the other three columns belong to PR C.

## Test files

| Test file                                                                                                    | DSQL `shared.` | SQLite `shared_` | `shared/` key or path | `app_<id>` schema |
| ------------------------------------------------------------------------------------------------------------ | -------------: | ---------------: | --------------------: | ----------------: |
| `apps/local-data-server/__tests__/integration/access-control.test.ts`                                        |              1 |                1 |                     1 |                   |
| `apps/local-data-server/__tests__/integration/admin-apps.test.ts`                                            |                |                1 |                       |                   |
| `apps/local-data-server/__tests__/integration/auth.test.ts`                                                  |                |                  |                     4 |                   |
| `apps/local-data-server/__tests__/integration/data-upgrades.test.ts`                                         |                |                4 |                     4 |                   |
| `apps/local-data-server/__tests__/integration/device-sign-in-lifecycle.test.ts`                              |                |                  |                     1 |                   |
| `apps/local-data-server/__tests__/integration/labels.test.ts`                                                |                |                1 |                       |                   |
| `apps/local-data-server/__tests__/integration/metadata-sync-over-wire.test.ts`                               |                |                2 |                       |                   |
| `apps/local-data-server/__tests__/integration/rows-ahead-over-wire.test.ts`                                  |                |                2 |                       |                   |
| `apps/local-data-server/__tests__/integration/stand-ins-residency.test.ts`                                   |                |                  |                     1 |                   |
| `apps/local-data-server/__tests__/integration/stand-ins-sync.test.ts`                                        |                |                1 |                       |                   |
| `apps/local-data-server/__tests__/integration/supervisor-lifecycle.test.ts`                                  |                |                2 |                       |                   |
| `apps/local-data-server/__tests__/integration/sync-over-wire.test.ts`                                        |                |                2 |                       |                   |
| `apps/local-data-server/__tests__/integration/upload-order-over-wire.test.ts`                                |                |                1 |                       |                   |
| `apps/local-data-server/__tests__/library-binding.test.ts`                                                   |                |                  |                     1 |                   |
| `apps/local-data-server/__tests__/repair-floor-restart.test.ts`                                              |              1 |                  |                       |                   |
| `e2e-aws/src/journey.ts`                                                                                     |                |                3 |                     7 |                   |
| `e2e-aws/src/member-steps.ts`                                                                                |                |                  |                     1 |                   |
| `e2e-aws/src/oauth-steps.ts`                                                                                 |                |                  |                     1 |                   |
| `packages/admin-installer/__tests__/cloud-data-server-hardening.test.ts`                                     |              1 |                  |                     4 |                   |
| `packages/admin-installer/__tests__/cloudfront-custom-domain.test.ts`                                        |              1 |                  |                       |                   |
| `packages/admin-installer/__tests__/cloudfront-distribution.test.ts`                                         |                |                  |                    13 |                   |
| `packages/admin-installer/__tests__/consent-text.test.ts`                                                    |              1 |                  |                       |                   |
| `packages/admin-installer/__tests__/dsql-ddl.test.ts`                                                        |             22 |                  |                       |                   |
| `packages/admin-installer/__tests__/dsql-schema-init.test.ts`                                                |             19 |                  |                       |                   |
| `packages/admin-installer/__tests__/edge-router.test.ts`                                                     |                |                  |                     1 |                   |
| `packages/admin-installer/__tests__/integration/dsql-migrations.test.ts`                                     |             17 |                  |                     6 |                   |
| `packages/admin-installer/__tests__/integration/node-watermark-backfill.test.ts`                             |             10 |                  |                       |                 3 |
| `packages/admin-installer/__tests__/integration/registry-pglite.test.ts`                                     |             19 |                  |                       |                   |
| `packages/admin-installer/__tests__/label-keys-registry.test.ts`                                             |                |                5 |                       |                   |
| `packages/admin-installer/__tests__/local-install.test.ts`                                                   |                |                2 |                       |                   |
| `packages/admin-installer/__tests__/pulumi-program.test.ts`                                                  |                |                  |                     1 |                   |
| `packages/admin-installer/__tests__/registry-retained-app-data.test.ts`                                      |              2 |                  |                       |                   |
| `packages/admin-installer/__tests__/runtime-policy-user-scope.test.ts`                                       |                |                  |                     3 |                   |
| `packages/admin-installer/__tests__/shared-file-path-function.test.ts`                                       |                |                  |                    15 |                   |
| `packages/admin-installer/__tests__/signed-out-redirect.test.ts`                                             |                |                  |                     2 |                   |
| `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/cloudfront-signing.test.ts`               |                |                  |                    26 |                   |
| `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/delegation-policy.test.ts`                |                |                  |                     1 |                   |
| `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/fake-dsql.ts`                             |              1 |                  |                     1 |                   |
| `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts`              |              1 |                  |                       |                   |
| `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-device-token.test.ts`             |                |                  |                     7 |                   |
| `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/delegation-routes.test.ts`    |              3 |                  |                       |                   |
| `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/dispatcher.test.ts`           |              1 |                  |                       |                   |
| `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/job-consent.test.ts`          |              1 |                  |                       |                   |
| `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/job-routes.test.ts`           |              3 |                  |                       |                   |
| `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/public-shares-routes.test.ts` |              3 |                  |                     7 |                   |
| `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/two-users-routes.test.ts`     |             16 |                  |                     9 |                   |
| `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/labels.test.ts`                           |              2 |                  |                       |                 1 |
| `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/parse.test.ts`                            |                |                  |                    13 |                   |
| `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/public-share-signing.test.ts`             |                |                  |                    13 |                   |
| `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/routes-db.test.ts`                        |              4 |                  |                    15 |                 3 |
| `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/stand-ins.test.ts`                        |                |                  |                     9 |                   |
| `packages/app-client/__tests__/browser-handler.test.ts`                                                      |                |                  |                     1 |                   |
| `packages/app-client/__tests__/browser/global-setup.ts`                                                      |                |                  |                     1 |                   |
| `packages/app-client/__tests__/sign.test.ts`                                                                 |                |                  |                     1 |                   |
| `packages/aws-bootstrap/__tests__/bootstrap-template.test.ts`                                                |                |                  |                     1 |                   |
| `packages/aws-bootstrap/__tests__/policies.test.ts`                                                          |                |                  |                     4 |                   |
| `packages/cli/__tests__/integration/folder-scenarios.test.ts`                                                |                |                1 |                       |                   |
| `packages/cli/__tests__/unit-commands.test.ts`                                                               |              1 |                  |                       |                   |
| `packages/cli/__tests__/unit-setup.test.ts`                                                                  |              2 |                  |                       |                   |
| `packages/common-data-api/__tests__/archived-canonical-tombstone.test.ts`                                    |                |                  |                     1 |                   |
| `packages/common-data-api/__tests__/archiving.test.ts`                                                       |                |                  |                     2 |                   |
| `packages/common-data-api/__tests__/common-record-routes.test.ts`                                            |                |                  |                     1 |                   |
| `packages/common-data-api/__tests__/delete-and-restore.test.ts`                                              |                |                  |                     1 |                   |
| `packages/common-data-api/__tests__/stand-in-write.test.ts`                                                  |                |                  |                     1 |                   |
| `packages/iam-permission-tests/test/foundational-boundary.test.ts`                                           |                |                  |                     3 |                   |
| `packages/iam-permission-tests/test/user-scope.test.ts`                                                      |                |                  |                     4 |                   |
| `packages/protocol-primitives/__tests__/availability-events.test.ts`                                         |                |                  |                     1 |                   |
| `packages/protocol-primitives/__tests__/availability-reconcile.test.ts`                                      |                |                  |                     2 |                   |
| `packages/protocol-primitives/__tests__/content-id.test.ts`                                                  |                |                  |                     1 |                   |
| `packages/protocol-primitives/__tests__/core-types.test.ts`                                                  |                |                2 |                       |                   |
| `packages/protocol-primitives/__tests__/device-session-token.test.ts`                                        |                |                  |                     1 |                   |
| `packages/protocol-primitives/__tests__/mobile-signature.test.ts`                                            |                |                  |                     3 |                   |
| `packages/protocol-primitives/__tests__/object-keys.test.ts`                                                 |                |                  |                    21 |                   |
| `packages/protocol-primitives/__tests__/records.test.ts`                                                     |                |                  |                     2 |                   |
| `packages/protocol-primitives/__tests__/schema.test.ts`                                                      |                |                  |                     1 |                   |
| `packages/protocol-primitives/__tests__/stand-ins.test.ts`                                                   |                |                  |                     2 |                   |
| `packages/sdk/__tests__/sdk.test.ts`                                                                         |                |                  |                     2 |                   |
| `packages/storage-adapter/__tests__/label-find.test.ts`                                                      |                |                1 |                       |                 1 |
| `packages/storage-adapter/__tests__/label-queries.test.ts`                                                   |              1 |                2 |                       |                   |
| `packages/storage-adapter/__tests__/mock-common-data-query.test.ts`                                          |                |                  |                     1 |                   |
| `packages/storage-adapter/__tests__/mock-database-adapter.test.ts`                                           |                |                  |                     1 |                   |
| `packages/storage-adapter/__tests__/since-queries.test.ts`                                                   |              1 |                  |                       |                   |
| `packages/storage-adapter/__tests__/stream-verify.test.ts`                                                   |                |                  |                     3 |                   |
| `packages/storage-aurora-dsql/__tests__/adapter.test.ts`                                                     |                |                  |                     1 |                   |
| `packages/storage-aurora-dsql/__tests__/apply.test.ts`                                                       |                |                  |                       |                 2 |
| `packages/storage-aurora-dsql/__tests__/byte-coverage.test.ts`                                               |                |                  |                       |                 1 |
| `packages/storage-aurora-dsql/__tests__/integration/app-syncable-conformance.test.ts`                        |                |                  |                       |                 1 |
| `packages/storage-aurora-dsql/__tests__/integration/app-syncable-query-conformance.test.ts`                  |                |                  |                       |                 1 |
| `packages/storage-aurora-dsql/__tests__/integration/node-watermarks.test.ts`                                 |              4 |                  |                       |                 1 |
| `packages/storage-aurora-dsql/__tests__/integration/two-users.test.ts`                                       |                |                  |                     1 |                   |
| `packages/storage-aurora-dsql/__tests__/labels.test.ts`                                                      |              1 |                  |                       |                   |
| `packages/storage-aurora-dsql/__tests__/owner-scope.test.ts`                                                 |             18 |                  |                       |                 3 |
| `packages/storage-aurora-dsql/__tests__/pg-cloud-schema.ts`                                                  |             12 |                  |                       |                   |
| `packages/storage-aurora-dsql/__tests__/query-builder.test.ts`                                               |              1 |                  |                       |                   |
| `packages/storage-aurora-dsql/__tests__/serialization.test.ts`                                               |                |                  |                     1 |                   |
| `packages/storage-aurora-dsql/__tests__/type-scope.test.ts`                                                  |             11 |                  |                       |                   |
| `packages/storage-s3/__tests__/multipart-upload.test.ts`                                                     |                |                  |                     3 |                   |
| `packages/storage-s3/__tests__/presign-signed-headers.test.ts`                                               |                |                  |                     2 |                   |
| `packages/storage-s3/__tests__/whole-object-checksum.test.ts`                                                |                |                  |                     5 |                   |
| `packages/storage-sqlite/__tests__/adapter.test.ts`                                                          |                |                  |                     1 |                   |
| `packages/storage-sqlite/__tests__/app-registry-source-dir.test.ts`                                          |                |                7 |                       |                   |
| `packages/storage-sqlite/__tests__/browser/opfs-worker.ts`                                                   |                |                  |                     1 |                   |
| `packages/storage-sqlite/__tests__/common-records-original-dates.test.ts`                                    |                |                7 |                       |                   |
| `packages/storage-sqlite/__tests__/delta-scan.test.ts`                                                       |                |                  |                     1 |                   |
| `packages/storage-sqlite/__tests__/exclude-label.test.ts`                                                    |                |                  |                     1 |                   |
| `packages/storage-sqlite/__tests__/fixtures/pre-ledger-schema.ts`                                            |                |               30 |                       |                   |
| `packages/storage-sqlite/__tests__/helpers/pre-ledger.ts`                                                    |                |                2 |                     1 |                   |
| `packages/storage-sqlite/__tests__/helpers/test-migrations.ts`                                               |                |                6 |                     1 |                   |
| `packages/storage-sqlite/__tests__/migrations-baseline.test.ts`                                              |                |                8 |                       |                   |
| `packages/storage-sqlite/__tests__/migrations-files.node.test.ts`                                            |                |                2 |                     3 |                   |
| `packages/storage-sqlite/__tests__/migrations-runner.test.ts`                                                |                |                9 |                     5 |                   |
| `packages/storage-sqlite/__tests__/sorted-paging.test.ts`                                                    |                |                  |                     1 |                   |
| `packages/storage-sqlite/__tests__/stand-in-slot.test.ts`                                                    |                |                  |                     1 |                   |
| `packages/storage-sqlite/__tests__/variant-queries.test.ts`                                                  |                |                  |                     1 |                   |
| `packages/sync-engine/__tests__/contiguity.test.ts`                                                          |                |                  |                     1 |                   |
| `packages/sync-engine/__tests__/durability.test.ts`                                                          |                |                  |                     1 |                   |
| `packages/sync-engine/__tests__/exchange.test.ts`                                                            |                |                  |                     7 |                   |
| `packages/sync-engine/__tests__/file-uri-transfer.test.ts`                                                   |                |                  |                     1 |                   |
| `packages/sync-engine/__tests__/http-object-storage-batch.test.ts`                                           |                |                  |                     3 |                   |
| `packages/sync-engine/__tests__/http-object-storage-multipart.test.ts`                                       |                |                  |                     1 |                   |
| `packages/sync-engine/__tests__/http-object-storage-upload.test.ts`                                          |                |                  |                     1 |                   |
| `packages/sync-engine/__tests__/inbound-two-pass.test.ts`                                                    |                |                  |                     5 |                   |
| `packages/sync-engine/__tests__/integration/http-hardening.test.ts`                                          |                |                  |                     2 |                   |
| `packages/sync-engine/__tests__/labels.test.ts`                                                              |                |                  |                     1 |                   |
| `packages/sync-engine/__tests__/metadata-ride-along.test.ts`                                                 |                |                  |                     2 |                   |
| `packages/sync-engine/__tests__/reaper.test.ts`                                                              |                |                  |                     5 |                   |
| `packages/sync-engine/__tests__/residency-and-coverage-failures.test.ts`                                     |                |                  |                     3 |                   |
| `packages/sync-engine/__tests__/residency-app-rows.test.ts`                                                  |                |                  |                     1 |                   |
| `packages/sync-engine/__tests__/residency-exchange.test.ts`                                                  |                |                  |                     2 |                   |
| `packages/sync-engine/__tests__/responder-watermarks.test.ts`                                                |                |                  |                       |                 1 |
| `packages/sync-engine/__tests__/round-budget.test.ts`                                                        |                |                  |                     2 |                   |
| `packages/sync-engine/__tests__/rows-ahead-of-bytes.test.ts`                                                 |                |                  |                     1 |                   |
| `packages/sync-engine/__tests__/rows-only-sync.test.ts`                                                      |                |                  |                     1 |                   |
| `packages/sync-engine/__tests__/stand-in-residency.test.ts`                                                  |                |                  |                     5 |                   |
| `packages/sync-engine/__tests__/streamed-transfer.test.ts`                                                   |                |                  |                     1 |                   |
| `packages/sync-engine/__tests__/sync-test-harness/operations.ts`                                             |                |                  |                     1 |                   |
| `packages/sync-engine/__tests__/sync-test-harness/seeding.ts`                                                |                |                  |                     2 |                   |
| `packages/sync-engine/__tests__/sync-version.test.ts`                                                        |                |                  |                     2 |                   |
| `packages/sync-engine/__tests__/uploader.test.ts`                                                            |                |                  |                     5 |                   |
| `packages/testkit/__tests__/integration/fake-cloud-platform.test.ts`                                         |                |                  |                     1 |                   |
| `packages/testkit/__tests__/integration/fake-cloud.test.ts`                                                  |                |                  |                     2 |                   |

## Scenarios

These scenarios name an old stored name, a key or a path, in a step or in a `# Test:` title. Each update follows the update rule above.

| Scenario                                                          | What it names                                                                     | Update                                                                                                                                                                                  |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| APP-DATA-004 (`scenarios/app-data.md`, the note at line 54)       | `app_<appId>.<table>` in the cloud                                                | PR D: the note names `app_data.<app>__<table>`. The behaviour stays.                                                                                                                    |
| CLOUD-RUN-080 (`scenarios/cloud-runtime.md`, lines 1203 and 1204) | `/shared/<link>`                                                                  | PR C: `/common-data/<link>` (decision of step 2).                                                                                                                                       |
| SHARED-190 (`scenarios/common-data.md` line 313)                  | test title "shared_records original dates"                                        | PR C: the test title names `common_data_records`; the `# Test:` line follows.                                                                                                           |
| SHARED-061 (`scenarios/common-data.md` lines 1002 and 1004)       | test titles "never touches shared.records"                                        | PR C: the titles name `common_data.records`; the `# Test:` lines follow.                                                                                                                |
| SHARED-184 (`scenarios/common-data.md` line 3095)                 | test title "places data record blobs under shared/<userId>/…"                     | PR C: the title names `common-data/`; the `# Test:` line follows.                                                                                                                       |
| BYTES-031 (`scenarios/uploads-and-file-bytes.md` line 359)        | the local server's error text "presign currently only supports shared/<userId>/…" | PR C: the example names `common-data/`; the server's message changes with it.                                                                                                           |
| MIGRATE-001 to MIGRATE-029 (`scenarios/data-upgrades.md`)         | test-only migrations such as `0002_rename_shared_tables`                          | No change. The tests inject their own migrations, and the IDs never reach a real ledger. PR C renames a test-only ID only where it would collide with `0002_common_data` in one ledger. |

The line numbers hold at commit 10c35064 and shift after core #285 merges; the implementer finds each by its test title.
