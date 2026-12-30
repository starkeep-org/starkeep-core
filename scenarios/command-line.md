# Command line

This file covers the `starkeep` command itself: getting it onto a computer, the first setup on a computer, and the conventions every command shares, such as help, `--json` output, and exit codes. Each command's effect belongs to the file that owns the behavior:

- [local-data-server.md](local-data-server.md): starting, stopping, and inspecting the data server and Drive, `starkeep folder`, `starkeep logs`, `starkeep admin`, and `starkeep reset-local`.
- [app-lifecycle.md](app-lifecycle.md): `starkeep source`, `list`, `info`, `install`, `uninstall`, `update`, and starting and stopping apps.
- [cloud-setup.md](cloud-setup.md): `starkeep setup --cloud`, `starkeep update --platform`, and `starkeep cloud bootstrap-update`.
- [cloud-runtime.md](cloud-runtime.md): `starkeep cloud status` and `starkeep cloud cost`.
- [users-and-access.md](users-and-access.md): `starkeep login`, `logout`, and the `starkeep user` commands.

## Getting the command

```gherkin
@local
Scenario: [CLI-001] A local operator installs Starkeep on a computer with one line
  # Intent: confirmed
  # Test: e2e/tests/install-script.spec.ts › "installs Starkeep on a computer with one line (CLI-001)"
  # Test: packages/cli/__tests__/integration/install-script.test.ts › "install.sh > clones the checkout and hands every other argument to setup"
  # Note: Coverage before the migration: `e2e/tests/install-script.spec.ts` › "installs Starkeep on a computer with one line (CLI-001)" (tier-2 end-to-end, local, with real setup and a clone from a copy of the checkout). `packages/cli/__tests__/integration/install-script.test.ts` › "clones the checkout and hands every other argument to setup" (integration, local) checks the hand-off to setup. starkeep-website's `scripts/check-install-redirect.sh` checks that `https://starkeep.app/install.sh` serves the script.
  # Note: The script's source is `scripts/install.sh`. The script runs `starkeep setup` with the person's terminal attached, so setup can still ask its questions under `curl … | sh`.
  Given the computer has git and Node 24 or later
  And the computer holds no Starkeep checkout
  When the local operator runs "curl -fsSL https://starkeep.app/install.sh | sh"
  Then the output says "Cloning Starkeep into <home>/.starkeep/platform…"
  And the output ends with "Starkeep runs on this computer." and the admin-web address
  And the local operator finds the data server and Drive running
```

```gherkin
@local
Scenario: [CLI-002] A local operator who runs the install line again updates the checkout and repeats the setup
  # Intent: confirmed
  # Test: e2e/tests/install-script.spec.ts › "updates the checkout and restarts the services on the new code (CLI-002)"
  # Test: packages/cli/__tests__/integration/install-script.test.ts › "install.sh > tells setup to restart the services when the pull brings new commits (CLI-002)"
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "setup again after the install line > restarts the running services after the pull brought new code, and names admin-web (CLI-002, CLI-035, CLI-037)"
  # Note: Coverage before the migration: `e2e/tests/install-script.spec.ts` › "updates the checkout and restarts the services on the new code (CLI-002)" (tier-2 end-to-end, local), which also checks that each service runs as a new process.
  # Note: The restart prints the same lines as `starkeep update --platform` (LDS-122).
  Given the computer holds the checkout that the install line cloned
  And the data server and Drive run
  And the checkout's branch has newer commits upstream
  When the local operator runs the install line again
  Then the output says "Updating the Starkeep checkout in <home>/.starkeep/platform…"
  And the checkout holds the newest code from its branch
  And the output says "Stopping data-server…", then "Started data-server on http://localhost:<port>."
  And the output says the same for drive
  And the output ends with "Starkeep runs on this computer."
```

```gherkin
@local
Scenario: [CLI-003] A local operator whose checkout holds local changes that block the update is told to commit or stash them
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/install-script.test.ts › "install.sh > refuses a pull that local work blocks, and keeps the work (CLI-003)"
  Given the checkout that the install line cloned holds changes that a fast-forward pull would overwrite
  When the local operator runs the install line again
  Then the output says "Could not update <home>/.starkeep/platform with git pull --ff-only. Commit or stash your changes there, then run this again."
  And the checkout keeps the local operator's changes
```

```gherkin
@local
Scenario: [CLI-004] A local operator whose install folder holds something else is told to move it or pick another folder
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/install-script.test.ts › "install.sh > refuses a folder that holds something other than a checkout"
  Given "~/.starkeep/platform" exists, is not empty, and is not a Starkeep checkout
  When the local operator runs the install line
  Then the output says "<home>/.starkeep/platform exists and is not a Starkeep checkout. Move it away, or pick another folder with --dir."
  And the folder's contents stay as they were
