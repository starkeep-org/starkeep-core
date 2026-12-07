# STA-149 findings: how Cost Explorer behaves, for STA-148's cost reader

Probed 2026-12-06 02:19Z to 02:25Z with `sta149-ce-probe.sh` (in this directory), in three
accounts. Code at `main` / `26305632`.
Status: **the probe half of STA-149 is done.** Every question the issue asked has an answer. The
live deploy half waits on STA-148.

## Bottom line

The reader STA-148's scope document describes works as written. Its request is accepted
unchanged in all three accounts, a fresh account returns an empty result and not an error, and a
month can be read 13 months back.

Two strings differ from what the scope document and the current code assume:

1. **Aurora DSQL's SERVICE string is `Aurora DSQL`.** It is not "Amazon Aurora DSQL", the scope
   document's example, and not the CUR product codes the code uses today.
2. **The credit RECORD_TYPE is `Credit`**, and the planned filter removes it. This one matches
   the current reader's name.

The first two accounts could settle neither, because they have no DSQL usage and no credits. A
third account that has both was added for that reason.

## The three accounts

| | Plain account | Project account | DSQL account |
|---|---|---|---|
| What it is | A long-lived AWS account with real usage | An `aws signup` project account created 2026-12-06, the one STA-147 probed | A second long-lived account, added because it runs Aurora DSQL and has had credits |
| Caller | Root user | `assumed-role/AccountFullAccessRole` | An SSO developer role, not an administrator |
| Cost data | 20 services over the last 12 months | None | 26 services over the last 12 months |
| Requests made | 7 (about $0.07) | 7 (about $0.07) | 8 (about $0.08) |

STA-149 asked for the first two. The third is a member account of another organization.

The plain account is also the management account of an organization with two member accounts.
Cost Explorer in a management account reports the whole organization, so its service list may
include the members' usage. That doesn't affect any answer below.

No caller was the admin-app role, so the probe says little about IAM. The DSQL account's
developer role shows the calls don't need administrator access, and no more than that. The reader needs only
`ce:GetCostAndUsage`. The probe's `GetDimensionValues` calls are for discovery and the reader
doesn't make them.

## Answers

| # | Question | Answer | Evidence |
|---|---|---|---|
| A1 | May `TimePeriod.End` be the first of next month with `MONTHLY` granularity? | **Yes, in all three accounts.** | `Start=2026-12-01,End=2027-01-01` on 2026-12-06 succeeded. The response echoes that period and sets `Estimated: true`. The fallbacks (End = tomorrow, End = today) were not needed, so they did not run. |
| A2 | What does a fresh account return before any cost data exists? | **A successful, empty result. No `DataUnavailableException`.** | One `ResultsByTime` entry with `Groups: []` and `Total: { UnblendedCost: { Amount: "0", Unit: "USD" } }`. Cost Explorer answered on the account's first day, with no "not enabled" error. |
| A3 | What are the SERVICE values? | **Display names, and they are not regular.** Lambda is `AWS Lambda`. S3 is `Amazon Simple Storage Service`. Aurora DSQL is `Aurora DSQL`. | See "SERVICE values" below. |
| A4 | What are the RECORD_TYPE values? | **`Usage`, `Tax`, `Credit` and `Other` are confirmed.** The strings for refunds, RI fees and Savings Plan fees were not observed. | See "RECORD_TYPE values" below. |
| A5 | Does Cost Explorer accept a filter naming record types the account has never had? | **Yes, in all three accounts.** | `Not { Dimensions: { Key: RECORD_TYPE, Values: [Tax, Credit, Refund, RIFee, SavingsPlanRecurringFee] } }` was accepted. In the plain account it removed the `Tax` group and kept the other 12. |
| A5b | Does the filter remove credits? | **Yes.** | In the DSQL account, 2026-06 has both a `Usage` and a negative `Credit` record under one service. With the filter, that service's amount equals the `Usage` amount alone, not usage plus credit. This took one extra request, made by hand. |
| A6 | How far back can a past month be read? | **13 months. The month that starts 14 months before the current one is rejected.** | On 2026-12-06: `2025-11-01` to `2025-12-01` succeeded. `2025-10-01` to `2025-11-01` failed with `ValidationException: You haven't enabled historical data beyond 14 months.` Same in all three accounts. |
| A7 | Does the result paginate? | **Not at this size.** | No `NextPageToken` for 16 services in one month, or for 26 services across 13 months grouped by two dimensions. The reader should still follow the token. |

