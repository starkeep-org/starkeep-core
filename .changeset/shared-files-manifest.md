---
"@starkeep/admin-manifest": minor
"@starkeep/protocol-primitives": minor
---

An app's manifest can declare files that all users of the app keep together, with `files: "everyone"` under `infraRequirements.appSharedData`. The app must declare a shared table, target the cloud and set `protocolMinVersion` to 1.6.0 or later. `PROTOCOL_VERSION` is now 1.6.0.

The consent to a cloud install says when all users of an app keep files together, and an update that adds such files asks again. The confirmation of "Delete App Data" counts these files apart from the members' own ones. An install tool from before this version deletes the files too, and its confirmation leaves them out.
