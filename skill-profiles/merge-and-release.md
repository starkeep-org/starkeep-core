# Merge and release: project profile

This profile holds Starkeep's values for the `merge-and-release` skill.

## Values

- `<branch format>`: `<type>/sta-nnn-slug`, with the type `fix`, `feat`, `chore`, `docs`, `test` or `refactor`.
- `<commit format>`: every subject starts with `STA-nnn: `.
- `<merge method>`: rebase only, so every commit lands on main and must stand alone. The owner merges.
- `<CI workflows>`: `CI` (`.github/workflows/ci.yml`), every job green on the PR's head commit.
- `<upgrade policy>`: none yet. Other people run Starkeep, so a change that breaks existing deployments names its upgrade path in the plan, and the owner approves it.
- `<release process>`: add a changeset with the change, merge the version PR, and the owner runs `pnpm release:publish`. An agent never releases (section "Permission levels" of the development-process profile).
- `<package sources>`: Probe builds `@starkeep/app-client` from the checkout, so Probe's tests cover unreleased app-client changes. The apps' e2e harnesses (`@starkeep/e2e`, `@starkeep/e2e-aws`) build from the core checkout, so an app's tier-2 and tier-3 runs test platform-side changes, such as the data servers, storage and sync, with no release and no link. Only changes to `@starkeep/app-client` and `@starkeep/admin-manifest` need a release or a temporary link before an app tests them.
- `<live deployment check>`: the live cloud may run an unmerged feature branch. Before a redeploy, compare `packages/admin-installer/src/builtin-programs/` between the live branch and the deploy branch, and check the Lambda modification times against recent deploys. The installer has no preview mode. `starkeep cloud status` shows the commit each cloud app runs and the bootstrap's changes from this checkout's template.
