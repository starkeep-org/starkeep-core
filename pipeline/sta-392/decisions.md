# Decisions: STA-392

### STA-392 · step 3 · 2026-12-13 13:37

- Question: How does the platform tell that a local service runs older code than the checkout?
- Alternatives: compare the service process's start time with the time the checkout's HEAD last moved; have each service report the commit it started on in its health answer; record the commit in the service's pid metadata at start.
- Choice: the start-time comparison, because it detects processes that predate this change, such as the data server of the 2026-12-13 report, needs no new route in Drive or admin-web, and covers a data server that replaced itself after a settings change. A commit report needs every service's cooperation and sees an old process only by a missing field.
- Cost to reverse: low, one module in `packages/operator`.
- Tags: process, local

### STA-392 · step 3 · 2026-12-13 13:37

- Question: Which signal says that an app can sign members in on its own address?
- Alternatives: the `@starkeep/app-client` version that the app's folder resolves, at 0.16.0 or later; a manifest field that the app declares (option 3 of F100).
- Choice: the resolved app-client version, because it states what the deployed code does and needs no step from app developers. The first release with `__Host-` session cookies is 0.16.0: commit 41193edd is in the 2026-12-10 release fc48a6a5, whose `packages/app-client/src/auth/routes.ts` reads `sessionCookieName(requestHostMode(req))`.
- Cost to reverse: medium, the check sits in three operations.
- Tags: cloud, own-address

### STA-392 · step 3 · 2026-12-13 13:37

- Question: What does the install do for an app whose folder has no `@starkeep/app-client` dependency, or a version it cannot parse?
- Alternatives: treat it as able to use an own address; keep it on the shared address.
- Choice: treat it as able, with a warning for an unparseable version, because no known harm follows and a refusal needs a known harm.
- Cost to reverse: low, one branch.
- Tags: cloud, own-address

### STA-392 · step 3 · 2026-12-13 13:37

- Question: Which badge and message does admin-web show for a service on older code, and which fix?
- Alternatives: badge "Restart needed" with "Run `starkeep restart`."; a Restart action on the card.
- Choice: the badge and the message, because the card already shows Stop, and a new action adds UI that the request did not ask for. The badge outranks "Update required", since a restart may clear the sync wait.
- Cost to reverse: low, copy and one state.
- Tags: ui, copy

### STA-392 · step 3 · 2026-12-13 13:37

- Question: Does the cloud install's consent name the shared address for an app that cannot use its own address?
- Alternatives: keep the consent's default address and let the install's warning name the outcome; check the app's folder in `consentAddress` and in admin-web's dialog.
- Choice: keep the consent as it is, because the install's output names the address the app lands on, and the dialog change needs a second check path in admin-web.
- Cost to reverse: low.
- Tags: ui, cloud

### STA-392 · step 4 · 2026-12-13 13:57

- Question: How does `starkeep update` ask whether to move an app off an own address its app client cannot use (F101's answer)?
- Alternatives: ask after the update's cloud run, from the run's report, and move the app with the address operation on a yes; ask before the run, which needs the app's address and its folder check in the CLI; move the app without storing a shared choice.
- Choice: ask after the run, because one path serves the platform update and the app update, the operations need no terminal, and a yes does exactly what the warning's command does (`--shared-address`, which stores the choice). The question shows the offline copies' consent line for an app that keeps them (APP-LIFE-312). `starkeep install --cloud` and admin-web print the warning without the question.
- Cost to reverse: low, one CLI module and two call sites.
- Tags: cloud, own-address, cli

### STA-392 · step 4 · 2026-12-13 13:57

- Question: What does an explicit move onto an own address do for an app whose code this computer cannot check?
- Alternatives: refuse and name `starkeep update <app> --cloud --own-address`, which deploys from the folder and then checks it; move the app unchecked.
- Choice: refuse, because an unchecked move can lock members out, as on 2026-12-13, and the named command checks the code in the same step.
- Cost to reverse: low, one branch in `set-cloud-app-address.ts`.
- Tags: cloud, own-address

### STA-392 · step 4 · 2026-12-13 13:57

- Question: Which version does the check read for an app folder whose dependencies are not installed yet?
- Alternatives: the lowest version of the declared range in `package.json`; treat the app as ready.
- Choice: the declared range's lowest version, because a cloud install checks the address before it installs the folder's dependencies. A link specifier (`workspace:` and the like) names no version and counts as ready.
- Cost to reverse: low.
- Tags: cloud, own-address

### STA-392 · step 5 · 2026-12-13 14:33

- Question: When does `starkeep update` warn and ask about an app on an own address its app client cannot use (review 2, section "2. Functional solution")?
- Alternatives: only after an update that deploys, with `--redeploy-apps` to force one; also check an up-to-date app's address from its folder, and run the platform's sync without a deploy.
- Choice: only after an update that deploys, because the first platform update after this change redeploys and asks, and the check without a deploy adds a second path to the sync. APP-LIFE-342 and APP-LIFE-344 now say so. The coordinator files the check without a deploy as a follow-up ticket.
- Cost to reverse: medium, a sync and an address check outside the install.
- Tags: cloud, own-address, cli

### STA-392 · step 5 · 2026-12-13 14:34

- Question: How does `starkeep update --all` avoid asking twice about one app, after the platform's address sync and after the app's install?
- Alternatives: remember the apps asked per run, keyed by the run's terminal object; remember them per process; let the platform step pass its list to the app step.
- Choice: per run, keyed by the terminal object, because each command run has its own, tests call the command several times in one process, and the two update steps need no new parameter.
- Cost to reverse: low, one map in `own-address-offer.ts`.
- Tags: cli, own-address

## 2026-12-13 15:20 — coordinator, step 8

Review exemption: 1adc12523ed69e63cb06d9fb32547e193e9bb2f6 — the shipper's commit holds only the run log, scenario marks, the copy of F102 to `scenarios/questions.md` as Q111, the APP-LIFE-344 intent citation and state; it changes no code or test.

- Question: Does the shipper's step-7 commit need a fourth review?
- Alternatives: run a fresh reviewer on the commit; exempt it.
- Choice: exempt it, because it changes no code, test or behaviour, and the scenario checker passed on it.
- Cost to reverse: low, one review of five files.
- Tags: pipeline
