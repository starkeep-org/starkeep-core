---------------------------- MODULE RepeatedRows ----------------------------
(***************************************************************************)
(* Rows that a device sends and the cloud does not keep, for one device    *)
(* and the rows of one or several authors.                                 *)
(*                                                                         *)
(* The device missed an edit. It holds the older version of a row, and the *)
(* cloud keeps the newer one, so the cloud's position never reaches the    *)
(* row. The cloud answers the push with the newer version, and the device  *)
(* stores it. The cloud reports a position below the first version that    *)
(* found no place in the answer, and after a lost answer the device starts *)
(* once more at the first row of the push. A device can fail to store a    *)
(* version, and an older cloud returns none. The rows then stay stuck, and *)
(* three things can go wrong.                                              *)
(* A sync that sends the rows in every round never ends. A device that     *)
(* stops sending keeps its new rows to itself. And a device that sends a   *)
(* newer row past a row that the cloud lacks hides the lacking row for     *)
(* good, because the position then lies above it.                          *)
(*                                                                         *)
(* Modelled: rounds and syncs, pages, new rows at any time, other work     *)
(* that keeps a sync going, a file that never downloads, rounds that last  *)
(* longer than the rows wait, a cloud that refuses an author by name for a *)
(* while, a cloud that drops rows without a word, and a restart. "Check    *)
(* now" clears the memory of the device as a restart does.                 *)
(*                                                                         *)
(* Not modelled: repairs, and single rounds outside a sync.                *)
(***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS
  MaxTime,     \* rows 1..MaxTime
  Writers,     \* the authors 1..Writers write the rows in turn
  Edited,      \* rows 1..Edited have a newer version in the cloud
  Limit,       \* rows per request (maxItems)
  Answers,     \* the cloud returns the newer version of a pushed row
  Unstorable,  \* the device never stores the version of rows 1..Unstorable
  MaxLeftOut,  \* answers that leave versions out
  Full,        \* no answer has room for a version, because the device never
               \* stores the new rows that fill it
  MaxLost,     \* pushes whose answer gets lost, which ends the sync
  MaxStops,    \* syncs that end after any round, and the device runs on
  Lowered,     \* the cloud reports a position below a version left out
  Again,       \* where a push starts once more below the cloud's position.
               \* "today": at the lower position of an answer, and once at the
               \* first row of a push without an answer. An author without a
               \* place in the push keeps the start. It ends after three syncs
               \* that pushed from it and left it in place.
               \* "forget": the same, and each push clears it for every author.
               \* "free": the same as "today", and no number of syncs ends it.
               \* "lost": only after a lost answer. "never"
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
  Counts,      \* the third sync in vain counts for an author ...
               \* "always". "newest": only when its newest row went out
  OfferLimit,  \* syncs that send the same rows of an author in vain
  VainLimit    \* rounds in a row that only repeat rows

VARIABLES
  top,         \* rows 1..top exist
  stale,       \* the older versions that the device still holds
  crow,        \* the rows that the cloud keeps under their author
  pc,
  tries,       \* per author: the last attempt (first = 0 is none)
  high, prior, strikes, \* the guard before: the highest shipped positions
  waiting, finished,    \* what the last round tells the end of a sync
  pulls, pulled, refusing, refusals, drops, restarts, leftOut, lost, stops,
  cap,         \* per author: the last answer's first version left out (0 is
               \* none). The reported position lies below it
  again,       \* per author: the row where the next push starts (0 is none)
  unheard,     \* the authors whose start comes from a lost answer
  stays,       \* per author: the syncs in a row that left the start in place
  sends,       \* per edited row: the pushes that the cloud answered for it
  vain,        \* rounds with rows since the last change of any kind. Above the
               \* limit it goes back and forth: a round that changed no
               \* variable would read as no round, and hide a sync without end
  offers       \* per author: the syncs that sent its rows in vain since one
               \* of its rows landed on either side or a refusal ended

rows  == <<top, stale, crow, sends>>
guard == <<high, prior, strikes>>
told  == <<waiting, finished>>
env   == <<pulls, pulled, refusing, refusals, drops, restarts, leftOut, lost, stops>>
start == <<cap, again, unheard, stays>>
vars  == <<rows, pc, tries, guard, told, env, start, vain, offers>>

Syncs == 3 \* SYNCS_UNTIL_STUCK
Twice == 2 \* SHIPMENTS_OF_ONE_ROW
SendsCap == IF Full THEN Syncs * Twice * MaxTime + 1 ELSE MaxLeftOut + MaxLost + 2

W == 1..Writers
Author(t) == ((t - 1) % Writers) + 1
Max(S) == IF S = {} THEN 0 ELSE CHOOSE x \in S : \A y \in S : y <= x
Min(S) == IF S = {} THEN 0 ELSE CHOOSE x \in S : \A y \in S : x <= y
Max2(x, y) == IF x > y THEN x ELSE y
Min2(x, y) == IF x < y THEN x ELSE y
First(S, n) == {t \in S : Cardinality({u \in S : u < t}) < n}
Of(S, w) == {t \in S : Author(t) = w}
Held == 1..Edited \* the cloud holds a newer version of these
Here == ((1..top) \ Held) \cup stale \* the versions that the device holds
Position(w) == Max(Of(crow, w))
\* The position as the cloud reported it last, and where a push starts.
Reported(w) == IF cap[w] = 0 THEN Position(w) ELSE Min2(Position(w), cap[w] - 1)
From(w) == IF again[w] = 0 THEN Reported(w) ELSE Min2(Reported(w), again[w] - 1)
None == [first |-> 0, newest |-> 0, times |-> 0, unchanged |-> 0, answered |-> FALSE]
Zero == [w \in W |-> 0]

Init ==
  /\ top = Edited /\ stale = Held /\ crow = {} /\ pc = "idle"
  /\ sends = [t \in Held |-> 0]
  /\ tries = [w \in W |-> None]
  /\ high = Zero /\ prior = Zero /\ strikes = Zero
  /\ waiting = {} /\ finished = FALSE
  /\ pulls = 0 /\ pulled = 0 /\ refusing = FALSE /\ refusals = 0 /\ drops = 0 /\ restarts = 0
  /\ leftOut = 0 /\ lost = 0 /\ stops = 0 /\ cap = Zero /\ again = Zero /\ unheard = {} /\ stays = Zero /\ vain = 0 /\ offers = Zero

Write ==
  /\ top < MaxTime /\ top' = top + 1 /\ vain' = 0
  /\ offers' = [offers EXCEPT ![Author(top + 1)] = 0]
  /\ UNCHANGED <<stale, crow, sends, pc, tries, guard, told, env, start>>

\* A sync with rows to send asks first for the cloud's position, without a push.
Start ==
  /\ pc = "idle" /\ pc' = "round" /\ cap' = Zero
  /\ tries' = [w \in W |-> [tries[w] EXCEPT !.times = 0]]
  /\ high' = Zero /\ waiting' = {} /\ finished' = FALSE
  /\ UNCHANGED <<rows, prior, strikes, env, again, unheard, stays, vain, offers>>

\* What the device sends in a round. It knows the cloud's position from the
\* answer before. `late` names the authors whose wait ended meanwhile. TLC
\* evaluates a value once when \E binds it, and a definition at each use.
Owed == [w \in W |-> {t \in Of(Here, w) : t > From(w)}]
Newest == [w \in W |-> Max(Of(Here, w))]
Resting(owed, newest, late) ==
  {w \in W : /\ owed[w] # {}
             /\ LET same  == tries[w].first = Min(owed[w]) /\ tries[w].newest = newest[w]
                    rests == same /\ tries[w].times >= Twice /\ w \notin late
                IN  CASE Rule = "stuck" -> rests \/ (same /\ tries[w].unchanged >= Syncs)
                      [] Rule = "author" -> rests \/ strikes[w] >= Syncs
                      [] Rule = "loop" -> strikes[w] >= Syncs}

\* What an answered shipment of `sent` means for each of its authors.
Attempt(sent, newest, halted) ==
  [w \in W |->
    LET mine  == Of(sent, w)
        same  == tries[w].first = Min(mine)
        times == IF same THEN Min2(tries[w].times + 1, Twice + 1) ELSE 1
    IN  IF mine = {} THEN [kind |-> "none", last |-> 0, try |-> tries[w]]
        ELSE [kind |-> IF times < Twice THEN "first" ELSE "waits",
              last |-> Max(mine),
              try |-> [first |-> Min(mine), newest |-> newest[w], times |-> times,
                       answered |-> w \notin halted, unchanged |-> IF same /\ tries[w].newest = newest[w]
                                     THEN tries[w].unchanged ELSE 0]]]

\* One round: the device's choice, the cloud's apply and answer, and the
\* device's saves. `back` holds the edited rows whose version arrives, and
\* `gone` says that the answer got lost. An answer without room holds other
\* versions, or the rows that the cloud has for the device.
Round ==
  /\ pc = "round"
  /\ \E late \in (IF Slow THEN SUBSET W ELSE {{}}), owed \in {Owed}, newest \in {Newest} :
     \E rest \in {Resting(owed, newest, late)} :
     \E may \in {UNION {owed[w] : w \in W \ rest}} :
     \E sent \in {First(may, Limit)}, dropped \in (IF drops < MaxDrops THEN BOOLEAN ELSE {FALSE}) :
     \E by \in {{Author(t) : t \in sent}} :
     \E halted \in {IF refusing THEN by \cap {1} ELSE {}} :
     \E took \in {IF dropped THEN {} ELSE {t \in sent \ Held : Author(t) \notin halted}} :
     \E beaten \in {IF Answers THEN {t \in sent \cap Held : Author(t) \notin halted} ELSE {}} :
     \E gone \in (IF lost < MaxLost /\ sent # {} THEN BOOLEAN ELSE {FALSE}) :
     \E back \in (IF gone \/ Full THEN {{}} ELSE IF leftOut < MaxLeftOut THEN SUBSET beaten ELSE {beaten}) :
     \E out \in {IF gone THEN {} ELSE beaten \ back} :
     \E got \in {Attempt(sent, newest, halted)} :
        LET landed == {t \in back : t > Unstorable}
            lands  == (took \ crow) \cup landed
            holds  == IF Rule = "loop" THEN rest ELSE rest \cup {w \in by : got[w].kind = "waits"}
            new    == \E w \in by \ halted : got[w].kind = "first" \/ Rule = "loop"
            starts == Room = "any" \/ \E w \in by : got[w].try.times <= Twice
            room   == sent # {} /\ starts /\ \E w \in W \ (by \cup holds) : owed[w] # {}
            done   == /\ sent = may /\ holds = {} /\ halted = {} /\ ~FileStuck /\ pulls <= 1
                      /\ out = {} /\ ~Full
        IN /\ dropped => sent # {}
           /\ out # {} => back # {} \/ pulls > 0 \/ Full
           /\ crow' = crow \cup took
           /\ stale' = stale \ landed
           /\ sends' = [t \in Held |-> IF t \in beaten THEN Min2(sends[t] + 1, SendsCap) ELSE sends[t]]
           /\ leftOut' = IF out = {} \/ Full THEN leftOut ELSE leftOut + 1
           /\ lost' = IF gone THEN lost + 1 ELSE lost
           /\ cap' = [w \in W |-> IF Lowered /\ ~gone THEN Min(Of(out, w)) ELSE 0]
           /\ again' = [w \in W |->
                CASE w \in by /\ gone -> IF w \notin unheard /\ Again # "never" THEN Min(Of(sent, w)) ELSE 0
                  [] w \in by -> IF Lowered /\ Again \in {"today", "forget", "free"} THEN Min(Of(out, w)) ELSE 0
                  [] OTHER -> IF Again = "forget" THEN 0 ELSE again[w]]
           /\ unheard' = (IF Again = "forget" THEN {} ELSE unheard \ by)
                         \cup (IF gone /\ Again # "never" THEN by \ unheard ELSE {})
           /\ stays' = [w \in W |-> IF again'[w] = again[w] /\ ~(gone /\ w \in by) THEN stays[w] ELSE 0]
           /\ drops' = IF dropped THEN drops + 1 ELSE drops
           /\ pulls' = IF pulls > 0 THEN pulls - 1 ELSE 0
           /\ tries' = IF gone THEN tries ELSE [w \in W |-> got[w].try]
           /\ high' = [w \in W |-> Max2(high[w], got[w].last)]
           /\ waiting' = holds /\ finished' = (done /\ ~gone)
           /\ pc' = IF gone THEN "idle" ELSE IF done \/ ~(new \/ room \/ pulls > 0 \/ landed # {}) THEN "end" ELSE "round"
           /\ vain' = IF lands # {} THEN 0
                      ELSE IF sent # {} /\ halted = {}
                      THEN (IF vain > VainLimit + 1 THEN VainLimit + 1 ELSE vain + 1)
                      ELSE vain
           /\ offers' = [w \in W |-> IF Of(lands, w) # {} THEN 0 ELSE offers[w]]
           /\ UNCHANGED <<top, prior, strikes, pulled, refusing, refusals, restarts, stops>>

\* The end of sync(): each rule judges the rows of the sync once.
End ==
  /\ pc = "end" /\ pc' = "idle"
  /\ tries' = [w \in W |->
       LET last == tries[w]
           offered == Counts = "always" \/ high[w] >= last.newest
       IN  IF last.first = 0 \/ Reported(w) >= last.first \/ Owed[w] = {}
           THEN None
           ELSE IF last.times > 0 /\ last.answered
           THEN [last EXCEPT !.unchanged = Min2(@ + 1, IF offered THEN Syncs ELSE Syncs - 1)]
           ELSE last]
  /\ LET left(w) == again[w] # 0 /\ Again # "free" /\ tries[w].times > 0 /\ tries[w].answered
     IN  /\ again' = [w \in W |-> IF left(w) /\ stays[w] + 1 >= Syncs THEN 0 ELSE again[w]]
         /\ stays' = [w \in W |-> IF ~left(w) THEN stays[w]
                                   ELSE IF stays[w] + 1 >= Syncs THEN 0 ELSE stays[w] + 1]
  /\ offers' = [w \in W |-> IF ~refusing /\ tries[w].times > 0 /\ Position(w) < tries[w].first
                                /\ tries[w].first \in Here
                             THEN Min2(offers[w] + 1, OfferLimit + 1) ELSE offers[w]]
  /\ LET judged == {w \in W : finished /\ high[w] # 0}
         over   == {w \in judged : Position(w) >= high[w]}
     IN  /\ prior' = [w \in W |-> IF w \in over THEN 0 ELSE IF w \in judged THEN high[w] ELSE prior[w]]
         /\ strikes' = [w \in W |-> IF w \in over THEN 0
                          ELSE IF w \notin judged THEN strikes[w]
                          ELSE IF prior[w] # 0 /\ high[w] <= prior[w] THEN Min2(strikes[w] + 1, Syncs)
                          ELSE 1]
  /\ UNCHANGED <<rows, high, told, env, cap, unheard, vain>>

