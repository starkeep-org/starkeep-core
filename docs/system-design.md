# Starkeep — System Design Overview

This document describes the intended high-level design of Starkeep: what the major parts are, what kinds of data they handle, and how that data moves through the system. It is a companion to `data-roles-and-permissions.md`, which covers the trust boundaries between these same parts. Where this doc says "the app's data operations are mediated by the cloud-data-server," that doc explains _why_ — and what stops the admin user, an app, or the broker itself from stepping outside the lane.

This is intentionally high-level. Wire formats, table layouts, and manifest schemas live in code and in the package READMEs.

---

## Stance

Three properties drive the design.

1. **Data files are the user's, not the app's.** Apps are tenants on top of a user-owned data plane, and each user's data is a library of its own. One deployment serves every account in `starkeep-users`. No user can see or change another user's data, unless that user gives them access. A person can let someone else view their own data in an app, but never change it. What can be viewed is listed by the app and approved by an admin. Some apps keep data that all their users read and change together, and the install says so. Common data items have an identity and a lifetime that is independent of any one app: they outlive uninstalls, can be operated on by multiple apps simultaneously, and are typed against a global registry that the platform — not any one app — owns. (However, apps may also have app-specific data, and Starkeep provides a common mechanism to sync such app-specific data between local and cloud).
2. **One service touches cloud data; everything else goes through it.** The cloud-data-server is the sole writer/reader of common-data bytes in the cloud. Apps in the cloud do not hold direct credentials for the data store; they invoke the broker, which performs the operation under the _calling app's_ identity. This is what makes the per-app attribution property in `data-roles-and-permissions.md` real at the data plane.
3. **Local and cloud share the data-plane primitives.** The local-data-server is the on-device analog of the cloud-data-server. They are _separate_ hosts — the SDK (`@starkeep/sdk`) drives the local side, while the cloud side is a standalone Lambda handler — but both are built from the same shared building blocks: the type/category registry and object-key scheme (`@starkeep/protocol-primitives`), the sync engine, the app-specific data plane (`@starkeep/common-data-api`), and the per-type access-grant predicate (`protocol-primitives/access`). Because the grant→category derivation and the `can*` checks are one shared module, a manifest grant that is wrong, or a type-level filter that is missing, fails in the same shape locally as in the cloud. What each host supplies for itself is only what is genuinely host-specific: its store (SQLite vs DSQL), its credential/transport layer, and its all-access policy.

A consequence: the admin app, which the human user drives, never appears on the data path. It mints, installs, and uninstalls — and stops there.

---

## The major parts

### Bootstrap stack

A one-shot CloudFormation stack that creates the identities, permission boundaries, and supporting resources used by the rest of the system (the Cognito user pool with its admin and device app clients, its managed login domain and the `starkeep-admins` and `starkeep-users` groups, the identity pool, the admin role, Manager, install-ddl, install-infra, the Pulumi state bucket, the artifacts bucket, and the permission boundaries: foundational, per-app, the two install-time boundaries, and the User-Data-Owner boundary). It runs once, in the user's AWS account, before anything else exists. It produces no data-plane resources — those come from the cloud-data-server deploy in the next phase. Note: the reserved User-Data-Owner _role_ is **not** created by this stack; it is minted at Starkeep Drive install, under the User-Data-Owner permissions boundary this stack defines.

`data-roles-and-permissions.md` covers what each identity is and why.

### Admin app

A platform component that the human user logs into. Its job is to drive **deployment, install, and uninstall** — not data access. The admin app:

- Deploys the cloud-data-server (the "Phase 2" deploy in the roles doc) by delegating to Manager.
- Installs and uninstalls apps by orchestrating Manager's chain of role assumptions through install-ddl (for per-app PG roles, schemas, and grants) and install-infra (for per-app Lambdas, log groups, API Gateway routes).
- Surfaces install state, grant state, and configuration to the user.
- Creates and manages the deployment's accounts: who administers it (`starkeep-admins`) and who has a library that syncs (`starkeep-users`).
- Starts the sync sign-in for this computer on Cognito's managed login page and hands the returned code to the local-data-server, which keeps the session. The admin app never sees the password and holds no data credential.

Only accounts in `starkeep-admins` can sign in to the admin app. The admin app **cannot read or write user data in the cloud**. It has no standing data-plane permissions, and the temporary install-time policies it triggers are attached to dedicated install-time roles, never to the admin role itself. If a user wants to view their photos, they do that through the photos app, not through admin.

### Cloud-data-server

A platform component, deployed as a built-in app during Phase 2. It is the data broker — the analog of the local-data-server, but for cloud-side data.

- It is the **only service in the cloud that directly touches common data** (the records table, the per-type metadata tables, the files bucket).
- It necessarily holds broad type-level capability to do its job, but it does **not** use its own identity for common-data reads and writes. For every data request it assumes the calling app's per-app role and runs the operation under those credentials, so every common-data byte is attributable to a specific app.
- It enforces type-level filtering at the application layer for the common records table (since DSQL has no row-level security), in addition to the PG GRANTs that govern per-metadata-table access.
- It exposes a uniform request shape that covers both **common-data** operations (records + type metadata + files) and **app-specific syncable** operations on behalf of the calling app.
- It authenticates the **user** on every data call, as well as the calling app. Three kinds of caller reach it: an app's own server, which signs with the app's secret and forwards the user's token; a signed-in computer, through its local-data-server and a device token; and a mobile app, with a mobile token and a request signature by a key attested to that app. The user named by the token is the user whose library the request reads and writes.
- It serves the sign-in routes for cloud apps (`/auth/*`). A person signs in on Cognito's managed login page, and the cloud-data-server sets the app's session cookies, so no app code ever receives a password.
- It serves **public shares**, the one read that names no user. A person creates a public share from an app approved to publish them, naming one of the app's labels or one record. A Photos album is one label, and a Photos link to one photo is one record. Anyone holding the link reads `/public-shares/<linkToken>/items`, and the cloud-data-server answers with signed URLs to the stand-ins of the members. The one original it signs is a video's, while the cloud holds no playable stand-in of the video, and never for a Starkeep Drive share. A record share also answers `/public-shares/<linkToken>/file/<name>` with a redirect to one signed file, whose type the link pins so that only safe types show in the browser. Starkeep Drive's links use that route: a file's original, or a photo's or a video's stand-in or original as the person chose. See "A public share's visitor" in `data-roles-and-permissions.md`.
- It serves **outside clients**: a program such as an MCP client that acts for one person. The person creates a delegation token for one app and one mode, `read` or `readwrite`, on the consent page the cloud-data-server serves on the gateway's own hostname, or on `connect.<domain>` with a custom domain. The client calls the app's route declared `auth: "delegated"`, and the app forwards the token on each data call, so the cloud-data-server applies the mode, revocation and the person's group membership to every call. A delegation never erases bytes. See "An outside client's delegation" in `data-roles-and-permissions.md`.

