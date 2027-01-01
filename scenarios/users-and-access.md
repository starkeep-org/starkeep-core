# Users and access

This file specifies who may do what on a Starkeep deployment, for members, cloud operators, local operators, and app developers. A cloud operator manages accounts and roles in admin-web's cloud sections, and signs in once on a computer for admin-web, the `starkeep` command, and the installer scripts. A member signs in to cloud apps in a browser and signs in to phone apps. A local operator signs a computer in through admin-web. An app developer guards an app's own routes, signs the app's requests to the data servers, and relies on the type grants an install gives the app. The scope covers cloud operator rights and the data group, account management, every sign-in surface, an app's own address, a browser's offline copy of an app's data, the cut that keeps members' data apart, the views that members open to each other, app credentials and type grants, outside-client tokens and OAuth for MCP clients, and the rule that local surfaces stay on this machine.

Related files:

- [cloud-setup.md](cloud-setup.md): the cloud operator's first account, the cloud operator's sign-in at the setup wizard, custom-domain sign-in and discovery, and teardown.
- [app-lifecycle.md](app-lifecycle.md): installing and uninstalling apps, the install consent dialog, mobile-only registration, and an app's signing credential across a reinstall.
- [common-data.md](common-data.md): common records and types, the grant rules unique to common data, local file links, and public links on every channel.
- [local-data-server.md](local-data-server.md): joining a cloud by address, the This Machine card's layout and offline states, and watched folders.
- [sync.md](sync.md): what each device's exchange carries once access is granted.
- [app-data.md](app-data.md): app rows, scheduled-job tokens, and the credential vault.
- [app-development.md](app-development.md): the app client and SDK as a whole.

## Roles and common data

An account can hold cloud operator rights, common data, both or neither. Cloud operator rights let the account sign in to admin-web's cloud sections and manage accounts, and open no data. Common data gives an account a library of its own. An account without common data uses exactly the apps that a cloud operator ticked for the account.

### Cloud operators and members

```gherkin
@cloud
Scenario: [ACCESS-001] A member whose account may use all apps uses every cloud app installed on the deployment
  # Intent: confirmed
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > a member whose account an operator made outside admin-web uses the app (ACCESS-278)"
  # Coverage: partial. The member uses Probe alone.
  Given a cloud operator installed Photos and Probe in the cloud
  And a member belongs to the data group only, and the member's account may use all apps
  When the member signs in to each app in a browser
  Then the member sees each app's pages with the member's own data
```

```gherkin
@local
Scenario: [ACCESS-002] A local operator whose account lacks cloud operator rights cannot sign in to admin-web
  # Intent: confirmed
  # Note: An account in no group at all meets the same refusal. ACCESS-194 states the same refusal at the cloud setup wizard's sign-in step, and ACCESS-200 in the terminal.
  Given the local operator holds an account that can use apps but has no cloud operator rights
  When the local operator signs in from admin-web's dashboard on the sign-in page with the account's email and password
  Then the browser returns to admin-web, which shows "Sign-in did not finish: This account has no admin rights on this cloud. Ask an admin to make you one."
  And admin-web shows none of its cloud sections to the local operator
```

```gherkin
@local
Scenario: [ACCESS-194] A cloud operator who signs in at the setup wizard with an account that lacks cloud operator rights cannot start the deploy
  # Intent: confirmed
  # Note: Split from ACCESS-002 in the role relabel (2026-11-25).
  Given the cloud operator holds an account that can use apps but has no cloud operator rights
  And the cloud setup wizard's stack outputs step is done
  When the cloud operator clicks "Open the sign-in page" on the wizard's sign-in step and signs in there with that account
  Then the browser returns to the wizard, which shows "Sign-in did not finish: This account has no admin rights on this cloud. Ask an admin to make you one."
  And the cloud operator cannot start the deploy
```

```gherkin
@cloud
Scenario: [ACCESS-003] A member receives no AWS credentials from a sign-in
  # Intent: confirmed
  Given a member belongs to the data group only
  When the member offers the member's own sign-in token to the deployment's identity pool for AWS credentials
  Then the member receives no AWS credentials
```

```gherkin
@cloud
Scenario: [ACCESS-178] A cloud operator receives AWS credentials from a sign-in with cloud operator rights
  # Intent: confirmed
  Given the cloud operator holds an account with cloud operator rights
  When the cloud operator offers that account's sign-in token to the deployment's identity pool for AWS credentials
  Then the cloud operator receives AWS credentials
```

```gherkin
@cloud
Scenario: [ACCESS-004] A member whose account has cloud operator rights and no common data uses only the apps chosen for the account
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-sign-in.test.ts › "an account that may not use the app > without common data > an admin is refused for an app outside the list (ACCESS-004)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-sign-in.test.ts › "an account that may not use the app > without common data > an admin signs in to a chosen app (ACCESS-004)"
  # Coverage: partial. No test reads the member's rows in the app after the sign-in.
  Given a member's account has cloud operator rights and no common data
  And a cloud operator chose only Planner for the account
  When the member signs in to Photos in a browser
  Then the browser shows "This account cannot use Photos on this cloud."
  When the member signs in to Planner instead
  Then Planner shows the member's own tasks
```

```gherkin
@cloud @local
Scenario: [ACCESS-005] A member whose account also has cloud operator rights syncs and uses cloud apps like any member
  # Intent: confirmed
  Given the member's account has cloud operator rights and belongs to the data group
  And a local operator signed the member's computer in with that account
  When the member opens Photos in the cloud
  Then the computer syncs the member's own library
  And Photos in the cloud shows the member's own photos
```

### Common data

```gherkin
@local @cloud
Scenario: [ACCESS-006] A local operator whose account belongs to no group cannot sign a computer in
  # Intent: confirmed
  Given the local operator's computer has joined a cloud
  And the local operator holds an account that belongs to no group
  When the local operator signs the computer in with that account in admin-web's This Machine section
  Then admin-web shows "This account has no library to sync. An admin can give it one in admin-web's Users section."
  And the computer stays signed out with sync off
  And a later sign-in with an account in the data group makes the computer's library that account's
```

```gherkin
@cloud
Scenario: [ACCESS-007] A member whose account belongs to no group and has no chosen apps cannot sign in to a cloud app
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-sign-in.test.ts › "an account that may not use the app > without common data > a person whom nobody gave an app is refused (ACCESS-007)"
  Given a member's account belongs to no group, and no cloud operator chose apps for it
  When the member signs in to Planner in a browser
  Then the browser shows "This account cannot use Planner on this cloud."
  And the member stays signed out of Planner
```

```gherkin
@cloud
Scenario: [ACCESS-179] An app developer gets a forbidden answer to a request for the records of an account without common data
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-auth.test.ts › "the end-user gate > refuses an account in no group, and an admin outside the data group, before any role assumption (ACCESS-179)"
  Given an account that belongs to no group may use an app developer's cloud app
  When the app asks the data server for the account's records
  Then the app receives a forbidden answer with the code "NO_COMMON_DATA"
  And the answer says "This account has no common data on this cloud"
```

```gherkin
@local @cloud
Scenario: [ACCESS-008] A member removed from the data group stops syncing within fifteen minutes
  # Intent: confirmed
  Given a member's computer is signed in and syncing
  And a cloud operator cleared the member's "Common data" box in admin-web's Users section
  When the member keeps adding records on the computer
  Then within fifteen minutes the computer's next sync fails and records the member adds stay on the computer
```

```gherkin
@local @cloud
Scenario: [ACCESS-009] A member added back to the data group syncs again without a new sign-in
  # Intent: confirmed
  Given a cloud operator removed a member from the data group and the member's computer stopped syncing
  And the cloud operator ticked the member's "Common data" box again
  When the member keeps the computer running
  Then the computer syncs again within fifteen minutes
  And the computer needs no new sign-in
```

## Managing accounts in admin-web

A cloud operator manages accounts in admin-web's Cloud Users section. Each action runs against the deployment's user pool with the cloud operator's sign-in.

### Listing and inviting

```gherkin
@local
Scenario: [ACCESS-010] A cloud operator sees each account's groups in the Users section, with invited and disabled accounts marked
  # Intent: confirmed
  Given the deployment has an account with cloud operator rights, a member who has signed in, and an account whose invitation is still unused
  When the cloud operator opens the Cloud Users section
  Then each account appears with its email address and an "Admin" box and a "Common data" box that show its groups
  And the unused invitation's account carries the mark "Invited"
  And a disabled account carries the mark "Disabled"
```

```gherkin
@local @cloud
Scenario: [ACCESS-011] A cloud operator adds a user with chosen groups
  # Intent: confirmed
  Given a cloud operator is signed in to admin-web
  When the cloud operator enters a new person's email address, ticks the groups, and chooses "Add user"
  Then admin-web shows "Created <email>. Cognito has emailed a temporary password."
  And the new account appears in the list with the chosen groups and the mark "Invited"
```

```gherkin
@cloud
Scenario: [ACCESS-180] A member whom a cloud operator invited receives an emailed temporary password
  # Intent: confirmed
  Given a cloud operator added the member's email address in admin-web's Cloud Users section
  When the member checks the member's email
  Then the member finds an invitation email with a temporary password
```

```gherkin
@local
Scenario: [ACCESS-012] A cloud operator cannot add a user whose address is not an email address
  # Intent: confirmed
  Given a cloud operator is signed in to admin-web
  When the cloud operator enters "not-an-address" and chooses "Add user"
  Then admin-web shows "Enter the person's email address."
  And no new account appears in the list
```

```gherkin
@cloud
Scenario: [ACCESS-013] A visitor cannot sign up without a cloud operator's invitation
  # Intent: confirmed
  Given a visitor opens a cloud app's sign-in page
  When the visitor looks for a way to create an account on the managed login page
  Then the visitor finds no sign-up option
  And a sign-up request that the visitor sends straight to the user pool fails
```

### Changing roles

```gherkin
@local
Scenario: [ACCESS-014] A cloud operator gives a member cloud operator rights, and removes them again
  # Intent: confirmed
  Given the deployment has two enabled accounts with cloud operator rights, and a member
  When a cloud operator ticks the member's Admin box
  Then admin-web shows "Updated <email>." and the member's Admin box stays ticked
  When the cloud operator clears the Admin box again
  Then admin-web shows "Updated <email>." and the member's Admin box stays clear
```

```gherkin
@local
Scenario: [ACCESS-181] A local operator whose account a cloud operator gave cloud operator rights signs in to admin-web until the rights are removed
  # Intent: confirmed
  Given the local operator holds a member's account
  And a cloud operator ticked that account's Admin box in admin-web
  When the local operator signs in to admin-web with that account
  Then the local operator is signed in to admin-web
  When the local operator signs in again after the cloud operator cleared the Admin box
  Then admin-web refuses the sign-in as in ACCESS-002
```

```gherkin
@local
Scenario: [ACCESS-015] The last enabled cloud operator cannot remove their own cloud operator rights
  # Intent: confirmed
  Given the deployment has exactly one enabled account with cloud operator rights
  When the cloud operator who holds that account clears their own Admin box
  Then admin-web shows "This is the last admin. Make someone else an admin first."
  And the Admin box shows ticked again after the list reloads
```

```gherkin
@local
Scenario: [ACCESS-016] A cloud operator can remove cloud operator rights from a disabled account but not from the last enabled one
  # Intent: confirmed
  Given the deployment has one enabled account and one disabled account with cloud operator rights
  When a cloud operator clears the enabled account's Admin box
  Then admin-web shows "This is the last admin. Make someone else an admin first."
  When the cloud operator clears the disabled account's Admin box instead
  Then admin-web shows "Updated <email>." and the disabled account loses its cloud operator rights
```

### Choosing an account's apps

An account with common data may use all cloud apps or a list of apps that a cloud operator chose. Such an account may use all apps until a cloud operator limits it. An account without common data may use the apps on its list, and no app without a list. The choice limits what the cloud serves and syncs, and never what a computer runs. A change of the choice takes effect everywhere within fifteen minutes, with two exceptions: change notices, which hold no content, end within seventeen minutes (ACCESS-275), and a link to a single file that an app already holds lasts until it expires (SHARED-241). A change of the "Common data" box takes effect within fifteen minutes on computers, on phones and for outside clients, and within an hour for an app in a browser.

```gherkin
@local @cloud
Scenario: [ACCESS-260] A cloud operator limits a member to chosen apps in admin-web
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/users-section.test.tsx › "an account's apps > [ACCESS-260] are limited to chosen ones in the dialog"
  # Test: packages/operator/__tests__/integration/account-apps.test.ts › "an account's stored choice > reads back as saved: a list, no app, and every app again"
  Given Photos, Planner and Probe are installed in the cloud
  And a member's row in the Cloud Users section shows "All apps"
  When the cloud operator chooses "Edit apps" on the member's row
  Then the dialog "Apps for <email>" lists Photos, Planner and Probe by name, and neither Drive nor the cloud data server
  When the cloud operator clears "All apps", ticks Photos and Probe, and chooses "Save"
  Then admin-web shows "Updated <email>."
  And the member's row shows "2 apps"
  And the dialog shows Photos and Probe ticked and Planner clear when the cloud operator opens it again
```

```gherkin
@local @cloud
Scenario: [ACCESS-261] A cloud operator gives a limited member every app again
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/users-section.test.tsx › "an account's apps > [ACCESS-261] become every app again"
  # Test: packages/operator/__tests__/integration/account-apps.test.ts › "an account's stored choice > reads back as saved: a list, no app, and every app again"
  Given a member's row in the Cloud Users section shows "2 apps"
  When the cloud operator ticks "All apps" in the member's "Edit apps" dialog and chooses "Save"
  Then admin-web shows "Updated <email>."
  And the member's row shows "All apps"
```

```gherkin
@local @cloud
Scenario: [ACCESS-262] A cloud operator invites a person who may use only the apps chosen in the add form
  # Intent: unclear
  # Test: apps/admin-web/__tests__/users-section.test.tsx › "an account's apps > [ACCESS-262] are chosen for a new account in the add form"
  # Test: apps/admin-web/__tests__/user-apps.test.ts › "creating an account with chosen apps > [ACCESS-262] saves them before the account joins a group"
  # Coverage: partial. No test signs in as the invited person.
  # Note: ACCESS-180 states what the invited person receives.
  Given Photos, Planner and Probe are installed in the cloud
  When the cloud operator enters an email in the Cloud Users section's add form
  Then the form's "Apps" control shows "All apps"
  When the cloud operator opens "Apps", clears "All apps", ticks Photos, and chooses "Add user"
  Then the new account's row shows "1 app"
  And the invited person can sign in to Photos and to no other cloud app
```

```gherkin
@local @cloud
Scenario: [ACCESS-521] A cloud operator invites a person without common data who may use one app
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/users-section.test.tsx › "an account's apps > [ACCESS-521] are ticked one by one for a new account without common data"
  # Test: apps/admin-web/__tests__/user-apps.test.ts › "an account without common data > is created with its apps and in no group (ACCESS-521)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-sign-in.test.ts › "an account that may not use the app > without common data > a person signs in to a chosen app (ACCESS-521)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > an account with the app alone, invited from the terminal, keeps a note of its own (ACCESS-521, ACCESS-522)"
  Given Photos and Planner are installed in the cloud
  When the cloud operator enters an email in the add form and clears "Common data"
  Then the form's "Apps" control shows "none"
  When the cloud operator opens "Apps", ticks Planner and chooses "Add user"
  Then the new account's row shows "Common data" clear and "1 app"
  And the invited person can sign in to Planner and to no other cloud app
```

```gherkin
@cloud
Scenario: [ACCESS-263] A member whom a cloud operator gave an app again uses it within fifteen minutes
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/account-apps.test.ts › "how long an answer lives > gives an app back once the two minutes of a refusal passed"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > everything but the job works again once the operator gives the apps back (ACCESS-263, ACCESS-265, ACCESS-272)"
  # Coverage: partial. The cloud journey gives every app back, to a member who had none.
  Given a member's account may use Photos only
  And a cloud operator added Planner to the member's apps
  When the member signs in to Planner fifteen minutes later
  Then Planner shows the member's own data
```

```gherkin
@cloud
Scenario: [ACCESS-278] A member whose account a cloud operator created outside admin-web and the terminal uses every cloud app
  # Intent: confirmed
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > a member whose account an operator made outside admin-web uses the app (ACCESS-278)"
  # Coverage: partial. The member uses Probe alone, and no test opens the Cloud Users section for the account.
  # Note: The account comes from the AWS console's Cognito pages, the recovery path that "Accounts and groups" in docs/data-roles-and-permissions.md names.
  Given a cloud operator created a member's account and gave it a data library in the AWS console, outside admin-web and the terminal
  When the member signs in to Photos and to Probe in a browser
  Then each app shows the member's own data
  And the member's row in the Cloud Users section shows "All apps"
```

```gherkin
@local @cloud
Scenario: [ACCESS-524] A cloud operator sees which apps use common data while choosing apps for an account without it
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/users-section.test.tsx › "an account's apps > [ACCESS-524] name the ones that use common data for an account without it"
  # Test: packages/operator/__tests__/integration/account-apps.test.ts › "the apps an operator can choose > [APP-LIFE-322] are the installed ones by name, phone-only ones included, without the platform's own"
  Given Photos and Planner are installed in the cloud
  And a member's account has no common data
  When the cloud operator chooses "Edit apps" on the member's row
  Then the dialog shows "Uses common data" beside Photos and no note beside Planner
  And the dialog offers no "All apps"
  When the cloud operator ticks Photos and chooses "Save"
  Then the member's row shows "1 app"
```

```gherkin
@cloud
Scenario: [ACCESS-525] A member without common data and without chosen apps gains no app through the cloud's update
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/request-scope.test.ts › "an account without common data > gains no app through the update, with no stored choice or all apps (ACCESS-525)"
  # Coverage: partial. The test decides about each stored choice; no test updates a cloud.
  # Note: The same holds for an account whose stored choice is all apps.
  Given a member's account has no common data, and no cloud operator ever chose its apps
  When the cloud operator updates the cloud to the first version that lets such an account use apps
  Then the member's row shows "No apps"
  And the member can sign in to no cloud app
```

```gherkin
@cloud
Scenario: [ACCESS-526] A member without common data gets the apps back that a cloud operator chose before the cloud's update
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/request-scope.test.ts › "an account without common data > gets the listed app back through the update, and no other (ACCESS-526)"
  # Coverage: partial. The test decides about each stored choice; no test updates a cloud.
  # Note: The release notes of the update tell cloud operators about this change.
  Given a cloud operator chose only Planner for a member and then cleared the member's "Common data" box
  When the cloud operator updates the cloud to the first version that lets such an account use apps
  Then the member's row shows "1 app"
  And the member can sign in to Planner and to no other cloud app
  And Planner shows the member's own tasks
```

```gherkin
@cloud
Scenario: [ACCESS-527] A member who loses common data keeps the chosen apps
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/two-users-routes.test.ts › "a mobile app through the broker > whose member loses common data and keeps the app on a list > refuses every way to common data and serves the app's own rows (ACCESS-522, ACCESS-523)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/delegation-routes.test.ts › "the delegated branch, on real SQL > follows the list of apps once the member lost common data (ACCESS-147, ACCESS-527)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/oauth-flow.test.ts › "the refresh > refuses a member with all apps who lost common data, and serves a chosen app again (ACCESS-514, ACCESS-527)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "a browser's signed exchange > of a member who lost common data, with the key kept > passes on the app's own channel alone for a chosen app (ACCESS-527)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > a member who loses common data keeps the chosen app and its program (ACCESS-527)"
  Given a member's account may use Photos and Planner only
  And the member's outside program uses a token for Planner
  When a cloud operator clears the member's "Common data" box
  Then within an hour Photos in a browser shows none of the member's photos
  And Planner and the outside program still reach the member's tasks
```

```gherkin
@mobile @cloud
Scenario Outline: [ACCESS-1225] An app developer's app syncs its own data for a member who lost common data and learns nothing about the kept files
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/two-users-routes.test.ts › "a mobile app through the broker > whose member loses common data and keeps the app on a list > answers alike, whether or not the cloud holds a common file that a stored row names (ACCESS-1225)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/two-users-routes.test.ts › "a mobile app through the broker > whose member loses common data and keeps the app on a list > still asks for a missing file of the app's own (ACCESS-1225)"
  # Coverage: partial. The tests ask the cloud's code, and no test asks a real cloud.
  Given a member's account lost common data and may still use an app developer's app
  And the cloud keeps the member's files
  When <program> syncs the app's own data
  Then the app's own rows and files sync
  And the cloud's answer does not tell which common files the cloud holds

  Examples:
    | program                             |
    | the app's offline copy in a browser |
    | the app on the member's phone       |
    | the app's own server                |
```

```gherkin
@local @cloud
Scenario: [ACCESS-528] A cloud operator who clears and ticks "Common data" of a member with all apps takes every app away and brings it back
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/users-section.test.tsx › "an account's apps > [ACCESS-528] go with common data and come back with it"
  # Test: apps/admin-web/__tests__/user-apps.test.ts › "an account without common data > carries its ticked apps alone, and every app again once it has common data (ACCESS-528)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/two-users-routes.test.ts › "a mobile app through the broker > whose member loses common data and keeps the app on a list > finds everything again once the member has common data again (ACCESS-528)"
  Given a member's row in the Cloud Users section shows "All apps"
  When the cloud operator clears the member's "Common data" box
  Then the member's row shows "No apps"
  And within an hour no cloud app shows the member's data
  When the cloud operator ticks the box again
  Then the member's row shows "All apps"
  And within an hour the cloud apps show the member's data again
```

### Naming an account's person

Cloud operators type each person's name. The field and the command store the name, and no app shows a name yet. Members will see the names of other people in apps that show who shared or wrote something.

```gherkin
@cloud
Scenario: [ACCESS-616] A cloud operator types, changes and clears a person's name in the Cloud Users section
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/users-section.test.tsx › "a person's name > [ACCESS-616] is typed, changed and cleared in the account's row"
  # Test: apps/admin-web/__tests__/user-apps.test.ts › "the name of an account's person > is in the list, and is saved and cleared for one account"
  # Test: packages/operator/__tests__/integration/account-names.test.ts › "a person's name > is absent until an admin saves one, reads back as typed, and clears"
  Given the "Name" field beside sam@example.com is empty in the Cloud Users section
  When the cloud operator types "Sam O'Neil" into the field and chooses "Save"
  Then the page says "Updated sam@example.com."
  And the field shows "Sam O'Neil" after the page loads again
  When the cloud operator empties the field and chooses "Save"
  Then the field is empty after the page loads again
```

```gherkin
@cloud
Scenario: [ACCESS-617] A cloud operator names a person while inviting them
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/users-section.test.tsx › "a person's name > [ACCESS-617] is typed in the add form for a new account"
  # Test: apps/admin-web/__tests__/user-apps.test.ts › "the name of an account's person > comes with a new account"
  Given the cloud operator typed "kim@example.com" and the name "Kim Lee" into the add form
  When the cloud operator chooses "Add user"
  Then the page says "Created kim@example.com. Cognito has emailed a temporary password."
  And the row of kim@example.com shows "Kim Lee" in the "Name" field
```

```gherkin
@cloud
Scenario: [ACCESS-618] A cloud operator can save only one line of visible text as a name
  # Intent: confirmed
  # Test: packages/operator/__tests__/integration/account-names.test.ts › "a person's name > is refused with a line break, a hidden character or more than 100 characters, and the old one stays (ACCESS-618)"
  # Test: packages/operator/__tests__/integration/account-names.test.ts › "a person's name > keeps markup, other scripts, joiners and 100 characters as typed"
  # Test: apps/admin-web/__tests__/user-apps.test.ts › "the name of an account's person > answers 400 for a name it cannot store, and changes nothing (ACCESS-618)"
  # Test: apps/admin-web/__tests__/users-section.test.tsx › "a person's name > shows markup as typed, and never as a part of the page (ACCESS-618)"
  # Note: The hidden characters include those that turn the reading direction of the text after a name.
  Given sam@example.com has the name "Sam"
  When the cloud operator saves a name with a hidden character
  Then the page says "A name cannot have line breaks or hidden characters."
  When the cloud operator saves a name with 101 characters
  Then the page says "A name can have at most 100 characters."
  And sam@example.com still has the name "Sam"
  When the cloud operator saves the name "<b>Sam</b>"
  Then the field shows "<b>Sam</b>" as typed
```

```gherkin
@cloud
Scenario: [ACCESS-619] A cloud operator changes a person's name and the account's apps independently
  # Intent: confirmed
  # Test: packages/operator/__tests__/integration/account-names.test.ts › "a person's name beside the account's apps > never changes the apps, and a save of the apps keeps the name (ACCESS-619)"
  # Test: packages/operator/__tests__/integration/account-names.test.ts › "a person's name beside the account's apps > lands together with a save of the apps at the same moment, whichever the database refuses first (ACCESS-619)"
  Given sam@example.com may use Photos alone and has the name "Sam"
  When one cloud operator changes the name to "Sam O'Neil"
  And another cloud operator lets the account use Planner alone at the same moment
  Then the account has the name "Sam O'Neil"
  And the account may use Planner alone
```

```gherkin
@cloud
Scenario: [ACCESS-622] A cloud operator is told to update a cloud that cannot hold names yet
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/user-apps.test.ts › "the name of an account's person > names the update on a cloud without names, creates no account with one, and still lists the apps (ACCESS-622)"
  # Test: apps/admin-web/__tests__/users-section.test.tsx › "a person's name > is hidden while it is unknown, and the apps still show (ACCESS-622)"
  # Test: packages/operator/__tests__/integration/account-names.test.ts › "a cloud from before the names > names the update command for a read and for a save, and still answers the apps (ACCESS-622)"
  # Test: packages/cli/__tests__/user-commands.test.ts › "starkeep user > names the update on a cloud without names, with exit status 1, and still lists the accounts (ACCESS-622)"
  Given the cloud waits for the update that adds the names
  When the cloud operator opens the Cloud Users section
  Then the section says "Could not load names." and lists every account with its apps
  When the cloud operator adds a user with a name
  Then the page names the command "starkeep update --platform", and no account was created
  When the cloud operator runs "starkeep user name sam@example.com \"Sam\""
  Then the output names the command "starkeep update --platform"
  And the command exits with status 1
```

```gherkin
@cloud
Scenario: [ACCESS-623] A cloud operator who deletes a member's cloud data deletes the member's name too
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/clear-user-cloud-data-script.test.ts › "clears the member's name and keeps the account's row, which limits its apps (ACCESS-623)"
  Given a member without common data and without apps has the name "Sam"
  When the cloud operator runs the script that deletes the member's cloud data
  Then the output says "cleared the name"
  And "starkeep user name" prints "No name." for the member
  And the member still may use no app
```

### Disabling and enabling

```gherkin
@local @cloud
Scenario: [ACCESS-017] A disabled member loses access to cloud data on every device
  # Intent: confirmed
  # Note: The scenario covers only data fetched from the cloud. Data already on a device, including a browser's cache, stays readable there, because no central command reaches an offline device or forces a device to delete data it holds.
  Given a member is signed in on a computer, in a cloud app, and on a phone
  And a cloud operator chose "Disable" for the member
  When the member keeps using each device and the cloud app
  Then within fifteen minutes the member gets no more data from the cloud on the computer or the phone
  And within an hour the member gets no more data from the cloud in the cloud app
  And each device asks the member to sign in again, an offline device when it next reaches the cloud
```

```gherkin
@local
Scenario: [ACCESS-182] A cloud operator disables a member's account
  # Intent: confirmed
  Given a cloud operator is signed in to admin-web
  When the cloud operator chooses "Disable" for a member
  Then admin-web shows "Disabled <email> and signed them out of every device."
  And the account carries the mark "Disabled"
```

```gherkin
@local @cloud
Scenario: [ACCESS-018] A local operator finds the computer signed out at its next start after a cloud operator disabled its account
  # Intent: confirmed
  Given the local operator signed the computer in with a member's account
  And a cloud operator disabled that account
  When the local operator restarts the computer's local data server
  Then admin-web's This Machine section shows the computer signed out
  And records added on the computer afterwards stay on the computer
```

```gherkin
@local
Scenario: [ACCESS-019] A cloud operator cannot disable their own account
  # Intent: confirmed
  Given a cloud operator is signed in to admin-web
  When the cloud operator chooses "Disable" on their own account
  Then admin-web shows "You cannot disable your own account."
  And the account stays enabled
```

```gherkin
@local
Scenario: [ACCESS-020] A cloud operator cannot disable the last enabled account with cloud operator rights
  # Intent: confirmed
  # Note: A cloud operator who disables another account with cloud operator rights, while the cloud operator's own account stays enabled, succeeds.
  Given the deployment has exactly one enabled account with cloud operator rights
  And a cloud operator is signed in to admin-web with another account
  When the cloud operator chooses "Disable" on that last enabled account
  Then admin-web shows "This is the last admin. Make someone else an admin first."
  And the account stays enabled
```

```gherkin
@local @cloud
Scenario: [ACCESS-021] A cloud operator enables a disabled member's account again
  # Intent: confirmed
  Given a cloud operator disabled a member's account
  When the cloud operator chooses "Enable" for the member
  Then admin-web shows "Enabled <email>. They sign in again on each device."
```

```gherkin
@local @cloud
Scenario: [ACCESS-183] A member whose account a cloud operator enabled again signs in again on each device
  # Intent: confirmed
  Given a cloud operator disabled a member's account and then chose "Enable" for the member
  When the member opens each device that held a sign-in
  Then each of the member's devices stays signed out until the member signs it in again
```

### Signing out everywhere

```gherkin
@local @cloud @mobile
Scenario: [ACCESS-022] A member whom a cloud operator signed out of all devices loses every sign-in and keeps the account
  # Intent: confirmed
  # Note: The sign-out is best effort for data already on a device, as ACCESS-017's note says. No single device's sign-in can be ended alone. The token half of this outcome is ACCESS-146.
  # Note: After "Sign out all devices", the login page can still sign the same browser in without the password, for up to an hour by AWS's default.
  Given a member is signed in on a computer, in a cloud app, on a phone, and through an outside-client token
  And a cloud operator chose "Sign out all devices" for the member
  When the member keeps using each device, the cloud app, and the outside client
  Then within fifteen minutes the member gets no more data from the cloud on the computer, on the phone, or through the outside client
  And within an hour the member gets no more data from the cloud in the cloud app
  And each device asks the member to sign in again, an offline device when it next reaches the cloud
  And the member can sign in again at once with the same password
```

```gherkin
@local
Scenario: [ACCESS-184] A cloud operator signs a member out of all devices and leaves the account enabled
  # Intent: confirmed
  Given a cloud operator is signed in to admin-web
  When the cloud operator chooses "Sign out all devices" for a member
  Then admin-web shows "Signed <email> out of every device and app. Each one stops reaching the cloud within 15 minutes, or within an hour in a browser, and asks them to sign in again."
  And the account carries no "Disabled" mark
```

### Resetting a password

```gherkin
@local
Scenario: [ACCESS-023] A cloud operator resets a password and sees the temporary password once
  # Intent: confirmed
  Given a cloud operator is signed in to admin-web
  When the cloud operator chooses "Reset password" for a member
  Then admin-web shows "New temporary password for <email>: <password>. Send it to them; they choose their own at their next sign-in. It is not shown again."
  And the temporary password does not appear again after the cloud operator leaves the page
```

```gherkin
@local @cloud
Scenario: [ACCESS-024] A member keeps syncing after a cloud operator resets the member's password
  # Intent: confirmed
  # Note: A cloud operator who suspects a stolen password follows the reset with "Sign out all devices" (ACCESS-022).
  Given a member's computer is signed in and syncing
  And a cloud operator reset the member's password
  When the member keeps using the computer
  Then the computer keeps syncing without a new sign-in
```

```gherkin
@local
Scenario: [ACCESS-185] A cloud operator resets a member's password and the account stays enabled
  # Intent: confirmed
  Given a cloud operator is signed in to admin-web
  When the cloud operator chooses "Reset password" for a member
  Then the member's account carries no "Disabled" mark
```

```gherkin
@local @cloud
Scenario: [ACCESS-025] A local operator who signs a computer in after a password reset chooses a new password
  # Intent: confirmed
  Given a cloud operator reset the password of the local operator's account and sent the local operator the temporary password
  When the local operator signs a computer in with the temporary password
  Then the sign-in page asks the local operator to choose a new password
  And the local operator signs in with the new password
```

```gherkin
@local
Scenario: [ACCESS-026] A cloud operator gets a fresh, readable temporary password from each reset
  # Intent: confirmed
  Given a cloud operator resets one member's password twice
  When the cloud operator reads the two temporary passwords
  Then the two passwords differ
  And each password works for the member's next sign-in
  And neither password contains a 0, O, 1, l, or I that a reader could confuse
```

