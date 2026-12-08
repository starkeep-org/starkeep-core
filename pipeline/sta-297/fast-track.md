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

## STA-307

### Problem

5. `deleteAppDataCloud` in `packages/admin-installer/src/cloud-app-data.ts` recreates the app's data role under the name the uninstall deleted, assumes it once, and deletes the app's files under that one session. `deleteAppFilesObjects` in `packages/admin-installer/src/s3.ts` retries through `retryOnAccessDenied` on the same session, because its header assumed that a new principal's key only has to propagate. On 2026-12-08 (tier 3 standard on `sktest95`, commit 07da43de, run-log row for 07da43de) every S3 call in the deletion answered `InvalidAccessKeyId` for 30 attempts (274 s), and the command exited 1 with the kept data in place. STA-305 showed the same class in the broker: a session of a role deleted and created again under the same name can stay refused, while a new session succeeds.
6. The install's `put_s3_keep_file` step in `packages/admin-installer/src/orchestrator.ts` has the same exposure: a reinstall right after an uninstall creates the role again, assumes it once, and retries the keep-file write on that session.

### Requirements

- R10. A files deletion or keep-file write on a recreated app role that meets AccessDenied or `InvalidAccessKeyId` assumes the role again and retries on the new session.
- R11. One retry budget bounds the whole wait, the assume included: each hop of the role chain gets one attempt inside the retry, as STA-297's own-address store does (decision "STA-297 · step 5 · 2026-12-07", the second entry).
- R12. No IAM grant, trust policy, permissions boundary or session tag changes.

### Scenario changes

- A new outline APP-LIFE-318 in `scenarios/app-lifecycle.md`, section "Deleting kept data in the cloud", states that a cloud operator can delete an app's kept data or reinstall the app right after uninstalling it. Intent is confirmed: a command that fails because it ran soon after the previous one serves no operator. The scenario cites the two new unit tests with `# Coverage: partial.`, because only tier 3 drives a real deletion right after an uninstall. APP-LIFE-318 is the next ID free above every open branch (#254 reaches APP-LIFE-317).

### Plan

- Chosen: move the session handling of STA-297's own-address store into a shared `retryingSession(open)` in `packages/admin-installer/src/retry-on-access-denied.ts`. Each call runs on the current session under `retryOnAccessDenied`; a call that meets AccessDenied, `InvalidAccessKeyId` included, drops the session, and the retry opens a new one. `own-address-access.ts` uses the helper with no change in behaviour. `deleteAppFilesObjects` and `putAppKeepFile` take an opener instead of credentials and build each S3 client from a new session. `deleteAppDataCloud` and the install pass `() => roleChain([manager, appRole], { assumeAttempts: 1 })`, so an assume that STS denies while the new role's trust propagates takes the same budget.
- Alternative A: wait longer on the same session. Rejected, because the session stayed refused for 274 s, and STA-305 found such sessions refused for good.
- Alternative B: wait a fixed time after `createAppRole` before the first assume. Rejected, because no wait is known to be long enough, and the wait costs every deletion and every install.
- Alternative C: copy the own-address store's session loop into `s3.ts`. Rejected, because two copies of one rule drift apart; the helper serves both.

### Other paths that assume a freshly recreated role

- The broker (STA-305) renews its session on this branch already.
- `installCloudDataServer` in `packages/admin-installer/src/builtin-installs.ts` assumes the recreated cloud data server role once and hands that session to Pulumi and to the certificate and DNS calls. The single-call helper does not cover a session handed to Pulumi, so STA-310 tracks the flaw.
- The install-infra and install-ddl sessions belong to roles that exist since bootstrap, so no uninstall recreates them.

### Alignment with `docs/data-roles-and-permissions.md`

The fix repeats the role chain admin → Manager → the app's data role, which section "Phase 3 — App install (per app, repeatable)" already names for the install's keep file and for the kept-data deletion. The per-app boundary, the role's trust policy and its policies stay as they are, and the session carries no new tag. The section's kept-data paragraph gains one sentence: the deletion assumes the role again after each refusal.

### Reachability

The change adds call sites of an existing role chain, so `docs/reachability-review-requirement.md` applies. No caller got weaker: both paths start from the operator's admin-app credentials on the operator's machine.

