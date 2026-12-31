# Exchange round: TLA+ model

A model of the Drive channel's `/sync/exchange` round, checked exhaustively with TLC over small configurations. It checks the rule `round-cut.ts` states:

> What you ship must be a contiguous prefix, in HLC order, per author, across everything the coverage watermark covers.

The model checks that rule end to end. It covers the requester's scan and cut, the cloud's apply on DSQL, the cloud's own scan and cut, the coverage report, and the requester's watermark updates. Rounds from several devices interleave on the cloud, and the cloud can die or lose its response at any point. Either side can refuse a row: the cloud halts that row's author for the round and carries on with the others, and the device carries on past the row and holds that author's watermark below it. The device can also apply a response one row at a time, with its own writes and a crash landing in between.

## Findings

Findings 1 to 3 are in the responder's apply (`in-process-transport.ts`, step 1), which is also the cloud's code path (`cloud-data-server/src/api-handler.ts` builds the same transport). Finding 4 is in the requester's, and no path in the code reached it. Finding 6 is in the scans of both sides. Each has been reproduced against the real engine and responder in `packages/sync-engine/__tests__/exchange-round-findings.test.ts`, and an independent review of the code found no mechanism that prevents or automatically repairs them. Findings 1, 3, 4 and 6 are now fixed (fixes B, A, E and F in `FIXES.md`). Finding 2 is fixed in the responder (fix C), and remains where a side stores its own deletion or restore.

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

A batch shares one HLC: `sdk.setLabels` takes a single `clock.now()` for the whole call, however many rows it writes. Before fix C, the responder wrote the batch one row per transaction, and after the first row landed, coverage claimed the whole timestamp. A crash or a concurrent reader in that window loses the rest of the batch, by the same two routes as above (`models/finding-batch-crash.cfg`, `CloudNoLoss`; `models/finding-batch-concurrent.cfg`, `DeviceNoGap`). This happened without any record in the shipment, and it survived the merged order of fix B.

The responder now stores the records and labels of one HLC in one transaction (`store-change.ts`). A change above 2,500 rows, or above the 10 MB that a transaction takes, lands in parts, and the last part raises the marks. A transaction that the database refuses for its size stores nothing, so the models leave it out. The models `one-cloud`, `one-crash` and `one-writers` hold the one transaction, and `deferred-bound` holds the parts. Consecutive changes of one writer share a transaction. No model holds this, because the shared transaction equals several steps of `one-cloud` with nothing in between, and a stop inside it equals a stop ahead of the first. The cloud reads its copies of all the photos ahead of that transaction. A group holds each photo once, so no change in it alters the copy of another one. `CloudRows.tla` settles a record in one step, and the guard of the write keeps that true: the whole group fails when another writer changed one of its written photos after the read. A photo that needs no write has no guard, because the cloud's copy only gets newer. Its metadata is the exception, and no model holds it: when another device deletes the photo after the read, the metadata row comes back to life under the deleted photo. The last transaction raises the marks to the time of the change in each of its tables, whichever try stored the rows, and never to the time of another writer. `cloudrows-parts` holds this rule. Two models hold rules that lose rows. In `cloudrows-finding-few`, the cloud stops between the parts, and the repeat leaves the record's mark low. In `cloudrows-finding-many`, one device pushes between two parts of another device's change, raises the other device's mark, and never gets the rest.

`cutRound` and `collectSince` already treat one HLC as indivisible on the sending side, for this very reason. The apply on the receiving side now does the same.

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

A device that missed an edit offers its older version of the row in every round, and the cloud keeps the newer one. The cloud's position then never reaches the row. `RepeatedRows.tla` shows three faults of the code before, and the rules of the code today. `winning-answer.test.ts`, `stuck-rows.test.ts` and `repeated-rows.test.ts` in `packages/sync-engine/__tests__` show the same on the real engine.

- One sync sent the row in every round while a file did not download, and never ended (`repeat-finding-loop`).
- A guard stopped every row of the device after three finished syncs, so no new row reached the cloud (`repeat-finding-author`).
- The guard did not count syncs beside a file that does not download, so each of them sent the row again (`repeat-finding-file`).

Now the cloud answers a push with the version that won, and the device stores it. An older version goes out once, and once more for an answer that left a version out (`SentOnce`). The position that the cloud reports stops below the first row whose version found no place in the answer (`repeat-answer-left`, and `repeat-mutant-lowered` without the rule).

Two promises rank above every missed edit: the device's own new rows go out (`NewRowsArrive`), and each sync ends (`SyncsEnd`). Both hold when no answer ever has room (`repeat-promise-full`), and also when any number of answers gets lost (`repeat-promise-lost`).

Rows still repeat with an older cloud, or when the device cannot store the version. Such rows wait after three syncs in vain, and a newer row of the writer takes them along.

These limits remain, and "Check now" ends each:

- The cloud stored the older version before the edit. The cloud's position never falls, so it covers the older version, and the device offers nothing. The model starts with older versions that the cloud never stored.
- Two answers in a row leave out the first version that the writer still lacks (`repeat-limit-left`).
- An answer gets lost after the cloud took a newer row of the writer (`repeat-limit-lost`).
- A sync stops between an answer that left a version out and the next push (`repeat-limit-stop`). The next sync asks for the cloud's true position.
- Stuck rows fill the places that a scan gives to their writer. A new row behind them waits (`repeat-limit-pages`).

### 9. An answer above what the cloud can send was lost each time

The cloud cut its answer by the number of rows alone. An answer of long rows passed the 6 MB that the function can send, so the device got nothing, kept its positions, and asked for the same rows again. `answer-size.test.ts` in `packages/storage-aurora-dsql/__tests__/integration/` replays it on the real engine. No row is lost for good, so `DeviceNoGap` and `CloudNoLoss` stay silent. `models/finding-answer-size.cfg` shows the round that repeats for ever, with progress as a property (`EveryRowArrives`).

The answer now has a limit in bytes beside the one in rows. The cloud measures the rows of an app table, cuts, loads what the cut chose, and cuts again by the bytes of the loaded rows. Other devices write between these reads. The models `answer-*` check the rules of these steps:

- A time that is larger than the limit travels by itself (`answer-mutant-first` stops without the rule).
- The second cut keeps the limit, because the first one knows only the sizes from the database, and no size of a record or a label (`answer-mutant-second` stops).
- A table that does not measure or load holds back its own writers. The rows of other writers arrive although the table fails for ever (`answer-down`, and `answer-mutant-hold` without the rule). An answer that ignores the failure loses a row (`answer-mutant-measure`, `answer-mutant-load`).
- A measuring that stops early names the last time that it read (`answer-mutant-ceiling` loses a row).
- The load reads a range of times, so it brings every row of a time that the measuring divided (`answer-mutant-time` loses a row). The range ends at the last chosen time (`answer-mutant-end` loses a row that landed meanwhile).
- The answer says that more waits when either cut held a row back (`answer-mutant-more`).

### 10. A request above what the cloud takes was refused each time

