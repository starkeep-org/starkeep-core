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
  Again,       \* behind a stuck page, a page that did not move the cloud's
               \* position goes out once more before the device goes on
  Counts,      \* the third sync in vain counts for an author ...
               \* "offered": when its newest row went out in that sync.
               \* "always": also without. "whole": no sync counts without,
               \* so the device never goes on behind a page
  OfferLimit,  \* syncs that send the same rows of an author in vain
  VainLimit    \* rounds in a row that only repeat rows

VARIABLES
  top,         \* the device holds rows 1..top
  crow,        \* the rows that the cloud keeps under their author
  pc,
  tries,       \* per author: the last attempt (first = 0 is none). `behind`
               \* is the last row sent behind a stuck page in this sync
  passed,      \* per author: how far this sync went on behind a stuck page
  high, prior, strikes, \* the guard before: the highest shipped positions
  waiting, finished,    \* what the last round tells the end of a sync
  pulls, pulled, refusing, refusals, drops, restarts,
  vain,        \* rounds with rows since the last change of any kind. Above the
               \* limit it goes back and forth: a round that changed no
               \* variable would read as no round, and hide a sync without end
  offers       \* per author: the syncs that sent its rows in vain since one
               \* of its rows landed on either side or a refusal ended

guard == <<high, prior, strikes>>
told  == <<waiting, finished>>
env   == <<pulls, pulled, refusing, refusals, drops, restarts>>
vars  == <<top, crow, pc, tries, passed, guard, told, env, vain, offers>>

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
None == [first |-> 0, newest |-> 0, times |-> 0, syncs |-> 0, unchanged |-> 0, answered |-> FALSE,
         behind |-> 0]
Zero == [w \in W |-> 0]

Init ==
  /\ top = Edited /\ crow = {} /\ pc = "idle"
  /\ tries = [w \in W |-> None] /\ passed = Zero
  /\ high = Zero /\ prior = Zero /\ strikes = Zero
  /\ waiting = {} /\ finished = FALSE
  /\ pulls = 0 /\ pulled = 0 /\ refusing = FALSE /\ refusals = 0 /\ drops = 0 /\ restarts = 0
  /\ vain = 0 /\ offers = Zero

Write ==
  /\ top < MaxTime /\ top' = top + 1 /\ vain' = 0
  /\ offers' = [offers EXCEPT ![Author(top + 1)] = 0]
  /\ UNCHANGED <<crow, pc, tries, passed, guard, told, env>>

Start ==
  /\ pc = "idle" /\ pc' = "round"
  /\ tries' = [w \in W |-> [tries[w] EXCEPT !.times = 0]]
  /\ passed' = Zero /\ high' = Zero /\ waiting' = {} /\ finished' = FALSE
  /\ UNCHANGED <<top, crow, prior, strikes, env, vain, offers>>

\* What the device sends in a round. It knows the cloud's position from the
\* answer before. `late` names the authors whose wait ended meanwhile. TLC
\* evaluates a value once when \E binds it, and a definition at each use.
Owed == [w \in W |-> {t \in Of(1..top, w) : t > Max2(Position(w), passed[w])}]
Newest == [w \in W |-> Max(Of(1..top, w))]
Resting(owed, newest, late) ==
  {w \in W : /\ owed[w] # {}
             /\ LET same  == tries[w].first = Min(owed[w]) /\ tries[w].newest = newest[w]
                    rests == same /\ tries[w].times >= Twice /\ w \notin late
                IN  CASE Rule = "stuck" -> rests \/ (same /\ tries[w].unchanged >= Syncs)
                      [] Rule = "author" -> rests \/ strikes[w] >= Syncs
                      [] Rule = "loop" -> strikes[w] >= Syncs}

\* What an answered shipment of `sent` means for each of its authors, when the
\* cloud keeps `took` of it.
Attempt(sent, newest, halted, took) ==
  [w \in W |->
    LET mine  == Of(sent, w)
        tells == w \notin halted \/ WalkRefused
        again == passed[w] = 0 /\ tries[w].first = Min(mine)
        times == IF again THEN Min2(tries[w].times + 1, Twice + 1) ELSE 1
        syncs == IF again THEN tries[w].syncs ELSE 0
    IN  CASE mine = {} -> [kind |-> "none", last |-> 0, try |-> tries[w]]
          \* Behind a stuck page the attempt stays. The walk goes on once the
          \* cloud's position moved, or once the page went out a second time.
          [] mine # {} /\ passed[w] # 0 /\ tells ->
               [kind |-> IF ~Again \/ Of(took, w) # {} \/ Max(mine) <= tries[w].behind
                         THEN "walks" ELSE "again",
                last |-> Max(mine), try |-> [tries[w] EXCEPT !.behind = Max(mine)]]
          [] OTHER ->
               [kind |-> IF times < Twice THEN "first"
                         ELSE IF /\ Rule = "stuck" /\ tells /\ syncs >= WalkAfter
                                 /\ Max(mine) < newest[w] THEN "walks"
                         ELSE "waits",
                last |-> Max(mine),
                try |-> [first |-> Min(mine), newest |-> newest[w], times |-> times,
                         syncs |-> syncs, answered |-> tells, behind |-> Max(mine),
                         unchanged |-> IF again /\ tries[w].newest = newest[w]
                                       THEN tries[w].unchanged ELSE 0]]]

