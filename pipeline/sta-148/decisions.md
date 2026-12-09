# Decisions: STA-148

### STA-148 · intake · 2026-12-07 13:41

- Question: Where does the feature's pipeline state live, given that starkeep-core has no `feature-pipeline-coordinator` project profile?
- Alternatives: a feature folder `pipeline/sta-148/` on the feature branch; a folder outside the repository, as earlier STA-95 work did.
- Choice: `pipeline/sta-148/` on the feature branch, because the skill's default keeps state with the branch, so another operator gets it from one fetch. The owner decides before step 7 whether the folder merges into main or stays out of main's history.
- Cost to reverse: low; moving the folder is one commit.
- Tags: pipeline, assumption

### STA-148 · step 1 · 2026-12-07 13:52

- Question: Which empty-state copy replaces "Cost report configured — data arrives within 24 hours." and "No cost report covers <month>." once Cost Explorer is the source (scope document, decision 1)?
- Alternatives: the scope document's "No cost data yet — AWS shows costs within 24 hours." and "AWS has no cost data for <month>."; "No cost data yet." and "No cost data for <month>."
- Choice: "No cost data yet." for this month and "No cost data for <month>." for a past month, because the pipeline's UI copy rule allows at most four words in an empty state, and Cost Explorer has data within hours of a month's start, so a 24-hour promise adds little. The intent of CLOUD-RUN-012, 076 and 077 stays; only the quoted copy changes. Applies only if F30 picks Cost Explorer.
- Cost to reverse: low, two strings and three scenarios.
- Tags: ui, copy

### STA-148 · step 1 · 2026-12-07 13:52

- Question: Should the cost table keep charges of record type `Other`, such as `Amazon Registrar` domain registrations (scope document, decision 4)?
- Alternatives: keep them, as the planned record-type filter does; exclude `Other` as well.
- Choice: keep them, because a domain registration is real spend the operator chose, CLOUD-RUN-010 excludes only tax, credits, refunds and reservation fees, and the current report reader keeps such lines too (it skips only `Tax`, `Credit`, `Refund`, `RIFee` and `SavingsPlanRecurringFee`).
- Cost to reverse: low, one filter value.
- Tags: data, cost

### STA-148 · step 1 · 2026-12-07 13:52

- Question: How long may a Cost Explorer answer be reused before the next paid request (requirement 9)?
- Alternatives: 1 hour; 6 hours; 12 hours; 24 hours.
- Choice: 6 hours, shared by the CLI and admin-web on one computer and kept across admin-web restarts, because AWS updates the data at least daily and about three times a day in practice, so 6 hours skips at most one update, and the ceiling stays at $1.24 a month per computer. 12 hours halves the ceiling but can hide a whole update. Applies only if F30 picks Cost Explorer; the plan decides where the cache lives.
- Cost to reverse: low, one threshold.
- Tags: cost, threshold

### STA-148 · step 1 · 2026-12-07 13:52

- Question: Which cost sources does F30 offer the owner as main options?
- Alternatives: every source in ~/projects/starkeep/starkeep-core-sta-148/pipeline/sta-148/cost-source-options.md as an equal option; the three Cost Explorer variants as main options, with the console link and the keep-the-report option as "other answers", and Data Exports, Budgets and CloudWatch billing metrics only in the options document.
- Choice: the second, because Data Exports is denied in project accounts and cannot fix the failing deploy, Budgets reduce the per-service table to a few fixed rows and add deploy resources, and CloudWatch billing metrics need an irreversible billing preference that a project account probably cannot set. The owner can still pick any of them by answering F30 with its name.
- Cost to reverse: low, the owner's answer overrides the framing.
- Tags: process, cost

### STA-148 · step 1 · 2026-12-07 14:09

- Question: Where does the operator turn the legacy report on and off (requirement 3)?
- Alternatives: the CLI only; admin-web only; both, as `starkeep cloud cost report on|off` and a "Cost report" switch in the Costs section; a flag on `starkeep setup --cloud` and a wizard step as well.
- Choice: both the CLI and admin-web, and no setup flag or wizard step, because every other cloud setting, such as the custom domain, works from both surfaces, and the switch sits beside the costs it changes. A setup choice would add a question to every new operator's setup for a feature the owner made opt-in. `starkeep cloud cost report` alone prints the state, as `starkeep cloud domain` does.
- Cost to reverse: low; a setup flag can call the same update later.
- Tags: ui, cli

