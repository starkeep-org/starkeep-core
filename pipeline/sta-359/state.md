# STA-359 Confirm or disconfirm the suspected defects with tests

- ID: STA-359
- Short name: Suspected defects tested
- Ticket: STA-359
- Size: large, in two slices: core (this branch) and apps (starkeep-apps branch `chore/sta-359-confirm-suspected-defects`); both stack on the STA-356 branches
- Order: 5
- Operator: amkoller
- Step: 4 implementation running. Landed: B1, B2 (8/8 confirmed), B3 (13/13) in core; B7, B8 (10 confirmed, 3 moved), B9 (11/11), B10 (12/12) in apps. Reviewed: B8+B9. Running: B4, B11+B13, B12, review of B2+B3.
- Next: remaining batches B2-B6, B11-B16, then B17, B18+B19 (tier 3, sktest), B20 (seams and cross-repository rows); reviews per few batches; shipper marks at step 7.
- Blocked by: none for the work; the PRs stack on core #285 and apps #91 and retarget after those merge
- PR: none yet
- Branch base: origin/chore/sta-356-scenario-standard-v3 in both repositories
- IDs: F80…89; repository questions core Q65…69, apps Q101…105; no new scenario IDs expected
- Updated: 2026-12-11 09:15

## Request

STA-356 owner question F70 asked what to do with the tickets of the 146 code-reading `# Defect:` lines (core 55 lines and 43 tickets, apps 91 lines and 82 tickets) that STA-356 turns into `# Review: Suspected defect <ID>, not yet observed.` lines. The owner answered (2026-12-11): "I would rather just write and run tests now to confirm or disconfirm the suspected defects than any of these options."

## Intake notes

- Inventory: core `pipeline/sta-356/plan.md`, section "Defect inventory", lists every ticket and line.
- Outcome rule (coordinator, from the answer): a failing test turns the line back into a `# Defect:` line with its observation, the test asserts the correct behaviour and is marked expected to fail, and the ticket stays open with the evidence. A passing test that exercises the claimed path removes the `# Review:` line, the scenario gains the test's `# Test:` line, and the ticket closes with a comment that names the test. A suspected defect that no available tier can exercise keeps its `# Review:` line and gets a reason.
- STA-357 and STA-358 (shared suites from STA-356) are in scope where their lines are suspected defects.

## Plan notes

- Plan: `pipeline/sta-359/plan.md`, 146 rows in 19 batches (core B1 to B6 and B18, apps B7 to B17 and B19). B18 and B19 need one tier-3 stack session; no batch needs a device.
- Decisions D1 to D7 in `pipeline/sta-359/decisions.md`. No owner question yet; B4 may raise one about APP-LIFE-063.
