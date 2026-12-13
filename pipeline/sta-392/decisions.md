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
