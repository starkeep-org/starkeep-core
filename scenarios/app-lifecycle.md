# App lifecycle

This file specifies how apps arrive on, run on, change on, and leave a Starkeep deployment. The local operator works in Admin's local sections and runs install, update, and upgrade commands on this computer, including the `starkeep` command. The cloud operator works in Admin's cloud sections and runs install, uninstall, and teardown commands against the AWS account. Members appear where they see the result of an install or an uninstall, and app developers appear where an update or an uninstall changes what their app receives. The scope covers app discovery, the consent dialog, local and cloud installs, starting and stopping local apps, updates, uninstalls and the data they keep, the teardown of every cloud app, the dashboard's app cards, and the manifest errors that app developers and both operators see.

Related files:

- [cloud-setup.md](cloud-setup.md): deploying the cloud, cloud Drive, and the full cloud teardown
- [users-and-access.md](users-and-access.md): sign-in on every surface, app credentials at request time, and who reaches which route
- [local-data-server.md](local-data-server.md): the local data server's own start and stop, and running several instances
- [common-data.md](common-data.md): common records, labels, and public links
- [residency-and-stand-ins.md](residency-and-stand-ins.md): what the archive-quality setting does
- [app-data.md](app-data.md): app tables and rows, scheduled jobs, and the credential vault
- [sync.md](sync.md): what syncs, including the effects of version skew
- [cloud-runtime.md](cloud-runtime.md): serving a cloud app's files and requests
- [drive.md](drive.md): the Drive app
- [app-development.md](app-development.md): writing an app and its manifest

## Finding apps

### Discover apps folders

```gherkin
@local
Scenario: [APP-LIFE-001] A local operator sees one app card for a registered folder that holds a manifest
  # Intent: confirmed
  Given the local operator registered a folder in Discover apps
  And the folder holds a starkeep.manifest.json file and a subfolder that holds another manifest
  When the local operator opens the dashboard
  Then the dashboard shows one app card for the folder's own manifest
  And the dashboard shows no card for the subfolder's manifest
```

```gherkin
@local
Scenario: [APP-LIFE-002] A local operator sees a card for each direct subfolder that holds a manifest in a registered folder of apps
  # Intent: confirmed
  Given the local operator registered a folder that holds no manifest of its own
  And the folder holds two subfolders with manifests, a node_modules folder with a manifest, a dot-folder with a manifest, and a manifest two levels down
  When the local operator opens the dashboard
  Then the dashboard shows a card for each of the two subfolders
  And the dashboard shows no card for the node_modules folder, the dot-folder, or the deeper manifest
```

```gherkin
@local
Scenario: [APP-LIFE-003] A local operator sees which apps each registered folder contributed
  # Intent: confirmed
  Given the local operator registered several folders
  When the local operator opens Discover apps
  Then each folder shows a line naming the apps it contributed, such as "Found Photos, Drive, and 2 more apps"
  And a folder that contributed no app and has no problem shows "No apps found"
```

```gherkin
@local
Scenario Outline: [APP-LIFE-004] A local operator sees why Discover apps skipped a folder
  # Intent: confirmed
  Given the local operator registered a folder where <situation>
  When the local operator opens Discover apps
  Then the folder's status shows "<reason>"
  And the dashboard shows no card for the skipped folder

  Examples:
    | situation                                      | reason                                                           |
    | the path does not exist                        | The folder does not exist.                                       |
    | the path is a file                             | The path is a file, not a folder.                                |
    | the folder cannot be read                      | The folder could not be read: <the system's error>               |
    | an app subfolder's manifest is not valid JSON  | Invalid manifest found for <subfolder>: <the parser's error>     |
    | an app subfolder's manifest fails the schema   | Invalid manifest found for <subfolder>: <the first schema error> |
```

```gherkin
@local
Scenario: [APP-LIFE-005] A local operator sees that an app written for a newer protocol needs a newer platform
  # Intent: confirmed
  Given the local operator registered an app folder whose manifest needs a newer Starkeep protocol than this checkout speaks
  And the manifest also uses a field this checkout does not know
  When the local operator opens Discover apps
  Then the folder's status says the app needs the newer protocol and names the version this checkout speaks
  And the status does not list the unknown field
```

```gherkin
@local
Scenario: [APP-LIFE-006] A local operator sees both folders reported, and no card, when two folders hold one app id
  # Intent: confirmed
  Given the local operator has not installed the app "dice" on this computer
  And two registered folders each hold an app whose manifest id is "dice"
  When the local operator opens the dashboard
  Then the dashboard shows no card for "dice"
  And Discover apps reports under each folder that its "dice" uses an id the other folder also uses
```

```gherkin
@local
Scenario: [APP-LIFE-007] A local operator sees one card for an app that two registered folders reach
  # Intent: confirmed
  Given the local operator registered an app's folder and also the folder that contains it
  When the local operator opens the dashboard
  Then the dashboard shows one card for the app
  And Discover apps reports no conflict, and credits the app to both registered folders
```

```gherkin
@local
Scenario: [APP-LIFE-008] A local operator sees an alert icon on the Discover apps button while any folder has a problem
  # Intent: confirmed
  # Note: The modal rescans each time it opens, so a folder fixed on disk shows as fixed.
  Given one folder the local operator registered has a problem that Discover apps reports
  When the local operator looks at the dashboard header
  Then the Discover apps button shows an alert icon
  When the local operator fixes the folder and reopens Discover apps
  Then the alert icon is gone
```

```gherkin
@local
Scenario: [APP-LIFE-009] A local operator who adds or removes a registered folder sees the dashboard's app cards update
  # Intent: confirmed
  # Note: An installed app keeps its card after its folder leaves the list. See APP-LIFE-046.
  Given the dashboard shows no card for an app in "~/starkeep-apps"
  When the local operator adds "~/starkeep-apps" in Discover apps
  Then the dashboard shows a card for each app in that folder without a reload
  When the local operator removes "~/starkeep-apps" in Discover apps
  Then the cards for that folder's apps that are not installed disappear
```

```gherkin
@local
Scenario: [APP-LIFE-010] A local operator who empties the folder list sees no apps and a message that says so
  # Intent: confirmed
  Given the local operator removed every folder from Discover apps
  When the local operator opens Discover apps
  Then the dialog says "No directories — no apps will be discovered."
  And the dashboard shows no app cards from folders
  And Discover apps does not list the example-app folder again on the local operator's next visit
```

```gherkin
@local
Scenario: [APP-LIFE-213] A local operator who adds a discovery folder from the terminal sees the apps it contributed and why any folder in it was skipped
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "discovery folders > adds a folder and shows its apps and the skipped subfolder (APP-LIFE-213)"
  # Coverage: partial. No test checks admin-web's cards.
  # Note: The skip reasons match the ones Discover apps shows (APP-LIFE-004).
  Given "~/starkeep-apps" holds the apps "dice" and "notes" and a subfolder whose manifest fails validation
  When the local operator runs "starkeep source add ~/starkeep-apps"
  Then the output shows "~/starkeep-apps" and, under it, a line for "dice" and a line for "notes", each with the app's name
  And the output shows a "skipped:" line with the reason for the subfolder
  And admin-web's dashboard shows cards for "dice" and "notes"
```

```gherkin
@local
Scenario: [APP-LIFE-214] A local operator lists and removes discovery folders from the terminal
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "discovery folders > lists the folders with their apps (APP-LIFE-214)"
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "with the data server stopped > removes a discovery folder (APP-LIFE-214)"
  # Coverage: partial. No test checks Discover apps in admin-web.
  Given "~/starkeep-apps" is a discovery folder
  When the local operator runs "starkeep source list"
  Then the output shows each discovery folder with the apps it contributed
  When the local operator runs "starkeep source remove ~/starkeep-apps"
  Then the output says "Removed ~/starkeep-apps from the discovery folders."
  And Discover apps in admin-web no longer lists the folder
```

```gherkin
@local
Scenario Outline: [APP-LIFE-215] A local operator who names a folder that discovery cannot use is told why
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "discovery folders > refuses a path that is not a folder, or a folder it does not list (APP-LIFE-215)"
  When the local operator runs "starkeep source <verb> <folder>"
  Then the output says "<message>"
  And the discovery folders stay as they were

  Examples:
    | verb   | folder                                      | message                                |
    | add    | a path that is not a folder                 | <absolute path> is not a folder.       |
    | remove | a folder that is not a discovery folder     | <folder> is not a discovery folder.    |
```

```gherkin
@local
Scenario: [APP-LIFE-216] A local operator with no discovery folders is told how to add one
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "discovery folders > says how to add a folder when there is none, and the list says there are no apps (APP-LIFE-216, APP-LIFE-229)"
  Given the configuration lists no discovery folders
  When the local operator runs "starkeep source list"
  Then the output says "No discovery folders. Add one with `starkeep source add <dir>`."
```

### The example app

```gherkin
@local
Scenario: [APP-LIFE-011] A local operator who opens Admin for the first time sees the Example App card
  # Intent: confirmed
  Given the local operator has never run Admin on this computer, so no Admin config file exists
  When the local operator opens the dashboard
  Then Discover apps lists core's example-app folder
  And the dashboard shows the Example App card
```

```gherkin
@local
Scenario: [APP-LIFE-012] A local operator who hides the Example App removes its folder from Discover apps
  # Intent: confirmed
  Given the dashboard shows the Example App card, and the example app is not installed
  When the local operator chooses Hide from the card's menu
  Then a confirmation asks to hide the Example App and names the folder to add in Discover apps to show it again
  When the local operator confirms
  Then the Example App card disappears
  And Discover apps no longer lists the example-app folder, and still lists every other folder
```

```gherkin
@local
Scenario Outline: [APP-LIFE-013] A local operator finds Hide only on the bundled example while it is not installed
  # Intent: confirmed
  Given the dashboard shows <card>
  When the local operator opens the card's menu
  Then the menu <offers> Hide

  Examples:
    | card                                                         | offers         |
    | the Example App from core's example-app folder, not installed | offers         |
    | a copy of the example app in another folder                  | does not offer |
    | the Example App, installed on this computer                  | does not offer |
    | the Example App while its install status is unknown          | does not offer |
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-014] A local operator who hides an Example App installed only in the cloud still sees its cloud tile
  # Intent: confirmed
  Given the example app is installed in the cloud and not on this computer
  When the local operator hides the Example App card
  Then the local Example App card disappears
  And the Cloud section still shows the Example App tile as Installed
```

## The consent dialog

### What the dialog shows

```gherkin
@local
Scenario Outline: [APP-LIFE-015] A local operator sees each file category an app asks for, with its access, before a local install
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/pinned-app-card.test.tsx › "the consent dialog at a local Install > lists each category with its files and metadata access, and its formats in the manifest's order (APP-LIFE-015)"
  # Test: apps/local-data-server/__tests__/integration/access-control.test.ts › "metadata writes > a readwrite grant writes metadata in its category without asking for metadataWrite (APP-LIFE-015)"
  # Note: Readwrite access includes metadata write in every environment. A manifest asks for metadata write separately only with read access.
  Given an app's manifest grants <types> with <access> access<metadata>
  When the local operator clicks Install on the app's card
  Then the consent dialog lists the category "<category>"
  And the category shows "files: <files>" and "metadata: <meta>"
  And expanding the category lists its formats in the manifest's order

  Examples:
    | types                               | access    | metadata             | category              | files        | meta         |
    | image/png, image/jpeg, image/avif   | readwrite |                      | Images                | read + write | read + write |
    | image/jpeg                          | read      | and metadata write   | Images                | read         | read + write |
    | video/mp4                           | read      |                      | Videos                | read         | read         |
    | document/pdf and text/plain         | read      |                      | Documents, Text files | read         | read         |
    | example/note                        | readwrite |                      | Example files         | read + write | read + write |
```

```gherkin
@cloud
Scenario Outline: [APP-LIFE-187] A cloud operator sees each file category an app asks for, with its access, before a cloud install
  # Intent: confirmed
  # Note: APP-LIFE-015 states the same dialog for a local install.
  Given an app's manifest grants <types> with <access> access<metadata>
  When the cloud operator clicks Install in cloud on the app's web tile
  Then the consent dialog lists the category "<category>"
  And the category shows "files: <files>" and "metadata: <meta>"
  And expanding the category lists its formats in the manifest's order

  Examples:
    | types                               | access    | metadata             | category              | files        | meta         |
    | image/png, image/jpeg, image/avif   | readwrite |                      | Images                | read + write | read + write |
    | image/jpeg                          | read      | and metadata write   | Images                | read         | read + write |
    | video/mp4                           | read      |                      | Videos                | read         | read         |
    | document/pdf and text/plain         | read      |                      | Documents, Text files | read         | read         |
    | example/note                        | readwrite |                      | Example files         | read + write | read + write |
```

```gherkin
@cloud
Scenario Outline: [APP-LIFE-297] A cloud operator sees that an offline-ready app keeps a copy of members' data in their browsers, before a cloud install
  # Intent: confirmed
  # Review: apps/admin-web/__tests__/consent-cli-parity.test.tsx › "the consent dialog and the terminal install say the same words" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: apps/admin-web/__tests__/cloud-apps-section.test.tsx › "an app's own address (STA-95) > an offline-ready app's install dialog > adds the shared address's sentence only while the own address is off"
  # Test: apps/admin-web/__tests__/cloud-apps-section.test.tsx › "an app's own address (STA-95) > an offline-ready app's install dialog > adds the sentence on a cloud that offers no own address"
  # Test: apps/admin-web/__tests__/consent-cli-parity.test.tsx › "the consent dialog and the terminal install say the same words > for an offline copy on the own address"
  # Test: apps/admin-web/__tests__/consent-cli-parity.test.tsx › "the consent dialog and the terminal install say the same words > for an offline copy on the shared address"
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "the offline copy's consent (APP-LIFE-297, APP-LIFE-311) > prints them for a local and cloud install, which asks once for both"
  # Note: "starkeep install <app> --cloud" prints the same lines under "Offline copy:" (APP-LIFE-122). A local install shows no offline lines until a page on a member's computer keeps a copy (APP-DEV-139). The shared-address sentence stays cloud-only, because each app on a member's computer has its own origin.
  Given an app's manifest asks for an offline copy
  And <address>
  When the cloud operator clicks Install in cloud on the app's web tile
  Then the consent dialog says "Keeps a copy of your data for this app in each browser you use it in, so it works offline."
  And the dialog <shared line>

  Examples:
    | address                                                                 | shared line                                                  |
    | the dialog's "Own address" setting is on                                | says nothing about other apps                                |
    | the dialog's "Own address" setting is off                               | adds "Other apps on the shared address can read this copy."  |
    | the cloud offers no own address, so the app runs on the shared address  | adds "Other apps on the shared address can read this copy."  |
```

```gherkin
@local
Scenario: [APP-LIFE-016] A local operator sees that an app with no file grants accesses no files, before a local install
  # Intent: confirmed
  Given an app's manifest grants no file types
  When the local operator clicks Install on the app's card
  Then the consent dialog says "<app name> doesn't access any of your files."
  And the dialog lists no categories
```

```gherkin
@cloud
Scenario: [APP-LIFE-188] A cloud operator sees that an app with no file grants accesses no files, before a cloud install
  # Intent: confirmed
  Given an app's manifest grants no file types
  When the cloud operator clicks Install in cloud on the app's web tile
  Then the consent dialog says "<app name> doesn't access any of your files."
  And the dialog lists no categories
```

```gherkin
@local
Scenario: [APP-LIFE-017] A local operator sees all-files access for the User-Data-Owner in the consent dialog
  # Intent: confirmed
  # Note: Only Drive may declare all-files access. See APP-LIFE-175 and drive.md.
  Given an app's manifest asks for access to all files as the User-Data-Owner
  When the local operator opens its consent dialog
  Then the dialog says the app is the User-Data-Owner with read and write access to all files, including unclassified ones
  And the dialog lists no per-category grants
```

```gherkin
@local
Scenario Outline: [APP-LIFE-018] A local operator sees which content an app's public links can expose, before a local install
  # Intent: confirmed
  # Note: An app without public sharing shows no panel (`public-sharing-consent.test.ts` › "publicSharingConsent says nothing for an app without public sharing"). What a public link does belongs to common-data.md.
  Given an app's manifest turns on public sharing and grants <grants>
  When the local operator opens its consent dialog for a local install
  Then a "Public links" panel says "<name> can create web links to your <content>. Anyone who has a valid link can view the content you share without signing in."

  Examples:
    | grants                          | content                         |
    | image and video types           | images and videos               |
    | example types                   | example files                   |
    | image, video and document types | images, videos and documents    |
    | no types                        | files                           |
```

```gherkin
@cloud
Scenario Outline: [APP-LIFE-189] A cloud operator sees which content an app's public links can expose, before a cloud install
  # Intent: confirmed
  Given an app's manifest turns on public sharing and grants <grants>
  When the cloud operator opens its consent dialog for a cloud install
  Then a "Public links" panel says "<name> can create web links to your <content>. Anyone who has a valid link can view the content you share without signing in."

  Examples:
    | grants                          | content                         |
    | image and video types           | images and videos               |
    | example types                   | example files                   |
    | image, video and document types | images, videos and documents    |
    | no types                        | files                           |
```

```gherkin
@cloud
Scenario: [APP-LIFE-604] A cloud operator sees what an app lets one member view of another's library, before a cloud install
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/consent-text.test.ts › "the consent to views of a library > says the approved sentence, then the files and each table, column and label"
  # Test: packages/admin-installer/__tests__/consent-text.test.ts › "the consent to views of a library > names every kind of file once, also one that the author's words leave out"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/library-views.test.ts › "what a stored manifest offers > opens the kinds of files that the consent names, for every kind that an app may read"
  # Test: packages/admin-installer/__tests__/consent-text.test.ts › "the consent to views of a library > names a column that the author's words leave out"
  # Coverage: partial. The tests read the lines that the dialog and the terminal print. No test clicks Install in cloud on an app with such a list.
  # Note: "starkeep install photos --cloud" prints the same line (APP-LIFE-122). A redeploy asks again when the folder's list names more than the deployed one (APP-LIFE-090).
  Given Photos' manifest lets members view each other's libraries, with captions and albums
  When the cloud operator clicks Install in cloud on Photos' web tile
  Then the consent dialog says "People whom you let view your photos also see captions and albums."
  And the dialog names the kinds of files that such a person can open, as "Files: images, videos"
  And the dialog names each table, column and label that such a person can read
```

```gherkin
@cloud
Scenario Outline: [APP-LIFE-605] A cloud operator cannot install in the cloud an app whose list for views is not sound
  # Intent: confirmed
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "the list for views of a library > refuses a list that is not sound, naming the field"
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "the list for views of a library > refuses each column that the platform writes, also when the app declares it"
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "the list for views of a library > refuses an app that stays on the computer, or that an older platform would take"
  # Coverage: partial. The tests check the manifest. No test starts an install with such a list.
  Given an app's manifest lets members view each other's libraries, and its list <problem>
  When the cloud operator installs the app in the cloud
  Then the install is refused with an error naming <field>

  Examples:
    | problem                                                     | field                        |
    | names a table that the manifest does not declare            | the table                    |
    | names a column that the table does not declare              | the column                   |
    | names a label key that the manifest does not declare        | the label key                |
    | names a column that sync alone writes                       | the column                   |
    | finds a photo's row by a column that is not the table's key | the column                   |
    | limits the column that finds a photo's row to one value     | the column                   |
    | belongs to an app that does not run in the cloud            | the list                     |
    | asks for a protocol older than the first one with views     | the lowest protocol version  |
```

```gherkin
@local
Scenario: [APP-LIFE-019] A local operator's consent dialog leaves out an app's background jobs, because only a cloud install runs them
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/consent-cli-parity.test.tsx › "the local install's dialog > shows no public website, background jobs or offline copy"
  # Note: What a job does belongs to app-data.md. The cloud install asks about the jobs (APP-LIFE-190, APP-LIFE-311).
  Given an app's manifest declares a read job "digest" and a read-and-write job "tidy"
  When the local operator opens its consent dialog for a local install
  Then the dialog shows no "Background jobs" panel
```

```gherkin
@cloud
Scenario: [APP-LIFE-190] A cloud operator sees an app's background jobs in the consent dialog, before a cloud install
  # Intent: confirmed
  Given an app's manifest declares a read job "digest" and a read-and-write job "tidy"
  When the cloud operator opens its consent dialog for a cloud install
  Then a "Background jobs" panel names each job with its description
  And the panel says "digest" may read, and "tidy" may read and write, the data of each user who turns it on
  And the panel says each user turns each job on separately, and the job runs in the cloud for that user only
```

```gherkin
@local
Scenario: [APP-LIFE-020] A local operator sees the dependency command a local install runs, and its folder
  # Intent: confirmed
  Given an app's folder holds a package.json and a pnpm-lock.yaml
  When the local operator opens the app's consent dialog for a local install
  Then the dialog says Install runs "pnpm install --frozen-lockfile" in the app's folder, which runs the app's own install scripts
```

```gherkin
@cloud
Scenario: [APP-LIFE-638] A cloud operator reads before a cloud install which data all users of an app keep together
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/consent-text.test.ts › "the consent to app shared data > names each table, who changes it, and who counts as a user (APP-LIFE-638)"
  # Test: apps/admin-web/__tests__/consent-cli-parity.test.tsx › "the consent dialog and the terminal install say the same words > for app shared data"
  # Note: The terminal install prints the same lines.
  Given an app's manifest declares the shared tables "results" with the rule "author" and "todos" with the rule "everyone"
  When the cloud operator starts the app's cloud install
  Then the consent says that all users of the app read "results" and "todos" together
  And the consent says that only the person who added an entry changes it in "results", and that an admin may delete it
  And the consent says that every user of the app changes and deletes entries in "todos"
  And the consent says that accounts with "All apps" are users of the app too
```

```gherkin
@cloud
Scenario: [APP-LIFE-780] A cloud operator reads before a cloud install that all users of an app keep files together
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/consent-text.test.ts › "the consent to app shared data > names the files that all users keep together, and who decides about them (APP-LIFE-780)"
  # Note: The terminal install prints the same line. An app without shared files shows no such line.
  Given an app's manifest declares shared files
  When the cloud operator starts the app's cloud install
  Then the consent says that all users of the app keep files together
  And the consent says that the app decides which user opens, adds and removes a file
```

```gherkin
@cloud @local
Scenario: [APP-LIFE-1002] A cloud operator reads before an install which shared tables every user's computer may keep
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/consent-text.test.ts › "the consent to app shared data > names the tables that every user's computer keeps, and no other one (APP-LIFE-1002)"
  # Test: packages/admin-installer/__tests__/consent-text.test.ts › "the consent to app shared data > asks again for an update that marks another table for computers (APP-LIFE-1002)"
  # Note: The terminal install prints the same lines. An update that marks one more table asks again, as APP-LIFE-641 says for a rule.
  Given an app's manifest declares the shared tables "todos" and "notes", and marks "todos" alone for computers
  When the cloud operator starts the app's cloud install
  Then the consent says that the computers of all users of the app keep a copy of "todos"
  And the consent says no such thing about "notes"
```

```gherkin
@cloud
Scenario: [APP-LIFE-962] A cloud operator reads before a cloud install in which tables people choose who reads and changes the entries
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/consent-text.test.ts › "the consent to app shared data > tells the tables with groups from those of all users (APP-LIFE-962)"
  # Note: The terminal install prints the same lines. An update that adds such a table asks again, as APP-LIFE-641 says for a rule.
  Given an app's manifest declares "labels" for all users of the app, and "tasks" with the rule "everyone" and "comments" with the rule "author" in groups
  When the cloud operator starts the app's cloud install
  Then the consent says that the entries of "tasks" and "comments" belong to groups, and that the person who creates a group chooses who reads and who changes them
  And the consent says that everyone who can write in a group changes and deletes its entries in "tasks"
  And the consent says that only the person who added an entry changes it in "comments", and that the group's owner may delete it
  And the consent says that all users of the app read "labels" together, and does not say so about "tasks" or "comments"
```

```gherkin
@cloud
Scenario: [APP-LIFE-191] A cloud operator sees the dependency command a cloud web install runs, and its folder
  # Intent: confirmed
  Given an app's folder holds a package.json and a pnpm-lock.yaml
  When the cloud operator opens the app's consent dialog for a cloud web install
  Then the dialog says Install runs "pnpm install --frozen-lockfile" in the app's folder, which runs the app's own install scripts
```

```gherkin
@local
Scenario: [APP-LIFE-021] A local operator sees that Install will not run a command off the approved list
  # Intent: confirmed
  Given an app's manifest declares the install command "make install"
  When the local operator opens the app's consent dialog
  Then the dialog says Install will not run "make install", gives the reason, and names the folder to run it in by hand
```

```gherkin
@mobile
Scenario: [APP-LIFE-022] A cloud operator sees no dependency command in a mobile registration's dialog
  # Intent: confirmed
  Given an app offers a mobile build and was never installed
  When the cloud operator clicks Register on the app's mobile tile
  Then the consent dialog shows the app's file access
  And the dialog names no dependency command
  And the approve button reads "Approve & Register"
```

```gherkin
@local
Scenario: [APP-LIFE-023] A local operator is asked for the archive quality once, when installing an app that reads photos or videos on this computer
  # Intent: confirmed
  # Note: What the setting does belongs to residency-and-stand-ins.md.
  Given the local operator never set the archive quality
  And the library holds no photo originals
  When the local operator clicks Install on an app that reads photos
  Then the consent dialog shows a "Quality kept when originals archive" step with the default chosen
  And the step asks only about the categories, photos or videos, that the library holds no originals of yet
  When the local operator changes the value and clicks Approve & Install
  Then the app installs, and the library's settings show the changed quality
  And a later Install of another photo app shows no quality step
  And an Install of an app that reads no photos or videos shows no quality step
```

```gherkin
@cloud
Scenario: [APP-LIFE-196] A cloud operator sees no archive-quality step in a cloud install's dialog
  # Intent: confirmed
  # Note: APP-LIFE-023 states the step in a local install's dialog.
  Given no one ever set the archive quality, and the library holds no photo originals
  When the cloud operator clicks Install in cloud on the web tile of an app that reads photos
  Then the consent dialog shows no "Quality kept when originals archive" step
```

```gherkin
@local
Scenario: [APP-LIFE-024] A local operator who cancels the consent dialog installs nothing
  # Intent: confirmed
  Given the local operator opened the consent dialog from Install on an app's card
  When the local operator clicks Cancel
  Then the dialog closes
  And the app's card still reads Not installed
```

```gherkin
@cloud
Scenario: [APP-LIFE-192] A cloud operator who cancels a cloud install's consent dialog installs nothing
  # Intent: confirmed
  Given the cloud operator opened the consent dialog from Install in cloud on an app's web tile
  When the cloud operator clicks Cancel
  Then the dialog closes
  And the app's web tile still reads Not installed
```

```gherkin
@cloud
Scenario Outline: [APP-LIFE-1254] A cloud operator reads before a cloud install which shared tables each user's browser may keep
  # Intent: confirmed
  # Note: The terminal install prints the same lines. An update that marks one more table asks again, as APP-LIFE-641 says for a rule.
  Given an app's manifest asks for an offline copy, and declares "labels" for all users, "tasks" in groups, and "drafts" in groups
  And the manifest marks "labels" and "tasks" alone for offline copies
  And the app gets <address>
  When the cloud operator starts the app's cloud install
  Then the consent says that the browser of each user keeps a copy of "labels", and of "tasks" in that user's groups, so the app works offline
  And the consent says no such thing about "drafts"
  And the consent <shared line>

  Examples:
    | address                       | shared line                                                                                                  |
    | an address of its own         | says nothing about other apps                                                                                |
    | the cloud's shared address    | says that other apps on the shared address can read this copy, with the entries that other people added       |
```

### The approved manifest is the one installed

```gherkin
@local
Scenario: [APP-LIFE-025] A local operator cannot install an app whose manifest changed after the approval
  # Intent: confirmed
  Given the local operator opened the consent dialog for an app
  And another terminal changed the app's manifest in its folder
  When the local operator clicks Approve & Install
  Then the install fails with "changed after you approved its manifest. Review the new manifest and install again."
  And the app is not installed, and no credentials file exists for it
  And the local operator's next Install shows the new manifest
```

```gherkin
@cloud
Scenario: [APP-LIFE-026] A cloud operator sees a cloud install refused when the app's manifest changed after the approval
  # Intent: confirmed
  Given the cloud operator approved a cloud install of an app
  And another program changed the app's manifest in its folder before the deploy started
  When the cloud operator watches the install panel
  Then the install panel shows that the folder changed after the approval, and that the cloud operator should review the new manifest and deploy again
  And nothing deploys
  And the panel offers no Retry, and the cloud operator's next Install in cloud shows the new manifest
```

```gherkin
@local
Scenario Outline: [APP-LIFE-027] A local operator finds the same consent words in the terminal install and the dialog
  # Intent: confirmed
  Given an app whose manifest has <content>
  When the local operator runs the terminal install for the app
  And the local operator opens the app's consent dialog in Admin
  Then both show the same sentences, in the same order

  Examples:
    | content                                             |
    | no file grants and no dependency install            |
    | file grants, public links and a dependency install  |
    | background jobs                                     |
    | User-Data-Owner access and a refused dependency install |
```

## Installing on this computer

### Install from the dashboard

```gherkin
@local
Scenario: [APP-LIFE-028] A local operator who installs an app on this computer finds it Installed, with its credentials file
  # Intent: confirmed
  Given the local data server is running
  And the dashboard shows the card for an app that is not installed
  When the local operator clicks Install and then Approve & Install
  Then the card reads Installed and offers Start
  And the app's credentials file exists, readable only by the computer account that runs Admin
```

```gherkin
@local
Scenario: [APP-LIFE-029] A local operator cannot install an app while the local data server is offline
  # Intent: confirmed
  Given the local data server is stopped
  And the app's card still reads Not installed, rather than Status unknown
  When the local operator looks at the card of an app that is not installed
  Then the Install button is disabled
  And hovering it says "Start the local data server before installing"
```

```gherkin
@local
Scenario: [APP-LIFE-030] A local operator sees the dependency command and its output during a local install
  # Intent: confirmed
  Given an app's folder holds a package.json and a lockfile
  When the local operator approves the app's install
  Then a dialog titled "Installing <app>'s dependencies" names the command and streams its output
  And the dialog closes when the command succeeds
  And the card then reads Installed
```

```gherkin
@local
Scenario: [APP-LIFE-031] A local operator whose dependency command fails finds the app not installed
  # Intent: confirmed
  Given an app's dependency install will fail
  When the local operator approves the app's install
  Then the dependency output stays open and ends with an error naming the command and its exit code
  And the card still reads Not installed
```

```gherkin
@local
Scenario: [APP-LIFE-032] A local operator installs an app whose dependency command is refused, and sees a notice
  # Intent: confirmed
  # Note: Start then refuses the app until its dependencies resolve. See APP-LIFE-057.
  Given an app's manifest declares an install command off the approved list
  When the local operator approves the app's install
  Then the app installs and its card reads Installed
  And a "Dependencies not installed" notice names the command, the reason, and the folder to run it in before starting the app
```

```gherkin
@local
Scenario Outline: [APP-LIFE-033] A local operator sees the dependency command a local install picks from the app's folder
  # Intent: confirmed
  Given an app's manifest declares no install command
  And the app's folder <layout>
  When the local operator opens the app's consent dialog for a local install
  Then the dialog <outcome>

  Examples:
    | layout                                                         | outcome                                                     |
    | holds pnpm-lock.yaml                                           | names "pnpm install --frozen-lockfile" in the app's folder   |
    | holds package-lock.json or npm-shrinkwrap.json                 | names "npm ci" in the app's folder                          |
    | holds a yarn.lock                                              | names Yarn's frozen install in the app's folder             |
    | holds bun.lock or bun.lockb                                    | names "bun install --frozen-lockfile" in the app's folder    |
    | sits in a pnpm workspace that lists it                         | names the frozen pnpm install at the workspace root          |
    | sits in a pnpm workspace that does not list it                 | names a pnpm install with "--ignore-workspace"               |
    | holds a package.json with no lockfile and no workspace         | names "pnpm install" in the app's folder                    |
    | holds no package.json                                          | names no dependency command                                 |
    | sits in core's own workspace                                   | names no dependency command                                 |
```

