# STA-312: a cloud uninstall fails when it deletes the app's bundle before IAM propagates its temp policy

This fast-track document replaces steps 1 to 3 (requirements, scenarios, plan) for one tiny defect. The defect sits on `main`, and this branch stacks on core #272 (`fix/sta-297-sta-299-site-uninstall` at `45550c99`), which added the shared retry helpers the fix reuses.

## Problems

1. The uninstall step `delete_s3_artifacts` lists and deletes `apps/<appId>/` in the artifacts bucket with no retry. The step runs as install-infra under the temp policy `temp-uninstall-infra-<appId>`, which Manager attached seconds before. When the compute stack's destroy finishes quickly, S3 refuses `s3:ListBucket` with `AccessDenied` while IAM propagates the grant, and the uninstall fails part-way (STA-312).
2. An install whose manifest drops compute runs the same step through `tearDownCompute`, under the temp install policy attached in the same run, so the install has the same exposure.
3. The step after it, `delete_static_assets`, retries on the one install-infra session minted seconds after the attach. For a site-only app, this step takes the site down. The install's `delete_static_assets` and `delete_public_site` steps share the exposure. Review 1 raised the point in section "2.2 `delete_static_assets` keeps one session" of ~/projects/starkeep/2026-12-08-sta-312-review-1.md, and the coordinator moved it into this branch.

Review 1 also found that install-infra holds no `s3:DeleteObject` grant on the artifacts bucket, so `delete_s3_artifacts` lists the bundle but deletes nothing, and `deletePrefix` in `packages/admin-installer/src/s3.ts` ignores the refused keys. STA-313 tracks that defect; the fix needs a permissions boundary change and an upgrade path, so it stays out of this branch (requirement R4).

## Evidence

Tier 3 extended on `sktest` at `67a8d952` (2026-12-08, run 1, cold) failed "uninstalls the site-only app" 7.8 s into `cli-uninstall-app probe-site`. S3 refused `s3:ListBucket` on `sktest-artifacts-026090522855-us-west-2` in `delete_s3_artifacts`, while the role's policy granted the action. Section "Step 7 notes, extended shipper (2026-12-08)" of `pipeline/sta-297/state.md` and the run-log row of `73f5ed6f` record the run. The rerun on the warm stack passed, and its own-address store dropped a refused install-infra session twice and succeeded on attempt 3.

## Requirements

- R1. The artifacts deletion and the deletions of the app's served files survive IAM propagation of the temp policy: a call that meets `AccessDenied` retries within a bounded budget, in the uninstall and in the install.
- R2. A retry after `AccessDenied` runs on a new install-infra session, as the own-address store does (requirement R2 of `pipeline/sta-297/fast-track.md`, section "Requirements"). A probe on a live stack (2026-12-04) found that an install-infra session which met a denial right after a grant went on meeting stale denials.
- R3. One retry budget bounds the whole wait: each hop of the role chain gets one attempt inside the retry (decision "STA-297 · step 5 · 2026-12-07", the second entry, in `pipeline/sta-297/decisions.md`).
- R4. No IAM grant, temp policy, trust policy or permissions boundary changes.

## Scenario change

SITES-012 (`scenarios/public-sites.md`) keeps its steps and its confirmed intent. The scenario loses its `# Defect: STA-312` line and gains `# Test:` lines for the new unit tests: the artifacts deletion whose first S3 calls meet `AccessDenied`, the served-file deletion on a new session and its budget, and the orchestrator's hand-off of an install-infra opener to both deletions. SITES-032 gains the site deletion's new-session test, which its step `delete_public_site` runs. No other scenario names STA-312.

## Plan

- Chosen: `deleteAppArtifactsObjects` in `packages/admin-installer/src/s3.ts` takes an opener of install-infra credentials instead of one session, and runs `deletePrefix` through STA-307's `retryingSession` with the files deletion's budget (30 attempts, 10 s cap). Each `AccessDenied` drops the session, and the retry opens a new one. `tearDownCompute` in `packages/admin-installer/src/orchestrator.ts` passes `() => roleChain([manager, install-infra], { assumeAttempts: 1 })`, as `installInfraOwnAddressStore` does. A replay lists the prefix again, so the deletion stays idempotent.
- Alternative A: wrap the deletion in `retryOnAccessDenied` on the existing `infraCreds` session, as `delete_static_assets` and the bundle upload do. Rejected, because of R2: a session that met a denial right after a grant can keep meeting stale ones, and run 2 showed the own-address store needing new sessions in the same uninstall.
- Alternative B: probe `s3:ListBucket` before the step, as `compute-stack.ts` probes the Pulumi state bucket. Rejected, because each (action, resource) pair propagates on its own, so a passing probe says nothing about `s3:DeleteObject`, and a retry around the calls covers both.
- Alternative C: branch from `main` and duplicate the retry helper. Rejected by the coordinator; see section "Decisions".
- Problem 3: `deleteStaticAssets`, `deleteBuildFiles` and `deletePublicSiteFiles` in `packages/admin-installer/src/static-assets.ts` take the same opener. Their list and delete calls run through `retryingSession` with the same budget, and a missing bucket still counts as nothing to delete. The uploads keep their one session, because the coordinator scoped this change to the deletions. The orchestrator builds every opener with one helper, `installInfraOpener`. The fourth decision in section "Decisions" records the change of course.

