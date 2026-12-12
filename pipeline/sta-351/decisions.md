# STA-351 decisions

### STA-351 · step 1 · 2026-12-11 13:31 — paths beyond the ticket's list

- Question: Which paths beyond the ticket's list (sign-in start, HMAC, delegated, job, mobile, device, consent pages) get the account check?
- Alternatives: the ticket's list only; every path that reaches an app for a person, which adds the session authorizer (P2), the browser offline-copy branch (P12), mobile key registration (P11), the dispatcher (P9) and public links (P18, under F92).
- Choice: Every path, because the ticket's goal is "every way a person reaches an app", and the session authorizer and the browser branch admit a member today without any group check of their own. Requirements, section "Every way a person reaches an app", lists all eighteen.
- Cost to reverse: low, dropping a check removes code and one scenario each.
- Tags: security, scope

### STA-351 · step 1 · 2026-12-11 13:31 — paths that need no new check

- Question: Do the delegated authorizer, the OAuth metadata routes and the computer's sign-in need the account check?
- Alternatives: check each of them; leave them as they are.
- Choice: Leave them. The delegated authorizer checks only the token's signature, and the broker refuses at the delegated branch, as it refuses a revoked token today (residual risk "App code runs on a revoked token"). The metadata routes name no person. The computer's sign-in binds a library, and Drive's channel follows the library (F90).
- Cost to reverse: low, each check is one more call to the same lookup.
- Tags: security

### STA-351 · step 1 · 2026-12-11 13:31 — where the sign-in refuses

- Question: Where does a browser sign-in refuse an app the account may not use, given that `GET /auth/start` runs before the person is known?
- Alternatives: at `/auth/start`, which would need the person first and so a second sign-in; at the callback, before any cookie or handoff row exists.
- Choice: At the callback on the main host and at the own-address handoff, with the refresh token revoked, because the person is known only there and no session exists yet.
- Cost to reverse: low.
- Tags: auth, ui

### STA-351 · step 1 · 2026-12-11 13:31 — the consent page signs in first

- Question: How does the consent page (`GET /connect`) list only the apps the account may use, when it shows its app list before sign-in today?
- Alternatives: sign in first, then show the form with the account's apps; keep the form first and refuse an unlisted app after sign-in.
- Choice: Sign in first, because the ticket asks for a list of the account's apps only, and the OAuth flow already signs in before its consent page. The plan decides how the sign-in's refresh token waits for the form, for example in a `delegation.authorizations`-style row.
- Cost to reverse: medium, the form and the callback change order.
- Tags: auth, ui

### STA-351 · step 1 · 2026-12-11 13:31 — refusal copy and code

- Question: What does a person see, and what does an app receive, for an app the account may not use?
- Alternatives: "This account cannot use <app> on this cloud." with error code `APP_NOT_ALLOWED`; reuse "This account has no data library on this cloud" and its code.
- Choice: The new sentence and code, because the two refusals need different fixes from the cloud operator, and the sentence follows the existing sign-in copy ("No app called notes is installed on this cloud."). The OAuth consent page shows the sentence rather than redirecting the error to the client, because the member, not the client, needs to learn why.
- Cost to reverse: low before release; the code becomes part of the app contract once released.
- Tags: ui, protocol

### STA-351 · step 1 · 2026-12-11 13:31 — admin-web and CLI copy

- Question: How does the Cloud Users section show and change an account's apps, and what are the CLI's names?
- Alternatives: a summary on the row ("All apps", "<n> apps", "No apps") with an "Edit apps" dialog of checkboxes; a checkbox per app inline on every row; for the CLI, `starkeep user apps <email> [--all | --only <ids>]` with `--apps` on `add` and an APPS column, or a separate `starkeep entitlements` command.
- Choice: The row summary with the dialog, because rows already hold five controls and a deployment may hold many apps. The CLI gets `starkeep user apps`, because `starkeep user` mirrors the Cloud Users section (users-and-access.md, "Managing accounts from the terminal"). The dialog lists apps by registry name, sorted by name. Requirements, section "Setting an account's apps", holds the full copy.
- Cost to reverse: low.
- Tags: ui, cli

### STA-351 · step 1 · 2026-12-11 13:31 — which apps the choice lists

