# @starkeep/protocol-primitives

## 0.20.0

### Minor Changes

- 4a58345: An app's manifest can declare files that belong to groups, with `files: "groups"` under `infraRequirements.appSharedData`, or with `files: ["everyone", "groups"]` beside files of all users. The app must declare a table with `"in": "groups"`, target the cloud and set `protocolMinVersion` to 1.10.0 or later. `PROTOCOL_VERSION` is now 1.10.0.

  The consent to a cloud install says who opens the files of a group, and an update that changes to whom the files belong asks again. The cloud's database gains one column with the usual update of the platform.

- 9f5f8c3: An app's manifest can put the entries of a shared table into groups with `"in": "groups"`. Each group has one owner, who lets other users of the app read, or read and write, and the cloud checks the list at every request. The table lives in the cloud alone, and `protocolMinVersion` must be 1.9.0 or later. `PROTOCOL_VERSION` is now 1.9.0.

  The consent to a cloud install names the tables with groups, and an update that adds one asks again.

- 948a89b: The functions for shared entries answer the new `reason` `not-allowed` for an account that may not use the app. Before, such an account got `other`. `SyncRefusedError` names the code of the cloud's answer as `cloudCode`, and `answerRowRequest` of `@starkeep/common-data-api` answers a request for an app's rows alike in the cloud and on a computer.

  The packages hold the parts of a later copy of shared entries in the browser. No part of Starkeep uses them yet, and their functions may still change. The migration `0005_app_shared_copies` adds two empty tables for the copies. A manifest with `"offline": true` on a shared table does not install.

- c960c13: An app's manifest can declare files that all users of the app keep together, with `files: "everyone"` under `infraRequirements.appSharedData`. The app must declare a shared table, target the cloud and set `protocolMinVersion` to 1.6.0 or later. `PROTOCOL_VERSION` is now 1.6.0.

  The consent to a cloud install says when all users of an app keep files together, and an update that adds such files asks again. The confirmation of "Delete App Data" counts these files apart from the members' own ones. An install tool from before this version deletes the files too, and its confirmation leaves them out.

- 89079e0: A cloud with a custom domain serves its consent and connections pages on `connect.<domain>`. An update of the platform sets the address up. The bootstrap needs an update first, with `starkeep update --platform --bootstrap`. For a domain at another DNS provider, `starkeep cloud domain` and Admin show one more record to add.

  An outside program that a member connects on the domain signs in on `connect.<domain>`, and its link names no address of AWS. A program that a member connected on the domain before this update asks for one new approval. A program that a member connected on the cloudfront.net address keeps working, also after a change or a removal of the domain.

  `CONSENT_ROUTES` says which pages forward from the gateway's own address to `connect.<domain>`. `ConnectAddress`, `parseConnectAddress` and `connectAddressParameterName` describe the parameter that names the two addresses and says whether the links forward.

  The consent pages for a token and for a background job ask after the sign-in. Each page names the account, as the approval of an MCP client does, and the click there creates the token or turns the job on. Existing links keep working.

- 0b18f9f: A cloud with a custom domain shows its sign-in page on `auth.<domain>`. An update of the platform sets the address up. The bootstrap needs an update first, with `starkeep update --platform --bootstrap`. For a domain at another DNS provider, `starkeep cloud domain` and Admin show one more record when the page needs it. Everybody who is signed in stays signed in. Each browser asks for the password once more at the next sign-in. Installed apps and devices need no update, with one exception. On a cloud whose domain ends in a part with a digit or a hyphen, such as `.xn--p1ai`, a phone or a computer with an older version cannot sign in until its update. A device that is signed in stays signed in.

  An app's page, or another website under the same parent domain, can disturb a sign-in on this address. The start of a sign-in clears what fits into one answer, which includes cookies of the same names that other websites set for the whole domain. In a password manager, set the entry to match the exact address `auth.<domain>`.

  A computer that signs in for the first time names the account and asks before it uploads a file. In a script, `starkeep login --sync` stops at this question with status 3.

  `signInHostOf` and `signInAddressProblem` name the address and say which domain cannot carry it. `signInAddressParameterName`, `formatSignInAddress` and `parseSignInAddress` describe the parameter that switches new sign-ins to the address.

  `isCognitoDomain`, `parseMobileAuthConfig` and `parseDeviceAuthConfig` accept a sign-in address with any ending now, and still no scheme, path, port or IP address. A mobile app needs this version to sign people in on a domain such as `example.xn--p1ai`.

