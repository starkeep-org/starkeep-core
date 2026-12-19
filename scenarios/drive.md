# Drive

This file specifies Starkeep Drive, the built-in app that shows a member every file in the member's library, whichever app added it. Drive runs only on a member's computer, and it reads the cloud through that computer's sign-in. The local operator starts and stops Drive from its card on admin-web's Dashboard. The member uses the Drive page itself: the library, the Trash, the share dialog, and the Links view. The cloud operator uses the "Enable sharing" switch on Drive's card, which runs with the cloud operator's AWS credentials, and sees what the deployment holds for Drive in the cloud. Scenarios that need the cloud carry both `@local` and `@cloud`, because the Drive page runs on the computer while its answers come from the cloud.

Related files:

- [cloud-setup.md](cloud-setup.md): the deploy's Drive pass, and removing Drive at teardown
- [users-and-access.md](users-and-access.md): Drive's reach over every type, the computer's read of the cloud's records, and the rule that local surfaces stay on this computer
- [local-data-server.md](local-data-server.md): the data server Drive reads through, watched folders, and running a second instance
- [common-data.md](common-data.md): records and types, deletion, the trash window and restore, and what a public link serves a visitor
- [residency-and-stand-ins.md](residency-and-stand-ins.md): which file bytes a computer keeps after a file is opened
- [sync.md](sync.md): what travels on Drive's channel between a member's devices and the cloud
- [app-lifecycle.md](app-lifecycle.md): installed apps' start, stop, and ports, and records that outlive an uninstall
- [app-data.md](app-data.md): an app's own rows, which Drive never reads

## Drive's card in admin-web

Drive's card sits on admin-web's Dashboard beside the Data Server card. The card is named "Starkeep Drive", says "File browser, installed with the core.", and carries the badge "Built-in".

```gherkin
@local
Scenario: [DRIVE-001] A local operator starts Drive from its card and opens it in a new tab
  # Intent: confirmed
  # Note: The card checks Drive's address once a second for up to 20 seconds after Start.
  Given Drive's card shows "Stopped" and the button "Start Drive"
  When the local operator presses "Start Drive"
  Then the button reads "Starting Drive…" with a spinner while Drive starts
  And the card shows "Running" and the button "Open Drive ↗" once Drive answers
  And pressing "Open Drive ↗" opens the Drive page, headed "Starkeep Drive", in a new browser tab
```

```gherkin
@local
Scenario: [DRIVE-002] A local operator sees on Drive's card whether Drive is running
  # Intent: confirmed
  # Note: The card checks Drive's address when the Dashboard loads and after the local operator's own Start or Stop. A Drive stopped from a terminal shows "Stopped" only after the Dashboard reloads.
  Given Drive is running on the local operator's computer
  When the local operator opens admin-web's Dashboard
  Then Drive's card shows "Running" beside "Built-in"
  And after Drive stops, the card shows "Stopped" on the local operator's next visit to the Dashboard
```

```gherkin
@local
Scenario: [DRIVE-003] A local operator stops Drive from its card
  # Intent: confirmed
  Given Drive's card shows "Running"
  When the local operator chooses "Stop" from the card's menu, "More actions for Starkeep Drive"
  Then the menu item reads "Stopping…" while Drive stops
  And the card shows "Stopped" and the button "Start Drive"
  And the Drive tab no longer loads
```

```gherkin
@local
Scenario: [DRIVE-004] A local operator whose Drive exits during startup sees why on the card
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/integration/workspace-daemon-start.test.ts › "Start when the process exits during startup > says Drive exited, with its last log lines and its log file (DRIVE-004)"
  # Test: apps/admin-web/__tests__/pages.test.tsx › "a start that fails on the Local cards > shows why Drive exited during startup, with its last log lines and log file, and stops the spinner (DRIVE-004)"
  # Result: failing since 2026-12-11 (unit, 0e63bd4a): fails as expected, STA-172
  # Fails with: apps/admin-web/__tests__/pages.test.tsx › "a start that fails on the Local cards > shows why Drive exited during startup, with its last log lines and log file, and stops the spinner (DRIVE-004)": expected 'Starkeep DriveFile browser, installed with the core.Built-inStoppedStarting Drive…' to contain '\'drive\' exited during startup.'
  # Defect: STA-172. The card ignores the start's answer: it shows "Starting Drive…" with a spinner for 20 seconds, then "Stopped" with no message.
  # Coverage: partial. A stand-in process exits in place of Drive in the route test, and the card test answers Start with the route's message.
  Given Drive exits during startup on the local operator's computer
  When the local operator presses "Start Drive"
  Then Drive's card says "'drive' exited during startup."
  And the card shows the last lines of Drive's log and names the log file
  And the card stops showing a spinner
```

```gherkin
@local
Scenario: [DRIVE-072] A local operator whose Drive port is taken by another program learns which program holds it
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/integration/workspace-daemon-start.test.ts › "Start when another program holds the port > names the program that holds Drive's port (DRIVE-072)"
  # Test: apps/admin-web/__tests__/pages.test.tsx › "a start that fails on the Local cards > shows which program holds Drive's port, and stops the spinner (DRIVE-072)"
  # Result: failing since 2026-12-11 (unit, 0e63bd4a): fails as expected, STA-172
  # Fails with: apps/admin-web/__tests__/pages.test.tsx › "a start that fails on the Local cards > shows which program holds Drive's port, and stops the spinner (DRIVE-072)": expected 'Starkeep DriveFile browser, installed with the core.Built-inStoppedStarting Drive…' to contain 'Port 9830 is already in use by pid 4343 (python3 -m http.server 9830), which does not look like a Starkeep daemon. Stop that process, then start \'drive\' again.'
  # Defect: STA-172. The start route names the program, but the card ignores the answer: it shows "Starting Drive…" with a spinner for 20 seconds, then "Stopped" with no message.
  Given another program on the local operator's computer listens on Drive's port, 9830 by default
  When the local operator presses "Start Drive"
  Then Drive's card says "Port 9830 is already in use by pid <pid> (<command>), which does not look like a Starkeep daemon. Stop that process, then start 'drive' again."
  And the card stops showing a spinner
```

```gherkin
@local
Scenario: [DRIVE-005] A local operator opens Drive after the first Start although Drive was never built
  # Intent: confirmed
  # Note: Drive's log shows "drive: dist/ is missing, running `vite build`…" before it starts listening. A build that takes longer than the card's 20-second check leaves the card at "Stopped" until the Dashboard reloads.
  Given the local operator's Starkeep checkout has never built Drive's page
  When the local operator presses "Start Drive"
  Then Drive's card shows "Running" once Drive has built its page and started
  And "Open Drive ↗" opens a working Drive page
```

