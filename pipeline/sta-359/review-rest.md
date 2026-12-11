# STA-359 review of the B17 remainder, B18, B19, B20 and the whole set

Reviewer rev-359-rest reviewed starkeep-core at `d682f3b5` and starkeep-apps at `401414c` on 2026-12-11. The review covers the open checks of `review-b17.md`, batches B18, B19 and B20, the scenario RESIDENCY-145, decisions D14 to D20, and one pass over all 146 rows.

## Findings

1. Six apps scenarios state another outcome than the one their question recommends, and only the two core scenarios with the same gap said so (defect in the scenario lines, fixed). D1 rests on the statement that every unclear scenario states the recommended behaviour. The six are PHOTOS-IMPORT-017, PHOTOS-IMPORT-043, PHOTOS-LIB-014, PHOTOS-LIB-061, PHOTOS-MOB-082 and PHOTOS-SHARE-061.
2. APP-LIFE-063 read `# Intent: confirmed` while owner question F80 asks what the scenario should say (defect, fixed). Section "Questions" of the `write-scenarios` skill marks a doubted scenario unclear before anyone asks.
3. PHOTOS-LIB-068 carries `@local @cloud`, and its only test runs on the local stack, with no coverage line (defect, fixed).
4. The BYTES-038 test cannot turn green through a change to the upload route (note, fixed with a comment). The gateway is an HTTP API (`protocolType: "HTTP"` in `packages/admin-installer/src/builtin-programs/cloud-data-server-program.ts`), and the AWS page "Choose between REST APIs and HTTP APIs" offers custom gateway responses only for REST APIs.

## Verdicts

Every verdict holds as it stood. No verdict is overturned.

- PHOTOS-LIB-068, PHOTOS-IMPORT-009, PHOTOS-PEOPLE-054 and PHOTOS-IMPORT-044 are confirmed. The unmarked run on the rebased tree failed all four on the claimed behaviour. PHOTOS-IMPORT-044 failed on the missing ffmpeg message and on the spinner of both tiles, and the play mark showed.
- RESIDENCY-145, and through it PHOTOS-IMPORT-045, is confirmed. The unmarked run printed "bytes of video originals here: expected 2097152 to be +0".
- BYTES-038 is confirmed from the saved report. The gateway answered 413 with `{"message":"Request Entity Too Large"}`, which is the platform's own error that STA-193 claims, and which names no limit. The run does not show the 6 MB threshold of the ticket, because the test sends 10 MiB, and the scenario lines do not claim it.
- APP-LIFE-170 is confirmed from the saved report and log. The log shows that the script deleted the functions and the roles of Probe and Drive, and the registry then listed both as installed. The `# Fails with:` and `# Defect:` lines name only that. No run has reached the check of the kept-data list, so the ticket comment must not claim anything about that list.
- PHOTOS-LIB-076 is confirmed from the results file. The "Cover image" section showed "Upload failed (413)", and no banner showed.
- PHOTOS-SHARE-061 is confirmed from the results file. The page's title was "Photos". The run stopped there, so the image check never ran.

## Does the product reach RESIDENCY-145's Given?

Yes, by code reading, and the test shows the data server's part.

- The phone makes no playable copy of a video (`photos-mobile/src/library.ts`), so the computer makes it.
- Photos' video stage takes every video that lacks a rung, whether or not the original is on the computer (`photos/src/derivation/sweep-set.ts`, `stageHasWork`).
- Photos reads the original through `file-url` with no purpose (`photos/src/derivation/engine/source-fetch.ts`), as the test does, and publishes a WebM canonical stand-in, the only type the platform allows for video.
- The test shows that a computer at its default ceilings receives the row without the original, and receives the stand-in.

## Decisions D14 to D20

- D14 stands, without an owner question. The extended `Then` of RESIDENCY-036 rules out a false reason. It does not choose what the report says instead, which files stay, or what the system keeps. The `# Defect:` line on `main` already named the same report as wrong, and RESIDENCY-035 reserves that reason for files whose cloud copy is unproved. No condition of section "Functional questions" of the `development-process` skill applies.
- D15, D16, D17, D18, D19 and D20 stand. Both branches contain the STA-356 heads that D17 names. RESIDENCY-145 appears in no other branch's scenarios. The saved teardown preview lists only `sktest` resources, skips the database of `sktest95`, and the teardown log ends with both live Cognito pools present.
- D18 raised F81 for the part that needs the owner.

## The whole set

- Every one of the 146 plan rows has a result: 144 confirmed, 1 disconfirmed (DRIVE-031) and 1 not exercisable (PHOTOS-MOBSYNC-020).
- The lines of the 14 tickets that name several scenarios do not contradict each other. STA-206 has two lines, in two repositories, for one core test (D18).
- One test decides two rows, APP-LIFE-290 and APP-LIFE-291, and their lines agree. No other test decides two rows.
- A text search for 18 of the confirmed messages found no passing test that still asserts one of them.

## Fixed

- Finding 1 (apps `142f73c`): a `# Note:` line on each scenario names the recommendation, in the wording that rev-359-b2b3 used for DRIVE-035 and DRIVE-044. `decisions.md`, D21, records the choice. The alternative, rewriting eight scenarios and tests to the recommendations, would change the options that the owner's question list quotes before the owner answers.
- Finding 2 (core `06294c94`): APP-LIFE-063 reads `# Intent: unclear F80`. The scenario already states F80's recommendation, so the tests stay.
- Finding 3 (apps `8cc448e`): a `# Coverage: partial.` line.
- Finding 4 (core `e2bf1a51`): a comment on the test, and a note in `results/B18.md`. A 413 from app-client's `signedFetch` before the bytes leave turns the test green.

## Declined

- PHOTOS-SHARE-061 keeps its image check, although Q91 recommends no photo. The scenario states the photo, D21 treats all eight rows alike, and removing the check here alone would leave the test short of its scenario.
- PHOTOS-LIB-076 sends slightly more than 10 MiB, above the gateway's own cap. The scenario says 10 MB, and an upload that avoids the one-request path passes at any size.

## For the shipper

- Move F80 to the repository questions with APP-LIFE-063 as its scenario, and F81 with RESIDENCY-145.
- The comment on STA-193 names the layer limit of finding 4. The comment on STA-164 says that the kept-data list is unobserved.
- The marked tier-2 run of the whole Photos suite is still open, with the `app-local/` link of PHOTOS-PEOPLE-054 in place.

## Checks done

- `npx vitest run --project integration --maxWorkers=2 __tests__/integration/stand-ins-residency.test.ts` in `apps/local-data-server/` at core `d682f3b5`: "20 passed | 1 expected fail (21)" as committed, and "1 failed | 20 passed (21)" without the marker.
- `STARKEEP_CORE_DIR=<this worktree at d682f3b5> pnpm --filter photos-web test:e2e photos-system-flows` at apps `401414c`, without the four markers: "4 failed", as listed under "Verdicts".
- `pnpm check:scenarios` after the fixes: core 1975 scenarios, apps 422 scenarios, 0 errors each.
- `pnpm --filter @starkeep/e2e-aws typecheck` after finding 4's comment: exit 0.
- The scenario lines of the four B17 and B20 rows, the two B18 rows, the two B19 rows and RESIDENCY-145 got the manual part of section "Review scenarios" of the `write-scenarios` skill.
- No cloud tier ran, because the review holds no environment lock.

Reviewed head, starkeep-apps: 401414c42f80bd5e9c6dcecdd2cba5552e165c81

Reviewed head: d682f3b5298ace160a31fb56fd3728ecfd133e6c
