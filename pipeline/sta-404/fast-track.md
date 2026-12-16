# STA-404 fast track: test isolation (with STA-405)

Steps 1 to 3 in one document, by section "Keeping capacity busy" of the coordinator's intake reference. The tickets sit verbatim in `pipeline/sta-404/state.md`, section "Tickets". The code waits for core #294 (branch `chore/sta-398-cloud-harness-guard`, head 291d78f6) and core #295 (branch `chore/sta-397-test-outcomes`, head c241433f). Both branches start from main at 9388948f. Each fact below names its source: main, #294's branch, #295's branch, or this worktree at 0999d9c1, whose code equals main's.

## Problems

1. A contributor's CLI integration run goes red for a reason unrelated to the change. The STA-397 third review ran `pnpm scenario-marks integration --filter @starkeep/cli --workers 2` on f3b1e0e9 and got 131/15/16, exit 1. All 15 failures sat in `local-scenarios.test.ts`, and most printed the wrapper's stale-build warning. The install record named 3dd2e22a, and no source or lockfile change separated the two commits. After `pnpm install`, the second run gave 162/0/0. Evidence: #295's branch, `pipeline/sta-397/review-3.md`, section "A test defect outside the change" and the third bullet of its run list. The cause of the 15 failures is a hypothesis; problem 2 names the likely mechanism, and the next paragraph shows that the warning alone fails no test. Affects every contributor who commits after `pnpm install`.

   This agent ran `pnpm exec vitest run --project integration --maxWorkers=2 __tests__/integration/local-scenarios.test.ts` in `packages/cli` on 0999d9c1, after setting the worktree's install record to the parent commit 9388948f. The run gave 73 passed, exit 0, in 173 s. The warning therefore appeared in every wrapper call's stderr and broke no assertion: each assertion on `run.err` uses `toContain`. The ticket's stated cause, "the warning breaks the tests' expected output", did not reproduce.

2. A CLI integration run changes the contributor's own checkout. In the run of problem 1's second paragraph, `node_modules/.starkeep-install.json` changed from 9388948f back to 0999d9c1 at 12:55:52, 134 s into a run that started at 12:53:38. Only `pnpm install`'s `postinstall` writes that file. Code reading on main finds the trigger. The test "update" at `local-scenarios.test.ts:838` runs `starkeep update --all --to <commit>` without `--no-install`. For a stale record, `scripts/starkeep.mjs` `main()` runs `install()` (`pnpm install` in the checkout) before any command whose arguments hold `--platform` or `--all`, and writes `platform-restart-pending` into the test's data folder. The nested install rebuilds every package through turbo while the suite's data server and Drive run, and while other suites of the same run load the built packages. That nested install, or the restart marker it leaves for the later `setup` test at line 1035, is the likely cause of problem 1's 15 failures (hypothesis). Affects every contributor who commits after `pnpm install`.

3. Core's unit run without markers fails on a test that holds no known defect. In `e2e-aws/src/failure-record.unit.test.ts` (#294's branch, lines 101 to 126; main holds the same block without #294's comment), the test "counts neither of them as a failure of the run" reads a map that an `afterEach` filled from two sibling tests. One sibling, "a step that fails as expected", carries `it.fails`. #295's `scripts/vitest-markers-off-setup.mjs` clears `task.fails` before each marked test, so the sibling fails plainly, the `afterEach` records `true`, and the reading test fails. `compareKnownFailures` in #295's `scripts/scenario-marks.mjs` counts a failing test without a marker as an unexpected failure, and the run exits 1. Evidence: code reading of #295's branch. #295's `pipeline/sta-397/tiers.md`, section "Tiers that ran", records `pnpm scenario-marks unit --markers-off --workers 2` on 73515c11 with "1 unexpected failure"; the row does not name the test. Affects contributors who check known failures with `--markers-off`.

