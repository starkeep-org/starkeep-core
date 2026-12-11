# STA-359 review of batches B15 and B16

Fresh reviewer `rev-359-b15b16`, 2026-12-11. Scope: starkeep-apps commits `a77b128`..`dfdc9e7` (B15) and `e8b2211`..`ff11b8d` (B16) on `chore/sta-359-confirm-suspected-defects`, read at `ff11b8d`, with the results files `pipeline/sta-359/results/B15.md` and `pipeline/sta-359/results/B16.md`. The review ran the `write-self-code-review` skill in autonomous mode.

## Problems found

1. The PHOTOS-MOB-030 and PHOTOS-MOB-034 tests required a download attempt (`expect(host.onFetchRendition).toHaveBeenCalled()`) and read the screen after a fixed five seconds. A fix that checks the network before it downloads, or shows its message later, would fail them. The tests also said "no network connection" only through the viewer host, so a fix that asks `expo-network` would have seen whatever the jest-expo default answers. Fixed.
2. The PHOTOS-MOB-112 test signalled the reconnect only by reopening `HomeScreen`, and read the link after five rounds of `act`. A fix that stops the link when the network listener fires, or when Photos returns to the foreground, would fail the test. Fixed.
3. The PHOTOS-MOB-064 test looked for the step only on the sign-in screen and in Settings, and required the message to hold a control's label verbatim. A "Reset library" control named by the words "reset this phone's library" would not count, and a step on the grid's menu would not be found. Fixed.

No verdict changed. Every confirmed row's test reaches the claimed path, and every unmarked failure shows the claimed behaviour.

## Verdicts

I turned every `it.fails` and `it.failing` into `it` in temporary copies of the touched test files (never committed), and ran the Vitest copies with a throwaway config that sets `chaiConfig: { truncateThreshold: 0 }`. All commands ran in `photos-mobile/` at `ff11b8d` unless named.

- B15 confirmed, 13 rows. Vitest on the copies of `session.test.ts` and `mobile-node-sync.test.ts` printed "7 failed | 41 passed (48)", and each message equals the B15 table's message: PHOTOS-MOB-057, 058, 059, 060, 074, 077 and 088. Jest on the copies of `account-messages.test.tsx` and `settings-screen.test.tsx` failed the six B15 tests, PHOTOS-MOB-064, 066, 067, 076, 080 and 082, each with the table's message.
- B16 confirmed, 6 rows. Jest on the copies of `open-photo.test.tsx`, `viewer-caption.test.tsx` and `album-delete-offline.test.tsx` failed PHOTOS-MOB-018, 030, 034, 042, 044 and 112, each with the table's message. The unmarked runs after each fix commit showed the same messages.
- PHOTOS-MOB-074: code reading confirms the claimed path. The published `@starkeep/sync-engine` uploader calls `pause()` on any presign error ("presign batch failed; pausing"), and `describeUploads` reads the paused state as "Waiting for the network". The real `HttpObjectStorageAdapter` throws on a 503 presign answer, so the test's stand-in meets the same branch.
- The marked runs after the fixes, with JSON reports, passed every test: Vitest 48 of 48, Jest "30 passed, 30 total" over the six touched Jest files. A script that feeds both reports to `readReports` in `scripts/scenario-marks.mjs` matched all 19 B15 and B16 `# Test:` lines to a result, each passing with `expected: true`.

### Extra check 1: PHOTOS-MOB-061 kept its coverage

The test "signing in > refuses an account with no data library, ends its sign-in, and keeps nothing" kept its name and all four assertions: the `NoDataLibraryError` refusal, the revoked refresh token, no key registration and an empty store. Its account moved from the admins group to no group, which is the account PHOTOS-MOB-061's `Given` describes ("no cloud operator rights and does not belong to the data group"). The old input was the PHOTOS-MOB-088 account, so a fix of STA-235 would have broken the old test. PHOTOS-MOB-061 has no `# Test:` line before or after the batch, so no scenario line changed. The rewrites of the PHOTOS-MOB-057 and PHOTOS-MOB-060 tests keep their refusal: the first turns a resolved sign-in into "signed in", which fails the match, and the second still uses `rejects.toThrow`.

### Extra check 2: tests that assume the fix's shape

- PHOTOS-MOB-030 and 034: fixed by finding 1. Each test now reports no network through `expo-network`'s native module as well as through the host, and waits up to 30 virtual seconds, a quarter second at a time, for the scenario's message. A probe in a temporary copy confirmed that `Network.getNetworkStateAsync()` answers the mocked state. A fix that adds a network field to `ViewerHost` still has to set it in `offlineHost`, because the type check requires the field; no test can pass a field that does not exist yet.
- PHOTOS-MOB-112: fixed by finding 2. On the reconnect the test fires the `expo-network` listeners and an `AppState` change to "background" and then "active", settles, reopens `HomeScreen`, and waits with `waitFor` for the link to stop. A probe in a temporary copy confirmed that a listener added through `Network.addNetworkStateListener` and one added through `AppState.addEventListener` both receive the events. One fix shape stays uncovered: a fix that stops the link only after a foreground sync. The test mocks `useForegroundWork`, and running the real hook needs the node, library and device fakes of `settings-screen.test.tsx`. The B16 notes now say so.
- PHOTOS-MOB-064: fixed by finding 3. A temporary "Reset this phone's library" control in Settings (production file restored, never committed) made the marked test report "Failing test passed even though it was supposed to fail", so a fix of that shape passes.
- PHOTOS-MOB-059: the test passes a fix that probes the authorize URL, because the fake answers it with the managed login page's 302 to its error page. A fix that reads a new discovery field needs the fake's discovery answer to grow, as the B15 notes say. No test can supply a field that the deployment does not define yet.

