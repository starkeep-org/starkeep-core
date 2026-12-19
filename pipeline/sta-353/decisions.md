# Decisions: STA-353

### STA-353 · intake · 2026-12-18 — Sequencing with STA-351

- Question: Which of STA-351 (per-app entitlements, paused at step 4 on draft #289) and STA-353 runs first, given that both change the cloud data server's device, mobile and browser branches?
- Alternatives: run STA-353 now and plan its ticket route so that STA-351's entitlement checks apply to it when STA-351 lands; resume STA-351 first and hold STA-353's code until #289 merges; run both at once.
- Choice: run STA-353 now, because the owner asked for STA-353 on 2026-12-18 and STA-351 stays paused. The planner reads #289's branch and builds the ticket route on the branches' shared checks, so whichever feature merges second adds one call rather than a parallel rule set. Spec and plan work collide with nothing.
- Cost to reverse: low, no code exists yet.
- Tags: process

### STA-353 · intake · 2026-12-18 — ID ranges across repositories

- Question: Which ID ranges does STA-353 reserve, when the board's highest-reserved line scans only starkeep-core?
- Alternatives: the next IDs after the core board's line (scenarios 400 and up, F160 and up); ranges above every repository's known use.
- Choice: scenarios 400…429 in core and 430…439 in starkeep-apps, F170…179 and A170…179 (skills FT-16 used F160…169 and A160…169), core Q141…145 and apps Q131…135 (apps branches reach Q126). The apps checkout's remote refs date from 2026-12-12, because github.com refused git connections on 2026-12-18; the apps ranges sit above every apps ID the board records.
- Cost to reverse: low, no ID is used yet.
- Tags: process

### STA-353 · step 1 · 2026-12-18 — A ticket never outlives its sign-in

- Question: How long may a notice ticket last, when the plan sets fifteen minutes and the ID token that the ticket route checks may itself have up to fifteen minutes left?
- Alternatives: a flat fifteen minutes from issue, which lets push access last up to about thirty minutes after "Sign out all devices"; the earlier of fifteen minutes and the presented credential's expiry.
- Choice: the earlier of the two (requirement R19). Push access then ends within the fifteen minutes that ACCESS-008, ACCESS-017 and ACCESS-022 already promise for sync, and a browser copy's push never outlives its sync (ACCESS-420). The cost is an occasional earlier renewal, which a device makes anyway when its token renews.
- Cost to reverse: low, one expression in the ticket route.
- Tags: auth, sync

### STA-353 · step 1 · 2026-12-18 — Arrival bound in the scenarios

- Question: Which bound do the scenarios state for a change that arrives through a notice?
- Alternatives: "within a few seconds" with no number, which no test can decide; about five seconds; about ten seconds.
- Choice: about ten seconds in each `Then` step, with a note that a change usually arrives in two or three seconds (SYNC-402, SYNC-403, SYNC-404, SYNC-407, SYNC-409). A cold start of the cloud data server can take several seconds, and a tier-3 test must not fail on one.
- Cost to reverse: low, scenario text and test thresholds.
- Tags: sync, scenarios

### STA-353 · step 1 · 2026-12-18 — Plan steps 1 and 2 ship as one slice

- Question: Do the plan's step 1 (cloud, exchange publisher, computer) and step 2 (publishers on the other write paths) ship separately?
- Alternatives: two slices as the plan lists them; one slice.
- Choice: one slice (slice A of `requirements.md`, section "Slices"). Step 1 alone stops a connected computer's 30-second timer while cloud app writes, jobs and file arrivals send no notices, so those changes would reach the computer only at the fifteen-minute catch-up. The owner also prefers fewer PRs.
- Cost to reverse: low, no code exists yet.
- Tags: process, sync

### STA-353 · step 1 · 2026-12-18 — No notices offered without the publish grant

- Question: What does a cloud offer when its operator ran `starkeep update --platform` without the bootstrap update, so the publisher lacks its grant?
- Alternatives: offer notices anyway and let devices wait for the catch-up exchange; refuse the platform update; offer no notices until the grant exists.
- Choice: offer no notices until the cloud can send them (requirement R28, SYNC-408). Devices keep today's timer, which keeps today's behaviour. Whether the platform update also warns or refuses is the planner's choice.
- Cost to reverse: low, nothing depends on it yet.
- Tags: sync, upgrade

### STA-353 · step 1 · 2026-12-18 — A notice of an unknown version still triggers an exchange

- Question: What does a device do with a notice whose `v` it does not know?
- Alternatives: ignore it; treat it as "ask for this channel now".
- Choice: treat it as "ask for this channel now" (requirement R3). An exchange is always correct, so a newer cloud never silences an older device.
- Cost to reverse: low, nothing depends on it yet.
- Tags: sync, device

### STA-353 · step 1 · 2026-12-18 — A hidden browser copy stays paused

- Question: Does a browser copy with no visible tab run rounds on notices?
- Alternatives: run a round on each notice while hidden; keep today's pause and catch up when a tab shows.
- Choice: keep today's pause (requirement R16, SYNC-409's note). A hidden copy shows nothing to the member, and the catch-up on showing a tab brings every change. Whether the connection stays open while hidden is the planner's choice.
- Cost to reverse: low, nothing depends on it yet.
- Tags: sync, browser

### STA-353 · step 1 · 2026-12-18 — Scenario files and terms

- Question: Where do the teardown scenario and the term for the notification go, when the brief names `scenarios/sync.md` and `scenarios/users-and-access.md`?
- Alternatives: fold teardown into a requirement with no scenario; add one scenario to `scenarios/cloud-setup.md`, which owns teardown.
- Choice: CLOUD-SETUP-422 in section "Removing the cloud data server" of `scenarios/cloud-setup.md`, because each behaviour lives in the file that owns it. The scenarios call the notification a "change notice" and the MQTT connection a "notice connection", because "push" already names a device's outbound sync in ACCESS-097 and ACCESS-100.
- Cost to reverse: low, nothing depends on it yet.
- Tags: scenarios

### STA-353 · step 3 · 2026-12-18 — Ticket key derived from the delegation key

- Question: Where does the ticket's signing key live, when the owner's design names a SecureString at `/<prefix>/push/ticket-key` that the cloud data server role can neither read nor write under its boundary?
- Alternatives: a new SecureString written by Manager after Pulumi, with a boundary change and two new teardown lines; a key that the program derives from the delegation signing key, as the origin secret is, passed in the environment of the broker and the authorizer.
- Choice: the derived key (plan section "D2. The notice ticket and its key"). It needs no SSM read in the authorizer, no new path and no teardown change, and only the AWS account owner can read Lambda configuration. Requirements R19 and R20 now say this.
- Cost to reverse: low, one derivation and two environment variables.
- Tags: auth, infrastructure

