# STA-295 PR B review 1 (Reviewer A, step 5)

Reviewer A, autonomous mode, 2026-12-10. Core PR #283, branch `feat/sta-295-common-data-rename`, head fb2862f3 on main fc48a6a5. Inputs: `git diff origin/main...HEAD`, `requirements.md` R32 to R37, `plan-pr-b.md`, the PR B entries of `decisions.md`, the PR body, and starkeep-apps draft PR #90 at 63f10da.

## Problems found

1. Two file-header comments renamed the ordinary "shared" ("Shared types" that several modules use) to "Common-data types" (R32). Fixed.
2. Two comments still named the moved file `shared-plan.ts`. Fixed.
3. The changesets misdescribed the published API: storage-adapter listed three module-private constants as renamed exports, common-data-api left out its renamed re-exports, and app-client took a minor bump for a property that no public entry point exports. Fixed.
4. The PR body's section "Risk Areas" still lists `packages/app-client/` among packages with renamed exports. Handed to the coordinator (finding B).
5. The moved `CHANGELOG.md` keeps the heading `# @starkeep/shared-space-api`, and changesets will add the 0.12.0 entry under that heading. Handed to the coordinator (finding A).

## Fixed

- ea51abaa, `STA-295: Keep "Shared types" in two comments that mean types shared across modules`. `apps/admin-web/src/lib/app-types.ts` and `packages/admin-installer/builtin-apps/cloud-data-server/src/handler-utils.ts` said "Common-data types". Both headers describe types that several modules share. The only option is to restore the ordinary wording, by R32 and the plan's section "What stays, and why".
- 43a7254c, `STA-295: Name common-data-plan.ts in the two query helpers' comments`. The comments on `runCommonDataQuery` in `apps/local-data-server/server.ts` and in the cloud data server's `api-handler.ts` named `shared-plan.ts`. The plan's identifier map moves that file to `src/query/common-data-plan.ts`.
- 3875b919, `STA-295: Describe the renames the published packages actually export`. The plan's section "The package rename (R33)" asks each changeset to list the renamed exports.
  - `.changeset/common-data-storage-names.md` claimed that `SHARED_RECORD_COLUMNS`, `SHARED_RECORD_PROJECTION_ONLY` and `SHARED_RECORD_ORDER_ONLY` were renamed. They are `const` declarations inside `common-data-query-schemas.ts` without `export`, so an npm consumer never saw them. The clause is gone.
  - `.changeset/common-data-api-rename.md` did not say that the package's re-exports from `@starkeep/storage-adapter` (`commonDataQuerySchema`, `commonDataQueryTableName`, `commonDataQueryDiscriminant`, `commonDataQueryExcludesSoftDeleted`, `CommonDataQueryTarget`) changed name. An importer of `@starkeep/shared-space-api` that used them breaks too. The changeset now lists them.
  - `.changeset/common-data-app-client.md` gave `@starkeep/app-client` a minor bump for the browser node's `shared` property, "without an alias". `BrowserNode` lives in `src/browser/node.ts`, and neither `src/browser/index.ts` nor `src/browser/worker.ts` exports it or a type that holds it. The rename is internal, so the changeset now takes a patch and says that the public API does not change. The alternative, keeping minor, signals a breaking change to npm consumers that do not meet one. `pnpm changeset status --since=origin/main` still bumps app-client (patch).

No fix changes behaviour, so no fix needed a new test. Section "Checks run" lists the runs after the fixes.

## Declined

None.

## For the coordinator

- A. The moved `packages/common-data-api/CHANGELOG.md` keeps the heading `# @starkeep/shared-space-api`. Changesets inserts each new entry after the first line, so the 0.12.0 entry of `@starkeep/common-data-api` will appear under the old package's name. The plan's section "What stays, and why" keeps CHANGELOG files as history, so the fix crosses a plan rule. Options: change the heading to `# @starkeep/common-data-api` and add one line saying that versions up to 0.11.0 shipped as `@starkeep/shared-space-api` (recommended, because a reader of the new package sees its own name); or leave the file alone.
- B. The PR body's section "Risk Areas" lists `packages/app-client/` among the packages whose published exports are renamed. After 3875b919, app-client renames nothing public. The shipper should drop it from that bullet when updating the body.

## The six questions

### 1. Problems

No concerns. The plan's five problems match R32 to R37, and the change addresses each.

### 2. Functional changes

No concerns beyond the fixed changesets. The copy changes match the plan's table in section "User-visible copy (R36)" and the step-4 decision "copy outside the plan's table": Drive's empty view says "No files yet.", the uninstall and delete-data dialogs and the delete-data output say "Files … added to Drive stay.", Drive's card says "File browser, installed with the core.", and the cloud install logs "Initializing the cloud schema…". No other user-visible string in `apps/drive/src`, `apps/admin-web/src`, `packages/cli/src` or `packages/operator/src` still uses "shared" in the common-data sense; every remaining use means the shared address, a shared cache or session, or a person's public link.