## What this means for the reader

- **"No cost data yet" is `Groups` being empty.** Treat `DataUnavailableException` the same way
  as a precaution, but the probe never saw it.
- **`Total` can't be used to tell the two states apart.** With a `GroupBy`, the fresh account
  returned `Total` with a zero amount, and the plain account returned `Total: {}`. Sum the groups
  instead.
- **A month before the account existed is not an error.** The fresh account returned an empty
  result for 2025-11, a year before it was created. Only a month beyond the 13-month limit raises
  `ValidationException`. So "AWS has no cost data for <month>" covers two cases: an empty result,
  and that exception.
- **Zero-amount groups are returned.** The plain account's current month has 13 groups, and 6 of
  them have an amount of exactly 0 (`AWS Lambda` among them). The reader must decide whether to
  show or drop them.
- **Tax arrives as its own service.** There is a SERVICE called `Tax`, whose only record type is
  `Tax`. The record-type filter removes it. Without the filter it would show up as a service row.
- **Unknown names must fall through.** The names don't follow a pattern that code could derive,
  so the reader should show Cost Explorer's own string for any service it has no label for. That
  matches decision 2 in the scope document.
- **The name table's three keys are `AWS Lambda`, `Amazon Simple Storage Service` and
  `Aurora DSQL`.** CLOUD-RUN-006's gap note (`AuroraDSQL` vs `AmazonAuroraDSQL`) goes away, but
  with a third spelling, not either of those two.
- **Credits are negative amounts under the service they pay for**, with RECORD_TYPE `Credit`.
  Without the filter, a service's amount is usage plus credit.

## SERVICE values

Exact strings, from `GetDimensionValues` over 2025-12-01 to 2027-01-01 in the plain account and
the DSQL account. The project account returned none. Where both accounts use a service, the
string is the same.

| Starkeep uses | SERVICE string |
|---|---|
| Lambda | `AWS Lambda` |
| S3 | `Amazon Simple Storage Service` |
| Aurora DSQL | `Aurora DSQL` (DSQL account only) |
| API Gateway | `Amazon API Gateway` |
| CloudFront | `Amazon CloudFront` |
| CloudWatch Logs | `AmazonCloudWatch` (no space) |
| KMS | `AWS Key Management Service` |
| Route 53 | `Amazon Route 53` |
| ACM | `AWS Certificate Manager` |
| Cognito | `Amazon Cognito` (DSQL account only) |
| CloudFormation | `AWS CloudFormation` (DSQL account only) |

Others seen in one account or both: `Amazon DynamoDB`, `Amazon Location Service`,
`Amazon Registrar`, `Amazon Relational Database Service`, `Amazon Simple Email Service`,
`Amazon Simple Notification Service`, `Amazon Simple Queue Service`,
`Amazon Virtual Private Cloud`, `AWS Amplify`, `AWS CloudShell`, `AWS CodePipeline`, `AWS Glue`,
`AWS Secrets Manager`, `AWS Step Functions`, `AWS X-Ray`, `CodeBuild`, `EC2 - Other`, `Tax`.

`AmazonCloudWatch`, `Aurora DSQL`, `CodeBuild` and `EC2 - Other` show why the strings have to be
read live and not guessed. Systems Manager and EventBridge don't appear in either account,
although Starkeep uses them. The probe can't tell whether that is because the accounts don't use
them or because they have no billed line items.

## RECORD_TYPE values

From `GetDimensionValues` over the same 12 months in the plain account and the DSQL account, and
from `GetCostAndUsage` grouped by SERVICE and RECORD_TYPE.

| RECORD_TYPE | Seen under | Reader |
|---|---|---|
| `Usage` | Every service except the two below | Keep |
| `Tax` | The `Tax` service only | Exclude (confirmed string) |
| `Credit` | One service, in two months of the DSQL account, as a negative amount | Exclude (confirmed string, and confirmed removed by the filter: A5b) |
| `Other` | `Amazon Registrar` only (domain registration) | Kept by the planned filter. Decide whether that is wanted. |

