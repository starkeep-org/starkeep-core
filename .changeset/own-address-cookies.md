---
"@starkeep/app-client": minor
---

On an app's own address, which the platform edge marks with `x-starkeep-host-mode: own`, the session routes, `mintIdToken`, `requireSession` and `createOriginGate` read and write `__Host-sk_session` and `__Host-sk_token` at `Path=/`. The browser refuses a `__Host-` cookie that another app's page sets for the parent domain, so a planted cookie cannot sign the member in as anyone else. Apps on the shared address keep `sk_session` and `sk_token` at `/apps/<appId>`.
