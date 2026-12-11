# STA-351 scenarios (staging)

This file stages the scenarios of STA-351 in version 3 of the `write-scenarios` standard. The scenario folder still follows version 1, and core #285 converts every scenario file to version 3. After #285 merges, each block below moves into the file its `##` heading names, under the section its `# Note: Section:` line names, and this file goes away.

Every scenario carries `# Result: no test yet`. The plan (step 3) maps each one to a test.

## scenarios/users-and-access.md

### Changed scenario

ACCESS-001 gains the account's apps in its title and steps. The rest of the scenario stays.

```gherkin
@cloud
Scenario: [ACCESS-001] A member whose account may use all apps uses every cloud app installed on the deployment
  # Intent: confirmed
  # Result: no test yet
  # Note: Section: "Cloud operators and members". Changed by STA-351: the title and the second Given name the account's apps.
  Given a cloud operator installed Photos and Probe in the cloud
  And a member belongs to the data group only, and the member's account may use all apps
  When the member signs in to each app in a browser
  Then the member sees each app's pages with the member's own data
```

### New scenarios

```gherkin
@local @cloud
Scenario: [ACCESS-260] A cloud operator limits a member to chosen apps in admin-web
  # Intent: confirmed
  # Result: no test yet
  # Note: Section: a new section "Choosing an account's apps" after "Changing roles".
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
  # Result: no test yet
  # Note: Section: "Choosing an account's apps".
  Given a member's row in the Cloud Users section shows "2 apps"
  When the cloud operator ticks "All apps" in the member's "Edit apps" dialog and chooses "Save"
  Then admin-web shows "Updated <email>."
  And the member's row shows "All apps"
```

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

```gherkin
@cloud
Scenario: [ACCESS-263] A member whom a cloud operator gave an app again uses it within fifteen minutes
  # Intent: confirmed
  # Result: no test yet
  # Note: Section: "Choosing an account's apps".
  Given a member's account may use Photos only
  And a cloud operator added Planner to the member's apps
  When the member signs in to Planner fifteen minutes later
  Then Planner shows the member's own data
```

```gherkin
@cloud
Scenario: [ACCESS-264] A member who signs in to an app the account may not use sees a refusal and stays signed out
  # Intent: confirmed
  # Result: no test yet
  # Note: Section: "Starting and finishing sign-in". The refusal is the same on the deployment's address and on an app's own address.
  Given a member's account may use Photos only
  When the member opens Planner and signs in on the managed login page
  Then the browser shows "This account cannot use Planner on this cloud."
  And the member stays signed out of Planner
  And Photos still opens for the member
```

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

```gherkin
@cloud
Scenario: [ACCESS-266] An app developer gets a forbidden answer that names the missing app access for a member who may not use the app
  # Intent: confirmed
  # Result: no test yet
  # Note: Section: "What a session reaches". ACCESS-179 states the different answer for an account with no data library.
  Given a member signed in to an app developer's cloud app
  And a cloud operator then removed the app from the member's apps
  When the app's server asks the data server for the member's records fifteen minutes later
  Then the app receives a forbidden answer with the code "APP_NOT_ALLOWED"
  And the app receives no records
```

```gherkin
@local @cloud
Scenario: [ACCESS-267] A member's computer keeps an app's changes while the member may not use the app, and syncs them once the app is back
  # Intent: confirmed
  # Result: no test yet
  # Note: Section: "What a computer's sign-in reaches".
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
@cloud @mobile
Scenario: [ACCESS-268] A member's phone keeps photos taken while the member may not use Photos, and syncs them once Photos is back
  # Intent: confirmed
  # Result: no test yet
  # Note: Section: "What a phone reaches". What Photos shows while the cloud refuses its sync is Photos' own message (assumption A7 of the requirements).
  Given a member uses Photos on a phone
  And a cloud operator removed Photos from the member's apps
  When the member takes a photo in Photos on the phone fifteen minutes later
  Then Photos on the phone shows the photo
  And the photo reaches none of the member's other devices
  When the cloud operator adds Photos to the member's apps again
  Then the photo reaches the member's computer within fifteen minutes, with no new sign-in on the phone
```

