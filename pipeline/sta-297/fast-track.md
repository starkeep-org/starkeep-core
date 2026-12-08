# STA-297 and STA-299: a web app uninstall that fails, and one that skips its teardown

This fast-track document replaces steps 1 to 3 (requirements, scenarios, plan) for two tiny defects on `main` at `102d94f1`. Both stop core tier 3 at SITES-012's step "removing the web app alone takes the site down, and an install brings it back", which bails the rest of the run. Section "STA-305" adds a third defect, which stopped the branch's own tier-3 reruns.

## Problems

1. The uninstall step `forget_own_address` calls the CloudFront KeyValueStore right after the uninstall attaches its temp policy on install-infra, with no retry. IAM has not yet propagated the grant, so the call meets `AccessDeniedException` on `cloudfront-keyvaluestore:GetKey`, and the uninstall fails (STA-297).
2. The install step `write_own_address` has the same exposure: the install writes the store with the raw `keyValueStore(...)` under a temp policy attached in the same run (STA-297).
3. An uninstall that fails part-way keeps its "done" steps in the uninstall ledger. A later install of the same app does not clear them, so the next uninstall skips the compute teardown and the site's file removal, reports success, and the site keeps answering 200 (STA-299).
4. The cloud data server keeps each app's assumed-role session for about 14 minutes on a warm instance. A reinstall that recreates the app's role leaves the instance handing out the old role's session, so the app's data routes answer 500 until the entry expires (STA-305, section "STA-305").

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

## STA-305

### Problem

4. `getAppCreds` in `packages/admin-installer/builtin-apps/cloud-data-server/src/api-handler.ts` caches each app's assumed-role session per app and user on a warm Lambda instance, until 60 seconds before the session expires. An uninstall deletes the app's IAM role, and a later install creates the role again under the same name with a new principal id. A data deletion between the two does the same. The old role's sessions stop working at once, but the cache keeps handing them out. DSQL refuses each connection with "unable to accept connection, access denied" and the hint "The security token included in the request is invalid.", the connect retry repeats the refusal six times on the same session, and the app's data routes answer 500 for up to 14 minutes.

Tier 3 standard on `sktest95` failed twice on this branch (02b449fc and 7a610f19, rows in `scenarios/run-log.md`) at "cli-delete-app-data deletes probe's kept data, and only after an uninstall": `expected 500 to be 200` at `e2e-aws/src/journey.ts:2792`, after the test's 5-minute poll. CloudTrail showed `sktest95-app-probe-role` deleted and created again within the step, and every broker `Handler error` in both windows carried the invalid-token hint (ticket STA-305).

### Requirements

- R6. A broker connection that meets an invalid or expired session token drops the cached session and assumes the app's role again, once per connection, then connects with the new session.
- R7. The adapters of the same request sign with the new session too, so the request's S3 calls do not repeat the refusal.
- R8. Any other connect error leaves the cached session alone, and the existing connect retry handles it as today.
- R9. No IAM grant, trust policy, permissions boundary or session tag changes.

### Scenario change

A new scenario CLOUD-RUN-100 in `scenarios/cloud-runtime.md`, after CLOUD-RUN-025, states that an app's data request succeeds right after a reinstall that recreated the app's role. Intent is confirmed: an app that keeps failing for 14 minutes after a successful install serves no user. The scenario cites the new unit tests with `# Coverage: partial.`, because the unit tests refuse the session in a stand-in database, and only the tier-3 journey drives a real reinstall. #271 reserves CLOUD-RUN-090 to CLOUD-RUN-099 (board row STA-148), so this branch takes CLOUD-RUN-100, the next ID free above every branch.

### Plan

- Chosen: drop the refused session and retry once. The DSQL client factory captures the session token it signs with. When the connect fails with the invalid-or-expired-token signature (the message, hint or detail holds "security token included in the request is invalid" or "is expired"), the factory calls a new `renewAppCreds`. That function deletes the cache entry when the entry still holds the refused token, assumes the role again through `getAppCreds`, and copies the new session into the request's credentials object. The factory then retries the connect at once. A second refusal falls through to the existing bounded retry with the new session, which covers a recreated role whose mapping DSQL has not yet propagated (CLOUD-RUN-024). `makeStorage` hands S3 a credential provider that reads the credentials object, so S3 signs with whichever session the object holds when the request's first S3 call runs.
- Alternative A: key the cache on the role's principal id. Rejected, because reading the principal id needs an `iam:GetRole` call on every request, which costs the latency the cache exists to save and adds a grant to the broker role.
- Alternative B: check a cached session with `sts:GetCallerIdentity` before handing it out. Rejected, because the check adds one STS call to every request for a rare event.
- Alternative C: shorten the cache lifetime, as `HMAC_CACHE_TTL_MS` does for the signing secret. Rejected, because the step would still fail for the new lifetime on every warm instance, and the ticket asks for a pass without a longer wait.
- Alternative D: let the installer invalidate the broker's cache after it recreates the role. Rejected, because the installer cannot reach every warm instance, and the cache lives per instance.
- Alternative E: retry the whole request after a refused session. Rejected, because a request may write before it meets the refusal, and a retry would repeat the write.

