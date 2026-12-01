---
"@starkeep/protocol-primitives": minor
"@starkeep/storage-adapter": minor
---

`@starkeep/protocol-primitives` exports `utf8Encode`, `utf8Decode`, `base64Encode`, `base64Decode`, `base64UrlEncode`, `base64UrlDecode`, `bytesToHex` and `hexToBytes`. They use no host global, so they run in Node, under Hermes and in a browser, and they produce exactly what `Buffer` produces.

`@starkeep/storage-adapter` no longer calls `Buffer`, so a paged row query works in a browser. Page tokens keep their format, and a token minted by an earlier version still decodes. `collectStream` and `MockObjectStorageAdapter.get` now return a plain `Uint8Array` instead of a `Buffer`; decode text with `utf8Decode` or `TextDecoder` instead of calling `.toString()`.
