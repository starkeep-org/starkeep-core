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
