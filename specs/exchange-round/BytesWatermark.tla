--------------------------- MODULE BytesWatermark ---------------------------
(***************************************************************************)
(* The requester's bytes watermark: which files a device still owes itself *)
(* after its rows have landed.                                             *)
(*                                                                         *)
(* Rows travel ahead of files. Once the rows watermark passes a row, the   *)
(* cloud never sends it again, so the bytes watermark is the only record   *)
(* that its file is still owed. ExchangeRound.tla checks the rows half and *)
(* leaves this out.                                                        *)
(*                                                                         *)
(* Modelled, for one device and one author: full and rows-only rounds      *)
(* (downloadFiles: false), files reaching the cloud after their rows,      *)
(* downloads that fail, the round's separate saves with a crash between    *)
(* any two, a device whose state predates the bytes watermark, a file scan *)
(* that will not read, and an inbound repair after the device loses a row  *)
(* and its file. The repair ends once a round passed the last damaged      *)
(* span. One HLC is one row; batches are ExchangeRound's business.         *)
(*                                                                         *)
(* Not modelled: residency declines (a declined file counts as satisfied), *)
(* tombstones, several authors (the watermark is per author), the uploader *)
(* and the responder's own bytes watermark.                                *)
(***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS
  MaxTime,     \* rows 1..MaxTime, each naming one file
  Limit,       \* rows per response and per file scan (maxItems)
  MaxCrashes, MaxLosses, MaxScanFails,
  Upgraded,    \* TRUE: the device may start with rows and no bytes watermark
  RowsOnly,    \* TRUE: rows-only rounds happen
  SaveSeed,    \* a rows-only round saves a missing bytes watermark
  SaveFloor,   \* a rows-only round lowers the bytes watermark to a repair floor
  SaveOnScanFail, \* a round whose file scan fails saves both, too
  EndAt,       \* the end that a check stores. "last": the last damaged span, or
               \* none, as an older version stores. "first": the first one
  ArmGate      \* a check arms a repair only when the cloud has nothing to send

VARIABLES
  top,     \* rows 1..top are in the cloud
  cfile,   \* rows whose file the cloud holds
  row, file, \* rows and files the device holds
  own,     \* rows watermark (setWatermarks)
  bytes,   \* bytes watermark (setByteWatermarks); None = never saved
  floor,   \* inbound repair floor (setInboundFloors); None = no repair
  end,     \* stored with the floor: where the repair ends; None = newest row
  sought,  \* lost rows that the armed repair covers
  pc,      \* "idle" | "files" | "own" | "floor": what the round does next
  full,    \* this round may download
  adv,     \* highest row this round received (ownSafeAdvance)
  more,    \* response.hasMore
  seed,    \* ownWatermarks as loaded when the round began
  crashes, losses, scanfails

vars == <<top, cfile, row, file, own, bytes, floor, pc, full, adv, more, seed,
          crashes, losses, scanfails, end, sought>>
None == -1
Times == 1..MaxTime
Min2(x, y) == IF x < y THEN x ELSE y
Max2(x, y) == IF x > y THEN x ELSE y
Max(S) == CHOOSE x \in S : \A y \in S : y <= x
Min(S) == CHOOSE x \in S : \A y \in S : x <= y
First(S, n) == {t \in S : Cardinality({u \in S : u < t}) < n}
Lowered(w) == IF floor = None THEN w ELSE Min2(w, floor)
\* owedFilesFrom in sync-engine.ts
From(initial) == Lowered(IF bytes = None THEN initial ELSE bytes)

Init ==
  \E k \in 0..MaxTime :
    /\ (k > 0 => Upgraded)
    /\ top = k /\ row = 1..k /\ file = 1..k /\ cfile = 1..k /\ own = k
    /\ bytes = None /\ floor = None /\ end = None /\ sought = {}
    /\ pc = "idle" /\ full = TRUE /\ adv = 0 /\ more = FALSE /\ seed = 0
    /\ crashes = 0 /\ losses = 0 /\ scanfails = 0

CloudRow ==
  /\ top < MaxTime /\ top' = top + 1
  /\ UNCHANGED <<cfile, row, file, own, bytes, floor, pc, full, adv, more, seed, crashes, losses, scanfails, end, sought>>
CloudFile ==
  /\ \E t \in (1..top) \ cfile : cfile' = cfile \cup {t}
  /\ UNCHANGED <<top, row, file, own, bytes, floor, pc, full, adv, more, seed, crashes, losses, scanfails, end, sought>>

\* Advertise (lowered to the floor), receive, apply every row.
Start ==
  /\ pc = "idle"
  /\ full' \in (IF RowsOnly THEN BOOLEAN ELSE {TRUE})
  /\ LET owed == {t \in 1..top : t > Lowered(own)}
         got  == First(owed, Limit)
     IN  /\ row' = row \cup got
         /\ adv' = IF got = {} THEN 0 ELSE Max(got)
         /\ more' = (got # owed)
  /\ seed' = own
  /\ pc' = "files"
  /\ UNCHANGED <<top, cfile, file, own, bytes, floor, crashes, losses, scanfails, end, sought>>

\* downloadOwedFiles: one file at a time, so a crash can land among them.
\* A file above the scan's limit is not fetched, and any file may fail.
Scanned == First({t \in row : t > From(seed)}, Limit)
Land ==
  /\ pc = "files" /\ full
  /\ \E t \in (Scanned \cap cfile) \ file : file' = file \cup {t}
  /\ UNCHANGED <<top, cfile, row, own, bytes, floor, pc, full, adv, more, seed, crashes, losses, scanfails, end, sought>>

\* advanceBytesWatermark: the contiguous run of satisfied rows.
FilesDone ==
  /\ pc = "files" /\ full
  /\ LET bad == Scanned \ file
         run == {t \in Scanned : \A b \in bad : t < b}
     IN  bytes' = IF run = {} THEN From(seed) ELSE Max(run)
  /\ pc' = "own"
  /\ UNCHANGED <<top, cfile, row, file, own, floor, full, adv, more, seed, crashes, losses, scanfails, end, sought>>

\* What a round that fetches nothing saves. The code is (TRUE, TRUE).
Held(saveSeed, saveFloor) ==
  LET s == IF bytes = None /\ saveSeed THEN seed ELSE bytes
  IN  IF s # None /\ saveFloor THEN Lowered(s) ELSE s

\* leaveFilesOwed: a rows-only round.
LeaveOwed ==
  /\ pc = "files" /\ ~full
  /\ bytes' = Held(SaveSeed, SaveFloor)
  /\ pc' = "own"
  /\ UNCHANGED <<top, cfile, row, file, own, floor, full, adv, more, seed, crashes, losses, scanfails, end, sought>>

\* downloadOwedFiles with an unreadable scan. The round carries on.
ScanFail ==
  /\ pc = "files" /\ full /\ scanfails < MaxScanFails
  /\ bytes' = Held(SaveOnScanFail, SaveOnScanFail)
  /\ scanfails' = scanfails + 1
  /\ pc' = "own"
  /\ UNCHANGED <<top, cfile, row, file, own, floor, full, adv, more, seed, crashes, losses, end, sought>>

SaveOwn ==
  /\ pc = "own" /\ own' = Max2(own, adv) /\ pc' = "floor"
  /\ UNCHANGED <<top, cfile, row, file, bytes, floor, full, adv, more, seed, crashes, losses, scanfails, end, sought>>

\* Retire the floor when the cloud has nothing further or the round passed the
\* end, else move it along.
EndRound ==
  /\ pc = "floor"
  /\ floor' = IF floor = None THEN None 
              ELSE IF ~more \/ (end # None /\ adv >= end) THEN None ELSE Max2(floor, adv)
  /\ end' = IF floor' = None THEN None ELSE end
  /\ pc' = "idle"
  /\ UNCHANGED <<top, cfile, row, file, own, bytes, full, adv, more, seed, crashes, losses, scanfails, sought>>

Crash ==
  /\ pc # "idle" /\ crashes < MaxCrashes
  /\ crashes' = crashes + 1 /\ pc' = "idle"
  /\ UNCHANGED <<top, cfile, row, file, own, bytes, floor, full, adv, more, seed, losses, scanfails, end, sought>>

\* The device loses a row and its file (a restored backup, a bad write).
Lose ==
  /\ pc = "idle" /\ losses < MaxLosses
  /\ \E t \in {u \in row : u <= own} : row' = row \ {t} /\ file' = file \ {t}
  /\ losses' = losses + 1 /\ sought' = sought \cap row'
  /\ UNCHANGED <<top, cfile, own, bytes, floor, pc, full, adv, more, seed, crashes, scanfails, end>>

\* verify() finds rows missing under the watermark and arms a repair, but only
\* when the cloud has nothing above the advertised position (inboundDrained).
\* So a check never moves the floor of a repair under way. Without this gate, a
\* second check could step over a returned row whose file is not here yet.
ArmRepair ==
  /\ pc = "idle" /\ (ArmGate => top <= Lowered(own))
  /\ LET gone == {t \in 1..own : t \notin row}
     IN  /\ gone # {}
         /\ floor' = Max2(floor, Min(gone) - 1)
         /\ \E e \in (IF EndAt = "last" THEN {None, Max(gone)} ELSE {Min(gone)}) :
              end' = IF floor # None /\ (end = None \/ e = None) THEN None ELSE Max2(end, e)
         /\ sought' = sought \cup {t \in gone : t > floor'}
  /\ UNCHANGED <<top, cfile, row, file, own, bytes, pc, full, adv, more, seed, crashes, losses, scanfails>>

Next == \/ CloudRow \/ CloudFile \/ Start \/ Land \/ FilesDone \/ LeaveOwed \/ ScanFail
        \/ SaveOwn \/ EndRound \/ Crash \/ Lose \/ ArmRepair
Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ own \in 0..MaxTime /\ bytes \in -1..MaxTime /\ floor \in -1..MaxTime
  /\ end \in -1..MaxTime /\ (end # None => floor # None)
  /\ row \subseteq 1..top /\ file \subseteq row /\ cfile \subseteq 1..top

\* A row held without its file is always one a later full round will look at:
\* above where its walk starts. Nothing else remembers the file.
NoFileForgotten == \A t \in row \ file : t > From(own)

\* A lost row that the repair covers is back, or a later round asks for it.
NoRowForgotten == \A t \in sought \ row : t > Lowered(own)

\* Witnesses: TLC must report each one violated.
WitnessRowsOnlyThenAll ==
  ~ (/\ top = MaxTime /\ pc = "idle" /\ file = 1..MaxTime /\ ~full)
WitnessOwedAfterRowsOnly == ~ (pc = "idle" /\ ~full /\ row \ file # {} /\ own = MaxTime)
WitnessRepaired == ~ (losses = MaxLosses /\ pc = "idle" /\ floor = None /\ bytes < own /\ row = 1..MaxTime)
WitnessEndsBeforeNewest ==
  ~ (pc = "idle" /\ floor = None /\ more /\ adv < top /\ sought # {} /\ sought \subseteq row)
=============================================================================
