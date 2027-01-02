----------------------------- MODULE BrowserCopy ----------------------------
(***************************************************************************)
(* One browser with several tabs, and the copies of the people who use it.  *)
(* SharedCopy.tla models what a sync does to the entries of one copy. This  *)
(* model asks who opens a copy, who may see it, and under whose name its    *)
(* changes reach the cloud.                                                 *)
(*                                                                          *)
(* Each person has a copy and a lock of its own. The tab with the lock has  *)
(* the worker, and the worker alone opens the copy. The browser remembers   *)
(* one person for the app. The app's server alone ends the session, so a    *)
(* sign-out needs its answer. The session of the platform's sign-in page    *)
(* stands outside the model.                                                *)
(***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS
  NumTabs, NumPeople,
  MaxActs,     \* changes that people make
  MaxNet,      \* how often the connection goes
  MaxEnds,     \* tabs that end at any moment
  MaxOuts,     \* sign-outs
  MaxIns,      \* sign-ins
  MaxExpire,   \* sessions of the app that run out
  MaxForget,   \* keys that the cloud forgets
  Mut          \* the rule that a failing model takes out, or "none"

Tabs   == 1..NumTabs
People == 1..NumPeople
Acts   == 1..MaxActs

VARIABLES
  tab,    \* each tab
  cp,     \* each person's copy: [open, full, q]. `full` says that it holds entries without a waiting change
  disk,   \* what the browser keeps beside the copies: [rem, gen]
  srv,    \* [sess, key]: whose session the browser has, and for whom the cloud knows each copy's key
  got,    \* the changes that the cloud took: [id, by, as]
  net,    \* whether the browser has a connection
  cnt,    \* what is used up
  g       \* what the rules need to know, and no code knows

vars == <<tab, cp, disk, srv, got, net, cnt, g>>

\* `st`: "off"; "load" asks who is signed in; "show" shows the copy of `p`;
\* "leave" asks the server to end the session; "left" has its answer and deletes the
\* copy; "ask" shows the sign-in. `no` says that the person gives waiting changes up.
\* `msg` says that a message of another tab is on its way. `pr` and `v` are the
\* question for the session and its answer, `pg` the count of ends when it began.
\* `lead` is the person whose lock the tab has. `act` is a change that the page
\* waits for, `try` the number in its ID, `ok` an answer on its way, and `mem`
\* what the worker has not stored. `x` is the request of a sync.
NoX == [st |-> "no", ids |-> {}, pg |-> 0]
Off == [st |-> "off", p |-> 0, msg |-> FALSE, pr |-> "no", v |-> 0, pg |-> 0, lead |-> 0,
        no |-> FALSE, act |-> 0, try |-> 1, ok |-> FALSE, mem |-> {}, x |-> NoX]
Empty == [open |-> FALSE, full |-> FALSE, q |-> {}]

Init ==
  /\ tab = [t \in Tabs |-> Off]
  /\ cp = [p \in People |-> IF p = 1 THEN [open |-> TRUE, full |-> TRUE, q |-> {}] ELSE Empty]
  /\ disk = [rem |-> 1, gen |-> 0]
  /\ srv = [sess |-> 1, key |-> [p \in People |-> IF p = 1 THEN 1 ELSE 0]]
  /\ got = {}
  /\ net = TRUE
  /\ cnt = [acts |-> 0, net |-> 0, ends |-> 0, outs |-> 0, ins |-> 0, expire |-> 0, forget |-> 0]
  /\ g = [who |-> [a \in Acts |-> 0],       \* the person who made a change
          done |-> {},                      \* the changes that a page showed as done
          dropped |-> {},                   \* the changes that a person gave up at a sign-out
          out |-> [p \in People |-> FALSE], \* whether the person signed out and has not signed in since
          wrong |-> FALSE]                  \* a sign-out ended the app's session of somebody else

-----------------------------------------------------------------------------
(* The copy and its ends *)

\* Every other tab of the person hears of the end.
Tell(tabs, t, p) ==
  [x \in Tabs |-> IF x # t /\ tabs[x].st \in {"load", "show", "leave", "left"} /\ tabs[x].p \in {0, p}
                  THEN [tabs[x] EXCEPT !.msg = TRUE] ELSE tabs[x]]

\* A closed copy holds of the entries only the ones with a waiting change.
\* `SharedCopy.tla` holds the list of refused changes, which stays too.
Shut(c) == [open |-> FALSE, full |-> (Mut = "closedKeepsAll" /\ c.q # {} /\ c.full), q |-> c.q]

\* The tab lets the copy go, with the lock. A change without an answer does not count as done.
Gone(x, st) == [x EXCEPT !.st = st, !.p = 0, !.lead = 0, !.no = FALSE, !.act = 0, !.try = 1,
                         !.ok = FALSE, !.mem = {}, !.pr = "no", !.v = 0, !.msg = FALSE, !.x = NoX]

\* The count of ends goes up when an open copy closes.
Ended(n, p) == IF p # 0 /\ cp[IF p = 0 THEN 1 ELSE p].open THEN n + 1 ELSE n

Leads(p) == {t \in Tabs : tab[t].lead = p}

-----------------------------------------------------------------------------
(* A page opens *)

OpenTab(t) ==
  /\ tab[t].st \in {"off", "ask"}
  /\ tab' = [tab EXCEPT ![t] = [Off EXCEPT !.st = "load", !.pr = "asked", !.pg = disk.gen]]
  /\ UNCHANGED <<cp, disk, srv, got, net, cnt, g>>

Answered(t) ==
  /\ net /\ tab[t].pr = "asked"
  /\ tab' = [tab EXCEPT ![t].pr = "answered", ![t].v = srv.sess]
  /\ UNCHANGED <<cp, disk, srv, got, net, cnt, g>>

\* After one second without an answer, the page shows the copy of the remembered person.
ShowsEarly(t) ==
  LET p == disk.rem IN
  /\ tab[t].st = "load" /\ p # 0 /\ cp[p].open
  /\ tab' = [tab EXCEPT ![t].st = "show", ![t].p = p]
  /\ UNCHANGED <<cp, disk, srv, got, net, cnt, g>>

\* The answer about the session arrives. One that began before the end of a copy
\* says nothing any more, and the page asks again.
AnswerLands(t) ==
  LET x   == tab[t]
      old == x.pg # disk.gen /\ Mut # "oldAnswer"
      r   == disk.rem
  IN
  /\ x.pr = "answered" /\ x.st \in {"load", "show"}
  /\ \/ /\ old
        /\ tab' = [tab EXCEPT ![t].pr = "asked", ![t].pg = disk.gen]
        /\ UNCHANGED <<cp, disk>>
     \/ /\ ~old
        /\ IF x.v = 0
             THEN \* Nobody is signed in.
               /\ cp' = IF r = 0 THEN cp ELSE [cp EXCEPT ![r] = Shut(@)]
               /\ disk' = [disk EXCEPT !.gen = Ended(@, r)]
               /\ tab' = Tell([tab EXCEPT ![t] = Gone(@, "ask")], t, r)
           ELSE \* The person's copy opens. That of another person closes.
               /\ cp' = [p \in People |-> IF p = x.v THEN [cp[p] EXCEPT !.open = TRUE]
                                          ELSE IF p = r THEN Shut(cp[p]) ELSE cp[p]]
               /\ disk' = [disk EXCEPT !.rem = x.v, !.gen = IF r = x.v THEN @ ELSE Ended(@, r)]
               /\ LET mine == [(IF x.p \in {0, x.v} THEN x ELSE Gone(x, "load"))
                                 EXCEPT !.st = "show", !.p = x.v, !.pr = "no", !.v = 0] IN
                  tab' = IF r \in {0, x.v} \/ Mut = "tellsNobody" THEN [tab EXCEPT ![t] = mine]
                         ELSE Tell([tab EXCEPT ![t] = mine], t, r)
  /\ UNCHANGED <<srv, got, net, cnt, g>>

\* A tab hears that the copy closed.
Hears(t) ==
  /\ tab[t].msg /\ tab[t].st \notin {"leave", "left"}
  /\ tab' = [tab EXCEPT ![t] =
       IF tab[t].p \in {0, disk.rem} /\ disk.rem # 0 /\ cp[disk.rem].open
       THEN [@ EXCEPT !.msg = FALSE]
       ELSE Gone(@, "ask")]
  /\ UNCHANGED <<cp, disk, srv, got, net, cnt, g>>

\* The lock goes to one tab.
Lead(t) ==
  /\ tab[t].st = "show" /\ tab[t].lead = 0 /\ ~tab[t].msg
  /\ Leads(tab[t].p) = {} \/ Mut = "noLock"
  /\ tab' = [tab EXCEPT ![t].lead = tab[t].p]
  /\ UNCHANGED <<cp, disk, srv, got, net, cnt, g>>

-----------------------------------------------------------------------------
(* Changes *)

Leaves(p) == \E t \in Tabs : tab[t].st \in {"leave", "left"} /\ tab[t].p = p

PageActs(t) ==
  LET a == cnt.acts + 1 IN
  /\ tab[t].st = "show" /\ tab[t].act = 0 /\ cnt.acts < MaxActs
  /\ tab' = [tab EXCEPT ![t].act = a, ![t].try = 1]
  /\ cnt' = [cnt EXCEPT !.acts = a]
  /\ g' = [g EXCEPT !.who[a] = tab[t].p]
  /\ UNCHANGED <<cp, disk, srv, got, net>>

\* The worker stores the change, and answers after the commit. A change that the
\* copy or the cloud knows by its ID is the same one. During a sign-out, the worker
\* keeps a new change waiting until it knows whether the copy goes.
Stores(t, l) ==
  LET p == tab[t].p id == <<tab[t].act, tab[t].try>> IN
  /\ tab[t].act # 0 /\ ~tab[t].ok /\ tab[t].st = "show"
  /\ tab[l].lead = p /\ cp[p].open /\ (~Leaves(p) \/ Mut = "storesOn")
  /\ IF Mut = "answersEarly"
       THEN /\ tab' = [tab EXCEPT ![t].ok = TRUE, ![l].mem = @ \cup {id}]
            /\ UNCHANGED cp
     ELSE /\ tab' = [tab EXCEPT ![t].ok = TRUE]
          /\ cp' = [cp EXCEPT ![p].q = @ \cup {id}]
  /\ UNCHANGED <<disk, srv, got, net, cnt, g>>
StoresLate(l) ==
  /\ tab[l].mem # {} /\ cp[tab[l].lead].open
  /\ cp' = [cp EXCEPT ![tab[l].lead].q = @ \cup tab[l].mem]
  /\ tab' = [tab EXCEPT ![l].mem = {}]
  /\ UNCHANGED <<disk, srv, got, net, cnt, g>>

ShowsDone(t) ==
  /\ tab[t].ok
  /\ g' = [g EXCEPT !.done = @ \cup {tab[t].act}]
  /\ tab' = [tab EXCEPT ![t].act = 0, ![t].try = 1, ![t].ok = FALSE]
  /\ UNCHANGED <<cp, disk, srv, got, net, cnt>>

\* A tab ends, and its lock goes. The answers of its worker are lost, and a page
\* that waits for one asks the next worker again, with the same ID.
EndTab(t) ==
  /\ tab[t].st # "off" /\ cnt.ends < MaxEnds
  /\ tab' = [x \in Tabs |->
       IF x = t THEN Off
       ELSE IF tab[t].lead # 0 /\ tab[x].p = tab[t].lead /\ tab[x].act # 0
         THEN [tab[x] EXCEPT !.ok = FALSE, !.try = IF Mut = "newId" THEN 2 ELSE @]
       ELSE tab[x]]
  /\ cnt' = [cnt EXCEPT !.ends = @ + 1]
  /\ UNCHANGED <<cp, disk, srv, got, net, g>>

-----------------------------------------------------------------------------
(* A sync *)

SyncBegins(t) ==
  LET p == tab[t].lead IN
  /\ p # 0 /\ net /\ tab[t].x.st = "no" /\ cp[p].open
  /\ ~cp[p].full \/ cp[p].q # {} \/ srv.sess # p
  /\ tab' = [tab EXCEPT ![t].x = [st |-> "sent", ids |-> cp[p].q, pg |-> disk.gen]]
  /\ UNCHANGED <<cp, disk, srv, got, net, cnt, g>>

\* The cloud takes changes for the person of the key, when the session is theirs
\* too. A browser without a key registers one, and names the person of the copy.
SyncArrives(t) ==
  LET p   == tab[t].lead
      key == IF srv.key[p] # 0 THEN srv.key[p]
             ELSE IF Mut = "registersAnyone" \/ srv.sess = p THEN srv.sess ELSE 0
      yes == srv.sess # 0 /\ key = srv.sess
  IN
  /\ net /\ tab[t].x.st = "sent"
  /\ srv' = [srv EXCEPT !.key[p] = key]
  /\ got' = IF yes THEN got \cup {[id |-> i, by |-> p, as |-> srv.sess] : i \in tab[t].x.ids} ELSE got
  /\ tab' = [tab EXCEPT ![t].x.st = IF yes THEN "ok" ELSE "no one"]
  /\ UNCHANGED <<cp, disk, net, cnt, g>>

SyncLands(t) ==
  LET x == tab[t].x p == tab[t].lead IN
  /\ \/ /\ x.st = "ok"
        \* A closed copy takes no answer, and neither does one that closed meanwhile.
        /\ cp' = IF (cp[p].open /\ x.pg = disk.gen) \/ Mut = "lateFills"
                 THEN [cp EXCEPT ![p].q = @ \ x.ids, ![p].full = TRUE] ELSE cp
        /\ tab' = [tab EXCEPT ![t].x = NoX]
        /\ UNCHANGED disk
     \/ /\ x.st = "no one"
        \* Another person's session, or none. An open copy of the person closes in every tab.
        /\ cp' = [cp EXCEPT ![p] = Shut(@)]
        /\ disk' = [disk EXCEPT !.gen = Ended(@, p)]
        /\ tab' = Tell([tab EXCEPT ![t] = IF @.st \in {"leave", "left"} THEN [@ EXCEPT !.x = NoX, !.msg = TRUE]
                                          ELSE Gone(@, "ask")], t, p)
  /\ UNCHANGED <<srv, got, net, cnt, g>>