## Other steps that act on a fresh grant

- `uninstall_compute_stack` and the install's Pulumi run read the passphrase and probe the state bucket under `retryOnAccessDenied` (`packages/admin-installer/src/compute-stack.ts`). Covered.
- `delete_static_assets` and `delete_public_site` now retry on a new session (problem 3). Covered.
- `forget_own_address` and `write_own_address` retry on a new session (STA-297). Covered.
- `run_dsql_uninstall_ddl` and the kept-data deletion connect through `makeDb`, which retries `dsql:DbConnectAdmin` (`packages/admin-installer/src/dsql-ddl.ts`). Covered.
- `cli:delete-app-data` deletes the files on a new session after each refusal (STA-307). Covered.
- `delete_iam_role`, `delete_iam_exec_role`, `delete_app_creds_parameter` and `delete_app_vault` run as Manager on its standing policy. No fresh grant.
- `uninstallCloudDataServer` in `packages/admin-installer/src/builtin-installs.ts` sweeps certificates with no retry, but only after a 60 s wait for a changed policy and a full Pulumi destroy under the same grant. No ticket; see section "Decisions".
- The teardown scripts in `scripts/` run with the operator's own credentials and attach no temp policy.

No step needs a ticket for propagation. STA-313 tracks the missing `s3:DeleteObject` grant.

## Alignment with `docs/data-roles-and-permissions.md`

The fix keeps every grant. Install-infra still gains the artifacts-bucket prefix only through the per-app temp install or uninstall policy, for the bracket's lifetime (section "Phase 3 — App install (per app, repeatable)", step 5 and the uninstall paragraph; section "Supporting resources", bullet "Artifacts bucket"). The change assumes install-infra again through the same role chain (admin → Manager → install-infra) after a refusal. The uninstall paragraph of section "Phase 3 — App install (per app, repeatable)" did not name the bundle's deletion; the paragraph gains it, with the new session after a refusal.

## Reachability

The change adds a call site of an existing role chain, so `docs/reachability-review-requirement.md` applies. No caller got weaker: the path still starts from the operator's admin-app credentials on the operator's machine.

| Capability                                                                                              | Where it lives                                                                                                                                                              | Least-authenticated reachable caller                                                           |
| ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Assumes install-infra (admin → Manager → install-infra) and lists and deletes `apps/<appId>/` artifacts | `packages/admin-installer/src/s3.ts` (`deleteAppArtifactsObjects`), from `orchestrator.ts` (`tearDownCompute`)                                                              | a cloud operator with admin-app credentials, through the CLI or admin-web on their own machine |
| Assumes install-infra and lists and deletes the app's build files and site in the app assets bucket     | `packages/admin-installer/src/static-assets.ts` (`deleteStaticAssets`, `deleteBuildFiles`, `deletePublicSiteFiles`), from `orchestrator.ts` (install and `tearDownCompute`) | a cloud operator with admin-app credentials, through the CLI or admin-web on their own machine |

## Files

- `packages/admin-installer/src/s3.ts`: the bundle deletion's opener and retry.
- `packages/admin-installer/src/static-assets.ts`: the served-file deletions' opener and retry.
- `packages/admin-installer/src/orchestrator.ts`: the openers the steps pass.
- `packages/admin-installer/__tests__/s3-retry.test.ts`, `packages/admin-installer/__tests__/static-assets.test.ts`, `packages/admin-installer/__tests__/orchestrator.test.ts`: the new tests.
- `scenarios/public-sites.md`: SITES-012's and SITES-032's lines.
- `docs/data-roles-and-permissions.md`: the uninstall paragraph of section "Phase 3 — App install (per app, repeatable)".

## Collisions with open PRs

- #272 (`fix/sta-297-sta-299-site-uninstall`) is this branch's base.
- #271 (STA-148, `feat/sta-148-cost-source`) changes SITES-012's lines at line 414 of `scenarios/public-sites.md` and adds `# Defect:` lines for STA-297 and STA-299. The second branch to merge keeps the `# Test:` lines of both and drops every `# Defect:` line that #272 and this branch fix. #271's hunks in `docs/data-roles-and-permissions.md` end before line 140, above the uninstall paragraph.
- #254 (STA-95 PR 9, `feat/sta-95-browser-node`) changes `scenarios/public-sites.md` near lines 227 and 613 to 637 and `docs/data-roles-and-permissions.md` near lines 271 to 291. No overlap.
- #273 (STA-309, `feat/sta-309-database-backups`) changes `docs/data-roles-and-permissions.md` near lines 85 to 137. No overlap with the uninstall paragraph.
- None of the three touches `s3.ts`, `static-assets.ts`, `orchestrator.ts` or their tests.

## Test plan

