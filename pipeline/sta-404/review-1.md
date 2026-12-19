Reviewed head: 4b7993ab51c19fa42e2179523cf4b77798d4617c

# STA-404 review 1: test isolation fast track (with STA-405)

Reviewer A (`rev-404`), step 5, 2026-12-19. The review covers `origin/main...HEAD` of `fix/sta-404-test-isolation` (merge base c0fd93e2) against `fast-track.md` and `decisions.md`. It follows the `write-self-code-review` skill in autonomous mode with the pipeline checks of section "Step 5: First review" of the `feature-pipeline-coordinator` skill.

## Findings

1. The header comment of `scripts/starkeep.mjs` said that `--no-install` skips the install, but the wrapper still installs a checkout that was never installed. A reader of the header could expect the flag to skip every install. [fixed]
2. No automated test guards requirement 2: a later wrapper call in a CLI integration suite without `--no-install` would again install into the contributor's checkout, and only a by-hand run with a stale install record would notice. [design]

## Checks the brief names

### Each fix removes the stated defect, and each test fails before its fix

- The new wrapper test "neither warns nor installs under --no-install, whatever the record says (STA-404)" fails on main's `scripts/starkeep.mjs` and passes on the branch. This reviewer ran `pnpm exec vitest run --project unit --maxWorkers=2 __tests__/wrapper-install-record.test.ts` in `packages/cli` with main's wrapper copied in: 1 failed, 8 passed, exit 1, on the new test. On the branch's wrapper the same command gave 9 passed, exit 0.
- The STA-405 defect reproduces on main's test file and disappears on the branch. This reviewer ran `pnpm exec vitest run --config vitest.unit.config.ts --project unit --maxWorkers=2 --reporter=default --reporter=../scripts/vitest-markers-off-reporter.mjs src/failure-record.unit.test.ts` in `e2e-aws`. With main's test file: 2 failed ("a step that fails as expected" and "counts neither of them as a failure of the run"), 8 passed, exit 1. With the branch's file: 8 passed, exit 0. A plain run of `failure-record.unit.test.ts` and `run-outcome.unit.test.ts` gave 10 passed, exit 0.
- The new plain-object test "counts neither an expected failure that failed, nor a passed or skipped step" passes on main too. The test needs no failing run, because `stepFailedRun` itself does not change: the test takes over the hook-time cases of the removed reading test. `run-outcome.unit.test.ts` keeps the real hook order covered through its rows `{}` and `{ markedStepPasses: true }` (requirement 6).
- The harness change has no automated test of its own (finding 2). Problem 2 of `fast-track.md` records the observed rewrite of the install record before the fix, and `tiers.md` records an unchanged record after the fix.

### `--no-install` and the warning an operator could miss

The flag hides no warning that an operator relies on. No document, help text or scenario names `--no-install` (`git grep -n no-install -- '*.md'` outside the feature folder and the run log finds nothing), and the CLI never sees the flag, because the wrapper strips it. A person who types the flag by hand states that the checkout is installed, and the flag already skipped the install that would fix a stale build. Keeping the warning for that person would need a second switch for the tests, which decision 1 of `decisions.md` declines for good reasons. The flows of the changed condition (review property T24) are these:

- Without `--no-install`, every flow keeps its behaviour, and CLI-009, LDS-132 and LDS-133 keep their tests.
- With `--no-install` and a stale record, an ordinary command and `update --platform` or `update --all` lose only the warning. Neither installed before.
- With `--no-install` on a checkout that was never installed, the wrapper still installs, because `installed()` decides first (corner condition 1).

### Wrapper calls that still run without `--no-install`

Every wrapper call of the CLI integration and lifecycle suites now passes the flag, except the two calls of `packages/cli/__tests__/integration/wrapper-json-failure.test.ts`. Those calls run with a `PATH` that holds no `pnpm`, so `checkPnpm` stops the wrapper before any install or record read. One of them passes `--install-first`, which would install despite `--no-install`; the empty `PATH` makes that path unreachable. `install-script.test.ts` hands over to a fake `node` in a scratch clone. `typed-ahead.test.ts` runs the CLI's `io` module directly. The CLI's own `continueAfterPull` reruns the wrapper with `--install-first` after the checkout moves, and no CLI integration test moves the checkout: the one `update --all --to` call in `local-scenarios.test.ts` is refused before any move. The cloud suites `e2e-aws/src/common-data-upgrade.test.ts` and `e2e-aws-custom-domain/src/custom-domain.test.ts` call the wrapper in the checkout without the flag, but only with `update --bootstrap` and similar commands, which never install; they lie outside this change's scope.

