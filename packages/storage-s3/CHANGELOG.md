# @starkeep/storage-s3

## 0.6.0

### Minor Changes

- 6255e02: A signed link can bind more. `getSignedPutUrl` takes `contentLength`, the exact number of bytes that the link stores. `getSignedUrl` takes `responseContentType` and `responseContentDisposition`, the headers of the answer. Links without the new options stay as they were.

### Patch Changes

- Updated dependencies [9f5f8c3]
- Updated dependencies [7ba2a46]
- Updated dependencies [948a89b]
- Updated dependencies [6255e02]
- Updated dependencies [8f85778]
- Updated dependencies [934cd4b]
  - @starkeep/storage-adapter@0.16.0

## 0.5.16

### Patch Changes

- Updated dependencies [5312365]
- Updated dependencies [a0b258e]
  - @starkeep/storage-adapter@0.15.0

## 0.5.15

### Patch Changes

- Updated dependencies [35d5bc5]
- Updated dependencies [e0b2e65]
- Updated dependencies [4ff32a3]
- Updated dependencies [12da6be]
- Updated dependencies [30919ab]
- Updated dependencies [9091512]
- Updated dependencies [e1ee939]
- Updated dependencies [392d787]
- Updated dependencies [f7ef29a]
- Updated dependencies [974d6ca]
- Updated dependencies [17f0317]
- Updated dependencies [ed3d8e2]
- Updated dependencies [95fe1f0]
  - @starkeep/storage-adapter@0.14.0

## 0.5.14

### Patch Changes

- @starkeep/storage-adapter@0.13.1

## 0.5.13

### Patch Changes

- Updated dependencies [ebd4dd9]
- Updated dependencies [d584494]
- Updated dependencies [d8d06fe]
- Updated dependencies [84204f1]
  - @starkeep/storage-adapter@0.13.0

## 0.5.12

### Patch Changes

- Updated dependencies [527ce1f]
- Updated dependencies [e39dfd9]
- Updated dependencies [e389a41]
  - @starkeep/storage-adapter@0.12.0

## 0.5.11

### Patch Changes

- @starkeep/storage-adapter@0.11.2

## 0.5.10

### Patch Changes

- @starkeep/storage-adapter@0.11.1

## 0.5.9

### Patch Changes

- Updated dependencies [00a78b5]
  - @starkeep/storage-adapter@0.11.0

## 0.5.8

### Patch Changes

- Updated dependencies [7add5da]
  - @starkeep/storage-adapter@0.10.0

## 0.5.7

### Patch Changes

- Updated dependencies [1460d5c]
- Updated dependencies [5b57fa3]
  - @starkeep/storage-adapter@0.9.0

## 0.5.6

### Patch Changes

- @starkeep/storage-adapter@0.8.3

## 0.5.5

### Patch Changes

- @starkeep/storage-adapter@0.8.2

## 0.5.4

### Patch Changes

- @starkeep/storage-adapter@0.8.1

## 0.5.3

### Patch Changes

- Updated dependencies [317a926]
  - @starkeep/storage-adapter@0.8.0

## 0.5.2

### Patch Changes

- @starkeep/storage-adapter@0.7.1

## 0.5.1

### Patch Changes

- Updated dependencies [fcd80e9]
  - @starkeep/storage-adapter@0.7.0

## 0.5.0

### Minor Changes

- e362220: Resumable multipart upload for large files. A node that supplies `hashFileParts` and `uploadFileRange` to `HttpObjectStorageAdapter` sends files above 64 MiB as fixed 16 MiB parts, each pinned to its SHA-256, and resumes an interrupted upload from the parts it already sent. The whole-file SHA-256 stays the content hash and the key. "Free up space" proves a multipart object by rehashing the local copy into the same composite checksum S3 stores.

### Patch Changes

- Updated dependencies [e362220]
  - @starkeep/storage-adapter@0.6.0

## 0.4.0

### Minor Changes

- Publish the engine changes made since the 0.4 package set (2026-08-02) and the 0.3 set (2026-07-29), which went unpublished: sync in bounded rounds with a delta scan, and the residency fixes; content-addressed shared records keyed on parent, filename and hash; metadata that syncs with its record; the shared query grammar; stand-ins and the reduced storage settings; record deletion, the deleted feed and blob reclamation; rows that travel ahead of their files; and per-user object keys, user-scoped cloud statements and device sign-in. Most of these change the wire format or the stored layout, so every node must run this set together.

### Patch Changes

- Updated dependencies
  - @starkeep/storage-adapter@0.5.0
