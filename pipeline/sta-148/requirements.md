# STA-148 requirements: a cost source without the legacy report

Written 2026-12-07 by the spec step, on `feat/sta-148-cost-source`, and revised the same day for the owner's answers to F30 and F31. The comparison of cost sources, with probe results and AWS sources, is in ~/projects/starkeep/starkeep-core-sta-148/pipeline/sta-148/cost-source-options.md. The owner questions are in ~/projects/starkeep/starkeep-core-sta-148/pipeline/sta-148/owner-questions.md, and the decisions in ~/projects/starkeep/starkeep-core-sta-148/pipeline/sta-148/decisions.md.

## Request

The owner wrote: "Look into STA-148. I didn't want to use cost explorer before because it's too expensive, but perhaps we could provide an option to use it. Or maybe there is another way, like Data Exports that the tickets suggests. Need to clarify and flesh out the problems to solve."

The owner answered F30 and F31 on 2026-12-07: "F30/F31: Option 2 for F30, but keep CUR as an optional opt-in for account types that support it, and keep it by default for deployments that already have it working. CUR's advantage is that it's free. F31 follows this answer, lmk if clarification is needed."

These requirements build on the coordinator's reading of that answer, which the coordinator sent to the owner for correction:

1. With the legacy report on, the Costs section and `starkeep cloud cost` read the report automatically, because the report is free.
2. With the report off, the Costs section shows a button that asks Cost Explorer, plus a link to the AWS console. `starkeep cloud cost` asks Cost Explorer on each run. Both share the six-hour cache.
3. A new deployment starts without the report. The operator may turn the report on only where the account allows it. In an `aws signup` project account the switch refuses before any deploy, so the deploy never fails.
4. A deployment that already has a working report keeps the report on by default, so an update sheds nothing.
5. When an operator turns the report off, the update removes the report definition and stops managing the bucket and its policy. The files already written stay (F31 option 5, applied only to this path).

## Problems

1. An operator on an `aws signup` project account cannot deploy the cloud. Every deploy creates a legacy Cost and Usage Report, and AWS's managed policies for project accounts deny `cur:PutReportDefinition` on the Free and the Paid plan (STA-147, row D12, confirmed live). STA-125 makes such accounts the main onboarding path, so most new operators would hit this failure.
2. An operator on a project account would have no cost view even once the deploy works, because Data Exports is denied there too (confirmed live). This operator has the most reason to watch spend: the Free plan runs on credits for at most six months, and a spend limit pauses the whole project.
3. An operator on a plain account would lose a free cost source if Starkeep dropped the legacy report. The report costs nothing to read, while Cost Explorer charges for each request.
4. An operator of an existing deployment must be able to update in place. Every deployment made so far holds the report definition, a non-empty billing bucket and its bucket policy in the cloud data server's Pulumi state. A deploy that drops them from the program fails, because the bucket is not empty. The README's Get Started lets anyone deploy a cloud, so deployments outside the owner's own exist.
5. An operator who turns the report on in an account that denies the report would meet a deploy that fails halfway, unless Starkeep checks first.
6. An operator whose cost view moves to Cost Explorer gets a generic "Could not load cost data." while the bootstrap stack does not grant the Cost Explorer read. The live admin-app role can read only the billing bucket today (probe 8 in the options document), and only a bootstrap stack update changes that role.
7. An operator who looks at costs often would pay for each look, because Cost Explorer charges $0.01 per request. Uncached, heavy use costs about $12 a month, more than a small deployment's own bill. This cost is the owner's reason for avoiding Cost Explorer so far.
8. An operator on a plain account where nobody has opened Cost Explorer gets an error from the Cost Explorer API until someone opens Cost Explorer once in the AWS console. AWS offers no API to turn it on.

These items look like problems but are solutions or side effects:

- "CUR is legacy" is not a problem on its own. AWS recommends Data Exports, but has announced no end date, and the report works in plain accounts.
- "Remove the billing bucket" and "add a cache" are solutions to problems 1 and 7.
- Cost Explorer shows 13 months of history on a new deployment's first day, and its display names avoid the raw `AuroraDSQL` label (defect STA-165 on CLOUD-RUN-006). Both are side benefits, not reasons to switch.

