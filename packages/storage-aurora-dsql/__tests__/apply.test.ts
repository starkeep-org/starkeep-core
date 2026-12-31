import { describe, it, expect, beforeEach } from "vitest";
import { createHLCClock, serializeHLC } from "@starkeep/protocol-primitives";
import type {
  AppSyncableNamespace,
  AppSyncableNamespaceStore,
  AppSyncableRowEntry,
} from "@starkeep/sync-engine";
import { DsqlAppSyncableApplier } from "../src/app-syncable/apply.js";
import { DsqlAppSyncableNamespaceStore } from "../src/app-syncable/namespace.js";
import type { DatabaseClient } from "../src/types.js";

function occConflict(): Error {
  return Object.assign(new Error("change conflicts with another transaction"), {
    code: "OC001",
  });
}

class FakeClient implements DatabaseClient {
  calls: { text: string; values?: unknown[] }[] = [];
  conflicts: Array<{ match: RegExp; remaining: number }> = [];

  conflictOnce(match: RegExp, times = 1) {
    this.conflicts.push({ match, remaining: times });
  }

  async query(text: string, values?: unknown[]) {
    this.calls.push({ text, values });
    const conflict = this.conflicts.find((c) => c.remaining > 0 && c.match.test(text));
    if (conflict) {
      conflict.remaining--;
      throw occConflict();
    }
    return { rows: [] };
  }

  async end() {}
}

const ns: AppSyncableNamespace = {
  appId: "notes",
  tables: [{ name: "note", pkColumns: ["id"], columns: [] }],
  filesEnabled: false,
  tableNames: ["note"],
};

const namespaceStore: AppSyncableNamespaceStore = {
  get: (appId) => (appId === "notes" ? ns : null),
  list: () => [ns],
};

const clock = createHLCClock({ nodeId: "node-test" });

let client: FakeClient;
let applier: DsqlAppSyncableApplier;

beforeEach(() => {
  client = new FakeClient();
  applier = new DsqlAppSyncableApplier(client, namespaceStore, "user-a");
});

function insertEntry(): AppSyncableRowEntry {
  const ts = clock.now();
  return {
    timestamp: ts,
    appId: "notes",
    table: "note",
    op: "insert",
    row: { id: "n1", body: "hi", updated_at: "0", deleted_at: null },
  };
}

describe("DsqlAppSyncableApplier OCC retry", () => {
  it("retries the LWW upsert past an OCC conflict", async () => {
    const write = /^insert into "app_data"\."notes__note"/;
    client.conflictOnce(write, 2);
    await applier.apply(insertEntry());
    const inserts = client.calls.filter((c) => write.test(c.text));
    expect(inserts).toHaveLength(3); // two conflicts + one that committed
    // Each attempt is its own transaction, and only the last one raises.
    expect(client.calls.filter((c) => c.text === "BEGIN")).toHaveLength(3);
    expect(client.calls.filter((c) => c.text === "ROLLBACK")).toHaveLength(2);
    const raises = client.calls.filter((c) => /_starkeep_node_watermarks/.test(c.text));
    expect(raises).toHaveLength(1);
    expect(raises[0]!.text).toContain(`'note' as "table_name"`);
  });

  it.each([
    ["a write", undefined],
    ["a merge", { clock }],
  ])("reports the first error of %s when the ROLLBACK fails as well", async (_, merge) => {
    const merging = { ...ns, tables: [{ ...ns.tables[0]!, fieldHlcs: true }] };
    const store = { ...namespaceStore, get: () => merging };
    applier = new DsqlAppSyncableApplier(client, store, "user-a");
    client.query = async (text: string) => {
      client.calls.push({ text });
      if (text === "BEGIN") return { rows: [] };
      throw new Error(text === "ROLLBACK" ? "not queryable" : "Connection terminated unexpectedly");
    };
    await expect(applier.apply(insertEntry(), undefined, merge)).rejects.toThrow(
      "Connection terminated unexpectedly",
    );
    expect(client.calls.at(-1)!.text).toBe("ROLLBACK");
  });

  it("does not retry a non-OCC error", async () => {
    client.query = async (text: string) => {
      client.calls.push({ text });
      throw Object.assign(new Error("boom"), { code: "42P01" }); // undefined_table
    };
    await expect(applier.apply(insertEntry())).rejects.toThrow("boom");
    expect(client.calls).toHaveLength(1);
  });
});

