Reviewed head: 50cba65b35b82b171a1e97656227eae123719377

# STA-295 release 2: review D-3 (Reviewer C, step 6)

Reviewer: revC-295d, 2026-12-12. Scope: `3f231189..50cba65b` of PR #288, the six commits of Reviewer B. "Observed" means that a run showed it.

## Problems found

Two findings: one medium for the coordinator, one low and fixed.

1. **Medium, design finding.** When a table returns during the move, the update's message names the table that holds the app's rows, not the empty one to drop. The upgrade guide does not mention the case.
2. **Low, fixed.** The comment of `whyNotDisposable` named made-up schemas as its only purpose, and did not say what a call without the database checks.

## The three points of extra attention

1. **The guard of the upgrade journey (d0be91a7) holds.** Observed: with a temporary home folder and unusable AWS credentials, the prefix `madeupprefix` and the prefix of a made-up deployment each stopped the journey with the guard's message. All 23 steps were skipped, and no run state, lock or temporary folder stayed. The missing check of the cluster's tags and protection does not matter. The journey reads its endpoint from the run state that this computer's harness wrote for the prefix, and its first step requires release 1's ledger and layout before any change to the cloud. The full-database suite needs the stronger check, because its first step writes schemas and roles as `admin`.
2. **The check for `DELETE` (bd471b1a) can fail, for an app and for Drive.** Observed on PGlite with the install's own names and grants, for `probe` and `starkeep-drive`: no right is missing at first, and both tables are named after a `REVOKE DELETE`. The check has not run on Aurora DSQL yet. The upgrade journey will run it.
3. **The decline of finding 5 in `review-d-2.md` holds for the automatic drop, and not for the operator's message.** Finding 1 holds the detail.

## 1. Are these the right problems?

No concerns. Each commit answers a finding of `review-d-2.md`.

## 2. Are these the right solutions?

**Finding 1, design finding, observed on PGlite.** An install from an older checkout creates the empty table `albums` of the app `photos` again while the move runs. Two states follow, and each makes every later run fail:

| When the table returns                                       | Message of every later run                 | Table with the rows         | Empty table               |
| ------------------------------------------------------------ | ------------------------------------------ | --------------------------- | ------------------------- |
| After its move                                               | `relation "photos__albums" already exists` | `app_data.photos__albums`   | `app_data.photos$_albums` |
| Between its first rename and its move, and the run then dies | `relation "photos$_albums" already exists` | `app_photos.photos$_albums` | `app_photos.albums`       |

In both states, the message names the table that holds the rows. An operator who drops the named table deletes the app's data, and only the update's backup still holds it. The way out in `review-d-2.md`, a drop of `app_data."photos$_a"`, fits the first state alone. In the second state, the same short name belongs to the full table. Dropping the empty table let the next run finish in both states, with every row kept.

The case stays rare. Traced: on a cloud from release 1, the install must outlast the whole of `0002_common_data`. Traced: on a cloud that PR C's code upgraded, no renamed schema stops the older install, so the window is the whole of `0003_app_data`. The plan releases neither PR alone, so only a cloud deployed from a checkout between the two merges has that longer window.

Smallest fix:

- Before each of the two renames in `packages/admin-installer/src/dsql-migrations/gather-app-tables.ts` (`emptySchema` and `nameTable`), check whether the new name is taken. If so, stop with a message that names both tables and says which one has no rows, such as `the app photos has two tables albums. Drop app_photos.albums, which has no rows, and run the update again`. `SELECT EXISTS (SELECT 1 FROM …)` answers the question without a count. When both tables hold rows, the message says so and names neither for a drop.
- Add one paragraph to `docs/upgrading-to-common-data.md`, section "1. Update the platform". It says to run no app install from another checkout during the update, and it points to the `psql` commands in `docs/restoring-a-backup.md`, section "3. Read the rows from the new cluster", for the drop on the cloud's own database.
- Test both states of the table above on PGlite, and state the message in a scenario of `scenarios/data-upgrades.md`.

Alternatives: the guide alone, which leaves the message pointing at the wrong table; an automatic drop of the empty table, which adds a deletion to a migration of stored rows. I agree with Reviewer B that the second risk is larger. The fix changes a message and no stored data, so the cloud runs on this head keep their value.

## 3. Is the design sound?

No concerns. ba2547ad states the two differences of the catalog correctly, and `createMissingIndexes` and `renameIndex` are the only reads of `indkey` in the product. `cloudAppTablesFrom` is the only read of `relacl`, and it looks for the right to insert alone.

## 4. Is the test coverage strong enough?

No concerns beyond the test that finding 1 asks for. The new assertions in `full-database.unit.test.ts` compare whole results.

## 5. Is it as simple as it can be?

No concerns.

## 6. Do the scenarios hold up?

No concerns. The checker reports 0 errors. APP-DATA-162 uses the current name, and no scenario or document still says "shared type".

## Fixed

1. **Finding 2, 9b78bd08.** The comment names the purpose of both suites and the reach of a call without the database. No logic changed.

## Declined

None.

## For the coordinator

Finding 1, for the implementer. No owner question is new, so the next free number stays F57.

## Runs

- 9b78bd08: `full-database.unit.test.ts` 3/0/0, typecheck and lint of `e2e-aws` pass. The scenario checker and the format check of the changed files pass.
- The observations above come from scratch scripts on PGlite and from two refused runs of the journey. No run reached AWS.
