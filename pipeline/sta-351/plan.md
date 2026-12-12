# STA-351 plan: per-app entitlements

Planner: `plan-351`, step 3, 2026-12-11. Branch `feat/sta-351-app-entitlements` at c9bf716e. Inputs: `requirements.md` (R1 to R27, paths P1 to P18), `scenarios.md` (29 staged scenarios, 30 after this step), `decisions.md`, `owner-questions.md` (F90 to F95), and STA-295's release-2 plan `pipeline/sta-295/plan-release-2.md` on `feat/sta-295-release-2` at 3563e615 (sections "C1. Migration IDs", "C12. Names in code", "D2. Grants" and "Collisions"). The plan builds on the code that STA-295 PR C and PR D leave on main, not on today's main: the platform tables sit in `platform`, app tables sit in `app_data`, and the cloud ledger holds `0003_app_data`.

## Problems

Numbers as in `requirements.md`:

1. A cloud operator cannot limit an account to particular apps.
2. A member limited in one place would still reach the app's data through another door, unless every door checks the limit.
3. Existing deployments must keep every member on every app through the update.

The plan found three more problems that the requirements did not name. Each now has a requirement change in this step's commit:

4. The gateway cannot show the refusal sentence on a page reload, because the session authorizer can only allow or refuse, and a refusal answers the gateway's fixed `{"message":"Forbidden"}` body (code reading of `session-authorizer.ts` and the HTTP API's simple responses; the probe in section "Probes" showed the way around it). Owner question F96 covers what a member sees; R11 now names the mechanism.
5. A save in admin-web lists only installed apps, so a plain "replace the whole list" save would silently drop an app that an uninstall kept with its data, and F94's promise would break at the cloud operator's next save (code reading of the uninstall in `uninstall-cloud-app.ts`, which always keeps data). R8 and the new scenario APP-LIFE-325 cover it.
6. No product path deletes an account or its cloud library today (search of `packages`, `apps` and `scripts` for `AdminDeleteUser`, `deleteUser` and library deletion found only the admin role's IAM grant). R7's first half therefore has no producer. R7 now states the rule for the feature that adds account deletion (Feature 5 of the brainstorm).
7. The gateway keeps a failed authorizer answer for the full 300 seconds, as it keeps a refusal (step S0's HTTP API probe, section "Probes"). An authorizer that throws or times out on one slow database read would therefore lock a member out of an app for five minutes. Section D4 and R24 now let the request pass to the broker's own check.

## Release and upgrade path

- STA-351 ships in the first release after release 2, as the additive cloud migration `0004_account_apps`. Its code starts after STA-295 PR D merges. When STA-351 merges before the owner releases release 2, the same migration rides in release 2 with no change to this plan, because an additive migration runs in any `starkeep update --platform` without the maintenance flag (STA-295 plan, section "Collisions"). The owner picks the release; the plan recommends the release after release 2, so release 2's breaking upgrade stays the only change in its window (decision entry).
- The upgrade of an existing deployment is `starkeep update --platform`. The cloud data server's install runs `0004_account_apps` in its early migration, before Pulumi deploys the code that reads the tables, so no new code ever runs without its tables. The migration writes no row: every existing account has no stored choice and keeps every app (R2, F95). Nothing else changes for an existing account.
- The update's Drive redeploy repeats Drive's grant on the new tables, which the migration already made (section D2). A deployment whose operator runs only `starkeep update --platform` is therefore complete.
- Apps pick up the refusal page through the new `@starkeep/app-client` (section D4). An app on an older app client keeps working for every account that may use it. A member whom a cloud operator limits away from such an app sees its pages without data until the app updates (F96). Each app's developer moves to the new app client, and each cloud operator then runs `starkeep update --apps` for that app. The operator step goes to the operator by `<operator channel>`, never into the PR body.
- Older and newer tools: a newer admin-web or CLI against a cloud without `0004_account_apps` meets STA-295 PR A's required versions and shows the update message; an older admin-web or CLI against a newer cloud shows no choice and changes none (requirements, section "Corner conditions").
- No sync protocol version change. The refusal is a 403 on every channel, as the data group's refusal already is; only its `code` differs, and an older device treats it as today's 403 (section D12).
- Devices need no update. A computer's per-app channel backs off on the 403 and keeps its waiting changes (assumption A6).

## Probes

The planner ran one probe on 2026-12-11 in us-west-2 (account 026090522855, default profile) on throwaway resources named `sta351-probe-1797015312` and tagged `starkeep:probe=sta351`: an HTTP API, a Lambda function and its IAM role. The planner deleted all three at the end (`get-api` answered `NotFoundException`). The scripts and logs sit in the planner's scratchpad (`plan-351/probe/setup.sh`, `run.sh`, `run.log`, `teardown.log`).

| Probe                                                                                                                                                                                                              | Result                                                                                                                                                                                                                                          | Decides                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| A REQUEST authorizer (payload 2.0, simple responses, 300-second cache) with the identity sources `$request.header.Cookie` and `$context.routeKey`, on the routes `ANY /apps/a/{proxy+}` and `ANY /apps/b/{proxy+}` | API Gateway accepted `$context.routeKey` as an identity source. One cookie on `/apps/a/x`, `/apps/a/y`, `/apps/b/x`, `/apps/b/y`, `/apps/a/z` invoked the authorizer twice: once for each route key. The authorizer's event carried `routeKey`. | The session authorizer learns the app from `routeKey`, and its cached decision stays per app (assumption A4, R11).                          |
| The same requests, read from the integration's event                                                                                                                                                               | The function behind the route received the authorizer's context in `requestContext.authorizer.lambda`, with no parameter mapping on the integration.                                                                                            | The refusal flag reaches the app client without a change to each app's integration, so no app redeploy is needed for the flag (section D4). |

Step S0's two DSQL probes ran on 2026-12-11 in us-west-2, on the throwaway DSQL cluster `bbujthaouckdaz5l6adhod7rpm`, tagged `starkeep:probe=sta295c` and deleted afterwards (`get-cluster` then answered `ResourceNotFoundException`). An agent's shell reached port 5432, so the planner's earlier failure to connect was not a property of agent sandboxes. Both results match the plan:

- Two open transactions each rewrote one account's rows in `platform.accounts` and `platform.app_entitlements`, then committed at the same time. One commit succeeded. The other failed at `COMMIT` with SQLSTATE `40001` and the message "change conflicts with another transaction (OC000)"; no earlier statement failed. A retry of the whole save succeeded, and the tables then held only the retried choice. Two rounds gave the same result. Section D10's single retry stands, and the retry must cover the `COMMIT`. Contingency K1 does not apply.
- `GRANT SELECT ON platform.app_entitlements TO "no-such-role"` failed with SQLSTATE `42704` and the message `role "no-such-role" does not exist`. `SELECT rolname FROM pg_roles WHERE rolname = 'no-such-role'` returned no row. Section D2's skip rule stands.

Step S0's HTTP API probe ran on 2026-12-11 in us-west-2, on throwaway resources named `sta351-probe-1797030781` and tagged `starkeep:probe=sta351`: the HTTP API `mltiz9m5jb`, two Lambda functions, one IAM role and two log groups. All are deleted (`NotFoundException`, `ResourceNotFoundException`, `NoSuchEntity`, and no log group left). The authorizer had the deployed settings: payload 2.0, simple responses, a 300-second cache, a 5-second timeout, and the session authorizer's four identity sources plus `$context.routeKey`. A header outside the identity sources told the authorizer how to answer. The authorizer's log gave the number of its runs. **Assumption A8 is wrong:** the gateway answers 500 and caches the 500.

| First answer, then an allow for the same identity source           | Gateway's answers                                               | Authorizer runs | How long the first answer stayed                                        |
| ------------------------------------------------------------------ | --------------------------------------------------------------- | --------------- | ----------------------------------------------------------------------- |
| A throw (3 rounds, then 1 round of three throws and an allow)      | 500, then 500 for every later request                           | 1 per round     | 500 at 283 seconds; the authorizer ran again and allowed at 314 seconds |
| A timeout after 5 seconds (3 rounds)                               | 500 after 5.3 seconds, then 500 at once for every later request | 1 per round     | 500 at 278 seconds; the authorizer ran again and allowed at 309 seconds |
| A refusal, the control (3 rounds)                                  | 403, then 403 for every later request                           | 1 per round     | 403 at 308 seconds; the authorizer ran again and allowed at 339 seconds |
| An allow with a context, then a refusal (1 round)                  | 200, then 200 with the first answer's context                   | 1               | Not measured                                                            |
| A throttled run, with the authorizer's concurrency at 0 (2 rounds) | 503 `Service Unavailable`, then 200 once the throttle ended     | 0, then 1       | Not cached: both identity sources passed 11 seconds after the 503       |

- The durations come from one more throw, timeout and refusal, each asked again about every 30 seconds. A second throw, left alone for 339 seconds, also passed then.
- The gateway caches any outcome of an authorizer that ran. It caches nothing when Lambda refuses to start the authorizer, so the account's limit of 10 concurrent runs costs one 503 and no lockout.
- Contingency K3 applies, with one change. The cached allow carries its context, so K3's 503 page on `appAccess: "unknown"` would also stay for 300 seconds. Section D4 holds the corrected design.

## Design

### D1. The tables (A90)

Two tables in the `platform` schema, created by `0004_account_apps` (STA-295 plan, section "Collisions": `platform.<name>`, an additive migration after `0003_app_data`, explicit table grants):

```sql
CREATE TABLE IF NOT EXISTS platform.accounts (
  user_id text NOT NULL PRIMARY KEY,  -- the account's Cognito sub
  all_apps boolean NOT NULL
)
CREATE TABLE IF NOT EXISTS platform.app_entitlements (
  user_id text NOT NULL,
  app_id text NOT NULL,
  PRIMARY KEY (user_id, app_id)
)
```

- An account with no `platform.accounts` row may use every app (R2, F95). A row with `all_apps` true may use every app, and its `app_entitlements` rows count for nothing. A row with `all_apps` false may use exactly the apps its `app_entitlements` rows name, which may be none ("No apps").
- The broker's lookup reads both tables for one `user_id` by primary key, so neither table needs a secondary index. The uninstall's delete by `app_id` (section D11) scans `app_entitlements`, which holds at most one row per account and app.
- Alternatives: one table with marker rows (`*` for all apps, the empty ID for none); two tables. Two tables win, because "no apps" and "no stored choice" need different stored states, and Features 1 and 3 each add one plain column later (owner question A90).
- No column that this feature does not read (step 1's decision "columns for later features", and the repository's rule against building for expected needs). An audit time or a source column waits for the feature that reads it, through an additive `addColumn` migration.
- No SQLite table. A computer runs every app with no limit (non-goal "No limit on a computer's local surfaces"), so local `0003_*` stays free for another feature (decision entry).
- The table names join `CLOUD_TABLES` in `packages/protocol-primitives/src/storage/stored-names.ts` (STA-295 C12).

### D2. The migration and its grants

`packages/admin-installer/src/dsql-migrations/0004_account_apps.ts`, kind `additive`, with its catalog entry. Steps:

1. `createTable platform.accounts`.
2. `createTable platform.app_entitlements`.
3. `grant SELECT, INSERT, UPDATE, DELETE` to `{installer}`, one step per table, as the probes of step S0 ran them.
4. `grant SELECT` to `{drive}`, one step per table.

The cloud runner's `grant` step today runs a fixed SQL string (`applyStep` in `packages/admin-installer/src/dsql-migrations/runner.ts`), and both roles' names depend on the stack prefix. The runner therefore gains two placeholders in `grant` steps:

- `{installer}` becomes the quoted installer role, which `RunnerInput.installer` already carries.
- `{drive}` becomes the quoted Postgres role of `starkeep-drive` (`appPgRole(stackPrefix, "starkeep-drive")`), which the runner derives from `RunnerInput.installer` with `appRolePrefix` (decision "Drive's role comes from the installer's"). A `{drive}` grant is skipped when `pg_roles` lacks the role, as on a new cluster, whose Drive install comes after the cloud data server's.
- Drive's per-app DDL (`runAppInstallDdl` in `packages/admin-installer/src/dsql-ddl.ts`, the Drive branch) grants the same `SELECT`, so a new deployment's Drive gets it at its install, and every Drive redeploy repeats it.
- Alternatives: grant `SELECT` to `PUBLIC`, as `platform.browser_keys` and `platform.maintenance` do; a new step kind per role; the placeholders. `PUBLIC` breaks R3. A step kind per role adds a kind to both runners for one string substitution. The placeholders win, and the SQLite runner keeps skipping `grant` (decision entry).
- Placeholders are prefix-independent text in a released migration file, so the file never changes after release, as section "C12" of STA-295's plan requires.

Grants in force after the migration, by R3 and PR D's rule "by table, never by schema default":

| Identity                                          | `platform.accounts`              | `platform.app_entitlements`      |
| ------------------------------------------------- | -------------------------------- | -------------------------------- |
| `<stackPrefix>_installer` (admin-web and the CLI) | `SELECT, INSERT, UPDATE, DELETE` | `SELECT, INSERT, UPDATE, DELETE` |
| Drive's role (the broker's `platformClient`)      | `SELECT`                         | `SELECT`                         |
| `admin` (install-ddl, delete-data)                | owner                            | owner                            |
| Per-app roles, `PUBLIC`                           | none                             | none                             |

### D3. The broker's lookup

A new module `account-apps.ts` in `packages/admin-installer/builtin-apps/cloud-data-server/src/`:

- `loadAccountApps(client, userId)` reads both tables in one statement (decision "one read per answer, and its failures") and returns `{ kind: "all" }` or `{ kind: "list", apps: Set<string> }`. A missing row returns `{ kind: "all" }`.
- `mayUseApp(userId, appId, openClient)` answers `"allowed"`, `"refused"` or throws `AccountAppsUnavailable`. It opens `platformClient` (Drive's role on an untagged session) only when the container holds no fresh answer.
- `refuseAccountApp(userId, appId, openClient)` turns that answer into a request's 403 or 503, or null.
- A per-container cache keyed by `userId` keeps each answer for 120 seconds. Failures are never cached. The 120 seconds plus the gateway's 300-second authorizer cache bound a narrowed choice at about seven minutes on every path, inside R25's fifteen (assumption A5).
- Alternatives for the time limit: no cache, which costs one platform read per request on every branch, against the Lambda concurrency cap of 10 through longer requests; 300 seconds, matching the authorizer; 120 seconds. 120 seconds wins: one read per container and account per two minutes, and tier 3 waits out one window per check (decision entry).
- A failed read answers 503 with "The cloud could not check this account's apps. Try again." and the code `ACCOUNT_APPS_UNAVAILABLE` on every data branch (R24). The session authorizer lets the request pass instead, and the broker's check decides every data request (section D4).
- The check always runs after the data group check, so it never admits a request the group check refuses.
- Drive is never checked: `mayUseApp(_, "starkeep-drive")` returns `"allowed"` without a read (F90, R17).

The refusal everywhere is a 403 with `{ "error": "This account cannot use <app name> on this cloud.", "code": "APP_NOT_ALLOWED" }`. The broker reads the app's name from `platform.app_registry`, which it already reads for each app; an app with no registry name shows its ID.

### D4. The session authorizer (P2, R11, F96)

- `session-authorizer.ts` reads the app from `event.routeKey` (`ANY /apps/<appId>` or `ANY /apps/<appId>/{proxy+}`), and the program adds `$context.routeKey` to the authorizer's identity sources (`cloud-data-server-program.ts`, authorizer `session-cookie`). The probe showed both work and that the cache then holds one decision per app.
- After the token check, the authorizer calls `mayUseApp(claims.sub, appId)`. For an allowed account nothing changes.
- For a refused account:
  - A `GET` or `HEAD` navigation, by the edge's `x-starkeep-fetch-context` header (mode `navigate`), passes with the context `{ sub, appAccess: "refused", appName }`.
  - Every other request is refused (403).
- `@starkeep/app-client`'s Lambda adapter (`packages/app-client/src/lambda.ts`) reads `requestContext.authorizer.lambda.appAccess`. On `"refused"` it answers 403 with the platform's refusal page, which shows only "This account cannot use <app name> on this cloud.", and runs no app code. The page carries the platform's sign-out link for the app, so the member can switch accounts.
- An app built on an older app client serves its page shell for the navigation; every data request of that page then fails at the gateway (not a navigation) and at the broker (P3). No member data reaches the page (F96, option 1).
- Alternatives: refuse every request (F96, option 2), which shows the gateway's bare "Forbidden" on every reload in every app; a CloudFront custom error page, which is distribution-wide and would turn every app's JSON 403 into HTML (`cloud-data-server-program.ts`, the comment above the edge functions); Lambda@Edge on origin responses, a new infrastructure kind. The flag through the authorizer's context wins (F96).
- The authorizer runs as the cloud data server's role (`role: ctx.appRoleArn`), which may assume every `-app-*` role, so it assumes Drive's role for the read. The program adds `AURORA_ENDPOINT` to the authorizer's environment and raises its memory from 128 MB to 256 MB for the database client's start. Its timeout stays 5 seconds (assumption A4; contingency K2).
- A failed or slow read passes the request with today's context `{ sub }` and logs the error. The gateway caches every answer of the authorizer for 300 seconds, a throw and a timeout included (section "Probes"), so any other answer locks a member out for five minutes after one failed read.
  - The broker repeats the check on every data request, never caches a failed read, and answers 503 while the read fails (section D3). No member data passes on a failed read.
  - A refused account can therefore open the app's pages without data for up to 300 seconds after a failed read, as F96's option 1 already accepts for an older app client.
  - The authorizer stops waiting for the read one second before its own timeout (`context.getRemainingTimeInMillis()`), because the gateway caches a timeout too.
  - Alternatives: refuse or throw, which lock the member out for five minutes; a flag `appAccess: "unknown"` that app-client answers with a 503 page, which the cached context also keeps for five minutes; no authorizer cache, which costs one authorizer run per request against the concurrency limit of 10. Passing wins (decision entry; R24 amended).

### D5. Sign-in (P1, R10)

- `callback` and `callbackForOwnAddress` in `sign-in-routes.ts` call `mayUseApp(sub, pending.app)` after `exchangeCode` and before any cookie or handoff row. On `"refused"` they revoke the refresh token at Cognito's `/oauth2/revoke` for the cloud-apps client, clear the pending cookie, and answer the platform's page with the sentence and status 403. `complete` needs no check, because its row exists only after an allowed callback.
- `GET /auth/start` stays as it is (step 1's decision "where the sign-in refuses").

### D6. The data branches (P3 to P13)

Each branch in `handleEvent` (`api-handler.ts`) calls `refuseAppFor` right after its data group check, with the app its credential names:

| Path     | Branch                                            | App checked                                                                                                                                            |
| -------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P3 to P6 | HMAC (`validateAppHmac`, then `groupsMayUseData`) | The signing app. The vault, the job routes and the browser-key registration ride this branch, so they need no check of their own.                      |
| P7       | Delegated (`admitDelegation`)                     | The delegation row's app. `checkDelegationUser` already mints a fresh ID token per delegation; the account check follows it. The row stays (R13, F91). |
| P8       | Job (`admitDelegation` with a `job` token)        | The enrollment's app.                                                                                                                                  |
| P10      | Mobile (`mobileKeyId`)                            | The key's attested app, on Drive's channel and on the app's own channel (R15).                                                                         |
| P11      | Mobile key registration (`MOBILE_KEYS_ROUTE`)     | The attested app, inside `registerMobileKey` before the key is stored.                                                                                 |
| P12      | Browser key (`admitBrowserKey`)                   | The key's app, on both channels.                                                                                                                       |
| P13      | Device (`signedInDevice`)                         | The channel's app; Drive's channel is never checked (F90, R17).                                                                                        |

A refusal answers before any read or write, so waiting changes stay on the device (R23).

### D7. The consent pages (P14 to P17)

- P14, sign in first: `GET /connect` without the connections page's session cookie starts the existing `list` sign-in (`readPending` kind `list` in `connect-routes.ts`) with a return to `/connect?app=…&client=…`. That sign-in revokes its refresh token at once, as the connections page's does today, and sets the short `SESSION_COOKIE`. The consent form then lists `loadConnectableApps` filtered by `mayUseApp`. `POST /connect/approve` keeps today's own sign-in for the delegation's refresh token, which managed login completes without a password. `callback` refuses an app outside the list with the sentence and revokes the new refresh token.
  - Alternatives: one sign-in that parks its refresh token in a `delegation.authorizations`-style row while the form waits; two sign-ins. Two sign-ins win: no new stored state, and every delegation keeps its own refresh token, as the module comment of `connect-routes.ts` requires (decision entry).
- P15: `oauthCallback` and `approveAuthorization` in `oauth-authorize.ts` refuse with the sentence and revoke. `exchangeCode` and `refresh` in `oauth-token.ts` answer `invalid_grant` for a refused app and keep the delegation (R19, F91).
- P16: `connectionsPage` keeps every row and adds the status "No access" to a token of a refused app; `jobsSection` shows the stopped job's message (section D9). "Connect another program" lists only allowed apps.
- P17: `jobCallback` in `job-consent.ts` refuses after sign-in with the sentence and revokes the refresh token; `jobConsentPage` before sign-in stays as it is, because it knows no person.

### D8. Public links (P18, R22, F92)

`handlePublicShareItems` and `handlePublicShareFile` look up the share's owner and `app_id` (`public-shares.ts`), call `mayUseApp(owner, app_id)`, and answer a refused share exactly as a share that does not exist. The visitor's request carries no person, so the cache serves the owner's answer. The share row stays, so a restore brings the link back.

### D9. Scheduled jobs (P9, R14)

- The dispatcher's person check (`checkUser` in `dispatcherDeps`, `api-handler.ts`, called from `dispatch` in `dispatcher.ts`) adds `mayUseApp(userId, enrollment.app_id)`. A refusal calls `stopEnrollment` with a new attention value `no-app-access` and the message "Your account cannot use <app name> on this cloud, so the job cannot run." from `job-messages.ts`, before `invokeForJob`.
- `JobAttention` in `job-store.ts` gains the value; the column is plain `text` with no check constraint (`delegation.jobs.attention` in `dsql-schema-init.ts`), so no migration is needed.
- A refused read (503) defers the run as a throttle does, and never stops the enrollment.

### D10. Setting an account's apps (R8, R9)

- `packages/operator/src/account-apps.ts` holds the reads and the save, through `installerPool` as `forgetBrowserKeys` does (`packages/operator/src/browser-keys.ts`):
  - `readAccountApps(options)` returns every stored choice.
  - `saveAccountApps(options, userId, choice, installedAppIds)` runs one transaction. "All apps" upserts `all_apps = true` and deletes the account's `app_entitlements` rows. A list upserts `all_apps = false`, deletes the rows of installed apps outside the list, and inserts the list. Rows of apps that are not installed stay, so a later reinstall over kept data keeps the account's access (problem 5, APP-LIFE-325, F94).
  - A save that names an app outside `installedAppIds` refuses before any change (R9, decision "save of an uninstalled app").
  - An optimistic-concurrency conflict (probe in step S0) retries the whole save once; the last save wins (R8).
- `listUsers` in `packages/operator/src/users.ts` joins each Cognito user's `sub` with the stored choices; a user with no row shows all apps.
- `createUser` with a list writes the account's row right after `AdminCreateUser`. "All apps" at creation writes nothing, so a missing row and a stored "all" stay equivalent and the add form adds no failure point for the default (F93). A failed write after the account exists reports "The account is created, but saving its apps failed." and leaves the account on all apps, as the browser-key delete does.
- Installed cloud apps come from `listCloudApps` in `packages/operator/src/cloud-registry.ts`, without `starkeep-drive` and `cloud-data-server`, which includes mobile-only registrations (R5).
- admin-web: `apps/admin-web/src/routes/users.ts` gains `GET /api/users/apps` (the installed apps) and `PUT /api/users/<sub>/apps`, and the add route accepts `apps`. `UsersSection.tsx` gains the row summary, "Edit apps" with its dialog, and the add form's "Apps" control, with the copy of requirements, section "Setting an account's apps".
- CLI: `packages/cli/src/commands/users.ts` gains `starkeep user apps <email> [--all | --only <ids>]`, `--apps <ids>` on `starkeep user add`, and the APPS column on `starkeep user list` (slice 2). An unknown app exits 2 with "No app called <id> is installed in the cloud." The CLI and admin-web show only installed apps of a stored list, so the counts match what the dialog shows.

### D11. Uninstall, delete-data and accounts (R6, R7)

- Uninstall keeps every row (F94), because it always keeps the app's data (`uninstall-cloud-app.ts`).
- `deleteAppDataCloud` in `packages/admin-installer/src/cloud-app-data.ts` deletes `platform.app_entitlements` rows of the app in the same `admin` session that drops the app's tables (PR D's delete-data). A list that named only that app then means "No apps", as F94's option 1 states.
- Leaving the data group keeps the row (R7). No product path deletes an account today (problem 6); a row of an account deleted in the console stays unused, because Cognito never reuses a `sub`. R7 now asks the later account-deletion feature to delete the row.

### D12. The app contract

- `packages/protocol-primitives` exports `APP_NOT_ALLOWED = "APP_NOT_ALLOWED"`, `ACCOUNT_APPS_UNAVAILABLE` and `appNotAllowedMessage(appName)`, so the broker, app-client, the local data server and apps read one spelling.
- The local data server's sync supervisor logs the refusal of one app's channel once per run of the condition, as it does for other errors, and keeps every other channel (A6). Its status line names the app. No UI change on the computer.
- An app's job list (`GET /apps/<appId>/jobs`) can now show `no-app-access`; the app-facing type in app-client gains the value (minor version).

### D13. Docs

`docs/data-roles-and-permissions.md`: section "Accounts and groups" gains the account's apps; each branch's section under "How data access actually flows at runtime" gains its check; the platform table paragraph names the two tables and their grants beside `platform.schema_migrations` and `platform.maintenance`, and says why they are not `PUBLIC`. `docs/system-design.md` names the tables. `docs/reachability-review-requirement.md`'s pass covers the session authorizer's change, recorded in the PR body (agent rules, "Credential, edge or privileged-route changes").

## Modules touched

- `packages/protocol-primitives`: the codes, the messages and the `CLOUD_TABLES` entries.
- `packages/storage-adapter`: the `grant` step's placeholders in the step type's doc.
- `packages/admin-installer`: `dsql-migrations/` (`0004_account_apps.ts`, `catalog.ts`, `migrations.ts`, `runner.ts`), `dsql-ddl.ts` (Drive's grant), `cloud-app-data.ts`, `builtin-programs/cloud-data-server-program.ts` (identity source, environment, memory).
- `packages/admin-installer/builtin-apps/cloud-data-server`: new `account-apps.ts`; `api-handler.ts`, `session-authorizer.ts`, `sign-in-routes.ts`, `connect-routes.ts`, `connect-pages.ts`, `delegation-store.ts`, `oauth-authorize.ts`, `oauth-token.ts`, `job-consent.ts`, `job-store.ts`, `job-messages.ts`, `dispatcher.ts`, `public-shares.ts`, `delegation-user-check.ts`; `__tests__/fake-dsql.ts`.
- `packages/app-client`: `lambda.ts` and the refusal page.
- `packages/operator`: new `account-apps.ts`; `users.ts`.
- `packages/cli`: `commands/users.ts`.
- `apps/admin-web`: `routes/users.ts`, `components/UsersSection.tsx`.
- `apps/local-data-server`: `sync-supervisor.ts` (the status line only).
- `packages/testkit`: `fake-cloud.ts` (a refused app per account).
- `e2e-aws`: a new `entitlement-steps.ts` in the journey.
- `docs/`, `scenarios/`.

## Test plan

### Scenario tests

| Scenario           | Cheapest tier  | Test                                                                                                                                                                                                                                                             |
| ------------------ | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ACCESS-001         | aws            | The journey's existing member sign-in to Probe, with a `# Test:` line added; unit: `account-apps.test.ts` (a missing row allows).                                                                                                                                |
| ACCESS-260         | unit           | `apps/admin-web/__tests__/users-section.test.tsx` (dialog lists installed apps by name, without Drive and the cloud data server; save; summary "2 apps"); `packages/operator/__tests__/account-apps.test.ts` on PGlite (the save).                               |
| ACCESS-261         | unit           | The same two files ("All apps" save, summary "All apps").                                                                                                                                                                                                        |
| ACCESS-262 (F93)   | unit           | `users-section.test.tsx` (the add form's control) and `users.test.ts` (the add route writes the list); `account-apps.test.ts` in the cloud data server (only Photos allowed).                                                                                    |
| ACCESS-263         | aws            | `entitlement-steps.ts`: restore Probe, wait out the 120-second window, sign in, read the member's data. `# Coverage: partial.` for the fifteen-minute bound, which unit tests of the cache constants assert.                                                     |
| ACCESS-264         | unit           | `handler-sign-in.test.ts` (main host and own address: page, no cookie, no handoff row, revoke called); aws: `entitlement-steps.ts` signs in to Probe as a member on "No apps".                                                                                   |
| ACCESS-265 (F96)   | unit           | `session-authorizer.test.ts` (navigation passes with the flag, other requests refused, route key binds the app); `packages/app-client/__tests__/lambda-refusal.test.ts` (the page, no app code); aws: `entitlement-steps.ts` loads Probe's page after narrowing. |
| ACCESS-266         | unit           | `handler-auth.test.ts` (HMAC branch: 403, `APP_NOT_ALLOWED`, no records, no database read of the app's tables).                                                                                                                                                  |
| ACCESS-267         | integration    | `apps/local-data-server/__tests__/integration/app-not-allowed.test.ts` with `fake-cloud.ts`: the refused channel keeps its queue, Drive's channel syncs, a restore drains the queue to a second node.                                                            |
| ACCESS-268         | unit           | `handler-mobile-key.test.ts` (both channels and key registration refuse; no write). `# Coverage: partial.` for the phone's own behaviour, which belongs to Photos mobile (A7).                                                                                   |
| ACCESS-269         | browser        | `packages/app-client/__tests__/browser/offline.test.ts`: the copy's exchange gets `APP_NOT_ALLOWED`, the task stays, a later exchange after the restore delivers it; unit: `handler-browser-key.test.ts`.                                                        |
| ACCESS-270         | unit           | `connect-routes.test.ts` (no session redirects to sign-in; the form lists allowed apps only; the approval refuses another).                                                                                                                                      |
| ACCESS-271         | integration    | `__tests__/integration/oauth-flow.test.ts` (the page shows the sentence, no code issued, refresh token revoked).                                                                                                                                                 |
| ACCESS-272 (F91)   | integration    | `__tests__/integration/delegation-routes.test.ts` (refused with the row kept; "No access" on the page; works again after the restore); aws: `delegation-steps.ts` narrowing step.                                                                                |
| ACCESS-276         | unit           | `packages/cli/__tests__/user-commands.test.ts` (set, read, list column); aws: the CLI step in `entitlement-steps.ts`.                                                                                                                                            |
| ACCESS-277         | unit           | `user-commands.test.ts` (message, exit 2, nothing written).                                                                                                                                                                                                      |
| ACCESS-278 (F95)   | aws            | `entitlement-steps.ts` creates a member with `AdminCreateUser` from the harness, outside admin-web and the CLI, and signs in to Probe; unit: `account-apps.test.ts` and `users-section.test.tsx` ("All apps" for a missing row).                                 |
| ACCESS-279 (F90)   | integration    | `app-not-allowed.test.ts`: a member allowed no app keeps syncing a document through Drive's channel; unit: `handler-device-token.test.ts` (Drive's channel never checked).                                                                                       |
| APP-DATA-180 (F91) | integration    | `__tests__/integration/dispatcher.test.ts` (stop with `no-app-access` before invoke); `job-consent.test.ts` (the connections page's line and "Turn it on again").                                                                                                |
| APP-DATA-181       | integration    | `__tests__/integration/job-consent.test.ts` (refusal after sign-in, no enrollment, revoke).                                                                                                                                                                      |
| SHARED-240 (F92)   | integration    | `__tests__/integration/public-shares-routes.test.ts` (refused share answers as missing; restore brings it back).                                                                                                                                                 |
| APP-LIFE-320       | unit           | `account-apps.test.ts` in the cloud data server ("all" covers an app the lookup never saw); aws: the journey's reinstall of Probe for a member on "All apps".                                                                                                    |
| APP-LIFE-321       | unit           | `account-apps.test.ts` (a list refuses an app outside it); `handler-sign-in.test.ts`.                                                                                                                                                                            |
| APP-LIFE-322       | unit           | `users.test.ts` (the apps route lists web and mobile-only registrations, not uninstalled ones, not Drive).                                                                                                                                                       |
| APP-LIFE-323 (F94) | integration    | `packages/operator/__tests__/account-apps.test.ts` (rows survive the uninstall's registry change); aws: the journey's "reinstalling Probe brings back its kept app-private row" step gains the limited member's sign-in.                                         |
| APP-LIFE-324 (F94) | unit           | `packages/admin-installer/__tests__/cloud-app-data.test.ts` (delete-data deletes the app's rows); aws: the journey's `cli-delete-app-data` step.                                                                                                                 |
| APP-LIFE-325 (F94) | unit           | `packages/operator/__tests__/account-apps.test.ts` (a list save keeps the rows of apps not installed).                                                                                                                                                           |
| CLOUD-SETUP-260    | aws (standard) | The warm stack's update runs `0004_account_apps` on a database that already holds members; the journey's member keeps using Probe with no new sign-in.                                                                                                           |
| CLOUD-SETUP-261    | unit           | `packages/admin-installer/__tests__/dsql-migrations-0004.test.ts` on PGlite with a release-2 fixture (no row written); `users-section.test.tsx` ("All apps" for every row).                                                                                      |
| CLOUD-SETUP-262    | aws (extended) | The cold install's bootstrap account signs in to Probe.                                                                                                                                                                                                          |

### Further tests

- Unit, the runner: `{installer}` and `{drive}` substitution, quoting, the skip of a `{drive}` grant when the role is missing, a refusal of an unknown placeholder, and the SQLite runner's skip.
- Unit, the migration on PGlite: both tables, their keys, the grants of the table in section D2 (no `PUBLIC`, no per-app role), idempotence after a stop between steps, and the catalog entry (`kind: "additive"`).
- Unit, Drive's DDL: the `SELECT` grant on both tables when they exist.
- Unit, `account-apps.ts`: the 120-second cache with a fake clock, no caching of failures, `AccountAppsUnavailable` mapped to 503 and `ACCOUNT_APPS_UNAVAILABLE` on each branch, Drive and the cloud data server never read, the name from the registry with the ID as fallback.
- Unit, the session authorizer: the app from each route key shape, a refused non-navigation, a refused `POST` navigation, an untouched allow for an allowed account, and a pass with no `appAccess` flag on a failed read and on a read that outlasts the authorizer's time limit (fake timers).
- Unit, the program: `$context.routeKey` among the identity sources, `AURORA_ENDPOINT` in the authorizer's environment, the memory, and the cache bound (300-second TTL plus the 120-second cache under 900 seconds).
- Unit, every branch of section D6: a refused account gets no read and no write (the fake database records no statement against an owned table).
- Unit, the OAuth token endpoint: code exchange and refresh answer `invalid_grant` for a refused app, and the delegation row stays.
- Unit, the operator: the conflict retry, the refusal of an uninstalled app before any change, `createUser` with a list and the failed-write message.
- Unit, the CLI: `--all` and `--only` together refused with usage, exit 2.
- Integration, two accounts on one cloud (`__tests__/integration/two-users-routes.test.ts`): limiting one member leaves the other untouched.
- `iam-permission-tests`: none needed, because no IAM policy changes. The authorizer assumes Drive's role under the existing broker-power policy.

### Tiers before the PR is ready

Tier 1, unit, browser (app-client), integration and tier 2 on the PR's head; tier 2 runs because platform and app-client code change. Tier 3 standard on one of the operator's `sktest` prefixes covers the update of a warm stack (CLOUD-SETUP-260) and `entitlement-steps.ts`. Tier 3 extended covers the cold install (CLOUD-SETUP-262), because the migration is install code. The tier-3 steps wait out the 120-second cache once after each narrowing and once after each restore, and check every path in one batch.

## Removed or narrowed behaviour

The search covered `scenarios/`, the cloud data server's tests, `apps/admin-web/__tests__`, `packages/cli/__tests__`, `packages/operator/__tests__`, `e2e` and `e2e-aws`, for the data group as the only per-person check, the consent page before sign-in, and the authorizer's identity sources.

| Existing scenario or test                                                                                               | What it assumes                                 | Update                                                                                                                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ACCESS-001                                                                                                              | A member uses every cloud app.                  | Changed in staging: "the member's account may use all apps".                                                                                                                                                                                    |
| ACCESS-128, ACCESS-130, ACCESS-133                                                                                      | The consent page shows the form before sign-in. | Steps stay true: each "opens the consent page" now includes the sign-in, which managed login completes. Each gains a `# Note:` that the member signs in first. No owner question: step 1's decision "the consent page signs in first" chose it. |
| `connect-routes.test.ts` cases that `GET /connect` with no cookie and expect the form                                   | Form before sign-in                             | Expect the redirect to sign-in; the form cases carry the session cookie.                                                                                                                                                                        |
| `e2e-aws/src/delegation-steps.ts`, "creates a read token and a readwrite token on the consent page"                     | One managed login page per consent              | The page passes two sign-ins; the second completes without a password.                                                                                                                                                                          |
| `session-authorizer.test.ts` cases that allow on a valid token alone                                                    | No database read                                | Each allow case gets a stub lookup; a new case covers the refusal.                                                                                                                                                                              |
| `cloud-data-server-program` tests that assert the four identity sources                                                 | Four sources                                    | Five sources.                                                                                                                                                                                                                                   |
| Every handler test on `fake-dsql.ts`                                                                                    | No account tables                               | `fake-dsql.ts` creates both tables empty, which allows every account, so the existing expectations hold.                                                                                                                                        |
| `__tests__/integration/dispatcher.test.ts` cases of `checkUser`                                                         | Group check only                                | Unchanged outcomes for allowed accounts; a new case covers the stop.                                                                                                                                                                            |
| `docs/data-roles-and-permissions.md`, "The cloud data server admits any account in `starkeep-users` to its own library" | Group check only                                | Rewritten in step S19.                                                                                                                                                                                                                          |

No existing scenario asserts that a member may use an app the account may not use, because no such choice existed. No owner question is needed for the table above.

## Steps

Each step is one commit that passes the unit tier alone. The branch stacks on STA-295 PR D since 2026-12-12 (decision "the branch stacks on PR D").

- S0. Done on 2026-12-11: the two DSQL probes and the HTTP API probe (section "Probes"). A8 was wrong, and section D4 changed.
- S1. Done on 2026-12-12: move the staged scenarios into `scenarios/users-and-access.md`, `app-data.md`, `common-data.md`, `app-lifecycle.md` and `cloud-setup.md` in the v3 format (core #285), add the `# Note:` lines of section "Removed or narrowed behaviour", delete `scenarios.md`, run `pnpm check:scenarios`.
- S2. Done on 2026-12-12: `protocol-primitives`: the codes and the messages, with unit tests; changeset. The job attention moved to S7, beside the stop that sets it.
- S3. Done on 2026-12-12: the runner's placeholders, with tests on both runners.
- S4. Done on 2026-12-12: `0004_account_apps`, the catalog, the stored names, Drive's grant in `dsql-ddl.ts`; PGlite tests.
- S5. Done on 2026-12-12: `account-apps.ts`, the cache, `fake-dsql.ts`'s tables; unit tests.
- S6. Done on 2026-12-12: The HMAC, mobile, browser-key and device branches and mobile key registration (P3 to P6, P10 to P13); tests.
- S7. Done on 2026-12-12: The delegated and job branches and the dispatcher's stop (P7 to P9), with the attention value `no-app-access` in the broker's and app-client's `JobAttention`; tests.
- S8. Done on 2026-12-12: Sign-in callbacks (P1); tests.
- S9. Done on 2026-12-12, with the decision "what the session authorizer passes on" and owner question F98: The session authorizer, the program's identity source, environment and memory, and app-client's refusal page (P2); tests; app-client changeset.
- S10. Done on 2026-12-12: The consent page's sign-in first, the filtered lists and "No access" (P14, P16), OAuth (P15), the job consent callback (P17); tests, including the updated cases of section "Removed or narrowed behaviour".
- S11. Done on 2026-12-12: Public links (P18); tests.
- S12. Done on 2026-12-12: Delete-data's row delete (R6); tests.
- S13. The operator's `account-apps.ts` and `listUsers`, `createUser`; PGlite tests.
- S14. admin-web routes and `UsersSection.tsx`; tests.
- S15. The CLI's `starkeep user apps`, `--apps` and the APPS column; tests (slice 2).
- S16. `fake-cloud.ts` and the local data server's integration test (ACCESS-267, ACCESS-279); the status line.
- S17. app-client's browser offline test (ACCESS-269).
- S18. `e2e-aws/src/entitlement-steps.ts` in the journey, and the narrowing step in `delegation-steps.ts`.
- S19. Docs (section D13); the reachability pass in the PR body.
- S20. Changesets for every published package the change touches; the private packages' changes described in a published package's changeset or the PR.

## Invariants

The project keeps no `<system constraints>` document (step 1's decision "no system constraints document"). The invariants below come from `skill-profiles/development-process.md`, section "Design rules", `docs/data-roles-and-permissions.md`, and STA-295's plan, section "Invariants".

- A member's data reaches only the member. The check keys on the `sub` of a verified token on every branch, never on a value from the request, and runs after the data group check, so it only narrows.
- An app reaches only its own rows and its granted files. No per-app role and no `PUBLIC` grant touches the new tables (R3); the broker reads them as Drive, whose role no app compute, computer or phone can assume (A2).
- Fail closed for data: a failed read never admits a data request or a platform page (R24). The session authorizer passes an app's page request on a failed read, and the broker's check still stands before every read and write of member data.
- Every resource an install creates outside Pulumi state goes with each teardown path. The tables live in the cluster, which every teardown deletes; the authorizer's changes are Pulumi resources; the feature adds nothing outside Pulumi state.
- `scripts/teardown-bootstrap.sh` changes in lockstep with the bootstrap. The bootstrap does not change.
- Releases change stored data only through ledger migrations. `0004_account_apps` is the only layout change, and Drive's grant repeats one of its steps.
- Apps are local-first. A computer's surfaces gain no check, and Drive's channel follows the library (F90).
- Install-time power stays bracketed. The delete-data row delete runs inside the existing `admin` session of delete-data.

Alignment with `docs/data-roles-and-permissions.md`: the new tables depart from the platform tables' "world-readable by design" pattern on purpose, because R3 forbids `PUBLIC`; the installer's write follows `platform.maintenance`'s explicit grant; Drive's read follows the doc's rule that only the broker uses per-app roles. No IAM policy or trust policy changes.

## Assumptions

- A1. Confirmed by source reading: STA-295's plan, sections "C1. Migration IDs" and "Collisions" (0004, `platform.<name>`, explicit table grants, additive in any update), and the runner's `createTable` and `grant` kinds (`packages/storage-adapter/src/migrations/index.ts`, `applyStep` in `runner.ts`). The `grant` kind runs fixed SQL, which section D2's placeholders answer.
- A2. Confirmed by source reading: `platformClient` in `api-handler.ts` assumes `-app-starkeep-drive-role` with no user tag; `installDrive` in `packages/admin-installer/src/builtin-installs.ts` installs Drive with `compute.enabled: false`, so Drive has no function of its own; `buildAppRoleTrustPolicy` in `packages/admin-installer/src/iam.ts` lets only Manager and the cloud data server's role assume a per-app role; app functions run as `-exec-role`, which holds no `sts:AssumeRole` and no DSQL; computers and phones hold no AWS credentials, because the identity pool trusts the admin client alone (`docs/data-roles-and-permissions.md`, "Accounts and groups"). Manager, which an admin's session reaches, can also act as Drive; an admin already writes the tables as the installer, so that reach grants nothing new.
- A3. Confirmed by source reading: `ensurePlatformTables` in `runner.ts` grants `platform.maintenance` to the quoted installer role from `RunnerInput.installer`, and `forgetBrowserKeys` in `packages/operator/src/browser-keys.ts` writes a platform table through `installerPool`. Section D2's `{installer}` placeholder makes the same grant from a migration.
- A4. Confirmed by the probe of 2026-12-11 for the route key and the per-app cache. The database read inside the authorizer's 5-second timeout at 256 MB is unconfirmed; tier 3 measures it (contingency K2).
- A5. Confirmed by source reading: the broker keeps per-container caches with their own limits for this reason, such as `HMAC_CACHE_TTL_MS` and the 14-minute credential reuse in `getAppCreds`; section D3 gives the lookup its own 120 seconds.
- A6. Confirmed by source reading: `sync-supervisor.ts` keeps one entry per app channel, and a failed exchange doubles that entry's backoff up to five minutes without touching other entries or the engine's queue (`runExchangeOnce`). A restore is seen within five minutes, inside R26.
- A7. Not confirmed, and the core does not rely on it. What Photos mobile and the example app show on `APP_NOT_ALLOWED` belongs to starkeep-apps. The core's scenarios assert only that the photo stays and syncs later. A follow-up ticket in starkeep-apps covers the apps' message after the release; the apps question IDs Q106 to Q110 stay unused.
- A8. Wrong, by step S0's probe of 2026-12-11. A thrown REQUEST authorizer error answers 500, and the gateway caches the 500 for the authorizer's 300 seconds; a timeout behaves the same. Section D4 no longer rests on A8.

## Corner conditions

1. A change arrives while requests are in flight or cached: planned tests (cache bound in unit; tier-3 waits).
2. Two cloud operators save one account at once: planned test (the conflict retry; last save wins).
3. An app is uninstalled while a dialog names it: planned test (the save refuses and changes nothing; the dialog reloads).
4. A list save meets a kept, uninstalled app: planned test (APP-LIFE-325).
5. The database is unreachable during a check: planned tests (503 on the branches; the authorizer passes the request on a failed or slow read).
6. An account leaves the data group and returns: planned test (the row stays; the operator never deletes it on a group change).
7. An account is deleted in the console: excluded, because no product path deletes accounts and Cognito never reuses a `sub` (problem 6).
8. A browser copy, a phone or a computer holds waiting changes when access ends: planned tests (ACCESS-267, ACCESS-268, ACCESS-269).
9. An app on its own address, or in its 30-day drain window: planned tests (`callbackForOwnAddress`; the browser-key branch checks every exchange, drain included).
10. A job runs while its member loses the app: planned test (the run's next request is refused at the job branch; the dispatcher's next tick stops the enrollment before the next invoke).
11. A new cluster before Drive's install: planned test (the `{drive}` grant is skipped, and Drive's DDL grants).
12. An older app client meets a refused session: planned test of the broker's and the gateway's refusals; the page shell is F96's option 1.
13. A newer or older admin-web or CLI against the other cloud: excluded, by STA-295 PR A's required versions, as requirements, section "Corner conditions", states.
14. A cloud operator narrows the operator's own account: allowed; admin-web and the CLI are no apps.

## Contingencies

- K1. Trigger: step S0 shows that DSQL answers a concurrent save with something other than a retryable conflict. Action: serialise saves per account with `SELECT … FOR UPDATE` on the account's row before the rewrite, and keep the single retry.
- K2. Trigger: tier 3 shows the authorizer's cold read near or over its 5-second timeout. Action: raise the authorizer's memory to 512 MB and its timeout to 10 seconds, the gateway's limit for authorizers; if that still fails, keep the Drive session and the connection warm across invocations of one container.
- K3. Applied on 2026-12-11, because A8 is wrong. Section D4 holds the result: the authorizer passes the request on a failed read, and the broker's own check still guards every data request. The planned `appAccess: "unknown"` flag and its 503 page are dropped, because the gateway caches the flag for 300 seconds as well.
- K4. Trigger: the 120-second wait makes tier 3's entitlement steps too slow for the standard run. Action: the journey narrows a second member whose cache no step warmed, so the checks of a refusal need no wait; only the restore waits.

## Architecture questions

- A90 goes to the owner: two new tables (section D1). Provisional.
- Decided with decision entries, by section "Architecture questions" of `development-process`: the runner's role placeholders (D2); the 120-second cache (D3); the authorizer's flag in its context, a new contract between the platform and app-client (D4, under F96); the consent page's two sign-ins (D7); no SQLite table (D1).
- No new package, cloud service, infrastructure kind or dependency. The authorizer's database client is the one the broker's bundle already holds.

## Collisions

- STA-295 PR C and PR D: STA-351 names `platform.app_registry` and `platform.access_grants`, puts its tables in `platform`, takes `0004`, and grants by table, as STA-295's section "Collisions" requires. Step S1 starts after PR D merges. The touched files overlap PR C's renames in `api-handler.ts`, `public-shares.ts`, `browser-keys.ts`, `dispatcher-handler.ts` and `dsql-ddl.ts`; starting after PR D avoids a rebase across them.
- Core #285 (scenario format v3): step S1 moves the staged scenarios in the v3 format after #285 merges.
- STA-353 (push sync): its topic authorizer must call the same account check (answers document, section "Push sync over MQTT on AWS IoT", point 3). The check's module `account-apps.ts` is the one to reuse.
- STA-359 (tests only): may add handler tests on `fake-dsql.ts`; the empty tables keep them valid.

## Owner questions

- F96 (new, Provisional): what a member sees on reloading an app lost mid-session. Recommendation: the authorizer's flag and app-client's refusal page (option 1).
- A90 (new, Provisional): two new platform tables. Recommendation: two tables (option 1).
- F90 to F95 stand as the spec agent wrote them. F94 now also lists APP-LIFE-325; F91 and F92 name the moved scenarios APP-DATA-180 and SHARED-240.
