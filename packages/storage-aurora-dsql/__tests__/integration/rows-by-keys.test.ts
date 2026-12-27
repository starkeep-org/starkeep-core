/**
 * The read of many app rows by keys of several columns: which rows come back for
 * each type that a key column can have, that no other member's row does, and the
 * form of the statement, which decides its speed on Aurora DSQL. PGlite runs the
 * statement, and the cloud tier runs it there.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import {
  LOGICAL_COLUMN_TYPES,
  pgColumnType,
  serializeHLC,
  type HLCTimestamp,
  type LogicalColumnType,
} from "@starkeep/protocol-primitives";
import {
  KEYS_WITH_EVERY_CONDITION,
  buildStoredRowsRead,
  storedRowKey,
} from "@starkeep/storage-adapter";
import type {
  AppSyncableNamespace,
  AppSyncableRowEntry,
  AppSyncableTableInfo,
} from "@starkeep/sync-engine";
import { DsqlAppSyncableApplier } from "../../src/app-syncable/apply.js";
import { assertOwnerScoped, OwnerScopePlugin } from "../../src/owner-scope.js";
import { PG_RAW_PARSERS } from "../../src/pg-timestamps.js";
import { compiler } from "../../src/query-builder.js";
import { createAppNodeWatermarks } from "../pg-cloud-schema.js";
import { createDatabasePool } from "../pglite-pool.js";

const { takeDatabase, releaseAll, closeAll } = createDatabasePool();
afterEach(releaseAll);
afterAll(closeAll);

const tableOf = (
  name: string,
  key: Readonly<Record<string, LogicalColumnType>>,
): AppSyncableTableInfo => ({
  name,
  pkColumns: Object.keys(key),
  columns: [
    ...Object.entries(key).map(([name, type]) => ({ name, type, notNull: true, primaryKey: true })),
    { name: "note", type: "text", notNull: false, primaryKey: false },
  ],
  fieldHlcs: true,
});
/** One table for each type, with a text column before the column of the type. */
const TYPED = LOGICAL_COLUMN_TYPES.map((type) => tableOf(`by_${type}`, { album: "text", k: type }));
const MIXED = tableOf("mixed", {
  done: "boolean",
  size: "bigint",
  ratio: "real",
  due: "timestamp",
  name: "text",
  rank: "integer",
});
const APP: AppSyncableNamespace = {
  appId: "app",
  tables: [...TYPED, MIXED],
  filesEnabled: false,
  tableNames: [...TYPED, MIXED].map((t) => t.name),
};

let pg: PGlite;
let statements: { text: string; values: unknown[]; rows: number }[];

beforeEach(async () => {
  pg = await takeDatabase();
  await pg.exec("CREATE SCHEMA app_data");
  for (const { name, columns, pkColumns } of APP.tables) {
    const declared = columns.map((c) => `${c.name} ${pgColumnType(c.type)}`).join(", ");
    await pg.exec(`CREATE TABLE app_data.app__${name} (user_id TEXT NOT NULL, ${declared},
      updated_at TEXT NOT NULL, node_id TEXT NOT NULL, deleted_at TEXT, _starkeep_field_hlcs TEXT,
      PRIMARY KEY (user_id, ${pkColumns.join(", ")}))`);
  }
  await createAppNodeWatermarks(pg, "app_data.app__");
  statements = [];
});

function applierOf(member: string, app = APP) {
  const query = async (text: string, values: unknown[] = []) => {
    assertOwnerScoped(text);
    const { rows } = await pg.query(text, values, { parsers: PG_RAW_PARSERS });
    statements.push({ text, values, rows: rows.length });
    return { rows: rows as Record<string, unknown>[] };
  };
  return new DsqlAppSyncableApplier(
    { query, async end() {} },
    { get: () => app, list: () => [app] },
    member,
  );
}

type Key = Readonly<Record<string, unknown>>;
const at = (second: number): HLCTimestamp => ({
  wallTime: second * 1000,
  counter: 0,
  nodeId: "phone",
});
const entry = (table: AppSyncableTableInfo, key: Key, second = 1): AppSyncableRowEntry => ({
  timestamp: at(second),
  appId: "app",
  table: table.name,
  op: "insert",
  row: { ...key, note: `${second}`, updated_at: serializeHLC(at(second)), deleted_at: null },
});
const nameOf = (table: AppSyncableTableInfo, key: Key) =>
  storedRowKey("app", table.name, table.pkColumns, key);

/** Store `held`, read `asked`, and answer the time of the row that each asked key found. */
async function read(table: AppSyncableTableInfo, held: readonly Key[], asked: readonly Key[]) {
  const applier = applierOf("ana");
  for (const [i, key] of held.entries()) await applier.apply(entry(table, key, i + 1));
  statements = [];
  const stored = await applier.readStored(asked.map((key) => entry(table, key)));
  const found = asked.map((key) => {
    const row = stored.get(nameOf(table, key));
    return row === undefined ? "not read" : row && row["updated_at"];
  });
  // The caller drops a row that nobody asked for, so the statement must not bring one.
  expect(statements[0]?.rows).toBe(found.filter((time) => time !== null).length);
  return found;
}
const times = (count: number) => Array.from({ length: count }, (_, i) => serializeHLC(at(i + 1)));

