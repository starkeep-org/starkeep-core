---
"@starkeep/admin-manifest": minor
---

`validateManifest` refuses an app id that cannot be the first label of an address: the id must hold only lowercase letters, digits and hyphens, run at most 63 characters, and start and end with a letter or digit. The ids `www`, `auth`, `api` and `apps` are reserved.
