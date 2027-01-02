/**
 * The index for the news of an exchange (STA-675): which indexes an install gives a
 * table of app shared data, and that the cloud's exchange reads its news from them.
 * The real install and the real exchange meet on PGlite. Aurora DSQL plans and prices
 * a query in its own way, so `news-steps.ts` of `e2e-aws` holds the price.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import type { AppSharedTable } from "@starkeep/admin-manifest";
import { dropAllUserSchemas } from "../../../storage-aurora-dsql/__tests__/pglite-reset";

const state = vi.hoisted(() => ({
  pg: null as unknown as import("@electric-sql/pglite").PGlite,
  statements: [] as string[],
}));

vi.mock("@aws-sdk/dsql-signer", () => ({
  DsqlSigner: class {
    getDbConnectAuthToken = async () => "fake-token";
    getDbConnectAdminAuthToken = async () => "fake-admin-token";
  },
}));

vi.mock("pg", () => {
  async function query(config: string | { text: string }, values?: unknown[]) {
    const text = typeof config === "string" ? config : config.text;
    if (/AWS IAM|sys\.iam_pg_role_mappings/.test(text)) return { rows: [], rowCount: 0 };
    state.statements.push(text);
    const result = await state.pg.query(text.replace(/\bINDEX ASYNC\b/g, "INDEX"), values);
    return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
  }
  class FakePool {
    query = query;
    connect = async () => ({ query, release() {} });
    end = async () => {};
    on = () => this;
  }
  return { default: { Pool: FakePool, Client: class {} }, Pool: FakePool };
});

import { FILE_RECORDS_TABLE } from "@starkeep/common-data-api";
import { createHLCClock, serializeHLC } from "@starkeep/protocol-primitives";
import { runAppInstallDdl } from "../../src/dsql-ddl";
import { initializeCloudSchema } from "../../src/dsql-schema-init";
import { answerSharedExchange } from "../../../storage-aurora-dsql/src/app-syncable/shared-exchange";
import { PG_RAW_PARSERS } from "../../../storage-aurora-dsql/src/pg-timestamps";

const opts = {
  hostname: "fake.dsql.us-east-1.on.aws",
  region: "us-east-1",
  stackPrefix: "sktest",
  accountId: "123456789012",
  credentials: { accessKeyId: "AKIA", secretAccessKey: "secret" },
};
const text = (name: string, primaryKey = false) =>
  ({ name, type: "text", notNull: primaryKey, primaryKey }) as const;
const shared = (name: string, keys: string[], more: Partial<AppSharedTable> = {}) =>
  ({
    name,
    columns: [...keys.map((key) => text(key, true)), text("title"), text("state")],
    indexes: [],
    changeBy: "everyone",
    offline: true,
    ...more,
  }) as AppSharedTable;
const IN_GROUPS = { in: "groups" } as const;
const TABLES = [
  shared("labels", ["id"]),
  shared("tasks", ["id"], { ...IN_GROUPS, indexes: [{ columns: ["state"] }] }),
  shared("links", ["from_id", "to_id"], IN_GROUPS),
];
const STORED = {
  labels: "todo___starkeep_set_labels",
  tasks: "todo___starkeep_group_tasks",
  links: "todo___starkeep_group_links",
};
const OWN = { name: "drafts", columns: [text("id", true)], indexes: [] };
const install = (tables: readonly AppSharedTable[] = TABLES) =>
  runAppInstallDdl(opts, "todo", [], false, [OWN], true, [], false, [...tables]);

/** The secondary indexes of a table of `app_data`, by what they hold. */
async function indexesOf(table: string): Promise<string[]> {
  const { rows } = await state.pg.query<{ d: string }>(
    `SELECT indexdef AS d FROM pg_indexes
     WHERE schemaname = 'app_data' AND tablename = $1 AND indexname NOT LIKE '%$pk'`,
    [table],
  );
  return rows.map(({ d }) => d.slice(d.indexOf("("))).sort();
}
const news = (...keys: string[]) =>
  `(user_id, updated_at) INCLUDE (${[...keys, "node_id"].join(", ")})`;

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
  await install();
  state.statements.length = 0;
});

describe("the index for the news", () => {
  it("is the only one that the platform gives a table of app shared data", async () => {
    expect(await indexesOf(STORED.labels)).toEqual([news("id")]);
    expect(await indexesOf(STORED.tasks)).toEqual(["(user_id, state)", news("id")]);
    expect(await indexesOf(STORED.links)).toEqual([news("from_id", "to_id")]);
    // A person's own rows keep the two that their exchange reads.
    for (const own of ["todo__drafts", `todo__${FILE_RECORDS_TABLE}`]) {
      expect(await indexesOf(own)).toEqual([
        "(user_id, node_id, updated_at)",
        "(user_id, updated_at)",
      ]);
    }
  });

  it("comes to an installed app at its next install, in place of the two older ones", async () => {
    for (const table of Object.values(STORED)) {
      await state.pg.exec(`
        DROP INDEX app_data."${table}$news";
        CREATE INDEX "${table}$user_id$updated_at" ON app_data."${table}" (user_id, updated_at);
        CREATE INDEX "${table}$user_id$node_id$updated_at"
          ON app_data."${table}" (user_id, node_id, updated_at);
      `);
    }
    await install();
    expect(await indexesOf(STORED.labels)).toEqual([news("id")]);
    expect(await indexesOf(STORED.tasks)).toEqual(["(user_id, state)", news("id")]);
    expect(await indexesOf(STORED.links)).toEqual([news("from_id", "to_id")]);

    state.statements.length = 0;
    await install();
    expect(state.statements.filter((s) => /\b(CREATE|DROP)\b.* INDEX/.test(s))).toEqual([]);
  });

  it("comes whole at the next install when an update stopped before it dropped the older ones", async () => {
    await state.pg.exec(`CREATE INDEX "${STORED.tasks}$user_id$node_id$updated_at"
      ON app_data."${STORED.tasks}" (user_id, node_id, updated_at)`);
    await install();
    expect(await indexesOf(STORED.tasks)).toEqual(["(user_id, state)", news("id")]);
  });

  it("leaves an index that the app itself declares, and builds it once", async () => {
    const columns = ["node_id", "updated_at"];
    const tables = [shared("labels", ["id"], { indexes: [{ columns }] })];
    await install(tables);
    const both = ["(user_id, node_id, updated_at)", news("id")];
    expect(await indexesOf(STORED.labels)).toEqual(both);
    state.statements.length = 0;
    await install(tables);
    expect(await indexesOf(STORED.labels)).toEqual(both);
    expect(state.statements.filter((s) => /\b(CREATE|DROP)\b.* INDEX/.test(s))).toEqual([]);
  });
});

