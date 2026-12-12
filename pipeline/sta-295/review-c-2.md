Reviewed head: cdae970f16682a109b480ec5e8a3cecadf96ec0e

# STA-295 release 2: review C-2 (Reviewer B, step 6)

Reviewer: revB-295c, 2026-12-12 00:29. Scope: PR #286, `origin/main` 05cefbdd to cdae970f. Every behaviour finding marked "defect" has a test that failed before its fix. "Traced" means that the sequence comes from reading the code.

## Problems found

Ten findings: no high, three medium, seven low. Six are fixed, and four are design findings without a fix.

1. **Medium, fixed.** A held cloud whose release got no answer still brought the offer to continue without a backup, so a yes could migrate a cloud that was back in service.
2. **Medium, fixed.** A failed setup of backups stopped a held upgrade before the offer to continue, so the operator had no way past it.
3. **Medium, fixed.** The maintenance script that clears a member's cloud data deleted the files and left every row on a cloud that awaited its upgrade.
4. **Low, fixed.** Most steps of the upgrade stopped with their raw error and did not say that the cloud stayed upgrading.
5. **Low, fixed.** A "y" typed before the question "Continue without a backup?" answered it.
6. **Low, fixed.** Four comments described the old layout.
7. **Low, design.** An update on one computer can return the cloud to service while an update on another computer still upgrades it.
8. **Low, design.** A first update that stopped between its first install and the flag leaves a cloud that serves nobody, and the next update can say only "The upgrade did not start."
9. **Low, design.** A failure of the first of the two installs does not say what state the cloud is in.
10. **Low, design.** After a yes to the offer, no line names the failed backup's log.

## 1. Are these the right problems?

No concerns. The requirements state the stored names, the key prefix and the older database as problems, and the owner answered F44 to F52. F53 and F54 are Provisional, and the code holds their recommendations.

## 2. Are the functional changes the right solution?

### Finding 1 (defect, T9): an unanswered release still brought the offer

- Where: `packages/cli/src/commands/cloud-upgrade.ts`, `backUpHeldCloud`.
- The update asks the cloud's flag to clear after a failed backup. When the connection drops behind the write, the flag may be gone and the cloud may serve members. The code took the missing answer as "still held" and offered to continue. A yes then started the migration on a cloud in service.

### Finding 2 (defect, T9): no way past a failed setup of backups

- Where: `packages/cli/src/commands/platform.ts`, `applyPlatform`, the resume branch.
- The resume branch set up scheduled backups before it called `backUpHeldCloud`. An account policy that refuses the setup stopped every later update there. Finding 7 of review C-1 described the same trap for the backup itself, and F54's answer did not reach this path.

### Finding 3 (defect, T1, T9): the clearing script on a cloud from before the upgrade

- Where: `packages/admin-installer/scripts/clear-user-cloud-data.ts`.
- The script deletes the files first and the rows second. On a database that still has the schema `shared`, it deleted the member's files, found no table to clear, and reported nothing wrong. The records then named missing files.

### Every exit of `backUpHeldCloud` at the final head

| Exit                                         | What the operator reads                                                                          | Cloud         | Next run                                        |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------- | ----------------------------------------------- |
| The backup finishes                          | The upgrade goes on                                                                              | Held          | Resumes, and accepts this backup                |
| Another backup runs                          | The reason, and that the cloud stays upgrading where it does                                     | Held or freed | Takes its own backup                            |
| It fails, and the cloud can serve            | The reason, and "The cloud is back in service."                                                  | In service    | Starts from the beginning and asks again        |
| It fails, and the release gets no answer     | The reason, and "The cloud stays upgrading." with the command                                    | Unknown       | Reads the flag and goes on from it              |
| It fails, the cloud cannot serve, no person  | The reason, "The cloud stays upgrading.", and that a terminal without `--yes` offers to continue | Held          | Tries the backup again                          |
| It fails, the cloud cannot serve, answer no  | The reason and "The cloud stays upgrading."                                                      | Held          | Tries the backup again, then asks again         |
| It fails, the cloud cannot serve, answer yes | The upgrade goes on                                                                              | Held          | Resumes; a half-changed database gets no backup |

A yes comes from a person alone. `--yes` and a run without a terminal never reach the question. `yes | starkeep …` does not answer it, because the question reads `/dev/tty`. Finding 5 closed the last way.

### `commonDataKeysInUse` and the cleanup's number

`readCommonDataKeysInUse` is the one reader, through `cleanUpOptions.keysInUse`. The survey's count and the cleanup both use it, so the question's number and the deletion follow one rule. The cleanup asks again for itself, so a change between the two affects the number and never the rule.

### My pass over the data paths

I found no path that loses a member's file or record.

