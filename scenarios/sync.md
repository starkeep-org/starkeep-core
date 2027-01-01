# Sync

This file specifies how a member's library stays the same across the member's computers, phones, and the cloud. A member sees changes from one device appear on the others, keeps working through outages and restarts, uses an offline-ready cloud app in a browser with no network, and gets the library back from the cloud after clearing a computer. An app developer sees what an app receives on another device: records, metadata, labels, the app's own rows, and the platform's protocol version. A local operator clears a computer's local data and checks the computer's sync against the cloud with "Check sync integrity" on the admin-web Storage page. A local operator updates a computer and a cloud operator updates the cloud at different times, and the cloud operator reads the cloud's sync log. The scenarios state only what a user observes, so the clock, the watermarks, and the exchange rounds behind sync have no scenarios of their own.

Related files:

- [common-data.md](common-data.md): deletions, restores, and label retractions reaching other devices, and the answers an app receives for file URLs.
- [residency-and-stand-ins.md](residency-and-stand-ins.md): which file bytes each device keeps, and stand-ins.
- [uploads-and-file-bytes.md](uploads-and-file-bytes.md): uploads, upload order, large files, and files still awaiting upload.
- [users-and-access.md](users-and-access.md): signing a computer or phone in, the library belonging to one member, what each device's sign-in reaches, and a phone receiving only its app's types.
- [local-data-server.md](local-data-server.md): the events stream, watched folders, and the Clear local data dialog.
- [app-data.md](app-data.md): an app's own tables and rows, and the row and query APIs.
- [app-lifecycle.md](app-lifecycle.md): installing and updating apps, the update dialog's version-skew warning, and protocol-version refusals.
- [data-upgrades.md](data-upgrades.md): upgrades of each device's stored data, and what the move to the common data layout leaves on each device.

## Changes reaching other devices

### Records and files

```gherkin
@local @cloud
Scenario: [SYNC-001] A member's photo added on one computer appears on the member's other computer
  # Intent: confirmed
  Given a member signed two computers in to the same deployment
  When the member adds a photo with Photos on the first computer
  Then Drive on the second computer lists the photo after the next sync
  And the photo opens on the second computer
```

```gherkin
@mobile @local @cloud
Scenario: [SYNC-002] A member's photo taken on a phone appears on the member's computer
  # Intent: confirmed
  # Note: The phone receives only the types its app may read, which users-and-access.md owns (ACCESS-096). What the phone app adds to its own sync belongs to the Photos files in starkeep-apps.
  Given a member signed Photos in on a phone and signed a computer in to the same deployment
  When the member takes a photo with the phone's camera
  Then Photos on the computer shows the photo after the phone and then the computer sync
```

```gherkin
@local @cloud
Scenario: [SYNC-003] A member's record reaches the cloud and other devices even when the app that wrote it is not installed in the cloud
  # Intent: confirmed
  # Note: Common records always travel on Drive's channel, which every signed-in device runs whatever apps the cloud holds. The app's own rows are different: see SYNC-023 and SYNC-024.
  Given a member has two signed-in computers, and Photos is installed on the first computer but not in the cloud
  When the member imports a photo with Photos on the first computer
  Then the member finds the photo in Drive in the cloud after the next sync
  And Drive on the member's second computer lists the photo after that computer's next sync
```

```gherkin
@local
Scenario: [SYNC-004] A member sees on another computer, in a different app, a photo imported with Photos
  # Intent: confirmed
  Given a member's first computer runs Photos
  And the member's second computer has no Photos, but runs another app that may read images
  When the member imports a photo with Photos on the first computer
  Then the other app on the second computer lists the photo after the next sync
```

```gherkin
@local @cloud
Scenario: [SYNC-005] A member who imports the same photo on two computers sees it once everywhere, and later changes keep syncing
  # Intent: confirmed
  # Note: Two devices that capture the same bytes under the same name mint the same record. Two names for the same bytes are two records sharing one stored copy, which common-data.md owns (SHARED-184).
  Given a member imported "beach.jpg" from one memory card on each of two computers while both were offline
  When the member brings both computers back online
  Then Drive on each computer lists "beach.jpg" once
  And a photo the member adds afterwards still reaches the other computer
```

Behaviors owned elsewhere:

- A deletion reaching the member's other devices: SHARED-110 in [common-data.md](common-data.md).
- A restore winning over the earlier deletion: SHARED-122 in [common-data.md](common-data.md).
- A label retraction reaching the member's other devices: SHARED-082 in [common-data.md](common-data.md).
- A deletion or restore of a watched file made on another device: LDS-068 and LDS-069 in [local-data-server.md](local-data-server.md).
- An open app refreshing when a synced change arrives: LDS-087 in [local-data-server.md](local-data-server.md).
- Which file bytes each device downloads: RESIDENCY-001 to RESIDENCY-008 in [residency-and-stand-ins.md](residency-and-stand-ins.md).

### Metadata and labels

```gherkin
@local @cloud
Scenario: [SYNC-006] An app on another computer reads the metadata recorded with a photo
  # Intent: confirmed
  Given an app developer's app runs on two of a member's computers
  When the app creates a photo on the first computer with a width of 4032 and a height of 3024
  Then the app on the second computer reads the width 4032 and the height 3024 for the photo after the next sync
  And the app reads the same metadata from the cloud
```

```gherkin
@local @cloud
Scenario: [SYNC-007] An app on another computer reads metadata written after the photo had already synced
  # Intent: confirmed
  Given an app developer's app created a photo on a member's first computer without metadata
  And the photo already reached the cloud and the member's second computer
  When the app writes the photo's width and height on the first computer
  Then the app on the second computer reads the width and height after the next sync
```

```gherkin
@local @cloud
Scenario: [SYNC-008] An app keeps metadata that two computers recorded in different fields of one photo
  # Intent: confirmed
  Given an app developer's app runs on two of a member's computers that hold the same photo
  When the app records the photo's width and height on the first computer, and its capture time on the second computer, before either syncs
  Then after both computers sync, the app reads the width, the height, and the capture time on both computers and in the cloud
```

```gherkin
@local @cloud
Scenario: [SYNC-009] An app on another computer reads a label set on the first computer
  # Intent: confirmed
  # Note: Label rules, including retractions and a label leaving the record's last-changed time alone (SHARED-061), belong to common-data.md.
  Given an app developer's app declares the label key "reviewed" and runs on two of a member's computers
  When the app labels a photo "reviewed" on the first computer
  Then the app on the second computer finds the photo by the label "reviewed" after the next sync
```

```gherkin
@local @cloud
Scenario: [SYNC-722] Two of a member's computers label the same photos at the same moment, and both finish their sync
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/whole-change.test.ts › "a page of changes that hold labels only > [SYNC-722] ends beside a device that writes the same labels meanwhile"
  # Coverage: partial. The test plays the database's answer to two transactions that meet, and reads what the cloud holds.
  Given an app labels the same photos on a member's laptop and desktop while both are offline
  When both computers are online again and sync at the same moment
  Then both syncs finish
  And the app in the cloud reads the later of the two changes on each photo
```

```gherkin
@local @cloud
Scenario: [SYNC-646] A member's labelled photo reaches a computer that synced while the photo arrived in the cloud
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/scan-bound.test.ts › "a row that another container stores between two scans reaches the device > a photo, then its label"
  # Coverage: partial. The test places the photo and its label between two reads of the cloud's stores and reads the laptop's store, not an app's screen.
  Given a member signed a desktop and a laptop in to the same deployment
  And the laptop is syncing with the cloud
  When a photo and its label from the desktop arrive in the cloud during the laptop's sync
  Then the laptop shows the photo with its label after the laptop's next sync
```

```gherkin
@local @cloud
Scenario: [SYNC-647] A member's new album reaches a computer that synced while the album and its first photo arrived in the cloud
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/scan-bound.test.ts › "a row that another container stores between two scans reaches the device > rows of two tables"
  # Coverage: partial. The test places a row of each table between two reads of the cloud's stores and reads the laptop's tables, not the app's screen.
  Given a member uses an app that keeps albums and their photos in two tables on a desktop and a laptop
  And the laptop is syncing with the cloud
  When a new album and then its first photo from the desktop arrive in the cloud during the laptop's sync
  Then the app on the laptop shows the album with the photo after the laptop's next sync
```

```gherkin
@local @cloud
Scenario: [SYNC-648] A member's labelled photo added while the computer syncs reaches the member's other computer
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/exchange-round-findings.test.ts › "exchange round: a write between two table scans > a photo stored on the device between its own reads reaches the cloud"
  # Coverage: partial. The test uses stores in memory and reads what the cloud holds, not the laptop's screen.
  Given a member signed a desktop and a laptop in to the same deployment
  And the desktop is syncing with the cloud
  When an app on the desktop adds a photo and then its label during the sync
  Then the laptop shows the photo with its label after both computers sync again
```

```gherkin
@local @cloud @mobile
Scenario: [SYNC-670] A member's phone gets every label of one step when it syncs while the labels arrive in the cloud
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/whole-change.test.ts › "a change that a device pushes > [SYNC-670] brings every label of one step to a phone that syncs while they arrive"
  Given a member's laptop and phone hold the same photo
  And the member adds the labels "Family", "Beach" and "2024" to the photo in one step on the laptop
  When the phone syncs while the cloud takes the labels in, and syncs once more later
  Then the phone shows all three labels on the photo
```

```gherkin
@local @cloud
Scenario: [SYNC-676] An app's 7,000 labels of one call reach another computer that syncs while they arrive in the cloud
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/whole-change.test.ts › "a change with more rows than one transaction takes > [SYNC-676] brings a device that syncs ahead of any part all labels or none"
  Given an app developer's app adds 7,000 labels in one call on a member's laptop
  When the member's desktop syncs while the cloud takes the labels in, and syncs once more later
  Then the app on the desktop reads all 7,000 labels
```

```gherkin
@local @cloud
Scenario: [SYNC-723] An app's 2,500 labels of the greatest length reach another computer, and so do the member's later photos
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/whole-change.test.ts › "a change with more rows than one transaction takes > or with more bytes > [SYNC-723] is stored in two parts, and the later change arrives too"
  Given an app developer's app adds 2,500 labels in one call on a member's laptop, each with the longest key and value that a label can have
  And the member adds a photo on the laptop afterwards
  When the laptop syncs, and then the member's desktop syncs
  Then the app on the desktop reads all 2,500 labels
  And the desktop shows the later photo
```

```gherkin
@local @cloud @mobile
Scenario: [SYNC-677] A member's phone gets the later labels although the cloud's database refuses one label of an earlier step
  # Intent: unclear
  # Test: packages/storage-aurora-dsql/__tests__/integration/whole-change.test.ts › "a change with a value that the database always refuses > [SYNC-677] stores the other labels of the step, and the later one: %j"
  # Test: packages/storage-aurora-dsql/__tests__/integration/whole-change.test.ts › "a page of changes that hold labels only > [SYNC-677] lacks only the labels that the database refuses, wherever they stand"
  # Note: The same holds for a label that is too long for the database. A photo whose camera text has a zero character, or is longer than 1 MiB, arrives without its metadata.
  Given an app on a member's laptop adds the labels "a" and "c" and a label with a zero character to a photo in one step
  And the app adds the label "later" to the photo in the next step
  When the laptop syncs, and then the member's phone syncs
  Then the app on the phone shows the labels "a", "c" and "later" on the photo
```

```gherkin
@local @cloud @mobile
Scenario: [SYNC-672] A member's restored photo comes back with its labels and its capture time on a phone that syncs during the restore
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/whole-change-routes.test.ts › "a change that a member makes in the cloud > [SYNC-672] brings a restored photo with its labels and capture time to a phone that syncs meanwhile"
  # Test: packages/storage-aurora-dsql/__tests__/integration/whole-change.test.ts › "a change that a computer makes itself > [SYNC-672] sends a restored photo with its labels when the computer syncs meanwhile"
  # Test: packages/common-data-api/__tests__/delete-and-restore.test.ts › "a device that syncs during a restore in the cloud > gets the photo with its label"
  Given a member deleted a photo with two labels and a capture time, and the deletion reached the phone
  When the member restores the photo, and the phone syncs during the restore and once more later
  Then the phone shows the photo at its capture time with both labels
```

```gherkin
@local @cloud
Scenario: [SYNC-673] An app on another computer reads both parts of a request that replaces one label and clears another
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/whole-change-routes.test.ts › "a change that a member makes in the cloud > [SYNC-673] brings both parts of a request that replaces one label and clears another"
  # Test: packages/storage-aurora-dsql/__tests__/integration/whole-change.test.ts › "a change that a computer makes itself > [SYNC-673] sends both parts of a request that replaces one label and clears another"
  Given an app developer's app labelled a photo "album" = "a" and "mark" = "x", and both of a member's computers hold the labels
  When the app replaces "album" with "b" and clears "mark" in one request, while the second computer syncs
  Then after its next sync the app on the second computer reads "album" = "b" and no "mark" on the photo
```

```gherkin
@local @cloud @mobile
Scenario: [SYNC-674] A member's new photo stands at its capture time on a phone that syncs while the photo arrives
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/whole-change-routes.test.ts › "a change that a member makes in the cloud > [SYNC-674] brings a new photo with its capture time to a phone that syncs meanwhile"
  # Test: packages/storage-aurora-dsql/__tests__/integration/whole-change.test.ts › "a change that a computer makes itself > [SYNC-674] sends a new photo with its metadata when the computer syncs meanwhile"
  # Coverage: partial. No test asserts the preview.
  Given a member adds a photo of 3 May 2019 on the laptop
  When the phone syncs while the cloud takes the photo in, and syncs once more later
  Then the phone shows the photo at 3 May 2019 with its preview
```

```gherkin
@cloud
Scenario: [SYNC-717] A member who deletes a photo with too many labels in the cloud keeps the photo and learns the reason
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/whole-change-routes.test.ts › "a photo with more labels than one transaction takes > [SYNC-717] stays with all its labels when the member deletes it in the cloud: $limit"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/whole-change-routes.test.ts › "a photo with more labels than one transaction takes > keeps its preview when the cloud refuses the deletion"
  Given two apps set 2,900 labels on a member's photo, which has a preview
  When the member deletes the photo in an app that runs in the cloud
  Then the app's error message says that the photo has too many labels for the cloud to delete it
  And every device of the member still shows the photo with its preview and all 2,900 labels after its next sync
```

```gherkin
@cloud
Scenario: [SYNC-718] An app in the cloud cannot restore a photo with too many labels
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/whole-change-routes.test.ts › "a photo with more labels than one transaction takes > [SYNC-718] stays deleted when the member restores it in the cloud: $limit"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/whole-change-routes.test.ts › "a photo with more labels than one transaction takes > stays deleted when its preview has too many labels to restore"
  Given a member deleted a photo with 3,100 labels on a computer
  And the computer synced the deletion
  When an app in the cloud restores the photo
  Then the app receives a refusal that says that the photo has too many labels for the cloud to restore it
  And the photo stays in the Trash on every device after its next sync
```

```gherkin
@local @cloud
Scenario: [SYNC-719] A member deletes and restores on a computer a photo with too many labels for the cloud
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/whole-change.test.ts › "a change that a computer makes itself > [SYNC-719] deletes and restores a photo with 3,100 labels everywhere: the server's routes and a browser's offline copy"
  # Test: packages/storage-aurora-dsql/__tests__/integration/whole-change.test.ts › "a change that a computer makes itself > [SYNC-719] deletes and restores a photo with 3,100 labels everywhere: the SDK"
  # Test: apps/local-data-server/__tests__/integration/trash.test.ts › "restore > brings back all 3,200 labels of two apps, more than the cloud deletes in one step"
  Given a member's photo has a preview and 3,100 labels on every device
  When the member deletes the photo on a computer, and restores the photo there after the next sync
  Then every device of the member shows the photo with its preview and all 3,100 labels after its next sync
Scenario: [SYNC-727] A member's phone gets all other photos although the cloud's database refuses a detail of one photo
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/whole-change.test.ts › "a page of photos with their metadata > [SYNC-727] lacks only the metadata that the database refuses"
  Given a member's laptop holds 1,000 new photos, and the camera name of one photo holds a zero character
  When the laptop syncs, and then the member's phone syncs
  Then the phone shows the other 999 photos with their sizes
```

### How soon changes arrive

```gherkin
@local @cloud
Scenario Outline: [SYNC-010] A member's change on one computer shows on the member's other computer within about half a minute when the other computer gets no change notices
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/push-notices.test.ts › "a computer with a cloud that offers no notices > keeps asking on its timer (SYNC-010, SYNC-400, SYNC-408)"
  # Test: apps/local-data-server/__tests__/integration/push-notices.test.ts › "a computer with a cloud whose ticket route answers 404 > keeps asking on its timer (SYNC-010, SYNC-400, SYNC-408)"
  # Test: apps/local-data-server/__tests__/integration/push-notices.test.ts › "a computer with a notice service that refuses the connection > keeps asking on its timer (SYNC-010, SYNC-400, SYNC-408)"
  # Coverage: partial. The tests show the computer's timer still running, at a one-second interval, against a cloud without notices, a cloud whose ticket route answers 404, and a notice service that refuses the connection. No test adds a document on one computer and reads it on the other in these situations, and the row of a computer from before change notices runs the timer-only code no test here changes.
  # Note: A local write nudges the computer's sync half a second later. A computer without change notices asks the cloud for changes every 30 seconds. A local operator can change both intervals with `pushDebounceMs` and `pullIntervalMs` in the computer's `config.json`. A large file adds its transfer time. SYNC-402 states how soon a change arrives with change notices.
  Given a member's two computers are signed in, online, and idle
  And <situation>
  When the member adds a document with an app on the first computer
  Then Drive on the second computer lists the document within about 30 seconds

  Examples:
    | situation                                                                        |
    | the cloud runs a version from before change notices                              |
    | the second computer runs a version from before change notices                    |
    | the second computer's network blocks the address of the cloud's change notices   |
```

```gherkin
@local @cloud
Scenario Outline: [SYNC-400] A cloud operator finds an idle signed-in computer without change notices asking the cloud for changes on each of its channels about every 30 seconds
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/push-notices.test.ts › "a computer with a cloud that offers no notices > keeps asking on its timer (SYNC-010, SYNC-400, SYNC-408)"
  # Test: apps/local-data-server/__tests__/integration/push-notices.test.ts › "a computer with a cloud whose ticket route answers 404 > keeps asking on its timer (SYNC-010, SYNC-400, SYNC-408)"
  # Test: apps/local-data-server/__tests__/integration/push-notices.test.ts › "a computer with a notice service that refuses the connection > keeps asking on its timer (SYNC-010, SYNC-400, SYNC-408)"
  # Coverage: partial. The tests run a one-second interval for a few seconds in each situation, not 30 seconds for ten minutes, and count the Drive channel's exchanges at the fake cloud.
  # Note: A computer's channels are Drive's and the channel of each app installed both on the computer and in the cloud. SYNC-063 states the log line of one exchange. SYNC-401 states the idle computer with change notices.
  Given a member's computer is signed in, online, and idle
  And <situation>
  When the cloud operator reads the cloud data server's logs for ten minutes
  Then the logs hold one exchange from the computer on each of its channels about every 30 seconds

  Examples:
    | situation                                                                  |
    | the cloud runs a version from before change notices                        |
    | the computer runs a version from before change notices                     |
    | the computer's network blocks the address of the cloud's change notices    |
```

```gherkin
@local
Scenario: [SYNC-011] A member sees new files listed on a computer before their bytes finish downloading
  # Intent: confirmed
  Given a member's two computers are signed in and online
  When the member adds 200 documents on the first computer
  Then Drive on the second computer lists all 200 documents before the last of their files finishes downloading
  And each document opens once its file arrives
```

```gherkin
@local
Scenario: [SYNC-012] A member sees small previews arrive while a large file is still downloading
  # Intent: confirmed
  Given a member's two computers are signed in and online
  When the member adds a 2 GB document and 50 photos with previews on the first computer
  Then Photos on the second computer shows the 50 previews while the large document is still downloading
```

```gherkin
@mobile @local
Scenario: [SYNC-013] A member sees a phone's new video, with its thumbnail, on the computer while the original is still uploading
  # Intent: confirmed
  # Note: The upload order belongs to uploads-and-file-bytes.md.
  Given a member's phone runs Photos, and the member's computer is signed in
  When the member records a long video with Photos on the phone
  Then Photos on the member's computer shows the video's tile and thumbnail while the video's original is still uploading from the phone
```

