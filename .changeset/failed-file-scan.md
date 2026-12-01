---
"@starkeep/sync-engine": patch
---

A round whose scan for owed files fails no longer forgets the files of the rows it received. They stay owed, and the next round downloads them.
