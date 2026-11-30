# The `starkeep` command

The `starkeep` command sets up Starkeep, deploys and joins clouds, installs and updates apps, starts and stops services, and manages the cloud's users. The command does everything that Starkeep Admin does, and works over SSH and in scripts.

## Run the command

Run `pnpm starkeep <command>` at the root of `starkeep-core`. `starkeep setup` offers a `~/.local/bin/starkeep` link, and with the link in place, `starkeep <command>` works from any folder. A relative folder path resolves against the folder you run the command in.

`starkeep help` lists every command. `starkeep help <command>` describes one command, its options and the credentials it uses. Each command's help is the authoritative reference, and this file gives an overview.

`scripts/starkeep.mjs` starts the command. The wrapper checks for Node 24 and pnpm, runs `pnpm install` on a fresh checkout or before `setup`, and warns when the checkout changed since the last install.

## Conventions

### Targets

`install`, `uninstall` and `update` act on this computer, the cloud, or both:

- `--local` means this computer.
- `--cloud` means the cloud: an app's data side and every surface its manifest offers.
- `--web` means the app's cloud web app only.
- `--mobile` means the app's mobile registration only.

`install` and `uninstall` require at least one target, and the flags combine. `--local --cloud` installs in the cloud first, then on this computer.

### Credentials

Each command uses one of three kinds of credentials, and `starkeep help <command>` names which one:

- A command that acts on this computer only needs no cloud credentials.
- A cloud command signs in as the Starkeep admin. The command shares the admin sign-in with Admin, and opens the sign-in page in your browser when no sign-in is open. The admin sign-in ends after twelve hours without use.
- Only the bootstrap stack uses your terminal's AWS credentials: `setup --cloud`, `update --bootstrap` and `cloud bootstrap-update`.

### Cloud runs

Cloud work runs in the background. Closing the terminal leaves the work running. Running the same command again, or opening Admin, follows the run. `~/.starkeep/installs/` holds the full log of each cloud run.

### Output and exit codes

Every command accepts `--json`, which prints one JSON event per line and a final result. `--verbose` prints the output of the steps that a command runs.

| Code | Meaning                                                                            |
| ---- | ---------------------------------------------------------------------------------- |
| 0    | The command succeeded.                                                             |
| 1    | The command failed, or left requested work undone.                                 |
| 2    | The command line was wrong.                                                        |
| 3    | The command needed an answer, and had no terminal to ask. Pass `--yes` to approve. |

## Commands

### Set up

#### `setup`

```sh
starkeep setup                       # this computer
starkeep setup --cloud --region us-east-2 --name "Home" --admin-email you@example.com
starkeep setup --join <address>      # join a cloud that already exists
```

With no flags, `setup` installs the workspace, starts the data server and Drive, and offers the `~/.local/bin/starkeep` link.

`--cloud` deploys a new cloud. The command creates the bootstrap stack with your terminal's AWS credentials, signs the first admin in, deploys the cloud data server and Drive, and signs this computer in to sync. Each phase checks first whether it is done, so a second run resumes after a failure. `--prefix` sets the stack prefix (`starkeep` by default), `--domain` attaches a custom domain, and `--apps photos,example-app` installs apps in the cloud at the end.

`--join <address>` records an existing cloud's address and signs this computer in to sync.

#### `link`

`starkeep link` creates `~/.local/bin/starkeep`, or points an existing link at this checkout after a question. Run the command in another checkout to switch `starkeep` to that checkout. The command leaves a file that is not a link as it is.

#### `doctor`

`starkeep doctor` checks Node, pnpm, git, the checkout's install, the services' ports and `config.json`, and says how to fix each problem. On a computer with a cloud, the command also checks the admin sign-in, your terminal's AWS credentials, the bootstrap stack's drift and the cloud data server's version. A failed check makes the command exit 1, and a warning does not. The command never signs in or changes anything.

### Services

The service names are `data-server`, `drive`, and the id of any installed app.

| Command                        | What it does                                                                                                                          |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `starkeep start [<name>...]`   | Starts the named services. With no names, starts the data server, Drive and every app marked to run. Starting an app marks it to run. |
| `starkeep stop [<name>...]`    | Stops the named services, and clears each named app's mark to run. With no names, stops everything and keeps the marks.               |
| `starkeep restart [<name>...]` | Stops and starts the named services.                                                                                                  |
| `starkeep status`              | Lists each service with its state and local address, the cloud address, and the sign-ins for sync and admin.                          |
| `starkeep logs <name>`         | Prints a service's log. `-f` keeps printing new lines, and `-n <count>` sets how many lines print first (50 by default).              |
| `starkeep admin`               | Starts Admin and opens it in the browser. `--no-open` skips the browser.                                                              |

### Apps

#### `source`

```sh
starkeep source add ~/starkeep-apps
starkeep source list
starkeep source remove ~/starkeep-apps
```

`source` manages the folders that app discovery scans. A folder is one app, when the folder holds a `starkeep.manifest.json`, or a folder of apps. `source add` prints the apps the folder holds, and the reason for each folder it skipped.

#### `list` and `info`

`starkeep list` lists the apps that discovery finds, with each app's local state. With an open admin sign-in, a `CLOUD` column names each app's cloud surfaces and the commit the cloud install came from. `(behind)` marks a cloud install whose code differs from the folder on this computer.

`starkeep info <app>` shows one app's manifest, folder, state, and the access the app asks for.

#### `install`

```sh
starkeep install photos --local --start
starkeep install photos --cloud
starkeep install ./my-app --local       # installing by path also adds the folder to discovery
```