### Apps (e.g. photos)

Apps are installed by the admin app on a user's deployment. From the data plane's point of view, an app is:

- A **manifest** declaring its appId, the common data types it needs (and read vs read/write), any per-type metadata it owns, and any **app-specific syncable** schema and filespace it wants.
- A **per-app data role**, minted at install. The cloud-data-server assumes it to run the app's data operations. The role has no install-time verbs; its ceiling is exactly its runtime job.
- A **per-app execution role** for a web app's Lambda(s). It reaches logs and the app's own signing secret, and no S3, no DSQL and no role assumption, so the app's own code cannot touch data except through the cloud-data-server.
- A **per-app PG role and schema**, created at install with type-level grants matching the manifest.
- A **shared API Gateway route** that the app's Lambda is reachable on.

An install always creates the app's **data side**: the data role, the PG role and schema, and the grants. On top of it the operator installs the **web app** (the execution role, the bundle and the Lambdas), the **mobile app** (the Android build's identity and its sign-in callback), or both. A phone syncs the app's data without the web app, so phone sync never depends on cloud compute.

Apps do not touch cloud data directly. All common-data and app-specific data operations they perform go through the cloud-data-server, which assumes the app's role and runs the operation under that identity. An app reaches the local-data-server the same way it reaches the cloud — over an HTTP data API, gated by the same per-type access-grant predicate — so the two are interchangeable from the app's point of view.

Install grants the app's own tables, the app's filespace prefix, and the declared common-data type grants. Uninstall removes the app and keeps its data. It tears down the app's Lambda and routes, revokes its grants and its database login, and deletes its IAM roles and signing secret. It keeps the app's own tables, its PG role (which alone holds grants on them) and its filespace prefix, and records them in `platform.retained_app_data`, so a reinstall gets the data back. Deleting that data is a separate step, `starkeep uninstall <appId> --cloud --delete-data`, and its operation refuses an installed app. Removing only the web app or only the mobile app keeps the data side. **Common records and common-data files are not deleted** by uninstall — they are owned by the user, not the app, and other apps with grants on those types continue to see them.

### Local-data-server

A platform component that runs **outside the cloud**, on the user's machine. It is the local analog of the cloud-data-server: it mediates access to local SQLite and the local filesystem, built from the same data-plane primitives the cloud uses (the type/category registry, the sync engine, the app-specific data plane, and the access-grant predicate).

- It holds no AWS credentials and never talks to S3 or DSQL directly.
- It syncs only after a person signs the computer in on Cognito's managed login page, with an account in `starkeep-users`. At the first sign-in, the computer names the account and asks. The library then belongs to that account.
- It is the sole local writer/reader of the local data plane.
- It runs the **sync engine**, which replicates the local data plane to and from the cloud-data-server. Because it carries data for _every_ installed app on the device, it ultimately needs broader data-type capability than any single app does — but, mirroring the cloud-data-server's role on the cloud side, it does not expose that breadth to apps; apps talk to it over its local HTTP API and are filtered to their declared grants.

Because local and cloud share the same access-grant predicate and data-plane primitives, a misconfigured grant denies in development the same way it denies in production.

---

## How data is classified

Starkeep recognises two categories of user data, with very different lifetimes, sharing rules, and storage layouts. The distinction is enforced structurally — by where the bytes live and which schema/prefix owns them — not by convention.

Both categories belong to one user. Every object key carries the owning user's segment (`common-data/<userId>/...`, `apps/<appId>/<userId>/syncable/...`), the same key on every node and in S3, and every owned cloud table leads its primary key with `user_id`. A node holds one user's library: it writes under the placeholder segment `local` until a cloud binds it to a user, and then renames that segment once (`storage-sqlite/src/library-owner.ts`). In the cloud, every database statement the cloud-data-server issues is scoped to one library by one compiler plugin (`storage-aurora-dsql/src/owner-scope.ts`), and every S3 session carries the library's owner as a session tag that IAM scopes objects by. The library is the request's user's own, or one that its owner opened to the user for reading. `data-roles-and-permissions.md` ("One deployment, many users") has the trust side.

App shared data is the exception within app-specific data: tables of one app whose entries belong to all users of the app together. The rows carry `set-everyone` in `user_id`, the author in `created_by`, and a stored table name that no personal table can have. They live in the cloud alone, and no device syncs them. An app can also keep files this way, under `apps/<appId>/set-everyone/syncable/<UUID>` in S3 and with one row each in the table `<appId>___starkeep_shared_files`. `data-roles-and-permissions.md` ("Entries that all users of an app keep together" and "Files that all users of an app keep together") names the rules.

### Common data

Common data is the user's content, typed against a registry that the platform owns. Defining properties:

- **One item per file.** Each common-data item is stored as a single file under the `common-data/<userId>/<category>/...` prefix in object storage. This makes items portable (they map cleanly onto a filesystem) and makes large items cheap (the database does not carry their bytes).
- **Indexed by `common_data.records`.** A single records table holds one row per item — id, type (the canonical `<category>/<format>` id), timestamps, a `version` counter, the content-addressed object-storage key, and common bookkeeping. The `version` is bumped on each write but is **not** an OCC/concurrency token — nothing reads it to gate a write, and conflict resolution is last-writer-wins on the HLC `updated_at` (see "Sync semantics" below). The records table is the index; the file is the content.
- **Identified by a canonical type, organized by category.** An item's `type` is a canonical two-level `<category>/<format>` Starkeep type id (e.g. `image/jpeg`, `document/markdown`) in Starkeep's own namespace — **not** an IANA MIME type and **not** a file extension. The writing app declares the type; the filename extension and MIME type are advisory only (a convenience for ingestors, such as the local watcher, that have only a filename) and never decide identity. The platform owns a hardcoded registry of types and categories; a type's category is structurally the prefix of its id. Apps cannot invent new types or categories; they declare types from the registry and are granted access at the category level. Unmapped or extension-less files fall into the terminal **`other/other`** type (category `other`) — visible only to Starkeep Drive (the User-Data-Owner), never to an installable app, because `other` is excluded from the set of grantable categories; Drive reaches it via its cross-category common-data IAM ceiling. The **`starkeep`** category is Drive-only in the same way and is reserved for the platform's own files. Its one type, `starkeep/settings`, is retired: the library's settings file moved out of the library to the deployment's settings, an SSM parameter the cloud data server serves to every node (`protocol-primitives/src/settings/deployment-settings.ts`). No extension maps to the category, so only the platform assigns it.
- **Per-category metadata, deterministic.** Each mapped category has an associated metadata table (e.g. for images: width, height, capture time, camera/EXIF, GPS). These tables are caches/indices of properties that are **deterministically derivable from the file itself** — not a place to hang app-specific commentary. Two apps reading the same image see the same width and height. `other` and `starkeep` have no metadata table.
- **The source file's own dates.** Two record columns, `original_created_at` and `original_updated_at`, keep the dates the source filesystem reported when Starkeep captured the bytes. These dates are neither derived from the bytes nor an app's assertion, because a filesystem reported them. Two nodes that capture the same bytes mint the same record and may report different dates, and the last writer wins. The folder watcher fills both columns today, and every other write leaves them null. The record's `created_at` and `updated_at` are different facts: they are HLCs that say when Starkeep made and changed the record.
- **Shareable across apps.** Multiple apps may hold grants on the same categories, and operate on the same items. The type/category system, the records table, and the per-category metadata tables are the contact surface they share through.
- **Cross-app record labels.** Apps make **attributed assertions** about common records — including records they did not create. `alpha` says of a photo it never wrote "I have OCR text for this"; `beta`, holding only a read grant on images, finds those photos without asking `alpha` about each one. These live in `common_data.record_labels`, one row per `(record, app, key, value)`, carrying a small scalar value.

  **A key is set-valued.** `value` is in the primary key, so one app may assert the same key many times over one record: `photos/faces=Alice` and `photos/faces=Bob` are two rows on one photo, and `?label=photos/faces&labelValue=Alice` finds it by the equality match the reverse index already serves. Packed into a single row as `"Alice,Bob"` the same question needs a substring scan — unindexable, and wrong besides ("Alice" matches "Alicent"). Values per key per record are capped for the same reason keys per app are: an uncapped set is a way to smuggle content past the key cap and poison the reverse index.

  The consequence writers must know is that **a plain write adds rather than replaces**. Setting `faces=Bob` where `faces=Alice` already sits leaves both, so a key an app treats as single-valued is updated through the set-valued write (`POST /data/labels/values`), which upserts the given values and tombstones the rest of that key's in one atomic step. Nothing in the platform can tell a single-valued key from a set-valued one, so the intent travels with the write.

  **There is no NULL value.** A PK column cannot be nullable, and a bare flag is simply the empty string — the state that carries meaning is row-present vs row-absent, and NULL only ever duplicated what absence already said. This also removes a real backend divergence, SQLite sorting NULLs first in an ASC scan where Postgres sorts them last, which the reverse cursor had to normalize.

  The namespace is an **`app_id` column, server-set from the authenticated caller** — never a string the request supplies. There is no way to _express_ another app's namespace, so squatting is unrepresentable rather than rejected. The `<appId>/<key>` form (`alpha/ocr-available`) exists only as wire and UI rendering.

  Attribution being part of the data is what makes **disagreement representable instead of a conflict**: `alpha/quality=high` and `gamma/quality=low` coexist as two rows, and readers decide whom to believe. Labels are advisory — nothing enforces that a reader honors one.

  Writing a label requires only a **`read` grant** on the record's type. Requiring write access would force every labelling app — an OCR service, a classifier — to hold destructive power over records it only ever reads. Keys must be declared in the app's manifest (capped per app), which both bounds the key space and makes an app's published schema discoverable to others via `GET /data/label-keys`. Reads are gated by the record's type alone: any app that can read the type sees every app's labels on it.

  Labels are common data and ride the Drive channel with records, but in **their own table with their own LWW domain** — a record's whole-row last-writer-wins would otherwise let a concurrent metadata update silently eat a label. LWW is per primary key, so each _value_ of a set-valued key gets its own domain, and a rename is a retraction plus a set: two rows, both carrying HLCs, both shipped. A label write must never touch `records.updated_at`. Retraction is a tombstone, so the retraction itself syncs. Because they are a separate table, a label filter is a join rather than a column predicate on the records query.

  This replaces the older `records.label` column, which was the degenerate case of the same idea: a single key whose author happened to be the origin app, set once rather than over time.

- **Outlives uninstall.** Uninstalling an app does not delete common records or common-data files anywhere — including at the location where the app was uninstalled. The records belong to the user; another app with a grant on that type continues to see them, and reinstalling the app re-exposes them.
- **Synced across locations.** Common data is replicated by the local-data-server ↔ cloud-data-server sync. Because common-data items are typed at the platform level, sync is inherently cross-app: a photo written by photos on one device shows up on another device even if the only app installed there is something else that declares a grant on images.

#### Sync semantics for common data

Records are conflict-resolved by last-writer-wins on a Hybrid Logical Clock `updated_at`, with one exception for deletions, described below; there is no `baseVersion`, no OCC, and no change-log outbox. Sync runs within one user's library: a node exchanges only as the user its library is bound to, and the cloud answers from that user's rows alone, so every watermark, digest and coverage rule below holds within one user's slice. Each side maintains a per-channel `{ [nodeId]: HLC }` watermark map — "what I have seen per replica" — and a single `/sync/exchange` round carries both sides' watermarks and the records each believes the other hasn't seen. Both push and pull synthesize record deltas inline by scanning the records table on `updated_at > watermark[nodeId]`. Common-record sync flows through a single always-on channel owned by the built-in **Starkeep Drive** app (`starkeep-drive`, the User-Data-Owner): the local-data-server ships every common record over this one channel and the cloud-data-server serves it under `app-starkeep-drive-role`. There is no per-record re-assumption of the originating app's role — origin attribution is preserved as an immutable `origin_app_id` data attribute on the record, set once at local creation. A record's origin app does **not** need to be cloud-installed for its common data to sync (that is the point of routing common-data sync through Drive). Per-app type confinement is enforced **locally before ship** by the local-data-server's `appCanWrite` check (layer 1) and **bounded in the cloud** by Drive's IAM grant on the user's `common-data/<userId>/*` (layer 2). See `data-roles-and-permissions.md` for why this routing exists.