### STA-148 · step 1 · 2026-12-07 14:09

- Question: How does Starkeep tell, before any deploy, whether the account allows the report (requirement 4)?
- Alternatives: a read call to the report service, `cur:DescribeReportDefinitions`, which project accounts deny with every `cur:*` action; detecting a project account through Organizations or `freetier:GetAccountPlanState`; trying the deploy and rolling back on refusal.
- Choice: the read call, because it asks the service that the account's policies deny, costs nothing and changes nothing, and works for any account whose policies deny the report, not only project accounts. Requirement 5 covers an account that allows the read but denies the creation. Item 8 of the STA-149 list confirms the denial live.
- Cost to reverse: low; one check function.
- Tags: cloud, permissions

### STA-148 · step 1 · 2026-12-07 14:09

- Question: Which existing deployments count as having a working report, and so keep it on by default (requirement 7)?
- Alternatives: every deployment whose deploy state holds the report definition; only deployments whose billing bucket already holds a delivered report; asking the operator at the first update.
- Choice: every deployment whose deploy state holds the report definition, because a report exists in the state only after a deploy created it successfully, and AWS delivers the first file up to a day later, so the file test would turn off reports created yesterday. Asking at the update would stop `starkeep update --platform` runs in scripts.
- Cost to reverse: low; one condition in the default.
- Tags: cloud, data

### STA-148 · step 1 · 2026-12-07 14:09

- Question: How do the report's product codes and Cost Explorer's display names coexist in the cost table (requirement 21)?
- Alternatives: short labels for Lambda, S3 and Aurora DSQL under both sources, and each source's own name for any other service; a table that translates product codes into display names, or the reverse; product codes under both sources.
- Choice: short labels for the three, and each source's own name otherwise, because one deployment reads one source at a time, so the operator sees mixed names only after turning the report on or off. A translation table covers only services someone has seen. F32 still decides the Cost Explorer side.
- Cost to reverse: low; one label table.
- Tags: ui, data

### STA-148 · step 1 · 2026-12-07 14:09

- Question: Which copy do the Costs section's new controls use (requirements 4, 12, 15 and 20)?
- Alternatives: "Show costs", "Load costs" or "Check costs" for the button; "AWS console" or "Open in AWS" for the link; a "Cost report" switch with a dialog, or two buttons "Turn on report" and "Turn off report".
- Choice: a "Show costs" button, an "AWS console" link, an "As of <time>" line under a Cost Explorer table, and a "Cost report" switch whose dialog has "Turn on" or "Turn off" and "Cancel". Errors: "This AWS account does not allow cost reports." and "Open Cost Explorer once in the AWS console." Each label has at most three words, and each message is one short sentence. The switch opens a dialog because flipping it starts a cloud update of several minutes. The CLI runs `starkeep cloud cost report on|off` without a question, because the command itself states the intent.
- Cost to reverse: low; strings only.
- Tags: ui, copy

### STA-148 · step 1 · 2026-12-07 14:09

- Question: Where does the six-hour Cost Explorer cache live, and what does the Costs section show once an answer is older than six hours (requirements 15 and 16)?
- Alternatives: a file in `~/.starkeep/` beside `config.json`, keyed by AWS account and month; admin-web's memory; a cloud-side store; after six hours, the button again, or the old table with its "As of" line and a refresh button.
- Choice: one file in `~/.starkeep/`, keyed by AWS account and month, read and written by admin-web and the CLI, because only a file survives admin-web restarts and serves both surfaces, and a cloud store would need a Cost Explorer grant for a cloud role. After six hours the section shows the button again, because a table days old reads as current at a glance, and one click costs $0.01. Past months use the same six-hour lifetime, so one rule covers every answer.
- Cost to reverse: low; one file path and one threshold.
- Tags: cost, data

### STA-148 · step 1 · 2026-12-07 14:09

- Question: Does the report path offer Cost Explorer for a month the report lacks, or before the report's first delivery?
- Alternatives: never, with the report on; a "Show costs" button whenever the report has no data for the month shown.
- Choice: never, because the owner chose the report for being free, and an operator with the report on then never pays for the cost view. The report-path messages stay as today: "Cost report configured — data arrives within 24 hours." and "No cost report covers <month>." The decision of 13:52 on empty-state copy applies only to the Cost Explorer path.
- Cost to reverse: low; one condition per surface.
- Tags: cost, ui

