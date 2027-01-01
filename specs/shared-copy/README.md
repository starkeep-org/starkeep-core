# The offline copy of shared entries: TLA+ model

The protocol lets a device keep a copy of a table that all users of an app keep together. The person changes the copy without a connection, and the device sends the changes later. The browser keeps such a copy. This text and the model call each device with a copy a computer. `SharedCopy.tla` models this protocol, and TLC checks each small configuration exhaustively.

`SharedSets.tla` models several sets of one app on one computer, such as all users and a group. It asks what the sets do to each other, and what becomes of a person's right in a set.

`BrowserCopy.tla` models one browser with its tabs and the people who use it. It asks who opens a copy, who sees it, and under whose name its changes reach the cloud.

`CopyEnds.tla` models how the copy of one person ends, and what becomes of the person's changes. It knows refused changes, lost groups, an outage of the sign-in service, and an answer that the browser cannot store.

`OneAction.tla` models entries that belong together: a task with its comments, and the number that the cloud gives a task (section "One action and its entries").

The protocol shares only its requests with the exchange round of `../exchange-round`, so the model stands alone.

## Findings

Six findings break a rule of the protocol as it is. A test on the real code shows findings 1 and 3. Findings 2, 4 and 6 rest on the model and on reading the code. Each of these five needs several rare events at once. Finding 5 is a known limit. The other models of the protocol break no rule.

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

6. **A deleted entry can come back from a request that arrives late** (`finding-late-addition`). A computer adds an entry, and its request breaks off. The next request brings the entry to the cloud. A cloud operator then uninstalls the app, deletes its data and installs the app again. The first request arrives only now, and the cloud takes the entry as a new one. The request has to be under way during the whole uninstall, deletion and install.

## Deleted data

Each shared table in the cloud has an ID for its stored data, and "Delete data" gives a new one. The mark and each answer name the ID.

- **The cloud compares the ID in the mark.** For another ID, every entry comes again.
- **The computer compares the ID with the one of its own entries.** For another ID, each entry without a waiting change goes.

Both comparisons are necessary. An update of the app on the computer takes the mark away, and a cloud that compares the mark alone then sees a new computer. The computer would keep the deleted entries for ever (`mutant-mark-alone`).

Data from before there were IDs has the ID "first" on both sides, so no computer loads its entries again after the update (`mutant-random-id`).

A person can change a second field of a deleted entry while the cloud refuses the first. The entry then shows both values until the answer to the second one.

## A deleted entry and a closed copy

The cloud refuses a change of an entry that somebody deleted, and the person finds the change in the list of refused changes. Two cases count as kept:

- The change deletes the entry too.
- The entry holds the field with the same time. The cloud took the change before the deletion, and the answer got lost.

`mutant-deleted-kept` takes the refusal away and breaks `NoSilentDeletion`. `mutant-deleted-all` refuses the repeated change too and breaks `ToldOnlyOfLoss`. A change can be reported as lost although the cloud once had it, when its answer got lost, another change replaced it, and somebody then deleted the entry.

A closed copy keeps the person's own changes: the entries with a waiting change, the IDs of their data, and the list of refused changes. The list names the values that the person wrote and the reason, and never the entry of the cloud. The copy's other entries and its position go. `mutant-closed-keeps-all` and `mutant-closed-keeps-mark` keep the entries or the position, and `mutant-closed-drops-list` loses the list.

## Several sets and the right in each

One request carries the changes of all sets, and one answer names the person's sets with the right in each. The sets share the room for changes and the room for news, so a sync can need several requests. `SharedSets.tla` shows what the sharing needs:

- The cloud reads the person's sets and rights for each request, before the judgment. The right that the copy names decides only what the page offers (`sets-mutant-trusts-copy`).
- The answer names every right, also beside no news (`sets-mutant-right-news`).
- The name of a put-off change holds its set, because two sets can hold the same key (`sets-mutant-tried-entry`).
- A sync goes on after an answer that names a set without a copy (`sets-mutant-list-ignored`), after one that ends a set (`sets-mutant-loss-stands-still`), and after a refusal of a change that the person has changed again (`sets-mutant-newer-stands-still`). Without the last two, the changes of a lost or refused set fill a request, and those of the other sets wait for the next sync.
- The cloud counts a change that it had taken as kept when the change arrives again after a lost answer, also from a person who can only read by then. The person otherwise reads that a change was refused which everybody sees (`sets-mutant-repeat-refused`).
- A copy ends with its position and its waiting changes. A set that comes back otherwise lacks entries (`sets-mutant-end-keeps-mark`) or sends a change that had gone (`sets-mutant-end-keeps-waiting`).

## The sign-out

No script can read or delete the session cookie, so the app's server alone ends a session, and a sign-out needs a connection. `BrowserCopy.tla` has these steps:

1. The waiting changes reach the cloud, or the person gives them up.
2. The worker asks the server to end the session of this person. The session of somebody else stays (`browser-mutant-names-nobody`).
3. After the answer, the worker deletes the copy. In the other order, a lost request leaves a person signed in without a copy (`browser-mutant-copy-first`).

Between steps 2 and 3, the worker stores no change. Otherwise a page shows a change as done, and the change goes with the copy (`browser-mutant-stores-on`).

The cloud can refuse a waiting change in step 1. The sign-out then stops once and counts the change, because the list of refused changes would go with the copy before the person reads it. `CopyEnds.tla` holds this rule.

Without an answer, the page says that the sign-out needs a connection, and the copy stays. Two rare cases end the session and leave the copy: the answer gets lost, or the tab ends before step 3 (`browser-witness-halfway`). The next sync or the next page then closes the copy, as after any other end of a session.

## The ends of a copy

`CopyEnds.tla` has one worker, one person with a copy, and one more person who can sign in. It shows what each end needs:

- **A sign-out counts each waiting change and each line on the list of refused changes.** It stops until the person gives them up. A line stays on the list until the person closes it, so a restart of the worker or an older sync changes nothing (`ends-mutant-forgets-loss`, `ends-mutant-counts-no-older`, `ends-mutant-counts-loss`).
- **Only the app's server says that a session ended.** During an outage of the sign-in service, the server says that it does not know (`ends-mutant-outage-ends`). The cloud answers an exchange with 401 also when one of its servers cannot read the service's keys. When the app's server has just confirmed the session, such an answer ends nothing (`ends-mutant-cloud-ends`).
- **A sign-out needs no sign-in service.** A sync without an answer does not stop a sign-out without a change (`ends-mutant-stops-offline`). The worker names the changes also during an outage, so the person can give them up (`ends-mutant-asks-nothing`). The app's server then reads the person's name from the unchecked token, only to spare the session of another person (`ends-mutant-reads-no-name`).
- **An answer that fails to land still ends a lost group**, and nothing else (`ends-mutant-failure-takes-all`, `ends-mutant-names-take-all`, `ends-mutant-lost-stays`).

