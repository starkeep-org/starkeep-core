# STA-351 requirements: per-app entitlements

Source: ticket STA-351, the brainstorm `starkeep-internal:plans/brainstorm-accounts-and-roles-2026-12-07.md` (sections "The central reframe: people are not libraries", "Feature 2: per-app entitlements" and "A possible sequence"), and the owner's answers in `starkeep-internal:plans/accounts-and-roles-answers-2026-12-10.md`. The owner's six answers stand. This document departs from none of them. Owner questions F90 to F95 cover the gaps the ticket leaves open and two places where the ticket's wording and the system disagree; `owner-questions.md` in this folder holds them.

## Problems

1. A cloud operator cannot limit an account to particular apps. A parent who wants a child to use Photos but not a finance app finds only the Admin and Data boxes in admin-web's Cloud Users section (`apps/admin-web/src/components/UsersSection.tsx`) and only `--admin` and `--data` on `starkeep user add` (`packages/cli/src/commands/users.ts`). The cloud operator and the limited member are affected. Evidence: scenario ACCESS-001 states that a member uses every installed cloud app, and the only per-person check on each data branch is `groupsMayUseData` (`packages/admin-installer/builtin-apps/cloud-data-server/src/api-handler.ts`), which reads the data group alone.
2. A member who reaches an app's data through a side door would keep reaching it after a cloud operator limited the member, unless every door checks the limit. The doors are many: the browser sign-in, the app's pages, the app's server, outside clients, scheduled jobs, phones, computers and a browser's offline copy (section "Every way a person reaches an app"). The limited member's guardian is affected. Hypothesis: no limit exists yet, so no door can fail yet; the list below comes from code reading.
3. Existing deployments must not change behaviour on upgrade. Other people run Starkeep since 2026-11-09, and a member who loses an app at upgrade loses work. Every member of an existing deployment is affected. Hypothesis: the risk follows from any default other than "all apps".

## Goals

- A cloud operator chooses, per account, either all apps or a list of apps, in admin-web and with `starkeep user`.
- Every way a person reaches a cloud app refuses an app that the person's account may not use, and the person sees a short, clear refusal instead of a broken app.
- A change to an account's apps takes effect everywhere within fifteen minutes, in both directions.
- Every account of an existing deployment keeps every app after the update, until a cloud operator narrows it.
- The record of each account's apps becomes the home for later account facts (app-only users, self sign-up, in-app roles), keyed on the person's Cognito `sub`, as the principal and library split requires (owner answer 1).

## Non-goals

- No in-app roles (Feature 3), no app-only users and no library flag (Feature 1), no self sign-up (Feature 5), and no per-app sign-in branding. The record leaves room for them; it carries no column that this feature does not read (decision "columns for later features").
- No limit on a computer's local surfaces. A member's computer runs every app installed on it, with no sign-in, as today (memory "Starkeep apps are local-first"). An account's apps limit only what the cloud serves and syncs.
- No limit on what the cloud operator reaches in admin-web or the CLI. Admin-web and the CLI are no apps.
- No new Cognito group and no Cognito custom attribute. Cognito groups keep the two coarse classes only (brainstorm, section "Feature 2: per-app entitlements").
- No notice to a member when a cloud operator changes the member's apps.
- No change to push sync topics. STA-353 honours the record when it ships (answers document, section "Push sync over MQTT on AWS IoT", point 3).
- No UI/UX design process. The coordinator's UI copy rules apply.

## Every way a person reaches an app

The list below names every path by which a person, or a program acting for a person, reaches an installed cloud app, with the file and function that admits the path today. Each one gets the account check (R10 to R24). File paths are relative to `packages/admin-installer/builtin-apps/cloud-data-server/src/` unless they start with `apps/` or `packages/`.

