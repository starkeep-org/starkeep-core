# Behaviour scenarios

Standard version: 3

The files in this folder specify Starkeep's intended behaviour as Gherkin scenarios, written from the user's point of view. Code and tests implement the scenarios. Other Starkeep repositories that keep a `scenarios/` folder link here instead of restating the rules.

This README has two parts. The project part lists this project's files, actors, tags, test tiers, review kinds, project lines and tooling. Section "The standard" holds the common rules of the `write-scenarios` standard. Edit only the project part. A new version of the standard replaces section "The standard" whole and changes the version line above.

## Files

| File                                                     | ID prefixes   | Covers                                                                                                                                      |
| -------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| [cloud-setup.md](cloud-setup.md)                         | `CLOUD-SETUP` | Bootstrapping a deployment in AWS, the cloud setup wizard, the first cloud operator account, custom domains, and teardown                   |
| [app-lifecycle.md](app-lifecycle.md)                     | `APP-LIFE`    | Finding, installing, starting, stopping, upgrading, and uninstalling apps, locally and in the cloud                                         |
| [users-and-access.md](users-and-access.md)               | `ACCESS`      | Roles, invitations, sign-in on every surface, device pairing, user-sharing, delegated access, and OAuth clients                             |
| [local-data-server.md](local-data-server.md)             | `LDS`         | The local data server on a computer: starting, stopping, watched folders, and running several instances                                     |
| [common-data.md](common-data.md)                         | `SHARED`      | Common records, types, labels, deletion and trash, and public links                                                                         |
| [residency-and-stand-ins.md](residency-and-stand-ins.md) | `RESIDENCY`   | Which file bytes each device keeps, stand-ins, and freeing up space                                                                         |
| [app-data.md](app-data.md)                               | `APP-DATA`    | App tables, rows, queries and joins, snapshots, scheduled jobs, and the credential vault                                                    |
| [sync.md](sync.md)                                       | `SYNC`        | Keeping records and rows the same across a member's devices and the cloud                                                                   |
| [uploads-and-file-bytes.md](uploads-and-file-bytes.md)   | `BYTES`       | Moving file bytes between devices and the cloud: upload order, large files, and files awaiting upload                                       |
| [cloud-runtime.md](cloud-runtime.md)                     | `CLOUD-RUN`   | What a cloud operator sees of the running cloud: app hosting, load, errors, and cost                                                        |
| [public-sites.md](public-sites.md)                       | `SITES`       | Public websites that cloud apps publish for anyone to read without signing in                                                               |
| [drive.md](drive.md)                                     | `DRIVE`       | The Drive app                                                                                                                               |
| [app-development.md](app-development.md)                 | `APP-DEV`     | Building a Starkeep app: the app client, the SDK, the test kit, and the example app                                                         |
| [command-line.md](command-line.md)                       | `CLI`         | Getting the `starkeep` command, setting up a computer with it, and the conventions every command shares                                     |
| [backups.md](backups.md)                                 | `BACKUP`      | Backups of the cloud database: the schedule, backups on demand, the backup list, warnings, alerts, and restoring                            |
| [data-upgrades.md](data-upgrades.md)                     | `MIGRATE`     | Upgrades of each store's data on a computer, a phone and in the cloud, version refusals, and the common data move                           |
| [test-tools.md](test-tools.md)                           | `TOOLS`       | The repository's own test tools: the marks tool's exit status, its check of test lines, and the run of known failures without their markers |

IDs carry three digits, such as `SYNC-014`.

## Actors

| Actor           | Observes                                                                                |
| --------------- | --------------------------------------------------------------------------------------- |
| member, visitor | What appears on screen, in a browser, on a phone, or later in their files               |
| cloud operator  | Admin-web's cloud sections, command output, the AWS console, and the running deployment |
| local operator  | Admin-web's local sections, command output, and the computer's files                    |
| app developer   | What the app receives from the platform or shows its own user                           |
| contributor     | The test tools' output and exit status, and the repository's files                      |

Scenarios name actors by role only. The roles describe what a person does in one scenario. One person often holds several roles, sometimes at the same moment, such as a person who installs an app on a computer and in the cloud from one dialog.