A device cut its request by the number of rows alone. The gateway in front of the cloud's function refuses a request above 6 MB with the status 413, and the cloud stores nothing of it. The device kept its positions and sent the same request at each sync, so nothing left it (`models/finding-request-size.cfg`). `request-size.test.ts` in `packages/storage-aurora-dsql/__tests__/integration/` replays it on the real engine.

The request now has the same limit in bytes as the answer. The models `request-*` check its rules:

- A time that is larger than the limit travels by itself (`request-mutant-first`).
- A record counts with its metadata (`request-mutant-metadata`).
- A time never travels in parts (`request-mutant-time`).
- A refused request moves no position (`request-mutant-sent`).

**A row that is too large for every request** still waits. The models say which changes wait with it (`AllButBehindArrive`):

- The changes that the same device stored before the row leave. Before the limit, they shared a request with the row and stayed (`finding-request-huge`).
- The changes that the device stored later in the same channel wait, and so do changes of the same time. The cut must not skip the row, because the cloud's mark would pass it (`request-mutant-skip`).
- The device goes on to receive changes, and the changes of other devices arrive everywhere.
- A shorter version of the row ends the wait (`request-witness-shortened`). When the large version replaced one that never left, the older one is gone.
- The deletion of the row does not end the wait. A deletion keeps the texts of the row, so it is too large as well (`finding-request-delete`, STA-639).

`OutboundRepair.tla` puts such a row beside a repair (`repair-large`). A row that the cloud lost comes back, because the rows before the large one have a request of their own (`repair-finding-size` without the limit). A check judges beside the large row, because a 413 counts as the cloud's answer to the push (`repair-finding-outage` with a 413 as an outage).

A repair ends beside the large row. After some refusals the row stands still, and a round with a repair then leaves it out. Without that rule, two repairs would stay until the row gets shorter, and each sync would send them again:

- A repair without an end, which an older version stored (`repair-large-end`, and `repair-mutant-still-end` without the rule).
- A repair that the cloud never takes. Its count grows only when the round without the repair succeeds, and that round would hold the large row (`repair-large-refused`, and `repair-mutant-still-refused` without the rule).

`request-size.test.ts` replays both on the real engine. A phone or a browser copy counts the tries in memory, so a device that restarts before every sync keeps such a repair until the row gets shorter.

One limit remains:

- A proxy that answers 413 for a while ends a repair, although the cloud never saw the request (`repair-limit-proxy`). The row waits for a later check. A 413 that counts as an outage keeps the repair (`repair-proxy-outage`), and then no check judges beside a large row.

### 11. A file that goes up at once, beside the queue

A person who makes a public link in Photos on the phone waits for the photo's small previews. The phone sends these files at once, on any network, and an ordinary sync sends the rows. The models found no fault in this step.

The immediate sending reads a row, asks the cloud and sends the file later. `OutboundRepair.tla` lets everything else happen in between: a round, an upload of the same file, a loss and its repair, a stop, a change of the row, and its deletion (`repair-now`, `repair-now-ends`, `repair-now-change`, `repair-now-delete`). `repair-now-away` adds a cloud that goes away and a row that the cloud never takes, and `repair-now-large` a row that is too large. Four rules keep the step safe, and a model without each of them fails:

- The queue keeps the file until the cloud says that it holds the file. Otherwise a sending that fails loses the file of a repaired row (`repair-mutant-now-drops`).
- The uploader's cursor stays where it is. Otherwise a second reading for a repair skips the earlier files (`repair-mutant-now-passes`).
- The rows go with an ordinary round, which sends the earlier rows too. A row that travels alone lifts the cloud's mark over the earlier ones (`repair-mutant-now-alone`).
- Each version of a file has its own key, made from its content. Otherwise an old version that arrives late replaces the newer one (`repair-mutant-now-overwrites`).

A photo can be deleted while its preview is on the way. The file then arrives after the deletion (`repair-witness-now-change`). The deletion stands, and `reaper.ts` removes the file after the time in the trash.

### Does anything heal these?

Not automatically. `verify()` compares per-bucket row counts across records and labels, and on the right device it repairs findings 1, 2 and 6: on the writer for a label the cloud lacks, and on the reader for a label a second device lacks. However, it runs only when someone presses the button in the admin UI (`sync-supervisor.ts` says "on request only", with no timer), and no app calls it. Finding 3 is invisible to it, because both sides hold the same number of rows. In findings 1, 2 and 6, `sync()` returned `complete: true` and logs nothing.

### What passes

`FIXES.md` proposes fixes and the order to make them in. In brief, these are guarded writes (`GuardedWrite = TRUE`), merged per-author apply order (`MergedApply = TRUE`), and one of two ways of keeping an HLC whole. The simpler is one transaction per HLC (`ApplyUnit = "timestamp"`). The other is deferred coverage, for a change above DSQL's 3,000-row transaction cap: rows commit one at a time, coverage is raised once a whole HLC has been applied, and the cloud's scans never ship a row above its own coverage (`ApplyUnit = "deferred"`). Every `fixed-*` and `deferred-*` model passes; `mutant-nocap` shows that the scan cap is needed as well as the deferred raise.

The apply failures do not open a new window on the cloud. A halt keeps a contiguous prefix of the author's run, as a crash does, and leaves the other authors alone (`halt-relay`, `halt-crash`). The device applying one row at a time is safe too, with crashes (`rows-concurrent`) and with a failed row whose HLC is its own (`rows-fail`). `witness-converged-after-failures` shows that every device can still converge after a refusal on each side.

Fixes A, B, C, E and F are implemented, and the tests for all findings are ordinary ones. The writes that a side makes itself, such as a deletion or a restore, take one transaction for each change too. The models `one-*` describe the responder as it stands, and `deferred-bound` its split of a large change. The other models with `BOUND` in `gen-models.sh` write one row per transaction, as an app's rows still land. `merged-crash` and `merged-concurrent` are the smallest of them, and pass because every HLC in them is a single row.

## Results

`./check-all.sh` compares each model's verdict with `expected.txt`. Every `pass` row is exhaustive: TLC explored every reachable state.

