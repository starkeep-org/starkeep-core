# Cloud runtime

This file specifies what users see of a Starkeep deployment while it runs in AWS. The cloud operator watches the cloud from the computer that deployed it: the cloud Data Server card on the admin-web dashboard, the cloud's logs and resources in the AWS console, the deploy log's edge signing key, the job dispatcher, the limits that keep a flood from running up the bill, and the permission simulator in `packages/iam-permission-tests`. The cloud operator also reads the dashboard's Costs section, which needs a sign-in with cloud operator rights. The local operator opens the admin-web Storage page. The member uses cloud apps that must keep working while the deployment is busy. The app developer hosts an app's server half and build files through `@starkeep/app-client`, and receives the cloud data server's generic answers for errors and load. Each route's own outcomes belong to the file that owns the route.

Related files:

- [cloud-setup.md](cloud-setup.md): deploying and tearing down the cloud, the wizard's deployment summary, custom domains, the permission boundary as the cloud operator meets it, and the schema a deploy creates.
- [app-lifecycle.md](app-lifecycle.md): installing and updating cloud apps, publishing their build files at install, and the install's checks of routes and cold starts.
- [users-and-access.md](users-and-access.md): admin-web sign-in, the signed-out redirect, pages that answer only on the cloud's address, and request signatures.
- [app-data.md](app-data.md): job runs as members and app developers see them, and timestamps that read back alike on both surfaces.
- [common-data.md](common-data.md): signed file links, the thaw rate limit, and public links at the edge.
- [sync.md](sync.md): sync that resumes after the cloud comes back.
- [residency-and-stand-ins.md](residency-and-stand-ins.md): the Storage page's controls.
- [uploads-and-file-bytes.md](uploads-and-file-bytes.md): uploading file bytes to the cloud's storage.

## The cloud's health on the dashboard

The Cloud section of the admin-web dashboard holds a "Data Server" card once this computer deployed the cloud. The card checks the cloud's public liveness address, which needs no sign-in, each time the dashboard loads or refreshes.

```gherkin
@cloud
Scenario: [CLOUD-RUN-001] A cloud operator sees the cloud Data Server card read "Running" when the cloud answers
  # Intent: confirmed
  Given a cloud operator deployed the cloud from this computer
  And the cloud is up
  When the cloud operator opens the admin-web dashboard
  Then the Cloud section shows a "Data Server" card with a "Built-in" badge and a spinner while the check runs
  And the spinner turns into a "Running" badge once the cloud answers
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-002] A cloud operator sees "Offline" and the reason when the cloud does not answer
  # Intent: confirmed
  # Note: A check that gets no answer within eight seconds, or fails at the network, shows the browser's error message after the colon instead of a status. A cloud that is only busy at its concurrency limit is CLOUD-RUN-070.
  Given a cloud operator deployed the cloud from this computer
  And the cloud fails every request with "500 Internal Server Error"
  When the cloud operator opens the admin-web dashboard
  Then the cloud Data Server card shows an "Offline" badge
  And the card says "Could not reach the cloud data server: 500 Internal Server Error"
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-070] A cloud operator sees "Offline" while the cloud is only too busy to answer the dashboard's check
  # Intent: unclear
  Given a cloud operator deployed the cloud from this computer
  And the deployment is at its concurrency limit, so the cloud answers the dashboard's check with "503 Service Unavailable"
  When the cloud operator opens the admin-web dashboard
  Then the cloud Data Server card shows an "Offline" badge
  And the card says "Could not reach the cloud data server: 503 Service Unavailable"
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-003] A cloud operator sees "Running" even while the cloud's database cannot be reached
  # Intent: unclear
  Given a cloud operator deployed the cloud from this computer
  And the cloud's functions answer, but its database refuses every connection
  When the cloud operator opens the admin-web dashboard
  Then the cloud Data Server card shows "Running"
  And the card gives no sign that the database is down
```

```gherkin
@cloud
Scenario Outline: [CLOUD-RUN-004] A cloud operator sees on the card whether this browser holds a sign-in with cloud operator rights
  # Intent: confirmed
  # Note: A signed-in card also shows the signed-in account's email address under its name, and its menu adds "Sign out of admin" below "Manage deployment…". Signing in and out belongs to users-and-access.md.
  Given a cloud operator deployed the cloud from this computer
  And this browser <session>
  When the cloud operator opens the admin-web dashboard
  Then the cloud Data Server card shows the badge "<badge>"
  And the card's main button reads "<button>"

  Examples:
    | session                                     | badge                  | button           |
    | holds a sign-in with cloud operator rights  | Signed in as admin     | View Costs       |
    | holds no sign-in with cloud operator rights | Not signed in as admin | Sign in as admin |
```

Behaviors owned elsewhere:

- The wizard's own summary of the deployed cloud and its reachability: CLOUD-SETUP-047 in [cloud-setup.md](cloud-setup.md).
- The way back into the wizard through "Manage deployment…": CLOUD-SETUP-002 in [cloud-setup.md](cloud-setup.md).
- A computer that joined someone else's cloud, which shows no cloud card: CLOUD-SETUP-004 in [cloud-setup.md](cloud-setup.md).
- A local operator refused at admin-web's sign-in for lacking cloud operator rights: ACCESS-002 in [users-and-access.md](users-and-access.md).

## What the cloud runs, from the terminal

`starkeep cloud status` compares what the cloud runs with this checkout and its app folders. It reads the cloud as the cloud operator's admin session, and reads the bootstrap stack with the terminal's AWS credentials when the terminal holds them for the deployment's account.

```gherkin
@local @cloud
Scenario: [CLOUD-RUN-071] A cloud operator sees the bootstrap stack, the cloud data server, Drive, and each cloud app against this checkout
  # Intent: confirmed
  # Note: Coverage before the migration: No test runs "starkeep cloud status".
  # Note: The bootstrap check makes a change set and deletes it, so the stack itself never changes.
  Given the cloud operator is signed in as the admin on the computer that deployed the cloud
  And the terminal holds AWS credentials for the deployment's account
  When the cloud operator runs "starkeep cloud status"
  Then the output shows "BOOTSTRAP" with the stack's status and whether it matches this checkout's template
  And the output shows "CLOUD DATA SERVER" with the commit and branch it was deployed from, and whether it is current, behind, or runs commits this checkout lacks
  And the output shows "DRIVE" as current or behind this checkout
  And the output lists each cloud app under "APPS" with the commit its last install built from, and whether it is current or behind its folder
```

```gherkin
@local @cloud
Scenario: [CLOUD-RUN-072] A cloud operator whose terminal holds no AWS credentials for the account still sees what the cloud runs
  # Intent: confirmed
  # Note: Coverage before the migration: No test runs "starkeep cloud status" without the account's AWS credentials.
  Given the cloud operator is signed in as the admin
  And the terminal holds no AWS credentials, or credentials for another account
  When the cloud operator runs "starkeep cloud status"
  Then the BOOTSTRAP line says "unknown:" with the reason and that the bootstrap stack needs the account's AWS credentials
  And the output still shows the cloud data server, Drive, and the cloud apps
```

```gherkin
@local @cloud
Scenario: [CLOUD-RUN-073] A cloud operator is told what to do about a cloud that is behind, or one that runs commits this checkout lacks
  # Intent: confirmed
  # Test: packages/operator/__tests__/deployment-state.test.ts › "comparePlatform > is behind when the checkout has platform commits the cloud lacks"
  # Test: packages/operator/__tests__/deployment-state.test.ts › "comparePlatform > is ahead when the cloud runs a branch's commits, and diverged when both sides moved"
  # Test: packages/operator/__tests__/deployment-state.test.ts › "comparePlatform > names uncommitted changes when the commits match but the code differs"
  # Test: packages/operator/__tests__/deployment-state.test.ts › "comparePlatform > says to fetch a recorded commit the repository lacks"
  # Coverage: partial. `packages/operator/__tests__/deployment-state.test.ts` › "comparePlatform is behind when the checkout has platform commits the cloud lacks", "is ahead when the cloud runs a branch's commits, and diverged when both sides moved", "names uncommitted changes when the commits match but the code differs", and "says to fetch a recorded commit the repository lacks" (unit) cover the comparison. No test runs the command.
  Given the cloud operator is signed in as the admin
  When the cloud data server is behind this checkout and the cloud operator runs "starkeep cloud status"
  Then the output ends with "Run `starkeep update --platform --cloud` to redeploy the cloud data server and Drive."
  When the cloud data server instead runs commits this checkout lacks
  Then the output ends with "The cloud runs commits this checkout lacks. Check out the branch the cloud runs before you redeploy."
```

```gherkin
@local @cloud
Scenario: [CLOUD-RUN-074] A cloud operator's "starkeep status" reads only this computer, so it never keeps the admin session going
  # Intent: confirmed
  # Note: Coverage before the migration: No test checks that `starkeep status` leaves the admin session's last use alone.
  # Note: "starkeep cloud status" shows the cloud's drift (CLOUD-RUN-071). A status bar that polls "starkeep status" would otherwise keep the admin session alive past the twelve idle hours of ACCESS-198.
  Given the cloud operator is signed in as the admin on this computer
  And the cloud data server is behind this checkout
  When the cloud operator runs "starkeep status"
  Then the output shows this computer's services, its cloud address, its sync sign-in, and the admin session
  And the output says nothing about what the cloud runs
  And the admin session's idle time is unchanged
```

## Costs