### Other per-instance caches

The broker holds one STS session cache, `credentialCache`. No other runtime module in `packages/` assumes a role (`grep -rn AssumeRoleCommand packages`): the other hits are the installer's role chain in `packages/admin-installer/src/session.ts`, which runs on the operator's machine and caches nothing, and debug scripts. The cloud data server's other per-instance caches hold no session:

- `hmacSecretCache` holds each app's HMAC secret from SSM for `HMAC_CACHE_TTL_MS` (5 minutes by default). An uninstall deletes the secret and the next install creates a new one, so a warm instance refuses the reinstalled app's signatures with 401 for up to 5 minutes. The flaw has the same root, a per-instance cache that outlives a reinstall, but the small pattern does not cover the secret: a refetch on a failed signature would let any unsigned caller trigger an SSM read per request. Tier 3 sets the lifetime low, and `__tests__/handler-auth.test.ts` names the window. STA-306 tracks the flaw.
- `cloudFrontConfigCache` and `delegationKeyCache` hold the deployment's signing keys, which no app install or uninstall changes.
- `delegationRowCache`, `jobRowCache`, the deployment settings and `presentKeyCache` hold rows and settings, not credentials.

### Alignment with `docs/data-roles-and-permissions.md`

The renewal repeats the single-hop AssumeRole of section "How data access actually flows at runtime", step 3: the cloud-data-server role assumes `...-app-<appId>-role` with the same `starkeep:userId` tag, or none for the untagged paths. The per-app role's trust policy, the broker's `sts:AssumeRole` grant and the per-app boundary stay as they are. Step 3 gains one sentence: the broker reuses a session on a warm instance and assumes the role again when the database refuses the session's token, as after a reinstall. Section "Phase 3 — App install (per app, repeatable)" already states that the recreated role has a new principal id.

### Reachability

The change adds one call site of an existing role assumption, so `docs/reachability-review-requirement.md` applies. The renewal runs only inside a request that already holds a session for the same app and user, so no caller reaches a role or a tag it could not reach before.

| Capability                                                                                                       | Where it lives                                                                        | Least-authenticated reachable caller                                                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Assumes a per-app role again, with the same `starkeep:userId` tag, after the database refuses the cached session | `cloud-data-server/src/api-handler.ts` (`renewAppCreds`, from `AppDsqlClientFactory`) | the callers of `getAppCreds` today: for the public-share route, an anonymous visitor with a live share link, whose session names the share's owner; for the other routes, any app with a valid HMAC signature, with a verified user where the route requires one |

### Files

- `packages/admin-installer/builtin-apps/cloud-data-server/src/api-handler.ts`: `renewAppCreds`, the session key on `CachedCreds`, the factory's retry, and the S3 credential provider.
- `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/app-session-renewal.test.ts`: the new tests.
- `scenarios/cloud-runtime.md`: CLOUD-RUN-100.
- `docs/data-roles-and-permissions.md`: one sentence in section "How data access actually flows at runtime", step 3.

### Collisions with open PRs

- #271 (STA-148, `feat/sta-148-cost-source`) adds CLOUD-RUN IDs up to CLOUD-RUN-096 in `scenarios/cloud-runtime.md` and reserves up to CLOUD-RUN-099, and it edits `docs/data-roles-and-permissions.md` near line 130. This branch adds CLOUD-RUN-100 after CLOUD-RUN-025 and edits step 3 of the runtime flow near line 162, so the two merge without a shared hunk unless #271's edit reaches step 3.
- #254 (STA-95 PR 9, `feat/sta-95-browser-node`) changes `api-handler.ts` in its imports and in `handleEvent` near lines 4000 and 4200, and `docs/data-roles-and-permissions.md` near line 271. This branch changes lines 300 to 1240 of `api-handler.ts` and step 3 of the doc, so the hunks do not overlap.
- #270 (`fix/sta-95-watermark-step`) touches none of these files.

### Test plan

- Unit: the health route on a warm instance whose database starts refusing the cached session's token answers 200 with `db: true`, assumes the role a second time, and a third request reuses the new session. Fails before the fix: the connect retry repeats the refusal on the old session, and the route answers 500.
- Unit: after the renewal, the request's S3 call signs with the new session. The health route builds its storage adapter after its connect, so the test would also pass with the old copied credentials. The data routes build storage before the first connect, and no unit test drives them over the real client factory, so the credential provider's part of R7 rests on review and on tier 3. Review 1 added a record-registration test that covers it (decision "STA-305 · step 5 · 2026-12-08").
- Unit, R8: a connect error without the token signature leaves the session alone: the route answers 500 and assumes the role once.
- Tiers: the cloud-data-server unit tier, typecheck, lint and the scenario checker on this branch. Tier 3 standard on `sktest95` later decides "cli-delete-app-data deletes probe's kept data, and only after an uninstall" with the test's wait unchanged.
