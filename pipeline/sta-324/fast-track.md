# STA-324 and STA-321: the e2e-aws harness hands shared test stacks over cleanly

This fast-track document replaces steps 1 to 3 (requirements, scenarios, plan) for two harness tickets on `main` at `1ce02a8e`. STA-324 collects the friction of theme B in `~/projects/starkeep/2026-12-08-friction-triage.md`. STA-321 stops every tier-3 run on a stack that an earlier run left with lost files. Both change only the tier-3 harness in `e2e-aws/`, so one PR carries both (decision "STA-324 · step 1" in `pipeline/sta-324/decisions.md`).

## Problems

1. Each prefix's run state lives in the worktree that last ran the prefix (`e2e-aws/.run/<prefix>/`). Every new worktree must find that folder and copy it by hand, or the run bootstraps a second admin or fails its sign-in (STA-324; friction ship-297).
2. A hung installer CLI runs into the step's 30-minute timeout, and its process tree keeps running after vitest exits. A run on 2026-12-08 lost 30 minutes to an uninstall that hung on a DSQL connect, and the child held a socket until an agent killed it by hand (STA-324; friction ship-305).
3. ESLint matches no file under `e2e-aws/`, and `@starkeep/e2e-aws` has no `lint` script, so `pnpm lint` passes without checking the harness (STA-324; friction fix-316).
4. No rule keeps a static check from running in a worktree while a tier-3 run builds packages there. A typecheck read a half-built `index.d.ts` and failed (STA-324; friction ship-254).
5. The steps "a row reaches the cloud ahead of its file, and the cloud's bytes watermark waits for the file" and "a file that reaches S3 before the cloud's walk does is served at once" assert that the desktop owes the cloud no file in the whole library. On a stack where an earlier run lost a file for good, the cloud's walk over that run's node stops at the lost file, the count never reaches 0, and both steps fail on every later run. Bail then skips every later step (STA-321; friction ship-254).

## Requirements

- R1. The core harness keeps each prefix's run state outside every worktree, at `~/.local/state/starkeep-e2e/<prefix>/`. The variable `STARKEEP_E2E_STATE_DIR` replaces the root `~/.local/state/starkeep-e2e`. The journey, the app cloud run and the custom-domain suite all read and write that one folder by default.
- R2. A caller that passes `runStateDir` keeps today's layout `<runStateDir>/.run/<prefix>/`, so the starkeep-apps journeys work unchanged until STA-326 moves them.
- R3. A one-time migration moves a kept-up stack's state into the new folder. `e2e-aws/README.md` section "Run state" names the copy command, which copies `config.json` and `admin.json` from the old folder and leaves the old folder unchanged. A run whose new folder lacks `config.json` while the running checkout's `e2e-aws/.run/<prefix>/config.json` exists prints that command before it starts, so nobody bootstraps a second admin by accident.
- R4. Each installer CLI call, each teardown script, the update-bootstrap preview and the custom-domain suite's `starkeep` commands run in their own process group under a timeout below their step's timeout. No teardown is stopped by a limit before 75 minutes, so a healthy teardown finishes. A process that the call started in a group of its own, such as a Pulumi plugin, dies with the call. On a timeout, the harness stops the whole group and fails with the call's label, the limit and the last lines of the call's output.
- R5. The journey's end stops every process group the harness started that still runs, whether the journey passed, failed or timed out. A signal that ends the test process stops them too.
- R5a. A second journey on a prefix that a running journey holds refuses to start and names the holder's pid and checkout. A holder whose process has ended loses the prefix to the new run, with a note (step 6).
- R6. The two row-ahead steps assert only the files they write. Each step reads the owed-file count before it writes its files. The first step asserts that both its files count as owed once their bytes return, and each step asserts that the count returns to the step's starting count once the walk passed its files. A count at its cap fails the step, because a capped count says nothing about one file.
- R7. ESLint covers `e2e-aws/src/**/*.ts`, `@starkeep/e2e-aws` has a `lint` script, and lint passes.
- R8. `skill-profiles/test-changes.md` names the run-state path and says that no build, typecheck, lint or other tier runs in a worktree while a tier-3 run builds packages there.
- R9. The fix does not decide how Starkeep treats a file lost for good (open owner question F60 with Q43 and STA-190).

## Scenario changes