```gherkin
@local
Scenario: [DRIVE-006] A local operator running a second Starkeep instance opens that instance's own Drive and library
  # Intent: confirmed
  # Note: Admin-web passes its environment to Drive, so Drive listens on `STARKEEP_DRIVE_PORT` and reads the data server on `STARKEEP_PORT`. LDS-082 in local-data-server.md owns the second instance's own data server.
  Given the local operator runs a second instance with its own `STARKEEP_DIR`, `STARKEEP_PORT`, and `STARKEEP_DRIVE_PORT`
  And each instance's library holds different files
  When the local operator presses "Open Drive ↗" on the second instance's admin-web
  Then Drive opens on the second instance's Drive port
  And Drive lists the second instance's files and none of the first instance's
```

```gherkin
@local
Scenario: [DRIVE-007] A local operator who updates Drive sees the new version after a restart without clearing the browser's cache
  # Intent: confirmed
  # Note: The page itself always revalidates, and only Drive's content-named build files are cached for good. `pnpm install` rebuilds Drive's page. Drive builds its page at start only when no build exists, so a pull without the install leaves the old page in place.
  Given the local operator opened Drive in a browser
  And the local operator then pulled a Starkeep update and ran `pnpm install`, as the upgrade steps say
  When the local operator restarts Drive and reloads the Drive tab
  Then the Drive tab shows the updated Drive page
```

Drive answers only on this computer's loopback address and refuses a write that another site's page sent. ACCESS-168, ACCESS-170, and ACCESS-171 in [users-and-access.md](users-and-access.md) own those rules for every local surface. Drive's refusals read "Drive answers on its loopback address only" and "Drive refuses requests from other sites".

## Drive's sharing switch

Drive's card carries the "Enable sharing" switch that decides whether Drive may create public links. SHARED-140, SHARED-141, and SHARED-142 in [common-data.md](common-data.md) own what the switch permits. This section owns how the switch appears on the card. The switch reads and writes a setting in the cloud with the cloud operator's AWS credentials, so the cloud operator uses it.

```gherkin
@local
Scenario: [DRIVE-008] A cloud operator sees Drive's "Enable sharing" switch only once the cloud is deployed
  # Intent: confirmed
  Given the cloud operator deployed the cloud from this computer
  When the cloud operator opens admin-web's Dashboard
  Then Drive's card shows an "Enable sharing" checkbox
  And on a computer with no cloud, Drive's card shows no such checkbox
```

```gherkin
@local
Scenario: [DRIVE-009] A cloud operator who signs in with cloud operator rights sees whether sharing is on and can change it
  # Intent: confirmed
  # Note: The checkbox stays greyed out until the cloud has answered. The checkbox is also greyed out while a change is saving. DRIVE-076 states what the checkbox looks like before the sign-in.
  Given the cloud operator deployed the cloud from this computer and is not signed in with cloud operator rights
  When the cloud operator signs in on admin-web's Dashboard with an account that has cloud operator rights
  Then Drive's "Enable sharing" checkbox shows whether sharing is on and can be changed
  And hovering over the checkbox shows "Lets Drive create public links to any file, including photo and video originals. Turning it off stops Drive's existing links."
```

```gherkin
@local
Scenario: [DRIVE-076] A cloud operator who has not signed in with cloud operator rights sees the sharing switch unchecked and greyed out
  # Intent: unclear Q20
  # Note: Drive's card does not read the setting until the sign-in with cloud operator rights, so the unchecked box says nothing about whether sharing is on.
  Given the cloud operator deployed the cloud from this computer and is not signed in with cloud operator rights
  When the cloud operator opens admin-web's Dashboard
  Then Drive's "Enable sharing" checkbox is unchecked and greyed out
```

```gherkin
@local
Scenario: [DRIVE-010] A cloud operator sees why the switch could not be read or changed
  # Intent: confirmed
  # Note: The reason is the failing step's own message, such as "Not signed in. Sign in from the dashboard first." when the sign-in with cloud operator rights has ended. A failed change leaves the checkbox at the state the cloud last confirmed.
  Given the cloud operator is signed in with cloud operator rights on the computer that deployed the cloud
  And the cloud cannot be reached
  When the cloud operator opens admin-web's Dashboard
  Then Drive's card shows the reason in red under the "Enable sharing" checkbox
  And the checkbox stays greyed out
```

```gherkin
@local
Scenario: [DRIVE-011] A local operator on a joined computer learns where Drive's sharing switch can be changed
  # Intent: unclear Q21
  # Test: apps/admin-web/__tests__/pages.test.tsx › "Drive's sharing switch on a joined computer > greys out Enable sharing and says only the computer that deployed the cloud can change it (DRIVE-011)"
  # Result: failing since 2026-12-11 (unit, 0e63bd4a): fails as expected, STA-173
  # Fails with: apps/admin-web/__tests__/pages.test.tsx › "Drive's sharing switch on a joined computer > greys out Enable sharing and says only the computer that deployed the cloud can change it (DRIVE-011)": expected 'Starkeep DriveFile browser, installed with the core.Built-inStoppedEnable sharingStart Drive' to match /only the computer that deployed (the|this) cloud/i
  # Defect: STA-173. On a joined computer, Drive's card shows the "Enable sharing" checkbox greyed out with no explanation.
  Given the local operator's computer joined a cloud that another computer deployed
  When the local operator opens admin-web's Dashboard
  Then Drive's card shows the "Enable sharing" checkbox greyed out
  And the card says that only the computer that deployed the cloud can change it
```

## The library

The Drive page opens on its Library view, under the heading "Starkeep Drive" and the line "Everything you own across all your apps — including data from apps that aren't cloud-installed. Each row shows whether it lives only on this device, only in the cloud, or is synced to both. The Trash lists what you have deleted, when each item goes for good, and lets you put one back. Links lists the files you have shared with a public link." Three buttons switch between the "Library", "Trash", and "Links" views. Drive shows every type, including files no other app can see (SHARED-004 in [common-data.md](common-data.md)), and never shows an app's own rows (APP-DATA-005 in [app-data.md](app-data.md)).

```gherkin
@local
Scenario: [DRIVE-012] A member sees each file in the library with its sync state, category, type, name, origin app, size, and last change
  # Intent: confirmed
  # Note: A file with no name shows its record id in the Name column. A missing size, category, or type shows "—".
  Given the member imported a 2.4 MB photo named "beach.jpg" with Photos on this computer
  When the member opens Drive
  Then the library table has the columns "Sync", "Category", "Type", "Name", "From (origin app)", "Size", and "Updated"
  And the photo's row shows its sync state, "image", "image/jpeg", "beach.jpg", "photos", "2.4 MB", and the time of its last change in the browser's local format
  And the row ends with a "Share link…" button
```

```gherkin
@local
Scenario: [DRIVE-013] A member sees the most recently changed files first
  # Intent: confirmed
  Given the member added "old.txt" last week and "new.txt" today
  When the member opens Drive
  Then "new.txt" appears above "old.txt" in the library table
```

```gherkin
@local
Scenario: [DRIVE-014] A member filters the library by type, and All shows every file again
  # Intent: confirmed
  Given the member's library holds 12 JPEG photos and 3 PDF documents
  When the member presses the "image/jpeg (12)" button above the table
  Then the table lists only the 12 photos
  And pressing "All" lists all 15 files again
  And the type buttons appear in order of their counts, largest first
```

