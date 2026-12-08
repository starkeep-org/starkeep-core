# STA-297, STA-299 and STA-305: site uninstall defects and the broker's stale app session

- ID: STA-297
- Tickets: STA-297, STA-299, STA-305, STA-307, STA-308
- Size: tiny (fast track, steps 1 to 4)
- Step: 7 tier 3 standard and extended done (extended: 77/1/5 cold on `sktest` at 67a8d952, then 93/0/0 with teardown at 73f5ed6f); draft PR #272 open
- Next: merge gate (coordinator)
- Blocked by: none
- PR: #272 (draft)
- IDs: CLOUD-RUN-100, APP-LIFE-318, APP-LIFE-319
- Updated: 2026-12-08

## STA-305 notes

- Plan: section "STA-305" of `pipeline/sta-297/fast-track.md`. Decisions: three STA-305 entries in `pipeline/sta-297/decisions.md`, the coordinator's included.
- Commits: f21aa26e (plan, decisions, scenario), 2a039c8a (fix and tests), 1a6ed53e (marks), 43d253e1 (scenario moved from 097 to CLOUD-RUN-100, above STA-148's reserved range), 5aad85e4 (marks). Review 1: 9e0171a2 and 6f8207bf (tests only), then the unit marks.
- Review 1: ~/projects/starkeep/2026-12-08-sta-305-review-1.md, three questions for the implementer in section "For the user".
- Filed: STA-306 for the HMAC secret cache, which outlives a reinstall the same way.
- Tier 3 decides "cli-delete-app-data deletes probe's kept data, and only after an uninstall" with the test's wait unchanged.

## Step 7 notes (2026-12-08)

- Tier 3 standard on `sktest95` ran twice: 07da43de and 10fffb68, both 82/1/0, both failing "cli-delete-app-data deletes probe's kept data, and only after an uninstall" before the step's reinstall query.
- Run 1 failed in the kept-data deletion: every S3 call under the recreated probe role answered `InvalidAccessKeyId` for 274 s (STA-307).
- Run 2 hung in the step's uninstall on a DSQL connect that never resolved, until the 30-minute test timeout (STA-308). The uninstall stopped after the compute stack's destroy.
- The broker's renewal fired in both runs' kept-data reinstall step (CloudWatch, `sktest95-app-cloud-data-server-api`): at 10:13:08 the second assume was denied for one request, and at 10:43:16 the renewed connect succeeded on attempt 2.
- SITES-012's tier-3 steps and the STA-297 own-address retry passed in both runs.

## STA-307 and STA-308 notes (2026-12-08)

- Plan: sections "STA-307" and "STA-308" of `pipeline/sta-297/fast-track.md`, including the broker's denied renewal in subsection "The broker's denied renewal". Decisions: the coordinator's landing entry and four step-3 entries in `pipeline/sta-297/decisions.md`.
- Commits: 24333beb (plan, decisions, scenarios, doc), e90ff746 (STA-307 fix and tests, the broker's bounded renewal), 74fc234b (STA-308 fix and tests), then the unit marks.
- Filed: STA-310 for the cloud data server install, which hands one session of its recreated role to Pulumi.
- Tier 3 standard on `sktest95` decides "cli-delete-app-data deletes probe's kept data, and only after an uninstall". The stack is up with probe part-way uninstalled (compute destroyed, role and kept data remain), so the rerun resumes that uninstall.
- Reviewer A (step 5): commits 2d0cd337 and 1cc7d906 add tests only; d56e2032 bounds `makeDb`'s connect probe at 30 s. Unit tier on d56e2032: 5525/0/0.
- Reviewer B (step 6): 3fbc40fe (logic) makes a retry loop rethrow at once an error that an inner loop gave up on, so `makeDb`'s connect budget no longer runs five times (97 minutes down to about 20). 39b45677 (logging only) adds each refused attempt's error code and each dropped session to the retry log, for review 1's item 4. Filed: STA-311 for the kept-data deletion, which ignores `DeleteObjects` per-key errors.
- Reviewer C (step 6): 55e25f39 (scenario note) corrects APP-LIFE-319's bound: about 3 minutes at the uninstall's first ledger read, or within about 25 minutes during the schema step. 9045f350 (logging only) names a code-less timeout in the retry log. No logic changed. Unit tier on 9045f350: 5529/0/0.

## Step 7 notes, second shipper (2026-12-08)

- Tier 3 standard on `sktest` (not `sktest95`) ran once on 4a3a0687: 93/0/0. The stack came from core #270 with probe-site half-uninstalled, the STA-299 state; the first probe-site install succeeded over it.
- SITES-012's step "removing the web app alone takes the site down, and an install brings it back" passed, and "cli-delete-app-data deletes probe's kept data, and only after an uninstall" passed in 324 s.
- Both kept-data deletions retried the files deletion on `AccessDenied` (4 and 3 refusals, done in 18.3 s and 9.9 s). No attempt logged a dropped session, so each refusal came from the recreated role's assume and no S3 call refused a fresh session. No `InvalidAccessKeyId` appeared anywhere in the run.
- The broker's renewal did not fire: `/aws/lambda/sktest-app-cloud-data-server-api` holds no `[cds] dsql connect` line in the run's window, although the run deployed this branch's broker code. No DSQL connect or statement hit the new timeouts.
- The journey step "cli-delete-app-data deletes probe's kept data, and only after an uninstall" appears only in Coverage notes, not on a `# Test:` line, so its result changes no mark.

## Step 7 notes, extended shipper (2026-12-08)

- The previewed `teardown-bootstrap.sh` removed the warm `sktest` stack (Drive, the cloud data server, CloudFront, DSQL cluster efujjunra7jp2bnxtf7j3gccjm, the bootstrap stack, its buckets, SSM parameters, IAM roles and policies, and both Cognito pools). The dry run listed only `sktest` resources; it skipped the `sktest95` DSQL cluster and kept the `starkeep` pools, which the script checked at the end.
- Run 1 (cold) on 67a8d952: 77/1/5. The bootstrap and the cloud data server install passed from scratch. The cloud data server install ran on a role recreated about 10 minutes after the teardown deleted it, logged no retry, dropped session or `InvalidAccessKeyId`, and passed in 348 s, so STA-310 did not show.
- Run 1 failed "uninstalls the site-only app" 7.8 s into `cli-uninstall-app probe-site`: `AccessDenied` on `s3:ListBucket` of `sktest-artifacts-026090522855-us-west-2` in `delete_s3_artifacts`, which has no retry, while IAM propagated `temp-uninstall-infra-probe-site` (the policy grants the action). The defect is on main; filed STA-312, and SITES-012 names it. The four later steps were skipped.
- Run 2 (rerun on the warm red stack) on 73f5ed6f: 93/0/0, and the green run tore `sktest` down. Run 1 covers the cold install, and run 2 covers the whole lifecycle and the teardown.
- Both kept-data deletions in run 2 retried the files deletion on `AccessDenied` (3 refusals each, done in 9.8 s and 10.6 s). No attempt logged a dropped session for the files deletion, and neither run logged `InvalidAccessKeyId`. The own-address store dropped a refused session twice per run and succeeded on attempt 3.
- The broker's renewal did not fire in run 1: `/aws/lambda/sktest-app-cloud-data-server-api` held no `dsql connect` line from 17:55 UTC on. Run 2's green teardown deleted that log group before it could be read, so run 2 gives no renewal evidence.