| #   | Path                                                                                                                                                                  | Who                                              | File and function today                                                                                                 |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| P1  | Browser sign-in to a cloud app: `GET /auth/start`, `GET /auth/callback` on the main host, the own-address handoff and `GET /auth/complete`                            | Member in a browser                              | `sign-in-routes.ts`: `start`, `callback`, `callbackForOwnAddress`, `complete`                                           |
| P2  | The app's pages and API routes behind the session cookie                                                                                                              | Member in a browser                              | `session-authorizer.ts`: `handler` (verifies the token only; checks no group today)                                     |
| P3  | The HMAC branch: the app's server for its signed-in member, on every `/apps/<appId>/*` route (data, files, app data, sync, `/data/access`, public-share owner routes) | App server for a member                          | `api-handler.ts`: `handleEvent`, the last `else` branch (`validateAppHmac`, then `groupsMayUseData`)                    |
| P4  | Browser-key registration for an offline copy, `POST /apps/<appId>/browser/keys`                                                                                       | App server for a member                          | `browser-keys.ts`: `registerBrowserKey`, reached through P3                                                             |
| P5  | Job "Run now" and the job list, `POST /apps/<appId>/jobs/<name>/run` and `GET /apps/<appId>/jobs`                                                                     | App server for a member                          | `job-routes.ts`: `handleJobRoute`, reached through P3                                                                   |
| P6  | The credential vault, `/apps/<appId>/vault/*`                                                                                                                         | App server for a member, or a job's run          | `vault-routes.ts`: `handleVaultRoute`, reached through P3 or P8                                                         |
| P7  | The delegated branch, an outside client's `app`-channel token                                                                                                         | Outside client for a member                      | `api-handler.ts`: `admitDelegation`; `delegation-user-check.ts`: `checkDelegationUser`                                  |
| P8  | The job branch, a scheduled run's `job`-channel token                                                                                                                 | App's job for a member                           | `api-handler.ts`: `admitDelegation`                                                                                     |
| P9  | The dispatcher's start of each scheduled run                                                                                                                          | App's job for a member                           | `dispatcher.ts`: the person check before `invokeForJob`, which calls `stopEnrollment` on a refusal                      |
| P10 | The mobile branch, on Drive's channel with the attested app's grants and on the attested app's own channel                                                            | Member's phone app                               | `api-handler.ts`: `handleEvent`, the `mobileKeyId` branch                                                               |
| P11 | Mobile key registration, `POST /apps/starkeep-drive/mobile/keys`                                                                                                      | Member's phone app                               | `api-handler.ts`: the `MOBILE_KEYS_ROUTE` block; `mobile-keys.ts`: `registerMobileKey`                                  |
| P12 | The browser offline-copy branch, on Drive's channel with the key's app's grants and on the app's own channel                                                          | Member's browser copy                            | `api-handler.ts`: `admitBrowserKey`                                                                                     |
| P13 | The device branch, a signed-in computer acting as Drive or as any cloud-installed app                                                                                 | Member's computer                                | `api-handler.ts`: `handleEvent`, the `signedInDevice` branch                                                            |
| P14 | The consent page and its approval, `GET /connect`, `POST /connect/approve`, `GET /connect/callback`                                                                   | Member creating a token                          | `connect-routes.ts`: `consentPage`, `approve`, `callback`; `delegation-store.ts`: `loadConnectableApps`                 |
| P15 | OAuth for MCP clients: `GET /connect/authorize`, its callback, `POST /connect/authorize/approve`, `POST /connect/token` (code and refresh)                            | Member approving a client; the client refreshing | `oauth-authorize.ts`: `authorize`, `oauthCallback`, `approveAuthorization`; `oauth-token.ts`: `exchangeCode`, `refresh` |
| P16 | The connections page, `GET /connections`, with its jobs section                                                                                                       | Member                                           | `connect-routes.ts`: `connectionsPage`; `job-consent.ts`: `jobsSection`                                                 |
| P17 | The job consent page, `GET /connect/job`, `POST /connect/job/approve` and the callback                                                                                | Member turning a job on                          | `job-consent.ts`: `jobConsentPage`, `approveJob`, `jobCallback`                                                         |
| P18 | A public link's items and direct file, `GET /public-shares/<token>/*`                                                                                                 | Visitor, on the member's behalf                  | `api-handler.ts`: `handlePublicShareItems`, `handlePublicShareFile`; `public-shares.ts`                                 |

Three paths need no new check, and the decision log records why:

- The delegated authorizer (`delegated-authorizer.ts`) checks the token's signature only. The broker refuses the request at P7, as it refuses a revoked token today.
- The OAuth metadata routes (`oauth-metadata.ts`) answer anonymous callers and name no person.
- The local data server's computer sign-in (`apps/local-data-server/server.ts`, the `DATA_GROUP` check in the sign-in route) binds a library, not an app.

