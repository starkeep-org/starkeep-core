# Local data server

This file specifies the local data server that runs on a member's computer. The local operator drives most scenarios from admin-web's local sections, from the computer's terminal, or in a folder the data server watches. Members appear where they act inside an app or on another device, or where they see the result in an app. The app developer appears where an app reads the data server's events stream or writes a file through it. The scope covers starting and stopping the data server from the Data Server card and from the `starkeep` command, start failures, the This Machine section's offline, join, and layout states, the library cutover script, watched folders, the Local folders dialog and the `starkeep folder` commands, the `data-server-ctl` command, local storage on disk, running several instances on one computer, the loopback-only listener, the events stream, and clearing local data, from admin-web, the reset script, or `starkeep reset-local`.

Related files:

- [cloud-setup.md](cloud-setup.md): deploying the cloud, the Join Existing Cloud button, and the restart after a deploy
- [app-lifecycle.md](app-lifecycle.md): installing, starting, and stopping installed apps, and their ports
- [users-and-access.md](users-and-access.md): signing a computer in, binding its library to one member, and the rule that local surfaces stay on this machine
- [common-data.md](common-data.md): records, deletion, trash, restore, and duplicate files
- [residency-and-stand-ins.md](residency-and-stand-ins.md): which bytes a computer keeps, and Free up space over a watched folder
- [sync.md](sync.md): what syncs, and a library coming back from the cloud after a clear
- [drive.md](drive.md): the Drive app and its own card

## Running the data server

### Starting it from admin-web

```gherkin
@local
Scenario: [LDS-001] A local operator who presses Start Data Server sees the Data Server card come online
  # Intent: confirmed
  Given the Data Server card shows "Offline"
  When the local operator presses "Start Data Server"
  Then the button shows a spinner during the start
  And the card's badge changes to "Running" once the start finishes
  And the card offers "Add Local Folder" in place of "Start Data Server"
```

```gherkin
@local
Scenario: [LDS-002] A local operator who presses Start in a stale tab sees the running data server, and finds no second copy
  # Intent: confirmed
  Given the data server runs
  And a second admin-web tab still shows the Data Server card as "Offline"
  When the local operator presses "Start Data Server" in the second tab
  Then the second tab's card changes to "Running"
  And the local operator finds one data server process serving the library, the one that ran before
```

```gherkin
@local
Scenario: [LDS-003] A local operator who starts the data server from a terminal sees it running in admin-web within a few seconds
  # Intent: confirmed
  Given the local operator has admin-web open, with the Data Server card showing "Offline"
  When the local operator starts the data server from a terminal
  Then the card's badge changes to "Running" within about five seconds, without a reload
```

```gherkin
@local
Scenario: [LDS-004] On the first start, the local operator finds a new data folder and a dashboard with no cloud
  # Intent: confirmed
  # Note: CLOUD-SETUP-001 in cloud-setup.md owns the two Cloud buttons.
  Given the computer has never run the data server
  When the local operator starts the data server
  Then the local operator finds the data folder, `~/.starkeep` by default, holding a new `config.json`
  And the Data Server card shows "Running"
  And the Cloud section offers "Deploy Starkeep Cloud" and "Join Existing Cloud"
```

### Stopping it

```gherkin
@local
Scenario: [LDS-005] A local operator who chooses Stop from the card's menu sees the card go offline
  # Intent: confirmed
  Given the Data Server card shows "Running"
  When the local operator chooses "Stop" from the card's menu
  Then the card's badge changes to "Offline"
  And the card says "The local data server must be running for local features to work."
  And the card offers "Start Data Server"
```

```gherkin
@local
Scenario: [LDS-006] A local operator who presses Start right after a Stop sees the data server running again, with no port-in-use message
  # Intent: confirmed
  # Note: Stop answers only once the old process has exited and released its port. `apps/admin-web/__tests__/integration/daemon.test.ts` › "a start right after a stop gets the same port, not 'port in use'" drives the shared stop path with an installed app.
  Given the data server runs
  When the local operator chooses "Stop" and presses "Start Data Server" as soon as the card shows "Offline"
  Then the card changes to "Running" again
  And no message says the data server's port is in use
```

```gherkin
@local
Scenario: [LDS-007] A local operator who chooses Stop sees the data server offline within seconds, even when it ignores the stop request
  # Intent: confirmed
  # Note: Stop waits five seconds after the polite stop signal, then forces the process to end and waits up to two more seconds.
  Given the data server runs and does not exit when asked to stop
  When the local operator chooses "Stop" from the card's menu
  Then the card shows "Offline" within about seven seconds of the choice
  And the local operator finds no data server process left running
```

```gherkin
@local
Scenario: [LDS-008] A local operator who chooses Stop in admin-web also ends a data server started from a terminal
  # Intent: confirmed
  Given the local operator started the data server from a terminal
  And the Data Server card shows "Running"
  When the local operator chooses "Stop" from the card's menu
  Then the terminal shows the data server exiting
  And the card shows "Offline"
```

```gherkin
@local
Scenario: [LDS-009] A local operator who presses Start while another program holds the data server's port finds that program still running
  # Intent: confirmed
  # Note: Stop refuses the same way, with "Port 9820 is bound by pid <pid> (<command>) which does not look like an app daemon; refusing to signal." The card offers Stop only while the data server answers its health check, so a local operator reaches that refusal only when the other program answers the health check too. LDS-014 covers the message Start gives.
  Given a program that is not a Node, pnpm, or npm process listens on the data server's port
  When the local operator presses "Start Data Server"
  Then the other program keeps running
  And the Data Server card does not show "Running"
```

```gherkin
@local
Scenario: [LDS-010] After a stop and a start, the local operator finds the library, watched folders, and sign-in as before
  # Intent: confirmed
  Given the library holds items from apps and from a watched folder
  And the computer joined a cloud and is signed in
  When the local operator stops the data server and starts it again
  Then the apps show the same items as before the stop
  And the Local folders dialog lists the same watched folders
  And the This Machine section names the same cloud and the same signed-in member as before the stop
```

### Port conflicts and orphaned processes

```gherkin
@local
Scenario: [LDS-011] The local operator sees an orphaned data server as running and can stop it
  # Intent: confirmed
  Given a data server still runs after admin-web lost its record of the process, for example after a crash
  When the local operator opens admin-web
  Then the Data Server card shows "Running"
  When the local operator chooses "Stop" from the card's menu
  Then the local operator finds no data server process left running
  And the card shows "Offline"
```

```gherkin
@local
Scenario: [LDS-012] A local operator who presses Start while an orphaned data server runs sees it running, and finds no second copy
  # Intent: confirmed
  Given a data server still runs after admin-web lost its record of the process
  And an admin-web tab still shows the Data Server card as "Offline"
  When the local operator presses "Start Data Server" in that tab
  Then the card changes to "Running"
  And the local operator finds one data server process, the orphaned one
  And after a later Stop, the local operator finds no data server process left running
```

```gherkin
@local
Scenario: [LDS-013] The local operator sees a data server that restarted after a settings change as running, and can stop it
  # Intent: confirmed
  Given the local operator changed this machine's settings, such as by joining a cloud, and the data server restarted itself to apply the change
  When the local operator opens admin-web
  Then the Data Server card shows "Running"
  When the local operator chooses "Stop" from the card's menu
  Then the local operator finds no data server process left running
  And the card shows "Offline"
```

```gherkin
@local
Scenario: [LDS-014] A local operator who presses Start while another program holds the data server's port learns which program to stop
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/integration/workspace-daemon-start.test.ts › "Start when another program holds the port > names the program that holds the data server's port (LDS-014)"
  # Test: apps/admin-web/__tests__/pages.test.tsx › "a start that fails on the Local cards > shows which program holds the data server's port, and stops the spinner (LDS-014)"
  Given a program that is not a Starkeep daemon listens on the data server's port
  When the local operator presses "Start Data Server"
  Then the Data Server card says "Port 9820 is already in use by pid <pid> (<command>), which does not look like a Starkeep daemon. Stop that process, then start 'local-data-server' again."
  And the card stops showing a spinner
```

### Start failures

```gherkin
@local
Scenario: [LDS-015] The local operator sees the data server's last log lines on the card when it exits during startup
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/integration/workspace-daemon-start.test.ts › "Start when the process exits during startup > says the data server exited, with its last log lines and its log file (LDS-015)"
  # Test: apps/admin-web/__tests__/pages.test.tsx › "a start that fails on the Local cards > shows the data server's last log lines and names the log file when it exits during startup (LDS-015)"
  # Coverage: partial. A stand-in process exits in place of the data server in the route test, and the card test answers Start with the route's message.
  Given the data server exits during startup, for example because its configuration cannot be read
  When the local operator presses "Start Data Server"
  Then the Data Server card says "'local-data-server' exited during startup."
  And the card shows the last lines of the data server's log and names the log file
  And the card stops showing a spinner
```

```gherkin
@local
Scenario: [LDS-016] The local operator learns the missing packages and the install command when the checkout's dependencies are missing
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/pages.test.tsx › "a start that fails on the Local cards > names the missing packages and the install command when the checkout's dependencies are missing (LDS-016)"
  # Coverage: partial. The card test answers Start with the route's message; no test removes the checkout's dependencies to make the route answer it, and no test checks that no data server process runs.
  Given the checkout's dependencies are not installed
  When the local operator presses "Start Data Server"
  Then the Data Server card says "'local-data-server' cannot start: <count> dependencies are not installed (<names>). Run `pnpm install` in <checkout folder>. Then try again."
  And the local operator finds no data server process running
```

```gherkin
@local
Scenario: [LDS-017] The local operator learns that the environment is at fault when Node cannot start processes
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/integration/workspace-daemon-start.test.ts › "Start for the data server, when Node cannot start processes > says the environment is at fault, and names a Snap sandbox (LDS-017)"
  # Test: apps/admin-web/__tests__/pages.test.tsx › "a start that fails on the Local cards > says the environment is at fault, and names the sandbox, when Node cannot start processes (LDS-017)"
  # Coverage: partial. The route test fakes a confined Node through a mocked child_process, and covers Snap but not Flatpak.
  Given admin-web runs on a Node that cannot start a child process, such as one confined by a sandbox
  When the local operator presses "Start Data Server"
  Then the Data Server card says "Environment check failed: this Node runtime could not spawn a child process that reads <checkout folder> and writes under <pids folder> (<detail>). No daemon can start until this is fixed."
  And the card names the sandbox when Node runs from a Snap package or inside a Flatpak
```

### From the terminal

The `starkeep` command and admin-web share one record of what runs, so a service that one starts, the other shows as running. The command's own conventions belong to [command-line.md](command-line.md). Starting and stopping one app belongs to [app-lifecycle.md](app-lifecycle.md).

```gherkin
@local
Scenario: [LDS-105] A local operator who runs start with no names gets the data server, Drive, and every app marked to run
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "start, stop and status > stops everything in reverse order and brings the same set back (LDS-107, LDS-105, APP-LIFE-227)"
  # Coverage: partial. No test checks admin-web's Data Server card.
  Given the local operator started "dice" earlier, which marked it to run
  And nothing runs on the computer now
  When the local operator runs "starkeep start"
  Then the output says "Started data-server on http://localhost:<port>.", then the same for drive, then for dice
  And the Data Server card in admin-web shows the data server running
```

```gherkin
@local
Scenario: [LDS-106] A local operator who starts from the terminal a data server that admin-web started is told it already runs
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "start, stop and status > says an app already runs when it does (LDS-106)"
  # Coverage: partial. The data server in the test started from the terminal, not from admin-web.
  Given the local operator started the data server from admin-web's Data Server card
  When the local operator runs "starkeep start data-server"
  Then the output says "data-server was already running on http://localhost:<port>."
  And the Data Server card keeps showing the data server running, with no restart
```

```gherkin
@local
Scenario: [LDS-107] A local operator who stops everything from the terminal gets the same set back at the next start
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "start, stop and status > stops everything in reverse order and brings the same set back (LDS-107, LDS-105, APP-LIFE-227)"
  # Coverage: partial. Admin-web does not run in the test.
  # Note: Stopping everything keeps each app's mark to run. Stopping one named app clears its mark (APP-LIFE-227).
  Given the data server, Drive, and "dice" run, and admin-web runs from "starkeep admin"
  When the local operator runs "starkeep stop"
  Then the output says admin-web, dice, drive, and data-server stopped, in that order
  When the local operator runs "starkeep start"
  Then the local operator finds the data server, Drive, and "dice" running again
```

```gherkin
@local
Scenario: [LDS-108] A local operator who stops a service that is not running is told so, and the command succeeds
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "start, stop and status > says a stopped service was not running, and succeeds (LDS-108)"
  Given Drive is not running
  When the local operator runs "starkeep stop drive"
  Then the output says "drive was not running."
  And the command exits with status 0
```