### STA-148 · step 3 · 2026-12-07 14:22

- Question: Does turning the report off drop the billing bucket from the deploy's state (requirement 8)?
- Alternatives: drop the bucket and its policy from Pulumi state before the update, then import the bucket when the report turns on again; keep declaring the bucket and its policy unchanged while the bucket holds objects, and drop only the report definition.
- Choice: keep declaring them, because the operator sees the same result (no report; the bucket, its policy and the files stay), while the other path needs hand edits of the state, an import whose inputs must match exactly, an exception in the orphan cleaner and new uninstall code. Requirement 8's wording changed to match. Plan section "What the deploy keeps when the report goes off".
- Cost to reverse: medium; the state edit and the import would replace one condition in the program.
- Tags: cloud, data, deviation

### STA-148 · step 3 · 2026-12-07 14:22

- Question: Which principal runs the account check, and where do the readers learn whether the report is on (requirements 4, 6, 11, 23)?
- Alternatives: a new admin-app grant of `cur:DescribeReportDefinitions`; the cloud-data-server role under its temp policy, only inside an install; an SSM parameter under `platform/`; a field in `config.json`.
- Choice: the admin-app grant, and the report definition's existence as the readers' truth, with the deploy's Pulumi state as the installs' truth, because the check then runs before any change on every surface, and nothing new lives outside Pulumi state. Plan sections "Where the switch's state lives" and "Which principal checks whether the account allows the report".
- Cost to reverse: low; one check function and one policy statement.
- Tags: cloud, permissions

### STA-148 · step 3 · 2026-12-07 14:22

- Question: Does turning the report off need the bootstrap's Cost Explorer read first?
- Alternatives: refuse `on` and `off` with the bootstrap hint while the admin-app role lacks the new grants; allow `off` and let the Costs section show the hint afterwards.
- Choice: refuse, because an operator who turned the report off on an old bootstrap would have no cost view at all, and the readers could not tell the report's state.
- Cost to reverse: low; one condition in the operation.
- Tags: cloud, cli

### STA-148 · step 3 · 2026-12-07 14:22

- Question: What happens when a second caller needs a Cost Explorer answer while another process holds the request lock?
- Alternatives: wait up to 30 seconds for the holder's answer, then report "Could not load cost data."; wait, then ask anyway.
- Choice: wait, then report the error, because asking anyway breaks the one-request bound whenever a holder hangs, and a crashed holder's lock is already taken over by the stale-pid rule of `locks.ts`.
- Cost to reverse: low; one branch.
- Tags: cost, threshold

### STA-148 · step 3 · 2026-12-07 14:22

- Question: Which months does `starkeep cloud cost --month` ask Cost Explorer about, and what counts as "no data"?
- Alternatives: ask for any month and map AWS's error; answer a future month, or a month more than 13 months back, without a request.
- Choice: answer those months without a request, because each request costs $0.01 and probe 5 confirmed that 13 months back answers. An answer with no row left after labelling counts as no data.
- Cost to reverse: low; one bound.
- Tags: cost, cli

### STA-148 · step 3 · 2026-12-07 14:22

- Question: From which day does a cached Cost Explorer answer project the month?
- Alternatives: the day of the request; the day the cache is read.
- Choice: the day of the request, because the table's numbers describe that moment, and "As of" names it.
- Cost to reverse: low; one argument.
- Tags: data, cost

### STA-148 · step 3 · 2026-12-07 14:22

- Question: Which URL does the "AWS console" link open, and how does "As of" show the time?
- Alternatives: `https://console.aws.amazon.com/cost-management/home#/cost-explorer`, or the older `https://console.aws.amazon.com/cost-reports/home`; "As of 14:05", or a full date and time.
- Choice: the cost-management URL, which the console's current navigation uses, and "As of 14:05", with the date added only when the answer is from another day. STA-149 item 4 confirms the link in a project account.
- Cost to reverse: low; strings only.
- Tags: ui, copy

### STA-148 · step 3 · 2026-12-07 14:22