- ff93e65: `CONSENT_ROUTES` lists every route of the consent and connections pages, and `findConsentRoute` finds the route of a request. They replace `parseConnectionRevokePath` and `parseJobActionPath`. The pages now keep their state in cookies with the `__Host-` prefix, so a person who is in the middle of an approval while the cloud updates starts the approval again.
- 54e3f08: An app's manifest can name the page that the app's public links open, with `publicLinkPage` under `infraRequirements`. The cloud writes the link's title and picture into this page, so a chat app shows both. The app must declare `publicSharing`, list `/p/*` in the `publicPaths` of a handler and set `protocolMinVersion` to 1.8.0 or later. `PROTOCOL_VERSION` is now 1.8.0.

## 0.19.0

### Minor Changes

- 2b9d78a: An app's server can read and change app shared data. `listSharedEntries`, `addSharedEntry`, `putSharedEntry`, `changeSharedEntry` and `deleteSharedEntry` act for the signed-in person, and `listPeople` answers the names of the app's users. A refusal says whether the person is not the author, the entry changed since the read, the entry is missing, the entry would hold more than 16 KiB, or the app runs on a computer, where shared entries do not exist.
- e3d88ac: An app's manifest can declare tables that all users of the app read and change together, with the new entry `infraRequirements.appSharedData`. Each table names its rule in `changeBy`: "author" lets only the member who added an entry change it, and "everyone" lets every user of the app change it. The app must target the cloud and set `protocolMinVersion` to 1.4.0 or later. `PROTOCOL_VERSION` is now 1.4.0. A table name that starts with `_starkeep_` is refused, because these names belong to the platform.
- a0b258e: An app's table can gain fields after it was made. `AppSyncableTableInfo.added` lists such fields, and an empty one that nobody has set never wins over a value. Under one change time, a value wins over an empty field in every table. A row leaves such a field out when it travels. A value for a field that the table lacks is refused with `MissingFieldError`, which names the app, the table and the field, and sync offers the row again.

  An update of an app adds each new optional field to the tables on a computer. A browser's offline copy and a phone add the fields when the new version opens. The rows, the changes that wait for sync and the credentials stay. An update in the cloud adds the fields too, also to the tables of shared entries. An exchange that runs meanwhile reads the app's registry entry again, through the optional `AppSyncableNamespaceStore.load`.

  An update that a table cannot follow now stops before it changes anything: another type, another key, another required mark, a new required field, a new field with the name `user_id` or `node_id`, a table that turns from personal to shared or back, or a later version that leaves out a field. A step back to an older version may leave out an optional field. The new entry point `@starkeep/admin-manifest/table-changes` holds the check, `installLocal` throws `TableChangeError`, and `starkeep update` and Admin name the problem before they pull or install. `starkeep update` goes on with the other apps and ends with exit code 1. Before, an update with a changed type went through and the stored type stayed.

  `PG_RAW_PARSERS` and `applyPgTypeParsers` return a stored timestamp in canonical form.

  `PROTOCOL_VERSION` is 1.5.0. An app whose update adds a field declares `protocolMinVersion` 1.5.0.

## 0.18.0

### Minor Changes

- 35d5bc5: Add the cloud's answers about which apps an account may use: the codes `APP_NOT_ALLOWED` (403) and `ACCOUNT_APPS_UNAVAILABLE` (503), `appNotAllowedMessage(appName)` and `ACCOUNT_APPS_UNAVAILABLE_MESSAGE`. `CLOUD_TABLES` names the two new tables, `accounts` and `appEntitlements`.
- e462e1e: Add `NO_COMMON_DATA` and `NO_COMMON_DATA_MESSAGE`, the code and the text of the cloud's answer to an account that holds no common data: "This account has no common data on this cloud". The former answer said "no data library". The status stays 403, and the answer now carries the new code `NO_COMMON_DATA`. An app that the account may use still reaches its own rows, files, jobs and secrets.
- 5e2c8db: `RecordAvailability` gains an optional `unchecked: true` on `instant`. The cloud sets the mark when its check for a file failed, so a reader that needs proof can tell a confirmed file from an assumed one.
- 967976e: An app's manifest can offer views of a member's library with the new entry `infraRequirements.libraryViews`. The entry names the tables, columns and label keys that another member may read, beside the records of the app's file types, and two short texts for the consent dialog. The app must target the cloud and set `protocolMinVersion` to 1.3.0 or later. `PROTOCOL_VERSION` is now 1.3.0.
- 9091512: The stores record when each field of an app's row changed, in the platform's new column `_starkeep_field_hlcs`. Sync does not use the times yet: the later change to a row still replaces the whole row.

  Migration `0003_field_hlcs` adds the column to every table that an app declared in a SQLite store, and an app's install creates it. `AppSyncableTableInfo.fieldHlcs` says that a table has the column, and `AppSyncableRowEntry.fieldHlcs` carries the value beside the row. No read returns the column, no query or write can name it, and an app's manifest cannot declare it.

  An upgrade that reaches a store behind a later one now prints "added upgrade <id>" instead of the same upgrade twice.

  In the cloud, an app's read runs again when an upgrade changed a table in between, instead of failing.

