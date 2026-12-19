---
"@starkeep/protocol-primitives": minor
---

`fileResponseSecurityHeaders(contentType)` returns the headers a file response carries: `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: sandbox` on every type but a single video or audio type. `fileUrlLifetime(requested)` clamps a file link's lifetime to between a minute and six hours, and gives an hour to a request that names none.
