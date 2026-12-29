# The `starkeep` command

The `starkeep` command sets up Starkeep, deploys and joins clouds, installs and updates apps, starts and stops services, and manages the cloud's users. The command works in a terminal and in scripts.

## Run the command

Run `pnpm starkeep <command>` at the root of `starkeep-core`. `starkeep setup` offers a `~/.local/bin/starkeep` link, and with the link in place, `starkeep <command>` works from any folder.

`starkeep help` lists every command. `starkeep help <command>` describes one command, its options and the credentials it uses.

`scripts/starkeep.mjs` starts the command. The wrapper checks for Node 24 and pnpm, and runs `pnpm install` on a fresh checkout and before `setup`. When the checkout changed since the last install, the wrapper also runs `pnpm install` before `update --platform` and `update --all`, and warns before any other command.

## Conventions

### Targets

`install`, `uninstall` and `update` act on this computer, the cloud, or both:

- `--local` means this computer.
- `--cloud` means the cloud: an app's data side and every surface its manifest offers.
- `--web` means the app's cloud web app only.
- `--mobile` means the app's mobile registration only.

`install` and `uninstall` require at least one target, and the flags combine. `--local --cloud` installs in the cloud first, then on this computer.

### Credentials

The part of Starkeep that a command acts on decides the credentials, whichever command does the work. A command that acts on several parts, such as `setup --cloud` or `update --all`, uses each part's own credentials. `starkeep help <command>` names the credentials a command uses.

- **This computer** needs no cloud credentials. Services, local apps, watched folders and local data belong to this computer.
- **The bootstrap stack** uses your terminal's AWS credentials, whenever a command creates, checks or updates the stack. The bootstrap stack creates the roles and permission limits for every other Starkeep identity, so only the bootstrap stack needs account-level access. Sign in to AWS as an IAM user or SSO role rather than the account's root user.
- **The cloud data server, cloud Drive, cloud apps, users and costs** use the Starkeep admin sign-in exclusively. The bootstrap stack sets the admin role's permissions, and the sign-in grants nothing beyond them. A cloud run never receives your terminal's AWS credentials. Admin and the command share the sign-in, and the sign-in ends after twelve hours without use. When no sign-in is open, the command opens the sign-in page in your browser.
- **Sync** uses the computer's own sync sign-in, as a data user. The sync sign-in grants no cloud operator rights.

Without a terminal, a command that needs the admin sign-in and finds none open stops with exit status 3. Run `starkeep login --admin` before a script.

### Cloud runs

Cloud work runs in the background. Closing the terminal leaves the work running. Running the same command again, or opening Admin, follows the run. `~/.starkeep/installs/` holds the full log of each cloud run.

### Output

- `--json` prints one JSON event per line and a final result. Every command except `logs` accepts `--json`.
- `--verbose` prints the output of the steps that a command runs.

## Commands

### Set up

#### `setup`

```sh
starkeep setup                       # this computer
starkeep setup --cloud --region us-east-2 --name "Home" --admin-email you@example.com
starkeep setup --join <address>      # join a cloud that already exists
```

With no flags, `setup` installs the workspace, starts the data server and Drive, and offers the `~/.local/bin/starkeep` link.

- `--cloud` deploys a new cloud. The command creates the bootstrap stack, signs the first admin in, deploys the cloud data server and Drive, and signs this computer in to sync. Each phase checks first whether it is done, so a second run resumes after a failure.
- `--prefix <prefix>` sets the stack prefix, which is `starkeep` by default.
- `--domain <domain>` attaches a custom domain to the cloud. `starkeep cloud domain` handles every later step.
- `--apps <ids>` installs the listed apps in the cloud at the end, such as `--apps photos,example-app`.
- `--join <address>` records an existing cloud's address and signs this computer in to sync.
- `--yes` answers yes to every question. A run without a terminal needs `--yes`, or `--no-link` for setup on this computer only. A cloud setup or a join still needs a person to sign in, in the browser.
- `--no-link` skips the `~/.local/bin/starkeep` question.

#### `link`

`starkeep link` creates `~/.local/bin/starkeep`, or points an existing link at this checkout after a question. Run the command in another checkout to switch `starkeep` to that checkout. The command leaves a file that is not a link as it is. `--yes` links without asking.

