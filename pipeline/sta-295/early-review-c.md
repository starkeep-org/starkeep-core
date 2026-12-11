Read at 3640cf9c

# Early review of STA-295 release 2, PR C, steps C-3 to C-8

Reviewer: rev-295c-early, 2026-12-11. Base 56fac5ba. The review read the code first and `decisions.md` afterwards, and never read `handoff/`. It does not replace step 5 or step 6. C-9 to C-17 do not exist at this head, so this review reports their work only where a later step must close a gap.

"Ran" means that a small script on made-up data in a temporary folder or an in-memory bucket showed the failure. "Read" means that only the code shows it. The scripts and the probe's log sit in `/private/tmp/claude-501/s/387369932510/scratchpad/rev-295c-early/`.

## Findings in short

1. The cleanup deletes every older original that has no whole twin, and reports none of them (defect, high).
2. A computer on release 2 syncs unchecked with an old cloud when the first `/health` gets no answer, and the keys it pulls then stay wrong for good (defect, high; it contradicts a recorded decision).
3. The sync version is still 1 at this head, so nothing separates the two layouts until C-11 (order of steps, high for any deployment of this head).
4. On a real deployment, the cleanup frees no storage and the deletion can be undone (defect, medium).
5. Two processes that upgrade one store can replace the only copy of the old data with the new layout (defect, medium).
6. An old local server that still runs can leave a file that no key reaches (defect, medium to low).
7. A local upgrade that fails after the file move leaves a store that release 1 opens with every file missing (question, medium to low).
8. A restored archive file gets a twin that is archived again (question, low).
9. An expired admin session during the move hides the warning about the policy left attached (defect, low).
10. Five tests pass without the behaviour they name, or assert less than their name says (tests).

## 1. The cleanup deletes every older original that has no whole twin

- Defect, high. Ran.
- Where: `packages/admin-installer/src/old-layout-objects.ts:178` (the skip), `:362` (the deletion of all originals), and `packages/admin-installer/src/operations/old-layout.ts:125` (the refusal).
- `copyToCommonData` with `arrivedSince` skips an original older than the move's end before it compares the twin. `cleanUpOldLayout` then deletes every original in the listing, the skipped ones included. The code infers "a member deleted this file" from the missing twin alone. Nothing checks the inference against the database, and the result holds no count.
- Sequence A, a new database beside a kept bucket. The operator loses the cluster and installs again over the kept files bucket. The new database records `0002_common_data` as finished now, and `cleanup/0002_common_data` too. `clean-up-old-layout` checks the finished row and the flag, not the cleanup row. The probe ran the operation with those rows over three originals without twins: `{"deleted":3,"copied":0}`, an empty bucket, and the line "Deleted 3 files under shared/.". The plan excludes this case (corner condition 9) because no key reaches the files, but these files are then the only copy of the members' photos. C-10 plans a refusal in the command. The operation itself has none.
- Sequence B, a twin that is missing or short for any other reason, such as a defect of release 2 that deletes a live twin. The originals exist to survive that, and the cleanup deletes them without a word. The probe gave an original of 10 bytes a twin of 3 bytes: the original went, and the 3-byte twin stayed. The review found no path that writes a short twin today.
- Versioning on a real deployment keeps the deleted bytes as older versions (finding 4), so the loss is recoverable there by hand. An ephemeral stack has no versioning.
- Fix:
  1. Refuse in the operation when the ledger already holds `cleanup/0002_common_data`, with MIGRATE-030's message.
  2. Compare sizes before the age rule: an original whose twin exists with another size is copied again whatever its age.
  3. For an older original without a twin, ask the database through the admin connection. A live row in `common_data.records` with the new key means copy it, not delete it.
  4. Return and print the number of originals deleted without a twin.

## 2. One unanswered version check lets a release-2 computer sync with an old cloud

