# The offline copy of shared entries: TLA+ model

An app can mark a table that all its users keep together with `"offline": true`. A signed-in computer then keeps a copy of the table's entries. The person changes the copy without a connection, and the computer sends the changes later. `SharedCopy.tla` models this protocol, and TLC checks each small configuration exhaustively. `docs/system-design.md` and `docs/data-roles-and-permissions.md` describe the protocol in words.

The protocol shares only its requests with the exchange round of `../exchange-round`, so the model stands alone.

## Findings

Five findings break a rule of the protocol as it is. A test on the real code shows findings 1 and 3. Findings 2 and 4 rest on the model and on reading the code. Each of these four needs several rare events at once. Finding 5 is a known limit. The other models of the protocol break no rule.

1. **A person's last change can lose to the person's own earlier one, without a notice** (`finding-fast-way-back`). The computer's clock runs a little more than five minutes ahead.
   - The person changes a field, and the request breaks off before the cloud reads it.
   - The person changes the field again. The cloud finds the time of the second change too far ahead and gives the change a time of its own.
   - The first request now arrives. Its time is no longer too far ahead, so the cloud takes the first change with a time after the second one.
   - The cloud then takes the second change, which loses, and answers "kept". The computer shows the first value.

   The clock must run ahead by more than five minutes, and by less than five minutes plus the time between the first change and the arrival of its request. `shared-copy-model.test.ts` in `packages/storage-aurora-dsql/__tests__/integration/` shows the loss on the real code.

2. **A change that arrives twice can count twice** (`finding-fast-repeat`). The history is the one of finding 1 with a single change. The cloud takes the change with the given time, and the late first request then moves the change to its old, later time. The value stays the same, but the change can now win over a change that another person made in between. `docs/data-roles-and-permissions.md` names this limit of five minutes for a fast clock.
3. **An entry can leave one computer until somebody changes the entry** (`finding-mark-returns`). A table loses its mark for computers and gets the mark back while the cloud answers one request. The judgment reads the marks before the news does. The judgment therefore refuses a waiting change as if no such table existed, and names no entry. The computer removes its entry, and its position still says that it has the entry. The same test file shows this on the real code. Two versions of the app must be installed within one request.
4. **A late refusal can end a copy that the person has got back** (`finding-late-refusal`). The person loses the app and gets the app back while an old request is under way beside a newer sync. The old refusal then ends the new copy with its waiting changes, because `takeSharedRefusal` does not ask which copy sent the request.
5. **An app that writes without a pause can keep a sync going.** Own rows that arise meanwhile wait until the app pauses, and nothing gets lost. `docs/system-design.md` names the three cases:
   - The computer's clock runs more than five minutes ahead, so each change gets a new time from the cloud and goes again (`finding-loop-clock`).
   - More changes wait at each request than the request holds (`finding-loop-many`).
   - The cloud puts one change off while others go through (`finding-loop-later`).

   Each model shows one step of the loop: everything that waited at the start of the sync has its judgment, and the sync goes on for later writes. The step repeats with each further write.

## The rule about when a sync asks

Each request of a sync that pushes no own rows carries the shared part. The loop at the end of a sync goes on only while the last answer says "more". A later write starts a sync of its own. The loop ends for an app that changes a few entries, and finding 5 names the exceptions. Two models hold a simpler rule, in which the first request alone carries the shared part and the loop goes on until nothing waits. Both fail:

- `before-long-sync`: shared entries wait as long as a sync loads the person's own rows.
- `before-loop`: the loop goes on for every write that comes after the request, so any app that writes without a pause keeps the sync going.

## Rules

- **NoEntrySkipped.** When the position of a copy covers an entry of the cloud, the copy holds this version of the entry, apart from fields that wait.
- **NoAcceptedLost.** The cloud holds the accepted value with the latest time in each field.
- **NoWaitingLost.** A change waits until the cloud has judged it. The exceptions are a change that the person replaced, and the changes that leave with the app or with a table that lost its mark.
- **RefusalTold.** A refused change waits for its answer or stands on the list of refused changes.
- **RefusedLeaves** and **ShowsTheTruth.** An entry without waiting fields shows the cloud's values, and never a refused one.
- **RepeatChangesNothing.** A change that the cloud has kept changes no entry when it arrives again.
- **NoWayBack.** A kept change wins over the value that the person saw.
- **NoCopyWithoutTheApp.** After an answer that refuses the app, the computer holds no entry. An answer without a word about the copy ends no copy, which `NoWaitingLost` checks in `reinstall`.
- **SyncBringsAll.** A sync that ends without a failure has brought every entry that the cloud held at its start, and has sent every change that waited then. The rule has five exceptions:
  - The cloud put a change off.
  - A later write to the same entry overtook a change, which goes with the next sync.
  - The cloud said nothing about the app, as during a reinstall.
  - The copy that sent the request has ended meanwhile.
  - The app got another version on the computer meanwhile, which starts a sync of its own.
