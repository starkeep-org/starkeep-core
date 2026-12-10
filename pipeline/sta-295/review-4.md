# STA-295 PR A, review 4 (rework 4: the early cloud migration as install-ddl)

Reviewer: `rev4-295a`, 2026-12-10. Branch `feat/sta-295-versioned-migrations`, reviewed at 23bf482a on main 61e644c8. The review covers rework 4 only, `git diff b3986862 23bf482a`: the commits d44507c3, 188cee61 and 23bf482a. The review ran by the `write-self-code-review` skill in autonomous mode. Inputs: section "Step 7 notes" of `pipeline/sta-295/state.md`, the last entry of `pipeline/sta-295/decisions.md`, `docs/data-roles-and-permissions.md`, `docs/reachability-review-requirement.md` and the code.

## Findings

The review found eight problems. It fixed four and hands four to the implementer as design findings.

1. The install took any `ENOTFOUND` during the early migration as a deleted cluster, and then deployed before the migrations. Since the rework, the early migration also calls IAM and STS, so a failed name lookup of their endpoints read as a gone cluster too. **Fixed** (95c62ddc).
2. An attach that threw skipped the detach, and a detach that failed after a failed migration replaced the migration's error with its own. **Fixed** (711fd8c5).
3. A refusal that outlasted the propagation wait reached the operator as DSQL's "unable to accept connection, access denied", which the CLI reports as an expired sign-in (STA-346). **Fixed** (64d2f05f).
4. CLOUD-SETUP-081, the scenario that tier 3 marked failing on this defect, did not cite the rework's test. **Fixed** (4003f7fc).
5. The temporary policy grants `dsql:DbConnectAdmin` on every cluster in the account, not on this cluster. **Design finding L.**
6. `docs/data-roles-and-permissions.md` and `SECURITY.md` call install-ddl the only identity that can connect as the Postgres admin, while the cloud data server's role also does so on a new cluster. The rework's own sentence now names both paths, so the document contradicts itself. **Design finding M.**
7. The success path's detach uses the Manager session minted at the install's start. A migration that runs past the session's hour fails the detach, which stops the install and leaves the policy attached. **Design finding N**, for PR C.
8. No test drives the wiring in `installCloudDataServer`; the rework's test covers the new module alone. **Design finding O.**

## Design findings for the implementer

### L. The temporary DDL policy is not scoped to the cluster

- Where: `packages/admin-installer/src/temp-policies.ts` (`buildTempInstallDdlPolicy`), used by `early-cloud-migration.ts`, `orchestrator.ts` and `cloud-app-data.ts`.
- By code reading: the policy grants `dsql:DbConnectAdmin` on `Resource: "*"`. While `temp-install-ddl-cloud-data-server` is attached, install-ddl can connect as admin to any DSQL cluster in the account, such as another deployment's or a test stack's cluster. The install-ddl boundary also allows the action on every cluster.
- The rework follows the existing per-app brackets exactly, so this is not a regression. A fix changes a shared policy builder, its callers and `iam-permission-tests` (the `install-ddl` context expects `cluster/*`), and needs the cluster's identifier from the hostname. That crosses modules, so the review hands it over. Suggested direction: build the policy with `arn:aws:dsql:<region>:<account>:cluster/<cluster id>` from the hostname, for every caller at once, as its own ticket.

### M. "The only identity that can connect as admin" no longer holds in the document

- Where: `docs/data-roles-and-permissions.md` (section "Identities", the "Install-DDL role" bullet, and section "How data access actually flows at runtime", the `platform` schema paragraph), `SECURITY.md` (section "T6: compromise of the install-time identities": "install-ddl is the only identity that can ever call `dsql:DbConnectAdmin`").
- By code reading: `temp-install-cloud-data-server` grants the cloud data server's role `dsql:DbConnectAdmin` (Sid `TempInstallDsql`), and step 5 of `installCloudDataServer` runs the migrations and the installer's mapping as that role. Both are on main. The rework added "as the cloud data server's role, inside its temporary install policy, on the cluster the install creates", beside the bullet that still says install-ddl is the only such identity.
- Options: (1) run step 5's migrations as install-ddl too, so one principal runs every migration and the claim becomes true, if the cloud data server's install needs the admin connection for nothing else; (2) correct both documents to name the second principal and its window. Option 1 changes the install's principals and its policy, which decision "the early cloud migration connects as admin through install-ddl" chose not to touch, so the choice goes to the implementer.

### N. The success-path detach can outlive its Manager session

