---
"@starkeep/app-client": minor
---

An app's server can keep shared entries in groups, such as projects, for people whom a user of the app picks. `createGroup`, `listGroups`, `setGroupMember`, `removeGroupMember` and `deleteGroup` manage groups. The functions for shared entries work in a group when the caller names it with `group`, and `listEntriesOfAllGroups` reads one table over all groups of the person. `SharedDataRefusal` has the new values `read-only`, `not-owner`, `no-group` and `group-exists`. A text that is no group's ID gets `no-group` without a request. An app's page can make the ID of a new group and check one: `@starkeep/app-client/browser` exports `newGroupId` and `isGroupId`, as the main entry does. Groups need the app in the cloud.
