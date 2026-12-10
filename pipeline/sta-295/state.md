# STA-295 Versioned migrations, and renaming shared data to common data

- ID: STA-295
- Short name: Versioned migrations and common data
- Ticket: STA-295
- Size: large, in four slices: PR A versioning foundation (release 1), PR B code/docs/package rename with stored names unchanged, PR C breaking migration and prefix move (release 2), PR D one schema for every app's own tables (release 2, STA-296 folded in on 2026-12-07)
- Order: 3
- Operator: amkoller
- Step: 7 review 3 done (`rev3-295a`, `review-3.md`: five fixed, design findings I to K)
- Next: step 4 rework 3 on review 3's design findings I to K (I and K are scenario wording and copy; J can wait for PR C), then the shipper's tiers.
- Blocked by: none for PR A. PR C waited for STA-309, which merged as core #273.
- PR: #282 (draft), https://github.com/starkeep-org/starkeep-core/pull/282
- IDs: SYNC-075…099, LDS-142…169, CLOUD-SETUP-211…239, CLI-041…059, SHARED-215…239, APP-DATA-161…179, MIGRATE-001…099 (new prefix, if a new scenario file is needed), F44…59
- Updated: 2026-12-10 06:27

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
