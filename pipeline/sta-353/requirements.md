# STA-353 requirements: push sync with change notices

Source: ticket STA-353 (section "Ticket" of `state.md`) and the owner's plan of 2026-12-10, `starkeep-internal:plans/plan-push-sync-mqtt-2026-12-10.md`. The plan's three owner decisions stand: the per-deployment dependency on AWS IoT Core, background push on Android left to STA-354, and no separate fallback poll for a connected client. This document reopens none of them. Background: `starkeep-internal:plans/accounts-and-roles-answers-2026-12-10.md`, section "Push sync over MQTT on AWS IoT", and `starkeep-internal:plans/brainstorm-accounts-and-roles-2026-12-07.md`, section "A possible sequence".

Terms used below:

- A **change notice** is the message the cloud sends after a change: "this channel of this library changed, ask for it now". The scenarios use this term.
- A **notice connection** is a device's MQTT-over-WebSocket connection to the account's AWS IoT Core endpoint.
- A **notice ticket** is the short-lived signed document that the cloud data server issues and that the notice authorizer verifies when a device connects.
- A **device** is a computer's local data server, a phone app such as Photos mobile, or a browser's offline copy of an app.
- A **catch-up exchange** is the one exchange per channel that a device runs after each connect and each ticket renewal.

## Problems

1. Every syncing device asks the cloud for changes on a timer, even when nothing changed. A computer runs one exchange per channel every 30 seconds (`PULL_INTERVAL_MS` in `apps/local-data-server/server.ts`), and a browser's offline copy runs a round every 60 seconds while a tab is visible (`ROUND_EVERY_MS` in `packages/app-client/src/browser/client.ts`). Photos mobile syncs every 30 seconds in the foreground. Each poll costs one cloud data server invocation. The cloud operator pays for it. Evidence: the two constants above; scenario SYNC-400 states the computer's flow as it behaves today.
2. The polling cost grows with every device, every channel per device and every idle account. A computer that syncs Drive and two cloud apps makes three exchanges every 30 seconds, about 8,600 invocations a day while idle. The cloud operator pays for it, and the coming self sign-up and joint libraries multiply it. Evidence: arithmetic on the constants of problem 1.
3. Idle polling competes with members' real requests for the deployment's Lambda concurrency of 10. A member whose request arrives while idle devices hold the slots gets a throttled answer. Evidence: the limit of 10 that `packages/admin-installer/src/builtin-programs/cloud-data-server-program.ts` documents beside its concurrency settings; that idle polls cause throttled answers for members is a hypothesis.
4. A change waits up to one poll interval to reach another device. A member who adds a document on one computer sees it on the other computer up to 30 seconds later (SYNC-010), and in an open offline-ready app up to a minute later (SYNC-068). Evidence: SYNC-010 and SYNC-068 state these times.
5. A shorter interval would worsen problems 1 to 3, so polling cannot fix problem 4. Evidence: follows from problems 1 and 2.

## Goals

- A device that holds a notice connection learns of a change within a few seconds and then asks for it through the existing exchange (problem 4).
- An idle device with a notice connection makes no exchange between ticket renewals, so its cost drops to one ticket request and one catch-up exchange per channel every fifteen minutes (problems 1 to 3).
- A device without a notice connection, an older device and an older cloud sync exactly as today.
- Push adds no new path to read or write data: notices carry no data, devices never send notices, and the exchange and the signed file URLs stay the only ways to read data.

## Non-goals

- No background push on Android through Firebase Cloud Messaging. STA-354 owns it (plan decision 2). Photos mobile's background work keeps its scheduled interval.
- No presence: no feature learns which devices are online, and the broker has no disconnect handler.
- No persistent broker sessions and no queued notices for offline devices. The catch-up exchange on each connect recovers every missed change.
- No change to the exchange, its wire format or the sync protocol version (`SYNC_PROTOCOL_VERSION` stays 2). The notice carries its own version field.
- No timed fallback poll for a connected device (plan decision 3).
- No per-app entitlement checks. STA-351 owns them; requirement R17 states how the two features meet.
- No notices for changes that no exchange returns, such as deployment settings or the cloud operator's account changes.
- No change to how a local write nudges a computer's own exchange, to the backoff after a failed exchange (SYNC-027), or to back-to-back rounds while a channel has more to send (SYNC-014).
- No change to a computer or a phone that runs without a cloud or is signed out. A local-only device opens no notice connection.

