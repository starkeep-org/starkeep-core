# STA-397 requirements: test tools report real outcomes

Spec agent `spec-397`, steps 1 and 2, 2026-12-15. The core branch `chore/sta-397-test-outcomes` started at 09131e7b on main 9388948f. The apps branch `chore/sta-397-test-outcomes` of starkeep-apps starts at c97f974 on its main and holds the apps scenarios. Inputs: the request in `state.md`, the developer-operator's friction triage of 2026-12-14 (items C1, C2 and G1), the agents' friction notes it cites, both repositories' `scripts/scenario-marks.mjs`, their tests (`packages/cli/__tests__/scenario-marks.test.ts` in core, `photos/__tests__/scenario-marks.test.ts` in apps), both `scenarios/README.md` files and both run logs. The private notes stay private: this document states each problem in its own words.

## Problems

Every problem affects a contributor: a person or an agent who changes the repository's code and runs its test tools. Most contributors are pipeline agents that read only the tool's exit status or its last line before they report.

1. A contributor who reads the exit status of `pnpm scenario-marks` sees success after a run with failing tests. Evidence: a reproduction on 2026-12-15 fed both repositories' tools a saved Vitest report with one failing test (scratch files in `STA-397-s1/`). Each tool wrote the failing mark and a conclusive row `1/1/0`, then exited 0. Both tools end with `log("yes"); return 0;` (core `scripts/scenario-marks.mjs:1094-1095`, apps `scripts/scenario-marks.mjs:1166-1167`). The apps run log holds such a run at line 35 (2026-12-12, `9814e79`, unit, `2405/8/5`, conclusive), and an agent reported its exit status 0. Core's run log holds four conclusive red rows of the same kind (lines 16, 20, 23 and 34). The test helper of core's tool asserts exit status 0 for every saved-report run, red ones included (`packages/cli/__tests__/scenario-marks.test.ts:98`).
2. A contributor whose run broke or was stopped also sees exit status 0. A run in which a part writes no report, or whose runner exits above 1, takes the inconclusive path, which returns 0 (core `:971-979`, apps `:1043-1051`; code reading). On 2026-12-09 an agent stopped a cloud run's test processes with SIGTERM; the tool then wrote failing marks for three scenarios and a conclusive row `4/1/81` and exited 0, so the agent discarded the marks by hand (agent report in the coordinator's friction notes). Hypothesis on the cause: the runner caught the signal and exited 1, which the tool reads as an ordinary red run.
3. A contributor whose cited test file fails to load sees a clean run. Evidence: the same reproduction fed core's tool a report in the shape of Vitest's JSON report for a file that fails to import (a failed file with a message and no test results). The tool printed `0 marks changed; 0 test lines without a result in files that ran; run 0/0/0` and exited 0, so neither the file's error nor its two cited test lines appeared. Whether Vitest writes exactly this shape is assumption A5.
4. A contributor who cites a test name with the wrong separator between its group names gets no useful signal before the final full run. Vitest joins group names with ">", Jest with "›". In a past feature, eleven new test lines in starkeep-apps joined Vitest names with "›"; the checker accepted them, and the shipper's full marks run was the first to list them (agent report of 2026-12-11). The reproduction above shows why: the tool lists the line as `no result for pkg/a.test.ts › group › named`, names neither the runner's actual name `group > named` nor which lines the branch added, and exits 0.
5. A contributor cannot check whether a known failure still fails for its recorded reason without a throwaway script. The standard asks for "a separate run with the expected-failure markers turned off" that records each actual failure on a `# Fails with:` line (`scenarios/README.md`, section "Result marks"). No tool does this in either repository: neither tool nor any test setup has a switch that turns the markers off. In one feature, every batch agent and reviewer wrote a script that stripped the markers, ran the tests, compared the messages and restored the files; one comparison found a test that failed in setup only when its whole file ran (agent report of 2026-12-11).
6. A contributor sees a timeout confirm a known defect. A phone test of starkeep-apps, marked with Jest's `it.failing`, ran past Jest's 5-second limit; Jest counted the timeout as the expected failure, and the test ran on into the next one. CI on apps PR #93 failed on `2cc2860` and `50fa4d7` for this reason (agent report of 2026-12-11). `photos-mobile/jest.config.cjs:17` now sets `testTimeout: 30_000`, which makes the symptom rarer but still lets a timeout count as the defect.

