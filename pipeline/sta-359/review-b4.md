# STA-359 review of batch B4

Reviewed head: dcf298886d629639a39648a48be1d8fccf043466

Fresh reviewer `rev-359-b4`, 2026-12-11. Scope: starkeep-core commits `1edbd749`..`18c41d1b` on `chore/sta-359-confirm-suspected-defects`, with the results file `pipeline/sta-359/results/B4.md`. The review ran the `write-self-code-review` skill in autonomous mode, on the feature branch at the reviewed head above.

## Problems found

1. The new route test `apps/admin-web/__tests__/integration/workspace-daemon-start.test.ts` passed every unexpected spawn through to the real `spawn`. A start that got past the port check, for example on a machine without `lsof` or after a regression, would have run `pnpm --filter @starkeep/local-data-server start` or Drive for real. A probe that skipped the port holder reached exactly that command. Fixed.
2. The same file imported `spawn` as `realSpawn` for the port holder, but `vi.mock` replaced that import with the stand-in too. The port holder worked only because the stand-in's default mode passed calls through. Fixed with problem 1.
3. The same file never removed its temporary data folder. Fixed.
4. The APP-LIFE-060 test matched the exact phrase "keeps the app's data on this computer", which the scenario writes as a paraphrase, not as quoted text. A fix that says "keeps its data" or names the app would have failed the test. Fixed.
5. The APP-LIFE-063 tests did not say that their reinstall follows an uninstall that kept the data. That fact is what lets them pass under both options A and B of owner question F80. Fixed with a comment.

No verdict changed. Every confirmed row's test reaches the claimed path, and every unmarked failure shows the claimed behaviour.

## Verdicts

I removed the `it.fails` marker from each of B4's tests (temporarily, never committed) and ran them with a throwaway config outside the tree that sets `chaiConfig.truncateThreshold` to 0:

- `env -u NODE_OPTIONS npx vitest run --project unit --maxWorkers=2 __tests__/pages.test.tsx __tests__/pinned-app-card.test.tsx __tests__/cloud-apps-section.test.tsx` in `apps/admin-web/` printed B4's 9 failures.
- `env -u NODE_OPTIONS npx vitest run --project integration --maxWorkers=2 __tests__/integration/daemon.test.ts __tests__/integration/daemon-pinned.test.ts` in `apps/admin-web/` printed B4's 3 failures.
- `env -u NODE_OPTIONS npx vitest run --project integration __tests__/integration/access-control.test.ts` in `apps/local-data-server/` printed B4's 1 failure.

Each failure message matches the results file's column "Failure message (unmarked run)", apart from the run-specific ports and temporary folders. All 11 confirmed verdicts hold:

- STA-172 (LDS-014, LDS-015, LDS-016, LDS-017, DRIVE-004, DRIVE-072). `startDaemon` in `apps/admin-web/src/pages/Dashboard.tsx` awaits the POST, never reads the answer, and clears the spinner after a 90-second timer. `transition` in `apps/admin-web/src/components/LocalDriveSection.tsx` also drops the answer. The card tests answer the data server's health probe with a network error, so `startDaemon` reaches the POST, and the card then keeps its spinner and shows no message. The route tests pass, so the route already gives the scenario's message.
- STA-173 (DRIVE-011). `DriveSharingCheckbox` renders the disabled checkbox with no text beside it. The test asserts the disabled state, not a click, and asserts the scenario as written under decision D1.
- STA-159 (APP-LIFE-015). The dialog shows "metadata: read" for both readwrite rows, and the data server answers `AccessDenied` for a readwrite grant without `metadataWrite`. The scenario's Note states the data server half.
- STA-162 (APP-LIFE-109). Both unread registries (401 `NOT_SIGNED_IN`, 403) leave "Not installed" and no sign-in on the web tile.
- STA-160 (APP-LIFE-060) and STA-161 (APP-LIFE-063): see "Rewritten tests".

Rewritten tests (problem 2 of the plan):

- APP-LIFE-060 keeps the old test's correct assertions: status 409 and the folder in the message. It drops only the wrong text, and adds the scenario's "no longer holds", "restore the folder" and the keep-data sentence.
- APP-LIFE-063 had no correct assertion to keep: both old assertions (a new port, the old port retired) stated the claimed failure. The rewrites assert the old port and no retirement of it.

APP-LIFE-063 and owner question F80: the stand-in registry reports only a newer `installedAt`, and no "Delete data" runs before the reinstall. Under option A the port stays. Under option B the port stays because the uninstall kept the data. Only option C, which changes the scenario, reverts the two tests, as F80 already says.

