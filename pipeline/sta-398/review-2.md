Reviewed head: c3725bec71945c2b1e4608d66d7329297179d29a

# STA-398 review 2: cloud harness guard and install-only setup

Reviewer B (`rev-b-398`), step 6, 2026-12-15. The review covers the whole change, `origin/main...HEAD` of `chore/sta-398-cloud-harness-guard`, against `plan.md` (sections "Design" and "Test plan"), `requirements.md` and `decisions.md`. The reviewer read the code before `review-1.md`, and gave extra attention to the commits after 0f6b9f6a: 5ee96616, 2250aeec, 5c4b1216 (R1) and 67c122e0 (R2). The review follows the `write-self-code-review` skill in autonomous mode.

## Findings at a glance

1. R8. The release 1 preparation stops with "bootstrap stack <prefix>-bootstrap is missing output UserPoolId" on a bootstrap stack whose create failed half way, without the teardown advice that release 1's own code gives. Commit 67c122e0 brought the case in. Verdict: fix (dc2ad7cf).
2. R9. No test covers `env.ts`'s own parse of `STARKEEP_AWS_TEARDOWN`. Every unit file that covers a teardown site mocks `env.ts` and parses inside the mock, so `env.ts` could go back to the raw cast with every test green. Verdict: fix (53a56b05).
3. R10. `scripts/scenario-marks.mjs` writes the raw `STARKEEP_AWS_TEARDOWN` value into a cloud run's run-log row, not the mode that the harness acts on. Verdict: declined.
4. R11. A bootstrap stack from a commit between release 1 and the bootstrap version (35f9b961) reports no version, so the R2 check passes it. Verdict: declined.

## The commits after the first review

### R2's claim: release 1's template never writes a `BootstrapVersion` output

The claim holds for release 1:

- `git grep -n BootstrapVersion 391985a6 -- packages/aws-bootstrap e2e-aws/src` finds nothing. Release 1's `ensureBootstrapStack` (`git show 391985a6:e2e-aws/src/bootstrap-stack.ts`) renders its template without a version, and the checkout `~/projects/starkeep/starkeep-core-release-1` sits at 391985a6.
- The output came with 35f9b961 (STA-295, 2026-12-11), after release 1. Every template since renders it for both versions (`BootstrapVersion` in the outputs of `packages/aws-bootstrap/src/bootstrap/bootstrap-template.ts`).

The review then traced each stack shape that the preparation can meet:

- No bootstrap stack: no version, so the preparation goes on and release 1 creates the stack.
- Release 1's stack, complete: no version, so the preparation goes on. The layout checks run first when the saved configuration names a gateway.
- A later stack, complete: the stack reports version 1 or 2, so the preparation refuses with the teardown preview.
- A later stack after a failed update that rolled back: CloudFormation keeps the outputs of the last good template, which report the version, so the preparation refuses.
- Release 1's stack after a later release's update failed and rolled back: the outputs are release 1's again and report no version. Release 1's `ensureBootstrapStack` then refuses the state `UPDATE_ROLLBACK_COMPLETE` with its teardown advice.
- A stack whose create failed half way, from any release: the stack has no outputs. At c3725bec, `readBootstrapStack` threw on the first missing output before release 1's code could name the state (R8). After dc2ad7cf, the version read answers none, and release 1's `ensureBootstrapStack` refuses the state with its teardown advice, as the plan's corner condition 16 states.
- A stack from a commit between release 1 and 35f9b961: no version, so the R2 check passes it (R11).

### The teardown setting parser and its callers

`env.ts` parses `STARKEEP_AWS_TEARDOWN` once through `parseTeardownSetting` (`e2e-aws/src/teardown-setting.ts`), and every site that picks a teardown reads the parsed `TEARDOWN`:

- The journey and the upgrade suite use `teardownScript` (`trackRunOutcome` in `e2e-aws/src/failure-record.ts`), which answers no script for `none`.
- `finishAppCloudRun` (`e2e-aws/src/app-cloud-run.ts`) keeps the stack for `none`, runs `teardown-cloud-data-server.sh` for `apps` and `teardown-bootstrap.sh` otherwise. With a parsed value, only `all` reaches the last branch.
- The custom-domain suite's last step keeps the stack for `none`, runs `teardown-bootstrap.sh` for `all` and `teardown-cloud-data-server.sh` otherwise, which a parsed value leaves for `apps` alone. The suite imports `TEARDOWN` through `@starkeep/e2e-aws`, which re-exports `env.ts`.
- `cost-report-steps.ts` runs its last steps for `all` alone, and the journey's step for APP-LIFE-170 skips for `none`. A value that names no setting reads as `none` at both.

