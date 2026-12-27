/**
 * The read of many labels by their keys: which labels come back, that no other
 * member's label does, and the form of the statement, which decides its speed on
 * Aurora DSQL. PGlite runs the statement, and the cloud tier runs it there.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import type {
  HLCTimestamp,
  LabelKey,
  RecordLabel,
  StarkeepId,
} from "@starkeep/protocol-primitives";
import { buildLabelsByKeys } from "@starkeep/storage-adapter";
import { AuroraDsqlDatabaseAdapter } from "../../src/adapter.js";
import { assertOwnerScoped } from "../../src/owner-scope.js";
import { compiler } from "../../src/query-builder.js";
import { createCloudSchema } from "../pg-cloud-schema.js";
import { createDatabasePool } from "../pglite-pool.js";

const { takeDatabase, releaseAll, closeAll } = createDatabasePool();
afterEach(releaseAll);
afterAll(closeAll);

let pg: PGlite;
let statements: { text: string; values: unknown[] }[];

beforeEach(async () => {
  pg = await takeDatabase();
  await createCloudSchema(pg);
  statements = [];
});

async function adapterOf(member: string, types?: string[]) {
  const query = async (text: string, values: unknown[] = []) => {
    assertOwnerScoped(text);
    statements.push({ text, values });
    return { rows: (await pg.query(text, values)).rows as Record<string, unknown>[] };
  };
  const adapter = new AuroraDsqlDatabaseAdapter(
    { hostname: "pglite", region: "local" },
    { createClient: async () => ({ query, async end() {} }) },
    member,
    types,
  );
  await adapter.init();
  return adapter;
}

const at = (second: number): HLCTimestamp => ({
  wallTime: second * 1000,
  counter: 0,
  nodeId: "laptop",
});
const JPEG = "image/jpeg";
const NOTE = "document/markdown";
const label = (
  recordId: string,
  value: string,
  { key = "album", appId = "photos", second = 1, recordType = JPEG, gone = false } = {},
): RecordLabel => ({
  recordId: recordId as StarkeepId,
  appId,
  key,
  value,
  recordType,
  createdAt: at(second),
  updatedAt: at(second),
  deletedAt: gone ? at(second) : null,
});
const keyOf = ({ recordId, appId, key, value }: RecordLabel): LabelKey =>
  ({ recordId, appId, key, value }) as LabelKey;
const sorted = (labels: readonly RecordLabel[]) =>
  [...labels].sort((a, b) => (JSON.stringify(keyOf(a)) < JSON.stringify(keyOf(b)) ? -1 : 1));

describe("the labels of many keys", () => {
  it("come back alone, a removed one included, and each once", async () => {
    const ana = await adapterOf("ana");
    const asked = [label("a", "x"), label("a", "y", { gone: true }), label("b", "x")];
    const others = [
      // Each shares some columns with the keys above, and none the whole key.
      label("b", "y"),
      label("a", "x", { key: "tag" }),
      label("a", "x", { appId: "drive" }),
      label("c", "x"),
    ];
    for (const l of [...asked, ...others]) await ana.putLabel(l);
    const missing = label("a", "z");
    const found = await ana.getLabels([...asked, missing, ...asked].map(keyOf));
    expect(sorted(found)).toMatchObject(sorted(asked));
    expect(found[0]).not.toHaveProperty("user_id");
  });

  it("cost no statement for an empty list", async () => {
    const ana = await adapterOf("ana");
    statements = [];
    expect(await ana.getLabels([])).toEqual([]);
    expect(statements).toEqual([]);
  });

  it("keep every character of their values", async () => {
    const ana = await adapterOf("ana");
    const values = [
      ...["", " ", "NULL", "null", "{}", "{a,b}", "a,b", "a, b", '"', '"quoted"', "it's"],
      ...["\\", "back\\slash", '\\"', '{"a":[1,2]}', "line\nbreak", "tab\t", "$1", "🙂 é 漢"],
    ];
    const labels = values.map((value) => label("a", value));
    for (const l of labels) await ana.putLabel(l);
    expect(sorted(await ana.getLabels(labels.map(keyOf)))).toMatchObject(sorted(labels));
    for (const l of labels) expect(await ana.getLabels([keyOf(l)])).toMatchObject([l]);
  });
});

describe("the reader's scope", () => {
  it("gives each member the own labels alone, also when the keys are equal", async () => {
    const [ana, ben] = [await adapterOf("ana"), await adapterOf("ben")];
    const ofAna = [label("a", "x", { second: 1 }), label("b", "x", { second: 2 })];
    const ofBen = [label("a", "x", { second: 3, gone: true }), label("c", "x", { second: 4 })];
    for (const l of ofAna) await ana.putLabel(l);
    for (const l of ofBen) await ben.putLabel(l);
    const keys = [...ofAna, ...ofBen].map(keyOf);
    expect(sorted(await ana.getLabels(keys))).toMatchObject(ofAna);
    expect(sorted(await ben.getLabels(keys))).toMatchObject(ofBen);
  });

  it("gives an app only labels of the types that it may read", async () => {
    const all = [label("a", "x"), label("n", "x", { recordType: NOTE })];
    const ana = await adapterOf("ana");
    for (const l of all) await ana.putLabel(l);
    const photosOnly = await adapterOf("ana", [JPEG]);
    expect(await photosOnly.getLabels(all.map(keyOf))).toMatchObject([all[0]]);
    expect(await (await adapterOf("ana", [])).getLabels(all.map(keyOf))).toEqual([]);
  });

  it("is missed when a statement goes around it", () => {
    const table = { table: "common_data.record_labels" } as Parameters<typeof buildLabelsByKeys>[1];
    const { sql } = buildLabelsByKeys(compiler as never, table, [keyOf(label("a", "x"))]);
    expect(() => assertOwnerScoped(sql)).toThrow(/unscoped statement/);
  });
});

it("the statement names the records apart from the join, and has as many values for 1,000 keys as for one", async () => {
  const ana = await adapterOf("ana");
  const read = async (count: number) => {
    statements = [];
    await ana.getLabels(
      Array.from({ length: count }, (_, i) => keyOf(label(`r${i % 20}`, `v${i}`))),
    );
    expect(statements).toHaveLength(1);
    return statements[0]!;
  };
  const { text, values } = await read(1_000);
  // Without this condition Aurora DSQL reads every label of the member.
  expect(text).toMatch(/where .*"record_id" = any\(\$\d+::text\[\]\)/);
  expect(text).toMatch(/"record_labels"\."user_id" = \$\d+/);
  expect(values.map((v) => (Array.isArray(v) ? v.length : v))).toEqual([
    1000,
    1000,
    1000,
    1000,
    20,
    "ana",
  ]);
  expect((await read(1)).text).toBe(text);
});