- **member:** a person who uses Starkeep apps on a computer, on a phone, or in the cloud. A member needs an account only for cloud apps and sync.
- **cloud operator:** a person who manages the deployment's users, cloud apps, and cloud infrastructure, and who runs scripts that affect the cloud. Bootstrap, the cloud setup wizard, cloud installs, custom domains, costs, and cloud teardown belong to the cloud operator.
- **local operator:** a person with access to a computer's Starkeep install. The local operator runs admin-web's local sections, manages that computer's data server, apps, watched folders, and storage, joins the computer to a cloud, and runs scripts with local effect.
- **app developer:** a person who builds an app on Starkeep. The app developer is the only actor for contract scenarios, which state what an app receives from the platform.
- **visitor:** a person outside the deployment, such as someone who opens a member's public link.
- **contributor:** a person or an agent who changes this repository's code and runs its test tools. Only scenarios about the test tools take the contributor as their actor.

Rules for Starkeep's actors:

- Only app developer scenarios state what an app receives. A scenario whose actor is a member or an operator never ends in "the app receives a forbidden answer". The scenario states what the member sees instead, such as an empty library or the app's error message.
- A phone has no local operator. Every action on a phone happens inside an app, so phone scenarios belong to the member.
- Name the actor by where the action takes effect, not by the tool. Admin-web serves both operators: its cloud sections need a sign-in with cloud operator rights, and its local sections need no sign-in. A scenario whose action takes effect both on a computer and in the cloud splits into one scenario per operator.
- User accounts exist only in the cloud. When an outcome depends on an account's rights or on the AWS account's credentials, a `Given` states them, such as "the local operator holds an account that can use apps but has no cloud operator rights" or "the cloud operator holds the AWS account's credentials".
- The roles' names deliberately differ from the implementation's names. The cloud operator corresponds to the `starkeep-admins` group and the Admin app IAM role, and a member's account corresponds to the `starkeep-users` group. Scenarios never name those groups or roles. "Admin" in a scenario names only the Admin app or quoted copy, never an actor.

## Tags

| Tag       | Meaning                                        |
| --------- | ---------------------------------------------- |
| `@local`  | The behaviour applies on a member's computer.  |
| `@cloud`  | The behaviour applies in the cloud deployment. |
| `@mobile` | The behaviour applies on a phone.              |

## Test tiers

| Tier                    | Command                                                                          |
| ----------------------- | -------------------------------------------------------------------------------- |
| `unit`                  | `pnpm test`                                                                      |
| `integration`           | `pnpm test:integration`                                                          |
| `e2e`                   | `pnpm test:e2e`, the tier-2 end-to-end suites                                    |
| `example-app-unit`      | `pnpm --dir example-app test`, the example app's unit suites                     |
| `example-app-e2e`       | `pnpm --dir example-app test:e2e`, the example app's end-to-end suite            |
| `example-app-e2e-cloud` | `pnpm --dir example-app test:e2e:cloud`, the same suite against a deployed cloud |
| `aws`                   | `pnpm test:aws`, the tier-3 journey on a real AWS account                        |
| `aws-custom-domain`     | `pnpm test:aws:custom-domain`, the live custom-domain suite                      |
| `browser`               | `pnpm turbo run test:browser`, the suites that run in real browsers              |

## Review kinds

| Kind    | Meaning                                                                           |
| ------- | --------------------------------------------------------------------------------- |
| `owner` | The developer-operator confirmed that the scenario states the intended behaviour. |

The developer-operator is the person who directs the agents that write scenarios and code, and who owns Starkeep's intended behaviour.

## Project lines

| Line | Meaning |
| ---- | ------- |

Starkeep adds no project lines.

## Defects

STA issues in the project's issue tracker, with IDs such as `STA-143`.

## Tooling

