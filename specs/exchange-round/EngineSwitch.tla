---------------------------- MODULE EngineSwitch ----------------------------
(***************************************************************************)
(* Two engines of one channel, one after the other, over the same stores.  *)
(*                                                                         *)
(* A computer stops the library's engine when its account loses common     *)
(* data, and starts a new one when common data comes back. The server goes *)
(* on in between, so a stop is no crash: the old engine ends the round     *)
(* that it is in, and saves what it computed from the state at its start.  *)
(* The new engine must wait for that end.                                  *)
(*                                                                         *)
(* Modelled, for one device and one author: full rounds, files reaching    *)
(* the cloud after their rows, downloads and requests that fail, each save *)
(* of a round by itself, common data that comes and goes any number of     *)
(* times, a crash of the server, and an inbound repair after the device    *)
(* lost a row and its file. BytesWatermark.tla has the rest of a round of  *)
(* one engine, and its rules and names hold here as well.                  *)
(*                                                                         *)
(* Not modelled: the outbound half, whose saves have the same shape, and   *)
(* the uploader, which goes on beside the next one. It sends files by      *)
(* their content, and compares its stored cursors before it moves them.    *)
(***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS
  MaxTime,     \* rows 1..MaxTime, each naming one file
  Limit,       \* rows per response and per file scan
  MaxLosses, MaxCrashes,
  Waits        \* the next engine starts once the last one is at rest. The code: TRUE

VARIABLES
  top, cfile, row, file,  \* rows and files, of the cloud and of the device
  own, bytes, floor,      \* the stored positions; None = never saved
  sought,                 \* lost rows that the armed repair covers
  live,                   \* the engine that runs, or None without common data
  \* What each engine has in memory.
  pc,      \* "idle" | "scan" | "files" | "own" | "floor"
  seed,    \* the rows watermark at the start of the round
  adv,     \* highest row that this round received
  more,    \* the cloud had more
  from,    \* where the file pass started
  scanned, \* the rows of the file pass
  losses, crashes

cloud   == <<top, cfile>>
device  == <<row, file>>
stored  == <<own, bytes, floor>>
memory  == <<pc, seed, adv, more, from, scanned>>
counts  == <<losses, crashes>>
vars    == <<cloud, device, stored, sought, live, memory, counts>>

None == -1
Engines == 1..2
Times == 1..MaxTime
Min2(x, y) == IF x < y THEN x ELSE y
Max2(x, y) == IF x > y THEN x ELSE y
Max(S) == CHOOSE x \in S : \A y \in S : y <= x
Min(S) == CHOOSE x \in S : \A y \in S : x <= y
First(S, n) == {t \in S : Cardinality({u \in S : u < t}) < n}
Lowered(w) == IF floor = None THEN w ELSE Min2(w, floor)
From(initial) == Lowered(IF bytes = None THEN initial ELSE bytes)
AtRest == \A e \in Engines : pc[e] = "idle"

Init ==
  /\ top = 0 /\ cfile = {} /\ row = {} /\ file = {}
  /\ own = 0 /\ bytes = None /\ floor = None /\ sought = {}
  /\ live = 1
  /\ pc = [e \in Engines |-> "idle"]
  /\ seed = [e \in Engines |-> 0] /\ adv = [e \in Engines |-> 0]
  /\ more = [e \in Engines |-> FALSE]
  /\ from = [e \in Engines |-> 0] /\ scanned = [e \in Engines |-> {}]
  /\ losses = 0 /\ crashes = 0

CloudRow ==
  /\ top < MaxTime /\ top' = top + 1
  /\ UNCHANGED <<cfile, device, stored, sought, live, memory, counts>>
CloudFile ==
  /\ \E t \in (1..top) \ cfile : cfile' = cfile \cup {t}
  /\ UNCHANGED <<top, device, stored, sought, live, memory, counts>>

\* The account loses common data. The round that runs goes on to its end.
Off ==
  /\ live # None /\ live' = None
  /\ UNCHANGED <<cloud, device, stored, sought, memory, counts>>
\* reconcileLibrary in sync-supervisor.ts. An engine that has not come to rest
\* is no new one, so its number is taken.
On ==
  /\ live = None
  /\ IF Waits THEN AtRest ELSE TRUE
  /\ \E e \in Engines : pc[e] = "idle" /\ live' = e
  /\ UNCHANGED <<cloud, device, stored, sought, memory, counts>>

\* Advertise, receive, apply every row. Only the engine that runs starts one.
Start(e) ==
  /\ live = e /\ pc[e] = "idle"
  /\ LET owed == {t \in 1..top : t > Lowered(own)}
         got  == First(owed, Limit)
     IN  /\ row' = row \cup got
         /\ adv' = [adv EXCEPT ![e] = IF got = {} THEN 0 ELSE Max(got)]
         /\ more' = [more EXCEPT ![e] = got # owed]
  /\ seed' = [seed EXCEPT ![e] = own]
  /\ pc' = [pc EXCEPT ![e] = "scan"]
  /\ UNCHANGED <<cloud, file, stored, sought, live, from, scanned, counts>>

\* downloadOwedFiles reads where it starts and which files it owes.
Scan(e) ==
  /\ pc[e] = "scan"
  /\ from' = [from EXCEPT ![e] = From(seed[e])]
  /\ scanned' = [scanned EXCEPT ![e] = First({t \in row : t > From(seed[e])}, Limit)]
  /\ pc' = [pc EXCEPT ![e] = "files"]
  /\ UNCHANGED <<cloud, device, stored, sought, live, seed, adv, more, counts>>
\* Any file may fail, so any number of them lands.
Land(e) ==
  /\ pc[e] = "files"
  /\ \E t \in (scanned[e] \cap cfile \cap row) \ file : file' = file \cup {t}
  /\ UNCHANGED <<cloud, row, stored, sought, live, memory, counts>>
FilesDone(e) ==
  /\ pc[e] = "files"
  /\ LET bad == scanned[e] \ file
         run == {t \in scanned[e] : \A b \in bad : t < b}
     IN  bytes' = IF run = {} THEN from[e] ELSE Max(run)
  /\ pc' = [pc EXCEPT ![e] = "own"]
  /\ UNCHANGED <<cloud, device, own, floor, sought, live, seed, adv, more, from, scanned, counts>>

\* Each save writes the whole position that the round computed.
SaveOwn(e) ==
  /\ pc[e] = "own"
  /\ own' = Max2(seed[e], adv[e])
  /\ pc' = [pc EXCEPT ![e] = "floor"]
  /\ UNCHANGED <<cloud, device, bytes, floor, sought, live, seed, adv, more, from, scanned, counts>>
EndRound(e) ==
  /\ pc[e] = "floor"
  /\ floor' = IF floor = None \/ ~more[e] THEN None ELSE Max2(floor, adv[e])
  /\ pc' = [pc EXCEPT ![e] = "idle"]
  /\ UNCHANGED <<cloud, device, own, bytes, sought, live, seed, adv, more, from, scanned, counts>>

\* The server stops, and starts again with a new engine or without one.
Crash ==
  /\ crashes < MaxCrashes /\ crashes' = crashes + 1
  /\ pc' = [e \in Engines |-> "idle"]
  /\ live' \in {None, 1}
  /\ UNCHANGED <<cloud, device, stored, sought, seed, adv, more, from, scanned, losses>>

\* The device loses a row and its file.
Lose ==
  /\ losses < MaxLosses /\ losses' = losses + 1
  /\ \E t \in {u \in row : u <= own} : row' = row \ {t} /\ file' = file \ {t}
  /\ sought' = sought \cap row'
  /\ UNCHANGED <<cloud, stored, live, memory, crashes>>
\* verify() of the engine that runs, under the lock that keeps its rounds out.
ArmRepair ==
  /\ live # None /\ pc[live] = "idle" /\ top <= Lowered(own)
  /\ LET gone == {t \in 1..own : t \notin row}
     IN  /\ gone # {}
         /\ floor' = Max2(floor, Min(gone) - 1)
         /\ sought' = sought \cup {t \in gone : t > floor'}
  /\ UNCHANGED <<cloud, device, own, bytes, live, memory, counts>>

Next == \/ CloudRow \/ CloudFile \/ Off \/ On \/ Crash \/ Lose \/ ArmRepair
        \/ \E e \in Engines :
             Start(e) \/ Scan(e) \/ Land(e) \/ FilesDone(e) \/ SaveOwn(e) \/ EndRound(e)
Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ own \in 0..MaxTime /\ bytes \in -1..MaxTime /\ floor \in -1..MaxTime
  /\ row \subseteq 1..top /\ file \subseteq row /\ cfile \subseteq 1..top
  /\ live \in Engines \cup {None}

\* While no round runs, a row held without its file lies where a later round looks.
NoFileForgotten == AtRest => \A t \in row \ file : t > From(own)
\* A lost row that the repair covers is back, or a later round asks for it.
NoRowForgotten == AtRest => \A t \in sought \ row : t > Lowered(own)
\* At most one engine works. The code holds this by its wait.
OneEngine == Cardinality({e \in Engines : pc[e] # "idle" \/ live = e}) <= 1

\* Witnesses: TLC must report each one violated.
WitnessSwitched ==
  ~ (live = 2 /\ losses = MaxLosses /\ AtRest /\ floor = None /\ sought # {} /\ file = 1..MaxTime)
WitnessOffDuringRound == ~ (live = None /\ ~AtRest)
=============================================================================