- Unit, `s3-retry.test.ts`: an artifacts deletion whose first two S3 calls meet `AccessDenied` finishes and deletes the listed bundle keys. Fails before the fix with the `AccessDenied`.
- Unit, `s3-retry.test.ts`: an artifacts deletion that S3 refuses on the first session takes a new session and finishes. Fails before the fix.
- Unit, `orchestrator.test.ts`: a site-only app's uninstall hands the bundle deletion an opener that assumes install-infra with one attempt per hop on each call. Fails before the fix, because the step passes a session.
- Unit, `static-assets.test.ts`: the deletion of the build files and the site, and the deletion of the site alone, each finish on a new session when S3 refuses the first one. A deletion that S3 refuses on every session gives up after 30 sessions. All three fail before the fix.
- Unit, `orchestrator.test.ts`: a site-only app's uninstall hands the served-file deletion an opener that assumes install-infra with one attempt per hop on each call. The existing tests that checked a session argument for the served-file deletions now check an opener. All fail before the fix.
- Tiers: the unit tier for `@starkeep/admin-installer`, typecheck, lint and the scenario checker on this branch. Tier 3 extended on a granted stack later decides SITES-012's "uninstalls the site-only app" on a cold stack.

## Decisions

### STA-312 · step 1 · 2026-12-08

- Question: Should the fix land on core #272's branch, as its own PR, or branch from `main`?
- Alternatives: stack a new PR on #272's branch and reuse its retry helpers; add a commit to #272; branch from `main` and duplicate the helper.
- Choice: stack a new PR on #272's branch, because #272 has passed its gate and a further commit there would restart its reviews and tier 3, while a branch from `main` would copy `retryingSession`. The coordinator decided.
- Cost to reverse: low, the coordinator retargets the PR to `main` after #272 merges.
- Tags: process, branch

### STA-312 · step 3 · 2026-12-08

- Question: Should the artifacts deletion retry on its one session or on a new session after each refusal?
- Alternatives: `retryOnAccessDenied` on the existing `infraCreds` session, as the static-asset deletion does; `retryingSession` with a role-chain opener, as the own-address store does.
- Choice: a new session after each refusal, because the live probe behind STA-297 found install-infra sessions that kept meeting stale denials, and the cost is one more pair of AssumeRole calls per refusal.
- Cost to reverse: low, one wrapper in `deleteAppArtifactsObjects` in `packages/admin-installer/src/s3.ts`.
- Tags: iam, retry

### STA-312 · step 3 · 2026-12-08

- Question: Do the cloud data server uninstall's certificate sweep and the static-asset deletion's single-session retry need tickets?
- Alternatives: file a ticket for each; file none and record why.
- Choice: file none, because the certificate sweep runs after a 60 s wait for a changed policy and a full Pulumi destroy under the same grant, and the static-asset deletion already retries and has passed every tier-3 run. Neither is a step with no propagation retry, as the brief scopes the check.
- Cost to reverse: low, one ticket each.
- Tags: iam, retry, scope

### STA-312 · step 5 · 2026-12-08

- Question: Should the served-file deletions move onto a new session after each refusal, which reverses the second step 3 entry above for `delete_static_assets`?
- Alternatives: move `deleteStaticAssets`, `deleteBuildFiles` and `deletePublicSiteFiles` onto `retryingSession` here; file a ticket and keep the single session; keep the decision and wait for a tier-3 failure.
- Choice: move them here, because the evidence behind R2 names install-infra sessions under a fresh temp policy, which is this step's situation, and SITES-012 depends on the site's deletion. The coordinator decided after review 1. The step 3 entry still holds for the certificate sweep.
- Cost to reverse: low, the three functions take credentials again and the orchestrator passes `infraCreds`.
- Tags: iam, retry, scope

### STA-312 · step 6 · 2026-12-08

- Question: Should a served-file deletion retry when S3 refuses its keys in the result of `DeleteObjects`, rather than with a thrown error?
- Alternatives: check the result inside the retry, so a key refused with `AccessDenied` drops the session and the retry replays the batch; keep the check outside the retry, as before this branch.
- Choice: check inside the retry, because S3 answers a refused batch delete with 200 and names each refused key, and each action's grant propagates on its own, so the listing can pass while `s3:DeleteObject` is still refused. Requirement R1 covers that refusal. The upload's prune shares `deleteKeys`, so it now waits out the same refusal on its one session. Reviewer B decided.
- Cost to reverse: low, one block in `deleteKeys` in `packages/admin-installer/src/static-assets.ts`.
- Tags: iam, retry

### STA-312 · step 6 · 2026-12-08

- Question: Should the served-file retry stop classifying a per-key refusal by its message, which review 3 raised as its problem 3?
- Alternatives: no change now, and classify by the key's `Code` under STA-313; change it now and run another review.
- Choice: no change now. The served-file retry classifies a per-key refusal by its message, which holds the key's name, so a key named like `AccessDenied.html` would make another per-key code retry within the bounded budget. The cost is a bounded wait on a rare name. The fix, classifying by the key's `Code`, is small and can join STA-313, which reworks per-key errors in the artifacts deletion. The coordinator decided.
- Cost to reverse: low.
- Tags: retry, scope
