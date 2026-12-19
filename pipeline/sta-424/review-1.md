Reviewed head: ae3e26f35d882655229bf986baade3ddbe35403b

# STA-424 review 1

Reviewer A reviewed `fix/sta-424-file-response-headers` against `origin/main` (35761848) with the `write-self-code-review` skill in autonomous mode, and ran the reachability pass of `docs/reachability-review-requirement.md`. The commits between the reviewed head and this file are the review's own fixes.

## Findings

1. The cloud lifetime test in `routes-db.test.ts` passed for a signed URL that carries no expiry, so it could not show that a file link expires six hours out. [fixed]
2. The tier-3 journey step asserted an edge cache hit, then checked the headers of a later fetch that it never confirmed as a hit, and it left the C3 probe (whether a CloudFront 304 carries `content-type`) to a manual step. [fixed]
3. CLOUD-SETUP-118 and CLOUD-SETUP-119 gained a test line each, while their marks kept the run before the change; the skill checker with the branch flags reported both as `diff-mark-kept`. [fixed]
4. The branch serves HTML and SVG as downloads in Drive (step 6 of `fast-track.md`) before the owner answered F181, while `fast-track.md` says step 6 waits for the answer, and no decision entry explains the departure. [design]
5. The skill checker with `--known-reds` reports three `it.fails` markers without a ticket ID, in files that the branch does not touch; `origin/main` at 35761848 shows the same three errors. [declined]
6. The review packet lists 37 added tests without a citing test line; most of them are cited, and the rest test domain rules that no scenario states. [declined]
7. Assumption C3 is a hypothesis about what a live service sends, and has no owner question. [declined]

## Fixed

### 1. The cloud lifetime test now bounds the expiry from below

`withinSixHours` in `packages/admin-installer/builtin-apps/cloud-data-server/__tests__/routes-db.test.ts` only checked that the URL's `Expires` lies before six hours from now. `Number(null)` is 0, so a URL without `Expires` passed. The helper now also checks that the expiry lies within a minute of six hours from now. Options: assert the exact expiry, which a slow test run could miss by a second; or bound it from both sides with a minute's margin. The bounds won, because they keep the test stable and still fail on a missing or short expiry. The file's 161 tests pass (commit 7e992f6b).

### 2. The journey checks the cached answer itself, and probes a 304

The step "Part B: common-data file responses carry nosniff, and a sandbox on every type but video" in `e2e-aws/src/journey.ts` now asserts that the fetch whose headers it checks answered from the edge cache. The step then sends a conditional request with the cached answer's `ETag`. It logs whether the answer carries `content-type` (assumption C3), accepts a 200 or a 304, checks the full rule on a 200, and checks the rule's headers on a 304 that carries a type. A 304 without a type passes unchanged, by design.

Options: change `pollForEdgeHit` to return the hit's response, which touches three other journey steps; assert the hit on the next fetch; or leave the C3 probe as a manual step of step 7. The second kept the change inside the step. The automated probe makes C3 repeatable on every tier-3 run, and it asserts only what the design requires under either answer. `tsc --noEmit`, ESLint and Prettier pass on `e2e-aws`; no tier-3 run covers the change yet (commit e4296675).

### 3. CLOUD-SETUP-118 and CLOUD-SETUP-119 carry a mark from their new tests

Section "Result marks" of `scenarios/README.md` resets a mark to `not run yet` when a test line changes. Both marks went to `not run yet`, and `pnpm scenario-marks unit --filter @starkeep/admin-installer --workers 2 -- __tests__/teardown-cloud-data-server-script.test.ts` wrote "passing since 2026-12-18 (unit, e4296675)" for both (29 passed, 0 failed). The skill checker with the branch flags now reports only the three errors of finding 5 (commit 62d01625).

## Declined

### 5. `it.fails` markers without a ticket ID

`apps/local-data-server/__tests__/integration/sync-over-wire.test.ts`, `e2e-aws/src/failure-record.unit.test.ts` and `scripts/vitest-marker-reporter.mjs` hold the markers. The branch changes none of the three files, and the project's checker copy (`pnpm check:scenarios`), which the merge gate runs, has no `--known-reds` option and reports 0 errors. Naming a ticket in each comment needs each defect's ticket, which this security fix does not hold. A ticket for the checker copy's upgrade and the three comments costs less than a guess here.

### 6. Tests without a citing test line

The packet's matcher misses test lines that name a `describe` block, such as `"fileUrlLifetime > clamps a lifetime of two days to six hours (SHARED-443)"`, so it lists cited tests among the uncited ones. The tests that no line cites check domain rules and edge cases beyond the scenarios, which section "Further tests" of `fast-track.md` names: the default and the floor of `fileUrlLifetime`, whole seconds, a missing type, a weaker origin policy, a ranged answer, a 304, the header names, and Drive's fallback to the record's declared media type. A scenario per rule would restate the rule's unit test.

