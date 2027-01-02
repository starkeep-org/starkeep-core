----------------------------- MODULE SharedSets -----------------------------
(***************************************************************************)
(* The copies of several sets of one app in one browser. A set is all       *)
(* users of the app, or a group. SharedCopy.tla models one set in detail.   *)
(* This module asks what the sets do to each other, and what becomes of a   *)
(* person's right in a set. Each set has one entry, and the later change    *)
(* wins.                                                                    *)
(*                                                                          *)
(* One request holds a part for each copy, and one answer names the sets of *)
(* the person with the right in each. Each copy has an ID and a mark of its *)
(* own, so an answer can come too late for one set and in time for another. *)
(* All sets share the room for changes in a request and for news in an      *)
(* answer, so a sync can need several requests.                             *)
(***************************************************************************)
EXTENDS Integers, FiniteSets, TLC

CONSTANTS
  NumSets, Sessions,
  MaxWrites,   \* writes, in the copy and online together
  MaxRights,   \* how often somebody changes the person's right in a set
  MaxAccess,   \* how often the person loses the app or gets the app back
  MaxFails,    \* requests whose answer gets lost
  ChangeRoom,  \* changes that one request holds
  NewsRoom,    \* entries that one answer holds as news
  Rights,      \* the rights that somebody gives
  Later,       \* the sets whose changes the cloud puts off, as with a field that it does not know
  Mut          \* the rule that a failing model takes out, or "none"

Sets == 1..NumSets
Sess == 1..Sessions
Vals == 1..MaxWrites

VARIABLES
  world,  \* [app, right]: whether the person may use the app, and the right in each set
  cloud,  \* each set's entry: [ver, val]
  copy,   \* each set's copy. `mark` is the version that the copy has, and `w` says that `val` waits
  told,   \* the list of refused changes
  slot,   \* each sync
  cnt,
  g       \* what the rules need to know, and no code knows

vars == <<world, cloud, copy, told, slot, cnt, g>>

NoCopy  == [id |-> 0, mark |-> 0, val |-> 0, w |-> FALSE, right |-> "none"]
NoAns   == [kind |-> "none"]
NoStart == [waits |-> {}, ver |-> [x \in Sets |-> 0], rights |-> [x \in Sets |-> {}]]
\* `picked` is the sets whose changes travel, `rest` says that others wait, and `tried`
\* names the changes that the cloud put off in this sync. `lim` is what the cloud read
\* for the request. `req` holds the rights of the person since the request left, and
\* `start` what was true when the sync began. `un` says that an answer told a copy nothing.
Idle    == [st |-> "idle", part |-> [x \in Sets |-> NoCopy], picked |-> {}, rest |-> FALSE,
            tried |-> {}, lim |-> [app |-> FALSE], ans |-> NoAns, req |-> [x \in Sets |-> {}],
            start |-> NoStart, un |-> FALSE]

Init ==
  /\ world = [app |-> TRUE, right |-> [x \in Sets |-> "write"]]
  /\ cloud = [x \in Sets |-> [ver |-> 0, val |-> 0]]
  /\ copy = [x \in Sets |-> NoCopy]
  /\ told = {}
  /\ slot = [s \in Sess |-> Idle]
  /\ cnt = [w |-> 0, rights |-> 0, access |-> 0, fails |-> 0]
  /\ g = [of     |-> [v \in Vals |-> 0],  \* the set of a write in the copy
          done   |-> {},                  \* the writes that the cloud took, or that lost to a later one
          no     |-> {},                  \* the writes that the cloud refused
          gone   |-> {},                  \* replaced, or lost with the app or the set
          other  |-> FALSE,               \* an answer ended the copy of a set that it names
          stays  |-> FALSE,               \* an answer without a set left the set's copy
          beyond |-> FALSE,               \* the cloud took a change without a right
          turn   |-> FALSE,               \* a sync without a fault left a set or a change out
          old    |-> FALSE]               \* a sync without a fault left a right from before it

SetRight(x, r) ==
  /\ cnt.rights < MaxRights /\ world.right[x] # r
  /\ world' = [world EXCEPT !.right[x] = r]
  /\ cnt' = [cnt EXCEPT !.rights = @ + 1]
  /\ slot' = [s \in Sess |-> IF slot[s].st = "idle" THEN slot[s]
                             ELSE [slot[s] EXCEPT !.req[x] = @ \cup {r}, !.start.rights[x] = @ \cup {r}]]
  /\ UNCHANGED <<cloud, copy, told, g>>

