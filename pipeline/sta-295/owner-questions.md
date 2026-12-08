# STA-295 owner questions

## Needs an answer

## Proceeding on a recommendation

### F44. Should a missing sync version count as version 1, so the first release with sync versions refuses no device and no cloud? — STA-295, Provisional

The plan says "A missing header counts as version 0", and decision 2 requires an exact match. Release 1 sets the sync version to 1 and changes nothing that devices and the cloud exchange. Read literally, a release-1 cloud refuses every computer and phone that has not updated yet, and those devices do not understand the refusal, so they show raw errors. A release-1 phone, updated from the app store, likewise stops syncing against every cloud whose operator has not updated yet. Release 1 exists so that devices understand "Update required" before release 2; refusing old devices in release 1 brings forward the breakage that release 1 is meant to soften.

- Option 1: A missing header, and a missing field on `/health`, count as version 1. The exact-match rule stays. Release 1 refuses nobody, and release 2 (version 2) refuses old and release-1 devices alike, with "Update required" on every device that runs release 1.
- Option 2: Keep the plan's text: missing counts as 0. Release 1 cuts off every device and cloud that has not updated, and the operator must update the cloud and every device together. Old devices see raw errors until they update, and lose no data.
- Recommendation: Option 1, because members keep syncing through release 1, which changes nothing on the wire, and release 2 still refuses every mismatched device. Option 2 stops members' sync for no data reason.
- Scope: Provisional. PR A builds option 1. Option 2 changes one constant and two scenarios.

The scenarios this question leaves unclear:

```gherkin
@local @cloud
Scenario: [SYNC-083] A member's computer from before sync versions keeps syncing with a cloud that runs sync version 1
  # Intent: unclear F44
  # Result: no test yet
  # Note: Such a computer sends no sync version. The first build with sync versions changes nothing that devices and the cloud exchange.
  Given the cloud operator updated the cloud to the first build with sync versions
  And a member's computer still runs a build from before sync versions
  When the member adds a document on the computer
  Then the document reaches the cloud and the member's other devices
```

```gherkin
@local @cloud
Scenario: [SYNC-084] A member's computer updated to sync version 1 keeps syncing with a cloud from before sync versions
  # Intent: unclear F44
  # Result: no test yet
  # Note: Such a cloud reports no sync version on its health.
  Given the local operator updated a member's computer to the first build with sync versions
  And the cloud still runs a build from before sync versions
  When the member adds a document on the computer
  Then the document reaches the cloud and the member's other devices
  And the Data Server card shows no "Update required"
```
Answer:

### F45. How should a browser's offline copy of an app take part in sync versions and upgrades? — STA-295, Provisional

The plan versions three stores: the cloud, each computer and each phone. An offline-ready cloud app keeps a fourth kind of store, a copy of the member's data in each browser, which syncs with the cloud like a phone (SYNC-064 to SYNC-066) and holds records with their stored file paths. The plan does not say whether the browser copy records upgrades, sends the sync version, or moves to the common data layout in release 2. The browser loads the app's code from the cloud, so a browser usually runs the cloud's version, except for a page left open, or opened offline, across a cloud update.

- Option 1: Treat the browser copy like a phone. The copy keeps the same upgrade record and runs upgrades on the first load of the app's new version, sends the sync version, and a page older than the cloud shows "Update required" with a "Reload" button. Offline changes survive and sync after the reload.
- Option 2: Treat the browser copy as a cache. On a version change, the browser discards its copy and fetches it again from the cloud. Offline changes made in a page older than the cloud are lost.
- Recommendation: Option 1, because a member's offline edits never get lost (SYNC-066 promises they survive a closed browser), and the same runner already serves the phone. Option 2 loses edits a member made offline.
- Scope: Provisional. PR A's sync gate and PR C's upgrade cover browser copies by option 1. Option 2 replaces the browser's upgrade with a discard, and changes one scenario.

The scenario this question leaves unclear:

```gherkin
@cloud
Scenario: [SYNC-085] A member whose open offline-ready app meets a cloud with a newer sync version reloads the app and keeps every offline change
  # Intent: unclear F45
  # Result: no test yet
  # Note: The browser's copy upgrades its stored data on the first load of the app's new version, as a phone does.
  Given a member has an offline-ready app open in a browser, with changes made offline
  And the cloud operator updated the cloud to a newer sync version meanwhile
  When the browser reconnects
  Then the app shows "Update required" with a "Reload" button
  And after the member presses "Reload", the member's offline changes reach the cloud
```
Answer:

### F46. What should a member see in a cloud app while the cloud upgrades? — STA-295, Provisional

During an upgrade that changes stored data, the cloud answers every request except its health check with 503 "upgrading" for a few minutes. The plan covers devices, which wait and retry, but not a member who has a cloud app open in a browser. The app's page loads, but the app's data requests fail until the upgrade ends.

- Option 1: The member sees the app's own message for an unreachable cloud, as in any short outage, and the app recovers after the upgrade without a reload. An offline-ready app keeps working from its browser copy.
- Option 2: The cloud's edge replaces every cloud app's page with a platform page, "Upgrading", that reloads itself when the upgrade ends.
- Recommendation: Option 1, because the member keeps the open page and any unsaved input in it, and an offline-ready app keeps working. Option 2 gives a clearer message but swaps out the page the member works in and interrupts offline-ready apps that could have carried on.
- Scope: Provisional. PR A builds option 1, which needs no edge change. Option 2 adds an edge rule that the update turns on and off, and changes one scenario.

The scenario this question leaves unclear:

```gherkin
@cloud
Scenario: [MIGRATE-022] A member using a cloud app while the cloud upgrades finds the app working again afterwards without a reload
  # Intent: unclear F46
  # Result: no test yet
  # Note: [SYNC-086](sync.md) states what a member's computer and phone do during the upgrade.
  Given a member has Photos open in the cloud
  When the cloud operator's update sets the cloud to upgrading for a few minutes
  Then Photos shows its own message for a cloud it cannot reach while the upgrade runs
  And Photos shows the member's photos again after the upgrade, without a reload
```
Answer:

### F47. How should a cloud operator recover from an upgrade that changed stored data, and may `--to` return past it? — STA-295, Provisional

The plan keeps the cloud's `shared/` originals until the cleanup, "so a failed upgrade can roll back until then", but names no rollback step, and the plan's steps have no reverse. Every step can run again, so a failed upgrade can always finish forward. A return to the old code also has to deal with members' computers and phones, which upgrade on their own at start and would then hold data that the old cloud cannot read. `starkeep update --platform --to <commit>` today returns the cloud to older code, and would deploy code that cannot read the upgraded database.

- Option 1: Forward only. A failed upgrade stays "upgrading" until the next `starkeep update --platform` finishes it (CLOUD-SETUP-216). `--to` refuses a commit from before an upgrade that changed stored data. The originals and the database backup, if DSQL supports one, serve manual recovery only.
- Option 2: A rollback command. `starkeep update --platform --to <commit>` past such an upgrade runs reverse steps (rename back, rewrite keys back, deploy the old code), and computers and phones that already upgraded restore their own copy from before the upgrade.
- Recommendation: Option 1, because members' devices never meet a cloud that went back to a layout their data has left, and a failed upgrade still ends in a working cloud by running the update again. Option 2 needs reverse steps for every upgrade kind and a device-side restore, and a member's changes made after the upgrade would be lost on each restored device.
- Scope: Provisional. PR A's `--to` guard and PR C follow option 1. Option 2 adds reverse steps, a device restore and a `--to` path, which changes the design of PR C.

The scenario this question leaves unclear:

```gherkin
@cloud
Scenario: [CLOUD-SETUP-219] A cloud operator cannot return the cloud to code from before an upgrade that changed stored data
  # Intent: unclear F47
  # Result: no test yet
  Given the cloud's database holds an upgrade that renamed or moved stored data
  When the cloud operator runs "starkeep update --platform --to <commit from before that upgrade>"
  Then the output says "The cloud database holds upgrade <upgrade>, which <commit> does not know. Pick a later commit."
  And the cloud operator finds the checkout, the cloud's database and the cloud data server as they were
  And the command exits with status 1
```
Answer:

## Answered
