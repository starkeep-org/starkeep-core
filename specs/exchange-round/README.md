# Exchange round: TLA+ model

A model of the Drive channel's `/sync/exchange` round, checked exhaustively with TLC over small configurations. It checks the rule `round-cut.ts` states:

> What you ship must be a contiguous prefix, in HLC order, per author, across everything the coverage watermark covers.

The model checks that rule end to end. It covers the requester's scan and cut, the cloud's statement-by-statement apply on DSQL, the cloud's own scan and cut, the coverage report, and the requester's watermark updates. Rounds from several devices interleave on the cloud, and the cloud can die or lose its response at any point. Either side can refuse a row: the cloud halts that row's author for the round and carries on with the others, and the device carries on past the row and holds that author's watermark below it. The device can also apply a response one row at a time, with its own writes and a crash landing in between.

## Findings

Findings 1 to 3 are in the responder's apply (`in-process-transport.ts`, step 1), which is also the cloud's code path (`cloud-data-server/src/api-handler.ts` builds the same transport). Finding 4 is in the requester's, and no path in the code reached it. Finding 6 is in the scans of both sides. Each has been reproduced against the real engine and responder in `packages/sync-engine/__tests__/exchange-round-findings.test.ts`, and an independent review of the code found no mechanism that prevents or automatically repairs them. Findings 1, 3, 4 and 6 are now fixed (fixes B, A, E and F in `FIXES.md`); finding 2 is not.

### 1. Records are applied before labels, so the cloud's coverage can claim a label it lacks

The responder applied every record in a shipment, then every label. Each write is its own DSQL transaction and raises its author's coverage entry (`node-watermarks.ts`). When a label's HLC sits below one of the shipment's records, there is a window in which the cloud's coverage claims that label without holding it. Any ordinary sequence opens this window: photo, label on it, next photo.

`docs/system-design.md` says the opposite ("applied in merged per-node HLC order with records"). The requester's inbound loop merged the two streams; the responder's did not, and a comment in its apply judged the difference harmless ("only costs their re-ship"). That held for a halted node, but not for a crash or a concurrent reader. Fix B makes the responder apply in merged order, through the same `inbound-order.ts` the requester uses.

**1a. Crash (`models/finding-crash.cfg`, `CloudNoLoss`, depth 14).** The label never reaches the cloud.

| Step | What happens                                                                                 | State afterwards                                                                                                       |
| ---- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| 1    | Device L writes `label@1`, then `record@2`.                                                  | L holds both.                                                                                                          |
| 2    | L pushes. The cloud applies `record@2`.                                                      | Cloud coverage for L is 2.                                                                                             |
| 3    | The Lambda dies before the label write.                                                      | L's response is lost; L's cache of the cloud's coverage is still 0.                                                    |
| 4    | L's next `sync()` owes the cloud something, so it pulls first (`exchange({ push: false })`). | The response reports coverage L = 2. L replaces its cache with it.                                                     |
| 5    | L pushes, scanning above 2.                                                                  | `label@1` is below the scan, so it is never offered again. The cloud never gets it, and neither does any other device. |

**1b. Concurrent reader (`models/finding-concurrent.cfg`, `DeviceNoGap`, depth 10).** A second device never gets the label.

| Step | What happens                                                                   | State afterwards                                  |
| ---- | ------------------------------------------------------------------------------ | ------------------------------------------------- |
| 1    | L writes `label@1`, then `record@2`, and pushes. The cloud applies `record@2`. | The cloud holds `record@2` but not `label@1` yet. |
| 2    | Device M's round is served in that window. The cloud ships `record@2`.         | M's rows watermark for L is 2.                    |
| 3    | L's label lands.                                                               | The cloud is now complete.                        |
| 4    | M keeps syncing. The cloud ships L's rows above 2.                             | `label@1` is never offered to M.                  |

### 2. One HLC can be split across statements

A batch shares one HLC: `sdk.setLabels` takes a single `clock.now()` for the whole call, however many rows it writes. The responder writes the batch one row per transaction, and after the first row lands, coverage claims the whole timestamp. A crash or a concurrent reader in that window loses the rest of the batch, by the same two routes as above (`models/finding-batch-crash.cfg`, `CloudNoLoss`; `models/finding-batch-concurrent.cfg`, `DeviceNoGap`). This happens in today's code without any record in the shipment, and it survives the merged order the design describes.

`cutRound` and `collectSince` already treat one HLC as indivisible on the sending side, for this very reason. The apply on the receiving side has to do the same.

### 3. The LWW check and the write are separate transactions: a lost update

The responder decides LWW in JavaScript, with a `get` and then a `put` (or `getLabel` and `putLabel`), and on both DSQL and SQLite the write is an unconditional upsert. Two rounds writing the same key can interleave: round A reads the row, round B writes a newer version and raises its author's coverage, and round A then overwrites it with the older version. B's author never re-ships its version, because the cloud's coverage already claims it, so B and the cloud disagree about that record from then on (`models/finding-lww-race.cfg`, `CloudNoLoss`, depth 12). Two devices editing the same record offline and syncing together is enough. The requester's inbound loop has the same shape, with a local edit in place of the second round.