```

```gherkin
@local
Scenario Outline: [CLI-005] A local operator whose computer lacks a tool the install line needs is told how to get it
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/install-script.test.ts › "install.sh > names the missing tool and clones nothing (CLI-005)"
  Given the computer has no <tool> command
  When the local operator runs the install line
  Then the output says "<message>"
  And nothing gets cloned

  Examples:
    | tool | message                                                                                                     |
    | git  | Starkeep needs git. Install it (on macOS: xcode-select --install), then run this again.                     |
    | node | Starkeep needs Node 24 or later. Install it (for example with nvm: nvm install 24), then run this again.    |
```

```gherkin
@local
Scenario: [CLI-035] A local operator who cloned Starkeep by hand updates the checkout with the install line
  # Intent: confirmed
  # Test: e2e/tests/install-script.spec.ts › "updates a checkout cloned by hand that --dir names (CLI-035)"
  # Test: packages/cli/__tests__/integration/install-script.test.ts › "install.sh > updates a checkout cloned by hand that --dir names (CLI-035)"
  # Note: Coverage before the migration: `e2e/tests/install-script.spec.ts` › "updates a checkout cloned by hand that --dir names (CLI-035)" (tier-2 end-to-end, local, with `--yes` answering the link question).
  Given the computer holds a starkeep-core checkout in "~/src/starkeep-core" that the local operator cloned by hand
  And the data server and Drive run from that checkout's older code
  When the local operator runs "curl -fsSL https://starkeep.app/install.sh | sh -s -- --dir ~/src/starkeep-core"
  Then the output says "Updating the Starkeep checkout in <home>/src/starkeep-core…"
  And the checkout holds the newest code from its branch
  And the data server and Drive run the new code
  And the command offers to point "~/.local/bin/starkeep" at "~/src/starkeep-core"
  And the output ends with "Starkeep runs on this computer."
```

```gherkin
@local
Scenario: [CLI-036] A local operator who reruns the install line with no new commits keeps the running services
  # Intent: confirmed
  # Test: e2e/tests/install-script.spec.ts › "keeps the running services when the line runs again with no new commits (CLI-036)"
  # Test: packages/cli/__tests__/integration/install-script.test.ts › "install.sh > tells setup nothing changed when the pull brings no commits (CLI-036)"
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "setup again after the install line > keeps the running services when the pull brought no commits (CLI-036)"
  Given the data server and Drive run the newest code of the checkout's branch
  When the local operator runs the install line again
  Then the output says "data-server was already running on http://localhost:<port>."
  And the output says the same for drive
  And neither service restarted
```

```gherkin
@local
Scenario: [CLI-037] A local operator who names admin-web's running checkout is told to restart admin-web
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "setup again after the install line > restarts the running services after the pull brought new code, and names admin-web (CLI-002, CLI-035, CLI-037)"
  # Note: Coverage before the migration: A live process under admin-web's pid file stands in for admin-web.
  # Note: The message matches the one `starkeep update --platform` prints, because admin-web may run under the person's own watcher.
  Given admin-web runs from the checkout
  And the checkout's branch has newer commits upstream
  When the local operator runs the install line with that checkout
  Then the output says "admin-web keeps the old code until it restarts. Stop it and run `starkeep admin`."
```

```gherkin
@local
Scenario: [CLI-038] A local operator who names a git repository other than Starkeep is told so
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/install-script.test.ts › "install.sh > refuses a git repository that is not a Starkeep checkout, and leaves it alone (CLI-038)"
  Given "~/src/other" is a git repository without Starkeep's command
  When the local operator runs the install line with "--dir ~/src/other"
  Then the output says "<home>/src/other is a git repository but not a Starkeep checkout. Pick a Starkeep checkout or an empty folder with --dir."
  And the repository stays as it was
```

```gherkin
@local
Scenario Outline: [CLI-039] A local operator whose install line stopped after the pull gets the restart on the next run
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/install-script.test.ts › "install.sh > leaves the restart pending when setup stops after the pull brought new commits (CLI-039)"
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "setup again after the install line > restarts the running services that a stopped install line left pending (CLI-039)"
  # Note: Coverage before the migration: A stand-in node that fails stands in for both interruptions, since the script hands off to node before `pnpm install` runs. `packages/cli/__tests__/integration/local-scenarios.test.ts` › "restarts the running services that a stopped install line left pending (CLI-039)" (integration, local) checks the next setup.
  # Note: The install line marks the restart pending in `$STARKEEP_DIR` (by default `~/.starkeep`) as soon as the pull brings commits, the way `starkeep update --platform` does. A `STARKEEP_DIR` set only in the checkout's `.env` is not seen by the script.
  Given the data server and Drive run
  And the checkout's branch has newer commits upstream
  And the local operator ran the install line, which pulled the newer commits and then stopped because <interruption>
  When the local operator fixes the cause and runs the install line again
  Then the output says "Stopping data-server…", then "Started data-server on http://localhost:<port>."
  And the output says the same for drive
  And the output ends with "Starkeep runs on this computer."

  Examples:
    | interruption                                    |
    | pnpm install failed                             |
    | setup stopped before it restarted the services  |
