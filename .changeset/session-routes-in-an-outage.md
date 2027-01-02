---
"@starkeep/app-client": patch
---

The session routes no longer call a session ended while the sign-in service does not answer. The routes of `createSessionRoutes` then answer 503, and `POST /api/session/refresh` keeps the cookies. Until now, a short outage signed a person out, and the offline copy of the app read `signed-out`. The sign-out needs no answer of the sign-in service, as before, and it leaves the session of another person whom the browser's token names. With a waiting change, the sign-out now names the change during such an outage, so the person can give the change up. The offline copy also stays when the cloud cannot check a session that the app's server has just confirmed. Each request to the sign-in service now ends after four seconds, so a service that takes requests and never answers holds up no sign-out.
