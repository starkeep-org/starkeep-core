# @starkeep/admin-manifest

## 0.17.0

### Minor Changes

- 4a58345: An app's manifest can declare files that belong to groups, with `files: "groups"` under `infraRequirements.appSharedData`, or with `files: ["everyone", "groups"]` beside files of all users. The app must declare a table with `"in": "groups"`, target the cloud and set `protocolMinVersion` to 1.10.0 or later. `PROTOCOL_VERSION` is now 1.10.0.

  The consent to a cloud install says who opens the files of a group, and an update that changes to whom the files belong asks again. The cloud's database gains one column with the usual update of the platform.

- 9f5f8c3: An app's manifest can put the entries of a shared table into groups with `"in": "groups"`. Each group has one owner, who lets other users of the app read, or read and write, and the cloud checks the list at every request. The table lives in the cloud alone, and `protocolMinVersion` must be 1.9.0 or later. `PROTOCOL_VERSION` is now 1.9.0.

  The consent to a cloud install names the tables with groups, and an update that adds one asks again.

- 948a89b: The functions for shared entries answer the new `reason` `not-allowed` for an account that may not use the app. Before, such an account got `other`. `SyncRefusedError` names the code of the cloud's answer as `cloudCode`, and `answerRowRequest` of `@starkeep/common-data-api` answers a request for an app's rows alike in the cloud and on a computer.

  The packages hold the parts of a later copy of shared entries in the browser. No part of Starkeep uses them yet, and their functions may still change. The migration `0005_app_shared_copies` adds two empty tables for the copies. A manifest with `"offline": true` on a shared table does not install.

- c960c13: An app's manifest can declare files that all users of the app keep together, with `files: "everyone"` under `infraRequirements.appSharedData`. The app must declare a shared table, target the cloud and set `protocolMinVersion` to 1.6.0 or later. `PROTOCOL_VERSION` is now 1.6.0.

  The consent to a cloud install says when all users of an app keep files together, and an update that adds such files asks again. The confirmation of "Delete App Data" counts these files apart from the members' own ones. An install tool from before this version deletes the files too, and its confirmation leaves them out.

- 929f8f9: `validateManifest` refuses the app id `connect`. The deployment's consent and connections pages answer on `connect.<domain>`. An app that is already installed under the id keeps running on its address, and an install or an update of the app is refused.
- 54e3f08: An app's manifest can name the page that the app's public links open, with `publicLinkPage` under `infraRequirements`. The cloud writes the link's title and picture into this page, so a chat app shows both. The app must declare `publicSharing`, list `/p/*` in the `publicPaths` of a handler and set `protocolMinVersion` to 1.8.0 or later. `PROTOCOL_VERSION` is now 1.8.0.

### Patch Changes

- Updated dependencies [4a58345]
- Updated dependencies [9f5f8c3]
- Updated dependencies [948a89b]
- Updated dependencies [c960c13]
- Updated dependencies [89079e0]
- Updated dependencies [0b18f9f]
- Updated dependencies [ff93e65]
- Updated dependencies [54e3f08]
  - @starkeep/protocol-primitives@0.20.0

## 0.16.0

### Minor Changes

- e3d88ac: An app's manifest can declare tables that all users of the app read and change together, with the new entry `infraRequirements.appSharedData`. Each table names its rule in `changeBy`: "author" lets only the member who added an entry change it, and "everyone" lets every user of the app change it. The app must target the cloud and set `protocolMinVersion` to 1.4.0 or later. `PROTOCOL_VERSION` is now 1.4.0. A table name that starts with `_starkeep_` is refused, because these names belong to the platform.
- a0b258e: An app's table can gain fields after it was made. `AppSyncableTableInfo.added` lists such fields, and an empty one that nobody has set never wins over a value. Under one change time, a value wins over an empty field in every table. A row leaves such a field out when it travels. A value for a field that the table lacks is refused with `MissingFieldError`, which names the app, the table and the field, and sync offers the row again.

  An update of an app adds each new optional field to the tables on a computer. A browser's offline copy and a phone add the fields when the new version opens. The rows, the changes that wait for sync and the credentials stay. An update in the cloud adds the fields too, also to the tables of shared entries. An exchange that runs meanwhile reads the app's registry entry again, through the optional `AppSyncableNamespaceStore.load`.

  An update that a table cannot follow now stops before it changes anything: another type, another key, another required mark, a new required field, a new field with the name `user_id` or `node_id`, a table that turns from personal to shared or back, or a later version that leaves out a field. A step back to an older version may leave out an optional field. The new entry point `@starkeep/admin-manifest/table-changes` holds the check, `installLocal` throws `TableChangeError`, and `starkeep update` and Admin name the problem before they pull or install. `starkeep update` goes on with the other apps and ends with exit code 1. Before, an update with a changed type went through and the stored type stayed.

  `PG_RAW_PARSERS` and `applyPgTypeParsers` return a stored timestamp in canonical form.

  `PROTOCOL_VERSION` is 1.5.0. An app whose update adds a field declares `protocolMinVersion` 1.5.0.

