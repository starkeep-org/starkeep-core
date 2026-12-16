Reviewed head: d1d073c5b60d46354409852994bba3bcf5b51214

# STA-409 review 4 (Reviewer D, rev-d-409)

- Branch: `fix/sta-409-own-address-cost`, PR #296 (draft).
- Scope: commit 6157a882, which replaces the wait on the distribution's `Deployed` status with a poll of the nearest edge for the map's version. Other code was read only where the commit depends on it: the edge prelude and router in `edge-functions.ts`, `retiredAddressSource`, the callers of `publishOwnAddresses` and `waitUntilEdgeServes`, the writers of `cloudfrontDomain`, `CLOUD_APP_ID_RE`, and the distribution's cache behaviors.
- Mode: `write-self-code-review`, autonomous. The repository has no `skill-profiles/write-self-code-review.md`, and core keeps no system constraints document.
- Order: the code first, then `requirements.md`, `plan.md`, `decisions.md` and `owner-questions.md`, then `review-3.md`.

## Findings

1. A request to the edge carried no deadline, so one stalled connection held the wait for up to Node's 5-minute header timeout per round, and the documented 2-minute bound did not hold for the cloud operator. [fixed]
2. The install-infra boundary paragraph of `docs/data-roles-and-permissions.md` kept the sentence "so the secret stays within the cloud operator's reach" after the commit removed the distribution read that exposed the secret, so the sentence named nothing. [fixed]
3. The module comment of `edge-functions.ts` still listed the address route's answer as `{ address, drainUntil }` and named neither version path, so a reader of the edge rules could not learn why `_starkeep` is safe or what the installer polls. [fixed]
4. `docs/upgrading-to-own-addresses.md` still told the cloud operator that a move "can take a few minutes", the retired wait's figure, while the command now finishes within 2 minutes or fails. [fixed]
5. Plan assumption 9 said other edge locations serve a new map "a few seconds later", but the tier-3 evidence measured one location only, so the statement lacked its "hypothesis" label. [fixed]
6. The wait's timeout message had three sentences, and its last one asked the cloud operator to rerun the command only to check, which for an install repeats the install. Section "UI copy rules" allows one short sentence for an error. [fixed]
7. The scenario checker failed on the branch: CLOUD-SETUP-380 still read `# Intent: unclear F140` after the owner answered F140 with option 1. The error predates 6157a882. [fixed]
8. Requirement 5 promises that an address change reaches members within one minute of the command's success, but the wait proves the change only at the edge location nearest the cloud operator. A member served by another location may still see the old map after the command succeeds, for an unmeasured time. [design]
9. The guard for a config without `cloudfrontDomain` runs after the publish, in `publishOwnAddresses` and in the orchestrator's step, and its two copies name different remedies. [declined]

## Pipeline checks

- Packet gaps. `review-packet.mjs` covers the whole branch. Its tests-without-scenario list holds the commit's new tests; each one tests requirement 5's wait, which `requirements.md` maps to APP-LIFE-292, APP-LIFE-294 and APP-LIFE-295 at tier 3 and which no unit scenario states, so no new scenario is needed. The scenario checker reported finding 7, and now passes (`pnpm check:scenarios`: 2042 scenarios, 0 errors).
- Removed or narrowed behaviour. The commit removes `waitUntilDeployed`, `DeployWait`, `deployWait` and every `GetDistribution` grant. `grep` over `packages/`, `scripts/`, `docs/` and `scenarios/` finds no use left, apart from the boundary test that asserts the grant's absence.
- Further tests. The commit's tests cover the poll interval, the immediate return, a failed request, a concurrent writer's newer map, the timeout with 60 sleeps, the version on both paths and on both hosts, and a version change for each kind of map change. The fake edge runs the generated function code, so the installer's hash and the edge's `mapV` meet in the tests. Finding 1 adds the stalled request.
- Decision log. The new step 4 entry explains the deviation from contingency 1, which planned a fixed delay before the local edge check. The entry meets no condition of section "Owner questions": the wait's bound decides neither which records the system keeps nor their values, the version names no app, and the approved contingency already named the local edge as the signal. Finding 8 asks whether requirement 5's wording follows.
- Evidence and service claims. Assumption 9 cites the tier-3 evidence for the `Deployed` status and the nearest edge's delay. Finding 5 labels the other locations' delay. Whether a viewer-request function's generated response bypasses the cache follows from the existing comment on `appAssetHostFunctionCode` ("CloudFront runs a viewer-request function before the cache"), and the evidence's address-route reads saw each new map within seconds.
- Cost. Each poll round makes 2 free `GetFunction` reads of the LIVE stage and 2 HTTPS requests, each one CloudFront Function invocation. The loop runs at most 61 rounds (waited 0 s to 120 s), so a write makes at most 122 edge requests and 122 `GetFunction` reads, as the price table states. A tier-3 run of about 15 writes makes about 30 to 120 edge requests as measured, and at most 1,830 if every write timed out. Both stay far inside the always-free 10,000,000 requests and 2,000,000 invocations a month. Finding 1's deadline adds no request.
- IAM. `buildTempEdgeAddressPolicy`, `edgeAddressStatements` and `installInfraBoundaryStatements` drop `cloudfront:GetDistribution`. Nothing in the installer calls `GetDistribution`; only Pulumi's refresh reads the distribution, under the cloud data server's own role. `docs/data-roles-and-permissions.md` agrees after finding 2. The change narrows install-infra: it can no longer read the origin's secret header.
- Size. The room check measures the generated code (`addressRoomFits` in `edge-address-map.ts`), so the added `mapV` and the asset function's line count against the 10 KB. The 9 KB router test and the 23-app room test pass on d1d073c5 (unit run below).
- Strings. The timeout message and the two `cloudfrontDomain` refusals reach the cloud operator in the CLI and in Admin's run output. Finding 6 cuts the timeout message. The `cloudfrontDomain` refusals cannot appear (finding 9).
- Reachability. The table below covers the commit's capabilities.

