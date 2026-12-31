---
"@starkeep/app-client": minor
---

`startSharedFile`, `keepSharedFile`, `sharedFileLinks` and `removeSharedFile` take the group of the caller, as the calls for entries do. Starkeep then checks what the person may do in the group. Two new reasons tell why a call was refused: `read-only` and `no-group`. The calls no longer throw for a caller with a group.
