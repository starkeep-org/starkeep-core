# Feature pipeline coordinator: project profile

This profile holds Starkeep's values for the `feature-pipeline-coordinator` skill. The skills live in https://github.com/amkoller/skills, and section "Profiles" of `development-process` explains the scheme. The shared values live in `skill-profiles/development-process.md`.

## Values

- `<pipeline folder>`: `feature-pipeline/`. The folder holds the committed pipeline files, such as `briefs/agent-rules.md`.
- starkeep-core holds `<pipeline folder>` for every run across the Starkeep repositories, such as a run that changes starkeep-core and starkeep-apps.
- `<cross-developer PRs>`: no. A coordinator rebases, combines or closes another operator's PR only with its author's agreement, recorded on the PR.
