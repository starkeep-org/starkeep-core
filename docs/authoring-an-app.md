# Writing your own Starkeep app

This is a how-to guide for building an installable Starkeep app. It walks through
the parts an app is made of — what each one is for, and which are required vs.
optional. The worked example is the **example app** in
[`example-app`](../example-app), a small app that performs every
app-facing data operation and shows each request on its page. Copy that folder to
start an app. The **Photos** app in the sibling
[`starkeep-apps/`](../../starkeep-apps) repo is the full-size reference: a real
browser UI, image processing and a phone app. File references below that name no
folder point at `starkeep-apps/photos/`.

For the system this app plugs into — the data servers, how data is classified,
and how it syncs — read [`system-design.md`](system-design.md) first. For the
trust boundaries, see [`data-roles-and-permissions.md`](data-roles-and-permissions.md).

## What an app is

An app is **any directory that contains a `starkeep.manifest.json` and
depends on the published `@starkeep/*` packages.** `starkeep install` installs
it from its folder (see "Installing it"). There is no privileged build wiring against
`starkeep-core` — first-party apps like Photos install through the exact same
path a third-party app would.

Apps are **thin clients**. The SDK, type registry, database, and object storage
all live in the data-server process (local or cloud). Your app talks to a data
server over HTTP and is otherwise a pure presentation/logic layer. You generally don't
embed storage or run access control yourself — you make authenticated requests
and the data server enforces the rules.

## The two halves, and the platform's answer for each

A Starkeep app's browser half is a **static bundle**. A Starkeep app's server
half is a **declared set of request handlers**. The platform owns the seam
between the two and owns nothing else about either.

Each half is still the app's own choice, and the platform states a default for
each so an author makes one fewer decision and a reviewer reads one shape:

- **The browser half builds with [Vite](https://vitejs.dev).** `vite build`
  writes an `index.html` shell plus content-hashed assets. The shell is a file
  the platform serves from disk on both surfaces, not a response the app
  renders.
- **The server half is a [Hono](https://hono.dev) app.** Hono routes web
  `Request`s and returns web `Response`s, which is the only shape the platform
  consumes.

The contract between the halves is one function of `Request -> Response`. Hono
spells that function `app.fetch`. Two adapters consume it, and neither asks the
app to know which surface it runs on:

- **Cloud** — `createWebAppHandler` from `@starkeep/app-client/web`, given
  `app.fetch` through `honoUpstream` from `@starkeep/app-client/hono`. See §7.
- **Local** — `@hono/node-server`'s `serve({ fetch: app.fetch, port })`, started
  by Starkeep from the manifest's `localRun`. See §2. Mount `serveStatic` from
  `@starkeep/app-client/hono` ahead of your routes, and the local server answers
  your build output with the same responder the cloud adapter uses. See §7.

Four rules govern what a browser reaches, and the manifest states each one:

- **`publicPaths` enumerates paths and never wildcards them.** Each entry
  removes the gateway's authorizer from one path. An entry covering the
  catch-all removes the authorizer from the whole app, so the schema refuses
  such an entry outright.
- **`staticAssetPaths` is a subset of `publicPaths`, and every entry names a
  literal path or a file-backed prefix.** The static branch answers before the
  app's own gate runs, which makes each entry an enforcement bypass by
  construction. The schema enforces the subset relation.
- **`/_immutable/*` and `/_static/*` are the reserved prefixes for build
  output.** `/_immutable/` holds content-hashed files and is the only prefix
  cached forever. `/_static/` holds files with stable names, which every
  request revalidates. In the cloud, CloudFront serves both prefixes from S3,
  so no request for them reaches your Lambda. A handler with
  `staticAssetPaths` names its build-output directory in `bundleAssetsDir`. The
  installer copies the two prefixes from it, and measures every other file the
  Lambda serves against the Lambda's response limit.
- **App routes are written app-relative.** `honoUpstream` strips the
  `/apps/<appId>` mount before Hono routes the request, so one route table
  matches on both surfaces. Call `appBasePath()` for the two cases where a
  browser resolves a URL itself: an absolute redirect, and a link printed into
  HTML.

### The example app

[`example-app`](../example-app) is the shape to copy. It is
one folder holding one app: one manifest at the root, one pnpm workspace, and a
package per flavor. Its `web` package serves both web surfaces from one Hono
app, `src/server/app.ts`. The local surface starts `src/server/local.ts` and the
cloud surface runs `src/server/cloud.ts`. The browser half, under `src/browser/`,
calls every data-plane route through the signing proxy, and its page shows each
request with its status. The manifest declares a second compute handler, `api`,
for one JWT-gated route, `POST /api/echo` (`src/server/echo.ts`). The page
calls it with a Bearer token from `GET /api/session/token` in the cloud, and
same-origin with no token locally. The example reads and writes only `example/plaintext`,
a type that exists for it alone, so trying it on a real deployment never mixes
invented files into anyone's library.

The example is its own workspace with its own lockfile, so a copy installs
anywhere. Its `README.md` lists what to rename. Two CI jobs keep it honest: one
runs its end-to-end suite against core's current platform, and one copies the
folder out of the repository and installs, typechecks, builds and bundles it.

### Probe, the platform's fixture

`test-apps/probe` in this repository is the smallest app that touches every
surface the platform offers: a served shell, a sign-in flow, a signing proxy, a
common-record write path, a declared label vocabulary, an app-private table and
a JWT-gated compute route. Read `src/app.ts` for the server half, `src/serve.ts`
for the local surface and `src/static-handler.ts` for the cloud one.

Probe is a fixture the platform tests itself against rather than a template to
copy. The tier-2 and tier-3 suites install Probe, drive it and assert the
result, so a change that breaks the pattern breaks those suites first. Being a
fixture also makes Probe austere on purpose: Probe writes its shell as a string
and ships no browser bundle at all, because a fixture carrying a build step
would test the build step. Copy the example app rather than Probe.

## The pieces, at a glance

| Part                                   | Required?             | What it's for                                                                                                                                    |
| -------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `starkeep.manifest.json`               | **Required**          | Declares identity, install targets, and the file/table access the app needs.                                                                     |
| `@starkeep/app-client`                 | **Required**          | Static file serving on both surfaces, request signing, the signing proxy, sign-in and the runtime-config handler.                                |
| `@starkeep/admin-manifest`             | Optional              | The manifest schema + `validateManifest()` — useful in tests to catch manifest errors before install.                                            |
| Runtime-config route                   | If the app uses data  | Tells the browser whether this build is paired with a cloud data server or the local one.                                                        |
| Signing proxy route                    | If the app uses data  | Server-side proxy that signs browser requests with the app's HMAC credential. Serves both surfaces, and carries the end-user decision (§4, §10). |
| A data client                          | If the app uses data  | The code that actually calls `/data/records`, `/files/presign`, etc.                                                                             |
| `appSpecificSyncable` tables/files     | Optional              | App-private rows and blobs that sync alongside common records.                                                                                   |
| `compute` handlers + a `bundle` script | Optional (cloud only) | Lambda handlers and the deployment-zip builder for a cloud install.                                                                              |
| `jobs`                                 | Optional (cloud only) | Work the platform runs for each user who turns it on, on a schedule or on request (§7c).                                                         |
| The credential vault                   | Optional (cloud only) | Each user's secrets for your app's third-party services, read only by your jobs (§7d).                                                           |
| Sign-in page + session routes          | Required in cloud     | A `/sign-in` page (`createSignInPage`, or your own) and the `/api/session` routes, so a person can sign in to the cloud surface (§8).            |
| Server-side end-user check             | **Required in cloud** | Nothing upstream of your app checks who the end user is. See §10.                                                                                |

"If the app uses data" means the app reads or writes Starkeep data: common
records, files, labels or its own app-specific tables. An app that keeps no
data with Starkeep needs none of those rows, and nothing checks for them.

### The smallest app

An existing web app can install on both surfaces before it touches Starkeep
data. The smallest app has these parts:

- **A manifest** with `localRun`, and for the cloud a `compute` block with one
  `static` handler (§2, §7).
- **A Hono server half** that mounts `serveStatic` ahead of its routes for the
  local surface (§7).
- **For the cloud,** a bundle whose entry calls `createWebAppHandler`, a
  `/sign-in` page from `createSignInPage`, and the routes from
  `createSessionRoutes` (§7, §8). Every cloud app page requires sign-in, because
  a cloud app serves the members of one deployment.

Add the data pieces when the app first needs them. An app that keeps state in
the browser's `localStorage` is the common case: that state stays on one
browser, and a new origin loses it. Moving the state into an app-specific
syncable table (§6) syncs it between devices and keeps it through a change of
origin. That move needs the runtime-config route, the signing proxy and a data
client.

---

## 1. Install the SDK packages

```bash
pnpm add @starkeep/app-client       # required at runtime
pnpm add -D @starkeep/admin-manifest # optional — manifest validation in tests
```

`@starkeep/app-client` is the only `@starkeep/*` package the app needs at
runtime. Declare the Starkeep platform packages, the ones published from
`starkeep-core`, by published version range. Never point them at a path into a
core checkout, through `workspace:*`, `link:` or `file:`: a copy of your app
then fails to install anywhere that checkout is absent. See
`example-app/web/package.json`. Your app's own packages are a different
case. The example's flavors depend on `@example-app/common` as `workspace:*`,
which is fine because the dependency never leaves the app's own folder. (To
iterate on core and an app together, use `pnpm link` / `overrides`; that's a
dev-only ergonomics workflow.)

## 2. Write `starkeep.manifest.json`

This is the heart of the app and the only required file. It's the contract the
admin installer reads to validate the app, prompt the user for grants, and
provision per-app credentials. See `photos/starkeep.manifest.json` for the worked
example and `@starkeep/admin-manifest`'s `appManifestSchema` for the full schema.

**Required fields**

- `id` — stable app id (e.g. `"photos"`). Must match the app id you pass to the
  proxy handler and use in your data-client paths.
- `name`, `version` — display name and semver.
- `tier` — `"official" | "verified" | "community"`.

**Common fields**

- `targets` — `["local"]`, `["cloud"]`, or both. Defaults to `["local"]`. The
  admin Dashboard derives its Local/Cloud lists from this.
- `infraRequirements.fileAccess[]` — the **common-data file types** the app operates
  on. Each entry lists exact `<category>/<format>` type ids (e.g. `image/jpeg`),
  an `access` of `"read"` or `"readwrite"`, an optional `metadataWrite` flag (to
  write into the common-data metadata table for those types), and a `rationale` shown
  to the user at install. Photos enumerates the raster image types and sets
  `metadataWrite: true` because it writes EXIF/dimensions.
- `infraRequirements.labelKeys[]` — the **cross-app labels** this app publishes.
  Each entry is a `key` (lowercase identifier, ≤64 chars) and a `description`
  shown to anyone browsing what your app declares. Max 64 keys per app. Any key
  not declared here is rejected at write time. See §9.
- `localRun` — how `starkeep start` and Admin start the app's server process
  (`command`, `args`, optional `portFlag`). Without it, neither can start the
  app. With `portFlag`, Starkeep appends the app's port. Each installed
  app keeps one port, and so one browser origin, so the app's `localStorage`
  and IndexedDB survive restarts. The app gets a new port, and with it empty
  browser storage, only when it is reinstalled or when the operator moves it
  off a port that another program holds.
  Name the command that serves the built app, never a development server: an
  operator starting the app is running the product, and a
  compile-on-demand server there costs seconds on every navigation and ships a
  development build of React.
- `installDependencies` and `bundle` (optional) — the commands the installer
  runs in the app's folder: the dependency install at install time, and the
  cloud bundle build (§7). Each is `{ command, args, cwd }`, with `cwd`
  relative to the manifest and inside the app's folder. Omit them to let the
  installer infer the commands from your lockfile. A command must match the
  approved list in "Installing it", or the installer does not run it.

**Optional fields** — `description`, `protocolMinVersion`,
`requiredPermissions` / `optionalPermissions`, `homepage`, `author`,
`license`, plus the `appSpecificSyncable` and `compute` blocks covered in
§6–§7, and `libraryViews`, which lets one member view another member's
library (§7g).

Validation rejects any key the schema does not declare, at every level of the
manifest, and suggests the declared key when the spelling is close. A
misspelled optional field would otherwise read as a field left out.

`protocolMinVersion` names the lowest platform protocol version the app
needs, and defaults to `"1.0.0"`. The platform's version is `PROTOCOL_VERSION`
in `@starkeep/protocol-primitives`, and both data servers report it on
`GET /health`. The minor version rises when the platform adds something an app
can depend on, such as a file type, a route or a manifest field. The major
version rises when a change breaks apps written for an earlier version. Set
the field to the version that added the newest feature your app uses. Both
installers refuse an app whose requirement the platform does not meet, and
name both versions. A local data server keeps the code it started with, so
after a `git pull` it can report an older version until it restarts.

> Two grants are reserved and rejected by the validator for normal apps:
> `infraRequirements.fileAccessAll` (all file types — Drive / User-Data-Owner
> only) and `brokerPower` (cloud-data-server only). Installable apps enumerate
> types in `fileAccess`.

Validate it in a test with `validateManifest()` from `@starkeep/admin-manifest`
to catch errors before install.

## 3. Serve runtime config to the browser

A build doesn't know at compile time whether it's talking to the local or cloud
data server — it's decided at request time from env. Expose a runtime-config
route so the client can branch:

```ts
// src/server-app.ts
import { createRuntimeConfigHandler } from "@starkeep/app-client";
const runtimeConfig = createRuntimeConfigHandler();
app.get("/starkeep-runtime-config", () => runtimeConfig());
```

The handler reads the environment on every call, so a Node server gives the
per-request behavior by construction and needs no build-time opt-out.

`getRuntimeConfig()` reads the `STARKEEP_*` env block (API Gateway URL, Cognito
pool ids, S3 bucket/region). A local-only build sees these undefined and falls
back to the same-origin local proxy; a cloud build populates them from the env
its compute handler declares (§7).

In the cloud, the config also carries `connectUrl` and `connectionsUrl`, the
platform's consent pages for outside clients (§7b). The platform sets both from
variables it gives every handler, so your manifest declares nothing for them.
Locally both are undefined. `apiGatewayUrl` is the deployment's browser-facing
base, usually its CloudFront address. The consent pages do not answer there, so
never build their links from it.

## 4. Proxy + sign requests to the data server

The browser must never hold the app's HMAC secret. Add a server-side proxy route
that signs and forwards:

```ts
// src/routes/local-data.ts
import { createDataProxyHandler, sessionAuth } from "@starkeep/app-client";
export const proxy = createDataProxyHandler({ appId: "photos", endUserAuth: sessionAuth() });

// src/server-app.ts — one mount, every verb.
app.all("/api/local-data/*", (c) => {
  const path = c.req.path.slice("/api/local-data/".length).split("/").filter(Boolean);
  return proxy(c.req.raw, { params: Promise.resolve({ path }) });
});
```

`@starkeep/app-client` loads the HMAC secret from
`$STARKEEP_DATA_DIR/app-creds/<appId>.json` (written at install
time, mode 0600) and adds `X-Starkeep-App-Id` + signature headers. Same-origin,
so no CORS. The data-server URL (default `127.0.0.1:9820`) is resolved
server-side.

**This same mount is your cloud data path.** There is no second route for the
cloud: the package decides server-side whether to forward to the loopback
local-data-server or, under `STARKEEP_APP_CLIENT_MODE=cloud`, to the shared API
Gateway with the secret pulled from SSM. The `local-data` segment in the URL is
historical and describes only where the route originally pointed.

That is why **`endUserAuth` is required, not optional**. This handler holds
your app's HMAC credential and will sign whatever reaches it, and on the cloud
surface nothing upstream is checking who the caller is (§10). Answer it with
one of:

- `sessionAuth()` — refuse callers with no valid session. This is the answer
  for almost every app, and the example app uses it. It checks the platform's
  session cookie (§8), and the proxy returns `401` before the credential is
  loaded at all. Local mode is exempt by default, because on-device data
  belongs to the person at the keyboard and a sign-in gate there would break
  local-first; pass `sessionAuth({ allowAnonymousLocal: false })` to gate both
  surfaces.
- `{ auth: "session", verifySession }` — the same check with a verifier you
  write. `sessionAuth()` returns this form with the platform's verifier filled
  in. Write your own only if your users do not sign in through the platform's
  session.
- `{ auth: "anonymous", justification }` — sign for anyone. Legitimate only
  when everything behind the proxy is genuinely public. The justification
  string is there to be read by a reviewer, so write one you would defend.

**On the local surface, serve the app with `serveLocal`.** The session check
is exempt there, so whoever reaches the server can make it sign. Pages in the
person's own browser reach it, so the server must refuse two kinds of request
before any route runs:

- **A `Host` that is not a loopback name.** A DNS-rebinding page reaches
  `127.0.0.1` under a hostname it controls, and could otherwise read your
  server's answers as its own.
- **A request from a page on another site.** A page on any site can send a
  blind `no-cors` POST to `127.0.0.1` with a loopback `Host`. Its
  `text/plain` body needs no preflight, and the data server parses it as JSON.
  Every port on one loopback address is one site, so `same-site` is another
  site here. A `GET` or `HEAD` navigation still passes, so a link from
  admin-web opens your app.

`serveLocal` from `@starkeep/app-client/local` makes both checks on every
route. It also reads the port Starkeep passes on `--port`, binds `127.0.0.1`
and serves your static files ahead of your routes, as the cloud adapter does.
`serveLocal` reads only `--port`, so set the manifest's `localRun.portFlag` to
`"--port"`. This server is what `localRun` starts:

```ts
// src/server/local.ts — what the manifest's `localRun` starts.
import { serveLocal } from "@starkeep/app-client/local";
import { app } from "./app.js";

serveLocal({
  app,
  static: {
    assetsDir: new URL("../../dist/", import.meta.url),
    staticPaths: ["/", "/_immutable/*"], // the handler's staticAssetPaths
    immutablePaths: ["/_immutable/*"],
    shellPaths: ["/"],
  },
});
```

Probe's `test-apps/probe/src/serve.ts` is a complete local server built this
way. An app that builds its own server mounts `localSurfaceGuard()` from
`@starkeep/app-client/hono` first, ahead of `serveStatic` and every route.
`createDataProxyHandler` checks `Sec-Fetch-Site` for the proxy itself, on both
surfaces, but only the local guard covers your other routes.

## 5. Write a data client

This is where you actually use the platform. Your client resolves the target
(local proxy vs. remote API Gateway + bearer token), then calls the data-server
HTTP API. See `src/lib/data-client.ts` (target resolution + Cognito token
refresh) and `src/lib/data-server-client.ts` (the calls). The key endpoints:

- `POST /files/presign` then S3 `PUT`, then `POST /data/records` — upload large
  file bytes out-of-band, then register the record by content hash (bypasses the
  API Gateway ~7 MB inline-body cap).
- `GET /data/records` — list records, under the query grammar of §9b. **A query
  naming no type is server-scoped to the app's granted types**, so Photos gets
  every image type in one call without hardcoding a filter.
- `GET /data/records/:id/file-url` — a download URL that works for anyone who
  holds it. The URL expires after `expiresIn` seconds: an hour by default and
  six hours at most. The answer's `expiresIn` states the lifetime the URL got,
  and the local data server may round the expiry up by as much as an hour. A
  file opened from its URL runs no script.
- `POST /data/records/:id/metadata` — write into the common-data metadata table
  (requires `metadataWrite` in the manifest).

For the local target these go through the `/api/local-data` proxy from §4; for a
remote target they go to `<apiGatewayUrl>/apps/<appId>/...` with a
`Authorization: Bearer` header.

The example app's `web/src/browser/api.ts` calls every route this guide lists,
one function per route, and is the quickest place to see a request's exact shape.

**A note on type granularity.** A Starkeep type is a two-level
`<category>/<format>` id (e.g. `image/jpeg`) — it resembles a MIME type but is
the platform's own namespace, with extra categories like `archive`. Two
different granularities are in play, and it's easy to confuse them:

- A **record's `type`** is the full `<category>/<format>` id, and read/write
  access is gated against the exact type. So you set `type` from the file
  (`image/jpeg`, `image/png`, …) and your manifest's `fileAccess.types` lists
  those same full ids. A bare category like `"image"` is **not** a valid record
  type or grant key and won't match anything.
- **Category-namespaced resources** — object-storage keys
  (`common-data/<category>/…`) — authorize at the _category_ level. This is why
  `data-server-client.ts` passes the bare `"image"` as the object-key prefix
  while still creating the record with the full `image/jpeg` type. The bare
  value there is the **category**, not a record type.

  The category is a **ceiling**, not a gate. It says what an app could possibly
  reach; the per-type grant says what it may actually read.

- **Per-category metadata now authorizes per type**, not per category.
  `GET /data/records/:id/metadata/:category` resolves the record and checks your
  grant against the record's own type; the category in the path decides nothing
  and is kept only because callers send it. Send the bare category, such as
  `image`, never a full type id: API Gateway decodes `%2F` into a real slash, so
  an encoded `image/jpeg` reaches the data server as two segments and matches no
  route. Declaring `image/jpeg` and `image/png` no longer reaches an `image/svg`
  record's metadata. If a type matters to your app, declare it.

**A note on advisory labels.** If your app writes common records that may not be
of interest to _other_ apps that read that same type, include a `label` on
`POST /data/records` so those apps can easily filter them out. The convention is
`<yourAppId>/<purpose>` — e.g. Photos tags each generated thumbnail
`photos/thumbnail`, so a different image-declaring app can skip the thumbnails
and show only the originals. Guidance:

- Only label records that are genuinely lower-interest to _other_ apps (derived,
  auxiliary, machine-generated). A record the user would think of as their own
  content — an uploaded original, a user-made crop — should stay **unlabeled**
  (`null` label = general interest).
- The label is advisory: it does not restrict access or hide anything, it only
  gives readers a cheap way to filter. Reading apps decide whether to honor it
  (e.g. a `WHERE label IS NULL` / `label != 'photos/thumbnail'` filter, or the
  `label` filter on `GET /data/records`).
- The prefix must be your own app id; the data server rejects a write whose
  label prefixes another app's id. Set it once at creation — it is immutable.
- It is not a substitute for `parentId`. `parentId` is the structural link from a
  derived record to its source; `label` is the interest hint. A thumbnail sets
  both.

---

## Optional parts

### 6. App-specific syncable data

> **Note — there is no runtime "policy" or "bootstrap" step.** An app's access to
> common-data types comes entirely from the `fileAccess` block in its manifest (§2): at
> install the data-server writes one `platform_access_grants` row per declared
> `<category>/<format>` type, and both data servers enforce reads/writes against
> those rows (full type for records, category for object keys and metadata — see
> the granularity note at the end of §5). The app itself calls nothing at startup
> to grant access.

**App-specific syncable data.** Starkeep can sync app-specific data so it's available in the cloud and across devices. Declare it under `infraRequirements.appSpecificSyncable`:

- `tables[]` — each becomes `<appId>_syncable_<name>` locally and syncs row-wise
  (§6b explains how conflicting writes resolve).
  `updated_at` / `deleted_at` are reserved by the sync runtime. Photos declares an
  `image_enriched` table (caption, title, date override).
- `files: true` — opt into an `apps/<appId>/syncable/` object-storage prefix for
  app-private blobs. Leave false for row-only apps. An app names each file by a
  sub-key of its choosing, such as `exports/notes-1.json`:
  - `POST /app-data/files/presign`, the `PUT`, then
    `POST /app-data/files/<subKey>/record` stores one;
  - `GET /app-data/files/<subKey>` and `POST /app-data/file-urls` sign URLs to
    read them;
  - `DELETE /app-data/files/<subKey>` deletes one;
  - `GET /app-data/files?prefix=exports/&limit=…&page_token=…` lists them in
    sub-key order. The response is `{files, truncated, page_token}`, and each
    file carries `sub_key`, `size_bytes`, `mime_type`, `original_filename` and
    `created_at`.
- `indexes[]` on a table — an ordered column list, e.g.
  `{"columns": ["project_id", "due"]}`. Declare one for every filter and grouping
  your app actually issues. Without a matching index a filter is a full scan
  whatever the query looks like, which moves the cost rather than removing it.
  No uniqueness, no partial indexes: uniqueness is the primary key's job.
  Index IDs and other short values, and never free text. The cloud takes at most
  1 KiB for the columns of one index together, or of the primary key, and the
  owner's ID counts too (section "6b. Writing rows, and how sync resolves
  conflicts").

Column types are `text`, `integer`, `bigint`, `real`, `blob`, `boolean` and
`timestamp`. A `timestamp` column is physically `text` holding **canonical
ISO-8601 in UTC at millisecond precision** — exactly what JavaScript's
`toISOString()` produces. The write path rejects any other spelling, which is
the point: string comparison equals time comparison only while every writer
emits one format, and that is a correctness property the platform cannot check
unless you declare it.

A `boolean` column takes `true`, `false`, `0` or `1` and **always reads back as
`true` or `false`**, on both backends and over sync. The two backends store one
differently — an integer locally, a native boolean in the cloud — and the
platform converts at each edge so your app never sees the difference. Declare
`boolean` rather than `integer` for a flag: the declaration is what makes `2` or
`"yes"` a rejected write rather than a stored value, and locally it also becomes
a database constraint. A flag has **no ordering**, so `lt`, `lte`, `gt`, `gte`,
`min`, `max` and `order` all refuse a boolean column; use `is`, equality and
`ne`, which is every question a flag answers.

#### Entries that all users of your app keep together (cloud target)

A table of `appSpecificSyncable` holds rows of one person. For data that all
users of your app read and change together, such as a list of results or todos,
declare the table under `infraRequirements.appSharedData`:

```json
"protocolMinVersion": "1.4.0",
"infraRequirements": {
  "appSharedData": {
    "tables": [
      {
        "name": "results",
        "changeBy": "author",
        "columns": [
          { "name": "id", "type": "text", "primaryKey": true, "notNull": true },
          { "name": "points", "type": "integer", "notNull": true }
        ]
      }
    ]
  }
}
```

`changeBy` is the rule of the table. With `"everyone"`, each user of the app
changes and deletes each entry. With `"author"`, only the person who added an
entry changes it, and an admin may delete it. The cloud takes the author from
the sign-in and checks the rule at each change. The install dialog names the
tables and the rules, and an update that changes either one asks again. An
update cannot move a table between `appSpecificSyncable` and `appSharedData`.

The entries live in the cloud, so on a computer each call answers
`cloudRequired`. Show there that the person finds the entries in the cloud version
of your app. Each user's browser can keep a copy of a table, so that your page also
works without a connection (section "7f. Offline", "Shared entries offline").

Your app's server reads and changes the entries for the signed-in person with
functions from `@starkeep/app-client`: `listSharedEntries`,
`addSharedEntry`, `putSharedEntry`, `changeSharedEntry` and
`deleteSharedEntry`. A refusal carries a `reason`: `not-author`, `changed`,
`missing`, `too-large` or `other`. For `other`, `status` says more: 401 means that
the person must sign in again, and 503 means that the same request may succeed
in a moment. A call throws when no answer arrives. Each entry carries the ID of
its author in `created_by`.

`listPeople` answers the names that an admin saved. Without `ids`, it lists the
people who may use the app and have a name. With the `created_by` values of the
entries on the page as `ids`, it answers each of these people, also one who no
longer uses the app. Show a placeholder for a person without a name.

One entry holds at most 16 KiB, counted over the values of all columns with text
in UTF-8. A larger new entry, and a change that makes a stored entry larger, gets
the `reason` `too-large`, and `error` names the limit. The limit keeps one
person's long entries from breaking the list for everybody else. Rows of
`appSpecificSyncable` have a limit of their own (section "6b. Writing rows, and
how sync resolves conflicts").

Build the page with these rules:

- Give each new entry a random ID, such as `crypto.randomUUID()`. Two people who
  add an entry at the same moment then never meet on one ID.
- Add with `addSharedEntry`, which sends `ifAbsent`. After a lost answer, send
  the same entry with the same ID again, and nothing appears twice.
- Change with `changeSharedEntry`, which sends a `PATCH` with the changed columns
  alone. Changes of two people to two columns then both stay. Pass `ifUpdatedAt`
  when a change must not replace a newer value. A change answers no new
  `updated_at`, so load the entry again before the next change that passes it.
- Expect `missing` when another person deleted the entry, and load the entries
  again. To bring a deleted entry back, call `putSharedEntry` with every column,
  because a column that you leave out keeps the value from before the deletion.
- Without an offline copy, load the entries again when the window gets the focus,
  because no notice tells the page about another person's change.
- Treat each name and each text of an entry as another person's input. Insert
  them with `textContent` or a framework that escapes text, never as HTML.
- Isolate the reading direction of each name and text with `<bdi>` or
  `dir="auto"`. A name that runs from right to left otherwise moves the words
  and signs beside it.
- Recommend an address of its own for the app. On the shared address, another
  app's script can act as the person who is signed in.

`test-apps/league` in this repository is the worked example.

#### Entries that belong to groups (cloud target only)

For entries that only some users of your app may see, such as the tasks of a
project, add `"in": "groups"` to a table of `appSharedData`:

```json
"protocolMinVersion": "1.9.0",
"infraRequirements": {
  "appSharedData": {
    "tables": [
      { "name": "projects", "in": "groups", "changeBy": "author", "columns": [ … ] },
      { "name": "tasks", "in": "groups", "changeBy": "everyone", "columns": [ … ] },
      { "name": "labels", "changeBy": "everyone", "columns": [ … ] }
    ]
  }
}
```

Any user of your app creates a group and is its one owner. The owner lets other
users of the app read, or read and write, and takes a right back. **Starkeep
keeps the list of people and checks it at every request,** so the checks of your
app only shape the page. A right ends with the next request. A person whom the
owner adds reads the older entries too.

`changeBy` counts inside the group. With `"everyone"`, everybody who may write in
the group changes and deletes each entry. With `"author"`, only the person who
added an entry changes it, and the owner of the group may delete it. A person who
can only read changes nothing, also no entry that the person added earlier. An
admin has no more rights in a group than its list gives.

**`deleteGroup` closes a group for good, and erases no entry.** Tell people in your
app what stays:

- The group is no longer reachable from the next request on, for its owner too. The
  cloud keeps a record of the group with the date of the deletion.
- The entries stay in the database, no longer reachable, until a cloud operator
  deletes the data of your app.
- The files leave the storage, up to 200 of them at once. The others are no longer
  reachable either, and leave the storage with later uploads and removals in your app.
  Without a later upload or removal, they stay until the data of your app is deleted.
- The storage of a real deployment keeps an older version of each deleted file, and
  no rule ends this. The same holds for a file that a person removes alone.

| Function                 | What it does                                                                             |
| ------------------------ | ---------------------------------------------------------------------------------------- |
| `listGroups`             | Answers every group of the person, with the person's right, the owner and the people.    |
| `createGroup`            | Creates a group with an ID of `newGroupId()`. The signed-in person owns it.              |
| `setGroupMember`         | Gives a person the right `"read"` or `"write"`, or changes it. For the owner alone.      |
| `removeGroupMember`      | Takes a person off the list. The person's entries stay. For the owner alone.             |
| `deleteGroup`            | Deletes the group for everybody, for good. For the owner alone.                          |
| `listEntriesOfAllGroups` | Reads one table over all groups of the person. `group_id` names the group of each entry. |

The functions for shared entries work in a group when the caller names it:

```ts
const caller = { userToken };
const project = newGroupId();
const inProject = { ...caller, group: project };
const entries = [{ table: "projects", row: { id: "about", name } }];
const created = await createGroup("my-app", project, caller, { entries });
const added = await setGroupMember("my-app", project, personId, "write", caller);

const page = await listSharedEntries("my-app", "tasks", inProject);
if (page.ok) {
  const ids = page.value.entries.map((entry) => entry.created_by);
  const names = await listPeople("my-app", inProject, { ids });
}
```

A refused call throws nothing, so look at `ok` in the answer of every call.

Four more values of `reason` exist: `read-only`, `not-owner`, `no-group` for a
group that is not there for the person, and `group-exists`.

Follow these rules:

- Store the name of a group and everything else about it as an entry of the group,
  in a table with `"in": "groups"` and the rule `"author"`. Give the entry to
  `createGroup` as one of up to 20 first `entries`, and nobody ever sees the group
  without them. Take the entry that the group's owner added, because every writer can
  add another one. First entries need `protocolMinVersion` 1.11.0. An older cloud
  creates the group without them, and the call answers an error.
- Name the group in every call for its entries. Without it, the call asks for the
  entries of all users, and the answer is a 400 that says that the app did not
  declare the table.
- Keep the text of a group's entries out of every other shared table and out of
  every cache that serves several people. All users of the app read a table
  without `"in": "groups"`.
- Let the owner pick people from `listPeople` without `ids`. It lists the users of
  the app who have a name, and a right for anybody else gets a 400.
- Make the ID on the page when the page shows a new group before your server
  answers. `newGroupId` and the check `isGroupId` also stand in
  `@starkeep/app-client/browser`. After a lost answer, call `createGroup` again
  with the same ID and the same first entries. You get the same group. After a
  refusal, and with other first entries, take a new ID, because the cloud can have
  stored some entries of the earlier call.
- Pass the ID of a group from your own address as it is. A text that is no group's
  ID gets the answer `no-group`, and the client sends no request.
- Expect `no-group` at any time, because the owner can take a right away while the
  page is open. Show the list of groups again.
- Name the group in each address of your app that leads to an entry, such as
  `/projects/:project/tasks/:id`. A key is unique only inside its group, and
  everybody who can write in a group can add an entry with a key from another
  group. An address without the group can therefore open or change an entry of the
  wrong group.
- Tell entries apart by `group_id` and the key on a page that joins groups, also in
  the keys of a list and in a cache. `listEntriesOfAllGroups` takes no joins and no
  aggregates. Follow `pageToken` until it is `null`, or some groups miss their
  entries.
- Store an entry about two groups, such as a relation between the tasks of two
  projects, in one of the groups. The people of the other group do not see the
  entry, and only a person who can write in its own group removes it. The owner of
  the other group cannot remove it either. Show on the page in which group the
  entry stands and who can remove it.
- To move an entry into another group, add it there and delete the old one. The
  person who moves the entry becomes its author.
- Keep the files that entries of a group name in the group, too. The section "Files
  that belong to groups" says how. A file of all users opens for every user of the
  app, and Starkeep does not know that an entry of a group names the file.

Each user's browser can keep a copy of a group's tables (section "7f. Offline",
"Groups offline").

Groups need the cloud, so on a computer each call for a group answers
`cloudRequired`. **You cannot try groups on a computer today:** the local data
server keeps none, and `createFakeSharedData` of Starkeep's test kit knows none.
Install the app in your cloud and sign in as two people who may use it. For the
tests of your app, put the calls for groups into one module and replace the module
with a stand-in of your own.

An update cannot turn
a table with groups into a table of all users, or the reverse. When the app goes
and its data stays, the groups and their people stay, too.

#### Entries that belong together, and numbers (cloud target only)

A comment belongs to its task. Declare this, and **one call finishes the whole
action**: deleting the task also deletes its comments, whoever added them.

```json
"protocolMinVersion": "1.12.0",
"infraRequirements": {
  "appSharedData": {
    "tables": [
      { "name": "tasks", "in": "groups", "changeBy": "everyone", "numberedBy": "number",
        "columns": [ { "name": "id", "type": "text", "primaryKey": true, "notNull": true },
                     { "name": "number", "type": "integer" }, … ] },
      { "name": "comments", "in": "groups", "changeBy": "author",
        "belongsTo": [ { "table": "tasks", "field": "task_id" } ], "columns": [ … ] },
      { "name": "attachments", "in": "groups", "changeBy": "everyone", "holdsFiles": true,
        "belongsTo": [ { "table": "tasks", "field": "task_id" } ], "columns": [ … ] }
    ],
    "files": "groups"
  }
}
```

| Key          | What Starkeep does                                                                                                                           |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `belongsTo`  | Deletes the entry together with the one whose key stands in `field`. An entry can name several others, such as a relation between two tasks. |
| `numberedBy` | Gives each new entry the next number of its group, or of all users, in this field.                                                           |
| `holdsFiles` | Removes the file whose ID is the entry's key, when the entry goes. Only for a table with groups.                                             |

`belongsTo` and `numberedBy` also work in a table of all users. The two tables of a
`belongsTo` hold the same kind of entries, and the other table belongs to no third
one. Its key is one field. With `"offline": true` on the table with `belongsTo`, the
other table needs it too.

- **Delete the task alone.** Send no call for the comments and the files. A person who
  may delete the task needs no right to delete each comment.
- **A task with more than 250 comments goes in several steps,** and the task itself goes
  last. Until then, other people see it with fewer comments. When the call fails on the
  way, send the same deletion again, and it goes on with the rest. A browser's copy does
  this by itself at the next sync.
- **Expect the reason `parent-deleted`,** a 409, for a new comment on a deleted task, and
  for a comment that moves to one. Keep the person's text on the page.
- **A comment whose task is not there counts as early,** not as wrong. Starkeep stores
  it, because a browser can send a comment before its task. To show no such comment, read
  the comments of one task, or join the tasks.
- **A task that comes back comes back alone.** Adding a deleted task again restores no
  comment and no file.
- **The database keeps the values of a deleted entry.** A deletion hides an entry for
  everybody, and erases nothing.
- **Leave the number to Starkeep.** A number in a call counts for nothing. A number never
  changes, and no other entry gets it later, also after a deletion. Gaps are possible, so
  show a number as a name and not as a count. A task from before the declaration gets its
  number with its next change. In a browser's copy, the number arrives with the sync. Your
  app's server reads the entry again to learn it, because the answer of a call names none.
- **Store the attachment after `keepSharedFile`,** with the file's ID as its key. Delete
  the attachment to remove the file. `removeSharedFile` stays for a file that no entry
  names, such as one whose attachment was refused.
- **Give each file one entry.** The file goes with the first entry that holds it, also when
  an entry of another table names the same file. Upload the file again for a second entry.

In a browser's copy, a deleted task hides its comments at once. When the cloud refuses
the deletion, the task and its comments show again. A new task has `null` in its number
until the first sync, so show a word such as "New" there. `listRefusedChanges` names a
comment that came too late with the code `parent-deleted`.

An update can add and remove `belongsTo` and `holdsFiles`, and the install dialog then
asks again. An update can declare `numberedBy` only for a field that is new in the same
update, and every later version keeps it. `createFakeSharedData` of the test kit follows
`belongsTo` and `numberedBy`.

#### Files that belong to groups (cloud target only)

An app whose groups keep files, such as the attachments of a private project, sets
`"files": "groups"` beside the tables:

```json
"protocolMinVersion": "1.10.0",
"infraRequirements": {
  "appSharedData": {
    "tables": [ … ],
    "files": "groups"
  }
}
```

The manifest needs a table with `"in": "groups"`, because an entry of the group holds
the ID of the file. An app that also keeps files for all users writes
`"files": ["everyone", "groups"]`. The install dialog names each kind, and an update
that changes them asks again.

**Starkeep decides who may open, add and remove a file of a group.** Everybody on the
group's list opens its files, and everybody who can write in the group adds and
removes them. Use the four functions of the next section and name the group in the
caller:

```ts
const caller = { userToken, group: groupId };
const started = await startSharedFile("my-app", { mimeType, sizeBytes, contentHash }, caller);
const links = await sharedFileLinks("my-app", [{ id: fileId, name: "plan.md" }], caller);
```

The rules of the next section about the order of the steps, the removal of files, the
limits and the display also hold for a group. These rules are different:

- Name the group in every call. Without the group, a call is about the files of all
  users. In an app with `"files": "groups"`, such a call opens and stores nothing.
- A file belongs to the group of its upload for good. In another group, a removal
  answers `missing` and the links leave the file out. To move an entry with a file into another
  group, let the page upload the file there again.
- Expect the reasons `read-only`, for a person who can only read the group, and
  `no-group`, as for entries.
- Remove no files when your app deletes a group. Starkeep closes them at once, and they
  no longer count toward the 1 GB of your app. The section before says when they leave
  the storage.
- Check more in your app only when your app promises more, such as a comment whose
  file its author alone removes.

An update from `"everyone"` to `"groups"` closes the files of all users and deletes
none of them, so they still count toward the 1 GB. An app that wants to keep such
files first ships a version with `["everyone", "groups"]`. In that version, a page
opens each file, stores it again in its group, and removes the old one.

#### Files that all users of your app keep together (cloud target only)

An app whose entries name files, such as a picture of a todo, sets
`"files": "everyone"` beside the tables:

```json
"protocolMinVersion": "1.6.0",
"infraRequirements": {
  "appSharedData": {
    "tables": [ … ],
    "files": "everyone"
  }
}
```

Starkeep stores the bytes and gives each file an ID. Your app stores the ID in
an entry of a shared table, so the manifest needs at least one such table.
Declare a column for the ID and one for the name of the file. The install dialog
says that all users of the app keep files together, and an update that adds
shared files asks again.

**Your app decides who may open, add and remove a file.** Starkeep checks that the
person may use the app and knows nothing about your entries. An app in which some
members see less than others therefore follows four rules:

1. Take the ID of a file from the stored entry and never from the page. The
   confirmation is the one exception, because it works only for the person who
   uploaded the file.
2. Drop the ID when a page sends one with a new or changed entry. Otherwise a
   member names a file from an entry that the member may not see, and opens it.
3. Check the person's access to the entry before each call.
4. Offer the page no data proxy. The proxy refuses shared files, but the proxy
   opens every entry of a shared table to every user of the app.

Your app's server calls four functions from `@starkeep/app-client`:

| Function           | What it does                                                                                  |
| ------------------ | --------------------------------------------------------------------------------------------- |
| `startSharedFile`  | Takes the type, the size and the SHA-256 of a file, and answers an ID and an upload link.     |
| `keepSharedFile`   | Confirms the file once the bytes are there, for the person who started the upload.            |
| `sharedFileLinks`  | Answers a link for each confirmed file. Pass all files of a page at once, each with its name. |
| `removeSharedFile` | Removes a file for everybody. The links of the file stop at once.                             |

```ts
const caller = { userToken };
const started = await startSharedFile("my-app", { mimeType, sizeBytes, contentHash }, caller);
const kept = await keepSharedFile("my-app", fileId, caller);
const links = await sharedFileLinks("my-app", [{ id: fileId, name: "plan.md" }], caller);
const removed = await removeSharedFile("my-app", fileId, caller);

if (started.ok) {
  const { id, upload } = started.value; // upload holds url and headers
} else if (started.cloudRequired) {
  // The app runs on a computer. This answer has no reason.
} else {
  console.warn(started.reason, started.status, started.error);
}
```

`contentHash` is the SHA-256 in lowercase hex. `mimeType` is the type that the
browser names, or `""`. `links.value` holds each link under the ID of its file and
leaves out a file that nobody confirmed or that somebody removed, so show an entry
without a link too.

Add a file in this order:

1. The page reads the file, computes the SHA-256 and asks your server to start.
2. The page sends the bytes to the link, and never through your server:
   `fetch(upload.url, { method: "PUT", headers: upload.headers, body: file })`.
3. Your server confirms the file and then stores the ID in the entry.

Never store the ID before the confirmation. Starkeep removes an upload that your
app did not confirm: after one hour, `keepSharedFile` answers `missing`, and after
two hours the bytes go.

Starkeep never removes a confirmed file by itself, and no call lists the files. A
file that no entry names therefore stays and counts toward the limit of 1 GB:

- To remove a file, clear the ID in the entry first and call `removeSharedFile`
  second, so no entry names a file that is gone.
- Remove the file also when a person deletes its entry, when another file takes
  its place, and when Starkeep refuses the entry with the ID, because the entry is
  gone or too large.
- Look for another entry with the ID before each removal, because a removal takes
  the file from all. The person who uploaded a file can confirm it again and so
  name it in a second entry.

A refusal carries a `reason`: `too-large` for a file of more than 25 MB, `full`
when the files of the app would hold more than 1 GB together, `not-arrived`,
`missing` or `other`. In a group, `read-only` and `no-group` exist, too. For `other`,
`status` says more, as for entries. After a lost answer, send the same confirmation or removal again. A removal that answers
`missing` has nothing left to remove. On a computer each call answers
`cloudRequired`.

Show the files with these rules:

- Ask for new links when the page loads and when the window gets the focus. A
  link lives five minutes and opens the file for whoever holds the link.
- Show a picture in an `<img>` tag, and read a text with `fetch`. PNG, JPEG, GIF
  and WebP keep their type, Markdown and plain text arrive as plain text, and
  every other file arrives as plain bytes. A link that a person opens in a tab
  saves the file.
- Never name a link in a `<script>` tag. The browser would run another person's
  file with the rights of your page.
- Render Markdown with a library that removes HTML, because the text is another
  person's input.

#### Change a table in an update

A new version of your app can add an optional field to a table that holds rows.
Declare the field in the table's `columns`, and set `protocolMinVersion` to
`"1.5.0"`, because an older platform installs the version without the column.
The rows, the changes that wait for sync and the app's credentials stay, and a
new index can name the field. A browser's offline copy and a phone add the field
when the new version opens. This also works while another tab still runs the older
version, if both versions contain a release of `@starkeep/app-client` that knows
protocol 1.5.0.

- **Expect an empty value.** Every row from before the update has `null` in the
  new field, and so has a row that an older version of your app writes later.
  An empty field that nobody has set never replaces a value, whatever the time
  of its row.
- **Expect rows that wait.** Your users update their surfaces at different
  times. A surface with the older version takes a row whose new field is empty.
  A row with a value in the new field waits, and the surface keeps showing the
  row's earlier state. The row arrives with the first sync after the update of
  that surface. A cloud with the older version also holds back the later changes
  of the surface that sent the row, so update the cloud first, as
  `starkeep update` does.
- **Never rename a field.** The platform reads a rename as one field that is
  gone and one that is new and empty. Add the new field, read the old one while
  the new one is empty, and keep the old one in the manifest.

A deletion waits in the same way: a surface with the older version keeps showing
a deleted row that has a value in the new field, until that surface updates.

Keep a field in the manifest when your app no longer uses it. An update with a
higher `version` that leaves out a field stops before anything changes, because a
surface that installs your app for the first time could not store the rows with a
value in that field. A step back to the same or a lower `version` may leave out an
optional field. The platform keeps the values, and the next version that declares
the field again finds them. A draft that leaves out a field under an unchanged
`version` therefore installs on your computer, and the update to the released
version stops for your users. A pre-release such as `1.0.0-beta` is lower than
`1.0.0`.

A table can change in no other way. These updates stop before anything changes,
and the message names the table and the field:

| Change                                                               | Do this instead                                                    |
| -------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Another type of a field                                              | Add a new field with the new type.                                 |
| Another primary key                                                  | Add a new table.                                                   |
| A new required field (`"notNull": true`)                             | Make the field optional, and treat an empty value in your app.     |
| A new field with the name `user_id` or `node_id`                     | Choose another name, because the platform uses these two.          |
| A new field with the name `group_id` in a table with groups          | Choose another name, because the platform names the group with it. |
| Another `notNull` on a field that exists                             | Keep the declaration.                                              |
| A field that is left out under a higher `version`                    | Keep the field.                                                    |
| A required field that is left out, also in a step back               | Keep the field, because the table refuses rows without it.         |
| A table that moves between `appSpecificSyncable` and `appSharedData` | Add a new table.                                                   |
| A shared table that gets or loses `"in": "groups"`                   | Add a new table.                                                   |
| `"numberedBy"` for a field that exists already                       | Add a new field for the number.                                    |
| A field of `"numberedBy"` that the app wants to fill itself          | Keep the declaration, and add a new field.                         |

The rules hold for the tables of `appSharedData` too.

### 6a. Querying your app's tables

`GET /app-data/db/<table>` takes a query grammar. Every top-level parameter
name below is reserved, which is what lets filters live under `where` with no
sigil to keep them apart from column names — an unrecognized parameter is a
400 rather than being ignored.

```
GET /app-data/db/tasks
  ?where={"project_id":"p1","done":0,"due":{"lte":"2026-09-09T00:00:00.000Z"}}
  &select=id,due,estimate
  &order=[{"col":"due"},{"col":"id"}]
  &limit=200
  &page_token=<opaque>
```

- **`where`** — strict JSON. A column maps either to a scalar, meaning
  equality, or to an object of operator to value. Operators are `eq`, `ne`,
  `lt`, `lte`, `gt`, `gte`, `in`, `not_in`, `is`, `prefix` and `like`, joined
  with AND. `{"eq": v}` means the same as the bare scalar `v`. `is` takes
  `null`, `true` or `false`; `is true` and `is false` apply to a `boolean`
  column only. `in` and `not_in` take a JSON array, so nothing needs
  comma-escaping. There is no `or`; issue two requests and merge. The four
  ordered comparisons refuse a `blob` and a `boolean` column, neither of which
  has an ordering worth asking for.
- **`select`** — a comma-separated column list. Omitted means every column.
  Required when `join` is present.
- **`join`** — strict JSON, a list of your app's other tables to join. See
  "Joins and subqueries" below.
- **`order`** — strict JSON, a list of sort keys such as
  `[{"col":"due","dir":"desc","nulls":"first"}]`. `dir` is `asc` or `desc` and
  defaults to `asc`. `nulls` is `first` or `last` and defaults to `last`. State
  the null position when it matters: the two backends default it differently,
  so the grammar makes you say. The older flat spelling, `due.desc.nullsfirst`,
  still works for columns of the path's table, but it is deprecated. A response
  to it carries a `Deprecation` header, and the spelling cannot name a joined
  column.
- **`limit`** — default 30, maximum 500.
- **`aggregate`** — strict JSON, each key naming one output column:
  `{"due_count":{"fn":"count"},"next_due":{"fn":"min","col":"due"}}`. The
  functions are `count` (alone, with `col`, or with `distinct`), `sum`, `avg`,
  `min` and `max`. When `aggregate` is present, **`select` is the `GROUP BY`
  list** — the two are one list, because SQL requires every non-aggregate
  output column to be grouped.

`prefix` and `like` both match text and are not interchangeable. `prefix` takes
a literal and compiles to a half-open range, so it always seeks an index and
`%` or `_` inside your data means nothing. `like` takes a pattern where `%`
matches any run of characters and `_` matches exactly one; write `\%`, `\_` or
`\\` for those characters themselves, and any other backslash sequence is
rejected rather than silently matching the letter after it. Reach for `prefix`
when the question is "starts with"; reach for `like` when the pattern has a
wildcard anywhere else, which is the substring search `prefix` cannot express.
A pattern that starts with `%` cannot use an index and scans, which costs what
an equality filter on an unindexed column costs — declare an index for the
columns you filter on either way.

`like` is case-sensitive on both backends, deliberately and identically. `LIKE`
is case-insensitive for ASCII in stock SQLite and case-sensitive in Postgres, so
the platform pins the local side to the Postgres behaviour; a pattern that
matches in the cloud matches locally and the reverse.

#### Joins and subqueries

A query can read your app's other tables in the same request. The examples use
two tables: `projects`, and `tasks` with a `project_id` column.

`join` takes a list of joins. Each join names a `table`, a `kind` of `inner` or
`left`, and an `on`:

```
GET /app-data/db/projects
  ?join=[{"table":"tasks","kind":"left",
          "on":{"tasks.project_id":{"eq":{"col":"projects.id"}},"tasks.done":false}}]
  &select=id,name,tasks.id,tasks.title
  &order=[{"col":"name"},{"col":"tasks.title"}]
```

The response returns one row per project and open task, and one row with null
task columns for a project with no open task.

- **Names.** A bare name means a column of the table in the path. A name with a
  dot, such as `tasks.title`, means a column of the named table. Inside `on`
  and inside a subquery, every name carries its table.
- **Column operands.** `{"col": "<table>.<column>"}` compares one column with
  another. It works with `eq`, `ne`, `lt`, `lte`, `gt` and `gte`, and the two
  columns must share a type, or both be numeric. Every `on` must compare a
  column of its own table with a column of an earlier table. The grammar has no
  cross join.
- **`on` and `where`.** A filter inside `on` decides which joined row matches,
  and a left join keeps the project when nothing matches. The same filter in
  `where` drops the project instead. SQL makes the same distinction.
- **`as`.** A table that is already in the query needs an `as`, such as
  `{"table":"tasks","as":"parent","kind":"left","on":{"parent.id":{"eq":{"col":"tasks.parent_id"}}}}`.
  An `as` cannot be the name of one of your tables.
- **The response row.** A column of the path's table comes back under its bare
  name, such as `"name"`. A joined column comes back under its qualified name,
  such as `"tasks.title"`. A left join with no match returns null for every
  joined column. Test the joined table's `id` to tell "no match" from a matched
  row with null values.
- **Deleted rows.** The server leaves deleted rows of every joined table out of
  the match, so a left join keeps the project and nulls the task columns.

`exists` and `not_exists` test related rows without returning them. Each takes
a list of subqueries, and every subquery in the list must hold:

```
GET /app-data/db/projects
  ?where={"exists":[{"table":"tasks",
                     "where":{"tasks.project_id":{"eq":{"col":"projects.id"}},"tasks.done":false}}]}
```

A subquery takes `table`, an optional `as` and `where`. The `where` must
compare a column of the subquery's table with a column of an enclosing table.
A subquery may hold further `exists` entries, up to four levels deep.

`in` and `not_in` also take a subquery that selects one column:

```
GET /app-data/db/projects
  ?where={"id":{"in":{"table":"tasks","select":"tasks.project_id",
                      "where":{"tasks.done":false}}}}
```

The selected column must share the outer column's type. `not_in` is the exact
opposite of `in`: a row whose outer column is null matches `not_in`, as it
matches `ne`. SQL's own `NOT IN` drops that row. A `not_in` subquery must
select a NOT NULL column, and a `not_in` list cannot hold `null`. Use
`not_exists` for a nullable column.

`exists` and `not_exists` are reserved, so a table cannot declare a column with
either name.

The example app's collections use every form above on real tables. Its
README's "Joins and subqueries" section names the function for each one.

**Eight things that surprise people, and are cheaper to read than to discover:**

1. `sum` and `avg` return `null` over zero matching rows, not `0`. A coalesced
   result cannot tell an empty match from a zero total, so the server does not
   coalesce.
2. A grouped aggregate **omits empty groups entirely**. A project with nothing
   due produces no row rather than a row holding zero; fill the gap from your own
   list.
3. `page_token` is opaque. Do not parse it — its shape is the server's to
   change.
4. A short page is signalled by `truncated`, and it can come from the row limit
   or from a 4 MB response budget. Never treat a short page as a complete
   result.
5. The grammar follows PostgREST's filter spelling and claims conformance to
   nothing. Top-level parameter names are reserved; column names live under
   `where`, `select` and `order`.
6. With a join, `limit` counts joined rows, not rows of the path's table.
   `limit=1` over projects joined to tasks returns one task. To read "the
   latest project with all its tasks", order by the project columns first,
   read pages, and stop when the project id changes. The page token holds every
   table's key, so the pages neither skip nor repeat a row.
7. One query should join at most one to-many table per parent. Two to-many
   joins from one parent multiply: twelve tasks and six members return 72 rows
   per project. Issue one query per to-many table instead.
8. A `count` over a to-many join counts joined rows. `count` with
   `"col":"tasks.id"` counts tasks, and a project with none counts 0.

The response is `{rows, truncated, page_token}`, or `{groups, truncated}` in
aggregate mode.

### 6b. Writing rows, and how sync resolves conflicts

Each data server accepts writes on its own and syncs with the others later. The
local data server on each machine and the cloud data server are separate
surfaces, so a user can change one row on two surfaces before they sync.

**The latest change of each field wins.** The platform stamps every write with a
hybrid logical clock (HLC) and records the stamp for each field that the write
names. When two versions of a row meet, each field keeps its later change.
Suppose a user renames an item on the desktop and archives the same item in the
cloud before the two sync. After sync, both surfaces show the item archived
under its new name. When both surfaces change the same field, the later change
wins.

**A deletion wins over an edit that had not heard of it,** even when the edit is
later. Only a `POST` of the row brings the row back, on a surface that has
received the deletion or on one that never held the row.

The rule needs the same platform version everywhere. While the cloud or one of
the user's devices runs a version from before the merge, the later write can
still replace the whole row.

The rest of this section lists the patterns that keep the rule from losing data.

**Create with `POST`, edit with `PATCH`.** Three routes write to
`/app-data/db/<table>`:

- `POST` with `{"row": {...}}` upserts a row. On an existing key, the write
  overwrites every column the body names and clears any deletion. Every column in
  the body counts as changed, also one whose value stays the same. Add
  `"ifAbsent": true` to write only when no row holds the key (see "Seed with
  `ifAbsent`" below).
- `PATCH` with `{"where": {...}, "patch": {...}}` writes only the columns in
  `patch`, and only those count as changed. The `where` must name the whole
  primary key.
- `DELETE` with `{"where": {...}}` records a deletion, and the deletion syncs.
  The `where` must name the whole primary key.

Each route reports what the write did:

| Route                                  | Answer                                                 | Meaning                                                                              |
| -------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `POST`                                 | 200 `{"ok": true, "changes": 1}`                       | The row was written.                                                                 |
| `POST` with `ifAbsent`                 | 200 `{"ok": true, "changes": 0, "skipped": "live"}`    | A live row holds the key. Nothing was written.                                       |
| `POST` with `ifAbsent`                 | 200 `{"ok": true, "changes": 0, "skipped": "deleted"}` | A deleted row holds the key. Nothing was written.                                    |
| `PATCH`                                | 200 `{"changes": 1}`                                   | The live row was patched.                                                            |
| `PATCH`                                | 404 `{"changes": 0, "skipped": "missing"}`             | No live row holds the key. A deleted row answers the same as a missing one.          |
| `DELETE`                               | 200 `{"changes": 1}`                                   | The live row was deleted.                                                            |
| `DELETE`                               | 200 `{"changes": 0, "skipped": "deleted"}`             | The row was already deleted, so a retried delete succeeds.                           |
| `DELETE`                               | 404 `{"changes": 0, "skipped": "missing"}`             | No row, live or deleted, ever held the key.                                          |
| `PATCH` or `DELETE` with `ifUpdatedAt` | 409 `{"changes": 0, "skipped": "stale"}`               | The row changed since the read (see "Guard a read-modify-write" below).              |
| Any of the three                       | 409 `{"changes": 0, "skipped": "superseded"}`          | The row carries a newer stamp than the write, so the write lost and changed nothing. |

Each route takes only its own condition: `POST` takes `ifAbsent`, and `PATCH`
and `DELETE` take `ifUpdatedAt`. A route answers 400 for the other condition and
writes nothing, so a guard never silently goes missing.

**Show the error when an entry is too large.** One text holds at most 1 MB
(1,000,000 bytes in UTF-8), and one row holds at most 2 MB over all its columns.
A `POST` or a `PATCH` that would leave a larger row changes nothing and answers
400 `{"error": "...", "code": "entry-too-large"}`, where `error` names the limit.
The whole row counts, so a small `PATCH` to a large row can get the answer too.
A row that takes more than 2.4 MB in a sync request gets the same code. Only a
row with very many quotation marks, backslashes or line breaks comes that far.
A computer, an offline copy and the cloud all refuse alike, also for a person
without a cloud, because the cloud's database cannot store a larger row, and
the rows behind such a row would never leave the device. Keep the typed text on
the page after this answer, and show the person what happened. Earlier platform
versions store such a row on a device, so an app can meet one. The app can
shorten the row, also in several steps, and can delete it. Put long content,
such as an attachment, into a file.

**Keep free text out of keys and indexes.** The cloud takes at most 1 KiB for the
columns of a primary key together, and for the columns of an index together. The
ID of the row's owner counts for both. A write to the cloud with a larger value
answers 400. A computer and an offline copy still store such a row without an
error. The row then never reaches the cloud, and it holds back the app's later
rows on that device.

An MCP tool or an API built on these routes can pass the 404 straight through
as "not found". No read beforehand is needed, and a read beforehand would race
the write anyway. The route answers other 404s too, such as for an app that
declares no app-syncable tables. Only a row 404 carries `"skipped": "missing"`,
so check `skipped` before reading a 404 as "no row".

A `superseded` answer is rare. A row that synced from a surface whose clock
runs ahead can carry a stamp above the stamp of this surface's next write. Read
the row again to see the state that won, and decide from there whether to write
again.

Edit with `PATCH`, and name only the changed columns. Never read a row, change
one field and `POST` the whole row back. Two clients of one data server, such as
two browser tabs or a browser and a headless client on the cloud surface, then
overwrite each other's edits. The same happens between two surfaces, because a
`POST` of the whole row counts every column as changed.

**Write fields that belong together in one write.** The platform merges fields
one by one and knows nothing of their meaning. A crop's left, top, width and
height only make sense together, so name all four in every write that changes one
of them. One write gives its fields one stamp, so sync keeps all four of one
write and never mixes two crops. A value that must never merge in parts can also
live in one column, for example as JSON.

**Expect duplicates wherever the app assumes uniqueness.** The platform enforces
no uniqueness beyond the primary key, and no platform could enforce it across
surfaces that write offline. Two surfaces can each create a row that breaks an
app-level rule before they sync. Write reads that tolerate the duplicate.

**Give starter rows deterministic ids.** An app that seeds starter rows on first
launch should compute each starter row's primary key from something every
surface shares, never from a random generator. Every surface then computes the
same id for the same starter row, so every surface seeds the same rows, and sync
keeps one copy. Two sources work:

- **A hash of the row's content.** This option needs nothing extra. A later app
  version that edits a starter row's content changes the hash, though, so the
  edited row seeds next to the old one instead of replacing it.
- **A constant key in the app's code**, such as `"getting-started"`, used as the
  id directly or through a name-based UUID (UUIDv5). The key exists only to
  compute the id and needs no column. The id survives content edits in later
  app versions.

**Seed with `ifAbsent`.** Reads hide deleted rows, so an app cannot tell "the
user deleted this starter row" from "this starter row was never written". A plain
`POST` of a starter row therefore brings a deleted starter back. Post each
starter row with `"ifAbsent": true` instead. The write lands only when no row,
live or deleted, holds the key, so a reseed adds new starter rows and leaves
deleted and edited ones alone. Every app version can then reseed on launch
without a "seeded" flag. The guarantee holds on one surface. A surface that has
not yet received a deletion from another surface still writes the seed, and the
later write wins at sync.

**Guard a read-modify-write with `ifUpdatedAt`.** `PATCH` protects the columns
a patch leaves out, but two clients that change the same column from one read
still lose one change. Appending to a notes column and incrementing a counter
both fail this way. To guard such a change, read the row with `updated_at` in
`select`, compute the new value, and send the stamp back:

```
PATCH /app-data/db/exercises
{"where": {"id": "e1"}, "patch": {"notes": "…"}, "ifUpdatedAt": "<updated_at as read>"}
```

A 409 means another write landed first. Read the row again, recompute, and
retry. `DELETE` accepts `ifUpdatedAt` too. The guard covers clients of one data
server only. A row arriving over sync also changes `updated_at`, and two
surfaces never compare stamps with each other, so the rule above decides
conflicts across surfaces: the later change of the column wins.

**Sort ordered lists with a primary-key tiebreak.** Two surfaces that each
append to a list before syncing can write the same position. Sort by the
position column and then the primary key, for example
`order=[{"col":"position"},{"col":"id"}]`, so every surface shows duplicates in the same
order. Compute display numbers such as "Day 3" from the sorted order rather than
storing them.

**Use fractional order keys for lists that users reorder often.** Renumbering
integer positions rewrites the position of every row in the list, so two
concurrent reorders can interleave row by row into an order nobody chose. A
fractional order key is a string that sorts between its two neighbors, so a move
rewrites only the moved row with one `PATCH`. A fractional-indexing library
generates the keys. Keep the primary-key tiebreak, since two surfaces that
insert into the same gap can generate equal keys.

### 6c. Analysis reads in SQL over a snapshot

An analysis view, such as weekly volume per lift, needs expression aggregates,
date buckets and joins, which the grammar in section 6a does not offer. Use
`createSnapshotSql` from `@starkeep/app-client/snapshot` in the app's server.
The helper loads the app's own rows through the row API into an in-memory
SQLite, caches the copy per user, and runs the app's read-only SQL against it.
Each result carries `loadedAt`, the copy's load time, for an "as of" label. A
Refresh action sends a `freshAfter` floor that reloads an older copy. The
package README's section "Analysis reads in SQL: `@starkeep/app-client/snapshot`"
describes the options and limits. The example app's `GET /api/notes-by-day`
(`example-app/web/src/server/analysis.ts`) is the route to copy, and its page
shows the load time beside a Refresh button.

Store timestamps in UTC. To bucket them by the user's day, send the page's UTC
offset with the read and apply it in the SQL, as the example's `utcOffset` does.

### 7. Cloud compute + the bundle (cloud target only)

To install to the cloud, declare compute handlers and ship a bundler.

In the manifest, `infraRequirements.compute`:

```jsonc
"compute": {
  "enabled": true,
  "handlers": [
    { "name": "static", "handler": "index.handler",
      "memoryMb": 256, "timeoutSeconds": 10,
      "routes": ["GET /", "ANY /{proxy+}"],
      "auth": "session",
      "publicPaths": ["/", "/_immutable/*", "/sign-in", "/api/session/*", "/starkeep-runtime-config"],
      "staticAssetPaths": ["/", "/_immutable/*"],
      "bundleAssetsDir": "assets",
      "env": { "STARKEEP_API_GATEWAY_URL": "", "STARKEEP_USER_POOL_ID": "", ... } },
    { "name": "api", "handler": "api.handler",
      "memoryMb": 256, "timeoutSeconds": 10,
      "routes": ["POST /api/echo"] }
  ]
}
```

This is the example app's manifest. Each handler names a Lambda entry point
**inside your `dist.zip`**, its routes, memory/timeout, `auth`, and the `env`
keys the platform fills in (these feed `getRuntimeConfig()` from §3).

`auth` decides how the gateway gates a handler's routes:

- `"session"` — the platform's session cookie, checked by the gateway's
  session authorizer. This is the answer for a browser app, because a
  navigation carries the cookie but cannot send an `Authorization` header. The
  authorizer gates every route on the handler, and each `publicPaths` entry
  becomes its own more specific route with no user check. The validator
  refuses a `session` handler with no `publicPaths`, because nobody could
  reach the sign-in page (§8). The example's `static` handler uses this mode.
- `"jwt"`, the default — a bearer token in `Authorization`, checked by the
  gateway's Cognito JWT authorizer. Use it for a route your page's own code
  calls, such as the example's `POST /api/echo`, and never for a page a
  browser navigates to.

You cannot declare an anonymous route of your own. A `publicPaths` entry must
be one of the platform's pages (`/`, `/sign-in`, `/api/session/*`,
`/starkeep-runtime-config`, `/_immutable/*`, `/_static/*`) or one of the
handler's `staticAssetPaths`. The validator refuses anything else, and it
refuses `auth: "public"`, which earlier versions accepted.

The validator bounds paths, not code. Your server still answers the shell,
`/sign-in`, `/api/session/*` and `/starkeep-runtime-config` for a caller who
has not signed in, through the platform's helpers. Mount nothing else under
those paths. A route you add under `/api/session/*` answers the internet with
no user check.

Your app's pages answer only through the deployment's CloudFront address. On
the API Gateway's own `execute-api` hostname the gateway refuses them, because
that hostname serves the platform's consent pages (§7b).

The CloudFront address answers 404 to a path that holds a step up, which is a
segment `..`. The rule covers every spelling: percent-encoded once or several
times, after a backslash, or with a space or a control character inside. It also
covers a name that holds the code of a dot, a slash or a percent sign, such as
`100%25.jpg`. Encode a name once with `encodeURIComponent`, and prefer an ID in
an address. Put a value that may hold `/../`, such as a file's path, into the
query, which the rule does not read. A path of more than 2,000 characters gets
404 too. The count includes the percent encoding, which writes one Japanese
letter as nine characters, and leaves out the query.

A route entry may also take the object form, `{ "route": "POST /mcp", "auth":
"delegated" }`, to override the handler's `auth` on one path. API Gateway
prefers a more specific route over `{proxy+}`, so the override governs that
path alone. `"delegated"` exists only as an override: see §7b.

Then provide a `bundle` script — the app-owned half of the install contract.
The installer runs `<manager> run bundle` in the app's folder, with the package
manager your lockfile names (pnpm when there is none). To run another script or
from a subfolder, set the manifest's `bundle` field, for example
`{ "command": "pnpm", "args": ["run", "build:cloud"], "cwd": "web" }`. The
installer runs only `<manager> run <script>` and refuses any other command. It
invokes the script with two env vars and consumes the zip it writes:

```
env in:  STARKEEP_APP_BASE_PATH = /apps/<appId>   (route prefix to bake in)
         STARKEEP_BUNDLE_OUT    = <abs path>       (where to write dist.zip)
out:     dist.zip at STARKEEP_BUNDLE_OUT
```

See `photos/infra/build-bundle.ts` for the contract and a full worked example:
`vite build` for the browser half, `esbuild` for the Lambda entries, and a
platform-matched `sharp` binary staged by hand. Knowledge of your build, your
native deps and your asset layout lives entirely in this script — the platform
only ever sees a `dist.zip`.

**Your handler must load its module graph during Lambda's INIT phase.** INIT
runs at elevated CPU, is not billed, and has a budget separate from the
invocation timeout. A handler that defers the load into the first request pays
for the same work in the billed, timeout-bounded invocation instead. The
telemetry hides the trade: `Init Duration` still reads healthy, because the
entry module itself loaded quickly, and the seconds sit inside the request where
nothing labels them. A handler with this defect can report an `Init Duration`
under 200 ms and still spend eight seconds of a ten-second timeout on the load.

Get the guarantee from the platform rather than by remembering it:

```js
import { createLambdaEntry } from "@starkeep/app-client/lambda";

export const handler = await createLambdaEntry({
  upstream: import("./app/index.mjs"),
});
```

`upstream` takes a **promise, not a thunk**. A thunk can be called at any time,
so a thunk-shaped API would permit exactly the defect above; a promise handed to
a top-level `await` has already started and must settle before the entry module
finishes evaluating, which is to say during INIT. Write your entry as an `.mjs`
file so top-level `await` is available.

The installer measures this. The post-install probe times the first request to a
declared public path against that handler's `timeoutSeconds`. It warns when
that request consumes more than half of the timeout and fails the install when
it consumes more than four fifths.

#### The web adapter, if your app serves a browser

Everything a browser-facing shell needs in front of its server half is the same
for every app, so the platform provides it:

```js
import { createWebAppHandler } from "@starkeep/app-client/web";
import { honoUpstream } from "@starkeep/app-client/hono";
import manifest from "./starkeep.manifest.json" with { type: "json" };

const shell = manifest.infraRequirements.compute.handlers.find((h) => h.name === "static");

export const handler = await createWebAppHandler({
  basePath: process.env.STARKEEP_APP_BASE_PATH,
  assetsDir: new URL("./assets/", import.meta.url),
  staticPaths: shell.staticAssetPaths,
  immutablePaths: ["/_immutable/*"],
  shellPaths: ["/", "/browse", "/settings"],
  requestUpstream: import("./app.js").then((m) => ({ handler: honoUpstream(m.app) })),
});
```

It owns six things: stripping the `/apps/<appId>` mount prefix (and treating the
bare prefix and its trailing-slash spelling as your app root), converting API
Gateway v2 events to and from web `Request`/`Response`, carrying cookies across
that conversion in both directions, serving your declared paths from a staged
directory with MIME resolution, refusing a path that escapes that directory, and
answering `immutable` for content-addressed assets and `must-revalidate` for
everything else. Every static response carries an `ETag`, so a browser
revalidates an unchanged file with a `304` instead of downloading it again. It
composes with `createLambdaEntry`, so adopting it gets you the INIT guarantee
without having to know the invariant exists.

The local surface serves the same files through the same responder.
`serveLocal` from `@starkeep/app-client/local` takes the static options above
and answers static paths ahead of your routes, which is where the cloud adapter
serves them (§4 shows the call). An app that builds its own server mounts
`serveStatic` from `@starkeep/app-client/hono`, the same responder as Hono
middleware, after `localSurfaceGuard()` and ahead of its routes. Probe's
`test-apps/probe/src/serve.ts` passes the static options to `serveLocal`.
Build those options in one module that the local entry and the cloud entry
both import, as the example app's `web/src/server/static-options.ts` does, so
the two surfaces cannot disagree about which paths are files.

`requestUpstream` hands your handler a web `Request` and the app-relative path.
`honoUpstream` rewrites the request's URL to that path before Hono routes it, so
**your routes never name the mount**, and one route table matches locally and
under `/apps/<appId>` in the cloud. When you need the origin-facing prefix, to
build an absolute redirect or print a link, call `appBasePath()`; nothing
derives the prefix from a request. Pass `upstream` instead of `requestUpstream`
only for a server half that emits a Lambda handler and cannot speak `Request`;
no Starkeep app does today.

The platform reserves two prefixes for build output:

- **`/_immutable/*`** holds content-addressed files, whose bytes never change
  at a given name. Responses say `max-age=31536000, immutable`. Set Vite's
  `build.assetsDir` to `_immutable` and pass the prefix as `immutablePaths`.
- **`/_static/*`** holds files with stable names, such as Flutter's
  `main.dart.js` or a font a stylesheet names. Responses say `max-age=0,
must-revalidate` with an `ETag`, so a browser revalidates each one and gets a
  304 when the file has not changed.

In the cloud, CloudFront serves both prefixes from the platform's app assets
bucket, and no request for them reaches your Lambda. The files therefore cost
no Lambda concurrency and have no size limit. At install, the platform copies
the files under `<bundleAssetsDir>/_immutable/` and `<bundleAssetsDir>/_static/`
that `staticAssetPaths` declares out of your `dist.zip` into the bucket. An
undeclared file stays out of the bucket, because the bucket serves anyone,
signed in or not. Locally, `serveStatic` answers the same paths with the same
headers. The manifest schema refuses a handler that declares
`staticAssetPaths` without a `bundleAssetsDir`.

Two settings name your build output, and they answer different questions:

- **`bundleAssetsDir`**, in the manifest, names the directory inside
  `dist.zip`, such as `"assets"`. The installer reads it before anything runs,
  to copy the S3-served files and to check file sizes.
- **`assetsDir`**, passed to `createWebAppHandler` or `serveStatic`, is where
  your running server reads files on disk, as a path or a `file:` URL. In the
  cloud it points at the same directory as `bundleAssetsDir`, unpacked beside
  your handler. Locally it points wherever your build writes, which is often a
  different directory.

Both prefixes are public. CloudFront serves them to anyone who has the URL,
signed in or not. Keep secrets out of build output: an API key, a token or a
private configuration value belongs in the server half's `env` or behind a
route that checks the session, never in a file under either prefix.

An update keeps the previous deployment's `/_immutable/` files in the bucket,
so a tab opened before the update still loads the hashed files its page names.
The update after that removes them. A `/_static/` file keeps its name across
deployments, so the update overwrites it in place, and an open tab gets the new
bytes on its next request. The installer uploads the files before it updates
the Lambda, so `/_static/` changes slightly before the shell does. Keep a
stable-named file compatible with the shell before it, or move it to
`/_immutable/` with a hash in its name.

`immutablePaths` is required and has no default. A default would decide your
cache headers for you, and a path cached forever by mistake stays wrong at the
edge until its TTL expires. Pass `[]` for a build that hashes nothing.

An app whose browser half is a bundler-built SPA also passes `shellPaths` — the
client routes the router owns — and the adapter answers each of them with
`index.html` from disk, ahead of your server half. Those paths are declared
rather than inferred for the same reason `staticPaths` is.

`staticPaths` comes from the manifest rather than from a hand-written predicate,
because **the static branch runs before your own gate**. Anything it answers is
answered anonymously, which makes the list an enforcement bypass by
construction. Declare it as `staticAssetPaths` on the handler:

```jsonc
"publicPaths": ["/", "/_immutable/*", "/manifest.webmanifest", "/sign-in", "/api/session/*"],
"staticAssetPaths": ["/_immutable/*", "/manifest.webmanifest"]
```

The manifest schema refuses a `staticAssetPaths` entry that `publicPaths` does
not already cover, so a path your bundle serves from disk can never be one the
manifest failed to declare — or, equivalently, one the gateway refuses while
your bundle stands ready to serve it.

#### Build tools that emit stable names

A build tool that cannot hash its output's names puts that output under
`/_static/`, and keeps the shell at the app's root. Two common setups:

- **Vite.** Hashed output goes to `_immutable/` through `build.assetsDir`.
  Files in Vite's `public/` directory keep their names, so put them in
  `public/_static/`, and Vite copies them to `<outDir>/_static/`.
- **Flutter.** Build with `flutter build web --base-href
"$STARKEEP_APP_BASE_PATH/"`, so the page resolves relative URLs against the
  app's root on either surface. Move everything in `build/web/` except
  `index.html` into `_static/`. In a custom `web/flutter_bootstrap.js`, pass
  `entrypointBaseUrl: "_static/"`, `assetBase: "_static/"` and
  `canvasKitBaseUrl: "_static/canvaskit/"` in the `config` object of
  `_flutter.loader.load()`, and point `index.html`'s script tag at
  `_static/flutter_bootstrap.js`.

Declare the prefix in both lists, and name the directory:

```jsonc
"publicPaths": ["/", "/_static/*", "/sign-in", "/api/session/*"],
"staticAssetPaths": ["/_static/*"],
"bundleAssetsDir": "assets"
```

#### Limits on what your Lambda can return

Every request that does not hit the CloudFront cache reaches your Lambda through
API Gateway, and these limits apply to each one:

- **Response size:** 6 MB per response. The adapter base64-encodes a binary
  body, so the largest binary response is about 4.5 MB. The installer refuses a
  bundle whose Lambda would serve a static file over 4 MB, and names the file.
  Move such a file under `/_static/` or `/_immutable/`.
- **Request size:** 6 MB per request body, with the same base64 cost for a
  binary upload.
- **Time:** API Gateway ends any request that runs longer than 30 seconds,
  whatever your handler's `timeoutSeconds` says.
- **Concurrency:** every running request counts against one Lambda concurrency
  pool per AWS account and region, which every app in the deployment shares. A
  new AWS account usually starts at 10 concurrent executions, although AWS's
  documented regional default is 1,000. Ask AWS to raise the limit through a
  Service Quotas request in the AWS console. AWS also raises the limit over time
  as the account's usage grows. A request through the app's signing proxy holds
  two executions, one for the app and one for the data server, so a page that
  sends a dozen requests at once can exhaust a limit of 10 by itself. API
  Gateway answers each request over the limit with a 503. Limit how many
  requests your page sends at once, and retry a throttled request after a short
  wait. A 503 or 429 means the work never started, so a retry is safe even for
  a write. One 503 is different: API Gateway's own `execute-api` address answers
  503 when a request runs longer than 30 seconds, and the write may still
  happen. Your app's public address answers 504 instead. The data server also
  answers 503 when it cannot connect to its database and your request has
  written nothing. That answer can carry a `Retry-After` header. A 500, 502 or
  504 can follow a write that already happened, so do not retry those blindly.
  The example app's `web/src/browser/request-gate.ts` does both.

Keep large bytes off the Lambda path:

| Bytes                                              | Where they belong                | How the browser gets them                                                                 |
| -------------------------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------- |
| Build output: code, WebAssembly, fonts, models     | `/_immutable/` or `/_static/`    | CloudFront serves each file from S3, with no Lambda and no size limit                     |
| A person's common data                             | Common records with files (§5)   | `POST /files/presign` to upload, a signed file URL to download                            |
| App-private bytes that the app or a person creates | `appSpecificSyncable.files` (§6) | `POST /app-data/files/presign` to upload, `GET /app-data/files/<subKey>` for a signed URL |
| A large result your server half computes           | `appSpecificSyncable.files` (§6) | Write the file, then answer with a signed URL instead of the bytes                        |

App-private storage holds data. Do not use it for files that ship with your
build: every node syncs every app-private file and keeps it, an uninstall that
keeps data keeps those files too, and each fetch needs a fresh signed URL.

What is still yours: which bundler and server library (the platform's answers
are Vite and Hono, and neither is enforced), the build command that produces
your output, native dependencies, any handler beyond the shell, and which of
your public paths are files on disk rather than routes your server answers.

### 7b. Serving outside clients (MCP, scripts)

An outside client is a program outside Starkeep that acts for one user: Claude
Code, Claude Desktop, a script. It has no browser session. Serve it from a
route declared `"auth": "delegated"`:

```jsonc
"routes": ["GET /", "ANY /{proxy+}", { "route": "POST /mcp", "auth": "delegated" }]
```

An outside client gets a token in one of two ways:

- **OAuth.** A hosted connector, such as a claude.ai custom connector or a
  ChatGPT connector, and Claude Code sign in by themselves. The user adds
  your route's CloudFront URL, such as `https://<your domain>/apps/<appId>/mcp`,
  as the server URL, with no header. The client finds the platform's sign-in
  from the 401 your route answers, sends the user through sign-in and a
  consent page, and keeps a fifteen-minute token that it renews. Your app
  needs no code for this beyond passing the request to `delegationRefusal`,
  as below.
- **A pasted token.** For a script, or a client without OAuth, the user
  creates a token on the platform's consent page and picks `read` or
  `readwrite` and an expiry. Link to that page from your app: the runtime
  config's `connectUrl` (§3) names it, with your app id filled in. The outside
  client sends the token as `Authorization: Bearer skd_…` to your route's
  CloudFront URL.

The user lists and revokes both kinds on the page the runtime config's
`connectionsUrl` names. The links name the gateway's execute-api address,
which forwards the browser to `connect.<domain>` on a cloud with a custom
domain. Neither page answers on CloudFront, so take the links from the runtime
config rather than from `apiGatewayUrl` or the page's own origin.

In the handler, ask the platform who is calling and forward the token on every
data call:

```ts
import { delegationRefusal, signedFetch, verifyDelegation } from "@starkeep/app-client";

app.post("/mcp", async (c) => {
  const who = await verifyDelegation(c.req.raw);
  if (!who) return delegationRefusal(c.req.raw);
  const res = await signedFetch(creds, "/app-data/db/notes", { delegation: who.token });
  // …
});
```

Mount the route before any gate that expects a session cookie, such as
`honoOriginGate`, because an outside client never holds one. Probe's
`test-apps/probe/src/mcp.ts` is a complete example.

Pass the request to `delegationRefusal`, so its 401 says
`error="invalid_token"` for an expired token, which tells an OAuth client to
refresh. The client finds where to sign in on its own: the platform serves the
route's metadata at a well-known location on whichever of the deployment's
host names the client called.

Forwarding the token to the platform is safe here, and only here. The MCP
specification forbids a server to pass a client's token to an upstream API,
because the upstream would then trust a token meant for someone else. The
platform's data server belongs to the same deployment that issued the token,
checks that the token names your app, and requires your app's signature beside
it. Never forward the token to any other service.

What the platform enforces on every data call the route makes:

- **The mode.** A `read` token reads and writes labels. A `readwrite` token
  also writes records, files, metadata and rows, and deletes by tombstone
  only: a record moves to the Trash, and a row becomes a tombstone. No token
  erases a file's bytes, takes a record back from the Trash, thaws archived
  bytes, syncs or publishes a public link. Your app's grants still apply: the mode narrows them and never
  widens them.
- **Revocation and sign-out.** An expired token is refused at once, and a
  revoked one within a minute. "Sign out all devices" and "Disable" end the
  token within one fifteen-minute ID-token lifetime. Removal from
  `starkeep-users` ends its access to common data in the same time, and all of
  its access when your app is not on the account's list.

On the local surface, `verifyDelegation` admits any loopback caller with full
app power and no token, as your app's own pages are admitted. A local endpoint
therefore grants full app power to any process on the machine.

### 7c. Background jobs (cloud target only)

A background job is work your app runs for one user without the user's
browser: a nightly sync from another service, a weekly summary. Declare each
job in the manifest. Each user turns each job on separately, on a platform
consent page, and the platform then runs the job for that user in the cloud.

```jsonc
"protocolMinVersion": "1.1.0",
"targets": ["local", "cloud"],
"infraRequirements": {
  "compute": { "enabled": true, "handlers": [{ "name": "api", "handler": "index.handler" }] },
  "jobs": [
    {
      "name": "sync",
      "handler": "api",
      "mode": "readwrite",
      "defaultTime": "06:30",
      "description": "Pulls yesterday's workouts from your provider."
    }
  ]
}
```

- `name` is a lowercase name of at most 32 characters.
- `handler` names one of your compute handlers, which the platform invokes to
  run the job.
- `mode` bounds each run, as an outside client's mode does (§7b): `read` reads
  and writes labels, and `readwrite` also writes and tombstones.
- `defaultTime` is the time of day the consent page offers first, in the
  user's own time zone. `null` offers "Only when I ask" first.
- `description` is the one sentence the consent page shows.

An app with jobs needs `protocolMinVersion` `1.1.0` or later, compute and the
`cloud` target. An app may declare up to eight jobs.

**Turning a job on.** Call `listJobs` from your server with the user's token.
Each job carries the user's state and the consent page's address. Send the
browser to `jobConsentUrl(job, { timeZone, returnTo })`, with the browser's
zone from `Intl.DateTimeFormat().resolvedOptions().timeZone` and a path in
your app to return to. The user signs in, picks a time or "Only when I ask",
and follows the page's link back to your app. The job stays on until the user turns it off on
the connections page or signs out everywhere.

```ts
import { jobConsentUrl, listJobs, runJobNow } from "@starkeep/app-client";

const { cloudRequired, jobs } = await listJobs("my-app", { userToken });
const sync = jobs.find((j) => j.name === "sync");
const link = sync && jobConsentUrl(sync, { timeZone, returnTo: "/apps/my-app/settings" });
// "Sync now": queues one run through the platform, as a scheduled run does.
const started = await runJobNow("my-app", "sync", { userToken });
```

`runJobNow` answers `{ ok: false, code: "running" }` while a run is under way,
and `code: "not-enabled"` until the user turns the job on. A job's
`attention` says why it needs the user: `failed` after a failed run,
`signed-out`, `no-library`, `no-app-access` or `needs-consent`. `no-app-access`
means that the user's account may not use the app. `no-library` comes from an
earlier version of the cloud and means that the account had no common data.
`needs-consent` means that your app dropped the job or asked for a wider mode
since the user turned it on. A stopped job waits until the user turns it on
again.

**Running a job.** The platform invokes your handler with
`POST /apps/<appId>/_starkeep/jobs/<name>` and the body
`{ job, runId, trigger, scheduledFor }`. Mount the route ahead of any session
gate, because a run holds no session cookie. Check the run with `verifyJob`,
and forward its token on every data call:

```ts
import { jobRefusal, signedFetch, verifyJob } from "@starkeep/app-client";

app.post("/_starkeep/jobs/sync", async (c) => {
  const run = await verifyJob(c.req.raw, "sync");
  if (!run) return jobRefusal();
  await signedFetch(creds, "/app-data/db/workouts", {
    method: "POST",
    body: JSON.stringify({ row: { workout_id: "w1", source: "garmin" } }),
    headers: { "Content-Type": "application/json" },
    delegation: run.token,
  });
  return c.json({ message: "3 new workouts" });
});
```

Answer 2xx when the run succeeded. The `message` in a JSON answer shows beside
the run on the connections page and in `listJobs`. Any other answer, a thrown
error or a timeout counts as a failed run. Keep a run within the handler's
`timeoutSeconds`. A job's handler may declare at most 840 seconds, so the
platform has time to record the run's outcome.

What the platform guarantees:

- **One run at a time.** A run holds a lease on the user's enrollment, so two
  runs of one job for one user never overlap, including a scheduled run and
  "Sync now". A credential that its provider rotates on every use stays
  intact.
- **A token for one run only.** The run's token works only until the run
  ends. It never opens a route declared `auth: "delegated"`, and
  `verifyDelegation` refuses it.
- **Pacing.** The platform runs at most two jobs at once across the
  deployment and wakes every five minutes, so a run may start up to five
  minutes after its time.
- **Not in the gateway.** The gateway answers any outside request to
  `/_starkeep/` with a 404, so nobody but the platform reaches your job route.

On the local surface no job runs. `verifyJob` refuses every request, and
`listJobs` and `runJobNow` answer `cloudRequired: true`, so your app can tell
the user that background jobs need a cloud. The example app's two jobs are the
ones to copy. `digest` runs in `readwrite` mode and writes a new file.
`keywords` runs in `read` mode, reads each new file's text, labels the file,
and leaves a flag so that the next run picks up where this one stopped.
`example-app/web/src/server/jobs.ts` holds both routes and the routes the page
calls to list each job with its consent link and to run it. The user turns a
job on at the platform's consent page, not through the app. Probe's
`probe-tick` is the fixture the platform's own suites run.

### 7d. Third-party credentials (cloud target only)

A job that syncs from another service needs the user's credential for that
service: an API key, or a refresh token the service rotates on every use.
Keep it in the platform's credential vault, not in your app's rows. Rows sync
to every device and any reader of the rows could fetch the value, while the
vault keeps one encrypted secret per user in the cloud, where only your jobs
read it.

- **Storing.** Your server calls `putSecret(appId, name, value, { userToken })`
  with the value the user typed. `listSecrets` returns names and times, and
  `deleteSecret` removes one.
- **Reading.** Only a run of one of your jobs reads a secret, for its own user:
  `readSecret(appId, name, { delegation: run.token })`. The browser never reads
  a secret back, so a page can show "connected" but never the credential.
- **Rotating.** A run writes the provider's new value with
  `putSecret(appId, name, value, { delegation: run.token })`. One run of a job
  holds the user's lease at a time (§7c), so a rotated token never meets a
  second run holding the old one.

```ts
import { putSecret, readSecret } from "@starkeep/app-client";

// The settings page's "Connect Peloton": your server, with the user's token.
await putSecret("my-app", "peloton", refreshToken, { userToken });

// In the job's route, with the run's token.
const current = await readSecret("my-app", "peloton", { delegation: run.token });
if (current.ok && current.value) {
  const next = await refreshWithPeloton(current.value);
  await putSecret("my-app", "peloton", next.refreshToken, { delegation: run.token });
}
```

A name is lowercase letters, digits, `_` and `-`, at most 64 characters, and a
value holds at most 4,096 bytes. Uninstalling your app deletes every user's
secrets for it. On the local surface every call answers `cloudRequired: true`.
The example app's `digest` job stores, rotates and deletes a provider token
this way.

### 7e. Public sites (cloud target only)

A public site is a folder of static files that anyone on the internet can
read without signing in, such as a project page or a documentation site. Your
app ships the folder in its bundle and names it in the manifest:

```json
"infraRequirements": {
  "publicSite": { "bundleDir": "site" }
}
```

The cloud install copies every file under `site/` in `dist.zip` to the app
assets bucket, and CloudFront serves the folder at
`https://<deployment>/sites/<appId>/`. The folder must hold an `index.html`
at its root, or the install stops before it changes anything.

- **No Lambda.** S3 answers every visit, so visitors never spend the
  deployment's Lambda concurrency, and a site-only app may declare no compute
  at all. Such an app still needs a `bundle` command that writes `dist.zip`.
- **A folder of its own.** The site's folder and a handler's `bundleAssetsDir`
  may not be, or hold, one another. With `compute.enabled: false` the install
  copies the site alone and ignores every handler's build files.
- **Addresses.** A path ending in `/` serves that folder's `index.html`.
  `/sites/<appId>` redirects to `/sites/<appId>/`. A folder named without its
  slash, such as `/sites/<appId>/about`, answers a small page that the
  installer writes, which moves the browser to `about/`, so relative links in
  the folder's page resolve inside it. Any other path serves the file of that
  name, with or without an extension, and a missing file answers 404 with
  S3's plain page.
- **Content types.** A file's extension names its type. A file with no
  extension serves as text when its contents are UTF-8 text, so a browser shows
  `LICENSE`, and as bytes otherwise, which a browser downloads.
- **Caching.** Every site file revalidates on each load, so a reinstall shows
  the new version within seconds. A page that the new version no longer holds
  stops loading at once.
- **No member data.** The site is built before install, so it can never show a
  member's data. Keep it that way: never write a member's data into the
  folder, and never ship a secret in it.
- **Sandbox.** The site shares the deployment's hostname with every member's
  cloud apps, so each response carries a `Content-Security-Policy: sandbox`
  header. The browser then runs the page as a website of its own: its script
  cannot read what members' apps keep in the browser, and its requests carry no
  member's sign-in. Scripts, forms, pop-ups, downloads and links work, and the
  page can fetch the site's own files. The page has no `localStorage`,
  IndexedDB, cookies or service worker, and reading `localStorage` throws, so
  wrap the read in `try`. An `<iframe>` of one of the site's own pages counts as
  cross-origin.
- **Turning the sandbox off.** A site that needs browser storage declares
  `"publicSite": { "bundleDir": "site", "sandbox": false }`. Its script then
  runs on the deployment's origin, beside every member's cloud apps, and can act
  as any signed-in member who opens the site. A script injection bug, such as
  one that writes a URL parameter into the page, would let a crafted link do the
  same. The install dialog says so, and adding the setting asks the operator for
  approval again. Turning the sandbox back on does not remove a service worker
  the site registered while it was off.
- **Consent.** The install dialog tells the operator that the app publishes a
  website, and admin-web's cloud card links the site. A local install publishes
  nothing.

Probe's `site/` folder is the smallest example.

### 7f. Offline

An offline-ready app keeps a copy of each member's data in each browser the
member uses it in. The app's pages then load, read and write with no network,
and the copy syncs its waiting changes when the network returns. Three pieces
make an app offline-ready: the manifest flag, the offline data client, and the
shell worker.

**The manifest flag.** The flag needs at least one table in
`appSpecificSyncable`, or a shared table with `"offline": true` ("Shared entries
offline" below), and the platform version that knows the flag:

```json
"protocolMinVersion": "1.2.0",
"infraRequirements": {
  "appSpecificSyncable": { "tables": [ ... ] },
  "offline": { "replica": true }
}
```

The cloud refuses a browser's copy for an installed app whose approved
manifest lacks the flag, whatever the page claims.

**The offline data client.** The page opens the client with the manifest it
bundles, and sends its data calls through the client's `fetch` instead of the
data proxy:

```ts
import { openOfflineData, registerShellWorker } from "@starkeep/app-client/browser";
import workerUrl from "@starkeep/app-client/browser/worker?worker&url"; // Vite's spelling
import manifest from "../starkeep.manifest.json";

const basePath = "/apps/dice";
void registerShellWorker({ basePath });
const data = await openOfflineData({ manifest, basePath, proxyPath: "api/local-data", workerUrl });
const res = await data.fetch("app-data/db/scores?select=id&limit=50");
```

The client refuses a manifest without the flag before it touches any storage.

**The shell worker.** The app's bundle script writes `shell-worker.js` into the
assets directory after the build, with the options it passes to
`createWebAppHandler`:

```js
import { writeShellWorker } from "@starkeep/app-client/web";

await writeShellWorker({ manifest, assetsDir, staticPaths, shellPaths });
```

The worker keeps the shell, every file under `_immutable/` and `_static/`, and
the other files `staticPaths` covers, up to 25 MB, and answers the app's client
routes with the kept shell. Data calls, the session routes and the sign-in page
always go to the network. Declare `/shell-worker.js` in the static handler's
`publicPaths` and `staticAssetPaths`. A new build reaches a member on the second
online visit. `registerShellWorker` registers the worker only in a browser that
keeps offline storage, so a private window never opens the app without its
data.

**What works offline.** The app's own rows, common records, labels and the shared
tables that you mark work offline. File bytes, MCP and the app's own routes stay
online-only.

**Shared entries offline.** Mark each table of `appSharedData` that the browsers of
your users may keep:

```json
"protocolMinVersion": "1.11.0",
"infraRequirements": {
  "appSharedData": {
    "tables": [ { "name": "todos", "changeBy": "everyone", "offline": true, "columns": [ … ] } ]
  },
  "offline": { "replica": true }
}
```

The install dialog names each marked table. On the shared address it adds that other
apps there can read the copy.

Your page then calls the functions for shared entries itself, and names the client
of `openOfflineData` as the caller:

```ts
import { addSharedEntry, listSharedEntries } from "@starkeep/app-client/browser/shared-data";

await data.ready;
const caller = { copy: data };
const todos = await listSharedEntries("league", "todos", caller, { order: [{ col: "title" }] });
await addSharedEntry("league", "todos", { id: crypto.randomUUID(), title, done: false }, caller);
data.onEntries(() => render());
```

- The functions, their options and their refusals are the ones of your app's server.
  The new `reason` `not-stored` says that the browser could not keep the change, as
  on a full disk.
- `data.ready` settles when the copy answers, or when the page has none for now. A
  call that no copy answers goes to the app's data proxy, so mount the proxy.
- `data.userId` names the signed-in person, as `created_by` names an author.
- `data.onEntries` calls back after each change of an entry or a name, from this
  tab, another tab or the cloud. Read the entries again and draw them.
- A change shows at once, and the cloud judges it later. `listRefusedChanges`
  answers each change that the cloud did not take, with its values and a `code`, and
  the entry shows the cloud's values again. Show the list, and call
  `removeRefusedChange` after the person read a message. When the person's session
  ends by itself, the list is there again after the same person signs in. A sign-out
  deletes the list with the copy. The code `after-deletion`
  says that somebody deleted something before the change. For a changed entry, this is
  mostly the entry itself. The code can also come for a new entry that belongs to
  something deleted, so do not write that the new entry was deleted. The code
  `parent-deleted` comes for an entry whose table declares `belongsTo`.
- A copy syncs at the opening, two seconds after a change and when the person returns
  to a tab. An app that keeps shared entries alone sends nothing else, so an open page
  shows another person's change at the next return. `data.sync()` runs a sync for a
  refresh button, also from a second tab.
- The entries leave the browser when the person may no longer use the app, signs out,
  or when another person signs in.
- Files need your app's server and a connection. Call `data.sync()` before a route of
  your server that reads an entry which the person may just have changed, and again
  after a route that changes one. Go on when the answer is `complete`. With any other
  answer, the cloud may not have the change yet.

**Groups offline.** Mark a table with `"in": "groups"` in the same way. Each browser then
keeps the entries of the groups that its person may read, and the same module exports the
functions for groups:

```ts
const mine = await listGroups("my-app", { copy: data });
const tasks = await listSharedEntries("my-app", "tasks", { copy: data, group: project });
```

- `listGroups`, `listEntriesOfAllGroups`, `listPeople` and every call for the entries of a
  group work without a connection. The list, the rights and the names are the ones of the
  last sync.
- `createGroup`, `setGroupMember`, `removeGroupMember` and `deleteGroup` go to your app's
  data proxy and throw without a connection. The copy syncs two seconds after such a call,
  and `data.onEntries` then tells your page to read the list again. Until then, the call's
  own answer knows more than the list.
- A new group appears in `listGroups` once all of its entries have arrived, so an open
  group is never half loaded.
- When the owner takes the person off a group or deletes it, the next sync removes the
  entries of the group from the browser, with the changes that waited. Every other group
  stays. No message names these changes, because the person may read the group no longer.
- When the person may only read a group by now, `listRefusedChanges` names each change
  that the cloud had not taken before, with the code `read-only`. Name the group in the caller: each group has a list of
  its own.

`test-apps/league` is the worked example.

**Statuses.** `data.status` tells the page what the member has, and
`data.onChange` reports each change:

- `offline-ready`: the copy is open and syncing. Show `data.pendingChanges()`
  while it is above zero, so the member knows what has not reached the cloud.
  The status stays while syncs fail, as on a computer whose clock is off by more
  than five minutes. `data.sync()` then answers `failed`, and the changes wait.
- `online-only`: this browser holds no copy, and every call goes to the cloud.
- `storage-unavailable`: the browser refused offline storage, as some private
  windows do. Every call goes to the cloud while the network is up.
- `signed-out`: the member's session ended, or another member signed in to the
  app in this browser, and the browser holds the member's copy. Navigate to
  `<basePath>/sign-in` at once, because the page still shows the member's data.
  The waiting changes stay in the copy and sync after the member signs in again.
  The worker never hides the sign-in page, so this works with a cached shell.
- `refused`: the cloud refused waiting changes, as it refuses a change the
  app's access forbids. The changes stay in the copy. Missing common data alone
  causes this status only while a change to a common record waits, and the app's
  own rows still sync.

**Signing out.** `data.signOut()` sends the waiting changes, ends the member's session
with the app through `POST /api/session/sign-out`, and then deletes the member's copy and
key. Its answer tells the page what to do:

| Answer                        | What happened                                                                                           | What the page does                                                                                    |
| ----------------------------- | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `wiped: true`                 | The session ended, and the copy is gone.                                                                | Visit `signOutUrl`, or `<basePath>/sign-in` without one. The next sign-in then asks for the password. |
| `refused: "no-connection"`    | The app's server did not answer. The member stays signed in, and the copy and the waiting changes stay. | Show "You need a connection to sign out."                                                             |
| `wiped: false`, `pending` > 0 | The cloud did not take `pending` changes. The member stays signed in, and the copy stays.               | Ask the member, then call `signOut({ discardPending: true })` to give the changes up.                 |
| `wiped: false` otherwise      | The browser could not open or delete the copy.                                                          | Ask the member to try again.                                                                          |

An app must show the refusal, because the next person at this browser would otherwise
find the app signed in. When only the server's answer got lost, the next sync or the next
page finds the session ended, and the status becomes `signed-out`. `test-apps/league`
shows a sign-out button that handles each answer.

`pending` also counts each change on the list of `listRefusedChanges`, because the list
goes with the copy. `removeRefusedChange` takes a change off the list. An app that never
shows the list asks the member at the sign-out, and `discardPending` then ends the session.

An app that calls `POST /api/session/sign-out` itself after `signOut()` checks `wiped`
first. Without `wiped`, the call would end the session beside a copy that stays.

**The opening.** In a browser that the person used before, the client shows the copy
together with the session's answer, or after one second without an answer. When a late
answer names another person or nobody, the client closes the copy, and the status
becomes `signed-out`. In a new browser, the client waits five seconds for the session,
and then works online. Its copy opens without a reload when the answer comes within a
minute.

**Change notices.** The copy syncs when it opens, when the network returns,
two seconds after a local change, and every minute while a tab of the app is
visible. When the cloud offers change notices, the copy instead holds a
WebSocket connection to the cloud's notice endpoint while a tab is visible, and
syncs a moment after another device's change reaches the cloud. It then syncs
every minute only while the last sync did not finish or a change still waits.
The app needs no code for notices. The copy's worker opens the connection, so
the content security policy on the response that serves the worker's script
decides, not the page's own. An app that sets a policy on that response must
allow the connection, on the shared address and on the app's own address:

```
connect-src 'self' wss://*.iot.<region>.amazonaws.com
```

`<region>` is the cloud's region. Without the allowance the browser refuses
the connection, and the copy keeps its one-minute rounds.

**Eviction.** A browser may delete the copy under storage pressure. The client
asks the browser to keep it and reports the answer in `data.persisted`. Safari
may delete a site's data after seven days without a visit, together with the
worker and its kept files; an app added to the home screen on an iPhone keeps
its data. Tell iPhone members to add the app to the home screen, and keep the
waiting count visible. While a change waits and `data.persisted` is false, ask the
member to connect soon.

**Own address or shared address.** Every app on the shared address shares one
browser origin, so any app there can read another app's copy, and the install
consent says so. An app on its own address, `<appId>.<domain>`, has an origin
of its own. A move to the shared address asks the cloud operator first.

**Moves between addresses.** When the cloud operator moves an app, a member's
browser keeps the copy on the old address. On the member's next online visit
there within 30 days, the worker shows a moving page, sends the waiting
changes from the old address, deletes the old copy and lands on the same page
at the new address. A member whose session on the old address ended signs in
there first. The app needs no code for a move.

### 7g. Views of a member's library (cloud target only)

A member can let another member of the same cloud view the own library in your
app, and change nothing. The manifest lists what such a view opens:

```json
"protocolMinVersion": "1.3.0",
"infraRequirements": {
  "libraryViews": {
    "consent": { "library": "recipes", "extras": "notes and collections" },
    "labelKeys": ["collection"],
    "tables": [
      { "name": "notes", "columns": ["record_id", "text"], "recordColumn": "record_id" },
      { "name": "collections", "columns": ["id", "title"], "onlyWhere": { "deleted": false } }
    ]
  }
}
```

- **Records.** A view opens the originals in the categories of `fileAccess`, with their
  metadata and stand-ins. A child record opens only with your app's label key
  `derived`, such as a poster. Every other child, such as a crop, stays closed.
- **`tables`** names tables of `appSpecificSyncable` and the columns that the
  viewer may read. List the table's key. Leave out each column that the member
  would not expect another person to read. `onlyWhere` limits the rows. With
  `recordColumn`, one request reads the row of one record. The column must be
  the table's only key, and `onlyWhere` cannot name it.
- **`labelKeys`** names keys that `infraRequirements.labelKeys` declares.
- **`consent`** holds two short texts for the install dialog, such as "People whom
  you let view your recipes also see notes and collections." The dialog prints the
  kinds of files from `fileAccess`, such as "Files: images", and the exact tables,
  columns and labels below the sentence. `extras` is required with a
  table or a label key, and refused without one.

An update that adds to the list opens the addition to people who already have a
view. The install dialog tells the operator so. An update that removes something
closes it within two minutes. An update without `libraryViews` closes every view
and deletes none, so a later version with a list opens them again. The dialog of
that version tells the operator when a view remains.

Your app's server sends these requests to the cloud data server, below
`/apps/<appId>/data/library-views`. Only a server with a signed-in member
reaches them. A computer, a phone, an offline copy, an outside client and a job
do not.

| Request                        | Answer                                                                                                                  |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `GET /`                        | `given: [{ id, viewerEmail, expiresAt }]` and `received: [{ id, ownerEmail }]`. A link that waits has no `viewerEmail`. |
| `POST /`                       | `{ id, code, expiresAt }`. The code appears only here, works for one person and lasts seven days.                       |
| `POST /accept` with `{ code }` | `{ id, ownerEmail }`. An unknown, used or expired code gives 404, and the member's own code gives 409.                  |
| `DELETE /<id>`                 | Ends the view or takes the link back, for either person.                                                                |
| `GET /<id>/records`            | A page of the library, as `GET /data/records`, with fewer parameters.                                                   |
| `POST /<id>/records/changes`   | What changed, as `/data/records/changes`.                                                                               |
| `POST /<id>/records/file-urls` | Links to files, as `/data/records/file-urls`. A link lives one hour at most.                                            |
| `GET /<id>/app-rows/<table>`   | Rows of a listed table. A table with `recordColumn` takes `?record=<id>`, and any other table takes `page_token`.       |

A view that ended, and one that never existed, answer 404 with the code
`NO_LIBRARY_VIEW`. A `since` value belongs to one library, so keep the values of
the member's own library and of each view apart. A parameter outside the closed
list answers 400.

Build the page with these rules:

- Put the code behind `#` in the link, so no server log holds it. The sign-in
  leaves your page, so store the code in `sessionStorage` first.
- Accept only after a click. An opened link alone must change nothing.
- Show no control that writes, because every write in a view fails.
- Keep both libraries apart in each cache. The same file has the same record ID in
  both.
- Show the member who views the library, and offer to end the view.

Photos is the worked example.

### 7h. Public links

An app whose manifest declares `infraRequirements.publicSharing` manages a
member's public links through `/data/public-shares`. The links live in the
cloud, and the local data server forwards the requests there.

Each answer to a list, a creation or a change carries `mainBaseUrl`, the
cloud's main address: the custom domain once the cloud answers there, and the
cloudfront.net address otherwise. Build a link from `mainBaseUrl`, such as
`<mainBaseUrl>/public-shares/<linkToken>/file/<title>`, and not from the
address of your page or of the sign-in. The platform reads nothing from the
title. Write a hyphen for each slash, backslash and percent sign in it, because
the cloud refuses some addresses that hold one. Read the field again with each
list, because the cloud operator can change the domain. An older cloud leaves
the field out, and so does a cloud that cannot read its address at the moment.
Fall back to the address your app knows then.

A link can carry a preview picture, which a chat app shows beside the link's
title. Your app makes the picture and sends it as `preview` with the creation:

```json
{
  "recordId": "<the record that the picture shows>",
  "bytes": "<the picture as base64>"
}
```

- The picture is a JPEG or a PNG of at most 600,000 bytes, and at most 1,200
  pixels wide and high.
- The file holds the picture alone. The cloud refuses a file with EXIF, XMP, a
  colour profile, a text, a thumbnail or anything after the picture's end, so
  convert the picture to sRGB and write no metadata.
- A refused picture never stops the creation. The answer then holds the link,
  and the reason as `previewError`.

Each link in an answer names its picture as `preview`, with `recordId` and
`version`, or `null` when the link has none. Compare `recordId` with the record
that the link should show, and send a new picture when they differ. A record's
content never changes, because a changed file is a record of its own. An older
cloud leaves `preview` out. Send no picture as a change then.

To change the picture, send `PATCH /data/public-shares/<id>` with `preview`, or
with `"preview": null` to remove it, and with `seenPreviewVersion`, the version
that your app last read or `null` for none. When another device came first, the
answer is 409 with the code `PREVIEW_CHANGED` and the link as it is, and nothing
changed.

Anyone with the link reads the picture at
`<mainBaseUrl>/public-shares/<linkToken>/preview/<version>.jpg`, or `.png`,
while the link opens and the record still belongs to it. Name the current
version, because a chat app keeps a picture by its address. The cloud answers
any version with the current picture, up to a minute old.

#### The page that a link opens

A visitor opens a link at `<mainBaseUrl>/apps/<appId>/p/<linkToken>`. Your app
supplies the page, and the page's script reads the link's items. Name the page's
file in the manifest, and the cloud writes the link's title and picture into its
head for chat apps:

```json
"protocolMinVersion": "1.8.0",
"infraRequirements": {
  "publicSharing": true,
  "publicLinkPage": "assets/index.html"
}
```

- The path names an HTML file in your `dist.zip`, of at most 100,000 bytes. The
  file holds exactly one `<title>`, without attributes and in the `<head>`. The
  cloud replaces this title with the link's title and its `og:` tags.
- The page loads its scripts as files from the cloud's own address. The cloud
  sends `Content-Security-Policy: script-src 'self'; object-src 'none';
base-uri 'none'` with the page, so an inline script, an `onclick` attribute, an
  `eval` and a script from another address do not run. An install refuses a page
  with an inline script or a script from another address. A style block works.
- Your app still answers `/p/*` itself, as a page without the title, and lists
  the path in `publicPaths`. The visitor gets this answer when the cloud has no
  page of the app stored.
- When the cloud data server fails, or an upgrade changes the cloud's stored
  data, the visitor gets an error from the cloud, or the copy that the edge still
  holds. The edge keeps such an error for up to ten seconds.
- A link that shows nothing opens the same page unchanged, with status 200. The
  page's script learns the reason from the items.

The edge takes every address of your app that ends in `/p/` and exactly 22
characters for the page of a link, with or without the field. Such an address
answers only `GET` and `HEAD`, reads no cookie and drops the query, and a copy
stays at the edge for up to a minute. The edge answers 404 when the 22
characters are no link token, such as `/p/settings/notifications`, or when
another path stands before `/p/`. Keep other pages and routes away from such
addresses.

### 8. Sign-in (cloud target only)

A person signs in to a cloud app on the platform's managed login page, never on
a form your app draws. Your app never receives a password: a password a cloud
app held would sign in to every other app too. The platform runs the sign-in
flow and sets the session cookies. Your app supplies four small pieces, and the
example app's `web/src/server/app.ts` shows all four.

1. **A sign-in page at `/sign-in`.** `createSignInPage({ appId, appName })`
   from `@starkeep/app-client/auth` builds the whole page, including the
   session restore described below. Mount it with
   `app.get("/sign-in", () => signInPage())`, as Probe does. To draw your own
   page instead, mount it at `/sign-in` and follow the rest of this item. The
   page needs one form or link to
   `SIGN_IN_START_PATH` (`/auth/start`) from `@starkeep/app-client/auth`, with
   your app id as `app` and the path to return to as `return`. After the
   managed login page, the platform's `/auth/callback` sets two cookies scoped
   to your app's path. `sk_session` holds the refresh token and lasts weeks.
   `sk_token` holds an ID token and lasts about an hour. The page must first
   try `POST /api/session/refresh`, and return to your app when the refresh
   answers `signedIn: true`. The platform sends a browser to `/sign-in`
   whenever `sk_token` has expired, so about an hour after the last page load
   every signed-in person lands there with a live `sk_session`. Without the
   refresh, each of them goes back through the managed login. Show the button
   at once, and guard against a loop: a second visit within a few seconds of
   a successful refresh should show the button instead of refreshing again.
   The example's `restoreSessionScript` and Photos' `src/SignInPage.tsx` both
   do this.
2. **The session routes under `/api/session`.** Mount the routes that
   `createSessionRoutes({ appId })` from `@starkeep/app-client/auth` returns.
   `GET /api/session` reports who is signed in, with the member's id as
   `userId`; with `?include=access`, it also answers the app's installed
   `grants` and `labelKeys`, which the offline copy reads. `POST /api/session/refresh`
   trades `sk_session` for a fresh `sk_token`. `POST /api/session/sign-out`
   clears both cookies and names the platform's sign-out page for the browser
   to visit next. The offline copy calls it with the member's id, and a session
   of another member then stays and gets a `409`. `GET /api/session/token` hands the page a short-lived bearer
   token for a `jwt` route.
3. **`publicPaths` that cover both.** List `/sign-in` and `/api/session/*` in
   the handler's `publicPaths`, and `/starkeep-runtime-config` if your page
   reads it before sign-in. Otherwise the gateway refuses the requests that
   sign a person in. The example's `static` handler declares
   `"auth": "session"`, so the gateway's session authorizer checks `sk_token`
   on every other path.
4. **The origin gate.** `honoOriginGate({ publicPaths, signInPath: "/sign-in" })`
   from `@starkeep/app-client/hono` sends a navigation without `sk_session` to
   `/sign-in`, and answers any other such request with `401`. Read
   `publicPaths` from the manifest, as the example does, so that the gate and
   the gateway use one list.

None of this runs on the local surface. The origin gate is inert there,
`GET /api/session` reports no session, and the signing proxy exempts local
callers (§4).

**The sign-in page must live at `/sign-in`.** The platform's CloudFront
distribution runs a viewer-request function, `signed-out-redirect` in
`packages/admin-installer/src/builtin-programs/cloud-data-server-program.ts`,
in front of every app. The function sends a document navigation under
`/apps/<appId>/` that carries no `sk_token` to `/apps/<appId>/sign-in`, before
the request reaches your Lambda. The path is fixed, so a sign-in page anywhere
else is unreachable for a signed-out visitor. The function does not read your
`publicPaths`, so a signed-out navigation to a page your manifest declares
public lands on sign-in too. The function leaves four kinds of request alone:

- a request that is not a navigation, so a fetch from your page still gets
  the gateway's `401` rather than an HTML page;
- the data-plane prefixes `/data`, `/files`, `/sync`, `/app-data` and
  `/health`, which signed-in devices call with a bearer token and no cookie;
- `/starkeep-runtime-config`;
- `/p/*`, the public-share viewer every app reserves, because a visitor
  holding a link has no session (§7h).

The redirect is an optimization, not a gate: it keeps signed-out traffic off
your Lambda, and the gateway origin stays directly reachable (§10).

The platform checks the page twice. Install refuses a manifest with a
`session` handler when no handler lists `/sign-in` in `publicPaths`. After a
cloud install, the post-install probe requests `/sign-in` and warns when the
page answers with an error status, such as the 404 of a page the bundle never
mounted.

**A session can expire while the page is open.** `sk_token` lasts about an
hour, and the gateway then refuses the page's requests with `401`. Call
`POST /api/session/refresh` once and retry the request. If the refresh fails
too, send the browser to `/sign-in`. Photos does this in
`photos/src/lib/data-client.ts`. The example app offers a **Refresh session**
button instead, which keeps its page small. A `503` of a session route means that
the sign-in service did not answer. The session may go on, so the page can stay open
and try again later.

**An account may lose your app while the page is open.** A cloud operator can
choose which apps each account may use. Your pages still load for a signed-in
user whose account lost your app, and every data request then answers `403`
with this body:

```json
{ "error": "This account cannot use Photos on this cloud.", "code": "APP_NOT_ALLOWED" }
```

Compare `code`, show the sentence in `error`, and take the user's data off the
page. Do not refresh the session or retry at once, because neither changes the
answer. The data comes back within a few minutes after the operator gives the
app back. `503` with the code `ACCOUNT_APPS_UNAVAILABLE` means that the cloud
could not check, so try again later. Probe does this in
`test-apps/probe/src/assets.ts`.

**An account may use your app without common data.** Your app's own tables,
files, jobs and secrets then work as for any other account. Every request for
common data, such as records, labels and files of common data, answers `403`
with this body:

```json
{ "error": "This account has no common data on this cloud", "code": "NO_COMMON_DATA" }
```

Compare `code`, show the sentence in `error` where the common data would stand,
and keep the rest of your app working. An empty list would tell the user that
the photos are gone. `POST /files/presign-batch` answers `200` and carries the
code on each refused item.

Keep no user's data in your server between requests. The data server checks the
account on each request, and an answer from your server's own memory would skip
that check.

**A client-side gate is optional, and it enforces nothing.** Photos wraps its
UI in an `AuthGate` component that probes `GET /api/session` and goes to
`/sign-in` when nobody is signed in. Such a gate is a usability
feature, not a security boundary: an attacker never runs your JavaScript. Ship
one for the user experience if you like, and do the enforcement in §4 and §10.

### 9. Cross-app labels

A label is an **assertion your app makes about a common record** — including
records another app created. It's how you publish something other apps can act
on without them having to call you about every file: "I have OCR text for this
image", "this one needs review", "I counted 3 faces here".

**Writing a label needs only a `read` grant** on the record's type. An OCR
service shouldn't need destructive power over photos it only reads.

Declare your keys in the manifest (§2), then:

```ts
// Add. `value` is optional — omit it for a bare flag (stored as "").
await fetch("/api/local-data/data/labels", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    labels: [
      { recordId, key: "faces-detected" },
      { recordId, key: "face", value: "Alice" },
      { recordId, key: "face", value: "Bob" },   // same key, second row
    ],
  }),
});

// Make a key hold exactly these values: adds what's missing, retracts what's
// present and absent from the list, atomically. This — not the add above — is
// how you *update* a key. An empty `values` clears it.
await fetch("/api/local-data/data/labels/values", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    labels: [{ recordId, key: "face-count", values: ["4"] }],
  }),
});

// Retract (a tombstone, so it syncs). Omitting `value` retracts every value of
// that key on that record; `value: ""` retracts the bare flag alone.
await fetch("/api/local-data/data/labels/retract", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ labels: [{ recordId, key: "face" }] }),
});

// Read them back with a record listing.
GET /data/records?include=metadata,labels
GET /data/records?include=labels&labelApps=alpha,gamma   // only these namespaces

// Find records another app labelled — the query labels exist for.
GET /data/records?label=alpha/faces-detected
GET /data/records?label=alpha/face&labelValue=Alice
GET /data/records?label=alpha/faces-detected&labelValue=   // bare flags only

// See what every installed app publishes.
GET /data/label-keys
```

Things worth knowing before you design around them:

- **A key holds a set, and a plain write adds to it.** `key: "face"` twice with
  different values is two rows, which is what makes `?labelValue=Alice` an
  indexed lookup instead of a substring scan over a packed `"Alice,Bob"`. The
  corollary is the one that bites: writing `face-count=4` over an existing
  `face-count=3` leaves _both_, and the key then reads back as two answers with
  nothing to say which is current. Use `/data/labels/values` whenever you mean
  "this is my current answer" — including for keys you think of as single-valued.
- **Your `app_id` is never something you send.** The server takes it from your
  authenticated identity. You cannot write into another app's namespace, and a
  body claiming otherwise changes nothing.
- **Everyone who can read the type sees every app's labels on it.** Labels are
  for talking to other apps. If it's your app talking to itself, it belongs in
  app-specific data (§6), not here.
- **Values are small and dumb by design** — 128 bytes, matched by equality
  only, at most 32 per key per record. An enum, an id pointing back at your own
  API, a count, a timestamp, a name. Never a sentence, and never a pointer into
  the common data model. There is no null: a bare flag is the empty string, and
  the thing that carries meaning is the row existing at all.
- **Page until `nextCursor` is null.** A short page does _not_ mean the end of
  the results; only a null cursor does. Stopping early silently misses matches,
  and only under load — which is worse than an obvious bug.
- **Disagreement is fine.** `alpha/quality=high` and `gamma/quality=low` coexist
  as two rows. You decide whom to believe.

> **Positive filters are unsafe by default — and that's still the right choice.**
> Filtering _for_ a label (`?label=photos/original`) only works if the labelling
> app labels everything, and images written by a _different_ app won't carry it.
> The failure mode is silently hidden records. Filtering _against_ one is safe by
> default (unlabelled ⇒ included) but pays a scan proportional to how much you're
> excluding, forever. Prefer the positive filter and treat coverage as an
> obligation on the labelling app — but know which way it fails.

### 9a. Querying metadata and labels

The same grammar §6a describes over your own tables also answers two common-data
tables. Every parameter means what it means there — `where`, `select`, `order`,
`limit`, `page_token` and `aggregate` — and the response is the same
`{rows, truncated, page_token}` or `{groups, truncated}`.

```
# One category's derived metadata, ordered by when the shutter fired.
GET /data/metadata/image
  ?where={"captured_at":{"gte":"2026-01-01T00:00:00.000Z"}}
  &order=[{"col":"captured_at","dir":"desc"}]
  &limit=200

# How many photos per person, most-tagged first — one index scan.
GET /data/labels
  ?where={"app_id":"faces","key":"person"}
  &select=value
  &aggregate={"n":{"fn":"count"}}
  &order=[{"col":"n","dir":"desc"}]
```

The category in the path picks the table, and the columns you may name are that
category's declared metadata columns. `image` and `video` carry `captured_at`
and are indexed on it; the other categories carry what
`CATEGORIES` declares for them.

Four rules govern both routes, and each of them is load-bearing:

1. **You see exactly the rows whose record type you were granted.** The server
   ANDs `record_type IN (…your readable types…)` into every query, so a
   category you hold three of nineteen types in answers about those three. The
   column is not yours to name — filtering it, ordering by it or projecting it
   is a 400 on the metadata route — because it carries the authorization
   decision rather than data.
2. **A category you hold no type in is a 403,** not an empty page. An empty
   page would say the library is empty where the truth is that it is not yours.
3. **A label query must pin `app_id` and `key` in `where`.** The reverse index
   is `(app_id, key, deleted_at, value, record_id)`, so a query that pins
   neither reads every app's assertions about every record. Pinning both leaves
   `value` as an ordered key column, which is why a range or an `in` list on
   `value` is a seek rather than a scan.
4. **A label query reads every app's labels, yours included.** Labels are
   cross-app assertions and `app_id` selects whose to read; what restricts the
   answer is the labelled record's type. Reading another app's namespace is the
   ordinary case rather than the exception.

`GET /data/records?label=…` keeps its shape and is still the way to fetch the
_records_ a label selects. This route returns label rows, which is the
different question: what values exist, how many carry each, and on which record
ids.

### 9b. Querying records

`GET /data/records` takes the same grammar, over the columns of the common
records table. It answers a _rendered record_ rather than a row — a category, an
availability, a stand-in summary, a hydrated metadata row — so `select` is
the one parameter that does not apply to it, except as an aggregate's grouping
list.

```
# The library in capture order, originals only, ready to paint.
GET /data/records
  ?order=[{"col":"captured_at","dir":"desc"}]
  &limit=100
  &include=metadata,labels
  &notLabel=photos/rendition

# One bounded batch of records by id.
GET /data/records
  ?where={"id":{"in":["rec-a","rec-b"]}}
  &limit=2

# The children of one record.
GET /data/records?where={"parent_id":"rec-a"}

# How many records you can read, without paging through them.
GET /data/records?aggregate={"total":{"fn":"count"}}
```

Five things about this route specifically:

1. **A page holds 100 records by default** (50 from the cloud data server),
   rather than the grammar's 30, and a `limit` above the grammar's ceiling is
   clamped rather than refused. Page until `nextCursor` is null either way.
2. **The continuation is `page_token`,** and the response still names it
   `nextCursor`. Hand back what you were given; its shape is the server's.
3. **`captured_at` is an ordering key and not a column.** It lives in the
   per-category metadata table, and this route reads it through a join it builds
   only to sort, so it can be named in `order` and nowhere else. To _filter_ on
   it, query `/data/metadata/image` and hydrate by id.
4. **`created_at` and `updated_at` are serialized HLCs.** You can order by them
   and read them back; you cannot filter on them, because a sync-internal clock
   is not a promise the platform makes. `updated_after=<iso>` is the supported
   question about time, and the server converts the instant into the bound. To
   keep a list up to date, use §9c instead. These columns
   say when Starkeep made and changed the record. The source file's own dates
   sit in `original_created_at` and `original_updated_at`, as ISO 8601 text
   that you can filter and order on. Only the folder watcher fills them, and
   either one is null when the source reported no date.
5. **The access paths are not grammar and stay named parameters.** `label` and
   `labelValue` select through the reverse index, which is a join; `notLabel`
   is an anti-join; `variant`, `labelApps` and `include`
   hydrate the page after it is cut. None of them is a predicate over the
   records table, and expressing them as one would be a worse API rather than a
   more uniform one.

Naming a type you were not granted is a 403 rather than an empty page, for the
reason rule 2 of §9a gives. Naming a parameter this route does not have is a
400: the parameter set it replaced — `type`, `ids`, `parentId` and `cursor` —
read named parameters as filters, so silently ignoring an unrecognized one would
answer the whole library to a caller that asked for one record's children.

### 9c. Finding out what changed or was deleted

The platform announces nothing to your app. When a record changes or is
deleted — by your app, by another app, or by the person in Drive — your app
learns about it by asking. To keep a list up to date, ask for every change since
a value that the data server gave you:

```
# The first request, before you read your list.
POST /data/records/changes
{ "since": null }
200 { "records": [], "deleted": [], "hasMore": false, "next": "<value 1>" }

# Each later request.
POST /data/records/changes
{ "since": "<value 1>", "limit": 100 }
200 { "records": [...], "deleted": ["<id>", ...], "hasMore": false, "next": "<value 2>" }

# The server cannot continue from the value: start again.
400 { "error": "..." }
```

1. **Take a value first.** Ask with `"since": null`. The answer holds no
   records, and `next` means "now". Read your list after that, so a change
   between the two requests arrives with your first check. If this request fails
   for a moment, such as with a 503, show your list anyway and start again, as in
   step 3, at your next check.
2. **Ask with the last `next`.** `records` holds the new, changed and restored
   records, and `deleted` holds the ids of the deleted ones. Apply both, then
   keep the new `next`. Repeat at once while `hasMore` is true. If a request
   fails for a moment, keep your value and ask again at your next check.
3. **On a 400, start again** with `"since": null`, and replace your list, every
   page that your app has loaded included. Keep the new value only once you have
   read the whole list. If a read fails before that, start again at your next
   check. Start again at most once per check. The server refuses a value that it
   cannot continue from, such as one from before your app's access changed. A 400
   to `"since": null` means that another field of the request is wrong, so do not
   repeat that request.
4. **On a 404, the data server is older than this route.** Use `updated_after`
   and `deleted=only` below, which miss the changes that a device sends late.

Never read, build or compare the value. It grows with the number of devices that
ever wrote, so send it in a request's body and never in an address. An answer can
repeat a record, so apply each one by its id.

`limit` goes up to 500. An answer can hold more records than `limit`, so rely on
`hasMore` and never on the count. Send the same `notLabel` with each request.
`include` takes a list of `"metadata"`, `"labels"` and
`"stand-in-urls"`, and `notLabel` takes `"<appId>/<key>"`; both mean what they
mean in §9b. The answer leaves out stand-ins, as the listing does. A label write
does not change a record, so it brings no record into the answer.

`updated_after` cannot keep a list up to date. A record keeps the change time of
the device that changed it, and a device can send its changes hours later. Such a
change lies before the newest one your app has seen, so `updated_after` skips it.
Use `updated_after` for a question about time, such as "what changed this week".

To show deleted records, ask the listing for them:

```
# The records deleted after a given time.
GET /data/records
  ?deleted=only
  &updated_after=<iso>
  &limit=100

# The library, and the tombstones, together.
GET /data/records?deleted=include

# How long a deleted item is kept, and therefore how often you must reconcile.
GET /data/trash
```

`deleted` takes three values. `exclude` is the default, so a request that never
names it answers live records exactly as it always did. `only` answers
tombstones, and `include` answers both — which is what you need in order to tell
"no such record" from "deliberately deleted". A misspelled value is a 400 rather
than a silent `exclude`, because a caller that asked for tombstones and received
the live library would see a library with nothing deleted.

A tombstone is an ordinary record whose `deleted_at` carries the moment of
deletion and whose `updated_at` carries the same clock reading, or a later one
after the deletion stood against another device's change, so `updated_after`
works over it like any other row.

**The retention window.** A deleted record is reaped once the library's
retention window has passed since its `updated_at`: the record row stays, and its files, its metadata row and its
labels are removed. An app that asks **at least once per that window** hears of
each deletion while a restore is still exact.

The window is a setting rather than a constant. `GET /data/trash` answers
`retention_days` on both data servers, so a cloud-only app and a phone app read
it the same way a local one does. Your app should read it rather than compile in the default
of 30: a library whose owner chose a year is making a longer promise than your
app would assume, and one who chose a week is making a shorter one.
`retention_days: null` means that machine cannot read the library's settings file
yet and so does not know the value; nothing is reaped while that is true, so an
app can treat it as "no deadline right now" rather than as an error.

**Taking a delete back.** `POST /data/records/:id/restore` takes a record back
from the Trash on both data servers. The restore lifts everything the delete
removed: the record, its stand-ins, its derived records, their labels and their
metadata rows. It needs write access to the record's type. A live record answers
409 `NotDeleted`. Inside the retention window the restore is exact. Past it, the
record comes back without its metadata, which your app reports again. The
platform knows nothing of your app's own rows, so a row your app deleted with
the record stays deleted.

Archived bytes are a separate matter. In the cloud, an old original can move to
an archive storage tier, and reading it again takes a thaw:
`POST /data/records/:id/thaw-archive`. Without `confirm: true` the route answers
a cost and time estimate and does nothing. With it, the thaw starts.

**Your own housekeeping is yours.** The platform deletes the common record and
everything the platform owns about it. A row in your app's own table keyed by
`record_id` is yours to remove, in the same route that deletes the record if your
app is doing the deleting, and from the changes answer if another app or the
person did.

On a computer, your app can first ask for the newest changes of the member's
other devices: `POST /sync/now?rows_only=1` exchanges the rows of common data
and of your app with the cloud. `perApp` in the answer holds `rowsComplete` for
the two channels, `starkeep-drive` for common data and your app's id.
`rowsComplete` is false while sync is paused and while the cloud has not taken a
change of this computer. The request waits for no upload. It waits for a sync
that already runs, which can still download files, so give the request a time
limit.

## 10. Who authenticates the end user in your app

**You do.** This is the single most important thing to know before you deploy
an app to the cloud, and until 2026-08-23 it was written down only in a comment
inside the installer's source.

The platform authenticates _apps_, not people. Every request your server code
makes to the cloud data server carries an HMAC signature that says "this is
Photos"; the data server checks that signature, assumes your app's role, and
serves anything your manifest's grants allow. It does not know or ask which
person is on the other end of the browser. That was a deliberate decision — a
gateway-level end-user check is incoherent with per-app credentials, so it was
removed from the data plane in June 2026 — and it means **the only place an end
user can be checked is your app's own server code**.

Concretely, in a cloud install:

- The **API Gateway authorizer** is on every route of yours (§7). A `jwt`
  route needs a bearer token, so it suits XHR-only routes your client can
  attach one to (Photos' `POST /api/resize` uses it correctly). A `session`
  handler checks the platform's cookie, so it gates documents too, except the
  `publicPaths` you list, which reach only platform pages and static files. A
  `delegated` route checks an outside client's token (§7b).
- **CloudFront's viewer function is not a boundary.** It redirects a
  signed-out navigation to sign-in to keep anonymous traffic off your Lambda,
  and it enforces nothing. The gateway's authorizers do the enforcing, and
  they refuse your routes on the execute-api hostname, which belongs to the
  platform's consent pages.
- **A client-side gate such as `AuthGate` is not a boundary** (§8). It runs
  in the browser.
- **Your signing proxy is the boundary** (§4). It is the one place every cloud
  request passes through and the only place that holds your HMAC credential.
  `endUserAuth` is where you say whether it checks.

The checklist before a cloud install:

1. Every handler's `auth` and `publicPaths` reflect what you actually intend to
   be anonymous, and the installer's route report at install time matches what
   you expected.
2. Your proxy's `endUserAuth` is `sessionAuth()` or another
   `{ auth: "session", … }` form, or you can defend
   the `justification` string you wrote instead.
3. An unauthenticated `curl` against your data path returns `401` or `403`.
   Do this by hand once; the platform's tier-3 e2e asserts it too, and that
   assertion is the last line of defense for every app.

---

## Installing it

The install path is identical for first-party and third-party apps. The
`starkeep` command installs, starts and updates apps on a computer and in the
cloud. [`packages/cli/README.md`](../packages/cli/README.md) describes every
command. Admin's Dashboard does the same work from its cards, as "Install from
Admin" below describes.

### Install locally

```sh
starkeep install ~/my-app --local --start   # install from the folder, then start the app
starkeep status                             # the app's state and its address
```

1. **Name the folder.** `starkeep install` takes the app's folder and adds the
   folder to app discovery, unless discovery already finds the app there. Later
   commands take the app's id, such as `starkeep start my-app`.
2. **Approve.** The command reads and validates the manifest, then prints the
   access the app asks for and the command that installs the app's
   dependencies. The dependency install runs the app's own install scripts. The
   command asks "Approve and install?". `--yes` approves without asking, and a
   run with no terminal needs `--yes`.
3. **Install the dependencies.** The dependency install is the manifest's
   `installDependencies`, or the frozen install your lockfile implies:
   `pnpm install --frozen-lockfile`, `npm ci`,
   `yarn install --immutable` (`--frozen-lockfile` for a Yarn 1 lockfile) or
   `bun install --frozen-lockfile`. An app that a pnpm workspace lists
   installs at the workspace root. A pnpm install inside a workspace that does
   not list the app gains `--ignore-workspace`. A folder with no `package.json`
   installs nothing. An app inside an npm, Yarn or Bun project with no lockfile
   of its own installs nothing; the output names the project's install for you
   to run.
4. **Register.** The command registers the app with the local data server and
   writes the app's HMAC credential. The install pins the app's folder and the
   manifest you approved: `starkeep start` runs that folder with that manifest,
   whatever discovery finds later.
5. **Start.** `--start` starts the app. Without `--start`, the command asks in a
   terminal.
   `starkeep stop`, `starkeep restart` and `starkeep logs` take the app's id.

After a change to the app:

- **Code:** run `starkeep restart my-app`.
- **Manifest:** run `starkeep install my-app --local` again. The command applies
  the folder as it is, asks for approval again, and restarts a running app.
  `starkeep list` marks an installed app whose folder holds another manifest
  with "(folder changed)".
- **A git repository with new upstream commits:** run `starkeep update my-app`.
  The update pulls, asks about new access only, and applies the code in the
  cloud first and then on this computer.

`starkeep uninstall my-app --local` keeps the app's data, and `--delete-data`
deletes the data too.

### App discovery

Discovery lets a command name an app by its id, and fills Admin's cards.
`starkeep source add <dir>` adds a folder, `starkeep source list` shows what each
folder contributed and why any folder was skipped, and `starkeep list` lists the
apps. A folder that holds `starkeep.manifest.json` is one app. In any other
folder, each direct subfolder that holds a manifest is an app; the scan skips
`node_modules` and dot-folders and goes no deeper. A new install registers core's
`example-app/` by default.

### Approved commands

Install runs only these command shapes, matched by the program's bare name on
`PATH` and never through a shell:

| Program | Install                                                             | Bundle         |
| ------- | ------------------------------------------------------------------- | -------------- |
| `pnpm`  | `install`, with `--frozen-lockfile`, `--ignore-workspace`, `--prod` | `run <script>` |
| `npm`   | `ci`, or `install` with `--omit=dev`                                | `run <script>` |
| `yarn`  | `install`, with `--immutable`, `--frozen-lockfile`                  | `run <script>` |
| `bun`   | `install`, with `--frozen-lockfile`, `--production`                 | `run <script>` |

A script name holds only letters, digits, `:`, `_` and `-`. When the manifest
names any other install command, Install does not run it: the output names the
command and its folder, and you run it yourself before you start the app.
Starting the app still refuses an app whose declared dependencies do not
resolve, and names the missing packages. A cloud install also warns and goes on
without the install command.
Any other bundle command stops the cloud install before it deploys anything.

### Install in your cloud

An app whose manifest lists `cloud` in `targets` installs in the cloud. The
cloud install builds from the folder on this computer, and does not need a local
install first.

```sh
starkeep install my-app --cloud    # the data side and every surface the manifest offers
starkeep install my-app --web      # the cloud web app only
starkeep install my-app --mobile   # the mobile app's registration only
```

1. **Prepare the cloud.** Deploy Starkeep Cloud, as the root
   [`README.md`](../README.md) describes in "Deploy Starkeep to your AWS account".
   The install uses the Starkeep admin sign-in, and opens the sign-in page when
   no sign-in is open. `--web` needs an app with compute, and `--mobile` needs a
   manifest with a `mobile` block.
2. **Approve.** The command prints the access from the local install and asks
   "Approve and install?" on every install. `--yes` approves without asking.
3. **Watch the install.** The installer installs the app's dependencies the
   same way a local install does, runs the manifest's `bundle` command with
   `STARKEEP_APP_BASE_PATH` and `STARKEEP_BUNDLE_OUT` set (§7), creates the
   app's signing credential and its tables, uploads the `/_immutable/` and
   `/_static/` files that `staticAssetPaths` declares to the app assets
   bucket, and deploys the handlers. The
   install takes a few minutes. After a failed install, run the same command
   again. `--verbose` prints each step's output, and `~/.starkeep/installs/`
   keeps the full log.
4. **Read the end of the output.** The installer lists the routes it created
   without an authorizer, then requests the live app without credentials:
   - `EXPOSED` marks a data path that answered. The install fails, and the
     output names the command that takes the app down.
   - `declared public but refused` marks a path in `publicPaths` that the
     gateway refused, most often a sign-in page nobody can reach.
   - `sign-in page does not answer` marks a `/sign-in` that returned an error
     status, usually because the bundle never mounted the page (§8).
   - `refused in this spelling only` marks a path that answers without its
     trailing slash only, which is expected for every path but the app root.
   - A cold-start line warns when the first request used half or more of the
     handler's timeout.
5. **Open the app.** The output ends with the web app's address. Open the
   address and sign in on the managed login page with your Starkeep account.
6. **Sync.** Your cloud app shares one set of tables with each of your
   machines. A machine's rows reach the cloud once that machine is signed in to
   sync. `starkeep setup --cloud` and `starkeep setup --join` sign a machine in,
   and `starkeep login --sync` signs it in again.
7. **Update.** Run the install command again to rebuild and redeploy from the
   folder as it is. `starkeep update my-app` pulls the app's repository first.
   `starkeep list` marks a cloud install that differs from the folder with
   "(behind)". An install refuses a folder that lacks commits the cloud already
   runs, and `--force` deploys anyway.
8. **Uninstall.** `starkeep uninstall my-app --cloud` removes the app from the
   cloud and keeps its data, and `--delete-data` deletes the data too. `--web` or
   `--mobile` removes one surface.

### Install from Admin

1. Add the app's folder, or a folder that holds it, in **Discover apps** on
   the Dashboard.
2. To install locally, click **Install** on the app's card and approve the
   access. **Start** runs the installed app, and opens an update dialog first
   when the local or cloud install is behind the folder.
3. To install in the cloud, sign in to Admin as the cloud's admin. The **Cloud**
   section lists one card per surface the manifest offers: a web card for an app
   with compute, and a mobile card for an app with a `mobile` block. Click
   **Install <name> in cloud** or **Register <name> Mobile**.
4. Admin skips the consent dialog for a cloud install that an earlier approval
   covers. Two records count as an earlier approval: an active local install,
   whose pinned manifest the cloud deploys, and the manifest the last cloud
   install recorded in the app registry. A redeploy or a second surface asks
   again only when the folder's manifest asks for file access or public links
   that the recorded manifest did not.
5. A failed cloud install usually succeeds on **Retry**. When the card reads
   **Installed**, click **Open <name> ↗**.
6. **Redeploy <name>** in the web card's menu rebuilds and redeploys from the
   folder. When either install is behind the folder, Redeploy opens the update
   dialog, which updates the cloud first.

See [`starkeep-apps/README.md`](../../starkeep-apps/README.md) for the install steps
from the app-author's side, and the root [`README.md`](../README.md) for the
end-user local/cloud setup walkthrough.

## Testing your app

Test an app against a real platform at two tiers. The example app carries both
set up, in `example-app/e2e/` and `example-app/scripts/`.

**Tier 2, a local platform.** core's harness, `@starkeep/e2e`, boots
local-data-server, admin-web and Drive from a starkeep-core checkout. Your suite
installs the app through admin-web, starts it from the manifest's `localRun`,
and drives its page with Playwright. `startPlatformStack({ appParentDirs })`
takes the folder that holds your app, which admin-web scans as it would on an
operator's computer.

The harness is not published, because it boots the platform from source. Your
`package.json` therefore never names it. Copy the example's
`scripts/link-core-harness.mjs` into your app and run it before every e2e
command. The script finds core, checks that core's dependencies are installed,
and links the harness into `node_modules/@starkeep/`. It looks in three places:

1. `STARKEEP_CORE_DIR`, when set;
2. an enclosing starkeep-core checkout;
3. `starkeep-core` beside your repository's root.

When none holds a usable checkout, the script stops with one message naming the
path it tried. The example's `test:e2e` script is
`node scripts/link-core-harness.mjs && pnpm --filter @example-app/e2e test`.

**Tier 3, a real cloud.** core's second harness, `@starkeep/e2e-aws`, deploys a
throwaway cloud and runs the platform's journey against an app: install, the
shell, sign-in, the data plane, the browser upload and uninstall. The same link
script links it beside `@starkeep/e2e`. Your suite runs from your own
repository: it describes your app as a `JourneyApp` and passes it to
`defineCloudJourney`, then adds steps for what is true of your app alone.
Photos' `photos/e2e-aws/photos-journey.test.ts` in `starkeep-apps` is the worked
example, and its `vitest.config.ts` adds the core checkout from the script's
`coreDir()` to Vite's `server.fs.allow`. The journey deploys real AWS resources,
so read core's `e2e-aws/README.md` first.

Your tier-2 Playwright suite can also run against the tier-3 test stack, as the
example's does with `pnpm test:e2e:cloud`. The suite cannot import
`@starkeep/e2e-aws`, because Playwright refuses to load twice in one process. Its
global setup therefore runs the harness's `src/app-cloud-run.ts prepare` as a
child process. That step installs your app, signs a new user in, and writes the
app's URL, the user's cookies and two delegation tokens to a file the spec
reads. A reporter runs `finish` with the suite's outcome. Copy the example's
`e2e/playwright.cloud.config.ts`, `e2e/cloud-setup.ts`,
`e2e/cloud-finish-reporter.ts`, `e2e/cloud-run-step.ts` and `e2e/surface.ts`.

## Structuring an app with several flavors

An app can have several flavors: a local web app, a cloud web app, a phone app,
and later a desktop app. The platform treats them as one app when they share one
app id and one manifest. It then syncs the app's data among them with no work
from the app:

- **App-specific rows and files** travel on the app's own channel, between
  every computer with the app installed, the cloud and the phone.
- **Common records, metadata and labels** travel on Drive's channel, whichever
  flavor wrote them.

The flavors must still agree on the data itself: the table schemas, the row
encoding, the label keys, and how any metadata is computed. The manifest
declares the schemas once. Put the rest in one package every flavor imports.

The example app shows the layout:

```
example-app/
  starkeep.manifest.json   one manifest for every flavor
  package.json             the scripts the platform calls: start, bundle
  pnpm-workspace.yaml      one workspace holding every flavor
  common/                  the data contract; no DOM or Node imports
  web/                     local web and cloud web: one Hono app, two entries
  e2e/                     the tier-2 suite
  mobile/                  reserved for a React Native flavor
  desktop/                 reserved for a desktop flavor
```

Three details make the root manifest work. `localRun.cwd` is relative to the
manifest, so `"cwd": "web"` starts the server in the web folder. The installer
runs `pnpm run bundle` in the manifest's folder, the command the example's
lockfile implies, so the root `bundle` script delegates to `web`. And `workspace:*` between the flavors is legitimate, because
the dependency never leaves the app's folder. Keep `common/` free of DOM and Node
imports, so a phone bundler and both halves of a desktop app can all build it.