| Model                            | Shape                                                                       | Expected and got    | Distinct states | Depth |
| -------------------------------- | --------------------------------------------------------------------------- | ------------------- | --------------- | ----- |
| finding-crash                    | records then labels, guarded writes, 1 crash                                | CloudNoLoss         | 349             | 13    |
| finding-concurrent               | records then labels, guarded writes, 2 devices                              | DeviceNoGap         | 464             | 10    |
| merged-crash                     | before fix C: merged, one statement per row, scans under the bound; 1 crash | pass                | 1,102           | 24    |
| merged-concurrent                | as above, 2 devices                                                         | pass                | 7,794           | 38    |
| finding-batch-crash              | batch of 2 sharing an HLC, guarded writes, 1 crash                          | CloudNoLoss         | 96              | 11    |
| finding-batch-concurrent         | batch of 2 sharing an HLC, guarded writes, 2 devices                        | DeviceNoGap         | 153             | 12    |
| finding-lww-race                 | read-then-write LWW before fix A, 2 writers, one key                        | CloudNoLoss         | 721             | 13    |
| fixed-crash                      | guarded, merged, one transaction per HLC; 1 crash                           | pass                | 404             | 14    |
| fixed-concurrent                 | as above, 2 devices                                                         | pass                | 1,435           | 22    |
| fixed-batches                    | 3 records, batches of 2, 1 crash                                            | pass                | 174,688         | 20    |
| fixed-labelbatch                 | 2 devices, label batch, Limit 1, 1 crash                                    | pass                | 36,102          | 25    |
| fixed-two-writers                | 2 writers, 2 records + 1 label, Limit 1, 1 crash                            | pass                | 1,294,812       | 33    |
| fixed-hlc-skew                   | 2 writers, HLCs not in real-time order                                      | pass                | 381,993         | 33    |
| fixed-relay                      | 2 writers, batches, Limit 2, 1 crash                                        | pass                | 11,432,190      | 33    |
| deferred-crash                   | guarded, merged, deferred coverage; 1 crash                                 | pass                | 582             | 17    |
| deferred-concurrent              | as above, 2 devices                                                         | pass                | 1,657           | 24    |
| deferred-batch-crash             | batch of 2, 1 crash                                                         | pass                | 120             | 12    |
| deferred-batch-concurrent        | batch of 2, 2 devices                                                       | pass                | 246             | 19    |
| deferred-batches                 | 3 records, batches of 2, 1 crash                                            | pass                | 315,125         | 27    |
| deferred-labelbatch              | 2 devices, label batch, Limit 1, 1 crash                                    | pass                | 56,814          | 29    |
| deferred-two-writers             | 2 writers, Limit 1, 1 crash                                                 | pass                | 2,109,054       | 36    |
| deferred-relay                   | 2 writers, batches, Limit 2                                                 | pass                | 4,411,065       | 38    |
| halt-relay                       | the code today; 2 writers, Limit 2, the cloud halts one author              | pass                | 1,193,105       | 57    |
| halt-crash                       | as above with Limit 1 and 1 crash                                           | pass                | 6,518,414       | 60    |
| rows-concurrent                  | the code today: the device applies row by row; 2 writers, 1 crash           | pass                | 9,710,258       | 70    |
| rows-fail                        | as above, the device fails one row                                          | pass                | 3,316,791       | 71    |
| rows-fail-record-batch           | before fix E: a record and its labels under one HLC; a record fails         | pass                | 118,831         | 45    |
| finding-device-batch             | before fix E: a label batch, and a label fails on the device                | DeviceNoGap         | 603             | 16    |
| fixed-device-batch               | the code today: as above with fix E                                         | pass                | 1,544           | 33    |
| fixed-device-wide                | fix E; 2 writers, label batches, 1 crash                                    | pass                | 3,304,535       | 47    |
| finding-scan-cloud               | before fix F: the cloud reads one table after the other, 2 devices          | DeviceNoGap         | 859             | 11    |
| finding-scan-device              | before fix F: a device reads one table after the other                      | CloudNoLoss         | 145             | 12    |
| bound-cloud                      | fix F on the cloud alone, 2 devices                                         | pass                | 3,944           | 32    |
| bound-device                     | fix F on the device alone                                                   | pass                | 271             | 17    |
| bound-crash                      | fix F on both sides, as in the code today; 1 crash                          | pass                | 35,581          | 38    |
| bound-writers                    | fix F on the cloud alone, 2 writers, 2 records + 1 label, Limit 2           | pass                | 1,008,445       | 44    |
| bound-relay                      | as above, 2 writers, Limit 2                                                | pass                | 597,385         | 52    |
| bound-limit1                     | as above, 2 writers, Limit 1, 1 crash                                       | pass                | 3,259,926       | 57    |
| bound-hlc-skew                   | as above, 2 writers, HLCs not in real-time order                            | pass                | 2,186,305       | 52    |
| bound-rows-fail                  | as above, rows fail on the device and in the cloud                          | pass                | 551,722         | 73    |
| finding-batch-bound              | before fix C: fix F, and a batch of 2 sharing an HLC                        | DeviceNoGap         | 468             | 13    |
| finding-scan-deferred            | deferred coverage, the cloud reads one table after the other                | DeviceNoGap         | 1,181           | 13    |
| deferred-bound                   | deferred coverage and fix F, label batch, 1 crash                           | pass                | 397,966         | 46    |
| one-cloud                        | the code today: one transaction per HLC (fix C); 2 records, 1 label         | pass                | 32,939          | 37    |
| one-crash                        | as above, a label batch, 1 crash                                            | pass                | 309,869         | 43    |
| one-writers                      | as above, 2 writers                                                         | pass                | 84,277          | 43    |
| finding-answer-size              | before the limit in bytes: 2 app rows, every choice of large rows           | EveryRowArrives     | 29,520          | -     |
| answer-size                      | the code today: as above with the limit, and every row arrives              | pass                | 18,600          | 33    |
| answer-rewrites                  | as above, 3 writes, so a row changes between the measuring and the load     | pass                | 155,960         | 44    |
| answer-mixed                     | as above, a record, a label and an app row, Limit 3                         | pass                | 342,532         | 53    |
| answer-fails                     | as above, the app table fails once; a record and an app row                 | pass                | 257,675         | 47    |
| answer-crash                     | as above, 2 writes, 1 crash                                                 | pass                | 265,528         | 39    |
| answer-down                      | the app table fails for ever, 2 writers, and other writers' rows arrive     | pass                | 448,274         | 53    |
| answer-writers                   | the code today: 2 writers                                                   | pass                | 387,614         | 47    |
| answer-pulls                     | as above without progress, and with rounds that only pull                   | pass                | 392,574         | 47    |
| answer-measures-more             | the database measures more than the answer holds                            | pass                | 90,810          | 44    |
| answer-one-time                  | batches of 2 sharing an HLC, larger than the limit                          | pass                | 62,565          | 33    |
| answer-mutant-first              | a first time above the limit does not go                                    | EveryRowArrives     | 19,056          | -     |
| answer-mutant-second             | no second cut after the load                                                | EveryRowArrives     | 15,740          | -     |
| answer-mutant-hold               | a table that fails holds back every writer                                  | OtherWritersArrive  | 114,504         | -     |
| answer-mutant-measure            | a failed measuring reads as complete                                        | DeviceNoGap         | about 7,300     | 12    |
| answer-mutant-load               | a failed load holds nothing back                                            | DeviceNoGap         | about 7,000     | 12    |
| answer-mutant-ceiling            | the measuring stops without a ceiling                                       | DeviceNoGap         | about 48,000    | 20    |
| answer-mutant-time               | the load brings the measured rows alone, not the whole time                 | DeviceNoGap         | about 160       | 11    |
| answer-mutant-end                | the load has no upper end                                                   | DeviceNoGap         | about 25,000    | 21    |
| answer-mutant-more               | the second cut does not report what waits                                   | AnswerSaysWhatWaits | about 3,000     | 10    |
| answer-witness-changed           | a chosen row changes between the measuring and the load                     | reached             | about 41,000    | 16    |
| answer-witness-alone             | a row above the limit travels alone while others wait                       | reached             | about 3,000     | 10    |
| answer-witness-second            | the second cut holds back a row that the first one chose                    | reached             | about 2,300     | 9     |
| answer-witness-mixed             | a record, a label and an app row share an answer                            | reached             | about 6,700     | 13    |
| answer-witness-fails             | the app table fails                                                         | reached             | about 1,400     | 7     |
| finding-request-size             | before the limit of a request: 2 rows, every choice of large rows           | EveryRowArrives     | 10,508          | -     |
| finding-request-huge             | before the limit: a row that is too large for every request, and older rows | AllButBehindArrive  | 567             | -     |
| finding-request-delete           | today: a row that is too large, its deletion, and a later row               | AllButBehindArrive  | 567             | -     |
| request-size                     | the code today: 2 records, 3 writes, and every row arrives                  | pass                | 65,740          | 27    |
| request-mixed                    | as above, a record, a label and an app row, Limit 3                         | pass                | 189,636         | 27    |
| request-crash                    | as request-size, 2 crashes                                                  | pass                | 421,400         | 28    |
| request-writers                  | as request-size, 2 writers                                                  | pass                | 742,392         | 30    |
| request-one-time                 | batches of 2 sharing an HLC, larger than the limit                          | pass                | 10,689          | 22    |
| request-answer                   | a limit for the request and for the answer; a record and an app row         | pass                | 107,561         | 44    |
| request-huge                     | a row that is too large for every request, 1 crash: only later rows wait    | pass                | 27,384          | 23    |
| request-huge-writers             | as above, 2 writers                                                         | pass                | 31,573          | 28    |
| request-mutant-first             | a first time above the limit does not go                                    | EveryRowArrives     | 4,676           | -     |
| request-mutant-metadata          | the cut counts a record without its metadata                                | EveryRowArrives     | 10,508          | -     |
| request-mutant-skip              | the cut leaves out a row that is too large, and takes later ones            | CloudNoLoss         | about 480       | 8     |
| request-mutant-sent              | the rows of a refused request count as sent                                 | CloudNoLoss         | about 31        | 3     |
| request-mutant-time              | the cut takes a part of a time                                              | CloudNoLoss         | about 76        | 7     |
| request-witness-older            | older rows left, and a later one waits behind a large row                   | reached             | about 780       | 9     |
| request-witness-shortened        | a shorter version of the large row ended the wait                           | reached             | about 780       | 10    |
| request-witness-refused          | the cloud refuses a request for its size                                    | reached             | about 26        | 4     |
| mutant-nocap                     | deferred coverage without the scan cap                                      | DeviceNoGap         | 170             | 11    |
| mutant-notrim                    | `collectSince` without the HLC-boundary trim                                | CloudNoLoss         | about 145       | 8     |
| mutant-split                     | `cutRound` cutting items, not whole timestamps                              | CloudNoLoss         | about 123       | 7     |
| mutant-perstream                 | ceiling per stream instead of the minimum                                   | CloudNoLoss         | 15,912          | 9     |
| witness-relayed-label            | a device holds another device's label                                       | reached             | 14,038          | 9     |
| witness-truncated                | a round ships less than it owes                                             | reached             | 399             | 5     |
| witness-batch                    | a batch arrives whole on another device                                     | reached             | 2,086           | 8     |
| witness-crash                    | a crash happens                                                             | reached             | 486             | 5     |
| witness-converged                | every write done, everyone holds the same rows                              | reached             | 20,334          | 10    |
| witness-halt                     | the cloud halts an author                                                   | reached             | 350             | 6     |
| witness-device-fail              | a row fails on a device                                                     | reached             | 3,824           | 9     |
| witness-converged-bound          | as witness-converged, with fix F and Limit 1                                | reached             | 137,740         | 17    |
| witness-converged-after-failures | as witness-converged, after a halt and a device failure                     | reached             | 9,706           | 16    |
| bytes-full-rounds                | `BytesWatermark`: full rounds, upgrade, 1 crash, 1 repair                   | pass                | 66,238          | 33    |
| bytes-rows-only                  | the code today: and rows-only rounds, 2 crashes, a failed scan, three rows  | pass                | 370,143         | 40    |
| bytes-rows-only-wide             | as above, four rows                                                         | pass                | 2,219,358       | 43    |
| bytes-finding-scan-seed          | a failed scan saves nothing; no bytes watermark yet                         | NoFileForgotten     | 87              | 6     |
| bytes-finding-scan-floor         | a failed scan saves nothing; during a repair                                | NoFileForgotten     | 264             | 5     |
| bytes-mutant-noseed              | a rows-only round does not save a missing bytes watermark                   | NoFileForgotten     | 98              | 6     |
| bytes-mutant-nofloor             | a rows-only round does not lower to the repair floor                        | NoFileForgotten     | 7,332           | 14    |
| bytes-mutant-end                 | a repair ends at the first damaged row                                      | NoRowForgotten      | about 32,000    | 19    |
| bytes-mutant-join                | a second check moves the floor of a repair under way                        | NoFileForgotten     | about 30,000    | 15    |
| bytes-witness-owed               | every row held, a file owed, after a rows-only round                        | reached             | 2,423           | 13    |
| bytes-witness-all                | every file held after rounds ending rows-only                               | reached             | 5,721           | 25    |
| bytes-witness-repaired           | a repair finished with files still owed                                     | reached             | about 24,000    | 19    |
| bytes-witness-end                | a repair ends before the newest row                                         | reached             | 6,914           | 14    |
| repair-finding-wait              | `OutboundRepair`: the floor waits for the cloud's bytes watermark           | RepairEnds          | 1,069           | -     |
| repair-finding-owed              | the floor waits for files that the device owes                              | RepairEnds          | 10,710          | -     |
| repair-finding-file              | the uploader reads again only after a drop of the watermark                 | NoFileForgotten     | 4,610           | 15    |
| repair-finding-single            | single rounds do not have the uploader read again                           | NoFileForgotten     | 3,778           | 15    |
| repair-fixed                     | the code today: 1 loss, 1 stop, single rounds, two rows per request         | pass                | 169,811         | 43    |
| repair-fixed-ends                | as above, one row per request, and every repair ends                        | pass                | 55,963          | 49    |
| repair-fixed-two                 | as repair-fixed, 2 losses, 2 stops, a file for every row                    | pass                | 10,906,849      | 65    |
| repair-mutant-early              | the floor ends after the first round that pushes                            | NoRowForgotten      | 1,578           | 31    |
| repair-mutant-end                | a repair ends at the first damaged row                                      | NoRowForgotten      | 2,685           | 32    |
| repair-mutant-flag               | the flag is stored before the uploader's marks                              | NoFileForgotten     | about 38,000    | 18    |
| repair-witness-second            | two losses, both repaired                                                   | reached             | 1,540           | 21    |
| repair-witness-file              | a repair finished with its file still owed                                  | reached             | about 23,000    | 20    |
| repair-witness-end               | a repair ends before the newest row                                         | reached             | 492             | 21    |
| repair-refused                   | a row that the cloud never takes, 1 stop, and every repair ends             | pass                | 76,499          | 52    |
| repair-away                      | the cloud goes away and comes back, twice                                   | pass                | 44,770          | 47    |
| repair-finding-refused           | a refused repair never ends                                                 | RepairEnds          | 2,742           | -     |
| repair-mutant-away               | an outage counts as a refusal                                               | NoRowForgotten      | 2,323           | 22    |
| repair-witness-gives-up          | a refused repair ended, and the new rows went out                           | reached             | 2,210           | 28    |
| repair-large                     | a new row that is too large beside a repair; 2 losses, 1 stop               | pass                | 27,176          | 48    |
| repair-finding-size              | before the limit: a lost row shares its request with the large row          | AllButBehindArrive  | 1,365           | -     |
| repair-finding-outage            | before the change: a 413 counts as an outage, so no check judges            | AllButBehindArrive  | 1,119           | -     |
| repair-proxy-outage              | a proxy answers 413 for a while, and a 413 counts as an outage              | pass                | 7,697           | 42    |
| repair-limit-proxy               | the code today: the same proxy ends a repair, a known limit                 | NoRowForgotten      | about 4,300     | 29    |
| repair-large-end                 | a repair without an end, beside a large row; 1 stop that forgets the tries  | pass                | 7,239           | 41    |
| repair-large-refused             | a repair that the cloud never takes, beside a large row; the same stop      | pass                | 8,381           | 38    |
| repair-mutant-still-end          | no row stands still: the repair without an end stays                        | RepairEnds          | 1,459           | -     |
| repair-mutant-still-refused      | no row stands still: the repair that the cloud never takes stays            | RepairEnds          | 1,707           | -     |
| repair-now                       | a file goes up at once, beside a repair and the queue; 1 stop               | pass                | 424,349         | 42    |
| repair-now-ends                  | as above, one row per request, and every repair ends                        | pass                | 71,446          | 49    |
| repair-now-change                | as repair-now, and the row changes meanwhile                                | pass                | 460,735         | 45    |
| repair-now-change-files          | as above, a file for every row                                              | pass                | 2,872,934       | 51    |
| repair-now-delete                | as repair-now, and the row is deleted meanwhile                             | pass                | 681,185         | 43    |
| repair-now-away                  | as repair-now, an outage, and a row that the cloud never takes              | pass                | 374,531         | 54    |
| repair-now-large                 | as repair-now, a row that is too large, and every repair ends               | pass                | 59,225          | 45    |
| repair-mutant-now-drops          | the file leaves the queue before the cloud has it                           | NoFileForgotten     | about 150,000   | 20    |
| repair-mutant-now-passes         | the uploader's cursor passes the file                                       | NoFileForgotten     | about 100,000   | 20    |
| repair-mutant-now-alone          | the row goes with the file, without the earlier rows                        | RestStillGoes       | 71              | 6     |
| repair-mutant-now-overwrites     | every version of a row has the same file key                                | NoFileReplaced      | about 660       | 8     |
| repair-witness-now-first         | a file is in the cloud before its row, and nobody queued it                 | reached             | 43              | 5     |
| repair-witness-now-change        | a file is on its way after the cloud knows of the deletion                  | reached             | 273             | 8     |
| repair-witness-now-repair        | a file is on its way while a repair sends its row                           | reached             | about 22,000    | 16    |
| cloudrows-fields-writers         | `CloudRows`: an app row merged field by field, 2 writes                     | pass                | 10,279          | 17    |
| cloudrows-fields-writes          | as above, 3 writes                                                          | pass                | 426,131         | 25    |
| cloudrows-fields-rows            | as above, 2 rows                                                            | pass                | 38,845          | 17    |
| cloudrows-fields-crash           | as above, 1 crash, and rounds that only pull                                | pass                | 59,265          | 20    |
| cloudrows-fields-skew            | as above, HLCs not in real-time order                                       | pass                | 34,087          | 17    |
| cloudrows-fields-settles         | as above, and the exchanges end                                             | pass                | 10,279          | 17    |
| cloudrows-record-merge           | a record that two devices delete, restore or change, 3 writes               | pass                | 15,335          | 25    |
| cloudrows-record-refused         | the cloud refuses the deletion of a record; 1 crash                         | pass                | 7,925           | 19    |
| cloudrows-record-slot            | two stand-ins for one slot; 1 crash                                         | pass                | 33,161          | 22    |
| cloudrows-slot-settles           | as above with one container, and the exchanges end                          | pass                | 921             | 21    |
| cloudrows-refused-settles        | a refused deletion with one container, and the exchanges end                | pass                | 331             | 17    |
| cloudrows-finding-change         | before fix C: a record and its label land in two transactions               | EqualAtRest         | 221             | 10    |
| cloudrows-change-whole           | the code today: a record and its label land in one; 1 crash                 | pass                | 53,517          | 19    |
| cloudrows-change-refused         | as above, and the cloud refuses the deletion                                | pass                | 77,381          | 24    |
| cloudrows-parts                  | the code today: the same change in two parts; 1 stop, and a repeat          | pass                | 51,049          | 21    |
| cloudrows-parts-refused          | as above, and the cloud refuses the deletion                                | pass                | 93,841          | 26    |
| cloudrows-finding-few            | a repeat raises only the marks of the rows that it writes                   | EqualAtRest         | 837             | 12    |
| cloudrows-finding-many           | a push raises the mark of another device's unfinished change                | EqualAtRest         | 22,001          | 12    |
| cloudrows-mutant-time            | a merged row keeps the higher of the two times                              | EqualAtRest         | 4,947           | 11    |
| cloudrows-mutant-raise           | a merged row does not raise the cloud's mark                                | Settles             | 13,479          | -     |
| cloudrows-witness-cloud          | the cloud merges fields of two devices                                      | reached             | 911             | 7     |
| cloudrows-witness-device         | a device merges fields                                                      | reached             | -               | -     |
| cloudrows-witness-rest           | nobody owes a row after all writes                                          | reached             | 4,992           | 11    |
| repeat-finding-loop              | `RepeatedRows`: the guard before, without a limit inside one sync           | SyncsEnd            | 51              | -     |
| repeat-finding-author            | the guard before, which stops a writer                                      | NewRowsArrive       | 79              | -     |
| repeat-finding-file              | the guard before, beside a file that never downloads                        | VainRoundsEnd       | 87              | 19    |
| repeat-answer                    | the code today: 2 missed edits, 1 restart                                   | pass                | 315             | 11    |
| repeat-answer-pages              | 3 missed edits, one row per request                                         | pass                | 174             | 14    |
| repeat-answer-writers            | as above, two writers                                                       | pass                | 71              | 13    |
| repeat-answer-refused            | the cloud refuses the writer by name, once                                  | pass                | 322             | 14    |
| repeat-answer-left               | one answer leaves versions out, beside rows to pull                         | pass                | 1,009           | 13    |
| repeat-answer-both               | as above, two writers                                                       | pass                | 630             | 13    |
| repeat-promise-full              | no answer has room for a version: both promises                             | pass                | 1,492           | 21    |
| repeat-promise-lost              | as above, and any number of answers gets lost                               | pass                | 3,499           | 24    |
| repeat-answer-drops              | the cloud loses 2 pushes without a word                                     | pass                | 168             | 15    |
| repeat-answer-unstorable         | the device cannot store one of two versions                                 | pass                | 304             | 19    |
| repeat-limit-left                | two answers in a row leave a version out: a known limit                     | VersionsArrive      | 515             | -     |
| repeat-limit-lost                | an answer gets lost beside a newer row: a known limit                       | VersionsArrive      | 131             | -     |
| repeat-limit-stop                | a stop after an answer that left a version out: a known limit               | VersionsArrive      | 457             | -     |
| repeat-mutant-lowered            | the cloud reports its true position beside a version left out               | VersionsArrive      | 193             | -     |
| repeat-fixed                     | an older cloud: rows to pull, 1 restart                                     | pass                | 1,373           | 20    |
| repeat-fixed-file                | as above, beside a file that never downloads                                | pass                | 691             | 20    |
| repeat-fixed-writers             | an older cloud, three writers                                               | pass                | 2,284           | 25    |
| repeat-fixed-refused             | an older cloud refuses the writer by name, twice                            | pass                | 2,848           | 24    |
| repeat-fixed-pages               | an older cloud, the rows of two writers fill a page                         | pass                | 5,702           | 49    |
| repeat-fixed-drops               | the cloud loses 6 pushes without a word                                     | pass                | 1,211           | 23    |
| repeat-limit-pages               | an older cloud, stuck rows fill a page: a known limit                       | NewRowsArrive       | 1,610           | -     |
| repeat-mutant-newest             | the third sync counts only with the newest row                              | OffersEnd           | 83              | 21    |
| repeat-mutant-room               | rows without a place always keep a sync going                               | SyncsEnd            | 100             | -     |
| repeat-witness-back              | a missed edit arrives with an answer                                        | reached             | 4               | 3     |
| repeat-witness-rest              | rows rest after three syncs in vain                                         | reached             | 63              | 12    |

