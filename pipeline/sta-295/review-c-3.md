Reviewed head: 77413a439c07e09420472d22303c773c2278854d

# STA-295 release 2: review C-3 (Reviewer C, step 6)

Reviewer: revC-295c, 2026-12-12. Scope: the code changed in `cdae970f..77413a43` of PR #286, with most of the time on 0ae6562c, which nobody had reviewed. A finding marked "defect" has a test that failed before its fix. "Traced" means that the sequence comes from reading the code.

## Problems found

Three findings: none high. Two low ones are fixed, and one medium one is a design finding without a fix.

1. **Low, fixed.** When the connection dropped behind the write that takes the cloud out of service, the operator read the raw error alone, while members' cloud apps already waited.
2. **Low, fixed.** A "y" typed behind a Ctrl+D during a command's work still approved the next question.
3. **Medium, design.** An update that lost the cloud to a second computer's update goes on copying, installing and migrating until its own end. Both updates can run the migration at once.

## 1. Are these the right problems?

No concerns. The six fixes of review C-2 and the four rulings each answer a traced or tested failure.

## 2. Are the functional changes the right solution?

### The upgrade's exits (brief, check 1)

"Release 1" is a cloud whose code reads the flag. "Older" is a cloud from before release 1, which takes two installs. HELD stands for "The cloud stays upgrading. Run `starkeep update --platform` again." ELSEWHERE stands for "Another update holds the cloud, so the cloud stays upgrading until that update ends."

A fresh update:

| Exit of a fresh update                                                  | Cloud     | Members served           | The operator reads                                                                   | The next run                                             |
| ----------------------------------------------------------------------- | --------- | ------------------------ | ------------------------------------------------------------------------------------ | -------------------------------------------------------- |
| Bootstrap version, read, survey, archived files or deploy guard refuses | Both      | Yes                      | The reason                                                                           | Starts over and asks                                     |
| "Continue?" gets a no, or no terminal answers                           | Both      | Yes                      | "The upgrade was declined. Nothing was changed.", or exit 3 with the flag            | Starts over and asks                                     |
| Backups cannot be set up                                                | Both      | Yes                      | The reason, with "The upgrade did not start." when the bootstrap lacks grants        | Starts over and asks                                     |
| The first install fails before its deploy                               | Older     | Yes, on the old code     | The error alone                                                                      | Starts over and asks                                     |
| The first install fails behind its deploy                               | Older     | No                       | The error and HELD, or the error alone when the health gives no answer               | Resumes without a question, or asks when no answer comes |
| Another update set the flag first                                       | Both      | No                       | ELSEWHERE                                                                            | Takes over                                               |
| Setting the flag fails, and the flag is not set                         | Release 1 | Yes                      | The error alone                                                                      | Starts over and asks                                     |
| Setting the flag fails, and the flag is set                             | Release 1 | No                       | **Before:** the error alone. **Now:** the error and HELD (finding 1)                 | Resumes                                                  |
| Setting the flag fails                                                  | Older     | No, the new code refuses | The error and HELD                                                                   | Resumes, flag or not (MIGRATE-033)                       |
| The backup fails                                                        | Release 1 | Yes, after the release   | The reason, "The upgrade did not start." and "The cloud is back in service."         | Starts over and asks                                     |
| The backup fails, and the release gets no answer                        | Release 1 | Unknown                  | The reason and HELD                                                                  | Reads the flag                                           |
| The backup fails after a second update took over                        | Both      | No                       | The reason and ELSEWHERE on release 1. On an older cloud, the row below applies      | Takes over                                               |
| The backup fails, and the cloud cannot serve without the upgrade        | Older     | No                       | The offer at a terminal, else the reason and HELD                                    | Resumes, and tries the backup again                      |
| The copy, the roles, the install or the second copy stops               | Both      | No                       | The error and HELD, before the log's line                                            | Resumes, and repeats each step                           |
| The cloud does not answer after the install                             | Both      | No                       | "The cloud did not answer after the upgrade, so it stays upgrading." and the command | Resumes, and installs again                              |
| The last clear finds another update's flag                              | Both      | No                       | ELSEWHERE                                                                            | Takes over                                               |
| The last clear fails                                                    | Both      | Unknown                  | The error and HELD                                                                   | Resumes, or finds everything current                     |
| Drive or the backups fail after the clear                               | Both      | Yes                      | "The cloud is back in service.", then the error                                      | Finishes the rest                                        |

