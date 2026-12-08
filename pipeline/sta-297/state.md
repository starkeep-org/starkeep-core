# STA-297, STA-299 and STA-305: site uninstall defects and the broker's stale app session

- ID: STA-297
- Tickets: STA-297, STA-299, STA-305
- Size: tiny (fast track, steps 1 to 4)
- Step: 7 blocked for STA-305 (tier 3 red twice in the deciding step on new defects); draft PR #272 open
- Next: fix STA-307 and STA-308 (on this branch or ahead of it), then tier 3 standard on sktest95 again
- Blocked by: STA-307, STA-308
- PR: #272 (draft)
- IDs: CLOUD-RUN-100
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