None. No scenario cites the two row-ahead steps or the harness helpers, and no step title changes.

## Plan

### Fix 1: run state outside the worktrees (problem 1, R1 to R3)

- Chosen: `runPaths(prefix)` without a base resolves `<root>/<prefix>/`, where the root is `STARKEEP_E2E_STATE_DIR` or `~/.local/state/starkeep-e2e`. `legacyRunStateNotice(prefix)` returns the copy command when the new folder lacks `config.json` and the running checkout's old folder holds one; the journey and the app cloud run print it at their start. `turbo.json` passes `STARKEEP_E2E_STATE_DIR` through to `test:aws` and `test:aws:custom-domain`.
- Alternative A: a fixed folder under `~/projects/starkeep/`. Rejected, because the harness would then encode one operator's checkout layout.
- Alternative B: keep the folder in the worktree and have the coordinator's lock note name the worktree that holds it. Rejected, because every new worktree would still need a hand copy.
- Alternative C: copy the two cross-run files automatically when the new folder lacks them. Rejected, because the project builds no migrations in development (`CLAUDE.md`), the copy runs only once per prefix, and the operator should choose which worktree's state is current when several hold one.
- Alternative D: copy the whole old folder. Rejected, because only `config.json` and `admin.json` survive between runs (`e2e-aws/src/run-state.ts`, module header), and a copy of `data.db` taken during a live run could be torn.

### Fix 2: process groups and timeouts (problem 2, R4 and R5)

- Chosen: a new module `e2e-aws/src/cli-process.ts` runs a command detached, so the command leads its own process group, with stdin closed and output both streamed and kept. A timer stops the group with SIGTERM, then SIGKILL after 10 seconds, and rejects with `CliTimeout`, a `CliFailure` whose message holds the last 40 lines of output. A registry holds every live group; `stopLiveCliProcesses()` stops them all, and the journey's `afterAll` calls it first. The module also stops every live group on the process's `exit` event and on SIGINT, SIGTERM and SIGHUP, then lets the signal take its usual effect. `runInstallCli`, `runTeardownScript` (now async) and the update-bootstrap step run through the module.
- Per-call limits: the cloud data server install 25 minutes; an app install, an app uninstall and an address change 20 minutes; the Drive install 15 minutes; deleting an app's data 10 minutes; a teardown script 75 minutes; the update-bootstrap preview 10 minutes; a custom-domain `starkeep` command 10 minutes. The journey's steps allow 30 minutes, and its teardown hook 90 (step 6 raised the teardown limits; see decisions.md). The custom-domain suite allows 60 minutes per step, and its CLI calls pass 50 minutes, because a certificate validation and a CloudFront change take longer than a journey step's work. A caller may pass its own limit.
- Alternative A: kill the process tree that `ps` lists under the child, without a new group. Rejected, because the ticket asks for the group, and a grandchild that its parent's death reparents escapes a tree walk.
- Alternative B: one limit for every call. Rejected, because a hang in a fast call would still cost most of a step.

### Fix 3: the row-ahead steps assert their own files (problem 5, R6 and R9)

- Chosen: `driveFilesOwed()` returns the count and its cap flag. A pure helper `filesOwedSince(start, now)` in `e2e-aws/src/owed-files.ts` returns the change and throws when either count is capped. Each step reads the count before `rowAheadOfItsFile`. The first step's middle assertion becomes "at least 2 more than at the start" (before: "more than 0"), and both steps end on "the same as at the start" (before: "0"). On a clean stack the start count is 0, so the end assertion equals today's. The step logs a start count above 0, so a reader sees the files an earlier run left.
- Alternative A: `POST /sync/verify` lists the owed files, and the steps look for their own keys. Rejected, because the change touches the sync engine and a route contract for a harness need.
- Alternative B: replace the count with the per-file checks the steps already make (S3 holds the file, the watermark passed it). Rejected, because the count is the only check of the desktop's own view, and dropping the check loosens what the steps prove.
- Alternative C: delete the lost files' rows before the steps. Rejected, because the deletion would decide how Starkeep treats a file lost for good (R9).

### Fix 4: lint (problem 3, R7)

- `eslint.config.js` adds `e2e-aws/src/**/*.ts` to the TypeScript block, and `e2e-aws/package.json` gains `"lint": "eslint src/"`. ESLint then reports no finding in `e2e-aws/src` at `1ce02a8e`, so no lint-fix commit follows.