Fix A moved the comparison into the write. For a common record, the write now also names the change time that its read found (`putSnapshot` with `replaces`), because a merge of a deletion can store a row that is newer than both copies. A write that finds another row stores nothing, and the merge runs again on the row that landed.

### 4. The requester can claim a row it failed to apply

The requester's inbound loop carries on past a row that will not apply, and held the author's watermark at the row before it: `ownSafeAdvance` took `items[stop - 1]`, where `stop` is the first failed row. When the row before it shares its HLC, the watermark claims the failed row, and since the cloud ships only above that watermark, the row is never offered again (`models/finding-device-batch.cfg`, `DeviceNoGap`, depth 16).

| Step | What happens                                                                   | State afterwards               |
| ---- | ------------------------------------------------------------------------------ | ------------------------------ |
| 1    | Device L writes two rows under one HLC, `a@1` and `b@1`, and pushes them.      | The cloud holds both.          |
| 2    | Device M pulls and applies `a@1`. `b@1` will not apply, and the loop moves on. | M holds `a@1` only.            |
| 3    | M saves its watermarks. The row before the failure is `a@1`.                   | M's rows watermark for L is 1. |
| 4    | M keeps syncing. The cloud ships L's rows above 1.                             | `b@1` is never offered to M.   |

The model has to let a label fail to find this, and that is why the code did not reach it. Only a record can fail on a device (its `put` or metadata write throws); a label cannot. The only rows that share an HLC are a label batch and a record with its labels, as a delete or restore writes them, and records sort first among rows sharing an HLC. So the row before a failed record always has a lower HLC. `rows-fail-record-batch` checks exactly that shape, with the old rule, and passes. The safety rested on an ordering detail that nothing stated, and a second record stamped with an existing HLC, or a label write that can fail, would have exposed it. Fix E stops the watermark below the failed row's whole HLC, so the order no longer matters; the replay in `exchange-round-findings.test.ts`, which stamps two records with one HLC, is now an ordinary test.

### 5. A failed file scan forgets the files of the round

`BytesWatermark.tla` found this one, in the requester's download pass. When the scan for owed files would not read, the pass saved nothing and the round carried on. The rows watermark then passed the round's rows, and a finished repair retired its floor. A device with no bytes watermark yet took its next start from the raised rows watermark (`models/bytes-finding-scan-seed.cfg`, depth 9), and a repairing device started above the repaired rows (`models/bytes-finding-scan-floor.cfg`, depth 6). Either way no later round looked for those files. The pass now saves where a later round must start before it gives up, as a rows-only round does. `rows-only-sync.test.ts` replays both.

### 6. A row that lands between two table scans gets lost

A side reads its tables one after the other: the records, then the labels. Another writer can store rows in between, and three things in this order lose a row:

1. The side reads the records.
2. One writer's record lands, and after it a label of the same writer with a later time.
3. The side reads the labels, and sends the label without the record.

The receiver takes the label's time as its mark for that writer. It then asks only for changes above the mark, and the record lies below it. The record never arrives.

| Step | What happens                                                     | State afterwards                  |
| ---- | ---------------------------------------------------------------- | --------------------------------- |
| 1    | The cloud answers device M and reads its records. It finds none. | M's rows watermark for L is 0.    |
| 2    | L's `record@1` and `label@2` land in the cloud.                  | The cloud is complete.            |
| 3    | The cloud reads its labels and ships `label@2`.                  | M's rows watermark for L is 2.    |
| 4    | M keeps syncing. The cloud ships L's rows above 2.               | `record@1` is never offered to M. |

`models/finding-scan-cloud.cfg` shows this loss on the way down (`DeviceNoGap`), and `models/finding-scan-device.cfg` shows it on the way up, where an app writes on the device during the device's own scans (`CloudNoLoss`). Fix F reads the marks of all tables before the first scan and drops every row above them (`scanBound` in `round-cut.ts`). Every `bound-*` model passes. The model forces no second round after a drop: the row stays in its table, and any later round brings it.

### 7. A repair towards the cloud never ended, and could leave a file behind

`OutboundRepair.tla` models a check that finds a row missing in the cloud, and the repair that sends the row again. It shows four faults and the code's answer to each. `outbound-repair-ends.test.ts` and `small-repair.test.ts` in `packages/sync-engine/__tests__/` replay them.

