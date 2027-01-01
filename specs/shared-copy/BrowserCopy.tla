----------------------------- MODULE BrowserCopy ----------------------------
(***************************************************************************)
(* One browser with several tabs, and the copies of the people who use it.  *)
(* SharedCopy.tla models what a sync does to the entries of one copy. This  *)
(* model asks who opens a copy, who may see it, and under whose name its    *)
(* changes reach the cloud.                                                 *)
(*                                                                          *)
(* Each person has a copy and a lock of its own. The tab with the lock has  *)
(* the worker, and the worker alone opens the copy. The browser remembers   *)
(* one person for the app, and keeps a note after a sign-out without a      *)
(* connection. The app has a session, and so has the platform's sign-in     *)
(* page, which skips the password while its session lasts.                  *)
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
  disk,   \* what the browser keeps beside the copies: [rem, note, gen]
  srv,    \* [sess, plat, key]: the app's session, the platform's session, and for whom the cloud knows each copy's key
  got,    \* the changes that the cloud took: [id, by, as]
  net,    \* whether the browser has a connection
  cnt,    \* what is used up
  g       \* what the rules need to know, and no code knows

vars == <<tab, cp, disk, srv, got, net, cnt, g>>

\* `st`: "off"; "load" asks who is signed in; "show" shows the copy of `p`;
\* "leave" has begun a sign-out; "tidy" has to close a copy before it asks;
\* "ask" shows the sign-in; "away" visits the sign-out page; "back" came back from it.
\* `msg` says that a message of another tab is on its way. `pr` and `v` are the
\* question for the session and its answer, `pg` the count of ends when it began.
\* `lead` is the person whose lock the tab has. `act` is a change that the page
\* waits for, `try` the number in its ID, `ok` an answer on its way, and `mem`
\* what the worker has not stored. `x` is the request of a sync.
NoX == [st |-> "no", ids |-> {}, pg |-> 0]
Off == [st |-> "off", p |-> 0, msg |-> FALSE, pr |-> "no", v |-> 0, pg |-> 0, lead |-> 0,
        act |-> 0, try |-> 1, ok |-> FALSE, mem |-> {}, x |-> NoX]
Empty == [open |-> FALSE, full |-> FALSE, q |-> {}]

Init ==
  /\ tab = [t \in Tabs |-> Off]
  /\ cp = [p \in People |-> IF p = 1 THEN [open |-> TRUE, full |-> TRUE, q |-> {}] ELSE Empty]
  /\ disk = [rem |-> 1, note |-> 0, gen |-> 0]
  /\ srv = [sess |-> 1, plat |-> 1, key |-> [p \in People |-> IF p = 1 THEN 1 ELSE 0]]
  /\ got = {}
  /\ net = TRUE
  /\ cnt = [acts |-> 0, net |-> 0, ends |-> 0, outs |-> 0, ins |-> 0, expire |-> 0, forget |-> 0]
  /\ g = [who |-> [a \in Acts |-> 0],       \* the person who made a change
          done |-> {},                      \* the changes that a page showed as done
          dropped |-> {},                   \* the changes that a person gave up at a sign-out
          out |-> [p \in People |-> FALSE], \* whether the person signed out and has typed no password since
          wrong |-> FALSE]                  \* a sign-out ended the app's session of somebody else

-----------------------------------------------------------------------------
(* The copy and its ends *)

\* Every other tab of the person hears of the end.
Tell(tabs, t, p) ==
  [x \in Tabs |-> IF x # t /\ tabs[x].st \in {"load", "show"} /\ tabs[x].p \in {0, p}
                  THEN [tabs[x] EXCEPT !.msg = TRUE] ELSE tabs[x]]

\* A closed copy holds the entries with a waiting change alone.
Shut(c) == [open |-> FALSE, full |-> (Mut = "closedKeepsAll" /\ c.q # {} /\ c.full), q |-> c.q]

\* The tab lets the copy go, with the lock. A change without an answer does not count as done.
Gone(x, st) == [x EXCEPT !.st = st, !.p = 0, !.lead = 0, !.act = 0, !.try = 1, !.ok = FALSE,
                         !.mem = {}, !.pr = "no", !.v = 0, !.msg = FALSE, !.x = NoX]

\* The count of ends goes up when an open copy closes.
Ended(n, p) == IF p # 0 /\ cp[IF p = 0 THEN 1 ELSE p].open THEN n + 1 ELSE n

Leads(p) == {t \in Tabs : tab[t].lead = p}

-----------------------------------------------------------------------------
(* A page opens *)

OpenTab(t) ==
  /\ tab[t].st \in {"off", "ask"}
  /\ tab' = [tab EXCEPT ![t] = IF disk.note # 0 /\ Mut # "pageIgnoresNote"
                               THEN [Off EXCEPT !.st = "tidy", !.p = disk.note]
                               ELSE [Off EXCEPT !.st = "load", !.pr = "asked", !.pg = disk.gen]]
  /\ UNCHANGED <<cp, disk, srv, got, net, cnt, g>>

\* After a tab that ended during a sign-out, the next page finishes its work.
Tidy(t) ==
  /\ tab[t].st = "tidy"
  /\ cp' = IF Mut = "noTidy" THEN cp ELSE [cp EXCEPT ![tab[t].p] = Shut(@)]
  /\ disk' = [disk EXCEPT !.rem = IF @ = tab[t].p THEN 0 ELSE @]
  /\ tab' = Tell([tab EXCEPT ![t] = [Gone(@, "ask") EXCEPT !.pg = disk.gen]], t, tab[t].p)
  /\ UNCHANGED <<srv, got, net, cnt, g>>

Answered(t) ==
  /\ net /\ tab[t].pr = "asked"
  /\ tab' = [tab EXCEPT ![t].pr = "answered", ![t].v = srv.sess]
  /\ UNCHANGED <<cp, disk, srv, got, net, cnt, g>>

\* After one second without an answer, the page shows the copy of the remembered person.
ShowsEarly(t) ==
  LET p == disk.rem IN
  /\ tab[t].st = "load" /\ p # 0 /\ cp[p].open
  /\ disk.note = 0 \/ Mut = "pageIgnoresNote"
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
  /\ \/ /\ disk.note # 0 /\ Mut # "pageIgnoresNote"
        /\ tab' = [tab EXCEPT ![t] = [Gone(@, "tidy") EXCEPT !.p = disk.note]]
        /\ UNCHANGED <<cp, disk>>
     \/ /\ disk.note = 0 \/ Mut = "pageIgnoresNote"
        /\ old
        /\ tab' = [tab EXCEPT ![t].pr = "asked", ![t].pg = disk.gen]
        /\ UNCHANGED <<cp, disk>>
     \/ /\ disk.note = 0 \/ Mut = "pageIgnoresNote"
        /\ ~old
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
  /\ tab[t].msg
  /\ tab' = [tab EXCEPT ![t] =
       IF disk.note = 0 /\ tab[t].p \in {0, disk.rem} /\ disk.rem # 0 /\ cp[disk.rem].open
       THEN [@ EXCEPT !.msg = FALSE]
       ELSE [Gone(@, IF disk.note # 0 THEN "tidy" ELSE "ask") EXCEPT !.p = disk.note]]
  /\ UNCHANGED <<cp, disk, srv, got, net, cnt, g>>

\* The lock goes to one tab.
Lead(t) ==
  /\ tab[t].st = "show" /\ tab[t].lead = 0 /\ ~tab[t].msg
  /\ Leads(tab[t].p) = {} \/ Mut = "noLock"
  /\ tab' = [tab EXCEPT ![t].lead = tab[t].p]
  /\ UNCHANGED <<cp, disk, srv, got, net, cnt, g>>

-----------------------------------------------------------------------------
(* Changes *)

PageActs(t) ==
  LET a == cnt.acts + 1 IN
  /\ tab[t].st = "show" /\ tab[t].act = 0 /\ cnt.acts < MaxActs
  /\ tab' = [tab EXCEPT ![t].act = a, ![t].try = 1]
  /\ cnt' = [cnt EXCEPT !.acts = a]
  /\ g' = [g EXCEPT !.who[a] = tab[t].p]
  /\ UNCHANGED <<cp, disk, srv, got, net>>

\* The worker stores the change, and answers after the commit. A change that the
\* copy or the cloud knows by its ID is the same one.
Stores(t, l) ==
  LET p == tab[t].p id == <<tab[t].act, tab[t].try>> IN
  /\ tab[t].act # 0 /\ ~tab[t].ok /\ tab[t].st = "show"
  /\ tab[l].lead = p /\ cp[p].open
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
  /\ disk.note = 0 \/ Mut = "pageIgnoresNote"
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
        /\ tab' = Tell([tab EXCEPT ![t] = Gone(@, "ask")], t, p)
  /\ UNCHANGED <<srv, got, net, cnt, g>>

-----------------------------------------------------------------------------
(* The sign-out *)

\* With a connection and without a waiting change, all ends at once.
SignOutOnline(t) ==
  LET p == tab[t].p IN
  /\ tab[t].st = "show" /\ ~tab[t].msg /\ net /\ srv.sess = p /\ cp[p].q = {} /\ tab[t].act = 0
  /\ cnt.outs < MaxOuts
  /\ cnt' = [cnt EXCEPT !.outs = @ + 1]
  /\ cp' = [cp EXCEPT ![p] = Empty]
  /\ disk' = [disk EXCEPT !.rem = 0, !.gen = @ + 1]
  /\ srv' = [srv EXCEPT !.sess = 0, !.plat = 0, !.key[p] = 0]
  /\ tab' = Tell([tab EXCEPT ![t] = Gone(@, "ask")], t, p)
  /\ g' = [g EXCEPT !.out[p] = TRUE]
  /\ UNCHANGED <<got, net>>

\* Without one, the note comes first, and then the copy closes. `no` says that the
\* person gives the waiting changes up.
SignOutBegins(t) ==
  LET p == tab[t].p IN
  /\ tab[t].st = "show" /\ ~tab[t].msg /\ ~net /\ cnt.outs < MaxOuts
  /\ cnt' = [cnt EXCEPT !.outs = @ + 1]
  /\ g' = [g EXCEPT !.out[p] = TRUE]
  /\ tab' = [tab EXCEPT ![t].st = "leave"]
  /\ IF Mut = "noteLast" THEN cp' = [cp EXCEPT ![p] = Shut(@)] /\ UNCHANGED disk
     ELSE disk' = [disk EXCEPT !.note = p, !.gen = @ + 1] /\ UNCHANGED cp
  /\ UNCHANGED <<srv, got, net>>
SignOutEnds(t, no) ==
  LET p == tab[t].p IN
  /\ tab[t].st = "leave"
  /\ cp' = [cp EXCEPT ![p] = IF no THEN Empty ELSE Shut(@)]
  /\ disk' = [disk EXCEPT !.rem = IF @ = p THEN 0 ELSE @,
                          !.note = IF Mut = "noteLast" THEN p ELSE @]
  /\ g' = [g EXCEPT !.dropped = IF no THEN @ \cup {i[1] : i \in cp[p].q} ELSE @]
  /\ tab' = Tell([tab EXCEPT ![t] = Gone(@, "ask")], t, p)
  /\ UNCHANGED <<srv, got, net, cnt>>

\* A page with a note sends the browser to the sign-out page, with the person's ID.
Goes(t) ==
  /\ tab[t].st = "ask" /\ disk.note # 0 /\ net
  \* A page that meets a note after it opened closes the copy first.
  /\ ~cp[disk.note].open \/ Mut \in {"goesUntidy", "noTidy"}
  /\ tab' = [tab EXCEPT ![t] = [Off EXCEPT !.st = "away", !.p = disk.note]]
  /\ disk' = IF Mut = "noteFirst" THEN [disk EXCEPT !.note = 0] ELSE disk
  /\ UNCHANGED <<cp, srv, got, net, cnt, g>>

\* The sign-out page ends the app's session when it belongs to this person, and
\* then the platform's one. It leaves both alone when the app's session belongs to
\* somebody else. Without a session of the app, nobody can tell whose the
\* platform's one is, so it ends.
Ends(t) ==
  LET p == tab[t].p
      other == srv.sess \notin {0, p} /\ Mut # "namesNobody"
  IN
  /\ tab[t].st = "away" /\ net
  /\ srv' = IF other THEN srv
            ELSE [srv EXCEPT !.sess = 0, !.plat = IF Mut = "appAlone" THEN @ ELSE 0]
  /\ g' = [g EXCEPT !.wrong = @ \/ (srv.sess \notin {0, p} /\ ~other)]
  /\ tab' = [tab EXCEPT ![t].st = "back"]
  /\ UNCHANGED <<cp, disk, got, net, cnt>>

\* The other order: the page ends the app's session, and visits the platform's
\* sign-out page in a second step, which asks nobody.
EndsApp(t) ==
  /\ Mut = "twoSteps" /\ tab[t].st = "away" /\ net
  /\ tab' = [tab EXCEPT ![t].st = IF srv.sess \in {0, tab[t].p} THEN "half" ELSE "back"]
  /\ srv' = IF srv.sess = tab[t].p THEN [srv EXCEPT !.sess = 0] ELSE srv
  /\ UNCHANGED <<cp, disk, got, net, cnt, g>>
EndsPlatform(t) ==
  /\ tab[t].st = "half" /\ net
  \* The platform's sign-out page clears the app's cookies on its way.
  /\ g' = [g EXCEPT !.wrong = @ \/ srv.sess \notin {0, tab[t].p}]
  /\ srv' = [srv EXCEPT !.sess = 0, !.plat = 0]
  /\ tab' = [tab EXCEPT ![t].st = "back"]
  /\ UNCHANGED <<cp, disk, got, net, cnt>>

\* The browser comes back, and the note of this person goes.
ComesBack(t) ==
  /\ tab[t].st = "back"
  /\ disk' = [disk EXCEPT !.note = IF @ = tab[t].p \/ Mut = "clearsAny" THEN 0 ELSE @]
  /\ tab' = [tab EXCEPT ![t] = Gone(@, "ask")]
  /\ UNCHANGED <<cp, srv, got, net, cnt, g>>

-----------------------------------------------------------------------------
(* The world *)

FlipNet ==
  /\ ~net \/ cnt.net < MaxNet
  /\ net' = ~net
  /\ cnt' = IF net THEN [cnt EXCEPT !.net = @ + 1] ELSE cnt
  /\ UNCHANGED <<tab, cp, disk, srv, got, g>>

\* Somebody signs in on the platform's page, also by its address while a note
\* stands. The page asks for no password while it has a session.
SignIn(p) ==
  /\ net /\ cnt.ins < MaxIns
  /\ srv.plat \in {0, p}
  /\ cnt' = [cnt EXCEPT !.ins = @ + 1]
  /\ srv' = [srv EXCEPT !.sess = p, !.plat = p]
  /\ g' = IF srv.plat = 0 THEN [g EXCEPT !.out[p] = FALSE] ELSE g
  /\ UNCHANGED <<tab, cp, disk, got, net>>

Expire ==
  /\ srv.sess # 0 /\ cnt.expire < MaxExpire
  /\ cnt' = [cnt EXCEPT !.expire = @ + 1]
  /\ \E plat \in {0, srv.plat} : srv' = [srv EXCEPT !.sess = 0, !.plat = plat]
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
       \/ OpenTab(t) \/ Tidy(t) \/ Answered(t) \/ ShowsEarly(t) \/ AnswerLands(t) \/ Hears(t) \/ Lead(t)
       \/ PageActs(t) \/ StoresLate(t) \/ ShowsDone(t) \/ EndTab(t)
       \/ SyncBegins(t) \/ SyncArrives(t) \/ SyncLands(t)
       \/ SignOutOnline(t) \/ SignOutBegins(t) \/ SignOutEnds(t, TRUE) \/ SignOutEnds(t, FALSE)
       \/ Goes(t) \/ (Mut # "twoSteps" /\ Ends(t)) \/ EndsApp(t) \/ EndsPlatform(t) \/ ComesBack(t)
       \/ \E l \in Tabs : Stores(t, l)

Spec == Init /\ [][Next]_vars

\* Somebody opens a page with a connection now and then, and each step happens.
FairSpec ==
  /\ Spec
  /\ \A t \in Tabs :
       /\ SF_vars(OpenTab(t) /\ disk.note # 0 /\ tab[t].st = "off") /\ WF_vars(Tidy(t)) /\ SF_vars(Goes(t))
       /\ SF_vars(Ends(t)) /\ WF_vars(ComesBack(t)) /\ WF_vars(Hears(t))
       /\ WF_vars(SignOutEnds(t, FALSE))
  /\ WF_vars(~net /\ FlipNet)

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

\* A closed copy holds only entries with a waiting change.
ClosedHoldsOwnChanges == \A p \in People : ~cp[p].open => ~cp[p].full

\* No change goes out under another name, and it waits in the copy of its author.
OwnNameAlone ==
  /\ \A r \in got : r.as = r.by /\ r.by = g.who[r.id[1]]
  /\ \A p \in People : \A i \in cp[p].q : g.who[i[1]] = p

\* A tab shows the copy of the remembered person, until it hears of an end.
ShowsOnePerson ==
  \A t \in Tabs : tab[t].st = "show" /\ ~tab[t].msg => tab[t].p = disk.rem /\ cp[tab[t].p].open

\* After a sign-out, no tab shows the copy until the person types the password,
\* and both sessions end, or a note stands that will end them.
SignOutHolds ==
  \A p \in People : g.out[p] =>
    /\ \A t \in Tabs : tab[t].st = "show" /\ tab[t].p = p => tab[t].msg \/ disk.note = p
    /\ disk.note = p \/ (srv.sess # p /\ srv.plat # p)

\* A page that opens after a sign-out asks for the sign-in only once the copy has
\* closed. A tab that ends during its sign-out leaves the copy whole until then.
NoteClosesCopy ==
  \A t \in Tabs :
    tab[t].st = "ask" /\ tab[t].pg = disk.gen /\ disk.note # 0 => ~cp[disk.note].full

\* No sign-out ends the app's session of another person.
EndsOwnSession == ~g.wrong

\* A note goes in the end, and no page visits the sign-out page for ever.
NoteGoes == <>[](disk.note = 0)

-----------------------------------------------------------------------------
(* Witnesses *)

NeverTakesOver == ~(\E t \in Tabs : tab[t].act # 0 /\ ~tab[t].ok /\ <<tab[t].act, 1>> \in Ids)
NeverTwoPeople == ~(\E t, u \in Tabs : tab[t].st = "show" /\ tab[u].st = "show" /\ tab[t].p # tab[u].p)
NeverClosedWaiting == \A p \in People : ~(~cp[p].open /\ cp[p].q # {} /\ srv.sess \notin {0, p})
NeverStaleAnswer == \A t \in Tabs : ~(tab[t].pr = "answered" /\ tab[t].pg # disk.gen /\ disk.note = 0 /\ g.out[1])
NeverOtherPlatform == \A t \in Tabs : ~(tab[t].st = "away" /\ srv.sess = 0 /\ srv.plat \notin {0, tab[t].p})
NeverMeetsOther == \A t \in Tabs : ~(tab[t].st = "away" /\ srv.sess \notin {0, tab[t].p})
=============================================================================
