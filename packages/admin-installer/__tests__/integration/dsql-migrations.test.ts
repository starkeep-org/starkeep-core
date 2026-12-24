/**
 * The cloud database's migration runner on Postgres (STA-295, plan D7,
 * further tests F1, F4 and F7).
 *
 * PGlite stands in for Aurora DSQL (`dsql-on-pglite.ts`), and release 1's
 * schema as PGlite writes it (`pg-cloud-schema.ts`) stands in for the
 * baseline. `cloud-common-data.test.ts` runs the real baseline.
 */
import type { PGlite } from "@electric-sql/pglite";
import type { Kysely } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MigrationError, defineMigration, kindOf, type Migration } from "@starkeep/storage-adapter";
import { createReleaseOneSchema } from "../../../storage-aurora-dsql/__tests__/pg-cloud-schema";
import { openDsqlOnPglite, type DsqlOnPglite } from "../helpers/dsql-on-pglite";
import { dropAllUserSchemas } from "../../../storage-aurora-dsql/__tests__/pglite-reset";
import {
  CLOUD_MIGRATIONS,
  CLOUD_MIGRATION_CATALOG,
  clearMaintenance,
  migrateCloudDatabase,
  readCloudLedger,
  readMaintenance,
  setMaintenance,
  takeOverMaintenance,
  type CloudMigrateOptions,
} from "../../src/dsql-migrations";
import { appPgRole } from "../../src/cloud-app-tables";
import { installerPgUser } from "../../src/dsql-schema-init";

/** Release 1's migrations: these tests build on its layout, whatever later releases add. */
const RELEASE_1 = CLOUD_MIGRATIONS.slice(0, 1);

let pg: PGlite;
let db: Kysely<never>;
let seen: DsqlOnPglite["seen"];
let cluster: DsqlOnPglite;

beforeAll(async () => {
  cluster = await openDsqlOnPglite();
  ({ pg, db, seen } = cluster);
  await pg.exec(
    `DO $$ BEGIN CREATE ROLE sktest_installer; EXCEPTION WHEN duplicate_object THEN NULL; END $$;`,
  );
});

afterAll(() => cluster.close());

beforeEach(async () => {
  await dropAllUserSchemas(pg);
  seen.statements = [];
  seen.maxRowsChanged = 0;
});

/** The cloud schema, as the stand-in for the baseline's DDL, idempotent like the real one. */
const baseline = async () => {
  const { rows } = await pg.query(`SELECT to_regclass('shared.records') IS NOT NULL AS present`);
  if (!(rows[0] as { present: boolean }).present) await createReleaseOneSchema(pg);
};

async function run(options: CloudMigrateOptions = {}): Promise<string[]> {
  const lines: string[] = [];
  await migrateCloudDatabase(db, {
    installer: "sktest_installer",
    baseline,
    migrations: RELEASE_1,
    ...options,
    onEvent: (e) => {
      if (e.type === "line") lines.push(e.message);
    },
  });
  return lines;
}

/** A cluster that a build from before the ledger installed, with one member's record. */
async function preLedgerCluster(): Promise<void> {
  await createReleaseOneSchema(pg);
  await pg.exec(`INSERT INTO shared.records (user_id, id, type, created_at, updated_at, node_id,
      content_hash, object_storage_key, size_bytes, origin_app_id)
    VALUES ('u1', 'r1', 'image', 'c', 'u', 'n', 'h', 'shared/u1/h', 1, 'photos')`);
}

const records = async () =>
  (
    await pg.query(
      `SELECT user_id, id, object_storage_key FROM shared.records ORDER BY user_id, id`,
    )
  ).rows;

const BREAKING: Migration = defineMigration({
  id: "0002_keys",
  pendingChanges: "carried",
  steps: [
    {
      kind: "rewriteKeyPrefix",
      table: "shared.records",
      column: "object_storage_key",
      key: "user_id, id",
      from: "shared/",
      to: "moved/",
    },
    { kind: "renameColumn", table: "shared.app_label_keys", from: "description", to: "summary" },
    {
      kind: "renameTable",
      from: "shared.app_mobile_identities",
      to: "mobile_identities",
      toSchema: "platform",
    },
  ],
});

