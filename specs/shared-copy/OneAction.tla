----------------------------- MODULE OneAction -----------------------------
(***************************************************************************)
(* One change of a person and the entries that belong together. A comment  *)
(* belongs to a task, and Starkeep numbers the tasks. The cloud finishes    *)
(* the whole action when it stores the one change: a deleted task takes its *)
(* comments along, and a new task gets its number (STA-679).                *)
(*                                                                          *)
(* SharedCopy.tla models how one set of entries travels, and its entries    *)
(* know nothing of each other. This module keeps that protocol small: an    *)
(* entry has one value and its deletion, each with a time, and the later    *)
(* time wins. Two people have a copy each, and an app's server writes       *)
(* beside them without a copy.                                              *)
(*                                                                          *)
(* A transaction of the cloud reads at its start. At its end it meets       *)
(* another one only on a row that both write, on a number that both give,   *)
(* and on a row that it locks (`Lock`).                                     *)
(***************************************************************************)
EXTENDS Integers, Sequences, FiniteSets, TLC

CONSTANTS
  NumTasks,
  NumComments,  \* all of them belong to task 1. Odd ones are by person 1, even ones by person 2
  Stored,       \* the entries that the cloud and both copies hold at the start
  Old,          \* the stored tasks without a number, from before the app declared numbers
  MaxWrites,    \* writes of people, in a copy and through the app's server together
  MaxServer,    \* how many of them go through the app's server
  MaxFails,     \* requests whose answer gets lost. Such a request can still arrive, at any time
  MaxAccess,    \* how often a person is set to reading alone, or back
  Split,        \* a transaction has a start and an end, so two can overlap
  Lock,         \* what a lock on the task does: "none", "reads" or "both" (see Meets)
  Batches,      \* a deletion marks one comment in a transaction of its own, while two or more remain
  Cuts,         \* an answer can leave the news out, for lack of room
  Mut           \* the rule that a failing model takes out, or "none"

People   == 1..2
Tasks    == 1..NumTasks
Comments == (NumTasks + 1)..(NumTasks + NumComments)
Entries  == Tasks \cup Comments
Slots    == 1..5                    \* two requests of each person, and the app's server
Server   == 5
PersonOf(s) == ((s - 1) \div 2) + 1
Author(c) == ((c - NumTasks - 1) % 2) + 1
Parent   == 1

VARIABLES
  cloud,  \* each entry. `ver` orders the commits, and `lk` counts the locks of an entry
  copy,   \* each person's copy. `w` holds the times of the fields that wait
  slot,   \* each request, and the transaction that judges its next change
  may,    \* whether each person may write
  cnt,
  g       \* what the rules need to know, and no code knows

vars == <<cloud, copy, slot, may, cnt, g>>

Max(a, b) == IF a > b THEN a ELSE b

\* The write with the number v has the time 2v. What the cloud marks by itself
\* gets an odd time, after each write so far.
TimeOf(v) == 2 * v
Now == 2 * cnt.w + 1

NoRow   == [there |-> FALSE, del |-> FALSE, val |-> 0, dt |-> 0, num |-> 0, ver |-> 0, lk |-> 0]
NoWait  == [add |-> FALSE, val |-> 0, dt |-> 0]
NoRows  == [e \in Entries |-> NoRow]
NoNews  == [has |-> FALSE, rows |-> NoRows, mark |-> 0]
Free    == [st |-> "free", live |-> FALSE, q |-> <<>>, ans |-> <<>>, snap |-> NoRows, rest |-> FALSE, news |-> NoNews]

FirstRow(e) ==
  IF e \notin Stored THEN NoRow
  ELSE [NoRow EXCEPT !.there = TRUE, !.num = IF e \in Tasks \ Old THEN e ELSE 0]

Init ==
  /\ cloud = [e \in Entries |-> FirstRow(e)]
  /\ copy = [p \in People |-> [row  |-> [e \in Entries |-> FirstRow(e)],
                               w    |-> [e \in Entries |-> NoWait],
                               mark |-> 0,
                               told |-> {}]]
  /\ slot = [s \in Slots |-> Free]
  /\ may = [p \in People |-> TRUE]
  /\ cnt = [w |-> 0, server |-> 0, fails |-> 0, access |-> 0, seq |-> 0]
  /\ g = [used    |-> Stored,                         \* entries that somebody has added
          dels    |-> {},                             \* entries that a person deleted
          early   |-> {},                             \* comments that arrived before their task
          dropped |-> {},                             \* comments that the cloud refused for their task
          went    |-> [c \in Comments |-> 0],         \* when a comment went along with the task
          hid     |-> [p \in People |-> 0],           \* when a person deleted the task in the copy
          num     |-> [t \in Tasks |-> FirstRow(t).num]]

-----------------------------------------------------------------------------
(* What a copy shows, and what a person does there *)

Gone(row) == row.there /\ row.del
Lives(row) == row.there /\ ~row.del

\* The reading of a copy leaves out what belongs to a deleted entry.
Shows(p, e) ==
  /\ Lives(copy[p].row[e])
  /\ Mut = "readsTable" \/ e \in Tasks \/ ~Gone(copy[p].row[Parent])

Waits(p, e) == copy[p].w[e] # NoWait
ServerWrites == IF slot[Server].st = "free" THEN 0 ELSE 1
CanWrite == cnt.w + ServerWrites < MaxWrites

\* A person adds an entry, changes it, or adds it again after its deletion.
PutHere(p, e) ==
  LET r == copy[p].row[e]
      t == TimeOf(cnt.w + 1)
      starts == ~Lives(r)
  IN
  /\ CanWrite
  /\ IF e \in Tasks THEN r.there \/ e \notin g.used
     ELSE Author(e) = p /\ Lives(copy[p].row[Parent])
  /\ copy' = [copy EXCEPT
       ![p].row[e] = [r EXCEPT !.there = TRUE, !.del = FALSE, !.val = t, !.dt = IF starts THEN t ELSE @],
       ![p].w[e] = [add |-> @.add \/ ~r.there, val |-> t, dt |-> IF starts THEN t ELSE @.dt]]
  /\ cnt' = [cnt EXCEPT !.w = @ + 1]
  /\ g' = [g EXCEPT !.used = @ \cup {e}]
  /\ UNCHANGED <<cloud, slot, may>>

