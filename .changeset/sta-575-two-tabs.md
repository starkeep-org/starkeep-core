---
"@starkeep/app-client": minor
---

A new version of an app can use its new tables and fields in a browser while another tab still runs the older version. A tab now sends its declared tables with its greeting, and the tab that holds the offline copy adds what it lacks. Both versions have to contain this release. With an older release in the first tab, the second tab gets an error for a new field until the first tab closes or loads the page again.
