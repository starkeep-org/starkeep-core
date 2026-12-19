Reviewed head: 1505dd9663ed4914425b90356756074fce1304f6

# STA-424 review 2

Reviewer B reviewed `fix/sta-424-file-response-headers` against `origin/main` (35761848) with the `write-self-code-review` skill in autonomous mode, the pipeline checks of step 5, and the review packet of `review-packet.mjs`. The commits between the reviewed head and this file are the review's own fixes.

The same agent resolved design finding 4 of `review-1.md` in commit 1505dd96 just before this review, and read `review-1.md` before the code. This review is therefore not independent of review 1 on finding 4 and on the reachability table. The code, the tests and the scenarios got a fresh read.

## Findings

1. The CLOUD-SETUP-118 test's name says that the dry run names the common data headers function, but the dry run names only the kinds of functions it removes, and the test checks that phrase; a reader of the scenario's test line believes the operator sees the function by name. [fixed]
2. The app authoring guide calls `GET /data/records/:id/file-url` a presigned download URL and names no lifetime, so an app author who asks for more than six hours learns of the bound only from the answer. [fixed]

## Fixed

### 1. The dry-run teardown test carries the name of what it checks

`packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts` › "names the common data headers function among the functions on --dry-run, and deletes nothing (CLOUD-SETUP-118)" asserts that the output contains "viewer-request and viewer-response functions". The dry-run line in `scripts/teardown-cloud-data-server.sh` names no function, so the test cannot show what its name claims. Options: make the dry run list each function by name, which changes an operator-facing listing that names no other function either; or rename the test after what it asserts. The rename won, because CLOUD-SETUP-118 asks for the kinds of resources, and CLOUD-SETUP-119's test already checks the deletion by name. The test is now "lists viewer-response functions among the resources on --dry-run, and deletes nothing (CLOUD-SETUP-118)". The scenario's mark went to `not run yet`, and `pnpm scenario-marks unit --filter @starkeep/admin-installer --workers 2 -- __tests__/teardown-cloud-data-server-script.test.ts` wrote "passing since 2026-12-18 (unit, 1505dd96)" (29 passed, 0 failed) (commit b2230299).

### 2. The app authoring guide states the lifetime bound

Section "5. Write a data client" of `docs/authoring-an-app.md` now says that a file-url answer works for anyone who holds it, for an hour by default and six hours at most, that the answer's `expiresIn` states the lifetime, and that a file opened from the URL runs no script. Options: document the bound in the guide; or leave it to the answer's `expiresIn`. The guide won, because the change narrows an app-facing route, and app authors read the guide. The guide says nothing about the app-data routes, because the cloud's `/app-data` routes presign S3 URLs bounded by the role session, not by `fileUrlLifetime` (commit 0ce6c38c).

## Declined

None.

## For the user

None.

## Earlier findings

Each finding of `review-1.md` holds:

- Finding 1: `withinSixHours` in `routes-db.test.ts` bounds the expiry from both sides (commit 7e992f6b).
- Finding 2: the journey step in `e2e-aws/src/journey.ts` asserts the hit on the fetch it checks and probes a conditional request (commit e4296675). No tier-3 run covers it yet.
- Finding 3: CLOUD-SETUP-118 and CLOUD-SETUP-119 carry marks from their new tests (commit 62d01625).
- Finding 4: decision "Drive downloads before F181's answer" in `decisions.md` explains the early step 6, and `fast-track.md` now states step 6 as done on F181's recommendation in sections "Requirements" (item 11), "Owner questions", "Design", "Test plan" and "Steps" (commit 1505dd96).
- Findings 5, 6 and 7: the declines hold. The skill checker with the branch flags still reports only the three `it.fails` markers in files the branch does not touch, and `pnpm check:scenarios` reports 0 errors.

## Question 1: problems and framing

No concerns. The four problems in `fast-track.md` carry their evidence and treat the cause, the response type on an address that also runs the member's apps.

## Question 2: functional solution and decisions

No concerns beyond finding 2. The six-hour cap follows the investigation's recommendation, which the owner directed to implement; the findings document names the cap and the matching scenario. The new decision entry on the early step 6 stays within F181's Merge-safe scope. No decision entry meets a condition of section "Owner questions" of the `development-process` skill.

## Question 3: design and reachability

The repository has no `<system constraints>` document. Rows T7, T11, T4, T16, T15, T14 and P2 of `references/review-properties.md` applied; review 1's reachability table still describes the branch, and this review adds no capability. Checks that found no defect:

- The cloud function's regular expression survives its interpolation: the unit test evaluates the code string as CloudFront would and uses `fileResponseSecurityHeaders` as its oracle over the same types.
- A signed URL's `response-content-type` parameter, which only public direct links carry, cannot steer a page past the rule: every type but a single video or audio type gets the sandbox, and a page served as video under `nosniff` runs no script (assumption C5).
- Every local route that mints a read token passes through `createFileToken`, which clamps; the stand-in URLs and the app-specific factory pass the six-hour constant or the route's clamped value.
- The local data server's `forwardToCloud` copies the cloud's `content-type` onto JSON answers only, and `GET /data/files/:token` stays the one local route that streams stored bytes.
- Drive's error answers are plain text, and `GET /data/records/:id` fails the route with a 502 as `file-url` already did.
- T15: Drive makes one more local request per opened file, logged in decision "Drive reads the record's type". The cloud function runs on every file answer, priced in decision "A viewer-response function, not a headers policy".
- T14: the local token's quantised expiry adds at most an hour, which SHARED-443's note states.

## Question 4: test coverage

No concerns beyond finding 1. Commits 7e992f6b and e4296675 strengthened the two weak assertions that review 1 found. The local integration tests read the expiry out of the signed token and the answer's `expiresIn`, and the token format always carries the expiry, so a missing expiry cannot pass.

## Question 5: simplicity

No concerns.

## Question 6: scenarios

`pnpm check:scenarios` reports 0 errors. The skill checker with `--questions --feature-questions pipeline --known-reds --diff origin/main` reports the three markers of review 1's finding 5 and nothing else. SHARED-440 to SHARED-443, DRIVE-440, DRIVE-441 and DRIVE-036 state observable outcomes from one actor's point of view, and their tests check what each states. DRIVE-036 keeps `# Intent: unclear Q26` under F181.

## Strings

The added guide text reaches app authors and follows the prose rules. The renamed test is a test name. No string reaches a member.