**The user's last action decides whether a record lives.** Apps write to records on their own: they record measurements, a photo's size, the archive threshold. Such a write can carry a later time than a deletion that the writing device did not know. Each record therefore stores `live_since`, the time at which a user last added or restored it, and no automatic write moves that time. A merge of two copies keeps the later `live_since` and the later `deleted_at`, and the record lives when `live_since` is the later one. Every other field comes from the copy with the later `updated_at`. The cloud and the devices apply the same rule, so the order in which the copies arrive never matters. When the result says something else about life or deletion than the later copy, the row gets a new `updated_at`, so that every peer receives it; `deleted_at` never moves. Labels keep plain last-writer-wins, and an app's own rows merge field by field (see "Sync semantics for app-specific data").

`live_since` counts only for the change that wrote it. `live_since_as_of` holds the row's `updated_at` at that write, and a deletion moves both together. A version before the two columns moves `updated_at` alone, for example when a computer or the cloud returns to that version for a while. Its rows therefore show as rows of older code: `live_since` is empty, or `live_since_as_of` differs from `updated_at`. A live row of that kind counts as added at its last change, and a deleted one at its creation. A version before the columns also sends every row without the time. An automatic write that such a device or cloud made, or only received, therefore looks like an addition. It can still bring back a photo whose earlier deletion syncs later, also after that device has updated. No restored photo gets lost that way.

Every write that follows a read names the row that the read found, and lands only while that row is still the stored one. A refused write reads and decides again, at most five times. A record that brings a deleted file back takes its time after the deletion's time, also when the deletion came from a device whose clock runs ahead.

A phone syncs on the same Drive channel, but with its app's grants rather than Drive's. The cloud-data-server narrows every read on the exchange to the types the phone's app may read, and refuses a push that holds any type the app may not write. A phone therefore holds the part of the library its app can see, never the whole library.

File bytes do not travel in the exchange round. The round carries rows; each node's uploader drains a persistent queue of files the cloud does not yet hold, beside the round, and a node downloads the files it wants by signed URL. The cloud withholds a URL for a common-data file it does not yet hold and reports the file as awaiting upload, so a reader on another device never gets a broken link.

Cross-app labels ride this same Drive channel as a **second stream** — no new channel — and are applied in merged per-node HLC order with records. Two consequences follow, both easy to get subtly wrong because neither corrupts data when broken: the responder's coverage watermark is a **union over both tables**, and the "holdings are a contiguous per-node prefix" property that makes that watermark valid must hold _across_ the two streams rather than within each. A per-app channel drops inbound labels exactly as it drops common records. A label arriving before its record is expected and harmless — readers reach labels _from_ records, so an orphan is simply invisible until its record lands, and the apply path therefore never checks record existence (only the API write path does).

**A round leaves out the rows that land while it reads.** A side reads its tables one after the other: records, then labels, or each table of an app and then its file index. Before the first read, the side takes the marks of all these tables, which are the highest change time it holds per writer. After the reads, the round drops every row above its writer's mark. Each store takes in the rows of one writer in the order of their times, so a row at or below the mark was stored before the first read, and no read can miss it. Rows that share one time land in one transaction, so no round sees a part of them. The rule holds for the cloud's answer and for a device's shipment, on every channel.

The example shows why. The cloud holds changes from a phone up to 09:59:00.000. The phone adds a photo at 10:00:00.100 and its label at 10:00:00.200, and ships both while the cloud answers a laptop.

| Time     | What happens                               | Without the marks                                                   | With the marks                                                           |
| -------- | ------------------------------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| 12:00:01 | The cloud starts its answer to the laptop. |                                                                     | The cloud notes the phone's mark, 09:59:00.000.                          |
| 12:00:02 | The cloud reads the records.               | It finds nothing new.                                               | It finds nothing new.                                                    |
| 12:00:03 | The phone's photo and label arrive.        | The cloud stores both.                                              | The cloud stores both.                                                   |
| 12:00:04 | The cloud reads the labels.                | It finds the label.                                                 | It finds the label and drops it, because 10:00:00.200 is above the mark. |
| 12:00:05 | The laptop gets the answer.                | It stores the label and notes 10:00:00.200 for the phone.           | It gets nothing and keeps 09:59:00.000 for the phone.                    |
| Later    | The laptop syncs the next time.            | It asks for changes after 10:00:00.200, so the photo never arrives. | It asks for changes after 09:59:00.000 and gets the photo and the label. |

Every time that a side compares comes from the clock of one writer, here the phone. The times in the first column only show the order of the steps, and no side compares them. A dropped row starts no second round. It arrives with the device's next sync, as a row does that lands just after the round.

**The cloud stores a pushed change whole.** The rows of one change share one time, such as three labels that an app sets in one step, or a deleted photo with its labels. A watermark cannot name a part of them. The cloud therefore stores the records, their metadata and the labels of one writer and one time in one transaction, together with the raise of the writer's mark. Another device gets all of them or none, and when the cloud stops in between, the device sends all of them again. An app's rows each have their own time, so each keeps a transaction of its own.

- A large change takes several transactions. Aurora DSQL changes at most 3,000 rows and 10 MB in one. The cloud splits a change above 2,500 rows. When the database refuses a smaller change for its size, the cloud halves the part until the database takes it. About 1,900 labels with the longest values fill 10 MB. Only the last part raises the mark. Until then no device is sent any part. The last transaction of a change raises the mark also for rows that an earlier, stopped push stored. It never raises the mark of another writer, whose own change may still lack a part.
- Several changes share a transaction. The cloud stores up to 250 consecutive photos of one writer with their metadata together, or up to 1,250 labels, or a mix by its shares of the two. One read brings the cloud's copies of all the photos ahead of the writes. A deletion, an app's row or a second version of the same photo ends the group, because each can change what the cloud decides about a later one.
- A group that fails stores nothing, and the cloud stores its changes in groups of 32 and then one by one. The reasons are another writer that keeps changing the same rows, and a transaction that is too large for the database. A group with a photo also does so when another writer changed one of its photos meanwhile, or when the database refuses one of its rows, so the photos ahead of that one still arrive. A lost connection or a timeout fails the request at once. When the database refuses the metadata of one photo, only that photo loses it.
- A value that the database refuses stays out. The cloud refuses a zero byte in a text, for example, or a metadata text above 1 MiB, and SQLite on a computer accepts both. Such a change would fail at every sync and hold back everything after it. The cloud stores the change without the refused labels or without the refused metadata, and the device's sync reports the error. A record that the database refuses still fails the sync.