#### `doctor`

`starkeep doctor` checks Node, pnpm, git, the checkout's install, the services' ports and `config.json`, and says how to fix each problem. On a computer with a cloud, the command also checks the admin sign-in, your terminal's AWS credentials, the bootstrap stack's drift, the cloud data server's version and the database's backups. The command never signs in or changes anything.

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

`stop` leaves a server that this Starkeep did not start running, names the server's process and exits with status 1.

### Watched folders

```sh
starkeep folder add ~/Pictures
starkeep folder list
starkeep folder remove ~/Pictures
```

`folder` manages the folders that the data server watches. Every file in a watched folder and its subfolders joins the library, and the files stay where they are.

- `folder add` waits up to ten seconds for the folder's files to join the library. A large folder keeps adding files after the command returns.
- `folder list` shows each folder's state, and counts the files in the library and the files in the folder. The list also names files that may be lost and files left out on purpose.
- `folder remove` stops watching a folder. The folder's files stay in the library and on disk.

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

The install shows the access that the app's manifest asks for, and asks you to approve it. A cloud install builds the app's bundle from the folder on this computer, and needs no local install. Installing an installed app again applies its folder as it is, without a pull.

- `--yes` approves the access without asking. A run without a terminal needs `--yes`.
- `--start` starts each app after it installs.
- `--force` deploys to the cloud even when the folder lacks commits the cloud already runs. Without `--force`, the install refuses such a folder.

#### `uninstall`

```sh
starkeep uninstall photos --local
starkeep uninstall photos --cloud --delete-data
```

Uninstalling keeps the app's data, and a reinstall gets the data back. `--cloud` removes the app from the cloud entirely, and `--web` or `--mobile` removes one surface.

- `--delete-data` also deletes the app's data, after you type the app's id back. In the cloud, `--delete-data` needs `--cloud`, because the data side stays while any surface does.
- `--yes` skips typing the app's id back. A run without a terminal needs `--yes`.

### Update

#### `update`

```sh
starkeep update --all                  # the platform and every installed app
starkeep update --platform --local     # this checkout, the data server and Drive only
starkeep update photos                 # one app
starkeep update --bootstrap            # apply a pending bootstrap stack update
starkeep update --cleanup              # delete the cloud's files of the layout before common-data/
starkeep update photos --to 1a2b3c4d   # move an app to an earlier commit
```

The update pulls each repository with `git pull --ff-only`. The platform goes first: the update restarts the data server and Drive on this computer, then redeploys the cloud. The apps follow, each in the cloud first, then on this computer. An app's update redeploys only the surfaces the app already has, and skips a cloud install whose code matches the folder. Every question about an app's new access comes after the platform's update, and before any app's repository changes. The command refuses a repository with uncommitted changes to tracked files, or a branch that has diverged from its upstream. An app whose tables cannot follow its new version stays as it is, with every app in its repository. The update names the reason, goes on with the other apps and exits with status 1.

Before the cloud changes, the update checks what the later steps need:

- `--bootstrap` needs AWS credentials in your terminal.
- A run without a terminal needs an admin sign-in, and `--yes` when an app asks for new access.
- Each app's repository must be free of uncommitted changes to tracked files, and must not have diverged.
- An update of apps on this computer needs the local data server. The update starts a stopped one, and the server keeps running afterwards.

When a later step fails, the message names the finished parts and the command for the rest.

- `--platform` pulls this checkout, installs and rebuilds it, restarts the data server and Drive, and redeploys the cloud data server and Drive when they differ from the checkout. With AWS credentials in your terminal, the command previews the bootstrap stack's update before the cloud redeploys. A pending bootstrap change holds back the cloud redeploys and the apps. Run the same command with `--bootstrap` to apply the change and finish the update. Without AWS credentials, the command prints a warning, skips the preview and continues.
- `--apps` updates every installed app.
- `--all` updates the platform and every installed app. `--all` never includes `--bootstrap`.
- `--bootstrap` applies the bootstrap stack's update, after you confirm. On its own, the option updates only the bootstrap stack.
- `--local` or `--cloud` limits the update to one place.
- `--redeploy-apps` redeploys each app's cloud surfaces and restarts each running local app, even when nothing changed. Use the option after a platform change that every cloud app needs.
- `--to <commit>` moves the platform's or the named apps' repository to a commit on its branch or upstream, and applies the commit. When the cloud holds upgrade `0006_field_hlcs` and the commit does not know that upgrade, the command warns you: devices with an older version get no changes to apps' own data until you update the cloud again. No data is lost.
- `--yes` approves new access and the bootstrap stack's update without asking. A run without a terminal needs `--yes` when the update has a question.
- `--drop-unpushed` lets `--to` drop commits that no remote holds.
- `--force` deploys even when the redeploy would remove commits the cloud runs, such as a feature branch's commits.

