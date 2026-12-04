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

[![Join us on Discord](https://img.shields.io/badge/Join%20us-Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white)](https://discord.gg/7fKjYaCxVy)

# Why Starkeep

Building apps has never been easier, but there are still some big challenges that Starkeep aims to solve:

1. It's a pain to implement common features again and again for every app - things like file handling, cloud sync, user accounts and auth, local vs cloud deployment, cross-app interoperability, etc.
2. Managing and organizing your apps can quickly get out of hand, especially if you're deploying using various cloud services.
3. Keeping costs under control is challenging if you're building or running data intensive apps like a Photos app or a media server.

Starkeep is a foundation for your apps that solves all these problems, so you can focus on the interesting parts of your apps.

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

One deployment holds several people, and each person gets a separate library. Nobody can see another person's data.

```sh
starkeep user add sam@example.com --data
```

- `--data` gives the person a library that syncs with the cloud.
- `--admin` lets the person manage users, cloud apps and settings.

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

[`packages/cli/README.md`](packages/cli/README.md#update) describes the other update options.

[`docs/upgrading-to-own-addresses.md`](docs/upgrading-to-own-addresses.md) lists the extra steps for the release that gives each cloud app on a custom domain its own address.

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

- [`docs/system-design.md`](docs/system-design.md) — the major parts, how data is classified (shared vs app-specific), and how it moves and syncs.
- [`docs/data-roles-and-permissions.md`](docs/data-roles-and-permissions.md) — identities, trust boundaries, and why the admin app never appears on the data path.
- [`packages/cli/README.md`](packages/cli/README.md) — every `starkeep` command.
- App READMEs: [`apps/admin-web`](apps/admin-web/README.md), [`apps/local-data-server`](apps/local-data-server/README.md).