**Three losses have no word.** The rule `NoSilentLoss` leaves the first two out, and the model does not have the third one:

- The changes of a lost group leave with the group, both the waiting ones and the refused ones.
- When a full disk holds up the removal of a lost group, the whole copy goes, with the changes that wait. In the code, the same happens at the end of a session.
- When an app moves to another address, the browser sends the waiting changes and then deletes the copy at the old address. The list of refused changes goes with the copy, and nobody is asked.

**Three limits stay:**

- The cloud takes no exchange from a computer whose clock is off by more than five minutes. The app's server still confirms the session, so the copy stays open as without a connection. A lost group then leaves only once the clock is right. The model has no wrong clock.
- When the browser has no token left during an outage, nobody can tell whose session it is, so a sign-out can end the session of another person.
- A worker can end between a failed removal and the deletion of the copy (`ends-witness-restarts-before-going`). The lost group then stays until the next sync (`ends-settle-lost`).

## One action and its entries

An app declares that a comment belongs to a task, and that the cloud numbers the tasks (STA-679). The cloud then finishes the whole action in the transaction that stores the one change. `OneAction.tla` models this with two people, a copy for each, and the app's server, which writes without a copy. `packages/storage-aurora-dsql/src/app-syncable/whole-action.ts` and the views in `packages/storage-sqlite/src/app-syncable/shared-copy.ts` follow the model. `packages/storage-aurora-dsql/__tests__/integration/linked-histories.test.ts` checks the same properties on the real code.

An entry has one value and its deletion here, each with a time. `SharedCopy.tla` checks how fields, positions and cut answers travel.

Four decisions of the design come from these models:

- **The cloud marks the comments in the transaction that marks the task.** A later transaction leaves them for a moment without their task (`action-mutant-parts-later`).
- **A task that arrives already deleted takes its comments along too.** A person adds a task and a comment and deletes the task before the first sync. The comment arrives first (`action-mutant-updates-alone`).
- **A missing task says nothing about a comment.** The task can arrive later (`action-mutant-missing-is-deleted`).
- **The copy marks the task alone, and its reading hides the comments.** A refused deletion then needs no repair (`action-mutant-copy-marks-parts`).

Three findings belong to these models:

1. **Without a lock on the task, a comment can stay under a task that somebody deletes in the same moment** (`action-finding-late-part`). The deletion reads the comments, and a new one lands before the deletion ends. Nobody sees the comment. The cloud therefore reads the task with `SELECT … FOR UPDATE`. The lock has to work in both directions, because `action-finding-late-part-one-way` fails with a lock that stops only the later comment. Two connections to Aurora DSQL showed on 2027-01-01 that the second commit fails in either order, so `Lock = "both"` describes the cloud. `action-unlocked` shows that every other rule holds without a lock. On Aurora DSQL, two comments on one task also meet each other, and one of them runs again. The model leaves this repetition out.
2. **A task that a person deletes and adds again in one browser before the next sync keeps its comments** (`action-finding-undone-here`). The two changes become one, so the cloud never hears of a deletion, and everybody goes on seeing the comments. After a sync between the two, the task comes back alone.
3. **A comment on the list of refused changes can be stored after all** (`action-finding-told-yet-stored`). A request with the comment breaks off, a second one brings the refusal, somebody adds the task again, and the first request arrives only now. The request has to be under way the whole time.

## The rule about when a sync asks

Each request of a sync that pushes no own rows carries the shared part. The loop at the end of a sync goes on only while the last answer says "more". A change that the cloud put off in this sync goes behind the others, and the sync goes on until each change had one try. Without this order, changes with a field that the cloud does not know yet would hold back every later one (`mutant-later-first`, `mutant-later-ends`). A later write starts a sync of its own. The loop ends for an app that changes a few entries, and finding 5 names the exceptions. Two models hold a simpler rule, in which the first request alone carries the shared part and the loop goes on until nothing waits. Both fail:

- `before-long-sync`: shared entries wait as long as a sync loads the person's own rows.
- `before-loop`: the loop goes on for every write that comes after the request, so any app that writes without a pause keeps the sync going.

## Rules

- **NoEntrySkipped.** When the position of a copy covers an entry of the cloud, the copy holds this version of the entry, apart from fields that wait.
- **NoAcceptedLost.** The cloud holds the accepted value with the latest time in each field.
- **NoWaitingLost.** A change waits until the cloud has judged it. A change also outlives the end of the sign-in and deleted data. The exceptions are a change that the person replaced, and the changes that leave with the app, with a set or with a table that lost its mark.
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
  - The sign-in ended, or somebody deleted the data in the cloud.
- **NoLoopForLaterWrites.** A sync that had room for all that waited when it asked, and that has an answer to each change and all news, does not go on for a later write.
- **LoopEndsWithItsStart.** The loop does not go on once all that waited at the start of the sync has its judgment, unless the cloud has more news. The protocol breaks this rule (finding 5), so only the models of the finding check it.
- **NoDeletedEntryShown.** After an answer about the new data, the copy shows no deleted value, apart from an entry with a change that waits.
- **NoDeletedEntryReturns.** A deleted entry comes back only from a computer on which it still waits as a new one. The protocol breaks this rule (finding 6).
- **ReloadsOnce.** A copy loads its entries again only after somebody deleted the data, and only once.
- **ClosedHoldsOwnChanges.** Without a sign-in, a copy holds of the entries only the ones with a waiting change, and its list of refused changes names only values of the person.
- **NoSilentDeletion.** A change of an entry that somebody deleted counts as kept only when the cloud had taken it before the deletion.
- **ToldOnlyOfLoss.** The cloud's entry holds no value that the list of refused changes names.
- In the browser models:
  - **OneWriter.** At most one worker has a person's copy open.
  - **AnsweredIsStored.** A change that a page showed as done waits in a copy, or the cloud has it, or the person gave it up at a sign-out.
  - **RepeatIsOneChange.** A change that a page sends again counts once.
  - **OwnNameAlone.** No change goes out under another name.
  - **ShowsOnePerson.** A tab shows the copy of the remembered person until it hears of an end.
  - **SignOutHolds.** After a sign-out, no tab shows the copy until the person signs in again. The session and the copy are gone.
  - **EndsOwnSession.** No sign-out ends the app's session of another person.
