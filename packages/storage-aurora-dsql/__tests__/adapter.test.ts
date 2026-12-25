import { describe, it, expect, beforeEach } from "vitest";
import { createDataRecord, createHLCClock, serializeHLC } from "@starkeep/protocol-primitives";
import { StorageError, TransactionError } from "@starkeep/storage-adapter";
import { AuroraDsqlDatabaseAdapter } from "../src/adapter.js";
import { recordToRow } from "../src/serialization.js";
import type { DatabaseClient, DatabaseClientFactory } from "../src/types.js";

/** A DSQL OCC-conflict shaped error (pg surfaces the code on the error). */
function occConflict(): Error {
  return Object.assign(new Error("change conflicts with another transaction"), {
    code: "OC001",
  });
}

/** Records every query; per-pattern canned responses and failure injection. */
class FakeClient implements DatabaseClient {
  calls: { text: string; values?: unknown[] }[] = [];
  responses: Array<{ match: RegExp; rows: Record<string, unknown>[] }> = [];
  failOn: RegExp | null = null;
  // Throw an OCC conflict the first `remaining` times a matching query runs,
  // then let it through — simulates a transaction that loses the OCC race a
  // bounded number of times before committing.
  conflicts: Array<{ match: RegExp; remaining: number }> = [];
  ended = false;

  conflictOnce(match: RegExp, times = 1) {
    this.conflicts.push({ match, remaining: times });
  }

  async query(text: string, values?: unknown[]) {
    this.calls.push({ text, values });
    if (this.failOn?.test(text)) throw new Error(`injected failure on: ${text}`);
    const conflict = this.conflicts.find((c) => c.remaining > 0 && c.match.test(text));
    if (conflict) {
      conflict.remaining--;
      throw occConflict();
    }
    const canned = this.responses.find((r) => r.match.test(text));
    return { rows: canned?.rows ?? [] };
  }

  async end() {
    this.ended = true;
  }

  texts(): string[] {
    return this.calls.map((c) => c.text);
  }
}

function factoryOf(client: FakeClient): DatabaseClientFactory {
  return { createClient: async () => client };
}

const clock = createHLCClock({ nodeId: "node-test" });

function sampleRecord() {
  return createDataRecord(
    {
      type: "image/jpeg",
      originAppId: "photos",
      contentHash: "sha256:abc",
      objectStorageKey: "common-data/image/ab/abc",
      mimeType: "image/jpeg",
      sizeBytes: 10,
    },
    clock,
  );
}

let client: FakeClient;
let adapter: AuroraDsqlDatabaseAdapter;

beforeEach(async () => {
  client = new FakeClient();
  adapter = new AuroraDsqlDatabaseAdapter(
    { hostname: "fake.dsql", region: "us-east-1" },
    factoryOf(client),
    "user-a",
  );
  await adapter.init();
});

describe("lifecycle", () => {
  it("refuses queries before init", async () => {
    const cold = new AuroraDsqlDatabaseAdapter(
      { hostname: "fake.dsql", region: "us-east-1" },
      factoryOf(new FakeClient()),
      "user-a",
    );
    await expect(cold.get(sampleRecord().id)).rejects.toThrow(StorageError);
  });

  it("close ends the client; healthCheck reflects connectivity", async () => {
    expect(await adapter.healthCheck()).toBe(true);
    client.failOn = /SELECT 1/;
    expect(await adapter.healthCheck()).toBe(false);
    await adapter.close();
    expect(client.ended).toBe(true);
    expect(await adapter.healthCheck()).toBe(false);
  });
});

