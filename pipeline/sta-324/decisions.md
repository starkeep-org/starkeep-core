# STA-324: decisions

### STA-324 · step 1 · 2026-12-08

- Question: Do STA-324 and STA-321 land in one PR or two?
- Alternatives: one PR; two PRs.
- Choice: one PR, because both change the e2e-aws harness and STA-321 blocks every tier-3 run on a stack an earlier run left with lost files. The coordinator decided.
- Cost to reverse: low, split the PR.
- Tags: process, e2e

### STA-324 · step 3 · 2026-12-08

- Question: Where does each prefix's run state live?
- Alternatives: `~/.local/state/starkeep-e2e/<prefix>/` with the override `STARKEEP_E2E_STATE_DIR`; a fixed folder under `~/projects/starkeep/`; the worktree, with the holder named in the lock note.
- Choice: `~/.local/state/starkeep-e2e/<prefix>/` with the override, because the path holds for every operator and checkout layout, and every worktree reads the same state for a prefix, as the prefix names one stack.
- Cost to reverse: low, one default in `e2e-aws/src/run-state.ts` and the documents that name it.
- Tags: e2e, environment

### STA-324 · step 3 · 2026-12-08

- Question: How does existing run state reach the new folder?
- Alternatives: a documented copy command, printed by a run that finds only the old folder; an automatic copy of `config.json` and `admin.json` from the running checkout's `e2e-aws/.run/<prefix>/` when the new folder lacks them; move the whole folder.
- Choice: a documented copy of `config.json` and `admin.json`, which the run prints when the new folder lacks a config and the running checkout's old folder holds one, because the project builds no migrations in development (`CLAUDE.md`), the copy runs once per prefix, and the operator should choose which worktree's state is current when several hold one. The old folder stays untouched for runs that still read it.
- Cost to reverse: low, one notice in `e2e-aws/src/run-state.ts`.
- Tags: e2e, migration

### STA-324 · step 3 · 2026-12-08

