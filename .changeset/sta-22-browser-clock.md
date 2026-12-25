---
"@starkeep/app-client": patch
---

A browser's offline copy no longer keeps changes from the cloud after a page reload. When the copy had stored a row with a time ahead of the browser's clock, such as a change from a computer whose clock runs ahead, the changes after the next page load carried earlier times than changes that the cloud already had, and never reached the cloud.
