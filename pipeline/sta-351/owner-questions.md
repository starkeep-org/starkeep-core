# STA-351 owner questions

## Needs an answer

## Proceeding on a recommendation

### F90. Should a member's computer keep syncing the whole library whatever apps the member's account may use? — STA-351, Provisional

Problem: A member limited to some apps may find that the member's computer stops syncing the member's own files, or may keep syncing files that only a removed app uses.

A computer syncs the member's whole library through one built-in channel, Drive's, and each app's own rows through that app's channel. A phone app and a browser's offline copy use Drive's channel too, but each carries its own app's identity there, so the cloud can check that app. A computer's Drive channel carries no app's identity, so the choice is whether Drive itself counts as an app on the member's list.

- Option 1: Drive's channel follows the library, not the app list. A computer keeps syncing every file of the member's library, and each app's own rows sync only while the member may use the app. Drive never appears in the cloud operator's app list. The later app-only users (Feature 1) lose Drive through the library flag, not through this list.
- Option 2: Drive appears in the app list like any app. Clearing it stops the computer's library sync for the member, and keeps phone apps and browser copies syncing through their own identities.
- Recommendation: Option 1, because the library is the member's own data, and a member limited to Photos still expects the member's documents to reach the member's other computer. Option 2 lets a cloud operator stop computer sync, but a cloud operator can already do that by removing the library, and a cleared Drive box would break Photos' own sync on the computer without saying why.
- Scope: Provisional. Option 2 adds Drive to the list and one check on the device branch's Drive channel, and changes ACCESS-279 and requirement R17.

The scenario this question leaves unclear:

```gherkin
@local @cloud
Scenario: [ACCESS-279] A member who may use only Photos keeps syncing every file of the library on a computer
  # Intent: unclear F90
  # Result: no test yet
  # Note: Section: "What a computer's sign-in reaches".
  Given a member's account may use Photos only
  And the member's computer is signed in and syncs the member's library
  When the member adds a document to the library on the computer
  Then the document reaches the member's other computer
```

Answer:

### F91. What should happen to a member's outside-program tokens and scheduled jobs for an app the member's account may no longer use? — STA-351, Provisional

Problem: A member whose app a cloud operator removes still has outside programs and scheduled jobs connected to that app, and needs them to stop and to stay visible so the member can remove them.

The ticket says the connections page lists only the apps the member may use. A token or a job of a removed app would then vanish from the page while its stored sign-in stays in the cloud, and the member could no longer revoke it. Restoring the app raises the question of whether old tokens work again.

- Option 1: Tokens and jobs of the removed app stop at once on every request. The connections page keeps listing them, each token with the status "No access" and its "Revoke" button, each job with "Your account cannot use <app> on this cloud, so the job cannot run." When the cloud operator restores the app, pasted tokens work again; an MCP client signs in again, because its refresh failed meanwhile; and each job waits until the member turns it on again, as every stopped job does today.
- Option 2: Removing the app ends every token and stops every job of the app for the member for good. The connections page lists them as revoked and stopped. Restoring the app needs a new token and a new consent.
- Option 3: The connections page hides the removed app's tokens and jobs, as the ticket says. They stay stored and work again on restore.
- Recommendation: Option 1, because the member keeps sight of every program that holds access, can still revoke it, and a temporary limit does not force the member to reconnect every program. Option 2 is stricter but turns a reversible limit into lost connections. Option 3 hides live credentials from the member who granted them.
- Scope: Provisional. Option 2 adds a revoke on the first refused use and changes two scenarios. Option 3 filters the page and changes two scenarios.

The scenarios this question leaves unclear:

```gherkin
@cloud
Scenario: [ACCESS-272] A member's token for an app the member lost stops working within fifteen minutes and stays on the connections page
  # Intent: unclear F91
  # Result: no test yet
  # Note: Section: "Listing, revoking and ending a token".
  Given a member created a token for Planner on the consent page
  And a cloud operator removed Planner from the member's apps
  When the member's outside program uses the token fifteen minutes later
  Then the program receives a refusal and none of the member's Planner data
  And the connections page lists the token with the status "No access" and "Revoke"
  When the cloud operator adds Planner to the member's apps again
  Then the program reaches the member's Planner data again with the same token within fifteen minutes
```