### Criteria already satisfied

The owner asked for a check of already-satisfied criteria before any change. Findings, by code reading on the two branch bases and the reproduction above:

- A run whose test runner writes no report at all already fails with exit status 2 (core `:898-904`, apps the same), and a part that writes no report already gets its own message, `<part> wrote no report`, apart from any test-name listing (core `:971-979`). G1's "separate message for a missing report" holds for that case; it does not hold for a file that fails to load (problem 3).
- The tool already lists every cited test line whose file ran without its test, on a focused run too (core `:1022-1025`; `scenarios/README.md`, section "Tooling"). G1's listing exists; its signal does not (problem 4).
- The project rules already ask a contributor to run each tier through the tool after each test run (`feature-pipeline/briefs/agent-rules.md` on main, section "Skills"). G1's "print unmatched names before the shipper's full run" needs no new rule, only a signal that the first focused run cannot miss.
- An inconclusive run already changes no mark (both tools). Only its exit status is wrong (problem 2).
- No requirement of C1 or C2 is satisfied otherwise.

## Goals

- The exit status of `pnpm scenario-marks` tells a red run, a green run and an inconclusive run apart, in both repositories, after the tool has saved the run's results.
- A contributor learns at the first focused run that a test line the branch added matches no test, with the runner's name for the test when one is close.
- A contributor runs the known failures without their markers with one command and sees, test by test, whether each still fails for its recorded reason. A timeout, a setup failure or a pass never confirms a defect.

## Non-goals

- Item C3 of the triage: an expected failure that keeps a green cloud run's stack up. The triage keeps it as a regression case for the cloud harness.
- Items G2 and G3 of the triage, which belong to the coordinator's tooling.
- A checker rule that refuses a wrong separator. The checker is a copy of the `write-scenarios` skill's checker, and STA-384 replaces both copies; a checker change belongs in the skill.
- Moving the run log or replacing a checker copy, which STA-384 does.
- Reading the reason of an expected failure in an ordinary marked run. Vitest and Jest report a marked test that fails as passed, with no failure message (assumption A1), so only the run without markers can compare reasons.
- Writing `# Fails with:` lines from the run without markers (decision 3). The tool prints each observed failure in the line's form for the contributor to copy.
- A run without markers of a cloud tier or of the apps `android` tier (decision 4).
- A change to any test's time limit.

## Requirements

Each requirement applies to both repositories' marks tools, `scripts/scenario-marks.mjs` in starkeep-core and in starkeep-apps, unless it names one. The apps tool stays a copy of core's shared parts.

### Exit status of a marks run

- R1. After a conclusive run that holds an unexpected result, the tool writes the marks, the stored test states and the run-log row as today, then exits with status 1, and its last line says that the run failed. An unexpected result is a failing test without an expected-failure marker, a marked test that passes, or a runner exit status of 1 while no test in the reports failed. The rule holds for a run of a tier, for `--reports` of saved reports and for `--dry-run`.
- R2. After a conclusive run in which every test passes, is skipped, or fails under an expected-failure marker, and no test line of R6 lacks a result, the tool exits with status 0.
- R3. A run is inconclusive when a part writes no report, when the runner exits above 1, when a signal stops the runner, even when the runner then exits 1, or when a signal (SIGINT or SIGTERM) stops the tool itself. After an inconclusive run the tool changes no mark and no stored test state, logs a row `no: <cause>`, and exits with a status above 1. When a signal stops the tool, the tool stops its runner first, then logs the row. The last line names the cause.
- R4. `--inconclusive "<reason>"`, which logs a verdict a person reached, keeps exit status 0, because the tool did what it was asked. No scenario covers this unchanged behaviour; the existing test "logs an inconclusive run and changes no mark" guards it.

### Test lines that no result matches

