# Decisions: STA-409

### STA-409 · step 1 · 2026-12-16

- Question: How soon must an address change reach members after the cloud operator's command reports success (requirement 5)?
- Alternatives: within one minute, with the command waiting when the replacement needs longer; no bound, accepting whatever the replacement's propagation takes; within five minutes.
- Choice: one minute, because the scenarios of own addresses state that the new address works once the command finishes (APP-LIFE-292, APP-LIFE-294), and the KeyValueStore met that within seconds (assumption 9). A longer bound would let a member who follows the command's closing address land on the old one. The bound decides no stored record or value.
- Cost to reverse: low, one value in the plan and in the tier-3 retries.
- Tags: cloud, own-address, timing

### STA-409 · step 1 · 2026-12-16

- Question: How do the fix's tests exercise the upgrade of a deployment that holds the old store, without creating stores that bill calls (requirement 10)?
- Alternatives: run the real upgrade once on the kept-up `sktest` stack, which already holds a store, and cover the rest with fakes; add a tier-3 run that installs the previous release and then updates it.
- Choice: the kept-up `sktest` stack, because a previous-release run creates a new store and bills about 60 calls each time, which breaks the goal the fix serves. The kept-up stack takes the real upgrade only once.
- Cost to reverse: low, a test plan choice.
- Tags: test, cloud, cost

### STA-409 · step 3 · 2026-12-16

- Question: What replaces the KeyValueStore as the edge's address map?
- Alternatives: the map in the code of the two functions that read it, built from the registry; the same map built from SSM standard parameters; the same map with move times kept only in the live code; host rules at the origin; Lambda@Edge; CloudFront Functions network calls; a store filled once from S3.
- Choice: the map in the functions' code, built from the registry, because it costs $0 after the upgrade, keeps every request at the edge, adds no service or resource, and keeps one record per address. The SSM variant splits one fact over two stores and adds teardown deletions; the origin variant puts a Lambda invocation on every build file; the other three bill (`plan.md`, section "The replacement, compared").
- Cost to reverse: medium, the edge builders, the writer and the upgrade change together.
- Tags: cloud, cost, edge

### STA-409 · step 3 · 2026-12-16

- Question: Does an address write rebuild the whole function code with the installer's builders, or replace only the map's data line in the live code?
- Alternatives: replace the data line; rebuild the whole code.
- Choice: replace the data line, because a rebuild would let a newer installer deploy newer edge rules through an app install, ahead of the platform update, while the data line changes only data.
- Cost to reverse: low, one function in the writer.
- Tags: cloud, edge

### STA-409 · step 3 · 2026-12-16

- Question: Which role writes the functions on an app install, an address change and an uninstall?
- Alternatives: install-infra under its temp policy, with a bootstrap update for its boundary; the cloud data server role, whose boundary already allows CloudFront, with no bootstrap update.
- Choice: install-infra, because it already makes these writes for the store, `docs/data-roles-and-permissions.md` describes it that way, and the cloud data server role would start serving every app install. The release needs `starkeep update --all --bootstrap`, which `update --all` already detects and names, as STA-95's release did.
- Cost to reverse: low, the temp policy's target role and one boundary statement.
- Tags: cloud, iam

### STA-409 · step 3 · 2026-12-16

- Question: Who deletes the old store during the upgrade?
- Alternatives: Pulumi, by dropping the resource from the program; Pulumi with `retainOnDelete`, and the installer deletes the store after the distribution reports `Deployed`.
- Choice: Pulumi, because it costs 2 billed calls instead of 3 and deletes in one step; contingency 2 of `plan.md` switches to the installer's delete when CloudFront refuses the delete while the store still looks in use.
- Cost to reverse: low, one resource option and one installer step.
- Tags: cloud, cost

### STA-409 · step 3 · 2026-12-16

