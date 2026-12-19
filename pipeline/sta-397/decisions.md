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

### STA-397 · step 3 · 2026-12-15

- Question: Where do the confirmed assumptions live, when Starkeep keeps no system constraints document on main?
- Alternatives: start a system constraints document in this feature; record each confirmed assumption with its evidence in `plan.md`.
- Choice: the plan's section "Assumptions confirmed", because a new repository document needs its own seeding investigation, and the facts here concern only the test tools. Each entry names the test that guards it.
- Cost to reverse: low, the entries move into a document once one exists.
- Tags: process, test-tools

### STA-397 · step 3 · 2026-12-15

- Question: How does this feature sequence against STA-384, which moves the run log to a file per branch?
- Alternatives: this feature first, with one logging function that STA-384 later repoints; STA-384 first; both in parallel with a later merge of both logging changes.
- Choice: this feature first. The tool writes every run-log row through one module-level function, `appendRunLogRow`, and section "Tooling" of both READMEs keeps every fact about the run log's file in one bullet, so STA-384's rebase changes one function and one bullet per repository. STA-384 sits in the backlog with nobody on it.
- Cost to reverse: low.
- Tags: process, test-tools, sequencing

### STA-397 · step 3 · 2026-12-15

- Question: Which exit statuses does the marks tool use?
- Alternatives: 0, 1 and one status 2 for every result above 1; 0, 1, 2 for a refusal or usage error, 3 for an inconclusive run, and 130 or 143 for a run that a signal stopped.
- Choice: the second, because a script or an agent then tells a typo from a broken run, and the shell's own convention covers a stopped tool.
- Cost to reverse: low, constants and tests.
- Tags: test-tools

### STA-397 · step 3 · 2026-12-15

- Question: How does the tool stop its runner when a signal stops the tool?
- Alternatives: signal only the direct child, pnpm, and trust pnpm to forward the signal; start the runner in its own process group and signal the group; signal every descendant of the tool, wait up to 10 seconds, then SIGKILL the rest.
- Choice: the descendant walk, because a separate process group leaves the terminal's foreground group, where a runner that reads the terminal stops on SIGTTIN, and orphans the runner if the tool dies, while pnpm's forwarding is unverified.
- Cost to reverse: low, one function.
- Tags: test-tools

### STA-397 · step 3 · 2026-12-15

- Question: How does the tool learn that a signal stopped its runner, when pnpm turns a child's death by a signal into exit status 1?
- Alternatives: parse pnpm's stderr line "Command was killed with SIGTERM"; trust the exit status; read the runners' own evidence: a status file that the Vitest marker reporter writes at the run's start and end, Jest's `wasInterrupted` and terminated-worker message, Playwright's `interrupted` results, and a direct child's signal.
- Choice: the runners' evidence, because parsing stderr needs the tool to pipe and relay the runner's output and binds the tool to pnpm's wording, and the exit status hides the signal (probe in plan.md, A7).
- Cost to reverse: medium, one reader per runner.
- Tags: test-tools

### STA-397 · step 3 · 2026-12-15

- Question: Which unmatched test lines count under a test-name pattern, when Playwright leaves the tests that `--grep` filters out of its report?
- Alternatives: count every line, which fails a focused Playwright run on every own line the pattern excluded; skip the own-line check for any run with a pattern, which misses problem 4's case of a focused run of the misnamed test; count a line only when the pattern matches its group and test names joined with spaces.
- Choice: the third, because it keeps problem 4's case and drops only lines the pattern excluded.
- Cost to reverse: low, one condition.
- Tags: test-tools

### STA-397 · step 3 · 2026-12-15

- Question: What do the flag and the run-log row of the run without markers look like?
- Alternatives: for the flag, `--unmarked`, `--without-markers`, `--markers-off`; for the row, a conclusive row; a row whose conclusive cell reads `no: markers off, no mark changed`.
- Choice: `--markers-off`, which reads as the README's phrase, and the `no:` row, because the run changes no mark and a reader must not take it for a marks run. The mode writes its reports under `<tier>-markers-off.json` and no run record, so `--reports` and `--inconclusive` never take it for the tier's run.
- Cost to reverse: low.
- Tags: test-tools