```gherkin
@cloud
Scenario: [APP-DATA-180] A member's scheduled job of an app the member lost stops, and the connections page says why
  # Intent: unclear F91
  # Result: no test yet
  # Note: Section: a new section "Scheduled jobs and the account's apps" under "Outside clients". The scenario belongs with the job scenarios of app-data.md (APP-DATA-115); STA-351 reserved no APP-DATA IDs, so it stays here (decisions.md, "scenario homes").
  Given a member's Planner job "fetch-workouts" is on
  And a cloud operator removed Planner from the member's apps before the job's time
  When the member opens the connections page after the job's time
  Then the job's row reads "Your account cannot use Planner on this cloud, so the job cannot run." with "Turn it on again"
  And the job does not run again until the member turns it on again
```

Answer:

### F92. Should a member's public links from an app the member's account may no longer use stop answering? — STA-351, Provisional

Problem: A visitor can keep viewing a member's published album after a cloud operator removed the app that published it, and the member cannot manage the link, because every way to delete it goes through the removed app.

A public link names the app that created it, and the cloud already stops a link whose app loses the sharing capability. The visitor holds no account, so the member's app list decides alone.

- Option 1: The link answers as a link that no longer exists while the member may not use the app, and answers again when the cloud operator restores the app.
- Option 2: The link keeps answering. The cloud operator turns it off in admin-web's Public Links section, if needed.
- Recommendation: Option 1, because a limit on an app should cover what the app publishes for the member, and the member cannot reach the link to remove it. Option 2 keeps a published album visible that neither the member nor the limit can stop without a cloud operator's extra step.
- Scope: Provisional. Option 2 drops one check from the anonymous read and removes SHARED-240.

The scenario this question leaves unclear:

```gherkin
@cloud
Scenario: [SHARED-240] A visitor finds a member's public link gone while the member may not use the app that made it
  # Intent: unclear F92
  # Result: no test yet
  # Note: Section: a new section "Public links and the account's apps" under "What an app may reach". The scenario belongs with the public link scenarios of common-data.md; STA-351 reserved no SHARED IDs (decisions.md, "scenario homes").
  Given a member published a Photos album through a public link
  And a cloud operator removed Photos from the member's apps
  When a visitor opens the link fifteen minutes later
  Then the visitor sees the same page as for a link that no longer exists
  When the cloud operator adds Photos to the member's apps again
  Then the visitor sees the album again through the same link within fifteen minutes
```

Answer:

### F93. Which apps should a new account start with? — STA-351, Merge-safe

Problem: A cloud operator who invites a child may want the child limited from the first sign-in, while a cloud operator who invites an adult expects today's behaviour, where a new account uses every app.

Cognito emails the invitation as soon as the account exists, so a limit set only after creation leaves a short window with every app.

- Option 1: The add form offers an "Apps" choice with "All apps" preselected. The cloud operator narrows it before choosing "Add user".
- Option 2: Every new account starts with all apps, and the cloud operator narrows it on the row afterwards. The add form stays as it is.
- Option 3: Every new account starts with no apps, and the cloud operator picks them on the row.
- Recommendation: Option 1, because the invited person never holds more than the cloud operator meant, and the default keeps today's behaviour. Option 2 is simpler but leaves the window open. Option 3 surprises every cloud operator who expects a working account.
- Scope: Merge-safe. Each option changes one control and ACCESS-262, and no stored data.

The scenario this question leaves unclear:

```gherkin
@local @cloud
Scenario: [ACCESS-262] A cloud operator invites a person who may use only the apps chosen in the add form
  # Intent: unclear F93
  # Result: no test yet
  # Note: Section: "Choosing an account's apps". ACCESS-180 states what the invited person receives.
  Given Photos, Planner and Probe are installed in the cloud
  When the cloud operator enters an email in the Cloud Users section's add form
  Then the form's "Apps" control shows "All apps"
  When the cloud operator opens "Apps", clears "All apps", ticks Photos, and chooses "Add user"
  Then the new account's row shows "1 app"
  And the invited person can sign in to Photos and to no other cloud app
```

