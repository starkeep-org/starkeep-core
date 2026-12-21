---
"@starkeep/protocol-primitives": minor
"@starkeep/app-client": minor
---

Bring change notices to a browser's offline copy. `NoticeConnection` and `BytesDrainScheduler` move into protocol-primitives, and `NoticeConnection` takes no settings reader when the ticket route alone tells whether the cloud offers notices. An offline copy's leader worker now asks the ticket route through the browser branch, holds the notice connection while a tab of the app is visible, and runs a round on each notice instead of every minute. The ticket route's answer names its issue time (`iat`), and `NoticeConnection` times each renewal from the ticket's own life, so a device whose clock is wrong renews as often as any other. A cloud that answers the ticket route with 404 or 403 keeps the copy on its one-minute rounds. An app that sets a content security policy on the response that serves the copy's worker must allow `connect-src wss://<endpoint>` for the notice endpoint.