describe("an exchange", () => {
  const NOW = 1_800_000_000_000;
  const at = (n: number, nodeId = "cloud-1") =>
    serializeHLC({ wallTime: NOW - 60_000 + n, counter: 0, nodeId });
  const group = (n: number) => `set-00000000-0000-4000-8000-00000000000${n}`;
  const GROUPS = [1, 2, 3, 4, 5].map(group);
  const SETS = ["set-everyone", ...GROUPS];
  const ENTRIES = 40;
  const writer = { personId: "anna", mayWrite: true, mayDeleteAny: false };
  /** Each read of entries, with its plan. */
  let reads: { sql: string; plan: string }[] = [];

  const add = (table: string, set: string, n: number, by?: string) => {
    const keys = table === STORED.links ? ["from_id", "to_id"] : ["id"];
    const values = [set, ...keys.map((_, i) => `k${n % 7}-${i * n + (keys.length > 1 ? 0 : n)}`)];
    return state.pg.query(
      `INSERT INTO app_data."${table}" (user_id, ${keys.join(", ")}, title, updated_at, node_id, created_by)
       VALUES (${[...values, "x", at(n, by), by ?? "cloud-1", "anna"].map((_, i) => `$${i + 1}`).join(", ")})`,
      [...values, "x", at(n, by), by ?? "cloud-1", "anna"],
    );
  };
  const exchange = (marks: Readonly<Record<string, string>> = {}) =>
    answerSharedExchange(
      { sets: SETS.map((id) => ({ id, mark: marks[id] ?? null, changes: [] })) },
      {
        appId: "todo",
        setsOf: async () =>
          SETS.map((id) =>
            id === "set-everyone"
              ? { id, writer }
              : { id, writer, group: { id, owner: "anna", can: "owner" as const, people: [] } },
          ) as never,
        client: {
          async query(sql, values) {
            if (/"app_data"/.test(sql) && /^select/i.test(sql)) {
              const { rows } = await state.pg.query<Record<string, string>>(
                `EXPLAIN ${sql}`,
                values,
              );
              reads.push({ sql, plan: rows.map((r) => r["QUERY PLAN"]).join("\n") });
            }
            return (await state.pg.query(sql, values, { parsers: PG_RAW_PARSERS })) as {
              rows: Record<string, unknown>[];
            };
          },
          async end() {},
        },
        clockOf: async () => createHLCClock({ nodeId: "cloud-1" }),
        roomBytes: Infinity,
        now: () => NOW,
      },
    );
  const marksOf = ({ sets }: Awaited<ReturnType<typeof exchange>>) =>
    Object.fromEntries(sets.map(({ id, mark }) => [id, mark]));

  beforeEach(async () => {
    for (const set of SETS) {
      const tables = set === "set-everyone" ? [STORED.labels] : [STORED.tasks, STORED.links];
      for (const table of tables) for (let n = 1; n <= ENTRIES; n += 1) await add(table, set, n);
    }
    await state.pg.query("VACUUM ANALYZE");
    await state.pg.exec("SET enable_seqscan = off; SET enable_bitmapscan = off");
    reads = [];
    return () => state.pg.exec("RESET enable_seqscan; RESET enable_bitmapscan");
  });

  it("without news reads the index alone, once for each table of a set", async () => {
    const first = await exchange();
    expect(first.sets.map(({ news: n }) => n.length)).toEqual([40, 80, 80, 80, 80, 80]);
    reads = [];
    const rest = await exchange(marksOf(first));
    expect(rest.sets.flatMap(({ news: n }) => n)).toEqual([]);
    expect(reads).toHaveLength(1 + GROUPS.length * 2);
    for (const { plan } of reads) expect(plan).toMatch(/Index Only Scan using "?\S+\$news/);
  });

  it("with news reads the new entries by their keys, also with two key columns", async () => {
    const marks = marksOf(await exchange());
    await add(STORED.tasks, group(1), 41);
    await add(STORED.links, group(2), 41);
    await add(STORED.links, group(2), 42, "cloud-2");
    reads = [];
    const { sets } = await exchange(marks);
    const found = sets.flatMap(({ id, news: n }) =>
      n.map((e) => [id, e.table, e.row["updated_at"]]),
    );
    expect(found).toEqual([
      [group(1), "tasks", at(41)],
      [group(2), "links", at(41)],
      [group(2), "links", at(42, "cloud-2")],
    ]);
    const whole = reads.filter(({ sql }) => /select (\S+\.)?\*/.test(sql));
    expect(whole).toHaveLength(2);
    for (const { plan } of whole) {
      expect(plan).toMatch(/Index (Only )?Scan using "?\S+\$pk/);
      expect(plan).toMatch(/Index Cond: .*user_id/);
    }
  });
});