- **The repair waited for files, so it never ended.** The floor moved only once the cloud's bytes watermark had reached it. The cloud names no such watermark for an author whose rows carry no files, so the device sent the same rows in every round (`models/repair-finding-wait.cfg`). A wait for only the files that the device still owes keeps the loop beside an upload that fails for long (`models/repair-finding-owed.cfg`). The floor now follows the rows alone.
- **A repaired row could stay without its file.** The uploader read a file again only when it saw the cloud's bytes watermark drop. An older upload that still runs at the check keeps the watermark below the floor, so there is no drop. When that upload lands before the repair, the watermark passes the lost row, and nothing names the row's file again (`models/repair-finding-file.cfg`). The first round after the check now has the uploader read again from the floor, before the round asks the cloud. The check itself is too early: the repair also brings back a row that the cloud loses after the check, and that row's file needs the same reading.
- **A repair by single rounds could leave the file behind.** The uploader read again only at the start of a whole sync, so a caller of single rounds brought the row back alone (`models/repair-finding-single.cfg`). Each round now looks for a floor whose files are not offered.
- **A row that the cloud never takes stopped every later push.** The cloud fails a push whole, so each sync failed at the repair and no new row went out (`models/repair-finding-refused.cfg`). A push that fails with the repair in it now runs once more without it, and a repair that the cloud refuses in several syncs in a row ends. A cloud that is away must not count, or an outage ends the repair and loses the row (`models/repair-mutant-away.cfg`). The rows of a repair that ends this way wait for a later check. The model ends a repair at the second refusal, the code at the third.

Two more stored values keep a repair small, and each has its own way to lose something:

- **The end.** A check stores the end of the last damaged span, and the repair ends once a round passed the end. An end at the first damaged row loses the later ones (`models/repair-mutant-end.cfg`, and `models/bytes-mutant-end.cfg` for a repair of the device). A floor without an end, from an older version, runs up to the newest row. Each model of today's code takes both kinds.
- **The flag that the files are offered.** The uploader stores its marks first, and the flag follows. In the other order, a stop between the two forgets the files (`models/repair-mutant-flag.cfg`).

### 8. Rows that the cloud does not keep kept a sync going, or stopped a device

A device that missed an edit offers its older version of the row in every round, and the cloud keeps the newer one. The cloud's position then never reaches the row. `RepeatedRows.tla` shows three faults and the rule of the code today. `repeated-rows.test.ts` and `stuck-rows.test.ts` in `packages/sync-engine/__tests__` show the same on the real engine.

- One sync sent the row in every round while a file did not download, and never ended (`repeat-finding-loop`).
- A guard stopped every row of the device after three finished syncs, so no new row reached the cloud (`repeat-finding-author`).
- The guard did not count syncs beside a file that does not download, so each of them sent the row again (`repeat-finding-file`).
- The first version of the rule counted a sync as vain also when the repeated rows of another writer took the place of a new row, so the new row stayed on the device (`repeat-mutant-counts`).

Now the repeated rows wait, and a newer row takes them along. Behind a full page of them, the device goes on after three syncs in vain, and never behind a page that the cloud refused by name. The last of the three syncs counts only when it sent the writer's newest row.

The next page behind it can be new to the cloud. The device sends such a page a second time when the cloud's position did not move, and only then goes on. Without the second push, one lost push hid the page (`repeat-mutant-behind`).

The rule has a limit in a cloud that loses pushes without a word and then keeps a later page. Four lost pushes over three syncs hide the first page (`repeat-limit-drops`), and two in a row hide a page behind a stuck one (`repeat-limit-behind`). "Check now" brings the rows back, and a restart does not. Three lost pushes of the first page hide nothing (`repeat-fixed-drops`), nor does one behind it (`repeat-fixed-behind`).

### Does anything heal these?

Not automatically. `verify()` compares per-bucket row counts across records and labels, and on the right device it repairs findings 1, 2 and 6: on the writer for a label the cloud lacks, and on the reader for a label a second device lacks. However, it runs only when someone presses the button in the admin UI (`sync-supervisor.ts` says "on request only", with no timer), and no app calls it. Finding 3 is invisible to it, because both sides hold the same number of rows. In findings 1, 2 and 6, `sync()` returned `complete: true` and logs nothing.

### What passes

`FIXES.md` proposes fixes and the order to make them in. In brief, these are guarded writes (`GuardedWrite = TRUE`), merged per-author apply order (`MergedApply = TRUE`), and one of two ways of keeping an HLC whole. The simpler, one transaction per HLC (`ApplyUnit = "timestamp"`), does not fit DSQL's 3,000-row transaction cap as `setLabels` stands. The other is deferred coverage: rows commit one at a time, coverage is raised once a whole HLC has been applied, and the cloud's scans never ship a row above its own coverage (`ApplyUnit = "deferred"`). Every `fixed-*` and `deferred-*` model passes; `mutant-nocap` shows that the scan cap is needed as well as the deferred raise.

The apply failures do not open a new window on the cloud. A halt keeps a contiguous prefix of the author's run, as a crash does, and leaves the other authors alone (`halt-relay`, `halt-crash`). The device applying one row at a time is safe too, with crashes (`rows-concurrent`) and with a failed row whose HLC is its own (`rows-fail`). `witness-converged-after-failures` shows that every device can still converge after a refusal on each side.