| Capability                                                                                                     | Where it lives                                                                                             | Least-authenticated reachable caller                                                                                           |
| -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Assumes the app's data role again (admin → Manager → app role) and deletes `apps/<appId>/` in the files bucket | `packages/admin-installer/src/cloud-app-data.ts` (`deleteAppDataCloud`), `s3.ts` (`deleteAppFilesObjects`) | a cloud operator with admin-app credentials who runs `starkeep uninstall <app> --cloud --delete-data` or `cli:delete-app-data` |
| Assumes the app's data role again and writes `apps/<appId>/.keep`                                              | `packages/admin-installer/src/orchestrator.ts` (`put_s3_keep_file`), `s3.ts` (`putAppKeepFile`)            | a cloud operator with admin-app credentials who runs an install                                                                |

### Files

- `packages/admin-installer/src/retry-on-access-denied.ts`: `retryingSession`, and the corrected header.
- `packages/admin-installer/src/own-address-access.ts`: the store uses the helper.
- `packages/admin-installer/src/s3.ts`, `cloud-app-data.ts`, `orchestrator.ts`: the opener.
- `packages/admin-installer/__tests__/s3-retry.test.ts`: the new tests; `cloud-app-data.test.ts`: the mock calls the opener.
- `scenarios/app-lifecycle.md`: APP-LIFE-318. `docs/data-roles-and-permissions.md`: one sentence.

### Test plan

- Unit: the files deletion with a first session that S3 keeps refusing with `InvalidAccessKeyId` deletes the files on a second session. Fails before the fix: all 30 attempts reuse the first session.
- Unit: the keep-file write, the same case.
- Unit: an assume that STS denies once is retried inside the same budget.
- Unit: a deletion whose every session is refused gives up after 30 sessions.
- Tiers: the admin-installer unit tier, typecheck, lint and the scenario checker. Tier 3 standard on `sktest95` decides "cli-delete-app-data deletes probe's kept data, and only after an uninstall".

### The broker's denied renewal

At 10:13:08 on 2026-12-08 the broker's STA-305 renewal ran an AssumeRole that STS denied, likely because the recreated role's trust policy had not propagated, and the request failed; later requests passed. The renewal now treats that denial as the connect retry treats a DSQL mapping that has not propagated (CLOUD-RUN-024): it waits on the same bounded backoff (about 12 s over 6 attempts, under the API Gateway limit of about 30 s) and renews again. Any other assume error still ends the request. The predicate `isAssumeRoleDenied` copies the role chain's `isPropagationError` in `packages/admin-installer/src/session.ts`, because the Lambda artifact cannot import the installer; both carry a note to keep them in step. CLOUD-RUN-100 cites the new test. The step-3 sentence of section "How data access actually flows at runtime" gains the bounded retry. The reachability row of section "STA-305" stays as it stands: the retry repeats the same assume for the same caller.

## STA-308

### Problem

7. The installer opens every DSQL connection through `createDsqlPool` in `packages/admin-installer/src/dsql-pool.ts`, and the pool set no connect timeout and no statement timeout. On 2026-12-08 (tier 3 standard on `sktest95`, commit 10fffb68) a cloud uninstall's third `dsql:DbConnectAdmin` attempt in `makeDb` (`packages/admin-installer/src/dsql-ddl.ts`) opened a TCP connection and never got an answer. The process sat idle on the established socket until the 30-minute test timeout, and the uninstall stopped after the compute stack's destroy. The retries for AccessDenied and socket errors never ran, because no error arrived.
8. `installerPool` in `packages/operator/src/installer-db.ts`, which the CLI's cloud commands and the browser-key actions use, opens a raw `pg.Pool` with the same gap.

### Requirements

- R13. A DSQL connect or statement that gets no answer fails within a bounded time, with an error that `isTransientConnectionError` takes, so the existing retries open a new connection.
- R14. The bound never cuts off a legitimate slow statement or a slow first connect.

### Scenario changes

- A new scenario APP-LIFE-319 in `scenarios/app-lifecycle.md`, section "In the cloud" of "Uninstalling apps", states that a cloud uninstall finishes when one database connection stops answering. Intent is confirmed: a command that never ends serves no operator. The scenario cites the two new pool tests with `# Coverage: partial.`, because no test runs an uninstall over a connection that stops answering.

