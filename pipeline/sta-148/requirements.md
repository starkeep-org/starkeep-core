# STA-148 requirements: a cost source without the legacy report

Written 2026-12-07 by the spec step, on `feat/sta-148-cost-source`. The comparison of cost sources, with probe results and AWS sources, is in ~/projects/starkeep/starkeep-core-sta-148/pipeline/sta-148/cost-source-options.md. The owner questions are in ~/projects/starkeep/starkeep-core-sta-148/pipeline/sta-148/owner-questions.md.

## Request

The owner wrote: "Look into STA-148. I didn't want to use cost explorer before because it's too expensive, but perhaps we could provide an option to use it. Or maybe there is another way, like Data Exports that the tickets suggests. Need to clarify and flesh out the problems to solve."

The ticket and its scope document, both by the ticket's author, assume a switch to Cost Explorer. The owner has not settled the direction. Owner question F30 holds that choice.

## Problems

1. An operator on an `aws signup` project account cannot deploy the cloud. Every deploy creates a legacy Cost and Usage Report, and AWS's managed policies for project accounts deny `cur:PutReportDefinition` on the Free and the Paid plan (STA-147, row D12, confirmed live). STA-125 makes such accounts the main onboarding path, so most new operators would hit this failure.
2. An operator on a project account would have no cost view even once the deploy works, because Data Exports is denied there too (confirmed live). This operator has the most reason to watch spend: the Free plan runs on credits for at most six months, and a spend limit pauses the whole project.
3. An operator on a plain account must not lose the cost view as a side effect of fixing problem 1. Today the dashboard's Costs section and `starkeep cloud cost` show month-to-date cost by service with a month-end projection.
4. An operator of an existing deployment must be able to update in place. Every deployment made so far holds the report definition, a non-empty billing bucket and its bucket policy in the cloud data server's Pulumi state. A deploy that drops them from the program fails on the next `starkeep update --platform` or Redeploy, because the bucket is not empty and narrowed permissions refuse the deletes. The README's Get Started lets anyone deploy a cloud, so deployments outside the owner's own exist.
5. An operator of an existing deployment gets a generic "Could not load cost data." when the reader moves to a source that the bootstrap stack does not yet grant. The live admin-app role can read only the billing bucket today (probe 8 in the options document), and only a bootstrap stack update changes that role.
6. An operator who looks at costs often would pay for each look if the source charges per request. Cost Explorer charges $0.01 per request, and the dashboard asks on every page load. Uncached, heavy use costs about $12 a month, more than a small deployment's own bill. This is the owner's reason for avoiding Cost Explorer so far.
7. An operator on a plain account where nobody has opened Cost Explorer gets an error from the Cost Explorer API until someone opens it once in the AWS console. AWS offers no API to turn it on. This problem exists only if F30 picks Cost Explorer.

These items look like problems but are solutions or side effects:

- "CUR is legacy" is not a problem on its own. AWS recommends Data Exports, but has announced no end date, and the report works in plain accounts.
- "Switch to Cost Explorer", "remove the billing bucket" and "add a cache" are solutions to problems 1, 2 and 6.
- "Give the roles that held CUR grants `ce:GetCostAndUsage` instead" over-grants. Only the admin-app role reads costs, as the scope document already points out.
- Cost Explorer would also show 13 months of history on a new deployment's first day, and its display names would fix the raw `AuroraDSQL` label (defect STA-165 on CLOUD-RUN-006). Both are side benefits, not reasons to switch.

## Goals

- A cloud deploy works in plain accounts and in `aws signup` project accounts.
- Every operator can find this month's cost by service, in Starkeep or one link away, as F30 decides.
- When the source charges per request, the operator's spend on the cost view stays small and bounded.
- Existing deployments update in place and keep their data.
- No Starkeep role or boundary keeps a permission that nothing uses.

## Non-goals

- Picking the deploy region in a project account. STA-147's "Option B: code changes" item 2 covers it, under STA-125.
- Showing a project account's Free plan credits or spend limit. A separate ticket could use `freetier:GetAccountPlanState`; see "Other sources considered" in the options document.
- Rows for services that cost $0.00. Questions Q9 and Q10 (CLOUD-RUN-007 and CLOUD-RUN-009) already hold that behaviour, and this feature keeps it as it stands.
- Cost per app or per Starkeep resource, cost alerts, and budgets.
- Changing what an organization's management account sees. Both the report and Cost Explorer show the whole organization there.

## Requirements

Each requirement names the owner questions it depends on. "F30: Cost Explorer" means the requirement applies only if F30 picks option 1, 2 or 3 of F30.