\* The copy marks the task alone, as one waiting change.
DeleteHere(p, e) ==
  LET t == TimeOf(cnt.w + 1)
      along(c) == Mut = "copyMarksParts" /\ e = Parent /\ c \in Comments
      row(x) == IF x = e THEN [copy[p].row[x] EXCEPT !.del = TRUE, !.dt = t]
                ELSE IF along(x) /\ copy[p].row[x].there THEN [copy[p].row[x] EXCEPT !.del = TRUE]
                ELSE copy[p].row[x]
  IN
  /\ CanWrite
  /\ Shows(p, e)
  /\ e \in Tasks \/ Author(e) = p
  /\ copy' = [copy EXCEPT ![p].row = [x \in Entries |-> row(x)], ![p].w[e].dt = t]
  /\ cnt' = [cnt EXCEPT !.w = @ + 1]
  /\ g' = [g EXCEPT !.dels = @ \cup {e}, !.hid[p] = IF e = Parent THEN t ELSE @]
  /\ UNCHANGED <<cloud, slot, may>>

SetAccess(p) ==
  /\ cnt.access < MaxAccess
  /\ may' = [may EXCEPT ![p] = ~@]
  /\ cnt' = [cnt EXCEPT !.access = @ + 1]
  /\ UNCHANGED <<cloud, copy, slot, g>>

-----------------------------------------------------------------------------
(* One change in one transaction of the cloud *)

