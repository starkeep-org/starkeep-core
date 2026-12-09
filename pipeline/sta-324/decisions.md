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
