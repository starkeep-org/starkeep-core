---
"@starkeep/storage-adapter": minor
"@starkeep/storage-s3": minor
---

A signed link can bind more. `getSignedPutUrl` takes `contentLength`, the exact number of bytes that the link stores. `getSignedUrl` takes `responseContentType` and `responseContentDisposition`, the headers of the answer. Links without the new options stay as they were.