### Patch Changes

- Updated dependencies [2b9d78a]
- Updated dependencies [e3d88ac]
- Updated dependencies [a0b258e]
  - @starkeep/protocol-primitives@0.19.0

## 0.15.0

### Minor Changes

- 967976e: An app's manifest can offer views of a member's library with the new entry `infraRequirements.libraryViews`. The entry names the tables, columns and label keys that another member may read, beside the records of the app's file types, and two short texts for the consent dialog. The app must target the cloud and set `protocolMinVersion` to 1.3.0 or later. `PROTOCOL_VERSION` is now 1.3.0.

### Patch Changes

- 9091512: The stores record when each field of an app's row changed, in the platform's new column `_starkeep_field_hlcs`. Sync does not use the times yet: the later change to a row still replaces the whole row.

  Migration `0003_field_hlcs` adds the column to every table that an app declared in a SQLite store, and an app's install creates it. `AppSyncableTableInfo.fieldHlcs` says that a table has the column, and `AppSyncableRowEntry.fieldHlcs` carries the value beside the row. No read returns the column, no query or write can name it, and an app's manifest cannot declare it.

  An upgrade that reaches a store behind a later one now prints "added upgrade <id>" instead of the same upgrade twice.

  In the cloud, an app's read runs again when an upgrade changed a table in between, instead of failing.

- Updated dependencies [35d5bc5]
- Updated dependencies [e462e1e]
- Updated dependencies [5e2c8db]
- Updated dependencies [967976e]
- Updated dependencies [9091512]
- Updated dependencies [17f0317]
- Updated dependencies [ed3d8e2]
  - @starkeep/protocol-primitives@0.18.0

## 0.14.2

### Patch Changes

- Updated dependencies [e3ddae4]
- Updated dependencies [7aceb38]
- Updated dependencies [c0fefcb]
  - @starkeep/protocol-primitives@0.17.0

## 0.14.1

### Patch Changes

- a9548fa: `@starkeep/app-client`: the offline copy's worker calls its common-record routes `commonRecords` instead of `shared`. The browser node is internal, so the package's public API does not change. `@starkeep/admin-manifest`: comments say "the common plane".
- Updated dependencies [ebd4dd9]
- Updated dependencies [d584494]
- Updated dependencies [d8d06fe]
- Updated dependencies [1df3c60]
- Updated dependencies [11aa210]
- Updated dependencies [613acfe]
- Updated dependencies [803d9f1]
- Updated dependencies [b144161]
  - @starkeep/protocol-primitives@0.16.0

## 0.14.0

### Minor Changes

- a6f725c: `validateManifest` refuses an app id that cannot be the first label of an address: the id must hold only lowercase letters, digits and hyphens, run at most 63 characters, and start and end with a letter or digit. The ids `www`, `auth`, `api` and `apps` are reserved.
- 442b10a: A manifest may set `infraRequirements.offline: { replica: true }` to ask for an offline copy of each member's data in each browser the member uses the app in. `validateManifest` refuses the flag without a table in `appSpecificSyncable`, and without `protocolMinVersion` `1.2.0` or later. `PROTOCOL_VERSION` is now `1.2.0`.

### Patch Changes