/**
 * The statements a delete and an update actually compile to.
 *
 * These are shape assertions, not semantics: there is no in-process Postgres in
 * this repo, so the *behaviour* of this SQL is pinned by the SQLite half of
 * `@starkeep/storage-adapter/conformance`, which runs the identical contract
 * against real SQL. What can be checked here is that the DSQL applier emits the
 * same shape — above all, that a key predicate is present at all.
 *
 * That is the thing worth pinning. Both appliers used to build a tombstone with
 * no `where`, which compiles to `UPDATE … WHERE updated_at < ?` and soft-deletes
 * every older row in the table.
 */
describe("DsqlAppSyncableApplier statement shape", () => {
  function sqlFor(match: RegExp): string {
    const call = client.calls.find((c) => match.test(c.text));
    if (!call) throw new Error(`no statement matched ${match}`);
    return call.text;
  }

  it("keys a delete on the row it names", async () => {
    await applier.apply({
      timestamp: clock.now(),
      appId: "notes",
      table: "note",
      op: "delete",
      row: { updated_at: "5" },
      where: { id: "n1" },
    });
    const sql = sqlFor(/update .*set/i);
    expect(sql).toMatch(/"id" = \$\d/);
    // …and still carries the LWW guard, so a stale tombstone is inert.
    expect(sql).toMatch(/"updated_at" < \$\d/);
  });

  it("refuses a delete that names no row", async () => {
    await expect(
      applier.apply({
        timestamp: clock.now(),
        appId: "notes",
        table: "note",
        op: "delete",
        row: { updated_at: "5" },
      }),
    ).rejects.toThrow(/carries no "where"/);
    expect(client.calls.filter((c) => /update/i.test(c.text))).toHaveLength(0);
  });

  it("refuses an update that names no row", async () => {
    await expect(
      applier.apply({
        timestamp: clock.now(),
        appId: "notes",
        table: "note",
        op: "update",
        row: { body: "clobbered", updated_at: "5" },
      }),
    ).rejects.toThrow(/carries no "where"/);
    expect(client.calls.filter((c) => /update/i.test(c.text))).toHaveLength(0);
  });

  it("treats a NULL updated_at as older than everything on an update", async () => {
    // The same guard `applyDelete` emits. A bare `<` is *unknown* against NULL
    // in Postgres, so a row with no position silently refused every update while
    // accepting every tombstone — the two halves of one LWW rule disagreeing.
    await applier.apply({
      timestamp: clock.now(),
      appId: "notes",
      table: "note",
      op: "update",
      row: { body: "new", updated_at: "5" },
      where: { id: "n1" },
    });
    const sql = sqlFor(/update .*set/i);
    expect(sql).toMatch(/"updated_at" is null/);
    expect(sql).toMatch(/"updated_at" < \$\d/);
  });

  it("guards the upsert on the incoming row being newer", async () => {
    await applier.apply(insertEntry());
    expect(sqlFor(/insert into/)).toMatch(
      /"excluded"\."updated_at" > "app_data"\."notes__note"\."updated_at"/,
    );
  });
});

/** DSQL answers a read with a conflict too, when an upgrade changed a table in between. */
describe("an app's read after a table changed", () => {
  it("runs again and answers", async () => {
    client.conflictOnce(/^select/, 2);
    const rows = await applier.runQuery("notes", "note", {
      mode: "rows",
      table: "note",
      select: null,
      joins: [],
      where: [],
      order: [{ column: "id", direction: "asc", nulls: "last" }],
      limit: 1,
      pageToken: null,
      include: [],
    });
    expect(rows).toMatchObject({ mode: "rows", rows: [] });
    expect(client.calls).toHaveLength(3);
  });

  it("reads the registry again", async () => {
    client.conflictOnce(/app_syncable_namespaces/);
    const store = new DsqlAppSyncableNamespaceStore(client);
    await store.load();
    expect(store.list()).toEqual([]);
    expect(client.calls).toHaveLength(2);
  });
});

