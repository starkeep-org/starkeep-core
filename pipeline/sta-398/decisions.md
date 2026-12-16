# Decisions: STA-398

### STA-398 · step 1 · 2026-12-15

- Question: What does the refusal of a stack that is not disposable read before the first change?
- Alternatives: the prefix and the computer's configurations alone, as `whyNotDisposable` does without a cluster; the same plus the database's deletion protection and tag, read from AWS, as the full-database suite does.
- Choice: the prefix and the configurations alone, because a cold run has no database yet, and a read of an unverified target is itself an AWS call. The full-database suite keeps its database check, because it runs only on a stack that holds a cloud.
- Cost to reverse: low, one extra call per entry point.
- Tags: cloud, test-harness

### STA-398 · step 1 · 2026-12-15

- Question: Which entry points get the refusal?
- Alternatives: the standard journey alone, as the review proposes in its text; every suite and command that changes a cloud stack: the journey, the vault rotation suite, the custom-domain suite and `app-cloud-run.ts prepare`, `install` and `finish`.
- Choice: every entry point, because the review's goal says each cloud test entry point rejects a live target, and `finish --passed` can tear down whatever prefix the environment names. An app developer whose test prefix does not start with `sktest` must rename it; the test profile already counts such a stack as live.
- Cost to reverse: low, one call per entry point.
- Tags: cloud, test-harness

### STA-398 · step 1 · 2026-12-15

- Question: Do error lines in the app's cloud logs fail the journey's uninstall step?
- Alternatives: print and keep the lines, and judge the step on its own checks; fail the step on any error line.
- Choice: print and keep the lines, because the journey drives refusals on purpose that an app may log as errors, and a log read that AWS throttles must never fail a test. A reader of the kept file judges the lines.
- Cost to reverse: low, one assertion.
- Tags: cloud, test-harness

### STA-398 · step 1 · 2026-12-15

- Question: Who signs in for a check by hand after `app-cloud-run.ts install`?
- Alternatives: the test admin, whose sign-in the run state already keeps and who joins `starkeep-users`; a new run user, as `prepare` creates.
- Choice: the test admin, because a check by hand wants one account to come back to, and a new user per install would leave users behind with no `finish` to delete them.
- Cost to reverse: low, one optional flag.
- Tags: cloud, test-harness

### STA-398 · step 1 · 2026-12-15

- Question: How does a tester put a stack on release 1 without release 1's whole journey?
- Alternatives: a preparation in this checkout that drives release 1's own bootstrap and installers and ends with the upgrade suite's first-step checks; a README recipe that runs release 1's journey filtered with `-t` to its install steps.
- Choice: the preparation in this checkout, because release 1's journey is fixed code without the refusal of requirement 1, and a filtered run that passes tears the stack down unless the tester remembers `STARKEEP_AWS_TEARDOWN=none`. The preparation also reuses the suite's own starting checks, so a tester learns at once whether the stack fits.
- Cost to reverse: medium, one command and its README section.
- Tags: cloud, test-harness

### STA-398 · step 1 · 2026-12-15

- Question: Does the README keep release 1's whole journey as a second way to prepare the stack?
- Alternatives: replace it with the preparation; keep both.
- Choice: replace it, because two recipes invite the slow one, and the upgrade suite's seed makes every piece of data that the suite checks.
- Cost to reverse: low, one README paragraph.
- Tags: test-harness, docs