The dashboard's Costs section shows this month's cost by service from one of two sources. With the deployment's cost report on, the section reads the AWS cost and usage report, which costs nothing to read and which AWS delivers to the deployment's billing bucket about once a day. With the report off, as a new deployment starts, the section asks Cost Explorer only when the cloud operator clicks "Show costs", because AWS charges $0.01 for each Cost Explorer request. Admin-web and `starkeep cloud cost` on one computer share each Cost Explorer answer for six hours. Both sources bill the whole AWS account, not only the deployment. The section appears on the computer that deployed the cloud, under the cloud apps. Turning the report on and off belongs to [cloud-setup.md](cloud-setup.md) (CLOUD-SETUP-202 to CLOUD-SETUP-204).

```gherkin
@cloud
Scenario Outline: [CLOUD-RUN-005] A cloud operator sees each service's month-to-date and projected cost, and the totals
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/costs-section.test.tsx › "with the cost report on > shows each service from the largest cost down, with the projection and the totals"
  # Test: apps/admin-web/__tests__/costs-section.test.tsx › "with the cost report off > asks on Show costs, and shows the table with As of and the time of the request"
  # Test: apps/admin-web/__tests__/costs.test.ts › "a stack with a delivered report > totals the report by service, under the names the dashboard shows"
  # Test: apps/admin-web/__tests__/costs.test.ts › "a stack whose cost report is off > asks on ask: true, and serves the same answer after a restart within six hours"
  # Note: The table lists services from the largest month-to-date cost down. A table from Cost Explorer also shows "As of" with the answer's time (CLOUD-RUN-091).
  Given a cloud operator is signed in to admin-web on the computer that deployed the cloud
  And the cloud's cost report is <report>
  And <source> holds $1.20 for Lambda and $0.30 for S3 this month
  When the cloud operator <looks>
  Then the section says "Includes both Starkeep and non-Starkeep service costs."
  And a table lists "Lambda" with $1.20 and then "S3" with $0.30 under "Month-to-date", each with a "Projected" amount
  And a "Total" row shows $1.50 month-to-date

  Examples:
    | report | source          | looks                                                |
    | on     | the cost report | opens the dashboard's Costs section                  |
    | off    | Cost Explorer   | clicks "Show costs" in the dashboard's Costs section |
```

```gherkin
@cloud
Scenario Outline: [CLOUD-RUN-006] A cloud operator sees Aurora DSQL's cost under the name "Aurora DSQL"
  # Intent: confirmed
  # Review: packages/operator/__tests__/costs.test.ts › "the cost report's rows" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: packages/operator/__tests__/costs.test.ts › "the cost report's rows > shows the report's AuroraDSQL as Aurora DSQL"
  # Test: packages/operator/__tests__/costs.test.ts › "the cost report's rows > shows the report's AmazonAuroraDSQL as Aurora DSQL"
  # Test: packages/operator/__tests__/costs.test.ts › "labelServiceCosts > labels Cost Explorer's names for Lambda, S3 and Aurora DSQL, and keeps every other name"
  Given a cloud operator is signed in to admin-web on the computer that deployed the cloud
  And the cloud's cost report is <report>
  And <source> holds $2.02 for the deployment's database this month
  When the cloud operator <looks>
  Then the table lists "Aurora DSQL" with $2.02 month-to-date

  Examples:
    | report | source          | looks                                                |
    | on     | the cost report | opens the dashboard's Costs section                  |
    | off    | Cost Explorer   | clicks "Show costs" in the dashboard's Costs section |
```

```gherkin
@cloud
Scenario Outline: [CLOUD-RUN-007] A cloud operator sees Lambda, S3, and Aurora DSQL listed even when one costs nothing yet
  # Intent: unclear
  # Test: packages/operator/__tests__/costs.test.ts › "labelServiceCosts > lists Lambda, S3 and Aurora DSQL at $0.00 when they cost nothing"
  # Test: apps/admin-web/__tests__/costs-section.test.tsx › "with the cost report on > shows each service from the largest cost down, with the projection and the totals"
  Given a cloud operator is signed in to admin-web on the computer that deployed the cloud
  And the cloud's cost report is <report>
  And this month's database use so far stays inside AWS's free tier
  When the cloud operator <looks>
  Then the table lists "Aurora DSQL" with $0.00 month-to-date and $0.00 projected
  And the table lists "Lambda" and "S3" too, at $0.00 when they cost nothing

  Examples:
    | report | looks                                                |
    | on     | opens the dashboard's Costs section                  |
    | off    | clicks "Show costs" in the dashboard's Costs section |
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-008] A cloud operator sees another service's cost from Cost Explorer under the name the AWS console shows
  # Intent: confirmed
  # Test: packages/operator/__tests__/costs.test.ts › "labelServiceCosts > labels Cost Explorer's names for Lambda, S3 and Aurora DSQL, and keeps every other name"
  # Test: apps/admin-web/__tests__/costs-section.test.tsx › "with the cost report off > shows a Cost Explorer service under the name the AWS console shows"
  # Note: The owner's answer to F32 (2026-12-07), option 1: the table shows Cost Explorer's display name, such as "Amazon DynamoDB", the name the AWS console's Cost Explorer page shows. With the cost report on, CLOUD-RUN-093 holds.
  Given a cloud operator is signed in to admin-web on the computer that deployed the cloud
  And the cloud's cost report is off
  And the AWS account also runs a DynamoDB table outside Starkeep, which cost $0.40 this month
  When the cloud operator clicks "Show costs" in the dashboard's Costs section
  Then the table lists "Amazon DynamoDB" with $0.40 month-to-date
  And the total includes the $0.40
```

```gherkin
@cloud
Scenario Outline: [CLOUD-RUN-009] A cloud operator sees no row for another service whose cost rounds to $0.00
  # Intent: unclear
  # Test: packages/operator/__tests__/costs.test.ts › "labelServiceCosts > leaves out another service whose cost rounds to $0.00"
  Given a cloud operator is signed in to admin-web on the computer that deployed the cloud
  And the cloud's cost report is <report>
  And the AWS account's DynamoDB table outside Starkeep cost $0.00000075 this month
  When the cloud operator <looks>
  Then the table shows no row for DynamoDB

  Examples:
    | report | looks                                                |
    | on     | opens the dashboard's Costs section                  |
    | off    | clicks "Show costs" in the dashboard's Costs section |
```

```gherkin
@cloud
Scenario Outline: [CLOUD-RUN-010] A cloud operator's costs leave out tax, credits, and refunds
  # Intent: confirmed
  # Test: packages/operator/__tests__/costs.test.ts › "the cost report's rows > leaves out tax, credits, refunds, reserved-instance and Savings Plan recurring fees"
  # Test: apps/admin-web/__tests__/costs.test.ts › "a stack with a delivered report > leaves tax and credits out, which are not what the stack costs to run"
  # Test: packages/operator/__tests__/cost-explorer.test.ts › "fetchCostExplorerCosts > asks for the month's unblended cost by service, without tax, credits, refunds and fees"
  # Note: Reserved-instance fees and recurring Savings Plan fees stay out too. The section shows what the services cost to run, not the bill after tax and credits. Other charges, such as a domain registration, stay in.
  Given a cloud operator is signed in to admin-web on the computer that deployed the cloud
  And the cloud's cost report is <report>
  And <source> holds $1.20 of Lambda use, a $0.10 tax line, and a $0.50 credit this month
  When the cloud operator <looks>
  Then the table lists "Lambda" with $1.20 month-to-date
  And the total shows $1.20

  Examples:
    | report | source          | looks                                                |
    | on     | the cost report | opens the dashboard's Costs section                  |
    | off    | Cost Explorer   | clicks "Show costs" in the dashboard's Costs section |
```

```gherkin
@cloud
Scenario Outline: [CLOUD-RUN-011] A cloud operator sees the month projected from the days elapsed so far
  # Intent: confirmed
  # Test: packages/operator/__tests__/costs.test.ts › "projectFullMonth > scales each cost from the days elapsed to the whole month"
  # Test: packages/operator/__tests__/read-costs.test.ts › "readCosts with the report on > reads the report, with the projection, and never asks Cost Explorer"
  # Test: packages/operator/__tests__/read-costs.test.ts › "readCosts with the report off > asks on request, then serves the same answer from the cache, projected from the day of the request"
  # Test: apps/admin-web/__tests__/costs-section.test.tsx › "with the cost report on > shows each service from the largest cost down, with the projection and the totals"
  Given a cloud operator is signed in to admin-web on the computer that deployed the cloud
  And today is the 10th of a 30-day month, by the cloud operator's computer's clock
  And the cloud's cost report is <report>
  And <source> holds $1.20 for Lambda this month
  When the cloud operator <looks>
  Then the "Lambda" row shows $3.60 under "Projected"
  And the "Total" row's projected amount adds up every row's projection

  Examples:
    | report | source          | looks                                                |
    | on     | the cost report | opens the dashboard's Costs section                  |
    | off    | Cost Explorer   | clicks "Show costs" in the dashboard's Costs section |
```

