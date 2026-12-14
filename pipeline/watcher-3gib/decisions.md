# Watched file decisions

### watcher-3gib · step 3 · 2026-12-14 11:10

- Question: Which units define the new limit?
- Alternatives: Use 3,000,000,000 bytes or 3,221,225,472 bytes.
- Choice: Keep the watcher's binary units and accept exactly 3 GiB. The previous 100 MB limit used 100 × 1024 × 1024 bytes.
- Cost to reverse: Low. Change the constant and boundary tests.
- Tags: data

### watcher-3gib · step 3 · 2026-12-14 11:10

- Question: Should the computer adopt the phone's resumable uploads?
- Alternatives: Reuse the desktop stream or wire new file range and session support into desktop sync.
- Choice: Keep the verified desktop stream. The watcher rejected the file before upload, and the desktop uploader already schedules a large stream alone.
- Cost to reverse: Medium. Resumable uploads need desktop range handling and retry tests.
- Tags: data, sync

### watcher-3gib · step 4 · 2026-12-14 11:15

- Question: Where should the watcher reuse the digest?
- Alternatives: Extend the SDK's local file method or register the existing object through the SDK.
- Choice: Register the object through `putWithExistingBlob`. The watcher already computes the digest for deduplication. Both registration and repair now link the file or stream a verified copy. The watcher checks the size, modification time and inode after hashing to detect concurrent writes.
- Cost to reverse: Low. The change affects only the local server.
- Tags: data

### watcher-3gib · step 4 · 2026-12-14 11:19

- Question: How should desktop uploads avoid retaining a second copy of the file?
- Alternatives: Replace fetch with a Node HTTP writer or disable redirects for streamed desktop PUTs.
- Choice: Set `redirect: "error"` on streamed desktop PUTs. Node 24 otherwise clones the request for redirects. A 3 GiB local transfer with this option and a 64 KiB read queue peaked at 192,080 KiB RSS. The filesystem adapter already uses byte-based backpressure on Node 24.14.0.
- Cost to reverse: Low. A redirect will fail the upload, and the uploader can retry with a fresh signed URL.
- Tags: sync

### watcher-3gib · step 5 · 2026-12-14 11:22

- Question: How should a watch recover a file that changes during the startup hash?
- Alternatives: Retry immediately or wait until filesystem monitoring starts.
- Choice: Retry once on the watch queue after monitoring starts. An immediate retry leaves the final write unobserved if the copy continues.
- Cost to reverse: Low. The queue and tracking table keep their existing contracts.
- Tags: data

### watcher-3gib · step 7 · 2026-12-14 13:26

- Question: Does the ticketed branch need another review?
- Alternatives: Repeat the review or verify every tree against the original branch.
- Choice: Keep all three reviews. The coordinator compared `694a7db96b65ce80cb2ce62997aafa2250afda78` with `5039480a225a8d12cda954a49b73b7a881738d67` using `git range-diff origin/main 694a7db9 5039480a`. The first nine subjects gained the ticket prefix. No patch changed. The third review covers the tree at `863921c1`, now `7a62d1f8`.
- Cost to reverse: Low. Another review can use the preserved original branch.
- Tags: process
- Review exemption: 5039480a225a — Reviews: judgment over ritual, first bullet. Ticket prefixes changed commit messages alone. All ten trees match in order, including reviewed head 863921c1 at 7a62d1f8.

### watcher-3gib · step 7 · 2026-12-14 13:41

- Question: Do the updated scenario records need another review?
- Alternatives: Request a review of generated test records or check the records against the test logs.
- Choice: The coordinator checked the generated records against the runs at `5039480a`. The recorded tests passed and the watcher code stayed unchanged.
- Cost to reverse: Low. A reviewer can compare the records with the test logs.
- Tags: process
- Review exemption: dff25d13ca84 — Reviews: judgment over ritual, first bullet. The coordinator checked the post-rebase records. Only two passing commit references, matching test states, three run records and pipeline metadata changed. No logic changed.
