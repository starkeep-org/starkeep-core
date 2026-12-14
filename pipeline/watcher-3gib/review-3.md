Reviewed head: 863921c1d6ba1d1c46e292c34ef6c7162ac921f3

# Watcher review 3

## Problems reviewed

1. The desktop skipped eligible files above 100 MiB.
2. A streamed PUT could retain a second copy of the upload.
3. A copy could finish before startup monitoring began.

## Problem framing

The second review covers all three problems. The reviewed commit changes only the second review and the feature state.

## Functional choices

The second review accurately describes the inclusive 3 GiB limit and desktop upload policy. The decisions leave no open owner question.

## Design

The review identifies the correct parent commit. The watcher restores tracking state and retries the changed paths once after monitoring starts. The desktop fetch wrapper rejects redirects on streamed PUTs. I found no discrepancy with the intended behaviour.

## Test coverage

The cited tests check file sizes, the startup digest and the streamed request options. The loopback probe covers memory use without exercising cloud signing.

## Simplicity

The second review adds no runtime logic or unnecessary abstraction.

## Scenarios and copy

BYTES-350 and BYTES-351 cover the local boundary. BYTES-017 keeps the separate 6 GB question. Both scenario checkers passed all 2,035 scenarios. The reviewed commit changes no user interface strings.

## Fixed

No findings required fixes.

## Declined

I declined no findings.

## For the user

No findings remain open.
