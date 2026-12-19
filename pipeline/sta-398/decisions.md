# Decisions: STA-398

### STA-398 · step 1 · 2026-12-15

- Question: What does the refusal of a stack that is not disposable read before the first change?
- Alternatives: the prefix and the computer's configurations alone, as `whyNotDisposable` does without a cluster; the same plus the database's deletion protection and tag, read from AWS, as the full-database suite does.
- Choice: the prefix and the configurations alone, because a cold run has no database yet, and a read of an unverified target is itself an AWS call. The full-database suite keeps its database check, because it runs only on a stack that holds a cloud.
- Cost to reverse: low, one extra call per entry point.
- Tags: cloud, test-harness

### STA-398 · step 1 · 2026-12-15

- Question: Which entry points get the refusal?
- Alternatives: the standard journey alone, as the review proposes in its text; every suite and command that changes a cloud stack: the journey, the vault rotation suite, the custom-domain suite and `app-cloud-run.ts prepare`, `install` and `finish`.
- Choice: every entry point, because the review's goal says each cloud test entry point rejects a live target, and `finish --passed` can tear down whatever prefix the environment names. An app developer whose test prefix does not start with `sktest` must rename it; the test profile already counts such a stack as live.
- Cost to reverse: low, one call per entry point.
- Tags: cloud, test-harness

### STA-398 · step 1 · 2026-12-15

- Question: Do error lines in the app's cloud logs fail the journey's uninstall step?
- Alternatives: print and keep the lines, and judge the step on its own checks; fail the step on any error line.
- Choice: print and keep the lines, because the journey drives refusals on purpose that an app may log as errors, and a log read that AWS throttles must never fail a test. A reader of the kept file judges the lines.
- Cost to reverse: low, one assertion.
- Tags: cloud, test-harness

### STA-398 · step 1 · 2026-12-15

- Question: Who signs in for a check by hand after `app-cloud-run.ts install`?
- Alternatives: the test admin, whose sign-in the run state already keeps and who joins `starkeep-users`; a new run user, as `prepare` creates.
- Choice: the test admin, because a check by hand wants one account to come back to, and a new user per install would leave users behind with no `finish` to delete them.
- Cost to reverse: low, one optional flag.
- Tags: cloud, test-harness

### STA-398 · step 1 · 2026-12-15

- Question: How does a tester put a stack on release 1 without release 1's whole journey?
- Alternatives: a preparation in this checkout that drives release 1's own bootstrap and installers and ends with the upgrade suite's first-step checks; a README recipe that runs release 1's journey filtered with `-t` to its install steps.
- Choice: the preparation in this checkout, because release 1's journey is fixed code without the refusal of requirement 1, and a filtered run that passes tears the stack down unless the tester remembers `STARKEEP_AWS_TEARDOWN=none`. The preparation also reuses the suite's own starting checks, so a tester learns at once whether the stack fits.
- Cost to reverse: medium, one command and its README section.
- Tags: cloud, test-harness

### STA-398 · step 1 · 2026-12-15

- Question: Does the README keep release 1's whole journey as a second way to prepare the stack?
- Alternatives: replace it with the preparation; keep both.
- Choice: replace it, because two recipes invite the slow one, and the upgrade suite's seed makes every piece of data that the suite checks.
- Cost to reverse: low, one README paragraph.
- Tags: test-harness, docs

### STA-398 · step 3 · 2026-12-15

- Question: Where do the confirmed assumptions live, since the repository keeps no system constraints document?
- Alternatives: start the document in this feature; record each confirmed fact with its evidence in `plan.md`, section "Assumptions, confirmed", under IDs that name the feature.
- Choice: the plan, because a new document needs a seeding investigation and owner answers on its invariants, which lie outside this feature. The IDs `STA-398-C1` to `STA-398-C7` cannot collide with a later document's `C<n>`.
- Cost to reverse: low, one move of seven entries.
- Tags: process, test-harness

### STA-398 · step 3 · 2026-12-15