- Check: `pnpm check:scenarios` runs `scripts/check-scenarios.mjs`, a copy of the `write-scenarios` checker, with `--questions --feature-questions pipeline`, so a branch may cite an open question that still lives in `pipeline/<feature>/owner-questions.md`. `pnpm check:scenarios:strict` drops `--feature-questions`; CI runs it on main, and the merge gate runs it before a PR is marked ready. The copy's second line names the amkoller/skills commit that the copy came from. A change to the standard replaces the copy.
- Marks: `pnpm scenario-marks <tier>` runs the tier with JSON reports and rewrites the result lines. `--filter <package>` runs one package's tests, `--workers <n>` limits Vitest's workers (default `VITEST_MAX_WORKERS`), and arguments after `--` go to the test runner, such as `-t "<pattern>"` or test files. The tool keeps every cited test's latest state in `test-states.json` and logs each run in `run-log.md`, with the command that ran; a cloud tier's row starts with the stack prefix, the region and the teardown mode. A failing mark names the failing tests by their position among the scenario's `# Test:` lines.
- `pnpm scenario-marks <tier> --reports <file>... --command "<command>"` reads saved reports instead, and logs the command that wrote them. The tool's own reports need no `--command`, because the tool records the commit and the command when its run starts. The tool refuses a `HEAD` newer than the reports unless `--commit <sha>` names the commit that ran.
- A rebase gives a branch's commits new IDs, so a mark or a stored test state that the branch wrote before its rebase names a commit the branch no longer holds. A run rewrites such a mark to the run's date, tier and commit, even when the state did not change, but only when three conditions hold: the mark differs from the branch's merge base with `main`, its commit is not an ancestor of the run's commit, and the run reported every test the scenario cites. A stored test state follows the same rule for the test the run reported. Marks inherited from `main` keep their commit, even one that a rebase merge copied, and so do marks that need another tier's tests. The tool takes the merge base with the local `main` and with every remote's `main`, and uses the newest, the one that descends from all others. A remote's `main` that shares no history with the branch, or that names no commit, adds no merge base. When no merge base resolves, as in a shallow clone, or when two merge bases diverge, the run rewrites no mark.
- A cited test that carries the expected-failure marker (`it.fails` in Vitest, `test.fail()` in Playwright) and fails gets the mark `failing since <date> (<tier>, <commit>): fails as expected, <defect ID>`. The defect comes from the scenario's first `# Defect:` line; without one, the mark says that the scenario names no defect. Vitest reports such a test as passed with no flag, so the tool adds `scripts/vitest-marker-reporter.mjs` to its runs, which writes the marker into the report. For the report of a hand run, the tool reads the marker from the test file's source, at the reported location or else from a `.fails(` call that takes the test's title as a string literal. It cannot see a marker in another file that defines the test, such as `e2e-aws/src/journey.ts`, so run such a tier through the tool. An expected failure that passes fails the run, and its scenario gets a plain failing mark, so a fixed defect shows. A failure that no marker expects outranks an expected failure in the scenario's mark.
- The marks tool lists every `# Test:` line whose file ran but whose test reported no result. Such a line names a renamed or removed test; correct it in the same change. The lines that the branch added or changed since its merge base with `main` come first, under their own heading, and fail the run with status 1. Each gets the runner's name for a test in the same file whose name differs only in the separator between group names, such as `›` for `>`. Lines inherited from `main` follow under a second heading and leave the status alone. The tool finds the merge base as it does for rebased marks; when none resolves, it says so and counts every line as inherited. Under a test-name pattern, such as `-t` or `--grep`, a line of the branch counts only when the pattern matches its names joined with spaces.
- The tool's exit status and its last line give the run's verdict. Status 0 follows a conclusive run with only expected results. Status 1 follows a conclusive run with a failing test, a marked test that passed, a runner exit of 1 with no failing test, a test file that failed to load or failed after its tests ran, or a test line of the branch without a result. Status 2 means the tool stopped before any test ran, because it refused its arguments or the browser tier's build failed. Status 3 follows an inconclusive run. Status 130 or 143 means SIGINT or SIGTERM stopped the tool. `--dry-run` keeps the status, and `--inconclusive` exits 0.
- A run is inconclusive when the run or one of its parts writes no report or a report the tool cannot read, when its command exits above 1, when a signal stops a test worker or a part, or when a Vitest run stops before its end. pnpm turns a runner's death by a signal into exit 1, so `scripts/vitest-marker-reporter.mjs` writes a status file beside each Vitest report, with the run's end and every signal that stopped a worker. Playwright marks an interrupted test, and names the signal when a worker dies. A Vitest run that `--bail` ends after a failing test is conclusive. The tool logs an inconclusive run with its cause and changes no mark, not even for the parts that reported.
- Ctrl-C or SIGTERM stops the tool's runner. The tool passes the signal to every process it started, kills the ones left after 10 seconds, logs the run as stopped, and changes no mark.
- A cited test file that fails before any of its tests runs, such as a file that imports a missing module, gets one line with its error. The tool lists none of the file's test lines as lines without a result, and its scenarios keep their marks.
- `pnpm scenario-marks <tier> --markers-off [--filter <package>] [-- <test files>]` runs the tier with the expected-failure markers turned off and compares each known failure with the `# Fails with:` lines of the scenarios that cite it. A known failure is a test that carries a marker, or a cited test whose stored state is an expected failure. Each known failure gets one outcome per citing scenario: `same`, `different` with both failures, `timed out`, `failing in setup` with the setup step's failure, `passing`, or `not recorded` with a ready `# Fails with:` line. A timeout or a setup failure never reads as `same`. A failing test without a marker reads as an unexpected failure. The run exits 0 only when every known failure reads `same` and no other test fails.
- The run without markers matches a recorded failure after it removes ANSI codes and stack frames and collapses white space. Each `…` in the recorded failure, and a trailing `...`, stands for any text, and the recorded parts must occur in order anywhere in the actual failure.
- For Vitest, the run without markers adds `scripts/vitest-markers-off-reporter.mjs`, which appends `scripts/vitest-markers-off-setup.mjs` to every project's setup files, so no file changes. Playwright keeps `test.fail()` on, because its report keeps the real error and the attempt's status. The run writes its reports as `<tier>-markers-off.json`, writes no run record, no mark, no test state and no scenario file, and logs one row `no: markers off, no mark changed`. It refuses a cloud tier, saved reports, `--inconclusive` and a test-name pattern such as `-t` or `--grep`, before any test runs.
- After a run that a person judges inconclusive, discard the tool's changes and log the run with `pnpm scenario-marks <tier> --inconclusive "<reason>"`. The row names the commit and the command of the tool's last run of the tier; after a run by hand, add `--command` and `--commit`.
- The tool passes Playwright no `--reporter` option, because the option replaces the config's reporters, such as the example app's cloud finish step. The tool names the report file in `PLAYWRIGHT_JSON_OUTPUT_FILE` instead, and every Playwright config adds the `json` reporter while that variable is set. A run whose config lacks the reporter writes no report, and the run is inconclusive.
- The `browser` tier runs each Vitest and Playwright part of every `test:browser` script, and its row names `STARKEEP_BROWSERS` whenever the variable is set. After `--`, `-t "<pattern>"` reaches Playwright parts as `--grep`. Other options reach a part only when the tool lists them for the part's runner, such as `--project`, and the tool refuses the rest. The browser suites rerun unit tests under the same names, and `test-states.json` keeps one state per test, so the `browser` and `unit` tiers overwrite each other's state for those tests. STA-330 tracks keeping browser-only failures.
- Merges: `.gitattributes` merges `run-log.md` by union and sends `test-states.json` and the area files through the marks tool's merge driver. The driver resolves conflicts in test states and `# Result:` lines, keeping the failing state whenever the two sides' states differ, and leaves every other conflict to a person. A merge can therefore leave a failing mark while every cited test passes in the merged `test-states.json`, until the next run of the tier rewrites the mark. `pnpm scenario-marks install-merge-driver` registers the driver once per clone.

