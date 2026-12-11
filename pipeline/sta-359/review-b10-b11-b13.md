# STA-359 review of batches B10, B11 and B13

Fresh reviewer `rev-359-b10b11b13`, 2026-12-11. Scope: starkeep-apps commits `ba83fd9`..`a677dda` (B10), `e00b409` (B11) and `7e0752c` (B13) on `chore/sta-359-confirm-suspected-defects`, with the results files `pipeline/sta-359/results/B10.md`, `pipeline/sta-359/results/B11.md` and `pipeline/sta-359/results/B13.md`. The review ran the `write-self-code-review` skill in autonomous mode.

## Problems found

1. The PHOTOS-PEOPLE-061 test wrote an empty `photos/.vision/scan-worker.mjs` into the checkout when no build existed. Fixed.
2. The PHOTOS-PEOPLE-064 test skipped a click on the disabled sharing box and then waited two seconds for the box to read unchecked. The test never asserted the disabled state that the jsdom pattern asks for. Fixed.
3. The PHOTOS-PEOPLE-040 test waited until People had saved a second "Alice" group before it looked for a merge offer. A fix that offers the merge on screen before it saves the name would still fail the test. Fixed.
4. The PHOTOS-PEOPLE-029 test also asserted the Scan card's face count, which the scenario does not state. Fixed.
5. The 22 `# Fails with:` lines of the three batches joined the quoted test name with `›`, and their `# Test:` lines join it with `>`. Fixed.
6. The results files of B7, B8, B9, B10, B11 and B13 failed `prettier --check`. Fixed.

No verdict changed. Every confirmed row's test reaches the claimed path, and every unmarked failure shows the claimed behaviour.

## Verdicts

I turned every `it.fails` into `it` in the twelve touched test files at `67e7fe9` (temporarily, never committed) and ran `env -u NODE_OPTIONS npx vitest run --project unit --maxWorkers=2 <twelve files>` in `photos/`. The run printed "22 failed | 154 passed (176)". Each failure message matches the results tables' column "Failure message (unmarked run)". After the fixes, the marked run at `102d575` printed "154 passed | 22 expected fail (176)", and no `photos/.vision` folder exists in the worktree.

- B10 confirmed, 12 rows: PHOTOS-PEOPLE-002, 010, 017, 020, 023, 024, 027, 029, 034, 040, 046 and 049. Code reading backs each failure. `vision-panel.tsx` holds the "never sync" note. `routes/vision/people.ts` caps a group at `FACES_PER_PERSON = 60`. `PhotoViewer` resets `facesVisible` on every image change. `startScan` in `src/vision/scan-controller.ts` refuses with the derivation message while `isSweeping()` holds.
- B11 confirmed, 5 rows: PHOTOS-PEOPLE-052, 061, 063, 064 and 065. The sharing box in `vision-panel.tsx` is `disabled={busy || !status.config.faces.enabled}`. A probe that enabled the box while sharing was on (temporary, reverted) made the PHOTOS-PEOPLE-064 test pass. That probe shows that the test fails on the disabled box and not on its setup.
- B13 confirmed, 4 rows: PHOTOS-SHARE-051, 052, 053 and 059. B13 not exercisable, 1 row: PHOTOS-SHARE-061. `photos/src/static-handler.ts` serves the same static `index.html` for every `/p/` address, so the reason holds, and the plan moves the row to B19.
- The worker stand-ins still run the real code paths (extra check 2). Both controllers import `node:worker_threads` lazily, and `vi.mock` replaces that module for the dynamic import. In `vision-scan-controller.test.ts`, the stand-in replaces only the thread: the real scan controller, sweep controller and ingest watcher start, stop and restart it. In `vision-scan-publish.test.ts`, the stand-in loads the real `src/vision/engine/scan-worker.ts` in the test's thread. The worker's `parentPort.close()` at the end of a pass becomes the handle's `exit`, as a real worker thread's close does.
- Rewritten tests (problem 2 of the plan): the PHOTOS-PEOPLE-010 rewrite keeps the "Try again" button assertion. The two PHOTOS-PEOPLE-049 rewrites keep their group counts (3 in the clustering test, 2 in the route test). No other rewrite exists.

## 1. Are these the right problems, framed sensibly?

No concerns. Each test targets one claimed failure, and each `# Defect:` line states the observed text.

## 2. Are these functional changes the right solution?

No concerns. The batches change tests and scenario lines only. No file outside `__tests__/` and `scenarios/` changed.

## 3. Is the design sound?

- Finding 1 (defect, fixed in `7e4f85f`). `vision-scan-publish.test.ts` wrote an empty bundle at `workerBundlePath()`, which is `join(process.cwd(), ".vision", "scan-worker.mjs")`, so the file landed in `photos/.vision/`. The test now points `process.cwd()` at a temporary app folder, as the scan-controller tests already do. `src/vision/scan-controller.ts` and `src/derivation/sweep-controller.ts` hold the only `process.cwd()` reads under `src/vision`, `src/derivation` and `src/lib`. The unmarked failure stays the same.