### STA-397 · step 3 · 2026-12-15

- Question: How does the run without markers turn Vitest's `it.fails` off without editing a file?
- Alternatives: Vitest's CLI, which has no `--setupFiles` option; an environment variable read by a committed setup file in every Vitest config, which turbo's strict environment mode drops and which needs every config edited; a generated wrapper config, which must understand every config's projects; a second reporter whose `onInit` appends a setup file to every project's `setupFiles`, passed as an argument after `--`.
- Choice: the reporter, because a probe showed it turns the marker off while each project's own setup still runs, and arguments pass through turbo.
- Cost to reverse: medium, two script files.
- Tags: test-tools

### STA-397 · step 3 · 2026-12-15

- Question: How does the run without markers treat Jest's `it.failing` and Playwright's `test.fail()`?
- Alternatives: for Jest, the CLI option `--setupFilesAfterEnv`, which replaces the config's own list, or a wrapper config in `.scenario-reports/` that requires the package's config and appends a setup file; for Playwright, an auto fixture that resets `testInfo.expectedStatus`, which needs every suite's fixtures edited; read the attempt status and error that the report keeps for an expected failure.
- Choice: the wrapper config for Jest and the report for Playwright, because Playwright already keeps the real failure and counts a timeout as unexpected, so a plain run would show the same outcome (probes in plan.md, A3 and A9).
- Cost to reverse: medium.
- Tags: test-tools

### STA-397 · step 3 · 2026-12-15

- Question: What does the run without markers report for a Vitest known failure whose `beforeEach` hook failed?
- Alternatives: "failing in setup", which needs a way to tell a hook failure from a body failure that Vitest 5 does not offer; "different", with the hook's failure shown.
- Choice: "different", with the failure shown. The outcome never confirms the defect, so R10's goal holds; only the label differs from R10's wording for this one hook. A failing `beforeAll` or file still reports "failing in setup", and so does every Jest hook.
- Cost to reverse: low, once Vitest exposes the phase.
- Tags: test-tools

### STA-397 · step 3 · 2026-12-15

- Question: When does an actual failure match a recorded `# Fails with:` line?
- Alternatives: an exact match of the first line; a prefix match; ordered fragments anywhere, after removing ANSI codes and stack frames and collapsing white space, with each `…` and a trailing `...` as a wildcard.
- Choice: ordered fragments, because the recorded lines on main hold assertion messages before the `expected …` part and elisions in the middle, such as temporary paths, so a stricter match would call most of them different. A different value in any fragment still fails the match.
- Cost to reverse: low, one function.
- Tags: test-tools

### STA-397 · step 3 · 2026-12-15

- Question: Where does R14's profile line go, when neither `skill-profiles/test-changes.md` has a section "Tooling"?
- Alternatives: a new section "Tooling" in each profile; the core profile's "Marks" bullet of section "Tiers", and a new "Marks" bullet in the same section of the apps profile.
- Choice: section "Tiers", because the core profile already names the marks tool there, and a one-line section would split the tool's facts.
- Cost to reverse: low.
- Tags: process, docs

### STA-397 · step 3 · 2026-12-15

- Question: Which core commit does the apps tool's second line name, when core merges by rebase and the branch commit never lands on main?
- Alternatives: the core branch commit; the core pull request while it is open, replaced by the landed commit after core merges.
- Choice: the pull request, then the landed commit, which the shipper writes in step 7.
- Cost to reverse: low, one line.
- Tags: process, test-tools

### STA-397 · step 3 · 2026-12-15

- Question: How many pull requests does the feature ship?
- Alternatives: one per slice and repository, six in all; one per repository with all three slices.
- Choice: one per repository, because the slices touch the same functions and tests, and the owner prefers fewer pull requests over long stacks.
- Cost to reverse: low.
- Tags: process

### STA-397 · step 4 · 2026-12-15

- Question: Probe P5 showed that a Playwright worker which a signal stops leaves no `interrupted` result: the test fails with `Error: worker process exited unexpectedly (code=null, signal=SIGKILL)`, and Playwright's worker ignores a SIGTERM sent to itself. How does the tool tell such a run from a red one?
- Alternatives: contingency C3, which reads Playwright's message for an unexpected worker exit and makes the run inconclusive; leave such a run red, which reports a broken run as failing tests.
- Choice: C3, because a test that a signal stopped proved nothing about the code. The reader takes the signal from the message, and the unit test "logs a run as inconclusive when a signal stopped a Playwright worker" guards it.
- Cost to reverse: low, one pattern in the reader.
- Tags: test-tools

