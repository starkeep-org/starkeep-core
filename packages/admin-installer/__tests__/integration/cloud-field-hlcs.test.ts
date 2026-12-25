/**
 * Migration `0006_field_hlcs` of the cloud database (STA-22), on PGlite held
 * to DSQL's rules: every app's tables gain the column that records the HLC of
 * each field, after the deploy, while apps come and go. The real install and
 * uninstall DDL runs on the same PGlite, through a mock of `pg`.
 */
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncableTable } from "@starkeep/admin-manifest";
import { defineMigration } from "@starkeep/storage-adapter";
import { dropAllUserSchemas } from "../../../storage-aurora-dsql/__tests__/pglite-reset";
import { openDsqlOnPglite, type DsqlOnPglite } from "../helpers/dsql-on-pglite";

const state = vi.hoisted(() => ({ pg: null as unknown as PGlite }));

vi.mock("@aws-sdk/dsql-signer", () => ({
  DsqlSigner: class {
    async getDbConnectAuthToken() {
      return "fake-token";
    }
    async getDbConnectAdminAuthToken() {
      return "fake-admin-token";
    }
  },
}));

vi.mock("pg", () => {
  async function query(config: string | { text: string }, values?: unknown[]) {
    const text = typeof config === "string" ? config : config.text;
    if (/AWS IAM|sys\.iam_pg_role_mappings/.test(text)) {
      return { rows: [], rowCount: 0, command: "SELECT" };
    }
    const result = await state.pg.query(text.replace(/\bINDEX ASYNC\b/g, "INDEX"), values);
    return {
      rows: result.rows,
      rowCount: result.affectedRows ?? result.rows.length,
      command: text.trim().split(/\s+/)[0]!.toUpperCase(),
    };
  }
  class FakePool {
    query = query;
    async connect() {
      return { query, release() {} };
    }
    async end() {}
    on() {
      return this;
    }
  }
  return { default: { Pool: FakePool, Client: class {} }, Pool: FakePool };
});

import { runAppInstallDdl, runAppUninstallDdl } from "../../src/dsql-ddl";
import {
  CLOUD_MIGRATIONS,
  migrateCloudDatabase,
  type CloudMigrateOptions,
} from "../../src/dsql-migrations";
import { applyBaselineDdl, installerPgUser } from "../../src/dsql-schema-init";

const ID = "0006_field_hlcs";
const COLUMN = "_starkeep_field_hlcs";
const INSTALLER = installerPgUser("sktest");
const BEFORE = CLOUD_MIGRATIONS.filter((m) => m.id < ID);
const THROUGH = CLOUD_MIGRATIONS.filter((m) => m.id <= ID);
const LATER = CLOUD_MIGRATIONS.filter((m) => m.id > ID);

let cluster: DsqlOnPglite;
let pg: PGlite;

beforeAll(async () => {
  cluster = await openDsqlOnPglite();
  pg = state.pg = cluster.pg;
  for (const role of [INSTALLER, "manager_ddl", "user_data_owner"])
    await pg.exec(`CREATE ROLE ${role}`);
});
afterAll(() => cluster.close());

const opts = {
  hostname: "fake.dsql.us-east-1.on.aws",
  region: "us-east-1",
  stackPrefix: "sktest",
  accountId: "123456789012",
  credentials: { accessKeyId: "AKIA", secretAccessKey: "secret" },
};
const table = (name: string, columns = ["title"]): SyncableTable => ({
  name,
  columns: [
    { name: "id", type: "text", notNull: true, primaryKey: true },
    ...columns.map((c) => ({ name: c, type: "text" as const, notNull: false, primaryKey: false })),
  ],
  indexes: [],
});
const install = (appId: string, tables = [table("todos"), table("lists")]) =>
  runAppInstallDdl(opts, appId, [], false, tables, true);
const uninstall = (appId: string) => runAppUninstallDdl(opts, appId, appId, [], false);