## Requirements

### The notice

- R1. A change notice names one channel of one library and says only that the channel changed and the device should ask for the change. Its body holds a format version `v`, a kind (`rows` or `bytes`), the cloud's change mark after the commit, and the node id of the device whose exchange made the change, or null. It holds no records, rows, keys, file names, types or labels. (ACCESS-418)
- R2. The topic of a notice is `starkeep/<prefix>/lib/<libraryId>/ch/<channelAppId>`. `<prefix>` is the deployment's stack prefix, `<libraryId>` equals the account's Cognito `sub` today, and `<channelAppId>` is `starkeep-drive` for common data or the app id for an app's own data. A later split of principals from libraries keeps a personal library's id, so topics need no rename. (ACCESS-415)
- R3. A device treats every message on a topic it subscribed to as "ask for this channel now", whatever its `v`, so a newer cloud's notice never stops an older device from syncing. A device may skip the exchange only when its own watermark for that channel already covers the notice's change mark. A device skips a notice that names its own node as the origin. (SYNC-402)
- R4. The exchange, its wire format and the sync protocol version stay unchanged. A device learns that the cloud offers notices, and where to connect, from the response of `GET /apps/starkeep-drive/deployment/settings`. The notice settings come from the deployed infrastructure, never from the operator-written settings document, so an operator's settings save cannot remove them. A browser's offline copy, whose branch admits no settings read, learns the same from the ticket route's answer, and a cloud without notices answers that route with 404 (plan decision "A browser copy discovers notices through the ticket route"). (SYNC-010, SYNC-407)

### Which writes send notices

- R5. The cloud data server sends a notice only after the change commits, so a notice never announces a change that the device's next exchange cannot see. (SYNC-402)
- R6. An exchange that applied at least one row on a channel sends one notice for that channel of that library. One exchange sends at most one notice per channel, however many rows it applied. An exchange that applied nothing sends no notice. (SYNC-402, SYNC-401)
- R7. A write through a cloud app's signed `/data/*` routes or `/app-data/*` routes, including a scheduled job's run on the delegated branch, sends one notice per affected channel per request: Drive's channel for common records and labels, and the app's own channel for the app's own rows. (SYNC-403)
- R8. File bytes that land in the cloud send a `bytes` notice once the availability path in `packages/admin-installer/builtin-apps/cloud-data-server/src/api-handler.ts` (`handleS3Availability`) has recorded them as present: on Drive's channel for a common file, and on the app's channel for an app-private file. (SYNC-404)
- R9. Any other cloud-side writer that changes what an exchange returns, such as a background job of the platform, either sends a notice for the affected channel or appears in the plan with the reason it sends none. Without a notice, such a change reaches a connected device at its next catch-up exchange. (SYNC-405)
- R10. A failed or slow publish never fails or reverts the write. The handler waits for the publish at most a short bound, which the planner picks and logs, then logs the failure and answers the write as usual. The handler publishes before it returns its response, because a Lambda freezes after the response. (SYNC-405)

### Devices