| Case                                        | Result                                                                                                                     |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Two stops in a row, cloud                   | Each resumed run compares sizes again, reads the ledger again, and always runs the install                                 |
| Two stops in a row, computer                | The rename goes on at the next start, under the write lock                                                                 |
| Two computers upgrade at once               | No data is lost, because the copies and the steps repeat safely. Finding 7 describes the state that members can see        |
| An app or a phone writes during the upgrade | The cloud refuses the request, or the renamed schema refuses the statement. The device keeps the change and sends it later |
| An upload through an older signed URL       | The second copy or the cleanup copies the file, because a record names it                                                  |
| A phone on sync version 1 afterwards        | The cloud refuses its rounds, and a device on version 2 refuses a key outside `common-data/`                               |

## 3. Is the design sound?

### Finding 5 (defect, T9): a line typed ahead answered the question

- Where: `packages/cli/src/io.ts`, `question`.
- A backup can run for many minutes. A key and Return pressed in that time waited in the terminal, and the next question read them. The run then continued without a backup that nobody had agreed to skip.

### Finding 7 (question, T8, T9, traced): two computers

- Where: `backUpHeldCloud` with `mayRelease`, and the platform lock, which one machine holds for itself.
- Sequence: computer A holds the cloud and waits for its backup. Computer B starts an update, sees the held cloud, finds or makes a backup, and moves on. A's backup fails. The database does not yet hold the upgrade, so A clears the flag and says "The cloud is back in service." B goes on to the migration.
- Harm: members' requests then meet a renamed schema and get server errors without the "upgrading" answer, until B's install ends. Data stays whole.
- Recommendation: clear the flag only when it still carries the time that this run set. The flag row holds `upgradingSince`, so the check needs no new state. The plan's risk list covers two admins for the bootstrap alone.

### Finding 8 (question, T9, traced): a first update that stopped before the flag

- Where: `wantsBackup` in `packages/cli/src/commands/cloud-upgrade.ts`, on a cloud from before release 1.
- The first install deploys code that cannot serve without the upgrade. A stop before the flag leaves the cloud without a flag. When backups then cannot be set up, the next update ends with "The upgrade did not start." Members meanwhile get refusals.
- Recommendation: take the resume path when `cloudServesWithoutUpgrade` answers no. The guide advises release 1 first, so the case is rare.

### Finding 9 (question, T4): the first of the two installs

- Where: `applyPlatform`, the install with `stopBeforeBreaking`.
- The install's error stands alone, because the cloud may hold its old code or its new one. The guide now limits its promise to the time after "The cloud is upgrading."

### Finding 10 (question, T4): the log of a backup that the operator passed over

- Where: `backUpHeldCloud`, the yes to the offer.
- The refused paths print the log's path. The yes path does not.

### Access and secrets

I compared each changed policy and grant with `docs/data-roles-and-permissions.md`, section "The move to the common data layout", and found no difference.

- The temporary policy's three sizes match `buildTempMoveObjectsPolicy`. Only the cleanup's size deletes, and only under `shared/`.
- Both per-user boundaries name `common-data/` in either template version, and `shared/` in version 1 alone.
- The schema rename carries each table's grants, and the integration test compares every grant before and after.
- The boundary of the User-Data-Owner keeps `shared/*` in its description. A new description replaces the policy, and `update --bootstrap` refuses a replacement. A comment now says so.

### Finding 6 (defect, documentation)

- Where: `operations/cloud-access.ts`, `object-keys.ts`, `digest-queries.ts` and `bootstrap-template.ts`.

## 4. Is the test coverage strong enough?

No changed test lost its check. The three gaps that review C-1 names stay open: a real cloud from before release 1, a real upgrade that stops partway, and the recovery of a deleted original.

I searched the parts that review C-1 skimmed with these scripts and patterns:

1. Each of the 178 changed test and test-support files against its version at the merge base, with the renames applied to the old text. 80 files differ by the renames alone.
2. Each `expect(...)` statement and each test title that changed beyond a rename, with white space ignored. The changed ones follow the template versions, the new newest migration, the moved refusal functions and the stricter version check.
3. The count of `skip`, `todo`, `only` and `fails` in each file. No count changed.
4. Old names in every test: `shared.`, `shared/`, `shared_`, `SCHEMA shared` and `shared-file`. The hits are baselines, stores from before the move, the move's and the cleanup's own tests, and an app address setting called "shared". No negative assertion checks an old name that nothing can produce any more.
5. Old names outside the tests: the quoted word `shared`, `shared-` before file, files, data, records, type or object, names that start with `sharedFile` or `SHARED_`, `shared/`, and the two metadata tables without `platform_`. The comments of finding 6 were the only wrong hits.
6. Prose that puts "shared" before schema, prefix, table, folder or bucket, in `packages`, `apps` and `docs`. No hit.
7. References to the two deleted scripts. Only `pipeline/` names them.
8. Each stored column that can hold a file key, against the rewrite lists of both migrations. Every column is in a list.
9. `packages/admin-installer/scripts/` and `scripts/upgrade-app.sh`, read in full. The clearing script is finding 3. `upgrade-app.sh` reads `platform_app_registry`, and the teardown script covers the old and the new names on purpose.

## 5. Is it as simple as it can be?

