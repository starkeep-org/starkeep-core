# STA-356 Scenario standard version 3 in starkeep-core and starkeep-apps

- ID: STA-356
- Short name: Scenario standard v3
- Ticket: STA-356
- Size: normal, in two slices: core (this branch) and apps (starkeep-apps branch `chore/sta-356-scenario-standard-v3`, stacked on apps #90)
- Order: 4
- Operator: amkoller
- Step: 5 review 1 done (revA-356): `pipeline/sta-356/review-1.md`, reviewed core 990598b1 and apps e0eda6a. Fixes: core b713cf5c (plan aligned with D6 and D7) and both PR first lines; no scenario, checker or profile change.
- Next: rest of step 5, if the coordinator runs another reviewer. After skills #52 merges, set line 2 of both checker copies to the `main` commit (decision D5). F70 (Merge-safe) waits for the owner; no ticket changed.
- Blocked by: amkoller/skills PR #52 (combination C1, copied at a6ca66d) must merge before either PR is marked ready; core #283 and apps #90 merge first (stack bases)
- PR: core https://github.com/starkeep-org/starkeep-core/pull/285 (draft), apps https://github.com/starkeep-org/starkeep-apps/pull/91 (draft)
- Branch base: origin/feat/sta-295-common-data-rename (core #283); retarget to main after #283 merges
- IDs: F70…79; repository questions core Q60…64, apps Q96…100; no new scenario IDs (format migration only)
- Updated: 2026-12-10 23:46

## Request

Run the coordinator to finalize the skills in amkoller/skills and get them ready to merge, also open and get ready any relevant related PRs in starkeep core and starkeep apps

## Intake notes

- The skills combination C1 moves the scenario standard to version 3 (amkoller/skills #48: defects need an observed failure, a fault's Given names its cause, per-version migration steps). starkeep-core and starkeep-apps declare version 1 and carry checker copies from skills d8ddc67, so the skill's checker reports a readme-version error on both mains today (STA-356).
- The upgrade follows section "Migrate a scenario folder" of the `write-scenarios` skill: README section "The standard" from the template, the checker copy replaced whole, v1 to v2 (fixed names of cited tests), v2 to v3 (each `# Defect:` line keeps an observed failure or becomes a `# Review:` line; faults without a cause get a `# Review:` line). The same PRs bump `<skills version>` in both repositories' `skill-profiles/development-process.md`.
- Collisions: core #283 touches 18 scenario files and apps #90 all 6; both stack bases avoid a format sweep conflict.

## Step 4 notes

- Decisions D6 (one `# Review:` line per item, replaces D2) and D7 (one ticket per shared suite, replaces D3): STA-357 (tier-3 journey) and STA-358 (label contract).
- Checks on both heads: `pnpm check:scenarios` and `pnpm check:scenarios:strict` report 0 errors; `--fixed-names` lists 191 core lines (114 case-table lines, 77 in shared suites) and 0 apps lines. Neither repository keeps `defects.md`.