- **NoLoopForLaterWrites.** A sync that had room for all that waited when it asked, and that has an answer to each change and all news, does not go on for a later write.
- **LoopEndsWithItsStart.** The loop does not go on once all that waited at the start of the sync has its judgment, unless the cloud has more news. The protocol breaks this rule (finding 5), so only the models of the finding check it.
- **NoWriteForgotten.** Every waiting change has a sync that starts soon, or a sync under way that has met the change or will still ask. This holds after a restart as well. After a change that the cloud put off, and after a cloud that says nothing about the app, nothing plans a sync at once. The idle timer then starts the next one. A computer with a notice connection has no idle timer, so the next notice, the next renewal of the connection or the next start of the data server does it.
- **Settles**, a liveness property. Once nobody writes, every copy equals the cloud, and a computer whose person lost the app holds nothing.
- **EntriesTravel**, a liveness property. The cloud judges each waiting change, also when the own rows of a sync never end.

The liveness properties assume that a computer goes on starting syncs, that each step of a sync that stays possible happens, and that a container takes a request that waits again and again.

## Results

`./check-all.sh` compares each verdict with `expected.txt`. Every `pass` is exhaustive. The number of states of a model that has to fail changes from run to run, so the table leaves the number out. With more than one worker, the depth can differ by a few steps between two runs. The models `mutant-*` take one rule of the protocol out, and `witness-*` show that a history happens in the models. Both have to fail.

