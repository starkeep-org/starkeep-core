---------------------------- MODULE RepeatedRows ----------------------------
(***************************************************************************)
(* Rows that a device sends and the cloud does not keep, for one device    *)
(* and the rows of one or several authors.                                 *)
(*                                                                         *)
(* The device missed an edit. It holds the older version of a row, and the *)
(* cloud keeps the newer one, so the cloud's position never reaches the    *)
(* row. The device offers the row again in every round. Three things can   *)
(* go wrong. A sync that sends the row in every round never ends. A device *)
(* that stops sending keeps its new rows to itself. And a device that      *)
(* sends a newer row past a row that the cloud lacks hides the lacking row *)
(* for good, because the position then lies above it.                      *)
(*                                                                         *)
(* Modelled: rounds and syncs, pages, new rows at any time, other work     *)
(* that keeps a sync going, a file that never downloads, rounds that last  *)
(* longer than the rows wait, a cloud that refuses an author by name for a *)
(* while, a cloud that drops rows without a word, and a restart. "Check    *)
(* now" clears the memory of the device as a restart does.                 *)
(*                                                                         *)
(* Not modelled: repairs, lost answers, and single rounds outside a sync.  *)
(***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS
  MaxTime,     \* rows 1..MaxTime
  Writers,     \* the authors 1..Writers write the rows in turn
  Edited,      \* rows 1..Edited have a newer version in the cloud
  Limit,       \* rows per request (maxItems)
  MaxPulls,    \* rounds in which the cloud has something for the device
  FileStuck,   \* a file never downloads, so no sync finishes
  Slow,        \* a round can last longer than the rows wait
  MaxRefusals, \* how often the cloud starts to refuse author 1 by name
  MaxDrops,    \* pushes whose rows the cloud loses without a word
  MaxRestarts,
  Rule,        \* "stuck": the repeated rows wait, and a newer row goes out.
               \* "author": the guard before, which stops the author after
               \* three finished syncs. "loop": the same without a limit
               \* inside one sync
  Room,        \* when an author without a place keeps the sync going.
               \* "first": beside the first two shipments of a row.
               \* "any": beside any shipment
  WalkAfter,   \* syncs in vain before the device goes on behind a page
  WalkRefused, \* the device goes on behind a refused page as well
  VainLimit    \* rounds in a row that only repeat rows

VARIABLES
  top,         \* the device holds rows 1..top
  crow,        \* the rows that the cloud keeps under their author
  pc,
  tries,       \* per author: the last attempt (first = 0 is none)
  passed,      \* per author: how far this sync went on behind a stuck page
  high, prior, strikes, \* the guard before: the highest shipped positions
  waiting, finished,    \* what the last round tells the end of a sync
  pulls, pulled, refusing, refusals, drops, restarts,
  vain         \* rounds with rows since the last change of any kind

guard == <<high, prior, strikes>>
told  == <<waiting, finished>>
env   == <<pulls, pulled, refusing, refusals, drops, restarts>>
vars  == <<top, crow, pc, tries, passed, guard, told, env, vain>>

Syncs == 3 \* SYNCS_UNTIL_STUCK
Twice == 2 \* SHIPMENTS_OF_ONE_ROW

W == 1..Writers
Author(t) == ((t - 1) % Writers) + 1
Max(S) == IF S = {} THEN 0 ELSE CHOOSE x \in S : \A y \in S : y <= x
Min(S) == IF S = {} THEN 0 ELSE CHOOSE x \in S : \A y \in S : x <= y
Max2(x, y) == IF x > y THEN x ELSE y
Min2(x, y) == IF x < y THEN x ELSE y
First(S, n) == {t \in S : Cardinality({u \in S : u < t}) < n}
Of(S, w) == {t \in S : Author(t) = w}
Held == 1..Edited \* the cloud holds a newer version of these
Position(w) == Max(Of(crow, w))
None == [first |-> 0, newest |-> 0, times |-> 0, syncs |-> 0, unchanged |-> 0, answered |-> FALSE]
Zero == [w \in W |-> 0]

Init ==
  /\ top = Edited /\ crow = {} /\ pc = "idle"
  /\ tries = [w \in W |-> None] /\ passed = Zero
  /\ high = Zero /\ prior = Zero /\ strikes = Zero
  /\ waiting = {} /\ finished = FALSE
  /\ pulls = 0 /\ pulled = 0 /\ refusing = FALSE /\ refusals = 0 /\ drops = 0 /\ restarts = 0
  /\ vain = 0

Write ==
  /\ top < MaxTime /\ top' = top + 1 /\ vain' = 0
  /\ UNCHANGED <<crow, pc, tries, passed, guard, told, env>>

Start ==
  /\ pc = "idle" /\ pc' = "round"
  /\ tries' = [w \in W |-> [tries[w] EXCEPT !.times = 0]]
  /\ passed' = Zero /\ high' = Zero /\ waiting' = {} /\ finished' = FALSE
  /\ UNCHANGED <<top, crow, prior, strikes, env, vain>>

\* One round: the device's choice, the cloud's apply, and the device's saves.
\* The device knows the cloud's position from the answer before. `late` names
\* the authors whose wait ended while the round before ran.
Round ==
  /\ pc = "round"
  /\ \E late \in (IF Slow THEN SUBSET W ELSE {{}}) :
     LET Owed(w) == {t \in Of(1..top, w) : t > Max2(Position(w), passed[w])}
         owes   == {w \in W : Owed(w) # {}}
         Newest(w) == Max(Of(1..top, w))
         Same(w) == tries[w].first = Min(Owed(w)) /\ tries[w].newest = Newest(w)
         Rests(w) == Same(w) /\ tries[w].times >= Twice /\ w \notin late
         rest   == {w \in owes :
                      CASE Rule = "stuck" -> Rests(w) \/ (Same(w) /\ tries[w].unchanged >= Syncs)
                        [] Rule = "author" -> Rests(w) \/ strikes[w] >= Syncs
                        [] Rule = "loop" -> strikes[w] >= Syncs}
         may    == {t \in 1..top : Author(t) \in owes \ rest /\ t \in Owed(Author(t))}
         sent   == First(may, Limit)
         by     == {Author(t) : t \in sent}
         halted == IF refusing THEN by \cap {1} ELSE {}
     IN \E dropped \in (IF drops < MaxDrops /\ sent # {} THEN BOOLEAN ELSE {FALSE}) :
        LET took   == IF dropped THEN {} ELSE {t \in sent \ Held : Author(t) \notin halted}
            Tells(w) == w \notin halted \/ WalkRefused
            \* Behind a stuck page the attempt stays, and the walk goes on.
            walks  == {w \in by : passed[w] # 0 /\ Tells(w)}
            heads  == by \ walks
            Again(w) == passed[w] = 0 /\ tries[w].first = Min(Of(sent, w))
            Times(w) == IF Again(w) THEN Min2(tries[w].times + 1, Twice + 1) ELSE 1
            Vain(w) == IF Again(w) THEN tries[w].syncs ELSE 0
            goesOn == {w \in heads : /\ Rule = "stuck" /\ Tells(w) /\ Times(w) >= Twice
                                     /\ Vain(w) >= WalkAfter /\ Max(Of(sent, w)) < Newest(w)}
            holds  == IF Rule = "loop" THEN rest
                      ELSE rest \cup {w \in heads \ goesOn : Times(w) >= Twice}
            new    == \/ walks \cup goesOn # {}
                      \/ \E w \in heads \ halted : Times(w) < Twice \/ Rule = "loop"
            starts == Room = "any" \/ \E w \in heads : Times(w) <= Twice
            room   == sent # {} /\ starts /\ (owes \ by) \ holds # {}
            pull   == pulls > 0
            done   == /\ sent = may /\ holds = {} /\ halted = {} /\ ~FileStuck /\ pulls <= 1
        IN /\ crow' = crow \cup took
           /\ drops' = IF dropped THEN drops + 1 ELSE drops
           /\ pulls' = IF pull THEN pulls - 1 ELSE 0
           /\ passed' = [w \in W |-> IF w \in walks \cup goesOn THEN Max(Of(sent, w))
                                     ELSE IF w \in by THEN 0 ELSE passed[w]]
           /\ tries' = [w \in W |->
                IF w \in walks THEN [tries[w] EXCEPT !.newest = Newest(w)]
                ELSE IF w \in heads
                THEN [first |-> Min(Of(sent, w)), newest |-> Newest(w), times |-> Times(w),
                      syncs |-> Vain(w), answered |-> Tells(w),
                      unchanged |-> IF Again(w) /\ tries[w].newest = Newest(w)
                                    THEN tries[w].unchanged ELSE 0]
                ELSE tries[w]]
           /\ high' = [w \in W |-> Max2(high[w], Max(Of(sent, w)))]
           /\ waiting' = holds /\ finished' = done
           /\ pc' = IF done \/ ~(new \/ room \/ pull) THEN "end" ELSE "round"
           /\ vain' = IF took # {} THEN 0
                      ELSE IF sent # {} /\ halted = {} THEN Min2(vain + 1, VainLimit + 1)
                      ELSE vain
           /\ UNCHANGED <<top, prior, strikes, pulled, refusing, refusals, restarts>>

\* The end of sync(): each rule judges the rows of the sync once.
End ==
  /\ pc = "end" /\ pc' = "idle"
  /\ tries' = [w \in W |->
       LET last == tries[w]
       IN  IF last.first = 0 \/ Position(w) >= last.first \/ (last.times = 0 /\ w \notin waiting)
           THEN None
           ELSE IF last.times > 0 /\ last.answered
           THEN [last EXCEPT !.syncs = Min2(@ + 1, Syncs), !.unchanged = Min2(@ + 1, Syncs)]
           ELSE last]
  /\ LET judged == {w \in W : finished /\ high[w] # 0}
         over   == {w \in judged : Position(w) >= high[w]}
     IN  /\ prior' = [w \in W |-> IF w \in over THEN 0 ELSE IF w \in judged THEN high[w] ELSE prior[w]]
         /\ strikes' = [w \in W |-> IF w \in over THEN 0
                          ELSE IF w \notin judged THEN strikes[w]
                          ELSE IF prior[w] # 0 /\ high[w] <= prior[w] THEN Min2(strikes[w] + 1, Syncs)
                          ELSE 1]
  /\ UNCHANGED <<top, crow, passed, high, told, env, vain>>

\* The process stops at any point, or a check clears what the device counted.
Restart ==
  /\ restarts < MaxRestarts /\ restarts' = restarts + 1 /\ pc' = "idle"
  /\ tries' = [w \in W |-> None] /\ passed' = Zero
  /\ high' = Zero /\ prior' = Zero /\ strikes' = Zero /\ vain' = 0
  /\ UNCHANGED <<top, crow, told, pulls, pulled, refusing, refusals, drops>>

Arrive ==
  /\ pulled < MaxPulls /\ pulled' = pulled + 1 /\ pulls' = pulls + 1 /\ vain' = 0
  /\ UNCHANGED <<top, crow, pc, tries, passed, guard, told, refusing, refusals, drops, restarts>>
Refuse ==
  /\ ~refusing /\ refusals < MaxRefusals /\ refusals' = refusals + 1 /\ refusing' = TRUE
  /\ UNCHANGED <<top, crow, pc, tries, passed, guard, told, pulls, pulled, drops, restarts, vain>>
Heal ==
  /\ refusing /\ refusing' = FALSE /\ vain' = 0
  /\ UNCHANGED <<top, crow, pc, tries, passed, guard, told, pulls, pulled, refusals, drops, restarts>>

Sync == Start \/ Round \/ End
Next == Sync \/ Write \/ Restart \/ Arrive \/ Refuse \/ Heal

\* Syncs go on for ever, and the cloud takes the author's rows again some time.
Spec == Init /\ [][Next]_vars /\ WF_vars(Sync) /\ WF_vars(Heal)

TypeOK ==
  /\ top \in 0..MaxTime /\ crow \subseteq (1..top) \ Held
  /\ pc \in {"idle", "round", "end"} /\ waiting \subseteq W
  /\ passed \in [W -> 0..MaxTime] /\ strikes \in [W -> 0..Syncs]
  /\ \A w \in W : /\ tries[w].first \in 0..MaxTime /\ tries[w].newest \in 0..MaxTime
                  /\ tries[w].times \in 0..(Twice + 1)
                  /\ tries[w].unchanged <= tries[w].syncs /\ tries[w].syncs <= Syncs
  /\ vain \in 0..(VainLimit + 1)

\* The cloud's position lies above no row that the cloud lacks.
NoRowHidden == \A t \in 1..top : t \in crow \/ t \in Held \/ t > Position(Author(t))

\* Rounds that only repeat rows come to an end, until something changes.
VainRoundsEnd == vain <= VainLimit

\* Every new row reaches the cloud.
NewRowsArrive == <>[](\A t \in 1..top : t \in crow \/ t \in Held)
\* Every sync ends.
SyncsEnd == []<>(pc = "idle")

\* Witnesses: TLC must report each one violated.
WitnessWalk == ~ (\E w \in W : passed[w] # 0 /\ Position(w) > passed[w])
WitnessRest == ~ (pc = "end" /\ \E w \in waiting : tries[w].unchanged = Syncs /\ tries[w].times = 0)
=============================================================================
