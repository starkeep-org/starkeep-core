/**
 * The cloud's store and an app's table that gains a field with an update of the
 * app (STA-575), also while an exchange runs.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { createHLCClock, serializeHLC } from "@starkeep/protocol-primitives";
import { MissingFieldError } from "@starkeep/storage-adapter";
import type { AppSyncableRowEntry } from "@starkeep/sync-engine";
import { DsqlAppSyncableApplier } from "../../src/app-syncable/apply.js";
import { DsqlAppSyncableNamespaceStore } from "../../src/app-syncable/namespace.js";
import { guardNodeWatermarks } from "../../src/node-watermarks.js";
import { PG_RAW_PARSERS } from "../../src/pg-timestamps.js";
import { APP, TABLE, TASKS, V1, createTodoCloud, type TodoCloud } from "../later-fields-cloud.js";
import { createDatabasePool } from "../pglite-pool.js";

const { takeDatabase, releaseAll, closeAll } = createDatabasePool();
afterEach(releaseAll);
afterAll(closeAll);
afterEach(() => vi.restoreAllMocks());

const at = (s: number, nodeId = "sam") => serializeHLC({ wallTime: s, counter: 0, nodeId });
const DUE = "2026-12-28T00:00:00.000Z";
/** `node-postgres` hands a `bigint`, type 20, over as text. */
const PARSERS = { ...PG_RAW_PARSERS, 20: (value: string) => value };
const merge = { clock: createHLCClock({ nodeId: "cloud", wallClockFunction: () => 1000 }) };

let pg: PGlite;
let cloud: TodoCloud;
let statements: string[];

beforeEach(async () => {
  pg = await takeDatabase();
  cloud = await createTodoCloud(pg);
  statements = [];
});

/** One request of the cloud data server, which reads the registry once at its start. */
async function request() {
  const client = guardNodeWatermarks({
    async query(text: string, values?: unknown[]) {
      statements.push(text);
      const { rows } = await pg.query<Record<string, unknown>>(text, values, {
        parsers: PARSERS,
      });
      return { rows };
    },
    async end() {},
  });
  const namespaces = new DsqlAppSyncableNamespaceStore(client);
  await namespaces.load();
  statements.length = 0;
  return new DsqlAppSyncableApplier(client, namespaces, "u");
}

const row = (
  s: number,
  fields: Record<string, unknown>,
  options: { hlcs?: object; id?: string } = {},
): AppSyncableRowEntry => ({
  timestamp: { wallTime: s, counter: 0, nodeId: "sam" },
  appId: APP,
  table: TABLE,
  op: "insert",
  row: {
    id: options.id ?? "1",
    title: "Buy milk",
    done: false,
    ...fields,
    updated_at: at(s),
    node_id: "sam",
    deleted_at: null,
  },
  ...(options.hlcs
    ? { fieldHlcs: JSON.stringify({ at: at(s), rest: at(1), fields: options.hlcs }) }
    : {}),
});
/** Land the rows as one exchange does: one read for all of them, then each by itself. */
async function exchange(applier: DsqlAppSyncableApplier, ...entries: AppSyncableRowEntry[]) {
  const stored = await applier.readStored(entries);
  for (const entry of entries) await applier.apply(entry, undefined, { ...merge, stored });
}
const stored = async (id = "1") =>
  (
    await pg.query<Record<string, unknown>>(
      `SELECT *, due IS NOT NULL AS has_due FROM ${TASKS} WHERE id = $1`,
      [id],
    )
  ).rows[0]!;
const update = async () => {
  for (const step of cloud.update()) await step();
};

