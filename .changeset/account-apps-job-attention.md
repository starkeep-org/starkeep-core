---
"@starkeep/app-client": minor
---

A job's `attention` can be `no-app-access`: the job stopped because a cloud operator took the app away from the user's account. An app that lists every value of `JobAttention` must handle the new one. The cloud answers an app's data request for such an account with 403 and the code `APP_NOT_ALLOWED`.
