Reviewed head: 338c615d48c1c380ad057c200bcf27c739581a82

# STA-353 review 3 (Reviewer C, rev-c-353)

Reviewer C reviewed the four commits after 427f65f9: c6404547, e8404180, 70c3f484 and 338c615d, against `review-2.md` and the owner's answer to A171, and followed them into the code they reach. The review used the `write-self-code-review` skill in autonomous mode with the pipeline checks. Commit 6fc09f77 holds only review 2's record.

## Problems found

1. The `[tier3] lambda-durations` line mixed inventory, lifecycle and restore invocations into the S3 path's durations, once 70c3f484 widened its window to the whole journey. An inventory ingestion can then set the S3 path's maximum and median for the concurrency model of A171.
2. The roles doc named only part of what the install policy of an app with id `cloud` or `cloud-data` may do to the broker and the authorizer, and left out the uninstall policy's read of the ticket key.
3. A computer still drains about 1.65 times as often as a computer without notices during an import whose files land about 20 seconds apart, because every held drain keeps its trailing drain.

## Checks

- Scenario checker: `pnpm check:scenarios` reads "2066 scenarios in 16 files; 0 errors". The review packet's newer copy of the checker reports three errors about `it.fails` comments in `sync-over-wire.test.ts`, `failure-record.unit.test.ts` and `vitest-marker-reporter.mjs`. The branch changes none of those files, so the errors come from the checker's version and not from this change.
- Decision log. The entry "The duration line reads the broker's log group from the journey's start" explains the deviation of 70c3f484 from the uploads-only window. The entry settles a test-tooling choice and meets no condition of section "Owner questions" of the `development-process` skill. The owner's A171 text says the run logs durations "from a handful of uploads"; the whole journey adds data and changes no behaviour that a member sees.
- User-visible strings: the four commits add none. The log lines and the roles doc reach operators and agents only.
- Invariants: the repository has no `<system constraints>` document. The roles doc's IAM statements were checked against the code (section "Brief points").

## Brief points

- The bytes-drain burst rule of e8404180, traced in `BytesDrainScheduler` and measured with a throwaway fake-timer probe over 600 seconds. A computer without notices exchanges 20 times in that span. With notices, a fast import (a notice every 5 seconds) drains 22 times; a slow import with a notice every 10 seconds drains 22 times; every 20 seconds, 33 times; every 31 seconds, 28 times; every 40 seconds, 30 times. The rule therefore keeps its recorded bound of about two drains per 30 seconds, and finding 3 names the remaining excess.
- A single upload after a quiet hour. `lastStartMs` lies an hour back, no timer is pending and no drain runs, so the notice drains at once with `gapMs` reset to 0, and the trailing drain follows 7 seconds after that drain ends. The test "drains at once again on the first notice after a quiet spell" covers the path.
- R12 to R14. The scheduler acts only on bytes notices of a working connection. Reconnects, their catch-up exchanges (R12), the 30-second timer of a device without a connection (R13) and the reconnect backoff (R14) do not pass through it, so e8404180 leaves them unchanged.
- SYNC-423. Each held drain starts at most 30 seconds after the previous drain's start, the trailing drain's included, and the last notice of a burst is always followed by a drain more than 5 seconds after it: a held drain, or the trailing drain that follows every drain without a held one pending. The test "drains after the last notice of a burst, so no file waits for another notice" asserts that bound. A notice during the trailing drain now schedules a held drain instead of a second drain at once (test "starts no second drain at once for a notice that arrives while the trailing drain runs").
- The journey's start precedes the install. `defineNoticeSteps` calls `it` and therefore runs while Vitest collects `journey.test.ts`, inside `defineCloudJourney`'s `describe` body. The steps "bootstrap stack: create if missing" and "installs cloud-data-server via the real CLI" run as `it` steps after collection, and `vitest.config.ts` sets no global setup. `journeyStartedAt` therefore precedes the install.
- A model's reading of the line. The warm durations of both kinds appear on every run that passes the step, because the step asserts both kinds in the uploads' window. Cold and init figures per kind depend on whether a cold start served that kind during the journey; the line's counts show how many did. The init duration measures the same module load for both kinds. Before this review's fix, the S3 kind also held the unqualified S3 invocations (finding 1).
- Reasons the step can fail apart from the change. The step still asserts only on the uploads' window, and the journey read adds one more `FilterLogEvents` read over a longer span to the polling loop's reads, none of which catches an error. No run has shown throttling or a slow read, so this review raises no finding; the 300-second timeout leaves about two minutes for the journey read after the longest polling.
- The roles doc sentence of 338c615d, checked against `buildTempInstallInfraPolicy`, `buildTempUninstallInfraPolicy`, `appExecStatements`, `installInfraBoundaryStatements` and `permissions-boundary.ts`. The runtime path is accurate: `AppInvokeOwnLambdas` grants `lambda:InvokeFunction` on `<prefix>-app-<appId>-*`, and the per-app boundary admits it on `<prefix>-app-*`. Only the broker and the authorizer carry `STARKEEP_PUSH_TICKET_KEY` (`pushEnv` spreads into the `api` function, and the authorizer sets the key itself). The install-time part was incomplete (finding 2, fixed).

## Reachability

The pass follows `docs/reachability-review-requirement.md`. Review 2's table holds. The fix of finding 2 adds two rows that the code already had and the doc had not named.