\* The caller, the limit of rounds or a lost connection ends a sync.
Stop ==
  /\ pc = "round" /\ stops < MaxStops /\ stops' = stops + 1 /\ pc' = "idle"
  /\ UNCHANGED <<rows, tries, guard, told, start, vain, offers>>
  /\ UNCHANGED <<pulls, pulled, refusing, refusals, drops, restarts, leftOut, lost>>

\* The process stops at any point, or a check clears what the device counted.
Restart ==
  /\ restarts < MaxRestarts /\ restarts' = restarts + 1 /\ pc' = "idle"
  /\ tries' = [w \in W |-> None]
  /\ high' = Zero /\ prior' = Zero /\ strikes' = Zero /\ vain' = 0 /\ offers' = Zero
  /\ cap' = Zero /\ again' = Zero /\ unheard' = {} /\ stays' = Zero
  /\ UNCHANGED <<rows, told, pulls, pulled, refusing, refusals, drops, leftOut, lost, stops>>

Arrive ==
  /\ pulled < MaxPulls /\ pulled' = pulled + 1 /\ pulls' = pulls + 1 /\ vain' = 0
  /\ UNCHANGED <<rows, pc, tries, guard, told, refusing, refusals, drops, restarts, leftOut, lost, stops, start, offers>>
Refuse ==
  /\ ~refusing /\ refusals < MaxRefusals /\ refusals' = refusals + 1 /\ refusing' = TRUE
  /\ UNCHANGED <<rows, pc, tries, guard, told, pulls, pulled, drops, restarts, leftOut, lost, stops, start, vain, offers>>