-----------------------------------------------------------------------------
(* The sign-out *)

\* The waiting changes reach the cloud first, or the person gives them up. Then the
\* worker asks the app's server to end the session.
SignOutBegins(t, no) ==
  LET p == tab[t].p IN
  /\ tab[t].st = "show" /\ ~tab[t].msg /\ ~Leaves(p) /\ cnt.outs < MaxOuts
  /\ cp[p].q = {} \/ no
  /\ cnt' = [cnt EXCEPT !.outs = @ + 1]
  /\ tab' = [tab EXCEPT ![t].st = "leave", ![t].no = no]
  /\ cp' = IF Mut = "copyFirst" THEN [cp EXCEPT ![p] = Empty] ELSE cp
  /\ UNCHANGED <<disk, srv, got, net, g>>

\* The server ends the session of this person alone. The cookie goes with the answer.
SessionEnds(t) ==
  LET other == srv.sess \notin {0, tab[t].p} IN
  /\ tab[t].st = "leave" /\ net
  /\ srv' = IF other /\ Mut # "namesNobody" THEN srv ELSE [srv EXCEPT !.sess = 0]
  /\ g' = [g EXCEPT !.wrong = @ \/ (other /\ Mut = "namesNobody")]
  /\ tab' = [tab EXCEPT ![t].st = "left"]
  /\ UNCHANGED <<cp, disk, got, net, cnt>>

