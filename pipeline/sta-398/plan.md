# STA-398 implementation plan: cloud harness guard and install-only setup

Planner `plan-398`, step 3, 2026-12-15. Branch `chore/sta-398-cloud-harness-guard` at f5824acc. Inputs: `pipeline/sta-398/requirements.md`, `decisions.md`, the scenarios CLOUD-SETUP-370, 372, 373 and 374 in `scenarios/cloud-setup.md` and APP-DEV-371, 375 and 376 in `scenarios/app-development.md`, the harness sources in `e2e-aws/src/` and `e2e-aws-custom-domain/src/`, release 1 at commit 391985a6, and the profiles `skill-profiles/test-changes.md` and `skill-profiles/development-process.md`.

## Problems

The numbers follow section "Problems" of `requirements.md`.

1. A cloud test suite or an app's cloud run started with a live deployment's prefix changes or tears down that deployment.
2. A tester waits about half an hour for release 1's whole journey to get a stack for the upgrade suite, and cannot tell whether a late failure spoils the stack.
3. An app developer cannot install an app on a test stack for checks by hand without a test run that uninstalls it or that creates users, browsers and tokens.
4. An app developer cannot see whether the app logged errors during a journey, because the uninstall deletes the app's log groups.
5. A run whose only failures are expected ones once skipped its teardown, and no test keeps that fix in place.

## Design

### One refusal for every entry point (problems 1, requirements 1 to 3)

A new module `e2e-aws/src/disposable-stack.ts` takes `whyNotDisposable` from `e2e-aws/src/full-database.ts` unchanged and adds `refuseUnlessDisposable(prefix, live = liveDeployments())`. The function throws `This suite changes a disposable test stack alone. <reason>` when `whyNotDisposable(prefix, live)` returns a reason. The reason already names the configuration's full path, because `liveDeployments` (`e2e-aws/src/region.ts`) records the joined path.

Each entry point calls the function first, before any AWS client call, before `acquireRunLock` and before any write under the prefix's run-state folder:

- The journey calls the function in its `beforeAll` (`defineCloudJourney`, `e2e-aws/src/journey.ts`), right after the start line and before the manifest checks. `anyFailed` is already `true` and `holdsPrefix` is still `false` there, so the existing `afterAll` returns at once and tears nothing down (corner condition 4).
- The vault rotation suite (`e2e-aws/src/vault-rotation.test.ts`) gets a `beforeAll` that calls the function and then sets a `started` flag. Its `afterAll` deletes the secret only when `started` holds, because Vitest runs `afterAll` after a failed `beforeAll` (constraint STA-398-C6).
- The custom-domain suite (`e2e-aws-custom-domain/src/custom-domain.test.ts`) calls the function in its `beforeAll`, before the zone check. Its `afterAll` already reads AWS only when `before` holds a snapshot, and stays as it is. Its first step keeps the check of CLOUD-SETUP-138.
- The upgrade suite and the full-database suite replace their own inline refusal with the function. Their message stays the same.
- `app-cloud-run.ts prepare` and `install` call the function after the `STARKEEP_AWS_TESTS` check and before `runPaths`. `finish` calls the function after it reads an enabled run file and before its first branch, so a `finish --failed` refuses too and releases no lock (decision in `decisions.md`). `main` turns the throw into exit status 1, as it does for every error.

The function judges `STARKEEP_AWS_STACK_PREFIX` alone, so the custom-domain suite's derived run prefix needs nothing more (corner condition 12).

Alternatives for the location of the check:

- A check in `env.ts` at import, which every suite reads. Rejected: the throw would happen at collection, so Vitest would report a collection error for every file, including the unit files that import `env.ts` under a mock, and `app-cloud-run.ts` could not print its skip line first.
- A check inside each suite's first step. Rejected: the journey's first step already calls CloudFormation, and the upgrade suite's `beforeAll` already takes the run lock before any step.
- The check in each entry point's start, through one function (chosen). One function keeps one message and one rule, and each entry point shows the call in its own start code.

### The refusal tests run the real suites (requirement 3)

Owner item D asks for proof with simulated targets, not only a unit test of the rule. A test of `refuseUnlessDisposable` alone would not fail when a suite stops calling it, which is the same weakness as problem 5. The plan therefore drives each real suite file in a child Vitest process, as `e2e-aws/src/vitest-config.unit.test.ts` already does for the configs.

A test-support module `e2e-aws/src/suite-child-run.ts` starts a child run of one suite file with the suite's own config (`vitest.config.ts`, so `bail: 1` holds) and the JSON reporter, under an isolated environment:

- `STARKEEP_AWS_TESTS=1`, `STARKEEP_AWS_E2E_REGION=us-west-2` and the target in `STARKEEP_AWS_STACK_PREFIX`.
- `HOME` set to a temporary folder. For the configured-prefix case, the folder holds `.starkeep/config.json` with `stackPrefix: "sktestlive"` and a user pool ID in another region, so the region check stays silent (constraint STA-398-C7).
- `STARKEEP_E2E_STATE_DIR` set to a temporary folder, and `STARKEEP_ENV_DIR` set to an empty temporary folder, so the operator's `.env.local` cannot change the case (`loadStarkeepEnv` in `packages/app-client/src/load-env.ts`).
- Fake static credentials and `AWS_ENDPOINT_URL` set to a recording HTTP server on loopback, which answers every request with a non-retryable error and records it (constraint STA-398-C5). `STARKEEP_AWS_RELEASE_1_DIR` names a temporary folder that holds an empty `apps/local-data-server/server.ts`, `STARKEEP_AWS_FULL_DATABASE=1`, and `STARKEEP_AWS_CUSTOM_DOMAIN_ZONE=e2e.example.test` for the custom-domain suite.
- No other `STARKEEP_*`, `AWS_*` or `VITEST*` variable passes through.