| Model                  | Shape                                                                                                      | Expected and got     | Distinct states | Depth |
| ---------------------- | ---------------------------------------------------------------------------------------------------------- | -------------------- | --------------- | ----- |
| lost-answers           | 2 lost or failed steps, 3 writes                                                                           | pass                 | 35,452          | 34    |
| two-computers          | 2 computers, 2 containers, a browser                                                                       | pass                 | 574,068         | 41    |
| two-computers-fail     | the same with a failed step                                                                                | pass                 | 21,107,820      | 48    |
| fields                 | 2 computers change 2 fields of one entry                                                                   | pass                 | 125,727         | 37    |
| author                 | only the author may change an entry, so changes get refused                                                | pass                 | 231,700         | 36    |
| bad-value              | a value that the table cannot take, with a later change under way                                          | pass                 | 13,096          | 29    |
| two-syncs              | 2 syncs side by side, 2 entries, answers of one entry                                                      | pass                 | 471,810         | 37    |
| two-syncs-fail         | 2 syncs side by side and a failed step                                                                     | pass                 | 137,430         | 37    |
| fields-two-syncs       | 2 syncs side by side, 2 fields, a failed step                                                              | pass                 | 6,362,767       | 52    |
| late-commit            | 3 browser writes in 2 containers, one with a slow clock, late commits, cut answers                         | pass                 | 545,809         | 24    |
| late-commit-keys       | the same with 3 entries                                                                                    | pass                 | 1,845,872       | 24    |
| fast-mark              | the same with a computer whose clock runs ahead within the limit                                           | pass                 | 52,031          | 24    |
| split-judge            | a judgment whose commit meets another container's write                                                    | pass                 | 717,920         | 43    |
| tables                 | 2 tables, one loses its mark                                                                               | pass                 | 17,894          | 27    |
| tables-cut             | 2 tables, 3 entries, answers of one entry                                                                  | pass                 | 14,013          | 28    |
| access                 | a person loses the app and gets the app back, a failed step                                                | pass                 | 52,099          | 38    |
| reinstall              | the app is reinstalled in the cloud, a failed step                                                         | pass                 | 43,554          | 37    |
| reinstall-two-syncs    | the same reinstall beside a second sync                                                                    | pass                 | 59,167          | 35    |
| update                 | the app is updated on the computer beside a second sync                                                    | pass                 | 426,506         | 46    |
| own-rows               | own rows fill the first answer                                                                             | pass                 | 18,608          | 37    |
| own-rounds             | 3 requests for own rows, of which some push                                                                | pass                 | 217,391         | 38    |
| many-changes           | requests that hold one change of 3                                                                         | pass                 | 85,334          | 44    |
| no-room                | answers with room for one change or entry                                                                  | pass                 | 83,648          | 35    |
| restart                | 2 restarts and a failed step                                                                               | pass                 | 204,232         | 47    |
| fast-clock             | 2 computers, one clock beyond the limit                                                                    | pass                 | 434,396         | 42    |
| fast-lost              | the same clock and a failed step, before the first time gets acceptable                                    | pass                 | 9,781           | 29    |
| world                  | 2 tables, and a failed step, an update, a reinstall, a lost mark and 2 changes of the right in one history | pass                 | 2,899,694       | 37    |
| settle                 | 2 computers and a browser                                                                                  | pass                 | 4,767           | 27    |
| settle-endless         | the same, and the own rows never end (also `EntriesTravel`)                                                | pass                 | 3,431           | 26    |
| settle-syncs           | 2 syncs side by side, cut answers                                                                          | pass                 | 37,248          | 31    |
| settle-access          | a person loses the app and gets the app back                                                               | pass                 | 8,790           | 32    |
| settle-marks           | a table loses its mark, a reinstall in the cloud                                                           | pass                 | 354             | 22    |
| settle-restart         | a restart and a failed step                                                                                | pass                 | 7,714           | 27    |
| settle-world           | a lost right, a lost mark, a reinstall and a restart                                                       | pass                 | 55,861          | 36    |
| settle-fast            | a clock beyond the limit                                                                                   | pass                 | 733             | 25    |
| settle-own-rows        | own rows fill the first answer                                                                             | pass                 | 7,361           | 34    |
| finding-fast-way-back  | finding 1                                                                                                  | NoWayBack            |                 |       |
| finding-fast-repeat    | finding 2                                                                                                  | RepeatChangesNothing |                 |       |
| finding-mark-returns   | finding 3                                                                                                  | NoEntrySkipped       |                 |       |
| finding-late-refusal   | finding 4                                                                                                  | NoWaitingLost        |                 |       |
| finding-loop-clock     | finding 5, a clock beyond the limit                                                                        | LoopEndsWithItsStart |                 |       |
| finding-loop-many      | finding 5, more changes than a request holds                                                               | LoopEndsWithItsStart |                 |       |
| finding-loop-later     | finding 5, a change that the cloud puts off                                                                | LoopEndsWithItsStart |                 |       |
| before-long-sync       | the simpler rule: only the first request carries the shared part                                           | EntriesTravel        |                 |       |
| before-loop            | the simpler rule: the loop ends when nothing waits                                                         | NoLoopForLaterWrites |                 |       |
| mutant-one-time        | the position is one highest time                                                                           | NoEntrySkipped       |                 |       |
| mutant-floor-now       | the floor of the position is the cloud's clock                                                             | NoEntrySkipped       |                 |       |
| mutant-cut-ignored     | the floor ignores that an answer was cut                                                                   | NoEntrySkipped       |                 |       |
| mutant-no-overtaken    | an overtaken answer still counts                                                                           | NoEntrySkipped       |                 |       |
| mutant-overtaken-ends  | an overtaken answer ends its sync                                                                          | SyncBringsAll        |                 |       |
| mutant-moves-only      | a full first answer ends the sync                                                                          | SyncBringsAll        |                 |       |
| mutant-rest-forgotten  | the computer forgets changes beyond the size of a request                                                  | SyncBringsAll        |                 |       |
| mutant-room-silent     | the cloud does not say that an answer had no room                                                          | SyncBringsAll        |                 |       |
| mutant-ends-all        | an answer ends a later change of the same field too                                                        | NoWaitingLost        |                 |       |
| mutant-no-condition    | a commit does not check the entry that it read                                                             | NoAcceptedLost       |                 |       |
| mutant-arrival-time    | a change counts from its arrival                                                                           | RepeatChangesNothing |                 |       |
| mutant-clock-now       | the cloud gives its own time, not one after the entry                                                      | NoWayBack            |                 |       |
| mutant-silence-ends    | a cloud without an entry for the app ends the copy                                                         | NoWaitingLost        |                 |       |
| mutant-stale-refusal   | a remembered refusal counts                                                                                | NoWaitingLost        |                 |       |
| mutant-refusal-ignored | a refusal ends no copy                                                                                     | NoCopyWithoutTheApp  |                 |       |
| mutant-refused-stays   | a refused value stays in the entry                                                                         | RefusedLeaves        |                 |       |
| mutant-folds-away      | a write during a sync starts none                                                                          | NoWriteForgotten     |                 |       |
| mutant-restart-forgets | a restart starts no sync                                                                                   | NoWriteForgotten     |                 |       |
| witness-refused        | a refusal reaches the list                                                                                 | NeverRefused         |                 |       |
| witness-overtaken      | a later answer overtakes one                                                                               | NeverOvertaken       |                 |       |
| witness-reinstall      | an answer of silence meets a waiting change                                                                | NeverSilent          |                 |       |
| witness-given-time     | the cloud gives a time                                                                                     | NeverGivenTime       |                 |       |
| witness-repeated       | a change arrives twice                                                                                     | NeverRepeated        |                 |       |
| witness-conflict       | two writers meet                                                                                           | NeverConflict        |                 |       |

