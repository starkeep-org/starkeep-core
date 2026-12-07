# STA-148 cost-source options

Written 2026-12-07 by the spec step of STA-148, on `feat/sta-148-cost-source` at `4c2389e5`. Evidence: the STA-147 findings (row D12) on `origin/STA-147`, the STA-149 Cost Explorer probe on `origin/STA-149`, the ticket's scope document "Cost Explorer instead of CUR: scope" in Linear, AWS documentation read on 2026-12-07, and the read-only probes in section "Probes run on 2026-12-07".

## Problems this comparison answers

1. A deploy into an `aws signup` project account fails, because AWS's managed policies deny the legacy Cost and Usage Report (CUR) that every deploy creates.
2. The replacement must still give operators a view of their costs, on both account kinds.
3. The owner avoided Cost Explorer before because each API request costs money, so the comparison has to show what each source costs per deployment per month.
4. The ticket's author names Data Exports as AWS's suggested replacement, and the owner asks whether Data Exports could serve instead.

## The owner's choice

On 2026-12-07 the owner answered F30 with option 4 of this document (Cost Explorer on request), and kept option 1 (the legacy report) as an opt-in wherever the account allows it, because the report is free. A deployment that already holds the report keeps it by default. This answer changes two conclusions below:

- The legacy report stays a live source in plain accounts. The "Status" line of option 1 no longer argues for removing it, and the report's permissions stay in the deploy roles.
- Turning the report off follows F31 option 5 only on the operator's request: the update deletes the report definition and keeps the bucket and its files.

The requirements in ~/projects/starkeep/starkeep-core-sta-148/pipeline/sta-148/requirements.md hold the resulting design.

## Bottom line

- Data Exports is not a live option for project accounts. AWS's project-account policies deny `bcm-data-exports:CreateExport`, and STA-147 confirmed the denial live twice. Data Exports could replace the legacy report only in plain accounts, which leaves project accounts with no source.
- Cost Explorer is the only source that is confirmed in both account kinds and gives the same per-service, month-to-date numbers as today. The project-account policies allow `ce:*`, and STA-149 called `GetCostAndUsage` successfully in a project account.
- Cost Explorer's charge is small when the reader bounds its requests. With a six-hour cache shared by the CLI and admin-web, one computer pays at most about $1.24 a month, and realistic use costs $0.10 to $0.50. Without a cache, an operator who reloads the dashboard often pays about $12 a month, more than a small deployment's own bill.
- AWS Budgets and CloudWatch billing metrics cost nothing to read, but neither fits well. Budgets give one total per budget, so per-service numbers need one budget per service. CloudWatch billing metrics need an irreversible billing preference that a project account probably cannot set.
- A link to the AWS console costs nothing and works everywhere, but shows nothing in Starkeep itself.

## What Cost Explorer costs per deployment per month

AWS charges $0.01 for each Cost Explorer API request (Cost Explorer pricing page, read 2026-12-07). The reader makes one request per month shown: STA-149 and this step's probes saw no pagination at up to 26 services. Console use is free.

The admin-web Dashboard asks for costs each time the page mounts and after each action that refreshes the whole page. The CLI asks once per `starkeep cloud cost` run. The figures below assume one admin computer and three usage profiles:

- Occasional use means 8 dashboard loads and 2 CLI runs a month.
- Regular use means 5 dashboard loads a day on 22 days and 10 CLI runs.
- Heavy use means 40 dashboard loads a day on 30 days, as during development, and 60 CLI runs.

| Variant                       | Occasional | Regular     | Heavy         |
| ----------------------------- | ---------- | ----------- | ------------- |
| No cache                      | $0.10      | $1.20       | $12.60        |
| admin-web memory cache, 6 h   | $0.10      | $0.54       | up to $2.70   |
| Shared disk cache, 6 h        | $0.10      | about $0.50 | at most $1.24 |
| On request, shared cache, 6 h | $0.02      | about $0.22 | at most $1.24 |
| Opt-in, left off              | $0         | $0          | $0            |

Notes on the figures:

- The memory-cache row follows the scope document's design: an in-memory cache in the admin-web server and no cache in the CLI. Each admin-web restart empties the cache, and the heavy figure assumes three restarts a day.
- The shared disk cache row assumes one cache file on the computer that both admin-web and the CLI read, so restarts and CLI runs reuse a recent answer. The ceiling is four requests a day for the current month (24 h / 6 h), or 124 requests in a 31-day month. A 12-hour lifetime halves the ceiling to $0.62.
- The on-request row assumes the Costs section loads only when the operator asks, and the occasional operator looks twice a month. An operator who never looks pays nothing.
- Each past month shown costs one more request. A closed month's numbers change little after the month's invoice, so a past month can stay cached much longer.
- Each extra admin computer has its own cache and adds its own requests.
- Cost Explorer's own charges appear in the Costs table as one more service row, because the account pays them.

For scale: the live deployment's own bill for this month runs at a few dollars a month, judged from the probe on 2026-12-07. An uncached heavy user would pay more for the cost view than for most services in the table.

## The options

### 1. Legacy Cost and Usage Report (today)

- Plain account: available. Every deploy since the cost view shipped creates the report.
- Project account: denied. STA-147 row D12 found `cur:*` absent from every project-account policy list, and `PutReportDefinition` failed live with an explicit SCP deny.
- Money: no charge for the report. The billing bucket stores one small gzip CSV per month (the report overwrites itself), and reads cost fractions of a cent.
- Granularity: per service by AWS product code (`AWSLambda`, `AmazonS3`, `AuroraDSQL`), month to date. Past months only from the deploy's date on, because the report does not backfill.
- Delay: AWS delivers the report about once a day.
- Permissions: the cloud-data-server role and its temp install policy hold `cur:*Definition*` and admin rights on the `-billing-*` bucket. The admin-app role reads the bucket.
- Operator setup: none.
- Existing installations: unchanged.
- Status: AWS now calls the report "legacy" and recommends Data Exports. A search on 2026-12-07 found no announced end date for the report itself.

### 2. Data Exports (CUR 2.0)

- Plain account: available (unverified in this account; no write probe was allowed).
- Project account: denied. `bcm-data-exports:*` is absent from every project-account policy list, and `CreateExport` failed live with an explicit SCP deny in both STA-147 runs.
- Money: no charge for the export itself; S3 storage as for the legacy report.
- Granularity: per service and per line item, month to date. Past months from creation on (backfill not checked).
- Delay: about daily, like the legacy report (not re-checked).
- Permissions: the deploy needs `bcm-data-exports:CreateExport` (and possibly `cur:PutReportDefinition`; unverified), a bucket, and a bucket policy for the billing services. The admin-app role reads the bucket, as today.
- Operator setup: none.
- Existing installations: the same migration problem as any removal of the legacy report (owner question F31), plus a new export to create.
- Verdict: Data Exports does not solve problem 1. Used only in plain accounts, it means two readers and two deploy paths, and it gains the operator nothing visible over the legacy report.

### 3. Cost Explorer API, loaded automatically

