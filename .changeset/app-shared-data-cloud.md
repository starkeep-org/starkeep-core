---
"@starkeep/admin-installer": minor
"@starkeep/common-data-api": minor
"@starkeep/storage-aurora-dsql": minor
---

The cloud keeps app shared data. A cloud install creates the tables of `infraRequirements.appSharedData`, and the dialog names each table and who may change its entries. All users of the app read and change the entries through the app's server, and the cloud data server checks the rule of the table at each change. An app that declares such tables learns the names of its users. An update to another table or another rule asks for approval again.
