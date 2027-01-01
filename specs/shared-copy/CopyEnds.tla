------------------------------ MODULE CopyEnds ------------------------------
(***************************************************************************)
(* How the copy of one person ends in a browser, and what becomes of the    *)
(* person's changes. BrowserCopy.tla asks who opens a copy and under whose  *)
(* name its changes go up. This model adds what stands outside it: changes  *)
(* that the cloud refuses, groups that the person loses, a sign-in service  *)
(* that is silent, and an answer that the browser cannot store.             *)
(*                                                                          *)
(* One worker holds the copy of person 1. The order of tabs, and an answer  *)
(* of the session that arrives late, stand in BrowserCopy.tla.              *)
(***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS
  NumSets,       \* groups
  MaxActs,       \* changes that the person makes
  MaxRights,     \* rights to write that the person loses
  MaxLosses,     \* groups that the person loses
  MaxSilent,     \* outages of the sign-in service
  MaxExpire,     \* sessions that end by themselves
  MaxIns,        \* sign-ins, of this person or of another one
  MaxLost,       \* requests without an answer
  Bad,           \* why an answer can fail to land: "entry", "name" or "disk"
  MaxBad,        \* how many answers fail to land
  MaxOuts,       \* sign-outs
  MaxRestarts,   \* workers that end at any moment
  Insists,       \* the person repeats the sign-out until it ends, and agrees to each loss
  PoolReturns,   \* each outage ends
  Mut            \* the rule that a failing model takes out, or "none"

Sets == 1..NumSets
Acts == 1..MaxActs

VARIABLES
  world,  \* [sess, pool, mine, may]: whose session the browser has, whether the sign-in
          \* service answers, the person's groups, and the ones that the person may change
  copy,   \* [there, has, q, no, key]: whether the copy exists, the groups whose entries
          \* it shows, the waiting changes, the list of refused ones, whether it has a key.
          \* `bad` says that a removal failed, so the worker deletes the whole copy
  syn,    \* the sync under way
  out,    \* the sign-out under way
  cnt,    \* what is used up
  g       \* what the rules need to know, and no code knows

vars == <<world, copy, syn, out, cnt, g>>

\* `st`: "reg" registers the key; "ask" sends the changes `ids`; "ans" has the answer:
\* the person's groups `mem` and the refused changes `no`. `reg` says that this sync
\* registered the key. `old` says that the copy closed since the request.
NoSync == [st |-> "idle", reg |-> FALSE, ids |-> {}, mem |-> {}, no |-> {}, old |-> FALSE]
\* `st`: "sync" waits for the sign-out's own sync; "leave" asks the app's server to end
\* the session; "left" has its answer. `yes` says that the person gives the changes up,
\* and `off` that the last sync had no answer. `asked` says that the last sign-out named
\* changes, so the person can agree. No code knows `known`, the list at the start.
NoOut == [st |-> "no", known |-> {}, yes |-> FALSE, off |-> FALSE, asked |-> FALSE]

Init ==
  /\ world = [sess |-> 1, pool |-> TRUE, mine |-> Sets, may |-> Sets]
  /\ copy \in {[there |-> TRUE, has |-> Sets, q |-> {}, no |-> {}, key |-> k,
                bad |-> FALSE] : k \in BOOLEAN}
  /\ syn = NoSync
  /\ out = NoOut
  /\ cnt = [acts |-> 0, rights |-> 0, losses |-> 0, silent |-> 0, expire |-> 0, ins |-> 0,
            lost |-> 0, bad |-> 0, outs |-> 0, restarts |-> 0]
  /\ g = [of |-> [a \in Acts |-> 0],  \* the group of each change
          cloud |-> {},               \* the changes that the cloud took
          closed |-> {},              \* the refused ones whose line the person closed
          agreed |-> {},              \* the ones that the person gave up at a sign-out
          left |-> {},                \* the ones that left with a lost group
          full |-> FALSE,             \* a full disk held a removal up, so the whole copy went
          false |-> FALSE,            \* the copy closed although the session went on
          out |-> {},                 \* the groups that an answer left out
          other |-> FALSE,            \* another group left with a lost one
          wrong |-> FALSE]            \* a sign-out ended the session of somebody else

Of(s) == {a \in Acts : g.of[a] \in s}

-----------------------------------------------------------------------------
(* The person and the world *)

\* During the last step of a sign-out, the worker keeps a new change waiting.
Write(s) ==
  LET a == cnt.acts + 1 IN
  /\ cnt.acts < MaxActs /\ copy.there /\ ~copy.bad /\ s \in copy.has /\ out.st \in {"no", "sync"}
  /\ copy' = [copy EXCEPT !.q = @ \cup {a}]
  /\ cnt' = [cnt EXCEPT !.acts = a]
  /\ g' = [g EXCEPT !.of[a] = s]
  /\ UNCHANGED <<world, syn, out>>

\* The person reads the list of refused changes and closes it.
ClosesList ==
  /\ copy.has # {} /\ ~copy.bad /\ out.st = "no" /\ copy.no # {}
  /\ copy' = [copy EXCEPT !.no = {}]
  /\ g' = [g EXCEPT !.closed = @ \cup copy.no]
  /\ UNCHANGED <<world, syn, out, cnt>>

LoseRight(s) ==
  /\ s \in world.may /\ cnt.rights < MaxRights
  /\ world' = [world EXCEPT !.may = @ \ {s}] /\ cnt' = [cnt EXCEPT !.rights = @ + 1]
  /\ UNCHANGED <<copy, syn, out, g>>
LoseGroup(s) ==
  /\ s \in world.mine /\ cnt.losses < MaxLosses
  /\ world' = [world EXCEPT !.mine = @ \ {s}] /\ cnt' = [cnt EXCEPT !.losses = @ + 1]
  /\ UNCHANGED <<copy, syn, out, g>>
FallsSilent ==
  /\ world.pool /\ cnt.silent < MaxSilent
  /\ world' = [world EXCEPT !.pool = FALSE] /\ cnt' = [cnt EXCEPT !.silent = @ + 1]
  /\ UNCHANGED <<copy, syn, out, g>>
Returns ==
  /\ ~world.pool
  /\ world' = [world EXCEPT !.pool = TRUE]
  /\ UNCHANGED <<copy, syn, out, cnt, g>>
Expire ==
  /\ world.sess # 0 /\ cnt.expire < MaxExpire
  /\ world' = [world EXCEPT !.sess = 0] /\ cnt' = [cnt EXCEPT !.expire = @ + 1]
  /\ UNCHANGED <<copy, syn, out, g>>
\* Nobody signs in while the sign-in service is silent.
SignIn(p) ==
  /\ world.pool /\ world.sess # p /\ cnt.ins < MaxIns
  /\ world' = [world EXCEPT !.sess = p] /\ cnt' = [cnt EXCEPT !.ins = @ + 1]
  /\ UNCHANGED <<copy, syn, out, g>>

-----------------------------------------------------------------------------
(* The answers about the session *)

\* What the app's server says about the session of person 1. Without a cookie, nobody
\* is signed in, also during an outage. With one, a silent sign-in service leaves it
\* open, unless the server still has a token and the keys to check it.
AppSays ==
  IF world.sess = 0 THEN {"none"}
  ELSE LET true == IF world.sess = 1 THEN "mine" ELSE "none" IN
       IF world.pool THEN {true}
       ELSE {true, IF Mut = "outageEnds" THEN "none" ELSE "unknown"}

\* The cloud answers an exchange with "nobody is signed in" also when it cannot read
\* the keys of the sign-in service. Each of its servers reads them for itself.
CloudSays ==
  IF world.sess # 1 THEN {"none"} ELSE IF world.pool THEN {"mine"} ELSE {"mine", "none"}

\* The entries leave every tab. The waiting changes and the list stay.
Close(c) == [c EXCEPT !.has = {}]
Closes(ghost) == [ghost EXCEPT !.false = @ \/ world.sess = 1]

\* A page asks for the session, as at an opening.
Probe ==
  /\ copy.there /\ copy.has # {} /\ "none" \in AppSays
  /\ copy' = Close(copy)
  /\ g' = Closes(g)
  /\ syn' = [syn EXCEPT !.old = syn.st # "idle"]
  /\ UNCHANGED <<world, out, cnt>>

-----------------------------------------------------------------------------
(* A sync *)

\* The sync ends. `off` says that it had no answer.
Ends(off) ==
  /\ syn' = NoSync
  /\ out' = [out EXCEPT !.off = out.st = "sync" /\ off]

\* The sync says that nobody is signed in.
EndsSignedOut == Ends(FALSE) /\ copy' = Close(copy) /\ g' = Closes(g)

SyncBegins ==
  /\ copy.there /\ ~copy.bad /\ syn.st = "idle"
  /\ syn' = [NoSync EXCEPT !.st = IF copy.key THEN "ask" ELSE "reg", !.ids = copy.q]
  /\ UNCHANGED <<world, copy, out, cnt, g>>

Registers ==
  /\ syn.st = "reg"
  /\ \E says \in AppSays :
       CASE says = "mine" -> /\ copy' = [copy EXCEPT !.key = TRUE]
                             /\ syn' = [syn EXCEPT !.st = "ask", !.reg = TRUE, !.ids = copy.q]
                             /\ UNCHANGED <<out, g>>
         [] says = "none" -> EndsSignedOut
         [] says = "unknown" -> Ends(Mut \in {"stopsOffline", "asksNothing"}) /\ UNCHANGED <<copy, g>>
  /\ UNCHANGED <<world, cnt>>

\* The cloud judges the changes with the groups and the rights that the person has now.
Asks ==
  /\ syn.st = "ask"
  /\ \E says \in CloudSays :
       IF says = "mine"
         THEN LET mine == syn.ids \cap Of(world.mine) no == mine \ Of(world.may) IN
              /\ syn' = [syn EXCEPT !.st = "ans", !.mem = world.mine, !.no = no]
              /\ g' = [g EXCEPT !.cloud = @ \cup (mine \ no)]
              /\ UNCHANGED <<copy, out>>
       \* The cloud forgets a key, so the browser registers it once more and asks again.
       ELSE IF ~syn.reg THEN syn' = [syn EXCEPT !.st = "reg"] /\ UNCHANGED <<copy, out, g>>
       \* The app's server has just confirmed the session, so the cloud's word ends nothing.
       ELSE IF Mut = "cloudEnds" THEN EndsSignedOut
       ELSE Ends(FALSE) /\ UNCHANGED <<copy, g>>
  /\ UNCHANGED <<world, cnt>>

Lands ==
  LET lost == copy.has \ syn.mem
      gone == Of(Sets \ syn.mem)
      keep == [copy EXCEPT !.has = @ \ lost, !.q = @ \ gone, !.no = @ \ gone]
      all  == [copy EXCEPT !.bad = TRUE]
      judged(c, ghost) ==
        [ghost EXCEPT !.left = @ \cup (gone \cap (copy.q \cup copy.no)),
                      !.out = @ \cup lost,
                      !.other = @ \/ (c.has \cap syn.mem # copy.has \cap syn.mem /\ ~ghost.full)]
  IN
  /\ syn.st = "ans"
  /\ \/ \* A closed copy takes no answer to a request from before.
        /\ syn.old /\ UNCHANGED <<copy, g, cnt>>
     \/ /\ ~syn.old
        /\ LET c == [keep EXCEPT !.has = syn.mem, !.q = @ \ syn.ids,
                                 !.no = @ \cup (syn.no \cap copy.q)] IN
           /\ copy' = c
           /\ g' = judged([c EXCEPT !.has = @ \cap copy.has], g)
        /\ UNCHANGED cnt
     \/ \* The answer cannot be stored. The lost groups leave in any case, and the
        \* whole copy goes when this removal fails too.
        /\ ~syn.old /\ cnt.bad < MaxBad
        /\ cnt' = [cnt EXCEPT !.bad = @ + 1]
        /\ \E why \in Bad :
             LET takes == lost # {} /\ \/ why = "disk" \/ Mut = "failureTakesAll"
                                       \/ (why = "name" /\ Mut = "namesTakeAll")
                 c == IF lost = {} THEN copy ELSE IF takes THEN all
                      ELSE IF Mut = "lostStays" THEN copy ELSE keep
             IN /\ copy' = c
                /\ g' = judged(c, [g EXCEPT !.full = @ \/ (lost # {} /\ why = "disk")])
  /\ Ends(FALSE)
  /\ UNCHANGED world

\* The removal of a lost group failed, so the worker deletes the whole copy.
AllGoes ==
  /\ copy.bad
  /\ copy' = [copy EXCEPT !.has = {}, !.q = {}, !.no = {}, !.bad = FALSE]
  /\ syn' = NoSync /\ out' = NoOut
  /\ UNCHANGED <<world, cnt, g>>

\* The worker ends at any moment, and a new one opens the copy.
Restarts ==
  /\ copy.there /\ cnt.restarts < MaxRestarts
  /\ cnt' = [cnt EXCEPT !.restarts = @ + 1]
  /\ copy' = [copy EXCEPT !.bad = FALSE]
  /\ syn' = NoSync /\ out' = NoOut
  /\ UNCHANGED <<world, g>>

NoAnswer ==
  /\ syn.st # "idle" /\ cnt.lost < MaxLost
  /\ cnt' = [cnt EXCEPT !.lost = @ + 1]
  /\ Ends(TRUE)
  /\ UNCHANGED <<world, copy, g>>

-----------------------------------------------------------------------------
(* The sign-out *)

\* The person can agree to a loss that the last sign-out named.
OutBegins(yes) ==
  /\ copy.there /\ ~copy.bad /\ out.st = "no"
  /\ yes => out.asked
  /\ IF Insists THEN yes = out.asked ELSE cnt.outs < MaxOuts
  /\ out' = [NoOut EXCEPT !.st = "sync", !.known = copy.no, !.yes = yes]
  /\ cnt' = IF Insists THEN cnt ELSE [cnt EXCEPT !.outs = @ + 1]
  /\ UNCHANGED <<world, copy, syn, g>>

\* After its sync, or after the deadline, the worker counts what the person would lose:
\* each waiting change, and each one on the list. An app shows a sign-out without a
\* connection as such, and asks nothing.
Decides ==
  LET list == CASE Mut = "forgetsLoss" -> {}
                [] Mut = "countsNoOlder" -> copy.no \ out.known
                [] Mut = "countsLoss" ->
                     IF Cardinality(copy.no) > Cardinality(out.known) THEN copy.no ELSE {}
                [] OTHER -> copy.no
      names == copy.q \cup list # {} /\ ~out.yes
  IN
  /\ out.st = "sync" /\ ~copy.bad
  /\ \/ /\ names \/ (Mut = "stopsOffline" /\ out.off)
        /\ out' = [NoOut EXCEPT !.asked = ~out.off]
     \/ /\ ~names /\ ~(Mut = "stopsOffline" /\ out.off)
        /\ out' = [out EXCEPT !.st = "leave"]
  /\ UNCHANGED <<world, copy, syn, cnt, g>>

\* The app's server ends the session of this person alone. It answers also while the
\* sign-in service is silent. The token then still names the person of the session,
\* unchecked. The browser can have no token left, and nobody can tell then.
SessionEnds ==
  /\ out.st = "leave"
  /\ \E token \in IF world.pool THEN {TRUE} ELSE BOOLEAN :
       LET other == world.sess = 2
           sees  == token /\ (world.pool \/ Mut # "readsNoName") IN
       /\ world' = IF other /\ sees THEN world ELSE [world EXCEPT !.sess = 0]
       /\ g' = [g EXCEPT !.wrong = @ \/ (other /\ token /\ ~sees)]
  /\ out' = [out EXCEPT !.st = "left"]
  /\ UNCHANGED <<copy, syn, cnt>>

\* The request or its answer gets lost, and everything stays.
OutFails ==
  /\ out.st \in {"leave", "left"} /\ cnt.lost < MaxLost
  /\ cnt' = [cnt EXCEPT !.lost = @ + 1]
  /\ out' = NoOut
  /\ UNCHANGED <<world, copy, syn, g>>

CopyGoes ==
  /\ out.st = "left"
  /\ copy' = [there |-> FALSE, has |-> {}, q |-> {}, no |-> {}, key |-> FALSE,
              bad |-> FALSE]
  /\ g' = IF out.yes THEN [g EXCEPT !.agreed = @ \cup copy.q \cup copy.no] ELSE g
  /\ syn' = NoSync
  /\ out' = NoOut
  /\ UNCHANGED <<world, cnt>>

-----------------------------------------------------------------------------

Sync == SyncBegins \/ Registers \/ Asks \/ Lands \/ AllGoes
Next ==
  \/ \E s \in Sets : Write(s) \/ LoseRight(s) \/ LoseGroup(s)
  \/ FallsSilent \/ Returns \/ Expire \/ SignIn(1) \/ SignIn(2)
  \/ ClosesList \/ Probe \/ Sync \/ NoAnswer \/ Restarts
  \/ OutBegins(TRUE) \/ OutBegins(FALSE) \/ Decides \/ SessionEnds \/ OutFails \/ CopyGoes

Spec == Init /\ [][Next]_vars

\* The browser goes on with its syncs, and a person who wants to sign out tries again.
FairSpec ==
  /\ Spec
  /\ WF_vars(Sync) /\ WF_vars(Decides) /\ WF_vars(SessionEnds) /\ WF_vars(CopyGoes)
  /\ Insists => WF_vars(OutBegins(TRUE) \/ OutBegins(FALSE))
  /\ PoolReturns => WF_vars(Returns)

-----------------------------------------------------------------------------
(* Rules *)

\* A change of the person is in the cloud, waits, or stands on the list, unless the person
\* closed its line or agreed to the loss at a sign-out. Two losses have no word: the changes of a lost group
\* leave with it, and a full disk that holds a removal up takes the whole copy.
NoSilentLoss ==
  g.full \/ \A a \in 1..cnt.acts :
    a \in g.cloud \cup copy.q \cup copy.no \cup g.closed \cup g.agreed \cup g.left

\* The copy closes only when the session has ended.
OutageEndsNothing == ~g.false

\* A lost group leaves with the answer that leaves it out, also when the answer cannot
\* be stored, and no other group leaves with it. Only a worker that ends between a
\* failed removal and the deletion of the copy leaves the group to the next sync.
LostGroupLeaves == copy.has \cap g.out = {} \/ copy.bad \/ cnt.restarts > 0
LostGroupLeavesAtLast == (copy.has \cap g.out # {}) ~> (copy.has \cap g.out = {})
OtherGroupStays == ~g.other

\* No sign-out ends the app's session of another person, as long as a token names them.
EndsOwnSession == ~g.wrong

\* After a sign-out, neither the copy nor the session of the person is there.
GoneIsGone == ~copy.there => copy.q = {} /\ copy.has = {}

\* A person who agrees to each loss gets signed out.
SignOutEnds == <>(~copy.there)

\* Other people's entries leave after the session ended, unless the person signs in again.
SessionCloses == (world.sess # 1 /\ copy.has # {}) ~> (copy.has = {} \/ world.sess = 1)

-----------------------------------------------------------------------------
(* Witnesses *)

NeverNamesLoss == ~(out.asked /\ copy.q = {} /\ copy.no # {})
NeverOlderListGoes == ~(out.st = "sync" /\ out.known \ copy.no # {} /\ copy.no \ out.known # {})
NeverOutInSilence == ~(~copy.there /\ ~world.pool /\ cnt.expire = 0)
NeverOpenInSilence == ~(syn.reg /\ syn.st = "ans" /\ ~world.pool)
NeverRestartsBeforeGoing == ~(cnt.restarts > 0 /\ copy.has \cap g.out # {})
NeverSilentCloud == ~(~world.pool /\ world.sess = 1 /\ syn.st = "reg" /\ copy.key)
NeverFailsBesideLoss == ~(cnt.bad > 0 /\ g.left # {} /\ copy.q # {} /\ copy.has # {} /\ ~g.full)
NeverClosedWithWaiting == ~(copy.there /\ copy.has = {} /\ copy.q # {} /\ copy.no # {})
=============================================================================