The mutants show the model catches the rules the code's comments call load-bearing. `mutant-notrim` and `mutant-split` break `DeviceNoGap` too, and check `CloudNoLoss` alone. The witnesses show the interesting states are reachable, so a clean run is not a vacuous one.

## Invariants

- **DeviceNoGap.** A device's rows watermark never claims a version it lacks. The cloud ships author `a`'s rows only above that watermark, so a claimed-but-missing version is never offered again. A version that a newer, unclaimed version of the same key supersedes is exempt.
- **CloudNoLoss.** The cloud lacks a version only while something will still bring it: a shipment in flight, or a device that holds an equal or newer version and does not believe the cloud has it.
- **CloudCoverageHonestAtRest.** With nothing in flight, the cloud's coverage claims no version it lacks, apart from superseded ones. This is not a loss in itself. It is the window both findings come through, and it fails first whenever either loss is possible, so the finding and mutant models leave it out to show the loss itself.

- **QuietRoundShips.** A side that owes rows ships at least one in a round during which nobody writes, so the bound of fix F holds no row back for good. The models `bound-cloud`, `bound-device`, `bound-crash` and `bound-writers` check it. A table left out of the marks breaks it, and breaks none of the invariants above.
- **EveryRowArrives**, a liveness property of the `answer-*` models. Every write reaches the cloud and every device, or a newer version of the row does. It assumes that each device goes on with rounds, and that the cloud answers all but a bounded number of them. An answer above what the cloud can send gets lost each time.
- **AllButBehindArrive**, a liveness property. In `ExchangeRound.tla`, every current version arrives, apart from a row that is too large for every request and the later rows of its device, and every device goes on to receive rows. In `OutboundRepair.tla`, every new or lost row reaches the cloud, with the same exception. It assumes there that checks run again and again (`CheckSpec`).
- **OtherWritersArrive**, the same for the rows of each writer without a row in the app table, which fails for ever.
- **AnswerSaysWhatWaits**. An answer that reports nothing more holds every row that the device lacks up to the cloud's marks. A device ends its sync, and a repair of its own rows, at such an answer.
- **AnswerFits**. The rows of an answer keep to the limit in bytes, or they all have one time.
- **NoFileForgotten** (`BytesWatermark.tla`). A row held without its file sits above where a later full round starts looking. The rows watermark has passed the row, so nothing else remembers the file.
- **NoRowForgotten** (`OutboundRepair.tla`). A lost row that a check has seen, or that its damaged spans cover, is in the cloud, or lies above the armed floor or the cloud's rows watermark, where a later round sends it.
- **NoRowForgotten** (`BytesWatermark.tla`). A lost row that the armed repair covers is back on the device, or lies above the position that the device advertises. A row that the device loses behind the repair waits for the next check.
- **NoFileForgotten** (`OutboundRepair.tla`). The file of a repaired row is in the cloud, or the upload queue, discovery or the cloud's own walk still leads to it.
- **RestStillGoes** (`OutboundRepair.tla`). Every row that the cloud lacks and never lost lies above the cloud's rows mark, and something still leads to every missing file. The `repair-now` models check it.
- **NoFileReplaced** (`OutboundRepair.tla`). The file of a row's present version stays in the cloud once it is there, unless the cloud lost the row. No older version that arrives late replaces it.
- **EqualAtRest** (`CloudRows.tla`). Once nobody owes a row, the cloud and every device hold the same rows.
- **NoChangeLost** (`CloudRows.tla`). Then every field holds its last write, and a record lives when its last action was an addition or a restore. A refused deletion leaves the record live, and a slot that got a stand-in keeps one.
- **OneInSlot** (`CloudRows.tla`). No side ever holds two live stand-ins for one slot.
- **MergesEnd** (`CloudRows.tla`). No history uses up the model's times, so no merge answers another one for ever.
- **Settles** (`CloudRows.tla`), a liveness property. The exchanges end once the writes end, when each step of a sync that stays possible happens.
- **NoRowHidden** (`RepeatedRows.tla`). The cloud's position lies above no row that the cloud lacks in every version.
- **SentOnce** (`RepeatedRows.tla`). An older version that the device can replace goes out once, and once more for each answer that got lost or left a version out.
- **VainRoundsEnd** (`RepeatedRows.tla`). Rounds that only repeat rows come to an end until something changes.
- **OffersEnd** (`RepeatedRows.tla`). While the cloud refuses no writer by name and no row of a writer lands, the device stops sending the writer's rows after a bounded number of syncs. Beside a refused writer there is no bound: in slow rounds with full requests, the refused rows can take the last place of each sync.
- **NewRowsArrive**, **VersionsArrive** and **SyncsEnd** (`RepeatedRows.tla`), three liveness properties. Every new row reaches the cloud, every version that the device can store reaches the device, and every sync ends. They assume weak fairness for the steps of a sync, and for a cloud that refused a writer's rows to take them again.
- **RepairEnds** (`OutboundRepair.tla`), a liveness property. Every armed repair ends. It assumes weak fairness for the steps of a sync alone: a step that stays possible happens. Uploads get no fairness, so any upload may fail for ever. Stops and losses are bounded.

