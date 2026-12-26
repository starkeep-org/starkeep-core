---
"@starkeep/sync-engine": minor
---

A label that this node cannot store holds back only the later changes of its own writer. Before, one such label ended every sync of the channel in both directions.

The new method `SyncEngine.unstoredChanges()` names the changes of the peer that this node failed to store in three tries at least a minute apart, with the cause and the error message. For each writer, it names the first change that fails, and says whether newer changes of the writer wait behind it. The list lives in memory only.