- Question: How does `starkeep cloud cost report` word its state and a request that changes nothing?
- Alternatives: "The cost report is on." and "The cost report is already on." with exit status 0; a `COST REPORT: on` line as `starkeep cloud status` prints.
- Choice: the sentences, because the command answers one question, and a request that changes nothing is no failure (exit 0, by the partial-work rule).
- Cost to reverse: low; strings only.
- Tags: cli, copy

### STA-148 · step 4 · 2026-12-07 14:40

- Question: Do CLOUD-RUN-007 and CLOUD-RUN-009 get tests in this feature, while the repository questions Q9 and Q10 stay open?
- Alternatives: leave both without a test, as plan section "Open items for the coordinator" proposed; test the recommended answers of Q9 and Q10.
- Choice: test the recommended answers (coordinator's decision). By the scenario rules, a scenario under a Merge-safe question gets a test of the recommended answer, so the merge gate's no-test-yet rule holds. The shared labelling function therefore lists Lambda, S3 and Aurora DSQL at $0.00 too (Q9) and leaves out another service whose cost rounds to $0.00 (Q10). This deviates from plan section "Cost Explorer reader, cache and request bound", which kept today's zero filter.
- Cost to reverse: low; one filter in `labelServiceCosts` and two tests.
- Tags: scenarios, cost, data

### STA-148 · step 4 · 2026-12-07 14:40

- Question: When does a source's answer count as no data, now that the table always lists Starkeep's three services?
- Alternatives: no row left after the labelling step, as the plan worded it; no service at all in the source's answer.
- Choice: no service at all in the source's answer (no delivered report, or no Cost Explorer group), because after Q9's answer the labelling step always leaves three rows. A month whose services all cost nothing still shows the three rows at $0.00, as CLOUD-RUN-007 states.
- Cost to reverse: low; one condition in the reader.
- Tags: cost, data

### STA-148 · step 4 · 2026-12-07 14:55

- Question: Which changesets does slice 1 add?
- Alternatives: one changeset each for `@starkeep/cli`, `@starkeep/operator`, `@starkeep/admin-installer` and `@starkeep/aws-bootstrap`, as plan section "Modules touched" lists; none.
- Choice: none. Every package slice 1 touches is private, so changesets ignores it and it never releases; commit 98df7236 dropped a changeset for the private installer for the same reason. `pnpm changeset status --since=origin/main` exits 0 on the branch. Operators get these changes from the core checkout.
- Cost to reverse: low; add a file under `.changeset/` if a touched package becomes public.
- Tags: release

### STA-148 · step 4 · 2026-12-07 14:55

- Question: How does admin-web's browser code know the shape of `/api/costs`'s answer?
- Alternatives: import the `CostsAnswer` type from `@starkeep/operator/costs`; mirror the type in `apps/admin-web/src/lib/cost-projection.ts`.
- Choice: mirror the type, because the test "the browser bundle reaches no server-only module" refuses even a type-only import from the operator package, and the file already mirrored `ServiceCost`.
- Cost to reverse: low; one type.
- Tags: admin-web

### STA-148 · step 4 · 2026-12-07 15:49

- Question: Which error code and wording does the install operation use when a switch change meets a bootstrap that predates the report read?
- Alternatives: code `REFUSED` with "This deployment's bootstrap predates the cost report switch. Run `starkeep update --platform --bootstrap` with the AWS account owner's credentials."; a new code such as `BOOTSTRAP_OUTDATED`.
- Choice: `REFUSED`, because the deployment's state forbids the change and no caller branches on the cause; the sentence starts as plan section "How a run resolves the switch" asks. A refused creation gets the new code `COST_REPORT_DENIED`, as the plan names.
- Cost to reverse: low; one code in `install-cloud-data-server.ts`.
- Tags: cli, errors

### STA-148 · step 4 · 2026-12-07 15:59

- Question: Which words does the uninstall warning use, now that it names the billing bucket only where one exists?
- Alternatives: the words CLOUD-SETUP-065 quotes ("This will permanently destroy the DSQL cluster, files bucket, billing bucket, Lambda, API Gateway, and the app IAM role."), without "billing bucket, " where none exists; the code's earlier words ("This permanently destroys the DSQL cluster, the files bucket, …").
- Choice: the scenario's words, because the scenario states the intended behaviour and had no test, so its quoted text and the code had drifted apart. When the bucket check fails, or no admin sign-in exists, the warning names "any billing bucket", which over-warns rather than hides a bucket; the operation's not-confirmed error uses the same form.
- Cost to reverse: low; one function in `uninstall-cloud-data-server.ts`.
- Tags: cli, copy

### STA-148 · step 5 · 2026-12-07 16:26

- Question: Which clock decides whether a cached Cost Explorer answer is fresh while a caller waits for another caller's request (review 1, problem 1)?
- Alternatives: the time the caller started, as before, which reads an answer from a holder that asked later as stamped in the future and asks again; the clock read anew at each look and at the request, with a fixed time only for tests; a tolerance for stamps a few minutes in the future.
- Choice: the clock read anew, because only a waiter's own wall clock always lies after the holder's stamp on one computer, and the decision that a future stamp counts as expired stays as it is. `readCosts` passes a fixed time to the cache only when its own caller fixed one.
- Cost to reverse: low; one clock function in `cost-cache.ts`.
- Tags: cost, review

### STA-148 · step 5 · 2026-12-07 16:37

- Question: Which words does the bootstrap hint use in the Costs section, in admin-web's switch and in the CLI (review 1, problem 4; coordinator's ruling)?
- Alternatives: the two 19-word hints, one for the Cost Explorer read and one for the switch, with backticks that admin-web shows as typed; one sentence for both surfaces with backticks in the CLI only; one sentence without backticks for both.
- Choice: one sentence of 16 words, "This deployment's bootstrap predates cost reads; run starkeep update --platform --bootstrap as the AWS account owner.", for the Cost Explorer read and the switch, in the CLI and in admin-web. The constant `BOOTSTRAP_PREDATES_COST_READ` lives in `packages/admin-installer/src/cost-report.ts`, and `packages/operator/src/cost-explorer.ts` re-exports it, so the surfaces cannot drift apart. The sentence still starts as requirement 19 and CLOUD-RUN-092 ask and names the command.
- Cost to reverse: low; one constant.
- Tags: copy, review

