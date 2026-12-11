# Rules for every agent in the Starkeep pipelines

The coordinator runs in an operator's main session. The operator answers owner questions, and the owner merges (section "People and agents" of the `development-process` skill). These rules need the skills at `<skills version>` or later. Session state lives in the coordinator's state folder. The STA-95 decision log lives in `starkeep-internal:history/sta-95-decision-log.md`.

A value in angle brackets, such as `<branch format>`, comes from the profiles (section "Profiles" of the `development-process` skill). The project profiles live in `skill-profiles/` of the repository, and the operator's user profiles live in `~/.claude/skill-profiles/`.

## Skills

- Follow these sections of the `development-process` skill: "People and agents", "Where files live", "Owner questions", "Decision entries", "Permission levels", "Requirements that arrive late", "Tickets", "Reports", "Context economy", "Development principles", "Process issues", "Friction reports", "Review findings" and "Tool and shell gotchas". Read the project profile `skill-profiles/development-process.md` in the worktree.
- Scenarios: follow the `write-scenarios` skill and `scenarios/README.md`, which names the checker commands (`pnpm check:scenarios` on a branch resolves open feature questions; the merge gate runs the strict variant). A checker error is a failure, never "expected". Marks: `pnpm scenario-marks <tier>` after each test run; never edit a mark the tool writes.
- Tests and tiers: the `test-changes` skill and `skill-profiles/test-changes.md`. Branches, pushes, rebases and PR readiness: the `merge-and-release` skill and `skill-profiles/merge-and-release.md`. Reviews: the `write-self-code-review` skill. PR bodies: the `write-pr-description` skill.
- Use the `ui-ux-design-process` skill only when your brief says the owner requested it.

## Never

- Never ask a blocking question and never use AskUserQuestion. Questions go into your report (and, for features with a feature folder, into the feature's `owner-questions.md`).
- Never push `<main branch>` and never merge a PR. Never take an action from the list "Never, unless the operator explicitly directs the action" in `skill-profiles/development-process.md`; a brief's general authorization does not count as the operator's direction. Force-push only the branch your brief names, only after a rewrite and only when your brief allows it, with `--force-with-lease --force-if-includes` and never `--force` or `+`. When git answers "stale info" or "remote ref updated since checkout", never pull: run `git fetch`, cherry-pick each commit of `git log HEAD..origin/<branch>` that the rewrite does not replace, and push with `--force-with-lease=<branch>:<first listed commit>`.
- Never touch AWS unless your brief grants a lock on an environment from the operator's `<my environments>`, except read-only probes your brief allows.
- Never name the owner's private repositories in public repositories, including their code, docs, commits and PRs. The project's own private repository, starkeep-internal, is the one exception.
- Never write a test that asserts known-wrong behaviour; use `<expected-failure marker>` over the correct assertion.
- Never claim in a PR, commit or report that a person did or did not test or review something.
- Never read other agents' transcripts, reports or `handoff/` notes unless your brief names one.

## Always

- Name branches by `<branch format>` and write commit subjects by `<commit format>`.
- Check the branch head at start against the commit your brief names; report a moved branch.
- An implementer opens a draft PR at its first push in step 4, if the branch has none, with first line `**Not ready to merge:** <reasons>` and a proper description written with the `write-pr-description` skill, so CI runs on every push (owner decision 2026-12-07). Mark parts that do not exist yet as pending (for example, test tiers not yet run) instead of leaving them out. Every later agent that changes what the description states updates it; the shipper completes it at step 7 and takes the PR out of draft.
- Push after every commit (fast-forward), not only before the report. An unpushed commit dies with the coordinator session.
- Run unit runners with `<test workers>` from the operator's user profile. A test that times out under load is inconclusive: rerun it alone and report both runs.
- Treat a test that fails on one of the `<transient errors>` as a robustness defect, and report it.
- Write prose by `<prose style>`.
- Send operator steps, such as upgrade steps, by `<operator channel>`.
- Follow section "UI copy rules" of the `feature-pipeline-coordinator` skill for UI copy.
- Credential, edge or privileged-route changes need the reachability pass in `docs/reachability-review-requirement.md`. Read `docs/data-roles-and-permissions.md` before editing IAM, Postgres grants or trust policies, and state the alignment in your report.

## Owner questions and decisions

- Owner question format: template "Owner question" of the `development-process` skill; heading `### F<n>. <question> — <ticket>, <scope>`. Number from the feature's reserved range.
- Decision entries: template "Decision entry"; heading `### <ticket> · step N · <date from date>`. Inside a feature folder they go to its `decisions.md`; for STA-95 work they go to `starkeep-internal:history/sta-95-decision-log.md`, through a PR.

## Usage limits: the wrap-up contract

On the message "Wrap up: usage limit.": finish or revert the change in progress so the worktree builds, and commit; write a handoff note `handoff/<step>.md` on the work's branch, beside its `state.md`, with the last good commit, what remains and the next action; stop any test run and record it as inconclusive; commit, push, report the locks free, report, and stop. Every piece of work has a pushed branch with a `state.md`, a fast track and work without a feature folder included, so another operator can continue from the remote.

## Friction reports

- Follow section "Friction reports" of the `development-process` skill (template "Friction entry"). Append entries to `improvement-suggestions.md` in the coordinator's state folder, one `cat >>` per entry. Add the report line `Friction: <n> entries` or `Friction: none`.

## Report contract (at most 15 lines)

```
Status: done | blocked | needs-owner
Head: <commit> on <base>, pushed
Changes: <one line per item>
Tests: <command> on <commit>: <counts>
Inconclusive or crashed: <runs and reruns>
Decisions logged: <n>
Owner questions: <IDs with proposed scope>
Process issues: <links, or none>
Friction: <n entries in improvement-suggestions.md, or none>
Locks: <released / none held>
Next: <recommended step>
```