describe("put / get / delete", () => {
  it("put issues an upsert over every column with ON CONFLICT(id)", async () => {
    const record = sampleRecord();
    await adapter.put(record);
    const [begin, call, raise, commit] = client.calls;
    expect([begin.text, commit.text]).toEqual(["BEGIN", "COMMIT"]);
    // The node watermark rises in the write's own transaction, from the row.
    expect(raise.text).toMatch(/^insert into "common_data"\."node_watermarks_records" .* select /);
    expect(raise.values).toEqual([
      "user-a",
      record.updatedAt.nodeId,
      serializeHLC(record.updatedAt),
      "user-a",
    ]);
    expect(call.text).toMatch(/^insert into "common_data"\."records" \(/);
    expect(call.text).toContain('on conflict ("user_id", "id") do update set');
    expect(call.text).toContain('"updated_at" = "excluded"."updated_at"');
    // id must never be in the update list (it's the conflict key)
    expect(call.text).not.toContain('"id" = "excluded"."id",');
    // The owner rides last: the scoped compiler stamps every insert.
    expect(call.values).toEqual([...Object.values(recordToRow(record)), "user-a"]);
  });

  it("get round-trips a row and returns null on miss", async () => {
    const record = sampleRecord();
    client.responses.push({
      match: /select \* from "common_data"\."records" where "id"/,
      rows: [recordToRow(record) as unknown as Record<string, unknown>],
    });
    expect(await adapter.get(record.id)).toEqual(record);
    client.responses = [];
    expect(await adapter.get(record.id)).toBeNull();
  });

  it("delete writes a tombstone, bumping deleted_at, updated_at and node_id together, and frees the stand-in slot", async () => {
    const record = sampleRecord();
    const hlc = clock.now();
    await adapter.delete(record.id, hlc);
    const [, call, raise] = client.calls;
    expect(raise.values).toEqual(["user-a", hlc.nodeId, serializeHLC(hlc), "user-a"]);
    expect(call.text).toBe(
      'update "common_data"."records" set "deleted_at" = $1, "updated_at" = $2, "node_id" = $3, "stand_in_slot" = $4, "live_since_as_of" = case when "live_since_as_of" = "updated_at" then $5 else "live_since_as_of" end where "id" = $6 and "common_data"."records"."user_id" = $7',
    );
    expect(call.values![0]).toBe(call.values![1]);
    expect(call.values![2]).toBe(hlc.nodeId);
    expect(call.values![3]).toBeNull();
    expect(call.values![4]).toBe(call.values![1]);
    expect(call.values![5]).toBe(record.id);
  });
});

describe("query pagination", () => {
  it("reports hasMore + nextCursor when limit+1 rows come back", async () => {
    const rows = [sampleRecord(), sampleRecord(), sampleRecord()].map(
      (r) => recordToRow(r) as unknown as Record<string, unknown>,
    );
    client.responses.push({ match: /select \*/, rows });
    const result = await adapter.query({ limit: 2 });
    expect(result.records).toHaveLength(2);
    expect(result.hasMore).toBe(true);
    expect(result.nextCursor).toBe(result.records[1].id);
  });

  it("reports no more pages when rows fit the limit", async () => {
    client.responses.push({
      match: /select \*/,
      rows: [recordToRow(sampleRecord()) as unknown as Record<string, unknown>],
    });
    const result = await adapter.query({ limit: 2 });
    expect(result.hasMore).toBe(false);
    expect(result.nextCursor).toBeNull();
  });
});

describe("savepoint transactions (DSQL shape)", () => {
  it("wraps the callback in SAVEPOINT … RELEASE on success", async () => {
    const record = sampleRecord();
    await adapter.transaction(async (tx) => {
      await tx.put(record);
    });
    expect(client.texts()).toEqual([
      "SAVEPOINT starkeep_transaction",
      expect.stringContaining('insert into "common_data"."records"'),
      "RELEASE SAVEPOINT starkeep_transaction",
    ]);
  });

  it("rolls back to the savepoint then releases it on failure", async () => {
    await expect(
      adapter.transaction(async () => {
        throw new Error("callback exploded");
      }),
    ).rejects.toThrow(TransactionError);
    expect(client.texts()).toEqual([
      "SAVEPOINT starkeep_transaction",
      "ROLLBACK TO SAVEPOINT starkeep_transaction",
      "RELEASE SAVEPOINT starkeep_transaction",
    ]);
  });
});

describe("batch", () => {
  it("brackets operations in BEGIN/COMMIT", async () => {
    const record = sampleRecord();
    await adapter.batch([
      { type: "put", record },
      { type: "delete", id: record.id, hlc: clock.now() },
    ]);
    const texts = client.texts();
    expect(texts[0]).toBe("BEGIN");
    expect(texts[texts.length - 1]).toBe("COMMIT");
    expect(texts.some((t) => t.startsWith('insert into "common_data"."records"'))).toBe(true);
    expect(texts.some((t) => t.startsWith('update "common_data"."records" set "deleted_at"'))).toBe(
      true,
    );
  });

  it("rolls back when an operation fails", async () => {
    client.failOn = /insert into "common_data"\."records"/;
    await expect(adapter.batch([{ type: "put", record: sampleRecord() }])).rejects.toThrow(
      /injected failure/,
    );
    const texts = client.texts();
    expect(texts[texts.length - 1]).toBe("ROLLBACK");
  });
});

describe("OCC retry", () => {
  it("retries put past OCC conflicts until the upsert commits", async () => {
    client.conflictOnce(/insert into "common_data"\."records"/, 2);
    await adapter.put(sampleRecord());
    const inserts = client
      .texts()
      .filter((t) => t.startsWith('insert into "common_data"."records"'));
    // Two conflicted attempts + one that committed.
    expect(inserts).toHaveLength(3);
  });

  it("does NOT retry a non-OCC failure — it propagates on the first attempt", async () => {
    client.failOn = /insert into "common_data"\."records"/;
    await expect(adapter.put(sampleRecord())).rejects.toThrow(/injected failure/);
    const inserts = client
      .texts()
      .filter((t) => t.startsWith('insert into "common_data"."records"'));
    expect(inserts).toHaveLength(1);
  });

  it("replays the whole BEGIN…COMMIT when COMMIT loses the OCC race", async () => {
    client.conflictOnce(/COMMIT/, 1);
    await adapter.batch([{ type: "put", record: sampleRecord() }]);
    const texts = client.texts();
    // First attempt: BEGIN, INSERT, COMMIT(conflict) -> ROLLBACK.
    // Second attempt: BEGIN, INSERT, COMMIT(ok).
    expect(texts.filter((t) => t === "BEGIN")).toHaveLength(2);
    expect(texts.filter((t) => t === "COMMIT")).toHaveLength(2); // conflicted + committed
    expect(texts.filter((t) => t === "ROLLBACK")).toHaveLength(1);
  });

  it("replays the whole SAVEPOINT…RELEASE when RELEASE loses the OCC race", async () => {
    client.conflictOnce(/RELEASE SAVEPOINT/, 1);
    let callbackRuns = 0;
    await adapter.transaction(async (tx) => {
      callbackRuns++;
      await tx.put(sampleRecord());
    });
    // Callback replayed once because the savepoint release conflicted.
    expect(callbackRuns).toBe(2);
    const texts = client.texts();
    expect(texts.filter((t) => t === "SAVEPOINT starkeep_transaction")).toHaveLength(2);
  });
});

describe("metadata tables", () => {
  it("upserts metadata into the category table derived from the type", async () => {
    const record = sampleRecord();
    await adapter.putMetadata("image/jpeg", { recordId: record.id, width: 800, height: 600 });
    const [call] = client.calls;
    expect(call.text).toContain('insert into "common_data"."record_image_metadata"');
    expect(call.text).toContain('on conflict ("user_id", "record_id") do update set');
    expect(call.text).toContain('"width" = "excluded"."width"');
    // `record_type` rides after `record_id`: it is the grant discriminant
    // every read of the row gates on, set from the type this call names.
    // `deleted_at` follows it, always null: writing metadata asserts the row is
    // live, so an app re-reporting a restored record's dimensions lifts the
    // tombstone rather than writing into a row nobody can read.
    expect(call.values).toEqual([record.id, "image/jpeg", null, 800, 600, "user-a"]);
  });

  it("still updates the discriminant when the row carries nothing else", async () => {
    const record = sampleRecord();
    await adapter.putMetadata("image/jpeg", { recordId: record.id });
    // `record_type` is always a column to update, so the DO NOTHING branch is
    // now unreachable — which is right: an upsert that left the discriminant
    // alone would be an upsert that could leave a stale one behind.
    expect(client.calls[0].text).toContain('on conflict ("user_id", "record_id") do update set');
    expect(client.calls[0].values).toEqual([record.id, "image/jpeg", null, "user-a"]);
  });

  it("refuses a bare category, which would store an ungated discriminant", async () => {
    const record = sampleRecord();
    await expect(adapter.putMetadata("image", { recordId: record.id, width: 1 })).rejects.toThrow(
      /needs the record's own type/,
    );
  });

  it("getMetadata round-trips and getMetadataByIds maps rows by record", async () => {
    const record = sampleRecord();
    client.responses.push({
      match: /select \* from "common_data"\."record_image_metadata"/,
      rows: [{ record_id: record.id, width: 800 }],
    });
    expect(await adapter.getMetadata("image/jpeg", record.id)).toEqual({
      recordId: record.id,
      width: 800,
    });
    const byIds = await adapter.getMetadataByIds("image/jpeg", [record.id]);
    expect(byIds.get(record.id)).toEqual({ recordId: record.id, width: 800 });
    expect(await adapter.getMetadataByIds("image/jpeg", [])).toEqual(new Map());
  });

  it("deleteMetadata targets the category table by record id", async () => {
    const record = sampleRecord();
    await adapter.deleteMetadata("image/jpeg", record.id);
    expect(client.calls[0].text).toBe(
      'delete from "common_data"."record_image_metadata" where "record_id" = $1 and "common_data"."record_image_metadata"."user_id" = $2',
    );
  });

  it("tombstoneMetadata stamps the column rather than removing the row", async () => {
    const record = sampleRecord();
    await adapter.tombstoneMetadata("image/jpeg", record.id, {
      wallTime: 1_700_000_000_000,
      counter: 0,
      nodeId: "node-a",
    });
    expect(client.calls[0].text).toBe(
      'update "common_data"."record_image_metadata" set "deleted_at" = $1 where "record_id" = $2 and "common_data"."record_image_metadata"."user_id" = $3',
    );
    expect(client.calls[0].values[1]).toBe(record.id);
  });

  it("restoreMetadata clears the column again", async () => {
    const record = sampleRecord();
    await adapter.restoreMetadata("image/jpeg", record.id);
    expect(client.calls[0].text).toBe(
      'update "common_data"."record_image_metadata" set "deleted_at" = $1 where "record_id" = $2 and "common_data"."record_image_metadata"."user_id" = $3',
    );
    expect(client.calls[0].values).toEqual([null, record.id, "user-a"]);
  });
});
