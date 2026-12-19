# STA-404 step 4: verification runs

Implementer `impl-404`, 2026-12-19. The branch rebased onto main c0fd93e2. The code commits are b863608d (STA-405), d020c844 and 45dc17e9 (STA-404). Every run below ran on 45dc17e9 through `pnpm scenario-marks`, which logged it in `scenarios/run-log.md`. No run changed a mark or a stored test state.

## Runs

| Command                                                                                  | Install record            | Exit | Result                                                                       |
| ---------------------------------------------------------------------------------------- | ------------------------- | ---- | ---------------------------------------------------------------------------- |
| `pnpm scenario-marks unit --filter @starkeep/cli --filter @starkeep/e2e-aws --workers 2` | 853d19ab (another commit) | 0    | 715/0/0                                                                      |
| `pnpm scenario-marks integration --filter @starkeep/cli --workers 2`                     | c0fd93e2 (another commit) | 0    | 162/0/0; record unchanged                                                    |
| `pnpm scenario-marks integration --filter @starkeep/cli --workers 2`                     | 853d19ab (another commit) | 143  | stopped by the agent after about 10 s; inconclusive                          |
| `pnpm scenario-marks integration --filter @starkeep/cli --workers 2`                     | 45dc17e9 (current)        | 0    | 162/0/0                                                                      |
| `pnpm scenario-marks unit --markers-off --filter @starkeep/e2e-aws --workers 2`          | 45dc17e9 (current)        | 0    | 137/0/0; 0 known failures; 0 unexpected failures                             |
| `pnpm scenario-marks unit --markers-off --workers 2`                                     | 45dc17e9 (current)        | 1    | 6904/37/0; 37 known failures; 0 unexpected failures; no `failure-record` row |

## What the runs show

- The stale-record run and the current-record run of the CLI integration tier both gave 162/0/0 (requirement 1). The stale-record run printed no stale-build warning in its log.
- The stale-record run left `node_modules/.starkeep-install.json` unchanged: the file's SHA-1 read 0d0799e3 and its modification time read 13:09:04 both before and after the run (requirement 2).
- The run without markers for `@starkeep/e2e-aws` exited 0, and the whole core's run without markers listed no row for `failure-record.unit.test.ts` and no unexpected failure (requirements 4 and 5). The whole run still exits 1 for 26 unconfirmed known failures of other packages, by the third non-goal of `fast-track.md`.
- Before the STA-405 fix, `pnpm exec vitest run --config vitest.unit.config.ts --project unit --maxWorkers=2 --reporter=default --reporter=../scripts/vitest-markers-off-reporter.mjs src/failure-record.unit.test.ts` in `e2e-aws` on the rebased 853d19ab failed "a step that fails as expected" and "counts neither of them as a failure of the run" (problem 3, observed).
- The new test "neither warns nor installs under --no-install, whatever the record says (STA-404)" failed on the wrapper's warning before d020c844, and passed after it.

## Notes

- The agent stopped the third run because the record named the rebased intake commit, not the head, so the run would not have been a current-record run. The stopped run left two data servers and two Drive servers running; the agent stopped them. A friction entry records this.
- Every run after the first printed "Warning: the working tree has changes outside scenarios/", while `git status --short` showed only `scenarios/run-log.md`. The marks tool trims the first status line's leading space. A friction entry records this.

# STA-404 step 7: test tiers on the final head

Shipper `ship-404`, 2026-12-19. Main still read c0fd93e2, so the branch needed no rebase. `pnpm install --frozen-lockfile` set the install record to the head cc51f1dd first. Every run below ran on cc51f1dd, each tier through `pnpm scenario-marks` in a test-run slot of `run-tier.py slot`, and the marks tool logged each run in `scenarios/run-log.md`. No run changed a mark or a stored test state.

## Runs

