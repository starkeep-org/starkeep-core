---
"@starkeep/storage-fs": patch
---

A refused upload no longer ends the process that sends the file. In Node before 24.22, the stream that `getStream` returned threw an error that nothing could catch, when `fetch` cancelled the stream right after a read. The stream now opens the file at its first read, so a file that vanishes before that read fails with `ENOENT`.

The local data server also keeps running when the computer stops reporting the changes of a watched folder with an error. It looks at the folder again within minutes, and then listens again.