- Question: Which apps appear in an account's choice?
- Alternatives: every app installed in the cloud, web apps and mobile-only registrations, without Drive and the cloud data server; web apps only.
- Choice: Every installed cloud app except Drive and the cloud data server, because a phone reaches a mobile-only app through the mobile branch, so the limit must cover it; Drive follows the library (F90), and the cloud data server serves no person.
- Cost to reverse: low.
- Tags: ui, scope

### STA-351 · step 1 · 2026-12-11 13:31 — account changes and saves

- Question: What happens to an account's choice when the account leaves the data group, when it is deleted, when a save names an uninstalled app, and when a cloud operator limits the operator's own account?
- Alternatives: keep or delete on leaving the group; refuse or drop an uninstalled app on save; exempt cloud operators or not.
- Choice: Leaving the data group keeps the choice, so a return restores it; deleting the cloud library deletes it. A save that names an uninstalled app changes nothing and the dialog reloads, because a silent drop would save a choice the cloud operator never saw. Cloud operators get no exemption, because admin-web and the CLI are no apps, so no lockout follows. Two saves at once: the last wins.
- Cost to reverse: low.
- Tags: data, ui

### STA-351 · step 1 · 2026-12-11 13:31 — columns for later features

- Question: Does the table carry the `role` and `source` columns that the ticket's agent notes sketch for Features 3 and 5?
- Alternatives: add them now, unused; leave them to the features that read them, through additive ledger migrations.
- Choice: Leave the column list to the planner, with the recommendation to add no column this feature does not read, because the project's CLAUDE.md forbids building for expected future needs, and an additive `addColumn` migration costs little later. The requirements fix only the key (the `sub`) and the "all apps" meaning.
- Cost to reverse: low, an additive migration.
- Tags: data

### STA-351 · step 1 · 2026-12-11 13:31 — no system constraints document

- Question: Which corner conditions does the feature sweep, when the profile names no `<system constraints>` document and the repository holds none?
- Alternatives: sweep conditions drawn from the feature; stop and ask for a seeding investigation.
- Choice: Sweep the feature's own conditions and apply the profile's two design rules as invariants, by section "System constraints and invariants" of the `development-process` skill (rules of `<design rules>` count as invariants until migrated). Requirements, section "Corner conditions", lists them.
- Cost to reverse: low.
- Tags: process

### STA-351 · step 2 · 2026-12-11 13:31 — scenario homes

- Question: Which files own the feature's scenarios, given the reserved ranges ACCESS, APP-LIFE, CLOUD-SETUP and CLI?
- Alternatives: put each scenario in its owning file, which would need APP-DATA IDs for jobs and SHARED IDs for public links; put the job and public-link scenarios in users-and-access.md with a note.
- Choice: users-and-access.md for the job and public-link scenarios (ACCESS-273 to ACCESS-275), each with a note naming the owning file, because STA-351 reserved no APP-DATA or SHARED IDs and the behaviour is an access rule. The CLI scenarios go to users-and-access.md too, which owns `starkeep user`, so CLI-070 to CLI-079 stay unused. The coordinator may reserve APP-DATA and SHARED IDs and move the three before the scenarios leave staging.
- Cost to reverse: low while the scenarios sit in staging.
- Tags: process, scenarios

### STA-351 · step 2 · 2026-12-11 13:31 — checker on the staging file

- Question: How is the staging file checked, when the repository's checker reads a folder at standard version 1?
- Alternatives: skip the check; build a temporary version-3 folder from the staging file and run the skill's checker on it.
- Choice: The temporary folder, under the agent's scratch folder, with the skill's checker (amkoller/skills 37f053b) and `--questions --feature-questions pipeline`. It printed "29 scenarios in 3 files; 0 errors." Without `--feature-questions` it reports the eight unclear scenarios, which shows that F90 to F95 resolve from this folder.
- Cost to reverse: none.
- Tags: process, scenarios

### STA-351 · step 3 · 2026-12-11 14:03 — which release carries the feature

- Question: Does STA-351 ride in release 2 or a later release?
- Alternatives: release 2, beside PR C and PR D; the first release after release 2.
- Choice: The first release after release 2, because release 2's window should hold only its breaking upgrade. The migration is additive, so it can also ride in release 2 unchanged if it merges before the owner releases; the owner picks the release (plan.md, section "Release and upgrade path").
- Cost to reverse: low, the release choice changes no code.
- Tags: release, data

### STA-351 · step 3 · 2026-12-11 14:03 — role names in a migration's grants