const run = (options: CloudMigrateOptions = {}) =>
  migrateCloudDatabase(cluster.db, {
    installer: INSTALLER,
    baseline: () => applyBaselineDdl(cluster.db as never, INSTALLER),
    migrations: THROUGH,
    ...options,
  });

const rowsOf = async <T>(text: string, values?: unknown[]) =>
  (await pg.query<T>(text, values)).rows;

/** The tables of `app_data` that have the column. */
const withColumn = async () =>
  (
    await rowsOf<{ t: string }>(
      `SELECT table_name AS t FROM information_schema.columns
       WHERE table_schema = 'app_data' AND column_name = $1 ORDER BY 1`,
      [COLUMN],
    )
  ).map((r) => r.t);

interface Entry {
  name: string;
  columns?: { name: string }[];
  fieldHlcs?: boolean;
}
const registered = async (appId: string): Promise<Entry[] | null> => {
  const [row] = await rowsOf<{ tables_json: string }>(
    `SELECT tables_json FROM platform.app_syncable_namespaces WHERE app_id = $1`,
    [appId],
  );
  return row ? (JSON.parse(row.tables_json) as Entry[]) : null;
};
const marked = async (appId: string) =>
  ((await registered(appId)) ?? []).filter((t) => t.fieldHlcs).map((t) => t.name);

/** Run `change` once, right before the first statement that matches `at`. */
function meanwhile(at: RegExp, change: () => Promise<unknown>): { ran: () => boolean } {
  const query = pg.query.bind(pg);
  let ran = false;
  const spy = vi.spyOn(pg, "query").mockImplementation((async (text: string, ...rest: never[]) => {
    if (!ran && at.test(text)) {
      ran = true;
      await change();
    }
    return query(text, ...rest);
  }) as never);
  restore = () => spy.mockRestore();
  return { ran: () => ran };
}
let restore: () => void = () => {};

/** A cloud before the upgrade, with two apps and one row. */
async function cloudBefore(): Promise<void> {
  restore();
  restore = () => {};
  cluster.changesLeft = null;
  await dropAllUserSchemas(pg);
  for (const { r } of await rowsOf<{ r: string }>(
    `SELECT rolname AS r FROM pg_roles WHERE rolname LIKE 'sktest_app_%'`,
  ))
    await pg.exec(`DROP OWNED BY "${r}"; DROP ROLE "${r}"`);
  await run({ migrations: BEFORE });
  await install("todo");
  await install("9lives", [table("cats")]);
  await pg.exec(
    `INSERT INTO app_data.todo__todos (user_id, id, title, updated_at, node_id)
     VALUES ('u', 't1', 'Old', '000000000001:0000:a', 'a')`,
  );
}
beforeEach(cloudBefore);

const EVERY_TABLE = ["9lives__cats", "todo__lists", "todo__todos"];

