# STA-359 review of batches B12 and B14

Fresh reviewer `rev-359-b12b14`, 2026-12-11. Scope: starkeep-apps commits `cfd761e`..`a7f2eaf` (B12) and `acb3955`..`286f30f` (B14) on `chore/sta-359-confirm-suspected-defects`, read at `102d575`, with the results files `pipeline/sta-359/results/B12.md` and `pipeline/sta-359/results/B14.md`. The review ran the `write-self-code-review` skill in autonomous mode.

## Problems found

1. None of the 13 B12 `# Test:` lines matched a test result. The lines joined each Vitest group and title with " › ", and the marks tool keys a Vitest result as "group > title". The shipper's marks run would have listed all 13 lines as "no result". Fixed.
2. The PHOTOS-MOBSYNC-003 test counted any text that matched `/older|earlier/i` as an offer of the older photos. The pattern also matches "folder" and "placeholder", so unrelated text could pass the test. Fixed.

No verdict changed. Every confirmed row's test reaches the claimed path, and every unmarked failure shows the claimed behaviour.

## Verdicts

I turned every `it.fails` and `it.failing` into `it` in temporary copies of the touched test files (never committed) and ran them with a throwaway config that sets `chaiConfig: { truncateThreshold: 0 }`.

- B12 confirmed, 13 rows: PHOTOS-SHARE-005, 007, 015, 016, 017, 021, 025, 026, 041, 043, 044, 045 and 046. `env -u NODE_OPTIONS npx vitest run --project unit --maxWorkers=2` on the two copies in `photos/` printed "13 failed (13)", and each message matches the B12 table. Code reading backs each failure. The "New album" input in `albums-view.tsx` has no `maxLength`, and its submit handler lets a failed save escape through `try`/`finally`. `useAlbums().remove` stops a link only when the link list loaded, so a computer that opened Photos offline deletes the album and never stops the link.
- B14 confirmed, 9 rows: PHOTOS-MOBSYNC-003, 004, 006, 009, 017, 023, 027, 030 and 033. Vitest in `photos-mobile/` printed "4 failed | 115 passed (119)", and Jest printed "5 failed, 5 total". Each message matches the B14 table.
- B14 not exercisable, 1 row: PHOTOS-MOBSYNC-020. `env -u NODE_OPTIONS CI=1 pnpm --dir photos-mobile prebuild` and then `env -u NODE_OPTIONS pnpm --dir photos-mobile test:android` ended in "BUILD SUCCESSFUL". The JUnit report lists the PHOTOS-MOBSYNC-020 test as passed, with 0 failures in 8 tests. The job graph in `src/work/job-graph.ts` asks no job for charging, so no cheaper tier shows the claim either. The kept `# Review:` line carries the plan's reason and the test's name. The JVM name follows the README's rule for JUnit names.
- Rewritten test (problem 2 of the plan): "still defers a still above the ceiling" asserted only the claimed failure, so the rewrite to the 70 MB panorama keeps no assertion of it. The test fakes the file size the same way as the file's existing `oversized()` helper. PHOTOS-MOBSYNC-027 needed no rewrite, because the existing test feeds a home Wi-Fi network with no metering fact.
- The marked runs, with JSON reports, passed every test: 13 of 13 in the B12 files, 119 of 119 in B14's Vitest files and "5 passed, 5 total" in its Jest files after the fixes. Vitest reports an expected failure that fails as passed. A script that feeds the JSON reports to the marks tool's `readReports` matched every B12 and B14 `# Test:` line to a result after the fix.

### Extra check 1: the fake data plane follows core

Each rule that a B12 failure rests on matches starkeep-core `origin/main` (`fc48a6a5`):

- `planLabelWrites` in `packages/protocol-primitives/src/records/labels.ts` counts the 32-value cap over stored and incoming values, and refuses the whole batch with status 400. `routes.ts` in `shared-space-api` and the local data server wrap the refusal as `{ error: "InvalidLabelWrite", detail }`. Photos' `changeMembers` sends both photos in one batch, so the real platform also adds neither photo (PHOTOS-SHARE-016).
- SHARED-061 in core's `shared-data.md` states that a label write leaves the record's version alone, and three tests back it. Photos takes album membership from each photo's labels, and its change-event refresh asks for records changed after its cursor. A label that arrives by sync therefore never reaches the open album (PHOTOS-SHARE-025). The results file names the one assumption, that the local data server sends a change event for such a label.
- The local data server's duplicate check in `apps/local-data-server/server.ts` answers `{ record, deduped: true }` with `renderRecord`, which carries no labels (PHOTOS-SHARE-015). The real check also matches the parent and the file name, and the test's file name matches the stored one.
- `forwardToCloud` answers 503 "Cloud is not configured (no apiGatewayUrl / STARKEEP_CLOUD_URL)" with no cloud URL (PHOTOS-SHARE-043). The cloud's `GET /data/public-shares` answers `{ publicShares, mayPublish }`, the shape the fake gives (PHOTOS-SHARE-044). An offline computer gets a 503 or a 502 from the local data server, depending on whether its sign-in can refresh. Either answer leaves Photos' link list unavailable, so PHOTOS-SHARE-021 takes the same path under both.

### Extra check 2: the `authorizePhotosRoute` mock in the cloud tests