### Removing a user

```gherkin
@local @cloud
Scenario: [ACCESS-027] A cloud operator deletes a disabled member's account and cloud library after typing a confirmation
  # Intent: confirmed
  # Note: Data already on the member's own devices stays there, as ACCESS-017's note says. Entries of app shared data stay too (ACCESS-643).
  Given a cloud operator disabled a member who no longer belongs on the deployment
  When the cloud operator chooses to delete the account in the Cloud Users section and types the confirmation
  Then the Cloud Users section no longer lists the account
  And the deployment no longer holds the member's cloud library
  And nobody can sign in with the member's email until a cloud operator creates the account again
```

```gherkin
@local @cloud
Scenario: [ACCESS-176] A cloud operator cannot delete an account that is still enabled
  # Intent: confirmed
  Given a member's account is enabled
  When a cloud operator views the member's row in the Cloud Users section
  Then the row offers no way to delete the account
  And the row offers "Disable"
```

### Managing accounts from the terminal

The `starkeep user` commands do what the Cloud Users section does, as the cloud operator's admin session. Each command names an account by its email address.

```gherkin
@local @cloud
Scenario: [ACCESS-217] A cloud operator lists the deployment's accounts from the terminal, with each one's groups and state
  # Intent: confirmed
  # Test: packages/cli/__tests__/user-commands.test.ts › "starkeep user > lists every account with its groups and state"
  # Note: Coverage before the migration: `packages/cli/__tests__/user-commands.test.ts` › "starkeep user lists every account with its groups and state" (unit, Cognito stubbed).
  Given the deployment has an account with cloud operator rights, a member, and an account whose invitation is still unused
  When the cloud operator runs "starkeep user list"
  Then the output lists each account's email under EMAIL, with "yes" under ADMIN and DATA for its groups
  And the STATE column shows "invited" for the unused invitation, "disabled" for a disabled account, and "active" for the rest
```

```gherkin
@local @cloud
Scenario: [ACCESS-218] A cloud operator invites a person from the terminal into the groups named
  # Intent: confirmed
  # Test: packages/cli/__tests__/user-commands.test.ts › "starkeep user > invites a person into the groups named, and says Cognito emailed the password"
  # Note: Coverage before the migration: `packages/cli/__tests__/user-commands.test.ts` › "starkeep user invites a person into the groups named, and says Cognito emailed the password" (unit, Cognito stubbed).
  # Note: "--admin" adds cloud operator rights. ACCESS-180 states what the invited person receives.
  When the cloud operator runs "starkeep user add lee@example.com --data"
  Then the output says "Created lee@example.com. Cognito has emailed a temporary password."
  And "starkeep user list" shows lee@example.com in the data group only, as invited
```

```gherkin
@local @cloud
Scenario: [ACCESS-219] A cloud operator who invites an address that is not an email is told to enter one
  # Intent: confirmed
  # Test: packages/cli/__tests__/user-commands.test.ts › "starkeep user > refuses an address that is not an email with exit status 2"
  # Note: Coverage before the migration: `packages/cli/__tests__/user-commands.test.ts` › "starkeep user refuses an address that is not an email with exit status 2" (unit, Cognito stubbed).
  When the cloud operator runs "starkeep user add lee"
  Then the output says "Enter the person's email address."
  And the command exits with status 2
```

```gherkin
@local @cloud
Scenario: [ACCESS-232] A cloud operator who invites an email that already has an account is told so, and nothing changes
  # Intent: confirmed
  # Test: packages/cli/__tests__/user-commands.test.ts › "starkeep user > refuses an email that already has an account, and changes nothing"
  # Note: Coverage before the migration: `packages/cli/__tests__/user-commands.test.ts` › "starkeep user refuses an email that already has an account, and changes nothing" (unit, Cognito stubbed).
  # Note: "starkeep user grant" adds a group to an account that exists.
  Given the deployment has an account for sam@example.com
  When the cloud operator runs "starkeep user add sam@example.com --data"
  Then the output says "An account with the email sam@example.com already exists."
  And the command exits with status 1, and the account's groups stay as they were
```

```gherkin
@local @cloud
Scenario: [ACCESS-233] A cloud operator who invites a person and names nothing that the account may use is told so, and no account is made
  # Intent: confirmed
  # Test: packages/cli/__tests__/user-commands.test.ts › "starkeep user > refuses an account that may use nothing, before it creates anything"
  # Note: Coverage before the migration: `packages/cli/__tests__/user-commands.test.ts` › "starkeep user refuses an account in no group, before it creates anything" (unit, Cognito stubbed).
  # Note: ACCESS-529 states what "--apps" alone does.
  When the cloud operator runs "starkeep user add lee@example.com" without "--admin", "--data" and "--apps"
  Then the output says "Name what the account may use: --admin, --data or --apps <id>,..."
  And the command exits with status 2, and no account exists for lee@example.com
```

```gherkin
@local @cloud
Scenario: [ACCESS-234] A cloud operator whose invitation's group step fails learns that the account exists without the group
  # Intent: confirmed
  # Test: packages/cli/__tests__/user-commands.test.ts › "starkeep user > says the account exists when its group step fails, and names the grant"
  # Note: Coverage before the migration: `packages/cli/__tests__/user-commands.test.ts` › "starkeep user says the account exists when its group step fails, and names the grant" (unit, Cognito stubbed).
  Given Cognito refuses to add a new account to the admins group
  When the cloud operator runs "starkeep user add lee@example.com --admin"
  Then the output says "Created lee@example.com, but could not add it to the starkeep-admins group:" with Cognito's reason
  And the output says "The account exists. Add the group with `starkeep user grant lee@example.com --admin`."
  And the command exits with status 1
```

```gherkin
@local @cloud
Scenario: [ACCESS-220] A cloud operator gives an account cloud operator rights or a synced library from the terminal, and takes them away
  # Intent: confirmed
  # Test: packages/cli/__tests__/user-commands.test.ts › "starkeep user > grants and revokes a group by email"
  # Note: Coverage before the migration: `packages/cli/__tests__/user-commands.test.ts` › "starkeep user grants and revokes a group by email" (unit, Cognito stubbed).
  # Note: A grant or revoke without "--admin" or "--data" names both flags and exits with status 2.
  When the cloud operator runs "starkeep user grant sam@example.com --admin"
  Then the output says "Updated sam@example.com."
  And "starkeep user list" shows sam@example.com with cloud operator rights
  When the cloud operator runs "starkeep user revoke sam@example.com --data"
  Then "starkeep user list" shows sam@example.com outside the data group
```

```gherkin
@local @cloud
Scenario: [ACCESS-221] The last enabled cloud operator cannot take away their own cloud operator rights from the terminal
  # Intent: confirmed
  # Test: packages/cli/__tests__/user-commands.test.ts › "starkeep user > refuses to take the last enabled admin's rights away, and changes nothing"
  # Note: Coverage before the migration: `packages/cli/__tests__/user-commands.test.ts` › "starkeep user refuses to take the last enabled admin's rights away, and changes nothing" (unit, Cognito stubbed).
  Given the cloud operator holds the only enabled account with cloud operator rights
  When the cloud operator runs "starkeep user revoke <own email> --admin"
  Then the output says "This is the last admin. Make someone else an admin first."
  And the account keeps its cloud operator rights
  And the command exits with status 1
```

```gherkin
@local @cloud
Scenario: [ACCESS-222] A cloud operator cannot disable their own account from the terminal
  # Intent: confirmed
  # Test: packages/cli/__tests__/user-commands.test.ts › "starkeep user > refuses to disable the signed-in admin's own account"
  # Note: Coverage before the migration: `packages/cli/__tests__/user-commands.test.ts` › "starkeep user refuses to disable the signed-in admin's own account" (unit, Cognito stubbed).
  # Note: Disabling the last enabled account with cloud operator rights is refused with the last-admin message, as in ACCESS-020.
  When the cloud operator runs "starkeep user disable <own email>"
  Then the output says "You cannot disable your own account."
  And the account stays enabled
  And the command exits with status 1
```

```gherkin
@local @cloud
Scenario: [ACCESS-223] A cloud operator disables a member from the terminal, which signs the member out of every device
  # Intent: confirmed
  # Test: packages/cli/__tests__/user-commands.test.ts › "starkeep user > disables a member and signs them out of every device"
  # Note: Coverage before the migration: `packages/cli/__tests__/user-commands.test.ts` › "starkeep user disables a member and signs them out of every device" (unit, Cognito stubbed).
  # Note: ACCESS-017 states what the member sees. "starkeep user enable" lets the account sign in again and says "Enabled <email>. They sign in again on each device."
  When the cloud operator runs "starkeep user disable sam@example.com"
  Then the output says "Disabled sam@example.com and signed them out of every device."
  And "starkeep user list" shows the account as disabled
```

```gherkin
@local @cloud
Scenario: [ACCESS-224] A cloud operator signs a member out of every device from the terminal, and the account stays
  # Intent: confirmed
  # Test: packages/cli/__tests__/user-commands.test.ts › "starkeep user > signs a member out of every device and keeps the account"
  # Note: Coverage before the migration: `packages/cli/__tests__/user-commands.test.ts` › "starkeep user signs a member out of every device and keeps the account" (unit, Cognito stubbed).
  When the cloud operator runs "starkeep user sign-out sam@example.com"
  Then the output says "Signed sam@example.com out of every device. Each one stops syncing within 15 minutes, or within an hour in a browser, and asks them to sign in again."
  And "starkeep user list" still shows the account as active
```

```gherkin
@local @cloud
Scenario: [ACCESS-225] A cloud operator resets a password from the terminal and sees the temporary password once
  # Intent: confirmed
  # Test: packages/cli/__tests__/user-commands.test.ts › "starkeep user > shows a reset's temporary password once, and sets it as temporary"
  # Note: Coverage before the migration: `packages/cli/__tests__/user-commands.test.ts` › "starkeep user shows a reset's temporary password once, and sets it as temporary" (unit, Cognito stubbed).
  # Note: ACCESS-024 and ACCESS-025 state what the member sees after a reset.
  When the cloud operator runs "starkeep user reset-password sam@example.com"
  Then the output says "New temporary password for sam@example.com: <password>. Send it to them; they choose their own at their next sign-in. It is not shown again."
  And the password has sixteen letters and digits with no 0, O, 1, l, or I
  And no later command shows the password again
```

```gherkin
@local @cloud
Scenario: [ACCESS-226] A cloud operator who names an email no account has is told so
  # Intent: confirmed
  # Test: packages/cli/__tests__/user-commands.test.ts › "starkeep user > says no account has an email it does not know, with exit status 1 and no usage text (ACCESS-226)"
  # Note: Coverage before the migration: `packages/cli/__tests__/user-commands.test.ts` › "starkeep user says no account has an email it does not know, with exit status 1 and no usage text (ACCESS-226)" (unit, Cognito stubbed).
  # Note: The terminal has no command that deletes an account. ACCESS-027's deletion also deletes the member's cloud library, which the terminal cannot do yet.
  When the cloud operator runs "starkeep user disable nobody@example.com"
  Then the output says "No account has the email or username \"nobody@example.com\"."
  And the command exits with status 1, with no usage text
```

```gherkin
@local @cloud
Scenario: [ACCESS-276] A cloud operator sets and reads an account's apps from the terminal
  # Intent: confirmed
  # Test: packages/cli/__tests__/user-commands.test.ts › "starkeep user > [ACCESS-276] sets and reads an account's apps"
  Given Photos, Planner and Probe are installed in the cloud
  When the cloud operator runs "starkeep user apps lee@example.com --only photos,probe"
  Then the output says "Updated lee@example.com."
  And "starkeep user apps lee@example.com" prints "photos" and "probe", one per line
  And "starkeep user list" shows "2" under APPS for lee@example.com
  When the cloud operator runs "starkeep user apps lee@example.com --none"
  Then "starkeep user apps lee@example.com" prints "none"
  When the cloud operator runs "starkeep user apps lee@example.com --all"
  Then "starkeep user apps lee@example.com" prints "all"
  When the cloud operator runs "starkeep user add kim@example.com --data --apps photos"
  Then "starkeep user apps kim@example.com" prints "photos"
```

```gherkin
@local @cloud
Scenario: [ACCESS-277] A cloud operator who names an app that is not installed in the cloud is told so, and nothing changes
  # Intent: confirmed
  # Test: packages/cli/__tests__/user-commands.test.ts › "starkeep user > [ACCESS-277] refuses an app that is not installed, and changes nothing"
  # Test: packages/operator/__tests__/integration/account-apps.test.ts › "an account's stored choice > [ACCESS-277] refuses an app that is not installed, and changes nothing"
  Given no app called "notes" is installed in the cloud
  And lee@example.com may use all apps
  When the cloud operator runs "starkeep user apps lee@example.com --only photos,notes"
  Then the output says "No app called notes is installed in the cloud."
  And the command exits with status 2
  And "starkeep user apps lee@example.com" still prints "all"
```

```gherkin
@local @cloud
Scenario: [ACCESS-529] A cloud operator manages an account without common data from the terminal
  # Intent: confirmed
  # Test: packages/cli/__tests__/user-commands.test.ts › "starkeep user > [ACCESS-529] invites a person with one app and no common data, and refuses every app for them"
  Given Photos and Planner are installed in the cloud
  When the cloud operator runs "starkeep user add kim@example.com --apps planner"
  Then the output says "Created kim@example.com. Cognito has emailed a temporary password."
  And "starkeep user apps kim@example.com" prints "planner"
  When the cloud operator runs "starkeep user apps kim@example.com --all"
  Then the output says "This account has no common data. Name its apps with --only."
  And the command exits with status 1
  And "starkeep user apps kim@example.com" still prints "planner"
```

```gherkin
@local @cloud
Scenario: [ACCESS-620] A cloud operator sets, reads and clears a person's name from the terminal
  # Intent: confirmed
  # Test: packages/cli/__tests__/user-commands.test.ts › "starkeep user > [ACCESS-620] shows, sets and clears an account's name"
  When the cloud operator runs "starkeep user name sam@example.com \"Sam O'Neil\""
  Then the output says "Updated sam@example.com."
  And "starkeep user name sam@example.com" prints "Sam O'Neil"
  And "starkeep user list" shows "Sam O'Neil" under NAME for sam@example.com
  When the cloud operator runs "starkeep user name sam@example.com --clear"
  Then "starkeep user name sam@example.com" prints "No name."
```

```gherkin
@local @cloud
Scenario: [ACCESS-621] A cloud operator who types a name that cannot be stored is told why, and nothing changes
  # Intent: confirmed
  # Test: packages/cli/__tests__/user-commands.test.ts › "starkeep user > [ACCESS-621] refuses a name it cannot store with exit status 2, and changes nothing"
  Given sam@example.com has the name "Sam"
  When the cloud operator runs "starkeep user name sam@example.com \"\""
  Then the output says "The name is empty. Use --clear to remove a name."
  And the command exits with status 2
  When the cloud operator runs "starkeep user name sam@example.com Sam O'Neil" without quotes around the name
  Then the output says how to put the name in quotes
  And the command exits with status 2
  And "starkeep user name sam@example.com" still prints "Sam"
```

## Signing in to cloud apps

A member signs in to a cloud app on the deployment's managed login page. The platform's sign-in routes start and finish the sign-in, and each app keeps its session in cookies scoped to the app.

### The sign-in page

```gherkin
@cloud
Scenario: [ACCESS-028] A signed-out member who opens a Photos page lands on Photos' sign-in page
  # Intent: confirmed
  # Note: A public-share viewer page, the app's static chunks, and its runtime config open without a session.
  Given a member holds no session for Photos in the cloud
  When the member opens a Photos page in a browser
  Then the member lands on Photos' own sign-in page
  And the member sees no Photos content before signing in
```

```gherkin
@cloud
Scenario: [ACCESS-029] An app developer gets a 401 rather than a redirect for a page script's request after the session ends
  # Intent: confirmed
  Given a member's tab of the app developer's cloud app stayed open after the session ended
  When the app's page script asks the app for data
  Then the script receives a 401 answer that it can read as "signed out"
  And the script never receives an HTML sign-in page in place of data
```

```gherkin
@cloud
Scenario: [ACCESS-030] A member with a live session returns to Photos without seeing a sign-in form
  # Intent: confirmed
  Given a member signed in to Photos earlier and the session is still live
  When the member lands on Photos' sign-in page
  Then the member returns to Photos without seeing a form
```

```gherkin
@cloud
Scenario: [ACCESS-031] A member whose session a cloud app rejects sees the Sign in button instead of a loop
  # Intent: confirmed
  Given a member's browser holds a session cookie that the app does not accept
  And the app sends the browser straight back to the sign-in page whenever the sign-in page restores that session
  When the member lands on the app's sign-in page
  Then the sign-in page shows its Sign in button within fifteen seconds of the first attempt
  And the browser does not bounce between the two pages again
```

```gherkin
@cloud
Scenario: [ACCESS-032] A member sees the Starkeep star and the deployment's name on the managed login page in light and dark mode
  # Intent: confirmed
  Given the member's deployment is named "Family Cloud"
  When the member opens the managed login page in light mode and then in dark mode
  Then the page shows the Starkeep star above the form and in the browser tab in both modes
  And the page shows "Family Cloud" under the star in each mode's heading color
  And a long name appears in a smaller font so that the name fits
```

```gherkin
@cloud
Scenario: [ACCESS-033] A member finds no password form in a cloud app itself
  # Intent: confirmed
  Given a member opens a cloud app's sign-in page
  When the member looks for a place to type a password
  Then the only path to sign in leads to the managed login page
  And a password that the member posts to the app's own session routes signs nobody in
```

### Starting and finishing sign-in

```gherkin
@cloud
Scenario: [ACCESS-034] A member signs in on the managed login page and returns to the page they asked for
  # Intent: confirmed
  Given a member opened a link to one of the member's photos in Photos while signed out
  When the member chooses Sign in and enters the account's email and password on the managed login page
  Then the browser returns to the photo the member asked for
  And Photos shows the member's own photos
```

```gherkin
@cloud
Scenario: [ACCESS-035] A member cannot sign in to an app that is not installed
  # Intent: confirmed
  Given no app called "notes" is installed on the deployment
  When a member opens a sign-in link for "notes"
  Then the browser shows "No app called notes is installed on this cloud."
  And the browser never reaches the managed login page
```

```gherkin
@cloud
Scenario: [ACCESS-036] A member cannot sign in to Drive or the cloud data server, which have no browser surface
  # Intent: confirmed
  Given the deployment runs Drive and the cloud data server
  When a member opens a sign-in link that names either one
  Then the browser shows "This sign-in link names no app."
```

```gherkin
@cloud
Scenario: [ACCESS-037] A member cannot sign in through a link that returns outside the app
  # Intent: confirmed
  Given Photos is installed on the deployment
  When a member opens a Photos sign-in link whose return address lies outside Photos' pages
  Then the browser shows "This sign-in link returns somewhere outside the app."
  And no sign-in starts
```

- A sign-in begun on the custom domain returns to the custom domain: see CLOUD-SETUP-104 in [cloud-setup.md](cloud-setup.md) (formerly ACCESS-038).

```gherkin
@cloud
Scenario: [ACCESS-039] A member gets no session from a sign-in callback with a missing or mismatched state
  # Intent: confirmed
  # Note: A callback whose session came from another pool client sets no cookie either.
  Given a member started a sign-in in one browser
  When the member opens a sign-in callback link that carries no state, or a state that this browser did not start
  Then the browser shows "This sign-in has expired or was started elsewhere. Start it again." or "This sign-in does not match the one this browser started."
  And the browser holds no new session for the app
```

```gherkin
@cloud
Scenario: [ACCESS-040] A member sees a page, not a server error, when sign-in fails on the managed login page
  # Intent: confirmed
  Given a member is signing in to a cloud app
  And the managed login page sends the browser back with an error, or the code exchange fails
  When the member submits the managed login page
  Then the browser shows a page that begins "Sign-in did not finish:" or says "Sign-in could not be completed. Start it again."
  And the page offers the way back to the app
```

```gherkin
@cloud
Scenario: [ACCESS-041] A member sees that sign-in is not set up on a deployment without a sign-in page
  # Intent: confirmed
  Given a deployment has no managed login domain configured
  When a member opens a sign-in link for an installed app
  Then the browser shows "Sign-in is not set up on this cloud yet."
```

```gherkin
@cloud
Scenario: [ACCESS-264] A member who signs in to an app the account may not use sees a refusal and stays signed out
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-sign-in.test.ts › "an account that may not use the app > gets the refusal and no session, and may sign in with another account (ACCESS-264)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-sign-in.test.ts › "on an app's own address > refuses an account that may not use the app, and hands off nothing (ACCESS-264)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > the member's sign-in shows the refusal and leaves no session (ACCESS-264)"
  # Coverage: partial. No test opens the member's other app after the refusal.
  # Note: The refusal is the same on the deployment's address and on an app's own address.
  Given a member's account may use Photos only
  When the member opens Planner and signs in on the managed login page
  Then the browser shows "This account cannot use Planner on this cloud."
  And the member stays signed out of Planner
  And Photos still opens for the member
```

```gherkin
@cloud
Scenario: [ACCESS-273] A member's sign-in to an app completes while the cloud cannot read which apps the account may use
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-sign-in.test.ts › "a sign-in while the cloud cannot check the account's apps > completes when the read fails, and the log names no person"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-sign-in.test.ts › "a sign-in while the cloud cannot check the account's apps > completes after a few seconds when the database does not answer"
  # Coverage: partial. No test shows the app's data once the database answers again.
  # Note: The sign-in runs on the deployment's address. A sign-in on an app's own address stores a handoff in the cloud database, so it waits for the database with or without a limit.
  Given a member's account may use all apps
  And the cloud database refuses connections for a few minutes
  When the member opens Photos and signs in on the managed login page
  Then the browser returns to Photos with the member signed in
  And Photos shows the member's own photos once the database answers again, with no new sign-in
```

```gherkin
@cloud
Scenario: [ACCESS-274] A member who signed in while the cloud could not read the account's apps gets no data of an app the account may not use
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-auth.test.ts › "an app that the member's account may not use > asks the app to try again while the cloud cannot check, and refuses nothing"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-auth.test.ts › "an app that the member's account may not use > gets the same forbidden answer on every route, and nothing is read as the app (ACCESS-266)"
  # Coverage: partial. The tests cover the data requests. No test signs in during the failure and then uses the app in a browser.
  Given a member's account may use Photos only
  And the cloud database refused connections while the member signed in to Planner
  When the member uses Planner in the browser, before and after the database answers again
  Then Planner shows none of the member's Planner data
```

### Staying signed in

```gherkin
@cloud
Scenario: [ACCESS-042] A member stays signed in to a cloud app for weeks without signing in again
  # Intent: confirmed
  Given a member signed in to Photos in a browser
  When the member comes back to Photos every few days for four weeks
  Then Photos opens each time without asking the member to sign in
  And the member signs in again after thirty days at the latest
```

```gherkin
@cloud
Scenario: [ACCESS-043] A member whose session ended lands on the sign-in page, not an error page
  # Intent: confirmed
  Given a member's long-lived session for Photos has expired or was ended
  When the member opens Photos
  Then the browser lands on Photos' sign-in page
  And the member sees no error page
```

```gherkin
@cloud
Scenario: [ACCESS-044] A member signed in to one cloud app still signs in to another
  # Intent: confirmed
  Given a member signed in to Photos and not to Probe on the same deployment
  When the member opens Probe in the same browser
  Then Probe asks the member to sign in
```

```gherkin
@cloud
Scenario Outline: [ACCESS-256] A member signed in to one cloud app signs in to a second app without the password while the managed login page remembers the member
  # Intent: confirmed
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > an app on its own address > signs in to the app on a second host without the password while the managed login page remembers the member (ACCESS-256, shared address)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > an app on its own address > signs in to the app on its own address without the password while the managed login page remembers the member (ACCESS-256, own address)"
  # Coverage: partial. The suite installs one app with pages, so the probe app on a second host stands in for the second app: the browser holds no session of the app there, and every app signs in through the same cloud-apps client.
  # Note: ACCESS-044 still holds: "dice" shows its sign-in page first. A sign-out through the platform ends the managed login page's session, so the next sign-in asks for the password (ACCESS-045).
  Given a member signed in to Photos in a browser with the email and password, and holds no session for "dice"
  And "dice" answers on <address>
  When the member opens "dice" in the same browser and chooses Sign in
  Then the browser returns to "dice" on <address>, signed in
  And the member entered neither the email nor the password again

  Examples:
    | address                     |
    | the cloud's shared address  |
    | "dice"'s own address        |
```

```gherkin
@cloud
Scenario: [ACCESS-186] An app developer cannot read another app's session cookies from the app's pages
  # Intent: confirmed
  Given a member signed in to Photos and not to Probe on the same deployment
  When the app developer's Probe pages read the browser's cookies
  Then Probe's pages cannot read Photos' session cookies
```

```gherkin
@cloud
Scenario: [ACCESS-842] A member of a cloud without its own domain signs in and approves outside programs on the cloud's AWS addresses
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-address.test.ts › "a cloud without its own domain > serves every consent route on the gateway's own address and forwards none (ACCESS-842)"
  # Coverage: partial. No test signs in on the address that AWS gives the user pool.
  # Note: The sign-in page answers on the address that AWS gives the user pool, and the consent and connections pages answer on the gateway's own address (ACCESS-134).
  Given a member has an account on a cloud with no custom domain
  When the member chooses Sign in in Photos
  Then the browser opens the sign-in page on an address that ends in "amazoncognito.com"
  And the browser returns to Photos, signed in
  When the member opens the consent page for an outside program
  Then the browser shows the page on an address that ends in "amazonaws.com"
```

### When the sign-in address changes

A cloud's sign-in page moves when the cloud operator sets up, changes or removes a custom domain. [cloud-setup.md](cloud-setup.md) states when the address changes (CLOUD-SETUP-843 to CLOUD-SETUP-851).

```gherkin
@cloud @local @mobile
Scenario Outline: [ACCESS-855] A member who is signed in stays signed in when the cloud's sign-in address changes
  # Intent: confirmed
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > keeps a browser's session and a connected program through a switch of the sign-in address (ACCESS-855, ACCESS-859)"
  # Coverage: partial. The live test covers a browser. No test moves the address under a computer that syncs, a phone or the terminal.
  Given a member is signed in <where>
  When the cloud's sign-in address changes to "auth.<domain>", or back to the AWS address
  Then the member keeps working <where> without signing in again, for as long as the session would have lasted
  And a later sign-out <where> succeeds

  Examples:
    | where                                      |
    | to Photos in a browser                     |
    | on a computer that syncs                   |
    | in the Photos app on a phone               |
    | in the terminal as the cloud operator      |
```

```gherkin
@cloud @local @mobile
Scenario Outline: [ACCESS-856] A member's next sign-in opens the cloud's current sign-in address without an update of the app or a change on the device
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/sign-in-address.test.ts › "while auth.<domain> is live > opens the sign-in page there from an app, a device and a consent page (ACCESS-856)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/sign-in-address.test.ts › "while auth.<domain> is live > returns to AWS's address once the parameter is gone (ACCESS-856)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > the sign-in page on auth.<domain> > signs in from /auth/start in a real browser and lands on the page it asked for (ACCESS-856)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > the sign-in page on auth.<domain> > signs in from the connections page in a real browser and lands on it (ACCESS-856)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > keeps a browser's session and a connected program through a switch of the sign-in address (ACCESS-855, ACCESS-859)"
  # Coverage: partial. The live tests sign in on a cloud app and on the connections page. No test signs in on a computer or a phone after a move.
  # Note: The browser holds no session for the new address, so the first sign-in there asks for the password again, also where ACCESS-256 would have skipped it.
  Given the cloud's sign-in address changed while <surface> was in use
  When the member signs in again <how>
  Then the browser opens the sign-in page on the cloud's current address
  And the sign-in succeeds with the same email and password

  Examples:
    | surface                                                       | how                                  |
    | a cloud app                                                   | from the app's sign-in page          |
    | a computer that syncs                                         | from admin-web                       |
    | a computer that syncs                                         | with "starkeep login"                |
    | a phone with an app version from before the address changed    | from the app                         |
```

```gherkin
@cloud @local @mobile
Scenario: [ACCESS-857] A member who is on the sign-in page at the moment the address changes ends up signed in
  # Intent: confirmed
  Given a member opened the sign-in page and has not entered the password yet
  When the cloud's sign-in address changes, and the member then enters the password
  Then the member is signed in, or returns to the app's own sign-in screen with a request to sign in again
  And a second try signs the member in
```

```gherkin
@cloud @local
Scenario Outline: [ACCESS-858] A cloud operator can always sign in as the admin, whatever happened to "auth.<domain>"
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/admin-sign-in-domain.test.ts › "the admin's sign-in page (ACCESS-858) > is auth.<domain> when the cloud names the address and the page accepts the admin's client"
  # Test: packages/admin-installer/__tests__/admin-sign-in-domain.test.ts › "the admin's sign-in page (ACCESS-858) > is AWS's address when auth.<domain> shows no sign-in page of this cloud"
  # Test: packages/admin-installer/__tests__/admin-sign-in-domain.test.ts › "the admin's sign-in page (ACCESS-858) > is AWS's address when the cloud is gone, does not answer or was never deployed"
  # Test: apps/admin-web/__tests__/auth-routes.test.ts › "GET /auth/start > opens the admin's sign-in page on auth.<domain> while the page answers there (ACCESS-858)"
  # Test: apps/admin-web/__tests__/auth-routes.test.ts › "GET /auth/start > opens the admin's sign-in page on AWS's address when auth.<domain> or the cloud does not answer (ACCESS-858)"
  # Test: packages/cli/__tests__/login.test.ts › "starkeep login --admin > opens the page %s (ACCESS-858)"
  # Note: The configuration of a second computer names the AWS address, because an earlier version saved it. The AWS address stays valid for the life of the cloud.
  Given the cloud operator set up admin-web on this computer before the sign-in address changed
  And <state>
  When the cloud operator signs in as the admin from admin-web or with "starkeep login --admin"
  Then the browser opens the sign-in page on <address>, and the sign-in succeeds

  Examples:
    | state                                                          | address              |
    | "auth.photos.example.com" answers                              | the domain's address |
    | "auth.photos.example.com" no longer answers                    | the AWS address      |
    | the cloud data server is removed, or does not answer           | the AWS address      |
```

```gherkin
@cloud @local
Scenario: [ACCESS-900] A cloud operator signs in as the admin on a computer that does not know the cloud's domain
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/admin-sign-in-domain.test.ts › "the admin's sign-in page (ACCESS-858) > is AWS's address when the cloud names a host that this computer's domain does not"
  # Note: A computer knows the domain once the cloud operator has set it there, in Admin or in the terminal.
  Given the sign-in page answers on "auth.photos.example.com"
  And the cloud operator set up the domain on another computer, and this computer's settings do not name it
  When the cloud operator signs in as the admin from admin-web or with "starkeep login --admin" on this computer
  Then the browser opens the sign-in page on the AWS address, and the sign-in succeeds
```

```gherkin
@cloud
Scenario: [ACCESS-859] A member's connected outside programs and scheduled jobs keep running when the cloud's sign-in address changes
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/sign-in-address.test.ts › "while auth.<domain> is live > still calls AWS's address itself, which needs no DNS record of the domain (ACCESS-859)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > keeps a browser's session and a connected program through a switch of the sign-in address (ACCESS-855, ACCESS-859)"
  # Coverage: partial. The live test moves the address under a connected program, and no test under a scheduled job.
  Given a member connected an outside program to Photos, and approved a scheduled job
  When the cloud's sign-in address changes to "auth.<domain>", and later back to the AWS address
  Then the outside program still reaches the member's data
  And the job still runs at its times
  And the connections page still lists both
```

```gherkin
@cloud
Scenario Outline: [ACCESS-860] A member whose sign-in another app's pages disturbed signs in to the member's own account after closing those pages
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/sign-in-address.test.ts › "cookies of other pages for the sign-in page (ACCESS-860) > go in the one answer that opens the sign-in page, from each start"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/sign-in-address.test.ts › "cookies of other pages for the sign-in page (ACCESS-860) > go with a refused start too"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/sign-in-address.test.ts › "cookies of other pages for the sign-in page (ACCESS-860) > reach every name, path, scope and kind on a domain of two parts"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/sign-in-address.test.ts › "cookies of other pages for the sign-in page (ACCESS-860) > leave out the least useful ones when one answer cannot carry the list"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > the sign-in page on auth.<domain> > starts a sign-in with one whole answer that clears other pages' cookies (ACCESS-860)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > the sign-in page on auth.<domain> > clears the cookies that a closed page planted for the sign-in page, and keeps AWS's own (ACCESS-860)"
  # Coverage: partial. The live test plants the cookies from a page of the cloud's main address, with values that name no account.
  # Note: The owner accepted a limit on 2026-12-28. An app's page can set cookies that the browser also sends to the sign-in page. A sign-in can then end in the account of the person behind the app, or fail. The cloud clears what it can at each start of a sign-in, which makes the effect of a closed page less likely and does not exclude it. The AWS address knew no such neighbour.
  Given the sign-in page answers on "auth.photos.example.com", and "dice" answers on its own address under the domain
  And "dice"'s pages set cookies for the whole "photos.example.com" domain, all of which the start of a sign-in clears, and <effect>
  When the member closes every page of "dice" and chooses Sign in in Photos
  Then the sign-in page asks for the email and password, or continues as the member who signed in on it before
  And Photos opens with the member's own library
  And nobody else gained access to the member's account

  Examples:
    | effect                                                               |
    | the member's last sign-in to Photos ended in somebody else's account |
    | the member's last sign-in to Photos failed on the sign-in page       |
```