```gherkin
@cloud
Scenario: [ACCESS-269] A member's browser keeps changes an offline-ready app made while the member may not use the app, and syncs them once the app is back
  # Intent: confirmed
  # Result: no test yet
  # Note: Section: "A browser's offline copy".
  Given a member uses an offline-ready Planner in a browser
  And the browser went offline, and the member added a task there
  And a cloud operator removed Planner from the member's apps before the browser came back online
  When the browser comes back online
  Then the task reaches none of the member's other devices
  And the task stays in the browser's copy
  When the cloud operator adds Planner to the member's apps again and the member signs in to Planner again
  Then the task reaches the member's computer
```

```gherkin
@cloud
Scenario: [ACCESS-270] A member creating a token on the consent page chooses only among the apps the account may use
  # Intent: confirmed
  # Result: no test yet
  # Note: Section: "Creating a token on the consent page". The member signs in before choosing the app.
  Given Photos, Planner and Probe serve outside clients
  And a member's account may use Photos and Probe
  When the member opens the consent page and signs in
  Then the page's app list offers Photos and Probe only
```

```gherkin
@cloud
Scenario: [ACCESS-271] A member who approves an MCP client for an app the account may not use sees a refusal, and the client gets no token
  # Intent: confirmed
  # Result: no test yet
  # Note: Section: "OAuth for MCP clients".
  Given a member's account may use Photos only
  And an MCP client asks for access to Planner's delegated route
  When the member signs in on the page the client opened
  Then the browser shows "This account cannot use Planner on this cloud."
  And the client receives no token
```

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
@local @cloud
Scenario: [ACCESS-276] A cloud operator sets and reads an account's apps from the terminal
  # Intent: confirmed
  # Result: no test yet
  # Note: Section: "Managing accounts from the terminal".
  Given Photos, Planner and Probe are installed in the cloud
  When the cloud operator runs "starkeep user apps lee@example.com --only photos,probe"
  Then the output says "Updated lee@example.com."
  And "starkeep user apps lee@example.com" prints "photos" and "probe", one per line
  And "starkeep user list" shows "2" under APPS for lee@example.com
  When the cloud operator runs "starkeep user apps lee@example.com --all"
  Then "starkeep user apps lee@example.com" prints "all"
```

```gherkin
@local @cloud
Scenario: [ACCESS-277] A cloud operator who names an app that is not installed in the cloud is told so, and nothing changes
  # Intent: confirmed
  # Result: no test yet
  # Note: Section: "Managing accounts from the terminal".
  Given no app called "notes" is installed in the cloud
  And lee@example.com may use all apps
  When the cloud operator runs "starkeep user apps lee@example.com --only photos,notes"
  Then the output says "No app called notes is installed in the cloud."
  And the command exits with status 2
  And "starkeep user apps lee@example.com" still prints "all"
```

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

## scenarios/app-data.md

```gherkin
@cloud
Scenario: [APP-DATA-180] A member's scheduled job of an app the member lost stops, and the connections page says why
  # Intent: unclear F91
  # Result: no test yet
  # Note: Section: a new section "Scheduled jobs and the account's apps" after the scheduled job scenarios (APP-DATA-115). Moved from ACCESS-273 while staged.
  Given a member's Planner job "fetch-workouts" is on
  And a cloud operator removed Planner from the member's apps before the job's time
  When the member opens the connections page after the job's time
  Then the job's row reads "Your account cannot use Planner on this cloud, so the job cannot run." with "Turn it on again"
  And the job does not run again until the member turns it on again
