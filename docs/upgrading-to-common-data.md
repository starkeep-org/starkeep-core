# Upgrading a cloud to the common data layout

This release renames what Starkeep stores for every app. The cloud's files move from `shared/` to `common-data/`, and the cloud's database takes the new names. The apps' own tables move into one place in that database, so a cloud holds more than about six apps. Each computer and phone renames its own store when its software updates.

## What changes for members

- The cloud answers no requests while the upgrade runs. Apps on computers and phones keep working with the data they hold.
- A computer or a phone stops syncing until its software updates. The device keeps its changes and sends them afterwards.
- A file link that a member saved before the upgrade no longer opens. The app gives a new link.
- Public links keep working.

No command returns a cloud, a computer or a phone to the earlier release.

## Steps

### 1. Update the platform

Run this command with AWS credentials for the deployment's account in your terminal:

```sh
starkeep update --platform --bootstrap
```

The update says how many files it copies, asks, backs up the cloud's database, and copies the files. The originals stay under `shared/`.

When scheduled backups are off, the update asks "Backups are off. Back up first?". Answer yes, because a failed upgrade has no other copy of the old database.

If your cloud is older than the previous release, update it to that release first, before any computer takes this one. A direct upgrade also works, but it redeploys the cloud twice, and members wait for about an hour.

Once the update has said "The cloud is upgrading.", an update that stops says one of two things. After "The cloud is back in service.", members work as before, and you can run the update again at any time. After "The cloud stays upgrading.", members' cloud apps wait, so run the update again soon. An update that stops earlier also says "The cloud stays upgrading." when the members' cloud apps already wait.

Run the update on one computer at a time. A second update takes the upgrade over from the first one. The first one then says "Another update holds the cloud, so the cloud stays upgrading until that update ends." If the second one has stopped, run the update again.

Run no app install from another checkout during the update. An install from an older release can make an app's table again, empty, while the update moves the first one. The update then stops, and the next run says "two tables need the name", names both tables, and says which one to drop because it has no rows. Connect to the cloud's own database with the `psql` commands in [Restoring a backup](restoring-a-backup.md), section "3. Read the rows from the new cluster". Set `HOST` to the `auroraEndpoint` of `~/.starkeep/config.json` instead of the new cluster's. Drop the table with `DROP TABLE <name>;`, where the name is the one after "Drop" in the message, quotes included. Then run the update again.

When both tables hold rows, the message says so. Drop neither, because each can hold rows that the other lacks.

When AWS refuses the backup of a cloud that stays upgrading, the update asks "Continue without a backup?" at a terminal. Answer no if you can fix the cause, such as an account policy, and run the update again. After a yes, a failed upgrade has no copy of the old database. With `--yes`, the update never continues without a backup.

S3 cannot copy an archived file. When the cloud holds any, the update lists their keys and stops before it changes the cloud. Restore each file with AWS credentials for the account. `~/.starkeep/config.json` names the bucket as `s3Bucket`:

```sh
aws s3api restore-object --bucket <bucket> --key <key> \
  --restore-request '{"Days":7,"GlacierJobParameters":{"Tier":"Standard"}}'
```

A restore takes up to 12 hours. Run the update again within the seven days. This computer has already updated, so it syncs again only after the cloud's upgrade.

The update can refuse before it asks, with "Upgrade 0003_app_data cannot run", a reason and "Nothing was changed." Two apps' tables would then get one name, or a name would be longer than the database keeps. The cloud keeps running the previous release. In a separate checkout of that release, delete one app's data with `starkeep uninstall <app> --cloud --delete-data`, and run the update again.

### 2. Update each offline-ready web app

An offline-ready web app carries its own copy of the sync code, and the platform update redeploys no app. Until the app updates, the app's page shows "Update required" and keeps the member's offline changes in the browser. Update each such app to a version built with this release's `@starkeep/app-client`:

```sh
starkeep update <app>
```

An app is offline-ready when its manifest sets `"offline": { "replica": true }`. Every other app keeps working without an update.

### 3. Update computers and phones

Step 1 updated the computer you ran it on. On every other computer, run:

```sh
starkeep update --platform --local
```

Update Photos on each phone. Each device moves its own files at its first start.

### 4. Delete the originals

Until the cleanup, the cloud stores every file twice, and the cleanup frees that storage after 30 days. Once members' devices work, run these commands. The second one needs AWS credentials for the deployment's account:

```sh
starkeep update --cleanup
starkeep update --bootstrap
```

The first command deletes the files under `shared/`. The cloud keeps them recoverable for 30 days. The second command removes `shared/` from the permission boundaries. If the second command says that it could not read the cloud's state, sign in with `starkeep login --admin` and run the command again.