```

```gherkin
@local
Scenario: [CLI-006] A local operator runs the command from a checkout before any install, and the command installs its dependencies first
  # Intent: confirmed
  # Note: Coverage before the migration: No test runs the wrapper on a checkout without an install.
  Given the local operator cloned starkeep-core and never ran "pnpm install"
  When the local operator runs "pnpm starkeep setup" at the checkout's root
  Then the output says "Installing Starkeep's dependencies (pnpm install)…"
  And setup then runs and ends with "Starkeep runs on this computer."
```

```gherkin
@local
Scenario: [CLI-007] A local operator on an older Node is told to install Node 24
  # Intent: confirmed
  # Note: Coverage before the migration: No test runs the wrapper on an older Node.
  Given the computer runs Node 22
  When the local operator runs any starkeep command
  Then the output says "Starkeep needs Node 24 or later, and this is Node <version>." and suggests "nvm install 24"
  And the command exits with status 1 and does nothing else
```

```gherkin
@local
Scenario: [CLI-008] A local operator without pnpm is told to install it
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "the wrapper's checks > names how to get pnpm when none is on PATH (CLI-008)"
  Given no pnpm command is on the local operator's PATH
  When the local operator runs any starkeep command
  Then the output says "Starkeep needs a `pnpm` command on your PATH. Install one with `npm install -g pnpm@10`, then run the command again."
  And the command exits with status 1
```

```gherkin
@local
Scenario: [CLI-009] A local operator whose checkout moved since the last install is warned that the build may be stale
  # Intent: confirmed
  # Test: packages/cli/__tests__/wrapper-install-record.test.ts › "the wrapper on a checkout that changed since its last install > warns before other commands and runs them as they are (CLI-009)"
  # Coverage: partial. `packages/cli/__tests__/wrapper-install-record.test.ts` › "warns before other commands and runs them as they are (CLI-009)" (unit, a stand-in checkout and CLI). No test runs "pnpm install" to clear the warning.
  # Note: `setup` always runs the install first, so it never shows the warning. `starkeep update --platform` and `starkeep update --all` install before they start, then restart the services, instead of warning (LDS-132, LDS-133). A run with `--json` skips the warning, so the output stays parseable.
  Given the local operator pulled new commits into the checkout after its last install
  When the local operator runs a starkeep command other than setup
  Then the output warns "Warning: the checkout changed since the last install, so the built packages may be stale."
  And the warning says to run "pnpm install" in the checkout
  And the command still runs
  When the local operator runs "pnpm install" in the checkout
  Then the next starkeep command shows no warning
```

## Setting up this computer

```gherkin
@local
Scenario: [CLI-010] A local operator who runs setup gets the data server and Drive running and the next steps
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "setup > starts the data server and Drive and names the next steps (CLI-010)"
  # Note: `setup` and `setup --local` do the same. Cloud setup from the terminal belongs to cloud-setup.md.
  When the local operator runs "starkeep setup"
  Then the output says "Starkeep keeps its data in <folder>."
  And the output says the data server and Drive started, each with its address
  And the output ends with "Starkeep runs on this computer." and the lines "starkeep admin", "starkeep list", and "starkeep status", each with what it does
```

```gherkin
@local
Scenario: [CLI-011] A local operator who lets setup link the command can run starkeep from any folder
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "the ~/.local/bin link > asks before it links, and names the PATH line when ~/.local/bin is missing from PATH (CLI-011, CLI-012)"
  Given "~/.local/bin" is on the local operator's PATH
  And "~/.local/bin/starkeep" does not exist
  When the local operator runs "starkeep setup" in a terminal
  Then setup asks "Link ~/.local/bin/starkeep, so `starkeep` works from any folder? [y/N]"
  When the local operator answers yes
  Then the output says "Linked ~/.local/bin/starkeep → <checkout>/scripts/starkeep.mjs."
  And "starkeep status" then works from any folder