```gherkin
@local @cloud
Scenario: [SYNC-1124] A member's app shows the newest change of another device while this computer still uploads a large file
  # Intent: unclear
  # Test: apps/local-data-server/__tests__/integration/rows-only-exchange.test.ts › "an exchange of rows alone > brings the other computer's change while a file of this one still uploads (SYNC-1124)"
  # Note: An app asks for this sync with `POST /sync/now?rows_only=1`. The files follow on their own. While sync is paused, or while a change to a shared entry waits, the answer says that the rows are not complete. While this computer downloads files, the request still waits for the sync that runs.
  Given a member's two computers are signed in and online
  And the first computer still uploads a large video
  And the member added a document on the second computer
  When an app on the first computer asks for a sync of the entries alone
  Then the app receives the document's entry before the upload of the video ends
  And the upload of the video goes on
```

```gherkin
@local @cloud
Scenario: [SYNC-014] A member's large library reaches a new computer completely without the member doing anything
  # Intent: confirmed
  # Note: One sync round carries at most 1000 items and 25 MB of files, a request holds at most 2.5 MB of rows and an answer at most 3 MB, and the computer runs rounds back to back until nothing is left.
  Given a member's cloud library holds 50,000 records
  When the member signs a new computer in and leaves the data server running
  Then Drive on the new computer eventually lists all 50,000 records
  And the member never has to start a sync by hand
```

```gherkin
@local @cloud
Scenario: [SYNC-720] A member's 1,000 labels, each added in a step of its own, are in the cloud within a few seconds
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/whole-change.test.ts › "a page of changes that hold labels only > [SYNC-720] takes one transaction, also when the cloud holds the page"
  # Coverage: partial. The test counts the transactions and statements of the cloud's store, not the seconds.
  Given an app on a member's signed-in laptop labels 1,000 photos one after the other while the laptop is offline
  When the laptop is online again and syncs
  Then an app in the cloud finds all 1,000 photos by their labels within a few seconds
```

```gherkin
@local @cloud
Scenario: [SYNC-724] A member's 1,000 new photos are in the cloud library within seconds after one sync
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/whole-change.test.ts › "a page of photos with their metadata > [SYNC-724] takes four transactions for 1,000 new photos"
  # Coverage: partial. The test counts the transactions and statements of the cloud's store, not the seconds.
  Given a member adds 1,000 photos on a signed-in laptop while the laptop is offline
  When the laptop is online again and syncs
  Then the cloud library lists all 1,000 photos with their sizes and capture times within 15 seconds
```

```gherkin
@local @cloud
Scenario: [SYNC-725] A laptop that sends the cloud 1,000 photos again changes none of them, and ends within seconds
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/whole-change.test.ts › "a page of photos with their metadata > [SYNC-725] takes four transactions for 1,000 photos that the cloud holds, and changes none"
  # Coverage: partial. The test counts the transactions and statements of the cloud's store, not the seconds.
  # Note: A repair after a check sends photos that the cloud holds already.
  Given the cloud library holds 1,000 photos of a member's laptop
  When the laptop sends the same 1,000 photos again
  Then the sync ends within 15 seconds
  And the cloud library lists the same 1,000 photos as before
```

### Entries with long texts

A device's request and the cloud's answer each hold only a few megabytes, so many long entries leave a device in several requests and reach a device in several answers.

```gherkin
@local @cloud
Scenario Outline: [SYNC-1050] A member's new computer shows every entry of an app, although the entries hold <texts>
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/answer-size.test.ts › "an app's long entries > [SYNC-1050] all reach a new computer with 8,000 letters each"
  # Test: packages/storage-aurora-dsql/__tests__/integration/answer-size.test.ts › "an app's long entries > [SYNC-1050] all reach a new computer with 60,000 letters each"
  # Test: packages/storage-aurora-dsql/__tests__/integration/answer-size.test.ts › "an app's long entries > [SYNC-1050] all reach a new computer as short texts and very long ones"
  # Coverage: partial. The tests run the sync engine against the cloud's store on Postgres in one process, without an app's window or a real cloud. The steps of e2e-aws/src/answer-size-steps.ts cover a real cloud by hand.
  Given an app of a member holds 1,000 entries with <texts> in the cloud
  When the member signs a new computer in and installs the app there
  Then the app on the new computer shows all 1,000 entries with their whole texts
  And the member never has to start a sync by hand

  Examples:
    | texts                          |
    | texts of 8,000 letters each    |
    | texts of 60,000 letters each   |
    | short texts and very long ones |
```

```gherkin
@local @cloud
Scenario: [SYNC-1051] A member's new entry leaves the computer while many long entries wait in the cloud
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/answer-size.test.ts › "an app's long entries > [SYNC-1051] do not hold back a new entry of the computer"
  # Coverage: partial. The test runs in one process, without an app's window or a real cloud.
  Given 1,000 entries of an app with texts of 60,000 letters each wait in the cloud for a member's computer
  When the member adds an entry on the computer
  Then the app on the member's other computer shows the entry after both computers sync
```

```gherkin
@local @cloud
Scenario: [SYNC-1052] An entry with the longest texts that the cloud stores holds back no other entry
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/answer-size.test.ts › "an app's long entries > [SYNC-1052] hold back no other entry, also with the longest texts that the cloud stores"
  # Coverage: partial. The test runs against Postgres in one process, without an app's window or a real cloud.
  # Note: Aurora DSQL stores at most 1 MiB in one text and 2 MiB in one entry.
  Given an app holds an entry with two texts of about a million letters each, and 20 newer entries
  When the member signs a new computer in and installs the app there
  Then the app on the new computer shows the entry with both whole texts
  And the app shows the 20 newer entries
```

```gherkin
@local
Scenario: [SYNC-1053] A local operator who checks while long entries still arrive reads work to download, not a loss
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/answer-size.test.ts › "an app's long entries > [SYNC-1053] count as rows to download in a check, not as missing, while they arrive"
  # Coverage: partial. The test reads the numbers of the check, not the line in the window.
  Given a local operator's computer has received a part of an app's 1,000 long entries
  When the local operator clicks "Check now" in "Check sync integrity"
  Then the app's line names the rest of the entries as "still to download"
  And the line does not say "missing here"
```

```gherkin
@local @cloud
Scenario: [SYNC-1054] A member's computer with an earlier Starkeep version receives long entries after the cloud's update alone
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/answer-size.test.ts › "an app's long entries > [SYNC-1054] reach a computer that sends what the first release sent"
  # Coverage: partial. The test sends the fields of the first release from the engine of today. The steps of e2e-aws/src/answer-size-steps.ts run the packages of a release against a real cloud by hand.
  # Note: The computer keeps the release from before this change. Every released version asks again when the cloud says that more waits.
  Given an app's 1,000 entries with texts of 60,000 letters each never reached a member's computer
  When the cloud operator updates the cloud, and nobody updates the computer
  Then the app on the computer shows all 1,000 entries after the next sync
```

```gherkin
@local @cloud
Scenario Outline: [SYNC-1060] A member's entries from an import reach the member's other computer, although the entries hold <texts>
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/request-size.test.ts › "an app's long entries > [SYNC-1060] all leave a computer with 8,000 letters each"
  # Test: packages/storage-aurora-dsql/__tests__/integration/request-size.test.ts › "an app's long entries > [SYNC-1060] all leave a computer with 60,000 letters each"
  # Test: packages/storage-aurora-dsql/__tests__/integration/request-size.test.ts › "an app's long entries > [SYNC-1060] all leave a computer as short texts and very long ones"
  # Coverage: partial. The tests run the sync engine against the cloud's store on Postgres in one process, without an app's window or a real cloud. The steps of e2e-aws/src/answer-size-steps.ts cover a real cloud by hand.
  Given an app on a member's computer imported 1,000 entries with <texts>
  When both of the member's computers sync
  Then the app on the other computer shows all 1,000 entries with their whole texts
  And the member never has to start a sync by hand

  Examples:
    | texts                          |
    | texts of 8,000 letters each    |
    | texts of 60,000 letters each   |
    | short texts and very long ones |
```

```gherkin
@local @cloud
Scenario: [SYNC-1061] A member's imported entries all reach the cloud, although the connection breaks several times on the way
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/request-size.test.ts › "an app's long entries > [SYNC-1061] all leave a computer although two answers get lost"
  # Test: packages/storage-aurora-dsql/__tests__/integration/request-size.test.ts › "an app's long entries > [SYNC-1061] all leave a computer although the cloud stops halfway twice"
  # Coverage: partial. The tests run in one process, without an app's window or a real connection.
  Given a member's computer has sent a part of 1,000 imported entries with texts of 8,000 letters each
  And the connection broke before the cloud's answer arrived
  When the computer is online again and syncs
  Then the app on the member's other computer shows all 1,000 entries after its next sync
  And no entry appears twice
```

```gherkin
@local @cloud
Scenario: [SYNC-1062] A member's updated computer sends long entries to a cloud that nobody has updated
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/request-size-histories.test.ts › "[SYNC-1062] long entries leave a computer for a cloud of an earlier release"
  # Coverage: partial. The test takes the limit of answers out of today's cloud and uses small limits. The steps of e2e-aws/src/answer-size-steps.ts run against a real cloud of an earlier version by hand.
  # Note: The member's other devices receive the entries only after the cloud's update, because an earlier cloud cannot answer with more than 6 MB (SYNC-1050).
  Given a cloud with an earlier Starkeep version
  And 1,000 entries of an app with texts of 8,000 letters each never left a member's computer
  When the local operator updates the computer
  Then the entries reach the cloud with the next sync
```

```gherkin
@local @cloud
Scenario: [SYNC-1063] A member's photo that the cloud lost comes back, although one change of the computer is too large for the cloud
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/settled-check.test.ts › "rows that stand still > [SYNC-1063] hide no lost photo when they are too large for the cloud's function"
  # Coverage: partial. The test uses stores in memory, a cloud that answers 413 for one photo, and the engine's check, not the button in Admin.
  # Note: The cloud's function takes at most 6 MB in one request. A step that sets about 10,000 of the longest labels needs more, and a step never travels in parts.
  Given the cloud has refused one change of a member's computer for its size at each sync for an hour
  And the cloud lost a photo that the computer had sent earlier
  When the local operator clicks "Check now" in "Check sync integrity"
  Then the photo is in the cloud library again after the next sync
```

```gherkin
@local @cloud
Scenario: [SYNC-1064] A member's older entries reach the cloud although one entry is too large, and the newer ones follow once the member shortens it
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/request-size.test.ts › "an entry that is too large for every request > [SYNC-1064] lets the older entries leave, and the newer ones once it is short"
  # Coverage: partial. The test runs in one process, without an app's window or a real cloud.
  # Note: The cloud stores at most 1 MiB in one text and 2 MiB in one entry. An app cannot save a larger entry (APP-DATA-1160), so only an entry from an earlier Starkeep version is too large.
  Given a member's computer is offline and has an earlier Starkeep version
  And the member adds 20 entries to an app, then one entry with a text of 7 million letters, and then 20 more entries
  When the local operator updates the computer, and the computer is online again and syncs
  Then the app on the member's other computer shows the first 20 entries
  And the app on the first computer still shows the large entry with its whole text
  And the other 20 entries reach the other computer after the member shortens the large entry
```

```gherkin
@local @cloud
Scenario: [SYNC-1065] A member deletes an entry that is too large for the cloud, and the entries that the member adds afterwards reach the cloud
  # Intent: confirmed
  # Out of scope: 2026-12-31. An app cannot save such an entry any more (APP-DATA-1160), and a device that holds one from an earlier Starkeep version gets no special help.
  # Note: The deletion travels with the whole entry, so the cloud refuses the deletion as well, and the later entries of the app stay on the computer. The member shortens the entry before the deletion instead (SYNC-1064).
  Given an entry of an app with a text of 7 million letters never reached the cloud
  When the member deletes the entry on the computer that holds it
  And the member adds another entry there
  Then the new entry reaches the member's other computer
```

```gherkin
@local @cloud
Scenario: [SYNC-1163] The largest entries that an app can save on a member's computer reach the cloud, and so do the entries behind them
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/request-size.test.ts › "an entry that an app saves > [SYNC-1163] leaves in one request at its largest, and holds back no other entry"
  # Coverage: partial. The test runs in one process against Postgres with the cloud's limit of one text, without an app's window or a real cloud.
  # Note: Two devices that change different texts of one entry while offline can still make an entry that is too large together.
  Given a member's computer is offline
  And the member saves entries of the largest size that the app can save, and then a short entry
  When the computer is online again and syncs
  Then the cloud holds every entry with its whole texts
```

### Change notices

A cloud that offers change notices tells each connected device, a moment after a change lands in the cloud, which channel of the member's library changed. The device then asks for the change as it always does. A notice carries no records, rows, file names or types. A device holds one connection for its notices and renews it every fifteen minutes, and each renewal runs one catch-up exchange per channel. A device without the connection asks for changes on its usual timer (SYNC-010, SYNC-068).

```gherkin
@local @cloud
Scenario: [SYNC-401] A cloud operator finds an idle computer with change notices asking the cloud for changes only once per channel every fifteen minutes
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/push-notices.test.ts › "two computers with change notices > makes no timed exchange while the notice connection holds (SYNC-401)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > holds the computer's notice connection, with no timed exchange between renewals (SYNC-401)"
  # Coverage: partial. The integration test runs against the fake cloud and the fake broker for four seconds, and the tier-3 step watches the journey's computer idle for two minutes with six-minute tickets, not for an hour, through its sync status rather than the cloud's logs.
  # Note: The once-per-fifteen-minutes exchange is the catch-up at each renewal of the computer's notice connection. A local write still nudges the computer's sync half a second later, as SYNC-010's note says, so the computer stays idle only while nobody changes anything.
  Given a member's computer is signed in, online, and idle
  And the cloud and the computer both offer change notices
  When the cloud operator reads the cloud data server's logs for an hour
  Then the logs hold one exchange from the computer on each of its channels about every fifteen minutes
  And the logs hold no other exchange from the computer
```

```gherkin
@local @cloud
Scenario: [SYNC-1010] A cloud operator finds the computers of an app's members fetching a burst of shared changes in a few spread requests
  # Intent: confirmed
  # Note: At most ten cloud functions run at once, so ten computers that ask in the same moment would fill the cloud. Personal rows sync as SYNC-402 says.
  Given ten members' computers get change notices for an app and hold its shared entries
  When one member ticks 20 todos within a minute, and the cloud operator reads the cloud data server's logs
  Then the first requests of the other nine computers lie spread over about five seconds
  And no computer asks more often than once in ten seconds because of the notices
  And after the last change, each of the nine computers asks once more
```

```gherkin
@cloud
Scenario: [SYNC-424] A cloud operator finds an idle computer whose clock runs an hour ahead renewing its change notices only once every fifteen minutes
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/notice-connection.test.ts › "a computer's notice connection > renews once per ticket when the computer's clock runs an hour ahead (SYNC-424)"
  # Coverage: partial. The test counts the ticket requests of the computer's notice connection against a fake broker with a simulated clock, not the cloud data server's logs.
  Given a member's computer is signed in, online, and idle
  And the computer's clock runs an hour ahead of the cloud's clock
  And the cloud and the computer both offer change notices
  When the cloud operator reads the cloud data server's logs for an hour
  Then the logs hold one ticket request from the computer about every fifteen minutes
```

```gherkin
@cloud
Scenario: [SYNC-428] A cloud operator finds a computer whose network keeps ending its change-notice connection asking for tickets less and less often
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/notice-connection.test.ts › "a computer's notice connection > waits longer before each reconnect while the service keeps closing new connections (SYNC-428)"
  # Coverage: partial. The test counts the connections of the computer's notice connection against a fake broker with a simulated clock, not the cloud data server's logs, and stops before the longest wait.
  # Note: The computer asks for changes on its usual timer while it holds no connection. A phone and an open offline-ready app run the same connection.
  Given a member's computer is signed in, online, and idle
  And the cloud and the computer both offer change notices
  And the computer's network ends each notice connection a few seconds after it opens, as some company networks do
  When the cloud operator reads the cloud data server's logs for an hour
  Then the computer's ticket requests lie further and further apart, up to about five minutes
```

```gherkin
@cloud
Scenario: [SYNC-429] A cloud operator finds a computer whose change-notice subscriptions the notice service never confirms asking for tickets less and less often
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/notice-connection.test.ts › "a computer's notice connection > waits longer before each reconnect while the broker leaves every subscription unanswered (SYNC-429)"
  # Coverage: partial. The test counts the connections of the computer's notice connection against a fake broker with a simulated clock, not the cloud data server's logs, and stops before the longest wait.
  # Note: The computer gives up on an unconfirmed subscription after twenty seconds, and asks for changes on its usual timer while it holds no connection. A phone and an open offline-ready app run the same connection.
  Given a member's computer is signed in, online, and idle
  And the cloud and the computer both offer change notices
  And the notice service accepts each of the computer's notice connections but never confirms its subscription
  When the cloud operator reads the cloud data server's logs for an hour
  Then the computer's ticket requests lie further and further apart, up to about five minutes
```

```gherkin
@local @cloud
Scenario: [SYNC-402] A member's change on one computer shows on the member's other computer within a few seconds with change notices
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/notices-exchange.test.ts › "the exchange's rows notice > publishes one notice for Drive's channel after the applied rows committed (R5, R6)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/notices-exchange.test.ts › "the exchange's rows notice > publishes one notice for an app's channel for the app rows that changed (R6)"
  # Test: apps/local-data-server/__tests__/integration/push-notices.test.ts › "two computers with change notices > shows a change from one computer on the other within a few seconds (SYNC-402)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > brings a file added on the computer to a listener as a rows notice and a bytes notice (SYNC-402, SYNC-404)"
  # Coverage: partial. The tests run two computers against the fake cloud and the fake broker. The tier-3 step shows a file added on the journey's computer reach a listening connection on a real cloud as the exchange's rows notice. No test yet runs two computers against a real cloud.
  # Note: A change usually arrives in two or three seconds. The ten-second bound leaves room for a cloud that starts cold. A large file adds its transfer time.
  Given a member's two computers are signed in, online, and idle
  And the cloud and both computers offer change notices
  When the member adds a document with an app on the first computer
  Then Drive on the second computer lists the document within about ten seconds
```

```gherkin
@local @cloud
Scenario Outline: [SYNC-403] A member's change made in the cloud shows on the member's computer within a few seconds
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/notices-hook.test.ts › "a write through the cloud's routes (SYNC-403) > sends one rows notice on Drive's channel for a label written in the cloud"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/notices-hook.test.ts › "a write through the cloud's routes (SYNC-403) > sends one rows notice on the app's own channel for an app row written in the cloud"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-delegation.test.ts › "the job channel > sends one rows notice on the app's channel for a row a readwrite run writes (SYNC-403)"
  # Test: apps/local-data-server/__tests__/integration/push-notices.test.ts › "two computers with change notices > asks for a channel the moment the cloud announces a change there (SYNC-403)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > brings a cloud write to a listener as a four-field notice, and to the computer within ten seconds (ACCESS-418, SYNC-403)"
  # Coverage: partial. The tests cover the cloud's notice for each example and the computer's exchange on a notice; the tier-3 step covers a record written in the cloud by an app's server. No tier-3 step yet writes an app's own row in the cloud or runs a job.
  Given a member's computer is signed in, online, and idle
  And the cloud and the computer both offer change notices
  When <change>
  Then the computer shows the change within about ten seconds

  Examples:
    | change                                                                                  |
    | the member labels a photo with Photos in the cloud                                       |
    | the member adds a row with a cloud app that keeps its own rows                           |
    | a scheduled job of a cloud app adds a row for the member while the member is not signed in |
```

```gherkin
@local @cloud
Scenario: [SYNC-404] A member's document opens on the other computer soon after its file finishes uploading
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/notices-bytes.test.ts › "an object that lands in the files bucket (SYNC-404) > sends one bytes notice on Drive's channel for a common file"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/notices-bytes.test.ts › "an object that lands in the files bucket (SYNC-404) > holds a second bytes notice for the same channel within five seconds"
  # Test: packages/admin-installer/__tests__/cloud-data-server-push.test.ts › "the cloud data server program with the push capability > sends the broker each object that lands in the common or app-private namespace (SYNC-404)"
  # Test: apps/local-data-server/__tests__/integration/push-notices.test.ts › "two computers with change notices > drains once more a few seconds after a bytes notice's drain (SYNC-404)"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > brings a file added on the computer to a listener as a rows notice and a bytes notice (SYNC-402, SYNC-404)"
  # Coverage: partial. The tests cover the cloud's bytes notice, its throttle, and the computer's exchange and trailing exchange on a notice. The tier-3 step shows a small file's bytes notice reach a listening connection on a real cloud. No test yet uploads a large file at tier 3 or times the second computer's download.
  # Note: The second computer lists the document as soon as its record arrives (SYNC-402), and learns from a second notice when the file's bytes reach the cloud. Which files a computer downloads belongs to residency-and-stand-ins.md.
  Given a member's two computers are signed in, online, and idle
  And the cloud and both computers offer change notices
  When the member adds a 500 MB document on the first computer
  Then the second computer starts downloading the document's file within about ten seconds after the first computer finishes uploading it
  And the document opens on the second computer once the download ends
```