const ADDITIVE: Migration = defineMigration({
  id: "0003_note",
  steps: [
    { kind: "addColumn", table: "shared.records", column: "note", type: "text" },
    {
      kind: "createIndex",
      name: "idx_records_note",
      table: "shared.records",
      columns: ["user_id", "note"],
    },
    {
      kind: "backfill",
      table: "shared.records",
      set: "note = 'none'",
      where: "note IS NULL",
      key: "user_id, id",
    },
    { kind: "grant", sql: "GRANT SELECT ON shared.records TO PUBLIC" },
  ],
});

describe("the cloud's catalog", () => {
  it("lists every migration with its kind and its place around the deploy", () => {
    expect(CLOUD_MIGRATION_CATALOG).toEqual(
      CLOUD_MIGRATIONS.map((m) => ({
        id: m.id,
        kind: kindOf(m),
        ...(m.afterDeploy ? { afterDeploy: true } : {}),
      })),
    );
  });
});

describe("a new cluster", () => {
  it("runs the baseline and records it, with the ledger and the flag readable", async () => {
    expect(await run({ build: "abc" })).toEqual(["Cloud database: created at 0001_baseline."]);
    const exec = (text: string, values?: unknown[]) => pg.query(text, values) as never;
    expect(await readCloudLedger(exec)).toEqual([
      expect.objectContaining({ id: "0001_baseline", kind: "additive", build: "abc" }),
    ]);
    expect(await readMaintenance(exec)).toBeNull();
  });
});

/** The move to a new layout: the files, the schema and the keys. */
const MOVE: Migration = defineMigration({
  id: "0002_move",
  pendingChanges: "carried",
  steps: [
    { kind: "moveObjects", from: "shared/", to: "moved/" },
    { kind: "renameSchema", from: "shared", to: "moved" },
    {
      kind: "rewriteKeyPrefix",
      table: "moved.records",
      column: "object_storage_key",
      key: "user_id, id",
      from: "shared/",
      to: "moved/",
    },
  ],
});
const LATER: Migration = defineMigration({
  id: "0003_later",
  pendingChanges: "carried",
  steps: [{ kind: "renameColumn", table: "moved.records", from: "origin_app_id", to: "app_id" }],
});

const ledgerIds = async () =>
  (await readCloudLedger((text, values) => pg.query(text, values) as never))?.map(
    (r) => `${r.id}:${r.kind}:${r.finishedAt === null ? "unfinished" : "finished"}`,
  );

describe("a new cluster whose build holds upgrades that change stored data", () => {
  const migrations = [...RELEASE_1, MOVE, LATER];

  it("runs every upgrade without a question and records that no old layout needs a cleanup (MIGRATE-030)", async () => {
    expect(await run({ migrations })).toEqual(["Cloud database: created at 0003_later."]);
    expect(await ledgerIds()).toEqual([
      "0001_baseline:additive:finished",
      "0002_move:breaking:finished",
      "0003_later:breaking:finished",
      "cleanup/0002_move:additive:finished",
      "cleanup/0003_later:additive:finished",
    ]);
  });

  it("finishes without a question after a first run that stopped between two upgrades", async () => {
    const stopping = (id: string): Migration =>
      defineMigration({
        id,
        pendingChanges: "carried",
        steps: [
          { kind: "renameColumn", table: "absent", from: "a", to: "b" },
          { kind: "createTable", table: "x", sql: "CREATE TABLE ((" },
        ],
      });
    await expect(
      run({ migrations: [...RELEASE_1, stopping("0002_move"), LATER] }),
    ).rejects.toMatchObject({ code: "FAILED", migrationId: "0002_move" });
    await expect(
      run({ migrations: [...RELEASE_1, MOVE, stopping("0003_later")] }),
    ).rejects.toMatchObject({ code: "FAILED", migrationId: "0003_later" });
    expect(await run({ migrations })).toEqual(["Cloud database: upgraded 0002_move → 0003_later."]);
  });

  it("asks again for an upgrade that a later build adds", async () => {
    await run({ migrations: [...RELEASE_1, MOVE] });
    await expect(run({ migrations })).rejects.toMatchObject({ code: "NEEDS_CONFIRMATION" });
  });
});

