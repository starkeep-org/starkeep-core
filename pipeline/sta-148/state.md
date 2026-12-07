# STA-148 Cost source without the legacy report

- ID: STA-148
- Short name: Cost source without the legacy report
- Ticket: STA-148
- Size: normal
- Order: 2
- Step: 1 Requirements done; 2 Scenarios partial (CLOUD-SETUP-200, 201)
- Next: owner answers F30; then 2 Scenarios for the Costs slice, then 3 Plan
- Blocked by: F30 (Blocking for slices 1 and 2); implementation also waits for #260 to merge
- PR: —
- IDs: CLOUD-RUN-090…099, CLOUD-SETUP-200…204, F30…39
- Updated: 2026-12-07 13:54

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