## Goals

- A cloud deploy works in plain accounts and in `aws signup` project accounts.
- Every operator can see this month's cost by service in Starkeep, in both account kinds.
- Where the operator keeps the free report, the cost view reads the report and costs nothing.
- Where the report is off, the cost view charges only for deliberate looks, and the charge stays small and bounded.
- Existing deployments update in place, keep their report and keep their data.
- Turning the report on or off never leaves a deploy failed halfway.

## Non-goals

- Picking the deploy region in a project account. STA-147's "Option B: code changes" item 2 covers it, under STA-125.
- Showing a project account's Free plan credits or spend limit. A separate ticket could use `freetier:GetAccountPlanState`; see "Other sources considered" in the options document.
- Rows for services that cost $0.00. Questions Q9 and Q10 (CLOUD-RUN-007 and CLOUD-RUN-009) already hold that behaviour, and this feature keeps it as it stands, under both sources.
- Cost per app or per Starkeep resource, cost alerts, and budgets.
- Changing what an organization's management account sees. Both the report and Cost Explorer show the whole organization there.
- A report choice in the setup wizard or in `starkeep setup --cloud`. An operator turns the report on after setup (decision "Where does the operator turn the report on and off?").
- Data Exports, in any account.
- Deleting the report files already written, when the report turns off.
- Asking Cost Explorer while the report is on, for a month the report lacks or before the report's first delivery.

## Requirements

"Probe" marks a requirement that needs the STA-149 live check in a project account (section "Items for the STA-149 live check in a project account" of the options document) before the requirement counts as met.

### Deploy and the report switch

1. A new cloud deploy into an `aws signup` project account, in the account's project region, finishes on the Free plan and on the Paid plan, with no call that the account's managed policies deny. Probe. Scenario CLOUD-SETUP-200.
2. A new deployment starts with the cost report off, in every account kind: the deploy creates no report definition, no billing bucket and no bucket policy. A cloud deploy into a plain account still finishes. Scenario CLOUD-SETUP-200.
3. The operator turns the report on with `starkeep cloud cost report on` and off with `starkeep cloud cost report off`. `starkeep cloud cost report` alone prints whether the report is on and changes nothing. In admin-web, a "Cost report" switch in the Costs section does the same: flipping it opens a dialog, and its "Turn on" or "Turn off" button runs the update. Both surfaces run the same update and print its progress. Scenarios CLOUD-SETUP-201, CLOUD-SETUP-202 and CLOUD-SETUP-204.
4. Before the switch saves "on" or starts an update, Starkeep checks, with a call that changes nothing, whether the AWS account allows the report. Where the account refuses, the switch says "This AWS account does not allow cost reports.", saves nothing and runs no update. The CLI then exits with status 1, and admin-web's switch returns to off. Probe: which read call a project account denies, and with which error. Scenario CLOUD-SETUP-203.
5. When an update's report creation fails although the check in requirement 4 passed, such as under an organization policy that denies only the creation, the update ends with the same sentence, the switch stays off, and the cloud keeps serving. The next update with the report off finishes and leaves no billing bucket from the failed attempt. Scenario CLOUD-SETUP-205.
6. The switch's state belongs to the deployment, not to one computer. Every update keeps the switch as it stands until an operator changes it: `starkeep update --platform`, Redeploy in admin-web, an install from the terminal, and an update from a second computer that picked up the deployment. Scenario CLOUD-SETUP-201.
7. A deployment whose earlier deploy created the report counts as "on" when it first updates with this version. The update keeps the report definition, the billing bucket, its policy and its files, and the cloud keeps its address, its data and its accounts. Scenario CLOUD-SETUP-201.
8. Turning the report off runs an update that deletes the report definition, so AWS writes no further report files. The billing bucket, its policy and the files already written stay in the account. The plan keeps the bucket and its policy in the deploy rather than dropping them from the deploy's state (decision "Does turning the report off drop the billing bucket from the deploy's state?" in `decisions.md`). Scenario CLOUD-SETUP-204.
9. Turning the report on again after requirement 8 finishes, and uses the bucket that requirement 8 kept, with its earlier files. Scenario CLOUD-SETUP-206.
10. Uninstall of the cloud data server and `scripts/teardown-cloud-data-server.sh` remove the report definition and the billing bucket, both where the deploy manages them and where requirement 8 kept the bucket, and pass over them where they are absent. The uninstall warning names the billing bucket only where the account holds one. Scenarios CLOUD-SETUP-065 and CLOUD-SETUP-119, on note lines.