## Development rule

A behaviour change starts here.

1. Write or update the scenarios that own the behaviour before writing code.
2. The author, typically an AI agent, judges each scenario's intent by section "Intent rubric". The developer-operator decides every unclear scenario before any code gets written, so no `# Intent: unclear` line remains on the scenarios the change implements.
3. The implementing pull request adds tests for every added or changed scenario, cites them on `# Test:` lines, and runs the marks tool for each tier the tests belong to. A scenario whose tests leave a `Then` clause, an environment or a step unasserted carries a `# Coverage: partial.` line.

## Links and notes

- Scenarios in app repositories may link to core scenarios by ID. Core scenarios may mention Photos, Drive, and the example app.
- Metadata lines cite only paths inside the repositories. Private notes outside the repositories appear as "developer-operator design notes".

## The standard

### Problems the standard solves

1. Intended behaviour otherwise lives only in code, tests and design notes, and nobody sees where those sources disagree.
2. Readers cannot tell which behaviours are settled, which wait for a decision, and which are accepted for now but meant to change.
3. Readers cannot tell which tests decide a scenario and what those tests showed on their latest run.
4. Agents and people write the same facts in different syntaxes, so tools and reviewers miss them.

### Scenario shape

Area files hold the scenarios in fenced `gherkin` blocks under `##` or `###` headings. A block may hold one scenario or a whole section.