- Question: How does the teardown script learn, without a billed call, that a deployment still holds the store?
- Alternatives: the functions' `KeyValueStoreAssociations` from the `describe-function` calls it already makes, with the Pulumi state file as the fallback when the functions are gone; the state file alone; a `describe-key-value-store` on every run.
- Choice: the associations first and the state file second, because a rerun after a partial teardown still finds a left store, and a deployment updated after STA-409 never reaches a store call. The state file alone would bill a failed describe on every rerun of a fully removed old deployment, and the describe on every run breaks requirement 8.
- Cost to reverse: low, one block of the script.
- Tags: cloud, teardown, cost

### STA-409 · step 3 · 2026-12-16

- Question: How do the commands meet the one-minute bound of requirement 5, when a published function reaches the edge only after the distribution finishes deploying?
- Alternatives: wait after each publish until `GetDistribution` reports `Deployed`, polling every 10 s for at most 20 minutes; report success at once and accept the propagation delay.
- Choice: wait, for the install, the address change, the domain step and the platform update, because requirement 5 asks the command to wait when the replacement cannot meet the bound. The uninstall does not wait, because the app is gone either way. The poll interval and the 20-minute ceiling decide no stored record.
- Cost to reverse: low, one call site per command.
- Tags: cloud, timing

### STA-409 · step 3 · 2026-12-16

- Question: How does the registry keep the store's guarantee that a concurrent address move wins over the platform's sync?
- Alternatives: a conditional update that names the choice and the address the sync read, and decides again when no row matches; a lock row in the registry.
- Choice: the conditional update, because it mirrors the store's ETag loop, needs no new table, and leaves no lock behind after a crash.
- Cost to reverse: low, one registry method.
- Tags: cloud, data

### STA-409 · step 3 · 2026-12-16

- Question: What does a newer CLI do on a deployment that still holds the old store, before its platform update?
- Alternatives: refuse web-app installs and address changes with a message to update the platform, and skip the store on an uninstall; keep writing the old store from the newer CLI; write nothing and let the update repair the addresses.
- Choice: refuse and skip (APP-LIFE-384), because writing the store bills calls, and writing nothing records addresses the old edge never learns, which the next update would then apply as moves. STA-95 already refuses the same way on a deployment that predates own addresses.
- Cost to reverse: low, one guard in two operations.
- Tags: cloud, upgrade

### STA-409 · step 4 · 2026-12-16

- Question: Where does a new database get the move column?
- Alternatives: only from migration `0004_own_address_moved_at`, which a new cluster runs after the baseline; also in the baseline's DDL in `dsql-schema-init.ts`, as the plan's module list names.
- Choice: only the migration, because the runner runs every migration on a new cluster, and the project rule forbids editing a released table's DDL in place. The plan's mention of `dsql-schema-init.ts` drops.
- Cost to reverse: low, one statement.
- Tags: data, migration

### STA-409 · step 4 · 2026-12-16

- Question: How does the registry tell a move from an app's first address, now that the store's "no entry yet" is gone?
- Alternatives: the caller passes the move's time only when the app already answered on an address (an installed web app before the install, every app an address change or the sync touches), and the registry records it only when the address changes; the registry records a move on every change of `own_address`; the writer compares the live map with the registry.
- Choice: the caller passes the time, because `own_address` is null both for a shared app and for an app with no web app yet, so a registry-only rule would open a 30-day drain window on a first install, and comparing the live map loses a move when a concurrent writer publishes first. `recordedAddress` gains `webApp` for the install's check.
- Cost to reverse: low, one parameter in three callers.
- Tags: data, own-address

### STA-409 · step 4 · 2026-12-16

- Question: How does the writer keep each function's configuration when `UpdateFunction` requires it, and which domain does it build the map for?
- Alternatives: read the configuration with `DescribeFunction` and the domain from the live code's `DOMAIN` line; pass the program's comment and runtime as shared constants, and the domain from the installer config.
- Choice: read both from the live function, because a constant or a config value can drift from what the platform deployed, and a map built for another domain would drop every own address. `DescribeFunction` is a free control-plane call; the price table gains it, and the temp policies and the boundary grant it on the two functions.
- Cost to reverse: low, one call in the writer.
- Tags: cloud, edge, cost