### STA-353 · step 3 · 2026-12-18 — IoT grants on the foundational boundary, with room made by `logs:*`

- Question: Which boundary and policies carry the IoT grants, and how do they fit a boundary 94 characters under its limit?
- Alternatives: the install-infra boundary, as the probe suggested; the foundational boundary with a new IoT statement, which overflows; the foundational boundary with `iot:*` folded into the Lambda statement, `logs:*` in place of eight log verbs, and `iot:SetDefaultAuthorizer` and `iot:RetainPublish` denied.
- Choice: the last (plan section "D8. Infrastructure, permissions and the bootstrap gate"). The cloud data server's program runs under the foundational boundary, so the install-infra boundary never sees these calls. The result measures about 6,063 characters at the longest prefix, and the denies keep both account-wide effects out of reach.
- Cost to reverse: medium, a bootstrap update.
- Tags: iam, bootstrap

### STA-353 · step 3 · 2026-12-18 — The custom domain cap drops to fit the IoT grants

- Question: How does the install make room for 396 characters of IoT grants in the cloud data server role's inline policies, which the custom domain's grants already fill?
- Alternatives: lower the longest accepted domain from 240 to about 178 characters; compact other temporary statements with wildcards; move grants to a managed policy, which needs a new Manager permission.
- Choice: lower the cap. `customDomainPolicyFits` already refuses an overlong domain with CLOUD-SETUP-089's message before any change, the scenario names no number, and domains over 178 characters are extremely rare. The threshold decides no stored record, so it is a small question.
- Cost to reverse: low, a test figure, unless a later grant needs the room back.
- Tags: iam, custom-domain

### STA-353 · step 3 · 2026-12-18 — A bootstrap capability marker gates the notice resources

- Question: How does a platform update behave against a bootstrap without the IoT grants, when the authorizer's create would fail inside Pulumi?
- Alternatives: refuse the platform update with the bootstrap hint, as the job dispatcher does; read a linear bootstrap version, which cannot carry the capability because version 1 waits for the storage cleanup; add a stack-owned parameter `/<prefix>/platform/bootstrap-capabilities` that the installer reads through Manager and that gates the push resources.
- Choice: the marker parameter (requirement R28, SYNC-408). The platform update then succeeds with today's behaviour and prints the bootstrap command, and the next platform update after the bootstrap update adds notices.
- Cost to reverse: low, one parameter and one read.
- Tags: bootstrap, upgrade

### STA-353 · step 3 · 2026-12-18 — A computer asks for the channels it syncs

- Question: Does a computer's ticket name every installed app, or the channels the computer asks for that pass the device branch's check?
- Alternatives: enumerate every app-creds parameter; take the requested channels and keep those that `deviceChannelRefusal` admits.
- Choice: the requested channels (plan section "D4. The ticket route"). The ticket stays as small as the computer's subscriptions, the check is the branch's own (R18), and STA-351's account check joins the same function (R24).
- Cost to reverse: low, inside the ticket route.
- Tags: auth, sync

### STA-353 · step 3 · 2026-12-18 — Bytes notices: a 5-second cloud throttle and one trailing drain

- Question: How do bytes notices stay affordable during an import, when every uploaded object arrives in its own S3 event?
- Alternatives: one notice per object, about 9 cents for a 10,000-photo import; a new database table that coalesces across instances, which is an owner question; a per-instance throttle of one bytes notice per library and channel every 5 seconds, plus one drain 7 seconds after each bytes-notice drain on the device, which fetches whatever the throttle held back.
- Choice: the throttle with the trailing drain (plan section "D10. The computer"). The trailing drain follows a notice and never repeats on its own, so it is no fallback poll under the owner's decision 3.
- Cost to reverse: low, constants in two modules.
- Tags: sync, cost

### STA-353 · step 3 · 2026-12-18 — Origin skip only

- Question: Does slice A implement R3's optional watermark skip?
- Alternatives: compare the notice's `hlc` against the device's per-node watermarks; skip only notices whose origin is the device's own node.
- Choice: the origin skip only. The common case of a needless exchange is the device's own push, the watermark comparison needs the originating node beside the stamp, and a needless exchange costs one invocation. The `hlc` field ships for a later skip.
- Cost to reverse: low, device-side only.
- Tags: sync, device

### STA-353 · step 3 · 2026-12-18 — One publish hook for the write routes

- Question: Do the `/data/*` and `/app-data/*` routes publish one by one, or through one hook?
- Alternatives: a call in each write route; one hook at the end of `handleEvent` for every successful non-read request on those prefixes, the delegated branch included.
- Choice: the hook (requirement R7). A new write route publishes without a change, and a spurious notice costs one exchange.
- Cost to reverse: low.
- Tags: sync, cloud

### STA-353 · step 3 · 2026-12-18 — Publisher uses the IoT data-plane SDK client with a 500 ms bound

- Question: How does the cloud data server publish, and how long does a write wait for it?
- Alternatives: `@aws-sdk/client-iot-data-plane`; a hand-signed HTTPS request; waits of 250 ms, 500 ms or 1 s.
- Choice: the SDK client, as for the handler's other AWS calls, and a 500 ms bound (requirement R10). The probe measured 0.3 s from publish to receipt.
- Cost to reverse: low.
- Tags: cloud, dependency

### STA-353 · step 3 · 2026-12-18 — Connect, renewal and reconnect timing

- Question: Which delays spread connects and close the SUBACK window?
- Alternatives: the probe's suggestion of a second catch-up after subscribing; one catch-up 3 seconds after SUBACK with overlapping renewals.
- Choice: catch-up 3 seconds after SUBACK; renewals open the new connection before closing the old; first ticket after start-up at a random 0 to 10 s; first reconnect after a drop at a random 0 to 30 s, then full jitter on 2 s doubling, capped at 5 minutes; renewal 60 to 180 s before the ticket ends (requirements R12 and R14). Contingency K3 adds a second catch-up if tier 3 shows a lost change.
- Cost to reverse: low, constants.
- Tags: sync, device

### STA-353 · step 3 · 2026-12-18 — Authorizer refuses a ticket with under 300 seconds left

- Question: What does the authorizer do with a ticket whose remaining life is below IoT's 300-second connection floor?
- Alternatives: accept it and let the connection outlive the ticket by up to five minutes; refuse it, and have devices renew their credential before asking.
- Choice: refuse it, so no connection outlives its ticket and a browser copy's notices never outlive its session (ACCESS-420). `refreshAfterInSeconds` equals the connection's life, so IoT runs no refresh invocation.
- Cost to reverse: low.
- Tags: auth