- Question: How does `0004_account_apps` grant the installer role and Drive's role, whose names depend on the stack prefix, when the cloud runner's `grant` step runs fixed SQL?
- Alternatives: grant `SELECT` to `PUBLIC`, as other platform tables do; a new step kind per role; `{installer}` and `{drive}` placeholders in `grant` steps, with a `{drive}` grant skipped while Drive's role does not exist, and Drive's DDL granting the same read.
- Choice: The placeholders, because `PUBLIC` breaks R3, and a step kind per role adds a kind to both runners for one substitution (plan.md, section D2).
- Cost to reverse: low before release; the placeholders become part of released migration files afterwards.
- Tags: data, security

### STA-351 · step 3 · 2026-12-11 14:03 — how long the broker caches an account's apps

- Question: How long does a broker container keep an account's apps?
- Alternatives: no cache; 300 seconds, as the gateway's authorizer cache; 120 seconds.
- Choice: 120 seconds, because it bounds a narrowed choice at about seven minutes with the gateway's cache, inside R25's fifteen, at one read per container and account per two minutes. No cache lengthens every request against the Lambda concurrency cap. Failures are never cached.
- Cost to reverse: low, one constant.
- Tags: performance, security

### STA-351 · step 3 · 2026-12-11 14:03 — the session authorizer on a failed read

- Question: What does the session authorizer do when it cannot read the account's apps?
- Alternatives: refuse, which the gateway caches for 300 seconds; allow, which breaks R24; fail, so the gateway answers 500 and caches nothing.
- Choice: Fail, because a refusal after one throttled read would lock a member out for five minutes, and the 503 policy treats such a failure as a robustness defect. Assumption A8 and contingency K3 cover the caching behaviour, which step S0 probes. R24 is amended. Superseded by the step 4 entry "the session authorizer passes a request on a failed read".
- Cost to reverse: low.
- Tags: security, robustness

### STA-351 · step 3 · 2026-12-11 14:03 — the consent page's sign-in before the form

- Question: How does the consent page sign the member in before listing the account's apps, while each delegation keeps its own refresh token?
- Alternatives: one sign-in that parks its refresh token in a `delegation.authorizations`-style row while the form waits; the connections page's existing short sign-in first, then today's per-delegation sign-in at the approval, which managed login completes without a password.
- Choice: Two sign-ins, because they add no stored state and keep one refresh token per delegation, as `connect-routes.ts` requires (plan.md, section D7).
- Cost to reverse: medium, the flow changes order again.
- Tags: auth, ui

### STA-351 · step 3 · 2026-12-11 14:03 — no SQLite table and no unread columns

- Question: Does the feature add a local table, and does `platform.accounts` carry a time or a source column?
- Alternatives: a `platform_` SQLite table through local `0003_*`, and `updated_at`; neither.
- Choice: Neither, because a computer has no limit (non-goal), and no code reads a time or a source; the repository's CLAUDE.md forbids building for expected needs. A later feature adds a column through an additive migration.
- Cost to reverse: low.
- Tags: data

### STA-351 · step 3 · 2026-12-11 14:03 — "All apps" in the add form writes nothing

- Question: Does creating an account with "All apps" store a row?
- Alternatives: store `all_apps` true; store nothing, since a missing row means all apps (F95).
- Choice: Store nothing, because the two states mean the same, and the default add then has no extra write that can fail after Cognito created the account. A list at creation writes its rows, and a failed write leaves the account on all apps with the message "The account is created, but saving its apps failed."
- Cost to reverse: low.
- Tags: data, ui

### STA-351 · step 3 · 2026-12-11 14:03 — the moved scenarios

- Question: Do the job and public-link scenarios stay in users-and-access.md now that the coordinator reserved APP-DATA-180…189 and SHARED-240…249?
- Alternatives: keep ACCESS-273 to ACCESS-275; move them to their owning files.
- Choice: Move them while they are staged: ACCESS-273 becomes APP-DATA-180, ACCESS-274 becomes APP-DATA-181, ACCESS-275 becomes SHARED-240, as step 2's decision "scenario homes" foresaw. Requirements and owner questions name the new IDs; ACCESS-273 to ACCESS-275 stay unused.
- Cost to reverse: low while staged.
- Tags: process, scenarios

### STA-351 · step 3 · 2026-12-11 14:03 — no system constraints entries

