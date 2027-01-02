# App data

This file specifies an app's own data on Starkeep: the tables an app declares, the rows it writes and queries, the entries that all users of an app keep together, its private files, analysis reads over a snapshot of its rows, its background jobs, and the credential vault that keeps third-party secrets for those jobs. An app developer writes and reads rows, files, jobs, and secrets through the data servers' app-facing routes and the app client. A member turns a job on at the platform's consent page and manages it on the connections page. A cloud operator's AWS access meets the vault only to delete secrets. The examples use an app called "planner" that declares a `projects` table and a `tasks` table with a `project_id` column.

Related files:

- [app-lifecycle.md](app-lifecycle.md): declaring tables and jobs in the manifest, the install consent dialog's jobs panel, tables added at update, and app data kept across uninstall and reinstall, including Delete data and `starkeep uninstall --cloud --delete-data`.
- [users-and-access.md](users-and-access.md): which member's rows an app session reaches, outside-client tokens and their modes, and the consent and connections pages' host.
- [common-data.md](common-data.md): common records, labels, and how the records, metadata, and label routes apply the query grammar.
- [sync.md](sync.md): how an app's rows reach the member's other devices and the cloud.
- [uploads-and-file-bytes.md](uploads-and-file-bytes.md): uploading an app's private files and moving their bytes.
- [cloud-runtime.md](cloud-runtime.md): the job dispatcher as a cloud operator sees it.
- [app-development.md](app-development.md): the app client and SDK as a whole, and the example app.

## Tables and rows

An app declares its tables under `infraRequirements.appSpecificSyncable` in its manifest. The manifest rules belong to [app-lifecycle.md](app-lifecycle.md) (APP-LIFE-176). Each table holds the app's rows for each member, apart from every other app. Section "App shared data" specifies the tables that all users of an app read and write together.

### Declared tables

```gherkin
@local @cloud
Scenario: [APP-DATA-001] An app reads and writes rows only in the tables its manifest declares
  # Intent: confirmed
  Given an app developer's app "planner" declares the tables "projects" and "tasks"
  When the app writes a row to "budgets"
  Then the write fails with a bad-request error that reads "App \"planner\" did not declare app-syncable table \"budgets\""
  And a read of "budgets" fails with the same error
```

```gherkin
@local @cloud
Scenario: [APP-DATA-002] An app that declares no tables gets a not-found answer that names the missing declaration
  # Intent: confirmed
  Given an app developer's app declares no app tables
  When the app reads or writes any row
  Then the app receives a not-found answer that reads "App did not declare appSpecificSyncable in its manifest"
  And the answer carries no "skipped" field, so the app can tell it from a missing row
```

```gherkin
@local @cloud
Scenario: [APP-DATA-003] An app cannot reach the platform's own bookkeeping tables
  # Intent: confirmed
  Given an app developer's app "planner" declares app tables and private files
  When the app reads or writes the table "_starkeep_sync_records"
  Then the request fails with a bad-request error that reads "Table \"_starkeep_sync_records\" is reserved by the sync runtime and not writable by apps"
```

```gherkin
@local @cloud
Scenario Outline: [APP-DATA-580] An app cannot reach the column in which the platform records when each field changed
  # Intent: confirmed
  # Test: packages/storage-adapter/__tests__/field-hlcs-column.test.ts › "collectRowPage > leaves the column out of rows read without a select (APP-DATA-580)"
  # Test: packages/common-data-api/__tests__/app-row-writes.test.ts › "the column that holds the HLC of each field > is unknown to a read's select, where and order (APP-DATA-580)"
  # Test: packages/common-data-api/__tests__/app-row-writes.test.ts › "the column that holds the HLC of each field > is refused in an app's insert, patch and key, and nothing is written (APP-DATA-580)"
  # Test: packages/admin-manifest/__tests__/validate.test.ts › "syncable table column rules > rejects the column that holds the HLC of each field, also in an index (APP-DATA-580)"
  # Test: packages/storage-adapter/src/conformance/app-syncable-query.ts › "a row edited field by field has the columns of any other row (APP-DATA-580)"
  # Coverage: partial. The tests call the stores and the code that both share; no test reads or writes such a task through a data server.
  Given an app developer's app holds tasks, and one task was edited field by field
  When the app <attempt>
  Then <outcome>

  Examples:
    | attempt                                                                    | outcome                                                                                      |
    | reads the tasks without a "select"                                         | the edited task carries the same columns as a task that nobody edited                        |
    | names the column "_starkeep_field_hlcs" in a read's select, where or order | the read fails with a bad-request error that names the column as unknown                     |
    | posts or patches a task with a value for "_starkeep_field_hlcs"            | the write fails with a bad-request error that names the column, and the task stays as it was |
    | declares a column "_starkeep_field_hlcs" in its manifest                   | the install refuses the manifest and says that the sync runtime reserves the name            |
```

```gherkin
@local @cloud
Scenario: [APP-DATA-004] Two apps that declare a table with the same name keep separate rows
  # Intent: confirmed
  # Note: Each app's tables live under the app's own name: `app_data.<appId>__<table>` in the cloud, `<appId>_syncable_<table>` on a computer.
  Given an app developer's two apps each declare a table called "notes"
  When the first app writes a note
  Then the second app's "notes" table does not hold the note
  And the first app reads its note back
```

```gherkin
@local
Scenario: [APP-DATA-005] Another app, even Drive, cannot read an app's own rows
  # Intent: confirmed
  # Note: The common-record half of this behavior is SHARED-020 in common-data.md.
  Given an app developer's app keeps notes in its own table on a member's computer
  When the app developer signs a request for the app's notes table with Drive's credentials
  Then the request fails
  And Drive receives none of the app's notes, although Drive reads every type of common record
```

### App tables in the cloud

In the cloud, every app's own tables live in one place in the cloud's database, and each app reaches only its own. A deployment holds any number of apps, up to the database's 1,000 tables.

```gherkin
@cloud
Scenario: [APP-DATA-161] A cloud operator installs more apps than one deployment held before, and each app keeps its own rows
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/integration/cloud-app-data.test.ts › "a cloud with more apps than its database holds schemas > installs eleven apps, and each reads its own rows alone (APP-DATA-161)"
  # Coverage: partial. The test installs the apps' tables and roles alone, with no app code.
  # Note: Before the move, the cloud's database held at most ten schemas, which capped a deployment at about six apps with their kept data (STA-296).
  Given a deployment that holds ten apps in the cloud, each keeping rows in its own tables
  When the cloud operator installs another app that keeps rows in its own tables
  Then the install finishes
  And each of the eleven apps reads its own rows as before
```

```gherkin
@cloud
Scenario: [APP-DATA-162] Another app, even Drive, cannot read an app's own rows in the cloud
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/integration/cloud-app-data.test.ts › "what an app's database role reaches in app_data > gives starkeep_drive no right on any table of planner (APP-DATA-162)"
  # Test: packages/admin-installer/__tests__/integration/cloud-app-data-migration.test.ts › "the move of every app's tables into app_data > leaves each app's role its own tables alone, and no right on a later one (APP-DATA-162)"
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > every app's rows are in the one place, and each table answers its own app alone (MIGRATE-025, APP-DATA-162)"
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > an app's role, signed in through its IAM role, writes its own table and is refused another app's (APP-DATA-162)"
  # Test: e2e-aws/src/full-database.test.ts › "the move of the apps' tables on a database with no schema left, on a real AWS account > gives Drive's role its own table and no other app's (APP-DATA-162)"
  # Coverage: partial. The tests connect as the app's database role, the cloud ones through its IAM role, and no test signs a request to the cloud data server.
  # Note: [APP-DATA-005](app-data.md) states the same on a computer.
  Given an app developer's app keeps notes in its own table in the cloud
  When the app developer signs a request for the app's notes table with Drive's credentials
  Then the request fails
  And Drive receives none of the app's notes, although Drive reads every type of common record
```

```gherkin
@cloud
Scenario: [APP-DATA-163] A cloud operator whose cloud database has no room for an app's tables is refused before any change
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/cloud-app-tables.test.ts › "an install that the cloud database cannot hold (R54) > names the room that is left and what the app needs (APP-DATA-163)"
  # Test: packages/admin-installer/__tests__/orchestrator.test.ts › "install > changes nothing when the cloud database has too little room for the app's tables (APP-DATA-163)"
  # Note: The cloud's database holds at most 1,000 tables. Each app takes its own tables plus two or three that the platform keeps for it.
  Given the cloud's database has room for 5 more tables
  When the cloud operator runs "starkeep install <app> --cloud" for an app that needs 10 tables
  Then the output says "The cloud database has room for 5 more tables, and <app> needs 10. Delete an uninstalled app's data first."
  And the cloud operator finds the cloud's database and the cloud's apps as they were
  And the command exits with status 1
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-164] A cloud operator whose app has a table that the cloud cannot name is refused before any change
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/cloud-app-tables.test.ts › "an install that the cloud database cannot hold (R54) > names a table that the cloud cannot name (APP-DATA-164)"
  # Note: The cloud names a table `<app>__<table>`, with each hyphen of the app's ID as an underscore, and a name holds at most 63 characters (R54).
  Given an app developer's app "planner" declares the table "<table>"
  And <state of the cloud>
  When the cloud operator runs "starkeep install planner --cloud"
  Then the output says "<message>"
  And the cloud operator finds the cloud's database and the cloud's apps as they were
  And the command exits with status 1

  Examples:
    | table                              | state of the cloud                                               | message                                                                        |
    | a name of 60 characters            | the cloud holds no other app                                     | planner's table <table> has a name too long for the cloud database.            |
    | daily__notes                       | the cloud holds an app "planner--daily" with the table "notes"   | planner's table daily__notes has the same name as another app's in the cloud.  |
```

```gherkin
@cloud
Scenario: [APP-DATA-165] A cloud operator whose app has an ID that is too long for the cloud is refused before any change
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/cloud-app-tables.test.ts › "an install that the cloud database cannot hold (R54) > names the app's ID when no table of the app can fit (APP-DATA-165)"
  # Note: The platform keeps tables of its own for every app, under the app's ID. The longest of their names leaves 36 characters for the ID.
  Given an app developer's app has an ID of 37 characters
  When the cloud operator runs "starkeep install <app> --cloud"
  Then the output says "The app ID <app> is too long for the cloud, which allows 36 characters."
  And the cloud operator finds the cloud's database and the cloud's apps as they were
  And the command exits with status 1
```

### Writing rows

Three routes write to `/app-data/db/<table>`. `POST` upserts a row, `PATCH` changes named columns of one row, and `DELETE` records a deletion. Each answer says what the write did.

```gherkin
@local @cloud
Scenario: [APP-DATA-006] An app creates a row and reads it back with its write stamp
  # Intent: confirmed
  Given an app developer's app "planner" declares a "tasks" table keyed by "id"
  When the app posts {"row": {"id": "t1", "title": "Buy paint"}} to "tasks"
  Then the app receives {"ok": true, "changes": 1}
  And a read of "tasks" that selects "id,title,updated_at" returns the row with an "updated_at" stamp the platform wrote
```

```gherkin
@local @cloud
Scenario: [APP-DATA-007] Posting a row on an existing key overwrites the named columns and brings back a deleted row
  # Intent: confirmed
  Given an app developer's app deleted the task "t1"
  When the app posts a row with the id "t1" without ifAbsent
  Then the app receives {"ok": true, "changes": 1}
  And the task "t1" appears in reads again with the posted values
```

```gherkin
@local @cloud
Scenario Outline: [APP-DATA-008] A seed write with ifAbsent lands only when no live or deleted row holds the key
  # Intent: confirmed
  # Note: The guarantee holds on one surface. A surface that has not yet received a deletion from another surface still writes the seed, and the later write wins at sync. A table with a composite key compares the whole key.
  Given an app developer's app seeds a starter task with a fixed id
  And <state>
  When the app posts the starter task with "ifAbsent": true
  Then the app receives <answer>
  And <result>

  Examples:
    | state                                    | answer                                                 | result                                       |
    | no row has ever held the id              | {"ok": true, "changes": 1}                             | the starter task appears in reads            |
    | the member edited the starter task       | {"ok": true, "changes": 0, "skipped": "live"}          | the member's edit stays                      |
    | the member deleted the starter task      | {"ok": true, "changes": 0, "skipped": "deleted"}       | the starter task stays out of every read     |
```

```gherkin
@local @cloud
Scenario: [APP-DATA-009] A patch writes only the named columns and leaves the rest
  # Intent: confirmed
  Given an app developer's app holds the task "t1" with a title and a due date
  When the app sends PATCH {"where": {"id": "t1"}, "patch": {"title": "Buy blue paint"}}
  Then the app receives {"changes": 1}
  And a read of "t1" shows the new title and the old due date
```

```gherkin
@local @cloud
Scenario Outline: [APP-DATA-010] A patch of a missing or deleted row gets a not-found answer marked missing
  # Intent: confirmed
  Given an app developer's app <state>
  When the app sends a patch for the task "t9"
  Then the app receives a not-found answer {"error": "No live row holds that key", "changes": 0, "skipped": "missing"}
  And no task "t9" appears in reads

  Examples:
    | state                                    |
    | never wrote the task "t9"                |
    | deleted the task "t9"                    |
```

```gherkin
@local @cloud
Scenario: [APP-DATA-011] A deleted row leaves every read, and a retried delete still succeeds
  # Intent: confirmed
  Given an app developer's app holds the task "t1"
  When the app sends DELETE {"where": {"id": "t1"}} twice
  Then the first delete answers {"changes": 1}
  And the second delete answers {"changes": 0, "skipped": "deleted"} with success
  And no read returns the task "t1"
```

```gherkin
@local @cloud
Scenario: [APP-DATA-012] Deleting a key no row ever held gets a not-found answer marked missing
  # Intent: confirmed
  # Note: An MCP tool or an API built on the row routes can pass this 404 through as "not found" without a read beforehand.
  Given an app developer's app never wrote the task "t9"
  When the app sends DELETE {"where": {"id": "t9"}}
  Then the app receives a not-found answer {"error": "No live row holds that key", "changes": 0, "skipped": "missing"}
```

```gherkin
@local @cloud
Scenario: [APP-DATA-013] A guarded patch or delete whose stamp is out of date gets a conflict and changes nothing
  # Intent: confirmed
  # Note: The guard covers clients of one data server. Across surfaces, the later change of each field wins (SYNC-020).
  Given an app developer's app read the task "t1" with its "updated_at" stamp
  And another tab of the app changed the task since that read
  When the app sends a patch or a delete of "t1" with "ifUpdatedAt" set to the stamp it read
  Then the app receives a conflict {"error": "The row changed since the stamp the write named", "changes": 0, "skipped": "stale"}
  And the task keeps the other tab's change
```

```gherkin
@local @cloud
Scenario: [APP-DATA-014] A write that loses to a newer stamp gets a conflict marked superseded
  # Intent: confirmed
  Given an app developer's app holds the task "t1" with a stamp that synced from a surface whose clock runs ahead
  When the app posts, patches, or deletes "t1" before its own clock passes that stamp
  Then the app receives a conflict {"error": "A newer write to the row won, so this write changed nothing", "changes": 0, "skipped": "superseded"}
  And the task keeps the newer values
```

```gherkin
@local @cloud
Scenario Outline: [APP-DATA-015] A write that names the other route's condition is refused and writes nothing
  # Intent: confirmed
  # Note: A misplaced condition sent as null is refused the same way, so a guard never silently goes missing.
  Given an app developer's app holds the task "t1"
  When the app sends <method> to "tasks" with "<condition>" in the body
  Then the write fails with a bad-request error that reads "<message>"
  And the task "t1" is unchanged

  Examples:
    | method | condition   | message                                                        |
    | POST   | ifUpdatedAt | POST does not take ifUpdatedAt. It takes ifAbsent only.        |
    | PATCH  | ifAbsent    | PATCH does not take ifAbsent. It takes ifUpdatedAt only.       |
    | DELETE | ifAbsent    | DELETE does not take ifAbsent. It takes ifUpdatedAt only.      |
```

```gherkin
@local @cloud
Scenario Outline: [APP-DATA-016] A malformed ifAbsent or ifUpdatedAt is refused rather than ignored
  # Intent: confirmed
  Given an app developer's app holds the task "t1"
  When the app sends <method> with <condition>
  Then the write fails with a bad-request error that reads "<message>"
  And the task "t1" is unchanged

  Examples:
    | method | condition                               | message                                                          |
    | POST   | "ifAbsent": "true"                      | ifAbsent must be a boolean                                       |
    | PATCH  | "ifUpdatedAt": "2026-11-23T10:00:00Z"   | ifUpdatedAt must be a row's updated_at, as a read returned it    |
```

```gherkin
@local @cloud
Scenario Outline: [APP-DATA-017] A patch or delete that does not name the whole primary key is refused and changes nothing
  # Intent: confirmed
  # Note: "No column" means the body `{"where": {}, …}`. The text comes from `packages/storage-adapter/src/database/app-syncable-rows.ts`. A seed write with ifAbsent that lacks part of the key is refused too.
  Given an app developer's app declares a "members" table keyed by "project_id" and "user"
  When the app sends <method> with a where that names <names>
  Then the write fails with a bad-request error that reads "<message>"
  And every row of "members" is unchanged

  Examples:
    | method | names             | message                                                                                                                                         |
    | PATCH  | no column         | app-syncable update for planner.members carries no "where" — a keyless update would match every row in the table and is refused                 |
    | DELETE | no column         | app-syncable delete for planner.members carries no "where" — a keyless delete would match every row in the table and is refused                 |
    | PATCH  | only "project_id" | app-syncable update for planner.members names only part of the primary key (missing user) — a partial key matches more rows than the one it came from and is refused |
    | DELETE | only "project_id" | app-syncable delete for planner.members names only part of the primary key (missing user) — a partial key matches more rows than the one it came from and is refused |
```

```gherkin
@local @cloud
Scenario Outline: [APP-DATA-018] A write body without its row, where, or patch is refused
  # Intent: confirmed
  Given an app developer's app declares a "tasks" table
  When the app sends <method> to "tasks" with the body <body>
  Then the write fails with a bad-request error that reads "<message>"

  Examples:
    | method | body                       | message                    |
    | POST   | {}                         | row is required            |
    | PATCH  | {"where": {"id": "t1"}}    | where and patch are required |
    | DELETE | {}                         | where is required          |
```

```gherkin
@local @cloud
Scenario: [APP-DATA-1160] An app developer's app cannot save an entry with a text of more than 1 MB
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/app-data.test.ts › "declared-table CRUD > refuses an entry that is too large for the cloud, and keeps the stored one (APP-DATA-1160)"
  # Test: packages/app-client/__tests__/browser-handler.test.ts › "the row API from the replica > refuses an entry that is too large for the cloud, as the data servers do (APP-DATA-1160)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/routes-db.test.ts › "/app-data routes > refuses an entry that is too large for the database, and writes nothing (APP-DATA-1160)"
  # Note: The cloud's database stores at most 1 MiB in one text. The limit also holds on a computer without a cloud, so the entries can reach a cloud that the person adds later.
  Given an app developer's app declares a "notes" table, and the note "n1" holds a short text
  When the app saves a new note, or changes "n1", with a text of 1,000,001 bytes
  Then the app receives a bad-request answer with the code "entry-too-large" and the sentence "One text of an entry may hold at most 1 MB"
  And "n1" keeps its short text, and no new note appears
  And a computer, a browser's offline copy and the cloud give the same answer
```

```gherkin
@local @cloud
Scenario: [APP-DATA-1161] An app developer's app cannot let an entry grow above 2 MB in small changes
  # Intent: confirmed
  # Test: packages/storage-sqlite/__tests__/app-syncable-conformance.test.ts › "the size of an entry that an app saves — SQLite"
  # Test: packages/storage-aurora-dsql/__tests__/integration/app-syncable-conformance.test.ts › "the size of an entry that an app saves — the DSQL applier, executed"
  # Coverage: partial. The groups hold one test for this scenario, and it reads the code of the refusal in the stores, not the app's answer.
  # Note: The whole entry counts, with the columns that the platform fills. An entry that takes more than 2.4 MB in a sync request gets the same code, for example a text of 700,000 quotation marks.
  Given an entry of an app developer's app holds almost 2 MB in several texts
  When the app sends a change of one text that would bring the entry above 2 MB
  Then the app receives a bad-request answer with the code "entry-too-large"
  And the entry stays as it was
```

