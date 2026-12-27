/**
 * A guard against the stored names from before `0002_common_data` and
 * `0003_app_data` (STA-295): the cloud's `shared` schema and its schema per
 * app, SQLite's `shared_` tables and the `shared/` file keys. A branch that started before the rename can bring one back without a
 * conflict, and a statement with an old name fails only once it runs.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const THIS_FILE = "packages/protocol-primitives/__tests__/stored-names-guard.test.ts";
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

/**
 * Extended regular expressions, as `git grep -E` reads them on macOS and
 * Linux, each with a line that it must find. The search reads this file too.
 */
const OLD_NAMES: readonly (readonly [pattern: string, example: string])[] = [
  // The cloud's tables.
  [
    `(^|[^A-Za-z0-9_./])"?shared"?\\."?(records|record_|node_watermarks|object_availability|app_|access_grants|retained_|[a-z]+_metadata)`,
    'SELECT 1 FROM "shared"."records"',
  ],
  // SQLite's tables and their indexes.
  [`(^|[^A-Za-z0-9_])(idx_|uq_)?shared_[a-z]`, "SELECT 1 FROM shared_records"],
  // A file key or a file URL, in a string or as part of a longer one.
  [`["']/?shared/`, "'shared/u1/image/ab/abc'"],
  ["`/?shared/[^`]", "`shared/${userId}/`"],
  [`[}*]/shared/`, "${bucket}/shared/u1"],
  [`shared%2F`, "files/shared%2Fu1"],
  [`shared\\\\/`, String.raw`/^shared\/u1/`],
];

/** The cloud's schema per app, in the same form. */
const OLD_APP_SCHEMAS: typeof OLD_NAMES = [
  [`[^A-Za-z0-9_]app_[$][{]`, "`app_${appId}`"],
  [`(^|[^A-Za-z0-9_])app_<(appId|id|app)>`, "app_<appId>"],
  [
    `(^|[^A-Za-z0-9_./])"?app_(photos|notes|planner|probe|example|starkeep_drive)"?\\."?[a-z_]`,
    'SELECT 1 FROM "app_photos"."captions"',
  ],
];

/** What may hold a name of {@link OLD_APP_SCHEMAS}. */
const ALLOWED_APP_SCHEMAS = [
  "packages/admin-installer/src/dsql-schema-init.ts",
  "packages/admin-installer/src/dsql-migrations/",
  "packages/admin-installer/__tests__/helpers/app-schemas.ts",
  "packages/admin-installer/__tests__/integration/cloud-app-data-migration.test.ts",
  "docs/restoring-a-backup.md",
  "packages/admin-installer/__tests__/integration/dsql-migrations.test.ts",
  "e2e-aws/src/common-data-upgrade.test.ts",
  "e2e-aws/src/full-database.ts",
  // An experiment of its own, against a cluster of its own.
  "e2e-aws/src/poc-record-labels/",
  THIS_FILE,
];