## Action-to-code map

| Action                                           | Code                                                                                                                                                                                                                          |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WriteHere`                                      | `SqliteSharedEntryApplier.write` in `storage-sqlite/src/app-syncable/apply-shared.ts`                                                                                                                                         |
| `BrowserBegins`, `Commit`                        | `DsqlSharedEntryApplier.write` and `storeSharedEntry` in `storage-aurora-dsql/src/app-syncable/apply-shared.ts`. The clock gives the time before the commit, and the condition on `updated_at` lets a late writer start again |
| `Request`, `Oldest`                              | `buildSharedRequest`, `waitingChanges` in `storage-sqlite/src/app-syncable/shared-sync.ts`                                                                                                                                    |
| `StartSync`, `Follows`, `OwnRound`, `RoundFails` | `createSharedEntriesTransport` in `sync-engine/src/transports/shared-entries-transport.ts`                                                                                                                                    |
| `due`                                            | `scheduleNudge` in `apps/local-data-server/sync-supervisor.ts`, and the rerun in `engine-runner.ts`                                                                                                                           |
| `Arrive`                                         | The check of the app in `cloud-data-server/src/api-handler.ts`, and `answerSharedPart` in `app-shared-data.ts`                                                                                                                |
| `Judge`, `Judgment`                              | `judge`, `judgeStored` in `storage-aurora-dsql/src/app-syncable/shared-exchange.ts`                                                                                                                                           |
| `News`, `TableNews`                              | `readNews` in the same file, and `nextMark` in `shared-mark.ts`                                                                                                                                                               |
| `LandAnswer`, `TakeAnswer`, `Lay`, `GiveTimes`   | `takeSharedAnswer` and `AnswerTaker` in `shared-sync.ts`                                                                                                                                                                      |
| `LandRefusal`, `LandNoTable`                     | `takeSharedRefusal`, and the answer without a member in `takeSharedAnswer`                                                                                                                                                    |
| `UpdateApp`                                      | `reloadSharedCopies` in `storage-sqlite/src/app-syncable/namespace.ts`                                                                                                                                                        |

Two syncs of one computer (`Sessions = 2`) stand for a reinstall of the app while a request is under way, and for two data servers on one folder.

## What is not modelled

- Deletions and the right of an admin to delete. A deletion is one more value of a field here.
- Sizes. An answer has room for a number of changes and entries, and an own row takes one place. The limit in bytes of a request is a number of changes.
- An entry that is too large after a merge. `BadWrites` refuses the change whole, as the cloud does.
- The 120 seconds in which a container remembers that a person may use the app. The model reads the right with each request. `mutant-stale-refusal` shows why a remembered refusal needs a second read.
- The groups in a person's token, which are up to fifteen minutes old. They decide about "All apps" and about common data, and the cloud then answers a computer that common data is missing. This answer never ends the copy. Only an admin's list that lacks the app ends it, and the cloud reads the list with the request, as `access` does.
- A refusal of a request that pushes own rows. The code ends the copy after such a refusal too. The model refuses only requests with the shared part.
- An update on the computer that takes a mark away. The computer then removes the entries without asking the cloud.
- A field that an app's update adds. The model loads every entry again and does not look at new columns.
- An older cloud or an older computer, a cloud restored from a backup, and deleted cloud data.
- A second person on one computer, the end of the sign-in, and "Delete data".
- An uninstall on the computer that lasts. The model lets the app write in each state in which the copy is open.
- A first phase that pushes own rows for ever. `EntriesTravel` assumes that such requests end.
- Real durations. One tick stands for the limit of five minutes, for a transaction, or for the floor of the position, as the constants say. The models show an order of steps, and not how likely the order is.
- More than two computers and one browser, three entries, two tables, two fields and three writes.

## Running

You need Java 11 or later and `tla2tools.jar`. `../exchange-round/README.md` says how to get both. The scripts of that folder do the work.

```sh
./gen-models.sh                          # regenerate models/*.cfg from the table in the script
./check-all.sh                           # every model, compared with expected.txt
QUICK=1 ./check-all.sh                   # only the models tiered "quick" (about five minutes with two workers)
./run.sh models/finding-fast-way-back.cfg   # one model, with TLC's full trace
```

With two workers, `two-computers-fail` takes about 19 minutes, and the other models tiered "slow" take one to four. Set `SECONDS_PER_MODEL=1800` for the first one, because `check-all.sh` stops a model after ten minutes.

CI runs the quick tier in the job `shared-copy-model` of `.github/workflows/ci.yml`. A model that has to fail checks only one rule, so its verdict does not change from run to run.

To change the protocol, change the code and this model together. Then run `./check-all.sh`, and turn a new counterexample into a test on the real code.
