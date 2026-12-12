# STA-295 Versioned migrations, and renaming shared data to common data

- ID: STA-295
- Short name: Versioned migrations and common data
- Ticket: STA-295
- Size: large, in four slices: PR A versioning foundation (release 1), PR B code/docs/package rename with stored names unchanged, PR C breaking migration and prefix move (release 2), PR D one schema for every app's own tables (release 2, STA-296 folded in on 2026-12-07)
- Order: 3
- Operator: amkoller
- Step: 7 for release 2, PR C (plan `pipeline/sta-295/plan-release-2.md`); Reviewers B and C are done (`pipeline/sta-295/review-c-2.md`, `pipeline/sta-295/review-c-3.md`)
- Next: the owner answers F53, F54 and F55. The cloud runs of release 2 passed on PR D's head. Then PR C and PR D merge one right after the other.
- Blocked by: nothing. Core #285 merged on 2026-12-11, and the branch sits on main 05cefbdd (#287) since the rebase of 2026-12-11.
- PR: PR C is draft #286, https://github.com/starkeep-org/starkeep-core/pull/286; PR A was #282 (merged 2026-12-10)
- PR B branch: `feat/sta-295-common-data-rename`, from main b0194a72; plan `pipeline/sta-295/plan-pr-b.md`; draft PR #283, https://github.com/starkeep-org/starkeep-core/pull/283
- IDs: SYNC-075…099, LDS-142…169, CLOUD-SETUP-211…239 and CLOUD-SETUP-270…279, CLI-041…059, SHARED-215…239, APP-DATA-161…179, MIGRATE-001…099 (new prefix, if a new scenario file is needed), F44…59. Release 2 uses MIGRATE-030 to MIGRATE-034, SYNC-089, CLOUD-SETUP-231 to CLOUD-SETUP-239 (the first range is full), CLOUD-SETUP-270, CLI-041, SHARED-218 and SHARED-219 so far.
- Updated: 2026-12-12 05:37

## PR D

- Branch `feat/sta-295-release-2-app-data`, worktree `starkeep-core-sta-295-d`, stacked on PR C's 427912e8. Plan: `plan-release-2.md`, section "PR D: one schema for app tables (R51 to R57)", steps D-0 to D-5.
- Step: 7, the upgrade journey passed on this head's code. The extended run passed on 50cba65b (182/0/30). The custom-domain suite passed on 11f02027 (40/0/0). Next: the owner's answers to F53, F54, F55 and F56. Section "What stays open after both runs" of `plan-release-2.md` names the points that no cloud run showed. Updated: 2026-12-12 05:37.
- IDs used: APP-DATA-161 to APP-DATA-165, MIGRATE-025, MIGRATE-026, MIGRATE-035 to MIGRATE-037, F56. The next free owner question is F57. Repository questions: Q67…71, of which Q67 is used.
- 2026-12-12 step 7 (`ship-295-domain`): the custom-domain suite passed 40/0/0 on 11f02027 in 42 minutes, on `sktest95` and the test zone `e2e.starkeep.app`. It is the first run of CLOUD-RUN-080 with the `/common-data/` links. The suite ran with `STARKEEP_AWS_TEARDOWN=apps`, so it deleted the cloud data server with a domain attached, and it left no record and no certificate. The parent zone's records are the same before and after the run. `sktest95` is torn down. Its 8 database backups stay until they expire, the last on 2027-01-11. The live deployment's health answered 200 afterwards.
- 2026-12-12 step 7 (`ship-295d-full`): unit 6701/0/0 and integration 1169/0/0 on 58f733bb. The upgrade journey from a fresh release 1 on `sktest95` passed 23/0/0 in 25 minutes on 2f202d21, which adds marks alone to 58f733bb. It is the first run on Aurora DSQL of the stop on purpose, the app's role through its IAM role, the install over moved tables, the reinstall over kept rows, the check of the right to delete, and the catalog read for a second table. No fix was needed. The hosted checks passed on 2f202d21, tier 2 included. Release 1's own journey before it ended 168/0/1. The cloud data server's functions logged 0 lines with OC001 and 0 at level ERROR since the journey began (STA-380). They logged 15 refusals 28000 of Probe's role after Probe's installs and uninstalls, and the retry recovered from all but one. That one was a sync request of the test computer, which came for Probe after its uninstall and got a 403. `sktest95` stays up on release 2. Owner questions: none.
- 2026-12-12 step 6 (`fix-295d`): finding 1 of `review-d-3.md`. The move stops before it renames a table to a name that a second one has, and says which of the two has no rows (MIGRATE-037). A normal run gains one catalog read for each table, and its other statements are the same (`decisions.md`). Affected files only: `cloud-app-data-migration`, `cloud-app-data` and `dsql-migrations` 68/0/0, `full-database.unit` 3/0/0, `stored-names` 5/0/0. The full tiers and the cloud have not run on this change. Owner questions: none.
- 2026-12-12 step 6 (`revC-295d`): review of 3f231189..50cba65b, two findings. One comment is fixed, and no logic changed. Finding 1 is a design finding: the message about a table that returned during the move names the table with the rows.
- 2026-12-12 step 6 (`revB-295d`): review of 3f231189, six findings, four fixed and two declined. No product code changed but one comment. The changed checks are bd471b1a (both cloud suites) and d0be91a7 (the upgrade journey). On d0be91a7: unit 6701/0/0, integration 1162/0/0, tier 2 45/0/0. The full-database suite passed on `sktest95`, 7/0/0 on 3f231189. Owner questions: none, so the next free number stays F57.
- 2026-12-12 step 4 (`impl-295d`): finding 7 of `review-d-1.md`, and a stop of an upgrade on purpose. The upgrade journey gains five steps, and the suite `e2e-aws/src/full-database.test.ts` upgrades a database with ten schemas. Both stop an update and let the next one finish. No product code changed. The cloud steps are type-checked alone, the new suite's SQL ran on PGlite, and nothing ran on Aurora DSQL. The branch holds PR C's records up to b1fcfb6c by a merge. Unit 6701/0/0 on 560c9065; integration, browser and tier 2 did not run locally after this change.
- 2026-12-12 step 5 (`revA-295d`): review of 73964bc1, ten findings, six fixed, two for the coordinator, two declined. Changes of logic: 02d44387 and d081e57a. Unit 6695/0/0 and integration 1162/0/0 on fd8ac735. Nothing ran on Aurora DSQL.
- 2026-12-12 D-0: the scenarios sit in `scenarios/app-data.md` and `scenarios/data-upgrades.md`.
- 2026-12-12 D-1 to D-5: the names, the grants, the migration `0003_app_data`, the install's and the update's refusals, the docs and the cloud test. No run has met Aurora DSQL yet.
- 2026-12-12 local tiers on 968e7c08 with `pnpm scenario-marks`: unit 6690/0/0, integration 1159/0/0, e2e (tier 2) 45/0/0. Draft PR #288, https://github.com/starkeep-org/starkeep-core/pull/288. No browser or AWS run followed this change.