The install shows the access that the app's manifest asks for, and asks you to approve it. `--yes` approves without asking, and a run without a terminal needs `--yes`. `--start` starts each app after it installs.

A cloud install builds the app's bundle from the folder on this computer, and needs no local install. A cloud install refuses a folder that lacks commits the cloud already runs, and `--force` deploys anyway. Installing an installed app again applies its folder as it is, without a pull.

#### `uninstall`

```sh
starkeep uninstall photos --local
starkeep uninstall photos --cloud --delete-data
```

Uninstalling keeps the app's data, and a reinstall gets the data back. `--cloud` removes the app from the cloud entirely, and `--web` or `--mobile` removes one surface. `--delete-data` also deletes the app's data, after you type the app's id back, or with `--yes`. In the cloud, `--delete-data` needs `--cloud`, because the data side stays while any surface does.

### Update

#### `update`

```sh
starkeep update --all                  # the platform and every installed app
starkeep update --platform --local     # this checkout, the data server and Drive only
starkeep update photos                 # one app
starkeep update --bootstrap            # apply a pending bootstrap stack update
starkeep update photos --to 1a2b3c4d   # move an app to an earlier commit
```

The update pulls each repository with `git pull --ff-only`, then applies the new code in the cloud first, then on this computer. `--local` or `--cloud` limits the update to one place. Every question about new access comes before the first pull.

- `--platform` pulls this checkout, installs and rebuilds it, restarts the data server and Drive, and redeploys the cloud data server and Drive when they differ from the checkout. The command also previews the bootstrap stack's update. A pending bootstrap change holds back the cloud redeploys and the apps, and the command exits 1.
- `--apps` updates every installed app, and `--all` updates the platform and every app. `--all` never includes `--bootstrap`.
- `--bootstrap` applies the bootstrap stack's update with your terminal's AWS credentials, after you confirm.
- An app's update redeploys only the surfaces the app already has. The command skips a cloud install whose code matches the folder. `--redeploy-apps` redeploys each app's cloud surfaces and restarts each running local app anyway, such as after a platform change that every cloud app needs.
- `--to <commit>` moves the platform's or the named apps' repository to a commit on its branch or upstream, and applies the commit. A move that drops commits no remote holds needs `--drop-unpushed`.

The command refuses a repository with uncommitted changes to tracked files, or a branch that has diverged from its upstream. A redeploy that would remove commits the cloud runs, such as a feature branch, needs `--force`.

#### `cloud status`

`starkeep cloud status` compares the cloud with this checkout. The command shows the bootstrap stack against this checkout's template, the commit that the cloud data server and each cloud app came from, and whether a redeploy would add or remove commits.

#### `cloud bootstrap-update`

`starkeep cloud bootstrap-update` previews the bootstrap stack's update as a CloudFormation change set, and deletes the change set afterward. `--apply` applies the change set after you confirm. The update keeps every stack parameter's value, so the update never replaces the first admin. A change set that removes or replaces a resource needs `--allow-replacement`. `--verbose` prints each changed property and the template diff. `scripts/update-bootstrap.sh` runs this command.

### Sign-in

| Command                   | What it does                                                    |
| ------------------------- | --------------------------------------------------------------- |
| `starkeep login --admin`  | Signs in as the Starkeep admin, for both Admin and the command. |
| `starkeep login --sync`   | Signs this computer in to sync, as a data user.                 |
| `starkeep logout --admin` | Ends the admin sign-in, for both Admin and the command.         |
| `starkeep logout --sync`  | Signs this computer out of sync.                                |

`login` opens the sign-in page in your browser. `--no-browser` prints the address instead. At an account's first sign-in, the page asks for a new password.

### Users

Each `user` command signs in as the Starkeep admin.

| Command                                | What it does                                                                                                                                                      |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `starkeep user list`                   | Lists the deployment's accounts and their groups.                                                                                                                 |
| `starkeep user add <email> --data`     | Invites a person. Cognito emails a temporary password. `--data` gives a library that syncs, `--admin` gives cloud operator rights, and an account may have both.  |
| `starkeep user grant <email> --admin`  | Adds an account to the admins group, or with `--data` to the data group.                                                                                          |
| `starkeep user revoke <email> --admin` | Takes an account out of a group. The command refuses to remove the last enabled admin. A member removed from the data group stops syncing within fifteen minutes. |
| `starkeep user reset-password <email>` | Shows a new temporary password once. The person's signed-in devices stay signed in.                                                                               |
| `starkeep user sign-out <email>`       | Signs an account out of every device, and keeps the account.                                                                                                      |
| `starkeep user disable <email>`        | Stops an account from signing in, and signs it out of every device. The command refuses your own account and the last enabled admin.                              |
| `starkeep user enable <email>`         | Lets a disabled account sign in again.                                                                                                                            |

### Costs

`starkeep cloud cost` shows the month's cost by service from the AWS cost report that the deploy set up, with a month-end projection. `--month 2026-10` shows a past month. The report covers the whole AWS account, including services outside Starkeep, and AWS updates the report about once a day.

### Local data

`starkeep reset-local` lists the local data that a reset deletes: the files, the database and the watched folders. `--apply` deletes the data. The reset keeps the configuration, the credentials and the cloud. The command stops the data server first, and starts the data server again afterward when it was running.

## Develop the command

Each command lives in `src/commands/`, and `src/commands/index.ts` lists them. `pnpm --filter @starkeep/cli test` runs the unit tests, and `pnpm --filter @starkeep/cli test:integration` runs the suites that start real services.