- Question: Where does each entry point check the target?
- Alternatives: once in `env.ts` at import; inside each suite's first step; at each entry point's start through one function `refuseUnlessDisposable`.
- Choice: each entry point's start through one function, because a throw at import turns into a collection error for every file, and a first step comes after the upgrade suite's run lock.
- Cost to reverse: low, one call per entry point.
- Tags: cloud, test-harness

### STA-398 · step 3 · 2026-12-15

- Question: How do the tests prove that each suite refuses a live target and goes on for a disposable one?
- Alternatives: a unit test of the rule alone; a scan of each suite's source for the call; child Vitest runs of the real suite files with simulated targets and a recording AWS endpoint.
- Choice: child runs of the real suites, because only they fail when a suite drops the call or makes it too late, as owner item D asks. The cost is a few seconds per case.
- Cost to reverse: low, one test file per package.
- Tags: test-harness

### STA-398 · step 3 · 2026-12-15

- Question: Does `app-cloud-run.ts finish --failed` refuse a live prefix too?
- Alternatives: refuse only `finish --passed`, which tears down; refuse every `finish` with an enabled run file.
- Choice: every `finish`, because a `finish --failed` releases a lock in the prefix's run state, and requirement 1 refuses before any run-state change.
- Cost to reverse: low, one condition.
- Tags: cloud, test-harness

### STA-398 · step 3 · 2026-12-15

- Question: Which exit status do `app-cloud-run.ts install` and the release 1 preparation give without `STARKEEP_AWS_TESTS=1`?
- Alternatives: 0, as `prepare` does for a skipped suite; 1, because a person runs both commands by hand and the requested work stays undone.
- Choice: 1, because a command that leaves requested work undone fails. `prepare` keeps 0, because a suite's skip is a pass.
- Cost to reverse: low, one exit call each.
- Tags: test-harness

### STA-398 · step 3 · 2026-12-15

- Question: Before which uninstalls does the journey read the app's error lines?
- Alternatives: the first uninstall step alone; every uninstall of the app under test, of which the journey runs three.
- Choice: every uninstall, because each reinstall creates a new log group that the next uninstall deletes with its lines. The file appends, so one run keeps all three reads.
- Cost to reverse: low, one helper call each.
- Tags: test-harness

### STA-398 · step 3 · 2026-12-15

- Question: What form does the release 1 preparation take, and how does it run release 1's bootstrap?
- Alternatives: a Vitest suite file; a `tsx` command beside `app-cloud-run.ts`. For the bootstrap: a dynamic import of release 1's `e2e-aws/src/bootstrap-stack.ts`; a driver under release 1's `tsx` in a child process.
- Choice: a `tsx` command, because `vitest.config.ts` includes every `src/**/*.test.ts`, so a suite file would run inside the standard journey run. A dynamic import of release 1's module, because the module imports nothing with side effects and resolves its packages from release 1's checkout. The child driver stays contingency C-2.
- Cost to reverse: medium, one command.
- Tags: cloud, test-harness

### STA-398 · step 3 · 2026-12-15

- Question: Does the preparation pass `--allow-backward` to release 1's installers?
- Alternatives: pass it, as every other harness install does; drop it.
- Choice: drop it, because release 1's backward-deploy guard then refuses to put release 1 over a later cloud whose saved configuration was lost, which the preparation's first check cannot see.
- Cost to reverse: low, one option.
- Tags: cloud, test-harness

### STA-398 · step 3 · 2026-12-15

- Question: How does the journey read the app's logs?
- Alternatives: the AWS CLI in a child process; `@aws-sdk/client-cloudwatch-logs` in `e2e-aws`, at the version `packages/admin-installer` already uses.
- Choice: the SDK client, because the harness reads every other AWS state through SDK clients and the workspace already holds the package, so the lockfile gains no new package.
- Cost to reverse: low, one dependency.
- Tags: test-harness

### STA-398 · step 3 · 2026-12-15