1. A cloud deploy into an `aws signup` project account, in the account's project region, finishes on the Free plan and on the Paid plan, with no call that the account's managed policies deny. Depends on: none. Scenario CLOUD-SETUP-200.
2. A cloud deploy into a plain account still finishes. Depends on: none. Existing scenarios cover the deploy.
3. A deploy creates no AWS resource that the cost display does not read. Depends on: F30.
4. An operator whose deployment was made by an earlier version, with a cost report, runs `starkeep update --platform` or Redeploy, and the update finishes in place: the cloud keeps its address, its data and its accounts. Depends on: F31. Scenario CLOUD-SETUP-201.
5. After that update, the account holds no cost report that nothing reads. Depends on: F30 and F31.
6. Uninstall and the teardown script still remove a legacy report and billing bucket where an older deploy left them, and pass over them where they are absent. Depends on: F31.
7. Once requirement 5's cleanup no longer needs them, no Starkeep role, boundary or temp policy holds `cur:*` actions or grants on `-billing-*` buckets. Any grant that F31's answer keeps for cleanup has a removal ticket. `docs/data-roles-and-permissions.md` and the IAM permission tests agree with the result. Depends on: F30 and F31.
8. In both account kinds, the CLI and the dashboard's Costs section show this month's cost by service, month to date and projected, with totals, and leave out tax, credits, refunds and reservation fees. CLOUD-RUN-005, 010, 011 and 075 keep their intent. Depends on: F30: Cost Explorer.
9. On one computer, the CLI and admin-web together make at most one Cost Explorer request per month shown in any six hours, across admin-web restarts. Depends on: F30: Cost Explorer.
10. Under F30 option 2, the dashboard makes no Cost Explorer request until the operator asks for costs. Under F30 option 3, it makes none while the setting is off. Depends on: F30.
11. Where Starkeep shows no in-app numbers (everywhere under F30 option 4, in project accounts under option 5, and under option 3 with the setting off), the Costs section links to the AWS console's cost page, and the CLI prints the link. Depends on: F30.
12. `starkeep cloud cost --month` reads any of the 13 months before the current one. For a month further back, or one with no data, the command says "No cost data for <month>." Depends on: F30: Cost Explorer.
13. Only the admin-app role gains the cost read, `ce:GetCostAndUsage` on `"*"`. The cloud-data-server role, the foundational boundary and the temp install policies gain nothing. The change passes the reachability review in `docs/reachability-review-requirement.md`. Depends on: F30: Cost Explorer.
14. An operator whose bootstrap stack predates the cost read sees a message that names `starkeep update --platform --bootstrap`, in the Costs section and in the CLI, in place of "Could not load cost data.", as CLOUD-SETUP-064 does for installs. Depends on: F30: Cost Explorer.
15. An operator on a plain account where Cost Explorer was never opened is told to open Cost Explorer once in the AWS console. Depends on: F30: Cost Explorer, and the error string from item 7 of the options document's STA-149 list.
16. When the source has no data for this month yet, the Costs section and the CLI say "No cost data yet." Depends on: F30: Cost Explorer. The wording is a logged decision.
17. Lambda, S3 and Aurora DSQL keep their short labels. Any other service shows under the name F32 decides. Depends on: F30: Cost Explorer, and F32.

## Slices

The slices can ship separately, in either order, because Cost Explorer answers whether or not a deployment still holds the legacy report.

1. **In-app costs from the chosen source.** Requirements 8 to 10 and 12 to 17. The bootstrap grant, the reader, the request bound, the Costs section and CLI changes, and the Costs scenarios in `scenarios/cloud-runtime.md`. F30 blocks this slice. Shipping it first means no operator loses the cost view.
2. **Deploy without the legacy report.** Requirements 1 to 7 and 11. The deploy program, the existing-installation step F31 chooses, uninstall, the teardown script, the narrowed policies and boundaries, the docs, and the CLOUD-SETUP scenarios. F30 blocks this slice too: under F30 option 5 the slice becomes a deploy-time skip in project accounts instead of a removal. F31 is Provisional for it.
3. **Live check.** STA-149's deploy in a plain account and in a project account, with the added items in the options document's section "Items for the STA-149 live check in a project account". An agent cannot do this slice.

Slices 1 and 2 touch files that open PR #260 (`feat/sta-95-own-addresses`) rewrites: the deploy program, `builtin-installs.ts`, the temp policies, the admin-app policy, the teardown script, `docs/data-roles-and-permissions.md`, `scenarios/cloud-runtime.md` and `scenarios/cloud-setup.md`. Implementation waits for #260 to merge. The requirements do not depend on #260.

## Owner questions

- F30. Where should the cost view's numbers come from? Blocking for slices 1 and 2.
- F31. How should an existing deployment shed its cost report? Provisional for slice 2.
- F32. Under which name should a service outside Starkeep appear? Merge-safe, and only if F30 picks Cost Explorer.

## Scenarios written in step 2

- CLOUD-SETUP-200 (requirement 1), intent confirmed.
- CLOUD-SETUP-201 (requirement 4), intent unclear F31.

F30 holds every other requirement, so step 2 wrote no Costs scenarios. After F30's answer, step 2 rewrites the Costs scenarios CLOUD-RUN-005 to 016 and 075 to 077, and adds scenarios for requirements 9 to 17 from the range CLOUD-RUN-090 to 099.