### Extra check 3: the ThumbHash test

"the viewer's stage › never draws a ThumbHash, even for a page with no bytes here" lost only its wording assertion. It keeps `check()` twice, the empty layer list before the fetch, the fetched layer after it, and the null placeholder on every layer.

## 1. Are these the right problems, framed sensibly?

No concerns. Each test targets one claimed failure, and each `# Defect:` line states the observed text.

## 2. Are these functional changes the right solution?

No concerns. The batches change tests and scenario lines only, and add no seam.

## 3. Is the design sound?

No concerns. The sign-in tests run the real `signInPhone`, and the Settings, sign-in and grid tests run the real screens, with the real `useForegroundWork` where a row depends on a sync.

## 4. Is the test coverage strong enough?

- Finding 1 (defect, fixed in `ff0a91b`). The unmarked failures stay "Expected value: "This photo is not on this phone. Connect to a network to view it.", Received array: ["This record’s bytes are not on this device.", "Back", "Photo info"]" and "Received array: ["Back", "Play", "Photo info"]".
- Finding 2 (defect, fixed in `49a64df`). The unmarked failure stays "Expected: [], Received: ["4de58a3c4d2a33014de58a3c4d2a3301"]".
- Finding 3 (defect, fixed in `bc9981a`). The unmarked failure stays `"stepsTheMessageNames": []`. A first version of the fix unmounted with `cleanup()` and crashed the test with "Can't access .root on unmounted test renderer", which the marked run reported as an expected failure. The unmarked run caught it, and the commit unmounts Settings through its own render result.

## 5. Is it as simple as it can be?

No concerns.

## 6. Do the scenarios hold up?

- `pnpm check:scenarios` and `pnpm check:scenarios:strict` at `bc9981a` printed "422 scenarios in 6 files; 0 errors." `pnpm --dir photos-mobile typecheck` exited 0, and prettier with core's `.prettierrc` reports the three changed test files as formatted.
- Every new `# Test:` line carries `# Result: not run yet`. The `# Coverage: partial.` lines on PHOTOS-MOB-057, 058, 059, 060, 067, 074, 077, 088 and 112 name what no test asserts. The fixes changed no failure message, so the `# Fails with:` lines stand.

## Fixed

- `ff0a91b`: PHOTOS-MOB-030 and 034 wait for the scenario's message and report no network through `expo-network`. The alternative was to keep the download assertion as proof that the test reaches the claimed path. The unmarked run already shows that path in its received text, and the assertion would fail a fix that checks the network first.
- `49a64df`: PHOTOS-MOB-112 sends the network and foreground events before it reopens the screen. The alternative was to run the real `useForegroundWork` as well. That needs a node, library and device fakes for one more fix shape, and the B16 notes record the gap instead.
- `bc9981a`: PHOTOS-MOB-064 reads the grid's menu and matches a step by the words of its label. The alternative was a fixed list of accepted step names, such as "Reset". The scenario does not name the step, so a list would pin wording.
- Core results files: the B15 note on PHOTOS-MOB-064 and the B16 notes on PHOTOS-MOB-030, 034 and 112.

## Declined

- Restore a stable part of the ThumbHash test's wording assertion, such as "not on this". A fix of STA-227 may show the message only without a network, and the ThumbHash test sets no network state, so any message assertion there could fail a valid fix. The PHOTOS-MOB-030 test asserts the message under the scenario's conditions.
- The PHOTOS-MOB-057, 058, 059 and 060 tests match the scenario's own words, such as "not a Starkeep" and "check the address". A fix that says "isn't a Starkeep deployment" would fail. The scenarios state these words, and decision D1 lets an owner answer that changes the wording change the test in the same commit.
- The PHOTOS-MOB-074 test reads the line just after the first refused presign, an intermediate moment. The scenario states the line for the whole busy minute, so that moment is part of the outcome, not a state a fix could skip.

## For the user

None.

## Patterns for the remaining batch implementers

- After any edit to an expected-failure test, run it once unmarked. A setup error, such as a crash from unmounting a screen twice, reads as an expected failure in the marked run.
- Say "no network connection" through every layer the app reads: the host or fake fetch, and `expo-network`'s native module (`jest.mock("expo-network/build/ExpoNetwork", …)`), so a fix that asks the phone's network sees the same state.
- When a scenario's outcome follows an event such as a reconnect, send every event a fix could listen for (network listeners, an `AppState` return, a reopen), then wait for the outcome with `waitFor` or a bounded loop.
- Match a control named in a message by the words of its label, not by the whole label as a substring.

Reviewed head: bc9981a6d91087b029319328ecd53ea3dde6bf57