```gherkin
@cloud
Scenario Outline: [CLOUD-RUN-012] A cloud operator reads that this month's cost data has not arrived yet
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/costs-section.test.tsx › "with the cost report on > says the report has not arrived yet"
  # Test: apps/admin-web/__tests__/costs-section.test.tsx › "with the cost report off > says No cost data yet when Cost Explorer holds nothing this month"
  # Test: apps/admin-web/__tests__/costs.test.ts › "a stack with no report yet > answers not-arrived when the prefix is empty"
  # Test: apps/admin-web/__tests__/costs.test.ts › "a stack whose cost report is off > answers no-data when Cost Explorer names no service this month"
  # Note: The report row's line also shows on the first day of a month until AWS delivers the month's first report. With the report on, the section never asks Cost Explorer meanwhile.
  Given a cloud operator is signed in to admin-web on the computer that deployed the cloud
  And the cloud's cost report is <report>
  And <situation>
  When the cloud operator <looks>
  Then the section says "<words>"

  Examples:
    | report | situation                                          | looks                                                | words                                                  |
    | on     | the cloud operator turned the cost report on today | opens the dashboard's Costs section                  | Cost report configured — data arrives within 24 hours. |
    | off    | Cost Explorer holds no cost for this month yet     | clicks "Show costs" in the dashboard's Costs section | No cost data yet.                                      |
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-013] A cloud operator without a sign-in reads "Sign in to view cost data."
  # Intent: confirmed
  # Note: The cloud Data Server card's "Sign in as admin" button is CLOUD-RUN-004.
  Given a cloud operator uses admin-web on the computer that deployed the cloud
  And this browser holds no sign-in with cloud operator rights
  When the cloud operator opens the dashboard's Costs section
  Then the section says "Sign in to view cost data."
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-014] A cloud operator whose AWS session lapsed sees costs again without signing in
  # Intent: confirmed
  # Note: When the sign-in itself no longer holds, or AWS refuses the session as invalid or expired, the section says "Sign in to view cost data." instead.
  Given a cloud operator signed in to admin-web on the computer that deployed the cloud more than an hour ago
  And the cloud operator's AWS session from that sign-in has expired, while the sign-in itself still holds
  When the cloud operator reloads the dashboard
  Then the Costs section shows the cost table without asking the cloud operator to sign in
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-015] A cloud operator sees "Could not load cost data." when the report cannot be read
  # Intent: confirmed
  Given a cloud operator is signed in to admin-web on the computer that deployed the cloud
  And AWS refuses the cloud operator's read of the cost report
  When the cloud operator opens the dashboard's Costs section
  Then the section says "Could not load cost data."
  And the section shows no table of zero costs
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-016] A cloud operator jumps from the Data Server card to the Costs section with View Costs
  # Intent: confirmed
  Given a cloud operator is signed in to admin-web on the computer that deployed the cloud
  When the cloud operator clicks "View Costs" on the cloud Data Server card
  Then the dashboard scrolls to the Costs section
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-090] A cloud operator whose cost report is off sees no costs until asking, and a link to the AWS console
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/costs-section.test.tsx › "with the cost report off > shows Show costs and the AWS console link, no table, and asks nothing on open"
  # Test: apps/admin-web/__tests__/costs.test.ts › "a stack whose cost report is off > answers needs-ask on open, without a Cost Explorer request"
  # Note: AWS charges $0.01 for each Cost Explorer request, so the section asks only on a click. A new deployment starts with the report off (CLOUD-SETUP-200).
  Given a cloud operator is signed in to admin-web on the computer that deployed the cloud
  And the cloud's cost report is off
  And this computer asked Cost Explorer nothing in the last six hours
  When the cloud operator opens the dashboard's Costs section
  Then the section shows a "Show costs" button and an "AWS console" link, and no table
  And the "AWS console" link opens the AWS console's Cost Explorer page
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-091] A cloud operator who asked for costs in the last six hours sees them again without a new Cost Explorer request
  # Intent: confirmed
  # Test: apps/admin-web/__tests__/costs.test.ts › "a stack whose cost report is off > asks on ask: true, and serves the same answer after a restart within six hours"
  # Test: apps/admin-web/__tests__/costs-section.test.tsx › "with the cost report off > shows a cached answer at once on open, with As of, without a request"
  # Test: packages/operator/__tests__/cost-cache.test.ts › "cachedCostExplorerCosts > serves a second read within six hours without a request, with the first request's time"
  # Test: packages/operator/__tests__/cost-cache.test.ts › "cachedCostExplorerCosts > asks again once the entry is six hours old"
  # Test: packages/operator/__tests__/cost-cache.test.ts › "cachedCostExplorerCosts > makes one request for two callers at the same moment"
  # Note: One computer makes at most one Cost Explorer request per month shown in any six hours. "starkeep cloud cost" shares the same answers (CLOUD-RUN-094). Each other computer keeps its own.
  Given a cloud operator is signed in to admin-web on the computer that deployed the cloud
  And the cloud's cost report is off
  And the cloud operator clicked "Show costs" on this computer two hours ago
  When the cloud operator restarts admin-web and opens the dashboard's Costs section
  Then the section shows the same table at once, with "As of" and the time of the click
  And AWS bills no further Cost Explorer request
  When the cloud operator opens the Costs section more than six hours after the click
  Then the section shows the "Show costs" button again
  And a click shows a new table, with "As of" and the time of the new click
```

```gherkin
@cloud
Scenario Outline: [CLOUD-RUN-092] A cloud operator whose AWS account cannot answer Cost Explorer yet is told the step that fixes it
  # Intent: confirmed
  # Review: apps/admin-web/__tests__/costs-section.test.tsx › "with the cost report off" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Review: apps/admin-web/__tests__/costs.test.ts › "a stack whose cost report is off" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: apps/admin-web/__tests__/costs-section.test.tsx › "with the cost report off > tells the bootstrap error in place of a table"
  # Test: apps/admin-web/__tests__/costs-section.test.tsx › "with the cost report off > tells the not-enabled error in place of a table"
  # Test: packages/operator/__tests__/cost-explorer.test.ts › "Cost Explorer's errors > names the bootstrap update when no identity-based policy allows the read"
  # Test: packages/operator/__tests__/cost-explorer.test.ts › "Cost Explorer's errors > asks to open Cost Explorer once when the account has not enabled it"
  # Test: apps/admin-web/__tests__/costs.test.ts › "a stack whose cost report is off > answers the bootstrap error kind with its message"
  # Test: apps/admin-web/__tests__/costs.test.ts › "a stack whose cost report is off > answers the not-enabled error kind with its message"
  # Note: AWS offers no API that turns Cost Explorer on. Accounts made with "aws signup" appear to come with Cost Explorer on; the STA-149 live check confirms it.
  Given a cloud operator is signed in to admin-web on the computer that deployed the cloud
  And the cloud's cost report is off
  And <situation>
  When the cloud operator clicks "Show costs" in the dashboard's Costs section
  Then the section <tells>, in place of "Could not load cost data."
  And the section shows no table of zero costs

  Examples:
    | situation                                                        | tells                                                                                                                |
    | the deployment's bootstrap stack predates the Cost Explorer read | says a message that starts "This deployment's bootstrap predates" and names "starkeep update --platform --bootstrap" |
    | nobody has opened Cost Explorer in the AWS account's console yet | says "Open Cost Explorer once in the AWS console."                                                                   |
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-093] A cloud operator whose cost report is on sees another service's cost under its AWS product code
  # Intent: confirmed
  # Test: packages/operator/__tests__/costs.test.ts › "the cost report's rows > shows another service under its product code"
  # Test: apps/admin-web/__tests__/costs.test.ts › "a stack with a delivered report > reports a service it has no label for rather than dropping it"
  # Test: apps/admin-web/__tests__/costs-section.test.tsx › "with the cost report on > shows another service under its product code"
  # Note: The report names services by product code. CLOUD-RUN-008 states the name under Cost Explorer.
  Given a cloud operator is signed in to admin-web on the computer that deployed the cloud
  And the cloud's cost report is on
  And the AWS account also runs a DynamoDB table outside Starkeep, which cost $0.40 this month
  When the cloud operator opens the dashboard's Costs section
  Then the table lists "AmazonDynamoDB" with $0.40 month-to-date
  And the total includes the $0.40
```

### Costs from the terminal

`starkeep cloud cost` reads the same source as the Costs section: the cost report while the report is on, and Cost Explorer while the report is off, with the answers the computer shares with admin-web for six hours.

```gherkin
@local @cloud
Scenario Outline: [CLOUD-RUN-075] A cloud operator reads this month's cost by service from the terminal, with the projection and the totals
  # Intent: confirmed
  # Test: packages/cli/__tests__/cost-and-doctor.test.ts › "cloud cost > lists each service from the largest cost down, with the projection and the totals"
  # Test: packages/cli/__tests__/cost-and-doctor.test.ts › "cloud cost from Cost Explorer > always asks, and shows the table with the projection, the totals and As of"
  # Test: packages/operator/__tests__/read-costs.test.ts › "readCosts with the report on > reads the report, with the projection, and never asks Cost Explorer"
  # Coverage: partial. No test runs the command against a delivered report or a real Cost Explorer answer; the CLI tests stub `readCosts`, whose own tests read stubbed AWS clients.
  # Note: The terminal and the Costs section show the same projection, which `@starkeep/operator/costs` computes. A table from Cost Explorer also shows "As of" with the answer's time (CLOUD-RUN-094).
  Given the cloud's cost report is <report>
  And <source> holds $1.20 for Lambda and $0.30 for S3 this month
  When the cloud operator runs "starkeep cloud cost"
  Then the output says "Includes both Starkeep and non-Starkeep service costs."
  And a table lists "Lambda" with $1.20 and then "S3" with $0.30 under "MONTH-TO-DATE", each with an amount under "PROJECTED"
  And a "Total" row shows $1.50 month-to-date

  Examples:
    | report | source          |
    | on     | the cost report |
    | off    | Cost Explorer   |
```

```gherkin
@local @cloud
Scenario: [CLOUD-RUN-076] A cloud operator whose cost report is on reads a past month's cost from the terminal, without a projection
  # Intent: confirmed
  # Test: packages/cli/__tests__/cost-and-doctor.test.ts › "cloud cost > reads the month --month names, and refuses a malformed one with exit status 2"
  # Test: packages/cli/__tests__/cost-and-doctor.test.ts › "cloud cost > leaves the projection out for a past month"
  # Test: packages/cli/__tests__/cost-and-doctor.test.ts › "cloud cost > says a past month has no report, rather than that one is on its way"
  # Note: With the report off, CLOUD-RUN-095 holds.
  Given the cloud's cost report is on
  When the cloud operator runs "starkeep cloud cost --month 2026-10"
  Then the table shows October 2026's cost by service and the total
  And the table has no PROJECTED column
  And "--month 2026-13" says "--month takes a month as YYYY-MM" and exits with status 2
  And a past month that no cost report covers says "No cost report covers <month>."
```

