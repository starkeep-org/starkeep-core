Reviewed head: 2ad5b67a586f1ef875e6a52906e65b7cc50a8d30 (starkeep-core, `chore/sta-397-test-outcomes`)
Reviewed head: d14dead0ba9b51757284550b7e1d5a8b7c3b7e03 (starkeep-apps, `chore/sta-397-test-outcomes`)

# STA-397 review 1 (Reviewer A, rev-a-397)

- Mode: `write-self-code-review`, autonomous, against `origin/main` in each repository. Neither repository has a `skill-profiles/write-self-code-review.md`, so no project checks apply. Neither repository has a system constraints document (decision 6).
- Inputs: the code of both branches, `requirements.md`, `plan.md` (sections "Design" and "Test plan"), `decisions.md` (32 entries), the review packet (`review-packet.mjs pipeline/sta-397 --base origin/main --scenarios scenarios`) and the commit messages.

## Problems found

1. A run of the tool whose report cannot be read, such as half a report that a stopped runner left, exited 2 with no run-log row. The plan reserves status 2 for a refusal before any test runs and requires a row for every run. Fixed.
2. The plan's further test "writes every row through one logging function" did not exist in either repository. Fixed.
3. No scenario stated R10's outcome "not recorded", and TOOLS-368 covered only a run that Ctrl-C stops, not a run that ends. The same held for the apps twins. Fixed.
4. No test showed that a signal sent to the tool alone, as under `kill`, reaches a test worker below the runner. Every signal test stopped a runner without children. Fixed with a test that passed at once, so the behaviour was already right.

No finding needs the owner. No decision entry meets a condition of section "Owner questions" of the `development-process` skill.

## Checks

Results come from runs unless marked as code reading.

- The unit tests of the marks tool pass after each fix: `pnpm exec vitest run --project unit --maxWorkers=2 __tests__/scenario-marks.test.ts` in `packages/cli` (core) and in `photos` (apps). The unit tiers through the tool are in section "Test runs".
- The scenario checker copies pass on both branches: `pnpm check:scenarios` prints "2045 scenarios in 17 files; 0 errors" (core) and "490 scenarios in 7 files; 0 errors" (apps). The skill's checker with the branch flags reports only the `--known-reds` errors that STA-400 tracks (3 in core, 1 in apps).
- The apps tool differs from core's only by the apps plan. The review compared the lines that differ between the two tools on the branches with the lines that differed on both main branches. The new differences are the copy line, the `android` refusal, the Jest evidence (`wasInterrupted`, the worker-signal message, the source-read marker under markers off), the Jest wrapper config with its config lookup, the per-part report names, and one prettier spacing difference (`queue.length;)`). The three Vitest helper scripts are byte-identical. The comparison gave the same result after the fixes.
- Code reading: every exit path that follows a run logs its row through `appendRunLogRow` before it returns, and `appendRunLogRow` holds the only `appendFileSync(RUN_LOG, …)`. The one exception was problem 1. A failed browser build still exits 2 with no row, as the plan's section "Invariants" decides.
- Code reading: the signal handler is live only while `runPlan` runs steps. The handler signals every descendant from one `ps` walk, waits for the grace period, then sends SIGKILL to the first walk's processes and to a second walk's, so a worker that its parent orphaned still gets SIGKILL. The new test of problem 4 confirms this with a worker that ignores SIGTERM.
- Code reading and the unit test "writes no mark, no test state, no run record and no scenario file, and logs one markers-off row": the run without markers writes its reports as `<tier>-markers-off.json` in the ignored `.scenario-reports/`, writes no run record, and changes only `scenarios/run-log.md`. Its row reads `no: markers off, …`, so no reader takes it for a marks run. The coordinator's `pipeline-board.py` counts such a row as inconclusive, which fits a run that changes no mark.
- Code reading: the Jest wrapper config spreads the package's own config, keeps `rootDir` relative to the config file, and appends the markers-off setup after the config's own `setupFilesAfterEnv`. `setupFiles`, `preset` and `testMatch` pass through unchanged. The apps integration test "a real Jest run keeps the config's own setupFilesAfterEnv under markers off" and decision 32's probe on photos-mobile cover it.

## Question 1: problems and framing

No concerns. Each of the six problems carries its evidence, and problem 2 labels its cause a hypothesis. No hypothesis concerns what external hardware or a live service sends.

## Question 2: functional solution

No concerns. The exit statuses, the branch's own test lines and the run without markers answer R1 to R13. Decision 15 ("different" for a failing Vitest `beforeEach`) and decision 24 (a skipped known failure fails the run) depart from R10's wording, and both log the reason. Decisions 1 to 32 each settle a small question about the repositories' own test tools. None changes what a product user can do, the data the product keeps, or a contract with another system.

