# STA-148 Cost source without the legacy report

- ID: STA-148
- Short name: Cost source without the legacy report
- Ticket: STA-148
- Size: normal
- Order: 2
- Step: 7 done; tier 3 standard green on `sktest` after the rebase onto d912c40c; draft PR #271 open
- Next: step 8 merge gate once CI is green on the head commit.
- Blocked by: —
- PR: #271 (draft)
- IDs: CLOUD-RUN-090…099, CLOUD-SETUP-200…204, CLOUD-SETUP-205…209, CLOUD-SETUP-210 (taken by impl-148d, next free above every branch), F30…39
- Updated: 2026-12-09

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
- F32 stayed open (Merge-safe) until the owner answered it on 2026-12-07 (option 1).
- Requirements 5 and 9 need two more CLOUD-SETUP IDs for their scenarios.

## Step 3 notes

- Plan: `pipeline/sta-148/plan.md`, with 10 steps in slice 1, 8 in slice 2 and 2 in slice 3; slice 4 is the STA-149 live check.
- The coordinator reserved CLOUD-SETUP-205…209. Step 3 used CLOUD-SETUP-205 (requirement 5) and CLOUD-SETUP-206 (requirement 9).
- Probes on 2026-12-07: report definitions in `us-east-1`, IAM simulations of the admin-app, Manager and cloud-data-server roles, and one Cost Explorer request 13 months back ($0.01).
- Owner questions: F33 (Provisional), the approval of the upgrade path. Decisions: 8 step 3 entries in `pipeline/sta-148/decisions.md`; one changes requirement 8's wording.
- CLOUD-RUN-007 and CLOUD-RUN-009 stay without tests under the open repository questions Q9 and Q10; plan section "Open items for the coordinator".

## Step 4 notes