### 7. C3 without an owner question

Section "Problems, evidence and numbering" of the `development-process` skill turns a hypothesis about what a live service sends into an owner question, so that no design rests on unverified data. The function's 304 rule holds under both answers: a 304 without a type passes, and a 304 with a type gets the rule. The tier-3 journey now records the real answer on a real distribution (finding 2). An owner question would ask the owner to choose between fixing now and capturing first, and the design already does both.

## For the user

### 4. Log the early step 6 and update the fast track

Commit 5fce66d6 applies F181's recommendation (option 1, downloads) before the owner answered. F181's Merge-safe scope allows work on the recommendation, so the behaviour may stay. `fast-track.md` still says otherwise in sections "Owner questions" ("Step 6 waits for the answer"), "Steps" (item 6) and "Test plan" (the DRIVE-036 row, "step 6 removes the marker after F181"). The implementer adds a decision entry that names the departure and its reason, and updates those three places. On a different answer, DRIVE-036 and commit 5fce66d6 change as step 6 of `fast-track.md` already describes.

## Question 1: problems and framing

No concerns. The four problems carry evidence: code reading with a local browser reproduction for problem 1, code reading for problems 2 and 4, and a failing test for problem 3. The fix treats the cause, the response type on a shared origin, at each surface that serves stored bytes.

## Question 2: functional solution and decisions

The change solves all four problems for links issued before and after the fix. Each decision entry stays a decision under section "Owner questions" of the `development-process` skill:

- The six-hour cap changes the app-facing `file-url` and `file-urls` routes. The investigation that the owner directed to implement recommended this cap, SHARED-088 already promised a time-limited URL, no document states an unbounded lifetime, and each answer states the clamped `expiresIn`.
- The viewer-response function is a second CloudFront Function, a kind the distribution already runs (`site-headers`). Its cost stays under the owner's cost bar by the entry's estimate.
- The Drive, helper-placement and test decisions change nothing a user can see beyond the requirements.

Finding 4 covers the one departure without an entry. The local `content-url` route and the local stand-in URLs also pass through `fileUrlLifetime` (the route directly, the stand-in URLs through `createFileToken`); requirement 4 names only the file-url routes, and the extra clamp only shortens links that already stayed at six hours.

## Question 3: design and reachability

