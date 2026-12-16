# STA-409 implementation plan: own addresses without billed KeyValueStore calls

Written 2026-12-16 by the planner of step 3, on `fix/sta-409-own-address-cost` at `f3f9f21f` (main `9388948f`). Inputs: `pipeline/sta-409/requirements.md` (12 requirements, one slice), `owner-questions.md` (F140), `decisions.md`, the scenarios CLOUD-SETUP-380, CLOUD-SETUP-381, CLOUD-SETUP-382 and APP-LIFE-383, and the owner's cost findings of 2026-12-16 in the private working documents.

## Problems this plan solves

The numbers follow the Problems list of `requirements.md`.

1. The AWS bill shows a new CloudFront charge, all of it for KeyValueStore API calls ($1.95 for 1,951 calls from December 1 to 16).
2. Every tier-3 run on a fresh stack bills store calls: the stack creates its own store, and Pulumi, the installer and the teardown script call the store's API.
3. The live deployment bills store calls too, a describe and a key read per app on every platform update even when no address changes.
4. The charge follows from the design, not from a loop: a KeyValueStore bills every API call and has no free tier.

## Result in one paragraph

The edge stops reading a KeyValueStore. The address map moves into the code of the two viewer-request functions that read it today, `<prefix>-signed-out-redirect` and `<prefix>-app-asset-host`, as one data line. The registry stays the only source: it already holds each app's address, and a new nullable column holds the time of the app's last move. Pulumi builds the map from the registry on every cloud data server install, and the installer rewrites the data line of the live functions on every install, address change and uninstall through the CloudFront control-plane API, which bills nothing. The platform update of an existing deployment carries each recent move's time from the edge's own answer into the registry, and Pulumi then deletes the old store with 2 billed calls, once per deployment (F140). After that update, no path calls the KeyValueStore API, and every AWS call own addresses make costs $0 (section "Price table").

## Probes and sources for this plan

- The planned probe did not run. The brief allowed a throwaway CloudFront Function and distribution in the test profile to measure the publish-to-edge delay. The script, kept outside the repository, creates a function `sta409-probe-<time>`, a tagged distribution with an `example.com` origin, publishes three versions, and records when the local edge serves each one and when the distribution reports `Deployed`. Claude Code's auto mode refused the run as a destructive action. Assumption 9 therefore stays open, and step 4 measures it on the tier-3 run (section "Assumptions", item 9; section "Contingencies", item 1).
- The worktree has no `node_modules`. The size measurements ran with `tsx` in the main checkout `~/projects/starkeep/starkeep-core-main` at `9388948f`, which holds the same `edge-functions.ts` as this branch. Output: the router is 6,962 bytes and the asset function 5,159 bytes with the domain `cloud.example.com` and a 32-character store id, and 6,979 and 5,176 bytes with a 34-character domain. The store's `import` and `cf.kvs()` lines take 83 bytes.
- No AWS call ran. Every pricing and quota fact below comes from the page the table cites, read on 2026-12-16.

## Price table

Every AWS call and resource the replacement makes or holds. "Free" means the pricing page lists no charge for the call. The volumes for a tier-3 run assume about 15 address writes per run, which matches the findings' estimate of about 60 billed calls per store lifetime at 3 to 5 store calls per write.