- Where: `packages/admin-installer/src/builtin-installs.ts` (`installCloudDataServer`, `managerCreds`), `packages/admin-installer/src/early-cloud-migration.ts` (`migrateExistingCloudDatabase`).
- By code reading: `roleChain` assumes Manager for 3600 seconds, before the early migration. A migration that runs longer makes the detach fail with an expired token. The install then stops with the policy attached, and step 2's attach would fail the same way. DSQL's one-hour connection limit binds first today, and release 1's baseline takes seconds, so the case opens with PR C's key rewrite on a large library.
- Suggested direction for PR C: assume Manager again for the detach and for the steps after a long migration, or bound a breaking migration's run below the hour.

### O. The caller's wiring has no unit test

- Where: `packages/admin-installer/src/builtin-installs.ts` (`installCloudDataServer`), `packages/admin-installer/__tests__/early-cloud-migration.test.ts`.
- The rework's test drives `migrateExistingCloudDatabase`. A return to the old chain inside `installCloudDataServer` would leave the test green; `installCloudDataServer` has no unit harness, and its operation test mocks it whole. Tier 3's second install covers the wiring, so step 7's rerun confirms it. A unit harness for `installCloudDataServer` is a larger piece of work than this rework, so the review leaves it to the implementer's judgement.

## Fixed

### 1. Only the cluster's own failed lookup counts as a gone cluster (95c62ddc)

- Before the rework, `roleChain` ran outside the `try` around the early migration. The rework moved the attach, the assumes and the detach inside it. `isClusterGone` matched any `ENOTFOUND`, so a failed lookup of `iam.amazonaws.com` or of STS read as a deleted cluster. The install then printed "The cloud database at … no longer exists; the deploy creates one." and deployed before the migrations.
- Options: (a) match the error's `hostname` against the cluster's hostname; (b) move the cluster check ahead of the attach as a DNS lookup. Option (a) won: it is local, keeps one lookup, and Node's `getaddrinfo` errors carry `hostname` for pg's connect and for the SDK's endpoints alike.
- `isClusterGone` moved beside the early migration and takes the hostname. Tests: "a cluster that no longer exists" (four tests).

### 2. The policy is detached on every path, and the first failure stays the error (711fd8c5)

- The attach moved inside the bracket, because a `PutRolePolicy` that threw may still have reached IAM. A detach of a policy that was never created counts as done (`NoSuchEntityException`).
- After a failed attach or migration, a failed detach becomes a warning that names the policy and the role. The migration's own error stays the one the operator acts on. After a successful migration, a failed detach still stops the install, because the role would keep admin access unseen.
- Options: (a) plain `finally`, as `cloud-app-data.ts` does, which lets the detach's error replace the migration's; (b) an `AggregateError`, which the operation layer would print as one opaque message; (c) the warning. Option (c) keeps the actionable error and still reports the leftover.
- Tests: "remove a policy that a crashed earlier run left attached", "try the detach when the attach throws, and pass the attach's failure on", "pass a failed migration on when the detach fails too, and say the policy stayed", "stop when the detach fails after the migrations".

### 3. A lasting refusal says which principal AWS refused (64d2f05f)

- The retry is bounded: `retryOnAccessDenied`'s default of 24 attempts, about 215 seconds. After it, DSQL's text reached `toOperationError`, which matched it against `CREDENTIAL_FAILURE_SIGNATURES` and told the operator to sign in again (STA-346). Here the refusal cannot be an expired sign-in: each attempt assumes Manager and install-ddl again from the admin's session, and an expired session fails that assume with `ExpiredToken` first.
- The early migration now throws "The cloud database at `<host>` refused the admin connection as `<prefix>-install-ddl-role` for `<n>`s. The install changed nothing.", or the matching sentence for a refused assume, with DSQL's error as the cause. An error from the attach, or from a started migration, passes on unchanged.
- STA-346 stays open for the other DSQL paths, such as the registry's connection, where the same text can mean an expired sign-in. The change follows decision "the early cloud migration connects as admin through install-ddl", which leaves the CLI's signatures alone.
- Test: "give up on a lasting refusal after the retry's bound, as a failed install, not an expired sign-in", with fake timers; it counts the 24 connects and checks the operation error's code. Also "pass a refused attach on as it came".

### 4. CLOUD-SETUP-081 cites the principal test (4003f7fc)

- The scenario's tier 3 test failed on the refused connect. The unit test "connect as admin through the install-ddl role, under a policy attached first and detached after" now stands beside the policy-subsumption tests. `pnpm check:scenarios:strict` passes.

## Declined

