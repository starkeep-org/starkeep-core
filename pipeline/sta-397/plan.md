# STA-397 Test tools report real outcomes: plan

Planner `plan-397`, step 3, 2026-12-15. Inputs: `requirements.md` (R1 to R14, A1 to A6, three slices), `decisions.md` (decisions 1 to 5), the scenarios `TOOLS-360` to `TOOLS-369` in this repository and `APPS-TOOLS-360` to `APPS-TOOLS-369` in starkeep-apps, both repositories' `scripts/scenario-marks.mjs` and their tests, and local probes run on 2026-12-15 with Vitest 5.0.5, Jest 29.7.0, Playwright 1.65.0, turbo 2.10.5 and pnpm 10.20.0. The core branch starts at bfd9113b and the apps branch at 030c4baf.

## Problems

The numbers follow section "Problems" of `requirements.md`.

1. A contributor sees exit status 0 after a run with failing tests.
2. A contributor sees exit status 0 after a run that broke or that a signal stopped.
3. A contributor whose cited test file fails to load sees a clean run.
4. A contributor whose new test line uses the wrong group separator learns of it only at the shipper's full run.
5. A contributor cannot check whether a known failure still fails for its recorded reason without a throwaway script.
6. A contributor sees a timeout confirm a known defect.

## Design

The design keeps both tools one program with three phases: run the runner, read the reports, then write marks or, in the new mode, compare known failures. Each choice below names its alternatives.

### Exit statuses

- The tool exits with one of five statuses. Status 0 means a conclusive run with only expected outcomes. Status 1 means a conclusive run with an unexpected result (R1), a file that failed to load (R5), a branch's own test line without a result (R6), or a run without markers that did not confirm every known failure (R11). Status 2 means a refusal or a usage error before any test runs, as today. Status 3 means an inconclusive run (R3). Status 130 or 143 means a signal stopped the tool (R3).
- Alternatives: one status 2 for every result above 1; statuses 2 and 3 as chosen. The pick keeps "the tool refused" apart from "the run happened and proved nothing", so a contributor's script tells a typo from a broken run. Decision 8 logs it.
- The last line of every run states the verdict in words: "The run failed: …", "The run passed.", "The run was inconclusive: <cause>." or "Stopped by SIGINT: …". `--dry-run` keeps every status and writes nothing.
- `--inconclusive "<reason>"` keeps status 0 (R4).

### One logging function

- The tool writes every run-log row through one module-level function, `appendRunLogRow({ tier, commit, command, conclusive, summary })`, which also honours `--dry-run`. Today a closure inside `main()` writes the rows. A marks run, an inconclusive run, a stopped run and a run without markers all call the new function, and nothing else in the tool names `RUN_LOG`.
- STA-384 later points that one function at the branch's own run-log file. Section "Tooling" of both READMEs keeps every fact about the run log's file in one bullet, so STA-384 rewrites one bullet. Decision 7 records the sequencing.

### Signals and the runner

- The tool runs each step with an asynchronous `spawn` and awaits its exit, instead of `spawnSync`. A probe showed that a Node process blocked in `spawnSync` cannot run its signal handler until the child ends (A2 below).
- The tool installs SIGINT and SIGTERM handlers for the run phase. On a signal, the tool sends the same signal to every descendant of the tool (from `ps -A -o pid=,ppid=`), waits up to 10 seconds for the runner to exit, sends SIGKILL to the descendants that remain, logs `no: stopped by SIGINT` (or SIGTERM), changes no mark, and exits 130 or 143. The environment variable `SCENARIO_MARKS_STOP_GRACE_MS` shortens the wait in tests. A signal that arrives after the run phase changes nothing, because the writes that follow take milliseconds.
- Alternatives for reaching the runner: signal only the direct child, which is pnpm, and trust pnpm to forward the signal (unverified); start the runner in its own process group and signal the group, which moves the runner out of the terminal's foreground group, where a runner that reads the terminal stops on SIGTTIN, and which orphans the group if the tool dies; walk the descendants. The pick works without either risk. Decision 9 logs it.

### A runner that a signal stopped

pnpm turns a child's death by a signal into exit status 1, in `pnpm exec`, `pnpm --filter … exec` and `pnpm turbo run` alike (A7 below). So the runner's exit status cannot show the signal, and the tool reads the runners' own evidence instead:

- A child of the tool that dies by a signal, as a Gradle part does, shows the signal in `spawn`'s exit event. The run is inconclusive.
- `scripts/vitest-marker-reporter.mjs` writes a status file beside each Vitest JSON report, `<report>.status.json`, at the run's start (`onInit`) and again at its end (`onTestRunEnd`) with the end reason and every signal that an unhandled error names. Vitest reports a worker that a signal stopped as the unhandled error `[vitest-pool]: Worker forks emitted error.` whose cause reads `Worker exited unexpectedly with signal SIGTERM …` (A2 below). A status file with an end reason of `interrupted`, a named signal, or no end at all makes the run inconclusive. A status file with no end also covers a Vitest main process that a signal stopped inside a turbo tier, where today no rule notices one package's missing report.
- A Jest report with `wasInterrupted: true`, or a file whose message reads `A jest worker process (pid=…) was terminated by another process: signal=…`, makes the run inconclusive (apps).
- A Playwright result with status `interrupted` makes the run inconclusive.
- Alternatives: parse pnpm's stderr line `Command was killed with SIGTERM`, which needs the tool to pipe and relay the runner's output and binds the tool to pnpm's wording; trust the exit status, which pnpm hides; read the runners' reports, as chosen. Decision 10 logs it.

