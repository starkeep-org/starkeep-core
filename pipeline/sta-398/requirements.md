# STA-398 requirements: cloud harness guard and install-only setup

Spec agent `spec-398`, steps 1 and 2, 2026-12-15. Branch `chore/sta-398-cloud-harness-guard` at a7edbe50 on main 9388948f. Inputs: the request in `state.md`, the operator's friction review of 2026-12-14 (items D, F1, F2 and C3), the agent friction reports of 2026-12-11 and 2026-12-12 that the review cites (operator notes outside every repository), `e2e-aws/src/` (`journey.ts`, `app-cloud-run.ts`, `common-data-upgrade.test.ts`, `full-database.ts`, `full-database.test.ts`, `vault-rotation.test.ts`, `bootstrap-stack.ts`, `env.ts`, `region.ts`, `run-state.ts`, `failure-record.ts` and their unit tests), `e2e-aws-custom-domain/src/custom-domain.test.ts`, `e2e-aws/README.md`, `skill-profiles/test-changes.md`, `skill-profiles/development-process.md` (section "Design rules"), `packages/admin-installer/src/pulumi-program.ts`, the release 1 commit 391985a6, and the scenario files `scenarios/cloud-setup.md`, `scenarios/app-development.md` and `scenarios/questions.md`.

The project keeps no `<system constraints>` document yet. The invariants below come from `skill-profiles/development-process.md`, section "Design rules", and from the test profile's rule that every stack whose prefix does not start with `sktest` counts as live (`skill-profiles/test-changes.md`).

## Problems

1. A cloud operator or app developer who starts the tier-3 journey, an app's cloud run or the vault rotation suite with the prefix of a live deployment gets that deployment changed. The journey's first step updates any existing bootstrap stack whose template differs (`ensureBootstrapStack` in `e2e-aws/src/bootstrap-stack.ts`), and its install step redeploys the cloud data server with `--ephemeral`, which drops the production data-protection settings. A passing `app-cloud-run.ts finish` tears down whatever prefix the environment names. Only the upgrade suite and the full-database suite check the target first (`whyNotDisposable` in `e2e-aws/src/full-database.ts`). The custom-domain suite refuses a prefix that a live configuration names, but accepts a prefix that does not start with `sktest`. Evidence: code reading of the files named, and an agent report of 2026-12-12 in which a brief told the agent to rely on "the harness's existing guard", which did not exist. The damage to a live deployment is a hypothesis: no report describes it. Affects every cloud operator and app developer who runs the cloud suites, and the members of any deployment they might reach.
2. A tester who needs a stack on release 1 for the upgrade suite waits about 33 minutes for release 1's whole journey, because `e2e-aws/README.md`, section "The upgrade from release 1", names that journey as the preparation. In one run the journey then failed on a known defect near its end, and nothing said whether the stack still counted as a start for the upgrade. Evidence: an agent report of 2026-12-12. Affects the tester who runs the upgrade suite.
3. An app developer who wants to check an app by hand on a test stack after a cloud journey finds the app uninstalled, because the journey uninstalls the app near its end. The checks in one session needed two more installs and a self-written install script. `app-cloud-run.ts prepare` installs the app too, but also creates a run user, signs that user in through a browser and creates delegation tokens, and one run of `prepare` failed in the token step for a reason that a check by hand does not care about. Evidence: agent reports of 2026-12-11 and 2026-12-12. Affects app developers and the agents that check an app in the cloud.
4. An app developer cannot tell whether the app under test logged errors during a cloud journey. The journey's uninstall step removes the app's cloud functions, and their log groups go with them, because each log group is a Pulumi resource of the app's stack (`packages/admin-installer/src/pulumi-program.ts`, `logGroup-<handler>`). In one session the check "the app's log holds no error line" could not cover the journey, and later installs could not bring the log back. Evidence: an agent report of 2026-12-12. Affects app developers.
5. A cloud operator whose cloud run passed, apart from steps marked as known failures that failed as expected, found the stack kept up. The suite's hook had counted the two marked steps as failures, so the run skipped its teardown, and the cleanup took ten minutes by hand and a second 48-minute run as proof. Evidence: an agent report of 2026-12-11. A fix has landed since (`stepFailedRun` in `e2e-aws/src/failure-record.ts`, used by the journey, the upgrade suite and the full-database suite). Its unit tests cover the helper alone, so a suite that stopped calling the helper would bring the problem back with no test failing. Affects the cloud operator who runs a suite that holds a known failure, as the journey does today (APP-LIFE-170, STA-164).

