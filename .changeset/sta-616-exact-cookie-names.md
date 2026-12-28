---
"@starkeep/app-client": patch
---

An app's server matches the names of its session cookies exactly: only the spaces and tabs around a name are ignored. On an app's own address, a session cookie that arrives twice counts as absent, and the person signs in again. On the cloud's main address nothing changes for a cookie that arrives twice. The new function `cookiePairs` in `@starkeep/app-client/session-cookies` lists a header's cookies by these rules.

The cloud and each app's server hold their own copy of the rule, so both need the update. An app developer raises `@starkeep/app-client` to this version. A cloud operator then runs `starkeep update --all`, which updates the cloud and each app.
