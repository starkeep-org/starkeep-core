# STA-359 step 7: the shipper's runs and fixes

## Problems found

1. The marks tool wrote marks from runs that it logged as inconclusive, in both repositories (fixed, `decisions.md`, D24).
2. The app-client shell suite wrote no JSON report, so its 13 tests never reached a mark (fixed in `packages/app-client/playwright.shell.config.ts`).
3. Eleven `# Test:` lines in starkeep-apps joined Vitest group names with `›`, so the marks tool found no result for them (fixed in `scenarios/photos-import-and-processing.md`).
4. Two `it.fails` tests in `packages/sync-engine/__tests__/exchange-round-findings.test.ts` named no ticket, and no ticket existed for their finding. Both now name STA-364.
5. The tier-3 journey counted its two expected failures as failed steps, so the green extended run on 83205b52 left `sktest` up (fixed, `decisions.md`, D25).
6. The uninstall test of `photos/e2e/photos-platform.spec.ts` fails, because it waits for a native confirm dialog that admin-web no longer shows. STA-362 tracks the stale test. The failure stopped the two tests after it: "reinstall re-exposes the shared photos; captions are gone" and "a corrupted HMAC secret turns into 401s". No scenario cites any of the three tests.
7. Chromium timed out once in `packages/app-client/__tests__/browser/offline.test.ts`, "relays a second tab's calls through the leader, and hands the copy over when the leader closes", while other suites ran on the same machine. The same suites passed alone on the same commit. The cause is unknown, and the coordinator's ticket file holds a ticket text.

## Runs

| Repository | Commit   | Command                                                                                          | Result                                              |
| ---------- | -------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| core       | 0e63bd4a | `STARKEEP_BROWSERS=chromium,firefox pnpm scenario-marks browser --workers 2`                     | 370 passed, 0 failed, 1 skipped                     |
| core       | 0e63bd4a | `pnpm scenario-marks unit --workers 2`                                                           | 6466 passed                                         |
| core       | 0e63bd4a | `pnpm scenario-marks integration --workers 2`                                                    | 1097 passed                                         |
| core       | 0e63bd4a | `pnpm scenario-marks example-app-unit --workers 2`                                               | 230 passed                                          |
| apps       | df32e8b  | `pnpm scenario-marks unit --workers 2`                                                           | 2306 passed, 0 failed, 5 skipped                    |
| apps       | df32e8b  | `pnpm scenario-marks integration --workers 2`                                                    | 74 passed, 0 failed, 15 skipped                     |
| apps       | df32e8b  | `pnpm scenario-marks android`, after `pnpm --dir photos-mobile prebuild`                         | 41 passed                                           |
| core       | 83205b52 | `STARKEEP_AWS_TEARDOWN=all pnpm scenario-marks aws` on `sktest` in us-west-2                     | 171 passed; the stack stayed up (item 5)            |
| apps       | d97b16d  | `pnpm scenario-marks e2e`                                                                        | 21 passed, 1 failed (item 6), 2 skipped             |
| apps       | 5d64659  | `STARKEEP_AWS_TEARDOWN=all pnpm scenario-marks aws` on `sktest` in us-west-2, with core 197c84ed | 63 passed, 0 failed, 1 skipped; the stack came down |
| core       | 197c84ed | `pnpm test:e2e`                                                                                  | 45 passed                                           |
| core       | 197c84ed | `pnpm --dir example-app run test:e2e`                                                            | 30 passed, 11 skipped                               |

No cloud run failed a test on a 429 or a 503. After both teardowns, a search found no `sktest` resource, and the live deployment answered its health check with its Cognito pools, database and functions in place.

Every commit in this table predates the rebase of the core branch onto `main` (`decisions.md`, D26).

The passed counts include the expected failures, which Vitest, Jest and JUnit report as passed.
