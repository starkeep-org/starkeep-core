---
"@starkeep/protocol-primitives": minor
---

Add the cloud's answers about which apps an account may use: the codes `APP_NOT_ALLOWED` (403) and `ACCOUNT_APPS_UNAVAILABLE` (503), `appNotAllowedMessage(appName)` and `ACCOUNT_APPS_UNAVAILABLE_MESSAGE`. `CLOUD_TABLES` names the two new tables, `accounts` and `appEntitlements`.
