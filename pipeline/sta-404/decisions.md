# Decisions: STA-404

### STA-404 · step 3 · 2026-12-16 13:05

- Question: How do the CLI integration suites stop depending on the checkout's install record, and stop installing into the checkout?
- Alternatives: the harness passes `--no-install` on every wrapper call, and `--no-install` also skips the stale-build warning; an environment variable that tells the wrapper to skip the install check; `--no-install` in the harness alone, with the warning left in; a stand-in checkout with its own install record; a global setup that refreshes the record before the run.
- Choice: `--no-install` on every call, with the flag also skipping the warning, because the flag already means "a checkout the caller knows is installed", only tests pass it, and the change leaves the operator's behaviour (CLI-009, LDS-132, LDS-133) unchanged. A variable adds a second switch and leaks into the CLI's child processes; the warning left in keeps stderr dependent on the record; a stand-in checkout changes the `STARKEEP_CHECKOUT` the update tests see; a refreshed record writes into the contributor's checkout and hides a real stale build.
- Cost to reverse: low, one condition in `scripts/starkeep.mjs` and two test helpers.
- Tags: test-tools, process

### STA-404 · step 3 · 2026-12-16 13:05

- Question: How does `failure-record.unit.test.ts` keep its check of `stepFailedRun` without depending on a sibling's `it.fails` marker (STA-405)?
- Alternatives: check plain task objects only, and rely on #294's `run-outcome.unit.test.ts` child-process fixture for Vitest's real hook order; move the fixture and the reading test into a child Vitest process; let the reading test read `task.meta.markersOff` and change its expectation; cite the fixture in a scenario with a "# Fails with:" line.
- Choice: plain task objects, because #294's child-process test already exercises the real hook order through `trackRunOutcome`, and removing the fixture also removes the unrecorded known failure that a run without markers reports (problem 4). A second child process duplicates that test; a mode-dependent expectation keeps the fixture as an unrecorded known failure; a scenario citation records a defect that does not exist. The child-process move stays as contingency 1.
- Cost to reverse: low, one test file.
- Tags: test-tools

### STA-404 · step 4 · 2026-12-19

- Question: Does the plan of `fast-track.md` still fit the code after #294 (STA-398) and #295 (STA-397) merged into main at c0fd93e2?
- Alternatives: keep the four steps unchanged; adapt a step to the merged code; drop a step that the merged code made unnecessary.
- Choice: keep the four steps unchanged. #294 merged `run-outcome.unit.test.ts` with its rows `{}` and `{ markedStepPasses: true }`, so contingency 1 does not apply. #295 merged `scripts/vitest-markers-off-setup.mjs` as the plan read it: the setup clears `task.fails` and records `meta.expectedFailure`, so contingency 3 does not apply. A run of `failure-record.unit.test.ts` with the markers-off reporter on the rebased branch failed "a step that fails as expected" and "counts neither of them as a failure of the run", as problem 3 states. Neither PR changed `scripts/starkeep.mjs`, `wrapper-install-record.test.ts`, `harness.ts`, `local-lifecycle.test.ts` or `local-scenarios.test.ts` (`git diff --stat 9388948f origin/main` on those paths prints nothing), so steps 2 and 3 apply as written. Step 1 keeps the plan's checks and splits the plain-object test into one test of the counted cases and one of the uncounted cases, so each test name states its judgement.
- Cost to reverse: none; the entry records a check.
- Tags: test-tools

### STA-404 · step 7 · 2026-12-19