```gherkin
@cloud @local
Scenario: [ACCESS-883] A cloud operator whose browser holds another app's planted cookies reads which account signed in as the admin, and no other account gains admin rights
  # Intent: confirmed
  # Test: packages/cli/__tests__/login.test.ts › "starkeep login --admin > refuses an account without admin rights, and opens no session (ACCESS-200)"
  # Test: packages/cli/__tests__/login.test.ts › "starkeep login --admin > says whose session a sign-in with another admin account replaces"
  # Coverage: partial. The tests sign other accounts in. No test plants cookies in a browser, and none opens a private window.
  # Note: ACCESS-860 states the accepted limit. A private browser window holds none of the planted cookies.
  Given the sign-in page answers on "auth.photos.example.com", and "dice"'s pages set cookies for the whole "photos.example.com" domain
  When the cloud operator signs in as the admin from admin-web or with "starkeep login --admin"
  Then an account without admin rights gets no admin session, and the tool says that the account has no admin rights
  And after a successful sign-in, the tool names the email of the account that signed in
  And when the sign-in page fails, the same sign-in succeeds in a private browser window
```

```gherkin
@local @mobile
Scenario Outline: [ACCESS-884] A member who signs <device> in for the first time reads which account receives the files before any file leaves the device
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/device-sign-in.test.ts › "signing this machine in > names the account and sends nothing before the member agrees (ACCESS-884)"
  # Test: apps/local-data-server/__tests__/integration/device-sign-in.test.ts › "signing this machine in > asks no question on a computer whose library already belongs to the account"
  # Test: apps/admin-web/__tests__/this-machine-section.test.tsx › "a machine whose first sign-in waits for an answer (ACCESS-884) > names the account and uploads after the person agrees"
  # Test: apps/admin-web/__tests__/this-machine-section.test.tsx › "a machine whose first sign-in waits for an answer (ACCESS-884) > signs the machine out after a no"
  # Test: apps/admin-web/__tests__/this-machine-section.test.tsx › "a machine whose first sign-in waits for an answer (ACCESS-884) > asks about the account of a later sign-in, when a yes comes too late for the first"
  # Test: packages/cli/__tests__/login.test.ts › "starkeep login --sync > on a computer whose library belongs to nobody (ACCESS-884) > names the account and syncs after a yes"
  # Test: packages/cli/__tests__/login.test.ts › "starkeep login --sync > on a computer whose library belongs to nobody (ACCESS-884) > signs the computer out after the answer %j"
  # Coverage: partial. The tests cover a computer. Photos on a phone does not ask yet.
  # Note: A first sign-in ties the whole library of the device to the account (ACCESS-077). On a cloud whose sign-in page uses the domain, another app's page can make the sign-in end in somebody else's account (ACCESS-860).
  Given the sign-in page answers on "auth.photos.example.com", and <device> belongs to no account yet
  When the member signs <device> in, and the sign-in ends in the account "eve@example.com"
  Then <device> names "eve@example.com" and asks whether the files should go to this account
  And no file leaves <device> before the member agrees
  When the member refuses
  Then <device> is signed out, and the library still belongs to no account

  Examples:
    | device     |
    | a computer |
    | a phone    |
```

### Signing out

```gherkin
@cloud
Scenario: [ACCESS-045] A member who signs out of a cloud app enters the email and password again at the next sign-in
  # Intent: confirmed
  Given a member is signed in to Photos
  When the member signs out of Photos
  Then the member's next visit to Photos lands on the sign-in page
  And the next sign-in asks the member for the email and password again
```

```gherkin
@cloud
Scenario: [ACCESS-046] A member who signs out returns to the app, or sees "signed out" when the app is unknown
  # Intent: confirmed
  Given a member is signed in to a cloud app
  When the member signs out of the app
  Then the browser returns to the app's pages
  And a finished sign-out whose app the browser no longer remembers shows "You are signed out."
```

### What a session reaches

```gherkin
@cloud
Scenario: [ACCESS-047] A member reaches Photos only through the deployment's CloudFront address, never the gateway's own hostname
  # Intent: confirmed
  Given a member holds a live session for Photos
  When the member sends the session to Photos at the API gateway's own hostname
  Then the member receives a refusal instead of a Photos page
  And the same session opens Photos through the deployment's CloudFront address
```

```gherkin
@cloud
Scenario: [ACCESS-048] A visitor with no session gets nothing from any app data path
  # Intent: confirmed
  Given an app is installed in the cloud
  When a visitor with no sign-in asks the app for records, rows, or files on any data path
  Then the visitor receives a refusal on every path
  And only the app's liveness check answers without a sign-in
```

```gherkin
@cloud
Scenario: [ACCESS-049] An app developer gets no data from a correctly signed request without a member's sign-in
  # Intent: confirmed
  Given an app developer's app holds its own signing credential
  When the app signs a data request correctly and sends no member's sign-in beside it
  Then the app receives a not-authenticated answer
  And the app receives no records
```

```gherkin
@cloud
Scenario: [ACCESS-050] A member cannot use a token from admin-web's, a computer's, or a phone's sign-in as a cloud app session
  # Intent: confirmed
  Given a member holds a token from admin-web's sign-in, from a computer's sign-in, or from a phone's sign-in
  When the member presents the token to a cloud app as its session
  Then the member receives a refusal
```

```gherkin
@cloud
Scenario: [ACCESS-187] An app developer gets no data by forwarding an admin-web, computer, or phone token beside a valid signature
  # Intent: confirmed
  Given a member's token from admin-web's sign-in, from a computer's sign-in, or from a phone's sign-in reaches an app developer's cloud app
  When the app forwards the token to the data server beside a valid signature
  Then the app receives no data
```

```gherkin
@cloud
Scenario: [ACCESS-051] A visitor with an expired, forged, or wrong-pool token sees a refusal, not a server error
  # Intent: confirmed
  # Note: An unreachable key endpoint also yields a refusal, not a server error.
  Given a visitor presents an expired token, an unsigned token, a token signed by an unknown key, or a token from another pool or client
  When the visitor asks a cloud app for a page or for data
  Then the visitor receives a not-authenticated or forbidden answer
  And the visitor never receives a server error
```

```gherkin
@cloud
Scenario: [ACCESS-265] A member using an app that a cloud operator removed from the member's apps loses its data within fifteen minutes and reads why
  # Intent: confirmed
  # Test: e2e/tests/probe-node-server.spec.ts › "shows the cloud's sentence and no photo once the member's account may not use Probe"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > the open page shows the refusal and no photo after a reload (ACCESS-265)"
  # Coverage: partial. The page is Probe's. Photos' own page has its tests in its repository.
  # Note: The app's pages still open, and the app shows the sentence that the cloud answers to its data requests. ACCESS-264 states what the member sees at the next sign-in.
  # Note: ACCESS-269 states what an offline-ready app keeps in the browser.
  Given a member has Photos open in a browser
  And a cloud operator removed Photos from the member's apps
  When the member reloads Photos fifteen minutes later
  Then Photos shows "This account cannot use Photos on this cloud."
  And Photos shows none of the member's photos
```

```gherkin
@cloud
Scenario: [ACCESS-266] An app developer gets a forbidden answer that names the missing app access for a member who may not use the app
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-auth.test.ts › "an app that the member's account may not use > gets the same forbidden answer on every route, and nothing is read as the app (ACCESS-266)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > the app's server, the computer, the token and the public link get no data (ACCESS-266, ACCESS-272, SHARED-240)"
  # Note: ACCESS-179 states the different answer for an account without common data.
  Given a member signed in to an app developer's cloud app
  And a cloud operator then removed the app from the member's apps
  When the app's server asks the data server for the member's records fifteen minutes later
  Then the app receives a forbidden answer with the code "APP_NOT_ALLOWED"
  And the app receives no records
```

```gherkin
@cloud
Scenario: [ACCESS-513] An app developer reads about common data first for a member who has neither common data nor the app
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-auth.test.ts › "an app that the member's account may not use > answers about common data alone for an account that has neither common data nor the app (ACCESS-513)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/request-scope.test.ts › "the order of the questions > answers about common data before it proves the app or reads anything (ACCESS-512, ACCESS-513)"
  Given a cloud operator removed an app developer's app from a member's apps
  And the cloud operator cleared the member's "Common data" box
  When the app's server asks the data server for the member's records an hour later
  Then the app receives a forbidden answer that says "This account has no common data on this cloud"
  And the answer does not name the app
```

```gherkin
@cloud
Scenario: [ACCESS-522] A member without common data keeps an app's own data in the cloud
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/two-users-routes.test.ts › "a mobile app through the broker > whose member loses common data and keeps the app on a list > refuses every way to common data and serves the app's own rows (ACCESS-522, ACCESS-523)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > an account with the app alone, invited from the terminal, keeps a note of its own (ACCESS-521, ACCESS-522)"
  Given a member's account has no common data and may use Planner
  When the member adds a task in Planner in one browser and opens Planner in another browser
  Then the member sees the task there
```

```gherkin
@cloud
Scenario: [ACCESS-523] An app developer's app keeps its own data for a member without common data and gets a clear refusal for photos
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/two-users-routes.test.ts › "a mobile app through the broker > whose member loses common data and keeps the app on a list > refuses every way to common data and serves the app's own rows (ACCESS-522, ACCESS-523)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > the same account gets a forbidden answer for records and files of common data (ACCESS-523)"
  Given an app developer's app keeps notes of its own and also shows photos
  And a member's account has no common data and may use the app
  When the member opens the app
  Then the app reads and saves the member's notes
  And the app's requests for photo records, photo files and a photo upload each get a forbidden answer with the code "NO_COMMON_DATA"
  And no answer shows an empty photo library
```

### An app's own address

A cloud operator may give a cloud app its own address, such as `dice.cloud.example.com` on a deployment whose domain is `cloud.example.com`. The app keeps its `/apps/<app id>/` pages on that address, and no other app's pages or storage share the browser's space with it. [app-lifecycle.md](app-lifecycle.md) owns the choice of address (APP-LIFE-288 to APP-LIFE-295).

```gherkin
@cloud
Scenario: [ACCESS-235] A member who opens an app with its own address at the cloud's main address lands on the app's own address
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "on the cloud's main address > forwards a navigation to an own-address app there, path and query kept (ACCESS-235)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > an app on its own address > forwards a navigation on the main address to the app's own address (ACCESS-235)"
  # Note: Bookmarks and links that name the main address keep working.
  Given the cloud answers on "cloud.example.com", and "dice" has its own address
  When a member opens "https://cloud.example.com/apps/dice/scores?week=3"
  Then the browser lands on "https://dice.cloud.example.com/apps/dice/scores?week=3"
```

```gherkin
@cloud
Scenario: [ACCESS-246] A member who opens an app with its own address at the cloud's cloudfront.net address lands on the app's own address
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "on the cloud's main address > forwards a navigation on the cloudfront.net name as well (ACCESS-246)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > an app on its own address > forwards a navigation on the cloudfront.net name to the app's own address (ACCESS-246)"
  # Note: CLOUD-SETUP-104, CLOUD-SETUP-107 and CLOUD-SETUP-145 in cloud-setup.md cover apps on the shared address.
  Given the cloud answers on the custom domain "cloud.example.com" and on its cloudfront.net address, and "dice" has its own address
  When a member opens the cloud's cloudfront.net address followed by "/apps/dice/scores?week=3"
  Then the browser lands on "https://dice.cloud.example.com/apps/dice/scores?week=3"
```

```gherkin
@cloud
Scenario: [ACCESS-236] A member signs in to an app on its own address and returns to the page they asked for
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-sign-in.test.ts › "on an app's own address > exchanges the code on the main host with the sealed verifier and hands off to the app's host"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-sign-in.test.ts › "on an app's own address > completes on the app's host with __Host- cookies at Path=/, and returns to the app"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-sign-in.test.ts › "on an app's own address > signs out through the main host and comes back to the app's host"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > an app on its own address > signs in, refreshes and signs out on the own address, in a real browser (ACCESS-236)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > an app on its own address > signs out on the own address through the managed login page's logout, and the next sign-in asks for the password (ACCESS-236, ACCESS-045)"
  Given "dice" has its own address, and a member holds no session for "dice"
  When the member opens a "dice" page, chooses Sign in, and enters the account's email and password on the managed login page
  Then the browser returns to the page the member asked for on "dice"'s own address
  And the member stays signed in there after the session refreshes, and signs out there
```

```gherkin
@cloud
Scenario Outline: [ACCESS-249] A member who follows a sign-in link that this browser did not start is not signed in on the app's own address
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-sign-in.test.ts › "on an app's own address > refuses a code from another browser's sign-in, and spends it (ACCESS-249)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-sign-in.test.ts › "on an app's own address > refuses a code on another app's host (ACCESS-249)"
  # Coverage: partial. `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-sign-in.test.ts` › "on an app's own address" › "refuses a code from another browser's sign-in, and spends it (ACCESS-249)" and "refuses a code on another app's host (ACCESS-249)" (unit, cloud, with stand-ins for the edge's own-address marking and the hand-off table). No test drives the refusal through the edge or a real browser.
  # Note: The member's own sign-in link stays tied to the browser that started it, so a person who sends a member a hand-off link cannot sign the member in as that person.
  Given "dice" and "notes" each have their own address, and a member holds no session for either
  When the member opens <link> on <address>
  Then the member is not signed in there, and sees that the sign-in does not match the one this browser started
  And the link signs nobody in afterwards

  Examples:
    | link                                                  | address               |
    | the hand-off link from another person's "dice" sign-in | "dice"'s own address  |
    | the hand-off link from the member's own "dice" sign-in | "notes"'s own address |
```

```gherkin
@cloud
Scenario Outline: [ACCESS-250] A member whose sign-in on an app's own address took too long is asked to start again
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-sign-in.test.ts › "on an app's own address > refuses an expired state (ACCESS-250)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-sign-in.test.ts › "on an app's own address > refuses a code after its 60 seconds (ACCESS-250)"
  # Coverage: partial. `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-sign-in.test.ts` › "on an app's own address" › "refuses an expired state (ACCESS-250)" and "refuses a code after its 60 seconds (ACCESS-250)" (unit, cloud, with stand-ins for the clock, the edge's own-address marking and the hand-off table). No test drives the refusal through the edge or a real browser.
  Given "dice" has its own address, and a member started signing in to "dice" there
  When <delay>
  Then the member is not signed in, and sees that the sign-in expired and should start again

  Examples:
    | delay                                                                                    |
    | the member finishes on the managed login page more than ten minutes after starting       |
    | the browser reaches "dice"'s own address more than a minute after the managed login page |
```

```gherkin
@cloud
Scenario: [ACCESS-520] A member whose sign-in on an app's own address cannot reach the cloud's database is asked to start again
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-sign-in.test.ts › "on an app's own address > asks for a new sign-in, not a repeat, when no database connection opens after the code is spent (ACCESS-520)"
  # Coverage: partial. The test stands in for the database and the managed login page; no test drives the page in a real browser.
  # Note: The page reads "The cloud isn't answering. Start the sign-in again."
  Given "dice" has its own address, and a member started signing in to "dice" there
  And no connection to the cloud's database opens
  When the member finishes on the managed login page
  Then the member is not signed in, and sees that the cloud is not answering and the sign-in should start again
  And the page links back to "dice"
```

```gherkin
@cloud
Scenario: [ACCESS-237] An app developer's page script gets nothing from another app's own address with the member's session
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/session-authorizer.test.ts › "a request from another site's page (ACCESS-237) > is refused when a sibling app's page sends it with the member's cookie"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/session-authorizer.test.ts › "a request from another site's page (ACCESS-237) > passes as a followed link, which writes nothing and whose answer the page cannot read"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > an app on its own address > refuses the member's cookie on a request from a sibling app's page (ACCESS-237)"
  # Coverage: partial. No test drives a real browser page.
  # Note: A link or a form that takes the member to "dice"'s own address still opens "dice" signed in, because the member then navigates there.
  Given "dice" and an app developer's app each have their own address, and a member is signed in to both
  When the app developer's page script sends a request to "dice"'s own address, with the browser's cookies, for "dice"'s data
  Then the request is refused
  And the script receives none of "dice"'s data
```

```gherkin
@cloud
Scenario: [ACCESS-248] An app developer's page script on the cloud's shared address gets nothing from an app with its own address with the member's session
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "on the cloud's main address > removes the cookies from an own-address app's requests there, so a shared-address page cannot use them (ACCESS-248)"
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "on the cloud's main address > sends a sign-in for an own-address app to its own address, query kept (ACCESS-248)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > an app on its own address > refuses the member's main-address cookie on a request from a shared-address page (ACCESS-248)"
  # Coverage: partial. No test drives a real browser page.
  # Note: Phones, devices and MCP clients send a bearer token rather than cookies, so they keep reaching "dice" on the cloud's main address.
  Given "dice" has its own address, and an app developer's app runs on the cloud's shared address
  And a member signed in to "dice" on the cloud's main address before "dice" got its own address, and is signed in to the app developer's app
  When the app developer's page script sends a request to "dice" on the cloud's main address, with the browser's cookies, for "dice"'s data
  Then the request carries no session of the member's
  And the script receives none of "dice"'s data
  And a member who starts signing in to "dice" on the cloud's main address signs in on "dice"'s own address instead
```

```gherkin
@cloud
Scenario: [ACCESS-238] An app developer's pages cannot read another app's offline copy or browser storage
  # Intent: confirmed
  Given "dice" has its own address and keeps an offline copy in a member's browser
  And an app developer's app runs on its own address or on the cloud's shared address
  When the app developer's pages read the browser's storage
  Then the pages find none of "dice"'s stored data
```

```gherkin
@cloud
Scenario: [ACCESS-239] A member's session on an app's own address ignores a cookie that another app's pages planted
  # Intent: confirmed
  # Test: packages/app-client/__tests__/auth-session.test.ts › "an app on its own address > ignores a plain sk_token on the app's own address, as another app's page could plant it"
  # Test: packages/app-client/__tests__/auth-session.test.ts › "an app on its own address > acts as the member, not the planter, when both a planted and a real cookie arrive"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/session-authorizer.test.ts › "on an app's own address (STA-95) > refuses a plain sk_token, which another app's page could plant on the parent domain"
  # Test: packages/app-client/__tests__/cookie-reader.test.ts › "the value > is the one that the shared table names, also in the browser's order, which the gateway alone keeps"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/session-authorizer.test.ts › "readCookie > reads both token names by the shared table of headers"
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "the cookies of a request, by the shared table of headers > pass a navigation only with the name of its address"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > an app on its own address > ignores a plain sk_token on the own address, as a planted cookie would be (ACCESS-239)"
  # Coverage: partial. The browser's refusal of a planted `__Host-` cookie comes from the spike, not from a test.
  Given "dice" and another app each have their own address, and a member is signed in to "dice"
  And the other app's pages set a cookie for the whole "cloud.example.com" domain under the name of a session cookie
  When the member opens "dice"
  Then "dice" shows the member's own data
  And the planted cookie neither signs the member out nor signs the member in as anyone else
```

```gherkin
@cloud
Scenario: [ACCESS-893] A member who is signed out of an app stays signed out beside a planted cookie with a similar name
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "the cookies of a request, by the shared table of headers > reach an app on its own address without a sign-in planted under a similar name, on every path (ACCESS-893)"
  # Coverage: partial. No test sends the planted cookie through a real cloud.
  Given "dice" and another app each have their own address, and a member is signed out of "dice"
  And the other app's pages set a cookie for the whole "cloud.example.com" domain that holds another person's sign-in, under a name that only resembles the name of "dice"'s session cookie
  When the member opens "dice"
  Then "dice" does not sign the member in
  And "dice" shows none of the other person's data
```

```gherkin
@cloud
Scenario: [ACCESS-247] An app developer's page cannot show another app's pages inside a frame
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/cloudfront-distribution.test.ts › "the frame header (ACCESS-247) > tells browsers to show a page only inside a frame from its own address, and keeps a stricter header the origin sends"
  # Test: packages/admin-installer/__tests__/cloudfront-distribution.test.ts › "the frame header (ACCESS-247) > sets it on every behavior that can answer a page, and not on the signed file bytes"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > an app on its own address > tells the browser to show the app's pages in no frame from another address (ACCESS-247)"
  # Coverage: partial. No test frames a page in a real browser.
  # Note: A page may still frame pages from its own address. An app that sends its own frame header keeps it.
  Given "dice" has its own address, and a member is signed in to "dice"
  And an app developer's app runs on its own address or on the cloud's shared address
  When the app developer's page loads a "dice" page inside a frame
  Then the browser shows nothing of "dice" in the frame
  And "dice" opens as usual when the member visits it directly
```

### Addresses that hold a step up

A step up is a segment `..` in the path of an address, which programs read as "the folder above". A cloud's addresses hold none.

```gherkin
@cloud
Scenario Outline: [ACCESS-1170] A visitor who asks for an address that holds a step up finds nothing
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "an address that holds a step up > answers 404 in every spelling, on every host (ACCESS-1170, ACCESS-1171)"
  # Test: packages/admin-installer/__tests__/cloudfront-distribution.test.ts › "every way from the edge to the gateway > answers 404 to an address that holds a step up (ACCESS-1170) or is too long (ACCESS-1175)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > the edge answers 404 to an address that holds a step up, and passes every other name (ACCESS-1170)"
  # Note: Browsers resolve a plain step up before they send an address, so a person who types one lands on the resolved address.
  Given a cloud with an installed app
  When a visitor sends a request for one of the app's addresses with a step up in it, written <spelling>
  Then the visitor gets the status 404 with the text "Not found"

  Examples:
    | spelling                                       |
    | as two dots                                    |
    | with its dots or slashes percent-encoded       |
    | with its dots or slashes encoded several times |
    | with a backslash in place of a slash           |
    | with a space or a control character inside     |
```

```gherkin
@cloud
Scenario Outline: [ACCESS-1171] A visitor finds nothing at an address that holds a step up, on every address of the cloud
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "an address that holds a step up > answers 404 in every spelling, on every host (ACCESS-1170, ACCESS-1171)"
  # Coverage: partial. No test sends such an address to an app's own address on a real cloud.
  Given a cloud answers on the custom domain "cloud.example.com", and "dice" has its own address
  When a visitor sends a request for <address> with a step up in it
  Then the visitor gets the status 404 with the text "Not found"

  Examples:
    | address                                             |
    | an app's page on the cloud's main address           |
    | an app's page on the cloud's cloudfront.net address |
    | a page of "dice" on its own address                 |
    | a public link's file                                |
    | the page of a public link                           |
    | the start of a sign-in                              |
```

```gherkin
@cloud
Scenario Outline: [ACCESS-1172] A member opens an app's page whose address holds the name <name>
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "an address that holds a step up > is no name that only holds dots, percent signs, backslashes or other scripts (ACCESS-1172)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > the edge answers 404 to an address that holds a step up, and passes every other name (ACCESS-1170)"
  # Coverage: partial. The tests show that the edge passes the address on unchanged. No test opens such a page in an app.
  # Note: The gateway refuses each address with an encoded percent sign that encodes nothing further, so a page for a file named "100%.jpg" answers 400. The edge passes such an address on.
  Given a member is signed in to a cloud app that writes a file's name into the address of the file's page
  And the member has a file named "<name>"
  When the member opens the file's page
  Then the app shows the file

  Examples:
    | name           |
    | a..b.js        |
    | wait...        |
    | AC\\DC.jpg      |
    | a+b c.txt      |
    | 夏の写真..jpg  |
    | 85 times "写"  |
```

```gherkin
@cloud
Scenario Outline: [ACCESS-1174] A member finds nothing at a page whose address holds a name with the code of a dot, a slash or a percent sign
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "an address that holds a step up > shares its answer with a name that holds the code of a dot, a slash or a percent sign (ACCESS-1174)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > the edge answers 404 to an address that holds a step up, and passes every other name (ACCESS-1170)"
  # Note: The rule refuses such a name although it holds no step up. An app that puts an ID into the address avoids this.
  Given a member is signed in to a cloud app that writes a file's name into the address of the file's page
  And the member has a file named "<name>"
  When the member opens the file's page
  Then the member gets the status 404 with the text "Not found"

  Examples:
    | name        |
    | 100%25.jpg  |
    | 50%30.txt   |
    | a%2Fb.txt   |
```

```gherkin
@cloud
Scenario Outline: [ACCESS-1175] A visitor who asks for an address of more than 2,000 characters finds nothing
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "an address that holds a step up > gets the same answer as an address of more than 2,000 characters, whatever the query holds (ACCESS-1175)"
  # Test: packages/admin-installer/__tests__/cloudfront-distribution.test.ts › "every way from the edge to the gateway > answers 404 to an address that holds a step up (ACCESS-1170) or is too long (ACCESS-1175)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > the edge answers 404 to an address that holds a step up, and passes every other name (ACCESS-1170)"
  # Note: The length counts the path as sent, percent encoding included and the query left out. An encoded Japanese letter takes nine characters.
  Given a cloud with an installed app
  When a visitor sends a request for one of the app's addresses whose path has <length> characters
  Then <answer>

  Examples:
    | length | answer                                                    |
    | 2,000  | the cloud answers as for a shorter address                |
    | 2,001  | the visitor gets the status 404 with the text "Not found" |
```

```gherkin
@cloud
Scenario: [ACCESS-1173] An app developer's server receives no address that holds a step up
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/cloudfront-distribution.test.ts › "every way from the edge to the gateway > answers 404 to an address that holds a step up (ACCESS-1170) or is too long (ACCESS-1175)"
  # Note: The rule stands in the cloud and needs no code in the app.
  Given an app developer's app is installed in a cloud
  When a visitor or another app's page sends a request for one of the app's addresses with a step up in it
  Then the sender gets the status 404
  And the app's server receives no request
```

### Guarding an app's own routes (app developer)

```gherkin
@cloud
Scenario: [ACCESS-052] An app developer reaches the declared public paths and the platform defaults without a session
  # Intent: confirmed
  Given an app developer declares a public path in the app's origin gate
  When the app developer asks, from a signed-out browser, for the app root, a file under "/_immutable/", the runtime config, the sign-in page, the session routes, or the declared path
  Then the app developer receives each answer without signing in
```

```gherkin
@cloud
Scenario: [ACCESS-053] An app developer gets a sign-in page or a 401 on every undeclared path, server-rendered routes included
  # Intent: confirmed
  Given an app developer declares no public paths beyond the defaults
  When the app developer asks, from a signed-out browser, for an undeclared API path or an undeclared server-rendered page
  Then a document request lands on the app's sign-in page
  And a script request receives a 401 with "Not authenticated"
```

```gherkin
@cloud
Scenario: [ACCESS-054] An app developer gets a 401 from the data proxy for a signed-out cloud request, which the proxy never signs
  # Intent: confirmed
  # Note: An app developer may supply its own unauthenticated answer in place of the 401.
  Given an app developer builds the app's data proxy with a session check
  When the app developer sends a signed-out request through the proxy in the cloud
  Then the app developer receives a 401
  And the request never reaches the data server with the app's signature
```

```gherkin
@cloud
Scenario: [ACCESS-055] An app developer receives a signed-in member's records through the data proxy
  # Intent: confirmed
  Given a member is signed in to an app developer's app whose data proxy uses a session check
  When the app's page asks the proxy for the member's records
  Then the app receives the member's records
  And a session renewed mid-request reaches the browser as a refreshed cookie
```

```gherkin
@local
Scenario: [ACCESS-056] An app developer gets no sign-in gate on the local surface by default
  # Intent: confirmed
  # Note: Starkeep apps are local-first; a sign-in buys sync only.
  Given an app developer's app runs on a member's computer with a session-checked data proxy and an origin gate
  When the app developer opens the app on that computer with no sign-in
  Then the app shows the computer's local data
  And the app's requests carry no member's sign-in token
```

```gherkin
@local
Scenario: [ACCESS-057] An app developer turns on a sign-in gate on the local surface too
  # Intent: confirmed
  Given an app developer turns off anonymous local access in the app's session check
  When the app developer sends a request with no session through the local data proxy
  Then the app developer receives a 401
```

```gherkin
@local @cloud
Scenario: [ACCESS-058] An app developer forwards requests through an anonymous proxy with no end-user check
  # Intent: confirmed
  # Note: In the cloud the data server still demands a member's sign-in (ACCESS-049), so an anonymous cloud proxy gets no data.
  Given an app developer declares the data proxy anonymous
  When the app developer sends a request with no session through the proxy
  Then the app's request goes ahead without any member's sign-in
```

```gherkin
@local @cloud
Scenario: [ACCESS-059] An app developer finds the data proxy refusing another site's writes, while a link from another site still opens the app
  # Intent: confirmed
  Given an app developer's app is open in a browser beside another site
  When the app developer posts a form, or sends a cross-site or same-site request, to the app's data proxy from the other site's page
  Then the request fails with a 403
  When the app developer follows a link from the other site to the app
  Then the app opens normally
```

```gherkin
@cloud
Scenario: [ACCESS-060] An app developer probes, refreshes, reads the ID token, and signs out through the session routes
  # Intent: confirmed
  Given an app developer mounts the app client's session routes
  When the app's page probes the session, refreshes it, asks for the ID token, and signs out
  Then the probe reports signed in or signed out without an error
  And a refresh with a live session cookie issues a fresh token cookie, and a spent one clears both cookies
  And an anonymous request for the ID token receives a 401
  And sign-out clears both cookies and names the platform's sign-out page
  And an unknown session action receives a 404
```

```gherkin
@cloud
Scenario: [ACCESS-061] An app developer finds the session routes refusing a foreign origin's refresh or sign-out, on a custom domain too
  # Intent: confirmed
  Given an app developer's app is served on its CloudFront name and on a custom domain
  When the app developer sends a refresh or a sign-out to the app's session routes from a page on a foreign origin
  Then the request is refused
  And a refresh or sign-out from either of the deployment's own hosts succeeds
```

## The cloud operator's sign-in on a computer

A cloud operator signs in once on a computer, on the managed login page in the browser. admin-web, the `starkeep` command, and the installer scripts on that computer share the one sign-in. No Starkeep page or command ever asks for the password.

### Signing in and out

```gherkin
@local @cloud
Scenario: [ACCESS-195] A cloud operator who signs in from the terminal is signed in to admin-web too, without typing a password into Starkeep
  # Intent: confirmed
  # Test: packages/cli/__tests__/login.test.ts › "starkeep login --admin > signs in on the page, asking for the password, and keeps the session admin-web shares (ACCESS-195)"
  # Coverage: partial. `packages/cli/__tests__/login.test.ts` › "signs in on the page, asking for the password, and keeps the session admin-web shares (ACCESS-195)" (unit, local, fake pool). The test plays the browser, so no test checks the page's closing text in a real browser.
  # Note: The terminal never reads a password. The sign-in page asks for a new password at an account's first sign-in.
  Given this computer's cloud setup is done through the stack outputs step
  When the cloud operator runs "starkeep login --admin"
  Then the browser opens the sign-in page, and the terminal says "Sign in on this page; it returns here when you finish:" with the page's address
  When the cloud operator signs in on the page with an account that has cloud operator rights
  Then the browser tab says "You can close this tab and return to the terminal."
  And the terminal says "Signed in as the admin (<email>). admin-web uses the same sign-in."
  And admin-web's cloud sections then open without a sign-in
```

```gherkin
@local @cloud
Scenario: [ACCESS-196] A cloud operator who signs in in admin-web can run cloud commands in the terminal without signing in again
  # Intent: confirmed
  # Note: Coverage before the migration: No test runs an installer script after an admin-web sign-in.
  Given the cloud operator signed in on admin-web's sign-in page
  When the cloud operator runs "starkeep install dice --cloud" or an installer script on the same computer
  Then the command acts as the signed-in cloud operator
  And the command asks for no sign-in
```