### Reachability table

| Capability                                                                                                                 | Where it lives                                                                                     | Least-authenticated reachable caller                                                                                          |
| -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Reads the map's version, a 32-bit hash of `OWN`, `SHARED` and `MOVED`, at `/apps/<any id>/_starkeep/address` (field `map`) | `retiredAddressSource` in `edge-retired-address.ts`, in the router                                 | anonymous internet, on every host; the caller learns when the map changes, and nothing the route did not already show per app |
| Reads the map's version at `/apps/_starkeep/_immutable/address-map`                                                        | `appAssetHostFunctionCode` in `edge-functions.ts`                                                  | anonymous internet, on every host, own addresses included                                                                     |
| Polls the edge for the version                                                                                             | `waitUntilEdgeServes` in `edge-address-publish.ts`                                                 | the cloud operator's installer; it sends no credential and reads only the version                                             |
| Reads the LIVE code of the two functions                                                                                   | `waitUntilEdgeServes`, as install-infra under `temp-own-address-<holder>` or the infra temp policy | the cloud operator's admin sign-in, through Manager                                                                           |
| Reads the distribution's configuration, with the origin's secret header                                                    | removed from install-infra's boundary and temp policies                                            | none after this commit (before: the cloud operator, through Manager and install-infra)                                        |

The paths cannot collide with an app: `CLOUD_APP_ID_RE` requires an app id to start with a letter or a digit, so no app has the id `_starkeep`, and the router answers the address route before any host rule or origin route. The build-file behavior `/apps/*/_immutable/*` matches the asset path, and no other behavior does. A stale answer cannot reach the writer: both answers come from viewer-request functions, carry `no-store`, and Node's `fetch` keeps no cache.

## Question 1: problems and framing

No concerns. The tier-3 evidence showed the `Deployed` wait proving nothing, and the commit addresses that measured failure.

## Question 2: functional solution

- Finding 8 (question). Requirement 5 reads "reaches members", and the commit proves the change at one edge location. Contingency 1 of the approved plan named the local edge check, so the design follows the plan, and the open point is the requirement's wording. The docs state the nearest edge accurately: `docs/data-roles-and-permissions.md` and, after finding 4, `docs/upgrading-to-own-addresses.md`. No free check reaches another location from the operator's machine, because CloudFront's DNS picks the location.
- The command never reports success before both functions serve the live version at the nearest edge: `waitUntilEdgeServes` returns only when both answers equal the live versions, and throws on timeout. Every caller awaits it before the step or the operation ends (`installAppInner`, `publishOwnAddresses` from the move and the platform sync).

## Question 3: design and correctness

- Finding 1 (defect, fixed). `servedVersion` called `fetch` without a signal. Undici bounds a connection at 10 s and the response headers at 300 s, so a stalled edge held one round for minutes, and 61 rounds could hold the command far beyond the documented 2 minutes.
- Finding 9 (question, declined). The `cloudfrontDomain` guard throws after `publishAddressMap` has published, and its two copies name different remedies. Every write of `distributionId` to the config (`install-cloud-data-server.ts`, the `updated` config) also writes `cloudfrontDomain`, and the map edge exists only when `distributionId` does, so the guard cannot fire short of a hand-edited config. Moving the guard and unifying its copy would add a test for an unreachable state; dropping the guard would leave a hand-edited config with a TypeError. Keeping it costs nothing.
- The installer's hash and the edge's `mapV` hash the same text: the installer takes `MOVED`'s raw text, which `addressMapLine` wrote with `JSON.stringify`, and the edge stringifies the parsed object. Integer-like keys, which an id of digits alone makes, already sit first in the written text, so an engine that keeps insertion order and one that sorts integer keys both reproduce it. `h * 33 + c` stays below 2^53, so the modulo is exact in both engines.
- The loop rereads the live code every round, so a concurrent writer's newer map counts, and a failed or aborted request counts as not served yet (`servedVersion` returns `null`). A failed `GetFunction` read is not caught and fails the command after the SDK's retries. That is correct: without the live version the wait cannot judge the edge.
- Tier-3 risk, not a finding. The asset function's generated response carries no `statusDescription` and no `content-type`, and `mapV` adds a `for` loop with a comma-separated initializer. The unit tests run the code in Node, and the profile's known pitfall says only a tier-3 run shows a limit of the `cloudfront-js-2.0` runtime. The next tier-3 run shows it at the first address write: the wait times out if either path fails at the edge.

