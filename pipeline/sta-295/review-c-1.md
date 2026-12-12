Reviewed head: 28d11f317df177d927d5311cf37b190d5c805e60

# STA-295 release 2: review C-1 (Reviewer A, step 5)

Reviewer: revA-295c, 2026-12-11 23:43. Scope: PR #286, `origin/main` 05cefbdd to 28d11f31. Every behaviour finding marked "defect" has a test that failed before its fix. "Traced" means that the sequence comes from reading the code.

## Problems found

Eight findings: no high, four medium, four low. Five are fixed, and three are for the user.

1. **Medium, fixed.** An upgrade that stopped in the second of its two installs resumed without an install, so apps' own addresses never followed and a temporary grant stayed attached.
2. **Medium, fixed.** The operator guide said nothing about archived files, the backup question, a cloud from before release 1, other computers, or the credentials of its last command, and no document linked to it.
3. **Low, fixed.** The access document did not say that the cleanup uses the cloud database as `admin`.
4. **Low, fixed.** Three scenarios' coverage lines waited for a release that this branch is.
5. **Low, fixed.** Two comments said that a store's files move before the transaction.
6. **Medium, for the user (F53).** The cleanup deletes the last copy of a file whose record sits in the Trash and whose new copy is missing.
7. **Medium, for the user.** A cloud held by a stopped upgrade stays down for as long as AWS refuses the backup, and the command offers no way past the backup.
8. **Low, for the user.** "Release 1 first" needs no refusal in the command.

## 1. Are these the right problems?

No concerns. The order of the release (copy, migrate, copy again, serve, clean up later) answers the stored-name and key-prefix problems that the requirements state, and the owner answered each question behind it (F44 to F52).

## 2. Are the functional changes the right solution?

### Finding 1 (defect, T9): a resumed two-install upgrade skips its install

- Where: `packages/cli/src/commands/platform.ts`, `applyPlatform`, `needsDeploy`.
- A cloud from before release 1 takes two installs. The first writes the deploy record for this checkout. After a stop in the second install, behind the migration, the record and the ledger both look finished. The next update ran the second copy, released the cloud, and skipped the install. `syncAppAddresses`, which the first install leaves to the second, never ran, and `temp-install-ddl-cloud-data-server` stayed attached until a later install.

### Finding 6 (question, T2): a file in the Trash without its copy

- Where: `commonDataKeysInUse` in `packages/admin-installer/src/old-layout-records.ts`.
- The decision of 2026-12-11 18:09 says that a member's deletion deletes the copy under `common-data/`. The code does not: a deletion marks the record, and no part of Starkeep deletes the cloud's file. A missing copy is therefore more likely a lost copy than a deletion. The integration test "answers the keys that a live record of any member names" shows that a deleted record does not protect its file. No run has shown a missing copy, so the harm is a hypothesis.

### Finding 7 (question, T9, traced): no way past a backup that keeps failing

- Where: `applyPlatform`, the resume branch, and `backUpHeldCloud` in `packages/cli/src/commands/cloud-upgrade.ts`.
- Sequence: an account policy refuses `backup:StartBackupJob`. The update holds the cloud and stops before its backup, or runs on a cloud from before release 1, whose new code serves nobody until the migration ran. Each later update tries the backup first, fails, and keeps the cloud held. The question "Backups are off. Back up first?" comes only in a fresh update. The test "keeps the cloud held when it fails, with scheduled backups off" shows the hold.
- Keeping the cloud held is right, because releasing it would serve apps that cannot open files. Only the exit is missing.

### Loss of a member's data across the upgrade

I found no path that loses a file or a record on an ordinary run or at any one stop. The table states what the next run does.

| Stop                                         | State                                             | Next run                                                                                        |
| -------------------------------------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Before the flag                              | Nothing changed, or backups set up                | Asks again                                                                                      |
| In the first of two installs                 | Ledger may exist, old code or new code            | Runs the first install again when the code does not read the flag (CLOUD-SETUP-230)             |
| Flag set, before or in the backup            | Cloud held                                        | Takes a backup unless one from after the hold exists, and never releases the cloud on a failure |
| In the first copy or the role refresh        | Part of the copies                                | Copies what lacks a copy of its size                                                            |
| In the migration                             | Steps done in part                                | Resumes the steps; takes no backup of a half-changed database                                   |
| Behind the migration, before the deploy ends | New names, old or new code                        | Runs the install (finding 1), then the second copy                                              |
| In the second copy or the health check       | Cloud held                                        | Runs the install and the second copy                                                            |
| In the cleanup                               | Some originals gone, each with a copy of its size | Compares again; records itself last                                                             |
| On a computer, in the file move              | Files moved in part, database rolled back         | Finishes the move at the next start                                                             |

