# STA-323: scenario-marks logs the run that actually happened

This fast-track document replaces steps 1 to 3 (requirements, scenarios, plan) for STA-323 on `main` at `1ce02a8e`. The friction triage of 2026-12-08 (`~/projects/starkeep/2026-12-08-friction-triage.md`, theme A) collected the problems from ten agent reports. STA-290 holds overlapping items for the same tool; section "STA-290 items" names the ones this change covers.

## Problems

1. A `--reports` rerun, a one-package run and a filtered run all log the tier's full command in `scenarios/run-log.md`, so the row names a run that did not happen.
2. An `--inconclusive` or `--reports` row names the head at logging time. A commit that lands during a long run makes the row name a commit that never ran.
3. A cloud row does not name the stack prefix, the region or the teardown mode, so nobody can tell which stack a tier-3 run used.
4. A test file that a report lists with zero results raises "no result" warnings for every test line that cites the file, such as the unit files in the `aws` report.
5. No tier runs the browser suites (`test:browser`), so scenarios that cite them keep `not run yet` after green runs.
6. `scenarios/test-states.json`, `scenarios/run-log.md` and the `# Result:` lines of the area files conflict on nearly every rebase, and each stop needs a hand merge.
7. A failing mark stays after its failing test passes, when another test of the scenario has never run.
8. `pnpm scenario-marks` cannot pass a worker limit to Vitest: turbo's strict environment mode drops `VITEST_MAX_WORKERS` (STA-290).

## Requirements

- R1. Every run-log row holds the command that ran, with the package filter, the runner arguments (such as `-t` and test files) and the worker limit.
- R2. A cloud row's command starts with the effective `STARKEEP_AWS_STACK_PREFIX`, `STARKEEP_AWS_E2E_REGION` and `STARKEEP_AWS_TEARDOWN`, with `STARKEEP_AWS_TESTS` when set. The region comes from the environment, then `.env.local`, then `.env`, as the harness reads it.
- R3. An `--inconclusive` or `--reports` row names the commit and the command of the run that wrote the reports. When the tool ran the tier, its run record supplies both. Otherwise the caller names the command with `--command`, and the tool refuses a `HEAD` that is newer than the reports unless the caller names the commit with `--commit`.
- R4. A report file with zero results raises no "no result" warning.
- R5. A `browser` tier runs every package's `test:browser` suites, Vitest browser mode and Playwright alike, and writes marks from both reports.
- R6. A merge driver merges `test-states.json` and conflicting `# Result:` lines without a hand merge, and `run-log.md` merges by union. A conflict outside marks still stops the rebase.
- R7. A failing mark whose tests no longer fail becomes `not run yet` when some cited test has not run, and `passing` when all have passed.
- R8. A plain full-tier run keeps its current command, its run-log row and its marks.
- R9. `skill-profiles/test-changes.md` section "Tiers" and `skill-profiles/merge-and-release.md` section "Rebases" name the new options.

## Scenario changes

None. The README's actors are members, operators, visitors and app developers; the marks tool is the repository's own development tooling, and no scenario covers it. The tiers table in the project part of `scenarios/README.md` gains the `browser` tier, so marks may name it.

## Plan

### Command line

```
pnpm scenario-marks <tier> [--filter <package>]... [--workers <n>] [-- <runner arguments>]
pnpm scenario-marks <tier> --reports <file>... [--command "<command>"] [--commit <sha>]
pnpm scenario-marks <tier> --inconclusive "<reason>" [--reports <file>...] [--command "<command>"] [--commit <sha>]
pnpm scenario-marks merge-driver <base> <ours> <theirs> <path>
pnpm scenario-marks install-merge-driver
```

### Logged commands (problems 1, 3 and 8)