```gherkin
@cloud
Scenario Outline: [APP-LIFE-193] A cloud operator sees the dependency command a cloud web install picks from the app's folder
  # Intent: confirmed
  Given an app's manifest declares no install command
  And the app's folder <layout>
  When the cloud operator opens the app's consent dialog for a cloud web install
  Then the dialog <outcome>

  Examples:
    | layout                                                         | outcome                                                     |
    | holds pnpm-lock.yaml                                           | names "pnpm install --frozen-lockfile" in the app's folder   |
    | holds package-lock.json or npm-shrinkwrap.json                 | names "npm ci" in the app's folder                          |
    | holds a yarn.lock                                              | names Yarn's frozen install in the app's folder             |
    | holds bun.lock or bun.lockb                                    | names "bun install --frozen-lockfile" in the app's folder    |
    | sits in a pnpm workspace that lists it                         | names the frozen pnpm install at the workspace root          |
    | sits in a pnpm workspace that does not list it                 | names a pnpm install with "--ignore-workspace"               |
    | holds a package.json with no lockfile and no workspace         | names "pnpm install" in the app's folder                    |
    | holds no package.json                                          | names no dependency command                                 |
    | sits in core's own workspace                                   | names no dependency command                                 |
```

```gherkin
@local
Scenario Outline: [APP-LIFE-034] A local operator sees that a local install will not run an inferred command it cannot run safely
  # Intent: confirmed
  Given an app's manifest declares no install command
  And the app's folder <layout>
  When the local operator opens the app's consent dialog for a local install
  Then the dialog says Install will not run the command, because <reason>, and names <what to run>

  Examples:
    | layout                                                 | reason                                                       | what to run                                       |
    | sits inside an npm project at a folder above it        | the app sits inside that npm project, outside its folder      | that project's install, in that project's folder  |
    | holds a pnpm-workspace.yaml that lists no packages      | the file hides the app from the workspace that lists it       | the outer workspace's install, after deleting the file |
```

```gherkin
@cloud
Scenario Outline: [APP-LIFE-194] A cloud operator sees that a cloud web install will not run an inferred command it cannot run safely
  # Intent: confirmed
  Given an app's manifest declares no install command
  And the app's folder <layout>
  When the cloud operator opens the app's consent dialog for a cloud web install
  Then the dialog says Install will not run the command, because <reason>, and names <what to run>

  Examples:
    | layout                                                 | reason                                                       | what to run                                       |
    | sits inside an npm project at a folder above it        | the app sits inside that npm project, outside its folder      | that project's install, in that project's folder  |
    | holds a pnpm-workspace.yaml that lists no packages      | the file hides the app from the workspace that lists it       | the outer workspace's install, after deleting the file |
```

```gherkin
@local
Scenario Outline: [APP-LIFE-035] A local operator sees a local install refuse a declared install command off the approved list
  # Intent: confirmed
  Given an app's manifest declares the install command <command>
  When the local operator opens the app's consent dialog for a local install
  Then the dialog says Install will not run the command and gives the reason "<reason>"

  Examples:
    | command                          | reason                                     |
    | ./scripts/install.sh             | ./scripts/install.sh is not an approved package manager. |
    | /usr/bin/pnpm install            | /usr/bin/pnpm is not an approved package manager. |
    | make install                     | make is not an approved package manager.   |
    | pnpm add left-pad                | pnpm add is not an approved install.       |
    | pnpm with no arguments           | pnpm is not an approved install.           |
    | npm install --unsafe-perm        | --unsafe-perm is not an approved flag.     |
    | pnpm install && rm               | && is not an approved flag.                |
    | pnpm install, run from ../..     | Its folder is outside the app's folder.    |
```

```gherkin
@cloud
Scenario Outline: [APP-LIFE-195] A cloud operator sees a cloud web install refuse a declared install command off the approved list
  # Intent: confirmed
  Given an app's manifest declares the install command <command>
  When the cloud operator opens the app's consent dialog for a cloud web install
  Then the dialog says Install will not run the command and gives the reason "<reason>"

  Examples:
    | command                          | reason                                     |
    | ./scripts/install.sh             | ./scripts/install.sh is not an approved package manager. |
    | /usr/bin/pnpm install            | /usr/bin/pnpm is not an approved package manager. |
    | make install                     | make is not an approved package manager.   |
    | pnpm add left-pad                | pnpm add is not an approved install.       |
    | pnpm with no arguments           | pnpm is not an approved install.           |
    | npm install --unsafe-perm        | --unsafe-perm is not an approved flag.     |
    | pnpm install && rm               | && is not an approved flag.                |
    | pnpm install, run from ../..     | Its folder is outside the app's folder.    |
```

```gherkin
@local
Scenario: [APP-LIFE-036] A local operator whose install fails sees the install steps with the reason on top
  # Intent: confirmed
  Given an app's install will fail at a schema step
  When the local operator approves the app's install
  Then a dialog titled "Install of <app> failed" opens
  And the dialog shows the failure's reason above the recorded install steps
  And the step that failed shows its error
```

```gherkin
@local
Scenario: [APP-LIFE-037] A local operator sees the install and uninstall steps of an installed app
  # Intent: confirmed
  # Note: With the local data server stopped, the dialog shows "Could not reach local-data-server" (`install-status.test.ts` › "when the data server is not running answers 502 with the reason rather than throwing").
  Given an app is installed on this computer
  When the local operator chooses "Install steps…" from the card's menu
  Then a dialog lists each install and uninstall step with its status and time
  And a failed step shows its error
  And Refresh reloads the list
```

```gherkin
@local
Scenario: [APP-LIFE-038] A local operator cannot install an app that needs a newer protocol
  # Intent: confirmed
  # Note: An app written for an older major version gets a message to install a version built for the current protocol (`protocol-check.test.ts` › "protocolRefusal says to update the app when the platform is on a later major version"). Discover apps usually reports the same app first. See APP-LIFE-005.
  Given an app's manifest needs a Starkeep protocol newer than this computer's local data server speaks
  When the local operator tries to install the app
  Then the install fails with a message that names the version the app needs and the version the local data server speaks
  And the message says to update and restart the local data server
  And the app is not installed
```

```gherkin
@local
Scenario: [APP-LIFE-039] A local operator cannot reinstall an app from its folder once the folder holds another app
  # Intent: confirmed
  Given the app "dice" is installed from a folder
  And that folder now holds a manifest with another app id
  When the local operator reinstalls "dice"
  Then the install fails, saying the folder now holds another app's manifest
  And the "dice" card still reads Installed, and its credentials file remains
```

```gherkin
@local
Scenario: [APP-LIFE-040] A local operator sees an error when the local data server does not answer an install
  # Intent: confirmed
  Given the local data server stopped after the dashboard loaded
  When the local operator approves an app's install
  Then the install fails with an error saying Admin could not reach the local data server
  And the card does not read Installed
```

### Install from the terminal

The `starkeep` command's conventions, such as `--json`, `--verbose`, and the exit codes, belong to [command-line.md](command-line.md). A cloud install from the terminal belongs to "Installing in the cloud" › "From the terminal".

```gherkin
@local
Scenario: [APP-LIFE-041] A local operator reads the consent words in the terminal install and installs only after a yes
  # Intent: confirmed
  Given the local data server is running
  When the local operator runs "starkeep install dice --local" in a terminal
  Then the command prints "Install Dice?" and the same consent words as Admin's dialog
  And the command asks "Approve and install? [y/N]"
  When the local operator answers anything other than yes
  Then the command prints "Not installed: Dice." and installs nothing
```

```gherkin
@local
Scenario: [APP-LIFE-042] A local operator who passes `--yes` installs without being asked
  # Intent: confirmed
  Given the local data server is running
  When the local operator runs "starkeep install dice --local --yes"
  Then the command prints the consent words, installs the app's dependencies, and registers the app
  And the command prints "Installed Dice. Its credentials are in <path>."
  And admin-web's dashboard shows "dice" installed on this computer
```

```gherkin
@local
Scenario: [APP-LIFE-043] A local operator whose script runs the terminal install without `--yes` installs nothing
  # Intent: confirmed
  Given the local operator runs commands from a script with no terminal attached
  When the local operator runs "starkeep install dice --local" from that script without "--yes"
  Then the command says "Approve and install? No terminal is attached to answer. Pass --yes to approve."
  And the command exits with status 3 and installs nothing
```

```gherkin
@local
Scenario: [APP-LIFE-044] A local operator gets an early refusal from the terminal install when the local data server does not answer
  # Intent: confirmed
  Given the local data server is stopped
  When the local operator runs "starkeep install dice --local"
  Then the command says "The local data server at <address> is not answering. Run `starkeep start data-server`, then try again."
  And the command prints no consent words and runs no dependency install
```

```gherkin
@local
Scenario Outline: [APP-LIFE-045] A local operator cannot install from the terminal a folder with no manifest or an invalid one
  # Intent: confirmed
  When the local operator runs "starkeep install <folder> --local" on a folder with <problem>
  Then the command prints "<message>" and exits with status 1
  And nothing installs

  Examples:
    | problem                   | message                                                     |
    | no starkeep.manifest.json | <folder> holds no starkeep.manifest.json.                   |
    | an invalid manifest       | The manifest in <folder> failed validation: <first error>   |
```

```gherkin
@local
Scenario: [APP-LIFE-217] A local operator who installs from the terminal is offered to start the app, or starts it with --start
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "install > shows the consent words, asks to start the app, and starts it (APP-LIFE-217)"
  # Coverage: partial. No test runs "--start".
  Given the local data server is running and "dice" is not running
  When the local operator runs "starkeep install dice --local" in a terminal and approves the consent
  Then after the install the command asks "Start Dice now? [y/N]"
  When the local operator answers yes
  Then the output says "Started dice on http://localhost:<port>."
  And "starkeep install dice --local --yes --start" installs and starts the app without asking
```

```gherkin
@local
Scenario: [APP-LIFE-218] A local operator who installs an app folder by its path can name the app by its id afterward
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "install > installs by path, adds the folder to discovery, and starts by id afterward (APP-LIFE-218)"
  # Coverage: partial. No test checks admin-web's card.
  Given "~/code/dice" holds an app that no discovery folder reaches
  When the local operator runs "starkeep install ~/code/dice --local --yes"
  Then the output says "Added <home>/code/dice to the discovery folders."
  And "starkeep start dice" then starts the app
  And admin-web's dashboard shows a card for "dice"
```

```gherkin
@local
Scenario: [APP-LIFE-219] A local operator who names an app that discovery does not find is told how to make it findable
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "install > names how to make an unknown app findable (APP-LIFE-219)"
  Given no discovery folder holds an app with the id "dice"
  When the local operator runs "starkeep install dice --local"
  Then the command says 'No app "dice" in the discovery folders. Add its folder with `starkeep source add <dir>`, or install it by path.'
  And nothing installs
```

```gherkin
@local
Scenario: [APP-LIFE-220] A local operator who installs a running app again from the terminal finds it running the new manifest
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "install > reinstalls a running app and starts it on the new folder (APP-LIFE-220)"
  Given "dice" is installed and running on this computer
  And the folder's manifest changed since the install
  When the local operator runs "starkeep install dice --local --yes"
  Then the output says the app installed and then "Started dice on http://localhost:<port>."
  And "dice" runs with the new manifest's behavior
```

```gherkin
@local
Scenario: [APP-LIFE-221] A local operator installs several apps with one command
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "install > installs several apps, each after its consent words (APP-LIFE-221)"
  # Coverage: partial. No test checks admin-web's dashboard.
  Given the discovery folders hold "dice" and "notes"
  When the local operator runs "starkeep install dice notes --local --yes"
  Then the output shows the consent words for each app before its install
  And admin-web's dashboard shows both apps installed on this computer
```

```gherkin
@local
Scenario: [APP-LIFE-268] A local operator whose install of several apps stops at one learns which apps installed
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "install > names what installed and what did not when a later app fails"
  Given the discovery folders hold "dice", and "notes" cannot install
  When the local operator runs "starkeep install dice notes --local --yes"
  Then the output says why "notes" did not install
  And the output says "Installed: dice." and "Not installed: notes."
  And the command exits with status 1
  And a "--json" run ends with a result that names "dice" as installed and "notes" as not installed
```

```gherkin
@local
Scenario: [APP-LIFE-222] A local operator whose dependency install fails finds the app not installed and the log that says why
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "install > leaves an app whose dependency install fails uninstalled, and names the log (APP-LIFE-222)"
  # Coverage: partial. The test reads the CLI's list, not admin-web's dashboard.
  Given "dice" is not installed on this computer, and its dependency install exits with an error
  When the local operator runs "starkeep install dice --local --yes"
  Then the command says "The dependency install failed (<command> exited <code>). See <log path>."
  And the log file under "~/.starkeep/logs/" holds the dependency install's whole output
  And admin-web's dashboard shows "dice" not installed on this computer
```

```gherkin
@local
Scenario: [APP-LIFE-286] A local operator installs an app whose dependency install is refused, and runs that command by hand
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "install > installs an app whose dependency install is refused, and leaves the command to the person (APP-LIFE-286)"
  # Note: Admin's dialog installs such an app the same way (APP-LIFE-035). With "--start", the install still succeeds, and the start fails while a dependency is missing.
  Given the app "handmade" names the install command "make install", which is off the approved list
  When the local operator runs "starkeep install <folder> --local" and approves
  Then the consent words say "Install will not run make install: make is not an approved package manager. Run it yourself in <folder>."
  And the output warns "Install did not run `make install`: make is not an approved package manager. Run it yourself in <folder> before you start handmade."
  And the app is installed, and the command exits with status 0
  When the local operator runs "starkeep start handmade" while one of the app's dependencies is missing
  Then the output names the missing dependency and says to run `make install` in the app's folder, and the command exits with status 1
  When the local operator installs the dependency and runs "starkeep start handmade" again
  Then the app runs
```

```gherkin
@local
Scenario: [APP-LIFE-287] A local operator updates a running app whose dependency install is refused, and finds it running again
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "install > updates a running app whose dependency install is refused (APP-LIFE-287)"
  Given the app "handmade" runs, its dependencies are installed, and it names the install command "make install"
  When the local operator runs "starkeep update handmade --local"
  Then the output warns that Install did not run `make install`, with the reason and the folder
  And the app runs again, and the command exits with status 0
```

```gherkin
@local
Scenario: [APP-LIFE-223] A local operator who starts a second operation on an app while one runs is told to wait for it
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "the app lock > refuses a second operation while a live process holds the app (APP-LIFE-223)"
  # Coverage: partial. The holder is a stand-in process, not a running install.
  # Note: Admin-web's local install and uninstall take the same lock (APP-LIFE-267).
  Given the local operator's "starkeep install dice --local" is still running in one terminal
  When the local operator runs "starkeep uninstall dice --local" in another terminal
  Then the second command says "Another operation on dice is running (pid <pid>: starkeep install dice --local). Try again once it ends."
  And the first install finishes as if the second command never ran
```

```gherkin
@local
Scenario: [APP-LIFE-267] A local operator who installs or uninstalls in admin-web while a terminal operation runs on the app is told to wait for it
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/app-lock.test.ts › "the app lock in admin-web > answers 409 and names the terminal command that holds the app, on uninstall"
  # Coverage: partial. No test checks the dashboard's message.
  Given the local operator's "starkeep update dice" is still running in a terminal
  When the local operator uninstalls "dice" from its card in admin-web
  Then the dashboard says "Another operation on dice is running (pid <pid>: starkeep update dice). Try again once it ends."
  And "dice" stays installed
  And a terminal command on "dice" during an admin-web install or uninstall gets the same message, naming the admin-web operation
```

```gherkin
@local
Scenario: [APP-LIFE-224] A local operator whose earlier command died mid-operation is not blocked by it
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "the app lock > takes over a lock whose holder died (APP-LIFE-224)"
  Given a "starkeep install dice --local" run ended without finishing, such as when its terminal was killed
  When the local operator runs "starkeep install dice --local" again
  Then the install runs, with no message about another operation
```

```gherkin
@local
Scenario: [APP-LIFE-244] A local operator who names no target for an install or an uninstall is told the target flags
  # Intent: confirmed
  # Test: packages/cli/__tests__/main.test.ts › "bad usage exits 2 > install without a target flag (APP-LIFE-244)"
  # Test: packages/cli/__tests__/main.test.ts › "bad usage exits 2 > uninstall without a target flag (APP-LIFE-244)"
  # Note: "starkeep uninstall dice" says the same with "uninstall".
  When the local operator runs "starkeep install dice" with no target flag
  Then the command says "Name where to install: --local (this computer), --cloud (the cloud, every surface), --web or --mobile. Flags combine."
  And the command exits with status 2 and installs nothing
```

## Installed apps on this computer

### Install pinning

```gherkin
@local
Scenario: [APP-LIFE-046] A local operator keeps an installed app's card, folder and approved manifest when the registered folders change
  # Intent: confirmed
  Given the app "dice" is installed from "~/apps/dice"
  When the local operator removes "~/apps" from Discover apps
  Then the dashboard still shows the "dice" card as Installed, with the manifest the local operator approved
  And Start still runs "dice" from "~/apps/dice"
```

```gherkin
@local
Scenario: [APP-LIFE-047] A local operator sees a conflict for another folder that holds an installed app's id
  # Intent: confirmed
  Given the app "dice" is installed from "~/apps/dice"
  And the local operator registers another folder that holds an app with the id "dice"
  When the local operator opens Discover apps
  Then the other folder's status says its "dice" uses an id already installed from "~/apps/dice"
  And the dashboard shows one "dice" card, for the installed app
```

```gherkin
@local
Scenario: [APP-LIFE-048] A local operator can uninstall, but not start, an app whose folder is gone
  # Intent: confirmed
  Given the app "dice" is installed
  And the folder the local operator installed it from was deleted
  When the local operator opens the dashboard
  Then the "dice" card reads Installed and says "Source folder not found: <folder>. Restore the folder to start the app. Uninstalling keeps its data on this machine."
  And Start is disabled
  And the menu still offers Uninstall
```

```gherkin
@local
Scenario: [APP-LIFE-049] A local operator sees an installed app keep its approved manifest when its folder holds an invalid one
  # Intent: confirmed
  Given the app "dice" is installed
  And its folder's manifest now fails validation, or names another app id
  When the local operator opens the dashboard
  Then the card replaces its description with a note naming the error, saying Starkeep keeps using the manifest the local operator approved
  And Start and Uninstall stay available
  And Start offers no update
```

```gherkin
@local
Scenario: [APP-LIFE-050] A local operator learns that Start applies an installed app's changed manifest
  # Intent: confirmed
  Given the app "dice" is installed
  And its folder now holds a valid but different manifest
  When the local operator opens the dashboard
  Then a stopped app's card says "Its folder holds a changed manifest. Start the app to apply it."
  And a running app's card says "Its folder holds a changed manifest. Stop and start the app to apply it."
  And the card's menu offers no separate update action
```

```gherkin
@local
Scenario: [APP-LIFE-051] A local operator starts an app installed before Starkeep recorded install folders from the folder Discover apps finds
  # Intent: confirmed
  # Note: A reinstall pins the folder (`packages/admin-installer/__tests__/local-install.test.ts` › "the folder an app was installed from moves when a reinstall names a folder, and stays when it names none").
  Given an app was installed before Starkeep recorded each install's folder
  When the local operator opens the dashboard and clicks Start
  Then the card shows the app from the folder Discover apps finds
  And Start runs the app from that folder
```

```gherkin
@local
Scenario: [APP-LIFE-052] A local operator sees Status unknown on every card while the local data server is offline
  # Intent: confirmed
  Given the local data server is stopped
  When the local operator opens the dashboard
  Then every discovered app's card reads "Status unknown"
  And each card says to start the local data server to see the app's status, and offers no Install
  When the local operator starts the local data server
  Then the cards show their real install status without a reload
```

```gherkin
@local
Scenario: [APP-LIFE-053] A local operator sees an error when the app list fails to load
  # Intent: confirmed
  Given Admin cannot load its app list
  When the local operator opens the dashboard
  Then the dashboard shows the failure
  And the dashboard does not show an empty list of apps as if none existed
```

### Listing apps from the terminal

```gherkin
@local
Scenario: [APP-LIFE-225] A local operator lists from the terminal every app discovery finds and each app's state on this computer
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "list and info > shows each app's id, folder and local state (APP-LIFE-225)"
  # Coverage: partial. The stand-in apps keep no data, so no test shows "kept data".
  Given discovery finds "dice", "notes", and "todo"
  And "dice" runs, "notes" is installed and stopped, and "todo" is not installed
  When the local operator runs "starkeep list"
  Then the output shows a row per app with its id, its source folder, and "running", "installed", or "not installed"
  And an app that was uninstalled with its data kept shows "kept data"
```

```gherkin
@local
Scenario: [APP-LIFE-226] A local operator sees in the list which installed apps' folders changed since their install was approved
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "list and info > marks an installed app whose folder changed since the install (APP-LIFE-226)"
  # Coverage: partial. The "(folder missing)" and "(folder invalid)" notes have no test.
  # Note: A folder that lost its manifest shows "(folder missing)", and one whose manifest fails validation shows "(folder invalid)".
  Given "dice" is installed on this computer
  And the manifest in its folder changed since the install was approved
  When the local operator runs "starkeep list"
  Then the row for "dice" ends with "(folder changed)"
```

```gherkin
@local
Scenario: [APP-LIFE-228] A local operator sees each app's local state as unknown in the list while the data server is stopped
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "with the data server stopped > shows each app's local state as unknown (APP-LIFE-228)"
  Given the local data server is stopped
  When the local operator runs "starkeep list"
  Then each app's row shows "unknown" in the LOCAL column
```

```gherkin
@local
Scenario: [APP-LIFE-229] A local operator with no apps is told how to add a discovery folder
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "discovery folders > says how to add a folder when there is none, and the list says there are no apps (APP-LIFE-216, APP-LIFE-229)"
  Given discovery finds no apps and none is installed
  When the local operator runs "starkeep list"
  Then the output says "No apps. Add a folder with `starkeep source add <dir>`."
```

```gherkin
@local
Scenario: [APP-LIFE-230] A local operator reads one app's description, source, state, and consent words from the terminal
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "list and info > shows one app's description, source, state and consent words (APP-LIFE-230)"
  Given "dice" is installed and running on this computer
  When the local operator runs "starkeep info dice"
  Then the output shows the app's name, id, version, and description
  And the output shows "Source" with the app's folder and "Local" with "running on http://localhost:<port>"
  And the output shows the consent words of the manifest the local operator approved
```

## Starting and stopping apps on this computer

### Start and Stop

```gherkin
@local
Scenario: [APP-LIFE-054] A local operator starts an app from the folder it was installed from, and opens it
  # Intent: confirmed
  Given the app "dice" is installed from "~/apps/dice"
  And another registered folder holds a copy of "dice"
  When the local operator clicks Start dice
  Then the card shows "Starting…" and then "Running :<port>"
  And Open dice opens the app at "http://localhost:<port>"
  And the app runs from "~/apps/dice" with the run command from the manifest the local operator approved
```

```gherkin
@local
Scenario: [APP-LIFE-055] A local operator who stops an app finds it shut down
  # Intent: confirmed
  # Note: Stop refuses to signal another program that holds the app's port (`daemon.test.ts` › "the ps guard on port-based stop refuses to signal a non-dev-server process occupying the recorded port").
  Given the app "dice" is running
  When the local operator chooses Stop from the card's menu
  Then the card shows "Stopping…" and then offers Start dice
  And the app's address no longer answers
  And an app that ignores the polite stop request is stopped forcibly after a grace period
```

```gherkin
@local
Scenario: [APP-LIFE-056] A local operator sees the log of an app that dies at startup
  # Intent: confirmed
  # Note: An app that starts but never comes online within 20 seconds shows "<app> did not come online within 20s" (`apps/admin-web/src/components/LocalAppsSection.tsx`). No test covers that message.
  Given an app crashes as soon as it starts, or its run command does not exist
  When the local operator clicks Start
  Then the dashboard shows an error that includes the end of the app's log or the spawn error
  And the card offers Start again
```

```gherkin
@local
Scenario: [APP-LIFE-057] A local operator cannot start an app whose dependencies do not resolve
  # Intent: confirmed
  Given an installed app declares packages that its folder cannot resolve
  When the local operator clicks Start
  Then the dashboard shows an error that names the missing packages and the install command to run, and where
  And the app does not start
```

```gherkin
@local
Scenario: [APP-LIFE-058] A local operator cannot start an app with no run command
  # Intent: confirmed
  Given an installed app's manifest has no localRun block
  When the local operator clicks Start
  Then the dashboard shows that the app has no localRun block and cannot be started from Admin
```

```gherkin
@local
Scenario: [APP-LIFE-059] A local operator cannot start a second copy of an app that already runs
  # Intent: confirmed
  Given the app "dice" already runs at "http://localhost:20124", for example started from another tab
  When the local operator clicks Start dice in a tab whose status is stale
  Then the dashboard shows "'dice' is already running at http://localhost:20124."
  And the dashboard offers no other port
  And the running copy keeps its port, and Stop still stops it
```

```gherkin
@local
Scenario: [APP-LIFE-060] A local operator cannot start an app whose folder is gone, and learns how to recover
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/integration/daemon-pinned.test.ts › "Start for an installed app > refuses an app whose pinned folder is gone, naming the folder, and says uninstalling keeps its data (APP-LIFE-060)"
  # Coverage: partial. The test reads the start route's answer; no test drives Start from a stale tab on the dashboard.
  Given the app "dice" is installed
  And the folder it was installed from no longer holds a manifest, and a tab whose status is stale still offers Start
  When the local operator clicks Start dice
  Then the dashboard shows that "dice" cannot start because its source folder, named in the message, no longer holds a manifest
  And the message says to restore the folder to start the app
  And the message says uninstalling keeps the app's data on this computer
```

```gherkin
@local
Scenario: [APP-LIFE-061] A local operator sees Open disabled, with the reason, for a running app that reports no port
  # Intent: confirmed
  Given an app runs but Admin found no port for it
  When the local operator looks at the app's card
  Then the Open button is disabled
  And hovering it says "No port found. Stop and restart to fix"
```

```gherkin
@local
Scenario: [APP-LIFE-227] A local operator who starts an app from the terminal gets it back at the next start, until the local operator stops it by name
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "start, stop and status > stops everything in reverse order and brings the same set back (LDS-107, LDS-105, APP-LIFE-227)"
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "start, stop and status > clears the mark when an app stops by name (APP-LIFE-227)"
  # Note: Starting several names starts the data server first, then Drive, then the apps by id.
  Given "dice" is installed on this computer
  When the local operator runs "starkeep start dice"
  Then the output says "Started dice on http://localhost:<port>."
  And after "starkeep stop" and "starkeep start", "dice" runs again
  When the local operator runs "starkeep stop dice"
  Then the output says "Stopped dice."
  And the next "starkeep start" leaves "dice" stopped
```

```gherkin
@local
Scenario: [APP-LIFE-265] A local operator who starts an app that is not installed on this computer is told to install it first
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "start, stop and status > refuses to start an app this computer has not installed (APP-LIFE-265)"
  Given discovery finds "dice", and "dice" is not installed on this computer
  When the local operator runs "starkeep start dice"
  Then the output says "dice is not installed on this computer. Run `starkeep install dice --local`."
  And "dice" does not start
  And the command exits with status 1
```

### Ports

```gherkin
@local
Scenario: [APP-LIFE-062] A local operator finds an app on the same port, with its browser storage, after a restart
  # Intent: confirmed
  # Note: An app's first port is a hash of its id inside the range (`app-ports.test.ts` › "appPort gives an app the hash of its id first, inside the range"). An update keeps the port. See APP-LIFE-076.
  Given the local operator started "dice" and it runs on a port
  When the local operator stops "dice" and starts it again, right away or later
  Then "dice" runs on the same port
  And the data "dice" kept in the browser is still there
```

```gherkin
@local
Scenario: [APP-LIFE-063] A local operator who reinstalls an app finds it on its old port, with its browser storage
  # Intent: unclear
  # Test: apps/admin-web/__tests__/integration/daemon.test.ts › "a reinstall that the registry reports > gives a reinstalled app pinned to its folder the port it had before (APP-LIFE-063)"
  # Test: apps/admin-web/__tests__/integration/daemon.test.ts › "a reinstall that the registry reports > gives a reinstalled app found through the scan the port it had before (APP-LIFE-063)"
  # Note: Best effort: each app's first port comes from its app id, and the app moves to the next free port when another program or app holds that one.
  Given "dice" ran on a port, and the local operator uninstalled and installed it again
  And no other program or app took that port in the meantime
  When the local operator starts "dice"
  Then "dice" runs on the port it had before
  And "dice" finds the browser storage it had before, as its kept data comes back (APP-LIFE-142)
```

```gherkin
@local
Scenario: [APP-LIFE-064] A local operator whose app's port is held sees an alert that offers another port
  # Intent: confirmed
  # Note: Any other failed Start shows a plain error with no port choice (`start-port-in-use.test.tsx` › "Start when the app's port is in use shows any other failed Start as a plain error, with no port choice").
  Given another program holds the port "dice" last ran on
  When the local operator clicks Start dice
  Then an alert says "dice cannot start" because its port is in use, and asks whether dice already runs at "http://localhost:<port>", with a link
  And the alert offers "Choose another port"
  And the alert says that on another port, dice starts with empty browser storage
```

```gherkin
@local
Scenario: [APP-LIFE-065] A local operator who chooses another port finds the app running on a new port
  # Intent: confirmed
  Given the port-in-use alert for "dice" is showing
  When the local operator clicks Choose another port
  Then the alert clears
  And "dice" runs on a new port, which later starts keep
  And later starts of "dice" never return to the held port
```

```gherkin
@local
Scenario: [APP-LIFE-066] A local operator finds apps on ports inside the configured range, never on ones browsers refuse
  # Intent: confirmed
  Given Admin runs with a custom app port range
  When the local operator starts several apps for the first time
  Then each app gets a port inside the range
  And no app gets a port that browsers refuse to load
  And an app whose first-choice port is held moves past it once and keeps the port it moved to
```

```gherkin
@local
Scenario: [APP-LIFE-067] A local operator whose port range is malformed cannot start an app for the first time, and sees the variable named
  # Intent: confirmed
  Given Admin runs with an app port range variable that is reversed, privileged, too high, or not two numbers
  When the local operator starts an app for the first time
  Then the start fails with a message that names the variable
  When the local operator starts an app that already has a recorded port
  Then the app starts on its recorded port
  And Choose another port is refused, and the app keeps its recorded port
```

```gherkin
@local
Scenario: [APP-LIFE-068] A local operator who starts two apps at once finds them on two different ports
  # Intent: confirmed
  # Note: A second local data server instance's copy of an app runs on a different port. That behavior belongs to local-data-server.md.
  Given two installed apps have never started
  When the local operator starts both at the same moment
  Then each app runs on its own port
```

## Updating apps

### A changed manifest on this computer

```gherkin
@local
Scenario: [APP-LIFE-069] A local operator who starts an app whose folder changed can update and start it in one step
  # Intent: confirmed
  Given "dice" is installed on this computer and stopped
  And the manifest in its pinned folder changed since the install
  When the local operator clicks Start dice
  Then a dialog titled "Update Dice?" says "Dice's folder has changes to install. Choose the installs to update."
  And the box "Update Dice on this computer" is checked
  When the local operator clicks Update & Start
  Then the card reads Installed and Running
  And the app runs with the changed manifest
```

```gherkin
@local
Scenario: [APP-LIFE-070] A local operator sees file access and public links in the update dialog only when the change affects them
  # Intent: confirmed
  Given the manifest in an installed app's folder changed
  When the local operator opens the update dialog
  Then the dialog lists the app's file access only when the change alters the file access, the types, or all-files access
  And the dialog shows the public-links sentence only when the change turns public links on
  And a change of key order or an added default field shows no access section
```

```gherkin
@local
Scenario: [APP-LIFE-071] A local operator who unchecks the local update sees a version-skew warning and starts the approved manifest
  # Intent: confirmed
  # Note: The effects of version skew on sync belong to sync.md.
  Given the update dialog for "dice" is open from Start
  When the local operator unchecks "Update Dice on this computer"
  Then the dialog says "Running different app versions might affect syncing behavior."
  And the approve button reads "Start Dice"
  When the local operator clicks Start Dice
  Then "dice" runs with the manifest the local operator approved at install
  And the card still says Start applies the folder's change
```

```gherkin
@local
Scenario: [APP-LIFE-072] A local operator who cancels the update dialog changes nothing
  # Intent: confirmed
  Given the update dialog for "dice" is open from Start
  When the local operator clicks Cancel
  Then the dialog closes
  And "dice" stays stopped, and its card still says Start applies the folder's change
```