**The cloud answers a push with the version that won.** A device can hold an older version of a row than the cloud although the device's watermark already covers the newer one, for example after an earlier version of Starkeep skipped the edit. The scan never returns that edit, because the edit lies below the watermark. When the device pushes its older version, the cloud keeps the newer one and adds it to the answer. The device pushes an older version only when the version lies above the cloud's watermark for its writer. This holds after the device changed the row itself and the cloud never stored that change. Once the cloud stored the older version, the watermark covers it for good, and only "Check now" brings the edit. The rule holds for records, labels and app rows. The device asks for such versions with `takesWinningVersions` in its request. An older device does not ask and gets the same answer as before, so it receives a missed edit after its update.

- The answer adds only versions at or below the device's watermark for the writer. The scan returns every version above the watermark, and an added one would raise the watermark over a gap.
- The cloud reads an added version in the caller's scope, as the scan does. A phone gets no version of a type that its app may not read.
- The cloud adds versions until the rows of the answer take 4,000,000 bytes. The cloud reads the sizes of app rows first, and then only as many whole rows at once as fit into the room that is left, at least one. The function's memory would not hold a page of large rows. A version without a place stays out, `hasMore` asks for another round, and the watermark that the answer reports for the writer stops below the first such row. The device then sends the rows from there on again. The cloud stores no lower watermark. A version that alone needs more than the limit never fits, and only "Check now" brings it.
- The device treats an added version as an old row that arrives late. Before the row lands, the device lowers its watermark for files to just below the row when it lacks the row's file, so a failed download is tried again. When the device cannot store the version, the writer's new rows still advance the watermark, and Admin names the version after three failed tries at least a minute apart.

**A row that the cloud does not keep stops no new one while such rows leave room in a page.** An older cloud sends no such answer, and a device can fail to store a version. The device then offers the row in three syncs. After that the row waits, costs no request, and goes out again together with the next new row of its writer. When such rows fill the writer's part of a page, by default 1,000 rows for all writers together, the new rows behind them wait as well. `SyncResult.refusedAuthors` names the writers of the waiting rows. "Check now" compares both sides and brings the newer version.

**A device's own new rows go out and each sync ends, also when the cloud's answers have no room or get lost.** The full page above is the one exception for new rows, and a record that the database refuses still fails the sync. These two promises rank above every missed edit, so only a repair by "Check now" starts a push below the watermark that the cloud reports. Any other push from a lower start would send the rows after the missed edit again, and the new rows would find no place in the page while the answers stay full or get lost.

Only a check brings a missed edit once the cloud's watermark covers the older version, either "Check now" or the one that a computer runs by itself. This happens in these cases:

- The cloud stored the older version before the edit.
- A newer row of the writer went out beside an older cloud, or before the device's update.
- Two answers in a row have no room for the first version that the writer still lacks.
- A sync stops after an answer without room and before the next push.
- The cloud refuses the push right after an answer without room.
- An answer gets lost after the cloud stored a newer row of the writer.
- The cloud stores a newer photo of the writer and refuses a later one in the same push.
- The device cannot store the version, and a newer row of the writer goes out.
- The cloud's database fails to read the version, and a newer row of the writer goes out.
- The version alone needs more than the limit of an answer, and a newer row of the writer goes out.

**A computer compares its rows with the cloud's by itself.** A watermark is the time of a writer's newest row, so a row lost from the middle leaves no trace, and no sync sends it again. The check counts the rows of each writer, table and span of 3.1 days on both sides, and the next sync repairs the spans that differ. A due check runs at the end of a sync that ended by itself, or that the cloud refused.

- A channel is checked every 7 days plus up to 20 hours at random, or every 30 days above 50,000 rows. A release that fixes a loss raises `CHECK_REQUEST`, and each computer then checks within 20 hours.
- A check repairs only after it judged, and it judges only while no change is on its way. A row that three tries did not bring across counts as missing.
- A check repairs one span at most once in 30 days, because it cannot tell which row is missing, and a row that the cloud refuses for good would otherwise cost the whole span each time. "Check now" repairs every span at once.
- The repairs that a check starts by itself have a budget for each channel. In any 30 days they send at most as many rows again as the channel holds, or two pages in a small channel. The largest repair goes first, and none starts while it does not fit. A writer that had a repair in one direction goes behind the ones that wait, so a repair that never helps does not take every budget. "Check now" ignores the budget and spends none of it.
- Such a repair asks the cloud only about the files of the rows that it sends. "Check now" asks about every file from the first damaged span on.
- No check compares files. When the cloud lost a file and kept its row, the counts agree and nothing notices the loss. Only "Check now" puts such a file back, and only when it also finds a missing row of the same writer in the same span or an older one.
- Each device needs a check of its own. A row that comes back to the cloud keeps its old time, so another device that holds newer rows of the writer does not ask for it before its own check.
- A check that fails changes nothing about the sync before it. The next one waits an hour, then twice as long each time, up to a day.
- A check that meets changes on their way runs again after the next sync, up to five times. After that, one check follows each pause, because each try asks the cloud for all its counts. The pause doubles from one hour up to 20 hours, so that a check does not meet the same hour each day. All this starts anew after a check that judged.
- Each channel keeps its schedule, its last results and its repaired spans in `sync_state` under the key `<app>:check`. A record that does not read counts as none. Of two processes on one database, only the one that replaced the record starts the check.
- Browsers and phones do not check by themselves. An app there that lost the right to read a type would count the rows of that type as lost.

**A node stores its own changes whole as well.** A deletion or a restore covers a record and the records made from it, such as a photo with its previews, each with its metadata and its labels, a new record comes with its metadata, and one request can replace some labels and clear others. The cloud, a computer, the SDK and a browser's offline copy store each of these in one transaction.

- The cloud refuses to delete or to restore a photo with too many labels for one transaction of Aurora DSQL, which changes at most 3,000 rows and 10 MB. The labels of the photo's previews count as well. A deletion reaches 10 MB first, at about 1,400 labels with the longest values or about 2,600 short ones. The app gets status 409 with the error `TooManyLabels`, and nothing is stored. A computer has no such limit, and its deletion or restore reaches the cloud as a pushed change.
- A request that replaces some labels and clears others, and is too large for one transaction, becomes two changes, the replacements first. Each of the two takes one transaction and has its own time, so a device reads each one whole.
- Two requests can delete or restore one photo at the same moment. Each one stores the photo and its previews only over the rows that it read, so one wins, and the other starts again from the new rows. All labels that the deletion takes then carry the time of their photo or preview, and a restore finds each of them.
- A deletion leaves a label with a later change alone. The label stays live beside the deleted photo on every side, and shows again with the photo after a restore.