### STA-409 · step 4 · 2026-12-16

- Question: In which commit do the KeyValueStore client, the SigV4A signer and `own-address-access.ts` go, when the plan's step 3 retires them and step 4 still calls them?
- Alternatives: retire them in the operations commit (step 4), so every commit builds and passes; retire them in step 3 and fold steps 3 and 4 into one commit.
- Choice: the operations commit, because the merge method is rebase-only and every commit must stand alone; step 3 adds the CloudFront client beside them.
- Cost to reverse: low, the order of two commits.
- Tags: process

### STA-409 · step 4 · 2026-12-16

- Question: Which installer config field says that the edge's functions carry the address map, when the plan names `distributionId` and a separate marker field?
- Alternatives: `distributionId` alone, read as "the map" whenever the config holds no `ownAddressStoreArn`; a separate marker field beside `distributionId`.
- Choice: `distributionId` alone, because the program writes both fields in the same release and an old config can only hold the store's ARN, so a second field would carry no extra fact. `ownAddressEdge()` in `operations/edge-addresses.ts` reads the three states: map, store and none.
- Cost to reverse: low, one field and one function.
- Tags: config, own-address

### STA-409 · step 4 · 2026-12-16

- Question: What does an address write do when the edge's map has no room for the app's own address (F141)?
- Alternatives: refuse an explicit own choice before any change and keep an app that follows the default on the shared address with the message; refuse in both cases; keep the app shared in both cases.
- Choice: refuse only the explicit choice, because it matches the readiness rule of APP-LIFE-340 and APP-LIFE-341: an operator who asked for an own address learns at once, and a default never blocks an install or an update. The platform update keeps such an app shared and names it with the same message.
- Cost to reverse: low, one condition in each writer.
- Tags: own-address, ux

### STA-409 · step 4 · 2026-12-16

- Question: When does the upgrade write the carried move times into the registry, when the plan's section "Upgrade of a deployment that holds the store" writes them after Pulumi?
- Alternatives: before Pulumi, right after the early migrations add the column, through the same callback that reads the map's rows; after Pulumi, as the plan says, with the times held in memory meanwhile.
- Choice: before Pulumi, because the cloud database's migrations of an existing cluster run before the deploy (STA-295), so the column exists already, and the program then reads one source. `recordCarriedMove` writes only a later time, so a rerun after a failed deploy repeats the carry with the same result, and the config keeps `ownAddressStoreArn` until the deploy succeeds.
- Cost to reverse: low, the order of two calls.
- Tags: upgrade, own-address

### STA-409 · step 4 · 2026-12-16

- Question: What does the map read do when `starkeep update --platform` runs its first install with `stopBeforeBreaking` on a cloud from before the ledger, whose registry may sit under an older name?
- Alternatives: deploy an empty map for that first install, which the second install of the same command rebuilds from the registry; stop the update, as for any other failed read.
- Choice: the empty map, because the first install holds the cloud anyway (MIGRATE-021) and the second install follows in the same command, while a refusal would block the only upgrade path of such a cloud (CLOUD-SETUP-228). Every other failed read stops the update before the deploy.
- Cost to reverse: low, one condition.
- Tags: upgrade, own-address

### STA-409 · step 4 · 2026-12-16

