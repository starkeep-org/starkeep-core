# STA-95 watermark step: decisions

### STA-95 · step 7 · 2026-12-08

- Question: Does commit 38533602, which moved the lost-file uploader change to branch `fix/sta-95-lost-file-uploader`, need a new review?
- Alternatives: No new review of 38533602; Reviewer A of 38533602.
- Choice: No new review of 38533602, because the commit restores the uploader files to origin/main's content and deletes a changeset. The branch's diff against main is now the reviewed harness change and scenario marks only.
- Cost to reverse: low, a reviewer can still review 38533602 before the merge.
- Tags: process
- Decided by: the coordinator.
