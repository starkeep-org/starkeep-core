# STA-356 decisions

### D1. STA-356 plan · 2026-12-10

- Question: Which words does a converted `# Defect:` line take as a `# Review:` line?
- Alternatives: `# Review: Suspected defect <ID>, not yet observed. <text>`; `# Review: <ID>. <text>` with no marker; `# Review: From code reading, <ID>: <text>`.
- Choice: `Suspected defect <ID>, not yet observed. <text>`, because it keeps the ticket ID for `git grep`. It also says why the line is no defect, and it stays true for the STA-95 lines, which name a missing feature, not code reading.
- Cost to reverse: low, one scripted rewrite of 146 lines.
- Tags: scenarios, process

### D2. STA-356 plan · 2026-12-10

- Question: How does a scenario hold several review items, when the checker refuses a second `# Review:` line?
- Alternatives: one `# Review:` line whose items are joined with `Also:`; move extra items to `# Note:` lines.
- Choice: one line joined with `Also:`, because a `# Note:` line hides a request for review among context lines. Twelve core scenarios need it: APP-LIFE-291, BYTES-013, CLOUD-SETUP-081, CLOUD-SETUP-105, CLOUD-SETUP-202, CLOUD-SETUP-204, SHARED-072, SHARED-079, SHARED-186, SITES-003, SITES-021 and SITES-022. No apps scenario needs it.
- Cost to reverse: low.
- Tags: scenarios, checker

### D3. STA-356 plan · 2026-12-10

- Question: Do shared suites whose group title takes a parameter count under version 2's fixed-name rule? These are the tier-3 journey (`${app.appId}`) and the label contract (`describe.each … $name`).
- Alternatives: count them, with a `# Review:` line that asks for a fixed suite title; leave them out, because each repository runs only one value.
- Choice: count them, because the standard's text covers every name that the runner fills in from parameters, and a static tool cannot know the value. The Review text asks for a fixed title instead of a loop, because a suite cannot loop over its cases.
- Cost to reverse: low; 73 scenarios lose one item of their `# Review:` line.
- Tags: scenarios, tests

### D4. STA-356 plan · 2026-12-10

- Question: Which fault `Given` steps get a `# Review:` line?
- Alternatives: only the 11 clear cases of damaged or lost data with no cause; every candidate of the keyword sweep (27).
- Choice: the 11 clear cases, because the brief and the migration rule ask for no prose change. The candidates left out name a cause or describe a state, not a fault. Plan section "Fault inventory" lists each one with its reason.
- Cost to reverse: low; a later change touching a scenario applies the rule anyway.
- Tags: scenarios

### D5. STA-356 plan · 2026-12-10

- Question: Which skills commit does the checker copy's "Copied from" line name, when skills PR #52 is unmerged and amkoller/skills merges by rebase?
- Alternatives: the PR head at copy time, updated to the `main` commit after #52 merges; wait for #52's merge before copying.
- Choice: copy from the PR head and update line 2 after the merge, found with `git cherry`, because the upgrade can then be reviewed while #52 is reviewed. The line must name a commit that `main` holds.
- Cost to reverse: low, one line per repository.
- Tags: process, release

### D6. STA-356 step 4 · 2026-12-10

- Question: How does a scenario hold several review items, now that skills PR #52 at `a6ca66d` makes `# Review:` repeatable?
- Alternatives: one `# Review:` line per item; keep plan decision D2, one line whose items are joined with `Also:`.
- Choice: one line per item, because the standard now says "Repeatable, one item per line", and a joined line hides its second item. This entry replaces D2. The lines keep D2's order: the existing review, the suspected defects in their old order, the fault item, then the test-name items. A scenario with two test files to rewrite gets one line per file.
- Cost to reverse: low.
- Tags: scenarios, checker

### D7. STA-356 step 4 · 2026-12-10

- Question: How does the upgrade report the two shared suites whose group title takes a parameter, the tier-3 journey and the label contract?
- Alternatives: one ticket per shared suite, with no `# Review:` line on its scenarios; keep plan decision D3, a `# Review:` line on each of the 73 scenarios.
- Choice: one ticket per suite, because section "Migrate a scenario folder" of the `write-scenarios` skill at `a6ca66d` asks for it: each caller can give the suite a literal title, so the fix changes no scenario. This entry replaces D3. The tickets are STA-357 (the tier-3 journey, 67 lines in 64 scenarios) and STA-358 (the label contract, 10 lines in 9 scenarios). The checker's `--fixed-names` option found all 191 lines (77 in the shared suites, 114 in case tables), so no patched checker copy was needed.
- Cost to reverse: low; 73 scenarios would gain one `# Review:` line each.
- Tags: scenarios, tests, tickets

