# Owner questions: STA-148

## Needs an answer

## Proceeding on a recommendation

## Answered

### F34. Should admin-web's cost report dialog say that the update also deploys this computer's newer cloud data server code? — STA-148, Merge-safe (repository ID Q59) (answered)

Turning the cost report on or off runs an update of the cloud data server, and every such update deploys the Starkeep code on the operator's computer. When that code differs from the code the cloud runs, the update changes more than the report. `starkeep cloud cost report on|off` says so before the update. Admin-web's dialog said only "The cloud update takes 10 to 20 minutes." A computer whose code lacks changes the cloud runs meets the deploy guard's refusal in both surfaces, so the case concerns only code that the cloud does not run yet. Admin-web's custom domain section has the same gap and would follow the answer. Source: ~/projects/starkeep/2026-12-07-sta-148-review-2.md, section "What deploys, and when the checkout differs from the cloud (problem 4)".

- Option 1: Add one short sentence, "The update also deploys this computer's code." (7 words), shown only when the computer's code differs from the cloud's, as the CLI's note already is. The operator learns before the update that it ships more than the report.
- Option 2: Say nothing, as before. The dialog stays one sentence, and the operator learns of the code change only from the update's output.
- Recommendation: Option 1, for parity with the CLI in a dialog that already guards a real risk, a 10-to-20-minute cloud update.
- Scope: Merge-safe. Work proceeds on option 1, which the branch implements. Option 2 removes one sentence, one field of the report check's answer and one scenario.

The scenario this question leaves unclear:

```gherkin
@cloud
Scenario Outline: [CLOUD-SETUP-210] A cloud operator whose computer's code may differ from the cloud's is told in the cost report dialog that the update also deploys that code
  # Intent: confirmed
  Given the cloud's cost report is off
  And the Starkeep code on this computer <compares with the cloud's>
  When the cloud operator turns the "Cost report" switch on in the dashboard's Costs section
  Then the dialog says "The cloud update takes 10 to 20 minutes." and "The update also deploys this computer's code."

  Examples:
    | compares with the cloud's                             |
    | differs from the cloud's                              |
    | cannot be compared with the cloud's within 20 seconds |
```

Answer: Option 1 (owner, 2026-12-08). The dialog adds "The update also deploys this computer's code." when this computer's code differs from the cloud's, as the branch builds.

### F32. Under which name should a service outside Starkeep appear in the cost table under Cost Explorer? — STA-148, Merge-safe (answered)

