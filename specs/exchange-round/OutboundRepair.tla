--------------------------- MODULE OutboundRepair ---------------------------
(***************************************************************************)
(* A repair towards the cloud: the rows and files that a check found       *)
(* missing in the cloud, for one device and one author.                    *)
(*                                                                         *)
(* A lost row lies below the cloud's rows mark, so no ordinary round sends *)
(* it again. The check arms a floor below the row, and the scan starts at  *)
(* the floor. The repair ends once a round passed the last damaged span.   *)
(* Two things can go wrong. A floor that ends early loses the row, and a   *)
(* floor that never ends sends the same rows in every sync.                *)
(*                                                                         *)
(* Files travel beside the rows, in the uploader. The cloud's bytes mark   *)
(* names how far the cloud holds every file, and the cloud never looks     *)
(* below it. A mark above a lost row therefore hides the row's file, and   *)
(* the uploader reads again from the floor. A flag stored with the floor   *)
(* says that the uploader has its marks, so a restart does not ask again.  *)
(*                                                                         *)
(* Modelled: rows with and without files, uploads that may fail for ever,  *)
(* whole syncs and single rounds with their separate saves, a stop between *)
(* any two of the saves (which also stands for a lost answer), new rows    *)
(* during a repair, a loss of a row or of a row with its file, and a check *)
(* at any time between rounds.                                             *)
(*                                                                         *)
(* Not modelled: several authors, halted authors, a refused repair, a file *)
(* lost alone (no check sees it), files kept out of the cloud, and         *)
(* discovery in pages.                                                     *)
(***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS
  MaxTime,    \* rows 1..MaxTime
  Files,      \* the rows that name a file
  Limit,      \* rows per request (maxItems)
  MaxStops, MaxLosses,
  Rule,       \* when a floor may move or end. "rows": with the rows alone.
              \* "peer": once the cloud's bytes mark reached it.
              \* "owed": once the device owes no file at or below it.
              \* "early": the end of any round that pushed, drained or not
  EndAt,      \* the end that a check stores. "last": the last damaged span, or
              \* none, as an older version stores. "first": the first damaged
              \* row. "none": never one, so the repair runs to the newest row
  Offer,      \* who has the uploader read again from an armed floor. "round":
              \* each round, which then stores the flag. "flagfirst": the
              \* same, the flag stored first. "sync": whole syncs alone.
              \* "none": nobody
  Single      \* single rounds happen beside whole syncs

VARIABLES
  top,        \* the device holds rows 1..top and their files
  crow, cfile, cbytes, \* the cloud: rows, files, stored bytes mark (0 = none)
  prow, pbytes, floor, \* the device's saves: the cloud's two marks, the floor
  end, offered,        \* stored with the floor: its end, and the flag
  queue, cursor, seen, rescan, \* the uploader's store
  pc, push, high, more, \* a running process: gone after a stop
  known,      \* lost rows whose files the repair must bring back
  seenLost,   \* lost rows that a check has seen, or that its spans cover
  stops, losses

cloud == <<crow, cfile, cbytes>>
saves == <<prow, pbytes, floor, end, offered>>
upl   == <<queue, cursor, seen, rescan>>
proc  == <<pc, push, high, more>>
lost  == <<known, seenLost>>
vars  == <<top, cloud, saves, upl, proc, lost, stops, losses>>

None == -1
Max(S) == IF S = {} THEN 0 ELSE CHOOSE x \in S : \A y \in S : y <= x
Min(S) == CHOOSE x \in S : \A y \in S : x <= y
Min2(x, y) == IF x < y THEN x ELSE y
Max2(x, y) == IF x > y THEN x ELSE y
First(S, n) == {t \in S : Cardinality({u \in S : u < t}) < n}
Lowered(w) == IF floor = None THEN w ELSE Min2(w, floor)
Owed == {t \in 1..top : t > Lowered(prow)}

\* walkFrom in in-process-transport.ts: over file rows, up to the first
\* missing file, from the stored mark lowered to the rows mark.
Walk(rows) ==
  LET from == Min2(cbytes, Max(rows))
      seenRows == {t \in rows \cap Files : t > from}
      bad  == seenRows \ cfile
  IN  Max2(from, Max({t \in seenRows : \A b \in bad : t < b}))

Init ==
  /\ top = 0 /\ crow = {} /\ cfile = {} /\ cbytes = 0
  /\ prow = 0 /\ pbytes = 0 /\ floor = None /\ end = None /\ offered = FALSE
  /\ queue = {} /\ cursor = 0 /\ seen = 0 /\ rescan = None
  /\ pc = "idle" /\ push = FALSE /\ high = 0 /\ more = FALSE
  /\ known = {} /\ seenLost = {} /\ stops = 0 /\ losses = 0

Write ==
  /\ top < MaxTime /\ top' = top + 1
  /\ UNCHANGED <<cloud, saves, upl, proc, lost, stops, losses>>

\* readAgain in uploader.ts. Discovery reads from the higher of its cursor and
\* the cloud's mark, unless a re-read still waits. The re-read starts there, or
\* at the floor where that is lower.
TellUploader ==
  /\ cursor' = Min2(IF rescan = None THEN Max2(cursor, seen) ELSE cursor, floor)
  /\ rescan' = Max2(rescan, prow)

\* A sync with a backlog starts with a round that only pulls. A single round
\* pushes at once. Either first has the uploader read again from a floor whose
\* flag is not stored. Without a backlog a sync sends nothing.
Start ==
  /\ pc = "idle" /\ Owed # {}
  /\ push' \in (IF Single THEN BOOLEAN ELSE {FALSE})
  /\ pc' = IF /\ floor # None /\ ~offered
              /\ Offer \in {"round", "flagfirst"} \/ (Offer = "sync" /\ ~push')
           THEN (IF Offer = "flagfirst" THEN "flagfirst" ELSE "tell") ELSE "send"
  /\ UNCHANGED <<top, cloud, saves, upl, high, more, lost, stops, losses>>
Tell ==
  /\ pc \in {"tell", "telllast"} /\ TellUploader
  /\ pc' = IF pc = "tell" THEN "offer" ELSE "look1"
  /\ UNCHANGED <<top, cloud, saves, queue, seen, push, high, more, lost, stops, losses>>
StoreFlag ==
  /\ pc \in {"offer", "flag", "flagfirst"} /\ offered' = TRUE
  /\ pc' = CASE pc = "offer" -> "look1" [] pc = "flag" -> "send" [] OTHER -> "telllast"
  /\ UNCHANGED <<top, cloud, prow, pbytes, floor, end, upl, push, high, more, lost, stops, losses>>
\* The uploader looks at the lowered mark, before or after the flag is stored,
\* and before the round's answer arrives.
FirstLook ==
  /\ pc \in {"offer", "look1"}
  /\ LET mark == Lowered(pbytes)
     IN  /\ IF mark < seen
            THEN cursor' = Min2(cursor, mark) /\ rescan' = Max2(rescan, seen)
            ELSE UNCHANGED <<cursor, rescan>>
         /\ seen' = mark
  /\ pc' = IF pc = "offer" THEN "flag" ELSE "send"
  /\ UNCHANGED <<top, cloud, saves, queue, push, high, more, lost, stops, losses>>

\* The request, the cloud's apply and its walk.
Exchange ==
  /\ pc = "send"
  /\ LET sent == IF push THEN First(Owed, Limit) ELSE {}
         rows == crow \cup sent
     IN  /\ crow' = rows /\ cbytes' = Walk(rows)
         /\ high' = Max(sent) /\ more' = (push /\ sent # Owed)
  /\ pc' = "bytes"
  /\ UNCHANGED <<top, cfile, saves, upl, push, lost, stops, losses>>

SaveBytes ==
  /\ pc = "bytes" /\ pbytes' = cbytes /\ pc' = "rows"
  /\ UNCHANGED <<top, cloud, prow, floor, end, offered, upl, push, high, more, lost, stops, losses>>
SaveRows ==
  /\ pc = "rows" /\ prow' = Max(crow) /\ pc' = "floor"
  /\ UNCHANGED <<top, cloud, pbytes, floor, end, offered, upl, push, high, more, lost, stops, losses>>

FilesDone ==
  CASE Rule \in {"rows", "early"} -> TRUE
    [] Rule = "peer" -> pbytes # 0 /\ pbytes >= floor
    [] Rule = "owed" -> {t \in Files : t > pbytes /\ t <= Min2(floor, top)} = {}
SaveFloor ==
  /\ pc = "floor"
  /\ floor' = IF ~push \/ floor = None \/ ~FilesDone THEN floor
              ELSE IF ~more \/ Rule = "early" \/ (end # None /\ high >= end)
                   THEN None ELSE Max2(floor, high)
  /\ end' = IF floor' = None THEN None ELSE end
  /\ offered' = (offered /\ floor' # None)
  /\ pc' = "look"
  /\ UNCHANGED <<top, cloud, prow, pbytes, upl, push, high, more, lost, stops, losses>>

\* reconcile in uploader.ts: a mark that dropped is read again (rule 1), and
\* the first file above the mark goes to the front (rule 2). It reads local
\* state only, so it runs before the next answer of the cloud arrives.
Look ==
  /\ pc = "look"
  /\ LET mark == Lowered(pbytes)
         pin  == {t \in Files \cap 1..top : t > mark}
     IN  /\ IF mark < seen
            THEN cursor' = Min2(cursor, mark) /\ rescan' = Max2(rescan, seen)
            ELSE UNCHANGED <<cursor, rescan>>
         /\ queue' = IF pin = {} THEN queue ELSE queue \cup {Min(pin)}
         /\ seen' = mark
  /\ push' = TRUE
  /\ pc' \in IF push /\ ~more THEN {"idle"}
             ELSE IF push /\ Single THEN {"idle", "send"} ELSE {"send"}
  /\ UNCHANGED <<top, cloud, saves, high, more, lost, stops, losses>>

\* discoverPage: above the cursor, or the cloud's mark where that is higher.
ReadFrom == IF rescan # None THEN cursor ELSE Max2(cursor, Lowered(pbytes))
Discover ==
  /\ pc # "look" \* one task at a time over the uploader's store
  /\ {t \in Files \cap 1..top : t > ReadFrom} # {} \/ rescan # None
  /\ queue' = queue \cup {t \in Files \cap 1..top : t > ReadFrom}
  /\ cursor' = Max2(cursor, Max({t \in Files \cap 1..top : t > ReadFrom}))
  /\ rescan' = None
  /\ UNCHANGED <<top, cloud, saves, seen, proc, lost, stops, losses>>
\* A file that the cloud holds leaves the queue without a transfer.
Upload(t) ==
  /\ t \in queue /\ queue' = queue \ {t} /\ cfile' = cfile \cup {t}
  /\ UNCHANGED <<top, crow, cbytes, saves, cursor, seen, rescan, proc, lost, stops, losses>>

Stop ==
  /\ stops < MaxStops /\ pc # "idle"
  /\ stops' = stops + 1 /\ pc' = "idle"
  /\ push' = FALSE /\ high' = 0 /\ more' = FALSE
  /\ UNCHANGED <<top, cloud, saves, upl, lost, losses>>

\* The cloud loses a row, alone or with its file. A repair whose files are not
\* offered yet covers a row of its spans that is lost after its check. Its last
\* page can also bring back a row above them, and then the file as well.
Lose ==
  /\ pc = "idle" /\ losses < MaxLosses /\ losses' = losses + 1
  /\ \E t \in crow :
       /\ crow' = crow \ {t}
       /\ known' = IF floor # None /\ ~offered /\ t > floor
                   THEN known \cup {t} ELSE known \ {t}
       /\ seenLost' = IF floor # None /\ t > floor /\ (end = None \/ t <= end)
                      THEN seenLost \cup {t} ELSE seenLost \ {t}
       /\ \/ cfile' = cfile
          \/ t \in cfile \ queue /\ cfile' = cfile \ {t}
  /\ UNCHANGED <<top, cbytes, saves, upl, proc, stops>>

\* verify(): judges only when the device owes nothing. A span of the check
\* covers several rows, so the floor may lie further below the loss.
Check ==
  /\ pc = "idle" /\ Owed = {}
  /\ LET gone == {t \in 1..prow : t \notin crow}
     IN  /\ gone # {}
         /\ \E f \in 0..(Min(gone) - 1) : floor' = f
         /\ end' \in CASE EndAt = "last" -> {None, Max(gone)}
                       [] EndAt = "first" -> {Min(gone)}
                       [] EndAt = "none" -> {None}
         /\ known' = known \cup gone /\ seenLost' = seenLost \cup gone
  /\ cbytes' = Walk(crow)
  /\ offered' = FALSE
  /\ UNCHANGED <<top, crow, cfile, prow, pbytes, upl, pc, push, high, more, stops, losses>>

Round == \/ Start \/ Tell \/ StoreFlag \/ FirstLook \/ Exchange
         \/ SaveBytes \/ SaveRows \/ SaveFloor \/ Look
Uploader == Discover \/ \E t \in Files : Upload(t)
Next == Write \/ Round \/ Uploader \/ Stop \/ Lose \/ Check

\* A round goes on unless the device stops. Uploads get no fairness, so any
\* upload may fail for ever. A stop, a write, a loss and a check never have
\* to happen.
Spec == Init /\ [][Next]_vars /\ WF_vars(Round)

TypeOK ==
  /\ top \in 0..MaxTime /\ crow \subseteq 1..top /\ cfile \subseteq Files
  /\ prow \in 0..MaxTime /\ pbytes \in 0..MaxTime /\ cbytes \in 0..MaxTime
  /\ end \in None..MaxTime /\ offered \in BOOLEAN
  /\ floor \in None..MaxTime /\ rescan \in None..MaxTime
  /\ queue \subseteq 1..top /\ cursor \in 0..MaxTime

\* A lost row that a check has seen is in the cloud, or a later round sends it.
NoRowForgotten ==
  \A t \in seenLost \ crow : t > Max(crow) \/ (floor # None /\ t > floor)

\* The file of a row that a repair brought back is in the cloud, or something
\* still leads to it: the queue, the next read, or the cloud's own walk.
NoFileForgotten ==
  \A t \in (known \cap crow \cap Files) \ cfile :
    \/ t \in queue \/ t > ReadFrom \/ t > cbytes

\* Every repair ends, whatever the uploads do.
RepairEnds == []<>(floor = None)

\* Witnesses: TLC must report each one violated.
WitnessSecondRepair ==
  ~ (losses = MaxLosses /\ Cardinality(known) >= 2 /\ floor = None /\ known \subseteq crow)
WitnessEndsBeforeFile ==
  ~ (floor = None /\ pc = "idle" /\ \E t \in known \cap crow \cap Files : t \notin cfile)
WitnessEndsBeforeNewest ==
  ~ (/\ pc = "look" /\ push /\ more /\ floor = None /\ prow < top
     /\ known # {} /\ known \subseteq crow)
=============================================================================