```gherkin
@local @cloud
Scenario: [APP-DATA-1162] An app developer's app can shorten and delete an entry that is above the limit already
  # Intent: confirmed
  # Test: packages/storage-sqlite/__tests__/app-syncable-conformance.test.ts › "the size of an entry that an app saves — SQLite"
  # Test: packages/storage-aurora-dsql/__tests__/integration/app-syncable-conformance.test.ts › "the size of an entry that an app saves — the DSQL applier, executed"
  # Coverage: partial. The groups hold one test for this scenario, and it writes to the stores, not through the app's requests.
  # Note: A device can hold such an entry from an earlier Starkeep version. SYNC-1064 says when the later entries reach the cloud.
  Given a computer holds an entry of an app developer's app with a text of 3 MB
  When the app saves the entry with a slightly shorter text
  Then the computer stores the shorter text, although the entry is still above the limit
  And a change that leaves the entry as large as before gets a bad-request answer with the code "entry-too-large"
  And the app can delete the entry
```

### Column types

Column types are `text`, `integer`, `bigint`, `real`, `blob`, `boolean`, and `timestamp`. The write path enforces each declared type.

```gherkin
@local @cloud
Scenario Outline: [APP-DATA-019] A value that does not match its column's declared type is refused, and nothing is written
  # Intent: confirmed
  # Note: The value descriptions come from `packages/common-data-api/src/query/values.ts` (`describe`): an array reads "an array", an object "an object", and any other value its JSON type and spelling. A filter value that does not match its column is refused with the same message, without the table prefix.
  Given an app developer's app declares the "tasks" column "<column>" as <type>
  When the app posts a task whose "<column>" is <value>
  Then the write fails with a bad-request error that reads "tasks: \"<column>\" is declared <type> and received <received>: <detail>"
  And no task is written

  Examples:
    | column   | type    | value  | received       | detail                         |
    | title    | text    | 42     | number 42      | expected a string              |
    | estimate | integer | 1.5    | number 1.5     | expected a whole number        |
    | weight   | real    | "1.5"  | string "1.5"   | expected a number              |
    | done     | boolean | 2      | number 2       | expected true, false, 0 or 1   |
    | done     | boolean | "yes"  | string "yes"   | expected true, false, 0 or 1   |
```

```gherkin
@local @cloud
Scenario: [APP-DATA-020] A timestamp column accepts only canonical ISO-8601 in UTC at millisecond precision
  # Intent: confirmed
  Given an app developer's app declares the "tasks" column "due" as timestamp
  When the app posts a task whose "due" is "2026-01-01T00:00:00Z"
  Then the write fails with a bad-request error that reads "tasks: \"due\" is declared timestamp and received string \"2026-01-01T00:00:00Z\": expected canonical ISO-8601 in UTC, e.g. 2026-09-09T00:00:00.000Z"
  And a task whose "due" is "2026-01-01T00:00:00.000Z", as JavaScript's toISOString() writes it, is accepted
```

```gherkin
@local @cloud
Scenario: [APP-DATA-021] A boolean column takes true, false, 0, or 1 and always reads back as true or false
  # Intent: confirmed
  Given an app developer's app declares the "tasks" column "done" as boolean
  When the app writes one task with "done" set to 1 and another with "done" set to false
  Then a read returns "done" as true and as false
  And a read of the same rows after they sync to the other surface returns the same values
```

```gherkin
@local @cloud
Scenario: [APP-DATA-022] Numbers and timestamps read back in one form on both surfaces
  # Intent: confirmed
  Given an app developer's app declares bigint, real, and timestamp columns
  When the app writes rows on a computer and in the cloud and reads them back on each
  Then a bigint, a real at full double precision, and a timestamp each read back with the same value and form on both surfaces
  And an average over an integer column comes back as one number type on both surfaces
```

```gherkin
@local @cloud
Scenario: [APP-DATA-023] A write that names a column the table does not declare is refused
  # Intent: confirmed
  # Note: The type check passes an undeclared key through, and the database refuses it, so the message is the database's own and differs between the two surfaces (`packages/common-data-api/src/app-syncable/factory.ts`, `validateRow`).
  Given an app developer's app declares a "tasks" table without a "colour" column
  When the app posts a task with a "colour" value
  Then the write fails with a bad-request error
  And no task is written
```

## Querying rows

`GET /app-data/db/<table>` takes the query grammar that both data servers share: `where`, `select`, `join`, `order`, `limit`, `page_token`, and `aggregate`. The records, metadata, and label routes apply the same grammar, and [common-data.md](common-data.md) states how. The answer is `{rows, truncated, page_token}`, or `{groups, truncated}` for an aggregate.

### Filters

```gherkin
@local @cloud
Scenario: [APP-DATA-024] An app filters, selects, orders, and limits rows in one request
  # Intent: confirmed
  Given an app developer's app holds tasks in several projects
  When the app reads "tasks" with where {"project_id": "p1", "due": {"lte": "2026-12-01T00:00:00.000Z"}}, select "id,title,due", order [{"col": "due"}], and limit 50
  Then the app receives only project "p1"'s tasks due by that time, earliest first
  And each row holds only "id", "title", and "due"
```

```gherkin
@local @cloud
Scenario: [APP-DATA-025] Equality with null finds the rows where the column is empty
  # Intent: confirmed
  Given an app developer's app holds tasks with and without an assignee
  When the app reads "tasks" with where {"assignee": null}
  Then the app receives exactly the tasks that have no assignee
```

```gherkin
@local @cloud
Scenario: [APP-DATA-026] A not-equal filter keeps the rows where the column is empty
  # Intent: confirmed
  # Note: Bare SQL's `<>` drops the empty rows. The grammar keeps them on both surfaces, so `ne` is the exact complement of equality.
  Given an app developer's app holds tasks assigned to "ana", to "ben", and to nobody
  When the app reads "tasks" with where {"assignee": {"ne": "ana"}}
  Then the app receives the tasks assigned to "ben" and the tasks assigned to nobody
```

```gherkin
@local @cloud
Scenario: [APP-DATA-027] An is filter tests for null, true, or false
  # Intent: confirmed
  Given an app developer's app declares the "tasks" column "done" as boolean
  When the app reads "tasks" with where {"done": {"is": true}}
  Then the app receives exactly the tasks whose "done" is true
  And where {"due": {"is": null}} returns exactly the tasks with no due date
```

```gherkin
@local @cloud
Scenario: [APP-DATA-028] A not_in filter keeps the rows where the column is empty
  # Intent: confirmed
  Given an app developer's app holds tasks with the status "open", "blocked", "done", and no status
  When the app reads "tasks" with where {"status": {"not_in": ["done"]}}
  Then the app receives the open tasks, the blocked tasks, and the tasks with no status
```

```gherkin
@local @cloud
Scenario: [APP-DATA-029] Timestamp filters compare instants
  # Intent: confirmed
  Given an app developer's app holds tasks whose "due" values fall on either side of noon UTC on one day
  When the app reads "tasks" with where {"due": {"gt": "2026-12-01T12:00:00.000Z"}}
  Then the app receives exactly the tasks due after that instant
```

```gherkin
@local @cloud
Scenario: [APP-DATA-030] Deleted rows never appear in a query
  # Intent: confirmed
  Given an app developer's app deleted the task "t1"
  When the app reads "tasks" with any filter, order, or aggregate
  Then no answer includes or counts the task "t1"
```

### Text matching

```gherkin
@local @cloud
Scenario: [APP-DATA-031] A prefix filter matches a literal start, case-sensitively
  # Intent: confirmed
  Given an app developer's app holds the tasks "Buy paint", "buy brushes", and "50% off sale"
  When the app reads "tasks" with where {"title": {"prefix": "Buy"}}
  Then the app receives "Buy paint" and not "buy brushes"
  And where {"title": {"prefix": "50%"}} returns only "50% off sale", because "%" in a prefix is a plain character
```

```gherkin
@local @cloud
Scenario: [APP-DATA-032] A like filter matches wildcards anywhere, case-sensitively on both surfaces
  # Intent: confirmed
  # Note: `%` matches any run of characters and `_` matches exactly one. A pattern that starts with `%` scans, as an equality filter on an unindexed column does.
  Given an app developer's app holds the tasks "Buy paint", "Repaint the door", and "PAINT samples"
  When the app reads "tasks" with where {"title": {"like": "%paint%"}}
  Then the app receives "Buy paint" and "Repaint the door" and not "PAINT samples"
  And the computer and the cloud return the same rows for the same pattern
```

```gherkin
@local @cloud
Scenario: [APP-DATA-033] A like pattern escapes a wildcard with a backslash
  # Intent: confirmed
  Given an app developer's app holds the tasks "50% done" and "500 done"
  When the app reads "tasks" with a like pattern of "50\%%"
  Then the app receives "50% done" and not "500 done"
```

### Order, limit, and pages

```gherkin
@local @cloud
Scenario: [APP-DATA-034] Rows come back in the order the app names, with empty values where the app says
  # Intent: confirmed
  # Note: `dir` defaults to `asc` and `nulls` to `last`. The two databases default the null position differently, so the grammar always states one.
  Given an app developer's app holds tasks with and without a due date
  When the app reads "tasks" with order [{"col": "due", "dir": "desc", "nulls": "first"}]
  Then the tasks with no due date come first on both the computer and the cloud
  And the rest follow latest first, with ties broken by the primary key
```

```gherkin
@local @cloud
Scenario: [APP-DATA-035] The older flat order spelling still works and carries a deprecation notice
  # Intent: confirmed
  # Note: The JSON spelling carries no such header. The data server logs one line per app per process for the flat spelling. The flat spelling cannot name a joined column.
  Given an app developer's app still sends order "due.desc"
  When the app reads "tasks"
  Then the app receives the same rows as with order [{"col": "due", "dir": "desc"}]
  And the answer carries the header "Deprecation: @1794960000" and a "Link" header to the app authoring guide with rel="deprecation"
```

```gherkin
@local @cloud
Scenario: [APP-DATA-036] A page holds 30 rows unless the app names a limit, and at most 500
  # Intent: confirmed
  Given an app developer's app holds 600 tasks
  When the app reads "tasks" without a limit
  Then the app receives 30 tasks with "truncated" true
  And a read with limit 500 returns 500 tasks
```

```gherkin
@local @cloud
Scenario: [APP-DATA-037] An app pages through a table with the page token and sees every row exactly once
  # Intent: confirmed
  Given an app developer's app holds 75 tasks, some with no due date
  When the app reads "tasks" ordered by due date with limit 20 and follows each "page_token" until "truncated" is false
  Then the app receives every task exactly once, including the tasks with no due date
```

```gherkin
@local @cloud
Scenario: [APP-DATA-038] A page token from a read under one order is refused under another
  # Intent: confirmed
  Given an app developer's app holds a page token from a read ordered by due date
  When the app sends the token with order [{"col": "title"}]
  Then the read fails with a bad-request error that starts "page_token was cut under a different ordering"
  And the error names the order to re-request the first page under
```

```gherkin
@local @cloud
Scenario: [APP-DATA-039] A page token the server did not issue is refused
  # Intent: confirmed
  Given an app developer's app builds its own page token
  When the app sends the token to "tasks"
  Then the read fails with a bad-request error that reads "page_token is not a token this server issued"
```

```gherkin
@local @cloud
Scenario: [APP-DATA-040] A page cut short by the 4 MB response budget is marked truncated
  # Intent: confirmed
  # Note: A short page is never a complete result unless `truncated` is false.
  Given an app developer's app holds 500 tasks with long descriptions that together exceed 4 MB
  When the app reads "tasks" with limit 500
  Then the app receives fewer than 500 tasks with "truncated" true and a "page_token"
  And following the token returns the remaining tasks
```

### Refused queries

```gherkin
@local @cloud
Scenario Outline: [APP-DATA-041] A query the grammar cannot read is refused with a message that names the fix
  # Intent: confirmed
  # Note: The in-list row assumes the filter is on "status". A refused query never falls back to ignoring the part it could not read.
  Given an app developer's app declares a "tasks" table
  When the app reads "tasks" with <query>
  Then the read fails with a bad-request error that reads <message>

  Examples:
    | query                                     | message                                                                                                                                                     |
    | the parameter done=false                  | "\"done\" is not a query parameter. Filters go under where as JSON, e.g. where={\"done\":\"false\"}. Parameters: where, select, aggregate, order, limit, page_token, include, join" |
    | where {done: false}                       | a message that starts "where must be JSON:"                                                                                                                 |
    | where {"colour": "red"}                   | "\"colour\" is not a column of \"tasks\""                                                                                                                    |
    | where {"title": {"matches": "x"}}         | "\"matches\" is not an operator; supported operators are eq, ne, lt, lte, gt, gte, in, not_in, is, prefix, like"                                            |
    | where {"title": {}}                       | "where[\"title\"] is an empty object and asks nothing"                                                                                                      |
    | where {"title": {"in": "open"}}           | "in takes a JSON array or a subquery; \"title\" received something else"                                                                                    |
    | an in list of 501 values                  | "in takes at most 500 values; \"status\" received 501"                                                                                                      |
    | where {"estimate": {"prefix": "1"}}       | "prefix applies to a text or timestamp column; \"estimate\" is integer"                                                                                     |
    | where {"estimate": {"like": "1%"}}        | "like applies to a text or timestamp column; \"estimate\" is integer"                                                                                       |
    | where {"title": {"like": ""}}             | "like takes a non-empty pattern"                                                                                                                            |
    | a like pattern of 201 characters          | "like pattern is 201 characters; the maximum is 200"                                                                                                        |
    | a like pattern holding "\d"               | "\d is not a like escape: only \%, \_ and \\ are meaningful. like matches wildcards, not character classes: % is any run of characters and _ is exactly one" |
    | a like pattern that ends in a lone "\"    | "like pattern ends in a lone \; write \\ for a literal backslash"                                                                                       |
    | where {"title": {"is": true}}             | "is true/false applies to a boolean column; \"title\" is text"                                                                                              |
    | order [{"col": "due", "dir": "down"}]     | "an order term's dir must be \"asc\" or \"desc\""                                                                                                           |
    | order "due.tasks"                         | "\"tasks\" is not an order modifier; use asc, desc, nullsfirst or nullslast. A column of a joined table needs the JSON form of order, such as [{\"col\":\"due.tasks\"}]" |
    | limit 501                                 | "limit must be at most 500"                                                                                                                                 |
    | limit 0                                   | "limit must be a whole number of at least 1"                                                                                                                |
```

```gherkin
@local @cloud
Scenario Outline: [APP-DATA-042] A filter whose answer is known in advance is refused rather than answered
  # Intent: confirmed
  Given an app developer's app declares a "tasks" table whose "id" is NOT NULL
  When the app reads "tasks" with where <filter>
  Then the read fails with a bad-request error that reads <message>

  Examples:
    | filter                                   | message                                                                                                         |
    | {"status": {"in": []}}                   | "in with an empty list matches nothing; omit the predicate"                                                    |
    | {"status": {"not_in": []}}               | "not_in with an empty list matches everything; omit the predicate"                                             |
    | {"due": {"lt": null}}                    | "lt against null is never true; use {\"is\": null} to test for absence"                                        |
    | {"id": {"is": null}}                     | "\"id\" is NOT NULL, so is null matches nothing"                                                              |
    | {"id": null}                             | "\"id\" is NOT NULL, so a null predicate matches nothing"                                                     |
    | {"status": {"not_in": ["done", null]}}   | "not_in cannot hold null; not_in already keeps the rows where \"status\" is null, and {\"ne\": null} beside it drops them" |
```

```gherkin
@local @cloud
Scenario Outline: [APP-DATA-043] Ordering comparisons refuse boolean and blob columns
  # Intent: confirmed
  # Note: A flag answers every question with `is`, equality, and `ne`. A blob may still appear in `select`.
  Given an app developer's app declares "done" as boolean and "cover" as blob
  When the app reads "tasks" with <query>
  Then the read fails with a bad-request error that reads <message>

  Examples:
    | query                               | message                                               |
    | where {"done": {"lt": true}}        | "\"done\" is a boolean and has no ordering"           |
    | order [{"col": "done"}]             | "\"done\" is a boolean and has no ordering"           |
    | where {"cover": {"gt": "x"}}        | "\"cover\" is a blob and has no ordering"             |
    | where {"cover": "x"}                | "\"cover\" is a blob and cannot appear in a predicate" |
```

```gherkin
@local @cloud
Scenario Outline: [APP-DATA-044] An app names the platform's stamp columns only where the grammar allows them
  # Intent: confirmed
  Given an app developer's app declares a "tasks" table
  When the app reads "tasks" with <query>
  Then <outcome>

  Examples:
    | query                                           | outcome                                                                                                                                     |
    | select "id,updated_at" and order by updated_at  | the app receives each task's id and stamp in stamp order                                                                                   |
    | where {"updated_at": {"gt": "x"}}               | the read fails with a bad-request error that reads "\"updated_at\" is a sync-internal column and may appear in select and order only"       |
    | where {"deleted_at": null}                      | the read fails with a bad-request error that reads "\"deleted_at\" is owned by the server, which always excludes soft-deleted rows; it cannot appear in where" |
    | select "id,deleted_at"                          | the read fails with a bad-request error that reads "\"deleted_at\" is owned by the server and cannot be projected"                         |
```

### Aggregates

```gherkin
@local @cloud
Scenario: [APP-DATA-045] An app groups rows by the select list and gets one result per group
  # Intent: confirmed
  Given an app developer's app holds open tasks in projects "p1" and "p2"
  When the app reads "tasks" with select "project_id" and aggregate {"open": {"fn": "count"}, "next_due": {"fn": "min", "col": "due"}}
  Then the app receives {"groups": [...], "truncated": false} with one group per project
  And each group holds its "project_id", its "open" count, and its earliest "next_due"
```

```gherkin
@local @cloud
Scenario: [APP-DATA-046] An aggregate with no select list answers one total
  # Intent: confirmed
  Given an app developer's app holds 12 tasks
  When the app reads "tasks" with aggregate {"n": {"fn": "count"}} and no select
  Then the app receives one group whose "n" is 12
```

```gherkin
@local @cloud
Scenario: [APP-DATA-047] Counting rows, values, and distinct values gives three different numbers
  # Intent: confirmed
  Given an app developer's app holds five tasks, three of them assigned, to two different people
  When the app reads "tasks" with aggregate {"rows": {"fn": "count"}, "assigned": {"fn": "count", "col": "assignee"}, "people": {"fn": "count", "distinct": "assignee"}}
  Then the app receives "rows" 5, "assigned" 3, and "people" 2
```

```gherkin
@local @cloud
Scenario: [APP-DATA-048] A sum or average over no rows is null, not zero
  # Intent: confirmed
  Given an app developer's app holds no tasks in project "p9"
  When the app reads "tasks" with where {"project_id": "p9"} and aggregate {"hours": {"fn": "sum", "col": "estimate"}, "mean": {"fn": "avg", "col": "estimate"}}
  Then the app receives one group whose "hours" and "mean" are both null
```

```gherkin
@local @cloud
Scenario: [APP-DATA-049] A grouped aggregate leaves out groups with no rows
  # Intent: confirmed
  # Note: An app that shows every project fills the missing groups from its own list of projects.
  Given an app developer's app holds open tasks in project "p1" and none in project "p2"
  When the app reads open tasks grouped by "project_id" with a count
  Then the app receives a group for "p1" and no group for "p2"
```

```gherkin
@local @cloud
Scenario: [APP-DATA-050] Minimum and maximum skip empty values
  # Intent: confirmed
  Given an app developer's app holds tasks with due dates and tasks with none
  When the app reads "tasks" with aggregate {"first": {"fn": "min", "col": "due"}, "last": {"fn": "max", "col": "due"}}
  Then "first" and "last" are the earliest and latest due dates that exist, grouped or not
```