```gherkin
@local
Scenario: [ACCESS-197] A cloud operator sees in the status who is signed in as the admin and until when
  # Intent: confirmed
  # Test: packages/cli/__tests__/login.test.ts › "starkeep login --admin > shows the admin session and when it ends in the status (ACCESS-197)"
  # Note: Coverage before the migration: `packages/cli/__tests__/login.test.ts` › "shows the admin session and when it ends in the status (ACCESS-197)" (unit, local, fake pool).
  # Note: The time is twelve hours after the last cloud action, and never later than a day after the sign-in (ACCESS-198). A computer whose admin session ended shows "ADMIN signed out". A computer that joined no cloud shows no ADMIN line.
  Given the cloud operator signed in as the admin on this computer
  When the cloud operator runs "starkeep status"
  Then the output shows "ADMIN     signed in as <email> until <time>"
```

```gherkin
@local @cloud
Scenario: [ACCESS-198] A cloud operator who leaves the computer's admin session unused for twelve hours must sign in again
  # Intent: confirmed
  # Test: packages/operator/__tests__/admin-session.test.ts › "the admin session > ends after twelve idle hours, revoking the token"
  # Test: packages/operator/__tests__/admin-session.test.ts › "the admin session > stays alive while it is used within the idle window"
  # Test: packages/operator/__tests__/admin-session.test.ts › "the admin session > ends a day after its sign-in however often it is used, as the pool's one-day refresh token does"
  # Test: packages/aws-bootstrap/__tests__/bootstrap-template.test.ts › "the admin client's tokens > issues one-day refresh tokens, revocable one at a time"
  # Note: Coverage before the migration: `packages/operator/__tests__/admin-session.test.ts` › "ends after twelve idle hours, revoking the token", "stays alive while it is used within the idle window" and "ends a day after its sign-in however often it is used, as the pool's one-day refresh token does" (unit, fake pool).
  # Note: The pool limits the admin sign-in to one day as well, so a copy of the session taken from this computer stops working within a day, whatever happens here. A session a day old ends with "The admin session ended a day after its sign-in. Sign in again." The limit reaches a deployment with its next bootstrap update.
  Given the cloud operator signed in as the admin on this computer
  And twelve hours passed with no cloud action in admin-web or the terminal
  When the cloud operator starts a cloud action
  Then the cloud operator is told "The admin session ended after 12 hours without use. Sign in again."
  And each cloud action within twelve hours of the last one keeps the session going, up to a day after the sign-in
```

```gherkin
@local @cloud
Scenario: [ACCESS-199] A cloud operator who signs out in the terminal is signed out of admin-web too
  # Intent: confirmed
  # Test: packages/cli/__tests__/login.test.ts › "starkeep login --admin > signs out at the pool and on disk"
  # Test: packages/cli/__tests__/login.test.ts › "starkeep login --admin > signs in on the page, asking for the password, and keeps the session admin-web shares (ACCESS-195)"
  # Test: apps/admin-web/__tests__/auth-routes.test.ts › "GET /auth/start > sends the browser to the managed login page for the admin client, with PKCE"
  # Coverage: partial. `apps/admin-web/__tests__/auth-routes.test.ts` › "sends the browser to the managed login page for the admin client, with PKCE" (unit, local, fake pool). No test checks that the real managed login page honors the password prompt.
  # Note: When no admin session is open, the output says "No admin session was open here." When the pool cannot be reached, the session still ends on this computer, and the output says "Signed out as the admin on this computer. The pool did not confirm that it revoked the sign-in." The sync sign-in keeps the page's remembered account.
  Given the cloud operator is signed in as the admin on this computer
  When the cloud operator runs "starkeep logout --admin"
  Then the output says "Signed out as the admin."
  And admin-web's cloud sections then ask the cloud operator to sign in
  And the old sign-in no longer works anywhere
  And the next admin sign-in, in the terminal or in admin-web, asks for the password on the sign-in page, even though the page remembers the account
```

```gherkin
@local
Scenario: [ACCESS-200] A local operator whose account lacks cloud operator rights cannot sign in as the admin from the terminal
  # Intent: confirmed
  # Test: packages/cli/__tests__/login.test.ts › "starkeep login --admin > refuses an account without admin rights, and opens no session (ACCESS-200)"
  # Note: Coverage before the migration: `packages/cli/__tests__/login.test.ts` › "refuses an account without admin rights, and opens no session (ACCESS-200)" (unit, local, fake pool).
  Given the local operator holds an account that can use apps but has no cloud operator rights
  When the local operator runs "starkeep login --admin" and signs in on the page with that account
  Then the terminal says "This account has no admin rights on this cloud. Ask an admin to make you one."
  And the command exits with status 1, and no admin session opens on the computer
```

```gherkin
@local @cloud
Scenario: [ACCESS-201] A cloud operator whose admin rights were removed must sign in with an account that still has them
  # Intent: confirmed
  # Test: packages/operator/__tests__/admin-session.test.ts › "the admin session > ends the session when the account lost its admin rights, and mints nothing (ACCESS-201)"
  # Note: Coverage before the migration: `packages/operator/__tests__/admin-session.test.ts` › "ends the session when the account lost its admin rights, and mints nothing (ACCESS-201)" (unit, fake pool).
  Given the cloud operator signed in as the admin on this computer
  And another cloud operator then removed the account's cloud operator rights
  When the cloud operator starts a cloud action on this computer
  Then the cloud operator is told "This account is no longer an admin of this cloud."
  And the action does not run
```

```gherkin
@local @cloud
Scenario: [ACCESS-202] A cloud operator whose account was signed out of all devices must sign in again on the computer
  # Intent: confirmed
  # Test: packages/operator/__tests__/admin-session.test.ts › "the admin session > asks for a sign-in when the pool ended the session"
  # Note: Coverage before the migration: `packages/operator/__tests__/admin-session.test.ts` › "asks for a sign-in when the pool ended the session" (unit, fake pool).
  Given the cloud operator signed in as the admin on this computer
  And another cloud operator signed the account out of all devices
  When the cloud operator starts a cloud action on this computer
  Then the cloud operator is told "The admin session was ended at the pool. Sign in again."
  And the action does not run
```

```gherkin
@local
Scenario: [ACCESS-203] A cloud operator keeps the computer's admin session out of reach of the computer's other accounts
  # Intent: confirmed
  # Test: packages/operator/__tests__/admin-session.test.ts › "the admin session > is written by a sign-in, readable by its owner only"
  Given the cloud operator signed in as the admin on a computer
  When the cloud operator looks for the admin session from another account on the same computer
  Then the other account cannot read the admin session file
```

### Sign-in problems

```gherkin
@local
Scenario: [ACCESS-205] A cloud operator who does not finish the sign-in within five minutes is told the time ran out
  # Intent: confirmed
  # Test: packages/cli/__tests__/login.test.ts › "starkeep login --admin > says the time ran out when no sign-in arrives (ACCESS-205)"
  # Note: Coverage before the migration: `packages/cli/__tests__/login.test.ts` › "says the time ran out when no sign-in arrives (ACCESS-205)" (unit, local), with a shortened wait.
  When the cloud operator runs "starkeep login --admin" and does not finish the sign-in within five minutes
  Then the terminal says "No sign-in arrived before the time ran out."
  And the command exits with status 1, and no admin session opens
```

```gherkin
@local
Scenario: [ACCESS-206] A cloud operator whose sign-in port is taken is told to stop the program that holds it
  # Intent: confirmed
  # Test: packages/operator/__tests__/admin-session.test.ts › "waitForCallback > names a port another program holds"
  # Coverage: partial. No test runs "starkeep login --admin" on a held port.
  Given another program on the computer listens on port 47615
  When the cloud operator runs "starkeep login --admin"
  Then the terminal says "Port 47615 is in use, so the sign-in cannot return here. Stop the program that holds it and try again."
  And no browser opens
```

```gherkin
@local
Scenario: [ACCESS-207] A cloud operator whose sign-in page reports an error sees it in the terminal
  # Intent: confirmed
  # Test: packages/operator/__tests__/admin-session.test.ts › "waitForCallback > rejects with the page's error"
  # Coverage: partial. No test runs the command with an error from the page.
  When the cloud operator runs "starkeep login --admin" and the sign-in page returns an error, such as a cancelled sign-in
  Then the terminal says "The sign-in page answered: <error>"
  And no admin session opens
```

```gherkin
@local
Scenario: [ACCESS-208] A cloud operator whose admin-web runs on another port is told to sign in from the terminal
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/auth-routes.test.ts › "GET /auth/start > refuses on a port Cognito does not return to, and says to use the CLI"
  # Note: The sign-in page returns only to addresses the bootstrap stack lists, which name port 3000.
  Given admin-web runs on a port other than 3000
  When the cloud operator opens a sign-in in admin-web
  Then admin-web says "Browser sign-in returns to admin-web on port 3000, and this admin-web runs on port <port>. Sign in with `starkeep login` in a terminal instead."
  And admin-web offers no sign-in button
```

```gherkin
@local
Scenario: [ACCESS-209] A cloud operator whose sign-in in admin-web fails sees why after the browser returns
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-setup-navigation.test.tsx › "signing in on the wizard > shows why a sign-in did not finish, such as an account outside starkeep-admins"
  # Coverage: partial. No test reloads the page.
  When the cloud operator signs in from admin-web and the sign-in fails, such as with an account that lacks cloud operator rights
  Then the browser returns to admin-web, which shows "Sign-in did not finish: <reason>" with a "Dismiss" button
  And a reload of the page does not show the notice again
```

```gherkin
@local
Scenario: [ACCESS-210] A cloud operator who signs in from the terminal before the stack outputs are recorded is told to finish that step
  # Intent: confirmed
  # Test: packages/cli/__tests__/login.test.ts › "starkeep login --admin > asks for the stack outputs when the configuration names no sign-in page (ACCESS-210)"
  Given this computer's configuration holds no CognitoDomain stack output
  When the cloud operator runs "starkeep login --admin"
  Then the terminal says "The admin sign-in needs the CognitoDomain output, which admin-web's Stack outputs step saves. A bootstrap stack from before the managed sign-in page has no such output: update it first with `starkeep update --platform --bootstrap`."
  And no browser opens
```

```gherkin
@local @cloud
Scenario: [ACCESS-227] A cloud operator whose bootstrap stack predates the browser sign-in is told to update the stack before anyone waits on the page
  # Intent: confirmed
  # Test: packages/cli/__tests__/login.test.ts › "starkeep login --admin > names the old bootstrap stack when the page refuses the sign-in, before anyone waits"
  # Test: apps/admin-web/__tests__/auth-routes.test.ts › "GET /auth/start > names the old bootstrap stack when the login page refuses the sign-in"
  # Coverage: partial. `packages/cli/__tests__/login.test.ts` › "names the old bootstrap stack when the page refuses the sign-in, before anyone waits" and `apps/admin-web/__tests__/auth-routes.test.ts` › "names the old bootstrap stack when the login page refuses the sign-in" (unit, local, fake login page). No test runs against an old stack.
  # Note: The command asks the managed login page about the sign-in before it opens the browser. A page that cannot be reached skips the check, and the browser shows what happened.
  Given the deployment's bootstrap stack was created before the browser sign-in, so its sign-in clients list no callback address
  When the cloud operator runs "starkeep login --admin", or signs in from admin-web
  Then the cloud operator is told "The managed login page refused this sign-in (redirect_mismatch). A bootstrap stack from before the browser sign-in lists no callback address for it. Update the stack with `starkeep update --platform --bootstrap`, which needs the AWS account owner's credentials, then sign in again."
  And no sign-in page waits in the browser
  And after the stack update the same sign-in works
```

```gherkin
@local @cloud
Scenario: [ACCESS-228] A cloud operator who signs in as the admin with another account is told whose session the sign-in replaced
  # Intent: confirmed
  # Test: packages/cli/__tests__/login.test.ts › "starkeep login --admin > says whose session a sign-in with another admin account replaces"
  # Note: Coverage before the migration: `packages/cli/__tests__/login.test.ts` › "says whose session a sign-in with another admin account replaces" (unit, local, fake pool).
  Given "ana@example.com" holds the admin session on this computer
  When the cloud operator runs "starkeep login --admin" and signs in as "ben@example.com"
  Then the terminal says "Signed in as the admin (ben@example.com). admin-web uses the same sign-in." and "This replaces ana@example.com's admin session on this computer."
  And ana@example.com's session no longer works at the pool
```

## Signing in a computer

A local operator signs a computer in through admin-web's This Machine section or with `starkeep login --sync`, on the sign-in page in the browser. The computer's local data server keeps the sign-in and presents it on every call to the cloud. Joining a cloud by address belongs to [local-data-server.md](local-data-server.md).

### Signing in and out

```gherkin
@local @cloud
Scenario: [ACCESS-062] A local operator signs a joined computer in on the sign-in page
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/this-machine-section.test.tsx › "a signed-out machine > sends the person to the managed login page to sign in, and asks for no password"
  # Coverage: partial. No test signs in on a real page.
  Given the local operator's computer has joined the deployment by its address
  When the local operator clicks "Sign in to sync" in admin-web's This Machine section
  And the local operator signs in on the sign-in page that opens with an account's email and password
  Then the browser returns to admin-web, and the This Machine section shows the computer signed in as the account's email
  And the computer starts syncing the account's library
  And no page of admin-web asked for the password
```

```gherkin
@local
Scenario: [ACCESS-063] A local operator must join a cloud before signing a computer in
  # Intent: confirmed
  Given the local operator's computer has not joined any cloud
  When the local operator opens admin-web's This Machine section
  Then the section offers the cloud address field and no sign-in form
  And a sign-in that the local operator sends to the computer's local data server by another route answers "Join a cloud first"
  And the computer stays signed out
```

```gherkin
@local
Scenario: [ACCESS-064] A local operator who enters a wrong password stays on the sign-in page, and the computer stays signed out
  # Intent: confirmed
  # Note: Coverage before the migration: The wrong-password answer belongs to the managed login page, which no test drives.
  Given the local operator's computer has joined a cloud
  When the local operator clicks "Sign in to sync" and enters a wrong password on the sign-in page
  Then the sign-in page says the password is wrong and asks again
  And the This Machine section still shows the computer signed out
```

```gherkin
@local
Scenario: [ACCESS-065] A local operator who signs in with a temporary password chooses a new password on the sign-in page
  # Intent: confirmed
  # Note: Coverage before the migration: The new-password page belongs to the managed login page, which no test drives.
  Given a cloud operator created an account, and the local operator holds the emailed temporary password
  When the local operator clicks "Sign in to sync" and signs in on the sign-in page with the temporary password
  Then the sign-in page asks the local operator to choose a new password
  When the local operator enters a new password that the pool's policy accepts
  Then the browser returns to admin-web, and the computer signs in
```

```gherkin
@local @cloud
Scenario: [ACCESS-066] A member syncs a computer with its sign-in alone
  # Intent: confirmed
  Given a local operator signed the member's computer in
  And the computer holds no app secret and no AWS credentials for the cloud
  When the member adds a photo to the computer's library
  Then the photo appears in the member's cloud library after the next sync
```

```gherkin
@local @cloud
Scenario: [ACCESS-067] A member sees the cloud's records in Drive on a signed-in computer
  # Intent: confirmed
  Given a local operator signed the member's computer in
  When the member opens Drive's view of the cloud's records on the computer
  Then Drive lists the member's records held in the cloud
```

```gherkin
@local @cloud
Scenario: [ACCESS-068] A local operator who signs a computer out stops its sync at once and ends the old sign-in
  # Intent: confirmed
  Given the local operator's computer is signed in and syncing
  When the local operator signs the computer out in admin-web
  Then the This Machine section shows the computer signed out
  And a record added afterwards stays on the computer
  And the old sign-in no longer works anywhere
```

```gherkin
@local @cloud
Scenario: [ACCESS-069] A local operator who signs a computer in again keeps syncing and ends the earlier sign-in
  # Intent: confirmed
  Given the local operator's computer is signed in
  When the local operator signs the computer in again with the same account
  Then the computer keeps syncing under the new sign-in
  And the earlier sign-in no longer works anywhere
```

```gherkin
@local
Scenario: [ACCESS-070] A local operator keeps the computer's sign-in out of reach of the computer's other accounts
  # Intent: confirmed
  Given the local operator signed a computer in
  When the local operator looks for the sign-in from another account on the same computer
  Then the other account cannot read the sign-in file or list its folder
```

```gherkin
@local
Scenario: [ACCESS-071] A local operator signs a computer in to the cloud it joined, not a cloud its old settings name
  # Intent: confirmed
  Given the local operator's computer once joined one cloud and its settings still name that cloud's user pool
  And the local operator has since joined the computer to a second cloud
  When the local operator signs the computer in
  Then the sign-in uses the second cloud's accounts
  And the local operator's account on the second cloud signs in
```

```gherkin
@cloud
Scenario: [ACCESS-072] A local operator signs a computer in given only the cloud's address
  # Intent: confirmed
  Given the local operator knows the cloud's gateway address or its CloudFront address
  When the local operator joins the computer to the cloud by that address, holding no credential
  Then the local operator can sign the computer in on the sign-in page with no further settings
  And on a cloud with no device sign-in set up, the local operator sees that device sign-in is not set up
```

```gherkin
@local @cloud
Scenario: [ACCESS-211] A local operator signs a joined computer in to sync from the terminal
  # Intent: confirmed
  # Test: packages/cli/__tests__/login.test.ts › "starkeep login --sync > signs the computer in through the data server (ACCESS-211)"
  # Coverage: partial. `packages/cli/__tests__/login.test.ts` › "signs the computer in through the data server (ACCESS-211)" (unit, local), against a stand-in data server. No test checks admin-web's This Machine section.
  Given the local operator's computer has joined the deployment by its address
  When the local operator runs "starkeep login --sync" and signs in on the sign-in page that opens
  Then the terminal says "This computer syncs as <email>."
  And admin-web's This Machine section shows the computer signed in as that email
```

```gherkin
@local @cloud
Scenario: [ACCESS-212] A local operator signs a computer out of sync from the terminal
  # Intent: confirmed
  # Test: packages/cli/__tests__/login.test.ts › "starkeep logout --sync > signs a syncing computer out (ACCESS-212)"
  # Coverage: partial. `packages/cli/__tests__/login.test.ts` › "signs a syncing computer out (ACCESS-212)" (unit, local), against a stand-in data server.
  Given the local operator's computer is signed in and syncing
  When the local operator runs "starkeep logout --sync"
  Then the terminal says "This computer no longer syncs."
  And admin-web's This Machine section shows the computer signed out
```

```gherkin
@local
Scenario: [ACCESS-213] A local operator whose computer joined no cloud is told to join one before a terminal sign-in
  # Intent: confirmed
  # Test: packages/cli/__tests__/login.test.ts › "starkeep login --sync > says to join a cloud first, and opens no browser (ACCESS-213)"
  Given the local operator's computer has not joined any cloud
  When the local operator runs "starkeep login --sync"
  Then the terminal says "This computer has joined no cloud. Join one with `starkeep setup --join <address>` or in admin-web."
  And no browser opens
```

```gherkin
@local
Scenario: [ACCESS-229] A local operator whose data server is stopped is told so before a terminal sign-in opens the browser
  # Intent: confirmed
  # Test: packages/cli/__tests__/login.test.ts › "starkeep login --sync > refuses before the browser opens when the data server is stopped"
  Given the local operator's computer has joined a cloud, and its local data server is stopped
  When the local operator runs "starkeep login --sync"
  Then the terminal says "The local data server is not answering. Run `starkeep start data-server` first."
  And no browser opens
```

```gherkin
@local @cloud
Scenario: [ACCESS-230] A local operator who signs in to sync with an account other than the library's owner is told the computer does not sync
  # Intent: confirmed
  # Test: packages/cli/__tests__/login.test.ts › "starkeep login --sync > says when the library belongs to another account"
  # Coverage: partial. `packages/cli/__tests__/login.test.ts` › "says when the library belongs to another account" (unit, local), against a stand-in data server.
  Given the computer's library belongs to "ana@example.com"
  When the local operator runs "starkeep login --sync" and signs in as "ben@example.com"
  Then the terminal says "Signed in as ben@example.com, but this computer's library belongs to another account, so it does not sync." with the data server's reason
  And the command exits with status 1
  And "starkeep status" shows "SYNC      this library belongs to another account (ben@example.com)"
```

```gherkin
@local
Scenario: [ACCESS-231] A local operator who signs a computer out of sync that does not sync is told so
  # Intent: confirmed
  # Test: packages/cli/__tests__/login.test.ts › "starkeep logout --sync > says a computer that does not sync was not signed in"
  Given the local operator's computer is not signed in to sync
  When the local operator runs "starkeep logout --sync"
  Then the terminal says "This computer was not signed in to sync."
  And the command exits with status 0
```

```gherkin
@local
Scenario: [ACCESS-214] A local operator who names neither sign-in is told to pick one
  # Intent: confirmed
  # Test: packages/cli/__tests__/login.test.ts › "starkeep login --admin > needs one of --admin and --sync (ACCESS-214)"
  When the local operator runs "starkeep login" without "--admin" or "--sync"
  Then the terminal says "Name what to sign in to: --admin or --sync."
  And the command exits with status 2
```

```gherkin
@local
Scenario: [ACCESS-215] A local operator finds that a program holding an account's password cannot sign the computer in with it
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/device-sign-in.test.ts › "signing this machine in > takes no password"
  Given the local operator's computer has joined a cloud
  And a program on the computer holds an account's email and password
  When the program sends them to the computer's local data server to sign it in
  Then the program receives "Send either { code, codeVerifier, redirectUri } from the sign-in page or { refreshToken }"
  And the This Machine section still shows the computer signed out
```

### When the pool is out of reach

```gherkin
@local
Scenario: [ACCESS-073] A local operator keeps the computer's sign-in through a start while the accounts service is out of reach
  # Intent: confirmed
  Given the local operator's computer is signed in
  And the computer cannot reach the cloud's accounts service
  When the local operator starts the computer
  Then the This Machine section still shows the computer signed in
  And sync resumes once the service answers, with no new sign-in
```

```gherkin
@local
Scenario: [ACCESS-074] A local operator who signed a computer out offline finds the old sign-in ended at the next start or sign-in
  # Intent: confirmed
  Given the local operator signed a computer out while the computer was offline
  When the local operator next starts the computer with a network, or signs it in
  Then the old sign-in no longer works anywhere
  And a second offline sign-out between the two does not leave either old sign-in working
```

```gherkin
@local
Scenario: [ACCESS-075] A local operator finds the computer signed out after a restart once a cloud operator signed its account out of all devices
  # Intent: confirmed
  Given the local operator signed the computer in with a member's account
  And a cloud operator signed that member out of all devices
  When the local operator next restarts the computer
  Then the This Machine section shows the computer signed out
  And nothing added afterwards syncs until the local operator signs the computer in again
```

```gherkin
@local
Scenario: [ACCESS-076] A local operator who signs out during a sign-in refresh stays signed out
  # Intent: confirmed
  Given the local operator's computer is refreshing its sign-in
  When the local operator signs the computer out before the refresh finishes
  Then the computer stays signed out
  And a new sign-in made meanwhile stays in place
```

### Binding the library to one member

```gherkin
@local
Scenario: [ACCESS-077] A local operator who signs a computer in for the first time makes its library the account's
  # Intent: confirmed
  Given a member added photos to a computer's library before anyone signed the computer in
  When the local operator signs the computer in for the first time with the member's account, and agrees to upload its files
  Then the photos added earlier reach that account's cloud library
  And the computer's library belongs to that account from then on
```

```gherkin
@local
Scenario: [ACCESS-078] A local operator who signs the computer in again resumes sync with what was added meanwhile
  # Intent: confirmed
  Given the computer's library belongs to the local operator's account, and the local operator signed the computer out
  When the local operator signs the computer in again
  Then sync resumes and carries what was added while the computer was signed out
```

```gherkin
@local
Scenario: [ACCESS-079] A local operator cannot sign a computer in with an account other than the one its library belongs to, and sees why
  # Intent: confirmed
  # Suboptimal: The local operator has no way forward on this computer except signing in as the owner. Revisit a way to hand the library to another account after a clear warning.
  Given a computer's library belongs to a member's account
  When the local operator signs the computer in with another member's account
  Then admin-web shows "This machine's library belongs to another account. Sign in as that account to sync it."
  And none of the library's records reach the other member's cloud library
  And the computer keeps its existing sign-in state
```

```gherkin
@local
Scenario: [ACCESS-177] A local operator whose computer refused another member's account resumes sync by signing in with the owning account, without a restart
  # Intent: confirmed
  Given a sign-in with another member's account was refused on a computer whose library belongs to the local operator's account
  When the local operator signs the computer in with the owning account
  Then the computer syncs the owning account's library at once, without a restart
```

### What a computer's sign-in reaches

```gherkin
@cloud
Scenario: [ACCESS-080] A member finds Drive's records and Photos' rows in the cloud after a computer syncs
  # Intent: confirmed
  Given a member's computer is signed in
  And Photos is installed both on the computer and in the cloud
  And the member has records in Drive and rows in Photos on the computer
  When the member waits for the computer's next sync
  Then the member finds both in the cloud, in the member's own library
```

```gherkin
@cloud
Scenario: [ACCESS-081] A member finds an app's rows kept on the computer when the app is not installed in the cloud
  # Intent: confirmed
  # Note: What each channel carries belongs to sync.md.
  Given a member's computer runs an app that is not installed in the cloud
  When the member waits for the computer to sync that app's rows
  Then the app's rows stay on the computer
  And the sync status names a refusal for that app
```

```gherkin
@cloud
Scenario: [ACCESS-082] A member can use a computer's sign-in only for sync, settings, reads, and public links
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-device-token.test.ts › "deviceMayCall > asks for a notice ticket, and nothing else under that path (ACCESS-082)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-device-token.test.ts › "deviceMayCall > refuses every route beyond sync, notices, uploads, settings, reads and public links (ACCESS-082)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-device-token.test.ts › "a device token > is refused on a route outside the sync routes"
  Given a member's computer is signed in
  When the member uses the computer's sign-in for anything beyond syncing, receiving change notices, uploading, reading the deployment's settings, reading the cloud's record listing, and managing the member's public links
  Then the member's request is refused
```

```gherkin
@cloud
Scenario: [ACCESS-083] A member cannot change the platform's own files with a computer's sign-in
  # Intent: confirmed
  Given a member's computer is signed in
  When the member pushes, uploads, or deletes a file in the platform's own category with the computer's sign-in, alone or inside a batch
  Then the whole push or upload is refused
  And the deployment's settings files stay as they were
```

```gherkin
@local @cloud
Scenario: [ACCESS-267] A member's computer keeps an app's changes while the member may not use the app, and syncs them once the app is back
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-device-token.test.ts › "a device whose member may not use every app > syncs the member's files and each allowed app, and no other app"
  # Test: apps/local-data-server/__tests__/integration/app-not-allowed.test.ts › "a computer whose member may not use every app > [ACCESS-267] keeps the refused app's changes, syncs the rest, and delivers them once the app is back"
  # Coverage: partial. The tests run with short waits. No test proves the fifteen minutes.
  Given a member's computer is signed in and syncs Planner's tasks and the member's photos
  And a cloud operator removed Planner from the member's apps
  When the member adds a task in Planner on the computer fifteen minutes later
  Then Planner on the computer shows the new task
  And the task reaches none of the member's other devices
  And photos the member adds on the computer still reach the member's other devices
  When the cloud operator adds Planner to the member's apps again
  Then the task reaches the member's other computer within fifteen minutes, with no new sign-in
```

```gherkin
@local @cloud
Scenario: [ACCESS-279] A member who may use only Photos keeps syncing every file of the library on a computer
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-device-token.test.ts › "a device whose member may not use every app > syncs the member's files with no apps at all, and with no check"
  # Test: apps/local-data-server/__tests__/integration/app-not-allowed.test.ts › "a computer whose member may not use every app > [ACCESS-279] keeps syncing a file of a type that none of the member's apps handles"
  Given a member's account may use Photos only
  And the member's computer is signed in and syncs the member's library
  When the member adds a document to the library on the computer
  Then the document reaches the member's other computer
```

## Signing in on a phone

A member signs in to a phone app on the managed login page. After each sign-in the phone registers a hardware key that the platform ties to one app's declared build, and the phone signs every later request with that key. Phone apps sync without their cloud app: an app registered for its mobile surface alone still syncs.

### Phone sign-in (platform side)

```gherkin
@mobile @cloud
Scenario: [ACCESS-084] A member signs in to Photos on a phone through the system browser
  # Intent: confirmed
  Given a cloud operator installed Photos' mobile surface on the deployment
  When a member chooses Sign in in Photos on a phone
  Then the phone's system browser opens the deployment's managed login page
  And after the member signs in, the browser returns the member to Photos signed in
```

```gherkin
@cloud @mobile
Scenario: [ACCESS-085] A member signs in to a phone app whose mobile surface a cloud operator registered
  # Intent: confirmed
  # Note: Mobile-only registration belongs to app-lifecycle.md.
  Given a cloud operator registered an app's mobile surface, with or without its cloud app
  When a member signs in to the app on a phone
  Then the sign-in returns to the app
```

```gherkin
@cloud @mobile
Scenario: [ACCESS-188] A member cannot sign in to a phone app after a cloud operator removes its mobile surface
  # Intent: confirmed
  Given a cloud operator removed an app's mobile surface
  When a member signs in to the app on a phone
  Then the sign-in never returns to the app
  And the member's sign-ins to other phone apps keep working
```

```gherkin
@mobile @cloud
Scenario: [ACCESS-086] An app developer gets a not-authenticated answer for a phone token without an attested key
  # Intent: confirmed
  Given a member signed in to an app developer's phone app and the app registered no key
  When the app syncs with the token alone
  Then the sync fails as not authenticated
  And the member's cloud library receives nothing from the phone
```

### Proving which app holds the token

```gherkin
@mobile @cloud
Scenario: [ACCESS-087] An app developer registers a phone's hardware key attested to the app's declared build
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-mobile-key.test.ts › "registering an attested key > registers a key attested to an app's declared build, for the token's user"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-mobile-key.test.ts › "registering an attested key > registers the same key again idempotently"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-mobile-key.test.ts › "a signed request > passes the gate for Drive's exchange"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/mobile-attestation.test.ts › "verifyAttestation > accepts a hardware key on a locked, verified device and reports the app"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/mobile-attestation.test.ts › "real phones' chains, against the ordinary build's proofs > accepts a Sony phone with a factory certificate, at Google's older root, for its own challenge alone"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/mobile-attestation.test.ts › "real phones' chains, against the ordinary build's proofs > accepts a Pixel's StrongBox, at Google's newer root, for its own challenge alone"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/mobile-attestation.test.ts › "real phones' chains, against the ordinary build's proofs > accepts a Pixel on Android 17, at Google's newer root, for its own challenge alone"
  # Coverage: partial. The tests stop once the cloud admits the signed sync, and no test syncs a library with a real phone's key.
  Given a member signed in to an app developer's phone app on a locked, verified phone
  When the app registers a hardware-backed key attested with the new sign-in
  Then the app syncs the member's data with that key
  And registering the same key again succeeds without a second key
```

```gherkin
@mobile @cloud
Scenario Outline: [ACCESS-088] An app developer cannot register a key from an unlocked, unverified, or software-only device, or a chain that does not reach a pinned root
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/mobile-attestation.test.ts › "verifyAttestation > refuses a chain that is wrong in one claim, and names the claim (ACCESS-088, ACCESS-090)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/mobile-attestation.test.ts › "verifyAttestation > refuses a chain from a root it does not pin, Google's included"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/mobile-attestation.test.ts › "verifyAttestation > refuses a chain with a link out of order"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/mobile-attestation.test.ts › "verifyAttestation > refuses an intermediate out of date"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/mobile-attestation.test.ts › "verifyAttestation > refuses a lone certificate and garbage"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/mobile-attestation.test.ts › "real phones' chains, against the ordinary build's proofs > refuses a Pixel with an unlocked bootloader"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-mobile-key.test.ts › "registering an attested key > refuses an attestation that is wrong in one claim, and stores no key (ACCESS-088, ACCESS-090)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-mobile-key.test.ts › "a mobile-client token without a key > is refused on the device branch, whose client differs"
  # Note: A real Android phone with an unlocked bootloader also reports its operating system as unverified, so it fails that check before the bootloader check. The outcome holds for the row, because the scenario quotes no refusal copy.
  # Note: One exception exists: a disposable test cloud that a contributor prepared for emulators accepts an emulator's key (APP-DEV-460). No live cloud does (ACCESS-460).
  Given a member signed in to an app developer's phone app
  When the app registers a key whose attestation shows <problem>
  Then the registration fails
  And the app cannot sync until it registers an acceptable key

  Examples:
    | problem                                              |
    | an unlocked bootloader                               |
    | an unverified operating system                       |
    | a software key or an imported key                    |
    | a key that may not sign                              |
    | a challenge made for another sign-in                 |
    | a chain from a root the platform does not pin        |
    | a chain out of order, a lone certificate, or garbage |
    | an intermediate certificate out of date              |
```