### A file that fails to load

- `readReports` returns, besides the results, every report file with status `failed`, a message and no test results. Vitest and Jest report a file that fails to import in that shape (A5 below). The tool prints each such file once with the message's first line, lists none of the file's test lines as unmatched, and exits 1. The scenarios whose tests sit only in that file get no result, so their marks stay as they are by the existing rule.
- A file that fails with test results, such as a failing `afterAll`, also gets its message printed. The run exits 1 by R1, because Vitest then exits 1 with no failed test.
- The Jest worker message of the previous section takes precedence: that file makes the run inconclusive, not red.

### Test lines of this branch (R6 to R8)

- The tool computes the newest merge base with every `main` ref once, by the rule `rebaseCheck` uses today. The plan moves that computation into a function `mergeBase()`, which both `rebaseCheck` and the new check call.
- A test line counts as the branch's own when no scenario with the same ID at the merge base cites the same test. Lines in uncommitted scenario files count as the branch's own. When no merge base resolves, the tool prints "No merge base with main resolves, so every test line counts as inherited." and treats every line as inherited.
- The tool lists the branch's own unmatched lines under one heading and the inherited ones under another. Each own line whose file reports a test whose name differs only in the separator between group names (`›` against `>`, spaces ignored) gets a second line: `the runner reports: <path> › "<name>"`. Own unmatched lines set the exit status to 1, and inherited ones leave it alone.
- Under a test-name pattern (`-t`, `--testNamePattern` or Playwright's `--grep`), a line counts only when the pattern, read as a JavaScript regular expression, matches the line's group and test names joined with spaces. Playwright leaves a test that `--grep` filters out of its report, while Vitest and Jest report it as skipped (A11 below). Without the rule, a focused Playwright run would fail on every own line that the pattern excluded. Alternatives: no rule, which makes such runs red; skip the check for any run with a pattern, which misses the case of problem 4, a focused run of the misnamed test. Decision 11 logs it.

### The run without markers (R9 to R13)

- `pnpm scenario-marks <tier> --markers-off [--filter <package>] [-- <test files>]` starts the mode. Alternatives for the name: `--unmarked`, `--without-markers`, `--markers-off`. The pick reads as the README's phrase "with the expected-failure markers turned off". Decision 12 logs the flag and the row format.
- The mode refuses, with status 2, before any test runs: a cloud tier (core `aws`, `aws-custom-domain`, `example-app-e2e-cloud`; apps `aws`), the apps `android` tier, `--reports`, `--inconclusive`, and runner arguments that select tests by name (`-t`, `--testNamePattern`, `--grep`, `-g`, `--grep-invert`, Gradle `--tests`).
- Vitest: the tool adds a second reporter, `scripts/vitest-markers-off-reporter.mjs`, whose `onInit` appends `scripts/vitest-markers-off-setup.mjs` to every project's `setupFiles`. The setup file's `beforeEach` records `meta.expectedFailure = true` and `meta.markersOff = true` on a test that carries `fails`, then clears `fails`, so the runner keeps the test's real result. A probe showed the project's own setup files still run and the real failure reaches the report (A3 below). Alternatives: Vitest's CLI has no `--setupFiles` option; an environment variable read by a committed setup file does not pass turbo's strict environment mode and needs every config edited; a generated wrapper config must understand every config's projects; a reporter that edits the resolved config needs no file in the working tree. Decision 13 logs it.
- Jest (apps): the tool writes a wrapper config into `.scenario-reports/`, which git ignores. The wrapper requires the package's own Jest config, sets `rootDir` to the package, and appends `scripts/jest-markers-off-setup.cjs` to `setupFilesAfterEnv`. The setup file replaces `failing` on `it` and `test` (and on their `only` and `skip` forms) with the plain call. A probe showed that Jest's CLI option `--setupFilesAfterEnv` replaces the config's own list, and that mutating `it.failing` reaches tests that import `it` from `@jest/globals` (A3 below). The tool reads a Jest config from `-c`/`--config` in the part's words, or else from `jest.config.js`, `jest.config.cjs`, `jest.config.json` or the `jest` key of `package.json`, and refuses any other form with status 2.
- Playwright: the mode turns no marker off. A `test.fail()` test keeps its real error and its attempt status (`failed`, `timedOut`) in the JSON report, and Playwright already counts a timeout as unexpected (A9 below). The mode reads those fields. Alternatives: an auto fixture that resets `testInfo.expectedStatus`, which needs an edit to every Playwright suite's fixtures. Decision 14 logs it.
- Known failures: the set holds every test that the run reports as marked (Vitest `meta.expectedFailure`, Jest's source marker as `expectsFailure` reads it today, Playwright `expectedStatus: "failed"`), and every cited test whose stored state in `test-states.json` is an expected failure, among the files that ran or failed to load.
- Outcome per known failure and per scenario that cites it, in this order of precedence:
  - "timed out": Vitest `Test timed out in`, Jest `Exceeded timeout of … for a test`, Playwright attempt status `timedOut`.
  - "failing in setup": Vitest reports the test skipped with an error on an enclosing suite or on the file (a failing `beforeAll`, `Hook timed out in`); Jest's stack holds `_callCircusHook` or the message reads `Exceeded timeout of … for a hook`; a Playwright known failure reports `expectedStatus: "passed"` and failed, because the body never reached `test.fail()`; or the file failed to load.
  - "passing": the test passed.
  - "not recorded": the scenario has no `# Fails with:` line for the test, or no scenario cites the test. The tool prints the observed failure as a ready line.
  - "same" or "different": the actual failure matches a recorded line for the test, or matches none.
- The reporter's `onTestModuleEnd` writes `meta.setupError` with the suite's or file's first error for a test that Vitest skipped because of it, because Vitest's JSON report drops a `beforeAll` error (A4 below).
- A failing `beforeEach` in Vitest reports as "different", with the hook's failure shown, because no Vitest 5 API tells a `beforeEach` failure from a body failure (A4 below). The outcome still never confirms the defect. Decision 15 logs this limit of R10.
- A test without a marker that fails reports as "unexpected failure".
- Match: the tool normalizes both texts by removing ANSI codes, dropping stack-frame lines (lines that start with `at ` or `❯`), joining lines with spaces and collapsing white space. Each `…` in the recorded text, and a trailing `...`, matches any text. The recorded text matches when its parts occur in order anywhere in the actual text. The recorded lines on main hold hand-written prefixes, such as an assertion's own message, and elisions in the middle, such as a temporary path; a whole-text comparison would call most of them different. Alternatives: exact match of the first line; prefix match; ordered fragments anywhere, as chosen. Decision 16 logs it.
- A `# Fails with:` line names its test in three forms on main: the repository path with the quoted name, the file's base name with the quoted name, or the bare name. The tool assigns a line to the scenario's cited test whose path, base name or bare name opens the line.
- The printed line has the `# Test:` form: `# Fails with: <repository path> › "<full test name>": <normalized failure>`, cut at 200 characters with `…`.
- The mode exits 0 only when every known failure is "same" and no other test fails, 1 otherwise, and 3 or 130/143 on an inconclusive or stopped run. A Vitest known failure whose `meta.markersOff` is missing makes the run inconclusive ("the markers stayed on in <file>"), so a setup that failed to load never passes as a confirmation.
- The mode writes its reports under their own names (`<tier>-markers-off.json`) and no run record, so `--reports` and `--inconclusive` never mistake it for the tier's run. It writes no mark, no test state and no scenario file. It logs one row through `appendRunLogRow` with the conclusive cell `no: markers off, no mark changed`, or `no: markers off, stopped by SIGINT`.

### Documentation

- Section "Tooling" of both `scenarios/README.md` files gains bullets for the exit statuses, the two lists of unmatched lines, a file that fails to load, and the mode with its refusals. The inconclusive bullet names the new causes.
- Neither `skill-profiles/test-changes.md` has a section "Tooling", which R14 names. The core profile's "Marks" bullet of section "Tiers" gains the exit statuses and the mode. The apps profile gains a "Marks" bullet in section "Tiers". Decision 17 logs the placement.
- The tool's help text names the mode and the exit statuses.
- The apps tool's second line names the core pull request it copies while that request is open. The shipper replaces it with the landed commit after core merges. Decision 18 logs it.

## Modules touched

starkeep-core:

- `scripts/scenario-marks.mjs`: async run, signal handling, exit statuses, logging function, status files, load failures, own lines, the mode.
- `scripts/vitest-marker-reporter.mjs`: status file, `meta.setupError`.
- `scripts/vitest-markers-off-reporter.mjs` and `scripts/vitest-markers-off-setup.mjs`: new.
- `packages/cli/__tests__/scenario-marks.test.ts`: changed and new unit tests.
- `packages/cli/__tests__/integration/scenario-marks-runners.test.ts`: new real-runner tests.
- `scenarios/README.md`, section "Tooling"; `scenarios/test-tools.md` test lines; `skill-profiles/test-changes.md`, section "Tiers".

starkeep-apps:

- `scripts/scenario-marks.mjs`: the shared parts from core, plus the Jest evidence, the Jest wrapper config and the `android` refusal.
- `scripts/vitest-marker-reporter.mjs`, `scripts/vitest-markers-off-reporter.mjs`, `scripts/vitest-markers-off-setup.mjs`: copies of core's.
- `scripts/jest-markers-off-setup.cjs`: new.
- `photos/__tests__/scenario-marks.test.ts` and `photos/__tests__/integration/scenario-marks-runners.test.ts`.
- `scenarios/README.md`, section "Tooling"; `scenarios/test-tools.md`; `skill-profiles/test-changes.md`, section "Tiers".

## Invariants

Starkeep keeps no system constraints document on main (decision 6). The design touches these rules of `scenarios/README.md`, section "Result marks", and the project rules:

- An inconclusive run changes no mark. The design keeps it: every inconclusive path, the stopped run included, returns before the mark writer, and the run without markers never calls the writer.
- Every run, conclusive or not, gets a run-log row. The design keeps it: a run with no report and a stopped run now log a row too, through the one logging function. A build failure before any test runs keeps today's behaviour, no row, because no test ran.
- Nobody edits a mark the tool writes. The run without markers prints `# Fails with:` lines for a person to copy and writes none (decision 3).
- A merge never hides a failure. The merge driver stays unchanged.
- Tests assert correct behaviour only. The plan changes every existing assertion of exit status 0 after a red or inconclusive run to the new status (section "Removed or narrowed behaviour").

## Assumptions confirmed

Each assumption of `requirements.md` and each new fact the design relies on, with its evidence. The probes ran in `/private/tmp/claude-501/s/863007233130/scratchpad/STA-397-s3/` on 2026-12-15. The "Guard" names the test that fails when the fact changes.

- A1, confirmed for Vitest and Jest, not for Playwright. Vitest 5.0.5 reported a failing `it.fails` test as `passed` with no failure message, and a timed-out `it.fails` test also as `passed`. Jest 29.7.0 did the same for `it.failing`, timeout included (problem 6). Playwright 1.65.0 reported a failing `test.fail()` test as outcome `expected` with attempt status `failed` and the error kept. Guard: the integration tests "a real Vitest run reports a failing it.fails test as passed with no message" (core) and its Jest twin (apps).
- A2, confirmed with a change of design. A Node script blocked in `spawnSync("sleep", ["3"])` did not run its SIGTERM handler before the child ended; the same script with `spawn` ran the handler 971 ms after start. A signal to a Vitest worker made Vitest exit 1 and write a report with `success: true`, the running test `pending`, and the unhandled error `[vitest-pool]: Worker forks emitted error.` with cause `Worker exited unexpectedly with signal SIGTERM …`; `onTestRunEnd` received that error with reason `failed`. A signal to Vitest's main process made it exit 143 (SIGTERM) or 130 (SIGINT) with no report. Guard: the integration test "a real Vitest run whose worker a signal stopped reads as inconclusive".
- A3, confirmed per runner. Vitest 5 has no `--setupFiles` CLI option ("Unknown option `--setupFiles`"). A reporter whose `onInit` pushed a setup file onto each project's `config.setupFiles` turned `it.fails` off: the setup's `beforeEach` cleared `ctx.task.fails`, the report showed `expected 1 to be 2` as failed, and the project's own setup file still ran. Jest's `--setupFilesAfterEnv` CLI option replaced the config's own list (the config's setup did not run). A setup file that set `it.failing` to the plain call turned the marker off, also for `it` imported from `@jest/globals`. Playwright needs no switch (A1). Guard: the integration tests of `TOOLS-366` and `APPS-TOOLS-366`.
- A4, confirmed with one limit. Vitest's messages read `Test timed out in <n>ms` for a test and `Hook timed out in <n>ms` for a hook. Vitest reported the tests under a failing `beforeAll` as `skipped` with no message, and the reporter API showed the error on the enclosing suite (`suite.errors()`). A failing `beforeEach` failed the test with the hook's error and no field that names the hook. Jest's messages read `Exceeded timeout of <n> ms for a test`; a hook failure's stack held `_callCircusHook` and a body failure's `_callCircusTest`. Playwright reported a timeout as attempt status `timedOut` and a hook failure as a failed test whose `expectedStatus` stayed `passed`. Guard: the integration tests of `TOOLS-367` and `APPS-TOOLS-367`.
- A5, confirmed. Vitest and Jest each reported a file that imports a missing module as a failed file with a message (`Cannot find module './missing-module.js' …`; Jest prefixes `● Test suite failed to run`) and no test results. Playwright fails a spec that cannot load before any test and writes the error to the report's top-level `errors`; step 4 confirms that shape with a probe before the reader relies on it (contingency C2). Guard: the integration test of `TOOLS-365`.
- A6, confirmed. A turbo task that exits 1 made `turbo run` exit 1, and `pnpm --filter <pkg> exec` and `pnpm exec` passed status 1 and status 137 through. Guard: the unit test "exits 1 after writing the marks when the runner exits 1 and no test failed".
- A7, new. pnpm 10.20.0 turns a child's death by a signal into exit status 1: `pnpm --filter a exec`, `pnpm exec` and `pnpm turbo run test` each exited 1 when the child died by SIGTERM, and `pnpm --filter` printed `Command was killed with SIGTERM`. Guard: none; the design does not rely on the exit status for signals.
- A8, new. A Jest worker that a signal stopped makes its files fail with `A jest worker process (pid=…) was terminated by another process: signal=SIGTERM`, the run exits 1, and `wasInterrupted` stays false. Jest's main process exits 143 with no report on SIGTERM. Guard: the apps integration test of `APPS-TOOLS-362`.
- A9, new. Playwright counts a `test.fail()` test that times out as unexpected (outcome `unexpected`, attempt status `timedOut`). Guard: the apps unit test of `APPS-TOOLS-367`'s timeout row with a Playwright report.
- A10, new. Core's turbo tiers `unit` and `integration` run in turbo's strict environment mode, so an environment variable that `turbo.json` does not pass through never reaches Vitest; arguments after `--` do. Evidence: `turbo.json` declares no `globalPassThroughEnv`, and the tool's own comment says turbo drops `VITEST_MAX_WORKERS`. Guard: none needed; the design passes reporters as arguments.
- A11, new. Vitest reports a test that `-t` filters out as `skipped`; Playwright leaves a test that `--grep` filters out of its report. Guard: the unit test "counts an own line under a name pattern only when the pattern matches it".

- P1, step 4, 2026-12-15, Vitest 5.0.5 in Chromium. `STARKEEP_BROWSERS=chromium node scripts/scenario-marks.mjs browser --markers-off --dry-run --filter @starkeep/app-client` ran the 46 browser tests and the 13 shell specs with 0 known failures, because the package's browser suite holds no `it.fails` test. A second run on a temporary probe file with one `it.fails` test, removed afterwards, reported the test as failed with `AssertionError: expected 1 to be 2 // Object.is equality` and `meta` `{ expectedFailure: true, markersOff: true }`, so the browser mode loads the added setup file. Contingency C1 does not apply. Guard: none in the unit tier; the browser tier needs a browser.
- P2, step 4, 2026-12-15, Playwright 1.65.0. A spec that imports a missing module stopped the whole run before any test, the other spec's tests included, and the run exited 1. The report held no suite, and its top-level `errors` held `Error: Cannot find module '<path>/missing-module.mjs' imported from <path>/a.spec.mjs` with the location file `<anonymous>`. Contingency C2 applies. Guard: the unit test "reads a Playwright spec that failed to load from the report's errors".
- P3, step 4, 2026-12-15. `node scripts/scenario-marks.mjs example-app-unit --markers-off --dry-run` first failed to load `page-session.test.ts`, a jsdom test, with `Cannot find module '/@fs/<checkout>/scripts/vitest-markers-off-setup.mjs'`: the example app is a workspace of its own, and Vite serves only the files under the workspace root to a browser-like environment. The reporter now adds the setup file's folder to each project's `server.fs.allow`. The second run reported 5 known failures: `APP-DEV-010`, `APP-DEV-110`, `APP-DEV-128` and `APP-DEV-129` read `same`, and `APP-DEV-034` read `different`, because its recorded line ends in a note that the failure does not hold: `(content-url, re-upload, the local events stream and thaw-archive)`. Guard: the integration test "turns it.fails off in a jsdom test, whose setup file Vite serves only when its folder is allowed".
- P5, step 4, 2026-12-15, Playwright 1.65.0. A test that sent SIGTERM to its own worker passed: Playwright's worker ignores the signal. A test that sent SIGKILL failed with `Error: worker process exited unexpectedly (code=null, signal=SIGKILL)`, its attempt status read `failed` and no result read `interrupted`, and the run exited 1. Contingency C3 applies. Guard: the unit test "logs a run as inconclusive when a signal stopped a Playwright worker".

No probe needs the Android emulator. The apps `android` tier runs Gradle on the host and the mode refuses it.

## Corner conditions

- A turbo tier whose non-test task fails exits 1 with no failed test in the reports. The run counts as red (R1). Planned test: "exits 1 after writing the marks when the runner exits 1 and no test failed".
- `--dry-run` keeps every exit status and writes nothing. Planned test: "keeps the exit status of a red, an inconclusive and an own-line run under --dry-run".
- A shallow clone or unrelated `main` refs resolve no merge base. Planned test: "treats every unmatched line as inherited, and says so, when no merge base resolves".
- A rebased branch uses the newest merge base, so lines that `main` gained count as inherited. Planned test: "counts a line that main gained during a rebase as inherited".
- Two scenarios cite one test with different `# Fails with:` lines. Planned test: "reports a known failure once per scenario that cites it, each against its own line".
- A marked test defined in another file, such as core's cloud journey, sits only in cloud tiers, which the mode refuses. Exclusion with that reason.
- A Playwright `--grep` run leaves filtered tests out of its report. Planned test (decision 11).
- A runner that ignores the forwarded signal gets SIGKILL after the grace period. Planned test: "kills a runner that ignores the forwarded signal after the grace period".
- A signal that arrives after the run phase changes nothing. Exclusion: the writes that follow take milliseconds, and an interrupted write would corrupt the files a handler protects.
- SIGKILL to the tool leaves no row. Exclusion: no process can handle SIGKILL.
- A Vitest main process that a signal stopped inside a turbo tier leaves its package without a report. Planned test: "logs a run as inconclusive when a Vitest status file has no end".
- A marked test that no scenario cites makes the mode exit 1. Planned test: "reports a known failure that no scenario cites as not recorded".
- The apps tool's second line names a core commit that the rebase merge replaces (decision 18).
- The Vitest browser mode may not load a setup file that the reporter adds. Contingency C1.

## Removed or narrowed behaviour

R1 and R3 change exit statuses that existing tests assert. Each test below changes in the step that changes the behaviour. No scenario asserts the old statuses; a search of both repositories' `scenarios/` folders found the marks tool only in `README.md`, `test-tools.md` and `run-log.md`.

| Repository | Test (line on the branch base)                                                                                                                                                                                                                                                      | Change                                           |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| core       | helper `marks()` (`scenario-marks.test.ts:98`)                                                                                                                                                                                                                                      | takes the expected status, default 0             |
| core       | "marks a scenario failing, …" (138), "keeps a failure from another tier …" (190), "adds a missing result line …" (244), "clears a failing mark …" (755), "reports no change when …" (1939), "turns an expected failure …" (2239), "names a failure that no marker expects …" (2410) | expect 1                                         |
| core       | "lets a rebase through conflicting marks …" (1357), where its marks runs feed failing results                                                                                                                                                                                       | expect 1 on those runs                           |
| core       | "logs a run as inconclusive … when a part wrote no report" (1177), "… when an earlier part broke …" (1215)                                                                                                                                                                          | expect 3                                         |
| core       | "fails a run that wrote no report and points at the json reporter convention" (855)                                                                                                                                                                                                 | expect 3 and a row `no: the run wrote no report` |
| apps       | helper `marks()` (`scenario-marks.test.ts:100`)                                                                                                                                                                                                                                     | takes the expected status, default 0             |
| apps       | the twins of the core red-run tests (140, 192, 246, 893, 1400, 1982, 2263, 2434)                                                                                                                                                                                                    | expect 1                                         |
| apps       | "logs a run as inconclusive …" (844, 859)                                                                                                                                                                                                                                           | expect 3                                         |
| apps       | "fails a run that wrote no report …" (984), "clears the last run's JUnit XML first …" (1251)                                                                                                                                                                                        | expect 3 and a row                               |

`--inconclusive` keeps status 0, so "logs an inconclusive run and changes no mark" and the record tests stay as they are. The README bullet "A run in which a part writes no report, or whose command exits with a code above 1, is inconclusive." changes with slice 1.

## Test plan

### Scenario tests

Every scenario maps to the cheapest tier that observes it. The unit tests drive the real tool with the fake `pnpm` of the existing suite, which records each call and writes canned reports. The real-runner tests run the real tool on a temporary root whose `example-app` (core) or workspace package (apps) links the checkout's real Vitest, Jest or Playwright. Every test name ends with the scenario ID.

Core, unit tier, file `packages/cli/__tests__/scenario-marks.test.ts`; integration tier, file `packages/cli/__tests__/integration/scenario-marks-runners.test.ts`:

| Scenario  | Tier        | Test                                                                                                                                                                                                                                                                                                                                                                                       |
| --------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| TOOLS-360 | unit        | "scenario-marks exit status > exits 1 after writing the marks when a test without a marker fails (TOOLS-360)"                                                                                                                                                                                                                                                                              |
| TOOLS-360 | unit        | "scenario-marks exit status > exits 1 after writing the marks when an expected failure passes (TOOLS-360)"                                                                                                                                                                                                                                                                                 |
| TOOLS-360 | unit        | "scenario-marks exit status > exits 1 after writing the marks when the runner exits 1 and no test failed (TOOLS-360)"                                                                                                                                                                                                                                                                      |
| TOOLS-361 | unit        | "scenario-marks exit status > exits 0 when every test passes or fails under its marker and every line of the branch has a result (TOOLS-361)"                                                                                                                                                                                                                                              |
| TOOLS-362 | unit        | "scenario-marks exit status > logs a part that wrote no report as inconclusive and exits 3 (TOOLS-362)"                                                                                                                                                                                                                                                                                    |
| TOOLS-362 | unit        | "scenario-marks exit status > logs a runner exit above 1 as inconclusive and exits 3 (TOOLS-362)"                                                                                                                                                                                                                                                                                          |
| TOOLS-362 | unit        | "scenario-marks exit status > logs a run whose test worker a signal stopped as inconclusive though the runner exited 1 (TOOLS-362)"                                                                                                                                                                                                                                                        |
| TOOLS-362 | unit        | "scenario-marks exit status > stops the runner, logs the run as inconclusive and exits 130 on Ctrl-C (TOOLS-362)"                                                                                                                                                                                                                                                                          |
| TOOLS-362 | integration | "real runners > a real Vitest run whose worker a signal stopped reads as inconclusive (TOOLS-362)"                                                                                                                                                                                                                                                                                         |
| TOOLS-363 | unit        | "scenario-marks test lines > lists the branch's own line with the wrong separator, names the runner's name and exits 1 (TOOLS-363)"                                                                                                                                                                                                                                                        |
| TOOLS-364 | unit        | "scenario-marks test lines > lists an inherited unmatched line apart and keeps exit 0 (TOOLS-364)"                                                                                                                                                                                                                                                                                         |
| TOOLS-365 | unit        | "scenario-marks test lines > names a file that failed to load once, keeps its scenarios' marks and exits 1 (TOOLS-365)"                                                                                                                                                                                                                                                                    |
| TOOLS-365 | integration | "real runners > names a real Vitest file that imports a missing module (TOOLS-365)"                                                                                                                                                                                                                                                                                                        |
| TOOLS-366 | unit        | "scenario-marks markers off > reports each known failure as failing for its recorded reason and exits 0 (TOOLS-366)"                                                                                                                                                                                                                                                                       |
| TOOLS-366 | integration | "real runners > turns it.fails off in a real Vitest run and confirms each recorded failure (TOOLS-366)"                                                                                                                                                                                                                                                                                    |
| TOOLS-367 | unit        | one test per row: "… reports a different failure with both failures (TOOLS-367)", "… reports a timeout as timed out (TOOLS-367)", "… reports a setup failure as failing in setup (TOOLS-367)", "… reports a passing known failure as passing (TOOLS-367)", "… reports a timeout as timed out though the recorded line names a timeout (TOOLS-367)", all under "scenario-marks markers off" |
| TOOLS-367 | integration | "real runners > never confirms a real Vitest timeout or a beforeAll that fails only when the whole file runs (TOOLS-367)"                                                                                                                                                                                                                                                                  |
| TOOLS-368 | unit        | "scenario-marks markers off > leaves the working tree unchanged outside the run log when Ctrl-C stops the run (TOOLS-368)"                                                                                                                                                                                                                                                                 |
| TOOLS-369 | unit        | "scenario-marks markers off > refuses the aws tier, the example-app-e2e-cloud tier and a -t pattern before any test runs (TOOLS-369)"                                                                                                                                                                                                                                                      |

Apps, unit tier, file `photos/__tests__/scenario-marks.test.ts`; integration tier, file `photos/__tests__/integration/scenario-marks-runners.test.ts`. Each `APPS-TOOLS-36n` takes the twin of the core test with the same name and the apps ID, with these differences:

- APPS-TOOLS-362 adds the integration test "real runners > a real Jest run whose worker a signal stopped reads as inconclusive (APPS-TOOLS-362)".
- APPS-TOOLS-363 feeds a Vitest report and a Jest report; the Jest case checks that a `>` line against Jest's `›` name gets the hint too.
- APPS-TOOLS-366 adds the integration test "real runners > turns it.failing off in a real Jest run and confirms each recorded failure (APPS-TOOLS-366)".
- APPS-TOOLS-367 adds the row "a Jest test marked with it.failing runs past its time limit" as the unit test "… reports a Jest it.failing timeout as timed out (APPS-TOOLS-367)" and the integration test "real runners > never confirms a real Jest timeout or hook failure (APPS-TOOLS-367)".
- APPS-TOOLS-369 refuses `aws`, `android` and `-t`.

### Further tests

Unit tests, core (the apps suite takes the twin of each shared one):

- "keeps the exit status of a red, an inconclusive and an own-line run under --dry-run".
- "logs a run as inconclusive when a Vitest status file has no end" and "… names an interrupted end reason".
- "logs a run as inconclusive when a Playwright result was interrupted".
- "logs a run as inconclusive when a child the tool started died by a signal".
- "kills a runner that ignores the forwarded signal after the grace period".
- "writes every row through one logging function": every row kind (marks, inconclusive verdict, no report, stopped, markers off) keeps the six cells.
- "treats every unmatched line as inherited, and says so, when no merge base resolves".
- "counts a line that main gained during a rebase as inherited".
- "counts an uncommitted new line as the branch's own".
- "counts an own line under a name pattern only when the pattern matches it", with a Playwright report that omits a filtered test.
- "prints the message of a file that failed after its tests ran, and exits 1".
- Exported `matchesRecorded(recorded, actual)`: white space and ANSI differences match; `…` in the middle and at the end matches; a trailing `...` matches; a recorded assertion message before `expected …` matches; a different number does not match.
- Exported `failsWithLines(scenario)`: assigns lines in the path, base-name and bare-name forms, and Jest names with `›` inside the quotes.
- Exported `classify(result)`: Vitest test and hook timeouts, Vitest `meta.setupError`, Jest test and hook timeouts, Jest `_callCircusHook`, Playwright `timedOut`, Playwright known failure with `expectedStatus: "passed"`.
- "reports a known failure once per scenario that cites it, each against its own line".
- "reports a known failure that no scenario cites as not recorded".
- "reports an unmarked failing test as an unexpected failure and exits 1" (markers off).
- "logs an inconclusive run when a known Vitest failure kept its marker".
- "writes no mark, no test state, no run record and no scenario file, and logs one markers-off row".
- "refuses --markers-off with --reports or --inconclusive".
- "passes the markers-off reporter to every Vitest part, the browser tier's included".
- "prints the help with --markers-off and the exit statuses".

Unit tests, apps only:

- "logs a run as inconclusive when a Jest report was interrupted".
- "logs a run as inconclusive when a Jest file says a signal stopped its worker".
- "writes a Jest wrapper config that keeps the package's setup files, root and preset".
- "refuses a Jest config the wrapper cannot require".

Integration tests (real runners, beside the scenario tests):

- Core: "a real Vitest run reports a failing it.fails test as passed with no message" (guards A1); "a real Ctrl-C stops a real Vitest run, and the tool logs it" (guards A2).
- Apps: the Jest twin of the A1 guard; "a real Jest run keeps the config's own setupFilesAfterEnv under markers off" (guards A3); "a real Playwright run keeps a test.fail() test's error and timeout" (guards A9).

## Steps

One commit per step, each with its tests, by the commit format `STA-397: <subject>`. Each step runs `pnpm check:scenarios` and the touched unit file before its commit. Core goes first in each slice; the apps steps port the shared parts. Both repositories ship one pull request each, holding all three slices (decision 19).

### starkeep-core

Slice 1, exit status:

1. Extract `appendRunLogRow` and `mergeBase()`, and run each step with an asynchronous `spawn`. No behaviour changes; the existing suite passes unchanged.
2. Exit 1 after a red conclusive run, with the last line, under `--dry-run` too (R1, R2). Update the red-run tests of section "Removed or narrowed behaviour". Add the `TOOLS-360` and `TOOLS-361` tests. `TOOLS-361` needs slice 2's own-line check only for lines without a result, so its test has none.
3. Exit 3 and a row for every inconclusive run, the run with no report included; the Vitest status file in the marker reporter and its reader; the Playwright `interrupted` reader; a child's signal (R3, first three causes). Update the inconclusive tests. Add the first three `TOOLS-362` tests, the further status-file tests and the real-runner file with its worker-signal and A1 tests.
4. Signal handling of the tool: handlers, descendant walk, grace, SIGKILL, row, exit 130 or 143 (R3, fourth cause). Add the Ctrl-C tests, unit and real.
5. A file that fails to load (R5), and messages of failed files. Add the `TOOLS-365` tests.
6. Slice 1 documents: README "Tooling" bullets for the exit statuses, the inconclusive causes and load failures; the profile's "Marks" bullet; the help text.

Slice 2, test lines of this branch:

7. Own and inherited lines, the separator hint, the name-pattern rule and the exit status (R6 to R8), with the README bullet. Add the `TOOLS-363` and `TOOLS-364` tests and the further own-line tests.

Slice 3, the run without markers:

8. The flag, its refusals and its row: parse `--markers-off`, refuse by R13, write separate reports, no record, no marks (R12, R13). Add the `TOOLS-369` test and the refusal and no-write tests.
9. Vitest markers off: `vitest-markers-off-reporter.mjs`, `vitest-markers-off-setup.mjs`, `meta.setupError` in the marker reporter (R9).
10. Outcomes, matching and printing (R10, R11): `classify`, `matchesRecorded`, `failsWithLines`, the summary line, the exit status. Add the `TOOLS-366` and `TOOLS-367` tests, unit and real, and the further mode tests.
11. A stopped run without markers (R12). Add the `TOOLS-368` test. Slice 3 documents in README, profile and help.
12. Marks: run `pnpm scenario-marks unit --filter @starkeep/cli` and `pnpm scenario-marks integration --filter @starkeep/cli`, so `TOOLS-360` to `TOOLS-369` carry marks, and commit the marks with the run-log rows.

### starkeep-apps

Each apps step follows the core step it names and copies core's shared code unchanged.

1. Port core steps 1 and 2: logging function, `mergeBase()`, asynchronous spawn, red-run exit status; update the red-run tests; add the `APPS-TOOLS-360` and `APPS-TOOLS-361` tests. Set the second line to the core pull request.
2. Port core steps 3 and 4, and add Jest's evidence: `wasInterrupted` and the terminated-worker message. Update the inconclusive tests. Add the `APPS-TOOLS-362` tests, unit and real, Jest included.
3. Port core steps 5 and 6: load failures, README, profile "Marks" bullet, help. Add the `APPS-TOOLS-365` tests.
4. Port core step 7. Add the `APPS-TOOLS-363` and `APPS-TOOLS-364` tests, Jest names included.
5. Port core steps 8 and 9, add the `android` refusal, the Jest wrapper config and `scripts/jest-markers-off-setup.cjs`. Add the `APPS-TOOLS-369` test and the Jest wrapper tests.
6. Port core steps 10 and 11, with Jest's classification. Add the `APPS-TOOLS-366` to `APPS-TOOLS-368` tests, unit and real.
7. Marks: run `pnpm scenario-marks unit --filter photos-web` and `pnpm scenario-marks integration --filter photos-web` (the package that holds `photos/`), and commit the marks.

### Step-4 probes

Each probe runs locally and needs no lock. Each result joins this plan's section "Assumptions confirmed" in the commit that relies on it.

- P1, before core step 9: `STARKEEP_BROWSERS=chromium pnpm scenario-marks browser --markers-off --filter @starkeep/app-client`. The probe checks that Vitest's browser mode loads the added setup file. Trigger for contingency C1.
- P2, before core step 5: a Playwright spec that imports a missing module, run with the JSON reporter. The probe records where the error lands. Trigger for contingency C2.
- P3, after core step 10: `pnpm scenario-marks example-app-unit --markers-off`. The example app holds known failures with recorded lines (`APP-DEV-010`, `APP-DEV-034`, `APP-DEV-110`, `APP-DEV-128`, `APP-DEV-129`), so the run shows the matcher against real recorded lines. The implementer reports the outcome counts; a "different" outcome is a finding about the recorded line, not about the tool.
- P4, after apps step 6: `pnpm scenario-marks unit --markers-off --filter @starkeep/photos-mobile`. The probe checks the Jest wrapper config under the `jest-expo/android` preset and the real `it.failing` tests in `photos-mobile/__ui_tests__/`.
- P5, after core step 4: a Playwright run whose worker gets SIGTERM. The probe records whether the report marks the run interrupted. Trigger for contingency C3.

## Contingency steps

- C1. Trigger: P1 shows the browser mode skipped the added setup file, which the tool sees as a known Vitest failure without `meta.markersOff`. Step: the mode refuses the `browser` tier with the reason, the README names the refusal, and an owner question asks whether the browser tier needs its own switch.
- C2. Trigger: P2 shows a Playwright load failure outside the report's file entries. Step: the reader takes the report's top-level `errors` as load failures of the files they name, with its own unit test.
- C3. Trigger: P5 shows a Playwright worker stopped by a signal leaves no `interrupted` result. Step: the reader treats Playwright's message for an unexpected worker exit as inconclusive, with the probe's text as evidence and a unit test.
- C4. Trigger: the async rewrite of step 1 changes any existing test's outcome. Step: fix the rewrite in step 1 before step 2 starts; no step builds on a red suite.
- C5. Trigger: `pnpm changeset status --since=origin/main` asks for a changeset for the test-only change in `packages/cli`. Step: add an empty changeset in core step 2.

## Tiers

By each repository's `skill-profiles/test-changes.md`:

- starkeep-core: tier 1 (`pnpm format:check`, `pnpm check:icons`, `pnpm turbo run lint typecheck`, `pnpm changeset status --since=origin/main`, unit tests), and the integration tier for the new real-runner file in `packages/cli`. The browser tier, tier 2 and tier 3 do not apply: the change touches no package with a `test:browser` script, no platform or app-client code and no cloud code. Probe P1 runs the browser tier through the tool once, as a check of the mode, not as a tier of the change.
- starkeep-apps: tier 1 (`pnpm check:links`, `pnpm typecheck`, `pnpm test`), and the integration tier for the new real-runner file in `photos`. Tier 2, tier 3 and the device flows do not apply: the change touches no Photos code and nothing under `photos-mobile/maestro/`.
- Both: `pnpm check:scenarios` with the branch flags, and each tier through `pnpm scenario-marks`.

## Architecture questions

None. The design adds no service, package, table, framework, protocol or migration. The asynchronous spawn replaces `spawnSync` inside one script and its copy.