```gherkin
@local @cloud
Scenario Outline: [APP-DATA-051] An aggregate the grammar cannot answer is refused
  # Intent: confirmed
  Given an app developer's app declares "title" as text, "estimate" as integer, and "done" as boolean
  When the app reads "tasks" with <query>
  Then the read fails with a bad-request error that reads <message>

  Examples:
    | query                                                          | message                                                                                                                          |
    | aggregate {"n": {"fn": "count"}} and a page_token              | "page_token addresses a row and an aggregate result holds none; aggregate queries are bounded by limit and report truncated"      |
    | aggregate {"title": {"fn": "count"}}                           | "aggregate output \"title\" collides with a column of \"tasks\""                                                                 |
    | aggregate {"s": {"fn": "sum", "distinct": "estimate"}}         | "distinct applies to count only, not to sum"                                                                                     |
    | aggregate {"s": {"fn": "sum", "col": "title"}}                 | "sum needs a numeric column; \"title\" is text"                                                                                  |
    | aggregate {"m": {"fn": "max", "col": "done"}}                  | "max needs an orderable column; \"done\" is boolean"                                                                             |
    | select "project_id", aggregate {"n": {"fn": "count"}}, order [{"col": "title"}] | "order may name a grouping column or an aggregate output; \"title\" is neither"                                 |
```

```gherkin
@local @cloud
Scenario: [APP-DATA-052] An app orders groups by a grouping column or an aggregate result
  # Intent: confirmed
  Given an app developer's app holds tasks in several projects
  When the app reads "tasks" grouped by "project_id" with aggregate {"n": {"fn": "count"}} and order [{"col": "n", "dir": "desc"}]
  Then the app receives the groups with the most tasks first
```

### Joins and subqueries

A query can read the app's other tables in the same request. A bare name means a column of the table in the path, and `<table>.<column>` means a column of a joined table. Inside `on` and inside a subquery, every name carries its table.

```gherkin
@local @cloud
Scenario: [APP-DATA-053] An inner join returns one row per parent and matching child, with joined columns under qualified names
  # Intent: confirmed
  Given an app developer's app holds project "p1" with two tasks
  When the app reads "projects" with join [{"table": "tasks", "kind": "inner", "on": {"tasks.project_id": {"eq": {"col": "projects.id"}}}}] and select "id,name,tasks.title"
  Then the app receives two rows for "p1"
  And each row holds "id" and "name" under their bare names and the task's title under "tasks.title"
```

```gherkin
@local @cloud
Scenario: [APP-DATA-054] A left join keeps a parent with no match and nulls the joined columns
  # Intent: confirmed
  # Note: Test the joined table's `id` to tell "no match" from a matched row with empty values.
  Given an app developer's app holds project "p2" with no tasks
  When the app reads "projects" left-joined to "tasks" with select "id,tasks.id,tasks.title"
  Then the app receives one row for "p2" whose "tasks.id" and "tasks.title" are null
```

```gherkin
@local @cloud
Scenario: [APP-DATA-055] A filter inside on keeps an unmatched parent, and the same filter in where drops it
  # Intent: confirmed
  Given an app developer's app holds project "p1" whose tasks are all done
  When the app left-joins "tasks" to "projects" with "tasks.done": false inside on
  Then the app receives "p1" once with null task columns
  And the same filter in where returns no row for "p1"
```

```gherkin
@local @cloud
Scenario: [APP-DATA-056] Deleted rows of a joined table never match
  # Intent: confirmed
  Given an app developer's app deleted the only task of project "p3"
  When the app reads "projects" left-joined to "tasks"
  Then the app receives "p3" once with null task columns
```

```gherkin
@local @cloud
Scenario: [APP-DATA-057] A join must name its columns in select
  # Intent: confirmed
  Given an app developer's app declares "projects" and "tasks"
  When the app reads "projects" with a join and no select
  Then the read fails with a bad-request error that reads "a query with join must name its columns in select"
```

```gherkin
@local @cloud
Scenario: [APP-DATA-058] An app joins a table to itself through an alias
  # Intent: confirmed
  Given an app developer's app keeps subtasks as "tasks" rows with a "parent_id"
  When the app reads "tasks" with join [{"table": "tasks", "as": "parent", "kind": "left", "on": {"parent.id": {"eq": {"col": "tasks.parent_id"}}}}] and select "id,title,parent.title"
  Then each row holds its own title and its parent's title under "parent.title"
```

```gherkin
@local @cloud
Scenario Outline: [APP-DATA-059] A join or column operand the grammar cannot place is refused with a message that names the fix
  # Intent: confirmed
  # Note: An `on` that names a table joined after it is refused too. Two numeric types count as one type for a column operand. The grammar has no cross join.
  Given an app developer's app declares "projects" and "tasks"
  When the app reads "projects" with <join>
  Then the read fails with a bad-request error that reads <message>

  Examples:
    | join                                                              | message                                                                                                                                                          |
    | a second join of "projects" without an as                         | "\"projects\" is already in scope here; give the second use an \"as\", such as {\"table\":\"projects\",\"as\":\"other_projects\"}"                                |
    | a join of "tasks" with "as": "projects"                           | "\"as\" must not be a table name; \"projects\" names a table of this app"                                                                                       |
    | a join of "tasks" whose on holds only {"tasks.done": false}       | "the join of \"tasks\" must compare one of its columns with a column of an earlier table, such as {\"tasks.<column>\": {\"eq\": {\"col\": \"projects.id\"}}}"      |
    | a join of "tasks" whose on names "project_id" without its table   | "\"project_id\" needs its table: inside on and inside a subquery, name every column as <table>.<column>, such as \"projects.project_id\""                       |
    | a join of "tasks" with "kind": "outer"                            | "a join's kind must be \"inner\" or \"left\""                                                                                                                    |
    | select "id,members.user" with no join of "members"                | "\"members\" is not a table in scope here; in scope: projects"                                                                                                   |
    | a join of "tasks" and where {"tasks.title": {"eq": {"col": "projects.budget"}}}, where budget is integer | "\"tasks.title\" is text and \"projects.budget\" is integer; a column operand must share its column's type"                                       |
```

```gherkin
@local @cloud
Scenario: [APP-DATA-060] A column operand compares two columns of one type
  # Intent: confirmed
  Given an app developer's app holds tasks with a "due" date and projects with a "deadline"
  When the app reads "projects" joined to "tasks" with where {"tasks.due": {"gt": {"col": "projects.deadline"}}}
  Then the app receives only the tasks due after their project's deadline
  And a "ne" comparison between two columns returns exactly the rows an "eq" comparison leaves out, including rows where either column is empty
```

```gherkin
@local @cloud
Scenario: [APP-DATA-061] An exists or not_exists filter tests related rows without returning them
  # Intent: confirmed
  # Note: Every subquery in the list must hold. A subquery may hold further `exists` entries, so a filter can reach a grandchild.
  Given an app developer's app holds projects with and without open tasks
  When the app reads "projects" with where {"exists": [{"table": "tasks", "where": {"tasks.project_id": {"eq": {"col": "projects.id"}}, "tasks.done": false}}]}
  Then the app receives each project with an open task once, with no task columns
  And not_exists with the same subquery returns exactly the other projects
```

```gherkin
@local @cloud
Scenario Outline: [APP-DATA-062] A subquery the grammar cannot place is refused
  # Intent: confirmed
  Given an app developer's app declares "projects" and "tasks"
  When the app reads "projects" with <filter>
  Then the read fails with a bad-request error that reads <message>

  Examples:
    | filter                                                       | message                                                                                                                                                                       |
    | an exists subquery of "tasks" whose where names only "tasks.done" | "each exists subquery must compare a column of \"tasks\" with a column of an enclosing table, such as {\"tasks.<column>\": {\"eq\": {\"col\": \"projects.id\"}}}; otherwise it tests the whole table, not each row" |
    | exists subqueries nested five levels deep                    | "subqueries nest at most 4 levels deep"                                                                                                                                       |
    | {"exists": []}                                               | "exists takes a non-empty JSON array of subqueries"                                                                                                                           |
```

```gherkin
@local @cloud
Scenario: [APP-DATA-063] An in or not_in filter takes a subquery that selects one column of the same type
  # Intent: confirmed
  Given an app developer's app holds projects, some with open tasks
  When the app reads "projects" with where {"id": {"in": {"table": "tasks", "select": "tasks.project_id", "where": {"tasks.done": false}}}}
  Then the app receives each project with an open task once
  And not_in with the same subquery, over a NOT NULL column, returns exactly the other projects
```

```gherkin
@local @cloud
Scenario Outline: [APP-DATA-064] An in or not_in subquery the grammar cannot answer faithfully is refused
  # Intent: confirmed
  Given an app developer's app declares "tasks.project_id" as a text column that may be empty
  When the app reads "projects" with <filter>
  Then the read fails with a bad-request error that reads <message>

  Examples:
    | filter                                                                       | message                                                                                                                                                       |
    | {"id": {"not_in": {"table": "tasks", "select": "tasks.project_id"}}}         | "a not_in subquery must select a NOT NULL column, because one null makes NOT IN match nothing; \"tasks.project_id\" may be null, so use not_exists instead" |
    | {"id": {"in": {"table": "tasks", "select": "tasks.estimate"}}} where estimate is integer | "\"id\" is text and the subquery selects \"tasks.estimate\", which is integer; the two must share a type"                                          |
```

```gherkin
@local @cloud
Scenario: [APP-DATA-065] With a join, the limit counts joined rows and the page token walks them exactly once
  # Intent: confirmed
  # Note: To read "the latest project with all its tasks", order by the project's columns first and stop when the project id changes. Two to-many joins from one parent multiply their rows, so an app issues one query per to-many table.
  Given an app developer's app holds three projects with four tasks each
  When the app reads "projects" joined to "tasks", ordered by project and task, with limit 5, and follows each page token
  Then each page holds at most five joined rows
  And the app receives each of the twelve project-and-task pairs exactly once
```

```gherkin
@local @cloud
Scenario: [APP-DATA-066] An app aggregates over joined columns
  # Intent: confirmed
  Given an app developer's app holds projects with and without tasks
  When the app reads "projects" left-joined to "tasks" with select "id" and aggregate {"task_count": {"fn": "count", "col": "tasks.id"}}
  Then each project's group counts its tasks
  And a project with no task counts 0
```

```gherkin
@local @cloud
Scenario: [APP-DATA-067] A join reaches only the app's own declared tables
  # Intent: confirmed
  Given an app developer's app "planner" declares "projects" and "tasks"
  When the app joins "projects" to "budgets"
  Then the read fails with a bad-request error that reads "App \"planner\" did not declare app-syncable table \"budgets\""
  And a join to "_starkeep_sync_records" is refused as a table reserved by the sync runtime
```

```gherkin
@cloud
Scenario: [APP-DATA-068] A join never pairs one member's rows with another member's
  # Intent: confirmed
  # Note: Per-member isolation of plain reads and writes is ACCESS-106 and ACCESS-107 in users-and-access.md.
  Given an app developer's app holds projects and tasks with the same ids for two members
  When the app reads one member's projects joined to tasks, with exists, in, and aggregate forms
  Then every answer holds and counts only that member's rows
```

## App shared data

Some apps keep data that all their users read and change together, and the install says so. An app declares such tables under `infraRequirements.appSharedData` in its manifest and gives each table one rule. Under "author", the member who added an entry changes and deletes it, and a cloud operator who uses the app may delete it. Under "everyone", every user of the app changes and deletes each entry. The entries live in the cloud, and each browser may keep a copy of the tables that the app marks for it (section "Shared entries offline in the browser"). A page without a copy shows other members' changes when it loads them. The examples use an app called "league" that declares a `results` table with the rule "author" and a `todos` table with the rule "everyone". The refusals around these tables live in [users-and-access.md](users-and-access.md) (ACCESS-634 to ACCESS-636, ACCESS-643, ACCESS-1273), and the install, the update and the uninstall in [app-lifecycle.md](app-lifecycle.md) (APP-LIFE-638 to APP-LIFE-642). The entries of a table belong to all users of the app unless the manifest puts the table into groups (section "Groups in app shared data"). Files are a separate part of app shared data (section "Files that all users of an app keep together").

### Reading and adding shared entries

```gherkin
@cloud
Scenario: [APP-DATA-624] A member finds an entry that another member added when the page loads the list again
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-data-routes.test.ts › "entries that all users of an app read and change together > show what another member added at the next load (APP-DATA-624)"
  # Note: An open page receives no notice of the change. The app decides when it loads the list, such as when its window gets the focus.
  Given the member and another member each have the todo list of one app open in their own browsers
  And the other member adds the todo "Buy stamps"
  When the member's page loads the list again
  Then the member sees "Buy stamps" beside the todos that the member added
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-625] An app developer's app never finds personal rows among shared entries, or shared entries among personal rows
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-data-routes.test.ts › "entries that all users of an app read and change together > never mix with personal rows, in either direction or through a join (APP-DATA-625)"
  # Test: packages/storage-aurora-dsql/__tests__/integration/app-shared-entries.test.ts › "the walls around the set > keeps apart one ID of two people and of the set, in one app"
  Given an app developer's app keeps personal rows in "drafts" and shared entries in "todos"
  And two members each hold drafts and added todos
  When the app, acting for the first member, <request>
  Then the app receives <answer>
  And no draft of either member and no todo changes

  Examples:
    | request                                                        | answer                                                    |
    | reads or writes "todos" at the address of personal rows        | a bad-request error that says the table was not declared  |
    | reads or writes "drafts" at the address of shared entries      | a bad-request error that says the table was not declared  |
    | reads "drafts" joined to "todos" at the address of personal rows | a bad-request error that says the table was not declared |
    | reads "todos" joined to "drafts" at the address of shared entries | a bad-request error that says the table was not declared |
```

```gherkin
@cloud
Scenario: [APP-DATA-630] An app developer's app reads who added each shared entry and cannot set it
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-data-routes.test.ts › "a table with the rule "everyone" > names the signed-in person as the author, whatever the request says (APP-DATA-630)"
  # Note: The platform takes the person from the sign-in. An entry of a table with the rule "everyone" names its author too.
  Given an app developer's app acts for a member
  When the app adds a result whose "created_by" names another member
  And the app reads the result
  Then the result's "created_by" holds the id of the member who is signed in
  And no later change by any member alters "created_by"
```

```gherkin
@cloud
Scenario: [APP-DATA-633] An app developer's app shows the names of the people who use it
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-data-routes.test.ts › "the people of an app > are those with a name who may use it, and the authors of its entries (APP-DATA-633)"
  # Note: The names are the ones that a cloud operator typed. The list of people leaves out a person without a name, and an answer about such a person's entry holds the id alone.
  Given an app developer's app keeps shared entries
  And three members with names may use the app, and a fourth member lost the app after adding a todo
  When the app asks for its people, and for the name behind the fourth member's todo
  Then the app receives the id and the name of the three members who may use the app
  And the app receives the fourth member's name for the todo
  And no answer holds an email address, a role or another app of any person
```

### Who may change a shared entry

```gherkin
@cloud
Scenario Outline: [APP-DATA-626] A member cannot change or delete a result that another member added
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-data-routes.test.ts › "a table with the rule "author" > refuses every change of another member, also with a changed page (APP-DATA-626)"
  # Note: The rule holds for every request, so a modified page meets the same refusal as the app's own buttons.
  Given another member added the result "42 points" to a table with the rule "author"
  When the member <attempt> through the app
  Then the app receives a forbidden answer with the code "not-author"
  And both members still see what the other member stored last

  Examples:
    | attempt                                                                   |
    | changes the result to "7 points"                                          |
    | deletes the result                                                        |
    | stores a whole new result under the id of the other member's result       |
    | stores a new result under the id of a result that the other member deleted |
```

```gherkin
@cloud
Scenario: [APP-DATA-627] A member changes, deletes and adds again a result of the member's own
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-data-routes.test.ts › "a table with the rule "author" > lets the author change, delete and add again (APP-DATA-627)"
  Given the member added a result to a table with the rule "author"
  When the member changes the result, deletes it, and adds it again under the same id
  Then every user of the app sees the result as the member stored it last
  And the result still names the member as its author
```

```gherkin
@cloud
Scenario: [APP-DATA-628] A cloud operator who uses an app deletes another person's result and cannot change it
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-data-routes.test.ts › "a table with the rule "author" > lets an admin delete an entry and change none (APP-DATA-628)"
  Given a member added two results to a table with the rule "author"
  And a cloud operator is signed in to the same app
  When the cloud operator changes the first result and deletes the second one
  Then the app receives a forbidden answer with the code "not-author" for the change
  And every user of the app sees the first result unchanged and no longer sees the second one
```

```gherkin
@cloud
Scenario: [APP-DATA-629] A member changes and deletes todos that another member added
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-data-routes.test.ts › "a table with the rule "everyone" > lets each member change and delete another one's entries (APP-DATA-629)"
  Given another member added two todos to a table with the rule "everyone"
  When the member renames the first todo and deletes the second one
  Then both members see the new name and no longer see the second todo
  And the first todo still names the other member as its author
```

### Two members at the same moment

```gherkin
@cloud
Scenario Outline: [APP-DATA-631] An app developer's app keeps one correct outcome when two members act on one shared entry at the same moment
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/app-shared-entries.test.ts › "two changes at the same moment > keeps both changes of different fields"
  # Test: packages/storage-aurora-dsql/__tests__/integration/app-shared-entries.test.ts › "two changes at the same moment > answers a change that named the entry's time with stale"
  # Test: packages/storage-aurora-dsql/__tests__/integration/app-shared-entries.test.ts › "two changes at the same moment > never brings back an entry that somebody deleted in between"
  Given a todo that every user of the app may change
  When one member <first> while another member <second> at the same moment
  Then every user of the app sees <outcome>

  Examples:
    | first                                              | second                                             | outcome                                                              |
    | renames the todo                                   | ticks the todo                                     | the new name and the tick                                            |
    | renames the todo                                   | renames the todo differently                       | one of the two names, whole                                          |
    | deletes the todo                                   | renames the todo                                   | no todo                                                              |
    | renames the todo if nobody changed it since a read | renames the todo if nobody changed it since a read | the name of one member, and the other member's app receives a conflict |
```

```gherkin
@cloud
Scenario: [APP-DATA-632] An app developer's app keeps the first of two results that two members add under one id at the same moment
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/app-shared-entries.test.ts › "two changes at the same moment > gives an ID that two people add to the first one"
  Given a table with the rule "author" holds no result with the id "r1"
  When two members add a result with the id "r1" at the same moment
  Then one result stays, with the values and the id of one member
  And the other member's app receives a forbidden answer with the code "not-author"
```

```gherkin
@cloud
Scenario: [APP-DATA-745] An app developer's app cannot store a shared entry of more than 16 KiB
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/app-shared-entries.test.ts › "the size of one entry > ends at the limit, for a new entry and for one that several changes let grow"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-data-routes.test.ts › "a write that the cloud cannot store > names the limit of one entry, and the limit keeps a list of 500 entries small (APP-DATA-745)"
  # Test: packages/app-client/__tests__/shared-data.test.ts › "what an app must tell apart > an entry that is too large, at once or after a small change (APP-DATA-745)"
  # Note: A list loads up to 500 entries at once. Without a limit, one member could store entries that make the list fail for every other member.
  Given an app keeps todos under the rule "everyone", and one todo holds almost 16 KiB
  When a member's app changes the todo so that it would hold more than 16 KiB
  Then the app receives a bad-request answer with the code "entry-too-large" and the sentence "An entry may hold at most 16 KiB"
  And the todo stays as it was
  And a new todo of more than 16 KiB gets the same answer
  And each member can still load the list of the todos and delete the large todo
```

### Shared entries on a computer

Shared entries live in the cloud alone. The member opens the cloud version of the app to read and change them.

```gherkin
@local
Scenario: [APP-DATA-637] An app developer's app on a computer learns that shared entries need the cloud
  # Intent: confirmed
  # Test: packages/app-client/__tests__/shared-data.test.ts › "an app on a computer > learns that shared entries need the cloud (APP-DATA-637)"
  # Test: apps/local-data-server/__tests__/integration/shared-data-cloud-required.test.ts › "shared entries on a computer > need the cloud, while personal rows work (APP-DATA-637)"
  Given an app developer's app keeps personal rows and shared entries, and runs on a member's computer
  When the app asks for a shared entry through the app client
  Then the app receives an error that says shared entries need the app in the cloud
  And the app still reads and writes the member's personal rows
```

### Shared entries offline in the browser

An app developer marks a table with `"offline": true`, and each member's browser then keeps a copy of it. These scenarios speak of tables that all users of an app keep together, and the next section of groups. [sync.md](sync.md), section "An app offline in the browser", owns the browser's storage and the opening (SYNC-1251, SYNC-1252, SYNC-1277), and [users-and-access.md](users-and-access.md), section "A browser's offline copy", owns what leaves the browser (ACCESS-1244 to ACCESS-1249).

