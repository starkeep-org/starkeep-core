# STA-353 Push sync over MQTT

- ID: STA-353
- Short name: Push sync over MQTT
- Operator: amkoller
- Ticket: STA-353
- Size: large; slices A (core: cloud and computer), B (core: browser offline copy) and C (starkeep-apps: Photos mobile), set at step 1 in requirements.md, section "Slices"
- Order: 1 (owner request of 2026-12-18; STA-351 stays paused)
- Step: 7 done for slice A (review 5 of the two tier fixes done; tier 3 extended on sktest95 passed on 9f3577db, based on a346893d; the branch is rebased onto c0fd93e2, where STA-397 merged, with no patch changed but the run log's context; the local CI checks passed on 50d8e976, with the browser tier's offline suite green only in a rerun alone after 9 failures under load; the stack is torn down)
- Next: 8 Ready to merge after hosted CI. Decisions "The rebase onto STA-397 changed no patch but the run log's context" and "STA-397's marks tool gets no further tier-3 run" wait for the coordinator's review exemption; F170 and the decision on SYNC-409 and SYNC-410 are answered
- Blocked by: —
- PR: #302 (draft)
- IDs: 400…429, apps 430…439, F170…179, A170…179, Q141…145, apps Q131…135
- Updated: 2026-12-19 13:35

## Request

The owner, 2026-12-18 (verbatim): "Act as coordinator and work on STA-353. Run up to 2 subagents in parallel"

## Ticket

STA-353, "Push sync: notify devices of changes over MQTT on AWS IoT instead of polling". Description, verbatim:

> Devices learn about changes by polling. Polling costs requests and Lambda concurrency (cap 10) even when nothing changed, and the cost grows with every device, every idle signed-up account and every library a device syncs. Shared household and team libraries and open self sign-up both multiply that cost.
>
> The owner intends to move sync from pull to push, with MQTT notifications over AWS IoT.
>
> ## Done when
>
> - A device receives a notification when data it syncs changes, and then pulls the change. The notification only says "changed, pull now"; the pull path stays as it is.
> - A connected client runs no timed poll. The catch-up exchange at each 15-minute ticket refresh heals a missed notification, and a disconnected client polls at today's interval.
> - Notification topics are keyed by library id. Today a library id equals the account's Cognito `sub`, so the topics carry over to shared libraries without a rename.
> - A device may subscribe only to topics of libraries its person belongs to and apps the person may use. Revoking access ends the subscription. The authorization reuses the broker's existing checks rather than a parallel rule set.
> - Clients discover push through deployment settings, and the notification carries its own version field. The exchange and the sync protocol version stay unchanged (attached plan, section "Versioning and upgrade path").
> - An idle connected device makes no exchange between ticket refreshes, so its Lambda cost drops to the refreshes and their catch-up exchanges. Background push on Android (Firebase Cloud Messaging) is out of scope and gets its own ticket.
>
> ## Order
>
> - After release 2 of STA-295 (the common-data rename and the breaking migrations), not inside it.
> - Before self sign-up (step 3 of the accounts sequence) and before shared libraries (step 6). It can run in parallel with per-app entitlements (STA-351) and app-only users.
>
> Agent notes: Reasoning: starkeep-internal `plans/accounts-and-roles-answers-2026-12-10.md`, section "Push sync over MQTT on AWS IoT". Accounts sequence: `plans/brainstorm-accounts-and-roles-2026-12-07.md`, section "A possible sequence". An IoT custom authorizer is one way to reuse the broker's checks; it also counts against the Lambda concurrency cap. Mobile sync without a cloud app (compute-less `--mobile-only` registration) must keep working.

Comments: none. Attached document: "Plan: push sync over MQTT on AWS IoT Core" (Linear document 185898e0-b50d-4208-b21b-36809e830969), the same plan as starkeep-internal `plans/plan-push-sync-mqtt-2026-12-10.md`. Related: STA-351, STA-295, STA-354 (background push on Android).
