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
