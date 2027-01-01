----------------------------- MODULE SharedSets -----------------------------
(***************************************************************************)
(* The copies of several sets of one app on one computer. A set is all      *)
(* users of the app, or a group. SharedCopy.tla models one set in detail.   *)
(* This module asks one question: what does an answer about one set do to   *)
(* the others? Each set has one entry, and the later change wins.           *)
(*                                                                          *)
(* One request holds a part for each copy, and one answer names the sets of *)
(* the person. Each copy has an ID and a mark of its own, so an answer can  *)
(* come too late for one set and in time for another.                       *)
(***************************************************************************)
EXTENDS Integers, FiniteSets, TLC

CONSTANTS
  NumSets, Sessions,
  MaxWrites,   \* writes, on the computer and in the browser together
  MaxFlips,    \* how often the person leaves or joins a set
  MaxAccess,   \* how often the person loses the app or gets the app back
  MaxFails,    \* requests whose answer gets lost
  Mut          \* the rule that a failing model takes out, or "none"

Sets == 1..NumSets
Sess == 1..Sessions
Vals == 1..MaxWrites

VARIABLES
  world,  \* [app, member]: whether the person may use the app, and the person's sets
  cloud,  \* each set's entry: [ver, val]
  copy,   \* each set's copy. `mark` is the version that the copy has, and `w` says that `val` waits
  slot,   \* each sync
  cnt,
  g       \* what the rules need to know, and no code knows

vars == <<world, cloud, copy, slot, cnt, g>>

NoCopy  == [id |-> 0, mark |-> 0, val |-> 0, w |-> FALSE]
NoPart  == [id |-> 0, mark |-> 0, val |-> 0, w |-> FALSE]
NoAns   == [kind |-> "none"]
Idle    == [st |-> "idle", part |-> [x \in Sets |-> NoPart], ans |-> NoAns]

Init ==
  /\ world = [app |-> TRUE, member |-> Sets]
  /\ cloud = [x \in Sets |-> [ver |-> 0, val |-> 0]]
  /\ copy = [x \in Sets |-> NoCopy]
  /\ slot = [s \in Sess |-> Idle]
  /\ cnt = [w |-> 0, flips |-> 0, access |-> 0, fails |-> 0]
  /\ g = [of    |-> [v \in Vals |-> 0],   \* the set of a write on the computer
          done  |-> {},                   \* the writes that the cloud has judged
          gone  |-> {},                   \* replaced, or lost with the app or the set
          other |-> FALSE,                \* an answer ended the copy of a set that it names
          stays |-> FALSE]                \* an answer without a set left the set's copy

FlipSet(x) ==
  /\ cnt.flips < MaxFlips
  /\ world' = [world EXCEPT !.member = IF x \in @ THEN @ \ {x} ELSE @ \cup {x}]
  /\ cnt' = [cnt EXCEPT !.flips = @ + 1]
  /\ UNCHANGED <<cloud, copy, slot, g>>

FlipApp ==
  /\ cnt.access < MaxAccess
  /\ world' = [world EXCEPT !.app = ~@]
  /\ cnt' = [cnt EXCEPT !.access = @ + 1]
  /\ UNCHANGED <<cloud, copy, slot, g>>

WriteHere(x) ==
  LET v == cnt.w + 1 IN
  /\ v <= MaxWrites /\ copy[x].id # 0
  /\ copy' = [copy EXCEPT ![x].val = v, ![x].w = TRUE]
  /\ cnt' = [cnt EXCEPT !.w = v]
  /\ g' = [g EXCEPT !.of[v] = x, !.gone = IF copy[x].w THEN @ \cup {copy[x].val} ELSE @]
  /\ UNCHANGED <<world, cloud, slot>>

WriteThere(x) ==
  LET v == cnt.w + 1 IN
  /\ v <= MaxWrites
  /\ cloud' = [cloud EXCEPT ![x] = [ver |-> @.ver + 1, val |-> v]]
  /\ cnt' = [cnt EXCEPT !.w = v]
  /\ UNCHANGED <<world, copy, slot, g>>

Ask(s) ==
  /\ slot[s].st = "idle"
  /\ slot' = [slot EXCEPT ![s] = [Idle EXCEPT !.st = "sent", !.part = copy]]
  /\ UNCHANGED <<world, cloud, copy, cnt, g>>

\* The cloud judges the changes of the person's sets, and says what each copy lacks.
\* The number of a write is its time, and the later write wins.
Answer(s) ==
  LET part == slot[s].part
      judges(x) == x \in world.member /\ part[x].id # 0 /\ part[x].w
      takes(x) == judges(x) /\ part[x].val > cloud[x].val
      next == [x \in Sets |-> IF takes(x) THEN [ver |-> cloud[x].ver + 1, val |-> part[x].val] ELSE cloud[x]]
  IN
  /\ slot[s].st = "sent"
  /\ IF ~world.app
       THEN /\ slot' = [slot EXCEPT ![s].st = "done", ![s].ans = [kind |-> "refused"]]
            /\ UNCHANGED <<cloud, g>>
       ELSE /\ cloud' = next
            /\ slot' = [slot EXCEPT ![s].st = "done",
                 ![s].ans = [kind |-> "ok", member |-> world.member,
                             news |-> [x \in Sets |->
                               [ver |-> next[x].ver, has |-> judges(x) \/ next[x].ver > part[x].mark, val |-> next[x].val]]]]
            /\ g' = [g EXCEPT !.done = @ \cup {part[x].val : x \in {y \in Sets : judges(y)}}]
  /\ UNCHANGED <<world, copy, cnt>>

