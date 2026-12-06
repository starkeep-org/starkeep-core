# STA-147 findings: which Starkeep services and access paths a project account blocks

Read 2026-12-06. Code at `STA-147` / `26305632`.
Status: **every row has a verdict.** Live probes ran 2026-12-06 at 01:41Z and 01:48Z in a
project account (`us-east-2`), using `sta147-probe.sh` in this directory. All the live results match
what the policy text predicts. S3 doesn't say *which* policy denied P4's outside account, so "the RCP is in force"
rests on ruling out every other cause; each was checked directly (see Run 2).

## Bottom line

**Recommend Option B.** AWS publishes the exact SCPs and RCPs it attaches to a project account.
Read against Starkeep's code, they block **one** thing Starkeep needs, the Cost and Usage Report,
and **constrain** one more: the deploy region. Both have workarounds that are small code changes.
Every other service and access path is allowed. Option A would cost the user a card, an
irreversible upgrade and the spend limit, and the only thing it would buy is CUR.

There is one fact Option B has to plan for. The Free Tier is not permanent. *"When you either run
out of credits or have an account that is over 6 months, you must upgrade to a Paid Plan"*
(upgrade-account). Upgrading to Paid is **not** Option A. The account stays a project account
under the same managed policies, and it keeps its spend limit. The spend limit is removed only when
you *activate advanced features* (activate-advanced-features: *"If you have a spend limit for any
of your AWS accounts, it is removed … You cannot create a spend limit if you activate advanced
features."*). Every service Starkeep uses is already in the Free Tier list, so the Paid upgrade
changes nothing for Starkeep's code.

## Sources (all fetched 2026-12-06 as `.md` from docs.aws.amazon.com)

| Short name | URL |
|---|---|
| **scps-rcps** | accounts/latest/reference/scps-and-rcps-for-projects |
| supported | accounts/latest/reference/supported-services-sign-up-new |
| regions | accounts/latest/reference/project-regions |
| upgrade-account | accounts/latest/reference/upgrade-account |
| activate-advanced-features | accounts/latest/reference/activate-advanced-features |
| spend-limit | accounts/latest/reference/create-spend-limit |
| rcps | organizations/latest/userguide/orgs_manage_policies_rcps |
| condition-keys | IAM/latest/UserGuide/reference_policies_condition-keys |
| dsql-endpoints | general/latest/gr/dsql |
| scps | organizations/latest/userguide/orgs_manage_policies_scps |
| api-organization | organizations/latest/APIReference/API_Organization |

**scps-rcps** is the one that settles the question. It is not in the issue's "Where to start"
list. It gives the full JSON of every policy, and states that each *"cannot be changed"* /
*"cannot be modified"*. A project account is under these policies:

1. **BlockOrgEscape / ProtectManagedRoles.** These deny org-leaving actions, plus changes to
   roles under `role/managed/*`. Starkeep's roles use the default path `/`, so this doesn't touch
   them.
2. **BlockAccountManagementAPIs / DenyBillingOperations / notifications.** These deny
   `account:*Region*`, `account:Get*Contact*`, `billing:*` and `notifications:*`. Starkeep uses
   none of them.
3. **Region policy.** `RegionFloor` denies every region except `us-east-1`, `{{selected-region}}`
   and `us-west-2`. `UsEast1Partitional` allows only global-service actions in `us-east-1`
   (`acm:*`, `ce:*`, `cloudfront:*`, `iam:*`, `route53:*`, `sts:*`, `logs:*`, a few `kms:`/`s3:`
   reads …). **`cur:*` is not on that list.** It appears only in the policy applied *"after you
   activate advanced features"*.
4. **Free Tier policy** `AllowFreeTierServices`: `Deny` with a `NotAction` allow-list. The Paid
   Plan policy has the same shape with a longer list. **Neither list contains `cur:*` or
   `bcm-data-exports:*`. Both contain `ce:*`.** Their extra denies affect Starkeep in only two
   places: `DenyIAMRestrictedActions` (`iam:*Provider*`, `*Alias*`, groups, login profiles), and
   `DenyGlacierStorageClasses` on Free (`s3:PutObject` with `x-amz-storage-class` `GLACIER` or
   `DEEP_ARCHIVE`).
5. **Spend-limit SCPs.** These are applied only *"as it nears the spend limit"*, when the user has
   opted into early controls. See "Spend-limit behavior" below.
6. **RCP** `DenyAnyoneOutsideMyOrgAndAWS` + `DenyAWSWhenItsNotMyOrgsSourceAccount`. These cover
   only these action prefixes: `aoss appconfig appstream autoscaling codebuild codecommit
   cognito-identity cognito-idp comprehend comprehendmedical dax dynamodb ecr health kinesisvideo
   kms logs s3 secretsmanager sqs sts support textract transcribe translate`. **`lambda`, `dsql`,
   `cloudfront`, `events`, `apigateway` and `ssm` are not covered**, so nothing can be blocked on
   them at runtime by the RCP.

The RCP's first statement denies only when **all** of these hold:
`aws:PrincipalIsAWSService` is false or absent, **and** `aws:PrincipalARN` is present (*"included
in the request context for all signed requests. Anonymous requests do not include this key"*,
condition-keys), **and** `aws:PrincipalOrgID` ≠ the resource's org. The second statement denies a
service principal only when `aws:SourceAccount` is present **and** `aws:SourceOrgID` ≠ the
resource's org. So the RCP blocks exactly two kinds of caller: **signed requests from principals
outside the org**, and **services acting for resources outside the org**. Starkeep has no
cross-account access. Every role trust policy names a principal in the same account
(`bootstrap-template.ts`, `iam.ts`) or `cognito-identity.amazonaws.com` /
`cloudfront.amazonaws.com`.

## Deploy time (SCP)

| # | Area | Verdict | Evidence |
|---|------|---------|----------|
| D0 | **(new) Region** | **Blocked outside the project's region, with a workaround** | regions: *"AWS assigns it to a Region—US East (Ohio) (`us-east-2`), Europe (Stockholm) (`eu-north-1`), or Asia Pacific (Sydney) (`ap-southeast-2`)—based on the country in your contact address"*. scps-rcps `RegionFloor` denies other regions, and `UsEast1Partitional` / `UsWest2Partitional` deny regional services in those two. Starkeep takes `--region` from the user (`cli/src/setup/cloud.ts:121`). **Workaround:** deploy only to the project's region. Starkeep's fixed `us-east-1` calls are ACM, Route 53, CloudFront and CUR (`custom-domain.ts:92,433`, `cloud-data-server-program.ts:1574`, `builtin-installs.ts:263`). All except CUR are on the `UsEast1Partitional` allow-list. |
| D1 | Bootstrap stack: CloudFormation, IAM roles, managed policies, permission boundaries, PassRole | **Works** | `cloudformation:*` and `iam:*` are in the Free and Paid `NotAction` lists, and in `UsEast1Partitional` for IAM's global endpoint. `ProtectManagedRoles` is scoped to `arn:*:iam::*:role/managed/*`, and Starkeep sets no role path. `DenyIAMRestrictedActions` names `iam:*Provider*`, `iam:*Alias*`, groups and login profiles, and Starkeep's own boundary already denies those (`foundational-permissions-boundary.ts:417-425`). `iam:PassRole` is not denied anywhere. |
| D2 | Sign-in: Cognito user pool, clients, domain, managed login branding, groups, users; identity pool + role attachment | **Works** | `cognito-idp:*` and `cognito-identity:*` are in both `NotAction` lists. supported lists *"Amazon Cognito"* in the Free Tier with no exception. |
| D3 | Installer sessions: `sts:AssumeRole` | **Works** | `sts:*` is in both lists and in `UsEast1Partitional`. The RCP on `sts:*` doesn't fire, because the callers are in the org. |
| D4 | SSM SecureString + `aws/ssm` KMS key | **Works** | `ssm:*` and `kms:*` are in both lists. rcps: *"RCPs do not apply to AWS managed keys"*. |
| D5 | S3 buckets: versioning, SSE, lifecycle, CORS, notifications, inventory, block public access, bucket policies | **Works** (one note) | `s3:*` is in both lists. supported: *"Amazon S3 Access Grants is not supported"* (Starkeep doesn't use it). **Note:** supported lists *"S3 Glacier Deep Archive"* under the **Paid Plan**. Starkeep's `starkeep-archive-complete-originals` lifecycle rule transitions to `DEEP_ARCHIVE`, but it is installed `Disabled` (paused since 2026-10-17, `cloud-data-server-program.ts:459-470`). It doesn't matter today. Before re-enabling it, check whether a Free Tier account accepts it. |
| D6 | Lambda functions, permissions, async invoke config; CloudWatch Logs groups | **Works** | `lambda:*` and `logs:*` are in both lists. supported: *"AWS Lambda — Lambda@Edge is not supported"*. Starkeep uses CloudFront Functions only (`functionAssociations`, no `lambdaFunctionAssociations`). |
| D7 | API Gateway v2 HTTP API, routes, authorizers, stage | **Works** | `apigateway:*` and `execute-api:*` are in both lists. |
| D8 | Aurora DSQL cluster | **Works** | `dsql:*` is in both lists. dsql-endpoints lists `us-east-2`, `eu-north-1` and `ap-southeast-2`, so DSQL exists in all three project regions. |
| D8a | **(new)** Service-linked role creation (`iam:CreateServiceLinkedRole`, implicit on first DSQL use) | **Works** | Covered by `iam:*`. No project SCP names `CreateServiceLinkedRole`. |
| D9 | EventBridge rule + Lambda target | **Works** | `events:*` is in both lists. Only `events:CreateEventBus` appears in a spend-limit SCP, and Starkeep uses the default bus. |
| D10 | CloudFront distribution, functions, cache policies, OAC, public key, key group | **Works** | `cloudfront:*` is in both lists and in `UsEast1Partitional`. supported: *"Amazon CloudFront — Lambda@Edge is not supported"* (Starkeep doesn't use it). regions: *"If you use CloudFront, certain features that would create resources outside of your selected Region aren't available. This includes using AWS WAF with CloudFront."* Starkeep uses no WAF. |
| D11 | ACM certificate (us-east-1), Route 53 records | **Works** | `acm:*` and `route53:*` are in both lists and in `UsEast1Partitional`. `DenyExportableCertificateRequests` fires only on `acm:AllowExport = true`, which Starkeep doesn't set. |
| D12 | Cost report | **Blocked, with a workaround** | `cur:PutReportDefinition`: `cur:*` is absent from the Free and Paid `NotAction` lists, and from the project `UsEast1Partitional` list. It appears only in the post-advanced-features policy. `bcm-data-exports:CreateExport`: also absent from every project list, so it's **blocked too**. `ce:GetCostAndUsage`: `ce:*` is in both lists and in `UsEast1Partitional`, so it **works**. **Workaround:** replace CUR (report definition + billing bucket + bucket reader) with Cost Explorer `GetCostAndUsage` grouped by `SERVICE`. **Live, run 1:** `CreateExport` → `AccessDeniedException … with an explicit deny in a service control policy` ✔. `GetCostAndUsage` grouped by SERVICE → success ✔. **Live, run 2:** `PutReportDefinition` → `AccessDeniedException … with an explicit deny in a service control policy` ✔. |
| D13 | Per-app installs: 2 IAM roles + Lambdas + routes per app; quotas | **Works, with the usual new-account Lambda limit** | **Live, run 1:** IAM roles 1000, customer managed policies 1500, CloudFront distributions 500, DSQL single-Region clusters 20 and connections per cluster 10000. **Lambda concurrent executions 10** (`UnreservedConcurrentExecutions` 10). That is the same default any new AWS account gets, and Starkeep already lives with it: the broker's `reservedConcurrentExecutions` is commented out because *"a default AWS account's total Lambda concurrency limit (10) makes any reservation impossible"* (`cloud-data-server-program.ts:75-77, 598-604`). So it is not specific to project accounts. One consequence: an app whose manifest sets `reservedConcurrency` (`admin-manifest/src/schema.ts:166`, applied in `pulumi-program.ts:171-173`) fails to install on such an account, in a project account or not. **Run 2:** Routes per HTTP API is 300. The cloud-data-server uses 21, and each app adds its own. |

## Runtime (RCP)

| # | Path | Verdict | Evidence |
|---|------|---------|----------|
| R1 | App sign-in: identity pool (enhanced flow, `GetId` + `GetCredentialsForIdentity`, unsigned, `admin-session.ts:272-281`) → STS web-identity assume of per-user / per-app roles | **Works (live, with the RCP in force; see P4)** | **Live, run 1:** `GetId` + `GetCredentialsForIdentity` (unsigned) returned credentials for `assumed-role/<role>/CognitoIdentityCredentials`. The first attempt got `InvalidIdentityPoolConfigurationException`, which is IAM propagation of the just-created role; the retry 10 s later succeeded. Why it should also pass under the RCP: both calls are unsigned, and `aws:PrincipalARN` is absent from anonymous requests (condition-keys), so the RCP's `Null: aws:PrincipalARN = false` clause can't match. In the enhanced flow, Cognito does the STS assume itself, and AWS doesn't document what request context it carries. If it is a service principal, statement 2 still allows it, because the identity pool's `SourceOrgID` is the account's own org. This is the most important runtime row, so it gets a live probe anyway: *P3 / R1*. |
| R1b | **(new)** The resulting web-identity session calling S3 | **Works (live, with the RCP in force; see P4)** | **Live, run 1:** the web-identity session read the probe object. Its principal is a role in the account, so `aws:PrincipalOrgID` = the resource's org. |
| R2 | File upload/download via S3 presigned URL signed by an in-account role | **Works (live, with the RCP in force; see P4)** | **Live, run 1:** HTTP 200 for both a URL signed by the web-identity session and one signed by the caller's own credentials, each fetched anonymously with `curl`. A presigned request is a signed request by the signing role (`aws:PrincipalARN` present, `aws:PrincipalOrgID` = the org), so statement 1's org clause doesn't match. *P3 / R2* checks both a web-identity signer and the caller's own credentials, fetched anonymously with `curl`. |
| R3 | CDN reads: `cloudfront.amazonaws.com` via OAC → files `shared/*` and app-assets buckets | **Works** | `PrincipalIsAWSService` = true, so statement 1 doesn't match. Statement 2: `aws:SourceOrgID` is *"included … on behalf of a resource owned by an account which is a member of an organization"* (condition-keys). The distribution is in the account, so it equals `aws:ResourceOrgID`. |
| R4 | Shared-file links: CloudFront signed URL → CloudFront → S3 | **Works** | `cloudfront` is not in the RCP's action list. The S3 leg is R3. |
| R5 | Upload events: `s3.amazonaws.com` → Lambda; inventory → files bucket | **Works** | `lambda` is not in the RCP action list. The inventory write is a service principal for this bucket in this account, which is the same reasoning as R3. |
| R6 | Scheduled jobs: `events.amazonaws.com` → Lambda | **Works** | Neither `lambda` nor `events` is in the RCP action list. |
| R7 | **(new)** `apigateway.amazonaws.com` → Lambda (`lambda.Permission`, 3 sites) | **Works** | `lambda` is not in the RCP action list. |
| R8 | **(new)** `billingreports.amazonaws.com` → billing bucket | **Moot** | It goes away with D12's workaround. |
| R9 | **(new)** Lambda → Lambda (`api-handler.ts` `InvokeCommand`) | **Works** (see spend limit) | `lambda` is not in the RCP action list. |
| R10 | **(new)** `dsql:DbConnect[Admin]` IAM auth | **Works** | `dsql` is not in the project RCP action list. |
| R11 | **(new)** Cost display: `operator/src/costs.ts` reads CUR objects | **Moot** | It moves to Cost Explorer with D12. |
| R12 | **(new)** Lambdas decrypting SecureStrings via `aws/ssm` | **Works** | rcps: AWS managed keys are exempt. |

## Spend-limit behavior (not a block; affects STA-125's UX)

spend-limit: a spend limit needs the Paid Plan. An opt-in early control, *"Stop new resource
creation"*, applies scps-rcps' spend-limit SCPs about 7 days before the limit is reached. Those
SCPs deny `lambda:InvokeFunction`, `lambda:CreateFunction`, `dsql:CreateCluster`,
`cloudfront:CreateDistribution`, `apigateway:POST /apis`, `cloudformation:CreateStack`,
`cognito-idp:CreateUserPool` and `cognito-identity:CreateIdentityPool`. While they apply:

- New app installs fail. They create Lambdas and need `lambda:CreateFunction`.
- **`api-handler.ts`'s Lambda → Lambda `InvokeCommand` gets AccessDenied.** It is an IAM
  principal, so the SCP applies to it. API Gateway, S3 and EventBridge invoking Lambda are
  service principals, so they keep working (inference: SCPs restrict IAM principals in member
  accounts).

When the limit is reached, *"AWS pauses your project and stops all resources. Your data is
preserved."* STA-125 should say this in the setup flow. It doesn't need a code change now.

## Live probe

`sta147-probe.sh`: bash + AWS CLI. It names everything `sta147-<random>`, deletes it all on exit
(including on failure), and finishes with a leftovers check.

| Probe | Rows | What it does |
|---|---|---|
| P1 | D12 | `cur put-report-definition` and `bcm-data-exports create-export` against a bucket name that doesn't exist (creates nothing; expects "explicit deny in a service control policy"). Then `ce get-cost-and-usage` grouped by SERVICE (expects success; Cost Explorer bills each API request). |
| P2 | D13 | Reads the quotas listed above. |
| P0 | RCP status | `describe-organization` and `list-roots`. |
| P3 | R1, R1b, R2 | Creates a bucket + object, a user pool + client + user, an identity pool, and a web-identity role. It signs in, runs `GetId`/`GetCredentialsForIdentity` unsigned, reads S3 with the resulting session, and fetches presigned URLs anonymously with `curl`. |
| P4 | RCP control | With `OUTSIDE_PROFILE` set to an account outside this org, grants that account `s3:GetObject` on the probe object in the bucket policy, and has it read the object. A 403 naming a resource control policy means the RCP is enforced. A 200 means it isn't. |

Run: `REGION=<project region> OUTSIDE_PROFILE=<profile> ./sta147-probe.sh 2>&1 | tee sta147-probe.log`, then
`grep '^RESULT' sta147-probe.log`.

### Run 1: 2026-12-06 01:41Z, `us-east-2`, caller `AccountFullAccessRole`

| Result | Row |
|---|---|
| CUR `PutReportDefinition`: **inconclusive** (`ValidationException` on `S3Prefix 'r'`, a probe bug, fixed) | D12 |
| Data Exports `CreateExport`: **blocked by SCP** (explicit deny, `service_control_policy/p-29y9ra3h`) | D12 |
| Cost Explorer `GetCostAndUsage`: **works** | D12 |
| Quotas: Lambda concurrency 10; IAM roles 1000; policies 1500; CloudFront 500; DSQL clusters 20 | D13 |
| Identity pool credentials: **works** | R1 |
| Web-identity session S3 read: **works** | R1b |
| Presigned GET (web-identity signer, and caller signer): **HTTP 200** | R2 |
| Cleanup: identity pool, user pool, role and bucket deleted; leftovers check empty | n/a |

**Is the RCP in force?** Unknown. `describe-organization` lists only `SERVICE_CONTROL_POLICY` in
`AvailablePolicyTypes`, but AWS's API reference says of that field: *"Do not use. This field is
deprecated and doesn't provide complete information about the policies in your organization"*
(API_Organization, read 2026-12-06), and points to `ListRoots` instead. Until P4 runs, R1, R1b and
R2 count as "works today", with their RCP verdicts resting on the policy-text reasoning above. If
P4 shows the RCP is not enforced, those verdicts still hold if AWS turns it on later, because none
of Starkeep's callers are outside the org.

### Run 2: 2026-12-06 01:48Z, `us-east-2`, same caller; plus a manual P4 follow-up at 01:49Z

| Result | Row |
|---|---|
| CUR `PutReportDefinition`: **blocked by SCP** (explicit deny) | D12 |
| Data Exports `CreateExport`: **blocked by SCP** (explicit deny) | D12 |
| Cost Explorer `GetCostAndUsage`: **works** | D12 |
| `ListRoots`: `AccessDeniedException` (a member account can't read the root's policy types) | P0 |
| Routes per HTTP API 300; other quotas as run 1 | D13 |
| R1, R1b, R2: same as run 1 (**works**) | R1, R1b, R2 |
| **P4: an outside account was denied** (403) on an object whose bucket policy grants it `s3:GetObject`. The project account's own session read the same object. | RCP |
| Cleanup: all deleted; leftovers check empty. The manual P4 bucket was also deleted. | n/a |

Run 1 named SCP `p-29y9ra3h` in the Data Exports deny, and run 2 named `p-7lpbyy10` in both
denies. That fits the policy text: in `us-east-1` these actions are denied by two policies (the
region policy's `UsEast1Partitional` and the Free Tier allow-list), and the error names one of them.

**P4: is the RCP in force?** The script's `aws s3 cp` sent HeadObject first, and a HEAD error has
no body. So the follow-up repeated the read by hand with `s3api get-object`, as the outside
account's root user. The response was `<Code>AccessDenied</Code><Message>Access Denied</Message>`,
with no policy named; S3 gives a caller from another account no reason. What could deny an outside
principal that a bucket policy explicitly allows?

- *Project-account SCPs:* no. SCPs restrict the project account's own principals, not callers
  from other accounts.
- *Block Public Access:* no. A grant to one named account isn't "public".
- *Encryption:* no. The object uses default SSE-S3, so there are no KMS key-policy grants to miss.
- *The outside account's own SCPs:* no. The outside account is the **management account** of a
  different, unrelated organization (its `describe-organization` `MasterAccountId` equals its own
  `sts get-caller-identity` account; checked 2026-12-06). The caller was its root user. *"SCPs
  don't affect users or roles in the management account"* (scps), so nothing on the caller's side could
  deny the request.
- *The project's RCP* `DenyAnyoneOutsideMyOrgAndAWS`: the request matches all three of its
  conditions (not a service, a signed principal, a different org).

So the RCP is **in force**. This is still an elimination argument, not a denial that names the
RCP, but now every other cause has been checked directly. The verdicts don't depend on it anyway. Starkeep's paths work today (live), and they would work under the RCP (policy text),
because none of Starkeep's callers are outside the org.

## Option B: code changes (each a sub-issue of STA-125)

1. **Replace the Cost and Usage Report with Cost Explorer.** Remove `aws.cur.ReportDefinition`,
   the billing bucket and its policy (`cloud-data-server-program.ts:1967-2035`), and the CUR cleanup
   in `builtin-installs.ts:263`. Rewrite `operator/src/costs.ts` to call `ce:GetCostAndUsage`
   (`us-east-1`, `GroupBy SERVICE`). Swap the CUR and billing-bucket grants for
   `ce:GetCostAndUsage` in the boundaries and policies that hold them, and update the scenarios
   and `docs/data-roles-and-permissions.md` ("read the billing/cost-report bucket"). Plain AWS
   accounts benefit too: CUR is the legacy product.
2. **Deploy into the project's region.** Setup must use the project's assigned region (`us-east-2`,
   `eu-north-1` or `ap-southeast-2`) and fail with a clear message for any other. A project account
   can't read its region through the Account API (`account:GetRegionOptStatus` is denied by
   `BlockAccountManagementAPIs`), so STA-125's interactive setup should ask for it, pointing at
   AWS Settings → Project → Additional Info, or detect it from a regional call that only succeeds
   there.
3. **No quota change specific to project accounts.** Lambda concurrency 10 is the same default as
   any new account, and Starkeep already avoids reserved concurrency because of it. If STA-125
   wants apps that declare `reservedConcurrency` to install on a fresh account, that is a separate
   issue for every account type, not this one.

Not a change now: the Deep Archive transition (D5) is disabled. Re-check plan availability when
re-enabling it.
