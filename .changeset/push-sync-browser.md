---
"@starkeep/protocol-primitives": minor
"@starkeep/app-client": minor
---

Bring change notices to a browser's offline copy. protocol-primitives gains `NoticeConnection`, which connects, renews and reconnects for a computer, a browser copy or a phone, and `BytesDrainScheduler`, which paces the syncs that a burst of file notices starts. `NoticeConnection` takes no settings reader when the ticket route alone tells whether the cloud offers notices. An offline copy's leader worker now asks the ticket route through the browser branch, holds the notice connection while a tab of the app is visible, and runs a round on each notice. The one-minute rounds then run only while the last round did not complete or a change of the copy waits. The ticket route's answer names its issue time (`iat`), and `NoticeConnection` times each renewal from the ticket's own life, so a device whose clock is wrong renews as often as any other. A cloud that answers the ticket route with 404 or 403 keeps the copy on its one-minute rounds. An app that sets a content security policy on the response that serves the copy's worker must allow `connect-src wss://<endpoint>` for the notice endpoint.
