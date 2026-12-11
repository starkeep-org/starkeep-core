# STA-359 review of batches B8 and B9

Fresh reviewer `rev-359-b8b9`, 2026-12-11. Scope: starkeep-apps commits `2a33f0e`..`6f8c869` (B8) and `b9faceb`..`b2718e9` (B9) on `chore/sta-359-confirm-suspected-defects`, with the results files `pipeline/sta-359/results/B8.md` and `pipeline/sta-359/results/B9.md`. The review ran the `write-self-code-review` skill in autonomous mode.

## Problems found

1. The PHOTOS-LIB-017 test rendered the local page, although the scenario is tagged `@cloud` only. The local page listens on the live stream, and cloud Photos polls the library every 30 seconds instead. Fixed.
2. The rewritten "date sections" test lost part of a correct assertion. The old assertion listed every heading and so pinned the number of sections. The rewrite checked only the first two headings and the last section. Fixed.
3. The PHOTOS-LIB-053 test pinned the grid's current wording "safe and unmodified". PHOTOS-IMPORT-035 asks for "safe and unchanged", so the fix for STA-202 would have failed this test after STA-212 was fixed. Fixed.
4. The PHOTOS-IMPORT-044 review line said that no test can run a derivation pass without ffmpeg. A local-stack run with ffmpeg off the path can. Fixed.

No verdict changed. Every confirmed row's test reaches the claimed path, and every unmarked failure shows the claimed behaviour.

## Verdicts

I removed every `it.fails` marker from the eleven touched test files at `b2718e9` (temporarily, never committed) and ran:

- `env -u NODE_OPTIONS npx vitest run --project unit --maxWorkers=2 <ten files>` in `photos/`, which printed 21 failures.
- `env -u NODE_OPTIONS npx vitest run --maxWorkers=2 __tests__/info-fields.test.ts` in `photos-mobile/`, which printed 1 failure.

Each failure message matches the results tables' column "Failure message (unmarked run)". The verdicts below hold.

- B8 confirmed, 10 rows: PHOTOS-IMPORT-004, 005, 016, 017, 023, 032, 035, 036, 041 and 043. Code reading backs each failure. `starkeepTypeFromFilename` falls back to `image/jpeg`, and the chooser's `accept` lists only `IMAGE_EXTENSIONS`. `run` in `src/lib/on-demand-derivation.ts` never retries a non-OK answer. `photo-thumbnail.tsx` holds the "fix this automatically" text.
- B8 not exercisable, 3 rows: PHOTOS-IMPORT-009, 044 and 045. Code reading backs each reason. Nothing in starkeep-apps calls `runImport`, the only caller of `findLivePhotoPairs`. `deriveOneVideo` in `src/derivation/engine/derive-worker.ts` builds `createFfmpegTools()` inside a bundled worker thread that needs data-plane credentials. The Storage page belongs to core. Decision D11 already routes these rows to B17 and B20.
- B9 confirmed, 11 rows: PHOTOS-LIB-002, 012, 013, 014, 017, 018, 019, 052, 053, 061 and 066. A probe test showed that `vi.stubEnv("TZ", …)` and `process.env.TZ = …` change the zone inside a Vitest jsdom worker, from `America/New_York` (offset 300) to `Asia/Tokyo` (offset -540). The zone-based tests for PHOTOS-IMPORT-016, PHOTOS-LIB-012 and PHOTOS-LIB-013 can therefore pass once the product is fixed.
- Rewritten tests (problem 2): the PHOTOS-IMPORT-041 rewrite keeps all three earlier assertions: the player is gone, the note shows, and the poster shows. The PHOTOS-IMPORT-035 rewrite keeps the "safe" assertion as `/photo itself is safe/i`, which matches today's "safe and unmodified" and the scenario's "safe and unchanged". The "date sections" rewrite now keeps the section count (problem 2 above).

## 1. Are these the right problems, framed sensibly?

No concerns. Each test targets one claimed failure, and each `# Defect:` line states the observed text.

## 2. Are these functional changes the right solution?

No concerns. The batches change tests and scenario lines only. `git diff e0eda6a..b2718e9 --stat` lists no file outside `__tests__/` and `scenarios/`.

## 3. Is the design sound?