```

```gherkin
@cloud
Scenario: [APP-DATA-181] A member who turns on a job of an app the account may not use sees a refusal
  # Intent: confirmed
  # Result: no test yet
  # Note: Section: "Scheduled jobs and the account's apps". Moved from ACCESS-274 while staged.
  Given a member's account may use Photos only
  When the member opens Planner's job consent page for "fetch-workouts", chooses a time and signs in
  Then the browser shows "This account cannot use Planner on this cloud."
  And the connections page lists no Planner job for the member
```

## scenarios/common-data.md

```gherkin
@cloud
Scenario: [SHARED-240] A visitor finds a member's public link gone while the member may not use the app that made it
  # Intent: unclear F92
  # Result: no test yet
  # Note: Section: a new section "Public links and the account's apps" after the public link scenarios. Moved from ACCESS-275 while staged.
  Given a member published a Photos album through a public link
  And a cloud operator removed Photos from the member's apps
  When a visitor opens the link fifteen minutes later
  Then the visitor sees the same page as for a link that no longer exists
  When the cloud operator adds Photos to the member's apps again
  Then the visitor sees the album again through the same link within fifteen minutes
```

## scenarios/app-lifecycle.md

```gherkin
@cloud
Scenario: [APP-LIFE-320] A member whose account may use all apps uses an app installed after the choice
  # Intent: confirmed
  # Result: no test yet
  # Note: Section: the cloud install section.
  Given a member's account may use all apps
  When a cloud operator installs Planner in the cloud and the member signs in to Planner
  Then Planner shows the member's own data
```

```gherkin
@cloud
Scenario: [APP-LIFE-321] A member limited to chosen apps cannot use a newly installed app until a cloud operator adds it
  # Intent: confirmed
  # Result: no test yet
  # Note: Section: the cloud install section.
  Given a member's account may use Photos only
  When a cloud operator installs Planner in the cloud and the member signs in to Planner
  Then the browser shows "This account cannot use Planner on this cloud."
  When the cloud operator adds Planner to the member's apps
  Then the member's next sign-in to Planner, fifteen minutes later, shows the member's own data
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-322] A cloud operator finds each cloud app, and no uninstalled one, in an account's app choice
  # Intent: confirmed
  # Result: no test yet
  # Note: Section: the cloud install section. A mobile-only app is an app registered for phones with no cloud compute.
  Given Photos is installed in the cloud and Planner is registered for phones only
  And Probe was uninstalled from the cloud
  When the cloud operator opens "Edit apps" on a member's row in the Cloud Users section
  Then the dialog lists Photos and Planner
  And the dialog does not list Probe
```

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

## scenarios/cloud-setup.md

```gherkin
@cloud
Scenario: [CLOUD-SETUP-260] A member keeps every cloud app after the cloud operator's update adds app choices
  # Intent: confirmed
  # Result: no test yet
  # Note: Section: the section on updating a deployment (CLOUD-SETUP-211 to CLOUD-SETUP-227).
  Given a member used Photos and Probe in the cloud before the update that adds app choices
  When the cloud operator runs "starkeep update --platform" and the member opens Photos and Probe again
  Then each app shows the member's own data, with no new sign-in
```

```gherkin
@local @cloud
Scenario: [CLOUD-SETUP-261] A cloud operator finds every existing account on all apps after the update that adds app choices
  # Intent: confirmed
  # Result: no test yet
  # Note: Section: the section on updating a deployment.
  Given the deployment has a cloud operator's account and two members' accounts from before the update that adds app choices
  When the cloud operator runs "starkeep update --platform" and opens the Cloud Users section
  Then every account's row shows "All apps"
```

```gherkin
@cloud
Scenario: [CLOUD-SETUP-262] The first cloud operator of a new deployment uses every cloud app
  # Intent: confirmed
  # Result: no test yet
  # Note: Section: the bootstrap section that creates the first cloud operator account.
  Given the bootstrap created the cloud operator's first account
  And the cloud operator installed Photos in the cloud
  When the cloud operator signs in to Photos in a browser
  Then Photos shows the cloud operator's own data
```