### D8. STA-356 · step 7 · 2026-12-11 13:26 — Rebase core #285 onto main

- Question: Does the rebase of core #285 onto main (core #283 merged as abc29f21) need a new review?
- Alternatives: no new review, because no patch changed; a new review of the rebased branch.
- Choice: no new review, because the rebase changed no patch. The branch sat on core #283's head 21a00a10, and main's tree at abc29f21 equals that commit's tree. `git rebase --onto origin/main 21a00a10` replayed the 10 STA-356 commits with no conflict, and the rebased head's tree equals the pre-rebase head's tree.
- Pre-rebase head: cb28d9d3. Rebased head: d9dbc551.
- Range-diff: `git range-diff origin/main cb28d9d3 HEAD` drops the 29 STA-295 commits that main now holds and marks all 10 STA-356 commits `=`, from 139716b8 → 21e9ade3 to cb28d9d3 → d9dbc551. No patch and no file changed.
- Scenario check (STA-360): every scenario file on main keeps each of its scenario IDs on the branch, with equal ID counts per file across all 19 files of `scenarios/`; no file lost a scenario. Total: 1974 scenarios in 16 area files.
- Checks on d9dbc551: `pnpm check:scenarios` and `node scripts/check-scenarios.mjs scenarios --questions` report 1974 scenarios, 0 errors; `pnpm format:check` passes; `pnpm changeset status --since=origin/main` exits 0; `git diff --check origin/main` finds no conflict marker.
- Cost to reverse: low; the patches equal the pre-rebase ones.
- Tags: process, rebase

### D9. STA-356 · step 7 · 2026-12-11 13:26 — Rebase apps #91 onto main

- Question: Does the rebase of apps #91 onto main (apps #90 merged as 816fe89) need a new review?
- Alternatives: no new review, because no patch changed; a new review of the rebased branch.
- Choice: no new review, because the rebase changed no patch. The branch sat on apps #90's head 63f10da, and main's tree at 816fe89 equals that commit's tree. `git rebase --onto origin/main 63f10da` replayed the 2 STA-356 commits with no conflict, and the rebased head's tree equals the pre-rebase head's tree.
- Pre-rebase head: e0eda6a. Rebased head: 18b64a7.
- Range-diff: `git range-diff origin/main e0eda6a HEAD` drops 63f10da, which main holds as 816fe89, and marks both STA-356 commits `=`: 699fa40 → ce8beba ("Upgrade the scenario folder to standard version 3") and e0eda6a → 18b64a7 ("Name skills PRs #52, #53 and #54 as the skills version"). No patch and no file changed.
- Scenario check (STA-360): every scenario file on main keeps each of its scenario IDs on the branch, with equal ID counts per file across all 8 files of `scenarios/`; no file lost a scenario. Total: 422 scenarios in 6 area files.
- Checks on 18b64a7: `pnpm check:scenarios` and `node scripts/check-scenarios.mjs scenarios --questions` report 422 scenarios, 0 errors; `pnpm check:links` passes; `git diff --check origin/main` finds no conflict marker.
- Cost to reverse: low; the patches equal the pre-rebase ones.
- Tags: process, rebase

### STA-356 · coordinator (merge gate) · 2026-12-11 13:52 — review 1 covers the rebased branch

Review 1 read core 990598b1. Two rebases since then (onto #283's final head, then onto main abc29f21, D8) removed that commit from the branch. `git diff 990598b1 54097611 -- . ':!pipeline'` is empty: outside the feature folder, the shipped tree is identical to the reviewed tree, and every later commit changes only `pipeline/sta-356/`. The bullet of "Reviews: judgment over ritual" that applies: a rebase whose conflict resolution changed no logic needs no new review. Alternative: a fresh review of the whole format sweep, which would reread an identical tree. The same edit moved review 1's core head onto a `Reviewed head:` line the gate script parses; the commit and the review's content are unchanged.

- Review exemption: 54097611dbf2 — the rebases changed no file outside the feature folder against the reviewed head 990598b1 (empty diff), so no logic changed