4. The same run also counts the fixture itself as an unconfirmed known failure. The setup file records `meta.expectedFailure` on "a step that fails as expected", so the marks tool treats the fixture as a known failure. No scenario cites the fixture, so `compareKnownFailures` reports it as "not recorded" and adds it to the unconfirmed set, which also makes the run exit 1. Evidence: code reading of #295's `scripts/scenario-marks.mjs` (`compareKnownFailures` and `classify`). The STA-405 ticket does not name this cause, and its done criterion ("core's unit run with `--markers-off` can exit 0") needs the fix of both problems 3 and 4. The same tiers row reports "3 not recorded", which likely includes the fixture (hypothesis). Affects the same contributors as problem 3.

## Goals and non-goals

Goals mirror the problems:

1. A CLI integration run gives the same results whether or not the checkout's install record names the checked-out commit.
2. A CLI integration run never installs into, rebuilds or records the install of the checkout that runs it.
3. No test in `failure-record.unit.test.ts` depends on another test's marker or result.
4. `failure-record.unit.test.ts` holds no test marker that a run without markers can see.

Non-goals:

- The wrapper's warning and install for operators (CLI-009, LDS-132, LDS-133). The fix changes only the wrapper's test-only flag `--no-install`.
- A stale record that hides a real lockfile change. Built packages that differ from the source make tests fail for a real reason, and the warning's advice applies.
- The other known failures of core's markers-off runs: the "different" and "not recorded" rows of #295's tiers table. Those rows come from scenarios' missing or outdated "# Fails with:" lines, not from test isolation. Core's whole unit run without markers can still exit 1 for them after this fix.
- The `it.fails` fixture in #294's `e2e-aws/src/run-outcome.unit.test.ts`. The fixture lives in a string that a child Vitest process runs, so the parent's run without markers never sees it.

## Requirements

1. The CLI integration suites that run `scripts/starkeep.mjs` pass in a checkout whose install record names another commit while the built packages match the source, with the same counts as in a checkout with a current record.
2. No CLI integration suite runs `pnpm install` in its checkout or changes the checkout's `node_modules/.starkeep-install.json`.
3. When a caller passes `--no-install`, the wrapper runs the command without installing and without the stale-build warning, whatever the install record says. Without the flag, the wrapper keeps its behaviour.
4. The check of `stepFailedRun` in `failure-record.unit.test.ts` depends on no other test's marker or result.
5. `failure-record.unit.test.ts` holds no `it.fails` test, so a run without markers neither runs a fixture plainly nor lists it as a known failure.
6. A test still shows `stepFailedRun`'s judgement against Vitest's real hook order: a step marked `it.fails` that fails reads "fail" in `afterEach` and does not count, and one that passes counts.

