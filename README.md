# Overview

Starkeep gives you superpowers for building, deploying, and running your personal apps.

- All your cloud infra in one place: your own AWS account.
- Pure serverless infra scaffolding (S3, Lambda, Aurora DSQL) minimizes running costs. Typically you pay only for actual S3 storage.
- Deploy your apps locally, in the cloud, or both with bidirectional sync.
- Starkeep provides many common app features out of the box so you can focus on what really matters:
  - Common data layer (files + database) so all your apps can operate on your common files like media and documents
  - Built-in, model-checked sync engine that syncs both common and app-specific data
  - Multi-user account management with secure auth via Cognito
  - Share your data (like photos, videos) over secure, revocable links
  - OAuth for MCP and other external connections
  - Scheduled jobs via EventBridge
  - Data routes built on a simple expressive query language
  - Custom domains
  - Enterprise grade security. Cloud is network secure by construction.
- Easy enough for anyone to set up and run, with limitless potential for developers.

### [Get Started with Starkeep →](#get-started)

[![Join us on Discord](https://discord.com/api/guilds/1567591827983437916/widget.png?style=banner2)](https://discord.gg/7fKjYaCxVy)

# Why Starkeep

Starkeep gives your apps superpowers out of the box, manages and runs all your apps on a single deployment, all while keeping running costs in the cloud to a minimum.

Building on Starkeep means you can put your effort into what makes your app special. Starkeep handles the other features that many apps have in common, so you don't have to.

## 1. Run your app everywhere

- **Starkeep enables your app to run on your computer, your phone and the cloud.** One request handler serves the web app in both places, and the mobile app syncs through Starkeep's built-in sync backend.
- **Starkeep hosts your web app, so you don't have to set up a server.** Starkeep serves your bundle with correct caching, uses a CDN in the cloud and optionally answers under your own domain.

## 2. Sync and offline use

- **Starkeep syncs your data everywhere automatically.** Files and app data move between computers, phones and the cloud, and Starkeep resolves conflicts.
- **Starkeep makes your app work offline.** Your app reads and writes data locally. Web apps work offline and resume syncing when your network comes back.
- **Starkeep finishes file transfers after interruptions.** Other devices never see a broken link to a file still uploading.

## 3. Storing and reading data

- **Starkeep keeps your files in a synced object store with a simple index for maximum portability.** There's no proprietary filesystem lock-in. You can add folders that already exist on your computer without moving or copying any files.
- **Starkeep gives your app its own database and query language.** App tables stay private to your app, and one query language covers filters, joins, paging and counts across your tables, records and labels.
- **Starkeep tracks deletions and keeps a trash.** Your app asks what was deleted since its last check, without a deletion log of its own.
- **Starkeep extracts metadata from your files.** Capture time, camera, location and image dimensions arrive without file parsing in your app.

## 4. Identity and access

- **Starkeep handles sign in, so your app never handles passwords or auth.** A hosted login page and ready-made session routes replace login code.
- **Starkeep confines each app to the data it declares.** Both surfaces enforce your manifest's grants the same way, so a wrong grant fails in development.
- **Starkeep keeps credentials out of your app's code.** A signing proxy signs your browser code's requests, and your mobile app signs with an attested key.
- **Starkeep keeps each person's data separate, unless that person gives someone access.** One Starkeep cloud can serve a household, and your app doesn't need multi-user code for personal data. Some apps keep data that all their users read and change together, and the install says so. In some apps, people choose who reads and changes a part of that data, such as a project.
- **Starkeep lets AI assistants and scripts use your app with your permission.** You grant an MCP client or script read or read-write access, and Starkeep handles consent and revocation.

## 5. Working across apps

- **Starkeep lets your app use files from other apps.** Your app sees files of the types it declares, whichever app wrote them, so it starts with your existing data. The files outlive every app.
- **Starkeep lets apps label each other's files.** Your app can label any record it can see and query records by other apps' labels.
- **Starkeep lets apps reuse each other's derived files.** Thumbnails and other stand-ins link to their sources under shared standards, so one app's stand-ins serve every app.
- **Starkeep shows all your files in Drive.** Your app doesn't need its own file browser.

## 6. Installing and managing apps

- **Starkeep provisions everything your app needs from its manifest.** You add your app's folder, and Starkeep creates its storage, tables, compute, routes and permissions. You don't need to write infrastructure code.
- **Starkeep makes installs safe.** Starkeep shows an app's requested access before install and never runs an app's commands through a shell. A cloud install fails if the live app exposes data without credentials.
- **Starkeep installs every app the same way.** First-party and third-party apps use one path, from the CLI or from Admin's app cards.
- **Starkeep keeps your data when you uninstall an app.** A reinstall restores the data, and deleting it takes a separate, explicit step.
- **Starkeep keeps your app's local server running.** Starkeep starts, stops and restarts the server and keeps its logs.
- **Starkeep makes updates easy to ship.** You push to your app's repository, `starkeep update` pulls the change, and Starkeep flags installs that have fallen behind.

## 7. Server-side work

- **Starkeep runs background jobs.** A job runs on a schedule or on request after you turn it on. You don't need to build a scheduler.
- **Starkeep stores your API keys and other secrets.** Only your app's jobs read them.
- **Starkeep lets webhooks and scripts call your routes.** A route can require a bearer token instead of a browser session.

## 8. Sharing and publishing

- **Starkeep shares files through revocable links.** A link covers one file or one label, such as a photo album. You don't have to build a sharing service.
- **Starkeep publishes static sites.** A CDN serves your app's prebuilt site, and you don't have to set up hosting.

## 9. Building and testing your app

- **Starkeep tests your app end to end.** One harness boots a local platform, and the other deploys a throwaway cloud and runs your app through install, sign-in, data and uninstall.
- **Starkeep gives you a working starting point.** The example app calls every app-facing route on both surfaces.
- **Starkeep catches mistakes before install.** A validator checks your manifest, and the installer checks your bundle.

## 10. Serverless infrastructure on AWS

- **Starkeep runs the cloud for your apps in your own AWS account.** Your cloud data stays in an account you control, and you don't pay a hosting provider.
- **Starkeep keeps idle costs near zero.** S3, Lambda and Aurora DSQL bill only for use, so you typically pay only for S3 storage.
- **Starkeep confines your app with IAM.** Your app's code never touches storage or the database directly and never holds admin power, even during its own install. A compromised app cannot escape its grants.
- **Starkeep builds on standard AWS services.** You get AWS's durability, and AWS's own tools show your logs, storage and billing.
- **Starkeep runs your code without servers or containers.** Your handlers run as Lambda functions, so you don't build images, patch an operating system or expose a host to attack.

# What can I build on Starkeep?

Anything you can think of:

- Desktop apps, mobile apps, and web apps that run in the cloud and/or locally.
- Anything from simple static web apps to complex, data-heavy apps like Photos and media servers. S3's low cost and support for Deep Archive policies make data heavy apps extremely cheap to run, as little as $2 / TB / month.
- Some ideas to inspire you: Photos apps (see our flagship Starkeep Photos), activity tracker apps, organizer apps, archiving apps

# Get Started

## Before you begin

You need the following on your computer:

- Node.js 24 or later.
- pnpm 10.20 or later, as a `pnpm` command on your `PATH`.
- git.

The cloud setup also needs an AWS account and the AWS CLI.

## Install Starkeep on your computer

Clone Starkeep and run setup:

```sh
git clone https://github.com/starkeep-org/starkeep-core.git ~/starkeep-core
cd ~/starkeep-core
pnpm starkeep setup
```

Setup installs Starkeep and starts the local data server and Starkeep Drive. When setup offers to link `starkeep`, answer yes, so the `starkeep` command works from any folder.

If something looks wrong, run `starkeep doctor`. The command checks your setup and says how to fix each problem.

By default Starkeep keeps local data in `~/.starkeep/`. To use another folder, set `STARKEEP_DIR` to an absolute path in `.env.local` at the root of the checkout before you run setup.

## Open Starkeep Admin

Use Admin to start, stop and open your apps from a simple web GUI. You can manage your deployment using Admin, but the CLI is easier for most people and agents.

```sh
starkeep admin
```

The command starts Admin and opens `http://localhost:3000` in your browser. Click **Open Drive ↗** on the **Starkeep Drive** card to see every file Starkeep keeps.

Admin listens on `127.0.0.1` only. [`apps/admin-web/README.md`](apps/admin-web/README.md) explains how to reach Admin from another address.

## (Optional) Add a folder of files

The data server can watch folders on your computer. Each file in a watched folder becomes a record that Starkeep apps can see, and the data server picks up new and changed files as they appear. Starkeep links to the files instead of copying them, so your files stay where they are.

```sh
starkeep folder add ~/Pictures
```

Open Drive to see the folder's files. `starkeep folder list` shows the watched folders, and `starkeep folder remove <dir>` stops watching a folder and keeps the folder's files in Starkeep.

## Deploy Starkeep to your AWS account

The cloud keeps a copy of your data in your own AWS account, syncs it across your computers and phones, and runs web apps that you can reach from anywhere.

1. Sign in to AWS in your terminal, such as with `aws login` or `aws sso login`.
2. Run the setup command with your own deployment name, admin email and AWS Region:

   ```sh
   starkeep setup --cloud --region us-east-2 --name "Home" --admin-email you@example.com
   ```

   The deployment name can have up to 32 characters. Sign-in pages and invitation emails show the name.

3. Confirm the AWS account and Region when the command asks.
4. When the sign-in page opens, sign in with the temporary password that AWS emails to your admin address, and choose a permanent password.
5. Wait for the deploy to finish, which takes 10 to 20 minutes. When the sign-in page opens again, sign in with the same account.

If the command fails, fix the problem that the command names, and run the same command again. The cloud setup command is idempotent and will not create duplicate resources or cause data loss.

You can also go to Cloud Setup in the GUI to deploy your cloud, but using the CLI is easier.

## (Optional) Sync another computer with your cloud

A second computer syncs your data but does not administer the cloud. Manage users, cloud apps and costs from the computer that deployed the cloud.

1. On the second computer, [install Starkeep](#install-starkeep-on-your-computer).
2. On the computer that deployed the cloud, run `starkeep status` and copy the address on the `CLOUD` line.
3. On the second computer, run `starkeep setup --join <address>`, and sign in on the page that opens.

A person whose account an admin just created signs in with the temporary password from their invitation email, and the page asks them to choose a permanent password.

## (Optional) Add users to your deployment

One deployment holds several people, and each person gets a separate library. No user can see or change another user's data, unless that user gives them access. A person can let someone else view their own data in an app, but never change it. What can be viewed is listed by the app and approved by an admin. Some apps keep data that all their users read and change together, and the install says so. In some apps, people choose who reads and changes a part of that data, such as a project.

```sh
starkeep user add sam@example.com --data
```

- `--data` gives the person a library that syncs with the cloud.
- `--admin` lets the person manage users, cloud apps and settings.

Give the person a name with `starkeep user name sam@example.com "Sam O'Neil"`, or in the field "Name" of Starkeep Admin. Other members will see the name in apps.

Cognito will email the new person a temporary password. Send the person your cloud address, and the person joins as described in [Sync another computer with your cloud](#optional-sync-another-computer-with-your-cloud). `starkeep help user` lists the other account commands, such as `user disable` and `user reset-password`.

## Create your first Starkeep app

A Starkeep app is a folder with a `starkeep.manifest.json`. An AI coding agent can write one for you. Give the agent this prompt, with your checkout's path in place of `~/starkeep-core` if you cloned it elsewhere:

> Create a Starkeep todo list web app in `~/starkeep-todo`. Follow `docs/authoring-an-app.md` in my Starkeep checkout at `~/starkeep-core`. Use `example-app` in that checkout as the exemplar for the app's structure, manifest and data access, but not for its UI. Give the app its own simple UI. Make sure the app installs, typechecks and builds, then tell me the command to install it.

Install and start the app on this computer:

```sh
starkeep install ~/starkeep-todo --local --start
```

The install shows the access that the app's manifest asks for, and asks you to approve it. Open the app from its card in Admin. Once you have a cloud, `starkeep install ~/starkeep-todo --cloud` puts the app on the web.

[`docs/authoring-an-app.md`](docs/authoring-an-app.md) explains every part of an app.

## Upgrade Starkeep

Upgrading Starkeep does not affect your data.

```sh
starkeep update --all
```

The command updates Starkeep first. The command pulls the checkout, restarts the data server and Drive on this computer, then redeploys the cloud data server and Drive when they differ from the checkout. The command then pulls each app's repository and applies the new code, in the cloud first and then on this computer. When an app's manifest asks for new access, the command asks you to approve the access before any app's repository changes. `--local` or `--cloud` limits the update to one place.

Rarely, an upgrade also needs a bootstrap stack update. With AWS credentials in your terminal, `starkeep update --all` checks for one, and stops before the cloud redeploys and the apps when one is pending. Run `starkeep update --all --bootstrap` to apply the bootstrap update and finish the upgrade. Without AWS credentials, the command prints a warning, skips the check and continues, so sign in to AWS first.

Push sync needs both updates. A cloud that has them tells your computers about each change within seconds, so an idle computer stops asking the cloud every 30 seconds. After `starkeep update --platform` without the bootstrap update, the cloud works as before, your computers keep asking every 30 seconds, and the command prints "This deployment's bootstrap predates push sync". Run `starkeep update --platform --bootstrap`, then `starkeep update --platform` again. Your computers pick push sync up within fifteen minutes, without a restart.

[`packages/cli/README.md`](packages/cli/README.md#update) describes the other update options.

[`docs/upgrading-to-own-addresses.md`](docs/upgrading-to-own-addresses.md) lists the extra steps for the release that gives each cloud app on a custom domain its own address.

[`docs/upgrading-to-common-data.md`](docs/upgrading-to-common-data.md) lists the steps for the release that renames what Starkeep stores. The cloud answers no requests while that upgrade runs.

## Try Starkeep Photos

Starkeep Photos is the flagship Starkeep app, with a web app and an Android app. [The `starkeep-apps` README](https://github.com/starkeep-org/starkeep-apps#install-photos) explains how to install Photos.

## Remove Starkeep

### Remove Starkeep Cloud

The scripts in `scripts/` remove what Starkeep created in the cloud. Each script removes the layers above it first:

- `scripts/teardown-cloud-apps.sh` removes every cloud app and every public site.
- **DANGER** `scripts/teardown-cloud-data-server.sh` removes the cloud apps, then the Starkeep S3 bucket, the DSQL database, the cloud data server and cloud Drive. **The script deletes all your data from the cloud.** Local copies stay.
- **DANGER** `scripts/teardown-bootstrap.sh` removes everything above, then the bootstrap stack and the resources outside CloudFormation: the state bucket, the stored passphrase and the Cognito resources. **The script removes Starkeep from the cloud completely.**

The scripts need `python3` and the AWS CLI, signed in with administrator credentials for the deployment's AWS account. Each script follows three rules:

- Each script requires `--prefix <stack prefix>` and `--region <region>`, so a teardown never guesses which deployment to remove. In an interactive shell, the script asks for a missing value, and an unattended run fails.
- The database has deletion protection. `teardown-cloud-data-server.sh` removes the database only after you confirm at the prompt or pass `--force`.
- `teardown-bootstrap.sh` never asks about the database. Pass `--force` to remove the database. Without `--force`, the database stays in your account.

Pass `--dry-run` to any script to list what the script would remove. A script that cannot remove a resource keeps going, lists each failure at the end, and exits with an error.

### Remove local data

```sh
starkeep reset-local          # list what the reset deletes
starkeep reset-local --apply  # delete it
```

The reset deletes the files, the database and the list of watched folders on this computer. Files in watched folders stay in place, because Starkeep only links to them. Files that you added through an app, such as photos imported into Photos, are deleted. The reset keeps the cloud address and this computer's sign-in.

The reset does not touch cloud data. While this computer syncs, the data server downloads your data from the cloud again.

## Run the tests

The repository has four test tiers:

1. `pnpm test` runs the unit tests. CI requires them.
2. `pnpm test:integration` runs the suites that start processes, open sockets or boot a database engine. CI runs them as an advisory job, and `pnpm release:publish` runs them before a release.
3. `pnpm test:e2e` runs the local browser tests with Playwright. Run `pnpm --filter @starkeep/e2e exec playwright install chromium` once beforehand. CI runs these tests as an advisory job. See [`e2e/README.md`](e2e/README.md).
4. `pnpm test:aws` runs the full journey against a real AWS account, using a separate disposable test deployment with the prefix `sktest`. The suite does nothing unless `STARKEEP_AWS_TESTS=1` is set, and it requires `STARKEEP_AWS_E2E_REGION`, a region that none of your live deployments use. A full run takes about 26 minutes and creates real resources in the account, then tears them down by default upon success. See [`e2e-aws/README.md`](e2e-aws/README.md).

# Security

Starkeep's cloud-side security posture has been assessed in a written threat model: [`SECURITY.md`](SECURITY.md). It covers the cloud data server (broker, DSQL, files bucket, API Gateway), cloud apps and their install/uninstall lifecycle, the Cognito + IAM bootstrap, and the cloud sync path.

# Further reading

- [`docs/system-design.md`](docs/system-design.md) — the major parts, how data is classified (common vs app-specific), and how it moves and syncs.
- [`docs/data-roles-and-permissions.md`](docs/data-roles-and-permissions.md) — identities, trust boundaries, and why the admin app never appears on the data path.
- [`packages/cli/README.md`](packages/cli/README.md) — every `starkeep` command.
- App READMEs: [`apps/admin-web`](apps/admin-web/README.md), [`apps/local-data-server`](apps/local-data-server/README.md).