```gherkin
@cloud
Scenario: [APP-DATA-1230] A member reads and changes shared todos in the browser without a connection
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/shared.test.ts › "shared entries without a connection > open, change and wait in the browser, and reach the cloud later (APP-DATA-1230, APP-DATA-1239)"
  # Test: packages/app-client/__tests__/shell/league.spec.ts › "opens and takes changes without a connection, and names what the cloud refused (APP-DATA-1230, APP-DATA-1276)"
  Given a member opened the shared todo list once in a browser with a connection
  And the browser has no connection now
  When the member opens the app again, renames a todo of another member and adds one
  Then the app shows both changes at once, beside all other todos and the names of their authors
  And the app still shows them after the member closed the browser and opened the app again without a connection
```

```gherkin
@cloud
Scenario: [APP-DATA-1231] A member and another member who change shared todos without a connection see one result after both browsers connect
  # Intent: confirmed
  # Test: packages/app-client/__tests__/integration/browser-shared-copy.test.ts › "the copies of two people > come to one result after both changed an entry without a connection (APP-DATA-1231)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-data-routes.test.ts › "the copies of two people's browsers > come to one result with the cloud after changes without a connection (APP-DATA-1231)"
  # Note: APP-DATA-631 states the outcome when both change the same field. The later change wins there, as with a connection.
  Given the member and another member each have the todo list in their own browsers, and neither browser has a connection
  When the member renames a todo, and the other member moves the same todo to another place and adds a second one
  And both browsers connect again
  Then both members see the new name, the new place and the second todo
```

```gherkin
@cloud
Scenario: [APP-DATA-1232] A member sees what other members changed when the member returns to the page
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/shared.test.ts › "a page at rest > sends nothing, and a return to any tab brings what others changed (APP-DATA-1232)"
  # Test: packages/app-client/__tests__/browser/shared.test.ts › "a page at rest > brings what others changed when any tab asks for it"
  # Test: packages/app-client/__tests__/browser/shared.test.ts › "an opening in a second tab > brings what others changed (APP-DATA-1232)"
  # Note: A page at rest asks the cloud for nothing, so an open page learns of a change at the return, and not before.
  Given a member has the shared todo list open in a browser tab and looks at another window
  And another member adds the todo "Buy stamps"
  When the member returns to the tab
  Then the tab shows "Buy stamps" without a reload
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-1233] A member without a connection cannot change or delete a result that another member added
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-data-routes.test.ts › "the copies of two people's browsers > refuse a change of another person's result at once, and nothing waits (APP-DATA-1233)"
  Given a member's browser holds the results, whose rule is "author", and has no connection
  And another member added the result "42 points"
  When the member <attempt>
  Then the app says at once that only the author may do this
  And the member still sees "42 points", and no change waits

  Examples:
    | attempt                          |
    | changes the result to "7 points" |
    | deletes the result               |
```

```gherkin
@cloud
Scenario: [APP-DATA-1239] An app developer's page shows how many entries wait for the cloud
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/shared.test.ts › "shared entries without a connection > open, change and wait in the browser, and reach the cloud later (APP-DATA-1230, APP-DATA-1239)"
  Given a member's browser has no connection, and the member changed one shared todo twice and added another one
  When the app's page asks for the number of waiting changes
  Then the answer is 2
  And after the browser connects and syncs, the answer is 0
```

```gherkin
@cloud
Scenario: [APP-DATA-1240] A member whose disk is full learns that a shared todo was not kept
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/shared.test.ts › "shared entries without a connection > count as kept only after the browser stored them (APP-DATA-1240)"
  Given a member's computer has no room left for the browser
  When the member adds a shared todo
  Then the app says that the browser could not keep the todo
  And the todos that the browser kept before stay, and the count of waiting changes leaves the refused todo out
```

```gherkin
@cloud
Scenario: [APP-DATA-1241] A member's two tabs show one member's change of a shared todo without a reload
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/shared.test.ts › "shared entries without a connection > show a change in every tab without a reload (APP-DATA-1241)"
  Given a member has the shared todo list open in two tabs of one browser
  When the member adds a todo in one tab
  Then the other tab shows the todo without a reload
  And both tabs show another member's change once one of them received it
```

```gherkin
@cloud
Scenario: [APP-DATA-1276] A member learns that a change was not kept because somebody had deleted the todo
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/shared.test.ts › "shared entries without a connection > tell the person that a change came after a deletion (APP-DATA-1276)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-data-routes.test.ts › "the copies of two people's browsers > name a change that the cloud refused, and show the cloud's entry again (APP-DATA-1276)"
  # Test: packages/app-client/__tests__/shell/league.spec.ts › "opens and takes changes without a connection, and names what the cloud refused (APP-DATA-1230, APP-DATA-1276)"
  # Test: packages/app-client/__tests__/browser/shared.test.ts › "what leaves the browser > is nothing while a change that the cloud refused stands on the list (ACCESS-243, APP-DATA-1276)"
  # Note: A sign-out counts the change until the member removes the message, and deletes the message only after the member agrees.
  # Note: The app words the message. Starkeep gives the app the todo, the values that it did not keep and the reason.
  Given a member's browser has no connection, and the member renames a shared todo
  And another member deletes the todo in the cloud
  When the member's browser connects again
  Then the todo leaves the list
  And the app says that the change was not kept, until the member removes the message
```

```gherkin
@cloud
Scenario: [APP-DATA-1306] A member whose session ended finds the refused changes again after the next sign-in
  # Intent: confirmed
  # Test: packages/app-client/__tests__/integration/browser-shared-copy.test.ts › "the end of a copy > keeps the refused changes for the next sign-in (APP-DATA-1306)"
  # Note: The browser keeps the values that the member wrote and the reason, and not the todo as the cloud holds it. ACCESS-1245 states what else stays. A sign-out deletes the list with the copy (ACCESS-1247).
  Given the cloud refused a member's change of a shared todo, and the member has not removed the message
  And the member's session ended, so the app shows no shared todo and no message
  When the member signs in to the app in the same browser
  Then the app says again that the change was not kept
```

### Groups offline in the browser

A table whose entries belong to groups can take the same mark. Each member's browser then keeps the entries of the groups that the member may read, with the rights, the people and the names. [users-and-access.md](users-and-access.md), section "A browser's offline copy", owns what a browser receives of a group and when a group leaves it (ACCESS-1242, ACCESS-1243 and ACCESS-1248).

```gherkin
@cloud
Scenario: [APP-DATA-1234] An app developer's app learns which changes the cloud refused because the member can only read a project now
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-browser.test.ts › "a right that changed while the browser had no connection > refuses the change and names it, and the copy refuses the next one (APP-DATA-1234)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-browser.test.ts › "a right that changed while the browser had no connection > names no change that the cloud had taken before the right went (APP-DATA-1234)"
  # Note: APP-DATA-1276 states the same for a deleted entry. The change stays on the list until the app removes it. A change that the cloud took before the owner's step never gets on the list, also when the answer got lost.
  Given a member renamed a task of another person's project in a browser without a connection
  And the project's owner set the member to reading alone meanwhile
  When the browser connects
  Then the app finds the change in the project's list of refused changes, with the table, the key, the refused name, the code "read-only" and the time
  And the app shows the task with the name that the cloud holds
  And the member's later attempts to change the project in the copy receive the code "read-only"
```

```gherkin
@cloud
Scenario: [APP-DATA-1235] A member who can write again before the browser's next contact keeps the changes
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-browser.test.ts › "a right that changed while the browser had no connection > keeps the changes when the person can write again before the contact (APP-DATA-1235)"
  # Note: The browser never learns of the loss. ACCESS-1242 states what happens when the browser reaches the cloud during the loss.
  Given a member changed a task of another person's project in a browser without a connection
  And the project's owner took the member off the project, and then gave the member the right to write again
  When the browser connects for the first time since
  Then everybody in the project finds the member's change
```

```gherkin
@cloud
Scenario: [APP-DATA-1236] A member who joins a project can read its older tasks in the browser without a connection after one contact
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-browser.test.ts › "a person's groups in the browser > come with their older entries after one contact (APP-DATA-1236)"
  # Test: packages/app-client/__tests__/browser/shared.test.ts › "the groups of a person > open and change without a connection, with the rights and the names (APP-DATA-1236, APP-DATA-1237, APP-DATA-1238)"
  Given a member uses a todo app with an offline copy in a browser
  And another person adds the member to the project "Trip to Boston", which has older tasks
  When the member opens the app once with a connection, waits until the project shows, and then loses the connection
  Then the app shows "Trip to Boston" with all of its tasks
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-1237] An app developer's app learns that <change> needs a connection
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-browser.test.ts › "a person's groups in the browser > need the cloud for a change of the group itself, and stay as they are (APP-DATA-1237)"
  # Test: packages/app-client/__tests__/browser/shared.test.ts › "the groups of a person > open and change without a connection, with the rights and the names (APP-DATA-1236, APP-DATA-1237, APP-DATA-1238)"
  Given an app developer's app holds a copy of the member's groups in a browser without a connection
  When the app tries to <attempt>
  Then the app receives an answer that says the cloud cannot be reached
  And the copy shows the groups, their people and their entries as before, and nothing waits for the cloud

  Examples:
    | change                  | attempt                                                  |
    | a new group             | create a group                                           |
    | a change of the people  | add a person, change a person's right or remove a person |
    | the deletion of a group | delete a group                                           |
    | a file of a group       | add, open or remove a file of a group                    |
```

```gherkin
@cloud
Scenario: [APP-DATA-1238] An app developer's app lists the member's groups, rights and people's names from a browser's copy
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-browser.test.ts › "a person's groups in the browser > show the rights, the people and the names as the cloud does (APP-DATA-1238)"
  # Test: packages/app-client/__tests__/browser/shared.test.ts › "the groups of a person > open and change without a connection, with the rights and the names (APP-DATA-1236, APP-DATA-1237, APP-DATA-1238)"
  # Note: The list is the one of the last contact.
  Given a member owns one group, can write in a second one and can only read a third one
  And the browser's copy reached the cloud, and the browser then lost the connection
  When the app asks for the member's groups, and for the people of each group
  Then the app receives the three groups, each with its id and the member's right
  And the app receives the names of the people in each group and of the author of each entry
```

### Groups in app shared data

A group is a part of an app's shared data for people whom a user picks, such as a project in a todo app. An app marks a shared table in its manifest when the table's entries belong to groups. Any user of the app creates a group and is its one owner. The owner gives other users of the app the right to read or to write, changes the right and takes it back, and deletes the group. Starkeep keeps the list of people and checks it at every request, so an app's own check only shapes the page. In a group, the rule "everyone" of a table means everyone who can write in the group, and under "author" the group's owner may delete another person's entry. Groups live in the cloud, and a browser can keep a copy (section "Groups offline in the browser"). The examples use a todo app whose projects are groups, with a `tasks` table under "everyone" and a `comments` table under "author". The refusals live in [users-and-access.md](users-and-access.md) (ACCESS-957 to ACCESS-961), and the install, the update and the uninstall in [app-lifecycle.md](app-lifecycle.md) (APP-LIFE-639, APP-LIFE-640, APP-LIFE-962 and APP-LIFE-963).

```gherkin
@cloud
Scenario: [APP-DATA-940] A member finds a project with its older tasks after the project's owner adds the member
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "the entries of a group > come to a person whom the owner adds, with the older ones (APP-DATA-940)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-client.test.ts › "creates a project, shares its tasks and ends it"
  Given another member created the project "Trip to Boston" with the task "Book hotel" and gave nobody else a right
  And the member uses the same app and sees neither the project nor the task
  When the other member gives the member the right to read, and the member's page loads again
  Then the member sees "Trip to Boston" with "Book hotel"
  And the member sees each task that somebody adds later at the next load
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-941] An app developer's app changes the entries of a group as far as the person's right and the table's rule allow
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "the entries of a group > change as far as the right and the rule allow (APP-DATA-941)"
  Given a group with entries in "tasks" under the rule "everyone" and in "comments" under the rule "author"
  And the app acts for a person who <right>
  When the app <change>
  Then everybody in the group finds the change at the next load
  And each entry still names the person who added it as its author

  Examples:
    | right                  | change                                              |
    | can write in the group | adds a task                                         |
    | can write in the group | changes and deletes tasks that others added         |
    | can write in the group | adds, changes and deletes the person's own comments |
    | owns the group         | changes and deletes tasks that others added         |
    | owns the group         | deletes a comment that another person added         |
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-942] An app developer's app gets a refusal for a change beyond the person's right in a group
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "the entries of a group > refuse a change beyond the right (APP-DATA-942)"
  # Note: The rule holds for every request, so a modified page meets the same refusal as the app's own buttons.
  Given a group with entries in "tasks" under the rule "everyone" and in "comments" under the rule "author"
  And the app acts for a person who <right>
  When the app <attempt>
  Then the app receives a forbidden answer with the code <code>
  And everybody in the group still finds every entry as before

  Examples:
    | right                   | attempt                                                                | code         |
    | can only read the group | adds, changes or deletes a task                                        | "read-only"  |
    | can only read the group | changes or deletes a comment that the person added while able to write | "read-only"  |
    | can write in the group  | changes or deletes a comment that another person added                 | "not-author" |
    | owns the group          | changes a comment that another person added                            | "not-author" |
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-943] An app developer's app gets a refusal when a person other than the owner manages a group
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "the owner of a group > alone changes the people and deletes the group (APP-DATA-943)"
  # Note: The platform takes the person from the sign-in, so the app's server cannot act as an owner who is not signed in.
  Given the app acts for a person who <right> a group that another person owns
  When the app <attempt>
  Then the app receives a forbidden answer with the code "not-owner"
  And the group, its people and their rights stay as before

  Examples:
    | right         | attempt                               |
    | can write in  | gives another user of the app a right |
    | can write in  | takes a person's right away           |
    | can write in  | deletes the group                     |
    | can only read | gives this person the right to write  |
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-944] An app developer's app gets a refusal when a group's owner gives a right that cannot exist
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "the owner of a group > gives no right that cannot exist (APP-DATA-944)"
  Given the app acts for the owner of a group
  When the app <attempt>
  Then the app receives a bad-request answer that names the problem
  And the people of the group and their rights stay as before

  Examples:
    | attempt                                              |
    | gives a right to an account that may not use the app |
    | gives a right to an id that no account has           |
    | gives the owner the right to read                    |
    | gives a person a right other than reading or writing |
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-945] A member loses a right in a project with the first request after the owner took it
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "the owner of a group > takes a right with the next request (APP-DATA-945)"
  # Note: A request that Starkeep had already checked when the owner took the right may still finish. Nobody can take back what the member saw or saved before.
  Given the member can write in another member's project, added a task to it, and has it open
  When the other member <change>, and the member then <action>
  Then the member <result>
  And the others in the project still find the task that the member added

  Examples:
    | change                           | action                   | result                                                         |
    | takes the member off the project | loads the page again     | no longer sees the project or any of its tasks                 |
    | takes the member off the project | ticks a task on the page | learns that the project is not there, and the tick is not kept |
    | sets the member to reading alone | ticks a task on the page | learns that the member can only read, and the tick is not kept |
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-946] An app developer's app never gets a second group or another person's group for one id
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "the owner of a group > creates one group for one ID, also after a lost answer (APP-DATA-946)"
  # Coverage: partial. No local test sends two requests at the same moment, because the local database has one connection. `e2e-aws/src/group-steps.ts` does.
  # Note: The app picks a random id for each new group, so only a repeated request meets an id again. The conflict does not say whether a group has the id today or had it before its deletion.
  Given the app asks for a new group with an id of its choice, for a signed-in person
  When <situation>
  Then the app receives <answer>
  And no list of people and no entry changes

  Examples:
    | situation                                                            | answer                                                       |
    | the app sends the request again after a lost answer                  | the group of the first request                               |
    | another person's group has the id                                    | a conflict and no fact about the other group                 |
    | the person or somebody else deleted a group with the id              | the same conflict                                            |
    | another person's request with the same id arrives at the same moment | the new group for one person, and the conflict for the other |
```

```gherkin
@cloud
Scenario: [APP-DATA-1300] A member who shares a new project never shows anybody a project without its name
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "the owner of a group > creates a group with its first entries, which nobody else ever lacks (APP-DATA-1300)"
  # Note: The app gives the name to the cloud as a first entry of the group, and the cloud creates the group after it stored the entry.
  Given a member creates the project "Diary" in a todo app
  And the cloud fails before it created the project
  When the app sends the same request again
  Then the member finds "Diary" with its name
  And nobody, the member included, saw a project without a name in between
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-1301] An app developer's app cannot store an entry in somebody else's group with the request for a new group
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "the owner of a group > stores no first entry in a group of somebody else, or of another form (APP-DATA-1301)"
  Given another person's group has the id "set-00000000-0000-4000-8000-000000000001"
  And <state>
  When the app asks for a new group with this id and a first entry
  Then the app receives the code "group-exists"
  And no entry of the group changes

  Examples:
    | state                                  |
    | the group exists                       |
    | its owner deleted the group            |
```

```gherkin
@cloud
Scenario: [APP-DATA-947] A member who deletes an own project removes it for everybody in one step
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "the owner of a group > removes the group for everybody in one step (APP-DATA-947)"
  Given the member owns the projects "Trip to Boston" and "Garden", and another member can write in both
  When the member deletes "Trip to Boston"
  Then neither member sees the project, a task or a comment of it at the next load
  And a task that the other member adds to it from an open page is not kept
  And both members still find "Garden" with all its tasks
```

```gherkin
@cloud
Scenario: [APP-DATA-948] An app developer's app reads all groups of a person in one request
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "one request for all groups of a person > lists each with the right, the owner and the people (APP-DATA-948)"
  Given a person owns one group, can write in a second one and can only read a third one
  And the app has a fourth group to which the person does not belong
  When the app asks for the person's groups
  Then the app receives the first three groups, each with its id and the person's right
  And the answer gives no hint of the fourth group
```

```gherkin
@cloud
Scenario: [APP-DATA-964] An app developer's app learns who belongs to a group, also for a person who can only read it
  # Intent: unclear
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "one request for all groups of a person > names the people of a group to a person who can only read it (APP-DATA-964)"
  Given a person can only read a group, in which another member can write
  When the app asks for the person's groups
  Then the app receives the id of the group's owner, and the id and the right of everybody else in the group
```

```gherkin
@cloud
Scenario: [APP-DATA-949] An app developer's app reads one table over all groups of a person in one request
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "one request for all groups of a person > reads one table over them, and each entry names its group (APP-DATA-949)"
  # Note: The address of this request takes no change, because a change names one group.
  Given a person belongs to two groups with tasks, and a third group of the app has tasks too
  When the app asks for the open tasks of all of the person's groups
  Then the app receives the open tasks of the two groups, and each task names its group
  And no task of the third group arrives
```

```gherkin
@cloud
Scenario: [APP-DATA-950] An app developer's app never touches an entry of one group with a request that names another
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "the entries of a group > stay with the group that the request names (APP-DATA-950)"
  Given a person can write in two groups, and each group holds a task with the id "t1"
  When the app, naming the first group, reads the task "t1", changes it, deletes it and adds it again
  Then each answer holds the values of the first group's task alone
  And the second group's task "t1" stays as before
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-965] An app developer's app reaches nothing when its own address holds no group's ID
  # Intent: confirmed
  # Test: packages/app-client/__tests__/groups.test.ts › "a text that is no group's ID (APP-DATA-965) > gets no request from %s"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-client.test.ts › "reaches nothing with a text that is no group's ID (APP-DATA-965)"
  Given an app developer's app keeps "tasks" in groups and "labels" for all users of the app
  When the app, through the app client, reads or changes entries of the group <id>
  Then the app receives the answer of a group that is not there
  And no request reaches the cloud

  Examples:
    | id                                                    |
    | "groups", which stands for all groups of a person     |
    | "set-everyone", which stands for all users of the app |
    | "undefined"                                           |
    | with a group's ID in capital letters                  |
```

