# STA-297, STA-299 and STA-305: site uninstall defects and the broker's stale app session

- ID: STA-297
- Tickets: STA-297, STA-299, STA-305
- Size: tiny (fast track, steps 1 to 4)
- Step: 4 done for STA-305; draft PR #272 open
- Next: Reviewer A of the STA-305 commits, then tier 3 standard on sktest95
- Blocked by: —
- PR: #272 (draft)
- IDs: CLOUD-RUN-100
- Updated: 2026-12-08

## STA-305 notes

- Plan: section "STA-305" of `pipeline/sta-297/fast-track.md`. Decisions: three STA-305 entries in `pipeline/sta-297/decisions.md`, the coordinator's included.
- Commits: f21aa26e (plan, decisions, scenario), 2a039c8a (fix and tests), 1a6ed53e (marks), 43d253e1 (scenario moved from 097 to CLOUD-RUN-100, above STA-148's reserved range), 5aad85e4 (marks).
- Filed: STA-306 for the HMAC secret cache, which outlives a reinstall the same way.
- Tier 3 decides "cli-delete-app-data deletes probe's kept data, and only after an uninstall" with the test's wait unchanged.
