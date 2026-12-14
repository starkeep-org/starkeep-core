# Watched files through 3 GiB

## Problem

1. A member added a 168,127,603-byte APK to a watched folder. The computer logged “Skipping large file (160MB)” twice on December 14 and never tracked the file. The watcher in core at `aa21fb60` rejects every file above 100 MiB before sync starts.
2. The desktop retained 3,193,640,772 bytes of array buffers during a 3 GiB upload to a slow local receiver at core commit `12a4adfe`.

## Intended behaviour

1. The computer accepts otherwise eligible files through 3 GiB (3,221,225,472 bytes) on startup and on later file events. The member can sync the original bytes. The watcher skips larger files before reading their contents. Other filters and upload limits stay unchanged.
2. The desktop must send the complete signed upload without keeping a second copy of the stream in memory.

## Evidence and scope

- The watcher streams a hash. The SDK then calls `readFile` and hashes the same bytes twice in `packages/sdk/src/sdk.ts`. The filesystem adapter can link a watched file directly. Raising the constant alone would still require a full file in memory.
- The phone supplies range uploads and part hashing in `photos-mobile/src/platform.ts` at apps commit `e1fc249`. Core's `apps/local-data-server/sync-supervisor.ts` omits those options. The desktop sends a verified stream through `uploadPresigned` in `packages/sync-engine/src/transports/http-object-storage.ts`. In `packages/sync-engine/src/uploader.ts`, `startTransfers` enforces the byte budget only while another transfer runs. A larger file can run alone.
- Keep the existing desktop transfer protocol. Resuming partial uploads and handling the 6 GB video in BYTES-017 remain separate questions. This change makes no claim about the status of STA-192.

## Implementation and tests

1. Reproduce the rejection in the local data server integration suite. In `watcher.test.ts`, move the rejected sparse file to 3 GiB plus one byte. Exercise an exact 3 GiB sparse file and verify the recorded size and content hash. Test an APK above the old limit through a subsequent file event. Cover BYTES-350 and BYTES-351.
2. Change the watcher limit and keep the strict greater-than check. Use the streaming digest, the byte count and the filesystem link to persist the record without a whole-file buffer. Preserve the SDK's user-scoped key, metadata, timestamps, identity and change notification. Keep the repair path bounded for adapters without links. Preserve deletion guards and reject inconsistent bytes if the source changes.
3. Verify upload through a streaming test sink or a separate local probe. Check the received length and digest without retaining a 3 GiB body in the fake cloud. Run watcher, tracking and sync integration tests plus the affected package checks. If a transport check fails, isolate the failing layer before widening scope. Update the stale limit comment in `sync-over-wire.test.ts` and retain the separate 6 GB test.

## Desktop upload follow-up

The local probe used a sparse 3 GiB file with nonzero bytes at the start, around 2 GiB and at the end. A separate loopback receiver verified the length, checksum header and SHA-256 digest. The receiver delayed each MiB by 4 ms. Node 24 clones the request body for redirect handling. Disabling redirects on streamed desktop PUTs keeps the existing verification, headers and cancellation path. Test the request options and repeat the probe against the desktop transport. Leave other requests and the phone transport unchanged.