- Defect, high, because the default update path leads here. The gate's answer ran. The effect on the store was read.
- Where: `packages/sync-engine/src/sync-version-gate.ts:75` (the state starts open) and `:119`, `apps/local-data-server/sync-supervisor.ts:455`, `:647` and `:912`.
- Commit 3640cf9c closes the race between two callers. The gate still answers "open" when the first check fails. The script gave a version-2 gate a 503 and then `{status: "ok"}`: the first `allows()` answered true, the second false.
- Sequence. `starkeep update --platform` restarts the local server first (step 3 of the header of `packages/cli/src/commands/platform.ts`) and reaches the cloud later, or never when the operator answers no. The cloud dates from before release 1, which CLOUD-SETUP-228 supports. The account's Lambda concurrency cap of 10 makes a 503 on `/health` ordinary. The round after it runs, and an old cloud refuses no version.
- The decision "every sync round waits for a version check in flight" accepts the exposure and names only a lost error display as the cost of holding. It does not name the damage. The round pulls rows whose keys start with `shared/` and stores the keys as they come. The local ledger already holds `0002_common_data`, so no later run rewrites them. The cloud's own migration changes `object_storage_key` without `updated_at`, so the cloud never sends those rows again. The files stay unreachable on that computer.
- Fix: hold the round while the cloud has never answered, and report the failed check as the engine's `lastError`, so a cloud that is down still shows its error. That keeps what the decision wanted to protect. Where a second guard is cheap, refuse an inbound common record whose key does not start with `common-data/`.
- Verdict for the coordinator: the finding contradicts a recorded decision, so it needs a ruling rather than a silent change.

## 3. Nothing separates the two layouts until C-11

- Order of steps, not a defect of the plan. Read.
- Where: `packages/protocol-primitives/src/protocol-version/index.ts:51` (`SYNC_PROTOCOL_VERSION = 1`).
- From C-4 to C-10 this branch stores `common-data/` keys and reports version 1, as release 1 does. A release-1 device or cloud beside this head passes every gate, and finding 2's damage follows with no failed check. The plan's table in C11 holds only from that commit on.
- Fix: move C-11 before any run of this head against a cloud or a device with data, tier 3 included. Until then, say in the PR's first line that no one may run this head beside release 1.

## 4. The cleanup frees no storage, and its prompt is wrong

- Defect in the outcome, medium. Read.
- Where: `packages/admin-installer/src/builtin-programs/cloud-data-server-program.ts:448` (versioning on for every real deployment) and `:509` (two lifecycle rules, neither about older versions); `packages/admin-installer/src/old-layout-objects.ts`, `deleteKeys`; scenario CLOUD-SETUP-224.
- A `DeleteObjects` call without a version ID adds a delete marker on a versioned bucket. Every original stays as an older version that the account pays for, beside its copy. After "Deleted 12,000 files under shared/." the bill stays double, with no end. The prompt "This cannot be undone." is also untrue there.
- Neither the plan, the requirements nor the documents mention versions of the originals. An ephemeral test stack has no versioning, so tier 3 cannot show this.
- Fix, for a ruling: add a lifecycle rule on the prefix `shared/` that expires older versions and lone delete markers after a fixed number of days, and state the number in the prompt. The delay also covers finding 1. Deleting the versions directly needs `s3:ListBucketVersions` and `s3:DeleteObjectVersion`, which the foundational boundary lacks.

## 5. Two processes can replace the only copy of the old data

- Defect, medium. Ran.
- Where: `packages/storage-sqlite/src/migrations/runner.ts:282` to `:288` (commit ba64bd82).
- `backUp` reads the ledger, and `VACUUM INTO` takes its snapshot afterwards. Process 2 reads "not finished". Process 1 finishes the upgrade. Process 2 copies the store, which now holds the new layout, and renames that copy over process 1's good one. The script ended with `data.db.before-0002_common_data` holding `common_data_records`.
- Both processes also share one name, `<path>.partial`. Process 2's `remove` can unlink the file that process 1 is writing, and process 1 then renames process 2's unfinished file to the final name. Read only.
- Nothing stops two servers on one folder. `apps/local-data-server/server.ts` migrates before it listens, so the port conflict comes too late.
- Fix: put the process ID into the partial name, and read the ledger again after `VACUUM INTO` and before the rename. When the ledger then holds the migration, delete the partial file. A ledger that still lacks it proves that the snapshot is the old layout.

## 6. An old local server that still runs can strand a file