```gherkin
@local @cloud
Scenario: [DRIVE-015] A member sees a type button for a type that only the cloud holds
  # Intent: confirmed
  # Note: When this computer and the cloud both hold a type, the button shows the larger of the two counts.
  Given the member's computer is signed in to the member's cloud
  And the member's cloud holds 4 PDF documents that have not reached this computer yet
  And this computer holds no PDF documents
  When the member opens Drive on this computer
  Then Drive offers a "document/pdf (4)" button
  And pressing it lists the 4 documents
```

```gherkin
@local
Scenario: [DRIVE-016] A member with no files reads "No files yet."
  # Intent: confirmed
  # Test: apps/drive/__tests__/page.test.tsx › "the records table > says so when there are no files yet"
  # Result: passing since 2026-12-10 (unit, aa081ddf)
  Given the member's library holds no files
  When the member opens Drive
  Then the Library view says "No files yet."
```

```gherkin
@local
Scenario: [DRIVE-017] A member with more than 500 files can reach every file in Drive
  # Intent: confirmed
  # Test: apps/drive/__tests__/page.test.tsx › "against Drive's own routes and a fake data server > lets the member reach every one of 800 files, the most recently changed first (DRIVE-017)"
  # Result: failing since 2026-12-11 (unit, 0e63bd4a): fails as expected, STA-174
  # Fails with: apps/drive/__tests__/page.test.tsx › "against Drive's own routes and a fake data server > lets the member reach every one of 800 files, the most recently changed first (DRIVE-017)": expected [ …(500) ] to have a length of 800 but got 500; the first row is file-499.png
  # Defect: STA-174. Drive shows 500 of the 800 files, the first 500 by record id, so the 300 most recently changed files are missing.
  Given the member's library holds 800 files
  When the member opens Drive
  Then the member can reach every one of the 800 files in the Library view
  And the most recently changed files are among the first the member sees
```

```gherkin
@local
Scenario: [DRIVE-018] A member sees a file added in another app appear in Drive without reloading
  # Intent: confirmed
  # Note: Any change to the library refreshes the view on screen: a file added to a watched folder, a file that arrives from another device, or a restore.
  Given the member has Drive open on the Library view
  When the member imports a photo with Photos
  Then the photo's row appears in Drive within a few seconds
  And the table does not flash "Loading…" while it updates
```

```gherkin
@local
Scenario: [DRIVE-019] A member sees a file deleted in another app leave the library without reloading
  # Intent: confirmed
  Given the member has Drive open on the Library view, listing "notes.txt"
  When the member deletes "notes.txt" in another app
  Then the row for "notes.txt" leaves Drive's table within a few seconds
  And the file appears in Drive's Trash view
```

```gherkin
@local
Scenario: [DRIVE-020] A member sees an open Drive keep updating after the data server restarts
  # Intent: confirmed
  # Test: apps/drive/__tests__/page.test.tsx › "live updates > keeps updating after the data server restarts, even when the browser's reconnect found it down (DRIVE-020)"
  # Result: failing since 2026-12-11 (unit, 0e63bd4a): fails as expected, STA-175
  # Fails with: apps/drive/__tests__/page.test.tsx › "live updates > keeps updating after the data server restarts, even when the browser's reconnect found it down (DRIVE-020)": expected 'Syncedimageimage/pngholiday.png…Share link…' to contain 'just-added.png'
  # Defect: STA-175. After the browser's reconnect finds the data server down, Drive stops updating, and the new photo appears only after a reload.
  # Coverage: partial. The test stands in for the browser's EventSource, which closes the stream for good on Drive's 502 as the EventSource standard says; no test drives a real browser across a data server restart.
  Given the member has Drive open on the Library view
  And the local operator restarted the data server from admin-web
  When the member imports a photo with Photos after the data server is running again
  Then the photo's row appears in Drive without a reload
```

## When the data server is not running

Drive reads the library through the computer's data server, so Drive shows nothing without it.

```gherkin
@local
Scenario Outline: [DRIVE-021] A member whose data server is stopped or has never run learns from Drive that the data server must be started
  # Intent: unclear Q22
  # Test: apps/drive/__tests__/page.test.tsx › "against Drive's own routes and a fake data server > says the data server is not running and names its card in admin-web, with no table (DRIVE-021)"
  # Result: failing since 2026-12-11 (unit, 0e63bd4a): fails as expected, STA-176
  # Fails with: apps/drive/__tests__/page.test.tsx › "against Drive's own routes and a fake data server > says the data server is not running and names its card in admin-web, with no table (DRIVE-021)": is stopped: expected 'LibraryTrashLinksAllCouldn\'t load records: fetch failed' to match /data server (is not|isn't) running/i; has never run on this computer: expected '…Couldn\'t load records: Starkeep Drive is not installed locally (no hmac_secret in the local-data-server registry). Is the local-data-server running?' to match /data server (is not|isn't) running/i
  # Defect: STA-176. Drive shows "Couldn't load records: fetch failed" for a stopped data server, and "Couldn't load records: Starkeep Drive is not installed locally (no hmac_secret in the local-data-server registry). Is the local-data-server running?" when the data server has never run.
  Given Drive is running on the member's computer
  And the computer's data server <state>
  When the member opens Drive
  Then Drive says that the data server is not running and names admin-web's Data Server card as the place to start it
  And Drive shows no library table

  Examples:
    | state                             |
    | is stopped                        |
    | has never run on this computer    |
```

## Where each file lives

Each library row's Sync column compares this computer's copy of the file with the cloud's. A computer that is signed in reads the cloud's list for Drive (ACCESS-067 in [users-and-access.md](users-and-access.md)). What travels between devices belongs to [sync.md](sync.md), for example SYNC-001 and SYNC-003.

```gherkin
@local @cloud
Scenario: [DRIVE-023] A member sees "Local only" on a file the cloud does not hold yet
  # Intent: confirmed
  Given the member's computer is signed in to the member's cloud
  And the member added "report.pdf" on this computer, and the file has not reached the cloud yet
  When the member opens Drive
  Then the row for "report.pdf" shows "Local only"
```

```gherkin
@local @cloud
Scenario: [DRIVE-024] A member sees "Synced" on a file that this computer and the cloud both hold
  # Intent: confirmed
  Given the member's computer is signed in to the member's cloud
  And "report.pdf" has reached the cloud since the member added it on this computer
  When the member opens Drive
  Then the row for "report.pdf" shows "Synced"
```

```gherkin
@local @cloud
Scenario: [DRIVE-025] A member sees "Modified locally" on a file whose latest change has not reached the cloud
  # Intent: confirmed
  # Note: A file whose copy on this computer is behind the cloud's shows "Synced", because nothing on this computer waits to go up.
  Given the member's computer is signed in to the member's cloud
  And a photo had reached the cloud before Photos made a new preview of it on this computer
  And that change has not reached the cloud yet
  When the member opens Drive
  Then the photo's row shows "Modified locally"
  And after the change reaches the cloud, the member's next visit to Drive shows "Synced" on the photo's row
```

