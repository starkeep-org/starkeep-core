/**
 * Every app's own tables in `app_data`, over the real install, uninstall and
 * delete-data DDL on PGlite, with the roles that the DDL creates: which app
 * reaches what (docs/data-roles-and-permissions.md), and what each flow leaves.
 *
 * `pg` is module-mocked onto one PGlite. The mock answers the IAM role
 * mappings with no rows and drops `ASYNC`, which only DSQL has. PGlite's own
 * user is a superuser, so this suite cannot show what DSQL's `admin` may do;
 * Tier 3 does.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import type { AppSharedTable, SyncableTable } from "@starkeep/admin-manifest";
import { tableChangeProblems } from "@starkeep/admin-manifest/table-changes";
import { dropAllUserSchemas } from "../../../storage-aurora-dsql/__tests__/pglite-reset";
import { deletionSummary } from "../../src/operations/delete-app-data";

const state = vi.hoisted(() => ({
  pg: null as unknown as import("@electric-sql/pglite").PGlite,
  /** The most rows that one statement changed. */
  mostChanged: 0,
  /** How often the database still says that an index is not ready. */
  indexLooks: 0,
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
    if (text.includes("indisvalid") && state.indexLooks > 0) {
      state.indexLooks -= 1;
      return { rows: [{ valid: false }], rowCount: 1, command: "SELECT" };
    }
    const result = await state.pg.query(text.replace(/\bINDEX ASYNC\b/g, "INDEX"), values);
    state.mostChanged = Math.max(state.mostChanged, result.affectedRows ?? 0);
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

import {
  countRetainedAppDataDsql,
  runAppDataDeleteDdl,
  runAppInstallDdl,
  runAppUninstallDdl,
} from "../../src/dsql-ddl";
import { createHLCClock } from "@starkeep/protocol-primitives";
import { DsqlSharedEntryApplier, loadGroupNamespace } from "../../../storage-aurora-dsql/src/index";
import { CLOUD_MIGRATIONS } from "../../src/dsql-migrations";
import { initializeCloudSchema } from "../../src/dsql-schema-init";
import { appTablesRefusal, tablesOfApp } from "../../src/cloud-app-tables";
import { createDsqlRegistry } from "../../src/registry";
import { createOldAppSchema } from "../helpers/app-schemas";

const opts = {
  hostname: "fake.dsql.us-east-1.on.aws",
  region: "us-east-1",
  stackPrefix: "sktest",
  accountId: "123456789012",
  credentials: { accessKeyId: "AKIA", secretAccessKey: "secret" },
};

const table = (name: string, ...indexes: string[][]): SyncableTable => ({
  name,
  columns: [
    { name: "id", type: "text", notNull: true, primaryKey: true },
    { name: "body", type: "text", notNull: false, primaryKey: false },
  ],
  indexes: indexes.map((columns) => ({ columns })),
});
const install = (
  appId: string,
  tables = [table("notes")],
  files = true,
  shared: AppSharedTable[] = [],
  sharedFiles = false,
  groupFiles = false,
) =>
  runAppInstallDdl(
    opts,
    appId,
    [],
    appId === "starkeep-drive",
    tables,
    files,
    [],
    false,
    shared,
    sharedFiles,
    groupFiles,
  );
const uninstall = (appId: string) => runAppUninstallDdl(opts, appId, appId, [], false);
const insert = (name: string, id = "1") =>
  state.pg.query(
    `INSERT INTO app_data."${name}" (user_id, id, updated_at, node_id) VALUES ('u', $1, 't', 'n')`,
    [id],
  );
const tables = async () =>
  (
    await state.pg.query<{ t: string }>(
      `SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'app_data' ORDER BY 1`,
    )
  ).rows.map((r) => r.t);

/** Run `fn` as `app`'s database role, as the cloud data server does for its requests. */
async function as<T>(app: string, fn: () => Promise<T>): Promise<T> {
  await state.pg.exec(`SET ROLE sktest_app_${app}`);
  try {
    return await fn();
  } finally {
    await state.pg.exec(`RESET ROLE`);
  }
}

beforeAll(async () => {
  state.pg = new PGlite();
  await state.pg.waitReady;
});
afterAll(() => state.pg.close());
beforeEach(async () => {
  await dropAllUserSchemas(state.pg);
  const { rows } = await state.pg.query<{ r: string }>(
    `SELECT rolname AS r FROM pg_roles WHERE rolname LIKE 'sktest%'`,
  );
  for (const { r } of rows) await state.pg.exec(`DROP OWNED BY "${r}"; DROP ROLE "${r}"`);
  await initializeCloudSchema({ ...opts, migrate: { allowBreaking: true } });
});

// APP-LIFE-506, STA-487
describe("the uninstall of an app whose first install stopped before its database setup", () => {
  it("finishes without the app's database role, and records no kept data", async () => {
    const fileAccess = [
      { types: ["image/png"], access: "read" as const, metadataWrite: false, rationale: "t" },
    ];
    await runAppUninstallDdl(opts, "planner", "Planner", fileAccess, false);
    expect(await countRetainedAppDataDsql(opts, "planner")).toBeNull();
  });
});

describe("what an app's database role reaches in app_data", () => {
  beforeEach(async () => {
    await install("planner");
    await install("notes-app");
    await insert("planner__notes");
    await insert("notes_app__notes");
  });

  it("reads and writes the app's own tables, each of them", async () => {
    await as("planner", async () => {
      for (const name of await tables()) {
        if (!name.startsWith("planner__")) continue;
        await state.pg.query(`SELECT * FROM app_data."${name}"`);
        await state.pg.query(`DELETE FROM app_data."${name}"`);
      }
      await insert("planner__notes", "2");
      await state.pg.query(`UPDATE app_data.planner__notes SET body = 'b'`);
      // The save of a channel's bytes watermark.
      await state.pg.query(
        `INSERT INTO app_data.planner___starkeep_byte_coverage VALUES ('u', 'n', 'h')`,
      );
    });
    expect((await state.pg.query(`SELECT id, body FROM app_data.planner__notes`)).rows).toEqual([
      { id: "2", body: "b" },
    ]);
  });

  it.each([
    ["planner", "notes_app"],
    ["notes_app", "planner"],
    ["starkeep_drive", "planner"],
  ])("gives %s no right on any table of %s (APP-DATA-162)", async (app, other) => {
    if (app === "starkeep_drive") await install("starkeep-drive", [], false);
    const others = (await tables()).filter((t) => t.startsWith(`${other}__`));
    expect(others).toEqual(
      ["_starkeep_byte_coverage", "_starkeep_node_watermarks", "_starkeep_sync_records", "notes"]
        .map((t) => `${other}__${t}`)
        .sort(),
    );
    await as(app, async () => {
      for (const name of others)
        for (const statement of [
          `SELECT * FROM app_data."${name}"`,
          `INSERT INTO app_data."${name}" DEFAULT VALUES`,
          `UPDATE app_data."${name}" SET node_id = 'x'`,
          `DELETE FROM app_data."${name}"`,
          `DROP TABLE app_data."${name}"`,
        ])
          await expect(state.pg.query(statement), statement).rejects.toThrow(
            /permission denied|must be owner/,
          );
      await expect(state.pg.query(`CREATE TABLE app_data.mine (id text)`)).rejects.toThrow(
        "permission denied for schema app_data",
      );
    });
  });

  it("gives no right on a table that comes later", async () => {
    await install("later");
    await state.pg.exec(`CREATE TABLE app_data.loose (id text)`);
    for (const app of ["planner", "notes_app"])
      for (const name of ["later__notes", "later___starkeep_byte_coverage", "loose"])
        await as(app, () =>
          expect(state.pg.query(`SELECT * FROM app_data."${name}"`), name).rejects.toThrow(
            "permission denied",
          ),
        );
  });

  it("lets every app read Drive's bytes watermark, and write none of it", async () => {
    await install("starkeep-drive", [], false);
    await as("planner", async () => {
      const coverage = `app_data.starkeep_drive___starkeep_byte_coverage`;
      await state.pg.query(`SELECT * FROM ${coverage}`);
      for (const statement of [
        `INSERT INTO ${coverage} VALUES ('u', 'n', 'h')`,
        `DELETE FROM ${coverage}`,
        `SELECT * FROM app_data.starkeep_drive___starkeep_node_watermarks`,
      ])
        await expect(state.pg.query(statement), statement).rejects.toThrow("permission denied");
    });
  });
});