describe("an upgrade that moves the cloud's files", () => {
  const migrations = [...RELEASE_1, MOVE];

  it("is refused before any change unless the caller moved the files", async () => {
    await preLedgerCluster();
    await expect(run({ migrations, allowBreaking: true })).rejects.toMatchObject({
      code: "OBJECTS_NOT_MOVED",
      message: "Upgrade 0002_move moves stored files, and nothing here can move them.",
    });
    expect(await ledgerIds()).toBeUndefined();
    expect(await records()).toEqual([
      { user_id: "u1", id: "r1", object_storage_key: "shared/u1/h" },
    ]);
  });

  it("renames the schema with its tables and grants, and rewrites the keys, once the files moved", async () => {
    await preLedgerCluster();
    await pg.exec(
      `GRANT USAGE ON SCHEMA shared TO sktest_installer; GRANT SELECT ON shared.records TO sktest_installer`,
    );
    await run({ migrations, allowBreaking: true, objectsMoved: ["0002_move"] });
    const { rows } = await pg.query(
      `SELECT object_storage_key, to_regclass('shared.records') AS old,
         has_schema_privilege('sktest_installer', 'moved', 'USAGE') AS usage,
         has_table_privilege('sktest_installer', 'moved.records', 'SELECT') AS read
       FROM moved.records`,
    );
    expect(rows).toEqual([
      { object_storage_key: "moved/u1/h", old: null, usage: true, read: true },
    ]);
    // No cleanup is recorded: the originals still wait for it.
    expect(await ledgerIds()).toEqual([
      "0001_baseline:additive:finished",
      "0002_move:breaking:finished",
    ]);
  });

  it("gives one result when it runs again, as after a stop", async () => {
    await preLedgerCluster();
    const options = { migrations, allowBreaking: true, objectsMoved: ["0002_move"] };
    await run(options);
    await pg.query(
      `UPDATE platform.schema_migrations SET finished_at = NULL WHERE id = '0002_move'`,
    );
    await run(options);
    expect((await pg.query(`SELECT object_storage_key FROM moved.records`)).rows).toEqual([
      { object_storage_key: "moved/u1/h" },
    ]);
  });

  it("stops when both schemas exist, with the old one as it was", async () => {
    await preLedgerCluster();
    await pg.exec(`CREATE SCHEMA moved`);
    await expect(
      run({ migrations, allowBreaking: true, objectsMoved: ["0002_move"] }),
    ).rejects.toMatchObject({
      code: "FAILED",
      message: "Upgrade 0002_move failed: the schemas shared and moved both exist.",
    });
    expect(await records()).toHaveLength(1);
  });
});

describe("a step only a SQLite store runs", () => {
  it("is refused before any change", async () => {
    await run();
    const index = defineMigration({
      id: "0002_index",
      pendingChanges: "carried",
      steps: [
        { kind: "addColumn", table: "shared.records", column: "note", type: "text" },
        { kind: "renameIndex", from: "a", to: "b" },
      ],
    });
    await expect(run({ migrations: [...RELEASE_1, index], allowBreaking: true })).rejects.toThrow(
      "0002_index holds a renameIndex step, which only a SQLite store runs.",
    );
    expect(await ledgerIds()).toEqual(["0001_baseline:additive:finished"]);
  });
});