- Slice 1 (plan steps S1.1 to S1.10) is on the branch, one commit per step. The admin-app role gains `AdminAppCostRead` (`ce:GetCostAndUsage`, `cur:DescribeReportDefinitions` on `"*"`); the bootstrap update stays optional (F33).
- New modules: `packages/operator/src/cost-explorer.ts`, `packages/operator/src/cost-cache.ts`, `packages/admin-installer/src/cost-report.ts`, `apps/admin-web/src/components/CostsSection.tsx`. `readCosts` in `packages/operator/src/costs.ts` picks the source for both surfaces.
- CLOUD-RUN-007 and CLOUD-RUN-009 have tests of the recommended answers of Q9 and Q10 (coordinator's decision), so the labelling function lists Starkeep's three services at $0.00 and hides other services that round to $0.00. STA-165 is fixed; CLOUD-RUN-006 lost its defect line.
- Slice 1 adds no changeset, because every touched package is private (decision in `decisions.md`).
- Marks: the unit run on `1aeffd96` set 18 Costs scenarios to passing. The owner answered F32 (option 1) on 2026-12-07; CLOUD-RUN-008 is confirmed, so the checker runs with `--questions`.
- Slice 2 (plan steps S2.1 to S2.8) is on the branch, one commit per step. The program declares the report, the billing bucket and its policy by `costReport` and `keepBillingBucket`; the install's preflight hook resolves them from the request or the state (`resolveCostReport` in `packages/admin-installer/src/cost-report.ts`); the operation takes `costReport` and checks the account first; `starkeep cloud cost report [on|off]` drives it; the uninstall warning and teardown step 7 follow the switch.
- Slice 2 changes no IAM grant. Two new calls use grants the roles already hold: the install's `s3:ListBucket` on the billing bucket (temp install policy, modelled in `contexts.ts`) and the uninstall warning's `HeadBucket` (admin-app).
- The tier-3 steps live in `e2e-aws/src/cost-report-steps.ts`; the switch cycle runs only in the extended run. No tier-3 run yet: run the standard and the extended run once before merge (plan section "Step 7 notes for the shipper").
- The owner answered F32 (option 1) and F33 (option 1); no owner question is open.
- Marks: the unit run on `c0d3c5e3` set CLOUD-SETUP-065, 119, 203 and 205 to passing (5602 passed, 0 failed). CLOUD-SETUP-200, 201, 202, 204 and 206 also cite tier-3 tests, so they stay `not run yet` until a tier-3 run.
- Slice 3 (plan steps S3.1 and S3.2) is on the branch in one commit. `GET /api/costs/report` (`apps/admin-web/src/routes/cost-report.ts`) answers whether the report is on and the sentence each change would meet, from `costReportRefusal` in `packages/admin-installer/src/cost-report.ts`, which the install operation also uses. The install route forwards `costReport` and refuses any other value with 400. The Costs section's "Cost report" switch checks first, then offers the change in a dialog, and runs the install with `{ costReport }`.
- Review 1 fixes on the branch: problem 4 (one 16-word bootstrap hint for both surfaces), problem 5 (a 20-second timeout on every cost request), problem 6 (a note on CLOUD-SETUP-204, no code) and problem 7 (the plan's reachability table). Decisions in `decisions.md`.
- Marks: the unit run on `dea0219c` changed no mark (5631 passed, 0 failed); CLOUD-SETUP-203 and 205 stay passing with their admin-web tests. `pnpm test:integration` in admin-web (89 passed) and the CLI (139 passed) passed.

## Step 6 notes

- Review 2: ~/projects/starkeep/2026-12-07-sta-148-review-2.md. The reviewer fixed problems 2 and 3 (CLOUD-SETUP-207, 208).
- Problem 1 (coordinator's ruling): a cost report change while any cloud data server update runs meets "Another cloud install is running (…). Try again once it ends." in both surfaces, from `busySlotRefusal` in `packages/operator/src/operation-runs.ts`. Scenario CLOUD-SETUP-209, the last reserved ID.
- Problem 4 is owner question F34 (Merge-safe, proceeding on option 1): admin-web's cost report dialog adds "The update also deploys this computer's code." when this computer's code differs from the cloud's. `POST /api/costs/report` answers `codeDiffers` from `updateChangesCloudCode` in `packages/operator/src/deployment-state.ts`. Scenario CLOUD-SETUP-210, unclear F34; impl-148d took ID 210, the next free CLOUD-SETUP ID above every branch's and worktree's highest (208), beyond the reserved range. `pnpm check:scenarios` reports F34 as not in `questions.md` while F34 stays open; the checker without `--questions` passes.
- Problem 5: a follow-up decision corrects the step 5 timeout decision's bound to two to three minutes for the switch's report check; no code.
- Review 3: ~/projects/starkeep/2026-12-07-sta-148-review-3.md. The busy check now runs where each surface starts the run (`7f0d96ea`, `96c77c5f`), and the `codeDiffers` comparison runs beside the report check with a 20-second bound (`006dda64`). The owner's pause cut the review short.
- Review 3's problem 3 (coordinator's ruling): accept the reattach gap; decision of 19:08 in `decisions.md`.
- Review 4: `pipeline/sta-148/review-4.md`. Format, lint and typecheck pass. Fixes: CLOUD-SETUP-209's mark reset and the unit marks run on `cde2196c` (5649 passed, 0 failed), the route's doc comment, a reuse of `busySlotRefusal` in `runCloud`, a free-slot test and the Manager hop in the plan's reachability pass. None changed logic. Open for the coordinator: problems 6 (CLOUD-SETUP-210's late-read row), 7 (the CLI's failed check has no scenario) and 8 (the CLI's sentence in the lock window).
- `pnpm check:scenarios` on this branch still uses the old checker copy and reports F34; main's command (`--feature-questions pipeline`) passes and arrives with the rebase.
- Review 4's problems 6 to 8 (coordinator's rulings, decisions of 19:19 to 19:21 in `decisions.md`): CLOUD-SETUP-210 is an outline with the late-read row and cites both route tests (`e37c6578`); `starkeep cloud cost report on|off` says "Could not check the cost report: <reason>" on a failed check, with a CLI row on CLOUD-SETUP-208 and a CLI test that failed before the change (`25157517`); CLOUD-SETUP-209 notes the lock holder's sentence in the sign-in window (`4d30f05d`).
- Marks: `pnpm scenario-marks unit` on `4d30f05d` (5651 passed, 0 failed, 0 skipped) set CLOUD-SETUP-208 and 210 to passing.

## Step 7 notes