```gherkin
@mobile @cloud
Scenario: [ACCESS-089] An app developer cannot register a key whose chain holds a revoked certificate
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/mobile-attestation.test.ts › "verifyAttestation > refuses a chain with a revoked certificate"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-mobile-key.test.ts › "registering an attested key > refuses a revoked certificate"
  Given a phone's attestation chain holds a certificate on Google's revocation list
  When the app developer's phone app registers its key
  Then the registration fails
```

```gherkin
@mobile @cloud
Scenario: [ACCESS-090] An app developer cannot register a key from a build that no app declared or that two apps claim
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-mobile-key.test.ts › "registering an attested key > refuses an attestation that is wrong in one claim, and stores no key (ACCESS-088, ACCESS-090)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-mobile-key.test.ts › "registering an attested key > refuses an app whose mobile build is no longer registered"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/mobile-attestation.test.ts › "appForAttestedKey > refuses an unknown package or a certificate the manifest does not list"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/mobile-attestation.test.ts › "appForAttestedKey > refuses when two apps claim the same build"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/mobile-attestation.test.ts › "verifyAttestation > refuses a chain that is wrong in one claim, and names the claim (ACCESS-088, ACCESS-090)"
  # Note: Apps that share an Android user id are refused too.
  Given the attested package or signing certificate of an app developer's phone app matches no installed app's manifest, or matches two apps
  When the app registers its key
  Then the registration fails
  And an app whose mobile build is no longer registered meets the same refusal
```

```gherkin
@mobile @cloud
Scenario: [ACCESS-091] An app developer cannot register a key with a token from any sign-in but the phone's
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-mobile-key.test.ts › "registering an attested key > refuses a token from any client but the mobile-apps client"
  Given an app developer holds a token from a cloud app, a computer, or admin-web sign-in
  When the app developer registers an attested key with that token
  Then the registration fails
```

```gherkin
@mobile @cloud
Scenario Outline: [ACCESS-460] An app developer cannot register an emulator's key on a live cloud, whatever mistake its cloud operator made
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-mobile-key.test.ts › "an emulator's key on a live cloud (ACCESS-460) > refuses the registration on a cloud whose operator made no mistake, and a prepared cloud's build accepts the same chain (ACCESS-460)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-mobile-key.test.ts › "an emulator's key on a live cloud (ACCESS-460) > refuses the registration and every request of a copied key when every setting of a prepared cloud was copied onto it (ACCESS-460)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-mobile-key.test.ts › "an emulator's key on a live cloud (ACCESS-460) > refuses the registration on a live cloud whose prefix starts with sktest, alone and with a test run's variables (ACCESS-460)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/bundle.test.ts › "the cloud data server's builds > leaves the checkout's dist.zip as it was when it builds for emulators (ACCESS-460)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/bundle.test.ts › "the cloud data server's builds > builds the ordinary build from no file of the test tools, with the genuine phone's proof alone (ACCESS-460)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/bundle.test.ts › "build.mjs, which every ordinary install runs > asks for the ordinary build, also in a shell that holds a test run's variables (ACCESS-460)"
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp > passes no other build of the cloud data server, whatever a test run's variables hold (ACCESS-460)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > the cloud refuses an Android emulator's key, however right the rest of its chain (ACCESS-460)"
  # Coverage: partial. The tier-3 step covers the cloud whose operator made no mistake. The tests of the other rows check the ordinary build and the install's input, and no test updates a real cloud after a mistake.
  # Note: A live cloud is every cloud that is not a disposable test cloud, as CLOUD-SETUP-370 defines one. A contributor can prepare a disposable test cloud for emulators (APP-DEV-460), and the rows are the mistakes that could carry the preparation over to a live cloud.
  Given a cloud operator runs a live cloud with an app developer's phone app registered
  And <the cloud operator's mistake>
  When the app developer signs in to the app on an Android emulator with a member's account, and the app registers the emulator's key
  Then the registration fails
  And the app cannot sync from the emulator

  Examples:
    | the cloud operator's mistake                                                                                                                           |
    | the cloud operator made no mistake                                                                                                                     |
    | the cloud operator copied every setting of a test cloud prepared for emulators onto the live cloud                                                     |
    | the cloud operator gave the live cloud a stack prefix that starts with `sktest`                                                                        |
    | the cloud operator updated the live cloud from a shell that still holds a test run's environment variables                                             |
    | the cloud operator updated the live cloud from a checkout that last prepared a test cloud for emulators                                                |
    | the live cloud's stack prefix starts with `sktest`, and the cloud operator updated it from a shell that still holds a test run's environment variables |
```

```gherkin
@mobile @cloud
Scenario: [ACCESS-461] An app developer's emulator loses its access to a test cloud at the cloud's next ordinary update
  # Intent: confirmed
  # Test: e2e-aws/src/emulator-cloud.test.ts › "a test cloud prepared for Android emulators, on a real AWS account > ends the acceptance at the next ordinary update of the platform (ACCESS-461)"
  # Test: packages/operator/__tests__/deployment-state.test.ts › "comparePlatform > needs a deploy after a deploy recorded without a fingerprint, as a test cloud's preparation for emulators records it (ACCESS-461)"
  # Coverage: partial. The tier-3 suite runs the update's code through `e2e-aws/src/update-platform.ts`, because a test cloud's files bucket refuses the hardened settings of `starkeep update --platform`.
  # Note: A registered key has no end date, and nothing deletes it. Without this rule, a test cloud that someone starts to use for real data would keep an emulator's key for good.
  Given a contributor prepared a disposable test cloud for emulators, and an app developer's phone app synced with it from an emulator
  And a cloud operator then updated the cloud with `starkeep update --platform`
  When the app on the emulator syncs with its registered key
  Then the sync fails as not authenticated
  When the app registers a new key from the emulator
  Then the registration fails
```

### What a phone reaches

```gherkin
@mobile @cloud
Scenario: [ACCESS-092] A member finds a phone's photos and Photos' own rows in the cloud library
  # Intent: confirmed
  Given Photos on a member's phone holds a registered key
  And the member has photos and captions in Photos on the phone
  When the member lets Photos sync the photos on Drive's channel and the captions on Photos' own channel
  Then the member finds both in the member's cloud library
```

```gherkin
@mobile @cloud
Scenario: [ACCESS-093] An app developer gets a not-authenticated answer for a bad signature, a stale timestamp, an expired token, or another member's key
  # Intent: confirmed
  Given an app developer's phone app on a member's phone holds a registered key
  When the app sends a request with a bad signature, a signature made for another channel, a stale timestamp, an expired token, or a key registered to another member
  Then the request fails as not authenticated
```

```gherkin
@mobile @cloud
Scenario: [ACCESS-094] An app developer gets a forbidden answer from a phone on every other app's channel
  # Intent: confirmed
  Given an app developer's phone app on a member's phone holds a registered key
  When the app sends a signed request on another app's channel
  Then the request fails as forbidden
  And the other app's rows stay unchanged
```

```gherkin
@mobile @cloud
Scenario: [ACCESS-095] An app developer gets no fallback to the computer sign-in when a phone's key is refused
  # Intent: confirmed
  Given the platform refuses the key of an app developer's phone app
  When the app's request also carries a token that a computer's sign-in would accept
  Then the request still fails
```

```gherkin
@mobile @cloud
Scenario: [ACCESS-096] An app developer receives on a phone only the types the app may read, with no cloud compute for the app
  # Intent: confirmed
  # Note: On Drive's channel the phone acts with its app's grants, never Drive's.
  Given an app developer's phone app is registered for its mobile surface alone, with read grants on image types
  And the member's cloud library holds photos and Markdown documents
  When the app on the member's phone syncs on Drive's channel
  Then the app receives the member's photos and none of the documents
  And the app's sync agrees with the cloud's digest, so it does not re-sync the same photos
```

```gherkin
@mobile @cloud
Scenario: [ACCESS-097] An app developer gets a whole phone push refused when it carries any record the app may not write
  # Intent: confirmed
  Given an app developer's phone app holds readwrite grants on image types only
  When the app pushes a batch with nine photos and one document from a phone
  Then the whole push fails as forbidden
  And none of the ten records appears in the member's cloud library
```

```gherkin
@mobile @cloud
Scenario: [ACCESS-098] An app developer can upload from a phone only into the app's categories
  # Intent: confirmed
  Given an app developer's phone app holds grants on the image category
  When the app asks to upload an image file and a document file
  Then the image upload goes ahead
  And the document upload fails as forbidden
```

```gherkin
@mobile @cloud
Scenario: [ACCESS-099] A member finds only the member's own phone captions in the cloud and on other devices
  # Intent: confirmed
  Given the member and another member use Photos on their phones
  When each of them adds captions in Photos on the phone and lets it sync on Photos' own channel
  Then the member finds only the member's own captions in the cloud and on the member's other devices
```

```gherkin
@mobile @cloud
Scenario: [ACCESS-189] An app developer cannot push a phone file row that names another member's key
  # Intent: confirmed
  Given an app developer's phone app on a member's phone holds a registered key
  When the app pushes a file row that names another member's key on the app's own channel
  Then the push is refused
```

```gherkin
@mobile @cloud
Scenario: [ACCESS-100] An app developer gets a whole phone push refused for common records or labels on the app's own channel
  # Intent: confirmed
  Given an app developer's phone app holds a registered key
  When the app pushes common records or labels on its own channel instead of Drive's
  Then the whole push fails
  And the common records and labels appear nowhere in the member's cloud library
```

```gherkin
@mobile @cloud
Scenario: [ACCESS-101] An app developer finds a phone app stopped at once when a cloud operator removes its mobile surface
  # Intent: confirmed
  Given an app developer's phone app on a member's phone syncs with a registered key
  And a cloud operator removed the app's mobile surface
  When the app syncs on either channel and registers a new key
  Then the sync fails
  And the key registration fails
```

```gherkin
@cloud @mobile
Scenario: [ACCESS-268] A member's phone keeps photos taken while the member may not use Photos, and syncs them once Photos is back
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-mobile-key.test.ts › "a phone whose member may not use its app > is refused on both channels, and syncs again with the same key once the app is back"
  # Coverage: partial. The unit test covers the cloud's answers. No test in this repository runs Photos on a phone.
  # Note: What Photos shows while the cloud refuses its sync is Photos' own message.
  Given a member uses Photos on a phone
  And a cloud operator removed Photos from the member's apps
  When the member takes a photo in Photos on the phone fifteen minutes later
  Then Photos on the phone shows the photo
  And the photo reaches none of the member's other devices
  When the cloud operator adds Photos to the member's apps again
  Then the photo reaches the member's computer within fifteen minutes, with no new sign-in on the phone
```

## A browser's offline copy

An offline-ready app's copy in a browser syncs on the app's behalf with a key that the browser makes and the app registers. The key never leaves the browser. Each sync needs the member's live session for the app as well as the key.

```gherkin
@cloud
Scenario: [ACCESS-241] An app developer registers a browser's key for the signed-in member, and the browser's copy syncs
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "registering a browser key > stores the key for the member and the app whose server signed"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "registering a browser key > registers the same key again for the same member and app"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "registering a browser key > refuses a key that another member or another app holds"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "registering a browser key > refuses a key that is not an ECDSA P-256 public key"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "registering a browser key > refuses a request without the app's signature"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "registering a browser key > asks an account without common data for the app alone"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "registering a browser key > registers no key for Drive"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "registering a browser key > sweeps the member's expired keys for the app"
  # Test: packages/app-client/__tests__/browser-keys.test.ts › "POST /api/session/browser-key > forwards the key with the signed-in member's token"
  # Test: packages/app-client/__tests__/browser-keys.test.ts › "POST /api/session/browser-key > refuses a signed-out browser and forwards nothing"
  # Test: packages/app-client/__tests__/browser-keys.test.ts › "POST /api/session/browser-key > refuses a page on another origin"
  # Test: packages/app-client/__tests__/browser-keys.test.ts › "POST /api/session/browser-key > refuses a body without a key"
  # Test: packages/app-client/__tests__/browser-key-signature.test.ts › "the browser key's exchange headers > sign the app's own channel as the cloud verifies it, with no channel header"
  # Test: packages/app-client/__tests__/browser-key-signature.test.ts › "the browser key's exchange headers > sign Drive's channel as the cloud verifies it, and name the channel"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > a browser registers an offline-copy key for probe and syncs both channels with it (STA-95)"
  # Coverage: partial. The tier-3 journey registers a key in a real browser and runs one exchange on each channel. No test syncs a browser's copy of the member's rows yet.
  Given a member is signed in to an app developer's offline-ready app in a browser
  When the app's client makes a key in the browser and registers it through the app's server half
  Then the browser's copy syncs the member's rows and records for the app
  And registering the same key again succeeds without a second key
```

```gherkin
@cloud
Scenario Outline: [ACCESS-242] An app developer gets no sync from a browser key without the member's session, from another app, or with a changed body
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "a browser's signed exchange > refuses without a live session cookie"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "a browser's signed exchange > refuses another member's session with this key"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "a browser's signed exchange > forbids the member's key under another app's mount (ACCESS-242)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "a browser's signed exchange > refuses a stale timestamp and a body the key did not sign"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "a browser's signed exchange > forbids a channel header that names any app but Drive (ACCESS-242)"
  # Coverage: partial. `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts` › "a browser's signed exchange" (unit, cloud): "refuses without a live session cookie", "refuses another member's session with this key", "forbids the member's key under another app's mount (ACCESS-242)", "refuses a stale timestamp and a body the key did not sign" and "forbids a channel header that names any app but Drive (ACCESS-242)". The refusals come before the exchange runs, and no test checks the browser's side.
  # Note: An app's server that holds a member's session for that app cannot sync another app's data, because the other app's key lives only in the other app's browser storage.
  Given an app developer's offline-ready app holds a registered browser key for a member
  When the app syncs with a key that <problem>
  Then the sync fails as <answer>
  And no row or record changes on either side

  Examples:
    | problem                                  | answer            |
    | is used with no live session for the app | not authenticated |
    | is used with another member's session    | not authenticated |
    | another app registered                   | forbidden         |
    | signs a body other than the one sent     | not authenticated |
    | is used on another app's channel         | forbidden         |
```

```gherkin
@cloud
Scenario: [ACCESS-258] An app developer whose installed app does not ask for an offline copy cannot sync a browser's copy
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "registering a browser key > refuses a key for an app whose installed manifest asks for no offline copy (ACCESS-258)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "registering a browser key > reads the flag from the registry at each registration (ACCESS-258)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "registering a browser key > refuses a key for an app the registry does not list (ACCESS-258)"
  # Coverage: partial. No test runs the refusal against a deployed cloud; the tier-3 journey registers a key for Probe, which asks for an offline copy.
  # Note: The cloud reads the manifest that the cloud operator approved at install, not the one the app's page bundles.
  Given an app developer's installed manifest does not ask for an offline copy
  When the app's server registers a browser key for a signed-in member
  Then the registration fails as forbidden, with an error that names the missing offline copy
  And no exchange that the browser signs reaches the member's data
```

```gherkin
@cloud
Scenario: [ACCESS-243] A member who signs out of an offline-ready app leaves no copy of the member's data in that browser
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > deletes the copy on sign-out, so the next open starts empty (ACCESS-243)"
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > keeps the changes that the cloud refuses, unless told to discard them (ACCESS-243)"
  # Test: packages/app-client/__tests__/browser/shared.test.ts › "what leaves the browser > is nothing while a change that the cloud refused stands on the list (ACCESS-243, APP-DATA-1276)"
  # Test: packages/app-client/__tests__/browser/shared.test.ts › "the groups of a person > stay at a sign-out whose own sync lost a change, also when a group with an older loss goes (ACCESS-243)"
  # Test: packages/app-client/__tests__/integration/worker-session.test.ts › "a sign-out after an earlier sync lost a change > names the change until the person gives it up (ACCESS-243)"
  # Test: packages/app-client/__tests__/integration/worker-session.test.ts › "names a comment that came too late for its deleted entry, also at a later sign-out (ACCESS-243, APP-DATA-1281)"
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > takes no change from another tab while the session ends, so none counts as done and gets lost (ACCESS-243)"
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > ends the session also when the browser refuses the deletion, and deletes the copy at the next sign-out (ACCESS-243)"
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > leaves every tab off the copy after a follower's sign-out, and the next open opens it again (ACCESS-243)"
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > ships a write made during the sign-out's round before it deletes the copy (ACCESS-243)"
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > answers a sign-out whose rounds outlast the deadline with the waiting count, and deletes nothing afterwards (ACCESS-243)"
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > deletes the copy at the deadline when told to discard waiting changes (ACCESS-243)"
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > answers a follower's sign-out at the leader's deadline, and keeps the copy (ACCESS-243)"
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > answers two followers' sign-outs at once with one deletion (ACCESS-243)"
  # Test: packages/app-client/__tests__/integration/browser-node-sync.test.ts › "a round on both channels of a member without common data > keeps every change counted while the app's own channel left a row behind (ACCESS-243)"
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > signs out of the remembered member's copy with no tab leading it, from a signed-out page (ACCESS-243)"
  # Coverage: partial. No test shows the app's confirmation prompt, which the app owns; the tests drive the client's answer.
  Given a member uses an offline-ready app in a browser
  When the member signs out of the app
  Then the browser holds no copy of the member's rows or records for the app
  And changes that had not reached the cloud reach it before the copy is deleted
  And when the cloud refuses a change, the app tells the member how many changes would be lost and signs out only if the member confirms
```

```gherkin
@cloud
Scenario: [ACCESS-1278] A member cannot sign out of an app in the browser without a connection
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > keeps the session and the copy without a network, also when told to discard the changes (ACCESS-1278)"
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > keeps the session and the copy when the connection goes after the changes left (ACCESS-1278)"
  # Test: packages/app-client/__tests__/shell/league.spec.ts › "signs out with a connection alone, and keeps a waiting change until then (ACCESS-1278, ACCESS-1247)"
  # Test: packages/app-client/__tests__/browser/shared.test.ts › "what leaves the browser > is every entry of other people at the next contact, when the answer to a sign-out got lost (ACCESS-1278)"
  # Note: Only the app's server can end the session, because no script can touch the sign-in cookie. When the connection goes after the server ended the session and before its answer arrives, the app says the same, and the next contact signs the member out as in ACCESS-1245.
  Given a member uses an offline-ready app in a browser without a connection
  When the member signs out of the app
  Then the app says that a sign-out needs a connection
  And the member stays signed in, and the browser keeps the copy and the waiting changes
```

```gherkin
@cloud
Scenario: [ACCESS-257] A second member who signs in to an offline-ready app in the same browser sees none of the first member's data, and the first member's waiting changes stay for the first member
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > keeps one copy per member, so a second member in the same browser sees none of the first member's waiting changes (ACCESS-257)"
  # Coverage: partial. The fake cloud keeps one data set for every member, so the test checks only rows that never reached the cloud; no test checks that the cloud sends the second member none of the first member's rows.
  # Note: The browser keeps one copy per app and member (option 6A). Another member's copy never opens beside this one, and a sign-out deletes the signed-out member's copy alone.
  Given a member used an offline-ready app in a browser, and the cloud has not received some of the member's changes
  When a second member signs in to the app in the same browser
  Then the app shows only the second member's rows and records
  And the second member's sign-out leaves the first member's waiting changes in the browser
  And the first member's waiting changes reach the cloud after the first member signs in again
```

```gherkin
@cloud
Scenario: [ACCESS-244] A member's offline copy stops syncing when a cloud operator disables the member or signs the member out of all devices
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/app-sign-in-clients.test.ts › "the lifetime of a browser's sign-in after its refresh token is revoked > is at most an hour in a new cloud and after each update of the cloud (ACCESS-244)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "a browser's signed exchange > ends with the member's last ID token on both channels, and the key registers no more (ACCESS-244)"
  # Test: apps/admin-web/__tests__/users.test.ts › "disabling an account > disables and signs that user out everywhere, as the operator"
  # Test: apps/admin-web/__tests__/users.test.ts › "signing an account out of every device > signs the user out everywhere and leaves the account enabled"
  # Test: packages/app-client/__tests__/auth-session.test.ts › "mintIdToken > treats a spent refresh token as signed out rather than an error"
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > stops syncing and says so when the member's session ends, and syncs again after a sign-in (ACCESS-240)"
  # Coverage: partial. Each test checks one step against a stand-in; no test waits out the hour in a deployed cloud.
  # Note: Data already in the browser's copy stays readable there, as ACCESS-017's note says for every device.
  # Note: After "Sign out all devices", the login page can still sign the same browser in without the password, for up to an hour by AWS's default.
  Given a member uses an offline-ready app in a browser
  And a cloud operator chose "Disable" or "Sign out all devices" for the member
  When the member keeps using the app in the browser
  Then within an hour the member gets no more data from the cloud in the app, and the member's changes there no longer reach the cloud
  And the app asks the member to sign in again at its next sync
```

```gherkin
@cloud
Scenario: [ACCESS-512] An app developer's offline copy reports a refusal, and no sign-out, for a member who lost common data
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "a browser's signed exchange > of a member who lost common data, with the key kept > is forbidden on either channel for an app that nobody chose (ACCESS-512)"
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the common-record routes from the copy > reports a refusal while a common record's change waits for a member who lost common data, and sends the app's rows (ACCESS-512)"
  # Test: packages/app-client/__tests__/integration/browser-node-sync.test.ts › "a round on both channels of a member without common data > names the refusal while changes to common records wait, and counts them alone (ACCESS-512)"
  # Test: packages/app-client/__tests__/integration/browser-node-sync.test.ts › "a round on both channels of a member without common data > counts a label that it takes back and a record that it deletes, whoever wrote them (ACCESS-512)"
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the common-record routes from the copy > tells every tab the cloud refused the copy's changes, not that the member signed out (ACCESS-253)"
  # Note: ACCESS-244 states what happens when a cloud operator disables the member or signs the member out of all devices.
  # Note: The app's own data goes on syncing, and the status is no refusal when no common record waits (ACCESS-1250).
  Given an app developer's offline-ready app holds a member's change to a common record that waits for the cloud
  And a cloud operator cleared the member's "Common data" box in admin-web's Users section
  When the copy syncs an hour later
  Then the app receives the status "refused"
  And the change still waits in the copy
```

```gherkin
@cloud
Scenario: [ACCESS-245] A member back in an offline-ready app after two months syncs again after signing in, with no other step
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > registers its key again when the cloud no longer knows it, and syncs with no other step (ACCESS-245)"
  # Coverage: partial. The fake cloud stands in for the 30-day idle expiry.
  # Note: A browser key unused for 30 days stops working, and the app's client registers a new one.
  Given a member last opened an offline-ready app in a browser two months ago
  When the member opens the app and signs in again
  Then the app's copy syncs the changes made on the member's other devices
  And the member takes no step beyond signing in
```

```gherkin
@cloud
Scenario: [ACCESS-240] A member whose session ended lands on the sign-in page once an offline-ready app reaches the cloud, and keeps the changes made meanwhile
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > stops syncing and says so when the member's session ends, and syncs again after a sign-in (ACCESS-240)"
  # Test: packages/app-client/__tests__/shell/shell.spec.ts › "takes a signed-out member with a cached page to the sign-in page, and ships the waiting change after sign-in (ACCESS-240)"
  # Coverage: partial. The tests read the changes in the cloud, not on another device.
  # Note: An app page that the browser stored for offline use opens before the app learns that the session ended. A session that ended does not delete the copy. Only a sign-out does (ACCESS-243).
  Given a member's session for an offline-ready app ended
  And the member made changes in the app's copy afterwards
  When the member opens the app with the network up
  Then the browser lands on the app's sign-in page within a few seconds, and the member sees no error page
  And after the member signs in again, the changes reach the member's other devices
```

```gherkin
@cloud
Scenario: [ACCESS-251] An app developer's offline-ready app refuses a common-record change that the app's update asks for and the install has not granted yet
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the common-record routes from the copy > checks a write against the install's access, not the manifest the app bundles (ACCESS-251)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/labels.test.ts › "GET /data/access > answers the calling app's installed grants and declared label keys (STA-95)"
  # Test: packages/app-client/__tests__/browser-keys.test.ts › "GET /api/session?include=access > adds the app's installed grants and label keys, read under the member's token"
  # Coverage: partial. No test runs the path against a deployed cloud.
  Given an app developer's update to an offline-ready app declares a label key that the app's install has not granted yet
  And a member uses the updated app in a browser
  When the member labels a photo with that key, online or offline
  Then the app refuses the label at once, as the cloud would
  And the browser's copy queues nothing for the label
  And the member's other changes from that browser keep reaching the cloud
```

```gherkin
@cloud
Scenario: [ACCESS-252] A member's offline-ready app answers common records from the browser's copy only once the copy has learned the app's access
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the common-record routes from the copy > sends common-record calls to the data proxy until it knows the install's access (ACCESS-252)"
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the common-record routes from the copy > keeps the access it learned for an open whose probe answers none (ACCESS-252)"
  # Test: packages/app-client/__tests__/browser-handler.test.ts › "the common-record routes from the replica > keeps the last access it learned in the replica, for an open that learns none"
  # Coverage: partial. A new client in the same page stands in for a reload, and the tests run against the testkit's fake cloud.
  Given a member opens an offline-ready app in a browser
  And the cloud has not yet told the browser's copy which records and label keys the app may use
  When the member reads or changes common records
  Then the app sends those requests to the cloud, and they fail while the browser is offline
  And the app's own rows still answer from the browser's copy
  And once the copy has learned the app's access, the copy answers common records offline from then on, across reloads
```

```gherkin
@cloud
Scenario: [ACCESS-1242] A member whom an owner took off a project finds the project gone from the browser after the next contact, and every other project as before
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-browser.test.ts › "a right that changed while the browser had no connection > takes one group from the browser, and leaves the others (ACCESS-1242)"
  # Test: packages/app-client/__tests__/browser/shared.test.ts › "the groups of a person > leave the browser when the owner takes the person off, and no other group leaves (ACCESS-1242)"
  # Note: Nobody can take back what the member has seen. The app says nothing about the changes that went with the project.
  Given a member's browser holds the projects "Trip to Boston" and "Garden", and a changed task waits for the cloud in each
  And the owner of "Trip to Boston" took the member off the project
  When the browser reaches the cloud
  Then the app shows nothing of "Trip to Boston", also after the browser loses the connection again
  And the change to "Trip to Boston" reaches nobody
  And "Garden" shows all its tasks, and its people find the member's change
```

```gherkin
@cloud
Scenario Outline: [ACCESS-1243] An app developer's browser copy never receives an entry of a group that the member may not read
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-browser.test.ts › "a request that a changed page builds itself > brings nothing of a group to which the person never belonged, and changes nothing (ACCESS-1243)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-browser.test.ts › "a request that a changed page builds itself > brings nothing of a group whose owner took the person off the list, and changes nothing (ACCESS-1243)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-browser.test.ts › "a request that a changed page builds itself > brings nothing of a group that its owner deleted, and changes nothing (ACCESS-1243)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-browser.test.ts › "a request that a changed page builds itself > brings nothing of a group of another app in which the person can write, and changes nothing (ACCESS-1243)"
  # Note: The rule holds for a request that a changed page builds itself and signs with the browser's own key.
  Given an app developer's app keeps an offline copy for a member in a browser
  When the copy asks the cloud for the entries of <group>, or sends a change to one
  Then the answer names no such group, and brings no entry of it
  And no entry of the group changes

  Examples:
    | group                                                     |
    | another person's group to which the member never belonged |
    | a group whose owner took the member off the list          |
    | a group that its owner deleted                            |
    | a group of another app in which the member can write      |
```

```gherkin
@cloud
Scenario: [ACCESS-1244] A member who may no longer use an app keeps no shared entry of it in the browser
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/shared.test.ts › "what leaves the browser > is every entry when the person may no longer use the app (ACCESS-1244)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-data-routes.test.ts › "the copies of two people's browsers > lose every entry when the person may no longer use the app (ACCESS-1244)"
  # Note: Without a connection, nothing can reach the browser, so the copy stays readable until the next contact.
  Given a member's browser holds the shared entries of an app, with a change that waits
  And a cloud operator takes the app away from the member
  When the member's browser next reaches the cloud
  Then the browser holds no shared entry of the app, and the waiting change is gone
  And the cloud took no change
```

```gherkin
@cloud
Scenario: [ACCESS-1245] A member whose session ended leaves no other member's entry in the browser
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/shared.test.ts › "what leaves the browser > is every entry of other people once nobody is signed in (ACCESS-1245)"
  # Test: packages/app-client/__tests__/browser/shared.test.ts › "an opening in a second tab > shows the entries again after a new sign-in, also in the first tab (ACCESS-1245)"
  # Test: packages/app-client/__tests__/integration/worker-session.test.ts › "takes the entries away at the next sync when the session ended after a registration (ACCESS-1245)"
  Given a member's session ended, and the browser holds the shared entries of an app
  And one entry has a change of the member that the cloud does not have
  When the app reaches the cloud
  Then the app shows no shared entry, and the browser keeps the entry with the waiting change alone
  And the change reaches the cloud after the member signs in again
```

```gherkin
@cloud
Scenario: [ACCESS-1246] A member who signs in after another person in one browser sees nothing of this person's copy
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/shared.test.ts › "what leaves the browser > is every entry of the first person's copy when a second person opens the app (ACCESS-1246)"
  # Test: packages/app-client/__tests__/auth-routes.test.ts › "a sign-out while the user pool's keys cannot be read > leaves the session of another member, whom the token names (ACCESS-1246)"
  # Note: A sign-out in the other person's tab leaves the member's session.
  Given another person left an app open in a tab of a browser, and the browser holds the shared entries that this person could read
  When the member signs in to the app in the same browser
  Then the member sees the entries that the member's own account may read
  And the tab of the other person shows no shared entry any more
```

```gherkin
@cloud
Scenario: [ACCESS-1247] A member who signs out of an app leaves no shared entry in the browser
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/shared.test.ts › "what leaves the browser > is the whole copy at a sign-out, after the waiting changes reached the cloud (ACCESS-1247)"
  # Test: packages/app-client/__tests__/shell/league.spec.ts › "signs out with a connection alone, and keeps a waiting change until then (ACCESS-1278, ACCESS-1247)"
  # Test: packages/app-client/__tests__/browser/shared.test.ts › "what leaves the browser > is the whole copy at a sign-out while the sign-in service is silent, unless a change waits (ACCESS-1247, ACCESS-1248)"
  # Test: packages/app-client/__tests__/integration/worker-session.test.ts › "lets the person give a waiting change up at a sign-out in an outage of the sign-in service (ACCESS-1247)"
  # Test: packages/app-client/__tests__/auth-routes.test.ts › "while the user pool takes requests and never answers (ACCESS-1248) > a sign-out ends the session (ACCESS-1247)"
  # Note: ACCESS-243 states the same for the member's own rows, and ACCESS-1278 what happens without a connection. A sign-in service that does not answer stops no sign-out, because the app's server alone ends the session.
  Given a member uses an app with a connection, and a change of a shared entry has not reached the cloud yet
  When the member signs out of the app
  Then the change reaches the cloud
  And the browser holds no entry of the app, and no open tab shows one
```

```gherkin
@cloud
Scenario Outline: [ACCESS-1248] A member keeps every project and every waiting change in the browser while the cloud cannot answer
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-browser.test.ts › "a cloud that cannot answer (ACCESS-1248) > takes no group and no waiting change when it is too busy"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-browser.test.ts › "a cloud that cannot answer (ACCESS-1248) > takes no group and no waiting change when it cannot read the list of groups"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-browser.test.ts › "a cloud that cannot answer (ACCESS-1248) > takes no group and no waiting change when it cannot read which apps the person may use"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-browser.test.ts › "a cloud that cannot answer (ACCESS-1248) > takes no group and no waiting change when it loses the connection in the middle of the answer"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-browser.test.ts › "a cloud that cannot answer (ACCESS-1248) > takes no group and no waiting change when it has the app no more, until an operator installs it again"
  # Test: packages/app-client/__tests__/auth-routes.test.ts › "while the user pool cannot be reached (ACCESS-1248) > no route says that the session ended, or clears a cookie"
  # Test: packages/app-client/__tests__/browser-keys.test.ts › "POST /api/session/browser-key > calls a platform that does not know the member's good token a fault, not the end of the session (ACCESS-1248)"
  # Test: packages/app-client/__tests__/browser/shared.test.ts › "what leaves the browser > is the whole copy at a sign-out while the sign-in service is silent, unless a change waits (ACCESS-1247, ACCESS-1248)"
  # Test: packages/app-client/__tests__/integration/worker-session.test.ts › "keeps the entries when the cloud cannot check a session that the app's server confirms (ACCESS-1248)"
  # Note: A sign-in service that does not answer counts as such a failure too. The app's server says that it does not know, because the browser removes other people's entries at the word that a session ended (ACCESS-1245).
  Given a member's browser holds the copies of two projects, and a renamed task waits for the cloud
  And <failure>
  When the browser's copy tries to sync
  Then the app still shows both projects and the new name
  And after the cloud answers again, the people in the project find the new name

  Examples:
    | failure                                                   |
    | the cloud answers that it is too busy                     |
    | the cloud cannot read the list of the member's groups     |
    | the cloud cannot read which apps the member may use       |
    | the connection drops in the middle of the answer          |
    | a cloud operator is installing the app in the cloud again |
```