```gherkin
@local @cloud
Scenario: [SYNC-423] A member's other computer fetches an import's files at least every 30 seconds while the import runs
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/bytes-drain-scheduler.test.ts › "a channel's drains after bytes notices > holds the drains of a burst, each twice as far apart up to the idle timer"
  # Test: apps/local-data-server/__tests__/bytes-drain-scheduler.test.ts › "a channel's drains after bytes notices > drains after the last notice of a burst, so no file waits for another notice"
  # Test: apps/local-data-server/__tests__/bytes-drain-scheduler.test.ts › "a channel's drains after bytes notices > starts no drain that can fetch nothing new, at notice paces from 5 to 40 seconds"
  # Test: apps/local-data-server/__tests__/bytes-drain-scheduler.test.ts › "a channel's drains after bytes notices > drains once more after a held drain during which a notice arrived"
  # Test: apps/local-data-server/__tests__/bytes-drain-scheduler.test.ts › "a channel's drains after bytes notices > starts no second drain for a notice that arrives while a drain runs"
  # Test: apps/local-data-server/__tests__/bytes-drain-scheduler.test.ts › "a channel's drains after bytes notices > drains at once again on the first notice after a quiet spell"
  # Test: apps/local-data-server/__tests__/bytes-drain-scheduler.test.ts › "a channel's drains after bytes notices > starts no second drain at once for a notice that arrives while the trailing drain runs"
  # Test: apps/local-data-server/__tests__/bytes-drain-scheduler.test.ts › "a channel's drains after bytes notices > damps an import whose files land ten seconds apart, slower than the trailing drain"
  # Test: apps/local-data-server/__tests__/integration/push-notices.test.ts › "a computer whose notice connection holds on fifteen-minute tickets > holds the drains of a burst of bytes notices, and fetches once the burst's gap ends (SYNC-423)"
  # Coverage: partial. The tests cover the computer's drains on a burst of bytes notices, with fake timers and with the fake broker. No test imports many files into a real cloud.
  # Note: During an import the cloud announces new files every few seconds. The computer fetches them in batches 10, 20 and then 30 seconds apart, as often as a computer without change notices asks, instead of every few seconds. Owner question A171 chose this damping.
  Given a member's two computers are signed in, online, and hold notice connections
  When the member imports a thousand photos on the first computer
  Then the second computer fetches the photos that reached the cloud at least every 30 seconds while the import runs
  And the second computer holds every photo within about a minute after the last one reaches the cloud
```

```gherkin
@local @cloud
Scenario Outline: [SYNC-405] A member's change whose notice the cloud could not send still saves, and reaches the member's computer within fifteen minutes
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/notices-exchange.test.ts › "the exchange's rows notice > answers the exchange as usual when the publish fails, and logs once (R10)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/notices-hook.test.ts › "a write through the cloud's routes (SYNC-403) > answers a cloud write as usual when its notice cannot be sent (SYNC-405)"
  # Test: apps/local-data-server/__tests__/integration/push-notices.test.ts › "two computers with change notices > brings a change whose notice was lost at the next renewal (SYNC-405)"
  # Coverage: partial. The tests cover each example's save and the computer's catch-up at its next renewal, with the fake broker. No test can take AWS IoT Core down.
  # Note: The catch-up exchange at the computer's next renewal brings the change.
  Given a member's computer is signed in, online, and idle, and holds a notice connection
  And the cloud's notice service has an outage
  When the member makes a change with <where>
  Then the change saves there without an error
  And the computer shows the change within fifteen minutes, with nobody starting a sync

  Examples:
    | where                                   |
    | an app on the member's other computer   |
    | Photos in the cloud                     |
```

```gherkin
@local @mobile @cloud
Scenario: [SYNC-406] A member's devices receive changes again after the notice service dropped every connection, while the member's cloud apps keep answering
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/notice-connection.test.ts › "many computers after the notice service drops every connection (SYNC-406) > spreads fifty computers' reconnects over the first-reconnect window"
  # Test: apps/local-data-server/__tests__/notice-connection.test.ts › "a computer's notice connection > returns the channels to their timers when the connection drops, and reconnects after a random delay"
  # Test: apps/local-data-server/__tests__/integration/push-notices.test.ts › "two computers with change notices > returns to the timer when the notice service drops every connection (SYNC-406)"
  # Coverage: partial. The tests cover the computer's reconnect timing, its fallback to the timer and its reconnect after a drop. No test yet covers the phone and the offline-ready app (slices B and C) or many real devices at once.
  # Note: Each device waits a random, growing delay before it reconnects, so the devices of a deployment do not all reconnect at the same moment. Planned tests spread the reconnects of many simulated devices; no planned test drives many real devices at once. A device without its connection asks for changes on its usual timer meanwhile.
  Given a member's computer, phone and open offline-ready app all hold notice connections
  And the cloud's notice service dropped every connection at once for maintenance
  When the member keeps using a cloud app while the devices reconnect
  Then the cloud app answers each of the member's requests
  And a change the member makes in the cloud app reaches each device within about half a minute
```

```gherkin
@local @cloud
Scenario: [SYNC-407] A member's computers get change notices after a cloud operator updates an existing cloud, without a restart or a new sign-in
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/notice-connection.test.ts › "a computer's notice connection > connects once a cloud starts offering notices, without a restart (SYNC-407)"
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp and the bootstrap's push capability (STA-353) > builds the notice resources when the bootstrap names push"
  # Test: packages/admin-installer/__tests__/cloud-data-server-push.test.ts › "the cloud data server program with the push capability > gives the broker, and no other function, the endpoint, the authorizer and the ticket key"
  # Coverage: partial. The tests cover the installer's notice resources after the bootstrap update and the computer's discovery of a newly offered cloud. Tier 3 has no cloud from before change notices to update, so no test runs the update itself.
  # Note: A cloud gains change notices through the bootstrap update and the platform update together (cloud-setup.md).
  Given a member's two computers run a version that offers change notices and sync with a cloud from before change notices
  When the cloud operator updates the cloud's bootstrap and then its platform
  Then within fifteen minutes a document the member adds on one computer shows on the other within about ten seconds
  And nobody restarted either computer or signed either one in again
```

```gherkin
@local @cloud
Scenario: [SYNC-408] A member's computers keep syncing within about half a minute when a cloud operator updates the cloud's platform but not its bootstrap
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/install-cloud-data-server.test.ts › "installCloudDataServerOp and the bootstrap's push capability (STA-353) > deploys without notices and names the bootstrap update when the bootstrap does not name push"
  # Test: packages/admin-installer/__tests__/cloud-data-server-push.test.ts › "the cloud data server program without the push capability (SYNC-408) > builds no push resource and gives the broker no notice environment"
  # Test: apps/local-data-server/__tests__/integration/push-notices.test.ts › "a computer with a cloud that offers no notices > keeps asking on its timer (SYNC-010, SYNC-400, SYNC-408)"
  # Coverage: partial. The tests cover the installer, the program and a computer against a cloud without notices. No test yet updates a real cloud's platform without its bootstrap.
  # Note: The cloud cannot send notices without the bootstrap update, so it offers none, and the computers keep their 30-second timer (SYNC-010).
  Given a member's two computers run a version that offers change notices and sync with a cloud from before change notices
  When the cloud operator updates the cloud's platform without updating its bootstrap
  Then a document the member adds on one computer shows on the other within about 30 seconds
  And it keeps doing so an hour later
```

```gherkin
@cloud
Scenario: [SYNC-409] A member sees a change from another device in an open offline-ready app within a few seconds with change notices, without a reload
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/notices.browser.test.ts › "an offline copy with change notices > shows a record another device added within seconds of its notice, with no round on the timer (SYNC-409)"
  # Test: packages/app-client/__tests__/browser/notices.browser.test.ts › "an offline copy with change notices > closes its notice connection while no tab shows, and opens it again when one shows"
  # Test: packages/app-client/__tests__/browser/notices.browser.test.ts › "an offline copy with change notices > opens its notice connection at once in a visible tab that takes the copy over"
  # Test: e2e-aws/src/journey.test.ts › "tier-3 cloud journey: probe, on a real AWS account > brings a change from the computer to a browser tab's notice connection (SYNC-409)"
  # Coverage: partial. The browser test runs the copy against a fake broker on the shared address, and a common record that the fake cloud receives stands in for a row changed on a computer. The tier-3 step runs the copy's ticket request and its own WebSocket connection from a signed-in tab of Probe on the cloud's shared address, without the copy itself, because Probe's pages open no copy. No test runs an app on its own address.
  # Note: The app may run on the cloud's shared address or on its own address. A copy with no visible tab still pauses, as SYNC-068's note says, and catches up when a tab shows again.
  Given a member has an offline-ready app open in a visible browser tab
  And the cloud and the app both offer change notices
  When the member changes a row of the app on a computer
  Then the open tab shows the change without a reload, within about ten seconds of the computer's next sync
```

```gherkin
@cloud
Scenario: [SYNC-426] A member sees a change from another device in an open offline-ready app within about a minute after the cloud failed to answer the sync that a change notice started
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/notices.browser.test.ts › "an offline copy with change notices > brings a change within a round when the round its notice asked for fails (SYNC-426)"
  # Coverage: partial. The test shortens the minute between rounds to half a second, fails one exchange with a 503, and uses a common record that the fake cloud receives in place of a row changed on a computer.
  # Note: The cloud sends no second notice for the same change, so an open copy whose last sync did not finish syncs every minute until one finishes.
  Given a member has an offline-ready app open in a visible browser tab
  And the cloud and the app both offer change notices
  And the member changed a row of the app on a computer
  And the cloud failed to answer the sync that the change's notice started in the tab
  When the cloud answers again
  Then the open tab shows the change without a reload, within about a minute
```

```gherkin
@cloud
Scenario: [SYNC-427] A member's change in an open offline-ready app reaches the cloud within about a minute when the member makes it during a slow sync, with change notices
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/notices.browser.test.ts › "an offline copy with change notices > sends a change made while a slow round runs within a round (SYNC-427)"
  # Coverage: partial. The test shortens the minute between rounds to half a second, and reads the arrival from the copy's count of waiting changes.
  Given a member has an offline-ready app open in a visible browser tab
  And the cloud and the app both offer change notices
  And the app is syncing over a slow network
  When the member changes a row of the app in the tab
  Then the change reaches the cloud within about a minute after that sync ends
```

```gherkin
@cloud
Scenario: [SYNC-410] A cloud operator finds an idle open offline-ready app with change notices asking for changes only once per channel every fifteen minutes
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/notices.browser.test.ts › "an offline copy with change notices > asks for changes only once per channel per ticket renewal while idle (SYNC-410)"
  # Coverage: partial. The test renews eight-second tickets for ten seconds and counts the exchanges on each channel at the fake cloud, not the cloud data server's logs for an hour.
  # Note: A browser copy's channels are the app's own and Drive's, narrowed to the app's types.
  Given a member has an offline-ready app open and idle in a visible browser tab
  And the cloud and the app both offer change notices
  When the cloud operator reads the cloud data server's logs for an hour
  Then the logs hold one exchange from the browser copy on each of its channels about every fifteen minutes
  And the logs hold no other exchange from the browser copy
```

## Conflicting changes

Common records change in place only through deletions and restores, which [common-data.md](common-data.md) owns, and through metadata (SYNC-008). The scenarios of the second part use an app's own rows, where an app changes a row in place. [app-data.md](app-data.md) owns what an app's row write answers on one device, such as a write that loses to a newer stamp (APP-DATA-014) and a write that brings back a deleted row (APP-DATA-007).

```gherkin
@local @cloud @mobile
Scenario: [SYNC-728] A member sees one preview for each photo although the laptop and the phone each made one while offline
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/whole-change.test.ts › "a page of photos with their metadata > [SYNC-728] keeps one preview for each photo when two computers made them"
  Given a member's laptop and phone hold the same 40 photos
  And each device makes a standard preview of every photo while offline
  When both devices sync
  Then the cloud library and both devices hold one standard preview for each photo
```

### A deleted photo and a change that had not heard of the deletion

The member's last action decides whether a photo is in the library or in the Trash. Only a restore, or adding the photo again after the deletion, brings a deleted photo back. A change that an app makes on its own counts as no action of the member. [common-data.md](common-data.md) owns what a deletion and a restore take along (SHARED-116).

```gherkin
@local @cloud
Scenario: [SYNC-550] A member who deletes a photo offline finds the photo still deleted after another device recorded its measurements
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/deletion-wins.test.ts › "a deletion and a change that had not heard of it > [SYNC-550] stands after another device recorded measurements before hearing of it"
  # Test: apps/local-data-server/__tests__/integration/changes-over-wire.test.ts › "a deletion and measurements from a computer that had not heard of it > [SYNC-550] keeps the deletion that syncs after the measurements"
  # Coverage: partial. Real local data servers sync with a fake cloud over SQLite. No test runs the scenario against Aurora DSQL.
  Given a member's laptop, desktop and cloud hold a new photo in an album, and nobody has recorded the photo's width and height yet
  And the member deleted the photo on the laptop while the laptop had no network
  And Photos in the cloud then recorded the photo's width and height
  When the laptop's network returns and both computers sync
  Then the photo is in the Trash on the laptop, on the desktop and in the cloud
  And no library lists the photo
```

```gherkin
@local @cloud
Scenario: [SYNC-551] A member finds a deleted photo still deleted after a computer that was offline during the deletion syncs its measurements
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/deletion-wins.test.ts › "a deletion and a change that had not heard of it > [SYNC-551] stands after a computer that had not heard syncs any automatic write"
  # Test: apps/local-data-server/__tests__/integration/changes-over-wire.test.ts › "a deletion and measurements from a computer that had not heard of it > [SYNC-551] keeps the deletion that synced before the measurements"
  # Coverage: partial. Real local data servers sync with a fake cloud over SQLite. No test runs the scenario against Aurora DSQL.
  Given a member's laptop, desktop and cloud hold a new photo
  And the desktop lost its network, and the member then deleted the photo on the laptop, which synced with the cloud
  And Photos on the desktop then recorded the photo's width and height
  When the desktop's network returns and both computers sync
  Then the photo is in the Trash on the laptop, on the desktop and in the cloud
```

```gherkin
@local @cloud
Scenario: [SYNC-552] A member who restores a photo keeps it after a device that heard of neither the deletion nor the restore records its measurements
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/deletion-wins.test.ts › "a deletion and a change that had not heard of it > [SYNC-552] leaves a restored photo when a device that heard of neither records measurements"
  # Coverage: partial. The test runs the sync engine over in-memory databases. No test runs the scenario against a real local data server or Aurora DSQL.
  Given a member's laptop, desktop and cloud hold a new photo, and the desktop has no network
  And the member deleted the photo on the laptop, synced, restored the photo, and synced again
  And Photos on the desktop then recorded the photo's width and height
  When the desktop's network returns and both computers sync
  Then the laptop, the desktop and the cloud list the photo
```

```gherkin
@local @cloud
Scenario: [SYNC-553] A member who deletes a photo offline finds it in the Trash although the member labelled it on another device later
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/deletion-wins.test.ts › "a deletion and a change that had not heard of it > [SYNC-553] stands after the member labelled the photo on another device"
  # Coverage: partial. The test runs the sync engine over in-memory databases. No test runs the scenario against a real local data server or Aurora DSQL.
  Given a member's laptop and cloud hold a photo, and the laptop has no network
  And the member deleted the photo on the laptop, and later marked it as a favourite in the cloud
  When the laptop's network returns and the laptop syncs
  Then the photo is in the Trash on the laptop and in the cloud
```

```gherkin
@local @cloud
Scenario: [SYNC-554] A member who adds a deleted photo again finds it on every device
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/deletion-wins.test.ts › "a deletion and a change that had not heard of it > [SYNC-554] gives way to the photo added again after it"
  # Coverage: partial. The test runs the sync engine over in-memory databases. No test runs the scenario against a real local data server or Aurora DSQL.
  Given a member deleted a photo, and the deletion reached the member's laptop, desktop and cloud
  When the member adds the same file again on the desktop, and both computers sync
  Then the laptop, the desktop and the cloud list the photo
```

```gherkin
@local @cloud
Scenario: [SYNC-555] A member who restores a photo offline keeps it although measurements from another computer reach the cloud first
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/deletion-wins.test.ts › "a deletion and a change that had not heard of it > [SYNC-555] gives way to a restore, or a photo added again, that syncs last"
  # Test: apps/local-data-server/__tests__/integration/changes-over-wire.test.ts › "a deletion and measurements from a computer that had not heard of it > [SYNC-555] gives way to a restore that syncs after the measurements"
  # Coverage: partial. Real local data servers sync with a fake cloud over SQLite. No test runs the scenario against Aurora DSQL.
  Given a member's laptop, desktop and cloud hold a new photo, and the desktop has no network
  And the member deleted the photo on the laptop, which synced with the cloud and then lost its network
  And the member restored the photo on the laptop
  And Photos on the desktop then recorded the photo's width and height
  When the desktop's network returns and the desktop syncs, and the laptop's network returns and the laptop syncs later
  Then after both computers sync again, the laptop, the desktop and the cloud list the photo
```

```gherkin
@local @cloud
Scenario Outline: [SYNC-556] A member who deletes a photo on one computer and restores it on another finds the later action everywhere
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/deletion-wins.test.ts › "a deletion and a change that had not heard of it > [SYNC-556] and a restore on another computer settle on the later action"
  # Coverage: partial. The test runs the sync engine over in-memory databases. No test runs the scenario against a real local data server or Aurora DSQL.
  Given a member deleted a photo on the laptop, which synced with the cloud
  And the desktop had no network and still lists the photo
  And the member <first>, and a minute later <second>
  When the desktop's network returns and both computers sync
  Then the photo is <place> on the laptop, on the desktop and in the cloud

  Examples:
    | first                                             | second                                            | place          |
    | deleted the photo on the desktop                  | restored the photo on the laptop, which synced    | in the library |
    | restored the photo on the laptop, which synced    | deleted the photo on the desktop                  | in the Trash   |
```

```gherkin
@local @cloud
Scenario: [SYNC-557] A member who deletes a photo behind a long queue of new photos finds the photo still deleted
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/deletion-wins.test.ts › "a deletion and a change that had not heard of it > [SYNC-557] stands when the newer row arrives before the deletion leaves the device"
  # Coverage: partial. The test queues six photos and sends two records a round, not 2,000 photos, and its cloud is an in-memory database.
  Given a member's laptop and cloud hold a photo, and the laptop has no network
  And the member added 2,000 new photos on the laptop and then deleted the photo
  And Photos in the cloud then recorded the deleted photo's width and height
  When the laptop's network returns and the laptop sends its changes over several syncs
  Then the photo is in the Trash on the laptop and in the cloud
```

```gherkin
@local @cloud
Scenario: [SYNC-558] An app that checks for changes hears of a deletion that stands against the app's own later write
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/changes-over-wire.test.ts › "a deletion and measurements from a computer that had not heard of it > [SYNC-558] tells the app that recorded the measurements of the deletion"
  # Coverage: partial. The app of the test runs on a computer, not in the cloud.
  Given an app developer's app holds an open list of the library in the cloud
  And a member deleted a photo on a laptop that had no network
  And the app then recorded the photo's width and height, and checked for changes
  When the laptop syncs, and the app checks for changes again
  Then the app's answer names the photo as deleted
```

```gherkin
@local @cloud
Scenario: [SYNC-559] A member who adds a deleted photo again on a computer that has not heard of the deletion finds the photo in the Trash
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/deletion-wins.test.ts › "a deletion and a change that had not heard of it > [SYNC-559] stands when the member adds the photo where the deletion is unknown"
  # Coverage: partial. The test runs the sync engine over in-memory databases. No test runs the scenario against a real local data server or Aurora DSQL.
  # Note: The computer still lists the photo, so adding the file changes nothing there. A restore brings the photo back.
  Given a member's laptop, desktop and cloud hold a photo, and the desktop has no network
  And the member deleted the photo on the laptop, which synced with the cloud
  And the member added the same file again on the desktop, which still lists the photo
  When the desktop's network returns and both computers sync
  Then the photo is in the Trash on the laptop, on the desktop and in the cloud
```

