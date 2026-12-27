# @starkeep/app-client

## 0.20.0

### Minor Changes

- 2b9d78a: An app's server can read and change app shared data. `listSharedEntries`, `addSharedEntry`, `putSharedEntry`, `changeSharedEntry` and `deleteSharedEntry` act for the signed-in person, and `listPeople` answers the names of the app's users. A refusal says whether the person is not the author, the entry changed since the read, the entry is missing, the entry would hold more than 16 KiB, or the app runs on a computer, where shared entries do not exist.
- 99d5587: A new version of an app can use its new tables and fields in a browser while another tab still runs the older version. A tab now sends its declared tables with its greeting, and the tab that holds the offline copy adds what it lacks. Both versions have to contain this release. With an older release in the first tab, the second tab gets an error for a new field until the first tab closes or loads the page again.

### Patch Changes

- 5312365: The cloud answers a push with the version that won. A device that changed a row itself and missed a newer edit of the row offers its older version in every sync. The cloud now returns the newer record, label or app row with the answer, in the scope of the caller, and the device stores it and fetches its file. Before, the older version stayed on the device until a `verify()`. The cloud adds versions until the rows of the answer take 4,000,000 bytes, and `hasMore` asks for another round.

  `SyncExchangeRequest` has the new optional field `takesWinningVersions`. The sync engine sets it, and the cloud adds versions only to the answer of such a request. An older device or phone gets the same answers as before, and receives a missed edit after its update.

  A missed edit also arrives beside newer rows. When a version finds no place in an answer, `responderWatermarks` stops below its row, and the engine sends the rows from there on once more. The engine starts no push below the reported watermark, so own new rows go out and each sync ends, also when answers have no room or get lost. A `verify()` brings an edit when two answers in a row had no room for the first missing version, when an answer got lost beside a newer row, or when the cloud stored the older version before the edit. A sync that throws no longer affects a later `exchange()`.

  Rows that the cloud does not keep no longer stop a device's new rows. After three syncs in vain, only those rows wait, and they go out again together with a newer row of their writer. Before, every row of the writer stayed on the device until a `verify()` or a restart. `SyncResult.refusedAuthors` names the writers of the waiting rows, now also beside a file that does not download.

  `DatabaseAdapter` has the new method `getLabels`, which reads many labels by key. `ScanCapableApplier` has the new method `readRows`, optional for an applier, which returns each stored row of a push together with the pushed one. Its argument `room` answers how many bytes the caller still takes, and the store reads no more rows at once than fit there. Without `readRows`, the answer holds no app row beyond the scan. `buildStoredRowsRead` takes the table with the types of its columns instead of the names of its key columns, runs on Postgres only, and takes the columns to read as an optional argument. Another one asks for the size of each row as JSON, under `ROW_BYTES`. `ExchangeResult` no longer has the field `shippedHighWater`, which nothing reads.

- Updated dependencies [2b9d78a]
- Updated dependencies [c3344db]
- Updated dependencies [e3d88ac]
- Updated dependencies [5312365]
- Updated dependencies [3512d9e]
- Updated dependencies [736935f]
- Updated dependencies [a0b258e]
  - @starkeep/protocol-primitives@0.19.0
  - @starkeep/common-data-api@0.14.0
  - @starkeep/storage-adapter@0.15.0
  - @starkeep/storage-sqlite@0.14.0
  - @starkeep/sync-engine@0.18.0

## 0.19.0

### Minor Changes

- 35d5bc5: A job's `attention` can be `no-app-access`: the job stopped because a cloud operator took the app away from the user's account. An app that lists every value of `JobAttention` must handle the new one. The cloud answers an app's data request for such an account with 403 and the code `APP_NOT_ALLOWED`.
- 4ff32a3: An app can ask a data server for every change since a value that the server gave it: `POST /data/records/changes` answers changed records, the ids of deleted ones and the next value. The answer includes changes that a slow device sends late, which `updated_after` skips. The cloud, a computer and a browser's offline copy answer the same question. A class that implements `DatabaseAdapter` must add `queryChanges`.

### Patch Changes