- Defect, medium to low. Ran.
- Where: `packages/storage-sqlite/src/migrations/runner.ts:331` (the move) and `:342` (`BEGIN IMMEDIATE`).
- A release-1 server still runs on the folder while the new one starts. Between the move and the transaction, the old server saves a photo under `objects/shared/` and commits its row. The transaction rewrites that row's key to `common-data/`. The file stays under `objects/shared/`, and the ledger is finished, so no later start moves it. The script shows the key rewritten, no file at the new key, and the same after the next open. The member's bytes exist, and the app reports them missing.
- Fix: take `BEGIN IMMEDIATE` before the move. `movePrefix` is synchronous, so the lock holds every other writer until the commit, and the old server's insert then fails in front of the member instead of succeeding.

## 7. A failure after the move leaves release 1 with no files

- Question, medium to low. Ran.
- Where: `packages/storage-sqlite/src/migrations/runner.ts:331` and `:360`.
- The copy of the store fills most of the disk, the files move, and the transaction then fails with "database or disk is full". The database rolls back and the files stay moved. Release 2's next start finishes both, as the file's header says. An operator who returns to release 1 meets no refusal: the ledger lacks `0002_common_data`, the store opens as "current", and every key names a missing file.
- Nothing is lost, and the next upgrade merges the folders. Does the operator's way back count as supported? If yes, the fix is to move the files back after the rollback, best effort.

## 8. A restored archive file gets an archived twin

- Question, low. Ran on the in-memory bucket.
- Where: `packages/admin-installer/src/old-layout-objects.ts:109` and `:205`.
- CLOUD-SETUP-221 tells the operator to restore archived files and run the update again. The survey then passes them, and the copy names the listed class, so the twin is `GLACIER` at once and nobody can read it. The availability row moves with its old state, which may say that the file is readable. The cleanup later deletes the original with its restored copy.
- The archive rule is off today, so only files that an operator archived by hand take this path. CLOUD-SETUP-222 asks for "its storage class". Choose: write a restored file's twin in a readable class, or keep the class and write the availability as archived.

## 9. An expired admin session hides the leftover policy

- Defect, low. Read.
- Where: `packages/admin-installer/src/old-layout-access.ts:58`.
- `await input.manager()` runs as an argument, before `.catch` applies to the detach. When Manager's session cannot renew, the `catch` block itself throws. The operator sees the sign-in error and no warning that `temp-move-objects-cloud-data-server` is still attached. `detachAfterFailure` in `packages/admin-installer/src/early-cloud-migration.ts` has the right shape.
- Fix: put both awaits inside one `try`.

## 10. Tests that pass without the behaviour they name

- `packages/storage-sqlite/__tests__/migrations-files.node.test.ts:155`, "keeps the copy when another process finished the upgrade meanwhile", lets the other process finish before the ledger check. The interleaving of finding 5 passes unseen.
- `packages/sync-engine/__tests__/sync-version.test.ts:184`, "stops waiting for a cloud that does not answer", asserts `[true, true]`. The assertion pins finding 2's behaviour.
- `packages/admin-installer/__tests__/operations/old-layout.test.ts:172` deletes an original without a twin and expects "Deleted 3 files". No test asks that the cleanup report or verify such a file.
- `packages/admin-installer/__tests__/fake-files-bucket.ts:179` gives a multipart copy the size -1. No test can show that a second run skips a file above 5 GiB, or that the cleanup accepts its twin. Summing the part ranges fixes the stand-in.
- The supervisor's uploader start in 3640cf9c has no test. The decision entry hands it to C-11.

## Reachability

| Capability                                                                   | Where it lives                                                 | Least-authenticated reachable caller |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------ |
| Lists and reads every member's files under `shared/`                         | `survey-old-layout`, through Manager                           | a signed-in admin                    |
| Writes under `common-data/` for every member, aborts uploads under `shared/` | `move-objects`, through Manager                                | a signed-in admin                    |
| Deletes every member's originals under `shared/`                             | `clean-up-old-layout`, through Manager, with `confirmed: true` | a signed-in admin                    |
| Rewrites each app role's `runtime` policy                                    | `refresh-app-roles`, through Manager                           | a signed-in admin                    |
| Assumes the cloud data server's role                                         | trust policy in `packages/admin-installer/src/iam.ts`          | Lambda's service, and Manager        |
| Reads the bootstrap version                                                  | `packages/admin-installer/src/bootstrap-version.ts`            | a signed-in admin, and the broker    |

No caller became weaker. `temp-install-cloud-data-server` already gives an admin object reads, writes and deletes on the files bucket during each install.

## Checked and found sound