describe("a cluster from before the ledger", () => {
  it("is stamped at the baseline with members' records unchanged (MIGRATE-004)", async () => {
    await preLedgerCluster();
    const before = await records();
    expect(await run()).toEqual(["Cloud database: recorded at 0001_baseline."]);
    expect(await records()).toEqual(before);
  });

  it("is stamped and upgraded in one run when the build holds a later upgrade (CLOUD-SETUP-228)", async () => {
    await preLedgerCluster();
    expect(await run({ migrations: [...RELEASE_1, BREAKING], allowBreaking: true })).toEqual([
      "Cloud database: recorded at 0001_baseline.",
      "Cloud database: upgraded 0001_baseline → 0002_keys.",
    ]);
    expect(await records()).toEqual([
      { user_id: "u1", id: "r1", object_storage_key: "moved/u1/h" },
    ]);
  });

  it("is stamped, and stops before the upgrade that changes stored data, when told to, then finishes in a second run (CLOUD-SETUP-228)", async () => {
    await preLedgerCluster();
    expect(await run({ migrations: [...RELEASE_1, BREAKING], stopBeforeBreaking: true })).toEqual([
      "Cloud database: recorded at 0001_baseline.",
    ]);
    // The flag's table exists before the breaking run, so the update can hold the cloud.
    const flag = await pg.query(`SELECT count(*)::int AS n FROM platform.maintenance`);
    expect(flag.rows).toEqual([{ n: 0 }]);
    expect(await records()).toEqual([
      { user_id: "u1", id: "r1", object_storage_key: "shared/u1/h" },
    ]);
    expect(await run({ migrations: [...RELEASE_1, BREAKING], allowBreaking: true })).toEqual([
      "Cloud database: upgraded 0001_baseline → 0002_keys.",
    ]);
    expect(await records()).toEqual([
      { user_id: "u1", id: "r1", object_storage_key: "moved/u1/h" },
    ]);
  });

  it("is refused before any change when it matches no layout (MIGRATE-006)", async () => {
    await pg.exec(`CREATE SCHEMA shared; CREATE TABLE shared.notes (id text PRIMARY KEY)`);
    await expect(run()).rejects.toMatchObject({
      code: "UNKNOWN_LAYOUT",
      message: "The cloud database matches no known Starkeep layout. Nothing was changed.",
    });
    const tables = await pg.query(
      `SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema IN ('shared', 'platform')`,
    );
    expect(tables.rows).toEqual([{ table_schema: "shared", table_name: "notes" }]);
  });
});

describe("a pending upgrade that changes stored data", () => {
  it("is refused before any change unless the caller allows it (CLOUD-SETUP-218)", async () => {
    await run();
    await preLedgerRows();
    await expect(run({ migrations: [...RELEASE_1, BREAKING] })).rejects.toMatchObject({
      code: "NEEDS_CONFIRMATION",
      message: "This update changes stored data. Run `starkeep update --platform`.",
    });
    expect(await records()).toEqual([
      { user_id: "u1", id: "r1", object_storage_key: "shared/u1/h" },
    ]);
  });

  it("finishes at the next run after a run that stopped partway, with every row once (CLOUD-SETUP-216)", async () => {
    await run();
    await preLedgerRows(2500);
    const stopped = defineMigration({
      ...BREAKING,
      steps: [
        ...BREAKING.steps.slice(0, 1),
        { kind: "createTable", table: "x", sql: "CREATE TABLE ((" },
      ],
    });
    await expect(
      run({ migrations: [...RELEASE_1, stopped], allowBreaking: true }),
    ).rejects.toBeInstanceOf(MigrationError);
    const exec = (text: string, values?: unknown[]) => pg.query(text, values) as never;
    expect((await readCloudLedger(exec))?.find((r) => r.id === "0002_keys")?.finishedAt).toBeNull();

    expect(await run({ migrations: [...RELEASE_1, BREAKING], allowBreaking: true })).toEqual([
      "Cloud database: upgraded 0001_baseline → 0002_keys.",
    ]);
    const keys = (await records()).map(
      (r) => (r as { object_storage_key: string }).object_storage_key,
    );
    expect(keys).toHaveLength(2501);
    expect(keys.every((k) => k.startsWith("moved/u1/"))).toBe(true);
    expect(new Set(keys).size).toBe(2501);
  });

  it("rewrites keys in batches of at most 1,000 rows per statement (F7)", async () => {
    await run();
    await preLedgerRows(2500);
    await run({ migrations: [...RELEASE_1, BREAKING], allowBreaking: true });
    expect(seen.maxRowsChanged).toBeLessThanOrEqual(1000);
    expect(seen.maxRowsChanged).toBeGreaterThan(0);
  });
});

