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