```gherkin
@local
Scenario: [APP-LIFE-073] A local operator whose reinstall fails finds the app stopped, with the failure shown
  # Intent: confirmed
  # Note: When the failure is that the folder changed again after the approval, the dashboard re-reads the app list so the card shows the newer change (`pinned-app-card.test.tsx` › "Start with a changed folder manifest re-reads the app list when the folder changed after the approval").
  Given the update dialog for "dice" is open from Start
  And the reinstall will fail
  When the local operator clicks Update & Start
  Then the local operator sees the reinstall's error
  And "dice" stays stopped
```

```gherkin
@local
Scenario: [APP-LIFE-074] A local operator whose app is current starts it at once
  # Intent: confirmed
  Given the manifest in an installed app's folder matches the approved manifest
  And the cloud install, if any, is current
  When the local operator clicks Start
  Then no update dialog opens
  And the app starts
```

```gherkin
@local
Scenario: [APP-LIFE-075] A local operator who reinstalls a running app finds it stopped, and the next Start runs the new manifest
  # Intent: confirmed
  Given "dice" runs on this computer
  When the local operator reinstalls "dice"
  Then the card reads Stopped
  And the next Start runs "dice" with the reinstalled manifest and credentials
```

```gherkin
@local
Scenario: [APP-LIFE-076] An app developer whose app updates keeps its credentials, port and rows, and gets the newly declared tables and indexes
  # Intent: confirmed
  Given the app developer's app "dice" is installed on this computer, holds rows, and has run on a port
  And its new manifest declares one more table and one more index
  When the app developer updates "dice" from Admin and starts it
  Then "dice" signs its requests with the credentials it had before
  And "dice" runs on the same port and finds all of its rows
  And "dice" can write to the new table, and its queries can use the new index
```

```gherkin
@local
Scenario: [APP-LIFE-077] An app developer whose update asks for less file access finds the app's access narrowed at once
  # Intent: confirmed
  Given the app developer's app "dice" reads photos and documents
  And its new manifest asks only for photos
  When the app developer updates "dice" from Admin
  Then "dice" can no longer read documents
  And "dice" still reads photos
```

```gherkin
@local @cloud
Scenario Outline: [APP-LIFE-750] An app developer whose update adds an optional field keeps every entry and can use the field at once
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/local-install.test.ts › "reapplying an install upgrades it > [APP-LIFE-750] adds a new optional field and an index over it, and keeps every row"
  # Test: packages/admin-installer/__tests__/integration/cloud-later-fields.test.ts › "an update with a new optional field > [APP-LIFE-750] adds the field and an index over it to personal and shared tables, and keeps every row"
  Given the todo app is installed <place> and holds tasks
  And its new version adds an optional due date to the tasks, and an index over "done" and the due date
  When the app developer updates the todo app there
  Then every task is still there, with an empty due date
  And the todo app can save a task with a due date and list the open tasks by due date

  Examples:
    | place            |
    | on this computer |
    | in the cloud     |
```

```gherkin
@local @cloud
Scenario Outline: [APP-LIFE-751] An app developer whose update changes a field that exists is told so before anything changes
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/local-install.test.ts › "reapplying an install upgrades it > an update that a table cannot follow > stops before it changes anything: %s"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "install > [APP-LIFE-751] changes nothing when a stored table cannot follow the app's new version"
  # Test: packages/admin-installer/__tests__/integration/cloud-later-fields.test.ts › "the tables that an install compares with the new version > [APP-LIFE-751] come from the registry, or from the record of kept data"
  # Test: packages/cli/__tests__/update-refusal.test.ts › "an update that the app's tables cannot follow > [APP-LIFE-751] stops before the pull %s, and names the field"
  # Test: apps/admin-web/__tests__/app-update.test.tsx › "Start when both installs are behind > [APP-LIFE-751] names a field whose type the update changes, in place of the update button"
  # Test: packages/admin-manifest/__tests__/table-changes.test.ts › "what a table can follow > [APP-LIFE-751] names a field with another type, and a table with another key"
  Given the todo app is installed, and its tasks have a title of type text and the key "id"
  And the new version declares <change>
  When the app developer updates the todo app
  Then the update is refused with an error that names the table "tasks" and <named>
  And the todo app still runs its old version with all of its tasks

  Examples:
    | change                            | named   |
    | the title as a number             | "title" |
    | the title as the key of the tasks | the key |
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-752] An app developer who goes back to the version without a field finds the field's values again after the next update
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/integration/cloud-later-fields.test.ts › "an update with a new optional field > [APP-LIFE-752] keeps the column and its values over a step back"
  # Test: packages/admin-installer/__tests__/local-install.test.ts › "reapplying an install upgrades it > an update that a table cannot follow > [APP-LIFE-752] keeps a field that a step back leaves out, and its values"
  Given the todo app has due dates, and the task "Call Alex" is due on Friday
  When the app developer installs the older version of the todo app, which has no due dates
  Then the older version shows "Call Alex"
  When the app developer updates to the version with due dates again
  Then "Call Alex" is due on Friday
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-755] An app developer whose update leaves out a field is told to keep it before anything changes
  # Intent: confirmed
  # Suboptimal: The developer must keep a line for a field that the app no longer uses. An update that goes through and still brings every task to a new computer would be better.
  # Test: packages/admin-manifest/__tests__/table-changes.test.ts › "what a table can follow > [APP-LIFE-755] refuses a later version without a field, and takes a step back"
  # Test: packages/admin-installer/__tests__/local-install.test.ts › "reapplying an install upgrades it > an update that a table cannot follow > [APP-LIFE-755] stops before a later version without a field, and changes nothing"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "install > [APP-LIFE-755] refuses a later version without a field, and takes a step back without it"
  # Test: packages/cli/__tests__/update-refusal.test.ts › "an update that the app's tables cannot follow > [APP-LIFE-755] stops before a later version without a field, and takes a step back without it"
  # Test: apps/admin-web/__tests__/app-update.test.tsx › "Start when both installs are behind > [APP-LIFE-755] names a field that the update leaves out, in place of the update button"
  # Note: APP-LIFE-752 states the way back to an older version, and APP-LIFE-757 the reason for the refusal.
  Given the todo app is installed, and some of its tasks have a color
  And the new version has a higher version number and does not declare the color
  When the app developer updates the todo app
  Then the update is refused with an error that names the color and says to keep the field in the manifest
  And the todo app still runs its old version with all of its tasks
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-757] An app developer who keeps an unused field in the manifest finds every task on a new computer
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/app-later-fields-histories.test.ts › "two computers and the cloud > [APP-LIFE-757] brings every task to a new computer while the app keeps its unused field"
  Given the todo app no longer shows due dates, and its manifest still declares the field
  And the cloud holds one task with a due date and one without
  When the app developer installs the todo app on a new computer and syncs
  Then the new computer shows both tasks
```

```gherkin
@local @cloud
Scenario Outline: [APP-LIFE-756] A local operator who updates every app gets the others when one app cannot follow its new version
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-refusal.test.ts › "an update that the app's tables cannot follow > [APP-LIFE-756] leaves out only the app that cannot follow, and ends with status 1"
  Given the todo app's new version changes the type of a field that exists
  And the notes app has a new version in <folder>
  When the local operator runs "starkeep update --apps"
  Then the output names the todo app and the field
  And the notes app <notes>
  And the todo app still runs its old version with all of its tasks
  And the command ends with exit code 1

  Examples:
    | folder                    | notes                |
    | a repository of its own   | runs its new version |
    | the todo app's repository | runs its old version |
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-753] An app developer whose update adds a required field is told to make it optional before anything changes
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/local-install.test.ts › "reapplying an install upgrades it > an update that a table cannot follow > stops before it changes anything: %s"
  # Test: packages/admin-manifest/__tests__/table-changes.test.ts › "what a table can follow > [APP-LIFE-753] refuses a new required field, and says to make it optional"
  Given the todo app is installed and holds tasks
  And the new version adds the required field "priority" to the tasks
  When the app developer updates the todo app
  Then the update is refused with an error that names "priority" and says to make the field optional
  And the todo app still runs its old version with all of its tasks
```

```gherkin
@local @cloud
Scenario Outline: [APP-LIFE-754] An app developer who reinstalls a newer version over kept data finds the old entries and the new field
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/local-uninstall.test.ts › "installLocal over kept data > [APP-LIFE-754] adds a new optional field to the kept table, and keeps its rows"
  # Test: packages/admin-installer/__tests__/integration/cloud-later-fields.test.ts › "an update with a new optional field > [APP-LIFE-754] reaches tables that an uninstall kept, and the kept record names the later fields"
  Given the todo app was uninstalled <place>, and its tasks were kept
  When the app developer installs the version with due dates there
  Then every kept task is there, with an empty due date
  And the todo app can save a due date on a kept task

  Examples:
    | place            |
    | on this computer |
    | in the cloud     |
```

### Updating the cloud and this computer together

```gherkin
@local @cloud
Scenario: [APP-LIFE-079] A local operator whose app is behind in both places finds the local app reinstalled and started after the cloud deploy
  # Intent: confirmed
  Given "dice" is installed on this computer and in the cloud
  And its folder's manifest changed since both installs
  When the local operator clicks Start dice
  Then the update dialog checks "Update Dice on this computer"
  When the local operator clicks Update & Start
  Then after the cloud deploy succeeds, the card reads Running on this computer
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-209] A cloud operator whose app is behind in both places deploys the cloud first from the update dialog
  # Intent: confirmed
  # Note: APP-LIFE-079 states the local reinstall that follows the cloud deploy.
  Given "dice" is installed on this computer and in the cloud
  And its folder's manifest changed since both installs
  When the cloud operator clicks Start dice
  Then the update dialog checks "Update Dice in the cloud"
  And the dialog says "The cloud update runs first and takes a few minutes."
  When the cloud operator clicks Update & Start
  Then the install panel streams the cloud deploy
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-080] A local operator who unchecks the cloud update sees a version-skew warning and updates only this computer
  # Intent: confirmed
  # Note: The effects of version skew on sync belong to sync.md.
  Given the update dialog for "dice" checks both installs
  When the local operator unchecks "Update Dice in the cloud"
  Then the dialog says "Running different app versions might affect syncing behavior."
  When the local operator clicks Update & Start
  Then no cloud deploy starts
  And "dice" runs on this computer with the changed manifest
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-081] A local operator whose cloud deploy fails finds the update stopped before the local reinstall
  # Intent: confirmed
  Given the update dialog for "dice" checks both installs
  And the cloud deploy will fail
  When the local operator clicks Update & Start
  Then the install panel shows Failed
  And "dice" stays stopped on this computer with its old manifest
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-082] A cloud operator whose cloud install alone is behind updates it from Start
  # Intent: confirmed
  Given "dice" on this computer matches its folder
  And the cloud install of "dice" is behind its folder
  When the cloud operator clicks Start dice
  Then the update dialog offers only "Update Dice in the cloud", checked
  When the cloud operator clicks Update & Start
  Then the cloud deploy runs
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-210] A local operator whose cloud install alone is behind finds the app started on this computer after the cloud update
  # Intent: confirmed
  Given "dice" on this computer matches its folder
  And the cloud install of "dice" is behind its folder
  When the local operator clicks Start dice and then Update & Start
  Then the cloud deploy runs first, and then "dice" starts on this computer
```

```gherkin
@cloud @mobile
Scenario: [APP-LIFE-083] A cloud operator finds a cloud web app behind on changed code alone, but never a mobile-only registration
  # Intent: confirmed
  Given the manifest in an app's folder matches the cloud install
  And the app's code in the folder changed since the cloud deploy
  When the cloud operator clicks Start on the app
  Then the update dialog offers the cloud web app's update when the cloud runs the web app
  And the app starts at once, with no dialog, when the cloud holds only a mobile registration
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-084] A local operator without a cloud sign-in sees the cloud choice disabled, with the reason and a warning
  # Intent: confirmed
  Given "dice" is installed in the cloud, and its folder changed
  And no account with cloud operator rights is signed in to the cloud in Admin
  When the local operator clicks Start dice
  Then the cloud choice in the update dialog is disabled
  And the dialog says "Sign in to the cloud to update it."
  And the dialog says "Running different app versions might affect syncing behavior."
```

```gherkin
@local
Scenario Outline: [APP-LIFE-085] A local operator who starts a changed local-only app sees only the local update while the cloud registry is unread
  # Intent: confirmed
  Given "dice" targets only this computer, and its folder changed
  And the cloud registry is <state>
  When the local operator clicks Start dice
  Then the update dialog offers only "Update Dice on this computer", checked
  And the dialog shows no cloud choice and no version-skew warning

  Examples:
    | state                                                             |
    | unread because no account with cloud operator rights is signed in |
    | still loading                                                     |
    | failing to load                                                   |
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-086] A local operator who redeploys finds a local app that ran before running again, and a stopped app still stopped
  # Intent: confirmed
  Given "dice" is behind on this computer and in the cloud
  When the local operator clicks Redeploy on the cloud tile and approves both updates
  Then "dice" runs again on this computer if it ran before the update
  And "dice" stays stopped on this computer if it was stopped before
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-087] A cloud operator who redeploys with only the local install behind is offered the cloud redeploy, checked, and it runs first
  # Intent: confirmed
  Given the cloud install of "dice" matches its folder
  And the local install of "dice" is behind
  When the cloud operator clicks Redeploy on the cloud tile
  Then the update dialog offers "Redeploy Dice in the cloud", checked
  And leaving the cloud redeploy unchecked shows no version-skew warning
  When the cloud operator approves both
  Then the cloud redeploy runs before the local update
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-211] A local operator who redeploys with only the local install behind finds the local update offered, and it runs after the cloud redeploy
  # Intent: confirmed
  # Note: Unchecking the local install redeploys the cloud alone (`app-update.test.tsx` › "redeploys the cloud alone when the operator unchecks the local install"). For a mobile-only cloud install, the choice reads "Re-register Dice Mobile".
  Given the cloud install of "dice" matches its folder
  And the local install of "dice" is behind
  When the local operator clicks Redeploy on the cloud tile
  Then the update dialog offers "Update Dice on this computer"
  When the local operator approves both installs
  Then the local update runs after the cloud redeploy
```

```gherkin
@cloud
Scenario: [APP-LIFE-088] A cloud operator who unchecks every install in the Redeploy dialog finds Update disabled
  # Intent: confirmed
  Given the update dialog is open from Redeploy
  When the cloud operator unchecks every install
  Then the Update button is disabled
```

```gherkin
@cloud
Scenario: [APP-LIFE-089] A cloud operator sees a pending cloud update only when the deployed manifest or code differs from the folder
  # Intent: confirmed
  # Review: apps/admin-web/__tests__/cloud-apps-list.test.ts › "whether a row is behind its app's folder" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: apps/admin-web/__tests__/cloud-apps-list.test.ts › "whether a row is behind its app's folder > is current when the folder holds the deployed manifest and code, whatever the key order"
  # Test: apps/admin-web/__tests__/cloud-apps-list.test.ts › "whether a row is behind its app's folder > is behind when the folder holds another manifest"
  # Test: apps/admin-web/__tests__/cloud-apps-list.test.ts › "whether a row is behind its app's folder > with handlers whose platform variables the install filled > is current, since the filled values are the deployment's own"
  # Test: apps/admin-web/__tests__/cloud-apps-list.test.ts › "whether a row is behind its app's folder > with handlers whose platform variables the install filled > is behind when the deployment's value changed since the deploy, such as a new public address"
  # Test: apps/admin-web/__tests__/cloud-apps-list.test.ts › "whether a row is behind its app's folder > with handlers whose platform variables the install filled > is behind when the folder sets a platform variable itself"
  # Test: apps/admin-web/__tests__/cloud-apps-list.test.ts › "whether a row is behind its app's folder > with handlers whose platform variables the install filled > is behind when another variable changed"
  # Test: apps/admin-web/__tests__/cloud-apps-list.test.ts › "whether a row is behind its app's folder > is behind when the row predates the recorded manifest, since a redeploy records one"
  # Test: apps/admin-web/__tests__/cloud-apps-list.test.ts › "whether a row is behind its app's folder > has code behind when the folder holds other code"
  # Test: apps/admin-web/__tests__/cloud-apps-list.test.ts › "whether a row is behind its app's folder > has code behind when the row predates the recorded fingerprint"
  # Test: apps/admin-web/__tests__/cloud-apps-list.test.ts › "whether a row is behind its app's folder > never has code behind without a web app, whose code the cloud does not run"
  # Test: apps/admin-web/__tests__/cloud-apps-list.test.ts › "whether a row is behind its app's folder > cannot tell the code for a folder without a fingerprint"
  # Test: apps/admin-web/__tests__/cloud-apps-list.test.ts › "whether a row is behind its app's folder > cannot tell anything when no folder holds a valid manifest for the app"
  # Test: apps/admin-web/__tests__/cloud-apps-list.test.ts › "whether a row is behind its app's folder > reads a dirty folder as current after its deploy, and after the commit that follows"
  # Coverage: partial. The tests check the comparison, and no test opens the dashboard's cloud tile.
  Given "dice" is installed in the cloud
  When the cloud operator opens the dashboard
  Then the cloud tile shows no pending update when the folder holds the deployed manifest in another key order
  And the cloud tile shows no pending update when the folder's uncommitted changes are the ones deployed, or were committed after the deploy
  And the cloud tile shows no pending update right after a web app's own deploy, although the deploy filled in platform values that the folder's manifest leaves empty
  And the cloud tile shows a pending update when a platform value the deploy filled in has changed since, such as the public address after a custom domain
  And the cloud tile shows a pending update when the folder holds another manifest
  And the cloud tile shows a pending update when the cloud install predates the recorded manifest
```

```gherkin
@cloud @mobile
Scenario: [APP-LIFE-090] A cloud operator is asked for consent again on a redeploy or a second surface only when the folder's manifest asks for more access
  # Intent: confirmed
  Given "dice" is installed in the cloud
  When the cloud operator redeploys "dice", or registers its second surface
  Then no consent dialog opens when the folder's manifest asks for the same access as the deployed one
  And the consent dialog opens when the folder's manifest asks for more access, or when the cloud install predates the recorded manifest
```

### Shared tables in an update

```gherkin
@cloud
Scenario Outline: [APP-LIFE-640] A cloud operator cannot install an update that changes whether a table is personal, for all users or in groups
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/cloud-app-tables.test.ts › "an install with tables that all users of the app keep together (STA-463) > refuses to turn a stored table from personal to shared, or back (APP-LIFE-640)"
  # Test: packages/admin-installer/__tests__/integration/cloud-app-data.test.ts › "the tables that all users of an app keep together (STA-463) > never take over a personal table, whatever the versions in between declared (APP-LIFE-640)"
  # Test: packages/admin-installer/__tests__/cloud-app-tables.test.ts › "an install with tables that all users of the app keep together (STA-463) > refuses to turn %s into any other kind (APP-LIFE-640)"
  # Test: packages/admin-installer/__tests__/integration/cloud-app-data.test.ts › "the tables that all users of an app keep together (STA-463) > with groups (STA-625) > never become a table of all users, whatever the versions in between declared (APP-LIFE-640)"
  # Note: The refusal also covers a table that a version in between no longer declared, and the kept data of an uninstalled app. The app developer gives the new table a new name.
  Given the cloud holds an app's table "notes" as <before>
  When the cloud operator installs a version that declares "notes" as <after>
  Then the install is refused before its first change, with an error that names "notes"
  And every member finds the app and its data as before

  Examples:
    | before                             | after                              |
    | a personal table                   | a shared table of all users        |
    | a shared table of all users        | a personal table                   |
    | a personal table                   | a shared table with groups         |
    | a shared table with groups         | a personal table                   |
    | a shared table of all users        | a shared table with groups         |
    | a shared table with groups         | a shared table of all users        |
```

```gherkin
@cloud
Scenario: [APP-LIFE-641] A cloud operator approves an update that changes a shared table's rule, and stored entries follow the new rule
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/consent-text.test.ts › "the consent to app shared data > asks again for another table or another rule, and not for another order (APP-LIFE-641)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-data-routes.test.ts › "a table with the rule "author" > follows a changed rule, and keeps entries and authors (APP-LIFE-641)"
  Given two members added entries to an app's shared table with the rule "everyone"
  When the cloud operator installs a version that gives the table the rule "author"
  Then the consent shows the new rule and asks for approval
  And after the install, each member changes only the entries that the member added
  And no entry is lost, and each entry names the same author as before
```

```gherkin
@cloud
Scenario: [APP-LIFE-781] A cloud operator approves an update that adds shared files to an app
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/consent-text.test.ts › "the consent to app shared data > asks again for an update that adds or drops shared files (APP-LIFE-781)"
  Given a cloud operator installed an app that keeps shared entries and no shared files
  When the cloud operator installs an update whose manifest declares shared files
  Then the cloud operator sees the consent with the line of APP-LIFE-780 before anything changes
  And after the approval every shared entry is still there
```

```gherkin
@cloud
Scenario: [APP-LIFE-784] A cloud operator who goes back to a version without shared files gets the files back with the next version that has them
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/integration/cloud-app-data.test.ts › "the tables that all users of an app keep together (STA-463) > with files > stay out of reach without the entry, and come back with it (APP-LIFE-784)"
  Given the users of an app added shared files
  When the cloud operator installs a version whose manifest declares no shared files
  Then no user of the app opens a shared file
  When the cloud operator installs the version with shared files again
  Then every user of the app opens the same files as before
```

```gherkin
@cloud @local
Scenario: [APP-LIFE-1003] A member's computer deletes its copy of a shared table after an update takes the table's mark away
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-data-routes.test.ts › "the copy on a signed-in computer > loses a table whose mark an update took away (APP-LIFE-1003)"
  # Note: A change that still waited on the computer goes with the copy.
  Given a member's computer holds the shared entries of "todos", which the app's manifest marks for computers
  And a cloud operator installed an update whose manifest no longer marks "todos"
  When the computer reaches the cloud
  Then the app on the computer shows no todo and says that the todos need the app in the cloud
  And every todo that had reached the cloud is still there
```

```gherkin
@cloud
Scenario: [APP-LIFE-1257] A member's browser deletes its copy of a shared table after an update takes the table's mark away
  # Intent: confirmed
  # Note: APP-LIFE-1003 states the same for a computer.
  Given a member's browser holds the offline copy of an app's shared tables "tasks" and "labels"
  And a cloud operator updated the app to a version whose manifest marks "tasks" alone
  When the member opens the app with a connection
  Then the browser holds no entry of "labels", and the app still shows the tasks without a connection
  And the app reads "labels" from the cloud while the browser has a connection
```

### The upgrade script

```gherkin
@local
Scenario: [APP-LIFE-091] A local operator who runs upgrade-app.sh --diff sees what is stale, and nothing changes
  # Intent: confirmed
  Given the local data server runs and several apps are installed
  When the local operator runs "scripts/upgrade-app.sh --diff dice", or "--diff" with no app
  Then the output lists, for each named app or every installed app, each manifest field whose stored value differs from the folder, with "was" and "now"
  And an app with no difference reads "identical"
  And the apps keep their installed manifests
```

```gherkin
@local
Scenario: [APP-LIFE-092] A local operator who runs upgrade-app.sh reapplies an installed app's manifest and sees what moved
  # Intent: confirmed
  # Note: An app whose manifest did not change reads "already current". An app that is not installed is refused with "install it from admin-web first".
  Given "dice" is installed and its folder's manifest changed
  When the local operator runs "scripts/upgrade-app.sh dice"
  Then the output names each field that moved
  And "dice" runs with the folder's manifest after its next start, with its rows and credentials intact
  And the output says that a column type crossing a storage class was not applied
```

```gherkin
@local
Scenario: [APP-LIFE-093] A local operator cannot run upgrade-app.sh while the local data server does not answer
  # Intent: confirmed
  Given the local data server is not running
  When the local operator runs "scripts/upgrade-app.sh dice"
  Then the command says the local data server is not answering and to start it first
  And the command exits with an error
```

```gherkin
@local
Scenario: [APP-LIFE-094] A local operator cannot upgrade an app that two folders hold when Starkeep never recorded its install folder
  # Intent: confirmed
  # Note: A pinned app whose folder now holds another app's id is refused the same way.
  Given "dice" was installed before Starkeep recorded each install's folder
  And two registered folders each hold an app with the id "dice"
  When the local operator runs "scripts/upgrade-app.sh dice"
  Then the command says that two folders hold "dice" and names both
  And the command exits with an error and changes no app
```

### Updating from the terminal

`starkeep update` gets new code with `git pull --ff-only` and applies it. The local operator names what to update: one or more apps, `--apps` for every installed app, `--platform` for the platform (LDS-122), or `--all` for both. The update applies an app's new code in the cloud first, then on this computer. `--local` or `--cloud` limits the update to one place. `--to <commit>` moves the repository to the named commit instead of to its upstream, which also returns an app or the platform to an older version. The rules keep the local operator's own work in an app's repository safe.

```gherkin
@local
Scenario: [APP-LIFE-277] A local operator who runs update without naming what to update is shown the choices, and nothing changes
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "update > asks for usage, and changes nothing, when the update names nothing (APP-LIFE-277)"
  When the local operator runs "starkeep update"
  Then the output says "Name what to update:" and lists app names, "--apps", "--platform", "--all", and "--bootstrap", each with what it updates
  And no repository moves, and no app or service restarts
  And the command exits with the bad-usage status
```

```gherkin
@local
Scenario: [APP-LIFE-235] A local operator who updates from the terminal pulls each installed app's repository and applies the new code
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "update > pulls, applies, and restarts a running app on the new code (APP-LIFE-235, APP-LIFE-241)"
  # Note: "--apps" updates every installed app the same way. "--all" starts with the platform, then updates every installed app (LDS-127).
  Given "dice" is installed on this computer from a git repository whose branch is behind its upstream
  When the local operator runs "starkeep update dice"
  Then the output says "Fetching <repository>…" and then "Pulled <repository>: <old commit> → <new commit>."
  And the output says "To return, run `starkeep update dice --to <old commit>`."
  And the output ends with "Updated dice."
  And "dice" then runs the new code on this computer
```

```gherkin
@local
Scenario: [APP-LIFE-236] A local operator whose apps are current is told each is up to date
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "update > says each repository and app is up to date, and restarts nothing (APP-LIFE-236)"
  Given "dice" and "notes" are installed, each repository matches its upstream, and each manifest matches its install
  When the local operator runs "starkeep update dice notes"
  Then the output says "<repository> is up to date with <upstream>." for each repository
  And the output says "<app> is up to date." for each app
  And no app restarts
```

```gherkin
@local
Scenario: [APP-LIFE-237] A local operator whose app repository holds uncommitted changes keeps them, and no repository changes
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "update > keeps a repository with uncommitted changes, and moves no repository (APP-LIFE-237)"
  # Note: Untracked files do not refuse the update. Git itself refuses a pull that would overwrite one.
  Given "dice" and "notes" are installed from two repositories, and the "notes" repository holds uncommitted changes to tracked files
  When the local operator runs "starkeep update --apps"
  Then the output says "<notes repository> has uncommitted changes to tracked files:", lists the files, and says "Commit or stash them, then run the update again."
  And the local operator finds both repositories at the commits they held before
  And the command exits with status 1
```

```gherkin
@local
Scenario: [APP-LIFE-238] A local operator whose branch has diverged from its upstream is told to rebase or merge by hand
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "update > refuses a branch that diverged from its upstream (APP-LIFE-238)"
  Given the "dice" repository holds a local commit, and its upstream holds a new commit
  When the local operator runs "starkeep update dice"
  Then the output says "<repository> has diverged from <upstream>: 1 local commit(s) and 1 new upstream commit(s). Rebase or merge by hand, then run the update again."
  And the local operator finds the local commit still on the branch, with no merge commit
```

```gherkin
@local @cloud
Scenario Outline: [APP-LIFE-1044] A local operator whose app cannot update is told before the platform or the cloud changes, with the command that updates the platform alone
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-checks-first.test.ts › "an update of the platform and the apps > with an app that cannot update > stops before the cloud changes, and names the update of the platform alone (APP-LIFE-1044)"
  # Test: packages/cli/__tests__/update-checks-first.test.ts › "an update of the platform and the apps > with an app that cannot update > stops before the platform's pull when the data server answers (APP-LIFE-1044)"
  # Note: The suggested command keeps "--bootstrap", "--local", "--cloud" and "--force" when the person named them. A stopped data server starts only on the new code, so the check then follows the platform's pull and still comes before the cloud changes. A name that only the cloud can know passes this check while no admin session is open.
  Given <problem>
  And the data server runs
  When the local operator runs "<command>"
  Then the output says "<message>"
  And the output says "To update only the platform, run `starkeep update --platform`."
  And the platform checkout, the bootstrap stack, the cloud data server and every app stay as they were
  And the command exits with status 1

  Examples:
    | problem                                                       | command                           | message                                                    |
    | the "notes" repository holds uncommitted changes              | starkeep update --all             | <repository> has uncommitted changes to tracked files:     |
    | the "notes" repository has diverged from its upstream         | starkeep update --platform notes  | <repository> has diverged from <upstream>                  |
    | no app "ghost" is installed on this computer or in the cloud  | starkeep update --platform ghost  | ghost is not installed here or in the cloud.               |
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-1049] A local operator whose app repository cannot be fetched is warned early, and the update tries again at the apps
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-checks-first.test.ts › "an update of the platform and the apps > with an app that cannot update > warns about a repository that it cannot fetch, and goes on (APP-LIFE-1049)"
  # Test: packages/cli/__tests__/update-checks-first.test.ts › "an update of the platform and the apps > with an app that cannot update > and a move with --to beside --bootstrap > warns about a repository that it cannot fetch, and tries again after the bootstrap stack"
  # Note: A failed fetch can pass, so it stops nothing early.
  Given the "notes" repository's remote does not answer
  When the local operator runs "starkeep update --all"
  Then the output warns with git's own message and "The update tries again when it reaches the apps." before the cloud changes
  And the platform updates
  And the update fetches the "notes" repository again when it reaches the apps
```

```gherkin
@local
Scenario: [APP-LIFE-239] A local operator whose app folder is outside git updates the app from the folder as it is
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "update > updates an app outside git from its folder as it is (APP-LIFE-239)"
  # Note: "starkeep install dice --local" applies a folder as it is, without a pull, whether or not the folder is in git.
  Given "dice" is installed from a folder outside any git repository
  And the folder's manifest changed since the install, and asks for no different access
  When the local operator runs "starkeep update dice"
  Then the output says "dice: <folder> is not in a git repository, so there is nothing to fetch."
  And the output says "Applied dice's new manifest." and "Updated dice."
```

```gherkin
@local
Scenario: [APP-LIFE-269] A local operator whose app repository has no upstream updates the app from the folder as it is
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "update > applies a repository with no upstream from the folder as it is (APP-LIFE-269)"
  Given "dice" is installed from a git repository whose branch tracks no upstream
  When the local operator runs "starkeep update dice"
  Then the output says "<repository>: the branch has no upstream, so there is nothing to fetch."
  And the command applies the folder as it is, as for a folder outside git
```

```gherkin
@local
Scenario: [APP-LIFE-270] A local operator whose installed app's folder lost its manifest or holds another app is told the update skipped it
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "update > skips an app whose folder lost its manifest, and updates the rest (APP-LIFE-270)"
  # Coverage: partial. A folder that holds another app has no test.
  Given "dice" is installed, and its folder now holds no manifest, or holds the manifest of the app "notes"
  When the local operator runs "starkeep update --apps"
  Then the output warns "dice: <folder> no longer holds a manifest. Skipped." or 'dice: <folder> now holds the app "notes". Skipped.'
  And "dice" keeps running the manifest the local operator approved
  And the other apps update as usual
```

```gherkin
@local
Scenario: [APP-LIFE-271] A local operator who names a built-in service in an update is told it updates with the platform
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "update > says a built-in service updates with the platform"
  When the local operator runs "starkeep update drive"
  Then the output says "drive is built in and updates with the platform."
  And the command exits with status 1
```

```gherkin
@local
Scenario: [APP-LIFE-272] A local operator who declines one app's new access keeps every app that shares its repository on the old version
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "update > keeps every app in a repository on the old version when one declines (APP-LIFE-272)"
  # Note: A pull moves the whole repository, so a declined app holds back every app beside it.
  Given "dice" and "notes" are installed from one repository, and its upstream gives "dice" a manifest that asks for different access
  When the local operator runs "starkeep update --apps" and answers no for "dice"
  Then the output says "Not updated: dice." and "Not updated: notes, which shares a repository with an app you declined."
  And the repository stays at the commit it held before
```