```gherkin
@cloud
Scenario: [APP-DATA-966] An app developer's page shows a new group before the app's server answers
  # Intent: confirmed
  # Test: packages/app-client/__tests__/groups.test.ts › "lets a page make an ID and check one, by the cloud's own rule (APP-DATA-966)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-client.test.ts › "creates the group with the ID that a page made (APP-DATA-966)"
  Given an app developer's page shows a new project at once
  When the page makes the ID of the project, and the app's server creates the group with this ID
  Then the cloud holds a group with the ID that the page already shows
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-951] An app developer's app never finds the entries of a group among the entries of all users, or the reverse
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "the entries of a group > never mix with the entries of all users, or a person's own (APP-DATA-951)"
  Given an app developer's app keeps "tasks" in groups and "labels" for all users of the app
  When the app, acting for a person who can write in a group, <request>
  Then the app receives a bad-request error that says the table was not declared
  And no entry of "tasks" or "labels" changes

  Examples:
    | request                                                      |
    | reads or writes "tasks" at the address of all users' entries |
    | reads or writes "labels" at the address of the group         |
    | reads "tasks" joined to "labels" at either address           |
```

```gherkin
@cloud
Scenario: [APP-DATA-952] An app developer's app shows who added an entry after the person left the group
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "the names behind the entries of a group > stay after the author left the group and the app (APP-DATA-952)"
  # Note: APP-DATA-633 states the same for the entries of all users.
  Given a person with a name added a task to a group, and then lost the place in the group and the app
  When the app asks, for somebody in the group, for the name behind the task
  Then the app receives the name of the person who added the task
  And the list of the group's people no longer holds this person
```

```gherkin
@local
Scenario: [APP-DATA-953] An app developer's app on a computer learns that groups need the cloud
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/shared-data-cloud-required.test.ts › "groups on a computer > need the cloud, while personal rows work (APP-DATA-953)"
  Given an app developer's app keeps entries in groups and runs on a member's computer
  When the app creates a group, changes its people or reads its entries through the app client
  Then the app receives an error that says groups need the app in the cloud
  And the app still reads and writes the member's personal rows
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-954] A cloud operator who uses an app has no more rights in a group than its list gives
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "a person outside a group's list > learns nothing as an admin (APP-DATA-954)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "an admin who uses the app > has the rights of the list and no more (APP-DATA-954)"
  # Note: The cloud operator still decides who may use the app, can delete all of the app's data, and can read the database with access to the AWS account.
  Given another person owns the project "Diary", in which a third person wrote a comment
  And the cloud operator is signed in to the app and <place>
  When the cloud operator <attempt>
  Then <result>
  And the people of the project still find the comment

  Examples:
    | place                   | attempt                                      | result                                                             |
    | has no right in "Diary" | looks for the project                        | the app shows no sign of the project                               |
    | has no right in "Diary" | deletes the comment or the project by its id | the app says that no such project exists                           |
    | can write in "Diary"    | deletes the comment                          | the app says that only its author or the project's owner may do so |
```

```gherkin
@cloud
Scenario: [APP-DATA-955] A cloud operator finds the entries of a deleted group in the database until the app's data goes
  # Intent: unclear
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-groups-routes.test.ts › "the owner of a group > removes the group for everybody in one step (APP-DATA-947)"
  # Test: packages/admin-installer/__tests__/integration/cloud-app-data.test.ts › "the tables that all users of an app keep together (STA-463) > with groups (STA-625) > come back with their people after an uninstall, and go after a count of their entries (APP-LIFE-963)"
  # Note: Entries that a person deletes one by one stay in the database in the same way.
  Given a person deleted the project "Diary" more than 30 days ago
  When the cloud operator looks at the app's tables with access to the AWS account
  Then the cloud operator finds the tasks of "Diary"
  When the cloud operator uninstalls the app and deletes its kept data
  Then the cloud holds no task of "Diary"
```

### One action of a member and the entries that belong together

One action of a member can concern several entries. An app therefore declares in its manifest which entries of a shared table belong to an entry of another table, such as comments to a task, and which table holds the files of a group. It can also name a field in which Starkeep numbers the entries. Starkeep then finishes the action when it stores the one change that the member made. A deletion marks an entry as deleted, for an entry that goes along too. The database keeps the values until somebody deletes the app's data (APP-LIFE-642, APP-LIFE-963). The examples use the todo app of section "Groups in app shared data". Its comments and attachments belong to tasks, each attachment holds a file, and Starkeep numbers the tasks.

```gherkin
@cloud
Scenario: [APP-DATA-1280] A member who deletes a task also deletes the comments of other people on it
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-entry-links-routes.test.ts › "the deletion of a task > takes the comments of other people along (APP-DATA-1280)"
  # Note: The rule "author" still keeps the member from changing or deleting such a comment alone (APP-DATA-942).
  Given another person wrote a comment on a task of a team
  And a member who can write in the team does not own it
  When the member deletes the task
  Then the app finds neither the task nor the comment in the team
```

```gherkin
@cloud
Scenario: [APP-DATA-1281] A member learns that a comment came too late for a deleted task
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/whole-action-exchange.test.ts › "a sync > refuses a comment that came too late, and brings no entry back (APP-DATA-1281)"
  # Test: packages/app-client/__tests__/integration/browser-linked-entries.test.ts › "a sync of a browser > tells the author of a comment that came too late (APP-DATA-1281)"
  # Test: packages/app-client/__tests__/integration/worker-session.test.ts › "names a comment that came too late for its deleted entry, also at a later sign-out (ACCESS-243, APP-DATA-1281)"
  Given a member wrote a comment on a task in a browser without a connection
  And another person in the team deleted the task
  When the member's browser connects
  Then the app finds the comment in the member's list of refused changes, with the reason that the task was deleted
```

```gherkin
@cloud
Scenario: [APP-DATA-1282] Tasks that two people add without a connection get different numbers
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/whole-action-exchange.test.ts › "a sync > answers a new task with its number (APP-DATA-1282)"
  # Test: packages/app-client/__tests__/integration/browser-linked-entries.test.ts › "a sync of a browser > brings each of two new tasks a number of its own (APP-DATA-1282)"
  Given two people each added a task to one team in a browser without a connection
  When both browsers have connected once
  Then each of the two tasks has a number, and the numbers differ
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-1283] An app developer's app gets a refusal for a comment on a deleted task
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-entry-links-routes.test.ts › "the deletion of a task > refuses a person who %s (APP-DATA-1283)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-entry-links-routes.test.ts › "the deletion of a task > gives the app's server the reason (APP-DATA-1283)"
  Given the app acts for a person who can write in a group
  And another person deleted a task of the group, on which the person had written a comment
  When the app <attempt>
  Then the app receives a conflict with the code "parent-deleted"
  And nobody in the group finds a comment on the task

  Examples:
    | attempt                                          |
    | adds a new comment on the task                   |
    | adds the person's earlier comment again          |
    | moves a comment from another task to this task   |
```

```gherkin
@cloud
Scenario: [APP-DATA-1284] An app developer's app keeps a comment that reaches the cloud before its task
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/whole-action-exchange.test.ts › "a sync > keeps a comment that arrives before its task (APP-DATA-1284)"
  # Note: A browser sends waiting changes by the time of their last edit, so a task that the person edited again can arrive after its comment.
  Given a person added a task without a connection, wrote a comment on it, and then changed the task's title
  When the browser connects, and the comment arrives before the task
  Then everybody in the group finds the task with its new title and the comment
  And the person's list of refused changes stays empty
```

```gherkin
@cloud
Scenario: [APP-DATA-1285] A member finds a task with its comments again after the cloud refused the deletion
  # Intent: confirmed
  # Test: packages/app-client/__tests__/integration/browser-linked-entries.test.ts › "a deleted task in a browser without a connection > shows again with every comment after the cloud refused the deletion (APP-DATA-1285)"
  Given a member deleted a task with comments of several people in a browser without a connection
  And the team's owner meanwhile set the member to reading alone
  When the member's browser connects
  Then the member sees the task with every comment again
  And the app finds the deletion in the member's list of refused changes
```

```gherkin
@cloud
Scenario: [APP-DATA-1286] A member without a connection no longer sees the comments of a task that the member deleted
  # Intent: confirmed
  # Test: packages/app-client/__tests__/integration/browser-linked-entries.test.ts › "a deleted task in a browser without a connection > hides its comments and counts as one waiting change (APP-DATA-1286)"
  # Test: packages/storage-sqlite/__tests__/shared-copy-links.test.ts › "a deletion in the copy > hides what belongs to the entry, as one waiting change (APP-DATA-1286)"
  Given a member's browser has no connection and holds a task with comments of several people
  When the member deletes the task
  Then the app finds neither the task nor any of its comments in the browser
  And the app's count of waiting changes rises by one
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-1294] An app developer's app gets a refusal at once for an entry that belongs to a task deleted in the browser
  # Intent: confirmed
  # Test: packages/app-client/__tests__/integration/browser-linked-entries.test.ts › "a deleted task in a browser without a connection > takes no new comment"
  # Test: packages/storage-sqlite/__tests__/shared-copy-links.test.ts › "the copy > refuses what belongs to an entry that it holds as deleted"
  # Test: packages/storage-sqlite/__tests__/shared-copy-links.test.ts › "the copy > refuses a new entry whose key names an entry that it holds as deleted"
  Given a member's browser has no connection
  And the member deleted a task there
  When the app <attempt>
  Then the app receives a conflict with the code "parent-deleted"
  And the app's count of waiting changes stays as it was

  Examples:
    | attempt                                                                       |
    | adds a comment on the task                                                    |
    | moves a comment from another task to this task                                |
    | adds a relation to another task, whose key consists of the ids of both tasks |
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-1287] An app developer's app finds every entry that does not belong to a deleted task as before
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-entry-links-routes.test.ts › "the deletion of a task > leaves %s as it was (APP-DATA-1287)"
  Given a group holds a task with comments and <other entry>
  When the app deletes the task for a person who can write in the group
  Then the comments of the task are gone
  And the app finds <other entry> as before

  Examples:
    | other entry                                                                     |
    | a comment on another task of the group                                          |
    | a task that names the deleted one in a field without a declaration              |
    | an entry of a table that belongs to no other table and names the task's id      |
    | a comment on a task with the same id in another group of the app                |
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-1288] An app developer's app leaves the numbers of tasks to Starkeep
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-entry-links-routes.test.ts › "the numbers of tasks (APP-DATA-1288) > count on, whatever number the app sends"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-entry-links-routes.test.ts › "the numbers of tasks (APP-DATA-1288) > never come twice after a deletion, and return with their task"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-entry-links-routes.test.ts › "the numbers of tasks (APP-DATA-1288) > stay the same when the app sends a task twice"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-entry-links-routes.test.ts › "the numbers of tasks (APP-DATA-1288) > start at 1 in another group"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-entry-links-routes.test.ts › "the numbers of tasks (APP-DATA-1288) > go to a task from before the declaration with its next change"
  Given a group holds tasks with the numbers 1 to 3
  When the app <action>
  Then <result>

  Examples:
    | action                                                                 | result                                          |
    | adds a task and sends the number 9 with it                             | the task gets the number 4                      |
    | changes the title and the number of task 2                             | the title changes, and the number stays 2       |
    | deletes task 3 and adds a task                                         | the new task gets the number 4                  |
    | deletes task 3 and adds it again under the same id                     | the task has the number 3 again                 |
    | sends a new task a second time after a lost answer                     | one task exists, with the number 4              |
    | adds the first task of another group                                   | the task gets the number 1                      |
    | changes a task from before the app declared numbers, beside tasks 1 to 3 | this task gets the number 4                     |
```

```gherkin
@cloud
Scenario: [APP-DATA-1289] An app developer's app that brings a deleted task back gets the task without its comments
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-entry-links-routes.test.ts › "the deletion of a task > stays without the comments when the task comes back (APP-DATA-1289)"
  Given a person deleted a task with comments of several people
  When the app stores the task again under the same id
  Then everybody in the group finds the task, and none of the earlier comments
  And a person who can write in the group can comment on the task again
```

```gherkin
@cloud
Scenario: [APP-DATA-1293] A member who deletes a task and adds it again before the browser connects finds its comments again
  # Intent: unclear
  # Test: packages/app-client/__tests__/integration/browser-linked-entries.test.ts › "a deleted task in a browser without a connection > keeps its comments when the person adds it again before the sync (APP-DATA-1293)"
  # Note: The two changes reach the cloud as one. With a connection between them, the task comes back alone (APP-DATA-1289).
  Given a member's browser has no connection and holds a task with comments of several people
  When the member deletes the task, the app stores it again under the same id, and the browser connects
  Then everybody in the group finds the task with every comment
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-1290] A member who deletes a task also removes the files that the member attached to it
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-entry-files-routes.test.ts › "a deletion %s > of a task removes the files of its attachments (APP-DATA-1290)"
  # Note: Starkeep deletes the bytes right after the deletion, which also ends older links. When this step fails, the next cleanup of the app's files deletes them.
  Given a member attached a picture to a task of a team
  When the member deletes the task <place>
  Then the app gets no new link for the picture
  And the picture no longer counts toward the room for the app's files

  Examples:
    | place                                                                         |
    | with a connection                                                             |
    | in a browser without a connection, which connects later and never opens again |
```

```gherkin
@cloud
Scenario: [APP-DATA-1302] A member who deletes a task also removes the files that other people attached to it
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-entry-files-routes.test.ts › "a deletion %s > removes the files of other people too (APP-DATA-1302)"
  # Note: Everybody who can write in a group may also remove each file of the group alone.
  Given another person attached a picture to a task of a team
  And a member who can write in the team does not own it
  When the member deletes the task
  Then the app gets no new link for the picture
  And the picture no longer counts toward the room for the app's files
```

```gherkin
@cloud
Scenario: [APP-DATA-1303] A member who deletes one attachment keeps the other files of the task
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-entry-files-routes.test.ts › "a deletion %s > of an attachment removes its file alone (APP-DATA-1303)"
  Given a member attached two pictures to a task of a team
  When the member deletes the entry of one picture
  Then the app gets no new link for this picture
  And the other picture still opens
```

### Files that all users of an app keep together

An app that sets `files: "everyone"` under `infraRequirements.appSharedData` keeps shared files: files that every user of the app reaches through the app's own server. Starkeep keeps the bytes and gives each file an id, and the app stores the id in one of its shared entries. The app alone decides which of its users opens which file, because Starkeep does not know what an entry means. The app's server asks for a link that takes the bytes, confirms the file once the bytes have arrived, asks for links that open files, and removes files. The examples use a todo app that attaches files to todos. The refusals live in [users-and-access.md](users-and-access.md) (ACCESS-776 to ACCESS-779), and the install, the update and the uninstall in [app-lifecycle.md](app-lifecycle.md) (APP-LIFE-780 to APP-LIFE-784).

```gherkin
@cloud
Scenario: [APP-DATA-760] A member opens a picture and a Markdown file that another member attached to a todo
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-files-routes.test.ts › "a file that all users of an app keep together > opens for another member with the bytes that the first one chose (APP-DATA-760)"
  # Test: packages/app-client/__tests__/shell/shared-file.spec.ts › "a page shows a picture and reads a text (APP-DATA-760)"
  # Test: test-apps/league/__tests__/app.test.ts › "League > lets every member attach, open and remove the file of a todo (APP-DATA-760, APP-DATA-768)"
  # Note: Which members may open a file is the app's own decision. This todo app shows each todo to all its users.
  Given another member attached "plan.md" and "sketch.png" to a todo
  When the member opens the todo and then "plan.md"
  Then the page shows the picture and the text of the Markdown file
  And both files hold the bytes that the other member chose
```

```gherkin
@cloud
Scenario: [APP-DATA-761] A member whose upload stops halfway sees no broken file, and attaches the file with a second try
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-files-routes.test.ts › "a file that all users of an app keep together > shows nothing of an upload that stops halfway, and a second try works (APP-DATA-761)"
  Given a member attaches a picture of 20 MB to a todo
  And the member's connection breaks halfway through the upload
  When the member and another member load the todo again
  Then both see the todo without the picture
  When the member attaches the picture again
  Then both see the whole picture
```

```gherkin
@cloud
Scenario: [APP-DATA-762] An app developer's app gets back the room of an upload that it never confirmed
  # Intent: unclear
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-files-routes.test.ts › "a file that all users of an app keep together > gives back the room of an upload that nobody confirmed, and keeps every confirmed file (APP-DATA-762)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-files-routes.test.ts › "the cleanup of leftovers > never takes a confirmed file, and leaves no bytes without a row, in 2,000 random orders"
  # Note: Starkeep removes such an upload two hours after its start, when a user of the app next starts an upload or removes a file. A confirmed file never goes this way, whatever its age.
  Given the shared files of an app have room for one more file of 20 MB
  And a member closed the page after the bytes of such a file had arrived and before the app confirmed the file
  When another member attaches a file of 20 MB more than two hours later
  Then the app receives a link for the upload
  And every file that the app confirmed before still opens
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-763] An app developer's app cannot confirm a file whose bytes are not there
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-files-routes.test.ts › "a file that all users of an app keep together > cannot be confirmed without its bytes (APP-DATA-763)"
  # Note: The app stores its entry only after the confirmation, so no entry names a file that nobody can open.
  Given an app received a link for a file and told the member's page to upload
  And <what happened>
  When the app confirms the file
  Then the app receives <answer>
  And no link opens the file

  Examples:
    | what happened                                                         | answer                                              |
    | no byte has arrived yet                                               | a conflict with the code "not-arrived"              |
    | the page sent other bytes than the ones that the app had announced    | a conflict with the code "not-arrived"              |
    | the page sent more bytes than the app had announced                   | a conflict with the code "not-arrived"              |
    | the bytes arrived, and more than an hour has passed since the start   | a not-found answer, and a new upload works          |
```

```gherkin
@cloud
Scenario: [APP-DATA-764] An app developer's app cannot confirm a file for a member who did not upload it
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-files-routes.test.ts › "a file that all users of an app keep together > is confirmed for its uploader alone, before and after the first time (APP-DATA-764)"
  # Note: Without this rule, a member who once saw the id of a file could attach the file to an entry of the member's own and open it again after losing the access.
  Given another member uploaded a file, and the app attached the file to a todo that the member may not see
  And the member knows the id of the file
  When the member's page asks the app to attach the file with this id to the member's own todo
  And the app confirms the file for the member
  Then the app receives a not-found answer
  And the app receives the same answer for an id that no file has
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-765] An app developer's page cannot reach shared files past the app's own server
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-files-routes.test.ts › "the way to an app's shared files > needs the mark of the app's server (APP-DATA-765)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/every-route.test.ts › "a route of an app, below the address of the set of all users > opens no shared file without the mark of the app's server (APP-DATA-765)"
  # Test: packages/app-client/__tests__/shared-files.test.ts › "a shared file > stays closed to a page that asks through the data proxy (APP-DATA-765)"
  # Note: The app's server decides who may open a file. The data proxy of the app client forwards what a page asks for, so it must not reach shared files, also when the app was built with an older app client.
  Given an app developer's app keeps files for all its users and in groups, and offers its page the data proxy
  And a member who is signed in to the app changes the page's program
  When the page <attempt> to start an upload, to confirm, to open or to remove a shared file
  Then the page receives a refusal
  And no link arrives, and every shared file stays

  Examples:
    | attempt                                                                     |
    | asks through the data proxy                                                 |
    | asks through the data proxy and adds the mark of the app's server           |
    | asks the cloud directly with the member's sign-in                           |
    | asks the cloud directly and adds the mark of the app's server               |
```

```gherkin
@cloud
Scenario: [APP-DATA-766] A member who keeps the link of a shared file cannot open the file with it after five minutes
  # Intent: unclear
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-files-routes.test.ts › "a file that all users of an app keep together > closes its link after five minutes, and a new one opens (APP-DATA-766)"
  # Note: The link opens the file for whoever holds it. The app gives a new link to each member who may open the file, so a page that stays open asks again.
  Given a member opened a file of a todo and copied the file's link
  And the member lost the access to the todo
  When the member opens the copied link more than five minutes after the app received it
  Then the member sees an error instead of the file
  And the app gives the member no new link
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-767] A member who opens the link of a shared file in a tab saves the file, and no script in it runs
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-files-routes.test.ts › "a file that all users of an app keep together > comes with headers that neither the uploader nor the holder of the link picks (APP-DATA-767)"
  # Test: packages/app-client/__tests__/shell/shared-file.spec.ts › "saves ${name} from a tab, and runs nothing (APP-DATA-767)"
  # Note: The type of the answer comes from Starkeep and never from the person who uploaded the file. A page still shows a picture and reads the text of a Markdown file, because the browser saves a file only when a person opens its link.
  Given another member uploaded <file> to a shared entry
  When the member opens the file's link in a browser tab
  Then the browser saves the file under the name that the app gave
  And the browser shows no page of the file and runs no script

  Examples:
    | file                                                   |
    | a Markdown file that holds HTML with a script          |
    | a PNG picture                                          |
    | a web page with a script, announced as a PNG picture   |
    | a web page with a script                               |
    | an SVG drawing with a script                           |
    | a file of an unknown type                              |
```

