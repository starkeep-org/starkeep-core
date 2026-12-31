---
"@starkeep/admin-manifest": minor
"@starkeep/protocol-primitives": minor
---

An app's manifest can declare files that belong to groups, with `files: "groups"` under `infraRequirements.appSharedData`, or with `files: ["everyone", "groups"]` beside files of all users. The app must declare a table with `"in": "groups"`, target the cloud and set `protocolMinVersion` to 1.10.0 or later. `PROTOCOL_VERSION` is now 1.10.0.

The consent to a cloud install says who opens the files of a group, and an update that changes to whom the files belong asks again. The cloud's database gains one column with the usual update of the platform.