\* The request or its answer gets lost. The page says that the sign-out needs a
\* connection, and the copy stays. When the session ended without the answer, the
\* next sync or the next page closes the copy.
SignOutFails(t) ==
  /\ tab[t].st \in {"leave", "left"}
  /\ tab' = [tab EXCEPT ![t].st = "show", ![t].no = FALSE]
  /\ UNCHANGED <<cp, disk, srv, got, net, cnt, g>>

CopyGoes(t) ==
  LET p == tab[t].p IN
  /\ tab[t].st = "left"
  /\ cp' = [cp EXCEPT ![p] = Empty]
  /\ disk' = [disk EXCEPT !.rem = IF @ = p THEN 0 ELSE @, !.gen = @ + 1]
  /\ srv' = [srv EXCEPT !.key[p] = 0]
  /\ g' = [g EXCEPT !.out[p] = srv.sess # p,
                   !.dropped = IF tab[t].no THEN @ \cup {i[1] : i \in cp[p].q} ELSE @]
  /\ tab' = Tell([tab EXCEPT ![t] = Gone(@, "ask")], t, p)
  /\ UNCHANGED <<got, net, cnt>>

-----------------------------------------------------------------------------
(* The world *)

FlipNet ==
  /\ ~net \/ cnt.net < MaxNet
  /\ net' = ~net
  /\ cnt' = IF net THEN [cnt EXCEPT !.net = @ + 1] ELSE cnt
  /\ UNCHANGED <<tab, cp, disk, srv, got, g>>

