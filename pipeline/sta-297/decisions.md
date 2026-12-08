# STA-297 and STA-299: decisions

### STA-297 · step 5 · 2026-12-07

- Question: How should the retrying own-address store recover from a session open that failed on a dropped connection?
- Alternatives: drop the session only when the open fails, and keep it on a transient error from a store call; drop the session on every failure.
- Choice: drop the session only when the open fails, because a failed open's promise can never succeed, while a session whose store call met a socket error stays good, and keeping it saves two AssumeRole calls per retry.
- Cost to reverse: low, one `catch` in `retrying` in `packages/admin-installer/src/own-address-access.ts`.
- Tags: iam, retry

### STA-297 · step 5 · 2026-12-07

- Question: How many attempts should each AssumeRole hop get when the retrying store opens an install-infra session?
- Alternatives: the role chain's default of 30 attempts per hop, inside the store's 24-attempt retry; one attempt per hop, with the store's retry alone covering propagation.
- Choice: one attempt per hop, because Manager and install-infra exist since bootstrap, `RoleChainOptions.assumeAttempts` in `packages/admin-installer/src/session.ts` prescribes one attempt for that case, and the nested retry turned a real trust defect into a wait of well over an hour. The store's retry still waits about 3.5 minutes on a denied assume, which covers a trust policy that has not propagated.
- Cost to reverse: low, one option in `installInfraOwnAddressStore`.
- Tags: iam, retry

### STA-297 · step 6 · 2026-12-07

- Question: Should the second review fix the local installer's copy of the STA-299 ledger hole on this branch?
- Alternatives: clear the local uninstall ledger at the start of `installLocal` here, with a new local scenario and test; hand the defect to the owner for a ticket.
- Choice: hand it to the owner, because the defect sits in a different installer, needs a new local scenario, and is not the cloud tier-3 blocker this fast track exists to clear.
- Cost to reverse: low, one ledger clear in `installLocal` in `packages/admin-installer/src/local/installer.ts` and a local twin of APP-LIFE-159.
- Tags: ledger, scope

### STA-297 · step 6 · 2026-12-07

- Question: Does the branch need a third review after Reviewer B's commits?
- Alternatives: no third review; Reviewer C on commits 21381dd7, 016ade47 and c13a93e4.
- Choice: no third review, because Reviewer B's commits 21381dd7, 016ade47 and c13a93e4 add tests, a run-log line and a decision entry only, with no logic change. The coordinator decided.
- Cost to reverse: low, one review of three small commits.
- Tags: review, process

### STA-305 · step 1 · 2026-12-08

- Question: Where does the STA-305 fix land?
- Alternatives: on #272's branch `fix/sta-297-sta-299-site-uninstall`; a separate PR from `main`, with one more PR and one more tier-3 cycle.
- Choice: on #272's branch, because #272 cannot pass tier 3 without the fix, and the combined PR needs one tier-3 run. The coordinator decided.
- Cost to reverse: low, move the STA-305 commits to their own branch.
- Tags: process, scope

### STA-305 · step 3 · 2026-12-08

- Question: How does the broker recover from a cached app session that the database refuses as an invalid or expired token?
- Alternatives: drop the cache entry, assume the role again and retry the connect once, on the token signature only; key the cache on the role's principal id; check each cached session with `sts:GetCallerIdentity`; shorten the cache lifetime; retry the whole request.
- Choice: drop the entry and retry the connect once, because the fix costs nothing on the common path, needs no new grant, and repeats no write. The other options add an IAM or STS call per request, still fail for a shorter window, or repeat writes. Section "STA-305" of `pipeline/sta-297/fast-track.md` gives each reason.
- Cost to reverse: low, `renewAppCreds` and one branch in `AppDsqlClientFactory` in `packages/admin-installer/builtin-apps/cloud-data-server/src/api-handler.ts`.
- Tags: iam, retry, cache

### STA-305 · step 3 · 2026-12-08