- Question: Where do the confirmed assumptions go, when the step's rule adds them to the `<system constraints>` document and the repository holds none?
- Alternatives: start the document in this commit; record the evidence in plan.md, section "Assumptions".
- Choice: The plan, because starting the document needs the seeding investigation of section "System constraints and invariants" of `development-process`, which this feature does not own. The seeding investigation can lift A1 to A6 from the plan.
- Cost to reverse: low.
- Tags: process

### STA-351 · step 4 · 2026-12-11 18:22 — the session authorizer passes a request on a failed read

- Question: What does the session authorizer do when it cannot read the account's apps, now that step S0's probe showed that the gateway caches a throw and a timeout for 300 seconds?
- Alternatives: throw or refuse, which lock the member out of the app for five minutes after one failed read; allow with `appAccess: "unknown"` and a 503 page from app-client (contingency K3 as written), which the gateway's cached context also keeps for five minutes; set the authorizer's cache to 0, which costs one authorizer run per request against the limit of 10 concurrent runs; pass the request with today's context and leave the decision to the broker.
- Choice: Pass the request and log the error, with a time limit on the read one second under the authorizer's timeout. The broker checks every data request itself and never caches a failed read, so no member data passes. A refused account can open an app's pages without data for up to 300 seconds after a failed read, which F96's option 1 already accepts for an older app client. R24 is amended: a failed read never admits a request for member data. This entry replaces step 3's entry "the session authorizer on a failed read".
- Cost to reverse: low, one branch of the authorizer.
- Tags: security, robustness

### STA-351 · step 4 · 2026-12-12 07:35 — the branch stacks on PR D

