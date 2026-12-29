---
"@starkeep/app-client": patch
---

On an app's own address, the cloud's edge now removes a cookie whose name only resembles the name of a protected session cookie, and a protected cookie that arrives twice. The genuine session cookie beside such a lookalike stays, and so do cookies with other names. Nothing changes on the cloud's main address.

A cloud operator runs `starkeep update --all`. The updated cloud applies the rules for every app on its own address, also for an app that still holds an older `@starkeep/app-client`. The origin gate of `@starkeep/app-client/edge` now reads cookies through `cookiePairs`, with the same results as before.