/** Values at the limits of each type, and each beside its closest neighbour. */
const VALUES: Record<Exclude<LogicalColumnType, "blob">, unknown[]> = {
  integer: [0, 1, -1, 2_147_483_647, 2_147_483_646, -2_147_483_648],
  bigint: [0, 2_147_483_648, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER - 1, -(2 ** 53) + 1],
  real: [0, 0.1, 0.1 + Number.EPSILON, 1 / 3, 1e21, Number.MAX_VALUE, Number.MIN_VALUE, -2.5],
  boolean: [true, false],
  timestamp: [
    "2026-05-01T00:00:00.000Z",
    "2026-05-01T00:00:00.001Z",
    "0001-01-01T00:00:00.000Z",
    "9999-12-31T23:59:59.999Z",
  ],
  text: [
    ...["", " ", "NULL", "null", "{}", "{a,b}", "a,b", '"', "it's", "\\", '\\"', "a\nb", "$1"],
    ...["1", "01", "true", "🙂 é 漢", "x".repeat(900)],
  ],
};

describe("a key with a column of type", () => {
  it.each(Object.entries(VALUES))("%s finds its own row and no other", async (type, values) => {
    const table = TYPED.find((t) => t.name === `by_${type}`)!;
    const keys = values.map((k) => ({ album: "x", k }));
    expect(await read(table, keys, keys)).toEqual(times(keys.length));
    // The same values in another album are other rows.
    const others = values.map((k) => ({ album: "y", k }));
    expect(await read(table, [], others)).toEqual(others.map(() => null));
  });

  it("bigint tells whole numbers apart that JavaScript does not", async () => {
    const table = TYPED.find((t) => t.name === "by_bigint")!;
    const keyOf = (k: string) => ({ album: "x", k });
    expect(await read(table, [keyOf("9007199254740993")], [keyOf("9007199254740992")])).toEqual([
      null,
    ]);
  });

  it("blob finds its own row and no other", async () => {
    const table = TYPED.find((t) => t.name === "by_blob")!;
    const bytes = [[], [0], [0, 0], [255, 92, 34, 44, 123]].map((b) => Buffer.from(b));
    for (const [i, k] of bytes.entries()) {
      await pg.query(
        `INSERT INTO app_data.app__by_blob (user_id, album, k, updated_at, node_id) VALUES ('ana', 'x', $1, $2, 'phone')`,
        [k, `${i}`],
      );
    }
    const asked = [bytes[1]!, bytes[3]!].map((k) => ({ album: "x", k }));
    const scoped = compiler.withPlugin(new OwnerScopePlugin("ana"));
    const { sql, parameters } = buildStoredRowsRead(
      scoped as never,
      "app_data.app__by_blob",
      table,
      asked,
    );
    const { rows } = await pg.query<{ updated_at: string }>(sql, [...parameters]);
    expect(rows.map((row) => row.updated_at).sort()).toEqual(["1", "3"]);
  });
});

describe("a key of two columns in a table with a later field", () => {
  it("tells the rows whose later field is empty from the others", async () => {
    const table = { ...TYPED.find((t) => t.name === "by_text")!, added: ["note"] };
    const keys = ["a", "b"].map((k) => ({ album: "x", k }));
    for (const key of keys) await applierOf("ana").apply(entry(table, key));
    await pg.query(`UPDATE app_data.app__by_text SET note = NULL WHERE k = 'b'`);
    const namespace = { ...APP, tables: [table] };
    const applier = applierOf("ana", namespace);
    const stored = await applier.readStored(keys.map((key) => entry(table, key)));
    expect(keys.map((key) => stored.get(nameOf(table, key))?.["note"])).toEqual([true, null]);
  });
});

describe("a key of many columns with different types", () => {
  const key = {
    done: true,
    size: 9_007_199_254_740_991,
    ratio: 0.1,
    due: "2026-05-01T00:00:00.000Z",
    name: "a,b",
    rank: 1,
  };

  it("finds only the row that agrees in every column", async () => {
    const others = [
      { ...key, done: false },
      { ...key, size: 1 },
      { ...key, ratio: 0.2 },
      { ...key, due: "2026-05-01T00:00:00.001Z" },
      { ...key, name: "a" },
      { ...key, rank: 2 },
    ];
    expect(await read(MIXED, [key, ...others], [key])).toEqual(times(1));
    for (const other of others) {
      expect(await read(MIXED, [], [other, key])).toEqual([
        times(7)[others.indexOf(other) + 1],
        times(1)[0],
      ]);
    }
    // Each value of this key stands in some row, and no row has all of them.
    const mixture = { ...key, done: false, rank: 2 };
    expect(await read(MIXED, [], [mixture, ...others])).toEqual([null, ...times(7).slice(1)]);
  });

  it("finds nothing with a missing value, and still finds the keys beside it", async () => {
    const text = { ...key, name: "null" };
    // The missing value stands on both sides of the text "null".
    const asked = [
      { ...key, name: null },
      { ...key, done: null },
      text,
      { ...key, name: null },
      key,
    ];
    const held = [text, key];
    const applier = applierOf("ana");
    for (const [i, k] of held.entries()) await applier.apply(entry(MIXED, k, i + 1));
    statements = [];
    const stored = await applier.readStored(asked.map((k) => entry(MIXED, k)));
    expect(stored.get(nameOf(MIXED, held[0]!))?.["updated_at"]).toBe(times(1)[0]);
    expect(stored.get(nameOf(MIXED, key))?.["updated_at"]).toBe(times(2)[1]);
    expect(stored.get(nameOf(MIXED, asked[1]!))).toBeNull();
    // The map names a missing value and the text "null" alike, so the statement's rows count.
    expect(statements[0]!.rows).toBe(2);
  });
});

