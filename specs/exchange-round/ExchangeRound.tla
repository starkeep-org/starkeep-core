--------------------------- MODULE ExchangeRound ---------------------------
(***************************************************************************)
(* The Drive channel's /sync/exchange round between devices and the cloud. *)
(*                                                                         *)
(* What is modelled (see README.md for the action-to-code table):          *)
(*   - Two streams on one channel, common records and record labels, each  *)
(*     an LWW table keyed by primary key and ordered by HLC.               *)
(*   - Devices write single rows or batches sharing one HLC (a label       *)
(*     batch is stamped with a single clock.now()).                        *)
(*   - A device's round: delta scan of each stream above the peer's        *)
(*     coverage (collectSince, per-author share, HLC-boundary trim with    *)
(*     widening), ceilings as the minimum over streams (computeCeilings),  *)
(*     cut in whole timestamps under the item budget (cutRound).           *)
(*   - The cloud responder applies the shipment ONE STATEMENT AT A TIME,   *)
(*     as DSQL does (each put is its own transaction and raises the        *)
(*     author's high-water coverage entry in node-watermarks.ts), then     *)
(*     scans, cuts and reports coverage.                                   *)
(*   - Rounds of different devices interleave freely on the cloud.         *)
(*   - The cloud Lambda can die, or the response can be lost, at any point *)
(*     after the round starts.                                             *)
(*   - Pull-only rounds (sync() pulls first whenever it owes the peer).    *)
(*   - Apply failures, bounded by MaxHalts and MaxDeviceFails. The cloud   *)
(*     halts the failed row's author for the round and carries on with the *)
(*     others (haltedAuthors); the device carries on past the failed row   *)
(*     and holds that author's watermark below it (brokenAt).              *)
(*   - With DeviceApply = "rows", the device applies a response one row at *)
(*     a time, and its own writes and a crash can land in between.         *)
(*                                                                         *)
(*   - With CloudScan = "measured", the cloud's answer has a limit in bytes *)
(*     as well (Room). The cloud reads records and labels, measures the    *)
(*     rows of an app table, cuts, loads the app rows that the cut chose,  *)
(*     and cuts again by the bytes of the loaded rows. Other rounds write  *)
(*     between these reads, and the app table can fail in both.            *)
(*   - An answer above ReplyMax is lost, and lost again in the next round. *)
(*   - A request has a limit in bytes too (SendRoom). The cloud refuses a  *)
(*     request above SendMax whole, and the next round only pulls. A row   *)
(*     can be too large for every request (HugeTimes).                     *)
(*                                                                         *)
(* What is not modelled: repair floors, digests, the uploader and bytes    *)
(* watermark, coverageComplete = FALSE, rows that wait (RepeatedRows.tla), *)
(* keepLiveOnTombstone and stand-in re-authoring on the cloud, deletion    *)
(* (a tombstone is just another LWW version here).                         *)
(*                                                                         *)
(* HLCs are modelled as distinct naturals 1..MaxTime with an author per    *)
(* value. Equal HLCs only arise inside one batch, exactly as in the code   *)
(* (compareHLC breaks ties on nodeId). A write takes any unused value      *)
(* above everything its device has seen, which is what clock.receive and   *)
(* clock.now() guarantee; RealTimeHLC = TRUE narrows that to "the next     *)
(* value", which is much cheaper to check.                                 *)
(***************************************************************************)
EXTENDS Integers, FiniteSets, Sequences, TLC

CONSTANTS
  NumNodes,      \* devices; each is also an author
  NumRec,        \* primary keys in the records stream
  NumLab,        \* primary keys in the labels stream
  NumApp,        \* primary keys in the stream of one app table
  MaxTime,       \* HLC values 1..MaxTime; also bounds the number of writes
  MaxWrites,     \* write actions (a batch is one action)
  Limit,         \* request.limit = maxItems: per-stream scan limit and cut budget
  BatchMax,      \* most rows one write stamps with the same HLC
  MaxCrashes,    \* cloud crashes / lost responses
  Writers,       \* devices that write
  RealTimeHLC,   \* TRUE: each write takes the next HLC value
  MergedApply,   \* FALSE: responder applies all records, then all labels
                 \*        (in-process-transport.ts before fix B).
                 \* TRUE:  per author in HLC order across both streams, as
                 \*        docs/system-design.md describes (step 1, today).
  ApplyUnit,     \* "statement": every put is its own DSQL transaction.
                 \* "timestamp": all rows sharing one HLC commit together (today).
                 \* "deferred":  rows commit one at a time and raise nothing;
                 \*        the author's coverage is raised in a statement of its
                 \*        own once a whole HLC has been applied, and the cloud's
                 \*        scans never ship a row above its own coverage.
  DeviceApply,   \* "atomic": the device applies a whole response in one step.
                 \* "rows":   one row at a time (sync-engine.ts inbound loop),
                 \*        then the watermarks once every row has been tried.
  MaxHalts,      \* rows the cloud refuses (in-process-transport.ts step 1)
  MaxDeviceFails, \* rows the device refuses (sync-engine.ts markBroken)
  DeviceFails,   \* streams whose rows can fail on the device. In the code a
                 \*        record can (its put or metadata throws) and a label
                 \*        cannot, so {"rec"} is the code as written.
  BelowBroken,   \* FALSE: a failed row's author advances to the HLC of the
                 \*        last row tried before it (ownSafeAdvance without fix E).
                 \* TRUE:  only to the last HLC strictly below the failed
                 \*        row's, so no row sharing its HLC is claimed (today).
  GuardedWrite,  \* FALSE: the LWW check (get) and the write (put / putLabel)
                 \*        are separate transactions, and the write is an
                 \*        unconditional upsert.
                 \* TRUE:  the comparison and the write are one atomic step (today).
  CloudScan,     \* How the cloud reads its tables for a response.
                 \* "atomic":  all tables at one moment (a snapshot).
                 \* "tables":  one table after the other (without the bound).
                 \* "bounded": the marks first, then one table after the other,
                 \*        and the round drops every row above the marks.
                 \* "measured": as "bounded", and the answer has a limit in
                 \*        bytes. The app table is measured first, and only what
                 \*        the cut chose is loaded (today).
  DeviceScan,    \* The first three ways for a device's own tables.
  BigTimes,      \* rows written at any of these times can be large
  BigSize,       \* the bytes of a large row in the answer. Every other row has 1
  BigMeasured,   \* the bytes of a large app row as the database measures it
  Room,          \* MAX_ANSWER_BYTES
  ReplyMax,      \* the most bytes that the cloud's function can send
  FirstMeasured, \* FIRST_MEASURED_ROWS
  MaxTableFails, \* failed reads of the app table
  TableDown,     \* TRUE: every read of the app table fails
  SendRoom,      \* MAX_REQUEST_BYTES
  SendMax,       \* the most bytes that the cloud's function takes
  HugeTimes,     \* rows written at these times are too large for every request
  DeleteTimes,   \* the times of HugeTimes that delete such a row. The deletion
                 \* keeps the texts of the row, and so its size (today)
  MutRequest,    \* one rule of the request's limit taken out, or "none":
                 \* "nofirst": a first time above the limit does not go
                 \* "metadata": the cut counts a record without its metadata
                 \* "skip": the cut leaves out a row that is too large, and
                 \*         takes the rows behind it
                 \* "sent": the rows of a refused request count as sent
                 \* "split": the cut takes a part of a time
  \* Mutants. Each one breaks a single rule; TLC must catch every one.
  MutPerStreamCeiling, \* ceiling per stream instead of the minimum
  MutSplitTimestamps,  \* cutRound takes items, not whole timestamps
  MutNoTrim,           \* collectSince does not trim back to an HLC boundary
  MutNoCoverageCap,    \* "deferred" without the cap on the cloud's scans
  MutAnswer            \* one rule of the answer's limit taken out, or "none":
                       \* "nofirst": a first time above the limit does not go
                       \* "nosecond": no second cut after the load
                       \* "noceiling": the measuring stops without a ceiling
                       \* "measurefail": a failed measuring reads as complete
                       \* "loadfail": a failed load holds nothing back
                       \* "keys": the load brings the measured rows alone
                       \* "loadall": the load has no upper end
                       \* "nomore": the second cut does not report what waits
                       \* "holdall": a table that fails holds back every writer

NoLimit == 99 \* above the bytes of all rows of a model
ASSUME ApplyUnit \in {"statement", "timestamp", "deferred"}
ASSUME DeviceApply \in {"atomic", "rows"}
ASSUME CloudScan \in {"atomic", "tables", "bounded", "measured"}
ASSUME CloudScan = "atomic" => ReplyMax = NoLimit
ASSUME DeviceScan # "atomic" => SendMax = NoLimit
ASSUME DeleteTimes \subseteq HugeTimes
ASSUME MutRequest \in {"none", "nofirst", "metadata", "skip", "sent", "split"}
ASSUME CloudScan = "measured" => ApplyUnit # "deferred"
ASSUME MutAnswer \in {"none", "nofirst", "nosecond", "noceiling", "measurefail",
                     "loadfail", "keys", "loadall", "nomore", "holdall"}
ASSUME DeviceScan \in {"atomic", "tables", "bounded"}
ASSUME MaxDeviceFails > 0 => DeviceApply = "rows"
ASSUME ~GuardedWrite => ApplyUnit = "statement"
ASSUME NumNodes >= 1 /\ Limit >= 1 /\ BatchMax >= 1 /\ Writers \subseteq 1..NumNodes

Nodes   == 1..NumNodes
Keys    == 1..(NumRec + NumLab + NumApp)
Stream(k) == IF k <= NumRec THEN "rec" ELSE IF k <= NumRec + NumLab THEN "lab" ELSE "app"
Streams == {"rec", "lab"} \cup (IF NumApp > 0 THEN {"app"} ELSE {})
ASSUME DeviceFails \subseteq Streams
KeysOf(s) == {k \in Keys : Stream(k) = s}
Times   == 0..MaxTime          \* 0: no row / no coverage
Inf     == MaxTime + 1         \* "no ceiling"
Items   == Keys \X (1..MaxTime) \* a row version: <<primary key, HLC>>

VARIABLES
  author,   \* [1..MaxTime -> 0..NumNodes]: who minted each HLC (0 = unused)
  nwrites,  \* write actions so far
  written,  \* history: every row version ever written
  db,       \* db[n][k]: HLC of the version device n holds (0 = none)
  own,      \* own[n][a]: device n's rows watermark (setWatermarks)
  peer,     \* peer[n][a]: device n's cache of the cloud's coverage (setPeerWatermarks)
  cdb,      \* cdb[k]: HLC of the version the cloud holds
  cwm,      \* cwm[a]: cloud coverage = union over both node_watermarks tables
  pc,       \* pc[n]: "idle" | "applying" | "responded" | "receiving"
  queue,    \* queue[n]: device n's shipment, not yet applied by the cloud
  rd,       \* rd[n]: what the cloud's get returned for the head item (-1: no read yet)
  pr,       \* pr[n]: an HLC whose coverage raise is due ("deferred" only; 0: none)
  resp,     \* resp[n]: the cloud's response to device n
  crashes,
  inbox,    \* inbox[n]: rows of the response device n has still to try ("rows" only)
  adv,      \* adv[n][a]: HLC of a's last row tried before its first failure (ownSafeAdvance)
  brk,      \* brk[n]: authors with a failed row this response (brokenAt)
  halts,    \* rows the cloud has refused so far
  dfails,   \* rows devices have refused so far
  st,       \* st[n]: what the scans of n's round have read so far, by key
  upto,     \* upto[n]: the bound of those scans, per author (Inf: none)
  big,      \* the times whose rows are large
  thru,     \* thru[n][a]: the last time of author a's app rows that the first
            \* cut of n's round chose (0: none)
  tfails,   \* failed reads of the app table so far
  refused   \* refused[n]: the cloud refused n's last request for its size

sizing == <<big, thru, tfails, refused>>

vars == <<author, nwrites, written, db, own, peer, cdb, cwm, pc, queue, rd, pr, resp, crashes,
          inbox, adv, brk, halts, dfails, st, upto, sizing>>

Max(S) == CHOOSE x \in S : \A y \in S : y <= x
Min(S) == CHOOSE x \in S : \A y \in S : x <= y
Author(t) == author[t]
Used == {t \in 1..MaxTime : author[t] # 0}

(***************************************************************************)
(* Delta scan of one stream: storage-adapter since-queries.ts              *)
(***************************************************************************)

\* Rows of stream s, by author a, above the peer's watermark W[a].
Owed(T, W, s, a) == {k \in KeysOf(s) : T[k] > 0 /\ Author(T[k]) = a /\ T[k] > W[a]}
OwingAuthors(T, W, s) == {a \in Nodes : Owed(T, W, s, a) # {}}

Owes(T, W) == \E s \in Streams : OwingAuthors(T, W, s) # {}

\* collectSince: share = max(1, ceil(limit / authors owing)).
Share(T, W, s) ==
  LET c == Cardinality(OwingAuthors(T, W, s))
  IN  IF c = 0 THEN Limit ELSE (Limit + c - 1) \div c

\* SQL "ORDER BY updated_at" is stable only up to ties; break them on the key.
Before(T, j, k) == T[j] < T[k] \/ (T[j] = T[k] /\ j < k)
FirstN(T, ks, w) == {k \in ks : Cardinality({j \in ks : Before(T, j, k)}) < w}
CountLe(T, ks, h) == Cardinality({k \in ks : T[k] <= h})

\* One author's slice: [keep |-> keys returned, trunc |-> ceiling or Inf].
\* "page.length <= window" means complete; otherwise trimToHlcBoundary
\* drops the trailing run sharing an HLC with the first row not returned,
\* and an empty result doubles the window.
RECURSIVE Collect(_, _, _)
Collect(T, ks, w) ==
  IF Cardinality(ks) <= w THEN [keep |-> ks, trunc |-> Inf]
  ELSE IF MutNoTrim
       THEN LET f == FirstN(T, ks, w) IN [keep |-> f, trunc |-> Max({T[k] : k \in f})]
       ELSE LET fits == {h \in {T[k] : k \in ks} : CountLe(T, ks, h) <= w}
            IN  IF fits = {} THEN Collect(T, ks, 2 * w)
                ELSE LET c == Max(fits)
                     IN  [keep |-> {k \in ks : T[k] <= c}, trunc |-> c]

Scan(T, W, s) ==
  [a \in Nodes |-> IF Owed(T, W, s, a) = {} THEN [keep |-> {}, trunc |-> Inf]
                   ELSE Collect(T, Owed(T, W, s, a), Share(T, W, s))]

(***************************************************************************)
(* The cut: sync-engine round-cut.ts                                       *)
(***************************************************************************)

\* computeCeilings: the minimum across streams (Inf = absent = complete).
Ceiling(scans, a) == Min({scans[s][a].trunc : s \in Streams})

Eligible(T, W, cap) ==
  LET scans == TLCEval([s \in Streams |-> Scan(T, W, s)])
      cand  == UNION {scans[s][a].keep : s \in Streams, a \in Nodes}
  IN  {k \in cand : T[k] <= cap[Author(T[k])] /\
         IF MutPerStreamCeiling
         THEN T[k] <= scans[Stream(k)][Author(T[k])].trunc
         ELSE T[k] <= Ceiling(scans, Author(T[k]))}

\* cutRound: earliest first, whole timestamps, the first group always goes.
Cut(T, E) ==
  IF E = {} THEN {}
  ELSE IF MutSplitTimestamps THEN FirstN(T, E, Limit)
  ELSE LET H  == {T[k] : k \in E}
           ok == {h \in H : CountLe(T, E, h) <= Limit}
           cutoff == IF ok = {} THEN Min(H) ELSE Max(ok)
       IN  {k \in E : T[k] <= cutoff}

\* The bytes of a row version in the answer, and as the database measures it.
\* A record counts with its metadata.
HugeSize == SendMax + 1
Size(t) == IF t \in HugeTimes THEN HugeSize ELSE IF t \in big THEN BigSize ELSE 1
Measured(t) == IF t \in big THEN BigMeasured ELSE 1
RECURSIVE Sum(_, _)
Sum(f, S) == IF S = {} THEN 0 ELSE LET x == CHOOSE y \in S : TRUE IN f[x] + Sum(f, S \ {x})
AnswerBytes(items) == Sum([it \in items |-> Size(it[2])], items)

\* The same cut under both budgets, where row k costs cost[k] bytes. Its first
\* time goes whatever it costs.
CutBytes(T, E, cost, room, first) ==
  LET H       == {T[k] : k \in E}
      Upto(h) == {k \in E : T[k] <= h}
      ok      == {h \in H : Cardinality(Upto(h)) <= Limit /\ Sum(cost, Upto(h)) <= room}
  IN  IF ok # {} THEN Upto(Max(ok))
      ELSE IF E = {} \/ ~first THEN {}
      ELSE Upto(Min(H))

NoCap == [a \in Nodes |-> Inf]
ShipmentCapped(T, W, cap) == {<<k, T[k]>> : k \in Cut(T, Eligible(T, W, cap))}
Shipment(T, W) == ShipmentCapped(T, W, NoCap)
\* What the cloud ships: with "deferred", nothing above its own coverage, so a
\* row whose HLC has not finished applying is invisible to every reader.
CloudShipment(W) ==
  IF ApplyUnit = "deferred" /\ ~MutNoCoverageCap
  THEN ShipmentCapped(cdb, W, cwm) ELSE Shipment(cdb, W)

(***************************************************************************)
(* Apply order on the responder                                            *)
(***************************************************************************)

SRank(k) == IF Stream(k) = "rec" THEN 0 ELSE IF Stream(k) = "lab" THEN 1 ELSE 2
\* Sort key of an item, compared lexicographically.
OrderKey(it) ==
  IF MergedApply
  THEN <<Author(it[2]), it[2], SRank(it[1]), it[1]>>
  ELSE <<SRank(it[1]), Author(it[2]), it[2], it[1]>>
LexLess(x, y) ==
  \E i \in 1..Len(x) : x[i] < y[i] /\ \A j \in 1..(i - 1) : x[j] = y[j]

\* The requester always applies in merged per-author order (sync-engine.ts).
MergedKey(it) == <<Author(it[2]), it[2], SRank(it[1]), it[1]>>
RECURSIVE SortMerged(_)
SortMerged(S) ==
  IF S = {} THEN << >>
  ELSE LET m == CHOOSE x \in S : \A y \in S \ {x} : LexLess(MergedKey(x), MergedKey(y))
       IN  <<m>> \o SortMerged(S \ {m})

RECURSIVE SortItems(_)
SortItems(S) ==
  IF S = {} THEN << >>
  ELSE LET m == CHOOSE x \in S : \A y \in S \ {x} : LexLess(OrderKey(x), OrderKey(y))
       IN  <<m>> \o SortItems(S \ {m})

(***************************************************************************)
(* Actions                                                                 *)
(***************************************************************************)

NoResp == [items |-> {}, cov |-> [a \in Nodes |-> 0], more |-> FALSE]
Init ==
  /\ author  = [t \in 1..MaxTime |-> 0]
  /\ nwrites = 0
  /\ written = {}
  /\ db      = [n \in Nodes |-> [k \in Keys |-> 0]]
  /\ own     = [n \in Nodes |-> [a \in Nodes |-> 0]]
  /\ peer    = [n \in Nodes |-> [a \in Nodes |-> 0]]
  /\ cdb     = [k \in Keys |-> 0]
  /\ cwm     = [a \in Nodes |-> 0]
  /\ pc      = [n \in Nodes |-> "idle"]
  /\ queue   = [n \in Nodes |-> << >>]
  /\ rd      = [n \in Nodes |-> -1]
  /\ pr      = [n \in Nodes |-> 0]
  /\ resp    = [n \in Nodes |-> NoResp]
  /\ crashes = 0
  /\ inbox   = [n \in Nodes |-> << >>]
  /\ adv     = [n \in Nodes |-> [a \in Nodes |-> 0]]
  /\ brk     = [n \in Nodes |-> {}]
  /\ halts   = 0
  /\ dfails  = 0
  /\ st      = [n \in Nodes |-> [k \in Keys |-> 0]]
  /\ upto    = [n \in Nodes |-> [a \in Nodes |-> 0]]
  /\ big     \in SUBSET BigTimes
  /\ thru    = [n \in Nodes |-> [a \in Nodes |-> 0]]
  /\ tfails  = 0
  /\ refused = [n \in Nodes |-> FALSE]

\* An app on device n writes the rows S under one HLC t. clock.now() is above
\* everything the device holds, because every applied row went through
\* clock.receive.
Write(n, S, t) ==
  /\ n \in Writers
  /\ nwrites < MaxWrites
  /\ author[t] = 0
  /\ \A k \in Keys : t > db[n][k]
  /\ RealTimeHLC => \A u \in Used : t > u
  /\ t \in DeleteTimes => \E k \in Keys : S = {k} /\ db[n][k] \in HugeTimes \ DeleteTimes
  /\ author'  = [author EXCEPT ![t] = n]
  /\ nwrites' = nwrites + 1
  /\ written' = written \cup {<<k, t>> : k \in S}
  /\ db'      = [db EXCEPT ![n] = [k \in Keys |-> IF k \in S THEN t ELSE @[k]]]
  /\ UNCHANGED <<sizing, own, peer, cdb, cwm, pc, queue, rd, pr, resp, crashes, inbox, adv, brk, halts, dfails, st, upto>>

\* sync-engine.ts exchange(): scan, cut, send. A pull-only round
\* (push = FALSE) ships nothing. The cut counts the bytes of each row in the
\* request, and a request that is still too large never reaches the cloud's code
\* (413): the device keeps its positions, and the next sync first pulls.
Request(n) ==
  LET T    == db[n]
      all  == Eligible(T, peer[n], NoCap)
      elig == IF MutRequest = "skip" THEN {k \in all : Size(T[k]) <= SendMax} ELSE all
      cost == [k \in elig |-> IF MutRequest = "metadata" /\ Stream(k) = "rec" THEN 1 ELSE Size(T[k])]
      cut  == CutBytes(T, elig, cost, SendRoom, MutRequest # "nofirst")
      ks   == IF SendMax = NoLimit THEN Cut(T, all)
              ELSE IF MutRequest = "split" /\ Sum(cost, cut) > SendRoom THEN FirstN(T, cut, 1)
              ELSE cut
  IN  {<<k, T[k]>> : k \in ks}
Start(n, push) ==
  /\ pc[n] = "idle"
  /\ push => DeviceScan = "atomic"
  /\ LET sent  == IF push THEN Request(n) ELSE {}
         lands == SendMax = NoLimit \/ AnswerBytes(sent) <= SendMax
     IN  /\ pc'      = IF lands THEN [pc EXCEPT ![n] = "applying"] ELSE pc
         /\ queue'   = IF lands THEN [queue EXCEPT ![n] = SortItems(sent)] ELSE queue
         /\ refused' = [refused EXCEPT ![n] = ~lands]
         /\ peer'    = IF lands \/ MutRequest # "sent" THEN peer
                       ELSE [peer EXCEPT ![n] = [a \in Nodes |->
                               Max({@[a]} \cup {it[2] : it \in {i \in sent : Author(i[2]) = a}})]]
  /\ UNCHANGED <<big, thru, tfails, author, nwrites, written, db, own, cdb, cwm, rd, pr, resp, crashes, inbox, adv, brk, halts, dfails, st, upto>>

\* The same round with the device's tables read one after the other: the marks
\* (used only by "bounded"), the records, then the labels, the cut and the send.
\* The device's apps may write between any two of these steps. A row that the
\* bound drops stays in its table, and a later round of any time brings it.
NoBound == [a \in Nodes |-> Inf]
Marks(T) == [a \in Nodes |-> Max({0} \cup {T[k] : k \in {j \in Keys : T[j] > 0 /\ Author(T[j]) = a}})]
Read(T, old, s) == [k \in Keys |-> IF Stream(k) = s THEN T[k] ELSE old[k]]
\* The labels, and the app table in the same step.
ReadRest(T, old) == [k \in Keys |-> IF Stream(k) = "rec" THEN old[k] ELSE T[k]]
DeviceBound(n) == IF DeviceScan = "bounded" THEN Marks(db[n]) ELSE NoBound
DeviceMarks(n) ==
  /\ pc[n] = "idle"
  /\ DeviceScan # "atomic"
  /\ upto' = [upto EXCEPT ![n] = DeviceBound(n)]
  /\ pc'   = [pc EXCEPT ![n] = "devrec"]
  /\ UNCHANGED <<sizing, author, nwrites, written, db, own, peer, cdb, cwm, queue, rd, pr, resp, crashes, inbox, adv, brk, halts, dfails, st>>
DeviceScanRec(n) ==
  /\ pc[n] = "devrec"
  /\ st' = [st EXCEPT ![n] = Read(db[n], [k \in Keys |-> 0], "rec")]
  /\ pc' = [pc EXCEPT ![n] = "devlab"]
  /\ UNCHANGED <<sizing, author, nwrites, written, db, own, peer, cdb, cwm, queue, rd, pr, resp, crashes, inbox, adv, brk, halts, dfails, upto>>
DeviceScanLab(n) ==
  /\ pc[n] = "devlab"
  /\ LET T == ReadRest(db[n], st[n])
     IN  queue' = [queue EXCEPT ![n] = SortItems(ShipmentCapped(T, peer[n], upto[n]))]
  /\ pc' = [pc EXCEPT ![n] = "applying"]
  /\ st' = [st EXCEPT ![n] = [k \in Keys |-> 0]]
  /\ upto' = [upto EXCEPT ![n] = [a \in Nodes |-> 0]]
  /\ UNCHANGED <<sizing, author, nwrites, written, db, own, peer, cdb, cwm, rd, pr, resp, crashes, inbox, adv, brk, halts, dfails>>

\* in-process-transport.ts step 1: one put, LWW on HLC. A put that wins
\* raises its author's coverage entry in the same transaction
\* (node-watermarks.ts buildWatermarkRaises); one that loses records nothing.
\* With ApplyUnit = "timestamp" the head item and every item after it sharing
\* its HLC commit as one transaction.
ApplyOne(k, t, c) ==
  IF t > c[k] THEN [c EXCEPT ![k] = t] ELSE c

RECURSIVE ApplyAll(_, _)
ApplyAll(items, c) ==
  IF items = << >> THEN c
  ELSE ApplyAll(Tail(items), ApplyOne(Head(items)[1], Head(items)[2], c))

\* Length of the run at the head of q sharing the head's HLC.
RECURSIVE RunLen(_, _)
RunLen(q, t) == IF q = << >> \/ Head(q)[2] # t THEN 0 ELSE 1 + RunLen(Tail(q), t)

CloudApply(n) ==
  /\ GuardedWrite
  /\ pc[n] = "applying"
  /\ queue[n] # << >>
  /\ pr[n] = 0
  /\ LET t     == Head(queue[n])[2]
         len   == IF ApplyUnit = "timestamp" THEN RunLen(queue[n], t) ELSE 1
         batch == SubSeq(queue[n], 1, len)
         c2    == ApplyAll(batch, cdb)
         landed == \E i \in 1..len : c2[batch[i][1]] = t /\ cdb[batch[i][1]] < t
     IN  /\ cdb' = c2
         /\ cwm' = IF ApplyUnit # "deferred" /\ landed /\ t > cwm[Author(t)]
                   THEN [cwm EXCEPT ![Author(t)] = t] ELSE cwm
         /\ queue' = [queue EXCEPT ![n] = SubSeq(@, len + 1, Len(@))]
         \* The last row of an HLC: its raise is due, whether or not the rows
         \* landed (a re-shipped row that is already there still completes it).
         /\ pr' = IF ApplyUnit = "deferred"
                     /\ (len = Len(queue[n]) \/ queue[n][len + 1][2] # t)
                  THEN [pr EXCEPT ![n] = t] ELSE pr
  /\ UNCHANGED <<sizing, author, nwrites, written, db, own, peer, pc, rd, resp, crashes, inbox, adv, brk, halts, dfails, st, upto>>

\* in-process-transport.ts step 1: an app row that fails, or names an app the
\* cloud does not know, halts its author for the round. The model lets any row
\* fail this way, which admits more behaviours than the code has (a record or
\* label that throws aborts the exchange instead, which is Crash). The halted
\* author's remaining rows are dropped from the shipment; every other author's
\* rows still apply, and the response reports coverage as usual.
CloudHalt(n) ==
  /\ pc[n] = "applying"
  /\ queue[n] # << >>
  /\ pr[n] = 0
  /\ rd[n] = -1
  /\ halts < MaxHalts
  /\ LET a == Author(Head(queue[n])[2])
     IN  queue' = [queue EXCEPT ![n] = SelectSeq(@, LAMBDA it : Author(it[2]) # a)]
  /\ halts' = halts + 1
  /\ UNCHANGED <<sizing, author, nwrites, written, db, own, peer, cdb, cwm, pc, rd, pr, resp, crashes,
                 inbox, adv, brk, dfails, st, upto>>

\* "deferred": the coverage raise, its own statement after the HLC's rows.
CloudRaise(n) ==
  /\ pr[n] # 0
  /\ cwm' = [cwm EXCEPT ![Author(pr[n])] = IF pr[n] > @ THEN pr[n] ELSE @]
  /\ pr'  = [pr EXCEPT ![n] = 0]
  /\ UNCHANGED <<sizing, author, nwrites, written, db, own, peer, cdb, pc, queue, rd, resp, crashes, inbox, adv, brk, halts, dfails, st, upto>>

\* An apply in two transactions: `databaseAdapter.get` (or getLabel),
\* the LWW comparison in JavaScript, then `put` (or putLabel), an upsert that
\* overwrites whatever the row holds by then. Another round may write the same
\* key in between.
CloudRead(n) ==
  /\ ~GuardedWrite
  /\ pc[n] = "applying"
  /\ queue[n] # << >>
  /\ rd[n] = -1
  /\ rd' = [rd EXCEPT ![n] = cdb[Head(queue[n])[1]]]
  /\ UNCHANGED <<sizing, author, nwrites, written, db, own, peer, cdb, cwm, pc, queue, pr, resp, crashes, inbox, adv, brk, halts, dfails, st, upto>>

CloudWrite(n) ==
  /\ ~GuardedWrite
  /\ pc[n] = "applying"
  /\ rd[n] # -1
  /\ LET k == Head(queue[n])[1]
         t == Head(queue[n])[2]
     IN  IF t > rd[n]
         THEN /\ cdb' = [cdb EXCEPT ![k] = t]
              /\ cwm' = [cwm EXCEPT ![Author(t)] = IF t > @ THEN t ELSE @]
         ELSE UNCHANGED <<cdb, cwm>>
  /\ queue' = [queue EXCEPT ![n] = Tail(@)]
  /\ rd'    = [rd EXCEPT ![n] = -1]
  /\ UNCHANGED <<sizing, author, nwrites, written, db, own, peer, pc, pr, resp, crashes, inbox, adv, brk, halts, dfails, st, upto>>

\* in-process-transport.ts steps 2-4: scan above the requester's advertised
\* watermarks, cut, and report coverage over the post-apply state, all at one
\* moment. The steps CloudMarks to CloudScanLab below take them apart.
CloudRespond(n) ==
  /\ CloudScan = "atomic"
  /\ pc[n] = "applying"
  /\ queue[n] = << >>
  /\ pr[n] = 0
  /\ resp' = [resp EXCEPT ![n] = [items |-> CloudShipment(own[n]), cov |-> cwm, more |-> FALSE]]
  /\ pc'   = [pc EXCEPT ![n] = "responded"]
  /\ UNCHANGED <<sizing, author, nwrites, written, db, own, peer, cdb, cwm, queue, rd, pr, crashes, inbox, adv, brk, halts, dfails, st, upto>>

\* The same with the cloud's tables read one after the other. Other containers
\* may write between any two of these steps. The coverage report comes from the
\* marks, because the DSQL store reads them once and keeps them.
CloudBound == IF CloudScan \in {"bounded", "measured"} THEN cwm ELSE NoBound
\* With "measured", a round that owes the device nothing at the marks answers at
\* once. Whatever lands during its reads lies above the marks and stays out.
CloudMarks(n) ==
  /\ CloudScan # "atomic"
  /\ pc[n] = "applying"
  /\ queue[n] = << >>
  /\ pr[n] = 0
  /\ LET none == CloudScan = "measured" /\ ~Owes(cdb, own[n])
     IN  /\ upto' = IF none THEN upto ELSE [upto EXCEPT ![n] = CloudBound]
         /\ pc'   = [pc EXCEPT ![n] = IF none THEN "responded" ELSE "cloudrec"]
  /\ resp' = [resp EXCEPT ![n] = [items |-> {}, cov |-> cwm, more |-> FALSE]]
  /\ UNCHANGED <<sizing, author, nwrites, written, db, own, peer, cdb, cwm, queue, rd, pr, crashes, inbox, adv, brk, halts, dfails, st>>
\* The function sends the answer, or fails when the answer is too large. The
\* device then keeps its positions, and asks for the same rows again.
Answer(n, its, more) ==
  IF AnswerBytes(its) <= ReplyMax
  THEN /\ resp' = [resp EXCEPT ![n].items = its, ![n].more = more]
       /\ pc'   = [pc EXCEPT ![n] = "responded"]
  ELSE /\ resp' = [resp EXCEPT ![n] = NoResp]
       /\ pc'   = [pc EXCEPT ![n] = "idle"]
CloudScanRec(n) ==
  /\ pc[n] = "cloudrec"
  /\ st' = [st EXCEPT ![n] = Read(cdb, [k \in Keys |-> 0], "rec")]
  /\ pc' = [pc EXCEPT ![n] = IF CloudScan = "measured" /\ NumLab = 0 THEN "measuring" ELSE "cloudlab"]
  /\ UNCHANGED <<sizing, author, nwrites, written, db, own, peer, cdb, cwm, queue, rd, pr, resp, crashes, inbox, adv, brk, halts, dfails, upto>>
CloudScanLab(n) ==
  /\ CloudScan # "measured"
  /\ pc[n] = "cloudlab"
  /\ LET T   == ReadRest(cdb, st[n])
         its == ShipmentCapped(T, own[n], upto[n])
     IN  Answer(n, its, FALSE)
  /\ st' = [st EXCEPT ![n] = [k \in Keys |-> 0]]
  /\ upto' = [upto EXCEPT ![n] = [a \in Nodes |-> 0]]
  /\ UNCHANGED <<sizing, author, nwrites, written, db, own, peer, cdb, cwm, queue, rd, pr, crashes, inbox, adv, brk, halts, dfails>>

(***************************************************************************)
(* The answer with a limit in bytes: in-process-transport.ts steps 2 to 4  *)
(* with a store that measures.                                             *)
(***************************************************************************)

CloudScanLabels(n) ==
  /\ CloudScan = "measured"
  /\ pc[n] = "cloudlab"
  /\ st' = [st EXCEPT ![n] = Read(cdb, @, "lab")]
  /\ pc' = [pc EXCEPT ![n] = "measuring"]
  /\ UNCHANGED <<sizing, author, nwrites, written, db, own, peer, cdb, cwm, queue, rd, pr, resp, crashes, inbox, adv, brk, halts, dfails, upto>>

\* since-queries.ts measureSince for one author: each read takes twice as many
\* rows as the one before, until the sizes reach Room or the share is full. The
\* next read starts above the last time, so it skips the rest of a time that a
\* read divided. The result has the form of Collect.
RECURSIVE Measure(_, _, _, _, _)
Measure(T, ks, step, left, bytes) ==
  LET w == Min({step, left})
  IN  IF Cardinality(ks) <= w THEN [keep |-> ks, trunc |-> Inf]
      ELSE LET page == FirstN(T, ks, w)
               last == Max({T[k] : k \in page})
               sum  == bytes + Sum([k \in page |-> Measured(T[k])], page)
           IN  IF left - w <= 0 \/ sum >= Room
               THEN [keep |-> page, trunc |-> IF MutAnswer = "noceiling" THEN Inf ELSE last]
               ELSE LET next == Measure(T, {k \in ks : T[k] > last}, 2 * step, left - w, sum)
                    IN  [keep |-> page \cup next.keep, trunc |-> next.trunc]

\* A table that does not read has a ceiling of 0 for each author that owes in it.
MeasuredScan(T, W, fails) ==
  [a \in Nodes |->
     LET ks == Owed(T, W, "app", a)
         holds == fails /\ MutAnswer = "holdall" /\ OwingAuthors(T, W, "app") # {}
     IN  IF ks = {} THEN [keep |-> {}, trunc |-> IF holds THEN 0 ELSE Inf]
         ELSE IF fails THEN [keep |-> {}, trunc |-> IF MutAnswer = "measurefail" THEN Inf ELSE 0]
         ELSE Measure(T, ks, FirstMeasured, Share(T, W, "app"), 0)]

\* Whether a read of the app table may fail or must.
Fails(fails) == IF TableDown THEN fails ELSE fails => tfails < MaxTableFails
Failed(fails) == IF fails /\ ~TableDown THEN tfails + 1 ELSE tfails

\* The first cut. A loaded row costs nothing here, because the second cut
\* counts it. The round keeps the records and labels that the cut chose, and
\* the last chosen time of each author's app rows.
CloudMeasure(n, fails) ==
  /\ pc[n] = "measuring"
  /\ Fails(fails)
  /\ LET T      == TLCEval(Read(cdb, st[n], "app"))
         W      == own[n]
         scans  == TLCEval([s \in Streams |-> IF s = "app" THEN MeasuredScan(T, W, fails) ELSE Scan(T, W, s)])
         cand   == {k \in UNION {scans[s][a].keep : s \in Streams, a \in Nodes} :
                      T[k] <= upto[n][Author(T[k])]}
         elig   == {k \in cand : T[k] <= Ceiling(scans, Author(T[k]))}
         cost   == [k \in elig |-> IF Stream(k) = "app" THEN Measured(T[k]) ELSE 0]
         chosen == CutBytes(T, elig, cost, Room, MutAnswer # "nofirst")
         apps(a) == {T[k] : k \in {j \in chosen : Stream(j) = "app" /\ Author(T[j]) = a}}
     IN  /\ st'   = [st EXCEPT ![n] = [k \in Keys |->
                       IF k \in chosen /\ (Stream(k) # "app" \/ MutAnswer = "keys") THEN T[k] ELSE 0]]
         /\ thru' = [thru EXCEPT ![n] = [a \in Nodes |-> Max({0} \cup apps(a))]]
         /\ resp' = [resp EXCEPT ![n].more =
                       chosen # cand \/ \E a \in Nodes : Ceiling(scans, a) < Inf]
  /\ tfails' = Failed(fails)
  /\ upto'   = [upto EXCEPT ![n] = [a \in Nodes |-> 0]]
  /\ pc'     = [pc EXCEPT ![n] = "loading"]
  /\ UNCHANGED <<big, refused, author, nwrites, written, db, own, peer, cdb, cwm, queue, rd, pr, crashes, inbox, adv, brk, halts, dfails>>

\* readThrough for each author that the first cut chose in the app table, the
\* second cut over the bytes in the answer, and the answer. A row that changed
\* since the measuring lies above the end of the read, and stays out.
CloudLoad(n, fails) ==
  /\ pc[n] = "loading"
  /\ LET reads == {a \in Nodes : thru[n][a] > 0}
     IN  IF reads = {} THEN ~fails ELSE Fails(fails)
  /\ LET InRange(k) == LET a == Author(cdb[k]) IN
                         /\ thru[n][a] > 0 /\ cdb[k] > own[n][a]
                         /\ cdb[k] <= thru[n][a] \/ MutAnswer = "loadall"
                         /\ MutAnswer = "keys" => cdb[k] = st[n][k]
         T      == TLCEval([k \in Keys |->
                      IF Stream(k) # "app" THEN st[n][k]
                      ELSE IF cdb[k] > 0 /\ ~fails /\ InRange(k) THEN cdb[k] ELSE 0])
         loaded == {k \in Keys : T[k] > 0}
         free   == {k \in loaded : ~fails \/ MutAnswer = "loadfail" \/ thru[n][Author(T[k])] = 0}
         cost   == [k \in free |-> Size(T[k])]
         taken  == IF MutAnswer = "nosecond" THEN free ELSE CutBytes(T, free, cost, Room, MutAnswer # "nofirst")
     IN  Answer(n, {<<k, T[k]>> : k \in taken},
                resp[n].more \/ (MutAnswer # "nomore" /\ (fails \/ taken # loaded)))
  /\ tfails' = Failed(fails)
  /\ st'     = [st EXCEPT ![n] = [k \in Keys |-> 0]]
  /\ thru'   = [thru EXCEPT ![n] = [a \in Nodes |-> 0]]
  /\ UNCHANGED <<big, refused, author, nwrites, written, db, own, peer, cdb, cwm, queue, rd, pr, crashes, inbox, adv, brk, halts, dfails, upto>>

\* An answer that nobody reads any more. Only the models of the limit in bytes
\* forget it, which saves states.
Spent(n) == IF CloudScan = "measured" THEN [resp EXCEPT ![n] = NoResp] ELSE resp

\* The Lambda dies mid-apply, or the response never arrives. Whatever was
\* applied stays applied; the device keeps its previous watermarks.
\* With DeviceApply = "rows", the device may also die while it applies the
\* response: the rows it wrote stay written, and no watermark moves.
Crash(n) ==
  /\ pc[n] \in {"applying", "cloudrec", "cloudlab", "measuring", "loading", "responded", "receiving"}
  /\ crashes < MaxCrashes
  /\ pc'      = [pc EXCEPT ![n] = "idle"]
  /\ queue'   = [queue EXCEPT ![n] = << >>]
  /\ rd'      = [rd EXCEPT ![n] = -1]
  /\ pr'      = [pr EXCEPT ![n] = 0]
  /\ inbox'   = [inbox EXCEPT ![n] = << >>]
  /\ crashes' = crashes + 1
  /\ resp'    = Spent(n)
  /\ UNCHANGED <<sizing, author, nwrites, written, db, own, peer, cdb, cwm, adv, brk, halts, dfails, st, upto>>

\* sync-engine.ts inbound: LWW apply, advance the own watermark per author to
\* the last item applied (ownSafeAdvance), replace the peer cache with the
\* responder's coverage (coverageComplete is always TRUE here).
Receive(n) ==
  /\ DeviceApply = "atomic"
  /\ pc[n] = "responded"
  /\ LET its == resp[n].items
     IN  /\ db'  = [db EXCEPT ![n] =
                     [k \in Keys |->
                        LET in == {it[2] : it \in {i \in its : i[1] = k}}
                        IN  IF in # {} /\ Max(in) > @[k] THEN Max(in) ELSE @[k]]]
         /\ own' = [own EXCEPT ![n] =
                     [a \in Nodes |->
                        Max({@[a]} \cup {it[2] : it \in {i \in its : Author(i[2]) = a}})]]
  /\ peer' = [peer EXCEPT ![n] = resp[n].cov]
  /\ pc'   = [pc EXCEPT ![n] = "idle"]
  /\ resp' = Spent(n)
  /\ UNCHANGED <<sizing, author, nwrites, written, cdb, cwm, queue, rd, pr, crashes, inbox, adv, brk, halts, dfails, st, upto>>

\* DeviceApply = "rows": the same, one row at a time. ReceiveStart sorts the
\* response per author in HLC order; ReceiveRow writes one row under LWW (a
\* guarded write, as fix A made it, so a local write in between is never
\* overwritten); ReceiveFail refuses one row (a record whose put throws, an
\* app row the applier rejects) and the loop carries on past it. ReceiveEnd
\* saves the watermarks: each author's own watermark advances to the HLC of
\* the last row tried before its first failure, or with BelowBroken only to
\* the last HLC below the failed row's (ownSafeAdvance).
ReceiveStart(n) ==
  /\ DeviceApply = "rows"
  /\ pc[n] = "responded"
  /\ pc'    = [pc EXCEPT ![n] = "receiving"]
  /\ inbox' = [inbox EXCEPT ![n] = SortMerged(resp[n].items)]
  /\ adv'   = [adv EXCEPT ![n] = [a \in Nodes |-> 0]]
  /\ brk'   = [brk EXCEPT ![n] = {}]
  /\ UNCHANGED <<sizing, author, nwrites, written, db, own, peer, cdb, cwm, queue, rd, pr, resp, crashes,
                 halts, dfails, st, upto>>

ReceiveRow(n) ==
  /\ pc[n] = "receiving"
  /\ inbox[n] # << >>
  /\ LET k == Head(inbox[n])[1]
         t == Head(inbox[n])[2]
         a == Author(t)
     IN  /\ db'  = [db EXCEPT ![n][k] = IF t > @ THEN t ELSE @]
         /\ adv' = IF a \in brk[n] THEN adv ELSE [adv EXCEPT ![n][a] = t]
  /\ inbox' = [inbox EXCEPT ![n] = Tail(@)]
  /\ UNCHANGED <<sizing, author, nwrites, written, own, peer, cdb, cwm, pc, queue, rd, pr, resp, crashes,
                 brk, halts, dfails, st, upto>>

ReceiveFail(n) ==
  /\ pc[n] = "receiving"
  /\ inbox[n] # << >>
  /\ dfails < MaxDeviceFails
  /\ LET k == Head(inbox[n])[1]
         t == Head(inbox[n])[2]
         a == Author(t)
         \* Every row of a below t was tried before this one: the inbox is sorted.
         below == Max({0} \cup {it[2] : it \in {i \in resp[n].items : Author(i[2]) = a /\ i[2] < t}})
     IN  /\ Stream(k) \in DeviceFails
         /\ brk' = [brk EXCEPT ![n] = @ \cup {a}]
         /\ adv' = IF BelowBroken /\ a \notin brk[n] THEN [adv EXCEPT ![n][a] = below] ELSE adv
  /\ inbox'  = [inbox EXCEPT ![n] = Tail(@)]
  /\ dfails' = dfails + 1
  /\ UNCHANGED <<sizing, author, nwrites, written, db, own, peer, cdb, cwm, pc, queue, rd, pr, resp, crashes,
                 halts, st, upto>>

ReceiveEnd(n) ==
  /\ pc[n] = "receiving"
  /\ inbox[n] = << >>
  /\ own'  = [own EXCEPT ![n] = [a \in Nodes |-> IF adv[n][a] > @[a] THEN adv[n][a] ELSE @[a]]]
  /\ peer' = [peer EXCEPT ![n] = resp[n].cov]
  /\ pc'   = [pc EXCEPT ![n] = "idle"]
  /\ UNCHANGED <<sizing, author, nwrites, written, db, cdb, cwm, queue, rd, pr, resp, crashes,
                 inbox, adv, brk, halts, dfails, st, upto>>

Next ==
  \/ \E n \in Nodes, t \in 1..MaxTime, S \in SUBSET Keys :
        S # {} /\ Cardinality(S) <= BatchMax /\ Write(n, S, t)
  \/ \E n \in Nodes, push \in BOOLEAN : Start(n, push)
  \/ \E n \in Nodes : \/ CloudApply(n) \/ CloudRead(n) \/ CloudWrite(n) \/ CloudRaise(n)
                     \/ CloudRespond(n) \/ Crash(n) \/ Receive(n) \/ CloudHalt(n)
                     \/ DeviceMarks(n) \/ DeviceScanRec(n) \/ DeviceScanLab(n)
                     \/ CloudMarks(n) \/ CloudScanRec(n) \/ CloudScanLab(n) \/ CloudScanLabels(n)
                     \/ \E fails \in BOOLEAN : CloudMeasure(n, fails) \/ CloudLoad(n, fails)
                     \/ ReceiveStart(n) \/ ReceiveRow(n) \/ ReceiveFail(n) \/ ReceiveEnd(n)

Spec == Init /\ [][Next]_vars

\* For progress: each device goes on with rounds that push, or that pull after a
\* refused request, as the first round of a sync does. Crashes are the
\* only steps that end one early. A device always has a next step, so fairness
\* says that its round changes again and again. Stated this way, TLC does not
\* evaluate the steps a second time.
FairNext ==
  \/ \E n \in Nodes, t \in 1..MaxTime, S \in SUBSET Keys :
        S # {} /\ Cardinality(S) <= BatchMax /\ Write(n, S, t)
  \/ \E n \in Nodes : \/ Start(n, ~refused[n]) \/ CloudApply(n) \/ CloudRaise(n) \/ CloudRespond(n)
                     \/ Crash(n) \/ Receive(n)
                     \/ DeviceMarks(n) \/ DeviceScanRec(n) \/ DeviceScanLab(n)
                     \/ CloudMarks(n) \/ CloudScanRec(n) \/ CloudScanLab(n) \/ CloudScanLabels(n)
                     \/ \E fails \in BOOLEAN : CloudMeasure(n, fails) \/ CloudLoad(n, fails)
                     \/ ReceiveStart(n) \/ ReceiveRow(n) \/ ReceiveEnd(n)
RoundOf(n) == <<pc[n], queue[n], pr[n], inbox[n], refused[n]>>
FairSpec == Init /\ [][FairNext]_vars /\ \A n \in Nodes : []<><<RoundOf(n)' # RoundOf(n)>>_vars

(***************************************************************************)
(* Invariants                                                              *)
(***************************************************************************)

TypeOK ==
  /\ author \in [1..MaxTime -> 0..NumNodes]
  /\ written \subseteq Items
  /\ db \in [Nodes -> [Keys -> Times]]
  /\ own \in [Nodes -> [Nodes -> Times]]
  /\ peer \in [Nodes -> [Nodes -> Times]]
  /\ cdb \in [Keys -> Times]
  /\ cwm \in [Nodes -> Times]
  /\ pc \in [Nodes -> {"idle", "devrec", "devlab", "applying", "cloudrec", "cloudlab", "measuring", "loading", "responded", "receiving"}]

\* A device's rows watermark never claims a version it lacks. The cloud ships
\* author a's rows only above own[n][a], so a claimed version that is missing
\* is never offered again: silent and permanent. The one escape is a newer
\* version of the same key that the watermark does not claim yet.
DeviceNoGap ==
  \A n \in Nodes, w \in written :
    LET k == w[1]  t == w[2]
    IN  (own[n][Author(t)] >= t /\ db[n][k] < t) =>
          \E w2 \in written :
            w2[1] = k /\ w2[2] > t /\ own[n][Author(w2[2])] < w2[2]

\* The cloud lacks a version only while somebody will still bring it: a
\* shipment in flight, or a device that holds an equal or newer version and
\* does not believe the cloud has it (so its next push ships it).
CloudNoLoss ==
  \A w \in written :
    LET k == w[1]  t == w[2]
    IN  cdb[k] < t =>
          \/ \E m \in Nodes : \E i \in 1..Len(queue[m]) :
               queue[m][i][1] = k /\ queue[m][i][2] >= t
          \/ \E m \in Nodes :
               db[m][k] >= t /\ peer[m][Author(db[m][k])] < db[m][k]

\* The bound holds no row back for good. A side that owes rows ships at least
\* one in a round during which nobody writes, whatever it holds. A table left
\* out of the marks breaks this and loses no row, so the two invariants above
\* stay silent about it.
QuietRoundShips ==
  \A n \in Nodes :
    /\ Owes(db[n], peer[n]) => ShipmentCapped(db[n], peer[n], DeviceBound(n)) # {}
    /\ Owes(cdb, own[n]) => ShipmentCapped(cdb, own[n], CloudBound) # {}

\* An answer that reports nothing more holds every row that the device lacks up
\* to the marks. The device ends its sync at such an answer, and a repair too.
AnswerSaysWhatWaits ==
  \A n \in Nodes : (CloudScan = "measured" /\ pc[n] = "responded" /\ ~resp[n].more) =>
    \A k \in Keys : LET t == cdb[k] IN
      (t > 0 /\ t > own[n][Author(t)] /\ t <= resp[n].cov[Author(t)]) => <<k, t>> \in resp[n].items

\* The rows of an answer keep to its limit, or they all have one time.
AnswerFits ==
  \A n \in Nodes : (CloudScan = "measured" /\ pc[n] = "responded") =>
    \/ AnswerBytes(resp[n].items) <= Room
    \/ \A x, y \in resp[n].items : x[2] = y[2]

\* Coverage never runs ahead of the cloud's own holdings except while a
\* shipment is in flight. Not a loss on its own (see CloudNoLoss); this is the
\* window the losses come through. A version some newer version of the same
\* key supersedes is exempt: it never has to arrive, and the newer version is
\* checked in its own right.
CloudCoverageHonestAtRest ==
  (\A m \in Nodes : queue[m] = << >>) =>
    \A w \in written :
      (/\ cwm[Author(w[2])] >= w[2]
       /\ ~ \E w2 \in written : w2[1] = w[1] /\ w2[2] > w[2])
        => cdb[w[1]] >= w[2]

\* Progress. Every write reaches the cloud and every device, or a newer version
\* of the row does.
Arrived(w) == cdb[w[1]] >= w[2] /\ \A n \in Nodes : db[n][w[1]] >= w[2]
EveryRowArrives == <>[](\A w \in written : Arrived(w))
\* The same beside a row that is too large for every request. The rows that its
\* device stored before it leave. The rows that this device stored later wait,
\* and so do the rows of the same time. A shorter version of the large row ends
\* the wait, and so must its deletion. The device goes on to receive rows. An
\* older version that the large one replaced before it left is gone.
Behind(n, t) == \E k \in Keys : db[n][k] \in HugeTimes \ DeleteTimes /\ db[n][k] <= t
AllButBehindArrive ==
  <>[](/\ \A n \in Nodes, k \in Keys : db[n][k] >= cdb[k]
       /\ \A n \in Nodes, k \in Keys :
            db[n][k] > 0 => cdb[k] >= db[n][k] \/ Behind(n, db[n][k]))
\* The same for the rows of each author without a row in the app table.
OtherWritersArrive ==
  <>[](\A w \in written :
         (\A v \in written : Author(v[2]) = Author(w[2]) => Stream(v[1]) # "app") => Arrived(w))

(***************************************************************************)
(* Witnesses: list one as an INVARIANT and TLC must report it violated,    *)
(* which proves the milestone is reachable and a clean run is not vacuous. *)
(***************************************************************************)
WitnessRelayedLabel ==
  ~ \E n \in Nodes, k \in KeysOf("lab") : db[n][k] > 0 /\ Author(db[n][k]) # n
WitnessTruncatedRound ==
  ~ \E n \in Nodes : pc[n] = "applying" /\ Len(queue[n]) > 0
        /\ Shipment(db[n], peer[n]) # {<<k, db[n][k]>> : k \in {j \in Keys : db[n][j] > 0
                                         /\ db[n][j] > peer[n][Author(db[n][j])]}}
WitnessBatchDelivered ==
  ~ \E n \in Nodes, j, k \in Keys :
        j # k /\ db[n][j] > 0 /\ db[n][j] = db[n][k] /\ Author(db[n][j]) # n
WitnessCrash == crashes = 0
WitnessHalt == halts = 0
WitnessDeviceFail == dfails = 0
\* The rows before a large one are in the cloud, and rows behind it wait.
WitnessOlderLeft ==
  ~ \E n \in Nodes, i, j \in Keys :
      /\ refused[n] /\ db[n][i] \in HugeTimes /\ db[n][j] > db[n][i]
      /\ \E k \in Keys : cdb[k] > 0 /\ cdb[k] < db[n][i] /\ Author(cdb[k]) = n
\* A shorter version of a large row ended the wait of a later row.
WitnessShortened ==
  ~ \E w \in written : /\ w[2] \in HugeTimes /\ cdb[w[1]] > w[2]
                       /\ \E k \in Keys : k # w[1] /\ cdb[k] > w[2]
                       /\ nwrites = MaxWrites /\ \A n \in Nodes : db[n] = cdb
\* A large row had a request of its own, and an answer holds it beside another time.
WitnessLargeBeside ==
  ~ \E n \in Nodes : /\ pc[n] = "responded"
                     /\ Cardinality({it[2] : it \in resp[n].items}) > 1
                     /\ \E it \in resp[n].items : Size(it[2]) > SendRoom
WitnessRefused == \A n \in Nodes : ~refused[n]
\* A chosen app row changes between the measuring and the load.
WitnessChangedBetween ==
  ~ \E n \in Nodes : /\ pc[n] = "loading"
                     /\ \E w \in written : /\ Stream(w[1]) = "app" /\ w[2] = thru[n][Author(w[2])]
                                           /\ cdb[w[1]] > w[2]
\* A row above the limit travels by itself while others wait.
WitnessLargeAlone ==
  ~ \E n \in Nodes : /\ pc[n] = "responded" /\ resp[n].more
                     /\ AnswerBytes(resp[n].items) > Room
\* The second cut holds back a row that the first cut chose.
WitnessSecondCut ==
  ~ \E n \in Nodes : /\ pc[n] = "loading"
                     /\ AnswerBytes({<<k, st[n][k]>> : k \in {j \in Keys : st[n][j] > 0}}) > Room
                     /\ Cardinality({st[n][k] : k \in {j \in Keys : st[n][j] > 0}}) > 1
\* A record, a label and an app row share an answer.
WitnessMixedAnswer ==
  ~ \E n \in Nodes : pc[n] = "responded" /\ {Stream(it[1]) : it \in resp[n].items} = {"rec", "lab", "app"}
WitnessTableFail == tfails = 0
\* Every write reaches every device and the cloud after a refusal on each side.
WitnessConvergedAfterFailures ==
  ~ (/\ halts = MaxHalts /\ dfails = MaxDeviceFails
     /\ nwrites = MaxWrites
     /\ \A n \in Nodes : pc[n] = "idle" /\ db[n] = cdb
     /\ \A w \in written : cdb[w[1]] >= w[2])
WitnessAllConverged ==
  ~ (/\ nwrites = MaxWrites
     /\ \A n \in Nodes : pc[n] = "idle" /\ db[n] = cdb
     /\ \A w \in written : cdb[w[1]] >= w[2])
=============================================================================