`ExchangeRound.tla` checks convergence as a liveness property only in the `answer-*` models, which take one step for each scan and for the device's apply. For the other models, `witness-converged` shows that convergence is reachable, not that it is guaranteed. `CloudRows.tla` checks it as `Settles`, for a few small shapes.

## Action-to-code map

| Action                                 | Code                                                                                                                                                                                                                                          |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Write(n, S, t)`                       | An app write, e.g. `sdk.setLabels`: one `clock.now()` for the whole batch. The HLC is above everything the device holds, because every applied row went through `clock.receive`.                                                              |
| `Scan`, `Collect`                      | `collectSince`, `planNodeScans`, `trimToHlcBoundary` in `storage-adapter/src/database/since-queries.ts`                                                                                                                                       |
| `Ceiling`, `Eligible`                  | `computeCeilings` in `sync-engine/src/round-cut.ts`                                                                                                                                                                                           |
| `Cut`                                  | `cutRound` in `round-cut.ts`                                                                                                                                                                                                                  |
| `Start(n, push)`                       | `exchange()` in `sync-engine/src/sync-engine.ts`, outbound half; the pull-first round is `exchange({ push: false })` in `sync()`                                                                                                              |
| `Request(n)`, `refused`                | `exchange()`, outbound half: `bytesInReply` for each row with its metadata, and `cutRound` with `MAX_REQUEST_BYTES`. A request above `SendMax` gets the gateway's 413, which ends the sync. The next sync first pulls                         |
| `CloudRead(n)`, `CloudWrite(n)`        | `in-process-transport.ts`, step 1, before fix A: `get` / `getLabel`, the LWW comparison, then `put` / `putLabel`, each its own DSQL transaction; the coverage raise is `buildWatermarkRaises` in `storage-aurora-dsql/src/node-watermarks.ts` |
| `CloudApply(n)`                        | The same apply with the comparison inside the write (fix A), with one transaction per HLC (`ApplyUnit = "timestamp"`), as `storeChange` in `store-change.ts` does                                                                             |
| `CloudRaise(n)`                        | `store-change.ts`: the last part of a large change raises the marks                                                                                                                                                                           |
| `DeviceMarks(n)` to `DeviceScanLab(n)` | `exchange()`, outbound half, one read at a time: `scanBound` over the marks of all tables, the scans in their order, and `cutRound` with the bound                                                                                            |
| `CloudMarks(n)` to `CloudScanLab(n)`   | `in-process-transport.ts`, steps 2 to 4, one read at a time. On DSQL the coverage report comes from the marks, which the store keeps                                                                                                          |
| `CloudScanLabels(n)`                   | `in-process-transport.ts`, step 2, with a store that measures: `queryLabelsSince`                                                                                                                                                             |
| `Measure`, `MeasuredScan`              | `measureSince` in `since-queries.ts`, with its growing reads, and `unread` in `storage-aurora-dsql/src/app-syncable/apply.ts` for a table that fails                                                                                          |
| `CloudMeasure(n, fails)`               | `in-process-transport.ts`: `measureSince` for each app table, the first `cutRound` (`chosen`), and `through`                                                                                                                                  |
| `CloudLoad(n, fails)`                  | `in-process-transport.ts`: `readThrough`, `bytesInReply`, the second `cutRound` with the ceilings of `unread`, and `hasMore`                                                                                                                  |
| `Answer(n, its, more)`                 | The function's reply, which fails above 6 MB (`ReplyMax`)                                                                                                                                                                                     |
| `CloudRespond(n)`                      | The same steps 2 to 4 at one moment, for the models with `CloudScan = "atomic"`                                                                                                                                                               |
| `Crash(n)`                             | A Lambda timeout, or a response lost on the way back                                                                                                                                                                                          |
| `CloudHalt(n)`                         | `in-process-transport.ts`, step 1: an app row that fails, or names an unknown app, halts its author (`haltedAuthors`). The model lets any row halt, which admits more behaviours than the code has                                            |
| `ReceiveStart(n)` to `ReceiveEnd(n)`   | `exchange()`, inbound half, row by row (`DeviceApply = "rows"`): the merged per-author sort, one guarded write per row, `markBroken` and `continue` for a row that fails, then `ownSafeAdvance` and the watermark writes                      |
| `Receive(n)`                           | `exchange()`, inbound half, as one step (`DeviceApply = "atomic"`): LWW apply, `ownSafeAdvance` into `setWatermarks`, and the authoritative replace into `setPeerWatermarks`                                                                  |

`CloudRows.tla` names the function that it follows above each definition: `mergeAppRows`, `mergeRecord`, `admitIncomingStandIn` and the exchange's steps.

`OutboundRepair.tla` has its own actions:

| Action                               | Code                                                                                                                                                                            |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Check`                              | `verify()` in `sync-engine.ts`: `armRepairFloors` and `setRepairFloors`                                                                                                         |
| `Start`                              | `sync()`, whose first round only pulls, or a single `exchange()` that pushes                                                                                                    |
| `Tell`, `StoreFlag`, `FirstLook`     | `offerRepairFiles` at the start of a round: `uploads.readAgain`, the stored flag `offered`, and `uploads.afterExchange(null)`, which runs beside them                           |
| `Exchange`                           | One `exchange()` with the cloud's apply and `walkByteCoverage` in `in-process-transport.ts`                                                                                     |
| `Refuse`, `Silent`, `Again`          | The `catch` around the push in `exchangeRound()`: the cloud's own error (`SyncRefusedError`), any other failure, and the same round without the repair                          |
| `Reject`                             | The same `catch` for a 413, which `isRefusal` in `transports/http-transport.ts` counts as the cloud's answer to the push. Without a repair in the push, the error ends the sync |
| `Offered`, `Still`, `tries`          | `leftOut` and `noteTry` in `exchangeRound()`: a round with a repair leaves out a row that stood still for `TRIES_BEFORE_STILL` tries                                            |
| `SaveBytes`, `SaveRows`, `SaveFloor` | `savePeerByteWatermarks`, `setPeerWatermarks` and `setRepairFloors` in `exchange()`                                                                                             |
| `Look`                               | `reconcile` and `checkPins` in `uploader.ts`                                                                                                                                    |
| `Discover`, `Upload(t)`              | `discoverPage`, `presignNext` and `transfer` in `uploader.ts`                                                                                                                   |
| `Ask(t)`, `Arrive`, `GiveUp`         | `sendNow` in `photos-mobile/src/node.ts` of starkeep-apps: `sendable` and `prepare`, the `send` that arrives, and a file that fails or that the cloud holds already             |
| `Rows`, `Changes`                    | The rows that the device holds: a change or a deletion gives a row a new time, and the old version is gone                                                                      |
| `Stop`                               | The device stops, or an answer gets lost on the way back                                                                                                                        |