```gherkin
@local
Scenario: [APP-LIFE-240] A local operator is asked before an update pulls different access, and a no leaves the app as it was
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "update > asks before it pulls new access, and a no leaves the folder, the grant and the app (APP-LIFE-240)"
  # Note: "--yes" approves the new access without asking. A run with no terminal and no "--yes" stops with status 3 before any pull (CLI-024). The command reads the new manifest from the fetched upstream, so the question comes before any change. `starkeep update dice --to <older commit>` asks the same question when the older version asks for different access.
  Given the "dice" repository's upstream holds a manifest that asks for different access
  When the local operator runs "starkeep update dice" in a terminal
  Then the output says "dice's new version asks for different access:" with the new consent words
  And the command asks "Approve dice's new access and update? [y/N]" before it pulls
  When the local operator answers anything other than yes
  Then the output says "Not updated: dice."
  And the local operator finds the repository at the commit it held before, and "dice" running the manifest the local operator approved before
  And a later restart of "dice" still runs the old code
```

```gherkin
@local
Scenario: [APP-LIFE-241] A local operator whose app runs during an update finds it running again on the new code
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "update > pulls, applies, and restarts a running app on the new code (APP-LIFE-235, APP-LIFE-241)"
  Given "dice" runs on this computer, and its repository is behind its upstream
  When the local operator runs "starkeep update dice"
  Then the output says "Stopping dice…", then shows the approved dependency install, then says "Started dice on http://localhost:<port>."
  And "dice" runs the new code
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-242] A cloud operator returns an app to an older commit, here and in the cloud
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "update > returns an app to an older commit, asking again for its access, and a later update goes forward (APP-LIFE-242)"
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "update with a cloud install > returns an app to an older commit in the cloud without --force, naming the commits the guard may drop (APP-LIFE-242)"
  # Test: packages/admin-installer/__tests__/operations/deploy-guard.test.ts › "compareWithDeployed > passes a move back along the branch when the held commits carry the cloud's patches (APP-LIFE-242, CLOUD-SETUP-168)"
  # Test: packages/admin-installer/__tests__/operations/deploy-guard.test.ts › "compareWithDeployed > still refuses commits from elsewhere after a move, whatever the branch held (APP-LIFE-262)"
  # Test: packages/cli/__tests__/update-fetch.test.ts › "--to > moves back to an older commit, and the branch keeps its upstream (APP-LIFE-242)"
  # Note: Coverage before the migration: `packages/cli/__tests__/integration/cloud-commands.test.ts` › "returns an app to an older commit in the cloud without --force, naming the commits the guard may drop (APP-LIFE-242)" (integration, local, with a stand-in for the cloud run).
  # Note: The update moves the branch with `git reset --keep`, so the branch keeps its upstream. The named commit may also sit between the current commit and the upstream, which updates only part of the way. An older manifest that asks for different access gets the same question as an upgrade (APP-LIFE-258), and uncommitted changes refuse the move as they refuse a pull (APP-LIFE-237). The backward-deploy guard compares the cloud's commits with the commit before the move and with the upstream, so dropping this branch's own commits needs no "--force". A cloud install that runs commits from elsewhere still needs "--force" (APP-LIFE-262). An update that stops partway, because git refused a later repository's pull, names "starkeep update <app> --to <old commit>" for each repository it already pulled.
  Given "dice" is installed on this computer and in the cloud
  And an update pulled the "dice" repository from an older commit to a newer one, and deployed the newer one in both places
  When the cloud operator runs "starkeep update dice --to <older commit>"
  Then the output says "Moved <repository>: <newer commit> → <older commit>."
  And "dice" then runs the older commit's code in the cloud and on this computer
  And the cloud deploy goes through without "--force"
  And a later "starkeep update dice" pulls the repository forward to its upstream again
```

```gherkin
@local
Scenario: [APP-LIFE-243] A local operator who names a commit off the branch's line is refused, and nothing moves
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "update > refuses a commit off the branch's line, and moves nothing (APP-LIFE-243)"
  # Test: packages/cli/__tests__/update-fetch.test.ts › "--to > refuses a commit on neither the branch nor its upstream, and moves nothing (APP-LIFE-243)"
  # Note: A commit on another branch would move this branch to code that its upstream lacks, so the update refuses instead.
  Given the "dice" repository's branch and its upstream both lack the commit <commit>
  When the local operator runs "starkeep update dice --to <commit>"
  Then the output says "<commit> is not on <branch> or its upstream. Check out the branch that holds it, then run the update again."
  And the local operator finds the repository at the commit it held before
  And the command exits with status 1
```

```gherkin
@local
Scenario: [APP-LIFE-280] A local operator whose move back would drop commits no remote holds is refused, unless they pass --drop-unpushed
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-fetch.test.ts › "--to > refuses a move that drops commits no remote holds, and --drop-unpushed moves anyway (APP-LIFE-280)"
  # Test: packages/cli/__tests__/update-checks-first.test.ts › "an update of the platform and the apps > with an app that cannot update > and a move with --to beside --bootstrap > moves an app whose branch has diverged, which refuses only a pull"
  # Test: packages/cli/__tests__/update-checks-first.test.ts › "an update of the platform and the apps > with an app that cannot update > and a move with --to beside --bootstrap > stops before the bootstrap stack changes when the move would drop commits"
  # Note: The same rule applies to "starkeep update --platform --to <commit>". A commit that a remote holds stays recoverable from that remote, so only commits no remote holds count.
  Given the "dice" repository's branch holds commits after <commit> that no remote holds
  When the local operator runs "starkeep update dice --to <commit>"
  Then the output says "<repository> holds <count> commit(s) after <commit> that no remote holds:", lists each commit's short id and subject, and says "Push them first, or pass --drop-unpushed to move anyway."
  And the local operator finds the repository at the commit it held before
  And the command exits with status 1
  When the local operator runs "starkeep update dice --to <commit> --drop-unpushed"
  Then the repository moves to <commit>
  And the output says "Dropped <count> commit(s) that no remote holds from <branch>. `git reflog` still lists them."
```

```gherkin
@local
Scenario: [APP-LIFE-279] A local operator who names a commit for more than one repository is told --to takes one repository
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "update > refuses --to across more than one repository, and moves nothing (APP-LIFE-279)"
  When the local operator runs "starkeep update --apps --to <commit>", "starkeep update --all --to <commit>", or names apps from two repositories with "--to"
  Then the output says "--to names a commit in one repository. Name --platform, or apps that share one repository."
  And no repository moves
  And the command exits with the bad-usage status
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-256] A cloud operator whose app runs in both places updates the cloud first, then this computer
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "update with a cloud install > updates the cloud first, then this computer (APP-LIFE-256)"
  # Note: Coverage before the migration: `packages/cli/__tests__/integration/cloud-commands.test.ts` › "updates the cloud first, then this computer (APP-LIFE-256)" (integration, local, with a stand-in for the cloud run).
  # Note: A member's device that runs a newer version than the cloud can stall its uploads until the cloud catches up, so the cloud goes first.
  Given "dice" is installed on this computer and in the cloud, and its repository is behind its upstream
  When the cloud operator runs "starkeep update dice"
  Then the output says "Updating dice in the cloud (<surfaces>)…" and shows the cloud deploy
  And only after the cloud deploy ends does the output show this computer's update, ending with "Updated dice."
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-278] A local operator whose local-only update leaves an app's cloud install behind is told how to update the cloud
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "update with a cloud install > warns after a local-only update that the cloud runs older code, through an open session only (APP-LIFE-278)"
  # Note: Coverage before the migration: `packages/cli/__tests__/integration/cloud-commands.test.ts` › "warns after a local-only update that the cloud runs older code, through an open session only (APP-LIFE-278)" (integration, local, with a stand-in for the cloud read).
  # Note: A local operator can pass "--local" in the belief that the cloud already runs the new code. The warning catches that mistake. The warning reads the cloud only through a session that is already open, so a local-only update never signs in.
  Given "dice" is installed on this computer and in the cloud, and its repository is behind its upstream
  And the local operator holds an open admin session on this computer
  When the local operator runs "starkeep update dice --local"
  Then the output ends with "Updated dice."
  And the output warns "dice runs older code in the cloud. Until the cloud catches up, this computer's uploads for dice can stall. Run `starkeep update dice --cloud`."
  And without an admin session, the update neither warns nor opens a sign-in page
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-281] A local operator whose local-only return leaves an app's cloud install on other code is told how to return the cloud too
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "update with a cloud install > warns after a local-only return that the cloud runs other code, and names the cloud's own return (APP-LIFE-281)"
  # Note: Coverage before the migration: `packages/cli/__tests__/integration/cloud-commands.test.ts` › "warns after a local-only return that the cloud runs other code, and names the cloud's own return (APP-LIFE-281)" (integration, local, with a stand-in for the cloud read).
  # Note: After a return, the cloud may run newer code than this computer, which re-sends rows without stopping uploads (findings-app-table-version-skew-2026-11-13). The warning of APP-LIFE-278 would name the wrong risk, and its `starkeep update dice --cloud` would pull the folder forward again.
  Given "dice" is installed on this computer and in the cloud, and both run the newest commit
  And the local operator holds an open admin session on this computer
  When the local operator runs "starkeep update dice --local --to <older commit>"
  Then the folder holds the older commit
  And the output warns "dice runs other code in the cloud than this folder now holds. To move the cloud there too, run `starkeep update dice --cloud --to <older commit>`."
  And the cloud keeps running what it ran
```

```gherkin
@cloud
Scenario: [APP-LIFE-257] A cloud operator whose cloud install already runs the folder's code is spared a redeploy
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "update with a cloud install > spares a cloud install that already runs the folder (APP-LIFE-257)"
  # Note: Coverage before the migration: `packages/cli/__tests__/integration/cloud-commands.test.ts` › "spares a cloud install that already runs the folder (APP-LIFE-257)" (integration, local, with a stand-in for the cloud run).
  Given the "dice" repository matches its upstream, and the cloud's install of "dice" holds the folder's manifest and web code
  When the cloud operator runs "starkeep update dice --cloud"
  Then the output says "dice: the cloud already runs this folder."
  And no cloud deploy starts
```

```gherkin
@cloud
Scenario: [APP-LIFE-282] A cloud operator redeploys a cloud app that already runs the folder's code
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "update --redeploy-apps > redeploys a cloud install that already runs the folder (APP-LIFE-282)"
  # Note: Coverage before the migration: `packages/cli/__tests__/integration/cloud-commands.test.ts` › "redeploys a cloud install that already runs the folder (APP-LIFE-282)" (integration, local, with a stand-in for the cloud run). The cloud run's own tests and tier 3 cover the pages loading after a cloud app deploy.
  # Note: A platform change can require every cloud app to redeploy, such as the move of each web app's `/_immutable/` and `/_static/` files to the app assets bucket. The flag is the way to redeploy apps whose code did not change.
  Given the "dice" repository matches its upstream, and the cloud's install of "dice" holds the folder's manifest and web code
  When the cloud operator runs "starkeep update dice --cloud --redeploy-apps"
  Then the output says "Updating dice in the cloud (web)…"
  And the output never says "dice: the cloud already runs this folder."
  And dice's pages load in the cloud afterwards
```

```gherkin
@local
Scenario: [APP-LIFE-283] A local operator restarts a running app that already runs the folder's code
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "update --redeploy-apps > restarts a running app whose folder did not change (APP-LIFE-283)"
  Given "dice" runs on this computer, and its folder matches its upstream
  When the local operator runs "starkeep update dice --local --redeploy-apps"
  Then the output says dice stopped and started again
  And "dice" runs on this computer afterwards
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-284] A cloud operator who updates everything with --redeploy-apps deploys each app once, after the platform
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "update --redeploy-apps > deploys each app once, after the platform, and restarts both here (APP-LIFE-284)"
  # Note: Coverage before the migration: `packages/cli/__tests__/integration/cloud-commands.test.ts` › "deploys each app once, after the platform, and restarts both here (APP-LIFE-284)" (integration, local, with stand-ins for the cloud run and the platform's steps). The test's second app is "todo".
  Given "dice" and "notes" run in the cloud and on this computer
  And the upstream of dice's repository holds a newer commit, and notes' folder matches its upstream
  When the cloud operator runs "starkeep update --all --redeploy-apps"
  Then the cloud data server and Drive update before any app
  And dice deploys to the cloud once, on the newer commit
  And notes deploys to the cloud once, on the code it already ran
  And both apps restart on this computer
```

```gherkin
@local
Scenario: [APP-LIFE-285] A local operator who redeploys apps never adds a place an app lacks
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "update --redeploy-apps > never installs an app in a place it lacks (APP-LIFE-285)"
  # Note: Coverage before the migration: The test's app is "todo".
  Given "dice" is installed on this computer only
  When the local operator runs "starkeep update dice --redeploy-apps"
  Then dice restarts on this computer if it ran
  And nothing installs dice in the cloud
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-258] A cloud operator who declines an update's new access leaves the folder and both places on the old version
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "update with a cloud install > asks before the pull when the cloud gets new access, and a no leaves both places and the folder (APP-LIFE-258)"
  # Note: Coverage before the migration: `packages/cli/__tests__/integration/cloud-commands.test.ts` › "asks before the pull when the cloud gets new access, and a no leaves both places and the folder (APP-LIFE-258)" (integration, local, with a stand-in for the cloud run).
  Given "dice" is installed on this computer and in the cloud
  And the upstream of its repository holds a "dice" manifest that asks for different access
  When the cloud operator runs "starkeep update dice" in a terminal
  Then before any pull, the output says "dice's new version asks for different access here and in the cloud:" with the new consent words
  And the command asks "Approve dice's new access and update? [y/N]"
  When the cloud operator answers anything other than yes
  Then the output says "Not updated: dice."
  And the folder, this computer and the cloud all keep the old version
```

```gherkin
@cloud @mobile
Scenario: [APP-LIFE-259] A cloud operator's update redeploys only the surfaces an app already has in the cloud
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "update with a cloud install > redeploys only the surfaces the app has in the cloud (APP-LIFE-259)"
  # Coverage: partial. `packages/cli/__tests__/integration/cloud-commands.test.ts` › "redeploys only the surfaces the app has in the cloud (APP-LIFE-259)" (integration, local, with a stand-in for the cloud run). No test checks the dashboard's mobile tile.
  Given "dice" has a web app in the cloud and no mobile app, and its manifest offers both
  When the cloud operator runs "starkeep update dice --cloud"
  Then the output says "Updating dice in the cloud (web)…"
  And the dashboard's Dice Mobile tile still reads Not registered
```

```gherkin
@cloud
Scenario: [APP-LIFE-260] A cloud operator who updates a cloud app that no discovery folder holds is told to add its folder
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "update with a cloud install > names the folder a cloud-only app needs (APP-LIFE-260)"
  # Note: Coverage before the migration: `packages/cli/__tests__/integration/cloud-commands.test.ts` › "names the folder a cloud-only app needs (APP-LIFE-260)" (integration, local, with a stand-in for the cloud run).
  Given "dice" is installed in the cloud, and no discovery folder on this computer holds it
  When the cloud operator runs "starkeep update dice --cloud"
  Then the command says "dice is installed in the cloud, but no discovery folder holds it. Add its folder with `starkeep source add <dir>`."
  And no cloud deploy starts
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-261] A cloud operator updates only the cloud, or only this computer
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "update with a cloud install > updates only the cloud with --cloud, and only this computer with --local (APP-LIFE-261)"
  # Coverage: partial. `packages/cli/__tests__/integration/cloud-commands.test.ts` › "updates only the cloud with --cloud, and only this computer with --local (APP-LIFE-261)" (integration, local, with a stand-in for the cloud run). The test checks which runs start, and no test checks the code the cloud then runs.
  Given "dice" is installed on this computer and in the cloud, and its folder holds new code
  When the cloud operator runs "starkeep update dice --cloud"
  Then the cloud runs the new code, and this computer's install stays as it was
  And "starkeep update dice --local" updates this computer and leaves the cloud alone
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-262] A cloud operator cannot deploy an app folder that lacks commits the cloud install runs, and nothing deploys
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-app.test.ts › "installCloudAppOp > the backward-deploy guard > reports DEPLOY_BACKWARD before it builds when the cloud runs a commit the folder lacks"
  # Test: packages/admin-installer/__tests__/operations/install-cloud-app.test.ts › "installCloudAppOp > the backward-deploy guard > deploys a folder that holds the recorded commit"
  # Coverage: partial. No test runs the command against a live cloud.
  # Note: The check compares patches, so a folder whose branch holds the commits under new ids after a rebase-merge passes. A rebase that resolved a conflict inside a commit changed that commit's patch, so the check counts the commit as missing, and the deploy needs "--force". CLOUD-SETUP-164 states the same check for the cloud data server.
  Given "dice" was last installed in the cloud from a feature branch
  And the "dice" folder on this computer is on a branch that lacks the feature branch's commits
  When the cloud operator runs "starkeep install dice --cloud" or "starkeep update dice --cloud"
  Then the install stops before it builds anything, with "dice in the cloud runs <count> commit(s) that this checkout lacks:" and each commit's short id and subject
  And each listed commit that changes "dice"'s folder ends with "(changes dice)", and a line says how many of them do
  And the message names "starkeep install dice --cloud --force"
  And the cloud operator finds the cloud's "dice" still running the feature branch's code
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-263] A cloud operator who passes --force deploys the folder anyway and is warned
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-app.test.ts › "installCloudAppOp > the backward-deploy guard > deploys anyway with allowBackward, and says so"
  # Note: "starkeep update --cloud --force" passes the same flag to each cloud app it redeploys.
  Given "dice" in the cloud runs commits its folder on this computer lacks
  When the cloud operator runs "starkeep install dice --cloud --force"
  Then the output says "Warning: the cloud runs changes to dice that this folder lacks, and this deploy removes them (forced)."
  And the cloud's "dice" then runs the folder's code
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-264] A cloud operator reads from the terminal which commit an app's cloud install built from
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "an app that ships a mobile build > records the commit of the folder the install builds from, and whether it had changes"
  # Test: packages/admin-installer/__tests__/integration/registry-pglite.test.ts › "the recorded source commit > records each install's commit and whether it had changes, and reads it back"
  # Coverage: partial. `packages/admin-installer/__tests__/orchestrator.test.ts` › "records the commit of the folder the install builds from, and whether it had changes" (unit) and `packages/admin-installer/__tests__/integration/registry-pglite.test.ts` › "the recorded source commit records each install's commit and whether it had changes, and reads it back" (integration) cover the record. No test runs "starkeep info" against a cloud.
  # Note: Every cloud install records its folder's commit, whatever its surfaces. A folder outside git records none, and the line says "no recorded commit".
  Given the cloud operator is signed in as the admin on this computer
  And "dice" runs in the cloud with a web app, last installed from a folder with uncommitted changes
  When the cloud operator runs "starkeep info dice"
  Then the output shows "Cloud" with "web, from <commit> with uncommitted changes"
  And without an admin session, the line says "unknown (sign in with `starkeep login --admin`)" and no browser opens
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-276] A cloud operator whose repository holds several apps learns which of the cloud's missing commits change the app being deployed
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/deploy-guard.test.ts › "compareWithDeployed > marks the missing commits that change the app's folder, in a repository that holds several apps (APP-LIFE-276)"
  # Test: packages/admin-installer/__tests__/operations/deploy-guard.test.ts › "compareWithDeployed > says when none of the missing commits change the app's folder"
  # Coverage: partial. No test runs the command against a live cloud.
  # Note: The check still counts every commit of the repository, because nothing maps an app to the packages its build uses, and a check that missed a shared package would remove deployed work silently. The marks let the cloud operator judge "--force" quickly.
  Given one repository holds the platform and the app "example-app"
  And "example-app" was last installed in the cloud from a feature branch whose commits change only the platform
  When the cloud operator runs "starkeep install example-app --cloud" from the repository's main branch
  Then the install stops with "example-app in the cloud runs <count> commit(s) that this checkout lacks:" and lists the feature branch's commits
  And the output says "None of them change example-app's folder. They change other parts of this repository."
  And the message names "--force", so the cloud operator can deploy anyway
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-274] A cloud operator whose cloud update fails learns that this computer stays on the old version
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "update with a cloud install > keeps this computer on the old version when the cloud deploy fails, and says so (APP-LIFE-274)"
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "update with a cloud install > names the return when the failed cloud update follows a pull (APP-LIFE-274)"
  # Note: Coverage before the migration: `packages/cli/__tests__/integration/cloud-commands.test.ts` › "keeps this computer on the old version when the cloud deploy fails, and says so (APP-LIFE-274)" and "names the return when the failed cloud update follows a pull (APP-LIFE-274)" (integration, local, with a stand-in for the cloud run).
  # Note: A run whose repository already matched its upstream pulls nothing, so its output leaves out the return line.
  Given "dice" is installed on this computer and in the cloud, and its repository is behind its upstream
  When the cloud operator runs "starkeep update dice --yes"
  And the cloud deploy of "dice" fails
  Then the output shows the cloud's refusal and says "dice stays on the old version on this computer, because its cloud update failed."
  And the output says "The folder holds the pulled code. `starkeep update dice --to <old commit>` returns it."
  And the command exits with status 1, and this computer's install of "dice" is unchanged
```

## Installing in the cloud

### From the dashboard

```gherkin
@cloud @mobile
Scenario: [APP-LIFE-095] A cloud operator sees a web tile and a mobile tile for each surface the manifest offers
  # Intent: confirmed
  Given the cloud is set up
  And Discover apps finds an app with compute and an Android build, and an app with an Android build and no compute
  When the cloud operator opens the dashboard
  Then the Cloud section shows a web tile and a "Mobile" tile for the first app
  And the Cloud section shows only a "Mobile" tile for the second app
  And each web tile reads Installed or Not installed, and each mobile tile reads Registered or Not registered
```

```gherkin
@cloud
Scenario: [APP-LIFE-096] A cloud operator who starts a first cloud install of an app never approved is asked for consent
  # Intent: confirmed
  # Note: The cloud dialog leaves out the local install's archive-quality step (APP-LIFE-023).
  Given an app was never installed on this computer or in the cloud
  When the cloud operator clicks Install in cloud on its web tile, or Register on its mobile tile
  Then the consent dialog opens with what the app asks for
  And nothing deploys until the cloud operator approves
```

```gherkin
@cloud
Scenario: [APP-LIFE-097] A cloud operator who installs in the cloud an app installed on this computer, which asks for nothing cloud-only, deploys its approved manifest without being asked
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-apps-section.test.tsx › "consent before a cloud install > skips the dialog for an app installed locally, whose approved manifest the cloud deploys"
  # Note: APP-LIFE-311 states the case of an app that asks for a permission only the cloud install creates.
  Given "dice" is installed on this computer, and its folder matches the approved manifest
  And "dice"'s manifest asks for no public website, no background job and no offline copy
  When the cloud operator clicks Install Dice in cloud
  Then no consent dialog opens
  And the install panel starts the deploy of the manifest approved for the local install
```

```gherkin
@cloud
Scenario Outline: [APP-LIFE-311] A cloud operator who installs in the cloud an app approved on this computer approves the permissions that only the cloud install creates
  # Intent: confirmed
  # Review: apps/admin-web/__tests__/cloud-apps-section.test.tsx › "a locally approved app that asks for a cloud-only permission" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: apps/admin-web/__tests__/cloud-apps-section.test.tsx › "a locally approved app that asks for a cloud-only permission > opens the dialog for a public website, with the file grants marked approved, and deploys only after approval"
  # Test: apps/admin-web/__tests__/cloud-apps-section.test.tsx › "a locally approved app that asks for a cloud-only permission > opens the dialog for a background job, with the file grants marked approved, and deploys only after approval"
  # Test: apps/admin-web/__tests__/cloud-apps-section.test.tsx › "a locally approved app that asks for a cloud-only permission > opens the dialog for an offline copy, with the file grants marked approved, and deploys only after approval"
  # Test: apps/admin-web/__tests__/cloud-apps-section.test.tsx › "a locally approved app that asks for a cloud-only permission > opens the dialog for app shared data, with the file grants marked approved, and deploys only after approval"
  # Note: APP-LIFE-097 states the rule for an app that asks for nothing cloud-only. Consent lines for cloud compute and outside-client routes belong to STA-145.
  Given "dice" is installed on this computer, and its folder matches the approved manifest
  And "dice"'s manifest asks for <permission>
  And "dice" has never been installed in the cloud
  When the cloud operator clicks Install Dice in cloud
  Then the consent dialog opens with <what the dialog shows>
  And the dialog lists "dice"'s file grants as approved on this computer
  And the deploy starts only after the cloud operator approves

  Examples:
    | permission         | what the dialog shows             |
    | a public website   | the "Public website" panel        |
    | a background job   | the "Background jobs" panel       |
    | an offline copy    | the offline lines of APP-LIFE-297 |
    | views of libraries | the lines of APP-LIFE-604         |
    | app shared data    | the lines of APP-LIFE-638         |
```

```gherkin
@cloud
Scenario: [APP-LIFE-098] A cloud operator installs a cloud web app with no local install of it
  # Intent: confirmed
  Given "dice" is not installed on this computer
  When the cloud operator approves the cloud install of "dice"
  Then the web tile reads Installed
  And the Local section's card for "dice" still reads Not installed
```

```gherkin
@cloud
Scenario: [APP-LIFE-099] A cloud operator watches the deploy stream, and the tile then reads Installed and opens the app
  # Intent: confirmed
  Given the cloud operator approved the cloud install of "dice"
  When the cloud operator watches the install panel
  Then the install panel shows each line of the deploy's output as it arrives
  And the panel reads Done when the deploy succeeds
  And the web tile reads Installed, and its Open action opens the app's cloud address
```

```gherkin
@cloud
Scenario: [APP-LIFE-100] A member opens the installed cloud app and signs in with the deployment account
  # Intent: confirmed
  # Note: The sign-in steps belong to users-and-access.md (ACCESS-028, ACCESS-034).
  Given the cloud operator installed "dice" in the cloud
  When a member opens the app's cloud address
  Then the member signs in with the account the cloud operator invited, and sees the app
```

```gherkin
@cloud
Scenario: [APP-LIFE-101] A cloud operator whose cloud install failed can retry it
  # Intent: confirmed
  # Note: A refusal before the deploy starts, because the folder changed after the approval, offers no Retry (APP-LIFE-026).
  Given a cloud install of "dice" failed part-way
  When the cloud operator looks at the install panel
  Then the panel reads Failed and shows the deploy's error
  And the panel offers Retry, which runs the install again
```

```gherkin
@cloud
Scenario: [APP-LIFE-501] A cloud operator's install waits, and then finishes, while AWS is slow to give the install its rights
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/state-bucket-probe.test.ts › "the wait for the right to read Pulumi's state (STA-481) > starts an install's Pulumi run only once S3 allows the read of an object that exists"
  # Test: packages/admin-installer/__tests__/state-bucket-probe.test.ts › "the wait for the right to read Pulumi's state (STA-481) > goes on at once when the bucket holds no state yet"
  # Test: packages/admin-installer/__tests__/state-bucket-probe.test.ts › "the wait for the right to read Pulumi's state (STA-481) > tells a refusal from a missing object in a bucket that holds no state yet"
  # Test: packages/admin-installer/__tests__/state-bucket-probe.test.ts › "Pulumi's work while AWS changes the installer's rights (STA-481) > opens an install's stack again after S3 refused its state"
  # Coverage: partial. The tests stop at the start of the deploy, with stand-ins for AWS and for Pulumi.
  # Note: The wait ends after about seven minutes, and the install then fails with AWS's refusal.
  Given the cloud is set up
  And AWS lets a new install list the cloud's deployment records at once, and read them only a minute later
  When the cloud operator runs "starkeep install dice --cloud" and approves the consent
  Then the install goes on after that minute, with no second command
  And "dice" opens at its cloud address
```

```gherkin
@cloud
Scenario: [APP-LIFE-102] A cloud operator can run only one cloud install at a time, and a second request names the running install
  # Intent: confirmed
  Given a cloud install of "dice" is running
  When the cloud operator looks at the other cloud tiles
  Then their actions are disabled, and hovering says "Another cloud install is running"
  When the cloud operator starts an install of another app from a tab whose status is stale
  Then the cloud operator sees "Another cloud install is running (<the running install>). Try again once it ends."
```

```gherkin
@cloud
Scenario: [APP-LIFE-103] A cloud operator finds a cloud install still running, with its output resumed, after the connection drops or Admin restarts
  # Intent: confirmed
  Given a cloud install of "dice" is running
  When the cloud operator's browser loses its connection, or the cloud operator restarts Admin, and the cloud operator reopens the install panel
  Then the panel shows the install still running
  And the panel shows the output written while it was away, without repeating lines, and then the outcome
  And the output shows no second deploy starting
```

```gherkin
@cloud
Scenario: [APP-LIFE-104] A cloud operator whose AWS session expires during a cloud install is told to sign in again
  # Intent: confirmed
  # Note: The message also reaches a browser that reconnects after the run ended (`install-stream.test.ts` › "reports an expired session that ended the run while the browser was away").
  Given the cloud operator's AWS session expires during a cloud install
  When the cloud operator waits for the install to end
  Then the install panel says "Your AWS sign-in session was rejected (expired or invalid). Sign in again to retry."
```

```gherkin
@cloud
Scenario: [APP-LIFE-105] A cloud operator cannot install in the cloud before setup, or without a sign-in with cloud operator rights
  # Intent: confirmed
  Given the cloud is not set up
  When the cloud operator looks at a cloud tile
  Then its action is disabled, and hovering says "Set up cloud before installing apps"
  Given the cloud is set up and no account with cloud operator rights is signed in to the cloud
  When the cloud operator starts a cloud install
  Then the cloud operator sees "Not signed in. Sign in from the dashboard first."
  And nothing deploys
```

```gherkin
@cloud
Scenario: [APP-LIFE-106] A cloud operator must update a changed local app with Start or Redeploy before its first cloud install
  # Intent: confirmed
  Given "dice" is installed on this computer, not in the cloud
  And its folder's manifest changed since the local install
  When the cloud operator looks at the Dice web tile
  Then Install in cloud is disabled, and hovering says "Its folder holds a changed manifest. Choose Start or Redeploy to update it."
```

```gherkin
@cloud
Scenario: [APP-LIFE-107] A cloud operator cannot install in the cloud an app whose folder holds no manifest or an invalid one
  # Intent: confirmed
  Given the folder of an app installed on this computer now holds no manifest, or an invalid one
  When the cloud operator looks at the app's cloud tile
  Then the install action is disabled, and hovering says "Its source folder is not found" or "Its folder holds an invalid manifest. Fix the manifest first"
  And an install started from a tab whose status is stale is refused with the folder named, and nothing deploys
```

```gherkin
@cloud @mobile
Scenario: [APP-LIFE-108] A cloud operator keeps the tiles of a cloud-installed app whose folder is not in Discover apps, with Redeploy disabled
  # Intent: confirmed
  Given "dice" is installed in the cloud with a web app and a mobile registration
  And no registered folder holds "dice"
  When the cloud operator opens the dashboard
  Then the Cloud section keeps a tile for each installed surface, described "Installed in the cloud. Its folder is not in Discover apps."
  And Redeploy and Re-register are disabled, and hovering says "Add the app's folder in Discover apps to redeploy" or "… to re-register"
  And the section shows no tile for a surface the cloud does not have
```

```gherkin
@cloud
Scenario: [APP-LIFE-109] A cloud operator sees a cloud app's status as unknown, with a way to sign in, while the cloud registry is unread
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-apps-section.test.tsx › "a cloud registry that cannot be read > says the web tile's cloud status is unknown, and offers a sign-in that shows it (APP-LIFE-109)"
  Given "dice" is installed in the cloud
  And the cloud registry cannot be read, for example because no account with cloud operator rights is signed in
  When the cloud operator opens the dashboard
  Then the Dice web tile says its cloud status is unknown, rather than Not installed
  And the tile offers a sign-in that shows the status
```

```gherkin
@mobile
Scenario: [APP-LIFE-110] A cloud operator who registers a mobile build sees its tile read Registered
  # Intent: confirmed
  # Note: A mobile-only registration deploys the data side with no compute (`orchestrator.test.ts` › "installs the mobile app with the whole data side and no compute"). Sign-in by the mobile build belongs to users-and-access.md (ACCESS-085).
  Given an app's manifest offers an Android build
  When the cloud operator clicks Register on its Mobile tile and approves the consent dialog
  Then the install panel reads Done
  And the Mobile tile reads Registered, with no primary action and Re-register in its menu
```