```gherkin
@cloud
Scenario: [APP-DATA-768] A member removes a file that another member attached, and the file is gone for everybody
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-files-routes.test.ts › "a file that all users of an app keep together > goes for everybody when a member removes it, also for a link in use (APP-DATA-768)"
  # Note: Which member may remove a file is the app's own decision. This todo app allows everybody.
  Given another member attached a picture to a todo, and a third member has just received a link to the picture
  When the member removes the picture
  Then no user of the app sees the picture in the todo
  And the link of the third member opens nothing any more
```

```gherkin
@cloud
Scenario: [APP-DATA-769] An app developer's app cannot start an upload of more than 25 MB
  # Intent: unclear
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-files-routes.test.ts › "a file that all users of an app keep together > holds 25 MB at most (APP-DATA-769)"
  Given an app developer's app keeps shared files
  When the app asks for a link for a file of more than 25 MB
  Then the app receives a bad-request answer with the code "file-too-large" and a sentence that names 25 MB
  And a file of exactly 25 MB uploads and opens
```

```gherkin
@cloud
Scenario: [APP-DATA-770] An app developer's app cannot start an upload when its shared files would hold more than 1 GB
  # Intent: unclear
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-files-routes.test.ts › "a file that all users of an app keep together > starts only while the files of the app stay within 1 GB (APP-DATA-770)"
  # Note: Uploads that start at the same moment can pass the limit by their own size. Each app has a limit of its own.
  Given the shared files of an app hold almost 1 GB
  When the app asks for a link for a file that would exceed 1 GB
  Then the app receives a conflict with the code "files-full" and a sentence that names 1 GB
  And every stored file still opens
  And after the app removes enough files, the same request succeeds
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-771] An app developer's app repeats a request about a shared file after a lost answer and gets the same result
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-files-routes.test.ts › "a file that all users of an app keep together > answers a repeated request as the first one (APP-DATA-771)"
  Given an app <request>, and the answer got lost
  When the app sends the same request for the same member again
  Then the app receives a success
  And <state>

  Examples:
    | request                                      | state                            |
    | confirmed a file whose bytes had arrived     | the file opens and exists once   |
    | removed a file                               | the file is gone                 |
```

```gherkin
@cloud
Scenario: [APP-DATA-772] An app developer's app gets the links of all files of a page with one request
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-files-routes.test.ts › "a file that all users of an app keep together > comes with the links of a whole page, without the removed ones (APP-DATA-772)"
  # Note: One request for each picture would take two of the cloud's ten functions for each of them.
  Given a page shows entries that name 30 shared files, and another member has just removed one of them
  When the app asks for the links of the 30 files at once
  Then the app receives 29 links
  And the answer leaves out the removed file
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-773] An app developer's app never finds personal files among shared files, or shared files among personal files
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-files-routes.test.ts › "personal and shared files of one app > never mix, also under one name (APP-DATA-773)"
  Given an app developer's app keeps personal files and shared files
  And two members each hold personal files and uploaded shared files
  When the app, acting for the first member, <request>
  Then the app receives no link and no fact about the file
  And no personal file of either member and no shared file changes

  Examples:
    | request                                                                        |
    | asks for a shared file by its id at the address of personal files              |
    | asks for a shared file by its storage key at the address of personal files     |
    | asks for a shared file by its storage key at the address of any file           |
    | asks for an upload to a shared file's storage key at the address of any file   |
    | asks for a personal file by its name at the address of shared files            |
    | asks for a personal file by its storage key at the address of shared files     |
    | removes a personal file of the second member at the address of shared files    |
    | looks for a shared file in the list of its personal files                      |
```

```gherkin
@local
Scenario: [APP-DATA-774] An app developer's app on a computer learns that shared files need the cloud
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/shared-data-cloud-required.test.ts › "shared files on a computer > need the cloud (APP-DATA-774)"
  # Test: packages/app-client/__tests__/shared-files.test.ts › "shared files on a computer (APP-DATA-774) > need the cloud, for a data server that answers %i"
  Given an app developer's app keeps shared files and runs on a member's computer
  When the app starts an upload, or confirms, opens or removes a shared file through the app client
  Then the app receives an error that says shared files need the app in the cloud
```

```gherkin
@cloud
Scenario: [APP-DATA-775] A cloud operator can bring back a shared file that a member removed
  # Intent: unclear
  # Test: packages/admin-installer/__tests__/cloud-data-server-hardening.test.ts › "real installs (ephemeral=false) are hardened > keeps every earlier version of a file that all users of an app keep together (APP-DATA-775)"
  # Coverage: partial. The test reads the definition of the bucket. Test clouds keep no versions.
  # Note: The storage of a real deployment keeps each removed file as an earlier version, for personal files too. The operator pays for the kept bytes.
  Given a member removed a shared file of 20 MB more than 30 days ago
  When the cloud operator looks at the earlier versions of the file in the AWS console
  Then the cloud operator finds the file's bytes
```

### Files that belong to a group

An app that names groups under `files` of `infraRequirements.appSharedData` keeps files in its groups, such as the attachments of a private project. The app's server names the group in the same four requests as for a file of all users. Starkeep checks the person's place in the group at each one, so an app's own check only shapes the page. The refusals live in [users-and-access.md](users-and-access.md) (ACCESS-1184, ACCESS-1190 and ACCESS-1195), and the install, the update and the uninstall in [app-lifecycle.md](app-lifecycle.md) (APP-LIFE-782 and APP-LIFE-1191 to APP-LIFE-1193).

```gherkin
@cloud
Scenario: [APP-DATA-1180] A member who can only read a project opens the files that others attached to its tasks
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-group-files-routes.test.ts › "a file of a group > opens for a person who may only read, also when it is older than the right (APP-DATA-1180)"
  Given another member attached "sketch.png" to a task of the project "Trip to Boston" before the member could see the project
  When the project's owner gives the member the right to read, and the member opens the task
  Then the page shows the picture with the bytes that the other member chose
  And the member sees each file that somebody attaches later at the next load
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-1181] An app developer's app adds and removes the files of a group for a person who can write in it
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-group-files-routes.test.ts › "a file of a group > is added and removed for a person who can write in the group (APP-DATA-1181)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-group-files-routes.test.ts › "a file of a group > is added and removed for a person who owns the group (APP-DATA-1181)"
  # Note: APP-DATA-1189 states what a person who can write may do with a file that somebody else uploaded.
  Given an app developer's app keeps files in groups, and acts for a person who <right>
  When the app <change>
  Then the app receives a success
  And at the next load everybody in the group <result>

  Examples:
    | right                  | change                                                   | result                 |
    | can write in the group | starts an upload, sends the bytes and confirms the file  | opens the file         |
    | can write in the group | removes a file that the person uploaded                  | no longer has the file |
    | owns the group         | starts an upload, sends the bytes and confirms the file  | opens the file         |
    | owns the group         | removes a file that another person in the group uploaded | no longer has the file |
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-1182] An app developer's app gets a refusal when a person who can only read a group changes its files
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-group-files-routes.test.ts › "a file of a group > changes for nobody who may only read (APP-DATA-1182)"
  Given an app developer's app keeps files in groups, and acts for a person who can only read a group
  And <situation>
  When the app <attempt>
  Then the app receives a forbidden answer with the code "read-only"
  And everybody in the group opens the same files as before

  Examples:
    | situation                                                                        | attempt                       |
    | the group holds a file that another person uploaded                              | starts an upload in the group |
    | the group holds a file that another person uploaded                              | removes the file              |
    | the group holds a file that the person uploaded while able to write              | removes the file              |
    | the owner took the right to write after the bytes of the person's upload arrived | confirms the file             |
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-1183] A member whom the owner takes off a project reaches none of its files with the next request
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-group-files-routes.test.ts › "a file of a group > closes with the next request for a person whom the owner takes off the list (APP-DATA-1183)"
  # Note: A link that the member already holds ends by itself, as APP-DATA-766 states. Nobody can take back what the member saw or saved before.
  Given the member can write in another member's project, uploaded one of its two files, and has the project open
  When the other member takes the member off the project, and the member then <action>
  Then the member learns that the project is not there
  And the others in the project still open both files

  Examples:
    | action                                    |
    | opens the task with the files again       |
    | removes the file that the member uploaded |
    | attaches another file to the task         |
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-1185] An app developer's app reaches a file only through the group to which the file belongs
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-group-files-routes.test.ts › "a request that names another group than the file's own > opens, confirms and removes nothing (APP-DATA-1185)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-group-files-routes.test.ts › "a request that names another group than the file's own > stops at the row, at the key and at the session, each without the others (APP-DATA-1185)"
  # Note: The id of a file stands in every link, so a person can know the id of a file that the person may no longer open.
  Given an app developer's app keeps files for all users of the app and in groups
  And the app acts for a person who can write in the group "Garden", and knows the id of <file>
  When the app names <address> and asks for a link to the file, confirms the file and removes it
  Then the app receives no link, and a not-found answer to the other two requests
  And the file still opens for everybody who could open it before

  Examples:
    | file                                                                   | address   |
    | a file of the group "Trip", in which the person can write, too         | "Garden"  |
    | a file of the group "Trip", which the person uploaded before losing it | "Garden"  |
    | a file of the group "Trip"                                             | all users |
    | a file of all users of the app                                         | "Garden"  |
```

```gherkin
@cloud
Scenario: [APP-DATA-1186] A member who deletes a project closes its files for everybody
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-group-files-routes.test.ts › "a file of a group > closes for everybody with its group, and other groups keep theirs (APP-DATA-1186)"
  # Note: A link that somebody already holds ends by itself, as APP-DATA-766 states.
  Given the member owns the projects "Trip to Boston" and "Garden", each with a file, and another member can write in both
  When the member deletes "Trip to Boston"
  Then neither member gets the file of "Trip to Boston" from an open page or at the next load
  And a file that the other member was attaching to "Trip to Boston" is not kept
  And both members still open the file of "Garden"
```

```gherkin
@cloud
Scenario: [APP-DATA-1187] A member attaches files again after the deletion of a project whose files had filled the app
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-group-files-routes.test.ts › "the files of a deleted group > leave the room of the app for the files of other groups (APP-DATA-1187)"
  # Note: The cloud keeps a record of the project with the date of the deletion. The tasks stay in the database, no longer reachable, until the app's data is deleted.
  # Note: The files leave the storage, up to 200 at once and the others with later uploads and removals in the app. Without a later upload or removal, the others stay until the app's data is deleted.
  # Note: The storage of a real deployment keeps an older version of each deleted file without an end, as for a file that somebody removes alone.
  Given the files of the member's project "Trip" take almost all the room that the app has for files
  And another member cannot attach a picture to a task of the project "Garden", because the room is full
  When the member deletes "Trip"
  And the other member attaches the picture again
  Then the picture opens for everybody in "Garden"
  And every file of the app's other projects still opens
```

```gherkin
@cloud
Scenario: [APP-DATA-1188] A member cannot attach a file when the files of all projects together fill the app
  # Intent: unclear
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-group-files-routes.test.ts › "the room of an app's files > counts the files of every group and of all users together (APP-DATA-1188)"
  # Note: The app counts the files of every group and of all its users together. The refusal names no project and no person.
  Given the files in another member's private project take almost 1 GB, and the member's own project holds no file
  When the member attaches a picture that would exceed 1 GB to a task of the own project
  Then the app says that the files of the app already hold 1 GB
  And every file that was there still opens
  When the other member removes enough files, and the member attaches the picture again
  Then the picture opens
```

```gherkin
@cloud
Scenario: [APP-DATA-1189] A member who can write in a project removes a file that another member attached
  # Intent: unclear
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-group-files-routes.test.ts › "a file of a group > goes when another person who can write removes it (APP-DATA-1189)"
  # Note: An app can hold back more, such as the file of another person's comment.
  Given two members can write in a third member's project, and one of them attached a picture to a task
  When the other one removes the picture
  Then nobody in the project sees the picture any more
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-1194] An app developer's app that keeps files in groups alone stores and opens no file for all users
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-group-files-routes.test.ts › "an app that keeps files in groups alone > stores and opens no file for all users (APP-DATA-1194)"
  # Test: packages/app-client/__tests__/groups.test.ts › "the calls about files > go to the group that the caller names, and to all users without one (APP-DATA-1194)"
  # Note: A forgotten group in one call therefore never puts the file of a private project where every user of the app could open it.
  Given an app developer's manifest declares files in groups alone
  When the app <request> and names no group
  Then the app receives a not-found answer
  And no upload starts, and no user of the app outside the group gets a link

  Examples:
    | request                              |
    | starts an upload                     |
    | asks for a link to a file of a group |
    | removes a file of a group            |
```

## App-private files

An app that declares `files: true` keeps private files under `apps/<appId>/<userId>/syncable/`, each named by a sub-key the app chooses, such as `exports/notes-1.json`. Uploading a file and moving its bytes belong to [uploads-and-file-bytes.md](uploads-and-file-bytes.md).

```gherkin
@local @cloud
Scenario: [APP-DATA-069] An app lists its own files under a prefix in sub-key order, with each file's facts
  # Intent: confirmed
  # Note: A listing without a prefix lists every file, and a fully qualified prefix lists the same files as its sub-key form. The answer is `{files, truncated, page_token}`.
  Given an app developer's app stored "exports/b.json", "exports/a.json", and "drafts/c.json"
  When the app asks for GET /app-data/files?prefix=exports/
  Then the app receives "exports/a.json" and then "exports/b.json"
  And each file carries "sub_key", "size_bytes", "mime_type", "original_filename", and "created_at"
```

```gherkin
@local @cloud
Scenario: [APP-DATA-070] An app pages through its file listing with a limit and a page token
  # Intent: confirmed
  Given an app developer's app stored five files under "exports/"
  When the app lists "exports/" with limit 2 and follows each "page_token" until "truncated" is false
  Then the app receives each of the five files exactly once, in sub-key order
```

```gherkin
@local @cloud
Scenario: [APP-DATA-071] A deleted file leaves the listing
  # Intent: confirmed
  Given an app developer's app stored "exports/a.json" and "exports/b.json"
  When the app deletes "exports/a.json"
  Then the app's next listing of "exports/" holds only "exports/b.json"
```

```gherkin
@local @cloud
Scenario: [APP-DATA-072] A listing prefix that would leave the app's own files is refused
  # Intent: confirmed
  Given an app developer's app stores private files
  When the app lists files with the prefix "../other" or "/abs"
  Then the listing fails with a bad-request error
  And the app receives no other app's or member's file
```

```gherkin
@local @cloud
Scenario: [APP-DATA-073] An app that did not opt in to files is refused on every file route
  # Intent: confirmed
  Given an app developer's app "planner" declares tables with "files": false
  When the app lists, reads, or deletes a private file
  Then the request fails with a bad-request error that reads "App \"planner\" did not opt in to syncable files"
```

```gherkin
@local
Scenario: [APP-DATA-074] One app's files are invisible to another app
  # Intent: confirmed
  Given an app developer's two apps both store private files with the sub-key "exports/a.json"
  When the second app lists, reads, or deletes "exports/a.json"
  Then the second app reaches only its own file
  And the first app's file is unchanged
```

```gherkin
@local @cloud
Scenario: [APP-DATA-075] A batch of file URLs leaves out sub-keys that hold no file
  # Intent: confirmed
  Given an app developer's app stored "exports/a.json" and never stored "exports/z.json"
  When the app posts {"subKeys": ["exports/a.json", "exports/z.json"]} to /app-data/file-urls
  Then the app receives a URL for "exports/a.json"
  And the answer holds nothing for "exports/z.json"
```

```gherkin
@local @cloud
Scenario Outline: [APP-DATA-156] A malformed batch of file URLs is refused
  # Intent: confirmed
  Given an app developer's app stores private files
  When the app posts <body> to /app-data/file-urls
  Then the request fails with a bad-request error that reads "<message>"

  Examples:
    | body                           | message                                           |
    | {"subKeys": []}                | subKeys must be a non-empty array of strings      |
    | {"subKeys": "exports/a.json"}  | subKeys must be a non-empty array of strings      |
    | 201 sub-keys                   | subKeys must contain at most 200 entries          |
```

## Rows when a member trashes or restores a record

```gherkin
@local @cloud
Scenario: [APP-DATA-076] An app's own rows about a record stay when the member trashes and restores it
  # Intent: confirmed
  # Note: The platform neither deletes nor restores any of an app's own rows when a record goes to the Trash or comes back. An app that wants to hide its rows for a deleted record reconciles against the deletions feed in common-data.md. The member's view of this behavior is SHARED-123.
  Given an app developer's app keeps a note row that names one of the member's files
  And the member deleted the file and later restored it from the Trash
  When the app reads its notes table
  Then the app receives the note row unchanged, as it did before the delete
```

## Analysis reads over a snapshot

`createSnapshotSql` from `@starkeep/app-client/snapshot` loads the app's own live rows through the row API into an in-memory SQLite in the app's server, caches the copy per member, and runs the app's read-only SQL against it.

```gherkin
@local @cloud
Scenario: [APP-DATA-077] An app runs read-only SQL over a copy of its own live rows, and the result says when the copy loaded
  # Intent: confirmed
  # Note: The copy holds only the member's live rows, without deleted rows or the platform's stamp columns. Joins, date functions, and window functions all work, because the copy is ordinary SQLite on every surface.
  Given an app developer's app keeps workout sets in a "sets" table
  When the app's server queries the snapshot with "SELECT strftime('%Y-%W', done_at) AS week, sum(reps * weight) AS volume FROM sets GROUP BY week"
  Then the app receives one row per week with its volume
  And the result carries "loadedAt", the time the copy's load started
```

```gherkin
@local @cloud
Scenario: [APP-DATA-078] A copy answers until it is older than maxAge, and zero reloads it on every query
  # Intent: confirmed
  Given an app developer's app queries its snapshot with maxAge set to five minutes
  When the app writes a new set and queries again within the five minutes
  Then the app receives the earlier answer without the new set, with the same "loadedAt"
  And a query after the five minutes, or any query with maxAge 0, includes the new set
```

```gherkin
@local @cloud
Scenario: [APP-DATA-079] A Refresh floor reloads a copy loaded before it
  # Intent: confirmed
  # Note: In the cloud each warm function holds its own copy, and the floor reaches whichever one answers.
  Given an app developer's app shows a snapshot's "loadedAt" beside a Refresh button
  When the app passes a "freshAfter" of the time the button was pressed
  Then the app receives an answer whose "loadedAt" is at or after that time
  And a copy loaded at or after the floor answers without reloading
```

```gherkin
@local @cloud
Scenario: [APP-DATA-080] A Refresh floor that is not a finite time is refused before any load
  # Intent: confirmed
  Given an app developer's app queries its snapshot
  When the app passes a "freshAfter" of NaN or Infinity
  Then the query fails with a range error that reads "freshAfter must be a finite number of epoch milliseconds"
  And no load starts
```

```gherkin
@cloud
Scenario: [APP-DATA-081] Each member's copy answers only that member's queries
  # Intent: confirmed
  Given two members use an app developer's app in the cloud
  When the app's route handles a snapshot query from each member
  Then each answer holds only that member's rows
```

```gherkin
@local @cloud
Scenario: [APP-DATA-082] A statement that would change the copy is refused, and the copy stays whole
  # Intent: confirmed
  # Note: A statement that does not begin with SELECT, WITH, or VALUES fails before it runs with "a snapshot runs only reads: the statement must begin with SELECT, WITH or VALUES". A write that slips past the keyword check fails with "the statement tried to change the snapshot; only reads may run". Comments and whitespace before the keyword are fine. Never run SQL text that arrived from the browser.
  Given an app developer's app queries its snapshot
  When the app runs "UPDATE sets SET reps = 0", "DELETE FROM sets", "DROP TABLE sets", or a WITH that leads into a write
  Then the query fails with a SnapshotReadOnlyError
  And the next read of the copy returns every set unchanged
```

```gherkin
@local @cloud
Scenario: [APP-DATA-083] A copy over 200,000 rows is refused, and nothing is cached
  # Intent: confirmed
  Given an app developer's app holds more than 200,000 rows in the tables a snapshot names
  When the app queries the snapshot with the default limit
  Then the query fails with a SnapshotTooLargeError that reads "the snapshot would hold more than 200000 rows; raise maxRows or aggregate on the data server with the row grammar instead"
  And the next query starts a fresh load
```