| Capability                                                                | Where it lives                                                                                               | Least-authenticated reachable caller                                                                       |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Changes the broker's or the authorizer's configuration or resource policy | `buildTempInstallInfraPolicy`, `UpdateFunctionConfiguration` and `AddPermission` on `<prefix>-app-<appId>-*` | the install-infra role during the install of a third-party app with id `cloud` or `cloud-data` (STA-428)   |
| Reads the ticket key at uninstall                                         | `buildTempUninstallInfraPolicy`, `GetFunctionConfiguration` on `<prefix>-app-<appId>-*`                      | the install-infra role during the uninstall of a third-party app with id `cloud` or `cloud-data` (STA-428) |

## Question 1: problems and framing

No concerns. The four commits answer review 2's findings 3, 1 and 2, 4 and 5 in that order.

## Question 2: functional solution

- Finding 3 (question, design). In `BytesDrainScheduler.run`, every drain that no held drain follows schedules a trailing drain. The trailing drain fetches the files whose notices the cloud held back in the 5 seconds after a notice. A held drain that starts more than 5 seconds after the last notice already fetches those files, so its trailing drain fetches nothing new. During an import with a notice every 20 seconds, each held drain keeps its trailing drain, and the computer drains 33 times in 10 minutes against 20 without notices. A fix records the time of the last notice in `onBytesNotice`, also while a drain runs, and skips the trailing drain when the drain started more than the trailing wait after that notice. The fix changes decision "A burst of bytes notices drains 10, 20 and then 30 seconds apart" and depends on the cloud's 5-second throttle, so this review hands it on.

## Question 3: design and correctness

- Finding 1 (defect, fixed). `invocationDurations` paired every `s3-availability` line with its REPORT line. The S3 notification config (`buildCloudDataServerProgram`) sends lifecycle transitions, restores and the daily inventory manifest to the function itself, and the standard tier-3 run keeps its stack up, so a journey-long window can hold such an invocation. The new test "times only the landed objects' S3 invocations, not an inventory or archive event's" failed on the reviewed head with a warm count of 2 and a median of 4,520 ms instead of 1 and 40 ms.
- Finding 2 (defect, fixed). See section "Fixed".
- c6404547 by code reading: `invokedFunctionArn.split(":")[7]` is the qualifier of `arn:aws:lambda:<region>:<account>:function:<name>:<qualifier>`, or undefined and then null. The test asserts both forms. No concern.

## Question 4: test coverage

No further concerns. The tests of the four commits assert timings, counts and the line's whole shape. The 20-second pace of finding 3 has no test, because the current behaviour matches its recorded decision.

## Question 5: simplicity

No concerns. The fix of finding 1 moves the qualifier parse into one helper that both functions use.

## Question 6: scenarios

No checker error. SYNC-423 cites both new scheduler tests. No scenario states the duration line or the roles doc, which members cannot observe.

## Findings

1. The duration line's S3 durations took in inventory, lifecycle and restore invocations over the journey-long window, so the concurrency model of A171 could read an inventory ingestion as the upload path's duration. [fixed]
2. The roles doc omitted that the install policy of an app with id `cloud` or `cloud-data` may change the broker's configuration and resource policy, and that its uninstall policy reads the ticket key. [fixed]
3. During an import with a notice about every 20 seconds, each computer drains about 1.65 times as often as without notices, because a held drain that starts after the cloud's throttle window keeps a trailing drain that fetches nothing new. [design]

## Fixed

- Finding 1, a6b4d01b. Options: count only the invocations through the alias `notices` as `s3-availability`; add a third kind for the unqualified S3 invocations; or keep the mix and leave the model to subtract it by `s3Via`. The first won: the model of A171 needs the landed-object path only, `s3Via` still counts every S3 invocation by alias, and the type of the line keeps its two kinds.
- Finding 2, b7c185c0. The sentence now names `UpdateFunctionConfiguration` and `AddPermission` beside the code and delete powers, and the uninstall policy's `GetFunctionConfiguration` and `DeleteFunction`. Options: extend the sentence; or move the install-time powers into a table. The sentence won, because the doc states the other paths as prose.

## Declined

None.

## For the user

These items go to the implementer as design findings.

1. Finding 3: decide whether a held drain that starts more than the trailing wait after the last notice skips its trailing drain, which brings a 20-second import pace from 33 to about 20 drains in 10 minutes, and update decision "A burst of bytes notices drains 10, 20 and then 30 seconds apart" with the choice.

## Tests run

- `pnpm exec vitest run --config vitest.unit.config.ts --maxWorkers=2 src/lambda-durations.unit.test.ts` in `e2e-aws` on 338c615d with the new test: 1 failed, 5 passed. After the fix (a6b4d01b): 6 passed.
- `tsc --noEmit -p .` in `e2e-aws` on a6b4d01b: no errors. Prettier wrote both changed files.
- `pnpm exec vitest run --project unit --maxWorkers=2 __tests__/bytes-drain-scheduler.test.ts` in `apps/local-data-server` on 338c615d: 8 passed.
- A throwaway probe of `BytesDrainScheduler` with fake timers, not committed, on 338c615d: the drain counts of section "Brief points".
- `pnpm check:scenarios` on b7c185c0: 2066 scenarios in 16 files; 0 errors.
- No tier-3 run: this review holds no cloud lock.