```gherkin
@local @cloud
Scenario: [DRIVE-026] A member sees "Cloud only" on a file that is not on this computer
  # Intent: confirmed
  Given the member's computer is signed in to the member's cloud
  And the member added "plan.md" on another computer, and the file has reached the cloud but not this computer
  When the member opens Drive on this computer
  Then the row for "plan.md" shows "Cloud only"
```

```gherkin
@local @cloud
Scenario Outline: [DRIVE-027] A member sees "Archived" or "Restoring" beside a file whose cloud original is archived or coming back from the archive
  # Intent: confirmed
  # Note: Residency-and-stand-ins.md owns when an original archives, and SHARED-133 and SHARED-134 in common-data.md own bringing one back.
  Given the member's computer is signed in to the member's cloud
  And the cloud's original of a large photo <archive state>
  When the member opens Drive
  Then the photo's row shows its sync state and the badge "<badge>" beside it

  Examples:
    | archive state                    | badge     |
    | sits in the archive              | Archived  |
    | is coming back from the archive  | Restoring |
```

```gherkin
@local @cloud
Scenario: [DRIVE-028] A member whose computer is not signed in reads why Drive shows local data only
  # Intent: confirmed
  Given the member's computer has a cloud but is signed out of it
  When the member opens Drive
  Then Drive shows "Showing local data only — cloud view unavailable: This machine is not signed in to the cloud yet — sign in from admin-web"
  And the library still lists the files on this computer
```

```gherkin
@local
Scenario: [DRIVE-029] A member with no cloud sees no warning about the cloud
  # Intent: unclear Q23
  # Test: apps/drive/__tests__/page.test.tsx › "against Drive's own routes and a fake data server > shows the library with no warning about a cloud on a computer without one (DRIVE-029)"
  # Result: failing since 2026-12-11 (unit, 0e63bd4a): fails as expected, STA-177
  # Fails with: apps/drive/__tests__/page.test.tsx › "against Drive's own routes and a fake data server > shows the library with no warning about a cloud on a computer without one (DRIVE-029)": expected 'Showing local data only — cloud view unavailable: Cloud is not configured (no apiGatewayUrl / STARKEEP_CLOUD_URL)…' not to match /cloud/i
  # Defect: STA-177. Drive shows "Showing local data only — cloud view unavailable: Cloud is not configured (no apiGatewayUrl / STARKEEP_CLOUD_URL)" on every visit.
  Given the member uses Starkeep on this computer without any cloud
  When the member opens Drive
  Then Drive shows the library with no warning about a cloud
```

```gherkin
@local @cloud
Scenario: [DRIVE-030] A member whose cloud cannot be reached sees that each file's cloud state is unknown
  # Intent: unclear Q24
  # Test: apps/drive/__tests__/page.test.tsx › "against Drive's own routes and a fake data server > says each file's cloud state is unknown while the cloud cannot be reached (DRIVE-030)"
  # Result: failing since 2026-12-11 (unit, 0e63bd4a): fails as expected, STA-178
  # Fails with: apps/drive/__tests__/page.test.tsx › "against Drive's own routes and a fake data server > says each file's cloud state is unknown while the cloud cannot be reached (DRIVE-030)": expected 'Local onlydocumentdocument/pdfreport.pdf…' not to contain 'Local only'
  # Defect: STA-178. The row for "report.pdf" shows "Local only" while the cloud cannot be reached.
  Given the member's computer is signed in to the member's cloud
  And "report.pdf" reached the cloud last week
  And the cloud cannot be reached right now
  When the member opens Drive
  Then Drive shows "Showing local data only — cloud view unavailable:" followed by the reason
  And the row for "report.pdf" says that its cloud state is unknown rather than "Local only"
```

```gherkin
@local @cloud
Scenario: [DRIVE-031] A member opens a file of a type no app recognizes on the member's other computer
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/sync-over-wire.test.ts › "common records across the wire > a watched file of a type no app recognizes reaches the other computer as other/other, with its own bytes (DRIVE-031)"
  # Result: passing since 2026-12-11 (integration, 0e63bd4a)
  # Coverage: partial. The test reads, through the second computer's data server, the library, the file's bytes and the cloud listing from which Drive marks the row "Synced"; no test renders Drive's row or checks the name the download carries, and the cloud is the fake one of tier 1.
  Given the member signed two computers in to the member's cloud
  And the member added "notes.xyz" to a watched folder on the first computer
  And both computers have synced since
  When the member opens Drive on the second computer
  Then the row for "notes.xyz" shows "Synced" with the type "other/other"
  And opening "notes.xyz" from its name downloads the file's own bytes under that name
```

## Opening a file

A file's name in the library is a link when Drive can fetch the file's bytes through this computer. The link opens the file in a new browser tab. What stays on the computer afterwards belongs to [residency-and-stand-ins.md](residency-and-stand-ins.md), and what an app receives for the same read is SHARED-091 in [common-data.md](common-data.md).

```gherkin
@local
Scenario: [DRIVE-032] A member opens a file on this computer from its name in Drive
  # Intent: confirmed
  # Note: A record with no attached file shows its name as plain text.
  Given the member's library holds "beach.jpg" on this computer
  When the member presses "beach.jpg" in Drive's Name column
  Then the photo opens in a new browser tab
```

```gherkin
@local
Scenario Outline: [DRIVE-033] A member sees a photo, PDF, or text file opened in the browser as its own kind
  # Intent: confirmed
  # Note: Drive picks how the browser shows the file from the file's Starkeep type, so a file added from a watched folder, which carries no declared media type, still opens as its own kind.
  Given the member's library holds "<file>" of type <type> on this computer
  When the member presses "<file>" in Drive's Name column
  Then the browser shows <shown>

  Examples:
    | file         | type         | shown                       |
    | beach.jpg    | image/jpeg   | the photo                   |
    | paper.pdf    | document/pdf | the PDF in its viewer       |
    | notes.txt    | text/txt     | the text                    |
    | config.yaml  | text/yaml    | the text                    |
```

```gherkin
@local
Scenario: [DRIVE-073] A member gets a file that the browser cannot show as a download under its own name
  # Intent: confirmed
  Given the member's library holds "backup.xyz" on this computer
  When the member presses "backup.xyz" in Drive's Name column
  Then the browser saves the file as "backup.xyz"
```

```gherkin
@local @cloud
Scenario: [DRIVE-034] A member opens a synced file whose bytes are only in the cloud
  # Intent: confirmed
  # Note: RESIDENCY-027 in residency-and-stand-ins.md owns the original staying on the computer after this read.
  Given the member freed up space on this computer, so the original of "beach.jpg" is only in the cloud
  When the member presses "beach.jpg" in Drive's Name column
  Then the photo opens in a new browser tab
```