### STA-397 · step 4 · 2026-12-15

- Question: Probe P2 showed that a Playwright spec which fails to load stops the whole run before any test: the report holds no suite, and the error sits in the report's top-level `errors` with the location `<anonymous>` and the importing file named in the message (`… imported from <path>`). How does the reader name the file?
- Alternatives: contingency C2, which takes each top-level error as a load failure of the file that its location or its message names, and "a Playwright spec" when neither names one; ignore top-level errors, which shows a run with no test as passing.
- Choice: C2, with the unit test "reads a Playwright spec that failed to load from the report's errors".
- Cost to reverse: low, one loop in the reader.
- Tags: test-tools

### STA-397 · step 4 · 2026-12-15

- Question: Probe P1 ran the `browser` tier without markers on a probe file with one `it.fails` test, and the browser tier passed the file to the Playwright part too, which answered `Error: No tests found.` in the report's top-level errors. Does that error count as a spec that failed to load?
- Alternatives: count it, which fails every browser run narrowed to Vitest files with status 1; skip Playwright's "No tests found" error, which names no file and stops no test.
- Choice: skip it, because a part that the test files leave without a spec ran nothing that could fail. The unit test "reads a Playwright spec that failed to load from the report's errors" covers both cases.
- Cost to reverse: low, one pattern.
- Tags: test-tools

### STA-397 · step 4 · 2026-12-15

- Question: Probe P3 showed that a jsdom test of the example app cannot load the added setup file, because Vite serves a browser-like environment only the files under the workspace root, and the example app is a workspace of its own. How does the run without markers reach such a test?
- Alternatives: add the setup file's folder to each project's `server.fs.allow` in the reporter's `onInit`; copy the setup file into each package's ignored `.scenario-reports/` folder; refuse the example app's tiers.
- Choice: the `server.fs.allow` entry, because it writes no file and keeps every tier. The integration test "turns it.fails off in a jsdom test, whose setup file Vite serves only when its folder is allowed" failed before the change and passes after it.
- Cost to reverse: low, one line in the reporter.
- Tags: test-tools

### STA-397 · step 4 · 2026-12-15

- Question: What does the run without markers report for a known failure that the runner skipped with no setup error, such as a test under `it.skipIf`, and for a file that failed to load while it holds no known failure?
- Alternatives: report the skipped test as "skipped" and the file as a failure, both of which keep the run from passing; leave both out of the verdict.
- Choice: report both and exit 1, because R11 lets the run pass only when every known failure reads "same" and no other test fails, and neither case confirms anything.
- Cost to reverse: low.
- Tags: test-tools

### STA-397 · step 4 · 2026-12-15

- Question: The plan gives the run without markers one commit per step, from step 8 to step 11. The flag, the Vitest switch, the comparison and the stopped run share one function and one set of tests. Does each step get its own commit?
- Alternatives: four commits, of which the first three hold a mode that compares nothing; one commit for the mode and its tests, and one for its documents.
- Choice: one commit for steps 8 to 11 and one for the documents, because a commit with half a mode would land a flag that reports nothing.
- Cost to reverse: none.
- Tags: process

### STA-397 · step 4 · 2026-12-15

- Question: Decision 18 has the apps tool's second line name the core pull request that the copy comes from. Step 4 opens no pull request. What does the line name until one exists?
- Alternatives: the core branch `chore/sta-397-test-outcomes`; the core head commit, which a later core commit makes stale; leave the old commit 81e84aa6, which no longer matches the copy.
- Choice: the core branch. The shipper replaces it with the pull request, and with the landed commit after core merges.
- Cost to reverse: none, one line.
- Tags: test-tools, process

### STA-397 · step 4 · 2026-12-15

