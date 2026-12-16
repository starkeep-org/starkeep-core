# STA-409 requirements: own addresses without billed KeyValueStore calls

## Problems

1. The cloud operator's AWS bill shows a new CloudFront charge. CloudFront cost $0.00 a month through November and $1.95 for December 1 to 16, all of it on the usage type for KeyValueStore API operations: 1,951 calls at $0.001 each. Requests, data transfer, CloudFront Function executions and the store's edge reads cost $0.00 in the same period. Evidence: Cost Explorer by service and by usage type, in the owner's cost findings of 2026-12-16 (starkeep-internal working documents, section "Evidence").
2. Every tier-3 run on a fresh stack adds billed calls. Each cloud data server stack creates its own store, `<prefix>-own-addresses`, and Pulumi, the installer and the teardown script call the store's API on install, uninstall, address changes, platform updates and teardown. The test prefixes account for about 98% of the control-plane store calls in CloudTrail event history since 2026-11-25, and December created 33 stores, about 60 billed calls per store's lifetime. Evidence: CloudTrail event history grouped by store name, in the same findings, section "Who calls the store".
3. The live deployment bills calls too. Its stack made control-plane store calls in the same window, and every platform update costs a describe and a key read per app even when no address changes. Evidence: CloudTrail event history for the live stack's store; `syncAllAddresses` in `packages/admin-installer/src/own-address-sync.ts` calls `update` once per app, and `update` describes the store and reads the key before it decides.
4. Days without test activity cost nothing, so nothing loops or polls. The charge follows from the design: a KeyValueStore bills every API call and has no free tier. Evidence: the daily table of the same findings, section "Daily pattern".

The owner never approved the new paid service. The coordinator's postmortem covers that process failure outside this feature.

## Goals

- Own addresses (STA-95) keep working for members and cloud operators as they do today.
- Neither the live deployment nor any tier-3 run makes a billed AWS call for own addresses, once the upgrade of section "Requirements", item 6, has run.
- The fix adds no AWS service or charge outside a free tier. Usage-based S3 and Route 53 charges are the only exceptions the owner allows.
- An existing deployment moves to the replacement through its normal platform update, and the update deletes the old store. Teardown and uninstall leave no store behind.

## Non-goals

- Reducing the calls, such as batching the store's writes or reusing a test stack. Neither meets the goal (findings, section "Recommendation").
- The postmortem and its action items. The coordinator drafts them in starkeep-internal.
- STA-95's own cloudfront.net names for apps on a deployment without a custom domain (APP-LIFE-290, planned as STA-95 PR 6). The replacement must leave room for them (section "Notes for the planner").
- Any change to what members or cloud operators see of own addresses, beyond item 5's bound on timing.

## Requirements