### Plan

- Chosen: `createDsqlPool` sets pg's `connectionTimeoutMillis` to `DSQL_CONNECT_TIMEOUT_MS` (30 s) and `query_timeout` to `DSQL_QUERY_TIMEOUT_MS` (6 minutes), with test overrides beside `closeGraceMs`. Both reject with a message that holds "timeout", which `isTransientConnectionError` already takes, so `makeDb`'s connect retry, `retryOnTransientDbError` and the registry's `withRetry` reconnect. Every installer pool gets the bounds: `makeDb`, the schema init and the registry. `installerPool` in the operator opens through `createDsqlPool`, which `@starkeep/admin-installer` now exports as `./dsql-pool`.
- The connect value: a DSQL connect takes well under a second, and a first connect to an idle cluster a few seconds; DSQL is serverless with no paused state to resume. 30 s leaves ten times that, and a stalled attempt still leaves most of `makeDb`'s 274-second budget.
- The statement value: DSQL ends any transaction that runs longer than five minutes, and a statement outside a transaction is its own transaction. A 6-minute bound therefore never ends a statement DSQL would let finish, migrations and data deletions included.
- Alternative A: a server-side `statement_timeout`. Rejected, because it does not bound a connect, and DSQL's support for the setting is unverified.
- Alternative B: one deadline around each whole installer operation. Rejected, because it would fail an uninstall that a reconnect could finish, and a legitimate Pulumi step runs for many minutes.
- Alternative C: timeouts only in `makeDb`. Rejected, because the registry and the schema init open the same kind of pool and hang the same way.

### Other DSQL connections

- `createDsqlRegistry` (`registry.ts`) and the schema init (`dsql-schema-init.ts`) open through `createDsqlPool`, so the fix covers them. The registry's `withRetry` reopens on a transient error.
- `installerPool` (`packages/operator/src/installer-db.ts`) is fixed here, problem 8.
- The broker's connect in `cloud-data-server/src/api-handler.ts` runs inside a Lambda whose timeout bounds it. The debug scripts in `packages/admin-installer/scripts/` are operator tools outside the installer's paths.

### Alignment with `docs/data-roles-and-permissions.md`

The fix touches no identity, grant or token. The doc needs no change.

### Files

- `packages/admin-installer/src/dsql-pool.ts`: the two constants, the options and the pool config.
- `packages/admin-installer/package.json`: the `./dsql-pool` export.
- `packages/operator/src/installer-db.ts`: `installerPool` through `createDsqlPool`.
- `packages/admin-installer/__tests__/dsql-pool.test.ts`, `packages/operator/__tests__/installer-db.test.ts`: the new tests.
- `scenarios/app-lifecycle.md`: APP-LIFE-319.

### Test plan

- Unit: a pool on a server that accepts the TCP connection and never answers the startup rejects within the connect timeout, with an error `isTransientConnectionError` takes. Fails before the fix: the query never settles, and the test times out at 5 s.
- Unit: a pool on a server that answers the handshake and never answers `SELECT 1`, the same with the statement timeout. Fails before the fix the same way.
- Unit: every pool carries both defaults, and the statement bound exceeds five minutes. Fails before the fix: the options are unset.
- Unit: `installerPool` carries both defaults. Fails before the fix.
- Tiers: the admin-installer, cloud-data-server and operator unit tiers, typecheck, lint and the scenario checker. Tier 3 standard on `sktest95` decides the journey step.

### Collisions with open PRs (STA-307 and STA-308)

- #271 (`feat/sta-148-cost-source`) adds an export to `packages/admin-installer/package.json` near line 16 and edits `docs/data-roles-and-permissions.md` near line 130. This branch adds `./dsql-pool` at the end of the exports and edits the doc's lines 152 and 162, so the hunks do not overlap. #271 touches none of the other files.
- #254 (`feat/sta-95-browser-node`) changes `cloud-data-server/src/api-handler.ts` near lines 4000 and 4200 and the doc near line 271. This branch changes the connect loop near line 1050 of `api-handler.ts`, so the hunks do not overlap. #254 reaches APP-LIFE-317, and this branch takes APP-LIFE-318 and APP-LIFE-319.
- #270 (`fix/sta-95-watermark-step`) touches none of these files.
