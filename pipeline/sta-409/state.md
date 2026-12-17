# STA-409 Own addresses without billed KeyValueStore calls

- ID: STA-409
- Short name: Own addresses without billed KeyValueStore calls
- Operator: amkoller
- Ticket: STA-409
- Size: normal
- Order: 1
- Step: 7 Test tiers and PR, done 2026-12-17 (ship-409b): on 8f517e5f tier 3 standard 180/0/32 on the warm `sktest` stack (after one run inconclusive on a sleeping machine), custom domain 41/0/0, tier 3 extended 182/0/30 with teardown, 0 KeyValueStore events in CloudTrail, local CI checks green; `sktest` torn down
- Next: Step 8, the merge gate. Every owner question is answered (F144 option 1, 2026-12-17, no code change). Evidence: `~/projects/starkeep/coord/evidence-sta-409-s7b/results.md`. The release needs `starkeep update --all`, then `starkeep update --all --bootstrap` (operator channel).
- Blocked by: —
- PR: #296 (draft)
- IDs: 380…389, F140…149, A140…149, Q131…135
- Updated: 2026-12-17 11:58

## Request

The owner, relayed by another session on 2026-12-16 (verbatim):

"New owner-directed work from Aaron: remove the STA-95 CloudFront KeyValueStore API costs, and draft a postmortem.

Aaron called this a major problem. A new paid service added real cost without his notice or explicit approval. His goal is near-zero system cost; usage-based S3 and Route 53 charges are the only exceptions.

Findings (read these first): ~/projects/starkeep/starkeep-internal-working-docs/plans/2026-12-16-cloudfront-december-cost-findings.md. The file sits on branch chore/sta-408-working-documents-aaron, PR https://github.com/starkeep-org/starkeep-internal/pull/3. See sections "Problems", "Evidence", "Cause" and "Recommendation".

Short version of the cause:

- STA-95 creates a CloudFront KeyValueStore per CDS stack (`<prefix>-own-addresses`) in packages/admin-installer/src/builtin-programs/cloud-data-server-program.ts:1414.
- The installer reads and writes the store in packages/admin-installer/src/own-address-sync.ts. Each write does a Describe for the ETag, plus a GetKey and a PutKey or DeleteKey. syncAllAddresses calls update for every app on every CDS install or update.
- KVS API calls cost $1 per 1,000, with no free tier. December 1–16 shows 1,951 calls for $1.95, up from $0 before.
- About 98% of the traceable calls come from tier-3 stacks (sktest, sktest95, sk95, sk95j).
- CloudFront Function edge reads of the store are free.

Task 1: investigate, plan and implement a fix that removes these billed calls entirely, not just reduces them. Batching calls (findings options 2 and 3) does not meet the goal. Aaron suggested SSM Parameter Store (standard tier) as one candidate, but wants whatever solution is best. Weigh how the edge function reads own addresses today and what free-tier path can replace the KVS. Price every AWS call the replacement makes, including tier-3 usage, and confirm it stays at $0. Run this through your normal pipeline, with its own STA ticket."

The same message asks for a postmortem (task 2). The coordinator drafts it outside this feature, in starkeep-internal.

## Ticket

STA-409, "Remove the billed CloudFront KeyValueStore API calls from own addresses". The description holds the request above and this problem statement: STA-95 stores each app's own address in a CloudFront KeyValueStore per cloud data server stack. Every KeyValueStore API call costs $0.001 with no free tier, so the installer's reads and writes and Pulumi's describes billed 1,951 calls ($1.95) from December 1 to 16. The owner's goal allows no new paid service, so the fix must remove these billed calls entirely, at $0 for the live deployment and for tier-3 runs. No comments yet.

## Collisions

Open core PRs #294 (STA-398, e2e-aws teardown setting), #295 (STA-397) and #289 (STA-351, paused) touch neither `own-address-sync.ts` nor the cloud data server program. Tier-3 runs of this feature use the `sktest` lock.
