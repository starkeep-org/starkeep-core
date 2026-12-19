Reviewed head: 91ce57fbeb6aa68207ae75028b08f57a31f435ec

# STA-353 review 5 (Reviewer E, rev-e-353)

Reviewer E reviewed the two product-code fixes that step 7's test tiers found: 3d38acc7, which shortens the admin-web test domain of CLOUD-SETUP-089, and 892b9816, which adds the gateway route for a device's notice ticket. The review used the `write-self-code-review` skill in autonomous mode with the pipeline checks, and made no fix commit.

## Problems found

1. A cloud operator whose deployment combines a stack prefix of 10 or more characters with a custom domain longer than the new cap cannot update, change the domain, clear the domain or uninstall the cloud data server. Each of those installs names the existing domain, and the notice grants leave too little room for it in the role's inline-policy quota. The refusal comes before any change. The test fix in 3d38acc7 is correct, and the consequence belongs to the decision behind it.

## Checks

- `npx vitest run --project unit --maxWorkers=2 __tests__/cloud-data-server-push.test.ts` in `packages/admin-installer` on 91ce57fb printed "Tests 10 passed (10)".
- The same run with the push-ticket route disabled (`if (false && ctx.push)`, reverted after the run) printed "Tests 1 failed | 9 passed (10)". The failed test was "routes a device's ticket request through the gateway to the broker (ACCESS-411)".
- `npx vitest run --maxWorkers=2 __tests__/custom-domain-route.test.ts` in `apps/admin-web` on 91ce57fb printed "Tests 24 passed (24)".
- `pnpm check:scenarios` on 91ce57fb printed "2079 scenarios in 16 files; 0 errors."
- A scratch script called `customDomainPolicyFits` and `cloudDataServerInlinePolicySize` of `packages/admin-installer/src/iam.ts`, on 91ce57fb and on a copy of `iam.ts` and `temp-policies.ts` from origin/main 82f66c25. The table in section "Question 3: design and correctness" holds its output.

## Brief points

- The shortened domain still tests CLOUD-SETUP-089. The test sets a 172-character domain as the attached one, asks for a second 172-character domain, and asserts the 400 answer, the "does not fit beside" message that names the attached domain, and that nothing is saved. The scenario's refusal and its "choose a shorter one" outcome stay covered, as before, and the `# Coverage:` line already names what no test checks.
- A real operator's long domain now fails the quota in a narrow case. The test change is no product defect, because the cap follows decision "The custom domain cap drops to fit the IoT grants". The decision judged new domains only, and an existing deployment above the new cap loses every install path. Owner question F170 asks for the answer, with scope Merge-safe.
- The new route matches the handler's other member routes. `POST /apps/{appId}/mobile/keys`, `POST /apps/{appId}/browser/keys`, `GET /apps/{appId}/deployment/settings` and the `data`, `files` and `sync` proxies carry no gateway authorizer either, and the handler admits each caller through its own branch. The ticket branch in `api-handler.ts` answers 403 to a caller without a device credential, and 404 when the deployment sends no notices.
- A deployment without notices gets no route: the program declares the route only under `ctx.push`, and the test "the cloud data server program without the push capability (SYNC-408)" asserts the route's absence.
- A later update without notices removes the route. Pulumi deletes a resource that the program no longer declares, and no other resource depends on `route-push-ticket`: the stage depends only on the OAuth routes, and `autoDeploy` publishes the deletion. This point rests on code reading, not on a run.
- The program test fails without the route, as section "Checks" shows.
- No other route that the handler answers lacks a gateway route. Section "Route coverage" lists the comparison. This rests on code reading; the general route-coverage test is a ticket request in the report.
- SYNC-409 and SYNC-410 stay unchanged. `# Out of scope:` records that the owner left a behaviour out of scope, and the owner wants both behaviours in slice B of this ticket. `# Check after merge:` records a behaviour that only a live run after the merge can show, and slice B tests both with browser tests before its own merge (plan step B3). The merge gate's rule conflicts with the slice plan, and process issue https://github.com/amkoller/skills/issues/176 proposes the change.

## Reachability

| Capability                                                                        | Where it lives                                                                                   | Least-authenticated reachable caller                                                                                                                                   |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Issues a notice ticket through the gateway route `POST /apps/{appId}/push/ticket` | `cloud-data-server-program.ts` (`route-push-ticket`), then the ticket branch of `api-handler.ts` | unchanged from `review-1.md`, section "Reachability": a holder of a member's device, mobile or browser credential; an anonymous caller reaches the Lambda and gets 403 |