describe("the upgrade that adds the column for the HLC of each field", () => {
  it("waits for the deploy, and an app installed until then gets no column", async () => {
    const lines: string[] = [];
    const early = await run({
      beforeDeploy: true,
      onEvent: (e) => void (e.type === "line" && lines.push(e.message)),
    });
    expect(early).toMatchObject({ ran: [], deferred: [ID], head: "0005_account_apps" });
    expect(lines).toEqual([]);
    await install("late");
    expect(await withColumn()).toEqual([]);
    expect(await marked("late")).toEqual([]);
  });

  it("then gives the column to every app's tables but the file index, and changes no row", async () => {
    const lines: string[] = [];
    const result = await run({
      onEvent: (e) => void (e.type === "line" && lines.push(e.message)),
    });
    expect(result).toMatchObject({ ran: [ID], deferred: [], head: ID });
    expect(lines).toEqual([`Cloud database: upgraded 0005_account_apps → ${ID}.`]);
    expect(await withColumn()).toEqual(EVERY_TABLE);
    expect(await marked("todo")).toEqual(["todos", "lists"]);
    expect(await marked("9lives")).toEqual(["cats"]);
    expect(await rowsOf(`SELECT * FROM app_data.todo__todos`)).toEqual([
      {
        user_id: "u",
        id: "t1",
        title: "Old",
        updated_at: "000000000001:0000:a",
        node_id: "a",
        deleted_at: null,
        [COLUMN]: null,
      },
    ]);
  });

  it("runs before the deploy when an upgrade after it changes stored data", async () => {
    const breaking = defineMigration({
      id: "0009_later",
      pendingChanges: "carried",
      steps: [
        { kind: "renameColumn", table: "platform.accounts", from: "all_apps", to: "every_app" },
      ],
    });
    const migrations = [...CLOUD_MIGRATIONS, breaking];
    const early = await run({ beforeDeploy: true, allowBreaking: true, migrations });
    expect(early).toMatchObject({
      ran: [ID, "0007_library_views", "0008_record_live_since", "0009_later"],
      deferred: [],
    });
  });

  it("finishes at the next run after a stop at any statement", async () => {
    cluster.seen.statements.length = 0;
    await run();
    const changes = cluster.seen.statements.filter((s) => !/^SELECT/i.test(s)).length;
    expect(changes).toBeGreaterThan(5);
    for (let left = 0; left < changes; left += 1) {
      await cloudBefore();
      cluster.changesLeft = left;
      await expect(run(), `after ${left}`).rejects.toThrow("Connection terminated");
      cluster.changesLeft = null;
      // A table is marked only once it has the column.
      const has = await withColumn();
      for (const [app, prefix] of [
        ["todo", "todo__"],
        ["9lives", "9lives__"],
      ] as const)
        for (const name of await marked(app)) expect(has).toContain(`${prefix}${name}`);
      expect((await run()).ran, `after ${left}`).toEqual([ID]);
      expect(await withColumn()).toEqual(EVERY_TABLE);
      expect(await marked("todo")).toEqual(["todos", "lists"]);
    }
  });

  it("changes nothing when it runs a second time", async () => {
    await run();
    const before = await registered("todo");
    await pg.exec(`DELETE FROM platform.schema_migrations WHERE id = '${ID}'`);
    cluster.seen.statements.length = 0;
    await run();
    expect(
      cluster.seen.statements.filter((s) => /^ALTER|app_syncable_namespaces SET/i.test(s)),
    ).toEqual([]);
    expect(await registered("todo")).toEqual(before);
  });

  it("leaves out a table whose app declares a column of that name", async () => {
    await pg.exec(`ALTER TABLE app_data.todo__lists ADD COLUMN ${COLUMN} text`);
    const entry = (await registered("todo"))!.map((t) =>
      t.name === "lists" ? { ...t, columns: [...t.columns!, { name: COLUMN, type: "text" }] } : t,
    );
    await pg.query(
      `UPDATE platform.app_syncable_namespaces SET tables_json = $1 WHERE app_id = 'todo'`,
      [JSON.stringify(entry)],
    );
    await run();
    expect(await marked("todo")).toEqual(["todos"]);
  });
});

