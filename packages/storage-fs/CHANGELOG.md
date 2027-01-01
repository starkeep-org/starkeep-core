# @starkeep/storage-fs

## 0.4.18

### Patch Changes

- badcb60: A refused upload no longer ends the process that sends the file. In Node before 24.22, the stream that `getStream` returned threw an error that nothing could catch, when `fetch` cancelled the stream right after a read. The stream now opens the file at its first read, so a file that vanishes before that read fails with `ENOENT`.

  The local data server also keeps running when the computer stops reporting the changes of a watched folder with an error. It looks at the folder again within minutes, and then listens again.

- b3b34be: Storing content never changes a file in a watched folder. `put` wrote through the link to a watched file, so an app that added the earlier content of an edited file replaced the edit, and an app that added a deleted file's content put the file back into the folder. The store now keeps the added content as a copy of its own. An error halfway leaves the earlier object whole.
- Updated dependencies [9f5f8c3]
- Updated dependencies [7ba2a46]
- Updated dependencies [948a89b]
- Updated dependencies [6255e02]
- Updated dependencies [8f85778]
- Updated dependencies [934cd4b]
  - @starkeep/storage-adapter@0.16.0

## 0.4.17

### Patch Changes

- Updated dependencies [5312365]
- Updated dependencies [a0b258e]
  - @starkeep/storage-adapter@0.15.0

## 0.4.16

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

## 0.4.15

### Patch Changes

- @starkeep/storage-adapter@0.13.1

## 0.4.14

### Patch Changes

- Updated dependencies [ebd4dd9]
- Updated dependencies [d584494]
- Updated dependencies [d8d06fe]
- Updated dependencies [84204f1]
  - @starkeep/storage-adapter@0.13.0

## 0.4.13

### Patch Changes

- Updated dependencies [527ce1f]
- Updated dependencies [e39dfd9]
- Updated dependencies [e389a41]
  - @starkeep/storage-adapter@0.12.0

## 0.4.12

### Patch Changes

- @starkeep/storage-adapter@0.11.2

## 0.4.11

### Patch Changes

- @starkeep/storage-adapter@0.11.1

## 0.4.10

### Patch Changes

- Updated dependencies [00a78b5]
  - @starkeep/storage-adapter@0.11.0

## 0.4.9

### Patch Changes

- Updated dependencies [7add5da]
  - @starkeep/storage-adapter@0.10.0

## 0.4.8

### Patch Changes

- Updated dependencies [1460d5c]
- Updated dependencies [5b57fa3]
  - @starkeep/storage-adapter@0.9.0

## 0.4.7

### Patch Changes

- @starkeep/storage-adapter@0.8.3

## 0.4.6

### Patch Changes

- @starkeep/storage-adapter@0.8.2

## 0.4.5

### Patch Changes

- @starkeep/storage-adapter@0.8.1

## 0.4.4

### Patch Changes

- Updated dependencies [317a926]
  - @starkeep/storage-adapter@0.8.0

## 0.4.3

### Patch Changes

- @starkeep/storage-adapter@0.7.1

## 0.4.2

### Patch Changes

- Updated dependencies [fcd80e9]
  - @starkeep/storage-adapter@0.7.0

## 0.4.1

### Patch Changes

- Updated dependencies [e362220]
  - @starkeep/storage-adapter@0.6.0

## 0.4.0

### Minor Changes

- Publish the engine changes made since the 0.4 package set (2026-08-02) and the 0.3 set (2026-07-29), which went unpublished: sync in bounded rounds with a delta scan, and the residency fixes; content-addressed shared records keyed on parent, filename and hash; metadata that syncs with its record; the shared query grammar; stand-ins and the reduced storage settings; record deletion, the deleted feed and blob reclamation; rows that travel ahead of their files; and per-user object keys, user-scoped cloud statements and device sign-in. Most of these change the wire format or the stored layout, so every node must run this set together.

### Patch Changes

- Updated dependencies
  - @starkeep/storage-adapter@0.5.0
