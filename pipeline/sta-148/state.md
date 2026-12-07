# STA-148 Cost source without the legacy report

- ID: STA-148
- Short name: Cost source without the legacy report
- Ticket: STA-148
- Size: normal
- Order: 2
- Step: 2 Scenarios done
- Next: 3 Plan
- Blocked by: —
- PR: —
- IDs: CLOUD-RUN-090…099, CLOUD-SETUP-200…204, F30…39
- Updated: 2026-12-07 14:12

## Request

Look into STA-148. I didn't want to use cost explorer before because it's too expensive, but perhaps we could provide an option to use it. Or maybe there is another way, like Data Exports that the tickets suggests. Need to clarify and flesh out the problems to solve.

## Intake notes

- Ticket: STA-148, filed by a teammate, with the scope document "Cost Explorer instead of CUR: scope" attached in Linear. Related: STA-147 (findings on branch `STA-147`), STA-149 (Cost Explorer probe, findings on branch `STA-149`), parent STA-125.
- Area: cloud deploy (`cloud-data-server-program.ts`), uninstall and teardown, IAM boundaries and policies, `packages/operator/src/costs.ts`, the CLI `cloud cost` command, admin-web's Costs section, and the Costs scenarios in `scenarios/cloud-runtime.md`.
- Collisions: #260 (`feat/sta-95-own-addresses`), #254 and the unopened PR 6 branch touch the same deploy, IAM, teardown and scenario files. Implementation waits for #260 to merge, so the plan builds on #260's result.

## Step 1 notes

- Requirements: `pipeline/sta-148/requirements.md`. Source comparison and probes: `pipeline/sta-148/cost-source-options.md`.
- Owner questions: F30 (Blocking, slices 1 and 2), F31 (Provisional, slice 2), F32 (Merge-safe, only under Cost Explorer).
- Probes on 2026-12-07 in the plain account: two Cost Explorer requests ($0.02), CloudWatch billing metrics (none; preference off), Budgets, Free Tier usage, and an IAM simulation of the live admin-app role.

## Step 2 notes

- The owner answered F30 and F31 on 2026-12-07. The requirements now hold 23 requirements in 4 slices, built on the coordinator's reading of the answer. Decisions: 12 in `pipeline/sta-148/decisions.md`.
- Scenarios changed: CLOUD-RUN-005 to 012 and 075 to 077 (each names its source), CLOUD-SETUP-200 and 201, and note lines on CLOUD-SETUP-065 and 119. Added: CLOUD-RUN-090 to 096 and CLOUD-SETUP-202 to 204.
- F32 stays open (Merge-safe), so CLOUD-RUN-008 is `# Intent: unclear F32`; check scenarios without `--questions` until F32 moves into `scenarios/questions.md` or is answered.
- Requirements 5 and 9 need two more CLOUD-SETUP IDs for their scenarios.