1. Every behaviour of own addresses that a member, a visitor, an app developer or a cloud operator sees today stays the same. The scenarios of section "An app's own address" in `scenarios/app-lifecycle.md`, and CLOUD-RUN-078, CLOUD-RUN-079, ACCESS-235, ACCESS-246, ACCESS-248 and SITES-039, keep their intent, and their existing tests keep passing or fail only where a recorded defect already says so.
2. After the upgrade of item 6, no AWS call that the platform makes for own addresses bills anything. This covers a cloud data server install and update, an app's install, update, address change and uninstall, a custom domain's setup and removal, the teardown script and the cloud data server's uninstall, on the live deployment and on every tier-3 run. In particular, nothing calls the CloudFront KeyValueStore API, control plane or data plane, and Pulumi manages no KeyValueStore resource.
3. The replacement uses only AWS usage that costs $0 at Starkeep's volume: usage with no charge, or usage inside an always-free tier at a volume the plan states. Usage-based S3 and Route 53 charges are the only exceptions. A design that needs any other paid item, such as Lambda@Edge, stops before any code and goes to the owner as a Blocking question. The plan prices every AWS call the replacement makes, per operation and per tier-3 run, and cites the pricing source for each.
4. No role keeps a permission for the KeyValueStore API once the upgrade has run, except the permission that item 6's removal of an old store needs during the update. The install-infra boundary, the temporary policies and `docs/data-roles-and-permissions.md` change accordingly. A missed call path then fails with a refusal instead of billing.
5. The cloud operator's install, move, platform update or domain step reports success only after the edge location nearest the cloud operator serves the address change. The command waits for that location for at most 2 minutes, and fails with a message after that. Other edge locations follow on CloudFront's own schedule. Tier 3 measured the nearest location at 2 to 46 seconds after a publish; no run measured another location, so the delay there is a hypothesis. This wording follows the recommendation of F144 (option 1, Provisional), which replaced the earlier promise that the change reaches every member within one minute.
6. A deployment whose stack holds the old store moves to the replacement through its normal platform update: `starkeep update --all`, with `--bootstrap` when the release changes the bootstrap stack, or Admin's update. The update deletes the old store, under owner question F140. Every app keeps its address. An app that moved within 30 days before the update keeps its drain window until 30 days after its move. Under F143 (option 1, answered 2026-12-16), an update stops before the deploy when the old edge answers an app's address route with a server error or a throttle, and the refusal names the app's address. The cloud operator fixes the app's origin or uninstalls the web app, and runs the update again. A failed store read at the old edge loses that app's drain window. A member reaches every app on its address during and after the update.
7. The upgrade reads nothing from the old store through its API. An app's recorded address already lives in the registry, and a move's time can come from a free source, such as the edge's own answer to `GET /apps/<appId>/_starkeep/address`, which reads the store at the edge (`edge-retired-address.ts`). The removal in item 6 is the only store API traffic the upgrade makes, once per deployment, and the plan states its count.
8. The teardown script (`scripts/teardown-cloud-data-server.sh`) and the cloud data server's uninstall delete the old store of a deployment that never took the update. For a deployment that never held a store, neither makes any KeyValueStore API call, a failed lookup included.
9. Every resource that the replacement creates outside Pulumi state goes away on each teardown path that covers the install, by the project profile's design rule, and `scripts/teardown-bootstrap.sh` changes in lockstep with any bootstrap resource the replacement adds.
10. The fix's tests and checks create no KeyValueStore and make no billed call. Unit and integration tests use fakes. The real upgrade runs once, on the kept-up `sktest` stack that already holds a store, and no test installs an older release to create one.
11. Every installed web app can still take an own address. When the replacement caps the number of apps on own addresses per deployment, the planner raises an owner question with the cap before building it. The owner answered F141 with option 1 (2026-12-16): the cap stands, every web app takes room and keeps room for a move, and an install beyond the room stops before it changes anything. Every refusal of the room says what stopped, that this limit was anticipated, and to contact the maintainer or file an issue at https://github.com/starkeep-org/starkeep-core/issues so the maintainers resolve it, with uninstalling a web app as a quick workaround (APP-LIFE-385).
12. The operator learns of any upgrade step beyond today's platform update, such as a bootstrap update, through the operator channel: the step agent's report, never the PR body. `docs/upgrading-to-own-addresses.md` and the comments in `edge-functions.ts` and `own-address-sync.ts` describe the replacement.

## Requirement | Scenarios

| Requirement | Scenarios                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1           | Unchanged: section "An app's own address" of `scenarios/app-lifecycle.md` (APP-LIFE-288 to APP-LIFE-317, APP-LIFE-340 to APP-LIFE-345), CLOUD-RUN-078, CLOUD-RUN-079, ACCESS-235, ACCESS-246, ACCESS-248, SITES-039. CLOUD-SETUP-382 adds the full own-address round trip on a new deployment.                                                                                                                                                  |
| 2           | No actor observes a call's price directly, and the bill lags by a day or more. CLOUD-SETUP-382 states the observable part: a new deployment holds no key value store. Planned check: a unit test that no source under `packages/` imports the KeyValueStore client and that the cloud data server program declares no KeyValueStore; after the first tier-3 run, CloudTrail event history for the `sktest` prefix shows no KeyValueStore event. |
| 3           | No observable behaviour. Planned check: the plan's price table, reviewed in step 5, and the owner's look at the AWS bill a few days after the live upgrade.                                                                                                                                                                                                                                                                                     |
| 4           | No observable behaviour for an actor. Planned check: unit tests of the boundary and the temporary policies that no statement names `cloudfront-keyvaluestore:*`, and that `cloudfront:*KeyValueStore` appears only where item 6's removal needs it.                                                                                                                                                                                             |
| 5           | Unchanged: APP-LIFE-292, APP-LIFE-294, APP-LIFE-295. The installer's wait on the nearest edge precedes each command's success, and their tier-3 tests check the change after it.                                                                                                                                                                                                                                                                |
| 6           | CLOUD-SETUP-380, APP-LIFE-383.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 7           | APP-LIFE-383 for the drain window. The call count has no observable behaviour; planned check: a unit test of the upgrade against a fake store API that counts calls.                                                                                                                                                                                                                                                                            |
| 8           | CLOUD-SETUP-381. The absence of calls for a new deployment has no observable behaviour; planned check: the teardown script's unit test with its stubbed AWS CLI records no KeyValueStore subcommand.                                                                                                                                                                                                                                            |
| 9           | CLOUD-SETUP-119, CLOUD-SETUP-121 (unchanged), CLOUD-SETUP-381.                                                                                                                                                                                                                                                                                                                                                                                  |
| 10          | No observable behaviour. Planned check: the step 6 test report lists every AWS run and its prefix.                                                                                                                                                                                                                                                                                                                                              |
| 11          | Unchanged: APP-LIFE-288.                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 12          | No observable behaviour beyond the documents. Planned check: the self-review in step 5 reads the documents.                                                                                                                                                                                                                                                                                                                                     |