## Requirements

Scenario IDs follow each requirement where a scenario states the behaviour. The scenarios live in the staging file `scenarios.md` in this folder.

### The record

- R1. The cloud keeps, for each account, either "all apps" or a list of app IDs. "All apps" covers every app installed later. The record keys on the account's Cognito `sub`. (ACCESS-260, ACCESS-261, APP-LIFE-320, APP-LIFE-321)
- R2. An account with no stored choice may use all apps (F95). Every account of an existing deployment, and every account a cloud operator creates outside admin-web and the CLI, such as in the Cognito console, therefore keeps every app. (CLOUD-SETUP-260, CLOUD-SETUP-261, ACCESS-278)
- R3. The record lives in a table in the cloud database. Only the installer role (`<stackPrefix>_installer`) writes the table. The broker reads the table and writes it only if the plan needs a write. No per-app role reads or writes the table, and no grant to `PUBLIC` covers it.
- R4. The table arrives through a ledger migration in `packages/admin-installer/src/dsql-migrations/` with its catalog entry. The requirements hold whichever release carries the migration (assumption A1).
- R5. The apps a cloud operator can choose are the apps installed in the cloud: web apps and mobile-only registrations. Drive and the cloud data server never appear. (ACCESS-260, APP-LIFE-322)
- R6. Uninstalling an app keeps every account's choice of the app when the uninstall keeps the app's data, and deletes it when the uninstall deletes the app's data (F94). (APP-LIFE-323, APP-LIFE-324)
- R7. Removing an account from the data group keeps the account's choice, so adding the account back restores the same apps. No product path deletes an account or its cloud library today (plan.md, problem 6); the feature that adds account deletion deletes the account's choice with it. A choice of an account deleted in the AWS console stays unused, because Cognito never reuses a `sub`.

### Setting an account's apps

- R8. Admin-web's Cloud Users section shows each account's choice on its row and lets a cloud operator change it. The add form takes the choice for a new account, with "All apps" preselected (F93). A save replaces the choice among the installed cloud apps and keeps the account's choice of an app that is not installed, such as one uninstalled with its data kept (plan.md, problem 5); the last save wins. (ACCESS-260, ACCESS-261, ACCESS-262, ACCESS-263, APP-LIFE-325)
- R9. `starkeep user` shows and sets an account's choice, and `starkeep user add` takes one (slice 2). A command that names an app that is not installed in the cloud changes nothing and exits with status 2. (ACCESS-276, ACCESS-277)

Admin-web copy, by the coordinator's UI copy rules:

| Place                                                      | Copy                                                                 |
| ---------------------------------------------------------- | -------------------------------------------------------------------- |
| Row summary                                                | "All apps", "1 app", "<n> apps" or "No apps"                         |
| Row button                                                 | "Edit apps"                                                          |
| Dialog title                                               | "Apps for <email>"                                                   |
| First checkbox                                             | "All apps"                                                           |
| One checkbox per installed cloud app                       | the app's name from the registry, sorted by name                     |
| Dialog buttons                                             | "Save" and "Cancel"                                                  |
| Dialog with no cloud apps installed and "All apps" cleared | "No cloud apps"                                                      |
| Add form control                                           | "Apps", showing "All apps" or "<n> apps", opening the same checklist |
| Success                                                    | "Updated <email>." (the section's existing message)                  |
| Failure                                                    | "Could not save apps."                                               |

CLI copy: `starkeep user apps <email>` prints "all" or the app IDs, one per line. `starkeep user apps <email> --all` and `starkeep user apps <email> --only <id>,<id>` set the choice and print "Updated <email>." `starkeep user add <email> --apps <id>,<id>` sets the list at creation. `starkeep user list` gains an APPS column with "all" or the number of apps. An unknown app prints "No app called <id> is installed in the cloud."

### Every path refuses an app the account may not use

The refusal page and message copy for a member is "This account cannot use <app name> on this cloud." The broker's refusal is a 403 with the error code `APP_NOT_ALLOWED`, distinct from the data group's refusal, so an app and a device can tell the two apart (decision "refusal code").

- R10. P1: Sign-in to an app the account may not use ends on the platform's page with the refusal sentence, sets no session cookie for the app, and revokes the sign-in's refresh token. `GET /auth/start` cannot know the person before the managed login page, so the check runs at the callback, before any cookie or handoff row exists, on the main host and on an app's own address. (ACCESS-264)
- R11. P2: The app's pages and cookie-authenticated routes refuse a session whose account may not use the app. The check binds to the app the request names, not to the cookie's mount. A member whose access ended sees the refusal sentence at the next page load, within fifteen minutes. (ACCESS-265) The gateway refuses every other request of such a session. A page load reaches the app's function with the gateway's refusal flag, and the app client answers it with the refusal page; an app built on an older app client serves its page, whose data requests the gateway and the data server refuse (F96).
- R12. P3 to P6: The HMAC branch refuses a member who may not use the calling app, on every route, before any read or write. (ACCESS-266)
- R13. P7: The delegated branch refuses a token whose account may not use the token's app. The delegation row stays and works again when the cloud operator restores the app (F91). (ACCESS-272)
- R14. P8 and P9: The job branch refuses a run's request, and the dispatcher stops the enrollment with a new reason before it invokes the app's function. The connections page shows "Your account cannot use <app name> on this cloud, so the job cannot run." with "Turn it on again" (F91). (APP-DATA-180)
- R15. P10 and P11: The mobile branch refuses a phone app whose attested app the account may not use, on Drive's channel and on the app's own channel, and key registration refuses such an app. (ACCESS-268)
- R16. P12: The browser branch refuses an offline copy whose key's app the account may not use, on both channels. (ACCESS-269)
- R17. P13: The device branch refuses a computer on the channel of an app the account may not use. Drive's channel follows the library, not the account's apps: a computer keeps syncing the member's whole library (F90). (ACCESS-267, ACCESS-279)
- R18. P14: The consent page lists only the apps the account may use. The member therefore signs in before choosing an app, and the approval and its callback refuse an app outside the list. (ACCESS-270)
- R19. P15: The OAuth consent page refuses an app the account may not use with the refusal sentence and revokes the sign-in's refresh token. The token endpoint refuses a code exchange and a refresh for such an app with `invalid_grant`, and keeps the delegation (F91). (ACCESS-271)
- R20. P16: The connections page keeps listing the member's tokens and jobs of an app the account may no longer use, with the status "No access" for each token, so the member can still revoke them (F91). "Connect another program" offers only the apps the account may use. (ACCESS-272, APP-DATA-180)
- R21. P17: The job consent page refuses, after sign-in, a job of an app the account may not use, with the refusal sentence, and revokes the sign-in's refresh token. (APP-DATA-181)
- R22. P18: A public link created in an app the owner's account may no longer use answers as a link that no longer exists, and answers again when the cloud operator restores the app (F92). (SHARED-240)
- R23. A refusal never deletes a device's, a phone's or a browser copy's waiting changes. They stay waiting and sync once the cloud operator restores the app. (ACCESS-267, ACCESS-268, ACCESS-269)
- R24. A failed read of the record never admits a request for member data. A data branch or a platform page answers 503 with the code `ACCOUNT_APPS_UNAVAILABLE`; the session authorizer passes the request to the app, because the gateway would keep any failure for five minutes, and the data server's own check still answers every data request (plan.md, section D4).

### Timing

- R25. A narrowed choice stops every path within fifteen minutes of the save, on every container of the broker and in every gateway authorizer cache. (ACCESS-265, ACCESS-267, ACCESS-272)
- R26. A widened choice opens every path within fifteen minutes of the save, with no new sign-in on a computer or a phone. A browser member signs in again only when the member's own session ended. (ACCESS-261, ACCESS-267)

### Docs

- R27. `docs/data-roles-and-permissions.md`, sections "Accounts and groups" and each branch's section under "How data access actually flows at runtime", state the account check, and the doc names the new table's grants beside the other platform tables.

## Assumptions

The planner confirmed A1 to A6 by a source reading or a probe; plan.md, section "Assumptions", gives each one's evidence. A4's read time stays for tier 3, and A7 stays with starkeep-apps.

- A1. STA-295 PR A's ledger (core #282, on main) can carry an additive migration that creates the table, in release 2 beside PR C or in a later release. The table's schema follows PR C's layout, which moves the platform tables into the `platform` schema. The planner settles the placement after PR C's plan.
- A2. The broker's platform connection runs as Drive's per-app Postgres role on an untagged session (`platformClient` in `api-handler.ts`), so a grant to Drive's role gives the broker its read. The planner confirms that no app compute, computer or phone can issue its own SQL as Drive's role, or picks another grant.
- A3. The installer role that `forgetBrowserKeys` uses (`packages/operator/src/browser-keys.ts`) can receive `SELECT, INSERT, UPDATE, DELETE` on the new table through the migration.
- A4. The session authorizer can learn the request's app and read the record within its timeout, and adding the route to its identity sources keeps the gateway's cache (300 seconds, `packages/admin-installer/src/builtin-programs/cloud-data-server-program.ts`) per app.
- A5. A warm broker container lives longer than fifteen minutes, so each cache of the record needs a time limit of its own.
- A6. The local data server's sync supervisor (`apps/local-data-server/sync-supervisor.ts`) keeps every other channel syncing when one app's channel gets a 403, and keeps the app's waiting changes.
- A7. Photos mobile and the example app show their own message for a sync that the cloud refuses with `APP_NOT_ALLOWED`. A change in starkeep-apps may follow, with apps question IDs Q106 to Q110 when one arises.

## Corner conditions

The project profile names no `<system constraints>` document, and the repository holds none, so no corner-condition list exists to sweep. The profile's two design rules apply as invariants: the table lives in the cloud database, which every teardown removes with the cluster, and the feature adds no resource outside Pulumi state. The conditions below come from the feature itself.

- A change arrives while requests are in flight or cached: R25 and R26.
- Two cloud operators save one account's apps at once: the last save wins (R8).
- An app is uninstalled while a cloud operator's dialog names it: the save refuses an app that is not installed and changes nothing, and the dialog reloads (R9 for the CLI; decision "save of an uninstalled app").
- The database is unreachable during a check: R24.
- An account is deleted, or leaves the data group: R7.
- A save meets an app uninstalled with its data kept: R8.
- An app is installed or uninstalled: R1 and R6.
- A browser's offline copy, a phone or a computer holds waiting changes when access ends: R23.
- An app moved to its own address within the 30-day drain window: the browser branch's check applies to the drain requests as to every exchange (R16), and R23 keeps the changes.
- A newer admin-web or CLI meets a cloud without the table: exclusion, because the ledger's required versions (STA-295 PR A) refuse the mismatch with the update message.
- An older admin-web or CLI meets a newer cloud: exclusion, because the older tool shows no choice and changes none, and every account keeps its stored choice.
- A cloud operator narrows the operator's own account: allowed, because admin-web and the CLI are no apps.

## Slices

No part of the enforcement ships alone. A record without the checks would show a cloud operator a limit that nothing enforces, and the checks without a way to set the record change nothing a person can test.

- Slice 1: the table and its migration, the broker checks on P1 to P18, the dispatcher's stop reason, the uninstall and account-deletion cleanup, admin-web's Cloud Users section and the docs (R1 to R8, R10 to R27).
- Slice 2: the `starkeep user` commands (R9). Slice 2 may ride in slice 1's PR or follow it.

Step 4 starts after STA-295 PR D merges (state.md, "Blocked by").

## Owner questions

`owner-questions.md` in this folder holds each question in full.

- F90. Should a computer keep syncing the member's whole library through Drive's channel whatever the account's apps? Provisional. Recommendation: yes.
- F91. What happens to a member's outside-client tokens and scheduled jobs for an app the member loses? Provisional. Recommendation: both stop, stay listed with "No access", and tokens work again on restore.
- F92. Should a member's public links from an app the member loses stop answering? Provisional. Recommendation: yes, until the app is restored.
- F93. What apps should a new account start with? Merge-safe. Recommendation: the add form offers the choice, with "All apps" preselected.
- F94. What happens to accounts' choices of an app at uninstall? Merge-safe. Recommendation: they follow the app's data, kept or deleted.
- F95. May an account with no stored choice use every app? Provisional. Recommendation: yes, so existing accounts and accounts made outside admin-web keep working without a copy of Cognito's member list.
- F96 (step 3). What does a member see on reloading an app lost mid-session? Provisional. Recommendation: the gateway's flag and the app client's refusal page.
- A90 (step 3). Do an account's apps live in two new platform tables? Provisional. Recommendation: yes, `platform.accounts` and `platform.app_entitlements`.