Every way the cleanup can delete an object:

- A copy of the same size exists. The copy carries a SHA-256 checksum that S3 computed.
- No copy exists, the file is older than the move, and no live record names it. Finding 6 is about this case. The question before the cleanup names the count.
- A file that arrives during the cleanup is never deleted in the pass that did not list it.
- A refused copy, such as that of an archived file, stops the cleanup before any deletion.
- The rule `starkeep-expire-old-layout` removes hidden versions under `shared/` after 30 days, as F52 decided. The rule also runs before the cleanup, on files that members' devices or apps deleted earlier. `state.md` records that S3 accepted the rule on a throwaway bucket. No test stack keeps versions, so no test covers the recovery.

A late upload to `shared/` after the second copy is not lost either: the cloud's walk stops at the file, the device sends it again, and the cleanup copies the old one.

### Retries of a file request without an answer

`fetchFile` in `e2e-aws/src/common-data-upgrade.test.ts` can do no harm by repeating. Every caller sends a GET: a signed file URL, its first byte, or a public link's page and file. No upload, record or deletion goes through it. An answer of any status counts as the result, so the retries hide no refusal of the product. They can hide a connection that drops once, which the suite does not claim to measure.

### The public health field `databaseUpgrade`

The field tells a stranger the newest upgrade that the running build knows, a constant of the public source. It says nothing about the database, the members or a pending upgrade. The same answer already shows `protocolVersion` and `syncProtocolVersion`, so the field narrows the build a little more. `SECURITY.md` lists `/health` among the unauthenticated surfaces, and `docs/data-roles-and-permissions.md` names the route without limiting its content. Neither forbids the field. An app's own health route does not show it.

### Finding 8 (question, T4): a cloud older than release 1

The command should advise, not refuse.

- The owner's question on F49 led to R59: an operator who skipped releases updates once. CLOUD-SETUP-228 states it, so a refusal would break a confirmed scenario.
- A refusal at the cloud step would come too late: the local restart has already upgraded this computer's store, which a release 1 checkout refuses.
- The direct path fails safe. The baseline only adds, and a failure leaves the cloud held, with its data.
- Its cost is a longer pause and finding 7. Only stand-ins test it, so the first real run needs somebody who watches it. The guide now states the longer pause.

## 3. Is the design sound?

### Finding 5 (defect, documentation): two comments described an older order

- Where: `packages/storage-adapter/src/migrations/index.ts` and `packages/storage-sqlite/src/migrations/runner.ts`, `applyStep`.

### Finding 3 (defect, documentation, T7): access that the document left out

- Where: `docs/data-roles-and-permissions.md`, section "The move to the common data layout".

Reachability of each new capability:

| Capability                                                                                            | Where it lives                                                        | Least-authenticated caller                                                           | After a crash                                                                                                 |
| ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| Lists and reads every member's files, copies them, and deletes under `shared/`                        | `temp-move-objects-cloud-data-server` on the cloud data server's role | The cloud operator's admin sign-in, through Manager                                  | Stays until the next move, cleanup or install. Its condition on `aws:userid` gives the running Lambda nothing |
| Reads which files any member's record names, and writes the cleanup's ledger row, as database `admin` | install-ddl's temporary policy                                        | The cloud operator's admin sign-in, through Manager                                  | Stays until the next install or cleanup. Only Manager can assume the role                                     |
| Tag, abort and list-upload verbs on the files bucket                                                  | The foundational boundary                                             | Nobody: a ceiling grants nothing, and no standing policy uses the verbs              | Not applicable                                                                                                |
| `shared/` beside `common-data/` for one member's path                                                 | Bootstrap version 1, per-user boundaries                              | Nobody after the role refresh, because the runtime policies name `common-data/` only | Stays until the bootstrap update after the cleanup                                                            |
| Reads the bootstrap version parameter                                                                 | Manager                                                               | The cloud operator's admin sign-in                                                   | Standing, and the value is a number                                                                           |

`docs/data-roles-and-permissions.md` allows each row. No size of the temporary policy deletes under `common-data/`.

The backup checks hold: `backupBeforeUpgradeExists` accepts a finished backup of this upgrade and this cluster from after the hold alone, and `cloudServesWithoutUpgrade` treats no answer as "cannot serve".

## 4. Is the test coverage strong enough?

The tests of C-15 to C-17 assert outcomes: sizes, classes, tags, the first byte of every file, exact lines of output. Three gaps stay, and each scenario's coverage line now names its own:

