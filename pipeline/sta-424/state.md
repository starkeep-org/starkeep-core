# STA-424 File responses run no script

- ID: STA-424
- Short name: File responses run no script
- Operator: amkoller
- Ticket: STA-424, STA-181
- Size: tiny (fast track: one combined document for steps 1 to 3)
- Order: 1 (security; merges before STA-353)
- Step: 7 done
- Next: 8 Ready to merge. The coordinator runs the merge gate on the PR's head and watches the hosted CI run that opening the PR started. Tier 3 extended passed on `sktest` from a cold install through the teardown, which left the stack torn down, and every local CI check passed on 457fd97b. The owner merges (F180)
- Blocked by: —
- PR: the open PR of `fix/sta-424-file-response-headers`, opened after this commit
- IDs: 440…449, F180…189, A180…189, Q146…150
- Updated: 2026-12-19 08:40

## Request

The owner, 2026-12-18, relayed an external security report and then said (verbatim): "Let's investigate first, and then if action is called for, file a ticket and implement the fix". The investigation confirmed the report, so the coordinator filed STA-424.

## Ticket

STA-424 and the investigation's findings (`~/projects/starkeep/2026-12-18-common-data-stored-html-findings.md`, outside any repository) hold the report and its evidence. This public repository carries only what the fix needs. STA-181 (DRIVE-036) covers Drive's part and joins this fast track.
