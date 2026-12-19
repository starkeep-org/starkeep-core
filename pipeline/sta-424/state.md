# STA-424 File responses run no script

- ID: STA-424
- Short name: File responses run no script
- Operator: amkoller
- Ticket: STA-424, STA-181
- Size: tiny (fast track: one combined document for steps 1 to 3)
- Order: 1 (security; merges before STA-353)
- Step: 6 done
- Next: 7 Test tiers and PR. The coordinator pushes the local commits after fc689d4e. Tier 3 needs a cloud lock and a deploy of this branch to `sktest`; the journey's Part B step logs whether a CloudFront 304 carries `content-type` (C3 of `fast-track.md`), and the shipper records the result in section "Assumptions". The shipper opens the PR only once it is ready to merge and the local CI checks pass (F180). The owner answered F181 with option 1 on 2026-12-18, which the branch already builds
- Blocked by: —
- PR: —
- IDs: 440…449, F180…189, A180…189, Q146…150
- Updated: 2026-12-18 21:23

## Request

The owner, 2026-12-18, relayed an external security report and then said (verbatim): "Let's investigate first, and then if action is called for, file a ticket and implement the fix". The investigation confirmed the report, so the coordinator filed STA-424.

## Ticket

STA-424 and the investigation's findings (`~/projects/starkeep/2026-12-18-common-data-stored-html-findings.md`, outside any repository) hold the report and its evidence. This public repository carries only what the fix needs. STA-181 (DRIVE-036) covers Drive's part and joins this fast track.
