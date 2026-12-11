# STA-356 review 1 (Reviewer A, revA-356)

- Reviewed head: starkeep-core 990598b1 (PR #285, against base `feat/sta-295-common-data-rename` at 21a00a10)
- Reviewed head: starkeep-apps e0eda6a (PR #91, against base `feat/sta-295-common-data-rename` at 63f10da)
- Standard: amkoller/skills branch `chore/evidence-tests-and-constraints` at a6ca66d (PR #52), section "Migrate a scenario folder" of `write-scenarios`
- Mode: `write-self-code-review`, autonomous. Neither repository has a `skill-profiles/write-self-code-review.md`, so no project checks apply.

## Problems found

1. The plan still described decisions D2 and D3 after D6 and D7 replaced them. Its counts (167 new and 2 extended `# Review:` lines, "43 scenarios" for the case tables) did not match the branch.
2. Both PR descriptions opened with "stacked on #283 (core) / #90 (apps)". In each repository one of the two numbers links to an unrelated PR, and neither first line named owner question F70.
3. Core's section "The standard" differs from the template in more than table padding. Prettier also trims the inner spaces of two code spans, and the plan's done criterion 1 named only the padding.

No finding changes a scenario, a checker copy or a profile. The migration itself holds up on every check below.

## Checks

All results below come from runs on the reviewed heads, unless marked as code reading.

- Format only. A Python script compared every changed area file with its base after removing `# Review:` and `# Defect:` lines: the remaining lines are identical in all 14 core files and 7 apps files. The brief's filter `grep -v '^[-+]# Review:'` misses the indented metadata lines, so the review used `grep -vE '^[-+] *# (Review|Defect):'`, which prints nothing in either repository. Core removes 55 `# Defect:` lines and adds 109 `# Review:` lines (55 + 11 + 43). Apps removes 91 and adds 91. Every earlier `# Review:` line survives unchanged.
- Converted defects. The same script derived each expected `# Review: Suspected defect <ID>, not yet observed. <text>` line from each base `# Defect:` line (decision D1). The expected and actual lines match as multisets in every file. No `# Defect:` line remains in either repository's area files. The bases hold no `fails as expected` mark, no `# Fails with:` line and no `failing since` mark outside the README, and core's `run-log.md` names none of the 43 core tickets.
- Ticket sample, read-only with Linear `get_issue`. Core: STA-95, STA-109, STA-153, STA-159, STA-163, STA-172, STA-174, STA-181, STA-189, STA-193. Apps: STA-198, STA-206, STA-207, STA-213, STA-221, STA-230, STA-239, STA-251, STA-260, STA-269. Each ticket's "Today" text equals the converted line's text, and none cites a failing test or a recorded run, which agrees with the plan's "convert" verdicts. Seven of the apps sample are tickets the plan marks "Ticket text not read".
- Fault items. The 11 fault `# Review:` lines sit on ACCESS-118, BYTES-010, BYTES-013, BYTES-044, LDS-078, LDS-104, RESIDENCY-028, SYNC-046, SYNC-048, SYNC-052 and SYNC-055, the list of plan section "Fault inventory".
- Case-table items. The 43 test-name `# Review:` lines sit on 40 scenarios, and each (scenario, test file) pair equals a row of plan subsection "Case tables". Mapping the 191 `--fixed-names` errors to scenarios gives the same 43 pairs with 114 lines, plus 67 journey lines in 64 scenarios and 10 label-contract lines in 9 scenarios.
- Line order. In every core scenario the `# Review:` lines run in decision D6's order: earlier reviews, suspected defects, the fault item, then the test-name items. Every `# Review:` line has its scenario's metadata indentation.
- README. Apps: section "The standard" equals the template's byte for byte. Core: the section equals the template's section after `npx prettier` (3.8.1). The project part of each README is unchanged, and line 3 reads `Standard version: 3`.
- Checker copy. `diff` of each `scripts/check-scenarios.mjs` with the skills file at a6ca66d shows only the added line 2, "Copied from amkoller/skills commit a6ca66d …".
- Checker runs. Core 990598b1: `pnpm check:scenarios` and `pnpm check:scenarios:strict` print "1974 scenarios in 16 files; 0 errors." `node scripts/check-scenarios.mjs scenarios --fixed-names` prints 191 errors, all `[test-name-fixed]`. Apps e0eda6a: both scripts print "422 scenarios in 6 files; 0 errors.", and `--fixed-names` prints 0 errors.
- Profiles. Both `skill-profiles/development-process.md` files read "`<skills version>`: amkoller/skills PRs #52, #53 and #54."
- Private names. The added lines, the commit messages and both PR bodies hold no name of the private app or of a private repository. Both repositories are public.
- Tickets STA-357 and STA-358 exist in Backlog and match decision D7: the journey with 67 lines in 64 scenarios, and the label contract with 10 lines in 9 scenarios.
- PR descriptions. The scenario counts (core 104, apps 91) and both lists of unclear scenarios with their question IDs match a script's count of changed scenario blocks.
- CI at the reviewed heads. Core #285: every job passed except "Browser (storage-sqlite, offline copy)", which was still pending. Apps #91: both jobs passed.

## Question 1: problems and framing

No concerns. The problems follow from the version 3 checker's `readme-version` error and the version 2 and 3 rules.

## Question 2: functional solution

No concerns. The migration follows section "Migrate a scenario folder" at a6ca66d, including the shared-suite rule that D7 applies.

## Question 3: design and correctness

1. Defect, fixed: the plan contradicted D6 and D7 (problem 1). Plan section "Fault inventory" still said BYTES-013 holds one joined line under rule D2. Subsection "Shared suites" still proposed `# Review:` texts under D3. Subsection "Case tables" claimed 43 scenarios where its 43 rows cover 40. The counts table read 167 new and 2 extended lines, and section "Decisions" listed only D1 to D5. A fresh agent reads the plan first, so the stale text would mislead the next step.
2. Question, fixed in the plan text: core's section "The standard" differs from the template in two code spans, beyond Prettier's table padding (problem 3). Prettier turns the Jest and Vitest separator spans with inner spaces into spans without them. CommonMark drops those spaces when it renders a span, so the rendered text stays the same.

## Question 4: test coverage

No concerns. The change ships no code. The checker runs and the scripted comparisons above confirm each claim of the plan.

## Question 5: simplicity

No concerns.

## Question 6: scenarios

No concerns. Both checker scripts pass on both heads. No title, step, `# Test:`, `# Result:`, `# Intent:` or `# Reviewed:` line changed, so no mark or review needed a reset.

## Fixed

- Plan aligned with D6 and D7, core commit b713cf5c. The commit rewrote the stale passages of plan sections "Fault inventory", "Test-name inventory", "Decisions" and "Test plan", and the counts table. The other option kept the old text with a note that D6 and D7 replace it, but a reader would then have to reconcile two texts. The commit also widened done criterion 1 to name both Prettier effects, because the criterion's comparison method (Prettier on the template section) already passes.
- PR first lines, both PRs (PR body edits, no commit). Each first line now names only its own stack base (#283 in core, #90 in apps), amkoller/skills#52, and F70 as open and Merge-safe. Core's Solutions bullet for the README now says that Prettier formats the section.

## Declined

- Add `scenarios/README.md` to core's `.prettierignore`, so the section equals the template byte for byte. Declined, because the base README was already Prettier-formatted, the two differences render the same, and an ignore entry would let the project part drift from core's format rule. A friction entry proposes a template wording that survives Prettier.
- Restore the `# Defect:` line of PHOTOS-MOBSYNC-020 (STA-221). The ticket's cause says that Android's background windows were "observed hours apart". The observation describes Android's scheduling, it names no run, and the scenario's base note called the gap an "Implementation gap". The standard asks for a failing test or a recorded run, so the conversion stands. F70's option 1 already reopens a ticket when a run shows the failure.

## For the user

None. F70 stays open as the plan states, Merge-safe.

## Not yet reviewed

Nothing.
