Reviewed head: 6daa0a238d8faf65c07e7e0121cb33544ef7af93 (starkeep-core, `chore/sta-397-test-outcomes`)
Reviewed head: 79b4eec98f22f7e79f5fcf8c768249817f611c92 (starkeep-apps, `chore/sta-397-test-outcomes`)

# STA-397 review 3 (Reviewer C, rev-c-397)

- Mode: `write-self-code-review`, autonomous, with the pipeline checks of section "Step 5: First review" of the coordinator's briefs. Neither repository has a `skill-profiles/write-self-code-review.md` or a system constraints document (decision 6).
- Scope: Reviewer B's commits only, core `ca5e8fd5..6daa0a23` and apps `c2e9df2..79b4eec`. The review read the code of those commits first, then `plan.md` (sections "Design" and "Test plan"), decision 33, and last `review-1.md` and `review-2.md`.
- Extra attention, by the brief: whether the bail rule can read a real interruption as a red run, whether the Jest rule still reports a genuine failure after the tests ran, and whether the apps copy differs from core's only by the apps plan.

## Problems found

1. In starkeep-apps, a Jest file with a failing test and a failing `afterAll` no longer gets the line "<file> failed after its tests ran", and the verdict leaves out "1 file failed after the tests ran". Apps 669c02e skips every Jest file that holds a failing test. Jest 29.7.0 appends a file's own error to the same message under the heading "● Test suite failed to run", after the failing tests' text. A probe with the checkout's Jest showed that message for a file with one failing test and a throwing `afterAll`. The plan's section "A file that fails to load" asks for the message of such a file. The run still exits 1 through the failing test, so the loss hides the second failure until the contributor fixes the first.
2. The real-runner `--bail` tests in both repositories accepted any pass and skip count on the run-log row (`\d+/1/\d+`). The bail run skips the test after the failing one, so the row reads 0/1/1 on every run, and the looser pattern would also pass a run in which bail stopped nothing.

No finding needs the owner. Decision 33 settles an implementation question that restores R1 and R3 of the requirements; it changes no user-visible promise, so it stays a decision entry.

## The bail rule

The rule cannot read a real interruption as a red run. The evidence comes from Vitest 5.0.5's own source in the core checkout:

- `onTestRunEnd` gets the reason `interrupted` only while `vitest.isCancelling` holds, and only `cancelCurrentRun` sets it.
- In `vitest run`, two callers start `cancelCurrentRun`: the worker's bail check (`onCancel("test-failure")` once the failed tests reach `config.bail`) and the console shortcuts. Vitest registers the shortcuts only when stdin is a TTY and `config.watch` holds, so the tool's runs never use them.
- SIGINT or SIGTERM to the Vitest main process runs the logger's `onExit`, which exits without `onTestRunEnd`. The status file then has no `endedAt`, and the tool reads the run as inconclusive before it looks at `bail`.
- A worker that a signal stops reaches `onTestRunEnd` as an unhandled error that names the signal. `statusCause` checks `signals` before the bail condition, so a bail run with a killed worker stays inconclusive.
- A crash without a signal, such as `process.exit` in a test, does not cancel the run. The run ends `failed`, and the tool reads it as before.

## The Jest rule

Problem 1 covers the one case that the rule lost. A Jest file with no failing test and a message still counts as failed after its tests ran, and a Jest file whose message only repeats its failing tests still does not. Vitest's reader is unchanged: its file message holds no test failures.

## The two copies

The bail change, the reporter and the unit bail test match line for line between the repositories (`diff` of the two `vitest-marker-reporter.mjs` files is empty, and the `scenario-marks.mjs` hunks differ only by the Jest hunk). The status-2 text differs as the tools do: core's `browser` tier has a build step, and the apps tool has build and setup steps. The Jest rule exists only in apps, because only apps runs Jest. Core has no real Playwright test; review 2, section "The runner matrix", argues that the apps tests cover the shared Playwright reader.

## Questions 1 to 6

