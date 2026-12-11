# STA-356 Scenario standard version 3 in starkeep-core and starkeep-apps

- ID: STA-356
- Short name: Scenario standard v3
- Ticket: STA-356
- Size: normal, in two slices: core (this branch) and apps (starkeep-apps branch `chore/sta-356-scenario-standard-v3`, stacked on apps #90)
- Order: 4
- Operator: amkoller
- Step: 3 plan done (combined steps 1 to 3, fast track): `pipeline/sta-356/plan.md`
- Next: step 4 implementation by the shipper-implementer: one upgrade commit in core on this branch and one in apps on a new `chore/sta-356-scenario-standard-v3` branch on apps #90, by plan sections "Steps per repository" and "Test plan". F70 (Merge-safe) waits for the owner.
- Blocked by: amkoller/skills PR #52 (combination C1, read at 4f2f4bba) must merge before either PR is marked ready; core #283 and apps #90 merge first (stack bases)
- PR: none yet
- Branch base: origin/feat/sta-295-common-data-rename (core #283); retarget to main after #283 merges
- IDs: F70…79; repository questions core Q60…64, apps Q96…100; no new scenario IDs (format migration only)
- Updated: 2026-12-10 23:10

## Request

Run the coordinator to finalize the skills in amkoller/skills and get them ready to merge, also open and get ready any relevant related PRs in starkeep core and starkeep apps

## Intake notes

- The skills combination C1 moves the scenario standard to version 3 (amkoller/skills #48: defects need an observed failure, a fault's Given names its cause, per-version migration steps). starkeep-core and starkeep-apps declare version 1 and carry checker copies from skills d8ddc67, so the skill's checker reports a readme-version error on both mains today (STA-356).
- The upgrade follows section "Migrate a scenario folder" of the `write-scenarios` skill: README section "The standard" from the template, the checker copy replaced whole, v1 to v2 (fixed names of cited tests), v2 to v3 (each `# Defect:` line keeps an observed failure or becomes a `# Review:` line; faults without a cause get a `# Review:` line). The same PRs bump `<skills version>` in both repositories' `skill-profiles/development-process.md`.
- Collisions: core #283 touches 18 scenario files and apps #90 all 6; both stack bases avoid a format sweep conflict.