## Question 4: test coverage

- Finding 1 adds a test with a fetch that settles only on abort: it timed out at 30 s before the fix and passes after it.
- Finding 6 changes the timeout test's expected message; the test failed against the old message before the fix.
- The commit's tests assert outcomes, not calls alone: the sleeps between rounds, the URLs the edge received, the absence of any `GetDistribution` or KeyValueStore call, and the version each path answers.

## Question 5: simplicity

No concerns. `edgeAddressStatements` takes a boolean in place of the distribution id, `EdgeWait` replaces `DeployWait`, and nothing else is added beyond the version paths.

## Question 6: scenarios

- Finding 7 (defect, fixed). `pnpm check:scenarios` failed with "Question F140 is answered; update the scenario to the answer" on CLOUD-SETUP-380. F140's answer accepts option 1, the deletion that the scenario states, so the intent becomes `confirmed`. The PR body's bullet that related scenarios cite open owner questions went with it.
- No scenario states the wait at unit level, and requirement 5 maps to APP-LIFE-292, APP-LIFE-294 and APP-LIFE-295, whose tier-3 tests retry within the one-minute bound. The commit changes no scenario and no scenario's tests.

## Fixed

1. Each edge request now aborts after 10 s (`requestTimeoutMs`, overridable for tests) and counts as not served yet. Options: a per-request deadline (chosen); a wall-clock deadline for the whole wait, which needs an injected clock in every wait test, because the tests' sleep returns at once. A round now lasts at most about 12 s. Commit 0c51bab4.
2. The sentence about the secret goes from the boundary paragraph. Commit 043291b7.
3. The module comment lists `map` in the address route's answer, and a new paragraph under "The address map" names both version paths, why no app can take `_starkeep`, and why no cache holds the answers. Commit 498e6b2a.
4. The upgrade guide says the command finishes once the nearest edge serves the new address, usually within seconds, and stops with a message after 2 minutes while the change still arrives. Commit 869c62f6.
5. Assumption 9 labels the other locations' delay a hypothesis, and says requirement 5's bound holds as measured only for members that the same location serves. Commit 70a264a1.
6. The timeout message reads "The cloud's edge did not serve the new addresses within 2 minutes; they are recorded and reach members once it does." Options: one sentence that keeps the recorded state (chosen); keep the rerun hint, which for an install redeploys the app only to check. Commit 69ffe40d.
7. CLOUD-SETUP-380 reads `# Intent: confirmed`, and the PR body drops the stale bullet. Commit 092ebbc7.

## Declined

- Finding 9. The guard cannot fire on a config the installer wrote, as Question 3 argues. Moving it before the publish and unifying its two messages would add code and a test for a state that only a hand edit creates, while the guard already stops such a config with a message instead of a TypeError.

## For the user

- Finding 8: requirement 5 says an address change reaches members within one minute of the command's success, and the wait proves the change only at the edge location nearest the cloud operator. Options: restate requirement 5 as "the edge location nearest the cloud operator serves the change before the command succeeds", as contingency 1 of the approved plan already did (recommended, no code); or raise an owner question on whether members elsewhere need a stronger promise, such as a fixed extra delay after the nearest edge serves, which would lengthen every write by a guessed amount with no measurement behind it. No free probe reaches another location from the operator's machine.

## Test runs

- `pnpm test -- --maxWorkers=2 <nine files>` in `packages/admin-installer` on d1d073c5: the `--` passed the files as filters to the whole project, so it ran every unit file: 83 files, 1364 passed, 4 expected failures, 0 failed.
- `pnpm test __tests__/edge-address-publish.test.ts -t hangs` before finding 1's fix: 1 failed (timed out at 30 s). After the fix, the file: 15 passed.
- `pnpm test __tests__/edge-address-publish.test.ts -t "gives up"` before finding 6's fix: 1 failed. After it, the file: 15 passed.
- `pnpm scenario-marks unit --filter @starkeep/admin-installer --filter @starkeep/aws-bootstrap --workers 2` on 69ffe40d: admin-installer 83 files, 1365 passed, 4 expected failures; aws-bootstrap 2 files, 102 passed; 0 failed (run-log row 1471/0/0).
- `pnpm turbo run typecheck lint --filter=@starkeep/admin-installer --filter=@starkeep/aws-bootstrap --concurrency=2` on 69ffe40d: 10 tasks successful.
- `pnpm check:scenarios` on 092ebbc7 and later: 2042 scenarios, 0 errors.
