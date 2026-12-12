# STA-359 decisions

### STA-359 · step 3 · 2026-12-11 — D1

- Question: What does a test assert for the 99 rows whose scenarios carry `# Intent: unclear`?
- Alternatives: assert the scenario as written, which states the recommended behaviour; keep those rows on their `# Review:` lines until the owner answers each question.
- Choice: assert the scenario as written, because the owner asked for tests now, and most claims, such as raw error text or a missing message, fail under every option the questions offer. A later answer that picks another behaviour changes the test and the `# Defect:` text in the same commit as the scenario.
- Cost to reverse: low; an answer touches one scenario and one test.
- Tags: scenarios, tests

### STA-359 · step 3 · 2026-12-11 — D2

- Question: What happens to a passing test that asserts the failure a suspected defect line claims, such as `apps/admin-web/__tests__/integration/daemon-pinned.test.ts` for APP-LIFE-060?
- Alternatives: rewrite the test's assertion to the scenario's outcome under the expected-failure marker; keep the test and add a second, correct test beside it.
- Choice: rewrite, because section "Write tests" of the `test-changes` skill forbids asserting today's output, and a kept wrong test would break as soon as the fix lands. For APP-LIFE-063 the implementer first looks for a recorded reason to retire the port, and raises an owner question if one exists.
- Cost to reverse: low.
- Tags: tests

### STA-359 · step 3 · 2026-12-11 — D3

- Question: How does a confirmed row get its `fails as expected` mark, when Vitest's JSON report shows an `it.fails` test as passed?
- Alternatives: teach `scripts/scenario-marks.mjs` to recognise expected-failure tests and take the defect from the scenario's `# Defect:` line; write those marks by hand; wrap every confirming test in a helper that reports a custom status.
- Choice: teach the tool (batch B1), because the README forbids hand edits to marks the tool writes, and a helper would replace the profile's `<expected-failure marker>` (`it.fails`). The tool also turns an expected failure that passes into a failing mark, so a fix shows at once.
- Cost to reverse: low; the change stays inside the marks tool and its tests.
- Tags: tooling, scenarios

### STA-359 · step 3 · 2026-12-11 — D4

- Question: Where does starkeep-apps get its marks tool, which its README requires with the first `# Test:` lines?
- Alternatives: batch B7 in the apps PR, copied from core after B1; a separate apps PR before the test batches; postpone `# Test:` lines in apps.
- Choice: B7 in the apps PR, because the README ties the tool to the first test lines, and a separate PR would add a level to a stack that already waits on #91. The copy reads Vitest, Jest, Playwright and JUnit reports, because the apps batches run all four.
- Cost to reverse: low.
- Tags: tooling, process

### STA-359 · step 3 · 2026-12-11 — D5

- Question: Do the four STA-95 rows (APP-LIFE-289, APP-LIFE-290, APP-LIFE-291, APP-LIFE-295), which name parts of the own-address feature that STA-95 still builds, belong in this feature?
- Alternatives: test them here in B5; leave them to STA-95 PR 6.
- Choice: test them here, because the owner asked for every suspected defect, and APP-LIFE-289's cited test already asserts the claimed gap. STA-95 PR 6 then turns the expected failures into passes. The branch that merges second rebases over the shared admin-web test file.
- Cost to reverse: low; four rows move to STA-95.
- Tags: tests, collision

### STA-359 · step 3 · 2026-12-11 — D6

- Question: Which tier tests a row whose full scenario needs a cloud or a device, but whose claimed failure sits in code that a unit test reaches?
- Alternatives: the unit tier with a `# Coverage: partial.` line; the tier that covers the whole scenario.
- Choice: the unit tier, by rule 1 of section "Choose and run a tier" of the `test-changes` skill: run the cheapest tier that observes the claim. Only BYTES-038 and PHOTOS-LIB-076 need tier 3, because only the real Lambda shows the request-size limit.
- Cost to reverse: low; a row can gain a slower test later.
- Tags: tests, environments