- Question: The brief expected the `--known-reds` check of the `write-scenarios` checker to flag the new `scripts/vitest-markers-off-setup.mjs`, which clears `fails`. The checker flagged it in neither repository. It flags `scripts/vitest-marker-reporter.mjs` at line 42 instead of line 7, because the rewrite moved the `fails` read. Core also shows `e2e-aws/src/failure-record.unit.test.ts:102`, which main holds since STA-359. Does the setup file need a defect comment?
- Alternatives: add a comment that names STA-400 to the setup file; leave the setup file as it is.
- Choice: leave it, because the checker raises nothing there, and STA-400 already tracks the checker's reading of the reporter. The flag on the reporter is the one that main holds, at a new line.
- Cost to reverse: none.
- Tags: test-tools

### STA-397 · step 4 · 2026-12-15

- Question: A Vitest status file names its run by the package folder, two levels above the report. The apps tool and core's `browser` tier write every report in the root's `.scenario-reports/`, so that folder names no package. How does an inconclusive cause name the run?
- Alternatives: the package folder for core's per-package turbo reports and the part's logged command for a part's report; the report's file name everywhere.
- Choice: the folder or the part's command, because each names what a person reruns. Core commit 890783d2 holds the change, and the apps tool copies it.
- Cost to reverse: low.
- Tags: test-tools

### STA-397 · step 4 · 2026-12-15

- Question: Jest writes no expected-failure flag into its report, so the tool reads `it.failing` from the test file's source. Under markers off, a marked test that fails does so as a plain test. How does the run tell a known Jest failure, and does it check that the marker stayed off, as it does for Vitest?
- Alternatives: read the marker from the source at the reported location for every Jest result under markers off, and add no stayed-on check; add a meta flag through a Jest reporter.
- Choice: read the source, and add no stayed-on check. A marker that stayed on turns a failing test into a pass, which reads as "passing" and fails the run with status 1, so the run never confirms a known failure by mistake.
- Cost to reverse: low.
- Tags: test-tools

### STA-397 · step 4 · 2026-12-15

- Question: The plan gives the apps port seven steps with one commit each. Like the core mode, the steps share one tool file and one test file. Does each step get its own commit?
- Alternatives: seven commits; one commit for the tool and its tests, one for the documents and the scenarios' test lines, and one for the marks.
- Choice: three commits, for the same reason as the core mode: the shared code arrives as one copy of core's tool, so a commit with part of it holds a tool that differs from core.
- Cost to reverse: none.
- Tags: process

### STA-397 · step 4 · 2026-12-15

- Question: The apps `integration` tier needs `pnpm build` and `pnpm derive:build-worker` before it runs. The change touches neither the Photos build nor its integration tests. Which part of the tier runs for the marks?
- Alternatives: build Photos and run the whole tier; run the tier through the tool on the new real-runner file alone.
- Choice: the new file alone, with `-- __tests__/integration/scenario-marks-runners.test.ts`, because no other integration test reaches the changed files. The run log names the filtered command.
- Cost to reverse: low, one tier run after a build.
- Tags: test-tools

### STA-397 · step 4 · 2026-12-15

- Question: Probe P4 ran photos-mobile without markers. The Jest wrapper worked under `jest-expo/android`, and every known failure failed, with no unexpected failure and no setup failure. But 26 of 29 known failures read "different", because the recorded lines quote whole objects where Vitest's message elides them as `…(1)`, and join Jest's message lines with ", ". Does the matcher accept those forms?
- Alternatives: treat an elision in the actual failure, and ", " in the recorded one, as matching anything; keep the matcher as R11 and the plan define it, and re-record the lines from the tool's ready lines.
- Choice: keep the matcher, because an elided actual failure cannot confirm the recorded detail, and a loose join would confirm unrelated text. Re-recording the 26 lines is data work outside this feature's slices, so the report asks for a ticket. Core's `APP-DEV-034` reads "different" for a like reason.
- Cost to reverse: low, one function.
- Tags: test-tools, scenarios

### STA-397 · step 6 · 2026-12-16