Fixes A, B, E and F are implemented, and the tests for findings 1, 3, 4 and 6 are ordinary ones. Fix C is a proposal checked against the model: the two tests for finding 2 are still `it.fails`, and they will start failing, as a prompt to remove `.fails`, once it is made. The models with `BOUND` in `gen-models.sh` describe the code as it stands. `merged-crash` and `merged-concurrent` are the smallest of them, and pass because every HLC in them is a single row.

## Results

`./check-all.sh` compares each model's verdict with `expected.txt`. Every `pass` row is exhaustive: TLC explored every reachable state.

| Model                            | Shape                                                                       | Expected and got | Distinct states | Depth |
| -------------------------------- | --------------------------------------------------------------------------- | ---------------- | --------------- | ----- |
| finding-crash                    | records then labels, guarded writes, 1 crash                                | CloudNoLoss      | 349             | 13    |
| finding-concurrent               | records then labels, guarded writes, 2 devices                              | DeviceNoGap      | 464             | 10    |
| merged-crash                     | the code today: merged, one statement per row, scans under the bound; crash | pass             | 1,102           | 24    |
| merged-concurrent                | as above, 2 devices                                                         | pass             | 7,794           | 38    |
| finding-batch-crash              | batch of 2 sharing an HLC, guarded writes, 1 crash                          | CloudNoLoss      | 96              | 11    |
| finding-batch-concurrent         | batch of 2 sharing an HLC, guarded writes, 2 devices                        | DeviceNoGap      | 153             | 12    |
| finding-lww-race                 | read-then-write LWW before fix A, 2 writers, one key                        | CloudNoLoss      | 721             | 13    |
| fixed-crash                      | guarded, merged, one transaction per HLC; 1 crash                           | pass             | 404             | 14    |
| fixed-concurrent                 | as above, 2 devices                                                         | pass             | 1,435           | 22    |
| fixed-batches                    | 3 records, batches of 2, 1 crash                                            | pass             | 174,688         | 20    |
| fixed-labelbatch                 | 2 devices, label batch, Limit 1, 1 crash                                    | pass             | 36,102          | 25    |
| fixed-two-writers                | 2 writers, 2 records + 1 label, Limit 1, 1 crash                            | pass             | 1,294,812       | 33    |
| fixed-hlc-skew                   | 2 writers, HLCs not in real-time order                                      | pass             | 381,993         | 33    |
| fixed-relay                      | 2 writers, batches, Limit 2, 1 crash                                        | pass             | 11,432,190      | 33    |
| deferred-crash                   | guarded, merged, deferred coverage; 1 crash                                 | pass             | 582             | 17    |
| deferred-concurrent              | as above, 2 devices                                                         | pass             | 1,657           | 24    |
| deferred-batch-crash             | batch of 2, 1 crash                                                         | pass             | 120             | 14    |
| deferred-batch-concurrent        | batch of 2, 2 devices                                                       | pass             | 246             | 19    |
| deferred-batches                 | 3 records, batches of 2, 1 crash                                            | pass             | 315,125         | 27    |
| deferred-labelbatch              | 2 devices, label batch, Limit 1, 1 crash                                    | pass             | 56,814          | 29    |
| deferred-two-writers             | 2 writers, Limit 1, 1 crash                                                 | pass             | 2,109,054       | 36    |
| deferred-relay                   | 2 writers, batches, Limit 2                                                 | pass             | 4,411,065       | 38    |
| halt-relay                       | the code today; 2 writers, Limit 2, the cloud halts one author              | pass             | 1,193,105       | 57    |
| halt-crash                       | as above with Limit 1 and 1 crash                                           | pass             | 6,518,414       | 60    |
| rows-concurrent                  | the code today: the device applies row by row; 2 writers, 1 crash           | pass             | 9,710,258       | 70    |
| rows-fail                        | as above, the device fails one row                                          | pass             | 3,316,791       | 71    |
| rows-fail-record-batch           | before fix E: a record and its labels under one HLC; a record fails         | pass             | 118,831         | 45    |
| finding-device-batch             | before fix E: a label batch, and a label fails on the device                | DeviceNoGap      | 603             | 16    |
| fixed-device-batch               | the code today: as above with fix E                                         | pass             | 1,544           | 33    |
| fixed-device-wide                | fix E; 2 writers, label batches, 1 crash                                    | pass             | 3,304,535       | 47    |
| finding-scan-cloud               | before fix F: the cloud reads one table after the other, 2 devices          | DeviceNoGap      | 859             | 11    |
| finding-scan-device              | before fix F: a device reads one table after the other                      | CloudNoLoss      | 145             | 12    |
| bound-cloud                      | fix F on the cloud alone, 2 devices                                         | pass             | 3,944           | 32    |
| bound-device                     | fix F on the device alone                                                   | pass             | 271             | 17    |
| bound-crash                      | fix F on both sides, as in the code today; 1 crash                          | pass             | 35,581          | 38    |
| bound-writers                    | fix F on the cloud alone, 2 writers, 2 records + 1 label, Limit 2           | pass             | 1,008,445       | 44    |
| bound-relay                      | as above, 2 writers, Limit 2                                                | pass             | 597,385         | 52    |
| bound-limit1                     | as above, 2 writers, Limit 1, 1 crash                                       | pass             | 3,259,926       | 57    |
| bound-hlc-skew                   | as above, 2 writers, HLCs not in real-time order                            | pass             | 2,186,305       | 52    |
| bound-rows-fail                  | as above, rows fail on the device and in the cloud                          | pass             | 551,722         | 73    |
| finding-batch-bound              | the code today: fix F, and a batch of 2 sharing an HLC                      | DeviceNoGap      | 468             | 13    |
| finding-scan-deferred            | deferred coverage, the cloud reads one table after the other                | DeviceNoGap      | 1,181           | 13    |
| deferred-bound                   | deferred coverage and fix F, label batch, 1 crash                           | pass             | 397,966         | 46    |
| mutant-nocap                     | deferred coverage without the scan cap                                      | DeviceNoGap      | 170             | 11    |
| mutant-notrim                    | `collectSince` without the HLC-boundary trim                                | CloudNoLoss      | 188             | 10    |
| mutant-split                     | `cutRound` cutting items, not whole timestamps                              | CloudNoLoss      | 170             | 9     |
| mutant-perstream                 | ceiling per stream instead of the minimum                                   | CloudNoLoss      | 15,912          | 9     |
| witness-relayed-label            | a device holds another device's label                                       | reached          | 14,038          | 9     |
| witness-truncated                | a round ships less than it owes                                             | reached          | 399             | 5     |
| witness-batch                    | a batch arrives whole on another device                                     | reached          | 2,086           | 8     |
| witness-crash                    | a crash happens                                                             | reached          | 486             | 5     |
| witness-converged                | every write done, everyone holds the same rows                              | reached          | 20,334          | 10    |
| witness-halt                     | the cloud halts an author                                                   | reached          | 350             | 6     |
| witness-device-fail              | a row fails on a device                                                     | reached          | 3,824           | 9     |
| witness-converged-bound          | as witness-converged, with fix F and Limit 1                                | reached          | 137,740         | 17    |
| witness-converged-after-failures | as witness-converged, after a halt and a device failure                     | reached          | 9,706           | 16    |
| bytes-full-rounds                | `BytesWatermark`: full rounds, upgrade, 1 crash, 1 repair                   | pass             | 66,238          | 33    |
| bytes-rows-only                  | the code today: and rows-only rounds, 2 crashes, a failed scan, three rows  | pass             | 370,143         | 40    |
| bytes-rows-only-wide             | as above, four rows                                                         | pass             | 2,219,358       | 43    |
| bytes-finding-scan-seed          | a failed scan saves nothing; no bytes watermark yet                         | NoFileForgotten  | 87              | 6     |
| bytes-finding-scan-floor         | a failed scan saves nothing; during a repair                                | NoFileForgotten  | 264             | 5     |
| bytes-mutant-noseed              | a rows-only round does not save a missing bytes watermark                   | NoFileForgotten  | 98              | 6     |
| bytes-mutant-nofloor             | a rows-only round does not lower to the repair floor                        | NoFileForgotten  | 7,332           | 14    |
| bytes-mutant-end                 | a repair ends at the first damaged row                                      | NoRowForgotten   | about 32,000    | 19    |
| bytes-mutant-join                | a second check moves the floor of a repair under way                        | NoFileForgotten  | about 30,000    | 15    |
| bytes-witness-owed               | every row held, a file owed, after a rows-only round                        | reached          | 2,423           | 13    |
| bytes-witness-all                | every file held after rounds ending rows-only                               | reached          | 5,721           | 25    |
| bytes-witness-repaired           | a repair finished with files still owed                                     | reached          | about 24,000    | 19    |
| bytes-witness-end                | a repair ends before the newest row                                         | reached          | 6,914           | 14    |
| repair-finding-wait              | `OutboundRepair`: the floor waits for the cloud's bytes watermark           | RepairEnds       | 1,069           | -     |
| repair-finding-owed              | the floor waits for files that the device owes                              | RepairEnds       | 10,710          | -     |
| repair-finding-file              | the uploader reads again only after a drop of the watermark                 | NoFileForgotten  | 4,610           | 15    |
| repair-finding-single            | single rounds do not have the uploader read again                           | NoFileForgotten  | 3,778           | 15    |
| repair-fixed                     | the code today: 1 loss, 1 stop, single rounds, two rows per request         | pass             | 169,811         | 43    |
| repair-fixed-ends                | as above, one row per request, and every repair ends                        | pass             | 55,963          | 49    |
| repair-fixed-two                 | as repair-fixed, 2 losses, 2 stops, a file for every row                    | pass             | 10,906,849      | 65    |
| repair-mutant-early              | the floor ends after the first round that pushes                            | NoRowForgotten   | 1,578           | 31    |
| repair-mutant-end                | a repair ends at the first damaged row                                      | NoRowForgotten   | 2,685           | 32    |
| repair-mutant-flag               | the flag is stored before the uploader's marks                              | NoFileForgotten  | about 38,000    | 18    |
| repair-witness-second            | two losses, both repaired                                                   | reached          | 1,540           | 21    |
| repair-witness-file              | a repair finished with its file still owed                                  | reached          | about 23,000    | 20    |
| repair-witness-end               | a repair ends before the newest row                                         | reached          | 492             | 21    |
| repair-refused                   | a row that the cloud never takes, 1 stop, and every repair ends             | pass             | 76,499          | 52    |
| repair-away                      | the cloud goes away and comes back, twice                                   | pass             | 44,770          | 47    |
| repair-finding-refused           | a refused repair never ends                                                 | RepairEnds       | 2,742           | -     |
| repair-mutant-away               | an outage counts as a refusal                                               | NoRowForgotten   | 2,323           | 22    |
| repair-witness-gives-up          | a refused repair ended, and the new rows went out                           | reached          | 2,210           | 28    |
| repeat-finding-author            | `RepeatedRows`: the guard before, which stops a writer                      | NewRowsArrive    | 79              | -     |
| repeat-finding-loop              | the guard before, without a limit inside one sync                           | SyncsEnd         | 51              | -     |
| repeat-finding-file              | the guard before, beside a file that never downloads                        | VainRoundsEnd    | 111             | 19    |
| repeat-fixed                     | the code today: rows to pull, 1 restart                                     | pass             | 1,420           | 20    |
| repeat-fixed-file                | as above, beside a file that never downloads                                | pass             | 871             | 20    |
| repeat-fixed-pages               | three repeated rows, one row per request                                    | pass             | 1,500           | 29    |
| repeat-fixed-writers             | two writers, one row per request                                            | pass             | 4,361           | 43    |
| repeat-fixed-refused             | the cloud refuses the writer by name, once                                  | pass             | 4,183           | 34    |
| repeat-fixed-refused-twice       | as above, twice                                                             | pass             | 11,497          | 38    |
| repeat-fixed-drops               | the cloud loses 3 pushes without a word                                     | pass             | 463             | 19    |
| repeat-limit-drops               | the cloud loses 4 pushes: a known limit                                     | NoRowHidden      | 331             | 13    |
| repeat-fixed-behind              | a missed edit, and the cloud loses 1 push                                   | pass             | 492             | 19    |
| repeat-limit-behind              | a missed edit, and the cloud loses 2 pushes: a known limit                  | NoRowHidden      | 621             | 15    |
| repeat-mutant-behind             | a page behind a stuck one goes out once                                     | NoRowHidden      | 357             | 14    |
| repeat-mutant-walk               | the device goes on behind a page at once                                    | NoRowHidden      | 58              | 7     |
| repeat-mutant-refused            | the device goes on behind a refused page                                    | NoRowHidden      | 1,641           | 16    |
| repeat-mutant-counts             | a sync counts without the newest row                                        | NewRowsArrive    | 4,042           | -     |
| repeat-mutant-whole              | no sync counts without the newest row                                       | OffersEnd        | 59              | 17    |
| repeat-mutant-room               | rows without a place always keep a sync going                               | SyncsEnd         | 100             | -     |
| repeat-witness-walk              | a new row lands behind a repeated page                                      | reached          | 97              | 16    |
| repeat-witness-rest              | rows rest after three syncs in vain                                         | reached          | 63              | 12    |