## Question 3: design and correctness

1. Problem 1, defect, fixed. `main` called `readReports` outside any guard, so a report that `JSON.parse` refused threw to the top-level handler, which exits 2. The new unit test "logs a run whose report cannot be read as inconclusive, and lets a person log it again" exited 2 before the fix (core and apps).

The plan's section "Design" matches the code otherwise. The code adds a "skipped" outcome that the plan's list lacks, and decision 24 explains it.

## Question 4: test coverage

1. Problem 2, a missing planned test, fixed. Each row kind already had a test of its own cell, but no test held every kind to one form.
2. Problem 4, a gap in the signal tests, fixed.

The tests cover the plan's further tests otherwise, the Jest-only items included.

## Question 5: simplicity

No concerns. The markers-off path reuses the run, the report reader and the inconclusive rules, and adds one comparison function.

## Question 6: scenarios

1. Problem 3, fixed. TOOLS-367 and APPS-TOOLS-367 gain the row "the scenario has no `# Fails with:` line for the test" and cite the test of the ready line, which now asserts the outcome "not recorded". TOOLS-368 and APPS-TOOLS-368 become outlines over a run that ends and a run that Ctrl-C stops, and cite the test of the finished run. The marks were reset and then rewritten by the unit runs.

The review packet listed 62 of 62 added tests as uncited. The packet splits a cited name on `›` only, so it misses every Vitest name, which joins its groups with `>`. The scenarios cite each scenario test of the plan's table, and the rest are the plan's further tests, which need no scenario. The scenarios take the contributor's view, and each `Then` names output or a file state that the contributor observes.

The run without markers reports a failing test without a marker as an unexpected failure, and no scenario states it. The review adds none, because TOOLS-360 already states the same rule for a marks run, and the unit test "reports an unmarked failing test as an unexpected failure and exits 1" guards the mode.

## Added strings

The packet lists 69 strings of four or more words. 23 are test names in `scenarios/test-states.json`, which no person reads as copy. The rest are the tool's terminal messages and help text, which contributors read. UI copy rules govern the product's interface, not a contributor tool, so the prose style applies. Each string is a complete clause that names its cause, and the review cuts none.

## Decision 31: the filtered apps integration run

The apps integration tier ran only `__tests__/integration/scenario-marks-runners.test.ts`. That is enough for this change. The changed code is the marks tool and its Vitest and Jest helpers, which only the marks tool's own tests import. The whole photos-web unit tier ran through the changed tool on 984b1f3, the branch's last code commit before the reviewed head (1370/0/5), and again in this review, so the new reporters ran against a real tier of the package.

## Fixed

- Problem 1. Core f8ff1885, apps e9229ff. `readReports` names the report it cannot parse. `main` turns any reader error into an inconclusive cause on the tool's own run and on an `--inconclusive` verdict, and still refuses other saved reports with status 2. Options: treat every reader error as inconclusive, which would log a row for a typo in `--reports`; refuse as before; or the chosen split, which logs every run the tool made and keeps the refusal for hand input. The help text and section "Tooling" of both READMEs name the new cause.
- Problem 2. Core 3685ac2d, apps 74dad67. One test runs a marks run, a run without a report, a person's verdict, a stopped run and a run without markers, and checks the six cells of every row.
- Problem 3. Core cd8b9b38, apps d38d19e. The test renames add the scenario ID, as the plan's convention asks.
- Problem 4. Core b59e2568, apps fbeee0f. The fake runner starts a worker that ignores SIGINT and SIGTERM, the test signals the tool alone, and the worker must be gone after the grace period.

## Declined

- A scenario for an unexpected failure in the run without markers. TOOLS-360 states the rule, and a unit test guards the mode, so a second scenario would repeat one rule.

## For the user

None.

## Test runs

- Core: `pnpm scenario-marks unit --filter @starkeep/cli --workers 2` on b59e2568: 575/0/0, exit 0, TOOLS-367 and TOOLS-368 marked passing. Marks commit 0e877554. `pnpm format:check`, `pnpm check:icons`, `pnpm changeset status --since=origin/main` and `pnpm turbo run lint typecheck --filter=@starkeep/cli` passed on the same code.
- Apps: `pnpm scenario-marks unit --filter photos-web --workers 2` on fbeee0f: 1373/0/5, exit 0, APPS-TOOLS-367 and APPS-TOOLS-368 marked passing. Marks commit c2e9df2. `pnpm check:links`, `pnpm check:scenarios` and `pnpm --filter photos-web typecheck` passed on the same code.
- Neither integration tier ran in this review. Fix 1 changes the report reader that the real-runner tests also reach; its unit tests cover the new path.
