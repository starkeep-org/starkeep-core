Reviewed head: 0d4619ae092adb2aaafcdb9200cd31fb8bdf1585

# STA-409 review 3 (Reviewer C, rev-c-409)

- Branch: `fix/sta-409-own-address-cost`, PR #296 (draft).
- Scope: Reviewer B's commits aa17e759, 0974bfdd, 3bde4abc, 5f3e6bc0, 0997f604 and 38d5d52a, and, as the coordinator widened it, the implementer's 8d19f892 (the carry's answer classification) and ae31ad6c (F141's answer in the four room refusals). Other code was read only where these commits depend on it: `readOwnAddresses` and `edgeMoves`, the old edge's route on main, the callers of `publishAddressMap`, and the CLI callers of the cloud data server install.
- Mode: `write-self-code-review`, autonomous. The repository has no `skill-profiles/write-self-code-review.md`, and core keeps no system constraints document.
- Order: the code first, then `requirements.md`, `plan.md`, `decisions.md` and `owner-questions.md`, then `review-2.md`.

## Findings

1. The carry can still block or still lose a window in two cases. An edge from before the address route forwards the route's path to the app, so an app whose origin answers a 5xx or a 429 on every request stops the platform update on every rerun. The old route itself answers `drainUntil: null` when its store read throws, so a failed edge read of a moved app's time reads as no window, and members lose the drain of that app's old address. [design]
2. The carry's refusal read "…/\_starkeep/address answered 503.). Nothing was deployed…", with a stray period inside the parentheses, because the edge read's error ended in a period. [fixed]
3. The tier-3 check of CLOUD-SETUP-382 reads only the two functions' associations, while the plan's scenario table also names a read of the stack's resources, and no decision entry explained the narrower check. [fixed]

## Pipeline checks

- Packet gaps. This review covers commits, not the whole branch, so it ran no packet. Every test that the scope's scenario lines cite exists under the cited describe blocks: the carry test of 8d19f892 under CLOUD-SETUP-380, the tier-3 step of 3bde4abc under CLOUD-SETUP-382, and the three APP-LIFE-385 tests whose expected messages ae31ad6c changed.
- Removed or narrowed behaviour. ae31ad6c removes `noRoomMessage` and changes `edgeFullMessage`'s argument. No other source or test uses the old names or messages (`grep` over `packages/` and `e2e-aws*/`).
- Further tests. 8d19f892 adds the pre-route case (a 404 and an HTML 200) and the stopping case for 500, 503 and 429. Each test asserts the outcome: nothing carried and one deploy, or `INSTALL_FAILED`, no deploy and the store kept in the config.
- Decision log. The two new step 4 entries explain 8d19f892 and ae31ad6c. Neither meets a condition of section "Owner questions": the classification changes no record a member relies on beyond requirement 7, which already covers the carry, and the refusal's wording follows the owner's F141 answer. Finding 3 adds the step 6 entry for the tier-3 check.
- Owner's F141 answer. The four refusals carry the answer in intent: each says what stopped, "This limit was anticipated", "Contact the maintainer, or file an issue at https://github.com/starkeep-org/starkeep-core/issues, and the maintainers will resolve it", and "As a quick workaround, uninstall a web app". `gh repo view` shows the repository public with issues on.
- Evidence and service claims. Finding 1 rests on the old edge's code on main (`retiredAddressSource` in `edge-retired-address.ts`, whose `drainUntil` catches every store read error and returns null), not on a claim about AWS behaviour. Whether a CloudFront Function's store read ever throws for an existing key is a hypothesis.
- Cost. 3bde4abc adds `DescribeFunction` on the LIVE stage, a free CloudFront control-plane call that the price table's `DescribeFunction` row covers. 8d19f892 changes how the carry reads its HTTPS answers, and adds no request. ae31ad6c and Reviewer B's other commits add no AWS call. No commit in scope calls a KeyValueStore API.
- Strings. Every string in scope reaches the cloud operator only, in the CLI or in Admin's run output. The four refusals break the one-sentence limit of section "UI copy rules": the owner's F141 answer asks for the anticipated limit, the maintainers and the workaround, so the answer governs. The carry's refusal is an error message the operator acts on; finding 2 fixes its punctuation.
- Reachability. No commit in scope changes a credential, a role, a policy or a route.

## Question 1: problems and framing

No concerns. Review 2's finding 1, the teardown's kept windows and F141's answer each name an observable failure or an owner request.

## Question 2: functional solution

- Finding 1 (question, traced by code reading; design). 8d19f892's classification holds on an edge that has the route: on the cloudfront.net name `ownApp(host)` returns `undefined`, so the route answers a 200 with `address` for every app and never a 4xx, and a function error reaches the installer as a 5xx, which stops. Two paths remain:
  - An edge from before the route forwards `/apps/<appId>/_starkeep/address` to the app's origin. An app whose origin fails on every request, such as a broken or removed Lambda behind the gateway, answers a 502 or a 503 on every rerun, so the update never reaches the deploy, and "Run the update again" cannot help. Such an edge held no move time, so nothing needs the stop.
  - The route answers `drainUntil: null` both for an app that never moved and for a store read that throws. A throw on a moved app's key reads as no window, and the deploy then deletes the store that held the time. The installer cannot tell the two apart from the answer.

  Options: (a) read the deployed router's LIVE code with `GetFunction`, a free call already in the price table, and skip the carry when the code lacks `/_starkeep/address`, which removes the first path and the status guesswork; (b) read each null answer a second time, which narrows the second path and costs one free request per app; (c) one billed `ListKeys` call per deployment, which reads the moves exactly and needs an owner answer like F140; (d) accept both paths, since each needs an unlikely failure. Option (a) contradicts the alternative that the step 4 entry for review 2's finding 1 rejected ("check the deployed commit, which the installer cannot do from the config alone"), so the review hands the finding over. The reviewer's recommendation: (a) with (d) for the second path, because the only exact fix of the second path bills.