- ed3d8e2: A photo is in the library or in the Trash by the member's last action, whichever devices had heard of it. An app's automatic write, such as recording measurements or a photo's size, no longer brings a deleted photo back. Only a restore, or adding the photo again after the deletion, does.

  `DataRecord` has a new optional field `liveSince`, the time at which a member last added or restored the record. The stores keep it in the new column `live_since`, and the row's change time at that write in `live_since_as_of`. Migration `0004_record_live_since` adds both columns to a SQLite store. The field stays absent on a row that an older version wrote last, also when a newer version wrote the row before.

  The final removal of a deleted photo's files waits for the retention window after the last change of the deleted record, not after the deletion.

  `putSnapshot(record, { replaces })` requires `replaces`, and no longer writes over a row because the new row is later. It writes only while the stored row still has the given change time, or, for `null`, while no row is stored, and `changeLiveRecord` reads, changes and writes a live record that way. `markSelfCanonical` and `recordOriginalFidelity` answer `null` when the record was deleted meanwhile; `ORIGINAL_GONE` and `FIDELITY_RECORD_GONE` are the refusals for that case.

### Patch Changes

- 17f0317: The code comments and the app-client README use Photos and a table of tasks as their examples. No behaviour changes.

## 0.17.0

### Minor Changes

- e3ddae4: Bring change notices to a browser's offline copy. protocol-primitives gains `NoticeConnection`, which connects, renews and reconnects for a computer, a browser copy or a phone, and `BytesDrainScheduler`, which paces the syncs that a burst of file notices starts. `NoticeConnection` takes no settings reader when the ticket route alone tells whether the cloud offers notices. An offline copy's leader worker now asks the ticket route through the browser branch, holds the notice connection while a tab of the app is visible, and runs a round on each notice. The one-minute rounds then run only while the last round did not complete or a change of the copy waits. The ticket route's answer names its issue time (`iat`), and `NoticeConnection` times each renewal from the ticket's own life, so a device whose clock is wrong renews as often as any other. A cloud that answers the ticket route with 404 or 403 keeps the copy on its one-minute rounds. An app that sets a content security policy on the response that serves the copy's worker must allow `connect-src wss://<endpoint>` for the notice endpoint.
- 7aceb38: Add change notices for push sync: the notice topics, the notice body and its parser, the signed notice ticket, the connection timing helpers and a minimal MQTT 3.1.1 subscriber over the platform `WebSocket`. `readNoticeTicketPayload` reads a device's own ticket for its topics. `CloudTokenSource.current` takes an optional `minRemainingMs`, which refreshes a cached ID token with less life left. The package is now marked side-effect-free, so a bundle drops the modules it does not use.
- c0fefcb: `fileResponseSecurityHeaders(contentType)` returns the headers a file response carries: `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: sandbox` on every type but a single video or audio type. `fileUrlLifetime(requested)` clamps a file link's lifetime to between a minute and six hours, and gives an hour to a request that names none.

## 0.16.0

### Minor Changes