```gherkin
@local @cloud
Scenario: [APP-DATA-084] The helper keeps 16 copies and reloads the least recently used one on its next query
  # Intent: confirmed
  # Note: A copy is keyed by the member and the set of tables, whatever their order.
  Given an app developer's app holds 16 cached snapshots with the default limit
  When the app queries a seventeenth set of tables
  Then the app's next query of the least recently used set loads again and answers with a new "loadedAt"
```

```gherkin
@local @cloud
Scenario: [APP-DATA-085] A request from another site is refused
  # Intent: confirmed
  Given an app developer's app serves an analysis route through the snapshot helper
  When the app's route handles a request that a page on another site sent
  Then the query fails with a SnapshotAccessError of status 403 and the message "Cross-site request refused"
  And no load starts
```

```gherkin
@cloud
Scenario: [APP-DATA-086] A request with no session is refused before any load
  # Intent: confirmed
  Given an app developer's app serves an analysis route through the snapshot helper in the cloud
  When the app's route handles a request that carries no session
  Then the query fails with a SnapshotAccessError of status 401 and the message "Not authenticated"
  And no load starts
```

```gherkin
@local @cloud
Scenario: [APP-DATA-087] An app that is not installed gets an answer that says to install it
  # Intent: confirmed
  Given an app developer runs the app "planner" on a computer or a cloud where planner is not installed
  When the app's analysis route queries a snapshot that needs a load
  Then the query fails with a SnapshotAccessError of status 503 and the message "planner has not been installed — run install from admin-web first"
```

```gherkin
@local @cloud
Scenario: [APP-DATA-088] An app learns the data server's status when a load fails, and its next query loads again
  # Intent: confirmed
  Given an app developer's app has no cached snapshot of "sets", and the data server will refuse a page of the load
  When the app queries the snapshot of "sets"
  Then the query fails with a SnapshotLoadError that carries the data server's status and message
  And the app's next query starts a fresh load
```

```gherkin
@local @cloud
Scenario: [APP-DATA-089] A query that names an undeclared table is refused before any load
  # Intent: confirmed
  Given an app developer's app creates its snapshot helper with the tables its manifest declares
  When the app queries a snapshot of "budgets", which is outside that list of "sets" and "goals"
  Then the query fails before any row loads, with an error that reads "\"budgets\" is not a declared table; declared: sets, goals"
```

```gherkin
@local @cloud
Scenario: [APP-DATA-090] Booleans read as 1 or 0 in the copy, and an empty table still has its columns
  # Intent: confirmed
  # Note: A JSON object value is stored as JSON text, and a key the manifest does not declare is ignored.
  Given an app developer's app declares a boolean "done" column and an empty "goals" table
  When the app queries the snapshot
  Then "done" reads as 1 or 0 in the SQL answer
  And "SELECT * FROM goals" answers with no rows instead of failing
```

```gherkin
@local @cloud
Scenario: [APP-DATA-091] Queries that arrive together share one load
  # Intent: confirmed
  Given an app developer's app has no cached snapshot of "sets"
  When the app's route handles two queries of "sets" at the same moment
  Then both answers carry the same "loadedAt"
  And a request whose Refresh floor is newer than that load waits for a second load
```

```gherkin
@cloud
Scenario: [APP-DATA-092] The helper hands back a refreshed session cookie for the app to return
  # Intent: confirmed
  Given an app developer's app serves a member whose ID token needs renewing
  When the app queries its snapshot for that member
  Then the result carries "setCookie", which the app appends to its response
  And the member's next request carries the renewed session
```

## Background jobs

A background job is work an app runs for one member in the cloud without the member's browser, such as a nightly import from another service. The app declares each job in its manifest, and each member turns each job on separately. The manifest rules and the install dialog's jobs panel belong to [app-lifecycle.md](app-lifecycle.md) (APP-LIFE-183, APP-LIFE-019). The examples use an app named "Planner" (app id "planner") with a read-and-write job "fetch-workouts" whose default time is 06:30 and whose sentence is "Pulls yesterday's workouts from your provider."

### Turning a job on

```gherkin
@cloud
Scenario: [APP-DATA-093] A member turns a job on at a daily time in their own zone and returns to the app
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/job-consent.test.ts › "the job consent page > shows the account, the job, its default time and the browser's zone (ACCESS-885)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/job-consent.test.ts › "turning a job on > writes the enrollment with the user's time and zone, and links back to the app"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > an app on its own address > creates a token and turns a job on at connect.<domain>, each on a page that names the account (ACCESS-129, APP-DATA-093)"
  # Note: The member signs in before the page asks, as for a token (ACCESS-129).
  # Note: The page also links to "Your connections". The consent and connections pages answer only on the gateway's own host or on "connect.<domain>" (ACCESS-134 in users-and-access.md).
  Given a member opens Planner's link to turn on "fetch-workouts" from a browser in the Europe/London zone
  When the member signs in
  Then the page names the member's account, and the job is still off
  When the member keeps "Every day at 06:30" and chooses "Turn the job on"
  Then the member sees "Background job on" and "Planner will run fetch-workouts every day at 06:30 (Europe/London)."
  And the page's "Back to Planner" link returns to the Planner page the member came from
```

```gherkin
@cloud
Scenario: [APP-DATA-094] A member reads on the consent page what the job does, what each run may do, and how to turn it off
  # Intent: confirmed
  # Note: A read-mode job reads "Each run may read your data in Planner." The zone list offers UTC first, then every zone the runtime knows.
  Given Planner, a cloud app, offers the read-and-write job "fetch-workouts"
  When a member opens Planner's consent link for "fetch-workouts" and signs in
  Then the page "Turn on a background job" reads "Planner asks to run its job fetch-workouts for you in the cloud."
  And it shows "Pulls yesterday's workouts from your provider."
  And it reads "Each run may read and change your data in Planner. The job keeps running until you turn it off on your connections, or until you sign out everywhere."
  And "Every day at" is chosen with 06:30 filled in, and the "Time zone" list shows the browser's zone
```

```gherkin
@cloud
Scenario: [APP-DATA-095] A job with no default time offers "Only when I ask" first and runs only when the member asks
  # Intent: confirmed
  Given Planner declares a job "tidy" with no default time
  When a member opens the consent link for "tidy", signs in, and turns the job on with "Only when I ask" kept
  Then the member sees "Planner will run tidy whenever you ask."
  And the connections page shows the job's schedule as "Only when you ask"
  And the job never runs on its own
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-096] A member gets UTC for an unknown zone and a link back to the app's root for a return path outside the app
  # Intent: confirmed
  Given a member follows Planner's consent link for "fetch-workouts" with <link part>
  When the member keeps the page's choices and turns the job on
  Then <outcome>

  Examples:
    | link part                         | outcome                                                     |
    | the zone "Mars/Olympus"           | the member sees "Planner will run fetch-workouts every day at 06:30 (UTC)." |
    | the return path "/apps/other/x"   | "Back to Planner" leads to the app's root, "/apps/planner/" |
    | the return path "https://evil.example/" | "Back to Planner" leads to the app's root, "/apps/planner/" |
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-097] A link to a job the app does not offer, or a malformed link, shows a message instead of the form
  # Intent: confirmed
  # Note: An app that has no cloud web app offers no job either.
  Given a member uses Planner in the cloud
  When the member follows a consent link that names <job>
  Then the member sees "<message>" and no form

  Examples:
    | job                                       | message                                  |
    | the job "backup", which Planner does not declare | Planner offers no job called backup here. |
    | no job                                    | This link names no job.                  |
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-098] An approval from another site or with an expired form is refused
  # Intent: confirmed
  Given a member opened the consent page for "fetch-workouts"
  When the member submits an approval of "fetch-workouts" <how>
  Then the member sees "<message>"
  And the job stays off

  Examples:
    | how                                         | message                                                  |
    | through a page on another site              | This request did not come from the consent page.         |
    | from a consent page left open until its form expired | This form has expired. Open the consent page again.      |
```

```gherkin
@cloud
Scenario: [APP-DATA-099] Choosing a daily time without a time is refused
  # Intent: confirmed
  Given a member opens the consent page for "fetch-workouts"
  When the member clears the time, keeps "Every day at", and chooses "Turn the job on"
  Then the member sees "Pick a time of day, or choose to run the job only when you ask."
  And the job stays off
```

```gherkin
@cloud
Scenario: [APP-DATA-100] A member cannot turn on a job that the app dropped while the consent page was open
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/job-consent.test.ts › "turning a job on > refuses a job the app dropped during the sign-in, or while the page was open"
  Given a member opened the consent page for "fetch-workouts"
  And a cloud operator updated Planner to a version without "fetch-workouts"
  When the member chooses "Turn the job on"
  Then the member sees "Planner offers no job called fetch-workouts here."
  And the connections page lists no "fetch-workouts" job
```

```gherkin
@cloud
Scenario: [APP-DATA-886] A member turns on no job that asks for more access than the open consent page said
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/job-consent.test.ts › "turning a job on > refuses a job that asks for more than the open page said, and turns it on from a new page"
  # Note: APP-DATA-116 states the same rule for a job that is already on.
  Given a member opened the consent page for "fetch-workouts", which says that each run may read the member's data
  And a cloud operator updated Planner to a version whose "fetch-workouts" may also change the data
  When the member chooses "Turn the job on"
  Then the member sees "The app changed this job while the page was open. Open the consent page again."
  And the connections page lists no "fetch-workouts" job
```

```gherkin
@cloud
Scenario: [APP-DATA-101] Turning a stopped job on again resumes it with the new choices
  # Intent: confirmed
  # Note: The job's earlier sign-in ends at once, so only the new approval acts for the member. The last run stays listed until the next run.
  Given a member's "fetch-workouts" job shows as stopped on the connections page
  When the member follows "Turn it on again", signs in, and turns the job on at 07:15
  Then the connections page shows "fetch-workouts" every day at 07:15 with no warning
  And the job runs at 07:15
```

### The connections page

The connections page's "Background jobs" section lists the member's jobs. Outside-client tokens on the same page belong to [users-and-access.md](users-and-access.md) (ACCESS-144).

```gherkin
@cloud
Scenario: [APP-DATA-102] A member sees each job's schedule and last run on the connections page
  # Intent: confirmed
  Given a member turned on Planner's "fetch-workouts" at 06:30 in Europe/London, and it has not run yet
  When the member opens the connections page
  Then the "Background jobs" section shows a row for "fetch-workouts" with the schedule "Every day at 06:30" and "Europe/London"
  And the row's last run reads "Never"
  And the row offers "At" a time or "Only when I ask" with "Change time", and a "Turn off" button
```

```gherkin
@cloud
Scenario: [APP-DATA-103] A member with no jobs reads "No app runs a background job for you."
  # Intent: confirmed
  Given a member has turned on no background job
  When the member opens the connections page
  Then the "Background jobs" section reads "No app runs a background job for you."
```

```gherkin
@cloud
Scenario: [APP-DATA-104] A member sees each job's app by its name on the connections page
  # Intent: confirmed
  Given a member turned on a job of the app named "Planner", whose app id is "planner"
  When the member opens the connections page
  Then the job's row shows "Planner" in the App column
```

```gherkin
@cloud
Scenario: [APP-DATA-105] A member reads the last run's time in the job's own zone on the connections page
  # Intent: confirmed
  # Note: The platform stores every time in UTC and converts it to the member's zone only for display.
  Given a member in America/Los_Angeles turned on "fetch-workouts", and it last ran at 06:30 local time on 23 November 2026
  When the member opens the connections page
  Then the job's last run reads "Succeeded on Mon, 23 Nov 2026, 06:30 (America/Los_Angeles)"
```

```gherkin
@cloud
Scenario: [APP-DATA-106] A member changes a job's time on the connections page
  # Intent: confirmed
  # Note: Choosing "Only when I ask" stops the daily runs and keeps the job on. The page keeps the job's zone. A change without a time shows "Pick a time of day, or choose to run the job only when you ask." A new time on a stopped job takes effect once the member turns the job on again.
  Given a member's "fetch-workouts" job runs every day at 06:30 in Europe/London
  When the member sets 21:00 and chooses "Change time"
  Then the connections page shows "Every day at 21:00" with the same zone
  And the job's next run happens at 21:00
```

```gherkin
@cloud
Scenario: [APP-DATA-107] A member turns a job off, and the job no longer runs
  # Intent: confirmed
  # Note: Turning a job off also ends the sign-in the job held.
  Given a member's "fetch-workouts" job is on
  When the member chooses "Turn off" for "fetch-workouts" on the connections page
  Then the "Background jobs" section no longer lists "fetch-workouts"
  And Planner shows "fetch-workouts" as off, and its "Run now" is refused until the member turns the job on again
```

```gherkin
@cloud
Scenario: [APP-DATA-108] A failed last run shows its message on the connections page until a later run succeeds
  # Intent: confirmed
  # Note: A failed run with no message reads "The last run failed." The page keeps at most 500 characters of a message.
  Given a member's last "fetch-workouts" run failed, and Planner answered with the message "Provider refused the token"
  When the member opens the connections page
  Then the row's last run reads "Failed on <time>" with "The last run failed: Provider refused the token"
  And after a later run succeeds, the row reads "Succeeded on <time>" with no warning
```

```gherkin
@cloud
Scenario: [APP-DATA-109] A member's "Turn it on again" opens the job's consent page in the job's zone
  # Intent: confirmed
  Given a member's "fetch-workouts" job shows as stopped with "Turn it on again"
  When the member follows "Turn it on again"
  Then the consent page for Planner's "fetch-workouts" opens with the job's stored zone chosen
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-110] A change from another site or for another member's job changes nothing
  # Intent: confirmed
  Given a member's "fetch-workouts" job is on
  And <who> sent a "Change time" or "Turn off" for the job
  When the member opens the connections page
  Then the page still shows "fetch-workouts" with its old schedule

  Examples:
    | who                                                    |
    | a page on another site, in the member's browser        |
    | a form without the page's current token                |
    | a second member, naming the first member's job         |
```

### When a job runs

```gherkin
@cloud
Scenario: [APP-DATA-111] A job runs every day at the member's time, up to five minutes late
  # Intent: confirmed
  # Note: The platform wakes every five minutes, so a run may start up to five minutes after its time. When more runs are due than the cloud runs at once, a run waits for a later wake (APP-DATA-131).
  Given a member turned on "fetch-workouts" at 06:30 in Europe/London, and each run of "fetch-workouts" finishes within a minute
  When the member opens the connections page at 06:40 London time on the next morning, in December
  Then the row's last run reads "Succeeded on" that morning, at a time between 06:30 and 06:36 (Europe/London)
```

```gherkin
@cloud
Scenario: [APP-DATA-112] A time skipped by a spring-forward clock change runs at the end of the gap
  # Intent: confirmed
  Given an app developer's app "planner" serves a member in America/Los_Angeles who turned on "fetch-workouts" at 02:30
  When the app's job route handles that member's runs on the day the clocks jump from 02:00 to 03:00
  Then the app receives one scheduled run that day, whose "scheduledFor" is 03:00 local time
```

```gherkin
@cloud
Scenario: [APP-DATA-113] A time repeated by a fall-back clock change runs once
  # Intent: confirmed
  Given an app developer's app "planner" serves a member in Europe/London who turned on "fetch-workouts" at 01:30
  When the app's job route handles that member's runs on the day the clocks fall back from 02:00 to 01:00
  Then the app receives one scheduled run that day, whose "scheduledFor" is the first 01:30
```

```gherkin
@cloud
Scenario: [APP-DATA-114] A job stops when the member signs out everywhere or a cloud operator disables the account
  # Intent: confirmed
  Given a member's "fetch-workouts" job is on
  And a cloud operator chose "Sign out all devices" for the member, or disabled the member's account and enabled it again
  When the member opens the connections page after the job's next time
  Then the row's last run reads "Stopped on <time>"
  And the row reads "You signed out everywhere, or your account was disabled. Turn the job on again to resume it." with "Turn it on again"
  And the job does not run again until the member turns it on again
```

```gherkin
@cloud
Scenario: [APP-DATA-115] A job stops when a member with all apps loses common data
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/dispatcher.test.ts › "a tick > stops the job of a member with all apps who lost common data, until the member turns it on again (APP-DATA-115)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/dispatcher.test.ts › "a tick > runs the job that a member turns on again after common data came back (APP-DATA-115)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/job-consent.test.ts › "the connections page's background jobs > names the app of a job that stopped because the member may not use it (APP-DATA-180)"
  # Note: APP-DATA-530 states what happens to a job of an app that a cloud operator chose for the member.
  Given a member's account may use all apps, and the member's Planner job "fetch-workouts" is on
  And a cloud operator cleared the member's "Common data" box in admin-web before the job's time and checked it again afterwards
  When the member opens the connections page after the job's next time
  Then the row reads "Your account cannot use Planner on this cloud, so the job cannot run." with "Turn it on again"
  And the job does not run again until the member turns it on again
```

```gherkin
@cloud
Scenario: [APP-DATA-116] A job stops for the member's approval when an update widens its access
  # Intent: confirmed
  Given a member turned on Planner's "fetch-workouts" while it asked to read the member's data
  And a cloud operator updated Planner to a version where "fetch-workouts" asks to read and change the member's data
  When the member opens the connections page after the job's next time
  Then the row reads "The app changed this job since you turned it on. Turn it on again to approve the change." with "Turn it on again"
  And the job does not run again until the member turns it on again
```

```gherkin
@cloud
Scenario: [APP-DATA-159] A member whose job an update dropped reads that the app no longer offers it
  # Intent: confirmed
  Given a member turned on Planner's "fetch-workouts" in Europe/London, and it last ran at 06:30 on 23 November 2026
  And a cloud operator updated Planner to a version that no longer offers "fetch-workouts"
  When the member opens the connections page after the job's next time
  Then the row says that Planner no longer offers "fetch-workouts" and that the job no longer runs
  And the row shows the last run as "Mon, 23 Nov 2026, 06:30 (Europe/London)"
  And the row offers "Remove" and no link to the consent page
```

```gherkin
@cloud
Scenario: [APP-DATA-117] A job keeps running at the narrower access when an update narrows it
  # Intent: confirmed
  # Note: The run gets only the narrower access the new version asks for.
  Given a member turned on Planner's "fetch-workouts" while it asked to read and change data
  And a cloud operator updated Planner to a version where "fetch-workouts" asks only to read
  When the member opens the connections page after the job's next time
  Then the row's last run reads "Succeeded on <time>" with no warning
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-118] A run the cloud cannot start right now is postponed to the next wake
  # Intent: confirmed
  # Note: The app's job list carries the reason: "Sign-in was unavailable. The job runs on the next tick." or "The cloud was busy. The job runs on the next tick." A postponed run is no failure.
  Given a member's "fetch-workouts" job came due while <cause>
  When the member opens the connections page right after
  Then the row's last run reads "Postponed on <time>" with no warning
  And the job runs at the next wake, within five minutes

  Examples:
    | cause                                                 |
    | the deployment's sign-in service did not answer       |
    | the cloud refused to start the app's function because it was busy |
```

```gherkin
@cloud
Scenario: [APP-DATA-119] A run that Planner reports as failed for good waits for the job's next time
  # Intent: confirmed
  Given a member's daily "fetch-workouts" job failed at 06:30, and Planner did not report the failure as temporary
  When the member opens the connections page at noon
  Then the row still shows "The last run failed: <message>"
  And the job next runs at 06:30 the next day, unless the member starts it sooner from Planner
```

```gherkin
@cloud
Scenario: [APP-DATA-160] A run that Planner reports as temporarily failed runs again well before the job's next time
  # Intent: confirmed
  Given a member's daily "fetch-workouts" job failed at 06:30, and Planner reported the failure as temporary
  When the member opens the connections page at noon
  Then the job ran again after 06:30, without the member's help
  And the row shows the latest run's outcome
```

```gherkin
@cloud
Scenario: [APP-DATA-157] A member sees a successful run's message beside the run on the connections page
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/connect-routes.test.ts › "the connections list > shows a successful run's message beside the run (APP-DATA-157)"
  Given a member's "fetch-workouts" job last ran and Planner answered with success and the message "3 new workouts"
  When the member opens the connections page
  Then the row's last run reads "Succeeded on <time>" with "3 new workouts" beside it
```

