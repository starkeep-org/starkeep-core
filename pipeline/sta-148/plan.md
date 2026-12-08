# STA-148 implementation plan: a cost source without the legacy report

Written 2026-12-07 by the planner of step 3, on `feat/sta-148-cost-source` at `2f7ef65a` (main `3e5cfff8`). Inputs: ~/projects/starkeep/starkeep-core-sta-148/pipeline/sta-148/requirements.md (23 requirements, 4 slices), ~/projects/starkeep/starkeep-core-sta-148/pipeline/sta-148/cost-source-options.md, ~/projects/starkeep/starkeep-core-sta-148/pipeline/sta-148/owner-questions.md, ~/projects/starkeep/starkeep-core-sta-148/pipeline/sta-148/decisions.md, and the scenarios in `scenarios/cloud-runtime.md` (sections "Costs" and "Costs from the terminal") and `scenarios/cloud-setup.md` (section "The cost report").

## Problems this plan solves

1. A deploy into an `aws signup` project account fails, because every deploy creates a legacy cost report that the account denies.
2. A project-account operator has no cost view, because Data Exports is denied too.
3. A plain-account operator must keep the free report where the account allows it.
4. Existing deployments must update in place and keep their report, bucket and files.
5. Turning the report on in an account that denies it must not leave a deploy failed halfway.
6. The live admin-app role cannot call Cost Explorer, so the new path fails until a bootstrap update.
7. Uncached Cost Explorer requests cost more than a small deployment's own bill.
8. A plain account where nobody opened Cost Explorer answers with an error the operator cannot act on.

## Probes run for this plan

All probes ran on 2026-12-07 at about 14:15 local time, in the operator's default AWS profile (an IAM user in the plain account that holds the live deployment `starkeep`). None wrote anything. Account IDs stay out of this document.

1. `aws cur describe-report-definitions --region us-east-1`: exit 0. The account holds six report definitions, one per deployment (`sktest-billing`, `starkeep-billing`, `sk95-billing`, `sk112-billing`, `sk95j-billing`, `sk112p-billing`), each with `ReportStatus.lastStatus: SUCCESS`. The API takes no name filter, so a reader lists every deployment's report and picks `<prefix>-billing`. Every existing deployment therefore holds its report, which confirms the default of requirement 7.
2. `aws cur describe-report-definitions --region us-east-2`: "Could not connect to the endpoint URL". The report service answers only in `us-east-1`, so every client of the check pins that region.
3. `aws iam simulate-principal-policy` for `starkeep-app-admin-role`, `starkeep-manager-role` and `starkeep-app-cloud-data-server-role`, actions `cur:DescribeReportDefinitions`, `ce:GetCostAndUsage`, `cur:PutReportDefinition`: `implicitDeny` for all nine pairs. No standing role can read the report definitions or Cost Explorer today; the cloud-data-server role holds its report grants only while an install attaches the temp policy.
4. `aws iam simulate-principal-policy` for `starkeep-app-cloud-data-server-role`, actions `s3:ListBucket` and `s3:DeleteBucket` on the live billing bucket: `implicitDeny` for both. The billing bucket's list and delete grants also exist only during an install.
5. `aws ce get-cost-and-usage --region us-east-1 --time-period Start=2025-11-01,End=2025-12-01 --granularity MONTHLY --metrics UnblendedCost --group-by Type=DIMENSION,Key=SERVICE --filter '{"Not":{"Dimensions":{"Key":"RECORD_TYPE","Values":["Tax","Credit","Refund","RIFee","SavingsPlanRecurringFee"]}}}'` ($0.01; the only paid call): exit 0, one period, `Estimated: false`, four service groups (`AWS Lambda`, `AWS Secrets Manager`, `Amazon API Gateway`, `AmazonCloudWatch`), no `NextPageToken`. A month 13 months before the current one answers, so requirement 17's range holds in a plain account with default settings.

Spec-step probes 6 and 7 in `cost-source-options.md` (section "Probes run on 2026-12-07") already confirmed the request shape for the current month, the record-type filter and that a request with an `End` in the future succeeds.

Behaviour that only an `aws signup` project account can show stays unprobed. Section "Contingencies" names each such assumption with its trigger, and section "New items for the STA-149 live check" lists the checks.

## Design

### Overview

The deploy declares the report, the billing bucket and its policy only when the deployment's switch is on. The switch's state is the deploy's own Pulumi state: a deployment whose state holds the report definition is on, and every update keeps that state unless the operator passes `on` or `off`. The cost readers learn the state from AWS: the report definition `<prefix>-billing` exists or it does not. With the report on, the readers read the report as today. With the report off, they read a shared six-hour cache and ask Cost Explorer only on request. The admin-app role gains `ce:GetCostAndUsage` and `cur:DescribeReportDefinitions`.