- Finding 1 (defect, fixed in `fad3309`). The PHOTOS-LIB-017 test in `photos/__tests__/photos-app-library-errors.test.tsx` answered the runtime config with `{}`. With that answer, `getFreshnessStrategy` in `src/lib/usePhotoFreshness.ts` picks the live-stream strategy of the local page. The scenario is `@cloud`, and the cloud page polls every 30 seconds. The test now sets a gateway URL for this one test. The unmarked run still fails with `expected '/api/photos/library failed: 503 {"mes…' to be null`. A second probe run, with the assertions swapped, showed no tiles within the 4.5-second window. The `# Defect:` line's "and no photos" therefore stands.

## 4. Is the test coverage strong enough?

- Finding 2 (defect, fixed in `ab3227b`). `capture-order.test.tsx` › "date sections › follows the order the page arrived in rather than sorting the days" now asserts `sectionHeadings()` equal to `["September 10, 2026", "September 9, 2026", headingOf("c")]`. The test still leaves the undated record's heading text to PHOTOS-LIB-014.
- Finding 3 (defect, fixed in `e009143`). `photo-viewer-skeleton.test.tsx` › "PhotoViewer with a photo nothing here can read › says it cannot be displayed and offers the grid's explanation (PHOTOS-LIB-053)" now matches `/photo itself is safe/i`. The unmarked run still fails on the skeleton.

## 5. Is it as simple as it can be?

No concerns. The new shell-level tests in `add-photo.test.tsx` and `photos-app-library-errors.test.tsx` repeat the albums mock and the `OnScreenObserver` class. Two copies read more simply than a shared helper.

## 6. Do the scenarios hold up?

- Finding 4 (defect, fixed in `ba7dcb7`). The PHOTOS-IMPORT-044 `# Review:` line now says "no unit test can run a pass without ffmpeg".
- `pnpm check:scenarios` and `pnpm check:scenarios:strict` at `ba7dcb7` printed "422 scenarios in 6 files; 0 errors." `npx tsc --noEmit` in `photos/` exited 0.
- Every new `# Test:` line carries `# Result: not run yet`, by criterion 8 as the coordinator changed it.
- Each `# Coverage: partial.` line names what no test asserts: PHOTOS-LIB-002, 017, 019, 052 and 066.

## Fixed

- `fad3309`: the PHOTOS-LIB-017 test now runs the cloud page. The alternative was a `# Coverage: partial.` line that names the local page. The cloud setting costs one line and matches the scenario's only tag, so it won.
- `ab3227b`: the "date sections" test keeps its section count. The alternative was to leave the narrower check. Criterion 2 and the brief ask a rewrite to keep every correct assertion, so the full list won.
- `e009143`: the PHOTOS-LIB-053 test checks the shared wording. The alternative was to compare the viewer's text with the grid's dialog text in the same test. That comparison needs a second render, and the shared phrase already matches the B8 tests for STA-202.
- `ba7dcb7`: the PHOTOS-IMPORT-044 reason names the unit tier.

After the fixes, the ten `photos/` files printed "45 passed | 21 expected fail (66)" at `ba7dcb7`. `photos-mobile/__tests__/info-fields.test.ts` printed "6 passed | 1 expected fail (7)".

## Declined

- B9's `# Fails with:` lines name the test as `<describe> > <name>`, without the file. B8's lines use `<file> › "<describe › name>"`. The standard's `<test>` sets no form, the checker accepts both, and each scenario cites one test, so each line is unambiguous. Rewriting the lines would only make them uniform. I recommend that the coordinator name one form for the remaining batches (see "Patterns").
- The PHOTOS-IMPORT-032 test asserts that Photos asked for the preview more than once, beside the outcome that the tile shows the preview. The fake server makes a preview only when asked, as the cloud's on-demand derivation does. So the outcome needs a second request in any case, and the count gives the readable failure.
- The PHOTOS-LIB-017 test waits 4.5 seconds of real time. The wait stands for "a moment later than usual" and gives a retry with backoff time to succeed. A fake clock would shorten the run, but it would need the React shell to cooperate with fake timers, and the file passes in about 5 seconds.

## For the user

None.

## Patterns for the remaining batch implementers

- Set the runtime config to match the scenario's tag. A `@cloud` scenario needs `apiGatewayUrl`, which turns on polling and on-demand derivation. A `@local` scenario needs `{}`.
- When a rewrite narrows an assertion, keep its count and order parts.
- Do not pin UI wording that another confirmed defect will change. Assert the wording that both scenarios share.
- Write `# Fails with:` lines as `<file> › "<describe › name>": <failure>`, as B8 does.

Reviewed head: ba7dcb75152614bea938bfc9cc3841f581c0002e