describe("each step kind on Postgres", () => {
  it("gives one result when a finished migration runs again (F1)", async () => {
    await run();
    await preLedgerRows();
    const migrations = [...RELEASE_1, BREAKING, ADDITIVE];
    await run({ migrations, allowBreaking: true });
    const state = async () => ({
      records: (await pg.query(`SELECT * FROM shared.records ORDER BY id`)).rows,
      columns: (
        await pg.query(
          `SELECT table_schema, table_name, column_name FROM information_schema.columns
           WHERE table_schema IN ('shared', 'platform') ORDER BY 1, 2, 3`,
        )
      ).rows,
    });
    const once = await state();
    await pg.query(`DELETE FROM platform.schema_migrations WHERE id IN ('0002_keys', '0003_note')`);
    await run({ migrations, allowBreaking: true });
    expect(await state()).toEqual(once);
    expect(once.columns).toContainEqual({
      table_schema: "platform",
      table_name: "mobile_identities",
      column_name: "app_id",
    });
  });

  it("sends one statement per query text, so no transaction holds two DDL statements (F7)", async () => {
    await run({ migrations: [...RELEASE_1, BREAKING], allowBreaking: true });
    expect(
      seen.statements.some((s) =>
        s.startsWith("CREATE TABLE IF NOT EXISTS platform.schema_migrations"),
      ),
    ).toBe(true);
  });
});

describe("a grant that names a role of the stack", () => {
  const DRIVE = appPgRole("sktest", "starkeep-drive");
  const grants = (...sql: string[]): Migration =>
    defineMigration({
      id: "0002_grants",
      steps: [
        {
          kind: "createTable",
          table: "platform.notes",
          sql: "CREATE TABLE IF NOT EXISTS platform.notes (id text PRIMARY KEY)",
        },
        ...sql.map((s) => ({ kind: "grant" as const, sql: s })),
      ],
    });
  const READ_AS_DRIVE = "GRANT SELECT ON platform.notes TO {drive}";
  const rights = async () =>
    (
      await pg.query(
        `SELECT grantee, privilege_type AS right FROM information_schema.role_table_grants
         WHERE table_schema = 'platform' AND table_name = 'notes' AND grantee <> grantor
         ORDER BY 1, 2`,
      )
    ).rows;

  beforeEach(() => pg.exec(`DROP ROLE IF EXISTS "${DRIVE}"`));

  it("reaches the installer's and Drive's role under the names that the installs give them", async () => {
    expect(installerPgUser("sktest")).toBe("sktest_installer");
    await pg.exec(`CREATE ROLE "${DRIVE}"`);
    const write = "GRANT INSERT ON platform.notes TO {installer}";
    await run({ migrations: [...RELEASE_1, grants(write, READ_AS_DRIVE)] });
    expect(await rights()).toEqual([
      { grantee: DRIVE, right: "SELECT" },
      { grantee: "sktest_installer", right: "INSERT" },
    ]);
  });

  it("waits for Drive's install on a cluster that has no such role yet", async () => {
    await run({ migrations: [...RELEASE_1, grants(READ_AS_DRIVE)] });
    expect(await rights()).toEqual([]);
    expect(await ledgerIds()).toContain("0002_grants:additive:finished");
  });

  it("is refused before any change when it names a role that the runner does not know", async () => {
    await run();
    await expect(
      run({ migrations: [...RELEASE_1, grants("GRANT SELECT ON platform.notes TO {photos}")] }),
    ).rejects.toThrow("0002_grants grants to {photos}, which the cloud's runner does not know.");
    expect(await ledgerIds()).toEqual(["0001_baseline:additive:finished"]);
  });
});