### Which source each surface reads

11. With the report on, the Costs section and `starkeep cloud cost` read the report and make no Cost Explorer request, as today. The section shows the table as soon as it opens. Scenarios CLOUD-RUN-005, CLOUD-RUN-006, CLOUD-RUN-010, CLOUD-RUN-011, CLOUD-RUN-012 and CLOUD-RUN-075 to CLOUD-RUN-077.
12. With the report off, the Costs section opens without a table and makes no Cost Explorer request. The section shows a "Show costs" button and an "AWS console" link to the AWS console's Cost Explorer page. Probe: the link target works for a project account's operator. Scenario CLOUD-RUN-090.
13. With the report off, "Show costs" shows this month's cost by service from Cost Explorer, month to date and projected, with totals, under the same table as the report path. The table leaves out tax, credits, refunds, reservation fees and recurring Savings Plan fees, and keeps other charges, such as domain registrations. Scenarios CLOUD-RUN-005, CLOUD-RUN-010 and CLOUD-RUN-011.
14. With the report off, `starkeep cloud cost` asks Cost Explorer on each run, unless the cache in requirement 15 holds an answer. Scenarios CLOUD-RUN-075 and CLOUD-RUN-094.
15. On one computer, admin-web and the CLI share one cache of Cost Explorer answers, kept on disk. An answer under six hours old serves every later look at the same month, across admin-web restarts, and makes no request. Every table from Cost Explorer shows an "As of <time>" line with the answer's time. One computer therefore makes at most one Cost Explorer request per month shown in any six hours. Scenarios CLOUD-RUN-091 and CLOUD-RUN-094.
16. When the Costs section opens with the report off and the cache holds an answer for this month under six hours old, the section shows that table at once, without the button. Once the answer is six hours old, the section shows the button again. Scenario CLOUD-RUN-091.
17. With the report off, `starkeep cloud cost --month` reads any of the 13 months before the current one, including months before the deploy. For a month further back, or a month with no data, the command says "No cost data for <month>." With the report on, `--month` reads the report as today, and says "No cost report covers <month>." for a month the report does not cover. Scenarios CLOUD-RUN-076 and CLOUD-RUN-095.
18. When this month has no data yet, the Costs section and the CLI say "Cost report configured — data arrives within 24 hours." with the report on, as today, and "No cost data yet." with the report off. Scenarios CLOUD-RUN-012 and CLOUD-RUN-077.
19. With the report off, an operator whose bootstrap stack predates the Cost Explorer read sees a message that starts "This deployment's bootstrap predates" and names `starkeep update --platform --bootstrap`, in the Costs section and in the CLI, in place of "Could not load cost data.", as CLOUD-SETUP-064 does for installs. The CLI exits with status 1. Scenarios CLOUD-RUN-092 and CLOUD-RUN-096.
20. With the report off, an operator on a plain account where nobody has opened Cost Explorer reads "Open Cost Explorer once in the AWS console." in the Costs section and in the CLI. The CLI exits with status 1. Probe: the error string, item 7 of the STA-149 list. Scenarios CLOUD-RUN-092 and CLOUD-RUN-096.
21. Lambda, S3 and Aurora DSQL show their short labels under both sources. Any other service shows under the source's own name: its AWS product code from the report, such as "AmazonDynamoDB", and Cost Explorer's display name, such as "Amazon DynamoDB" (F32, option 1, answered 2026-12-07). Scenarios CLOUD-RUN-006, CLOUD-RUN-008 and CLOUD-RUN-093.

### Permissions