```gherkin
@cloud
Scenario: [ACCESS-1249] A member's browser never receives an entry of a table that the app keeps out of the offline copy
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/shared.test.ts › "what leaves the browser > never was an entry of a table without the mark (ACCESS-1249)"
  # Test: packages/storage-aurora-dsql/__tests__/integration/shared-exchange.test.ts › "what leaves the cloud > is nothing about a table without the mark, not even that it exists"
  Given an app marks its games for offline copies and leaves its messages without the mark
  When a member's browser makes its copy
  Then the browser's storage holds the games and no message
  And the member reads the messages with a connection alone
```

```gherkin
@cloud
Scenario: [ACCESS-253] A member's offline-ready app refuses further changes that the app's narrowed access forbids, and keeps the changes made before
  # Intent: confirmed
  # Suboptimal: The cloud refuses the browser's whole push to Drive's channel while it carries the earlier label, so the member's later common-record changes from that browser wait until the app's access widens again or the member signs out and discards the waiting changes. The offline data client reports the refusal as its `refused` status, not as a sign-out, so the app does not ask the member to sign in again. Revisit with a way to set such changes aside.
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the common-record routes from the copy > refuses later writes the narrowed access forbids, and keeps the queued ones (ACCESS-253)"
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the common-record routes from the copy > tells every tab the cloud refused the copy's changes, not that the member signed out (ACCESS-253)"
  # Test: packages/app-client/__tests__/browser-handler.test.ts › "the common-record routes from the replica > checks writes against the access it was last given, not an earlier one"
  # Coverage: partial. The test refreshes the access at once, not within fifteen minutes.
  Given a member labelled a photo in an offline-ready app's browser copy, and the label has not reached the cloud yet
  And a cloud operator then narrowed the app's access, so that the app may no longer write that label
  When the browser's copy learns the narrowed access, within fifteen minutes or at the next open
  Then the app refuses further labels that the narrowed access forbids
  And the copy keeps the earlier label, and the member still sees it
```

```gherkin
@cloud
Scenario: [ACCESS-1266] A member's offline copy works with the session of its own person alone
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > works with the session of its own person alone (ACCESS-1266)"
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > registers its key for its own person alone (ACCESS-1266)"
  # Test: packages/app-client/__tests__/browser-keys.test.ts › "POST /api/session/browser-key > refuses a key that names another person than the session's, and forwards nothing (ACCESS-1266)"
  # Coverage: partial. The browser tests run against a stand-in cloud, not a deployed one.
  # Note: ACCESS-257 states that each member's copy shows that member's data alone.
  Given a member's offline-ready app holds a change that waits for the cloud
  And another member is signed in to the app in the same browser
  When the first member's copy tries to sync
  Then every tab of the first member asks for a sign-in
  And the change reaches no data of the other member, and stays in the copy
  And after the first member signs in again, the change reaches the first member's other devices
```

```gherkin
@cloud
Scenario: [ACCESS-1250] A member without common data keeps an app's own data offline in a browser as everybody else does
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the common-record routes from the copy > keeps the app's own rows in step for a member without common data, and reports no refusal (ACCESS-1250)"
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the common-record routes from the copy > brings common records once the member gets common data (ACCESS-1250)"
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the common-record routes from the copy > asks for no common record for an app whose access names none (ACCESS-1250)"
  # Test: packages/app-client/__tests__/integration/browser-node-sync.test.ts › "a round on both channels of a member without common data > brings the app's rows to the member's other browser, and leaves none waiting (ACCESS-1250)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "a browser's signed exchange > of a member who lost common data, with the key kept > passes on the app's own channel alone for a chosen app (ACCESS-527)"
  # Test: packages/admin-installer/__tests__/cloudfront-distribution.test.ts › "every way from the edge to the gateway > passes the cloud's own refusals on unchanged (ACCESS-1250)"
  # Coverage: partial. The tests run against a stand-in cloud, not a deployed one.
  # Note: ACCESS-512 states what happens to a changed common record of a member who lost common data.
  Given a member's account may use a todo app and has no common data
  And the member changed a todo in the app's offline copy without a connection
  When the browser connects
  Then the app reports that the copy is ready for offline use, and no refusal
  And the todo reaches the member's other browsers, and the count of waiting changes is 0
```

## Change notices

A device that syncs asks the cloud for a notice ticket with the same sign-in it syncs with, and the cloud runs the same checks as for a sync exchange. The ticket lets the device's notice connection listen to the channels of the member's own library that the same sign-in may sync, for at most fifteen minutes and never past the sign-in's own end. No ticket lets a device send a notice. [sync.md](sync.md) states how soon a notice brings a change.

```gherkin
@local @cloud
Scenario: [ACCESS-411] An app developer finds that a computer's sign-in listens to Drive's channel and each cloud-installed app's channel of the member's own library
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-push-ticket.test.ts › "a computer's notice ticket (ACCESS-411) > names Drive, an app with compute and a mobile-only app, of the member's own library"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-push-ticket.test.ts › "a computer's notice ticket (ACCESS-411) > names no channel the computer did not ask for"
  # Test: packages/admin-installer/__tests__/cloud-data-server-push.test.ts › "the cloud data server program with the push capability > routes a device's ticket request through the gateway to the broker (ACCESS-411)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > offers change notices, and a ticket for the member's own channels only (ACCESS-411)"
  # Note: The ticket names the channels that the computer's sign-in may sync (ACCESS-082), mobile-only registrations included. The computer listens only to the channels it syncs.
  Given a member's computer is signed in
  And the cloud holds Photos with compute and Dice as a mobile-only registration
  And the member's account may use all apps
  When the computer asks the cloud for a notice ticket
  Then the ticket lets the computer listen to Drive's, Photos' and Dice's channels of the member's library
  And the ticket names no other channel and no other library
```

```gherkin
@mobile @cloud
Scenario Outline: [ACCESS-412] An app developer finds that a phone app listens only to Drive's channel and the app's own channel
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-mobile-key.test.ts › "a phone app's notice ticket > names Drive's channel and the app's own channel of the member's library, for an app with compute (ACCESS-412)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-mobile-key.test.ts › "a phone app's notice ticket > names Drive's channel and the app's own channel of the member's library, for an app as a mobile-only registration (ACCESS-412)"
  # Note: The phone app asks with its registered key's signature beside its phone token, as for a sync (ACCESS-093).
  Given an app developer's phone app holds a registered key on a member's phone
  And the cloud holds the app <registration>
  When the app asks the cloud for a notice ticket
  Then the ticket lets the app listen to Drive's channel and the app's own channel of the member's library
  And the ticket names no other channel and no other library

  Examples:
    | registration                   |
    | with compute                   |
    | as a mobile-only registration  |
```

```gherkin
@cloud
Scenario: [ACCESS-413] An app developer finds that a browser's offline copy listens only to Drive's channel and the app's own channel
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "a browser copy's notice ticket > names Drive's channel and the app's own channel of the member's library (ACCESS-413)"
  # Note: The copy asks with its browser key's signature beside the member's session, through the cloud's own address, as for a sync (ACCESS-241).
  Given a member signed in to an app developer's offline-ready app in a browser, and the app registered the browser's key
  When the copy asks the cloud for a notice ticket
  Then the ticket lets the copy listen to Drive's channel and the app's own channel of the member's library
  And the ticket names no other channel and no other library
```

```gherkin
@local @mobile @cloud
Scenario Outline: [ACCESS-414] An app developer gets no notice ticket for a request that the same sign-in could not sync with
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-push-ticket.test.ts › "the ticket's life (ACCESS-419) > refuses an expired token, as the exchange does"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-push-ticket.test.ts › "the ticket's life (ACCESS-419) > refuses an account outside the data group, as the exchange does"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-mobile-key.test.ts › "a phone app's notice ticket > is refused for a bad key signature, as the exchange is (ACCESS-414)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-mobile-key.test.ts › "a phone app's notice ticket > is refused for another member's key, as the exchange is (ACCESS-414)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "a browser copy's notice ticket > is refused for no member session, as the exchange is (ACCESS-414)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "a browser copy's notice ticket > is refused for a key that another app registered, as the exchange is (ACCESS-414)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "a browser copy's notice ticket > is refused for a request that skipped the cloud's own address, as the exchange is (ACCESS-414)"
  Given <request>
  When the request asks the cloud for a notice ticket
  Then the cloud refuses the request with the answer that a sync exchange with the same sign-in gets

  Examples:
    | request                                                                       |
    | a computer's request carries an expired device token                          |
    | a computer's request comes from an account that belongs to no data group      |
    | a phone app's request carries a bad key signature                             |
    | a phone app's request names another member's key                              |
    | a browser copy's request carries no member session                            |
    | a browser copy's request carries a key that another app registered            |
    | a browser copy's request reaches the cloud without passing its own address    |
```

```gherkin
@cloud
Scenario Outline: [ACCESS-415] An app developer cannot listen to another member's library or to a channel the ticket does not name
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/push-authorizer.test.ts › "the notice authorizer admits a valid ticket > grants Subscribe on each channel's exact topic and Receive on the library's channels (ACCESS-415)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/push-authorizer.test.ts › "the notice authorizer admits a valid ticket > grants Connect on the ticket's client id prefix only (ACCESS-415)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > closes a connection that subscribes to another library's or another prefix's channel (ACCESS-415)"
  Given a member's device holds a notice connection opened with the member's own ticket
  When the device asks to listen to <topic>
  Then the cloud refuses to let the device listen
  And the device receives no notice for that channel

  Examples:
    | topic                                                               |
    | Drive's channel of another member's library                         |
    | the channel of an app that the ticket does not name                 |
    | Drive's channel of another deployment in the same AWS account       |
```

```gherkin
@cloud
Scenario Outline: [ACCESS-416] An app developer cannot open a notice connection with an altered, expired, or foreign ticket
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/push-authorizer.test.ts › "the notice authorizer refuses (ACCESS-416) > an altered ticket"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/push-authorizer.test.ts › "the notice authorizer refuses (ACCESS-416) > an expired ticket"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/push-authorizer.test.ts › "the notice authorizer refuses (ACCESS-416) > a ticket under a foreign key"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/push-authorizer.test.ts › "the notice authorizer refuses (ACCESS-416) > a ticket for another prefix"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > refuses a CONNECT with an altered ticket (ACCESS-416)"
  Given an app developer holds <ticket>
  When the app opens a notice connection with the ticket
  Then the cloud refuses the connection

  Examples:
    | ticket                                                           |
    | a member's ticket with another member's library written into it  |
    | a member's ticket whose fifteen minutes have passed              |
    | a ticket that another deployment issued                          |
```

```gherkin
@cloud
Scenario: [ACCESS-417] An app developer's device cannot send a change notice
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/push-authorizer.test.ts › "the notice authorizer admits a valid ticket > never grants Publish, a wildcard action or a wildcard resource (ACCESS-417)"
  # Test: packages/protocol-primitives/__tests__/notices-mqtt.test.ts › "NoticeSubscriber > offers no way to publish"
  # Test: packages/iam-permission-tests/test/push-grants.test.ts › "app roles > an app's runtime role holds no IoT action"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > closes a device's publish and delivers nothing to the library's other connections (ACCESS-417)"
  # Coverage: partial. The tier-3 step publishes through a raw MQTT connection and checks a second connection of the same library; `packages/iam-permission-tests` checks the roles.
  Given a member's device holds a notice connection
  When the device tries to send a notice on a channel that its ticket names
  Then the cloud refuses the notice
  And the member's other devices receive nothing from the device
```

```gherkin
@cloud
Scenario: [ACCESS-418] An app developer finds in a change notice only the channel that changed, never what changed
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/notices.test.ts › "the notice body > holds v, kind, hlc and origin and nothing else (ACCESS-418)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > brings a cloud write to a listener as a four-field notice, and to the computer within ten seconds (ACCESS-418, SYNC-403)"
  # Coverage: partial. The tier-3 step reads a notice after a record written in the cloud, without a label; no test yet adds a labelled photo on another device.
  # Note: A notice holds its format version, whether rows or file bytes changed, the cloud's change mark after the change, and the device that made the change when a device made it.
  Given a member's device listens to Drive's channel of the member's library
  When the member adds a photo named "beach.jpg" with a label on another device
  Then the device receives a notice on Drive's channel
  And the notice holds no record, row, key, file name, type, or label
```

```gherkin
@local @mobile @cloud
Scenario Outline: [ACCESS-419] An app developer's computer and phone app stop receiving change notices within fifteen minutes after a cloud operator ends the member's access
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-push-ticket.test.ts › "the ticket's life (ACCESS-419) > lasts fifteen minutes"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-push-ticket.test.ts › "the ticket's life (ACCESS-419) > never outlives the token it came from"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-push-ticket.test.ts › "the ticket's life (ACCESS-419) > refuses an expired token, as the exchange does"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-push-ticket.test.ts › "the ticket's life (ACCESS-419) > refuses an account outside the data group, as the exchange does"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-mobile-key.test.ts › "a phone app's notice ticket > never outlives the phone's token (ACCESS-419)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-mobile-key.test.ts › "a phone app's notice ticket > is refused once a member with all apps loses common data, as the exchange is (ACCESS-419)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/push-authorizer.test.ts › "the notice authorizer admits a valid ticket > ends the connection at the ticket's end when less than fifteen minutes remain"
  # Coverage: partial. The unit tests model each action as the expired or narrowed token it leaves the devices with; no test yet ends a member's access in a cloud and watches an open connection end at tier 3.
  # Note: ACCESS-531 states the notices that a member with chosen apps keeps without common data.
  # Note: A ticket lasts at most fifteen minutes and never outlives the sign-in it came from. ACCESS-008, ACCESS-017 and ACCESS-022 state the same limit for sync. A browser copy follows ACCESS-420.
  Given a member's computer and phone app hold notice connections
  And a cloud operator <action>
  When the member's changes keep reaching the cloud from a cloud app
  Then within fifteen minutes neither device receives a notice for the member's library
  And the cloud refuses each device's next request for a notice ticket

  Examples:
    | action                                         |
    | chose "Sign out all devices" for the member    |
    | chose "Disable" for the member                 |
    | cleared the member's "Common data" box         |
```

```gherkin
@cloud
Scenario: [ACCESS-420] An app developer's browser copy stops receiving change notices no later than the copy stops syncing
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "a browser copy's notice ticket > never outlives the session it came from (ACCESS-420)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "a browser copy's notice ticket > is refused once the session ends, as the exchange is (ACCESS-420)"
  # Coverage: partial. No test yet holds a browser copy's open connection past the end of its session (tier 3).
  # Note: ACCESS-244 states when a browser copy stops syncing after a cloud operator ends the member's access. A notice ticket never outlives the session it came from.
  Given a member's offline-ready app in a browser holds a notice connection
  And a cloud operator chose "Sign out all devices" for the member
  When the copy's next sync exchange is refused
  Then the copy receives no further notice for the member's library
  And the cloud refuses the copy's next request for a notice ticket
```

```gherkin
@mobile @cloud
Scenario Outline: [ACCESS-531] An app developer's device receives notices of the app's own channel alone for a member without common data
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-mobile-key.test.ts › "a phone app's notice ticket > leaves Drive's channel out for a member without common data (ACCESS-531)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "a browser copy's notice ticket > leaves Drive's channel out for a member without common data (ACCESS-531)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/push-authorizer.test.ts › "the notice authorizer admits a valid ticket > lets a ticket receive common data's notices only when it names Drive's channel (ACCESS-531)"
  # Note: A notice holds no content.
  Given a member's account has no common data and may use an app developer's app
  When <device> asks the cloud for a notice ticket
  Then the ticket names the app's own channel
  And the ticket does not name Drive's channel

  Examples:
    | device                               |
    | the app on the member's phone        |
    | the app's offline copy in a browser  |
```

```gherkin
@local @mobile @cloud
Scenario: [ACCESS-425] An app developer's device that signs out while its notice connection opens receives no change notices
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/notice-connection.test.ts › "a stop while the notice connection opens (ACCESS-425) > opens no connection when it stops while it waits for a ticket"
  # Test: apps/local-data-server/__tests__/notice-connection.test.ts › "a stop while the notice connection opens (ACCESS-425) > closes the connecting socket at once when it stops before the broker answers"
  # Test: apps/local-data-server/__tests__/notice-connection.test.ts › "a stop while the notice connection opens (ACCESS-425) > connects with a ticket asked after the restart when it stops and starts while it waits for one"
  # Test: packages/protocol-primitives/__tests__/notices-mqtt.test.ts › "NoticeSubscriber > closes a socket that opens after a local close, and sends nothing on it"
  # Coverage: partial. The tests stop and start the shared notice connection against a fake broker, as a sign-out and a sign-in do; no test signs a member out on a real device.
  Given a member's device waits for the cloud to answer its request for a notice ticket
  When the member signs out on the device before the cloud answers
  Then the device receives no notice for the member's library
  And after the next sign-in, the device listens only with a ticket that it asked for after that sign-in
```

```gherkin
@local @mobile @cloud
Scenario Outline: [ACCESS-421] An app developer's device stops receiving notices on an app's channel within fifteen minutes after the device loses that channel
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-push-ticket.test.ts › "a computer that loses an app's channel (ACCESS-421, computer) > gets its next ticket without the app a cloud operator uninstalled"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-mobile-key.test.ts › "a phone app's notice ticket > no longer names the app's channel once the cloud no longer holds the app (ACCESS-421)"
  # Coverage: partial. The phone row's test removes the app's credential parameter, as removing an app's last surface does; no test removes only the mobile surface of an app that keeps its cloud compute.
  Given a member's <device> holds a notice connection that names an app's channel
  And <event>
  When the device asks the cloud for its next notice ticket
  Then the ticket no longer lets the device listen to the app's channel, or the cloud refuses the request
  And within fifteen minutes the device receives no notice on the app's channel

  Examples:
    | device     | event                                                  |
    | computer   | a cloud operator uninstalled the app from the cloud    |
    | phone app  | a cloud operator removed the app's mobile surface      |
```

```gherkin
@local @mobile @cloud
Scenario Outline: [ACCESS-275] An app developer's device stops receiving notices on an app's channel within seventeen minutes after a cloud operator removes the app from the member's apps
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-push-ticket.test.ts › "the apps that a computer's member may use > leaves out the channel of an app whose exchange it refuses"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-mobile-key.test.ts › "a phone app's notice ticket > is refused once the member may not use the app, as the exchange is (ACCESS-275)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "a browser copy's notice ticket > is refused once the member may not use the app, as the exchange is (ACCESS-275)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > the computer's open notice connection ends, and its next ticket leaves the app out (ACCESS-275)"
  # Coverage: partial. No test holds the open connection of a phone app or a browser copy through a removal.
  # Note: A notice names the channel that changed and holds no content (ACCESS-418). ACCESS-421 states the limit for an app that the cloud no longer holds.
  # Note: While the cloud cannot check the member's apps, every device's request gets "ACCOUNT_APPS_UNAVAILABLE". The device keeps the notice connection it has until that connection's ticket ends, and asks again.
  Given a member's <device> holds a notice connection that names an app's channel
  And a cloud operator removed the app from the member's apps
  When the device asks the cloud for its next notice ticket more than two minutes later
  Then <answer>
  And from seventeen minutes after the removal the device receives no notice on the app's channel

  Examples:
    | device       | answer                                                                        |
    | computer     | the ticket names Drive's channel and each allowed app's, and not the app's    |
    | phone app    | the cloud refuses the request with the code "APP_NOT_ALLOWED"                 |
    | browser copy | the cloud refuses the request with the code "APP_NOT_ALLOWED"                 |
```

```gherkin
@cloud
Scenario: [ACCESS-269] A member's browser keeps changes an offline-ready app made while the member may not use the app, and syncs them once the app is back
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-browser-key.test.ts › "a browser whose member may not use the app > is refused on both channels before any read, and syncs with the same key once the app is back"
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the common-record routes from the copy > keeps an offline change while the account may not use the app, and sends it once the app is back, with no call from the app (ACCESS-269)"
  # Coverage: partial. The tests run with short waits, and follow the task to the cloud. No test proves the fifteen minutes or reads the task on a computer.
  Given a member uses an offline-ready Planner in a browser
  And the browser went offline, and the member added a task there
  And a cloud operator removed Planner from the member's apps before the browser came back online
  When the browser comes back online
  Then the task reaches none of the member's other devices
  And the task stays in the browser's copy
  When the cloud operator adds Planner to the member's apps again while Planner is open in the browser
  Then the task reaches the member's computer within fifteen minutes, with no new sign-in
```

## Keeping members' data apart

Each member's common records, labels, metadata, app rows, and files form a library of the member's own. No user can see or change another user's data, unless that user gives them access. The one way to give access to a library is a view, which section "Viewing another member's library" specifies. Nothing crosses to a computer or a phone.

Some apps keep data that all their users read and change together, and the install says so. In some apps, people choose who reads and changes a part of that data, such as a project. [app-data.md](app-data.md), section "App shared data", specifies such entries. The scenarios of this section speak of common data and of personal app rows.

### Common records

```gherkin
@cloud
Scenario: [ACCESS-102] An app developer gets none of another member's records through an app acting for one member
  # Intent: confirmed
  Given two members each keep photos in their cloud libraries
  And no view connects the two members
  And an app developer's app acts for the second member
  When the app lists, counts, searches, and reads records, including by the first member's record id
  Then the app receives only the second member's records and counts
  And a read by the first member's record id answers not found
```

```gherkin
@cloud
Scenario: [ACCESS-103] An app developer can neither label, sign a file URL for, overwrite, nor delete another member's record
  # Intent: confirmed
  Given the first member holds a photo whose record id the app developer knows
  And no view connects the two members
  And the app developer's app acts for the second member
  When the app labels the record, asks for its file URL, writes over it, or deletes it
  Then each attempt fails
  And the first member's photo keeps its labels, its bytes, and its place in the library
```

```gherkin
@cloud
Scenario: [ACCESS-104] A member who adds the same photo as another member keeps a record of the member's own
  # Intent: confirmed
  Given the member and another member each add the same photo file to their libraries
  When the member views the photo in Photos
  Then the member sees the photo as the member's own record
  And a label, an edit, or a deletion by the other member leaves the member's copy unchanged
```

```gherkin
@cloud
Scenario: [ACCESS-105] A member sees none of another member's labels, caption, or freed bytes on the same photo
  # Intent: confirmed
  Given the member and another member hold the same photo
  And no view connects the two members
  And the other member labeled the photo, added a caption to its metadata, and freed its bytes on a device
  When the member opens the photo
  Then the member's photo shows none of the other member's labels or caption
  And the member's photo stays available as before
```

### App rows and files

```gherkin
@cloud
Scenario: [ACCESS-106] An app developer keeps two members' personal app rows with one fixed id apart in reads, digests, and queries
  # Intent: confirmed
  Given an app developer's app writes a personal settings row with the fixed id "prefs" for each of two members
  And no view connects the two members
  When the app reads, queries, or syncs its rows for each member
  Then the app receives only that member's "prefs" row
  And each member's sync sees no change caused by the other member's row
```

```gherkin
@cloud
Scenario: [ACCESS-107] An app developer cannot retract or overwrite one member's personal app row while acting for another
  # Intent: confirmed
  Given an app developer's app holds a personal row for the first member, and the app uses the same row id for the second member
  When the app, acting for the second member, writes or retracts a row with that id
  Then the first member's row keeps its content
  And only the second member's own row changes
```

```gherkin
@cloud
Scenario: [ACCESS-108] An app developer reaches only the acting member's part of the app's files
  # Intent: confirmed
  Given an app developer's app keeps private files for each of two members
  When the app's session for the second member asks for a file under the first member's part
  Then the request fails
  And the app reaches its own files only for the member it acts for
```

```gherkin
@cloud
Scenario: [ACCESS-109] An app developer cannot reach another member's stored objects with an app session's AWS credentials
  # Intent: confirmed
  # Note: A session that serves a view (ACCESS-593) reaches the viewed member's files for reading only, and never leaves the data server. The member never sees this layer. The scenario states the second guard that holds if the data server's own check fails; `packages/iam-permission-tests/test/user-scope.test.ts` exercises it.
  Given an app developer's app session acts for one member in the member's own library
  When the app developer uses the session's AWS credentials directly against another member's stored objects, or against objects that name no member
  Then each call fails with an access-denied error
  And the same credentials still reach the acting member's own objects
```

### Devices

```gherkin
@local @cloud
Scenario: [ACCESS-110] A member finds none of another member's records on the member's computer
  # Intent: confirmed
  Given the member and another member each have a computer signed in to their own account
  When the member waits for the computer's next sync
  Then the member's computer holds only the member's own records
```

```gherkin
@local @cloud
Scenario: [ACCESS-111] A member cannot presign, stat, or fetch another member's file with a computer's sign-in
  # Intent: confirmed
  Given a member knows the storage key of another member's photo
  When the member asks the cloud, with the computer's sign-in, to presign, stat, or fetch that key, or reads the cloud's records through the read-only routes
  Then each request fails or comes back empty
  And the member never receives the other member's bytes
```

```gherkin
@mobile @cloud
Scenario: [ACCESS-112] A member sees none of another member's photos on the member's phone
  # Intent: confirmed
  Given the member and another member each use Photos on their own phones
  When the member lets Photos on the phone sync
  Then the phone shows only the member's own photos
```

```gherkin
@local
Scenario: [ACCESS-113] An app developer cannot presign a storage key under another member's segment on a computer
  # Intent: confirmed
  Given a computer's library belongs to one member
  When an app developer's app on the computer asks the local data server to presign a storage key under another member's segment
  Then the app receives a refusal
```

### App shared data

```gherkin
@cloud
Scenario Outline: [ACCESS-634] An app developer's app gets a not-found answer for shared entries that do not exist for it
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-data-routes.test.ts › "the way to an app's shared entries > is not found for an app without them, another set and another address (ACCESS-634)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/every-route.test.ts › "a route of an app, below the address of the set of all users > knows no other set, and takes no person's ID for one (ACCESS-634)"
  Given an app developer's app acts for a member
  When the app asks for <what>
  Then the app receives a not-found answer
  And no row of the member and no shared entry changes

  Examples:
    | what                                                                                  |
    | shared entries, although its manifest declares none                                   |
    | the people of the app, although its manifest declares no shared entries               |
    | shared entries under the id of a set that does not exist                              |
    | shared entries under another member's id                                              |
    | an address below the shared entries that the platform does not name, such as notes    |
```

```gherkin
@cloud @local @mobile
Scenario Outline: [ACCESS-635] Shared entries stay out of reach for everything except the app's own signed-in page in the cloud
  # Intent: confirmed
  # Suboptimal: Phones, jobs and outside clients gain access in later versions.
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-data-routes.test.ts › "the way to an app's shared entries > leads another app to its own entries alone (ACCESS-635)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/every-route.test.ts › "a route of an app, below the address of the set of all users > answers no other door, also with the mark (ACCESS-635, ACCESS-777)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/every-route.test.ts › "a group of an app > answers no door but the app's server, also with the mark (ACCESS-635)"
  # Test: packages/storage-aurora-dsql/__tests__/integration/shared-exchange.test.ts › "what leaves the cloud > is nothing about a group, whatever a changed program asks for (ACCESS-635)"
  # Note: ACCESS-1273 states what the sync of a member's computer carries. The page may keep a copy in the browser of the tables that the app marks (ACCESS-1249).
  Given an app developer's app keeps shared entries that a member may read, for all users and in a group that the member owns
  When <caller> asks for the shared entries or the group, or tries to change one
  Then the answer refuses the caller or says that no such address exists
  And no shared entry arrives and none changes

  Examples:
    | caller                                                |
    | the member's computer, signed in to the account       |
    | the member's phone app                                |
    | a scheduled job that runs for the member              |
    | an outside client with the member's consent           |
    | a visitor who holds one of the member's public links  |
    | another app that acts for the member                  |
```

```gherkin
@cloud
Scenario Outline: [ACCESS-636] A member reaches an app's shared entries exactly when the member may use the app
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-data-routes.test.ts › "the way to an app's shared entries > opens exactly for a member who may use the app (ACCESS-636)"
  # Note: A lost app closes within two minutes, as ACCESS-263 states for the app as a whole.
  Given an app keeps shared entries
  And a member's account <account>
  When the member opens the app
  Then the member <result>

  Examples:
    | account                                    | result                                           |
    | may use all apps                           | reads and adds shared entries                    |
    | has no common data and may use the app     | reads and adds shared entries                    |
    | may use only other apps                    | gets a refusal and sees no shared entry          |
    | lost the app two minutes ago               | gets a refusal, and the member's entries stay for the others |
```

```gherkin
@cloud
Scenario: [ACCESS-643] A cloud operator who deletes a member's account leaves the member's shared entries to the others
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-data-routes.test.ts › "the way to an app's shared entries > keeps the entries of a deleted account, without its name (ACCESS-643)"
  # Test: packages/admin-installer/__tests__/clear-user-cloud-data-script.test.ts › "takes no set of an app's users for a member, so shared entries stay (ACCESS-643)"
  # Note: Under the rule "author", only a cloud operator can delete such an entry afterwards (APP-DATA-628).
  Given a disabled member added results and todos to an app's shared entries, and kept personal rows in the app
  When the cloud operator deletes the member's account and cloud library
  Then the other users of the app still find the results and the todos
  And the app receives no name for the deleted member
  And the member's personal rows are gone
```

```gherkin
@cloud
Scenario Outline: [ACCESS-776] An app developer's app gets a not-found answer for shared files that do not exist for it
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-files-routes.test.ts › "the way to an app's shared files > is not found where no such file exists for the app (ACCESS-776)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-files-routes.test.ts › "the way to an app's shared files > leads another app to its own files alone (ACCESS-776, ACCESS-777)"
  Given an app developer's app acts for a member
  When the app asks for <what>
  Then the app receives a not-found answer or an answer without the file
  And no file of the member and no shared file changes

  Examples:
    | what                                                                              |
    | shared files, although its manifest declares shared entries alone                 |
    | a shared file of another app by its id                                            |
    | shared files under the id of a set that does not exist                            |
    | shared files under another member's id                                            |
    | a file that the app removed                                                       |
    | a file that a member uploaded and that the app has not confirmed                  |
    | an address below the shared files that the platform does not name                 |
```

```gherkin
@cloud @local @mobile
Scenario Outline: [ACCESS-777] Shared files stay out of reach for everything except the app's own server in the cloud
  # Intent: confirmed
  # Suboptimal: Outside clients and jobs gain access in later versions.
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/every-route.test.ts › "a route of an app, below the address of the set of all users > answers no other door, also with the mark (ACCESS-635, ACCESS-777)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-files-routes.test.ts › "the way to an app's shared files > leads another app to its own files alone (ACCESS-776, ACCESS-777)"
  Given an app developer's app keeps shared files that a member may open, for all its users and in a group of the member
  When <caller> asks for a shared file, starts an upload or tries to remove a file
  Then the answer refuses the caller or says that no such address exists
  And no link arrives and no shared file changes

  Examples:
    | caller                                                    |
    | the member's computer, signed in to the account           |
    | the member's phone app                                    |
    | an offline copy in the member's browser                   |
    | a scheduled job that runs for the member                  |
    | an outside client with the member's consent               |
    | a visitor who holds one of the member's public links      |
    | a member who views another member's library               |
    | another app that acts for the member                      |
```

```gherkin
@cloud
Scenario Outline: [ACCESS-778] A member reaches an app's shared files exactly when the member may use the app
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-files-routes.test.ts › "the way to an app's shared files > opens exactly for a member who may use the app (ACCESS-778)"
  # Note: A lost app closes within two minutes, as ACCESS-263 states for the app as a whole. A link that the member already holds ends by itself (APP-DATA-766).
  Given an app keeps shared files
  And a member's account <account>
  When the member opens the app
  Then the member <result>

  Examples:
    | account                                    | result                                                     |
    | may use all apps                           | opens and adds shared files                                |
    | has no common data and may use the app     | opens and adds shared files                                |
    | may use only other apps                    | gets a refusal and opens no shared file                    |
    | lost the app two minutes ago               | gets a refusal, and the member's files stay for the others |
```