```gherkin
@local @cloud
Scenario: [SYNC-610] A member who deletes and restores a photo on several devices finds the last action everywhere
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/deletion-model.test.ts › "every history of one photo ends in the member's last action > [SYNC-610] on rows of this version"
  # Coverage: partial. The tests run the sync engine over in-memory databases. No test runs the scenario against a real local data server or Aurora DSQL.
  Given a member's laptop, desktop and cloud run the current version and hold a photo
  And the member deleted, restored and added the photo on several of them, while some had no network
  When every network returns and both computers sync
  Then the member's last action decides whether the photo is in the library or in the Trash, on the laptop, on the desktop and in the cloud
```

```gherkin
@local @cloud
Scenario: [SYNC-611] A member who restores a photo offline can still open it after a sync more than 30 days after a deletion that the computer had not heard of
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/deletion-wins.test.ts › "actions on two computers that had not heard of each other > [SYNC-611] keeps a restore, and the file, that syncs after the window of an unheard deletion"
  # Coverage: partial. The tests run the sync engine over in-memory databases. No test runs the scenario against a real local data server or Aurora DSQL.
  # Note: The restore came after the deletion, so the photo lives. The cloud removes the files of a deleted photo after the window, and the computer sends its file again.
  Given a member's laptop, desktop and cloud hold a photo in the Trash, and the desktop has no network
  And the member restored the photo on the laptop, synced, and deleted it again on the laptop, which synced
  And the member then restored the photo on the desktop
  And more than 30 days passed, and the cloud removed the photo's file
  When the desktop's network returns and both computers sync
  Then the laptop, the desktop and the cloud list the photo
  And the photo opens on the desktop and in the cloud
```

```gherkin
@local @cloud
Scenario: [SYNC-612] A member who adds a photo again finds it in the library after two deletions of devices that had not heard of the addition sync
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/deletion-wins.test.ts › "actions on two computers that had not heard of each other > [SYNC-612] keeps a photo added again before two unheard deletions sync"
  # Coverage: partial. The tests run the sync engine over in-memory databases. No test runs the scenario against a real local data server or Aurora DSQL.
  Given a member's laptop, desktop and cloud hold a photo
  And the member deleted the photo on the desktop and then on the laptop, while both had no network
  And the member then added the same file again on the laptop
  And Photos in the cloud then recorded the photo's width and height
  When both networks return, and the laptop syncs before the desktop
  Then the laptop, the desktop and the cloud list the photo
```

```gherkin
@local @cloud
Scenario: [SYNC-613] A member whose last action deleted a photo finds it in the Trash although the deleting computer missed an earlier deletion and its restore
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/deletion-wins.test.ts › "actions on two computers that had not heard of each other > [SYNC-613] keeps a deletion whose device missed an earlier deletion and its restore"
  # Coverage: partial. The tests run the sync engine over in-memory databases. No test runs the scenario against a real local data server or Aurora DSQL.
  Given a member's laptop, desktop and cloud hold a photo, and the desktop has no network
  And the member deleted the photo on the laptop and restored it there
  And the member then deleted the photo on the desktop
  And Photos on the laptop then recorded the photo's width and height
  When the desktop's network returns and both computers sync
  Then the photo is in the Trash on the laptop, on the desktop and in the cloud
```

```gherkin
@local @cloud
Scenario: [SYNC-614] A member who restored a photo before an update keeps it after a computer that still holds the deletion updates later
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/deletion-model.test.ts › "every history of one photo ends in the member's last action > [SYNC-614] on rows that older code wrote before every side was updated"
  # Test: packages/sync-engine/__tests__/deletion-wins.test.ts › "actions on two computers that had not heard of each other > [SYNC-614] keeps a restore of an older version when a device that holds the deletion updates later"
  # Coverage: partial. The tests run the sync engine over in-memory databases. No test runs the scenario against a real local data server or Aurora DSQL.
  Given a member's laptop, desktop and cloud ran an earlier version and held a photo in the Trash
  And the desktop lost its network, and the member then restored the photo on the laptop, which synced
  And the member updated the cloud and the laptop, and later the desktop
  When the desktop's network returns and both computers sync
  Then the laptop, the desktop and the cloud list the photo
```

```gherkin
@local @cloud
Scenario: [SYNC-615] A member finds a deleted photo in the Trash for 30 days after its last change, and Drive shows that date
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/reaper.test.ts › "the retention window > [SYNC-615] counts the window from the row's last change"
  # Test: apps/drive/__tests__/trash-route.test.ts › "the scheduled deletion date > [SYNC-615] counts from the row's last change when that came after the deletion"
  # Coverage: partial. The tests cover the removal and Drive's date apart. No test runs a deletion, a sync and the removal together.
  Given the Trash of a member's library keeps deleted items for 30 days
  And the member deleted a photo on a laptop that had no network for 20 days, and Photos in the cloud recorded the photo's width and height meanwhile
  And the laptop then synced, and the deletion stood
  When the member opens the Trash in Drive
  Then Drive shows the day of the deletion, and a final removal 30 days after that sync
  And the photo's file stays until that day
```

```gherkin
@local @cloud
Scenario Outline: [SYNC-644] A member who restores a photo while a computer or the cloud is back on an older version keeps it after the next update
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/older-version-restore.test.ts › "a stay of a computer on an older version > [SYNC-644] keeps a photo restored there when the update comes before the next sync"
  # Test: packages/storage-aurora-dsql/__tests__/integration/older-version-restore.test.ts › "a stay of the cloud on an older version > [SYNC-644] keeps a photo restored there when the update comes before the next sync"
  # Coverage: partial. The tests run the older version's own statement on a computer's store and on Postgres. No test deploys an older version to a real cloud or starts an older local data server.
  Given a member's laptop, desktop and cloud run the current version and hold a photo in the Trash
  And an operator returned <place> to an earlier version, and the member restored the photo there
  And the operator updated <place> again before the restore reached the other devices
  When the laptop and the desktop sync
  Then the laptop, the desktop and the cloud list the photo

  Examples:
    | place      |
    | the laptop |
    | the cloud  |
```

### An app's own rows

```gherkin
@local @cloud
Scenario: [SYNC-015] An app's row changed on two computers while both were offline settles on the later change everywhere
  # Intent: confirmed
  # Note: The change with the later stamp wins. A stamp follows the device's clock, so between two changes made without either device seeing the other, the device whose clock reads later wins. On an exact tie the device with the larger node id wins, so every device still settles on the same row.
  Given an app developer's app runs on two of a member's computers and in the cloud
  And both computers are offline, and their clocks agree
  When the app sets a row's title to "Draft" on the first computer, and a minute later to "Final" on the second computer
  Then after both computers reconnect and sync, the app reads "Final" on both computers and in the cloud
```

```gherkin
@local @cloud
Scenario: [SYNC-016] An app's change made after it received another device's change wins, even when this computer's clock runs behind
  # Intent: confirmed
  Given an app developer's app runs on two of a member's computers
  And the first computer's clock runs ten minutes behind the second computer's clock
  And the first computer received the second computer's change to a row
  When the app changes the same row on the first computer
  Then after the next sync, the app reads the first computer's change on both computers and in the cloud
```

```gherkin
@local
Scenario: [SYNC-017] An app's change made right after the data server restarts still wins over the change it received before the stop
  # Intent: confirmed
  # Note: The data server writes its clock to disk at least every five seconds and again when it stops.
  Given an app developer's app runs on two of a member's computers
  And the second computer's clock runs ten minutes ahead of the first computer's clock
  And the first computer received the second computer's change to a row
  And the member then stopped and started the data server on the first computer
  When the app changes the same row on the first computer
  Then after the next sync, the app reads the first computer's change on both computers
```

```gherkin
@local @cloud
Scenario: [SYNC-018] An app's row deleted on one computer stays deleted when another computer that had not heard of the deletion edits it later
  # Intent: confirmed
  # Test: packages/app-client/__tests__/integration/field-merge.test.ts › "a deletion of an app's row > holds against a later edit that had not heard of it (SYNC-018)"
  Given an app developer's app runs on two of a member's computers that have not synced for a while
  When the app deletes a row on the first computer, and later edits the same row on the second computer
  Then after both computers sync, the row is gone from the app's reads on both computers and in the cloud
```

```gherkin
@local @cloud
Scenario: [SYNC-019] An app's row deleted on one computer after another computer edited it stays deleted everywhere
  # Intent: confirmed
  # Test: packages/app-client/__tests__/integration/field-merge.test.ts › "a deletion of an app's row > holds against an earlier edit (SYNC-019)"
  Given an app developer's app runs on two of a member's computers that have not synced for a while
  When the app edits a row on the first computer, and later deletes the same row on the second computer
  Then after both computers sync, the row is gone from the app's reads on both computers and in the cloud
```

```gherkin
@local @cloud
Scenario: [SYNC-020] An app's row edited in different columns on two computers keeps both edits everywhere
  # Intent: confirmed
  # Test: packages/app-client/__tests__/integration/field-merge.test.ts › "two versions of an app's row > keeps edits of different fields on two computers (SYNC-020)"
  Given an app developer's app runs on two of a member's computers that have not synced for a while
  When the app renames a workout on the first computer, and later marks the same workout archived on the second computer
  Then after both computers sync, the app reads the workout archived under its new name on both computers and in the cloud
```

```gherkin
@local @cloud
Scenario: [SYNC-570] An app keeps edits that three devices made to three fields of one row
  # Intent: confirmed
  # Test: packages/app-client/__tests__/integration/field-merge.test.ts › "two versions of an app's row > keeps edits of three fields on three devices (SYNC-570)"
  Given an app developer's app runs on a member's laptop, desktop and phone, which have not synced for a while
  When the app changes a todo's title on the laptop, its due date on the desktop and its note on the phone
  Then after all three sync, the app reads the new title, due date and note on every device and in the cloud
```

```gherkin
@local @cloud
Scenario: [SYNC-571] An app keeps two fields that two computers wrote to a row that neither had seen
  # Intent: confirmed
  # Test: packages/app-client/__tests__/integration/field-merge.test.ts › "two versions of an app's row > keeps two fields of a row that neither computer had seen (SYNC-571)"
  Given an app developer's app keeps one row per photo, and no computer holds a row for the photo "sunset.jpg" yet
  And the member's two computers are offline
  When the app writes the photo's caption on the first computer, and later the photo's title on the second computer
  Then after both computers reconnect and sync, the app reads the caption and the title on both computers and in the cloud
```

```gherkin
@local @cloud
Scenario: [SYNC-572] An app that saves four fields in one write never reads a mix of two such writes
  # Intent: confirmed
  # Test: packages/app-client/__tests__/integration/field-merge.test.ts › "two versions of an app's row > never mixes the fields of two writes that name the same ones (SYNC-572)"
  Given an app developer's app saves a crop as left, top, width and height in one write
  And two of a member's computers are offline and hold the same crop
  When the app saves a crop on the first computer, and later another crop with the same left edge on the second computer
  Then after both computers reconnect and sync, the app reads all four values of the second computer's crop on both computers and in the cloud
```

```gherkin
@local @cloud
Scenario: [SYNC-573] An app that writes a deleted row again finds the row on every device
  # Intent: confirmed
  # Test: packages/app-client/__tests__/integration/field-merge.test.ts › "a deletion of an app's row > ends when a device that has heard of it writes the row again (SYNC-573)"
  Given an app developer's app deleted a row on one of a member's computers, and the deletion reached the member's other computer and the cloud
  When the app writes the row again on the other computer
  Then after both computers sync, the app reads the row with the new values on both computers and in the cloud
```

```gherkin
@local @cloud
Scenario: [SYNC-577] An app keeps edits to other fields when one computer's clock runs a day ahead
  # Intent: confirmed
  # Test: packages/app-client/__tests__/integration/field-merge.test.ts › "two versions of an app's row > keeps an edit of another field when one clock runs a day ahead (SYNC-577)"
  Given an app developer's app runs on two of a member's computers, and the first computer's clock runs a day ahead
  And both computers are offline
  When the app changes a todo's title on the first computer, and later marks the todo as done on the second computer
  Then after both computers reconnect and sync, the app reads the todo as done under its new title on both computers and in the cloud
```

## An app's own data across devices

```gherkin
@local @cloud
Scenario: [SYNC-021] An app's rows written on one computer appear on the member's other computer that runs the app
  # Intent: confirmed
  Given an app developer's app is installed on two of a member's computers and in the cloud
  When the app writes a row on the first computer
  Then the app on the second computer reads the row after the next sync
  And the app's cloud surface reads the row too
```

```gherkin
@local @cloud
Scenario: [SYNC-022] A member finds an app's data on a second computer once the app is installed there
  # Intent: confirmed
  # Note: An app's own rows reach only the devices where the app is installed. Rows written while the app was missing wait in the cloud.
  Given a member uses the example app on one computer, and the app is installed in the cloud
  And the local operator then installed the example app on the member's second computer, which did not have it
  When the member opens the example app on the second computer after the next sync
  Then the example app shows the member's notes
```

```gherkin
@local
Scenario: [SYNC-023] A local operator's log names an app that is not installed in the cloud once, rather than on every retry
  # Intent: confirmed
  # Note: Users-and-access.md owns the cloud's refusal itself (ACCESS-081). Another kind of failure for the same app still logs in full each time.
  Given the local operator installed the example app on a signed-in computer, and the app is not installed in the cloud
  When the local operator leaves the data server running for an hour
  Then the local operator finds in the data server's log, once, the line "[sync] app=example-app has no cloud half yet — the data server does not know it. Install it in the cloud to start syncing; retrying meanwhile with backoff."
  And the log shows no error stack for the example app
```

```gherkin
@local @cloud
Scenario: [SYNC-024] A member finds an app's rows from the computer in the cloud after the cloud operator installs the app there, without a restart
  # Intent: confirmed
  # Note: While the cloud refuses an app, the computer retries with a delay that doubles up to five minutes.
  Given a member's computer holds notes written with the example app, which the cloud did not have
  And the cloud operator then installs the example app in the cloud
  When the member opens the example app's cloud surface six minutes later
  Then the app shows the notes written on the computer
  And nobody restarted the computer's data server
```

```gherkin
@local
Scenario: [SYNC-025] A member still receives photos on a computer where the local operator uninstalled an app
  # Intent: confirmed
  # Note: Uninstalling stops only the app's own channel on that computer. Drive's channel, which carries every common record, keeps running.
  Given the local operator uninstalled Photos on the second of a member's two computers, and the second computer runs Drive
  When the member adds a photo with Photos on the first computer
  Then Drive on the second computer lists the photo after the next sync
```

Behaviors owned elsewhere:

- A computer acting for an app installed in the cloud, and refused for one that is not: ACCESS-080 and ACCESS-081 in [users-and-access.md](users-and-access.md).
- A phone's private rows on its app's own channel: ACCESS-099 in [users-and-access.md](users-and-access.md).
- An app's private files opening offline on every computer it syncs to: RESIDENCY-003 in [residency-and-stand-ins.md](residency-and-stand-ins.md).
- Reinstalling an app after Delete data: APP-LIFE-148 in [app-lifecycle.md](app-lifecycle.md).

## An app offline in the browser

An offline-ready app is an app whose manifest asks for an offline copy. The app keeps a copy of the member's data for that app in each browser where the member uses it, and syncs the copy like a computer or a phone does. A page that the cloud serves syncs its copy with the cloud. A page on a member's computer syncs its copy with the computer's data server (APP-DEV-139). The copy holds the app's own rows and the common records and labels of the types the app may use. File bytes stay online-only, as on a phone.

```gherkin
@local @cloud
Scenario: [SYNC-064] A member opens an offline-ready app with no network after one online visit
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > opens the last member's copy when the page loads with no network (SYNC-064)"
  # Test: packages/app-client/__tests__/shell/shell.spec.ts › "loads the app's pages with no network after one online visit, with the copy's rows (SYNC-064)"
  # Coverage: partial. No test covers a page on a member's computer.
  # Note: An app may keep its copy on its own address or on the cloud's shared address. Both work offline, and users-and-access.md states what an own address adds (ACCESS-235 to ACCESS-239).
  Given a member opened an offline-ready app online once in a browser
  When the member opens the app in the same browser with no network connection
  Then the app's pages load
  And the app shows the rows and records the member had at the last sync
```

```gherkin
@cloud
Scenario: [SYNC-065] A member's edits in an offline-ready app made with no network reach the member's other devices after the network returns
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the common-record routes from the copy > reads a common record offline, labels it, and ships the label to the cloud"
  # Coverage: partial. No test reads the change on a computer.
  Given a member uses an offline-ready app in a browser and on a computer
  And the browser has no network connection
  When the member adds and changes rows and labels a record in the app in the browser
  And the browser reconnects
  Then the app on the computer shows the rows and the label after the computer's next sync
```

```gherkin
@cloud
Scenario: [SYNC-066] A member's offline edits survive closing the browser before the network returns
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > keeps offline changes across a close, and sends them at the next open with the network back (SYNC-066)"
  # Coverage: partial. A new client in the same page stands in for a browser that closed and opened again, and the test reads the change back from the cloud rather than on another device.
  Given a member changed rows in an offline-ready app with no network
  And the member closed the browser before the network returned
  When the member opens the app again in the same browser with the network back
  Then the changes reach the member's other devices after their next sync
```

```gherkin
@cloud
Scenario: [SYNC-067] A member's row changed offline in a browser and on a computer settles on the later change everywhere
  # Intent: confirmed
  # Test: packages/app-client/__tests__/integration/browser-node-sync.test.ts › "two browser nodes of one member > write offline, sync, and converge on one merged result"
  # Coverage: partial. No test runs a computer beside the browser; the integration test runs two browser nodes in Node against the testkit's fake cloud.
  # Note: A browser's change carries the time the member made it, not the time it reached the cloud. SYNC-015 states the same rule between two computers.
  Given a member uses an offline-ready app in a browser and on a computer, whose clocks agree
  And the browser has no network connection
  When the member sets a row's title to "Draft" in the browser, and a minute later to "Final" on the computer
  And the browser reconnects
  Then the app reads "Final" in the browser, on the computer, and in the cloud after the next sync
```

```gherkin
@cloud
Scenario: [SYNC-576] An app keeps a field edited offline in a browser and another field edited on a computer
  # Intent: confirmed
  # Test: packages/app-client/__tests__/integration/browser-node-sync.test.ts › "two browser nodes of one member > keep the changes that each made to another field of one row (SYNC-576)"
  # Coverage: partial. No test runs a computer beside the browser; the integration test runs two browser nodes in Node against the testkit's fake cloud.
  Given a member uses an offline-ready app in a browser and on a computer, and both hold the same todo
  And the browser has no network
  When the member changes the todo's title in the browser, and marks the todo as done on the computer
  Then after the browser reconnects and both sync, both show the todo as done under its new title
```

```gherkin
@cloud
Scenario: [SYNC-582] A member's change after a page reload reaches the member's other devices when one computer's clock runs a day ahead
  # Intent: confirmed
  # Test: packages/app-client/__tests__/integration/browser-node-sync.test.ts › "two browser nodes of one member > sends a change made after a reload when another computer's clock runs a day ahead (SYNC-582)"
  # Coverage: partial. No test runs a computer beside the browser; the integration test runs two browser nodes in Node against the testkit's fake cloud, and a second node on the same copy stands in for the reloaded page.
  Given a member uses an offline-ready app in a browser and on a computer whose clock runs a day ahead
  And the browser and the computer changed different fields of one row, and both synced
  When the member reloads the page in the browser, and adds a row and changes the first one again
  Then the app shows both changes in the browser, and on the computer after both sync
```

```gherkin
@cloud
Scenario Outline: [SYNC-068] A member sees a change from another device in an open offline-ready app within about a minute without change notices, without a reload
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the common-record routes from the copy > shows a record another device added within a round, with no call from the app (SYNC-068)"
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > has a visible follower tell the leader so every round, so a hidden leader keeps syncing (SYNC-068)"
  # Test: packages/app-client/__tests__/browser/notices.browser.test.ts › "an offline copy without change notices (SYNC-068) > keeps its rounds when a cloud that offers none answers 404 on the ticket route, and asks again only later"
  # Test: packages/app-client/__tests__/browser/notices.browser.test.ts › "an offline copy without change notices (SYNC-068) > keeps its rounds when a cloud from before notices answers 403 on the ticket route, and asks again only later"
  # Coverage: partial. The tests shorten the minute between rounds to half a second, and a common record that the fake cloud receives stands in for a row changed on a computer. No test runs an app client from before change notices; the tests against a cloud that offers none stand in for it.
  # Note: An open copy syncs when it opens, when the network returns, two seconds after a local change, and every minute while a tab of the app is visible and the copy gets no change notices. SYNC-426 and SYNC-427 state when a copy with change notices keeps the minute's sync. A copy with no visible tab pauses. SYNC-409 states how soon a change arrives with change notices.
  Given a member has an offline-ready app open in a visible browser tab
  And <situation>
  When the member changes a row of the app on a computer
  Then the open tab shows the change without a reload, within about a minute of the computer's next sync

  Examples:
    | situation                                                   |
    | the cloud runs a version from before change notices         |
    | the app runs an app client from before change notices       |
```

