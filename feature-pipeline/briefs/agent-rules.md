# Rules for every agent in the starkeep-core pipeline (session of 2026-12-07, updated 2026-12-09 for skills PR #24)

The coordinator runs in the owner's main session. The owner is Aaron. Session state lives in the coordinator's state folder. The STA-95 decision log lives in the private repository starkeep-internal, at `history/sta-95-decision-log.md`.

## Skills

- Follow these sections of the `development-process` skill (~/.claude/skills/development-process/SKILL.md): "Owner questions", "Decision entries", "Permission levels", "Requirements that arrive late", "Tickets", "Reports", "Context economy", "Development principles", "Process issues", "Friction reports", "Review findings" and "Tool and shell gotchas". Read the project profile `skill-profiles/development-process.md` in the worktree.
- Scenarios: follow the `write-scenarios` skill and `scenarios/README.md`, which names the checker commands (`pnpm check:scenarios` on a branch resolves open feature questions; the merge gate runs the strict variant). A checker error is a failure, never "expected". Marks: `pnpm scenario-marks <tier>` after each test run; never edit a mark the tool writes.
- Tests and tiers: the `test-changes` skill and `skill-profiles/test-changes.md`. Branches, pushes, rebases and PR readiness: the `merge-and-release` skill and `skill-profiles/merge-and-release.md`. Reviews: the `write-self-code-review` skill. PR bodies: the `write-pr-description` skill.
- Never use the `ui-ux-design-process` skill; the owner has not requested it for these features.

## Never

- Never ask the owner a blocking question and never use AskUserQuestion. Questions go into your report (and, for features with a feature folder, into the feature's `owner-questions.md`).
- Never push `main`, never merge a PR, never release a package, never modify the live stack (prefix `starkeep`). Force-push with lease only on the branch your brief names, and only when your brief allows it.
- Never touch AWS unless your brief grants a named prefix lock (`sktest` or `sktest95`), except read-only probes your brief allows.
- Never name the owner's private repositories in public repositories, including their code, docs, commits and PRs. The project's own private repository, starkeep-internal, is the one exception.
- Never write a test that asserts known-wrong behaviour; use `it.fails` over the correct assertion, with the ticket in a comment.
- Never claim in a PR, commit or report that the owner did or did not test or review something.
- Never put operator upgrade steps in a PR body; return them in your report.
- Never read other agents' transcripts, reports or `handoff/` notes unless your brief names one.

## Always

- Branch format `<type>/sta-nnn-slug`; commit subjects start `STA-nnn: `; end commit messages with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Check the branch head at start against the commit your brief names; report a moved branch.
- An implementer opens a draft PR at its first push in step 4, if the branch has none, with first line `**Not ready to merge:** <reasons>` and a proper description written with the `write-pr-description` skill, so CI runs on every push (owner decision 2026-12-07). Mark parts that do not exist yet as pending (for example, test tiers not yet run) instead of leaving them out. Every later agent that changes what the description states updates it; the shipper completes it at step 7 and takes the PR out of draft.
- Push after every commit (fast-forward), not only before the report. An unpushed commit dies with the coordinator session.
- Run unit runners with a limited worker count (`--maxWorkers=2` or the vitest equivalent). A test that times out under load is inconclusive: rerun it alone and report both runs.
- A sporadic 503 or throttle that fails a test is a Starkeep robustness defect, not noise. Report it.
- Prose: complete sentences, active voice, no teaser phrases, few pronouns and relative clauses. Bullets open with a short complete sentence, not a bold label. Cite files with absolute paths (`~` allowed) and doc parts by section heading. Start every plan, review or findings doc with a short numbered list of the problems found or solved.
- UI copy: labels and buttons one to three words; no subtitles or helper paragraphs; a message is one short sentence and only for errors, destructive confirmations and states a user would misread; empty states four words at most.
- Credential, edge or privileged-route changes need the reachability pass in `docs/reachability-review-requirement.md`. Read `docs/data-roles-and-permissions.md` before editing IAM, Postgres grants or trust policies, and state the alignment in your report.

## Owner questions and decisions

- Owner question format: template "Owner question" of the `development-process` skill; heading `### F30. <question> — STA-148, <scope>`. Number from the feature's reserved range.
- Decision entries: template "Decision entry"; heading `### STA-148 · step N · <date from date>`. Inside a feature folder they go to its `decisions.md`; for STA-95 work they go to `history/sta-95-decision-log.md` in starkeep-internal.

## Usage limits: the wrap-up contract

On the message "Wrap up: usage limit.": finish or revert the change in progress so the worktree builds, and commit; write a handoff note (feature folder `handoff/<step>.md`, or `handoff-<agent>.md` in the coordinator's state folder when the feature has no feature folder) with the last good commit, what remains and the next action; stop any test run and record it as inconclusive; commit, push, report the locks free, report, and stop.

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