/** What may hold the old names, by the start of its path. */
const ALLOWED = [
  // Released baselines and migrations spell the names of their own time.
  "packages/admin-installer/src/dsql-schema-init.ts",
  "packages/admin-installer/src/dsql-migrations/",
  "packages/storage-sqlite/src/schema/bootstrap.ts",
  "packages/storage-sqlite/src/migrations/",
  // The move and the cleanup of the old files, and a script that deletes a member's.
  "packages/admin-installer/src/temp-policies.ts",
  "packages/admin-installer/scripts/clear-user-cloud-data.ts",
  "packages/iam-permission-tests/src/contexts.ts",
  // Tests of the baselines and of stores from before the move.
  "packages/admin-installer/__tests__/dsql-schema-init.test.ts",
  "packages/admin-installer/__tests__/integration/dsql-migrations.test.ts",
  "packages/admin-installer/__tests__/integration/registry-pglite.test.ts",
  "packages/storage-aurora-dsql/__tests__/pg-cloud-schema.ts",
  "packages/storage-sqlite/__tests__/app-registry-source-dir.test.ts",
  "packages/storage-sqlite/__tests__/common-records-original-dates.test.ts",
  "packages/storage-sqlite/__tests__/fixtures/pre-ledger-schema.ts",
  "packages/storage-sqlite/__tests__/helpers/",
  "packages/storage-sqlite/__tests__/migration",
  // Tests of the move, the cleanup and the two bootstrap versions.
  "apps/local-data-server/__tests__/integration/data-upgrades.test.ts",
  "apps/local-data-server/__tests__/library-binding.test.ts",
  "e2e-aws/src/common-data-upgrade.test.ts",
  "packages/admin-installer/__tests__/clear-user-cloud-data-script.test.ts",
  "packages/admin-installer/__tests__/cloud-data-server-hardening.test.ts",
  "packages/admin-installer/__tests__/integration/cloud-common-data.test.ts",
  "packages/admin-installer/__tests__/old-layout-objects.test.ts",
  "packages/admin-installer/__tests__/operations/old-layout.test.ts",
  "packages/aws-bootstrap/__tests__/",
  "packages/cli/__tests__/bootstrap-update.test.ts",
  "packages/cli/__tests__/cloud-cleanup.test.ts",
  "packages/cli/__tests__/update-platform.test.ts",
  "packages/iam-permission-tests/test/",
  "packages/operator/__tests__/bootstrap",
  // Tests that a key or a link with the old prefix is refused.
  "packages/admin-installer/builtin-apps/cloud-data-server/__tests__/cloudfront-signing.test.ts",
  "packages/sync-engine/__tests__/integration/http-hardening.test.ts",
  THIS_FILE,
];

/**
 * The registry's columns for the tables that all users of an app keep together
 * (STA-463). They look like the old SQLite names and are none.
 */
const NEW_COLUMNS = /shared_(tables_json|files_enabled)/g;
const OLD_NAME = new RegExp(OLD_NAMES.map(([pattern]) => `(?:${pattern})`).join("|"));
const holdsOldName = (line: string) => OLD_NAME.test(line.replace(NEW_COLUMNS, ""));

/** Not code: working papers, release notes, and scenarios that describe the move. */
const NOT_SEARCHED = [":!pipeline", ":!*CHANGELOG.md", ":!.changeset", ":!scenarios"];

/** Lines of the tree that match, as `path:line:text`. */
function matches(pattern: string): string[] {
  const { status, stdout, stderr } = spawnSync(
    "git",
    ["grep", "-nIE", "-e", pattern, "--", ".", ...NOT_SEARCHED],
    { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  // 1 means that no line matches.
  if (status !== 0 && status !== 1) throw new Error(`git grep failed: ${stderr}`);
  return stdout.split("\n").filter(Boolean);
}

describe("the stored names from before the common data layout", () => {
  it("appear only in migrations, the move of old files, and their tests", () => {
    const found = new Set(OLD_NAMES.flatMap(([pattern]) => matches(pattern)));
    const outside = [...found].filter(
      (line) => !ALLOWED.some((path) => line.startsWith(path)) && holdsOldName(line),
    );
    expect(outside).toEqual([]);
  });

  it("name no schema per app outside the migrations and their tests", () => {
    const found = new Set(OLD_APP_SCHEMAS.flatMap(([pattern]) => matches(pattern)));
    const outside = [...found].filter(
      (line) => !ALLOWED_APP_SCHEMAS.some((path) => line.startsWith(path)),
    );
    expect(outside).toEqual([]);
  });

  it("are what each pattern of the search finds", () => {
    for (const [pattern, example] of [...OLD_NAMES, ...OLD_APP_SCHEMAS]) {
      expect(
        matches(pattern).filter((line) => line.startsWith(THIS_FILE) && line.includes(example)),
        pattern,
      ).not.toEqual([]);
    }
    for (const [, example] of OLD_NAMES) {
      expect(holdsOldName(`${example} shared_tables_json`), example).toBe(true);
    }
    expect(holdsOldName('SELECT "shared_tables_json", shared_files_enabled')).toBe(false);
  });
});