```gherkin
@cloud
Scenario: [SYNC-069] A member edits in two tabs of an offline-ready app with no network and sees both edits in each tab
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > relays a second tab's calls through the leader, and hands the copy over when the leader closes"
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > answers a tab opened with no network from the open copy (SYNC-069)"
  # Coverage: partial. The test runs both tabs as two clients in one page.
  Given a member has an offline-ready app open in two tabs of one browser
  And the browser has no network connection
  When the member changes one row in the first tab and another row in the second tab
  Then each tab shows both changes
  And both changes reach the member's other devices after the network returns
```

```gherkin
@cloud
Scenario: [SYNC-070] A member keeps working in the remaining tab after closing the tab that opened an offline-ready app first
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > relays a second tab's calls through the leader, and hands the copy over when the leader closes"
  # Coverage: partial. The test runs both tabs as two clients in one page.
  Given a member has an offline-ready app open in two tabs of one browser
  When the member closes the tab that opened first
  And the member changes a row in the remaining tab
  Then the remaining tab shows the change
  And the change reaches the member's other devices after the next sync
```

```gherkin
@cloud
Scenario: [SYNC-071] A member whose browser cleared an offline-ready app's copy gets the data back on the next online visit
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > gets the rows back from the cloud after the browser clears the copy (SYNC-071)"
  # Coverage: partial. The test deletes the copy's file system directory and IndexedDB database itself, in place of the browser's own eviction, and checks rows, not common records.
  # Note: A browser may delete an app's stored data to free space, or after a long time without a visit. A change that never reached the cloud before such a deletion is lost, so the app shows how many changes still wait (APP-DEV-136), and the platform asks the browser to keep the copy.
  Given every change the member made in an offline-ready app reached the cloud
  And the browser then deleted the app's stored data
  When the member opens the app online
  Then the app shows all of the member's rows and records after the first sync
```

```gherkin
@cloud
Scenario: [SYNC-072] A member in a private window uses an offline-ready app online as usual
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > keeps no copy and sends every call to the data proxy when the browser refuses the file system (APP-DEV-134, SYNC-072)"
  # Test: packages/app-client/__tests__/shell/shell.spec.ts › "registers no worker in a window that refuses storage, so the app does not load with no network (SYNC-072)"
  # Coverage: partial. The first test refuses `navigator.storage.getDirectory()` in the copy's worker, and the second refuses it on the page; no test refuses both, as Firefox's private windows do.
  Given a member's browser refuses offline storage, as some private windows do
  When the member opens an offline-ready app online
  Then the app shows the member's rows and records and saves the member's changes
  And the app does not open in that window once the network drops
```

Behaviors owned elsewhere:

- What an offline-ready app receives, and its offline storage states: APP-DEV-132 to APP-DEV-138 in [app-development.md](app-development.md).
- A member's sign-out deleting the browser's copy, and a disabled member's copy no longer syncing: ACCESS-243 and ACCESS-244 in [users-and-access.md](users-and-access.md).
- A member's ended session and a return after two months: ACCESS-240 and ACCESS-245 in [users-and-access.md](users-and-access.md).
- Offline edits kept across a change of the app's address: APP-LIFE-293 in [app-lifecycle.md](app-lifecycle.md).

## When sync is interrupted

```gherkin
@local @cloud
Scenario: [SYNC-026] A member's changes made while the computer was offline reach the member's other computer after the network returns
  # Intent: confirmed
  Given a member's computer lost its network connection
  And the member added documents with an app on the computer while it was offline
  When the member reconnects the computer to the network
  Then Drive on the member's other computer lists the documents after the next sync
```

```gherkin
@local @cloud
Scenario: [SYNC-027] A member's computer resumes syncing within five minutes after the cloud comes back, without a restart
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/push-notices.test.ts › "a computer whose notice connection holds on fifteen-minute tickets > backs off on its timer while one channel's exchanges fail, and waits for notices again once one succeeds (SYNC-027)"
  # Test: apps/local-data-server/__tests__/integration/push-notices.test.ts › "a computer whose notice connection holds on fifteen-minute tickets > waits for notices again once "Sync now" succeeds after a failed one"
  # Test: apps/local-data-server/__tests__/integration/push-notices.test.ts › "a computer whose notice connection holds on fifteen-minute tickets > retries an exchange that failed while "Sync now" waited for uploads"
  # Note: While sync fails, the computer retries with a delay that doubles up to five minutes, and the first success returns it to the usual 30-second rhythm.
  Given a member's computer kept running through an hour in which the cloud did not answer
  And the cloud now answers again
  When the member adds a document on another device
  Then the document reaches the computer within about five minutes
  And nobody restarted the computer's data server
```

```gherkin
@local @cloud
Scenario: [SYNC-650] A member's changes in an app go on to the cloud after the cloud could not read the app's data for a while
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/push-notices.test.ts › "a computer whose notice connection holds on fifteen-minute tickets > tries again on its timer after the cloud could not read an app's table"
  # Test: apps/local-data-server/__tests__/integration/push-notices.test.ts › "a computer whose notice connection holds on fifteen-minute tickets > tries again on its timer after "Sync now" met an app's table that the cloud could not read"
  # Coverage: partial. The tests read the computer's sync status, not the member's other device.
  # Note: The computer retries with the delays of SYNC-027.
  Given a member's computer uploads many changes of one app
  And the cloud cannot read the app's data for a minute
  When the cloud can read the app's data again
  Then the rest of the changes reaches the cloud within about five minutes
  And nobody restarted the computer's data server
```

```gherkin
@local @cloud
Scenario: [SYNC-028] A member's sync cut off midway loses no change, and the next sync completes it
  # Intent: confirmed
  Given a member labelled 20 photos with an app on a computer
  And the computer's network dropped while the computer was sending the labels
  When the member reconnects the computer to the network
  Then after the next sync, the app on the member's other computer shows all 20 photos labelled
```

```gherkin
@local
Scenario: [SYNC-029] A member whose computer restarts mid-sync gets the rest of the library without downloading the earlier part again
  # Intent: confirmed
  Given a member's new computer is partway through its first sync of a large library
  When the member stops and starts the data server
  Then Drive on the computer goes on to list the whole library
  And the files that arrived before the restart are not downloaded again
```

```gherkin
@local
Scenario: [SYNC-030] A member still receives every other file when one file fails to download, and the file arrives on a later sync
  # Intent: confirmed
  Given a member added ten documents on one computer
  And the first download of one document to the member's second computer failed
  When the member opens the documents in Drive on the second computer
  Then the other nine documents open
  And the tenth document opens after a later sync
```

```gherkin
@local
Scenario: [SYNC-073] A member's new computer gets every document even when its first sync fails once to work out which files to download
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/rows-only-sync.test.ts › "a round whose file scan fails > leaves a new node's files owed"
  Given the cloud holds ten documents that a member added on another computer
  And the member's new computer listed the documents in its first sync, and failed once to work out which files to download
  When the member opens the documents in Drive on the new computer after a later sync, with no network connection
  Then every document opens
```

Behaviors owned elsewhere:

- Signing a computer out and back in: ACCESS-068 and ACCESS-078 in [users-and-access.md](users-and-access.md).
- A member removed from the data group and added back: ACCESS-008 and ACCESS-009 in [users-and-access.md](users-and-access.md).
- A computer failing once to decide about one file's bytes: RESIDENCY-013 in [residency-and-stand-ins.md](residency-and-stand-ins.md).

```gherkin
@local @cloud
Scenario: [SYNC-721] A member's labels of many steps reach the phone although the cloud stopped while it took them in
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/whole-change.test.ts › "a page of changes that hold labels only > [SYNC-721] reaches every device after a stop ahead of any transaction"
  Given a member labels a photo in three steps, adds another photo and labels the first photo in two more steps on the laptop
  And the cloud stops after it began to take these changes in
  When the laptop syncs again, and then the member's phone syncs
  Then the phone shows both photos and all five labels
```

```gherkin
@local @cloud @mobile
Scenario: [SYNC-726] A member's phone never shows a new photo without its size while a laptop's photos arrive in the cloud
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/whole-change.test.ts › "a page of photos with their metadata > [SYNC-726] reaches every device whole, whatever comes ahead of any transaction"
  Given a member adds three labelled photos on the laptop, deletes an old photo and adds three more
  And the laptop sends these changes to the cloud
  When the member's phone syncs while the cloud takes the changes in, or the cloud stops in between
  Then the phone shows each new photo that it lists with its size
  And after the next sync of the laptop and the phone, the phone shows all six photos with their labels
```

```gherkin
@local @cloud
Scenario: [SYNC-671] A member's labels reach the other computer although the cloud stopped while it took them in
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/whole-change.test.ts › "a change that a device pushes > [SYNC-671] keeps every label of one step when the cloud stops while it stores them"
  Given a member adds three labels to a photo in one step on the laptop
  And the cloud stops after it began to take the labels in
  When the laptop syncs again, and then the member's desktop syncs
  Then the desktop shows all three labels on the photo
```

```gherkin
@cloud
Scenario: [SYNC-675] A member restores a photo with its labels after the first try stopped in the middle
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/whole-change-routes.test.ts › "a change that a member makes in the cloud > [SYNC-675] restores a photo with its labels after the first try stopped"
  Given a member deleted a photo with two labels
  And the cloud stops in the middle of the member's request to restore the photo
  When the member restores the photo again if it is still deleted
  Then every device of the member shows the photo with both labels after its next sync
```

```gherkin
@cloud
Scenario: [SYNC-678] A member's photo that two devices deleted at the same moment comes back with its labels
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/whole-change-routes.test.ts › "two requests that delete or restore one photo at the same moment > [SYNC-678] keep the labels with a photo that both delete"
  Given a photo with two labels
  And the member deletes the photo in the cloud from two devices at the same moment
  When the member restores the photo
  Then every device of the member shows the photo with both labels after its next sync
```

```gherkin
@cloud
Scenario: [SYNC-679] A member's photo comes back with a label that an app added while the member deleted the photo
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/whole-change-routes.test.ts › "a label that arrives while the cloud deletes its photo > [SYNC-679] is the same everywhere, and comes back with the photo: from another request"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/whole-change-routes.test.ts › "a label that arrives while the cloud deletes its photo > [SYNC-679] is the same everywhere, and comes back with the photo: from a phone"
  Given a photo with two labels
  And an app adds a third label at the moment when the member deletes the photo in the cloud
  When the member restores the photo
  Then every device of the member shows the photo with all three labels after its next sync
```

```gherkin
@cloud
Scenario: [SYNC-715] A member's photo stands at the capture time that an app adds after the app's first try stopped in the middle
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/whole-change-routes.test.ts › "a change that a member makes in the cloud > [SYNC-715] gives a photo its capture time everywhere after the first try stopped"
  Given a member's photo has no capture time
  And the cloud stops in the middle of an app's request to add the capture time 3 May 2019
  When the app sends the request again
  Then every device of the member shows the photo at 3 May 2019 after its next sync
```

## Getting the library back

[local-data-server.md](local-data-server.md) owns the Clear local data dialog and what the clear removes from the computer (LDS-091 to LDS-094, LDS-098). The clear keeps the computer's sign-in, and the library binds to the same member again (ACCESS-077, ACCESS-078 in [users-and-access.md](users-and-access.md)).

```gherkin
@local @cloud
Scenario: [SYNC-031] A member who clears local data on a signed-in computer gets the library back from the cloud after starting the data server
  # Intent: confirmed
  # Note: Which bytes come back with the records follows the computer's ceilings, as residency-and-stand-ins.md states. Photo originals, for example, stay in the cloud until opened.
  Given a member's signed-in computer synced the member's photos and documents to the cloud
  And the member cleared local data on the computer
  When the member starts the data server again
  Then Drive on the computer lists every photo and document again after the sync finishes
  And the member did not have to sign in again
```

```gherkin
@local @cloud @mobile
Scenario: [SYNC-032] A member keeps every photo in the cloud and on the phone after a local operator clears one computer
  # Intent: confirmed
  Given a member's computer and phone both show the member's photos
  And a local operator cleared local data on the computer and started the data server again
  When the member opens Photos on the phone after its next sync, and Drive in the cloud
  Then Photos on the phone still shows every photo
  And Drive in the cloud still lists every photo
```

```gherkin
@local
Scenario: [SYNC-033] A local operator who clears local data with changes not yet in the cloud is warned first
  # Intent: confirmed
  # Note: A local operator who confirms anyway loses the document on every device.
  Given the local operator's computer is offline
  And a member added a document with an app on the computer while it was offline
  When the local operator chooses "Clear local data"
  Then the confirmation says that 1 change has not reached the cloud and that clearing loses it
  And the local operator can cancel and keep the document
```

```gherkin
@local
Scenario: [SYNC-1007] A local operator who clears local data is warned about shared changes that are not in the cloud
  # Intent: confirmed
  # Note: SYNC-033 states the warning for the member's own data. Entries that reached the cloud come back with the next sync after the app's reinstall.
  Given the local operator's computer has no connection
  And a member changed two shared entries of an app on it
  When the local operator chooses "Clear local data"
  Then the confirmation counts the 2 changes among those that have not reached the cloud and says that clearing loses them
  And the local operator can cancel and keep them
```

```gherkin
@local @cloud
Scenario: [SYNC-034] A member finds an app's data again once the app is reinstalled after a clear
  # Intent: confirmed
  Given a member used the example app on a computer, and the app is installed in the cloud
  And the local operator cleared local data on the computer, which also removed the app there
  And the local operator then installed the example app on the computer again
  When the member opens the example app on the computer after the next sync
  Then the example app shows the member's notes
```

```gherkin
@local
Scenario: [SYNC-035] A member sees each photo once after a local operator watches the same folder again following a clear
  # Intent: confirmed
  Given a member's computer watched a photo folder whose photos synced to the cloud
  And a local operator cleared local data on the computer, started the data server again, and added the same folder as a watched folder again
  When the member opens Drive on the computer and on the member's other devices
  Then Drive on the computer lists each photo in the folder once
  And Drive on the member's other devices lists each photo once
```

```gherkin
@local @cloud
Scenario: [SYNC-036] A member's changes made after a clear reach the member's other devices
  # Intent: confirmed
  Given the local operator cleared local data on a signed-in computer and started the data server again
  When the member adds a document with an app on the computer
  Then Drive on the member's other computer lists the document after the next sync
```

```gherkin
@local @cloud
Scenario: [SYNC-037] A member's cloud library refills from the computer after a cloud operator deleted it and added the member back
  # Intent: confirmed
  # Note: The producing path is the cloud operator's `packages/admin-installer/scripts/clear-user-cloud-data.ts`, which users-and-access.md owns.
  Given a cloud operator took a member out of the data group and deleted the member's cloud data with the clear-user-cloud-data script
  And the cloud operator then added the member back to the data group
  And the member's computer, which still holds the library, stayed signed in and running
  When the member opens Photos in the cloud after the computer's next sync
  Then Photos shows the member's photos again, with their files
```

## Different versions on different devices

[app-lifecycle.md](app-lifecycle.md) owns the update dialog's warning, "Running different app versions might affect syncing behavior." (APP-LIFE-071, APP-LIFE-080), and the refusals of an app that needs a newer protocol (APP-LIFE-005, APP-LIFE-038, APP-LIFE-115, APP-LIFE-184). This section states what the skew does to sync.

```gherkin
@local @cloud
Scenario: [SYNC-038] A local operator who updates a computer before the cloud sees the computer receive changes but send none until the cloud is redeployed
  # Intent: confirmed
  # Note: The producing path is a local operator running a newer build on a computer than the cloud runs. The computer asks once per cloud and keeps the answer, so it sends again after the redeploy.
  Given the local operator updated a member's computer to a Starkeep build whose sync sends rows ahead of their files
  And the cloud still runs an older build that does not say which files it holds
  When the local operator starts the computer's data server
  Then the local operator finds in the computer's data server log the line "[sync] peer does not report a bytes watermark; pushing nothing until it does. Deploy the current cloud data server."
  And documents added on the member's other devices still reach the computer
  And documents added on the computer stay off the cloud until the cloud operator redeploys the cloud
```

```gherkin
@local @cloud
Scenario: [SYNC-574] A member's computer from before Starkeep recorded each field's change keeps syncing with an updated cloud
  # Intent: confirmed
  # Test: packages/app-client/__tests__/integration/field-merge-versions.test.ts › "a computer from before the change times keeps syncing with an updated cloud (SYNC-574)"
  # Coverage: partial. A stub that keeps only a row's columns plays the older computer; no test runs an older build.
  # Note: While the older computer takes part, the later change to a row can still replace the whole row. In rare cases, the member loses a change that would survive if every device ran the older version. The older computer's row can undo an earlier change to a field that the member never touched there. A change that waits on the older computer can lose to a row that the cloud merged in the meantime, although the member made the waiting change later.
  Given a member's desktop and cloud run a version that records when each field of an app's row changed
  And the member's laptop runs an older version
  When an app on the laptop changes a row, and the member adds a photo on the laptop
  Then after both computers sync, the app reads the change on the desktop
  And the photo is in the library on the desktop and in the cloud
```

```gherkin
@local @cloud
Scenario: [SYNC-575] A member's updated computer keeps syncing an app's rows with a cloud from before Starkeep recorded each field's change
  # Intent: confirmed
  # Test: packages/app-client/__tests__/integration/field-merge-versions.test.ts › "two updated computers keep syncing through a cloud from before the change times (SYNC-575)"
  # Coverage: partial. A stub that keeps only a row's columns plays the older cloud; no test runs an older build.
  # Note: Until the cloud's update, the later change to a row replaces the whole row.
  Given a member's two computers run a version that records when each field of an app's row changed
  And the cloud runs an older version
  When an app on the first computer changes a row, and both computers sync
  Then the app reads the change on the second computer and in the cloud
```

```gherkin
@local @cloud
Scenario: [SYNC-040] An app's changes on a computer that runs a newer version wait for the cloud's update, while other devices' changes still arrive
  # Intent: unclear
  # Note: The producing path is the update dialog with "Update Example App in the cloud" unchecked (APP-LIFE-080). Rows the app wrote on the computer before the first row of the new table still reach the cloud.
  Given a member's computer runs a newer version of the example app than the cloud, and the new version adds a table
  When the member uses the new version's feature that fills the new table, and then edits a note on the computer
  Then the new rows and the note edit stay off the cloud and the member's other computers
  And the member finds in the data server's log the line "[sync] peer halted 1 author(s) this round:" followed by this computer's id
  And notes edited on the member's other computers still reach this computer
```

```gherkin
@local @cloud
Scenario: [SYNC-041] An app's changes held back by an older cloud reach the cloud once the cloud operator updates the cloud's app, without a restart
  # Intent: confirmed
  Given a member's computer holds example app changes that the cloud's older version of the app could not store
  And the cloud operator then updates the example app in the cloud
  When the member opens the example app's cloud surface a minute later
  Then the app shows every change made on the computer
  And nobody restarted the computer's data server
```

```gherkin
@local @cloud
Scenario: [SYNC-042] An app on a computer that runs an older version still receives the app's other rows from the cloud
  # Intent: confirmed
  # Note: The rows of the table the older computer does not know arrive once the computer runs the newer version.
  Given the cloud runs a newer version of the example app that adds a table, and a member's computer runs the older version
  When the member edits notes and fills the new table on another device
  Then the example app on the older computer shows the edited notes after the next sync
```

```gherkin
@local @cloud
Scenario: [SYNC-745] A member whose computer has an older version of an app gets the changes that need the newer version after the update
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/app-later-fields-histories.test.ts › "two computers and the cloud > [SYNC-745] shows a task with a due date on the older computer after its update, and every other task at once"
  Given the cloud and Sam's computer have the version of the todo app with due dates
  And Kim's computer has the version without due dates
  When Sam adds the task "Buy milk" without a due date and the task "Call Alex" with a due date
  And both computers sync
  Then Kim's computer shows "Buy milk" and does not show "Call Alex"
  When Kim's computer gets the version with due dates and syncs
  Then Kim's computer shows "Call Alex" with its due date
```

