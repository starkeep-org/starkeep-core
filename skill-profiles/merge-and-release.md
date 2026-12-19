# Merge and release: project profile

This profile holds Starkeep's values for the `merge-and-release` skill.

## Values

- `<branch format>`: `<type>/sta-nnn-slug`, with the type `fix`, `feat`, `chore`, `docs`, `test` or `refactor`. Work under a GitHub fallback ticket uses `<type>/gh-nnn-slug`.
- `<commit format>`: every subject starts with `STA-nnn: `, or with `#nnn: ` under a GitHub fallback ticket.
- `<no-ticket ID>`: none. Starkeep has no ID for housekeeping without a ticket, so housekeeping, such as an operator's working-documents PR, takes a ticket of its own, and its branch and commits follow `<branch format>` and `<commit format>` with that ticket.
- `<merge method>`: rebase only, so every commit lands on main and must stand alone. The owner merges.
- `<CI workflows>`: `CI` (`.github/workflows/ci.yml`), every job green on the PR's head commit.
- `<hosted CI trigger>`: a draft is free; `gh pr ready` starts the run. The `CI` workflow skips every job while a PR is a draft and runs on the `ready_for_review` event and on each later push. Source: the owner's answer to Q2 of the process triage of 2026-12-16 (amkoller/skills#126, #127).
- `<upgrade policy>`: none yet. Other people run Starkeep, so a change that breaks existing deployments names its upgrade path in the plan, and the owner approves it.
- `<release process>`: add a changeset with the change, merge the version PR, and the owner runs `pnpm release:publish`. An agent never releases (section "Permission levels" of the development-process profile).

## Rebases

- `scenarios/run-log.md` merges by union, and the marks tool's merge driver merges `scenarios/test-states.json` and the `# Result:` lines of the area files. Register the driver once per clone with `pnpm scenario-marks install-merge-driver`; git falls back to a text merge without it. A rebase then stops only on a conflict that holds more than marks, such as a step changed next to a `# Result:` line.
- When both sides changed one test's state or one scenario's mark, the driver keeps the failing state whenever the two states differ, whatever the dates, and the earlier date when both hold the same state. A merged mark therefore never reads passing while a cited test fails in `test-states.json`. Conflict markers name the sides as git's own do: `HEAD` for the upstream and the replayed commit for the branch. After the rebase, rerun the tiers on the rebased commit; the new run corrects any mark the merge picked.
- When the driver cannot start, for example when `node` is missing from a git client's path, git stops with the file conflicted but holding only the upstream side, without markers; `git add` at that point drops the branch's side. Fix the cause and run `git checkout -m <file>`, which reruns the merge through the driver, or run `git --attr-source=$(git hash-object -t tree /dev/null) checkout -m <file>` to get git's text markers and resolve them by hand; a plain `git checkout -m` repeats the failure while the driver cannot start.

## Changesets and dependencies

- Only published packages take changesets. A change to a private package, such as `@starkeep/admin-installer`, gets no changeset; describe it in the changeset text of a published package the same change touches, or in the PR.
- A changeset that names both a private and a published package fails `changeset status` with "Mixed changesets that contain both ignored and not ignored packages", although older changesets on main mix the two.
- CI fails a PR whose published packages changed without a changeset. Run `pnpm changeset status --since=origin/main` before pushing.
- After changing dependencies, run `pnpm install --frozen-lockfile --ignore-scripts` before pushing, and match a dependency's range to any root `pnpm.overrides` entry. `pnpm add` can write an exact specifier that the local install accepts and CI's frozen install refuses.
- `<package sources>`: Probe builds `@starkeep/app-client` from the checkout, so Probe's tests cover unreleased app-client changes. The apps' e2e harnesses (`@starkeep/e2e`, `@starkeep/e2e-aws`) build from the core checkout, so an app's tier-2 and tier-3 runs test platform-side changes, such as the data servers, storage and sync, with no release and no link. Only changes to `@starkeep/app-client` and `@starkeep/admin-manifest` need a release or a temporary link before an app tests them.
- `<live deployment check>`: the live cloud may run an unmerged feature branch. Before a redeploy, compare `packages/admin-installer/src/builtin-programs/` between the live branch and the deploy branch, and check the Lambda modification times against recent deploys. The installer has no preview mode. `starkeep cloud status` shows the commit each cloud app runs and the bootstrap's changes from this checkout's template.