#### `cloud status`

`starkeep cloud status` compares the cloud with this checkout. The command shows the bootstrap stack against this checkout's template, the commit that the cloud data server and each cloud app came from, whether a redeploy would add or remove commits, and the custom domain with the step it awaits.

#### `cloud domain`

The `cloud domain` commands manage the cloud's custom domain, as Admin's Custom Domain section does. They show the same words before a change, and they refuse the same domains.

| Command                              | What it does                                                                                                                                                                              |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `starkeep cloud domain`              | Shows the domain, where its DNS lives, its state, the records to add at your DNS provider, and a live check of the certificate and DNS. The last line names the next command.             |
| `starkeep cloud domain set <domain>` | Shows the records the update adds or the steps at your DNS provider, asks, then saves the domain and updates the cloud. A change from another domain removes that one in the same update. |
| `starkeep cloud domain apply`        | Updates the cloud for the step the domain awaits, such as attaching a domain hosted elsewhere. Exits with status 1 while the domain still waits on its records.                           |
| `starkeep cloud domain remove`       | Shows which links stop working and which records go, asks, then clears the domain and updates the cloud.                                                                                  |

Each update deploys this checkout's cloud data server, and the question before it says so when the cloud runs other code. `--yes` approves without asking.

#### `cloud backup`

The `cloud backup` commands manage the backups of the cloud database. AWS Backup takes them on a schedule. A new cloud backs up daily and keeps each backup for 30 days.

| Command                                                   | What it does                                                                                                                              |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `starkeep cloud backup`                                   | Shows the schedule, the last backup, a running backup and the kept backups. It warns when the last scheduled backup failed or is overdue. |
| `starkeep cloud backup list`                              | Lists every kept backup with its time, kind, expiry and ID, then names the document with the restore steps.                               |
| `starkeep cloud backup now`                               | Backs up now and waits for the backup to finish.                                                                                          |
| `starkeep cloud backup set [--frequency f] [--keep days]` | Changes the schedule for new backups. Backups already taken keep their expiry.                                                            |
| `starkeep cloud backup off`                               | Stops scheduled backups and keeps the schedule. Kept backups expire as scheduled.                                                         |
| `starkeep cloud backup on`                                | Starts scheduled backups again with the saved schedule.                                                                                   |

The frequency is `hourly`, `twice-daily`, `daily`, `weekly` or `monthly`. A restore needs the AWS account's own credentials; `docs/restoring-a-backup.md` gives the steps.

#### `cloud bootstrap-update`

`starkeep cloud bootstrap-update` previews the bootstrap stack's update as a CloudFormation change set, and deletes the change set afterward. The update keeps every stack parameter's value, so the update never replaces the first admin.

- `--apply` applies the change set after you confirm.
- `--yes` applies the change set without asking. A run without a terminal needs `--yes` to apply.
- `--allow-replacement` allows a change set that removes or replaces a resource.
- `--verbose` prints each changed property and the template diff.

### Sign-in

| Command                   | What it does                                                    |
| ------------------------- | --------------------------------------------------------------- |
| `starkeep login --admin`  | Signs in as the Starkeep admin, for both Admin and the command. |
| `starkeep login --sync`   | Signs this computer in to sync, as a data user.                 |
| `starkeep logout --admin` | Ends the admin sign-in, for both Admin and the command.         |
| `starkeep logout --sync`  | Signs this computer out of sync.                                |

`login` opens the sign-in page in your browser. At an account's first sign-in, the page asks for a new password.

