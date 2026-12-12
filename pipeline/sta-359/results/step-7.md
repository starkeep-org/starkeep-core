# STA-359 step 7: the shipper's runs and fixes

## Problems found

1. The marks tool wrote marks from runs that it logged as inconclusive, in both repositories (fixed, `decisions.md`, D24).
2. The app-client shell suite wrote no JSON report, so its 13 tests never reached a mark (fixed in `packages/app-client/playwright.shell.config.ts`).
3. Eleven `# Test:` lines in starkeep-apps joined Vitest group names with `›`, so the marks tool found no result for them (fixed in `scenarios/photos-import-and-processing.md`).
4. Two `it.fails` tests in `packages/sync-engine/__tests__/exchange-round-findings.test.ts` name no ticket. No ticket ID appears for their finding in either repository, in `specs/exchange-round/` or in the working documents, and the session had no Linear connection to search. The ticket text waits in the coordinator's ticket file.

## Runs

| Repository | Commit   | Command                                                                      | Result                           |
| ---------- | -------- | ---------------------------------------------------------------------------- | -------------------------------- |
| core       | 0e63bd4a | `STARKEEP_BROWSERS=chromium,firefox pnpm scenario-marks browser --workers 2` | 370 passed, 0 failed, 1 skipped  |
| core       | 0e63bd4a | `pnpm scenario-marks unit --workers 2`                                       | 6466 passed                      |
| core       | 0e63bd4a | `pnpm scenario-marks integration --workers 2`                                | 1097 passed                      |
| core       | 0e63bd4a | `pnpm scenario-marks example-app-unit --workers 2`                           | 230 passed                       |
| apps       | df32e8b  | `pnpm scenario-marks unit --workers 2`                                       | 2306 passed, 0 failed, 5 skipped |
| apps       | df32e8b  | `pnpm scenario-marks integration --workers 2`                                | 74 passed, 0 failed, 15 skipped  |
| apps       | df32e8b  | `pnpm scenario-marks android`, after `pnpm --dir photos-mobile prebuild`     | 41 passed                        |

The passed counts include the expected failures, which Vitest, Jest and JUnit report as passed.