Answer:

### F94. What should happen to accounts' choices of an app when a cloud operator uninstalls it? — STA-351, Merge-safe

Problem: A member who could use an app before its uninstall may find the app missing, or unexpectedly present, after the cloud operator reinstalls it.

An uninstall either keeps the app's data or deletes it, at the cloud operator's choice. A member whose account may use all apps gets a reinstalled app in either case. The question concerns accounts with a list that names the app.

- Option 1: The choices follow the app's data. An uninstall that keeps the data keeps each account's choice of the app, so a reinstall restores the same access to the same data. An uninstall that deletes the data deletes the choices.
- Option 2: Every uninstall deletes the choices, so a cloud operator adds the app to each limited account after a reinstall.
- Option 3: Every uninstall keeps the choices.
- Recommendation: Option 1, because a reinstall over kept data then returns each member to the member's own data, and a fresh install starts clean. Option 2 forces the cloud operator to redo each limited account after every reinstall. Option 3 keeps choices of an app whose data no longer exists.
- Scope: Merge-safe. The options differ in one delete in the uninstall and in two scenarios.

The scenarios this question leaves unclear:

```gherkin
@cloud
Scenario: [APP-LIFE-323] A member keeps access to an app that a cloud operator reinstalls after an uninstall that kept its data
  # Intent: unclear F94
  # Result: no test yet
  # Note: Section: the cloud uninstall section.
  Given a member's account may use Photos and Planner
  And a cloud operator uninstalled Planner from the cloud and kept its data
  When the cloud operator installs Planner again and the member signs in to Planner
  Then Planner shows the member's own data from before the uninstall
```

```gherkin
@cloud
Scenario: [APP-LIFE-324] A member limited to chosen apps loses an app that a cloud operator reinstalls after an uninstall that deleted its data
  # Intent: unclear F94
  # Result: no test yet
  # Note: Section: the cloud uninstall section.
  Given a member's account may use Photos and Planner
  And a cloud operator uninstalled Planner from the cloud and deleted its data
  When the cloud operator installs Planner again and the member signs in to Planner
  Then the browser shows "This account cannot use Planner on this cloud."
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-325] A cloud operator's save of a member's apps keeps the member's access to an app uninstalled with its data kept
  # Intent: unclear F94
  # Result: no test yet
  # Note: Section: the cloud uninstall section. The dialog lists only installed apps, so a save leaves the choice of an uninstalled app as it was.
  Given a member's account may use Photos and Planner
  And a cloud operator uninstalled Planner from the cloud and kept its data
  When the cloud operator opens "Edit apps" on the member's row, ticks Probe, and chooses "Save"
  And the cloud operator installs Planner again and the member signs in to Planner
  Then Planner shows the member's own data from before the uninstall
```

Answer:

### F95. May an account with no stored app choice use every app? — STA-351, Provisional

Problem: An account that a cloud operator creates outside admin-web and the terminal, such as in the AWS console's Cognito pages, the documented recovery path, would use no app at all unless the cloud reads a missing choice as "all apps".

The ticket says each existing member gets an "all apps" entitlement on upgrade, and that the table and its default arrive through a ledger migration. A database migration cannot see Cognito's member list, so a stored "all apps" row for every member needs a copy step that runs with the cloud operator's credentials at every update, at the cloud data server's first install for the bootstrap's first account, and whenever an account joins the library. The alternative treats a missing choice as "all apps".

