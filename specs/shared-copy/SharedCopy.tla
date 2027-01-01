----------------------------- MODULE SharedCopy -----------------------------
(***************************************************************************)
(* The copy of an app's shared entries on a computer, and the exchange      *)
(* that keeps the copy and the cloud the same. README.md maps each action   *)
(* to the code.                                                             *)
(*                                                                          *)
(* Computers change their copies without a connection and send the changes  *)
(* later. A browser writes straight to the cloud. The cloud runs in         *)
(* containers, each with a clock of its own and one request at a time.      *)
(*                                                                          *)
(* A time is one number: a logical time L and the node that gave the time,  *)
(* L * 8 + node. Containers are the nodes 1 to 3. One step of the real      *)
(* clock (Tick) is W logical times. The time 0 means "none".                *)
(***************************************************************************)
EXTENDS Integers, Sequences, FiniteSets, TLC

CONSTANTS
  NumContainers, NumComp, NumKeys, NumFields, NumTables,
  Sessions,      \* syncs of one copy that can run side by side
  MaxWrites,     \* writes, on the computers and in the browser together
  MaxBrowser,    \* how many of them the browser makes
  MaxNow,        \* ticks of the real clock
  Behind,        \* ticks between the cloud's clock and the floor of a mark
  Ahead,         \* ticks that a change may lie ahead of the cloud's clock
  Fast,          \* ticks that the clock of computer 1 runs ahead
  Slow,          \* ticks that the clock of the last container runs behind
  TxMax,         \* ticks that a transaction can last
  Limit,         \* entries of news in one answer
  Room,          \* judged changes and entries of news in one answer
  OwnRows,       \* the part of Room that the person's own rows take in an answer of the first phase
  OwnRounds,     \* requests of the first phase of a sync, which moves the person's own rows
  Endless,       \* whether the first phase never ends
  Pushes,        \* whether a request of the first phase can push own rows, and then carries nothing else
  MaxChanges,    \* changes in one request
  Rule,          \* who may change an entry: "author" or "everyone"
  BadWrites,     \* the numbers of the writes that the cloud's table cannot take
  SplitJudge,    \* whether another container can act between a judgment's read and its commit
  MaxFails,      \* lost requests, lost answers, stopped functions, and "later"
  MaxAccess,     \* how often a person loses the app or gets the app back
  MaxMarkFlips,  \* how often a table loses its mark for computers or gets the mark back
  MaxReinstalls, \* reinstalls of the app in the cloud
  MaxUpdates,    \* updates of the app on a computer
  MaxRestarts,   \* restarts of a computer
  MaxDeletes,    \* deletions of the app's cloud data, each within a reinstall
  MaxSignOuts,   \* ends of a sign-in, by the person or by a refused renewal
  NewWrites,     \* the numbers of the writes with a field that the cloud knows only after its update
  Del,           \* the field that a deletion of an entry sets, or 0 when nobody deletes one
  Mut            \* the rule that a failing model takes out, or "none"

Cont   == 1..NumContainers
Comp   == 1..NumComp
Keys   == 1..NumKeys
Fields == 1..NumFields
Tables == 1..NumTables
Sess   == 1..Sessions
Vals   == 1..(MaxWrites * NumFields)

W == 8
T(l, node) == l * 8 + node
L(t)       == t \div 8
Node(t)    == t % 8
CompNode(d)  == 3 + d     \* the node of a computer's own writes
GivenNode(d) == 5 + d     \* the node of the times that the cloud gave to its changes

Max(a, b) == IF a > b THEN a ELSE b
Min(a, b) == IF a < b THEN a ELSE b
MaxOf(S)  == IF S = {} THEN 0 ELSE CHOOSE x \in S : \A y \in S : y <= x

TableOf(k) == ((k - 1) % NumTables) + 1
KeysOf(t)  == {k \in Keys : TableOf(k) = t}
\* Write number w sets field f to the value Val(w, f), so a value names its write.
Val(w, f)  == (w - 1) * NumFields + f
FieldOf(v) == ((v - 1) % NumFields) + 1
WriteOf(v) == ((v - 1) \div NumFields) + 1

\* A new entry sets every field but the one of a deletion.
NewSets    == Fields \ {Del}
\* Whether somebody deleted the entry with these fields. It stays deleted.
IsDeleted(fs) == Del # 0 /\ fs[IF Del = 0 THEN 1 ELSE Del].at # 0

VARIABLES
  now,    \* the real clock
  cloud,  \* the entry of each key: [at, by, f]
  cclk,   \* each container's clock
  tx,     \* each container's open transaction
  job,    \* the sync request that each container answers
  world,  \* [allowed, marked, reg]: who may use the app, which tables have a copy, and whether the registry has the app.
          \* [data, renewed]: the ID of the stored data, and whether this reinstall gave it. [knows]: the cloud's version
          \* has the later field. [signed]: whether each computer has a sign-in
  copy,   \* each computer's copy
  dclk,   \* each computer's clock
  slot,   \* each sync of each computer
  due,    \* whether a sync of each computer starts soon, and not only when something else starts one
  late,   \* a request that its computer gave up, and that can still arrive
  cnt,    \* what is used up
  g       \* what the rules need to know, and no code knows

vars == <<now, cloud, cclk, tx, job, world, copy, dclk, slot, due, late, cnt, g>>

-----------------------------------------------------------------------------
(* Shapes *)

NoField  == [v |-> 0, at |-> 0]
NoFields == [f \in Fields |-> NoField]
NoEntry  == [at |-> 0, by |-> 0, f |-> NoFields]

\* `base` is the time of the cloud's entry under the copy's one, `w` the fields
\* that wait, and `added` says that the cloud has not named the entry yet.
NotHeld  == [has |-> FALSE, base |-> 0, by |-> 0, added |-> FALSE, w |-> {}, f |-> NoFields]

\* What a computer has of one table: the floor, and the newest time of each container above it.
\* `d` is the ID of the data that the mark is about, and 0 without a mark.
EmptyTable == [f |-> 0, n |-> [c \in Cont |-> 0], d |-> 0]
EmptyMark  == [t \in Tables |-> EmptyTable]
NoMark     == [nul |-> TRUE, m |-> EmptyMark]

\* `data` is the ID of the data from which the entries of each table come, and 0
\* for a table without one. It stays when the mark goes.
NewCopy(id, no) ==
  [id |-> id, mark |-> NoMark, open |-> {}, no |-> no, last |-> 0, data |-> [t \in Tables |-> 0],
   e |-> [k \in Keys |-> NotHeld], refs |-> {}]

NoAns == [kind |-> "none"]

\* A sync. "own" is a request that carries nothing about shared entries.
\* `own` counts the requests of the first phase that are left, with this one, and
\* is 0 in the loop at the end. `asked` holds what waited when the computer
\* asked, and `rest` says that the request had no room for all of it. `more` is
\* what the last answer said, and also stands for a question without an answer.
\* `bad` says that the shared part failed. `goal` and `gw` hold what the sync met
\* at its start. `tried` holds the entries whose change the cloud put off in this
\* sync.
Idle  == [st |-> "idle", own |-> 0, id |-> 0, mark |-> NoMark, chg |-> <<>>,
          asked |-> {}, rest |-> FALSE, more |-> FALSE, bad |-> FALSE,
          ans |-> NoAns, goal |-> [k \in Keys |-> 0], gw |-> {}, tried |-> {}]
NoTx  == [on |-> FALSE]
NoJob == [on |-> FALSE]
NoReq == [on |-> FALSE]

Init ==
  /\ now = 0
  /\ cloud = [k \in Keys |-> NoEntry]
  /\ cclk = [c \in Cont |-> 0]
  /\ tx = [c \in Cont |-> NoTx]
  /\ job = [c \in Cont |-> NoJob]
  /\ world = [allowed |-> [d \in Comp |-> TRUE], marked |-> Tables, reg |-> TRUE,
              data |-> 1, renewed |-> FALSE, knows |-> NewWrites = {},
              signed |-> [d \in Comp |-> TRUE]]
  /\ copy = [d \in Comp |-> NewCopy(1, FALSE)]
  /\ dclk = [d \in Comp |-> 0]
  /\ slot = [d \in Comp |-> [s \in Sess |-> Idle]]
  /\ due = [d \in Comp |-> TRUE]
  /\ late = [d \in Comp |-> NoReq]
  /\ cnt = [w |-> 0, browser |-> 0, fails |-> 0, access |-> 0, marks |-> 0,
            reg |-> 0, updates |-> 0, restarts |-> 0, deletes |-> 0, outs |-> 0]
  /\ g = [who  |-> [v \in Vals |-> <<0, 0>>],        \* the computer and the key of a value
          res  |-> [v \in Vals |-> "none"],          \* what the cloud decided
          gone |-> {},                               \* replaced by the person, or lost with the app or the table
          over |-> [v \in Vals |-> 0],               \* the value that the person saw before
          top  |-> [k \in Keys |-> NoFields],        \* the latest accepted value of each field
          dup  |-> FALSE,                            \* a repeated change changed an entry
          short |-> FALSE,                           \* a sync ended too early
          extra |-> FALSE,                           \* a sync went on for a later write alone
          put  |-> [d \in Comp |-> FALSE],           \* the last sync ended with a change that the cloud put off
          lost |-> [d \in Comp |-> FALSE],           \* the last answer refused the app
          del  |-> {},                               \* the values that left with deleted data
          back |-> FALSE,                            \* one of them came back, and no computer had it as a new entry that waits
          gen  |-> [d \in Comp |-> [t \in Tables |-> 0]], \* the data that the copy's entries really come from
          reloads |-> FALSE,                         \* a copy loads entries again, and nobody deleted data
          silent |-> FALSE]                          \* the cloud called a change "kept" that a deletion had made void

-----------------------------------------------------------------------------
(* Time and the outside world *)

\* No transaction outlives its function.
Tick ==
  /\ now < MaxNow
  /\ \A c \in Cont : tx[c].on => now + 1 - tx[c].start <= TxMax
  /\ now' = now + 1
  /\ UNCHANGED <<cloud, cclk, tx, job, world, copy, dclk, slot, due, late, cnt, g>>

ContWall(c) == IF c = NumContainers THEN Max(0, now - Slow) ELSE now
CompWall(d) == IF d = 1 THEN now + Fast ELSE now

FlipAccess(d) ==
  /\ cnt.access < MaxAccess
  /\ world' = [world EXCEPT !.allowed[d] = ~@]
  /\ cnt' = [cnt EXCEPT !.access = @ + 1]
  /\ UNCHANGED <<now, cloud, cclk, tx, job, copy, dclk, slot, due, late, g>>

FlipMark(t) ==
  /\ cnt.marks < MaxMarkFlips
  /\ world.reg
  /\ world' = [world EXCEPT !.marked = IF t \in @ THEN @ \ {t} ELSE @ \cup {t}]
  /\ cnt' = [cnt EXCEPT !.marks = @ + 1]
  /\ UNCHANGED <<now, cloud, cclk, tx, job, copy, dclk, slot, due, late, g>>

\* A reinstall in the cloud: the registry has no entry for the app in between.
StartReinstall ==
  /\ world.reg
  /\ cnt.reg < MaxReinstalls
  /\ world' = [world EXCEPT !.reg = FALSE]
  /\ cnt' = [cnt EXCEPT !.reg = @ + 1]
  /\ UNCHANGED <<now, cloud, cclk, tx, job, copy, dclk, slot, due, late, g>>
EndReinstall ==
  /\ ~world.reg
  /\ world' = [world EXCEPT !.reg = TRUE, !.renewed = FALSE]
  /\ UNCHANGED <<now, cloud, cclk, tx, job, copy, dclk, slot, due, late, cnt, g>>

\* "Delete data" in the cloud, while the app is uninstalled. The kept record gets
\* the new ID first, so a deletion that stops halfway ends the old copies as well.
RenewData ==
  /\ ~world.reg /\ ~world.renewed
  /\ cnt.deletes < MaxDeletes
  /\ world' = [world EXCEPT !.data = @ + 1, !.renewed = TRUE]
  /\ cnt' = [cnt EXCEPT !.deletes = @ + 1]
  /\ UNCHANGED <<now, cloud, cclk, tx, job, copy, dclk, slot, due, late, g>>

\* The tables go. What a container does with them fails.
DropTables ==
  LET cut(d, s) == \E c \in Cont : job[c].on /\ job[c].d = d /\ job[c].s = s
  IN
  /\ ~world.reg
  /\ world.renewed \/ (Mut = "dropFirst" /\ cnt.deletes < MaxDeletes)
  /\ \E k \in Keys : cloud[k].at # 0
  /\ cnt' = IF world.renewed THEN cnt ELSE [cnt EXCEPT !.deletes = @ + 1]
  /\ cloud' = [k \in Keys |-> NoEntry]
  /\ tx' = [c \in Cont |-> NoTx]
  /\ job' = [c \in Cont |-> NoJob]
  /\ slot' = [d \in Comp |-> [s \in Sess |->
       LET sl == [slot[d][s] EXCEPT !.goal = [k \in Keys |-> 0]] IN
       IF cut(d, s) THEN [sl EXCEPT !.st = "done", !.ans = [kind |-> "error"]] ELSE sl]]
  /\ g' = [g EXCEPT !.top = [k \in Keys |-> NoFields],
                    !.del = @ \cup {v \in Vals : g.res[v] = "kept"}]
  /\ UNCHANGED <<now, cclk, world, copy, dclk, due, late>>