The mutants show the model catches the rules the code's comments call load-bearing. The witnesses show the interesting states are reachable, so a clean run is not a vacuous one.

## Invariants

- **DeviceNoGap.** A device's rows watermark never claims a version it lacks. The cloud ships author `a`'s rows only above that watermark, so a claimed-but-missing version is never offered again. A version that a newer, unclaimed version of the same key supersedes is exempt.
- **CloudNoLoss.** The cloud lacks a version only while something will still bring it: a shipment in flight, or a device that holds an equal or newer version and does not believe the cloud has it.
- **CloudCoverageHonestAtRest.** With nothing in flight, the cloud's coverage claims no version it lacks, apart from superseded ones. This is not a loss in itself. It is the window both findings come through, and it fails first whenever either loss is possible, so the finding and mutant models leave it out to show the loss itself.

- **QuietRoundShips.** A side that owes rows ships at least one in a round during which nobody writes, so the bound of fix F holds no row back for good. The models `bound-cloud`, `bound-device`, `bound-crash` and `bound-writers` check it. A table left out of the marks breaks it, and breaks none of the invariants above.
- **NoFileForgotten** (`BytesWatermark.tla`). A row held without its file sits above where a later full round starts looking. The rows watermark has passed the row, so nothing else remembers the file.
- **NoRowForgotten** (`OutboundRepair.tla`). A lost row that a check has seen, or that its damaged spans cover, is in the cloud, or lies above the armed floor or the cloud's rows watermark, where a later round sends it.
- **NoRowForgotten** (`BytesWatermark.tla`). A lost row that the armed repair covers is back on the device, or lies above the position that the device advertises. A row that the device loses behind the repair waits for the next check.
- **NoFileForgotten** (`OutboundRepair.tla`). The file of a repaired row is in the cloud, or the upload queue, discovery or the cloud's own walk still leads to it.
- **NoRowHidden** (`RepeatedRows.tla`). The cloud's position lies above no row that the cloud lacks in every version.
- **VainRoundsEnd** (`RepeatedRows.tla`). Rounds that only repeat rows come to an end until something changes.
- **OffersEnd** (`RepeatedRows.tla`). While the cloud refuses no writer by name and no row of a writer lands, the device stops sending the writer's rows after a bounded number of syncs. Beside a refused writer there is no bound: in slow rounds with full requests, the refused rows can take the last place of each sync.
- **NewRowsArrive** and **SyncsEnd** (`RepeatedRows.tla`), two liveness properties. Every new row reaches the cloud, and every sync ends. They assume weak fairness for the steps of a sync, and for a cloud that refused a writer's rows to take them again.
- **RepairEnds** (`OutboundRepair.tla`), a liveness property. Every armed repair ends. It assumes weak fairness for the steps of a sync alone: a step that stays possible happens. Uploads get no fairness, so any upload may fail for ever. Stops and losses are bounded.