```gherkin
@local @cloud
Scenario Outline: [CLOUD-RUN-077] A cloud operator reads from the terminal that this month's cost data has not arrived yet
  # Intent: confirmed
  # Test: packages/cli/__tests__/cost-and-doctor.test.ts › "cloud cost > says the report has not arrived yet"
  # Test: packages/operator/__tests__/read-costs.test.ts › "readCosts with the report on > says the report has not arrived when none covers the month"
  # Test: packages/cli/__tests__/cost-and-doctor.test.ts › "cloud cost from Cost Explorer > says this month has no cost data yet, and names a past month with none"
  Given the cloud's cost report is <report>
  And <situation>
  When the cloud operator runs "starkeep cloud cost"
  Then the output says "<words>"

  Examples:
    | report | situation                                           | words                                                  |
    | on     | AWS has delivered no cost report for this month yet | Cost report configured — data arrives within 24 hours. |
    | off    | Cost Explorer holds no cost for this month yet      | No cost data yet.                                      |
```

```gherkin
@local @cloud
Scenario: [CLOUD-RUN-094] A cloud operator whose cost report is off reads costs from Cost Explorer in the terminal, and a look in the last six hours costs no new request
  # Intent: confirmed
  # Test: packages/cli/__tests__/cost-and-doctor.test.ts › "cloud cost from Cost Explorer > always asks, and shows the table with the projection, the totals and As of"
  # Test: packages/operator/__tests__/read-costs.test.ts › "readCosts with the report off > asks on request, then serves the same answer from the cache, projected from the day of the request"
  # Test: packages/operator/__tests__/cost-cache.test.ts › "cachedCostExplorerCosts > serves a second read within six hours without a request, with the first request's time"
  # Test: packages/operator/__tests__/cost-cache.test.ts › "cachedCostExplorerCosts > asks again once the entry is six hours old"
  # Coverage: partial. No test runs admin-web and the CLI against one cache file. Both call `readCosts`, whose tests cover the shared cache.
  # Note: The terminal and admin-web on one computer share each answer (CLOUD-RUN-091).
  Given the cloud's cost report is off
  And the cloud operator clicked "Show costs" in admin-web's Costs section on this computer two hours ago
  When the cloud operator runs "starkeep cloud cost"
  Then the output shows the same table, with "As of" and the time of the click
  And AWS bills no further Cost Explorer request
  When the cloud operator runs "starkeep cloud cost" more than six hours after the click
  Then the output shows a new table, with "As of" and the time of the run
```

```gherkin
@local @cloud
Scenario: [CLOUD-RUN-095] A cloud operator whose cost report is off reads any of the last 13 months from the terminal
  # Intent: confirmed
  # Review: packages/operator/__tests__/cost-explorer.test.ts › "fetchCostExplorerCosts" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: packages/operator/__tests__/cost-explorer.test.ts › "fetchCostExplorerCosts > answers the month 13 months back"
  # Test: packages/operator/__tests__/cost-explorer.test.ts › "fetchCostExplorerCosts > answers null for a month 14 months back without a request"
  # Test: packages/operator/__tests__/read-costs.test.ts › "readCosts with the report off > shows a past month without a projection"
  # Test: packages/operator/__tests__/read-costs.test.ts › "readCosts with the report off > answers no data for a month further back than 13 months, without a request"
  # Test: packages/cli/__tests__/cost-and-doctor.test.ts › "cloud cost from Cost Explorer > says this month has no cost data yet, and names a past month with none"
  # Note: Cost Explorer holds the current month and the 13 months before it, including months before the cloud was deployed. With the report on, CLOUD-RUN-076 holds.
  Given the cloud's cost report is off
  When the cloud operator runs "starkeep cloud cost --month <month>" for a month up to 13 months before this one
  Then the table shows that month's cost by service and the total, without a PROJECTED column
  When the cloud operator runs "starkeep cloud cost --month <month>" for a month further back
  Then the output says "No cost data for <month>."
```

```gherkin
@local @cloud
Scenario Outline: [CLOUD-RUN-096] A cloud operator whose AWS account cannot answer Cost Explorer yet is told in the terminal the step that fixes it
  # Intent: confirmed
  # Review: packages/cli/__tests__/cost-and-doctor.test.ts › "cloud cost from Cost Explorer" takes test names from parameters; rewrite the cases as one fixed-name test that loops over them.
  # Test: packages/cli/__tests__/cost-and-doctor.test.ts › "cloud cost from Cost Explorer > prints the bootstrap error's message and exits with status 1"
  # Test: packages/cli/__tests__/cost-and-doctor.test.ts › "cloud cost from Cost Explorer > prints the not-enabled error's message and exits with status 1"
  # Note: CLOUD-RUN-092 states the same messages in the Costs section.
  Given the cloud's cost report is off
  And <situation>
  When the cloud operator runs "starkeep cloud cost"
  Then the output <tells>
  And the command exits with status 1

  Examples:
    | situation                                                        | tells                                                                                                                |
    | the deployment's bootstrap stack predates the Cost Explorer read | says a message that starts "This deployment's bootstrap predates" and names "starkeep update --platform --bootstrap" |
    | nobody has opened Cost Explorer in the AWS account's console yet | says "Open Cost Explorer once in the AWS console."                                                                   |
```

## Cost ceilings

The cloud's data plane is pay-per-use, so a flood of requests turns into a larger AWS bill rather than an outage. The deployment's gateway caps the request rate to bound that cost.

```gherkin
@cloud
Scenario: [CLOUD-RUN-017] A cloud operator finds requests beyond the deployment's rate limit answered "Too Many Requests"
  # Intent: confirmed
  # Note: The limit covers the whole deployment: every app's routes, the liveness check, and browsers' preflight requests share it.
  Given a cloud operator deployed the cloud
  When the cloud operator sends far more than 50 requests a second to the cloud's address
  Then every request beyond a burst of 100 and a steady 50 a second receives 429 "Too Many Requests"
  And the AWS console shows the cloud's functions invoked only for the requests within the limit
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-018] A cloud operator finds the anonymous sign-in routes for outside clients held to a lower rate
  # Intent: confirmed
  Given a cloud operator deployed the cloud
  When the cloud operator sends far more than 5 requests a second to the routes that outside clients use to discover an app, ask for approval, and exchange a code for a token, and to the route that approves a job
  Then every request on those routes beyond a burst of 10 and a steady 5 a second receives 429 "Too Many Requests"
  And members' requests to their apps keep answering meanwhile
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-019] A cloud operator finds no cap on how many data server copies run at once
  # Intent: unclear
  # Note: The gateway's rate limit (CLOUD-RUN-017) is then the only ceiling on what a flood can cost.
  Given a cloud operator deployed the cloud into an AWS account whose concurrency limit is 10
  When the cloud operator opens the cloud data server's function in the AWS Lambda console
  Then the function shows no reserved concurrency
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-820] A cloud operator's database cost stays the same while one photo's file is missing in the cloud
  # Intent: confirmed
  # Test: packages/storage-aurora-dsql/__tests__/integration/missing-file-cost.test.ts › "an idle exchange > costs the same wherever and however many files the cloud lacks"
  # Test: packages/storage-aurora-dsql/__tests__/integration/missing-file-cost.test.ts › "an idle exchange > reads no row and asks nothing when every file is there"
  # Coverage: partial. The tests count what the cloud reads for one sync request in a library of 1,500 photos. No test reads a bill.
  # Note: A bill shows a difference only after weeks, so the tests count the rows. A missing file adds one small read of at most two rows to each sync request, however many photos follow it.
  Given a member's library holds 5,000 photos, and the file of the oldest one never reached the cloud
  And the member's computer is on and changes nothing
  When the cloud operator compares the month's Aurora DSQL cost with a month in which every file was there
  Then the cloud operator sees no noticeable difference
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-1297] A cloud operator finds no decryption of an app's secret for a computer that only waits for changes
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/secret-lookups.test.ts › "a signed-in computer > causes no decryption"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-push-ticket.test.ts › "a computer's notice ticket (ACCESS-411) > decrypts no stored secret"
  # Coverage: partial. The tests count the reads that ask Parameter Store for a decryption. No test reads the event history of an AWS account.
  # Note: AWS bills each decryption of a stored secret. The cloud asks Parameter Store only whether an app is installed when a computer, a phone or the sign-in page needs no more, and AWS bills no decryption for that question. An app's own signed request needs the secret, and a running copy of the cloud data server decrypts it once and again only after a change.
  Given a member's computer is joined to a cloud with several apps
  And the computer is on and changes nothing, and nobody opens an app in the cloud
  And no app runs a scheduled job
  When the cloud operator looks at a day's events of the Key Management Service in the AWS console
  Then no event decrypts an app's secret
```

Behaviors owned elsewhere:

- The per-app rate limit on thawing archived files: SHARED-133 and the thaw scenarios in [common-data.md](common-data.md).

## Working under load

Every request that reaches a cloud app runs one copy of the app's function, and a request through the app's data proxy runs a copy of the cloud data server too. The AWS account caps how many copies run at once, and a new account often starts at 10, which every app and every device's sync share. The gateway answers a request over the cap with a 503, and the request never starts.