Fail(s) ==
  /\ slot[s].st # "idle" /\ cnt.fails < MaxFails
  /\ slot' = [slot EXCEPT ![s] = Idle]
  /\ cnt' = [cnt EXCEPT !.fails = @ + 1]
  /\ UNCHANGED <<world, cloud, copy, g>>

\* The code gives each copy a random ID. Here the ID only differs from the ones
\* that an answer can still name.
FreshId(x) == CHOOSE n \in 1..(Sessions + 1) : \A s \in Sess : slot[s].part[x].id # n
WaitsIn(S) == {copy[x].val : x \in {y \in S : copy[y].id # 0 /\ copy[y].w}}

\* The cloud refuses the app. Every set's copy goes.
LandRefusal(s) ==
  /\ slot[s].ans.kind = "refused"
  /\ copy' = [x \in Sets |-> NoCopy]
  /\ g' = [g EXCEPT !.gone = @ \cup WaitsIn(Sets)]

LandAnswer(s) ==
  LET a    == slot[s].ans
      part == slot[s].part
      \* An answer counts for a set whose copy is the one that asked, and that no
      \* later answer has reached.
      same(x) == IF Mut = "oneId" THEN part[x].id # 0 /\ copy[1].id = part[1].id
                 ELSE part[x].id # 0 /\ copy[x].id = part[x].id
      mine(x) == same(x) /\ (copy[x].mark = part[x].mark \/ Mut = "noOvertaken")
      left == {x \in Sets : x \notin a.member /\ mine(x)}
      ends == IF Mut = "oneEndsAll" /\ left # {} THEN Sets
              ELSE IF Mut = "lossIgnored" THEN {} ELSE left
      taken(x) ==
        LET waits == copy[x].w /\ ~(part[x].w /\ part[x].val = copy[x].val)
            n     == a.news[x]
        IN [copy[x] EXCEPT !.mark = n.ver, !.w = waits,
                           !.val = IF ~waits /\ n.has THEN n.val ELSE @]
      next(x) ==
        IF x \in ends THEN NoCopy
        ELSE IF x \in a.member /\ copy[x].id = 0 /\ part[x].id = 0
          THEN [NoCopy EXCEPT !.id = FreshId(x)]
        ELSE IF x \in a.member /\ mine(x) THEN taken(x)
        ELSE copy[x]
  IN
  /\ a.kind = "ok"
  /\ copy' = [x \in Sets |-> next(x)]
  /\ g' = [g EXCEPT !.gone = @ \cup WaitsIn({x \in left : copy[x].id = part[x].id}),
                    !.other = @ \/ \E x \in a.member : copy[x].id # 0 /\ next(x).id = 0,
                    !.stays = @ \/ \E x \in left : next(x).id # 0]

Land(s) ==
  /\ slot[s].st = "done"
  /\ LandRefusal(s) \/ LandAnswer(s)
  /\ slot' = [slot EXCEPT ![s] = Idle]
  /\ UNCHANGED <<world, cloud, cnt>>

Next ==
  \/ FlipApp
  \/ \E x \in Sets : FlipSet(x) \/ WriteHere(x) \/ WriteThere(x)
  \/ \E s \in Sess : Ask(s) \/ Answer(s) \/ Fail(s) \/ Land(s)

Spec == Init /\ [][Next]_vars
FairSpec == Spec /\ \A s \in Sess : WF_vars(Ask(s)) /\ WF_vars(Answer(s)) /\ WF_vars(Land(s))

-----------------------------------------------------------------------------
(* Rules *)

\* The loss of one set changes nothing in another one.
OtherSetStays == ~g.other

\* After an answer without a set, the computer holds nothing of the set.
LostSetLeaves == ~g.stays

\* A change waits until the cloud has judged it, or until it left with its set or the app.
NoWaitingLost ==
  \A v \in Vals :
    g.of[v] # 0 /\ v \notin g.done \cup g.gone => copy[g.of[v]].w /\ copy[g.of[v]].val = v

\* A mark that names the cloud's version belongs to a copy that has the entry.
NoEntrySkipped ==
  \A x \in Sets :
    copy[x].id # 0 /\ ~copy[x].w /\ copy[x].mark = cloud[x].ver => copy[x].val = cloud[x].val

\* The computer ends with a true copy of each of the person's sets, and no other one.
Settles ==
  <>[](\A x \in Sets :
         IF world.app /\ x \in world.member
         THEN copy[x].id # 0 /\ ~copy[x].w /\ copy[x].val = cloud[x].val
         ELSE copy[x].id = 0)
=============================================================================