- Updated dependencies [1f7a25f]
- Updated dependencies [78f3051]
- Updated dependencies [442b10a]
- Updated dependencies [1e7d960]
- Updated dependencies [e389a41]
- Updated dependencies [923357e]
  - @starkeep/protocol-primitives@0.15.0

## 0.13.0

### Minor Changes

- a534fab: Public sites. `infraRequirements.publicSite: { bundleDir }` names a folder in the app's bundle that anyone on the internet can read without signing in, at `/sites/<appId>/` on the deployment. CloudFront serves the folder from S3, so no Lambda runs for a visitor, and an app may declare a site with no compute. The validator refuses a site on an app whose targets omit `"cloud"`, and a site whose folder overlaps a handler's `bundleAssetsDir`. A site's pages carry a sandbox header, so their scripts cannot act as a member of the deployment, and `publicSite.sandbox: false` turns the header off for a site that needs browser storage. `publicSitePath` names the site's address.

### Patch Changes

- Updated dependencies [0ae7ac2]
- Updated dependencies [1ebfee8]
  - @starkeep/protocol-primitives@0.14.0

## 0.12.0

### Minor Changes

- 1a883ca: Scheduled jobs. A manifest may declare `infraRequirements.jobs`, up to eight jobs of `{ name, handler, mode, defaultTime, description }`, which the platform runs in the cloud once per user who turns each one on. An app with jobs needs `protocolMinVersion` `1.1.0`, compute and the `cloud` target, and `PROTOCOL_VERSION` is now `1.1.0`. `@starkeep/app-client` adds `verifyJob` and `jobRefusal` for the job route at `/_starkeep/jobs/<name>`, and `listJobs`, `runJobNow` and `jobConsentUrl` for the app's server. `verifyDelegation` now refuses any token that is not on the `app` channel, so a job's token never opens a route meant for outside clients. `verifyDelegationToken` returns the token's `channel` and, for a job token, its `job`. `@starkeep/protocol-primitives` adds the `job` delegation channel, the `sk_job` and `sk_run` claims, and the job routes and constants.

### Patch Changes

- Updated dependencies [1a883ca]
  - @starkeep/protocol-primitives@0.13.0

## 0.11.0

### Minor Changes

- 00a78b5: The app row query gains a `join` parameter, column operands (`{"eq":{"col":"<table>.<column>"}}`), `exists` and `not_exists` subqueries, `in` and `not_in` with a subquery, an explicit `eq` and a literal `not_in`. Joined columns come back under qualified keys such as `"tasks.title"`, and a query with `join` must name its columns in `select`. `order` gains a JSON spelling, `[{"col":"tasks.due","dir":"desc","nulls":"first"}]`, which can name a joined column. The flat spelling, `due.desc`, still parses for columns of the queried table, but it is deprecated: both data servers answer it with a `Deprecation` header and log one line per app. `flatOrderDeprecation` and `isFlatOrder` are new exports of `@starkeep/shared-space-api`. The manifest validator refuses the column names `exists` and `not_exists`, two tables with one name, and two columns with one name in one table. `parseQuery` takes an optional `{ tables }` argument that enables the multi-table forms; without it, they are refused.

## 0.10.1

### Patch Changes

- Updated dependencies [4838b92]
  - @starkeep/protocol-primitives@0.12.0

## 0.10.0

### Minor Changes

- 380bb3f: Outside clients, such as MCP clients and scripts, can reach one app's data with a delegation token the user creates on the platform's consent page. A manifest route declares `"auth": "delegated"` for such a client, and `verifyDelegation(req)` in `@starkeep/app-client` tells the route whose request it is. Pass the returned token to `signedFetch` (`delegation`) or `proxyToDataServer` (`delegationToken`) so the platform applies the token's mode and revocation to each data call. On the local surface a loopback caller passes with no token.

  The manifest validator refuses `auth: "public"` on a handler or a route, and accepts a `publicPaths` entry only when it is a platform page or one of the handler's `staticAssetPaths`. A manifest that used either must move the route to `"delegated"` or drop it.