- Question: How does a test catch a suite that stops using the expected-failure-aware check?
- Alternatives: the existing test of `stepFailedRun` alone; a shared `trackRunOutcome` helper with a child-run test of its decision and a source check of its callers; a child run of the whole journey.
- Choice: the helper with both tests, because the journey cannot reach its end without AWS, and the existing test does not cover a suite that stops calling the helper.
- Cost to reverse: low, one helper and one test file.
- Tags: test-harness

### STA-398 · step 3 · 2026-12-15

- Question: Which cloud tiers does step 7 run?
- Alternatives: tier 3 standard and the commands' own runs on `sktest`; the same plus a tier 3 extended run.
- Choice: no extended run, because no step changes the product's install, uninstall, delete-data, bootstrap or vault code (`skill-profiles/test-changes.md`, section "Tiers"), and the child-run test covers the teardown decision. Contingency C-4 names the trigger for an extended run.
- Cost to reverse: one extended run of about 50 minutes.
- Tags: cloud, test-harness

### STA-398 · step 4 · 2026-12-15

- Question: How does the child-run support read a suite's outcome?
- Alternatives: Vitest's JSON reporter, as the plan names it; the default reporter's output without colour, together with the exit status.
- Choice: the default reporter's output, because the scenario's outcome is the message that the cloud operator reads, and the JSON reporter keeps the suite's own console lines out of the report, which the teardown check needs.
- Cost to reverse: low, one reporter flag.
- Tags: test-harness

### STA-398 · step 4 · 2026-12-15

- Question: Which teardown does `teardownScript` pick for a `STARKEEP_AWS_TEARDOWN` value that names no mode, such as a typo?
- Alternatives: the whole stack, as the upgrade suite did; nothing, as the journey did.
- Choice: nothing, because a typo in a setting must never delete more than the operator asked for, and a kept stack costs only a teardown by hand.
- Cost to reverse: low, one condition.
- Tags: test-harness

### STA-398 · step 5 · 2026-12-15

- Question: How does the release 1 preparation keep from rewriting a later bootstrap stack whose saved configuration was lost (review 1, R2)?
- Alternatives: refuse when a bootstrap stack exists and the saved configuration names no gateway, as the review recommends; refuse when the bootstrap stack reports a `BootstrapVersion` output, which release 1's template never writes (`git grep BootstrapVersion 391985a6 -- packages/aws-bootstrap/src` finds nothing); probe for a later cloud data server.
- Choice: refuse on a reported version, because it names the later stack itself. The review's rule would also refuse release 1's own bootstrap stack after a preparation that stopped before the cloud data server saved its gateway, and after an `apps` teardown, which strips `apiGatewayUrl` from the saved configuration (`scripts/teardown-cloud-data-server.sh`, step 9), so a rerun would need a full teardown. A later stack whose bootstrap an upgrade moved to version 1 reports its version too, so it refuses as well.
- Cost to reverse: low, one condition.
- Tags: cloud, test-harness

### STA-398 · step 5 · 2026-12-15

- Question: Where does the teardown setting for a value that names no setting get decided (review 1, R1)?
- Alternatives: parse `STARKEEP_AWS_TEARDOWN` once in `env.ts` and read an unknown value as `none` with a warning, as the review recommends; explicit maps at each site; narrower decision wording.
- Choice: the review's recommendation, through `parseTeardownSetting` in `e2e-aws/src/teardown-setting.ts`, which `env.ts` calls, so `TEARDOWN` holds a checked value for every suite and command. An empty value counts as unset (`all`).
- Cost to reverse: low, one function.
- Tags: cloud, test-harness

### STA-398 · step 6 · 2026-12-15

- Question: What does the release 1 preparation do with a bootstrap stack whose create failed half way, now that it reads the stack's version before release 1's bootstrap (review 2, R8)?
- Alternatives: read the version alone, so such a stack, which has no outputs, goes on to release 1's `ensureBootstrapStack`, which names the state and the teardown preview; read the stack's state as well, and refuse with the preparation's own teardown preview; keep `readBootstrapStack`, which throws "is missing output UserPoolId" without advice.
- Choice: the version alone (`readBootstrapVersion` in `e2e-aws/src/bootstrap-stack.ts`), because release 1's own refusal of a failed stack already gives the advice, as the plan's corner condition 16 states, and the preparation keeps one extra read.
- Cost to reverse: low, one read.
- Tags: cloud, test-harness