### STA-359 · step 3 · 2026-12-11 — D7

- Question: How does a ticket that carries several rows close?
- Alternatives: close when every row is disconfirmed; close per row by splitting the ticket.
- Choice: close only when every row is disconfirmed, and otherwise comment with each row's result, because splitting 13 tickets adds tickets to a Linear workspace near its free limit.
- Cost to reverse: low.
- Tags: tickets

### STA-359 · step 4 · 2026-12-11 — D8

- Question: How do several batch implementers write to one feature branch?
- Alternatives: one implementer per repository at a time; each batch on its own branch and worktree, landed on the feature branch by a fast-forward push.
- Choice: own branch per batch, fast-forward push after a rebase, and one results file per batch in `pipeline/sta-359/results/`, because 17 batches in series would take most of a day. Each push still has one writer, and git refuses a non-fast-forward push.
- Cost to reverse: low.
- Tags: process

### STA-359 · step 4 · 2026-12-11 — D9

- Question: What `# Result:` line does a new `# Test:` line carry before the shipper's marks run?
- Alternatives: `# Result: not run yet`; leave the scenario edits to the shipper; relax the checker.
- Choice: `# Result: not run yet`, by step 5 of the `write-scenarios` skill. The checker refuses a `# Test:` line without a `# Result:` line, and the shipper replaces the mark at step 7.
- Cost to reverse: none.
- Tags: scenarios

### STA-359 · step 4 · 2026-12-11 — D10: (moved from results/B1.md)

- Question: What mark does a cited test get when it fails as expected but its scenario has no `# Defect:` line, and which defect does a scenario with several `# Defect:` lines name?
- Alternatives: leave the mark as it stands, or stop the run; name every defect.
- Choice: a plain failing mark, `test N fails as expected, and the scenario names no defect`, which turns into the `fails as expected` mark with its original date once the line is added; with several `# Defect:` lines the mark names the first, because the standard's mark names one defect.
- Cost to reverse: low.
- Tags: scenarios, tooling

### STA-359 · step 4 · 2026-12-11 — D11

- Question: Where do the B8 rows that the unit tier cannot exercise go?
- Choice: PHOTOS-IMPORT-009 joins B17 (local stack with a real watched folder). PHOTOS-IMPORT-044 (needs a test-only seam that injects the video tools into the derivation worker) and PHOTOS-IMPORT-045 (the Storage page and the original's eviction live in core's admin-web and residency code) go to a new batch B20 for rows that need a seam or a cross-repository test, planned once the other batches land.
- Alternatives: leave all three as not exercisable.
- Cost to reverse: low.
- Tags: process

### STA-359 · step 4 · 2026-12-11 — D12

- Question: How does step 7 mark the five rows whose tests live in `example-app/web` (APP-DEV-010, 034, 110, 128, 129), which no marks-tool tier runs?
- Alternatives: add an `example-app-unit` tier to `scripts/scenario-marks.mjs` and the README's tier table; mark them from a saved report with `--reports`.
- Choice: add the tier, because a saved report is a one-off and the next change to those tests would face the same gap. The shipper adds it before the step 7 marks run, with a test in `packages/cli/__tests__/scenario-marks.test.ts`.
- Cost to reverse: low.
- Tags: scenarios, tooling

### STA-359 · step 4 · 2026-12-11 — D13