describe("the tables of two apps with much the same names", () => {
  it("each have their own keys and indexes", async () => {
    const long = "a_table_with_a_name_that_takes_most_of_what_fits";
    await install("a", [table("b_c", ["body"]), table(long, ["body"])]);
    await install("a-b", [table("c", ["body"])]);
    const { rows } = await state.pg.query<{ t: string; n: number }>(
      `SELECT tablename AS t, count(*)::int AS n FROM pg_indexes WHERE schemaname = 'app_data'
       GROUP BY 1 ORDER BY 1`,
    );
    expect(rows.filter((r) => !r.t.includes("_starkeep_"))).toEqual([
      { t: `a__${long}`, n: 4 },
      { t: "a__b_c", n: 4 },
      { t: "a_b__c", n: 4 },
    ]);
  });

  it("gain no second index when the app installs again", async () => {
    const count = async () =>
      (await state.pg.query(`SELECT indexname FROM pg_indexes WHERE schemaname = 'app_data'`)).rows
        .length;
    await install("planner", [table("notes", ["body"])]);
    const before = await count();
    await install("planner", [table("notes", ["body"])]);
    expect(await count()).toBe(before);
    await install("planner", [table("notes", ["body"], ["body", "id"])]);
    expect(await count()).toBe(before + 1);
  });
});

describe("a cloud with more apps than its database holds schemas", () => {
  it("installs eleven apps, and each reads its own rows alone (APP-DATA-161)", async () => {
    const apps = Array.from({ length: 11 }, (_, i) => `many${i}`);
    for (const app of apps) {
      await install(app);
      await as(app, () => insert(`${app}__notes`));
    }
    for (const app of apps) {
      await as(app, async () => {
        const { rows } = await state.pg.query(`SELECT user_id FROM app_data.${app}__notes`);
        expect(rows).toHaveLength(1);
        const other = apps[(apps.indexOf(app) + 1) % apps.length];
        await expect(state.pg.query(`SELECT 1 FROM app_data.${other}__notes`)).rejects.toThrow(
          "permission denied",
        );
      });
    }
  });
});

describe("an app's data after its uninstall", () => {
  beforeEach(async () => {
    await install("planner", [table("notes"), table("dropped")]);
    await install("planner", [table("notes")]);
    await install("planner-b");
    await insert("planner__notes");
    await insert("planner__dropped");
    await insert("planner_b__notes");
  });

  it("comes back with the app", async () => {
    await uninstall("planner");
    // The row of the dropped table counts too, because a deletion takes it.
    expect((await countRetainedAppDataDsql(opts, "planner"))?.totalRows).toBe(2);
    await install("planner");
    await as("planner", async () => {
      expect((await state.pg.query(`SELECT id FROM app_data.planner__notes`)).rows).toEqual([
        { id: "1" },
      ]);
    });
  });

  // STA-487
  it("stays kept when a reinstall fails and the app is uninstalled again (APP-LIFE-510)", async () => {
    const kept = async () => (await countRetainedAppDataDsql(opts, "planner"))?.totalRows;
    await uninstall("planner");
    // The reinstall stopped before its database setup, then after it.
    await uninstall("planner");
    expect(await kept()).toBe(2);
    await install("planner");
    expect(await kept()).toBeUndefined();
    await uninstall("planner");
    expect(await kept()).toBe(2);
  });

  it("goes with its deletion, down to a table that the manifest dropped, and takes no other app's", async () => {
    await uninstall("planner");
    await runAppDataDeleteDdl(opts, "planner");
    expect((await tables()).filter((t) => !t.startsWith("planner_b__"))).toEqual([]);
    expect((await state.pg.query(`SELECT id FROM app_data.planner_b__notes`)).rows).toHaveLength(1);
    expect(
      (await state.pg.query(`SELECT 1 FROM pg_roles WHERE rolname = 'sktest_app_planner'`)).rows,
    ).toEqual([]);
    expect(await countRetainedAppDataDsql(opts, "planner")).toBeNull();
    // A replay after a drop that hid the answer.
    await runAppDataDeleteDdl(opts, "planner");
  });
});

