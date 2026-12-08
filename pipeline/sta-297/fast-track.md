# STA-297 and STA-299: a web app uninstall that fails, and one that skips its teardown

This fast-track document replaces steps 1 to 3 (requirements, scenarios, plan) for two tiny defects on `main` at `102d94f1`. Both stop core tier 3 at SITES-012's step "removing the web app alone takes the site down, and an install brings it back", which bails the rest of the run.

## Problems

1. The uninstall step `forget_own_address` calls the CloudFront KeyValueStore right after the uninstall attaches its temp policy on install-infra, with no retry. IAM has not yet propagated the grant, so the call meets `AccessDeniedException` on `cloudfront-keyvaluestore:GetKey`, and the uninstall fails (STA-297).
2. The install step `write_own_address` has the same exposure: the install writes the store with the raw `keyValueStore(...)` under a temp policy attached in the same run (STA-297).
3. An uninstall that fails part-way keeps its "done" steps in the uninstall ledger. A later install of the same app does not clear them, so the next uninstall skips the compute teardown and the site's file removal, reports success, and the site keeps answering 200 (STA-299).

## Evidence

The STA-148 shipper's tier-3 runs on `sktest95` (run-log rows for `1a10a057`, `0acc96a5` and `da05db1b` in `scenarios/run-log.md` on `origin/feat/sta-148-cost-source`) show both failures. Run 1's `cli-uninstall-app probe-site --web` failed at `forget_own_address` with the AccessDenied above, after the compute and site-file steps had finished. Run 2 installed probe-site again, then ran the same uninstall. The uninstall printed "probe-site's web app removed; its data stays installed.", yet `sites/probe-site/index.html` stayed in the app assets bucket and the site answered 200.

## Requirements

- R1. A store call made under a freshly attached temp policy on install-infra survives IAM propagation, in the uninstall's `forget_own_address` and the install's `write_own_address`.
- R2. A retry after AccessDenied uses a new install-infra session, as the address-change path does. A probe on a live stack (2026-12-04, recorded in `packages/admin-installer/src/own-address-access.ts`) found that a session which met a denial right after the grant went on meeting stale denials.
- R3. An install of an app starts the next uninstall from a clean uninstall ledger, so the uninstall removes what the install made. The install clears the ledger before its first step, so an install that fails part-way still leaves a clean uninstall ledger.
- R4. An install that refuses its input before any step changes no ledger.
- R5. No IAM grant, temp policy or permissions boundary changes.

## Scenario changes

