# STA-359 Confirm or disconfirm the suspected defects with tests

- ID: STA-359
- Short name: Suspected defects tested
- Ticket: STA-359
- Size: large, in two slices: core (this branch) and apps (starkeep-apps branch `chore/sta-359-confirm-suspected-defects`); both stack on the STA-356 branches
- Order: 5
- Operator: amkoller
- Step: 6 Reviewer C, done (`review-c.md`). Reviewer C read Reviewer B's commits and batch B11, changed no verdict, and fixed a fourth case in which the marks tool recorded an expected failure as passing (D23). Every batch has a review (`review-*.md`), and Reviewer B read a sample (D22, `review-sample.md`) and overturned one verdict, PHOTOS-SHARE-015. The set has 143 confirmed rows, 2 disconfirmed rows and 1 row that no tier can exercise. No verdict is open. The review `review-rest.md` covers the B17 remainder, B18, B19, B20, RESIDENCY-145, decisions D14 to D20 and the whole set. Both branches sit on the STA-356 heads (core 56fac5ba, apps 18b64a7; `decisions.md`, D17). `sktest` is torn down.
- Next: step 7, the shipper. The shipper reads section "For the shipper" of `review-rest.md` and sections "Notes for the next step" of `review-sample.md` and `review-c.md`, adds the `example-app-unit` marks tier (D12), runs the marks and the full local tiers, moves F80 and F81 to repository questions, and comments on or closes the tickets. APP-LIFE-170's mark needs a tier-3 run with a teardown.
- Blocked by: none for the work; the PRs stack on core #285 and apps #91 and retarget after those merge
- PR: none yet
- Branch base: origin/chore/sta-356-scenario-standard-v3 in both repositories
- IDs: F80…89 (F80 and F81 used); repository questions core Q65…69, apps Q101…105; one new scenario, RESIDENCY-145 (D18)
- Updated: 2026-12-11 17:38

## Request

STA-356 owner question F70 asked what to do with the tickets of the 146 code-reading `# Defect:` lines (core 55 lines and 43 tickets, apps 91 lines and 82 tickets) that STA-356 turns into `# Review: Suspected defect <ID>, not yet observed.` lines. The owner answered (2026-12-11): "I would rather just write and run tests now to confirm or disconfirm the suspected defects than any of these options."

## Intake notes

- Inventory: core `pipeline/sta-356/plan.md`, section "Defect inventory", lists every ticket and line.
- Outcome rule (coordinator, from the answer): a failing test turns the line back into a `# Defect:` line with its observation, the test asserts the correct behaviour and is marked expected to fail, and the ticket stays open with the evidence. A passing test that exercises the claimed path removes the `# Review:` line, the scenario gains the test's `# Test:` line, and the ticket closes with a comment that names the test. A suspected defect that no available tier can exercise keeps its `# Review:` line and gets a reason.
- STA-357 and STA-358 (shared suites from STA-356) are in scope where their lines are suspected defects.

## Plan notes

- Plan: `pipeline/sta-359/plan.md`, 146 rows in 19 batches (core B1 to B6 and B18, apps B7 to B17 and B19). B18 and B19 need one tier-3 stack session; no batch needs a device.
- Decisions D1 to D7 in `pipeline/sta-359/decisions.md`. No owner question yet; B4 may raise one about APP-LIFE-063.