- A crashed run leaves `temp-install-ddl-cloud-data-server` attached. The next install on the cluster overwrites the policy by name and removes it, and `scripts/teardown-bootstrap.sh` deletes every inline policy of the role. The per-app brackets in `orchestrator.ts` behave the same way, with `alwaysRun` on the attach and the detach. No orphan sweep exists, although `packages/iam-permission-tests/src/contexts.ts` describes one for `iam:ListRolePolicies`; that predates the rework. A sweep would add a module for a window the existing brackets already accept, so the review adds a comment that names the posture instead.
- The rework's module builds the install-ddl ARN from the prefix, not from `config.installDdlRoleArn`. `attachTempInstallDdlPolicy` attaches to the prefix-derived role name in every caller, so the module assumes the role the policy sits on. The orchestrator's use of the configured ARN is the inconsistent one, and only for a config that overrides the name.
- The two-install path (`stopBeforeBreaking`, `cloudCodeReadsFlag`) needs no change. Both installs reach the database as the Postgres user `admin`, as before, so the ledger, the flag table and their grants keep their owner. The first install's early migration stops before the breaking upgrade; step 5 finds the same stop; the second install's early migration runs the breaking upgrade under the flag. `cloudCodeReadsFlag` reads the deployed code's health and never touches the principal.

## Question by question

1. Problem framing: no concerns. Tier 3's refusal is the cause, at the layer that owns it, and the decision entry weighs the three principals.
2. Solution: the change solves the refusal. Findings 1 to 3 were consequences of moving IAM calls inside the early migration's error handling.
3. Design: findings 1, 2, 5, 6 and 7. The alignment with `docs/data-roles-and-permissions.md`: install-ddl connects as `admin`, under `temp-install-ddl-cloud-data-server` (`dsql:DbConnectAdmin`, within the install-ddl boundary), from before the first connect until the migrations end, before the sign-in clients, the role update and `pulumi up`. That matches the "Install-DDL role" bullet. The policy's scope (L) and the document's exclusivity claim (M) predate the rework.
4. Tests: finding 8. The rework's test models the IAM action held at the admin connect with the real policy document, and nothing in the mocks supplies that property: `roleChain`'s stand-in returns the role the module asked for, and the connect checks that role's policies. Under the old chain, the cloud data server's role holds only `dsql:DbConnect`, so every connect meets a denial and the test never reaches its expected calls. The reviewer confirmed that by pointing the module at the cloud data server's role (section "Test check").
5. Simplicity: no concerns. The module holds one bracket and its error handling.
6. Scenarios: finding 4. The checker passes.

## Test check

- With the module's install-ddl ARN replaced by the cloud data server's role, "connect as admin through the install-ddl role, under a policy attached first and detached after" failed: every connect met the model's denial, and the test timed out at 30 seconds inside the 215-second retry. The check ran on 4003f7fc with the edit uncommitted, and the edit was reverted. The failure is a timeout rather than an assertion, because the retry outlasts the test's limit; it still fails on the old chain.
- `pnpm scenario-marks unit --filter @starkeep/admin-installer --workers 2` on 4003f7fc: 1227 passed, 0 failed, 0 skipped. `early-cloud-migration.test.ts` holds 13 tests, 10 of them new in this review.
- `pnpm scenario-marks integration --filter @starkeep/admin-installer --workers 2` on 4003f7fc: 43 passed, 0 failed, 0 skipped.
- `pnpm check:scenarios:strict`: 1974 scenarios, 0 errors. `pnpm format:check`: passes.
- Typecheck: `pnpm typecheck` in `packages/admin-installer` passes on the folded rework commit (db05afe9) and on each fix commit.

## Reachability pass

This table supersedes the early-migration row of `review-1.md`, whose "Same chain as main's step 5" no longer holds.

| Capability                                                                                                                            | Where it lives                                                                                                   | Least-authenticated reachable caller                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Attaches `temp-install-ddl-cloud-data-server` (`dsql:DbConnectAdmin` on every cluster in the account) to install-ddl, and detaches it | `packages/admin-installer/src/early-cloud-migration.ts` (`migrateExistingCloudDatabase`), with Manager's session | The cloud operator's admin session, through `installCloudDataServer` on a deployment whose `config.json` names a cluster: `starkeep update --platform`, admin-web's redeploy (local-only), `starkeep cloud domain` and `starkeep cloud cost report`. A crashed run leaves the policy until the next such install or the bootstrap's teardown. |
| Connects to the cloud database as `admin` and runs the migrations before `pulumi up`                                                  | `early-cloud-migration.ts`, through the admin, Manager and install-ddl chain                                     | The same admin session. Install-ddl trusts only Manager, and Manager only the admin-app role.                                                                                                                                                                                                                                                 |
| Runs a breaking migration (`allowBreaking`) as `admin`                                                                                | `operations/install-cloud-data-server.ts`; passed only by `packages/cli/src/commands/platform.ts`                | The cloud operator at a terminal who answers "Continue?" or passes `--yes`. Unchanged.                                                                                                                                                                                                                                                        |

No row is weaker than before the rework. The admin connection moved from the cloud data server's role, which runs internet-facing code, to install-ddl, which only Manager can assume and which holds no standing permissions.