Two readers of the raw variable remain, and neither picks a teardown. `scripts/scenario-marks.mjs` (`cloudPrefix`) records the raw value in a cloud run's run-log row (R10). The fixture suite in `e2e-aws/src/run-outcome.unit.test.ts` reads the raw value, and its rows set only unset, `apps` and `none`, which read the same either way. A search of the apps repository's code found no reader. No caller in starkeep-core reads the raw variable for a decision.

One effect of the parse goes beyond typos: an empty value now reads as `all` at every site. Before, the journey kept the stack for an empty value and the upgrade suite tore it down. The step 5 decision entry names the rule.

### 5ee96616 and 2250aeec

- 5ee96616 makes the journey and the upgrade suite print `STARKEEP_AWS_TEARDOWN=<value>` whenever a passing run keeps the stack. The code matches the commit message, and the unit run below passed on the final head.
- 2250aeec drops an assertion on a file that `install` has no path to. `installAppOnStack` takes no run-file path, so the assertion could not fail, and the lock cases cover a suite that holds the prefix. The plan's further test "`install` leaves the run file of another suite untouched" goes with it; the departure is sound, because no code path could break it.

## Checks the brief names

### Every cloud entry point refuses before its first change

The review confirmed the order that review 1 lists, in the code: the journey, the vault rotation suite, the upgrade suite, the full-database suite, the custom-domain suite, `app-cloud-run.ts prepare`, `install` and `finish`, and `release-1-stack.ts` each call `refuseUnlessDisposable` before their first AWS call, their run lock and their first run-state write. The child-run tests of CLOUD-SETUP-370 drive each real suite file and passed on the final head.

### Decision entries

The review checked all 21 entries of `decisions.md` at c3725bec, and the step 6 entry this review adds, against section "Owner questions" of the `development-process` skill. Each entry settles a behaviour of the test harness that only cloud operators and app developers meet. None changes what a product user can do or see, which data the product keeps, or a contract with another system, and each costs little to reverse. None is an owner question.

The two teardown entries (step 4 and step 5) change `finish` and the custom-domain suite for a value that names no setting, where `requirements.md`, section "Non-goals", keeps their teardown unchanged for a disposable stack. The change touches invalid values alone, keeps the stack in every such case, and the entries log it, so the entries stay decisions.

### Departures from the plan

- The child-run support reads the default reporter's output, not the JSON reporter's. A step 4 entry logs the change.
- The error-line classifier is wider than the plan's wording (review 1, R7, declined).
- The plan's further test on another suite's run file went (2250aeec), as section "5ee96616 and 2250aeec" explains.
- The preparation reads the bootstrap stack's version before it reads the saved configuration (67c122e0), and reads the version alone since dc2ad7cf. The step 5 and step 6 entries log both.
- The step 7 cloud runs of section "Cloud runs at step 7" are still to come, as the plan intends.

## 1. Are these the right problems, framed sensibly?

No concerns. Each problem carries its evidence or the label "hypothesis" (`requirements.md`, section "Problems"), and no problem rests on what a live service sends.

## 2. Are these functional changes the right solution to them?

No concerns. Each requirement has its code, and no decision entry settles an owner question.

## 3. Is the design sound, and does it implement the intended behaviour?

### R8. A half-created bootstrap stack stops the preparation without advice (defect)

- `prepareRelease1Stack` (`e2e-aws/src/release-1-stack.ts`) read the version through `readBootstrapStack` (`e2e-aws/src/bootstrap-stack.ts`), which builds every output first and throws "is missing output UserPoolId" for a stack without outputs. A stack whose create failed half way has no outputs, so the command ended with that error and a stack trace, without the state and without the teardown preview. Release 1's `ensureBootstrapStack`, which ran first before 67c122e0, names the state and the teardown. The plan's corner condition 16 relies on that advice.
- The failing test: "hands a bootstrap stack whose create failed half way to release 1's bootstrap, which names its state and the teardown (CLOUD-SETUP-374)" in `e2e-aws/src/release-1-stack.unit.test.ts`, which drives the real CloudFormation read against a mocked client that answers `ROLLBACK_COMPLETE` without outputs. Before the fix, the test failed with "Received: bootstrap stack sktestunit-bootstrap is missing output UserPoolId".
- See section "Fixed".

### R11. A bootstrap stack from between release 1 and the bootstrap version passes the check (question)

- A stack that a commit between 391985a6 and 35f9b961 created reports no version, so `prepareRelease1Stack` treats it as release 1's when the saved configuration is lost. See section "Declined".

## 4. Is the test coverage strong enough?

### R9. No test covers `env.ts`'s parse of the teardown setting (defect)