- In `CopyEnds.tla`:
  - **NoSilentLoss.** A change of the person is in the cloud, waits, or stands on the list of refused changes, unless the person closed its line or gave it up at a sign-out. The section "The ends of a copy" names the exceptions.
  - **OutageEndsNothing.** A copy closes only when the session has ended.
  - **LostGroupLeaves** and **OtherGroupStays.** A lost group leaves with the answer that leaves it out, also when the browser cannot store this answer. No other group leaves with it.
  - **EndsOwnSession.** No sign-out ends the app's session of another person whom the token names.
  - **GoneIsGone.** A copy that a sign-out deleted holds nothing.
  - **SignOutEnds**, a liveness property. A person who repeats the sign-out and agrees to each loss gets signed out.
  - **SessionCloses**, a liveness property. After a session ended, the entries of other people leave, unless the person signs in again.
  - **LostGroupLeavesAtLast**, a liveness property. A lost group leaves also after a full disk and a restart.
- **NoWriteForgotten.** Every waiting change has a sync that starts soon, or a sync under way that has met the change or will still ask. This holds after a restart as well. After a change that the cloud put off, and after a cloud that says nothing about the app, nothing plans a sync at once. The idle timer then starts the next one. A computer with a notice connection has no idle timer, so the next notice, the next renewal of the connection or the next start of the data server does it.
- In `SharedSets.tla`:
  - **OtherSetStays** and **LostSetLeaves.** An answer without a set ends the copy of this set, and of no other one.
  - **NoEntrySkipped.** A copy whose position names the cloud's version holds the entry, also in a set that came back.
  - **GoneStaysGone.** A change that left with its set never waits in the copy of the set that came back.
  - **NoChangeBeyondTheRight.** The cloud takes a change only with a right to write that the person had at some moment of the request.
  - **RefusalTold.** The person reads of each refused change, unless a later change replaced it or the set or the app went.
  - **ToldOnlyOfLoss.** The cloud's entry holds no change that the list of refused changes names.
  - **EverySetGetsItsTurn.** A sync without a fault brings the news of every set from before its start, and the cloud sees every change that waited then.
  - **RightArrives.** After such a sync, each copy holds a right that the person had during the sync. The two last rules hold for a browser, which runs one sync at a time.
- In `OneAction.tla`:
  - **PartsGoAlong.** No comment stands in the cloud without its deleted task.
  - **EarlyPartStays.** A comment that arrived before its task stays, unless somebody deleted the task or the comment.
  - **LatePartTold.** A comment that the cloud refused for its task waits, or stands on its author's list of refused changes.
  - **RefusalRestores.** A copy without a waiting change and with all news shows the entries of the cloud, also after a refused deletion.
  - **HiddenWithTask.** A copy shows no comment of a task that it holds as deleted.
  - **BackAlone.** A comment that went along comes back only when its author adds the comment again.
  - **OneNumber** and **NumberStays.** No two tasks have one number, a number never changes, and no later task gets it.
  - **NumberArrives.** A task that the cloud kept has its number in the copy, also when the answer brings no news.
  - **BackAloneInCopy** and **ToldOnlyOfLoss** fail, and only findings 2 and 3 of section "One action and its entries" check them.
- **Settles**, a liveness property. Once nobody writes, every copy equals the cloud, and a computer whose person lost the app holds nothing.
- **EntriesTravel**, a liveness property. The cloud judges each waiting change, also when the own rows of a sync never end.

The liveness properties assume that a computer goes on starting syncs, that each step of a sync that stays possible happens, and that a container takes a request that waits again and again.

## Results

`./check-all.sh` compares each verdict with `expected.txt`. Every `pass` is exhaustive. The number of states of a model that has to fail changes from run to run, so the table leaves the number out. With more than one worker, the depth can differ by a few steps between two runs. The models `mutant-*` take one rule of the protocol out, and `witness-*` show that a history happens in the models. Both have to fail.