Not observed, so the strings are unconfirmed: refunds, RI fees, Savings Plan recurring fees. The
current reader's CUR names for them are `Refund`, `RIFee` and `SavingsPlanRecurringFee`. Cost
Explorer accepts those in a filter (A5), but accepting a string doesn't show it is the right one:
a wrong string is accepted too and matches nothing. `Credit` and `Tax` kept their CUR names,
which makes the other three likely but not certain.

Credits were the one that mattered. A Free plan project account pays for its usage with credits,
so with a wrong string the Costs view would have shown usage net of credits, which could be zero.

## Not settled

| Gap | Why | How to close it |
|---|---|---|
| RECORD_TYPE strings for refunds, RI fees, Savings Plan fees | None of the three accounts has them | An account that has them. They may never be seen. Starkeep buys no reservations or Savings Plans, so only refunds are likely in a Starkeep account. |
| Whether a project account's Free plan credits appear as `Credit` | The project account has no cost data yet | Re-run the probe there about a day after the first STA-148 deploy. `Credit` is confirmed in a plain account only. |
| The exact day the 13-month window moves | Only month boundaries were tried | Not needed. The reader asks for whole months. |
| Whether the admin-app role, with `ce:GetCostAndUsage` alone, can make the call | No caller was limited to that one action | STA-148's IAM permission tests and the live deploy. |

## The probe

`sta149-ce-probe.sh`: bash + AWS CLI + jq + python3. Read-only. It creates nothing, and every
call is a Cost Explorer read in `us-east-1`. It makes at most 11 requests, and made 7 in each
account. One more request was made by hand in the DSQL account (A5b).

Run: `AWS_PROFILE=<profile> ./sta149-ce-probe.sh 2>&1 | tee sta149-ce-probe-<kind>.log`, then
`grep '^RESULT' sta149-ce-probe-<kind>.log`.

The log prints the account ID and service names, with amounts reduced to `0` or `<nonzero>`. The
raw responses, with amounts, go to a temp directory. Neither is committed.

| Call | What it does |
|---|---|
| C1 | The reader's own request: this month, `MONTHLY`, `UnblendedCost`, grouped by SERVICE, End = first of next month. Falls back to End = tomorrow, then today, only if rejected. |
| C2, C3 | `GetDimensionValues` for RECORD_TYPE and SERVICE over the last 12 months. |
| C4 | `GetCostAndUsage` grouped by SERVICE and RECORD_TYPE over the last 12 months. |
| C5 | C1 with the record-type filter. |
| C6 | One month, 14 then 13 then 12 months back, stopping at the first that succeeds. |

### Verdict lines

| Verdict | Plain account | Project account | DSQL account |
|---|---|---|---|
| `future-end` | ACCEPTED | ACCEPTED | ACCEPTED |
| `this-month-shape` | periods=1 groups=13 nonzero_groups=7 next_page=none | periods=1 groups=0 nonzero_groups=0 next_page=none | periods=1 groups=16 nonzero_groups=10 next_page=none |
| `record-types` | count=3 | count=0 | count=4 |
| `services` | count=20 | count=0 | count=26 |
| `service-by-record-type` | periods=13 next_page=none | periods=13 next_page=none | periods=13 next_page=none |
| `filtered-request` | ACCEPTED groups=12 | ACCEPTED groups=0 | ACCEPTED groups=15 |
| `lookback` | 13 months ago ACCEPTED; 14 REJECTED | 13 months ago ACCEPTED; 14 REJECTED | 13 months ago ACCEPTED; 14 REJECTED |

## Follow-up checks in the project account, 2026-12-07

Two comments on STA-149 list eight more checks, from STA-148's requirements step
(`pipeline/sta-148/cost-source-options.md`) and its plan (`pipeline/sta-148/plan.md`), both on
branch `feat/sta-148-cost-source` at `82d5f9ec`. Five ran on 2026-12-07 at about 23:50Z. Three
could not run. Nothing is deployed in the project account: it has no Starkeep role and no stack.

Caller for every check: `assumed-role/AccountFullAccessRole`, the role `aws login` gives the
project's operator. Nothing was created or changed.

### Requirements step