## 4. Is the test coverage strong enough?

- Finding 2 (defect, fixed in `997f9d6`). The PHOTOS-PEOPLE-064 test now asserts that the sharing box is enabled before it clicks. The unmarked failure reads "the sharing checkbox is disabled: expected true to be false" at once, instead of after a two-second wait. The PHOTOS-PEOPLE-052 test already asserted that the detection box was enabled, so it now clicks directly, and the `clickAsMember` helper goes.
- Finding 3 (defect, fixed in `abebf8c`). The PHOTOS-PEOPLE-040 test now waits for the offer itself, by `confirm` or on screen. The results file says the test accepts an on-screen offer, and only this change lets an offer shown before the save pass.
- Finding 4 (defect, fixed in `b40b0f9`). The PHOTOS-PEOPLE-029 scenario states what People shows after a delete. The test no longer asserts `store.facesFound` from the status route. The `# Defect:` line drops "reads 2 photos" and the Scan card clause, because the run failed on the face list before it read either.

## 5. Is it as simple as it can be?

No concerns. The fixes remove the bundle bookkeeping flags, the `clickAsMember` helper and a 50-millisecond sleep.

## 6. Do the scenarios hold up?

- Finding 5 (defect, fixed in `102d575`). The coordinator's current pattern asks each `# Fails with:` line to quote the test name joined exactly as the cited `# Test:` line joins it. All 22 lines in B10, B11 and B13 now match their `# Test:` lines.
- `pnpm check:scenarios` and `pnpm check:scenarios:strict` at `102d575` printed "422 scenarios in 6 files; 0 errors." `npx tsc --noEmit` in `photos/` exited 0.
- Every new `# Test:` line carries `# Result: not run yet`.

## Fixed

- `7e4f85f`: the PHOTOS-PEOPLE-061 worker stub lives in a temporary app folder. The alternative was a stand-in for `existsSync`. A spied `process.cwd()` matches the B10 tests and touches no file-system module, so it won.
- `997f9d6`: the PHOTOS-PEOPLE-064 test asserts the disabled state. The alternative was to keep the helper and shorten its wait. The explicit assertion follows the coordinator's jsdom pattern and names the defect in the failure, so it won.
- `abebf8c`: the PHOTOS-PEOPLE-040 test waits for the offer. The alternative was a `# Note:` that limits the accepted fix shapes. The scenario sets no order between the save and the offer, so the test should set none either.
- `b40b0f9`: the PHOTOS-PEOPLE-029 test asserts People only. The alternative was a new Scan card scenario. The scenario catalog decides that, not this feature.
- `bf77658`: the PHOTOS-PEOPLE-064 `# Fails with:` line records the new message.
- `102d575`: the `# Fails with:` lines quote names as their `# Test:` lines do.
- Core results files: `prettier --write` on B7, B8, B9, B10, B11 and B13. Prettier strips the spaces inside a code span such as `` ` › ` ``, so the B7 and B11 notes now say "with a space on each side" in words. B10 and B11 gain notes on the review's changes, and B11's PHOTOS-PEOPLE-064 row gains the new failure message.

## Declined

- The PHOTOS-PEOPLE-063 test waits for the shared `faces` label of "beach.jpg" to read empty before it looks for the "too long" message. The wait marks the end of the label write. The scenario says the name is too long to share, so any fix leaves the name out of the label, and the wait holds for every fix the scenario allows.
- The PHOTOS-SHARE-051 and PHOTOS-SHARE-059 tests wait five seconds of real time. The B8 and B9 review accepted the same wait for a retry with backoff, and fake timers would need the page's React tree to cooperate.
- The PHOTOS-PEOPLE-020 and 024 tests encode one fix shape, a scan that starts when a sweep ends. The B10 results file says so, and decision D1 lets the fix change the test in the same commit.
- The touched test files fail `prettier --check`, as most existing test files in `photos/__tests__/` do. starkeep-apps has no Prettier config and no format command, so formatting them would only add noise.

## For the user

None.

## Patterns for the remaining batch implementers

- Point `process.cwd()` at a temporary folder (`vi.spyOn(process, "cwd")`) when a product path is relative to the app's directory, such as a worker bundle. Never write a stand-in file into the checkout, even when it is removed afterwards.
- Do not wait for an intermediate state that a valid fix might skip, such as a save before an offer. Wait for the scenario's outcome itself.
- Prettier strips the spaces inside a code span, so write a spaced separator in words, not as `` ` › ` ``.

Reviewed head: 102d575703c3d40dc5a1422746b7febe1e839292