```

```gherkin
@local
Scenario: [CLI-012] A local operator whose PATH lacks ~/.local/bin is told the line to add
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "the ~/.local/bin link > asks before it links, and names the PATH line when ~/.local/bin is missing from PATH (CLI-011, CLI-012)"
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "the ~/.local/bin link > ends with the PATH lines when setup fails after it linked (CLI-012)"
  # Note: The lines follow the closing lines that CLI-001, CLI-002 and CLI-010 name. A setup that also deploys or joins a cloud prints them after the cloud's output.
  Given "~/.local/bin" is not on the local operator's PATH
  When the local operator runs "starkeep setup" and lets it link the command
  Then the output's last lines say "~/.local/bin is not on your PATH. Add this line to your shell profile:"
  And they show the line 'export PATH="$HOME/.local/bin:$PATH"'
  And they say "Then open a new terminal. Until then, run `pnpm starkeep <command>` in <checkout>."
  And a setup that fails after it linked the command ends with the same lines, before the reason it failed
```

```gherkin
@local
Scenario: [CLI-013] A local operator whose ~/.local/bin/starkeep is a file of their own keeps it
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "the ~/.local/bin link > leaves a file of the person's own alone (CLI-013)"
  Given "~/.local/bin/starkeep" is a regular file, not a link
  When the local operator runs "starkeep setup"
  Then the output says "~/.local/bin/starkeep exists and is not a link; leaving it alone."
  And the file stays as it was
```

```gherkin
@local
Scenario: [CLI-014] A local operator whose link points at another checkout is asked before it moves
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "the ~/.local/bin link > asks before moving a link that points at another checkout, and a no keeps it (CLI-014)"
  Given "~/.local/bin/starkeep" links to the wrapper of another Starkeep checkout
  When the local operator runs "starkeep setup" in this checkout
  Then setup asks whether to point the link at this checkout instead
  And an answer other than yes leaves the link pointing at the other checkout
```

```gherkin
@local
Scenario: [CLI-015] A local operator whose setup cannot start a service is told so, with a failing exit status
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "with the data server stopped > says setup could not start a service whose port another program holds (CLI-015)"
  # Note: Starkeep takes over a data server or Drive that runs from the checkout's own folder, such as one left from an earlier session. Any other program on the port, a node program included, stays untouched.
  Given another program holds the data server's port
  When the local operator runs "starkeep setup"
  Then the output says "Could not start data-server:" with the reason
  And the output ends with "Setup could not start every service. See the messages above."
  And the command exits with status 1
```

```gherkin
@local
Scenario: [CLI-032] A local operator's script that runs setup without a terminal is told how to answer the link question
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "the ~/.local/bin link > stops with status 3 at the link question without a terminal, and names the flags"
  Given the local operator's script runs "starkeep setup" with no terminal attached
  And "~/.local/bin/starkeep" does not exist
  When setup reaches the link question
  Then the output says "No terminal is attached to answer. Pass --yes or --no-link to approve."
  And the command exits with status 3
  And "~/.local/bin/starkeep" still does not exist
```

```gherkin
@local
Scenario: [CLI-033] A local operator links the command without running the rest of setup
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "the ~/.local/bin link > links the command without the rest of setup (CLI-033)"
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "the ~/.local/bin link > stops with status 3 at the link command's question without a terminal (CLI-033)"
  # Coverage: partial. No test runs "starkeep status" through the link from another folder.
  # Note: The link step follows the same rules as setup's: CLI-012 names the PATH line, CLI-013 keeps a file of the local operator's own, and CLI-014 asks before it repoints a link at another checkout. Without a terminal, "--yes" approves the link, and a run without it stops with status 3.
  Given "~/.local/bin" is on the local operator's PATH
  And "~/.local/bin/starkeep" does not exist
  When the local operator runs "pnpm starkeep link" in a checkout, in a terminal
  Then the command asks "Link ~/.local/bin/starkeep, so `starkeep` works from any folder? [y/N]"
  When the local operator answers yes
  Then the output says "Linked ~/.local/bin/starkeep → <checkout>/scripts/starkeep.mjs."
  And "starkeep status" then works from any folder
  And no service starts or stops
```

```gherkin
@local
Scenario: [CLI-034] A local operator switches the command between checkouts by linking from the one they want
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "the ~/.local/bin link > points a link at another checkout at this one with --yes (CLI-034)"
  # Coverage: partial. The other checkout is a stand-in path, and no test runs "starkeep" through the link.
  Given "~/.local/bin/starkeep" links to the wrapper of one Starkeep checkout
  When the local operator runs "pnpm starkeep link --yes" in a second checkout
  Then the output says "Linked ~/.local/bin/starkeep → <second checkout>/scripts/starkeep.mjs."
  And "starkeep" in any folder then runs the second checkout's code