| Model                              | Shape                                                                                                      | Expected and got         | Distinct states | Depth |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------ | --------------- | ----- |
| lost-answers                       | 2 lost or failed steps, 3 writes                                                                           | pass                     | 36,268          | 34    |
| two-computers                      | 2 computers, 2 containers, a browser                                                                       | pass                     | 574,068         | 41    |
| fields                             | 2 computers change 2 fields of one entry                                                                   | pass                     | 125,727         | 37    |
| author                             | only the author may change an entry, so changes get refused                                                | pass                     | 233,666         | 36    |
| bad-value                          | a value that the table cannot take, with a later change under way                                          | pass                     | 13,205          | 29    |
| two-syncs                          | 2 syncs side by side, 2 entries, answers of one entry                                                      | pass                     | 471,810         | 37    |
| two-syncs-fail                     | 2 syncs side by side and a failed step                                                                     | pass                     | 142,576         | 37    |
| late-commit                        | 3 browser writes in 2 containers, one with a slow clock, late commits, cut answers                         | pass                     | 545,809         | 24    |
| late-commit-keys                   | the same with 3 entries                                                                                    | pass                     | 1,845,872       | 24    |
| fast-mark                          | the same with a computer whose clock runs ahead within the limit                                           | pass                     | 52,031          | 24    |
| split-judge                        | a judgment whose commit meets another container's write                                                    | pass                     | 717,920         | 43    |
| tables                             | 2 tables, one loses its mark                                                                               | pass                     | 17,894          | 27    |
| tables-cut                         | 2 tables, 3 entries, answers of one entry                                                                  | pass                     | 15,123          | 28    |
| access                             | a person loses the app and gets the app back, a failed step                                                | pass                     | 52,725          | 38    |
| reinstall                          | the app is reinstalled in the cloud, a failed step                                                         | pass                     | 44,063          | 37    |
| reinstall-two-syncs                | the same reinstall beside a second sync                                                                    | pass                     | 59,167          | 35    |
| update                             | the app is updated on the computer beside a second sync                                                    | pass                     | 426,506         | 46    |
| own-rows                           | own rows fill the first answer                                                                             | pass                     | 19,988          | 37    |
| fast-clock                         | 2 computers, one clock beyond the limit                                                                    | pass                     | 434,396         | 42    |
| fast-lost                          | the same clock and a failed step, before the first time gets acceptable                                    | pass                     | 10,048          | 29    |
| fields-two-syncs                   | 2 syncs side by side, 2 fields, a failed step                                                              | pass                     | 6,670,620       | 52    |
| two-computers-fail                 | the same with a failed step                                                                                | pass                     | 21,260,054      | 48    |
| world                              | 2 tables, and a failed step, an update, a reinstall, a lost mark and 2 changes of the right in one history | pass                     | 3,176,779       | 37    |
| own-rounds                         | 3 requests for own rows, of which some push                                                                | pass                     | 313,638         | 43    |
| many-changes                       | requests that hold one change of 3                                                                         | pass                     | 89,744          | 44    |
| no-room                            | answers with room for one change or entry                                                                  | pass                     | 87,926          | 35    |
| restart                            | 2 restarts and a failed step                                                                               | pass                     | 206,852         | 47    |
| settle-endless                     | the same, and the own rows never end (also `EntriesTravel`)                                                | pass                     | 3,431           | 26    |
| settle                             | 2 computers and a browser                                                                                  | pass                     | 4,767           | 27    |
| settle-syncs                       | 2 syncs side by side, cut answers                                                                          | pass                     | 37,248          | 31    |
| settle-access                      | a person loses the app and gets the app back                                                               | pass                     | 9,016           | 32    |
| settle-marks                       | a table loses its mark, a reinstall in the cloud                                                           | pass                     | 386             | 22    |
| settle-restart                     | a restart and a failed step                                                                                | pass                     | 7,807           | 27    |
| settle-world                       | a lost right, a lost mark, a reinstall and a restart                                                       | pass                     | 57,158          | 36    |
| settle-fast                        | a clock beyond the limit                                                                                   | pass                     | 733             | 25    |
| settle-own-rows                    | own rows fill the first answer                                                                             | pass                     | 9,925           | 34    |
| finding-fast-repeat                | finding 2                                                                                                  | RepeatChangesNothing     |                 |       |
| finding-fast-way-back              | finding 1                                                                                                  | NoWayBack                |                 |       |
| finding-mark-returns               | finding 3                                                                                                  | NoEntrySkipped           |                 |       |
| finding-late-refusal               | finding 4                                                                                                  | NoWaitingLost            |                 |       |
| finding-loop-clock                 | finding 5, a clock beyond the limit                                                                        | LoopEndsWithItsStart     |                 |       |
| finding-loop-many                  | finding 5, more changes than a request holds                                                               | LoopEndsWithItsStart     |                 |       |
| finding-loop-later                 | finding 5, a change that the cloud puts off                                                                | LoopEndsWithItsStart     |                 |       |
| mutant-one-time                    | the position is one highest time                                                                           | NoEntrySkipped           |                 |       |
| mutant-floor-now                   | the floor of the position is the cloud's clock                                                             | NoEntrySkipped           |                 |       |
| mutant-cut-ignored                 | the floor ignores that an answer was cut                                                                   | NoEntrySkipped           |                 |       |
| mutant-no-overtaken                | an overtaken answer still counts                                                                           | NoEntrySkipped           |                 |       |
| mutant-overtaken-ends              | an overtaken answer ends its sync                                                                          | SyncBringsAll            |                 |       |
| mutant-moves-only                  | a full first answer ends the sync                                                                          | SyncBringsAll            |                 |       |
| mutant-ends-all                    | an answer ends a later change of the same field too                                                        | NoWaitingLost            |                 |       |
| mutant-no-condition                | a commit does not check the entry that it read                                                             | NoAcceptedLost           |                 |       |
| mutant-arrival-time                | a change counts from its arrival                                                                           | RepeatChangesNothing     |                 |       |
| mutant-silence-ends                | a cloud without an entry for the app ends the copy                                                         | NoWaitingLost            |                 |       |
| mutant-stale-refusal               | a remembered refusal counts                                                                                | NoWaitingLost            |                 |       |
| mutant-refusal-ignored             | a refusal ends no copy                                                                                     | NoCopyWithoutTheApp      |                 |       |
| mutant-refused-stays               | a refused value stays in the entry                                                                         | RefusedLeaves            |                 |       |
| mutant-clock-now                   | the cloud gives its own time, not one after the entry                                                      | NoWayBack                |                 |       |
| mutant-rest-forgotten              | the computer forgets changes beyond the size of a request                                                  | SyncBringsAll            |                 |       |
| mutant-room-silent                 | the cloud does not say that an answer had no room                                                          | SyncBringsAll            |                 |       |
| mutant-folds-away                  | a write during a sync starts none                                                                          | NoWriteForgotten         |                 |       |
| mutant-restart-forgets             | a restart starts no sync                                                                                   | NoWriteForgotten         |                 |       |
| before-long-sync                   | the simpler rule: only the first request carries the shared part                                           | EntriesTravel            |                 |       |
| before-loop                        | the simpler rule: the loop ends when nothing waits                                                         | NoLoopForLaterWrites     |                 |       |
| witness-refused                    | a refusal reaches the list                                                                                 | NeverRefused             |                 |       |
| witness-overtaken                  | a later answer overtakes one                                                                               | NeverOvertaken           |                 |       |
| witness-reinstall                  | an answer of silence meets a waiting change                                                                | NeverSilent              |                 |       |
| witness-given-time                 | the cloud gives a time                                                                                     | NeverGivenTime           |                 |       |
| witness-repeated                   | a change arrives twice                                                                                     | NeverRepeated            |                 |       |
| witness-conflict                   | two writers meet                                                                                           | NeverConflict            |                 |       |
| sign-out                           | 2 ends of a sign-in, a failed step                                                                         | pass                     | 166,733         | 43    |
| sign-out-two-syncs                 | the end of a sign-in beside 2 syncs                                                                        | pass                     | 726,063         | 48    |
| sign-out-access                    | the end of a sign-in, and a right that goes and comes back                                                 | pass                     | 57,206          | 34    |
| sign-out-author                    | 2 computers with refused changes, and the end of a sign-in                                                 | pass                     | 176,720         | 43    |
| deleted                            | the data is deleted in a reinstall                                                                         | pass                     | 10,102          | 34    |
| deleted-keys                       | the same with 2 entries                                                                                    | pass                     | 54,104          | 34    |
| deleted-fields                     | the same with 2 fields                                                                                     | pass                     | 25,743          | 34    |
| deleted-cut                        | the same with 2 tables, 3 entries, answers of one entry                                                    | pass                     | 265,033         | 36    |
| deleted-update                     | the same, and an update of the app on the computer                                                         | pass                     | 6,879           | 29    |
| deleted-computers                  | the same with 2 computers                                                                                  | pass                     | 121,965         | 36    |
| deleted-many                       | the same with more changes than a request holds                                                            | pass                     | 16,056          | 34    |
| deleted-sign-out                   | the same, and the end of a sign-in                                                                         | pass                     | 68,632          | 44    |
| deleted-fail                       | the same with a failed step, without the rule of finding 6                                                 | pass                     | 24,940          | 31    |
| later-field                        | a change with a field that the cloud does not know yet                                                     | pass                     | 118,820         | 41    |
| later-many                         | 2 such changes before another one, requests of one change                                                  | pass                     | 8,836           | 42    |
| later-no-room                      | such a change, answers with room for one                                                                   | pass                     | 12,546          | 41    |
| deleted-world                      | deleted data, an update, a sign-out, 2 changes of the right and a failed step                              | pass                     | 2,365,252       | 43    |
| settle-sign-out                    | the end of a sign-in and a failed step                                                                     | pass                     | 10,122          | 29    |
| settle-deleted                     | the data is deleted in a reinstall                                                                         | pass                     | 1,950           | 28    |
| settle-later                       | a field that the cloud knows only after its update                                                         | pass                     | 480             | 29    |
| finding-late-addition              | finding 6                                                                                                  | NoDeletedEntryReturns    |                 |       |
| mutant-data-ignored                | the computer ignores the ID of the data                                                                    | NoDeletedEntryShown      |                 |       |
| mutant-mark-alone                  | the cloud alone compares the ID                                                                            | NoDeletedEntryShown      |                 |       |
| mutant-data-drops-waiting          | deleted data takes waiting changes along                                                                   | NoWaitingLost            |                 |       |
| mutant-old-mark                    | the computer keeps the mark of the deleted data                                                            | ReloadsOnce              |                 |       |
| mutant-random-id                   | data without an ID gets a random one in each answer                                                        | ReloadsOnce              |                 |       |
| mutant-drop-first                  | the tables go before the ID changes                                                                        | ShowsTheTruth            |                 |       |
| mutant-sign-out-drops-waiting      | the end of a sign-in deletes waiting changes                                                               | NoWaitingLost            |                 |       |
| mutant-sign-out-leaves             | the end of a sign-in deletes nothing                                                                       | ClosedHoldsOwnChanges    |                 |       |
| mutant-late-fills                  | an answer fills a closed copy                                                                              | ClosedHoldsOwnChanges    |                 |       |
| mutant-later-first                 | a change that was put off stays in front                                                                   | SyncBringsAll            |                 |       |
| mutant-later-ends                  | the sync ends before each change had one try                                                               | SyncBringsAll            |                 |       |
| sets-leave                         | 2 sets, the person leaves and joins                                                                        | pass                     | 20,147          | 28    |
| sets-two-syncs                     | the same with 2 syncs side by side                                                                         | pass                     | 1,173,912       | 46    |
| sets-fail                          | 3 rights, with a lost answer                                                                               | pass                     | 181,452         | 32    |
| sets-app                           | 2 sets, and the app goes and comes back                                                                    | pass                     | 27,282          | 29    |
| sets-rights                        | 3 changes of a right                                                                                       | pass                     | 429,382         | 33    |
| sets-room                          | room for 1 change and 1 entry, 3 rights                                                                    | pass                     | 126,168         | 28    |
| sets-later                         | the same, and the cloud puts the changes of one set off                                                    | pass                     | 6,642           | 31    |
| sets-settle                        | the same room, rights and the app change                                                                   | pass                     | 301,006         | 33    |
| sets-mutant-one-ends-all           | one lost set ends all copies                                                                               | OtherSetStays            |                 |       |
| sets-mutant-one-id                 | the ID of one copy stands for all                                                                          | NoWaitingLost            |                 |       |
| sets-mutant-loss-ignored           | a lost set ends no copy                                                                                    | LostSetLeaves            |                 |       |
| sets-mutant-no-overtaken           | an overtaken answer still counts                                                                           | NoEntrySkipped           |                 |       |
| sets-mutant-first-fills            | the first set uses the room up, and the request says that nothing waits                                    | EverySetGetsItsTurn      |                 |       |
| sets-mutant-tried-entry            | the name of a put-off change lacks its set                                                                 | EverySetGetsItsTurn      |                 |       |
| sets-mutant-list-ignored           | a set without a copy starts none                                                                           | EverySetGetsItsTurn      |                 |       |
| sets-mutant-loss-stands-still      | a lost set does not count as progress                                                                      | EverySetGetsItsTurn      |                 |       |
| sets-mutant-newer-stands-still     | a refusal beside a newer change does not count as progress                                                 | EverySetGetsItsTurn      |                 |       |
| sets-mutant-end-keeps-mark         | the position outlives the copy                                                                             | NoEntrySkipped           |                 |       |
| sets-mutant-end-keeps-waiting      | the waiting change outlives the copy                                                                       | GoneStaysGone            |                 |       |
| sets-mutant-trusts-copy            | the cloud judges by the right that the copy names                                                          | NoChangeBeyondTheRight   |                 |       |
| sets-mutant-silent-refusal         | a change without a right goes without a word                                                               | RefusalTold              |                 |       |
| sets-mutant-repeat-refused         | a change that the cloud had taken counts as refused when it arrives again                                  | ToldOnlyOfLoss           |                 |       |
| sets-mutant-right-news             | the right comes only beside news                                                                           | RightArrives             |                 |       |
| sets-witness-refused               | the cloud refuses a change                                                                                 | NeverRefused             |                 |       |
| sets-witness-requests              | a sync needs several requests                                                                              | NeverSeveralRequests     |                 |       |
| sets-witness-both                  | one request carries changes of 2 sets                                                                      | NeverBoth                |                 |       |
| sets-witness-comes-back            | a set comes back after a change left with it                                                               | NeverComesBack           |                 |       |
| sets-witness-between               | a right changes between the cloud's read and its judgment                                                  | NeverBetween             |                 |       |
| sign-out-keys                      | 2 entries, the end of a sign-in, a failed step                                                             | pass                     | 349,270         | 37    |
| sign-out-deleted-keys              | 2 entries, the end of a sign-in, deleted data                                                              | pass                     | 37,437          | 34    |
| gone                               | an entry gets deleted, 4 writes                                                                            | pass                     | 7,526           | 32    |
| gone-fail                          | the same with a failed step                                                                                | pass                     | 12,422          | 29    |
| gone-fields                        | 2 fields, a deletion and a failed step                                                                     | pass                     | 368,281         | 35    |
| gone-two                           | 2 devices, and one deletes the entry                                                                       | pass                     | 48,122          | 41    |
| gone-author                        | the same with the rule "author"                                                                            | pass                     | 29,068          | 33    |
| gone-syncs                         | a deletion beside 2 syncs                                                                                  | pass                     | 122,227         | 37    |
| gone-split                         | a deletion while another container judges                                                                  | pass                     | 12,470          | 27    |
| gone-fast                          | a deletion and a clock that runs ahead                                                                     | pass                     | 7,336           | 27    |
| gone-sign-out                      | a deletion and the end of a sign-in                                                                        | pass                     | 6,164           | 28    |
| settle-gone                        | an entry gets deleted                                                                                      | pass                     | 983             | 22    |
| mutant-closed-keeps-all            | a closed copy keeps every entry                                                                            | ClosedHoldsOwnChanges    |                 |       |
| mutant-closed-keeps-mark           | a closed copy keeps its position                                                                           | NoEntrySkipped           |                 |       |
| mutant-closed-drops-list           | a closed copy loses the list of refused changes                                                            | RefusalTold              |                 |       |
| mutant-deleted-kept                | a change of a deleted entry counts as kept                                                                 | NoSilentDeletion         |                 |       |
| mutant-deleted-all                 | a repeated change of a deleted entry counts as refused                                                     | ToldOnlyOfLoss           |                 |       |
| witness-told-of-deletion           | a person hears of a deletion                                                                               | NeverToldOfDeletion      |                 |       |
| witness-deleted-repeat             | a change arrives again after the deletion                                                                  | NeverDeletedRepeat       |                 |       |
| witness-closed-others              | a closed copy lacks an entry of the cloud                                                                  | NeverClosedWithOthers    |                 |       |
| witness-closed-list                | a closed copy holds a refused change                                                                       | NeverClosedWithList      |                 |       |
| browser-tabs                       | 2 tabs, 3 changes, tabs that end                                                                           | pass                     | 1,208,574       | 33    |
| browser-sign-out                   | a sign-out with a waiting change, 2 people, lost answers                                                   | pass                     | 1,593,036       | 38    |
| browser-sign-out-ends              | 2 tabs end, also during the sign-out                                                                       | pass                     | 947,169         | 37    |
| browser-sign-out-again             | 1 tab, 2 sign-outs, 2 sign-ins, a session that runs out                                                    | pass                     | 3,587,613       | 52    |
| browser-two-outs                   | 2 tabs, 2 sign-outs, 2 sign-ins                                                                            | pass                     | 4,700,700       | 57    |
| browser-people                     | 2 people, and a session that runs out                                                                      | pass                     | 163,120         | 38    |
| browser-people-return              | 1 tab, a person who returns, and a forgotten key                                                           | pass                     | 374,715         | 41    |
| browser-mutant-no-lock             | a second tab opens the copy                                                                                | OneWriter                |                 |       |
| browser-mutant-answers-early       | the worker answers before it stores                                                                        | AnsweredIsStored         |                 |       |
| browser-mutant-new-id              | a repeated change gets a new ID                                                                            | RepeatIsOneChange        |                 |       |
| browser-mutant-closed-keeps-all    | a closed copy keeps every entry                                                                            | ClosedHoldsOwnChanges    |                 |       |
| browser-mutant-late-fills          | an answer fills a closed copy                                                                              | ClosedHoldsOwnChanges    |                 |       |
| browser-mutant-registers-anyone    | the key belongs to whoever is signed in                                                                    | OwnNameAlone             |                 |       |
| browser-mutant-tells-nobody        | the other tabs hear of no end                                                                              | ShowsOnePerson           |                 |       |
| browser-mutant-old-answer          | an answer about the session counts after a sign-out                                                        | SignOutHolds             |                 |       |
| browser-mutant-copy-first          | the copy goes before the session ends                                                                      | ShowsOnePerson           |                 |       |
| browser-mutant-stores-on           | the worker stores a change while the session ends                                                          | AnsweredIsStored         |                 |       |
| browser-mutant-names-nobody        | the sign-out ends any session                                                                              | EndsOwnSession           |                 |       |
| browser-witness-takes-over         | a second worker meets a stored change                                                                      | NeverTakesOver           |                 |       |
| browser-witness-two-people         | two tabs show two people                                                                                   | NeverTwoPeople           |                 |       |
| browser-witness-closed-waiting     | a change waits while another person is signed in                                                           | NeverClosedWaiting       |                 |       |
| browser-witness-stale-answer       | an answer from before the sign-out                                                                         | NeverStaleAnswer         |                 |       |
| browser-witness-halfway            | a session that is over beside an open copy                                                                 | NeverHalfway             |                 |       |
| browser-witness-meets-other        | a sign-out while another person is signed in                                                               | NeverMeetsOther          |                 |       |
| ends-refusals                      | 2 groups, 2 lost rights, a lost group, 2 sign-outs, an answer that fails to land, a lost answer            | pass                     | 554,048         | 30    |
| ends-outage                        | 2 outages, a lost right, a lost answer, 2 sign-outs                                                        | pass                     | 48,531          | 28    |
| ends-session                       | a session that runs out, a sign-in of either person, a lost answer, 2 sign-outs                            | pass                     | 87,816          | 27    |
| ends-outage-session                | an outage beside a session that ends and a sign-in                                                         | pass                     | 9,087           | 19    |
| ends-bad                           | 2 answers that fail to land, a lost group, a session that runs out                                         | pass                     | 718,816         | 30    |
| ends-full-disk                     | a removal that fails on a full disk, a session that runs out                                               | pass                     | 118,389         | 26    |
| ends-restart                       | the same, and a worker that ends at any moment                                                             | pass                     | 890,596         | 31    |
| ends-settle                        | a person who insists on the sign-out, with a waiting change and an outage that ends                        | pass                     | 7,297           | 24    |
| ends-settle-silent                 | the same, and the outage never ends                                                                        | pass                     | 24,238          | 28    |
| ends-settle-lost                   | a lost group, a full disk, a session that runs out and a restart                                           | pass                     | 12,128          | 22    |
| ends-settle-close                  | a session that ends, an outage and a lost answer                                                           | pass                     | 6,015           | 19    |
| ends-mutant-stops-offline          | a sign-out stops after a sync without an answer                                                            | SignOutEnds              |                 |       |
| ends-mutant-asks-nothing           | a sign-out during an outage names no waiting change, so nobody can agree                                   | SignOutEnds              |                 |       |
| ends-mutant-cloud-ends             | a 401 of the cloud ends a session that the app's server has just confirmed                                 | OutageEndsNothing        |                 |       |
| ends-mutant-reads-no-name          | a sign-out during an outage ignores whom the token names                                                   | EndsOwnSession           |                 |       |
| ends-mutant-forgets-loss           | a sign-out counts the waiting changes alone                                                                | NoSilentLoss             |                 |       |
| ends-mutant-counts-no-older        | a sign-out passes over a change that stood on the list before                                              | NoSilentLoss             |                 |       |
| ends-mutant-counts-loss            | a sign-out compares the lengths of the lists before and after its sync                                     | NoSilentLoss             |                 |       |
| ends-mutant-outage-ends            | the app's server calls a session ended during an outage                                                    | OutageEndsNothing        |                 |       |
| ends-mutant-failure-takes-all      | an answer that ends a group and fails to land takes the whole copy                                         | NoSilentLoss             |                 |       |
| ends-mutant-names-take-all         | the same only for a name that the browser cannot store                                                     | NoSilentLoss             |                 |       |
| ends-mutant-lost-stays             | a lost group stays when the answer fails to land                                                           | LostGroupLeaves          |                 |       |
| ends-witness-names-loss            | a sign-out names a refused change                                                                          | NeverNamesLoss           |                 |       |
| ends-witness-older-list            | an older refused change goes while a new one comes                                                         | NeverOlderListGoes       |                 |       |
| ends-witness-restarts-before-going | a worker ends between a failed removal and the deletion of the copy                                        | NeverRestartsBeforeGoing |                 |       |
| ends-witness-silent-cloud          | the cloud cannot check a session that goes on                                                              | NeverSilentCloud         |                 |       |
| ends-witness-out-in-silence        | a person signs out during an outage                                                                        | NeverOutInSilence        |                 |       |
| ends-witness-open-in-silence       | a sync gets its answer during an outage                                                                    | NeverOpenInSilence       |                 |       |
| ends-witness-fails-beside-loss     | a change waits after an answer that ended another group failed to land                                     | NeverFailsBesideLoss     |                 |       |
| ends-witness-closed-waiting        | a closed copy holds a waiting and a refused change                                                         | NeverClosedWithWaiting   |                 |       |
| action-early                       | empty at the start, 4 writes, a lost answer                                                                | pass                     | 1,488,613       | 32    |
| action-parts                       | a task with 2 comments, overlapping transactions, the app's server                                         | pass                     | 707,521         | 28    |
| action-parts-late                  | 1 comment, a late request                                                                                  | pass                     | 299,582         | 26    |
| action-parts-server                | 2 writes of the app's server beside the copies                                                             | pass                     | 826,054         | 30    |
| action-refused                     | a person is set to reading alone                                                                           | pass                     | 439,345         | 24    |
| action-refused-lost                | the same with 1 comment and a lost answer                                                                  | pass                     | 2,051,327       | 27    |
| action-large                       | the comments go in several transactions                                                                    | pass                     | 1,777,651       | 35    |
| action-numbers                     | 2 new tasks, overlapping transactions, a lost answer                                                       | pass                     | 1,306,547       | 33    |
| action-numbers-old                 | a task from before the numbers, and a new one                                                              | pass                     | 295,540         | 26    |
| action-numbers-cut                 | answers without news                                                                                       | pass                     | 276,478         | 28    |
| action-unlocked                    | no lock, every rule but `PartsGoAlong`                                                                     | pass                     | 691,112         | 30    |
| action-finding-late-part           | no lock                                                                                                    | PartsGoAlong             |                 |       |
| action-finding-late-part-one-way   | a lock that stops the later comment alone                                                                  | PartsGoAlong             |                 |       |
| action-finding-undone-here         | a deletion and a new addition before one sync                                                              | BackAloneInCopy          |                 |       |
| action-finding-told-yet-stored     | a refused comment arrives again after the task came back                                                   | ToldOnlyOfLoss           |                 |       |
| action-mutant-parts-later          | the comments go in a second transaction                                                                    | PartsGoAlong             |                 |       |
| action-mutant-updates-alone        | a task that arrives deleted leaves its comments                                                            | PartsGoAlong             |                 |       |
| action-mutant-missing-is-deleted   | a missing task counts as a deleted one                                                                     | EarlyPartStays           |                 |       |
| action-mutant-says-kept            | the cloud says "kept" for a refused comment                                                                | LatePartTold             |                 |       |
| action-mutant-copy-marks-parts     | the copy marks the comments too                                                                            | RefusalRestores          |                 |       |
| action-mutant-reads-table          | the reading ignores the deleted task                                                                       | HiddenWithTask           |                 |       |
| action-mutant-parts-come-back      | the comments come back with the task                                                                       | BackAlone                |                 |       |
| action-mutant-no-index             | no unique index                                                                                            | OneNumber                |                 |       |
| action-mutant-skips-deleted        | the highest number leaves out deleted tasks                                                                | NumberStays              |                 |       |
| action-mutant-numbers-again        | a task that comes back gets a new number                                                                   | NumberStays              |                 |       |
| action-mutant-sent-fields-alone    | the answer carries the sent fields alone                                                                   | NumberArrives            |                 |       |
| action-witness-part-goes           | a deletion takes the comment of another person along                                                       | NeverPartGoes            |                 |       |
| action-witness-early-part          | a comment arrives before its task                                                                          | NeverEarlyPart           |                 |       |
| action-witness-late-part           | an author hears of a comment that came too late                                                            | NeverLatePart            |                 |       |
| action-witness-refused-deletion    | a refused deletion shows the comments again                                                                | NeverRefusedDeletion     |                 |       |
| action-witness-hidden              | a copy hides a comment that it holds                                                                       | NeverHidden              |                 |       |
| action-witness-back                | a task comes back without its comment                                                                      | NeverBack                |                 |       |
| action-witness-two-numbers         | two transactions read one highest number                                                                   | NeverTwoNumbers          |                 |       |
| action-witness-after-deleted       | a number follows the one of a deleted task                                                                 | NeverAfterDeleted        |                 |       |
| action-witness-number-alone        | a number arrives without news                                                                              | NeverNumberWithoutNews   |                 |       |
| action-witness-partly-gone         | some comments went, and the task is still there                                                            | NeverPartlyGone          |                 |       |