describe("a cloud whose app is older than a row", () => {
  it.each(["with one read for all", "with a read of its own"])(
    "[SYNC-747] refuses a value for the missing field %s, and takes the row after the update",
    async (how) => {
      const land = async (entry: AppSyncableRowEntry) => {
        const applier = await request();
        if (how === "with one read for all") await exchange(applier, entry);
        else await applier.apply(entry, undefined, merge);
      };
      await expect(land(row(5, { due: DUE }))).rejects.toThrow(MissingFieldError);
      await land(row(4, {}));
      await expect(land(row(5, { due: DUE }))).rejects.toMatchObject({
        appId: APP,
        table: TABLE,
        field: "due",
      });
      await update();
      await land(row(5, { due: DUE }));
      expect(await stored()).toMatchObject({ has_due: true, updated_at: at(5) });
    },
  );

  it("takes a new row and a changed one whose missing field is empty", async () => {
    const applier = await request();
    await exchange(applier, row(4, { due: null }));
    await exchange(applier, row(5, { title: "Buy oat milk", due: null }));
    const { rows } = await pg.query(`SELECT title FROM ${TASKS}`);
    expect(rows).toEqual([{ title: "Buy oat milk" }]);
  });
});

describe("a table with a later field", () => {
  it("[SYNC-746] keeps a due date against a later row of an older version", async () => {
    await exchange(await request(), row(2, {}));
    await update();
    await exchange(await request(), row(5, { due: DUE }, { hlcs: { due: at(5) } }));
    await exchange(await request(), row(9, { title: "Buy oat milk" }));
    expect(await stored()).toMatchObject({ title: "Buy oat milk", has_due: true });
  });

  it("takes a due date for a row that somebody changed later, before the update", async () => {
    await exchange(await request(), row(9, { title: "Buy oat milk" }));
    await update();
    await exchange(await request(), row(5, { due: DUE }, { hlcs: { due: at(5) } }));
    expect(await stored()).toMatchObject({ title: "Buy oat milk", has_due: true });
  });

  it("keeps a value that an older platform stored without its time", async () => {
    await update();
    await pg.query(
      `INSERT INTO ${TASKS} (user_id, id, title, due, updated_at, node_id)
       VALUES ('u', '1', 'Buy milk', '2026-12-31', $1, 'sam')`,
      [at(9)],
    );
    await exchange(await request(), row(5, { due: DUE }, { hlcs: { due: at(5) } }));
    const { rows } = await pg.query(`SELECT due::text AS due FROM ${TASKS}`);
    expect(rows).toEqual([{ due: "2026-12-31 00:00:00" }]);
  });

  it("sends a row without the field that nobody has set", async () => {
    await exchange(await request(), row(2, {}));
    await update();
    const { rows } = await (await request()).scanSince(APP, TABLE, {}, 10);
    expect(rows.map((r) => r.row)).toEqual([row(2, {}).row]);
    expect(JSON.parse(rows[0]!.fieldHlcs!)).toMatchObject({ fields: { due: "" } });
  });
});

describe("an exchange that runs while the update adds the field", () => {
  const steps = [0, 1, 2, 3];

  it.each(steps)("merges by the new rule after %i steps", async (count) => {
    await exchange(await request(), row(9, { title: "Buy oat milk" }));
    const applier = await request();
    const known = await applier.readStored([row(5, {})]);
    for (const step of cloud.update().slice(0, count)) await step();
    const entry = row(5, { due: DUE }, { hlcs: { due: at(5) } });
    // The row that the exchange read has no such field yet, so this one waits.
    await expect(applier.apply(entry, undefined, { ...merge, stored: known })).rejects.toThrow(
      MissingFieldError,
    );
    // A row of the same exchange that is read now meets the column.
    const landed = applier.apply(entry, undefined, merge);
    if (count < 2) await expect(landed).rejects.toThrow(MissingFieldError);
    else {
      await landed;
      expect(await stored()).toMatchObject({ title: "Buy oat milk", has_due: true });
    }
  });

  it.each(steps)("sends no row that claims an empty field after %i steps", async (count) => {
    await exchange(await request(), row(2, {}));
    const applier = await request();
    for (const step of cloud.update().slice(0, count)) await step();
    const { rows } = await applier.scanSince(APP, TABLE, {}, 10);
    expect(rows.map((r) => r.row)).toEqual([row(2, {}).row]);
  });

  it("records no time for the field with a write of the app", async () => {
    await exchange(await request(), row(2, {}));
    const applier = await request();
    for (const step of cloud.update().slice(0, 2)) await step();
    const patch = { title: "Buy oat milk", done: true, updated_at: at(7) };
    const entry = { ...row(7, {}), op: "update" as const, row: patch, where: { id: "1" } };
    await applier.apply(entry, {});
    const hlcs = (await stored())["_starkeep_field_hlcs"] as string;
    expect(JSON.parse(hlcs).fields).toMatchObject({ due: "" });
  });

  it("reads the registry once more, and not for each row", async () => {
    await update();
    // The version that lacks the field again: its first registration made `due`.
    await pg.query(
      `UPDATE platform.app_syncable_namespaces SET tables_json = replace(tables_json, '"added":["due"]', '"added":[]')`,
    );
    await pg.query(
      `UPDATE platform.app_syncable_namespaces
       SET tables_json = regexp_replace(tables_json, '\\{"name":"due"[^}]*\\},', '')`,
    );
    const applier = await request();
    await exchange(
      applier,
      ...["1", "2", "3"].map((id) => row(5, {}, { id })),
      ...["1", "2", "3"].map((id) => row(6, { title: "x" }, { id })),
    );
    expect(statements.filter((s) => s.includes("app_syncable_namespaces"))).toHaveLength(1);
  });
});