```

## Folders and paths

```gherkin
@local
Scenario: [CLI-016] A local operator who names a folder by a relative path gets the folder the command ran in
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "install > installs the app in the folder the command ran in (CLI-016)"
  # Coverage: partial. No test runs through "pnpm starkeep" at the checkout's root.
  # Note: `pnpm` runs scripts at the checkout's root, so the wrapper passes the person's own folder on to the command.
  Given the local operator's shell is in "~/code/dice", which holds an app
  When the local operator runs "starkeep install . --local" there, through the linked command or through "pnpm starkeep" at the checkout's root
  Then the command installs the app in "~/code/dice"
```

## Help, output, and exit codes

```gherkin
@local
Scenario: [CLI-017] A local operator sees every command with one line about each, and what the exit codes mean
  # Intent: confirmed
  # Test: packages/cli/__tests__/main.test.ts › "the command table > names the shared flags and the exit codes in the general help (CLI-017)"
  When the local operator runs "starkeep help"
  Then the output lists each command with a one-line summary
  And the output says "Every command accepts --help, and every command except logs accepts --json." and "Run `starkeep help <command>` for one command's help."
  And the output says "Exit codes: 0 success, 1 failure, 2 bad usage, 3 needs input a run without a terminal cannot give."
  And the command exits with status 0
```

```gherkin
@local
Scenario: [CLI-018] A local operator sees one command's usage, flags, and which credentials it uses
  # Intent: confirmed
  # Test: packages/cli/__tests__/main.test.ts › "the command table > prints one command's usage, lane and flags, the same for --help (CLI-018)"
  # Note: `starkeep start --help` prints the same text. `starkeep help logs` leaves "--json" out, because `logs` refuses it (CLI-030).
  When the local operator runs "starkeep help start"
  Then the output shows "Usage: starkeep start [<name>...]" and the command's summary
  And the output shows "Credentials: This computer only. Needs no cloud credentials."
  And the output lists the command's flags, with "--json", "--verbose", and "--help"
```

```gherkin
@local @cloud
Scenario: [CLI-040] A cloud operator learns from the help in what order an update runs and whose credentials each part uses
  # Intent: confirmed
  # Test: packages/cli/__tests__/main.test.ts › "the command table > says in what order an update runs, and whose credentials each part uses (CLI-040)"
  When the cloud operator runs "starkeep help update"
  Then the output says that the platform goes first, on this computer and then in the cloud, and that the apps follow, each in the cloud first
  And the output says that every question about an app's new access comes before any app's repository changes
  And the output says that the bootstrap stack's check needs this terminal's AWS credentials, and that the update warns and continues without them
```

```gherkin
@local
Scenario: [CLI-019] A local operator who runs starkeep with no command sees the help and a bad-usage status
  # Intent: confirmed
  # Test: packages/cli/__tests__/main.test.ts › "bad usage exits 2 > no command at all"
  # Test: packages/cli/__tests__/main.test.ts › "the command table > lists every command in the general help"
  When the local operator runs "starkeep" with no command
  Then the output shows the list of commands
  And the command exits with status 2
```

```gherkin
@local
Scenario: [CLI-020] A local operator who mistypes a command sees which word was not understood
  # Intent: confirmed
  # Test: packages/cli/__tests__/main.test.ts › "bad usage exits 2 > an unknown command"
  When the local operator runs "starkeep strat"
  Then the output says 'Unknown command "strat".' followed by the list of commands
  And the command exits with status 2
```

```gherkin
@local
Scenario: [CLI-021] A local operator who passes an unknown flag sees the command's help and a bad-usage status
  # Intent: confirmed
  # Test: packages/cli/__tests__/main.test.ts › "bad usage exits 2 > an unknown flag, with the command's help (CLI-021)"
  When the local operator runs "starkeep start --force"
  Then the output names the unknown option and shows the help for "start"
  And the command exits with status 2 and starts nothing
```

```gherkin
@local
Scenario: [CLI-031] A local operator's script that passes an unknown command or flag still reads a final result
  # Intent: confirmed
  # Test: packages/cli/__tests__/main.test.ts › "bad usage exits 2 > an unknown command or flag under --json ends with a result object"
  When the local operator's script runs "starkeep start --force --json"
  Then the last output line is a result object with "ok": false and an error whose code is "USAGE"
  And the command exits with status 2
```

```gherkin
@local
Scenario: [CLI-022] A local operator's script reads one JSON object per line and a final result
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "start, stop and status > prints JSON progress lines and a result with the started names (CLI-022)"
  # Note: An output holds exactly one result object, even when a command continues in a new process, as `starkeep update --platform` does after it pulls the checkout, and even when the wrapper stops before the CLI runs, for example because `pnpm install` failed.
  When the local operator's script runs "starkeep start --json"
  Then each line of the output is one JSON object
  And progress lines read like {"type":"progress","message":"Started data-server on http://localhost:<port>."}
  And the last line is a result object with "ok": true and the started names