Merge(h, ch) ==
  [h EXCEPT !.there = TRUE,
            !.val = Max(h.val, ch.val),
            !.del = IF ch.dt > h.dt THEN ch.del ELSE @,
            !.dt  = Max(h.dt, ch.dt)]

NothingDone(h) ==
  [res |-> "kept", ref |-> {}, code |-> "", row |-> h, writes |-> FALSE, parts |-> {}, whole |-> TRUE,
   lock |-> FALSE, numbers |-> FALSE, early |-> FALSE, late |-> FALSE]

Refused(h, fields, code) ==
  [NothingDone(h) EXCEPT !.res = "refused", !.ref = fields, !.code = code]

Highest(rows) ==
  LET has == {rows[t].num : t \in {t \in Tasks : rows[t].there /\ (Mut = "skipsDeleted" => ~rows[t].del)}}
  IN IF has = {} THEN 0 ELSE CHOOSE n \in has : \A m \in has : m <= n

LiveParts(rows) == {c \in Comments : Lives(rows[c])}

\* What the transaction that read `rows` does with the change of a person.
Judgment(rows, ch, allowed) ==
  LET e       == ch.e
      h       == rows[e]
      parent  == rows[Parent]
      sent    == (IF ch.val > 0 THEN {"val"} ELSE {}) \cup (IF ch.dt > 0 THEN {"dt"} ELSE {})
      deletes == ch.dt > 0 /\ ch.del
      returns == ch.dt > h.dt /\ ~ch.del
      same    == {f \in sent : (f = "val" /\ ch.val = h.val) \/ (f = "dt" /\ ch.dt = h.dt)}
      fresh   == sent \ same
      new     == Merge(h, ch)
      child   == e \in Comments /\ ~new.del
      orphan  == child /\ ~parent.there
      late    == child /\ (Gone(parent) \/ (Mut = "missingIsDeleted" /\ orphan))
      numbers == e \in Tasks /\ ~new.del /\ (h.num = 0 \/ (Mut = "numbersAgain" /\ h.del))
      parts   == IF e = Parent /\ new.del /\ (Mut = "updatesAlone" => h.there) THEN LiveParts(rows) ELSE {}
      \* A very large task: some parts go first, and the same change comes up again.
      first   == IF Batches /\ Cardinality(parts) > 1 THEN {CHOOSE c \in parts : TRUE} ELSE {}
  IN
  \* A change that the cloud had taken arrives again, because its answer got lost.
  IF h.there /\ fresh = {} THEN NothingDone(h)
  ELSE IF ~allowed THEN Refused(h, fresh, "read-only")
  ELSE IF ~h.there /\ ~ch.add THEN Refused(h, fresh, "missing")
  ELSE IF Gone(h) /\ ~deletes /\ ~returns THEN Refused(h, fresh, "after-deletion")
  ELSE IF h.there /\ new = h THEN NothingDone(h)
  ELSE IF late THEN
    IF Mut = "saysKept" THEN [NothingDone(h) EXCEPT !.late = TRUE]
    ELSE [Refused(h, fresh, "parent-deleted") EXCEPT !.late = TRUE, !.early = orphan]
  ELSE IF first # {} THEN [NothingDone(h) EXCEPT !.parts = first, !.whole = FALSE]
  ELSE [NothingDone(h) EXCEPT
          !.row = [new EXCEPT !.num = IF numbers THEN Highest(rows) + 1 ELSE @],
          !.writes = TRUE, !.parts = parts, !.early = orphan, !.numbers = numbers,
          !.lock = child /\ parent.there /\ Lock # "none"]

Changes(a) == a.writes \/ a.parts # {}

\* Whether the end of the transaction fails, because another one changed what it
\* read. A lock "reads" makes the comment fail after the deletion. A lock "both"
\* also makes the deletion fail after the comment.
Meets(rows, ch, a) ==
  \/ a.writes /\ cloud[ch.e].ver # rows[ch.e].ver
  \/ \E c \in a.parts : cloud[c].ver # rows[c].ver
  \/ a.lock /\ cloud[Parent].ver # rows[Parent].ver
  \/ a.writes /\ ch.e \in Tasks /\ cloud[ch.e].lk # rows[ch.e].lk
  \/ /\ a.numbers /\ Mut # "noIndex"
     /\ \E t \in Tasks \ {ch.e} :
          cloud[t].num = a.row.num /\ (Mut = "skipsDeleted" => ~cloud[t].del)

SomebodyReads(s) == \E x \in Slots \ {s} : slot[x].st = "judging"

\* The cloud after the transaction. A part that goes along gets a time of its own.
After(s, ch, a) ==
  LET ver  == cnt.seq + 1
      back == Mut = "partsComeBack" /\ ch.e = Parent /\ a.writes /\ cloud[Parent].del /\ ~a.row.del
      locks == a.lock /\ Lock = "both" /\ SomebodyReads(s)
  IN [x \in Entries |->
       IF a.writes /\ x = ch.e THEN [a.row EXCEPT !.ver = ver, !.lk = cloud[x].lk]
       ELSE IF x \in a.parts THEN [cloud[x] EXCEPT !.del = TRUE, !.dt = Now, !.ver = ver]
       ELSE IF back /\ x \in Comments /\ Gone(cloud[x]) THEN [cloud[x] EXCEPT !.del = FALSE, !.dt = Now, !.ver = ver]
       ELSE IF locks /\ x = Parent THEN [cloud[x] EXCEPT !.lk = @ + 1]
       ELSE cloud[x]]

Noted(ch, a, fromCopy) ==
  [g EXCEPT
    !.early = IF a.early THEN @ \cup {ch.e} ELSE @,
    !.dropped = IF a.late /\ fromCopy /\ ch.val > 0 THEN @ \cup {<<ch.e, ch.val>>} ELSE @,
    !.went = [c \in Comments |-> IF c \in a.parts THEN Now ELSE @[c]],
    !.num = [t \in Tasks |-> IF a.numbers /\ t = ch.e /\ @[t] = 0 THEN a.row.num ELSE @[t]]]

-----------------------------------------------------------------------------
(* A request of a copy *)

Waiting(p) == {e \in Entries : Waits(p, e)}
LastTime(p, e) == Max(copy[p].w[e].val, copy[p].w[e].dt)

\* The changes, by the time of the last edit of each entry.
RECURSIVE InOrder(_, _)
InOrder(p, S) ==
  IF S = {} THEN <<>>
  ELSE LET e == CHOOSE x \in S : \A y \in S : LastTime(p, x) <= LastTime(p, y)
           w == copy[p].w[e]
       IN <<[e |-> e, add |-> w.add, val |-> w.val, dt |-> w.dt, del |-> copy[p].row[e].del]>>
          \o InOrder(p, S \ {e})

Ask(s) ==
  LET p == PersonOf(s) IN
  /\ s # Server /\ slot[s].st = "free"
  /\ \A x \in Slots \ {Server} : PersonOf(x) = p => ~slot[x].live
  /\ Waiting(p) # {} \/ copy[p].mark < cnt.seq
  \* Two free slots are alike.
  /\ \A x \in 1..(s - 1) : PersonOf(x) = p => slot[x].st # "free"
  /\ slot' = [slot EXCEPT ![s] = [Free EXCEPT !.st = "sent", !.live = TRUE, !.q = InOrder(p, Waiting(p))]]
  /\ UNCHANGED <<cloud, copy, may, cnt, g>>

\* The browser gives up. The request goes on, or never arrives, which is the
\* same as a request that stays under way.
GiveUp(s) ==
  /\ s # Server /\ slot[s].live /\ cnt.fails < MaxFails
  /\ slot' = [slot EXCEPT ![s] = IF slot[s].st = "done" THEN Free
                                 ELSE [slot[s] EXCEPT !.live = FALSE, !.ans = <<>>]]
  /\ cnt' = [cnt EXCEPT !.fails = @ + 1]
  /\ UNCHANGED <<cloud, copy, may, g>>