```gherkin
@local
Scenario: [LDS-173] A local operator who stops everything leaves a server of another checkout running, and learns how to end it
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "start, stop and status > leaves another checkout's server on Drive's port running, and stops the rest (LDS-173)"
  # Test: apps/admin-web/__tests__/integration/stop-own-server.test.ts › "Stop leaves a server that this Starkeep did not start running > keeps another checkout's data server, with no record and with a stale one"
  # Test: apps/admin-web/__tests__/integration/stop-own-server.test.ts › "Stop leaves a server that this Starkeep did not start running > keeps another checkout's admin-web on the recorded port"
  # Test: apps/admin-web/__tests__/integration/stop-own-server.test.ts › "Stop leaves a server that this Starkeep did not start running > keeps another Starkeep folder's app on an app's recorded port"
  Given the data server runs and this checkout's Drive does not
  And a server that the local operator started from another checkout, with another Starkeep folder, listens on Drive's port
  When the local operator runs "starkeep stop"
  Then the output says "Stopped data-server."
  And the output names the other server's process and folder, and says "run `kill <pid>`" to end it anyway
  And the command exits with status 1
  And the local operator finds the other checkout's server still running
```

```gherkin
@local
Scenario: [LDS-174] A local operator can stop a data server that restarted itself, even after its checkout moved or was removed
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/integration/stop-own-server.test.ts › "Stop ends its own server when the recorded pid is stale > in this checkout"
  # Test: apps/admin-web/__tests__/integration/stop-own-server.test.ts › "Stop ends its own server when the recorded pid is stale > in a checkout that moved after the start"
  # Test: apps/admin-web/__tests__/integration/stop-own-server.test.ts › "Stop ends its own server when the recorded pid is stale > in a worktree that no longer exists"
  # Test: apps/admin-web/__tests__/integration/stop-own-server.test.ts › "Stop ends its own server when the recorded pid is stale > started by an older version from another folder of the checkout, by its log"
  # Test: apps/admin-web/__tests__/integration/stop-own-server.test.ts › "Stop ends its own server when the recorded pid is stale > restarted by a settings change, by the log it then writes"
  # Coverage: partial. A stand-in server plays the data server.
  Given the data server restarted itself after a settings change
  And the local operator then moved the checkout to another folder, or removed the worktree that the data server started from
  When the local operator runs "starkeep stop data-server" from the moved checkout, or from another checkout
  Then the output says "Stopped data-server."
  And the local operator finds no data server process left running
```

```gherkin
@local
Scenario: [LDS-109] A local operator restarts the data server from the terminal
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "start, stop and status > restarts the data server (LDS-109)"
  # Coverage: partial. No test checks admin-web's Data Server card.
  Given the data server runs
  When the local operator runs "starkeep restart data-server"
  Then the output says "Stopped data-server." and then "Started data-server on http://localhost:<port>."
  And the Data Server card in admin-web shows the data server running
```

```gherkin
@local
Scenario: [LDS-177] A local operator who restarts everything while another checkout's server holds Drive's port gets the other services back
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "start, stop and status > starts the rest again when another checkout's server holds Drive's port (LDS-177)"
  Given the data server and "dice" run, "dice" is marked to run, and this checkout's Drive does not run
  And a server that the local operator started from another checkout, with another Starkeep folder, listens on Drive's port
  When the local operator runs "starkeep restart"
  Then the output says each of data-server and dice stopped and started again
  And the output names the other server's process and folder
  And the command exits with status 1
```

```gherkin
@local
Scenario: [LDS-124] A local operator who restarts with no names restarts the data server, Drive, and every app marked to run
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "start, stop and status > restarts the platform and the marked apps with no names, and leaves admin-web alone"
  # Coverage: partial. Admin-web does not run in the test.
  Given the data server, Drive, and "dice" run, "dice" is marked to run, and admin-web runs
  When the local operator runs "starkeep restart"
  Then the output says each of data-server, drive, and dice stopped and started again
  And admin-web keeps running, untouched
```

```gherkin
@local
Scenario: [LDS-130] A local operator restarts from the terminal the services that admin-web started
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "services admin-web started > restarts from the terminal the data server and Drive that admin-web started (LDS-130)"
  # Note: Coverage before the migration: The test presses the buttons and reads the cards through admin-web's own route handlers, and checks that each service runs as a new process.
  Given the local operator started the data server and Drive with admin-web's Start buttons
  When the local operator runs "starkeep restart data-server drive"
  Then the output says "Stopped data-server." and then "Started data-server on http://localhost:<port>."
  And the output says the same for drive
  And admin-web's Data Server and Drive cards show both running
```

```gherkin
@local
Scenario: [LDS-131] A local operator sees in the terminal the apps that admin-web started, with their addresses
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "services admin-web started > lists an app admin-web started, at the port admin-web's Open link uses (LDS-131)"
  # Note: Coverage before the migration: admin-web's Open link takes its port from the status route the test reads.
  Given the local operator started "dice" with admin-web's Start button
  When the local operator runs "starkeep status"
  Then the output lists "dice" as running at "http://localhost:<port>"
  And the port is the one admin-web's Open link uses
```

```gherkin
@local
Scenario: [LDS-110] A local operator whose service does not start sees why, how many failed, and a failing exit status
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "start, stop and status > says which service did not start, how many failed, and fails (LDS-110)"
  Given another program holds Drive's port
  When the local operator runs "starkeep start"
  Then the output says "Could not start drive:" with the reason
  And the output ends with "1 of 2 services did not start."
  And the command exits with status 1
```

```gherkin
@local
Scenario: [LDS-111] A local operator sees what runs on the computer, at which address, and the computer's sync state
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "start, stop and status > shows the services, a marked app that is stopped, the cloud and sync (LDS-111)"
  # Test: packages/cli/__tests__/status.test.ts › "the CLOUD line of starkeep status > shows a joined computer the address it joined by, and its sync sign-in (LDS-111)"
  # Coverage: partial. `packages/cli/__tests__/integration/local-scenarios.test.ts` › "shows the services, a marked app that is stopped, the cloud and sync (LDS-111)" (integration, local), on a computer that is signed out and joined to no cloud. `packages/cli/__tests__/status.test.ts` › "shows a joined computer the address it joined by, and its sync sign-in (LDS-111)" (unit, local, with a stand-in data server).
  # Note: A computer that does not sync shows "SYNC signed out". On the computer that deployed the cloud, CLOUD-SETUP-174 in cloud-setup.md owns the address.
  Given the data server and Drive run, "dice" is marked to run but stopped, and the computer is signed in to sync
  When the local operator runs "starkeep status"
  Then the SERVICES list shows data-server and drive as running with their addresses
  And the list shows dice as "stopped  (marked to run)"
  And the list shows whether admin-web runs
  And the output shows the joined cloud's address after "CLOUD", and "SYNC      signed in as <email>"
```

```gherkin
@local @cloud
Scenario Outline: [LDS-125] A local operator sees from the terminal when sync is still connecting or the library belongs to another account
  # Intent: confirmed
  # Note: Coverage before the migration: No test puts the sync state into "connecting" or "bound elsewhere".
  Given the computer's sync state is <state>
  When the local operator runs "starkeep status"
  Then the output shows "<line>"

  Examples:
    | state                                       | line                                                          |
    | connecting for "ana@example.com"            | SYNC      connecting as ana@example.com                       |
    | bound to the library of "ana@example.com"   | SYNC      this library belongs to another account (ana@example.com) |
```

```gherkin
@local
Scenario: [LDS-112] A local operator whose data server is stopped sees the sync state as unknown
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "with the data server stopped > shows the data server stopped and the sync state unknown (LDS-112)"
  Given the data server is stopped
  When the local operator runs "starkeep status"
  Then the output shows data-server as stopped
  And the output shows "SYNC      unknown (the data server is not answering)"
```

```gherkin
@local
Scenario: [LDS-113] A local operator follows the data server's log from the terminal
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "start, stop and status > prints the last lines of a log, as many as -n asks (LDS-113)"
  # Coverage: partial. No test follows the log with -f.
  Given the data server was started on this computer
  When the local operator runs "starkeep logs data-server -f"
  Then the output shows the log's last 50 lines and then each new line as the data server writes it
  And "-n 200" shows the last 200 lines first
```

```gherkin
@local
Scenario: [LDS-114] A local operator who asks for the log of something never started here is told there is none
  # Intent: confirmed
  # Test: packages/cli/__tests__/main.test.ts › "logs > says when a name has no log here (LDS-114)"
  Given "dice" was never started on this computer
  When the local operator runs "starkeep logs dice"
  Then the output says "No log for dice at <path>. It has not been started here."
  And the command exits with status 1
```

```gherkin
@local
Scenario: [LDS-115] A local operator opens admin-web from the terminal
  # Intent: confirmed
  # Note: Coverage before the migration: No test starts admin-web from the CLI.
  # Note: On a computer where no browser opens, such as one reached over SSH, the output adds "Open http://localhost:3000 in your browser."
  Given admin-web is not running
  When the local operator runs "starkeep admin"
  Then the output says "Starting admin-web…" and "admin-web runs at http://localhost:3000"
  And the browser opens admin-web's dashboard
  And "--no-open" starts admin-web without opening a browser
```

```gherkin
@local
Scenario: [LDS-122] A local operator whose platform update pulled new code finds the data server and Drive running again on it
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "applyPlatform > restarts the data server and Drive that were running, once the checkout moved"
  # Test: packages/cli/__tests__/update-platform.test.ts › "applyPlatform > leaves the cloud alone under --local"
  # Coverage: partial. The services are stand-ins, so no test checks the output or the code the services run.
  # Note: Admin-web may run under the local operator's own watcher, so the update leaves it running and says "admin-web keeps the old code until it restarts." "starkeep update --platform" does the same and also updates the cloud data server and Drive (CLOUD-SETUP-159).
  Given the data server and Drive run, and the platform checkout's upstream holds new commits
  When the local operator runs "starkeep update --platform --local"
  Then the output says "Stopping drive…" and "Stopping data-server…", then that each started again
  And the local operator finds the data server and Drive running the new code
  And the cloud's data server and Drive stay as they were, and no sign-in page opens
```

```gherkin
@local
Scenario: [LDS-127] A local operator who updates everything gets the platform first, then every app
  # Intent: confirmed
  # Note: Coverage before the migration: No test pulls the platform checkout, which in a test run is the checkout the test runs from.
  # Note: The platform goes first, because an app may need a newer platform, but a platform never needs a newer app.
  Given the platform checkout's upstream and "dice"'s repository both hold new commits
  When the local operator runs "starkeep update --all"
  Then the output says "Pulled <checkout>: <old commit> → <new commit>." and "Installing the new platform code, then continuing the update with it…"
  And the data server and Drive restart on the new code
  And the output then pulls "dice"'s repository and ends with "Updated dice."
```

```gherkin
@local
Scenario: [LDS-128] A local operator whose platform checkout holds uncommitted changes updates nothing, and is told how to update only the apps
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-continues.test.ts › "an update that continues in a new process > refuses a checkout with uncommitted changes, and names the update of the apps alone (LDS-128)"
  # Test: packages/cli/__tests__/update-continues.test.ts › "an update that continues in a new process > keeps the place the person named in the update of the apps alone (LDS-128)"
  # Note: Coverage before the migration: git is a stand-in.
  # Note: A developer's checkout often holds changes. "starkeep update --apps" and "starkeep update dice" update apps and leave the platform alone. The suggested command keeps "--local" or "--cloud" when the person named one, so "starkeep update --all --local" suggests "starkeep update --apps --local".
  Given the platform checkout holds uncommitted changes to tracked files
  When the local operator runs "starkeep update --all"
  Then the output says "<checkout> has uncommitted changes to tracked files:", lists the files, and says "Commit or stash them, then run the update again."
  And the output says "To update only the apps, run `starkeep update --apps`."
  And no repository moves, and no app updates
  And the command exits with status 1
```

```gherkin
@local
Scenario: [LDS-129] A local operator whose platform update stopped before the restart finds the services restarted by the next update
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "applyPlatform > restarts the services after a pull whose continued process stopped before the restart"
  # Coverage: partial. No test stops a continued update.
  Given "starkeep update --platform" pulled the platform checkout, and the continued update stopped before it restarted the data server and Drive
  When the local operator runs "starkeep update --platform" again
  Then the output says "Stopping drive…" and "Stopping data-server…", then that each started again
  And the data server and Drive run the new code
```