```gherkin
@local @cloud
Scenario: [DRIVE-035] A member learns why a "Cloud only" file cannot be opened from Drive yet
  # Intent: unclear Q25
  # Test: apps/drive/__tests__/page.test.tsx › "the records table > says on the name of a cloud-only row that the file has not reached this computer yet (DRIVE-035)"
  # Result: failing since 2026-12-11 (unit, 0e63bd4a): fails as expected, STA-180
  # Fails with: apps/drive/__tests__/page.test.tsx › "the records table > says on the name of a cloud-only row that the file has not reached this computer yet (DRIVE-035)": expected 'plan.md plan.md' to match /(not|n't) (yet )?(reached|on) this computer/i
  # Defect: STA-180. The name is plain text, and hovering over it shows only the name.
  # Note: The test asserts this scenario as written. Q25 recommends instead that the name opens the file from the cloud; an answer that picks it rewrites this scenario, its test and the `# Defect:` text in one commit.
  Given the member's computer is signed in to the member's cloud
  And "plan.md" shows "Cloud only" in Drive
  When the member hovers over "plan.md" in Drive's Name column
  Then the name is not a link
  And Drive says that the file has not reached this computer yet
```

```gherkin
@local
Scenario: [DRIVE-036] A member who opens an HTML or SVG file from Drive gets a download, so the file's script never runs inside Drive
  # Intent: unclear Q26
  # Test: apps/drive/__tests__/file-route.test.ts › "GET file route — what the member's browser does with the answer > makes the browser save an HTML or SVG file under its own name instead of opening it (DRIVE-036)"
  # Result: failing since 2026-12-11 (unit, 0e63bd4a): fails as expected, STA-181
  # Fails with: apps/drive/__tests__/file-route.test.ts › "GET file route — what the member's browser does with the answer > makes the browser save an HTML or SVG file under its own name instead of opening it (DRIVE-036)": page.html: expected 'inline; filename="page.html"; filename*=UTF-8\'\'page.html' to match /^attachment;.*filename="page\.html"/; drawing.svg: the same with 'inline; filename="drawing.svg"…'
  # Defect: STA-181. Drive serves both files with "Content-Disposition: inline" under their own types, so the browser opens them on Drive's address.
  Given the member's library holds "page.html" and "drawing.svg" on this computer
  When the member presses either name in Drive's Name column
  Then the browser saves the file under its own name instead of opening it
```

```gherkin
@local
Scenario: [DRIVE-440] A member who follows a Drive file link that another website changed sees the file as its own kind
  # Intent: confirmed
  # Test: apps/drive/__tests__/file-route.test.ts › "GET file route — no script runs on Drive's address > serves a text file as text when the link's type names a web page (DRIVE-440)"
  # Test: apps/drive/__tests__/file-link.test.ts › "fileLinkHref > points at the app's file route and leaves the type to the record (DRIVE-440)"
  # Result: no test yet
  # Note: Drive takes the file's kind from the file's record, never from the link.
  Given the member's library holds "notes.txt" of type text/txt on this computer
  And another website links to "notes.txt" in Drive with the link's type changed to a web page
  When the member follows that link
  Then the browser shows the text of "notes.txt"
  And no script in the file runs
```

```gherkin
@local
Scenario: [DRIVE-441] A member who opens a file that its app declared a web page sees no script in the file run
  # Intent: confirmed
  # Test: apps/drive/__tests__/file-route.test.ts › "GET file route — no script runs on Drive's address > sends nosniff and a sandbox with a file its app declared a web page (DRIVE-441)"
  # Result: no test yet
  Given the member's library holds "report.bin" on this computer, which holds a script
  And the app that added "report.bin" declared it a web page, under a type Drive does not know
  When the member presses "report.bin" in Drive's Name column
  Then no script in the file runs
```

```gherkin
@local
Scenario: [DRIVE-037] A member whose file's bytes cannot be fetched reads why in plain words
  # Intent: unclear Q27
  # Test: apps/drive/__tests__/file-route.test.ts › "GET file route — what the member's browser does with the answer > says in plain words that the bytes are not on this computer and could not be fetched from the cloud (DRIVE-037)"
  # Result: failing since 2026-12-11 (unit, 0e63bd4a): fails as expected, STA-182
  # Fails with: apps/drive/__tests__/file-route.test.ts › "GET file route — what the member's browser does with the answer > says in plain words that the bytes are not on this computer and could not be fetched from the cloud (DRIVE-037)": expected 'local-data-server /data/records/rec-1/file-url → 502 Bad Gateway {"error":"File not on this node, and the fetch from the cloud failed"}' to match /not on this computer/i
  # Defect: STA-182. The new tab shows `local-data-server /data/records/<id>/file-url → 502 Bad Gateway {"error":"File not on this node, and the fetch from the cloud failed"}`.
  Given the member removed a file from a watched folder before the file finished uploading to the cloud
  And the file's row still shows in Drive's library
  When the member presses the file's name
  Then the new tab says that the file's bytes are not on this computer and could not be fetched from the cloud
```

## The Trash

The "Trash" button switches Drive to the files the member deleted. The trash window, the restore itself, and reclaiming belong to [common-data.md](common-data.md): SHARED-107, SHARED-110, SHARED-114 to SHARED-117, SHARED-120, SHARED-122, SHARED-124, SHARED-199, and SHARED-200.

```gherkin
@local
Scenario: [DRIVE-038] A member sees deleted files, the most recent deletion first, with when each goes for good
  # Intent: confirmed
  # Note: The Trash has no column for where a file sat, because a file's folder is known only to the computer that watched it.
  Given the member deleted "draft.txt" last week and "photo.jpg" an hour ago
  When the member opens Drive's Trash view
  Then the Trash table has the columns "Category", "Type", "Name", "Size", "Deleted", and "Goes for good"
  And "photo.jpg" appears above "draft.txt"
  And each row shows when the file was deleted, when it goes for good, and a "Restore" button
  And hovering over a "Goes for good" value shows its exact date and time
```

```gherkin
@local
Scenario: [DRIVE-039] A member reads how long a deleted file is kept
  # Intent: confirmed
  Given the trash window is 30 days
  When the member opens Drive's Trash view
  Then the Trash says "A deleted item is kept for 30 days, then it is permanently deleted. Restoring it before then brings it back whole."
```

```gherkin
@local
Scenario Outline: [DRIVE-040] A member sees "in 12 days", "tomorrow", or "any time now" as a deleted file's time runs out
  # Intent: confirmed
  Given the trash window is 30 days
  And the member deleted "notes.txt" <when>
  When the member opens Drive's Trash view
  Then the row for "notes.txt" shows "<goes for good>" under "Goes for good"

  Examples:
    | when            | goes for good |
    | 18 days ago     | in 12 days    |
    | 29 days ago     | tomorrow      |
    | 31 days ago     | any time now  |