describe("a version that the cloud returns for a push that lost", () => {
  const EMPTIED = { due: at(4) };
  const stories: [string, AppSyncableRowEntry, object][] = [
    ["nobody has set the later field", row(2, {}), { due: "" }],
    ["the later field has a value", row(4, { due: DUE }, { hlcs: EMPTIED }), EMPTIED],
    ["somebody emptied the later field", row(4, { due: null }, { hlcs: EMPTIED }), EMPTIED],
  ];
  /** What the cloud returns for a push of a row that is older than the stored one. */
  const returned = async (applier: DsqlAppSyncableApplier) => {
    const versions = [];
    for await (const version of applier.readRows(
      [row(1, {})],
      () => true,
      () => 1_000_000,
    ))
      versions.push(version.stored);
    return versions;
  };

  it.each(stories)("is the row that a scan sends when %s", async (_, entry, fields) => {
    await update();
    await exchange(await request(), entry);
    const versions = await returned(await request());
    expect(versions).toEqual((await (await request()).scanSince(APP, TABLE, {}, 10)).rows);
    expect(versions.map((v) => v.row)).toEqual([entry.row]);
    expect(JSON.parse(versions[0]!.fieldHlcs!)).toMatchObject({ fields });
  });

  it.each([0, 1, 2, 3])("claims no empty field after %i steps of an update", async (count) => {
    await exchange(await request(), row(2, {}));
    const applier = await request();
    for (const step of cloud.update().slice(0, count)) await step();
    expect((await returned(applier)).map((v) => v.row)).toEqual([row(2, {}).row]);
  });

  it("has a number in a later field as a number, also after an update during the exchange", async () => {
    await exchange(await request(), row(2, {}));
    const applier = await request();
    const size = { name: "size", type: "bigint", notNull: false, primaryKey: false } as const;
    for (const step of cloud.update([...V1, size])) await step();
    await exchange(await request(), row(4, { size: 5 }, { hlcs: { size: at(4) } }));
    expect((await returned(applier)).map((v) => v.row!["size"])).toEqual([5]);
  });
});

describe("a table without later fields", () => {
  it("costs the statements that it cost before", async () => {
    const counts: Record<string, number> = {};
    const count = async (name: string, ...entries: AppSyncableRowEntry[]) => {
      const applier = await request();
      await exchange(applier, ...entries);
      counts[name] = statements.length;
    };
    const title = (s: number, id = "1") =>
      row(s, { title: `t${s}` }, { hlcs: { title: at(s) }, id });
    await count("a new row", row(2, {}));
    await count("a row that is newer in full", row(3, {}));
    await count("a row that merges", title(4));
    await count("a row that is older in full", row(1, {}));
    await count("three new rows", ...["2", "3", "4"].map((id) => row(2, {}, { id })));
    expect(counts).toEqual({
      "a new row": 6,
      "a row that is newer in full": 6,
      "a row that merges": 6,
      "a row that is older in full": 2,
      "three new rows": 14,
    });
    // The read before a merge brings no field of the app.
    const applier = await request();
    await applier.readStored([row(5, {})]);
    expect(statements[0]).toMatch(/^select "id", "updated_at", "_starkeep_field_hlcs" from /);
  });
});
