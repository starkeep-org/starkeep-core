# STA-295 Versioned migrations, and renaming shared data to common data

- ID: STA-295
- Short name: Versioned migrations and common data
- Ticket: STA-295
- Size: large, in four slices: PR A versioning foundation (release 1), PR B code/docs/package rename with stored names unchanged, PR C breaking migration and prefix move (release 2), PR D one schema for every app's own tables (release 2, STA-296 folded in on 2026-12-07)
- Order: 3
- Operator: amkoller
- Step: review 4 of rework 4 done (`review-4.md`): four fixes, design findings L to O handed over
- Next: step 7 (shipper: rerun tiers) on both prefixes.
- Blocked by: none for PR A. PR C waited for STA-309, which merged as core #273.
- PR: #282 (draft), https://github.com/starkeep-org/starkeep-core/pull/282
- IDs: SYNC-075…099, LDS-142…169, CLOUD-SETUP-211…239, CLI-041…059, SHARED-215…239, APP-DATA-161…179, MIGRATE-001…099 (new prefix, if a new scenario file is needed), F44…59
- Updated: 2026-12-10 02:52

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

## Review 4 notes

- Review 4 (`review-4.md`) covered rework 4 only. History: 23bf482a folded into the rework commit (now db05afe9), and its `state.md` timestamp into the decision commit (now 68fbbbe1). `git diff 23bf482a 68fbbbe1` is empty. Force-pushed with lease.
- Fixes: 95c62ddc (gone cluster only on the cluster's own lookup), 711fd8c5 (detach on every path), 64d2f05f (a lasting refusal names install-ddl, not an expired sign-in), and 4003f7fc (CLOUD-SETUP-081's test citation).
- Design findings L to O wait for the implementer; none blocks step 7.
- Unit 1227/0/0 and integration 43/0/0 for admin-installer on 4003f7fc.