Convergence is not checked as a liveness property. `witness-converged` shows that convergence is reachable, not that it is guaranteed.

## Action-to-code map

| Action                                 | Code                                                                                                                                                                                                                                          |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Write(n, S, t)`                       | An app write, e.g. `sdk.setLabels`: one `clock.now()` for the whole batch. The HLC is above everything the device holds, because every applied row went through `clock.receive`.                                                              |
| `Scan`, `Collect`                      | `collectSince`, `planNodeScans`, `trimToHlcBoundary` in `storage-adapter/src/database/since-queries.ts`                                                                                                                                       |
| `Ceiling`, `Eligible`                  | `computeCeilings` in `sync-engine/src/round-cut.ts`                                                                                                                                                                                           |
| `Cut`                                  | `cutRound` in `round-cut.ts`                                                                                                                                                                                                                  |
| `Start(n, push)`                       | `exchange()` in `sync-engine/src/sync-engine.ts`, outbound half; the pull-first round is `exchange({ push: false })` in `sync()`                                                                                                              |
| `CloudRead(n)`, `CloudWrite(n)`        | `in-process-transport.ts`, step 1, before fix A: `get` / `getLabel`, the LWW comparison, then `put` / `putLabel`, each its own DSQL transaction; the coverage raise is `buildWatermarkRaises` in `storage-aurora-dsql/src/node-watermarks.ts` |
| `CloudApply(n)`                        | The same apply with the comparison inside the write (fix A), optionally one transaction per HLC (`ApplyUnit = "timestamp"`)                                                                                                                   |
| `CloudRaise(n)`                        | Proposed fix C2: the deferred coverage raise after an HLC's last row                                                                                                                                                                          |
| `DeviceMarks(n)` to `DeviceScanLab(n)` | `exchange()`, outbound half, one read at a time: `scanBound` over the marks of all tables, the scans in their order, and `cutRound` with the bound                                                                                            |
| `CloudMarks(n)` to `CloudScanLab(n)`   | `in-process-transport.ts`, steps 2 to 4, one read at a time. On DSQL the coverage report comes from the marks, which the store keeps                                                                                                          |
| `CloudRespond(n)`                      | The same steps 2 to 4 at one moment, for the models with `CloudScan = "atomic"`                                                                                                                                                               |
| `Crash(n)`                             | A Lambda timeout, or a response lost on the way back                                                                                                                                                                                          |
| `CloudHalt(n)`                         | `in-process-transport.ts`, step 1: an app row that fails, or names an unknown app, halts its author (`haltedAuthors`). The model lets any row halt, which admits more behaviours than the code has                                            |
| `ReceiveStart(n)` to `ReceiveEnd(n)`   | `exchange()`, inbound half, row by row (`DeviceApply = "rows"`): the merged per-author sort, one guarded write per row, `markBroken` and `continue` for a row that fails, then `ownSafeAdvance` and the watermark writes                      |
| `Receive(n)`                           | `exchange()`, inbound half, as one step (`DeviceApply = "atomic"`): LWW apply, `ownSafeAdvance` into `setWatermarks`, and the authoritative replace into `setPeerWatermarks`                                                                  |

`OutboundRepair.tla` has its own actions:

| Action                               | Code                                                                                                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Check`                              | `verify()` in `sync-engine.ts`: `armRepairFloors` and `setRepairFloors`                                                                                |
| `Start`                              | `sync()`, whose first round only pulls, or a single `exchange()` that pushes                                                                           |
| `Tell`, `StoreFlag`, `FirstLook`     | `offerRepairFiles` at the start of a round: `uploads.readAgain`, the stored flag `offered`, and `uploads.afterExchange(null)`, which runs beside them  |
| `Exchange`                           | One `exchange()` with the cloud's apply and `walkByteCoverage` in `in-process-transport.ts`                                                            |
| `Refuse`, `Silent`, `Again`          | The `catch` around the push in `exchangeRound()`: the cloud's own error (`SyncRefusedError`), any other failure, and the same round without the repair |
| `SaveBytes`, `SaveRows`, `SaveFloor` | `savePeerByteWatermarks`, `setPeerWatermarks` and `setRepairFloors` in `exchange()`                                                                    |
| `Look`                               | `reconcile` and `checkPins` in `uploader.ts`                                                                                                           |
| `Discover`, `Upload(t)`              | `discoverPage`, `presignNext` and `transfer` in `uploader.ts`                                                                                          |
| `Stop`                               | The device stops, or an answer gets lost on the way back                                                                                               |

