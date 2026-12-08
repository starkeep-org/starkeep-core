# STA-148 review 4: review 3's fixes, its unfinished checks and CLOUD-SETUP-207 to 210

Reviewer D (`rev4-148`), step 6, 2026-12-07. Branch `feat/sta-148-cost-source` in ~/projects/starkeep/starkeep-core-sta-148, reviewed from `99b2ae11` to `82d5f9ec` (review 3's six commits). Autonomous mode: clear findings got their own fix commits. No fix changed logic.

## Problems found

1. CLOUD-SETUP-209 kept its old `passing since … 67471f5a` mark after review 3 added three `# Test:` lines, two of them for tests that did not exist at `67471f5a`. The standard resets a mark when a test line changes. Low, defect, fixed in `f63a05dc`.
2. The route doc comment of `POST /api/costs/report` sat above review 3's `codeDiffers` helper, so the comment documented the helper and `POST` lost its comment. Low, defect, fixed in `cde2196c`.
3. The CLI's `runningRefusal` in `packages/cli/src/cloud.ts` repeated the body of `busySlotRefusal`. Low, simplification, fixed in `2258f19a`.
4. No test showed that `refuseRunning` lets a CLI cost report change start when no run holds the slot; every new `runCloud` test covered a refusal. Low, coverage gap, fixed in `8401ccbe`.
5. The plan's section "Reachability pass" had no row for the cost report check's Manager hop, which review 2's F34 fix added and review 3 handed over. Low, defect against `docs/reachability-review-requirement.md`, fixed in `9935d158`.
6. CLOUD-SETUP-210 states the late-read and failed-read behaviour only in a `# Note:` line, and cites neither route test of that behaviour. Low, question for the coordinator.
7. CLOUD-SETUP-208 covers a failed cost report check in the dashboard only; `starkeep cloud cost report on|off` with a failed check has no scenario and no test. Low, question for the coordinator.
8. While another terminal's update holds the platform lock but has not started its run yet, `starkeep cloud cost report on|off` refuses with "Another operation holds platform (pid …: …). Try again once it ends." instead of CLOUD-SETUP-209's sentence. The outcome holds; the words differ. Low, question for the coordinator.

## 1. Are these the right problems, framed sensibly?

No concerns. Review 3's commits answer its problems 1 and 2, and the coordinator ruled on its problem 3 (decision of 19:08 in `pipeline/sta-148/decisions.md`, committed in `de1561e8`).

## 2. Are these functional changes the right solution to them?

The busy check now runs where each surface starts the run, and the comparison has its 20-second bound. Problem 8 is the one functional edge left.

### The CLI's refusal in the lock window (problem 8)

`runCloud` in `packages/cli/src/cloud.ts` takes the platform lock before the admin sign-in, and `starkeep update --platform` does the same. Suppose one terminal's update holds the lock and still signs in. The cost report command's early `busySlotRefusal` finds no run, and `runCloud` finds the lock held and no run in the slot. The command then refuses with the lock holder's sentence and exits 1. The cost report keeps its state, so CLOUD-SETUP-209's outcome holds; only the sentence differs from the scenario's. The window lasts as long as the other terminal's sign-in. Recommendation: accept, and add a `# Note:` to CLOUD-SETUP-209 naming the lock holder's sentence for that window. The alternative, a 209 sentence built from the lock holder's command, changes the shared refusal of every CLI cloud operation.

## 3. Is the design sound, and does it implement the intended behaviour?

The races review 3 fixed are closed within each process.

- Admin-web: `installStream` checks `busySlotRefusal` before it constructs the `ReadableStream`, whose `start` runs during construction and calls `startRun` with no await in between. A second POST to the same server cannot start a run in that gap. A reattach skips the check, as the 19:08 decision accepts.
- CLI: `runCloud` checks after `adminCredentialsOrSignIn` and calls `runOperationInSlot`, whose body reaches `startRun` before its first await. With the lock held elsewhere, the check runs before the follow branch, so a same-owner run is refused instead of followed.
- Exit codes: every refusal is a `CliError` with the default `EXIT_FAILED` (1), as the tests assert.
- Callers: only the Costs section's switch sends `costReport` to the install route, and only `starkeep cloud cost report on|off` passes `refuseRunning`. No other caller starts a cost report change.
- Residual: a race between two processes (the CLI and admin-web) stays a few milliseconds wide, between `runStatus` and the pid file `startRun` writes. Every install shares the window, and review 3 recorded the window.
- `codeDiffers` in `apps/admin-web/src/routes/cost-report.ts` races `updateChangesCloudCode` with a 20-second timer and clears the timer either way. `Promise.race` handles a late rejection of the losing promise, and the helper never rejects, so a failed report check leaves no unhandled rejection.

### Fixed: the route's doc comment (problem 2)

`cde2196c` moves the helper above the route's comment, so the comment documents `POST` again. No code changed.

### Fixed: the Manager hop in the reachability pass (problem 5)

`9935d158` adds the row "Assume Manager, read the platform deploy record" and its trace bullet to plan section "Reachability pass". The least-authenticated reachable caller is any local process of any OS user, through admin-web, the same as every admin-web route. `docs/data-roles-and-permissions.md`, section "The roles", lets the admin-app role assume Manager and lets Manager read `/<prefix>/platform/*`, so the route adds no grant. `PUT /api/deployment-settings` makes the same hop, and `starkeep cloud status` reads the same record.

| Capability                                      | Where it lives                                      | Least-authenticated reachable caller |
| ----------------------------------------------- | --------------------------------------------------- | ------------------------------------ |
| Assume Manager, read the platform deploy record | `POST /api/costs/report` → `updateChangesCloudCode` | any local process of any OS user     |
| Start a cost report change (unchanged caller)   | install route with `costReport`; `runCloud`         | any local process of any OS user     |

Review 3's commits moved the busy check and bounded the comparison; neither changed a caller or a grant.

## 4. Is the test coverage strong enough?

Each new test of review 3 failed on the code before its fix. The check reverted the six source files to `99b2ae11` and ran the four test files: admin-web failed 2 of 82 (the sign-in race and the 20-second bound), and the CLI failed 3 of 21 (both `runCloud` refusals and the `refuseRunning` assertion). All passed on `82d5f9ec`.

### Fixed: a free slot starts the change (problem 4)

`8401ccbe` adds "runCloud for a run that must not follow another > starts the run when no run holds the slot". A `refuseRunning` check that refused every run would now fail a test. The CLI's cost report test stubs `runCloud`, so no test showed the start path before.

## 5. Is it as simple as it can be?

### Fixed: the CLI's busy check (problem 3)

`2258f19a` reduces `runningRefusal` to `run.refuseRunning ? busySlotRefusal(RUN_SLOTS[run.name]) : null` and drops the `anotherInstallRunning` import. The `runCloud` and cost report tests pass before and after (22 passed).

## 6. Do the scenarios hold up?

The project's checker copy (`node scripts/check-scenarios.mjs scenarios`) reports 1866 scenarios and 0 errors. `pnpm check:scenarios` on this branch reports F34 as not in `questions.md`, because the branch's copy predates `--feature-questions`. Main's command (`--questions --feature-questions pipeline`), run with the skill's current checker, reports 0 errors; the shipper's rebase brings main's copy. The strict variant fails on F34 until F34 is answered or moves into `scenarios/questions.md` before the merge.

Section "Review scenarios" of the `write-scenarios` skill, for CLOUD-SETUP-207 to 210:

- CLOUD-SETUP-207 holds. The actor, the outline rows and the coverage line match the tests.
- CLOUD-SETUP-208 holds for the dashboard. Problem 7 below.
- CLOUD-SETUP-209 holds after `f63a05dc`. The cited tests assert the sentence, the exit status, and that nothing starts. Problem 8 above.
- CLOUD-SETUP-210 states an unclear intent with a question (F34) in `pipeline/sta-148/owner-questions.md`. Problem 6 below.

### Fixed: CLOUD-SETUP-209's mark (problem 1)

`f63a05dc` sets the mark to `not run yet`; `pnpm scenario-marks unit` on `cde2196c` (5649 passed, 0 failed) then wrote `passing since 2026-12-07 (unit, cde2196c)` and logged the run.

### CLOUD-SETUP-210's late read (problem 6)

The scenario's steps state only code that differs. Its Note adds that the dialog shows the sentence when the cloud's code cannot be read within 20 seconds. The route tests "says the code may differ when the cloud's code cannot be read, and still answers the check" and "says the code may differ when the comparison does not answer within 20 seconds" decide that case, and the scenario cites neither. Recommendation: once F34 is answered with option 1, turn CLOUD-SETUP-210 into an outline with the rows "differs from the cloud's" and "cannot be compared with the cloud's within 20 seconds", and cite both route tests. The edit waits, because the coordinator's owner review quotes the scenario's steps.

### The CLI's failed check (problem 7)

`starkeep cloud cost report on|off` reads the report check before any update. When the read fails, the command prints AWS's error or "AWS did not answer in time." and exits 1, with no update. No scenario states that outcome and no CLI test covers it. Recommendation: make CLOUD-SETUP-208 an outline with a CLI row, after the coordinator picks the CLI's words. The dashboard's "Could not check the cost report." could prefix the reason.

User-visible strings in the diff: none new. The refusals reuse `anotherInstallRunning`, "Another cloud install is running (cloud data server install). Try again once it ends." (14 words, two sentences), which every install refusal shares. The 20-second timer's "The cloud's code did not answer in time." goes only to admin-web's server log.

## Fixed

- `de1561e8`: the coordinator's ruling on review 3's problem 3, as a decision entry.
- `8401ccbe`: a test that a free slot starts the CLI's cost report change (problem 4).
- `2258f19a`: `runningRefusal` reuses `busySlotRefusal` (problem 3). Options: keep the copy, or call the shared function; the call keeps behaviour and removes four lines.
- `cde2196c`: the route's doc comment back on `POST` (problem 2).
- `f63a05dc`: CLOUD-SETUP-209's mark reset and the unit marks run (problem 1).
- `9935d158`: the Manager hop in the plan's reachability pass (problem 5).

## For the user

- Problem 6: reshape CLOUD-SETUP-210 into an outline with the late-read row once F34 is answered.
- Problem 7: pick the CLI's words for a failed check, then add a CLI row to CLOUD-SETUP-208 and a CLI test.
- Problem 8: accept the lock holder's sentence in the sign-in window with a Note on CLOUD-SETUP-209, or change the shared refusal.

## Checks run

- `pnpm format:check` on `82d5f9ec`: all files pass.
- `pnpm lint` and `pnpm typecheck` in `apps/admin-web`, `packages/cli` and `packages/operator` on `82d5f9ec`: no errors. The CLI and admin-web checks ran again after `2258f19a` and `cde2196c`: no errors.
- Unit tests on `82d5f9ec`, `--maxWorkers=2`: admin-web `install-stream` and `cost-report-route` 82 passed; CLI `cloud-run` and `cost-report` 21 passed.
- `pnpm scenario-marks unit` on `cde2196c`: 5649 passed, 0 failed, 0 skipped; 1 mark changed.
- Scenario checkers: listed in section "6. Do the scenarios hold up?".