- d584494: Names for the records every granted app reads say "common data" instead of "shared", without aliases. The stored names change with them: the object prefix, the database schema and tables, and the digest scope's wire value.
  - `@starkeep/protocol-primitives`: `sharedObjectPrefix` is now `commonDataObjectPrefix`, which returns `common-data/<userId>/`, and `categoryFromSharedObjectKey` is `categoryFromCommonDataObjectKey`.
  - `@starkeep/storage-adapter`: `DatabaseAdapter.queryShared` is now `queryCommonData`, `SharedQueryTarget` is `CommonDataQueryTarget`, `SharedQueryDialect` is `CommonDataQueryDialect`, `sharedQuerySchema`, `sharedQueryTableName`, `sharedQueryExcludesSoftDeleted` and `sharedQueryDiscriminant` are `commonDataQuerySchema`, `commonDataQueryTableName`, `commonDataQueryExcludesSoftDeleted` and `commonDataQueryDiscriminant`.
  - `@starkeep/sync-engine`: the `syncSharedRecords` option is now `syncCommonRecords`, and `SHARED_DIGEST_SCOPE` is `COMMON_DATA_DIGEST_SCOPE`, whose value is `"common-data"`.
  - `@starkeep/storage-aurora-dsql` and `@starkeep/storage-sqlite`: the adapters implement `queryCommonData`.

- d8d06fe: Every app's own cloud tables live in the schema `app_data`, and a table `notes` of the app `planner` is `planner__notes`. `@starkeep/protocol-primitives` exports `APP_DATA_SCHEMA`, `cloudAppTableName` and `cloudAppTable`, and `@starkeep/storage-aurora-dsql` no longer exports `appSchemaName`. Cloud migration `0003_app_data` moves the tables of an existing cloud. `@starkeep/storage-adapter` gains the migration step `gatherAppTables` and the error code `CANNOT_RUN`, for a migration that refuses before any change. SQLite stores refuse the step.
- 1df3c60: `COMMON_DATA_SCHEMA` is `common_data`, and `CLOUD_TABLES` names the platform's own tables in the `platform` schema. Cloud migration `0002_common_data` moves an existing cloud database to these names.
- 11aa210: `COMMON_DATA_KEY_PREFIX` is `common-data/`, so every common-data file's key and its URL path start with `common-data/` on every device and in the cloud.
- 613acfe: Migration `0002_common_data` moves every SQLite store to the common data layout: common data under `common_data_` tables, the platform's own tables under `platform_`, and files under `common-data/`. A program that opens an existing store passes `migrate.objects`. `libraryKeyColumns` covers the upload queue. A store that a run creates takes no copy before its breaking migrations.
- 803d9f1: `CLOUD_TABLES`, `LOCAL_TABLES` and `COMMON_DATA_KEY_PREFIX` name what every store keeps. `pgMetadataDdl`, `sqliteMetadataDdl` and `metadataIndexDdls` take the name of the table they create.
- b144161: `SYNC_PROTOCOL_VERSION` is 2: the keys of common data start with `common-data/`, and the digest scope `COMMON_DATA_DIGEST_SCOPE` is `"common-data"`. A device and a cloud on different versions exchange nothing until both run the same version.

  `isSyncClientRequest(method, subPath, versionHeader)` says which requests the cloud's version check covers. An app's own `POST /files/presign` needs no `Starkeep-Sync-Version` header.

### Patch Changes

- ebd4dd9: `@starkeep/shared-space-api` is renamed to `@starkeep/common-data-api`, and continues its version line. Its exports are renamed without aliases: `createSharedSpaceApi` is now `createCommonDataApi`, `SharedSpaceApi` is `CommonDataApi`, `SharedSpaceApiOptions` is `CommonDataApiOptions`, `SharedQueryPlan` is `CommonDataQueryPlan`, `answerSharedRecordRoute` is `answerCommonRecordRoute`, and `SharedRecordRouteContext`, `SharedRecordAnswer`, `SharedRecordFiles`, `SharedRecordRequest` and `SharedRecordStore` are `CommonRecordRouteContext`, `CommonRecordAnswer`, `CommonRecordFiles`, `CommonRecordRequest` and `CommonRecordStore`. Its re-exports from `@starkeep/storage-adapter` take that package's new names: `commonDataQuerySchema`, `commonDataQueryTableName`, `commonDataQueryDiscriminant`, `commonDataQueryExcludesSoftDeleted` and `CommonDataQueryTarget`. The other packages depend on, or mention, the new package name.

## 0.15.0

### Minor Changes