\* The cloud gets the version of the app that has the later field.
UpdateCloud ==
  /\ ~world.knows
  /\ world' = [world EXCEPT !.knows = TRUE]
  /\ UNCHANGED <<now, cloud, cclk, tx, job, copy, dclk, slot, due, late, cnt, g>>

\* The app on the computer gets another version, so every entry has to come
\* again. The install starts a sync of its own, which brings them. The syncs
\* under way owe nothing any more.
UpdateApp(d) ==
  /\ cnt.updates < MaxUpdates
  /\ ~copy[d].mark.nul
  /\ copy' = [copy EXCEPT ![d].mark = NoMark]
  /\ slot' = [slot EXCEPT ![d] = [s \in Sess |->
       [@[s] EXCEPT !.goal = [k \in Keys |-> 0], !.gw = {}]]]
  /\ due' = [due EXCEPT ![d] = TRUE]
  /\ cnt' = [cnt EXCEPT !.updates = @ + 1]
  /\ UNCHANGED <<now, cloud, cclk, tx, job, world, dclk, late, g>>

-----------------------------------------------------------------------------
(* Writes *)

\* The write of a person on the copy. A new entry sets every field, a change one.
WriteHere(d, k, f) ==
  LET e    == copy[d].e[k]
      seen == MaxOf({e.base} \cup {e.f[x].at : x \in Fields})
      l    == Max(Max(dclk[d], L(seen)) + 1, CompWall(d) * W)
      w    == cnt.w + 1
      set  == IF e.has THEN {f} ELSE NewSets
      new(x) == IF x \in set THEN [v |-> Val(w, x), at |-> T(l, CompNode(d))] ELSE e.f[x]
  IN /\ cnt.w - cnt.browser < MaxWrites - MaxBrowser
     /\ cnt.w < MaxWrites
     /\ TableOf(k) \in copy[d].open
     /\ ~copy[d].no /\ world.signed[d]
     /\ IF e.has THEN (Rule = "everyone" \/ e.by = d) /\ ~IsDeleted(e.f) ELSE f = 1
     /\ copy' = [copy EXCEPT ![d].e[k] =
          [has |-> TRUE, base |-> e.base, by |-> IF e.has THEN e.by ELSE d,
           added |-> IF e.has THEN e.added ELSE TRUE,
           w |-> e.w \cup set, f |-> [x \in Fields |-> new(x)]]]
     /\ dclk' = [dclk EXCEPT ![d] = l]
     /\ due' = [due EXCEPT ![d] = IF Mut = "foldsAway" /\ \E s \in Sess : slot[d][s].st # "idle"
                                  THEN @ ELSE TRUE]
     /\ cnt' = [cnt EXCEPT !.w = w]
     /\ g' = [g EXCEPT
          !.who  = [v \in Vals |-> IF WriteOf(v) = w /\ FieldOf(v) \in set THEN <<d, k>> ELSE @[v]],
          !.over = [v \in Vals |-> IF WriteOf(v) = w /\ FieldOf(v) \in set
                                   THEN e.f[FieldOf(v)].v ELSE @[v]],
          !.gone = @ \cup {e.f[x].v : x \in e.w \cap set}]
     /\ UNCHANGED <<now, cloud, cclk, tx, job, world, slot, late>>