- 170d2f7: A manifest handler's `runtime` now accepts only `"nodejs24.x"` and defaults to it, because Starkeep's cloud Lambdas run on Node 24. A manifest that names `"nodejs22.x"` now fails validation.
- 5ec8f08: Refuse a manifest with a `session` handler when no handler lists `/sign-in` in `publicPaths`. The platform sends every signed-out visitor to `/sign-in`, so such an app strands them on a page the gateway refuses. `SIGN_IN_PATH` is exported for the installer's post-install probe, which now also warns when the deployed page answers with an error status.

### Patch Changes

- Updated dependencies [380bb3f]
- Updated dependencies [1460d5c]
  - @starkeep/protocol-primitives@0.11.0

## 0.9.0

### Minor Changes

- 26ed6d3: In the cloud, CloudFront now serves each web app's `/_immutable/*` and `/_static/*` files from S3, so no request for them reaches the app's Lambda. The change is breaking for cloud deployments and for web apps.
  - A compute handler takes a new `bundleAssetsDir` field: the directory inside `dist.zip` that holds the build output. The installer copies the files under `<bundleAssetsDir>/_immutable/` and `<bundleAssetsDir>/_static/` that `staticAssetPaths` declares into the bootstrap stack's new app assets bucket.
  - `validateManifest` refuses a handler that declares `staticAssetPaths` without a `bundleAssetsDir`, so the installer can copy the S3-served files and check the size of every file the Lambda serves. Add the field and reinstall the app.
  - The installer refuses a bundle whose Lambda would serve a static file over 4 MB, which a Lambda response cannot carry, and names the file.
  - `@starkeep/app-client/web` exports `IMMUTABLE_CACHE_CONTROL` and `REVALIDATE_CACHE_CONTROL`, the headers both surfaces send for the two prefixes.

- f635451: The manifest gains two optional fields, `installDependencies` and `bundle`, each `{ command, args, cwd }`. admin-web runs `installDependencies` in the app's folder at Install, and the cloud installer runs `bundle` to build the cloud bundle. Each must match the installer's approved command list. Omitted, the installer infers the command from the app's lockfile.
- d5f0ae7: `validateManifest` rejects any key the schema does not declare, at every level, and suggests a declared key when the spelling is close (`unknown key "localrun" (did you mean "localRun"?)`). The schema now declares `description`, which admin-web shows on app cards.

### Patch Changes

- a3a8ca5: Add `PROTOCOL_VERSION`, the version of the contract between the platform and an app, with `parseProtocolVersion` and `protocolSatisfies`. A minor bump marks an addition an app can depend on; a major bump marks a breaking change. `protocolMinVersion` in a manifest must now be a `major.minor.patch` version.
- 51a404f: The `localRun.portFlag` documentation says that admin-web keeps an app on one port, so the app keeps one browser origin across restarts. The port changes only when the app is reinstalled or the operator moves it off a port that another program holds.
- Updated dependencies [a3a8ca5]
  - @starkeep/protocol-primitives@0.10.0

## 0.8.1

### Patch Changes

- Updated dependencies [8dbd1c4]
  - @starkeep/protocol-primitives@0.9.0

## 0.8.0

### Minor Changes

- 5e8767b: `infraRequirements.publicSharing` declares that an app may publish records to public links. It defaults to `false`, and the validator refuses it for an app whose `targets` omit `"cloud"`, because the cloud serves public links. The person approves the capability at install.

### Patch Changes

- Updated dependencies [39e3d86]
  - @starkeep/protocol-primitives@0.8.0

## 0.7.0

### Minor Changes

- 18b7a5f: A manifest can declare its mobile builds. `mobile.android` names the package, its signing-certificate SHA-256 digests and the sign-in callback scheme, and validation checks each. `mobileSchema`, `androidIdentitySchema`, `MobileBuilds` and `AndroidIdentity` are exported.

### Patch Changes

- Updated dependencies [18b7a5f]
  - @starkeep/protocol-primitives@0.7.0

## 0.6.1

### Patch Changes

- Updated dependencies [fcd80e9]
  - @starkeep/protocol-primitives@0.6.0

## 0.6.0

### Minor Changes

- Column types, declared indexes and stand-in categories in the manifest schema.

### Patch Changes

- Updated dependencies
  - @starkeep/protocol-primitives@0.5.0