```

```gherkin
@local @cloud
Scenario: [DRIVE-041] A member whose computer cannot read the deployment's settings sees "unknown" and why
  # Intent: confirmed
  # Note: SHARED-115 and SHARED-126 in common-data.md own the unknown window itself.
  Given the member's computer cannot read the deployment's settings
  And the member deleted "notes.txt"
  When the member opens Drive's Trash view
  Then the Trash says "This machine cannot read the deployment's settings, so it does not know how long a deleted item is kept. Nothing will be permanently deleted until it can."
  And the row for "notes.txt" shows "unknown" under "Goes for good"
```

```gherkin
@local
Scenario: [DRIVE-042] A member with nothing deleted reads "Nothing deleted."
  # Intent: confirmed
  Given the member has deleted nothing
  When the member opens Drive's Trash view
  Then the Trash says "Nothing deleted."
```

```gherkin
@local
Scenario: [DRIVE-043] A member restores a deleted file and finds it in the library again
  # Intent: confirmed
  # Note: SHARED-116 owns what the restore brings back with the file, such as its stand-ins and labels.
  Given the member deleted "notes.txt" inside the trash window
  When the member presses "Restore" on the row for "notes.txt" in Drive's Trash view
  Then the button reads "Restoring…" and every other "Restore" button is greyed out until the restore finishes
  And "notes.txt" leaves the Trash
  And the Library view lists "notes.txt" again
```

```gherkin
@local
Scenario: [DRIVE-044] A member whose restore is refused reads why, and the Trash stays on screen
  # Intent: unclear Q28
  # Test: apps/drive/__tests__/page.test.tsx › "against Drive's own routes and a fake data server > says why a refused restore failed, and keeps the Trash on screen (DRIVE-044)"
  # Result: failing since 2026-12-11 (unit, 0e63bd4a): fails as expected, STA-183
  # Fails with: apps/drive/__tests__/page.test.tsx › "against Drive's own routes and a fake data server > says why a refused restore failed, and keeps the Trash on screen (DRIVE-044)": expected '…LibraryTrashLinksCouldn\'t load records: this record is not deleted, so there is nothing to restore' to match /notes\.txt.{0,40}(could not|couldn't) be restored/i
  # Defect: STA-183. Drive shows "Couldn't load records: this record is not deleted, so there is nothing to restore" and hides the Trash table.
  # Coverage: partial. The test checks that Drive names "notes.txt" as not restored and keeps the Trash table, not that Drive says why.
  # Note: The test asserts this scenario as written. Q28 recommends instead that Drive treats the file as restored and refreshes the Trash; an answer that picks it rewrites this scenario, its test and the `# Defect:` text in one commit.
  Given the member has Drive's Trash view open, listing "notes.txt"
  And the member restored "notes.txt" in another app a moment before Drive's Trash could refresh
  When the member presses "Restore" on the row for "notes.txt"
  Then Drive says that "notes.txt" could not be restored, and why
  And the Trash table stays on screen
```

```gherkin
@local
Scenario: [DRIVE-045] A member with more than 500 deleted files can reach every one in the Trash
  # Intent: confirmed
  # Test: apps/drive/__tests__/page.test.tsx › "against Drive's own routes and a fake data server > lets the member reach every one of 800 deleted files, the most recent deletions first (DRIVE-045)"
  # Result: failing since 2026-12-11 (unit, 0e63bd4a): fails as expected, STA-174
  # Fails with: apps/drive/__tests__/page.test.tsx › "against Drive's own routes and a fake data server > lets the member reach every one of 800 deleted files, the most recent deletions first (DRIVE-045)": expected [ …(500) ] to have a length of 800 but got 500; the first row is file-499.png
  # Defect: STA-174. The Trash shows 500 of the 800 deleted files, the first 500 by record id, so the 300 most recent deletions are missing.
  Given the member deleted 800 files within the trash window
  When the member opens Drive's Trash view
  Then the member can reach every one of the 800 files in the Trash
  And the most recent deletions are among the first the member sees
```

## Sharing a file with a public link

Each library row's "Share link…" button opens Drive's share dialog, headed "Share link". A Drive link is a direct link to one file: anyone holding it gets the file with no page around it. What a link serves a visitor belongs to [common-data.md](common-data.md): SHARED-163 to SHARED-168 and SHARED-173 to SHARED-176. Whether Drive may make links at all is the switch in SHARED-140 to SHARED-142.

```gherkin
@local @cloud
Scenario: [DRIVE-046] A member can share a file that the cloud holds
  # Intent: confirmed
  Given the member's computer is signed in to the member's cloud, and Drive's sharing switch is on
  And "report.pdf" shows "Synced" or "Cloud only" in Drive
  When the member presses "Share link…" on the row for "report.pdf"
  Then the "Share link" dialog opens
  And its "Title" field holds "report.pdf" and its "Link expires" choice reads "30 days"
  And the dialog offers "Cancel" and "Create link"
```

```gherkin
@local @cloud
Scenario Outline: [DRIVE-047] A member sees why a file not yet in the cloud cannot be shared
  # Intent: confirmed
  Given the member's computer is signed in to the member's cloud
  And a file's row shows "<sync state>" in Drive
  When the member hovers over the row's "Share link…" button
  Then the button is greyed out
  And Drive shows "<reason>"

  Examples:
    | sync state       | reason                                                 |
    | Local only       | This file is not in the cloud yet.                     |
    | Modified locally | This file has changes that are not in the cloud yet.   |
```

```gherkin
@local @cloud
Scenario: [DRIVE-048] A member whose computer cannot reach the cloud's links sees why no file can be shared
  # Intent: confirmed
  # Note: Any reason the links cannot be listed greys out every row's button, with that reason on hover.
  Given the member's computer has a cloud but is signed out of it
  When the member hovers over any row's "Share link…" button in Drive
  Then the button is greyed out
  And Drive shows "This machine is not signed in to the cloud yet — sign in from admin-web"
```

```gherkin
@local @cloud
Scenario: [DRIVE-049] A member shares a photo's largest stand-in by default and reads what a visitor sees
  # Intent: confirmed
  # Note: SHARED-163 in common-data.md owns what the visitor receives.
  Given the member's photo "beach.jpg" shows "Synced", and the cloud holds a stand-in for it
  When the member opens the photo's "Share link" dialog
  Then the dialog offers a "Share" choice between "Largest stand-in" and "Original"
  And "Largest stand-in" is chosen, with the text "Anyone with the link can see this at display size, with no location or camera details."
  And after the member presses "Create link", Drive's Links view lists the new link with "Stand-in" under "Shares"
```

```gherkin
@local @cloud
Scenario: [DRIVE-050] A member chooses to share a photo's original and reads that its location and camera details go with it
  # Intent: confirmed
  # Note: SHARED-164 in common-data.md owns what the visitor receives.
  Given the member opened the "Share link" dialog for a photo that has a stand-in in the cloud
  When the member chooses "Original"
  Then the dialog shows "Anyone with the link can download the original, including its location and camera details."
  And after the member presses "Create link", Drive's Links view lists the new link with "Original" under "Shares"
