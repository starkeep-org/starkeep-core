# STA-295 Versioned migrations, and renaming shared data to common data

- ID: STA-295
- Short name: Versioned migrations and common data
- Ticket: STA-295
- Size: large, in three slices: PR A versioning foundation (release 1), PR B code/docs/package rename with stored names unchanged, PR C breaking migration and prefix move (release 2)
- Order: 3
- Step: 2 finished (requirements and scenarios)
- Next: step 3, planner for PR A, with the plan's verification probes (DSQL `SET SCHEMA` and `ALTER SCHEMA ... RENAME`, the per-transaction row limit, AWS Backup for DSQL, the key audit, the multipart abort). Owner questions F44 to F47 are Provisional; PR A proceeds on their recommendations.
- Blocked by: —
- PR: —
- IDs: SYNC-075…099, LDS-142…169, CLOUD-SETUP-211…239, CLI-041…059, SHARED-215…239, APP-DATA-161…179, MIGRATE-001…099 (new prefix, if a new scenario file is needed), F44…59
- Updated: 2026-12-07 19:38

## Request

Add /Users/amkoller/projects/starkeep/plan-common-data-rename-and-versioning-2026-12-07.md to set of work to do

## Intake notes

- The owner's plan (~/projects/starkeep/plan-common-data-rename-and-versioning-2026-12-07.md) holds the design and the owner's ten decisions of 2026-12-07 (section "Decisions"). Requirements and the pipeline plan follow it; a departure from a decision is an owner question.
- Area: `packages/storage-sqlite`, `apps/local-data-server`, the cloud data server and its DSQL schema, `packages/protocol-primitives` (sync protocol version, object keys), the bootstrap stack and its IAM boundaries, `starkeep update` in the CLI, admin-web's Data Server card, `@starkeep/shared-space-api`, docs and scenarios. PR C also touches starkeep-apps (Photos mobile).
- Collisions: core #254 (STA-95 PR 9: browser sync, shared-record routes, `shared-data.md` scenarios) and STA-148 (`starkeep update`, bootstrap, CLI cost commands). Spec and plan go ahead now; PR A's code starts after both merge or plans on their result. PR B renames across the whole tree and waits for every open PR in core to merge.
- The plan's section "Verification needed before building" runs in step 3 as probes (DSQL `SET SCHEMA`, row limits, AWS Backup, the key audit, multipart abort). A probe that creates uniquely named objects and deletes them needs no lock.

## Step 1 and 2 notes

- Requirements: `pipeline/sta-295/requirements.md`, R1 to R50 in slices PR A (R1 to R31, with a dependent starkeep-apps change PR A-apps), PR B (R32 to R37) and PR C (R38 to R50, with PR C-apps).
- Scenarios: new file `scenarios/data-upgrades.md` (MIGRATE-001 to MIGRATE-024); SYNC-075 to SYNC-088 in `scenarios/sync.md`; CLOUD-SETUP-211 to CLOUD-SETUP-227 in `scenarios/cloud-setup.md`; SHARED-215 to SHARED-217 in `scenarios/shared-data.md`. LDS, CLI and APP-DATA ranges stay unused. PR C's scenarios merge with PR A unless the planner moves them.
- Owner questions: F44 to F47, all Provisional. F48 to F59 stay free.
- Decisions: 11 entries in `decisions.md`.