- Question: The plan's section "A runner that a signal stopped" makes a Vitest status file with the end reason `interrupted` an inconclusive run. Vitest 5.0.5 ends a run that `--bail` cancels after a failing test with that reason, so a red bail run exited 3 and wrote no mark, against R1 and R3. Which runs does the rule keep?
- Alternatives: drop the rule; register a cancel listener in the marker reporter, which Vitest clears at each run's start after the reporters' hooks; record Vitest's bail limit in the status file and read `interrupted` as inconclusive only without one.
- Choice: record the bail limit, because a bail run's tests that ran have real results and the rest are skipped, so the run is conclusive, while every other cancel still makes the run inconclusive.
- Cost to reverse: low, one field and one condition.
- Tags: test-tools

### STA-397 · step 6 · 2026-12-16 — no fourth review after Reviewer C's Jest fix

- Question: Does Reviewer C's apps commit 8d27df6, which changes the Jest rule for a file that fails after its tests ran, need a further review?
- Alternatives: order a fourth review of 8d27df6; skip it, because the fix restores the behaviour that Reviewer B's 669c02e removed by mistake, a unit test and a real-Jest test failed before it and pass after it, and the step-7 tiers exercise it again.
- Choice: skip the further review. Section "Step 6: Second and third reviews" lets the coordinator order one when Reviewer C's fixes change logic; this change is narrow, restores reviewed behaviour, and carries failing-first tests against the real runner.
- Cost to reverse: one short review of one apps commit.
- Tags: review, test-tools

### STA-397 · step 7 · 2026-12-16

- Question: The default `<local CI checks>` are every command of the CI workflows, which include the browser, tier-2, exchange-round and example-app jobs, and the tier runs log rows that need a commit after the runs. Which checks run locally, and on which commit?
- Alternatives: run every CI job locally on the final commit; run the jobs whose inputs the change reaches (tier 1, unit, integration) on the code commit, and the static checks on the final commit, which changes only the run logs, the feature documents and one comment line in the apps tool.
- Choice: the jobs the change reaches, because the change touches only `scripts/`, `packages/cli` tests, `photos` tests and documents, no other job reads those files, and the hosted run at the merge gate runs every job on the final head. Section "Tiers that did not run" of `tiers.md` names each skipped job's trigger.
- Cost to reverse: low, one local run of the skipped jobs.
- Tags: test-tools, ci

### STA-397 · step 7 · 2026-12-16

- Question: The shipper found that the summary of a run without markers counted outcome rows, one per known failure and citing scenario, as known failures: core's unit run printed "40 known failures" for 39 tests. The verdict line "N known failures were not confirmed" counted rows too. What do the two lines count?
- Alternatives: count tests in both lines and name the rows apart when their number differs; count rows and call them outcomes; print both counts always.
- Choice: count tests in both lines, and add "with M outcomes for the scenarios that cite them" only when M differs, so the common case keeps its short line. A test counts as not confirmed when any citing scenario reads other than "same". The unit test "counts each known failure once in its summary, however many scenarios cite it" failed before the fix in both repositories and passes after it.
- Cost to reverse: low, one function.
- Tags: test-tools

### STA-397 · step 8 · 2026-12-16 — review exemptions after the third review

- Question: Do the step-7 records commits and the markers-off count fix need a review before the merge gate?
- Alternatives: order a fourth review of the count fix and the records; exempt the records as records only, and the count fix by the small-fix bullet.
- Choice: exempt all six commits by section "Reviews: judgment over ritual". The records commits change only run-log rows, feature documents and, in apps, one header comment that names core PR #295. The count fix is a small fix outside the review chain: the new unit test "counts each known failure once in its summary, however many scenarios cite it" failed before the fix in both repositories, and the full unit tiers pass after it (core 577/0/0, apps 1377/0/5), with hosted CI still to pass before the ready mark.
- Cost to reverse: one short review of two small commits.
- Tags: review, merge-gate
- Review exemption: ceb3e9b44693 — records only: run-log rows, tiers.md, a decision entry and state lines.
- Review exemption: 7f4ea007408c — small fix outside the review chain; its test failed first and the full unit tier passes.
- Review exemption: 0e7a8e1ed0f3 — records only: a decision entry, state lines, tiers.md and a run-log row.
- Review exemption: 17e0688d5612 — starkeep-apps records only: run-log rows and the tool header comment that names core PR #295.
- Review exemption: cc92ee4e117f — starkeep-apps small fix outside the review chain; its test failed first and the full unit tier passes.
- Review exemption: 1797d2f83b89 — starkeep-apps records only: a run-log row.

