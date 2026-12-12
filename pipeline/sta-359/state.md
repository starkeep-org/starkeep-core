# STA-359 Confirm or disconfirm the suspected defects with tests

- ID: STA-359
- Short name: Suspected defects tested
- Ticket: STA-359
- Size: large, in two slices: core (this branch) and apps (starkeep-apps branch `chore/sta-359-confirm-suspected-defects`); both stack on the STA-356 branches
- Order: 5
- Operator: amkoller
- Step: 7 Shipper, done (`results/step-7.md`). Every tier ran, and every mark is current. The set has 143 confirmed rows, 2 disconfirmed rows and 1 row that no tier can exercise. The core branch sits on `main` at 391985a6 (D26), and the apps branch sits on the STA-356 head 18b64a7. `sktest` is torn down.
- Next: hosted CI on both PRs, then the coordinator's merge gate. The coordinator posts the texts of `~/projects/starkeep/coord/sta-359-ticket-updates.md` after both PRs merge.
- Blocked by: none for core; the apps PR stacks on apps #91 and retargets to `main` after #91 merges
- PR: core #287, apps #92 (both drafts)
- Branch base: `main` in core, `origin/chore/sta-356-scenario-standard-v3` in apps
- IDs: F80…89 (F80 and F81 became core questions Q65 and Q66); repository questions core Q67…69, apps Q101…105 still free; one new scenario, RESIDENCY-145 (D18)
- Updated: 2026-12-11 19:56

## Request

STA-356 owner question F70 asked what to do with the tickets of the 146 code-reading `# Defect:` lines (core 55 lines and 43 tickets, apps 91 lines and 82 tickets) that STA-356 turns into `# Review: Suspected defect <ID>, not yet observed.` lines. The owner answered (2026-12-11): "I would rather just write and run tests now to confirm or disconfirm the suspected defects than any of these options."

## Intake notes

- Inventory: core `pipeline/sta-356/plan.md`, section "Defect inventory", lists every ticket and line.
- Outcome rule (coordinator, from the answer): a failing test turns the line back into a `# Defect:` line with its observation, the test asserts the correct behaviour and is marked expected to fail, and the ticket stays open with the evidence. A passing test that exercises the claimed path removes the `# Review:` line, the scenario gains the test's `# Test:` line, and the ticket closes with a comment that names the test. A suspected defect that no available tier can exercise keeps its `# Review:` line and gets a reason.
- STA-357 and STA-358 (shared suites from STA-356) are in scope where their lines are suspected defects.

## Plan notes

- Plan: `pipeline/sta-359/plan.md`, 146 rows in 19 batches (core B1 to B6 and B18, apps B7 to B17 and B19). B18 and B19 need one tier-3 stack session; no batch needs a device.
- Decisions D1 to D7 in `pipeline/sta-359/decisions.md`. No owner question yet; B4 may raise one about APP-LIFE-063.