### Starting and running jobs from the app

An app's server calls `listJobs`, `runJobNow`, and `jobConsentUrl` from `@starkeep/app-client` with the signed-in member's token. The platform runs each job by calling the app's own route `POST /apps/<appId>/_starkeep/jobs/<name>`.

```gherkin
@cloud
Scenario: [APP-DATA-120] An app lists its jobs with the member's state and a consent link that carries the zone and return path
  # Intent: confirmed
  Given an app developer's app "planner" declares the jobs "fetch-workouts" and "tidy", and the member turned on "fetch-workouts"
  When the app's server calls listJobs("planner", { userToken }) and then jobConsentUrl(job, { timeZone: "Europe/London", returnTo: "/apps/planner/settings" })
  Then listJobs answers "cloudRequired" false with both jobs
  And "fetch-workouts" carries "enabled" true, its time and zone, "nextRunAt", "running", "lastRun", and "attention"
  And "tidy" carries "enabled" false
  And the consent link names the job, the zone, and the return path
```

```gherkin
@cloud
Scenario: [APP-DATA-121] An app starts a run now and gets the run's id
  # Intent: confirmed
  Given an app developer's app "planner" serves a member whose "fetch-workouts" job is on
  When the app's server calls runJobNow("planner", "fetch-workouts", { userToken })
  Then the app receives { ok: true, runId }
  And the app's job route receives the run with "trigger" "manual" and the same run id
  And the job's daily time stays as it was
```

```gherkin
@cloud
Scenario: [APP-DATA-122] Run now is refused until the member turns the job on
  # Intent: confirmed
  Given an app developer's app serves a member who never turned "fetch-workouts" on, or turned it off
  When the app's server calls runJobNow for "fetch-workouts"
  Then the app receives { ok: false, status: 409, code: "not-enabled", error: "Turn the job on first" }
```

```gherkin
@cloud
Scenario: [APP-DATA-123] Run now is refused while a run is under way
  # Intent: confirmed
  Given an app developer's app serves a member whose "fetch-workouts" run is under way
  When the app's server calls runJobNow for "fetch-workouts"
  Then the app receives { ok: false, status: 409, code: "running", error: "The job is running" }
```

```gherkin
@cloud
Scenario: [APP-DATA-124] Run now is refused for a stopped job, with the reason
  # Intent: confirmed
  # Note: The code is the stop's reason: "signed-out", "no-library", "no-app-access", or "needs-consent". A run now on a job whose current version asks for more than the member approved stops the job and answers "needs-consent" with "The app changed this job since you turned it on. Turn it on again to approve the change."
  Given an app developer's app serves a member whose "fetch-workouts" job stopped because a cloud operator signed the member out of all devices
  When the app's server calls runJobNow for "fetch-workouts"
  Then the app receives { ok: false, status: 409, code: "signed-out", error: "The job is stopped until you turn it on again" }
```

```gherkin
@cloud
Scenario: [APP-DATA-125] Run now on a failed job still runs
  # Intent: confirmed
  Given an app developer's app serves a member whose last "fetch-workouts" run failed
  When the app's server calls runJobNow for "fetch-workouts"
  Then the app receives { ok: true, runId }
  And a successful run clears the job's failure
```

```gherkin
@cloud
Scenario: [APP-DATA-126] Run now that the cloud cannot start fails, and the run shows as failed
  # Intent: confirmed
  Given an app developer's app serves a member whose "fetch-workouts" job is on
  And the cloud cannot start the run at that moment
  When the app's server calls runJobNow for "fetch-workouts"
  Then the app receives { ok: false, status: 503, error: "The job could not start. Try again." }
  And listJobs shows the last run as failed with "The job could not start. Try again."
  And a later runJobNow call may start a run
```

```gherkin
@cloud
Scenario: [APP-DATA-127] Run now for a job the app does not declare gets a not-found answer
  # Intent: confirmed
  # Note: An app installed in the cloud without a web app has no cloud server to call listJobs or runJobNow, so only a direct call to the route meets its "planner has no cloud web app here" answer.
  Given an app developer's app "planner" declares no job called "backup"
  When the app's server calls runJobNow for "backup"
  Then the app receives a not-found answer that reads "planner has no job backup"
```

```gherkin
@cloud
Scenario: [APP-DATA-128] The app's job route receives each run with its member, trigger, and token
  # Intent: confirmed
  # Note: The app forwards the token on every data call, through `signedFetch`'s `delegation` option, so the platform applies the job's mode to each call.
  Given an app developer's app mounts its "fetch-workouts" route ahead of its session gate and calls verifyJob(request, "fetch-workouts")
  When the app's route handles a member's daily run of "fetch-workouts"
  Then the app receives POST /apps/planner/_starkeep/jobs/fetch-workouts with the body { job, runId, trigger: "schedule", scheduledFor }
  And verifyJob returns the member's id, the job, the run id, the mode, and the run's token
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-129] The app's answer decides the run's recorded outcome and message
  # Intent: confirmed
  # Note: A run that outlasts the handler's timeout fails as a function error. A job's handler may declare at most 840 seconds (APP-LIFE-183). The platform keeps at most 500 characters of a message.
  Given an app developer's app's "fetch-workouts" route <answer>
  When the app's route handles a run of "fetch-workouts" for a member
  Then the app's listJobs shows the run's "lastRun" with status "<status>" and message <message>

  Examples:
    | answer                                                   | status | message                                       |
    | answers 200 with {"message": "3 new workouts"}           | ok     | "3 new workouts"                              |
    | answers 204 with no body                                 | ok     | null                                          |
    | answers 502 with {"message": "Provider said no"}         | failed | "Provider said no"                            |
    | answers 500 with no JSON message                         | failed | "The app answered 500."                       |
    | throws the error "boom"                                  | failed | "The app's function failed: boom"             |
    | returns something that is not an HTTP response           | failed | "The app's function failed: the function returned no HTTP response" |
```

```gherkin
@cloud
Scenario: [APP-DATA-130] Two runs of one job for one member never overlap
  # Intent: confirmed
  Given an app developer's app's "fetch-workouts" job rotates a provider token on every run
  And a member's scheduled run of "fetch-workouts" is under way
  When the app's server calls runJobNow for "fetch-workouts" for that member
  Then runJobNow answers { ok: false, status: 409, code: "running", error: "The job is running" }
  And the app's route never handles two runs of "fetch-workouts" for that member at once
```

```gherkin
@cloud
Scenario: [APP-DATA-131] At most two runs proceed at once across the deployment, and the rest wait for the next wake
  # Intent: confirmed
  # Note: The bound is soft: two wakes that overlap can each start one run past it.
  Given an app developer's app has three members whose jobs come due at the same minute, and no other run is under way
  When the app developer reads each member's job with listJobs after the next wake and again after the one after it
  Then at most two of the jobs show a run started at the first wake, the soonest due first
  And the third job shows a run started at a later wake
```

### Job tokens

```gherkin
@cloud
Scenario: [APP-DATA-132] A run's token reads and writes only its member's data, within the job's mode
  # Intent: confirmed
  Given an app developer's app runs a read-and-write job for one of two members
  When the app's job route writes and reads its "notes" table with the run's token
  Then the write lands as the run's member's row
  And the read returns that member's rows and none of the other member's
```

```gherkin
@cloud
Scenario: [APP-DATA-133] A read-mode run reads rows and adds labels but cannot write rows
  # Intent: confirmed
  # Note: No run's token erases a file's bytes, deletes an app-private file, restores from the Trash, thaws, syncs, or reads the Trash, whatever the mode.
  Given an app developer's app declares a read-mode job
  When the app's job route reads rows, adds a label, and then writes a row with the run's token
  Then the reads and the label succeed
  And the row write fails as forbidden with "A read job may not call POST /app-data/db/notes"
```

```gherkin
@cloud
Scenario: [APP-DATA-134] A run's token stops working once the run ends
  # Intent: confirmed
  Given an app developer's app's job run answered and the run ended
  When the app makes a data call with that run's token
  Then within a minute of the run's end the call fails as unauthorized with "This job run has ended or was turned off"
```

```gherkin
@cloud
Scenario: [APP-DATA-135] A run under way when its member is signed out everywhere may finish, and the job then stops
  # Intent: confirmed
  # Note: A member who lost common data is refused as forbidden with "This account has no common data on this cloud". While the sign-in service does not answer, a call fails with status 503 and "Sign-in is unavailable right now. Try again."
  Given an app developer's app's run of "fetch-workouts" is under way for a member
  And a cloud operator chose "Sign out all devices" for the member
  When the app's job route makes its next data calls with the run's token
  Then the calls may keep succeeding until the run ends
  And the app's listJobs shows "fetch-workouts" with "attention" "signed-out"
  And the app's runJobNow for "fetch-workouts" is refused until the member turns the job on again
```

```gherkin
@cloud
Scenario: [APP-DATA-136] A run's token cannot list or start jobs
  # Intent: confirmed
  Given an app developer's app's job run holds its token
  When the app's job route lists jobs or starts a run now with the run's token
  Then both calls fail as forbidden
```

```gherkin
@cloud
Scenario: [APP-DATA-158] A run's token opens no route declared for outside clients
  # Intent: confirmed
  Given an app developer's app declares a route with auth "delegated" for outside clients
  When the app's job run calls that route with its token
  Then the app's call fails as unauthorized
  And verifyDelegation returns no delegation for the token
```

```gherkin
@cloud
Scenario: [APP-DATA-137] A token that is not this job's run is refused by verifyJob, and the app answers not found
  # Intent: confirmed
  Given an app developer's app's "fetch-workouts" route calls verifyJob(request, "fetch-workouts") and answers jobRefusal() when it returns null
  When the app's route handles a request that carries another job's token, an outside client's token, or a token without its run
  Then verifyJob returns null
  And the app answers the request with 404 and {"error": "Not found"}, so the request learns nothing about the app's jobs
```

```gherkin
@cloud
Scenario: [APP-DATA-138] Nobody outside the platform reaches an app's job route
  # Intent: confirmed
  Given an app developer's app serves POST /apps/planner/_starkeep/jobs/fetch-workouts
  When the app developer sends a request to that path through the deployment's address or the gateway's own address, signed in or not
  Then the request gets a not-found answer
  And the app's route never receives it
```

```gherkin
@cloud
Scenario: [APP-DATA-139] A computer's sign-in and an outside client's token cannot list or start jobs
  # Intent: confirmed
  Given an app developer's app "planner" has a member whose "fetch-workouts" job is on
  When the app developer lists Planner's jobs or starts "fetch-workouts" with a computer's sign-in as the member, or with an outside client's token for Planner
  Then the call fails as forbidden
  And no run starts
```

### Jobs and the account's apps

```gherkin
@cloud
Scenario: [APP-DATA-180] A member's scheduled job of an app the member lost stops, and the connections page says why
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/dispatcher.test.ts › "a tick > stops the job of an app that the member may not use before it starts, and says why (APP-DATA-180)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/job-consent.test.ts › "the connections page's background jobs > names the app of a job that stopped because the member may not use it (APP-DATA-180)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > the job stops at its time, and the connections page says why (APP-DATA-180, ACCESS-272)"
  Given a member's Planner job "fetch-workouts" is on
  And a cloud operator removed Planner from the member's apps before the job's time
  When the member opens the connections page after the job's time
  Then the job's row reads "Your account cannot use Planner on this cloud, so the job cannot run." with "Turn it on again"
  And the job does not run again until the member turns it on again
```

```gherkin
@cloud
Scenario: [APP-DATA-181] A member who turns on a job of an app the account may not use sees a refusal
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/job-consent.test.ts › "turning a job on > refuses an account that may not use the app, and writes no enrollment (APP-DATA-181)"
  Given a member's account may use Photos only
  When the member opens Planner's job consent page for "fetch-workouts" and signs in
  Then the browser shows "This account cannot use Planner on this cloud."
  And the connections page lists no Planner job for the member
```

```gherkin
@cloud
Scenario: [APP-DATA-530] A member's job of a chosen app keeps running after the member lost common data
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/dispatcher.test.ts › "a tick > runs the job of a member who lost common data and keeps the app on a list (APP-DATA-530)"
  # Coverage: partial. No test opens the connections page after the run.
  Given a member's account may use Planner only, and the member's Planner job "fetch-workouts" is on
  And a cloud operator cleared the member's "Common data" box
  When the member opens the connections page after the job's next time
  Then the row's last run reads "Succeeded on <time>"
```

### Jobs on a computer

```gherkin
@local
Scenario: [APP-DATA-140] On a computer, an app learns that background jobs need a cloud
  # Intent: confirmed
  # Note: The local data server answers a signed job call with status 501 and the code "cloud-required", and refuses an unsigned one. Probe's page and the example app's page both say that background jobs need a cloud.
  Given an app developer's app runs on a member's computer
  When the app's server calls listJobs or runJobNow, or the app's job route calls verifyJob
  Then listJobs answers { cloudRequired: true, jobs: [] } and runJobNow answers { ok: false, cloudRequired: true }
  And verifyJob returns null for every request
```

## The credential vault

The vault keeps one encrypted secret per member, app, and name in the cloud, such as a provider's refresh token. The app's server stores, lists, and deletes a member's secrets with the member's token, and only a run of one of the app's jobs reads a value. The app client's `putSecret`, `listSecrets`, `deleteSecret`, and `readSecret` make the calls.

```gherkin
@cloud
Scenario: [APP-DATA-141] An app stores a member's secret and lists its name and time, never its value
  # Intent: confirmed
  Given an app developer's app "planner" offers a "Connect provider" form to a signed-in member
  When the app's server calls putSecret("planner", "provider", value, { userToken }) and then listSecrets("planner", { userToken })
  Then putSecret answers { ok: true }
  And listSecrets answers the entry "provider" with its "updatedAt" time and no value
```

```gherkin
@cloud
Scenario: [APP-DATA-142] An app's server cannot read a member's secret back
  # Intent: confirmed
  # Note: A page can therefore show "connected" but never the credential.
  Given an app developer's app stored a member's secret "provider"
  When the app's server asks for GET /vault/provider with the member's token
  Then the call fails as forbidden with "Only the app's scheduled jobs read a secret"
  And the answer holds no part of the value
```

```gherkin
@cloud
Scenario: [APP-DATA-143] A run reads its member's secret and stores a rotated value
  # Intent: confirmed
  Given an app developer's app stored a member's secret "provider"
  When the app's job run calls readSecret("planner", "provider", { delegation: run.token }) and then putSecret with a new value and the run's token
  Then readSecret answers { ok: true, value } with the stored value
  And the member's next run reads the new value
```

```gherkin
@cloud
Scenario: [APP-DATA-144] A run reads a secret that was never stored as empty
  # Intent: confirmed
  Given an app developer's app never stored a secret "provider" for a member
  When the app's job run calls readSecret for "provider"
  Then readSecret answers { ok: true, value: null }
```

```gherkin
@cloud
Scenario: [APP-DATA-145] A run cannot list or delete secrets
  # Intent: confirmed
  Given an app developer's app stored a member's secret "provider"
  When the app's job run lists the member's secrets or deletes "provider" with the run's token
  Then both calls fail as forbidden with "This caller may not reach the vault this way"
  And the secret stays stored
```

```gherkin
@cloud
Scenario: [APP-DATA-146] An app deletes a member's secret, and the next run finds none
  # Intent: confirmed
  # Note: Deleting a secret that does not exist answers the same success.
  Given an app developer's app stored a member's secret "provider"
  When the app's server calls deleteSecret("planner", "provider", { userToken })
  Then deleteSecret answers { ok: true }
  And the member's next run reads "provider" as null
```

```gherkin
@cloud
Scenario: [APP-DATA-147] One member's run never reads another member's secret
  # Intent: confirmed
  Given an app developer's app stored the secret "provider" for two members with different values
  When the app's job runs for each member read "provider"
  Then each run receives only its own member's value
```

```gherkin
@cloud
Scenario: [APP-DATA-148] An outside client's token and a computer's sign-in reach no vault route
  # Intent: confirmed
  Given an app developer's app stored a member's secret "provider"
  When the app developer lists, reads, stores, or deletes the app's secrets with an outside client's token for the app, or with a computer's sign-in as the member
  Then every call fails as forbidden
  And the secret stays stored, unread
```

```gherkin
@cloud
Scenario Outline: [APP-DATA-149] An empty or oversized secret is refused
  # Intent: confirmed
  Given an app developer's app offers a "Connect provider" form
  When the app's server calls putSecret for "provider" with <value>
  Then putSecret answers { ok: false, status: 400, error: "<message>" }
  And no secret is stored

  Examples:
    | value                      | message                             |
    | an empty string            | A secret is a non-empty string.     |
    | a value of 4,097 bytes     | A secret holds at most 4096 bytes.  |
```

```gherkin
@cloud
Scenario: [APP-DATA-150] A malformed secret name gets a bad-request answer that states the naming rule
  # Intent: confirmed
  # Note: A name is lowercase letters, digits, `_`, and `-`, starts with a letter or digit, and holds at most 64 characters.
  Given an app developer's app offers a "Connect provider" form
  When the app's server calls putSecret, or a run calls readSecret, with the name "Bad.Name"
  Then the call answers { ok: false, status: 400 } with the error "A secret's name is lowercase letters, digits, _ and -, at most 64 characters."
  And no secret is stored
```

```gherkin
@cloud
Scenario: [APP-DATA-151] A secret keeps rotating past a hundred versions
  # Intent: confirmed
  # Note: The cloud keeps 100 versions of a secret and deletes the oldest on each write. The platform never labels a version, because a labelled oldest version would stop every later write.
  Given an app developer's app's job rotates a provider token on every run
  When the app's job rotates the secret on each of 150 runs
  Then each run still stores the new value
  And readSecret answers the latest value
```

```gherkin
@local
Scenario: [APP-DATA-152] On a computer, every vault call reports that the vault needs a cloud
  # Intent: confirmed
  Given an app developer's app runs on a member's computer
  When the app's server calls putSecret, listSecrets, deleteSecret, or readSecret
  Then each call answers { ok: false, cloudRequired: true }
```

```gherkin
@cloud
Scenario: [APP-DATA-153] A cloud operator's AWS access can delete members' secrets but never read one
  # Intent: confirmed
  # Note: An app's own function cannot reach the vault directly either, because an app reads only its own credential parameter and no app id starts with `_`. Only a job run, through the data server, reads a value.
  Given a cloud operator acts through the AWS access that the cloud operator's admin-web sign-in may take on
  And an app holds a member's secret in the vault
  When the cloud operator lists the vault's parameters, asks for the secret's value, and deletes the secret in Parameter Store
  Then the cloud operator sees the secret's name in the list
  And the request for the value is denied
  And the deletion succeeds
```

## Uninstalling an app that has jobs or secrets

A cloud uninstall deletes every member's job enrollments and vault secrets for the app, so a reinstall starts with every job off and no secret. The app's own rows stay, as [app-lifecycle.md](app-lifecycle.md) states (APP-LIFE-155).

```gherkin
@cloud
Scenario: [APP-DATA-154] After a cloud uninstall and reinstall, the member's jobs for the app are off and show no run
  # Intent: confirmed
  Given a member turned on Planner's "fetch-workouts", and it ran
  And a cloud operator uninstalled Planner from the cloud and installed it again
  When the member opens the connections page
  Then the "Background jobs" section lists no Planner job
  And Planner shows "fetch-workouts" as off with no last run, until the member turns it on again
```

```gherkin
@cloud
Scenario: [APP-DATA-155] After a cloud uninstall and reinstall, the app finds none of its members' secrets
  # Intent: confirmed
  # Note: The uninstall removes the secrets in a step of its own, so a rerun of a failed uninstall finishes the sweep.
  Given an app developer's app "planner" stored secrets for two members
  And a cloud operator uninstalled the app from the cloud and installed it again
  When the app's server calls listSecrets for each member
  Then each call answers an empty list
  And each member's job run reads every former secret as null
```

## Kept app data

An app's rows and private files outlive an uninstall, on a computer and in the cloud. These behaviors belong to [app-lifecycle.md](app-lifecycle.md): a reinstall bringing kept rows back (APP-LIFE-142 on a computer, APP-LIFE-155 in the cloud), Delete data and whether the cloud holds a copy (APP-LIFE-146), `starkeep uninstall --cloud --delete-data` (APP-LIFE-160), and an update that adds tables and indexes (APP-LIFE-076). How rows reach the member's other devices belongs to [sync.md](sync.md).
