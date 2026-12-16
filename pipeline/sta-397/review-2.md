Reviewed head: ca5e8fd5fb0deb1a7f08d0881063f1858495c71e (starkeep-core, `chore/sta-397-test-outcomes`)
Reviewed head: c2e9df2bd722893c3552d0cbebf4c46f7cf4c967 (starkeep-apps, `chore/sta-397-test-outcomes`)

# STA-397 review 2 (Reviewer B, rev-b-397)

- Mode: `write-self-code-review`, autonomous, against `origin/main` in each repository, with the pipeline checks of section "Step 5: First review" of the coordinator's briefs. Neither repository has a `skill-profiles/write-self-code-review.md` or a system constraints document (decision 6).
- Inputs: the whole change in both repositories, Reviewer A's fix commits included; `requirements.md`; `plan.md`, sections "Design" and "Test plan"; `decisions.md` (32 entries); the commit messages; and `review-1.md`, read after the code.
- Extra attention, by the brief: the commits since the first review, and each runner's exit status and run-log row on a pass, a red run, a load failure and an interrupted run, in the tests that drive real runners.

## Problems found

1. A Vitest run that `--bail` stops after a failing test reads as inconclusive, exits 3 and changes no mark, though a test failed. Vitest ends every cancelled run with the reason `interrupted`, and in `vitest run` only `--bail` cancels a run, so the plan's rule "an end reason of `interrupted` makes the run inconclusive" catches bail runs alone. R3 lists no such cause, and R1 asks for status 1. The tool passes `--bail` on purpose (`RUNNER_OPTIONS` of the browser tier). Both repositories.
2. In starkeep-apps, a Jest run with a failing test prints "<file> failed after its tests ran" for each file that holds a failing test, and its verdict adds "1 file failed after the tests ran". Jest's report sets each file's `message` to the file's failure text, the failing tests' failures included (`formatTestResults` of `@jest/test-result` 29.7.0 sets `message: testResult.failureMessage`). The unit tests' canned Jest report leaves that message empty, so no test showed it. The exit status stays 1.
3. The real-runner tests left most cells of the runner matrix unchecked. Core checked Vitest's exit status on a pass and a load failure without the run-log row, and had no real red run. Apps had no real red run for any runner, no real Jest load failure, and no Playwright run outside the run without markers. Problem 2 escaped through that gap.
4. The README, the profile and the help text said that status 2 means a refused argument. A failed build (core's `browser` tier) or a failed setup step (apps) also exits 2 before any test runs. Fixed by documentation.

No finding needs the owner. No decision entry meets a condition of section "Owner questions" of the `development-process` skill.

## The runner matrix

Each cell names the real-runner test that checks the tool's exit status and its run-log row, before and after this review. The unit tests cover every cell with canned reports.

| Runner           | Pass                          | Red run                                | Load failure                  | Interrupted                                 |
| ---------------- | ----------------------------- | -------------------------------------- | ----------------------------- | ------------------------------------------- |
| Vitest, core     | status only; now with the row | none; now a red run and a `--bail` run | status only; now with the row | worker signal and Ctrl-C, both with the row |
| Vitest, apps     | status only; now with the row | none; now a red run and a `--bail` run | status only; now with the row | worker signal and Ctrl-C, both with the row |
| Jest, apps       | status only; now with the row | none; now a red run                    | none; now a missing module    | worker signal, with the row                 |
| Playwright, apps | none; now a pass              | none; now a red run                    | none; now a missing module    | none; now a worker that SIGKILL stops       |

Ctrl-C reaches the tool, which stops its runner and logs the run without reading any report, so the Ctrl-C path does not depend on the runner. Core runs Playwright only in its `e2e` tiers, and core's Playwright reader is the same code as the apps copy, so the apps tests cover it.

## Question 1: problems and framing

No concerns. The six problems carry their evidence, and problem 2 labels its cause a hypothesis.

## Question 2: functional solution

1. Problem 1, a departure from R1 and R3, fixed (see section "Fixed"). The plan's section "A runner that a signal stopped" treats an `interrupted` end reason as a signal's trace. Vitest 5.0.5 sets `isCancelling` only through `cancelCurrentRun`, which the worker calls on `--bail` (`onCancel("test-failure")`) and the watch mode's keyboard shortcuts call; `vitest run` registers no shortcuts. A signal to Vitest's main process ends the run without `onTestRunEnd`, which the rule "a status file with no end" already catches. Decision 33 logs the departure from the plan.

The decision log holds no entry that should be an owner question: every entry settles a question about the repositories' own test tools, and none changes what a product user can do, the data the product keeps, or a contract with another system. The run-log row `no: markers off, …` counts as inconclusive in the coordinator's `pipeline-board.py`; the row names itself, so the count misleads nobody.

## Question 3: design and correctness

1. Problem 2, defect, fixed in starkeep-apps (see section "Fixed"). Core's reader takes Vitest reports only, whose file `message` holds the file's own error alone (Vitest 5.0.5's JSON reporter writes `file.result?.errors?.[0]?.message`), so core is unaffected.

The apps tool differs from core's only by the apps plan. The comparison of the two tools on the branches against the two tools on the main branches shows the same differences that review 1 lists: the copy line, the `android` refusal, the Jest evidence and the Jest wrapper, the per-part report names, and one spacing difference. This review adds one apps-only difference, the Jest file message of problem 2. The three Vitest helper scripts stay byte-identical, this review's fix included.

Code reading confirms the rest of section "Design": every exit after a run logs its row through `appendRunLogRow`; the signal handler runs only during the run phase; every inconclusive path returns before the mark writer; the run without markers writes no mark, no state, no record and no scenario file.

## Question 4: test coverage

1. Problem 3, fixed with real-runner tests (section "The runner matrix") and a unit test of a Jest report whose file message repeats its failing test.

## Question 5: simplicity

No concerns.

## Question 6: scenarios

No concerns. The checker copies pass in both repositories (core "2045 scenarios in 17 files; 0 errors", apps "490 scenarios in 7 files; 0 errors"), and the skill's checker with the branch flags reports only the `--known-reds` errors that STA-400 tracks. The new real-runner tests of red runs, load failures and stopped workers cite `TOOLS-360`, `APPS-TOOLS-360`, `APPS-TOOLS-361`, `APPS-TOOLS-362` and `APPS-TOOLS-365`, whose outcomes they assert.

## Earlier findings

- Review 1, problem 1 (an unreadable report exited 2 with no row): resolved. `main` turns a reader error into an inconclusive cause on the tool's own run, and the unit test "logs a run whose report cannot be read as inconclusive, and lets a person log it again" guards it in both repositories.
- Review 1, problem 2 (no test held every row kind to six cells): resolved by the unit test "writes every row through one logging function" in both repositories.
- Review 1, problem 3 (no scenario for "not recorded", and `TOOLS-368` covered only Ctrl-C): resolved. Both `-367` outlines hold the "not recorded" row, and both `-368` outlines cover a run that ends and one that Ctrl-C stops.
- Review 1, problem 4 (no test of a signal to the tool alone): resolved by the unit test "stops the runner's own children when a signal reaches the tool alone" in both repositories.

## Fixed

- Problem 1. Core 3dd2e22a, apps 2c09aa0. The marker reporter records Vitest's `bail` limit in the status file, and the tool reads an `interrupted` end as inconclusive only when no bail limit was set. Section "Tooling" of both READMEs says that a bail run is conclusive. The unit test "marks a run that --bail ended after a failing test as red, though Vitest calls it interrupted" and the real-runner test "a real Vitest run that --bail stops after a failing test is red, not inconclusive" exited 3 before the fix in both repositories and pass after it. Options: drop the `interrupted` rule, which would also pass a cancel from a cause that a later Vitest adds; register a cancel listener, which Vitest clears at each run's start after the reporters' hooks; or record the bail limit, as chosen, which keeps the rule for every other cancel.
- Problem 2. Apps 669c02e. A Jest file whose tests include a failure no longer counts as a file that failed after its tests ran; a Jest file with no failing test and a message, such as one with a failing `afterAll`, still does. The unit test "names no Jest file whose message only repeats its failing tests as failed after its tests ran" and the real-runner test "a real Jest run with a failing test writes its marks, logs a conclusive row and exits 1" failed before the fix and pass after it. Options: strip the tests' failures out of the message, which depends on Jest's text layout; or skip the file message when a test failed, as chosen, which loses a second, file-level error only in a run that is red already.
- Problem 3. Core 9faea0a4, apps caeb471, plus the tests of the two fixes above. Each new real-runner test passed on the unfixed tool, except the two that showed problems 1 and 2. The tests cite their scenarios on `# Test:` lines.
- Problem 4. Core d04ab26f, apps 262c11a. Status 2 reads "the tool stopped before any test ran" in section "Tooling" of both READMEs, in both profiles and in both help texts. Options: document the build and setup failures, or log a row for them and give them status 3. The plan keeps today's behaviour for a build failure, no row, because no test ran, so the text follows the code.

## Declined

None.

## For the user

None.

## Test runs

- Before the fixes: core `pnpm exec vitest run --project unit --maxWorkers=2 __tests__/scenario-marks.test.ts -t bail` in `packages/cli`, 1 failed (`expected 3 to be 1`); the core real-runner file, 1 failed of 9 (the bail run read "The run was inconclusive: the Vitest run of example-app was interrupted"). Apps unit file, 2 failed (the bail test and the Jest message test); the apps real-runner file, 2 failed of 21 (the bail run and the Jest red run).
- After the fixes, direct: core unit file 150 passed, core real-runner file 9 passed; apps unit file 153 passed, apps real-runner file 21 passed.
- Core `pnpm scenario-marks unit --filter @starkeep/cli --workers 2` on 3dd2e22a: 576/0/0, exit 0, "The run passed.".
- Core `pnpm scenario-marks integration --filter @starkeep/cli --workers 2` on 3dd2e22a: 162/0/0, exit 0, "The run passed.". Marks commit 3f20d853.
- Apps `pnpm scenario-marks unit --filter photos-web --workers 2` on 669c02e: 1375/0/5, exit 0.
- Apps `pnpm scenario-marks integration --filter photos-web --workers 2 -- __tests__/integration/scenario-marks-runners.test.ts` on 669c02e: 21/0/0, exit 0. Marks commit 79b4eec.
- Local CI checks: core `pnpm format:check`, `pnpm check:icons`, `pnpm changeset status --since=origin/main`, `pnpm check:scenarios` (2045 scenarios, 0 errors) and `pnpm turbo run lint typecheck --filter=@starkeep/cli` (10 tasks successful) passed on 3f20d853 with this file; apps `pnpm check:links`, `pnpm check:scenarios` and `pnpm --filter photos-web typecheck` passed on 79b4eec.