### Where the switch's state lives

- Chosen: the deploy's Pulumi state for installs, and the report definition's existence in AWS for readers. An install reads its state snapshot in the existing `preflight` hook of `pulumiUpInline` (`packages/admin-installer/src/compute-stack.ts`) and treats the deployment as on when the snapshot holds the URN `aws:cur/reportDefinition:ReportDefinition::<prefix>-billing`. The readers call `cur:DescribeReportDefinitions` in `us-east-1` with the admin's credentials and look for `<prefix>-billing`.
- Alternative: an SSM parameter under `/<prefix>/platform/`, written by Manager after each install, as the deploy record in `packages/admin-installer/src/deployed-source.ts` does. The parameter is one more resource outside Pulumi state, so every teardown path would need to remove it (design rule 1), and it can drift from AWS after a failed run.
- Alternative: a `costReport` field in `~/.starkeep/config.json`, as the custom domain keeps. A second computer that picked up the deployment has no field until its own first install, and requirement 6 makes the state belong to the deployment.
- Reason: both chosen sources describe the deployment itself, need no new stored value and no teardown work, and agree with each other except while an update runs. Requirement 7's default falls out with no code: every deployment so far holds the report in its state (probe 1). A failed attempt to turn the report on leaves no report, so the switch reads off, as requirement 5 asks.

### Which principal checks whether the account allows the report

- Chosen: the admin-app role, with a new grant of `cur:DescribeReportDefinitions` on `"*"`. The check runs in milliseconds before anything changes, in the CLI, in admin-web's switch and inside the install operation. The same call tells the readers whether the report is on, so one grant serves requirements 4, 11 and 12.
- Alternative: the cloud-data-server role under its temp install policy, which already holds the action (probe 3 shows the standing role does not). The check would run only inside an install, after the temp policy is attached and IAM propagates for up to 60 seconds, so CLOUD-SETUP-203's "no update runs" would read as an update that starts and stops.
- Alternative: the Manager role. Manager would need the same new grant, and Manager is the role that provisions, so a billing read there widens the wrong role.
- Reason: the grant is a read of billing metadata that the admin already reads in the billing bucket, and requirement 23 allows one added grant with a reachability pass (section "Reachability pass").

The check classifies the answer:

- The definition `<prefix>-billing` exists: on.
- The call succeeds without it: off, and the account allows the report.
- AccessDenied whose message names a service control policy or a resource control policy: off, and the account does not allow the report.
- AccessDenied whose message names an identity-based policy: the bootstrap predates the grant. The readers then fall back to the billing bucket's existence (`s3:ListBucket`, which the admin-app role holds): a bucket means the report path, as for every deployment before this version. The switch refuses to change anything and names `starkeep update --platform --bootstrap`.
- Any other AccessDenied: off, and the account does not allow the report, so no update starts on an unclear answer.

### What the deploy keeps when the report goes off