\* Whether the entry of a value waits on its computer as a new one.
WaitsAsNew(v) ==
  LET d == g.who[v][1] k == g.who[v][2] IN
  d # 0 /\ copy[d].e[k].added /\ copy[d].e[k].w # {}

\* What a commit does to the cloud. `sets` holds the fields that change, and
\* `judged` the values that the cloud has decided about.
Committed(k, new, sets, judged, silent) ==
  /\ cloud' = [cloud EXCEPT ![k] = new]
  /\ g' = [g EXCEPT
       !.top[k] = [f \in Fields |-> IF f \in sets /\ new.f[f].at >= @[f].at THEN new.f[f] ELSE @[f]],
       !.dup = @ \/ \E f \in sets : g.res[new.f[f].v] = "kept" /\ new.f[f].v \notin g.del,
       !.back = @ \/ \E v \in judged \cap g.del : ~WaitsAsNew(v),
       !.del = @ \ judged,
       !.silent = @ \/ silent,
       !.res = [v \in Vals |-> IF v \in judged THEN "kept" ELSE @[v]]]

\* A write in the browser: the container reads the entry and takes a time.
BrowserBegins(c, k, f) ==
  LET e == cloud[k]
      l == Max(Max(cclk[c], L(e.at)) + 1, ContWall(c) * W)
      w == cnt.w + 1
      set == IF e.at = 0 THEN NewSets ELSE {f}
  IN /\ cnt.browser < MaxBrowser
     /\ cnt.w < MaxWrites
     /\ ~tx[c].on /\ ~job[c].on
     /\ IF e.at = 0 THEN f = 1 ELSE (Rule = "everyone" \/ e.by = 0) /\ ~IsDeleted(e.f)
     /\ cclk' = [cclk EXCEPT ![c] = l]
     /\ tx' = [tx EXCEPT ![c] =
          [on |-> TRUE, k |-> k, read |-> e.at, sets |-> set, start |-> now, judges |-> FALSE,
           judged |-> {Val(w, x) : x \in set},
           new |-> [at |-> T(l, c), by |-> e.by,
                    f |-> [x \in Fields |-> IF x \in set THEN [v |-> Val(w, x), at |-> T(l, c)]
                                            ELSE e.f[x]]]]]
     /\ cnt' = [cnt EXCEPT !.w = w, !.browser = @ + 1]
     /\ g' = [g EXCEPT !.over = [v \in Vals |-> IF WriteOf(v) = w /\ FieldOf(v) \in set
                                                THEN e.f[FieldOf(v)].v ELSE @[v]]]
     /\ UNCHANGED <<now, cloud, job, world, copy, dclk, slot, due, late>>

\* A commit fails when the entry changed since the read. A judgment then starts again.
Commit(c) ==
  LET t  == tx[c]
      ok == cloud[t.k].at = t.read \/ Mut = "noCondition"
  IN /\ t.on
     /\ tx' = [tx EXCEPT ![c] = NoTx]
     /\ IF ok THEN Committed(t.k, t.new, t.sets, t.judged, FALSE) ELSE UNCHANGED <<cloud, g>>
     /\ job' = IF ok /\ t.judges
               THEN [job EXCEPT ![c].i = @ + 1, ![c].room = @ - 1,
                                ![c].acc = Append(@, [res |-> "kept", e |-> t.new])]
               ELSE job
     /\ UNCHANGED <<now, cclk, world, copy, dclk, slot, due, late, cnt>>