```gherkin
@local
Scenario Outline: [LDS-132] A local operator who pulled the platform checkout by hand gets the install and the restart from the next platform update
  # Intent: confirmed
  # Test: packages/cli/__tests__/wrapper-install-record.test.ts › "the wrapper on a checkout that changed since its last install > installs before update --platform and update --all start, with the restart pending (LDS-132)"
  # Test: packages/cli/__tests__/wrapper-install-record.test.ts › "the wrapper on a checkout that changed since its last install > neither installs nor marks a restart when the install matches the checkout"
  # Coverage: partial. `packages/cli/__tests__/wrapper-install-record.test.ts` › "installs before update --platform and update --all start, with the restart pending (LDS-132)" and "neither installs nor marks a restart when the install matches the checkout" (unit, a stand-in checkout and CLI). The restart is LDS-129's, through the same marker. No test runs the whole update.
  # Note: The wrapper compares the checkout's commit and lockfile with what the last install built (CLI-009). A changed lockfile alone counts too. The wrapper installs before the CLI starts, so the update never runs on the old install's packages.
  Given the data server and Drive run
  And the local operator pulled new commits into the platform checkout with git, and ran no "pnpm install" since
  When the local operator runs "<command>"
  Then the output shows no warning that the built packages may be stale
  And the output says "The checkout changed since its last install." and "Installing Starkeep's dependencies (pnpm install)…"
  And the update starts only after the install finished
  And the output says "<checkout> is up to date with origin/main."
  And the output says "Stopping drive…" and "Stopping data-server…", then that each started again
  And the data server and Drive run the new code
  And the next starkeep command shows no warning that the built packages may be stale

  Examples:
    | command                            |
    | starkeep update --platform --local |
    | starkeep update --all              |
```

```gherkin
@local
Scenario: [LDS-133] A local operator whose platform checkout predates the install record gets the install and the restart from the next platform update
  # Intent: confirmed
  # Test: packages/cli/__tests__/wrapper-install-record.test.ts › "the wrapper on a checkout that changed since its last install > does the same for a checkout with no record of its last install (LDS-133)"
  # Coverage: partial. `packages/cli/__tests__/wrapper-install-record.test.ts` › "does the same for a checkout with no record of its last install (LDS-133)" (unit, a stand-in checkout and CLI). No test installs a real checkout from before the record.
  # Note: Other commands on such a checkout show no warning, because the wrapper cannot tell whether the install is current. `starkeep doctor` reports the missing record.
  Given the data server and Drive run
  And the platform checkout was last installed before Starkeep recorded its installs, or before the starkeep command existed
  And the local operator pulled new commits into the platform checkout with git
  When the local operator runs "pnpm starkeep update --all" in the checkout
  Then the output says "The checkout has no record of its last install." and "Installing Starkeep's dependencies (pnpm install)…"
  And the update starts only after the install finished
  And the output says "Stopping drive…" and "Stopping data-server…", then that each started again
  And the data server and Drive run the new code
```

### Services on older code than the checkout

A service runs older code than the platform checkout when it started before the checkout last moved, such as after a pull by hand.

```gherkin
@local
Scenario: [LDS-170] A local operator who pulled and installed the platform checkout by hand gets the restart from the next platform update
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "applyPlatform: services on older code (STA-392) > restarts the data server and Drive when one runs older code than the checkout, though nothing was pulled (LDS-170)"
  # Coverage: partial. The services, the pull and the judge of the services' code are stand-ins, so no test checks the pull's output or the code the restarted services run.
  # Note: The 2026-12-13 report: the data server kept code from three days before, and every cloud sync failed with 426.
  Given the data server and Drive run
  And the local operator then pulled new commits into the platform checkout with git and ran "pnpm install"
  When the local operator runs "starkeep update --platform --local"
  Then the output says that the checkout is up to date with origin/main
  And the output says "Stopping drive…" and "Stopping data-server…", then that each started again
  And the data server and Drive run the checkout's code
```

```gherkin
@local
Scenario: [LDS-171] A local operator whose data server and Drive already run the checkout's code keeps them running through a platform update
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-platform.test.ts › "applyPlatform: services on older code (STA-392) > restarts nothing when the services run the checkout's code and nothing was pulled (LDS-171)"
  # Coverage: partial. The judge of the services' code is a stand-in.
  Given the data server and Drive started after the platform checkout last moved
  And the platform checkout has nothing to pull
  When the local operator runs "starkeep update --platform --local"
  Then the output shows neither "Stopping drive…" nor "Stopping data-server…"
```

```gherkin
@local
Scenario Outline: [LDS-172] A local operator sees "Restart needed" in admin-web for a service that runs older code than the checkout
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/data-server-card.test.ts › "a service on older code than the checkout (STA-392) > shows Restart needed on the Data Server card and the Drive section, with the fix (LDS-172)"
  # Test: apps/admin-web/__tests__/local-drive-section.test.tsx › "the Drive section > shows Restart needed and the fix while Drive runs older code than the checkout (LDS-172)"
  # Test: apps/admin-web/__tests__/local-drive-section.test.tsx › "the Drive section > shows Running while Drive runs the checkout's code (LDS-172)"
  # Test: apps/admin-web/__tests__/exec-daemon-status-route.test.ts › "GET /api/exec/daemon/status (STA-392) > carries stale for a data server and a Drive on older code (LDS-172)"
  # Coverage: partial. The judge of the services' code is a stand-in, no test restarts a service, and the Data Server card's rendering waits for the owner's visual review.
  # Note: An admin-web that started before the pull shows the badge only after its own restart. `starkeep doctor` names such an admin-web (CLI-080).
  Given the <service> started before the local operator pulled new commits into the platform checkout
  When the local operator opens admin-web's Dashboard
  Then the <place> shows "Restart needed" and says "Run `starkeep restart`."
  When the local operator runs "starkeep restart" and opens the Dashboard again
  Then the <place> shows "Running"

  Examples:
    | service     | place            |
    | data server | Data Server card |
    | Drive       | Drive section    |
```

### This machine's settings

```gherkin
@local
Scenario: [LDS-018] A local operator who joins a cloud finds the computer's open apps working without a reload
  # Intent: confirmed
  Given the data server runs and an app is open on the computer
  When the local operator joins a cloud from the This Machine section
  Then the open app shows current data without a reload
  And the This Machine section names the new cloud address
```

- [LDS-019] A web page cannot change this machine's settings: see ACCESS-169 in [users-and-access.md](users-and-access.md).

```gherkin
@local
Scenario: [LDS-020] A local operator who edits the settings file by hand sees the change take effect at the next start
  # Intent: confirmed
  # Note: The data server reads `config.json` once, at startup. `nodeId` in the file never changes, even through a settings change from admin-web.
  Given the data server runs
  When the local operator edits `config.json` in the data folder by hand, for example to change how often sync pulls
  Then changes from other devices keep arriving at the earlier pace while the data server keeps running
  And changes arrive at the edited pace after the local operator stops and starts the data server
```

## The This Machine section

```gherkin
@local
Scenario Outline: [LDS-021] A local operator whose data server is stopped is asked to start it
  # Intent: confirmed
  Given the data server is stopped on <machine>
  When the local operator opens admin-web's dashboard
  Then <place> says "<copy>"
  And the section offers no sign-in form and no join form

  Examples:
    | machine                                  | place                                  | copy                                                              |
    | the computer that administers the cloud  | the line under the Local heading       | Start the local data server to sign this machine in.              |
    | a computer that joined a cloud by address | the This Machine section               | Start the local data server to join a cloud or sign this machine in. |
```

```gherkin
@local
Scenario: [LDS-022] A local operator on a computer with no cloud can join one by its address, for a second computer or someone else's cloud
  # Intent: confirmed
  Given the computer has neither deployed nor joined a cloud
  And the data server runs
  When the local operator presses "Join Existing Cloud"
  Then a form says "Already deployed Starkeep Cloud from another computer, or have an account on someone else's cloud? Enter the cloud's address to sync this computer with it."
  And the form offers a "Cloud address" field and a "Join" button
  And "Join" stays disabled while the field is empty
```

```gherkin
@local
Scenario: [LDS-023] After joining a cloud, the local operator sees a restart notice and then a sign-in form for that cloud
  # Intent: confirmed
  # Note: The section checks the data server once, three seconds after Join. A restart that takes longer leaves the section showing "Start the local data server to join a cloud or sign this machine in." until the local operator reloads the page. ACCESS-062 in users-and-access.md owns the sign-in itself.
  Given the computer has neither deployed nor joined a cloud
  And the local operator opened the join form
  When the local operator enters the cloud's https address and presses "Join"
  Then the section says "Restarting the local data server…"
  And the section then says "Sign in with your Starkeep account to sync local apps with <address>. The sign-in opens in this browser." above a "Sign in to sync" button
```

```gherkin
@local
Scenario Outline: [LDS-024] The local operator cannot join with an address that is not an https URL
  # Intent: confirmed
  Given the computer has neither deployed nor joined a cloud
  When the local operator enters "<address>" in the join form and presses "Join"
  Then the section shows "Could not complete" with "The cloud address must be an https URL."
  And the join form stays in place with the address the local operator typed

  Examples:
    | address                   |
    | http://cloud.example.com  |
    | cloud.example.com         |
    | https://                  |
```

- [LDS-025] Join refuses a request sent from another site's page: see ACCESS-169 in [users-and-access.md](users-and-access.md).

```gherkin
@local
Scenario: [LDS-026] A local operator who joins with a trailing slash sees the cloud's address without it
  # Intent: confirmed
  Given the computer has neither deployed nor joined a cloud
  When the local operator joins with "https://cloud.example.com/"
  Then the sign-in line names "https://cloud.example.com", without the trailing slash
```

```gherkin
@local
Scenario: [LDS-027] A local operator on the computer that administers the cloud sees the sign-in line under Local, naming "this cloud"
  # Intent: confirmed
  # Note: The administering computer reaches the cloud through its API gateway, which is not the address other devices sign in with, so the line names no address. CLOUD-SETUP-003 in cloud-setup.md owns the Cloud address line.
  Given the cloud was deployed from this computer
  And the computer is signed in with the local operator's account
  When the local operator opens admin-web's dashboard
  Then the Local heading shows "Local apps sync with this cloud as <email>." with a "Sign out" link
  And the line sits above the Data Server card, with no "This machine" heading or card border of its own
```

```gherkin
@local
Scenario: [LDS-028] A local operator who presses Join Existing Cloud sees the join form with no heading of its own
  # Intent: confirmed
  Given the computer has neither deployed nor joined a cloud
  When the local operator presses "Join Existing Cloud"
  Then the join form appears beneath the button with no "This machine" heading
  And after the local operator joins and reloads the page, the Cloud section shows the section under a "This machine" heading
```

### Joining a cloud from the terminal

```gherkin
@local @cloud
Scenario: [LDS-119] A local operator joins an existing cloud from the terminal and signs the computer in to sync
  # Intent: confirmed
  # Test: packages/cli/__tests__/setup-join.test.ts › "setup --join > records the address, waits for the restart, then signs in to sync (LDS-119)"
  # Coverage: partial. The sync sign-in is a stand-in, so no test checks the closing line or the This Machine section.
  # Note: A data server that is not running starts first. The sync sign-in itself belongs to users-and-access.md (ACCESS-211).
  Given the computer has neither deployed nor joined a cloud
  When the local operator runs "starkeep setup --join https://d123.cloudfront.net"
  Then the output says "This computer joins https://d123.cloudfront.net. Restarting the data server…"
  And the sign-in page opens for the computer's sync sign-in
  When the local operator signs in there
  Then the output ends with "This computer syncs with https://d123.cloudfront.net."
  And the This Machine section shows the joined cloud and the computer signed in
```

```gherkin
@local
Scenario: [LDS-120] A local operator who gives a join address that is not https is told the form it takes
  # Intent: confirmed
  # Test: packages/cli/__tests__/setup-join.test.ts › "setup --join > refuses an address that is not https with status 2, and joins nothing (LDS-120)"
  When the local operator runs "starkeep setup --join http://d123.cloudfront.net"
  Then the output says "--join takes the cloud's https address, such as https://d123.cloudfront.net."
  And the command exits with status 2, and the computer joins no cloud
```

```gherkin
@local
Scenario: [LDS-121] A local operator whose data server does not come back after the join is told where to look
  # Intent: confirmed
  # Test: packages/cli/__tests__/setup-join.test.ts › "setup --join > says where to look when the data server does not come back (LDS-121)"
  Given the data server fails to start again after it records the cloud's address
  When the local operator runs "starkeep setup --join https://d123.cloudfront.net"
  Then the output says "The data server did not come back after the restart. Run `starkeep logs data-server`."
  And the command exits with status 1
```

```gherkin
@local
Scenario: [LDS-123] A local operator whose computer already belongs to a cloud cannot join another one from the terminal
  # Intent: confirmed
  # Test: packages/cli/__tests__/setup-join.test.ts › "setup --join > refuses another cloud on a computer that already has one, and changes nothing (LDS-123)"
  # Coverage: partial. No test opens the This Machine section.
  # Note: Admin-web offers Join only to a computer with no cloud (LDS-022). A rerun with the same address resumes the join. A computer whose own deploy has started belongs to that cloud already.
  Given the computer already syncs with the cloud at https://d123.cloudfront.net
  When the local operator runs "starkeep setup --join https://d456.cloudfront.net"
  Then the output says "This computer already belongs to https://d123.cloudfront.net. Moving a computer to another cloud is not supported."
  And the This Machine section still shows the computer syncing with https://d123.cloudfront.net
  And the command exits with status 1
```