- 1f7a25f: `APP_ACCESS_ROUTE` names `GET /data/access`, where the cloud data server answers the calling app's installed grants and declared label keys as an `AppAccessAnswer`. `appAccessAnswer` builds the answer from an `AccessGrants`, `parseAppAccess` reads the `grants` and `labelKeys` fields back, and `grantsOfAppAccess` turns them into the `AccessGrants` the cloud enforces.
- 78f3051: A browser's offline copy of a cloud app can register a signing key and sync through the exchange. `registerBrowserKey` forwards a browser's public key under the app's signature and the member's token, and the session routes serve it at `POST /api/session/browser-key`. `BROWSER_KEYS_ROUTE`, `BROWSER_KEY_ID_HEADER`, `SYNC_CHANNEL_HEADER` and `BROWSER_KEY_IDLE_LIFETIME_MS` name the route, the headers and the key's idle lifetime.
- 442b10a: A manifest may set `infraRequirements.offline: { replica: true }` to ask for an offline copy of each member's data in each browser the member uses the app in. `validateManifest` refuses the flag without a table in `appSpecificSyncable`, and without `protocolMinVersion` `1.2.0` or later. `PROTOCOL_VERSION` is now `1.2.0`.
- 1e7d960: `AUTH_COMPLETE_ROUTE` names `/auth/complete`, where a sign-in to an app on its own address finishes.
- e389a41: `@starkeep/protocol-primitives` exports `utf8Encode`, `utf8Decode`, `base64Encode`, `base64Decode`, `base64UrlEncode`, `base64UrlDecode`, `bytesToHex` and `hexToBytes`. They use no host global, so they run in Node, under Hermes and in a browser, and they produce exactly what `Buffer` produces.

  `@starkeep/storage-adapter` no longer calls `Buffer`, so a paged row query works in a browser. Page tokens keep their format, and a token minted by an earlier version still decodes. `collectStream` and `MockObjectStorageAdapter.get` now return a plain `Uint8Array` instead of a `Buffer`; decode text with `utf8Decode` or `TextDecoder` instead of calling `.toString()`.

- 923357e: `SYNC_PROTOCOL_VERSION` is the whole number that devices and the cloud must share before they sync, 1 in this release. `SYNC_VERSION_HEADER` names the `Starkeep-Sync-Version` request header that carries a device's version, `readSyncVersion` reads a header or a `/health` field and counts a missing or malformed value as 1, and `syncVersionMismatchMessage` gives the cloud's refusal, naming the side to update. `syncVersionRefusal` builds the body of that 426 answer, and `UPGRADING_BODY` with `UPGRADING_RETRY_AFTER_SECONDS` describe a data server's 503 while an update holds it upgrading.

## 0.14.0

### Minor Changes

- 0ae7ac2: `DeviceAuthConfig` carries the managed login page's host name (`cognitoDomain`) when the cloud sends it. `redeemAuthorizationCode` redeems a managed-login code with its PKCE verifier. `localCallbackUrls`, `CLI_CALLBACK_PORT` and the admin-web callback constants name the loopback callbacks the admin and device clients accept.
- 1ebfee8: `shardlessUrlPathFromDataRecordObjectKey` returns the URL path that names a shared file without its two-character shard, `shared/<userId>/<category>/<hash>`, or null for a key that is not content-addressed. The cloud signs shared file URLs with this path, so ad blockers that block a segment such as `/ad/` no longer block one file in 256.

## 0.13.0

### Minor Changes

- 1a883ca: Scheduled jobs. A manifest may declare `infraRequirements.jobs`, up to eight jobs of `{ name, handler, mode, defaultTime, description }`, which the platform runs in the cloud once per user who turns each one on. An app with jobs needs `protocolMinVersion` `1.1.0`, compute and the `cloud` target, and `PROTOCOL_VERSION` is now `1.1.0`. `@starkeep/app-client` adds `verifyJob` and `jobRefusal` for the job route at `/_starkeep/jobs/<name>`, and `listJobs`, `runJobNow` and `jobConsentUrl` for the app's server. `verifyDelegation` now refuses any token that is not on the `app` channel, so a job's token never opens a route meant for outside clients. `verifyDelegationToken` returns the token's `channel` and, for a job token, its `job`. `@starkeep/protocol-primitives` adds the `job` delegation channel, the `sk_job` and `sk_run` claims, and the job routes and constants.

## 0.12.0

### Minor Changes