```gherkin
@cloud
Scenario: [ACCESS-779] A cloud operator who deletes a member's account leaves the member's shared files to the others
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-files-routes.test.ts › "the way to an app's shared files > stays open to the others after an account is deleted (ACCESS-779)"
  Given a disabled member uploaded shared files of an app, and kept personal files in the app
  When the cloud operator deletes the member's account and cloud library
  Then the other users of the app still open the shared files
  And the member's personal files are gone
```

### App shared data on a computer

```gherkin
@local @cloud
Scenario: [ACCESS-1273] A member's computer syncs the member's own rows of an app and receives no entry of other people
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/shared-data-cloud-required.test.ts › "shared entries on a computer > stay in the cloud while the app's personal rows sync (ACCESS-1273)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/every-route.test.ts › "a route of an app, below the address of the set of all users > answers shared entries in a sync to a browser's copy alone (ACCESS-635, ACCESS-1273)"
  # Note: The owner decided on 2027-01-01 that app shared data stays off a computer's connection to the cloud. APP-DATA-637 states what the app on the computer learns.
  Given an app keeps the member's own drafts and a list of todos that all its users share
  And the app runs on the member's computer, which is signed in to the account
  When the computer syncs
  Then the member's drafts reach the cloud
  And the computer's database holds no todo
  And a changed program on the computer that asks the sync for the todos gets none
```

### Groups in app shared data

[app-data.md](app-data.md), section "Groups in app shared data", specifies what a group is and who changes it.

```gherkin
@cloud
Scenario Outline: [ACCESS-957] An app developer's app learns nothing about a group from a person who is not in it
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "a person outside a group's list > learns nothing of a group to which the person never belonged (ACCESS-957)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "a person outside a group's list > learns nothing after the owner took the person off the list (ACCESS-957)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "a person outside a group's list > learns nothing of a deleted group, not even as its owner (ACCESS-957)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "a person outside a group's list > learns nothing at another app's address, also with a place in the group (ACCESS-957)"
  Given an app developer's app acts for a member, and knows the id of <group>
  When the app reads, adds, changes or deletes an entry of the group, asks for its people, changes them, or deletes the group
  Then the app receives the same not-found answer to each request as for an id that no group ever had
  And no entry, no group and no right changes

  Examples:
    | group                                                     |
    | another person's group to which the member never belonged |
    | a group whose owner took the member off the list          |
    | a group that its owner deleted                            |
    | a group of another app in which the member can write      |
```

```gherkin
@cloud
Scenario Outline: [ACCESS-958] A member's place in a project pauses while the member may not use the app
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "a person without the app > pauses in the group and comes back with the right (ACCESS-958)"
  # Note: The app closes within two minutes, as ACCESS-263 states. The project's owner still sees the member on the list and can take the right away in the meantime.
  Given a member <right> another member's project
  When a cloud operator takes the app away from the member
  Then within two minutes the member can load nothing more of the project
  And the others in the project find everything that the member added
  When the cloud operator gives the app back
  Then the member <right> the project as before

  Examples:
    | right         |
    | can only read |
    | can write in  |
```

```gherkin
@cloud
Scenario: [ACCESS-959] A cloud operator who deletes an account takes it off the list of every group and leaves its entries
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "a group whose people lose an account > keeps the entries of a member who is gone (ACCESS-959)"
  # Test: packages/admin-installer/__tests__/clear-user-cloud-data-script.test.ts › "takes the member off the lists of groups, and touches no group (ACCESS-959)"
  Given a disabled member could write in another person's project and added tasks to it
  When the cloud operator deletes the member's account and cloud library
  Then the app no longer lists the member among the people of the project
  And the others in the project still find the tasks
  And a new account with the same email address does not see the project
```

```gherkin
@cloud
Scenario: [ACCESS-960] A member goes on working in a project whose owner lost the app
  # Intent: unclear
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "the owner of a group > is missed by nobody while the account has no app (ACCESS-960)"
  Given the member can write in a project, a second member can read it, and a cloud operator took the app away from its owner
  When the member loads the page again
  Then the member still sees the project and can add and change tasks, and the second member can still read it
  And nobody can change the people of the project or delete it
  When the cloud operator gives the app back to the owner
  Then the owner manages the project as before
```

```gherkin
@cloud
Scenario: [ACCESS-961] A cloud operator who deletes the account of a group's owner leaves the group to its people
  # Intent: unclear
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "a group whose people lose an account > goes on without its owner, and nobody manages it (ACCESS-961)"
  Given a disabled member owns the project "Trip", in which another member can write, and the project "Diary" without other people
  When the cloud operator deletes the disabled member's account and cloud library
  Then the other member still sees "Trip" and can add and change tasks
  And nobody can change the people of "Trip" or delete it
  And nobody can open "Diary" in the app, and its tasks count in the confirmation before the cloud operator deletes the app's data
```

```gherkin
@cloud
Scenario Outline: [ACCESS-1184] An app developer's app learns nothing about the files of a group from a person who is not in it
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-group-files-routes.test.ts › "a person outside a group's list > learns nothing about its files, by the same answers as for an unknown group (ACCESS-1184)"
  Given an app developer's app keeps files in groups, and acts for a member
  And the app knows the id of <group> and the id of one of its files
  When the app starts an upload in the group, confirms the file, asks for its link and removes it
  Then the app receives the same not-found answer to each request as for an id that no group ever had
  And everybody in the group opens the same files as before

  Examples:
    | group                                                                |
    | another person's group to which the member never belonged            |
    | a group whose owner took the member off the list                     |
    | another person's group, where the member is an admin without a place |
    | a group that its owner deleted                                       |
    | a group of another app in which the member can write                 |
```

```gherkin
@cloud
Scenario: [ACCESS-1195] A cloud operator who deletes an account leaves the files that it uploaded to other people's groups
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-group-files-routes.test.ts › "the files of a person whose account is gone > stay with the groups of other people, whose owners can remove them (ACCESS-1195)"
  Given a disabled member could write in another person's project and attached files to its tasks
  When the cloud operator deletes the member's account and cloud library
  Then everybody in the project still opens these files
  And the project's owner can remove them
```

```gherkin
@cloud
Scenario: [ACCESS-1190] A cloud operator who deletes an account frees the room of the projects that nobody else could open
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/clear-user-cloud-data-script.test.ts › "deletes the groups that the member owns alone, and says so before (ACCESS-1190)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-group-files-routes.test.ts › "the groups of a person whose account is gone > leave the room when nobody else could open them, and the others stay (ACCESS-1190)"
  # Test: packages/admin-installer/__tests__/clear-user-cloud-data-script.test.ts › "the files of the member's deleted groups > are marked after the groups, for the app to delete (ACCESS-1190)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-group-files-routes.test.ts › "the groups of a person whose account is gone > lose their files to the app's next uploads, although the script may delete none (ACCESS-1190)"
  # Note: The cloud keeps a record of "Diary" with the date of the deletion. Its tasks stay in the database, no longer reachable, until the app's data is deleted.
  # Note: The files of "Diary" are no longer reachable and take no room at once. They leave the storage with later uploads and removals in the app, two hours later at the earliest. Without a later upload or removal, they stay until the app's data is deleted.
  # Note: The storage of a real deployment keeps an older version of each deleted file without an end, as for a file that somebody removes alone.
  Given a disabled member owns the project "Diary" without other people, and its files take almost all the room that the app has for files
  And the disabled member also owns the project "Trip" with files, in which another member can write
  When the cloud operator deletes the disabled member's account and cloud library
  Then the other member can attach new files to tasks of "Trip"
  And the other member still opens every file of "Trip"
```

```gherkin
@cloud
Scenario: [ACCESS-1196] A cloud operator learns which files of a deleted account are still in the storage
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/clear-user-cloud-data-script.test.ts › "the files of the member's library > end the run with an error when AWS refuses them, and the next command (ACCESS-1196)"
  # Note: The bucket refuses the files of an app to everybody without the tag of the app, the AWS administrator included.
  Given a disabled member without apps has files of Photos in the cloud library
  And the cloud operator's AWS sign-in has no tag for Photos
  When the cloud operator runs the script that deletes the member's cloud data
  Then the script deletes everything else
  And the output says how many files are left, and the command that deletes them with the tag for Photos
  And the script ends with status 1
```

```gherkin
@cloud
Scenario: [ACCESS-1197] A project that nobody can open any more keeps its tasks and files until the app's data is deleted
  # Intent: unclear
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-group-files-routes.test.ts › "the groups of a person whose account is gone > stay with their files when the last other person goes after the owner (ACCESS-1197)"
  # Note: Nobody can open, change or delete the project in the app, and its files count toward the room of the app.
  Given the account of the owner of the project "Trip" is gone, and one other member can write in "Trip"
  When the cloud operator deletes this member's account and cloud library too
  Then nobody can open "Trip" in the app
  And its tasks and files stay until the cloud operator deletes the app's data
```

## Viewing another member's library

A member can let one other member of the same deployment look at the member's own library in one app, and change nothing. The app's manifest lists what such a view opens, and a cloud operator approves the list at the install. The member starts the view with a link, and the other member accepts. Photos' pages for a view live in starkeep-apps [photos-sharing-and-cloud.md](https://github.com/starkeep-org/starkeep-apps/blob/main/scenarios/photos-sharing-and-cloud.md).

### Starting a view

```gherkin
@cloud
Scenario: [ACCESS-590] An app developer's app gets a link code that lets one other member view the signed-in member's library
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/library-views-routes.test.ts › "an invitation > answers a code for seven days, and lets nobody in until somebody accepts it (ACCESS-590)"
  # Note: The code appears in this one answer only. The list of views names the waiting invitation without its code.
  Given a cloud operator approved an app whose manifest lets members view each other's libraries
  And a member is signed in to the app in the cloud
  When the app asks for an invitation for the member
  Then the app receives a code and the time seven days later at which the code expires
  And no other member can view the member's library until one accepts the code
```

```gherkin
@cloud
Scenario: [ACCESS-591] Only the first of two members who accept one link code gets the view
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/library-views-routes.test.ts › "an invitation > goes to the first of two people who accept it at once (ACCESS-591)"
  # Coverage: partial. The test runs both requests at once on one Postgres connection, one transaction after the other. No test accepts from two functions of a real cloud.
  Given a member's app made a link code
  And two other members of the deployment both hold the code
  When both members accept the code in the app at the same moment
  Then one of them can view the first member's library
  And the other one reads that the link no longer works, and sees nothing of the library
```

```gherkin
@cloud
Scenario Outline: [ACCESS-592] An app developer's app gets a refusal for a link code that cannot start a view
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/library-views-routes.test.ts › "an invitation > answers the same for a used, an expired, a taken back and an unknown code (ACCESS-592)"
  # Note: An unknown, a used and an expired code get one answer, so nobody learns from the answer whether a code ever existed.
  Given a member is signed in to the app in the cloud
  When the app accepts <code> for the member
  Then the app receives an answer that <answer>
  And nobody can view a library that was closed before

  Examples:
    | code                                                | answer                          |
    | a code that another member already accepted         | no such invitation exists       |
    | a code that expired                                 | no such invitation exists       |
    | a code whose invitation the owner took back         | no such invitation exists       |
    | a code that nobody made                             | no such invitation exists       |
    | a code that the member made for the member's library | the code is the member's own    |
```

```gherkin
@cloud
Scenario: [ACCESS-600] A member who accepts a second link from the same person holds one view, and one end closes it
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/library-views-routes.test.ts › "who a view admits > the viewer of the second link through one view, which one end closes (ACCESS-600)"
  Given a member already views another member's library in an app
  And the other member sent the member a second link
  When the member accepts the second link
  Then the app shows the other member's library once
  And the member can view nothing of the library after the other member ends the view once
```

### What a view opens

```gherkin
@cloud
Scenario: [ACCESS-593] An app developer's app reads exactly what the approved list names through a view
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/library-views-routes.test.ts › "what a view opens > reads the list, the changes, the links, a caption and the albums (ACCESS-593)"
  # Note: Photos' list names photos and videos, the captions, and the albums that are not deleted. A new photo needs no new link.
  Given a member views another member's library in Photos
  When Photos, acting for the member, reads the view's photo list, its changes, its file links, one photo's caption and the albums
  Then Photos receives the other member's photos and videos, including one that arrived after the view began
  And Photos receives the caption and the albums of the other member
  And the member's own library answers as before at its own address
```

```gherkin
@cloud
Scenario Outline: [ACCESS-594] An app developer's app receives nothing outside the approved list through a view
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/library-views-routes.test.ts › "what a view opens > answers nothing outside the approved list (ACCESS-594)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/library-views-routes.test.ts › "what a view opens > gives no link to a picture that the app made of a closed record (ACCESS-594)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/every-route.test.ts › "a route of an app, below the address of a view > knows exactly these reads of records"
  # Note: The manifest's list decides, so a table or a column that the app adds later stays closed until a cloud operator approves a list that names it.
  Given a member views another member's library in Photos
  When Photos, acting for the member, asks through the view for <what>
  Then Photos receives none of it

  Examples:
    | what                                                                     |
    | a document that the other member keeps                                   |
    | a picture that Photos made of such a document                            |
    | a photo in the other member's trash, or its caption                      |
    | a crop of a photo                                                        |
    | the names of the people on a photo, also as a filter of the photo list   |
    | a label that another app wrote                                           |
    | an album that the other member deleted                                   |
    | a column or a table of Photos that the list leaves out                   |
    | the captions of all photos in one request                                |
    | the other member's public links                                          |
    | the other member's cover picture                                         |
    | the other member's rows in another app                                   |
```

```gherkin
@cloud
Scenario: [ACCESS-595] An app developer's app can change nothing in the library it views
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/library-views-routes.test.ts › "what a view opens > changes nothing in the other library (ACCESS-595)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/library-view-walls.test.ts › "the database connection of a view > sends no write, with the closed list and the types switched off"
  # Note: The scenario covers every request that writes, such as adding a file, a label, a caption, an album or a public link.
  Given a member views another member's library in Photos
  When Photos, acting for the member, sends each request that would add, change or delete something through the view
  Then each request is answered as not found
  And the other member's photos, labels, captions, albums and links stay as they were
```

```gherkin
@cloud
Scenario: [ACCESS-596] An app developer's app learns nothing about a view between two other members
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/library-views-routes.test.ts › "who a view admits > nobody else, and it tells nobody that it exists (ACCESS-596)"
  Given a member lets a second member view the member's library
  And an app acts for a third member and knows the view's id
  When the app reads, ends or changes the view for the third member
  Then each read receives the same answer as for an id that never existed
  And the second member still sees the first member's library
```

```gherkin
@cloud @local @mobile
Scenario Outline: [ACCESS-603] A member's view stays out of reach for everything except the app's own signed-in page in the cloud
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/every-route.test.ts › "a route of an app, below the address of a view > answers no other door (ACCESS-603)"
  # Coverage: partial. The test sends the requests with each kind of proof. No test runs a computer, a phone app or an offline copy against a view.
  Given a member views another member's library in Photos
  When <caller> asks for the other member's photos through the view
  Then the answer says that no such address exists, or refuses the caller
  And nothing of the other member's library arrives

  Examples:
    | caller                                                       |
    | the member's computer, signed in to the member's account     |
    | the member's phone app                                       |
    | an offline copy in the member's browser                      |
    | a scheduled job that runs for the member                     |
    | an outside client with the member's consent                  |
    | a visitor who holds one of the member's public links         |
```

### Ending a view

```gherkin
@cloud
Scenario Outline: [ACCESS-597] A member's view of another library closes soon after either person ends it
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/library-views-routes.test.ts › "who a view admits > nobody after ada ends it (ACCESS-597)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/library-views-routes.test.ts › "who a view admits > nobody after bob ends it (ACCESS-597)"
  # Coverage: partial. The tests end the view in the function that holds it in memory, and check the life of a link. No test waits two minutes in a cloud.
  # Note: A picture that the browser already saved stays with the person who saved it.
  Given a member views another member's library in Photos
  When <person> ends the view
  Then within two minutes the member can load nothing more from the other library
  And a file address that the member's page already holds stops working within 62 minutes
  And the member's own library stays as it was

  Examples:
    | person           |
    | the other member |
    | the member       |
```

```gherkin
@cloud
Scenario: [ACCESS-598] A cloud operator sees who views whose library, and ends a view
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/users-section.test.tsx › "the views between members > [ACCESS-598] show both people and the app, and go when the operator ends one"
  Given a member views another member's library in Photos
  When the cloud operator opens the Cloud Users section
  Then the section shows both email addresses and the app of the view
  And after the cloud operator ends the view, the section no longer lists it
  And within two minutes the member can load nothing more from the other library
```

```gherkin
@cloud
Scenario: [ACCESS-609] A cloud operator lists and ends views from the terminal
  # Intent: confirmed
  # Test: packages/cli/__tests__/user-views-command.test.ts › "lists each view with its ID, both people and the app, and ends one (ACCESS-609)"
  Given a member views another member's library in Photos
  When the cloud operator runs "starkeep user views"
  Then the output lists the view with its id, both email addresses and the app
  And after "starkeep user views --end <id>" the next list no longer holds the view
```

```gherkin
@cloud
Scenario: [ACCESS-599] A cloud operator finds no way to let one member view another's library
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/integration/cloud-library-views.test.ts › "the table of the views of a library > the installer's role sees and ends them, and opens none (ACCESS-599)"
  # Test: apps/admin-web/__tests__/users-section.test.tsx › "the views between members > [ACCESS-599] offer no way to start one"
  # Note: The rule covers Starkeep's own tools. The holder of the AWS account's credentials can still act as the administrator of the database, and a cloud operator can still set a new password for an account.
  Given two members of the deployment have no view between them
  When the cloud operator looks for a way to start one in the Cloud Users section or with "starkeep user"
  Then neither offers one
  And the database refuses a new view from the cloud operator's own session
```

```gherkin
@cloud
Scenario Outline: [ACCESS-601] A member's view pauses while one of the two people may not use the app
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/library-views-routes.test.ts › "who a view admits > nobody while ada may not use the app, and Bob again afterwards (ACCESS-601)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/library-views-routes.test.ts › "who a view admits > nobody while bob may not use the app, and Bob again afterwards (ACCESS-601)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/library-views-routes.test.ts › "who a view admits > no viewer without common data (ACCESS-601)"
  # Note: An account that a cloud operator disables keeps the view it gave, as it keeps its public links. The other member or a cloud operator can end the view.
  Given a member views another member's library in Photos
  When a cloud operator <change>
  Then within two minutes the member can load nothing more from the other library
  And the member sees the other library again after the cloud operator reverses the change

  Examples:
    | change                                                   |
    | takes Photos away from the other member                  |
    | takes Photos away from the member                        |
    | takes common data away from the member                   |
```

```gherkin
@cloud
Scenario Outline: [ACCESS-602] A cloud operator who deletes an account and its cloud library ends every view of that account
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/clear-user-cloud-data-script.test.ts › "ends the views that the member gave and holds, before the rows go (ACCESS-602)"
  Given a member views another member's library in Photos
  And a cloud operator disabled the account of <person>
  When the cloud operator deletes the account and its cloud library
  Then the Cloud Users section lists no view of that account
  And a new account with the same email address has no view

  Examples:
    | person           |
    | the member       |
    | the other member |
```

```gherkin
@cloud
Scenario: [ACCESS-608] A cloud operator who uninstalls an app ends every view in the app
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/dsql-ddl.test.ts › "uninstall DDL > ends every view in the app, on a cloud that has the table of views (ACCESS-608)"
  # Test: packages/admin-installer/__tests__/dsql-ddl.test.ts › "uninstall DDL > leaves no old view to a reinstall, also after an uninstall by a build that knew none (ACCESS-608)"
  Given a member views another member's library in Photos
  When the cloud operator uninstalls Photos from the cloud, keeping its data, and installs Photos again
  Then the member sees only the member's own library
  And a new view needs a new link
```

```gherkin
@cloud
Scenario: [ACCESS-606] A member's viewer loses what an app update takes off the list
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/library-views-routes.test.ts › "an app update > closes what it takes off the list (ACCESS-606)"
  Given a member lets another member view the member's library in Photos, captions included
  When a cloud operator installs a Photos version whose list leaves the captions out
  Then within two minutes the other member can load no more of the member's captions
  And the other member still sees the photos and the albums
```

```gherkin
@cloud
Scenario: [ACCESS-607] A member's viewer sees what an app update adds to the list
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/library-views-routes.test.ts › "an app update > shows an existing viewer the addition too, once a cloud operator installed it (ACCESS-607)"
  # Test: packages/admin-installer/__tests__/consent-text.test.ts › "the consent to views of a library > says that existing viewers see what an update adds"
  # Test: apps/admin-web/__tests__/app-update.test.tsx › "Start when both installs are behind > says that existing viewers of a library see what the cloud's update adds (ACCESS-607)"
  # Note: The cloud operator's approval decides for every member who already lets somebody view the library. The member gets no message.
  Given a member lets another member view the member's photos in Photos
  And a Photos update lets a view show more than before, and its consent says "People who already view another person's photos in Photos will also see what this version adds."
  When a cloud operator approves the consent and installs the update in the cloud
  Then within two minutes the other member sees the addition too, without a new link
```

```gherkin
@cloud
Scenario Outline: [ACCESS-645] A cloud operator learns that an app version opens old views again
  # Intent: unclear
  # Test: packages/admin-installer/__tests__/consent-text.test.ts › "the consent to views of a library > says so too when views remain from before a version without a list"
  # Test: packages/operator/__tests__/integration/library-views.test.ts › "the list of the cloud's apps marks each app that somebody views a library in"
  # Test: apps/admin-web/__tests__/cloud-apps-section.test.tsx › "an app with a public site > speaks of old views in a redeploy after a version without a list only when one remains: true (ACCESS-645)"
  # Test: apps/admin-web/__tests__/app-update.test.tsx › "Start when both installs are behind > speaks of old views after a version without a list only when one remains: true (ACCESS-645)"
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "an app that offers views again after a version without them (ACCESS-645) > starkeep update says so only when a view remains: true"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/library-views-routes.test.ts › "an app update > opens an old view again after a version without a list, and no ended one (ACCESS-645)"
  # Coverage: partial. No single test holds the consent and the reopened view.
  Given a member let another member view the member's photos in Photos
  And the cloud operator installed a Photos version that lets nobody view a library, so the other member lost the member's photos
  And <change since then>
  When the cloud operator updates Photos in the cloud to a version that lets members view each other's libraries
  Then the consent <says or leaves out> "People who already view another person's photos in Photos will also see what this version adds."
  And within two minutes after the approval, the other member <result>

  Examples:
    | change since then                            | says or leaves out | result                                             |
    | nobody ended the view                        | says               | sees the member's photos again, without a new link |
    | the member ended the view, the only one left | leaves out         | still sees only the other member's own photos      |
```

## Sharing with another member

```gherkin
@cloud
Scenario: [ACCESS-114] A member shares an album with another member of the deployment
  # Intent: confirmed
  # Note: Planned, not built. A view (ACCESS-593) opens a whole library and no chosen set of photos, and Photos' share route answers "not implemented".
  Given another member belongs to the same deployment
  When the member shares a set of photos with the other member in cloud Photos
  Then the photos stay in the member's own library, with one stored copy
```

```gherkin
@cloud
Scenario: [ACCESS-190] A member sees the photos another member shared, until the other member removes them
  # Intent: confirmed
  # Note: Planned, not built, as ACCESS-114's note says.
  Given another member of the deployment shared a set of photos with the member in cloud Photos
  When the member opens cloud Photos
  Then the member sees the shared photos
  And the member's view loses each photo the other member removes from the share or deletes
```

## What an app may reach

An app signs every request to a data server with its own credential. The install's type grants then decide which records the app may read and write. These rules hold on the local data server and in the cloud alike.

### App credentials

- A cloud app's signing credential survives a reinstall, and sync keeps validating: see APP-LIFE-124 in [app-lifecycle.md](app-lifecycle.md) (formerly ACCESS-115).

```gherkin
@local @cloud
Scenario Outline: [ACCESS-116] An app developer gets a not-authenticated answer for a wrongly signed request
  # Intent: confirmed
  Given an app developer's app holds its installed credential
  When the app sends a data server a request signed with <fault>
  Then the request fails as not authenticated
  And the app receives no data and changes nothing

  Examples:
    | fault                                                  |
    | a wrong secret                                         |
    | another app's id                                       |
    | a signature made for another path                      |
    | a timestamp outside the freshness window               |
    | a body changed after signing                           |
    | no signature headers at all                            |
```

```gherkin
@local @cloud
Scenario: [ACCESS-117] An app developer gets a not-authenticated answer for an app with no installed credential
  # Intent: confirmed
  Given an app developer's app was never installed on this computer or in this cloud
  When the app developer sends the data server a request signed under that app's id
  Then the request fails as not authenticated
```

```gherkin
@local
Scenario: [ACCESS-118] An app developer sees 401s and a visible error state when the app's credential is damaged
  # Intent: confirmed
  # Review: The step "the installed credential file … was damaged" names no cause for the damage. Name the cause, or remove the scenario.
  Given the installed credential file of an app developer's app was damaged on a member's computer
  When the app developer opens the app on that computer
  Then the app's data requests fail with 401 answers
  And the app shows a visible error state instead of an empty library
```

```gherkin
@cloud @mobile
Scenario: [ACCESS-500] An app developer's app cannot change a member's email address with the member's sign-in
  # Intent: confirmed
  # Test: packages/aws-bootstrap/__tests__/bootstrap-template.test.ts › "the email address setting (STA-474) > gives no sign-in client the scope that lets people change their own email address"
  # Test: packages/admin-installer/__tests__/app-sign-in-clients.test.ts › "the scope that lets people change their own email address (STA-474) > reaches no client the installer creates or updates, and leaves a client that has it"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > the sign-in pool matches the stack's email setting, and no client lets people change their own email address"
  # Coverage: partial. The tests check what each sign-in client allows. No test sends AWS a change with a member's token.
  # Note: CLOUD-SETUP-500 states which clouds let an address change at all.
  Given a member signed in to an app developer's app, on a cloud whose accounts can change their email address
  When the app developer's app asks AWS to change the member's email address with the member's access token
  Then the app developer receives an answer that the token lacks the required scopes
  And the member still signs in with the same address
```

### Type grants

```gherkin
@local @cloud
Scenario: [ACCESS-119] An app developer cannot create or delete a record of a type the app holds only read on, or no grant on
  # Intent: confirmed
  Given an app developer's app holds a read grant on image/jpeg and no grant on document/pdf
  When the app registers a JPEG record or a PDF record, or deletes an existing JPEG record
  Then each write fails as forbidden
  And no record appears or disappears in the member's library
```

```gherkin
@local @cloud
Scenario: [ACCESS-120] An app developer cannot see an ungranted type in listings, single reads, or file links
  # Intent: confirmed
  Given a member's library holds JPEG photos and Markdown documents
  And an app developer's app holds a read grant on image/jpeg only
  When the app lists records and types, reads a Markdown record by id, and asks for a Markdown record's file URL
  Then the listings leave out every Markdown record and the document/markdown type
  And the single read and the file URL fail as forbidden
  And an app with no read grant at all receives an empty type list with a total of zero
```

```gherkin
@local @cloud
Scenario: [ACCESS-121] An app developer gets "not found" for a missing record without the grant
  # Intent: confirmed
  Given an app developer's app holds no grant on document/markdown
  When the app reads a record id that does not exist
  Then the app receives a not-found answer, as an app with the grant would
```

```gherkin
@local
Scenario: [ACCESS-122] An app developer cannot upload a PDF through an app with grants on images only
  # Intent: confirmed
  Given an app developer's app holds grants on the image category only
  When the app uploads the bytes of a PDF document
  Then the upload fails as forbidden
  And the member's library holds no new bytes
```

```gherkin
@local
Scenario: [ACCESS-123] An app developer can upload only the formats that the app's type grant names
  # Intent: confirmed
  # Note: File uploads and record creation accept the same formats, the ones the member approved in the consent dialog.
  Given an app developer's app holds a readwrite grant on image/jpeg only
  When the app uploads PNG bytes
  Then the upload fails as forbidden
  And an upload of JPEG bytes goes ahead
```

```gherkin
@local @cloud
Scenario: [ACCESS-124] An app developer sees Drive read and write every type with no grant rows
  # Intent: confirmed
  Given Drive holds no grant rows on the deployment
  When Drive lists, reads, and writes records of every type, other/other included
  Then each operation succeeds
```

```gherkin
@local @cloud
Scenario: [ACCESS-125] An app developer cannot write metadata through an app that may only read a category
  # Intent: confirmed
  Given an app developer's app holds a read grant on image/jpeg without a metadata-write grant
  When the app writes image metadata to an existing JPEG record through the metadata route
  Then the write fails as forbidden
  And the record gains no metadata
```

```gherkin
@local @cloud
Scenario: [ACCESS-174] An app developer gets a metadata write judged by the record's own type, not the type the request names
  # Intent: confirmed
  # Note: An app that holds metadata-write grants on both categories writes into the video record's own metadata. A column that only images have fails as invalid, and the columns the two categories share land on the video record.
  Given an app developer's app holds a metadata-write grant on the image category and no grant on the video category
  When the app writes metadata that names the image category to a video record
  Then the write fails as forbidden
  And the video record gains no metadata
```

```gherkin
@local @cloud
Scenario: [ACCESS-175] An app developer reads metadata only with a grant on the record's own type
  # Intent: confirmed
  Given an app developer's app holds a read grant on image/jpeg only
  When the app reads the image metadata of a PNG record and of its own JPEG record
  Then the PNG read fails as forbidden, although both records are images
  And the JPEG record's metadata reads normally
  And a readable record of the other/other type has no metadata to read
```

### Local file links

- A local file link serves bytes without a signature and stops working after a restart: see SHARED-194 in [common-data.md](common-data.md) (formerly ACCESS-126).
- A forged or garbage file link is refused: see SHARED-099 in [common-data.md](common-data.md) (formerly ACCESS-127).

## Outside clients

A member lets an outside client, such as a script or an MCP client, act for the member through one app. The member creates a token on the consent page, or approves an MCP client through OAuth. Either way the client acts as the app, for the member, at a mode the member chose. Scheduled-job tokens belong to [app-data.md](app-data.md).

### Creating a token on the consent page

```gherkin
@cloud
Scenario: [ACCESS-128] A member creates a read token for one app, with a 90-day expiry by default
  # Intent: confirmed
  # Note: The member signs in before the form shows (ACCESS-129).
  Given a member opens the consent page for an outside client
  When the member names the program, picks Probe, and accepts the preselected choices
  Then the member receives a token that reads through Probe for the member
  And the page says the program "may now read" the member's Probe data until a date ninety days out
```

```gherkin
@cloud
Scenario: [ACCESS-129] A member signs in on the managed login page, reads the account on the consent page, and sees the new token once after a click there
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-routes.test.ts › "the consent flow > signs in first, through the connectors client, with PKCE"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-routes.test.ts › "the consent flow > names the account and creates nothing before the member's click (ACCESS-885)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-routes.test.ts › "the consent flow > creates one row with its own sealed refresh token and shows a token once"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > an app on its own address > creates a token and turns a job on at connect.<domain>, each on a page that names the account (ACCESS-129, APP-DATA-093)"
  # Note: A member whose browser is still signed in on the managed login page sees the consent page at once. An MCP client's approval has the same order (ACCESS-154).
  Given a member follows an app's link to the consent page
  When the member signs in on the managed login page
  Then the consent page names the member's account, with the link's app and program filled in
  And no token exists yet
  When the member picks a mode and chooses "Create the token"
  Then the consent page shows the new token once
  And the token does not appear again after the member leaves the page
```

```gherkin
@cloud
Scenario: [ACCESS-130] A member can pick only installed web apps that declare an outside-client route
  # Intent: confirmed
  # Note: Every member sees the same apps. ACCESS-270 states what an account that may not use the chosen app gets.
  Given the deployment runs Probe, which declares an outside-client route, and Photos, which declares none
  When a member opens the consent page
  Then the page offers Probe and not Photos
  And a form that the member posts for Photos, or with an unsupported expiry, creates no token
```

```gherkin
@cloud
Scenario: [ACCESS-131] A member gets no token from a cross-site post or a post without the page's CSRF token
  # Intent: confirmed
  Given a member is signed in to the consent page
  When the member opens another site's page that posts the consent form, or sends a post without the page's CSRF token
  Then the post creates no token
```

```gherkin
@cloud
Scenario: [ACCESS-133] A member gets no token for an app uninstalled while the consent page was open
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-routes.test.ts › "the consent flow > refuses an app uninstalled since the page opened, and ends the sign-in (ACCESS-133)"
  # Note: A callback whose state does not match the browser's creates nothing either.
  Given a member filled in the consent form for Probe
  And a cloud operator uninstalled Probe before the member submitted the form
  When the member submits the form
  Then the page shows "No app called probe serves outside clients here."
  And no token appears on the connections page
```

