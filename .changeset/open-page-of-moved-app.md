---
"@starkeep/app-client": patch
---

Land a signed-out member of a moved app on the page they opened. A page that the browser is leaving no longer reports `signed-out` or reloads for a move, because the app's redirect to its sign-in page replaced the page the member was opening. The status still arrives after ten seconds on a page that stays, as after a download. When the opened page itself goes to the sign-in page, the shell worker names the opened page to the moving page, so the sign-in and the move both end there.