- Question: Does the code wait until STA-295 PR D (#288) merges?
- Alternatives: wait; stack the branch on PR D's branch and move it to main later.
- Choice: Stack it. PR D is final at 4849557b and waits for owner answers alone, and PR C (#286) is below it. The branch was rebased with `git rebase --onto origin/feat/sta-295-release-2-app-data abc29f21`. Once #288 is on main, `git rebase --onto origin/main 4849557b` moves it. If #288 changes before it merges, `git rebase --onto origin/feat/sta-295-release-2-app-data 4849557b` follows it.
- Cost to reverse: low, one rebase.
- Tags: process, release

### STA-351 · step 4 · 2026-12-12 07:35 — where the plan and PR D's code differ

- Question: Which statements of the plan does the code of PR C and PR D change?
- Alternatives: follow the plan's text; follow the code and correct the plan.
- Choice: Follow the code.
  - The table names live in `CLOUD_TABLES` of `packages/protocol-primitives/src/storage/stored-names.ts`, not in `packages/storage-adapter`.
  - `platformRefusal` in `platform-state.ts` already answers 503 on every route while the database lacks a migration of the build. A cloud without `0004_account_apps` therefore refuses as release 2 does, and the new lookup never runs there. When the platform's state itself cannot be read, the lookup meets the missing table and answers 503, never "no access".
  - The `gatherAppTables` step moves only tables whose name holds `$_` out of `platform`, so it never takes the two new tables.
- Cost to reverse: none, the plan follows the code.
- Tags: process, data

### STA-351 · step 4 · 2026-12-12 07:36 — Drive's role comes from the installer's

- Question: How does the cloud runner learn the name of Drive's database role for a `{drive}` grant?
- Alternatives: a new required `RunnerInput.drive`, as section D2 of the plan said; the installer role's name, whose prefix `appRolePrefix` of PR D already turns into every app's role.
- Choice: The installer role's name, so the runner keeps one input for the stack's roles and no caller can pass a wrong one. A wrong name would look like an absent role, the runner would skip the grant, and the broker could then read no account's apps. A test compares the result with `installerPgUser` and `appPgRole`, which the installs use.
- Choice: Only a `{drive}` grant is skipped while the role is absent. A missing installer role fails the migration, and a placeholder that the runner does not know is refused before any change.
- Cost to reverse: low, one function.
- Tags: data, security

### STA-351 · step 4 · 2026-12-12 07:49 — the grants on the choices

- Question: How does each new grant fit `docs/data-roles-and-permissions.md`?
- Alternatives: `SELECT` to `PUBLIC`, as the registry, the ledger and the maintenance flag have; explicit grants to the two roles that need them.
- Choice: Explicit grants, one table at a time.
  - The installer's role gets `SELECT, INSERT, UPDATE, DELETE` on both tables. The document gives that role the same four rights on `platform.maintenance`, because admin-web and the CLI reach the database as the installer with the admin session.
  - Drive's role gets `SELECT` on both tables. The cloud data server reads them on `platformClient`, which is Drive's role with no user tag, and the document names that identity for tables outside the user cut.
  - `PUBLIC` and the apps' roles get nothing. The document keeps platform tables world-readable when their rows describe the layout or an app's public schema. A choice describes one person, so the two tables depart from that default.
  - No code path writes the tables as Drive, so a fault in the broker cannot widen an account's apps.
  - Drive's install repeats its two grants, because a new cloud creates the tables before Drive's role exists. The install skips a table that the cloud lacks, and the migration then finds the role and grants.
- Evidence: `packages/admin-installer/__tests__/integration/cloud-account-apps.test.ts` and `cloud-app-data.test.ts` run every right and every refusal with the real roles on PGlite.
- Cost to reverse: low before a release, one additive migration after it.
- Tags: security, data

### STA-351 · step 4 · 2026-12-12 07:50 — one read per answer, and its failures

- Question: How does the broker read an account's apps, and what does each failure become?
- Alternatives: two reads, one per table, as section D3 of the plan said; one statement that joins both tables.
- Choice: One statement. An operator's save can land between two reads, and the broker would then see a limited account with no list, which means "No apps".
  - A DSQL conflict (40001) retries at once through `withOccRetry`, the retry that every other broker read uses.
  - Every other failure answers 503 with `ACCOUNT_APPS_UNAVAILABLE`: a refused connection, a throttled role assumption, a missing table, a missing grant, and a row without a choice. The container keeps no failure, so the next request asks again.
  - The 120 seconds count from before the read, so a slow read never keeps an answer longer.
  - The broker opens its platform connection only when the container holds no fresh answer.
  - The cloud data server's own ID gets no exemption, which section D3 named. No request signs with that ID, because the server has no app credentials.
- Cost to reverse: low, one module.
- Tags: data, behaviour

### STA-351 · step 4 · 2026-12-12 07:54 — which check covers each path of S6

- Question: Where does each path to an app's data meet the account's apps, and which app does the path name?
- Alternatives: one check after all branches; one check in each branch, right after the branch's data group check.
- Choice: One check in each branch, as section D6 of the plan says, because each branch names its app from a different credential.
  - P3 to P6, an app's server: the app whose signature the request carries. The vault, the job routes, the registration of a browser key and the public links follow in the same branch, so the one check covers them.
  - P10, a phone: the app that attested the key, on Drive's channel and on the app's own.
  - P11, a phone's key registration: the attested app. Only `registerMobileKey` learns that app, so the registration asks through a new dependency before it stores the key. A check before the attestation could name no app.
  - P12, a browser's offline copy: the key's app, on both channels. The check runs after the signature, so a caller without the key learns nothing, and before the key's idle clock moves.
  - P13, a signed-in computer: the channel's app. Drive's channel is never checked (F90).
  - The app's health check names no member and reads no member's data, so no check applies.
- The steps S7 to S11 cover P1, P2, P7 to P9 and P14 to P18. Until S7 lands, a delegation or a job of a refused app still runs.
- A signed file link that an app fetched before the removal opens until the link expires, up to six hours for a display size. R25 does not mention such links, and owner question F97 asks about them. The code keeps them as they are.
- Cost to reverse: low, one call per branch.
- Tags: security, behaviour

### STA-351 · step 4 · 2026-12-12 08:12 — when a refusal ends a job

- Question: When may the check of an account's apps stop a scheduled job, which starts again only when the member turns it on?
- Alternatives: stop the job on the answer that the container remembers for 120 seconds; read the choice again before a stop; keep the job on and skip each run while the app is gone.
- Choice: Read the choice again before a stop. A remembered refusal can be up to two minutes older than the operator's decision to give the app back, and a stop on it would cost the member a visit to the connections page for nothing. `mayUseApp` takes `confirmRefusal` for a caller whose refusal ends something.
  - A failed read defers the run, as a throttle does, and the job stays due for the next tick.
  - The job branch answers 403 to a run that is under way and stops nothing. The dispatcher stops the job at its next time.
  - Skipping each run without a stop would bring the job back on its own, against the recommendation of F91. One change in `dispatcher.ts` turns the stop into a skip.
- What returns when the operator gives the app back (F91, built as recommended): a pasted token works again on its own; a stopped job waits for "Turn it on again".
- Cost to reverse: low.
- Tags: behaviour, robustness

### STA-351 · step 4 · 2026-12-12 08:16 — the way on from a refused sign-in

- Question: Where does the platform's refusal page at sign-in send the member?
- Alternatives: "Back" to the app, as the other sign-in pages have; "Sign out"; no link.
- Choice: "Sign out". The managed login session is still open after the refusal, so the app's own page would sign the same account in again without a question and end on the refusal again. The sign-out ends the managed login session and returns to the app, where another account can sign in.
  - A failed check is no refusal. Its page answers 503 and links "Back" to the app, where the next sign-in asks again.
  - Both pages end the sign-in's refresh token at Cognito, because no browser holds the token.
- Cost to reverse: low.
- Tags: auth, ui

### STA-351 · step 4 · 2026-12-12 08:24 — what the session authorizer passes on

- Question: What does the authorizer hand to the app client for a page load of a refused app?
- Alternatives: the flag `appAccess: "refused"` and the app's name, as the plan wrote; the finished sentence.
- Choice: The finished sentence, in the one context field `appRefusal`. The app client ships on its own schedule and its Lambda entry imports no package, so a second copy of the sentence there could drift from `protocol-primitives`.
  - The authorizer connects to the database through `app-database.ts`, which now holds the broker's role sessions and database client. The code moved out of `api-handler.ts` without a change, because an import of `api-handler.ts` would put the whole broker into the authorizer's start.
  - The authorizer needs `STACK_PREFIX` beside `AURORA_ENDPOINT`, to name Drive's role. The plan named only `AURORA_ENDPOINT`.
  - An app's start page and a page that the offline worker answers meet no session check, so the sentence never shows there. Owner question F98 covers the gap.
- What a member without a limit pays: one indexed read when the container holds no answer younger than two minutes, and nothing on a request that the gateway answers from its own cache.
- How long a removal takes: up to 120 seconds in the authorizer and 300 seconds in the gateway, seven minutes in all, against the fifteen of R25. A restore takes as long.
- Cost to reverse: low.
- Tags: security, auth, ui

### STA-351 · step 4 · 2026-12-12 08:50 — the consent pages for an account with fewer apps

- Question: What do the consent pages show an account that may not use the app in question, and which refusals end something?
- Alternatives for a link such as `/connect?app=planner` from an account without Planner: the form with the other apps; the sentence.
- Choice: The sentence. A form that quietly selects another app would give the outside program access that nobody asked for. An account that may use none of the apps on the form sees "This account cannot use any app that serves outside clients."
  - The form and the connections list share one 15-minute session. The session cookie goes out twice, once for `/connect` and once for `/connections`, so no other path receives the token.
  - The sign-in remembers only the link's app and client name, never an address, so the return always leads to the form.
  - An approval page that was open when the app went gets the sentence, and the request and its sign-in end. The check reads the choice again first.
  - The token endpoint reads the choice again before `invalid_grant`, because clients drop their tokens on that answer. A failed check answers 503 `temporarily_unavailable`, and the code or the refresh token still works at the next try.
  - A failed check answers the connections page with 503 as a whole. The list reads the same database, so a partial page would rarely appear.
- What returns when the operator gives the app back (F91, built as recommended):
  - A pasted token works again on its own.
  - An MCP client's delegation stays. The client works again on its own if it kept its refresh token, and a client that dropped the token on `invalid_grant` needs the member's approval again.
  - "No access" on the connections page returns to "Active" on its own.
  - A job needs "Turn it on again".
- Cost to reverse: low.
- Tags: security, auth, ui

### STA-351 · step 4 · 2026-12-12 09:05 — what a visitor of a refused public link learns

- Question: What does a visitor see on a public link while the owner may not use the app, and when the check fails?
- Choice: A refused link answers exactly as a link that never existed, in status, headers and body, on the items page and on the direct link. The check runs before the expiry check, so an expired link of a refused app does not answer "expired" either.
  - A failed check answers 503 with "This link is unavailable right now. Try again". The check's own message names "this account", which would tell a visitor that the link has an owner's account behind it.
  - The link's row stays. The same link opens again on its own when the operator gives the app back (F92, built as recommended). The refusal is one `if` in `openPublicShare`.
  - A page or a file address that a visitor already loaded keeps working until the address expires, up to one hour, as after the owner turns a link off. F97 covers such addresses.
- Cost to reverse: low.
- Tags: security, behaviour