### STA-148 · step 5 · 2026-12-07 16:41

- Question: How does a Cost Explorer or cost report request get its 20-second bound (review 1, problem 5; coordinator's ruling), and what does a timed-out request say?
- Alternatives: the SDK handler's `requestTimeout` alone, which in the installed `@smithy/node-http-handler` versions only logs a warning; `requestTimeout` with `throwOnRequestTimeout: true`, set once per client; an `AbortSignal.timeout` on each `send`, which every call site would have to repeat.
- Choice: `requestTimeout: 20000` with `throwOnRequestTimeout: true`, from one helper, `costRequestConfig` in `packages/admin-installer/src/cost-report.ts`, on every client a cost read builds: Cost Explorer, the report definitions, the billing bucket's S3 calls and the STS account lookup. The timer covers the connection and the wait for the answer's headers. A timed-out request ends with "AWS did not answer in time." (6 words): Cost Explorer's as a `CostExplorerError` of kind `other`, which admin-web shows as "Could not load cost data.", and the report check's and `readCosts`'s as a plain `Error`. The report client keeps the SDK's three attempts, so a hung report check takes at most about a minute; Cost Explorer keeps `maxAttempts: 1`, so a hung paid request frees the lock after 20 seconds.
- Cost to reverse: low; one helper and its callers.
- Tags: cost, review, robustness

### STA-148 · step 4 · 2026-12-07 16:44

- Question: How does admin-web's "Cost report" switch learn whether a change may run, and where does it show a refusal (slice 3)?
- Alternatives: `GET /api/costs/report` answers the raw check (`on`, `allowed`, `bootstrapPredates`) and the browser mirrors the two refusal sentences; the route answers `on` and `refusals: { on, off }`, the sentence each change would meet or null, from one function the install operation also uses; the switch skips the check and lets the install refuse.
- Choice: the route answers the refusals from `costReportRefusal` (`packages/admin-installer/src/cost-report.ts`), so the browser holds no copy of the sentences and the operation and the switch cannot disagree. A refusal shows as one line under the section's heading, the switch returns, and no dialog opens (CLOUD-SETUP-203). An install that ends with `COST_REPORT_DENIED` or `REFUSED` shows its sentence in the same place (CLOUD-SETUP-205). A switch whose state was out of date reloads the section with no dialog. The switch shows no reattach after a page reload, unlike the custom domain section: the run continues on the server, and the next load shows its result.
- Cost to reverse: low; one route and one component.
- Tags: admin-web, copy

### STA-148 · step 5 · 2026-12-07 16:46

- Question: What does `report off` do with a report definition `<prefix>-billing` that exists in AWS but not in the stack's Pulumi state, such as one an earlier deployment with the same prefix left (review 1, problem 6; coordinator's ruling: accept, no code)?
- Alternatives: accept the gap and say so in the scenario; make `report off` detect a definition outside the state and say so instead of running an update that deletes nothing; let the update delete any definition with the deployment's name.
- Choice: accept it with no code. The readers keep reading the report, and `report off` runs an update that changes nothing. A note on CLOUD-SETUP-204, the scenario that covers `report off`, states the limit and names the AWS console as the remedy. The case needs a leftover from another deployment with the same prefix, and deleting a definition the stack does not own would act on a resource another deployment may still use.
- Cost to reverse: low; a check in `starkeep cloud cost report` and in the switch's route if the case shows up in practice.
- Tags: review, scenarios