1. Problems and framing: no concerns. Both runtime problems of review 2 show in real runs.
2. Functional solution: problem 1 above. Decision 33 is a sound decision entry.
3. Design: no concerns beyond problem 1. The bail field sits in the status file that the reporter already writes, and an older status file without the field keeps the strict rule.
4. Tests: problem 2 above. The other new assertions check the exit status, the run-log row and the last line of each real run.
5. Simplicity: no concerns.
6. Scenarios: no concerns. The checker copies report "2045 scenarios in 17 files; 0 errors" (core) and "490 scenarios in 7 files; 0 errors" (apps). The bail run falls under the row "a test without an expected-failure marker fails" of `TOOLS-360` and `APPS-TOOLS-360`, and their tests assert the outlines' outcomes. The tests of problem 1 are further tests of the plan's file-failure rule, which no scenario states.

## A test defect outside the change

The first core integration run shows a test defect that STA-397 did not cause. The tests of `local-scenarios.test.ts` run the checkout's own `scripts/starkeep.mjs`, which compares `node_modules/.starkeep-install.json` with HEAD. Every commit after the last `pnpm install` therefore turns 15 of those tests red, with the stale-build warning in their output. The review asks the coordinator to file a ticket: the tests must not depend on the install record of the checkout that runs them.

## Fixed

- Problem 1. Apps 8d27df6. A Jest file with a failing test now counts as failed after its tests ran when its message holds "● Test suite failed to run", and the printed message starts at that heading. Options: drop the Jest rule and print the whole message again (repeats review 2's problem 2); always count a file with a failing test (same); match Jest's heading (chosen, because Jest's `formatExecError` gives an error outside a test that heading, as the probe showed for `afterAll`). The unit test "names a Jest file whose afterAll failed beside a failing test as failed after its tests ran" and the real-runner test "names a real Jest file whose afterAll fails beside a failing test as failed after its tests ran" failed on the unfixed tool and pass after the fix.
- Problem 2. Core f3b1e0e9, apps b6076d0. Both real-runner bail tests assert the row 0/1/1. Three runs of each passed.

## Declined

None.

## For the user

None.

## Test runs

- Before the fix of problem 1: apps unit `pnpm exec vitest run --project unit --maxWorkers=2 __tests__/scenario-marks.test.ts -t "Jest file"` in `photos`, 1 failed of 3 (the new mixed-file test); the real-runner test "names a real Jest file whose afterAll fails beside a failing test as failed after its tests ran" failed against the tool of 79b4eec. After the fix, both passed.
- Problem 2: each real-runner bail test ran three times with the 0/1/1 assertion, and every run passed, in both repositories.
- Core `pnpm scenario-marks unit --filter @starkeep/cli --workers 2` on f3b1e0e9: 576/0/0, exit 0, "The run passed.".
- Core `pnpm scenario-marks integration --filter @starkeep/cli --workers 2` on f3b1e0e9, first run: 131/15/16, exit 1, "The run failed: 15 tests failed.". Every failure sat in `local-scenarios.test.ts`, and most printed "Warning: the checkout changed since the last install, so the built packages may be stale." The worktree's `node_modules/.starkeep-install.json` named 3dd2e22a, the commit of the last `pnpm install`, while HEAD stood at f3b1e0e9. The commits since 3dd2e22a change no source or lockfile. After `pnpm install` refreshed the record, the second run gave 162/0/0, exit 0, "The run passed.". The tool rewrote the 18 marks of the first run on the second; both rows stay in the run log.
- Apps `pnpm scenario-marks unit --filter photos-web --workers 2` on b6076d0: 1376/0/5, exit 0, "The run passed.".
- Apps `pnpm scenario-marks integration --filter photos-web --workers 2 -- __tests__/integration/scenario-marks-runners.test.ts` on b6076d0: 22/0/0, exit 0, "The run passed.".
- Scenario checkers: core `pnpm check:scenarios`, "2045 scenarios in 17 files; 0 errors"; apps `pnpm check:scenarios`, "490 scenarios in 7 files; 0 errors".
- Local CI checks: core `pnpm format:check`, `pnpm check:icons` and `pnpm turbo run lint typecheck --filter=@starkeep/cli` (10 tasks successful) passed with the run marks in the tree; apps `pnpm check:links` and `pnpm --filter photos-web typecheck` passed on b6076d0.