## Library ownership

- [LDS-029] The first sign-in binds this machine's library to the signed-in member: see ACCESS-077 in [users-and-access.md](users-and-access.md).
- [LDS-030] Signing in as another account stops sync and says the library belongs to another account: see ACCESS-079 in [users-and-access.md](users-and-access.md).
- [LDS-031] Sync resuming after a wrong-account sign-in: see ACCESS-079 in [users-and-access.md](users-and-access.md).

```gherkin
@local
Scenario: [LDS-097] A local operator whose stored sign-in does not match the library's owner sees which account owns the library, with a way out
  # Intent: confirmed
  Given the computer's library is bound to one member
  And the computer still holds a sign-in for a second member, for example after the local operator copied another computer's library database into the data folder
  When the local operator starts the data server and opens admin-web's dashboard
  Then the This Machine section shows an alert titled "This machine does not sync" that says the library belongs to <owner email> and that sync stays off
  And the section offers a "Sign out" link beneath the alert
  And the section offers no "Local apps sync with" line
```

### The library cutover script

```gherkin
@local
Scenario: [LDS-032] A local operator who dry-runs the library cutover script sees what it would change, and the library stays unchanged
  # Intent: confirmed
  Given the computer's library was written before per-member storage keys existed
  And the data server is stopped
  When the local operator runs `apps/local-data-server/scripts/cutover-local-library.ts` without `--yes`
  Then the output names the library folder, the number of keys to rewrite per column, the folders to move, and the retired platform records to delete
  And the output ends with "Dry run. Pass --yes to apply."
  And a second dry run prints the same counts
```

```gherkin
@local
Scenario: [LDS-033] A local operator who runs the library cutover script sees a snapshot made first and every table checked afterwards
  # Intent: confirmed
  Given the computer's library was written before per-member storage keys existed
  And the data server is stopped
  When the local operator runs the cutover script with `--yes`
  Then the output names a snapshot folder under `backups/` in the data folder before it reports any change
  And the output lists each file table with its live files and the files missing on disk
  And the output ends with "Done. Every check passed. Start the local data server and connect this machine."
```

```gherkin
@local
Scenario: [LDS-099] A local operator whose cutover checks fail is told to restore from the snapshot
  # Intent: confirmed
  Given the computer's library was written before per-member storage keys existed
  And the library is in a state that fails one of the checks after the change
  And the data server is stopped
  When the local operator runs the cutover script with `--yes`
  Then the output says "CHECKS FAILED. Restore from <snapshot folder> before starting the server."
  And the output then lists each failed check
  And the command exits with an error
```

```gherkin
@local
Scenario: [LDS-034] A local operator cannot run the library cutover script while the data server runs
  # Intent: confirmed
  # Note: The script also stops with "no library at <database path>" when the data folder holds no database.
  Given the data server runs
  When the local operator runs the cutover script, with or without `--yes`
  Then the local operator sees the script stop with "<database path> is open by pid <pid>. Stop the local data server first."
  And the local operator finds the library unchanged
```

## Watched folders

### Adding and removing folders

```gherkin
@local
Scenario: [LDS-035] A local operator who adds a folder finds its files in the library, and the Data Server card shows the folder and file counts
  # Intent: confirmed
  Given the data server runs and the local operator watches no folder
  And a folder on the computer holds three files
  When the local operator presses "Add Local Folder", enters the folder's path, and presses "Add folder"
  Then the Local folders dialog says "Watch started: <folder path>"
  And the dialog lists the folder with the state "watching" and "3/3"
  And the Data Server card says "1 folder · 3/3 files"
  And the three files appear as items in the library, for example in Drive
```

```gherkin
@local
Scenario: [LDS-036] A local operator can name a folder in the home folder with a path that starts with `~`
  # Intent: confirmed
  Given the home folder holds a folder named Photos
  When the local operator adds the folder "~/Photos" in the Local folders dialog
  Then the dialog lists the folder by its full path inside the home folder
  And the folder's files appear in the library
```

```gherkin
@local
Scenario Outline: [LDS-037] A local operator who adds a folder that cannot be watched is told why
  # Intent: confirmed
  Given the data server runs
  When the local operator adds a path where <situation> in the Local folders dialog
  Then the dialog shows "<message>" beneath the path field
  And the dialog's folder list stays as it was

  Examples:
    | situation                        | message                                                        |
    | nothing exists                   | Directory does not exist                                       |
    | a file sits                      | Path is not a directory                                        |
    | an already watched folder sits   | A watch for this directory already exists.                     |
    | a folder the local operator cannot read sits | the system's error, such as "EACCES: permission denied, scandir '<path>'" |
```

```gherkin
@local
Scenario: [LDS-038] A local operator who removes a folder chooses whether to keep its files in the library
  # Intent: confirmed
  Given the local operator watches a folder whose files are in the library
  When the local operator presses "Remove" on the folder's row in the Local folders dialog
  Then the dialog asks whether to keep the folder's files in the library or remove them, with keeping chosen
  And after the local operator confirms the choice to keep them, the dialog no longer lists the folder
  And the folder's files stay in the library
  And a file the local operator adds to the folder afterwards does not appear in the library
```

```gherkin
@local
Scenario: [LDS-101] A local operator who removes a folder and chooses to remove its files finds them in the trash
  # Intent: confirmed
  # Note: The items keep linking to the files in the folder. A file the local operator later deletes from the former watched folder leaves its item in the library with nothing to open and no report.
  Given the local operator watches a folder whose files are in the library
  When the local operator presses "Remove" on the folder's row, chooses to remove its files, and confirms
  Then the dialog no longer lists the folder
  And the folder's files leave the library
  And the local operator can restore the files from the trash
  And the files stay in the folder on disk
```

```gherkin
@local
Scenario: [LDS-039] A local operator finds watched folders back after a restart, with the files added while the data server was stopped
  # Intent: confirmed
  Given the local operator watches a folder
  And the local operator stopped the data server
  When the local operator adds a file to the folder and starts the data server again
  Then the Local folders dialog lists the folder again
  And the new file appears in the library
```

```gherkin
@local
Scenario: [LDS-040] A local operator whose watched folder cannot be read at the next start sees an error state on its row
  # Intent: confirmed
  # Note: The row shows the state word only, not the system's error.
  Given the local operator watches a folder
  And the folder became unreadable, or was removed, while the data server was stopped
  When the local operator starts the data server and opens the Local folders dialog
  Then the folder's row shows the state "error"
  And the dialog reports none of the folder's files as possibly lost
  And the folder's items stay in the library
```

```gherkin
@local
Scenario: [LDS-041] A local operator who watches a folder finds the data folder barely grows, because the library links to the files
  # Intent: confirmed
  Given the local operator watches a folder that holds 2 GB of files
  When the local operator checks the data folder's size after the files appear in the library
  Then the local operator finds that the data folder grew by far less than 2 GB
  And opening one of the items in an app shows the file from the folder
```

```gherkin
@local
Scenario: [LDS-910] A local operator who also adds a subfolder of a watched folder finds each file once in the library
  # Intent: confirmed
  Given the local operator watches a folder with a subfolder that holds `beach.jpg`
  When the local operator adds the subfolder in the Local folders dialog too
  Then the dialog lists both folders
  And the library holds one item named `beach.jpg`
```

### Which files join the library

```gherkin
@local
Scenario: [LDS-042] A local operator finds every non-empty file in the library, shown by each app that reads its type
  # Intent: confirmed
  Given the local operator watches a folder
  When the local operator adds a `.jpg` file, a `.txt` file, and a file with an extension Starkeep does not know
  Then Drive, which reads every type, lists all three files as items
  And Photos shows the `.jpg` file and neither of the other two
```

```gherkin
@local
Scenario: [LDS-043] A local operator never finds system clutter files in the library
  # Intent: confirmed
  Given the local operator watches a folder
  When the local operator copies a `.DS_Store`, a `Thumbs.db`, and a `.gitkeep` file into the folder
  Then none of the three files appears in the library
  And the folder's file count in the Local folders dialog does not include them
```

```gherkin
@local
Scenario: [LDS-044] A local operator finds a watched folder's large files in the library, and its empty files left out with a count
  # Intent: confirmed
  Given the local operator watches a folder
  When the local operator saves an empty file and a 150 MB video into the folder
  Then the video appears in the library
  And the empty file does not appear in the library
  And the Local folders dialog counts the empty file as skipped
```

- [LDS-045] An item from a watched file carries the file's own creation and modification dates: see SHARED-019 in [common-data.md](common-data.md).

```gherkin
@local
Scenario: [LDS-047] A local operator who adds a watch without recursion finds the subfolders' files left out
  # Intent: confirmed
  Given a folder holds `top.jpg` and a subfolder that holds `deep.jpg`
  When the local operator runs `data-server-ctl watch add <folder> --no-recursive`
  Then `top.jpg` appears in the library
  And `deep.jpg` does not appear in the library
```

### Files appearing and changing

```gherkin
@local
Scenario: [LDS-048] A local operator who adds a file to a watched folder finds it in the library
  # Intent: confirmed
  Given the local operator watches a folder
  When the local operator saves a new file into the folder
  Then the file appears as an item in the library within a few seconds, without a restart
```

```gherkin
@local
Scenario: [LDS-049] A local operator who edits a watched file finds a new item that shows the new content
  # Intent: confirmed
  Given the local operator watches a folder that holds `notes.txt`
  When the local operator edits `notes.txt` and saves new content
  Then the library holds a new item for `notes.txt`
  And opening the new item shows the new content
```

```gherkin
@local
Scenario: [LDS-050] A local operator who edits a watched file finds one item in the library, with the new content
  # Intent: confirmed
  # Suboptimal: The earlier version is gone from the library. Revisit keeping earlier versions in the item's history, where the member can open them.
  Given the local operator watches a folder that holds `notes.txt`
  When the local operator edits `notes.txt` and saves new content
  Then the library holds one `notes.txt` item
  And opening the item shows the new content
  And the earlier content no longer appears in the library
```

```gherkin
@local
Scenario: [LDS-051] A local operator who re-saves a watched file unchanged still finds one item, counted as synced
  # Intent: confirmed
  Given the local operator watches a folder whose files all count as synced
  When the local operator re-saves one file without changing its content
  Then the library still holds one item for the file
  And the Local folders dialog still counts every file as synced
```

```gherkin
@local
Scenario: [LDS-052] A local operator who renames a watched file finds its one item renamed, with its albums, labels, and details
  # Intent: confirmed
  Given the local operator watches a folder that holds `IMG_1.jpg`
  And the item carries a Photos album label
  When the local operator renames the file to `Beach.jpg`
  Then the library holds one item named `Beach.jpg` with the album label and its details
  And the library holds no item named `IMG_1.jpg`
  And the Local folders dialog never reports `IMG_1.jpg` as possibly lost
```

```gherkin
@local
Scenario: [LDS-814] A local operator who adds the earlier version of an edited watched photo through Photos keeps the edit in the folder
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/watched-file-overwrite.test.ts › "an app adds content that a watched file holds or held > keeps the person's edit when the earlier picture is added again (LDS-814)"
  # Test: apps/local-data-server/__tests__/integration/watcher-tracking.test.ts › "files that the computer did not report > beside an app that adds the same content > keeps an edit when the app adds the earlier content %s"
  # Coverage: partial. One test sends the requests of the add button in Photos from a test app, and reads the item from the data server. The other stores the content without a server and moves the clock over later comparisons of the folder.
  Given the local operator watches a folder that holds `beach.jpg`
  And the local operator edited `beach.jpg` after the photo joined the library
  And the local operator holds a copy of the earlier photo outside the folder
  When the local operator adds the earlier photo through Photos
  Then `beach.jpg` in the folder still holds the edit
  And opening the item of the edit shows the edit
  And opening the item of the earlier photo shows the earlier photo
```

### Files that the computer did not report

```gherkin
@local
Scenario: [LDS-759] A local operator who adds a folder also finds a file that arrived while Starkeep first read the folder
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/watcher-tracking.test.ts › "files that the computer did not report > brings in a file that arrived after the first scan's listing"
  # Coverage: partial. The test reads the watch status that the Local folders dialog shows, not the rendered dialog.
  Given the data server runs
  And a folder on the computer holds many files
  When the local operator adds the folder
  And the local operator copies one more file into it before the Local folders dialog lists the folder as "watching"
  Then the late file appears in the library without a restart
  And the folder's counts in the Local folders dialog include the late file
```

```gherkin
@local
Scenario: [LDS-790] A local operator finds a file in the library although the computer never reported its arrival
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/watcher-tracking.test.ts › "files that the computer did not report > brings in a new file without a notification after 10 minutes"
  # Test: apps/local-data-server/__tests__/integration/watcher-tracking.test.ts › "files that the computer did not report > brings in an edit without a notification after 10 minutes"
  # Coverage: partial. The tests replace the computer's notifications with a listener that hears nothing, and move the clock.
  # Note: macOS drops file notifications under load and does not repeat them.
  Given the local operator watches a folder
  When the local operator saves a new file into the folder, and the computer drops the notification about it
  Then the file appears in the library within 15 minutes while the computer stays awake, without a restart
```