-----------------------------------------------------------------------------
(* The computer's request *)

LastWait(e) == MaxOf({e.f[f].at : f \in e.w})

\* The changes that wait longest, as many as one request holds. Those that the
\* cloud put off in this sync come after the others.
RECURSIVE Oldest(_, _, _, _)
Oldest(e, S, n, tried) ==
  IF S = {} \/ n = 0 THEN <<>>
  ELSE LET first == IF S \subseteq tried \/ Mut = "laterFirst" THEN S ELSE S \ tried
           k == CHOOSE x \in first : \A y \in first : LastWait(e[x]) <= LastWait(e[y])
       IN <<[k |-> k, added |-> e[k].added,
             f |-> [f \in Fields |-> IF f \in e[k].w THEN e[k].f[f] ELSE NoField]]>>
          \o Oldest(e, S \ {k}, n - 1, tried)

Waiting(cp) == {k \in Keys : cp.e[k].w # {}}
WaitingVals(cp) == UNION {{cp.e[k].f[f].v : f \in cp.e[k].w} : k \in Keys}

Request(cp, own, goal, gw, tried) ==
  LET chg == Oldest(cp.e, Waiting(cp), MaxChanges, tried) IN
  [st |-> "sent", own |-> own, id |-> cp.id, mark |-> cp.mark, chg |-> chg,
   asked |-> WaitingVals(cp), rest |-> Cardinality(Waiting(cp)) > Len(chg),
   more |-> FALSE, bad |-> FALSE, ans |-> NoAns, goal |-> goal, gw |-> gw,
   tried |-> tried]

\* A request for own rows alone. It keeps what the last answer said.
Alone(sl, own, more) == [sl EXCEPT !.st = "own", !.own = own, !.more = more,
                                   !.ans = NoAns, !.chg = <<>>, !.mark = NoMark]

\* The next request of the first phase. Each one that pushes no own rows
\* carries the shared part.
Phase(sl, cp, own, more) ==
  (IF Mut = "firstAlone" THEN {} ELSE {Request(cp, own, sl.goal, sl.gw, sl.tried)})
  \cup (IF Pushes \/ Mut = "firstAlone" THEN {Alone(sl, own, more)} ELSE {})

\* What can follow an answer in the same sync. `more` and `moved` say what the
\* answer brought. The first request of the loop needs no progress.
Follows(sl, cp, more, moved) ==
  LET left == IF Endless THEN sl.own ELSE sl.own - 1 IN
  IF sl.own > 0 /\ left > 0 THEN Phase(sl, cp, left, more)
  ELSE IF more /\ (moved \/ (sl.own > 0 /\ Mut # "movesOnly"))
    THEN {Request(cp, 0, sl.goal, sl.gw, sl.tried)}
  ELSE {Idle}

\* A sync starts soon after a write, a restart and a failed sync. Otherwise the
\* idle timer starts one, or a notice or the next renewal of the notice connection.
StartSync(d, s) ==
  LET new == [Idle EXCEPT !.goal = [k \in Keys |-> cloud[k].at], !.gw = WaitingVals(copy[d])] IN
  /\ slot[d][s].st = "idle" /\ world.signed[d]
  /\ \E next \in {Request(copy[d], OwnRounds, new.goal, new.gw, {})}
                 \cup (IF Pushes THEN {Alone(new, OwnRounds, TRUE)} ELSE {}) :
       slot' = [slot EXCEPT ![d][s] = next]
  /\ due' = [due EXCEPT ![d] = FALSE]
  /\ g' = [g EXCEPT !.put[d] = FALSE]
  /\ UNCHANGED <<now, cloud, cclk, tx, job, world, copy, dclk, late, cnt>>

OwnRound(d, s) ==
  LET sl == slot[d][s] IN
  /\ sl.st = "own"
  /\ \/ /\ ~world.signed[d]
        /\ slot' = [slot EXCEPT ![d][s] = Idle]
        /\ UNCHANGED due
     \/ /\ ~sl.bad /\ world.signed[d]
        /\ \E next \in Follows(sl, copy[d], sl.more, FALSE) : slot' = [slot EXCEPT ![d][s] = next]
        /\ UNCHANGED due
     \* After a fault of the shared part, the own rows go on alone, and the sync
     \* fails at its end.
     \/ /\ sl.bad /\ world.signed[d]
        /\ slot' = [slot EXCEPT ![d][s] = IF sl.own > 1 THEN [sl EXCEPT !.own = @ - 1] ELSE Idle]
        /\ due' = IF sl.own > 1 THEN due ELSE [due EXCEPT ![d] = TRUE]
  /\ UNCHANGED <<now, cloud, cclk, tx, job, world, copy, dclk, late, cnt, g>>

Orphaned(d, S) == [c \in Cont |-> IF job[c].on /\ job[c].d = d /\ job[c].s \in S
                                  THEN [job[c] EXCEPT !.s = 0] ELSE job[c]]
StillComes(sl) == [on |-> TRUE, mark |-> sl.mark, chg |-> sl.chg]

\* The computer waits no longer. The request may still reach the cloud, and an
\* answer that is under way is lost. The computer tries again.
GiveUp(d, s) ==
  /\ slot[d][s].st # "idle"
  /\ cnt.fails < MaxFails
  /\ cnt' = [cnt EXCEPT !.fails = @ + 1]
  /\ slot' = [slot EXCEPT ![d][s] = Idle]
  /\ due' = [due EXCEPT ![d] = TRUE]
  /\ late' = IF slot[d][s].st = "sent" THEN [late EXCEPT ![d] = StillComes(slot[d][s])] ELSE late
  /\ job' = Orphaned(d, {s})
  /\ UNCHANGED <<now, cloud, cclk, tx, world, copy, dclk, g>>

\* A request of the first phase fails, and the engine goes on. After the last
\* one, the loop at the end asks for what the failed request did not bring.
RoundFails(d, s) ==
  LET sl == slot[d][s] IN
  /\ sl.st \in {"sent", "work", "done"} /\ sl.own > 0 /\ world.signed[d]
  /\ cnt.fails < MaxFails
  /\ cnt' = [cnt EXCEPT !.fails = @ + 1]
  /\ \E next \in Follows(sl, copy[d], TRUE, FALSE) : slot' = [slot EXCEPT ![d][s] = next]
  /\ late' = IF sl.st = "sent" THEN [late EXCEPT ![d] = StillComes(sl)] ELSE late
  /\ job' = Orphaned(d, {s})
  /\ UNCHANGED <<now, cloud, cclk, tx, world, copy, dclk, due, g>>

\* Only the database survives a restart, and the server's start begins a sync.
Restart(d) ==
  LET sent == {s \in Sess : slot[d][s].st = "sent"} IN
  /\ cnt.restarts < MaxRestarts
  /\ cnt' = [cnt EXCEPT !.restarts = @ + 1]
  /\ slot' = [slot EXCEPT ![d] = [s \in Sess |-> Idle]]
  /\ due' = [due EXCEPT ![d] = Mut # "restartForgets"]
  /\ dclk' = [dclk EXCEPT ![d] = 0]
  /\ late' = IF sent = {} THEN late
             ELSE [late EXCEPT ![d] = StillComes(slot[d][CHOOSE s \in sent : TRUE])]
  /\ job' = Orphaned(d, Sess)
  /\ UNCHANGED <<now, cloud, cclk, tx, world, copy, g>>

-----------------------------------------------------------------------------
(* The cloud's answer *)

Reply(d, s, ans) ==
  slot' = IF s = 0 THEN slot ELSE [slot EXCEPT ![d][s].st = "done", ![d][s].ans = ans]

\* A container takes a request, and reads whether the person may use the app.
Arrive(c, d, s) ==
  LET from == IF s = 0 THEN late[d] ELSE slot[d][s]
      no   == ~world.allowed[d]
      stale == Mut = "staleRefusal" /\ cnt.access > 0
      tabs == IF world.reg THEN world.marked ELSE {}
  IN /\ ~tx[c].on /\ ~job[c].on
     /\ IF s = 0 THEN late[d].on ELSE slot[d][s].st = "sent"
     /\ late' = IF s = 0 THEN [late EXCEPT ![d] = NoReq] ELSE late
     /\ \/ /\ no \/ stale
           /\ Reply(d, s, [kind |-> "refused", true |-> no])
           /\ UNCHANGED job
        \/ /\ ~no
           /\ ~world.reg /\ from.chg # <<>>
           /\ Reply(d, s, [kind |-> "silent"])
           /\ UNCHANGED job
        \/ /\ ~no
           /\ world.reg \/ from.chg = <<>>
           /\ job' = [job EXCEPT ![c] =
                [on |-> TRUE, d |-> d, s |-> s, i |-> 1, mark |-> from.mark, chg |-> from.chg,
                 tabs |-> tabs, acc |-> <<>>,
                 room |-> IF s # 0 /\ slot[d][s].own > 0 THEN Room - OwnRows ELSE Room]]
           /\ slot' = IF s = 0 THEN slot ELSE [slot EXCEPT ![d][s].st = "work"]
     /\ UNCHANGED <<now, cloud, cclk, tx, world, copy, dclk, due, cnt, g>>

TooFar(t, c) == L(t) > (ContWall(c) + Ahead) * W + W \div 2

\* The judgment about one change by the entry as it stands. `write` says whether
\* the cloud has something to store. `no` holds the refused fields.
\*
\* A change of a deleted entry is void, and the person hears of it, unless the
\* change deletes the entry too. A field with the time that the entry holds is a
\* repeated one, which the cloud took before the deletion.
Judgment(c, ch, tabs, d) ==
  LET e     == cloud[ch.k]
      sent  == {f \in Fields : ch.f[f].at # 0}
      last  == MaxOf({ch.f[f].at : f \in sent})
      newer == {f \in sent : ch.f[f].at > e.f[f].at}
      void  == IF Mut = "deletedAll" THEN sent ELSE {f \in sent : ch.f[f].at # e.f[f].at}
      l     == Max(Max(cclk[c], Max(L(e.at), L(last))) + 1, ContWall(c) * W)
      at    == T(l, c)
      field(f) == IF f \notin newer THEN e.f[f]
                  ELSE [v |-> ch.f[f].v, at |-> ch.f[f].at]
      nothing == [write |-> FALSE, l |-> cclk[c]]
      keeps == [write |-> TRUE, l |-> l, sets |-> newer, res |-> "kept",
                new |-> [at |-> at, by |-> IF e.at = 0 THEN d ELSE e.by,
                         f |-> [f \in Fields |-> field(f)]]]
  IN IF TableOf(ch.k) \notin tabs
       THEN nothing @@ [res |-> "refused", code |-> "noCopy", no |-> sent, e |-> NoEntry]
     ELSE IF ~world.knows /\ \E f \in sent : WriteOf(ch.f[f].v) \in NewWrites
       THEN nothing @@ [res |-> "later"]
     ELSE IF \E f \in sent : WriteOf(ch.f[f].v) \in BadWrites
       THEN nothing @@ [res |-> "refused", code |-> "invalid", no |-> sent, e |-> e]
     ELSE IF \E f \in sent : TooFar(ch.f[f].at, c)
       THEN nothing @@ [res |-> "clock", e |-> NoEntry,
                        now |-> IF Mut = "clockNow" THEN ContWall(c) * W
                                ELSE Max(ContWall(c) * W, L(e.at) + 1)]
     ELSE IF e.at = 0 /\ ~ch.added
       THEN nothing @@ [res |-> "refused", code |-> "missing", no |-> sent, e |-> NoEntry]
     ELSE IF e.at # 0 /\ Rule = "author" /\ e.by # d
       THEN nothing @@ [res |-> "refused", code |-> "author", no |-> sent, e |-> e]
     ELSE IF IsDeleted(e.f) /\ Del \notin sent /\ void # {} /\ Mut # "deletedKept"
       THEN nothing @@ [res |-> "refused", code |-> "deleted", no |-> void, e |-> e]
     ELSE IF Mut = "arrivalTime"
       THEN [keeps EXCEPT !.sets = sent,
               !.new.f = [f \in Fields |-> IF f \in sent THEN [v |-> ch.f[f].v, at |-> at] ELSE e.f[f]]]
     ELSE IF newer = {} THEN nothing @@ [res |-> "kept", e |-> e]
     ELSE keeps

Judge(c) ==
  LET j  == job[c]
      ch == j.chg[j.i]
      r  == Judgment(c, ch, j.tabs, j.d)
      sent == {f \in Fields : ch.f[f].at # 0}
      vs == {ch.f[f].v : f \in sent}
      no == IF r.res = "refused" THEN {ch.f[f].v : f \in r.no} ELSE {}
      silent == /\ r.res = "kept" /\ IsDeleted(cloud[ch.k].f) /\ Del \notin sent
                /\ \E v \in vs : g.res[v] = "none"
      moves(res, ans) ==
        /\ job' = [job EXCEPT ![c].i = @ + 1, ![c].room = @ - 1, ![c].acc = Append(@, ans)]
        /\ g' = IF res \in {"kept", "refused"}
                THEN [g EXCEPT !.silent = @ \/ silent,
                               !.res = [v \in Vals |->
                                 IF v \in no THEN (IF @[v] = "none" THEN "refused" ELSE @[v])
                                 ELSE IF v \in vs THEN "kept" ELSE @[v]]]
                ELSE g
  IN /\ j.on /\ ~tx[c].on
     /\ j.i <= Len(j.chg) /\ j.room > 0
     /\ cclk' = [cclk EXCEPT ![c] = r.l]
     /\ IF ~r.write
          THEN moves(r.res, r) /\ UNCHANGED <<cloud, tx>>
        ELSE IF SplitJudge
          THEN /\ tx' = [tx EXCEPT ![c] = [on |-> TRUE, k |-> ch.k, read |-> cloud[ch.k].at,
                                           sets |-> r.sets, start |-> now, judges |-> TRUE,
                                           judged |-> vs, new |-> r.new]]
               /\ g' = [g EXCEPT !.silent = @ \/ silent]
               /\ UNCHANGED <<cloud, job>>
        ELSE /\ Committed(ch.k, r.new, r.sets, vs, silent)
             /\ job' = [job EXCEPT ![c].i = @ + 1, ![c].room = @ - 1,
                                   ![c].acc = Append(@, [res |-> "kept", e |-> r.new])]
             /\ UNCHANGED tx
     /\ UNCHANGED <<now, world, copy, dclk, slot, due, late, cnt>>

\* The database fails for one change, which goes on waiting.
JudgeLater(c) ==
  /\ job[c].on /\ ~tx[c].on
  /\ job[c].i <= Len(job[c].chg) /\ job[c].room > 0
  /\ cnt.fails < MaxFails
  /\ cnt' = [cnt EXCEPT !.fails = @ + 1]
  /\ job' = [job EXCEPT ![c].i = @ + 1, ![c].room = @ - 1, ![c].acc = Append(@, [res |-> "later"])]
  /\ UNCHANGED <<now, cloud, cclk, tx, world, copy, dclk, slot, due, late, g>>

\* The function stops, or its database fails. The computer learns nothing.
Die(c) ==
  LET j == job[c] IN
  /\ j.on
  /\ cnt.fails < MaxFails
  /\ cnt' = [cnt EXCEPT !.fails = @ + 1]
  /\ job' = [job EXCEPT ![c] = NoJob]
  /\ tx' = [tx EXCEPT ![c] = NoTx]
  /\ slot' = IF j.s = 0 THEN slot ELSE [slot EXCEPT ![j.d][j.s] = Idle]
  /\ due' = IF j.s = 0 THEN due ELSE [due EXCEPT ![j.d] = TRUE]
  /\ UNCHANGED <<now, cloud, cclk, world, copy, dclk, late, g>>

\* The shared part fails in the cloud, and the own rows still arrive.
PartFails(c) ==
  LET j == job[c] IN
  /\ j.on /\ j.s # 0
  /\ cnt.fails < MaxFails
  /\ cnt' = [cnt EXCEPT !.fails = @ + 1]
  /\ job' = [job EXCEPT ![c] = NoJob]
  /\ tx' = [tx EXCEPT ![c] = NoTx]
  /\ Reply(j.d, j.s, [kind |-> "error"])
  /\ UNCHANGED <<now, cloud, cclk, world, copy, dclk, due, late, g>>

Covered(seen, at) == at <= seen.f \/ at <= seen.n[Node(at)]

\* The ID of the stored data as the cloud tells it. 1 stands for data from before
\* there were IDs, which the cloud and the computer both call "first".
DataId(c) == IF Mut = "randomId" /\ world.data = 1 THEN 50 + c + cnt.w ELSE world.data

\* One table of the news. `acc` holds what the tables before it took. A mark
\* about other data counts as none, so every entry comes.
TableNews(c, t, mark, acc) ==
  LET seen == IF mark.d \in {0, DataId(c)} THEN mark ELSE EmptyTable
      lacking == {k \in KeysOf(t) : cloud[k].at # 0 /\ ~Covered(seen, cloud[k].at)}
      room  == Min(acc.room, Limit - Cardinality(acc.news))
      sent  == {k \in lacking : Cardinality({j \in lacking : cloud[j].at < cloud[k].at}) < room}
      cut   == sent # lacking
      last  == MaxOf({cloud[k].at : k \in sent})
      behind == Max(0, ContWall(c) - Behind) * W * 8
      reached == IF ~cut \/ Mut = "cutIgnored" THEN behind
                 ELSE IF sent = {} THEN seen.f ELSE Min(last, behind)
      floor == Max(reached, seen.f)
      newest(x) == IF Mut = "oneTime" THEN Max(last, seen.n[x])
                   ELSE Max(seen.n[x], MaxOf({cloud[k].at : k \in {y \in sent : Node(cloud[y].at) = x}}))
      next  == [d |-> DataId(c), f |-> floor, n |-> [x \in Cont |-> IF newest(x) > floor THEN newest(x) ELSE 0]]
  IN IF acc.more \/ room <= 0
     THEN [acc EXCEPT !.m[t] = mark, !.more = Mut # "roomSilent"]
     ELSE [news |-> acc.news \cup sent, room |-> acc.room - Cardinality(sent),
           more |-> cut, m |-> [acc.m EXCEPT ![t] = next]]

RECURSIVE NewsFrom(_, _, _, _)
NewsFrom(c, t, mark, acc) ==
  IF t > NumTables THEN acc
  ELSE NewsFrom(c, t + 1, mark,
         IF t \in world.marked THEN TableNews(c, t, mark[t], acc) ELSE acc)

\* One transaction reads the marks for computers and the entries.
News(c) ==
  LET j == job[c]
      r == NewsFrom(c, 1, j.mark.m, [news |-> {}, room |-> j.room, more |-> FALSE, m |-> EmptyMark])
      ans == IF ~world.reg THEN [kind |-> "silent"]
             ELSE IF world.marked = {} THEN [kind |-> "noTable"]
             ELSE [kind |-> "ok", data |-> DataId(c), gen |-> world.data,
                   other |-> {t \in Tables : j.mark.m[t].d \notin {0, DataId(c)}},
                   tabs |-> world.marked, acc |-> j.acc, more |-> r.more,
                   news |-> [k \in r.news |-> cloud[k]],
                   mark |-> [nul |-> FALSE, m |-> r.m]]
  IN /\ j.on /\ ~tx[c].on
     /\ j.i > Len(j.chg) \/ j.room <= 0
     /\ Reply(j.d, j.s, ans)
     /\ job' = [job EXCEPT ![c] = NoJob]
     /\ UNCHANGED <<now, cloud, cclk, tx, world, copy, dclk, due, late, cnt, g>>

-----------------------------------------------------------------------------
(* The computer takes an answer, whole or not at all *)

\* The cloud's entry, with the fields that still wait on top.
Lay(held, e, w, added) ==
  [has |-> TRUE, base |-> e.at, by |-> e.by, added |-> added, w |-> w,
   f |-> [f \in Fields |-> IF f \in w THEN held.f[f] ELSE e.f[f]]]

\* Give the sent fields that lie too far ahead new times, in their order. `given`
\* is the cloud's time for them, and fields of one write stay together.
RECURSIVE GiveTimes(_, _, _, _, _)
GiveTimes(d, held, ats, given, last) ==
  IF ats = {} THEN [e |-> held, last |-> last]
  ELSE LET at   == CHOOSE x \in ats : \A y \in ats : x <= y
           next == T(IF last = 0 THEN given ELSE Max(given, L(last) + 1), GivenNode(d))
           e    == [held EXCEPT !.f = [f \in Fields |->
                      IF f \in held.w /\ held.f[f].at = at THEN [held.f[f] EXCEPT !.at = next]
                      ELSE held.f[f]]]
       IN GiveTimes(d, e, ats \ {at}, given, next)

\* What one sent change became. `st` is the copy so far: [e, last, refs, moved].
TakeAnswer(d, st, ch, a) ==
  LET held == st.e[ch.k]
      sent == {f \in Fields : ch.f[f].at # 0}
      after == IF Mut = "endsAll" THEN {} ELSE {f \in held.w : held.f[f].at > ch.f[f].at}
      theirs == {held.f[f].at : f \in {x \in held.w \cap sent : held.f[x].at <= ch.f[x].at}}
      far  == {t \in theirs : L(t) > a.now + Ahead * W + W \div 2}
      ats  == IF far # {} THEN far ELSE {t \in theirs : L(t) > a.now}
      gave == GiveTimes(d, held, ats, a.now, st.last)
      told == IF a.res = "refused" THEN {ch.f[f].v : f \in (a.no \cap held.w) \ after} ELSE {}
      ended == [st EXCEPT !.moved = TRUE, !.refs = @ \cup told]
  IN IF sent \cap held.w = {} \/ a.res = "later" THEN st
     ELSE IF a.res = "clock"
       THEN [st EXCEPT !.moved = TRUE, !.e[ch.k] = gave.e, !.last = gave.last]
     ELSE IF a.e.at # 0
       THEN IF Mut = "refusalKeepsValue" /\ a.res = "refused"
            THEN [ended EXCEPT !.e[ch.k].w = after]
            ELSE [ended EXCEPT !.e[ch.k] = Lay(held, a.e, after, FALSE)]
     ELSE IF held.added /\ after # {} /\ a.code # "missing" THEN st
     ELSE [ended EXCEPT !.e[ch.k] =
             IF after = {} THEN NotHeld ELSE [held EXCEPT !.w = after, !.added = FALSE]]

RECURSIVE TakeAnswers(_, _, _, _, _, _)
TakeAnswers(d, st, chg, acc, tabs, i) ==
  IF i > Len(acc) THEN st
  ELSE TakeAnswers(d, IF TableOf(chg[i].k) \in tabs THEN TakeAnswer(d, st, chg[i], acc[i]) ELSE st,
                   chg, acc, tabs, i + 1)

ValsOf(d, tabs) == {v \in Vals : g.who[v][1] = d /\ TableOf(g.who[v][2]) \in tabs}

\* The code gives each copy a random ID. Here the ID only differs from the ones
\* that an answer can still name.
FreshId(d) == CHOOSE n \in 1..(Sessions + 1) : \A s \in Sess : slot[d][s].id # n

\* The copy leaves the computer, with everything that waits.
Removed(d, no) == copy' = [copy EXCEPT ![d] = NewCopy(FreshId(d), no)]

\* The sync goes on, or it ends. `putOff` says that the cloud left a change waiting.
Goes(d, s, cp, more, moved, tried, putOff, ghosts(_)) ==
  \E next \in Follows([slot[d][s] EXCEPT !.tried = tried], cp, more, moved) :
    /\ slot' = [slot EXCEPT ![d][s] = next]
    /\ g' = [ghosts(next) EXCEPT !.put[d] = @ \/ (next = Idle /\ putOff)]

Overtaken(cp, sl) == ~cp.mark.nul /\ cp.mark # sl.mark

\* The app's address answers 403. The computer does not ask which copy sent the
\* request. The person loses what waits in the copy that did.
LandRefusal(d, s) ==
  LET sl == slot[d][s]
      mine == sl.ans.true /\ sl.id = copy[d].id
  IN /\ sl.ans.kind = "refused" /\ world.signed[d]
     /\ slot' = [slot EXCEPT ![d][s] = Idle]
     /\ due' = [due EXCEPT ![d] = TRUE]
     /\ IF copy[d].no \/ Mut = "refusalIgnored" THEN UNCHANGED copy ELSE Removed(d, TRUE)
     /\ g' = [g EXCEPT !.lost[d] = TRUE,
                       !.gone = IF mine THEN @ \cup ValsOf(d, Tables) ELSE @]

LandAnswer(d, s) ==
  LET sl  == slot[d][s]
      cp  == copy[d]
      a   == sl.ans
      dropped == Tables \ a.tabs
      \* The tables whose data was deleted. The computer compares the ID with the
      \* one of its entries. A cloud that compares the mark alone ("markAlone")
      \* does not see a copy whose mark went with an update of the app.
      other == {t \in a.tabs : cp.data[t] \notin {0, a.data}}
      ended == IF Mut = "ignoresData" THEN {} ELSE IF Mut = "markAlone" THEN a.other ELSE other
      keeps(k) == /\ TableOf(k) \in a.tabs
                  /\ TableOf(k) \notin ended \/ (cp.e[k].w # {} /\ Mut # "dataDropsWaiting")
      kept == [k \in Keys |-> IF keeps(k) THEN cp.e[k] ELSE NotHeld]
      refs == {v \in cp.refs : TableOf(g.who[v][2]) \in a.tabs}
      st   == TakeAnswers(d, [e |-> kept, last |-> cp.last, refs |-> refs, moved |-> FALSE],
                          sl.chg, a.acc, a.tabs, 1)
      e    == [k \in Keys |-> IF k \in DOMAIN a.news
                              THEN Lay(st.e[k], a.news[k], st.e[k].w, st.e[k].added) ELSE st.e[k]]
      new  == [cp EXCEPT !.e = e, !.last = st.last, !.refs = st.refs, !.no = FALSE,
                         !.open = a.tabs,
                         !.data = [t \in Tables |-> IF t \in a.tabs THEN a.data ELSE 0],
                         !.mark = IF Mut = "keepsOldMark" /\ other # {} THEN @
                                  ELSE IF cp.mark = sl.mark \/ Mut = "noOvertaken" THEN a.mark ELSE @]
      over  == Overtaken(cp, sl) /\ Mut # "noOvertaken"
      after == IF over THEN cp ELSE new
      \* A sent change that has a new time, or that the cloud put off, waits on.
      waitsOn == \E i \in 1..Len(a.acc) :
                   /\ TableOf(sl.chg[i].k) \in a.tabs
                   /\ a.acc[i].res \in {"clock", "later"}
                   /\ \E f \in new.e[sl.chg[i].k].w : sl.chg[i].f[f].at # 0
      more  == IF over THEN Mut # "overtakenEnds"
               ELSE IF Mut = "untilNothingWaits" THEN a.more \/ Waiting(new) # {}
               ELSE a.more \/ (sl.rest /\ Mut # "restForgotten") \/ waitsOn
      putOff == {sl.chg[i].k : i \in {x \in 1..Len(a.acc) : a.acc[x].res = "later"}}
      later == putOff # {}
      tried == IF over THEN sl.tried ELSE sl.tried \cup putOff
      \* Other changes wait that this sync has not tried yet.
      moved == \/ over \/ st.moved \/ DOMAIN a.news # {}
               \/ tried # sl.tried /\ (sl.rest \/ a.more) /\ Mut # "laterEnds"
      gone  == g.gone \cup IF over THEN {} ELSE ValsOf(d, dropped)
      lacks == \/ \E k \in Keys : TableOf(k) \in after.open /\ after.e[k].base < sl.goal[k]
               \/ \E v \in sl.gw : g.res[v] = "none" /\ v \notin gone /\ ~due[d]
      untried == \E v \in sl.gw : /\ g.res[v] = "none" /\ v \notin gone /\ ~due[d]
                                   /\ g.who[v][2] \notin tried
      ghosts(next) ==
        [g EXCEPT !.gone = gone, !.lost[d] = IF over THEN @ ELSE FALSE,
                  !.short = @ \/ (next = Idle /\ ((~later /\ lacks) \/ untried)),
                  !.gen[d] = IF over THEN @ ELSE [t \in Tables |-> IF t \in a.tabs THEN a.gen ELSE 0],
                  !.reloads = @ \/ /\ ~over
                                   /\ \/ \E t \in other : g.gen[d][t] = a.gen
                                      \/ /\ ~a.more /\ cp.mark = sl.mark
                                         /\ \E t \in a.tabs : new.mark.m[t].d # new.data[t],
                  !.extra = @ \/ (~over /\ next.st = "sent" /\ next.own = 0 /\ ~a.more /\ ~sl.rest
                                  /\ \A i \in 1..Len(a.acc) : a.acc[i].res \in {"kept", "refused"})]
  IN /\ a.kind = "ok" /\ sl.id = cp.id /\ (world.signed[d] \/ Mut = "lateFills")
     /\ copy' = [copy EXCEPT ![d] = after]
     /\ IF world.signed[d] THEN Goes(d, s, after, more, moved, tried, later, ghosts)
        ELSE slot' = [slot EXCEPT ![d][s] = Idle] /\ g' = ghosts(Idle)
     /\ UNCHANGED due

\* The installed version of the app marks no table, so the copy ends as well.
LandNoTable(d, s) ==
  LET sl == slot[d][s] IN
  /\ sl.ans.kind = "noTable" \/ (sl.ans.kind = "silent" /\ Mut = "silenceEnds")
  /\ sl.id = copy[d].id /\ ~Overtaken(copy[d], sl) /\ world.signed[d]
  /\ Removed(d, FALSE)
  /\ Goes(d, s, copy'[d], FALSE, FALSE, sl.tried, FALSE,
          LAMBDA next : IF sl.ans.kind = "noTable" THEN [g EXCEPT !.gone = @ \cup ValsOf(d, Tables)] ELSE g)
  /\ UNCHANGED due

\* An answer to an earlier copy, and one that says nothing about the copy.
LandNothing(d, s) ==
  LET sl == slot[d][s] IN
  /\ \/ sl.ans.kind = "silent" /\ Mut # "silenceEnds" /\ ~Overtaken(copy[d], sl)
     \/ sl.ans.kind \in {"ok", "noTable", "silent"} /\ sl.id # copy[d].id
  /\ world.signed[d]
  /\ Goes(d, s, copy[d], FALSE, FALSE, sl.tried, sl.ans.kind = "silent", LAMBDA next : g)
  /\ UNCHANGED <<copy, due>>

LandError(d, s) ==
  LET sl == slot[d][s] IN
  /\ sl.ans.kind = "error" /\ world.signed[d]
  /\ slot' = [slot EXCEPT ![d][s] = IF sl.own > 1 THEN [Alone(sl, sl.own - 1, FALSE) EXCEPT !.bad = TRUE]
                                   ELSE Idle]
  /\ due' = IF sl.own > 1 THEN due ELSE [due EXCEPT ![d] = TRUE]
  /\ UNCHANGED <<copy, g>>

\* A later answer made this one worthless, so the sync asks again.
LandOvertaken(d, s) ==
  LET sl == slot[d][s] IN
  /\ sl.ans.kind \in {"noTable", "silent"}
  /\ sl.id = copy[d].id /\ Overtaken(copy[d], sl) /\ world.signed[d]
  /\ Goes(d, s, copy[d], TRUE, TRUE, sl.tried, FALSE, LAMBDA next : g)
  /\ UNCHANGED <<copy, due>>

\* Nobody is signed in, so the answer changes nothing, whatever it says. What it
\* judged waits on, and the cloud takes the same change twice without harm.
LandClosed(d, s) ==
  /\ ~world.signed[d] /\ Mut # "lateFills"
  /\ slot' = [slot EXCEPT ![d][s] = Idle]
  /\ UNCHANGED <<copy, due, g>>

Land(d, s) ==
  /\ slot[d][s].st = "done"
  /\ \/ LandRefusal(d, s) \/ LandAnswer(d, s) \/ LandNoTable(d, s)
     \/ LandNothing(d, s) \/ LandOvertaken(d, s) \/ LandError(d, s)
     \/ LandClosed(d, s)
  /\ UNCHANGED <<now, cloud, cclk, tx, job, world, dclk, late, cnt>>

-----------------------------------------------------------------------------
(* The sign-in *)

\* What a closed copy holds: the entries with a waiting change, the list of refused
\* changes, which only holds values of the person, and no position, so the next
\* sign-in of the same person loads every entry again. The copy keeps its ID, and
\* the IDs of the data, which tell whether a waiting change is new.
Closed(cp) ==
  [cp EXCEPT !.mark = IF Mut = "closedKeepsMark" THEN @ ELSE NoMark,
             !.open = {}, !.refs = IF Mut = "closedDropsList" THEN {} ELSE @,
             !.e = [k \in Keys |-> IF @[k].w # {} THEN @[k] ELSE NotHeld]]

\* The sign-in ends. A copy without a waiting change and without a refused one goes
\* at once. Another one closes until the same person signs in. A sync under way
\* owes nothing. At a sign-out by the person, the page deletes the whole copy, which
\* `BrowserCopy.tla` holds.
EndSignIn(d) ==
  LET goes == (Waiting(copy[d]) = {} /\ copy[d].refs = {}) \/ Mut = "signOutDropsWaiting" IN
  /\ world.signed[d]
  /\ cnt.outs < MaxSignOuts
  /\ world' = [world EXCEPT !.signed[d] = FALSE]
  /\ cnt' = [cnt EXCEPT !.outs = @ + 1]
  /\ IF goes /\ Mut # "signOutLeaves"
       THEN /\ Removed(d, FALSE)
            /\ g' = [g EXCEPT !.gen[d] = [t \in Tables |-> 0]]
     ELSE IF Mut \in {"closedKeepsAll", "signOutLeaves"} THEN UNCHANGED <<copy, g>>
     ELSE /\ copy' = [copy EXCEPT ![d] = Closed(@)]
          /\ UNCHANGED g
  /\ slot' = [slot EXCEPT ![d] = [s \in Sess |->
       [@[s] EXCEPT !.goal = [k \in Keys |-> 0], !.gw = {}]]]
  /\ UNCHANGED <<now, cloud, cclk, tx, job, dclk, due, late>>

\* The same person signs in, which starts a sync.
SignIn(d) ==
  /\ ~world.signed[d]
  /\ world' = [world EXCEPT !.signed[d] = TRUE]
  /\ due' = [due EXCEPT ![d] = TRUE]
  /\ UNCHANGED <<now, cloud, cclk, tx, job, copy, dclk, slot, late, cnt, g>>

-----------------------------------------------------------------------------

Next ==
  \/ Tick
  \/ StartReinstall \/ EndReinstall \/ RenewData \/ DropTables \/ UpdateCloud
  \/ \E d \in Comp : EndSignIn(d) \/ SignIn(d)
  \/ \E t \in Tables : FlipMark(t)
  \/ \E d \in Comp : FlipAccess(d) \/ UpdateApp(d) \/ Restart(d)
  \/ \E d \in Comp, k \in Keys, f \in Fields : WriteHere(d, k, f)
  \/ \E c \in Cont, k \in Keys, f \in Fields : BrowserBegins(c, k, f)
  \/ \E d \in Comp, s \in Sess : StartSync(d, s) \/ OwnRound(d, s) \/ GiveUp(d, s) \/ RoundFails(d, s) \/ Land(d, s)
  \/ \E c \in Cont, d \in Comp, s \in 0..Sessions : Arrive(c, d, s)
  \/ \E c \in Cont : Commit(c) \/ Judge(c) \/ JudgeLater(c) \/ Die(c) \/ PartFails(c) \/ News(c)

Spec == Init /\ [][Next]_vars

\* A computer goes on with syncs, and each step of a sync that stays possible happens.
FairSpec ==
  /\ Spec
  /\ WF_vars(EndReinstall) /\ WF_vars(UpdateCloud)
  /\ \A d \in Comp : WF_vars(SignIn(d))
  /\ \A d \in Comp, s \in Sess :
       /\ WF_vars(StartSync(d, s)) /\ WF_vars(OwnRound(d, s)) /\ WF_vars(Land(d, s))
       /\ SF_vars(\E c \in Cont : Arrive(c, d, s))
  /\ \A c \in Cont : WF_vars(Commit(c)) /\ WF_vars(Judge(c)) /\ WF_vars(News(c))

-----------------------------------------------------------------------------
(* Rules *)

\* A mark that covers an entry of the cloud belongs to a copy that has the entry.
NoEntrySkipped ==
  \A d \in Comp, k \in Keys :
    LET cp == copy[d] e == cp.e[k] m == cp.mark.m[TableOf(k)] IN
    cloud[k].at # 0 /\ m.d = world.data /\ Covered(m, cloud[k].at)
      => /\ e.has /\ e.base = cloud[k].at
         /\ \A f \in Fields \ e.w : e.f[f] = cloud[k].f[f]

\* The cloud holds the latest accepted value of each field.
NoAcceptedLost == \A k \in Keys : cloud[k].f = g.top[k]

\* A change of a person waits until the cloud has judged it, unless the person
\* replaced it, or lost it with the app or the table.
NoWaitingLost ==
  \A v \in Vals :
    LET d == g.who[v][1] k == g.who[v][2] IN
    d # 0 /\ v \notin g.gone /\ g.res[v] = "none"
      => FieldOf(v) \in copy[d].e[k].w /\ copy[d].e[k].f[FieldOf(v)].v = v

\* A refused change waits for its answer, or stands on the list of refused changes.
RefusalTold ==
  \A v \in Vals :
    LET d == g.who[v][1] k == g.who[v][2] IN
    d # 0 /\ v \notin g.gone /\ g.res[v] = "refused"
      => \/ v \in copy[d].refs
         \/ FieldOf(v) \in copy[d].e[k].w /\ copy[d].e[k].f[FieldOf(v)].v = v

\* What does not wait comes from the cloud, so a refused value has left the entry.
\* A computer learns of deleted data only from an answer.
ShowsTheTruth ==
  \A d \in Comp, k \in Keys :
    LET e == copy[d].e[k] IN
    e.has /\ copy[d].data[TableOf(k)] = world.data => \/ e.w # {}
             \/ /\ e.base # 0 /\ cloud[k].at # 0
                /\ \A f \in Fields : e.f[f].v # 0 => g.res[e.f[f].v] = "kept"

\* A person can change a second field of a deleted entry while the cloud refuses the
\* first. The entry then keeps both values until the answer to the second one.
RefusedLeaves ==
  \A d \in Comp, k \in Keys :
    LET e == copy[d].e[k] IN
    (g.del # {} /\ e.w # {}) \/
    \A f \in Fields \ e.w : e.f[f].v # 0 => g.res[e.f[f].v] # "refused"

\* A change that arrives twice changes nothing.
RepeatChangesNothing == ~g.dup

\* A change wins over the value that the person saw.
NoWayBack ==
  \A k \in Keys, f \in Fields :
    \A v \in Vals :
      g.over[v] # 0 /\ g.res[v] = "kept" /\ v \notin g.del => cloud[k].f[f].v # g.over[v]

\* After an answer that refuses the app, the computer holds nothing.
NoCopyWithoutTheApp ==
  \A d \in Comp : g.lost[d] => \A k \in Keys : ~copy[d].e[k].has

\* After an answer about the new data, the copy shows no deleted value, apart from
\* an entry with a change that waits.
NoDeletedEntryShown ==
  \A d \in Comp, k \in Keys :
    LET e == copy[d].e[k] IN
    e.has /\ e.w = {} /\ copy[d].data[TableOf(k)] = world.data
      => \A f \in Fields : e.f[f].v \notin g.del

\* A deleted entry comes back only from a computer on which it still waits as a new one.
NoDeletedEntryReturns == ~g.back

\* A copy loads its entries again only after somebody deleted the data.
ReloadsOnce == ~g.reloads

\* Without a sign-in, a copy holds of the entries only the ones with a waiting
\* change, and its list of refused changes names only values of the person.
ClosedHoldsOwnChanges ==
  \A d \in Comp : ~world.signed[d] =>
    /\ \A v \in copy[d].refs : g.who[v][1] = d
    /\ \A k \in Keys : copy[d].e[k].has => copy[d].e[k].w # {}

\* A change of an entry that somebody deleted counts as kept only when the cloud
\* had taken it before the deletion. Any other one goes on the person's list, by
\* `RefusalTold`.
NoSilentDeletion == ~g.silent

\* The cloud's entry holds no value that the list of refused changes names.
ToldOnlyOfLoss ==
  \A d \in Comp : \A v \in copy[d].refs : cloud[g.who[v][2]].f[FieldOf(v)].v # v

\* A sync that ends brings everything that the cloud held, and sends everything
\* that waited, at its start. A change that the cloud could not judge is left out.
SyncBringsAll == ~g.short

\* A sync that has sent all that waited when it asked, and that has an answer to
\* each change and all news, never goes on for a later write alone.
NoLoopForLaterWrites == ~g.extra

\* The loop at the end never goes on once all that waited at the start of the sync
\* has its judgment, unless the cloud has more news. The protocol breaks this rule
\* in three cases, and an app that writes without a pause then keeps the sync going.
LoopEndsWithItsStart ==
  \A d \in Comp, s \in Sess :
    LET sl == slot[d][s] a == sl.ans IN
    /\ sl.st = "done" /\ sl.own = 0 /\ a.kind = "ok"
    /\ sl.id = copy[d].id /\ ~Overtaken(copy[d], sl)
    /\ \A v \in sl.gw : g.res[v] # "none" \/ v \in g.gone
    => \/ a.more
       \/ \A i \in 1..Len(a.acc) : a.acc[i].res = "later"
       \/ ~sl.rest /\ \A i \in 1..Len(a.acc) :
            a.acc[i].res \in {"clock", "later"}
              => \A f \in copy[d].e[sl.chg[i].k].w : sl.chg[i].f[f].at = 0

\* A waiting change always has a sync to go with: one that starts soon, or the one
\* under way that has met the change or still asks. Only a change that the cloud
\* put off, or a cloud without an answer, waits for a sync that something else starts.
NoWriteForgotten ==
  \A d \in Comp : \A v \in WaitingVals(copy[d]) :
    \/ due[d] \/ g.put[d] \/ ~world.signed[d]
    \/ \E s \in Sess : LET sl == slot[d][s] IN
                       sl.st # "idle" /\ (v \in sl.asked \/ sl.more \/ sl.bad)

\* The own rows of a sync never end, and the shared entries still travel.
EntriesTravel ==
  \A v \in Vals : (\E d \in Comp : v \in WaitingVals(copy[d])) ~> (g.res[v] # "none" \/ v \in g.gone)

\* Every computer ends with the cloud's entries of the marked tables, and a
\* person without the app with none.
Settled ==
  \A d \in Comp, k \in Keys :
    LET e == copy[d].e[k] IN
    IF ~world.signed[d] THEN Waiting(copy[d]) = {} => ~e.has
    ELSE IF world.allowed[d] /\ TableOf(k) \in world.marked
    THEN /\ e.w = {}
         /\ e.has = (cloud[k].at # 0)
         /\ e.f = cloud[k].f
    ELSE ~e.has
Settles == <>[]Settled

-----------------------------------------------------------------------------
(* Witnesses: each names something that a model must be able to reach, so its *)
(* model fails.                                                              *)

NeverRefused == \A d \in Comp : copy[d].refs = {}
NeverOvertaken ==
  \A d \in Comp, s \in Sess :
    LET sl == slot[d][s] IN
    ~(sl.st = "done" /\ sl.ans.kind = "ok" /\ sl.id = copy[d].id /\ Overtaken(copy[d], sl))
NeverSilent ==
  \A d \in Comp, s \in Sess :
    ~(slot[d][s].st = "done" /\ slot[d][s].ans.kind = "silent" /\ Waiting(copy[d]) # {})
NeverGivenTime == \A d \in Comp : copy[d].last = 0
NeverRepeated ==
  \A c \in Cont : ~(job[c].on /\ job[c].i <= Len(job[c].chg) /\
    \E f \in Fields : job[c].chg[job[c].i].f[f].at # 0 /\ g.res[job[c].chg[job[c].i].f[f].v] = "kept")
NeverToldOfDeletion ==
  \A d \in Comp : \A v \in copy[d].refs : ~IsDeleted(cloud[g.who[v][2]].f)
NeverDeletedRepeat ==
  \A c \in Cont : ~(job[c].on /\ job[c].i <= Len(job[c].chg) /\ LET ch == job[c].chg[job[c].i] IN
    /\ IsDeleted(cloud[ch.k].f) /\ (Del = 0 \/ ch.f[Del].at = 0)
    /\ \E f \in Fields : ch.f[f].at # 0 /\ ch.f[f].at = cloud[ch.k].f[f].at)
NeverClosedWithOthers ==
  \A d \in Comp : ~(~world.signed[d] /\ Waiting(copy[d]) # {} /\ \E k \in Keys : cloud[k].at # 0 /\ ~copy[d].e[k].has)
NeverClosedWithList == \A d \in Comp : ~(~world.signed[d] /\ copy[d].refs # {})
NeverConflict == \A c \in Cont : ~(tx[c].on /\ cloud[tx[c].k].at # tx[c].read)
=============================================================================