A refused case passes when the child exits non-zero, its output holds the exact message, the recording server saw no request, and the state folder holds no folder for the prefix. A disposable case uses `sktestunit` and passes when the recording server sees its first request: the suite went past the refusal to its first AWS call. The test then stops the child's process group, so no case waits for SDK retries.

Alternatives:

- Unit tests that import each suite's start code under module mocks. Rejected: a Vitest suite file registers its tests at import, so importing it into a unit file runs its steps in the unit run, and an extracted start function proves nothing about the suite that calls it.
- A source scan that checks each suite file for the call. Rejected as the only proof, because a call in the wrong place, such as after `acquireRunLock`, passes a scan. The plan keeps a scan only for the expected-failure check of requirement 5, where the order inside a hook does not matter.
- Child runs of the real suites (chosen). A child run costs a few seconds per case. The plan runs the cases concurrently inside one test per scenario, because a cited test needs a fixed name (`scenarios/README.md`, section "Rules for test lines").

### The run outcome in one helper (problem 5, requirements 4 and 5)

`e2e-aws/src/failure-record.ts` gets `trackRunOutcome()`, which registers the `afterEach` that calls `stepFailedRun`, and returns `{ failed, markFailed(), clearFailed(), teardownScript(mode) }`. `teardownScript` answers `undefined` for a failed run or the mode `none`, `teardown-cloud-data-server.sh` for `apps` and `teardown-bootstrap.sh` for `all`. The journey and the upgrade suite replace their own `anyFailed` flag and `afterEach` with the helper and keep their `afterAll` bodies, which still print their own advice. The custom-domain suite replaces its `ctx.task.result?.state === "fail"` check with the helper; that suite holds no `it.fails` today, so its behaviour stays the same. The full-database suite keeps its `afterEach`, which already calls `stepFailedRun` for its saved progress and tears nothing down.

The regression test `e2e-aws/src/run-outcome.unit.test.ts` runs a fixture suite in a child Vitest process under the journey's config for each row of CLOUD-SETUP-372. The fixture registers `trackRunOutcome()`, one `it.fails` step with a comment that names STA-398, and the row's other steps, and writes `teardownScript(TEARDOWN)` from its `afterAll` to a file. A second test reads the sources of the journey, the upgrade suite and the custom-domain suite and fails when one of them reads `ctx.task.result` or registers its own failure `afterEach` instead of calling `trackRunOutcome`. Together the two tests fail when a suite stops using the expected-failure-aware check.

Alternatives:

- A test of `stepFailedRun` inside a real `afterEach`, as today. Rejected: that test already exists and does not cover a suite that stops calling the helper.
- A child run of the whole journey with an expected failure. Rejected: the journey's steps need AWS, so the run cannot reach its end without it.
- The helper, a child-run test of its decision, and a source check of its callers (chosen).

### The install-only command (problem 3, requirement 10)

`e2e-aws/src/app-cloud-run.ts` gets the command `install --app-dir <app> [--run-state-dir <dir>]` and the exported function `installAppOnStack`. The first half of `prepareHoldingPrefix` (the bootstrap, the admin sign-in, the cloud data server, Drive and the app) moves into a shared function `installOnStack(paths, appDir, appId)`, which both `prepare` and `install` call. `install` holds the prefix's run lock through `holdingPrefix` with its own process and `keep: false`, prints the app's address (`<publicBaseUrl>/apps/<appId>/`) and the path of `admin.json` (`paths.adminPath`), and never tears down. `main` no longer requires `--out` for `install`. Without `STARKEEP_AWS_TESTS=1`, `install` prints `[app-cloud-run] STARKEEP_AWS_TESTS is not 1; the cloud run is skipped.`, makes no AWS call and exits 1, because a command run by hand that leaves its work undone fails (decision in `decisions.md`).

Alternatives: a `prepare --no-user` flag (rejected: `prepare` writes a run file that `finish` reads to delete a user and tear down, and a run file without a user would need a third kind), or a separate script (rejected: it would duplicate the lock handling of `holdingPrefix`).

### The app's error lines before the uninstall (problem 4, requirement 9)

A new module `e2e-aws/src/app-logs.ts` exports `readAppErrorLines({ filterLogEvents, functionNames, since })` and `appErrorReport(...)`:

- `filterLogEvents` is a function over `FilterLogEventsCommand` of `@aws-sdk/client-cloudwatch-logs`, injected so a unit test passes a fake. The journey passes a client on the ambient credentials, as its other verification reads do.
- The function names come from the app's manifest (`infraRequirements.compute.handlers`), as `/aws/lambda/<prefix>-app-<appId>-<handler>` (`packages/admin-installer/src/pulumi-program.ts`, `buildPulumiProgram`). The journey already reads the manifest at registration.
- `since` is the time the journey's `beforeAll` recorded, so lines from an earlier run on a kept-up stack stay out (corner condition 8).
- An error line is a line with the tab-separated level `ERROR`, a JSON line with `"level":"ERROR"`, a line with `Task timed out after`, or a line with an `errorType` of `Runtime.` (constraint STA-398-C3). The reader follows `nextToken` to the end.
- A log group that does not exist counts as no line for that function. Any other error, a throttle included, ends the read with the error's name and message as the reason. The read never throws.