```gherkin
@local @cloud
Scenario: [SYNC-746] A member's due date stays when another member's older app version changes the same task later
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/app-later-fields-histories.test.ts › "two computers and the cloud > [SYNC-746] keeps a due date when an older computer changes the same task later"
  # Test: packages/storage-aurora-dsql/__tests__/integration/app-later-fields-histories.test.ts › "[SYNC-746] every place ends with the latest write of each field: $order, steps back: $stepsBack, a new computer: $newComputer, an older platform in: $older, a new cloud: $newCloud"
  # Test: packages/storage-aurora-dsql/__tests__/integration/app-later-fields.test.ts › "a table with a later field > [SYNC-746] keeps a due date against a later row of an older version"
  Given Kim's computer and the cloud have the version of the todo app with due dates, and Sam's computer has the version without
  And both computers show the task "Buy milk"
  When Kim sets its due date to Friday
  And Sam saves the task as "Buy oat milk" a minute later, before the computers sync
  And Sam's computer gets the version with due dates
  And both computers sync
  Then every computer shows "Buy oat milk", due on Friday
```

```gherkin
@local @cloud
Scenario: [SYNC-747] A member's changes from a newer app version reach the cloud after the cloud's update
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/app-later-fields-histories.test.ts › "two computers and the cloud > [SYNC-747] brings a newer computer's task to the cloud after the cloud's update"
  # Test: packages/storage-aurora-dsql/__tests__/integration/app-later-fields.test.ts › "a cloud whose app is older than a row > [SYNC-747] refuses a value for the missing field %s, and takes the row after the update"
  Given Sam's computer has the version of the todo app with due dates, and the cloud has the version without
  And Sam added the task "Call Alex" with a due date, and the cloud did not take it
  When the cloud gets the version with due dates
  And Sam's computer syncs
  Then the cloud holds "Call Alex" with its due date
```

```gherkin
@local @cloud
Scenario: [SYNC-758] A member whose computer has an older version of an app sees a deleted task go after the update
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/app-later-fields-histories.test.ts › "two computers and the cloud > [SYNC-758] keeps a deleted task with a due date on the older computer until its update"
  # Note: SYNC-745 states the same wait for a changed task. A deleted task without a due date goes at once.
  Given the cloud and Sam's computer have the version of the todo app with due dates
  And Kim's computer has the version without due dates and shows "Buy milk" and "Call Alex"
  When Sam gives "Call Alex" a due date and then deletes both tasks
  And both computers sync
  Then Kim's computer shows "Call Alex" and does not show "Buy milk"
  When Kim's computer gets the version with due dates and syncs
  Then Kim's computer shows neither task
```

```gherkin
@cloud @mobile
Scenario Outline: [SYNC-748] A member keeps tasks and waiting changes on a device when the app gains a field
  # Intent: confirmed
  # Test: packages/app-client/__tests__/integration/browser-node-sync.test.ts › "two browser nodes of one member > [SYNC-748] keep their rows and a waiting change when the app's new version adds a field offline"
  # Coverage: partial. The test covers the browser's copy. The phone app adds the field with the same function, and no test opens it.
  Given Alex uses the todo app in <place>, which holds tasks and one change that has not reached the cloud
  When Alex opens the version with due dates there without a connection
  Then every task is there, with an empty due date
  And Alex can set a due date
  When the connection returns
  Then the cloud holds the waiting change and the due date

  Examples:
    | place                       |
    | a browser with offline copy |
    | the phone app               |
```

```gherkin
@cloud
Scenario: [SYNC-749] A member who opens the new version of an app beside a tab with the old version can use a new field
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/versions.test.ts › "two versions of an app in one browser > [SYNC-749] saves a new field in the second tab while the first tab runs the older version"
  Given Alex has the todo app open in a browser tab, in the version without due dates
  When Alex opens the version with due dates in a second tab
  And Alex sets a due date in the second tab
  Then the due date is saved
  And the first tab still shows and saves tasks
```

```gherkin
@local @cloud
Scenario Outline: [SYNC-1005] A member's app on a computer waits for its shared entries while the cloud is on an earlier version
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-data-routes.test.ts › "the copy on a signed-in computer > with versions of the app that differ > waits for the entries while the cloud has an earlier version %s (SYNC-1005)"
  # Note: Personal rows and files sync meanwhile, as they do today.
  Given a member's computer has the version of an app that offers shared entries on computers
  And the cloud has <earlier version>
  When the member opens the app on the computer
  Then the app says that the shared entries are not loaded yet, and offers no way to add one
  And the member's personal rows in the app sync as before
  When the cloud operator updates the cloud
  Then the app shows the shared entries within fifteen minutes, without a restart

  Examples:
    | earlier version                                                    |
    | an earlier version of the app, without shared entries on computers |
    | an earlier version of Starkeep                                     |
```

```gherkin
@local @cloud
Scenario: [SYNC-1006] A member whose computer has an older version of an app gets the newer fields of the shared entries after the update
  # Intent: unclear
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-data-routes.test.ts › "the copy on a signed-in computer > with versions of the app that differ > shows a newer entry without the newer field until the computer's update (SYNC-1006)"
  # Note: SYNC-745 to SYNC-748 state the rule for an app's personal rows.
  Given the cloud has the version of a todo app with due dates, and a member's computer has the version without
  And the member renamed the shared todo "Buy milk" on the computer without a connection
  And another member added the shared todo "Call Alex" with a due date in the cloud
  When the member's computer syncs
  Then the computer shows the new name of the first todo, and shows "Call Alex" without the due date
  And no value that another member stored gets lost
  When the member's computer gets the version with due dates and syncs
  Then the computer shows "Call Alex" with its due date
```

```gherkin
@cloud @local
Scenario: [SYNC-1200] A member's shared entry from a newer app version reaches the others after the cloud's update
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-data-routes.test.ts › "the copy on a signed-in computer > with versions of the app that differ > sends a newer field after the cloud's update, and holds back no other change (SYNC-1200)"
  # Note: SYNC-747 states the same for the member's own rows.
  Given a member's computer has the version of a todo app with due dates, and the cloud has the version without
  And the member added the shared todo "Call Alex" with a due date, and afterwards renamed the shared todo "Buy milk"
  When the computer syncs
  Then the other members see the new name of "Buy milk"
  And the app on the computer still shows "Call Alex" with its due date, and lists no refused change
  When a cloud operator updates the app in the cloud
  Then the other members see "Call Alex" with its due date after the computer's next sync
```

```gherkin
@local @cloud
Scenario: [SYNC-043] An app developer reads the platform's protocol version from either data server
  # Intent: confirmed
  # Note: The version changes with the platform. A minor bump adds something an app can depend on, and a major bump breaks apps written for an earlier major version.
  Given an app developer's app talks to a member's local data server and to the cloud data server
  When the app asks each data server for its health
  Then the app receives status "ok" and the protocol version "1.1.0" from each
```

```gherkin
@cloud
Scenario: [SYNC-044] A cloud operator's upgrade of an older deployment leaves devices syncing without sending their libraries again
  # Intent: confirmed
  # Note: The deploy fills the cloud's per-device record from the rows it already holds, once per synced table.
  Given a deployment from before the cloud kept a per-device record of what it holds, with members' libraries already synced
  When the cloud operator redeploys the cloud with the current build
  Then members' devices go on syncing their new changes
  And the cloud's sync log shows no device sending its whole library again
```

### The sync version

Every device and the cloud agree on one sync version, a whole number that changes only when an upgrade changes what devices and the cloud exchange. A device checks the cloud's version before it syncs, and the cloud refuses a device whose version differs. A refused device keeps every change it holds and syncs again, without a restart, once both sides run the same version. [data-upgrades.md](data-upgrades.md) owns the upgrades of each device's stored data.

```gherkin
@local @cloud
Scenario: [SYNC-075] A local operator whose computer runs a newer sync version than the cloud sees "Update required" on the Data Server card, naming the cloud
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/sync-version.test.ts › "the sync version gate (F9) > holds rounds while the cloud runs an older version, and names the cloud (SYNC-075)"
  # Test: apps/admin-web/__tests__/data-server-card.test.ts › "the Data Server card > names the cloud when the computer runs the newer sync version (SYNC-075)"
  # Test: packages/sync-engine/__tests__/sync-version.test.ts › "the sync version gate (F9) > holds every caller until the first answer, with one question to the cloud (SYNC-075)"
  # Test: apps/local-data-server/__tests__/integration/supervisor-lifecycle.test.ts › "a cloud that has never answered its health check > gets no round, and the failed check shows as the sync error until the cloud answers"
  # Test: apps/local-data-server/__tests__/integration/sync-version.test.ts › "a cloud from before sync versions > gets nothing from a newer computer, not even at its start, until the cloud updates (SYNC-075, SYNC-076)"
  # Coverage: partial. The tests run a computer against a cloud from before sync versions, and derive the card's sentence; the page's rendering waits for the owner's visual review.
  Given the cloud runs sync version 1
  And the local operator updated a member's computer to a build with sync version 2
  When the local operator starts the computer's data server
  Then the Data Server card shows "Update required" and says "The cloud needs an update."
  And the member's apps on the computer still open, add and change documents
  And documents added on the computer stay off the cloud
```

```gherkin
@local @cloud
Scenario: [SYNC-076] A member's changes made on a computer while sync waited for the cloud reach the member's other devices after the cloud updates
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/sync-version.test.ts › "a cloud on a newer sync version > holds the computer's changes, names this computer, and resumes once the versions match (SYNC-077, SYNC-076)"
  # Test: packages/sync-engine/__tests__/sync-version.test.ts › "the sync version gate (F9) > asks the cloud once a minute while closed, and opens without a restart once the versions match (SYNC-076)"
  # Test: apps/local-data-server/__tests__/integration/sync-version.test.ts › "a cloud from before sync versions > gets nothing from a newer computer, not even at its start, until the cloud updates (SYNC-075, SYNC-076)"
  # Test: apps/local-data-server/__tests__/integration/push-notices.test.ts › "a computer whose notice connection holds on fifteen-minute tickets > resumes on its timer once an older cloud updates, without a notice (SYNC-076)"
  # Test: apps/local-data-server/__tests__/integration/push-notices.test.ts › "a computer whose notice connection holds on fifteen-minute tickets > resumes on its timer once the cloud updates, after "Sync now" found it older (SYNC-076)"
  # Coverage: partial. The tests show the computer's change reach the cloud without a restart; the member's other devices wait for tier 3.
  Given a member's computer stopped syncing because the cloud runs an older sync version
  And the member added documents on the computer since
  When the cloud operator updates the cloud to the computer's sync version
  Then the documents appear on the member's other devices after their next sync
  And nobody restarted the computer's data server
```

```gherkin
@local @cloud
Scenario: [SYNC-077] A local operator whose computer runs an older sync version than the cloud sees "Update required" on the Data Server card, naming this computer
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/sync-version.test.ts › "a cloud on a newer sync version > holds the computer's changes, names this computer, and resumes once the versions match (SYNC-077, SYNC-076)"
  # Test: apps/admin-web/__tests__/data-server-card.test.ts › "the Data Server card > names this computer when the cloud runs the newer sync version (SYNC-077)"
  # Coverage: partial. The tests read /sync/status, health and the cloud's records, and derive the card's sentence; the page's rendering waits for the owner's visual review.
  Given the cloud runs sync version 2
  And a member's computer runs a build with sync version 1
  When the computer next syncs
  Then the Data Server card shows "Update required" and says "This computer needs an update. Run `starkeep update --platform`."
  And documents added on the computer stay on the computer, and reach the cloud after the local operator updates the computer
```

```gherkin
@mobile @cloud
Scenario: [SYNC-078] A member whose phone runs a newer sync version than the cloud sees "Update required" in Photos, naming the cloud
  # Intent: confirmed
  # Out of scope: 2026-12-09. The test lands with PR A-apps in starkeep-apps, after core's release 1, because committed app code uses published core.
  Given the cloud runs sync version 1
  And the member updated Photos on the phone to a version with sync version 2
  When the member opens Photos
  Then Photos shows a banner "Update required" that says "The cloud needs an update."
  And Photos still shows every photo on the phone and takes new ones
```

```gherkin
@mobile @cloud
Scenario: [SYNC-079] A member whose phone runs an older sync version than the cloud sees "Update required" in Photos, naming Photos
  # Intent: confirmed
  # Out of scope: 2026-12-09. The test lands with PR A-apps in starkeep-apps, after core's release 1, because committed app code uses published core.
  Given the cloud runs sync version 2
  And the member's phone runs a version of Photos with sync version 1
  When the member opens Photos
  Then Photos shows a banner "Update required" that says "Update Photos."
  And Photos still shows every photo on the phone
```

```gherkin
@mobile @local @cloud
Scenario: [SYNC-080] A member's photos taken while the phone waited for an update reach the member's computer once the versions match
  # Intent: confirmed
  # Out of scope: 2026-12-09. The test lands with PR A-apps in starkeep-apps, after core's release 1, because committed app code uses published core.
  Given Photos on the member's phone shows "Update required"
  And the member took photos with Photos since
  When the side the banner named updates
  Then the banner goes away
  And Photos on the member's computer shows the new photos after the phone and then the computer sync
```

```gherkin
@local @cloud
Scenario: [SYNC-081] An app developer reads the sync version from either data server's health
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-platform-state.test.ts › "health > reports the sync version beside the protocol version (SYNC-081)"
  # Test: apps/local-data-server/__tests__/integration/data-upgrades.test.ts › "a first start > creates the store at the newest upgrade and reports the sync version (MIGRATE-002, SYNC-081)"
  # Coverage: partial. The tests read both data servers' health; an app's own request waits for tier 3.
  # Note: The sync version differs from the protocol version an app depends on (SYNC-043). Apps never send the sync version; the platform's sync clients do.
  Given an app developer's app talks to a member's local data server and to the cloud data server
  When the app asks each data server for its health
  Then the app receives "syncProtocolVersion" 2 from each, beside the protocol version "1.5.0"
```

```gherkin
@cloud
Scenario Outline: [SYNC-082] An app developer whose phone app sends another sync version to the cloud gets 426 and a message naming the side to update
  # Intent: confirmed
  # Review: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-platform-state.test.ts › "the sync version gate" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-platform-state.test.ts › "the sync version gate > answers a device on sync version 1 against a cloud at 2 with 426 and the side to update (SYNC-082)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-platform-state.test.ts › "the sync version gate > answers a device on sync version 3 against a cloud at 2 with 426 and the side to update (SYNC-082)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-platform-state.test.ts › "the sync version gate > refuses an exchange on another version before the signature check or any read"
  # Coverage: partial. The tests show the refusal comes before the signature check and any read or write; the member's library is not read back.
  # Note: A phone app that hosts the phone's library, as Photos does, sends the version in the "Starkeep-Sync-Version" header on sync exchanges and file requests, the only routes the cloud checks. A device at version 1 may leave the header out, because a missing header counts as version 1.
  Given the cloud runs sync version 2
  When the app sends a sync exchange with "Starkeep-Sync-Version: <sent>"
  Then the app receives HTTP 426 with the message "This device uses sync version <sent>, and the cloud uses 2. <update>"
  And the member's cloud library stays unchanged

  Examples:
    | sent | update             |
    | 1    | Update this device. |
    | 3    | Update the cloud.   |
```

```gherkin
@local @cloud
Scenario: [SYNC-083] A member's computer from before sync versions keeps syncing with a cloud that runs sync version 1
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-platform-state.test.ts › "the sync version gate > counts a sync request without the header as version 1 (SYNC-083)"
  # Coverage: partial. The test asks the cloud's gate as a cloud on version 1. This build's cloud runs version 2, so no tier of this build syncs such a computer end to end.
  # Note: Such a computer sends no sync version. The first build with sync versions changes nothing that devices and the cloud exchange.
  Given the cloud operator updated the cloud to the first build with sync versions
  And a member's computer still runs a build from before sync versions
  When the member adds a document on the computer
  Then the document reaches the cloud and the member's other devices
```

```gherkin
@local @cloud
Scenario: [SYNC-084] A member's computer updated to sync version 1 keeps syncing with a cloud from before sync versions
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/sync-version.test.ts › "the sync version gate (F9) > lets rounds run against a cloud from before sync versions (SYNC-084)"
  # Coverage: partial. The test opens the gate of a computer on version 1. This build's computer runs version 2, so no tier of this build syncs with such a cloud.
  # Note: Such a cloud reports no sync version on its health.
  Given the local operator updated a member's computer to the first build with sync versions
  And the cloud still runs a build from before sync versions
  When the member adds a document on the computer
  Then the document reaches the cloud and the member's other devices
  And the Data Server card shows no "Update required"
```

```gherkin
@cloud
Scenario: [SYNC-085] A member whose open offline-ready app meets a cloud with a newer sync version reloads the app, and the offline changes the upgrade carries reach the cloud
  # Intent: confirmed
  # Test: packages/app-client/__tests__/browser/offline.test.ts › "the offline copy > says an update is required while the cloud runs a newer sync version, keeps the changes, and sends them after the reload (SYNC-085)"
  # Coverage: partial. The test reads the copy's status and stands in for the reload with a reopen against a cloud back at the copy's version; the app's "Update required" and "Reload" are each app's own UI, which STA-345 adds to the offline-ready browser apps.
  # Note: The browser's copy upgrades its stored data on the first load of the app's new version, as a phone does. The upgrade never discards changes not yet synced on its own: each upgrade that changes stored data states which of them it carries, and the member learns of any it drops.
  Given a member has an offline-ready app open in a browser, with changes made offline
  And the cloud operator updated the cloud to a newer sync version meanwhile, with an upgrade that carries changes not yet synced
  When the browser reconnects
  Then the app shows "Update required" with a "Reload" button
  And after the member presses "Reload", the member's offline changes reach the cloud
```

```gherkin
@local @mobile @cloud
Scenario: [SYNC-086] A member's computer and phone keep working while the cloud upgrades, and catch up afterwards without a restart
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/sync-version.test.ts › "a cloud that is upgrading > keeps the computer's changes without an update required, and they reach the cloud afterwards (SYNC-086)"
  # Coverage: partial. The phone's half lands with PR A-apps.
  # Note: During the upgrade, the cloud answers every request except its health check with "upgrading". Devices wait and try again, as for any busy cloud. [CLOUD-SETUP-214](cloud-setup.md) states what the cloud operator sees.
  Given the cloud operator's update set the cloud to upgrading for an upgrade that keeps the sync version
  When the member adds a document on the computer and takes a photo with Photos on the phone
  Then the computer and the phone show no "Update required"
  And the document and the photo reach the member's other devices after the upgrade ends
  And nobody restarted the computer's data server or Photos
```

```gherkin
@mobile @cloud
Scenario: [SYNC-087] A member's video uploading while the cloud moves to the common data layout reaches the cloud after the move
  # Intent: confirmed
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > the computer that held release 1's store updates, and its waiting photos reach the cloud (MIGRATE-023, SYNC-087, SYNC-088)"
  # Coverage: partial. A photo whose upload stopped after one part stands in for the video, and a computer plays the phone.
  # Note: The update cancels uploads in progress before it moves stored files. The phone sends the video again once the phone runs the cloud's sync version.
  Given a member's phone was uploading a long video when the cloud operator's update started the move to the common data layout
  When the member updates Photos after the move
  Then Photos on the member's computer shows the video with its original after the next sync
```

```gherkin
@mobile @local @cloud
Scenario: [SYNC-088] A member's photos taken on a phone that updates long after the move to the common data layout reach the member's computer
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/data-upgrades.test.ts › "a device that updates after the cloud moved > sends the photos it took under the old layout, and another computer opens them (SYNC-088)"
  # Coverage: partial. A computer's data server plays the phone, and no test opens Photos on a phone.
  Given the cloud moved to the common data layout
  And the member's phone kept an older Photos for weeks, showing "Update required", while the member took photos
  When the member updates Photos and opens it
  Then Photos on the member's computer shows every photo taken in those weeks after the next sync
```

```gherkin
@mobile @local @cloud
Scenario: [SYNC-089] A member's photo whose upload finished while the cloud moved to the common data layout reaches the member's computer
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/operations/old-layout.test.ts › "clean-up-old-layout > copies what arrived late, deletes the originals, then records the cleanup"
  # Test: packages/admin-installer/__tests__/operations/old-layout.test.ts › "move-objects > as the catch-up copy, speaks only when it copied something"
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > every file has its copy beside the original, with its size, class and tags (CLOUD-SETUP-222, SYNC-089)"
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > the computer that held release 1's store updates, and its waiting photos reach the cloud (MIGRATE-023, SYNC-087, SYNC-088)"
  # Test: e2e-aws/src/common-data-upgrade.test.ts › "the upgrade from release 1 to the common data layout, on a real AWS account > the cleanup deletes the originals, after a copy of a file that arrived since (CLOUD-SETUP-224, SYNC-089)"
  # Coverage: partial. The suite finishes a real upload after the copy, and Drive in the cloud opens the photo; no second computer syncs it.
  # Note: A device may finish an upload it started before the move. The update copies such files once more before the cloud serves again, and the cleanup copies any later one before it deletes the originals.
  Given a member's phone finished uploading a photo's file after the cloud operator's update had copied the stored files
  When the member updates Photos after the move, and the cloud operator later runs the cleanup
  Then Photos on the member's computer shows the photo with its original after the next sync
```

