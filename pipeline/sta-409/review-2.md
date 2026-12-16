Reviewed head: cf5fa6c01987d876f8cfc8b1fd23815e73c89ab9

# STA-409 review 2 (Reviewer B, rev-b-409)

- Branch: `fix/sta-409-own-address-cost`, PR #296 (draft), the whole change against `origin/main` at merge base 9388948f, with extra attention to 9619e31c (the carry of drain windows), f1ee0bef (the room check) and Reviewer A's fixes 0bd88591, de21dcd4 and b6b7efc4.
- Mode: `write-self-code-review`, autonomous. The repository has no `skill-profiles/write-self-code-review.md`, and core keeps no system constraints document.
- Order: the code first, then `requirements.md`, `plan.md`, `decisions.md` and `owner-questions.md`, then `review-1.md`.

## Findings

1. A store-holding cloud whose edge predates the address route cannot take the platform update: the carry asks the old edge for `/apps/<appId>/_starkeep/address`, any answer but a 200 stops the update before the deploy, and a rerun meets the same answer, so the cloud operator stays on the billed store with no way forward. [design]
2. `scripts/teardown-cloud-data-server.sh` kept `carriedMoves` in `config.json`, while the cloud data server's uninstall clears it. A reinstall within 30 days then recorded the removed deployment's moves for any app with the same id, which opens a drain window on an address that app never left. [fixed]
3. The writer's refusal of a map over 10 KB told the cloud operator to move an app to the shared address, which frees no room: a shared entry costs the same bytes as an own one, and a move adds a drain entry. [fixed]
4. CLOUD-SETUP-382 had no tier-3 test, although the plan's test table names a custom-domain check that the deployed functions read no store, and the scenario's coverage line pointed at that run. [fixed]
5. `docs/data-roles-and-permissions.md` said the platform update publishes again only when an app moved, and the module comment of `own-address-sync.ts` said an app that does not fit stays on the shared address. Both predate the fixes in 0bd88591 and f1ee0bef. [fixed]
6. Three comments in `e2e-aws-custom-domain/src/custom-domain.test.ts` said that edge servers read the own-address store. [fixed]

## Review 1's findings

- Finding 1 is resolved. `syncAppAddresses` in `operations/install-cloud-data-server.ts` publishes the registry's map after every deploy that has web apps, and `publishAddressMap` skips a function whose development and live code already carry the map. APP-LIFE-386 cites the test, which passes.
- Finding 2 is resolved. Section "Permissions boundaries" of `docs/data-roles-and-permissions.md` says the distribution read returns the origin's secret header.
- Finding 3 is resolved. The price table's carry row names the HTTPS request, and the `GetFunction` row counts the live-stage reads.
- Finding 4 is resolved by 9619e31c. `readOwnAddresses` reads the old edge before any deploy of a store-holding cloud, keeps the windows in `config.json` through `keep` before the registry write, and stops with `INSTALL_FAILED` before the deploy when the edge read fails. The final config write keeps `carriedMoves` until an install records them. The four carry tests cover a first install under `stopBeforeBreaking`, a failed edge read on that path, and a deploy that fails after deleting the store followed by a rerun.
- Finding 5 is resolved by f1ee0bef. `addressRoomFits` reserves room for every web app with a move. `installCloudAppOp` checks it for every web-app install before the bundle builds, whatever address the install asks for. `setCloudAppAddressOp` checks it before the registry write, and the cloud data server install checks it on the rows the deploy will build from, before Pulumi runs. Every web-app install reaches the orchestrator through `installCloudAppOp`; Drive installs no web app. `F141`'s text and APP-LIFE-385 match the code.
- Finding 6 stays declined, for review 1's reason.

## Pipeline checks

