---
"@starkeep/sync-engine": patch
"@starkeep/storage-adapter": minor
"@starkeep/storage-sqlite": patch
"@starkeep/storage-aurora-dsql": patch
"@starkeep/common-data-api": minor
---

A deleted photo stays deleted when a device or an app that had not heard of the deletion writes to the photo's record later. Only a restore, or adding the photo again after the deletion, brings the photo back. Recording measurements, a photo's size, the archive threshold or the self-canonical mark no longer raises a record's `version`. A deletion now raises `version` by one, as a restore does.

`putSnapshot(record, { replaces })` requires `replaces`, and no longer writes over a row because the new row is later. It writes only while the stored row still has the given change time, or, for `null`, while no row is stored, and `changeLiveRecord` reads, changes and writes a live record that way. `markSelfCanonical` and `recordOriginalFidelity` answer `null` when the record was deleted meanwhile; `ORIGINAL_GONE` and `FIDELITY_RECORD_GONE` are the refusals for that case.