A resumed update differs in these rows:

| Exit of a resumed update                                                | Members served | The operator reads                                            | The next run                        |
| ----------------------------------------------------------------------- | -------------- | ------------------------------------------------------------- | ----------------------------------- |
| A step before the cloud's flag is read, such as the bootstrap's refusal | No             | The reason alone, which claims nothing about the cloud        | The same                            |
| The takeover finds a changed flag, or the flag set meanwhile            | No             | ELSEWHERE                                                     | Takes over                          |
| The takeover or the flag's write fails                                  | No             | The error and HELD                                            | Resumes                             |
| Another operation on this computer holds the platform                   | No             | The holder and HELD                                           | Resumes                             |
| The backup fails                                                        | No             | The offer at a terminal, else the reason and HELD; no release | Resumes, and tries the backup again |
| A database that the migration already changed                           | No             | No backup is tried, and the rows above apply from the copy on | Resumes                             |

After findings 1 and 2, no row claims a state that the cloud does not have, except "Unknown", where HELD is the safe claim. Three rows stay silent about a cloud that is down: the steps before the flag is read, a first install whose cloud gives no health answer (the note of MIGRATE-034 says so), and a lost flag whose second read fails too.

### Finding 1 (defect, T17, T22): the flag's lost answer

- Where: `applyPlatform` in `packages/cli/src/commands/platform.ts`, the call of `setFlag`.
- On a release 1 cloud the update did not count the cloud as held until `setFlag` returned. The insert can reach the database and its answer get lost. The update then printed "Connection terminated", and members met 503 until somebody ran the update again.
- Fixed in 0512db54: the update reads the flag again and adds HELD when the flag is there (CLOUD-SETUP-270).

## 3. Is the design sound?

### The hold's time as its owner's name (brief, additions)

The round trip is exact, so no upgraded cloud stays held for a mismatch.

- The column is `upgrading_since text NOT NULL` in `ensurePlatformTables` (`packages/admin-installer/src/dsql-migrations/runner.ts`), and release 1 on `origin/main` created the same column. The `pg` driver and PGlite both return a `text` value as the stored string, so no date parsing happens.
- The three statements compare that string. Each caller passes a value that the database returned, or that `readMaintenance` read from it.
- Release 1 already granted the installer role `UPDATE` on the table, which the takeover needs.
- The added millisecond keeps the order of holds. Two takeovers of one time cannot both match, because the first one changes the value.

### Aurora DSQL's conflict error (brief, additions)

Each statement is one transaction, and a conflict means that it changed nothing. The outcome is safe in each case. The operator reads DSQL's own sentence, "change conflicts with another transaction, please retry", then the cloud's true state.

| Statement that loses            | State left                     | The operator reads                    |
| ------------------------------- | ------------------------------ | ------------------------------------- |
| The insert                      | Another update's flag          | The sentence and HELD, since 0512db54 |
| The takeover                    | Another update's flag, or none | The sentence and HELD                 |
| The clear after a failed backup | Another update's flag          | The backup's reason and HELD          |
| The last clear                  | Another update's flag          | The sentence and HELD                 |

No run has shown this on a real cluster. The statement about the error comes from `packages/storage-aurora-dsql/src/occ-retry.ts` and `packages/admin-installer/src/retry-on-access-denied.ts`.

### Two updates at once (brief, check 2)

A is the first update and B the second.

