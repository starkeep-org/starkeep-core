# STA-295 Versioned migrations, and renaming shared data to common data

- ID: STA-295
- Short name: Versioned migrations and common data
- Ticket: STA-295
- Size: large, in three slices: PR A versioning foundation (release 1), PR B code/docs/package rename with stored names unchanged, PR C breaking migration and prefix move (release 2)
- Order: 3
- Step: intake
- Next: step 1 and 2 (spec agent): requirements and scenarios for all three slices from the owner's plan, scenarios first for PR A
- Blocked by: —
- PR: —
- IDs: SYNC-075…099, LDS-142…169, CLOUD-SETUP-211…239, CLI-041…059, SHARED-215…239, APP-DATA-161…179, MIGRATE-001…099 (new prefix, if a new scenario file is needed), F44…59
- Updated: 2026-12-07 19:24

## Request

Add /Users/amkoller/projects/starkeep/plan-common-data-rename-and-versioning-2026-12-07.md to set of work to do

## Intake notes

- The owner's plan (~/projects/starkeep/plan-common-data-rename-and-versioning-2026-12-07.md) holds the design and the owner's ten decisions of 2026-12-07 (section "Decisions"). Requirements and the pipeline plan follow it; a departure from a decision is an owner question.
- Area: `packages/storage-sqlite`, `apps/local-data-server`, the cloud data server and its DSQL schema, `packages/protocol-primitives` (sync protocol version, object keys), the bootstrap stack and its IAM boundaries, `starkeep update` in the CLI, admin-web's Data Server card, `@starkeep/shared-space-api`, docs and scenarios. PR C also touches starkeep-apps (Photos mobile).
- Collisions: core #254 (STA-95 PR 9: browser sync, shared-record routes, `shared-data.md` scenarios) and STA-148 (`starkeep update`, bootstrap, CLI cost commands). Spec and plan go ahead now; PR A's code starts after both merge or plans on their result. PR B renames across the whole tree and waits for every open PR in core to merge.
- The plan's section "Verification needed before building" runs in step 3 as probes (DSQL `SET SCHEMA`, row limits, AWS Backup, the key audit, multipart abort). A probe that creates uniquely named objects and deletes them needs no lock.