- No real cloud from before release 1 has run both installs (CLOUD-SETUP-228, CLOUD-SETUP-230, CLOUD-SETUP-233).
- No test stops a real upgrade partway (CLOUD-SETUP-216).
- No test recovers a deleted original (CLOUD-SETUP-224).

## 5. Is it as simple as it can be?

One simplification depends on F53. If the cleanup copies every file that lacks a copy, whatever the records say, the question to the database and its `admin` connection can go. F53 does not propose that, because files with no record would then move to the new layout for good.

## 6. Do the scenarios hold up?

`pnpm check:scenarios` reports 2000 scenarios and no error.

### Finding 4 (defect, documentation): coverage lines that waited for this release

- Where: `scenarios/cloud-setup.md`, CLOUD-SETUP-216, CLOUD-SETUP-228 and CLOUD-SETUP-230.

### Finding 2 (defect, documentation, T4): the guide's gaps

- Where: `docs/upgrading-to-common-data.md`. An operator who follows it word for word met five places where it did not say what to do next. The update's refusal "Restore them, then run the update again." names no way to restore.

## Fixed

1. Finding 1, 14854e93. A held cloud now always gets the install. Two other options lost: an unwritten record would let an older checkout deploy over the new code, and a "complete" field needs every reader of the record to know it. The new test in `packages/cli/__tests__/update-platform.test.ts` failed with no install at all before the change. This is the one change of logic in this review.
2. Findings 2 and 3, fa251ce5. The guide has the missing steps, and `README.md` links to it.
3. Finding 4, f9ffef9f. The lines name what no test covers.
4. Finding 5, eff0b993. The comments state the present order.

## Declined

- **A resumed update waits no 10 seconds for the cloud's cached flag.** A stop inside the first run's wait leaves the cache at most 10 seconds old, and the next run signs in, reads the ledger and sets up backups before it starts one.
- **A cleanup copies an original over a copy of another size.** The key holds the content's hash, so two whole files under one key are equal. Keeping the odd copy would risk a cut one.
- **An inventory report from before the move could mark files absent.** Nothing calls `ingestInventoryReport` (STA-80), and it looks up only the keys that the report lists.
- **The restore of an archived original ends after its copy.** The event names the old key, which the new code skips, and the record's state stays "instant".
- **Several messages hold two sentences.** Each pairs what happened with the command that fixes it, and the confirmed scenarios state the text.

## For the user

1. Finding 6 is F53 in `owner-questions.md`, Provisional. The code holds option 2 today, and the recommendation is option 1.
2. Finding 7. Problem: members wait without an end when AWS refuses the backup of a held cloud. Option 1: when a resumed update's backup fails at a terminal, ask "Continue without a backup?", with no as the default and no effect of `--yes`. Option 2: leave it, and name the account policy in the guide. Recommendation: option 1, because option 2 leaves an operator who cannot change the policy with no cloud. Provisional.
3. Finding 8. Recommendation: keep the direct path and add no refusal.

## Parts that I only skimmed

- The mechanical renames of C-3 and C-6, and the 141 changed test files outside the upgrade, cleanup and migration suites.
- `packages/admin-installer/scripts/`, and `scripts/upgrade-app.sh`.
- Photos mobile, which lives in another repository.

## Tests

- `pnpm scenario-marks unit --workers 2` on f9ffef9f: 6643 passed, 0 failed, 0 skipped.
- `pnpm scenario-marks integration --workers 2` on 5af02bc5, which holds the same code: 1123 passed, 0 failed, 0 skipped.
- No browser, tier 2 or AWS run. The change of logic reaches the CLI alone.

## New and changed user-visible strings

The copy rule is the pipeline's: a message holds at most one short sentence, only for an error, a destructive confirmation or a state that could be misread. "2+" marks a message that pairs the state with its remedy (see "Declined"). Placeholders count as one word.