```gherkin
@cloud
Scenario: [CLOUD-RUN-020] A member's cloud app finishes loading while the deployment is at its concurrency limit
  # Intent: confirmed
  # Note: `docs/authoring-an-app.md` › "Limits on what your Lambda can return" tells every app to limit the requests a page sends at once and to retry a throttled request, which is safe because the work never started. The example app's `example-app/web/src/browser/request-gate.ts` keeps three requests in flight and retries a 503 or 429 up to three times. A throttle that outlasts the retries still reaches the page.
  Given a member's deployment runs in an AWS account capped at 10 concurrent function copies
  And the member's other devices are syncing at the same time
  When the member opens the example app in the cloud
  Then every panel of the page loads, some of them a moment later than the rest
  And the page shows no error
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-021] A member's app code still loads while the cloud's functions are busy
  # Intent: confirmed
  # Note: The edge serves both prefixes from storage, so these files cost no function copy.
  Given a cloud operator installed an app whose build files sit under "_immutable/" and "_static/"
  And the deployment's functions are all busy at the account's limit
  When a member opens the app in the cloud
  Then the member's browser loads the app's scripts, styles, and fonts at once, with no throttle error
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-022] An app gets the answer to a server-side platform call even when the cloud throttles the first attempt
  # Intent: confirmed
  # Test: packages/app-client/__tests__/jobs.test.ts › "listJobs and runJobNow > list the user's jobs after a short wait when the cloud throttles the first attempt (CLOUD-RUN-022)"
  # Note: The same holds for every server-side call through the app client, such as a data call during a job run.
  Given an app developer's app lists a member's jobs from its server half with `listJobs`
  And the deployment is at its concurrency limit, so the cloud answers the first attempt with a 503
  When the app's server half lists the member's jobs
  Then the app receives the member's jobs after a short wait
  And the app sees no error for the throttle
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-023] An app's two simultaneous writes to one photo's details both succeed
  # Intent: confirmed
  # Note: The cloud's database refuses one of two racing writes until it retries, and the data server retries such a write with a short backoff, up to six attempts, after reading the row again. A write that fails for any other reason fails at once with a server error.
  Given an app developer's app is installed in the cloud
  When the app sends two requests at the same moment, one writing a photo's width and the other its capture time
  Then both requests succeed
  And the app receives both the new width and the new capture time when it reads the photo back
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-024] An app's first data request right after its cloud install succeeds after a short wait
  # Intent: unclear
  # Note: The data server retries a refused connection up to six times, waiting 0.5, 1, 2, 4, and 4 seconds, which stays under the gateway's 30-second limit. A delay longer than that fails the request.
  Given a cloud operator just installed an app developer's app in the cloud
  And the database has not yet accepted the app's new database identity
  When the app sends its first data request
  Then the app receives the answer after a wait of up to about twelve seconds
  And the app sees no error for the delay
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-025] An app's next request succeeds after an idle database connection drops
  # Intent: confirmed
  # Note: Each request opens its own database connections and closes them before it answers, and a dropped connection only logs "[cds] pg client async error:" with the reason. Before this held, such a drop killed the function mid-request and the gateway answered a bare 500.
  Given an app developer's app is installed in the cloud
  And a database connection that served an earlier request drops while the function sits idle
  When the app sends its next request
  Then the app receives its answer as usual
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-100] An app's data request succeeds right after a reinstall that recreated the app's cloud identity
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/app-session-renewal.test.ts › "a cached app session that the database refuses (STA-305) > assumes the app's role again when the database refuses the cached session's token (CLOUD-RUN-100)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/app-session-renewal.test.ts › "a cached app session that the database refuses (STA-305) > signs the request's storage calls with the new session (CLOUD-RUN-100)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/app-session-renewal.test.ts › "a cached app session that the database refuses (STA-305) > signs a data route's storage calls with the new session, though its adapter was built before the renewal (CLOUD-RUN-100)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/app-session-renewal.test.ts › "a cached app session that the database refuses (STA-305) > waits and assumes the role again when STS denies the renewal while the recreated role's trust propagates (CLOUD-RUN-100)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/secret-lookups.test.ts › "a refused signature > is checked again with the new secret right after a reinstall"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-delegation.test.ts › "admits > a call signed with the new secret of an app reinstalled a moment ago"
  # Coverage: partial. The unit tests refuse the old session in a stand-in database, on the health route and on a record registration. Only the tier-3 journey step "cli-delete-app-data deletes probe's kept data, and only after an uninstall" drives a real reinstall.
  # Note: A warm cloud data server function keeps each app's session for up to 14 minutes. An uninstall deletes the app's role, and the reinstall creates it again with a new identity, so the database refuses the old session as "The security token included in the request is invalid." The data server then assumes the app's role again once and connects with the new session. When the security service refuses that assume because the new identity has not reached it yet, the data server waits and tries again, for about 12 seconds in all.
  # Note: The reinstall also gives the app a new signing secret, and a running data server function keeps the old one for up to five minutes. After a wrong signature, the data server asks at once whether the secret changed, and checks the signature again when it did.
  Given an app developer's app answered data requests in the cloud
  And the cloud operator uninstalled the app, deleted its cloud data, and installed it again
  And the database accepts the app's new database identity
  When the app sends a data request
  Then the app receives its answer as usual
```

## Errors an app receives

These are the cloud data server's answers for failures that no route answers in its own terms. Each route's own refusals belong to the file that owns the route.

```gherkin
@cloud
Scenario: [CLOUD-RUN-026] An app receives a generic server error that reveals nothing internal
  # Intent: confirmed
  Given an app developer's app is installed in the cloud
  And the cloud data server fails unexpectedly while answering one of the app's requests, for example because a query fails for a reason other than a conflict
  When the app sends that request
  Then the app receives a 500 answer whose body is {"error": "Internal server error"}
  And the answer names no table, query, or stack trace
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-027] An app's row request that fails inside the cloud gets a server error, not a bad-request answer
  # Intent: unclear
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/routes-db.test.ts › "/app-data routes > answers a server error, not a 400, when the database fails the query (CLOUD-RUN-027)"
  # Note: A row request that is itself wrong, such as one naming a table the app never declared, still gets a 400 with the reason.
  Given an app developer's app is installed in the cloud
  And the cloud's database fails the app's query with a transient error
  When the app reads rows from one of its own tables
  Then the app receives a server error that it may retry
  And the app does not receive a 400 answer, which would tell it the request itself was wrong
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-028] An app whose storage access is refused gets a forbidden answer
  # Intent: confirmed
  # Note: The 403 lets an app tell a permission problem from a server fault. The route-level grant checks in users-and-access.md refuse most such requests before any storage call.
  Given an app developer's app is installed in the cloud
  And the app's request reaches a stored file that the app's cloud role may not touch
  When the app sends the request
  Then the app receives a 403 answer whose body is {"error": "AccessDenied"}
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-029] An app that calls a path the cloud does not have gets "Not found"
  # Intent: confirmed
  Given an app developer's app is installed in the cloud
  When the app sends a signed request to a data path the cloud data server does not offer
  Then the app receives a 404 answer whose body is {"error": "Not found"}
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-101] A member's upload succeeds when one database connection does not open
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/database-connection.test.ts › "a database connection that does not open > is replaced by a new one, and the write lands once (CLOUD-RUN-101)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/silent-database.test.ts › "a database that accepts connections and goes silent > costs a request one connection of 5 seconds when the next one opens (CLOUD-RUN-101)"
  # Coverage: partial. The tests stand in for the database; no test holds a connection of a real cloud.
  Given a member uses an app in the cloud
  And the cloud's next database connection does not open, and the one after it does
  When the member uploads a photo in the app
  Then the upload succeeds after a wait of about five seconds
  And the member's library holds the photo once
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-102] An app hears "try again" when no database connection opens
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/database-connection.test.ts › "a database connection that does not open > gives a 503 that asks for a repeat when the new one does not open either, and stores nothing (CLOUD-RUN-102)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-delegation.test.ts › "while no further database connection opens > answers 503 to a call that wrote nothing (CLOUD-RUN-102)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/silent-database.test.ts › "a database that accepts connections and goes silent > costs a request two connections of 5 seconds, before and inside TLS, and ends in a 503 (CLOUD-RUN-102)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/silent-database.test.ts › "a database that accepts connections and goes silent > answers a data request within 20 seconds, the check for an upgrade included (CLOUD-RUN-102)"
  # Note: The body is {"error": "The cloud isn't answering. Try again."} with a `Retry-After` of 5 seconds. When the cloud fails to read which apps the account may use, the body is that check's own, with the code `ACCOUNT_APPS_UNAVAILABLE`.
  Given an app developer's app is installed in the cloud
  And no connection to the cloud's database opens
  When the app sends a data request
  Then the app receives a 503 answer within 20 seconds
  And the answer asks the app to try again
  And the request has stored nothing
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-103] An app hears no "try again" after its request may have stored something
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/database-connection.test.ts › "a failure after the request reached the database > answers 500 when the database stops answering after it received a write (CLOUD-RUN-103)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/handler-delegation.test.ts › "while no further database connection opens > answers 500 once the call recorded the delegation's use (CLOUD-RUN-103)"
  # Note: `docs/authoring-an-app.md` › "Limits on what your Lambda can return" promises that a 503 means the work never started.
  Given an app developer's app is installed in the cloud
  And the database stops answering after it received a write of the app's request
  When the cloud answers the app's request
  Then the app does not receive a 503 answer
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-700] An app's upload that the database refuses in the middle stores nothing
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/refused-sign-in.test.ts › "stores nothing of an upload refused at any statement, answers 500, and stores the next one (CLOUD-RUN-700)"
  # Coverage: partial. The test stands in for the refusal; no test gets one from a real database on an open connection.
  # Note: The cloud stores a photo's metadata and labels after the photo, each in a step of its own. A refusal there answers 500 and keeps the photo (STA-364).
  Given an app developer's app is installed in the cloud
  And the cloud's database refuses the sign-in once, after it received a part of the app's upload
  When the app uploads a photo without metadata or labels
  Then the app receives a 500 answer
  And the member's library holds nothing of the photo
  And the app's next upload of the photo succeeds
```