\* One round: the device's choice, the cloud's apply, and the device's saves.
Round ==
  /\ pc = "round"
  /\ \E late \in (IF Slow THEN SUBSET W ELSE {{}}), owed \in {Owed}, newest \in {Newest} :
     \E rest \in {Resting(owed, newest, late)} :
     \E may \in {UNION {owed[w] : w \in W \ rest}} :
     \E sent \in {First(may, Limit)}, dropped \in (IF drops < MaxDrops THEN BOOLEAN ELSE {FALSE}) :
     \E by \in {{Author(t) : t \in sent}} :
     \E halted \in {IF refusing THEN by \cap {1} ELSE {}} :
     \E took \in {IF dropped THEN {} ELSE {t \in sent \ Held : Author(t) \notin halted}} :
     \E got \in {Attempt(sent, newest, halted, took)} :
        LET holds  == IF Rule = "loop" THEN rest ELSE rest \cup {w \in by : got[w].kind = "waits"}
            new    == \/ \E w \in by : got[w].kind \in {"walks", "again"}
                      \/ \E w \in by \ halted : got[w].kind = "first" \/ Rule = "loop"
            starts == Room = "any" \/ \E w \in by : got[w].try.times <= Twice
            room   == sent # {} /\ starts /\ \E w \in W \ (by \cup holds) : owed[w] # {}
            done   == /\ sent = may /\ (\A w \in by : got[w].kind # "again") /\ holds = {} /\ halted = {} /\ ~FileStuck /\ pulls <= 1
        IN /\ dropped => sent # {}
           /\ crow' = crow \cup took
           /\ drops' = IF dropped THEN drops + 1 ELSE drops
           /\ pulls' = IF pulls > 0 THEN pulls - 1 ELSE 0
           /\ passed' = [w \in W |-> IF got[w].kind = "walks" THEN got[w].last
                                     ELSE IF w \in by /\ got[w].kind # "again" THEN 0
                                     ELSE passed[w]]
           /\ tries' = [w \in W |-> got[w].try]
           /\ high' = [w \in W |-> Max2(high[w], got[w].last)]
           /\ waiting' = holds /\ finished' = done
           /\ pc' = IF done \/ ~(new \/ room \/ pulls > 0) THEN "end" ELSE "round"
           /\ vain' = IF took # {} THEN 0
                      ELSE IF sent # {} /\ halted = {}
                      THEN (IF vain > VainLimit + 1 THEN VainLimit + 1 ELSE vain + 1)
                      ELSE vain
           /\ offers' = [w \in W |-> IF Of(took, w) # {} THEN 0 ELSE offers[w]]
           /\ UNCHANGED <<top, prior, strikes, pulled, refusing, refusals, restarts>>

\* The end of sync(): each rule judges the rows of the sync once.
End ==
  /\ pc = "end" /\ pc' = "idle"
  /\ tries' = [w \in W |->
       LET last == tries[w]
       IN  IF last.first = 0 \/ Position(w) >= last.first \/ (last.times = 0 /\ w \notin waiting)
           THEN None
           ELSE IF last.times > 0 /\ last.answered
           THEN LET offered == Max2(passed[w], high[w]) >= last.newest
                IN  IF Counts = "whole" /\ ~offered THEN last
                    ELSE [last EXCEPT !.syncs = Min2(@ + 1, Syncs),
                            !.unchanged = Min2(@ + 1, IF offered \/ Counts = "always"
                                                      THEN Syncs ELSE Syncs - 1)]
           ELSE last]
  /\ offers' = [w \in W |-> IF ~refusing /\ tries[w].times > 0 /\ Position(w) < tries[w].first
                             THEN Min2(offers[w] + 1, OfferLimit + 1) ELSE offers[w]]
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
  /\ high' = Zero /\ prior' = Zero /\ strikes' = Zero /\ vain' = 0 /\ offers' = Zero
  /\ UNCHANGED <<top, crow, told, pulls, pulled, refusing, refusals, drops>>

Arrive ==
  /\ pulled < MaxPulls /\ pulled' = pulled + 1 /\ pulls' = pulls + 1 /\ vain' = 0
  /\ UNCHANGED <<top, crow, pc, tries, passed, guard, told, refusing, refusals, drops, restarts, offers>>
Refuse ==
  /\ ~refusing /\ refusals < MaxRefusals /\ refusals' = refusals + 1 /\ refusing' = TRUE
  /\ UNCHANGED <<top, crow, pc, tries, passed, guard, told, pulls, pulled, drops, restarts, vain, offers>>
Heal ==
  /\ refusing /\ refusing' = FALSE /\ vain' = 0 /\ offers' = Zero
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
                  /\ tries[w].times \in 0..(Twice + 1) /\ tries[w].behind \in 0..MaxTime
                  /\ tries[w].unchanged <= tries[w].syncs /\ tries[w].syncs <= Syncs
  /\ vain \in 0..(VainLimit + 2) /\ offers \in [W -> 0..(OfferLimit + 1)]

\* The cloud's position lies above no row that the cloud lacks.
NoRowHidden == \A t \in 1..top : t \in crow \/ t \in Held \/ t > Position(Author(t))

\* Rounds that only repeat rows come to an end, until something changes.
VainRoundsEnd == vain <= VainLimit

\* While no row of an author lands and the cloud refuses no author by name,
\* the device sends nothing more for the author after a bounded number of
\* syncs. Beside a refused author there is no bound: in slow rounds its rows
\* can take the last place of each sync.
OffersEnd == \A w \in W : offers[w] <= OfferLimit

\* Every new row reaches the cloud.
NewRowsArrive == <>[](\A t \in 1..top : t \in crow \/ t \in Held)
\* Every sync ends.
SyncsEnd == []<>(pc = "idle")

\* Witnesses: TLC must report each one violated.
WitnessWalk == ~ (\E w \in W : passed[w] # 0 /\ Position(w) >= passed[w])
WitnessRest == ~ (pc = "end" /\ \E w \in waiting : tries[w].unchanged = Syncs /\ tries[w].times = 0)
=============================================================================