| Call or resource | Who makes it, when | Unit price | Free tier relied on | Volume per live operation | Volume per tier-3 run | Source |
| --- | --- | --- | --- | --- | --- | --- |
| `cloudfront:GetFunction` (DEVELOPMENT stage: code and ETag) | Installer, per address write | Free | None needed | 2 (one per function), plus 2 per retry after a conflicting write | about 30 | [CloudFront pay-as-you-go pricing](https://aws.amazon.com/cloudfront/pricing/pay-as-you-go/): its only API charge is the KeyValueStore line "For any API actions not involving reads within CloudFront Functions, the cost is $1 per 1,000 API requests" |
| `cloudfront:DescribeFunction` (DEVELOPMENT stage: the configuration `UpdateFunction` requires) | Installer, per address write | Free | None needed | 2 (one per function), plus 2 per retry after a conflicting write | about 30 | Same page |
| `cloudfront:UpdateFunction` | Installer, per address write; Pulumi, when the program's code differs | Free | None needed | 2 | about 30, plus 2 per cloud data server install | Same page |
| `cloudfront:PublishFunction` | Installer and Pulumi, after each update | Free | None needed | 2 | about 30, plus 2 per install | Same page |
| `cloudfront:GetDistribution` | Installer, polls every 10 s until the distribution reports `Deployed` | Free | None needed | 1 per 10 s of waiting; unmeasured, about 6 to 30 (assumption 9) | about 450 | Same page |
| Pulumi refresh reads (`GetFunction`, `DescribeFunction`, `GetDistribution` and the other resources' reads) | Pulumi, every cloud data server install, as today | Free | None needed | unchanged from today | unchanged | Same page; the findings' 12,300 CloudFront control-plane events since 2026-11-25 billed nothing outside the KeyValueStore line |
| CloudFront Function invocation | The edge, every viewer request, as today | $0.10 per 1M | 2,000,000 invocations a month, always free | 1 per request; December 1 to 16 counted 46,134 in the whole account | a few thousand | Same page, section "Included in Always Free Tier" |
| Map lookup inside the function | The edge, every request | None: plain code, no store read | — | — | — | — |
| `GET /apps/<appId>/_starkeep/address` on the cloudfront.net name | Installer, once per installed web app, only in the upgrade (requirement 7) | 1 invocation and up to 3 KeyValueStore edge reads | 2,000,000 invocations and 2,000,000 KeyValueStore reads a month, always free | 1 request per web app, once per deployment | 0 | Same page |
| `cloudfront:DescribeKeyValueStore` (Pulumi refresh) and `cloudfront:DeleteKeyValueStore` (Pulumi up) | Pulumi, once, in the upgrade of a deployment that holds a store | $0.001 each | None | 2 calls, $0.002, once per deployment (F140) | 0; the rehearsal of F142 bills its own count | Same page; Terraform provider source, section "Assumptions", item 4 |
| `describe-key-value-store` and `delete-key-value-store` (teardown script) | Teardown of a deployment whose last update predates STA-409 | $0.001 each | None | 2, plus 1 failed describe per rerun after success | 0 | Same page |
| `DeleteKeyValueStore` (Pulumi destroy in the cloud data server's uninstall) | Uninstall of a deployment whose last update predates STA-409 | $0.001 | None | 1 | 0 | Same page |
| Registry reads and writes (Aurora DSQL) | Installer, per address write and per install | $8 per 1M DPUs (us-east-2) | 100,000 DPUs and 1 GB a month | 1 read of the installed apps plus the existing record write | about 30 small statements | [Aurora DSQL pricing](https://aws.amazon.com/rds/aurora/dsql/pricing/) |
| One nullable `timestamptz` column on `platform.app_registry` | The registry | storage | 1 GB a month | 8 bytes per app | — | Same DSQL page |
| IAM `PutRolePolicy` and `DeleteRolePolicy` for the temp policy, STS `AssumeRole` | Manager, per write, as today | Free | — | unchanged | unchanged | [IAM FAQ](https://aws.amazon.com/iam/faqs/): "IAM is offered at no additional charge" |
| Pulumi state file read by the teardown script | Teardown, only when the functions are already gone | S3 GET | usage-based S3, an allowed exception | 1 | 0 | The owner's cost rule |
| CloudTrail event history lookup for KeyValueStore events | The step 6 check after the tier-3 run | Free | — | — | 1 | [CloudTrail pricing](https://aws.amazon.com/cloudtrail/pricing/): event history and `lookup-events` "at no additional cost" |

The table ends in $0 for every live operation and every tier-3 run after the upgrade. The only billed items are the one-time removal of an existing store (2 calls per deployment, F140), the teardown or uninstall of a deployment that never took the update (2 calls, or 1), and the upgrade rehearsal of F142 (at most 20 calls, once, only after the owner approves).

Rejected paid items, for the record: Lambda@Edge costs $0.60 per 1M requests and has "no free tier for Lambda@Edge at this time"; CloudFront Functions network calls (`cf.fetch()`) cost $0.10 per 1M calls with no free tier listed; SSM Parameter Store's higher throughput costs $0.05 per 10,000 interactions, which the standard tier avoids ([Systems Manager pricing](https://aws.amazon.com/systems-manager/pricing/)).

## Design

### The replacement, compared

| Candidate | Cost after upgrade | One-minute bound (req. 5) | 10 KB and app cap (req. 11) | Pulumi drift | Teardown | STA-95 PR 6 per-app distributions |
| --- | --- | --- | --- | --- | --- | --- |
| A. Map in the two functions' code, registry as source (chosen) | $0 | The command waits for `Deployed` (assumption 9) | Byte cap, about 3,300 bytes for the map today (F141) | None: the program builds the map from the registry, which is always at or ahead of the live code | Nothing new: the functions already go | A per-app distribution gets its own small function with its app id built in, or a map entry per cloudfront.net name; neither needs a store |
| B. Map in code, SSM standard parameters as source | $0 (standard tier, standard throughput) | Same as A | Same as A | Same as A, but two records of one address (registry and parameter) can disagree | New: every teardown path, and `teardown-bootstrap.sh` if the path lives under the bootstrap prefix, must delete the parameters by name | Same as A |
| C. Map in code, move times only in the live code (no new column) | $0 | Same as A | Same as A | Pulumi must read the live code before each up to keep the times; a recreated function loses them | Nothing new | Same as A |
| D. KeyValueStore filled once from S3 at creation | Bills creation and every change | Seconds | 5 MB store | — | Store deletion bills | Store |
| E. Host rules at the origin (Lambda) | Lambda free tier, but every build-file request reaches the origin | Seconds | None | — | — | Workable |
| F. Lambda@Edge reading the registry or a parameter | Paid, no free tier | Seconds | None | — | — | Workable |
| G. CloudFront Functions network calls to a map in S3 | Paid, no free tier; 1 call and 1 s per invocation | Seconds | None | — | — | Workable |

- A is chosen. A keeps every request at the edge, adds no service and no resource, and needs one nullable column (A140). B saves that column but splits one fact over two stores and adds deletions to every teardown path (requirement 9). C saves the column too, but makes the live function code a database, so a recreated function or a failed read loses every drain window silently. E puts a Lambda invocation on every cached build file, against the account's concurrency limit of ten. D, F and G bill.
- The address map's encoding saves bytes: `var OWN=",dice,photos,",SHARED=",chess,",MOVED={"dice":1765900000};` as the first line of each function. An app on its own address costs its id's length plus 1 byte; a move in the last 30 days costs the id's length plus 14 bytes. The builder writes `OWN` only for an app whose recorded `own_address` equals `<appId>.<domain>` for the function's domain, so an entry that names another host still counts as no entry, as the store's equality check does today. Moves older than 30 days drop out at the next build. A cloud app id holds no comma (`CLOUD_APP_ID_RE` in `packages/admin-installer/src/iam.ts`), so the lookup `OWN.indexOf("," + id + ",") >= 0` cannot match a part of an id.
- The cap: the router reaches 10,240 bytes first. Without the store lines the router holds about 6,880 bytes, so the map gets about 3,300 bytes: at least 23 apps when every id has 63 characters and every app moved in the last 30 days, 51 such apps with no recent move, and about 360 apps with 8-character ids. The existing test that holds the router's rules under 9 KB stays, now on the code without the map, so the map keeps at least 1 KB whatever rules come later. F141 asks the owner to accept the cap and what happens at it.

### Who writes the map, and how

- Pulumi builds both functions' full code from the registry on every cloud data server install. The installer reads the registry before `pulumiUpInline` and passes the map in the program context. A first install has no registry and builds an empty map. An update whose registry read fails stops before Pulumi changes anything, because an empty map would move every app off its address.
- The installer rewrites only the data line on every address write: `GetFunction` on the DEVELOPMENT stage returns the code and its ETag; the installer reads the registry, builds the map, replaces the first line, and calls `UpdateFunction` with the ETag and then `PublishFunction`. A conflicting write (412 `PreconditionFailed`) restarts the loop from the read, up to five times, as the store's ETag loop does today. Two concurrent writers therefore both land, and the last write holds the registry's latest state, because each writer records its change in the registry before it reads the map.
- Alternative for the writer: rebuild the whole code with the installer's own builders. A newer installer would then deploy newer edge rules through an app install, ahead of the platform update. Patching the data line keeps the edge's rules at the platform's release. The patch refuses code whose first line lacks the map marker and tells the operator to update the platform.
- No drift: `pulumiUpInline` refreshes before `up`, so Pulumi's state takes the live code, and the program's code differs from it only when the registry changed. The program never reverts a newer map, because the registry is at or ahead of every live map.
- The cloud data server's address sync (`syncAllAddresses`) keeps its decisions and writes the registry with a conditional update, `UPDATE … WHERE app_id = $1 AND address_choice IS NOT DISTINCT FROM $2 AND own_address IS NOT DISTINCT FROM $3`. Zero rows updated means a concurrent move won, and the sync decides again on fresh rows, as the store's ETag does today. The sync then publishes the map once for all apps, not once per app.

### Waiting for the edge (requirement 5)

CloudFront's guide says that after a publish "all cache behaviors that are associated with that function automatically start using the newly published copy, as soon as the distributions finish deploying" ([Publish functions](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/publish-function.html)). The installer therefore waits after each publish until `GetDistribution` reports `Deployed`, polling every 10 s, for at most 20 minutes, and then reports success. The install, the address change, the domain step and the platform update wait; the uninstall publishes and does not wait, because the app is gone either way and requirement 5 names no uninstall. The cloud data server's outputs gain `distributionId`, which the installer config keeps. Assumption 9 records what step 4 measures.

### Roles and permissions

- install-infra keeps doing the address writes under a temp policy, named for the app or for `platform` as today. The policy grants `cloudfront:GetFunction`, `cloudfront:UpdateFunction` and `cloudfront:PublishFunction` on `arn:aws:cloudfront::<account>:function/<prefix>-signed-out-redirect` and `…/<prefix>-app-asset-host`, and `cloudfront:GetDistribution` on the deployment's distribution. The Service Authorization Reference lists the `function` resource type, `arn:${Partition}:cloudfront::${Account}:function/${Name}`, for all three function actions and the `distribution` type for `GetDistribution` ([Amazon CloudFront actions](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazoncloudfront.html)).
- The install-infra boundary replaces its statement `InstallInfraOwnAddressStore` with the same actions on `function/*-signed-out-redirect`, `function/*-app-asset-host` and `distribution/*`. The boundary lives in the bootstrap stack, so the release needs `starkeep update --all --bootstrap`; `starkeep update --all` already stops and names a pending bootstrap update (`docs/upgrading-to-own-addresses.md`, section "1. Update the bootstrap stack"). The step agents report this operator step through the report, never the PR body (requirement 12).
- Alternative: write the functions under the cloud data server role, whose foundational boundary already allows `cloudfront:*`, so no bootstrap update. That role would then serve every app install and address change, which no role description in `docs/data-roles-and-permissions.md` allows today, and its temp policy is the deploy's, not a narrow write's. The bootstrap update is the smaller change to the role model; STA-95 set the precedent.
- The cloud data server's temp install policy narrows `cloudfront:*KeyValueStore` to `cloudfront:DescribeKeyValueStore` and `cloudfront:DeleteKeyValueStore`, which Pulumi's refresh and delete need in the upgrade. A later release drops both once every known deployment has updated; step 4 files the ticket. No other role or policy names a KeyValueStore action (requirement 4).
- install-infra gains the power to rewrite the router function, where today it can rewrite the router's data. Only Manager can assume install-infra, and Manager is the operator's own lane. Step 5 runs the reachability pass of `docs/reachability-review-requirement.md` on the grant and states the alignment with `docs/data-roles-and-permissions.md`.

### Upgrade of a deployment that holds the store (requirements 6 to 8)

The cloud data server install knows the deployment holds the store from `ownAddressStoreArn` in the installer config, with no AWS call.

1. Before Pulumi runs, the installer lists the installed web apps from the registry and asks the edge `GET https://<cloudfrontDomain>/apps/<appId>/_starkeep/address` for each. A `drainUntil` in the future gives the move's time, `drainUntil − 30 days`. A request that fails stops the update before anything changes, with a message to run it again. The edge reads the store itself, so the upgrade makes no store API call (requirement 7).
2. The program context gets the registry's addresses merged with those move times, so the first published map already holds every open drain window (APP-LIFE-383).
3. Pulumi refreshes (1 billed `DescribeKeyValueStore`), updates both functions to the new code without the store association, publishes them, and deletes the store last (1 billed `DeleteKeyValueStore`, with the ETag the refresh wrote into state). Pulumi runs deletions after the updates, so no function still names the store when the delete runs. The Terraform provider's delete makes one call and does not poll afterwards (section "Assumptions", item 4).
4. The migrations then add the column, and the installer writes each carried move time into the registry before it writes `config.json`. A crash before that write leaves `ownAddressStoreArn` in the config, so the next run carries again. The new edge answers the same route from its map, so the second carry reads the same times.
5. The installer config drops `ownAddressStoreArn` and gains `distributionId` and the marker field that says the functions carry the map.
6. The update waits for `Deployed` and reports success.

The count per deployment is 2 billed calls, $0.002, when the update succeeds at the first try. Each rerun that fails between the refresh and the delete adds 1 call. F140's text gains this count.

A newer CLI on a deployment that still holds the store refuses web-app installs and address changes with "This cloud predates the current own addresses. Update the platform first: starkeep update --all." (APP-LIFE-384). An uninstall skips the store and leaves the app's stale entry, which the update removes with the store. Without the refusal, an install would record an address that the old edge never learns, and the next update would move the app.

### Teardown and uninstall (requirement 8)

- `scripts/teardown-cloud-data-server.sh` reads each function's `FunctionConfig.KeyValueStoreAssociations` from the `describe-function` call it already makes, before it deletes the functions. An association names the store, and the script deletes the store after the functions (describe for the ETag, then delete). With no association, the script makes no store call.
- A rerun after a partial teardown (CLOUD-SETUP-121) may find the functions gone and the store left. Then the script reads the cloud data server's Pulumi state file from the state bucket, which teardown keeps, and deletes the store only when the state lists `aws:cloudfront/keyValueStore:KeyValueStore`. A rerun after a full teardown of a never-updated deployment therefore bills 1 failed describe; a deployment updated after STA-409 never reaches a store call.
- The cloud data server's uninstall runs `pulumi destroy`, which deletes the store of a never-updated deployment with 1 call and nothing for an updated one.

## Modules touched

- `packages/admin-installer/src/builtin-programs/edge-functions.ts`: builders take the map instead of a store id; the prelude's lookups read `OWN`, `SHARED` and `MOVED`; the module comment describes the map.
- `packages/admin-installer/src/builtin-programs/edge-retired-address.ts`: `drainUntil` reads `MOVED`.
- `packages/admin-installer/src/edge-address-map.ts` (new): the map type, the build from registry rows, the data line, the size check and the cap.
- `packages/admin-installer/src/edge-address-publish.ts` (new; replaces `own-address-access.ts` and `keyValueStore()`): the patch loop, the temp policy bracket and the wait.
- `packages/admin-installer/src/own-address-sync.ts`: drops the store; `writeAppAddress`, `forgetAppAddress` and `syncAllAddresses` record in the registry and publish.
- `packages/admin-installer/src/registry.ts`, `src/dsql-migrations/` (new `0004_own_address_moved_at` and its catalog entry), `src/dsql-schema-init.ts` (the column for a new database).
- `packages/admin-installer/src/builtin-programs/cloud-data-server-program.ts`: drops `KeyValueStore`, the associations and `ownAddressStoreArn`; adds `distributionId`.
- `packages/admin-installer/src/builtin-installs.ts`, `src/operations/install-cloud-data-server.ts`: the registry read before Pulumi, the carry, the config fields, the final wait.
- `packages/admin-installer/src/orchestrator.ts`, `src/operations/install-cloud-app.ts`, `src/operations/set-cloud-app-address.ts`, `src/operations/context.ts`, `src/operations/config.ts`, `src/app-cli-config.ts`: the new writer, the guard, the override for tests.
- `packages/admin-installer/src/temp-policies.ts`, `src/iam.ts`: the function statements; the narrowed cloud data server statement.
- `packages/aws-bootstrap/src/bootstrap/install-infra-boundary.ts`: the boundary statement.
- `packages/admin-installer/package.json`: drops `@aws-sdk/client-cloudfront-keyvaluestore` and `@aws-sdk/signature-v4a`, adds `@aws-sdk/client-cloudfront` (A141).
- `scripts/teardown-cloud-data-server.sh`.
- `docs/data-roles-and-permissions.md` (sections "Permissions boundaries", "Phase 3 — App install", "An app's own address", "A browser's offline copy"), `docs/upgrading-to-own-addresses.md`.
- `scenarios/app-lifecycle.md`: APP-LIFE-384 and APP-LIFE-385 (this commit).

## Test plan

### Scenario tests

| Scenario | Cheapest tier that observes it | Test |
| --- | --- | --- |
| CLOUD-SETUP-380 | Unit, with a fake Pulumi program run and a fake edge; then the F142 rehearsal | `install-cloud-data-server.test.ts`: the update of a config holding `ownAddressStoreArn` carries the times, drops the store from the program, and leaves every app's address; the rehearsal checks the account no longer holds the store |
| CLOUD-SETUP-381 (teardown) | Unit with the stubbed AWS CLI | `teardown-cloud-data-server-script.test.ts`: an association leads to describe and delete; none leads to no store call; functions gone plus state listing the store leads to describe and delete |
| CLOUD-SETUP-381 (uninstall) | Unit | `pulumi-program.test.ts` and the uninstall test: destroy covers the store from state |
| CLOUD-SETUP-382 | Tier 3 (custom domain) | `pnpm test:aws:custom-domain` installs on a fresh stack; the run checks both functions report no `KeyValueStoreAssociations` and the stack's resources hold no `KeyValueStore`, both free reads |
| APP-LIFE-383 | Unit; then the F142 rehearsal | the carry test with a fake edge answering `drainUntil`; the edge-router test that a carried move passes the drain requests |
| APP-LIFE-384 | Unit | `install-cloud-app.test.ts` and `set-cloud-app-address.test.ts`: a config holding `ownAddressStoreArn` refuses before any change |
| APP-LIFE-385 (F141) | Unit | `edge-address-map.test.ts` and `install-cloud-app.test.ts`: an app that does not fit stays shared and the result names the reason |
| Own-address scenarios of requirement 1 (APP-LIFE-288 to APP-LIFE-317, APP-LIFE-340 to APP-LIFE-345, CLOUD-RUN-078, CLOUD-RUN-079, ACCESS-235, ACCESS-246, ACCESS-248, SITES-039) | Their existing tests | `edge-router.test.ts` evaluates the deployed string with a map instead of a fake store; the tier-3 custom-domain tests keep their retries within the wait |

### Further tests

- `edge-address-map.test.ts`: the data line for no app, one own app, a shared app, a move inside and outside 30 days; an entry naming another domain counts as none; an id that is a substring of another id does not match; the size check at the boundary.
- `edge-address-publish.test.ts`, against a fake CloudFront client: the call sequence per write (2 `GetFunction`, 2 `UpdateFunction`, 2 `PublishFunction`, `GetDistribution` until `Deployed`); a 412 restarts from the read; five conflicts fail with a message; a missing map marker refuses; the wait's timeout; no wait on uninstall.
- A static test that no file under `packages/` imports `@aws-sdk/client-cloudfront-keyvaluestore` or `cloudfront` with `cf.kvs`, and that the cloud data server program declares no `aws.cloudfront.KeyValueStore` (requirement 2).
- `temp-policy-symmetry.test.ts` and the bootstrap boundary tests: no statement names `cloudfront-keyvaluestore:*`; `cloudfront:*KeyValueStore` appears nowhere, and `DescribeKeyValueStore` and `DeleteKeyValueStore` appear only in the cloud data server's temp install policy (requirement 4).
- A fake that counts store calls during the upgrade: exactly the refresh's describe and the delete, and no data-plane call (requirement 7).
- Registry tests: the migration adds the column; the conditional update; a cluster without the column still lists apps.
- The sync's concurrency test, rewritten for the conditional registry update.
- Size: every function stays under 10 KB with a full map; the router's rules stay under 9 KB without the map.

### Tiers

- Unit (`pnpm test` in `packages/admin-installer` and `packages/aws-bootstrap`) on every commit.
- Tier 3 standard and custom domain on a fresh `sktest` stack from the branch: no store, no billed call. The run records the publish-to-`Deployed` delay of each write (assumption 9). The changes touch install, uninstall and bootstrap code, so the extended run (cold install, lifecycle, teardown) runs too.
- After the tier-3 runs, step 6 looks up CloudTrail event history for KeyValueStore events since the run started (free), and expects none.
- The F142 rehearsal, only after the owner approves.

### Removed or narrowed behaviour

No scenario on the main branch asserts the store; the scenarios state what members and operators see, which stays. These tests assert the store and change in step 4: `own-address-sync.test.ts`, `own-address-access.test.ts` (retired with its module), `edge-router.test.ts` (its `STORE` fake), `orchestrator.test.ts` (steps `write_own_address` and `forget_own_address`), `operations/install-cloud-app.test.ts`, `operations/set-cloud-app-address.test.ts`, `operations/install-cloud-data-server.test.ts` (the `ownAddressStore` override), `cloudfront-distribution.test.ts`, `pulumi-program.test.ts`, `temp-policy-symmetry.test.ts`, `teardown-cloud-data-server-script.test.ts` and `helpers/fake-aws.ts`, all under `packages/admin-installer/__tests__/`, plus the boundary test in `packages/aws-bootstrap`. Each change replaces a store assertion with the map's equivalent; none needs an owner question.

## Steps

Each step is one commit, with its tests.

1. Registry: migration `0004_own_address_moved_at`, the catalog entry, the schema for a new database, `recordOwnAddress` with the move time, the conditional update, and the map query.
2. Edge: `edge-address-map.ts`, the builders without the store, `edge-retired-address.ts`, and the edge-router and size tests.
3. Writer: `edge-address-publish.ts` with the fake CloudFront client, the temp policies, A141's package swap, and the retirement of `own-address-access.ts`.
4. Operations: `own-address-sync.ts`, the orchestrator's install and uninstall steps, `set-cloud-app-address.ts`, the guard (APP-LIFE-384) and the cap (APP-LIFE-385).
5. Cloud data server: the program, the registry read before Pulumi, the carry, the config fields, the narrowed temp policy and the final wait.
6. Bootstrap boundary, with its tests.
7. Teardown script and the cloud data server's uninstall, with the stubbed-CLI tests.
8. The static checks of requirements 2 and 4.
9. Docs: `docs/data-roles-and-permissions.md`, `docs/upgrading-to-own-addresses.md`, and the module comments of `edge-functions.ts` and `own-address-sync.ts` (requirement 12).
10. Tier 3 on `sktest`, the CloudTrail check, and the measured delay into this plan's assumption 9.

## Invariants the design touches

Core keeps no system constraints document. These rules hold the place of invariants here:

- Near-zero cost: no new paid service without the owner's approval. The price table ends in $0 after the upgrade; the billed one-time calls go to the owner as F140 and F142.
- Teardown leaves nothing behind (the profile's design rule). The design adds no resource outside Pulumi state; the teardown script still removes an old store, and reruns find it through the state file.
- The edge binds hosts to apps (`docs/data-roles-and-permissions.md`, section "An app's own address"). The map keeps the store's semantics key for key, including "an entry that names another host counts as none", and the edge-router tests evaluate the deployed string.
- The registry is ahead of the edge, never behind (the ordering comments in `set-cloud-app-address.ts` and `orchestrator.ts`). Every writer records first and builds the map from the registry.

## Assumptions

Each item names its evidence. Core keeps no system constraints document, so the plan records them here.

1. Confirmed: CloudFront's control-plane calls for functions and distributions bill nothing. The pay-as-you-go pricing page lists one API charge, the KeyValueStore line, and none for functions, distributions or their publishes; the findings' CloudTrail history shows about 12,300 CloudFront control-plane events with no charge beyond the store line.
2. Confirmed: function executions stay at $0 under 2,000,000 a month, "Included in Always Free Tier" with no 12-month limit. December 1 to 16 counted 46,134 in the whole account.
3. Confirmed by the pricing wording: the page prices "API requests", not successful ones, so a failed store call bills. The design avoids failed calls except a teardown rerun of a never-updated deployment.
4. Confirmed: control-plane store calls bill, since the line covers "any API actions not involving reads within CloudFront Functions". Pulumi's refresh of the store makes one `DescribeKeyValueStore`, and its delete makes one `DeleteKeyValueStore` with the ETag from state and polls nothing afterwards: `internal/service/cloudfront/key_value_store.go` of `hashicorp/terraform-provider-aws`, read on its main branch. The lockfile pins `@pulumi/aws` 7.55.0; step 4 checks the fake's count, and the live update's CloudTrail history shows the real one.
5. Confirmed: the pricing page lists no storage charge for a store. F140's option 2 relied on it.
6. Confirmed: SSM standard parameters cost nothing for storage and for standard-throughput API calls. Unused by the chosen design.
7. Confirmed: Lambda@Edge has no free tier.
8. Confirmed: one more nullable column and a few statements per address write stay inside DSQL's 100,000 DPUs and 1 GB a month.
9. Open: how long after `PublishFunction` the distribution reports `Deployed`, and whether the status passes through `InProgress` at all. The guide states that associated behaviors use the new copy "as soon as the distributions finish deploying". The probe did not run (section "Probes and sources for this plan"); step 4's tier-3 run logs both for every write and records them here.
10. Confirmed: CloudFront caps a function at 10 KB and does not raise the cap, and allows 100 functions per account ([CloudFront quotas](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cloudfront-limits.html), section "Quotas on CloudFront Functions").
11. Confirmed: the three function actions and `GetDistribution` take resource-level permissions by function name and distribution id (Service Authorization Reference, cited above).

## Corner conditions

Core keeps no system constraints document, so no listed corner condition applies. The cases that the design must survive end as planned tests:

- Two writers at once: the ETag loop and the conditional registry update (unit).
- A crash between the upgrade's Pulumi run and the registry write: the carry repeats from the new edge (unit).
- A rerun of a partial teardown: the state-file fallback (stubbed CLI).
- A map that would pass 10 KB: the cap (unit; F141).
- IAM propagation of the temp policy: the existing `retryingSession` wraps the function calls as it wraps the store's (unit).

## Contingencies

1. The trigger is step 4's measurement showing that `Deployed` takes more than 5 minutes per write, or that a publish never moves the distribution to `InProgress`. In the first case, the plan keeps the wait and the agent raises an owner question on the longer install; in the second, the installer waits a measured fixed delay and then checks the local edge's answer to `/_starkeep/address`.
2. The trigger is Pulumi's `DeleteKeyValueStore` failing because CloudFront still sees the store in use. The store then gets `retainOnDelete`, and the installer deletes it after `Deployed`: 3 billed calls instead of 2, and F140's count changes.
3. The trigger is a size test failing for the router's rules above 9 KB. The builder then trims indentation from the emitted code, which measured 374 bytes on the router, before any rule moves.
4. The trigger is the owner declining F142. The live update then becomes the first real run of the upgrade; the agent stops before step 7's merge and names that risk in the report.

## Owner and architecture questions

- F140, Provisional: may the update bill the store's removal? The count is now 2 calls, $0.002, per deployment.
- F141, Provisional: the byte cap on own addresses and what an app beyond it gets.
- F142, Provisional: may the tester run one billed upgrade rehearsal, at most 20 store calls ($0.02)? The run itself waits for the answer, by the permission level "The operator approves before the agent acts".
- A140, Provisional: the registry column for move times, filled once from the edge's answers.
- A141, Merge-safe: the swap of the store's SDK client for `@aws-sdk/client-cloudfront`.