```

```gherkin
@local
Scenario: [CLI-023] A local operator's script reads a failure as a JSON result with the message and a failing exit status
  # Intent: confirmed
  # Test: packages/cli/__tests__/main.test.ts › "a command that needs the data server > fails with exit 1 and names the fix when it is not answering"
  # Test: packages/cli/__tests__/main.test.ts › "a cloud target before cloud setup > --json reports the failure as a result event"
  Given the local data server is stopped
  When the local operator's script runs "starkeep install dice --local --yes --json"
  Then the last output line is a result object with "ok": false and an error whose message says the local data server is not answering
  And the command exits with status 1
```

```gherkin
@local
Scenario: [CLI-024] A local operator's script that needs an answer gets exit status 3 and the flag that gives it
  # Intent: confirmed
  # Test: packages/cli/__tests__/main.test.ts › "a run without a terminal stops before it changes anything (CLI-024) > an install without --yes names the flag and exits 3 before reaching the data server"
  # Test: packages/cli/__tests__/main.test.ts › "a run without a terminal stops before it changes anything (CLI-024) > an uninstall with --delete-data names its own flag and exits 3"
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "update > stops with status 3 before the pull when no terminal can answer (CLI-024)"
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "uninstall > stops with status 3 before the uninstall when no terminal can type the id (CLI-024)"
  # Note: A question about typing an app id back names its own flag, such as "Pass --yes to delete without typing the app id." Every command checks before its first change, so `starkeep update` stops before it pulls and `starkeep uninstall --delete-data` stops before it uninstalls.
  Given the local operator's script runs with no terminal attached
  When the script runs a command that asks a question, such as "starkeep install dice --local" without "--yes"
  Then the output says "Approve and install? No terminal is attached to answer. Pass --yes to approve."
  And the command exits with status 3
  And the command changes nothing
```

```gherkin
@local @cloud
Scenario: [CLI-1045] A local operator's script that updates everything without --yes stops before the cloud changes when an app asks for different access
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-checks-first.test.ts › "an update of the platform and the apps > from a script without a terminal > stops with status 3 before the cloud changes when an app asks for different access (CLI-1045)"
  # Test: packages/cli/__tests__/update-checks-first.test.ts › "an update of the platform and the apps > from a script without a terminal > leaves the access question to the new code when a pull comes first"
  # Note: The new platform code decides what counts as different access, so the check follows the platform's pull. A person at a terminal gets the question after the platform's update, because the question names the cloud's apps.
  Given the script runs with no terminal attached
  And the "dice" repository's upstream holds a manifest that asks for different access
  When the script runs "starkeep update --all"
  Then the output says "dice asks for different access. No terminal is attached to answer. Pass --yes to approve."
  And the bootstrap stack, the cloud data server and "dice" stay as they were
  And the command exits with status 3
```

```gherkin
@local @cloud
Scenario: [CLI-1048] A local operator whose update fails late is told what finished and which command does the rest
  # Intent: confirmed
  # Test: packages/cli/__tests__/update-checks-first.test.ts › "an update of the platform and the apps > that fails after a part finished > names the finished parts and the command for the rest (CLI-1048)"
  # Test: packages/cli/__tests__/update-checks-first.test.ts › "an update of the platform and the apps > that fails after a part finished > adds nothing when no part finished"
  # Test: packages/cli/__tests__/update-checks-first.test.ts › "an update of the platform and the apps > that fails after a part finished > names every app whose move to another address is still due (CLI-1048)"
  # Test: packages/cli/__tests__/update-checks-first.test.ts › "an update of the platform and the apps > that fails after a part finished > names the commit that a relative --to moved to, not a second step back (CLI-1048)"
  # Test: packages/cli/__tests__/update-checks-first.test.ts › "an update of the platform and the apps > that fails after a part finished > applies the repositories already pulled when a later pull fails (CLI-1048)"
  # Note: "--redeploy-apps" applies an app whose folder already holds the new code. After a failure in the platform's part, the message names the person's own command without "--bootstrap". With "--own-address", "--shared-address" or "--default-address", the command also names each updated app whose move is still due. After a move with "--to HEAD~1", the command names the commit itself.
  Given "dice" and "notes" are installed
  And "starkeep update --all --bootstrap" updated the bootstrap stack, the platform and "dice"
  When the update of "notes" fails
  Then the output gives the reason
  And the output says "Finished before that: the bootstrap stack, the platform, dice."
  And the output says "To update the rest, run `starkeep update notes --redeploy-apps`."