```gherkin
@cloud @mobile
Scenario: [CLOUD-RUN-104] A member's phone learns how to sign in while the cloud's database is silent
  # Intent: confirmed
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/database-connection.test.ts › "the check for a cloud upgrade > gives up after 5 seconds on a connection that hangs, and closes it once it opens (CLOUD-RUN-104)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/database-connection.test.ts › "the check for a cloud upgrade > gives up after 5 seconds on a statement that hangs, and closes the connection (CLOUD-RUN-104)"
  # Test: packages/admin-installer/builtin-apps/cloud-data-server/__tests__/integration/silent-database.test.ts › "a database that accepts connections and goes silent > holds the sign-in configuration for 5 seconds, and leaves no connection open (CLOUD-RUN-104)"
  # Coverage: partial. The tests read the cloud's answer to the phone; no test drives a phone against a silent database.
  Given the cloud's database accepts connections and answers nothing
  When a member enters the cloud's address in the phone app
  Then the phone opens the sign-in page within 10 seconds
```

## The cloud's logs

The cloud operator reads the cloud's logs in CloudWatch, in the AWS console. The cloud data server runs as several functions, each with its own log group named `/aws/lambda/<prefix>-app-cloud-data-server-<function>`.

```gherkin
@cloud
Scenario: [CLOUD-RUN-030] A cloud operator finds the cause of a server error in the data server's log
  # Intent: confirmed
  # Note: A storage refusal logs "Handler access denied:" with the message instead, as a warning.
  Given an app received a 500 "Internal server error" answer from the cloud
  When the cloud operator opens the log group "/aws/lambda/<prefix>-app-cloud-data-server-api" in the AWS console
  Then the cloud operator finds a line starting "Handler error:" with the error's message and stack at the time of the answer
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-069] A cloud operator finds which request failed from the data server's error line
  # Intent: unclear
  Given an app received a 500 "Internal server error" answer from the cloud
  When the cloud operator opens the data server's log in the AWS console
  Then the "Handler error:" line names the request's method, its path, and the calling app
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-031] A cloud operator finds each cloud data server function's log kept for 14 days
  # Intent: confirmed
  # Note: Each cloud app's own functions keep their logs for 14 days too.
  Given a cloud operator deployed the cloud
  When the cloud operator opens CloudWatch's log groups in the AWS console
  Then the cloud operator finds one log group for each of the data server's functions: "api", "dispatcher", "session-authorizer", "origin-authorizer", and "delegated-authorizer"
  And each log group keeps its entries for 14 days
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-032] A cloud operator sees why an app's request was slow in the log, one refused database connection at a time
  # Intent: confirmed
  Given an app's request to the cloud took several seconds to answer
  And the database refused the cloud's connections for that app for a few seconds before accepting them
  When the cloud operator opens the data server's log in the AWS console
  Then the cloud operator finds one line per refused attempt: "[cds] dsql connect for <appId>: attempt <n> refused (<reason>) at <elapsed>s, retrying in <wait>s"
  And a closing line "[cds] dsql connect for <appId>: succeeded on attempt <n> after <elapsed>s"
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-033] A cloud operator sees the uninstall command exit promptly once its work is done, even when a database connection dies
  # Intent: confirmed
  # Note: A closing connection whose server never answers gets two seconds before the command drops it. Before this held, `cli:uninstall-app` printed "probe cloud uninstall complete." and then crashed with `read ETIMEDOUT`, exiting 1 (STA-102). The install commands and the schema setup open their database connections the same way.
  Given a cloud operator has an app installed in the cloud
  And the database will drop one of the uninstall's connections without closing it
  When the cloud operator runs `pnpm --filter @starkeep/admin-installer cli:uninstall-app <appId>`
  Then the command prints the uninstall's own result
  And the command prints "[diag] idle DSQL connection error (<database host>): <reason>" as a warning
  And the command exits within a few seconds with the uninstall's exit code, rather than crashing or hanging for minutes
```

## The job dispatcher

The job dispatcher is the cloud data server's function that runs members' background jobs. The members' and app developers' view of each run belongs to [app-data.md](app-data.md).

```gherkin
@cloud
Scenario: [CLOUD-RUN-034] A cloud operator finds the dispatcher waking every five minutes from one rule that enrollments never change
  # Intent: confirmed
  Given a cloud operator deployed the cloud
  And members have turned jobs on and changed their times since the deploy
  When the cloud operator opens the EventBridge rules in the AWS console
  Then the cloud operator finds one rule "<prefix>-jobs-tick" with the schedule "rate(5 minutes)" and the description "Wakes the Starkeep job dispatcher, which runs each due job enrollment."
  And the rule targets the function "<prefix>-app-cloud-data-server-dispatcher"
  And the cloud operator finds no other rule for members' jobs
```

```gherkin
@cloud
Scenario Outline: [CLOUD-RUN-035] A cloud operator finds one log line per job run, with its outcome and duration and never its token
  # Intent: confirmed
  # Note: "deferred" is a run the cloud could not start right now, which runs at the next wake. "stopped" is a job the dispatcher turned off, for example for a signed-out member. "skipped" is a due job that another run already held, or that the member turned off since the wake read it.
  Given a member's job run ended with the outcome <outcome>
  When the cloud operator opens the dispatcher's log in the AWS console
  Then the cloud operator finds the line "[jobs] enrollment=<enrollment id> app=<app id> job=<job name> outcome=<outcome> durationMs=<milliseconds>"
  And no line holds the run's token

  Examples:
    | outcome  |
    | ok       |
    | failed   |
    | deferred |
    | stopped  |
    | skipped  |
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-036] A cloud operator finds a dispatcher failure in the log, and the run recorded as failed
  # Intent: confirmed
  # Note: The member reads "The dispatcher failed: <message>" as the run's message, which app-data.md owns (APP-DATA-108).
  Given the dispatcher itself fails while running a member's job, for example because it cannot read the edge signing parameter that names the cloud's address
  When the cloud operator opens the dispatcher's log in the AWS console
  Then the cloud operator finds "[jobs] run <enrollment id> failed in the dispatcher:" with the error
  And the run's line reads "outcome=failed"
```

```gherkin
@cloud
Scenario Outline: [CLOUD-RUN-037] A cloud operator finds a warning when a run loses its lease
  # Intent: confirmed
  Given a member's job run <when>
  When the cloud operator opens the dispatcher's log in the AWS console
  Then the cloud operator finds the warning "<warning>"

  Examples:
    | when                                                                  | warning                                                          |
    | was started with "run now" but its claim passed before the run began  | [jobs] manual run <enrollment id> lost its lease before it started |
    | outlasted its claim, so another run held the job when it finished     | [jobs] run <enrollment id> lost its lease before it finished     |
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-038] A cloud operator's failed dispatcher wake is not retried, and the next wake runs the due jobs
  # Intent: confirmed
  # Note: A retried wake would duplicate the next one, and a retried "run now" would find its claim already released.
  Given the dispatcher's function failed on one wake
  When the cloud operator watches the dispatcher's log through the next ten minutes
  Then the cloud operator finds no second attempt of the failed wake
  And the next wake, five minutes later, runs the jobs that are still due
```

Behaviors owned elsewhere:

- A job running at the member's time, up to five minutes late: APP-DATA-111 in [app-data.md](app-data.md).
- A run the cloud cannot start right now, postponed to the next wake: APP-DATA-118 in [app-data.md](app-data.md).
- At most two runs at once across the deployment: APP-DATA-131 in [app-data.md](app-data.md).

## Hosting an app's server half

In the cloud, the platform mounts each app under `/apps/<appId>` and runs the app's server half as a function behind the gateway. An app adapts its Hono server to that function with `createWebAppHandler` and `honoUpstream` from `@starkeep/app-client`. On a member's computer the same Hono app runs as an ordinary local server at its own address.

```gherkin
@local @cloud
Scenario: [CLOUD-RUN-039] An app's routes, written without the mount prefix, answer on both surfaces
  # Intent: confirmed
  Given an app developer's Hono app declares the route "/api/records"
  And the app's cloud entry wraps it with `honoUpstream`
  When the app developer requests "/apps/<appId>/api/records" in the cloud and "/api/records" on the local server
  Then the app's "/api/records" route answers both requests
  And a path the app has no route for reaches the app's not-found answer under its app-relative path
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-040] An app receives both spellings of its root address as its root
  # Intent: confirmed
  # Note: The gateway can register only the bare spelling as a public route, so an anonymous request for the trailing-slash spelling meets the sign-in gate. Pages that answer only at the cloud's address belong to users-and-access.md (ACCESS-047).
  Given an app developer's app is installed in the cloud with a route for "/"
  And the app developer is signed in to the app
  When the app developer opens "/apps/<appId>" and then "/apps/<appId>/" at the cloud's address
  Then the app's "/" route answers both
```

```gherkin
@local @cloud
Scenario Outline: [CLOUD-RUN-041] An app that needs its own mount reads it from the platform
  # Intent: confirmed
  # Note: The value never ends in a slash, so a joined path never doubles one.
  Given an app developer's app builds an absolute link with `appBasePath()`
  When the app runs <where>
  Then `appBasePath()` returns "<mount>"

  Examples:
    | where                                     | mount         |
    | in the cloud after the cloud operator's install | /apps/<appId> |
    | on a member's computer                    |               |
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-042] An app that sets two cookies in one answer finds both in the browser
  # Intent: confirmed
  Given an app developer's app answers a sign-in by setting a session cookie and a token cookie in one response
  When the app developer signs in to the app in the cloud
  Then the app developer's browser holds both cookies
  And the app receives both cookies on the next request
```