FlipApp ==
  /\ cnt.access < MaxAccess
  /\ world' = [world EXCEPT !.app = ~@]
  /\ cnt' = [cnt EXCEPT !.access = @ + 1]
  /\ UNCHANGED <<cloud, copy, told, slot, g>>

\* The copy refuses a change without the right to write at once.
WriteHere(x) ==
  LET v == cnt.w + 1 IN
  /\ v <= MaxWrites /\ copy[x].id # 0 /\ copy[x].right = "write"
  /\ copy' = [copy EXCEPT ![x].val = v, ![x].w = TRUE]
  /\ cnt' = [cnt EXCEPT !.w = v]
  /\ g' = [g EXCEPT !.of[v] = x, !.gone = IF copy[x].w THEN @ \cup {copy[x].val} ELSE @]
  /\ UNCHANGED <<world, cloud, told, slot>>

WriteThere(x) ==
  LET v == cnt.w + 1 IN
  /\ v <= MaxWrites
  /\ cloud' = [cloud EXCEPT ![x] = [ver |-> @.ver + 1, val |-> v]]
  /\ cnt' = [cnt EXCEPT !.w = v]
  /\ UNCHANGED <<world, copy, told, slot, g>>

Waiting == {x \in Sets : copy[x].id # 0 /\ copy[x].w}

\* A sync begins or goes on. The changes that wait longest travel, and those that the
\* cloud put off in this sync come after the others.
Ask(s) ==
  LET x0    == slot[s]
      fresh == x0.st = "idle"
      tried == IF fresh THEN {} ELSE x0.tried
      late(x) == IF Mut = "triedNamesEntry" THEN tried # {} ELSE x \in tried
      before(x, y) == IF late(x) # late(y) THEN late(y) ELSE copy[x].val < copy[y].val
      picked == IF Mut = "firstSetFills" THEN {x \in Waiting : \A y \in Waiting : x <= y}
                ELSE {x \in Waiting : Cardinality({y \in Waiting : before(y, x)}) < ChangeRoom}
  IN
  /\ x0.st \in {"idle", "next"}
  /\ slot' = [slot EXCEPT ![s] =
       [x0 EXCEPT !.st = "sent", !.part = copy, !.picked = picked, !.tried = tried,
                  !.rest = picked # Waiting /\ Mut # "firstSetFills",
                  !.req = [x \in Sets |-> {world.right[x]}],
                  !.un = IF fresh THEN FALSE ELSE @,
                  !.start = IF fresh
                    THEN [waits |-> {copy[x].val : x \in Waiting}, ver |-> [x \in Sets |-> cloud[x].ver],
                          rights |-> [x \in Sets |-> {world.right[x]}]]
                    ELSE @]]
  /\ UNCHANGED <<world, cloud, copy, told, cnt, g>>

\* The cloud reads the person's sets for this request, before the judgment.
Reads(s) ==
  /\ slot[s].st = "sent"
  /\ slot' = [slot EXCEPT ![s].st = "read", ![s].lim = world]
  /\ UNCHANGED <<world, cloud, copy, told, cnt, g>>

