Reviewed head: 0f6b9f6aa2c52a02e7a4a9f61e4486e96aecfe1b

# STA-398 review 1: cloud harness guard and install-only setup

Reviewer A (`rev-a-398`), step 5, 2026-12-15. The review covers `origin/main...HEAD` of `chore/sta-398-cloud-harness-guard` against `plan.md` (sections "Design" and "Test plan"), `requirements.md` and `decisions.md`. It follows the `write-self-code-review` skill in autonomous mode.

## Findings at a glance

1. R1. The rule "a `STARKEEP_AWS_TEARDOWN` value that names no setting tears nothing down" holds in two of the four sites that pick a teardown. `app-cloud-run.ts finish` still tears the whole stack down for such a value, and the custom-domain suite tears the cloud data server down. Verdict: design finding for the implementer.
2. R2. The release 1 preparation rewrites a later bootstrap stack to release 1's template when the prefix's saved configuration is lost. Release 1's backward-deploy guard refuses only the later install, so CLOUD-SETUP-374's "installs nothing over a newer cloud" fails in that case. Verdict: design finding for the implementer.
3. R3. The upgrade suite's teardown line says "teardown none" for any value that names no setting, and the journey prints nothing for such a value. Verdict: fix.
4. R4. The `install` test of APP-DEV-375 asserts that a file `install` has no way to reach stays unchanged. Verdict: fix.
5. R5. One unreadable log group drops the error lines already read from the app's other functions. Verdict: declined.
6. R6. The refusal message says "This suite" for the two commands too. Verdict: declined.
7. R7. The error-line classifier matches `Runtime.<Name>` anywhere in a line, wider than the plan's "an `errorType` of `Runtime.`". Verdict: declined.

## Checks the brief names

### Every cloud entry point refuses before its first write

The plan's list of entry points matches the code. Each entry point calls `refuseUnlessDisposable` (`e2e-aws/src/disposable-stack.ts`) before its first AWS call, its run lock and its first run-state write:

- The journey refuses in its `beforeAll` (`defineCloudJourney` in `e2e-aws/src/journey.ts`), after `outcome.markFailed()` and before the manifest checks. `holdsPrefix` stays false, so its `afterAll` returns at once.
- The vault rotation suite refuses in a new `beforeAll`, and its `afterAll` deletes the secret only after the refusal passed (`e2e-aws/src/vault-rotation.test.ts`).
- The upgrade suite checks the release 1 folder on disk, then refuses, then takes the run lock (`e2e-aws/src/common-data-upgrade.test.ts`).
- The full-database suite refuses before `acquireRunLock` and keeps its database check after the stack read (`e2e-aws/src/full-database.test.ts`).
- The custom-domain suite refuses first in its `beforeAll`. Its `afterAll` reads AWS only when `before` holds a snapshot (`e2e-aws-custom-domain/src/custom-domain.test.ts`).
- `app-cloud-run.ts` refuses in `prepareAppCloudRun` and `installAppOnStack` after the `STARKEEP_AWS_TESTS` check and before `runPaths`, and in `finishAppCloudRun` after it reads an enabled run file and before `runPaths`.
- `release-1-stack.ts` checks the release 1 folder on disk, then refuses, then takes the run lock (`prepareRelease1Stack`).

A search for other cloud entry points found none: `packages/iam-permission-tests/src/cli.ts` reads `STACK_PREFIX` only for a policy simulation and makes no change. `runPaths` and `legacyRunStateNotice` (`e2e-aws/src/run-state.ts`) write nothing. The child-run tests of CLOUD-SETUP-370 observe the order for every suite: a refused run records no request and leaves no state folder. The hosted unit job passed on 0f6b9f6a (`gh pr checks 294`, "Tier 1 (unit)").

### The lockfile entry for `@aws-sdk/client-cloudwatch-logs`

The entry is complete. The importer entry of `e2e-aws` gains the specifier `^3.0.0` and the version `3.1045.0`, which `packages/admin-installer` already resolves, so the `packages` and `snapshots` sections already hold the package. `pnpm install --frozen-lockfile --lockfile-only` on 0f6b9f6a exited 0. As a negative control, the same command with the specifier changed to `^3.1.0` reported "1 dependencies are mismatched", and the review restored the file. The review did not run a full `pnpm install --frozen-lockfile`, because the run writes `node_modules`.

### A `STARKEEP_AWS_TEARDOWN` value outside the known settings

