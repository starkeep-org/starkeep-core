---
"@starkeep/app-client": patch
"@starkeep/admin-manifest": patch
---

`@starkeep/app-client`: the offline copy's worker calls its common-record routes `commonRecords` instead of `shared`. The browser node is internal, so the package's public API does not change. `@starkeep/admin-manifest`: comments say "the common plane".