22. The admin-app role gains `ce:GetCostAndUsage` on `"*"` and keeps its read of the billing bucket. The cloud-data-server role, the foundational boundary and the temp install policies gain no Cost Explorer action. The change passes the reachability review in `docs/reachability-review-requirement.md`, and `docs/data-roles-and-permissions.md` lists the new grant. CLOUD-SETUP-080 still holds.
23. The cloud-data-server role's temp install policy, the foundational boundary, the uninstall grants and the teardown script keep the report permissions (`cur:PutReportDefinition`, `cur:DescribeReportDefinitions`, `cur:DeleteReportDefinition`) and the billing-bucket grants, because the switch creates and deletes the report. Keeping the bucket after the report goes off needs no new permission. The check in requirement 4 runs under a principal that already holds its read action, or the plan names the one grant it adds and passes the reachability review for that grant. `docs/data-roles-and-permissions.md`, the IAM permission tests and the `pnpm simulate` contexts agree with the result.

### Changes from the first draft

- The first draft's requirement that a deploy creates no AWS resource the cost display does not read, and its requirement that the account holds no report after an update, became requirements 2, 7 and 8: the report stays wherever the operator keeps it, and the cost view reads it.
- The first draft's requirement to narrow the `cur:*` and billing-bucket permissions, with a removal ticket, no longer applies: the switch uses those permissions (requirement 23).
- The first draft's requirements for F30 options 1, 3, 4 and 5 (automatic loading, an opt-in setting, a link only) no longer apply. Requirement 12 keeps the console link, beside the button.

## Slices

1. **Cost Explorer on request.** Requirements 11 to 22. The bootstrap grant, the Cost Explorer reader, the shared cache, the source choice, the Costs section's button, link and "As of" line, the CLI changes, the messages, and the Costs scenarios in `scenarios/cloud-runtime.md`. Until slice 2 ships, every deployment holds the report, so the reader picks the report path; the slice can ship first and changes nothing visible for existing deployments.
2. **The report switch, from the terminal.** Requirements 1 to 10 and 23, with requirement 3's terminal half. The deploy program's switch, the switch's stored state and the existing-deployment default, the account check, the turn-off and turn-on paths, uninstall, the teardown script, the docs, and the CLOUD-SETUP scenarios. The slice needs slice 1, because a deployment without the report otherwise has no cost view.
3. **The report switch in admin-web.** Requirement 3's admin-web half: the "Cost report" switch and its dialog. The slice needs slice 2.
4. **Live check.** STA-149's deploy in a plain account and in a project account, with the items in the options document's section "Items for the STA-149 live check in a project account". The check covers requirements 1, 4, 12 and 20. An agent cannot do this slice.

PR #260 merged on 2026-12-07, and this branch builds on it. Open PR #254 (`feat/sta-95-browser-node`) changes `docs/data-roles-and-permissions.md` and `scenarios/questions.md`, which slices 1 and 2 also change; its scenario changes use no CLOUD-RUN or CLOUD-SETUP ID.

## Owner questions

- F30. Where should the cost view's numbers come from? Answered 2026-12-07: option 2, with the legacy report as an opt-in.
- F31. How should an existing deployment shed its cost report? Answered 2026-12-07: it keeps the report; option 5 applies when the operator turns the report off.
- F32. Under which name should a service outside Starkeep appear under Cost Explorer? Answered 2026-12-07: option 1, Cost Explorer's display name.

## Scenarios

Step 2 wrote and changed these scenarios, all with `# Result: no test yet` or their existing marks:

- Changed in `scenarios/cloud-runtime.md`: CLOUD-RUN-005 to CLOUD-RUN-012 and CLOUD-RUN-075 to CLOUD-RUN-077, each naming its source.
- Added in `scenarios/cloud-runtime.md`: CLOUD-RUN-090 to CLOUD-RUN-096.
- Changed in `scenarios/cloud-setup.md`: CLOUD-SETUP-200 and CLOUD-SETUP-201, and note lines on CLOUD-SETUP-065 and CLOUD-SETUP-119.
- Added in `scenarios/cloud-setup.md`: CLOUD-SETUP-202 to CLOUD-SETUP-204.

Step 3 added CLOUD-SETUP-205 (requirement 5) and CLOUD-SETUP-206 (requirement 9) in `scenarios/cloud-setup.md`, from the range CLOUD-SETUP-205…209.
