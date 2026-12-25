---
"@starkeep/admin-manifest": minor
"@starkeep/protocol-primitives": minor
---

An app's manifest can declare tables that all users of the app read and change together, with the new entry `infraRequirements.appSharedData`. Each table names its rule in `changeBy`: "author" lets only the member who added an entry change it, and "everyone" lets every user of the app change it. The app must target the cloud and set `protocolMinVersion` to 1.4.0 or later. `PROTOCOL_VERSION` is now 1.4.0. A table name that starts with `_starkeep_` is refused, because these names belong to the platform.