Heal ==
  /\ refusing /\ refusing' = FALSE /\ vain' = 0 /\ offers' = Zero
  /\ UNCHANGED <<rows, pc, tries, guard, told, pulls, pulled, refusals, drops, restarts, leftOut, lost, stops, start>>

Sync == Start \/ Round \/ End
Next == Sync \/ Write \/ Stop \/ Restart \/ Arrive \/ Refuse \/ Heal

\* Syncs go on for ever, and the cloud takes the author's rows again some time.
Spec == Init /\ [][Next]_vars /\ WF_vars(Sync) /\ WF_vars(Heal)

TypeOK ==
  /\ top \in 0..MaxTime /\ crow \subseteq (1..top) \ Held /\ stale \subseteq Held
  /\ pc \in {"idle", "round", "end"} /\ waiting \subseteq W /\ strikes \in [W -> 0..Syncs]
  /\ \A w \in W : /\ tries[w].first \in 0..MaxTime /\ tries[w].newest \in 0..MaxTime
                  /\ tries[w].times \in 0..(Twice + 1) /\ tries[w].unchanged <= Syncs
  /\ cap \in [W -> 0..Edited] /\ again \in [W -> 0..MaxTime] /\ unheard \subseteq W
  /\ stays \in [W -> 0..(Syncs - 1)]
  /\ vain \in 0..(VainLimit + 2) /\ offers \in [W -> 0..(OfferLimit + 1)]