| Requirement | Scenarios                                                                                                                                                                                                                                                                                                                                  |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1           | None. The requirement concerns the test harness, and no actor of the scenario catalog sees it. The suites' own CLI scenarios keep their tests.                                                                                                                                                                                             |
| 2           | None, for the reason of requirement 1.                                                                                                                                                                                                                                                                                                     |
| 3           | None. `--no-install` is the wrapper's undocumented test flag, which no scenario and no document names (`git grep -- --no-install` on main finds only `scripts/starkeep.mjs` and tests). CLI-009, LDS-132 and LDS-133 describe the behaviour without the flag, which stays.                                                                 |
| 4           | None. The test guards a cloud-harness helper, and TOOLS-366's precondition (#295's branch, `scenarios/test-tools.md`) already states the run's intended result: every marked test belongs to a scenario with a "# Fails with:" line, and the run exits 0. Requirements 4 and 5 make core's unit tier meet that precondition for this file. |
| 5           | None, for the reason of requirement 4.                                                                                                                                                                                                                                                                                                     |
| 6           | None new. CLOUD-SETUP-372 (#294's branch, `scenarios/cloud-setup.md`) cites `run-outcome.unit.test.ts`, whose child-process fixture exercises the hook order through `trackRunOutcome` and `stepFailedRun`.                                                                                                                                |

## Assumptions

Starkeep has no `<system constraints>` document; `skill-profiles/development-process.md` still sets `<design rules>`, and neither of its two rules applies here. Each assumption below carries its evidence.

1. Vitest runs the hooks of a project's setup files before a test file's own `beforeEach`, and the setup file's `beforeEach` sees `task.fails` before the test runs. Evidence: #295's `scripts/vitest-markers-off-setup.mjs` relies on it, and #295's `packages/cli/__tests__/integration/scenario-marks-runners.test.ts` test "turns it.fails off in a real Vitest run and confirms each recorded failure (TOOLS-366)" passes on a real Vitest run (#295's `scenarios/test-tools.md`, TOOLS-366's result line).
2. A child Vitest process that the parent spawns does not load the parent's markers-off setup file. Evidence: #295's `scripts/vitest-markers-off-reporter.mjs` adds the setup file only to the projects of the Vitest instance that loads the reporter, through a CLI `--reporter` argument; #294's `run-outcome.unit.test.ts` `runFixture` passes its own `--config` and strips every `VITEST*` variable from the child's environment. The planner confirmed this by source reading; step 4's run without markers confirms it by observation.
3. Vitest turns an expected failure into a pass only after the `afterEach` hooks ran. Evidence: the comment of `stepFailedRun` in `e2e-aws/src/failure-record.ts` (main), and the passing row `{}` of #294's `run-outcome.unit.test.ts`.

## Corner conditions

No `<system constraints>` document lists corner conditions, so the sweep covers the conditions this change meets:

1. A checkout without `node_modules/tsx` or a built `packages/app-client/dist` still installs under `--no-install`, because `installed()` fails first. Exclusion: a test checkout always holds an install.
2. A record whose lockfile hash differs. Exclusion, by the second non-goal.
3. CI installs fresh, so its record is current. No change there; requirement 1's verification runs locally with a record that names another commit.
4. `--json` already skips the warning. No change.
5. A test that runs `setup` in-process through `answering` never runs the wrapper. No change.

## Design

### STA-404: the harness passes `--no-install` on every wrapper call

The harness's `starkeep()` in `packages/cli/__tests__/integration/harness.ts` appends `--no-install` to every call, and so does the local `starkeep()` of `packages/cli/__tests__/integration/local-lifecycle.test.ts`. The wrapper removes the flag before the CLI sees the arguments (`scripts/starkeep.mjs`, `main()`), so no CLI behaviour under test changes. In `main()`, the stale-warning branch adds `&& !skipInstall`, and the flag's comment says that a caller who knows the checkout is installed gets neither the install nor the warning. Decision 1 of `decisions.md` names the alternatives:

- An environment variable that tells the wrapper to skip the install check. Declined: it adds a second switch beside `--no-install` with the same meaning, and the variable leaks into every process the CLI starts.
- `--no-install` in the harness alone, with the warning left in. Declined: it fixes requirement 2, but every wrapper call's stderr still depends on the record, so a future exact assertion on `run.err` breaks again.
- A stand-in checkout with its own install record, as the ticket suggests. Declined: the wrapper finds its root from its own real path, so the stand-in needs a copied wrapper, linked `node_modules` and `packages`, and its own git history; the CLI would then see another `STARKEEP_CHECKOUT`, which changes what the update tests exercise.
- A global setup that refreshes the record before the run. Declined: it writes into the contributor's checkout and hides a real stale build.

`scripts/starkeep.mjs` is no package, so the change needs no changeset.

### STA-405: the unit test checks plain task objects, and the child-process test keeps the hook order

`failure-record.unit.test.ts` drops the `seen` map, its `afterEach`, the `it.fails` fixture "a step that fails as expected", the passing sibling "a step that passes" and the reading test "counts neither of them as a failure of the run". The plain-object test "counts a plain failure, and an expected failure that passed" gains the two hook-time cases that the reading test covered: `{ fails: true, result: { state: "fail" } }` and `{ result: { state: "pass" } }` each give `false`. A comment names `run-outcome.unit.test.ts` as the test of Vitest's real hook order (requirement 6). Decision 2 of `decisions.md` names the alternatives:

- Move the fixture and the reading test into a child Vitest process, as `run-outcome.unit.test.ts` does. Declined while #294's test exists: it duplicates that test's rows `{}` and `{ markedStepPasses: true }`, and costs a child Vitest start. It is the contingency below.
- Let the reading test read `task.meta.markersOff` and expect the plain result, as the ticket's second option suggests. Declined: the fixture still counts as an unrecorded known failure (problem 4), and a test that changes its expectation by run mode proves nothing in either mode.
- Cite the fixture in a scenario with a "# Fails with:" line. Declined: the fixture holds no defect, and the defect record would then claim one.

## Modules touched

- `scripts/starkeep.mjs` (main; no open PR changes it)
- `packages/cli/__tests__/wrapper-install-record.test.ts` (main; no open PR changes it)
- `packages/cli/__tests__/integration/harness.ts` and `local-lifecycle.test.ts` (main; no open PR changes them)
- `e2e-aws/src/failure-record.unit.test.ts` (#294 changes it; plan against #294's version)

No scenario file changes. Neither #294 nor #295 changes `packages/cli/__tests__/integration/local-scenarios.test.ts`, and #295 changes none of the files above (`git diff --name-only origin/main...origin/<branch>`). Only `failure-record.unit.test.ts` collides, with #294. The STA-404 half collides with no open PR and could land before both; the coordinator keeps the batch whole, as the brief orders.

## Test plan

Scenario tests: none, by the requirement table.

Further tests:

- Unit, `packages/cli/__tests__/wrapper-install-record.test.ts`, in the describe "the wrapper on a checkout that changed since its last install": a new test runs the stand-in checkout's wrapper with `--no-install` before an ordinary command and before `update --all`, and expects no warning, no `pnpm` call in the stand-in's log and the CLI started (requirement 3). The existing CLI-009, LDS-132 and LDS-133 tests stay unchanged and guard the behaviour without the flag.
- Unit, `e2e-aws/src/failure-record.unit.test.ts`: the extended plain-object test (requirements 4 and 5).
- Unit, #294's `e2e-aws/src/run-outcome.unit.test.ts`, unchanged: guards requirement 6.
- Integration, by hand, with the record of step 4's worktree set to another commit: `pnpm scenario-marks integration --filter @starkeep/cli --workers 2`. Expected: the same counts as a run with a current record, and the record's bytes and modification time unchanged after the run (requirements 1 and 2). The run uses the whole package, because problem 1 arose under parallel suites.
- Markers off: `pnpm scenario-marks unit --markers-off --filter @starkeep/e2e-aws --workers 2`. Expected: no row for `failure-record.unit.test.ts`, "0 unexpected failures", exit 0, because #294 leaves no other marked test in the package's parent run (requirements 4 and 5). Then `pnpm scenario-marks unit --markers-off --workers 2` for the whole core: no row and no unexpected failure from `failure-record.unit.test.ts`; other known failures may still fail the run (third non-goal).
- Tiers: unit and integration, by `skill-profiles/test-changes.md`. No cloud tier: the change touches no deployed code.

## Steps

Step 4 starts after #294 and #295 merge, on this branch rebased onto main.

1. `STA-405: Check stepFailedRun on plain task objects only`: the `failure-record.unit.test.ts` change, with its unit run.
2. `STA-404: Let --no-install skip the stale-build warning`: the `scripts/starkeep.mjs` change and its unit test.
3. `STA-404: Pass --no-install on every wrapper call of the CLI integration suites`: `harness.ts` and `local-lifecycle.test.ts`.
4. Verification: the stale-record integration run and the two markers-off runs of the test plan, recorded in `pipeline/sta-404/tiers.md` and the run log.

### Contingencies

1. #294 merges without `run-outcome.unit.test.ts`, or without its rows `{}` and `{ markedStepPasses: true }`. Then step 1 moves the fixture and the reading test into a child Vitest process instead, with the parent environment's `VITEST*` variables stripped, as `runFixture` in #294's branch does.
2. The stale-record integration run of step 4 still fails. Then the failure's cause is not the nested install of problem 2. The implementer saves the first failing test's output, stops, and reports for an investigation, because the fix would rest on an unconfirmed cause.
3. #295 merges with a markers-off mode that keeps `task.fails` or no longer records `meta.expectedFailure`. Then the implementer rereads problems 3 and 4 against the merged code before step 1.

## Architecture questions

None. The change adds no package, service, table, dependency or pattern.

## Owner questions

None. Every choice concerns test tooling that no user sees, and decisions 1 and 2 of `decisions.md` log them.