### App-specific data

App-specific data is the app's own state — captions on a photo, layout preferences, the photos app's tag taxonomy. It does not interoperate across apps. It exists because apps need to keep state that the common data plane is intentionally not the right home for.

- **Declared by the app, in namespaced tables and filespace.** A manifest may declare app-specific syncable tables (`app_data.<appId>__<table>` in the cloud, `<appId>_syncable_<table>` in SQLite) and an app-specific filespace (`apps/<appId>/<userId>/syncable/...`). The shapes of those tables and the layout of files inside that prefix are entirely up to the app.
- **Structurally segregated from common data.** App-specific data lives in its own tables and prefix, not in `common_data.records` or `common-data/...`. No app can write to another app's namespace, and common-data tables and prefixes are off-limits to app-specific writes.
- **Synced only between instances of the same app.** Replication is conditional on the app being installed at the destination: an app-specific row written by photos on device A appears on device B only if photos is also installed on B. There is no cross-app fan-out and no orphan replay. A mobile app syncs its own rows on the app's own channel, so Photos captions written on a phone reach the cloud and every computer with Photos installed.
- **Survives uninstall on a device.** Uninstalling an app on a device keeps its app-specific tables and filespace there, and reinstalling the app adopts them. Deleting them is a separate action that the operator takes after the uninstall ("Delete data…" in admin-web). The deletion touches only that device's copy and writes no tombstones, so the cloud and other devices keep theirs. The cloud works the same way: uninstall keeps the cloud copy, and `starkeep uninstall <appId> --cloud --delete-data` deletes it without touching any device's copy.
- **No platform-managed scratch space.** The system does not provide a managed non-syncable namespace for apps. The `apps/<appId>/` prefix is reserved for `apps/<appId>/<userId>/syncable/...` and nothing else. Apps that need non-syncable scratch storage handle it themselves; it must stay out of `common-data/...` and `apps/<appId>/...` and is not visible to the data plane. By convention such storage lives at `$STARKEEP_DIR/app-local/<appId>/...` — a sibling of the platform's own directories, owned entirely by the app, not enumerated or cleaned up by uninstall. Photos' on-device face-recognition state is the first user of it.
- **Downloaded assets are a separate tree from local state.** `$STARKEEP_DIR/app-assets/<appId>/...` (resolved by `starkeepAssetsDir()`) holds only artifacts an app fetches and verifies from a remote — model weights being the first case. The distinction from `app-local/` is not where the bytes came from but whether losing them loses anything: everything under `app-assets/` is reproducible by re-running the app's fetch script, while `app-local/` holds derived user data. That is what lets `app-assets/` be the sole exemption from the under-test guard on `starkeepDir()`, so tests can gate on whether large downloads are installed without reading the operator's real state.

#### Sync semantics for app-specific data

App-specific syncable rows keep the latest change of each field, by HLC timestamps, with no conflict ledger and no question to the user. The row's `updated_at` column **is** the durable change marker — the client-side change-log outbox is not used for app-syncable rows. Both push and pull synthesize transient app-syncable entries inline by scanning the per-app tables on `updated_at > cursor`. App-syncable rows ride alongside record changes on the wire as a separate top-level field in the sync request/response, sharing the same HLC cursors but never mixed into the record change stream.

Every table that an app declares has the column `_starkeep_field_hlcs`, in which the platform records when each field of a row changed. An app's own write records its change time for the fields that it names, and every other field keeps its time, also a field that the app declares no longer; an arriving row brings the value that its sender stored, beside the row on the wire. An empty value means that every field changed at `updated_at`, and a value recorded for another `updated_at` counts as empty, so a row that older code wrote stays correct. The registry entry of a table says with `fieldHlcs: true` that the table has the column. No app, query or library view reaches the column, and the file index `_starkeep_sync_records` has none.

**Two versions of a row merge field by field.** `mergeAppRows` in `@starkeep/storage-adapter` holds the rule, and the cloud and every device apply it to a row that arrives:

- Each field keeps the value with the later change time. Under one time, a value wins over an empty field: one time names one write, so the empty side comes from an older platform that dropped the value and kept its time. Fields that one write named together have one time, so they stay together, unless another write names only some of them.
- `deleted_at` is a field like the others. A deletion therefore holds against an edit that had not heard of it, also when the edit is later. The row lives again when an app writes the deleted row again.
- An empty field that the table gained after it was made counts as never set, unless the row records a change time for it by name. It never wins over a value, whatever the row's `updated_at` says. The registry entry of a table lists such fields under `added`.
- The arriving row replaces the stored one unchanged when it holds every newest field under a later `updated_at`. The stored row stays when it holds every newest field already.
- Otherwise the node stores a merged row under a new `updated_at` of its own, which sorts after both. One `updated_at` therefore always names one content. Two nodes that merge the same two versions store the same fields under two times, and the later one wins everywhere without another merge.

**An update of an app changes a table that exists only by new optional fields and indexes.** Each place adds the columns when its own version of the app changes, so places hold different columns for a time. A row leaves out a later field that nobody has set. A place without the column refuses a row with a value for it, keeps the row's earlier state, and gets the row again at each sync. The cloud's install lists a field under `added` before it adds the column, and an exchange that meets an unknown column reads the entry again. An update that needs another type, another key or a required field stops before its first change, and so does a later version that leaves out a field, because a new device could not store the rows with a value in it.

**Versions decide who merges.** The exchange's answer names in `mergedTables` the tables that the responder merges. A device merges only those, and stores nothing about the answer. With a cloud from before the merge, the later row therefore replaces the whole row, as that cloud does. A device from before the merge sends no times, so its whole row counts as changed at `updated_at`, and it accepts a merged row as a later one. The file index `_starkeep_sync_records` never merges.

**The cloud reads the change times of an exchange's stored rows first,** with two statements per table. It leaves the app's values in the database, because the stored rows can be far larger than the arriving ones. Each row then takes one transaction of four statements, whether it is new, changed or merged. A write lands only while the row still has the `updated_at` that the merge saw. A row that another container changed in between is read and merged again, at most five times.