The route adds an entry to the gateway, not a new credential. Before 892b9816 the gateway answered 404 itself, so the earlier tables described the intended reach, which the route now makes real.

## Route coverage

The handler answers these paths, and the gateway declares a route for each:

- `GET /health`, `GET /auth/config` and the five sign-in routes.
- `GET /.well-known/oauth-authorization-server` and the protected resource metadata under `/.well-known/oauth-protected-resource/apps/{appId}/{path+}`.
- The connect routes of `isConnectRoute`: six `GET` paths, four `POST` paths, `POST /connections/{id}/revoke`, and `POST /connections/jobs/{id}/revoke` and `/schedule`.
- `GET /public-shares/{linkToken}/items` and `GET /public-shares/{linkToken}/file/{fileName}`.
- Under `/apps/{appId}`: `GET /health`, `GET /deployment/settings`, `POST /push/ticket` (with notices), `POST /mobile/keys`, `POST /browser/keys`, `GET /jobs`, `POST /jobs/{name}/run`, `/vault` and `/vault/{proxy+}`, `/_starkeep/{proxy+}`, and the `data`, `files`, `sync` and `app-data` proxies.

## Question 1: problems and framing

No concerns. Each commit fixes the failure its tier showed, at the layer that owns it: the test's input for the unit failure, and the program's route table for the tier-3 404.

## Question 2: functional solution

1. Question, T4 and T5 by row P1 (upgrade path and resource bounds). Decision "The custom domain cap drops to fit the IoT grants" settled a question that meets a condition of section "Owner questions": the answer changes what an existing operator can do, beyond what the request implies. Owner question F170 replaces it for the existing-deployment case.

## Question 3: design and correctness

1. Question, T4 (upgrade path). `installCloudDataServer` and `uninstallCloudDataServer` in `builtin-installs.ts` call `assertCustomDomainPolicyFits` with `customDomainsInPlay(config)`, which names the current, previous, attempted and held domains. The notice grants in `buildBrokerPowerPolicy` and `buildTempInstallCloudDataServerPolicy` apply to every deployment, with or without the bootstrap's push capability. For an existing deployment above the new cap, every update, domain change, domain removal and uninstall therefore refuses, and `customDomainSetRefusal` in `custom-domain.ts` refuses a change to a short domain while the old one stays in play. A test would show it: `installCloudDataServer` with a 16-character prefix and an attached 200-character domain. No such test exists, because the intended behaviour waits on F170.

The scratch script measured the longest custom domain that fits, in region us-east-2:

| Stack prefix                           | Longest single domain, main | Longest single domain, branch | Longest attached domain beside an 18-character new one, main | Same, branch |
| -------------------------------------- | --------------------------- | ----------------------------- | ------------------------------------------------------------ | ------------ |
| 2 characters                           | 253                         | 253                           | 253                                                          | 253          |
| 8 characters (`starkeep`, the default) | 253                         | 253                           | 253                                                          | 238          |
| 16 characters (the maximum)            | 245                         | 188                           | 221                                                          | 164          |

On the branch, the longest single domain is 253 up to a 9-character prefix, then 244, 234, 225, 216, 206, 197 and 188 for prefixes of 10 to 16 characters. Region ap-southeast-2 lowers each figure by 5.

The route in 892b9816 raises no design concern. The route key reuses `PUSH_TICKET_ROUTE`, the integration is the broker's, and API Gateway prefers the non-greedy key over an app's own `{proxy+}` route.

## Question 4: test coverage

No concerns. The new program test fails without the route and passes with it, and the absence assertion guards the deployment without notices. The admin-web test asserts the refusal's status, its message and the unsaved config.

## Question 5: simplicity

No concerns. Each fix adds the least code its failure needs.

## Question 6: scenarios

No concerns in the two commits. ACCESS-411 cites the new program test, and CLOUD-SETUP-089's result mark comes from the unit run. SYNC-409 and SYNC-410 stay as section "Brief points" describes.

## Findings

1. An existing deployment with a stack prefix of 10 or more characters and a custom domain above the new cap can no longer update, change or clear the domain, or uninstall, because the notice grants leave no room for the domain in the role's policy quota. [owner]

## Fixed

None.

## Declined

None.

## For the user

- Owner question F170 in `owner-questions.md`, scope Merge-safe, recommends keeping the lower cap.