## Release 2 notes

- 2026-12-12 step 7 (`ship-295c`): the upgrade journey from a fresh release 1 on sktest95 passed on 427912e8, 17/0/0 in 17 minutes. Release 1's own journey before it ended 126/1/1 on the known STA-337, and the stack was a whole release 1. Setting and clearing the maintenance flag ran on Aurora DSQL; taking it over did not, because the suite offers no way to stop an upgrade. `pipeline/sta-295/handoff/7.md` holds the runs and what such a test needs. sktest95 stays up on release 2, and sktest is torn down.
- 2026-12-12 step 6 (`revC-295c`): review of cdae970f..77413a43, three findings, two fixed and one design finding. Changes of logic: 0512db54 and 862dc301. New: CLOUD-SETUP-270. Unit 6675/0/0 and integration 1126/0/0 on 5ead61da. Owner questions: none, so the next free number stays F55.
- 2026-12-12 step 6 (`impl-295c4`): findings 7 to 10 of `review-c-2.md`, in 0ae6562c. An update ends only its own hold (CLOUD-SETUP-239), resumes a cloud that is down without a flag (MIGRATE-033), says when a failed first install leaves the cloud upgrading (MIGRATE-034), and names the log after a yes (CLOUD-SETUP-235). Unit 6673/0/0 on 68d1539f, integration 1125/0/0 on 81d12eb8, the same code. The flag's new statements ran on PGlite, not yet on Aurora DSQL. No browser, tier 2 or AWS run followed this change locally.
- 2026-12-12 step 6 (`revB-295c`): review of cdae970f, ten findings, six fixed and four design findings. Changes of logic: 95feae6f, 9e53e574, a2ebe02b and 9d056f8b. New: CLOUD-SETUP-238 and CLI-041. Unit 6663/0/0 on 9d056f8b, and on the same code integration 1124/0/0, browser 386/0/1 and tier 2 45/0/0. Owner questions: none, so the next free number stays F55.
- 2026-12-11 step 5 (`impl-295c4`): findings 6 to 8 of `review-c-1.md`. The cleanup copies every old file that a record names, the Trash included (daa45b32, F53). A held cloud can upgrade without a backup after a person's yes (c5f3a7dc, F54). The guide advises release 1 first (f36d4442). New: SHARED-219 and CLOUD-SETUP-235 to CLOUD-SETUP-237. Unit 6654/0/0 on f36d4442, integration 1123/0/0 on bb47c0cd, the same code. No browser, tier 2 or AWS run followed these changes locally. The next free question number is F55.
- 2026-12-11 step 5 (`revA-295c`): review of 28d11f31, eight findings, five fixed. One change of logic: a held cloud always gets the install (14854e93). F53 is open, and the next free number is F54. Unit 6643/0/0 on f9ffef9f, integration 1123/0/0 on the same code.
- 2026-12-11 step 4, C-15 (`impl-295c4`): run 12 (0302c7e0) passed whole from release 1 on a fresh sktest95, 17/0/0 in 17 minutes. Run 10 (532a7bb7) had upgraded a fresh stack and stopped on the suite's own expired upload URL, and run 11 continued it for SHARED-215 to SHARED-217. The stack stays up on release 2. The live deployment's health answered 200 afterwards.
- 2026-12-11 step 4, fixes of the second early review (`impl-295c4`): `coord/evidence-295c/lens-trial-1.md`, findings 1 to 4 in code and finding 5 in `docs/upgrading-to-common-data.md`. Every finding's test failed first. The cloud's health gained `databaseUpgrade`. Unit, 2 workers, on this commit's sources: cli 460/0/0, operator 162/0/0, admin-installer 1279/0/0, cloud data server 842/0/0.
- 2026-12-11 step 4, C-15 (`impl-295c4`): four runs on sktest95 stopped before the migration. Runs 1 (2ea51151), 2 (32b44049) and 3 (fc859fc8) stopped in the suite's seed, by the suite's own defects: an unknown file type, a public link by an app without approval, and a link to an original. Run 4 (18d38557) passed the seed and stopped at the refused backup: the cloud returned to service, and the CLI's message ran into the log's path (fixed in the next commit).
- 2026-12-11 step 4, C-15 (`impl-295c4`): run 5 (c205e064) upgraded the stack without an error and stopped on a DNS lookup that failed on the test machine. Continued runs on the same stack passed every later step but SHARED-216, whose link run 5 took with it: 324 records opened after the update and again after the cleanup. Two runs between them stopped on defects that are older than this feature (`handoff/4.md`). The stack then went down, and release 1's journey installed it again, 89/0/1.
- 2026-12-11 step 4 (`impl-295c4`): local tiers with `pnpm scenario-marks`: unit 6642/0/0 on c5a981ba, integration 1123/0/0 on b85b64cc, browser 386/0/1 on 873b7c4e, tier 2 45/0/0 on c72a4105. Only tests, docs and process files changed after c205e064.
- 2026-12-11 step 4 (`impl-295c4`): S3 accepted the rule `starkeep-expire-old-layout` on a throwaway versioned bucket in us-west-2, and a deleted file came back by its version ID. The bucket is gone.
- 2026-12-11 step 4, C-14 (`impl-295c3`): earlier steps updated every test of `release-2-inventory.md`, which the guard of C-13 shows, so this step changes wording alone.
- 2026-12-11 step 4, C-13 (`impl-295c3`): the stored-names guard, and the two scripts are gone. protocol-primitives unit 429/0/0. An old name put into a source file made the guard fail.
- 2026-12-11 step 4, C-12 (`impl-295c3`): the job dispatcher starts nothing while the cloud is held. Tests on C-12's tree with 2 workers: cloud data server unit 842/0/0, integration 168/0/0.
- 2026-12-11 step 4, C-10 (`impl-295c3`): `starkeep update --cleanup`, the 30-day expiry of deleted `shared/` files (option 3 of F52) and the bootstrap version after a cleanup. Tests on C-10's tree with 2 workers, unit: aws-bootstrap 100/0/0, cli 446/0/0, operator 162/0/0, admin-installer 1279/0/0. Integration: cli 150/0/0, admin-installer 60/0/0.
- 2026-12-11 step 4, the early review's fixes and C-11 (`impl-295c3`): cleanup (bc6cbbea), version gate (191838ab), safety copy and write lock (7ee223c6, 5015a1e8), archive copies (1261ac52), leftover policy (34ef87f8), and sync version 2. Tests on C-11's tree, unit: protocol-primitives 427/0/0, sync-engine 616/0/0, storage-sqlite 331/0/0, local-data-server 69/0/0, cloud data server 842/0/0, app-client 464/0/0, cli 431/0/0, admin-installer 1278/0/0, iam-permission-tests 149/0/0. Integration: sync-engine 33/0/0, testkit 18/0/0, cloud data server 164/0/0, local-data-server 457/0/0 (before 5015a1e8; `data-upgrades.test.ts` passed 8/0/0 on it), admin-installer 60/0/0. Browser: app-client 138/0/0. The exchange-round model runs in hosted CI only, because this machine holds no TLC. Hosted run 48900742108 on 7ee223c6: the lint job failed on the `process` global in `node-copies.ts`, which 5015a1e8 removes.
- 2026-12-11 step 4, C-9 (`impl-295c3`): the update's flow. Tests on C-9's tree with 2 workers, unit: cli 431/0/0, operator 162/0/0, admin-installer 1270/0/0, admin-web 682/0/0. Integration: cli 150/0/0, admin-installer 59/0/0, admin-web 89/0/0.
- The coordinator's two fixes are in: the store copy (ba64bd82) and the sync version gate (3640cf9c). Tests on the gate's tree, unit: sync-engine 616/0/0, local-data-server 69/0/0. Integration: sync-engine 32/0/0, testkit 17/0/0, local-data-server 456/0/0. Hosted run 48896985294 on 3640cf9c: the process integration job failed 455/1/0, because the gate's first answer outlasted a fixed wait in `supervisor-lifecycle.test.ts`. 70f5d4c1 answers the check in that test and waits for the first request; the file then passed 6/0/0 three times.
- 2026-12-11 step 4, C-8 (`impl-295c3`): the operations `survey-old-layout`, `move-objects`, `clean-up-old-layout` and `refresh-app-roles`. Tests on C-8's tree with 2 workers, unit: admin-installer 1269/0/0, operator 160/0/0, iam-permission-tests 149/0/0. Integration: admin-installer 59/0/0.
- Hosted run 48894838200 on d1b3b04f: the unit job failed with all 682 admin-web tests passed, because `pinned-app-card.test.tsx` ended before its app's status poll. The test now waits for the app to run.
- 2026-12-11 step 4, third part (`impl-295c3`): C-7, with the index rename before it. The worst-case bootstrap template is 49,098 of 51,200 bytes. Tests on C-7's tree with 2 workers, unit: aws-bootstrap 100/0/0, admin-installer 1238/0/0, operator 160/0/0, cli 412/0/0, iam-permission-tests 149/0/0, e2e-aws 78/0/0; admin-web 681/1/0, and its failing file passed 38/0/0 after a fix to the new test. Integration: admin-installer 57/0/0, cli 150/0/0, admin-web 89/0/0.
- The owner answered F52 on 2026-12-11 with option 3, which C-10 built. The next free number is F53.
- 2026-12-11 step 4, second part (`impl-295c2`): C-4 (ff547892), C-5 (f840d3a5) and C-6 (182ec6f2) are pushed. The next agent starts C-7 with `handoff/4.md`.
- Tests on 182ec6f2 with 2 workers: `pnpm scenario-marks unit --workers 2` 6439/0/0 and `pnpm scenario-marks integration --workers 2` 1097/0/0. SHARED-215, SHARED-216, MIGRATE-024 and MIGRATE-031 pass. No local browser, tier 2, model or tier 3 run.
- 2026-12-11 step 4, first part (`impl-295c`): C-0 to C-3 are pushed on core #285's head 56fac5ba, and draft PR #286 is open. Decisions: 8 entries. Owner questions: none. The next agent starts with `handoff/4.md`.
- Tests of step 4 so far, with 2 workers: integration, `pnpm scenario-marks integration --workers 2` on b6f08db1: 1090/0/0. Unit, on C-3's working tree before its commit: 6428/4/0; all four failures were in admin-installer's `dsql-ddl.test.ts`, from a table name bound as a parameter. After the fix, admin-installer's unit suite gave 1228/0/0 on the tree that became b6f08db1. The other packages did not run again locally. Browser, tier 2, the exchange-round model and tier 3 did not run locally.
- 2026-12-11 step 3 (`plan-295cd`): plan `pipeline/sta-295/plan-release-2.md`, test and scenario inventory `pipeline/sta-295/release-2-inventory.md`. Requirements: problem 8 added; R4, R27, R38, R39, R40, R43, R44, R47 and R58 amended; R61 to R66 added. Scenarios in `scenarios-later.md`: five new (MIGRATE-030, SYNC-089, CLOUD-SETUP-231, CLOUD-SETUP-232, SHARED-218), CLOUD-SETUP-224 reworded, MIGRATE-028 waits for the first upgrade that drops changes. Decisions: 14 entries. Owner questions: none.
- Probes: an S3 copy probe on a throwaway bucket (deleted) confirmed checksum, tag and class behaviour and the multipart abort. Step C-1 ran the DSQL probe of default privileges on a second throwaway cluster (deleted) and confirmed assumptions A1 and A2.
- Dependency found: PR A-apps (Photos mobile's release-1 ledger, gate and banner) has no branch on starkeep-apps origin; PR C-apps stacks on it, and release 2 should go live after it reaches phones.

- 2026-12-11: coordinator opened `feat/sta-295-release-2` from main abc29f21 for PR C and PR D. The planner recommends whether they ship as one PR or two stacked PRs; the coordinator decides after the plan. STA-353 (push sync) waits for both to merge (owner, 2026-12-11).

## Request

Add /Users/amkoller/projects/starkeep/plan-common-data-rename-and-versioning-2026-12-07.md to set of work to do

## Intake notes

- The owner's plan (`starkeep-internal:plans/plan-common-data-rename-and-versioning-2026-12-07.md`) holds the design and the owner's ten decisions of 2026-12-07 (section "Decisions"). Requirements and the pipeline plan follow it; a departure from a decision is an owner question.
- Area: `packages/storage-sqlite`, `apps/local-data-server`, the cloud data server and its DSQL schema, `packages/protocol-primitives` (sync protocol version, object keys), the bootstrap stack and its IAM boundaries, `starkeep update` in the CLI, admin-web's Data Server card, `@starkeep/shared-space-api`, docs and scenarios. PR C also touches starkeep-apps (Photos mobile).
- Collisions: core #254 (STA-95 PR 9: browser sync, shared-record routes, `shared-data.md` scenarios) and STA-148 (`starkeep update`, bootstrap, CLI cost commands). Spec and plan go ahead now; PR A's code starts after both merge or plans on their result. PR B renames across the whole tree and waits for every open PR in core to merge.
- The plan's section "Verification needed before building" runs in step 3 as probes (DSQL `SET SCHEMA`, row limits, AWS Backup, the key audit, multipart abort). A probe that creates uniquely named objects and deletes them needs no lock.

## Step 1 and 2 notes

- Requirements: `pipeline/sta-295/requirements.md`, R1 to R50 in slices PR A (R1 to R31, with a dependent starkeep-apps change PR A-apps), PR B (R32 to R37) and PR C (R38 to R50, with PR C-apps).
- Scenarios: new file `scenarios/data-upgrades.md` (MIGRATE-001 to MIGRATE-024); SYNC-075 to SYNC-088 in `scenarios/sync.md`; CLOUD-SETUP-211 to CLOUD-SETUP-227 in `scenarios/cloud-setup.md`; SHARED-215 to SHARED-217 in `scenarios/shared-data.md`. LDS, CLI and APP-DATA ranges stay unused. PR C's scenarios merge with PR A unless the planner moves them.
- Owner questions: F44 to F47, all Provisional. F48 to F59 stay free.
- Decisions: 11 entries in `decisions.md`.

## Step 3 notes

- Plan: `pipeline/sta-295/plan.md`. Probes ran on a throwaway DSQL cluster and a throwaway CloudFormation stack in us-west-2, both deleted; results in the plan's section "Probes".
- Scenarios of PR C and PR D wait in `pipeline/sta-295/scenarios-later.md`, off this branch. PR A's six Photos-on-a-phone scenarios get `# Out of scope:` naming PR A-apps in step 4's first commit.
- Late requirement: STA-296 (DSQL's 10-schema limit) became PR D, with R51 to R57, APP-DATA-161 to APP-DATA-163, MIGRATE-025 and MIGRATE-026.
- Requirements changed: R4, R8, R10 (step kinds split, `copyTable` dropped), R19 (two sync routes), R25 (bootstrap output waits for PR C).
- Owner questions: F48 to F51 added, all Provisional. F52 to F59 stay free.
- Decisions: 10 entries added in step 3 (21 in total).

## Step 4 notes

- Rebased onto main 61e644c8 (core #254, STA-148's #271, STA-309's #273) on 2026-12-09. Conflicts only in `scenarios/README.md` and `scenarios/cloud-setup.md`, additions on both sides; both kept.
- The owner's answers of 2026-12-08 recorded in `requirements.md` and `plan.md`: F45's note and follow-up (R24, R58), F49's question (R59), F50's amendment (R60). F44 to F51 are all answered.
- Plan section "Collisions with open work", D11 and D12 rewritten against the merged code. Decisions: 5 entries added in step 4.
- Deviations from the plan, each with a decision entry: adopt creates missing baseline tables (D4); one `migrate` option object; the crash test uses a failing step; the cloud baseline keeps its guards; the cloud shape check covers the records table; batched cloud steps name their key; the early cloud migration runs before the sign-in clients; refusals use `REFUSED` and `INSTALL_FAILED`; the ledger statements are plain parameterised SQL.; the install prints the redeploy line after the database's line; `cloud domain` and `cloud cost report` also refuse while the flag is set; admin-web reads the sync wait from the local health and the state file through the daemon status route; admin-web's cloud list answers 409 for a database on other upgrades; the offline copy reports `update-required`, and the app's own "Reload" UI waits for PR A-apps.
- Tests at 2 workers on the last head: storage-sqlite unit 308 and browser 620 (2 skipped), sync-engine 644 (2 expected fail), cloud-data-server unit 835 plus 12 platform-state, admin-installer unit 1211, CLI unit 402, operator 157, admin-web unit 679, app-client unit 464 and browser 92 (chromium and firefox), local-data-server integration 454 (one fix to the credential test since), `pnpm check:scenarios:strict` 0 errors. Tier 2 and tier 3 not run.
- Reachability: the new privileged paths are the admin session's installer connection, which sets and clears `platform.maintenance`, and the install's early migration through the existing manager and app role chain. Both reach no user data; `docs/data-roles-and-permissions.md` records the grants.
- Rework after review 1 (2026-12-10): history rewritten so every commit passes CI alone (the browser-suite fix folded into the SQLite runner commit, the format fix into the cloud ledger commit; tree unchanged against a73198cc). Deviations, each with a decision entry: a cloud from before the ledger takes two installs before a breaking upgrade (plan D11); the platform-state cache keeps the last state after a failed read; "Update required" and "Reload" live in each app, with STA-345 for the browser apps (plan D13, step 17); a store from before the ledger "needs its first upgrade".
- Rework after review 2 (2026-12-10): the update chooses the first of two installs by whether the cloud's code reads the flag (its health reports `syncProtocolVersion`), as well as by an absent ledger; new scenario CLOUD-SETUP-230. Findings G and H are PR C's work, in plan section "Outline: PR C, the breaking migration and the prefix move" and in `scenarios-later.md`.

## Step 7 notes

- History: the browser-suite fix 01a0af52 folded into review 3's test commit (now 59cce870), and its `state.md` timestamp into the last commit. `git diff 01a0af52 4c495ce9` is empty. Force-pushed with lease.
- `starkeep update --platform` from this checkout on 4c495ce9, against sktest95 (cloud data server on 778d787b, health without `syncProtocolVersion`), exited 1 before any change:

```
Fetching …/starkeep-core-sta-295… is up to date with origin/feat/sta-295-versioned-migrations.
Checking the bootstrap stack for changes (preview only)… The stack already matches this template. Nothing to do.
Cloud data server: behind this checkout by 53 commit(s); runs 778d787b (feat/sta-309-database-backups).
Installing the cloud data server…
Upgrading the cloud database before the deploy…
error: unable to accept connection, access denied   (ensureRole, dsql-schema-init.ts, attempt 1 non-retryable)
AWS rejected the admin's sign-in as expired or invalid. Run `starkeep login --admin`, then run the command again.
```

- Defect (STA-295, d8612897): the install's early migration in `installCloudDataServer` (`packages/admin-installer/src/builtin-installs.ts`) connects as the DSQL `admin` through the manager and the cloud data server's app role. That role holds only `dsql:DbConnect` between installs; `dsql:DbConnectAdmin` comes from `temp-install-cloud-data-server`, which step 2 attaches after the early migration. DSQL therefore refuses every install on an existing cluster, so no existing cloud can take this build. The admin session was fresh: it refreshed at 06:56:41Z, seconds before the refusal.
- The refusal reads as an expired sign-in because main's `CREDENTIAL_FAILURE_SIGNATURES` lists DSQL's "access denied" text: STA-346.
- Tier 3 standard, `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_TEARDOWN=none STARKEEP_AWS_STACK_PREFIX=sktest95 pnpm scenario-marks aws` on 4c495ce9: 45/1/85. "installs cloud-data-server via the real CLI" fails on the same refusal. sktest95 stays as it was, on 778d787b, with no temporary policy attached.
- Tier 3 extended, `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest pnpm scenario-marks aws` on 4c495ce9 from a torn-down stack: 47/1/83. The cold install passed and created the cloud database at `0001_baseline` (review 2's single grant holds). The cost-report step's second install fails on the same refusal. The red run left sktest up: bootstrap and the cloud data server on 4c495ce9.
- Not reached: CLOUD-SETUP-211, CLOUD-SETUP-212, CLOUD-SETUP-228, CLOUD-SETUP-230, MIGRATE-004, MIGRATE-021, SYNC-081 and the rest of both journeys, the extended teardown included.

### Rerun after rework 4 (2026-12-10)

- `STARKEEP_DIR=~/.local/state/starkeep-e2e/sktest95 pnpm starkeep update --platform` from this checkout on 3ea1bc37, against sktest95 (cloud data server on 778d787b, no ledger), exited 1 at the deploy. The CLI's lines are verbatim; `[…]` marks Pulumi progress and repeated lines left out:

```
The checkout changed since its last install.
Installing Starkeep's dependencies (pnpm install)…
Fetching /Users/amkoller/projects/starkeep/starkeep-core-sta-295…
/Users/amkoller/projects/starkeep/starkeep-core-sta-295 is up to date with origin/feat/sta-295-versioned-migrations.
Checking the bootstrap stack for changes (preview only)…
Stack:           sktest95-bootstrap
Account:         026090522855
Region:          us-west-2
Deployment name: Starkeep e2e

Creating a change set…
The stack already matches this template. Nothing to do.
Cloud data server: behind this checkout by 64 commit(s); runs 778d787b (feat/sta-309-database-backups).
Starkeep cloud data server install
  Region : us-west-2
  Prefix : sktest95
  Account: 026090522855
Building the cloud data server bundle…
Checking the Pulumi state passphrase…
  The passphrase exists; leaving it as it is.
Installing the cloud data server…
Cloud database: recorded at 0001_baseline.
Redeploying the cloud data server. This takes 10 to 20 minutes.

code: -2
 stdout:
 stderr: Command failed with exit code 1: /Users/amkoller/.starkeep/pulumi/bin/pulumi up --yes --skip-preview --client=127.0.0.1:63612 --exec-kind auto.inline --stack sktest95-cloud-data-server --non-interactive
Updating (sktest95-cloud-data-server):
[…]
 ~  aws:s3:BucketV2 sktest95-files **updating failed** [diff: ~forceDestroy,objectLockEnabled]; error: 1 error occurred:
[…]
 ~  aws:dsql:Cluster sktest95-db updated (1s) [diff: ~deletionProtectionEnabled]
[…]
Diagnostics:
  aws:s3:BucketV2 (sktest95-files):
    error:   sdk-v2/provider2.go:574: sdk.helper_schema: putting S3 Bucket (sktest95-files-026090522855-us-west-2) object lock configuration: operation error S3: PutObjectLockConfiguration, https response error StatusCode: 409, RequestID: 4BAGJHMJ79G5232F, […] api error InvalidBucketState: Versioning must be 'Enabled' on the bucket to apply a Object Lock configurati
[…]
Resources:
    ~ 3 updated
    21 unchanged
    2 errored

Duration: 8s
[…]
The whole log: /Users/amkoller/.local/state/starkeep-e2e/sktest95/installs/cloud-data-server/output.log
```

- The early migration now works on an existing cluster. It connected as install-ddl, stamped the baseline ("Cloud database: recorded at 0001_baseline."), and detached `temp-install-ddl-cloud-data-server`: the install-ddl role held no inline policy afterwards.
- The deploy failed outside STA-295's code (STA-349). The e2e harness installs the cloud data server with `--ephemeral`, and `starkeep update --platform` installs without it, so Pulumi tried to turn on Object Lock on the unversioned test bucket. The partial apply turned on DSQL deletion protection and turned off `forceDestroy` on the billing bucket; the next tier 3 install, with `--ephemeral`, returned both. The run left `temp-install-cloud-data-server` attached, as main's install does after any failure, and the next install removed it.
- The two-install path did not run, and cannot run on release 1. The catalog holds only `0001_baseline`, which is additive, so the update takes one install with no flag, no hold and no "The cloud is back in service." line. CLOUD-SETUP-228's breaking leg, CLOUD-SETUP-230 and MIGRATE-021's producing path need an upgrade that changes stored data, which PR C brings; their tests stay at the unit and integration tiers. The Drive redeploy after the deploy was not reached, because of STA-349.
- Tier 3 standard, `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_TEARDOWN=none STARKEEP_AWS_STACK_PREFIX=sktest95 pnpm scenario-marks aws` on 3ea1bc37: 81/1/8. Every install step passed, the early migration's included ("Cloud database: current, 0001_baseline."). SITES-021's step failed on a 403 from the Pulumi state bucket during probe-site's reinstall, an IAM propagation race in the app install path, which STA-295 does not touch (STA-350). No earlier run's state log holds the error, and the step passed in every earlier green run.
- Tier 3 standard rerun, the same command on 02d781d4 (marks only since 3ea1bc37) against the warm stack: 168/0/1. sktest95 stays up on 3ea1bc37's code.
- Before the extended run, `scripts/teardown-bootstrap.sh --dry-run --prefix sktest --region us-west-2` listed only `sktest` resources, skipped sktest95's cluster `wfujjtl6xsh2ylqwb45ctdbn6q` and kept the live pools in us-east-2. The real teardown then removed sktest. Afterwards, the live API's `/health` answered 200, and the live and sktest95 clusters stayed ACTIVE.
- Tier 3 extended, `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest pnpm scenario-marks aws` on 3ea1bc37 from the torn-down stack, in a second worktree at the same commit: 169/0/0. The cold install, the lifecycle, the cost report's second install on the existing cluster and the teardown passed. sktest is down.
- Review 4's findings L and M became STA-347 and STA-348. Tier 3 covers finding O: the cloud data server's install on sktest95's existing cluster ran `installCloudDataServer`'s early migration as install-ddl in both runs.

## Review 4 notes

- Review 4 (`review-4.md`) covered rework 4 only. History: 23bf482a folded into the rework commit (now db05afe9), and its `state.md` timestamp into the decision commit (now 68fbbbe1). `git diff 23bf482a 68fbbbe1` is empty. Force-pushed with lease.
- Fixes: 95c62ddc (gone cluster only on the cluster's own lookup), 711fd8c5 (detach on every path), 64d2f05f (a lasting refusal names install-ddl, not an expired sign-in), and 4003f7fc (CLOUD-SETUP-081's test citation).
- Design findings L to O wait for the implementer; none blocks step 7.
- Unit 1227/0/0 and integration 43/0/0 for admin-installer on 4003f7fc.

## PR B step 3 notes

- Plan: `pipeline/sta-295/plan-pr-b.md`. The inventory counts "shared" on 4,029 lines in the tree's scope; about 1,800 lines in about 358 files carry the common-data sense, and the rest are stored names, deployed names, ordinary uses or `SHARED-` IDs, which stay.
- PR B merges only after the owner publishes release 1, and needs tier 1, browser, integration, tier 2, the exchange-round model, tier 3 standard on sktest95 and tier 3 extended on sktest.
- Owner actions after the merge: release the renamed packages, and `npm deprecate @starkeep/shared-space-api "Renamed to @starkeep/common-data-api"`.
- Decisions: 9 entries added. Owner questions: none.

## PR B step 4 notes

- Draft PR #283, rebased on main fc48a6a5 (release 1). Commits: the scenarios (8d1d123f), the package rename (ae2abb4b), the storage and sync names (7094ffda), the clients, servers, tools, suites and copy (f3a30881), the docs (c5ef6905), a fixture fix (4b88ba24), and the marks. The marks and run-log rows name the pre-rebase commits (head c58c6835, in the PR's force-push history); the rebase changed only package versions, CHANGELOGs and the consumed changesets. `@starkeep/common-data-api` starts at 0.11.0, the last `@starkeep/shared-space-api` version, and its minor changeset makes the first release 0.12.0. Plan steps 3 and 4, and 5 to 8, are joined (decision "commits joined").
- Local tiers: unit 6415/0/0 on ff102ca6; browser (chromium, firefox) 357/0/1 on 82e874d4; integration 1067/0/15 on a141aa05, where the local data server's `common-data-query.test.ts` failed to load on invalid fixture app ids, fixed in 425f143f and rerun 455/0/0 (`--filter @starkeep/local-data-server`); tier 2 45/0/0 on 29e22890; the exchange-round model, `WORKERS=2 ./check-all.sh` on c58c6835, 51 of 51 models as expected.
- Guards on the head: guard 1 lost only import paths, log and error messages, copy and comments, and kept every SQL text, key, path, resource name, Sid and function code; guard 2 shows one full-line `#` comment in the bootstrap template; guard 3 shows no removed ordinary use.
- The project's checker copy does not check test names. The implementer compared each `# Test:` title against its file at b0194a72 and at the head; the head has no new mismatch.
- Not run: tier 3 standard on sktest95 and tier 3 extended on sktest; the shipper runs both after the reviews, with the coordinator's locks. Their marks (Part B, the uninstall step and other renamed `aws` titles) read "not run yet" until then.
- starkeep-apps: draft PR starkeep-apps#90 (`feat/sta-295-common-data-rename`, the 27 links to `common-data.md`), ready to merge right after #283. The stacked branch `feat/sta-295-common-data-package` moves Photos mobile to `@starkeep/common-data-api`; it waits for the owner's release and needs `pnpm install` then.
- Owner actions after the merge: release the renamed packages, and `npm deprecate @starkeep/shared-space-api "Renamed to @starkeep/common-data-api"`.
- Decisions: 3 entries added. Owner questions: none.

## PR B step 5 notes

- Review: `pipeline/sta-295/review-b-1.md` (Reviewer A, on fb2862f3).
- Fixed: ea51abaa (two "Shared types" comments restored, R32), 43a7254c (two comments named the moved `shared-plan.ts`), 3875b919 (the changesets list only real exports; app-client takes a patch, because its browser node is internal).
- For the coordinator: A, the moved CHANGELOG keeps the heading `# @starkeep/shared-space-api`; B, the PR body's "Risk Areas" still lists app-client's exports as renamed.
- Guards 1 to 3 pass. starkeep-apps #90 changes links only, and every cited `SHARED-` ID exists in `common-data.md`.
- Checks on 3875b919: format, both scenario checks, changeset status, lint and typecheck (54/54), unit tests of admin-web 679/0/0, the local data server 66/0/0, the cloud data server 838/0/0.

## PR B step 6 notes

- Review: `pipeline/sta-295/review-b-2.md` (Reviewer B, on d654b361).
- Fixed: 1179afdf (nine comments and two local names in the cloud code still said "shared" for common data), 565f8084 (the reserved app paths' comment named a "common data broker"), 13ccb02e (`SECURITY.md`, `docs/system-design.md` and the scope paragraph of `scenarios/common-data.md`).
- Coordinator decisions applied: fb9cf470 heads the moved changelog with `# @starkeep/common-data-api` and a line about versions up to 0.11.0, with its decision entry; the PR body's "Risk Areas" no longer lists app-client, and names the storage adapters' `queryCommonData` instead.
- For the coordinator: C, three of the four R36 copy changes (the uninstall and delete-data dialogs, the delete-data summary) have no test that asserts their text.
- Checks on fb9cf470: lint and typecheck 15/15 for the four touched packages; unit tests admin-installer 1227/0/0, the cloud data server 838/0/0, aws-bootstrap 92/0/0, iam-permission-tests 127/0/0; `pnpm check:scenarios` 0 errors.

## PR B rework for review 2's finding C

- aa081ddf adds tests of the R36 copy: `apps/admin-web/__tests__/kept-app-data.test.tsx` › "an app whose data an uninstall kept > says the files Dice added to Drive stay, and other devices keep their copies" and "the uninstall dialog > says the app's own data stays, the files it added to Drive stay, and how to delete the data"; `packages/admin-installer/__tests__/operations/delete-app-data.test.ts` › "deletionSummary > lists the kept data, and says the deletion covers every account while the files the app added to Drive stay".
- APP-LIFE-138, APP-LIFE-160 and DRIVE-016 cite their tests. Unit tier on aa081ddf: 6418/0/0, 8 marks changed, all three scenarios passing.
- Decision "no third review for PR B" added.

## PR B step 7 notes

- Both tier 3 runs ran on f0ab2636, in parallel, from two worktrees at the same commit. Commits after f0ab2636 hold only marks and this file.
- Tier 3 standard, `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_TEARDOWN=none STARKEEP_AWS_STACK_PREFIX=sktest95 pnpm scenario-marks aws`, warm from 3ea1bc37: 168/0/1 in 54 minutes. The renamed Part B, uninstall and site titles got their marks back (5 marks).
- The cloud data server's Pulumi update on sktest95: 5 updated, 86 unchanged, nothing replaced, created or deleted. The 5 updates are the Lambda functions `origin-authorizer`, `session-authorizer`, `delegated-authorizer`, `api` and `dispatcher`, each with the diff `~code,lastModified,sourceCodeHash`. The bootstrap reported 91 unchanged. sktest95 stays up on f0ab2636's code.
- Tier 3 extended, `STARKEEP_AWS_TESTS=1 STARKEEP_AWS_STACK_PREFIX=sktest pnpm scenario-marks aws`, from a torn-down stack: 57/1/73 in 38 minutes. The bootstrap, the cold cloud data server install and the cost-report turns passed. "re-running a cloud install keeps the secret it created, and sync still validates" failed: the Drive reinstall crashed on an unhandled `error` event, "Connection terminated unexpectedly", on a DSQL client the installer held. PR B renames nothing on that path; STA-355 holds the defect.
- Before the rerun, `scripts/teardown-bootstrap.sh --dry-run --prefix sktest --region us-west-2` listed only sktest resources, skipped sktest95's cluster and kept the live pools in us-east-2.
- Tier 3 extended rerun, the same command against the warm red stack: 169/0/0 in 46 minutes, the lifecycle and the teardown included. sktest is down. Afterwards, the live API's `/health` answered 200, and sktest95's cluster stayed ACTIVE.
- CI on 8598e92f (the standard marks): every job green.