SignIn(p) ==
  /\ net /\ cnt.ins < MaxIns
  /\ cnt' = [cnt EXCEPT !.ins = @ + 1]
  /\ srv' = [srv EXCEPT !.sess = p]
  /\ g' = [g EXCEPT !.out[p] = FALSE]
  /\ UNCHANGED <<tab, cp, disk, got, net>>

Expire ==
  /\ srv.sess # 0 /\ cnt.expire < MaxExpire
  /\ cnt' = [cnt EXCEPT !.expire = @ + 1]
  /\ srv' = [srv EXCEPT !.sess = 0]
  /\ UNCHANGED <<tab, cp, disk, got, net, g>>

Forget(p) ==
  /\ srv.key[p] # 0 /\ cnt.forget < MaxForget
  /\ cnt' = [cnt EXCEPT !.forget = @ + 1]
  /\ srv' = [srv EXCEPT !.key[p] = 0]
  /\ UNCHANGED <<tab, cp, disk, got, net, g>>

Next ==
  \/ FlipNet \/ Expire
  \/ \E p \in People : SignIn(p) \/ Forget(p)
  \/ \E t \in Tabs :
       \/ OpenTab(t) \/ Answered(t) \/ ShowsEarly(t) \/ AnswerLands(t) \/ Hears(t) \/ Lead(t)
       \/ PageActs(t) \/ StoresLate(t) \/ ShowsDone(t) \/ EndTab(t)
       \/ SyncBegins(t) \/ SyncArrives(t) \/ SyncLands(t)
       \/ SignOutBegins(t, TRUE) \/ SignOutBegins(t, FALSE) \/ SessionEnds(t) \/ SignOutFails(t) \/ CopyGoes(t)
       \/ \E l \in Tabs : Stores(t, l)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Rules *)

