---
"@starkeep/protocol-primitives": minor
---

`RecordAvailability` gains an optional `unchecked: true` on `instant`. The cloud sets the mark when its check for a file failed, so a reader that needs proof can tell a confirmed file from an assumed one.