## Assumptions

Each assumption names a behaviour of AWS that no system constraint states. Core keeps no system constraints document, so the planner confirms each one from AWS's pricing pages or documentation, or with a free probe, before the design relies on it.

1. CloudFront's control-plane API for functions and distributions bills nothing: describe, update, publish and get-config calls. Partial evidence: CloudTrail recorded about 12,300 CloudFront events since 2026-11-25, and Cost Explorer shows no charge for any CloudFront API except the KeyValueStore line.
2. CloudFront Function executions stay at $0 under the always-free tier. Partial evidence: 46,134 executions cost $0.00 in December 1 to 16.
3. A failed KeyValueStore call, such as a describe of a store that does not exist, bills like a successful one. Items 7 and 8 avoid such calls for that reason.
4. Control-plane KeyValueStore calls, such as Pulumi's describes and the store's creation and deletion, bill like data-plane calls. The findings' total matches control-plane plus data-plane calls, but the attribution of the data-plane share is an inference.
5. A KeyValueStore bills nothing for storage, so a store that exists but nobody calls costs nothing. Option 2 of F140 relies on it.
6. SSM Parameter Store's standard tier bills nothing for storage or for API calls at standard throughput. A CloudFront Function cannot make network calls, so a parameter cannot serve the edge directly.
7. Lambda@Edge has no free tier, so any design that needs it needs the owner's approval (item 3).
8. The registry's database usage for one more column or a few more writes per address change stays inside its free tier and the deployment's existing usage.
9. A KeyValueStore change reaches the edge within seconds today, and a published CloudFront Function reaches every edge location within a bound the planner measures against item 5.

## Corner conditions

Starkeep core keeps no system constraints document, so no corner condition applies.

## Notes for the planner

The requirements leave the replacement open. These candidates follow from the edge's design. A CloudFront Function cannot make network calls, so the edge can read only what the function's code or an associated KeyValueStore holds. The functions read two keys per app today: `app:<appId>`, the app's own host or `shared`, and `moved:<appId>`, the move's time (`edge-functions.ts`, `edge-retired-address.ts`).

- The address map can live in the two viewer-request functions' code. The installer, or the cloud data server program, then updates and publishes `<prefix>-signed-out-redirect` and `<prefix>-app-asset-host` on each address change, relying on assumptions 1 and 9. The function code already carries the domain. Measured on 26081b60 with a 32-character store id: the router function is 6,962 bytes and the asset function 5,159 bytes, against CloudFront's 10 KB limit, and `edge-router.test.ts` holds the router under 9 KB. A map entry with a host and a move time takes about 50 to 60 bytes, so the size caps the number of apps (item 11). Pulumi owns both functions, so a writer outside Pulumi must keep the next `pulumi up` from reverting the map.
- The registry already records each app's address (`own_address`). The move's time could join it, or SSM standard parameters could hold both (assumption 6). Either serves only as the source the function code is built from.
- Moving the host rules to the origin puts a Lambda invocation on every request the edge answers today, including the cached build files, against the account's concurrency limit of ten.
- Lambda@Edge could read a parameter or the registry, but needs the owner's approval (assumption 7).
- A KeyValueStore filled once at creation from S3 still bills its creation and every later change, so it cannot meet item 2.

Other points:

- STA-95 PR 6 plans per-app distributions that reuse the platform's functions and write each distribution's name into the store. The replacement should give PR 6 a path that needs no store.
- The teardown script runs without Pulumi state and deletes by name. `describe-function` returns a function's KeyValueStore associations at no charge (assumption 1), which tells the script whether a store exists while the functions do. A rerun after a partial teardown (CLOUD-SETUP-121) may find the functions gone and the store left; the plan decides that case.
- The upgrade can learn that a store exists from the deployment's recorded outputs (`ownAddressStoreArn`), without a call.
- A tier-3 check that a new deployment holds no store must use a free source, such as the functions' associations, not `list-key-value-stores` (assumption 3).
- `docs/data-roles-and-permissions.md` and `docs/reachability-review-requirement.md` apply to the IAM and edge changes.

## Slices

One slice. The removal of the old store needs the replacement in place first, and the replacement alone leaves the billed calls of item 6's update path.

## Owner questions

- F140, Provisional: may the upgrade bill a few KeyValueStore calls once per existing deployment to delete the old store? See `owner-questions.md`.
