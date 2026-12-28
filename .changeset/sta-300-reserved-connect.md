---
"@starkeep/admin-manifest": minor
---

`validateManifest` refuses the app id `connect`. The deployment's consent and connections pages answer on `connect.<domain>`. An app that is already installed under the id keeps running on its address, and an install or an update of the app is refused.