| # | Check | Result |
|---|---|---|
| 1 | `aws cloudwatch list-metrics --namespace AWS/Billing --region us-east-1` | **Allowed, and empty:** `{"Metrics": []}`. No billing metric exists. |
| 1 | Can the operator turn on CloudWatch billing alerts on the Billing preferences page? | **No. The page does not exist for a project account.** The console redirects `billing/home#/preferences` to `costmanagement/home#/preferences` and shows: *"This feature is only available in enterprise AWS. In order to access certain features you have to transition to enterprise AWS."* There is no alerts setting to refuse. |
| 2 | `aws budgets describe-budgets` | **Allowed, and empty.** AWS has created no budget. This account has no spend limit set, so the check doesn't show what a spend limit creates. |
| 2 | Is `budgets:ModifyBudget` allowed? | **Yes, as far as policy goes.** `update-budget` on a budget name that doesn't exist returned `NotFoundException: Unable to get budget … the budget doesn't exist`, not an access denial. No real budget was modified, because there is none. |
| 3 | `aws freetier get-account-plan-state` | **Allowed.** It returned `accountPlanType: PAID`, `accountPlanStatus: ACTIVE` and `accountPlanRemainingCredits: 0.0 USD`. **It holds the credits left. It holds no end date:** there is no expiry field in the answer. This project account is on the Paid plan, so the check doesn't show what a Free plan account returns. |
| 4 | Open the console's Cost Explorer page as the project's operator | **Works.** `us-east-1.console.aws.amazon.com/costmanagement/home#/cost-explorer` loads the Cost Explorer report page, with empty figures. The console rewrites the host to an account-specific one and keeps the path. |
| 5 | `GetCostAndUsage` in a plain account where nobody has opened Cost Explorer | **Not run.** No such account was available. The three accounts probed on 2026-12-06 all answered. The project account answered on its first day, before anyone had opened the Cost Explorer page. |

The Cost Management menu in a project account has four entries only: Cost Explorer, Free Tier,
Budgets and Cost Optimization Hub.

### Plan

| # | Check | Result |
|---|---|---|
| 1 | `cur:DescribeReportDefinitions` in a project account: the exact error | **Denied, with `AccessDeniedException`.** Message: `User: <caller ARN> is not authorized to perform: cur:DescribeReportDefinitions on resource: arn:aws:cur:us-east-1:<account>:definition/ with an explicit deny in a service control policy: arn:aws:organizations::<management account>:policy/<org>/service_control_policy/<policy id>`. The wire body is `{"__type":"AccessDeniedException","Message":"…"}`. **Not run as the admin-app role**, which doesn't exist until a deploy. A service control policy denies every principal in the account, so the admin-app role should get the same message with its own ARN, but that is inference. |
| 2 | `starkeep cloud cost report on` refuses and starts no update | **Not run.** It needs a deploy of the STA-148 branch in the project account. |
| 3 | The teardown script's dry run skips step 7 without recording a failure | **The dry run can't show this: it never reaches step 7.** See below. Step 7's own code, run alone against the project account, takes the skip branch and records no failure. |

The policy id in the denial is not stable. It was `p-29y9ra3h` on 2026-12-06 01:41Z, `p-7lpbyy10`
seven minutes later, and `p-29y9ra3h` again on 2026-12-07. A check must match the words
"service control policy", as the plan's does, and never the id.

**Teardown dry run.** `scripts/teardown-cloud-data-server.sh --dry-run --prefix sta149-none
--region us-east-2`, from the branch, exited 0 with "Dry run of Cloud-data-server teardown:
nothing was deleted." and no failed lookup. But `--dry-run` prints the list of what a real run
would delete and exits before step 1. It makes no `describe-report-definitions` call, so it
passes whether or not step 7 is right. Its list still names `CUR report : <prefix>-billing` and
the billing bucket in an account that can have neither.

To test step 7 itself, its lines were run alone with the script's own `teardown-common.sh`
helpers. The describe call is read-only, and the delete branch can't be reached when the call is
denied. Result: `aws_probe` returned 2, the error matched `AccessDenied` and
`service control policy`, the step printed "The account allows no cost report, skipping.", and no
failure was recorded. A real teardown run in a project account was not done.

## Still to do on STA-149

The live deploy check, after STA-148 is implemented. It also covers the three follow-up checks
that could not run: the report read as the admin-app role, `starkeep cloud cost report on`, and a
real teardown run.

- A deploy succeeds in the plain account and in the project account.
- Neither deploy creates a CUR definition or a billing bucket.
- `starkeep cloud cost` and admin-web's Costs section show costs in both accounts, and the
  no-data message in a fresh one until Cost Explorer has data.
- Re-run this probe in the project account a day later, to see whether its Free plan credits
  appear as `Credit`.
