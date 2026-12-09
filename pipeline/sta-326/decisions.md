# STA-326 decisions (starkeep-core side)

The starkeep-apps PR starkeep-org/starkeep-apps#87 holds the plan and the other decisions, in `pipeline/sta-326/`.

### STA-326 · step 5 · 2026-12-08

- Question: How long does the app cloud run hold the prefix's run lock (review 1, problem 4)?
- Alternatives: from `prepare` to `finish`, under the suite's own process that `prepare --holder-pid` names; each of `prepare` and `finish` only while it works, with the window between them documented.
- Choice: from `prepare` to `finish`, because a journey or a second app cloud run could otherwise redeploy or tear down the stack under the running browser suite. The example app's setup and its finish reporter both run in Playwright's runner process, so that process's pid stays live for the whole suite. `prepare` keeps the lock for the holder when it succeeds and gives it back when it fails. `finish` gives back only a lock that names its run's holder, after a pass or a failure. A crash between the two leaves a lock whose process has ended, which the next run takes over. Without `--holder-pid`, each command keeps the earlier per-command hold. This reverses the step-4 decision "How long do the app cloud run's `prepare` and `finish` hold the prefix's run lock?" in starkeep-apps `pipeline/sta-326/decisions.md`, whose reason (no stable pid of the suite reaches the commands) was wrong. The coordinator decided.
- Cost to reverse: low, one option and the lock calls in `e2e-aws/src/app-cloud-run.ts`, and one argument in `example-app/e2e/cloud-setup.ts`.
- Tags: e2e, environment

### STA-326 · step 6 · 2026-12-08

- Question: Which process should `finish` hold the prefix under, when the run file at a fixed path may record a holder that has ended or that belongs to another suite (review 2, problems 1 and 2)?
- Alternatives: `finish` takes `--holder-pid` too and works under the run file's holder only when the two match, otherwise under its own process; `finish` uses the run file's holder only while that process is alive; `finish` gives back the holder's lock and then takes the lock under its own process.
- Choice: the matching `--holder-pid`, because it is the only option that also stops a suite from giving back another suite's live lock through that suite's run file. The alive check leaves that case open, and the give-back-then-take option opens a window in which another run takes the prefix. A finish by hand, which the refused-finish message tells the operator to run, passes no holder and holds the lock under its own process. Reviewer B decided; the fix keeps the step-5 decision's hold from `prepare` to `finish`.
- Cost to reverse: low, one option in `e2e-aws/src/app-cloud-run.ts` and one argument in `example-app/e2e/cloud-finish-reporter.ts`.
- Tags: e2e, environment

### STA-326 · step 6 · 2026-12-08

- Question: Does this change fix a reused pid that keeps the prefix's run lock held until a person deletes the lock file (review 2, problem 6)?
- Alternatives: record the holder's process start time in the lock and treat a live pid that started after the lock as ended; keep #277's refusal, which names the file to delete.
- Choice: neither here, because the run lock lives in #277's `e2e-aws/src/run-state.ts`, outside this change, and the app cloud run makes a reused pid no likelier than the journey does. STA-332 holds the fix. The coordinator decided.
- Cost to reverse: low, the fix lands with STA-332 and changes no code here.
- Tags: e2e, environment

### STA-326 · step 6 · 2026-12-08

- Question: May a refused `prepare` delete another suite's run file, which sits at a fixed path (review 2, problem 7)?
- Alternatives: `prepare` creates the run file's folder and deletes the old file only once it holds the lock, so a refused `prepare` leaves every file as it found it; leave the deletion before the lock, because two cloud suites of one app on one prefix in one folder are a misuse; give each suite its own run file, named by the runner's pid.
- Choice: the deletion under the lock, because the first suite's `finish` then still finds its user and deletes it after a pass. Review 2's objection, that the refused suite's `finish --failed` then reports on the other run's user, is met by a log line: when `finish --holder-pid` reads a run file that names another holder, `finish --failed` says the file is another run's and leaves it, its user and the stack as they are. A `prepare` that holds the lock and then fails still leaves no earlier run's file. The disabled run (`STARKEEP_AWS_TESTS` unset) takes no lock and still writes its `{ "enabled": false }` file at once. The coordinator decided; Reviewer C implemented it.
- Cost to reverse: low, three lines in `prepareAppCloudRun` and `prepareHoldingPrefix`, and one branch of `finishAppCloudRun` in `e2e-aws/src/app-cloud-run.ts`.
- Tags: e2e, environment