## Goals

Each goal mirrors the problem of the same number.

1. Every cloud test entry point refuses a stack that is not a disposable test stack before it makes any change, in AWS or in the prefix's run state.
2. A tester puts a stack on release 1 with only the installs the upgrade suite needs, and learns at once whether the stack can serve the upgrade.
3. An app developer installs an app on a standing test stack with one command, which runs no test and leaves the app installed.
4. An app developer reads the app's error lines from a journey after the journey uninstalled the app.
5. A test keeps the case of problem 5 from coming back: a run whose only non-passing steps failed as their markers expect tears down as the teardown setting says.

## Non-goals

- No second cleanup or teardown mechanism. The suites' existing teardown stays as it is, apart from the refusal of requirement 1 (request, item C3).
- No second way to continue a stopped run. The upgrade suite already continues a stopped run on the same stack (`STARKEEP_AWS_UPGRADE_CONTINUE`), and neither preparation nor install command adds another (request, item F).
- No change to normal cleanup: the journey's teardown, `app-cloud-run.ts finish` and the teardown scripts keep their behaviour for a disposable stack.
- No change to the region check: a test region that a live deployment uses still warns and continues (CLOUD-SETUP-137, open question Q17).
- No change to release 1's code. Release 1 is a fixed commit, so its own journey keeps running without the refusal.
- No live change, no deploy, no release (request).
- No failure of the journey on an app's logged errors. Requirement 9 keeps the lines as evidence; a decision entry gives the reason.

## Requirements

### The disposable-stack refusal (problem 1)