| Order                                               | Result                                                                       |
| --------------------------------------------------- | ---------------------------------------------------------------------------- |
| Both read no flag, then both set it                 | One stops with ELSEWHERE before any change                                   |
| Both read A's old flag, then both take it over      | One stops with ELSEWHERE                                                     |
| B takes over while A backs up, and A's backup fails | A cannot clear, and stops with ELSEWHERE                                     |
| B takes over while A backs up, and A's backup works | Both go on (finding 3)                                                       |
| B takes over while A copies, installs or migrates   | Both go on (finding 3)                                                       |
| B finishes and clears before A's end                | A's clear finds no flag, and A ends as usual                                 |
| A finishes while B still works                      | A cannot clear, and stops with ELSEWHERE. B clears at its end                |
| A finishes after B stopped                          | The upgraded cloud stays held until another update. The guide names that run |

### Finding 3 (question, T8, T10, traced): an update goes on after it lost the cloud

- Where: `applyPlatform`, between the backup and the last clear. Nothing reads the hold there. The platform lock is a file on one computer.
- Sequence: A holds the cloud and backs up. B takes over. A's backup works. A copies the files, refreshes the roles and starts the install with `allowBreaking`. B does the same. Neither stops, and A learns of B only at its last clear. The install migrates before `pulumi up`, so Pulumi's own state lock comes too late. A probe on the test's stand-in cloud showed A's install with `allowBreaking` behind B's takeover.
- Harm: I found no loss of a member's data, because each copy and each migration step repeats safely. Four lesser harms remain:
  1. One update's end detaches the temporary files policy that the other one's copy uses, and that copy then stops.
  2. An update that loses a race for a rename stops with a database error.
  3. B's backup can hold a database that A already changed, under the name "before upgrade". A's own backup is sound.
  4. An update that read the ledger before the other one finished marks the upgrade unfinished again. Members of a cloud that just came back then get 503 until its steps end, usually seconds.
- Options:
  1. Read the hold again before each step, and have the install check the hold's time before its first write to the ledger. The loser stops with ELSEWHERE. A window of seconds stays.
  2. Keep a lease in the flag's row, renewed while an update runs. No window stays, but the table needs a column, and a stopped update blocks the next one until the lease ends.
  3. Keep the code. The guide already says "Run the update on one computer at a time."
- Recommendation: option 1. The check is one read in `step`, plus one input of the install, and it needs no new state. The test that would show the fix: in "updates from two computers at once", a second update takes over during a backup that works, and the first one then starts no run.

### `cloudAwaitsUpgrade` (brief, additions)

A cloud that serves members never counts as down. The update counts a cloud as down only when its health names an upgrade, or reports sync version 1, and the ledger lacks a finished row for it. The running code applies the same rule to the same two tables: `platformRefusal` refuses every member when `compareLedger` finds a known migration without a finished row.

- Code from before release 1 reports no sync version, so it counts as serving.
- A failed or throttled health check, or an unread ledger, counts as serving, and the update asks "Continue?".
- The health answer comes before the ledger's read. An upgrade that finishes in between adds its row, so the later read finds the cloud current.

### `dropEarlierLines` (brief, check 3)

I ran the CLI's own `confirm` and `ask` through a pseudo terminal on macOS.

| Case                                             | Result                                                                     |
| ------------------------------------------------ | -------------------------------------------------------------------------- |
| Three questions in a row, each answered on sight | Each answer counts                                                         |
| Three answers typed at the first question        | The first counts, and the second question waits                            |
| `yes \| command` under a terminal                | The pipe answers nothing, and the typed answers count                      |
| No terminal                                      | Exit code 3, as before                                                     |
| `--yes`                                          | No terminal opens                                                          |
| A "y" without Enter during the work              | The question shows the "y", and Enter then counts it. The person sees both |
| Ctrl+D, then "y" and Enter, during the work      | **Before:** the "y" approved the question. **Now:** it waits (finding 2)   |