\* The cloud judges the changes of the person's sets, and says what each copy lacks.
\* The number of a write is its time, and the later write wins.
Judges(s) ==
  LET x0    == slot[s]
      part  == x0.part
      lim   == x0.lim
      asked == {x \in Sets : part[x].id # 0 /\ lim.right[x] # "none"}
      judged == (x0.picked \cap asked) \ Later
      \* The change arrives again: the cloud had taken it, and its answer got lost.
      repeats(x) == part[x].val = cloud[x].val /\ Mut # "repeatRefused"
      able(x) == \/ repeats(x)
                 \/ IF Mut = "trustsCopy" THEN part[x].right = "write" ELSE lim.right[x] = "write"
      takes(x) == x \in judged /\ able(x) /\ part[x].val > cloud[x].val
      next  == [x \in Sets |-> IF takes(x) THEN [ver |-> cloud[x].ver + 1, val |-> part[x].val] ELSE cloud[x]]
      new(x) == x \in asked /\ next[x].ver > part[x].mark
      full(x) == Cardinality({y \in Sets : y < x /\ new(y)}) >= NewsRoom
  IN
  /\ x0.st = "read"
  /\ IF ~lim.app
       THEN /\ slot' = [slot EXCEPT ![s].st = "done", ![s].ans = [kind |-> "refused"]]
            /\ UNCHANGED <<cloud, g>>
       ELSE /\ cloud' = next
            /\ slot' = [slot EXCEPT ![s].st = "done",
                 ![s].ans = [kind |-> "ok", right |-> lim.right, judged |-> judged,
                             no |-> {x \in judged : ~able(x)},
                             put |-> x0.picked \cap asked \cap Later,
                             now |-> next,
                             news |-> {x \in Sets : new(x) /\ ~full(x)},
                             more |-> {x \in asked : full(x)}]]
            /\ g' = [g EXCEPT !.done = @ \cup {part[x].val : x \in {y \in judged : able(y)}},
                              !.no = @ \cup {part[x].val : x \in {y \in judged : ~able(y)}},
                              !.beyond = @ \/ \E x \in Sets : takes(x) /\ "write" \notin x0.req[x]]
  /\ UNCHANGED <<world, copy, told, cnt>>

Fail(s) ==
  /\ slot[s].st \in {"sent", "read", "done"} /\ cnt.fails < MaxFails
  /\ slot' = [slot EXCEPT ![s] = Idle]
  /\ cnt' = [cnt EXCEPT !.fails = @ + 1]
  /\ UNCHANGED <<world, cloud, copy, told, g>>