- Packet gaps. The packet's test matcher fails on the " › " separator, so this review mapped the scenarios to tests by hand. Every test that CLOUD-SETUP-380 to CLOUD-SETUP-382, APP-LIFE-383 to APP-LIFE-386, APP-LIFE-295 and SITES-012 cite exists under the cited describe blocks, except SITES-012's three journey tests, whose names `e2e-aws/src/journey.test.ts` builds at run time (unchanged by this branch). Each cited unit test asserts the scenario's outcome, and each scenario whose tests cover part of it carries a `# Coverage: partial.` line.
- Further tests. Every test that section "Further tests" of `plan.md` names exists: the map's encoding, domain, substring and size cases (`edge-address-map.test.ts`, `edge-router.test.ts`), the writer's call sequence, conflicts, refusals and wait (`edge-address-publish.test.ts`), the uninstall without a wait (`orchestrator.test.ts`), the static store checks (`no-key-value-store.test.ts`), the policy checks (`temp-policy-symmetry.test.ts`, `packages/aws-bootstrap/__tests__/policies.test.ts`), the registry's column, conditional write and carried move (`integration/registry-pglite.test.ts`), and the sync's concurrency tests. The fake that counts Pulumi's store calls became a decision entry (step 4), which relies on the tier-3 CloudTrail check.
- Removed or narrowed behaviour. The plan's list matches the branch. `pulumi-program.test.ts` keeps its STA-95 test that an app's stack declares no store key, which still holds.
- Decision log. Every departure from the plan has an entry. The step 4 entry "refuse only the explicit choice" records the room rule that the later step 4 entry on finding 5 replaced; the later entry states the rule in force. No entry meets a condition of section "Owner questions": the empty map on the `stopBeforeBreaking` first install changes nothing a member can reach, because that install holds the cloud and the second install follows in the same command.
- Evidence. Each problem in the requirements cites Cost Explorer, CloudTrail or the code. Assumption 9 (the publish-to-`Deployed` delay) stays open for the tier-3 run.
- Claims about services. Finding 1's trace relies on the old edge's code on main, not on AWS behaviour.
- Cost. Every AWS call in the diff appears in the price table: the function reads, describes, updates and publishes, the distribution reads, the IAM and STS calls, the registry statements, the HTTPS carry, the teardown's state read and the free `describe-function`. The KeyValueStore API appears only in the one-time removal (F140): Pulumi's refresh describe and delete in the update of a store-holding cloud, Pulumi's destroy in the uninstall of a never-updated cloud, and the teardown script's describe and delete when a function or the Pulumi state names a store. `no-key-value-store.test.ts` pins sources, packages and policies, and the new tier-3 check reads the functions' associations, a free call.
- Strings. No added string reaches a member. The cloud operator sees the refusals, the carry's failure, the writer's failures and the teardown's lines; each is an error or a state the operator would otherwise misread, and finding 3 corrects the one wrong remedy.

## Reachability

| Capability                                                                         | Where it lives                                                                                                                                                                                      | Least-authenticated reachable caller                                                                        |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Rewrites and publishes the router and the asset function, which bind hosts to apps | install-infra under `temp-install-infra-<app>`, `temp-uninstall-infra-<app>` or `temp-own-address-<holder>` (`edgeAddressStatements`), capped by `InstallInfraOwnAddressFunctions` to the two names | the cloud operator's admin sign-in, through Manager (CLI or Admin)                                          |
| Reads the distribution's configuration, origin secret header included              | install-infra's `GetDistribution` in `waitUntilDeployed`; temp policy on the one distribution, ceiling `distribution/*`                                                                             | the cloud operator's admin sign-in, through Manager, for the length of the bracket                          |
| Describes and deletes the old store                                                | the cloud data server's temp install policy (`cloudfront:De*KeyValueStore`), Pulumi in the update and the uninstall                                                                                 | the cloud operator's admin sign-in, through the platform update or the uninstall                            |
| Describes and deletes the old store, and reads the Pulumi state file               | `scripts/teardown-cloud-data-server.sh`                                                                                                                                                             | an operator with the account's credentials on the local machine                                             |
| Records an app's move time, and keeps carried windows in `config.json`             | the installer's registry session (`recordOwnAddress`, `recordSyncedAddress`, `recordCarriedMove`); `keep` in `readOwnAddresses`                                                                     | the cloud operator's admin sign-in; the config file is the operator's own                                   |
| Reads the old edge's address route for the carry                                   | `edgeMoves`, a plain `GET` on the cloudfront.net name                                                                                                                                               | anonymous internet can call the same route, which answers an app's address and drain end, as before STA-409 |
| Binds a request's host to an app at the edge                                       | the map line of the two functions                                                                                                                                                                   | anonymous internet, with the store's semantics key for key (`edge-router.test.ts`)                          |

Alignment with `docs/data-roles-and-permissions.md`: install-infra stays Manager's provisioning role. The boundary names the two functions by the stack's prefix and every distribution for the read only, because the distribution's id is unknown at bootstrap; each temp policy names the two functions and the one distribution. Section "Permissions boundaries" names the grant and the origin secret it exposes, section "An app's own address" describes the writes, and every bracket detaches its policy (`withEdgeAddressWriter` in `finally`, the install's and uninstall's last `alwaysRun` steps). The app temp policies grow by about 540 characters to 4,913 at a 63-character app id, far under IAM's 10,240-character inline limit (measured with `tsx` on cf5fa6c0).

## Question 1: problems and framing

No concerns. The problems carry Cost Explorer and CloudTrail evidence, and the plan removes the cause, the store.

## Question 2: functional solution