```gherkin
@cloud
Scenario Outline: [CLOUD-RUN-043] An app's compressed or binary answer reaches the browser intact
  # Intent: confirmed
  Given an app developer's app answers a request with <body>
  When the app developer's browser requests it in the cloud
  Then the browser receives the same bytes the app sent

  Examples:
    | body                                                        |
    | gzip-compressed JavaScript, marked "Content-Encoding: gzip" |
    | a PNG image                                                 |
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-044] An app receives the request's body, query string, and encoded path segments unchanged
  # Intent: confirmed
  Given an app developer's app declares the route "/api/items/:name"
  When the app developer sends a POST with a JSON body to "/apps/<appId>/api/items/caf%C3%A9?sort=asc" in the cloud
  Then the app's route receives the name "café", the query "sort=asc", and the JSON body as sent
  And the request's own URL still carries the cloud's host, so the app can build an absolute address from it
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-045] An app whose module exports no handler fails at startup with a message naming the module
  # Intent: confirmed
  # Note: A module whose import throws also fails at startup, with the import's own error.
  Given an app developer's cloud entry passes `createWebAppHandler` a module that exports no `handler`
  And a cloud operator installed the app in the cloud
  When the app developer opens the app
  Then the app's function log shows "Starkeep Lambda entry: the app's request upstream does not export a `handler` function (got undefined). The entry resolves this during INIT, so the deployment fails at startup rather than on the first request."
  And the app serves no request
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-046] An app's code loads before its first request, so a cold start's first request does not pay for it
  # Intent: confirmed
  # Note: The entry takes a promise rather than a function that imports later, so the code loads during the function's startup phase, which runs faster and has its own time budget. The install's own cold-start checks belong to app-lifecycle.md (APP-LIFE-134, APP-LIFE-135).
  Given an app developer's cloud entry passes its module to `createWebAppHandler` as an already-started import
  When the app developer opens the app in the cloud for the first time after a deploy
  Then the function log's "Init Duration" includes loading the app's code
  And the first request's own duration does not
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-047] An app that asks for legible failures answers its own thrown errors
  # Intent: confirmed
  # Note: Without `onError`, the adapter rethrows, and the app's framework or the gateway reports the failure as it would without the adapter.
  Given an app developer's cloud entry passes `onError` to `createWebAppHandler`
  And one of the app's routes throws
  When the app developer's browser requests that route in the cloud
  Then the browser receives the answer that the app's `onError` built
```

Behaviors owned elsewhere:

- A signed-out page load sent to the app's own sign-in page, and a signed-out script call answered 401: ACCESS-028 and ACCESS-029 in [users-and-access.md](users-and-access.md).
- The signature on an app's proxied data calls: ACCESS-093 in [users-and-access.md](users-and-access.md).

## Serving an app's files from its own function

An app names the files its server half serves from disk with the manifest's `staticAssetPaths`, its forever-cached paths with `immutablePaths`, and its client routes with `shellPaths`. The cloud adapter and the local `serveStatic` middleware answer them with the same rules, so a file behaves alike on both surfaces. Files under the reserved `_immutable/` and `_static/` prefixes are served at the edge instead, as the next section describes.

```gherkin
@local @cloud
Scenario Outline: [CLOUD-RUN-048] An app's declared files are served with the content type their extension names
  # Intent: confirmed
  # Note: WebAssembly needs its own type, because streaming compilation refuses any other. A file whose extension the platform does not know gets plain bytes rather than a guess.
  Given an app developer's app declares "<path>" among its served files, and its build holds the file
  When the app developer's browser requests the file
  Then the answer's content type is "<type>"

  Examples:
    | path            | type                                   |
    | /app.js         | application/javascript; charset=utf-8  |
    | /logo.svg       | image/svg+xml                          |
    | /engine.wasm    | application/wasm                       |
    | /data.bin       | application/octet-stream               |
```

```gherkin
@local @cloud
Scenario: [CLOUD-RUN-049] An app answers a revalidation of an unchanged file with "not modified" and no body
  # Intent: confirmed
  # Note: A tag that no longer matches gets the whole file and its new tag.
  Given an app developer's app serves "/manifest.webmanifest" from its build
  And the app developer's browser fetched the file before and kept its tag
  When the app developer's browser asks for the file again with that tag
  Then the browser receives a 304 answer with no body
```

```gherkin
@local @cloud
Scenario Outline: [CLOUD-RUN-050] An app's files are cached forever only on the paths the app names
  # Intent: confirmed
  # Note: Locally, an app passes the platform's reserved "/\_immutable/\*" here, and the same headers apply. In the cloud the edge serves that prefix from storage with the same headers, which app-lifecycle.md owns (APP-LIFE-125).
  Given an app developer's app passes <immutable> as its forever-cached paths
  When the app developer's browser requests "<path>" from the app's served files
  Then the answer says "Cache-Control: <cache>"

  Examples:
    | immutable      | path                  | cache                               |
    | ["/assets/*"]  | /assets/app.3f2a.js   | public, max-age=31536000, immutable |
    | ["/assets/*"]  | /manifest.webmanifest | public, max-age=0, must-revalidate  |
    | []             | /assets/app.3f2a.js   | public, max-age=0, must-revalidate  |
```

```gherkin
@local @cloud
Scenario: [CLOUD-RUN-051] An app's own route answers an undeclared path even when a file of that name exists
  # Intent: confirmed
  Given an app developer's build holds "/notes.txt", which the app does not declare among its served files
  When the app developer's browser requests "/notes.txt"
  Then the app's own route for the path answers, and the file is not served
```

```gherkin
@local @cloud
Scenario: [CLOUD-RUN-052] An app's own route answers a declared path that has no file, by default
  # Intent: confirmed
  Given an app developer's app declares "/files/*" among its served files and also answers "/files/index" in its own routes
  And the build holds no file named "/files/index"
  When the app developer's browser requests "/files/index"
  Then the app's own "/files/index" route answers
```

```gherkin
@local @cloud
Scenario: [CLOUD-RUN-053] An app that owns a whole prefix answers a missing file there with "Not found"
  # Intent: confirmed
  Given an app developer's app declares "/assets/*" among its served files with the miss rule "notFound"
  When the app developer's browser requests "/assets/missing.js"
  Then the browser receives a 404 answer with the text "Not found"
  And the app's own routes never see the request
```

```gherkin
@local @cloud
Scenario: [CLOUD-RUN-054] An app refuses a path that escapes its files with "Bad path"
  # Intent: confirmed
  # Note: A declared path that names a folder counts as a missing file, never as a folder listing.
  Given an app developer's app declares "/files/*" among its served files
  When the app developer's browser requests a path under "/files/" that climbs out of the build folder with ".."
  Then the browser receives a 400 answer with the text "Bad path"
```

```gherkin
@local @cloud
Scenario: [CLOUD-RUN-055] An app answers its client routes with the page shell, which is never cached forever
  # Intent: confirmed
  # Note: In the cloud the app root answers with the shell in both spellings, "/apps/<appId>" and "/apps/<appId>/".
  Given an app developer's app declares "/", "/settings", and "/projects/*" as client routes, and its build holds "index.html"
  When the app developer's browser requests "/projects/42"
  Then the browser receives "index.html" with "Cache-Control: public, max-age=0, must-revalidate"
  And the app's own routes never see the request
```

```gherkin
@local @cloud
Scenario: [CLOUD-RUN-056] An app serves a real file over the page shell at the same path
  # Intent: confirmed
  Given an app developer's app declares "/about.html" among its served files and "/*" as a client route
  And the build holds "about.html"
  When the app developer's browser requests "/about.html"
  Then the browser receives "about.html", not the shell
```

```gherkin
@local @cloud
Scenario: [CLOUD-RUN-057] An app's own routes answer a client route when the shell file is missing
  # Intent: confirmed
  Given an app developer's app declares "/settings" as a client route, but the build holds no "index.html"
  When the app developer's browser requests "/settings"
  Then the app's own routes answer the request
```

```gherkin
@local @cloud
Scenario Outline: [CLOUD-RUN-058] An app that declares served files without a folder for them fails at startup with a message
  # Intent: confirmed
  Given an app developer's <entry> declares <declared> but passes no folder for the build's files
  When the app developer starts the app
  Then the app fails to start with "<message>"

  Examples:
    | entry                       | declared            | message |
    | cloud `createWebAppHandler` | one served path     | Starkeep web adapter: staticPaths declares 1 path(s) served from disk but no assetsDir was given, so every one of them would fall through. Pass assetsDir, or declare no staticAssetPaths in the manifest. |
    | cloud `createWebAppHandler` | three client routes | Starkeep web adapter: shellPaths declares 3 client route(s) answered with index.html from disk but no assetsDir was given. Pass assetsDir, or declare no shellPaths. |
    | local `serveStatic`         | any served paths    | Starkeep static responder: assetsDir is required. |
```

## Serving through the edge

The cloud's public address is a CloudFront distribution in front of the gateway. Build files under each app's `_immutable/` and `_static/` prefixes come from the platform's app assets bucket at the edge, and every other request goes on to the gateway.