Begin(s) ==
  /\ Split /\ s # Server /\ slot[s].st = "sent" /\ slot[s].q # <<>> /\ ~slot[s].rest
  /\ slot' = [slot EXCEPT ![s].st = "judging", ![s].snap = cloud]
  /\ UNCHANGED <<cloud, copy, may, cnt, g>>

\* The next change of the request, and the answer with the whole entry.
Judge(s) ==
  LET rows == IF Split THEN slot[s].snap ELSE cloud
      ch   == Head(slot[s].q)
      a    == Judgment(rows, ch, may[PersonOf(s)])
      one  == [e |-> ch.e, val |-> ch.val, dt |-> ch.dt, ref |-> a.ref, code |-> a.code,
               row |-> [After(s, ch, a)[ch.e] EXCEPT !.lk = 0]]
      \* The deliberate error "partsLater" leaves the comments to a second transaction.
      rest == Mut = "partsLater" /\ ch.e = Parent /\ a.writes /\ a.row.del
      a2   == IF rest THEN [a EXCEPT !.parts = {}] ELSE a
      back == [slot[s] EXCEPT !.st = "sent", !.snap = NoRows]
  IN
  /\ s # Server /\ slot[s].q # <<>> /\ ~slot[s].rest
  /\ slot[s].st = (IF Split THEN "judging" ELSE "sent")
  /\ IF Changes(a) /\ Meets(rows, ch, a)
     THEN slot' = [slot EXCEPT ![s] = back] /\ UNCHANGED <<cloud, cnt, g>>
     ELSE /\ cloud' = IF Changes(a2) THEN After(s, ch, a2) ELSE cloud
          /\ cnt' = IF Changes(a2) THEN [cnt EXCEPT !.seq = @ + 1] ELSE cnt
          /\ g' = Noted(ch, a2, TRUE)
          /\ slot' = [slot EXCEPT ![s] =
               IF ~a.whole THEN back
               ELSE [back EXCEPT !.q = Tail(@), !.rest = rest,
                                 !.ans = IF slot[s].live THEN Append(@, one) ELSE @]]
  /\ UNCHANGED <<copy, may>>