A journey helper `uninstallAppUnderTest()` reads the lines, prints them with their function names (or "the app's functions logged no error during the run", or "the app's logs could not be read: <reason>"), appends them to `<run-state>/app-logs/<run start>-<appId>.log`, and then runs `cli-uninstall-app`. The three uninstalls of the app under test in `e2e-aws/src/journey.ts` call the helper, because each reinstall creates a new log group that the next uninstall deletes (decision in `decisions.md`). `resetLocalNodeState` does not list `app-logs`, so no run start empties the folder.

`e2e-aws/package.json` adds `@aws-sdk/client-cloudwatch-logs` at the version that `packages/admin-installer/package.json` already uses, so the lockfile gains no new package. A plain read through the AWS CLI was the alternative, and the harness never shells out to the AWS CLI for a read today.

### The preparation of a stack on release 1 (problem 2, requirements 6 to 8)

The checks of the upgrade suite's first step move into `e2e-aws/src/release-1-layout.ts`: `release1LayoutProblems(reads)` answers the list of failed conditions, each in words, and `awsRelease1LayoutReads(paths, region, prefix)` supplies the real reads (the bootstrap stack, the saved configuration, the cloud's `/health`, the count of objects under the new layout's prefix, and the migration ledger). The conditions stay exactly those of `STACK_STEP` in `e2e-aws/src/common-data-upgrade.test.ts`: a bootstrap stack and a saved gateway address, sync protocol version 1, no object under `common-data/`, and a ledger of `0001_baseline` alone. `STACK_STEP` calls the function and asserts an empty list with the existing reset advice, then writes the configuration and signs the admin in as today.

A new command `e2e-aws/src/release-1-stack.ts`, run as `pnpm --filter @starkeep/e2e-aws release-1-stack` (a new package script), does this in order:

