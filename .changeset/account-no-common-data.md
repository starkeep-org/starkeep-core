---
"@starkeep/protocol-primitives": minor
---

Add `NO_COMMON_DATA` and `NO_COMMON_DATA_MESSAGE`, the code and the text of the cloud's answer to an account that holds no common data: "This account has no common data on this cloud". The former answer said "no data library". The status stays 403, and the answer now carries the new code `NO_COMMON_DATA`. An app that the account may use still reaches its own rows, files, jobs and secrets.