### STA-326 · step 7 · 2026-12-09

- Question: How does the shipper close the example app's cloud run on `sktest95` when the marks tool's run of the suite skipped `finish`?
- Alternatives: run `finish --passed` by hand, without `--holder-pid`; leave the user and the lock for the next run to take over.
- Choice: `finish --passed` by hand, because the suite passed (35 passed, 6 skipped) and its user and lock would otherwise stay. `pnpm scenario-marks example-app-e2e-cloud` passes `--reporter=list,json`, which replaces the config's finish reporter, so the suite never ran `finish` and left `run.lock` naming the exited Playwright runner. The hand finish took the lock over from the dead holder, deleted the run's user, kept the stack up as `STARKEEP_AWS_TEARDOWN=none` says, and released the lock. STA-334 tracks the marks tool's reporter option. The shipper decided.
- Cost to reverse: none; the next run creates a new user.
- Tags: e2e, environment

### STA-334 · step 7 · 2026-12-09

- Question: How does the marks tool get Playwright's JSON report without replacing the config's reporters, which hold the example app's cloud finish step?
- Alternatives: pass no `--reporter` and have each Playwright config add the `json` reporter while `PLAYWRIGHT_JSON_OUTPUT_FILE` is set; list each tier's config reporters again in the tool's `--reporter` value; move the finish step into a global teardown, which never learns whether the tests passed.
- Choice: the config convention, because the config stays the one list of reporters and a new reporter in a config needs no change in the tool. The three Playwright configs (`e2e/`, the example app's local and cloud configs) carry the line, and the browser tier's Playwright parts follow the same rule. A config without the line writes no report, and the tool fails the run with a pointer to the convention. The implementer (fix-326c) decided.
- Cost to reverse: low, one constant in `scripts/scenario-marks.mjs` and one line in each of three configs.
- Tags: e2e, tooling

### STA-326 · step 8 · 2026-12-09

- Question: May a disabled cloud run (`STARKEEP_AWS_TESTS` unset) replace the run file of an enabled suite of the same app in the same folder (review 3, problem 3)?
- Alternatives: leave it, because two cloud suites of one app in one folder are a misuse and the enabled suite's lock goes to the next run once its runner exits; have the disabled path write nothing when the run file names a live holder, at the cost of one more branch on a path that takes no lock.
- Choice: leave it. The misuse leaves at most a user and a stack up, which the next `finish` reports, and the extra branch guards a case no documented workflow reaches. The coordinator decided.
- Cost to reverse: low, one branch in `prepareAppCloudRun` in `e2e-aws/src/app-cloud-run.ts`.
- Tags: e2e, environment

### STA-326 · step 8 · 2026-12-09

- Question: Should two concurrent first links of the core harness in one worktree survive the rename race in `link-core-harness.mjs` (review 3, problem 4)?
- Alternatives: leave it, because the window is a few milliseconds, the losing run exits 1 with the error, and a rerun succeeds; catch `ENOENT` at the rename and retry the folder's sync once, in all three byte-identical copies.
- Choice: leave it. The losing run fails loudly rather than silently, the race predates this change, and the retry would add a branch to three copies that must stay identical. The coordinator decided.
- Cost to reverse: low, a retry around one rename in each copy of `link-core-harness.mjs`.
- Tags: e2e, tooling