## Action-to-code map

| Action                                           | Code                                                                                                                                                                                                                          |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WriteHere`                                      | `SqliteSharedEntryApplier.write` in `storage-sqlite/src/app-syncable/apply-shared.ts`                                                                                                                                         |
| `BrowserBegins`, `Commit`                        | `DsqlSharedEntryApplier.write` and `storeSharedEntry` in `storage-aurora-dsql/src/app-syncable/apply-shared.ts`. The clock gives the time before the commit, and the condition on `updated_at` lets a late writer start again |
| `Request`, `Oldest`                              | `buildSharedRequest`, `waitingChanges` in `storage-sqlite/src/app-syncable/shared-sync.ts`                                                                                                                                    |
| `StartSync`, `Follows`, `OwnRound`, `RoundFails` | `createSharedEntriesTransport` in `sync-engine/src/transports/shared-entries-transport.ts`                                                                                                                                    |
| `due`                                            | `round`, `soon` and the timer in `app-client/src/browser/client.ts`                                                                                                                                                           |
| `Arrive`                                         | `answerSharedPart` in `cloud-data-server/src/app-shared-data.ts`, after the check of the app in `api-handler.ts`                                                                                                              |
| `Judge`, `Judgment`                              | `judge`, `judgeStored` in `storage-aurora-dsql/src/app-syncable/shared-exchange.ts`                                                                                                                                           |
| `News`, `TableNews`                              | `readNews` in the same file, and `nextMark` in `shared-mark.ts`                                                                                                                                                               |
| `LandAnswer`, `TakeAnswer`, `Lay`, `GiveTimes`   | `takeSharedAnswer` and `AnswerTaker` in `shared-sync.ts`                                                                                                                                                                      |
| `LandRefusal`, `LandNoTable`                     | `takeSharedRefusal`, and the answer without a member in `takeSharedAnswer`                                                                                                                                                    |
| `EndSignIn`, `SignIn`, `LandClosed`              | `endClosedCopies` in `shared-copy.ts`, called by `closeShared` in `app-client/src/browser/serve.ts`                                                                                                                           |
| `RenewData`, `DropTables`                        | "Delete data" in `admin-installer/src/dsql-ddl.ts`                                                                                                                                                                            |
| `UpdateApp`                                      | `reloadSharedCopies` in `storage-sqlite/src/app-syncable/namespace.ts`                                                                                                                                                        |
| `SignOutBegins`, `SessionEnds`, `CopyGoes`       | `wipe` in `app-client/src/browser/serve.ts`, and `endSession` in `sign-out.ts`                                                                                                                                                |
| `Registers`, `Asks`, `Probe`                     | `syncOnce` and `register` in `app-client/src/browser/serve.ts`, `createSessionRoutes` in `auth/routes.ts`, and `verifyBrowserKey` in `cloud-data-server/src/api-handler.ts`                                                   |
| `Lands`, `AllGoes`                               | `take` in `app-client/src/browser/shared-copy.ts`, and `removeCopy` in `serve.ts`                                                                                                                                             |
| `ClosesList`, `Decides`                          | the address `refused` in `shared-copy.ts`, and `wipe` in `serve.ts`                                                                                                                                                           |

Of `OneAction.tla`, `Judgment`, `Meets` and `After` stand for the function of STA-679 that stores a whole action, and `Lay` and `Taken` for `AnswerTaker` in `shared-sync.ts`.

Two syncs of one computer (`Sessions = 2`) stand for a reinstall of the app while a request is under way, and for two data servers on one folder.

## What is not modelled

- The right of an admin to delete an entry of somebody else. `Del` names the field that a deletion sets, and the other models delete nothing.
- Sizes. An answer has room for a number of changes and entries, and an own row takes one place. The limit in bytes of a request is a number of changes.
- An entry that is too large after a merge. `BadWrites` refuses the change whole, as the cloud does.
- The 120 seconds in which a container remembers that a person may use the app. The model reads the right with each request. `mutant-stale-refusal` shows why a remembered refusal needs a second read.
- A refusal of a request that pushes own rows. The code ends the copy after such a refusal too. The model refuses only requests with the shared part.
- An update on the computer that takes a mark away. The computer then removes the entries without asking the cloud.
- A field that an app's update adds. The model loads every entry again and does not look at new columns.
- An older cloud or an older computer, and a cloud restored from a backup. An older cloud names no data, and the computer then compares nothing. `NewWrites` covers a field that the cloud does not know yet.
- A second person in `SharedCopy.tla`, which the browser models add, and "Delete data" on the device. The end of the sign-in is one action, by a refused renewal. `BrowserCopy.tla` holds the sign-out by the person, which deletes the whole copy. In the code, a full disk can hold the removal of the entries up. The copy is closed meanwhile, and a sign-in before the removal opens it again.
- In `CopyEnds.tla`: the order of tabs, a late answer about the session, a removal that fails at a sign-out, the first load of a group, and a change that another tab makes between the sign-out's question and the person's agreement.
- The author of an entry and deletions in `SharedSets.tla`, where each set has one entry and the later change wins.
- An uninstall on the computer that lasts. The model lets the app write in each state in which the copy is open.
- A first phase that pushes own rows for ever. `EntriesTravel` assumes that such requests end.
- The two reads that find the news of a table, first the keys and then the entries. Both belong to one transaction, and Aurora DSQL answers a whole transaction from one moment, so one step stands for both. The code refuses an answer whose two reads differ.
- In `OneAction.tla`, a comment that moves from one task to another, an entry that names one task in two fields, a comment whose author is not the sender, files, an entry that is too large, and an app's server that adds a comment to a task that the cloud never had. Such a comment can land in the same moment as its task, which arrives already deleted, and no lock helps because no task exists yet.
- In `OneAction.tla`, a cut in the middle of the news. Entries that go along together therefore share one version there. In the code each needs a time of its own.
- Real durations. One tick stands for the limit of five minutes, for a transaction, or for the floor of the position, as the constants say. The models show an order of steps, and not how likely the order is.
- More than two computers and one browser, three entries, two tables, two fields and three writes.

## Running

You need Java 11 or later and `tla2tools.jar`. `../exchange-round/README.md` says how to get both. The scripts of that folder do the work.

```sh
./gen-models.sh                          # regenerate models/*.cfg from the table in the script
./check-all.sh                           # every model, compared with expected.txt
QUICK=1 ./check-all.sh                   # only the models tiered "quick" (about 30 minutes, which three hosted jobs share)
./run.sh models/finding-fast-way-back.cfg   # one model, with TLC's full trace
```

With two workers, `two-computers-fail` takes about 19 minutes, and the other models tiered "slow" take one to four. Set `SECONDS_PER_MODEL=1800` for the first one, because `check-all.sh` stops a model after ten minutes.

CI runs the quick tier in the job `shared-copy-model` of `.github/workflows/ci.yml`. A model that has to fail checks only one rule, so its verdict does not change from run to run.

To change the protocol, change the code and this model together. Then run `./check-all.sh`, and turn a new counterexample into a test on the real code.