PartsLater(s) ==
  /\ slot[s].rest
  /\ cloud' = [c \in Entries |-> IF c \in LiveParts(cloud) THEN [cloud[c] EXCEPT !.del = TRUE, !.dt = Now, !.ver = cnt.seq + 1]
                                 ELSE cloud[c]]
  /\ cnt' = [cnt EXCEPT !.seq = @ + 1]
  /\ slot' = [slot EXCEPT ![s].rest = FALSE]
  /\ UNCHANGED <<copy, may, g>>

\* After its changes, the request reads what the copy lacks, in a transaction of its own.
ReadNews(s) ==
  /\ s # Server /\ slot[s].st = "sent" /\ slot[s].q = <<>> /\ ~slot[s].rest
  /\ IF ~slot[s].live THEN slot' = [slot EXCEPT ![s] = Free]
     ELSE \E cut \in (IF Cuts THEN BOOLEAN ELSE {FALSE}) :
            slot' = [slot EXCEPT ![s].st = "done",
                       ![s].news = IF cut THEN NoNews
                                   ELSE [has |-> TRUE, mark |-> cnt.seq,
                                         rows |-> [e \in Entries |-> [cloud[e] EXCEPT !.lk = 0]]]]
  /\ UNCHANGED <<cloud, copy, may, cnt, g>>