```gherkin
@local @cloud
Scenario Outline: [SYNC-100] A local operator whose computer's sync waits for an update sees the side to update in the doctor
  # Intent: confirmed
  # Test: packages/cli/__tests__/cost-and-doctor.test.ts › "doctor > warns that sync waits for an update, and names the side and the fix (SYNC-100)"
  # Test: packages/cli/__tests__/cost-and-doctor.test.ts › "doctor > reads the side sync waits on from the data server's health"
  # Coverage: partial. A stand-in data server answers the health, so no test syncs, and the test reads the sync line, not the doctor's closing line.
  Given this computer runs a build with sync version <computer>, and the cloud runs sync version <cloud>
  When the computer next syncs, and the local operator runs "starkeep doctor"
  Then the sync line says "warn" and "<detail>", with the fix "<fix>"
  And the output does not say "Everything checks out."

  Examples:
    | computer | cloud | detail                        | fix                                |
    | 1        | 2     | this computer needs an update | starkeep update --platform --local |
    | 2        | 1     | the cloud needs an update     | starkeep update --platform --cloud |
```

```gherkin
@local @cloud
Scenario: [SYNC-101] A local operator whose computer's sync waits for an update sees it in "starkeep status"
  # Intent: confirmed
  # Test: packages/cli/__tests__/status-stale.test.ts › "starkeep status on a computer whose services run older code > says the sync waits for an update of this computer, or of the cloud (SYNC-101)"
  # Coverage: partial. A stand-in data server answers the health and the sign-in, so no test syncs.
  Given the local operator signed this computer in to the cloud
  And this computer runs a build with sync version 1, and the cloud runs sync version 2
  When the computer next syncs, and the local operator runs "starkeep status"
  Then the SYNC line says "waiting for an update of this computer"
```

## Check sync integrity

The local operator opens the Storage page from the Data Server card's menu in admin-web. The "Check sync integrity" section offers a "Check now" button. The check compares the rows on the computer with the rows in the cloud, and the next sync repairs what is missing. The computer starts a sync at once when it finds rows missing here. A computer also runs the check by itself, about once a week for each channel, and Admin does not show the result. An entry below a line names a change that the computer could not store, with the cause and a step. While changes are on their way, the check syncs first and tries up to five times. The check lists one line per sync channel this computer runs: `starkeep-drive` for Drive's channel, which carries every common record and label, and one line per app installed on this computer.

```gherkin
@local @cloud
Scenario: [SYNC-045] A local operator sees each sync channel's row counts here and in the cloud, and "agreed" when they match
  # Intent: confirmed
  Given a local operator's computer and the cloud hold the same 120 common records and labels and the same 40 example app rows
  When the local operator clicks "Check now" in "Check sync integrity"
  Then the section lists "starkeep-drive — 120 rows here, 120 in the cloud — agreed"
  And the section lists "example-app — 40 rows here, 40 in the cloud — agreed"
```

```gherkin
@local @cloud
Scenario: [SYNC-1008] A local operator reads no loss in the sync check because of an app's shared entries
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/shared-entries.test.ts › "an app on a computer > counts no shared entry in the sync check (SYNC-1008)"
  # Note: The check compares the member's own rows. The computer holds shared entries as a copy of the cloud's.
  Given a local operator's computer and the cloud hold the same 40 personal rows of an app
  And all users of the app keep 120 shared entries, and one changed entry still waits on the computer
  When the local operator clicks "Check now" in "Check sync integrity"
  Then the app's line says "40 rows here, 40 in the cloud — agreed"
```

```gherkin
@local @cloud
Scenario: [SYNC-1016] A member's own rows and an app's shared entries reach the computer when both together are too much for one answer of the cloud
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/shared-entries.test.ts › "the sync of an app with a copy > brings shared entries both ways beside 1,000 long personal rows on a new computer (SYNC-1016)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/app-shared-data-routes.test.ts › "the sync of a signed-in computer > holds personal rows and shared entries below one limit, and brings both (SYNC-1016)"
  # Coverage: partial. The first test uses a stand-in for the cloud, which refuses an answer above 6 MB. No test runs against the limits of the real cloud.
  # Note: One answer of the cloud holds at most 3,000,000 bytes of rows and entries. The member's own rows come first, and the shared entries take what they leave. When nothing is left, the shared entries come with a later request.
  Given the cloud holds 1,000 of the member's own rows and 200 shared entries of an app, and one answer cannot hold both
  When the member signs in on a new computer
  Then the app on the computer shows the member's own rows and every shared entry, without a step by the member
```

```gherkin
@local @cloud
Scenario: [SYNC-1019] Shared entries of an app cross in both directions while a member's computer still loads the member's own files of the app
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/shared-entries.test.ts › "the sync of an app with a copy > brings shared entries both ways while the app's own files still load (SYNC-1019)"
  # Coverage: partial. The test uses a stand-in for the cloud with a delay of one second for each request. No test loads files from the real cloud.
  # Note: Each request that sends none of the member's own rows asks for shared entries and sends the member's waiting changes.
  Given a member's computer still loads many of the member's own files of an app
  When another member adds a shared entry, and the member adds one on the computer
  Then the app on the computer shows the other member's entry, and the other member sees the member's entry, before the last file has arrived
```

```gherkin
@local @cloud
Scenario: [SYNC-046] A local operator learns that the cloud is missing records this computer holds
  # Intent: confirmed
  # Review: The step "the cloud lost one of the 120 records" names no cause for the loss. Name the cause, such as the direct database edit by a cloud operator that the note names, or remove the scenario.
  # Note: No product path deletes rows from the cloud's database behind sync's back. The check exists for losses from defects or a cloud operator's direct database edits. What the "1" counts is SYNC-052.
  Given the cloud lost one of the 120 records that a local operator's computer had synced
  And the computer has nothing left to send
  When the local operator clicks "Check now" in "Check sync integrity"
  Then the section lists "starkeep-drive — 120 rows here, 119 in the cloud — 1 missing in the cloud" in red
```

```gherkin
@local @cloud
Scenario: [SYNC-047] A local operator who checked again after the next sync sees the cloud's missing records put back
  # Intent: confirmed
  # Note: The check arms the repair, and the computer's ordinary sync carries it out, files included.
  Given a local operator's check reported "1 missing in the cloud" for Drive's channel
  When the local operator clicks "Check now" again after the computer's next sync
  Then the section lists "starkeep-drive — 120 rows here, 120 in the cloud — agreed"
```

```gherkin
@local @cloud
Scenario: [SYNC-048] A local operator learns that this computer is missing records the cloud holds
  # Intent: confirmed
  # Review: The step "a local operator's computer lost one of the 120 records" names no cause for the loss. Name the cause, or remove the scenario.
  # Test: apps/admin-web/__tests__/stand-ins-section.test.tsx › "the stand-in section > checking sync integrity > with a change that this computer could not store > [SYNC-048] says that the computer fetches a lost change again"
  Given a local operator's computer lost one of the 120 records it had received from the cloud
  And the cloud has nothing left to send the computer
  When the local operator clicks "Check now" in "Check sync integrity"
  Then the section lists "starkeep-drive — 119 rows here, 120 in the cloud — 1 missing here, fetching it again"
  And the line is not red
```

```gherkin
@local @cloud
Scenario: [SYNC-049] A local operator who checked again after the next sync sees this computer's missing records brought back
  # Intent: confirmed
  Given a local operator's check reported "1 missing here, fetching it again" for Drive's channel
  When the local operator clicks "Check now" again after the computer's next sync
  Then the section lists "starkeep-drive — 120 rows here, 120 in the cloud — agreed"
```

```gherkin
@local @cloud
Scenario: [SYNC-074] A local operator whose computer fails once to work out which files a repair must download still gets the repaired document's file
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/rows-only-sync.test.ts › "a round whose file scan fails > leaves a repair's files owed"
  Given a local operator's check reported "1 missing here, fetching it again" for Drive's channel, because the computer lost a document and its file
  And the sync that brought the document's record back failed once to work out which files to download
  When the local operator opens the document in Drive after a later sync, with no network connection
  Then the document opens
```

```gherkin
@local @cloud
Scenario: [SYNC-050] A local operator checking during a first sync sees work still to upload and download, not losses
  # Intent: confirmed
  Given a local operator's computer is partway through syncing in both directions
  When the local operator clicks "Check now" in "Check sync integrity"
  Then Drive's line names the counts "still to upload" and "still to download"
  And the line is not red
  And the line does not say "missing in the cloud" or "missing here"
```

```gherkin
@local @cloud
Scenario: [SYNC-661] A local operator reads no loss for changes that are still on their way
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/settled-check.test.ts › "a change during a check is no loss"
  # Test: packages/sync-engine/__tests__/settled-check.test.ts › "a check that finds no settled moment"
  # Coverage: partial. The tests assert the result that Admin shows, and a test of Admin's section asserts the words.
  Given nothing is missing on a local operator's computer or in the cloud
  And a member edits old photos on the computer and on a phone
  When the local operator clicks "Check now" in "Check sync integrity" during the edits
  Then Drive's line says "agreed" or "changes still moving"
```

```gherkin
@local @cloud
Scenario: [SYNC-708] A local operator reads a loss although the cloud refuses another row at each sync
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/settled-check.test.ts › "rows that stand still"
  # Coverage: partial. The tests assert the result that Admin shows, and a test of Admin's section asserts the words.
  # Note: The refused row counts as missing in the cloud after three tries at least a minute apart. Until then, the line says "1 still to upload". A new row that waits behind the refused row counts as missing at once.
  Given the cloud has refused one row of the example app from a local operator's computer at each sync for an hour
  And the computer lost a row of the example app that the cloud holds
  When the local operator clicks "Check now" in "Check sync integrity"
  Then the example app's line ends with "1 missing here, fetching it again, 1 missing in the cloud" in red
```

```gherkin
@local @cloud
Scenario: [SYNC-709] A local operator reads a loss in the cloud although the computer cannot store another row
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/settled-check.test.ts › "rows that stand still"
  # Coverage: partial. The tests assert the result that Admin shows, and a test of Admin's section asserts the words.
  # Note: The row counts as missing here after three tries at least a minute apart. Until then, the line says "1 still to download".
  Given a local operator's computer has failed to store one row of the example app from the cloud at each sync for an hour
  And the cloud lost a row of the example app that the computer holds
  When the local operator clicks "Check now" in "Check sync integrity"
  Then the example app's line ends with "1 missing here, 1 missing in the cloud" in red
  And an entry below the line shows the error message of the row that the computer cannot store
```

```gherkin
@local @cloud
Scenario: [SYNC-735] A local operator reads that an app on this computer is too old for a change
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/unstored-changes.test.ts › "the changes that this node could not store > [SYNC-735] names the first story when the installed app has no stories"
  # Test: packages/sync-engine/__tests__/unstored-changes.test.ts › "a check of an app that lacks a table > [SYNC-735] counts the story as missing here, and starts no repair for it"
  # Test: apps/local-data-server/__tests__/integration/not-stored.test.ts › "the changes that this computer could not store > names the table and the app's version, until an update of the app brings the table"
  # Test: apps/admin-web/__tests__/stand-ins-section.test.tsx › "the stand-in section > checking sync integrity > with a change that this computer could not store > [SYNC-735] says that the app is too old for the change"
  # Coverage: partial. The tests assert the changes that the computer names and the words of Admin apart.
  # Note: The entry appears after three tries at least a minute apart. Until then, the line says that the cloud did not answer the check.
  Given a member's other computer runs a newer Photos that stores stories
  And Photos on a local operator's computer has no stories, and the computer failed to store the first story for an hour
  When the local operator clicks "Check now" in "Check sync integrity"
  Then Photos' line ends with "1 missing here" in red
  And an entry below the line reads "stories" and the time of the change
  And the entry says "Photos on this computer is too old for this change."
  And the entry says "Newer changes from the same device wait too."
```

```gherkin
@local @cloud
Scenario: [SYNC-736] A local operator who updates the app from the entry gets the missing change
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/unstored-changes.test.ts › "the changes that this node could not store > [SYNC-736] forgets the story once an update of the app brought the table"
  # Test: packages/sync-engine/__tests__/unstored-changes.test.ts › "a check of an app that lacks a table > [SYNC-736] agrees once an update of the app brought the table"
  # Test: apps/admin-web/__tests__/stand-ins-section.test.tsx › "the stand-in section > checking sync integrity > with a change that this computer could not store > [SYNC-736] leads to the update once the app's folder holds another version"
  # Test: apps/admin-web/__tests__/app-update.test.tsx › "Update from the Storage page > [SYNC-736] updates the cloud, then the computer, and leaves a stopped app stopped"
  # Coverage: partial. The tests assert the sync, the entry and the update dialog apart.
  Given an entry in "Check sync integrity" says "Photos on this computer is too old for this change."
  And the folder of Photos on the computer holds the newer version
  When the local operator clicks "Update Photos" and confirms the update
  Then the story is on the computer after its next sync
  And the entry is gone, and Photos' line says "agreed"
```

```gherkin
@local @cloud
Scenario: [SYNC-741] A local operator whose computer holds no newer version of the app reads where it belongs
  # Intent: unclear
  # Test: apps/admin-web/__tests__/stand-ins-section.test.tsx › "the stand-in section > checking sync integrity > with a change that this computer could not store > [SYNC-741] names the folder that needs the newer version"
  Given an entry in "Check sync integrity" says "Photos on this computer is too old for this change."
  And the folder of Photos on the computer holds the installed version
  When the local operator reads the entry
  Then the entry names the folder that needs the newer version
  And the entry offers no "Update Photos"
```

```gherkin
@local @cloud
Scenario: [SYNC-737] A local operator updates an app that lacks a field of a change, and the change arrives
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/unstored-changes.test.ts › "the changes that this node could not store > [SYNC-737] names a row with a field that the installed app does not declare"
  # Test: apps/local-data-server/__tests__/integration/not-stored.test.ts › "the changes that this computer could not store > [SYNC-737] calls the app too old for a field that its table lacks, until an update of the app brings the field"
  # Test: apps/admin-web/__tests__/stand-ins-section.test.tsx › "the stand-in section > checking sync integrity > with a change that this computer could not store > [SYNC-737] leads from a field that the app lacks to the update, and goes once the change arrived"
  # Coverage: partial. The tests assert the changes that the computer names and the words of Admin apart.
  Given Kim's computer runs the todo app without due dates, and the cloud holds a task with a due date
  And Kim's computer failed to store the task for an hour
  And the folder of the todo app on the computer holds the version with due dates
  When Kim clicks "Check now" in "Check sync integrity"
  Then an entry reads "Todo on this computer is too old for this change." and offers "Update Todo"
  When Kim updates the todo app from the entry
  Then the task arrives with its due date, and the entry is gone
```

```gherkin
@local @cloud
Scenario: [SYNC-738] A local operator reads that a full disk keeps changes away
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/unstored-changes.test.ts › "the changes that this node could not store > [SYNC-738] names the first photo on a full disk, where no position can be saved"
  # Test: apps/admin-web/__tests__/stand-ins-section.test.tsx › "the stand-in section > checking sync integrity > with a change that this computer could not store > [SYNC-738] leads to the section that frees space on a full disk"
  # Coverage: partial. The tests assert the changes that the computer names and the words of Admin apart, and the store in the test only answers that the disk is full.
  # Note: The line counts the changes as "still to download", because the computer cannot save how far it came.
  Given the disk of a local operator's computer has been full for an hour while new photos wait in the cloud
  When the local operator clicks "Check now" in "Check sync integrity"
  Then an entry below Drive's line reads the name of the first photo and "This computer's disk is full."
  And "Free up space" in the entry leads to the section "Free up space"
```

```gherkin
@local @cloud
Scenario: [SYNC-739] A local operator reads the error of a change that fails for another reason and tries again
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/unstored-changes.test.ts › "the changes that this node could not store > [SYNC-739] keeps the error of any other cause, until the change is stored"
  # Test: apps/admin-web/__tests__/stand-ins-section.test.tsx › "the stand-in section > checking sync integrity > with a change that this computer could not store > [SYNC-739] shows any other error, and checks again on request"
  # Test: apps/local-data-server/__tests__/integration/not-stored.test.ts › "the changes that this computer could not store > tries a change again after a check that gave no answer"
  # Coverage: partial. The tests assert the changes that the computer names and the words of Admin apart.
  Given an entry in "Check sync integrity" shows the error message of a change that the computer could not store
  And the cause of the error is gone
  When the local operator clicks "Try again"
  Then the change is on the computer
  And the entry is gone, and the line says "agreed"
```

```gherkin
@local @cloud
Scenario: [SYNC-740] A local operator recognises a missing photo and a missing label by name
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/unstored-changes.test.ts › "the changes that this node could not store > [SYNC-740] names a photo of one device and a label of another"
  # Test: apps/local-data-server/__tests__/integration/not-stored.test.ts › "the changes that this computer could not store > names the file of a label, and no name for a file that is not here"
  # Test: apps/admin-web/__tests__/stand-ins-section.test.tsx › "the stand-in section > checking sync integrity > with a change that this computer could not store > [SYNC-740] names a photo and a label, without the label's value"
  # Coverage: partial. The tests assert the changes that the computer names and the words of Admin apart.
  Given a local operator's computer could not store the photo "IMG_2041.jpg" of one device for an hour
  And the computer could not store a label "faces" on "IMG_1007.jpg" of another device for an hour
  When the local operator clicks "Check now" in "Check sync integrity"
  Then one entry below Drive's line reads "IMG_2041.jpg"
  And another entry reads "faces" and "IMG_1007.jpg", without the value of the label
```

```gherkin
@local @cloud
Scenario: [SYNC-743] A local operator reads the error when a lost change does not come back
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/unstored-changes.test.ts › "the changes that this node could not store > [SYNC-743] keeps a lost change that did not come back, although its repair ended"
  # Test: packages/sync-engine/__tests__/unstored-changes.test.ts › "a version that the cloud returns for a pushed row, and that this node cannot store > [SYNC-743] is named after three tries, and goes once a later push brings it"
  # Test: apps/admin-web/__tests__/stand-ins-section.test.tsx › "the stand-in section > checking sync integrity > with a change that this computer could not store > [SYNC-743] does not say that newer changes wait when none does"
  # Coverage: partial. The tests assert the changes that the computer names and the words of Admin apart.
  # Note: The same entry appears for a newer version that the cloud returned for a changed album, and that the computer could not store.
  Given a local operator's computer lost an album that the cloud holds
  And the computer failed three times, a minute apart, to store the album again
  When the local operator clicks "Check now" in "Check sync integrity"
  Then the line ends with "1 missing here" in red, without "fetching it again"
  And an entry shows the error message
  And the entry does not say that newer changes wait
```

```gherkin
@local
Scenario: [SYNC-744] A local operator copies the details of a missing change for a report
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/stand-ins-section.test.tsx › "the stand-in section > checking sync integrity > with a change that this computer could not store > [SYNC-744] copies the IDs, times, versions and the error, and no name"
  Given an entry stands in "Check sync integrity"
  When the local operator clicks "Copy details"
  Then the clipboard holds the IDs, the times, the versions of the app and of Starkeep, and the error message
```

```gherkin
@local @cloud
Scenario: [SYNC-710] A local operator reads no loss for new photos while the cloud fails for a few seconds
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/settled-check.test.ts › "rows that stand still"
  # Coverage: partial. The tests assert the result that Admin shows, and a test of Admin's section asserts the words.
  Given a local operator's computer holds 5 new photos
  And the cloud has answered each upload of the last few seconds with an error, and still does
  When the local operator clicks "Check now" in "Check sync integrity"
  Then Drive's line says "5 still to upload"
```

```gherkin
@local @cloud
Scenario: [SYNC-051] A local operator sees how many files are still to upload even when the row counts match
  # Intent: confirmed
  # Note: The count stops at 10,000 and then carries a "+". One file reads "1 file still to upload".
  Given a local operator's computer has sent all 12,000 of its rows to the cloud, and more than 10,000 of their files are still uploading
  When the local operator clicks "Check now" in "Check sync integrity"
  Then the section lists "starkeep-drive — 12000 rows here, 12000 in the cloud — 10000+ files still to upload"
  And the line does not say "agreed"
```

