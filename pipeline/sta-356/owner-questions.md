# STA-356 owner questions

## Needs an answer

## Proceeding on a recommendation

## Answered

### F70. What happens to the 125 defect tickets that no test or run has confirmed? — STA-356 plan, Merge-safe

Problem: A developer who picks up one of 125 open STA defect tickets may fix a gap that does not exist, because each ticket came from code reading alone. Since version 3 of the scenario standard, a defect enters the tracker only after a failing test or a recorded run shows it.

The upgrade turns every `# Defect:` line in starkeep-core (55 lines, 43 tickets) and starkeep-apps (91 lines, 82 tickets) into `# Review: Suspected defect <ID>, not yet observed. …`. The lines keep their ticket IDs. STA-152 filed 123 of them in one batch on 2026-12-07, and the tracker is close to its plan's issue limit. The `write-scenarios` skill leaves each ticket to its owner. Plan `pipeline/sta-356/plan.md`, section "Defect inventory", lists every ticket.

- Option 1: Cancel the other 122 tickets, each with a comment that the defect is suspected and unconfirmed. A test or run that shows the failure reopens the ticket and turns the scenario's line back into a `# Defect:` line. The tracker then follows the new rule and gains room under its limit. The causes found by code reading stay readable in the canceled tickets.
- Option 2: Keep all 125 open, and add one `suspected` label and a comment to each. Nothing is lost, but the tracker keeps 125 items that the rule says it should not hold, and they count against the limit.
- Option 3: Leave the tickets as they are. Their "Done when" text still names `# Defect:` lines that no longer exist.
- Recommendation: Option 1, because it matches the rule that the owner adopted with version 3 and frees tracker room. The `# Review:` lines and the canceled tickets keep everything that option 2 keeps. Three tickets stay open in every option: STA-95 (a feature), STA-109 (a robustness audit beyond its one line) and STA-284 (which also holds the private app's items, which that repository's migration decides).
- Scope: Merge-safe. The migration converts the lines the same way under every option. Only the ticket updates differ, and those happen after the answer.

Answer (owner, 2026-12-11): "I would rather just write and run tests now to confirm or disconfirm the suspected defects than any of these options." Coordinator: no ticket changes in STA-356. A new feature, STA-359, writes and runs a test for each suspected defect. A failing test turns the line back into a `# Defect:` line with its observation, and the ticket stays open. A passing test drops the `# Review:` line, and the ticket closes with a comment that names the test.
