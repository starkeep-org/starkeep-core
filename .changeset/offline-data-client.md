---
"@starkeep/app-client": minor
---

`@starkeep/app-client/browser` exports `openOfflineData`, an app page's data client that answers the data proxy's row routes (`app-data/db/<table>`) from the signed-in member's offline copy and sends every other route to the data proxy. The copy lives in the origin-private file system through the SQLite WebAssembly build, in a worker that `@starkeep/app-client/browser/worker` provides, and syncs the app's rows and Drive's shared records with a browser key. `@sqlite.org/sqlite-wasm` is an optional peer dependency. The session probe (`GET /api/session`) now answers the member's id as `userId`.