- Plain account: available. This step's probe called `GetCostAndUsage` in the owner's plain account with the reader's exact request.
- Project account: available. `ce:*` is on the Free plan and Paid plan allow lists and on the `us-east-1` regional allow list, and STA-149 called the API successfully in a project account on its first day.
- Money: see section "What Cost Explorer costs per deployment per month". With a shared six-hour cache: about $0.10 to $0.50 a month for realistic use, at most $1.24 per computer.
- Granularity: per service by display name (`AWS Lambda`, `Amazon Simple Storage Service`, `Aurora DSQL`), month to date. Past months: the current month plus 13 months back, available from the first day, including months before the deploy.
- Delay: AWS updates the data at least once every 24 hours (AWS's "Enabling Cost Explorer" page). This step's probe at 18:46 UTC already saw cost for the same day, and every day carried `Estimated: true`.
- Permissions: `ce:GetCostAndUsage` on `"*"` for the admin-app role only. Cost Explorer has no resource-level ARNs, so the grant covers the whole account, as the legacy report already does.
- Operator setup: in a plain account, Cost Explorer must have been opened once in the AWS console. AWS's page says: "You can't enable Cost Explorer using the API." STA-149 suggests project accounts come enabled. Existing installations need a bootstrap stack update for the new grant.
- Existing installations: the reader works whether or not the legacy report still exists, so the reader change can ship before the deploy change.

### 4. Cost Explorer API, on request

The same source as option 3. The dashboard's Costs section shows a button and asks Cost Explorer only when the operator presses it. `starkeep cloud cost` already asks only when the operator runs it.

- Availability, granularity, delay, permissions and setup: as option 3.
- Money: nothing for an operator who never looks; about $0.02 to $0.22 a month for occasional to regular use; at most $1.24 per computer with the shared six-hour cache.
- Operator experience: one click before the numbers appear, and a cached answer shows without a new charge.

### 5. Cost Explorer API, operator opt-in

The same source as option 3, behind a setting that is off by default. With the setting off, the Costs section shows only a link to the AWS console (option 8).

- Availability, granularity, delay, permissions and setup: as option 3, plus turning the setting on.
- Money: $0 while off; as option 3 once on.
- Operator experience: an operator has to find and understand the setting before the view shows anything. The CLI would need its own rule, such as treating each run as consent.

### 6. CloudWatch billing metrics

`AWS/Billing` `EstimatedCharges`, with the dimensions `Currency` and `ServiceName`, in `us-east-1`.

- Plain account: available only after someone turns on "Receive CloudWatch Billing Alerts" in the Billing preferences. AWS's page says: "After you enable billing alerts, you can't disable data collection." The preference needs the root user or an IAM user with billing access. In the owner's account the preference is off: `list-metrics` returned no `AWS/Billing` metrics.
- Project account: probably unavailable. The read actions `cloudwatch:Get*` and `cloudwatch:List*` are allowed in `us-east-1`, but the preference lives in the Billing console, and the project SCP `DenyBillingOperations` denies `billing:*`. AWS also says member accounts get billing metrics only when the payer account turns the preference on, and a project account's payer is AWS's managed organization. Unverified: needs the STA-149 live check.
- Money: effectively nothing. `GetMetricStatistics` falls under CloudWatch's free API allowance (pricing not re-checked this session).
- Granularity: per service, as a cumulative month-to-date estimate; past months from metric history (CloudWatch keeps hourly points for 15 months). The service names could not be checked, because the account has no billing metrics. Whether the estimate includes tax and credits is unverified, and the dimensions offer no way to remove them.
- Delay: AWS sends the estimate "several times daily".
- Permissions: `cloudwatch:GetMetricStatistics` (or `GetMetricData`) on `"*"` for the admin-app role.
- Operator setup: the irreversible billing preference, in the console, before any number shows; a bootstrap stack update.
- Existing installations: as option 3.

### 7. AWS Budgets API

- Plain account: available. The owner's account holds one budget, `starkeep-starkeep-monthly`, a monthly cost budget with no filters. Its `ActualSpend` matched Cost Explorer's month-to-date total to the cent. The current code creates no budget; an April 2026 branch (`aaron/2026-04-28/costManagement`, commits `682724b6` and `67a33ffd`) tried Budgets and Cost Explorer in admin-web, and the budget probably dates from it.
- Project account: probably available. `budgets:*` is on the Free plan and Paid plan allow lists and on the `us-east-1` allow list. Unverified live.
- Money: free. AWS's pricing page says: "You can monitor and receive notifications on your budgets free of charge." Only action-enabled budgets beyond two, and delivered reports, cost money.
- Granularity: one month-to-date total per budget, plus AWS's month-end forecast. Per-service numbers need one budget per service, with a cost filter each, so the deploy would create budgets for Lambda, S3 and Aurora DSQL, and "everything else" would be the total minus their sum. Past months come from `DescribeBudgetPerformanceHistory`, probably only from each budget's creation on (unverified).
- Delay: the same data as Cost Explorer, which matched to the cent in the probe.
- Permissions: the deploy needs `budgets:ModifyBudget` to create the budgets; the admin-app role needs `budgets:ViewBudget`. Teardown must remove the budgets.
- Operator setup: none beyond a bootstrap stack update.
- Existing installations: the same report-removal migration as option 3, plus new resources in the deploy.
- Verdict: free, but the per-service table becomes a few fixed rows plus "other", and the deploy gains resources to create and tear down.

### 8. No in-app cost, with a link to the AWS console

- Plain account: available.
- Project account: available as a link. Whether the project account's console shows the Cost Explorer pages to the operator is unverified; the console's Cost Explorer uses `ce:*`, which the project policies allow.
- Money: none. Console use is free.
- Granularity: whatever the AWS console shows, which is more than Starkeep shows today.
- Delay: as Cost Explorer.
- Permissions: none. All billing permissions leave the Starkeep roles.
- Operator setup: sign in to the AWS console. In a plain account, open Cost Explorer once (the same one-time step as option 3).
- Existing installations: the same report-removal migration as option 3, and the CLI command and the Costs table go away or turn into the link.

### Other sources considered

- The Free Tier API is no cost source. `freetier:GetFreeTierUsage` reports usage against free-tier limits, not dollars: 13 items in the owner's account, all "Always Free". For a project account on the Free plan, `GetAccountPlanState` (not probed; outside this step's allowed calls) should report the credits left and the plan's end date. Credits left matter more to that operator than month-to-date costs, which makes a separate ticket worth considering.
- A scheduled cloud job could call Cost Explorer once or a few times a day and store the answer for every admin computer. The charge becomes fixed, $0.30 to $1.20 a month whether or not anyone looks. The job needs a Cost Explorer grant for a cloud role and a stored copy, which widens the permissions and adds infrastructure for little gain over a local cache.
- Cost Anomaly Detection sends alerts and offers no per-service table, so it does not replace the view.