### STA-398 · step 7 · 2026-12-16

- Question: Does the change need a tier-3 extended run, or a custom-domain run, beyond the seven cloud runs of the plan?
- Alternatives: run tier 3 extended from a torn-down `sktest` after run 7; run neither, because runs 1 to 7 and the unit tier cover each trigger the change matches.
- Choice: run neither. The extended trigger names install, uninstall, delete-data, bootstrap and vault code. The change wraps the journey's uninstall in a log read, which run 1 ran three times, and adds a refusal to the vault suite, which run 1 ran on a disposable stack. Run 1 made the cold install, and runs 4 and 7 ran the bootstrap teardown script. The one path that only an extended run reaches live is the journey's own teardown under `STARKEEP_AWS_TEARDOWN=all` after the expected failure of APP-LIFE-170. `e2e-aws/src/run-outcome.unit.test.ts` drives that decision through a real child Vitest run under the journey's config, and the call to `runTeardownScript` is unchanged. The custom-domain trigger names cloud domain code, which the change does not touch, and `e2e-aws-custom-domain/src/custom-domain-refusal.unit.test.ts` covers the suite's refusal.
- Cost to reverse: one extended run of about an hour on `sktest`.
- Tags: cloud, test-harness, tiers

### STA-398 · step 8 · 2026-12-16

- Question: Does the shipper's commit 673c2da0 need a review before the merge gate?
- Alternatives: order a fourth review of the commit; exempt it, because it adds only run-log rows, a decision entry and state lines, and changes no code, test or scenario text.
- Choice: exempt it by the bullet "Log every decision to skip a review, with the reason" of section "Reviews: judgment over ritual": the commit records the step-7 results, and the three reviews cover every code commit.
- Cost to reverse: one short review of a records-only commit.
- Tags: review, merge-gate
- Review exemption: 673c2da0f632 — records only: run-log rows, a step-7 decision entry and state lines; no code, test or scenario text changes.

### STA-398 · step 7 · 2026-12-16

- Question: Which timeout bounds a test that starts suite child runs, now that hosted CI run 49727355937 timed the custom-domain refusal test out at Vitest's default 5 s?
- Alternatives: a `testTimeout` in `e2e-aws-custom-domain/vitest.unit.config.ts`, which would loosen every unit test of the package; keep the 30-minute timeout that the `e2e-aws` unit run inherits from the journey's config; one per-test timeout, exported from `e2e-aws/src/suite-child-run.ts`, that each test which starts child runs passes.
- Choice: the per-test timeout `SUITE_CHILD_TEST_TIMEOUT_MS`, which is the child limit of 120 s plus 30 s. The children of one test end in about 5 s on the CI runner (the e2e-aws file took 14 s for 3 tests in that run), so the bound leaves a slow runner room. The child limit stops a hung child first, and the test then fails on the child's exit code with its output. Other unit tests keep their own timeouts.
- Cost to reverse: low, one constant.
- Tags: test-harness, ci

### STA-398 · step 8 · 2026-12-16 — CI timeout fix

- Question: Does the timeout fix 4ae8987c need a review before the merge gate?
- Alternatives: order a review of the commit; exempt it as a small fix outside the review chain.
- Choice: exempt it by the bullet "A small fix outside the review chain closes without another review when its tests failed before the fix and the full tier passes after it" of section "Reviews: judgment over ritual": the custom-domain refusal test failed in hosted run 49727355937 at the 5 s default, the fix only passes a timeout to the four tests that start suite child runs, and the hosted run on the new head must pass before the ready mark.
- Cost to reverse: one short review.
- Tags: review, merge-gate, ci
- Review exemption: 4ae8987c3444 — test timeout only; failed in hosted run 49727355937, the full unit tier passes after the fix.

### STA-398 · step 7 · 2026-12-19 — rebase onto STA-424