```gherkin
@local
Scenario: [LDS-791] A local operator finds a file that arrived around the computer's sleep in the library soon after the wake
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/watcher-tracking.test.ts › "files that the computer did not report > brings in a file without a notification a minute after a wake"
  # Test: apps/local-data-server/__tests__/integration/watcher-tracking.test.ts › "files that the computer did not report > starts nothing while the computer wakes itself for up to 45 seconds"
  # Coverage: partial. The tests move the clock, and no computer sleeps.
  # Note: The minutes count from the wake. A wake shorter than one minute, which macOS makes by itself, starts no work.
  Given the local operator watches a folder
  And a file arrived in the folder around the computer's sleep, and the computer dropped the notification about it
  When the local operator wakes the computer and keeps it awake
  Then the file appears in the library within a few minutes, without a restart
```

```gherkin
@local
Scenario: [LDS-792] A local operator who unplugs the disk of a watched folder sees none of its files reported as lost
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/watcher-tracking.test.ts › "files that the computer did not report > looking again only adds > changes nothing for an hour while the folder is gone"
  # Test: apps/local-data-server/__tests__/integration/watcher-tracking.test.ts › "files that the computer did not report > looking again only adds > changes nothing for an hour while the folder is empty, as a mount point without its disk"
  # Test: apps/local-data-server/__tests__/integration/watcher-tracking.test.ts › "files that the computer did not report > looking again only adds > changes nothing for an hour while the folder cannot be read"
  # Test: apps/local-data-server/__tests__/integration/watcher-tracking.test.ts › "files that the computer did not report > looking again only adds > changes nothing for an hour while one subfolder cannot be read"
  # Test: apps/local-data-server/__tests__/integration/watcher-tracking.test.ts › "files that the computer did not report > looking again only adds > changes nothing when the folder vanishes after the listing"
  # Test: apps/local-data-server/__tests__/integration/watcher-tracking.test.ts › "files that the computer did not report > looking again only adds > changes nothing when the folder vanishes after its files are checked"
  # Test: apps/local-data-server/__tests__/integration/watcher-tracking.test.ts › "files that the computer did not report > looking again only adds > changes nothing when the folder vanishes while a file is hashed"
  # Test: apps/local-data-server/__tests__/integration/watcher-tracking.test.ts › "files that the computer did not report > looking again only adds > keeps every item and reports no loss when the folder vanishes before the store's %s"
  # Test: apps/local-data-server/__tests__/integration/watcher-tracking.test.ts › "files that the computer did not report > looking again only adds > keeps the entries of a file that becomes a folder or a link, and of a linked subfolder"
  # Test: apps/local-data-server/__tests__/integration/watcher-tracking.test.ts › "files that the computer did not report > while other things happen > reports no loss for a rename after the listing"
  # Coverage: partial. The tests move or lock a folder and unplug no disk. They read the watch status that the Local folders dialog shows, not the rendered dialog.
  Given the local operator watches a folder on an external disk whose files are all in the library
  When the local operator unplugs the disk and leaves the data server running for an hour
  Then the folder's items stay in the library
  And the Local folders dialog reports none of the folder's files as possibly lost or kept in the cloud
  And the items open from the disk again after the local operator plugs it back in
```

```gherkin
@local
Scenario: [LDS-793] A local operator who plugs in a watched folder's disk after the data server started finds the folder's files without a restart
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/watcher-tracking.test.ts › "files that the computer did not report > recovers a folder that was missing or empty at the start once its files are back"
  # Coverage: partial. The test moves a folder and plugs in no disk. It reads the watch status that the Local folders dialog shows, not the rendered dialog.
  Given the local operator watches a folder on an external disk
  And the data server started while the disk was unplugged
  When the local operator plugs the disk in with one new file on it
  Then within 15 minutes the folder's row in the Local folders dialog shows the state "watching"
  And the new file appears in the library
  And the dialog reports none of the files on the disk as possibly lost
```

### Files leaving the folder

```gherkin
@local @cloud
Scenario: [LDS-053] A local operator who deletes a watched file that the cloud holds keeps its item in the library, kept in the cloud
  # Intent: confirmed
  # Note: The proof is the one Free up space demands, owned by residency-and-stand-ins.md.
  Given the computer is signed in to a cloud
  And the cloud holds a complete, verified copy of a watched file
  When the local operator deletes the file from the watched folder
  Then the item stays in the library on every device
  And the Local folders dialog says "1 file left the folder and are kept in the cloud. They stay in the library and open on demand."
  And opening the item on the computer brings its bytes back from the cloud
```

```gherkin
@local
Scenario: [LDS-054] A local operator who deletes a watched file before the cloud holds it keeps its item, reported as possibly lost
  # Intent: confirmed
  Given no cloud holds a confirmed copy of a watched file
  When the local operator deletes the file from the watched folder
  Then the item stays in the library
  And the Local folders dialog names the file under "1 file may be lost"
  And opening the item fails because no copy of its bytes remains
```

```gherkin
@local
Scenario: [LDS-055] A local operator who deletes a watched file while the data server is stopped sees it reported at the next start
  # Intent: confirmed
  Given no cloud holds a confirmed copy of a watched file
  And the local operator stopped the data server
  When the local operator deletes the file from the watched folder and starts the data server again
  Then the item stays in the library
  And the Local folders dialog names the file under "1 file may be lost"
```

```gherkin
@local
Scenario: [LDS-056] A local operator who puts a removed file back sees its item open from the folder again
  # Intent: confirmed
  Given the local operator deleted a watched file from its folder
  And the Local folders dialog reports the file as possibly lost or kept in the cloud
  When the local operator puts the same file back at the same path
  Then the dialog no longer reports the file
  And opening the item shows the file's bytes from the folder again
```

```gherkin
@local
Scenario: [LDS-815] A local operator who adds a deleted watched photo again through Photos finds no file back in the folder
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/watched-file-overwrite.test.ts › "an app adds content that a watched file holds or held > does not put a deleted file back into the folder (LDS-815)"
  # Test: apps/local-data-server/__tests__/integration/watcher-tracking.test.ts › "files that the computer did not report > beside an app that adds the same content > brings no file back after %s"
  # Coverage: partial. One test sends the requests of the add button in Photos from a test app, and reads the item from the data server. The other stores the content without a server and moves the clock over later comparisons of the folder.
  Given the local operator deleted `beach.jpg` from a watched folder
  And the local operator holds a copy of the photo outside the folder
  When the local operator adds the photo through Photos
  Then the folder still holds no `beach.jpg`
  And opening the item shows the photo
```

### Identical files

- [LDS-057] Two identical files under two names are two items that share one stored copy: see SHARED-184 in [common-data.md](common-data.md).

```gherkin
@local
Scenario: [LDS-058] A local operator who deletes one of two identical watched files still opens both items
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/watcher-tracking.test.ts › "identical files under two names > keep both items open on a computer with no cloud, and the departed one is neither possibly lost nor kept in the cloud (LDS-058)"
  # Coverage: partial. The test reads the watch status that the Local folders dialog shows, not the rendered dialog.
  Given the local operator watches a folder that holds `a.jpg` and `copy-of-a.jpg` with the same bytes
  And no cloud holds a copy of either file
  When the local operator deletes `a.jpg` from the folder
  Then both items still open with their bytes on the computer
  And the Local folders dialog does not report `a.jpg` as possibly lost
  And the dialog does not say that the cloud keeps `a.jpg`
```

```gherkin
@local
Scenario: [LDS-059] A local operator who saves the same file under one name into two subfolders finds one item
  # Intent: confirmed
  Given the local operator watches a folder with the subfolders `2024` and `backup`
  When the local operator saves `beach.jpg` with the same bytes into both subfolders
  Then the library holds one item named `beach.jpg`
  And the Local folders dialog counts both files as synced
```

```gherkin
@local
Scenario: [LDS-060] A local operator who watches a file with the same name and bytes as a Photos import finds one item, the Photos one
  # Intent: confirmed
  Given a member imported `IMG_1.jpg` through Photos
  When the local operator adds a watched folder that holds `IMG_1.jpg` with the same bytes
  Then the library still holds one `IMG_1.jpg` item, the one Photos added
  And the item keeps its Photos labels and metadata
```

```gherkin
@local
Scenario: [LDS-061] A local operator who watches a file with a Photos item's bytes under another name finds two items
  # Intent: confirmed
  Given a member imported `IMG_1.jpg` through Photos
  When the local operator adds a watched folder that holds `Beach.jpg` with the same bytes
  Then the library holds both `IMG_1.jpg` and `Beach.jpg`
```

### Files deleted from the library

```gherkin
@local
Scenario: [LDS-062] A local operator finds a watched file kept out of the library, shown as left out on purpose, after a member deletes its item
  # Intent: confirmed
  Given the local operator watches a folder that holds `old.jpg`
  And a member deleted the `old.jpg` item from the library, for example in Drive
  When the local operator opens the Local folders dialog
  Then the dialog names `old.jpg` under "1 file left out on purpose"
  And the item stays out of the library after the local operator re-saves `old.jpg` unchanged or restarts the data server
```

```gherkin
@local
Scenario: [LDS-063] A local operator who presses Add back gets the original item back with its labels
  # Intent: confirmed
  Given the Local folders dialog lists `old.jpg` under "left out on purpose"
  And the item carried a Photos album label before the local operator deleted it
  When the local operator presses "Add back" beside `old.jpg`
  Then the dialog says "Back in the library: <path>"
  And the original item returns to the library with its album label, not as a copy
  And the dialog no longer lists `old.jpg` as left out
```

```gherkin
@local
Scenario: [LDS-064] A local operator who restores a left-out item on another device sees the file leave the "left out on purpose" list
  # Intent: confirmed
  # Review: The developer-operator wants to look at the "left out on purpose" behavior as a whole later.
  Given the Local folders dialog listed `old.jpg` under "left out on purpose"
  And a member restored the item on another device, and the computer has synced since
  When the local operator opens the Local folders dialog
  Then the dialog no longer lists `old.jpg` as left out
  And the item is in the library
```

```gherkin
@local
Scenario: [LDS-102] A local operator who presses Add back on a file already restored on another device sees no error
  # Intent: confirmed
  # Review: See LDS-064.
  Given the Local folders dialog still lists `old.jpg` under "left out on purpose"
  And a member restored the item on another device, and the computer has synced since
  When the local operator presses "Add back" beside `old.jpg`
  Then the dialog no longer lists `old.jpg` as left out
  And the dialog shows no error
  And the item stays in the library
```

```gherkin
@local @cloud
Scenario: [LDS-065] A local operator who presses Add back on an item already back in the library sees the add-back succeed
  # Intent: confirmed
  Given the Local folders dialog lists `old.jpg` under "left out on purpose"
  And a member restored the item on another device moments ago, and the dialog still lists `old.jpg` as left out
  When the local operator presses "Add back" beside `old.jpg`
  Then the dialog says "Back in the library: <path>"
  And the library holds one `old.jpg` item, the restored one
```

```gherkin
@local
Scenario: [LDS-066] A local operator who saves new content into a left-out file finds a new item
  # Intent: confirmed
  Given the Local folders dialog lists `old.jpg` under "left out on purpose"
  When the local operator saves new content into `old.jpg`
  Then a new `old.jpg` item with the new content appears in the library
  And the deleted item stays deleted
  And the dialog no longer lists `old.jpg` as left out
```

```gherkin
@local
Scenario: [LDS-067] A local operator who copies a deleted item's file into another watched folder still finds it left out
  # Intent: confirmed
  Given the local operator deleted the `old.jpg` item from the library
  When the local operator copies the same `old.jpg` into another watched folder
  Then the item does not come back to the library
  And the Local folders dialog lists the new path under "left out on purpose"
```

```gherkin
@local @cloud
Scenario: [LDS-068] A local operator finds a watched file left out on the computer without a restart after a member deletes its item on another device
  # Intent: confirmed
  Given the computer watches a folder that holds `old.jpg` and syncs with the cloud
  And a member deleted the `old.jpg` item on another device
  When the local operator opens the computer's Local folders dialog after the next sync round
  Then the dialog lists `old.jpg` under "left out on purpose"
  And the item does not come back to the library, with no restart of the data server
```

```gherkin
@local @cloud
Scenario: [LDS-069] A local operator finds a left-out item back on the computer without a restart after a member restores it on another device
  # Intent: confirmed
  Given the computer's Local folders dialog lists `old.jpg` under "left out on purpose"
  And a member restored the item on another device
  When the local operator opens the Local folders dialog after the next sync round
  Then the dialog no longer lists `old.jpg` as left out
  And the item opens on the computer from the file in the folder, with no restart of the data server
```