- Chosen: the program keeps declaring the billing bucket and its policy, unchanged, while the report is off and the bucket holds at least one object, and drops only the report definition. Pulumi then deletes the report and leaves the bucket, its policy and its files alone.
- Alternative: drop the bucket and policy from Pulumi state before the update (export the state, remove the two URNs, import it), as requirement 8 first worded it. Turning the report on again would then need a Pulumi import of the bucket, whose inputs must match exactly (an ephemeral stack's `forceDestroy` does not), the orphan cleaner in `builtin-installs.ts` would try to delete the kept bucket on every update, and uninstall would need new code to empty and delete a bucket outside Pulumi.
- Reason: the operator sees the same result (no report, the bucket and files stay, CLOUD-SETUP-204), while turning the report on again (requirement 9) becomes one added resource, and uninstall and the teardown script remove the bucket exactly as today (requirement 10). The deploy edits no state by hand. Requirement 8's wording changed in this step's commit, and decisions.md records the change.

The rule "the bucket holds at least one object" separates a working report's bucket from a failed attempt's. AWS writes a test object when it creates a report, so every bucket that ever served a report holds one; a bucket whose report creation was refused stays empty, and the next update with the report off deletes it (requirement 5). The install checks with `ListObjectsV2` (`MaxKeys: 1`) under the cloud-data-server role's temp policy, which grants `s3:ListBucket` on the billing bucket. When the check itself fails, the install keeps the bucket, because a kept empty bucket costs nothing and a deleted one cannot come back.

### How a run resolves the switch

1. The operation `install-cloud-data-server` gains the input `costReport?: "on" | "off"`. `starkeep cloud cost report on|off` and admin-web's switch pass it; every other caller (`starkeep update --platform`, Redeploy, setup, the second computer) passes nothing.
2. When the input names a value, the operation first runs the account check with the admin lane's credentials, before the deploy guard and before any IAM change. `on` in an account that refuses the report ends the run with "This AWS account does not allow cost reports." and code `COST_REPORT_DENIED`. Either value on a bootstrap without the grant ends the run with a message that starts "This deployment's bootstrap predates" and names `starkeep update --platform --bootstrap` (decision "Does turning the report off need the bootstrap's Cost Explorer read first?").
3. The install's `preflight` hook reads the state snapshot: the report's URN, the bucket's URN. The effective switch is the input, or else the snapshot's report. When the switch is off and the snapshot holds the bucket, the hook runs the object check above. The hook writes `costReport` and `keepBillingBucket` into the program's context before `up` runs the program.
4. The orphan cleaner's billing-bucket and report candidates run only when the switch is on, because they exist to clear the way for a create. With the switch off, the report candidate would call `DeleteReportDefinition` on every update, which a project account denies and logs.
5. When `up` fails and the error names `cur:PutReportDefinition` with an AccessDenied, the operation rethrows it as `COST_REPORT_DENIED` with the same sentence, so CLOUD-SETUP-205 reads the same as CLOUD-SETUP-203.

The program's declarations stay byte-for-byte the same when the switch is on, so a deployment that updates with the report on sees no change to the three resources (requirement 7). The output `billingBucketName` becomes optional.

### Cost Explorer reader, cache and request bound

- `packages/operator/src/cost-explorer.ts` asks `GetCostAndUsage` with the request of probe 5: one month, `MONTHLY`, `UnblendedCost`, grouped by `SERVICE`, with the record-type filter. It follows `NextPageToken` up to three pages and fails above that, because each page is a paid request; no probe has seen a second page.
- A month in the future, or more than 13 months before the current one, answers "No cost data for <month>." without a request.
- One shared function labels and orders rows for both sources: Lambda, S3 and Aurora DSQL get their short labels (`AWSLambda`, `AmazonS3`, `AuroraDSQL` and `AmazonAuroraDSQL` from the report; `AWS Lambda`, `Amazon Simple Storage Service`, `Aurora DSQL` from Cost Explorer), and every other service keeps the source's own name (F32 option 1). The report's `AuroraDSQL` mapping fixes defect STA-165. The function keeps today's zero filter, because Q9 and Q10 stay open and the requirements leave that behaviour as it stands.
- The cache is one file, `~/.starkeep/cost-explorer-cache.json`, mode 0600, written through a temporary file and a rename. Each entry is keyed by AWS account and month and holds the rows and the time of the request. An entry under six hours old serves every read. Each write drops expired entries. A file that does not parse counts as empty. An entry stamped in the future counts as expired.
- The request bound: a request runs only under the lock `cost-explorer` of `packages/operator/src/locks.ts`, and the holder re-reads the cache inside the lock before it asks. A caller that finds the lock held waits up to 30 seconds for the holder's answer, then reports "Could not load cost data." rather than asking a second time. One computer therefore makes at most one request per month in any six hours, also when admin-web and the CLI ask at the same moment.
- Only answers are cached; an error is not. A throttling error (`LimitExceededException`) retries twice with backoff inside the lock.
- Each request of a cost read (Cost Explorer, the report definitions, the billing bucket and STS) gives up after 20 seconds, inside the 30-second wait, so a hung request cannot hold the lock. A timed-out request caches nothing, frees the lock and ends with "AWS did not answer in time." (step 5 decision on review 1's problem 5).
- The projection of a cached answer uses the day of the request as "today", so a table and its projection always describe the same moment.
- An answer with no row left after the labelling step is "No cost data yet." for this month and "No cost data for <month>." for a past month.

Error messages from Cost Explorer:

- AccessDenied whose message names an identity-based policy: "This deployment's bootstrap predates cost reads; run starkeep update --platform --bootstrap as the AWS account owner." (requirement 19; one sentence of 16 words, shared with the switch's refusal, by the step 5 decision on review 1's problem 4).
- An error whose message says the user is not enabled for Cost Explorer: "Open Cost Explorer once in the AWS console." (requirement 20; the exact string is STA-149 item 7).
- Anything else: "Could not load cost data." in admin-web, and AWS's message in the CLI.

### Source choice and surfaces

- `packages/operator/src/costs.ts` gains `readCosts({ creds, stackPrefix, region, month, ask })`, which returns one of: the report's rows; the report's "not arrived" state; Cost Explorer rows with `asOf`; `needs-ask` (report off, no fresh cache entry, `ask` false); "no data"; or an error kind. Both surfaces call it, so the choice lives in one place.
- admin-web's `POST /api/costs` takes `{ ask?: boolean }`. Opening and every refresh of the dashboard send no `ask`, so they never cost a request; only "Show costs" sends `ask: true`.
- The Costs section moves out of `Dashboard.tsx` into `apps/admin-web/src/components/CostsSection.tsx`, as `CustomDomainSection.tsx` is. With the report off and no fresh entry it shows a "Show costs" button and an "AWS console" link (`https://console.aws.amazon.com/cost-management/home#/cost-explorer`); a Cost Explorer table adds "As of <time>".
- `starkeep cloud cost` always asks, through the cache. Its JSON result adds `source` and `asOf`. The new error messages exit with status 1.
- `starkeep cloud cost report` prints "The cost report is on." or "The cost report is off." With `on` or `off` it prints "The cost report is already on." (or off) and exits 0 when nothing would change; otherwise it prints the deploy note that `cloud domain set` prints when the update also deploys new code, and runs the install with the input, without a question (decision of 14:09).
- admin-web's switch ("Cost report") reads its state from the `/api/costs` answer. Flipping it on runs the account check through `POST /api/costs/report` first; a refusal shows "This AWS account does not allow cost reports." and the switch returns to off with no dialog (CLOUD-SETUP-203). Otherwise a dialog with "Turn on" or "Turn off" and "Cancel" runs the install through `/api/cloud-data-server/install` with `{ costReport }`, and shows its progress as the custom domain section does.

### Uninstall and teardown

- `uninstallCloudDataServer` needs no change: `pulumi destroy` removes the report and the bucket wherever the state holds them, and with this design a kept bucket stays in the state. A real stack's destroy still refuses a non-empty billing bucket, as today (`forceDestroy` is false outside ephemeral stacks, by the test "guards the billing bucket against destroy-while-non-empty").
- The uninstall warning names the billing bucket only when the bucket exists. The CLI and admin-web check with `HeadBucket` under the admin's credentials (`s3:ListBucket` on `<prefix>-billing-*`) and pick one of two warning texts.
- `scripts/teardown-cloud-data-server.sh` already deletes the bucket and the report only where they exist. One change: in step 7, an AccessDenied from `describe-report-definitions` that names a service control policy means the account allows no report, so the step skips instead of recording a failure. Without the change, the teardown of a project-account deployment ends with a failure.

### Rejected designs

- Read Cost Explorer from a scheduled cloud job and share its answer across computers: a cloud role would need a Cost Explorer grant and a stored copy, against requirement 22.
- Keep the switch in admin-web's memory and the CLI's own state: two sources of truth, which requirement 6 forbids.

## Modules touched

- `packages/aws-bootstrap/src/bootstrap/admin-app-policy.ts`: the statement `AdminAppCostRead`.
- `packages/operator/src/costs.ts`, new `packages/operator/src/cost-explorer.ts`, new `packages/operator/src/cost-cache.ts`, and `packages/operator/package.json` (adds `@aws-sdk/client-cost-explorer` and `@aws-sdk/client-cost-and-usage-report-service`).
- New `packages/admin-installer/src/cost-report.ts`: the account check and its classification.
- `packages/admin-installer/src/builtin-programs/cloud-data-server-program.ts`, `packages/admin-installer/src/builtin-installs.ts`, `packages/admin-installer/src/operations/install-cloud-data-server.ts`, `packages/admin-installer/src/operations/uninstall-cloud-data-server.ts`.
- `packages/cli/src/commands/costs.ts`, `packages/cli/src/commands/index.ts`, `packages/cli/src/commands/domain.ts` (the deploy note and install call move to a shared helper), `packages/cli/README.md`.
- `apps/admin-web/src/routes/costs.ts`, new `apps/admin-web/src/routes/cost-report.ts` (`POST /api/costs/report`), `apps/admin-web/src/routes/cloud-data-server-install.ts`, `apps/admin-web/src/api.ts`, new `apps/admin-web/src/components/CostsSection.tsx`, new `apps/admin-web/src/components/ui/switch.tsx`, `apps/admin-web/src/pages/Dashboard.tsx`, `apps/admin-web/src/lib/cost-projection.ts`.
- `scripts/teardown-cloud-data-server.sh`.
- `packages/iam-permission-tests/src/contexts.ts` and a new `packages/iam-permission-tests/test/admin-app-costs.test.ts`.
- `docs/data-roles-and-permissions.md`, `README.md` (Get Started mentions costs only if it names the report), `scenarios/cloud-runtime.md`, `scenarios/cloud-setup.md`.
- `e2e-aws/src/journey.ts` and a new step module for the report switch.
- `.changeset/` entries for `@starkeep/cli`, `@starkeep/operator`, `@starkeep/admin-installer` and `@starkeep/aws-bootstrap`, by the release process.

## Design rules

- Rule 1, teardown paths remove what an install creates outside Pulumi state: the design creates nothing outside Pulumi state. The switch's state lives in Pulumi state and in AWS; the cache file lives on the operator's computer and holds no cloud resource. The report definition and the bucket stay Pulumi resources whenever they exist, so `pulumi destroy` removes them, and the teardown script already removes them by name. The teardown change only stops a false failure in project accounts. The design adds no removal with side effects, so it needs no owner approval under this rule.
- Rule 2, `scripts/teardown-bootstrap.sh` in lockstep with bootstrap resources: the bootstrap gains one statement in the admin-app role's inline policy, which CloudFormation deletes with the role. No bootstrap resource is added, so the script does not change; step S1.1 says so in its commit message.
- `docs/data-roles-and-permissions.md` alignment: the admin-app role keeps "no standing access to shared user data". The two new actions read account-wide billing data, the same class as the billing bucket read the role holds today. The doc's admin-app paragraph (section "Identities"), the billing bucket entry (section "Supporting resources") and the phase 2 paragraph (section "Phase 2 — Cloud-data-server deployment") change to say the bucket and report exist only with the switch on.

## Upgrade path for existing deployments

Every existing deployment holds the report (probe 1) and keeps it: the first update with this version finds the report in its state, so the switch reads on and the deploy changes none of the three resources. The readers fall back to the billing bucket on an old bootstrap, so the Costs section and `starkeep cloud cost` behave as today with no operator action.

- Required of every operator: nothing beyond the usual `starkeep update --platform` (or Redeploy).
- Required before turning the report off, or before reading Cost Explorer: the bootstrap update for the admin-app role's two new grants, `starkeep update --platform --bootstrap` (or `starkeep cloud bootstrap-update`, or `scripts/update-bootstrap.sh`), run with the AWS account owner's credentials. The switch refuses to change anything until then, with the hint message, so no operator ends up without a cost view.
- Project-account operators have no existing deployment, because every deploy there failed before this version.
- The owner approves this path through F33 in `owner-questions.md`. The step in this section goes to the owner in chat at merge, never into the PR body.

## Reachability pass

Procedure: `docs/reachability-review-requirement.md`. Each row traces the capability outward to the least-authenticated party that can make it run. The table names the party; the bullets below give the trace.

| Capability                                      | Where it lives                                      | Least-authenticated reachable caller |
| ----------------------------------------------- | --------------------------------------------------- | ------------------------------------ |
| `ce:GetCostAndUsage` ($0.01 a request)          | `operator/src/cost-explorer.ts`                     | any local process of any OS user     |
| `cur:DescribeReportDefinitions`                 | `admin-installer/src/cost-report.ts`                | any local process of any OS user     |
| Report create and delete via the switch         | install operation, `costReport`                     | any local process of any OS user     |
| Assume Manager, read the platform deploy record | `POST /api/costs/report` → `updateChangesCloudCode` | any local process of any OS user     |
| Cost Explorer cache file                        | `operator/src/cost-cache.ts`                        | the operator's OS user               |
| Billing bucket read (unchanged)                 | admin-app policy                                    | any local process of any OS user     |

Each capability that admin-web reaches has the caller of every admin-web route. Admin-web listens on loopback and authenticates no request: its same-origin check (`apps/admin-web/src/lib/same-origin.ts`) refuses other sites' pages by `Host` and `Origin`, and identifies no local process. Any local process of any OS user on the computer therefore reaches admin-web's routes, and so does a device whose host name `STARKEEP_ADMIN_DEV_ORIGINS` lists. The new capabilities make no caller weaker than the install routes and the user routes already are. The CLI's own path is narrower: it reads `~/.starkeep/admin-session.json` (mode 0600), so only the operator's OS user reaches the capabilities through the CLI.

- Capability: `ce:GetCostAndUsage`, which spends $0.01 per request. Where: `packages/operator/src/cost-explorer.ts`, called by `starkeep cloud cost` and by admin-web's `POST /api/costs` with `ask: true`. Least-authenticated reachable caller: any local process of any OS user, through admin-web. Through Starkeep code the cache and lock bound the spend to one request per month in six hours per computer. A party that holds the session file can mint admin-app credentials and call Cost Explorer directly without a bound; the same party can already run installs and create Cognito users, so the grant makes no capability's caller weaker. Only members of the `starkeep-admins` group get admin-app credentials from the identity pool; members and apps get none.
- Capability: `cur:DescribeReportDefinitions`, a read of every report definition in the account, including other deployments' names, buckets and regions (probe 1). Where: `packages/admin-installer/src/cost-report.ts`, called by the readers, by `POST /api/costs/report`, by the CLI's switch and by the install operation. Least-authenticated reachable caller: any local process of any OS user, through admin-web; every dashboard load runs it at no charge. The output stays on the operator's computer. The switch's check is a POST, so admin-web's server refuses a request from another site's page before it mints the admin's credentials; as a GET, any web page open in the operator's browser could start the read, without seeing the answer (review 2, problem 2).
- Capability: creating and deleting the report through the switch. Where: the install operation's `costReport` input, reached by `starkeep cloud cost report on|off` and by admin-web's `POST /api/cloud-data-server/install` with `{ costReport }`. Least-authenticated reachable caller: any local process of any OS user, through admin-web, the same as for every install today. The cloud-data-server role's temp policy performs the writes, as today; the input adds no new grant.
- Capability: assuming Manager (session `starkeep-cloud-status`) and reading the SSM parameter `/<prefix>/platform/deployed/cloud-data-server`, for the switch's `codeDiffers` answer (review 2, problem 4; F34). Where: `updateChangesCloudCode` in `packages/operator/src/deployment-state.ts`, called by `POST /api/costs/report`. Least-authenticated reachable caller: any local process of any OS user, through admin-web. `docs/data-roles-and-permissions.md`, section "The roles", lets the admin-app role assume Manager and lets Manager read `platform/*`, so the route adds no grant. The response carries one boolean; Manager's credentials and the record stay on the server. `PUT /api/deployment-settings` makes the same hop, and `starkeep cloud status` reads the same record. The route is a POST, so admin-web's `Origin` check refuses another site's page before the hop.
- Capability: the cache file `~/.starkeep/cost-explorer-cache.json`. Where: `packages/operator/src/cost-cache.ts`. Least-authenticated reachable caller: the operator's OS user. It holds spend figures only. A party that edits the file can show false figures for up to six hours, and can suppress requests, never cause extra ones.
- Unchanged rows, recorded for later diffs: the admin-app read of the billing bucket (`s3:ListBucket`, `s3:GetObject` on `<prefix>-billing-*`), reached by any local process of any OS user through admin-web; the teardown script's report deletion, reached by whoever holds the account's own credentials.
- CLOUD-SETUP-080 still holds: neither new action reads shared files or changes IAM.

## Test plan

### Scenario tests

Each scenario maps to the cheapest tier that observes it. "Unit" means `pnpm test`; "aws" is the tier-3 journey; "live" is slice 4, which no agent runs.

- CLOUD-RUN-005, 006, 008, 010, 011, 012, 093: unit. `apps/admin-web/__tests__/costs-section.test.tsx` renders the section against a stubbed `/api/costs` for each source and each row; `apps/admin-web/__tests__/costs.test.ts` checks the route's answer for both sources with stubbed readers; `packages/operator/__tests__/costs.test.ts` checks the labels, the filter and the projection.
- CLOUD-RUN-007 and 009: no test in this feature. Both stay `# Intent: unclear` under the open repository questions Q9 and Q10, whose recommendations change today's behaviour, which the requirements leave as it stands (non-goal). See section "Open items for the coordinator".
- CLOUD-RUN-090, 091, 092: unit. The section test checks the button, the link, the absence of a request on open, "As of" after a restart (a new route call with the cache file from an earlier call and a stubbed clock), and both messages. `packages/operator/__tests__/cost-cache.test.ts` checks that the second read makes no request.
- CLOUD-RUN-075, 076, 077, 094, 095, 096: unit, in `packages/cli/__tests__/cost-and-doctor.test.ts`, with the readers stubbed at the AWS client.
- CLOUD-SETUP-200, plain-account row: aws, extended run (a cold install asserts no report definition `<prefix>-billing` and no billing bucket), plus a unit program test with Pulumi mocks. Project-account row: live (STA-149 items 8 and 9).
- CLOUD-SETUP-201: aws, standard run on the warm `sktest` stack, which holds a report from earlier runs: the update keeps the report, and `starkeep cloud cost report` says on. A unit test of the preflight hook covers the default.
- CLOUD-SETUP-202: CLI row aws, extended run (the report definition exists after `report on`; the section's report path shows the "not arrived" message, because the first delivery takes up to a day). Admin-web row unit (`apps/admin-web/__tests__/cost-report-switch.test.tsx`). Coverage stays partial for "from AWS's first delivery on".
- CLOUD-SETUP-203: unit (operation refusal with a stubbed classification, CLI exit status 1, the switch returning to off). Live for the real refusal (STA-149 item 8).
- CLOUD-SETUP-204: aws, extended run (after `report off` the definition is gone, and the bucket still holds its objects), plus unit for the program and the switch row.
- CLOUD-SETUP-205: unit (the operation maps the creation refusal; the program omits an empty bucket on the next off run; the switch row). No tier can stage an organization policy that denies only the creation.
- CLOUD-SETUP-206: aws, extended run (after `report on` again, one bucket, and the files from before are still there), plus a unit program test.
- CLOUD-SETUP-065: unit, both warning texts.
- CLOUD-SETUP-119: unit, `packages/admin-installer/__tests__/teardown-cloud-data-server-script.test.ts` with the stubbed AWS CLI: a kept bucket goes, and a denied describe skips without a failure.
- CLOUD-SETUP-080: the existing unit tests, plus the IAM permission tests below.

### Further tests

- Bootstrap policy (`packages/aws-bootstrap/__tests__/policies.test.ts`): the admin-app policy holds exactly `ce:GetCostAndUsage` and `cur:DescribeReportDefinitions` as new actions, on `"*"`, and no other `ce:` or `cur:` action.
- IAM permission tests (`packages/iam-permission-tests/test/admin-app-costs.test.ts`): admin-app is allowed both actions; admin-app is refused `ce:CreateCostCategoryDefinition`, `cur:PutReportDefinition` and `cur:DeleteReportDefinition`; the cloud-data-server temp policy, the foundational boundary and the Manager role hold no `ce:` action; the temp policy still holds the three report actions (requirement 23). `contexts.ts` models the two new calls in the admin-app context, so `pnpm simulate` and `expected-calls.test.ts` agree.
- Account check (`packages/admin-installer/__tests__/cost-report.test.ts`): each classification row in section "Which principal checks whether the account allows the report", with AWS's exact message forms for an SCP deny, an implicit SCP deny, an identity deny and an unknown deny; the region is `us-east-1`; another deployment's definition does not count; the bucket fallback.
- Program (`packages/admin-installer/__tests__/cloud-data-server-hardening.test.ts` or a new `cost-report-program.test.ts`): on declares the three resources with today's exact inputs; off with `keepBillingBucket` declares the bucket and policy only; off without it declares none; `billingBucketName` is absent when no bucket is declared.
- Install (`packages/admin-installer/__tests__/operations/`): the preflight hook's resolution for input × state; the object check's fail-safe on an error; the orphan cleaner skips its billing candidates with the switch off; the account check runs before the deploy guard and before any IAM call; the mapping of a `PutReportDefinition` AccessDenied from `up`.
- Cost Explorer reader (`packages/operator/__tests__/cost-explorer.test.ts`): the exact request; the month bounds without a request; pagination up to three pages and the failure above; each error kind; a page with zero groups.
- Cache (`packages/operator/__tests__/cost-cache.test.ts`): the six-hour boundary on both sides; keys by account and month; pruning; a corrupt file; a future stamp; the file mode; two concurrent callers make one request; a held lock past 30 seconds yields the error and no request; an error is not cached; the throttling retry.
- Source choice (`packages/operator/__tests__/costs.test.ts`): on reads the report and never builds a Cost Explorer client; off without `ask` makes no request; the old-bootstrap fallback.
- CLI (`packages/cli/__tests__/cost-report.test.ts`): `report` alone, `on`, `off`, already on, already off, refusal exit 1, the hint exit 1, the deploy note, `--json` events.
- admin-web install route (`apps/admin-web/__tests__/`): accepts only `on` and `off` for `costReport` and refuses anything else with status 400.
- Teardown script: the denied describe in step 7 skips and the run exits 0; any other describe failure still records a failure.

## Steps

One commit each. Each step ends with its tests green on the unit tier (`pnpm test` with `--maxWorkers=2` or the vitest equivalent) and pushes.

### Slice 1: Cost Explorer on request

- S1.1 Add `AdminAppCostRead` to the admin-app policy, with the bootstrap policy test, the IAM permission test and the `contexts.ts` calls. Update `docs/data-roles-and-permissions.md` (section "Identities"). The commit message notes that `scripts/teardown-bootstrap.sh` needs no change.
- S1.2 Extract the shared labelling function from `costs.ts`, add the `AuroraDSQL` label (STA-165), and route the report reader through it. Remove the `# Defect: STA-165` line from CLOUD-RUN-006 when its test passes.
- S1.3 Add `cost-explorer.ts` with its tests and the SDK dependency.
- S1.4 Add `cost-cache.ts` with the lock, and its tests.
- S1.5 Add `admin-installer/src/cost-report.ts` (the check and its classification) with its tests.
- S1.6 Add `readCosts` to `costs.ts` with its tests.
- S1.7 Switch `starkeep cloud cost` to `readCosts`: "As of", the new messages, the month bounds, exit codes and JSON. Update the CLI README's cost paragraph.
- S1.8 Change `POST /api/costs` to `readCosts` with `ask`, and its tests.
- S1.9 Move the Costs section into `CostsSection.tsx` and add the button, the link, "As of" and the messages, with the component test.
- S1.10 Add the `# Test:` lines and `# Result: not run yet` marks to the slice's scenarios, and the changeset.

### Slice 2: the report switch, from the terminal

- S2.1 Make the program's three declarations depend on `costReport` and `keepBillingBucket`, with the program tests.
- S2.2 Resolve the switch in the install's `preflight` hook, add the object check, gate the orphan cleaner, and test them.
- S2.3 Add the operation's `costReport` input, the account check before the deploy guard, and the mapping of a refused creation, with the operation tests.
- S2.4 Move `domain.ts`'s deploy note and install call to a shared helper, and add `starkeep cloud cost report [on|off]` with its tests.
- S2.5 Name the billing bucket in the uninstall warning only where the bucket exists, with the tests.
- S2.6 Skip step 7 of `scripts/teardown-cloud-data-server.sh` on a service-control-policy denial, with the script test.
- S2.7 Update `docs/data-roles-and-permissions.md` (sections "Supporting resources" and "Phase 2 — Cloud-data-server deployment"), the CLI README and the README; add the scenario test lines and the changeset.
- S2.8 Add the tier-3 steps: the standard run asserts the warm stack keeps its report; the extended run asserts a cold install has none, then turns the report on, off and on again, and checks the bucket's files at each turn.

### Slice 3: the report switch in admin-web

- S3.1 Add `POST /api/costs/report` and the `costReport` body field on the install route, with the route tests.
- S3.2 Add the "Cost report" switch and its dialog to `CostsSection.tsx`, with the component test; add the scenario test lines.

### Slice 4: live check

No agent step. The STA-149 live check covers requirements 1, 4, 12 and 20 with the items in section "New items for the STA-149 live check" and in `cost-source-options.md` (section "Items for the STA-149 live check in a project account").

### Step 7 notes for the shipper

- F32 needs no copy in `scenarios/questions.md`: the owner answered it on 2026-12-07 (option 1), and CLOUD-RUN-008 is confirmed.
- Run the tier-3 standard run for slices 1 and 2, and the extended run once for slice 2, because slice 2 changes install code.
- PR #254 changes `docs/data-roles-and-permissions.md` and `scenarios/questions.md`. Whichever merges first, the other rebases: the doc edits touch different paragraphs (the admin-app entry, "Supporting resources", phase 2) and resolve by keeping both.

## Contingencies

- Trigger: STA-149 item 8 shows that a project account allows `cur:DescribeReportDefinitions`, or denies it with a message that names no control policy. Step: classify by the result. If the read is allowed, the account check cannot see the refusal, so admin-web's switch opens its dialog and the install ends with CLOUD-SETUP-205's path; change CLOUD-SETUP-203's scenario to follow. If the message is different, add its form to the classifier.
- Trigger: STA-149 item 7 shows another error for Cost Explorer that nobody opened. Step: add the code or message to the reader's classifier; until then such an account sees "Could not load cost data.".
- Trigger: STA-149 item 9 shows a deploy into a project account that still calls a report API, such as a refresh of the `us-east-1` provider. Step: find the call in the Pulumi trace (`PULUMI_VERBOSE_TRACE`) and make it depend on the switch.
- Trigger: the IAM permission tests or the bootstrap stack update fail on the size of the admin-app policy. Step: merge `AdminAppCostRead` into an existing `"*"` statement of read actions.
- Trigger: a Cost Explorer answer carries a `NextPageToken` in any test or live run. Step: raise the page cap and log the change; each page stays one paid request.
- Trigger: the bucket object check meets an error other than AccessDenied during a tier-3 run. Step: keep the bucket (the fail-safe), file a defect, and investigate before slice 2 merges.
- Trigger: a tier-3 run's cold install still shows a report definition. Step: the orphan cleaner or a stale state created it; trace the run's log before changing the program.
- Trigger: PR #254 merges before this branch. Step: rebase and resolve as section "Step 7 notes for the shipper" says.

## Architecture questions

None. The owner chose Cost Explorer in F30. The design adds no package, no database table, no framework and no authentication change; `@aws-sdk/client-cost-explorer` is one more client of the AWS SDK the repository already uses. Existing deployments migrate nothing.

## Open items for the coordinator

- CLOUD-RUN-007 and CLOUD-RUN-009 cite the open repository questions Q9 and Q10, and step 2 changed their steps. Their recommended answers change today's behaviour, and the requirements keep today's behaviour (non-goal). The merge gate's rule on `# Result: no test yet` would hold the PR on them. The coordinator decides whether they count as related to the feature, or the owner answers Q9 and Q10.
- F33 asks the owner to approve the upgrade path (Provisional).

## New items for the STA-149 live check

- Run `aws cur describe-report-definitions --region us-east-1` as the admin-app role holding only the new grant, in a project account, and record the error code and the exact message. The account check classifies by the message's "service control policy" wording (extends item 8).
- After a cold deploy in a project account, run `starkeep cloud cost report on` and confirm the refusal sentence and that no update starts.
- After the same deploy, run `scripts/teardown-cloud-data-server.sh --dry-run` and confirm step 7 skips without a recorded failure.