```

```gherkin
@local @cloud
Scenario: [DRIVE-051] A member shares a photo that has no stand-in in the cloud as its original, with no choice offered
  # Intent: confirmed
  Given the member's photo "scan.jpg" shows "Synced", and the cloud holds no stand-in for it
  When the member opens the photo's "Share link" dialog
  Then the dialog offers no "Share" choice
  And the dialog shows "Anyone with the link can download the original, including its location and camera details."
```

```gherkin
@local @cloud
Scenario: [DRIVE-052] A member shares a document and reads that any metadata inside it goes with it
  # Intent: confirmed
  # Note: SHARED-166 in common-data.md owns what the visitor receives.
  Given the member's document "report.pdf" shows "Synced"
  When the member opens the document's "Share link" dialog
  Then the dialog offers no "Share" choice
  And the dialog shows "Anyone with the link can download this file, including any metadata inside it."
```

```gherkin
@local @cloud
Scenario: [DRIVE-053] A member cannot choose the original of a photo whose original is archived
  # Intent: confirmed
  # Note: The same holds while the photo shows "Restoring". SHARED-173 in common-data.md owns the cloud's own refusal.
  Given the member's photo shows "Synced" and "Archived" in Drive
  When the member opens the photo's "Share link" dialog
  Then the "Original" choice is greyed out, with the text "This original is archived, so it cannot be shared as itself."
  And "Largest stand-in" stays chosen, and "Create link" works
```

```gherkin
@local @cloud
Scenario: [DRIVE-055] A member chooses how long a link lasts, 30 days unless the member picks another
  # Intent: confirmed
  # Note: SHARED-144 in common-data.md owns when each lifetime ends.
  Given the member opened the "Share link" dialog for a file
  When the member opens the "Link expires" choice
  Then the choice offers "1 day", "7 days", "30 days", "1 year", and "Never expires", with "30 days" chosen
  And a link created with "7 days" shows an expiry seven days away in Drive's Links view
```

```gherkin
@local @cloud
Scenario: [DRIVE-056] A member who retitles a link sees the file's extension kept
  # Intent: confirmed
  # Note: A title that already ends in the file's extension keeps it once, so "Holiday.JPG" stays "Holiday.JPG".
  Given the member opened the "Share link" dialog for "beach.jpg"
  When the member changes the title to "Holiday" and presses "Create link"
  Then Drive's Links view lists the link as "Holiday.jpg"
  And the link's address ends in "Holiday.jpg"
```

```gherkin
@local @cloud
Scenario: [DRIVE-057] A member cannot create a link with an empty title
  # Intent: confirmed
  # Note: The field takes at most 200 characters, so a member cannot type a title the cloud refuses for its length.
  Given the member opened the "Share link" dialog for a file
  When the member clears the "Title" field, or leaves only spaces in it
  Then "Create link" is greyed out
```

```gherkin
@local @cloud
Scenario: [DRIVE-058] A member confirms before sharing a file or an original over 100 MB, and declining creates nothing
  # Intent: confirmed
  # Note: The same question comes for any file over 100 MB that has no stand-in choice, such as a large PDF.
  Given the member opened the "Share link" dialog for a 150 MB video and chose "Original"
  When the member presses "Create link"
  Then the browser asks "This file is 150 MB. Every download of this file counts against your cloud's transfer allowance. Share it anyway?"
  And declining leaves the dialog open with no link created
  And accepting creates the link
```

```gherkin
@local @cloud
Scenario: [DRIVE-059] A member sharing a large photo's stand-in is not asked to confirm
  # Intent: confirmed
  Given the member opened the "Share link" dialog for a 150 MB photo with "Largest stand-in" chosen
  When the member presses "Create link"
  Then the link is created with no question about the file's size
```

```gherkin
@local @cloud
Scenario: [DRIVE-060] A member receives the new link's address and copies it
  # Intent: confirmed
  # Note: The address is the cloud's address followed by `/public-shares/<token>/file/<title>`, so a recipient sees the title in the address.
  Given the member filled in the "Share link" dialog for a file
  When the member presses "Create link"
  Then the button reads "Creating…" until the link exists
  And the dialog says "Anyone with this link can open the file." above the link's address
  And pressing "Copy link" copies the address and the button reads "Copied"
  And pressing "Done" closes the dialog
```

```gherkin
@local @cloud
Scenario: [DRIVE-061] A member whose photo's original was archived after Drive listed it reads why the link was refused
  # Intent: confirmed
  Given the member opened the "Share link" dialog for a photo and chose "Original"
  And the photo's original moved to the archive after Drive listed it
  When the member presses "Create link"
  Then the dialog shows "This original is archived. Share the largest stand-in instead." in red
  And the dialog stays open, so the member can choose "Largest stand-in" and try again
```

```gherkin
@local @cloud
Scenario: [DRIVE-062] A member whose Drive may not make links is pointed to admin-web
  # Intent: confirmed
  Given Drive's sharing switch is off
  And "report.pdf" shows "Synced" in Drive
  When the member opens the "Share link" dialog for "report.pdf"
  Then the dialog shows "Drive cannot create public links. Turn on “Enable sharing” on the Drive card in admin-web."
  And "Create link" is greyed out
```

## Drive's Links view

The "Links" button at the top of Drive opens the Links view, which lists the public links Drive made. Links made in other apps, such as a Photos album link, do not appear here. What a change, a replacement, and a stop do for a visitor belongs to [common-data.md](common-data.md): SHARED-146, SHARED-147, SHARED-148, and SHARED-177.

```gherkin
@local @cloud
Scenario: [DRIVE-063] A member sees Drive's links with each one's title, file, what it shares, and expiry
  # Intent: confirmed
  # Note: The expiry date follows the browser's language; the example shows a US-English browser. A link whose time has run out stays in the list and reads "Expired". Links appear in the order the member made them, oldest first.
  Given the member made a link titled "Holiday.jpg" to the largest stand-in of "beach.jpg" with "30 days" on 24 November 2026
  And the member made a link titled "report.pdf" to "report.pdf" with "Never expires"
  When the member presses "Links" in Drive
  Then Drive shows a table with the columns "Title", "File", "Shares", and "Expires"
  And the row for "Holiday.jpg" shows the file "beach.jpg", "Stand-in", and "Expires Dec 24, 2026"
  And the row for "report.pdf" shows the file "report.pdf", "Original", and "Never expires"
  And each row offers "Copy link" and "Stop sharing"
```

```gherkin
@local @cloud
Scenario: [DRIVE-064] A member with no links reads how to make one
  # Intent: confirmed
  Given the member's computer is signed in to the member's cloud
  And the member has made no link in Drive
  When the member presses "Links" in Drive
  Then Drive shows "No public links. Use “Share link…” on a file to make one."
```

```gherkin
@local @cloud
Scenario: [DRIVE-065] A member changes a link's expiry from the Links view
  # Intent: confirmed
  # Note: The choice offers "1 day from now", "7 days from now", "30 days from now", "1 year from now", and "Never expires". Each new expiry counts from the moment of the change (SHARED-146).
  Given Drive's sharing switch is on
  And the member's link "Holiday.jpg" reads "Expires Dec 24, 2026" in the Links view on 24 November 2026
  When the member opens the link's expiry choice and picks "7 days from now"
  Then the row for "Holiday.jpg" reads "Expires Dec 1, 2026"
  And the link's address stays the same