### Folders that feed an app

A local operator chooses a destination for each watched folder: common data or one app. The files of a folder that feeds an app are the app's own files (section "App-private files" of [app-data.md](app-data.md)), and no common record exists for them. The other sections about watched folders describe folders that go to common data.

```gherkin
@local
Scenario: [LDS-911] A local operator who chooses an app for a new folder finds the files in that app alone
  # Intent: confirmed
  Given the example app, Drive and Photos are installed on the computer
  And a folder on the computer holds `screen.png` and `notes.txt`
  When the local operator adds the folder in the Local folders dialog and chooses the example app as its destination
  Then the folder's row names the example app as the destination
  And the example app lists `screen.png` and `notes.txt`, and opens both
  And neither Drive nor Photos shows either file
```

```gherkin
@local
Scenario Outline: [LDS-912] A local operator who chooses no app finds a folder's files in the library, as before
  # Intent: confirmed
  Given an app that can be a folder's destination is installed on the computer
  And the local operator <situation>
  When the local operator saves `beach.jpg` into the folder
  Then the folder's row in the Local folders dialog names common data as the destination
  And `beach.jpg` appears in the library, for example in Drive

  Examples:
    | situation                                                                  |
    | added a folder in the Local folders dialog and left the destination as it was |
    | added a folder before the update that brought the choice of a destination  |
```

```gherkin
@local
Scenario: [LDS-913] A local operator can choose only apps that work with files from folders
  # Intent: unclear
  Given the example app is installed on the computer and accepts files from folders
  And Photos is installed on the computer and does not accept files from folders
  And "dice" accepts files from folders and is installed in the cloud, but not on the computer
  When the local operator adds a folder in the Local folders dialog and opens the choice of a destination
  Then the choice lists common data and the example app
  And the choice lists neither Photos nor "dice"
```

```gherkin
@local
Scenario: [LDS-914] A local operator without an app for folders adds a folder as before
  # Intent: unclear
  Given no app on the computer accepts files from folders
  When the local operator opens the Local folders dialog and adds a folder
  Then the dialog offers no choice of a destination
  And the folder's files appear in the library
```

```gherkin
@local
Scenario: [LDS-915] A local operator who installs an app for folders finds every folder's destination unchanged
  # Intent: unclear
  Given the local operator watches a folder whose files are in the library
  When the local operator installs the example app, which accepts files from folders
  Then the install dialog asks nothing about folders
  And the folder's row still names common data as the destination
  And the example app lists none of the folder's files as its own
```

```gherkin
@local
Scenario: [LDS-916] A local operator finds files of every type, from subfolders too, in the folder's app
  # Intent: confirmed
  Given the local operator chose the example app for a watched folder
  When the local operator saves a `.jpg` file, a file with an extension Starkeep does not know, and a 150 MB video into a subfolder of the folder
  Then the example app lists all three files within a few minutes, without a restart
  And Drive shows none of them
```

```gherkin
@local
Scenario: [LDS-917] A local operator finds the files that Starkeep cannot take left out of the folder's app, and unchanged on disk
  # Intent: confirmed
  # Note: The same files stay out of common data (LDS-043, LDS-044, BYTES-351).
  Given the local operator chose the example app for a watched folder
  When the local operator saves an empty file, a `.DS_Store` file and a file larger than 3 GiB into the folder
  Then the example app lists none of the three files
  And the Local folders dialog counts the empty file as skipped
  And all three files stay in the folder
```

```gherkin
@local
Scenario: [LDS-918] A local operator who deletes a file from the folder still opens it in the app
  # Intent: unclear
  Given the local operator chose the example app for a watched folder, and the app lists `notes.txt` from it
  And no cloud holds a copy of `notes.txt`
  When the local operator deletes `notes.txt` from the folder
  Then the example app still lists `notes.txt` and opens it
  And the Local folders dialog reports no file as possibly lost
```

```gherkin
@local
Scenario: [LDS-919] A local operator who renames a file in the folder finds one file with the new name in the app
  # Intent: unclear
  # Note: The same holds for a file that moves to another subfolder of the folder. LDS-052 states the rule for common data.
  Given the local operator chose the example app for a watched folder, and the app lists `IMG_1.jpg` from it
  When the local operator renames the file to `Beach.jpg`
  Then the example app lists `Beach.jpg` and opens it
  And the example app no longer lists `IMG_1.jpg`
```

```gherkin
@local
Scenario: [LDS-920] A local operator who deletes one of two identical files still opens both in the app
  # Intent: unclear
  # Note: Common data shows one item for these two files (LDS-059). An app shows a file for each place in the folder.
  Given the local operator chose the example app for a watched folder
  And the subfolders `2024` and `backup` each hold `beach.jpg` with the same content, and the app lists both files
  When the local operator deletes `backup/beach.jpg` from the folder
  Then the example app still lists both files and opens each of them
```

```gherkin
@local
Scenario: [LDS-921] A local operator who removes a folder that feeds an app keeps its files in the app
  # Intent: unclear
  Given the local operator chose the example app for a watched folder, and the app lists the folder's files
  When the local operator presses "Remove" on the folder's row in the Local folders dialog
  Then the dialog no longer lists the folder
  And the example app still lists the folder's files and opens them
  And a file that the local operator adds to the folder afterwards does not appear in the app
  When the local operator adds the folder again and chooses the example app
  Then the example app lists every file of the folder once
```

```gherkin
@local
Scenario: [LDS-922] A local operator who unplugs the disk of a folder that feeds an app finds every file still listed in the app
  # Intent: confirmed
  # Note: LDS-792 states the rule for common data.
  Given the local operator chose the example app for a watched folder on an external disk, and the app lists the folder's files
  When the local operator unplugs the disk and leaves the data server running for an hour
  Then the example app still lists every file of the folder
  And the Local folders dialog reports none of the files as possibly lost
```

```gherkin
@local
Scenario: [LDS-923] A local operator who edits a file in the folder finds one file with the new content in the app, on every computer
  # Intent: unclear
  Given the example app is installed in the cloud and on two computers of one member
  And the local operator chose the example app for a watched folder on the first computer, and the app lists `notes.txt` on both computers
  When the local operator saves new content into `notes.txt`
  Then the example app on the first computer lists one `notes.txt`, which opens with the new content
  And the example app on the second computer does the same after the next sync
```

```gherkin
@local
Scenario: [LDS-924] A local operator who chooses an app for a subfolder of a watched folder finds the subfolder's new files in that app alone
  # Intent: unclear
  # Note: The order in which the local operator adds the two folders makes no difference for new files.
  Given the local operator watches `Pictures`, which goes to common data, and Photos shows `old.png` from its subfolder `Screenshots`
  When the local operator adds `Pictures/Screenshots` and chooses the example app as its destination
  And the local operator saves `new.png` into `Pictures/Screenshots` and `beach.jpg` into `Pictures`
  Then the example app lists `old.png` and `new.png`, and not `beach.jpg`
  And Photos shows `beach.jpg`, and not `new.png`
  And Photos still shows `old.png`
```

```gherkin
@local
Scenario: [LDS-925] A local operator who removes the subfolder learns that its new files go where the outer folder's files go
  # Intent: unclear
  Given the local operator watches `Pictures`, which goes to common data, and `Pictures/Screenshots`, which feeds the example app
  When the local operator presses "Remove" on the row of `Pictures/Screenshots`
  Then the Local folders dialog says that new files in `Pictures/Screenshots` go to common data from now on, because `Pictures` stays watched
  And a file that the local operator then saves into `Pictures/Screenshots` appears in Photos and not in the example app
  And the files that the example app already listed do not appear in Photos
```

```gherkin
@local
Scenario Outline: [LDS-1020] A local operator who picks an app's folder that overlaps another watched folder is told why Starkeep does not add it
  # Intent: unclear
  # Note: Two folders that both go to common data may overlap (LDS-910).
  Given the local operator watches <watched>, which goes to <first>
  When the local operator adds <new> in the Local folders dialog and chooses <second> as its destination
  Then the dialog says that the folder overlaps <watched>, and that a folder that feeds an app cannot overlap another watched folder
  And the dialog lists the same folders as before
  And no file of <new> appears at a new place, neither in the library nor in an app

  Examples:
    | watched                | first           | new                    | second          |
    | `Pictures`             | common data     | `Pictures/Screenshots` | the example app |
    | `Pictures`             | the example app | `Pictures/Screenshots` | common data     |
    | `Pictures/Screenshots` | the example app | `Pictures`             | common data     |
```

```gherkin
@local
Scenario Outline: [LDS-926] A local operator whose folder feeds an app that can no longer take the files sees why, and the files go nowhere else
  # Intent: unclear
  Given the local operator chose the example app for a watched folder
  And the local operator <change>
  When the local operator saves `new.txt` into the folder and opens the Local folders dialog
  Then the folder's row says that <reason>
  And Drive does not show `new.txt`
  And `new.txt` stays in the folder

  Examples:
    | change                                                                          | reason                                            |
    | uninstalled the example app from the computer                                    | the example app is not installed                  |
    | updated the example app to a version that no longer accepts files from folders   | the example app does not accept files from folders |
```

```gherkin
@local
Scenario: [LDS-927] A local operator who installs the folder's app again finds the files from the time between in the app
  # Intent: unclear
  Given the local operator chose the example app for a watched folder and then uninstalled the app
  And the local operator saved `new.txt` into the folder while the app was not installed
  When the local operator installs the example app again and opens it
  Then the example app lists `new.txt` and the files that it listed before the uninstall, each once
  And the folder's row names the example app as the destination, and the local operator did not add the folder again
```

```gherkin
@local
Scenario Outline: [LDS-928] A local operator finds a file that a member deleted in the app left out, and unchanged on disk
  # Intent: unclear
  # Note: LDS-062 and LDS-068 state the rule for common data.
  Given the local operator chose the example app for a watched folder that holds `old.txt`
  And a member deleted `old.txt` in the example app on <device>
  When the local operator re-saves `old.txt` unchanged, restarts the data server, and opens the Local folders dialog
  Then the example app does not list `old.txt`
  And the dialog names `old.txt` under "1 file left out on purpose"
  And `old.txt` stays in the folder

  Examples:
    | device                                      |
    | the same computer                           |
    | another computer, and both have synced since |
```

```gherkin
@local
Scenario: [LDS-929] A local operator who presses Add back finds the file in the app again
  # Intent: unclear
  # Note: Starkeep brings back the file. Notes or other work that the app deleted with the file belong to the app.
  Given the local operator chose the example app for a watched folder
  And the Local folders dialog lists `old.txt` of the folder under "left out on purpose"
  When the local operator presses "Add back" beside `old.txt`
  Then the example app lists `old.txt` and opens it
  And the dialog no longer lists `old.txt` as left out
  And Drive does not show `old.txt`
```

```gherkin
@local
Scenario: [LDS-930] A local operator who saves new content into a left-out file finds the file in the app again
  # Intent: unclear
  # Note: LDS-066 states the rule for common data.
  Given the local operator chose the example app for a watched folder
  And the Local folders dialog lists `old.txt` of the folder under "left out on purpose"
  When the local operator saves new content into `old.txt`
  Then the example app lists `old.txt`, which opens with the new content
  And the dialog no longer lists `old.txt` as left out
```

```gherkin
@local @cloud
Scenario Outline: [LDS-931] A local operator learns that a folder's files exist on this computer alone while the cloud cannot take them
  # Intent: unclear
  # Note: The files reach the cloud without another step once the cause is gone, as an app's other data does (SYNC-024).
  Given the computer is signed in to a cloud
  And <cause>
  When the local operator adds a folder in the Local folders dialog and chooses the example app as its destination
  Then the example app on the computer lists the folder's files
  And the folder's row says that <reason>, and that the files exist on this computer alone

  Examples:
    | cause                                                                        | reason                                                |
    | the example app is not installed in the cloud                                | the example app is not installed in the cloud         |
    | the computer's account may not use the example app in the cloud              | the account may not use the example app in the cloud  |
```

### The Local folders dialog

```gherkin
@local
Scenario: [LDS-070] A local operator whose watched folder is fully in the library sees only the folder's counts
  # Intent: confirmed
  Given the local operator watches a folder whose files are all in the library
  When the local operator opens the Local folders dialog
  Then the folder's row shows its path, its state, and its synced and total counts, such as "12/12"
  And the row shows no explanation beneath it
```

```gherkin
@local
Scenario: [LDS-071] A local operator sees possibly lost files named, with what to do about them
  # Intent: confirmed
  Given the local operator deleted two files from a watched folder before the cloud was confirmed to hold them
  When the local operator opens the Local folders dialog
  Then the folder's row says "2 files may be lost"
  And the row says "These left the folder before the cloud was confirmed to hold them, so Starkeep may have no copy. Put the file back, or delete the item from Drive's Trash."
  And the row names each file by its full path
```