```gherkin
@cloud @mobile
Scenario: [SYNC-14] An album renamed offline shows the new name on the laptop after the phone reconnects
  # Intent: confirmed
  # Reviewed: owner, 2026-11-20
  # Suboptimal: The laptop waits a full sync cycle; a push would show the change at once.
  # Test: packages/sync/__tests__/offline.test.ts › "a rename made offline reaches the other device"
  # Result: passing since 2026-11-18 (unit, a1b2c3d)
  # Defect: D12. Cover photos stay on the old album name until the next restart.
  # Coverage: partial. No end-to-end test drives the phone-to-laptop path.
  # Note: Free-form context.
  Given a member has Photos open on a laptop and on a phone
  And the phone has no network connection
  When the member renames an album on the phone
  And the phone reconnects
  Then the laptop shows the new album name within one sync cycle
```

### IDs

- Every scenario title starts with its ID in brackets: `Scenario: [<PREFIX>-<n>] <title>`. A prefix consists of upper-case letters, digits and hyphens, and starts with a letter.
- Each area file owns the prefixes that the project part's files table lists for the file.
- IDs never change once committed. A removed scenario's ID is never reused.

### Tags

Tags mark categories without values, such as environments. The project part's tags table defines every tag. The standard reserves no tag. Metadata with a value goes on a metadata line, never into a tag.

### Metadata lines

Metadata lines are comment lines between the `Scenario:` line and the first step. They appear in the order of this table. Each line is optional unless the table marks it required. Lines marked repeatable may appear several times.

| Line                                                                                    | Meaning                                                                                                                                                                               |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `# Intent: confirmed` or `# Intent: unclear <question IDs>`                             | Required. Whether the intended behaviour is settled. An unclear line names one or more open questions, separated by commas.                                                           |
| `# Reviewed: <kind>, <date>`                                                            | Repeatable. A review the scenario passed. The project part's review kinds table lists the kinds. Only with `confirmed`.                                                               |
| `# Suboptimal: <what to revisit>`                                                       | Behaviour accepted for now and meant to change. Only with `confirmed`.                                                                                                                |
| `# Review: <what to review>`                                                            | Repeatable, one item per line. Someone wants to look at the behaviour, code or tests again, with no recorded defect and no doubt about intent, such as a suspicion from code reading. |
| `# Out of scope: <date>. <reason>`                                                      | The owner left the behaviour out of scope. The tests stay. Gates ignore the scenario.                                                                                                 |
| `# Test: <repository path> › "<full test name>"`                                        | Repeatable. A test that decides the scenario. Several tests decide the scenario together.                                                                                             |
| `# Result: <mark>`                                                                      | Required once the scenario has a test line. Also states `no test yet`.                                                                                                                |
| `# Fails with: <test>: <failure>`                                                       | Repeatable. The failure that the unmarked run of known failures recorded.                                                                                                             |
| `# Defect: <defect ID>` or `# Defect: <defect ID>. <what the actor gets today instead>` | Repeatable. A defect that a test or a recorded run showed keeps the product from the scenario's outcome, in all rows or in the rows the text names.                                   |
| `# Coverage: partial. <what no test asserts>`                                           | The tests leave some `Then` clause, environment or step unasserted. An absent coverage line means the tests assert every `Then` clause.                                               |
| `# Note: <context>`                                                                     | Repeatable. Anything else.                                                                                                                                                            |
| Project lines                                                                           | Lines the project part defines. Project lines come last.                                                                                                                              |