```

```gherkin
@local @cloud
Scenario: [DRIVE-066] A member replaces a link after confirming, and copies the new address
  # Intent: confirmed
  # Note: Declining the question leaves the link as it was. SHARED-147 owns what a visitor with the old address gets.
  Given Drive's sharing switch is on
  And the member's link "Holiday.jpg" is listed in the Links view
  When the member presses "Replace link" on its row and accepts "Replace this link? The old link stops working."
  Then the row stays in the list with the same title, file, and expiry
  And pressing "Copy link" on the row copies a new address that ends in "Holiday.jpg"
```

```gherkin
@local @cloud
Scenario: [DRIVE-067] A member stops sharing a link after confirming, and the link leaves the list
  # Intent: confirmed
  # Note: Declining the question leaves the link as it was. SHARED-148 and SHARED-177 own what a visitor gets after the stop.
  Given the member's link "Holiday.jpg" is listed in the Links view
  When the member presses "Stop sharing" on its row and accepts the question Stop sharing "Holiday.jpg"?
  Then the row for "Holiday.jpg" leaves the Links view
```

```gherkin
@local @cloud
Scenario: [DRIVE-068] A member whose Drive may no longer make links can still stop the links it made, but not change them
  # Intent: confirmed
  # Note: SHARED-142 owns what a visitor gets while the switch is off.
  Given the member made the link "Holiday.jpg" in Drive
  And the cloud operator has since turned Drive's sharing switch off
  When the member presses "Links" in Drive
  Then the Links view shows "Drive cannot create public links. Turn on “Enable sharing” on the Drive card in admin-web."
  And the row for "Holiday.jpg" shows its expiry as plain text, with no expiry choice and no "Replace link"
  And pressing "Stop sharing" and accepting removes the row
```

```gherkin
@local @cloud
Scenario: [DRIVE-069] A member whose computer cannot reach the cloud's links reads why
  # Intent: confirmed
  # Note: The library keeps working, and DRIVE-048 covers the greyed-out "Share link…" buttons.
  Given the member's computer has a cloud but is signed out of it
  When the member presses "Links" in Drive
  Then Drive shows "Public links are unavailable: This machine is not signed in to the cloud yet — sign in from admin-web"
```

```gherkin
@local
Scenario: [DRIVE-075] A member with no cloud reads in the Links view that public links need a cloud
  # Intent: unclear Q29
  # Test: apps/drive/__tests__/page.test.tsx › "against Drive's own routes and a fake data server > public links > says in the Links view that public links need a cloud, on a computer without one (DRIVE-075)"
  # Result: failing since 2026-12-11 (unit, 0e63bd4a): fails as expected, STA-177
  # Fails with: apps/drive/__tests__/page.test.tsx › "against Drive's own routes and a fake data server > public links > says in the Links view that public links need a cloud, on a computer without one (DRIVE-075)": expected '…Public links are unavailable: Cloud is not configured (no apiGatewayUrl / STARKEEP_CLOUD_URL)' to match /need(s)? a cloud/i
  # Defect: STA-177. The Links view shows "Public links are unavailable: Cloud is not configured (no apiGatewayUrl / STARKEEP_CLOUD_URL)".
  Given the member uses Starkeep on this computer without any cloud
  When the member presses "Links" in Drive
  Then Drive says that public links need a cloud and that this computer has none
```

```gherkin
@local @cloud
Scenario: [DRIVE-074] A member whose link change is refused because sharing was turned off reads what to do
  # Intent: unclear Q30
  # Test: apps/drive/__tests__/page.test.tsx › "against Drive's own routes and a fake data server > public links > points to Enable sharing and drops the link controls when a change is refused because sharing was turned off (DRIVE-074)"
  # Result: failing since 2026-12-11 (unit, 0e63bd4a): fails as expected, STA-184
  # Fails with: apps/drive/__tests__/page.test.tsx › "against Drive's own routes and a fake data server > public links > points to Enable sharing and drops the link controls when a change is refused because sharing was turned off (DRIVE-074)": expected 'LibraryTrashLinksstarkeep-drive was not approved to publish public linksTitleFileSharesExpiresLink A…Replace link…' to contain 'Drive cannot create public links. Turn on “Enable sharing” on the Drive card in admin-web.'
  # Defect: STA-184. Drive shows "starkeep-drive was not approved to publish public links" and keeps offering "Replace link" and the expiry choice.
  Given the member opened the Links view while Drive's sharing switch was on
  And the cloud operator has since turned the switch off
  When the member presses "Replace link" on a row and accepts the question
  Then the Links view shows "Drive cannot create public links. Turn on “Enable sharing” on the Drive card in admin-web."
  And the rows no longer offer "Replace link" or an expiry choice
```

```gherkin
@local @cloud
Scenario: [DRIVE-070] A member who filtered the library by type still sees each link's file name
  # Intent: confirmed
  # Test: apps/drive/__tests__/page.test.tsx › "against Drive's own routes and a fake data server > public links > shows each link's file name after the library was filtered by type (DRIVE-070)"
  # Result: failing since 2026-12-11 (unit, 0e63bd4a): fails as expected, STA-185
  # Fails with: apps/drive/__tests__/page.test.tsx › "against Drive's own routes and a fake data server > public links > shows each link's file name after the library was filtered by type (DRIVE-070)": expected 'Link A—OriginalNever expires…' to contain 'report.pdf'
  # Defect: STA-185. The link to "report.pdf" shows "—" in the File column.
  Given the member made a link to "report.pdf" and a link to "beach.jpg"
  And the member pressed the "image/jpeg (1)" button in the library
  When the member presses "Links" in Drive
  Then the row for each link shows its file's name, "report.pdf" and "beach.jpg"
```

## Drive in the cloud

Drive has a cloud identity that receives the member's common records, but no code of its own runs in the cloud. The deploy's Drive pass and its removal at teardown belong to [cloud-setup.md](cloud-setup.md): CLOUD-SETUP-040, CLOUD-SETUP-066, and CLOUD-SETUP-067. Drive's identity and its reach over every type belong to [users-and-access.md](users-and-access.md): ACCESS-036 and ACCESS-124.

```gherkin
@cloud
Scenario: [DRIVE-071] A cloud operator finds no Drive code running in the cloud deployment
  # Intent: confirmed
  # Note: Drive runs only on a member's computer, so nothing on the internet answers as Drive. A change that gives Drive cloud code needs the reachability pass in `docs/reachability-review-requirement.md`, because Drive can read every file the member owns.
  Given the cloud operator deployed Starkeep cloud, and the log showed the Drive pass finishing
  When the cloud operator lists the deployment's Lambda functions in the AWS console
  Then the console lists no function for Drive
```