- Question: Should the STA-305 change also fix the HMAC secret cache, which outlives a reinstall the same way?
- Alternatives: refetch the secret once after a failed signature, on this branch; file a ticket.
- Choice: file STA-306, because a refetch on a failed signature lets any unsigned caller drive an SSM read per request, so the fix needs its own design, and the secret cache does not block tier 3, which sets its lifetime low.
- Cost to reverse: low, the fix lands under STA-306.
- Tags: cache, scope

### STA-305 · step 5 · 2026-12-08

- Question: Can a unit test cover the S3 credential provider's part of R7, which the plan left to review and tier 3?
- Alternatives: leave it to tier 3; add a test seam that exposes `AppDsqlClientFactory` and `makeStorage`; let the stand-in `pg` client of `app-session-renewal.test.ts` answer a data route's statements from `FakeDsql`.
- Choice: the stand-in `pg` client answers from `FakeDsql`, so a record registration runs through the real client factory and the real `makeStorage`, with no new production seam. The test fails when `makeStorage` copies the credentials. Reviewer A decided (commit 9e0171a2).
- Cost to reverse: low, one test in `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/app-session-renewal.test.ts`.
- Tags: test, review

### STA-305 · step 6 · 2026-12-08

- Question: Does the branch need a second review after Reviewer A's commits?
- Alternatives: no second review; Reviewer B on d6c24d21..612522ec.
- Choice: no second review, because Reviewer A's commits 9e0171a2, 6f8207bf, e680e5c1 and 612522ec add tests, a decision entry, state and marks only, with no logic change, and Reviewer A found no defect in the fix logic. The coordinator decided.
- Cost to reverse: low, one review of four small commits.
- Tags: review, process

### STA-307 · step 1 · 2026-12-08

- Question: Where do the STA-307 and STA-308 fixes land?
- Alternatives: on #272's branch `fix/sta-297-sta-299-site-uninstall`, as STA-305 did; separate PRs from `main`, with more PRs and more tier-3 cycles on the same journey step.
- Choice: on #272's branch, because #272's tier 3 cannot pass without them. The coordinator decided.
- Cost to reverse: low, move the commits.
- Tags: process, scope

### STA-307 · step 3 · 2026-12-08

- Question: How does an installer call on a recreated app role recover from a session that S3 keeps refusing?
- Alternatives: a shared `retryingSession` that assumes a new session after each refusal, with one attempt per hop inside the retry; wait longer on the same session; a fixed wait after the role's creation; a copy of the own-address store's loop in `s3.ts`.
- Choice: the shared `retryingSession`, because the refused session stayed refused for 274 s, no fixed wait is known to suffice, and one helper keeps the own-address store and the S3 calls on one rule. Section "STA-307" of `pipeline/sta-297/fast-track.md` gives each reason.
- Cost to reverse: low, `retryingSession` in `packages/admin-installer/src/retry-on-access-denied.ts` and the openers in `s3.ts`.
- Tags: iam, retry

### STA-307 · step 3 · 2026-12-08

- Question: Should the broker's session renewal retry an AssumeRole that STS denies, as at 10:13:08 on `sktest95`?
- Alternatives: retry the renewal on the connect loop's bounded backoff (about 12 s), for an STS AccessDenied only; leave the request to fail and let later requests renew.
- Choice: retry on the bounded backoff, because the denial is the propagation case the loop already bounds for DSQL (CLOUD-RUN-024), the change reuses the loop's wait, and a request a reinstall made fail needlessly serves no app.
- Cost to reverse: low, one block at the top of `createPgClient`'s loop in `packages/admin-installer/builtin-apps/cloud-data-server/src/api-handler.ts`.
- Tags: iam, retry

### STA-307 · step 3 · 2026-12-08

- Question: Should this branch fix the cloud data server install, which hands one session of its recreated role to Pulumi?
- Alternatives: fix it here; file a ticket.
- Choice: file STA-310, because the single-call helper does not cover a session handed to Pulumi, no run has shown the failure, and the install is not on the tier-3 step this branch must clear.
- Cost to reverse: low, the fix lands under STA-310.
- Tags: iam, scope

### STA-308 · step 3 · 2026-12-08