```

```gherkin
@local
Scenario: [CLI-025] A local operator sees a step's own output only with --verbose
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/local-scenarios.test.ts › "install > shows a step's own output only with --verbose (CLI-025)"
  # Note: A step that fails names the log file under `~/.starkeep/logs/` that holds its whole output (APP-LIFE-222).
  When the local operator runs "starkeep install dice --local --yes"
  Then the output shows "Installing dependencies (<command> in <folder>)…" but not the package manager's own lines
  When the local operator runs the same command with "--verbose"
  Then the output also shows the package manager's lines, each indented
```

```gherkin
@local
Scenario: [CLI-030] A local operator's script that asks for a log as JSON is told to read the log file instead
  # Intent: confirmed
  # Test: packages/cli/__tests__/main.test.ts › "logs > refuses --json and names the log file (CLI-030)"
  When the local operator's script runs "starkeep logs data-server --json"
  Then the output says that "starkeep logs" prints text only, and names the log file's path
  And the command exits with status 2
```

```gherkin
@cloud
Scenario: [CLI-041] An operator's earlier typing never answers a later question
  # Intent: confirmed
  # Test: packages/cli/__tests__/integration/typed-ahead.test.ts › "counts no answer that a person typed before the question (CLI-041)"
  # Test: packages/cli/__tests__/integration/typed-ahead.test.ts › "counts no answer that a person typed behind a Ctrl+D either (CLI-041)"
  # Note: A long command may ask more than once, such as before and during an upgrade. A second "y" typed while the command works must not approve a deletion, or an upgrade without a backup ([CLOUD-SETUP-235]).
  Given a command at a terminal asked a question, and the operator answered "y" and Enter
  And the operator typed "y" and Enter again while the command worked
  When the command asks its next question
  Then the question waits for a new answer
```

## Checking a computer's setup

`starkeep doctor` checks the tools, the install, the ports, and `config.json`, and on a computer with a cloud, the admin session, the terminal's AWS credentials, the bootstrap stack, and the cloud data server. Each line starts "ok", "warn", or "FAIL".

```gherkin
@local
Scenario: [CLI-026] A local operator sees each check's outcome and the fix for every problem, and a failure exits with status 1
  # Intent: confirmed
  # Test: packages/cli/__tests__/cost-and-doctor.test.ts › "doctor > exits 1 when a check fails, with every check in the --json result"
  # Test: packages/cli/__tests__/cost-and-doctor.test.ts › "doctor > fails a config.json that does not parse, or whose cloud fields disagree"
  # Note: A warning alone exits with status 0. Under "--json", the result lists every check.
  Given this computer's config.json does not parse
  When the local operator runs "starkeep doctor"
  Then the output lists Node, pnpm, git, the install, each service's port, and config.json, each with its outcome
  And the config.json line says "FAIL" with a "Fix:" line beneath it
  And the output ends with the count of failed checks and warnings
  And the command exits with status 1
```

```gherkin
@local
Scenario: [CLI-027] A local operator whose service port another program holds is told how to free it
  # Intent: confirmed
  # Test: packages/cli/__tests__/cost-and-doctor.test.ts › "doctor > fails a port another program holds, and passes one a Starkeep service holds"
  # Test: packages/cli/__tests__/cost-and-doctor.test.ts › "doctor > sees a port held by another program"
  Given another program holds the data server's port, and the data server is not running
  When the local operator runs "starkeep doctor"
  Then the port's line says "FAIL" and "another program holds data-server's port"
  And the fix names "lsof -i :<port>" and the STARKEEP_PORT setting
  And a port a running Starkeep service holds passes
```

```gherkin
@local
Scenario: [CLI-028] A local operator with an old Node or no pnpm is told what to install
  # Intent: confirmed
  # Test: packages/cli/__tests__/cost-and-doctor.test.ts › "doctor > fails a Node older than 24 and names the fix"
  # Test: packages/cli/__tests__/cost-and-doctor.test.ts › "doctor > fails a missing tool and names the fix"
  Given this computer runs Node 22 and has no pnpm on PATH
  When the local operator runs "starkeep doctor"
  Then the Node line says "FAIL" with the fix "nvm install 24"
  And the pnpm line says "no `pnpm` on PATH" with the fix "npm install -g pnpm@10"