## 1. Are these the right problems, framed sensibly?

No concerns. Each test targets one claimed failure, and each `# Defect:` line states the observed behaviour.

## 2. Are these functional changes the right solution?

No concerns. The batch changes no production code and adds no seam. LDS-017 needed no seam, because `vi.mock` of `node:child_process` reaches the environment check's `spawnSync`.

## 3. Is the design sound?

- Problems 1 to 3 (defect, fixed). The workspace start test now throws on any daemon spawn outside the "exits" and "cannot-spawn" modes, and the port holder takes the actual `spawn` through `vi.importActual`. The test otherwise meets the safety check: `STARKEEP_DIR`, `STARKEEP_PORT` and `STARKEEP_DRIVE_PORT` are set in `vi.hoisted` before any operator module loads, the integration setup file imports none, and `starkeepDir()` refuses `~/.starkeep` under Vitest. The start path reads no other folder variable from the shell.

## 4. Is the test coverage strong enough?

- Problem 4 (defect, fixed). See "Fixed".
- Problem 5 (question with one clear answer, fixed). See "Fixed".

## 5. Is it as simple as it can be?

No concerns.

## 6. Do the scenarios hold up?

- `pnpm check:scenarios` and `pnpm check:scenarios:strict` pass: 1974 scenarios, 0 errors.
- Every B4 `# Test:` line (18 lines on 11 scenarios) matches a key from `readReports` in `scripts/scenario-marks.mjs` over the JSON reports of the three runs above. The 13 card, dialog, data server and rewritten tests read as expected failures, and the 5 route tests as passes.
- The `scenarios/drive.md` rebase drop: every line that B4's commits added to `scenarios/app-lifecycle.md`, `scenarios/drive.md` and `scenarios/local-data-server.md` (21, 15 and 22 lines) is present at the reviewed head, and no line that B4 removed has come back. The B4 diff of `scenarios/drive.md` against its base `38284c57` removes only B4's three `# Review:` lines, so the `git merge-file` merge dropped no other batch's line.

## Fixed

- `eae844c3` (problems 1 to 3): the stand-in spawn's default mode throws `unexpected daemon spawn: <command>`, and the port holder uses `vi.importActual`. Alternative: keep the pass-through and rely on the port check. Rejected, because the brief requires that the test never starts a real daemon, and the pass-through starts one whenever the port check misses. A probe run without the port holder now fails with `unexpected daemon spawn: pnpm --filter @starkeep/local-data-server start`. The five route tests pass.
- `b683c971` (problem 4): the APP-LIFE-060 test matches `uninstall`, `keeps` and "data on this computer" or "machine" as whole words. Alternative: keep the exact phrase. Rejected by the pattern "do not pin UI wording; match the stable part". The `not.toMatch(/deletes the app's data/)` assertion still guards against today's text, and the unmarked run still fails on it.
- `7ca5eee3` (problem 5): a comment on the APP-LIFE-063 tests says that no "Delete data" runs before the reinstall. The unmarked run still fails on the port.

## Declined

- Each card test waits up to three seconds for its outcome, so the nine expected failures cost about 27 seconds of tier 1. The React Testing Library default of one second would save time, but under `it.fails` a too-short wait on a slow runner reads as an expected failure and hides a fix. Three seconds stays.
- The DRIVE-011 test models a joined computer as a config with `apiGatewayUrl` and no Cognito ids. admin-web has no flag for a joined computer today, so a fix may need to pick its own signal and adjust this fixture. That is the fix's choice, not a defect in the test.

## For the user

None. Owner question F80 already covers APP-LIFE-063.

## Observations

- In one of six integration runs of `daemon.test.ts` beside `daemon-pinned.test.ts`, one test outside B4 failed with "expected true to be false" and passed on every rerun. B4's results file records the same intermittent failure in "stop answers only once the process group is gone and its port is free". The test may be flaky under parallel load; nothing in B4 touches it.

## Patterns for the remaining batch implementers

- When a test mocks `node:child_process` (or any module), make the stand-in refuse every call the test does not expect, instead of passing it through to the real module. A pass-through turns a missed guard into a real process.
- A test file's own import of a mocked module gets the stand-in too; take the real one through `vi.importActual`.
- Match a scenario's unquoted paraphrase by its key words, and keep exact text only for quoted messages.

Reviewed head: dcf298886d629639a39648a48be1d8fccf043466
