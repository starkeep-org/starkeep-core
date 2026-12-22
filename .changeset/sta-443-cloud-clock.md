---
"@starkeep/protocol-primitives": minor
"@starkeep/app-client": patch
---

A phone app and an offline-ready app keep syncing on a device whose clock is more than five minutes off. After the cloud refuses a signed time, `withMobileKeySignature` and the browser copy sign the same request once more with the time from the refusal's `Date` header, and keep the correction in memory. `createCloudClock` holds the correction. The cloud's check stays the same, so no cloud update is needed.
