# STA-290: make starkeep-core test commands do what their names say

This fast-track document replaces steps 1 to 3 (requirements, scenarios, plan) for a tooling change. The branch `fix/sta-290-test-commands` starts at `1ce02a8e` on `main`. Core #276 (scenario-marks), #277 (e2e-aws harness) and #278 (teardown, fake AWS) were ready to merge when the work started, so the branch rebases onto `main` as each one lands.

## Problems

1. `vitest run --project unit` fails with "No projects matched the filter" in the packages that define no `unit` project, such as aws-bootstrap and iam-permission-tests.
2. The root `package.json` has no `test:browser` script.
3. admin-installer's typecheck covers only `src/**`, so its tests and scripts go unchecked.
4. No guard stops a unit test from opening a socket to a host other than loopback.
5. A unit run inherits the operator's `AWS_*` variables and `AWS_PROFILE`, so a unit test or a process it starts can reach a live account.
6. A unit run of admin-installer printed "error: ExpiredToken: The security token included in the request is expired", which agents read as a real AWS call.
7. `skill-profiles/test-changes.md` names no single unit command per package, omits the cloud data server's test folder, and lacks the rule against building beside a unit run.
8. `pnpm scenario-marks` keeps a mark whose commit a rebase removed from the branch.

Out of scope: the worker limit, the package filter and the run log of `scenario-marks` (core #276, STA-323).

## Requirements

- R1. Every workspace package with unit tests runs them with `pnpm test` in its folder, and every package with a `vitest.config.ts` also accepts `vitest run --project unit`. The cloud end-to-end harnesses keep their journey as the default config.
- R2. `pnpm test:browser` at the root runs every package's browser suites.
- R3. `pnpm typecheck` in admin-installer checks `src`, `__tests__` and `scripts`.
- R4. One shared setup file runs first in every unit project. The setup refuses a TCP connection to any host other than loopback, and fails the test that tried, even when the code under test swallows the error.
- R5. The same setup removes every `AWS_*` variable, `AWS_PROFILE` included, before a test file loads.
- R6. Find the unit test behind the `ExpiredToken` line and stub its output or its call.
- R7. The profile names each test command once.
- R8. The marks item lands only with a clear rule for the new mark (decision in `decisions.md`).

## Findings

- The `ExpiredToken` line comes from a fixture, not from AWS. The test "turns a failure after a credential error in the run's output into CREDENTIALS_EXPIRED" in `packages/admin-installer/__tests__/operations/run.test.ts` writes that exact line to `process.stdout`, because `runOperation` watches the process output for Pulumi's credential errors. `runOperation` passes each write through to the real stream, so every unit run printed the line. Running the file alone on `1ce02a8e` printed the line once and passed 11 of 11.

## Plan

- Add `vitest.shared.ts` at the repository root with `unitProject()`, which names the project `unit` and puts `vitest.unit-setup.ts` first in its setup files. Every package's unit project uses `unitProject()`; the packages without a config get a `vitest.config.ts`, and every `test` script becomes `vitest run --project unit`.
- The cloud harnesses (`e2e-aws`, `e2e-aws-custom-domain`) keep their journey config as the default, and their unit config adds the shared setup.
- `vitest.unit-setup.ts` patches `net.Socket.prototype.connect`, which `net`, `tls`, `http`, `https` and `fetch` all reach, and fails the test in `afterEach` when it refused a connection.
- admin-installer gets `tsconfig.typecheck.json` over `src`, `__tests__` and `scripts`, as sync-engine does, and the type errors it finds get fixed.
- The run test swallows its fixture line through a stub of `process.stdout.write`.
- The cloud data server's tests aim their database at `aurora.invalid`, which the guard refuses without failing the test (decision 5).

## State

- Branch `fix/sta-290-test-commands`, PR #280, rebased on `main` at `ed3a35bb` after core #276 and #277 merged, then on `d2b5b0ba` after core #278 merged, with no conflict. ~/projects/starkeep/2026-12-09-sta-290-rebase.md names each conflict of the first rebase and its resolution.
- Unit tier: `VITEST_MAX_WORKERS=2 pnpm scenario-marks unit` on `aba46f2a`: 5582/0/0, all 35 turbo tasks green; 93 marks rewritten by decision 1, reverted in `1d93e333`.
- Review 1 (~/projects/starkeep/2026-12-08-sta-290-review-1.md) fixed the guard's gaps, hid the `~/.aws` profiles, and moved three packages' setup files into their projects. Unit tier on `5a5dd623`: 5587/0/0, all 35 turbo tasks green. The coordinator answered its question Q1 with option B (step-5 decision in `decisions.md`), implemented in `8123ef8e`. Unit tier on `8123ef8e`: 5588/0/0, 0 marks changed, and no scenario file or test state differs from `main`.
- Review 2 (~/projects/starkeep/2026-12-08-sta-290-review-2.md) found that a lagging `origin/main` let a marks run rewrite inherited marks; `bbb49101` takes the newest merge base with the local `main` and every remote's copy. `a256e2c3` kills four surviving mutants of the rebase rule, `84cfe868` restores a test's stdout stub on failure, and `4dbe91d6` names the guard's open paths. Unit tier on `4dbe91d6`: 5591/0/0, all 35 turbo tasks green, 0 marks changed. An instrumented run found no socket off loopback and no DNS query in any process, children included. Reviewer C reviews these four commits; review 2's question Q1 (guard `node:dns` too) waits for the coordinator.
- Review 3 (~/projects/starkeep/2026-12-08-sta-290-review-3.md) found the merge-base loop slow with many remote mains; `f170d777` takes the newest base in one `git merge-base --all`, which changes logic but keeps the rule. `a1773c6c` tests an unrelated remote `main` and diverged bases, and `3b535bf8` states the rule in full in `scenarios/README.md`. The coordinator answered review 2's Q1 with option A (step-6 decision in `decisions.md`); a fourth review of `f170d777` follows by the second step-6 decision. Unit tier on `95f1b480`: 5593/0/0, all 35 turbo tasks green, 0 marks changed.
- Review 4 (~/projects/starkeep/2026-12-08-sta-290-review-4.md) showed with git fixtures that one `merge-base --all` over every main ref equals the rule in every named case, and that it fixed a criss-cross case the per-ref loop got wrong. It found one deviation: a main ref that names no commit failed the whole call. `06a8847a` passes only the refs' commits to the call, and `45c7e4cb` tests the criss-cross, no-main-ref and shallow-clone cases. Unit tier on `06a8847a`: 5597/0/0, all 35 turbo tasks green, 0 marks changed.
- Browser tier: `STARKEEP_BROWSERS=chromium,firefox pnpm test:browser` on `431ebaa8`: 578 passed, 2 skipped.
- Rebase: `VITEST_MAX_WORKERS=2 pnpm scenario-marks unit` on `69d11e16`: 5686/0/0, all 35 turbo tasks green, 0 marks changed. The e2e-aws unit tests from #277 run under `vitest.unit-setup.ts`.
- Review 5 (~/projects/starkeep/2026-12-09-sta-290-review-5.md) checked the first rebase's resolutions and found them correct. The replace check and #276's `not run yet` rule never act on the same scenario, and a mutation check showed their order cannot matter. `2370ce2b` adds two tests for a partial run over the branch's own stale marks, and one of them catches the loss of #276's rule, which no test caught before. Unit tier after the second rebase: `VITEST_MAX_WORKERS=2 pnpm scenario-marks unit` on `2370ce2b`: 5700/0/0, all 35 turbo tasks green, 0 marks changed.
- Next: the coordinator's merge gate on the rebased head. On a later rebase, keep the rebase check before #276's `not run yet` rule in the state loop, and keep one Browser bullet and one build-rule bullet in the test-changes profile.