- Question: How do the unit tests check requirement 7's count of store calls, when the plan names a fake that counts the refresh's describe and the delete?
- Alternatives: unit tests show that the installer makes no store call (the carry reads the edge's route, the fake CloudFront client refuses any other command) and that the program declares no store, and the tier-3 CloudTrail check of plan step 10 counts Pulumi's calls; a fake Pulumi engine that replays the provider's refresh and delete.
- Choice: the first, because Pulumi's refresh and delete happen inside the engine and the AWS provider, which unit tests replace with mocks, so a fake engine would count only what the fake itself does. Assumption 4 of the plan holds the provider's source reading, and step 10 measures the real count.
- Cost to reverse: low, one test.
- Tags: test, cost

### STA-409 · step 4 · 2026-12-16

- Question: How does the cloud data server's temp install policy name the two store actions the upgrade needs, when it sits near IAM's inline-policy size limit?
- Alternatives: one pattern, `cloudfront:De*KeyValueStore`, which matches `DescribeKeyValueStore` and `DeleteKeyValueStore` and no other CloudFront action; the two action names, which push the policy past the limit for the longest prefix with a 240-character domain (`cds-inline-policy-size.test.ts`).
- Choice: the pattern, because it grants exactly the two actions in the length of the pattern it replaces. Step 8's static check pins what the pattern matches.
- Cost to reverse: low, one line.
- Tags: iam, cost

### STA-409 · step 4 · 2026-12-16

- Question: May the cloud data server's temp install policy keep `cloudfront:ListKeyValueStores`, which its read wildcard `cloudfront:List*` covers, when requirement 4 allows only the describe and the delete?
- Alternatives: keep the wildcard and pin the action in `no-key-value-store.test.ts`; replace the wildcard with the list actions Pulumi needs; add a deny statement for the action.
- Choice: keep the wildcard, because no code calls the action, and the policy sits exactly at IAM's 10,240-character quota for the longest prefix and a 240-character domain, so either narrower grant would shorten the longest custom domain the install accepts. The later release that drops the two store actions (the ticket in this step's report) can revisit it.
- Cost to reverse: low, one pattern, at the price of domain length.
- Tags: iam, cost

### STA-409 · step 5 · 2026-12-16

- Question: How does the platform update keep an address that an install or an address change publishes while the update's Pulumi deploy runs, when Pulumi builds the map from rows it read before the deploy?
- Alternatives: publish the map from the registry after every deploy, and let the writer skip a function whose development and live code already carry the map; publish only when the sync moved an app, and leave a concurrent change to the next write; hold a lock in the registry across the deploy.
- Choice: publish after every deploy with the skip, because the registry holds every change, the extra calls are free CloudFront reads, and an unchanged map deploys nothing. The second option leaves an app off its recorded address until some later write, and a lock adds a table and a crash path for a case one publish settles.
- Cost to reverse: low, one argument in the sync and one branch in the writer.
- Tags: cloud, edge, concurrency

### STA-409 · step 4 · 2026-12-16

- Question: How does the update keep the open drain windows of a store-holding cloud whose first install stops before the registry's upgrade, so that the registry cannot record them before Pulumi deletes the store (finding 4 of review 1)?
- Alternatives: read the windows from the old edge before every deploy of a store-holding cloud, keep them in the installer's `config.json` until an install records them in the registry, and stop the update before the deploy when the edge read fails; refuse the update of a store-holding cloud whose registry cannot record the windows, which would leave a cloud from before the upgrade flag unable to update until its windows close; keep the store through the first install, which needs the store resource back in the program.
- Choice: the first, because it depends on no release of the deployed code: the app ids come from the registry in whichever layout it holds (`recorded-apps.ts`), the edge read is a free HTTPS request, and the windows survive a first install that stops before the upgrade, a deploy that fails after deleting the store, and a rerun. The registry's conditional write keeps the later time, so a second read or record changes nothing.
- Cost to reverse: low, one config field and two functions in `install-cloud-data-server.ts`.
- Tags: cloud, upgrade, migration

### STA-409 · step 4 · 2026-12-16

- Question: How does every path that grows the edge's address map stay under the 10 KB cap, when the room check covered only a move onto an own address (finding 5 of review 1)?
- Alternatives: keep room for every web app's entry and a move at the one step that adds a web app, its install, and check the same room before every platform deploy under the deploy's domain, so that no move, domain removal or sync after a deploy can overflow; check each path where it grows the map, which leaves a domain removal's moves to fail after the deploy; drop the oldest moves from the map when it runs full, which loses drain windows.
- Choice: the first, because a shared entry costs the same bytes as an own one, so the old fallback to the shared address saved no room, and the reserve turns every later step into one that always fits. The cost is the room: about 110 apps with 8-character ids in place of about 360, and still at least 23 with 63-character ids. An install beyond the room stops before it changes anything, whatever address it asks for, and F141's text now says so. The address change keeps the same check as a guard for a registry from before the reserve. The sync's own room check goes, since the deploy's check covers it.
- Cost to reverse: low, one function in `edge-address-map.ts` and its three callers.
- Tags: edge, cost, ux

