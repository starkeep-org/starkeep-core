Reviewed head: 3c302556cc471092219af30e562c50cd53633ca1

# Watcher review 2

## Problems reviewed

1. The desktop skipped a 160 MiB APK before upload.
2. The desktop retained a second copy of a large upload in memory.
3. A copy could finish during the first scan before filesystem monitoring began.

## Problem framing

The local rejection and transfer measurements support both changes. I found no additional defect.

## Functional choices

The watcher accepts exactly 3 GiB and preserves the existing binary units. The desktop still uses one PUT. The decision log contains no unresolved owner choice.

## Design

The watcher uses the same library user and object key format as the SDK. The streaming hash supplies both the record identity and the object key. The desktop wrapper changes only the redirect policy for streamed PUTs.

I verified the fix in `7432da75` for the first review's startup race. The watcher restores the prior state, starts monitoring and queues one retry. The retry repeats the size and deletion guards. Later events wait for the queued batch.

## Test coverage

The watcher tests check the exact limit, the rejected file on disk and an APK added later. The startup test finishes a write between the initial stat and hash and checks the final digest and size. The supervisor test checks headers, body and abort signal. The separate transfer probe covers memory use.

## Simplicity

The watcher reuses the existing scan queue and SDK registration path. I found no unnecessary layer.

## Scenarios and copy

BYTES-350 and BYTES-351 cover the boundary and local Drive records. BYTES-017 retains Q45 for the separate 6 GB case. At `3c302556`, `pnpm check:scenarios:strict` checked 2,035 scenarios with zero errors. The branch changes no user interface strings.

## Fixed

I made no further fixes.

## Declined

I declined no findings.

## For the user

No questions remain.
