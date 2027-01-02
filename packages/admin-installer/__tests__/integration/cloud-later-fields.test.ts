/**
 * An update of an app in the cloud whose tables gain fields (STA-575): the real
 * install on PGlite, with the personal and the shared tables, the rows and the
 * registry entry that an exchange reads.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import type { AppSharedTable, SyncableTable } from "@starkeep/admin-manifest";
import { dropAllUserSchemas } from "../../../storage-aurora-dsql/__tests__/pglite-reset";

const state = vi.hoisted(() => ({
  pg: null as unknown as import("@electric-sql/pglite").PGlite,
  statements: [] as string[],
  /** The connection drops before this many more changes run. Null for never. */
  changesLeft: null as number | null,
}));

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
    if (!/^\s*select/i.test(text)) {
      if (state.changesLeft !== null && state.changesLeft-- <= 0) throw new Error("stopped here");
      state.statements.push(text);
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

import { createAppSpecificFactory } from "@starkeep/common-data-api";
import { createHLCClock } from "@starkeep/protocol-primitives";
import { tableChangeProblems } from "@starkeep/admin-manifest/table-changes";
import { runAppInstallDdl, runAppUninstallDdl } from "../../src/dsql-ddl";
import { createDsqlRegistry } from "../../src/registry";
import {
  DsqlAppSyncableApplier,
  DsqlAppSyncableNamespaceStore,
} from "../../../storage-aurora-dsql/src/index";
import { PG_RAW_PARSERS } from "../../../storage-aurora-dsql/src/pg-timestamps";
import { initializeCloudSchema } from "../../src/dsql-schema-init";

const opts = {
  hostname: "fake.dsql.us-east-1.on.aws",
  region: "us-east-1",
  stackPrefix: "sktest",
  accountId: "123456789012",
  credentials: { accessKeyId: "AKIA", secretAccessKey: "secret" },
};

const column = (name: string, type: "text" | "timestamp" | "boolean" = "text") => ({
  name,
  type,
  notNull: false,
  primaryKey: false,
});
const ID = { name: "id", type: "text" as const, notNull: true, primaryKey: true };
const V1: SyncableTable = { name: "tasks", columns: [ID, column("done", "boolean")], indexes: [] };
const V2: SyncableTable = {
  name: "tasks",
  columns: [ID, column("done", "boolean"), column("due", "timestamp"), column("note")],
  indexes: [{ columns: ["done", "due"] }],
};
const shared = (table: SyncableTable): AppSharedTable => ({
  ...table,
  name: "chores",
  changeBy: "author",
});
const install = (table: SyncableTable) =>
  runAppInstallDdl(opts, "todo", [], false, [table], false, [], false, [shared(table)]);

const TABLES = ["todo__tasks", "todo___starkeep_set_chores"];
const columnsOf = async (table: string) =>
  (
    await state.pg.query<{ c: string }>(
      `SELECT column_name AS c FROM information_schema.columns
       WHERE table_schema = 'app_data' AND table_name = $1 ORDER BY ordinal_position`,
      [table],
    )
  ).rows.map((r) => r.c);
interface Entry {
  name: string;
  columns: { name: string }[];
  added?: string[];
}
async function entries(from = "app_syncable_namespaces"): Promise<Entry[]> {
  const { rows } = await state.pg.query<Record<string, string>>(
    `SELECT tables_json, shared_tables_json FROM platform.${from} WHERE app_id = 'todo'`,
  );
  return rows.flatMap((r) => [
    ...(JSON.parse(r["tables_json"]!) as Entry[]),
    ...(JSON.parse(r["shared_tables_json"] ?? "[]") as Entry[]),
  ]);
}
const addRows = async () => {
  await state.pg.query(
    `INSERT INTO app_data.${TABLES[0]} (user_id, id, updated_at, node_id) VALUES ('u', '1', 't', 'n')`,
  );
  await state.pg.query(
    `INSERT INTO app_data.${TABLES[1]} (user_id, id, updated_at, node_id, created_by)
     VALUES ('set-everyone', '1', 't', 'n', 'anna')`,
  );
};
const contentOf = async (table: string) =>
  (await state.pg.query(`SELECT * FROM app_data.${table}`)).rows;

/** The store that a request of the cloud data server opens. */
async function openStore() {
  const client = {
    query: async (text: string, values?: unknown[]) =>
      (await state.pg.query(text, values, { parsers: PG_RAW_PARSERS })) as {
        rows: Record<string, unknown>[];
      },
    async end() {},
  };
  const namespace = new DsqlAppSyncableNamespaceStore(client);
  await namespace.load();
  return { namespace, applier: new DsqlAppSyncableApplier(client, namespace, "u") };
}

beforeAll(async () => {
  state.pg = new PGlite();
  await state.pg.waitReady;
});
afterAll(() => state.pg.close());
beforeEach(async () => {
  state.changesLeft = null;
  await dropAllUserSchemas(state.pg);
  const { rows } = await state.pg.query<{ r: string }>(
    `SELECT rolname AS r FROM pg_roles WHERE rolname LIKE 'sktest%'`,
  );
  for (const { r } of rows) await state.pg.exec(`DROP OWNED BY "${r}"; DROP ROLE "${r}"`);
  await initializeCloudSchema({ ...opts, migrate: { allowBreaking: true } });
  await install(V1);
  await addRows();
  state.statements.length = 0;
});

describe("an update with a new optional field", () => {
  it("[APP-LIFE-750] adds the field and an index over it to personal and shared tables, and keeps every row", async () => {
    const before = await Promise.all(TABLES.map(contentOf));
    await install(V2);
    for (const [i, table] of TABLES.entries()) {
      expect((await columnsOf(table)).slice(-2)).toEqual(["due", "note"]);
      expect(await contentOf(table)).toEqual(
        before[i]!.map((row) => ({ ...(row as object), due: null, note: null })),
      );
      const { rows } = await state.pg.query<{ d: string }>(
        `SELECT indexdef AS d FROM pg_indexes WHERE schemaname = 'app_data' AND tablename = $1`,
        [table],
      );
      expect(rows.map((r) => r.d).join("\n")).toContain("(user_id, done, due)");
    }
    expect((await entries()).map(({ name, added }) => ({ name, added }))).toEqual([
      { name: "tasks", added: ["due", "note"] },
      { name: "chores", added: ["due", "note"] },
    ]);

    const app = createAppSpecificFactory({
      ...(await openStore()),
      clock: createHLCClock({ nodeId: "cloud" }),
      fileStorage: {} as never,
      userId: () => "u",
    } as never)({ subjectType: "app", subjectId: "todo" } as never)!;
    const [monday, friday] = ["2026-12-28T00:00:00.000Z", "2027-01-01T00:00:00.000Z"];
    await app.insertRow("tasks", { id: "2", done: false, due: friday });
    await app.insertRow("tasks", { id: "3", done: false, due: monday });
    await app.insertRow("tasks", { id: "4", done: true, due: monday });
    const { rows } = (await app.query("tasks", {
      where: JSON.stringify({ done: { eq: false } }),
      order: "due.asc",
    } as never)) as unknown as { rows: Record<string, unknown>[] };
    expect(rows.map(({ id, due }) => ({ id, due }))).toEqual([
      { id: "3", due: monday },
      { id: "2", due: friday },
    ]);
  });

  it("adds a column with its name and type alone, one in each statement", async () => {
    await install(V2);
    const added = state.statements.filter((s) => /ADD COLUMN/.test(s));
    expect(added).toHaveLength(4);
    for (const statement of added) {
      expect(statement).toMatch(
        /^ALTER TABLE app_data\."[\w]+" ADD COLUMN IF NOT EXISTS "(due" timestamp|note" text)$/,
      );
    }
  });

  it("changes nothing at a second install, and keeps the author out of the later fields", async () => {
    await install(V2);
    const registered = await entries();
    state.statements.length = 0;
    await install(V2);
    expect(await entries()).toEqual(registered);
    expect(state.statements.filter((s) => /ADD COLUMN|CREATE INDEX/.test(s))).toEqual([]);
    expect(JSON.stringify(registered.map((t) => t.added))).not.toMatch(/created_by|user_id/);
  });

  it("lists no later field for a table that is new", async () => {
    expect((await entries()).map((t) => "added" in t)).toEqual([false, false]);
  });

  it("[APP-LIFE-752] keeps the column and its values over a step back", async () => {
    await install(V2);
    await state.pg.query(`UPDATE app_data.${TABLES[0]} SET note = 'by Friday'`);
    await install(V1);
    const [tasks] = await entries();
    expect(tasks!.columns.map((c) => c.name)).not.toContain("note");
    expect(tasks!.added).toEqual(["due", "note"]);
    await install(V2);
    expect(await contentOf(TABLES[0]!)).toMatchObject([{ id: "1", note: "by Friday" }]);
  });

  it("[APP-LIFE-754] reaches tables that an uninstall kept, and the kept record names the later fields", async () => {
    await runAppUninstallDdl(opts, "todo", "Todo", [], false);
    await install(V2);
    expect(await contentOf(TABLES[0]!)).toMatchObject([{ id: "1", note: null }]);
    expect((await entries()).map((t) => t.added)).toEqual([
      ["due", "note"],
      ["due", "note"],
    ]);
    await runAppUninstallDdl(opts, "todo", "Todo", [], false);
    expect((await entries("retained_app_data")).map((t) => t.added)).toEqual([
      ["due", "note"],
      ["due", "note"],
    ]);
  });
});

describe("the tables that an install compares with the new version", () => {
  const retyped = (name: string, type: "text" | "timestamp") => ({
    ...V2,
    columns: V2.columns.map((c) => (c.name === name ? { ...c, type } : c)),
  });
  const problems = async (table: SyncableTable) => {
    const registry = createDsqlRegistry(opts);
    try {
      return tableChangeProblems(await registry.storedTables("todo"), {
        name: "Todo",
        infraRequirements: { appSharedData: { tables: [shared(table)] } },
      });
    } finally {
      await registry.close();
    }
  };

  it("[APP-LIFE-751] come from the registry, or from the record of kept data", async () => {
    const refusal =
      'Todo cannot change the type of "done" in "chores" from boolean to timestamp. Add a new field instead.';
    expect(await problems(V2)).toEqual([]);
    expect(await problems(retyped("done", "timestamp"))).toEqual([refusal]);
    await runAppUninstallDdl(opts, "todo", "Todo", [], false);
    expect(await problems(V2)).toEqual([]);
    expect(await problems(retyped("done", "timestamp"))).toEqual([refusal]);
  });

  it("know the type of a field that an earlier version left out", async () => {
    await install(V2);
    await install(V1);
    expect(await problems(V2)).toEqual([]);
    expect(await problems(retyped("due", "text"))).toEqual([
      'Todo cannot change the type of "due" in "chores" from timestamp to text. Add a new field instead.',
    ]);
  });

  it("let an app pass whose installed version already has a field with a name of the platform", async () => {
    const withNames = { ...V1, columns: [...V1.columns, column("user_id"), column("node_id")] };
    // `runAppInstallDdl` is the part of an install behind the check, as an older platform ran it.
    await install(withNames);
    expect(await problems(withNames)).toEqual([]);
    expect(
      await problems({ ...withNames, columns: [...withNames.columns, column("note")] }),
    ).toEqual([]);
    await install(V1);
    expect(await problems(V1)).toEqual([]);
  });

  it("keep a left-out field from a return with another type, whose saves the database refuses", async () => {
    await install(V2);
    await install(V1);
    // `runAppInstallDdl` is the part of an install behind the check. It goes through.
    await install(retyped("due", "text"));
    const { applier } = await openStore();
    const save = (due: string) =>
      applier.apply(
        {
          timestamp: { wallTime: 5, counter: 0, nodeId: "n" },
          appId: "todo",
          table: "tasks",
          op: "insert",
          row: { id: "2", due, updated_at: "u", node_id: "n", deleted_at: null },
        },
        {},
      );
    await expect(save("after lunch")).rejects.toThrow(/invalid input syntax for type timestamp/);
  });

  it("let an unchanged manifest pass over a table whose stored types have other names", async () => {
    await state.pg.exec(`
      ALTER TABLE app_data.${TABLES[1]} DROP COLUMN done;
      ALTER TABLE app_data.${TABLES[1]} ADD COLUMN done CHAR(1);
    `);
    expect(await problems(V1)).toEqual([]);
    // Also when a version in between left the field out.
    await install({ ...V1, columns: [ID] });
    expect(await problems(V1)).toEqual([]);
  });

  it("are none for an entry from before column types, which a reinstall repairs", async () => {
    const old = JSON.stringify([{ name: "tasks", pkColumns: ["id"] }]);
    await state.pg.query(
      `UPDATE platform.app_syncable_namespaces SET tables_json = $1, shared_tables_json = NULL`,
      [old],
    );
    const registry = createDsqlRegistry(opts);
    expect(await registry.storedTables("todo")).toEqual([]);
    await registry.close();
    await install(V1);
    expect((await entries())[0]!.columns).not.toEqual([]);
  });

  it("are none for an app that the cloud never had", async () => {
    const registry = createDsqlRegistry(opts);
    expect(await registry.storedTables("other")).toEqual([]);
    await registry.close();
  });
});

describe("an update that stops after any of its statements", () => {
  it("leaves tables that the registry describes, and the next update finishes it", async () => {
    // A version that also brings a new shared table.
    const NEW: AppSharedTable = { ...shared(V2), name: "ideas" };
    const update = () =>
      runAppInstallDdl(opts, "todo", [], false, [V2], false, [], false, [shared(V2), NEW]);
    await update();
    const changes = state.statements.length;
    // The new table gets another ID for its data each time.
    const finished = (await entries()).map((entry) =>
      entry.name === "ideas" ? { ...entry, data: expect.any(String) as string } : entry,
    );
    expect(changes).toBeGreaterThan(10);
    for (let left = 0; left < changes; left += 1) {
      const where = `after ${left} of ${changes}`;
      await runAppUninstallDdl(opts, "todo", "Todo", [], false);
      for (const { t } of (
        await state.pg.query<{ t: string }>(
          `SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'app_data'`,
        )
      ).rows)
        await state.pg.exec(`DROP TABLE app_data."${t}"`);
      await install(V1);
      await addRows();
      state.changesLeft = left;
      await expect(update(), where).rejects.toThrow("stopped here");
      state.changesLeft = null;

      for (const entry of await entries()) {
        const stored = await columnsOf(
          entry.name === "tasks" ? TABLES[0]! : `todo___starkeep_set_${entry.name}`,
        );
        // Every registered table exists, with each field that a query may name.
        expect(stored, `${where}: ${entry.name}`).toEqual(
          expect.arrayContaining(entry.columns.map((c) => c.name)),
        );
        // No column came before its place in the list.
        for (const field of ["due", "note"].filter((f) => stored.includes(f)))
          if (entry.name !== "ideas")
            expect(entry.added, `${where}: ${entry.name}`).toContain(field);
      }
      await update();
      expect(await entries(), where).toEqual(finished);
      expect(await contentOf(TABLES[1]!)).toMatchObject([
        { id: "1", created_by: "anna", due: null },
      ]);
    }
  }, 120_000);
});
