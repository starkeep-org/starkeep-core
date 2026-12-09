# STA-323: decisions

### STA-323 · step 3 · 2026-12-08

- Question: How does a `--reports` or `--inconclusive` row learn the commit and the command that ran?
- Alternatives: a run record that the tool writes at the run's start in `.scenario-reports/<tier>.run.json`; required `--commit` and `--command` on every such row; the head at logging time, as today.
- Choice: the run record, with `--command` required when no record matches the named reports, and a refusal of a `HEAD` newer than the reports unless `--commit` names the commit. The record covers the common case (a tool run judged inconclusive) with no copying, and the two checks stop a hand rerun from borrowing the tier's command or a later head.
- Cost to reverse: low, one helper in `scripts/scenario-marks.mjs`.
- Tags: tooling, scenarios

### STA-323 · step 3 · 2026-12-08

- Question: Where does a cloud row name its stack?
- Alternatives: environment assignments at the start of the command cell; a new environment column in `run-log.md`.
- Choice: assignments in the command cell (`STARKEEP_AWS_STACK_PREFIX=… STARKEEP_AWS_E2E_REGION=… STARKEEP_AWS_TEARDOWN=… pnpm …`), because the cell then reads as a command one can rerun, and a new column would change the table that #271, #254 and #273 append to.
- Cost to reverse: low, one function.
- Tags: tooling, cloud

### STA-323 · step 3 · 2026-12-08

- Question: How does the `browser` tier write reports for a `test:browser` script that chains Vitest and Playwright with `&&`?
- Alternatives: run each part of each package's script through `pnpm --filter <package> exec` with its own JSON reporter; `pnpm turbo run test:browser -- <reporter arguments>`; a reporter path read from an environment variable in every browser config.
- Choice: run each part, after a build of the selected packages, and log the build and the parts as they ran, joined by `; `. Turbo appends arguments to the last part only, so Vitest would get no reporter and Playwright would get Vitest's flags. Config changes would repeat in every package and touch #254's files.
- Cost to reverse: low, one tier definition.
- Tags: tooling, browser

### STA-323 · step 3 · 2026-12-08

- Question: Which mark wins when both sides of a rebase changed the same test's state or the same `# Result:` line?
- Alternatives: the earlier date for the same state and the later date for different states, failing first on a tie; the newest state always; the side being replayed always.
- Choice: the first rule, because a mark's date and commit name the run that first showed the state (scenarios README, section "Result marks"), and a newer observation of a different state replaces an older one. Failing wins a same-day tie, because a stale red mark prompts a rerun, while a stale green mark hides a failure. A dated mark beats `not run yet` and `no test yet`.
- Cost to reverse: low, one comparison function.
- Superseded: by the step-6 decision on states that differ; failing now wins whatever the dates.
- Tags: tooling, scenarios, git

### STA-323 · step 3 · 2026-12-08

- Question: How does each clone get the merge driver?
- Alternatives: `pnpm scenario-marks install-merge-driver`, named in the worktree setup and the profile, with a warning on every marks run while the driver is missing; a `postinstall` step that writes git config.
- Choice: the explicit command with the warning. The git config is shared by every worktree of a clone, so one call covers them, and `pnpm install` keeps from writing git config, also in CI. Git falls back to its text merge for an unregistered driver, so a clone without it loses nothing.
- Cost to reverse: low.
- Tags: tooling, git

### STA-323 · step 3 · 2026-12-08

- Question: Does this change take STA-290's item "rewrite marks whose commit is not an ancestor of HEAD"?
- Alternatives: take the item; leave the item on STA-290.
- Choice: leave the item on STA-290. Under rebase-only merges every branch mark names a commit that leaves the branch at each rebase, so the rewrite needs a rule for what the new mark states, which none of STA-323's changes decide. The worker limit and the package filter fall out of the logged-command change, so this change takes those two.
- Cost to reverse: low.
- Tags: tooling, scope

### STA-323 · step 6 · 2026-12-08

- Question: Which state wins when the two sides of a rebase hold different states for one test or one scenario's mark (review 1, problem 7)?
- Alternatives: failing wins whatever the dates, and the same state keeps the earlier date; the later date wins, with failing on a same-day tie (the step-3 rule).
- Choice: failing wins whatever the dates, because the merged `# Result:` line must agree with `test-states.json`, and a later passing run on one side says nothing about a failure the other side saw. Under the step-3 rule a scenario could read passing while a cited test failed in the merged states. This replaces the step-3 decision "Which mark wins when both sides of a rebase changed the same test's state or the same `# Result:` line?". The coordinator decided.
- Cost to reverse: low, one comparison in `pickObservation` in `scripts/scenario-marks.mjs` and one sentence in section "Rebases" of `skill-profiles/merge-and-release.md`.
- Tags: tooling, scenarios, git

### STA-323 · step 6 · 2026-12-08

- Question: How do the `browser` tier's marks relate to the `unit` tier's marks for the same tests (review 1, problem 8)?
- Alternatives: share one state per test and document it, with a ticket for browser-only failures; store browser states under tier-qualified keys, which changes the stored format of `test-states.json`; let the browser tier mark only tests the unit tier does not run.
- Choice: share one state per test, documented in section "Tooling" of `scenarios/README.md` and section "Tiers" of `skill-profiles/test-changes.md`, with STA-330 for keeping browser-only failures. No scenario cites a browser-only test today, so no mark is wrong yet. The coordinator decided.
- Cost to reverse: medium, STA-330 changes how states combine across tiers.
- Tags: tooling, scenarios, browser

### STA-323 · step 6 · 2026-12-08

- Question: How do runner arguments after `--` reach a `test:browser` script that mixes Vitest and Playwright parts (review 1, problem 9)?
- Alternatives: pass `-t "<pattern>"` to Vitest parts and translate it to `--grep` for Playwright parts, and refuse an option that a part's runner does not take; refuse every runner argument for mixed parts; document that runner arguments suit single-runner packages only.
- Choice: translate `-t` and refuse what a part's runner does not take, with a message that names the part, because a name filter is the common partial rerun and both runners can honour it. Test files reach every part. Each part's logged command shows the arguments that part received. The coordinator decided.
- Cost to reverse: low, two helpers in `scripts/scenario-marks.mjs`.
- Tags: tooling, browser

### STA-323 · step 6 · 2026-12-08

- Question: Which labels do the driver's conflict markers carry (review 1, nit)?
- Alternatives: git's own labels through `%S`, `%X` and `%Y`, with `ours`, `base` and `theirs` when git leaves them unexpanded; the plain labels always.
- Choice: git's labels with the fallback, because in a rebase `ours` is the upstream, and git's own `HEAD` and replayed-commit labels keep a person from mistaking the sides. The installed git 2.50 expands them, as a probe on 2026-12-08 showed (`X=['HEAD'] Y=['<sha> (<subject>)']`). The coordinator decided.
- Cost to reverse: low, the driver string and one helper.
- Tags: tooling, git