### Fix 5: profile (problem 4, R8)

- `skill-profiles/test-changes.md` section "Development environments" names the run-state path, its variable and the migration. A new bullet says that a tier-3 run builds packages in its worktree, so builds, typechecks, lint and other tiers wait for the run or use another worktree. Section "Environments" names the new folder in its "in use" rule.

### Files

- `e2e-aws/src/run-state.ts`, `e2e-aws/src/run-state.unit.test.ts` (new): fix 1.
- `e2e-aws/src/cli-process.ts` (new), `e2e-aws/src/cli-process.unit.test.ts` (new), `e2e-aws/src/installers.ts`, `e2e-aws/src/app-cloud-run.ts`, `e2e-aws-custom-domain/src/custom-domain.test.ts`: fix 2.
- `e2e-aws/src/owed-files.ts` (new), `e2e-aws/src/owed-files.unit.test.ts` (new): fix 3.
- `e2e-aws/src/journey.ts`: fixes 2 and 3.
- `e2e-aws/src/index.ts`: exports.
- `e2e-aws/package.json`, `eslint.config.js`: fix 4; `turbo.json`: fix 1.
- `e2e-aws/README.md`, `skill-profiles/test-changes.md`: documentation.

### Collisions with open PRs

`git merge-tree` of this branch's head `26481e86` with each PR's head (2026-12-08) shows the overlaps below. Both PRs also conflict in `scenarios/run-log.md`, which this branch leaves alone.

- #273 (STA-309, `feat/sta-309-database-backups`) conflicts in `e2e-aws/src/installers.ts`: #273 adds the `--delete-backups` argument to `runTeardownScript` and to its hand-teardown message, and this branch makes the same function async on `runCliProcess`. The second branch to merge keeps both. `e2e-aws/package.json` and `e2e-aws/src/journey.ts` (#273's import near line 91 and `defineBackupSteps` near line 2677) merge cleanly.
- #271 (STA-148, `feat/sta-148-cost-source`) conflicts in `e2e-aws/src/journey.ts` only at its `cost-report-steps.js` import beside `app-client-adoption.js`, a conflict #271 already has with `main`. Its `costReport.defineBaseline()` after the update-bootstrap step and `costReport.defineAfterInstall()` merge cleanly next to this branch's rewrite of the update-bootstrap step.

## Test plan

- Unit, R1: `runPaths` without a base resolves under `STARKEEP_E2E_STATE_DIR`, and under `~/.local/state/starkeep-e2e` when the variable is unset; with a base it keeps `<base>/.run/<prefix>`. Fails before the fix: the default resolves inside the package.
- Unit, R3: `legacyRunStateNotice` returns a copy command that names both folders when only the old folder holds `config.json`, and nothing when the new folder holds one or the old folder is absent. Fails before the fix: the function does not exist.
- Unit, R4: a command that starts a background grandchild and hangs fails at its limit with `CliTimeout`, its message holds the command's last output, and the grandchild is gone. Fails before the fix: the module does not exist.
- Unit, R5: `stopLiveCliProcesses()` stops a running group, and the call's promise rejects.
- Unit, R4 (step 6): a child that leads its own group, and ignores SIGTERM, dies when its parent's call times out. Fails before the fix: the child outlives the call. A failed call keeps its exit code. The teardown limit is 75 minutes, and the teardown hook allows at least 10 minutes more.
- Unit, R5a (step 6): the lock records the run's pid and checkout, refuses a second run while the holder lives, takes over a dead or unreadable lock with a note, and releases only its own lock. Fails before the fix: the functions do not exist.
- Unit, R6: `filesOwedSince` returns the change and throws on a capped count.
- Static: `pnpm --filter @starkeep/e2e-aws lint`, `pnpm --filter @starkeep/e2e-aws typecheck`, `pnpm --filter @starkeep/e2e-aws-custom-domain typecheck`, `pnpm format:check`, `pnpm check:scenarios:strict`.
- Tier 3 (pending): a standard run on `sktest95`, whose run state holds the files STA-321 describes, by a later shipper. The two row-ahead steps pass, and every later step runs. Before that run, copy `sktest95`'s state into the new folder (section "Run state" of `e2e-aws/README.md`).