### The implementer's `pnpm starkeep status` run

Code reading shows that `status` writes no user data, but it can write bookkeeping files. The wrapper writes nothing for `status` on an installed checkout: it installs only for `setup`, an update of the platform or a checkout never installed, and it writes the restart marker only in the update branch. The CLI then runs `statusCommand` in `packages/cli/src/commands/services.ts`. Its reads are HTTP calls to the local data server, `readConfig`, `wantedServices` and `staleInCheckout`. Its one writer is `serviceStatus` in `packages/operator/src/service-control.ts`:

- `serviceStatus` deletes the pid and meta files under `<data folder>/pids` of a service whose process is gone and whose port is free.
- `serviceStatus` writes pid and meta files through `adoptOrphanWorkspaceDaemon` in `packages/operator/src/daemons.ts` when a workspace daemon of the running checkout holds its port without a pid file. From this worktree the adoption cannot match a daemon of another checkout, because it compares the process's folder with the worktree's.

The worktree has no `.env`, and `.env.local` sets no `STARKEEP_DIR`, so the run used the default data folder. This review did not inspect that folder, by the brief's rule, so whether the run removed a stale pid file remains unknown.

## Review packet

The packet ran with `--base origin/main --scenarios scenarios`; `docs/system-constraints.md` does not exist.

- The skill's checker reported two errors, at `apps/local-data-server/__tests__/integration/sync-over-wire.test.ts` and `scripts/vitest-marker-reporter.mjs`. Neither file changes on this branch, and the repository's own `pnpm check:scenarios` gave 2065 scenarios, 0 errors. Earlier friction entries in the coordinator's `improvement-suggestions.md` already record the same disagreement between the two checkers.
- All six requirements carry no scenario, each with a reason in the requirement table of `fast-track.md`. The reasons hold: the change touches only test tooling and an undocumented test flag.
- The two added tests have no citing scenario, for the same reason.
- The change adds no string of four or more words that a user sees.

## Decision entries

The three entries of `decisions.md` concern test tooling that no user sees, so none meets a condition of section "Owner questions" of the `development-process` skill. The step 4 entry explains the one departure from the plan: the plain-object test split into a counted and an uncounted test.

## 1. Are these the right problems, framed sensibly?

No concerns. Problem 1 states its cause as a hypothesis, problem 2 cites the observed rewrite of the install record, and problems 3 and 4 cite code and an observed run.

## 2. Are these functional changes the right solution to them?

No concerns. The change keeps the operator's behaviour without the flag, and the batch closes both tickets' done criteria by the runs in `tiers.md`.

## 3. Is the design sound, and does it implement the intended behaviour?

Finding 1 is the one concern. Review properties T11 (install), T10 (the checkout shared by concurrent suites), T24 (the changed condition) and P2 (other callers of the wrapper) led to the checks above; each holds. The change keeps both design rules of `skill-profiles/development-process.md`, which concern teardowns and do not apply.

## 4. Is the test coverage strong enough?

Finding 2 is the one concern. The new wrapper test checks the exit code, the absence of both messages, the absence of any `pnpm` call and the CLI's start, for both a stale and a missing record and for both an ordinary command and `update --all`.

## 5. Is it as simple as it can be?

No concerns. The change adds one condition and one argument per helper, and removes a fixture with its hook.

## 6. Do the scenarios hold up?

No scenario changes, and none needs to: the requirement table explains why. No existing scenario or test asserts the warning under `--no-install`.

## Fixed

- Finding 1, commit 941361ca. The header comment now says that an installed checkout gets neither the install of `setup` or the update nor the warning under `--no-install`. The other option, a separate sentence about the never-installed case, repeats what item 2 of the header already says.

## Declined

None.

## For the user

- Finding 2. A guard could fail the CLI integration run when the install record changes during it, such as a check in `packages/cli/__tests__/integration/global-setup.ts` that compares the record's hash before and after the run. The guard would catch a future wrapper call without `--no-install`, at the cost of one more failure path in the global setup. The central `starkeep()` helpers of `harness.ts` and `local-lifecycle.test.ts` already make such a call unlikely, so the guard is optional.