const PAIRS = TYPED.find((t) => t.name === "by_text")!;

it("each member finds the own rows alone, also when the keys are equal", async () => {
  const [ana, ben] = [applierOf("ana"), applierOf("ben")];
  const keys = [1, 2, 3].map((n) => ({ album: "x", k: `${n}` }));
  await ana.apply(entry(PAIRS, keys[0]!, 1));
  await ana.apply(entry(PAIRS, keys[1]!, 2));
  await ben.apply(entry(PAIRS, keys[0]!, 3));
  await ben.apply(entry(PAIRS, keys[2]!, 4));
  const timesOf = async (applier: DsqlAppSyncableApplier) => {
    const stored = await applier.readStored(keys.map((key) => entry(PAIRS, key)));
    return keys.map((key) => stored.get(nameOf(PAIRS, key))?.["updated_at"]);
  };
  const [one, two, three, four] = times(4);
  expect(await timesOf(ana)).toEqual([one, two, undefined]);
  expect(await timesOf(ben)).toEqual([three, undefined, four]);
  const { sql } = buildStoredRowsRead(compiler as never, "app_data.app__by_text", PAIRS, keys);
  expect(() => assertOwnerScoped(sql)).toThrow(/unscoped statement/);
});

describe("the statement", () => {
  const readOf = async (keys: readonly Key[]) => {
    const applier = applierOf("ana");
    statements = [];
    await applier.readStored(keys.map((key) => entry(PAIRS, key)));
    return statements[0]!;
  };

  const keysOf = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ album: `a${i % 20}`, k: `${i}` }));
  const conditions = (text: string) =>
    [...text.matchAll(/"app__by_text"\."(\w+)" = any\(\$\d+::text\[\]\)/g)].map((m) => m[1]);

  it("limits every key column up to 100 keys, and the first one alone above", async () => {
    const few = await readOf(keysOf(KEYS_WITH_EVERY_CONDITION));
    const many = await readOf(keysOf(KEYS_WITH_EVERY_CONDITION + 1));
    // One photo must not cost a read of its whole album.
    expect(conditions(few.text)).toEqual(["album", "k"]);
    expect(conditions(many.text)).toEqual(["album"]);
    for (const { text } of [few, many]) {
      expect(text).toMatch(/ where "app_data"\."app__by_text"\."album" = any\(/);
      expect(text).toMatch(/ and "app_data"\."app__by_text"\."user_id" = \$\d+$/);
      expect(text).not.toMatch(/ or /);
    }
    const sizes = (values: unknown[]) => values.map((v) => (Array.isArray(v) ? v.length : v));
    expect(sizes(few.values)).toEqual([100, 100, 20, 100, "ana"]);
    expect(sizes(many.values)).toEqual([101, 101, 20, "ana"]);
    // The text does not grow with the keys.
    expect((await readOf(keysOf(1))).text).toBe(few.text);
    expect((await readOf(keysOf(1_000))).text).toBe(many.text);
  });

  it("brings the same rows on both sides of 100 keys", async () => {
    const [ana, ben] = [applierOf("ana"), applierOf("ben")];
    const held = keysOf(140).filter((_, i) => i % 3 !== 0);
    for (const [i, key] of held.entries()) {
      await ana.apply(entry(PAIRS, key, i + 1));
      await ben.apply(entry(PAIRS, key, 1_000 + i));
      // The same photo in another album, which no key names.
      await ana.apply(entry(PAIRS, { ...key, album: `${key.album}0` }, 2_000 + i));
    }
    for (const count of [99, 100, 101, 140]) {
      const asked = keysOf(count);
      const wanted = held.filter((key) => Number(key.k) < count);
      expect((await readOf(asked)).rows).toBe(wanted.length);
      const stored = await ana.readStored(asked.map((key) => entry(PAIRS, key)));
      for (const key of asked) {
        const place = held.findIndex((h) => h.k === key.k);
        const time = stored.get(nameOf(PAIRS, key))?.["updated_at"];
        expect(time).toBe(place === -1 ? undefined : serializeHLC(at(place + 1)));
      }
    }
  });

  it("names a repeated key once", async () => {
    const key = { album: "x", k: "1" };
    const { values } = await readOf([key, { album: "x", k: "2" }, { ...key }]);
    expect(values[0]).toEqual(["x", "x"]);
    expect([...(values[1] as string[])].sort()).toEqual(["1", "2"]);
  });
});
