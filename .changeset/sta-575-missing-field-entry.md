---
"@starkeep/sync-engine": minor
---

`UnstoredChange.cause` is now `app-too-old` also for a change with a field that the installed app does not declare. Admin then says that the app on this computer is too old for the change and offers the update, as for a missing table. The cause stays `other` when the app declares the field and only the database lacks it.