- Finding 1 (question, traced; design). `edgeMoves` in `operations/install-cloud-data-server.ts` throws on any answer that is not `ok`, and `readOwnAddresses` turns the throw into "Run the update again." On main, commit 3cb7de42 adds the store and commit 93b6e354 adds the address route, with 740 commits of other features between them, so a cloud last updated from a checkout between the two holds a store and an edge without the route. That edge has no drain windows either, because moves came with the route. Its router does not answer `/apps/<appId>/_starkeep/address` itself and passes the request on, so the answer is the origin's, such as a 404 or an app's page, never the route's JSON, and every run of the update stops in the same place (code reading, not a run). A test would run the upgrade fixture of `install-cloud-data-server.test.ts` with the edge answering 404 for every app and expect the update to carry nothing and deploy. The options differ in what counts as "no route": treat a 4xx or a 200 without the route's JSON as no windows while a 5xx or a network error still stops; read the deployed router's code; or compare the recorded platform commit with 93b6e354. Each trades safety against a transient answer differently, so the review hands it over. Whether any such cloud exists is unknown to this review; the live deployment's branch decides it for the owner's cloud.
- The decision entries hold no hidden owner question (section "Pipeline checks").

## Question 3: design and correctness

- Finding 2 (defect, failing test before the fix). The test "strips every key the cloud data server's uninstall clears from config.json" in `teardown-cloud-data-server-script.test.ts` compares the uninstall's cleared keys with the script's `STALE` list, and failed with "expected [ 'apiGatewayUrl', …(15) ] to include 'carriedMoves'" before the fix.
- Finding 3 (defect, failing test before the fix). "refuses a map that would pass CloudFront's 10 KB limit, and changes nothing" in `edge-address-publish.test.ts` now asserts the remedy, and failed on the old message.
- The carry's failure paths hold by reading and by the tests: the edge read precedes the registry write and the deploy, `keep` writes the windows before anything records them, the final config write clears them only after an install recorded them, and `recordCarriedMove` writes only a later time, so reruns converge.
- The room check holds in every caller, with one narrow race: two installs that start at the cap at once can both pass the check. The writer's own 10 KB refusal then keeps the edge's functions valid, the registry stays ahead, and the next platform update refuses with the uninstall remedy. Declined as a finding, because a lock would add a table for a case that needs two concurrent installs at the cap, and nothing breaks.
- The ETag loop, the conditional sync write and the post-deploy publish hold under concurrent writers, as review 1 traced.

## Question 4: test coverage

- Finding 4 (gap; fixed). `custom-domain.test.ts` now describes both own-address functions after the probe app moves to its own address and expects no KeyValueStore association. The check is free and has not run yet; the next tier-3 custom-domain run on a head that holds 3bde4abc runs it.
- No further concerns. The carry tests cover each failure path the brief names, and the room tests cover the install, the move and the deploy.

## Question 5: simplicity

No concerns. The helpers in `operations/edge-addresses.ts` each serve two or three operations.

## Question 6: scenarios

`pnpm check:scenarios` reports 2042 scenarios and 0 errors on the branch before and after the fixes. CLOUD-SETUP-382 now cites the tier-3 check, and its coverage line says why no test reads the account's list of stores: that call bills. CLOUD-SETUP-380 and APP-LIFE-385 stay `unclear` under F140 and F141, both Provisional, with tests of the recommendations.

## Fixed

2. The teardown script's `STALE` list gains `carriedMoves`. Options: add the key (chosen); derive the list from the installer's config type, which the script, a Python block, cannot read. Commit aa17e759.
3. The writer's refusal now reads "The cloud's edge has no room for its web apps: <function> would pass CloudFront's 10 KB limit. Uninstall a web app to make room.", the remedy the install's refusal names. Options: name the uninstall (chosen); drop the remedy, which leaves the operator without a next step. Commit 0974bfdd.
4. A tier-3 step in `custom-domain.test.ts` checks the functions' associations, and CLOUD-SETUP-382 cites it. Options: describe the two functions (chosen, free); list the account's stores, which bills every call. Commit 3bde4abc.
5. The roles doc and the sync module comment describe the post-deploy publish and the room as the code enforces them. Commits 5f3e6bc0 and 0997f604.
6. The custom-domain suite's comments name the address map. Commit 38d5d52a.

## Declined

- The install race at the cap (Question 3), for the reason given there.

## For the user

- Finding 1: a store-holding cloud whose edge predates the address route (main between 3cb7de42 and 93b6e354) cannot finish the platform update, because the carry stops on the route's missing answer every time. The implementer picks how the carry tells "no route" from a transient failure, and adds the test that the edge answering 404 lets the update carry nothing and deploy. The coordinator may check which commit the live deployment runs.