- Question: Which test tiers and local CI checks does the shipper run on the final head cc51f1dd?
- Alternatives: the tiers that `fast-track.md` names plus every job of `.github/workflows/ci.yml` run locally; those tiers plus the local CI jobs that the changed files reach; those tiers plus tier 3.
- Choice: tier 1, unit, integration with a stale install record, the e2e-aws unit run without markers and tier 2, which cover every CI job that the changed files reach. Tier 2 runs because `e2e/tests/install-script.spec.ts` runs `scripts/starkeep.mjs`. The CI jobs "Browser (storage-sqlite, offline copy)", "Exchange-round model (TLC)", "Example app (tier 2)" and "Example app (copied out)" stay with the hosted run: no changed file lies in their packages, the example app builds from published packages, and a local run of the browser suites risks a visible browser window. Tier 3 is not needed: the change touches test harnesses and the wrapper's test flag only, and `git grep -n no-install` finds the flag in no cloud suite and no CLI source, so no deployed code and no tier-3 path changes. Each tier ran as `pnpm scenario-marks <tier>` under `run-tier.py slot`, because the marks tool writes the run log row itself and the project profile sets no `<run log by marks tool>`, so `run-tier.py <tier>` would add a second row.
- Cost to reverse: low; the hosted run covers the skipped jobs, and a tier-3 run can follow at the merge gate.
- Tags: test-tools, process

### STA-404 · step 7 · 2026-12-19 — Rebase onto STA-353 slice A

- Question: How does the branch take in #302 (STA-353 slice A), which merged into main at 1c09c818 and shares `scenarios/run-log.md` with the branch, and which tiers does the rebased head need?
- Alternatives: rebase onto 1c09c818 and rerun the tiers of the step 7 entry above; rebase and rerun only the tiers whose files #302 touches; rebase and add tier 3.
- Choice: rebase and rerun the tiers of the step 7 entry above. `git rebase origin/main` replayed all nine commits without a conflict; the union merge of `scenarios/run-log.md` kept main's 47 new rows and the branch's 10 rows, the branch's rows after main's. `git patch-id --stable` gives the same ID before and after for eight commits; 4b7993ab became f6480013 with a new ID (cf9574e0 before, 1df8f1cc after), and its diff differs only in the context lines and line numbers of its `scenarios/run-log.md` hunk. The reviewed head 4b7993ab of review 1 is that commit, so the reviewed code is unchanged. #302 touches no file of this branch, but it changes `e2e-aws/src/` (`journey.ts`, `installers.ts`, `push-steps.ts` and the new `lambda-durations.ts` with its unit test), `apps/local-data-server/`, `packages/testkit/` and `packages/protocol-primitives/`, which the e2e-aws unit run, the CLI integration suites and tier 2 exercise, so a narrower set would leave those runs unconfirmed on the combined code. Tier 3 stays out for the reason of the step 7 entry above: the branch changes no deployed code and no tier-3 path. The CI jobs "Browser (storage-sqlite, offline copy)", "Exchange-round model (TLC)", "Example app (tier 2)" and "Example app (copied out)" stay with the hosted run, as before.
- Cost to reverse: none; the entry records a rebase with unchanged patches and the runs in `tiers.md`.
- Tags: rebase, test-tools

### STA-404 · step 7 · 2026-12-19 — Review exemptions after the rebase onto STA-353 slice A

- Question: Does the rebase of 2026-12-19 onto 1c09c818 need a second review, given that it rewrote every reviewed commit?
- Alternatives: order a review of the rebased branch; exempt the rebased review and the two record commits after it by section "Reviews: judgment over ritual" of the coordinator skill.
- Choice: exempt them. The reviewed head 4b7993ab became f6480013, and its diff differs from the original only in the context lines of its `scenarios/run-log.md` hunk; the review's fix 941361ca became 0290e307 and the review commit cc51f1dd became 8c9f12f2, both with unchanged stable patch IDs (decision "Rebase onto STA-353 slice A" above). 1eee48b6 and 864f2021 hold run records, decision entries and state only.
- Cost to reverse: low, one short review.
- Tags: process, review

- Review exemption: 8c9f12f2b9a1 — review 1 rebased onto 1c09c818; the reviewed commits keep their patches apart from run-log context lines
- Review exemption: 1eee48b66660 — run records, decision entries and state only; no code, test or scenario text changed
- Review exemption: 864f2021154a — run records, decision entries and state only; no code, test or scenario text changed