- Question: Which timeouts bound the installer's DSQL connections?
- Alternatives: a 30 s connect timeout and a 6-minute statement timeout on every `createDsqlPool`; a server-side `statement_timeout`; one deadline per installer operation; timeouts in `makeDb` only.
- Choice: 30 s and 6 minutes on every pool, because a connect takes seconds at most, DSQL ends any transaction after five minutes, both errors already take the existing retries, and the registry and schema init hang the same way. The operator's `installerPool` opens through the same pool.
- Cost to reverse: low, two constants in `packages/admin-installer/src/dsql-pool.ts`.
- Tags: data, retry

### STA-308 · step 5 · 2026-12-08

- Question: How long may `makeDb`'s connect probe `SELECT 1` wait for its answer?
- Alternatives: the connect timeout (30 s), through a per-query `query_timeout`; the pool's six-minute statement limit, as step 4 left it.
- Choice: the connect timeout, because the probe checks the connect, DSQL answers it in milliseconds, and a server that stops answering after the handshake otherwise holds each of the 30 attempts for six minutes. Reviewer A decided (commit d56e2032).
- Cost to reverse: low, one query config in `packages/admin-installer/src/dsql-ddl.ts`.
- Tags: data, retry

### STA-307 · step 5 · 2026-12-08

- Question: Should the broker share `isAssumeRoleDenied` with the installer's `isPropagationError` through one module?
- Alternatives: keep the two copies with keep-in-step notes; import one module into the broker's esbuild bundle by relative path; move the predicate into a workspace package both depend on.
- Choice: keep the copies, because the predicate is two lines, the repository already keeps `isRetryableDsqlConflict` and the app-ID patterns as noted copies across the same artifact boundary, and a shared module would add a cross-package dependency for one function. Reviewer A decided.
- Cost to reverse: low, one shared function and two imports.
- Tags: iam, retry

### STA-308 · step 6 · 2026-12-08

- Question: Should `makeDb`'s 30-attempt connect retry inside the DDL's 5-attempt transient retry collapse to one budget now, or go to a ticket (review 1, item 5)?
- Alternatives: collapse now, with every retry loop rethrowing at once an error that an inner loop gave up on; collapse by dropping the transient retry from `makeDb`, so the outer loop alone reconnects; file a ticket and keep the 97-minute bound.
- Choice: collapse now with the give-up rule, because it removes only replays of an exhausted budget. `makeDb` keeps its socket-error protection during an IAM propagation wait, which the second alternative cuts to the outer loop's 12 s, and a cluster that never answers fails after about 20 minutes, under tier 3's 30-minute test timeout. Reviewer B decided (commit 3fbc40fe).
- Cost to reverse: low, one `WeakSet` and two checks in `retryWhile` in `packages/admin-installer/src/retry-on-access-denied.ts`.
- Tags: data, retry

### STA-307 · step 6 · 2026-12-08

- Question: Would tier 3's log show a fresh-role write that fails because S3 accepts a new key only after it ages (review 1, item 4)?
- Alternatives: add the error code to each retry line and a line for each dropped session; leave the log as it was, which named every refusal "AccessDenied" and did not show the new sessions.
- Choice: add the logging, with no change to the retry, because the run must tell an `InvalidAccessKeyId` on each new session apart from a slow policy. Tier 3 decides the behaviour. Reviewer B decided (commit 39b45677).
- Cost to reverse: low, three log lines in `packages/admin-installer/src/retry-on-access-denied.ts`.
- Tags: iam, retry

### STA-297 · step 8 · 2026-12-08 14:54 — no extended rerun after the rebase onto #270

- Question: Does #272 need tier 3 extended again after its rebase onto main 8e237295 (core #270)?
- Alternatives: rerun tier 3 extended from a torn-down stack (about 90 minutes plus a teardown); accept the standard rerun.
- Choice: Accept tier 3 standard on the rebased head (176879d2, 97/0/0 on sktest95) together with the extended runs before the rebase (73f5ed6f: cold 77/1/5 on STA-312 only, then 93/0/0 with teardown), because the rebase brought in only #270's test-harness change (failure record and cleanup of a failed row-ahead step) and no product code, and the rebase met no code conflicts. Decided by the coordinator.
- Cost to reverse: one extended run.
