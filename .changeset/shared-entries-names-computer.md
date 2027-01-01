---
"@starkeep/app-client": minor
"@starkeep/protocol-primitives": minor
"@starkeep/storage-sqlite": minor
---

`listPeople` answers on a signed-in computer too, also without a connection. The names come with a sync, at most every ten minutes, and sooner for the entry of somebody new. They leave the computer with the copy of the entries. Migration `0006_app_shared_people` adds the place for them. An older cloud sends no names, and the call then reports `cloudRequired` as before.