`RepeatedRows.tla` has its own actions:

| Action           | Code                                                                                                                                                                                                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Start`          | `sync()` in `sync-engine.ts`, which clears the shipments of the last sync and pulls first, so that the cloud reports its true position                                                                                                                        |
| `Round`          | `waits`, the cut, and the loop over `shippedHighWater` in `exchangeRound()`: the attempt of each writer. `back` stands for the answer of `addWinningVersions` in `transports/winning-versions.ts`, `cap` for the lowered position, and `gone` for the `catch` |
| `End`            | `judgeAttempts` at the end of `sync()`. For the guard before, `strikes` stands for the count of finished syncs                                                                                                                                                |
| `Restart`        | A new engine over the same stores, or `verify()`, which clears `shippedInVain`, or a stop of the sync                                                                                                                                                         |
| `Refuse`, `Heal` | `haltedAuthors` in the cloud's answer                                                                                                                                                                                                                         |

## What is not modelled

- App-syncable tables, outside the `answer-*` models. A third stream behaves like the label stream; the responder merges it into the same per-author order. Its rows can fail on a device, which labels cannot, but each app write takes its own HLC.
- These parts of the limit of a request:
  - A write during the device's own scans. The `request-*` models take the scan as one step, and the `bound-*` models take it apart.
  - A row that fits into a request and that the cloud's database refuses. The cloud then halts the writer or fails the push.
  - A large row of one writer beside earlier or later rows of another writer that the same device sends. The cut orders the rows of all writers by time.
  - Several channels. A large row waits in its own channel, which is Drive's or that of one app.
  - The deletion in another form (STA-639), and how often a device tries.
- These parts of the limit of an answer:
  - A second app table. The failure of the one table also holds back its writers' records, as it would hold back their rows in another table.
  - A write between two reads of one measuring, or between the loads of two writers. Each of them is one step. The random histories in `answer-size-histories.test.ts` write there.
  - More than three writes and four rows, so no measuring takes more than two reads. A large row has one size.
  - One time above what the cloud can send. It never arrives, and it holds back the rows behind it.
  - The memory of the function, the metadata of a record, and a failed read of it.
  - The versions that won over a push. `RepeatedRows.tla` lets an answer have no room for them, without sizes.
  - Rows that fail on the device, a cloud that refuses a writer, and a device that writes between its own scans. The `answer-*` models take the device's scan and apply as one step.
  - A round that owes the device nothing. The model answers it at once.
  - A device's stop after rounds that bring nothing, while a table fails and the answer says each time that more waits.
- Digests. `OutboundRepair.tla` models outbound repair floors, the uploader and the responder's bytes watermark, for one device and one author. It leaves out halted authors, a new row that the cloud's own code refuses, a large row that gets shorter, the tries before a check judges beside a large row, the minute between two tries, files kept out of the cloud, a file lost without its row, and discovery in several pages. Beside an immediate sending, one row changes once, a restore stays out, and one file is on its way at a time. The phone asks the cloud about all previews of a photo at once, and two links can send at the same time. Each arrival only adds a file under the key of its content, so two arrivals in any order, or one file that arrives twice, change nothing else. The rows of the photo go with an ordinary round, which `Start` stands for. `uploader.test.ts` covers a floor that arrives while discovery reads a page, and a second reading over several pages. `BytesWatermark.tla` models the requester's bytes watermark and inbound repair floor, for one device and one author, with rows-only rounds (`downloadFiles: false`) and a crash between any two saves. It leaves out residency declines and tombstones.
- `coverageComplete = false`. `RepeatedRows.tla` models the rows that wait (`refusedAuthors`) for one device. It leaves out repairs, single rounds, a version that is larger than an answer, the read rights of the caller, and the way that a scan shares its places among the writers. What the requester does with `haltedAuthors` (it reports the round incomplete) does not affect safety, so it is left out.
- The cloud authoring rows itself (`keepLiveOnTombstone`, stand-in slots, a merged app row), in `ExchangeRound.tla`. `CloudRows.tla` models it with each side's scans as one step, a round that ships all that a side owes, two fields for each row, and at most three writes. No change in it holds two stand-ins for one slot: the responder reads the slot before the change's transaction, and every writer gives each record a time of its own.
- A value that the database refuses. The responder then stores the rest of the change in one transaction, or in parts under the held-back mark, so no other device sees another order of steps. `whole-change.test.ts` in `storage-aurora-dsql` stops the cloud before each of these transactions.
- Deletion. A tombstone is just another LWW version here. The rule that the user's last deletion, addition or restore wins, and the new change time that such a merge gives, live in `sync-engine/src/merge-record.ts`; `deletion-model.test.ts` runs every history of up to four steps on one record, and checks that every side ends in the last action and that nothing is sent afterwards.
- Hard deletes of cloud rows.

- The marks of the tables, read one table at a time. The model reads them at one moment. The code merges the highest one per writer from several reads, all before the first scan, which is as safe while each store takes in one writer's rows in the order of their times.
- A mark for each table, in `ExchangeRound.tla`. Aurora DSQL keeps one for records and one for labels, as `CloudRows.tla` does. Its split puts one row into each transaction, so a change of two rows needs two.
- A store that takes in one writer's rows out of order. The bound rests on that order, and `finding-batch-bound` shows the one known exception: rows of one HLC that land in two transactions (finding 2).
- Marks that do not read. The code then ships nothing, or fails the exchange.
- How long a dropped row waits. The model has no time, so it shows that the row can still arrive and not when.

## Running

You need Java 11 or later and `tla2tools.jar`. Set `TLA2TOOLS` to the jar's path, or put the jar beside these files; it is gitignored.

```sh
./gen-models.sh                       # regenerate models/*.cfg from the table in the script
./check-all.sh                        # every model, compared with expected.txt (about 45 minutes with two workers)
QUICK=1 ./check-all.sh                # only the models tiered "quick" (about eleven minutes in CI)
./check-all.sh fixed                  # only the models whose name contains "fixed"
./run.sh models/finding-crash.cfg     # one model, with TLC's full trace
```

Full TLC output for each model is written to `traces/<name>.out`, which is gitignored.

CI runs the quick tier on every pull request (the `exchange-round-model` job in `.github/workflows/ci.yml`), with a `tla2tools.jar` pinned by version and checksum. The models tiered "slow" in `expected.txt` cover the same mechanisms on larger configurations, and are left to a manual run.

A model that has to fail must break only one of the rules that it checks. TLC runs several workers and stops at the first violation, so with two broken rules the verdict changes from run to run. Leave the other broken rules out of the model's line in `gen-models.sh`.

To change the protocol, change the code and this spec together. Then rerun `./check-all.sh`, and turn any new counterexample into a test beside `exchange-round-findings.test.ts`.