1. Each of these entry points refuses a stack that is not a disposable test stack, before its first AWS call that changes anything, before it takes the prefix's run lock and before it changes the prefix's run state: the tier-3 journey (`defineCloudJourney`, so every app's journey that links the harness gets the refusal too), the vault rotation suite, the custom-domain suite, and `app-cloud-run.ts prepare`, `install` (requirement 10) and `finish`. The upgrade suite and the full-database suite already refuse; they keep their refusal. A disposable test stack is one that `whyNotDisposable` accepts: its prefix starts with `sktest`, and neither `~/.starkeep/config.json` nor the configuration in the folder that `STARKEEP_DIR` names holds the prefix. Scenarios CLOUD-SETUP-370 and APP-DEV-371.
2. A refused run stops with "This suite changes a disposable test stack alone. <reason>", fails (a non-zero exit status, or a failed suite), and tears nothing down, whatever `STARKEEP_AWS_TEARDOWN` says. Scenarios CLOUD-SETUP-370 and APP-DEV-371.
3. Unit tests prove each refusal with simulated targets: a target that is not disposable leads to no AWS client call and no change to the run-state folder, and a disposable target goes on to its first step. The tests cover both reasons: a prefix that does not start with `sktest`, and an `sktest` prefix that a configuration on the computer names. No test touches AWS.

### Known failures and the teardown (problem 5)

4. A cloud suite whose only non-passing steps are steps marked as known failures (`it.fails`) that failed as their markers expect tears down as `STARKEEP_AWS_TEARDOWN` says. A run in which a marked step passes, or in which an unmarked step fails, leaves the stack up and prints the hand-teardown advice. Scenario CLOUD-SETUP-372.
5. A regression test drives the teardown decision through the same hook path that the journey, the upgrade suite and the full-database suite use, not only through `stepFailedRun`, so a suite that stops using the expected-failure-aware check fails the test. The test runs without AWS.

### Preparing a stack on release 1 (problem 2)

6. One documented command puts a disposable test stack on release 1 for the upgrade suite. It runs release 1's own code for the bootstrap stack, the test admin, the cloud data server and Drive, and runs no other step of release 1's journey. It applies the refusal of requirement 1 first, holds the prefix's run lock while it works, and never tears the stack down. Scenario CLOUD-SETUP-373.
7. The preparation ends with the checks of the upgrade suite's first step ("finds the stack on release 1's layout"), from the same code, and prints either that the stack is ready for the upgrade suite or which condition failed. A failed condition exits with a failure status and leaves the stack up. Scenarios CLOUD-SETUP-373 and CLOUD-SETUP-374.
8. On a stack whose cloud already answers with a later layout than release 1's, the preparation installs nothing, names the failed condition, and prints the command that previews the stack's teardown. On a stack already on release 1's layout, the preparation succeeds again. Scenario CLOUD-SETUP-374.

### Evidence before the uninstall (problem 4)

9. Before the journey's step that uninstalls the app under test runs `cli-uninstall-app`, the journey reads the app's cloud function logs for the lines written since the run began, prints each error line with its function's name, and writes the same lines to a file in the prefix's run-state folder, which no run start empties. When the logs hold no error line, the output says so. When the logs cannot be read, the output says why and the step goes on. The read never fails the step. Scenario APP-DEV-376.

### Installing an app without a test run (problem 3)

10. `app-cloud-run.ts install --app-dir <app>` brings the test stack up to date, installs the cloud data server, Drive and the app, prints the app's address and the path of the file that holds the test admin's sign-in, creates no user, opens no browser, holds the prefix's run lock only while it works, and never tears down. Without `STARKEEP_AWS_TESTS=1` it makes no AWS call and says that the cloud run is skipped. A run lock that another run holds refuses the command with the lock's existing message. Scenario APP-DEV-375.

### Documentation

11. `e2e-aws/README.md` states the refusal once for every cloud suite and command, names the preparation of requirement 6 as the way to put a stack on release 1 (section "The upgrade from release 1"), and names the install command of requirement 10 (section "An app's own browser suite in the cloud"). `e2e-aws/src/env.ts` names the refusal beside `STARKEEP_AWS_STACK_PREFIX`.

## Requirement | Scenarios

| Requirement | Scenarios                                                                       |
| ----------- | ------------------------------------------------------------------------------- |
| 1           | CLOUD-SETUP-370, APP-DEV-371                                                    |
| 2           | CLOUD-SETUP-370, APP-DEV-371                                                    |
| 3           | No behaviour of its own: the unit tests decide CLOUD-SETUP-370 and APP-DEV-371. |
| 4           | CLOUD-SETUP-372                                                                 |
| 5           | No behaviour of its own: the regression test decides CLOUD-SETUP-372.           |
| 6           | CLOUD-SETUP-373                                                                 |
| 7           | CLOUD-SETUP-373, CLOUD-SETUP-374                                                |
| 8           | CLOUD-SETUP-374                                                                 |
| 9           | APP-DEV-376                                                                     |
| 10          | APP-DEV-375                                                                     |
| 11          | No behaviour: documentation.                                                    |

## Already satisfied

The request asks for a check of each criterion against the code before any change.

- The upgrade suite and the full-database suite refuse a stack that is not disposable, before their run lock and before their first AWS call that changes anything (`common-data-upgrade.test.ts`, `beforeAll`; `full-database.test.ts`, `beforeAll`). Requirement 1 keeps both and needs only their rows in CLOUD-SETUP-370's tests.
- The standard journey does not enforce the rule, directly or indirectly. `env.ts` defaults the prefix to `sktest` but accepts any value. The region check warns and continues. The run lock guards only against a second run on the same prefix. `ensureBootstrapStack` updates any existing stack whose template differs. The journey's `beforeAll` checks the app's manifest and takes the lock, and nothing else. Requirement 1 therefore needs a code change, not only a regression test.
- The expected-failure handling of problem 5 is fixed: `stepFailedRun` reads an `it.fails` step's hook-time state, and `e2e-aws/src/failure-record.unit.test.ts` › "stepFailedRun" checks it inside a real Vitest `afterEach`. Only the regression test of requirement 5 is missing.
- The upgrade suite's first step already checks the exact starting conditions of the upgrade: the bootstrap stack, the configuration's gateway address, the cloud's sync protocol version 1, no object under the new layout's prefix, and the migration ledger at `0001_baseline` (`common-data-upgrade.test.ts`, `STACK_STEP`). Requirement 7 reuses those checks instead of writing new ones.
- `app-cloud-run.ts prepare` installs an app on a standing stack and keeps it installed, but it also needs `--signed-in-control`, creates a run user, signs in through a browser and creates delegation tokens. Requirement 10 adds the install part alone.
- The test admin joins `starkeep-users` as well as `starkeep-admins` (`e2e-aws/src/admin-user.ts`), so the admin's sign-in can use apps for a check by hand.

## Assumptions

Each assumption is for the planner to confirm before the design relies on it.

1. The upgrade suite needs from release 1 only the bootstrap stack, the test admin, the cloud data server and Drive. Its seed step installs Probe from release 1 itself, and no step reads data that release 1's later journey steps leave. Confirm by reading every step of `common-data-upgrade.test.ts` against what release 1's journey leaves behind.
2. Release 1's bootstrap template and installers can run from this checkout's harness against release 1's checkout, as the seed step already runs release 1's install command (`runInstallCli(..., { checkout: release1 })`). The bootstrap must come from release 1's own template, because the upgrade suite checks a bootstrap update that keeps the old layout's permissions (CLOUD-SETUP-226), and this checkout's `ensureBootstrapStack` creates a new stack with the common-data-only version.
3. The ambient credentials that the journey runs on may read the app's CloudWatch log groups (`logs:FilterLogEvents` or an equivalent), and a Lambda function writes its `console.error` lines, its timeouts and its crashes to its log group in a form that a reader can tell from other lines. Confirm with the AWS documentation or a read-only probe on an `sktest` prefix.
4. Playwright reports a run whose only failures are expected (`test.fail()`) with the overall status `passed`, so the example app's finish reporter (`example-app/e2e/cloud-finish-reporter.ts`) calls `finish --passed`. Problem 5 then does not reach the app cloud run. Confirm in Playwright's reporter documentation or source.

## Corner conditions

The project keeps no list of corner conditions, so this list names the conditions of this feature.

1. An unset `STARKEEP_AWS_STACK_PREFIX` selects `sktest`, which is disposable unless a configuration on the computer names it. Requirement 1.
2. An `sktest` prefix that the home configuration or the `STARKEEP_DIR` configuration names counts as live. Requirement 1.
3. A run without `STARKEEP_AWS_TESTS=1` skips every suite and makes no AWS call, so it needs no refusal. No change.
4. A refused run never took the prefix, so its `afterAll` must not tear down or give back a lock it does not hold. Requirement 2.
5. A finish whose run file came from a disposable stack, while the environment names a live prefix, would tear down the live prefix. Requirement 1 refuses `finish` too.
6. A run filtered with `-t` that passes tears its stack down under the default teardown setting. Excluded: existing behaviour, which the preparation of requirement 6 avoids by never tearing down.
7. A run of known failures without their markers fails those steps, so the stack stays up. Requirement 4 keeps that outcome.
8. A stack kept up across runs may hold an app log group from an earlier failed run. Requirement 9 reads only lines written since the run began.
9. A log read that AWS throttles or refuses must not fail the journey, because sporadic throttling must never fail a test. Requirement 9.
10. A second command on a prefix that a run holds meets the existing run lock. Requirements 6 and 10.
11. A preparation on a stack already on release 1's layout succeeds again; on a later layout it installs nothing. Requirement 8.
12. The custom-domain suite runs under a derived prefix (`<prefix>-<run id>`) on the stack of `STARKEEP_AWS_STACK_PREFIX`. The refusal judges `STARKEEP_AWS_STACK_PREFIX`. Requirement 1.

## Owner questions

None. The rule that decides which stacks count as live comes from the test profile, and the request names every behaviour. The smaller choices are decision entries in `decisions.md`.

## Notes for the planner

- The skill's scenario checker with `--known-reds` flags every `it.fails` without a ticket ID in a comment, including `e2e-aws/src/failure-record.unit.test.ts:102`, a fixture that fails on purpose. The regression test of requirement 5 will need such a fixture; give it a comment that names STA-398, or the checker reports it. The repository's own `pnpm check:scenarios` does not pass the flag.
- Scenario IDs 377 to 379 of the reserved range are free for later steps.
