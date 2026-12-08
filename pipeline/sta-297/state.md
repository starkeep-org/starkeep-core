# STA-297, STA-299 and STA-305: site uninstall defects and the broker's stale app session

- ID: STA-297
- Tickets: STA-297, STA-299, STA-305
- Size: tiny (fast track, steps 1 to 4)
- Step: 5 done for STA-305 (review 1); draft PR #272 open
- Next: the coordinator weighs a second review of review 1's test-only commits, then tier 3 standard on sktest95
- Blocked by: —
- PR: #272 (draft)
- IDs: CLOUD-RUN-100
- Updated: 2026-12-08

## STA-305 notes

- Plan: section "STA-305" of `pipeline/sta-297/fast-track.md`. Decisions: three STA-305 entries in `pipeline/sta-297/decisions.md`, the coordinator's included.
- Commits: f21aa26e (plan, decisions, scenario), 2a039c8a (fix and tests), 1a6ed53e (marks), 43d253e1 (scenario moved from 097 to CLOUD-RUN-100, above STA-148's reserved range), 5aad85e4 (marks). Review 1: 9e0171a2 and 6f8207bf (tests only), then the unit marks.
- Review 1: ~/projects/starkeep/2026-12-08-sta-305-review-1.md, three questions for the implementer in section "For the user".
- Filed: STA-306 for the HMAC secret cache, which outlives a reinstall the same way.
- Tier 3 decides "cli-delete-app-data deletes probe's kept data, and only after an uninstall" with the test's wait unchanged.