\* The code gives each copy a random ID. Here the ID only differs from the ones
\* that an answer can still name.
FreshId(x) == CHOOSE n \in 1..(Sessions + 1) : \A s \in Sess : slot[s].part[x].id # n
WaitsIn(S) == {copy[x].val : x \in {y \in S : copy[y].id # 0 /\ copy[y].w}}

\* The cloud refuses the app. Every set's copy goes, with the list of refused changes.
LandRefusal(s) ==
  /\ slot[s].ans.kind = "refused"
  /\ copy' = [x \in Sets |-> NoCopy]
  /\ told' = {}
  /\ g' = [g EXCEPT !.gone = @ \cup WaitsIn(Sets) \cup told]
  /\ slot' = [slot EXCEPT ![s] = Idle]

LandAnswer(s) ==
  LET x0   == slot[s]
      a    == x0.ans
      part == x0.part
      member == {x \in Sets : a.right[x] # "none"}
      \* An answer counts for a set whose copy is the one that asked, and that no
      \* later answer has reached.
      same(x) == IF Mut = "oneId" THEN part[x].id # 0 /\ copy[1].id = part[1].id
                 ELSE part[x].id # 0 /\ copy[x].id = part[x].id
      mine(x) == same(x) /\ (copy[x].mark = part[x].mark \/ Mut = "noOvertaken")
      left == {x \in Sets : x \notin member /\ mine(x)}
      ends == IF Mut = "oneEndsAll" /\ left # {} THEN Sets
              ELSE IF Mut = "lossIgnored" THEN {} ELSE left
      \* The change that the request carried still waits, and the cloud has judged it.
      over(x) == x \in a.judged /\ copy[x].w /\ part[x].w /\ part[x].val = copy[x].val
      taken(x) ==
        LET waits == copy[x].w /\ ~over(x)
        IN [copy[x] EXCEPT !.mark = IF x \in a.more THEN @ ELSE a.now[x].ver,
                           !.w = waits,
                           !.val = IF ~waits /\ (over(x) \/ x \in a.news) THEN a.now[x].val ELSE @,
                           !.right = IF Mut = "rightBesideNews" /\ x \notin a.news THEN @ ELSE a.right[x]]
      starts(x) == x \in member /\ copy[x].id = 0 /\ part[x].id = 0 /\ Mut # "listIgnored"
      ended(x) == IF Mut = "endKeepsMark" THEN [NoCopy EXCEPT !.mark = copy[x].mark]
                  ELSE IF Mut = "endKeepsWaiting" THEN [NoCopy EXCEPT !.val = copy[x].val, !.w = copy[x].w]
                  ELSE NoCopy
      next(x) ==
        IF x \in ends THEN ended(x)
        ELSE IF starts(x) THEN [copy[x] EXCEPT !.id = FreshId(x), !.right = a.right[x]]
        ELSE IF x \in member /\ mine(x) THEN taken(x)
        ELSE copy[x]
      refused == {part[x].val : x \in {y \in a.no : y \in member /\ mine(y) /\ over(y)}}
      takes == {x \in member : mine(x)}
      \* Whether the sync goes on, as `takeSharedAnswer` and the transport decide it.
      late(x) == IF Mut = "triedNamesEntry" THEN x0.tried # {} ELSE x \in x0.tried
      overtaken == \E x \in Sets : same(x) /\ ~mine(x)
      \* The next request names a set that this one did not.
      begins == Mut # "listIgnored" /\ \E x \in member : part[x].id = 0
      tries == \E x \in a.put \cap takes : ~late(x)
      more == overtaken \/ begins \/ (takes # {} /\ x0.rest) \/ \E x \in takes : x \in a.more \cup a.put
      moved == \/ overtaken \/ begins \/ (left # {} /\ Mut # "lossStandsStill")
               \/ \E x \in takes : \/ x \in a.news
                                     \/ over(x) \/ (x \in a.judged /\ copy[x].w /\ Mut # "newerStandsStill")
               \/ tries /\ (x0.rest \/ a.more # {})
      tried == x0.tried \cup (a.put \cap takes)
      un == x0.un \/ \E x \in Sets : part[x].id # 0 /\ ~same(x)
      goes == more /\ moved
      always(x) == "none" \notin x0.start.rights[x]
      \* What a sync without a fault leaves out.
      misses ==
        \/ \E x \in Sets : next(x).id # 0 /\ next(x).w /\ next(x).val \in x0.start.waits /\ x \notin tried
        \/ \E x \in Sets : always(x) /\ (next(x).id = 0 \/ next(x).mark < x0.start.ver[x])
  IN
  /\ a.kind = "ok"
  /\ copy' = [x \in Sets |-> next(x)]
  /\ told' = (told \ {v \in told : g.of[v] \in left}) \cup (IF Mut = "silentRefusal" THEN {} ELSE refused)
  /\ slot' = [slot EXCEPT ![s] = IF goes THEN [x0 EXCEPT !.st = "next", !.ans = NoAns, !.tried = tried, !.un = un]
                                 ELSE Idle]
  /\ g' = [g EXCEPT !.gone = @ \cup WaitsIn({x \in left : copy[x].id = part[x].id}) \cup {v \in told : g.of[v] \in left},
                    !.other = @ \/ \E x \in member : copy[x].id # 0 /\ next(x).id = 0,
                    !.stays = @ \/ \E x \in left : next(x).id # 0,
                    !.turn = @ \/ (~goes /\ ~un /\ misses),
                    !.old = @ \/ (~goes /\ ~un /\ \E x \in Sets : next(x).id # 0 /\ next(x).right \notin x0.start.rights[x])]

Land(s) ==
  /\ slot[s].st = "done"
  /\ LandRefusal(s) \/ LandAnswer(s)
  /\ UNCHANGED <<world, cloud, cnt>>

Next ==
  \/ FlipApp
  \/ \E x \in Sets : WriteHere(x) \/ WriteThere(x) \/ \E r \in Rights : SetRight(x, r)
  \/ \E s \in Sess : Ask(s) \/ Reads(s) \/ Judges(s) \/ Fail(s) \/ Land(s)

Spec == Init /\ [][Next]_vars
FairSpec ==
  Spec /\ \A s \in Sess : WF_vars(Ask(s)) /\ WF_vars(Reads(s)) /\ WF_vars(Judges(s)) /\ WF_vars(Land(s))

-----------------------------------------------------------------------------
(* Rules *)

\* The loss of one set changes nothing in another one.
OtherSetStays == ~g.other

\* After an answer without a set, the browser holds nothing of the set.
LostSetLeaves == ~g.stays

\* A change waits until the cloud has judged it, or until it left with its set or the app.
NoWaitingLost ==
  \A v \in Vals :
    g.of[v] # 0 /\ v \notin g.done \cup g.no \cup g.gone => copy[g.of[v]].w /\ copy[g.of[v]].val = v

\* The person reads of each refused change, unless a later change replaced it or the
\* set or the app went.
RefusalTold ==
  \A v \in g.no : v \in told \cup g.gone \cup g.done \/ (copy[g.of[v]].w /\ copy[g.of[v]].val = v)

\* The cloud's entry holds no change that the list of refused changes names.
ToldOnlyOfLoss == \A v \in told : cloud[g.of[v]].val # v

\* A mark that names the cloud's version belongs to a copy that has the entry. This
\* holds for a set that comes back, too.
NoEntrySkipped ==
  \A x \in Sets :
    copy[x].id # 0 /\ ~copy[x].w /\ copy[x].mark = cloud[x].ver => copy[x].val = cloud[x].val

\* A change that left with its set never waits in the copy of the set that came back.
GoneStaysGone == \A x \in Sets : copy[x].id # 0 /\ copy[x].w => copy[x].val \notin g.gone

\* The cloud takes a change only with a right to write that the person had at some
\* moment of the request.
NoChangeBeyondTheRight == ~g.beyond

\* The next two rules hold for a browser, which runs one sync at a time. An answer of
\* another sync can bring an older list of sets, and that sync's next request ends it.
\* A sync without a fault brings the news of every set from before its start, and the
\* cloud sees every change that waited then.
EverySetGetsItsTurn == ~g.turn

\* After such a sync, each copy holds a right that the person had during the sync.
RightArrives == ~g.old

\* The browser ends with a true copy of each of the person's sets, and no other one.
Settles ==
  <>[](\A x \in Sets :
         IF world.app /\ world.right[x] # "none"
         THEN /\ copy[x].id # 0 /\ ~copy[x].w /\ copy[x].val = cloud[x].val
              /\ copy[x].right = world.right[x]
         ELSE copy[x].id = 0)

-----------------------------------------------------------------------------
(* Witnesses *)

NeverRefused == told = {}
NeverSeveralRequests == \A s \in Sess : slot[s].st # "next"
NeverBoth == ~(\E s \in Sess : Cardinality(slot[s].picked) = 2)
NeverComesBack == ~(\E x \in Sets : copy[x].id # 0 /\ \E v \in g.gone : g.of[v] = x /\ ~copy[x].w /\ copy[x].val # v)
NeverBetween == \A s \in Sess : ~(slot[s].st = "read" /\ slot[s].lim.right # world.right)
=============================================================================