- Chosen: build the logged command from the same parts the tool runs: the tier's command, `--filter=<package>` per filter, then `-- <runner arguments>`, with `--maxWorkers=<n>` first among them when `--workers` or `VITEST_MAX_WORKERS` sets a limit. Reporter arguments stay out of the log, as today. Arguments with shell characters get single quotes, and `|` gets a backslash so the table holds. A cloud tier prefixes the four environment values of R2.
- Alternative A: a free-text `--command` for every run. Rejected for the tool's own runs, because the tool knows what it runs, and a typed command can drift from it. Kept for `--reports` runs, where the tool cannot know.
- Alternative B: add an environment column to `run-log.md`. Rejected, because the column changes the table every open PR appends to, and the command cell already reads as a command one can rerun.

### Run record (problem 2)

- Chosen: at a run's start, the tool writes `.scenario-reports/<tier>.run.json` (gitignored) with the commit, the logged command and the start time, and adds the report paths when the run ends. `--reports` uses the record when every named report is one of the record's reports. `--inconclusive` without `--reports` uses the record, counts its reports, and deletes it, so a later inconclusive log cannot reuse it.
- Alternative A: read the commit from the report. Rejected, because Vitest and Playwright reports hold no commit.
- Alternative B: always require `--commit` and `--command` after a run. Rejected, because the common case, a tool run judged inconclusive, would need the agent to copy both by hand, which is the error this ticket fixes.

### Zero-result files (problem 4)

- Chosen: a file counts as run only when the report holds at least one result for it.
- Alternative: exclude `*.unit.test.ts` from the `test:aws` config. Rejected, because it fixes one tier, and the tool's rule should not depend on each config.

### Browser tier (problem 5)

- Chosen: the `browser` tier reads every workspace package's `test:browser` script, splits it at `&&`, and runs each `vitest` or `playwright test` part with `pnpm --filter <package> exec`, adding a JSON reporter with its own report file. A build of the selected packages (`pnpm turbo run build --filter=<package>`) runs first, as turbo's `test:browser` task would. The log names the build and each part as it ran, joined by `; `, without the reporter arguments, because no single turbo command runs the parts the same way. A part that is neither runner stops the tier with an error. Runner arguments after `--` reach each part in its runner's terms (step 6): `-t "<pattern>"` becomes `--grep` for Playwright, test files reach every part, and the tool refuses the run when a part's runner does not take an option. The browser tier shares one state per test with the unit tier (step 6, decision in `decisions.md`; STA-330 tracks browser-only failures).
- Alternative A: `pnpm turbo run test:browser -- <reporter arguments>`. Rejected, because turbo appends the arguments to the script's last part only, so app-client's `vitest ... && playwright ...` would hand Vitest's reporter flags to Playwright and leave Vitest without a report.
- Alternative B: have each browser config read a reporter path from an environment variable. Rejected, because every package with browser suites would need the same config code, and app-client's configs live on the open #254 branch.

### Merges (problem 6)

- Chosen: one driver, `scenario-marks merge-driver`, for `scenarios/test-states.json` and the area files, set in `.gitattributes`. `scenarios/run-log.md` uses git's built-in `union`. For the JSON file, the driver merges per test: a side that changed a test's state wins over a side that did not; when both changed it, the rule below picks. For an area file, the driver runs `git merge-file` and then resolves each conflict whose two sides differ only in `# Result:` lines, by the same rule; any other conflict stays and the driver exits non-zero, so git stops as before. `pnpm scenario-marks install-merge-driver` registers the driver in the repository's git config, which every worktree shares, and each marks run warns when the driver is missing. Git falls back to its text merge when the driver is not registered, so an unregistered clone loses nothing.
- Rule (step 6, replacing the step-3 rule): different states keep the failing one, whatever the dates, so the merged mark agrees with the merged `test-states.json`; the same state keeps the earlier date (the run that first showed the state); a dated mark wins over `not run yet` and `no test yet`. Ties keep the current side. The driver passes git's conflict-marker labels (`%S`, `%X`, `%Y`) to `git merge-file`, and falls back to `ours`, `base` and `theirs` on a git that leaves them unexpanded.
- Alternative A: a `scenario-marks resolve` command that an agent runs at each rebase stop. Rejected, because a 70-commit rebase stops many times, and the driver needs no step.
- Alternative B: regenerate every `# Result:` line from the merged `test-states.json` after the rebase. Rejected, because the rebase stops at each conflicting commit before any later step can run.