**Local migration.** (Read, except where noted.)

- A kill during the copy, after the copy, during the move or inside the transaction: the next start repeats the copy, finishes the merge and runs one transaction. No step deletes a row.
- A full disk during the copy stops the run before any change, and keeps an earlier whole copy.
- `renameTable`, `renameIndex` and `rewriteKeyPrefix` repeat without effect. The prefix test compares characters, so no `LIKE` wildcard can match. All eight key columns are covered, the two `upload_*` tables included. `apps/` keys stay.
- The copy stays until the next start that listens.
- A store that names no mover is refused before any change. The browser's store passes `"none"`.

**Cloud migration.** (Read.)

- Every step repeats, and a test stops the run between each pair of steps. The first unfinished row keeps `started_at`, and `finished_at` moves only when the migration was pending.
- Only `records` and `object_availability` hold object keys in the cloud's tables. A search for stored keys found no other table, and a public share names a record or a label.
- A rewrite that stops inside its batches goes on with the remaining rows. 1,000 changed keys per transaction stay under DSQL's 3,000 rows, even if a changed primary key counts twice. No probe of this feature updated a primary-key value on a live cluster; tier 3 should confirm it on `common_data.object_availability`.
- A run before release 2's deploy creates no `common-data/` availability row, because the bucket's events still filter on `shared/`. The rewrite therefore meets no duplicate key.

**The object move.** (Read.)

- A copy that fails stops the others and deletes nothing. The next run copies what lacks a twin of the same size.
- `copyToCommonData` lists the twins first, and the cleanup deletes only keys that its own listing returned. A listing that ended early would copy too much or leave originals, never delete more.
- A file that lands during the cleanup gets its copy in the next pass.
- An object above 5 GiB goes through part copies with its tags, type, class and metadata. An unfinished part copy stays invisible to the listing, and the bucket's rule aborts it after seven days.
- The one-hour clock margin holds. The migration's DSQL token is signed with the operator's clock, so a clock that is far off cannot reach the database at all.
- A refused deletion in S3's answer fails the run, and the cleanup row comes last, so a stopped cleanup runs again.
- Two cleanups at once end in a failed copy or a missing grant for one of them, not in a deleted file without a twin.
- Each S3 call takes live credentials, and Manager's session renews from the admin's session.
- Equal size with other content needs a write under a content-named key that S3's checksum pin refuses, so size is enough for a twin written by a copy.

**Access.** (Read.)

- The cloud data server's role trusts two principals: `lambda.amazonaws.com` and Manager. Lambda names its sessions after the function. Manager's caller chooses the name, and only the admin app's role opens Manager. The broker cannot assume its own role, because the trust policy does not name it. The condition on `aws:userid` therefore separates the move from the running server.
- The condition sits on all statements. Only the cleanup holds `s3:DeleteObject`, and only under `shared/`.
- A policy left after a crash is removed by the next move operation, by the next cloud data server install, and by `scripts/teardown-bootstrap.sh`, which lists the role's policies. After a killed cleanup that nobody repeats, it stays, with no session that can use it except one that Manager opens.
- Both boundary versions keep the user segment. A new stack starts at version 2, and an existing stack never drops `shared/` without a recorded version of 2.
- `docs/data-roles-and-permissions.md` does not name the new temporary policy yet. C-16 plans it.

**Mixed versions, once C-11 lands.** (Read.)

- A release-1 device gets 426 on `/sync/exchange` and `/files/…` before the broker reads the body.
- A release-2 device gets 426 from a release-1 cloud. Only a cloud from before release 1 depends on the gate (finding 2).
- A release-1 build refuses a store that holds `0002_common_data` before any change.

**Scenarios.** The checker ran on `scenarios` with the feature questions: 1,996 scenarios, 0 errors. No scenario covers findings 1, 4 or 7.

## What ran

- `scripts/race.mts` and `scripts/gate.mts`, on stores in new temporary folders and a stand-in `fetch`.
- `scripts/zz-probe.test.ts`, one probe file over the in-memory bucket. Log: `probe.log`.
- One mistake: a wrong flag order made vitest start the whole unit project of `packages/admin-installer` instead of the probe file. The reviewer stopped the run at about two minutes. The unit setup blocks the network and AWS. Its output counts as no evidence.
- The review read no file under `~/.starkeep` and made no AWS call.
