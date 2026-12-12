---
"@starkeep/protocol-primitives": minor
"@starkeep/sync-engine": minor
---

`SYNC_PROTOCOL_VERSION` is 2: the keys of common data start with `common-data/`, and the digest scope `COMMON_DATA_DIGEST_SCOPE` is `"common-data"`. A device and a cloud on different versions exchange nothing until both run the same version.

`isSyncClientRequest(method, subPath, versionHeader)` says which requests the cloud's version check covers. An app's own `POST /files/presign` needs no `Starkeep-Sync-Version` header.