The new helper `teardownScript` (`e2e-aws/src/failure-record.ts`) answers no script for a value that names no setting. The journey already tore nothing down for such a value. The upgrade suite used to tear the whole stack down, and now keeps the stack up. The change is safe. Every entry point now refuses a stack that is not disposable, so the value decides only the fate of a disposable test stack. A kept stack loses nothing, and a teardown by hand or the next run's teardown removes it. A deleted stack costs a new bootstrap and, for the upgrade suite, a new preparation. Keeping the stack is therefore the reversible choice. Two gaps remain: the run must say why the stack stays up (R3), and two other sites still delete for such a value (R1).

### The app-log capture prints no secret

The capture prints and keeps only the function names, the timestamps, the app's own error lines, and, for a failed read, the error's name and message (`appErrorReport` in `e2e-aws/src/app-logs.ts`). The `FilterLogEvents` input holds a log group name, a start time and a page token, and no credential reaches the report. An app's own error line may hold whatever the app logs, on a disposable test stack, as the journey's other console output does. The file lands in the prefix's run-state folder, which already holds the test admin's sign-in. No finding.

## Review packet

`node ~/.claude/skills/feature-pipeline-coordinator/scripts/review-packet.mjs pipeline/sta-398 --base origin/main --scenarios scenarios` on 0f6b9f6a reported these gaps:

- The scenario checker reported two errors in `apps/local-data-server/__tests__/integration/sync-over-wire.test.ts` and `scripts/vitest-marker-reporter.mjs`. The branch changes neither file, and STA-400 covers both, as the brief says.
- The packet listed "48 of 48 added tests have no citing test line". The gap is the packet's, not the branch's. Every `# Test:` line of the seven scenarios cites its test as `"<describe> > <test>"`, and the checker accepts the lines. The remaining tests are the plan's section "Further tests", which cover rules beyond the scenarios.
- The packet found no system constraints document, so no corner condition applies. The plan records its confirmed facts as STA-398-C1 to STA-398-C7, as `decisions.md` logs.
- The packet listed 52 added strings. No product user sees any of them. Each string is a terminal line or an error that a cloud operator or an app developer reads in a test run or a command, so section "UI copy rules" does not apply. The review read each string for accuracy, and R3 and R6 are the results.

## Decision entries

The review checked all 19 entries of `decisions.md` against section "Owner questions" of the `development-process` skill. Each entry settles a harness behaviour that only cloud operators and app developers meet, keeps product data and contracts unchanged, and costs little to reverse. None meets a condition of an owner question.

The two step-4 entries explain the two deviations from the plan: the default reporter in place of the JSON reporter in `e2e-aws/src/suite-child-run.ts`, and the teardown for a value that names no setting. The second entry departs from the letter of the non-goal "The suites' existing teardown stays as it is" for the upgrade suite. The plan's one helper for two suites that disagreed forced the choice, and the choice keeps the stack, so the entry stays a decision. Its rule reaches further than its sites (R1).

## Departures from the plan

- The child-run support reads the default reporter's output, not the JSON reporter's. A step-4 entry logs the change.
- The error-line classifier is wider than the plan's wording (R7). No entry logs the change.
- The plan's further test "`install` leaves the run file of another suite untouched" became an assertion that cannot fail (R4).
- The plan's corner condition 13 claims that release 1's backward-deploy guard covers a later cloud whose saved configuration is lost. The guard covers the install, but the bootstrap update runs first (R2).
- The step-7 cloud runs of section "Cloud runs at step 7" are still to come, as the plan intends.

## 1. Are these the right problems, framed sensibly?

No concerns. Each problem carries its evidence (`requirements.md`, section "Problems"), and the design treats each one at its cause.

## 2. Are these functional changes the right solution to them?

No concerns beyond R1 and R2 under question 3. The refusal, the install-only command, the log capture and the preparation each answer one problem, and no decision entry settles an owner question.

## 3. Is the design sound, and does it implement the intended behaviour?

### R1. Three rules pick a teardown for a value that names no setting (question)

