# STA-356 Scenario standard version 3 in starkeep-core and starkeep-apps

- ID: STA-356
- Short name: Scenario standard v3
- Ticket: STA-356
- Size: normal, in two slices: core (this branch) and apps (starkeep-apps branch `chore/sta-356-scenario-standard-v3`, stacked on apps #90)
- Order: 4
- Operator: amkoller
- Step: intake done
- Next: step 1 requirements and step 3 plan (format migration; combined document), after amkoller/skills combination C1 settles the version 3 text
- Blocked by: amkoller/skills combination C1 (chore/evidence-tests-and-constraints) for the final standard and checker; core #283 and apps #90 merge first (this branch stacks on #283)
- PR: none yet
- Branch base: origin/feat/sta-295-common-data-rename (core #283); retarget to main after #283 merges
- IDs: F70…79; repository questions core Q60…64, apps Q96…100; no new scenario IDs (format migration only)
- Updated: 2026-12-10 23:00

## Request

Run the coordinator to finalize the skills in amkoller/skills and get them ready to merge, also open and get ready any relevant related PRs in starkeep core and starkeep apps

## Intake notes

- The skills combination C1 moves the scenario standard to version 3 (amkoller/skills #48: defects need an observed failure, a fault's Given names its cause, per-version migration steps). starkeep-core and starkeep-apps declare version 1 and carry checker copies from skills d8ddc67, so the skill's checker reports a readme-version error on both mains today (STA-356).
- The upgrade follows section "Migrate a scenario folder" of the `write-scenarios` skill: README section "The standard" from the template, the checker copy replaced whole, v1 to v2 (fixed names of cited tests), v2 to v3 (each `# Defect:` line keeps an observed failure or becomes a `# Review:` line; faults without a cause get a `# Review:` line). The same PRs bump `<skills version>` in both repositories' `skill-profiles/development-process.md`.
- Collisions: core #283 touches 18 scenario files and apps #90 all 6; both stack bases avoid a format sweep conflict.