### STA-353 · step 3 · 2026-12-18 — A browser copy discovers notices through the ticket route

- Question: How does a browser copy learn that the cloud offers notices, when its branch admits no settings read?
- Alternatives: admit the settings read on the browser branch; read the ticket route's answer, where a cloud without notices answers 404 as an older cloud does.
- Choice: the ticket route (requirement R4 now says this). The browser branch stays at two routes.
- Cost to reverse: low.
- Tags: browser, auth

### STA-353 · step 3 · 2026-12-18 — A hidden browser copy closes its notice connection

- Question: Does a browser copy with no visible tab keep its notice connection?
- Alternatives: keep it open; close it while the copy pauses and reconnect when a tab shows.
- Choice: close it. A hidden copy runs no rounds (SYNC-409's note), and the catch-up on showing brings every change, so an open connection would cost connection minutes for nothing.
- Cost to reverse: low.
- Tags: browser, cost

### STA-353 · step 3 · 2026-12-18 — Authorizer in the broker's bundle and role

- Question: Does the authorizer get its own bundle and role?
- Alternatives: a separate role, which the foundational boundary's IAM deny forbids the program to create; the broker's role and bundle with a second handler, as the job dispatcher does.
- Choice: the broker's role and bundle, function `<prefix>-app-cloud-data-server-push-auth` (renamed `-pushauth` at step 6, decision "The authorizer's function name has no hyphen after `cloud-data-server-`"), which the boundary's Lambda and log patterns already cover. The reachability table records that anonymous connects reach it.
- Cost to reverse: medium, a bootstrap change for a new role.
- Tags: iam, infrastructure

### STA-353 · step 3 · 2026-12-18 — The fake broker runs aedes

- Question: What does the integration tier use as its MQTT broker?
- Alternatives: a hand-written fake; aedes with ws as development dependencies, with hooks that mirror IoT's ticket check, topic grants and closing behaviour.
- Choice: aedes, so the subscriber meets an independent MQTT implementation. Both are development dependencies and ship in no package.
- Cost to reverse: low.
- Tags: tests, dependency

### STA-353 · step 4 · 2026-12-18 — The fake broker pins aedes 1.2

- Question: Which aedes release does `testkit` take as its development dependency?
- Alternatives: aedes 2.1.0 or 1.3.0, both published on 2026-12-09, nine days before this step; aedes 1.2.0, published on 2026-09-16.
- Choice: `aedes` at `~1.2.0` with `ws` 8. A release that has been out for three months carries less supply-chain risk than one from the last two weeks, and 1.2 has every hook the fake broker uses (`authenticate`, `authorizeSubscribe`, `authorizePublish`).
- Cost to reverse: low, one version range in a development dependency.
- Tags: tests, dependency

### STA-353 · step 4 · 2026-12-18 — The authorizer's install grant is `iot:*` on its one name, folded into the jobs tick statement

- Question: How does the cloud data server role's temporary install policy grant the notice authorizer's verbs, when the plan's seven enumerated verbs in a statement of their own lowered the longest custom domain an install accepts from 240 to 108 characters, not to about 178 as the plan estimated?
- Alternatives: the plan's statement with seven verbs (one domain up to 108 characters, a change between two domains up to 102 in total); contingency K1, which drops the three tag verbs and still leaves the domain cap near 130; `iot:*` on the authorizer's one ARN, folded into the `TempInstallJobsTick` statement as `events:*` already is.
- Choice: `iot:*` folded into `TempInstallJobsTick`, with the resource `arn:aws:iot:*:<account>:authorizer/<prefix>-push`. The grant reaches the same single authorizer, the foundational boundary denies `iot:SetDefaultAuthorizer`, and the jobs tick statement set the precedent for a service wildcard on one named resource. The IoT grants then add 174 characters at the longest prefix and region, so one domain fits up to 182 characters and a change between two domains up to 176 in total. `cds-inline-policy-size.test.ts` and `custom-domain-check.test.ts` hold the new figures. The plan's estimate of 396 characters for the grants held, but its domain figures assumed one character of policy per domain character, while each domain character costs three (the domain, its wildcard name and its validation name).
- Cost to reverse: low, one statement, unless a later grant needs the room.
- Tags: iam, custom-domain

### STA-353 · step 4 · 2026-12-18 — No subpath export for the notice client

- Question: Does `@starkeep/protocol-primitives` need a `./notices` subpath export so an app bundle that does not use the notice client leaves it out (owner answer to A170)?
- Alternatives: add the subpath export now; check a bundle first, and add it only if the client leaks.
- Choice: no subpath export. An esbuild browser bundle of an entry that imports only `base64UrlEncode` from the package, resolved through the package name, held none of the subscriber's code, while an entry that imports `NoticeSubscriber` held it. The package's `package.json` now declares `"sideEffects": false`: no module of the package registers anything, patches a global or loads a polyfill at import time; its module-level code builds constants, schemas and a ULID factory only.
- Cost to reverse: low, one export entry.
- Tags: dependency, bundle

### STA-353 · step 4 · 2026-12-18 — The ticket route refuses a credential that ends in under five minutes

- Question: What does `POST /push/ticket` answer when the presented token or session ends sooner than the authorizer's 300-second floor, so the ticket it could issue would be refused at CONNECT?
- Alternatives: issue the short ticket and let the CONNECT fail, which the device counts as a failure with backoff; refuse with 401, which tells the device to refresh its sign-in and ask again.
- Choice: refuse with 401 and the message "The sign-in ends in under five minutes; refresh it and ask again". A device then refreshes before it spends a connect on a ticket IoT would refuse. Plan section "D9" already has a computer refresh its ID token before each renewal, so the refusal only meets a device that skipped the refresh.
- Cost to reverse: low, one branch in `push-ticket.ts`.
- Tags: auth, push

### STA-353 · step 4 · 2026-12-18 — A phone app's ticket drops the app's channel once the cloud no longer holds the app

- Question: Does the mobile branch's ticket apply the device branch's per-channel check to the attested app's channel?
- Alternatives: name Drive's channel and the attested app's channel on every admitted request, as plan section "D4" states; apply `deviceChannelRefusal` to the attested app, so the ticket names only Drive's channel once the cloud no longer holds the app's credential.
- Choice: apply the check. ACCESS-421's phone row asks that the next ticket no longer lets the phone listen to the app's channel after the app's mobile surface goes, and the mobile branch's admission alone does not look at the app's registration. Drive's channel stays, because Drive follows the library. The check costs one cached SSM read per ticket.
- Cost to reverse: low, one condition in the ticket route.
- Tags: auth, mobile, push

### STA-353 · step 4 · 2026-12-18 — The ticket route answers 403 to a cloud app's server and a delegation

- Question: What does `POST /push/ticket` answer on the server (app HMAC) branch and the delegated branch, which requirement R17 does not list?
- Alternatives: 404, as a cloud without notices answers; 403 with "Notice tickets are for devices".
- Choice: 403. The route exists on this cloud, and a server or an outside client holds no credential with an end that a ticket could follow, so the refusal names the reason. Devices never take these branches, so the answer changes no device's fallback.
- Cost to reverse: low.
- Tags: auth, push

### STA-353 · step 4 · 2026-12-18 — The authorizer's build entry lands with the authorizer

- Question: Plan step A6 adds `push-authorizer` to `build.mjs`, but the source file arrives in step A7, and `build.mjs` fails on a missing entry. Where does the entry go?
- Alternatives: add a placeholder source in A6; move the entry to A7.
- Choice: move the entry to A7, the commit that adds `push-authorizer.ts`. The program in A6 names only the handler string, which a deploy resolves after the build.
- Cost to reverse: none.
- Tags: build

### STA-353 · step 4 · 2026-12-18 — An exchange notice's origin is the applied rows' one author

- Question: Which node id does an exchange's rows notice carry as its `origin`, when plan section "D1" names the caller's node id and the exchange request carries none?
- Alternatives: add the caller's node id to the exchange request, which changes the exchange's wire format that R4 keeps unchanged; always send a null origin, so every pushing device runs one needless exchange per push; take the author node (`updatedAt.nodeId`, or `timestamp.nodeId` for an app row) of the rows the exchange applied, when every applied row names the same author, and null otherwise.
- Choice: the applied rows' one author. The author already holds every row the notice announces, so its skip loses nothing, and a computer pushes the rows it authored, so the common case of R3's origin skip still holds. A row the cloud re-authors, such as a refused tombstone, names the cloud's node, which no device skips. `NoticeBatch` folds two origins that differ to null.
- Cost to reverse: low, one call in `notices.ts` and two in `api-handler.ts`.
- Tags: sync, push

### STA-353 · step 4 · 2026-12-18 — The IoT data-plane client pins 3.1051.0

- Question: Which release of `@aws-sdk/client-iot-data-plane` does the cloud data server take, given that its other AWS clients use caret ranges?
- Alternatives: a caret range, which resolves to a release of the last days; the exact release 3.1051.0, which `@aws-sdk/client-lambda` already uses in the same package.
- Choice: exactly 3.1051.0, published on 2026-05-20. The client shares its `@aws-sdk/core` and `@smithy` dependencies with the other clients, so the install added one package. The install moved the shared `@aws-sdk/core`, `@aws-sdk/types` and `@smithy/core` entries of other packages in `pnpm-lock.yaml` to 3.981.3, 3.975.2 and 3.42.0, releases of 2026-12-04 that the lock file already held. The cloud data server is a private package, so no published package's dependencies change.
- Cost to reverse: low, one version.
- Tags: dependency, cloud

### STA-353 · step 4 · 2026-12-18 — The write hook skips the POST routes that only read

- Question: Does the write routes' hook send a notice for every successful request under `/data/` and `/app-data/` but GET and HEAD, as plan section "D7" states, when three POST routes only read or presign?
- Alternatives: every such request, as the plan states; every such request except `/data/records/file-urls`, `/app-data/file-urls` and `/app-data/files/presign`.
- Choice: skip the three. An app calls the file-URL routes on every page it shows, so a notice per call would send each of the member's devices an exchange per page view, which defeats R32. The presign route writes no row; the file's arrival sends its own bytes notice (plan step A11). `writeNoticeChannel` in `notices.ts` holds the list, and its unit test names each route. STA-424 changes the file-URL routes on another branch; whichever feature merges second keeps the list in step with the routes' paths.
- Cost to reverse: low, one set in `notices.ts`.
- Tags: sync, push

### STA-353 · step 4 · 2026-12-18 — Object creation reaches the broker only on a deployment with notices

- Question: How does the availability path learn that a file's bytes landed, when plan section "D7" adds the bytes notice to `handleS3Availability` but the program subscribes that path only to transitions, restores and the inventory report, never to object creation?
- Alternatives: subscribe `s3:ObjectCreated:*` on `common-data/` and `apps/` for every deployment; subscribe it only with the bootstrap's `push` capability; send the bytes notice from the exchange whose walk finds the bytes, which runs only when some device exchanges after its upload, and a connected idle device no longer does.
- Choice: subscribe object creation on both prefixes only with the `push` capability. The broker writes no availability row for a created object, so the program's reason for leaving creation out (a row per upload) still holds, and a deployment without notices pays no invocation per upload. The cost: one broker invocation per landed object on a deployment with notices, about 30,000 for a 10,000-photo import with stand-ins, each a few milliseconds warm and inside Lambda's free tier; S3 retries an invocation that the concurrency limit throttles. The permission and the notification resource exist already, so no IAM grant changes.
- Cost to reverse: low, two notification entries and one branch in `handleS3Availability`.
- Tags: sync, cloud, cost

### STA-353 · step 4 · 2026-12-18 — A computer refreshes its ID token before each ticket

- Question: How does a computer's ticket get most of fifteen minutes, when a ticket ends with the ID token it came from, the ticket route refuses a token with under five minutes left, and the token source refreshes a token only in its last two minutes?
- Alternatives: retry the refused request with backoff until the token source refreshes, which fails about a quarter of all attempts and delays each by up to three minutes; give `CloudTokenSource.current` an optional `minRemainingMs` that refreshes a cached token with less life left.
- Choice: the optional `minRemainingMs`, which `@starkeep/protocol-primitives` adds without changing any existing caller. The computer asks for ten minutes before each ticket request (`TICKET_TOKEN_MIN_REMAINING_MS` in `notice-connection.ts`), so each ticket lasts ten to fifteen minutes and one refresh at most precedes it.
- Cost to reverse: low, one optional argument.
- Tags: auth, push, device

### STA-353 · step 4 · 2026-12-18 — A device builds its topics from its own ticket

- Question: Where does a device learn its library id and the deployment's prefix for its topics, when the ticket route's answer names neither and a browser copy holds no ID token to read the library from?
- Alternatives: add the topics to the ticket route's answer; read the prefix and the library from the ticket's own payload, which the device holds anyway.
- Choice: read the payload. `readNoticeTicketPayload` in `@starkeep/protocol-primitives` decodes it without the key; the authorizer alone verifies a ticket. The route's answer stays as plan section "D4" states, and every device uses the one reader.
- Cost to reverse: low, one exported function.
- Tags: push, device

### STA-353 · step 4 · 2026-12-18 — A computer reads the notice offer at every connect and every fifteen minutes without one

- Question: When does a computer read the settings' `push` block, which plan section "D6" ties to each ID token refresh?
- Alternatives: hook the token source's refreshes, which `CloudTokenSource` does not report; read the block at every connect and renewal, and every fifteen minutes while the cloud offers no notices or answers the ticket route with 404.
- Choice: read it at every attempt. A renewal comes at most every fifteen minutes and a cloud without notices is asked again after fifteen minutes, so an updated cloud's notices reach the computer within fifteen minutes without a restart (R15), and a cloud that stops offering them closes the connection at its next renewal. The read costs one settings request per attempt.
- Cost to reverse: low, inside `notice-connection.ts`.
- Tags: push, device

### STA-353 · step 4 · 2026-12-18 — The supervisor's notices are switched on by the server

- Question: Does `createSyncSupervisor` open a notice connection by default, when the existing supervisor tests count every request a supervisor sends and a notice connection adds a settings read within ten seconds?
- Alternatives: on by default, with an opt-out the existing tests would each need; on only when the caller passes the `notices` option, which `server.ts` always does.
- Choice: on when the caller passes `notices`. The server passes `{}`, so every computer gets notices, and the existing tests keep observing the timer alone. A test that runs its own broker names it through `STARKEEP_NOTICE_BROKER_URL`, as the tests name their user pool through `STARKEEP_COGNITO_ENDPOINT`.
- Cost to reverse: low, one default.
- Tags: tests, device

### STA-353 · step 4 · 2026-12-18 — A short ticket renews at half its life

- Question: When does a computer renew a ticket shorter than the renewal lead of 60 to 180 seconds, as the tier-3 suite's 360-second tickets near their end and the integration tests' 60-second tickets are?
- Alternatives: at once, which renews again and again; at the later of half the remaining life and the end minus the lead.
- Choice: the later of the two. A fifteen-minute ticket still renews 60 to 180 seconds before its end, and a short ticket renews once per half life.
- Cost to reverse: low, one expression in `notice-connection.ts`.
- Tags: push, device, tests

### STA-353 · step 4 · 2026-12-18 — The tier-3 notice steps watch one computer and a test connection

- Question: Which tier-3 checks of plan section "Tests" does plan step A16 add, when the journey runs one computer, ends no member's access, and the cloud data server logs no line for a successful publish?
- Alternatives: every listed check, which adds a second computer for SYNC-402, a dedicated member signed out everywhere for ACCESS-419, a 20 MB upload for SYNC-404, a seven-minute idle wait for SYNC-401 and a success log line per publishing request for the publish duration; the checks one computer and a connection the test opens itself can make, with the arrival time measured at that connection.
- Choice: the second. The steps read a real ticket (ACCESS-411), connect with an altered ticket (ACCESS-416), subscribe outside the ticket (ACCESS-415), publish from a device (ACCESS-417), watch the journey's computer idle for two minutes on six-minute tickets through its sync status, which now names the channels a notice connection covers (SYNC-401), and time a cloud write's notice at a test connection and at the computer (ACCESS-418, SYNC-403). The step logs the seconds from the write's answer to the notice's arrival, which covers the broker's publish and IoT Core's delivery together, so the broker adds no log line per request. SYNC-402, SYNC-404, ACCESS-419 and CLOUD-SETUP-422 keep their integration, unit and script tests, and their `# Coverage:` lines name the missing tier-3 runs; the extended run's check that no `<prefix>-push` authorizer outlives the uninstall is not added either.
- Cost to reverse: low, more steps in `e2e-aws/src/push-steps.ts`.
- Tags: tests, tier-3

### STA-353 · step 6 · 2026-12-18 — The reconnect window doubles from 30 seconds

- Question: Which window does a reconnect after the first one draw from, when review 1 (finding 7) found the second attempt's window of 4 seconds narrower than the first's 30 seconds, against requirement R14's delay that grows with each attempt?
- Alternatives: keep the 2-second base and start its doubling at the fifth attempt, so the windows read 30, 32, 64 seconds; double the first window, so the windows read 30, 60, 120, 240 and 300 seconds; keep the 2-second doubling and only widen the first attempt.
- Choice: the doubling of the first window, which changes decision "Connect, renewal and reconnect timing" for every attempt after the first. A wave of devices that a mass drop throttled spreads twice as wide on its next try, and a lone device's channels keep their 30-second timer meanwhile (R13), so the longer wait delays no change. `NOTICE_TIMING.reconnectBaseMs` goes, and plan section "D9. Devices: connect, renew, reconnect" states the new windows.
- Cost to reverse: low, one constant and one function in `packages/protocol-primitives/src/notices/backoff.ts`.
- Tags: sync, device

### STA-353 · step 6 · 2026-12-18 — A browser copy reads a 403 from the ticket route as no notices

- Question: How do a browser copy (slice B) and a phone (slice C) tell an older cloud from a cloud that offers notices, when review 1 (finding 6) found that a cloud from before this change answers the ticket route with 403 on every branch, not 404?
- Alternatives: add the settings route to the browser branch, which changes what a browser key may call and still meets older clouds without it; read a 403 from the ticket route like a 404 on the browser copy, and have the phone read the deployment settings first, as the computer does; back off on every 403, which retries against an older cloud every few minutes for good.
- Choice: the second. The browser copy keeps its one-minute rounds after a 403 or a 404 and asks again after fifteen minutes or when a tab shows; the phone asks for a ticket only when the settings offer notices. Plan sections "D4. The ticket route", "D11. The browser offline copy (slice B)", "Slice B: browser offline copy" and "Slice C: Photos mobile in starkeep-apps (outline)" carry the change, and slice A's comments and test title no longer claim that an older cloud answers 404.
- Cost to reverse: low, one branch of the browser copy's discovery in slice B.
- Tags: sync, device, compatibility

### STA-353 · step 6 · 2026-12-18 — The authorizer's function name has no hyphen after `cloud-data-server-`

- Question: How does this change keep a third-party app out of the notice authorizer's function, when review 1 (finding 5) found that `<prefix>-app-cloud-data-server-push-auth` falls under the install policy's pattern `<prefix>-app-<appId>-*` for app id `cloud-data-server-push`?
- Alternatives: an install guard that refuses third-party app ids starting with `cloud-data-server-`, which changes which app ids an install accepts and covers the three authorizers on main as well (STA-428); a function name with no hyphen after `cloud-data-server-`; a function outside the `-app-` names, which the foundational boundary's Lambda patterns do not cover.
- Choice: the name `<prefix>-app-cloud-data-server-pushauth`, which closes this change's instance alone, keeps the boundary's patterns and leaves the guard to STA-428. The teardown script finds the function by its `cloud-data-server-` prefix, so its entry needs no change. The Pulumi logical names stay. `docs/data-roles-and-permissions.md` no longer claims that only the account owner reaches the ticket key: app ids `cloud` and `cloud-data` match every cloud-data-server function by the same pattern, broker included, and the doc names that path and STA-428.
- Cost to reverse: low, one name in `cloud-data-server-program.ts`, its tests and the IAM contexts; a deployed test stack replaces the function at its next install.
- Tags: security, naming

### STA-353 · step 6 · 2026-12-18 — A burst of bytes notices drains 10, 20 and then 30 seconds apart

- Question: How does a device "skip the second sync while one is pending and slow its bytes throttle during a burst" (owner question A171, option 1), when the cloud's throttle sends a bytes notice every five seconds for as long as an import runs?
- Alternatives: lengthen the cloud's per-instance throttle during a burst, which loses files: a Lambda instance cannot send a trailing notice, so files that land after the last admitted notice would wait for the next catch-up; damp on the device, where a trailing drain after the last notice always comes; cap the device's gap at 60 seconds, which halves the drains again but makes an import reach another computer more slowly than without notices. For the trailing drain after a held drain (review 3, finding 3): keep it always; skip it when the held drain started more than the trailing wait of 7 seconds after the last notice, as review 3 proposed; skip it when the held drain started more than the cloud's throttle window of 5 seconds after the last notice.
- Choice: damping on the device, in `apps/local-data-server/bytes-drain-scheduler.ts`, which replaces decision "Bytes notices: a 5-second cloud throttle and one trailing drain" on the device side. A lone notice drains at once and once more 7 seconds after that drain ends. A notice while a bytes drain waits or runs starts nothing. A notice before the trailing drain marks a burst, and each held drain starts 10, 20 and then at most 30 seconds after the previous drain's start. The 30-second cap equals the computer's idle timer, so an import never reaches a computer later than it would without notices (SYNC-423), and an import of five minutes costs each computer about 12 drains instead of 60. The trailing drain after a drain that folded into another one waits for that drain's end. Rows notices still drain at once: the uploading computer's exchanges send them, and the model of A171 counts them. Slices B and C reuse the timing values `bytesBurstFirstGapMs` and `bytesBurstGapCapMs` of `NOTICE_TIMING`. Review 3 (finding 3) found that every held drain kept its trailing drain, which fetched nothing new once the held drain started after the cloud's throttle window of the last notice. The scheduler now records the time of each bytes notice, a notice during a drain or a held wait included, and skips the trailing drain when the drain started more than `bytesNoticeThrottleMs` (5 seconds) after the last notice. The cloud admits a notice only 5 seconds after the one before (`BytesNoticeThrottle`), and an object lands before its event reaches the throttle, so every file whose notice the cloud held back landed before the end of the 5-second window after a notice that the computer received later. The 5-second window beats review 3's 7-second trailing wait: at a notice every 31 seconds, a held drain starts 6.2 seconds after the last notice, and the longer window keeps a trailing drain that fetches nothing new. The test "starts no drain that can fetch nothing new, at notice paces from 5 to 40 seconds" asserts that every drain follows a notice that arrived since the previous drain's start or less than 5 seconds before it. The brief's stricter form, a notice since the previous drain's start, cannot hold together with SYNC-423: at the 31-second pace a held drain starts at 159.2 seconds, 4.2 seconds after the notice at 155 seconds, and a held-back file may still land before 160 seconds, so its trailing drain is needed. Drain counts of the fake-timer test over 600 seconds of notices and 120 quiet seconds, before and after: a notice every 5 seconds, 23 and 23; every 10 seconds, 24 and 23; every 20 seconds, 33 and 23; every 31 seconds, 29 and 26; every 40 seconds, 30 and 30. A computer without notices exchanges 24 times in those 720 seconds.
- Cost to reverse: low, one module and two constants.
- Tags: sync, device, cost

### STA-353 · step 6 · 2026-12-18 — A landed object's event waits at most a minute, with no retry

- Question: Which maximum event age and retry count does the S3 event path to the broker get (owner question A171, option 1), and how does the setting leave the availability events alone, when Lambda's asynchronous invoke config applies to a whole function or one qualifier?
- Alternatives: set the config on the broker function itself, which also drops throttled lifecycle, restore and inventory events and so leaves wrong availability rows until a later inventory heals them; route landed objects through an alias `notices` on `$LATEST` with its own config; a second function for landed objects, which adds a function with the broker's whole environment. For the age: 60 seconds, the minimum Lambda accepts; 5 minutes; 15 minutes, the longest a device waits for its catch-up anyway.
- Choice: the alias, with no retry and a maximum event age of 60 seconds (`LANDED_OBJECT_EVENT_MAX_AGE_SECONDS`). A notice that waited longer brings little, because a device in a burst drains at least every 30 seconds and the catch-up heals any loss (R12), and the shortest age frees the concurrency soonest after an import. The temporary install policy grants `lambda:*Alias`, and its invoke config pattern shrinks from `lambda:*FunctionEventInvokeConfig` to `lambda:*Event*`, whose only other matches are the event source mapping verbs that a grant on function ARNs never authorizes. The two changes leave the role's inline policies 3 characters shorter, so the longest custom domain rises from 182 to 183 characters. No probe confirmed that S3 invokes an alias on `$LATEST` with the alias's invoke config; the next tier-3 run shows the alias's invocations in the logs that the journey's duration step reads.
- Cost to reverse: low, one alias, one invoke config and one permission in `cloud-data-server-program.ts`.
- Tags: sync, cost, infrastructure

### STA-353 · step 6 · 2026-12-18 — The tier-3 journey reads invocation durations from the broker's log group

- Question: How does the normal tier-3 journey record the warm and cold durations of the S3 path and of a sync exchange (owner question A171), when both run in one function and Lambda's REPORT line does not say which work an invocation did?
- Alternatives: CloudWatch metrics, which give one duration series per function and cannot tell the two kinds apart; the REPORT lines paired by request id with a structured line per kind, which the exchange already writes (`sync-exchange`) and the S3 path now writes too (`s3-availability`); timing from the test's side, which includes the network and API Gateway and misses the init duration.
- Choice: the REPORT lines paired by request id, read with `FilterLogEvents` through `@aws-sdk/client-cloudwatch-logs`, which `admin-installer` already depends on, now also a dependency of the private `e2e-aws` package. The step makes five cloud writes, each of which uploads a file and makes the computer exchange, waits until the log group shows both kinds, and writes one `[tier3] lambda-durations` JSON line with count, minimum, median and maximum of the warm, cold and init durations per kind. The step fails only when the log group shows neither kind of invocation.
- Cost to reverse: low, one step, one module and one log line.
- Tags: tests, tier-3, cost

### STA-353 · step 6 · 2026-12-18 — The tier-3 notice steps add the exchange's and the upload's notices, the publish failures and the authorizer's removal

- Question: Which of the checks that decision "The tier-3 notice steps watch one computer and a test connection" left out does the tier-3 run add, when review 1 (finding 8) found three of them cheap with the journey's one computer and the test's own connection?
- Alternatives: keep the earlier set; add the three cheap checks and a count of `push-publish-failed` lines; also add a second computer for SYNC-402.
- Choice: the three cheap checks and the count. A file added on the journey's computer must reach a listening connection as a rows notice that names an origin, which only the exchange's notice does, and as a bytes notice, within 30 seconds; the step logs the seconds to each (SYNC-402, SYNC-404). A step logs the number of `push-publish-failed` lines in the broker's log group during the notice steps and fails on none, because a failed publish leaves its answer alone (R10). After the extended run's teardown, `aws iot describe-authorizer` must answer ResourceNotFoundException for `<prefix>-push` (CLOUD-SETUP-422); the teardown scripts already need the AWS CLI. The `# Coverage:` lines of SYNC-402, SYNC-404 and CLOUD-SETUP-422 name what remains.
- Cost to reverse: low, steps in `e2e-aws/src/push-steps.ts` and one line in `journey.ts`.
- Tags: tests, tier-3

### STA-353 · step 6 · 2026-12-18 — A bytes notice within 30 seconds of the previous drain belongs to the burst

- Question: When does a bytes notice belong to a burst, when review 2 (findings 1 and 2) found that decision "A burst of bytes notices drains 10, 20 and then 30 seconds apart" marked a burst only while the trailing drain waited, so an import whose files land ten seconds apart drained twice per file, and a notice during the trailing drain started a second drain right after it?
- Alternatives: a notice belongs to the burst while the trailing drain waits or runs, or within 30 seconds of the previous drain's start, the trailing drain's included; the trailing drain moves to the burst's next slot, which gives one drain per 30 seconds but holds the final drain up to 30 seconds after the last notice; a longer trailing wait, which delays every lone file.
- Choice: the first, in `apps/local-data-server/bytes-drain-scheduler.ts`. A lone notice after 30 quiet seconds still drains at once, the trailing drain still fetches the files whose notices the cloud held back, and any stream of notices costs each computer at most about two drains per 30 seconds. The gaps of 10, 20 and 30 seconds and the 30-second cap stay, so SYNC-423 holds.
- Cost to reverse: low, one condition and one flag in one module.
- Tags: sync, device, cost

### STA-353 · step 6 · 2026-12-18 — The duration line reads the broker's log group from the journey's start

- Question: Which window does the `[tier3] lambda-durations` line summarize, when review 2 (finding 4) found that the five uploads' own window holds a cold start only when an upload happens to start a new instance, so most runs give the concurrency model of A171 no cold or init figure?
- Alternatives: keep the uploads' window; read the whole journey from its start, which holds the cold starts that follow the install and every later cold start of an exchange or an S3 invocation; force a cold start before the uploads, such as by an update of the function's configuration, which changes the deployment under the journey and needs a new Lambda grant for the test.
- Choice: the journey's start, through `durationLine` in `e2e-aws/src/lambda-durations.ts`. The step still waits on the uploads' own window until both kinds and an S3 invocation through `notices` appear (`uploadsReachedBroker`), and asserts on that window, then reads the window from the journey's start once and logs its summary. The line keeps the warm, cold and init durations of `s3-availability` and of `sync-exchange` apart and adds `fromMs` and `toMs`, so the model knows the span the figures cover. The journey's start is the time Vitest collects the notice steps, before the install runs. On a run that reuses a stack already up, the window holds the cold starts of the new instances that the journey's own requests start. The step's timeout rises from 240 to 300 seconds for the longer read.
- Cost to reverse: low, one step and two functions.
- Tags: tests, tier-3, cost

### STA-353 · step 7 · 2026-12-19 — SYNC-409 and SYNC-410 merge with slice A as untested slice-B scenarios

- Question: How does slice A merge while SYNC-409 and SYNC-410, the browser offline copy's notice scenarios, have no test, because slice B builds and tests that behaviour?
- Alternatives: keep both with `# Result: no test yet`, whose stated reason is the plan's tests table and step B3; move both to slice B's branch, which loses the requirements' traceability on main and splits the scenario set of one feature; add a `# Check after merge:` line, which the standard reserves for behaviour that no test before a merge can show, and slice B's browser tests can show it.
- Choice: keep both as they are. The `write-scenarios` rule admits `# Result: no test yet` with a reason stated in the plan, `pnpm check:scenarios` and `pnpm check:scenarios:strict` print 0 errors on the branch, and `plan.md` (section "Scenario tests", rows SYNC-409 and SYNC-410, and step B3) names slice B as the step that tests them.
- Cost to reverse: low, two scenarios move between branches.
- Tags: scenarios, slices

### STA-353 · step 7 · 2026-12-19 — A171's model keeps the design without SQS

- Question: Does the concurrency model that owner question A171 asked for, built from the `[tier3] lambda-durations` line of the tier-3 run on 926b0f74, show that the landed-object path through the alias `notices` needs an SQS queue to stay under the deployment's Lambda concurrency cap of 10?
- Alternatives: keep the built design, where each landed object's S3 event invokes the broker through `notices` with no retry and a 60-second maximum event age; put an SQS queue with at most 2 concurrent invocations between S3 and the broker.
- Choice: keep the built design, by the coordinator's model. Peak concurrency, as the mean from warm medians and as the worst-case bound: a phone's first backup 1.0 to 1.4 and 3.6 to 5.8; a household import of 2 members with 5,000 photos each in an hour 2.2 and 8.1, of which the S3 handler takes 0.32; the old-layout move 0, because the install deploys the S3 subscription after the command line copies the files. The larger term is the rows-notice drains that nothing damps (1.2 of the mean in the household import), and a queue cannot reach them. The result depends most on four guesses: the uploader's exchange rate during record writes (1.3 a second), 2 other connected devices per member, the household uplink and photo size that set the S3 rate, and an exchange cold start of 1.8 seconds. Whether S3 invocations through `notices` share warm environments with API requests is unverified. Two follow-ups wait: one tier-3 check that sends one API request, then one upload, and logs whether the first S3 invocation through `notices` starts cold; and a damping of rows-notice drains, where a notice within a few seconds of the previous drain's start waits for that drain's rerun, deferred until an import shows 503s, because it delays records.
- Cost to reverse: medium, a queue, its permissions and its teardown.
- Tags: cost, cloud, concurrency

### STA-353 · step 7 · 2026-12-19 — STA-398's harness changes get no further tier-3 run

- Question: Does the rebase onto 82f66c25, which brings STA-398's cloud harness guard and install-only setup, need another tier-3 run after the green extended run on 9f3577db, which was based on a346893d?
- Alternatives: rerun tier 3 extended on the new head, a cold install and teardown of about 90 minutes; rely on the green run on 9f3577db, the e2e-aws unit tests in the local CI checks on the new head, and STA-398's own tier-3 runs.
- Choice: no further run. STA-398 changes only the e2e-aws and e2e-aws-custom-domain harnesses, their README, the feature folder and the marks; no product package, installer, bootstrap or teardown script changes. The rebase met two conflicts: `e2e-aws/package.json` and `pnpm-lock.yaml` both added `@aws-sdk/client-cloudwatch-logs`, and the branch now takes main's `^3.0.0` entry, which `pnpm install --frozen-lockfile` accepts; and `endJourney` in `e2e-aws/src/journey.ts`, where main's `runTeardownScript(script, paths)` replaces the branch's two calls and the branch's `expectNoNoticeAuthorizer` still runs after every teardown, as before. `pnpm --filter @starkeep/e2e-aws typecheck` passed on every commit from the first conflicted one. A harness regression that only a cloud run shows would surface at the next tier-3 run of any branch.
- Cost to reverse: low, one tier-3 run.
- Tags: tests, tier-3, rebase

### STA-353 · step 8 · 2026-12-19 — Slice B's scenarios may carry "no test yet" in slice A's PR

- Question: May PR #302 (slice A) be marked ready while SYNC-409 and SYNC-410 carry `# Result: no test yet`, when the merge gate's ready conditions allow that mark only on scenarios marked "Out of scope:" or "Check after merge:"?
- Alternatives: allow scenarios that a later slice of the same ticket tests; remove the two scenarios from this branch and let slice B add them back; hold #302 until amkoller/skills#176 changes the rule.
- Choice: allow them. The owner chose option 1 in chat on 2026-12-19, verbatim: "Option 1 for 409 and 410 and this should be clarified in the development skills, file an issue". `requirements.md`, section "Slices", assigns SYNC-409 and SYNC-410 to slice B, and slice B's own merge gate requires their tests. The skills clarification is tracked in amkoller/skills#176.
- Cost to reverse: low; the scenarios stay unchanged.
- Tags: process, scenarios

### STA-353 · step 7 · 2026-12-19 — The rebase onto STA-397 changed no patch but the run log's context

- Question: Does the rebase of #302 from 82f66c25 onto c0fd93e2, where STA-397 (#295) merged, change any commit of the branch beyond a mechanical merge, so that the branch needs another review?
- Alternatives: order a review of the rebased branch; rely on the stable patch IDs and the range-diff of the 63 commits, with the pre-rebase head dc4be1f2.
- Choice: no review. The rebase replayed all 63 commits without a stop: `scenarios/run-log.md` merged by union, and the marks tool's merge driver merged `scenarios/test-states.json`. These are the only two files that both sides changed. `git patch-id --stable` matches for 60 of the 63 commits. `git range-diff origin/main dc4be1f2 HEAD` marks the other three as changed only in the context lines of `scenarios/run-log.md`, where STA-397's rows now precede the branch's rows: 3ef15c42 ("Issue notice tickets on the device, mobile and browser branches"), c07c4282 ("Record the unit marks of the notice ticket and authorizer tests") and 10fd6a96 ("Send a rows notice for each successful write through /data and /app-data"). No code, test or scenario line changed. `git diff --check origin/main` found no conflict marker, and `test-states.json` and the three changed `package.json` files hold no duplicate key.
- Cost to reverse: low, one review of the branch.
- Tags: rebase, review

### STA-353 · step 7 · 2026-12-19 — STA-397's marks tool gets no further tier-3 run

- Question: Does the rebase onto c0fd93e2, which brings STA-397's changes to how the marks tool runs and judges test runs, need another tier-3 run after the green extended run on 9f3577db?
- Alternatives: rerun tier 3 standard or extended on sktest95 on the rebased head; rely on the green run on 9f3577db and a re-judgement of that run's saved report by the new marks tool.
- Choice: no further run. STA-397 changes only `scripts/scenario-marks.mjs`, the three `scripts/vitest-marker*.mjs` and `vitest-markers-off*.mjs` helpers, `scenarios/README.md`, its own scenarios and tests, and the test-changes profile; no product package, harness test, installer, bootstrap or teardown script changes. The new reporter adds a status file and records setup errors and markers, and changes no test's behaviour. `node scripts/scenario-marks.mjs aws --reports e2e-aws/.scenario-reports/aws.json --dry-run` on the rebased head judged the saved report of the run on 9f3577db at 198 passed, 0 failed and 30 skipped, the counts of its run-log row, and changed no mark. The tool's only complaint named six test lines of APP-DEV-371 and APP-DEV-375, which STA-398 added after that run's base a346893d, so the run's commit lacked those tests. The previous decision "STA-398's harness changes get no further tier-3 run" already covers them.
- Cost to reverse: low, one tier-3 run.
- Tags: tests, tier-3, rebase

### STA-353 · step 8 · 2026-12-19 — Review exemptions after the rebase onto STA-397

- Question: Does the rebase of 2026-12-19 onto c0fd93e2 need a sixth review, given that it rewrote every reviewed commit?
- Alternatives: order a review of the rebased branch; exempt the rebased review and the record commit by section "Reviews: judgment over ritual" of the coordinator skill.
- Choice: exempt them. The reviewed head 91ce57fbe became dc858496 with the same stable patch ID (b15824927a9a); 60 of 63 commits keep their patch IDs, and the other three change only context lines of `scenarios/run-log.md` (decision "rebase onto STA-397" above). 595565f9 holds run records, result marks, test states, decision entries and state only.
- Cost to reverse: low, one short review.
- Tags: process, review

- Review exemption: 71f3fa446873 — review 5's formatting commit rebased onto c0fd93e2; the reviewed head's patch is unchanged (stable patch ID b15824927a9a before and after)
- Review exemption: 595565f96daf — run records, result marks, test states, decision entries and state only; no code, test or scenario text changed; first bullet