- 4838b92: MCP clients such as claude.ai, ChatGPT and Claude Code can now connect to an app's delegated route with OAuth instead of a pasted token. The platform serves the discovery documents, the sign-in and the tokens, so an app needs no new code. Pass the request to `delegationRefusal(req)` in `@starkeep/app-client`, so its 401 says `error="invalid_token"` when the request carried a bearer token, which tells the client to refresh. `delegationRefusal()` with no request still answers a bare challenge.

  `@starkeep/protocol-primitives` adds the OAuth route paths, the `skr_` refresh token prefix, the scope names and the access token lifetime.

## 0.11.0

### Minor Changes

- 380bb3f: Outside clients, such as MCP clients and scripts, can reach one app's data with a delegation token the user creates on the platform's consent page. A manifest route declares `"auth": "delegated"` for such a client, and `verifyDelegation(req)` in `@starkeep/app-client` tells the route whose request it is. Pass the returned token to `signedFetch` (`delegation`) or `proxyToDataServer` (`delegationToken`) so the platform applies the token's mode and revocation to each data call. On the local surface a loopback caller passes with no token.

  The manifest validator refuses `auth: "public"` on a handler or a route, and accepts a `publicPaths` entry only when it is a platform page or one of the handler's `staticAssetPaths`. A manifest that used either must move the route to `"delegated"` or drop it.

- 1460d5c: A record keeps its source file's own dates. `DataRecord` gains `originalCreatedAt` and `originalUpdatedAt`, ISO 8601 strings or null, and `createDataRecord` takes both as optional input. Both stores add the `original_created_at` and `original_updated_at` columns, and an existing SQLite database or DSQL cluster gains them when the data server starts. The records grammar can filter and order on both columns. Only the local folder watcher fills them, from the file's birth time and modification time.

## 0.10.0

### Minor Changes

- a3a8ca5: Add `PROTOCOL_VERSION`, the version of the contract between the platform and an app, with `parseProtocolVersion` and `protocolSatisfies`. A minor bump marks an addition an app can depend on; a major bump marks a breaking change. `protocolMinVersion` in a manifest must now be a `major.minor.patch` version.

## 0.9.0

### Minor Changes

- 8dbd1c4: Register the `example` category and its one type, `example/plaintext` (extension `.skexample`), with a metadata table of `line_count`, `word_count` and `char_count`. The Starkeep example app writes only this type, so trying the example on a real deployment never mixes invented files into a person's library.

## 0.8.0

### Minor Changes

- 39e3d86: `escapeMarkup` escapes `&`, `<`, `>`, `"` and `'` for HTML or XML, as element content or a quoted attribute value. The cloud data server's sign-in pages and the managed login SVG both use it, in place of two private copies.

## 0.7.0

### Minor Changes

- 18b7a5f: Mobile apps sign their requests with an attested key. `device-session/mobile-signature` defines the `X-Starkeep-Key-Id` and `X-Starkeep-Key-Sig` headers and the message a phone signs with its Keystore key, and `withMobileKeySignature` wraps a `fetch` to sign every request to a channel, and `GET /auth/config` reports `cognitoDomain` and `mobileClientId` beside the device client. The session store, `PendingRevocation`, `CognitoClientFor` and the session helpers are generic over the auth config, defaulting to `DeviceAuthConfig`, so a phone can keep its own config shape.

## 0.6.0

### Minor Changes

- fcd80e9: The cloud signs no URL for a shared file that has not reached S3. `RecordAvailability` gains `awaiting-upload`, stand-in sizes and variant candidates carry `awaiting_upload: true` in place of a URL, and the single-record reads answer `409 AwaitingUpload`. `VariantCandidate` carries the child's `updatedAt`, which the cloud compares with Drive's bytes watermark. `verify()` reports `filesOwed` and `filesOwedCapped`: the files the peer is still owed, since rows now reach it ahead of their files.

## 0.5.0

### Minor Changes

- Publish the engine changes made since the 0.4 package set (2026-08-02) and the 0.3 set (2026-07-29), which went unpublished: sync in bounded rounds with a delta scan, and the residency fixes; content-addressed shared records keyed on parent, filename and hash; metadata that syncs with its record; the shared query grammar; stand-ins and the reduced storage settings; record deletion, the deleted feed and blob reclamation; rows that travel ahead of their files; and per-user object keys, user-scoped cloud statements and device sign-in. Most of these change the wire format or the stored layout, so every node must run this set together.
