# Development process: project profile

This profile holds Starkeep's values for the `development-process` skill and the values that several skills share. The skills live in https://github.com/amkoller/skills, and section "Profiles" of `development-process` explains the scheme.

## Values

- `<main branch>`: main
- `<scenario folder>`: `scenarios/`. The folder's `README.md` names the defect home and the marks tool.
- `<working documents>`: `../starkeep-internal/plans/`, the checkout of `starkeep-org/starkeep-internal` beside the Starkeep repositories. The repository is private.
- `<ticket tracker>`: Linear team STA, IDs like STA-123. When Linear refuses a ticket because the workspace hit its free issue limit, file a GitHub issue in `starkeep-org/starkeep-core` instead, with IDs like `#123`, and name the fallback in the report. The fallback holds until the issue limit gets a lasting fix.
- `<duplicate search>`: no; file a ticket directly
- `<prose style>`: complete sentences, active voice, no teaser phrases, few pronouns and relative clauses
- `<operator channel>`: flag the step to the owner in chat; the owner picks the channel
- `<worktree setup>`: `pnpm install --frozen-lockfile`; copy `.env.local` from the main worktree, because git ignores the file and it holds `STARKEEP_AWS_E2E_REGION`; install the Playwright browsers that CI installs, with `pnpm --filter @starkeep/storage-sqlite exec playwright install chromium firefox webkit` and `pnpm --filter @starkeep/e2e exec playwright install chromium`; and register the scenario-marks merge driver with `pnpm scenario-marks install-merge-driver`, once per clone.

## Design rules

- Every resource an install creates outside Pulumi state gets removed by each teardown path that covers the install, unless the removal has side effects, such as deleting Cognito clients or deployment settings. Ask the owner before adding a removal with side effects.
- `scripts/teardown-bootstrap.sh` changes in lockstep with the bootstrap resources.

## Permission levels

### Never, unless the operator explicitly directs the action

- Modify the live stack. Test stacks are excluded.
- Release a package.

### The owner approves before the agent acts

### The agent decides and reports afterwards

### The agent decides and flags a grey area
