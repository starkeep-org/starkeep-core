---
"@starkeep/common-data-api": patch
---

Deleting or restoring a file of a type no app recognizes (`other/other`) now succeeds. The request used to answer an error after the file had already moved to the Trash or back, because the cascade wrote a metadata table that this type does not have.