- No concerns with the other commits' functional changes. aa17e759 makes the teardown script clear the same config keys as the uninstall, and 0974bfdd, then ae31ad6c, give the writer's refusal the one remedy that frees room.

## Question 3: design and correctness

- The writer's refusal does not claim that nothing changed. `publishAddressMap` throws `edgeFullMessage("The edge's address map was not updated.")`, which holds in each of its three callers: the install's `write_own_address` step after the registry recorded the address, `setCloudAppAddressOp` after `recordOwnAddress`, and the platform update's post-deploy publish. The uninstall's `forget_own_address` builds a smaller map, so it cannot reach the refusal.
- The install's and the address change's refusals say "nothing changed", and both run `refuseNoRoom` before any registry write or deploy (`installCloudAppOp` before the bundle builds; `setCloudAppAddressOp` before `recordAddressChoice`). The platform deploy's refusal says "nothing was deployed", which holds: it runs in the `readOwnAddresses` callback before Pulumi deploys. `starkeep cloud domain` reaches the same refusal, and `cloud-update.ts` describes that run as the cloud data server update, so "The update stopped" stays true there.
- aa17e759's test compares the uninstall's `delete cleared.<key>` lines with the script's `STALE` list, so a key the uninstall gains later fails the test until the script clears it too.
- Finding 2 (defect, failing test before the fix). The test "stops before the deploy when the edge does not answer, and keeps the store in the config" now asserts the whole sentence, and failed on "answered 503.)." before the fix.

## Question 4: test coverage

- 3bde4abc's step describes `<prefix>-signed-out-redirect` and `<prefix>-app-asset-host` on the LIVE stage, which the edge serves, and expects `KeyValueStoreAssociations.Quantity` to be 0. A function that reads a store needs an association (the program on main declared `keyValueStoreAssociations` on both), so a function that read a store would fail the step, and a misnamed function fails on `NoSuchFunctionExists` instead of passing. The SDK's `FunctionConfig` type holds `KeyValueStoreAssociations` (`@aws-sdk/client-cloudfront` in `e2e-aws-custom-domain`). The step makes no KeyValueStore call. It has not run yet.
- Finding 3 (fixed by a decision entry). The plan's scenario table also names a read of the stack's resources. A fresh install's state holds only what the program declares, and the unit test "declares no KeyValueStore, and names the distribution whose functions carry the map" covers the program, so the decision entry records the function check as enough.
- 8d19f892's tests cover each answer class except a 200 that parses as JSON without a string `address`; `routeDrainUntil` returns null for it by reading, the same branch the HTML case takes.

## Question 5: simplicity

No concerns. `edgeFullMessage` replaces two message functions with one, and `routeDrainUntil` keeps the body check in one place.

## Question 6: scenarios

`pnpm check:scenarios` reports 2042 scenarios in 16 files and 0 errors on 0d4619ae. APP-LIFE-385 turns `confirmed` with F141's answer, and its quoted message matches the code except for the line break before "As a quick workaround", which the scenario writes as a space. CLOUD-SETUP-380 stays `unclear F140` and cites 8d19f892's test. CLOUD-SETUP-382 cites the tier-3 step, and its coverage line says why no test lists the account's stores.

## Fixed

2. The edge read's error drops its final period, so the refusal reads "…/\_starkeep/address answered 503). Nothing was deployed, and the edge keeps them. Run the update again." Options: drop the period in the inner error (chosen); strip a trailing period in the wrapper, which hides the same slip in every other inner message. Commit f31f4c8d.
3. A step 6 entry in `decisions.md` records why the function check suffices. Options: log the narrower check (chosen); add a Pulumi state read to the tier-3 harness, which repeats the unit test against its own input. Commit of this review.

## Declined

- Check all six of the stack's functions at tier 3. The four others never read a store, and `no-key-value-store.test.ts` fails on any source that reads one at the edge, so more describes would add calls without a new failure they could show.
- Rename the tier-3 step, whose title says the functions keep the address map while it asserts only the associations. The suite's own-address tests in the same block show the map serving, and a rename moves CLOUD-SETUP-382's citation for no gain.
- Write the scenario's quoted message with the line break. A Gherkin string carries no line break, and the words match.
- Unify "the maintainer" and "the maintainers" in the refusal. The owner's answer uses "the maintainer" for the contact, and the plural names who resolves it; the copy is the owner's.

## For the user

- Finding 1: an edge from before the address route still stops the platform update when an app's origin fails on every request, and the old route reads a failed store read as no window. The implementer picks among reading the deployed router's code with the free `GetFunction` (recommended, against the reason the step 4 entry gave), a second read of null answers, one billed `ListKeys` per deployment (an owner question like F140), or accepting both paths.