```gherkin
@local
Scenario: [LDS-072] A local operator sees files left out on purpose named with Add back buttons, and can run one add-back at a time
  # Intent: confirmed
  Given two files in a watched folder are left out because a member deleted their items
  When the local operator opens the Local folders dialog
  Then the folder's row says "2 files left out on purpose" and "These are in the folder and you deleted them from the library, so Starkeep leaves them alone. Adding one back returns the original item, not a copy."
  And each file has an "Add back" button
  When the local operator presses "Add back" beside one file
  Then that button reads "Adding…" and every other "Add back" button is disabled until the add-back finishes
```

```gherkin
@local
Scenario: [LDS-073] A local operator sees files kept in the cloud explained rather than reported as a problem
  # Intent: confirmed
  Given the local operator deleted two files from a watched folder after the cloud was confirmed to hold them
  When the local operator opens the Local folders dialog
  Then the folder's row says "2 files left the folder and are kept in the cloud. They stay in the library and open on demand."
  And the row names neither file as lost
```

### The `starkeep folder` commands

```gherkin
@local
Scenario: [LDS-134] A local operator who adds a folder from the terminal finds its files in the library
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/folder-scenarios.test.ts › "watched folders from the terminal > adds a folder, and its files join the library (LDS-134)"
  # Note: Coverage before the migration: The test reads the library's records, and the watch list the dialog shows.
  # Note: The path may start with `~` or be relative to the folder the command runs in. The output and the dialog show the full path, as LDS-036 states for the dialog.
  Given the data server runs and the local operator watches no folder
  And a folder on the computer holds three files
  When the local operator runs "starkeep folder add" with the folder's path
  Then the output says "Adding <folder path>…" and then "Watching <folder path>: 3/3 files."
  And the three files appear as items in the library
  And the Local folders dialog lists the folder with the state "watching" and "3/3"
```

```gherkin
@local
Scenario Outline: [LDS-135] A local operator who adds a folder that cannot be watched from the terminal is told why
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/folder-scenarios.test.ts › "watched folders from the terminal > refuses a path with no folder, a file, and a watched folder (LDS-135)"
  # Test: packages/cli/__tests__/integration/folder-scenarios.test.ts › "watched folders from the terminal > refuses a folder it cannot read, and keeps the list as it was (LDS-135)"
  # Note: The reasons are the ones the Local folders dialog shows (LDS-037).
  Given the data server runs
  When the local operator runs "starkeep folder add" with a path where <situation>
  Then the output says "<message>" and the command exits with status 1
  And "starkeep folder list" shows the same folders as before

  Examples:
    | situation                                    | message                                                                                                      |
    | nothing exists                               | Could not add <path>: Directory does not exist                                                               |
    | a file sits                                  | Could not add <path>: Path is not a directory                                                                |
    | an already watched folder sits               | Could not add <path>: A watch for this directory already exists.                                             |
    | a folder the local operator cannot read sits | "Could not add <path>:" with the system's error, such as "EACCES: permission denied, scandir '<path>'" |
```

```gherkin
@local
Scenario: [LDS-136] A local operator whose folder takes long to add gets the terminal back and can follow the progress
  # Intent: confirmed
  # Test: packages/cli/__tests__/folders.test.ts › "folder add > returns while the data server still adds a large folder (LDS-136)"
  # Test: packages/cli/__tests__/integration/folder-scenarios.test.ts › "watched folders from the terminal > keeps adding a folder's files after the command returns (LDS-136)"
  # Note: Coverage before the migration: `packages/cli/__tests__/folders.test.ts` › "returns while the data server still adds a large folder (LDS-136)" (unit, local, with a stand-in data server) checks the message and the status. `packages/cli/__tests__/integration/folder-scenarios.test.ts` › "keeps adding a folder's files after the command returns (LDS-136)" (integration, local) checks the rest, with a shorter wait.
  Given the data server runs
  When the local operator runs "starkeep folder add" with the path of a folder whose files take longer than ten seconds to add
  Then the output says "Starkeep is still adding the files in <folder path>. `starkeep folder list` shows the progress."
  And the command exits with status 0
  And the rest of the folder's files appear in the library without another command
```

```gherkin
@local
Scenario: [LDS-137] A local operator lists the watched folders from the terminal, with their state and counts
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/folder-scenarios.test.ts › "watched folders from the terminal > lists the folders with their state and counts (LDS-137)"
  # Test: packages/cli/__tests__/integration/folder-scenarios.test.ts › "watched folders from the terminal > says no folder is watched (LDS-137)"
  Given the local operator watches two folders whose files are all in the library
  When the local operator runs "starkeep folder list"
  Then the output lists each folder's full path, its state, and its synced and total counts, such as "12/12"
  And with no folder watched the output says "No folders are watched yet. Add one with `starkeep folder add <dir>`."
```

```gherkin
@local
Scenario: [LDS-138] A local operator sees in the terminal the files a watched folder does not hold as it promises
  # Intent: confirmed
  # Test: packages/cli/__tests__/folders.test.ts › "folder list > names the files a folder does not hold as it promises (LDS-138)"
  # Note: Coverage before the migration: `packages/cli/__tests__/folders.test.ts` › "names the files a folder does not hold as it promises (LDS-138)" (unit, local, with a stand-in data server).
  # Note: The Local folders dialog explains the same files (LDS-071, LDS-072, LDS-073) and offers Add back.
  Given a watched folder has two files that may be lost, one file left out on purpose, and one file kept in the cloud
  When the local operator runs "starkeep folder list"
  Then the folder's entry says "2 files may be lost" with what to do about them, and names each by its full path
  And the entry says "1 file left out on purpose" and names it by its full path
  And the entry says "1 file left the folder and is kept in the cloud."
```

```gherkin
@local
Scenario: [LDS-139] A local operator who removes a folder from the terminal keeps its files in the library
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/folder-scenarios.test.ts › "watched folders from the terminal > removes a folder and keeps its files in the library (LDS-139)"
  # Test: packages/cli/__tests__/integration/folder-scenarios.test.ts › "watched folders from the terminal > removes a folder that no longer exists on disk (LDS-139)"
  # Note: A folder that no longer exists on disk can be removed too. Removing the folder's files from the library as well belongs to the Local folders dialog (LDS-101).
  Given the local operator watches a folder whose files are in the library
  When the local operator runs "starkeep folder remove" with the folder's path
  Then the output says "Stopped watching <folder path>. Its files stay in the library and on disk."
  And "starkeep folder list" no longer lists the folder
  And the folder's files stay in the library
  And a file the local operator adds to the folder afterwards does not appear in the library
```

```gherkin
@local
Scenario: [LDS-140] A local operator who removes a folder that is not watched from the terminal is told so
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/folder-scenarios.test.ts › "watched folders from the terminal > refuses to remove a folder that is not watched, such as one inside a watched folder (LDS-140)"
  # Note: A folder inside a watched folder is not a watched folder itself.
  Given the data server runs
  When the local operator runs "starkeep folder remove" with the path of a folder the local operator does not watch
  Then the output says "<path> is not a watched folder." and the command exits with status 1
  And "starkeep folder list" shows the same folders as before
```

```gherkin
@local
Scenario: [LDS-141] A local operator who runs a folder command while the data server is stopped is told how to start it
  # Intent: confirmed
  # Test: packages/cli/__tests__/folders.test.ts › "bad usage and a stopped data server > says how to start a data server that is stopped (LDS-141)"
  Given the data server is stopped
  When the local operator runs "starkeep folder add <dir>", "starkeep folder list" or "starkeep folder remove <dir>"
  Then the output says "The local data server at <address> is not answering. Run `starkeep start data-server`, then try again."
  And the command exits with status 1
```

```gherkin
@local
Scenario: [LDS-932] A local operator who names an app in "starkeep folder add" feeds that app, and "starkeep folder list" shows each destination
  # Intent: unclear
  # Note: Without the option, the command adds to common data (LDS-134).
  Given the example app is installed on the computer and accepts files from folders
  And the local operator watches a folder that goes to common data
  When the local operator runs "starkeep folder add" with another folder's path and the example app as the destination
  Then the example app lists the second folder's files, and Drive shows none of them
  And "starkeep folder list" shows common data as the destination of the first folder and the example app as the destination of the second
```

```gherkin
@local
Scenario Outline: [LDS-933] A local operator who names an app that cannot take a folder's files in "starkeep folder add" is told why
  # Intent: unclear
  Given the data server runs
  When the local operator runs "starkeep folder add" with a folder's path and names <app> as the destination
  Then the output says that <reason>, and the command exits with status 1
  And "starkeep folder list" shows the same folders as before
  And the folder's files do not appear in the library

  Examples:
    | app                                                                | reason                                       |
    | an app that is not installed on the computer                       | the app is not installed on this computer    |
    | an installed app that does not accept files from folders           | the app does not accept files from folders   |
```

### The command line

```gherkin
@local
Scenario: [LDS-074] A local operator who runs `data-server-ctl watch add` sees the new watch's id, and the folder's files join the library
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/data-server-ctl.test.ts › "data-server-ctl watch > add prints the new watch's id, its full path and recursive: true, and the folder's files join the library (LDS-074)"
  Given the data server runs
  When the local operator runs `data-server-ctl watch add ~/Photos`
  Then the output says "Watch added:" with the new watch's id, its full path, and "recursive: true"
  And the folder's files appear in the library
```

```gherkin
@local
Scenario: [LDS-075] A local operator who runs `data-server-ctl watch list` sees the watched folders with their counts
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/data-server-ctl.test.ts › "data-server-ctl watch > list prints "Watches (2):" with each id, path, state and "<synced>/<total> files", and "No watches configured." with none (LDS-075)"
  Given the local operator watches two folders
  When the local operator runs `data-server-ctl watch list`
  Then the output says "Watches (2):" and lists each watch's id, path, state, and "<synced>/<total> files"
  And with no folder watched the output says "No watches configured."
```

```gherkin
@local
Scenario: [LDS-076] A local operator can remove a watched folder with `data-server-ctl watch remove`, by id or by path
  # Intent: confirmed
  Given the local operator watches a folder
  When the local operator runs `data-server-ctl watch remove` with the watch's id or with the folder's full path
  Then the output says "Watch <id> removed."
  And the Local folders dialog no longer lists the folder
```

```gherkin
@local
Scenario: [LDS-100] A local operator who runs `data-server-ctl watch remove` with a path that no watch covers is told so
  # Intent: confirmed
  Given the data server runs
  When the local operator runs `data-server-ctl watch remove` with the full path of a folder the local operator does not watch
  Then the output says "No watch found for path: <path>"
  And the command exits with an error
  And the Local folders dialog lists the same folders as before
```

```gherkin
@local
Scenario: [LDS-077] A local operator who runs `data-server-ctl` while the data server is stopped is told it is not running
  # Intent: confirmed
  Given the data server is stopped
  When the local operator runs any `data-server-ctl watch` command
  Then the output says "Could not connect to data-server at localhost:<port>" and "Make sure the data-server is running (npm run dev)."
  And the command exits with an error
```

## Local storage on disk

```gherkin
@local @cloud
Scenario: [LDS-078] The member never sees corrupted bytes from a damaged cloud download
  # Intent: confirmed
  # Review: The step "a file's bytes arrive from the cloud corrupted" names no cause for the damage. Name the cause, or remove the scenario.
  Given the member's computer syncs with the cloud
  And a file's bytes arrive from the cloud corrupted
  When the member opens the item on the computer after the download
  Then the item does not open with the corrupted bytes
```

```gherkin
@local @cloud
Scenario: [LDS-104] A local operator finds no partial file left in the data folder after a damaged cloud download
  # Intent: confirmed
  # Review: The step "a file's bytes arrive from the cloud corrupted" names no cause for the damage. Name the cause, or remove the scenario.
  # Note: Retries of the failed download belong to uploads-and-file-bytes.md.
  Given the computer syncs with the cloud
  And a file's bytes arrive from the cloud corrupted
  When the local operator looks in the data folder after the download
  Then the local operator finds no partial file left in the data folder
```

```gherkin
@local
Scenario: [LDS-079] A local operator finds files added through apps under the data folder, and watched files where they were
  # Intent: confirmed
  # Note: A watched photo that a member also adds through an app has a copy under `objects` as well. "Free up space", a deletion of the photo or a deletion of the watched file can remove the copy.
  Given a member imported a photo through Photos
  And the local operator watches a folder that holds another photo
  When the local operator looks on disk
  Then the local operator finds the imported photo's bytes under `objects` in the data folder
  And the watched photo stays only in its own folder, with a link to it under `objects`
```

## Several instances on one computer

```gherkin
@local
Scenario: [LDS-080] The local operator finds all of the data server's state in the data folder that `.env.local` names
  # Intent: confirmed
  Given the local operator set `STARKEEP_DIR` to an absolute path in `.env.local` at the root of the checkout
  And the shell that starts the data server does not set `STARKEEP_DIR`
  When the local operator starts the data server
  Then the local operator finds the database, `config.json`, and the stored files in the named folder
  And the default `~/.starkeep` folder stays unchanged
```