### STA-409 · step 4 · 2026-12-16

- Question: How does the carry tell an edge without the address route from a failure that may hide a drain window (finding 1 of review 2)?
- Alternatives: treat a 4xx answer other than 429, or a 200 whose body is not the route's JSON (an object with a string `address`), as no window for that app, and stop on a 5xx, a 429 or a network error; stop on every non-ok answer, which leaves a cloud from before the route on the billed store with no way forward; check the deployed commit, which the installer cannot do from the config alone.
- Choice: the first, the coordinator's recommendation with 429 added to the stopping answers, because CloudFront answers 429 when it throttles, which says nothing about the route. An edge from before the route never held a move time, since move times arrived with it, so carrying nothing loses nothing.
- Cost to reverse: low, one condition in `edgeMoves`.
- Tags: cloud, upgrade

### STA-409 · step 4 · 2026-12-16

- Question: How do the four refusals of the edge's room carry the owner's F141 answer, when the writer's refusal can come after the registry recorded a change?
- Alternatives: one helper, `edgeFullMessage(refused)`, whose first sentence each caller writes to say what stopped and what changed, followed by the same fixed text with the anticipated limit, the issues link and the workaround; one fixed message for all four, which would claim that nothing changed after the registry did.
- Choice: the helper, because the shared text stays identical in all four while each first sentence stays true: the install and the address change say that nothing changed, the platform deploy that nothing was deployed, and the writer that the edge's address map was not updated.
- Cost to reverse: low, one function and four call sites.
- Tags: ux, edge

### STA-409 · step 6 · 2026-12-16

- Question: Does the tier-3 check of CLOUD-SETUP-382 also read the stack's resources for a KeyValueStore, as the plan's scenario table says, or only the two functions' associations (commit 3bde4abc)?
- Alternatives: describe the two functions and expect no store association, and rely on the unit test "declares no KeyValueStore, and names the distribution whose functions carry the map" in `cloudfront-distribution.test.ts` for the program; add a read of the stack's Pulumi state from the state bucket, which needs a new harness helper; list the account's stores, which bills every call.
- Choice: the first. A fresh install's state holds only what the program declares, and the unit test already shows the program declares no store, so a state read would repeat that test against a copy of its own input. The function check reads the deployed result, which the unit test cannot, and a function that reads a store needs an association (the program on main declared `keyValueStoreAssociations` on both functions).
- Cost to reverse: low, one tier-3 step and a harness helper.
- Tags: test, cost

### STA-409 · step 6 · 2026-12-16 — review 3's open finding becomes F143