/**
 * An exchange of 1,000 rows sends every statement of a row 1,000 times, within
 * the 30 seconds that the function has. So the count per row is fixed here.
 */
describe("DsqlAppSyncableApplier statements per write", () => {
  const marked: AppSyncableNamespace = {
    ...ns,
    tables: [
      {
        name: "note",
        pkColumns: ["id"],
        columns: [
          { name: "id", type: "text", notNull: true, primaryKey: true },
          { name: "body", type: "text", notNull: false, primaryKey: false },
        ],
        fieldHlcs: true,
      },
    ],
  };
  const kinds = () => client.calls.map((c) => c.text.split(" ")[0]);
  const ownPatch = (): AppSyncableRowEntry => {
    const timestamp = clock.now();
    const updated_at = serializeHLC(timestamp);
    const row = { body: "new", updated_at };
    return { timestamp, appId: "notes", table: "note", op: "update", row, where: { id: "n1" } };
  };

  it("sends four statements for an arriving row, with the HLC of each field or without", async () => {
    await applier.apply(insertEntry());
    expect(kinds()).toEqual(["BEGIN", "insert", "insert", "COMMIT"]);
    client.calls = [];
    const store = { get: () => marked, list: () => [marked] };
    await new DsqlAppSyncableApplier(client, store, "user-a").apply(insertEntry());
    expect(kinds()).toEqual(["BEGIN", "insert", "insert", "COMMIT"]);
  });

  it("reads the row once more before an app's own write, and before a deletion only where it records the HLCs", async () => {
    client.query = async (text: string) => {
      client.calls.push({ text });
      return { rows: text.startsWith("update") ? [{ written: 1 }] : [] };
    };
    const { row: _row, ...entry } = ownPatch();
    const ownDelete: AppSyncableRowEntry = { ...entry, op: "delete" };
    const store = { get: () => marked, list: () => [marked] };
    const recording = new DsqlAppSyncableApplier(client, store, "user-a");
    const cases = [
      [applier, ownPatch(), ["select"]],
      [applier, ownDelete, []],
      [recording, ownPatch(), ["select"]],
      [recording, ownDelete, ["select"]],
    ] as const;
    for (const [each, write, reads] of cases) {
      client.calls = [];
      await each.apply(write, {});
      expect(kinds()).toEqual(["BEGIN", ...reads, "update", "insert", "COMMIT"]);
    }
  });
});

/** An app's own write repeats as a whole, so a repeat reads the row and the table's columns again. */
describe("DsqlAppSyncableApplier read before an app's own write", () => {
  it("runs again with the write when the catalog changes at the same time", async () => {
    const info = {
      name: "note",
      pkColumns: ["id"],
      columns: [
        { name: "id", type: "text", notNull: true, primaryKey: true },
        { name: "body", type: "text", notNull: false, primaryKey: false },
      ],
      fieldHlcs: true,
    } as const;
    const marked = { ...ns, tables: [info] } as unknown as AppSyncableNamespace;
    const absent = { id: null, body: null, updated_at: null, deleted_at: null };
    let reads = 0;
    const sent: unknown[] = [];
    client.query = async (text: string, values?: unknown[]) => {
      client.calls.push({ text });
      if (text.startsWith("select")) {
        reads += 1;
        if (reads === 1)
          throw Object.assign(new Error("schema has been updated"), { code: "OC001" });
        return { rows: [{ ...absent, dropped: null }] };
      }
      if (text.startsWith("insert") && text.includes("app_data")) sent.push(...(values ?? []));
      return { rows: [{ written: 1 }] };
    };
    const store = { get: () => marked, list: () => [marked] };
    const applierOfMarked = new DsqlAppSyncableApplier(client, store, "user-a");
    expect(await applierOfMarked.apply(insertEntry(), {})).toMatchObject({ changes: 1 });
    expect(client.calls.map((c) => c.text.split(" ")[0])).toEqual([
      ...["BEGIN", "select", "ROLLBACK"],
      ...["BEGIN", "select", "insert", "insert", "COMMIT"],
    ]);
    expect(sent.some((v) => typeof v === "string" && v.includes('"dropped":""'))).toBe(true);
  });
});