### STA-148 · step 5 · 2026-12-07 16:47

- Question: Who is the least-authenticated caller of the capabilities that admin-web reaches, in the plan's section "Reachability pass" (review 1, problem 7; coordinator's ruling)?
- Alternatives: "any process of the operator's OS user", as the plan said; any local process of any OS user, as for every admin-web route.
- Choice: any local process of any OS user, because admin-web authenticates no request and its same-origin check identifies no local process; a device that `STARKEEP_ADMIN_DEV_ORIGINS` lists reaches it too. The table and the bullets now say so for Cost Explorer, the report definitions, the switch's report creation and deletion through the install route, and the billing bucket read. The new capabilities still make no caller weaker than every other admin-web route.
- Cost to reverse: low; plan text only.
- Tags: review, reachability

### STA-148 · step 6 · 2026-12-07 16:59

- Question: Which method does the switch's report check use (review 2, problem 2)?
- Alternatives: `GET /api/costs/report`, as slice 3 built it, which admin-web's server lets through from any site's page because the browser keeps the answer from that page; `POST /api/costs/report`, which the server's `Origin` check refuses from another site's page.
- Choice: POST. The route mints the admin-app role's credentials and calls STS, the report definitions and, on an old bootstrap, `HeadBucket`. As a GET, any web page open in the operator's browser could start those calls without reading the answer. Every other route that acts as the admin in AWS (`/api/costs`, `/api/users/list`) is a POST for the same reason. The plan's section "Reachability pass" now says so.
- Cost to reverse: low; one route method, one fetch and their tests.
- Tags: admin-web, review, reachability

### STA-148 · step 6 · 2026-12-07 17:07

- Question: Which scenarios state the switch's refusal on a bootstrap that predates the report read, and its failed check (review 2, problem 3)?
- Alternatives: leave both to the tests, as slice 2 and slice 3 did; add one scenario for each, from the reserved range CLOUD-SETUP-205…209; widen CLOUD-SETUP-203 to every refusal.
- Choice: CLOUD-SETUP-207 for the bootstrap refusal, on both surfaces, and CLOUD-SETUP-208 for the failed check in admin-web, both `# Intent: confirmed`, because each states a behaviour the operator meets and the step 4 decisions of 15:49 and 16:44 already fixed it. CLOUD-SETUP-203 keeps its single cause, the account's refusal, so its Then steps stay true.
- Cost to reverse: low; two scenarios.
- Tags: scenarios, review

### STA-148 · step 6 · 2026-12-07 17:16

