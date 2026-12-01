---
"@starkeep/app-client": minor
"@starkeep/protocol-primitives": minor
---

A browser's offline copy of a cloud app can register a signing key and sync through the exchange. `registerBrowserKey` forwards a browser's public key under the app's signature and the member's token, and the session routes serve it at `POST /api/session/browser-key`. `BROWSER_KEYS_ROUTE`, `BROWSER_KEY_ID_HEADER`, `SYNC_CHANNEL_HEADER` and `BROWSER_KEY_IDLE_LIFETIME_MS` name the route, the headers and the key's idle lifetime.