- Row P2 applies: the teardown choice has four sites. `teardownScript` (`e2e-aws/src/failure-record.ts`) keeps the stack for such a value, for the journey and the upgrade suite. `finishAppCloudRun` (`e2e-aws/src/app-cloud-run.ts`) runs `teardown-bootstrap.sh` for every value except `none` and `apps`. The custom-domain suite's last step (`e2e-aws-custom-domain/src/custom-domain.test.ts`, "tears the stack down with a domain attached and leaves nothing of it") runs `teardown-cloud-data-server.sh` for every value except `none` and `all`.
- The step-4 decision gives the reason "a typo in a setting must never delete more than the operator asked for", which the other two sites break. `TEARDOWN` in `e2e-aws/src/env.ts` casts the raw variable to `TeardownMode`, so the type claims a check that no code makes.
- Every site acts only on a disposable stack, so no live deployment is at risk. The defect is the inconsistency: one typo keeps one suite's stack and deletes another's.
- Options: (a) parse the variable once in `env.ts`, answer `none` with a printed warning for a value that names no setting, and let every site use the parsed value; (b) give `finishAppCloudRun` and the custom-domain step explicit maps; (c) keep the sites as they are and narrow the decision's wording to the two suites. Recommendation: (a), because one parse makes the type honest and keeps one rule for every site. The fix crosses into the custom-domain package and changes `finish` beyond the plan, so the review hands it over.
- A test that would show the gap: a unit case of `finishAppCloudRun` with `STARKEEP_AWS_TEARDOWN=al` that expects no teardown script.
- Resolution (implementer, commit 5c4b1216): option (a). `parseTeardownSetting` in `e2e-aws/src/teardown-setting.ts` reads the variable once for `env.ts`, answers `none` with a printed warning for a value that names no setting, and every site reads the parsed `TEARDOWN`. Tests: `e2e-aws/src/teardown-setting.unit.test.ts`, and the case "finish after a pass with a teardown value that names no setting deletes the user and tears nothing down" in `e2e-aws/src/app-cloud-run.unit.test.ts`, which failed with the raw setting. The README's variable table names the rule.

### R2. The preparation rewrites a later bootstrap stack when the saved configuration is lost (question)

- Rows T2 and T3 apply. `prepareRelease1Stack` (`e2e-aws/src/release-1-stack.ts`) runs the layout checks only when `readConfig(paths)?.apiGatewayUrl` holds a value. Without a saved configuration, the command calls release 1's `ensureBootstrapStack` at once. Release 1's function updates an existing stack whose template differs (`updateIfDrifted` in `git show 391985a6:e2e-aws/src/bootstrap-stack.ts`), so a later bootstrap stack goes back to release 1's template. Only then does release 1's backward-deploy guard refuse the cloud data server's install.
- The stack ends with release 1's bootstrap under a later cloud data server, and the output shows the installer's refusal without the teardown preview. CLOUD-SETUP-374 states "the preparation stops before it installs anything" for a stack that a later release upgraded. The module header and the plan's corner condition 13 claim that the guard covers the case.
- The harm stays on a disposable stack: the next standard journey updates the bootstrap stack again. A lost saved configuration needs a deleted run-state folder or a different `STARKEEP_E2E_STATE_DIR`.
- Options: (a) refuse when a bootstrap stack exists and the saved configuration names no gateway, with the teardown preview, because the command cannot judge such a stack; (b) probe for a later cloud data server before the bootstrap, such as its function or its Pulumi state; (c) state the case in the module header and the README, and keep the code. Recommendation: (a), because the bootstrap read already exists (`hasBootstrapStack`), and a teardown of a disposable stack costs less than a stack in a mixed state. Option (a) also refuses a stack whose cloud data server an `apps` teardown removed, and the implementer should confirm that the saved configuration survives such a teardown before choosing it.
- A test that would show the gap: a case in `e2e-aws/src/release-1-stack.unit.test.ts` with no saved configuration, a bootstrap stack present, and a cloud data server install that throws the guard's refusal, which expects no call of release 1's `ensureBootstrapStack`.
- Resolution (implementer, commit 67c122e0): a variant of option (a). The preparation reads the bootstrap stack first and installs nothing when the stack reports a `BootstrapVersion` output, which release 1's template never writes, and prints the condition with the teardown preview. The review's rule would also refuse release 1's own bootstrap stack after a stopped preparation or an `apps` teardown, which strips `apiGatewayUrl` from the saved configuration; `decisions.md` logs the choice. Tests: "installs nothing over a later bootstrap stack whose saved configuration was lost (CLOUD-SETUP-374)", which CLOUD-SETUP-374 now cites, and "goes on over release 1's own bootstrap stack when the saved configuration names no cloud", in `e2e-aws/src/release-1-stack.unit.test.ts`.

### R3. The teardown line misnames a value that names no setting (defect)

- Row T18 applies. The upgrade suite's `afterAll` prints `leaving <prefix> up (teardown none)` whenever the run passed and `teardownScript` answered no script, which includes a mistyped value. The journey's `endJourney` (`e2e-aws/src/journey.ts`) prints a line for `none` only, and returns silently for a mistyped value. A cloud operator who mistyped the setting then believes the stack was torn down, or reads a setting the operator never gave.
- Fix: both suites name the value they read, as `STARKEEP_AWS_TEARDOWN=<value>`, whenever a passing run keeps the stack. See section "Fixed".

### R5. A failed read of one function drops the lines of the others (question)

- Row T13 applies. `readAppErrorLines` (`e2e-aws/src/app-logs.ts`) wraps the loop over every function in one `try`, so a throttle on the second function discards the lines that the first function's read returned. See section "Declined".