```gherkin
@mobile
Scenario: [APP-LIFE-111] A cloud operator cannot register a mobile build on a deployment without the mobile-apps client
  # Intent: confirmed
  Given the cloud data server was installed before it created the mobile-apps sign-in client
  When the cloud operator registers an app's mobile build
  Then the install fails before any step with a message that says to reinstall the cloud data server first
  And a web-only install of the same app still succeeds
```

### From the terminal

```gherkin
@cloud @mobile
Scenario Outline: [APP-LIFE-112] A cloud operator who installs from the terminal gets the data side and the surfaces asked for
  # Intent: confirmed
  # Review: packages/cli/__tests__/integration/cloud-commands.test.ts › "install with a cloud target" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "install with a cloud target > asks once and installs the surfaces --cloud names (APP-LIFE-112)"
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "install with a cloud target > asks once and installs the surfaces --web names (APP-LIFE-112)"
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "install with a cloud target > asks once and installs the surfaces --mobile names (APP-LIFE-112)"
  # Coverage: partial. `packages/cli/__tests__/integration/cloud-commands.test.ts` › "asks once and installs the surfaces %s names (APP-LIFE-112)" (integration, local, with a stand-in for the cloud run). The test checks the surfaces the run receives. No test runs `starkeep install --cloud` against AWS, and tier 3 still drives the operation through the `cli-*` scripts.
  Given an app's manifest offers a web app and an Android build
  When the cloud operator runs "starkeep install dice <flags>"
  Then the command installs the app's data side and <surfaces>

  Examples:
    | flags      | surfaces                                    |
    | --cloud    | the web app and the mobile registration     |
    | --web      | the web app only                            |
    | --mobile   | the mobile registration only, with no compute |
```

```gherkin
@cloud
Scenario: [APP-LIFE-113] A cloud operator sees the deployment and folder before a terminal cloud install acts, and the app's address when done
  # Intent: confirmed
  # Note: Coverage before the migration: No test checks the cloud install's summary or its closing address through `starkeep install`.
  When the cloud operator runs "starkeep install dice --cloud"
  Then before any step the output shows the region, the stack prefix, the account, the app folder, and the surfaces it adds
  And after a web install the output says "Install complete. dice is available at:" and the address ending in "/apps/dice"
  And after a mobile-only registration the output names the Android package and its sign-in callback
```

```gherkin
@cloud
Scenario: [APP-LIFE-114] A cloud operator sees every manifest error and warning, and the terminal cloud install refuses
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "a cloud install of an app whose manifest is not valid > lists every error and the warning, and deploys nothing (APP-LIFE-114)"
  # Coverage: partial. The test checks each error, the warning, the exit code and that nothing deploys, not the words that say the manifest is not valid.
  # Note: Coverage before the migration: No test checks the list of errors and warnings, which the command does not print yet (see Notes).
  Given the app's manifest holds several errors and one warning
  When the cloud operator runs "starkeep install dice --cloud"
  Then the output says the manifest is not a valid app manifest and lists each error
  And the output prints the warning
  And the command exits with an error before deploying anything
```

```gherkin
@cloud
Scenario: [APP-LIFE-115] A cloud operator cannot install an app that needs a newer protocol than the cloud data server
  # Intent: confirmed
  Given the app's manifest needs a newer Starkeep protocol than the deployed cloud data server speaks
  When the cloud operator runs "starkeep install dice --cloud"
  Then the command names both versions and exits with an error before deploying anything
```

```gherkin
@cloud
Scenario: [APP-LIFE-116] A cloud operator cannot install an app with an unapproved bundle command
  # Intent: confirmed
  Given the app declares a bundle command off the approved list
  When the cloud operator runs "starkeep install dice --cloud"
  Then the command names the refused command and exits with an error
  And the cloud shows no install of "dice"
```

```gherkin
@cloud
Scenario: [APP-LIFE-117] A cloud operator cannot deploy a folder whose manifest no longer matches the approved digest
  # Intent: confirmed
  Given the cloud operator approved a cloud install of "dice" in Admin or in the terminal
  And the folder's manifest changed after the approval, before the deploy began
  When the cloud operator watches the install's progress
  Then the install panel or the terminal shows that the manifest "changed after the manifest was approved. Review the new manifest and deploy again."
  And nothing deploys
```

```gherkin
@cloud
Scenario: [APP-LIFE-118] A cloud operator whose bundle build writes no dist.zip sees the install stop
  # Intent: confirmed
  Given the app's bundle command succeeds but writes no dist.zip
  When the cloud operator runs "starkeep install dice --cloud"
  Then the command says the bundle build did not produce a dist.zip, names the path, and exits with an error
```

```gherkin
@cloud
Scenario: [APP-LIFE-119] A cloud operator cannot install an app with a built-in app id or an id the cloud cannot name resources with
  # Intent: confirmed
  Given an app's manifest uses a built-in app's id, or an id the cloud cannot use in resource names
  When the cloud operator runs "starkeep install" for it with "--cloud"
  Then the command refuses before any install step
  And the cloud shows no install of the app
```

```gherkin
@cloud @mobile
Scenario: [APP-LIFE-120] A cloud operator cannot install a surface the manifest does not offer
  # Intent: confirmed
  Given an app's manifest declares no compute and no public site
  When the cloud operator runs "starkeep install notes --web"
  Then the command says "notes's manifest declares no compute and no public site, so it has no web app." and exits with an error
  And "--mobile" on an app with no mobile build says the manifest declares no mobile build
```

```gherkin
@cloud
Scenario: [APP-LIFE-121] A cloud operator without the cloud data server's settings is told to set up the cloud first
  # Intent: confirmed
  # Test: packages/cli/__tests__/main.test.ts › "a cloud target before cloud setup > fails and names the setup command, before any consent or sign-in (APP-LIFE-121)"
  Given this computer's configuration lacks the cloud data server's settings
  When the cloud operator runs "starkeep install dice --cloud"
  Then the command says "This computer has no cloud with a data server yet. Run `starkeep setup --cloud` first."
  And the command shows no consent words and deploys nothing
```

```gherkin
@cloud
Scenario: [APP-LIFE-122] A cloud operator reads the consent words and answers yes before a terminal cloud install acts
  # Intent: confirmed
  Given "dice" was never approved on this computer or in the cloud
  When the cloud operator runs "starkeep install dice --cloud" in a terminal
  Then the command prints "Install Dice in the cloud?" and what "dice" asks for, in the consent dialog's words
  And the command asks "Approve and install? [y/N]"
  And the command deploys only after the cloud operator answers yes, or "--yes" was given
  And an answer other than yes prints "Not installed: Dice." and deploys nothing
```

```gherkin
@cloud
Scenario: [APP-LIFE-123] A cloud operator who reruns a cloud install that failed part-way resumes from the failed step
  # Intent: confirmed
  Given a cloud install of "dice" failed at one step
  When the cloud operator runs the install again
  Then the install picks up at the failed step, without repeating the steps that finished
  And the install panel reads Done when the rest succeeds
```

```gherkin
@cloud
Scenario: [APP-LIFE-124] A member keeps using a cloud app at the same address, with no new sign-in, after the cloud operator reruns its install
  # Intent: confirmed
  # Note: The credential's role in request signing belongs to users-and-access.md.
  Given the member uses "dice" in the cloud on a browser and a device
  And the cloud operator ran the install of "dice" again with changed code
  When the member opens "dice" at its address
  Then the member finds the changed app
  And the member's device keeps syncing "dice" with no new sign-in
```

```gherkin
@cloud
Scenario: [APP-LIFE-513] A member goes on reading and saving their data in a cloud app while the cloud operator updates it
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/dsql-ddl.test.ts › "install DDL for the photos manifest > leaves an existing IAM mapping alone (APP-LIFE-513)"
  # Test: packages/admin-installer/__tests__/app-database-sign-in.test.ts › "the wait for an app's sign-in to the cloud database (STA-337) > changes nothing when the role signs in at once"
  # Coverage: partial. The tests check, with stand-ins for the cloud's database, that an install leaves a working connection between the app and its data alone. No test uses an app during its update.
  Given the member uses "dice" in the cloud
  And the cloud operator runs "starkeep install dice --cloud" with a new version of "dice"
  When the member saves a row in "dice" before the install ends
  Then "dice" shows the saved row
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-245] A cloud operator installs an app on this computer and in the cloud with one command and one consent
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "install with a cloud target > installs in the cloud first, then on this computer, with one consent (APP-LIFE-245)"
  # Coverage: partial. `packages/cli/__tests__/integration/cloud-commands.test.ts` › "installs in the cloud first, then on this computer, with one consent (APP-LIFE-245)" (integration, local, with a stand-in for the cloud run). No test checks admin-web's dashboard.
  Given the local data server is running and the cloud is set up
  When the cloud operator runs "starkeep install dice --local --cloud" in a terminal
  Then the command shows the consent words once and asks "Approve and install? [y/N]"
  When the cloud operator answers yes
  Then the app installs in the cloud, then on this computer
  And admin-web's dashboard shows "dice" installed on this computer and in the cloud
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-273] A cloud operator whose combined install fails in the cloud finds this computer unchanged
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "install with a cloud target > leaves this computer as it was when the cloud step fails"
  # Note: Coverage before the migration: `packages/cli/__tests__/integration/cloud-commands.test.ts` › "leaves this computer as it was when the cloud step fails" (integration, local, with a stand-in for the cloud run).
  # Note: The cloud goes first for the reason APP-LIFE-256 gives.
  Given the local data server is running and the cloud is set up
  When the cloud operator runs "starkeep install dice --local --cloud --yes"
  And the cloud deploy of "dice" fails
  Then the output shows the cloud's refusal and the command exits with status 1
  And "dice" is not installed on this computer
```

```gherkin
@cloud
Scenario: [APP-LIFE-246] A cloud operator without an admin session who installs in the cloud from a terminal signs in on the way
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-sign-in.test.ts › "adminCredentialsOrSignIn at a terminal > signs in on the way, saying only that it does (APP-LIFE-246)"
  # Coverage: partial. No test runs the install on through a sign-in.
  Given no admin session is open on this computer
  When the cloud operator runs "starkeep install dice --cloud" in a terminal and approves the consent
  Then the output says "Signing in as the admin first." and the sign-in page opens
  When the cloud operator signs in there with an account that has cloud operator rights
  Then the install goes on, with no second command
```

```gherkin
@cloud
Scenario: [APP-LIFE-247] A cloud operator's script without an admin session is told to sign in first, with exit status 3
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-sign-in.test.ts › "adminCredentialsOrSignIn without a terminal > names the sign-in once when no session exists (APP-LIFE-247)"
  # Coverage: partial. No test runs the install command without a session.
  Given no admin session is open on this computer
  And the cloud operator's script runs with no terminal attached
  When the script runs "starkeep install dice --cloud --yes"
  Then the command says "Sign in as the Starkeep admin first: run `starkeep login --admin`, or sign in in admin-web."
  And the command exits with status 3 and deploys nothing
```

```gherkin
@cloud
Scenario: [APP-LIFE-248] A cloud operator whose terminal closes during a cloud install finds the install going on, and the next run follows it
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-run.test.ts › "runCloud with the lock free > says it followed a run that was already going (APP-LIFE-248)"
  # Coverage: partial. No test closes a terminal mid-run.
  Given "starkeep install dice --cloud" is deploying
  When the cloud operator closes the terminal and runs "starkeep install dice --cloud" again before the deploy ends
  Then the new run shows the deploy's progress from its start, with no second deploy
  And the output says "Followed a dice (every surface) run that was already going."
  And the app answers at its address when the deploy ends
```

```gherkin
@cloud
Scenario: [APP-LIFE-249] A cloud operator who starts a second cloud app operation while one runs is told to wait or follow the first in admin-web
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-run.test.ts › "runCloud with the lock free > refuses while another cloud operation runs, and names it (APP-LIFE-249)"
  # Coverage: partial. No test checks that the first install finishes.
  Given a cloud install of "notes" is running, started from admin-web or another terminal
  When the cloud operator runs "starkeep install dice --cloud" and approves the consent
  Then the command says "Another cloud operation is running (notes (every surface)). Wait for it to end, or follow it in admin-web."
  And the install of "notes" finishes as if the second command never ran
```

```gherkin
@cloud
Scenario: [APP-LIFE-266] A cloud operator who starts the same cloud install in a second open terminal follows the first one's progress
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-run.test.ts › "runCloud with the app's lock held elsewhere > follows another terminal's run of the same operation to its end (APP-LIFE-266)"
  # Coverage: partial. The test stands in for the run's log, so no test watches two processes.
  Given "starkeep install dice --cloud" is deploying in one terminal, and that terminal stays open
  When the cloud operator runs "starkeep install dice --cloud" in a second terminal
  Then the second terminal shows the deploy's progress from its start, with no second deploy
  And the output says "Following the dice (every surface) run that another command started (pid <pid>: starkeep install dice --cloud)."
  And both terminals end with the deploy's outcome
```

```gherkin
@cloud
Scenario: [APP-LIFE-250] A cloud operator whose terminal cloud install fails sees the reason and the log that holds the whole run
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-run.test.ts › "runCloud with the lock free > shows the refusal and the whole log, with status 1 (APP-LIFE-250)"
  # Coverage: partial. No test checks "--verbose" for a cloud run.
  Given AWS refuses a step of a cloud install of "dice"
  When the cloud operator runs "starkeep install dice --cloud --yes"
  Then the output shows the refusal and "The whole log: <log path>"
  And the command exits with status 1
  And "--verbose" shows the deploy's own output lines as the run goes
```

```gherkin
@cloud
Scenario: [APP-LIFE-251] A cloud operator whose sign-in expires during a terminal cloud install is told to sign in and run the command again
  # Intent: confirmed
  # Test: packages/cli/__tests__/cloud-run.test.ts › "runCloud with the lock free > says to sign in and run the command again when the sign-in expired (APP-LIFE-251)"
  # Note: Admin-web shows the same failure as APP-LIFE-104.
  Given the cloud operator's sign-in expires during "starkeep install dice --cloud"
  When the cloud operator waits for the install to end
  Then the output ends with the refusal and "Run `starkeep login --admin`, then run the command again."
  And the output names the log file
```

```gherkin
@cloud
Scenario: [APP-LIFE-252] A cloud operator sees each app's cloud surfaces in the list, and which cloud installs are behind the folder
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "the list's cloud column > shows each app's surfaces and which are behind, with a row for a cloud-only app (APP-LIFE-252)"
  # Note: Coverage before the migration: `packages/cli/__tests__/integration/cloud-commands.test.ts` › "shows each app's surfaces and which are behind, with a row for a cloud-only app (APP-LIFE-252)" (integration, local, with a stand-in for the cloud run). `apps/admin-web/__tests__/cloud-apps-list.test.ts` covers the comparison behind "(behind)".
  Given the cloud operator is signed in as the admin on this computer
  And "dice" runs in the cloud with a web app and a mobile app, and its folder holds newer web code
  And "notes" is installed in the cloud with its data side only
  When the cloud operator runs "starkeep list"
  Then the CLOUD column shows "web+mobile  <commit>  (behind)" for "dice" and "data  <commit>" for "notes", each with the short id of the commit its last cloud install built from
  And an app installed only in the cloud gets a row of its own
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-253] A local operator without an admin session sees the cloud column as unknown, and no sign-in starts
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "the list without an admin session > shows ? in the cloud column and warns, with no sign-in (APP-LIFE-253)"
  # Coverage: partial. `packages/cli/__tests__/integration/cloud-commands.test.ts` › "shows ? in the cloud column and warns, with no sign-in (APP-LIFE-253)" (integration, local, with a stand-in for the cloud run). The stand-in replaces the cloud read, so no test checks that no browser opens.
  Given the computer's cloud is set up, and no admin session is open on this computer
  When the local operator runs "starkeep list"
  Then the CLOUD column shows "?" for each app
  And the output warns "Sign in with `starkeep login --admin` to see the CLOUD column."
  And no browser opens
```

```gherkin
@cloud
Scenario: [APP-LIFE-254] A cloud operator who uninstalls an app the cloud does not hold is told so
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "uninstall with a cloud target > says an app the cloud does not hold is not installed there (APP-LIFE-254)"
  # Note: Coverage before the migration: `packages/cli/__tests__/integration/cloud-commands.test.ts` › "says an app the cloud does not hold is not installed there (APP-LIFE-254)" (integration, local, with a stand-in for the cloud run).
  Given "dice" is not installed in the cloud
  When the cloud operator runs "starkeep uninstall dice --cloud"
  Then the command says "dice is not installed in the cloud."
  And the command exits with status 1
```

```gherkin
@cloud @mobile
Scenario: [APP-LIFE-255] A cloud operator cannot delete a cloud app's data while removing only one surface
  # Intent: confirmed
  # Test: packages/cli/__tests__/main.test.ts › "bad usage exits 2 > --delete-data with a single cloud surface, which keeps the data side (APP-LIFE-255)"
  When the cloud operator runs "starkeep uninstall dice --web --delete-data"
  Then the command says "--delete-data in the cloud needs --cloud: --web and --mobile keep the data side."
  And the command exits with status 2, and "dice" keeps working in the cloud
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-275] A cloud operator who deletes an app's data in both places types its id once, and a mismatch removes nothing
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "uninstall with a cloud target > asks for the id before any change, and a mismatch removes nothing"
  # Note: Coverage before the migration: `packages/cli/__tests__/integration/cloud-commands.test.ts` › "asks for the id before any change, and a mismatch removes nothing" (integration, local, with a stand-in for the cloud run).
  Given "dice" is installed on this computer and in the cloud
  When the cloud operator runs "starkeep uninstall dice --local --cloud --delete-data" in a terminal
  Then the command asks "Type dice to delete its data on this computer and in the cloud:" before any change
  When the cloud operator types another id
  Then the output says "Nothing changed: the typed id did not match, so dice stays installed with its data."
  And the command exits with status 1, and "dice" stays installed in both places
```

### A web app's served files

```gherkin
@cloud
Scenario: [APP-LIFE-125] A cloud operator who installs an app in the cloud finds its immutable and static files served from the app's address
  # Intent: confirmed
  # Note: Serving belongs to cloud-runtime.md.
  Given the app's bundle holds files under "_immutable/" and "_static/" and declares them as static asset paths
  When the cloud operator installs the app in the cloud
  Then those files load from the app's address
  And files under "_immutable/" come back marked immutable, and files under "_static/" come back marked to revalidate
```

```gherkin
@cloud
Scenario: [APP-LIFE-126] A member keeps loading a page opened before a redeploy
  # Intent: confirmed
  Given the member opened the app's page
  And the cloud operator then redeployed the app with new file names
  When the member keeps using the open page
  Then the page still loads its files
```

```gherkin
@cloud
Scenario: [APP-LIFE-197] A cloud operator finds a deployment's files removed two redeploys later
  # Intent: confirmed
  # Note: APP-LIFE-126 states that a member's page from the previous deployment keeps loading.
  Given the cloud operator deployed an app, then redeployed it twice, each time with new file names
  When the cloud operator requests a file of the first deployment from the app's address
  Then the file no longer loads
```

```gherkin
@cloud
Scenario: [APP-LIFE-127] A cloud operator cannot install an app whose function would serve a file too large to return
  # Intent: confirmed
  # Note: The install also refuses a bundle assets folder the zip lacks, a zip entry that is not a plain relative path, and two handlers that serve one file (`static-assets.test.ts` › "collectStaticAssets").
  Given the app's function would have to serve a file larger than a function response can carry
  When the cloud operator installs the app
  Then the install fails, names the file, and says to move it under "_static/" or "_immutable/"
```

```gherkin
@cloud
Scenario: [APP-LIFE-128] A cloud operator who redeploys an app that stops serving files from storage finds its old files removed
  # Intent: confirmed
  Given an app's earlier deployment published files for the edge
  When the cloud operator redeploys a version whose function serves every file
  Then the old files no longer load from the edge
  And no other app's files change
```

```gherkin
@cloud
Scenario: [APP-LIFE-129] A cloud operator whose bootstrap stack predates the app assets bucket is told to update it
  # Intent: confirmed
  Given the deployment's bootstrap stack predates the app assets bucket
  When the cloud operator installs an app with static files
  Then the install fails with a message that says to download the bootstrap template from Admin, update the bootstrap stack, and install again
```

### Checks after a cloud install

```gherkin
@cloud
Scenario: [APP-LIFE-130] A cloud operator sees in the install log every route reachable without sign-in and every outside-client route
  # Intent: confirmed
  Given an app declares public paths and a route for an outside client
  When the cloud operator installs the app in the cloud
  Then the output lists each route reachable without sign-in, and the declaration it came from
  And the output lists the routes outside clients call
  And an app whose every route needs a sign-in prints no such list
```

```gherkin
@cloud
Scenario: [APP-LIFE-131] A cloud operator whose app's data path answers without sign-in sees the install fail as EXPOSED, with the takedown command
  # Intent: confirmed
  # Note: A 401 or a 403 counts as a refusal. A 404, a 500, or no answer is not counted as an exposure (`post-install-probe.test.ts` › "what is not treated as exposure").
  Given an app's data path would answer a request that carries no sign-in
  When the cloud operator installs the app in the cloud
  Then the command says "dice is installed but EXPOSED. Take it down before doing anything else:" and prints "starkeep uninstall dice --web"
  And the command exits with an error
```

```gherkin
@cloud
Scenario: [APP-LIFE-132] A cloud operator sees a warning when a declared public path refuses, or a sign-in page does not answer
  # Intent: confirmed
  Given the app declares a public path, or a sign-in page, that refuses a signed-out request
  When the cloud operator installs the app in the cloud
  Then the output prints "WARNING: <address> is declared public but answered <status>."
  And the install still completes
```

```gherkin
@cloud
Scenario: [APP-LIFE-133] A cloud operator sees a warning, and the install completes, when the app root refuses its trailing-slash spelling
  # Intent: confirmed
  Given the app root answers "/apps/dice" but refuses "/apps/dice/" without a sign-in
  When the cloud operator installs the app in the cloud
  Then the output warns about the trailing-slash spelling of the app root
  And the install still completes
```

```gherkin
@cloud
Scenario: [APP-LIFE-134] A cloud operator sees a cold-start warning when the first request used half the handler's timeout
  # Intent: confirmed
  Given the app root's first request takes more than half its handler's timeout
  When the cloud operator installs the app in the cloud
  Then the output warns that the handler's first request took "<seconds>s of its <timeout>s timeout"
  And the install still completes
```

```gherkin
@cloud
Scenario: [APP-LIFE-135] A cloud operator sees the install fail when the first request used four fifths of the handler's timeout
  # Intent: confirmed
  # Note: `docs/authoring-an-app.md` › "7. Cloud compute + the bundle (cloud target only)" states the four-fifths failure. The install walkthrough in "Install in your cloud" lists only the warning, and the comment in `post-install-probe.test.ts` › "never fails the install on its own" calls exposure the only fatal signal. Both lag the command.
  Given the app root's first request takes more than four fifths of its handler's timeout
  When the cloud operator installs the app in the cloud
  Then the command says the app is installed but its handler spent most of its timeout on the first request
  And the command says to load the module graph at module scope and points to the authoring guide
  And the command exits with an error
```

```gherkin
@cloud
Scenario: [APP-LIFE-136] A cloud operator sees the install skip its checks when the config holds no live address
  # Intent: confirmed
  Given the local Starkeep config holds no public address and no gateway address
  When the cloud operator installs a web app
  Then the output says it is skipping the post-install probe because there is no live address to ask
```

```gherkin
@cloud
Scenario: [APP-LIFE-137] A cloud operator cannot install a route that claims a reserved path, or a gate the deployment lacks
  # Intent: confirmed
  Given an app declares a route under a reserved platform path, or a route that needs a gate the deployment does not have
  When the cloud operator installs the app in the cloud
  Then the install fails and names the route
  And the app's address gains no route from the refused install
```

### An app's own address

A cloud app either shares the cloud's address with the other apps or gets an address of its own. An app on its own address keeps its browser storage and its session apart from every other app ([users-and-access.md](users-and-access.md), ACCESS-235 to ACCESS-239). On a deployment with a custom domain, an app's own address is `<app id>.<domain>`. On a deployment with only a cloudfront.net address, an app's own address is a separate cloudfront.net name, which adds about three minutes to the app's install and uninstall.

```gherkin
@cloud
Scenario: [APP-LIFE-288] A cloud operator on a deployment with a custom domain installs an app on its own address unless the operator turns it off
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-apps-section.test.tsx › "an app's own address (STA-95) > shows the own address turned on in the install dialog, and installs on the default (APP-LIFE-288)"
  # Test: packages/admin-installer/__tests__/operations/install-cloud-app.test.ts › "installCloudAppOp with an own address (STA-95) > puts a first install on its own address by default on a custom domain (APP-LIFE-288)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > an app on its own address > moves the probe app to its own address, the default on a custom domain (APP-LIFE-288, APP-LIFE-292)"
  # Coverage: partial. `e2e-aws-custom-domain/src/custom-domain.test.ts` › "moves the probe app to its own address, the default on a custom domain (APP-LIFE-288, APP-LIFE-292)" (tier-3 AWS, cloud) covers the default through a move, not a first install.
  Given the cloud answers on the custom domain "cloud.example.com"
  When the cloud operator approves the cloud install of "dice" without changing the dialog's "Own address" setting
  Then the dialog showed "Own address: dice.cloud.example.com" turned on
  And the web tile's Open action opens "https://dice.cloud.example.com/apps/dice/"
```

```gherkin
@cloud
Scenario: [APP-LIFE-289] A cloud operator on a deployment with only a cloudfront.net address installs an app on the shared address unless the operator turns on an own address
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-app.test.ts › "installCloudAppOp with an own address (STA-95) > puts a first install on the shared address by default without a custom domain (APP-LIFE-289)"
  # Test: apps/admin-web/__tests__/cloud-apps-section.test.tsx › "an app's own address (STA-95) > shows the own address turned off on a cloud without a custom domain, and installs on the shared address (APP-LIFE-289)"
  # Coverage: partial. The dialog test matches only the first sentence of the setting's line.
  Given the cloud answers only on its cloudfront.net address
  When the cloud operator approves the cloud install of "dice" without changing the dialog's "Own address" setting
  Then the dialog showed "Own address" turned off, with the line "An own address keeps this app's browser data apart from other apps. It adds about three minutes to install and uninstall, and the address is a cloudfront.net name."
  And the web tile's Open action opens the cloud's cloudfront.net address ending in "/apps/dice/"
```

```gherkin
@cloud
Scenario: [APP-LIFE-290] A cloud operator on a deployment with only a cloudfront.net address gives an app its own address
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/cloud-apps-section.test.tsx › "an app's own address (STA-95) > installs on an own address when the operator turns it on, on a cloud without a custom domain (APP-LIFE-290)"
  # Test: packages/admin-installer/__tests__/operations/install-cloud-app.test.ts › "installCloudAppOp with an own address (STA-95) > gives the app a cloudfront.net name of its own when the operator asks, without a custom domain (APP-LIFE-290, APP-LIFE-291)"
  # Coverage: partial. No test checks the install panel's progress for the own address, the web tile's Open action, or that the shared address forwards "/apps/dice/" to the own address. The forwarding needs the aws tier.
  Given the cloud answers only on its cloudfront.net address
  When the cloud operator turns on "Own address" in the install dialog for "dice" and approves the install
  Then the install panel shows the own address's progress until it is ready
  And the web tile's Open action opens a cloudfront.net name of "dice"'s own, ending in "/apps/dice/"
  And the cloud's shared address forwards members who open "/apps/dice/" there to the own address
```

```gherkin
@cloud
Scenario Outline: [APP-LIFE-291] A cloud operator who installs from the terminal chooses the app's address with a flag
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-app.test.ts › "installCloudAppOp with an own address (STA-95) > keeps the app on the shared address when the operator asks (APP-LIFE-291)"
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "a cloud app's address (APP-LIFE-291, APP-LIFE-292) > passes the address flag, or none, to the cloud install (APP-LIFE-291)"
  # Test: packages/admin-installer/__tests__/operations/install-cloud-app.test.ts › "installCloudAppOp with an own address (STA-95) > gives the app a cloudfront.net name of its own when the operator asks, without a custom domain (APP-LIFE-290, APP-LIFE-291)"
  # Coverage: partial. The command's test checks only the flag that `starkeep install` passes to the cloud install. The operation's tests check the address each row ends on, and no test reads the closing address in the command's output.
  Given the cloud <domain>
  When the cloud operator runs "starkeep install dice --cloud <flag>"
  Then the output's closing address is <address>

  Examples:
    | domain                                           | flag             | address                                                  |
    | answers on the custom domain "cloud.example.com" |                  | "https://dice.cloud.example.com/apps/dice/"              |
    | answers on the custom domain "cloud.example.com" | --shared-address | "https://cloud.example.com/apps/dice/"                   |
    | answers only on its cloudfront.net address       |                  | the cloud's cloudfront.net address with "/apps/dice/"    |
    | answers only on its cloudfront.net address       | --own-address    | a cloudfront.net name of "dice"'s own with "/apps/dice/" |
```

```gherkin
@cloud
Scenario: [APP-LIFE-292] A cloud operator moves an installed app to its own address, and links to the app's pages follow
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "a cloud app's address (APP-LIFE-291, APP-LIFE-292) > moves a named app after its update"
  # Test: apps/admin-web/__tests__/cloud-apps-section.test.tsx › "an app's own address (STA-95) > opens an app on its own address, and moves it back to the shared address (APP-LIFE-292)"
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "on an app's own address (CLOUD-RUN-078) > forwards a navigation to a shared-address app's pages on its name to the main address (APP-LIFE-292)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > an app on its own address > returns the probe app to the shared address, and the old address forwards a bookmark (APP-LIFE-292)"
  # Coverage: partial. `packages/admin-installer/__tests__/operations/set-cloud-app-address.test.ts` (unit, cloud), `packages/cli/__tests__/integration/cloud-commands.test.ts` › "moves a named app after its update" (integration, cloud), `apps/admin-web/__tests__/cloud-apps-section.test.tsx` › "opens an app on its own address, and moves it back to the shared address (APP-LIFE-292)" (unit, cloud), and `packages/admin-installer/__tests__/edge-router.test.ts` › "forwards a navigation to a shared-address app's pages on its name to the main address (APP-LIFE-292)" (unit, cloud). `e2e-aws-custom-domain/src/custom-domain.test.ts` › "returns the probe app to the shared address, and the old address forwards a bookmark (APP-LIFE-292)" (tier-3 AWS, cloud).
  # Note: Moving an app back with "--shared-address" works the same way in the other direction (APP-LIFE-310). Settings that an app keeps in the browser itself, outside its offline copy, stay on the old address.
  Given "dice" is installed in the cloud on the shared address, and the cloud operator holds a bookmark of a "dice" page
  When the cloud operator turns on "Own address" on the app's page in the dashboard, or runs "starkeep update dice --cloud --own-address"
  Then the bookmark opens the same page on "dice"'s own address
  And "dice" asks for a sign-in once more there
```

```gherkin
@cloud
Scenario: [APP-LIFE-310] A member who opens a bookmark of an app's old own address after the app moved back lands on the shared address
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "on an app's own address (CLOUD-RUN-078) > forwards a navigation to a shared-address app's pages on its name to the main address (APP-LIFE-292)"
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "on an app's own address (CLOUD-RUN-078) > answers 404 on a shared-address app's name for anything but a navigation to its pages"
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "on an app's own address (CLOUD-RUN-078) > answers 404 to a script's request with the cookies the member kept from the app's own address (APP-LIFE-292)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > an app on its own address > returns the probe app to the shared address, and the old address forwards a bookmark (APP-LIFE-292)"
  # Note: APP-LIFE-292 covers the move to an own address. APP-LIFE-293 covers a browser whose offline changes still wait on the old address.
  Given "dice" moved from its own address back to the shared address on "cloud.example.com"
  And a member who keeps no offline copy of "dice" holds a bookmark of "https://dice.cloud.example.com/apps/dice/scores?week=3"
  When the member opens the bookmark
  Then the browser lands on "https://cloud.example.com/apps/dice/scores?week=3"
  And every other request from the browser to "https://dice.cloud.example.com/" finds nothing, whatever cookies the browser kept there
```