| Command                                                                         | Install record            | Exit | Result                                                                     |
| ------------------------------------------------------------------------------- | ------------------------- | ---- | -------------------------------------------------------------------------- |
| Tier 1 checks of the CI job "Tier 1 (format, lint, typecheck)", listed below    | cc51f1dd (current)        | 0    | every check passed                                                         |
| `pnpm scenario-marks unit --workers 2`                                          | cc51f1dd (current)        | 0    | 6941/0/0                                                                   |
| `pnpm scenario-marks unit --markers-off --filter @starkeep/e2e-aws --workers 2` | cc51f1dd (current)        | 0    | 137/0/0; 0 known failures; 0 unexpected failures                           |
| `pnpm scenario-marks integration --workers 2`                                   | c0fd93e2 (another commit) | 0    | 1196/0/0; the CLI package 161 passed, 1 expected failure; record unchanged |
| `pnpm scenario-marks e2e --workers 2`                                           | cc51f1dd (current)        | 0    | 51/0/0                                                                     |

The tier 1 checks ran in this order, each with exit 0: `pnpm changeset status --since=origin/main`, `pnpm format:check`, `pnpm check:scenarios` (2065 scenarios, 0 errors), `pnpm check:icons`, `test ! -d example-app/vendor` and `pnpm turbo run lint typecheck --concurrency=2` (54 tasks successful).

## What the runs show

- The whole integration tier passed with an install record that named another commit (requirement 1). Turbo executed the CLI package's integration task ("cache bypass"), and the log holds no stale-build warning.
- The record's SHA-1 read 0d0799e3 and its modification time read 13:44:37 both before and after the integration run (requirement 2). The script then set the record back to the head before the tier 2 run.
- The run without markers for `@starkeep/e2e-aws` exited 0 with no known failure and no unexpected failure (requirements 4 and 5).

# STA-404 step 7: rebase onto STA-353 slice A and the tiers on the rebased head

Shipper `ship-404r`, 2026-12-19. #302 (STA-353 slice A) merged into main at 1c09c818, so the branch rebased once onto 1c09c818 (decision "STA-404 · step 7 · 2026-12-19 — Rebase onto STA-353 slice A"). The rebased head reads 1eee48b6. `pnpm install --frozen-lockfile` set the install record to 1eee48b6 first. Every tier below ran on 1eee48b6 through `pnpm scenario-marks` in a test-run slot of `run-tier.py slot`, and the marks tool logged each run in `scenarios/run-log.md`. No run changed a mark or a stored test state.

## Runs

| Command                                                                         | Install record            | Exit | Result                                                                     |
| ------------------------------------------------------------------------------- | ------------------------- | ---- | -------------------------------------------------------------------------- |
| Tier 1 checks of the CI job "Tier 1 (format, lint, typecheck)", listed below    | 1eee48b6 (current)        | 0    | every check passed                                                         |
| `pnpm scenario-marks unit --workers 2`                                          | 1eee48b6 (current)        | 0    | 7186/0/0                                                                   |
| `pnpm scenario-marks unit --markers-off --filter @starkeep/e2e-aws --workers 2` | 1eee48b6 (current)        | 0    | 143/0/0; 0 known failures; 0 unexpected failures                           |
| `pnpm scenario-marks integration --workers 2`                                   | 1c09c818 (another commit) | 0    | 1223/0/0; the CLI package 161 passed, 1 expected failure; record unchanged |
| `pnpm scenario-marks e2e --workers 2`                                           | 1eee48b6 (current)        | 0    | 51/0/0                                                                     |

The tier 1 checks ran in this order, each with exit 0: `pnpm changeset status --since=origin/main`, `pnpm format:check`, `pnpm check:scenarios` (2089 scenarios, 0 errors), `pnpm check:icons`, `test ! -d example-app/vendor` and `pnpm turbo run lint typecheck --concurrency=2` (54 tasks successful).

## What the runs show

- The whole integration tier passed with an install record that named main's head 1c09c818 instead of the branch head (requirement 1). Turbo executed the CLI package's integration task ("cache bypass"), and the log holds no stale-build warning.
- The record's SHA-1 read 1b58e95e and its modification time read 14:15:27 both before and after the integration run (requirement 2). The agent then restored the record of the head before the tier 2 run.
- The run without markers for `@starkeep/e2e-aws` exited 0 with no known failure and no unexpected failure (requirements 4 and 5). The run counts 143 tests, against 137 before the rebase, because #302 added `lambda-durations.unit.test.ts`.