### Summary table

| Option                      | Plain            | Project      | Typical $/month  | Per service |
| --------------------------- | ---------------- | ------------ | ---------------- | ----------- |
| 1 Legacy report             | yes              | denied       | ~0               | yes         |
| 2 Data Exports              | yes              | denied       | ~0               | yes         |
| 3 Cost Explorer, auto       | yes              | yes          | 0.10–0.50 cached | yes         |
| 4 Cost Explorer, on request | yes              | yes          | 0–0.22           | yes         |
| 5 Cost Explorer, opt-in     | yes              | yes          | 0 off            | yes         |
| 6 CloudWatch billing        | after preference | probably not | ~0               | yes         |
| 7 Budgets                   | yes              | probably     | 0                | fixed rows  |
| 8 Console link              | yes              | probably     | 0                | in console  |

## Probes run on 2026-12-07

All probes ran in the operator's default AWS profile (a plain account that holds the live deployment `starkeep`) between 18:40 and 18:50 UTC, as an IAM user. None wrote anything. Account IDs and dollar amounts stay out of this document.

1. `aws sts get-caller-identity`: an IAM user in the plain account.
2. `aws cloudwatch list-metrics --namespace AWS/Billing --region us-east-1`: exit 0, no metrics. The billing-alerts preference is off in this account.
3. `aws cloudwatch get-metric-statistics --region us-east-1 --namespace AWS/Billing --metric-name EstimatedCharges --dimensions Name=Currency,Value=USD --start-time 2026-12-01T00:00:00Z --end-time 2026-12-07T00:00:00Z --period 21600 --statistics Maximum`: exit 0, `Datapoints: []`.
4. `aws budgets describe-budgets --account-id <account>` (run twice): one budget, `starkeep-starkeep-monthly`, type `COST`, `MONTHLY`, no cost filters, with `ActualSpend` and `ForecastedSpend`. Its cost types include tax, credits and refunds.
5. `aws freetier get-free-tier-usage --region us-east-1`: exit 0, 13 items over 7 services, all of type "Always Free", no next token.
6. `aws ce get-cost-and-usage --region us-east-1 --time-period Start=2026-12-01,End=2027-01-01 --granularity MONTHLY --metrics UnblendedCost --group-by Type=DIMENSION,Key=SERVICE --filter '{"Not":{"Dimensions":{"Key":"RECORD_TYPE","Values":["Tax","Credit","Refund","RIFee","SavingsPlanRecurringFee"]}}}'` (the reader's request; $0.01): exit 0, one period, `Estimated: true`, 15 service groups, 7 of them nonzero, no next token. The services include `AWS Lambda`, `Amazon Simple Storage Service`, `Aurora DSQL`, `AmazonCloudWatch` and `EC2 - Other`, the same strings STA-149 found.
7. `aws ce get-cost-and-usage --region us-east-1 --time-period Start=2026-12-01,End=2026-12-08 --granularity DAILY --metrics UnblendedCost --group-by Type=DIMENSION,Key=RECORD_TYPE` ($0.01): exit 0, seven daily periods, each `Estimated: true` and nonzero, today's included. Record types `Usage` on every day and `Tax` on the first day only, at zero. The total equals call 6's filtered total and the budget's `ActualSpend` to the cent.
8. `aws iam simulate-principal-policy --policy-source-arn arn:aws:iam::<account>:role/starkeep-app-admin-role --action-names ce:GetCostAndUsage cloudwatch:GetMetricStatistics budgets:ViewBudget freetier:GetFreeTierUsage`: all four `implicitDeny`. A second call for `s3:GetObject` on a `starkeep-billing-*` object: `allowed`. The live admin-app role can read only the legacy report today, so every new source needs a bootstrap stack update before an existing deployment can use it.

Two of the three allowed Cost Explorer calls ran, costing $0.02.

## Items for the STA-149 live check in a project account

1. Run `aws cloudwatch list-metrics --namespace AWS/Billing --region us-east-1`, and check whether the Billing preferences page lets the operator turn on CloudWatch billing alerts or refuses under `DenyBillingOperations`.
2. Run `aws budgets describe-budgets`, note any budget AWS created for the spend limit, and check whether `budgets:ModifyBudget` is allowed.
3. Run `aws freetier get-account-plan-state`, and record whether the answer holds the credits left and the plan's end date.
4. Open the AWS console's Cost Explorer page as the project's operator, to confirm the link target of options 4, 5 and 8 works there.
5. Call `GetCostAndUsage` as the admin-app role holding only `ce:GetCostAndUsage` (already on STA-149's list).
6. Re-run the STA-149 probe a day after the first deploy, to see whether Free plan credits arrive as `Credit` (already on STA-149's list).
7. In a plain account where nobody has opened Cost Explorer, call `GetCostAndUsage` and record the error, so the reader can tell the operator to open Cost Explorer once.
8. In a project account, call `aws cur describe-report-definitions --region us-east-1` as the principal that runs the report switch's account check, and record whether the call is denied and with which error code. The switch refuses the report on that denial (requirement 4).
9. In a project account, confirm that a new deploy creates no report, no billing bucket and no bucket policy, and finishes (requirements 1 and 2).

## Sources

- AWS, "Managed policies for your organization" (`accounts/latest/reference/scps-and-rcps-for-projects`), read 2026-12-07: `budgets:*`, `ce:*`, `freetier:*` and `cloudwatch:Get*`/`List*` on the `UsEast1Partitional` allow list; `cloudwatch:*`, `budgets:*`, `ce:*`, `freetier:*` on the Free plan and Paid plan lists; `cur:*` and `bcm-data-exports:*` on none of them; `DenyBillingOperations` denies `billing:*`.
- AWS, "Enabling Cost Explorer" (`cost-management/latest/userguide/ce-enable`), read 2026-12-07.
- AWS, "Create a billing alarm to monitor your estimated AWS charges" (CloudWatch user guide), read 2026-12-07.
- AWS Cost Explorer pricing and AWS Budgets pricing pages, read 2026-12-07.
- AWS, "Migrating from CUR to Data Exports CUR 2.0" and "Legacy Cost and Usage Reports" (search results, 2026-12-07): Data Exports is AWS's recommended path; no end date found for the legacy report.