```gherkin
@cloud
Scenario: [CLOUD-RUN-059] A member's page loads a build file larger than a function answer can carry
  # Intent: confirmed
  # Note: A function's answer holds at most 6 MB. The install refuses a file over 4 MB that the app's own function would have to serve, which app-lifecycle.md owns (APP-LIFE-127).
  Given a cloud operator installed an app whose build holds a 20 MB WebAssembly file under "_static/"
  When a member opens the app in the cloud
  Then the member's browser loads the whole 20 MB file
  And the app starts in the browser
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-060] An app developer gets a hashed build file from the edge cache on a repeat load
  # Intent: confirmed
  Given a cloud operator installed an app developer's app, whose page names a script under "_immutable/"
  And the script was loaded once through the cloud's address
  When the app developer loads the script again through the cloud's address
  Then the answer's "x-cache" header reads "Hit from cloudfront"
  And the answer's "server" header reads "AmazonS3", with "Cache-Control: public, max-age=31536000, immutable"
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-061] A member never receives another member's answer from the edge cache
  # Intent: confirmed
  # Note: The edge caches no answer from the gateway except public-link pages, which common-data.md owns (SHARED-177).
  Given two members use Photos in the cloud
  And no view connects the two members
  And the first member just loaded the photo list
  When the second member loads the photo list at the same address
  Then the second member sees only the second member's own photos
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-062] An app gets the same answer to a bearer-token call through the cloud's address as on the gateway
  # Intent: confirmed
  # Note: The edge forwards every request header except Host, so sign-in tokens and request signatures arrive as sent.
  Given an app developer's app declares a route that requires a member's bearer token
  When the app developer calls the route with a member's token through the cloud's address and on the gateway's own address
  Then both calls receive the same answer
```

```gherkin
@cloud
Scenario Outline: [CLOUD-RUN-078] A member finds nothing on an app's own address but the app's own pages, and nothing on a name that no app owns
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "on an app's own address (CLOUD-RUN-078) > answers 404 for another app's pages, the root, common-data files and other platform paths"
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "on an app's own address (CLOUD-RUN-078) > answers 404 on a name that no app owns, and on deeper names"
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "the public sites > answer 404 on an own address, since a site's page must not run in an app's origin"
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > an app on its own address > finds nothing on the own address but the app's own pages (CLOUD-RUN-078, CLOUD-RUN-079)"
  # Note: An own address serves the app's pages, its build files, its data paths, and the sign-in routes. Public links and public sites open on the cloud's main address only, because a site's page must not run script in an app's origin. CLOUD-RUN-080 covers a signed file link on an own address.
  Given the cloud answers on "cloud.example.com", "dice" has its own address, and no app "chess" is installed
  When a member opens "<address>"
  Then the browser shows a "not found" page

  Examples:
    | address                                      |
    | https://dice.cloud.example.com/apps/photos/ |
    | https://dice.cloud.example.com/             |
    | https://dice.cloud.example.com/sites/blog/  |
    | https://chess.cloud.example.com/apps/chess/ |
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-080] A member who opens a signed file link on an app's own address gets "access denied" and no file
  # Intent: confirmed
  # Suboptimal: Every other unknown path on an own address shows "not found" (CLOUD-RUN-078). CloudFront checks a signed link's signature before the edge's own rules run, so this path answers "access denied" instead. Revisit if the different wording confuses members.
  # Test: e2e-aws-custom-domain/src/custom-domain.test.ts › "custom domains on a dedicated, delegated test zone > an app on its own address > refuses a signed file link on the own address with access denied (CLOUD-RUN-080)"
  Given the cloud answers on "cloud.example.com", and "dice" has its own address
  And a member holds a signed link to a photo on "https://cloud.example.com/common-data/<link>"
  When the member opens the same link on "https://dice.cloud.example.com/common-data/<link>"
  Then the browser shows an "access denied" page
  And the browser receives none of the photo's bytes
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-079] An app developer gets a hashed build file from the edge cache on the app's own address
  # Intent: confirmed
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "the build-file behaviors (CLOUD-RUN-079) > serve an own-address app's files on its own address"
  # Test: packages/admin-installer/__tests__/edge-router.test.ts › "the build-file behaviors (CLOUD-RUN-079) > answer 404 for another app's files on an own address"
  # Coverage: partial. No test checks the edge cache's `x-cache` header on an own address.
  Given a cloud operator installed an app developer's app on its own address, and its page names a script under "_immutable/"
  And the script was loaded once through the app's own address
  When the app developer loads the script again through the app's own address
  Then the answer's "x-cache" header reads "Hit from cloudfront"
  And a request for another app's build file through this app's own address finds nothing
```

Behaviors owned elsewhere:

- Publishing the build files at install, keeping the previous deployment's files, and the size and bucket checks: APP-LIFE-125 to APP-LIFE-129 in [app-lifecycle.md](app-lifecycle.md).
- An app's pages answering only at the cloud's address, never on the gateway's own hostname: ACCESS-047 in [users-and-access.md](users-and-access.md).
- A public link answering from the edge cache for up to a minute: SHARED-177 in [common-data.md](common-data.md).
- A tampered signed file link refused at the edge: SHARED-100 in [common-data.md](common-data.md), and on a custom domain CLOUD-SETUP-106 in [cloud-setup.md](cloud-setup.md).

## The edge signing key

The cloud signs file links and public-link files with a CloudFront key that the deploy generates. The deploy stores the key, the cloud's canonical address, and every address the distribution answers on in one encrypted parameter in AWS Systems Manager Parameter Store. Only the cloud data server reads it.

```gherkin
@cloud
Scenario: [CLOUD-RUN-063] A cloud operator finds the edge signing key stored with every address the cloud answers on
  # Intent: confirmed
  # Note: The parameter's description reads "CloudFront shared-file URL-signing config (keyPairId/domain/privateKey). Created by admin-installer." The cloud uses the list to keep a visit's sign-in and signed links on the address the visit used, which cloud-setup.md owns (CLOUD-SETUP-104, CLOUD-SETUP-107).
  Given a cloud operator's deployment already serves a custom domain
  When the cloud operator redeploys the cloud data server
  Then the deploy's log shows "Persisting CloudFront signing config to SSM…" and then "CloudFront signing config persisted."
  And Parameter Store holds the SecureString "/<prefix>/app-creds/_cloudfront-signing", tagged "starkeep:appId" "cloud-data-server" and "starkeep:managed" "true"
  And the parameter's value names the custom domain as the canonical address, and lists both the custom domain and the cloudfront.net address
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-064] A cloud operator finds the signing key's parameter rewritten in place after a redeploy
  # Intent: confirmed
  Given a cloud operator deployed the cloud before
  When the cloud operator redeploys the cloud data server
  Then Parameter Store shows a new version of "/<prefix>/app-creds/_cloudfront-signing" with the deploy's current key and addresses
  And the parameter keeps its tags
```

```gherkin
@cloud
Scenario: [CLOUD-RUN-065] A cloud operator whose signing parameter is damaged finds file links failing and the reason in the log
  # Intent: unclear
  # Note: Every other use of the parameter fails the same way: OAuth discovery for outside clients and every job run, which records "The dispatcher failed: CloudFront signing parameter is malformed". A redeploy writes the parameter again (CLOUD-RUN-064). A deleted parameter fails with AWS's own not-found error instead.
  Given a cloud operator hand-edited "/<prefix>/app-creds/_cloudfront-signing" so that its value lacks the private key
  And members report that Photos in the cloud shows no images
  When the cloud operator opens the data server's log in the AWS console
  Then the cloud operator finds a "Handler error:" line with "CloudFront signing parameter is malformed" for each file link request
  And each of those requests was answered with "Internal server error"
```

Behaviors owned elsewhere:

- Signed links and sign-in on a custom domain and on the cloudfront.net address: CLOUD-SETUP-104 to CLOUD-SETUP-107 in [cloud-setup.md](cloud-setup.md).
- Deleting the signing key at teardown: CLOUD-SETUP-119 in [cloud-setup.md](cloud-setup.md).
- The grant checks before the cloud signs a file link, and a forged or expired link: SHARED-099 and SHARED-100 in [common-data.md](common-data.md).

## Checking permissions before a deploy

The permission simulator in `packages/iam-permission-tests` checks the AWS calls the installer and the cloud make against the policies and boundaries they run under, without touching a live deployment. The cloud operator runs it from a Starkeep checkout with `pnpm simulate --context=<name>`, and `pnpm simulate --list-contexts` lists the contexts.

```gherkin
@local
Scenario: [CLOUD-RUN-066] A cloud operator sees the permission check pass when every modeled AWS call is allowed
  # Intent: confirmed
  Given a cloud operator has a Starkeep checkout with the current policies
  When the cloud operator runs `pnpm simulate --context=install-cloud-data-server` in `packages/iam-permission-tests`
  Then the output names the context and its principal, and lists the modeled calls under "== Expected calls (modeled) =="
  And the command exits 0
```

```gherkin
@local
Scenario: [CLOUD-RUN-067] A cloud operator sees the permission check list each denied call with its reason and fail
  # Intent: confirmed
  # Note: The cloud operator may also pass trace files captured from a real install. Calls in the traces that the policies deny are listed the same way, under the principal that made them.
  Given a cloud operator changed a policy so that one modeled call of the cloud data server's install is no longer allowed
  When the cloud operator runs `pnpm simulate --context=install-cloud-data-server` in `packages/iam-permission-tests`
  Then the output lists the call's action and resource under "DENIED by policy/boundary:", with a "why:" line saying what the call is for
  And the command exits 1
```

## The Storage page

```gherkin
@local
Scenario: [CLOUD-RUN-068] A local operator opening the Storage page reads what this computer keeps, and finds the way back
  # Intent: confirmed
  # Note: The panel's controls belong to residency-and-stand-ins.md, except "Reclaim deleted files" in common-data.md and "Check sync integrity" in sync.md.
  Given the local operator uses admin-web on a computer that runs the local data server
  When the local operator opens the Storage page
  Then the page shows the heading "Storage" with an "Experimental" badge
  And the page says "This machine keeps every file in your Starkeep library, except large photo and video originals, which can be downloaded on demand. It also keeps photo and video previews up to its ceiling. Turn on "Keep originals here" to keep every original too. Nothing is removed unless you free up space."
  And a "Photos & videos" panel holds the page's controls
  And a "← Dashboard" link leads back to the dashboard
```