- Question: Does the rebase of the branch from 291d78f6 onto origin/main a346893d (STA-409 and STA-424) need a new review?
- Alternatives: order a review of the rebased branch; let the coordinator exempt the rebase from the range-diff evidence below.
- Choice: no new review proposed. `git rebase origin/main` replayed all 31 commits without a conflict stop: the scenario-marks merge driver merged `scenarios/run-log.md` and `scenarios/test-states.json`, and git merged `e2e-aws/src/journey.ts`, `e2e-aws-custom-domain/src/custom-domain.test.ts`, `scenarios/cloud-setup.md` and `pnpm-lock.yaml` by text. `git range-diff origin/main 291d78f6 HEAD` lists 27 commits as unchanged and 4 as changed: 7dfc79e2 → cb698c3f, b5a2cf48 → a2724d35, 7950dd1d → adb928c7 and d53f2e9d → 311c2286. Each of the four patches changed only in the context lines of `scenarios/run-log.md` and `scenarios/test-states.json`, where main's new rows and states now sit beside the branch's. No patch to code, tests or scenario text changed.
- Cost to reverse: one review of the merged `journey.ts` and `custom-domain.test.ts`.
- Tags: rebase, review
- Pre-rebase head: 291d78f6

### STA-398 · step 7 · 2026-12-19 — tier 3 after the rebase

- Question: Which cloud tier covers the rebased head, now that STA-424 changed the journey's file-response steps in `e2e-aws/src/journey.ts`, STA-409 changed the bootstrap's edge functions and teardown, and the branch changes the harness that runs both?
- Alternatives: tier 3 standard from the torn-down `sktest`, which leaves the stack up; tier 3 extended from the torn-down `sktest`, which adds the journey's own teardown under `STARKEEP_AWS_TEARDOWN=all`; a filtered run of the branch's steps only.
- Choice: tier 3 extended. `sktest` held no stack (its bootstrap stack reads DELETE_COMPLETE at 2026-12-19 03:34 UTC, and the teardown dry run found nothing to delete), so both full runs start cold, and the extended run adds only the teardown. The teardown runs the branch's expected-failure-aware teardown decision live for the first time, after the step-7 decision of 2026-12-16 left that path to a unit test, and it runs STA-409's teardown change under the branch's harness. A green run leaves no stack in the account. The custom-domain tier stays out, because neither the branch nor the rebase changes cloud domain code, and the merged `custom-domain.test.ts` reaches the unit tier through `custom-domain-refusal.unit.test.ts`.
- Cost to reverse: one standard run on `sktest`, which would leave the stack up for the next run.
- Tags: cloud, tiers, rebase

### STA-398 · step 8 · 2026-12-19 — Review exemptions after the rebase onto STA-424

- Question: Does the rebase of 2026-12-19 onto a346893d need a fresh review, given that it rewrote every reviewed commit?
- Alternatives: order a review of the rebased branch; exempt the rebased review and the commits after it by section "Reviews: judgment over ritual" of the coordinator skill.
- Choice: exempt them. The reviewed head 3f6c5293e became 435d4d43 with the same stable patch ID (99b863717832), and the range-diff changes only the context of `scenarios/run-log.md` and `scenarios/test-states.json` (decision "rebase onto STA-424" above). a598bf84 and 62459d6d carry the same patch IDs as the exempted 4ae8987c and 673c2da0. 4b7b026c and 2a09bb4e hold run records, result marks, test states, decision entries and state only.
- Cost to reverse: low, one short review.
- Tags: process, review

- Review exemption: 60cbad8d5d45 — review 3 rebased onto a346893d; the reviewed head's patch is unchanged (stable patch ID 99b863717832 before and after)
- Review exemption: a598bf849669 — the rebased 4ae8987c, same stable patch ID; test timeout only, exempted before the rebase
- Review exemption: 62459d6debee — the rebased 673c2da0, same stable patch ID; records only
- Review exemption: 4b7b026c2090 — run records, result marks, test states and decision entries only; no code, test or scenario text changed; first bullet
- Review exemption: 2a09bb4e0505 — run records, a result mark, test states and state only; first bullet