- Option 1: A missing choice means all apps. The migration creates the table only. Every existing account, the bootstrap's first account and any account made in the console use every app, as today, until a cloud operator narrows them. A narrowed account always has a stored list.
- Option 2: A missing choice means no apps. The update, the first install and admin-web's Data box each write "all apps" for the accounts concerned, and an account made in the console uses no app until a cloud operator sets its apps in admin-web.
- Recommendation: Option 1, because every account keeps working exactly as today without a copy of Cognito's member list that can drift, and the limit applies the moment a cloud operator sets one. Option 2 fails closed for an unknown account, but it breaks the console recovery path and the bootstrap's first account unless every creation path writes a row.
- Scope: Provisional. Option 2 adds the copy step at update, install and group change, and changes ACCESS-278 and requirement R2. Option 1 departs from the ticket's wording, not from its outcome: every existing member keeps every app.

The scenario this question leaves unclear:

```gherkin
@cloud
Scenario: [ACCESS-278] A member whose account a cloud operator created outside admin-web and the terminal uses every cloud app
  # Intent: unclear F95
  # Result: no test yet
  # Note: Section: "Choosing an account's apps". The account comes from the AWS console's Cognito pages, the recovery path that "Accounts and groups" in docs/data-roles-and-permissions.md names.
  Given a cloud operator created a member's account and gave it a data library in the AWS console, outside admin-web and the terminal
  When the member signs in to Photos and to Probe in a browser
  Then each app shows the member's own data
  And the member's row in the Cloud Users section shows "All apps"
```

Answer:

### F96. What should a member see on reloading an app that a cloud operator removed from the member's apps during the member's session? — STA-351 step 3, Provisional

Problem: A member who reloads an app after losing it may see a bare "Forbidden" page from the gateway, or the app's own pages without any data, instead of the sentence that says why.

The app's pages pass the gateway's session authorizer, which can only allow or refuse a request; a refusal shows the gateway's fixed `{"message":"Forbidden"}` body, and the gateway cannot render a page. The plan's probe of 2026-12-11 (plan.md, section "Probes") showed that the authorizer can pass a value to the app's function instead. The sentence on a reload therefore needs the platform's app client, the library inside each app's server, to render it, and an app shows it only after the app moves to the new app client.

In both options, one case passes the gateway: when the check itself fails, for example on a busy database, the removed member can open the app's pages without any data for up to five minutes. The gateway keeps every answer for five minutes, so a refusal in that case would lock out members who may use the app. The data server still refuses every data request (plan.md, section D4).

- Option 1: The gateway refuses every request of the session except a page load. A page load reaches the app's function with the authorizer's flag "refused", and the app client answers it with the refusal page and runs no app code. An app built on an older app client serves its page, whose data requests the gateway and the data server refuse. The member then sees the app empty until the app moves to the new app client.
- Option 2: The gateway refuses every request of the session, page loads included. The member sees the gateway's bare "Forbidden" page on every reload of the app, in every app, until the member signs out and signs in again, when the sign-in shows the sentence.
- Recommendation: Option 1, because every app on the new app client shows the sentence at the first reload, and the data stays refused in both options. Option 2 needs no app change and keeps an older app's pages closed, but every member who loses an app mid-session sees a bare error page with no reason in every app, and the session cookie keeps that page in place for up to thirty days.
- Scope: Provisional. Option 2 removes the authorizer's flag and the app client's refusal page, and changes ACCESS-265's last two steps.

The scenario this question leaves unclear:

```gherkin
@cloud
Scenario: [ACCESS-265] A member using an app that a cloud operator removed from the member's apps loses it within fifteen minutes
  # Intent: unclear F96
  # Result: no test yet
  # Note: Section: "What a session reaches". Planner is built on the app client of the release that adds app choices (F96).
  Given a member has Planner open in a browser
  And a cloud operator removed Planner from the member's apps
  When the member reloads Planner fifteen minutes later
  Then the browser shows "This account cannot use Planner on this cloud."
  And the browser shows none of the member's Planner data
```

Answer:

### A90. Do an account's apps live in two new platform tables, one row per account and one row per allowed app? — STA-351 step 3, Provisional

Problem: A cloud operator must be able to give an account all apps, a list of apps, or no apps, and later features need one place for each account's facts; one table of allowed apps cannot tell "no apps" from "no choice stored", which means all apps (F95).

