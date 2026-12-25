------------------------------ MODULE CloudRows ------------------------------
(***************************************************************************)
(* Rows that change on their way through an exchange, because the store    *)
(* that takes them in writes a version of its own under a new time:        *)
(*   Kind = "fields":  an app's row that merges field by field             *)
(*                     (mergeAppRows, on the cloud and on a device).       *)
(*   Kind = "records": a common record (mergeRecord), with a deletion that *)
(*                     the cloud refuses (Protected) and two stand-ins for *)
(*                     one slot (SameSlot).                                *)
(* Containers of the cloud are writers with clocks of their own. Rows that *)
(* one change writes share one time; ApplyUnit says how they commit.       *)
(* The cloud keeps one mark for each writer and table, as Aurora DSQL does. *)
(* ExchangeRound.tla covers the scans, the cut and the budgets. Here the   *)
(* scans of a side are one step, and a round ships all that a side owes.   *)
(***************************************************************************)
EXTENDS Integers, FiniteSets, Sequences, TLC

CONSTANTS
  D, C,          \* devices; containers of the cloud
  NumRows, NumCols,
  MaxTime, MaxWrites, MaxCrashes,
  BatchMax,      \* most rows of one change
  RealTime,      \* TRUE: each new time is above every other one
  WriteTo,       \* the highest time of a member's write; the merges get the rest
  PullOnly,      \* TRUE: a device may also run rounds that ship nothing
  Kind,
  LabelRows,     \* Kind = "records": rows that are labels, last writer wins
  Protected,     \* rows whose deletion the cloud refuses
  SameSlot,      \* the rows of SlotRows are stand-ins for one slot
  Seeded,        \* rows that every node holds at the start
  ApplyUnit,     \* "change" (one transaction per time), "row" (before fix C), or
                 \* "parts" (a transaction holds one row, and the last one raises the marks)
  RaiseRule,     \* the marks that a change raises when it fits one transaction:
                 \* "change": its own time in each of its tables
                 \* "written": only the times of the rows that this transaction writes
                 \* "held": also the time of a record that needs no write
  \* Mutants
  MutKeepTime,   \* a merged row keeps the higher of the two times
  MutNoRaise     \* the cloud's own version raises no mark

Devs == 1..D
Conts == (D + 1)..(D + C)
Nodes == 1..(D + C)
Rows == 1..NumRows
Cols == 1..NumCols
SlotRows == Rows \ LabelRows
ASSUME Kind = "records" => NumCols = 2   \* 1: live since, 2: deleted at
None == [at |-> 0, x |-> [c \in Cols |-> 0]]

VARIABLES author, clk, hist, nw, dev, cl, cov, own, peer, pc, srv, queue, known, resp, crashes, spent,
  split          \* the tables of the change that a request is storing in parts, or none
vars == <<author, clk, hist, nw, dev, cl, cov, own, peer, pc, srv, queue, known, resp, crashes, spent, split>>

Max(S) == CHOOSE x \in S : \A y \in S : y <= x
Min(S) == CHOOSE x \in S : \A y \in S : x <= y
Top(a, b) == IF a >= b THEN a ELSE b
UsedIn(au) == {t \in 1..MaxTime : au[t] # 0}
\* The next time of a clock that has seen `floor`; 0 when the model has no time left.
FreeAbove(au, floor) == {t \in 1..MaxTime : au[t] = 0 /\ t > floor}
NewTime(au, floor) ==
  LET f == IF RealTime THEN Max({floor} \cup UsedIn(au)) ELSE floor
      s == FreeAbove(au, f)
  IN  IF s = {} THEN 0 ELSE Min(s)

Live(v) == v.at > 0 /\ v.x[1] > v.x[2]
IsRecord(r) == Kind = "records" /\ r \notin LabelRows
Tables == {"records", "labels"}
TableOf(r) == IF r \in LabelRows THEN "labels" ELSE "records"

(***************************************************************************)
(* A store: the rows, the times in use, the clock, the marks to raise.     *)
(***************************************************************************)
Put(s, r, v) == [s EXCEPT !.rows[r] = v, !.raise = @ \cup {<<TableOf(r), v.at>>}]
Receive1(s, t) == [s EXCEPT !.clk = Top(@, t)]
\* Take a new time as writer n, and hand it to F; without one, note it.
Stamp(s, n, F(_, _)) ==
  LET t == NewTime(s.author, s.clk)
  IN  IF t = 0 THEN [s EXCEPT !.spent = TRUE]
      ELSE F([s EXCEPT !.author[t] = n, !.clk = t], t)

\* storage-adapter app-row-merge.ts mergeAppRows
FieldOutcome(h, i) ==
  LET hAll == \A c \in Cols : h.x[c] >= i.x[c]
      iAll == \A c \in Cols : i.x[c] >= h.x[c]
  IN  IF hAll /\ h.at >= i.at THEN "keep"
      ELSE IF iAll /\ i.at > h.at THEN "take" ELSE "merged"
TopX(h, i) == [c \in Cols |-> Top(h.x[c], i.x[c])]
MergeFields(s, n, r, i, seen) ==
  LET h == s.rows[r]
      s1 == Receive1(s, i.at)
      M(q, t) == Put(q, r, [at |-> t, x |-> TopX(h, i)])
  IN  \* The cloud reads the stored rows of a shipment once, before it applies
      \* them. A "keep" of that read stands; every write checks the row again.
      IF seen.at > 0 /\ FieldOutcome(seen, i) = "keep" THEN s1
      ELSE IF h.at = 0 THEN Put(s1, r, i)
      ELSE CASE FieldOutcome(h, i) = "keep" -> s1
             [] FieldOutcome(h, i) = "take" -> Put(s1, r, i)
             [] OTHER -> IF MutKeepTime
                         THEN Put(s1, r, [at |-> Top(h.at, i.at), x |-> TopX(h, i)])
                         ELSE Stamp(Receive1(s1, h.at), n, M)

\* sync-engine merge-record.ts: [row, write, new], `new` when the result needs a new time
MergeRecord(h, i) ==
  LET newest == IF i.at > h.at THEN i ELSE h
      live == Top(h.x[1], i.x[1])
      dele == Top(h.x[2], i.x[2])
      dead == IF dele > live THEN dele ELSE 0
      same == live = newest.x[1] /\ dead = newest.x[2]
  IN  IF i.at = h.at \/ (same /\ newest = h) THEN [row |-> h, write |-> FALSE, new |-> FALSE]
      ELSE [row |-> [at |-> newest.at, x |-> <<live, dead>>], write |-> TRUE, new |-> ~same]
Occupants(rows, r) ==
  IF SameSlot /\ r \in SlotRows THEN {q \in SlotRows \ {r} : Live(rows[q])} ELSE {}

StoreRecord(s, n, r, i, atCloud) ==
  LET h == s.rows[r]
      m == IF h.at = 0 THEN [row |-> i, write |-> TRUE, new |-> FALSE] ELSE MergeRecord(h, i)
      Finish(q, v) ==
        IF ~Live(v) /\ Live(h) /\ atCloud /\ r \in Protected
        THEN LET Refuse(p, t) == Put(p, r, [at |-> t, x |-> <<t, 0>>]) IN Stamp(q, n, Refuse)
        ELSE IF Live(v) /\ Occupants(q.rows, r) # {}
        THEN IF atCloud
             THEN LET Lose(p, t) == Put(p, r, [at |-> t, x |-> <<v.x[1], t>>]) IN Stamp(q, n, Lose)
             ELSE LET o == CHOOSE o \in Occupants(q.rows, r) : TRUE
                      Yield(p, t) == Put(Put(p, o, [at |-> t, x |-> <<p.rows[o].x[1], t>>]), r, v)
                  IN  Stamp(q, n, Yield)
        ELSE Put(q, r, v)
      New(p, t) == Finish(p, [m.row EXCEPT !.at = t])
  IN  IF ~m.write THEN s
      ELSE LET s1 == Receive1(s, i.at)
           IN  IF m.new THEN Stamp(Receive1(s1, h.at), n, New) ELSE Finish(s1, m.row)
StoreLabel(s, r, i) ==
  IF s.rows[r].at >= i.at THEN s ELSE Put(Receive1(s, i.at), r, i)

Store(s, n, it, seen, atCloud) ==
  IF Kind = "fields" THEN MergeFields(s, n, it.r, it.v, seen)
  ELSE IF IsRecord(it.r) THEN StoreRecord(s, n, it.r, it.v, atCloud)
  ELSE StoreLabel(s, it.r, it.v)
RECURSIVE StoreAll(_, _, _, _, _)
StoreAll(s, n, its, seen, atCloud) ==
  IF its = << >> \/ s.spent THEN s
  ELSE StoreAll(Store(s, n, Head(its), seen[Head(its).r], atCloud), n, Tail(its), seen, atCloud)

\* Per writer in the order of the times, records before labels (inbound-order.ts).
Less(a, b) ==
  \/ author[a.v.at] < author[b.v.at]
  \/ author[a.v.at] = author[b.v.at] /\ (a.v.at < b.v.at \/ (a.v.at = b.v.at /\ a.r < b.r))
RECURSIVE Sorted(_)
Sorted(S) == IF S = {} THEN << >>
             ELSE LET m == CHOOSE a \in S : \A b \in S \ {a} : Less(a, b)
                  IN  <<m>> \o Sorted(S \ {m})
Owed(rows, marks) ==
  {[r |-> r, v |-> rows[r]] : r \in {q \in Rows : rows[q].at > 0 /\ rows[q].at > marks[author[rows[q].at]]}}
Raised(marks, au, ts) == [a \in Nodes |-> Max({marks[a]} \cup {t \in ts : au[t] = a})]
\* What the cloud reports: the higher mark of the two tables.
Cover == [a \in Nodes |-> Max({cov[b][a] : b \in Tables})]

(***************************************************************************)
(* Actions                                                                 *)
(***************************************************************************)
NoRead == [r \in Rows |-> None]
SeedRow(r) == IF r \in Seeded THEN [at |-> 1, x |-> [c \in Cols |-> IF Kind = "records" /\ c = 2 THEN 0 ELSE 1]] ELSE None
SeedMarks == [a \in Nodes |-> IF a = 1 /\ Seeded # {} THEN 1 ELSE 0]
Init ==
  /\ author = [t \in 1..MaxTime |-> IF t = 1 /\ Seeded # {} THEN 1 ELSE 0]
  /\ clk = [n \in Nodes |-> IF Seeded # {} THEN 1 ELSE 0]
  /\ hist = {} /\ nw = 0 /\ crashes = 0 /\ spent = FALSE
  /\ dev = [d \in Devs |-> [r \in Rows |-> SeedRow(r)]]
  /\ cl = [r \in Rows |-> SeedRow(r)]
  /\ cov = [b \in Tables |-> IF \E r \in Seeded : TableOf(r) = b THEN SeedMarks ELSE [a \in Nodes |-> 0]]
  /\ split = [d \in Devs |-> {}]
  /\ own = [d \in Devs |-> SeedMarks] /\ peer = [d \in Devs |-> SeedMarks]
  /\ pc = [d \in Devs |-> "idle"] /\ srv = [d \in Devs |-> 0]
  /\ queue = [d \in Devs |-> << >>] /\ known = [d \in Devs |-> NoRead]
  /\ resp = [d \in Devs |-> [items |-> << >>, cov |-> SeedMarks]]

\* What an app on a device may do to one row: the row's version after it.
Edits(v, r, t) ==
  IF Kind = "fields"
  THEN {[at |-> t, x |-> [c \in Cols |-> IF c \in F THEN t ELSE v.x[c]]] : F \in SUBSET Cols \ {{}}}
  ELSE IF Live(v) THEN {[at |-> t, x |-> <<v.x[1], t>>]} ELSE {[at |-> t, x |-> <<t, 0>>]}
Write(d, S, t) ==
  /\ nw < MaxWrites /\ ~spent
  /\ author[t] = 0 /\ t > clk[d] /\ t <= WriteTo
  /\ RealTime => t = Max({0} \cup UsedIn(author)) + 1
  /\ \E f \in [S -> UNION {Edits(dev[d][r], r, t) : r \in S}] :
       /\ \A r \in S : f[r] \in Edits(dev[d][r], r, t)
       \* A change of several rows deletes or restores all of them.
       /\ Kind = "records" => \A q, r \in S : Live(f[q]) = Live(f[r])
       /\ \A r \in S : IsRecord(r) /\ Live(f[r]) => Occupants(dev[d], r) = {}
       /\ dev' = [dev EXCEPT ![d] = [r \in Rows |-> IF r \in S THEN f[r] ELSE @[r]]]
       /\ hist' = hist \cup {[r |-> r, v |-> f[r]] : r \in S}
  /\ author' = [author EXCEPT ![t] = d] /\ clk' = [clk EXCEPT ![d] = t] /\ nw' = nw + 1
  /\ UNCHANGED <<cl, cov, own, peer, pc, srv, queue, known, resp, crashes, spent, split>>

Start(d, c, push) ==
  /\ pc[d] = "idle" /\ ~spent
  /\ \A e \in Devs : srv[e] # c           \* a container serves one request at a time
  /\ (Owed(dev[d], peer[d]) # {} \/ Owed(cl, own[d]) # {} \/ peer[d] # Cover)
  /\ pc' = [pc EXCEPT ![d] = "applying"] /\ srv' = [srv EXCEPT ![d] = c]
  /\ LET q == IF push THEN Sorted(Owed(dev[d], peer[d])) ELSE << >>
     IN  /\ queue' = [queue EXCEPT ![d] = q]
         /\ known' = [known EXCEPT ![d] = IF q = << >> THEN NoRead ELSE cl]
  /\ UNCHANGED <<author, clk, hist, nw, dev, cl, cov, own, peer, resp, crashes, spent, split>>

RECURSIVE RunLen(_, _)
RunLen(q, t) == IF q = << >> \/ Head(q).v.at # t THEN 0 ELSE 1 + RunLen(Tail(q), t)
\* Whether an item still has to be written. A label is written in every try.
Needs(it) == ~IsRecord(it.r) \/ cl[it.r].at = 0 \/ MergeRecord(cl[it.r], it.v).write
Apply(d) ==
  /\ pc[d] = "applying" /\ queue[d] # << >> /\ ~spent
  /\ LET t == Head(queue[d]).v.at
         len == IF ApplyUnit = "row" THEN 1 ELSE RunLen(queue[d], t)
         run == SubSeq(queue[d], 1, len)
         later == SubSeq(queue[d], len + 1, Len(queue[d]))
         tables == split[d] \cup {TableOf(run[k].r) : k \in 1..len}
         todo == IF ApplyUnit = "parts" /\ split[d] = {} THEN SelectSeq(run, Needs) ELSE run
         \* One of several parts, with more to come.
         part == ApplyUnit = "parts" /\ Len(todo) > 1
         now == IF part THEN <<Head(todo)>> ELSE todo
         s0 == [rows |-> cl, author |-> author, clk |-> clk[srv[d]], raise |-> {}, spent |-> FALSE]
         s == StoreAll(s0, srv[d], now, known[d], TRUE)
         change == {<<b, t>> : b \in {u \in tables : \E r \in Rows : TableOf(r) = u /\ s.rows[r].at = t}}
         held == {<<"records", cl[run[k].r].at>> : k \in {j \in 1..len : ~Needs(run[j])}}
         ts == IF part THEN {p \in s.raise : p[2] # t}
               ELSE IF MutNoRaise THEN {p \in s.raise : s.author[p[2]] \in Devs}
               ELSE IF ApplyUnit = "row" THEN s.raise
               ELSE IF split[d] # {} \/ RaiseRule = "change" THEN s.raise \cup change
               ELSE IF RaiseRule = "held" /\ held # {} THEN s.raise \cup change \cup held
               ELSE s.raise
     IN  /\ spent' = s.spent
         /\ IF s.spent THEN UNCHANGED <<cl, author, clk, cov, queue, split>>
            ELSE /\ cl' = s.rows /\ author' = s.author
                 /\ clk' = [clk EXCEPT ![srv[d]] = s.clk]
                 /\ cov' = [b \in Tables |-> Raised(cov[b], s.author, {p[2] : p \in {q \in ts : q[1] = b}})]
                 /\ queue' = [queue EXCEPT ![d] = IF part THEN Tail(todo) \o later ELSE later]
                 /\ split' = [split EXCEPT ![d] = IF part THEN tables ELSE {}]
  /\ UNCHANGED <<hist, nw, dev, own, peer, pc, srv, known, resp, crashes>>

\* The scans under the bound: no row above the marks (round-cut.ts scanBound).
\* A table whose own mark the device has reached is not read (planNodeScans).
Respond(d) ==
  /\ pc[d] = "applying" /\ queue[d] = << >>
  /\ resp' = [resp EXCEPT ![d] =
       [items |-> Sorted({it \in Owed(cl, own[d]) :
                    LET a == author[it.v.at]
                    IN  it.v.at <= Cover[a] /\ cov[TableOf(it.r)][a] > own[d][a]}),
        cov |-> Cover]]
  /\ pc' = [pc EXCEPT ![d] = "responded"] /\ srv' = [srv EXCEPT ![d] = 0]
  /\ known' = [known EXCEPT ![d] = NoRead]
  /\ UNCHANGED <<author, clk, hist, nw, dev, cl, cov, own, peer, queue, crashes, spent, split>>

Receive(d) ==
  /\ pc[d] = "responded" /\ ~spent
  /\ LET s0 == [rows |-> dev[d], author |-> author, clk |-> clk[d], raise |-> {}, spent |-> FALSE]
         s == StoreAll(s0, d, resp[d].items, NoRead, FALSE)
     IN  /\ spent' = s.spent
         /\ IF s.spent THEN UNCHANGED <<dev, author, clk, own, peer, pc, resp>>
            ELSE /\ dev' = [dev EXCEPT ![d] = s.rows] /\ author' = s.author
                 /\ clk' = [clk EXCEPT ![d] = s.clk]
                 /\ own' = [own EXCEPT ![d] = Raised(@, author,
                              {resp[d].items[k].v.at : k \in 1..Len(resp[d].items)})]
                 /\ peer' = [peer EXCEPT ![d] = resp[d].cov]
                 /\ pc' = [pc EXCEPT ![d] = "idle"]
                 /\ resp' = [resp EXCEPT ![d] = [items |-> << >>, cov |-> SeedMarks]]
  /\ UNCHANGED <<hist, nw, cl, cov, srv, queue, known, crashes, split>>

\* The function stops, or its answer gets lost.
Crash(d) ==
  /\ pc[d] # "idle" /\ crashes < MaxCrashes
  /\ pc' = [pc EXCEPT ![d] = "idle"] /\ srv' = [srv EXCEPT ![d] = 0]
  /\ queue' = [queue EXCEPT ![d] = << >>] /\ known' = [known EXCEPT ![d] = NoRead]
  /\ resp' = [resp EXCEPT ![d] = [items |-> << >>, cov |-> SeedMarks]]
  /\ crashes' = crashes + 1
  /\ split' = [split EXCEPT ![d] = {}]
  /\ UNCHANGED <<author, clk, hist, nw, dev, cl, cov, own, peer, spent>>

Push(d) == \E c \in Conts : Start(d, c, TRUE)
Next ==
  \/ \E d \in Devs, t \in 1..MaxTime, S \in SUBSET Rows :
        S # {} /\ Cardinality(S) <= BatchMax /\ Write(d, S, t)
  \/ \E d \in Devs : Push(d) \/ Apply(d) \/ Respond(d) \/ Receive(d) \/ Crash(d)
  \/ PullOnly /\ \E d \in Devs, c \in Conts : Start(d, c, FALSE)
Spec == Init /\ [][Next]_vars
\* Fairness: each round ends, and a device that can push again and again does.
\* It stands for WF_vars(Apply(d) \/ Respond(d) \/ Receive(d)) and
\* SF_vars(Push(d)). TLC would take minutes to evaluate those merges per step.
CanPush(d) ==
  /\ pc[d] = "idle" /\ ~spent
  /\ \E c \in Conts : \A e \in Devs : srv[e] # c
  /\ (Owed(dev[d], peer[d]) # {} \/ Owed(cl, own[d]) # {} \/ peer[d] # Cover)
RoundsEnd(d) == []<>(pc[d] = "idle" \/ spent)
Pushes(d) == <>[]~CanPush(d) \/ []<><<pc[d] = "idle" /\ pc'[d] = "applying">>_vars
FairSpec == Spec /\ \A d \in Devs : RoundsEnd(d) /\ Pushes(d)

(***************************************************************************)
(* Properties                                                              *)
(***************************************************************************)
NothingOwed == \A d \in Devs : Owed(dev[d], peer[d]) = {} /\ Owed(cl, own[d]) = {}
Rest == NothingOwed /\ \A d \in Devs : pc[d] = "idle"
\* Every node holds the same rows when nobody owes anything.
EqualAtRest == Rest => \A d \in Devs : dev[d] = cl
\* No change gets lost. A field holds its last write. A record is live when its
\* last action was an addition or a restore. A refused deletion leaves it live,
\* and a slot that got a stand-in keeps one unless a member deleted it.
LastOf(r) == CHOOSE w \in hist : w.r = r /\ \A u \in hist : u.r = r => u.v.at <= w.v.at
Changed == {w.r : w \in hist}
NoChangeLost ==
  Rest =>
    IF Kind = "fields" THEN \A w \in hist : \A c \in Cols : cl[w.r].x[c] >= w.v.x[c]
    ELSE /\ \A r \in Changed :
              ~(SameSlot /\ r \in SlotRows) =>
                Live(cl[r]) = (Live(LastOf(r).v) \/ r \in Protected)
         /\ (SameSlot /\ \A w \in hist : Live(w.v)) /\ Changed \cap SlotRows # {} =>
              \E r \in SlotRows : Live(cl[r])
OneInSlot ==
  SameSlot => \A rows \in {cl} \cup {dev[d] : d \in Devs} :
                Cardinality({r \in SlotRows : Live(rows[r])}) <= 1
\* The merges end: no history uses up the model's times.
MergesEnd == ~spent
Settles == <>[]NothingOwed
\* Witnesses, each of which TLC must report as violated.
WitnessMergedByCloud == ~ \E r \in Rows : cl[r].at > 0 /\ author[cl[r].at] \in Conts
WitnessMergedByDevice ==
  ~ \E d \in Devs, r \in Rows : dev[d][r].at > 0 /\ author[dev[d][r].at] = d
        /\ ~ \E w \in hist : w.r = r /\ w.v.at = dev[d][r].at
WitnessRest == ~(Rest /\ nw = MaxWrites /\ WitnessMergedByCloud = FALSE)
=============================================================================