The read never blocks, because the code opens its own non-blocking descriptor, which leaves standard input as it was. On Linux I ran nothing. The hosted job "Integration (processes)" runs the CLI's integration tests on Linux, and it passed on 5ead61da.

### Finding 2 (defect, T2): a Ctrl+D ended the drop

- Where: `dropEarlierLines` in `packages/cli/src/io.ts`.
- A Ctrl+D reads as an end of file, and the loop stopped there. The lines behind it stayed and answered the next question.
- Fixed in 862dc301. A bound on the ends keeps a closed terminal from looping.

### `clear-user-cloud-data.ts` (brief, check 4)

The script stops before any change. Everything before the check only reads: the member, the groups, the file lists. The check precedes the first `DELETE` and the first deleted file. `--apps-only` skips the database and deletes only files under `apps/`, whose keys the upgrade keeps.

### Reachability pass

The pass follows `docs/reachability-review-requirement.md`. No caller became weaker.

| Capability                                                   | Where it lives                                                                         | Least-authenticated reachable caller                            |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Sets, takes over and clears the flag that stops every member | `packages/cli/src/commands/cloud-database.ts`, on the installer's connection           | A person with the cloud's admin sign-in, from any computer      |
| Skips "Continue?" and upgrades the database                  | `applyPlatform`, when the health answer and the ledger both say that the cloud is down | The same person. Only a deploy changes the health answer        |
| Deletes every row and file of one member                     | `packages/admin-installer/scripts/clear-user-cloud-data.ts`                            | An administrator of the AWS account, with their own credentials |

## 4. Is the test coverage strong enough?

Each new test fails without its change. I broke 20 places in a copy of the worktree, one at a time, and a test of the change failed each time. The places cover the flag's three statements, the takeover, both uses of `cloudAwaitsUpgrade`, `upgradeStep`, the release, the held setup of backups, the log after a yes, the script's check and the drop of earlier lines.

Three gaps stay open. No test runs two updates, a conflict or the two-install path on a real cluster.

## 5. Is it as simple as it can be?

No concerns.

## 6. Do the scenarios hold up?

`pnpm check:scenarios` reports no error. New: CLOUD-SETUP-270. CLI-041 gained a test. The outcomes of CLOUD-SETUP-239, MIGRATE-033 and MIGRATE-034 match their tests. CLOUD-SETUP-239 promises only that the first update never returns the cloud to service, so finding 3 breaks no scenario.

## Fixed

1. Finding 1, 0512db54. This is a change of logic: a failed write of the flag reads the flag again. I chose the read over a retry of the write, because a second insert would meet this update's own flag and report another update. 5ead61da makes the guide's sentence about early stops fit.
2. Finding 2, 862dc301. This is a change of logic in every question of the CLI.

## Declined

- **A retry of the flag's statements after a DSQL conflict.** The conflict needs two updates within the same milliseconds, and it already ends in a safe state with a true message.
- **A cloud whose code needs an upgrade and whose database has no ledger.** The resume path would fail there, because the flag's table is missing. Every install writes the ledger before it deploys, and the restore guide never points the cloud at a restored database, so nothing leads there.
- **A retry of the health check behind a failed first install.** The operator reads the error alone, as the note of MIGRATE-034 says, and the next run recovers.

## For the user

Nothing needs the owner, and the next free owner question stays F55. Finding 3 is a design finding for the coordinator.

## Tests

Both runs used 2 workers and the final code head, 5ead61da.

| Tier        | Command                                       | Passed/failed/skipped |
| ----------- | --------------------------------------------- | --------------------- |
| Unit        | `pnpm scenario-marks unit --workers 2`        | 6675/0/0              |
| Integration | `pnpm scenario-marks integration --workers 2` | 1126/0/0              |

The format check, the CLI's lint and its type check passed. This step ran no browser suite and no tier 2 locally, and nothing against AWS.

## New and changed user-visible strings

None. "The cloud stays upgrading. Run `starkeep update --platform` again." appears on one more path.
