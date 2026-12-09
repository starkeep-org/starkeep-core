# STA-326 decisions (starkeep-core side)

The starkeep-apps PR starkeep-org/starkeep-apps#87 holds the plan and the other decisions, in `pipeline/sta-326/`.

### STA-326 · step 5 · 2026-12-08

- Question: How long does the app cloud run hold the prefix's run lock (review 1, problem 4)?
- Alternatives: from `prepare` to `finish`, under the suite's own process that `prepare --holder-pid` names; each of `prepare` and `finish` only while it works, with the window between them documented.
- Choice: from `prepare` to `finish`, because a journey or a second app cloud run could otherwise redeploy or tear down the stack under the running browser suite. The example app's setup and its finish reporter both run in Playwright's runner process, so that process's pid stays live for the whole suite. `prepare` keeps the lock for the holder when it succeeds and gives it back when it fails. `finish` gives back only a lock that names its run's holder, after a pass or a failure. A crash between the two leaves a lock whose process has ended, which the next run takes over. Without `--holder-pid`, each command keeps the earlier per-command hold. This reverses the step-4 decision "How long do the app cloud run's `prepare` and `finish` hold the prefix's run lock?" in starkeep-apps `pipeline/sta-326/decisions.md`, whose reason (no stable pid of the suite reaches the commands) was wrong. The coordinator decided.
- Cost to reverse: low, one option and the lock calls in `e2e-aws/src/app-cloud-run.ts`, and one argument in `example-app/e2e/cloud-setup.ts`.
- Tags: e2e, environment