- Question: Should review 3's design finding 1 (the carry's two weak paths on an edge without the address route) go back to the implementer for a fourth change to the carry, or to the owner?
- Alternatives: Send it to the implementer with option 2 (read the router's code with `GetFunction`), and order a fourth review; or file it as Provisional owner question F143 and proceed to step 7.
- Choice: F143, Provisional, recommending option 1. Section "Step 6: Second and third reviews" of the coordinator skill sends findings still open after the last review to the owner, so the loop ends. Both paths need a rare cloud state, and the first has an operator workaround.
- Cost to reverse: Low. Option 2 changes one function of the carry and its tests before merge.
- Tags: process, owner-question

### STA-409 · step 4 · 2026-12-16

- Question: How does an address write know that the edge serves the new map, when the tier-3 run showed that a function's publish leaves the distribution `Deployed` (assumption 9, contingency 1, second case)?
- Alternatives: both functions answer the map's version, a 32-bit hash of `OWN`, `SHARED` and `MOVED`, and the installer polls the nearest edge on the cloudfront.net name until each answer matches the version of the function's live code; poll the address route of the written app, whose answer shows an own-address change only on a deployment with a domain and never shows a shared entry or an uninstall; return the whole map at the edge, which would list a deployment's apps to anyone.
- Choice: the version, because it covers every write on every deployment, names no app, and costs about 300 bytes of the 10 KB, with the room for 23 apps of 63 characters intact. The wait polls every 2 s with no fixed delay first, since the edge served most maps 2 to 6 s after the command's success. It gives up after 2 minutes, more than twice the slowest observed 46 s, and then fails with a message that the change is recorded and reaches members once the edge serves it. It compares against the live code, which it rereads each round, so a newer map from a concurrent writer counts. A failed request counts as not served yet. The `GetDistribution` call goes, and with it install-infra's grant to read the distribution's configuration and the origin's secret header in it.
- Cost to reverse: low, the wait function, two edge lines and two policy statements.
- Tags: edge, cost, iam

### STA-409 · step 6 · 2026-12-16 — review 4's open finding becomes F144

- Question: Should review 4's design finding 8 (requirement 5's one-minute promise is proven only at the nearest edge location) go back for code, or to the owner?
- Alternatives: Restate requirement 5 now as a coordinator decision; add a fixed delay in code and order a fifth review; or file a Provisional owner question and proceed to step 7.
- Choice: F144, Provisional, recommending the restatement. The finding narrows a promise to members, so the owner sees it, and section "Step 6: Second and third reviews" of the coordinator skill ends the review loop with an owner question. The shipper applies the recommended restatement to requirement 5 and the docs.
- Cost to reverse: Low. Option 2 adds one constant and one wait to the writer.
- Tags: process, owner-question

### STA-409 · step 7 · 2026-12-17 — no review for three commits after review 4

- Question: Do f96cef86, e6633c62 and b037e8a2, which landed after review 4, need a fifth review?
- Alternatives: order a short review of the three commits; exempt each by section "Reviews: judgment over ritual" of the coordinator skill.
- Choice: exempt each. f96cef86 changes documents and one code comment only, applying F144's recommended restatement, and changes no logic. e6633c62 changes three test expectations that failed on f96cef86 and pass in the full integration tier on e6633c62 (277/0), which the second bullet covers. b037e8a2 holds only run records, scenario marks and state.
- Cost to reverse: low, one short review.
- Tags: process, review

- Review exemption: f96cef866aaf — documents and one code comment only, no logic changed; by the first bullet's judgment that documentation changes need no review
- Review exemption: e6633c62e404 — a small test fix outside the review chain: the three tests failed before the fix on f96cef86 and the full integration tier passes after it (277/0); second bullet
- Review exemption: b037e8a24c70 — run records, scenario marks and state only; no code or test changed; by the first bullet's judgment that non-logic changes need no review

### STA-409 · step 7 · 2026-12-17 — local CI checks without the exchange-round model and the example-app jobs

- Question: Must the shipper's local CI checks on the final commit include the CI jobs `exchange-round-model`, `example-tier-2` and `example-copied-out`?
- Alternatives: run all three locally, which needs a downloaded `tla2tools.jar` and a separate example-app install; leave them to the hosted run of the merge gate.
- Choice: leave them to the hosted run. The branch changes no file under `specs/exchange-round/` and no file under `example-app/`, and the example app builds from published packages, so none of the three jobs reads a changed file. Every other job ran locally on 8f517e5f and passed: tier 1 (changeset status, format, scenarios, icons, the vendor check, lint and typecheck), unit 6812/0/0, integration 1179/0/0, browser 387/0/1 (Chromium and Firefox) and tier 2 45/0/0.
- Cost to reverse: low, three runs.
- Tags: process, ci
- Review exemption: 3632a0ec6f51 — run records, scenario marks, test states, state and one decision entry only; no code or test changed; by the first bullet's judgment that non-logic changes need no review