Rules for metadata lines:

- A date has the form `YYYY-MM-DD`.
- A test line cites a path from the repository root and the full test name, including the names of enclosing groups, joined as the test runner reports them: with `›`, as Jest does, or with `>`, as Vitest does.
- A cited test has a fixed name. No listing or marks tool can match a test line to a name that the runner fills in from parameters, as in a table-driven test. A table of cases runs inside one test that loops over the cases. A shared suite that runs once per subject, such as once per storage backend, takes a literal title from each caller.
- An edit to a scenario's title or steps removes the scenario's `# Reviewed:` lines, because each review covered the old wording. An edit to metadata lines keeps them.
- An unclear question ID resolves in `questions.md`. While a change is still unmerged, an ID may resolve in a question list outside the repository, such as a feature pipeline's owner review. A merged scenario cites only questions in `questions.md`.
- A `# Defect:` line names one defect. A defect enters `defects.md` or the ticket tracker only after an observed failure, from a test or a recorded run, and every scenario the defect affects then names the defect. A suspicion from code reading goes on a `# Review:` line until a test or a run shows the failure. A `fails as expected, <defect ID>` mark needs a `# Defect:` line that names the same defect.
- When a fix removes a defect from `defects.md`, the same change removes the defect's `# Defect:` lines.
- Metadata lines never appear above the `Scenario:` line or between steps.

### Result marks

| Mark                                                                      | Meaning                                                                             |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `passing since <date> (<tier>, <commit>)`                                 | Every cited test passed in its latest conclusive run.                               |
| `failing since <date> (<tier>, <commit>): fails as expected, <defect ID>` | A cited test fails because of a known defect, and runs as an expected failure.      |
| `failing since <date> (<tier>, <commit>): <reason>`                       | A cited test fails, and no known defect explains the failure.                       |
| `not run yet`                                                             | The scenario has tests, and no conclusive run covered them since they last changed. |
| `no test yet`                                                             | No test decides the scenario yet. The scenario has no test lines.                   |

The date and commit name the run that first showed the current state. The tier names the tier of that run, from the project part's test tiers table. A defect ID is `D<n>` from `defects.md`, or a ticket ID when the project part names a tracker.

Rules for marks:

- A run writes a new mark only when the scenario's state changes. A run that shows the same state leaves the mark, with its date and commit, as it stands.
- An inconclusive run changes no mark. A run is inconclusive when a test times out under load, the environment fails, or the run stops early.
- An edit that changes a test line, or changes what a cited test asserts, resets the mark to `not run yet`.
- A test that fails because of a known defect runs as an expected failure, and a comment in the test names the defect. A separate run with the expected-failure markers turned off writes each actual failure on a `# Fails with:` line, so readers see whether the failure still matches the defect.
- The project's marks tool writes the marks after every run, when the project part names a tool. Without a tool, whoever runs the tests writes the marks by these rules. Authors write `not run yet` and `no test yet` by hand.
- Every run, conclusive or not, gets an entry at the end of `run-log.md`, when the project records marks. Nobody edits, reorders or deletes an earlier entry, because git merges the file with the `union` driver.

### Scenario outlines

A `Scenario Outline` carries one ID, one intent line and one result mark for all its rows. A failing mark names the failing rows in its reason.

### Removed scenarios

A scenario whose behaviour no longer applies, or has no outcome for any actor, gets deleted. The commit that deletes the scenario names its ID. Tests the scenario cited stay as further tests, or go with the behaviour they tested. Git history keeps the removed scenario.

### Point of view