No concerns. The stored names live in one module, and its guard test fails on an old name.

## 6. Do the scenarios hold up?

`pnpm check:scenarios` reports 2006 scenarios and no error. New: CLOUD-SETUP-238 (a step that stops says that the cloud stays upgrading) and CLI-041 (a line typed before a question does not answer it). CLOUD-SETUP-235 gained two tests and a longer note. Each requirement of release 2 that a person can observe names a scenario. R38, R39, R41 and R66 name none in `requirements.md`: MIGRATE-023 and MIGRATE-024 cover R38 and R39, MIGRATE-032 covers R66, and R41 is internal.

## Earlier findings

Every finding is resolved, confirmed in the code and its tests at cdae970f.

| Review                                | Findings        | Result                                                                                                                                                                                        |
| ------------------------------------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `review-c-1.md`                       | 1 to 5          | Fixed in 14854e93, fa251ce5, f9ffef9f and eff0b993                                                                                                                                            |
| `review-c-1.md`                       | 6, 7            | Built as F53 option 1 (daa45b32) and F54 option 1 (c5f3a7dc), both Provisional. Findings 1, 2 and 5 of this review complete F54                                                               |
| `review-c-1.md`                       | 8               | The guide advises release 1 first                                                                                                                                                             |
| `early-review-c.md`                   | 1 to 6, 8 to 10 | Fixed as the coordinator ruled on 2026-12-11 18:42. I read the five tests of finding 10, and each now checks its name                                                                         |
| `early-review-c.md`                   | 7               | Ruled: no return to release 1. A full disk names its remedy                                                                                                                                   |
| `coord/evidence-295c/lens-trial-1.md` | 1 to 5          | Fixed: the health answer names the upgrade, the backup must date from the hold, a resumed update never releases, the bootstrap update names an unread state, and the guide has the apps' step |

## Fixed

1. Finding 1, 95feae6f. An unanswered release stops the update with the reason and the command. This is a change of logic.
2. Finding 4, fa3acc53. Each step after the hold adds "The cloud stays upgrading. Run `starkeep update --platform` again." to its error. Where: `upgradeStep` in `cloud-upgrade.ts`.
3. Finding 2, 9e53e574. A failed setup of backups on a held cloud becomes a warning, and the backup that follows leads to the offer. This is a change of logic.
4. Finding 5, a2ebe02b. Each question first drops what the terminal already holds. This is a change of logic, and it applies to every question of the CLI.
5. Finding 6, 10ad8e2d.
6. Finding 3, 9d056f8b. The script stops before any deletion and names `starkeep update --platform`. This is a change of logic in a maintenance script.

## Declined

- **Old names that stay on purpose.** The teardown's old names remove old stacks, and the signing key's comments in Pulumi are properties of live cloud resources that no operator reads in Starkeep.

## Resolution of findings 7 to 10

The coordinator ruled on 2026-12-12, and `pipeline/sta-295/decisions.md` holds the rulings in the entry "the coordinator's rulings on findings 7 to 10 of review C-2". The implementer (`impl-295c4`) fixed all four, and no ticket was needed.

- Finding 7: CLOUD-SETUP-239.
- Finding 8: MIGRATE-033.
- Finding 9: MIGRATE-034. The message names the state when the cloud's health names a missing upgrade.
- Finding 10: CLOUD-SETUP-235.

## For the user

Nothing needs the owner. Findings 7 to 10 wait for the coordinator's ruling. I recommend a fix of finding 7 before release 2, because the check is small, and tickets for the others.

## Tests

All runs used 2 workers where the tier takes workers, and the code of 9d056f8b. The later commits hold scenario marks alone.

| Tier        | Commit   | Passed/failed/skipped |
| ----------- | -------- | --------------------- |
| Unit        | 9d056f8b | 6663/0/0              |
| Integration | c21a5a7f | 1124/0/0              |
| Browser     | bbc0e97e | 386/0/1               |
| Tier 2      | f2dcc680 | 45/0/0                |

Lint, the type check and the format check passed on 9d056f8b, and so did hosted run 48934865877. This step ran nothing against AWS.

## New and changed user-visible strings

| String                                                                                                   | Words | Since                                |
| -------------------------------------------------------------------------------------------------------- | ----- | ------------------------------------ |
| "Continue without a backup?"                                                                             | 4     | c5f3a7dc                             |
| "At a terminal and without --yes, the update offers to continue without a backup."                       | 14    | c5f3a7dc                             |
| "The cloud stays upgrading. Run `starkeep update --platform` again."                                     | 9     | fa3acc53, on more paths              |
| "Once the update has said "The cloud is upgrading.", an update that stops says one of two things."       | 18    | fa3acc53, guide                      |
| "The cloud database needs an upgrade before this checkout can use it. Run `starkeep update --platform`." | 16    | 9d056f8b, now in the clearing script |

Each string follows the copy rule of the profile: short, with the state first and the command second. `review-c-1.md` lists the earlier strings.