With the cost report off, the Costs section and `starkeep cloud cost` read Cost Explorer (F30's answer). Cost Explorer returns display names, such as "Amazon DynamoDB", "AmazonCloudWatch" or "EC2 - Other", and no product codes when grouping by service. With the report on, the table keeps the report's product codes, such as "AmazonDynamoDB" (CLOUD-RUN-093), and Lambda, S3 and Aurora DSQL keep their short labels under both sources (decision of 14:09 in `decisions.md`).

- Option 1: Show Cost Explorer's display name. The name matches what the operator sees in the AWS console's Cost Explorer page, which the Costs section links to. An operator who turns the report on or off sees other services' names change once.
- Option 2: Translate display names back to product codes with a table in Starkeep. The table can cover only services someone has seen, so an unknown service still shows its display name.
- Recommendation: Option 1, because the operator reads the same name in Starkeep and in the AWS console, and option 2 shows a mix of codes and names whenever AWS adds a service.
- Scope: Merge-safe. Changing the name later changes one label table and one scenario.

```gherkin
@cloud
Scenario: [CLOUD-RUN-008] A cloud operator sees another service's cost from Cost Explorer under the name the AWS console shows
  # Intent: unclear F32
  # Result: no test yet
  # Note: F32's recommended answer: the table shows Cost Explorer's display name, such as "Amazon DynamoDB", the name the AWS console's Cost Explorer page shows. The other answer translates display names back to product codes, such as "AmazonDynamoDB". With the cost report on, CLOUD-RUN-093 holds.
  Given a cloud operator is signed in to admin-web on the computer that deployed the cloud
  And the cloud's cost report is off
  And the AWS account also runs a DynamoDB table outside Starkeep, which cost $0.40 this month
  When the cloud operator clicks "Show costs" in the dashboard's Costs section
  Then the table lists "Amazon DynamoDB" with $0.40 month-to-date
  And the total includes the $0.40
```

Answer: Option 1 (owner, 2026-12-07). The table shows Cost Explorer's display name; CLOUD-RUN-008 is confirmed.

### F33. Do you approve the upgrade path for existing deployments? — STA-148, Provisional (answered)

The merge-and-release profile asks the owner to approve the upgrade path of a change that existing deployments must pick up. Every existing deployment holds the cost report, and the plan keeps it on at the first update, so the Costs section and `starkeep cloud cost` behave as today. Only an operator who wants the report off, or wants to read Cost Explorer, needs the bootstrap update that adds the admin-app role's `ce:GetCostAndUsage` and `cur:DescribeReportDefinitions` grants. Details: ~/projects/starkeep/starkeep-core-sta-148/pipeline/sta-148/plan.md, section "Upgrade path for existing deployments".

- Option 1: No required step. `starkeep update --platform` (or Redeploy) keeps the report. Turning the report off refuses with a message that names `starkeep update --platform --bootstrap` until the operator runs it with the AWS account owner's credentials. The coordinator flags the optional bootstrap update to you in chat at merge.
- Option 2: Ask every operator to run the bootstrap update at once. Nothing breaks without it, so the step costs every operator a run with the account owner's credentials for a feature most will not use.
- Recommendation: Option 1, because no operator loses anything by waiting, and the switch itself names the step when it becomes necessary.
- Scope: Provisional. Work proceeds on option 1, and slices 1 and 2 do not merge until you approve. A different answer changes only the operator notice at merge.

Answer: Option 1 (owner, 2026-12-07: "F33: Option 1"). No required step; the coordinator flags the optional `starkeep update --platform --bootstrap` to the owner in chat at merge.

### F30. Where should the cost view's numbers come from, now that project accounts deny the legacy report? — STA-148, Blocking (answered)

Every deploy creates a legacy Cost and Usage Report, which `aws signup` project accounts deny, so the deploy fails there. Data Exports, AWS's suggested replacement, is denied in project accounts too (confirmed live in STA-147), so it cannot be the fix. Cost Explorer works in both account kinds and gives the same per-service, month-to-date numbers, at $0.01 per request. With a six-hour cache shared by the CLI and admin-web on one computer, realistic use costs $0.10 to $0.50 a month and at most $1.24; uncached heavy use costs about $12. The numbers and every source are in ~/projects/starkeep/starkeep-core-sta-148/pipeline/sta-148/cost-source-options.md, section "What Cost Explorer costs per deployment per month".

- Option 1: Cost Explorer, loaded automatically with the dashboard and cached (the ticket's plan). The Costs section looks as it does today in both account kinds. Spend follows how often the dashboard opens, up to $1.24 a month per computer.
- Option 2: Cost Explorer on request. The Costs section shows a button and a link to the AWS console, and asks Cost Explorer only when the operator presses the button; `starkeep cloud cost` asks per run, as today. Both share the cache. An operator who never looks pays nothing; regular use costs about $0.22 a month, at most $1.24.
- Option 3: Cost Explorer as an opt-in setting, off by default. With the setting off, the Costs section shows only the link. With it on, the section behaves as option 1. The operator has to find the setting before seeing any number, and the CLI needs its own rule.
- Other answers: option 4 shows no in-app cost anywhere, only the link, and removes the CLI command's table. Option 5 keeps the legacy report wherever the account allows it and shows only the link in project accounts; it needs no migration, but leaves project-account operators, who run on credits and a spend limit, without in-app numbers. Budgets (free, but a few fixed rows) and CloudWatch billing metrics (an irreversible billing preference, probably unavailable in project accounts) are compared in the options document.
- Recommendation: Option 2, because it gives every operator the same numbers as today in both account kinds while the charge follows only deliberate looks. Option 3 reaches the same zero default spend, but hides the view behind a setting that the operator must find and understand. Option 1 charges for every dashboard load, including loads where nobody looks at costs.
- Scope: Blocking for slices 1 and 2 of ~/projects/starkeep/starkeep-core-sta-148/pipeline/sta-148/requirements.md. Options 1 to 3 need the bootstrap grant, a new reader and a request bound; option 4 removes the reader and the table; option 5 turns slice 2 from a removal into a deploy-time skip and drops F31. Building one and switching later redoes the reader, the IAM grants, the deploy change and about 15 scenarios.

Answer: Option 2, plus the legacy report as an opt-in (owner, 2026-12-07). Owner, verbatim (2026-12-07): "F30/F31: Option 2 for F30, but keep CUR as an optional opt-in for account types that support it, and keep it by default for deployments that already have it working. CUR's advantage is that it's free. F31 follows this answer, lmk if clarification is needed." Coordinator's reading, sent to the owner in chat for correction: with the report on, the Costs section and the CLI read the report automatically, because it is free; with the report off, they show the Cost Explorer button and the console link. A new deployment starts without the report, and the operator may turn it on only where the account allows it; in a project account the switch refuses before any deploy, so the deploy never fails. A deployment that already has a working report keeps it on by default.

### F31. How should an existing deployment shed its cost report when it updates? — STA-148, Provisional (answered)

Every deployment made so far holds a report definition, a non-empty billing bucket and the bucket's policy, all managed by the cloud data server's deploy. If the deploy simply stops declaring them, the next `starkeep update --platform` or Redeploy tries to delete them and fails, because the bucket is not empty and the narrowed permissions refuse the deletes. The README's Get Started lets anyone deploy a cloud, so deployments outside the owner's own may exist. The question applies under F30 options 1 to 4; under option 5 it disappears.

- Option 1: Existing deployments tear down and deploy again. They lose their data, address and accounts, and the update path breaks for them.
- Option 2: The update deletes the report, empties the bucket and deletes it. Nothing stays in AWS, and the operator loses the report files already written, which are the account's billing history.
- Option 3: The deploy keeps managing the report where it exists, and new deployments create none. The report keeps running unread, and the report and bucket permissions stay forever.
- Option 4: The update stops managing the three resources and leaves them in AWS. The report keeps writing a file into the operator's bucket every day, with nothing reading it.
- Option 5: The update deletes the report definition, then stops managing the bucket and its policy. Nothing new gets written, and the files already written stay in the operator's bucket. The deletion step does nothing on a deployment without a report, and one delete permission stays until a cleanup ticket removes it.
- Option 6: The legacy report stays the cost source wherever the account allows it. This option is F30's option 5; the scope document advised against it.
- Recommendation: Option 5, because the operator keeps the deployment, its data and the report files already written, and the account stops accumulating files nobody reads. Option 2 also stops the report, but deletes the operator's billing history without asking. Option 4 leaves a report writing into the account indefinitely.
- Scope: Provisional. Work on slice 2 proceeds on option 5, and slice 2 does not merge until the owner answers. A different answer changes one pre-deploy step and which permissions narrow at once, not the reader or the scenarios of slice 1.

The scenario this question leaves unclear:

```gherkin
@cloud
Scenario: [CLOUD-SETUP-201] A cloud operator updates a cloud whose earlier deploy set up a cost report, and the cloud keeps its address, its data, and its accounts
  # Intent: unclear F31
  # Result: no test yet
  # Note: Earlier deploys set up an AWS cost and usage report and a bucket for it. F31 decides what happens to them; under every option except a tear-down, the cloud itself stays.
  Given the cloud operator deployed the cloud with an earlier Starkeep version, whose deploy set up an AWS cost and usage report
  And the checkout's upstream holds newer platform commits
  When the cloud operator runs "starkeep update --platform"
  Then "starkeep cloud status" shows the cloud data server as current
  And the cloud keeps its address, its data, and its accounts
```

Answer: Follows F30 (owner, 2026-12-07): an existing deployment keeps its report by default, so an update sheds nothing. Coordinator's reading, sent to the owner in chat for correction: when an operator turns the report off, the update removes the report definition and stops managing the bucket and its policy, and the files already written stay (option 5, applied only to turning the report off). CLOUD-SETUP-201 changes to match in step 2.
