---
"@starkeep/admin-manifest": minor
"@starkeep/protocol-primitives": minor
---

An app's manifest can name the page that the app's public links open, with `publicLinkPage` under `infraRequirements`. The cloud writes the link's title and picture into this page, so a chat app shows both. The app must declare `publicSharing`, list `/p/*` in the `publicPaths` of a handler and set `protocolMinVersion` to 1.8.0 or later. `PROTOCOL_VERSION` is now 1.8.0.