- a8afc80: End a sync that sends the same rows again and again. When the cloud answers without an error and never reports those rows as held, a sync sends them twice and goes on with everything else. It sends them again after 30 seconds if it still runs then, and otherwise in the next sync. A sync with nothing else to move ends with `complete: false` and `stalled: true`, and `ExchangeResult.refusedAuthors` of its last round names the writers of the rows. Before, one sync could send the same rows 10,000 times beside a file that never downloads.

  The local data server names the state as the channel's `lastError` in `/sync/status` and keeps its usual sync interval.

  `SyncResult.repairError` now also names a refused repair when rows wait or a file does not move, and a browser copy then counts its changes as unsent.

- 30919ab: A repair that `verify()` arms stays small. It moves the rows of the damaged spans and at most one more page, in both directions. Before, one lost row made the device send or fetch almost every later row again. `SyncStateStore` keeps its methods, and a stored repair may now hold three more fields, `end`, `offered` and `refusals`. An older version ignores them.

  A repair that the cloud does not take no longer stops the later uploads. When a push that holds a repair fails, the same round runs again without the repair, and the new rows go out. The next sync tries the repair again. A repair that the cloud refuses in three syncs in a row ends. A busy cloud (429, 503) and a push without an answer from the cloud itself never count. Before, one row that the cloud never takes, such as a label with a zero byte, stopped every later upload after a check.

  The HTTP transport throws the new `SyncRefusedError` when the cloud itself answers with an error. The new field `SyncResult.repairError` says why a sync left a repair behind. A host that waits for changes has to schedule another sync then.

  The new engine option `repairAuthor` names the one author whose rows a repair sends back to the cloud. The browser copy of `@starkeep/app-client` sets the option, because the cloud refuses a browser's push that holds another device's rows.

  A restart no longer asks the cloud about the files of a repair again. A repair by single calls of `exchange()` brings the files back too.

- 2b89dfb: A browser's offline copy no longer keeps changes from the cloud after a page reload. When the copy had stored a row with a time ahead of the browser's clock, such as a change from a computer whose clock runs ahead, the changes after the next page load carried earlier times than changes that the cloud already had, and never reached the cloud.
- 17f0317: The code comments and the app-client README use Photos and a table of tasks as their examples. No behaviour changes.
- Updated dependencies [35d5bc5]
- Updated dependencies [35d5bc5]
- Updated dependencies [e462e1e]
- Updated dependencies [5e2c8db]
- Updated dependencies [e0b2e65]
- Updated dependencies [4ff32a3]
- Updated dependencies [12da6be]
- Updated dependencies [a8afc80]
- Updated dependencies [967976e]
- Updated dependencies [30919ab]
- Updated dependencies [25d604d]
- Updated dependencies [f06598e]
- Updated dependencies [9091512]
- Updated dependencies [e1ee939]
- Updated dependencies [392d787]
- Updated dependencies [f7ef29a]
- Updated dependencies [974d6ca]
- Updated dependencies [17f0317]
- Updated dependencies [ed3d8e2]
- Updated dependencies [c6fb85c]
- Updated dependencies [9ff4a1b]
- Updated dependencies [2a8a1dc]
- Updated dependencies [95fe1f0]
- Updated dependencies [d2703ca]
  - @starkeep/protocol-primitives@0.18.0
  - @starkeep/storage-adapter@0.14.0
  - @starkeep/common-data-api@0.13.0
  - @starkeep/storage-sqlite@0.13.0
  - @starkeep/sync-engine@0.17.0

## 0.18.0

### Minor Changes

- e3ddae4: Bring change notices to a browser's offline copy. protocol-primitives gains `NoticeConnection`, which connects, renews and reconnects for a computer, a browser copy or a phone, and `BytesDrainScheduler`, which paces the syncs that a burst of file notices starts. `NoticeConnection` takes no settings reader when the ticket route alone tells whether the cloud offers notices. An offline copy's leader worker now asks the ticket route through the browser branch, holds the notice connection while a tab of the app is visible, and runs a round on each notice. The one-minute rounds then run only while the last round did not complete or a change of the copy waits. The ticket route's answer names its issue time (`iat`), and `NoticeConnection` times each renewal from the ticket's own life, so a device whose clock is wrong renews as often as any other. A cloud that answers the ticket route with 404 or 403 keeps the copy on its one-minute rounds. An app that sets a content security policy on the response that serves the copy's worker must allow `connect-src wss://<endpoint>` for the notice endpoint.

