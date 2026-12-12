---
"@starkeep/app-client": minor
---

A member who loads a page of an app that the cloud operator took away from the member's account sees "This account cannot use <app> on this cloud." with a link to sign out. `createWebAppHandler` and `createLambdaEntry` answer the page load before any app code runs.

An app gets the page when it moves to this release. Until then the app shows its own page, and the cloud refuses every data request of that page.
