---
"@starkeep/app-client": minor
---

An offline-ready app's pages now load with no network. `@starkeep/app-client/web` exports `writeShellWorker`, a build step that writes `shell-worker.js` into the app's assets directory: a service worker that keeps the app's shell, its `_immutable/` and `_static/` files and its other static files (25 MB at most), answers the app's client routes with the kept shell, and leaves data calls, the session routes and the sign-in page to the network. The app declares `/shell-worker.js` in its handler's `publicPaths` and `staticAssetPaths`. `@starkeep/app-client/browser` exports `registerShellWorker({ basePath })`, which registers the worker only in a browser that offers offline storage. A new build reaches the member on the second online visit.