```gherkin
@cloud
Scenario: [APP-LIFE-312] A cloud operator who moves an offline-ready app to the shared address learns first that other apps can read members' copies
  # Intent: confirmed
  # Review: apps/admin-web/__tests__/cloud-apps-section.test.tsx › "an app's own address (STA-95)" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: apps/admin-web/__tests__/cloud-apps-section.test.tsx › "an app's own address (STA-95) > asks before moving an offline-ready app to the shared address, and moves only on Move (APP-LIFE-312)"
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "a move to the shared address of an app that keeps offline copies (APP-LIFE-312) > says other apps can read the copies, and moves nothing on a no"
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "a move to the shared address of an app that keeps offline copies (APP-LIFE-312) > moves the app on a yes"
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "a move to the shared address of an app that keeps offline copies (APP-LIFE-312) > needs --yes without a terminal, and moves with it"
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "a move to the shared address of an app that keeps offline copies (APP-LIFE-312) > asks when the update adds the offline flag in the same command"
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "a move to the shared address of an app that keeps offline copies (APP-LIFE-312) > asks nothing when the person declines the update that adds the flag"
  # Test: apps/admin-web/__tests__/cloud-apps-section.test.tsx › "an app's own address (STA-95) > asks when the cloud runs the offline flag that the folder drops (APP-LIFE-312)"
  # Test: apps/admin-web/__tests__/cloud-apps-section.test.tsx › "an app's own address (STA-95) > moves at once when only the folder adds the offline flag (APP-LIFE-312)"
  # Note: A dashboard move deploys nothing, so the app keeps the manifest the cloud runs. A command that updates the app and moves it keeps the manifest the update deploys.
  Given "dice" has its own address
  And "dice" asks for an offline copy once the move is done
  When the cloud operator chooses "Use shared address" for "dice" in the dashboard, or runs "starkeep update dice --cloud --shared-address"
  Then the dashboard or the command says "Other apps on the shared address can read members' offline copies." and asks before the move
  And "dice" moves only after the cloud operator agrees, or "--yes" was given
```

```gherkin
@cloud
Scenario: [APP-LIFE-302] A cloud operator returns an app to the deployment's default address after choosing one
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "a cloud app's return to the default address (APP-LIFE-302) > returns a named app to the deployment's default after its update"
  # Test: packages/admin-installer/__tests__/operations/set-cloud-app-address.test.ts › "setCloudAppAddressOp > returns an app to the default, which is its own address on a custom domain"
  # Coverage: partial. `packages/cli/__tests__/integration/cloud-commands.test.ts` › "a cloud app's return to the default address (APP-LIFE-302)" (integration, cloud) checks the run the flag starts; No tier-3 test drives the flag.
  # Note: The flag takes the same checks as "--own-address" when the default is an own address, so a Route53 record that hides the address refuses the move (APP-LIFE-300). Admin's cloud app menu offers no return to the default yet. "--own-address", "--shared-address" and "--default-address" exclude each other.
  Given the cloud operator chose the shared address for "dice" on a cloud whose default is an own address
  When the cloud operator runs "starkeep update dice --cloud --default-address"
  Then "dice" follows the deployment's default again and answers on "dice"'s own address
  And a later domain setup or removal moves "dice" with the default, as APP-LIFE-295 states
```

```gherkin
@cloud
Scenario: [APP-LIFE-300] A cloud operator cannot put an app on its own address while a Route53 record the cloud did not create holds that name
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-app.test.ts › "installCloudAppOp with an own address (STA-95) > refuses an own address that a Route53 record at <appId>.<domain> hides, before anything deploys"
  # Test: packages/admin-installer/__tests__/operations/install-cloud-app.test.ts › "installCloudAppOp with an own address (STA-95) > refuses a default own address that a Route53 record hides"
  # Test: packages/admin-installer/__tests__/operations/set-cloud-app-address.test.ts › "setCloudAppAddressOp > refuses a move to an own address that a Route53 record at <appId>.<domain> hides"
  # Coverage: partial. No tier-3 test writes such a record.
  # Note: A record at the app's own name outranks the domain's wildcard record, so the shared address's redirect would send members to whatever the record names. An install on the shared address goes ahead. Before the bootstrap update that lets the admin read the zone's records, the install skips the lookup. A domain hosted elsewhere is checked by whether the name points at the cloud instead (CLOUD-SETUP-176). A platform update that would move the app to its own address checks the same record, as APP-LIFE-301 states.
  Given the custom domain "cloud.example.com" lives in the account's Route53 zone, and the zone holds a CNAME at "dice.cloud.example.com" that the cloud did not create
  When the cloud operator installs "dice" in the cloud on its own address, or moves "dice" to its own address
  Then the install or the move is refused with a message that names the record and says to remove it
  And nothing deploys, and "dice" keeps the address it had
```

```gherkin
@cloud
Scenario: [APP-LIFE-301] A cloud operator whose platform update would move an app onto an own address that a Route53 record hides is told which record to remove
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp and apps' addresses (APP-LIFE-294, APP-LIFE-295) > keeps an app off an own address that a Route53 record hides, moves the others, and fails naming the app (APP-LIFE-301)"
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp and apps' addresses (APP-LIFE-294, APP-LIFE-295) > moves apps without the lookup when the admin's role cannot read the zone's records"
  # Test: packages/admin-installer/__tests__/own-address-sync.test.ts › "the platform's sync (APP-LIFE-294, APP-LIFE-295) > keeps an app off an own address that a record hides, and names it, while the others move (APP-LIFE-301)"
  # Coverage: partial. No test drives the second update after the record is gone, and no tier-3 test writes such a record.
  # Note: Decided on 2026-12-03 (decision log, "STA-141 (#256) · fix-256 · own-address sync and hidden records"). The update fails because it leaves the move it owes undone, and the cloud data server stays installed. An app already on its own address keeps it, and the update does not look its name up. An app on an own address under a domain the update removed moves to the shared address. Before the bootstrap update that lets the admin read the zone's records, the update skips the lookup.
  Given the custom domain "cloud.example.com" lives in the account's Route53 zone, and the zone holds a CNAME at "dice.cloud.example.com" that the cloud did not create
  And "dice" follows the default address or chose its own address, and does not answer on "dice.cloud.example.com" yet
  When the cloud operator updates the platform, or sets up or applies the custom domain, and the update moves apps to their own addresses
  Then "dice" answers on the shared address, and the other apps move as APP-LIFE-294 and APP-LIFE-295 state
  And the update fails with a message that the cloud data server is installed, names "dice" and the record, and says to remove the record and update the cloud
  When the cloud operator removes the record and updates the cloud again
  Then "dice" moves to "dice.cloud.example.com"
```

```gherkin
@cloud
Scenario: [APP-LIFE-293] A member's offline changes made on an app's old address reach the cloud after the app moves to a new address
  # Intent: confirmed
  # Test: packages/app-client/__tests__/shell/shell.spec.ts › "moves the changes waiting on the old address to the cloud, then lands on the same page at the new one (APP-LIFE-293)"
  # Test: packages/app-client/__tests__/shell/shell.spec.ts › "moves the waiting changes while the cloud still takes them, though the browser's clock puts the move over 30 days ago (APP-LIFE-293)"
  # Test: packages/app-client/__tests__/shell/shell.spec.ts › "moves the waiting changes after a round that fails once, though the browser's clock puts the move over 30 days ago (APP-LIFE-293)"
  # Test: packages/app-client/__tests__/shell-moving.test.ts › "drainForMove > leaves once the changes moved, without discarding (APP-LIFE-293)"
  # Test: packages/app-client/__tests__/shell-moving.test.ts › "drainForMove > moves the changes first, though the browser's clock puts the window behind it (APP-LIFE-293)"
  # Test: packages/app-client/__tests__/shell-runtime.test.ts › "a retired origin > serves the moving page on a navigation once the edge answers (APP-LIFE-293)"
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "a moved app > keeps the cookies of the drain's two requests on a main address inside the window"
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "a moved app > passes the drain on an old own address inside the window, with the own address's cookies"
  # Coverage: partial. The browser test moves the fixture between two local origins whose server answers the address route itself; the edge's rules have unit tests of their own. A run on a real custom domain waits for PR 10's tier-3 test.
  # Note: After 30 days the changes still waiting there are lost (APP-LIFE-317).
  Given a member made changes in an offline-ready app's copy that had not reached the cloud
  And the cloud operator then moved the app to another address
  When the member opens the app's old address with the network up, within 30 days of the move
  Then the browser shows "Moving <app name> to its new address" while the changes reach the cloud
  And the browser then lands on the same page at the new address, where the app shows the changes
```

```gherkin
@cloud
Scenario: [APP-LIFE-313] A member who opens a moved app's old address with no network keeps working in the copy there
  # Intent: confirmed
  # Test: packages/app-client/__tests__/shell/shell.spec.ts › "keeps the old address's pages and copy working with no network after the move (APP-LIFE-313)"
  # Test: packages/app-client/__tests__/shell-runtime.test.ts › "a retired origin > serves the cached shell on a navigation with no network, so the old copy keeps working (APP-LIFE-313)"
  # Note: The changes move at the member's next visit to the old address with the network up, within 30 days of the move (APP-LIFE-293).
  Given a member used an offline-ready app on its old address before the cloud operator moved the app
  When the member opens the old address with no network
  Then the app's pages load with the rows and records the member had there
  And the changes the member makes wait in that copy
```

```gherkin
@cloud
Scenario: [APP-LIFE-314] A member whose changes cannot leave a moved app's old address yet can try again, and keeps the changes
  # Intent: confirmed
  # Test: packages/app-client/__tests__/shell/shell.spec.ts › "keeps the waiting changes on the old address when the cloud refuses them, and moves them on Try again (APP-LIFE-314)"
  # Test: packages/app-client/__tests__/shell-moving.test.ts › "drainForMove > offers Try again and keeps the changes after a failed round inside the window (APP-LIFE-314)"
  # Coverage: partial. The browser test has the cloud refuse the changes; a cloud that does not answer ends at the sign-out's 30-second deadline, which ACCESS-243's tests cover.
  Given a member made changes in an offline-ready app's copy on its old address that had not reached the cloud
  And the cloud operator moved the app within the last 30 days
  When the member opens the old address, and the cloud refuses the changes or does not answer
  Then the browser shows "Your changes could not move yet." and "Try again"
  And the changes stay in the browser's copy on the old address
```

```gherkin
@cloud
Scenario: [APP-LIFE-315] A member whose session on a moved app's old address ended signs in there, and the changes then reach the cloud
  # Intent: confirmed
  # Test: packages/app-client/__tests__/shell/shell.spec.ts › "asks a member whose session on the old address ended to sign in there, then moves the changes (APP-LIFE-315)"
  # Test: packages/app-client/__tests__/shell-moving.test.ts › "drainForMove > asks a signed-out member to sign in inside the window (APP-LIFE-315)"
  # Test: packages/app-client/__tests__/shell-runtime.test.ts › "a retired origin > answers the sign-in page with the moving page once the check the last navigation started has recorded the move (APP-LIFE-315)"
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "a moved app > lets a drain's sign-in stay on a main address inside the window, and forwards any other"
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "a moved app > passes the sign-in routes on an old own address inside the window, with host mode own"
  # Coverage: partial. The browser test signs in through the fixture's stand-in for the broker's sign-in and checks that the changes reach the cloud and the browser lands on the new address; it does not check the heading during the move, and APP-LIFE-293's test checks that the app shows the changes there. The test also accepts a landing on the app's sign-in page at the new address, which is what the member gets when the app's signed-out path left for its sign-in page before the worker recorded the move.
  Given a member made changes in an offline-ready app's copy that had not reached the cloud
  And the member's session for the app on the old address ended
  And the cloud operator moved the app within the last 30 days
  When the member opens the app's old address with the network up
  Then the browser shows "Sign in to move your changes." and "Sign in"
  And after the member signs in, the browser shows "Moving <app name> to its new address" while the changes reach the cloud
  And the browser then lands on the same page at the new address, where the app shows the changes
```

```gherkin
@cloud
Scenario: [APP-LIFE-316] A member whose browser kept a moved app's pages for offline use, with no waiting changes, lands on the new address
  # Intent: confirmed
  # Test: packages/app-client/__tests__/shell/shell.spec.ts › "lands a browser with no waiting changes on the new address, and keeps nothing on the old one (APP-LIFE-316)"
  # Test: packages/app-client/__tests__/shell-runtime.test.ts › "a retired origin > records the new address after a navigation and tells the pages, when the edge names another origin (APP-LIFE-316)"
  # Test: packages/app-client/__tests__/shell/shell.spec.ts › "lands on the page the member opened, not the page the member left, when the worker learns of the move during that navigation (APP-LIFE-316, STA-294)"
  # Test: packages/app-client/__tests__/shell-runtime.test.ts › "a retired origin > tells the pages of the move only once the navigation's new page exists, so the page it replaces never reloads (STA-294)"
  # Test: packages/app-client/__tests__/shell-runtime.test.ts › "a retired origin > tells the app's other tabs of the move too, once the navigation's new page exists (STA-294)"
  # Test: packages/app-client/__tests__/shell-runtime.test.ts › "a retired origin > tells the open pages after ten seconds when the navigation's new page never runs, as after the member stopped it (STA-294)"
  # Test: packages/app-client/__tests__/browser-shell-register.test.ts › "registerShellWorker > reloads once when the worker's answer to the page and its message to every page both arrive (STA-294)"
  # Coverage: partial. The browser test checks that origin A keeps no worker and no cache of the app; it does not inspect the origin's file system for the copy.
  # Note: Without this, the browser would keep showing the old address's stored pages after the move.
  Given a member opened an offline-ready app online before the cloud operator moved the app, and every change reached the cloud
  When the member opens the app's old address with the network up
  Then the browser lands on the same page at the new address within a few seconds
  And the browser keeps no copy of the member's data on the old address
```

```gherkin
@cloud
Scenario: [APP-LIFE-317] A member who opens a moved app's old address more than 30 days after the move lands on the new address, without the changes that waited there
  # Intent: confirmed
  # Test: packages/app-client/__tests__/shell/shell.spec.ts › "deletes the changes still waiting on the old address more than 30 days after the move, and lands on the new one (APP-LIFE-317)"
  # Test: packages/app-client/__tests__/shell-moving.test.ts › "drainForMove > discards only after a drain that keeps the changes fails past the window (APP-LIFE-317)"
  # Coverage: partial. The browser test has the stand-in cloud refuse the changes, as the edge refuses the drain after the window; the edge's rule has unit tests of its own.
  # Note: The owner's answer to F4 (option 1, 2026-12-05) keeps waiting changes for 30 days after a move (APP-LIFE-293); after that they are lost.
  # Note: The browser deletes the changes only after one more try to move them fails, so a browser whose clock runs ahead of the cloud's loses nothing the cloud still takes (APP-LIFE-293).
  Given a member made changes in an offline-ready app's copy that had not reached the cloud
  And the cloud operator moved the app more than 30 days ago
  When the member opens the app's old address with the network up
  Then the browser lands on the same page at the new address
  And the browser keeps no copy of the member's data on the old address
  And the cloud holds none of the changes that waited there
```

```gherkin
@cloud
Scenario: [APP-LIFE-383] A member whose app moved shortly before the platform update that removes the old own-address store still moves the waiting changes
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp and apps' addresses (APP-LIFE-294, APP-LIFE-295) > the update of a cloud that holds the old own-address store (CLOUD-SETUP-380) > carries each open drain window from the old edge into the map, drops the store, and leaves every app's address (APP-LIFE-383)"
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp and apps' addresses (APP-LIFE-294, APP-LIFE-295) > the update of a cloud that holds the old own-address store (CLOUD-SETUP-380) > keeps the open drain windows through a first install that stops before the registry's upgrade, and records them at the second (APP-LIFE-383)"
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "a moved app > passes the drain on an old own address inside the window, with the own address's cookies"
  # Coverage: partial. The F142 rehearsal on 2026-12-16 (run log, manual row on c962a513) checked by hand that the edge kept the moved app's drain window, 30 days from the move, on all three hosts after the update. No test moves a browser's waiting changes across the update.
  # Note: The 30 days count from the move, not from the update (APP-LIFE-317). CLOUD-SETUP-380 covers the update itself.
  Given a member made changes in an offline-ready app's copy that had not reached the cloud
  And the cloud operator moved the app to another address 10 days ago
  And the cloud operator then updated the platform, which removed the old own-address store
  When the member opens the app's old address with the network up
  Then the browser shows "Moving <app name> to its new address" while the changes reach the cloud
  And the browser then lands on the same page at the new address, where the app shows the changes
```

```gherkin
@cloud
Scenario: [APP-LIFE-384] A cloud operator whose cloud still holds the old own-address store is told to update the platform before installing a web app or moving one
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-app.test.ts › "installCloudAppOp with an own address (STA-95) > refuses a web app on a cloud that still holds the old own-address store, before anything deploys"
  # Test: packages/admin-installer/__tests__/operations/set-cloud-app-address.test.ts › "setCloudAppAddressOp > refuses on a cloud that still holds the old own-address store, before any change"
  # Note: The old store is the CloudFront key value store of CLOUD-SETUP-380. A newer starkeep keeps the address map in the edge's code, which the platform update brings, so an install before the update would record an address that the edge never learns.
  Given the cloud's AWS account holds the key value store "sk1-own-addresses", because the cloud's last platform update predates the change of own addresses
  And the cloud operator's starkeep includes the change
  When the cloud operator installs "dice", or moves "dice" to another address
  Then the command stops before it changes anything, and says "This cloud predates the current own addresses. Update the platform first: starkeep update --all."
  And every app answers on the address it had before
```

```gherkin
@cloud
Scenario: [APP-LIFE-385] A cloud operator whose cloud's edge holds no room for another web app cannot install one
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-app.test.ts › "installCloudAppOp with an own address (STA-95) > an edge whose address map has no room (F141, APP-LIFE-385) > refuses an asked-for own address before anything deploys"
  # Test: packages/admin-installer/__tests__/operations/install-cloud-app.test.ts › "installCloudAppOp with an own address (STA-95) > an edge whose address map has no room (F141, APP-LIFE-385) > refuses an app that follows the default or asks for the shared address, before anything deploys"
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp and apps' addresses (APP-LIFE-294, APP-LIFE-295) > the edge's room for the web apps > refuses the deploy before it changes anything when the web apps leave no room for their moves"
  # Test: packages/admin-installer/__tests__/edge-address-map.test.ts › "the room for web apps (F141, APP-LIFE-385) > keeps room for every map the apps can reach: on either address, each moved now"
  # Note: The edge keeps the address map inside its functions, which CloudFront caps at 10 KB (STA-409). Every web app takes room on either address, and keeps room for a move, so a later move or platform update never runs out. The room holds at least 23 apps when every id has 63 characters, and about 110 with 8-character ids.
  Given the cloud answers on "cloud.example.com", and its edge holds no room for another web app
  When the cloud operator installs "dice", with or without choosing an address
  Then the install stops before it changes anything
  And the install says "dice was not installed, and nothing changed. The cloud's edge has no room for more web apps. This limit was anticipated. Contact the maintainer, or file an issue at https://github.com/starkeep-org/starkeep-core/issues, and the maintainers will resolve it. As a quick workaround, uninstall a web app."
  And every installed app keeps its address, and can still move between its own and the shared address
```

```gherkin
@cloud
Scenario: [APP-LIFE-386] A cloud operator who moves an app while a platform update runs finds the app on its new address after both finish
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp and apps' addresses (APP-LIFE-294, APP-LIFE-295) > publishes the registry's map after the deploy, so an address recorded while Pulumi ran stays on the edge"
  # Coverage: partial. The test stands in for Pulumi's deploy and the edge.
  # Note: The edge's address map lives in two CloudFront functions that the platform update rebuilds from the addresses it read before its deploy (STA-409).
  Given the cloud answers on "cloud.example.com", and "dice" answers on the shared address
  And the cloud operator started a platform update on one computer
  When the cloud operator moves "dice" to its own address on another computer before the update's deploy ends
  And both commands finish
  Then "dice" answers on "dice.cloud.example.com"
```

```gherkin
@cloud
Scenario: [APP-LIFE-294] A cloud operator on a deployment with a custom domain finds apps installed earlier on their own addresses after the next platform update
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp and apps' addresses (APP-LIFE-294, APP-LIFE-295) > moves apps that follow the default onto own addresses once the domain is active, and names them"
  # Coverage: partial. `packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts` › "moves apps that follow the default onto own addresses once the domain is active, and names them" (unit, cloud).
  # Note: Each member signs in to "dice" once more on the new address, as APP-LIFE-292 states for a move.
  Given the cloud answers on "cloud.example.com"
  And "dice" was installed before own addresses existed, and the cloud operator never chose its address
  And this computer holds the folder of "dice" at the commit the cloud runs, built on @starkeep/app-client 0.16.0 or later
  When the cloud operator updates the platform
  Then "dice" answers on "dice.cloud.example.com"
  And members who open "dice" at "https://cloud.example.com/apps/dice/" land there
```

```gherkin
@cloud
Scenario: [APP-LIFE-295] A cloud operator who sets up or removes a custom domain finds that apps follow the new default unless the operator chose their address
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/own-address-sync.test.ts › "the platform's sync (APP-LIFE-294, APP-LIFE-295) > moves apps that follow the default onto own addresses after a domain setup, and keeps chosen ones"
  # Test: packages/admin-installer/__tests__/own-address-sync.test.ts › "the platform's sync (APP-LIFE-294, APP-LIFE-295) > keeps a site-only app on the shared address, and moves one that dropped its compute there (SITES-039)"
  # Test: packages/admin-installer/__tests__/own-address-sync.test.ts › "the platform's sync (APP-LIFE-294, APP-LIFE-295) > keeps every app's address when DNS cannot answer, and names the apps"
  # Test: packages/admin-installer/__tests__/own-address-sync.test.ts › "the platform's sync (APP-LIFE-294, APP-LIFE-295) > decides on the choice recorded when it writes, not when it started"
  # Test: packages/admin-installer/__tests__/own-address-sync.test.ts › "the platform's sync (APP-LIFE-294, APP-LIFE-295) > keeps an app off an own address that a record hides, and names it, while the others move (APP-LIFE-301)"
  # Test: packages/admin-installer/__tests__/own-address-sync.test.ts › "the platform's sync (APP-LIFE-294, APP-LIFE-295) > records nothing and moves nothing when every app already answers where it should"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > moves the probe app, which follows the default, to its own address under the second name (APP-LIFE-295)"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > removes the domain and returns to the cloudfront.net name"
  # Test: packages/admin-installer/__tests__/own-address-sync.test.ts › "the platform's sync (APP-LIFE-294, APP-LIFE-295) > moves apps that follow the default to the shared address after a domain removal, and keeps chosen ones (APP-LIFE-295)"
  Given "dice" uses the deployment's default address, and the cloud operator chose an own address for "notes" and the shared address for "chess"
  And this computer holds the folders of "dice" and "notes" at the commits the cloud runs, built on @starkeep/app-client 0.16.0 or later
  When the cloud operator sets up a custom domain, or removes it, and the update finishes
  Then "dice" moves to the new default: its own address under the domain after a setup, the shared cloudfront.net address after a removal
  And "notes" keeps an own address, and "chess" keeps the shared address
```

```gherkin
@cloud
Scenario: [APP-LIFE-340] A cloud operator who installs an app built on an app client from before own addresses finds it on the shared address, with the reason
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-app.test.ts › "installCloudAppOp with an own address (STA-95) > an app built on an app client from before own addresses (STA-392) > installs it on the shared address, keeps the choice, and says why (APP-LIFE-340)"
  # Test: packages/admin-installer/__tests__/own-address-sync.test.ts › "the platform's sync (APP-LIFE-294, APP-LIFE-295) > apps whose code cannot sign members in on an own address (STA-392) > keeps an app on an old app client on the shared address, whether it follows the default or chose its own (APP-LIFE-340)"
  # Coverage: partial. The deploy is a stand-in, so no test opens the web tile or signs a member in.
  # Note: The app client reads an own address's sign-in cookies from version 0.16.0. On an own address, an older app client sends members back to its Sign In page after every sign-in (the 2026-12-13 report).
  Given the cloud answers on the custom domain "cloud.example.com"
  And "photos" is built on @starkeep/app-client 0.12.0, and the cloud operator never chose its address
  When the cloud operator installs or updates "photos" in the cloud from its folder
  Then the output says "photos stays on the shared address: its @starkeep/app-client 0.12.0 predates 0.16.0."
  And the web tile's Open action opens "https://cloud.example.com/apps/photos/"
  And a member who signs in to "photos" there sees the app
```

```gherkin
@cloud
Scenario: [APP-LIFE-341] A cloud operator cannot give an own address to an app built on an app client from before own addresses
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-app.test.ts › "installCloudAppOp with an own address (STA-95) > an app built on an app client from before own addresses (STA-392) > refuses an own address before anything deploys, and exits with the reason (APP-LIFE-341)"
  # Test: packages/admin-installer/__tests__/operations/set-cloud-app-address.test.ts › "setCloudAppAddressOp > refuses an own address for an app on an app client from before own addresses, and changes nothing (APP-LIFE-341)"
  # Coverage: partial. The tests call the operations, not the command or admin-web's setting.
  Given the cloud answers on the custom domain "cloud.example.com"
  And "photos" is built on @starkeep/app-client 0.12.0, and this computer holds its folder at the commit the cloud runs
  When the cloud operator runs "starkeep update photos --cloud --own-address", or turns on "Own address" for "photos" in admin-web
  Then the cloud operator sees "photos cannot answer on its own address: its @starkeep/app-client 0.12.0 predates 0.16.0."
  And "photos" keeps answering at "https://cloud.example.com/apps/photos/"
```

```gherkin
@cloud
Scenario: [APP-LIFE-342] A cloud operator whose app cannot sign members in on its own address is warned at the next update that deploys, and moves it to the shared address on a yes
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-app.test.ts › "installCloudAppOp with an own address (STA-95) > an app built on an app client from before own addresses (STA-392) > leaves it on the own address it answers on, warns, and reports it (APP-LIFE-342)"
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp and apps' addresses (APP-LIFE-294, APP-LIFE-295) > leaves an app on an own address its app client cannot use where it is, warns, and reports it (APP-LIFE-342)"
  # Test: packages/admin-installer/__tests__/own-address-sync.test.ts › "the platform's sync (APP-LIFE-294, APP-LIFE-295) > apps whose code cannot sign members in on an own address (STA-392) > leaves an app on an own address its app client cannot use where it is, and names it (APP-LIFE-342)"
  # Test: packages/cli/__tests__/update-platform.test.ts › "applyPlatform: an app on an own address its code cannot serve (STA-392) > asks whether to move the app to the shared address, and moves it on yes (APP-LIFE-342)"
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "an app on an own address its app client cannot serve (STA-392) > asks after the app's update whether to move it, and moves it on a yes (APP-LIFE-342)"
  # Test: packages/cli/__tests__/own-address-offer.test.ts › "offerSharedAddress > asks once per app in one run, though the platform's sync and the app's install both report it"
  # Coverage: partial. The cloud runs are stand-ins, so no test opens the old address or signs a member in.
  # Note: The owner's answer to F101 on 2026-12-13: a move changes the address for every member, so the update asks first, and No is the default (APP-LIFE-344). An update that deploys nothing asks nothing; "starkeep update photos --cloud --redeploy-apps" deploys the folder again and asks. A run asks at most once about an app.
  Given "photos" answers on "photos.cloud.example.com", and the cloud operator never chose its address
  And "photos" is built on @starkeep/app-client 0.12.0
  When the cloud operator, at a terminal, runs an update that deploys: "starkeep update --platform" onto new platform code while this computer holds the folder of "photos" at the commit the cloud runs, or "starkeep update photos --cloud" with new commits in that folder
  Then the output says "Warning: photos's @starkeep/app-client 0.12.0 cannot sign members in on its own address: `starkeep update photos --cloud --shared-address` moves it."
  And the command asks "Move photos to the shared address? [y/N]"
  When the cloud operator answers "y"
  Then a member who opens "https://photos.cloud.example.com/apps/photos/" lands on "https://cloud.example.com/apps/photos/" and can sign in there
```

```gherkin
@cloud
Scenario: [APP-LIFE-344] A cloud operator who does not answer yes keeps an app on its own address, though its app client cannot sign members in there
  # Intent: unclear
  # Test: packages/cli/__tests__/update-platform.test.ts › "applyPlatform: an app on an own address its code cannot serve (STA-392) > leaves the app where it is when the operator presses Enter, or no terminal can answer (APP-LIFE-344)"
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "an app on an own address its app client cannot serve (STA-392) > leaves the app where it is on Enter, and without a terminal (APP-LIFE-344)"
  # Coverage: partial. The cloud runs are stand-ins, so no test opens the app's address.
  # Note: "--yes" and "--json" leave the app where it is too, since nobody answered the question.
  Given "photos" answers on "photos.cloud.example.com" and is built on @starkeep/app-client 0.12.0
  When the cloud operator runs an update that deploys, as in APP-LIFE-342, and presses Enter at the question or runs the update without a terminal
  Then the output says "Not moved: photos." when the operator pressed Enter
  And "photos" keeps answering at "https://photos.cloud.example.com/apps/photos/"
  And the warning names "starkeep update photos --cloud --shared-address"
```

```gherkin
@cloud
Scenario: [APP-LIFE-345] A cloud operator who updates an app onto a current app client keeps it on its own address, with no warning
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-app.test.ts › "installCloudAppOp with an own address (STA-95) > an app built on an app client from before own addresses (STA-392) > judges the app client that the dependency install brings, not the one installed before"
  # Coverage: partial. The dependency install and the deploy are stand-ins, and the test reads the operation's report, not the command's question.
  # Note: The update installs the folder's dependencies before it builds, so the app client that the install brings is the one the cloud runs.
  Given "photos" answers on "photos.cloud.example.com" on @starkeep/app-client 0.12.0
  And the cloud operator pulled a commit of "photos" that moves it to @starkeep/app-client 0.17.0, and has not installed its dependencies since
  When the cloud operator updates "photos" in the cloud
  Then the output shows no warning about the app client, and the command asks no question
  And "photos" keeps answering at "https://photos.cloud.example.com/apps/photos/"
```

```gherkin
@cloud
Scenario: [APP-LIFE-343] A cloud operator whose platform update cannot check an app's code finds the app on the shared address, with the command that moves it
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp and apps' addresses (APP-LIFE-294, APP-LIFE-295) > keeps an app whose code this computer cannot check on the shared address, and says how to move it (APP-LIFE-343)"
  # Test: packages/admin-installer/__tests__/own-address-sync.test.ts › "the platform's sync (APP-LIFE-294, APP-LIFE-295) > apps whose code cannot sign members in on an own address (STA-392) > keeps an app it cannot check on the shared address, and names the command that checks it (APP-LIFE-343)"
  # Coverage: partial. The folder lookup is a stand-in in these tests; `packages/admin-installer/__tests__/own-address-readiness.test.ts` covers it.
  Given the cloud answers on the custom domain "cloud.example.com"
  And "dice" answers on the shared address, and the cloud operator never chose its address
  And this computer holds no folder of "dice" at the commit the cloud runs
  When the cloud operator updates the platform from this computer
  Then the output says "dice stays on the shared address until `starkeep update dice --cloud` checks its code."
  And "dice" keeps answering at "https://cloud.example.com/apps/dice/"
```

```gherkin
@cloud
Scenario: [APP-LIFE-1255] A cloud operator who moves an app with offline projects to the shared address learns first that other apps can read other people's entries there
  # Intent: confirmed
  # Note: APP-LIFE-312 states the question for an app without shared tables in the copy.
  Given an app has its own address, and its offline copy keeps the entries of the member's groups
  When the cloud operator chooses "Use shared address" for the app
  Then the dashboard or the command says that other apps on the shared address can read members' offline copies, with the entries that other people added
  And the app moves only after the cloud operator agrees
```

```gherkin
@cloud
Scenario: [APP-LIFE-1256] A member's offline changes to a project reach its people after the app moved to another address
  # Intent: confirmed
  # Note: APP-LIFE-293 and APP-LIFE-317 state the 30 days and what happens after them.
  Given a member changed a task of a project in an app's offline copy without a connection
  And the cloud operator moved the app to another address ten days ago
  When the member opens the old address with a connection
  Then the people in the project find the change
  And the browser lands on the new address, where the app shows the project
  And the browser keeps no entry of the project on the old address
```

### The account's apps after a cloud install

```gherkin
@cloud
Scenario: [APP-LIFE-320] A member whose account may use all apps uses an app installed after the choice
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-auth.test.ts › "an app that the member's account may not use > serves the apps on the member's list, and members whom nobody limited"
  # Coverage: partial. No test installs an app after the choice.
  Given a member's account may use all apps
  When a cloud operator installs Planner in the cloud and the member signs in to Planner
  Then Planner shows the member's own data
```

