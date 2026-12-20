Process files: `starkeep-org/starkeep-internal`, folder `starkeep-core/`

For the system's high-level design — the major parts, how data is classified, and how it moves — see docs/system-design.md

For roles, permissions, and trust boundaries, see docs/data-roles-and-permissions.md

When reviewing code that touches a credential, a signing capability, a role assumption, or any privileged operation, run the reachability pass in starkeep-core/docs/reachability-review-requirement.md and include its table in the review.

Don't implement things that aren't needed now (or only because they're expected to be potentially needed in the future).

Released schemas change only through ledger migrations, because deployments hold data that people cannot throw away. Add a migration to `packages/storage-sqlite/src/migrations/local.ts` for a SQLite store, or a file to `packages/admin-installer/src/dsql-migrations/` with its catalog entry for the cloud database. Never edit a released table's DDL in place. A migration that renames or moves stored data is breaking: it needs the operator's `starkeep update --platform`, which asks first. See "Schema and sync versions" in docs/system-design.md.

Conversely, anything that does get implemented must be fully hooked up to the relevant system so we can actually test how it works. Implementing disconnected modules create an impression that more has been done than we thought and causes gotchas later.

When working with common or app-specific data, refer to the "How data is classified" section of docs/system-design.md.

Always write plans, designs, and other long-form output to a file. Never leave substantial detail only in chat — summarize in chat and link the file.

Use the Typescript LSP proactively as needed.
Use Kysely when writing new SQL or modifying existing SQL.

The Gherkin scenarios in `scenarios/` specify Starkeep's intended behavior from the user's point of view. These scenarios must be maintained as changes are made. Follow `scenarios/README.md` and the `write-scenarios` skill when writing or changing a scenario. Run each test tier through `run-tier.py` of the `test-changes` skill, which logs every run.