describe("the upgrade on a cloud that has later ones", () => {
  const linesOf = async (options: CloudMigrateOptions) => {
    const lines: string[] = [];
    const result = await run({
      ...options,
      onEvent: (e) => void (e.type === "line" && lines.push(e.message)),
    });
    return { ...result, lines };
  };
  const all = { migrations: CLOUD_MIGRATIONS };

  it("leaves the later ones to the run before the deploy, and comes after it", async () => {
    const early = await linesOf({ ...all, beforeDeploy: true });
    expect(early).toMatchObject({ ran: LATER.map((m) => m.id), deferred: [ID] });
    expect(early.lines).toEqual([
      `Cloud database: upgraded 0005_account_apps → ${LATER.at(-1)!.id}.`,
    ]);
    expect(await withColumn()).toEqual([]);

    const late = await linesOf(all);
    expect(late).toMatchObject({ ran: [ID], deferred: [], head: LATER.at(-1)!.id });
    expect(late.lines).toEqual([`Cloud database: added upgrade ${ID}.`]);
    expect(await withColumn()).toEqual(EVERY_TABLE);
    expect(await marked("todo")).toEqual(["todos", "lists"]);
    expect((await linesOf(all)).lines).toEqual([`Cloud database: current, ${LATER.at(-1)!.id}.`]);
  });

  it("comes to a cloud that an earlier release brought to the later ones, wherever a run stopped", async () => {
    const earlierRelease = { migrations: [...BEFORE, ...LATER] };
    await run(earlierRelease);
    await pg.exec(`INSERT INTO platform.library_views (id, owner_user_id, owner_email, app_id, created_at_ms)
      VALUES ('v1', 'u', 'u@example.com', 'todo', 1)`);
    let stops = 0;
    for (; ; stops += 1) {
      cluster.changesLeft = stops;
      const stopped = await run(all).then(
        () => false,
        () => true,
      );
      cluster.changesLeft = null;
      if (!stopped) break;
    }
    expect(stops).toBeGreaterThan(5);
    expect(await withColumn()).toEqual(EVERY_TABLE);
    expect(await marked("todo")).toEqual(["todos", "lists"]);
    expect(await marked("9lives")).toEqual(["cats"]);
    expect(await rowsOf(`SELECT id FROM platform.library_views`)).toEqual([{ id: "v1" }]);
    expect(await rowsOf(`SELECT id, title FROM app_data.todo__todos`)).toEqual([
      { id: "t1", title: "Old" },
    ]);
  });
});

describe("an app that changes while the upgrade runs", () => {
  const MARKS = /^UPDATE "platform"\."app_syncable_namespaces"/;

  it("keeps the entry that its install wrote, and gets the marks on it", async () => {
    // The install of an older checkout, whose manifest has one more table.
    const step = meanwhile(MARKS, async () => {
      const entry = (await registered("9lives"))!;
      await pg.exec(`CREATE TABLE app_data."9lives__toys" (user_id text, id text)`);
      await pg.query(
        `UPDATE platform.app_syncable_namespaces SET tables_json = $1 WHERE app_id = '9lives'`,
        [JSON.stringify([...entry, { ...entry[0], name: "toys" }])],
      );
    });
    await run();
    expect(step.ran()).toBe(true);
    expect(await marked("9lives")).toEqual(["cats", "toys"]);
    expect(await withColumn()).toContain("9lives__toys");
  });

  it("stays uninstalled, and its reinstall gives the column and the marks", async () => {
    const step = meanwhile(MARKS, () => uninstall("9lives"));
    await run();
    expect(step.ran()).toBe(true);
    expect(await registered("9lives")).toBeNull();
    await install("9lives", [table("cats"), table("toys")]);
    expect(await marked("9lives")).toEqual(["cats", "toys"]);
    expect(await withColumn()).toEqual([
      "9lives__cats",
      "9lives__toys",
      "todo__lists",
      "todo__todos",
    ]);
  });

  it("gets the column and the marks from its own install once the upgrade started", async () => {
    const step = meanwhile(MARKS, () => install("late"));
    await run();
    expect(step.ran()).toBe(true);
    expect(await marked("late")).toEqual(["todos", "lists"]);
    expect(await withColumn()).toEqual(expect.arrayContaining(["late__lists", "late__todos"]));
  });
});

describe("an install after the upgrade", () => {
  it("gives the column to a table that an earlier uninstall kept", async () => {
    await uninstall("todo");
    await run();
    expect(await withColumn()).toEqual(["9lives__cats"]);
    await install("todo");
    expect(await withColumn()).toEqual(EVERY_TABLE);
    expect(await marked("todo")).toEqual(["todos", "lists"]);
    expect(await rowsOf(`SELECT id, title FROM app_data.todo__todos`)).toEqual([
      { id: "t1", title: "Old" },
    ]);
  });
});
