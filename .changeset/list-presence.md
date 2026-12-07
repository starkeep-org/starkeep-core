---
"@starkeep/shared-space-api": minor
---

`GET /data/records` accepts `include=presence`. The cloud data server then checks which files of the page have reached storage, without signing any URL: an original the cloud does not hold yet reads `availability: { state: "awaiting-upload" }`, and such a size in the stand-in summary carries `awaiting_upload: true`, as on an `include=stand-in-urls` read. A file at or below Drive's bytes watermark needs no check, so a settled library lists as fast as before. A computer's data server accepts the include and ignores it, because its availability already comes from its own disk. `RecordQueryPlan` gains `includePresence`. A cloud deployment honors the include after the next cloud update; an older data server refuses it with a 400.