### Patch Changes

- Updated dependencies [e3ddae4]
- Updated dependencies [7aceb38]
- Updated dependencies [c0fefcb]
  - @starkeep/protocol-primitives@0.17.0
  - @starkeep/common-data-api@0.12.1
  - @starkeep/storage-adapter@0.13.1
  - @starkeep/storage-sqlite@0.12.1
  - @starkeep/sync-engine@0.16.1

## 0.17.0

### Minor Changes

- The offline copy syncs with sync version 2. An offline-ready app built with this version syncs only with a cloud that runs the common data layout, and shows "Update required" against an older cloud. Against a cloud on that layout, an app built with an earlier version shows "Update required" until it updates. Offline changes stay in the browser and sync after the update. An app without an offline copy is not affected.

### Patch Changes

- ebd4dd9: `@starkeep/shared-space-api` is renamed to `@starkeep/common-data-api`, and continues its version line. Its exports are renamed without aliases: `createSharedSpaceApi` is now `createCommonDataApi`, `SharedSpaceApi` is `CommonDataApi`, `SharedSpaceApiOptions` is `CommonDataApiOptions`, `SharedQueryPlan` is `CommonDataQueryPlan`, `answerSharedRecordRoute` is `answerCommonRecordRoute`, and `SharedRecordRouteContext`, `SharedRecordAnswer`, `SharedRecordFiles`, `SharedRecordRequest` and `SharedRecordStore` are `CommonRecordRouteContext`, `CommonRecordAnswer`, `CommonRecordFiles`, `CommonRecordRequest` and `CommonRecordStore`. Its re-exports from `@starkeep/storage-adapter` take that package's new names: `commonDataQuerySchema`, `commonDataQueryTableName`, `commonDataQueryDiscriminant`, `commonDataQueryExcludesSoftDeleted` and `CommonDataQueryTarget`. The other packages depend on, or mention, the new package name.
- a9548fa: `@starkeep/app-client`: the offline copy's worker calls its common-record routes `commonRecords` instead of `shared`. The browser node is internal, so the package's public API does not change. `@starkeep/admin-manifest`: comments say "the common plane".
- 613acfe: Migration `0002_common_data` moves every SQLite store to the common data layout: common data under `common_data_` tables, the platform's own tables under `platform_`, and files under `common-data/`. A program that opens an existing store passes `migrate.objects`. `libraryKeyColumns` covers the upload queue. A store that a run creates takes no copy before its breaking migrations.
- Updated dependencies [ebd4dd9]
- Updated dependencies [d584494]
- Updated dependencies [d8d06fe]
- Updated dependencies [1df3c60]
- Updated dependencies [11aa210]
- Updated dependencies [613acfe]
- Updated dependencies [84204f1]
- Updated dependencies [efc32a7]
- Updated dependencies [803d9f1]
- Updated dependencies [b144161]
- Updated dependencies [98e777e]
  - @starkeep/common-data-api@0.12.0
  - @starkeep/storage-sqlite@0.12.0
  - @starkeep/sync-engine@0.16.0
  - @starkeep/protocol-primitives@0.16.0
  - @starkeep/storage-adapter@0.13.0

## 0.16.0

### Minor Changes