```gherkin
@cloud
Scenario: [ACCESS-134] A member opens the consent and connections pages only on the gateway's own hostname or on "connect.<domain>"
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-address.test.ts › "connect.<domain> > answers the pages and what a program reads there, and nothing else (ACCESS-134)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-address.test.ts › "connect.<domain> > refuses every consent path on a request that came through CloudFront, on any host (ACCESS-864)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-routes.test.ts › "the consent flow > fills in the link's app and program, read and 90 days, and stays out of frames"
  Given a member has an account on a deployed cloud
  When the member opens the consent page through the CloudFront address
  Then the member receives a not-found page
  And a link to the page on the gateway's own hostname opens the page there, or on "connect.<domain>" once that address serves the pages
  And the page refuses to show inside a frame
```

```gherkin
@cloud
Scenario: [ACCESS-511] A member without common data gets no token on the consent page for an app that nobody chose for the account
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-routes.test.ts › "the consent flow > of an account without common data > refuses an app that nobody chose, and ends the refresh token (ACCESS-511)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/oauth-authorize.test.ts › "the consent page > refuses an account without common data for an app that nobody chose, and ends its refresh token (ACCESS-511)"
  Given a member's account may use all apps
  And a cloud operator cleared the member's "Common data" box in admin-web's Users section
  When the member signs in, picks Planner on the consent page and submits the form
  Then the browser shows "This account cannot use Planner on this cloud."
  And the page shows no token
```

```gherkin
@cloud
Scenario: [ACCESS-532] A member without common data creates a token for a chosen app
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-routes.test.ts › "the consent flow > of an account without common data > creates a token for a chosen app (ACCESS-532)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/delegation-routes.test.ts › "the delegated branch, on real SQL > follows the list of apps once the member lost common data (ACCESS-147, ACCESS-527)"
  Given a member's account has no common data and may use Planner
  When the member signs in, picks Planner on the consent page and submits the form
  Then the consent page shows the new token once
  And an outside program reads the member's tasks with the token
```

```gherkin
@cloud
Scenario: [ACCESS-270] A member gets no token on the consent page for an app the account may not use
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-routes.test.ts › "an account that may not use every app > gets no token for an app that it may not use, and its sign-in ends (ACCESS-270)"
  # Note: The form also offers apps that the account may not use.
  Given Planner and Probe serve outside clients
  And a member's account may use Probe only
  When the member signs in, picks Planner on the consent page and submits the form
  Then the browser shows "This account cannot use Planner on this cloud."
  And the member's connections page lists no token for Planner
```

### What a token reaches

```gherkin
@cloud
Scenario: [ACCESS-135] A member reads records and app rows and adds labels with a read token
  # Intent: confirmed
  Given a member created a read token for Probe
  When the member uses the token in an outside client to read records, read Probe's rows, and add a label
  Then the member's client receives the member's records and rows
  And the member finds the label on the record afterwards
```

```gherkin
@cloud
Scenario: [ACCESS-136] A member cannot write a row with a read token
  # Intent: confirmed
  Given a member created a read token for Probe
  When the member writes a Probe row with the token in an outside client
  Then the write fails as forbidden
  And the member finds Probe's rows unchanged
```

```gherkin
@cloud
Scenario: [ACCESS-137] A member writes and deletes rows and records with a readwrite token, and deleted records go to the Trash
  # Intent: confirmed
  Given a member created a readwrite token for Probe
  When the member uses the token in an outside client to write a row and a record and then delete each
  Then the member finds the record in the Trash and the row gone from Probe
  And the member can still restore the record within the trash window
```

```gherkin
@cloud
Scenario: [ACCESS-138] A member cannot erase bytes, restore from the Trash, thaw, sync, publish public links, or read settings with a token
  # Intent: confirmed
  Given a member created a readwrite token for Probe
  When the member uses the token in an outside client to erase a file's bytes, restore a record from the Trash, thaw archived bytes, run a sync exchange, publish a public link, or read the deployment's settings
  Then each call fails as forbidden
  And a call to a route the platform added later is refused until someone opens it to tokens
```

```gherkin
@cloud
Scenario: [ACCESS-139] A member reads only the member's own rows with a token
  # Intent: confirmed
  Given the member and another member each created a token for Probe
  When the member reads Probe's rows with the member's token
  Then the member's client receives only the member's own rows
```

```gherkin
@cloud
Scenario: [ACCESS-140] An app developer gets a gateway 401, and no run of the app's code, for another app's token, an expired token, or a forged token
  # Intent: confirmed
  Given a member created a token for Probe, the app developer's app
  When the app developer presents a token for another app, an expired token, a token signed by another key, a scheduled job's token, or garbage on Probe's outside-client route
  Then the app developer receives a 401 at the gateway
  And Probe's code never runs for the request
```

```gherkin
@cloud
Scenario: [ACCESS-141] An app developer gets a bare 401 from an outside-client route called without a token
  # Intent: confirmed
  Given an app developer declares an outside-client route for Probe's MCP tools
  When the app developer calls the route with no token
  Then the app developer receives a 401 that says a bearer token is expected
```

```gherkin
@cloud
Scenario: [ACCESS-142] A member gets a 403, not a 401, for a token used on the gateway's own hostname
  # Intent: confirmed
  Given a member created a valid token for Probe
  When the member calls Probe's outside-client route with the token on the gateway's own hostname
  Then the member's client receives a 403 rather than a 401
```

```gherkin
@cloud
Scenario: [ACCESS-143] An app developer gets a refusal for a token sent without the app's own signature
  # Intent: confirmed
  Given an app developer holds a member's valid token for Probe
  When the app developer sends the token to the data server without Probe's signature, or beside a member's sign-in token
  Then the app developer receives a refusal
  And the app developer receives no data
```

### Listing, revoking and ending a token

```gherkin
@cloud
Scenario: [ACCESS-144] A member sees each connection's app, access, expiry, last use, and status on the connections page
  # Intent: confirmed
  Given a member created two tokens and approved one MCP client
  When the member opens the connections page
  Then the page lists the member's own connections, newest first, each with its app, access mode, expiry, last use, and status
  And the MCP client's row shows the client's hosts beside the name it chose
  And the page lists no other member's connections
```

```gherkin
@cloud
Scenario: [ACCESS-145] A member who revokes a token sees its calls fail at once, and everywhere within a minute
  # Intent: confirmed
  Given a member's outside client uses a token
  When the member revokes the token on the connections page
  Then the client's next call fails
  And within a minute every later call fails, wherever it lands
  And the connections page shows the token as revoked
```

```gherkin
@cloud
Scenario: [ACCESS-146] A member whom a cloud operator signed out of all devices or disabled loses the outside client's token within fifteen minutes
  # Intent: confirmed
  Given a member's outside client uses a token
  And a cloud operator chose "Sign out all devices" or "Disable" for the member
  When the member keeps using the outside client
  Then within fifteen minutes the client's calls fail
  And the connections page shows the token as revoked
```

```gherkin
@cloud
Scenario: [ACCESS-147] A member with all apps who loses common data loses every token's access
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/delegation-routes.test.ts › "the delegated branch, on real SQL > follows the list of apps once the member lost common data (ACCESS-147, ACCESS-527)"
  # Note: ACCESS-527 states what a member with chosen apps keeps.
  Given a member's account may use all apps, and the member's outside client uses a token
  And a cloud operator cleared the member's "Common data" box
  When the member keeps using the outside client
  Then within fifteen minutes the client's calls fail as forbidden
```

```gherkin
@cloud
Scenario: [ACCESS-148] A member keeps an outside client's token through an outage at the user pool
  # Intent: confirmed
  Given a member's outside client uses a token
  And the deployment cannot reach its user pool to check the member
  When the member keeps using the outside client during the outage and after it ends
  Then the client's calls fail while the outage lasts
  And the token works again once the pool answers
  And the connections page still shows the token as active
```

```gherkin
@cloud
Scenario: [ACCESS-272] A member's token for an app the member lost stops working within fifteen minutes and stays on the connections page
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/delegation-routes.test.ts › "the delegated branch, on real SQL > stops while the member may not use the app, and works again with the same token (ACCESS-272)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-routes.test.ts › "an account that may not use every app > keeps a lost app's token on the connections page with its status and Revoke (ACCESS-272)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > the app's server, the computer, the token and the public link get no data (ACCESS-266, ACCESS-272, SHARED-240)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > the job stops at its time, and the connections page says why (APP-DATA-180, ACCESS-272)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > everything but the job works again once the operator gives the apps back (ACCESS-263, ACCESS-265, ACCESS-272)"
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
Scenario: [ACCESS-533] A member who lost common data and every app still revokes a token on the connections page
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-routes.test.ts › "the connections list > lists and revokes for an account without common data and without an app (ACCESS-533)"
  Given a member created a token for Planner
  And a cloud operator cleared the member's "Common data" box and left the member no app
  When the member signs in to the connections page
  Then the page lists the token with the status "No access" and "Revoke"
  And the member can revoke the token
```

### OAuth for MCP clients

```gherkin
@cloud
Scenario: [ACCESS-149] An app developer finds where an MCP client signs in from a bare 401 and the two metadata documents
  # Intent: confirmed
  Given Probe declares an outside-client route
  When the app developer calls the route with no token from an MCP client and follows the answer
  Then the client finds the protected resource metadata for the route on the host it called
  And the authorization server metadata names PKCE, client metadata documents, public clients, and the issuer parameter
  And an undeclared path, a sub-path, or an app with no outside-client route answers not found
```

- Discovery names the host the client called: see CLOUD-SETUP-105 in [cloud-setup.md](cloud-setup.md) (formerly ACCESS-150).

```gherkin
@cloud
Scenario: [ACCESS-151] A member never reaches sign-in for an MCP client whose metadata document fails the fetch checks
  # Intent: confirmed
  Given an MCP client names its metadata document by URL
  And the URL is plain http, names an IP address, a private address, credentials, a port, a fragment, or dot segments, or the document redirects, loads slowly, runs too large, is not JSON, names another client id, a confidential client, or no https redirect address
  When the member starts approving the MCP client
  Then the member's browser shows an error page that names the client's host
  And the browser never reaches the managed login page
```

```gherkin
@cloud
Scenario: [ACCESS-152] A member sees an error page, never a redirect, for an unlisted redirect address
  # Intent: confirmed
  # Note: Request errors that the client can safely receive, such as an unsupported response type, scope, or resource, go back to the listed redirect with the state and the issuer.
  Given an MCP client's metadata document lists its redirect addresses
  And the client's authorization request names a redirect address the document does not list, or names no client or no redirect address
  When the member opens the authorization request in a browser
  Then the member's browser shows an error page
  And the browser is never sent to the unlisted address
```

```gherkin
@cloud
Scenario: [ACCESS-153] A member sees a loopback redirect accepted on any port, with a warning
  # Intent: confirmed
  Given an MCP client lists "http://127.0.0.1/callback" as a redirect address
  And the client asks for authorization with "http://127.0.0.1:53124/callback"
  When the member opens the authorization request in a browser
  Then the consent page accepts the address
  And the consent page names the loopback origin with its port and warns "This program receives its access on your own computer. Any program running there can claim this name."
```

```gherkin
@cloud
Scenario: [ACCESS-154] A member sees the client, its document's host, the access host, the app, the account, the mode, and the expiry on the consent page
  # Intent: confirmed
  Given a member signed in to approve an MCP client
  When the member reaches the consent page
  Then the page names the client, the host that serves its document, the host the access goes to, the app, the member's account, the mode, and the expiry
```

```gherkin
@cloud
Scenario: [ACCESS-887] A member reads the consent page's own sentences unchanged, whatever name an MCP client chose
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/oauth-authorize.test.ts › "the consent page > keeps a program's name from turning the page's own words around"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/oauth-authorize.test.ts › "the consent page > names the document's host when the program's name shows nothing"
  # Note: Some characters change the writing direction of the text after them. The consent and connections pages leave them out.
  # Note: A name that shows no character at all counts as no name, and the page names the client by the host of its document.
  Given an MCP client's name ends with a character that turns the writing direction around
  When the member reaches the consent page
  Then the page shows the name without that character
  And the page reads "The program chose this name; Starkeep has not checked it." from left to right
```

```gherkin
@cloud
Scenario: [ACCESS-888] A member whose sign-in for a consent page ends with an error reads that the sign-in did not finish
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-routes.test.ts › "the consent flow > shows no sentence that the address of the return brings along"
  # Note: The cloud data server's log holds the reason. The page shows only Starkeep's own words.
  Given a member follows an app's link to the consent page
  When the managed login page sends the member back with an error
  Then the page reads "Sign-in did not finish. Start again."
  And no token exists
```

```gherkin
@cloud
Scenario: [ACCESS-155] A member finds read and write preselected only when the MCP client asks for write
  # Intent: confirmed
  Given an MCP client asks for authorization with no write scope, or with one
  When the member opens the consent page
  Then the consent page preselects read, or read and write, to match
  And the member can change the choice before approving
```

```gherkin
@cloud
Scenario: [ACCESS-156] An app developer receives a one-minute code when a member approves the MCP client, and access_denied when the member denies
  # Intent: confirmed
  # Note: A second approval of the same page issues nothing.
  Given an app developer's MCP client sent a member to the consent page
  When the client waits for the answer at its redirect address
  Then the client receives a code, with the state and the issuer, that works for one minute, once the member approves
  And the client receives access_denied once the member denies instead
```

```gherkin
@cloud
Scenario: [ACCESS-191] A member who denies an MCP client finds no connection for it
  # Intent: confirmed
  Given a member is on the consent page for an MCP client
  When the member denies
  Then no connection for the client appears on the member's connections page
```

```gherkin
@cloud
Scenario: [ACCESS-157] An app developer can use a code once, and a second use ends the first exchange's tokens
  # Intent: confirmed
  Given an app developer's MCP client exchanged a code for tokens
  When the client presents the code a second time
  Then the second exchange fails
  And the tokens from the first exchange stop working
```

```gherkin
@cloud
Scenario: [ACCESS-158] An app developer cannot exchange an expired code, a wrong verifier, another client's code, another redirect, or another app's resource
  # Intent: confirmed
  Given a member approved an app developer's MCP client
  When the client exchanges the code after it expired, without the PKCE verifier or with a wrong one, as another client, with another redirect address, for another app's resource, or for an app uninstalled since the consent
  Then the exchange fails
```

```gherkin
@cloud
Scenario: [ACCESS-192] A member finds no connection when an MCP client's code exchange fails
  # Intent: confirmed
  Given a member approved an MCP client
  And the client's code exchange failed, for example because the code expired
  When the member opens the connections page
  Then no connection for the client appears there
```

```gherkin
@cloud
Scenario: [ACCESS-159] An app developer gets a rotated refresh token and a fifteen-minute access token on each refresh
  # Intent: confirmed
  Given an app developer's MCP client holds a refresh token
  When the client refreshes
  Then the client receives a new refresh token and an access token that works for fifteen minutes
  And an expired access token receives a 401 at the gateway
```

```gherkin
@cloud
Scenario: [ACCESS-160] An app developer loses the connection by reusing a rotated refresh token after the grace window
  # Intent: confirmed
  Given an app developer's MCP client refreshed and received a successor refresh token
  When the client presents the old refresh token again more than a minute after the rotation
  Then the refresh fails
  And every token of that connection stops working
  And within the minute the old token is refused without ending the connection
```

```gherkin
@cloud
Scenario: [ACCESS-161] An app developer cannot refresh past the expiry the member chose
  # Intent: confirmed
  Given a member approved an app developer's MCP client with a thirty-day expiry
  When the client refreshes after thirty days
  Then the refresh fails
```

```gherkin
@cloud
Scenario: [ACCESS-162] An app developer loses the connection on a refresh for a disabled member, and keeps it through a pool outage
  # Intent: confirmed
  Given an app developer's MCP client holds a refresh token for a member
  When the client refreshes after a cloud operator disabled the member
  Then the refresh fails and the connection shows as revoked
  When the client refreshes while the user pool does not answer
  Then the refresh fails as unavailable and the connection stays active
```

```gherkin
@cloud
Scenario: [ACCESS-514] A member's MCP client gets no new token after a member with all apps lost common data
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/oauth-flow.test.ts › "the refresh > refuses a member with all apps who lost common data, and serves a chosen app again (ACCESS-514, ACCESS-527)"
  # Note: ACCESS-147 states the answer to a call with a token that the client still holds.
  Given a member whose account may use all apps connected an MCP client to an app
  And a cloud operator cleared the member's "Common data" box in admin-web's Users section
  When the client asks for a new token fifteen minutes later
  Then the client receives no token
  And the client reaches none of the member's data
```

```gherkin
@cloud
Scenario: [ACCESS-163] A member who revokes an OAuth client on the connections page ends its access and its next refresh
  # Intent: confirmed
  Given a member approved an MCP client
  When the member revokes the client on the connections page
  Then the client's next refresh fails
  And the client's current access token stops working
```

```gherkin
@cloud
Scenario: [ACCESS-164] A member keeps using cloud apps while anonymous callers flood the OAuth endpoints
  # Intent: confirmed
  Given anonymous callers flood the deployment's OAuth endpoints
  When the member keeps using the member's cloud apps
  Then the member's apps keep answering
```

```gherkin
@cloud
Scenario: [ACCESS-193] A cloud operator finds a flood of anonymous OAuth calls throttled at the OAuth endpoints, below the deployment's limit
  # Intent: confirmed
  Given anonymous callers flood the deployment's OAuth endpoints
  When the cloud operator checks the answers that the flood receives
  Then the flood meets throttling at the OAuth endpoints first
```

```gherkin
@cloud
Scenario: [ACCESS-271] A member who approves an MCP client for an app the account may not use sees a refusal, and the client gets no token
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/oauth-flow.test.ts › "an account that may not use the app > sees the refusal after the sign-in, and the client gets nothing (ACCESS-271)"
  Given a member's account may use Photos only
  And an MCP client asks for access to Planner's delegated route
  When the member signs in on the page the client opened
  Then the browser shows "This account cannot use Planner on this cloud."
  And the client receives no token
```

```gherkin
@cloud
Scenario Outline: [ACCESS-864] An app developer's page cannot reach the consent pages through CloudFront, whatever name the request carries
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-address.test.ts › "connect.<domain> > refuses every consent path on a request that came through CloudFront, on any host (ACCESS-864)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-address.test.ts › "connect.<domain> > answers the pages and what a program reads there, and nothing else (ACCESS-134)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > answers no consent path through CloudFront under any name, and no app's path on connect.<domain> (ACCESS-864)"
  # Note: The consent pages stay on an origin that serves no app's script. The update repeats the check on the live cloud before it names "connect.<domain>" anywhere, and refuses the name when the check fails.
  Given the consent pages answer on "connect.cloud.example.com"
  When the app developer's page or program asks the cloud's CloudFront address for <path> under the name "<name>"
  Then the answer is a "not found" page
  And "https://connect.cloud.example.com" serves no app's page and no app's data path

  Examples:
    | path               | name                       |
    | /connect           | cloud.example.com          |
    | /connect           | dice.cloud.example.com     |
    | /connect           | connect.cloud.example.com  |
    | /connect/authorize | connect.cloud.example.com  |
    | /connections       | connect.cloud.example.com  |
```

```gherkin
@cloud
Scenario: [ACCESS-865] A member's approval on the consent page ignores a cookie that another app's pages planted
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-address.test.ts › "connect.<domain> > starts and ends a sign-in there, beside planted cookies (ACCESS-865)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-address.test.ts › "connect.<domain> > refuses each form that does not come from its own page, on both hosts, with a valid form token (ACCESS-865)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-routes.test.ts › "the pages' cookies > form token: a page sets a new one when none arrives under the exact name"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-routes.test.ts › "the pages' cookies > list session: the page asks for a sign-in when none arrives under the exact name"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-routes.test.ts › "the pages' cookies > request: an answer without it under the exact name grants nothing"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-routes.test.ts › "the pages' cookies > sign-in for a token: a planted state alone grants nothing, and the page names the account (ACCESS-865)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/job-consent.test.ts › "turning a job on > does nothing on a planted sign-in state alone, and names the account (ACCESS-865)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > an app on its own address > approves a program beside the cookies that an app's own page planted, in a real browser (ACCESS-865)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > an app on its own address > creates nothing on a sign-in that the member did not start, and names the account (ACCESS-865)"
  # Note: The unit tests cover each cookie and each form. The live suite plants the cookies from an app's page in Chromium.
  # Note: "connect.<domain>" and an app's own address are names under one domain. The gateway's own address had no such neighbour. ACCESS-239 states the same rule for an app's session.
  Given the consent pages answer on "connect.cloud.example.com", and "dice" has its own address
  And "dice"'s pages set cookies for the whole "cloud.example.com" domain under the names that the consent pages use
  When the member opens the consent page for an outside program
  Then the page names the member's own account, or asks the member to sign in
  And no approval happens without the member's click on the consent page
  And without that click, no token exists and no background job turns on
```

```gherkin
@cloud
Scenario Outline: [ACCESS-885] A member reads on <page> which account it acts for
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-routes.test.ts › "the consent flow > names the account and creates nothing before the member's click (ACCESS-885)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-routes.test.ts › "the connections list > names the account whose list it shows (ACCESS-885)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/job-consent.test.ts › "the job consent page > shows the account, the job, its default time and the browser's zone (ACCESS-885)"
  # Note: A browser can still be signed in to another account, for example on a shared computer. The approval page of an MCP client names the account too (ACCESS-154).
  Given a browser is signed in to the account "eve@example.com" on the managed login page
  When the member opens <page> in that browser
  Then the page reads "Signed in as eve@example.com"
  And nothing changes in the account before the member's click

  Examples:
    | page                                 |
    | the consent page for a token         |
    | the consent page of a background job |
    | the connections page                 |
```

```gherkin
@cloud
Scenario: [ACCESS-866] A member's outside programs that were connected on the cloudfront.net address keep their access when the consent pages move
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-address.test.ts › "a link on the gateway's own address > forwards no form, no return from a sign-in and nothing that a program reads (ACCESS-866)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-address.test.ts › "connect.<domain> > answers a program with the issuer whose description the program read (ACCESS-866, ACCESS-867)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-address.test.ts › "the sign-in that an app describes to a program > names the gateway on the cloudfront.net address through every switch (ACCESS-866)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > connects a program while the consent pages answer on the gateway's address (ACCESS-866)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > tears the stack down with a domain attached and leaves nothing of it"
  # Note: The live suite connects a program before the move, and after the move the program renews its access and the member ends it.
  # Note: The program renews its access at the address that it stored when the member connected it. The gateway's own address keeps answering such renewals.
  Given a member connected an outside program to Photos on the cloud's cloudfront.net address
  When the consent pages move to "connect.<domain>", to another domain, or back to the gateway's own address
  Then the program keeps reaching the member's data past the end of its current access, without a new approval
  And the connections page lists the program, and the member can end its access there
```

```gherkin
@cloud
Scenario: [ACCESS-867] A member connects an MCP client on a cloud with its own domain and approves the client on "connect.<domain>"
  # Intent: confirmed
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > an MCP client on the domain, approved on connect.<domain> (ACCESS-867)"
  # Test: e2e-aws/src/oauth-steps.ts › "signs in and approves, then exchanges the code for a read access token"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-address.test.ts › "the sign-in that an app describes to a program > names connect.<domain> alone on the domain, and no address of AWS (ACCESS-867)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-address.test.ts › "connect.<domain> > answers a program with the issuer whose description the program read (ACCESS-866, ACCESS-867)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-address.test.ts › "the sign-in that an app describes to a program > names no server while the parameter cannot be read (ACCESS-867)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-address.test.ts › "connect.<domain> > counts only the gateway's own mark, and names itself for any other (ACCESS-867)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-address.test.ts › "connect.<domain> > lets a program in a web page read the answer of the token address (ACCESS-867)"
  # Note: The live suite uses the MCP SDK's own sign-in code.
  # Note: The sign-in page answers on "auth.<domain>" as for every sign-in (CLOUD-SETUP-843).
  # Note: A client that the member adds with the cloudfront.net address opens a link that names the gateway's own address, and the cloud forwards the browser, as in ACCESS-868.
  Given the cloud answers on "cloud.example.com", and the consent pages answer on "connect.cloud.example.com"
  When the member adds "https://cloud.example.com/apps/probe/mcp" in an MCP client and connects
  Then the client opens a link on "connect.cloud.example.com" that names no AWS address
  And the browser asks a member who is not signed in to sign in on "auth.cloud.example.com"
  And the browser shows the consent page on "connect.cloud.example.com"
  And the address to which the browser returns after the approval names no AWS address
  And the client reaches the member's data after the member approves
```

```gherkin
@cloud
Scenario: [ACCESS-889] A member approves a program once more that the member connected on the domain before "connect.<domain>" answered
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-address.test.ts › "the sign-in that an app describes to a program > names the gateway on the domain until connect.<domain> serves this domain (CLOUD-SETUP-862)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > tears the stack down with a domain attached and leaves nothing of it"
  # Coverage: partial. The unit tests check the address that the app names before and after the move. The live suite points a program with a connection to the gateway at the domain.
  # Note: A domain from before this feature gets "connect.<domain>" at the next platform update, so its programs meet this once.
  # Note: The official MCP SDK drops a connection when the app names another sign-in address. A program that keeps the first address instead renews its access at the gateway's own address and needs no new approval.
  Given a member connected an MCP client on "https://cloud.example.com/apps/probe/mcp" while the consent pages answered on the gateway's own address
  And the consent pages answer on "connect.cloud.example.com" now
  When the client's current access ends
  Then the client asks the member for a new approval on "connect.cloud.example.com"
  And the client reaches the member's data after the approval, and its next renewal asks for none
```

```gherkin
@cloud
Scenario Outline: [ACCESS-890] A member connects a program again after <event>
  # Intent: confirmed
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > asks a program from the first name for one new approval on the second (ACCESS-890)"
  # Coverage: partial. The live suite covers the change. No test covers the removal.
  # Note: The program reaches the app on the domain, which stops answering. The operator reads before a removal that members must connect such programs again (CLOUD-SETUP-863).
  Given a member connected an MCP client on "https://cloud.example.com/apps/probe/mcp" and approved the client on "connect.cloud.example.com"
  And the cloud no longer answers on "cloud.example.com" after <event>
  When the member gives the client the app's new address on <address> and connects
  Then the client asks for one new approval, and the browser shows the consent page on <page>
  And the client reaches the member's data after the approval

  Examples:
    | event                   | address                    | page                       |
    | a change of the domain  | "pics.example.com"         | "connect.pics.example.com" |
    | a removal of the domain | the cloudfront.net address | the gateway's own address  |
```

```gherkin
@cloud
Scenario: [ACCESS-868] A member who follows an app's link to the consent pages lands on "connect.<domain>", also from an app that was installed before the pages moved
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-address.test.ts › "a link on the gateway's own address > leads a page that a person opens to connect.<domain>, with the query unchanged (ACCESS-868)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > leads the gateway's links to connect.<domain> with the query unchanged, and forwards nothing that a program reads (ACCESS-868)"
  # Note: The link in the app names the gateway's own address (APP-DEV-013), and the cloud forwards the browser. After the domain is removed, the same link opens the page on the gateway's own address again.
  Given Photos was installed before the consent pages answered on "connect.cloud.example.com"
  When the member clicks the link to the consent page or to the connections page in Photos
  Then the browser shows the page on "connect.cloud.example.com"
  And the page is about the same app as the link
```

```gherkin
@cloud
Scenario: [ACCESS-872] A member whose browser another app's pages filled with cookies opens the connections page again after clearing the cookies
  # Intent: unclear
  # Note: AWS refuses a request that carries too many cookies, so an app under the domain can keep the consent and connections pages closed in one browser. The same app can already block the cloud's main address in the same way.
  Given the consent pages answer on "connect.cloud.example.com", and "dice" has its own address
  And "dice"'s pages set so many cookies for the whole "cloud.example.com" domain that the connections page no longer opens
  When the member clears the browser's cookies for "cloud.example.com", or uses another browser
  Then the connections page opens and lists the member's outside programs
  And no program gained access through the cookies
```

### Outside clients on the local surface

```gherkin
@local
Scenario: [ACCESS-165] A member uses a local app's tools from an MCP client with no token
  # Intent: confirmed
  Given Probe runs on a member's computer
  When the member connects an MCP client on the same computer to Probe's outside-client route on a loopback address, without a token
  Then the member's client uses Probe's tools with Probe's full power over the local library
```

```gherkin
@local
Scenario: [ACCESS-166] An app developer gets a forbidden answer from a local outside-client route for a non-loopback Host or another site's page
  # Intent: confirmed
  Given Probe runs on a member's computer
  When the app developer sends Probe's outside-client route a request with a Host that is not a loopback name, or from another site's page
  Then the request fails as forbidden
```

```gherkin
@cloud
Scenario: [ACCESS-167] An app developer gets a 401 from a cloud outside-client route for a loopback Host without a token
  # Intent: confirmed
  Given Probe runs in the cloud
  When the app developer presents a loopback Host to Probe's outside-client route without a token
  Then the app developer receives a 401
```

## Local surfaces stay on this machine

Admin-web, the local data server, and local apps listen on this machine's loopback address. A web page in the member's browser can still reach them, so each surface refuses requests that a foreign page or a rebinding domain sent.

```gherkin
@local
Scenario: [ACCESS-168] A member who opens a rebinding page sees admin-web, the local data server, Photos, and Drive refuse it
  # Intent: confirmed
  # Note: A local operator who lists LAN names in `STARKEEP_ADMIN_DEV_ORIGINS` opens admin-web to those names.
  Given a member runs admin-web, the local data server, Photos, and Drive on a computer
  When the member opens a page on an attacker's domain that re-resolves the domain to 127.0.0.1 and sends a read or a write to any of them
  Then the page receives a refusal, such as "This server answers on its loopback address only"
  And the member's own requests to localhost, 127.0.0.1, or [::1] on any port go ahead
```

```gherkin
@local
Scenario: [ACCESS-169] A local operator who opens another page finds admin-web and the local data server refusing its writes to the sign-in, join, and app admin routes
  # Intent: confirmed
  Given the local operator's computer has not yet signed in
  When the local operator opens a web page that posts to the local data server's sign-in, join, or app admin routes
  Then the page receives "Sign in from admin-web", "Change this machine's settings from admin-web", or "Manage apps from admin-web"
  And the computer's sign-in and joined cloud stay as they were
  And admin-web answers a write from any page but its own, including one on another loopback spelling, with "This request must come from admin-web's own page."
```

```gherkin
@local
Scenario: [ACCESS-170] A member who opens a page from another site, another port, or an opaque origin finds Photos and Drive refusing its writes
  # Intent: confirmed
  Given Photos and Drive run on a member's computer
  When the member opens a page from another site, from another port on the computer, or with an opaque origin, and the page sends a write or a cross-site fetch to Photos or Drive
  Then the page's request fails with a 403
  And Photos' and Drive's own pages keep writing normally
```

```gherkin
@local
Scenario: [ACCESS-171] A member opens Photos from admin-web's Open, and Photos or Drive from another site's link
  # Intent: confirmed
  Given Photos and Drive run on a member's computer
  When the member chooses Open for Photos in admin-web, or follows a link to Photos or Drive from another site
  Then the app opens in the browser
```

```gherkin
@local
Scenario: [ACCESS-172] A member who opens a rebinding page finds Photos refusing its static files too
  # Intent: confirmed
  Given Photos runs on a member's computer
  When the member opens a rebinding page that asks Photos for one of its static files
  Then the page receives a 403
  And Photos' own pages load the same file normally
```

```gherkin
@local
Scenario: [ACCESS-173] A local operator who opens another site's page keeps the watched folders unchanged
  # Intent: confirmed
  Given the local operator watches a folder on the computer
  When the local operator opens a web page that posts to, or reads, the local data server's watched-folder routes
  Then the page's request fails as forbidden
  And the local operator's watched folders stay as they were
```

```gherkin
@local @cloud
Scenario: [ACCESS-216] A cloud operator who opens another site's page while signed in finds admin-web refusing to act as the cloud operator for it
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/same-origin.test.ts › "the cross-site guard > refuses another site's POST to a route that mints the admin's credentials"
  # Note: A page from another site that sends the browser to admin-web's sign-in start gets "Start the sign-in from admin-web's own page.", so it cannot sign the computer's sync or the admin session in through the sign-in page's remembered session.
  Given the cloud operator is signed in as the admin on this computer
  When the cloud operator opens a page from another site that sends admin-web a cloud request, such as one that invites a user
  Then the page receives "This request must come from admin-web's own page."
  And nothing changes in the deployment
```