describe("the tables that all users of an app keep together (STA-463)", () => {
  const shared = (
    name: string,
    changeBy: AppSharedTable["changeBy"],
    belongsTo?: "groups",
  ): AppSharedTable => ({
    ...table(name, ["body"]),
    changeBy,
    ...(belongsTo ? { in: belongsTo } : {}),
  });
  const TODOS = `app_data.league___starkeep_set_todos`;
  const add = (id: string, author: string) =>
    as("league", () =>
      state.pg.query(
        `INSERT INTO ${TODOS} (user_id, id, updated_at, node_id, created_by)
         VALUES ('set-everyone', $1, 't', 'n', $2)`,
        [id, author],
      ),
    );
  const entries = async () =>
    (await state.pg.query(`SELECT id, created_by FROM ${TODOS} ORDER BY 1`)).rows;
  const registered = async () => {
    const { rows } = await state.pg.query<Record<string, string | null>>(
      `SELECT * FROM platform.app_syncable_namespaces WHERE app_id = 'league'`,
    );
    const names = (json: string | null | undefined) =>
      json == null
        ? null
        : (JSON.parse(json) as { name: string; changeBy?: string }[]).map((t) =>
            t.changeBy ? `${t.name} by ${t.changeBy}` : t.name,
          );
    return { personal: names(rows[0]?.tables_json), shared: names(rows[0]?.shared_tables_json) };
  };

  it("stand under names of their own, and the registry lists them apart", async () => {
    await install("league", [table("drafts")], false, [shared("todos", "everyone")]);
    expect((await tables()).filter((t) => t.startsWith("league__")).sort()).toEqual([
      "league___starkeep_byte_coverage",
      "league___starkeep_node_watermarks",
      "league___starkeep_set_todos",
      "league__drafts",
    ]);
    expect(await registered()).toEqual({ personal: ["drafts"], shared: ["todos by everyone"] });
    const { rows } = await state.pg.query<{ c: string; required: boolean }>(
      `SELECT column_name AS c, is_nullable = 'NO' AS required FROM information_schema.columns
       WHERE table_schema = 'app_data' AND table_name = 'league___starkeep_set_todos'`,
    );
    const required = new Map(rows.map((r) => [r.c, r.required]));
    expect(required.get("created_by")).toBe(true);
    expect(required.get("_starkeep_field_hlcs")).toBe(false);
    await add("1", "anna");
    await install("planner");
    await expect(as("planner", entries)).rejects.toThrow("permission denied");
  });

  it("need no personal table, and a dropped list leaves the registry", async () => {
    await install("league", [], false, [shared("todos", "author")]);
    expect(await registered()).toEqual({ personal: [], shared: ["todos by author"] });
    await install("league", [], false);
    expect(await registered()).toEqual({ personal: [], shared: null });
    // An app that never kept data gets no entry.
    await install("tool", [], false);
    const { rows } = await state.pg.query(
      `SELECT app_id FROM platform.app_syncable_namespaces WHERE app_id = 'tool'`,
    );
    expect(rows).toEqual([]);
  });

  it("follow a changed rule, and every entry keeps its author (APP-LIFE-641)", async () => {
    await install("league", [], false, [shared("todos", "everyone")]);
    await add("1", "anna");
    await add("2", "ben");
    const before = await entries();
    await install("league", [], false, [shared("todos", "author")]);
    expect(await registered()).toMatchObject({ shared: ["todos by author"] });
    expect(await entries()).toEqual(before);
  });

  it("come back after an uninstall, and go after a count of their entries (APP-LIFE-642)", async () => {
    await install("league", [table("drafts")], false, [shared("todos", "author")]);
    await add("1", "anna");
    await add("2", "ben");
    const before = await entries();
    await uninstall("league");
    await install("league", [table("drafts")], false, [shared("todos", "author")]);
    expect(await entries()).toEqual(before);
    await uninstall("league");
    expect((await countRetainedAppDataDsql(opts, "league"))?.tables).toEqual([
      { name: "drafts", rowCount: 0 },
      { name: "todos", rowCount: 2, shared: true },
    ]);
    await runAppDataDeleteDdl(opts, "league");
    expect((await tables()).filter((t) => t.startsWith("league__"))).toEqual([]);
  });

  describe("name the data that they hold", () => {
    const TABLES = [shared("todos", "everyone"), shared("results", "author")];
    const setUp = (declared = TABLES) => install("league", [], false, declared);
    /** The ID of each table, in the registry entry or in the record of kept data. */
    const ids = async (registry = "app_syncable_namespaces") => {
      const { rows } = await state.pg.query<{ json: string | null }>(
        `SELECT shared_tables_json AS json FROM platform.${registry} WHERE app_id = 'league'`,
      );
      const listed = JSON.parse(rows[0]?.json ?? "[]") as { name: string; data?: string }[];
      return Object.fromEntries(listed.map(({ name, data }) => [name, data]));
    };
    /** As an installer from before the IDs writes the entry. */
    const withoutIds = async (registry = "app_syncable_namespaces") => {
      const { rows } = await state.pg.query<{ json: string }>(
        `SELECT shared_tables_json AS json FROM platform.${registry} WHERE app_id = 'league'`,
      );
      const old = (JSON.parse(rows[0]!.json) as object[]).map((t) => ({ ...t, data: undefined }));
      const update = `UPDATE platform.${registry} SET shared_tables_json = $1 WHERE app_id = 'league'`;
      await state.pg.query(update, [JSON.stringify(old)]);
    };
    const RANDOM = expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown;

    it("by an ID that an update, a changed rule and a reinstall keep", async () => {
      await setUp([TABLES[0]!]);
      const first = await ids();
      expect(first).toEqual({ todos: RANDOM });
      await setUp([shared("todos", "author"), TABLES[1]!]);
      const second = await ids();
      expect(second).toEqual({ ...first, results: RANDOM });
      expect(second.results).not.toBe(second.todos);
      await uninstall("league");
      expect(await ids("retained_app_data")).toEqual(second);
      await setUp();
      expect(await ids()).toEqual(second);
    });

    it("by another ID after the deletion of the data", async () => {
      await setUp();
      const before = await ids();
      await uninstall("league");
      await runAppDataDeleteDdl(opts, "league");
      await setUp();
      const after = await ids();
      expect(after).toEqual({ todos: RANDOM, results: RANDOM });
      expect(after.todos).not.toBe(before.todos);
      expect(after.results).not.toBe(before.results);
    });

    it("by one fixed ID when they are from before the IDs", async () => {
      await setUp();
      await withoutIds();
      await setUp();
      expect(await ids()).toEqual({ todos: "first", results: "first" });
      await uninstall("league");
      await withoutIds("retained_app_data");
      await setUp();
      expect(await ids()).toEqual({ todos: "first", results: "first" });
      await uninstall("league");
      await runAppDataDeleteDdl(opts, "league");
      await setUp();
      expect(await ids()).toEqual({ todos: RANDOM, results: RANDOM });
    });

    it("by another ID also when the deletion stopped halfway", async () => {
      await setUp();
      const before = await ids();
      await uninstall("league");
      // The second table refuses to go, so its entries are still there.
      await state.pg.exec(
        `CREATE VIEW public.holds AS SELECT id FROM app_data.league___starkeep_set_todos`,
      );
      await expect(runAppDataDeleteDdl(opts, "league")).rejects.toThrow("depend");
      await state.pg.exec(`DROP VIEW public.holds`);
      expect((await tables()).filter((t) => t.includes("league___starkeep_set"))).toEqual([
        "league___starkeep_set_todos",
      ]);
      await setUp();
      const after = await ids();
      expect(after.todos).not.toBe(before.todos);
      expect(after.results).not.toBe(before.results);
    });
  });

  it("count before a deletion also when a version in between declared them no longer (APP-LIFE-642)", async () => {
    await install("league", [table("drafts")], false, [shared("todos", "everyone")]);
    await insert("league__drafts");
    await add("1", "anna");
    await add("2", "ben");
    await install("league", [], false);
    await uninstall("league");
    const counts = await countRetainedAppDataDsql(opts, "league");
    expect(counts?.tables).toEqual([
      { name: "todos", rowCount: 2, shared: true },
      { name: "drafts", rowCount: 1 },
    ]);
    expect(counts?.totalRows).toBe(3);
  });

  it("count the files too when a version in between kept none any more", async () => {
    await install("league", [], true);
    await state.pg.query(
      `INSERT INTO app_data.league___starkeep_sync_records
         (user_id, id, object_storage_key, content_hash, mime_type, size_bytes, origin_app_id,
          created_at, updated_at, node_id)
       VALUES ('anna', 'k', 'k', 'h', 'text/plain', 7, 'league', 'x', 'x', 'c')`,
    );
    await install("league", [], false);
    await uninstall("league");
    const counts = await countRetainedAppDataDsql(opts, "league");
    // The deletion takes every file of the app, whatever the last version declared.
    expect(counts?.files).toEqual({ count: 1, totalBytes: 7 });
    // Without a file, the confirmation of the deletion names none.
    await install("planner", [], true);
    await install("planner", [], false);
    await uninstall("planner");
    expect(await countRetainedAppDataDsql(opts, "planner")).toMatchObject({ files: null });
  });

  describe("with groups (STA-625)", () => {
    const TASKS = `app_data.league___starkeep_group_tasks`;
    const GROUP = "set-6b0a3c52-7d0e-4a55-9a46-0c1f0f6f7a11";
    const withGroups = () =>
      install("league", [table("drafts")], false, [
        shared("todos", "everyone"),
        shared("tasks", "everyone", "groups"),
      ]);
    const addTask = (id: string) =>
      as("league", () =>
        state.pg.query(
          `INSERT INTO ${TASKS} (user_id, id, updated_at, node_id, created_by)
           VALUES ($1, $2, 't', 'n', 'anna')`,
          [GROUP, id],
        ),
      );
    const addGroup = async () => {
      await state.pg.query(
        `INSERT INTO platform.app_groups (app_id, id, owner_user_id) VALUES ('league', $1, 'anna')`,
        [GROUP],
      );
      await state.pg.query(
        `INSERT INTO platform.app_group_members VALUES ('league', $1, 'ben', 'write')`,
        [GROUP],
      );
    };
    const lists = async () => [
      ...(await state.pg.query(`SELECT * FROM platform.app_groups`)).rows,
      ...(await state.pg.query(`SELECT * FROM platform.app_group_members`)).rows,
    ];
    const row = async (from: string) =>
      (
        await state.pg.query<Record<string, string | null>>(
          `SELECT * FROM platform.${from} WHERE app_id = 'league'`,
        )
      ).rows[0]!;

    it("stand under a name and in a registry column that no request for all users' entries reads", async () => {
      await withGroups();
      expect(await tables()).toContain("league___starkeep_group_tasks");
      const entry = await row("app_syncable_namespaces");
      expect(entry["shared_tables_json"]).toContain('"todos"');
      expect(entry["shared_tables_json"]).not.toContain('"tasks"');
      expect(JSON.parse(entry["group_tables_json"]!)).toMatchObject([
        { name: "tasks", changeBy: "everyone", in: "groups" },
      ]);
      await install("league", [table("drafts")], false, [shared("todos", "everyone")]);
      expect((await row("app_syncable_namespaces"))["group_tables_json"]).toBeNull();
    });

    it("name their data by an ID that a reinstall keeps and a deletion renews", async () => {
      const id = async () => {
        const json = (await row("app_syncable_namespaces"))["group_tables_json"];
        return (JSON.parse(json!) as { data?: string }[])[0]!.data;
      };
      await withGroups();
      const first = await id();
      expect(first).toMatch(/^[0-9a-f-]{36}$/);
      await uninstall("league");
      await withGroups();
      expect(await id()).toBe(first);
      await uninstall("league");
      await runAppDataDeleteDdl(opts, "league");
      await withGroups();
      expect(await id()).toMatch(/^[0-9a-f-]{36}$/);
      expect(await id()).not.toBe(first);
    });

    it("keep the lists of people out of reach of every app's role", async () => {
      await withGroups();
      await addGroup();
      for (const name of ["app_groups", "app_group_members"]) {
        const read = () => state.pg.query(`SELECT * FROM platform.${name}`);
        await expect(as("league", read)).rejects.toThrow("permission denied");
      }
    });

    it("come back with their people after an uninstall, and go after a count of their entries (APP-LIFE-963)", async () => {
      await withGroups();
      await addGroup();
      await addTask("1");
      await addTask("2");
      const before = await lists();
      await uninstall("league");
      expect((await row("retained_app_data"))["group_tables_json"]).toContain('"tasks"');
      expect(await lists()).toEqual(before);
      await withGroups();
      expect(await lists()).toEqual(before);
      expect((await state.pg.query(`SELECT id FROM ${TASKS} ORDER BY 1`)).rows).toHaveLength(2);
      await uninstall("league");
      const counts = await countRetainedAppDataDsql(opts, "league");
      expect(counts?.tables).toContainEqual({ name: "tasks", rowCount: 2, groups: true });
      expect(counts?.totalRows).toBe(2);
      expect(deletionSummary(counts!)).toContain("tasks (in groups of the app's users): 2 rows");
      await runAppDataDeleteDdl(opts, "league");
      expect(await lists()).toEqual([]);
      expect((await tables()).filter((t) => t.startsWith("league__"))).toEqual([]);
    });

    /** Deletes the kept data, and stops before the change with this number. Answers the number of changes. */
    const deleteUntil = async (stopAt: number) => {
      const query = state.pg.query.bind(state.pg);
      let changes = 0;
      const watched = vi.spyOn(state.pg, "query").mockImplementation((async (
        text: string,
        values?: unknown[],
      ) => {
        if (!/^\s*select/i.test(text) && ++changes === stopAt) throw new Error("It stopped");
        return query(text, values);
      }) as typeof state.pg.query);
      try {
        await runAppDataDeleteDdl(opts, "league");
      } finally {
        watched.mockRestore();
      }
      return changes;
    };
    /** The groups with an entry and without a record. Their IDs would name a new group of anybody. */
    const openToAnybody = async () =>
      (await tables()).includes("league___starkeep_group_tasks")
        ? (
            await state.pg.query(
              `SELECT user_id FROM ${TASKS} WHERE user_id NOT IN (SELECT id FROM platform.app_groups)`,
            )
          ).rows
        : [];

    it("open to nobody else after a deletion stopped anywhere, also when the app comes back (APP-LIFE-963)", async () => {
      const league = async () => {
        await withGroups();
        await addGroup();
        await addTask("1");
        await uninstall("league");
      };
      await league();
      const changes = await deleteUntil(Infinity);
      expect(changes).toBeGreaterThan(5);
      for (let stopAt = 1; stopAt <= changes; stopAt += 1) {
        await league();
        await expect(deleteUntil(stopAt), `change ${stopAt}`).rejects.toThrow("It stopped");
        expect(await openToAnybody(), `change ${stopAt}`).toEqual([]);
        await withGroups();
        expect(await openToAnybody(), `change ${stopAt}, installed again`).toEqual([]);
        await uninstall("league");
        await runAppDataDeleteDdl(opts, "league");
        expect(await lists(), `change ${stopAt}`).toEqual([]);
        expect((await tables()).filter((t) => t.startsWith("league__"))).toEqual([]);
        expect(await row("retained_app_data")).toBeUndefined();
      }
    });

    it("block no app without groups while upgrades 0013_app_groups and 0014_app_group_files wait halfway", async () => {
      // The states after each of their changes, from the last one back to the first.
      for (const undo of [
        "ALTER TABLE platform.app_syncable_namespaces DROP COLUMN group_files_enabled",
        "ALTER TABLE platform.retained_app_data DROP COLUMN group_files_enabled",
        "ALTER TABLE platform.app_syncable_namespaces DROP COLUMN group_tables_json",
        "ALTER TABLE platform.retained_app_data DROP COLUMN group_tables_json",
        "DROP TABLE platform.app_group_members",
        "DROP TABLE platform.app_groups",
      ]) {
        await state.pg.exec(undo);
        await install("planner", [table("notes")], true, [shared("todos", "everyone")]);
        await uninstall("planner");
        await runAppDataDeleteDdl(opts, "planner");
        expect(
          (await tables()).filter((t) => t.startsWith("planner__")),
          undo,
        ).toEqual([]);
      }
    });

    it("end with the app's data also when the lists hold more rows than one transaction may change", async () => {
      await withGroups();
      await state.pg.query(
        `INSERT INTO platform.app_groups SELECT 'league', 'g' || n, 'anna' FROM generate_series(1, 3200) n`,
      );
      await state.pg.query(`INSERT INTO platform.app_group_members
        SELECT 'league', 'g' || n % 2, 'p' || n, 'read' FROM generate_series(1, 3200) n`);
      await state.pg.query(`INSERT INTO platform.app_groups VALUES ('planner', 'g1', 'ben')`);
      await uninstall("league");
      state.mostChanged = 0;
      await runAppDataDeleteDdl(opts, "league");
      expect(await lists()).toMatchObject([{ app_id: "planner", id: "g1" }]);
      expect(state.mostChanged).toBeLessThanOrEqual(3000);
    });

    it("never become a table of all users, whatever the versions in between declared (APP-LIFE-640)", async () => {
      await withGroups();
      await addTask("1");
      await install("league", [table("drafts")], false, []);
      const refusal = async (names: { shared?: string[]; groups?: string[] }) =>
        appTablesRefusal(
          {
            appId: "league",
            stackPrefix: opts.stackPrefix,
            personal: [],
            shared: names.shared ?? [],
            groups: names.groups ?? [],
          },
          await createDsqlRegistry(opts).cloudTables(),
        );
      expect(await refusal({ shared: ["tasks"] })).toContain("where each row belongs to a group");
      expect(await refusal({ groups: ["tasks"] })).toBeNull();
      expect(await refusal({ groups: ["todos"] })).toContain("where all users of the app");
    });

    it("are described to an update with their kind", async () => {
      await withGroups();
      const stored = await createDsqlRegistry(opts).storedTables("league");
      expect(stored.map(({ name, shared: all, groups }) => [name, all, groups])).toEqual([
        ["drafts", false, undefined],
        ["todos", true, undefined],
        ["tasks", true, true],
      ]);
    });
  });

  describe("whose entries belong together or get numbers", () => {
    const GROUP_TASKS = "league___starkeep_group_tasks";
    const column = (name: string, type: "text" | "integer" = "text") =>
      ({ name, type, notNull: false, primaryKey: false }) as const;
    const tasks = (over: Partial<AppSharedTable> = {}, ...columns: ReturnType<typeof column>[]) =>
      ({
        ...shared("tasks", "everyone"),
        in: "groups",
        ...over,
        columns: [...table("tasks").columns, ...columns],
      }) as AppSharedTable;
    const numbered = tasks({ numberedBy: "number" }, column("number", "integer"));
    const LINKS = ["task_id", "also_task_id"].map((field) => ({ table: "tasks", field }));
    const comments = (
      over: Partial<AppSharedTable> = {},
      ...columns: ReturnType<typeof column>[]
    ) =>
      ({
        ...shared("comments", "author"),
        in: "groups",
        belongsTo: LINKS.slice(0, 1),
        ...over,
        columns: [...table("comments").columns, column("task_id"), ...columns],
      }) as AppSharedTable;
    const league = (...sharedTables: AppSharedTable[]) =>
      install("league", [], false, sharedTables);
    const declared = async (from = "app_syncable_namespaces") => {
      const { rows } = await state.pg.query<{ json: string | null }>(
        `SELECT group_tables_json AS json FROM platform.${from} WHERE app_id = 'league'`,
      );
      const list = JSON.parse(rows[0]?.json ?? "[]") as Partial<AppSharedTable>[];
      return Object.fromEntries(list.map((t) => [t.name, t.belongsTo ?? t.numberedBy]));
    };
    const indexesOf = async (name: string) =>
      (
        await state.pg.query<{ indexdef: string }>(
          `SELECT indexdef FROM pg_indexes WHERE tablename = $1 ORDER BY 1`,
          [name],
        )
      ).rows.map(({ indexdef }) => indexdef.replace(/ ON .*USING btree/, ""));
    const numberIndex = `CREATE UNIQUE INDEX "${GROUP_TASKS}$number$number" (user_id, number)`;
    const addTask = (owner: string, id: string, number: number | null) =>
      as("league", () =>
        state.pg.query(
          `INSERT INTO app_data.${GROUP_TASKS} (user_id, id, updated_at, node_id, created_by, number)
           VALUES ($1, $2, 't', 'n', 'anna', $3)`,
          [owner, id, number],
        ),
      );
    const problems = async (...next: AppSharedTable[]) =>
      tableChangeProblems(await createDsqlRegistry(opts).storedTables("league"), {
        name: "League",
        infraRequirements: { appSharedData: { tables: next } },
      });

    afterEach(() => {
      state.indexLooks = 0;
    });

    it("keep their declaration in the registry, over an uninstall that keeps the data too", async () => {
      await league(numbered, comments());
      const both = { tasks: "number", comments: [{ table: "tasks", field: "task_id" }] };
      expect(await declared()).toEqual(both);
      await uninstall("league");
      expect(await declared("retained_app_data")).toEqual(both);
      await league(numbered, comments());
      expect(await declared()).toEqual(both);
    });

    it("lose the declaration with a version that leaves it out", async () => {
      await league(tasks(), comments());
      await league(tasks(), comments({ belongsTo: undefined }));
      expect(await declared()).toEqual({ tasks: undefined, comments: undefined });
    });

    it("get one unique index for the numbers, and one for each link that holds the keys", async () => {
      const relations = {
        ...shared("relations", "everyone"),
        indexes: [],
        in: "groups",
        belongsTo: ["from_id", "to_id"].map((field) => ({ table: "tasks", field })),
        columns: ["from_id", "to_id"].map((name) => ({
          ...column(name),
          notNull: true,
          primaryKey: true,
        })),
      } as AppSharedTable;
      const links = async (name: string) =>
        (await indexesOf(`league___starkeep_group_${name}`)).flatMap(
          (d) => /\((?:user_id, )(?:task_id|from_id|to_id).*/.exec(d)?.[0] ?? [],
        );
      const found = "(user_id, task_id) INCLUDE (id, deleted_at)";
      for (let n = 0; n < 2; n += 1) await league(numbered, comments(), relations);
      expect(await indexesOf(GROUP_TASKS)).toContain(numberIndex);
      expect(await links("comments")).toEqual([found]);
      // The primary key leads to the entries by its first field.
      expect((await links("relations")).sort()).toEqual([
        "(user_id, from_id, to_id)",
        "(user_id, to_id) INCLUDE (from_id, deleted_at)",
      ]);

      await runAppUninstallDdl(opts, "league", "League", [], false);
      await runAppDataDeleteDdl(opts, "league");
      // The new index also serves an app that declares one on the field alone.
      const indexes = [{ columns: ["task_id"] }, { columns: ["task_id", "body"] }];
      await league(numbered, comments({ indexes, belongsTo: undefined }));
      expect(await links("comments")).toEqual(["(user_id, task_id)", "(user_id, task_id, body)"]);
      await league(numbered, comments({ indexes }));
      expect((await links("comments")).sort()).toEqual([found, "(user_id, task_id, body)"]);
      // The next install builds none of them again.
      const built = async () =>
        (await state.pg.query(`SELECT indexrelid FROM pg_index ORDER BY 1`)).rows;
      const before = await built();
      await league(numbered, comments({ indexes }));
      expect(await built()).toEqual(before);
    });

    it("keep the index of the numbers when their field also names an entry", async () => {
      const both = { ...numbered, belongsTo: [{ table: "comments", field: "number" }] };
      for (let n = 0; n < 2; n += 1) await league(both, comments({ belongsTo: undefined }));
      expect(await indexesOf(GROUP_TASKS)).toContain(numberIndex);
    });

    it("find what belongs to a deleted entry without a look at the others", async () => {
      await league(numbered, comments({ belongsTo: LINKS }, column("also_task_id")));
      const comment = (prefix: string, count: number, task: string | null, also: string | null) =>
        state.pg.query(
          `INSERT INTO app_data.league___starkeep_group_comments
             (user_id, id, task_id, also_task_id, updated_at, node_id, created_by)
           SELECT 'g1', $1 || i, $3, $4, '0000000f4240:0000:old', 'old', 'anna'
           FROM generate_series(1, $2::int) i`,
          [prefix, count, task, also],
        );
      const at = "0000000f4240:0000:old";
      await state.pg.query(
        `INSERT INTO app_data.${GROUP_TASKS} (user_id, id, updated_at, node_id, created_by)
         VALUES ('g1', 't1', $1, 'old', 'anna')`,
        [at],
      );
      await comment("other-", 300, "t2", "t2");
      await comment("both-", 2, "t1", "t1");
      await comment("also-", 3, null, "t1");
      await state.pg.query("VACUUM ANALYZE");
      await state.pg.exec("SET enable_seqscan = off; SET enable_bitmapscan = off");
      const plans: string[] = [];
      const client = {
        async query(text: string, values: unknown[] = []) {
          if (/_group_comments"/.test(text)) {
            const { rows } = await state.pg.query(`EXPLAIN ${text}`, values);
            plans.push(rows.map((row) => Object.values(row as object)[0]).join("\n"));
          }
          return state.pg.query<Record<string, unknown>>(text, values);
        },
        async end() {},
      };
      try {
        await as("league", async () => {
          const namespace = (await loadGroupNamespace(client, "league"))!;
          const writer = { personId: "anna", mayWrite: true, mayDeleteAny: false };
          const clock = createHLCClock({ nodeId: "cloud" });
          await new DsqlSharedEntryApplier(client, namespace, "g1", writer, clock).apply({
            appId: "league",
            timestamp: { wallTime: 1, counter: 0, nodeId: "cloud" },
            table: "tasks",
            op: "delete",
            where: { id: "t1" },
          });
        });
      } finally {
        await state.pg.exec("RESET enable_seqscan; RESET enable_bitmapscan");
      }
      const name = "league___starkeep_group_comments";
      // The two questions, the entries, their deletion, and the newest time of the table.
      expect(plans.map((plan) => /Index (?:Only )?Scan using "(.*?)"/.exec(plan)?.[0])).toEqual([
        `Index Only Scan using "${name}$task_id$parts"`,
        `Index Only Scan using "${name}$also_task_id$parts"`,
        `Index Scan using "${name}$pk"`,
        `Index Scan using "${name}$pk"`,
        `Index Only Scan using "${name}$news"`,
      ]);
      const { rows } = await state.pg.query(
        `SELECT id FROM app_data.${name} WHERE deleted_at IS NOT NULL ORDER BY id`,
      );
      expect(rows.map((row) => (row as { id: string }).id)).toEqual([
        ...["also-1", "also-2", "also-3"],
        ...["both-1", "both-2"],
      ]);
    });

    it("refuse a number that another entry of the group has, and no entry without one", async () => {
      await league(numbered);
      await addTask("g1", "1", 1);
      await addTask("g2", "1", 1);
      await addTask("g1", "2", null);
      await addTask("g1", "3", null);
      await expect(addTask("g1", "4", 1)).rejects.toMatchObject({
        code: "23505",
        constraint: `${GROUP_TASKS}$number$number`,
      });
    });

    it("wait for the index before the registry names the field", async () => {
      await league(tasks());
      state.indexLooks = 2;
      await league(numbered);
      expect(state.indexLooks).toBe(0);
      expect(await declared()).toEqual({ tasks: "number" });
    });

    it("stop an install whose index never gets ready, and take the next one", async () => {
      await league(tasks());
      state.indexLooks = Infinity;
      const impatient = { ...opts, numberIndexWaitMs: 0 };
      await expect(
        runAppInstallDdl(impatient, "league", [], false, [], false, [], false, [numbered]),
      ).rejects.toThrow('did not finish the index for the numbers in "number"');
      expect(await declared()).toEqual({ tasks: undefined });
      expect(await indexesOf(GROUP_TASKS)).not.toContain(numberIndex);
      state.indexLooks = 0;
      // The field stands in the table by now, and nobody has filled it.
      expect(await problems(numbered)).toEqual([]);
      await league(numbered);
      expect(await declared()).toEqual({ tasks: "number" });
      expect(await indexesOf(GROUP_TASKS)).toContain(numberIndex);
    });

    it("keep the numbers and their index over a step back, and refuse them in an ordinary field", async () => {
      const plain = tasks({}, column("number", "integer"));
      await league(numbered);
      await addTask("g1", "1", 1);
      await league(tasks());
      expect(await problems(numbered)).toEqual([]);
      expect(await problems(plain)).toEqual([
        'League must keep "numberedBy": "number" in "tasks", because Starkeep has numbered the entries in this field.',
      ]);
      await uninstall("league");
      await league(numbered);
      expect(await indexesOf(GROUP_TASKS)).toContain(numberIndex);

      await uninstall("league");
      await runAppDataDeleteDdl(opts, "league");
      const exists = [
        'League cannot name "number" in "tasks" for the numbers of Starkeep, because the field exists already and can hold one number twice. Add a new field instead.',
      ];
      await league(plain);
      expect(await problems(numbered)).toEqual(exists);
      await addTask("g1", "1", 1);
      await league(tasks());
      expect(await problems(numbered)).toEqual(exists);
    });

    it("take an index that the app declares on a field called number for no numbers of Starkeep", async () => {
      const indexes = [{ columns: ["number"] }, { columns: ["body", "number"] }];
      const plain = tasks({ indexes }, column("number", "integer"));
      await league(plain);
      expect(await problems(plain)).toEqual([]);
      expect(await problems(numbered)).toEqual([
        'League cannot name "number" in "tasks" for the numbers of Starkeep, because the field exists already and can hold one number twice. Add a new field instead.',
      ]);
    });
  });

  describe("with files", () => {
    const FILES = "app_data.league___starkeep_shared_files";
    const withFiles = (sharedFiles = true) =>
      install("league", [], false, [shared("todos", "everyone")], sharedFiles);
    const addFile = (id: string, kept: boolean) =>
      as("league", () =>
        state.pg.query(
          `INSERT INTO ${FILES} (user_id, id, mime_type, size_bytes, content_hash, created_by, created_at, kept_at)
           VALUES ('set-everyone', $1, 'image/png', 7, 'h', 'anna', now(), ${kept ? "now()" : "NULL"})`,
          [id],
        ),
      );
    const files = async () => (await state.pg.query(`SELECT * FROM ${FILES} ORDER BY id`)).rows;
    const flag = async (from = "app_syncable_namespaces") =>
      (
        await state.pg.query<{ f: boolean | null }>(
          `SELECT shared_files_enabled AS f FROM platform.${from} WHERE app_id = 'league'`,
        )
      ).rows[0]?.f;

    it("gain a table that the app's role alone reaches, and that no list of tables names", async () => {
      await withFiles();
      expect(await flag()).toBe(true);
      expect(await registered()).toEqual({ personal: [], shared: ["todos by everyone"] });
      await addFile("1", true);
      expect(await files()).toHaveLength(1);
      await install("planner");
      await expect(as("planner", files)).rejects.toThrow("permission denied");
      expect(await tables()).not.toContain("planner___starkeep_shared_files");
    });

    it("stay out of reach without the entry, and come back with it (APP-LIFE-784)", async () => {
      await withFiles();
      await addFile("1", true);
      const before = await files();
      await withFiles(false);
      expect(await flag()).toBe(false);
      expect(await files()).toEqual(before);
      await withFiles();
      expect(await flag()).toBe(true);
      expect(await files()).toEqual(before);
    });

    it("come back after an uninstall, and go with the app's data (APP-LIFE-783)", async () => {
      await withFiles();
      await addFile("1", true);
      const before = await files();
      await uninstall("league");
      expect(await flag("retained_app_data")).toBe(true);
      await withFiles();
      expect(await files()).toEqual(before);
      await uninstall("league");
      // Two of the three files are confirmed. Members keep no files of their own.
      await addFile("2", true);
      await addFile("3", false);
      const counts = await countRetainedAppDataDsql(opts, "league");
      expect(counts).toMatchObject({ files: null, sharedFiles: { count: 2, totalBytes: 14 } });
      expect(counts?.tables).toEqual([{ name: "todos", rowCount: 0, shared: true }]);
      await runAppDataDeleteDdl(opts, "league");
      expect((await tables()).filter((t) => t.startsWith("league__"))).toEqual([]);
    });

    /** What the registry says about the files of all users, and about those of groups. */
    const kinds = async (from = "app_syncable_namespaces") => {
      const { rows } = await state.pg.query<Record<string, boolean | null>>(
        `SELECT shared_files_enabled AS all, group_files_enabled AS groups
         FROM platform.${from} WHERE app_id = 'league'`,
      );
      return [rows[0]?.all, rows[0]?.groups];
    };
    const withKinds = (all: boolean, groups: boolean) =>
      install(
        "league",
        [],
        false,
        [shared("todos", "everyone"), shared("tasks", "everyone", "groups")],
        all,
        groups,
      );

    it("belong to all users, to groups or to both, and one table holds them", async () => {
      for (const [all, groups] of [
        [false, true],
        [true, true],
        [true, false],
        [false, false],
      ] as const) {
        await withKinds(all, groups);
        expect(await kinds()).toEqual([all, groups]);
        expect((await tables()).filter((t) => t.endsWith("_files"))).toEqual([
          "league___starkeep_shared_files",
        ]);
      }
    });

    it("of all users stay stored and closed under a version with files in groups alone (APP-LIFE-1193)", async () => {
      await withKinds(true, false);
      await addFile("1", true);
      const before = await files();
      await withKinds(false, true);
      expect(await kinds()).toEqual([false, true]);
      expect(await files()).toEqual(before);
      await withKinds(true, false);
      expect(await kinds()).toEqual([true, false]);
      expect(await files()).toEqual(before);
    });

    it("of groups stay with an uninstall, those of a deleted group too, and go with the app's data (APP-LIFE-1192)", async () => {
      const [living, deleted] = [1, 2].map((n) => `set-00000000-0000-4000-8000-00000000000${n}`);
      await withKinds(true, true);
      for (const [group, at] of [
        [living, null],
        [deleted, 5],
      ]) {
        await state.pg.query(
          `INSERT INTO platform.app_groups (app_id, id, owner_user_id, deleted_at_ms) VALUES ('league', $1, 'anna', $2)`,
          [group, at],
        );
      }
      await addFile("1", true);
      for (const [owner, id, times] of [
        [living, "2", "now(), NULL"],
        [living, "3", "now(), NULL"],
        [living, "4", "NULL, NULL"],
        // The cloud marked one file of the deleted group, and stopped before the other.
        [deleted, "5", "NULL, now()"],
        [deleted, "6", "now(), NULL"],
      ] as const) {
        await as("league", () =>
          state.pg.query(
            `INSERT INTO ${FILES} (user_id, id, mime_type, size_bytes, content_hash, created_by, created_at, kept_at, removed_at)
             VALUES ($1, $2, 'image/png', 7, 'h', 'anna', now(), ${times})`,
            [owner, id],
          ),
        );
      }
      const before = await files();
      const groups = async () =>
        (await state.pg.query(`SELECT * FROM platform.app_groups ORDER BY id`)).rows;
      const listed = await groups();
      await uninstall("league");
      expect(await kinds("retained_app_data")).toEqual([true, true]);
      expect(await files()).toEqual(before);
      await withKinds(true, true);
      expect(await files()).toEqual(before);
      expect(await groups()).toEqual(listed);

      await uninstall("league");
      const counts = await countRetainedAppDataDsql(opts, "league");
      expect(counts).toMatchObject({
        files: null,
        sharedFiles: { count: 1, totalBytes: 7 },
        groupFiles: { count: 3, totalBytes: 21 },
      });
      expect(await files()).toEqual(before);
      await runAppDataDeleteDdl(opts, "league");
      expect((await tables()).filter((t) => t.startsWith("league__"))).toEqual([]);
      expect(await groups()).toEqual([]);
      await withKinds(true, true);
      expect(await files()).toEqual([]);
    });

    it("of groups alone count without a line about all users", async () => {
      await withKinds(false, true);
      await as("league", () =>
        state.pg.query(
          `INSERT INTO ${FILES} (user_id, id, mime_type, size_bytes, content_hash, created_by, created_at, kept_at)
           VALUES ('set-00000000-0000-4000-8000-000000000001', '1', 'image/png', 7, 'h', 'anna', now(), now())`,
        ),
      );
      await uninstall("league");
      expect(await countRetainedAppDataDsql(opts, "league")).toMatchObject({
        sharedFiles: null,
        groupFiles: { count: 1, totalBytes: 7 },
      });
    });

    it("count before a deletion also when the last version declared none (APP-LIFE-783)", async () => {
      await withFiles();
      await addFile("1", true);
      await withFiles(false);
      await uninstall("league");
      expect(await countRetainedAppDataDsql(opts, "league")).toMatchObject({
        sharedFiles: { count: 1, totalBytes: 7 },
      });
      await install("planner");
      await uninstall("planner");
      expect(await countRetainedAppDataDsql(opts, "planner")).toMatchObject({ sharedFiles: null });
    });
  });

  it("never take over a personal table, whatever the versions in between declared (APP-LIFE-640)", async () => {
    const registry = createDsqlRegistry(opts);
    const refusal = async (personal: string[], shared: string[]) =>
      appTablesRefusal(
        {
          appId: "league",
          stackPrefix: "sktest",
          personal: tablesOfApp({ tables: personal.map((name) => ({ name })), files: false }),
          shared,
        },
        await registry.cloudTables(),
      );
    await install("league", [table("notes")], false, [shared("todos", "author")]);
    // A version in between declares neither table, and then the app goes.
    await install("league", [table("other")], false);
    for (const step of [async () => {}, () => uninstall("league")]) {
      await step();
      expect(await refusal([], ["notes"])).toContain("table notes");
      expect(await refusal(["todos"], [])).toContain("table todos");
      expect(await refusal(["notes"], ["todos"])).toBeNull();
    }
  });
});

describe("the accounts limited to an app, when the app goes", () => {
  const choices = async () =>
    (
      await state.pg.query(
        `SELECT a.user_id, a.all_apps, e.app_id FROM platform.accounts a
         LEFT JOIN platform.app_entitlements e ON e.user_id = a.user_id ORDER BY 1, 3`,
      )
    ).rows.map((r) => Object.values(r as object).join(" "));

  beforeEach(async () => {
    await install("planner");
    await state.pg.exec(`
      INSERT INTO platform.accounts VALUES ('both', false), ('every', true), ('only', false);
      INSERT INTO platform.app_entitlements VALUES
        ('both', 'photos'), ('both', 'planner'), ('only', 'planner');
    `);
  });

  it("keep it through an uninstall that keeps the data, and lose it with the data (APP-LIFE-324)", async () => {
    const before = await choices();
    await uninstall("planner");
    expect(await choices()).toEqual(before);
    await runAppDataDeleteDdl(opts, "planner");
    // An account that could use this app alone now has no app, never every app.
    expect(await choices()).toEqual(["both false photos", "every true ", "only false "]);
    await install("planner");
    expect(await choices()).toEqual(["both false photos", "every true ", "only false "]);
  });

  it("do not stop the deletion on a cloud that has no such tables yet", async () => {
    await uninstall("planner");
    await state.pg.exec(`DROP TABLE platform.accounts; DROP TABLE platform.app_entitlements;`);
    await runAppDataDeleteDdl(opts, "planner");
    expect(await countRetainedAppDataDsql(opts, "planner")).toBeNull();
  });
});

describe("what an install checks in the cloud database", () => {
  it("is every table, whose each app table is, and which apps have data", async () => {
    await install("planner");
    await install("photos");
    await uninstall("photos");
    await state.pg.exec(
      `INSERT INTO platform.app_registry (app_id, version) VALUES ('planner', '1')`,
    );
    const registry = createDsqlRegistry(opts);
    const { tableCount, appTables, appIds } = await registry.cloudTables();
    const { rows } = await state.pg.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname IN
         ('common_data', 'platform', 'public_sharing', 'delegation', 'app_data')`,
    );
    expect(tableCount).toBe(rows[0]!.n);
    expect(appIds.sort()).toEqual(["photos", "planner"]);
    // An upgrade that still runs does not count for an app with shared tables (STA-463).
    const upgrades = async () => (await registry.cloudTables()).upgrades;
    expect(await upgrades()).toContain("0006_field_hlcs");
    await state.pg.exec(
      `UPDATE platform.schema_migrations SET finished_at = NULL WHERE id = '0006_field_hlcs'`,
    );
    expect(await upgrades()).not.toContain("0006_field_hlcs");
    expect(appTables).toHaveLength(8);
    for (const { name, writers } of appTables)
      expect(writers).toContain(`sktest_app_${name.split("__")[0]}`);
  });

  it("says so when the cloud is from before the move (CLOUD-SETUP-218)", async () => {
    await state.pg.exec(
      `DROP SCHEMA app_data CASCADE; DELETE FROM platform.schema_migrations WHERE id = '0003_app_data'`,
    );
    const behind = "The cloud database needs an upgrade before this checkout can use it.";
    await expect(createDsqlRegistry(opts).cloudTables()).rejects.toThrow(behind);
    await expect(runAppDataDeleteDdl(opts, "planner")).rejects.toThrow(behind);
  });

  // The move's target exists before the last table is in it. An install would
  // make the missing tables, empty, under the names that the move still needs,
  // and a deletion would report kept rows as none and drop half of the tables.
  it("says so while the move still runs, and changes no table (MIGRATE-036)", async () => {
    await install("planner");
    await insert("planner__notes");
    await uninstall("planner");
    await state.pg.exec(`
      UPDATE platform.schema_migrations SET finished_at = NULL WHERE id = '0003_app_data';
      ALTER TABLE app_data.planner__notes RENAME TO "planner$_notes";
    `);
    const before = await tables();
    for (const call of [
      () => createDsqlRegistry(opts).cloudTables(),
      () => countRetainedAppDataDsql(opts, "planner"),
      () => runAppDataDeleteDdl(opts, "planner"),
    ])
      await expect(call(), String(call)).rejects.toThrow(
        "The cloud database needs an upgrade before this checkout can use it.",
      );
    expect(await tables()).toEqual(before);
  });
});

describe("who reads which apps an account may use", () => {
  const CHOICES = ["platform.accounts", "platform.app_entitlements"];
  const reads = (app: string) =>
    as(app, () => Promise.allSettled(CHOICES.map((t) => state.pg.query(`SELECT * FROM ${t}`))));

  // A new cloud installs Drive after the upgrade that makes the tables, and the
  // cloud data server asks with Drive's role. Without the grant it could check
  // no account and would serve no app.
  it("only Drive's role, from its install on and after each redeploy", async () => {
    await install("starkeep-drive", []);
    await install("starkeep-drive", []);
    await install("planner");
    expect((await reads("starkeep_drive")).map((r) => r.status)).toEqual([
      "fulfilled",
      "fulfilled",
    ]);
    expect((await reads("planner")).map((r) => r.status)).toEqual(["rejected", "rejected"]);
    await as("starkeep_drive", () =>
      expect(state.pg.query(`INSERT INTO platform.accounts VALUES ('u', true)`)).rejects.toThrow(
        "permission denied",
      ),
    );
  });

  it("Drive installs on a cloud that has no such tables yet", async () => {
    await state.pg.exec(CHOICES.map((t) => `DROP TABLE ${t};`).join(""));
    await install("starkeep-drive", []);
  });
});

describe("an app from before the move to app_data", () => {
  it("updates in place, with its rows, its rights and no second index (MIGRATE-025)", async () => {
    await dropAllUserSchemas(state.pg);
    await initializeCloudSchema({
      ...opts,
      migrate: { allowBreaking: true, migrations: CLOUD_MIGRATIONS.slice(0, 2) },
    });
    await createOldAppSchema(state.pg, { id: "day-planner", tables: { notes: ["body"] } });
    await initializeCloudSchema({ ...opts, migrate: { allowBreaking: true } });
    const indexes = async () =>
      (
        await state.pg.query(
          `SELECT indexname FROM pg_indexes WHERE schemaname = 'app_data' ORDER BY 1`,
        )
      ).rows;
    const before = await indexes();

    await install("day-planner", [table("notes", ["body"]), table("more")]);
    expect((await indexes()).filter((i) => !JSON.stringify(i).includes("__more"))).toEqual(before);
    await as("day_planner", async () => {
      expect((await state.pg.query(`SELECT body FROM app_data.day_planner__notes`)).rows).toEqual([
        { body: "day-planner.notes" },
      ]);
      await insert("day_planner__more");
    });
    await uninstall("day-planner");
    await runAppDataDeleteDdl(opts, "day-planner");
    expect(await tables()).toEqual([]);
  });
});