| Words | Rule | Where                      | Text                                                                                                                                                        |
| ----- | ---- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 20    | 2+   | `cloud-upgrade.ts`         | The upgrade copies &lt;count&gt; files (&lt;size&gt;) from shared/ to common-data/ and keeps the originals. Devices stop syncing until they update.         |
| 13    | 2+   | `cloud-upgrade.ts`         | &lt;count&gt; files under shared/ are archived. Restore them, then run the update again.                                                                    |
| 13    | 2+   | `cloud-upgrade.ts`         | 1 file under shared/ is archived. Restore it, then run the update again.                                                                                    |
| 6     | 2+   | `cloud-upgrade.ts`         | Backups are off. Back up first?                                                                                                                             |
| 10    | 2+   | `cloud-upgrade.ts`         | Backups are not set up. The upgrade did not start.                                                                                                          |
| 16    | 2+   | `cloud-upgrade.ts`         | Another backup is running. The upgrade did not start. Run the update again once it ends.                                                                    |
| 6     | one  | `cloud-upgrade.ts`         | &lt;reason&gt; The upgrade did not start.                                                                                                                   |
| 9     | 2+   | `cloud-upgrade.ts`         | The cloud stays upgrading. Run `starkeep update --platform` again.                                                                                          |
| 6     | one  | `cloud-upgrade.ts`         | The cloud is back in service.                                                                                                                               |
| 13    | 2+   | `cloud-upgrade.ts`         | Kept the originals under shared/. Once members' devices work, run `starkeep update --cleanup`.                                                              |
| 13    | 2+   | `platform.ts`              | Upgrade &lt;id&gt; changes stored data. The cloud answers no requests while it runs.                                                                        |
| 15    | 2+   | `platform.ts`              | Upgrades &lt;id&gt; and &lt;id&gt; change stored data. The cloud answers no requests while they run.                                                        |
| 5     | one  | `old-layout.ts`            | Copied &lt;count&gt; of &lt;count&gt; files.                                                                                                                |
| 5     | one  | `old-layout.ts`            | Copied &lt;count&gt; files to common-data/.                                                                                                                 |
| 12    | 2+   | `old-layout.ts`            | Cancelled &lt;count&gt; uploads in progress. Devices send them again after the upgrade.                                                                     |
| 13    | 2+   | `old-layout.ts`            | Cancelled 1 upload in progress. Its device sends it again after the upgrade.                                                                                |
| 10    | 2+   | `old-layout.ts`            | Deleted &lt;count&gt; files under shared/. &lt;count&gt; files had no copy.                                                                                 |
| 9     | one  | `old-layout.ts`            | The cleanup deletes files, so it needs a yes.                                                                                                               |
| 9     | one  | `refresh-app-roles.ts`     | &lt;app&gt; cannot open files until you install it again.                                                                                                   |
| 20    | one  | `old-layout-access.ts`     | Could not detach temp-move-objects-cloud-data-server on &lt;role&gt;: &lt;reason&gt; The next move, cleanup or install of the cloud data server removes it. |
| 13    | 2+   | `cloud-cleanup.ts`         | The cleanup deletes &lt;count&gt; files (&lt;size&gt;) under shared/. &lt;count&gt; files have no copy.                                                     |
| 9     | 2+   | `cloud-cleanup.ts`         | Delete them? They can be recovered for 30 days.                                                                                                             |
| 7     | 2+   | `cloud-cleanup.ts`         | The cleanup was declined. Nothing was deleted.                                                                                                              |
| 12    | one  | `cloud-cleanup.ts`         | Next: run `starkeep update --bootstrap` to remove shared/ from the permission boundaries.                                                                   |
| 10    | 2+   | `cloud-cleanup.ts`         | This computer has no cloud. Run `starkeep setup --cloud` first.                                                                                             |
| 8     | 2+   | `cloud-access.ts`          | The cleanup is not finished. Run it again.                                                                                                                  |
| 17    | one  | `catalog.ts`               | Nothing to clean up yet: the cloud has not finished the move to the common data layout.                                                                     |
| 16    | one  | `catalog.ts`               | Nothing to clean up: the cloud never held the old layout, or the cleanup already ran.                                                                       |
| 16    | 2+   | `state.ts`                 | The cloud database needs an upgrade before this checkout can use it. Run `starkeep update --platform`.                                                      |
| 18    | 2+   | `bootstrap-version.ts`     | The bootstrap stack is at version &lt;n&gt;, and this checkout needs version &lt;n&gt;. Run `starkeep update --platform --bootstrap`.                       |
| 10    | one  | `cloud.ts`                 | The permission boundaries keep shared/ until `starkeep update --cleanup` runs.                                                                              |
| 21    | 2+   | `cloud.ts`                 | Could not read the cloud's state, so the permission boundaries keep shared/. Run `starkeep login --admin`, then run this update again.                      |
| 10    | one  | `update.ts`                | --cleanup updates nothing, so it goes alone or with --yes.                                                                                                  |
| 11    | one  | `update.ts`                | Delete the cloud's old copies of the stored files under shared/.                                                                                            |
| 9     | one  | `sync-version-gate.ts`     | The cloud did not answer its health check: &lt;reason&gt;.                                                                                                  |
| 11    | one  | `migrations/index.ts`      | Upgrade &lt;id&gt; moves stored files, and nothing here can move them.                                                                                      |
| 11    | 2+   | `storage-sqlite runner.ts` | Upgrade &lt;id&gt; failed: &lt;reason&gt;. Free some space, then start Starkeep again.                                                                      |