describe("DsqlAppSyncableApplier scanSince", () => {
  it("reports no ceiling and no rows for a table with nothing owed", async () => {
    // getNodeWatermarks finds no authors, so no scan is even planned.
    const page = await applier.scanSince("notes", "note", {}, 100);
    expect(page.rows).toEqual([]);
    expect(page.truncated).toEqual({});
    expect(page.hasMore).toBe(false);
  });

  it("pins every planned author to null when the row read fails", async () => {
    const author = "device-9";
    let call = 0;
    client.query = async (text: string, values?: unknown[]) => {
      client.calls.push({ text, values: values ?? [] });
      call += 1;
      // First call is the channel's watermark read; let it report an author
      // owing something, then fail the range seek that follows.
      if (call === 1) {
        return {
          rows: [
            { table_name: "note", node_id: author, updated_at: `${"0".repeat(12)}:0000:${author}` },
          ],
        };
      }
      throw new Error("read failed mid-scan");
    };

    const page = await applier.scanSince("notes", "note", {}, 100);
    expect(page.rows).toEqual([]);
    // Not `{}` — that is the wire value for "enumerated completely", and
    // claiming it here is what lets a round ship rows above the ones this scan
    // never reached. See `round-cut.ts`.
    expect(page.truncated).toEqual({ [author]: null });
    expect(page.hasMore).toBe(true);
  });
});

/**
 * Absent vs. unreadable, on the responder that actually serves the cloud.
 *
 * `[]` and `{}` are the wire values for "this table holds nothing". Using them
 * for "I could not read it" is what turned a revoked GRANT into a report that
 * the peer had lost its library — in whichever direction the digest comparison
 * happened to run. Postgres separates the two by SQLSTATE, so the applier reads
 * the code rather than swallowing everything.
 */
describe("DsqlAppSyncableApplier — absent vs. unreadable", () => {
  function failWith(err: Error): void {
    client.query = async () => {
      throw err;
    };
  }

  function missingRelation(): Error {
    return Object.assign(new Error('relation "app_data.notes__note" does not exist'), {
      code: "42P01",
    });
  }

  it("answers [] and {} when the app is simply not installed here", async () => {
    failWith(missingRelation());
    expect(await applier.bucketDigest("notes", "note")).toEqual([]);
    expect(await applier.getNodeWatermarks("absent", "note")).toEqual({});
  });

  it("answers [] and {} for a missing schema too", async () => {
    // A cloud from before `0003_app_data` has no schema for app tables, so the
    // read fails one level up.
    failWith(Object.assign(new Error('schema "app_data" does not exist'), { code: "3F000" }));
    expect(await applier.bucketDigest("notes", "note")).toEqual([]);
    expect(await applier.getNodeWatermarks("absent", "note")).toEqual({});
  });

  it("throws when an installed app has no watermark table, rather than reporting no coverage", async () => {
    // Empty coverage would make every requester ship its whole history. A
    // throw makes the transport report incomplete coverage instead.
    failWith(missingRelation());
    await expect(applier.getNodeWatermarks("notes", "note")).rejects.toThrow(/reinstall/);
  });

  it("throws rather than reporting an unreadable table as an empty one", async () => {
    failWith(Object.assign(new Error("permission denied for table note"), { code: "42501" }));
    await expect(applier.bucketDigest("notes", "note")).rejects.toThrow(/permission denied/);
  });

  it("throws from getNodeWatermarks too, and the failure reaches scanSince", async () => {
    // `scanSince` plans its authors from this map and reads it outside its own
    // catch, so a table that will not read cannot be mistaken for one with
    // nothing owed.
    failWith(Object.assign(new Error("permission denied for table note"), { code: "42501" }));
    await expect(applier.getNodeWatermarks("notes", "note")).rejects.toThrow();
    await expect(applier.scanSince("notes", "note", {}, 100)).rejects.toThrow();
  });

  it("recognizes a missing relation with no SQLSTATE on the error", async () => {
    // Not every client surfaces `code`. Being wrong in this direction costs a
    // re-ship; being wrong in the other costs a false loss report.
    failWith(new Error('ERROR: relation "app_data.notes__note" does not exist'));
    expect(await applier.bucketDigest("notes", "note")).toEqual([]);
  });
});