\* The cloud's entry, with the fields that still wait over it.
Lay(here, row, w) ==
  [row EXCEPT !.val = IF w.val > 0 THEN here.val ELSE @,
              !.del = IF w.dt > 0 THEN here.del ELSE @,
              !.dt  = IF w.dt > 0 THEN here.dt ELSE @]

\* What the answer `a` makes of the entry and of its waiting change.
Taken(here, w, a) ==
  LET left == [add |-> FALSE, val |-> IF w.val > a.val THEN w.val ELSE 0, dt |-> IF w.dt > a.dt THEN w.dt ELSE 0]
      laid == Lay(here, a.row, left)
  IN
  IF a.row.there
  THEN [w |-> left, row |-> IF Mut = "sentFieldsAlone" THEN [laid EXCEPT !.num = here.num] ELSE laid]
  \* The cloud holds no entry, and the person has changed the new one since. The whole entry goes again.
  ELSE IF left # NoWait /\ w.add /\ a.code # "missing" THEN [w |-> w, row |-> here]
  ELSE IF left = NoWait THEN [w |-> NoWait, row |-> NoRow]
  ELSE [w |-> left, row |-> here]

ToldOf(w, a) ==
  (IF "val" \in a.ref /\ w.val = a.val THEN {[e |-> a.e, at |-> a.val, code |-> a.code]} ELSE {})
  \cup (IF "dt" \in a.ref /\ w.dt = a.dt THEN {[e |-> a.e, at |-> a.dt, code |-> a.code]} ELSE {})

Land(s) ==
  LET p    == PersonOf(s)
      c    == copy[p]
      ans  == {slot[s].ans[i] : i \in 1..Len(slot[s].ans)}
      news == slot[s].news
      of(e) == {a \in ans : a.e = e}
      step(e) == IF of(e) = {} THEN [w |-> c.w[e], row |-> c.row[e]]
                 ELSE Taken(c.row[e], c.w[e], CHOOSE a \in of(e) : TRUE)
      next(e) == IF news.has /\ news.rows[e].there /\ news.rows[e].ver > c.mark
                 THEN [step(e) EXCEPT !.row = Lay(@, news.rows[e], step(e).w)]
                 ELSE step(e)
  IN
  /\ s # Server /\ slot[s].st = "done"
  /\ copy' = [copy EXCEPT ![p] =
       [row  |-> [e \in Entries |-> next(e).row],
        w    |-> [e \in Entries |-> next(e).w],
        mark |-> IF news.has THEN news.mark ELSE @.mark,
        told |-> @.told \cup UNION {ToldOf(c.w[a.e], a) : a \in ans}]]
  /\ slot' = [slot EXCEPT ![s] = Free]
  /\ UNCHANGED <<cloud, may, cnt, g>>