- Question: How long may each CLI call run, and how does the harness stop a call?
- Alternatives: a limit per call below the step's 30 minutes, with SIGTERM to the process group and SIGKILL after 10 seconds; one limit for every call; SIGINT first, for Pulumi's graceful cancel.
- Choice: per-call limits (cloud data server install and teardown scripts 25 minutes, app install, uninstall and address change 20, Drive install 15, data deletion and the update-bootstrap preview 10; the custom-domain suite's calls 50 of its 60), SIGTERM then SIGKILL, because a hang in a fast call then fails well before the step does, and a graceful cancel can hang as the call did. A killed Pulumi update may leave a pending operation on the disposable test stack; a hung call left running costs the same and also outlives the run.
- Cost to reverse: low, one table in `e2e-aws/src/installers.ts`.
- Tags: e2e, thresholds

### STA-324 · step 3 · 2026-12-08

- Question: Do the CLI children keep the terminal's stdin?
- Alternatives: stdin closed (`ignore`); stdin inherited, as today.
- Choice: closed, because every call runs with `--non-interactive` or `--yes`, a detached child in its own session must not read the terminal, and a call that prompts by mistake then fails at once instead of hanging until its limit.
- Cost to reverse: low, one option in `e2e-aws/src/cli-process.ts`.
- Tags: e2e

### STA-324 · step 3 · 2026-12-08

- Question: How do the row-ahead steps assert only their own files (STA-321)?
- Alternatives: the change in the owed-file count from the step's start; a list of owed files from `POST /sync/verify`; only the per-file S3 and watermark checks.
- Choice: the change from the step's start, because the check stays the desktop's own view and needs no change outside the harness. The middle check of the first step becomes "at least 2 more than at the start" rather than "exactly 2 more", because a file the desktop downloads during the step would make an exact check fail for a reason unrelated to the step; the check is still stricter than today's "more than 0". A capped count fails the step.
- Cost to reverse: low, two steps in `e2e-aws/src/journey.ts`.
- Tags: e2e, sync

### STA-324 · step 5 · 2026-12-08

- Question: When does a row-ahead step read the owed-file count it judges its own files against?
- Alternatives: before the step writes its records, as the plan says; after the step's rows reach the cloud, with sync paused, just before the step's bytes return to the desktop.
- Choice: with sync paused, just before the step's bytes return, because a node counts only files it holds, so the count still leaves the step's own files out. Between the step's start and that moment, sync rounds run, so a file an earlier step still owed could drain and push the change below 2 at the first step's middle check, or below 0 at either step's end. Inside the paused window, no upload or download moves the count before the step restores its files. A cloud that never drains the step's files still fails both steps. Reviewer A decided.
- Cost to reverse: low, two lines in each step of `e2e-aws/src/journey.ts`.
- Tags: e2e, sync

### STA-324 · step 6 · 2026-12-08

- Question: How long may a teardown run, and how long may the hook or step that runs it take (review 1, problem 1)?
- Alternatives: `TEARDOWN_TIMEOUT_MS` 75 minutes, the journey's teardown `afterAll` 90 minutes, and the custom-domain teardown step the install's 50 plus 90; keep 25 minutes under vitest's 30-minute hook default; no limit on teardowns.
- Choice: 75 and 90 minutes, because a healthy teardown waits up to 28 minutes for one CloudFront distribution alone and then deletes a DSQL cluster and a CloudFormation stack, and a teardown stopped midway leaves a half-deleted stack. This reverses the teardown part of the step-3 decision "How long may each CLI call run". Before the branch, `spawnSync` blocked the event loop, so no limit could stop a teardown. Now no vitest limit stops a teardown before its own 75 minutes: the journey's hook allows 90, the custom-domain step allows 140, and `finishAppCloudRun` runs outside vitest. The coordinator decided.
- Cost to reverse: low, two constants in `e2e-aws/src/installers.ts`.
- Tags: e2e, thresholds

### STA-324 · step 6 · 2026-12-08

- Question: Does the custom-domain suite's `runStarkeep` run through `runCliProcess` in this PR (review 1, problem 6)?
- Alternatives: run it through `runCliProcess` with a 10-minute limit; state the narrower scope in the PR.
- Choice: through `runCliProcess`, because STA-324 covers every CLI call of the harness. The commands read the domain's status or refuse a change before they deploy, so 10 minutes leaves wide headroom. A refusal still returns its exit code and output to the step; only a call past its limit fails the step. The coordinator decided.
- Cost to reverse: low, one function in `e2e-aws-custom-domain/src/custom-domain.test.ts`.
- Tags: e2e

### STA-324 · step 6 · 2026-12-08

- Question: How does the harness keep two worktrees from running one prefix at once, now that both read one `data.db` (review 1, problem 7)?
- Alternatives: a lock file `run.lock` in the run-state folder with the pid and the checkout, refused while its process lives and taken over with a note once it ends; rely on the prefix locks in `skill-profiles/test-changes.md` alone.
- Choice: the lock file, because a second run's reset of the local node state would delete the first run's live database and fail it in confusing ways. The journey takes the lock before that reset and releases it at its end. The lock is advisory: two runs that start in the same instant can both win. The coordinator decided.
- Cost to reverse: low, two functions in `e2e-aws/src/run-state.ts` and two calls in `e2e-aws/src/journey.ts`.
- Tags: e2e, environment

### STA-324 · step 6 · 2026-12-08

- Question: Do Pulumi's plugins leave the call's process group, and if so how does the harness stop them (review 1, problem 8)?
- Alternatives: before the SIGKILL, find the descendants of the call's group that lead groups of their own, by parent links, and kill them too; match plugin processes by the stack's `PULUMI_HOME` or work folder; document the gap and file a ticket.
- Choice: kill by ancestry. A local probe on 2026-12-08 with `~/.starkeep/pulumi/bin/pulumi` `pulumi up` on a file backend and the `tls` provider showed `pulumi-language-yaml` and `pulumi-resource-tls` each leading their own group, with `pulumi` as parent. A SIGTERM to the call's group stopped both plugins within 5 seconds; a SIGKILL to `pulumi` left both running. Ancestry needs no knowledge of Pulumi's paths and also catches any other tool that starts its own groups. A plugin that `pulumi` already orphaned before the SIGKILL stays out of reach. The coordinator decided the approach; the probe chose among the options.
- Cost to reverse: low, one function in `e2e-aws/src/cli-process.ts`.
- Tags: e2e, pulumi

### STA-324 · step 6 · 2026-12-08

- Question: Should the run lock stay advisory, so that two runs that start in the same instant can both win (review 2, problem 1)?
- Alternatives: create the lock atomically, by a hard link from a private draft, and remove a stale lock only while it still holds what the run judged; keep the check-then-write lock and rely on the prefix locks.
- Choice: the atomic lock, because a test that started eight runs at once saw three to eight winners with the check-then-write lock, and each extra winner deletes the first run's live `data.db`. The change keeps the lock file's format and the recorded step-6 choice of a lock file; it removes the race that choice accepted. Reviewer B decided.
- Cost to reverse: low, one function in `e2e-aws/src/run-state.ts`.
- Tags: e2e, environment

### STA-324 · step 6 · 2026-12-08

- Question: How should a run remove a dead run's lock so that a second run cannot remove the same lock and create its own between the first run's check and its removal (review 3, problem 1)?
- Alternatives: a second lock, `run.lock.takeover`, created by the same hard link, which a run holds while it checks and removes a stale lock; renaming the stale lock aside and checking the renamed copy, which still loses a third run's lock when the rename moved a live one; keeping the check-then-remove and stating that a takeover race can let two runs win.
- Choice: the takeover file. No run removes a stale lock without it, and no run creates a lock while the stale one exists, so the lock cannot change between the check and the removal. A takeover file whose run ended stays, and the error names it, as the module already does for a reused pid. A test that lets the second run act between the first run's check and its removal saw both runs win before the change. Reviewer C decided.
- Cost to reverse: low, one function in `e2e-aws/src/run-state.ts`.
- Tags: e2e, environment

### STA-324 · step 6 · 2026-12-08

- Question: Should a run take over a takeover file that a run which ended midway through a takeover left, or stop with an error that names the file (review 4, problem 1)?
- Alternatives: take it over under a second takeover file, `run.lock.takeover.takeover`, and remove it only while it still holds the content the run judged, with a random token in each takeover file; remove it after the pid check alone; keep the error that names the file.
- Choice: take it over under a second takeover file, because the left file otherwise fails every later takeover of a stale lock until a person deletes it, and the error can surface long after the run that left it. A removal after the pid check alone brings back the review-3 race one level up: a second run can remove the dead file and take the takeover between the first run's check and its removal, and the first run then deletes the second run's live file. The second takeover file closes that race the way the first closes it for the lock, and the token keeps a run that reuses a dead run's pid from writing the content another run judged. This reverses the review-3 choice "A takeover file whose run ended stays, and the error names it". Reviewer D decided.
- Cost to reverse: low, one function in `e2e-aws/src/run-state.ts`.
- Tags: e2e, environment

### STA-324 · step 6 · 2026-12-08

- Question: Does the command in a stopped installer call's failure message clear only the stopped stack's Pulumi lock, or every lock under the prefix's `.pulumi/locks/`?
- Alternatives: every lock under the prefix's `.pulumi/locks/`; only the stopped stack's lock.
- Choice: every lock under `.pulumi/locks/`, as `scripts/teardown-cloud-data-server.sh` already does, because the message tells the operator to run it only once no run uses the prefix, and one prefix names one test stack. The coordinator decided.
- Cost to reverse: low, one command in `pulumiLockNote` in `e2e-aws/src/installers.ts`.
- Tags: e2e, pulumi

### STA-324 · step 6 · 2026-12-08

- Question: Does the app cloud run (`e2e-aws/src/app-cloud-run.ts`, driven from starkeep-apps) take the run lock in this PR?
- Alternatives: take it in this PR; take it under STA-326.
- Choice: under STA-326, which now carries a comment that says so, because the coordinator placed the change with the starkeep-apps work that STA-326 covers. The coordinator decided.
- Cost to reverse: low, two calls in `e2e-aws/src/app-cloud-run.ts`.
- Tags: e2e, environment

### STA-324 · step 6 · 2026-12-08

- Question: Does the custom-domain suite take the run lock in this PR?
- Alternatives: take no lock, and state in the PR's Risk Areas that the suite writes `config.json` without it; take the lock around the suite.
- Choice: no lock, with the sentence in the Risk Areas. The suite never resets the local node state, whose deletion the lock exists to prevent, but it rewrites `config.json` in the folder a journey may use at the same time. The coordinator decided.
- Cost to reverse: low, two calls in `e2e-aws-custom-domain/src/custom-domain.test.ts`.
- Tags: e2e, environment

### STA-324 · step 6 · 2026-12-08

- Question: Does review 4's outcome need a fifth review before the shipper runs tier 3?
- Alternatives: no fifth review; a fifth review.
- Choice: no fifth review, because review 4's logic changes (a takeover file a dead run left is taken over under a second-level takeover with a token; the unit run gets its own config with bail 0) came with tests that failed first and a full interleaving analysis, and tier 3 now exercises the lock and the process control on a real stack. The custom-domain unit script's bail stays for now. The coordinator decided.
- Cost to reverse: low, one review.
- Tags: process, e2e
