Reviewed head: 3f6c5293e6651502873d32fda6c03a40e15cee52

# STA-398 review 3: cloud harness guard and install-only setup

Reviewer C (`rev-c-398`), step 6, 2026-12-15. The review covers Reviewer B's commits alone: dc2ad7cf (R8), 53a56b05 (R9) and 3f6c5293 (review 2, state and marks), with the scenario and decision changes in them. The reviewer read the code first, then `plan.md` (sections "Design" and "Test plan") and the step 6 entry of `decisions.md`, and read `review-1.md` and `review-2.md` last. The review follows the `write-self-code-review` skill in autonomous mode.

## Findings at a glance

1. R12. A bootstrap stack that failed to create still stops the release 1 preparation with "is missing output UserPoolId" and no teardown preview when the saved configuration names a gateway. Verdict: declined, with a `# Review:` line on CLOUD-SETUP-374.
2. R13. The test of R8 lets its fake CloudFormation client answer any command, so a read of the wrong stack name passes. Verdict: fix (554c6879).

## Reviewer B's commits

### dc2ad7cf: the version read alone

- `readBootstrapVersion` (`e2e-aws/src/bootstrap-stack.ts`) returns the `BootstrapVersion` output, or undefined for a missing stack or a stack without the output. It reuses `describeStack`, which maps CloudFormation's `ValidationError` to a missing stack and rethrows every other error, so a throttle or a denied read still stops the preparation.
- Release 1's refusal text matches the text the test fakes. `git show 391985a6:e2e-aws/src/bootstrap-stack.ts` refuses every state other than `CREATE_COMPLETE` and `UPDATE_COMPLETE` with "bootstrap stack <name> exists but is in state <state>; preview its teardown (scripts/teardown-bootstrap.sh --dry-run --prefix <prefix> --region <region>), run the teardown without --dry-run, and re-run". The scenario's new outcome therefore holds for a stack without outputs when the saved configuration names no gateway.
- `readBootstrapStack` keeps its other callers: `awsRelease1LayoutReads` in `e2e-aws/src/release-1-layout.ts` and the upgrade and full-database suites. R12 concerns the first.
- The step 6 decision entry settles a harness behaviour that only cloud operators meet, costs one read to reverse, and meets no condition of section "Owner questions" of the `development-process` skill. It stays a decision.

### 53a56b05: the test of env.ts's own parse

- `e2e-aws/src/env.unit.test.ts` imports the real `env.ts` after `vi.resetModules()`, so `env.ts` and `teardown-setting.ts` run again for each case. `STARKEEP_ENV_DIR` points `loadStarkeepEnv` (`packages/app-client/src/load-env.ts`) at an empty folder, so a repository `.env.local` cannot set the variable for the unset case. `HOME` points `liveDeployments()` away from the operator's configuration.
- The warning goes through `process.stderr.write` in `env.ts`, which the test spies on. A `console.warn` would bypass the spy, but `env.ts` does not use one, so the assertion that no warning appears is not vacuous.

### 3f6c5293: review 2, state and marks

- The run-log rows and the `test-states.json` entry match the unit run on 53a56b05 that review 2 names. The `# Result:` line of CLOUD-SETUP-374 keeps its earlier date, as the marks tool keeps a passing mark's first date.

## Checks the brief names

- Departures from the plan: none in these commits. The plan's corner condition 16 excludes a bootstrap stack in a failed state because release 1's `ensureBootstrapStack` names it. dc2ad7cf restores that path for a configuration without a gateway. The plan's step 3, the layout checks before release 1's bootstrap when the configuration names a gateway, leaves the R12 path, which the corner condition did not consider.
- User-visible strings: the commits add none. The new text sits in code comments, test names and scenario steps.
- Reachability: the commits add one read-only `DescribeStacks` call with the operator's ambient credentials in the test harness. No credential, signing capability, role assumption or privileged route changes, so the pass of `docs/reachability-review-requirement.md` does not apply.
- Problems and hypotheses: the commits add no problem and no claim about what a live service sends. The behaviour of a stack whose create failed without rollback, no outputs, comes from CloudFormation's stack model, and the unit test fakes it. The cloud runs at step 7 do not exercise the state.

## 1. Are these the right problems, framed sensibly?

No concerns. R8 and R9 each name an observed failure or a test gap, and review 2 shows the failing run for each.

## 2. Are these functional changes the right solution to them?

No concerns beyond R12.

## 3. Is the design sound, and does it implement the intended behaviour?

### R12. A failed bootstrap stack still stops without advice when the configuration names a gateway (question)