`RepeatedRows.tla` has its own actions:

| Action           | Code                                                                                                                                |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `Start`          | `sync()` in `sync-engine.ts`, which clears `passed` and the shipments of the last sync                                              |
| `Round`          | `waits`, the cut, and the loop over `shippedHighWater` in `exchangeRound()`: the attempt of each author, and `passed` behind a page |
| `End`            | `judgeAttempts` at the end of `sync()`. For the guard before, `strikes` stands for the count of finished syncs                      |
| `Restart`        | A new engine over the same stores, or `verify()`, which clears `shippedInVain`                                                      |
| `Refuse`, `Heal` | `haltedAuthors` in the cloud's answer                                                                                               |

## What is not modelled

- App-syncable tables. A third stream would behave like the label stream; the responder merges it into the same per-author order. Its rows can fail on a device, which labels cannot, but each app write takes its own HLC.
- Byte budgets. Rows cost 0 bytes in both cuts.
- Digests. `OutboundRepair.tla` models outbound repair floors, the uploader and the responder's bytes watermark, for one device and one author. It leaves out halted authors, a refused new row, files kept out of the cloud, a file lost without its row, and discovery in several pages. `uploader.test.ts` covers a floor that arrives while discovery reads a page, and a second reading over several pages. `BytesWatermark.tla` models the requester's bytes watermark and inbound repair floor, for one device and one author, with rows-only rounds (`downloadFiles: false`) and a crash between any two saves. It leaves out residency declines and tombstones.
- `coverageComplete = false`. `RepeatedRows.tla` models the rows that wait (`refusedAuthors`) for one device, and leaves out repairs, lost answers, single rounds and the way that a scan shares its places among the writers, which `repeated-rows.test.ts` and `stuck-rows.test.ts` cover. What the requester does with `haltedAuthors` (it reports the round incomplete) does not affect safety, so it is left out.
- The cloud authoring rows itself (`keepLiveOnTombstone`, stand-in slots).
- Deletion. A tombstone is just another LWW version here. The rule that the user's last deletion, addition or restore wins, and the new change time that such a merge gives, live in `sync-engine/src/merge-record.ts`; `deletion-model.test.ts` runs every history of up to four steps on one record, and checks that every side ends in the last action and that nothing is sent afterwards.
- Hard deletes of cloud rows.