- R5. A cited test file that fails before any of its tests runs, such as a file that fails to import, gets one message with the file and its error. The tool lists none of the file's test lines as unmatched names, changes no mark of a scenario whose tests sit only in that file, and exits with status 1.
- R6. A test line that the branch added or changed since its merge base with `main`, whose file ran and whose test has no result, gets listed apart from other unmatched lines, and the run exits with status 1 even when every test passed. The tool finds the merge base by the rule it already uses for rebased marks (`scenarios/README.md`, section "Tooling"). When no merge base resolves, the tool says so and treats every line as inherited.
- R7. For each line of R6, when the same file reports a test whose name differs from the cited name only in the separator between group names, the tool prints that name as the runner reports it.
- R8. A test line that the branch did not change and that no result matches gets listed as today and leaves the exit status alone.

### Known failures without their markers

- R9. A mode of the tool runs a tier, or the part that `--filter` and the test files after `--` select, with the expected-failure markers turned off: Vitest's `it.fails`, Jest's `it.failing` (apps) and Playwright's `test.fail()` run as plain tests. The mode runs every test of each file it runs.
- R10. For each marked test the mode reports one outcome, by comparing the actual failure with the `# Fails with:` line that the test's scenario records for it:
  - "same" when the actual failure matches the recorded one;
  - "different", with both failures;
  - "timed out", when the test ran past its time limit;
  - "failing in setup", with the setup failure, when a hook or the file failed before the test's body;
  - "passing", which says that the known defect may be fixed;
  - "not recorded", with the observed failure in the form of a `# Fails with:` line, when the scenario has no line for the test.

  A timeout or a setup failure is never "same", even when the recorded line describes a timeout. A test without a marker that fails gets reported as an unexpected failure. The plan defines the match: at least it ignores the truncation of a recorded failure that ends in "…" and differences of white space.

- R11. The mode exits with status 0 only when every marked test reports "same" and no other test fails. It exits with status 1 otherwise, and with a status above 1 when the run is inconclusive by R3.
- R12. The mode changes no mark, no stored test state, no scenario file and no test file. After the mode ends, even when a signal stops it, the working tree differs from its state before the run only by the run-log row. The mode logs one row that names the run as one without markers and as changing no mark, because the standard logs every run (`scenarios/README.md`, section "Result marks").
- R13. The mode refuses, before any test runs and with a status above 1 and the reason, a cloud tier (core: `aws`, `aws-custom-domain`, `example-app-e2e-cloud`; apps: `aws`), the apps `android` tier, and runner arguments that select tests by name, such as `-t` or `--grep`.

### Documentation

- R14. Section "Tooling" of both `scenarios/README.md` files states the exit statuses, the listing of R5 to R8, and the mode with its refusals. Section "Tooling" of both `skill-profiles/test-changes.md` files names the exit statuses beside the marks line.

## Assumptions

The repositories have no `<system constraints>` document (neither profile names one, and neither `docs/` folder holds one), so each assumption goes to the planner to confirm by a probe or a source reading.

- A1. Vitest's and Jest's JSON reports show a marked test that fails as passed, with no failure message. Basis: the comment of core's tool at `:37-41` for Vitest, the apps README's "Tooling" section for Jest, and the CI failure of apps PR #93. Problem 6 depends on it.
- A2. The tool can tell that a signal stopped its runner. `spawnSync` returns the signal when the runner dies by it, but a runner that catches SIGTERM and exits 1 hides it, and the tool's synchronous wait cannot run a signal handler of its own until the runner ends. R3 may need the tool to wait on its runner asynchronously.
- A3. Each runner can turn its markers off without an edit to a test file, such as through a setup file that maps `it.fails` to `it` under an environment variable. When a runner allows only a source edit, R12 requires a restore that survives a signal.
- A4. Vitest's and Jest's JSON reports tell a timeout and a hook failure apart from an assertion failure, by message text or by a field.
- A5. Vitest's JSON report shows a file that fails to load as a failed file with a message and no test results, the shape the reproduction of problem 3 used. Jest and Playwright report such a file in a way the tool can read.
- A6. Turbo and `pnpm --filter … exec` pass the runner's exit status 1 through unchanged, so R1's "runner exit status 1" reaches the tool.

