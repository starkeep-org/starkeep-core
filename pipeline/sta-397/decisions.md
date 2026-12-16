# Decisions: STA-397

### STA-397 · step 2 · 2026-12-15

- Question: Where do scenarios about the repositories' own test tools live, and whose point of view do they take?
- Alternatives: a new area file `test-tools.md` in each repository, with a new actor "contributor"; the existing `app-development.md` with the actor "app developer"; no scenarios, with a reason in the requirements table.
- Choice: a new area file and the actor "contributor", because the marks tool serves people who change the repositories, not people who build apps on Starkeep, and the pipeline asks for a scenario per changed behaviour. The actor's bullet limits the actor to scenarios about the test tools.
- Cost to reverse: low, two files and two README rows per repository.
- Tags: process, scenarios

### STA-397 · step 2 · 2026-12-15

- Question: Which IDs do the apps scenarios take, when the feature reserves the numbers 360 to 369 and both repositories need nearly the same scenarios?
- Alternatives: the same numbers under the apps prefix `APPS-TOOLS`, so `TOOLS-363` and `APPS-TOOLS-363` pair up; a split of the ten numbers between the two repositories.
- Choice: the same numbers under a separate prefix, because the IDs stay unique across repositories, the pairs read at a glance, and a split would leave each repository with too few numbers.
- Cost to reverse: low, ID changes before merge.
- Tags: process, scenarios

### STA-397 · step 2 · 2026-12-15

- Question: Does the run without markers write `# Fails with:` lines, or only compare and report?
- Alternatives: compare and report, printing each observed failure in the line's form; write a line where a scenario has none and leave differing lines to a person; rewrite every line from the run.
- Choice: compare and report, because a differing failure needs a person's judgment about whether the defect changed, and a tool that writes the lines could record a setup failure as the defect's reason.
- Cost to reverse: low, a writing step can join the mode later.
- Tags: process, test-tools

### STA-397 · step 2 · 2026-12-15

- Question: Which tiers does the run without markers cover?
- Alternatives: every local tier with Vitest, Jest or Playwright, refusing cloud tiers and the apps `android` tier; every tier, cloud and JUnit included.
- Choice: the local tiers, with a refusal for the rest, because a cloud run acts on its own failures and costs a stack for most of an hour, its markers sit in a file the tool cannot read, and no report shows a need for a JUnit run. A refusal says why; a silent pass would confirm defects the run never checked.
- Cost to reverse: medium, each added tier needs its own way to turn markers off.
- Tags: process, test-tools

### STA-397 · step 2 · 2026-12-15

- Question: Which unmatched test lines turn a green run's exit status into 1?
- Alternatives: only lines the branch added or changed since its merge base with `main`; every unmatched line in a file that ran.
- Choice: only the branch's own lines, because a contributor can fix those in the same change, while an inherited wrong line would fail every branch's runs until someone fixes `main`. Inherited lines stay listed.
- Cost to reverse: low, one condition.
- Tags: process, test-tools