```gherkin
@cloud
Scenario: [APP-LIFE-321] A member limited to chosen apps cannot use a newly installed app until a cloud operator adds it
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-sign-in.test.ts › "an account that may not use the app > gets the refusal and no session, and may sign in with another account (ACCESS-264)"
  # Coverage: partial. No test installs an app after the choice.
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
  # Test: apps/admin-web/__tests__/users-section.test.tsx › "an account's apps > [APP-LIFE-322] count and list installed apps only, and may be none"
  # Test: packages/operator/__tests__/integration/account-apps.test.ts › "the apps an operator can choose > [APP-LIFE-322] are the installed ones by name, phone-only ones included, without the platform's own"
  # Note: A mobile-only app is an app registered for phones with no cloud compute.
  Given Photos is installed in the cloud and Planner is registered for phones only
  And Probe was uninstalled from the cloud
  When the cloud operator opens "Edit apps" on a member's row in the Cloud Users section
  Then the dialog lists Photos and Planner
  And the dialog does not list Probe
```

## Uninstalling apps

### On this computer

```gherkin
@local
Scenario: [APP-LIFE-138] A local operator learns from the uninstall dialog that the app's data stays, and how to delete it
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/kept-app-data.test.tsx › "the uninstall dialog > says the app's own data stays, the files it added to Drive stay, and how to delete the data"
  # Coverage: partial. The test renders the dialog alone; no test opens it from a stopped app's card.
  Given "dice" is installed on this computer and stopped
  When the local operator chooses Uninstall on its card
  Then a dialog titled "Uninstall Dice?" says "Uninstall stops Dice and removes its access to your data."
  And the dialog says Dice's own data stays on this machine and reinstalling brings it back
  And the dialog says "Files Dice added to Drive stay."
  And the dialog says to choose Delete data on its card after uninstalling to delete the data
  And the dialog asks for no typed confirmation
```

```gherkin
@local
Scenario: [APP-LIFE-139] A local operator who uninstalls an app finds it Not installed with Data kept, and its credentials file gone
  # Intent: confirmed
  Given "dice" is installed on this computer and stopped
  When the local operator confirms the uninstall
  Then the card reads Not installed, with a "Data kept" badge
  And the app's credentials file is gone
```

```gherkin
@local
Scenario: [APP-LIFE-198] An app developer whose app was uninstalled finds its old credentials refused
  # Intent: confirmed
  Given the app developer's app "dice" was installed on this computer and then uninstalled
  When "dice" reads or writes data with its old credentials
  Then the app's reads and writes are refused
```

```gherkin
@local
Scenario: [APP-LIFE-140] A local operator cannot uninstall an app while it runs
  # Intent: confirmed
  Given "dice" runs on this computer
  When the local operator opens the card's menu
  Then Uninstall is disabled, and hovering says "Stop the app before uninstalling"
```

```gherkin
@local
Scenario: [APP-LIFE-141] A local operator still finds an uninstalled app's common records in Drive
  # Intent: confirmed
  # Note: The rules for the uninstalled app's labels belong to common-data.md (SHARED-083, SHARED-084).
  Given "dice" wrote common records that Drive shows
  When the local operator uninstalls "dice"
  Then Drive still shows the records
```

```gherkin
@local
Scenario: [APP-LIFE-142] A local operator who reinstalls an app gets its kept data back, and the consent dialog says so with the counts
  # Intent: confirmed
  Given an earlier uninstall of "dice" kept 12 rows on this computer
  When the local operator clicks Install on the "dice" card
  Then the consent dialog says "This install brings back Dice's kept data" and "An earlier uninstall kept 12 rows on this machine. Dice gets them back."
  When the local operator approves the install and starts "dice"
  Then "dice" shows the data from its 12 rows
  And the card no longer shows "Data kept"
```

```gherkin
@local
Scenario: [APP-LIFE-143] A local operator who cancels the uninstall dialog uninstalls nothing
  # Intent: confirmed
  Given the uninstall dialog for "dice" is open
  When the local operator clicks Cancel
  Then the card still reads Installed
  And "dice" starts and works as before
```

```gherkin
@local
Scenario: [APP-LIFE-144] A local operator sees an error when the local data server does not answer an uninstall
  # Intent: confirmed
  Given the local data server stopped answering after the dashboard loaded
  When the local operator confirms the uninstall of "dice"
  Then the dashboard shows the uninstall's error
  And the card still reads Installed after the server comes back
```

```gherkin
@local
Scenario: [APP-LIFE-145] A local operator keeps a card with Delete data for kept data whose app folder is gone
  # Intent: confirmed
  Given an uninstall of "dice" kept its data
  And no registered folder holds "dice" any more
  When the local operator opens the dashboard
  Then the Local section shows a "dice" card with the "Data kept" badge
  And the card offers Delete data
```

```gherkin
@local
Scenario: [APP-LIFE-231] A local operator who uninstalls from the terminal keeps the app's data on this computer
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "uninstall > keeps the data, shows it as kept, and drops the mark to run (APP-LIFE-231)"
  # Coverage: partial. The stand-in keeps no data, so no test shows "kept data".
  # Note: A reinstall brings the kept rows back (APP-LIFE-142).
  Given "dice" is installed on this computer
  When the local operator runs "starkeep uninstall dice --local"
  Then the output says "Uninstalled dice. Its data stays on this computer."
  And "starkeep list" shows "kept data" for "dice"
  And a later "starkeep start" with no names leaves "dice" stopped, even when it was marked to run
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-1004] A local operator who reinstalls an app gets its shared entries back, and the changes that waited reach the cloud
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/shared-entries.test.ts › "an app on a computer without a connection > keeps its copy and what waits through an uninstall (APP-LIFE-1004)"
  # Note: The uninstall keeps the shared entries as it keeps the app's own rows (APP-LIFE-138), and "Delete data" alone removes them (APP-LIFE-1012). An uninstalled app no longer syncs, so a member who loses the app meanwhile keeps the entries on this computer until a reinstall with a sync (APP-LIFE-1013), or until "Delete data".
  Given an app on this computer holds shared entries, and two changes to them have not reached the cloud
  And the computer has no connection
  When the local operator uninstalls the app and installs it again
  Then the app shows the shared entries with the two changes
  When the computer reaches the cloud
  Then every user of the app sees the two changes
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-1015] A local operator who reinstalls an app during a sync goes on seeing the newest shared entries
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/shared-entries.test.ts › "an app on a computer without a connection > shows the newest entry after a reinstall during a sync, whose late answer changes nothing (APP-LIFE-1015)"
  # Test: packages/storage-sqlite/__tests__/shared-sync.test.ts › "an answer > changes nothing when a later answer has arrived before it"
  Given the computer asked the cloud for the shared entries of an app, and the cloud's answer with a todo named "Rice" is still on its way
  And another member renamed the todo to "Rye" after that
  When the local operator uninstalls the app and installs it again, and the new install syncs before the late answer arrives
  Then the app shows "Rye", also after the late answer
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-1017] A local operator who reinstalls an app during its first sync gets every shared entry
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-data-routes.test.ts › "the copy on a signed-in computer > holds every older entry after a reinstall between two parts of the first sync (APP-LIFE-1017)"
  # Note: One answer of the cloud holds at most 1,000 entries, so the first sync of 2,500 entries takes three answers.
  Given an app has 2,500 shared entries in the cloud, and the first sync of the computer has brought 1,000 of them
  When the local operator uninstalls the app and installs it again, and an answer to the earlier install arrives during the new sync
  Then the app shows all 2,500 entries after the new sync, without another step by the local operator
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-1012] A local operator who chooses Delete data removes the computer's copy of an app's shared entries
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/shared-entries.test.ts › "an app on a computer without a connection > loses its copy and what waits by Delete data, and the cloud loses nothing (APP-LIFE-1012)"
  # Test: apps/admin-web/__tests__/kept-app-data.test.tsx › "an app whose data an uninstall kept > counts the changes to shared entries that the deletion loses (APP-LIFE-1012)"
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "uninstall > counts the changes to shared entries that the deletion loses (APP-LIFE-1012)"
  # Note: "starkeep uninstall <app> --local --delete-data" says "1 change to <app>'s shared entries has not reached the cloud. The deletion loses it." before it asks for the app id.
  Given an uninstall of an app kept its shared entries on this computer, and one change to them has not reached the cloud
  When the local operator chooses Delete data on the card
  Then the dialog says "1 change to shared entries has not reached the cloud."
  When the local operator confirms the deletion
  Then this computer holds no shared entry of the app and no waiting change
  And the entries in the cloud stay
  And after a reinstall and a sync, the app shows the shared entries from the cloud
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-1013] A member who lost an app while it was uninstalled on the computer finds its shared entries gone after a reinstall and a sync
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-data-routes.test.ts › "the copy on a signed-in computer > meets the person's rights of today after an uninstall and a reinstall (APP-LIFE-1013)"
  # Note: The cloud judges a waiting change by the member's rights and the table's rule when the change arrives.
  Given an uninstall of an app kept its shared entries on a member's computer, and a renamed todo has not reached the cloud
  And a cloud operator then removed the app from the member's apps
  When the app is installed on the computer again and the computer reaches the cloud
  Then the app shows no shared entry and says that the member's account may not use the app
  And no other user of the app sees the new name
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-1011] A member's computer drops the old shared entries after a cloud operator deleted the app's data and installed the app again
  # Intent: confirmed
  # Note: The cloud holds the true entries, so deleted entries never come back from a computer's copy. A waiting change to a deleted entry goes to the app's list of refused changes (APP-DATA-984). An entry that the member added and that still waited goes to the cloud.
  Given a member's computer holds the shared entries of an app
  And a cloud operator uninstalled the app from the cloud, deleted its data and installed it again
  When the computer reaches the cloud
  Then the app on the computer shows the entries that the cloud holds now, and none of the deleted ones
  And no other user of the app sees a deleted entry again
```

```gherkin
@local
Scenario: [APP-LIFE-232] A local operator who uninstalls an app that is not installed here is told so
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "uninstall > says an app is not installed here (APP-LIFE-232)"
  Given "dice" is not installed on this computer
  When the local operator runs "starkeep uninstall dice --local"
  Then the output says "dice is not installed on this computer."
  And the command exits with status 1
```

### Deleting kept data on this computer

```gherkin
@local @cloud
Scenario: [APP-LIFE-146] A local operator sees in Delete data the rows and files it removes, and whether the cloud holds a copy
  # Intent: confirmed
  Given an uninstall of "dice" kept its data
  When the local operator chooses Delete data on the card
  Then the dialog says "This machine holds" the row count and the file count and size
  And the dialog says whether the cloud holds a full copy, a copy missing recent changes, or no copy
```

```gherkin
@local
Scenario: [APP-LIFE-147] A local operator deletes kept data only after typing the app id
  # Intent: confirmed
  Given the Delete data dialog for "dice" is open
  Then the Delete data button is disabled
  When the local operator types "dice"
  Then the Delete data button is enabled
  When the local operator clicks Delete data
  Then the card no longer shows "Data kept"
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-148] A local operator learns that a reinstall downloads the cloud copy again, and it does
  # Intent: confirmed
  # Note: When this computer holds changes it had not synced, the dialog says "The cloud copy is missing recent changes" and that the deletion loses them. The download belongs to sync.md.
  Given this computer synced all of "dice"'s data to the cloud, and "dice" stays installed in the cloud
  When the local operator opens Delete data for "dice" on this computer
  Then the dialog says the cloud held all of the data at the last sync, and reinstalling downloads it again while Dice is installed in the cloud
  When the local operator deletes the data and reinstalls "dice" on this computer
  Then "dice" shows its data again after the next sync
```

```gherkin
@local
Scenario: [APP-LIFE-149] A local operator without a cloud copy learns the deletion is permanent
  # Intent: confirmed
  Given this computer never synced "dice"'s data to the cloud
  When the local operator opens Delete data for "dice"
  Then the dialog says "The deletion is permanent" and that no cloud copy can restore the data
```

```gherkin
@local
Scenario: [APP-LIFE-150] A local operator cannot delete the data of an app that is installed
  # Intent: confirmed
  Given "dice" is installed on this computer
  When the local operator opens the card's menu
  Then the menu offers no Delete data
  And Delete data from a tab whose status is stale is refused, and "dice" keeps its data
```

```gherkin
@local
Scenario: [APP-LIFE-151] A local operator who deletes kept data finds the reinstalled app empty
  # Intent: confirmed
  Given the local operator deleted the kept data of "dice", which had no cloud copy
  When the local operator installs and starts "dice"
  Then the consent dialog shows no kept-data note
  And "dice" shows none of its old data
```

```gherkin
@local
Scenario: [APP-LIFE-152] A local operator whose deletion fails part-way keeps the Data kept card, and a retry finishes it
  # Intent: confirmed
  Given a Delete data run for "dice" failed part-way
  When the local operator looks at the dashboard
  Then the dialog shows "Delete failed" with the error
  And the card still shows "Data kept" with Delete data
  When the local operator runs Delete data again
  Then the card no longer shows "Data kept"
```

```gherkin
@local
Scenario: [APP-LIFE-233] A local operator deletes an app's data from the terminal only after typing its id
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "uninstall > asks for the id before it changes anything, then uninstalls and deletes the data (APP-LIFE-233)"
  # Coverage: partial. The stand-in keeps no data, so the test sees the "kept no data" line.
  # Note: "--yes" deletes without the question. The same flag deletes the data an earlier uninstall kept. An app that kept no data gets "dice kept no data on this computer." instead of the deletion line.
  Given "dice" is installed on this computer
  When the local operator runs "starkeep uninstall dice --local --delete-data" in a terminal
  Then the command asks "Type dice to delete its data on this computer:" before it changes anything
  When the local operator types "dice"
  Then the output says "Uninstalled dice." and then "Deleted dice's data on this computer."
  And "starkeep list" shows "dice" as "not installed", with no kept data
```

```gherkin
@local
Scenario: [APP-LIFE-234] A local operator who types a different id changes nothing
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "uninstall > changes nothing when the typed id does not match (APP-LIFE-234)"
  Given "starkeep uninstall dice --local --delete-data" asks for the app id
  When the local operator types anything other than "dice"
  Then the output says "Nothing changed: the typed id did not match, so dice stays installed with its data."
  And the command exits with status 1
  And "starkeep list" still shows "dice" installed
```

### In the cloud

```gherkin
@cloud
Scenario: [APP-LIFE-153] A cloud operator who uninstalls from the terminal removes the app, keeps its data, and learns how to delete it
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "uninstall with a cloud target > removes the app from the cloud and keeps its data (APP-LIFE-153)"
  # Coverage: partial. `packages/cli/__tests__/integration/cloud-commands.test.ts` › "removes the app from the cloud and keeps its data (APP-LIFE-153)" (integration, local, with a stand-in for the cloud run). The test checks the run, and no test checks the operation's closing line through the command.
  Given "dice" is installed in the cloud
  When the cloud operator runs "starkeep uninstall dice --cloud"
  Then the output names the region, the stack prefix and the account before it acts
  And the output ends with "dice cloud uninstall complete. Its data stays in the cloud, and reinstalling dice gets it back. To delete it: starkeep uninstall dice --cloud --delete-data."
```

```gherkin
@cloud
Scenario: [APP-LIFE-154] A member cannot reach a cloud app after its uninstall, and still finds its common records in Drive
  # Intent: confirmed
  Given the member used "dice" in the cloud and it wrote common records
  And the cloud operator then uninstalled "dice" from the cloud
  When the member visits the app's address
  Then the visit does not reach the app
  And the member still finds the common records in Drive
```

```gherkin
@cloud
Scenario: [APP-LIFE-296] A cloud operator uninstalls an app with its own cloudfront.net address and finds the address gone
  # Intent: confirmed
  Given "dice" has its own cloudfront.net address on a deployment with only a cloudfront.net address
  When the cloud operator runs "starkeep uninstall dice --cloud" and waits for it to finish
  Then the output shows the own address's removal while it runs
  And the AWS console shows no CloudFront distribution for "dice"
  And the former address answers members with nothing from "dice"
```

```gherkin
@cloud
Scenario: [APP-LIFE-155] A member finds their rows again after the cloud operator reinstalls a cloud app
  # Intent: confirmed
  Given the member held rows in "dice" in the cloud
  And the cloud operator uninstalled "dice", keeping its data, and later installed it again
  When the member opens "dice" in the cloud
  Then the member finds their rows
```

```gherkin
@cloud
Scenario: [APP-LIFE-511] A cloud operator's reinstall ends only when the app can reach its data
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/app-database-sign-in.test.ts › "the wait for an app's sign-in to the cloud database (STA-337) > binds the app's role again when the mapping holds the deleted role"
  # Test: packages/admin-installer/__tests__/app-database-sign-in.test.ts › "the wait for an app's sign-in to the cloud database (STA-337) > ends only when no part of the database holds the old mapping any more"
  # Test: packages/admin-installer/__tests__/app-database-sign-in.test.ts › "the wait for an app's sign-in to the cloud database (STA-337) > does not take one sign-in for proof"
  # Test: packages/admin-installer/__tests__/app-database-sign-in.test.ts › "the wait for an app's sign-in to the cloud database (STA-337) > counts no session of the deleted role, although the database takes it"
  # Test: packages/admin-installer/__tests__/app-database-sign-in.test.ts › "the wait for an app's sign-in to the cloud database (STA-337) > checks a binding that it made at the end of the wait, too"
  # Test: packages/admin-installer/__tests__/app-database-sign-in.test.ts › "the wait for an app's sign-in to the cloud database (STA-337) > signs in again, and binds nothing, after a conflict with another schema change"
  # Test: packages/admin-installer/__tests__/app-database-sign-in.test.ts › "the wait for an app's sign-in to the cloud database (STA-337) > fails with a clear sentence within five minutes when the database never takes the role"
  # Test: packages/admin-installer/__tests__/app-database-sign-in.test.ts › "the wait for an app's sign-in to the cloud database (STA-337) > names the app and the next step when the database never answers the sign-in"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "install > ends the database step only once the app's own role signed in, on a new session per call (APP-LIFE-511)"
  # Coverage: partial. The tests use stand-ins for AWS and for the cloud's database. No test covers a cloud server that still holds a session of the app's deleted role from before the reinstall. A member's first request after the install can then fail once.
  # Note: AWS can take the app that was just removed for the new one for some seconds. The database then refuses the new app until an install connects the two again, and for about a minute after that it refuses some sign-ins and takes others. The wait ends after about five minutes, and the install then fails, says that the app cannot reach its data, and asks for the install again.
  Given the cloud operator uninstalled "dice", keeping its data
  And AWS still answers for the uninstalled "dice" for a few seconds
  When the cloud operator runs "starkeep install dice --cloud" and approves the consent
  Then the install goes on until the cloud's database accepts the new "dice"
  And a member who opens "dice" right after the install finds their rows, with no second install
```

```gherkin
@cloud @mobile
Scenario: [APP-LIFE-156] A cloud operator who removes one surface with --web or --mobile keeps the data side and the other surface
  # Intent: confirmed
  # Note: What the phone sees after its surface goes belongs to users-and-access.md (ACCESS-085, ACCESS-101).
  Given "dice" is installed in the cloud with a web app and a mobile registration
  When the cloud operator runs "starkeep uninstall dice --mobile"
  Then the output says "dice's mobile app removed; its data stays installed."
  And the dashboard's Dice Mobile tile reads Not registered
```

```gherkin
@cloud
Scenario: [APP-LIFE-199] A member keeps using a cloud web app with their data after the cloud operator removes its mobile surface
  # Intent: confirmed
  Given the member uses "dice" in the cloud on the web
  And the cloud operator removed the mobile surface of "dice" with "starkeep uninstall dice --mobile"
  When the member opens "dice" on the web
  Then the member finds the app with their data
```

```gherkin
@cloud
Scenario: [APP-LIFE-157] A cloud operator can uninstall a cloud app whose folder is gone, from the manifest the cloud recorded
  # Intent: confirmed
  # Note: A cloud install that predates the recorded manifest falls back to the source folder and says "The cloud registry holds no manifest for this app; using its source folder."
  Given "dice" is installed in the cloud
  And no folder on this computer holds "dice"
  When the cloud operator runs "starkeep uninstall dice --cloud"
  Then the uninstall completes from the manifest the cloud recorded at install
```

```gherkin
@cloud
Scenario: [APP-LIFE-158] A cloud operator whose deployment lacks the kept-data table gets a refusal before any uninstall step
  # Intent: confirmed
  Given the cloud data server was deployed before uninstalls kept data
  When the cloud operator runs "starkeep uninstall dice --cloud"
  Then the command says the database has no kept-data table and to redeploy the cloud data server
  And "dice" stays installed and working
```

```gherkin
@cloud
Scenario Outline: [APP-LIFE-159] A cloud operator who uninstalls a reinstalled app removes everything again
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "uninstall > removes everything again after a reinstall"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "uninstall > removes everything again after a failed uninstall and a reinstall"
  # Coverage: partial. The tests assert the uninstall's teardown steps, not the app's address or the dashboard's tiles.
  Given the cloud operator's uninstall of "dice" from the cloud <ended>
  And the cloud operator installed "dice" in the cloud again
  When the cloud operator uninstalls "dice" from the cloud
  Then the app's address no longer reaches the app
  And the dashboard's Dice tiles read Not installed and Not registered

  Examples:
    | ended                   |
    | finished                |
    | failed part-way through |
```

```gherkin
@cloud
Scenario: [APP-LIFE-503] A cloud operator who uninstalls an app finds no temporary rights left from an install that failed
  # Intent: confirmed
  # Review: The command refuses an app whose first install failed as "not installed in the cloud", because only a completed install records the app.
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "uninstall > removes the temporary rights that a failed install left, after the teardown"
  # Coverage: partial. The test uses stand-ins for AWS and checks the role that deploys the app, not the role that sets up the app's tables. It calls the installer, not the command.
  # Note: Until then, the rights of the failed install stay, so an install that the cloud operator repeats at once finds them already in effect. The repeated install removes them when it completes.
  Given a cloud install of "dice" failed part-way
  When the cloud operator runs "starkeep uninstall dice --cloud" and waits for it to finish
  Then the deployment's two install roles in the AWS console list no temporary policy for "dice"
```

```gherkin
@cloud
Scenario: [APP-LIFE-319] A cloud operator's uninstall finishes when one database connection stops answering
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/dsql-pool.test.ts › "createDsqlPool timeouts (STA-308) > fails a connect the server never answers within the connect timeout, as a retryable error (APP-LIFE-319)"
  # Test: packages/admin-installer/__tests__/dsql-pool.test.ts › "createDsqlPool timeouts (STA-308) > fails a statement the server never answers within the query timeout, as a retryable error (APP-LIFE-319)"
  # Test: packages/admin-installer/__tests__/dsql-ddl.test.ts › "the connection probe > waits no longer for its answer than a connect may take (APP-LIFE-319)"
  # Test: packages/admin-installer/__tests__/dsql-ddl.test.ts › "the connection probe > still opens a new connection when a statement after the connect drops (APP-LIFE-319)"
  # Coverage: partial. The tests stop a stand-in server from answering and check that the error is one the installer's retries take. No test runs an uninstall over a connection that stops answering.
  # Note: A connect gives up after 30 seconds and a statement after 6 minutes, longer than the database lets any transaction run. The same limits apply to every database connection the installer and the operator commands open. When the database stops answering every connection, the uninstall fails: after about 3 minutes if the database stopped before the uninstall began, and within about 25 minutes if it stopped during the schema step.
  Given "dice" is installed in the cloud
  And the database stops answering one of the uninstall's connections, without closing it
  When the cloud operator runs "starkeep uninstall dice --cloud"
  Then the uninstall opens a new connection and goes on
  And the output ends with "dice cloud uninstall complete. Its data stays in the cloud, and reinstalling dice gets it back. To delete it: starkeep uninstall dice --cloud --delete-data."
```

```gherkin
@cloud
Scenario: [APP-LIFE-505] A cloud operator's uninstall stops when AWS goes on refusing the app's deployment record, and a repeat finishes it
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/integration/pulumi-destroy.test.ts › "the teardown of an app's Pulumi stack (STA-484) > fails while S3 refuses the state, and a repeat then removes the stack"
  # Test: packages/admin-installer/__tests__/state-bucket-probe.test.ts › "Pulumi's work while AWS changes the installer's rights (STA-481) > fails with AWS's refusal within seven minutes when the right never arrives"
  # Test: packages/admin-installer/__tests__/state-bucket-probe.test.ts › "Pulumi's work while AWS changes the installer's rights (STA-481) > says that a part may be left when AWS goes on refusing a teardown that began"
  # Test: packages/admin-installer/__tests__/integration/pulumi-destroy.test.ts › "the teardown of an app's Pulumi stack (STA-484) > counts a stack that was never made as torn down"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "uninstall > keeps the app registered while its compute stack cannot be removed, and a repeat finishes"
  # Coverage: partial. The tests of the teardown run the real Pulumi against a stand-in for S3 and a local folder, and the others use stand-ins for AWS. No test runs the command.
  # Note: An app with no deployment record, such as one that is only a public site, has nothing to remove there, and its uninstall goes on.
  Given "dice" is installed in the cloud
  And AWS refuses the uninstall the record of what the install deployed, for longer than the uninstall waits
  When the cloud operator runs "starkeep uninstall dice --cloud"
  Then the command fails with AWS's refusal and says "Run the uninstall again to finish it."
  And "starkeep list" still shows "dice" in the CLOUD column
  And the same command removes "dice" once AWS allows the read
```

```gherkin
@cloud
Scenario: [APP-LIFE-512] A cloud operator can uninstall an app right after an install, with one command
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/integration/pulumi-destroy.test.ts › "the teardown of an app's Pulumi stack (STA-484) > goes on by itself once S3 allows the state"
  # Test: packages/admin-installer/__tests__/state-bucket-probe.test.ts › "Pulumi's work while AWS changes the installer's rights (STA-481) > opens the stack again after S3 refused its state, and then removes it"
  # Test: packages/admin-installer/__tests__/state-bucket-probe.test.ts › "Pulumi's work while AWS changes the installer's rights (STA-481) > goes on with a teardown that AWS refused midway"
  # Test: packages/admin-installer/__tests__/integration/pulumi-destroy.test.ts › "the teardown of an app's Pulumi stack (STA-484) > goes on after a refusal in the middle that left Pulumi's lock behind"
  # Test: packages/admin-installer/__tests__/integration/pulumi-destroy.test.ts › "the teardown of an app's Pulumi stack (STA-484) > goes on after a refusal in the middle that left no lock"
  # Coverage: partial. The tests of the teardown run the real Pulumi against a stand-in for S3 and a local folder, and the others use stand-ins for AWS and for Pulumi.
  # Note: For some seconds AWS still answers on the rights of the install, takes them away, and only then gives the uninstall its own. The output shows each refusal and the wait. The wait ends after about seven minutes (APP-LIFE-505).
  Given the cloud operator installed "dice" in the cloud a moment ago
  When the cloud operator runs "starkeep uninstall dice --cloud"
  Then the uninstall waits while AWS refuses it, and goes on by itself
  And the output ends with "dice cloud uninstall complete. Its data stays in the cloud, and reinstalling dice gets it back. To delete it: starkeep uninstall dice --cloud --delete-data."
```

```gherkin
@cloud
Scenario: [APP-LIFE-514] A cloud operator's uninstall stops while another computer installs the same app
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/integration/pulumi-destroy.test.ts › "the teardown of an app's Pulumi stack (STA-484) > leaves the lock of another computer that works on the same app (APP-LIFE-514)"
  # Test: packages/admin-installer/__tests__/integration/pulumi-destroy.test.ts › "the teardown of an app's Pulumi stack (STA-484) > leaves a lock with this computer's name that is older than the uninstall (APP-LIFE-514)"
  # Test: packages/admin-installer/__tests__/integration/pulumi-destroy.test.ts › "the teardown of an app's Pulumi stack (STA-484) > leaves a lock whose owner it cannot read, beside its own (APP-LIFE-514)"
  # Test: packages/admin-installer/__tests__/state-bucket-probe.test.ts › "Pulumi's work while AWS changes the installer's rights (STA-481) > stops at once on any other failure"
  # Coverage: partial. The first three tests run the real Pulumi with a local folder that holds the other computer's lock, and the last uses a stand-in for Pulumi. No test runs an install and an uninstall at the same time.
  # Note: The uninstall removes only locks that carry this computer's name and are not older than the uninstall. An install that began later on another computer of the same name is not told apart.
  Given another computer is installing "dice" in the same cloud
  When the cloud operator runs "starkeep uninstall dice --cloud"
  Then the command fails and names the other computer
  And the install on the other computer goes on
```

```gherkin
@cloud
Scenario: [APP-LIFE-506] A cloud operator can uninstall an app whose first cloud install failed
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "uninstall with a cloud target > uninstalls an app whose first cloud install failed (APP-LIFE-506)"
  # Test: packages/operator/__tests__/cloud-unfinished-steps.test.ts › "an app's unfinished cloud steps > asks for the app's install steps and for its uninstall steps that are not done"
  # Test: packages/admin-installer/__tests__/create-app-role.test.ts › "deleteAppRoleWithPolicies > counts a role that a failed install never made as removed"
  # Test: packages/admin-installer/__tests__/integration/cloud-app-data.test.ts › "the uninstall of an app whose first install stopped before its database setup > finishes without the app's database role, and records no kept data"
  # Coverage: partial. Each test covers one part with stand-ins for AWS. No test uninstalls after a failed install on a real cloud.
  # Note: The cloud records an app's manifest only when an install completes, so this uninstall needs the app's folder. The same command finishes an uninstall that stopped after the cloud dropped the app from its list.
  Given the first cloud install of "dice" failed part-way
  And a discovery folder on this computer holds "dice"
  When the cloud operator runs "starkeep uninstall dice --cloud"
  Then the output says "The cloud registry holds no manifest for this app; using its source folder."
  And the output ends with "dice cloud uninstall complete. Its data stays in the cloud, and reinstalling dice gets it back. To delete it: starkeep uninstall dice --cloud --delete-data."
  And the AWS console lists no role, function or signing secret of "dice"
```

```gherkin
@cloud @mobile
Scenario: [APP-LIFE-507] A cloud operator cannot remove one surface of an app whose first cloud install failed
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "uninstall with a cloud target > refuses to remove one surface of an app whose first cloud install failed (APP-LIFE-507)"
  Given the first cloud install of "dice" failed part-way
  When the cloud operator runs "starkeep uninstall dice --web"
  Then the command says "The last install or uninstall of dice in the cloud did not finish. Remove the whole app: starkeep uninstall dice --cloud"
  And the command exits with status 1 and changes nothing in the cloud
```

```gherkin
@cloud
Scenario: [APP-LIFE-508] A cloud operator's uninstall that was cut off while it gave back its temporary AWS rights finishes on a repeat
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/create-app-role.test.ts › "detachTempUninstallInfraPolicy > counts a policy that an earlier run already removed as removed"
  # Test: packages/admin-installer/__tests__/create-app-role.test.ts › "detachTempInstallDdlPolicy > counts a policy that an earlier run already removed as removed"
  # Coverage: partial. The tests use a stand-in for AWS and check the two removals alone. No test cuts a command off.
  Given "dice" is installed in the cloud
  And the cloud operator's uninstall of "dice" was cut off right after AWS removed the uninstall's temporary rights
  When the cloud operator runs "starkeep uninstall dice --cloud" again
  Then the output ends with "dice cloud uninstall complete. Its data stays in the cloud, and reinstalling dice gets it back. To delete it: starkeep uninstall dice --cloud --delete-data."
  And "starkeep list" no longer shows "dice" in the CLOUD column
```

```gherkin
@cloud
Scenario: [APP-LIFE-509] A cloud operator who deletes the data of a half-installed app learns first that data from an earlier install goes too
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "uninstall with a cloud target > uninstalls a half-installed app before it deletes the data, and says first that earlier data goes too (APP-LIFE-509)"
  # Note: The cloud counts only the data of an app that is gone from it, so the rows and files appear after the uninstall, right before the deletion.
  Given an earlier uninstall kept "dice"'s data in the cloud
  And a new cloud install of "dice" failed part-way
  When the cloud operator runs "starkeep uninstall dice --cloud --delete-data" in a terminal
  Then the output says "The cloud cannot count dice's data yet. The deletion also removes any data kept from an earlier install of dice."
  And the command asks "Type dice to delete its data in the cloud:" before any change
```

