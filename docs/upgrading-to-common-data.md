# Upgrading a cloud to the common data layout

This release renames what Starkeep stores for every app. The cloud's files move from `shared/` to `common-data/`, and the cloud's database takes the new names. Each computer and phone renames its own store when its software updates.

## What changes for members

- The cloud answers no requests while the upgrade runs. Apps on computers and phones keep working with the data they hold.
- A computer or a phone stops syncing until its software updates. The device keeps its changes and sends them afterwards.
- A file link that a member saved before the upgrade no longer opens. The app gives a new link.
- Public links keep working.

## Steps

### 1. Update the platform

Run this command with AWS credentials for the deployment's account in your terminal:

```sh
starkeep update --platform --bootstrap
```

The update says how many files it copies, asks, backs up the cloud's database, and copies the files. The originals stay under `shared/`.

An update that stops leaves one of two last lines. After "The cloud is back in service.", members work as before, and you can run the update again at any time. After "The cloud stays upgrading.", members' cloud apps wait, so run the update again soon.

### 2. Update each offline-ready web app

An offline-ready web app carries its own copy of the sync code, and the platform update redeploys no app. Until the app updates, the app's page shows "Update required" and keeps the member's offline changes in the browser. Update each such app to a version built with this release's `@starkeep/app-client`:

```sh
starkeep update <app>
```

An app is offline-ready when its manifest sets `"offline": { "replica": true }`. Every other app keeps working without an update.

### 3. Update computers and phones

Update Starkeep on each computer, and Photos on each phone. Each device moves its own files at its first start.

### 4. Delete the originals

Until the cleanup, the cloud stores every file twice, and the cleanup frees that storage after 30 days. Once members' devices work, run:

```sh
starkeep update --cleanup
starkeep update --bootstrap
```

The first command deletes the files under `shared/`. The cloud keeps them recoverable for 30 days. The second command removes `shared/` from the permission boundaries. If the second command says that it could not read the cloud's state, sign in with `starkeep login --admin` and run the command again.