1. Without `STARKEEP_AWS_TESTS=1` it prints that the cloud run is skipped and exits 1. Without a release 1 checkout in `STARKEEP_AWS_RELEASE_1_DIR` (the upgrade suite's check for `apps/local-data-server/server.ts`, moved into `release-1-layout.ts` as `release1Checkout()`), it exits 1 with the suite's message.
2. It calls `refuseUnlessDisposable` and takes the prefix's run lock with `acquireRunLock(paths, REPO_ROOT)`. The lock goes back in a `finally` block.
3. When the saved configuration names a gateway, it runs `release1LayoutProblems` first. A failed condition ends the command before any install: it prints each condition, the teardown preview `STARKEEP_DIR=<run state> scripts/teardown-bootstrap.sh --dry-run --prefix <prefix> --region <region>`, and exits 1 (CLOUD-SETUP-374).
4. It imports release 1's own `e2e-aws/src/bootstrap-stack.ts` by absolute path from the release 1 checkout and calls its `ensureBootstrapStack`. Release 1's template carries no version, so a stack it creates or updates keeps the old layout's permissions that CLOUD-SETUP-226 checks (constraint STA-398-C2). It writes the configuration with `stackConfigFrom`, naming release 1's Probe folder as the upgrade suite does.
5. It signs the test admin in with `signInTestAdmin`. That code is identical to release 1's (constraint STA-398-C2).
6. It runs release 1's `cli-install-cloud-data-server --ephemeral` and `cli-install-drive` through `runInstallCli(..., { checkout: release1, allowBackward: false })`. Without `--allow-backward`, release 1's own backward-deploy guard refuses to deploy over a cloud that runs later commits, which covers a later cloud whose saved configuration was lost (corner condition 14).
7. It runs `release1LayoutProblems` again. An empty list prints `<prefix> is on release 1's layout and ready for the upgrade suite.` and exits 0. A failed condition prints the condition and exits 1. The stack stays up in every case.

`runInstallCli` (`e2e-aws/src/installers.ts`) gains the option `allowBackward`, default `true`, so every existing caller keeps `--allow-backward`.

Alternatives for the release 1 bootstrap:

- A child process that runs release 1's journey filtered with `-t` to its first four steps. Rejected in step 1 (`decisions.md`): release 1's journey has no refusal and tears a passing run down.
- A child process that runs a small driver under release 1's `tsx`. Kept as contingency C-2: it isolates release 1's modules, but adds a driver file and a JSON hand-over.
- A dynamic import of release 1's `bootstrap-stack.ts` into the command's own process (chosen). The module imports only `node:path`, the CloudFormation client, `@starkeep/aws-bootstrap` and a type (`git show 391985a6:e2e-aws/src/bootstrap-stack.ts`), and each resolves from release 1's own `node_modules`, so release 1's code runs unchanged.

Alternatives for the command's form: a Vitest suite file (rejected: `vitest.config.ts` includes every `src/**/*.test.ts`, so `pnpm test:aws` would run the preparation inside the standard journey run, and a passing suite would meet the teardown hooks), or a `tsx` command beside `update-platform.ts` and `app-cloud-run.ts` (chosen).

### Documentation (requirement 11)

`e2e-aws/README.md` states the refusal once, in section "Environment contract (`src/env.ts`)", for every cloud suite and command, and the variable table's prefix row points there. Section "The upgrade from release 1 (`src/common-data-upgrade.test.ts`)" replaces its step 2 with the preparation command and says that the preparation reruns safely. Section "An app's own browser suite in the cloud" names `app-cloud-run.ts install`. The header comment of `e2e-aws/src/env.ts` names the refusal beside `STARKEEP_AWS_STACK_PREFIX`.

## Modules touched

- `e2e-aws/src/disposable-stack.ts` (new), `e2e-aws/src/full-database.ts`, `e2e-aws/src/full-database.test.ts`, `e2e-aws/src/full-database.unit.test.ts`, `e2e-aws/src/common-data-upgrade.test.ts`.
- `e2e-aws/src/journey.ts`, `e2e-aws/src/vault-rotation.test.ts`, `e2e-aws-custom-domain/src/custom-domain.test.ts`.
- `e2e-aws/src/app-cloud-run.ts`, `e2e-aws/src/app-cloud-run.unit.test.ts`.
- `e2e-aws/src/failure-record.ts`, `e2e-aws/src/failure-record.unit.test.ts`.
- `e2e-aws/src/app-logs.ts` (new), `e2e-aws/package.json`, `pnpm-lock.yaml`.
- `e2e-aws/src/release-1-layout.ts` (new), `e2e-aws/src/release-1-stack.ts` (new), `e2e-aws/src/installers.ts`.
- `e2e-aws/src/suite-child-run.ts` (new, test support), and the new unit test files named in section "Test plan".
- `e2e-aws/README.md`, `e2e-aws/src/env.ts`, the `# Test:` lines of the seven scenarios.

Every touched package is private (`"private": true` in `e2e-aws/package.json` and `e2e-aws-custom-domain/package.json`), so the change needs no changeset. No change touches IAM, Postgres grants, trust policies, credentials or an edge route, so neither the reachability pass nor `docs/data-roles-and-permissions.md` applies.

## Test plan

### Scenario tests

| Scenario        | Test                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Tier                                                |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| CLOUD-SETUP-370 | `e2e-aws/src/cloud-suite-refusal.unit.test.ts` › "a cloud suite pointed at a stack that is not disposable stops before it changes anything (CLOUD-SETUP-370)": one test that runs the rows for the journey (both reasons), the vault rotation suite, the upgrade suite and the full-database suite as child runs, and checks the exit, the message, no recorded request and no state folder.                                                                                                                                                                                                                | Unit                                                |
| CLOUD-SETUP-370 | `e2e-aws/src/cloud-suite-refusal.unit.test.ts` › "a cloud suite pointed at a disposable test stack goes on to its first step (CLOUD-SETUP-370)": the same suites with `sktestunit`, each reaching its first recorded AWS request.                                                                                                                                                                                                                                                                                                                                                                           | Unit                                                |
| CLOUD-SETUP-370 | `e2e-aws-custom-domain/src/custom-domain-refusal.unit.test.ts` › "the custom-domain suite stops before it changes anything on a stack that is not disposable, and goes on for a disposable one (CLOUD-SETUP-370)".                                                                                                                                                                                                                                                                                                                                                                                          | Unit                                                |
| CLOUD-SETUP-370 | The tier-3 standard run on `sktest` at step 7 observes the disposable row for the journey and the vault suite.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Tier 3 standard                                     |
| APP-DEV-371     | `e2e-aws/src/app-cloud-run.unit.test.ts` › "the app cloud run's refusal of a stack that is not disposable (APP-DEV-371)": one test that loops over the four rows (`prepare` for both reasons, `install`, `finish --passed`) and checks the message, no call to any AWS mock, no user, no browser and no state folder; a fifth case checks `finish --failed`. The module mock of `./env.js` reads the prefix through a getter over a hoisted object, so one file covers several prefixes. The exit status comes from `main`, which a sixth case runs as a child `tsx` process with `starkeep` as the prefix. | Unit                                                |
| CLOUD-SETUP-372 | `e2e-aws/src/run-outcome.unit.test.ts` › "a run whose only failures are expected tears down as the teardown setting says (CLOUD-SETUP-372)": child runs of the fixture for the five rows.                                                                                                                                                                                                                                                                                                                                                                                                                   | Unit                                                |
| CLOUD-SETUP-372 | `e2e-aws/src/run-outcome.unit.test.ts` › "every cloud suite that tears down judges its steps with trackRunOutcome (CLOUD-SETUP-372)": the source check.                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Unit                                                |
| CLOUD-SETUP-373 | `e2e-aws/src/release-1-stack.unit.test.ts` › "puts a disposable stack on release 1 with release 1's own code and says it is ready (CLOUD-SETUP-373)": fakes for every AWS and installer call record the order (refusal, lock, release 1 bootstrap, admin, cloud data server with `--ephemeral` and without `--allow-backward` from release 1's checkout, Drive, checks), and check no teardown, the ready line and the released lock.                                                                                                                                                                       | Unit                                                |
| CLOUD-SETUP-373 | Step 7 on `sktest`: the preparation from a torn-down stack, a second run, and the upgrade suite filtered to "finds the stack on release 1's layout".                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Tier 3 (preparation and upgrade suite's first step) |
| CLOUD-SETUP-374 | `e2e-aws/src/release-1-stack.unit.test.ts` › "installs nothing over a later cloud and names the failed condition (CLOUD-SETUP-374)" and › "names the condition that still fails after the installs, and leaves the stack up (CLOUD-SETUP-374)".                                                                                                                                                                                                                                                                                                                                                             | Unit                                                |
| CLOUD-SETUP-374 | Step 7 on `sktest`: the preparation on the stack that the standard journey left up.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Tier 3 (preparation)                                |
| APP-DEV-375     | `e2e-aws/src/app-cloud-run.unit.test.ts` › "install brings the stack up to date and installs the app, without a user, a browser or a teardown (APP-DEV-375)", › "install refuses while another run holds the prefix (APP-DEV-375)" and › "install without STARKEEP_AWS_TESTS=1 makes no AWS call and says the cloud run is skipped (APP-DEV-375)".                                                                                                                                                                                                                                                          | Unit                                                |
| APP-DEV-375     | Step 7 on `sktest`: `app-cloud-run.ts install --app-dir test-apps/probe` on the kept-up stack; the printed address answers, the pool's user count stays the same, and the lock file is gone afterwards.                                                                                                                                                                                                                                                                                                                                                                                                     | Tier 3 (command)                                    |
| APP-DEV-376     | `e2e-aws/src/app-logs.unit.test.ts` › "lists each error line since the run began with its function's name, and keeps them in the run state (APP-DEV-376)", › "says that the app's functions logged no error (APP-DEV-376)" and › "says why the logs could not be read, and never throws (APP-DEV-376)".                                                                                                                                                                                                                                                                                                     | Unit                                                |
| APP-DEV-376     | The tier-3 standard run on `sktest` observes the line before the uninstall and the file in `app-logs/`. Probe may log no error, so the live run covers the second row only; the scenario keeps a `# Coverage: partial.` line for the live rows.                                                                                                                                                                                                                                                                                                                                                             | Tier 3 standard                                     |

Each implementing step adds the `# Test:` lines of its scenarios and runs `pnpm scenario-marks unit --filter <package>`.

### Further tests

- Unit, `e2e-aws/src/disposable-stack.unit.test.ts`: `refuseUnlessDisposable` throws the exact message for a prefix without `sktest`, for an empty prefix, for an `sktest` prefix that the home configuration names, and for one that the `STARKEEP_DIR` configuration names, each with the full path; it returns for `sktest` and `sktest95` with no configuration. The cases of `whyNotDisposable` in `e2e-aws/src/full-database.unit.test.ts` move with it.
- Unit, `e2e-aws/src/cloud-suite-refusal.unit.test.ts` › "a refused run tears nothing down whatever STARKEEP_AWS_TEARDOWN says": the journey row runs with `STARKEEP_AWS_TEARDOWN` unset, `apps` and `none`, and no teardown script starts (the recording server sees no request, and the output holds no teardown line).
- Unit, `e2e-aws/src/failure-record.unit.test.ts`: `teardownScript` for each mode, for a failed run, and after `markFailed` and `clearFailed`.
- Unit, `e2e-aws/src/app-logs.unit.test.ts`: the classifier over a text `ERROR` line, an `INFO` line that holds the word "error", a JSON line at level `ERROR`, a `Task timed out after 3.00 seconds` line, and a `Runtime.ExitError` line; `nextToken` paging; a missing log group; a throttle; an app with no handlers; the file appended twice by two uninstalls; `resetLocalNodeState` leaves `app-logs/` in place.
- Unit, `e2e-aws/src/release-1-layout.unit.test.ts`: each failed condition alone (no stack, no gateway, protocol version 2, an object under `common-data/`, a ledger with `0002_common_data`), and an empty list on release 1's layout.
- Unit, `e2e-aws/src/release-1-stack.unit.test.ts`: the refusal before the lock and before any fake call; a lock that another run holds; a missing release 1 checkout; no teardown in any outcome; a second run on release 1's layout succeeds and installs again.
- Unit, `e2e-aws/src/installers.unit.test.ts`: `allowBackward: false` drops `--allow-backward` from the cloud data server's arguments, and the default keeps it.
- Unit, `e2e-aws/src/app-cloud-run.unit.test.ts`: `prepare` still creates the user and signs in after the move of `installOnStack`; `install` leaves the run file of another suite untouched.
- No integration test: the harness has no integration project, and the contracts with AWS are the tier-3 runs.

### Removed or narrowed behaviour

The change narrows one behaviour: a cloud suite or app cloud run no longer starts on a prefix that does not start with `sktest`, or on one that a configuration on the computer names. A search of `scenarios/*.md`, `e2e-aws/src/*.test.ts`, `e2e-aws-custom-domain/src/*.test.ts` and `scenarios/run-log.md` found no scenario or test that runs a suite on such a prefix. Every logged cloud run used `sktest` or `sktest95`. `e2e-aws/src/region.unit.test.ts` uses `starkeep` only as a live configuration's prefix, which stays valid. `e2e-aws/src/app-cloud-run.unit.test.ts` uses `sktestunit` and stays green. CLOUD-SETUP-138 keeps its check of a live configuration in the custom-domain suite's first step. The README's prefix row ("**Never** point this at a live deployment's prefix") becomes a pointer to the refusal. No update or owner question is needed.

The README's recipe of release 1's whole journey goes, as decided in step 1. No scenario cites that recipe.

### Tiers by the `test-changes` profile

- Tier 1 runs on every step: `pnpm format:check`, `pnpm turbo run lint typecheck --filter=@starkeep/e2e-aws --filter=@starkeep/e2e-aws-custom-domain`, `pnpm changeset status --since=origin/main`, and the unit tests through `pnpm scenario-marks unit --filter @starkeep/e2e-aws` and `--filter @starkeep/e2e-aws-custom-domain`. `pnpm check:scenarios` runs on every step that edits a scenario.
- Browser, integration and tier 2 do not apply: no touched package has a `test:browser` script or integration tests, and no step changes platform or app-client code.
- Tier 3 standard applies, because the journey and the app cloud run are cloud code. It runs once at step 7 on `sktest`.
- Tier 3 extended does not apply: no step changes install, uninstall, delete-data, bootstrap or vault code of the product. The journey's uninstall step gains a read before the same CLI call, and the vault suite gains a refusal. Contingency C-4 names the trigger that adds an extended run.
- Custom domain does not apply: no step changes cloud domain code, and the child-run test covers the suite's refusal.

### Cloud runs at step 7

Every run below needs the environment lock on `sktest`, held from the first to the last, and `STARKEEP_AWS_RELEASE_1_DIR=~/projects/starkeep/starkeep-core-release-1` (an installed and built checkout of 391985a6). The planner ran none. In order:

1. Tier 3 standard from a torn-down `sktest`: `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_TEARDOWN=none pnpm scenario-marks aws`. Observes CLOUD-SETUP-370 (disposable rows) and APP-DEV-376.
2. `app-cloud-run.ts install --app-dir test-apps/probe` on the kept-up stack. Observes APP-DEV-375.
3. The preparation on the stack that run 1 left on the current layout. Observes CLOUD-SETUP-374: exit 1, the condition, the teardown preview, and the cloud data server's code hash unchanged.
4. The teardown of `sktest`: the `--dry-run` preview first, compared against the stack's resources, then the teardown.
5. The preparation from the torn-down stack, then a second run. Observes CLOUD-SETUP-373 and requirement 8's second half.
6. The upgrade suite's first step: `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest STARKEEP_AWS_TEARDOWN=none pnpm scenario-marks aws -- src/common-data-upgrade.test.ts -t "finds the stack on release 1's layout"`. Observes CLOUD-SETUP-373's last clause.
7. The teardown of `sktest`, with its preview first, because a stack on release 1 does not serve the next standard journey.

## Steps

Each step is one commit, `STA-398: <summary>`, pushed after the commit, with tier 1 green before the push.

1. Move `whyNotDisposable` into `e2e-aws/src/disposable-stack.ts`, add `refuseUnlessDisposable`, and call it from the upgrade suite and the full-database suite. Move the existing unit cases and add the helper's cases. No behaviour changes.
2. Add `e2e-aws/src/suite-child-run.ts` and `e2e-aws/src/cloud-suite-refusal.unit.test.ts` with the rows of the upgrade suite and the full-database suite, which pass at once, and the rows of the journey and the vault suite marked `it.fails` with a comment that names STA-398. Then add the refusal to the journey and the vault suite in the same commit, and drop the markers. Add the `# Test:` lines of CLOUD-SETUP-370.
3. Add the refusal to the custom-domain suite and its child-run test in `e2e-aws-custom-domain/src/custom-domain-refusal.unit.test.ts`, which imports the child-run support by relative path.
4. Add the refusal to `app-cloud-run.ts prepare` and `finish`, and their rows of APP-DEV-371.
5. Add `trackRunOutcome` and `teardownScript`, move the journey, the upgrade suite and the custom-domain suite onto the helper, and add `e2e-aws/src/run-outcome.unit.test.ts` with the `# Test:` lines of CLOUD-SETUP-372.
6. Move the install half of `prepare` into `installOnStack`, add `app-cloud-run.ts install` with its refusal, and add the tests of APP-DEV-375 and the `install` row of APP-DEV-371.
7. Add `@aws-sdk/client-cloudwatch-logs` to `e2e-aws/package.json` with `pnpm install` outside any running unit run, add `e2e-aws/src/app-logs.ts` with its unit tests, and call `uninstallAppUnderTest` at the three uninstalls of the app under test in the journey. Add the `# Test:` lines of APP-DEV-376.
8. Move the checks of `STACK_STEP` into `e2e-aws/src/release-1-layout.ts` with `release1Checkout()`, call them from the upgrade suite, and add their unit tests. No behaviour changes.
9. Add `allowBackward` to `runInstallCli`, add `e2e-aws/src/release-1-stack.ts` and the package script `release-1-stack`, and add the tests of CLOUD-SETUP-373 and CLOUD-SETUP-374.
10. Update `e2e-aws/README.md` and the header of `e2e-aws/src/env.ts` (requirement 11).

The draft PR opens at the first push of step 1 (rule "Always" in `feature-pipeline/briefs/agent-rules.md`).

## Invariants the design touches

- The test profile counts every stack whose prefix does not start with `sktest` as live (`skill-profiles/test-changes.md`, section "Environments"). Requirement 1 enforces the rule in code at every entry point, and the child-run tests guard it.
- An agent never modifies the live stack (`skill-profiles/development-process.md`, section "Permission levels"). The refusal stops a suite before its first change, and the preparation and the install command never tear down.
- Every resource an install creates outside Pulumi state gets removed by each teardown path (`skill-profiles/development-process.md`, section "Design rules"). The preparation and the install command create only what the existing installers create, and the log file lives on the operator's computer, so no teardown path changes.
- `scripts/teardown-bootstrap.sh` changes in lockstep with the bootstrap resources (same section). No step changes a bootstrap resource; the preparation deploys release 1's template, which the script already tears down.
- One run holds a prefix at a time (`e2e-aws/src/run-state.ts`, `acquireRunLock`). The install command and the preparation take the lock and give it back when they end.
- A throttle never fails a test (`skill-profiles/test-changes.md`, `<transient errors>`). The log read reports a throttle and never fails the uninstall step.

## Assumptions, confirmed

Starkeep keeps no system constraints document on main (`requirements.md`, introduction). The plan therefore records each confirmed fact here with its evidence, under IDs that name the feature, and `decisions.md` logs that choice. A later seeding investigation can move the entries into the document.

### STA-398-C1. The upgrade suite needs from release 1 only the bootstrap stack, the test admin, the cloud data server and Drive (assumption 1)

- Evidence (source reading of `e2e-aws/src/common-data-upgrade.test.ts` at f5824acc, step by step): `STACK_STEP` reads the bootstrap stack's outputs, the saved gateway address, `/health`, the objects under `common-data/` and the ledger, and signs the test admin in. `SEED_STEP` installs Probe from release 1 (`runInstallCli(..., { checkout: release1 })`), boots release 1's local data server, and makes every record, row, label, link and upload that later steps compare. The cloud calls reach Drive's cloud app (`DRIVE = "starkeep-drive"`, its secret at `/<prefix>/app-creds/starkeep-drive`), so Drive must be installed in the cloud. The step of CLOUD-SETUP-251 needs the backup vault, which release 1's cloud data server install creates (`packages/admin-installer/src/operations/install-cloud-data-server.ts` at 391985a6, the call to `ensureBackups`). The step on the move's policy reads `config.accountId` and `config.s3Bucket`, which the cloud data server install writes. No step reads a member, another app, or a record that release 1's later journey steps leave.
- Verified: 2026-12-15, source reading.
- Test that would fail if the fact changed: the upgrade suite's first and second steps after the preparation (step 7, runs 5 and 6, and any later full upgrade run).

### STA-398-C2. Release 1's bootstrap and installers run from this checkout's harness against release 1's checkout (assumption 2)

- Evidence: `runInstallCli` with `checkout` runs `pnpm tsx scripts/<cli>.ts` in `<checkout>/packages/admin-installer` (`e2e-aws/src/installers.ts`). Release 1's `cli-install-cloud-data-server.ts` accepts `--non-interactive`, `--ephemeral` and `--allow-backward`, and release 1's `cli-install-drive.ts` needs only the configuration (`git show 391985a6:packages/admin-installer/scripts/...`). Release 1's `e2e-aws/src/bootstrap-stack.ts` imports only `node:path`, `@aws-sdk/client-cloudformation`, `generateBootstrapTemplate` and `inlineTemplateBody` from `@starkeep/aws-bootstrap`, and a type, and renders the template without a version. A stack without a `BootstrapVersion` output counts as version 1, which allows both prefixes (`bootstrapVersionForUpdate` in `packages/aws-bootstrap/src/bootstrap/bootstrap-version.ts`). `git diff --quiet 391985a6 HEAD -- e2e-aws/src/admin-user.ts e2e-aws/src/password-sign-in.ts` exits 0, so the test admin code is release 1's. The checkout `~/projects/starkeep/starkeep-core-release-1` sits at 391985a6 and holds `packages/aws-bootstrap/dist/index.js` and `node_modules/.bin/tsx`.
- Verified: 2026-12-15, source reading. The dynamic import across checkouts runs for the first time at step 7, run 5; contingency C-2 covers a failure.
- Test that would fail: step 7, run 5.

### STA-398-C3. The ambient credentials may read the app's log groups, and Lambda marks error lines (assumption 3)

- Evidence, rights: a read-only probe with the default profile on 2026-12-16T02:39Z, `aws logs filter-log-events --log-group-name /aws/lambda/sktest-app-probe-api --limit 1 --region us-west-2`, answered `ResourceNotFoundException: The specified log group does not exist.` CloudWatch Logs checks the caller's rights before the group's existence, so a missing right would have answered `AccessDeniedException`. `aws logs describe-log-groups --log-group-name-prefix /aws/lambda/sktest --region us-west-2` answered `[]`, because `sktest` is torn down.
- Evidence, format: the AWS Lambda guide, "Log and monitor Node.js Lambda functions" (https://docs.aws.amazon.com/lambda/latest/dg/nodejs-logging.html), shows the plain text format `<timestamp>\t<request ID>\t<LEVEL>\t<message>` and the JSON format with `"level":"ERROR"` for `console.error`. "Troubleshoot invocation issues in Lambda" (https://docs.aws.amazon.com/lambda/latest/dg/troubleshooting-invocation.html) names `Task timed out after 3.00 seconds` and the error types `Runtime.ExitError` and `Runtime.InvalidEntrypoint`. The app functions set no logging configuration (`buildPulumiProgram` in `packages/admin-installer/src/pulumi-program.ts`), so they log in the plain text format.
- Verified: 2026-12-16, probe and documentation. The guide's plain text example shows `INFO` and `WARN` lines only; the `ERROR` tag of a plain text `console.error` line follows from the same format and the JSON example, and the tier-3 run confirms it only if Probe logs an error.
- Test that would fail: `e2e-aws/src/app-logs.unit.test.ts` holds the documented forms; the tier-3 standard run would print "could not be read" if the rights changed.

### STA-398-C4. Playwright reports a run whose only failures are expected as passed (assumption 4)

- Evidence: Playwright 1.65.0, `node_modules/.pnpm/playwright@1.65.0/node_modules/playwright/lib/common/index.js`: `computeTestCaseOutcome` counts a result whose status equals the test's `expectedStatus` as expected, and `ok()` is true for an expected outcome. `lib/runner/index.js`, `result()`, answers `"failed"` only when a worker or reporter erred, the failure limit was reached, a test is not `ok()`, or a flaky test meets `failOnFlakyTests`. A `test.fail()` test that fails therefore leaves the status `passed`, and `example-app/e2e/cloud-finish-reporter.ts` calls `finish --passed`. Problem 5 does not reach the app cloud run.
- Verified: 2026-12-15, source reading.
- Test that would fail: none in this repository; an app cloud run with a `test.fail()` step would keep its stack up.

### STA-398-C5. The AWS SDK for JavaScript sends every client to `AWS_ENDPOINT_URL` when the variable is set

- Evidence: `@smithy/middleware-endpoint` 4.4.32, `dist-cjs/adaptors/getEndpointUrlConfig.js`, reads `AWS_ENDPOINT_URL_<SERVICE>` and then `AWS_ENDPOINT_URL` from the environment, and `getEndpointFromConfig` loads it for each client.
- Verified: 2026-12-15, source reading.
- Test that would fail: the disposable rows of `e2e-aws/src/cloud-suite-refusal.unit.test.ts`, which wait for a request at the recording server.

### STA-398-C6. Vitest runs a suite's `afterAll` after its `beforeAll` threw

- Evidence: the journey's `afterAll` guards on `holdsPrefix` for this case (`e2e-aws/src/journey.ts`, the comment "A run that never took the prefix started nothing"), and the upgrade suite does the same.
- Verified: 2026-12-15, source reading of the harness; the refused rows of the child-run test observe it, because a teardown or a secret deletion would show as a recorded request.
- Test that would fail: `e2e-aws/src/cloud-suite-refusal.unit.test.ts`, the vault row.

### STA-398-C7. Node's `os.homedir()` answers `HOME` on macOS and Linux

- Evidence: the Node.js documentation of `os.homedir()`: "On POSIX, it uses the `$HOME` environment variable if defined." `liveDeployments` reads the home configuration through `homedir()` (`e2e-aws/src/region.ts`).
- Verified: 2026-12-15, documentation.
- Test that would fail: the configured-prefix rows of the child-run tests.

## Corner conditions

The numbers 1 to 12 follow section "Corner conditions" of `requirements.md`.

1. An unset prefix selects `sktest`. Planned test: the disposable rows run with `sktestunit`; a unit case of `refuseUnlessDisposable` covers `sktest` with no configuration.
2. An `sktest` prefix that a configuration names counts as live. Planned test: the `sktestlive` rows, through `HOME` and through `STARKEEP_DIR`.
3. A run without `STARKEEP_AWS_TESTS=1` needs no refusal. Planned test: the `install` case without the variable; the suites keep `describe.skip`.
4. A refused run must not tear down or give back a lock it does not hold. Planned test: the refused rows check no recorded request and no state folder, and the further test runs the journey row under all three teardown settings.
5. A `finish` on a live prefix with a run file from a disposable stack. Planned test: the `finish --passed` row and the `finish --failed` case.
6. A filtered run that passes tears its stack down. Excluded: existing behaviour; the preparation never tears down, and the step-7 command for the upgrade suite's first step sets `STARKEEP_AWS_TEARDOWN=none`.
7. A known failure without its marker keeps the stack up. Planned test: the last row of CLOUD-SETUP-372.
8. A kept-up stack may hold an earlier run's log lines. Planned test: the `since` filter case in `app-logs.unit.test.ts`.
9. A throttled or refused log read must not fail the journey. Planned test: the throttle case.
10. A second command on a held prefix meets the run lock. Planned test: the lock cases of `install` and the preparation.
11. A preparation reruns on release 1's layout and installs nothing on a later one. Planned tests: CLOUD-SETUP-374's tests and the rerun case; step 7, runs 3 and 5.
12. The custom-domain suite runs under a derived prefix. Planned test: the custom-domain child run sets only `STARKEEP_AWS_STACK_PREFIX`.
13. A later cloud whose saved configuration was lost escapes the preparation's first check. Assumption with a reason: release 1's backward-deploy guard refuses the install, because the preparation drops `--allow-backward`; the unit test checks the dropped flag.
14. An app whose manifest declares no compute handler has no log group. Planned test: the case "an app with no handlers" prints that the app has no cloud functions.
15. A log read that returns several pages. Planned test: the `nextToken` case.
16. A bootstrap stack in a failed state. Excluded: `ensureBootstrapStack` in both releases already stops with the teardown advice, and neither command changes that path.

## Contingency steps

- C-1. Trigger: a child run in `cloud-suite-refusal.unit.test.ts` takes over 60 seconds in CI or fails on module loading in CI's environment. Step: run the cases one file at a time with a longer test timeout, and report the time in the step's report; if the cost stays high, move the file to a new `test:integration` script of `e2e-aws` that CI runs on every PR, and log the decision.
- C-2. Trigger: the dynamic import of release 1's `bootstrap-stack.ts` fails at step 7, run 5, or in a local check with the release 1 checkout. Step: run release 1's `ensureBootstrapStack` through a driver under release 1's `tsx` (`pnpm exec tsx` with release 1's `e2e-aws` as the working folder) that prints the outputs as JSON, and keep the unit tests on the injected function.
- C-3. Trigger: the tier-3 run prints "could not be read" for the app's logs. Step: record the error as a system constraint correction in this plan, and keep the read's report; the journey still passes by requirement 9.
- C-4. Trigger: the source check of `run-outcome.unit.test.ts` cannot tell a suite's wiring apart, or step 5 changes an `afterAll` body beyond the helper's call. Step: add a tier-3 extended run on `sktest` at step 7, whose green end with the APP-LIFE-170 expected failure observes CLOUD-SETUP-372's first row live.
- C-5. Trigger: the upgrade suite's first step fails after a preparation that printed "ready". Step: treat the mismatch as a defect of the shared checks, add a failing unit test of `release1LayoutProblems` for the case, and fix it before step 7 continues.

## Architecture questions

None. The design adds no cloud service, no new package to the workspace (`@aws-sdk/client-cloudwatch-logs` already serves `packages/admin-installer`), no table, no protocol change and no migration. The smaller choices are entries in `decisions.md`.

## Owner questions

None. Each choice that a user could see is a developer-facing harness behaviour that the request or the requirements name, and the remaining choices are decision entries.
