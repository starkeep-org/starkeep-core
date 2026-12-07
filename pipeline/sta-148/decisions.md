# Decisions: STA-148

### STA-148 · intake · 2026-12-07 13:41

- Question: Where does the feature's pipeline state live, given that starkeep-core has no `feature-pipeline-coordinator` project profile?
- Alternatives: a feature folder `pipeline/sta-148/` on the feature branch; a folder outside the repository, as earlier STA-95 work did.
- Choice: `pipeline/sta-148/` on the feature branch, because the skill's default keeps state with the branch, so another operator gets it from one fetch. The owner decides before step 7 whether the folder merges into main or stays out of main's history.
- Cost to reverse: low; moving the folder is one commit.
- Tags: pipeline, assumption

### STA-148 · step 1 · 2026-12-07 13:52

- Question: Which empty-state copy replaces "Cost report configured — data arrives within 24 hours." and "No cost report covers <month>." once Cost Explorer is the source (scope document, decision 1)?
- Alternatives: the scope document's "No cost data yet — AWS shows costs within 24 hours." and "AWS has no cost data for <month>."; "No cost data yet." and "No cost data for <month>."
- Choice: "No cost data yet." for this month and "No cost data for <month>." for a past month, because the pipeline's UI copy rule allows at most four words in an empty state, and Cost Explorer has data within hours of a month's start, so a 24-hour promise adds little. The intent of CLOUD-RUN-012, 076 and 077 stays; only the quoted copy changes. Applies only if F30 picks Cost Explorer.
- Cost to reverse: low, two strings and three scenarios.
- Tags: ui, copy

### STA-148 · step 1 · 2026-12-07 13:52

- Question: Should the cost table keep charges of record type `Other`, such as `Amazon Registrar` domain registrations (scope document, decision 4)?
- Alternatives: keep them, as the planned record-type filter does; exclude `Other` as well.
- Choice: keep them, because a domain registration is real spend the operator chose, CLOUD-RUN-010 excludes only tax, credits, refunds and reservation fees, and the current report reader keeps such lines too (it skips only `Tax`, `Credit`, `Refund`, `RIFee` and `SavingsPlanRecurringFee`).
- Cost to reverse: low, one filter value.
- Tags: data, cost

### STA-148 · step 1 · 2026-12-07 13:52

- Question: How long may a Cost Explorer answer be reused before the next paid request (requirement 9)?
- Alternatives: 1 hour; 6 hours; 12 hours; 24 hours.
- Choice: 6 hours, shared by the CLI and admin-web on one computer and kept across admin-web restarts, because AWS updates the data at least daily and about three times a day in practice, so 6 hours skips at most one update, and the ceiling stays at $1.24 a month per computer. 12 hours halves the ceiling but can hide a whole update. Applies only if F30 picks Cost Explorer; the plan decides where the cache lives.
- Cost to reverse: low, one threshold.
- Tags: cost, threshold

### STA-148 · step 1 · 2026-12-07 13:52

- Question: Which cost sources does F30 offer the owner as main options?
- Alternatives: every source in ~/projects/starkeep/starkeep-core-sta-148/pipeline/sta-148/cost-source-options.md as an equal option; the three Cost Explorer variants as main options, with the console link and the keep-the-report option as "other answers", and Data Exports, Budgets and CloudWatch billing metrics only in the options document.
- Choice: the second, because Data Exports is denied in project accounts and cannot fix the failing deploy, Budgets reduce the per-service table to a few fixed rows and add deploy resources, and CloudWatch billing metrics need an irreversible billing preference that a project account probably cannot set. The owner can still pick any of them by answering F30 with its name.
- Cost to reverse: low, the owner's answer overrides the framing.
- Tags: process, cost
