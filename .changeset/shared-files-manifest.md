---
"@starkeep/admin-manifest": minor
"@starkeep/protocol-primitives": minor
---

An app's manifest can declare files that all users of the app keep together, with `files: "everyone"` under `infraRequirements.appSharedData`. The app must declare a shared table, target the cloud and set `protocolMinVersion` to 1.6.0 or later. `PROTOCOL_VERSION` is now 1.6.0.