\* The cloud's position lies above no row that the cloud lacks.
NoRowHidden == \A t \in 1..top : t \in crow \/ t \in Held \/ t > Position(Author(t))

\* An older version goes out once, and once more for each answer that got lost
\* or left a version out.
SentOnce == \A t \in Held : t > Unstorable => sends[t] <= 1 + leftOut + lost

\* Without room for its version, an older version goes out in a bounded number of
\* syncs, and again after each new row.
SentInVainEnds == \A t \in Held : sends[t] <= Syncs * Twice * (1 + top - Edited)

\* Rounds that only repeat rows come to an end, until something changes.
VainRoundsEnd == vain <= VainLimit

\* While no row of an author lands and the cloud refuses no author by name,
\* the device sends nothing more for the author after a bounded number of
\* syncs. Beside a refused author there is no bound: in slow rounds its rows
\* can take the last place of each sync.
OffersEnd == \A w \in W : offers[w] <= OfferLimit

\* Every new row reaches the cloud.
NewRowsArrive == <>[](\A t \in 1..top : t \in crow \/ t \in Held)
\* Every version that the device can store reaches the device.
VersionsArrive == <>[](\A t \in Held : t > Unstorable => t \notin stale)
\* Every sync ends.
SyncsEnd == []<>(pc = "idle")

\* Witnesses: TLC must report each one violated.
WitnessBack == stale = Held
WitnessRest == ~ (pc = "end" /\ \E w \in waiting : tries[w].unchanged = Syncs /\ tries[w].times = 0)
=============================================================================