\* At most one worker has a person's copy open.
OneWriter == \A p \in People : Cardinality(Leads(p)) <= 1

Ids == UNION {cp[p].q : p \in People} \cup {r.id : r \in got}

\* A change that a page showed as done waits in a copy, or the cloud has it, or
\* the person gave it up at a sign-out.
AnsweredIsStored == \A a \in g.done : a \in g.dropped \/ \E i \in Ids : i[1] = a

\* A change that a page sends again counts once.
RepeatIsOneChange == \A i, j \in Ids : i[1] = j[1] => i = j

\* A closed copy holds of the entries only the ones with a waiting change.
ClosedHoldsOwnChanges == \A p \in People : ~cp[p].open => ~cp[p].full

\* No change goes out under another name, and it waits in the copy of its author.
OwnNameAlone ==
  /\ \A r \in got : r.as = r.by /\ r.by = g.who[r.id[1]]
  /\ \A p \in People : \A i \in cp[p].q : g.who[i[1]] = p

\* A tab shows the copy of the remembered person, until it hears of an end.
ShowsOnePerson ==
  \A t \in Tabs : tab[t].st = "show" /\ ~tab[t].msg => tab[t].p = disk.rem /\ cp[tab[t].p].open

\* After a sign-out, the session and the copy are gone, and no tab shows the copy
\* until the person signs in again. A tab that began to open the copy hears of it.
SignOutHolds ==
  \A p \in People : g.out[p] =>
    /\ srv.sess # p /\ cp[p] = Empty
    /\ \A t \in Tabs : tab[t].st = "show" /\ tab[t].p = p => tab[t].msg

\* No sign-out ends the app's session of another person.
EndsOwnSession == ~g.wrong

-----------------------------------------------------------------------------
(* Witnesses *)

NeverTakesOver == ~(\E t \in Tabs : tab[t].act # 0 /\ ~tab[t].ok /\ <<tab[t].act, 1>> \in Ids)
NeverTwoPeople == ~(\E t, u \in Tabs : tab[t].st = "show" /\ tab[u].st = "show" /\ tab[t].p # tab[u].p)
NeverClosedWaiting == \A p \in People : ~(~cp[p].open /\ cp[p].q # {} /\ srv.sess \notin {0, p})
NeverStaleAnswer == \A t \in Tabs : ~(tab[t].pr = "answered" /\ tab[t].pg # disk.gen /\ g.out[1])
\* A tab that ended between the two steps leaves the copy with a session that is over.
NeverHalfway == ~(cnt.expire = 0 /\ srv.sess = 0 /\ cp[1].open /\ \A t \in Tabs : tab[t].st # "left")
NeverMeetsOther == \A t \in Tabs : ~(tab[t].st = "leave" /\ net /\ srv.sess \notin {0, tab[t].p})
=============================================================================