- `e2e-aws/src/app-cloud-run.unit.test.ts` mocks `./env.js` and calls `parseTeardownSetting` inside its getter for `TEARDOWN`. Every other unit file that touches a teardown site mocks `env.ts` or reads the helper alone. A revert of `env.ts` to `process.env.STARKEEP_AWS_TEARDOWN as TeardownMode` would leave every test green, which is the weakness R1 set out to close.
- See section "Fixed".

The other tests cover the plan's sections "Scenario tests" and "Further tests", and each cited test asserts the outcome its scenario states.

## 5. Is it as simple as it can be?

No concerns. `readBootstrapVersion` adds one exported read next to `readBootstrapStack`, and the preparation's dependency shrinks to the one value it needs.

## 6. Do the scenarios hold up?

- `pnpm check:scenarios` on 53a56b05 reported "2042 scenarios in 16 files; 0 errors." The skill's checker with `--questions --feature-questions pipeline --known-reds --diff origin/main` reported only the two errors in `apps/local-data-server/__tests__/integration/sync-over-wire.test.ts` and `scripts/vitest-marker-reporter.mjs`, which this branch does not change (STA-400).
- CLOUD-SETUP-374 gains the case of a bootstrap stack that failed to create, with its test (R8). CLOUD-SETUP-152 states the same outcome for `starkeep setup`.
- The seven scenarios take one actor's point of view, carry `# Intent: confirmed`, and mark partial coverage where the live rows wait for step 7.

## Fixed

- R8, commit dc2ad7cf. A new `readBootstrapVersion` in `e2e-aws/src/bootstrap-stack.ts` reads the `BootstrapVersion` output alone, and `prepareRelease1Stack` reads the version through it, so a stack without outputs goes on to release 1's `ensureBootstrapStack`, which refuses the failed state with its teardown advice. The alternatives were a state read with the preparation's own refusal, which adds a second message for a case that release 1 already handles, and a `try` around `readBootstrapStack`, which would also hide other missing outputs. CLOUD-SETUP-374 cites the new test, and a step 6 decision entry logs the choice.
- R9, commit 53a56b05. `e2e-aws/src/env.unit.test.ts` imports the real `env.ts` under a clean environment: a value that names no setting reads as `none` with the warning on standard error, and unset, `all`, `apps` and `none` read as given without a warning. A temporary revert of `env.ts` to the raw cast failed the first case with "expected 'al' to be 'none'", and the restored file passed. The alternative, a source check of `env.ts`, would pass a call whose result goes unused.

## Declined

- R10. The run-log row records the environment that the operator gave, which is what the row's column promises, and the harness prints its warning for a value that names no setting in the same run's output. Parsing in `scripts/scenario-marks.mjs` would copy the TypeScript parser into a JavaScript script that runs for every tier, and a reader of the row sees an invalid value at once.
- R11. Such a stack needs a deploy from a main commit of the same day as release 1, kept up across later runs, and a lost saved configuration. Any standard journey on the stack since 35f9b961 updates the bootstrap and writes the version. A probe for a later cloud data server, review 1's option (b), would add AWS reads for that case alone.

## Earlier findings

- R1. Resolved by 5c4b1216: every site reads the parsed `TEARDOWN`, as section "The teardown setting parser and its callers" shows. R9 adds the test of `env.ts`'s own parse.
- R2. Resolved by 67c122e0: the preparation refuses a bootstrap stack that reports a version before release 1's bootstrap runs. R8 fixes the one stack shape that the change mishandled.
- R3. Resolved by 5ee96616.
- R4. Resolved by 2250aeec.
- R5. Declined in review 1. The review agrees: the plan names one reason for a failed read, and the step goes on either way.
- R6. Declined in review 1. The review agrees: one message for every entry point lets a reader search for one line.
- R7. Declined in review 1. The review agrees: a false match adds a line to a report that never fails a step.

## Test runs

- `pnpm vitest run --config vitest.unit.config.ts --project unit --maxWorkers=2` in `e2e-aws` on c3725bec: 18 files, 135 passed, 1 expected fail.
- `pnpm scenario-marks unit --filter @starkeep/e2e-aws --workers 2` on 53a56b05: 19 files, 138 passed, 1 expected fail.
- `pnpm scenario-marks unit --filter @starkeep/e2e-aws-custom-domain --workers 2` on 53a56b05: 2 files, 10 passed.
- `pnpm format:check`, `pnpm check:icons`, `pnpm turbo run lint typecheck --concurrency=2` and `pnpm changeset status --since=origin/main` on 53a56b05: each exited 0. Lint reported one warning in `@starkeep/local-data-server`, which this branch does not change.

## For the user

None.