### R7. The classifier matches `Runtime.<Name>` anywhere in a line (question)

- No row. `isErrorLine` treats any line that holds `Runtime.` followed by a capitalised name as an error line, where the plan names "a line with an `errorType` of `Runtime.`". See section "Declined".

## 4. Is the test coverage strong enough?

### R4. The `install` test asserts a file that `install` cannot reach (defect)

- The test "install brings the stack up to date and installs the app, without a user, a browser or a teardown (APP-DEV-375)" in `e2e-aws/src/app-cloud-run.unit.test.ts` writes `other-run.json` in a temporary folder and asserts the file unchanged after `installAppOnStack`. `install` takes no run-file path and reads no run file, so the assertion cannot fail and suggests a guarantee that no code gives. The lock cases already cover the real risk: `install` refuses while a suite holds the prefix.
- Fix: drop the file and its assertion. See section "Fixed".

The other tests cover the plan's sections "Scenario tests" and "Further tests". The child-run tests fail when a suite drops the refusal or moves it after the run lock, and the source check of `run-outcome.unit.test.ts` fails when a suite stops using `trackRunOutcome`.

## 5. Is it as simple as it can be?

No concerns. The injected reads of `release-1-layout.ts`, `release-1-stack.ts` and `app-logs.ts` each serve their unit tests, and `installOnStack` removes a copy rather than adding a layer.

## 6. Do the scenarios hold up?

- The checker reports only the two STA-400 errors (section "Review packet").
- The seven scenarios state intended behaviour from one actor's point of view, carry `# Intent: confirmed`, cite tests that assert their outcomes, and mark partial coverage where the live rows wait for step 7.
- CLOUD-SETUP-374 states an outcome that the code misses in one case (R2). The scenario needs no change, and no `# Defect:` line applies until a failing test shows the case.
- The plan's section "Removed or narrowed behaviour" names the one narrowed behaviour, and a search of `scenarios/` and the cloud suites found no test or scenario that runs a suite on a prefix outside `sktest`.

## Fixed

The fixes still need their test runs. No run of either fix took place, because the reviewer holds no test slot. The commands to run on 2250aeec are `pnpm turbo run lint typecheck --filter=@starkeep/e2e-aws`, `pnpm format:check` and `pnpm scenario-marks unit --filter @starkeep/e2e-aws`. The implementer ran these commands on 67c122e0, which holds both fixes, and all passed: the marks run reported 136 tests, 0 failed.

- R3, commit 5ee96616. The journey's `endJourney` and the upgrade suite's `afterAll` now print `STARKEEP_AWS_TEARDOWN=<value>` whenever a passing run keeps the stack. The journey's separate `none` branch goes, because `teardownScript` already answers no script for `none`. The alternatives were a warning at parse time in `env.ts`, which belongs to R1, and a text that lists the known settings, which says less about what the operator typed. No unit test can reach the two hooks without AWS, so the change has no failing test first. The change touches log text alone, and a search found no reader of the old lines.
- R4, commit 2250aeec. The test drops `other-run.json` and its assertion. The other choice, an assertion on a run file at a path that `install` could reach, has no subject, because `install` takes no run-file path.

## Declined

- R5. The review keeps one report shape per read. A throttled read is rare for an app with a few functions, the step goes on either way, and the report names the throttle, so a rerun of the read shows the lines. Keeping partial lines would add a fourth report shape ("some lines, and one log could not be read") for that rare case.
- R6. The message "This suite changes a disposable test stack alone." also ends `app-cloud-run.ts` and `release-1-stack`, which are commands. CLOUD-SETUP-370 and APP-DEV-371 state the exact text, and one text for every entry point lets a reader search for one line. The reason after the message names the stack, which is what the reader acts on.
- R7. A false match only adds a line to a report that never fails a step, and a narrower pattern would miss a runtime crash whose line carries the type in another field. The plan's wording names the documented forms, and the unit test "tells error lines from other lines" holds them.

## For the user

These items went to the implementer as design findings, and commits 5c4b1216 (R1) and 67c122e0 (R2) resolve them; see each finding's "Resolution" line:

- R1. Parse `STARKEEP_AWS_TEARDOWN` once in `e2e-aws/src/env.ts`, answer `none` with a warning for a value that names no setting, and use the parsed value in `finishAppCloudRun` and the custom-domain suite's teardown step. The recommendation and its alternatives are in section "R1. Three rules pick a teardown for a value that names no setting (question)".
- R2. Refuse the release 1 preparation when a bootstrap stack exists and the saved configuration names no gateway, with the teardown preview, after confirming that an `apps` teardown keeps the saved configuration. The recommendation and its alternatives are in section "R2. The preparation rewrites a later bootstrap stack when the saved configuration is lost (question)".