- Question: What happens when a cost report change meets another running update of the cloud data server (review 2, problem 1; coordinator's ruling)?
- Alternatives: refuse the change while any cloud data server update runs, with the existing "Another cloud install is running (…). Try again once it ends." in the install route (409) and in `starkeep cloud cost report on|off`; re-read the switch after the update ends on both surfaces and say that the report did not change, which needs a new message and a second AWS read; accept the false success, because the switch shows the true state on the next load.
- Choice: refuse. The install route answers 409 when the request names `costReport` and the `cloud-data-server` run slot is busy, so a change never follows another caller's run; a reattach still follows the switch's own run. The CLI command checks the slot after its account check and before the update note and `runCloudUpdate`, and exits 1 with the same sentence. One helper, `busySlotRefusal` in `packages/operator/src/operation-runs.ts`, serves both surfaces, and `installStream`'s owner refusal now uses the same sentence builder. The Costs section repeats a 409 beside the switch, as it does for a refused creation. The refusal also covers the step 4 decision of 16:44's reload case: a second flip in the same direction during the update now meets the refusal instead of following the update. New scenario: CLOUD-SETUP-209.
- Cost to reverse: low; one check in the route, one in the CLI command, and one scenario.
- Tags: review, concurrency, cli, admin-web

### STA-148 · step 6 · 2026-12-07 17:19

- Question: How does admin-web's cost report dialog learn that the update also deploys this computer's differing code, and what does it say (review 2, problem 4; F34, proceeding on option 1)?
- Alternatives: the sentence "It also deploys this checkout's newer code.", which is false for uncommitted changes and for a cloud without a deploy record; "The update also deploys this computer's code." (7 words), true in every case the dialog shows it; the CLI's full note with the commit line, too long for a dialog. For the test: a new route; a `codeDiffers` field on `POST /api/costs/report`, which the switch already asks before the dialog opens.
- Choice: "The update also deploys this computer's code." under the dialog's first sentence, only when `codeDiffers` is true. The field comes from `updateChangesCloudCode` in `packages/operator/src/deployment-state.ts`, which applies the CLI note's test (`platformNeedsDeploy` over `comparePlatform` and the deploy record read through Manager). A failed read of the cloud's code counts as a difference, because the update deploys this checkout either way, so the sentence stays true. The route now also assumes the Manager role to read the deploy record, as `/api/deployment-settings` already does; the caller stays any local process of any OS user behind the server's `Origin` check, so the reachability table's row for the report check keeps its caller. The custom domain section keeps its dialog until the owner answers F34. Scenario CLOUD-SETUP-210, unclear F34.
- Cost to reverse: low; one field, one sentence and one scenario.
- Tags: review, copy, admin-web

### STA-148 · step 6 · 2026-12-07 17:19

- Question: How long can a hung report check hold admin-web's "Cost report" switch, given that the step 5 decision of 16:41 says "at most about a minute" (review 2, problem 5)?
- Alternatives: keep the wording; correct the bound in a follow-up entry with no code; cut the report check's attempts so the old bound holds.
- Choice: correct the bound, no code. The switch's report check, `POST /api/costs/report`, runs up to three clients in a row (STS, the report definitions, and `HeadBucket` on an old bootstrap), each with the SDK's three attempts of 20 seconds, so a fully hung check holds the switch for two to three minutes before "Could not check the cost report." The check holds no lock, and Cost Explorer's 20-second bound per paid request is unchanged. The decision of 16:41 stays as written; this entry supersedes its "at most about a minute".
- Cost to reverse: low; text only.
- Tags: review, robustness

### STA-148 · step 6 · 2026-12-07 17:45

- Question: Where does the cost report change check that no other cloud data server update runs (review 3, problems 1 and 2)?
- Alternatives: before the admin's sign-in, as review 2's fix did; a second check right before the run; in the same event-loop turn that starts the run.
- Choice: where the run starts. Admin-web's `installStream` takes `refuseRunning`, and the CLI's `runCloud` takes `refuseRunning` and checks after `adminCredentialsOrSignIn`; with the platform lock held elsewhere, it refuses instead of following. An update that starts during the sign-in is then refused, not followed. The CLI keeps its early check, so a busy slot still refuses before the update note. The `codeDiffers` comparison now runs beside the report check and counts as a difference after 20 seconds, so the 17:19 bound holds.
- Cost to reverse: low; one option in two functions and a timer in one route.
- Tags: review, concurrency, cli, admin-web, robustness

### STA-148 · step 6 · 2026-12-07 19:08

- Question: May a `refuseRunning` reattach from the switch follow another caller's update (review 3, problem 3; coordinator's ruling)?
- Alternatives: accept the gap; refuse a `refuseRunning` reattach whose `resumeFrom` names another run, which changes the reattach contract.
- Choice: accept the reattach gap, because the gap needs a narrow sequence: admin-web restarts at the end of the switch's run, and a second update starts within seconds. Only then may the switch's reattach follow the other caller's update. Decided by the coordinator.
- Cost to reverse: low; one route change and a test.
- Tags: review, concurrency, admin-web