- `prepareRelease1Stack` (`e2e-aws/src/release-1-stack.ts`) runs `release1LayoutProblems` before release 1's bootstrap whenever `readConfig(paths)?.apiGatewayUrl` holds a value. The first check, `hasBootstrapStack` in `awsRelease1LayoutReads` (`e2e-aws/src/release-1-layout.ts`), calls `readBootstrapStack`, and `outputsFromStack` throws "bootstrap stack <name> is missing output UserPoolId" for a stack without outputs. The operator then sees the error and a stack trace, without the state and without the teardown preview that CLOUD-SETUP-374's new outcome states.
- The evidence is code reading alone. No test or run shows the failure, so the scenario carries a `# Review:` line, not a `# Defect:` line (section "Metadata lines" of the `write-scenarios` skill).
- The path needs two faults together: a saved gateway that outlived its cloud, which a teardown run without the run's `STARKEEP_DIR` leaves behind, and a bootstrap create that failed afterwards. The path predates Reviewer B's commits: the plan's step 3 already ran the checks first.
- See section "Declined".

## 4. Is the test coverage strong enough?

### R13. The half-way test accepts a read of any stack (defect)

- The test "hands a bootstrap stack whose create failed half way to release 1's bootstrap, which names its state and the teardown (CLOUD-SETUP-374)" in `e2e-aws/src/release-1-stack.unit.test.ts` answers the first `send` with a `ROLLBACK_COMPLETE` stack, whatever the command and its stack name. `readBootstrapVersion` has no other unit test, so a wrong stack name in it would pass every unit test and show only in a cloud run.
- See section "Fixed".

The R9 test needs no change. Review 2 shows that a revert of `env.ts` to the raw cast fails it.

## 5. Is it as simple as it can be?

No concerns. `readBootstrapVersion` and `readBootstrapStack` each build the stack name and call `describeStack`. One shared helper would save one line and add an indirection.

## 6. Do the scenarios hold up?

- CLOUD-SETUP-374 gains a third `When` with its own precondition, a bootstrap stack that failed to create, after a `Given` about a later cloud. The scenario's second `When` already departs from the `Given` the same way, and the checker accepts both.
- The new outcome states intended behaviour for every saved configuration. R12 adds a `# Review:` line for the path that misses it.
- `pnpm check:scenarios` on the final head: "2042 scenarios in 16 files; 0 errors." The skill's checker with `--questions --feature-questions pipeline --known-reds --diff origin/main` reports only the two errors in files this branch does not change (STA-400).

## Fixed

- R13, commit 554c6879. The test now checks that the real read sends exactly one command, and that the command asks for `<prefix>-bootstrap`. A temporary change of the stack name in `readBootstrapVersion` to `<prefix>-bootstrapX` failed the test with "expected { StackName: 'sktestunit-bootstrapX' } to deeply equal { StackName: 'sktestunit-bootstrap' }", and the restored file passed. The alternative, a separate unit file for `bootstrap-stack.ts`, would repeat the CloudFormation mock for one assertion.

## Declined

- R12. A fix needs one of two changes. The first reads the stack's state in the preparation and skips the layout checks for an unsettled stack, which copies release 1's list of settled states into this checkout; the plan imports release 1's bootstrap precisely so that the preparation restates none of release 1's rules. The second adds a layout problem for an unsettled bootstrap stack, which changes `Release1LayoutReads` and the upgrade suite's first step, code from step 4 that the R8 fix does not touch. Either change serves a case that needs a stale saved gateway and a failed create together, and the error that the operator gets today still names the bootstrap stack. The `# Review:` line on CLOUD-SETUP-374 keeps the path visible for the next change to the layout checks.

## Earlier findings

- R8. Resolved by dc2ad7cf for a saved configuration without a gateway. R12 covers the remaining path.
- R9. Resolved by 53a56b05.
- R10 and R11. Declined in review 2. The review agrees with both arguments.

## Test runs

- `pnpm test --maxWorkers=2` in `e2e-aws` on 3f6c5293: 19 files, 138 passed, 1 expected fail.
- The R13 test alone, with the temporary stack-name change in `readBootstrapVersion`: 1 failed. With the file restored: 11 passed.
- `pnpm scenario-marks unit --filter @starkeep/e2e-aws --workers 2` on 554c6879: 139/0/0 passed/failed/skipped, 0 marks changed.
- `pnpm format:check`, `pnpm check:scenarios`, `pnpm check:icons`, `pnpm changeset status --since=origin/main` and `pnpm turbo run lint typecheck --concurrency=2` on 554c6879, with this review's scenario line in the tree: each exited 0.

## For the user

None.