- SITES-012 (`scenarios/public-sites.md`) keeps its steps. The scenario gains `# Test:` lines for two new unit tests: the removal of the web app alone after a failed removal and a reinstall (STA-299), and the removal of the web app alone while the store refuses its first call (STA-297). On `main` the scenario carries no `# Defect:` lines; the lines for STA-297 and STA-299 live on the STA-148 branch (#271), and the merge of the second branch drops them.
- APP-LIFE-159 (`scenarios/app-lifecycle.md`) owns "an uninstall after a reinstall removes everything". The scenario becomes an outline with two rows: an earlier uninstall that finished, and an earlier uninstall that failed part-way. Intent stays confirmed, because an uninstall that removes everything regardless of what came before is the only behaviour a cloud operator can want. The scenario cites the existing unit test and a new one, with `# Coverage: partial.`, because the unit tests assert the teardown calls, not the app's address or the dashboard tiles.

## Plan

### Fix 1: retry the store calls on a new session (problems 1 and 2)

- Chosen: export a store factory from `packages/admin-installer/src/own-address-access.ts` that opens the store as install-infra and retries through the existing `retrying(...)` wrapper. Each AccessDenied drops the session, and the retry assumes a new one. `withOwnAddressStore` uses the same factory. The orchestrator's install (`write_own_address`) and uninstall (`forget_own_address`) open the store through the factory instead of the raw `keyValueStore(storeArn, infraCreds)`.
- Alternative A: wrap `forgetAppAddress(...)` in `retryOnAccessDenied` on the existing `infraCreds` session. Rejected, because R2: the live probe showed that a session which met a denial keeps meeting stale ones.
- Alternative B: probe the grant before the step, as `compute-stack.ts` does for Pulumi. Rejected, because a probe that passes on one session says nothing about the next call, and the retrying store already covers every call.

### Fix 2: an install clears the uninstall ledger (problem 3)

- Chosen: `installAppInner` calls `registry.clearSteps(appId, "uninstall")` after its input checks and before its first step. An install brings the app back to an installed state, so the earlier uninstall's progress describes resources the install may have made again.
- Alternative A: mark every teardown step of the uninstall `alwaysRun`. Rejected, because a resumed uninstall would then repeat a Pulumi destroy and every deletion, and the ledger's design is that a resume skips finished work.
- Alternative B: an uninstall clears its ledger when it fails. Rejected, because a rerun of the failed uninstall would then repeat finished steps, and an uninstall that fails at the ledger write itself would still leave stale records.
- Alternative C: record the install's start time and let the uninstall ignore "done" records older than the last install. Rejected, because it adds a column and a comparison to the registry for the same outcome.

### Alignment with `docs/data-roles-and-permissions.md`

Fix 1 keeps every grant: install-infra still gains the store's data plane only through the per-app temp install or uninstall policy, on the deployment's one store, for the bracket's lifetime (section "Phase 3 — App install (per app, repeatable)", step 5, and section "An app's own address", paragraph "Choosing an app's address"). The change only retries a call under that policy and assumes a new install-infra session through the same role chain (admin → Manager → install-infra). Fix 2 touches no identity. The Phase 3 introduction gains one sentence: an install forgets the progress of an earlier uninstall.

### Reachability

The change adds call sites of an existing role chain, so `docs/reachability-review-requirement.md` applies. No row's caller got weaker: every path still starts from the operator's admin-app credentials on the operator's machine.

| Capability                                                                                            | Where it lives                                                                                                                     | Least-authenticated reachable caller                                                           |
| ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Assumes install-infra (admin → Manager → install-infra) and reads, writes or deletes own-address keys | `packages/admin-installer/src/own-address-access.ts` (`installInfraOwnAddressStore`), from `orchestrator.ts` install and uninstall | a cloud operator with admin-app credentials, through the CLI or admin-web on their own machine |
| Deletes the app's uninstall ledger rows in `shared.app_install_steps`                                 | `packages/admin-installer/src/orchestrator.ts` (`installAppInner`, `registry.clearSteps`)                                          | a cloud operator with admin-app credentials who runs an install                                |

### Files

- `packages/admin-installer/src/own-address-access.ts`: the exported factory.
- `packages/admin-installer/src/orchestrator.ts`: both store calls, and the uninstall-ledger clear.
- `packages/admin-installer/__tests__/orchestrator.test.ts`: the new tests.
- `scenarios/public-sites.md`, `scenarios/app-lifecycle.md`: the scenario changes above.
- `docs/data-roles-and-permissions.md`: one sentence in section "Phase 3 — App install (per app, repeatable)".

### Collisions with open PRs

- #271 (STA-148, `feat/sta-148-cost-source`) changes SITES-012's result line and adds its `# Defect:` lines, and edits `docs/data-roles-and-permissions.md` near line 130. The second branch to merge resolves the SITES-012 lines by keeping this branch's `# Test:` lines and dropping both `# Defect:` lines.
- #254 (STA-95 PR 9, `feat/sta-95-browser-node`) changes `forgetAppAddress` and `writeAppAddress` in `packages/admin-installer/src/own-address-sync.ts`, `scenarios/app-lifecycle.md` and `scenarios/public-sites.md` in other scenarios, and `docs/data-roles-and-permissions.md` near line 271. This branch leaves `own-address-sync.ts` alone, so the two compose: #254's `forgetAppAddress` runs on this branch's retrying store.
- #270 (`fix/sta-95-watermark-step`) touches none of these files.

## Test plan

- Unit, STA-297, uninstall: a site-only app's web app removal with an own-address store whose first call answers AccessDenied finishes, deletes the site's files and the store entry, and opens a second store session. Fails before the fix with the AccessDenied.
- Unit, STA-297, install: an install whose first store call answers AccessDenied finishes and writes the entry. Fails before the fix.
- Unit, STA-299, web removal: install a site-only app, remove its web app with a failure after the teardown steps, install again, remove the web app again. The second removal deletes the site's files again. Fails before the fix: the files are deleted once.
- Unit, STA-299, full uninstall: install, a full uninstall that fails at the uninstall DDL, install, uninstall. The second uninstall tears down the compute stack and the files again. Fails before the fix.
- Unit, R4: an install refused for a missing site `index.html` leaves the uninstall ledger alone.
- Tiers: the unit tier, typecheck, lint and the scenario checker on this branch. Tier 3 (`aws`) on a granted stack later, which decides SITES-012's "removing the web app alone takes the site down, and an install brings it back" and lets the rest of the run go on.
