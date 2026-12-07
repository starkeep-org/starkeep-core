---
"@starkeep/admin-manifest": minor
"@starkeep/protocol-primitives": minor
---

A manifest may set `infraRequirements.offline: { replica: true }` to ask for an offline copy of each member's data in each browser the member uses the app in. `validateManifest` refuses the flag without a table in `appSpecificSyncable`, and without `protocolMinVersion` `1.2.0` or later. `PROTOCOL_VERSION` is now `1.2.0`.