- R11. A computer opens a notice connection when it is signed in and the cloud offers notices. It subscribes to the topics of the channels it syncs, routes each notice to that channel's exchange, and runs no timed exchange while the connection holds. A notice that arrives while that channel's exchange runs leads to one more exchange after it. (SYNC-401, SYNC-402, SYNC-403, SYNC-404)
- R12. Every connect and every reconnect runs one catch-up exchange per subscribed channel. A device renews its ticket and reconnects before the ticket ends, which runs a catch-up exchange every fifteen minutes at most. A lost notice therefore delays a change by at most about fifteen minutes. (SYNC-401, SYNC-405)
- R13. A device without a working notice connection syncs on today's timer: every 30 seconds for a computer and for Photos mobile in the foreground, and every minute for a visible browser copy. The same holds for a cloud that offers no notices and for a device build without push. (SYNC-010, SYNC-068, SYNC-400)
- R14. Reconnects after a failure wait a random delay that grows with each attempt (jittered exponential backoff), and the first ticket request of a device after start-up also waits a random delay. The planner picks and logs the window and the cap. After the notice service drops every connection, or after a cloud update, the reconnects and their catch-up exchanges spread out instead of arriving together under the concurrency limit of 10. (SYNC-406)
- R15. A computer learns that an updated cloud offers notices without a restart or a new sign-in, at the latest at its next ticket or token renewal, within fifteen minutes. (SYNC-407)
- R16. A browser's offline copy opens its notice connection from the leader tab that already runs the copy's rounds, subscribes to Drive's channel and the app's own channel, and starts a round on a notice. A copy with no visible tab makes no exchange, as today, and catches up when a tab shows again. The page's content security policy, where one applies, allows the connection to the notice endpoint, on the cloud's shared address and on an app's own address. (SYNC-409, SYNC-410)

### Authorization

- R17. `POST /push/ticket` runs on the device, mobile and browser branches of the cloud data server, after the same admission code that admits the branch's sync exchange: the device token on the device branch, the mobile token with its attested key's signature on the mobile branch, and the browser key's signature beside the session cookie, through the cloud's own address, on the browser branch. The route reuses that code; it adds no parallel rule set. A request that the branch would refuse for an exchange gets the same refusal for a ticket. The route joins the device allowlist (`deviceMayCall`), and the browser branch admits it beside `POST /sync/exchange`. (ACCESS-414, ACCESS-082)
- R18. The ticket names only topics of the caller's own library and only the channels that the same branch admits for a sync exchange: Drive and every app installed in the cloud, mobile-only registrations included, for a computer; Drive and the attested app for a phone app; Drive and the key's app for a browser copy. The ticket route computes a computer's channels by applying the device branch's per-channel check to each candidate app, so a check that STA-351 adds to that branch narrows the ticket with no second change. (ACCESS-411, ACCESS-412, ACCESS-413)
- R19. The ticket names the member's `sub` (the library), the channel ids it may listen to, the client-id prefix, the deployment's prefix and `exp`, from which the authorizer builds the topics (plan section "D2. The notice ticket and its key"). It is signed with HMAC-SHA256 under a per-deployment key that the cloud data server's program derives from the deployment's delegation signing key and passes to the broker and the authorizer (plan decision "Ticket key derived from the delegation key"). Its `exp` is the earlier of fifteen minutes after issue and the expiry of the credential that the request presented, so a ticket never outlives its sign-in. (ACCESS-416, ACCESS-419, ACCESS-420)
- R20. The notice authorizer verifies only the ticket's signature and expiry, reads the key from its environment, and calls neither Cognito, SSM nor the database. It grants `iot:Connect` for a client id that starts with the ticket's prefix, and `iot:Subscribe` and `iot:Receive` on the ticket's topics only. It never grants `iot:Publish`. It sets the connection's end to the ticket's remaining life. (ACCESS-415, ACCESS-416, ACCESS-417)
- R21. A device loses push access within fifteen minutes after "Sign out all devices", "Disable", removal from the data group, an uninstall of the app from the cloud, removal of a phone app's mobile surface, or deletion of a phone or browser key, because its open connection ends with its ticket and the ticket route re-runs the branch's checks. A browser copy loses push access no later than its sync access ends (ACCESS-244). (ACCESS-419, ACCESS-420, ACCESS-421)
- R22. The cloud data server's role gains `iot:Publish` on `topic/starkeep/<prefix>/*` only. The permissions boundary of that role allows it through a bootstrap update. No device role, app role or identity-pool role gains any IoT permission. (ACCESS-417)
- R23. Several deployments share one AWS account and region, and IoT Core has one endpoint per account and region. A deployment therefore names its authorizer by its prefix, never sets the account's default authorizer or any other account-wide IoT setting, and never touches another prefix's topics or resources. (ACCESS-415, CLOUD-SETUP-422)

### STA-351 (per-app entitlements)

