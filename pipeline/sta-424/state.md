# STA-424 File responses run no script

- ID: STA-424
- Short name: File responses run no script
- Operator: amkoller
- Ticket: STA-424, STA-181
- Size: tiny (fast track: one combined document for steps 1 to 3)
- Order: 1 (security; merges before STA-353)
- Step: 5 done
- Next: the implementer handles design finding 4 of `review-1.md` (a decision entry for the early step 6, and the three stale places in `fast-track.md`), then 6 Second and third reviews. The branch is not pushed yet: the permission system refused the push that the coordinator relayed after F180, so the coordinator or the operator pushes it. Tier 3 waits for step 7 of the pipeline, with a cloud lock and a deploy of this branch to `sktest`; the journey's Part B step now logs whether a CloudFront 304 carries `content-type` (C3 of `fast-track.md`), and the shipper records the result in section "Assumptions". The shipper opens the PR at step 7 only once it is ready to merge and the local CI checks pass (F180)
- Blocked by: —
- PR: —
- IDs: 440…449, F180…189, A180…189, Q146…150
- Updated: 2026-12-18 21:13

## Request

The owner, 2026-12-18, relayed an external security report and then said (verbatim): "Let's investigate first, and then if action is called for, file a ticket and implement the fix". The investigation confirmed the report, so the coordinator filed STA-424.

## Ticket

STA-424 and the investigation's findings (`~/projects/starkeep/2026-12-18-common-data-stored-html-findings.md`, outside any repository) hold the report and its evidence. This public repository carries only what the fix needs. STA-181 (DRIVE-036) covers Drive's part and joins this fast track.
