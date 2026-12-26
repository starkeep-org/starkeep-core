---
"@starkeep/sync-engine": minor
---

A label that this node cannot store holds back only the later changes of its own writer. Before, one such label ended every sync of the channel in both directions.

The new method `SyncEngine.unstoredChanges()` names the changes of the peer that this node failed to store in three tries at least a minute apart, with the cause and the error message. For each writer, it names the first change that fails, and says whether newer changes of the writer wait behind it. The list lives in memory only.

A check judges also when the peer has tables that this node's app does not declare, once a change of such a table failed three times. The rows of these tables count in `missingLocally`, and no repair starts for them. Before, the check gave no answer.
