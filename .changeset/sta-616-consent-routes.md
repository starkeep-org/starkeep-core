---
"@starkeep/protocol-primitives": minor
---

`CONSENT_ROUTES` lists every route of the consent and connections pages, and `findConsentRoute` finds the route of a request. They replace `parseConnectionRevokePath` and `parseJobActionPath`. The pages now keep their state in cookies with the `__Host-` prefix, so a person who is in the middle of an approval while the cloud updates starts the approval again.