The owner's answer of 2026-12-10 placed entitlements in "a platform table", and the brainstorm sketched `accounts.app_entitlements (user_id, app_id, role, source, created_at)`. Each new database table is an architecture question. The plan needs a stored "no apps" that differs from a missing row, because a missing row means all apps under F95.

- Option 1: Two tables in the `platform` schema. `platform.accounts (user_id, all_apps)` holds one row per account whose apps a cloud operator set, keyed on the Cognito `sub`; Feature 1's library flag later joins it as a column. `platform.app_entitlements (user_id, app_id)` holds one row per allowed app, keyed on both columns; Feature 3's role later joins it as a column. A save rewrites both in one transaction.
- Option 2: One table, `platform.app_entitlements (user_id, app_id)`, with the marker rows `*` for all apps and the empty app ID for "no apps". The record of later account facts then needs a second table anyway, or more markers.
- Recommendation: Option 1, because each fact has one plain column, no app ID doubles as a marker, and Features 1 and 3 add one column each through an additive migration. Option 2 saves one table today and pushes the second table to Feature 1.
- Scope: Provisional. Option 2 changes the migration `0004_account_apps`, the broker's one read and the operator's one write, before any release; after a release it needs a migration of existing rows.

Answer:

### F97. May links to files that an app fetched before the cloud operator removed the app keep working until the links expire, up to six hours? — STA-351 step 4, Merge-safe

Problem: A cloud operator who removes an app expects the app to lose the member's files within fifteen minutes, while the app may hold links to single files that open for longer.

An app shows a member's photos through signed links. Each link opens one file, without another check, until the link expires. A link to a photo's display size lasts six hours, and a link to an original lasts one hour by default. After the removal the app gets no new link, no list of files and no records. The same links already outlive a sign-out and the removal of a member's data library. Requirement R25 says that a removal stops every path within fifteen minutes, and the requirement does not mention these links.

- Option 1: Keep the links as they are. An app that kept a link can open that one file for up to six hours after the removal.
- Option 2: Shorten every link to fifteen minutes. Each app then asks for new links four times an hour, a page left open shows broken photos after fifteen minutes, and the browser keeps fewer photos in its cache.
- Recommendation: Option 1, because the app had already shown the member those files, and the member was allowed to see them. Option 2 makes every member's photos load more often for the sake of a rare change.
- Scope: Merge-safe. Option 2 changes one time limit and the apps' link renewal.

Answer:

### F98. Should an app's start page also name an app that the cloud operator removed from the member's account? — STA-351 step 4, Provisional

Problem: A member who reloads an app at its start page after losing the app sees the app's own empty page, and not the sentence that says why.

F96 assumed that the gateway checks every page load. Step S9 found two page loads that the gateway never checks:

- Every app's start page (`/`) is public, because a person who has not signed in must reach the app. Its route checks no session.
- An app that works offline answers its pages from the copy that the browser keeps, with no request to the cloud.

The sentence from F96 therefore appears only when the member reloads a page under the app's address, such as Planner's settings page, in an app that does not work offline. On the two other page loads the app shows its own page. The cloud refuses every data request of that page with the sentence and the code `APP_NOT_ALLOWED`. An app that works offline still shows the data that the browser already keeps, as ACCESS-269 states.

- Option 1: The app shows the sentence that the cloud answers to its data requests. The platform's sentence stays the answer for the other pages. Each app needs a small change, which the plan already leaves to a ticket in starkeep-apps (plan.md, assumption A7).
- Option 2: The edge sends a signed-in member's start page through the gateway's check. Every app then shows the sentence at once, except from an offline copy. Each first page load waits for the check, and a failure to verify the session shows a bare "Forbidden" on the start page, which today always opens.
- Recommendation: Option 1, because an app that works offline needs the change in both options, and option 2 makes every member's start page depend on one more check.
- Scope: Provisional. Option 2 adds one rule to the edge function.

The scenario this question leaves unclear is ACCESS-265.

Answer:

## Answered