```gherkin
@cloud
Scenario: [APP-LIFE-510] A cloud operator who uninstalls after a failed reinstall keeps the data of the earlier install
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/integration/cloud-app-data.test.ts › "an app's data after its uninstall > stays kept when a reinstall fails and the app is uninstalled again (APP-LIFE-510)"
  # Coverage: partial. The test covers the app's rows, in a local stand-in for the cloud database. No test covers the app's files.
  Given an earlier uninstall kept "dice"'s data in the cloud
  And a new cloud install of "dice" failed part-way
  When the cloud operator runs "starkeep uninstall dice --cloud"
  Then the cloud still keeps the data of the earlier install
  And a later "starkeep install dice --cloud" gets the data back
```

### Deleting kept data in the cloud

```gherkin
@cloud
Scenario: [APP-LIFE-160] A cloud operator deletes a cloud app's kept data only after typing the app id
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/delete-app-data.test.ts › "deletionSummary > lists the kept data, and says the deletion covers every account while the files the app added to Drive stay"
  # Test: packages/admin-installer/__tests__/operations/delete-app-data.test.ts › "deleteAppDataOp > deletes when the input types the app id back"
  # Test: packages/admin-installer/__tests__/operations/delete-app-data.test.ts › "deleteAppDataOp > reports NOT_CONFIRMED without the id typed back, and for a wrong id before touching AWS"
  # Coverage: partial. The tests drive the operation with a stand-in deletion; no test runs the command in a terminal against a cloud.
  # Note: When "dice" is still installed, the same command uninstalls it first and then shows what the deletion removes.
  Given the cloud keeps the data of an uninstalled "dice"
  When the cloud operator runs "starkeep uninstall dice --cloud --delete-data" in a terminal
  Then the output says "The cloud keeps Dice's data from an uninstall:" and lists each table's rows and the files
  And the output says the deletion removes them for every account, and that files the app added to Drive stay
  And the command asks "Type dice to delete its cloud data:"
  When the cloud operator types "dice"
  Then the output says "dice's cloud data deleted."
```

```gherkin
@cloud
Scenario Outline: [APP-LIFE-318] A cloud operator can <act on> a cloud app right after uninstalling it
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/s3-retry.test.ts › "a session S3 keeps refusing after the app's role was recreated (STA-307) > deletes the kept files on a new session when S3 keeps refusing the first one (APP-LIFE-318)"
  # Test: packages/admin-installer/__tests__/s3-retry.test.ts › "a session S3 keeps refusing after the app's role was recreated (STA-307) > writes the keep file on a new session when S3 keeps refusing the first one (APP-LIFE-318)"
  # Test: packages/admin-installer/__tests__/cloud-app-data.test.ts › "deleteAppDataCloud > hands the files deletion an opener that assumes the recreated role once per hop on each call (APP-LIFE-318)"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "install > hands the keep-file write an opener that assumes the app's role once per hop on each call (APP-LIFE-318)"
  # Coverage: partial. The unit tests refuse one session in a stand-in for S3. Only the tier-3 journey step "cli-delete-app-data deletes probe's kept data, and only after an uninstall" drives a real deletion right after an uninstall.
  # Note: Both commands create the app's cloud identity again under the name the uninstall deleted. A session of that identity taken too soon can stay refused, so the command takes a new session after each refusal.
  Given the cloud operator uninstalled "dice" from the cloud a moment ago
  When the cloud operator runs "<command>"
  Then the command finishes with exit status 0
  And <outcome>

  Examples:
    | act on             | command                                             | outcome                                     |
    | delete the data of | starkeep uninstall dice --cloud --delete-data --yes | the output says "dice's cloud data deleted." |
    | reinstall          | starkeep install dice --cloud                       | "dice" answers at its cloud address again   |
```

```gherkin
@cloud
Scenario: [APP-LIFE-161] A cloud operator who types a non-matching answer cancels the deletion, and nothing changes
  # Intent: confirmed
  Given "starkeep uninstall dice --cloud --delete-data" asks for the app id
  When the cloud operator types anything other than "dice"
  Then the output says "Kept dice's cloud data: the typed id did not match."
  And the command exits with status 1
  And the cloud still keeps the data
```

```gherkin
@cloud
Scenario: [APP-LIFE-162] A cloud operator can delete without a question only with --yes
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/cloud-commands.test.ts › "uninstall with a cloud target > deletes cloud data without a terminal only with --yes (APP-LIFE-162)"
  # Note: Coverage before the migration: `packages/cli/__tests__/integration/cloud-commands.test.ts` › "deletes cloud data without a terminal only with --yes (APP-LIFE-162)" (integration, local, with a stand-in for the cloud run).
  Given an admin session is open on this computer
  And the cloud operator's script runs with no terminal attached
  When the script runs "starkeep uninstall dice --cloud --delete-data" without "--yes"
  Then the command says "Type the app id to delete its data. No terminal is attached to answer. Pass --yes to delete without typing the app id."
  And the command exits with status 3 before any change, and the cloud still runs the app and keeps its data
  When the script adds "--yes"
  Then the data is deleted without a question
```

```gherkin
@cloud
Scenario: [APP-LIFE-163] A cloud operator cannot delete a cloud app's data while it is installed
  # Intent: confirmed
  Given "dice" is installed in the cloud
  When the cloud operator runs "cli:delete-app-data dice"
  Then the command says "dice is installed in the cloud. Uninstall it (starkeep uninstall dice --cloud) before deleting its data."
  And "dice" keeps working in the cloud with its data
```

```gherkin
@cloud @local
Scenario: [APP-LIFE-164] A cloud operator learns that devices that keep the data do not upload it again after a cloud deletion
  # Intent: confirmed
  # Suboptimal: The cloud copy stays partial until a device uploads its rows again. STA-96 tracks the fix.
  Given a computer still holds "dice"'s rows
  When the cloud operator deletes "dice"'s cloud data
  Then the output says devices that keep the app's data do not upload it again, and the cloud's copy stays partial
  And a later cloud reinstall of "dice" does not show the rows that computer holds
```

```gherkin
@cloud
Scenario: [APP-LIFE-165] A member finds none of their old rows in a cloud app reinstalled after its data was deleted
  # Intent: confirmed
  Given the member held rows in "dice" in the cloud
  And the cloud operator uninstalled "dice", deleted its cloud data, and later installed it again
  When the member opens "dice" in the cloud
  Then the member finds none of those rows
```

```gherkin
@cloud
Scenario: [APP-LIFE-642] A cloud operator uninstalls an app and gets its shared entries back, or deletes them after seeing their number
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/integration/cloud-app-data.test.ts › "the tables that all users of an app keep together (STA-463) > come back after an uninstall, and go after a count of their entries (APP-LIFE-642)"
  # Test: packages/admin-installer/__tests__/integration/cloud-app-data.test.ts › "the tables that all users of an app keep together (STA-463) > count before a deletion also when a version in between declared them no longer (APP-LIFE-642)"
  # Note: The confirmation also lists a table that only an earlier version of the app declared, because the deletion takes its rows too.
  Given the users of an app added shared entries, and the cloud operator uninstalled the app and kept its data
  When the cloud operator installs the app again
  Then every user of the app finds the shared entries with their authors
  When the cloud operator uninstalls the app again and chooses to delete its kept data
  Then the confirmation lists each shared table with the number of its entries
  And after the confirmation the cloud holds no shared entry of the app
```

```gherkin
@cloud
Scenario: [APP-LIFE-783] A cloud operator uninstalls an app and gets its shared files back, or deletes them after seeing their number and size
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/integration/cloud-app-data.test.ts › "the tables that all users of an app keep together (STA-463) > with files > come back after an uninstall, and go with the app's data (APP-LIFE-783)"
  # Test: packages/admin-installer/__tests__/operations/delete-app-data.test.ts › "deletionSummary > counts the files that all users keep together apart from the members' own ones (APP-LIFE-783)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/app-session-renewal.test.ts › "a cached app session that the database refuses (STA-305) > signs them with a new session also when no refusal shows the end of the old role (STA-463)"
  # Note: The number counts the files that the app confirmed. The deletion also takes uploads that nobody confirmed. A real deployment's storage keeps earlier versions (APP-DATA-775).
  Given the users of an app added shared files, and the cloud operator uninstalled the app and kept its data
  When the cloud operator installs the app again
  Then every user of the app opens the shared files
  When the cloud operator uninstalls the app again and chooses to delete its kept data
  Then the confirmation shows the number and the size of the shared files, apart from the members' personal files
  And after the confirmation no shared file of the app opens, also after another install
```

```gherkin
@cloud
Scenario: [APP-LIFE-963] A cloud operator uninstalls an app and gets its groups back with their people, or deletes them after seeing the number of entries
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/integration/cloud-app-data.test.ts › "the tables that all users of an app keep together (STA-463) > with groups (STA-625) > come back with their people after an uninstall, and go after a count of their entries (APP-LIFE-963)"
  # Test: packages/admin-installer/__tests__/integration/cloud-app-data.test.ts › "the tables that all users of an app keep together (STA-463) > with groups (STA-625) > open to nobody else after a deletion stopped anywhere, also when the app comes back (APP-LIFE-963)"
  Given the users of an app created groups with entries, and the cloud operator uninstalled the app and kept its data
  When the cloud operator installs the app again
  Then every person finds the same groups with the same right and the same entries as before
  When the cloud operator uninstalls the app again and chooses to delete its kept data
  Then the confirmation lists each table with groups with the number of its entries
  And after the confirmation and another install, nobody finds a group or an entry of a group
```

### The account's apps after an uninstall

```gherkin
@cloud
Scenario: [APP-LIFE-323] A member keeps access to an app that a cloud operator reinstalls after an uninstall that kept its data
  # Intent: unclear
  Given a member's account may use Photos and Planner
  And a cloud operator uninstalled Planner from the cloud and kept its data
  When the cloud operator installs Planner again and the member signs in to Planner
  Then Planner shows the member's own data from before the uninstall
```

```gherkin
@cloud
Scenario: [APP-LIFE-324] A member limited to chosen apps loses an app that a cloud operator reinstalls after an uninstall that deleted its data
  # Intent: unclear
  # Test: packages/admin-installer/__tests__/integration/cloud-app-data.test.ts › "the accounts limited to an app, when the app goes > keep it through an uninstall that keeps the data, and lose it with the data (APP-LIFE-324)"
  # Coverage: partial. The test covers the stored choice. No test signs in after the second install.
  Given a member's account may use Photos and Planner
  And a cloud operator uninstalled Planner from the cloud and deleted its data
  When the cloud operator installs Planner again and the member signs in to Planner
  Then the browser shows "This account cannot use Planner on this cloud."
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-325] A cloud operator's save of a member's apps keeps the member's access to an app uninstalled with its data kept
  # Intent: unclear
  # Test: packages/operator/__tests__/integration/account-apps.test.ts › "an account's stored choice > [APP-LIFE-325] keeps an app that was uninstalled with its data kept"
  # Coverage: partial. The test covers the stored choice. No test signs in after the second install.
  # Note: The dialog lists only installed apps, so a save leaves the choice of an uninstalled app as it was.
  Given a member's account may use Photos and Planner
  And a cloud operator uninstalled Planner from the cloud and kept its data
  When the cloud operator opens "Edit apps" on the member's row, ticks Probe, and chooses "Save"
  And the cloud operator installs Planner again and the member signs in to Planner
  Then Planner shows the member's own data from before the uninstall
```

## Removing every cloud app

```gherkin
@cloud
Scenario: [APP-LIFE-166] A cloud operator must give teardown-cloud-apps.sh --prefix and --region, is asked for them in a terminal, and fails unattended without them
  # Intent: confirmed
  # Note: The script never reads the prefix or the region from the config. It only mentions the config's prefix for reference.
  When the cloud operator runs "scripts/teardown-cloud-apps.sh" in a terminal without "--prefix" or "--region"
  Then the script asks for each missing value
  When the cloud operator runs it with "--yes", or with no terminal, and a value is missing
  Then the script says the value is required, prints its usage, and exits with an error before deleting anything
```

```gherkin
@cloud
Scenario: [APP-LIFE-167] A cloud operator who runs a dry run sees the apps, functions and log groups listed, and nothing deleted
  # Intent: confirmed
  When the cloud operator runs "scripts/teardown-cloud-apps.sh --dry-run --prefix sk1 --region us-east-2"
  Then the output lists each app, function and log group the teardown would delete
  And the output says whether the teardown would remove public sites and build files
  And every app still works afterward
```

```gherkin
@cloud
Scenario: [APP-LIFE-168] A cloud operator who tears down one deployment's apps leaves the other deployment and the built-in identities working
  # Intent: confirmed
  Given the account holds two deployments with the prefixes "sk1" and "sk2"
  When the cloud operator runs the teardown with "--prefix sk1"
  Then the "sk1" apps no longer answer
  And the "sk2" apps keep working
  And the "sk1" cloud data server, Admin's cloud sign-in, and computer sync keep working
```

```gherkin
@cloud
Scenario: [APP-LIFE-169] A cloud operator sees each teardown failure listed at the end, and a resource already gone counts as no failure
  # Intent: confirmed
  # Note: A lookup that fails fails the teardown, rather than reporting nothing to delete (`teardown-cloud-apps-script.test.ts` › "fails when a lookup fails, rather than reporting nothing to delete").
  Given one app's function cannot be deleted
  When the cloud operator runs the teardown
  Then the teardown still deletes the other apps' resources
  And the output lists the failed deletion at the end, and the script exits with an error
  And a resource that is already gone prints "Not found, skipping." and counts as no failure
```

```gherkin
@cloud
Scenario: [APP-LIFE-170] A cloud operator who removes every cloud app sees each one uninstalled with its data kept
  # Intent: confirmed
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > scripts/teardown-cloud-apps.sh leaves probe uninstalled with its data kept, as an uninstall does (APP-LIFE-170)"
  # Coverage: partial. The test reads the two registry lists behind the dashboard, not the dashboard, and runs only when the run tears the stack down.
  # Note: The full cloud teardown belongs to cloud-setup.md (CLOUD-SETUP-119).
  Given members hold rows in cloud apps
  When the cloud operator runs "scripts/teardown-cloud-apps.sh"
  Then the dashboard shows each removed cloud app as uninstalled with its data kept, as an uninstall from the dashboard shows it
```

```gherkin
@cloud
Scenario: [APP-LIFE-186] A member finds their rows in a cloud app reinstalled after every cloud app was removed
  # Intent: confirmed
  Given the member held rows in a cloud app
  And the cloud operator removed every cloud app with "scripts/teardown-cloud-apps.sh" and later installed the app again
  When the member opens the app in the cloud
  Then the member finds their rows
```

## Dashboard app cards and command output

```gherkin
@local
Scenario: [APP-LIFE-171] A local operator sees one primary action on each local app card, and the rest in its menu
  # Intent: confirmed
  When the local operator looks at an app card
  Then the card shows one primary button for its state, such as Install, Start, or Open
  And the card's menu holds the other actions, such as Stop, Uninstall, Install steps, or Delete data
```

```gherkin
@cloud
Scenario: [APP-LIFE-200] A cloud operator sees one primary action on each cloud tile, and the rest in its menu
  # Intent: confirmed
  When the cloud operator looks at a cloud tile
  Then the tile shows one primary button for its state, such as Install in cloud or Open
  And the tile's menu holds the other actions, such as Redeploy
```

```gherkin
@cloud
Scenario: [APP-LIFE-172] A cloud operator follows a cloud install's output panel, with Running, Done or Failed
  # Intent: confirmed
  Given the cloud operator started a cloud install from the dashboard
  When the cloud operator watches its output panel
  Then the panel shows "Running" while the command runs
  And the panel scrolls to each new line as it arrives
  And the panel shows "Done" when the command succeeds, or "Failed" when it fails
```

```gherkin
@local
Scenario: [APP-LIFE-201] A local operator follows a dependency install's output, with Running, Done or Failed
  # Intent: confirmed
  Given an app's folder holds a package.json and a lockfile
  When the local operator approves the app's install on this computer
  Then the output shows "Running" while the dependency command runs
  And the output scrolls to each new line as it arrives
  And the output shows "Done" when the command succeeds, or "Failed" when it fails
```

```gherkin
@local
Scenario: [APP-LIFE-173] A local operator sees a message in the Local section when it has no apps
  # Intent: confirmed
  Given Discover apps finds no app
  When the local operator opens the dashboard
  Then the Local section says "No local apps found."
```

```gherkin
@cloud
Scenario: [APP-LIFE-212] A cloud operator sees a message in the Cloud section when it has no apps
  # Intent: confirmed
  Given Discover apps finds no app
  When the cloud operator opens the dashboard
  Then the Cloud section says "No cloud apps found."
```

## Manifest errors an app developer, a local operator, or a cloud operator sees

These errors show in Discover apps (APP-LIFE-004), in the terminal installs (APP-LIFE-045, APP-LIFE-114), and in an install from the dashboard. Writing the manifest belongs to [app-development.md](app-development.md).

```gherkin
@local
Scenario: [APP-LIFE-174] A local operator cannot install an app with a misspelled or stray manifest key, and sees its path and the field it resembles
  # Intent: confirmed
  Given an app's manifest holds "compute.handlers.0.timout" instead of "timeout"
  When the local operator installs the app on this computer
  Then the install is refused with "compute.handlers.0: unknown key "timout" (did you mean "timeout"?)"
  And a key unlike any declared field is named without a suggestion
```

```gherkin
@cloud
Scenario: [APP-LIFE-202] A cloud operator cannot install in the cloud an app with a misspelled or stray manifest key, and sees its path and the field it resembles
  # Intent: confirmed
  Given an app's manifest holds "compute.handlers.0.timout" instead of "timeout"
  When the cloud operator installs the app in the cloud
  Then the install is refused with "compute.handlers.0: unknown key "timout" (did you mean "timeout"?)"
  And a key unlike any declared field is named without a suggestion
```

```gherkin
@local
Scenario Outline: [APP-LIFE-175] A local operator cannot install an app that sets a privilege flag outside the apps it belongs to
  # Intent: confirmed
  Given an app's manifest <declares>
  When the local operator installs the app on this computer
  Then the install is refused with an error naming the field

  Examples:
    | declares                                                     |
    | fileAccessAll, and its id is not starkeep-drive              |
    | brokerPower, and its id is not cloud-data-server             |
    | publicSharing, and it has no cloud target                    |
    | an id that starts with "@starkeep/", and it is a community app |
```

```gherkin
@cloud
Scenario Outline: [APP-LIFE-203] A cloud operator cannot install in the cloud an app that sets a privilege flag outside the apps it belongs to
  # Intent: confirmed
  Given an app's manifest <declares>
  When the cloud operator installs the app in the cloud
  Then the install is refused with an error naming the field

  Examples:
    | declares                                                     |
    | fileAccessAll, and its id is not starkeep-drive              |
    | brokerPower, and its id is not cloud-data-server             |
    | an id that starts with "@starkeep/", and it is a community app |
```

```gherkin
@local
Scenario Outline: [APP-LIFE-298] A local operator cannot install an app whose id cannot be an address, or whose offline copy has nothing to hold
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-local-app.test.ts › "installLocalAppOp > reports MANIFEST_INVALID naming the id for an id that cannot be an address"
  # Test: packages/admin-installer/__tests__/operations/install-local-app.test.ts › "installLocalAppOp > reports MANIFEST_INVALID naming the offline flag for an offline copy with no table to hold"
  Given an app's manifest <problem>
  When the local operator installs the app on this computer
  Then the install is refused with an error naming <field>

  Examples:
    | problem                                                                | field            |
    | has the id "Dice_Game", with a capital letter and an underscore        | the id           |
    | has an id of 64 characters                                             | the id           |
    | has the id "-dice", which starts with a hyphen                         | the id           |
    | has one of the reserved ids "www", "auth", "api", "apps", or "connect" | the id           |
    | asks for an offline copy and declares no table that syncs              | the offline flag |
```

```gherkin
@cloud
Scenario Outline: [APP-LIFE-299] A cloud operator cannot install in the cloud an app whose id cannot be an address, or whose offline copy has nothing to hold
  # Intent: confirmed
  # Review: packages/admin-manifest/__tests__/validate.test.ts › "the app id, which becomes the first label of the app's own address" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: packages/admin-installer/__tests__/operations/install-cloud-app.test.ts › "installCloudAppOp > reports MANIFEST_INVALID naming the id for an id that cannot be an address"
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "the app id, which becomes the first label of the app's own address > refuses Dice_Game, with a capital letter and an underscore, naming the id"
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "the app id, which becomes the first label of the app's own address > refuses dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd, with 64 characters, naming the id"
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "the app id, which becomes the first label of the app's own address > refuses -dice, with a leading hyphen, naming the id"
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "the app id, which becomes the first label of the app's own address > refuses dice-, with a trailing hyphen, naming the id"
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "the app id, which becomes the first label of the app's own address > refuses dice.game, with a dot, naming the id"
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "the app id, which becomes the first label of the app's own address > refuses the reserved id www, naming the id"
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "the app id, which becomes the first label of the app's own address > refuses the reserved id auth, naming the id"
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "the app id, which becomes the first label of the app's own address > refuses the reserved id api, naming the id"
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "the app id, which becomes the first label of the app's own address > refuses the reserved id apps, naming the id"
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "the app id, which becomes the first label of the app's own address > refuses the reserved id connect, naming the id"
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "the app id, which becomes the first label of the app's own address > accepts dice"
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "the app id, which becomes the first label of the app's own address > accepts ddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "the app id, which becomes the first label of the app's own address > accepts starkeep-drive"
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "the app id, which becomes the first label of the app's own address > accepts a1"
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "the app id, which becomes the first label of the app's own address > accepts 9lives"
  # Test: packages/admin-installer/__tests__/operations/install-cloud-app.test.ts › "installCloudAppOp > reports MANIFEST_INVALID naming the offline flag for an offline copy with no table to hold"
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "the offline copy > refuses replica: true without a table, naming the flag"
  # Note: An app id becomes the first label of the app's own address, so an id must be a DNS label: lowercase letters, digits, and hyphens, at most 63 characters, starting and ending with a letter or digit. The rule also refuses the "@starkeep/" ids that APP-LIFE-175 and APP-LIFE-203 name.
  Given an app's manifest <problem>
  When the cloud operator installs the app in the cloud
  Then the install is refused with an error naming <field>

  Examples:
    | problem                                                                | field            |
    | has the id "Dice_Game", with a capital letter and an underscore        | the id           |
    | has an id of 64 characters                                             | the id           |
    | has the id "-dice", which starts with a hyphen                         | the id           |
    | has one of the reserved ids "www", "auth", "api", "apps", or "connect" | the id           |
    | asks for an offline copy and declares no table that syncs              | the offline flag |
```

```gherkin
@local
Scenario Outline: [APP-LIFE-176] A local operator cannot install an app whose table declarations break a rule
  # Intent: confirmed
  Given an app's manifest declares a table where <problem>
  When the local operator installs the app on this computer
  Then the install is refused with an error naming the table or column

  Examples:
    | problem                                                     |
    | a column is named updated_at or deleted_at                  |
    | a column is named exists or not_exists                      |
    | two columns share one name                                  |
    | two tables share one name                                   |
    | a table or column name is not snake_case                    |
    | a table name starts with "_starkeep_"                       |
    | a column's type is off the allowed list                     |
    | the table has no columns                                    |
    | a syncable table has no primary key                         |
```

```gherkin
@cloud
Scenario Outline: [APP-LIFE-204] A cloud operator cannot install in the cloud an app whose table declarations break a rule
  # Intent: confirmed
  Given an app's manifest declares a table where <problem>
  When the cloud operator installs the app in the cloud
  Then the install is refused with an error naming the table or column

  Examples:
    | problem                                                     |
    | a column is named updated_at or deleted_at                  |
    | a column is named exists or not_exists                      |
    | two columns share one name                                  |
    | two tables share one name                                   |
    | a table or column name is not snake_case                    |
    | a table name starts with "_starkeep_"                       |
    | a column's type is off the allowed list                     |
    | the table has no columns                                    |
    | a syncable table has no primary key                         |
```

```gherkin
@local
Scenario Outline: [APP-LIFE-177] A local operator cannot install an app whose file access types break a rule
  # Intent: confirmed
  Given an app's manifest asks for file access where <problem>
  When the local operator installs the app on this computer
  Then the install is refused with an error naming the type or the entry

  Examples:
    | problem                                         |
    | a type id is not shaped "<category>/<format>"   |
    | a type id is not a registered type              |
    | a type id is "other/other"                      |
    | a type id is the library's settings type        |
    | an entry lists no type                          |
```

```gherkin
@cloud
Scenario Outline: [APP-LIFE-205] A cloud operator cannot install in the cloud an app whose file access types break a rule
  # Intent: confirmed
  Given an app's manifest asks for file access where <problem>
  When the cloud operator installs the app in the cloud
  Then the install is refused with an error naming the type or the entry

  Examples:
    | problem                                         |
    | a type id is not shaped "<category>/<format>"   |
    | a type id is not a registered type              |
    | a type id is "other/other"                      |
    | a type id is the library's settings type        |
    | an entry lists no type                          |
```

```gherkin
@local
Scenario Outline: [APP-LIFE-178] A local operator cannot install an app whose compute, targets or localRun break a rule
  # Intent: confirmed
  Given an app's manifest <problem>
  When the local operator installs the app on this computer
  Then the install is refused with an error naming the field

  Examples:
    | problem                                                |
    | turns compute on with no handlers                      |
    | gives a handler memory or a timeout outside the bounds |
    | names an unknown target                                |
    | gives localRun an empty command                        |
```

```gherkin
@cloud
Scenario Outline: [APP-LIFE-206] A cloud operator cannot install in the cloud an app whose compute, targets or localRun break a rule
  # Intent: confirmed
  Given an app's manifest <problem>
  When the cloud operator installs the app in the cloud
  Then the install is refused with an error naming the field

  Examples:
    | problem                                                |
    | turns compute on with no handlers                      |
    | gives a handler memory or a timeout outside the bounds |
    | names an unknown target                                |
    | gives localRun an empty command                        |
```

```gherkin
@local
Scenario Outline: [APP-LIFE-179] A local operator cannot install an app whose label keys break a rule
  # Intent: confirmed
  Given an app's manifest declares label keys where <problem>
  When the local operator installs the app on this computer
  Then the install is refused with an error naming the key

  Examples:
    | problem                                  |
    | a key is not an identifier               |
    | a key has no description                 |
    | the app declares more than 64 keys       |
    | a key appears twice                      |
    | the app has no file access types at all  |
```

```gherkin
@cloud
Scenario Outline: [APP-LIFE-207] A cloud operator cannot install in the cloud an app whose label keys break a rule
  # Intent: confirmed
  Given an app's manifest declares label keys where <problem>
  When the cloud operator installs the app in the cloud
  Then the install is refused with an error naming the key

  Examples:
    | problem                                  |
    | a key is not an identifier               |
    | a key has no description                 |
    | the app declares more than 64 keys       |
    | a key appears twice                      |
    | the app has no file access types at all  |
```

```gherkin
@local @cloud
Scenario Outline: [APP-LIFE-639] An app developer cannot install an app whose shared tables break a rule
  # Intent: confirmed
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "app shared data > refuses shared tables that break a rule, naming the field or the table (APP-LIFE-639)"
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "app shared data > says in plain words that the rule "app" does not exist yet (APP-LIFE-639)"
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "app shared data > refuses a table with groups that breaks a rule, naming the table (APP-LIFE-639)"
  # Note: APP-LIFE-176 states the rules that hold for every table. The error says when a rule or an entry is planned and not available yet, as for the rule "app". APP-LIFE-782 states the rules for shared files.
  Given an app developer's manifest declares a shared table where <problem>
  When the app developer installs the app
  Then the install is refused with an error that names the field or the table

  Examples:
    | problem                                                                |
    | no rule says who changes an entry                                      |
    | the rule is not one that this version of Starkeep knows                |
    | a personal table has the same name                                     |
    | a column is named "created_by"                                         |
    | a column is named "user_id" or "node_id"                               |
    | a column is named "__proto__"                                          |
    | the app has no cloud target                                            |
    | the app names a protocol version from before app shared data           |
    | its entries belong to anything other than all users or groups          |
    | it has groups, and the app names a protocol version from before groups |
```

```gherkin
@local @cloud
Scenario Outline: [APP-LIFE-782] An app developer cannot install an app whose shared files break a rule
  # Intent: confirmed
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "app shared data > refuses shared files that break a rule, naming the field (APP-LIFE-782)"
  Given an app developer's manifest declares shared files where <problem>
  When the app developer installs the app
  Then the install is refused with an error that names the field

  Examples:
    | problem                                                                     |
    | the rule is any other word than "everyone"                                  |
    | the app declares no shared table that could name a file                     |
    | the app has no cloud target                                                 |
    | the app names a protocol version from before shared files                   |
```

```gherkin
@cloud
Scenario Outline: [APP-LIFE-180] A cloud operator cannot install an app whose anonymous routes or public paths break a rule
  # Intent: confirmed
  Given an app's manifest <problem>
  When the cloud operator installs the app in the cloud
  Then the install is refused with an error that names the handler or path and what to use instead

  Examples:
    | problem                                                                      |
    | sets auth "public" on a handler or a route                                   |
    | declares a delegated catch-all route                                         |
    | declares publicPaths on a jwt handler                                        |
    | declares a public path that is neither a platform page nor a static file     |
    | sets auth "session" with no publicPaths, or without "/sign-in"               |
    | declares "/sign-in/*"                                                        |
    | declares a public path that would silently override a gated route            |
    | declares "/*", which un-gates every route                                    |
    | lists one public path twice                                                  |
    | lists a relative public path                                                 |
```

```gherkin
@cloud
Scenario Outline: [APP-LIFE-181] A cloud operator cannot install an app whose static asset paths or bundle assets folder break a rule
  # Intent: confirmed
  Given an app's manifest <problem>
  When the cloud operator installs the app in the cloud
  Then the install is refused with an error naming the path or the folder

  Examples:
    | problem                                                                       |
    | serves a path from disk that publicPaths does not cover                       |
    | declares a static wildcard wider than the public path beside it               |
    | lists a relative static asset path                                            |
    | serves static files with no bundleAssetsDir                                   |
    | names a bundleAssetsDir that could leave the bundle                           |
```

```gherkin
@mobile
Scenario Outline: [APP-LIFE-182] A cloud operator cannot register a mobile build that breaks a rule
  # Intent: confirmed
  Given an app's manifest declares an Android build where <problem>
  When the cloud operator registers the app's mobile build
  Then the registration is refused with an error naming the field

  Examples:
    | problem                                          |
    | the app has no cloud target                      |
    | the package name is malformed                    |
    | the signing digest is malformed                  |
    | the callback scheme is malformed                 |
    | the callback scheme is http or https             |
```

```gherkin
@cloud
Scenario Outline: [APP-LIFE-183] A cloud operator cannot install an app whose background jobs break a rule
  # Intent: confirmed
  # Note: What a job does once installed belongs to app-data.md.
  Given an app's manifest declares jobs where <problem>
  When the cloud operator installs the app in the cloud
  Then the install is refused with an error naming the job

  Examples:
    | problem                                                          |
    | a job's name, time or mode is malformed                          |
    | the app declares more than eight jobs                            |
    | two jobs share one name                                          |
    | a job names a handler the manifest does not declare              |
    | the app has no compute                                           |
    | the app targets only this computer                               |
    | a job's handler may outlast the dispatcher's timeout             |
    | the manifest's protocolMinVersion is below 1.1.0                 |
```

```gherkin
@local
Scenario: [APP-LIFE-184] A local operator cannot install an app whose protocolMinVersion is not major.minor.patch
  # Intent: confirmed
  Given an app's manifest sets protocolMinVersion to "1.1"
  When the local operator installs the app on this computer
  Then the install is refused with an error naming protocolMinVersion
```

```gherkin
@cloud
Scenario: [APP-LIFE-208] A cloud operator cannot install in the cloud an app whose protocolMinVersion is not major.minor.patch
  # Intent: confirmed
  Given an app's manifest sets protocolMinVersion to "1.1"
  When the cloud operator installs the app in the cloud
  Then the install is refused with an error naming protocolMinVersion
```

```gherkin
@local @cloud
Scenario: [APP-LIFE-185] A local operator sees a warning for a redundant metadataWrite, and the install goes on
  # Intent: confirmed
  Given an app's manifest asks for "readwrite" file access and also sets metadataWrite
  When the local operator installs the app on this computer from the terminal
  Then the output warns that metadataWrite is redundant when access is "readwrite"
  And the install goes on
```