The cloud's push handler rejects app-syncable rows whose `appId` is not present in the app-syncable namespaces registry — i.e., rows for an app that is not installed in the cloud. Pull is symmetric: app-specific rows for an app not installed at the destination are not delivered there.

### Three places a fact about a record can live

Given something you know about a common record, there are three homes for it, and the boundaries are easy to confuse:

- **Per-category metadata** lives in a platform-owned per-category table, must be deterministically derivable from the file, and is visible to every app with a grant on a matching category. Image width and height belong here.
- **A cross-app label** lives in `common_data.record_labels`, is an assertion _by a named app_, and is visible to every app that can read the record's type. "This app holds OCR text for this image" belongs here.
- **App-specific metadata** lives in the app's own tables, is unconstrained in shape, and is invisible to other apps. A photo caption a user typed belongs here, even though it is "about" a common-data image.

Two questions separate them:

1. **Is it derivable from the bytes?** If yes, it is per-category metadata, and it is a _fact_: two apps reading the same image see the same width. If no, it is an _assertion_, and whose assertion it is matters — which is why both remaining homes carry attribution and the metadata tables do not.

2. **Who is the audience?** This is the one that decides between a label and app-specific data, and it is not about the content. A caption and an OCR flag are both "an app's claim about a photo"; the difference is that **a caption is the app talking to itself, and a label is the app talking to other apps**. Only the second earns a place in the common plane — along with the caps and the manifest declaration that come with it, which exist precisely because common data is not free.

The corollary: putting an app's private state in a label doesn't just waste quota, it publishes it. And putting a genuinely cross-app assertion in app-specific data makes it unreachable by the apps that need it, which is the gap labels were added to close.

### Timestamps

Every persisted timestamp is in UTC. Time zones apply only when the interface displays a time.

A source can give a local time without its time zone, as older EXIF data does. The import converts such a time to UTC with an assumed offset.

### Per-record residency (a derived state, not a column)

Rows that carry a blob exist in one of six residency states on a given side. Two kinds of row carry a blob: common records (every `kind:"data"` record is blob-backed), and the file-bearing app-syncable rows that live in the reserved `_starkeep_sync_records` table. **These states are derived at read time from facts already on disk, not stored in a status column.** This is non-obvious enough to be worth stating explicitly, because the absence of a `sync_status` column has historically misled both humans and code-reading agents into thinking the state isn't tracked.

The states:

- **Absent** — no row for this id on this side.
- **Staged** — the metadata row is present and references an `objectStorageKey`, the side **wants** those bytes, and they are not here yet.
- **Elided** — the row is present and the side has decided it does **not** want these bytes: the file sits above this node's sync-down ceiling, or a record constraint forbids it here. A standing statement about the node, not a queue position.
- **Evicted** — the side held these bytes and let them go through "Free up space".
- **Resident** — the metadata row is present AND (the record carries no blob, OR the blob is present in this side's object storage).
- **Tombstoned** — `deletedAt` is set on the metadata row. Treated identically to Resident by the sync protocol; the tombstone propagates the same way an update does. Blob garbage collection is a separate concern not handled by sync.

The classification (`residencyOf`) is derived from persisted facts (plus `deletedAt`, which decides Tombstoned) and the node's _current_ policy — never from a stored status:

1. Presence of the metadata row in the appropriate records table.
2. Presence of the blob in this side's object storage (`localObjectStorage.has(key)`).
3. Whether the resident-set index records that this side once held these bytes.
4. What the node's residency rule says about the record right now.

Alongside the state it reports the _reason_ the rule gave, because "arriving" and "above this node's ceiling" read differently to a person.

**The residency rule.** A node may go without a file only because a stand-in can replace it. The node's sync-down ceiling governs the stand-ins and the originals a stand-in can replace — parentless, non-stand-in records whose type has published stand-in standards. Every other file, including derived records, documents and app-private files, arrives on every node and stays there. An explicit fetch brings a file above the ceiling, and "Keep originals here" brings every original that the node has not let go. Nothing removes a file automatically; "Free up space" is the one path, and it removes only what a stand-in can replace, after proving cloud copies.

**Staged has two backstops, and which one applies is the whole of the distinction between it and Evicted.** For a blob an in-flight round is bringing, the backstop is the watermark: while the record is Staged this side's watermark does not advance past its `updated_at`, so the gap persists and the next exchange round surfaces the record again — no retry queue, no reconciliation pass, no `sync_status` column, and zero storage HEAD requests in steady state, because there is no gap to drive any.

For a blob a round declined and the node **now wants**, the backstop is the acquisition queue (`resident_keys` rows with `wanted = 1`). A catalogue scan finds every such file — a stand-in a raised ceiling now covers, an original "Keep originals here" now covers, bytes that went away locally — and the acquisition pass fetches the queue. The scan starts each full sweep by reconciling the index against the disk. The queue survives an advanced watermark, which the watermark by construction cannot.

Evicted is its own state precisely because neither backstop is a _round_: the bytes left long after the watermark passed, so the peer considers them delivered. The route back is an explicit fetch, because the acquisition pass never fetches a file that the node let go on purpose.

Rows that never carry a blob skip the Staged state entirely — row-present implies Resident. These are the non-file app-syncable rows, which live in the per-app tables rather than in `_starkeep_sync_records`. (Common records are always blob-backed, so they never fall in this category; whether an app's syncable row carries a blob is determined by which table it lives in, not by a per-record flag.)

### How a request flows

A request from an app's client to read or write a common-data item, in steady state, looks like this:

1. The browser calls the **app's own server** on the same origin, carrying the app's session cookie (the user). The app's server signs a request to the cloud-data-server with the app's secret (the calling app) and forwards the user's ID token.
2. The **cloud-data-server Lambda** verifies the signature and the token, and **assumes the calling app's per-app data role** for the duration of the request, with the user as the session's `starkeep:userId` tag. The data role's trust policy names the cloud-data-server as a principal, so this is a single hop.
3. Under those assumed credentials, the cloud-data-server constructs DSQL + S3 adapters scoped to the user and runs the operation. The app's grants — declared in its manifest and enforced both by PG GRANTs and by application-layer type filtering on `common_data.records` — determine what it can see and change, within that user's library.
4. Writes update `common_data.records`, the relevant per-category metadata table, and the file in `common-data/<userId>/<category>/...`. Reads return a record + metadata + file URL/contents tuple.

For an **app-specific** operation the same shape applies, but the operation targets the app's own tables and filespace: `app_data.<appId>__<table>` and `apps/<appId>/<userId>/syncable/...`. No other app can see the result; sync only carries it to other locations where the same app is installed.

A **public share** reverses the first step. A visitor's browser calls `/public-shares/<linkToken>/items` with no session, and the cloud-data-server finds the share by its token, assumes the creating app's role tagged with the owner, and reads the labelled records and their stand-ins through the owner-scoped adapter. The browser then fetches the files from CloudFront's `common-data/*` behavior with the signed URLs the page carried. A direct link (`/public-shares/<linkToken>/file/<name>`) takes the same steps for one record and answers with a redirect to its signed URL. The owner creates and manages a share from any device. An app's cloud server calls the cloud-data-server's owner routes directly. A local app calls `/data/public-shares` on the local-data-server, which forwards each request to the cloud with the computer's device token, because shares live only in the cloud.

A **public site** involves no data at all. A visitor's browser asks CloudFront for `/sites/<appId>/<path>`, which answers from the object of the same name in the app assets bucket, filled by the installer from the app's bundle. A viewer-request function adds `index.html` to a path that ends in a slash. No Lambda runs and no user data is reachable, because the site's files were built before install. The site shares its hostname with members' cloud apps, so a viewer-response function adds a `Content-Security-Policy: sandbox` header, which makes the browser run the page in an opaque origin, apart from those apps. A manifest can turn the sandbox off (`publicSite.sandbox: false`). The installer then marks each of the site's objects with S3 metadata, and the function leaves the header off a marked object.

For **sync**, the local-data-server and cloud-data-server perform a single `/sync/exchange` round per channel: each side advertises its per-replica HLC watermarks and ships the records and app-syncable rows it believes the other hasn't seen. A phone runs the same round on the same channels. Both record changes and app-syncable rows are synthesized inline by scanning the respective tables on `updated_at > watermark[nodeId]`, up to the marks that the side took before its first scan — no client-side change-log outbox is involved. Per-record origin-app re-attribution happens inside the cloud-data-server, not at the sync API boundary — the local-data-server does not carry AWS credentials and is not the writer of cloud bytes.

---

## Schema and sync versions

Every store keeps a ledger of the schema migrations it holds: `platform_schema_migrations` in each SQLite store, and `platform.schema_migrations` in the cloud database. Each consumer compares the ledger with the migrations its build knows. A store behind its code is upgraded, or the consumer names `starkeep update --platform`. A store ahead by migrations that only add tables or columns still serves. A store ahead by a breaking migration, one that renames or moves stored data, is refused, because the older code cannot read its layout.

- The local data server runs pending migrations before it listens, after a copy of the database file. admin-web shows "Upgrading" while it runs, and the reason when it fails.
- The cloud database's migrations run inside the cloud data server's install, before `pulumi up`. Only `starkeep update --platform` runs a breaking one: it asks, sets `platform.maintenance`, and clears the flag once the cloud answers. While the flag is set, every route but health answers 503 `upgrading`.
- A cloud migration marked `afterDeploy` waits until the new cloud data server serves, because the code before it would mishandle the result. The new code serves without the migration too. The same install or update runs the migration after the deploy, or before it when a breaking migration with a higher number is pending. A migration can therefore reach a store that already holds a later one, and the output then says "added upgrade 0006_field_hlcs".
- `starkeep update --platform --to <commit>` can move the cloud to code from before `0006_field_hlcs`. That code sends the column inside each row of an app, and a device whose tables lack the column refuses the row until the cloud is updated again. The command warns and goes on, because no row is lost. A device that has the column drops a value inside a row and counts every field as changed with the row.
- A breaking migration can also move stored files. A computer or a phone moves its own files before the migration's transaction. In the cloud, `starkeep update --platform` copies the files while the flag is set, and the originals stay until `starkeep update --cleanup` deletes them. A file that a device uploads to its old place after the copy is copied before the flag clears, or by the cleanup.
- The sync protocol carries its own version, `SYNC_PROTOCOL_VERSION`, in the `Starkeep-Sync-Version` header above version 1. Version 2 is the first whose file keys start with `common-data/`. The cloud answers a sync client on another version with 426, and counts one without the header as version 1. An app never sends the header: the cloud builds the key of an app's upload, so the check leaves the app's `POST /files/presign` alone. A node holds its rounds, keeps its changes, and resumes without a restart once the versions match. The cloud's health reports its version, and `databaseUpgrade`, the newest migration that the running code needs. The update clears the maintenance flag after a failed backup only when the ledger holds that migration, because code whose migration is pending answers members with 503.

## Which apps an account may use

The cloud database keeps a cloud operator's choice of apps per account. `platform.accounts` holds one row for each account that an operator set, and `platform.app_entitlements` lists the apps of each limited account. An account without a row may use every app. The cloud-data-server reads both tables wherever a request reaches an app's data for a person, and it refuses an app that the account may not use. The choice limits the cloud only: an app on a computer keeps working with the local-data-server, and its changes wait there until the cloud operator gives the app back. [data-roles-and-permissions.md](data-roles-and-permissions.md), section "The apps an account may use", names each check.

`platform.accounts.display_name` holds the name of the account's person (STA-463). A cloud operator types the name in admin-web's Users section or with `starkeep user name`. Members will see the name in apps, beside what they share with each other. No app reads a name today, and pages show the email address of a person without a name. A name is one line of plain text with at most 100 characters. Every page that shows a name must escape it.

Deleting an app's kept data (`starkeep uninstall <appId> --cloud --delete-data`) deletes the app from every account's list. An uninstall that keeps the data keeps the lists.

## Why this layout, in one paragraph

The user owns the data; the platform owns the type system, the broker, and the install/uninstall mechanism; apps are tenants with declared, narrow access. Common data is structurally cross-app and outlives any one app, so it lives in a single platform-owned records table and a typed file layout that the cloud-data-server brokers access to. App-specific data is structurally per-app, so it lives in a namespaced schema and filespace that is invisible to other apps. Uninstall keeps it, and deleting it is a separate, explicit action at each location. The cloud-data-server is the only service in the cloud that touches data, and it does so under the calling app's identity rather than its own, for the user the request names, so every byte is attributable and every library stays its owner's. The local-data-server is its on-device twin, built from the same data-plane primitives and the same access-grant predicate, so authorization and typing mistakes surface in the same shape during development as they do in production. The admin app, which the human user drives, never appears on the data path — it deploys, installs, and uninstalls, and stops there.