```gherkin
@local
Scenario: [LDS-081] A local operator who runs two instances with their own data folders and ports finds separate libraries
  # Intent: confirmed
  Given the local operator runs two data servers on one computer, each with its own `STARKEEP_DIR` and `STARKEEP_PORT`
  When the local operator adds a watched folder to the first instance
  Then the folder's files appear only in the first instance's library
  And the second instance's library and watched-folder list stay as they were
```

```gherkin
@local
Scenario: [LDS-082] A local operator who opens a second instance's admin-web sees its own data server, not the default one
  # Intent: confirmed
  # Note: Installed apps on a second instance also need `STARKEEP_APP_PORT_RANGE`, which app-lifecycle.md owns.
  Given the local operator runs a second instance with its own `STARKEEP_DIR`, `STARKEEP_ADMIN_PORT`, `STARKEEP_PORT`, and `STARKEEP_DRIVE_PORT`
  And the default instance's data server runs and is signed in
  When the local operator opens the second admin-web while its own data server is stopped
  Then the second admin-web's Data Server card shows "Offline"
  And its Cloud section offers "Deploy Starkeep Cloud" and "Join Existing Cloud", because its own data folder holds no cloud
  And the default instance's admin-web still shows its Data Server card as "Running" and its member signed in
```

```gherkin
@local
Scenario: [LDS-083] A local operator can point `data-server-ctl` at the data server on the port that `STARKEEP_PORT` names
  # Intent: confirmed
  # Note: The command reads `STARKEEP_PORT` from the shell only. A value set only in `.env.local` does not reach it.
  Given the local operator runs a second data server on port 9822
  When the local operator runs `STARKEEP_PORT=9822 data-server-ctl watch add <folder>`
  Then the folder joins that data server's library
  And the Local folders dialog of the default instance on port 9820 lists no new folder
```

## Reaching the data server

### Loopback only

```gherkin
@local
Scenario: [LDS-084] A local operator cannot reach the data server from another device on the network
  # Intent: confirmed
  Given the data server runs on the local operator's computer
  When the local operator opens the computer's network address on the data server's port from a phone's browser on the same network
  Then the phone's browser fails to connect
  And admin-web on the computer itself still shows the Data Server card as "Running"
```

- [LDS-085] A page that rebinds its domain to this machine is refused: see ACCESS-168 in [users-and-access.md](users-and-access.md).
- [LDS-086] A page from another site cannot read or change the watched folders: see ACCESS-173 in [users-and-access.md](users-and-access.md) (moved 2026-11-23).

### The events stream (app developer)

```gherkin
@local
Scenario: [LDS-087] An app developer's open app learns of a change and can refresh without a reload
  # Intent: confirmed
  Given an app holds the data server's events stream open
  When the app waits on the stream while a record changes on the computer, through any app, a watched folder, or a sync round that brings another device's change
  Then the app receives an event on the stream
  And the app can refetch through its own data routes and show the change without a reload
```

```gherkin
@local
Scenario: [LDS-088] An app developer's app learns from the events stream only that something changed, never what
  # Intent: confirmed
  Given an app holds the events stream open
  When the app waits on the stream while another app writes a record the first app has no grant to read
  Then the first app receives an event whose data is empty
  And the event names no record, type, or app
```

```gherkin
@local
Scenario: [LDS-089] An app developer's idle events connection stays open
  # Intent: confirmed
  Given an app opened the events stream and received the opening ": connected" comment
  When the app keeps the stream open for several minutes with no record changes
  Then the app receives a ": ping" comment every 25 seconds
  And the connection stays open
```

```gherkin
@local
Scenario: [LDS-090] An app developer's app sees its events stream end when the data server stops
  # Intent: confirmed
  Given an app holds the events stream open
  When the app keeps waiting on the stream as the data server stops, for example on a Stop from admin-web
  Then the app sees the stream end
```

## Clearing local data

```gherkin
@local
Scenario: [LDS-091] A local operator is offered Clear local data only while the data server is stopped
  # Intent: confirmed
  Given the Data Server card shows "Running"
  When the local operator opens the card's menu
  Then the menu offers "Storage…" and "Stop" and no "Clear local data…"
  When the local operator stops the data server and opens the menu again
  Then the menu offers "Clear local data…"
```

```gherkin
@local
Scenario: [LDS-092] A local operator who chooses Clear local data sees what goes and what stays
  # Intent: confirmed
  Given the data server is stopped
  When the local operator chooses "Clear local data…" from the Data Server card's menu
  Then a dialog titled "Clear local data" says "This will permanently delete all local object files, the SQLite database, and watch configs on this machine. Files you added through an app are deleted. Files in your watched folders stay where they are. Cloud data is untouched."
  And the dialog offers "Cancel" and "Confirm"
```

```gherkin
@local
Scenario: [LDS-093] A local operator who confirms the clear finds the watched-folder list empty, and keeps the watched files, the cloud address, and the sign-in
  # Intent: confirmed
  # Note: A signed-in computer then gets its library back from the cloud, which sync.md owns.
  Given the computer joined a cloud and is signed in
  And the local operator watches a folder, and a member imported photos through Photos
  When the local operator confirms "Clear local data"
  Then an output window titled "Clear local data" shows each deleted path and ends with "Done. Start the data server to reinitialize."
  And the files in the watched folder stay where they were
  When the local operator starts the data server again
  Then the Data Server card says "No folders are watched yet."
  And the This Machine section still names the same cloud and the same signed-in member
```

```gherkin
@local
Scenario: [LDS-098] A local operator who clears local data finds this computer's apps uninstalled and their data gone
  # Intent: confirmed
  Given the local operator installed Photos on a computer that has not joined a cloud
  And a member imported photos and made albums in Photos
  When the local operator confirms "Clear local data" and starts the data server again
  Then the dashboard no longer shows Photos as installed on this computer
  And after the local operator installs Photos again, Photos shows no photos and no albums
```

```gherkin
@local
Scenario: [LDS-103] A local operator who chooses Clear local data sees the apps it uninstalls named
  # Intent: confirmed
  Given the local operator installed Photos on a computer
  When the local operator chooses "Clear local data"
  Then the confirmation names Photos among the apps it uninstalls from this computer, with their data
```

```gherkin
@local
Scenario: [LDS-094] A local operator who cancels Clear local data finds nothing changed
  # Intent: confirmed
  Given the local operator opened the "Clear local data" dialog
  When the local operator presses "Cancel"
  Then the dialog closes
  And the library, watched folders, and apps stay as they were at the next start
```

```gherkin
@local
Scenario: [LDS-095] A local operator who runs the reset script is asked to confirm unless the local operator passes `--yes`
  # Intent: confirmed
  Given the data server is stopped
  When the local operator runs `scripts/reset-local-data.sh` in a terminal
  Then the script lists the paths it will delete and asks "Continue? [y/N] "
  And any answer but "y" or "Y" prints "Aborted." and deletes nothing
  And `--yes` or `-y` skips the question
```

```gherkin
@local
Scenario: [LDS-096] A local operator cannot run the reset script while the data server runs
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/reset-local-data-script.test.ts › "scripts/reset-local-data.sh > refuses while the data server runs, says to stop it first, and leaves the library unchanged (LDS-096)"
  # Test: apps/local-data-server/__tests__/integration/reset-local-data-script.test.ts › "scripts/reset-local-data.sh > sees the process that uses the library when PATH holds no lsof (LDS-096)"
  Given the data server runs
  When the local operator runs `scripts/reset-local-data.sh --yes`
  Then the local operator sees the script refuse, with a message to stop the data server first
  And the local operator finds the library unchanged
```

```gherkin
@local
Scenario: [LDS-116] A local operator previews from the terminal what a reset of local data deletes, and nothing changes
  # Intent: confirmed
  # Test: packages/cli/__tests__/main.test.ts › "reset-local > lists what it would delete without --apply, and deletes nothing (LDS-116)"
  Given the computer holds a library and watched folders
  When the local operator runs "starkeep reset-local"
  Then the output says "Would delete:" and lists the object files folder, the database files, and the watched-folder list
  And the output ends with "Run `starkeep reset-local --apply` to delete them."
  And the local operator finds the library unchanged
```

```gherkin
@local
Scenario: [LDS-117] A local operator who resets local data from the terminal while the data server runs finds it running again on an empty library
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "reset-local --apply > stops the data server, deletes the library, and starts it again (LDS-117)"
  # Coverage: partial. No test checks the Data Server card or the watched folders' files.
  Given the data server runs
  When the local operator runs "starkeep reset-local --apply"
  Then the output says "Stopping the data server…", then "Deleted <count> item(s) in <folder>."
  And the output says the data server started again
  And the Data Server card says "No folders are watched yet."
  And the local operator keeps the config, the credentials, the files in the watched folders, and the cloud's data
```

```gherkin
@local
Scenario: [LDS-175] A local operator whose data server cannot be stopped keeps the local data that a reset would delete
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "with the data server stopped > resets nothing while another checkout's server uses the library (LDS-175)"
  Given a data server that the local operator started from another checkout uses this Starkeep folder
  When the local operator runs "starkeep reset-local --apply"
  Then the output says "Deleted nothing." and names the process that uses the library
  And the command exits with status 1
  And the local operator finds the library unchanged
```

```gherkin
@local
Scenario: [LDS-176] A local operator resets local data while a server that does not use the library holds the data server's port
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "reset-local --apply > resets the library while a server that does not use it holds the port (LDS-176)"
  Given the data server stopped without clearing its record
  And a server that the local operator started from another checkout, with another Starkeep folder, listens on the data server's port
  When the local operator runs "starkeep reset-local --apply"
  Then the output says "Deleted <count> item(s) in <folder>."
  And the command exits with status 0
  And the local operator finds the other checkout's server still running
```

```gherkin
@local
Scenario: [LDS-178] A local operator whose reset stops at another program that uses the library finds the data server running again
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "reset-local --apply > starts the data server again when another program keeps the reset from deleting (LDS-178)"
  Given the data server runs
  And another program, such as a database viewer, has the library's database open
  When the local operator runs "starkeep reset-local --apply"
  Then the output says "Deleted nothing." and names the program and its process
  And the command exits with status 1
  And the local operator finds the library unchanged and the data server running
```

```gherkin
@local
Scenario: [LDS-180] A local operator keeps the local data when the computer cannot say whether a program uses the library
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/reset-local-data-script.test.ts › "scripts/reset-local-data.sh > deletes nothing when lsof cannot answer, and says so (LDS-180)"
  # Coverage: partial. The test runs on macOS only, because Linux needs no `lsof` for the answer.
  Given `lsof` fails on the local operator's Mac
  When the local operator runs `scripts/reset-local-data.sh --yes`
  Then the output says "Deleted nothing.", gives the reason, and says how to delete the files without the check
  And the script exits with status 1
  And the local operator finds the library unchanged
```

```gherkin
@local
Scenario: [LDS-181] A local operator whose data server cannot start again after a stopped reset sees both problems
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "reset-local --apply > says why the reset deleted nothing when the data server cannot start again (LDS-181)"
  Given the data server runs, and cannot start again after a stop
  And another program, such as a database viewer, has the library's database open
  When the local operator runs "starkeep reset-local --apply"
  Then the output says "Could not start data-server:" with the reason
  And the output ends with "Deleted nothing." and names the program and its process
  And the command exits with status 1
```

```gherkin
@local
Scenario: [LDS-182] A local operator whose reset cannot delete every file finds no library that lists deleted files
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/reset-local-data-script.test.ts › "scripts/reset-local-data.sh > leaves no library that lists deleted files when a file cannot go (LDS-182)"
  Given the data server is stopped
  And the computer refuses to delete one of the library's files
  When the local operator runs `scripts/reset-local-data.sh --yes`
  Then the output names the file that stays
  And the script exits with status 1
  And the local operator finds the library's database gone
```

```gherkin
@local
Scenario: [LDS-118] A local operator with no local data to reset is told there is nothing to delete
  # Intent: confirmed
  # Test: packages/cli/__tests__/main.test.ts › "reset-local > says there is nothing to delete in an empty folder (LDS-118)"
  Given the computer holds no library, database, or watched-folder list
  When the local operator runs "starkeep reset-local"
  Then the output says "Nothing to delete in <folder>."
```

```gherkin
@local
Scenario: [LDS-126] A local operator whose config.json does not parse is told which file, and nothing overwrites it
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "config.json > names a file that does not parse, and leaves it alone"
  Given "~/.starkeep/config.json" holds text that is not a JSON object
  When the local operator runs a starkeep command that changes the configuration, such as "starkeep source add ~/starkeep-apps"
  Then the output says "<home>/.starkeep/config.json does not hold a JSON object, so Starkeep left it alone. Fix the file, or move it away to start over, then run the command again."
  And the command exits with status 1
  And the file keeps its text, with the cloud fields in it
```