- Question: Do the decisions that batch implementers recorded in their results files' "Notes" stand?
- Choice: yes, as written, for B3 (assertions on unclear scenarios match only the stable part of the wanted wording), B7 (the tool's tests sit in `photos/__tests__/`; the JUnit helper names its test with a printed line) and B9 (page-level tests for PHOTOS-LIB-017, 018, 019 and 066; a new caption test file). Each batch's reviewer may overturn one in its review. The `# Fails with:` line joins names the way the repository's `# Test:` lines do: `>` in core, `›` in apps.
- Alternatives: copy each into its own entry here.
- Cost to reverse: low.
- Tags: process

### STA-359 · step 4 · 2026-12-11 15:47 — D14: RESIDENCY-036's Then rules out the false reason

- Question: Does the extension of RESIDENCY-036's `Then` by reviewer rev-359-b5b6 ("without saying that the cloud could not be shown to hold it", `review-b5-b6.md`, section "Fixed") stand, although the scenario carries `# Intent: confirmed`?
- Alternatives: revert the `Then` and record STA-189 as disconfirmed, because today's report already counts the original among the files kept; raise an owner question.
- Choice: the extension stands, without an owner question. The scenario's `Given` says that the cloud holds a verified copy, and its title says that the original stays although the cloud copy is safe, so a report that says the cloud could not be shown to hold the file states something false. The edit adds no capability and changes no rule about which files stay. Error presentation is a small question under section "Functional questions" of `development-process`.
- Cost to reverse: low; one clause and one test assertion.
- Tags: scenarios

### STA-359 · step 4 · 2026-12-11 15:47 — D15: New test files for the face settings (moved from results/B11.md)

- Question: Where do the B11 tests sit?
- Alternatives: the plan's two files with stubbed status answers, which cannot show a fix in the routes.
- Choice: new files. The plan's `photos/__tests__/settings-menu.test.tsx` tests the gear menu, which does not hold the face settings. PHOTOS-PEOPLE-052 and 064 sit in `photos/__tests__/vision-panel-settings.test.tsx`, which runs the panel over the real routes. PHOTOS-PEOPLE-061 sits in `photos/__tests__/vision-scan-publish.test.ts`, because its in-thread worker mock would change every test in another file. PHOTOS-PEOPLE-063 joins B10's `photos/__tests__/vision-people-view.test.tsx`.
- Cost to reverse: low.
- Tags: tests

### STA-359 · step 4 · 2026-12-11 15:47 — D16: The album page tests get their own file (moved from results/B13.md)

- Question: Where do the B13 tests sit?
- Alternatives: helper-level tests in the plan's `photos/__tests__/public-share-client.test.ts`, with `# Coverage: partial.` on every row.
- Choice: a new file, `photos/__tests__/public-album-page.test.tsx`, because the planned file is a Node test of the request helpers, and the rows' outcomes are on the rendered page.
- Cost to reverse: low.
- Tags: tests

### STA-359 · step 4 · 2026-12-11 15:47 — D17: Restack onto core #285 and apps #91 after their rebase

- Question: From which commits does each branch restack onto the new STA-356 heads?
- Alternatives: the old base `fc48a6a5` that `handoff/4.md` names for core; the old STA-356 head.
- Choice: the old STA-356 heads. `fc48a6a5` is a core `main` commit, and a rebase from it would replay STA-295's and STA-356's old commits. Core: `git rebase --onto 56fac5ba 9465584f`, pre-rebase head `c23925ee`, 72 commits. Apps: `git rebase --onto 18b64a7 e0eda6a`, pre-rebase head `32a3bf1`, 61 commits. `git range-diff` marks all 72 and all 61 commits `=`, and the sorted added and removed lines of each whole branch diff are identical before and after. `idcheck.sh` finds no missing scenario ID in any file of either repository, against the new base and against the pre-rebase head, so the STA-360 fault did not occur.
- Cost to reverse: none.
- Tags: process

### STA-359 · step 4 · 2026-12-11 15:47 — D18: A core scenario holds the PHOTOS-IMPORT-045 test

- Question: Which scenario cites the core test of STA-206, given that a `# Test:` line takes a path inside its own repository?
- Alternatives: no scenario in core, with a note on PHOTOS-IMPORT-045 alone; a new core scenario.
- Choice: a new core scenario, RESIDENCY-145, marked `# Intent: unclear F81`, because the platform owns the behaviour and the marks tool then tracks the test. PHOTOS-IMPORT-045 names the defect and points to it. The intake expected no new scenario ID; 145 is one above the highest RESIDENCY number in any branch's history.
- Cost to reverse: low.
- Tags: scenarios, tests

### STA-359 · step 4 · 2026-12-11 16:39 — D19: One unmarked run collects both verdicts (moved from results/B18.md)

- Question: How do the two B18 tests get their unmarked run?
- Alternatives: one run per unmarked test.
- Choice: one run with `--bail=0`, so the run collects both verdicts and the later steps still run. A full run takes about 43 minutes.
- Cost to reverse: none.
- Tags: tests, environments

### STA-359 · step 4 · 2026-12-11 16:39 — D20: The teardown of sktest runs by hand

- Question: How does `sktest` come down, when the suite skips its teardown after any failed step, and both unmarked tests fail?
- Alternatives: a second, marked run with the suite's own teardown; leave the stack up.
- Choice: run the suite's own command by hand, `scripts/teardown-bootstrap.sh --yes --delete-backups --prefix sktest --region us-west-2` with the run's `STARKEEP_DIR`, because the brief ends the `sktest` session with a full teardown and grants one run. A `--dry-run` before the run and another before the teardown listed only `sktest` resources. Both kept the live user pool and identity pool, skipped the DSQL cluster of `sktest95`, and shared no ID with `~/.starkeep/config.json`.
- Cost to reverse: low; the next run installs the stack again.
- Tags: environments, process

### STA-359 · step 5 · 2026-12-11 16:53 — D21: Eight unclear scenarios keep an outcome that their question does not recommend

- Question: D1 says that each unclear scenario states the recommended behaviour. Eight rows state another option of their question: DRIVE-035 (Q25) and DRIVE-044 (Q28) in core, and PHOTOS-IMPORT-017 (Q6), PHOTOS-IMPORT-043 (Q11), PHOTOS-LIB-014 (Q16), PHOTOS-LIB-061 (Q22), PHOTOS-MOB-082 (Q56) and PHOTOS-SHARE-061 (Q91) in apps. What do their tests assert?
- Alternatives: rewrite the eight scenarios and tests to the recommendations now; keep the scenarios and tests, with a `# Note:` line that names the recommendation.
- Choice: keep both, with the note that review rev-359-b2b3 gave the two core rows. The owner's question lists quote these scenarios as one of the options, and each row stays a defect under both outcomes, because today's behaviour matches neither. The commit that records an answer rewrites the scenario, the test and the `# Defect:` text where the answer picks the recommendation.
- Cost to reverse: low; eight scenarios and their tests.
- Tags: scenarios, tests

### STA-359 · step 5 · 2026-12-11 16:54 — D22: Reviewer B reads a sample

- Question: How much does Reviewer B read, after one reviewer has read each batch?
- Alternatives: a full second read of the 146 rows; no second review.
- Choice: a sample of at least 20 confirmed rows over all batches, plus every commit that a reviewer made, the marks tools, the disconfirmed row and the row that nothing can exercise. The change adds tests and scenario lines and no production code, and no reviewer overturned a verdict, so a full second read costs more than the risk warrants. The reviewers' own commits had no reader yet. An overturned verdict in the sample widens the read to the rest of its batch.
- Cost to reverse: low; one more review.
- Tags: process, review
- Author: coordinator

### STA-359 · step 6 · 2026-12-11 17:38 — D23: Vitest itself names the expected-failure marker

- Question: How does the marks tool learn that a Vitest test carries `it.fails`, when another file defines the test or a condition picks the marker?
- Alternatives: search more source files for the marker; move the two journey tests into the test file; add a reporter that writes the marker into the report.
- Choice: the reporter, because Vitest knows the marker of every test, however the test is defined. Reading the source stays only for Jest and for the report of a hand run.
- Cost to reverse: low; one small file and one line in each copy of the tool.
- Tags: scenarios, tooling

### STA-359 · step 7 · 2026-12-11 17:44 — D24: An inconclusive run changes no mark

- Question: What happens to the marks when the tool itself judges a run inconclusive, because a part wrote no report or the command exited above 1? The browser runs on c9fbb607 and 82e874d4 were such runs, and 20 marks on main cite them.
- Alternatives: keep writing marks for the parts that reported; write nothing.
- Choice: write nothing, because the standard says that an inconclusive run changes no mark. Both copies of the tool only logged the verdict and wrote the marks anyway. The Playwright shell part never wrote a report, because `packages/app-client/playwright.shell.config.ts` lacked the JSON reporter that the tool relies on; the config now adds it. The commit discards the 20 marks and 31 test states that those two runs wrote, as the README asks after an inconclusive run, and the next full browser run writes them again.
- Cost to reverse: low; one condition in each copy of the tool.
- Tags: scenarios, tooling

### STA-359 · step 7 · 2026-12-11 18:50 — D25: An expected failure does not stop the journey's teardown

- Question: The extended core run on 83205b52 passed all 171 tests, and the suite still left `sktest` up. Does the suite or the marker change?
- Alternatives: run the two steps outside the journey; tear down by hand after every extended run until STA-164 and STA-193 are fixed.
- Choice: the suite. Vitest turns an `it.fails` failure into a pass only after the `afterEach` hooks ran, so the journey's hook counted both expected failures as failed steps. `stepFailedRun` in `e2e-aws/src/failure-record.ts` now reads the marker, and it also counts an expected failure that passes. The stack came down by hand, after a dry run that listed only `sktest` resources. The apps journey then runs with `STARKEEP_AWS_TEARDOWN=all` instead of the standard `none`, because it shares the journey and shows that the teardown now runs.
- Cost to reverse: low; one function and its call.
- Tags: tests, environments

### STA-359 · step 7 · 2026-12-11 19:48 — D26: The rebase onto main needs no new tier run

- Question: #285 merged, so the core branch moved from 56fac5ba to `main` at 391985a6. Do the tiers run again?
- Alternatives: run every tier again; keep the results.
- Choice: keep the results. The trees of 56fac5ba and 391985a6 are equal. `git range-diff` reports all 94 commits as equal, and the branch's tree before the rebase (c00d03eb) equals the tree after it (617c6873). The scenario ID check found no missing ID in any file. The marks keep the commits that the tests ran on, and those commits are no longer on the branch.
- Cost to reverse: low; a new run of the tiers.
- Tags: tests, process

### STA-359 · step 8 · 2026-12-11 19:55 — D27: The commits after review C need no further review

- Question: Do the shipper's ten commits after the third review need another review before the merge?
- Alternatives: a fourth review of these commits; an exemption for each commit.
- Choice: an exemption for each, because the coordinator read every code and documentation change among them, and no change touches the product's code.
- Cost to reverse: low; a later review reads about 120 changed lines.
- Tags: process, review
- Author: coordinator
- Review exemption: b641b87d9a9264d2 — the rebase onto main changed no patch: `git range-diff` shows all 94 commits equal (D26)
- Review exemption: 4cf5cd7aec459eb2 — two comments that name STA-364
- Review exemption: c3a1de3fa89dbf17 — marks that the tool wrote
- Review exemption: e48ab092f62f1842 — small fix outside the review chain (section "Reviews: judgment over ritual"); one function with four tests, and the apps cloud run after it tore its stack down by itself
- Review exemption: 4e491ea7dd514a54 — marks that the tool wrote
- Review exemption: 4ab3047553f4edbd — copies two questions with their reviewed text into the repository questions
- Review exemption: 2b2c6fbb5844b577 — one line of the test profile, read by the coordinator
- Review exemption: a1e6007fe84bcd95 — one sentence of the agent rules, read by the coordinator
- Review exemption: 2be08b7a3b9ad96a — small fix outside the review chain (section "Reviews: judgment over ritual"); one new test, and the new tier ran on 0e63bd4a with 230 passes
- Review exemption: 2afb89df8836a6fc — small fix outside the review chain (section "Reviews: judgment over ritual"); three tests assert the new behaviour, and the unit tier passes on 0e63bd4a