- The marks of the tables, read one table at a time. The model reads them at one moment. The code merges the highest one per writer from several reads, all before the first scan, which is as safe while each store takes in one writer's rows in the order of their times.
- A store that takes in one writer's rows out of order. The bound rests on that order, and `finding-batch-bound` shows the one known exception: a batch with one HLC that lands in two statements (finding 2).
- Marks that do not read. The code then ships nothing, or fails the exchange.
- How long a dropped row waits. The model has no time, so it shows that the row can still arrive and not when.

## Running

You need Java 11 or later and `tla2tools.jar`. Set `TLA2TOOLS` to the jar's path, or put the jar beside these files; it is gitignored.

```sh
./gen-models.sh                       # regenerate models/*.cfg from the table in the script
./check-all.sh                        # every model, compared with expected.txt (about 40 minutes with two workers)
QUICK=1 ./check-all.sh                # only the models tiered "quick" (about two minutes with two workers)
./check-all.sh fixed                  # only the models whose name contains "fixed"
./run.sh models/finding-crash.cfg     # one model, with TLC's full trace
```

Full TLC output for each model is written to `traces/<name>.out`, which is gitignored.

CI runs the quick tier on every pull request (the `exchange-round-model` job in `.github/workflows/ci.yml`), with a `tla2tools.jar` pinned by version and checksum. The models tiered "slow" in `expected.txt` cover the same mechanisms on larger configurations, and are left to a manual run.

To change the protocol, change the code and this spec together. Then rerun `./check-all.sh`, and turn any new counterexample into a test beside `exchange-round-findings.test.ts`.