- The project part lists the actors and what each actor observes.
- Every scenario has one actor. The title and every step speak from the actor's side.
- The title states the actor's outcome and never makes a system part its subject. Write "A member cannot see another member's photos", not "The server refuses reads under another member's segment".
- `Given` steps describe the situation as the actor knows it. `When` steps describe what the actor does, never what the system does by itself.
- A `Given` step that introduces a fault, such as damaged data or a wrong change, names the fault's concrete cause, such as an old app version or an interrupted upload. A fault without a cause allows any outcome, so no test can decide the scenario. A scenario whose fault has no nameable cause gets dropped.
- Every `Then` step states an outcome the actor observes. When a behaviour seems to have only an internal outcome, the scenario follows the behaviour to the later point where the actor notices it.
- `Given` and `When` steps name an internal concept only when no description in the actor's terms can express the situation, and then in plain words.
- Another system counts as an actor only in contract scenarios, such as an app developer's view of a platform's interface.
- A behaviour that matters to two actors gets one scenario per actor.
- Scenarios name actors by role and never name a real person.

### Intended behaviour

Scenarios are normative. Every scenario states what the product should do, never what the code does. Intent and implementation are separate concerns: the intent line records whether the intended behaviour is settled, and the result line records whether the code delivers it.

- When code, tests and design notes agree, the scenario states that behaviour.
- When the code contradicts clear intent, the scenario states the intended behaviour. The gap becomes a failing test and a defect.
- When the correct behaviour is in doubt, the scenario states the author's best judgment, with `# Intent: unclear` and a question. A scenario never states behaviour its author believes wrong.
- No scenario describes a feature that nobody has started.

### Intent rubric

The author judges intent by the user's interest: what makes sense for the user. Code, comments, tests and design notes inform the judgment, but none of them settles intent alone. A test that pins an odd outcome does not make the outcome correct. A missing design document does not make an obvious outcome doubtful.

A scenario earns `# Intent: confirmed` when the author is confident that the scenario states intended correct behaviour, or when the owner decided the behaviour. Otherwise the scenario is unclear, and the author raises a question for the owner.

An implementation gap, a bug, a missing test or a failing test never makes a scenario unclear. A scenario whose intent is settled stays confirmed however far the code falls short. A question about intent asks which behaviour the user should get. The question's options are alternative behaviours, and its recommendation rests on the user's interest, never on what the code does today or on what a change would cost.

### Granularity and ownership

- One scenario covers one distinct outcome for the actor. Error paths an actor can reach get their own scenarios.
- A `Scenario Outline` groups input variations that share one outcome.
- When the outcome or its tests differ by environment, the behaviour splits into one scenario per environment.
- Each behaviour lives in exactly one area file. Other files link to the owning scenario by ID instead of restating the scenario.

### Files in the scenario folder

| File           | Content                                                                                                                                                                                                                                |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `README.md`    | This README: the project part and the standard                                                                                                                                                                                         |
| `<area>.md`    | The scenarios of one area                                                                                                                                                                                                              |
| `questions.md` | Open questions with their scenario IDs and the recommended answer, then answered questions with the answer and its date. The owner review document, outside the repository, holds each question's context, options and full scenarios. |
| `defects.md`   | Current defects with their scenarios, unless the project part names a ticket tracker. The scenarios name their defects on `# Defect:` lines.                                                                                           |
| `run-log.md`   | Every test run, conclusive or not, when the project records marks                                                                                                                                                                      |

Each question in `questions.md` has a heading `### <ID>. <question>` under `## Open` or `## Answered`. Each defect in `defects.md` has a heading `### <ID>. <title>`, a `Scenarios:` line, and an `Observed:` line that names the failing test or the recorded run that showed the failure. With `--defects`, the checker reports a defect entry without an `Observed:` line, and a reviewer checks that the line names a real failing test or recorded run.

### Checker

The `write-scenarios` skill's checker validates every area file in the folder:

- the README's version line and its tables
- ID form, uniqueness across the folder, and each prefix's owning file
- the required lines, the line order, and the syntax of every line and mark
- tags, tiers, review kinds and project lines against the project part
- that every cited test file exists, and that a JavaScript or TypeScript test file holds every part of the cited test name

- that every `fails as expected` mark names a defect that a `# Defect:` line of the scenario names

With `--questions`, the checker also requires every unclear scenario to cite an open question in `questions.md`. With `--defects`, the checker also requires every `# Defect:` line to name a defect in `defects.md`, and every defect entry to hold an `Observed:` line. With `--fixed-names`, the checker also reports a cited name that matches only a title that parameters fill in.