- Rebased onto main `102d94f1` without conflicts. Unit run on `3174fc55`: 5680 passed, 0 failed, 0 skipped.
- F34 is repository question Q59 in `scenarios/questions.md`; CLOUD-SETUP-210 cites Q59, and the strict checker passes.
- A CLI test compared the "As of" label against the answer time instead of the clock and failed in CI after midnight UTC; `d9843430` fixes the test.
- Tier 3 on `sktest95`: the cold standard run on `1a10a057` (76/1/9), the warm standard run on `0acc96a5` (76/1/9), an inconclusive standard run on `5a3abe97` (network outage), and the extended run on `da05db1b` (77/1/8). The cost report steps passed: CLOUD-SETUP-200, 201, 202, 204 and 206.
- Each conclusive run stopped at SITES-012's step "removing the web app alone takes the site down" on main's defects STA-297 and STA-299 (defect lines on SITES-012). The coordinator ruled them known failures. The extended run's teardown did not run, so `sktest95` stays up, and the next run on it may meet STA-299.

## Step 7 notes, second shipper (2026-12-08)

- The owner answered F34 (Q59) with option 1; CLOUD-SETUP-210 is confirmed.
- Rebased onto main `83597c17` (STA-297 and STA-299 fixed): only scenario marks and the run log conflicted. SITES-012 lost its STA-297 and STA-299 defect lines and keeps main's marks. Unit run on `ca02716a`: 5717 passed, 0 failed. Format, lint, typecheck and the strict scenario checker pass.
- Tier 3 extended on `sktest`, cold install, on `594b35dd`: 39 passed, 1 failed, 46 skipped. The cost report steps passed; the step "every app-facing data route answers through the cloud-served probe proxy" stopped on one client-side `ECONNRESET` (suspected flake).
- Rebased onto main `36c5d4cd` (STA-312): only the run log conflicted; main's new commits change only `packages/admin-installer` code. The admin-installer unit run on `4a2d4c87`: 1063 passed, 0 failed.
- Tier 3 extended rerun on `sktest`, warm, on `ea6aa437`: 100 passed, 0 failed, 0 skipped, with SITES-012, the app uninstalls and the teardown. The teardown removed the whole `sktest` stack.
- SHARED-148 keeps the mark "failing since 2026-12-08 (aws, 594b35dd)" although its tier-3 test passed in the rerun. The tool leaves a failing mark alone when another cited test (the example app's cloud spec) has never run; a later `example-app-e2e-cloud` run clears it.

## Step 7 notes, third shipper (2026-12-09)

- Rebased onto main `d2b5b0ba` (#275 to #278): `e2e-aws/src/journey.ts` conflicted only in its imports, and both imports stay. The unit run on `a56493d8` passed 5835 tests with 0 failures.
- #271 adds no bootstrap resource: `AdminAppCostRead` is a statement in the admin-app role's inline policy, and the billing bucket and the report belong to the cloud data server layer, whose dry-run listing names both. The cost report steps run the installer through `runInstallCli`, so #277's process groups and limits cover them.
- A tier-3 extended run on `c77f8ff0` started before #280 merged. The shipper stopped it mid-install to rebase, discarded the marks the tool wrote from the stopped run, and tore `sktest` down after a dry run.
- Rebased onto main `a8425a57` (#280) without conflicts. The unit run under #280's loopback guard on `c4391a71` passed 5884 tests with 0 failures, and the tool rewrote the branch's own marks to the rebased commit. Format, lint, typecheck, icons, changeset status and the strict scenario checker pass.
- Tier 3 extended on `sktest`, cold install, on `30e7e975`: 146 passed, 0 failed, 0 skipped, with the cost report cycle, the app uninstalls and the teardown. The teardown removed the whole `sktest` stack.
- SHARED-148's stale failing mark became "not run yet" by the tool's rules; the example app's cloud spec, its other cited test, has still never run.

## Step 7 notes, fourth shipper (2026-12-09)

- Rebased onto main `d912c40c` (#279: STA-326, STA-315, STA-334) without a stop; the run log merged by union. Main's new commits change the e2e-aws harness, the example app's harness link and the marks tool.
- The unit run on `0ae9b8d8` passed 5911 tests with 0 failures and 0 skipped. Format, lint, typecheck, icons, changeset status and the strict scenario checker pass on the same tree.
- Tier 3 standard on `sktest`, cold install, on `da07bc61`: 164 passed, 0 failed, 1 skipped. The skipped test is the cost report cycle, which runs only in the extended run. The run used `STARKEEP_AWS_TEARDOWN=none`, so the `sktest` stack stays up.
- SHARED-148 now reads "passing since 2026-12-09 (aws, da07bc61)".
- Evidence logs: ~/projects/starkeep/coord/evidence-ship-271/.
