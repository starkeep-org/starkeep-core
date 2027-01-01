---
"@starkeep/app-client": patch
---

The session routes no longer call a session ended while the sign-in service does not answer. The routes of `createSessionRoutes` then answer 503, and `POST /api/session/refresh` keeps the cookies. Until now, a short outage signed a person out, and the offline copy of the app read `signed-out`. The sign-out needs no answer of the sign-in service, as before.