- R24. Whichever of STA-353 and STA-351 merges second makes the ticket route apply STA-351's account check. STA-351's requirements R15, R16 and R17 (draft PR #289, `pipeline/sta-351/requirements.md` on `feat/sta-351-app-entitlements`) add an account-apps refusal to the mobile, browser and device branches. On the mobile and browser branches the shared admission code refuses the ticket with `APP_NOT_ALLOWED`, as it refuses the exchange. On the device branch, the per-channel check of R18 drops every app that the account may not use from the ticket's topics, and Drive's channel stays, because Drive follows the library (STA-351's F90). A narrowed choice then ends push access within fifteen minutes, as STA-351's R25 requires for every path. The second feature to merge adds one scenario for that case beside STA-351's ACCESS-267 to ACCESS-269.

### Mobile without a cloud app

- R25. A phone app registered without cloud compute (`--mobile-only`) gets a ticket for Drive's channel and its own channel and receives notices in the foreground, as an app with compute does. (ACCESS-412)

### Infrastructure, upgrade and teardown

- R26. The cloud data server's Pulumi program owns the notice authorizer function, the `aws.iot.Authorizer` resource with token signing off (the ticket carries its own signature), IoT's permission to invoke the function, the ticket key and the publisher's grant. Any resource an install creates outside Pulumi state is removed by every teardown path that covers it: the cloud data server's uninstall, `scripts/teardown-cloud-data-server.sh` and `scripts/teardown-bootstrap.sh`, which changes in lockstep with the bootstrap resources (`skill-profiles/development-process.md`, section "Design rules"). Removing one deployment leaves another deployment's notices working. (CLOUD-SETUP-422)
- R27. An existing deployment gains push through the normal updates: `starkeep update --platform --bootstrap` for the boundary grant and `starkeep update --platform` for the authorizer, the routes and the publisher. Devices then pick push up without a restart (R15). (SYNC-407)
- R28. A cloud offers notices in its settings response only when it can send them. A platform update without the bootstrap update, which leaves the publisher without its grant, offers no notices, so devices keep their timers instead of waiting fifteen minutes for each change. (SYNC-408)
- R29. Older devices keep polling against an updated cloud, and updated devices keep polling against an older cloud. (SYNC-010, SYNC-068, SYNC-400)
- R30. `docs/data-roles-and-permissions.md` names the publisher's grant, the boundary change and the authorizer's role. The plan runs the reachability pass of `docs/reachability-review-requirement.md` for the ticket key, the authorizer and the new route on each branch.

### Cost

- R31. Push adds no fixed monthly charge. Its usage charge for a typical deployment stays at or below 10 cents a month after the free tier, or the owner approves the higher figure before the change merges (assumption A1).

### Idle cost

- R32. An idle device with a notice connection makes no exchange between ticket renewals: one ticket request and one catch-up exchange per channel every fifteen minutes. (SYNC-401, SYNC-410)

## Requirement | Scenarios

Scenarios that a requirement changes: SYNC-010 (now the case without notices), SYNC-068 (now the case without notices), SYNC-400 (written first as today's flow, now the case without notices) and ACCESS-082 (now names change notices among the computer's allowed uses).

| Requirement | Scenarios                                                                                                                                                                                                                                                                 |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1          | ACCESS-418                                                                                                                                                                                                                                                                |
| R2          | ACCESS-415                                                                                                                                                                                                                                                                |
| R3          | SYNC-402. Unit tests cover the unknown `v`, the watermark skip and the origin skip: no actor observes them apart from timing.                                                                                                                                             |
| R4          | SYNC-010, SYNC-407. A contract test of the settings response covers the push block; no actor observes the field.                                                                                                                                                          |
| R5          | SYNC-402. An integration test checks that the publish follows the commit.                                                                                                                                                                                                 |
| R6          | SYNC-402, SYNC-401. A unit test covers one notice per channel per exchange, and none for an exchange that applied nothing.                                                                                                                                                |
| R7          | SYNC-403                                                                                                                                                                                                                                                                  |
| R8          | SYNC-404                                                                                                                                                                                                                                                                  |
| R9          | SYNC-405                                                                                                                                                                                                                                                                  |
| R10         | SYNC-405                                                                                                                                                                                                                                                                  |
| R11         | SYNC-401, SYNC-402, SYNC-403, SYNC-404                                                                                                                                                                                                                                    |
| R12         | SYNC-401, SYNC-405                                                                                                                                                                                                                                                        |
| R13         | SYNC-010, SYNC-068, SYNC-400                                                                                                                                                                                                                                              |
| R14         | SYNC-406. Unit tests with fake timers check the spread of many simulated devices' reconnects.                                                                                                                                                                             |
| R15         | SYNC-407                                                                                                                                                                                                                                                                  |
| R16         | SYNC-409, SYNC-410                                                                                                                                                                                                                                                        |
| R17         | ACCESS-414, ACCESS-082                                                                                                                                                                                                                                                    |
| R18         | ACCESS-411, ACCESS-412, ACCESS-413                                                                                                                                                                                                                                        |
| R19         | ACCESS-416, ACCESS-419, ACCESS-420                                                                                                                                                                                                                                        |
| R20         | ACCESS-415, ACCESS-416, ACCESS-417                                                                                                                                                                                                                                        |
| R21         | ACCESS-419, ACCESS-420, ACCESS-421                                                                                                                                                                                                                                        |
| R22         | ACCESS-417. The IAM permission tests (`packages/iam-permission-tests`) cover the grant and the boundary.                                                                                                                                                                  |
| R23         | ACCESS-415, CLOUD-SETUP-422                                                                                                                                                                                                                                               |
| R24         | None yet: the second feature to merge writes the scenario beside STA-351's ACCESS-267 to ACCESS-269.                                                                                                                                                                      |
| R25         | ACCESS-412 (row "as a mobile-only registration")                                                                                                                                                                                                                          |
| R26         | CLOUD-SETUP-422                                                                                                                                                                                                                                                           |
| R27         | SYNC-407                                                                                                                                                                                                                                                                  |
| R28         | SYNC-408                                                                                                                                                                                                                                                                  |
| R29         | SYNC-010, SYNC-068, SYNC-400                                                                                                                                                                                                                                              |
| R30         | No behaviour: a documentation and review requirement.                                                                                                                                                                                                                     |
| R31         | No behaviour: the planner confirms the figure from the probe's findings (assumption A1).                                                                                                                                                                                  |
| R32         | SYNC-401, SYNC-410. Planned check: an integration test runs a computer against a fake broker with a shortened ticket life and counts the exchanges the cloud receives; the tier-3 run reads the exchange log lines of an idle computer on `sktest` (SYNC-063's log line). |

The plan's section "Tests" names behaviours the owner expects covered. They map as follows: a change between two computers within a few seconds (SYNC-402), a lost notice healed at the next renewal (SYNC-405), revocation within fifteen minutes and a refused foreign library (ACCESS-419, ACCESS-415, ACCESS-416), a phone app's ticket naming only Drive and its own channel (ACCESS-412), an idle connected computer making no exchange between renewals (SYNC-401), and a cloud or a device without push syncing as before (SYNC-010, SYNC-400). The first four need tier 3 on `sktest`, because only AWS has IoT Core.

## Assumptions

Each assumption is a behaviour of AWS or a library that a requirement relies on and that no evidence in this repository states. The planner confirms each one, with the separate probe agent's findings on pricing, quotas and browser support.

- A1. A typical deployment, two computers connected all month plus phones and browser tabs for some hours a day, costs well under 10 cents a month in IoT Core connection minutes and messages, with no fixed charge, and the authorizer's Lambda invocations (about 96 a day per connected device) stay within the Lambda free tier. Source: the plan's section "Cost and limits", unverified against current pricing.
- A2. An IoT Core custom authorizer accepts a ticket that a browser sends over MQTT-over-WebSocket, from a page that can set only what the browser lets it set, and also works for a Node computer and an Android app.
- A3. The authorizer's response can grant a client-id prefix and topic-scoped subscribe and receive, and can end the connection after a given number of seconds (`disconnectAfterInSeconds`).
- A4. A publish through the IoT data plane from the cloud data server Lambda completes in well under a second in the common case, and IoT Core delivers a QoS 1 message to connected subscribers within a few seconds.
- A5. After a commit in Aurora DSQL, an exchange that starts on another connection sees the committed rows, so a notice sent after the commit never announces an invisible change.
- A6. Per-account IoT quotas, such as the number of custom authorizers, connections and subscriptions per connection, leave room for several deployments in one account and region.
- A7. A Lambda that a custom authorizer invokes counts against the account's concurrency limit of 10, as the ticket's agent notes say, and one invocation per connect and per renewal stays within it with the jitter of R14.
- A8. Updating the authorizer or the cloud data server does not drop open IoT connections. A drop by the notice service itself, as SYNC-406 assumes, does happen during maintenance.

## Corner conditions

starkeep-core keeps no system constraints document, so no list of corner conditions exists. This sweep covers the profile's design rules and the conditions that recur in this project:

- Install leftovers outside Pulumi state: requirement R26.
- Teardown in lockstep with bootstrap resources: requirement R26.
- Several deployments per account and region: requirement R23.
- The Lambda concurrency limit of 10: requirements R14 and R20, assumption A7.
- Throttled answers under load must not fail a test: the plan's tests treat a throttled answer as a defect to fix, not as noise.
- Existing deployments and older clients: requirements R27 to R29.
- Live deployments run other branches: excluded from the requirements, because the step agents' briefs already forbid touching a live deployment.
- Apps on their own address: requirement R16.
- Mobile-only registrations: requirement R25.
- Local-first devices: a device without a cloud or a sign-in opens no connection (section "Non-goals").

## Slices

The plan's section "Steps" proposes four shipping steps. These slices merge its steps 1 and 2, because step 1 alone would stop a connected computer's timer while cloud app writes, jobs and file arrivals send no notices yet, so those changes would wait up to fifteen minutes instead of 30 seconds.

1. **Slice A, starkeep-core: cloud and computer.** Infrastructure, the notice authorizer, the ticket key, the ticket route on the device, mobile and browser branches, the publisher on every write path of R5 to R10, the settings response, teardown, the IAM documentation, and the computer's notice connection. Requirements R1 to R15, R17 to R32, without R16. Scenarios: every new SYNC, ACCESS and CLOUD-SETUP scenario except SYNC-409 and SYNC-410, and the changed SYNC-010, SYNC-400 and ACCESS-082. This slice delivers most of the savings, because computers poll the most channels. It merges alone: browsers and phones keep polling against it.
2. **Slice B, starkeep-core: browser offline copy.** The leader tab's notice connection, the content security policy allowance, and the app client's release. Requirement R16, and R13 for the browser. Scenarios SYNC-409, SYNC-410 and the changed SYNC-068. It merges alone after slice A, stacked one deep. Slice B may join slice A if the planner finds the browser part small.
3. **Slice C, starkeep-apps: Photos mobile in the foreground.** It starts after the core release that carries slice A, with apps scenario IDs 430 to 439. The apps branch writes these scenarios when the slice starts:
   - A member's photo taken on the computer appears in Photos on the phone, open in the foreground, within about ten seconds.
   - A cloud operator finds Photos open and idle in the foreground making one exchange per channel every fifteen minutes and none in between.
   - A member's photos keep syncing in the background on Photos' scheduled work, as today.
   - Photos registered without cloud compute receives notices in the foreground.
   - Photos against a cloud from before change notices syncs every 30 seconds in the foreground, as today.
   - Photos brought back to the foreground catches up at once.
   - Photos stops receiving notices within fifteen minutes after a cloud operator signs the member out of all devices, and its next ticket request is refused.

The owner's "later tickets" step stays out: background push on Android (STA-354) and presence.

## Operator steps

An existing deployment gains push by running `starkeep update --platform --bootstrap` and then `starkeep update --platform`. The shipper sends this step through the operator channel of `skill-profiles/development-process.md`, never through a PR body.

## Owner action items

None.

## Owner questions

None. The plan's decisions settle the behaviours that would otherwise need the owner, and `decisions.md` logs this step's smaller choices.