-----------------------------------------------------------------------------
(* The app's server, which writes without a copy. The person gets the answer at once *)

ServerStarts(kind, e) ==
  /\ cnt.server < MaxServer /\ cnt.w < MaxWrites /\ slot[Server].st = "free"
  /\ IF kind = "delete" THEN Lives(cloud[e])
     ELSE IF e \in Tasks THEN cloud[e].there \/ e \notin g.used
     \* An app names a task that it has read.
     ELSE cloud[Parent].there /\ (cloud[e].there \/ e \notin g.used)
  /\ slot' = [slot EXCEPT ![Server] = [Free EXCEPT !.st = "judging", !.snap = cloud, !.q = <<[kind |-> kind, e |-> e]>>]]
  /\ cnt' = [cnt EXCEPT !.server = @ + 1]
  /\ g' = [g EXCEPT !.used = @ \cup {e}]
  /\ UNCHANGED <<cloud, copy, may>>

ServerAgain ==
  /\ slot[Server].st = "sent" /\ ~slot[Server].rest
  /\ slot' = [slot EXCEPT ![Server].st = "judging", ![Server].snap = cloud]
  /\ UNCHANGED <<cloud, copy, may, cnt, g>>

ServerEnds ==
  LET rows == IF Split THEN slot[Server].snap ELSE cloud
      op   == slot[Server].q[1]
      h    == rows[op.e]
      t    == TimeOf(cnt.w + 1)
      dels == op.kind = "delete"
      ch   == [e |-> op.e, add |-> ~dels, del |-> dels,
               val |-> IF dels THEN 0 ELSE t, dt |-> IF dels \/ ~Lives(h) THEN t ELSE 0]
      idle == dels /\ ~Lives(h)
      a    == Judgment(rows, ch, op.e \in Tasks \/ may[Author(op.e)])
      rest == Mut = "partsLater" /\ op.e = Parent /\ a.writes /\ a.row.del
      a2   == IF rest THEN [a EXCEPT !.parts = {}] ELSE a
      again == [slot[Server] EXCEPT !.st = "sent", !.snap = NoRows]
  IN
  /\ slot[Server].st = "judging"
  /\ IF idle \/ ~Changes(a)
     THEN slot' = [slot EXCEPT ![Server] = Free] /\ UNCHANGED <<cloud, cnt, g>>
     ELSE IF Meets(rows, ch, a)
     THEN slot' = [slot EXCEPT ![Server] = again] /\ UNCHANGED <<cloud, cnt, g>>
     ELSE /\ cloud' = After(Server, ch, a2)
          /\ cnt' = [cnt EXCEPT !.seq = @ + 1, !.w = IF a.whole THEN @ + 1 ELSE @]
          /\ g' = [Noted(ch, a2, FALSE) EXCEPT !.dels = IF dels THEN @ \cup {op.e} ELSE @]
          /\ slot' = [slot EXCEPT ![Server] = IF ~a.whole THEN again
                                              ELSE IF rest THEN [Free EXCEPT !.st = "sent", !.rest = TRUE]
                                              ELSE Free]
  /\ UNCHANGED <<copy, may>>

ServerRests ==
  /\ slot[Server].st = "sent" /\ slot[Server].q = <<>> /\ ~slot[Server].rest
  /\ slot' = [slot EXCEPT ![Server] = Free]
  /\ UNCHANGED <<cloud, copy, may, cnt, g>>

Next ==
  \/ \E p \in People : SetAccess(p) \/ \E e \in Entries : PutHere(p, e) \/ DeleteHere(p, e)
  \/ \E s \in Slots : Ask(s) \/ GiveUp(s) \/ Begin(s) \/ Judge(s) \/ PartsLater(s) \/ ReadNews(s) \/ Land(s)
  \/ \E e \in Entries : ServerStarts("put", e) \/ ServerStarts("delete", e)
  \/ (slot[Server].q # <<>> /\ ServerAgain) \/ ServerEnds \/ ServerRests

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Rules *)

\* No comment stands in the cloud without its deleted task.
PartsGoAlong == \A c \in Comments : ~(Lives(cloud[c]) /\ Gone(cloud[Parent]))

\* A comment that arrived before its task stays, unless somebody deleted the task or the comment.
EarlyPartStays ==
  \A c \in g.early : Parent \in g.dels \/ c \in g.dels \/ Lives(cloud[c])

\* The author of a comment that the cloud refused for its task finds it in the
\* list. Until then the comment waits. A comment that the cloud took after all needs no word.
LatePartTold ==
  \A d \in g.dropped :
    LET c == d[1]
        mine == copy[Author(c)]
    IN \/ mine.w[c] # NoWait
       \/ \E x \in mine.told : x.e = c /\ x.at >= d[2]
       \/ cloud[c].val >= d[2]

\* A copy that waits for nothing shows the entries of the cloud, so a refused
\* deletion brings back the task and each of its comments.
RefusalRestores ==
  \A p \in People :
    Waiting(p) = {} /\ copy[p].mark = cnt.seq =>
      \A e \in Entries :
        Shows(p, e) <=> Lives(cloud[e]) /\ (e \in Tasks \/ ~Gone(cloud[Parent]))