### Failing marks that outlive their test (problem 7)

- Chosen: when this run reported a scenario's test, the tool recomputes the mark, and a failing mark with no failing test left becomes `not run yet` (or a passing mark when every test passed). A `not run yet` computed state still leaves a passing mark alone, as today.
- Alternative: drop the failing state of the passing test only and keep the mark. Rejected, because the mark then names a failure that no longer exists.

### STA-290 items

- Done here: the worker limit (`--workers`, defaulting to `VITEST_MAX_WORKERS`, passed as `--maxWorkers`), the package filter (`--filter`), and the logged command.
- Not done here: rewriting marks whose commit is not an ancestor of `HEAD`. Under rebase-only merges, every branch mark names a commit that leaves the branch at each rebase, so the rewrite needs a rule for what the new mark says. The item stays on STA-290.

## Test plan

Tests live in `packages/cli/__tests__/scenario-marks.test.ts` and run the script against a temporary repository with fake reports, as the existing tests do. Tool runs use a fake `pnpm` on `PATH` that writes a canned report and records its arguments.

- A plain full-tier run logs `pnpm turbo run test --continue --concurrency=2` (R8).
- A filtered run with a worker limit and `-t` logs and runs `--filter=<package>` and `-- --maxWorkers=2 -t '<pattern>'` (R1).
- An `aws` run logs the prefix, the region from `.env.local` and the teardown mode (R2).
- `--reports` without a record and without `--command` fails; with `--command` it logs that command (R3).
- `--reports` with the tool's own reports uses the record's commit and command (R3).
- `--inconclusive` after a tool run logs the run's start commit and command, counts its reports, and deletes the record (R3).
- `--reports` refuses a `HEAD` newer than the reports without `--commit` (R3).
- A zero-result file raises no warning (R4).
- The `browser` tier builds, runs a Vitest part and a Playwright part, logs them, and marks from both (R5); a part that is neither runner stops the tier.
- The merge driver: JSON merges per test by the rule; an area-file conflict in `# Result:` lines resolves; any other conflict stays with exit 1 (R6).
- A failing mark becomes `not run yet` when its failing test passes and another test never ran (R7).
- A real rebase of #271, #254 and #273 onto this branch in a scratch clone, with the driver registered, stops on no file under `scenarios/` except for conflicts outside marks (R6).
- One real `pnpm scenario-marks unit --filter <package>` on a small package shows the row it writes (R1).

## Verification

- Trial rebases ran in a scratch clone on 2026-12-08, onto `main` at `1ce02a8e` without the driver and onto this branch at `01043028` with the driver registered. A trial took the PR's side of each conflict to get past it; the trial heads were checked, not kept.
  - #271 (`ac956b47`, 76 commits): without the driver, the rebase stopped on `scenarios/run-log.md` and on `e2e-aws/src/journey.ts`; with it, the rebase stopped only on `e2e-aws/src/journey.ts`, a code conflict with `main`.
  - #254 (`920b23da`, 94 commits): one stop on `scenarios/run-log.md` without the driver; none with it.
  - #273 (`e6b200b1`, 45 commits): one stop on `scenarios/run-log.md` without the driver; none with it.
  - Every driver head held no conflict markers under `scenarios/` and a valid `test-states.json`. The strict checker gave 0 errors on the #271 and #254 heads. The #273 head gave the same 9 errors as its baseline head, from the branch's own open feature questions.
- One real run, `pnpm scenario-marks unit --filter @starkeep/admin-manifest --workers 2` on `01043028`, passed 165/0/0 and appended this row, which this branch does not keep:

  ```
  | 2026-12-08 | 01043028 | unit | `pnpm turbo run test --continue --concurrency=2 --filter=@starkeep/admin-manifest -- --maxWorkers=2` | yes | 165/0/0 |
  ```