The repository has no `<system constraints>` document. The project profile's design rules hold: Pulumi's destroy and `scripts/teardown-cloud-data-server.sh` both remove the new function. Rows T7 (trust boundary), T11 (a named resource), T4 (a published package's API), T16 (local and cloud) and P2 (one rule in three places) of `references/review-properties.md` applied.

- Every surface that serves stored bytes applies the rule. The cloud serves stored bytes only through the `common-data/*` behaviour; the gateway answers no file bytes, and `/sites/*` serves app-built sites under `site-headers`. The local data server serves them only through `GET /data/files/:token`, which every read token reaches, and the app-client's data proxy (`createDataProxyHandler`) copies the upstream headers, so a file fetched through an app's own local address keeps them. Drive serves them through `GET /api/records/:id/file`. starkeep-apps `origin/main` (c97f974) has no route that streams file bytes.
- The rule's three implementations agree. The local data server and Drive call `fileResponseSecurityHeaders`, and the cloud function interpolates the same constants and parses the type the same way; its unit test uses `fileResponseSecurityHeaders` as the oracle over the same type list.
- Cached copies get the headers, because the function runs at viewer-response on cache hits (assumption C1) and reads no request field. A browser copy fetched before the update keeps its old headers until the browser fetches the file again, a stated non-goal.
- The video and audio exemption takes only a single `video/<x>` or `audio/<x>` type, so a value with a comma, such as `video/mp4; codecs="a, b"`, gets the sandbox. A video uploaded under such a value would not play in a Chrome tab; Starkeep's own uploaders send plain types.
- No caller gets a read link over six hours from a file-url route. Every local read token passes through `createFileToken`, which clamps, and quantisation adds at most an hour. Two lifetimes stay outside the helper. The cloud's app-data routes presign S3 URLs on S3's own address, bounded by the role session (`clampPresignExpiresIn`). The local upload tokens (`createUploadToken`) take any lifetime, but they only accept bytes for one named key.
- The teardown deletes `<prefix>-common-data-headers` in the same loop as the other functions, after the distribution's deletion, and retries `FunctionInUse` six times at 20-second intervals before it records a failure. The dry run lists viewer-response functions, and two tests cover the deletion and the listing.

### Reachability

| Capability                                                                                         | Where it lives                                                                                              | Least-authenticated reachable caller                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Mints CloudFront signed URLs for `common-data/*` through `file-url`, `file-urls` and `content-url` | `api-handler.ts` (`signCommonDataCloudFrontUrl`, `fileUrlLifetime`)                                         | Any installed app, device, read delegation or OAuth client with read on the category. A new link works for at most six hours (was: until 2262 for `file-url` and `file-urls`), and anyone it reaches can use it. A link issued before the fix keeps its expiry                                                                                               |
| Mints `common-data/*` URLs for variants, candidates and `GET /files/<key>/presign`                 | `api-handler.ts` (`VARIANT_URL_TTL_SECONDS`, now `FILE_URL_MAX_LIFETIME_SECONDS`; a fixed 3600 for presign) | Any app with read on the category; six hours or one hour, unchanged                                                                                                                                                                                                                                                                                          |
| Serves `common-data/*` bytes under the uploader's stored type on the main address                  | CloudFront `common-data/*` behaviour, viewer-response function `common-data-headers`                        | Anyone who holds a link, and any signed-in member who opens it. After the fix every answer, cached or not, carries `nosniff`, and every type but a single video or audio type carries `sandbox`, so the file's script runs nowhere on the main address. A browser copy from before the update keeps its old headers until the browser fetches the file again |
| Mints public direct-link and public-share display URLs                                             | `api-handler.ts` (`signPublicFileCloudFrontUrl`, `signPublicShareCloudFrontUrl`)                            | The anonymous internet, for an hour per URL. The same edge rule applies to their bytes                                                                                                                                                                                                                                                                       |
| Presigns S3 URLs for an app's own files                                                            | `api-handler.ts` (`/app-data/file-urls`, `/app-data/files/<subKey>`)                                        | Any installed app, for its own files. The URL opens on S3's address, not the main address, and lives at most as long as the role session; unchanged                                                                                                                                                                                                          |
| Serves local file tokens under the stored type                                                     | `apps/local-data-server/server.ts` `GET /data/files/:token`                                                 | Any local app with read on the type, anyone it hands the link to on this computer, and any page of an app's own local address through the app's data proxy. A token works for at most seven hours and dies at the data server's restart. No script runs on `127.0.0.1:9820` or through the proxy                                                             |
| Mints local read tokens                                                                            | `apps/local-data-server/server.ts` (`createFileToken`)                                                      | Every route and the app-specific factory; the helper clamps each to six hours, whatever the caller passes                                                                                                                                                                                                                                                    |
| Mints local upload tokens                                                                          | `apps/local-data-server/server.ts` (`createUploadToken`, `POST /files/presign`)                             | Any local app with write on the type; any lifetime, unchanged; accepts bytes for one named key only                                                                                                                                                                                                                                                          |
| Serves any local record's bytes on Drive's address                                                 | `apps/drive/src/routes/record-file.ts`                                                                      | Any web page, through a cross-site navigation, that knows a record's id. The record decides the type; the link's `name` only names a download. No script runs on Drive's address, and a page or a drawing downloads                                                                                                                                          |
| Deletes the new function by name                                                                   | `scripts/teardown-cloud-data-server.sh`                                                                     | The cloud operator with the AWS account's credentials                                                                                                                                                                                                                                                                                                        |

No row's caller is weaker than in section "Reachability" of `fast-track.md`. The table adds the variant, app-data, read-token, upload-token and proxy rows, which the fast track's table left out.

## Question 4: test coverage

Findings 1 and 2 covered the weak assertions. The local tiers cover what they can: the rule's table, the cloud function's code run as CloudFront runs it, the association on `common-data/*`, the teardown, the local headers in integration and in headless Chromium, the lifetime clamp on every local file-url route, and Drive in unit and e2e tests. Only tier 3 shows the deployed runtime's limits, the edge cache and C3. The PDF test checks only that the tab does not save the PDF, as its coverage note states.

## Question 5: simplicity

No concerns. The change adds one helper module, one function module and one association, and replaces three inline clamps with the helper.

## Question 6: scenarios

`pnpm check:scenarios` reports 0 errors. The skill checker with `--questions --feature-questions pipeline --known-reds --diff origin/main` reported the two marks of finding 3, now fixed, and the three markers of finding 5. SHARED-440 to SHARED-443, DRIVE-440 and DRIVE-441 follow the standard: one actor's point of view, observable outcomes, and tests that check what each scenario states. DRIVE-036 keeps `# Intent: unclear Q26` under F181. No existing scenario or test asserts an unbounded lifetime, a link's `type` parameter or a script that runs.

## Strings

No added string reaches a member. The CloudFront function's comment and the teardown's dry-run line reach the cloud operator, and both read as complete, plain statements. The other strings are test names, assertion messages and function code.
