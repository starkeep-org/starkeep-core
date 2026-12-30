---
"@starkeep/protocol-primitives": minor
"@starkeep/storage-sqlite": minor
"@starkeep/storage-aurora-dsql": patch
---

A computer builds the part of a sync that sends the waiting changes of an app's shared entries, and lays the cloud's answer over its copy in one transaction. A write that comes while a request is under way keeps waiting. A refused change goes into a list for its person. A refusal of the app removes the copy.