```gherkin
@local @cloud
Scenario: [SYNC-052] A local operator whose cloud lost 30 records from one day sees "30 missing in the cloud"
  # Intent: confirmed
  # Review: The step "the cloud lost 30 records" names no cause for the loss. Name the cause, such as the direct database edit by a cloud operator that SYNC-046's note names, or remove the scenario.
  # Test: packages/sync-engine/__tests__/small-repair.test.ts › "a check counts the lost rows"
  # Coverage: partial. The test asserts the number that Admin shows, for an app's rows.
  # Note: The number counts changes. An edit that one side lost can count once in each direction, because the other side still holds the older version.
  Given the cloud lost 30 records that a local operator's computer had synced, all written on the same day
  When the local operator clicks "Check now" in "Check sync integrity"
  Then Drive's line says "30 missing in the cloud"
```

```gherkin
@local @cloud
Scenario: [SYNC-053] A local operator whose cloud cannot answer the check is told so, not told that everything agrees
  # Intent: confirmed
  # Note: The producing path is a cloud operator running an older build in the cloud than the computer runs.
  Given the cloud runs an older build that cannot answer the integrity check
  When the local operator clicks "Check now" in "Check sync integrity"
  Then each channel's line says "the cloud did not answer the check"
  And no line says "agreed"
```

```gherkin
@local @cloud
Scenario: [SYNC-054] A local operator whose app differs in version between this computer and the cloud sees the check skipped for that app
  # Intent: unclear
  # Note: The producing path is the update dialog with "Update Example App in the cloud" unchecked (APP-LIFE-080).
  Given the example app on a local operator's computer declares a table that the cloud's version of the app does not
  When the local operator clicks "Check now" in "Check sync integrity"
  Then the example app's line says "the cloud did not answer the check"
  And Drive's line still reports its counts
```

```gherkin
@local @cloud
Scenario: [SYNC-055] A local operator still finds a lost record when the cloud runs an older build
  # Intent: confirmed
  # Review: The step "the cloud lost a record" names no cause for the loss. Name the cause, such as the direct database edit by a cloud operator that SYNC-046's note names, or remove the scenario.
  # Note: Against such a cloud the check cannot tell apart a record lost in one table and an extra row gained in another table of the same channel.
  Given the cloud runs an older build that answers the check without naming its tables
  And the cloud lost a record that the local operator's computer had synced
  When the local operator clicks "Check now" in "Check sync integrity"
  Then Drive's line says "1 missing in the cloud" in red
```

```gherkin
@local
Scenario: [SYNC-056] A local operator on a signed-out computer learns that no sync channels are running
  # Intent: confirmed
  Given a local operator's computer joined a cloud but is signed out
  When the local operator clicks "Check now" in "Check sync integrity"
  Then the section says "No sync channels are running on this machine."
```

```gherkin
@local
Scenario: [SYNC-057] A local operator on a computer with no cloud sees "sync not configured"
  # Intent: unclear
  Given a local operator's computer has no cloud
  When the local operator clicks "Check now" in "Check sync integrity"
  Then the section says "sync not configured" in red
```

```gherkin
@local @cloud
Scenario: [SYNC-058] A local operator sees one channel's error while the other channels still report
  # Intent: unclear
  Given a local operator installed the example app on the computer but not in the cloud
  When the local operator clicks "Check now" in "Check sync integrity"
  Then the example app's line shows, in red, the cloud's refusal, starting "/sync/exchange failed: 401"
  And Drive's line still reports its counts
```

```gherkin
@local @cloud
Scenario: [SYNC-059] A local operator who checks during a running sync gets the answer after that sync finishes
  # Intent: confirmed
  Given a local operator's computer is in the middle of a sync that is bringing down 500 records
  When the local operator clicks "Check now" in "Check sync integrity"
  Then the button reads "Checking…" and is disabled until the answer arrives
  And the answer counts the 500 records as already here
```

```gherkin
@local @cloud
Scenario: [SYNC-060] A local operator's repair still happens after the data server restarts before the next sync
  # Intent: confirmed
  Given a local operator's check reported "1 missing here, fetching it again" for Drive's channel
  And the local operator stopped and started the data server before the computer synced again
  When the local operator clicks "Check now" again after the computer's next sync
  Then Drive's line says "agreed"
```

```gherkin
@local @cloud
Scenario: [SYNC-061] A local operator who checks again during a long repair does not restart it
  # Intent: confirmed
  Given a local operator's check found this computer missing records across many months of the library
  And the computer's sync is partway through bringing them back
  When the local operator clicks "Check now" again
  Then Drive's line reports the rest as "still to download", not as "missing here"
  And a later check says "agreed" once the computer has finished
```

```gherkin
@local @cloud
Scenario: [SYNC-680] A local operator reads in the data server's log that a repair of the cloud ends
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/outbound-repair-ends.test.ts › "a repair towards the cloud ends > on the channel of an app that declares files and stored none"
  # Test: packages/sync-engine/__tests__/outbound-repair-ends.test.ts › "a repair towards the cloud ends > when it needs three pages"
  # Test: packages/sync-engine/__tests__/outbound-repair-ends.test.ts › "a repair towards the cloud ends > on Drive's channel of a device that wrote only labels"
  # Test: packages/sync-engine/__tests__/outbound-repair-ends.test.ts › "a repair towards the cloud ends > on the first sync after an update, for a repair that an older version left behind"
  # Coverage: partial. The tests assert the rows that each sync sends, not the log's lines.
  Given a local operator's check reported "1 missing in the cloud" for the example app
  And the computer has synced once since the check
  When nobody changes anything, and the local operator reads the data server's log after the computer's next sync
  Then the log's lines "app=example-app" of the first sync name the sent rows after "shipped="
  And the log holds no line "app=example-app" for the next sync
```

```gherkin
@local @cloud
Scenario: [SYNC-729] A photo that the cloud lost comes back with one sync, although the laptop sends 300 other photos with it
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/whole-change.test.ts › "a page of photos with their metadata > [SYNC-729] brings back a lost photo behind 300 that the cloud holds, in one sync"
  Given the cloud library lost one of 300 photos that a member's laptop sent
  And a check on the laptop found the loss
  When the laptop syncs once
  Then the cloud library lists the lost photo again
```

```gherkin
@local @cloud
Scenario: [SYNC-681] A member opens a repaired photo on another device, although an older photo was still uploading at the check
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/outbound-repair-ends.test.ts › "the files of a repair towards the cloud > arrive when an older upload finishes before the repair"
  # Test: packages/sync-engine/__tests__/outbound-repair-ends.test.ts › "the files of a repair towards the cloud > arrive when an older upload finishes during the repair"
  # Test: packages/sync-engine/__tests__/outbound-repair-ends.test.ts › "the files of a repair towards the cloud > arrive when an older upload finishes after the repair"
  # Coverage: partial. The tests assert that the cloud holds the photo's record and file, not that a second device opens it.
  # Note: A defect in sync causes the loss, because no product path removes a photo from the cloud alone.
  Given the cloud lost a photo and its file, which a member's laptop holds
  And an older photo was still uploading from the laptop when the local operator's check reported "1 missing in the cloud"
  And the older photo has arrived in the cloud, and the laptop has synced and finished its uploads since
  When the member opens the lost photo on the desktop after the desktop's next sync
  Then the photo opens at full size
```

```gherkin
@mobile @cloud
Scenario: [SYNC-663] A member's phone keeps sending photos after a check, although its app lost the right to read a type
  # Intent: confirmed
  # Test: packages/app-client/__tests__/integration/browser-node-sync.test.ts › "a browser node's repair of the cloud > goes on sending new rows after the cloud refused a repaired one"
  # Coverage: partial. The test runs in a browser copy, which shares the phone's sync engine. The test starts the check itself, answers for the cloud's rules, and reads the cloud, not a computer's screen.
  Given a phone app holds documents that a cloud operator's update of the app no longer lets it read
  And the phone's check found that the cloud lacks one of the documents
  When the member takes a photo
  Then the photo appears on the member's computer after both sync
```

```gherkin
@local @cloud
Scenario: [SYNC-705] A member's computer keeps sending new photos and notes after a check, although the cloud refuses an older photo
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/push-notices.test.ts › "a computer whose notice connection holds on fifteen-minute tickets > syncs the channels after one whose repair the cloud refuses"
  # Test: apps/local-data-server/__tests__/integration/push-notices.test.ts › "a computer whose notice connection holds on fifteen-minute tickets > sends new rows beside a repair that the cloud refuses, and ends the repair on its timer"
  # Coverage: partial. The tests inject the cloud's refusal and read the cloud, not a phone's screen. The second test refuses an older note instead of a photo.
  Given the cloud lost a photo that a member's computer holds, and refuses the photo when the computer sends it again
  And the local operator's "Check now" reported "1 missing in the cloud"
  When the member adds a new photo and writes a note in an app on the computer
  Then the new photo and the note appear on the member's phone after both sync
```

```gherkin
@local @cloud
Scenario: [SYNC-742] A member's new photo reaches the cloud although the computer cannot store a label
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/unstored-changes.test.ts › "a label that this node cannot store > [SYNC-742] keeps no photo of this node from the cloud, and no other writer's photo from here"
  # Coverage: partial. The test reads the cloud, not the member's other devices.
  Given a member's computer cannot store one label that a phone wrote
  When the member adds a photo to the computer
  Then the photo appears on the member's other devices after the next sync
```

### A check that nobody asked for

A defect in sync causes each loss below, so no scenario names a way to it. A computer checks each channel every 7 days plus up to 20 hours at random, or every 30 days for a channel above 50,000 rows. A check that starts a repair is followed by another one a day later. In 30 days, these repairs send at most as many rows again as the channel holds, or two pages in a small channel, so a cloud that keeps losing rows gets the later ones back later. A writer whose rows went again waits behind the others. A check compares no files, so it does not find a file that the cloud lost while its photo stayed in the library (BYTES-013).

```gherkin
@local @cloud
Scenario: [SYNC-798] A member's computer that missed a photo shows the photo within nine days, and nobody asked for a check
  # Intent: confirmed
  # Test: apps/local-data-server/__tests__/integration/self-check.test.ts › "a computer that nobody asks for a check > [SYNC-798] gets lost photos and albums back on both sides within nine days"
  # Coverage: partial. The test reads the computer's store, not a screen, and its photo has no file.
  Given a member's laptop missed a photo that the member's phone had sent to the cloud
  And the laptop syncs each day
  When nine days have passed since the laptop's last check
  Then the laptop shows the photo
```

```gherkin
@local @cloud
Scenario: [SYNC-658] A member's photo that a laptop wrongly counted as sent reaches the member's other computer within nine days after the laptop sent it again
  # Intent: unclear
  # Test: packages/sync-engine/__tests__/self-check.test.ts › "a loss that nobody asked about > [SYNC-658] reaches the member's other computer with a check of its own"
  # Coverage: partial. The test calls the sync engine directly and reads the stores, not a screen. It uses an app's rows in place of photos.
  # Note: The desktop holds newer photos of the laptop, so an ordinary sync does not ask for the older photo. The desktop's own weekly check finds it.
  Given a member's laptop held a photo that the cloud lacked, although the laptop counted the photo as sent
  And the member's desktop holds newer photos of the laptop
  And the laptop's check noticed the loss, and the laptop sent the photo again
  When nine days have passed since then, and the desktop syncs each day
  Then the photo appears on the desktop
```

```gherkin
@local @cloud
Scenario Outline: [SYNC-659] An app reads <change> on the laptop and in the cloud after the laptop's check, although only <holder> held it
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/self-check.test.ts › "a loss that nobody asked about > [SYNC-659] comes back when it is a label, an app's row or the entry of an app's file"
  # Coverage: partial. The tests call the sync engine directly and read the stores, not a screen.
  Given an app developer's app runs on a member's laptop and in the cloud, and only <holder> holds <change>
  When the laptop's check becomes due and the laptop syncs
  Then the app reads <change> on the laptop and in the cloud

  Examples:
    | change                      | holder     |
    | a label on a photo          | the laptop |
    | a label on a photo          | the cloud  |
    | a new row                   | the laptop |
    | a new row                   | the cloud  |
    | the entry of an app's file  | the laptop |
    | the entry of an app's file  | the cloud  |
```

```gherkin
@local @cloud
Scenario: [SYNC-669] A member's photo that only a long-offline laptop holds reaches the cloud after the laptop is back
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/self-check.test.ts › "a loss that nobody asked about > [SYNC-669] reaches the cloud within a day after three months without a connection"
  # Coverage: partial. The tests call the sync engine directly and read the stores, not a screen.
  Given a member's laptop was offline for three months, and holds a photo that the cloud lacks although the laptop counts the photo as sent
  When the laptop goes online and stays online for a day
  Then the photo appears in the member's cloud apps
```

```gherkin
@local @cloud
Scenario: [SYNC-799] A member's new photo leaves the computer while the cloud is too busy for a check
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/self-check.test.ts › "a sync never fails because its check failed > [SYNC-799] a new photo goes out while the cloud is too busy for the check"
  # Coverage: partial. The tests call the sync engine directly and read the stores, not a screen.
  # Note: The next check waits an hour, then twice as long each time, up to a day. A sync does not wait.
  Given the cloud answered the check of a member's computer with "too busy" a minute ago
  When the member adds a photo to the computer
  Then the photo appears on the member's phone after both sync
```

```gherkin
@local @cloud
Scenario: [SYNC-795] A member gets a photo back that the cloud lost, although the cloud refuses another change of the same computer
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/self-check.test.ts › "a loss beside a change that the cloud refuses"
  # Coverage: partial. The tests call the sync engine directly and read the stores, not a screen. They use an app's rows in place of photos.
  Given the cloud refuses one change of a member's laptop at each sync
  And the cloud lost a photo that the laptop had taken before the refused change
  When the laptop's check becomes due and the laptop stays online for a day
  Then the photo appears in the member's cloud apps
```

```gherkin
@local @cloud
Scenario: [SYNC-797] A member gets a second lost photo of the same days back within 40 days, and nobody asked for a check
  # Intent: unclear
  # Test: packages/sync-engine/__tests__/self-check.test.ts › "how often a check repairs one span > [SYNC-797] brings a second loss of the same days back within 40 days"
  # Coverage: partial. The test calls the sync engine directly and reads the stores, not a screen. It uses an app's rows in place of photos.
  # Note: The 40 days are 30 days between two repairs of the same place, one interval of seven days, and the random wait.
  Given a member's computer noticed that the cloud had lost a photo, and sent the photo again without a request
  And the cloud then lost another photo that the computer had taken on the same day
  When 40 days have passed since the first repair, and the computer syncs each day
  Then the second photo appears in the member's cloud apps
```

```gherkin
@local @cloud
Scenario: [SYNC-800] A member's computer gets a missed photo back within 50 days, although the cloud refuses two other photos of the computer for good
  # Intent: unclear
  # Test: packages/sync-engine/__tests__/self-check.test.ts › "a repair that never helps > [SYNC-800] leaves room for a row that the computer lost"
  # Test: packages/sync-engine/__tests__/self-check.test.ts › "a repair that never helps > leaves room for the same row again within 80 days"
  # Coverage: partial. The test calls the sync engine directly and reads the stores, not a screen. It uses an app's rows in place of photos.
  # Note: The computer sends everything between the two refused photos again, which can use up the 30 days' limit. The missed photo then has the next turn.
  # Note: A second photo of the phone that goes missing right after the first one came back waits for the turn after that, up to 80 days.
  # Note: Above 50,000 rows, the computer checks every 30 days, and the photo is back within 65 days.
  Given a member's computer missed a photo that the member's phone had sent to the cloud, and no other photo of the phone in the month before
  And the cloud refuses the computer's oldest and newest photo at each sync
  When 50 days have passed since the computer's last check, and the computer syncs each day
  Then the computer shows the missed photo
```

### A computer that missed an edit

```gherkin
@local @cloud
Scenario: [SYNC-730] An edit that a member's computer missed arrives with the next sync
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/winning-answer.test.ts › "missed edits > [SYNC-730] arrive with the next sync, and each older version goes out once"
  # Coverage: partial. The test calls the sync engine directly, makes the computer miss the edit, and reads the computer's store, not a screen.
  Given a member edited a photo on a computer without a connection, and later edited the photo on a phone
  And an earlier version of Starkeep on the computer skipped the phone's edit
  And the member updated Starkeep on the computer, whose own edit never reached the cloud
  When the computer syncs
  Then the computer shows the edited photo without a check
```

```gherkin
@local @cloud
Scenario: [SYNC-731] A restored photo opens on a computer that missed the restore
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/winning-answer.test.ts › "a missed edit and its file > [SYNC-731] a restored photo opens after a sync, also when the first download fails"
  # Coverage: partial. The test calls the sync engine directly, and reads the computer's storage instead of opening the photo.
  Given a member deleted a photo on a computer without a connection, and later deleted and restored the photo on a phone
  And an earlier version of Starkeep on the computer skipped the restore
  And the member updated Starkeep on the computer, which no longer holds the photo's file
  When the computer syncs
  Then the photo opens on the computer
```

```gherkin
@local @cloud
Scenario: [SYNC-733] Many missed edits with long texts all arrive
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/winning-answer.test.ts › "missed edits > [SYNC-733] with long texts all arrive in one sync, and no answer passes the limit"
  # Coverage: partial. The test calls the sync engine directly and measures each answer. No test sends one through the cloud's function.
  Given a member changed many entries with long texts on a computer without a connection, and later on a phone
  And an earlier version of Starkeep on the computer skipped the phone's edits
  And the member updated Starkeep on the computer
  When the computer syncs until it reports that it is finished
  Then the computer shows every edit
```

```gherkin
@cloud @mobile
Scenario: [SYNC-732] A phone app that sends an entry learns nothing about entries that it may not read
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/two-users-routes.test.ts › "a mobile app through the broker > [SYNC-732] answers a pushed entry with nothing that the app may not read"
  # Test: packages/storage-aurora-dsql/__tests__/integration/winning-answer.test.ts › "the answer holds only what the caller may read > [SYNC-732] no record, metadata or label of a type that the app may not read"
  # Note: Only an app with the current version of Starkeep gets newer versions with the answer. An older app gets a missed edit after its update.
  Given a member allowed a phone app to read photos only, and the library also holds a text note
  When the app sends a label for the note
  Then the app gets neither the note nor a label of the note
```

```gherkin
@local
Scenario: [SYNC-734] One entry that a computer cannot store holds back no other entry
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/winning-answer.test.ts › "a returned version that the device cannot store > [SYNC-734] holds back no other entry, in either direction"
  # Coverage: partial. The test calls the sync engine directly, makes the computer's store refuse the entry, and reads the stores, not a screen.
  Given an app on a member's computer is older than the app on the member's phone and refuses one edited entry
  When the member adds an entry on the phone and an entry on the computer, and both sync
  Then each device shows the other device's new entry
```

```gherkin
@local @cloud
Scenario: [SYNC-712] A member's new photo reaches the member's phone, although the computer missed an earlier edit from the phone
  # Intent: confirmed
  # Test: packages/sync-engine/__tests__/stuck-rows.test.ts › "after three finished syncs beside a missed edit > [SYNC-712] a new photo reaches another device after both sync"
  # Coverage: partial. The test calls the sync engine directly, makes the computer miss the edit, and reads the phone's store, not a screen.
  # Note: A defect in an earlier version of Starkeep caused the missed edit.
  Given a member edited a photo on a phone, and the member's computer synced several times and still shows the photo without the edit
  And the member's cloud runs an earlier version of Starkeep
  When the member adds a new photo on the computer
  Then the new photo appears on the member's phone after both sync
```

## What the logs show

```gherkin
@local
Scenario: [SYNC-062] A member reads in the data server's log when each sync round moved something, in local time
  # Intent: confirmed
  # Note: Every line the data server writes starts with the computer's local time and its offset from UTC.
  Given a member's computer is signed in and syncing
  When the member adds a photo on another device and reads the computer's data server log after the next sync
  Then the log holds a line such as "2026-11-23T14:05:03.123+01:00 [sync] app=starkeep-drive round=1 elapsedMs=812 applied=1 landed=1 landedBytes=48211 elided=0 shipped=0 blocked=0 hasMore=false outboundHasMore=false bytesHasMore=false"
  And the log holds no such line for the idle rounds every 30 seconds
```

```gherkin
@cloud
Scenario: [SYNC-063] A cloud operator finds one log line per sync exchange in the cloud's logs, naming the device and the counts
  # Intent: confirmed
  Given a member's signed-in computer syncs with the deployment
  When the cloud operator opens the cloud data server's logs in CloudWatch
  Then each exchange appears as one JSON line with "event" set to "sync-exchange"
  And the line names the channel's app, the caller as a device or a phone app, the records, labels, and app rows in each direction, and how long the exchange took
```