### 3. Design and stored names (R35)

No defects remain. Checks:

- Guard 1 (string literals holding "shared" in non-test source, `origin/main` against the head): every literal that disappears is an import path, a log line, an error message, copy or a comment fragment. Every SQL text, object key, path, CloudFront resource name, IAM Sid and edge function code appears on both sides. The error messages `Invalid common-data key`, `Not a common-data key`, `Not a content-addressed common-data key` and `CloudFront signing is only for common-data keys` change response text, not a field name. No core test, starkeep-apps file at 63f10da or Photos harness matches the old text.
- Guard 2: the bootstrap template's diff changes one full-line `#` comment.
- Guard 3: the diff removes no line holding the shared address, `HostMode`, `sharedResources`, `AWS_SHARED` or `vitest.shared`.
- No JSON field name, header, route, env var or ledger ID changed. The only removed object keys and property accesses are internal: the browser node's `shared` property (not exported), testkit's `sharedRecords()` (private package) and the e2e-aws `JourneyApp.sharedFile` property. The Photos journey in starkeep-apps imports `JourneyApp` but sets no `sharedFile`, so the harness rename breaks nothing there.
- `COMMON_DATA_DIGEST_SCOPE` keeps the value `"shared"`, and `commonDataObjectPrefix` still returns `shared/<userId>/`; both carry the one-line comment the plan asks for.
- Remaining "shared" in identifiers is ordinary (`sharedTime`, `sharedApp`, `sharedContentOf`, `fromSharedPage`, `sharedDirs`, `SHARED_SETTINGS`, `SHARED_ADDRESS_*`) or bound to a deployed name (`AllowCloudFrontSharedRead`, `SHARED_FILE_PATH_FUNCTION_CODE`, `SHARED_PATH_FN_NAME`), as the decision "names bound to stored names" and the step-4 decision "local names and abbreviations" state. No consumer in this repository imports an old export name.
- R34: the plan's risk-7 grep finds only compound names (`CommonData…`, `CommonRecord…`) and prose line wraps. No new file, folder or identifier is plain `common`.
- `@starkeep/common-data-api`: `package.json` carries the new name, version 0.11.0 (the last `@starkeep/shared-space-api` version on npm), `files` (`dist`, `README.md`), the same `exports` map, `publishConfig.access: public`, and the new `repository.directory` and `homepage`. The lockfile has no `shared-space-api` entry and holds the `packages/common-data-api` importer. The minor changeset makes the first release 0.12.0.

### 4. Test coverage

No concerns. The rename adds no behaviour; renamed tests keep their assertions. Each `# Test:` line that the diff adds names an existing file, and every part of each title appears in the file or its relative imports, except titles built from templates (`${app.appId}`, `%s`, `describe.each` tables), which predate the change.

### 5. Simplicity

No concerns. The change renames and moves code without adding a layer or an alias.

### 6. Scenarios

- `pnpm check:scenarios` and `pnpm check:scenarios:strict`: 1974 scenarios in 16 files, 0 errors.
- The skill's own checker refuses the folder because `scenarios/README.md` follows standard version 1 and the skill now checks version 2. The project's copy of the checker does not check test titles, so the review checked them with a script (question 4).
- The edited titles and steps (APP-LIFE-138, APP-LIFE-141, APP-LIFE-154, APP-LIFE-160, ACCESS-100, ACCESS-251, ACCESS-252, DRIVE-016, BYTES-032, SYNC-045, and the edited steps in `app-data.md`, `cloud-setup.md` and `common-data.md`) keep their actor's point of view and state the new copy word for word where a step quotes it. No `# Reviewed:` line existed to remove. Scenarios that name stored names (CLOUD-RUN-080, SHARED-215 to SHARED-217) keep them. Every remaining "shared" in scenario prose is ordinary or a stored name.
- starkeep-apps #90 changes 27 lines in six scenario files, and each line differs from the old one only in `shared-data.md` becoming `common-data.md`. All 22 `SHARED-` IDs it cites exist in core's `scenarios/common-data.md`. The PR head holds no other link to `shared-data.md`. Its links point at `blob/main`, so they resolve once #283 merges.

## Checks run

On 3875b919 (the head after the fixes):

- `pnpm format:check`: clean.
- `pnpm check:scenarios` and `pnpm check:scenarios:strict`: 0 errors.
- `pnpm changeset status --since=origin/main`: passes; minor for common-data-api, protocol-primitives, storage-adapter, storage-aurora-dsql, storage-sqlite and sync-engine; patch for admin-manifest, app-client, storage-fs and storage-s3.
- `pnpm turbo run lint typecheck --concurrency=2`: 54 of 54 tasks pass (one pre-existing lint warning: `apps/local-data-server/vitest.config.ts` is ignored).
- Unit tests of the packages the fixes touch, 2 workers: admin-web 679/0/0 (45 files), the local data server 66/0/0 (8 files), the cloud data server 838/0/0 (29 files).