\* A copy shows no comment of a task that it holds as deleted.
HiddenWithTask == \A p \in People, c \in Comments : Shows(p, c) => ~Gone(copy[p].row[Parent])

\* A comment that went along comes back only when its author adds it again.
BackAlone ==
  \A c \in Comments :
    g.went[c] > 0 /\ Lives(cloud[c]) => cloud[c].dt > g.went[c] /\ cloud[c].dt % 2 = 0

OneNumber ==
  \A t, u \in Tasks : t # u /\ cloud[t].num # 0 => cloud[t].num # cloud[u].num

\* A number never changes, and no other task ever has it.
NumberStays ==
  \A t \in Tasks : g.num[t] # 0 =>
    cloud[t].num = g.num[t] /\ \A u \in Tasks \ {t} : cloud[u].num # g.num[t]

\* A task that the cloud kept has its number in the copy, also without any news.
NumberArrives ==
  \A p \in People, t \in Tasks :
    LET r == copy[p].row[t] IN
    Lives(r) /\ ~Waits(p, t) /\ (t \notin Stored \/ r.val > 0) => r.num # 0

\* Checked by the findings alone. A person deletes a task in the copy and adds it
\* again there, and the comments from before stay away.
BackAloneInCopy ==
  \A p \in People, c \in Comments :
    g.hid[p] > 0 /\ Shows(p, c) => copy[p].row[Parent].dt < g.hid[p] \/ copy[p].row[c].dt > g.hid[p]

\* Checked by the findings alone. The cloud holds no comment that its author's list names.
ToldOnlyOfLoss ==
  \A p \in People : \A x \in copy[p].told :
    ~(x.e \in Comments /\ cloud[x.e].val = x.at /\ Lives(cloud[x.e]))

-----------------------------------------------------------------------------
(* Histories that happen in the models. Each one must fail *)

\* A deletion takes along the comment of another person.
NeverPartGoes == \A c \in Comments : g.went[c] = 0 \/ Author(c) # 2
NeverEarlyPart == \A c \in g.early : ~(Lives(cloud[c]) /\ Lives(cloud[Parent]))
NeverLatePart == \A p \in People : \A x \in copy[p].told : x.code # "parent-deleted"
NeverRefusedDeletion ==
  \A p \in People : ~\E x \in copy[p].told :
    x.e = Parent /\ x.at = g.hid[p] /\ \E c \in Comments : Shows(p, c)
NeverHidden ==
  \A p \in People, c \in Comments : ~(Lives(copy[p].row[c]) /\ Gone(copy[p].row[Parent]))
NeverBack == ~\E c \in Comments : g.went[c] > 0 /\ Gone(cloud[c]) /\ Lives(cloud[Parent])
\* Two transactions read the same highest number.
NeverTwoNumbers ==
  ~\E s, x \in Slots : s # x /\ slot[s].st = "judging" /\ slot[x].st = "judging"
      /\ slot[s].snap = slot[x].snap /\ slot[s].q[1].e # slot[x].q[1].e
      /\ \A y \in {s, x} : slot[y].q[1].e \in Tasks /\ slot[y].snap[slot[y].q[1].e].num = 0
NeverAfterDeleted ==
  ~\E t, u \in Tasks : Gone(cloud[t]) /\ cloud[t].num # 0 /\ cloud[u].num = cloud[t].num + 1
NeverNumberWithoutNews ==
  ~\E p \in People, t \in Tasks : copy[p].row[t].num # 0 /\ copy[p].mark = 0 /\ t \notin Stored
NeverPartlyGone ==
  ~(Lives(cloud[Parent]) /\ \E c, d \in Comments : g.went[c] > 0 /\ Gone(cloud[c]) /\ Lives(cloud[d])
      /\ Parent \in g.dels)
=============================================================================