The first `login --sync` on a computer names the account and asks before the computer uploads any file. The answer "no" signs the computer out, and its files belong to no account.

### Users

Each `user` command signs in as the Starkeep admin.

| Command                                | What it does                                                                                                                                                                                                                                                                  |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `starkeep user list`                   | Lists the deployment's accounts, their groups, how many cloud apps each may use, and the names.                                                                                                                                                                               |
| `starkeep user add <email> --data`     | Invites a person. Cognito emails a temporary password. `--data` gives a library that syncs, and `--admin` gives cloud operator rights. `--apps photos,notes` limits the account to these cloud apps. With `--apps` alone, the account uses these apps and has no common data. |
| `starkeep user grant <email> --admin`  | Adds an account to the admins group, or with `--data` to the data group.                                                                                                                                                                                                      |
| `starkeep user revoke <email> --admin` | Takes an account out of a group. The command refuses to remove the last enabled admin. With `--data`, the account stops syncing within fifteen minutes, and an app in a browser loses common data within an hour. The account keeps the apps chosen for it.                   |
| `starkeep user apps <email>`           | Shows which cloud apps an account may use. `--only photos,notes` limits the account to these apps, `--none` leaves it no app, and `--all` allows every app again. An account without common data needs `--only`. A change reaches a signed-in member within fifteen minutes.  |
| `starkeep user views`                  | Lists who views whose library, and in which app. `--end <id>` ends a view, and the viewer loses the library within two minutes.                                                                                                                                               |
| `starkeep user name <email> "<name>"`  | Saves the name of the account's person, on one line with at most 100 characters. Other members will see the name in apps. `--clear` removes the name. Without a name, the command prints the stored one.                                                                      |
| `starkeep user reset-password <email>` | Shows a new temporary password once. The person's signed-in devices stay signed in.                                                                                                                                                                                           |
| `starkeep user sign-out <email>`       | Signs an account out of every device, and keeps the account.                                                                                                                                                                                                                  |
| `starkeep user disable <email>`        | Stops an account from signing in, and signs it out of every device. The command refuses your own account and the last enabled admin.                                                                                                                                          |
| `starkeep user enable <email>`         | Lets a disabled account sign in again.                                                                                                                                                                                                                                        |

### Costs

`starkeep cloud cost` shows the month's cost by service, with a month-end projection. `--month 2026-10` shows a past month. With the deployment's cost report on, the command reads the report, which AWS updates about once a day. With the report off, the command asks Cost Explorer, and AWS charges $0.01 for each request. This computer shares each answer with Admin for six hours, and the table shows the answer's time under "As of". Cost Explorer holds this month and the 13 months before it. An older bootstrap lacks the Cost Explorer read. The command then says "This deployment's bootstrap predates cost reads", and `starkeep update --platform --bootstrap`, run with the AWS account owner's credentials, adds the read. Both sources cover the whole AWS account, including services outside Starkeep.

`starkeep cloud cost report` says whether the deployment's cost report is on. The report is free, but only some AWS accounts allow it: an account made with `aws signup` refuses it. A new deployment starts with the report off, and a deployment that already holds the report keeps it through every update. `starkeep cloud cost report on` and `starkeep cloud cost report off` update the cloud without a question, which takes 10 to 20 minutes. Before the update, the command checks that the account allows the report, and exits with status 1 and "This AWS account does not allow cost reports." when the account refuses it. Turning the report off keeps the billing bucket and the report files already written, and turning it on again uses the same bucket. A request that changes nothing says "The cost report is already on." (or off) and exits with status 0. Both values need the bootstrap's report read, which `starkeep update --platform --bootstrap` adds.

### Local data

`starkeep reset-local` lists the local data that a reset deletes: the files, the database and the watched folders. The reset keeps the configuration, the credentials and the cloud.

- `--apply` deletes the listed data. The command stops the data server first, and starts the data server again afterward when it was running. The command deletes nothing while another program uses the database, and names the program and its process.

## Develop the command

Each command lives in `src/commands/`, and `src/commands/index.ts` lists them. `pnpm --filter @starkeep/cli test` runs the unit tests, and `pnpm --filter @starkeep/cli test:integration` runs the suites that start real services.
