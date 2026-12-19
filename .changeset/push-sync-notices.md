---
"@starkeep/protocol-primitives": minor
---

Add change notices for push sync: the notice topics, the notice body and its parser, the signed notice ticket, the connection timing helpers and a minimal MQTT 3.1.1 subscriber over the platform `WebSocket`. `readNoticeTicketPayload` reads a device's own ticket for its topics. `CloudTokenSource.current` takes an optional `minRemainingMs`, which refreshes a cached ID token with less life left. The package is now marked side-effect-free, so a bundle drops the modules it does not use.
