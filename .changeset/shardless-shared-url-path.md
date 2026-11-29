---
"@starkeep/protocol-primitives": minor
---

`shardlessUrlPathFromDataRecordObjectKey` returns the URL path that names a shared file without its two-character shard, `shared/<userId>/<category>/<hash>`, or null for a key that is not content-addressed. The cloud signs shared file URLs with this path, so ad blockers that block a segment such as `/ad/` no longer block one file in 256.
