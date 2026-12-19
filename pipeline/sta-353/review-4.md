Reviewed head: 4d33f5141edd94668166fdcf684f0702f48af517

# STA-353 review 4 (Reviewer D, rev-d-353)

Reviewer D reviewed commit 3a8451d1 alone, the implementer's fix for design finding 3 of `review-3.md`, and followed it into the cloud's throttle and the supervisor's drain. Commit 4d33f514 holds only the unit run's marks. The review used the `write-self-code-review` skill in autonomous mode with the pipeline checks.

## Problems found

1. No test showed that a notice arriving while a held drain runs keeps that drain's trailing drain. A scheduler that recorded only the notices outside a drain passed all nine tests, and would leave that notice's held-back files for the next catch-up exchange, up to 15 minutes later.
2. The scheduler's comments claimed that no file goes unfetched, and that the cloud holds back the notices of files that land less than five seconds after a notice. The cloud's throttle reads the time an S3 event reaches it, and the cloud drops a throttled event (A171), so both claims overstated the guarantee. The decision entry repeated the second claim.

## Checks

- Scenario checker: `pnpm check:scenarios` reads "2066 scenarios in 16 files; 0 errors" after this review's commits.
- Decision log. The updated entry "A burst of bytes notices drains 10, 20 and then 30 seconds apart" sets when the computer drains, not which records it stores or shows: every file still reaches the computer. The entry meets no condition of section "Owner questions" of the `development-process` skill, and stays within A171's answer.
- Drain counts. A throwaway fake-timer probe ran the test's workload (600 seconds of notices, 120 quiet seconds, 200-ms drains) on 3a8451d1 and on the previous scheduler of 3558da43. Observed: 23, 23, 23, 26 and 30 drains at notice paces of 5, 10, 20, 31 and 40 seconds on 3a8451d1, and 23, 24, 33, 29 and 30 on 3558da43. The counts match the decision entry.
- The new test against the previous scheduler. With the scheduler of 3558da43 and the test file of 3a8451d1, `npx vitest run --project unit --maxWorkers=2 __tests__/bytes-drain-scheduler.test.ts` failed one test: "starts no drain that can fetch nothing new" at the 10-second pace, drain at 614,400 ms. On 3a8451d1 all nine tests passed.
- User-visible strings: the commit adds none.
- Invariants: the repository has no `<system constraints>` document.

## Brief points

- The 5-second skip threshold, by code reading. `BytesNoticeThrottle.admit` holds an event when the instance's `nowMs()` lies less than 5,000 ms after its last admitted notice, and the S3 handler calls it while it processes the event, after the object landed. A held-back file therefore landed before the window's end, measured on the instance's clock. The computer receives the admitted notice no earlier than the cloud sent it, and records the receipt in `lastNoticeMs` on its own clock. A drain that skips its trailing drain started more than 5,000 ms after that receipt on the same clock, so it started after every held-back file landed. Delivery delay only widens the margin. Clock offset between the cloud and the computer cancels, because each side compares two readings of its own clock. Several Lambda instances each send their own notices, and `lastNoticeMs` holds the latest receipt, so the rule holds per instance. An event that Lambda's queue delays (up to 60 seconds) lands earlier than it reaches the throttle, which keeps the order. Only a forward step of the computer's wall clock by more than the margin, during a held wait, could skip a needed trailing drain; a sleep does not, because the wall clock then measures real elapsed time.
- The kept trailing drain. Its timer starts at the drain's end and waits 7 seconds, so it starts more than 5 seconds after every notice that arrived before that end. A notice after the end replaces the trailing timer with a held drain, which runs the same check. A held timer that fires during a running drain folds into it, and `EngineRunner`'s rerun starts a pass after the fold, so the fetch reads the cloud after the drain's recorded start.
- A dropped notice or event. A file whose S3 event Lambda drops (A171's event age) or whose notice IoT drops sends no notice, so nothing schedules a drain for it. Before 3a8451d1, a trailing drain after a held drain could fetch such a file by chance; now it waits for the next notice's drain or the next catch-up exchange. The design never promised that coverage, and SYNC-405 states the catch-up for a lost notice. Problem 2 corrects the comments that claimed more.
- The new test against SYNC-423. The final-drain assertions state SYNC-423's second Then step: the final drain starts after the last notice's throttle window and at most 37.2 seconds after the last notice. The "nothing new" assertion states the scenario's note, that the computer fetches about as often as one without notices; it is not a Then step. The test does not assert SYNC-423's first Then step at all paces; the tests "holds the drains of a burst" and "damps an import whose files land ten seconds apart" assert it at 5 and 10 seconds. The probe saw a 32.8-second gap at the 40-second pace on both schedulers, between a trailing drain and the next notice's drain, with no file landing in it.

## Question 1: problems and framing

No concerns. The commit answers design finding 3 of `review-3.md`.

## Question 2: functional solution

No concerns. The 5-second window skips more useless trailing drains than review 3's 7-second proposal, and the decision entry records both options.

## Question 3: design and correctness

- Finding 2 (defect, fixed). See section "Fixed". The logic holds by the trace in section "Brief points".

## Question 4: test coverage

- Finding 1 (defect, fixed). In `bytes-drain-scheduler.test.ts`, no test covered a notice that arrives during a held drain that started more than 5 seconds after its last notice. Mutating `onBytesNotice` to record `lastNoticeMs` only outside a drain left all nine tests passing. The new test "drains once more after a held drain during which a notice arrived" fails on that mutant and passes on the head.

## Question 5: simplicity

No concerns. The commit adds one field and one comparison.

## Question 6: scenarios

No checker error. SYNC-423 cites the new tests of 3a8451d1 and of this review.

## Findings

1. A scheduler that dropped a notice arriving during a held drain from its skip rule passed every test, and would have left that notice's held-back files for the next catch-up exchange. [fixed]
2. The scheduler's comments and the decision entry claimed that no file goes unfetched and that the throttle keys on a file's landing time, which overstated the guarantee for dropped events and notices. [fixed]

## Fixed

- Finding 1, 6eb13cb0. Options: a fake-timer test of a notice during a held drain; or an integration test with the fake broker. The unit test won: the rule lives in the scheduler alone, and the unit test shows the mutant fail in milliseconds. SYNC-423 cites it.
- Finding 2, 7e4fea5d. Options: correct the comments and the entry; or keep a trailing drain after every held drain to cover dropped events by chance. The correction won: the extra drains bring back review 3's excess, and SYNC-405's catch-up already heals a lost notice.

## Declined

None.

## For the user

None.