```

```gherkin
@local @cloud
Scenario: [CLI-029] A cloud operator sees the cloud's drift among the doctor's checks, and the check neither signs in nor keeps the admin session going
  # Intent: confirmed
  # Test: packages/cli/__tests__/doctor-cloud.test.ts › "the doctor's cloud checks > warns about the bootstrap stack and a cloud data server behind the checkout, with each fix (CLI-029)"
  # Test: packages/cli/__tests__/doctor-cloud.test.ts › "the doctor's cloud checks > reads the cloud without a sign-in and without counting as a use of the session (CLI-029)"
  # Test: packages/cli/__tests__/doctor-cloud.test.ts › "the doctor's cloud checks > without an admin session, says which checks it skips and still checks the AWS credentials and the bootstrap stack (CLI-029)"
  # Test: packages/operator/__tests__/admin-session.test.ts › "the admin session > leaves the session's last use alone for a read that is no cloud action (CLI-029)"
  # Note: The doctor's help names its lane: it reads this computer, the cloud with an open admin session, and the bootstrap stack with the terminal's AWS credentials, and it changes nothing. A status bar that polls the doctor leaves the session to end after its twelve idle hours (ACCESS-198).
  Given this computer deployed the cloud, and the cloud operator is signed in as the admin
  And the bootstrap stack differs from this checkout's template, and the cloud data server is behind this checkout
  When the cloud operator runs "starkeep doctor"
  Then the bootstrap stack's line says "warn" with the fix "starkeep cloud bootstrap-update"
  And the cloud data server's line says "warn" with the fix "starkeep update --platform --cloud"
  And the admin session's idle time is unchanged
  And without an admin session, the admin session's line says "not signed in, so the cloud data server and Drive checks are skipped" with the fix "starkeep login --admin"
  And without an admin session, the AWS credentials and bootstrap stack lines still appear, and no browser opens
```

```gherkin
@cloud
Scenario: [CLI-060] A cloud operator sees the state of the cloud's backups among the doctor's checks
  # Intent: confirmed
  # Test: packages/cli/__tests__/doctor-cloud.test.ts › "the doctor's backups line (STA-309, CLI-060) > says ok with the last backup's time, and reads without counting as a use of the session"
  # Test: packages/cli/__tests__/doctor-cloud.test.ts › "the doctor's backups line (STA-309, CLI-060) > warns with the reason and the fix when the last backup failed"
  # Test: packages/cli/__tests__/doctor-cloud.test.ts › "the doctor's backups line (STA-309, CLI-060) > warns with the fix when no backup succeeded for twice the interval"
  # Test: packages/cli/__tests__/doctor-cloud.test.ts › "the doctor's backups line (STA-309, CLI-060) > warns with the update command when backups are not set up"
  # Test: packages/cli/__tests__/doctor-cloud.test.ts › "the doctor's backups line (STA-309, CLI-060) > says off without a warning"
  # Note: Backups that the cloud operator turned off count as a choice, not a problem, so the line says "off" without a warning.
  Given this computer deployed the cloud, and the cloud operator is signed in as the admin
  When the cloud's last backup failed, or no backup succeeded for twice the interval, and the cloud operator runs "starkeep doctor"
  Then the backups line says "warn" with the reason and the fix "starkeep cloud backup now"
  When the cloud has no backups set up yet
  Then the backups line says "warn" with the update command that sets them up as the fix
  When the cloud operator turned backups off
  Then the backups line says "off" and gives no warning
  When the last backup succeeded within the interval
  Then the backups line says "ok" with the last backup's time
```

```gherkin
@local
Scenario Outline: [CLI-080] A local operator whose service runs older code than the checkout gets a warning and the fix from the doctor
  # Intent: confirmed
  # Test: packages/cli/__tests__/cost-and-doctor.test.ts › "doctor > warns about each service that runs older code than the checkout, and names the restart (CLI-080)"
  # Coverage: partial. The judge of the services' code is a stand-in, and the test reads the service lines, not the doctor's closing line.
  # Note: The 2026-12-13 report: the doctor said "Everything checks out." while the data server ran code from three days before.
  Given the <service> started before the local operator pulled new commits into the platform checkout
  When the local operator runs "starkeep doctor"
  Then the <service> line says "warn" and "runs older code than the checkout", with the fix "<fix>"
  And the output does not say "Everything checks out."

  Examples:
    | service     | fix                                       |
    | data-server | starkeep restart data-server              |
    | drive       | starkeep restart drive                    |
    | admin-web   | stop admin-web, then run `starkeep admin` |
```

```gherkin
@local
Scenario: [CLI-081] A local operator sees which services need a restart in "starkeep status"
  # Intent: confirmed
  # Test: packages/cli/__tests__/status-stale.test.ts › "starkeep status on a computer whose services run older code > ends a stale service's line with restart needed (CLI-081)"
  # Coverage: partial. The services and the judge of their code are stand-ins.
  Given the data server started before the local operator pulled new commits into the platform checkout, and Drive started after
  When the local operator runs "starkeep status"
  Then the data-server line ends with "restart needed"
  And the drive line does not
```