- 78f3051: A browser's offline copy of a cloud app can register a signing key and sync through the exchange. `registerBrowserKey` forwards a browser's public key under the app's signature and the member's token, and the session routes serve it at `POST /api/session/browser-key`. `BROWSER_KEYS_ROUTE`, `BROWSER_KEY_ID_HEADER`, `SYNC_CHANNEL_HEADER` and `BROWSER_KEY_IDLE_LIFETIME_MS` name the route, the headers and the key's idle lifetime.
- c87ab8f: `@starkeep/app-client/browser` exports `openOfflineData`, an app page's data client that answers the data proxy's row routes (`app-data/db/<table>`) from the signed-in member's offline copy and sends every other route to the data proxy. Once the copy knows the app's installed grants and label keys, the client also answers the shared-record routes from the copy: `GET data/records`, `data/records/:id`, `data/records/:id/metadata/:typeId` and `data/labels`, and `POST data/records/:id/metadata`, `DELETE data/records/:id` and `POST data/labels`, `data/labels/values` and `data/labels/retract`. File routes stay online. The copy lives in the origin-private file system through the SQLite WebAssembly build, in a worker that `@starkeep/app-client/browser/worker` provides, and syncs the app's rows and Drive's shared records with a browser key. `@sqlite.org/sqlite-wasm` is an optional peer dependency. The copy checks each shared-record write against the installed grants and label keys before it queues the write, keeps the last ones it learned, and sends the shared-record routes to the data proxy until it learns them. The client's `status` reads `offline-ready`, `online-only` (no copy in this browser), `storage-unavailable` (the browser refused offline storage, as some private windows do), `signed-out` (the cloud no longer knows the member's session) or `refused` (the cloud refused the copy's waiting changes, which a new sign-in does not fix), in every tab of the app. The session probe (`GET /api/session`) now answers the member's id as `userId`, and with `?include=access` it also answers the app's installed `grants` (`{ typeId, access }` rows) and `labelKeys`, which the copy reads. The client takes the app's `manifest` and refuses one that does not set `infraRequirements.offline.replica`, before it touches any storage. It remembers the last member the session probe named, so a page loaded with no network opens that member's copy, and a page whose member signed out reports `signed-out` while the copy stays. `signOut()` answers within 30 seconds, and signs out of the remembered member's copy even when no tab holds it open.
- 8c0a2a7: An offline-ready app's pages now load with no network. `@starkeep/app-client/web` exports `writeShellWorker`, a build step that writes `shell-worker.js` into the app's assets directory: a service worker that keeps the app's shell, its `_immutable/` and `_static/` files and its other static files (25 MB at most), answers the app's client routes with the kept shell, and leaves data calls, the session routes and the sign-in page to the network. The app declares `/shell-worker.js` in its handler's `publicPaths` and `staticAssetPaths`. `@starkeep/app-client/browser` exports `registerShellWorker({ basePath })`, which registers the worker only in a browser that offers offline storage. A new build reaches the member on the second online visit. When the cloud operator moves the app to another address, the worker notices on the member's next online visit to the old address, moves the changes waiting there to the cloud, deletes the old copy and lands on the same page at the new address; with no network the old address keeps working. A member whose session on the old address ended is asked to sign in there, and the changes then move.
- f52f4c1: The offline copy reports the status `update-required` when the cloud runs another sync version than the app. The copy keeps its waiting changes, and a reload of the app's matching version sends them. Show "Update required" with a "Reload" button for this status.
- 41193ed: On an app's own address, which the platform edge marks with `x-starkeep-host-mode: own`, the session routes, `mintIdToken`, `requireSession` and `createOriginGate` read and write `__Host-sk_session` and `__Host-sk_token` at `Path=/`. The browser refuses a `__Host-` cookie that another app's page sets for the parent domain, so a planted cookie cannot sign the member in as anyone else. Apps on the shared address keep `sk_session` and `sk_token` at `/apps/<appId>`.

### Patch Changes

- Updated dependencies [1f7a25f]
- Updated dependencies [78f3051]
- Updated dependencies [527ce1f]
- Updated dependencies [e39dfd9]
- Updated dependencies [442b10a]
- Updated dependencies [1e7d960]
- Updated dependencies [e389a41]
- Updated dependencies [3cb44e2]
- Updated dependencies [f44f1cd]
- Updated dependencies [c87ab8f]
- Updated dependencies [923357e]
- Updated dependencies [8bb9a94]
  - @starkeep/protocol-primitives@0.15.0
  - @starkeep/storage-sqlite@0.11.0
  - @starkeep/storage-adapter@0.12.0
  - @starkeep/shared-space-api@0.11.0
  - @starkeep/sync-engine@0.15.0

## 0.15.1

### Patch Changes

- 3b4c49a: The static responder names the content types of `.htm`, `.md`, `.rss`, `.atom`, `.pdf`, `.mp4`, `.webm`, `.vtt` and `.mp3` files.

## 0.15.0

### Minor Changes

- 84b9b1e: The credential vault. `listSecrets`, `putSecret` and `deleteSecret` store a user's secrets for the app's third-party services, with the user's token, through the app's server. A run of one of the app's scheduled jobs reads its user's secret with `readSecret` and writes a rotated value with `putSecret`, with the run's token. The browser never reads a secret back. On the local surface every call answers `cloudRequired: true`.
- 1a883ca: Scheduled jobs. A manifest may declare `infraRequirements.jobs`, up to eight jobs of `{ name, handler, mode, defaultTime, description }`, which the platform runs in the cloud once per user who turns each one on. An app with jobs needs `protocolMinVersion` `1.1.0`, compute and the `cloud` target, and `PROTOCOL_VERSION` is now `1.1.0`. `@starkeep/app-client` adds `verifyJob` and `jobRefusal` for the job route at `/_starkeep/jobs/<name>`, and `listJobs`, `runJobNow` and `jobConsentUrl` for the app's server. `verifyDelegation` now refuses any token that is not on the `app` channel, so a job's token never opens a route meant for outside clients. `verifyDelegationToken` returns the token's `channel` and, for a job token, its `job`. `@starkeep/protocol-primitives` adds the `job` delegation channel, the `sk_job` and `sk_run` claims, and the job routes and constants.

## 0.14.0

### Minor Changes

- c99933b: An app can now link to the platform's consent pages for outside clients. In the cloud, `getRuntimeConfig()` and `createRuntimeConfigHandler()` add `connectUrl`, the page where a user creates a token for the app, and `connectionsUrl`, the page where a user lists and revokes outside clients. Both name the gateway's execute-api address, where the pages answer. `apiGatewayUrl` names the browser-facing base, which on a deployment with CloudFront is the CloudFront address, where the pages answer 404. An app should therefore not build these links from it. Locally both fields are undefined.

## 0.13.0

### Minor Changes

- 4838b92: MCP clients such as claude.ai, ChatGPT and Claude Code can now connect to an app's delegated route with OAuth instead of a pasted token. The platform serves the discovery documents, the sign-in and the tokens, so an app needs no new code. Pass the request to `delegationRefusal(req)` in `@starkeep/app-client`, so its 401 says `error="invalid_token"` when the request carried a bearer token, which tells the client to refresh. `delegationRefusal()` with no request still answers a bare challenge.

  `@starkeep/protocol-primitives` adds the OAuth route paths, the `skr_` refresh token prefix, the scope names and the access token lifetime.

## 0.12.0

### Minor Changes

- 1460d5c: `contentDisposition(name, { inline })` builds a `Content-Disposition` header that names a file, with an ASCII `filename` fallback and an RFC 8187 `filename*`. Import it from `@starkeep/app-client` or from the dependency-free `@starkeep/app-client/content-disposition` subpath.
- 380bb3f: Outside clients, such as MCP clients and scripts, can reach one app's data with a delegation token the user creates on the platform's consent page. A manifest route declares `"auth": "delegated"` for such a client, and `verifyDelegation(req)` in `@starkeep/app-client` tells the route whose request it is. Pass the returned token to `signedFetch` (`delegation`) or `proxyToDataServer` (`delegationToken`) so the platform applies the token's mode and revocation to each data call. On the local surface a loopback caller passes with no token.

  The manifest validator refuses `auth: "public"` on a handler or a route, and accepts a `publicPaths` entry only when it is a platform page or one of the handler's `staticAssetPaths`. A manifest that used either must move the route to `"delegated"` or drop it.

- b1dc276: Add `@starkeep/app-client/local`. `serveLocal({ app, static })` runs an app's local server: it reads the port admin-web passes on `--port`, binds 127.0.0.1, serves static files ahead of the app, and refuses a request with a non-loopback `Host` or from a page on another site before any route runs. An app that builds its own server mounts `localSurfaceGuard()` from `@starkeep/app-client/hono` first instead. Both replace the checks each app's local server used to write by hand.
- 82c483f: Add `@starkeep/app-client/snapshot`. `createSnapshotSql({ appId, tables })` loads an app's own rows through the row API into an in-memory SQLite in the app's server, caches the copy per user, and runs any read-only SQL the app writes against it. Each query takes `maxAge`, the copy's time-to-live, and `freshAfter`, a floor a Refresh action sets to reload an older copy on whichever instance answers. Each result returns `loadedAt` for an "as of" label. The built output now keeps the `node:` prefix on builtin imports, because `node:sqlite` resolves only with the prefix.

## 0.11.0

### Minor Changes

- 26ed6d3: In the cloud, CloudFront now serves each web app's `/_immutable/*` and `/_static/*` files from S3, so no request for them reaches the app's Lambda. The change is breaking for cloud deployments and for web apps.
  - A compute handler takes a new `bundleAssetsDir` field: the directory inside `dist.zip` that holds the build output. The installer copies the files under `<bundleAssetsDir>/_immutable/` and `<bundleAssetsDir>/_static/` that `staticAssetPaths` declares into the bootstrap stack's new app assets bucket.
  - `validateManifest` refuses a handler that declares `staticAssetPaths` without a `bundleAssetsDir`, so the installer can copy the S3-served files and check the size of every file the Lambda serves. Add the field and reinstall the app.
  - The installer refuses a bundle whose Lambda would serve a static file over 4 MB, which a Lambda response cannot carry, and names the file.
  - `@starkeep/app-client/web` exports `IMMUTABLE_CACHE_CONTROL` and `REVALIDATE_CACHE_CONTROL`, the headers both surfaces send for the two prefixes.

- fbb478b: `createSignInPage` in `@starkeep/app-client/auth` builds a default `/sign-in` page: one button that starts the platform's managed sign-in, and in the cloud a script that first restores a live session. The page is opt-in. An app mounts it at `/sign-in`, or keeps its own page there.
- 2b57447: The local surface and the cloud adapter now serve static files through one responder.
  - `serveStatic` in `@starkeep/app-client/hono` mounts the responder as Hono middleware, so an app's local server no longer needs a hand-written file server. It takes the static options `createWebAppHandler` takes and answers with the same content types, cache headers and client-route shell.
  - Every static response carries an `ETag`, and a matching `If-None-Match` gets a 304, so revalidating an un-hashed file no longer re-downloads it.
  - `.wasm` files are served as `application/wasm`, which `WebAssembly.instantiateStreaming()` requires.
  - `toResult()` base64-encodes any response that carries a `Content-Encoding`, so a pre-compressed `text/javascript` body is no longer corrupted.

## 0.10.2

### Patch Changes

- 45d64d3: `createDataProxyHandler` refuses a request whose `Sec-Fetch-Site` is `cross-site` or `same-site` with 403, before any session check or credential load. A `GET` or `HEAD` navigation from another site still passes, because following a link writes nothing. On the local surface a page on another site could otherwise send the proxy a blind `no-cors` POST and have it signed. A request without the header, from a server, a script or a phone, passes as before.

## 0.10.1

### Patch Changes

- d13e7ee: The session routes' cross-origin check also accepts the host the browser is on, as the distribution's `x-starkeep-viewer-host` header names it. Session refresh and sign-out now work on a custom domain as well as on the `cloudfront.net` name.

## 0.10.0

### Minor Changes

- 18b7a5f: Cloud app sign-in moves to Cognito's managed login page, so app code never sees a password. The platform's `/auth/start`, `/auth/callback` and `/auth/sign-out` routes set each app's `sk_session` and `sk_token` cookies at that app's path. The `@starkeep/app-client/session-cookies` subpath exports `signInAddress`, `signOutAddress` and the cookie names, with no dependencies.

  Breaking: `initiateAuth`, `respondNewPassword` and `InitiateResult` are gone from `@starkeep/app-client/auth`, and the session routes no longer accept a password. A cloud app's server mints its user token from the session cookie with `mintIdToken`, which now uses the cloud-apps client.

## 0.9.1

### Patch Changes

- Comment-only changes since 0.9.0.
