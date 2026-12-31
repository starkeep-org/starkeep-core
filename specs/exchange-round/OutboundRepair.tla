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
(* A push that fails with the repair in it runs once more without it. A    *)
(* repair that the cloud refuses in some syncs in a row ends, and its rows *)
(* wait for a later check. A cloud that is away never counts.              *)
(* A new row can be too large for every request. The gateway in front of   *)
(* the cloud refuses the request whole (413), at each sync. The rows       *)
(* before the large one leave, the later ones wait, and a check judges     *)
(* beside them. After some refusals the large row stands still, and a      *)
(* round with a repair leaves it out. A proxy can answer 413 as well, for  *)
(* a while.                                                                *)
(* A person who makes a public link waits for the photo's small previews.  *)
(* The phone sends these files at once, beside the queue, and an ordinary  *)
(* sync sends the rows. The immediate sending reads a row, asks the cloud  *)
(* and sends later, so the photo can change or go away in between. It      *)
(* touches no stored position: the queue and the marks stay as they are.   *)
(*                                                                         *)
(* Modelled: rows with and without files, uploads that may fail for ever,  *)
(* whole syncs and single rounds with their separate saves, a stop between *)
(* any two of the saves (which also stands for a lost answer), new rows    *)
(* during a repair, a loss of a row or of a row with its file, a check at  *)
(* any time between rounds, and one row that changes or is deleted.        *)
(*                                                                         *)
(* Not modelled: several authors, halted authors, a new row that the       *)
(* cloud's own code refuses, the tries before a check judges beside a      *)
(* large row, the minute between two tries, a device that restarts before  *)
(* every sync and so forgets its tries, a large row that gets shorter      *)
(* (ExchangeRound.tla), a file lost alone (no check sees it), files kept   *)
(* out of the cloud, discovery in pages, and two files on their way at     *)
(* once. An arrival only adds a file under the key of its content.         *)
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
              \* row. "none": never one, so the repair runs to the newest row.
              \* "own": the last damaged span, as every check stores today
  Offer,      \* who has the uploader read again from an armed floor. "round":
              \* each round, which then stores the flag. "flagfirst": the
              \* same, the flag stored first. "sync": whole syncs alone.
              \* "none": nobody
  Single,     \* single rounds happen beside whole syncs
  Refuses,    \* the cloud never again takes a row that it lost
  MaxAways,   \* how often the cloud goes away or comes back
  Counts,     \* the syncs in a row whose failure ends a repair: "refused": an
              \* error of the cloud's own, when the round without the repair
              \* landed. "failed": any failure
  MaxRefusals, GivesUp, \* the repair ends at this count, if at all
  Large,      \* the rows that are too large for every request
  BySize,     \* the cut leaves a large row for a request of its own (today)
  Proxy,      \* "away" means a proxy that answers 413 to every push with rows
  Status413,  \* what a 413 is for the device. "refused": the cloud's answer to
              \* the push (today). "outage": as if no answer came
  Tries,      \* TRIES_BEFORE_STILL: the refusals after which a round with a
              \* repair leaves the new rows out. 0: never
  KeepsTries, \* a restart keeps the count, as a computer does (selfCheck)
  Changes,    \* the writes that change the row at 1, instead of adding a row.
              \* A write that names no file deletes the row
  Now         \* the immediate sending of one file. "off": it never happens.
              \* "today": beside the queue. The others take out one rule.
              \* "drops": the file leaves the queue before the cloud has it.
              \* "passes": the uploader's cursor passes the file.
              \* "alone": the row goes with the file, without the earlier rows.
              \* "overwrites": every version of a row has the same file key

VARIABLES
  top,        \* the device holds rows 1..top and their files
  crow, cfile, cbytes, \* the cloud: rows, files, stored bytes mark (0 = none)
  prow, pbytes, floor, \* the device's saves: the cloud's two marks, the floor
  end, offered, refusals, \* stored with the floor: its end, the flag, the count
  queue, cursor, seen, rescan, \* the uploader's store
  pc, push, high, more, \* a running process: gone after a stop
  aside,      \* why this sync left the repair out: "no", "refused", "away"
  known,      \* lost rows whose files the repair must bring back
  seenLost,   \* lost rows that a check has seen, or that its spans cover
  bad,        \* rows that the cloud never takes
  away, aways, \* whether the cloud answers nothing now
  tries,      \* refusals of the first new row, without an answer in between
  stops, losses,
  sending,    \* the row whose file is on its way at once, 0 for none
  gone, had   \* history, kept beside an immediate sending alone: the rows that
              \* the cloud lost, and the files that it ever held

cloud == <<crow, cfile, cbytes>>
saves == <<prow, pbytes, floor, end, offered, refusals>>
upl   == <<queue, cursor, seen, rescan>>
proc  == <<pc, push, high, more, aside>>
env   == <<bad, away, aways, tries>>
lost  == <<known, seenLost, env>>
now   == <<sending, gone, had>>
vars  == <<top, cloud, saves, upl, proc, lost, stops, losses, now>>

None == -1
Max(S) == IF S = {} THEN 0 ELSE CHOOSE x \in S : \A y \in S : y <= x
Min(S) == CHOOSE x \in S : \A y \in S : x <= y
Min2(x, y) == IF x < y THEN x ELSE y
Max2(x, y) == IF x > y THEN x ELSE y
First(S, n) == {t \in S : Cardinality({u \in S : u < t}) < n}
Lowered(w) == IF floor = None THEN w ELSE Min2(w, floor)
\* The newest version of each row. The row at 1 has one version for each change.
Versions == {1} \cup Changes
Newest(S) == {t \in S : t \notin Versions \/ t = Max(S \cap Versions)}
Rows == Newest(1..top)
\* The rows of one request. The cut takes the rows before a large one, and a
\* large row travels by itself.
Page(S) ==
  LET page == First(S, Limit)
      big  == page \cap Large
  IN  IF ~BySize \/ big = {} THEN page
      ELSE IF Min(page) \in Large THEN {Min(page)} ELSE {t \in page : t < Min(big)}
Owed == {t \in Rows : t > Lowered(prow)}
New  == {t \in Rows : t > prow}
\* What a round may send: leftOut in exchangeRound(). A round without a repair
\* offers the rows that stand still again. The round after a failed repair does
\* not. (The code also keeps the rows up to the device's own mark.)
Still == Tries > 0 /\ tries = Tries
Offered == IF aside # "no" THEN New
           ELSE IF floor # None /\ Still THEN {t \in Owed : t <= prow} ELSE Owed
Second  == IF Still THEN {} ELSE New
OneMoreTry == tries' = (IF Status413 = "refused" THEN Min2(tries + 1, Tries) ELSE tries)
\* An answer to new rows moves the position, and the count starts again.
Answered(sent) == tries' = (IF sent \cap New # {} THEN 0 ELSE tries)

\* walkFrom in in-process-transport.ts: over file rows, up to the first
\* missing file, from the stored mark lowered to the rows mark.
Walk(rows) ==
  LET from == Min2(cbytes, Max(rows))
      seenRows == {t \in rows \cap Files : t > from}
      gaps == seenRows \ cfile
  IN  Max2(from, Max({t \in seenRows : \A b \in gaps : t < b}))

Init ==
  /\ top = 0 /\ crow = {} /\ cfile = {} /\ cbytes = 0
  /\ prow = 0 /\ pbytes = 0 /\ floor = None /\ end = None /\ offered = FALSE /\ refusals = 0
  /\ queue = {} /\ cursor = 0 /\ seen = 0 /\ rescan = None
  /\ pc = "idle" /\ push = FALSE /\ high = 0 /\ more = FALSE
  /\ aside = "no" /\ known = {} /\ seenLost = {} /\ bad = {} /\ away = FALSE /\ aways = 0 /\ tries = 0 /\ stops = 0 /\ losses = 0
  /\ sending = 0 /\ gone = {} /\ had = {}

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
  /\ aside' = "no"
  /\ push' \in (IF Single THEN BOOLEAN ELSE {FALSE})
  /\ pc' = IF /\ floor # None /\ ~offered
              /\ Offer \in {"round", "flagfirst"} \/ (Offer = "sync" /\ ~push')
           THEN (IF Offer = "flagfirst" THEN "flagfirst" ELSE "tell") ELSE "send"
  /\ UNCHANGED <<top, cloud, saves, upl, high, more, lost, stops, losses>>
Tell ==
  /\ pc \in {"tell", "telllast"} /\ TellUploader
  /\ pc' = IF pc = "tell" THEN "offer" ELSE "look1"
  /\ UNCHANGED <<top, cloud, saves, queue, seen, push, high, more, aside, lost, stops, losses>>
StoreFlag ==
  /\ pc \in {"offer", "flag", "flagfirst"} /\ offered' = TRUE
  /\ pc' = CASE pc = "offer" -> "look1" [] pc = "flag" -> "send" [] OTHER -> "telllast"
  /\ UNCHANGED <<top, cloud, prow, pbytes, floor, end, refusals, upl, push, high, more, aside, lost, stops, losses>>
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
  /\ UNCHANGED <<top, cloud, saves, queue, push, high, more, aside, lost, stops, losses>>

\* The request, the cloud's apply and its walk.
Land(sent, owed) ==
  LET rows == Newest(crow \cup sent)
  IN  /\ crow' = rows /\ cbytes' = Walk(rows)
      /\ high' = Max(sent) /\ more' = (push /\ sent # owed)
Rest == <<top, cfile, saves, upl, known, seenLost, bad, away, aways, stops, losses>>
Answers == ~away \/ Proxy
TooLarge(sent) == sent \cap Large # {} \/ (away /\ Proxy /\ sent # {})
Exchange ==
  /\ pc = "send" /\ Answers
  /\ LET sent == IF push THEN Page(Offered) ELSE {}
     IN  /\ sent \cap bad = {} /\ ~TooLarge(sent) /\ Land(sent, Offered) /\ Answered(sent)
  /\ pc' = "bytes" /\ UNCHANGED <<push, aside, Rest>>

\* The cloud refuses a row of the repair. It keeps the rows before that row.
\* No new row is bad, so only a push of the repair fails here.
Refuse ==
  /\ pc = "send" /\ Answers /\ push /\ aside = "no"
  /\ ~TooLarge(Page(Offered))
  /\ LET sent == Page(Offered)
         kept == {t \in sent : \A b \in sent \cap bad : t < b}
     IN  /\ sent \cap bad # {} /\ crow' = Newest(crow \cup kept)
         /\ cbytes' = Walk(crow')
  /\ aside' = "refused" /\ pc' = "again"
  /\ UNCHANGED <<push, high, more, tries, Rest>>
\* The request is too large (413), so the cloud stores nothing. With a repair in
\* it, the round runs again without the repair. Otherwise the sync ends.
Reject ==
  /\ pc = "send" /\ Answers /\ push
  /\ TooLarge(Page(Offered))
  /\ IF floor # None /\ aside = "no"
     THEN /\ pc' = "again" /\ UNCHANGED tries
          /\ aside' = (IF Status413 = "refused" THEN "refused" ELSE "away")
     ELSE /\ pc' = "idle" /\ OneMoreTry /\ UNCHANGED aside
  /\ UNCHANGED <<crow, cbytes, push, high, more, Rest>>
\* No answer. A round without a repair in it ends the sync.
Silent ==
  /\ pc = "send" /\ ~Answers
  /\ IF push /\ floor # None /\ aside = "no"
     THEN aside' = "away" /\ pc' = "again"
          /\ refusals' = IF Counts = "failed" THEN Min2(refusals + 1, MaxRefusals) ELSE refusals
     ELSE UNCHANGED <<aside, refusals>> /\ pc' = "idle"
  /\ IF GivesUp /\ refusals' = MaxRefusals
     THEN floor' = None /\ end' = None /\ offered' = FALSE
     ELSE UNCHANGED <<floor, end, offered>>
  /\ UNCHANGED <<top, cloud, prow, pbytes, upl, push, high, more, lost, stops, losses>>
\* The same round once more, without the repair.
Again ==
  /\ pc = "again"
  /\ IF ~Answers \/ TooLarge(Page(Second))
     THEN /\ pc' = "idle" /\ UNCHANGED <<crow, cbytes, high, more>>
          /\ IF Answers THEN OneMoreTry ELSE UNCHANGED tries
     ELSE pc' = "bytes" /\ Land(Page(Second), Second) /\ Answered(Page(Second))
  /\ UNCHANGED <<push, aside, Rest>>

SaveBytes ==
  /\ pc = "bytes" /\ pbytes' = cbytes /\ pc' = "rows"
  /\ UNCHANGED <<top, cloud, prow, floor, end, offered, refusals, upl, push, high, more, aside, lost, stops, losses>>
SaveRows ==
  /\ pc = "rows" /\ prow' = Max(crow) /\ pc' = "floor"
  /\ UNCHANGED <<top, cloud, pbytes, floor, end, offered, refusals, upl, push, high, more, aside, lost, stops, losses>>

FilesDone ==
  CASE Rule \in {"rows", "early"} -> TRUE
    [] Rule = "peer" -> pbytes # 0 /\ pbytes >= floor
    [] Rule = "owed" -> {t \in Files : t > pbytes /\ t <= Min2(floor, top)} = {}
\* A round that left the repair out counts a refusal. The rows that a repair
\* gives up with a bad row wait for a later check.
SaveFloor ==
  /\ pc = "floor"
  /\ LET counts == /\ aside = "refused" /\ push /\ floor # None
                    /\ Counts = "refused"
         count  == IF counts THEN Min2(refusals + 1, MaxRefusals) ELSE refusals
         gives  == counts /\ GivesUp /\ count = MaxRefusals
         takes  == push /\ aside = "no" /\ floor # None /\ FilesDone
         ends   == takes /\ (~more \/ Rule = "early" \/ (end # None /\ high >= end))
     IN  /\ floor' = IF ends \/ gives THEN None ELSE IF takes THEN Max2(floor, high) ELSE floor
         /\ refusals' = IF floor' = None \/ (takes /\ high > floor) THEN 0 ELSE count
         /\ aside' = IF counts THEN "away" ELSE aside
         /\ seenLost' = IF gives /\ bad # {} THEN {} ELSE seenLost
         /\ known' = IF gives /\ bad # {} THEN known \cap crow ELSE known
  /\ end' = IF floor' = None THEN None ELSE end
  /\ offered' = (offered /\ floor' # None)
  /\ pc' = "look"
  /\ UNCHANGED <<top, cloud, prow, pbytes, upl, push, high, more, env, stops, losses>>

\* reconcile in uploader.ts: a mark that dropped is read again (rule 1), and
\* the first file above the mark goes to the front (rule 2). It reads local
\* state only, so it runs before the next answer of the cloud arrives.
Look ==
  /\ pc = "look"
  /\ LET mark == Lowered(pbytes)
         pin  == {t \in Files \cap Rows : t > mark}
     IN  /\ IF mark < seen
            THEN cursor' = Min2(cursor, mark) /\ rescan' = Max2(rescan, seen)
            ELSE UNCHANGED <<cursor, rescan>>
         /\ queue' = IF pin = {} THEN queue ELSE queue \cup {Min(pin)}
         /\ seen' = mark
  /\ push' = TRUE
  /\ pc' \in IF push /\ ~more THEN {"idle"}
             ELSE IF push /\ Single THEN {"idle", "send"} ELSE {"send"}
  /\ UNCHANGED <<top, cloud, saves, high, more, aside, lost, stops, losses>>

\* discoverPage: above the cursor, or the cloud's mark where that is higher.
ReadFrom == IF rescan # None THEN cursor ELSE Max2(cursor, Lowered(pbytes))
Discover ==
  /\ pc # "look" \* one task at a time over the uploader's store
  /\ {t \in Files \cap Rows : t > ReadFrom} # {} \/ rescan # None
  /\ queue' = queue \cup {t \in Files \cap Rows : t > ReadFrom}
  /\ cursor' = Max2(cursor, Max({t \in Files \cap Rows : t > ReadFrom}))
  /\ rescan' = None
  /\ UNCHANGED <<top, cloud, saves, seen, proc, lost, stops, losses>>
\* A file that the cloud holds leaves the queue without a transfer, and so does
\* the file of a row that changed or went away.
Upload(t) ==
  /\ t \in queue /\ queue' = queue \ {t}
  /\ cfile' = IF t \in Rows THEN cfile \cup {t} ELSE cfile
  /\ UNCHANGED <<top, crow, cbytes, saves, cursor, seen, rescan, proc, lost, stops, losses>>

Stop ==
  /\ stops < MaxStops /\ pc # "idle"
  /\ stops' = stops + 1 /\ pc' = "idle"
  /\ push' = FALSE /\ high' = 0 /\ more' = FALSE /\ aside' = "no"
  /\ tries' = IF KeepsTries THEN tries ELSE 0
  /\ UNCHANGED <<top, cloud, saves, upl, known, seenLost, bad, away, aways, losses>>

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
       /\ bad' \in IF Refuses /\ t < Max(crow) THEN {{t}} ELSE {bad}
       /\ \/ cfile' = cfile
          \/ t \in cfile \ queue /\ cfile' = cfile \ {t}
       /\ gone' = IF Now = "off" THEN gone ELSE gone \cup {t}
  /\ UNCHANGED <<sending, had, top, cbytes, saves, upl, proc, away, aways, tries, stops>>

\* verify(): judges only when the device owes nothing, or when the first row that
\* it owes stands still because the cloud refuses it. A span of the check
\* covers several rows, so the floor may lie further below the loss.
Check ==
  /\ pc = "idle"
  /\ IF Owed = {} THEN TRUE ELSE Status413 = "refused" /\ Min(Owed) \in Large
  /\ LET missing == {t \in Rows : t <= prow /\ t \notin crow}
     IN  /\ missing # {}
         /\ \E f \in 0..(Min(missing) - 1) : floor' = f
         /\ end' \in CASE EndAt = "last" -> {None, Max(missing)}
                       [] EndAt = "first" -> {Min(missing)}
                       [] EndAt = "none" -> {None}
                       [] EndAt = "own" -> {Max(missing)}
         /\ known' = known \cup missing /\ seenLost' = seenLost \cup missing
  /\ cbytes' = Walk(crow)
  /\ offered' = FALSE /\ refusals' = 0
  /\ UNCHANGED <<top, crow, cfile, prow, pbytes, upl, proc, env, stops, losses, now>>

\* The cloud goes away, or comes back.
Turn ==
  /\ aways < MaxAways /\ aways' = aways + 1 /\ away' = ~away
  /\ UNCHANGED <<top, cloud, saves, upl, proc, known, seenLost, bad, tries, stops, losses>>

\* sendNow in node.ts of the phone's Photos app reads the row and asks the cloud.
\* It reads a row that the queue may not know yet, and never a deleted one.
Ask(t) ==
  /\ Now # "off" /\ sending = 0 /\ t \in Rows /\ sending' = t
  /\ queue' = IF Now = "drops" THEN queue \ {t} ELSE queue
  /\ UNCHANGED <<top, cloud, saves, cursor, seen, rescan, proc, lost, stops, losses, gone, had>>
\* The file arrives, whatever happened to the row or the process meanwhile. The
\* answer may get lost: the phone stores nothing after either.
Arrive ==
  /\ sending # 0 /\ sending' = 0
  /\ cfile' = (IF Now = "overwrites" /\ sending \in Versions THEN cfile \ Versions ELSE cfile)
              \cup {sending}
  /\ crow' = IF Now = "alone" THEN Newest(crow \cup {sending}) ELSE crow
  /\ cursor' = IF Now = "passes" THEN Max2(cursor, sending) ELSE cursor
  /\ UNCHANGED <<top, cbytes, saves, queue, seen, rescan, proc, lost, stops, losses, gone>>
\* The cloud holds the file already, or it is busy, or the connection breaks. The
\* phone leaves the rest to the queue.
GiveUp ==
  /\ sending # 0 /\ sending' = 0
  /\ UNCHANGED <<top, cloud, saves, upl, proc, lost, stops, losses, gone, had>>

Round == /\ \/ Start \/ Tell \/ StoreFlag \/ FirstLook \/ Exchange \/ Refuse \/ Reject \/ Silent \/ Again
            \/ SaveBytes \/ SaveRows \/ SaveFloor \/ Look
         /\ UNCHANGED now
\* The history follows the files that arrive.
Held == had' = IF Now = "off" THEN had ELSE had \cup cfile'
Uploader == /\ Discover \/ \E t \in Files : Upload(t)
            /\ Held /\ UNCHANGED <<sending, gone>>
AtOnce == (\E t \in Files : Ask(t)) \/ (Arrive /\ Held) \/ GiveUp
Next == \/ (Write \/ Stop \/ Turn) /\ UNCHANGED now
        \/ Check \/ Round \/ Uploader \/ Lose \/ AtOnce

\* A round goes on unless the device stops. Uploads get no fairness, so any
\* upload may fail for ever. A stop, a write, a loss and a check never have
\* to happen.
Spec == Init /\ [][Next]_vars /\ WF_vars(Round)
\* A check runs again and again as well.
CheckSpec == Spec /\ SF_vars(Check)

TypeOK ==
  /\ top \in 0..MaxTime /\ crow \subseteq 1..top /\ cfile \subseteq Files
  /\ prow \in 0..MaxTime /\ pbytes \in 0..MaxTime /\ cbytes \in 0..MaxTime
  /\ end \in None..MaxTime /\ offered \in BOOLEAN /\ refusals \in 0..MaxRefusals
  /\ tries \in 0..Tries /\ floor \in None..MaxTime /\ rescan \in None..MaxTime
  /\ queue \subseteq 1..top /\ cursor \in 0..MaxTime
  /\ sending \in {0} \cup Files /\ gone \subseteq 1..top /\ had \subseteq Files

\* A lost row that a check has seen is in the cloud, or a later round sends it.
NoRowForgotten ==
  \A t \in (seenLost \cap Rows) \ crow : t > Max(crow) \/ (floor # None /\ t > floor)

\* The file of a row that a repair brought back is in the cloud, or something
\* still leads to it: the queue, the next read, or the cloud's own walk. A row
\* that changed or went away meanwhile needs its old file no more.
NoFileForgotten ==
  \A t \in (known \cap crow \cap Files \cap Rows) \ cfile :
    \/ t \in queue \/ t > ReadFrom \/ t > cbytes

\* A sync still sends all that an immediate sending left: a row that the cloud
\* lacks lies above its rows mark, and something still leads to a missing file.
RestStillGoes ==
  \A t \in Rows \ gone :
    /\ t \in crow \/ t > Max(crow)
    /\ t \in crow \cap Files => t \in cfile \/ t \in queue \/ t > ReadFrom \/ t > cbytes

\* The file of a row's present version stays in the cloud once it is there, unless
\* the cloud lost it. An older version that arrives late replaces no newer one.
NoFileReplaced == had \cap Rows \subseteq cfile \cup gone

\* Every repair ends, whatever the uploads do.
RepairEnds == []<>(floor = None)

\* Every row that the cloud lost comes back, and every new row arrives, apart from
\* a row that is too large and the rows behind it.
AllButBehindArrive ==
  <>[](\A t \in Rows : t \in crow \/ \E l \in Large : l <= t /\ l \notin crow)

\* Witnesses: TLC must report each one violated.
WitnessSecondRepair ==
  ~ (losses = MaxLosses /\ Cardinality(known) >= 2 /\ floor = None /\ known \subseteq crow)
WitnessEndsBeforeFile ==
  ~ (floor = None /\ pc = "idle" /\ \E t \in known \cap crow \cap Files : t \notin cfile)
WitnessEndsBeforeNewest ==
  ~ (/\ pc = "look" /\ push /\ more /\ floor = None /\ prow < top
     /\ known # {} /\ known \subseteq crow)
WitnessGivesUp == ~ (Refuses /\ pc = "look" /\ aside = "away" /\ floor = None /\ prow = MaxTime)
\* A file went up at once, before its row and before the uploader read it.
WitnessBeforeRow == ~ (\E t \in cfile \ crow : t \notin queue /\ t > cursor)
\* A file is on its way although the cloud knows that its row changed or went away.
WitnessAfterChange ==
  ~ (sending # 0 /\ sending \notin Rows /\ sending \notin cfile /\ Max(Changes) \in crow)
\* A file is on its way while the rows of a repair are, too.
WitnessBesideRepair ==
  ~ (sending \in known \ (crow \cup cfile) /\ pc = "send" /\ push /\ floor # None)
=============================================================================
