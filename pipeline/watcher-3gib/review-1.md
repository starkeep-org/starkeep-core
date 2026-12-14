Reviewed head: 3e96713c141225d0f00efa5564b84fc52888aaa4

# Watcher review 1

## Problems found

1. A copy that finished during the initial scan could stay outside the library until another edit or restart. Commit `7432da75` fixes the startup race.

## Problem framing

The APK rejection and the measured upload memory use justify the change. I found no issue with the scope.

## Functional choices

The watcher retains the original binary units. The desktop still sends one PUT. No decision needs an owner answer.

## Design

T8 and T12 exposed a liveness defect in `watcher.ts` at `ingestFile`. The stability check rejected a changed file before `startWatch` installed the event listener. The listener missed the final write. The retry now restores the prior tracking state and repeats the size and deletion checks.

The server supplies the same library user to the watcher and SDK. The new path preserves the content hash, original dates and record identity. The desktop wrapper preserves the request headers, body and signal.

## Test coverage

On `3e96713c` with the regression test added, the startup copy yielded zero synced files out of one. The sandbox also reported EMFILE. A focused rerun with filesystem access reproduced the assertion. After the fix, `pnpm scenario-marks integration --filter @starkeep/local-data-server -- watcher-tracking.test.ts watcher.test.ts` passed all 42 cases. The test checks the final hash and byte count. The supervisor test checks request options. The memory measurement uses a separate local probe.

## Simplicity

The fix reuses the existing queue and bounded batches. I found no redundant abstraction.

## Scenarios and copy

BYTES-350 and BYTES-351 cover both sides of the limit. BYTES-017 remains separate under Q45. The other 100 MB checks concern Drive confirmation and a test fixture. The scenario checker found zero errors across 2,035 scenarios. No UI strings changed. The stability message goes only to the server log.

## Fixed

Commit `7432da75` retries changed paths once after the listener starts. An immediate retry before installing the listener would leave the same gap.

## Declined

I declined no findings.

## For the user

No decisions remain.