### STA-397 · step 7 · 2026-12-19 — rebase onto STA-398

- Question: Core #295 waited for core #294 (STA-398), which merged at 82f66c25 after STA-424 (#301). Does the rebase onto 82f66c25 change any patch of the branch, and does the rebased branch need a new review?
- Alternatives: order a review of the rebased branch; exempt the rebase on the range-diff evidence.
- Choice: exempt the rebase. `git rebase origin/main` replayed all 35 commits from the pre-rebase head c241433f without a conflict; the scenario-marks merge driver and the union merge of `scenarios/run-log.md` merged the shared record files. `git range-diff origin/main c241433f HEAD` shows 33 commits unchanged and 2 changed: 13 (983f811c, "Mark the test-tool scenarios from the cli unit and integration runs") and 16 (a3e3de8e, "Log the cli tiers' runs, and record step 4 done"). In both, only the context lines of `scenarios/run-log.md` changed, because main's new rows now precede the branch's rows; no added or removed line changed. Stable patch IDs agree for the other 33 commits. The branch's added and removed lines in `scenarios/app-lifecycle.md`, `scenarios/test-states.json` and `scenarios/run-log.md` are identical before and after the rebase, and main's entries stay in place.
- Cost to reverse: one review of the rebased branch.
- Tags: rebase, review

### STA-397 · step 7 · 2026-12-19 — tier 3 after the rebase

- Question: The tier-3 trigger in `skill-profiles/test-changes.md` is a change to cloud code, and the branch changes none. Main's new cloud code passed tier 3 under STA-398. STA-397 changes the marks tool that runs tier 3, though: the Vitest status file, the judgement of a run that `--bail` stops, and the setup-error lines. Tier 3 is the only tier that runs with `bail: 1` and with steps of many minutes. Does tier 3 rerun on the rebased head?
- Alternatives: skip tier 3, because the trigger does not match and the unit tier and the real-runner integration test TOOLS-360 cover the tool's `--bail` path; run tier 3 standard through `pnpm scenario-marks aws` on `sktest`.
- Choice: run tier 3 standard through the tool on `sktest`. The tool's verdict on a real cloud run has never run with STA-397's code, and a wrong verdict there would show only on the first tier-3 run after the merge, for another feature. The run also covers main's cloud code on the combined head. The `sktest` stack was torn down, so the run starts with a cold install; `STARKEEP_AWS_TEARDOWN=none` keeps the stack up afterwards.
- Cost to reverse: none; the run only adds evidence.
- Tags: test-tools, tier-3

### STA-397 · step 8 · 2026-12-19 — Review exemptions after the rebase onto STA-398

- Question: Does the rebase of 2026-12-19 onto 82f66c25 need a fresh review, given that it rewrote every reviewed commit?
- Alternatives: order a review of the rebased branch; exempt the rebased review and the commits after it by section "Reviews: judgment over ritual" of the coordinator skill.
- Choice: exempt them. The reviewed head 6daa0a238 became 3e521782 with the same stable patch ID (b482d9af72d2), and the range-diff changes only the context of `scenarios/run-log.md` (decision "rebase onto STA-398" above). 117f2f2d, 92746daa and 1bfba1e6 carry the same stable patch IDs as the exempted 7f4ea007, 0e7a8e1e and ceb3e9b4. 6f89c6c2 holds run records, result marks, test states, tiers.md, decision entries and state only.
- Cost to reverse: low, one short review.
- Tags: process, review

- Review exemption: 83c0b56ce57f — review 3 rebased onto 82f66c25; the reviewed head's patch is unchanged (stable patch ID b482d9af72d2 before and after)
- Review exemption: 117f2f2d42a7 — the rebased 7f4ea007, same stable patch ID 8ef17d11b339; exempted before the rebase as a small fix whose test failed first
- Review exemption: 92746daa3698 — the rebased 0e7a8e1e, same stable patch ID; records only
- Review exemption: 1bfba1e6c77c — the rebased ceb3e9b4, same stable patch ID; records only
- Review exemption: 6f89c6c2f0b3 — run records, result marks, test states, tiers.md, decision entries and state only; no code, test or scenario text changed; first bullet