The mock cannot hide a session cause. In both cloud tests, the fake gateway turns the failing request away with 503 before Photos' route runs, so `authorizePhotosRoute` never runs for the request that fails. The mock serves only the setup requests: the library, the album list and the link list. A session failure there would break the setup steps, which the tests assert before the failing action, and not the missing message.

### Extra check 3: the faked `importQuietly` and `isMetered`

- PHOTOS-MOBSYNC-004: the fake imports at most 60 per call, as the library's `importQuietly` does through `FOREGROUND_IMPORT_LIMIT` in `use-library.ts`. The failure comes from `useForegroundWork`, which imports once when the node opens, once on a return and once per camera-roll change. The 30-second timer only syncs.
- PHOTOS-MOBSYNC-033: the failure does not depend on the fake's import. `planCatchUp` refuses a pass within a minute of the last one, so `importQuietly` is never called after the return. The hook drops its camera-roll observer in the background, so the photo taken there fires nothing, as on a phone.
- PHOTOS-MOBSYNC-030: `node.sync` downloads files unless it gets `downloadFiles: false`. Neither the mobile node nor the sync engine reads the disk, and `autoSync` passes the flag only on a metered connection.
- PHOTOS-MOBSYNC-027: the product never reads `isMetered`. `readNetwork` in `device-state.ts` counts every `WIFI` network as unmetered through `UNMETERED_TYPES`, and its own comment names the hotspot gap. The field only stands for the fact a fix will read.

### Extra check 4: PHOTOS-MOBSYNC-020

The JVM test asserts that the work request triggers on images and video and asks for no network, charging, battery level or idle phone. It passes, so the plan's rule keeps the `# Review:` line with the reason. The scenario gets no `# Test:` line, because a pass cannot decide the scenario.

## 1. Are these the right problems, framed sensibly?

No concerns. Each test targets one claimed failure, and each `# Defect:` line states the observed text.

## 2. Are these functional changes the right solution?

No concerns. The batches change tests, a test helper and scenario lines only. The B14 Kotlin change renames one test and adds one assertion.

## 3. Is the design sound?

No concerns. The whole-page B12 tests run Photos' real routes, hooks and data client, and the fake data plane follows the platform's rules (extra check 1).

## 4. Is the test coverage strong enough?

- Finding 2 (defect, fixed in `fc6c700`). The PHOTOS-MOBSYNC-003 test now matches `/\b(older|earlier)\b/i`. The unmarked failure stays "Expected: not {"inSettings": 0, "onTheGrid": 0}".

## 5. Is it as simple as it can be?

No concerns.

## 6. Do the scenarios hold up?

- Finding 1 (defect, fixed in `13b51ca`). The 13 B12 `# Test:` lines and their `# Fails with:` lines now join the Vitest group and title with " > ", as section "Metadata lines" of the apps `scenarios/README.md` asks. The checker accepts both joins, so `pnpm check:scenarios` did not catch the mismatch. The B12 results table uses the new names.
- `pnpm check:scenarios` and `pnpm check:scenarios:strict` at `fc6c700` printed "422 scenarios in 6 files; 0 errors." `pnpm --dir photos-mobile typecheck` exited 0.
- Every new `# Test:` line carries `# Result: not run yet`.

## Fixed

- `13b51ca`: the B12 names use " > ". The alternative was to teach the marks tool to accept either join. The README names one join per runner, and B14 and the other batches follow it, so the scenario lines changed.
- `fc6c700`: the PHOTOS-MOBSYNC-003 test matches whole words. The alternative was to look for a button. The scenario says only that Photos offers a way, so a pressable text could carry the offer, and a role query would bind the fix to one widget.
- Core results files: notes in B12 and B14 on the two fixes, and the B12 table's names.

## Declined

- The PHOTOS-MOBSYNC-030 test asserts that no sync of the open app downloads a file. The scenario allows growth of "a few megabytes at most", so the test is stricter than the scenario for a fix that downloads within a small budget. The job graph already stops `fetch-blobs` on low storage (`requiresStorageNotLow`), so the test applies the product's own background rule to the open app. The `# Coverage:` line says what the test checks, and decision D1 lets a fix with a budget change the test.
- The B12 tests wait for six 30-millisecond rounds (`settle`) after each step. All routes and the fake data plane run in process, so each round drains the pending promises. The rounds are a fixed count, not a wait for a remote answer.
- The B12 `# Fails with:` lines keep Vitest's truncated messages. Each `# Defect:` line holds the observed text in full, and the B12 notes give the full text for PHOTOS-SHARE-016.
- The PHOTOS-SHARE-021 test opens Photos while the computer is offline, so the link list never loads. A page that loaded the list before the network dropped takes another path: `remove` tries to stop the link first and throws, so the album stays. Both paths fail the scenario. The test's path shows the claimed failure, so the test stays.

## For the user

None.

## Patterns for the remaining batch implementers

- Join a Vitest test's groups and title with " > " in a `# Test:` line, and Jest's and JUnit's with " › ", as the apps README says. The checker accepts either join, so only the marks tool shows the mismatch. To check a line, feed the run's JSON report to `readReports` in `scripts/scenario-marks.mjs` and look up the line's reference.
- Match a word with word boundaries (`\b`) when a test looks for a word in a screen's text.

Reviewed head: fc6c700f33ba7389d86e8fdd80eee1131c76d1a6
