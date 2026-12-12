---
"@starkeep/protocol-primitives": minor
---

`@starkeep/protocol-primitives` exports the cloud's answers about an account's apps: the code `APP_NOT_ALLOWED` with `appNotAllowedMessage`, and the code `ACCOUNT_APPS_UNAVAILABLE` with its message.

`CLOUD_TABLES` names the two tables that hold each account's apps, `platform.accounts` and `platform.app_entitlements`. Cloud migration `0004_account_apps` creates them.