### STA-148 · step 4 · 2026-12-07 19:19

- Question: Does CLOUD-SETUP-210 state the dialog's sentence for a cloud whose code cannot be compared within 20 seconds, while F34 stays open (review 4, problem 6; coordinator's ruling)?
- Alternatives: turn CLOUD-SETUP-210 into an outline now, with the rows "differs from the cloud's" and "cannot be compared with the cloud's within 20 seconds", and cite both route tests of the late and failed read; wait for F34's answer.
- Choice: the outline now, because a Merge-safe scenario follows the recommended answer, and the late-read row is part of that answer. The scenario keeps `# Intent: unclear F34`, and F34 stays open (Merge-safe, proceeding on option 1). The quote in `owner-questions.md` follows the outline. Decided by the coordinator.
- Cost to reverse: low; one scenario's rows and test lines.
- Tags: review, scenarios

### STA-148 · step 4 · 2026-12-07 19:20

- Question: What does `starkeep cloud cost report on|off` say when it cannot read the cost report check (review 4, problem 7; coordinator's ruling)?
- Alternatives: "Could not check the cost report: <reason>", the dashboard's words plus AWS's reason or "AWS did not answer in time."; keep the bare reason.
- Choice: "Could not check the cost report: <reason>", exit 1 and no update, because both surfaces then use the same words. CLOUD-SETUP-208 is now an outline with a CLI row, and a CLI test of a failed and a timed-out check failed before the change. The command without an argument changes nothing and keeps the bare reason, because the ruling covers only a change. Decided by the coordinator.
- Cost to reverse: low; one catch in the command, one test and one scenario row.
- Tags: review, cli, copy, scenarios

### STA-148 · step 4 · 2026-12-07 19:21

- Question: Which sentence does `starkeep cloud cost report on|off` print while another terminal's update holds the platform lock and still signs in, before its run starts (review 4, problem 8; coordinator's ruling)?
- Alternatives: accept the lock holder's sentence, "Another operation holds platform (pid …: …). Try again once it ends.", for that window; change the shared refusal of every CLI cloud operation to CLOUD-SETUP-209's sentence.
- Choice: accept the lock holder's sentence, because the outcome is right (exit 1, no update, the cost report keeps its state) and the window lasts only the other terminal's sign-in, seconds. A one-line `# Note:` on CLOUD-SETUP-209 names the sentence; no code changes. Decided by the coordinator.
- Cost to reverse: low; one branch in the shared refusal of `runCloud` and its tests.
- Tags: review, cli, concurrency, scenarios

### STA-148 · step 7 · 2026-12-07 19:28

- Question: Does impl-148e's code change `25157517` (the CLI prints "Could not check the cost report: <reason>") need a further review before the PR?
- Alternatives: no further review; a fifth review.
- Choice: no further review for impl-148e's code change `25157517`, because the change is a small fix whose tests failed before and pass after. Decided by the coordinator.
- Cost to reverse: low; a fifth review can still run on the PR.
- Tags: review, cli

### STA-148 · step 8 · 2026-12-09

- Question: Does the rebase onto d912c40c (core #279) need a second extended tier-3 run, when the standard run skips the cost report cycle (CLOUD-SETUP-202, 204 and 206)?
- Alternatives: rerun tier 3 extended, cold, on the rebased commit; accept the extended run on 30e7e975 (146/0/0, before the rebase) together with the standard run on da07bc61 (164/0/1, after it).
- Choice: accept both runs. #279 changed only test tooling (`e2e-aws/src/app-cloud-run.ts`, `e2e-aws/src/run-state.ts`, the Playwright configs, the example app's cloud setup and `scripts/scenario-marks.mjs`), and no product code. The rebase of this branch's 80 commits met no conflict outside `scenarios/run-log.md`. The standard run on da07bc61 exercises the changed harness and the run lock. The cost report cycle's code and steps are this branch's own and did not change in the rebase. The coordinator decided.
- Cost to reverse: one extended tier-3 run on sktest, about 75 minutes.
- Tags: e2e, release
