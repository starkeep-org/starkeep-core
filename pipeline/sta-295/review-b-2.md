# STA-295 PR B review 2 (Reviewer B, step 6)

Reviewed head: d654b361 (starkeep-core, PR #283, on main fc48a6a5)

Reviewer B, autonomous mode, 2026-12-10. Core PR #283, branch `feat/sta-295-common-data-rename`, head d654b361 on main fc48a6a5. Inputs: `git diff origin/main...HEAD`, `requirements.md` R32 to R37, `plan-pr-b.md`, the PR B entries of `decisions.md`, and then `review-b-1.md` to avoid duplicates. This review covers the semantics of the renamed identifiers in the servers, admin-installer, sync-engine and the storage and client packages, the docs, the user-visible copy, and the tier-3 `# Test:` lines.

## Problems found

1. Nine comments and two local names in the cloud data server, admin-installer and the per-app boundary still said "shared" for common data, beside neighbours that say "common data" (R32; decision "local names and abbreviations"). Fixed.
2. The comment on the reserved app paths in `pulumi-program.ts` called the broker "the common data broker", although the reserved paths carry app-specific data too. Fixed.
3. Three doc and scenario lines kept "shared" in the common-data sense or read as the old term. Fixed.
4. Coordinator decision: the moved changelog's heading named the old package. Fixed.
5. Coordinator decision: the PR body listed app-client among packages with renamed exports. Fixed.
6. Only one of the four R36 copy changes has a test that asserts the new text. Handed to the coordinator (finding C).

## Fixed

- 1179afdf, `STA-295: Say common data in the cloud code's remaining comments and local names`.
  - `api-handler.ts`: "write anything shared", "every shared and app-file object", "the shared signer", "Shared bytes not yet uploaded", and the presign batch's local flag `shared`, which tests `startsWith("shared/")`, now `commonData`.
  - `byte-presence.ts`, `cloud-data-server-program.ts` ("Every other shared URL"), `dsql-ddl.ts` ("whether a shared file"), `iam.ts` and `temp-policies.ts` ("every shared and app-file object or grant"), and `permissions-boundary.ts` ("shared S3 root").
  - `buildRuntimePolicy`'s local `s3SharedResources` is now `s3CommonDataResources`. The step-4 decision renames local names in the common-data sense, and `sharedObject` beside the same ARN in `iam-permission-tests` already became `commonDataObject`. The statement's Sid `AppS3SharedData` and every ARN keep `shared`. The alternative, keeping the name because it feeds a deployed Sid, contradicts that decision: the plan's binding rule covers names bound one to one to a deployed resource, and a local list of ARNs is not one.
  - Behaviour stays the same. Tests in the section "Checks run" pass before and after.
- 565f8084, `STA-295: Name the cloud-data-server as the target of the reserved app paths`. `RESERVED_SUBPATHS` includes `app-data`, so the broker that answers those paths is not a common-data broker. The old "shared data broker" meant the one broker every app shares. The comment now names the cloud-data-server, as its first line and the refusal message do. The alternative, restoring "shared data broker", brings back the ambiguity that R32 removes.
- 13ccb02e, `STA-295: Say common data in three doc and scenario lines that kept "shared"`.
  - `SECURITY.md` section "Layer 2" said that the boundary scopes S3 "to the shared prefix". It now names the common-data prefix and its stored name `shared/`, as `docs/data-roles-and-permissions.md` does.
  - `docs/system-design.md` said "the same shared data-plane primitives". After the rename, the phrase reads as the old term. The sentence drops "shared"; "the same" already says it.
  - `scenarios/common-data.md`'s scope paragraph said "the query grammar as the shared routes apply it". It now says "the common-data routes", as the section heading "The common-data query grammar" does. Review 1 reported that no scenario prose kept "shared" in this sense; this line slipped through.
- fb9cf470, `STA-295: Head the moved changelog with @starkeep/common-data-api` (coordinator decision on review 1, finding A). The heading is now `# @starkeep/common-data-api`, and one line under it says that versions up to 0.11.0 shipped as `@starkeep/shared-space-api`. The version entries stay unchanged. `@changesets/apply-release-plan` 8.1.1 inserts a new entry before the first version heading, so the line stays under the heading. `decisions.md` holds the entry "step 6 (PR B) · 2026-12-10 — the moved changelog takes the new package's heading".
- The PR body (coordinator decision on review 1, finding B), applied with `gh api -X PATCH`. The "Risk Areas" bullet now lists common-data-api, storage-adapter, protocol-primitives and sync-engine, and says that the two storage adapters rename their `queryShared` method. This follows the minor bumps in `.changeset/common-data-storage-names.md`. app-client is gone from the list. The first line is still `**Not ready to merge:** reviews and tier 3 pending`.

## Declined

None.

## For the coordinator

- C. Only DRIVE-016's copy ("No files yet.") has a test. The other three R36 changes have none. `UninstallDialog` ("Files {name} added to Drive stay.", APP-LIFE-138), `DeleteDataDialog` in `apps/admin-web/src/components/AppDataDialogs.tsx` and `deletionSummary` in `packages/admin-installer/src/operations/delete-app-data.ts` (APP-LIFE-160) have no test that asserts their text. APP-LIFE-138 and APP-LIFE-160 carry no `# Test:` line. The gap predates PR B, but PR B changes these strings. Options:
  - Add a unit test per string in `kept-app-data.test.tsx` and `operations/delete-app-data.test.ts`, then cite the tests in both scenarios. This resets their marks, so the unit tier needs another `pnpm scenario-marks unit` run before tier 3 (recommended, because R36 is a requirement of this PR, and a test of the summary is a few lines).
  - Leave the gap to a ticket.

## The six questions

### 1. Problems

No concerns. The five problems in `plan-pr-b.md` section "Problems" match R32 to R37.

### 2. Functional changes

No concerns. The new copy is plain and short. Drive's empty view says "No files yet.", its page description says "Unified view of all your files.", the dialogs and the command say "Files … added to Drive stay.", Drive's card says "File browser, installed with the core.", and the setup wizard says "database migrations" and "owns file sync". Copy about person-to-person sharing keeps "shared", such as Drive's Links view and the public-links section in admin-web. The error messages of the cloud data server ("Not a common-data key" and the like) reach app developers only, which the plan allows. No consumer in core or in starkeep-apps matches the old text. The example app's section text "Common records of type example/plaintext" addresses app developers, so the developer term fits.

### 3. Design and naming

Each renamed identifier in the files this review read means common data:

- The local data server: `runCommonDataQuery`, `commonRecordContext`, `commonRecordAnswer`, and the supervisor's `fetchCommonDataBlob` and `pushCommonDataBlob`, which move the bytes of one common record over the Drive channel. Remaining "shared" means the stored `objects/shared` folder, an HLC clock shared across apps, a shared fixture or the shared address.
- The cloud data server: `signCommonDataCloudFrontUrl`, `signCommonDataKeyUrl` and `checkOwnedCommonDataKey` sign or check keys under the stored `shared/` prefix only. The public-share signer still re-checks `startsWith("shared/")`, a stored value. After 1179afdf, the remaining "shared" means the shared CloudFront origin, the shared API Gateway, a stored name or a deployed resource such as the `shared-file-path` function.
- sync-engine: `syncCommonRecords` and `COMMON_DATA_DIGEST_SCOPE`, value `"shared"`, with the one-line comment the plan asks for. The transport's drop messages and their tests agree.
- storage-adapter, storage-aurora-dsql and storage-sqlite: `queryCommonData`, `CommonDataQueryTarget`, `commonDataQuery*`, `readCommonDataWatermarks` (the records and labels watermarks of the Drive channel) and `OWNED_COMMON_DATA_TABLES`. `sharedRecordsIndexes` and `sharedRecordLabelsIndexes` stay, by decision "names bound to stored names". No new name is exported from storage-aurora-dsql, whose index exports neither watermark reader.
- app-client: the browser node's `commonRecords` and `answerCommonRecords`. protocol-primitives: `commonDataObjectPrefix` still returns `shared/<userId>/`.
- admin-installer: `initializeCloudSchema` creates the four schemas and the platform tables, so the cloud name fits. The comments "the `shared` schema" in `dsql-ddl.ts`, `orchestrator.ts` and `registry.ts` name the stored schema. The CloudFront `comment` values ("shared-file signing key", "shared-file signers", "Path-keyed caching for content-addressed shared file bytes") and the SSM description in `app-creds.ts` are deployed values, and the teardown script matches two of them, so they stay.
- The e2e-aws harness's `JourneyApp.commonDataFile` is an interface that app repositories use through the linked harness. No checkout under `~/projects/starkeep` other than core sets `sharedFile`.

### 4. Test coverage

Finding C. The renamed tests keep their assertions.

### 5. Simplicity

No concerns.

### 6. Scenarios

- `pnpm check:scenarios`: 1974 scenarios in 16 files, 0 errors, after 13ccb02e.
- The tier-3 `# Test:` lines match the journey's titles in `e2e-aws/src/journey.ts`. The two renamed titles are "Part B: common-data bytes via CloudFront signed URL — edge hit, tamper rejected, apps/\* isolated" and `` `uninstalls ${app.appId}: app plane gone, common records persist` ``. The suite name is "tier-3 cloud journey: probe, on a real AWS account". The `# Coverage:` lines in `common-data.md` follow the new Part B title. Tier 3 has not run, so these marks stay `not run yet` until step 7.
- The tier-2 title "uninstall keeps app data, and common records survive in Drive" in `e2e/tests/probe-platform.spec.ts` ran in the e2e run on 29e22890.
- Links to `common-data.md` resolve from all 14 scenario files that hold them. No doc outside `scenarios/` links the file.

## Checks run

On fb9cf470 (the head after the fixes; 13ccb02e and fb9cf470 change only docs, one scenario paragraph and the changelog, so the code matches 565f8084):

- `pnpm turbo run lint typecheck --concurrency=2` for admin-installer, the cloud data server, aws-bootstrap and iam-permission-tests: 15 of 15 tasks pass.
- Unit tests at 2 workers (`pnpm turbo run test --concurrency=2` for the same four packages, `--maxWorkers=2`): admin-installer 1227/0/0 (74 files), the cloud data server 838/0/0 (29 files), aws-bootstrap 92/0/0 (2 files), iam-permission-tests 127/0/0 (10 files).
- `pnpm check:scenarios`: 0 errors. `pnpm prettier --check` is clean on every file the fixes touch.