describe("a backfill without its key", () => {
  it("is refused before any change, because DSQL batches by key", async () => {
    await run();
    const keyless = defineMigration({
      id: "0002_keyless",
      steps: [
        { kind: "addColumn", table: "shared.records", column: "note", type: "text" },
        { kind: "backfill", table: "shared.records", set: "note = 'x'", where: "note IS NULL" },
      ],
    });
    await expect(run({ migrations: [...RELEASE_1, keyless] })).rejects.toThrow(
      "0002_keyless backfills shared.records without its key, which DSQL needs.",
    );
    const columns = await pg.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'shared' AND table_name = 'records' AND column_name = 'note'`,
    );
    expect(columns.rows).toEqual([]);
  });
});

describe("a cluster ahead of the build", () => {
  it("is refused when it holds an unknown upgrade that changed stored data (MIGRATE-018's runner half)", async () => {
    await run({ migrations: [...RELEASE_1, BREAKING], allowBreaking: true });
    await expect(run()).rejects.toMatchObject({
      code: "AHEAD_BREAKING",
      message:
        "The cloud database holds upgrade 0002_keys, which this checkout does not know. Run `starkeep update --platform`.",
    });
  });

  it("passes when the unknown upgrades only added (MIGRATE-020's runner half)", async () => {
    await run({ migrations: [...RELEASE_1, ADDITIVE] });
    expect(await run()).toEqual(["Cloud database: current, 0001_baseline."]);
  });
});

describe("the maintenance flag", () => {
  it("is set, read and cleared through the installer's statements", async () => {
    await run();
    const exec = (text: string, values?: unknown[]) => pg.query(text, values) as never;
    await setMaintenance(exec, { migrationId: "0002_keys", build: "abc" });
    expect(await readMaintenance(exec)).toEqual(
      expect.objectContaining({ migrationId: "0002_keys", build: "abc" }),
    );
    const since = (await readMaintenance(exec))!.upgradingSince;
    expect(await clearMaintenance(exec, since)).toBe(true);
    expect(await readMaintenance(exec)).toBeNull();
  });

  it("belongs to one update at a time, whichever set it or took it over last (CLOUD-SETUP-239)", async () => {
    await run();
    const exec = (text: string, values?: unknown[]) => pg.query(text, values) as never;
    const first = await setMaintenance(exec, { migrationId: "0002_keys", build: "abc" });
    expect(await setMaintenance(exec, { migrationId: "0003_note", build: "abd" })).toBeNull();
    expect(await readMaintenance(exec)).toEqual({
      upgradingSince: first,
      migrationId: "0002_keys",
      build: "abc",
    });

    const second = await takeOverMaintenance(exec, first!);
    // The new time still says when the cloud stopped serving.
    expect(Date.parse(second!) - Date.parse(first!)).toBe(1);
    expect(await takeOverMaintenance(exec, first!)).toBeNull();

    expect(await clearMaintenance(exec, first!)).toBe(false);
    expect((await readMaintenance(exec))?.upgradingSince).toBe(second);
    expect(await clearMaintenance(exec, second!)).toBe(true);
    expect(await readMaintenance(exec)).toBeNull();
    // Another update returned the cloud to service already.
    expect(await clearMaintenance(exec, first!)).toBe(true);
  });

  it("reads as unset after a first run that stopped between the ledger's table and the flag's, and the next run creates it", async () => {
    await preLedgerCluster();
    // DSQL runs one DDL statement per transaction, so a stop can fall between them.
    await pg.exec(`CREATE SCHEMA IF NOT EXISTS platform`);
    await pg.exec(`CREATE TABLE platform.schema_migrations (
      id text PRIMARY KEY, kind text NOT NULL, started_at text NOT NULL,
      finished_at text, build text NOT NULL)`);
    const exec = (text: string, values?: unknown[]) => pg.query(text, values) as never;
    expect(await readMaintenance(exec)).toBeNull();
    await run();
    await setMaintenance(exec, { migrationId: "0002_keys", build: "abc" });
    expect((await readMaintenance(exec))?.migrationId).toBe("0002_keys");
  });
});

/** Records of one member, `n` beyond the first. */
async function preLedgerRows(n = 0): Promise<void> {
  await pg.exec(`INSERT INTO shared.records (user_id, id, type, created_at, updated_at, node_id,
      content_hash, object_storage_key, size_bytes, origin_app_id)
    VALUES ('u1', 'r1', 'image', 'c', 'u', 'n', 'h', 'shared/u1/h', 1, 'photos')`);
  if (n > 0) {
    await pg.query(
      `INSERT INTO shared.records (user_id, id, type, created_at, updated_at, node_id,
         content_hash, object_storage_key, size_bytes, origin_app_id)
       SELECT 'u1', 'r' || (i + 1), 'image', 'c', 'u', 'n', 'h' || i, 'shared/u1/h' || i, 1, 'photos'
       FROM generate_series(1, $1) AS i`,
      [n],
    );
  }
}