## Corner conditions

No `<system constraints>` document exists, so the sweep covers the conditions this feature meets:

- A turbo tier exits 1 when a non-test task fails inside a test script, with no failed test in the reports. R1 counts it as an unexpected result.
- `--dry-run` writes nothing but keeps the exit status of R1 to R3.
- A shallow clone or a branch whose `main` refs share no history resolves no merge base. R6 then treats every line as inherited and says so.
- A rebased branch: R6 uses the newest merge base, as the rebase rule for marks does, so lines that `main` gained during a rebase count as inherited.
- The same test cited by two scenarios with different `# Fails with:` lines: R10 reports the outcome per scenario. The plan confirms the report's form.
- A marked test defined in another file than the cited one, such as core's cloud journey: R13 refuses the cloud tiers, so the mode never meets it.
- The apps tool's second line names the core commit it copies. Core merges by rebase, so the commit on the core branch is not the one on `main`; the apps change updates the line after core's change lands, or names the core PR.
- Existing tests assert exit status 0 for red runs (core `scenario-marks.test.ts:98`, and the apps test's equivalent). R1 makes those assertions wrong, and the implementation changes them.

## Overlap with STA-384

STA-384 (Backlog) gives each branch its own run-log file in both repositories, replaces both checker copies with the skill's version, and makes the marks tool write each run to the branch's file. This feature moves no run log and replaces no checker copy. It touches files that STA-384 also changes:

- `scripts/scenario-marks.mjs` in both repositories: R3 and R12 add rows through the tool's single logging function, which STA-384 points at the branch's file.
- Section "Tooling" of both `scenarios/README.md` files (R14), whose run-log bullets STA-384 rewrites.
- The tool's tests in both repositories.

Either feature can land first. The second one rebases onto the first and resolves conflicts in the logging function and in section "Tooling". The planner sequences the two.

## Slices

1. Exit status: R1 to R5 and their part of R14, in both repositories.
2. Changed test lines: R6 to R8 and their part of R14.
3. Known failures without their markers: R9 to R13 and their part of R14.

Each slice can ship alone. The planner may combine them into one pull request per repository.

## Owner questions

None. Decisions 1 to 5 in `decisions.md` record the small questions this step answered.

## Scenarios

Core's scenarios live in `scenarios/test-tools.md` (prefix `TOOLS`) on this branch. The apps scenarios live in `scenarios/test-tools.md` (prefix `APPS-TOOLS`) on starkeep-apps branch `chore/sta-397-test-outcomes`, numbered alike, so `TOOLS-363` and `APPS-TOOLS-363` state the same behaviour for each repository's tool. Both READMEs gain the file and the actor "contributor" (decisions 1 and 2).

| Requirement | Scenarios                                              |
| ----------- | ------------------------------------------------------ |
| R1          | TOOLS-360, APPS-TOOLS-360                              |
| R2          | TOOLS-361, APPS-TOOLS-361                              |
| R3          | TOOLS-362, APPS-TOOLS-362                              |
| R4          | None: unchanged behaviour that an existing test guards |
| R5          | TOOLS-365, APPS-TOOLS-365                              |
| R6          | TOOLS-363, APPS-TOOLS-363                              |
| R7          | TOOLS-363, APPS-TOOLS-363                              |
| R8          | TOOLS-364, APPS-TOOLS-364                              |
| R9          | TOOLS-366, TOOLS-367, APPS-TOOLS-366, APPS-TOOLS-367   |
| R10         | TOOLS-366, TOOLS-367, APPS-TOOLS-366, APPS-TOOLS-367   |
| R11         | TOOLS-366, TOOLS-367, APPS-TOOLS-366, APPS-TOOLS-367   |
| R12         | TOOLS-368, APPS-TOOLS-368                              |
| R13         | TOOLS-369, APPS-TOOLS-369                              |
| R14         | None: documentation, which review checks               |
