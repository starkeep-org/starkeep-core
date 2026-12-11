/**
 * The common-record routes both SQLite nodes answer (STA-95): the local data
 * server, and a browser's offline copy. These pin the grant gates, the write
 * paths and the node-supplied answers (availability, path, URLs); the local
 * data server's own tests pin the same routes over HTTP.
 */
import { describe, it, expect, beforeEach } from "vitest";
import {
  buildAccessGrants,
  createDataRecord,
  createHLCClock,
  type DataRecord,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import { MockDatabaseAdapter } from "@starkeep/storage-adapter";
import {
  adapterRecordStore,
  answerCommonRecordRoute,
  type CommonRecordRouteContext,
} from "../src/common-records/routes.js";
import { DEFAULT_STAND_IN_STANDARDS } from "@starkeep/protocol-primitives";

const clock = createHLCClock({ nodeId: "node-a" });
let db: MockDatabaseAdapter;
let changed: string[][];
let n = 0;

beforeEach(async () => {
  db = new MockDatabaseAdapter();
  await db.init();
  changed = [];
});

function ctx(
  grants: Array<{ typeId: string; access: "read" | "readwrite"; metadataWrite?: boolean }>,
  over: Partial<CommonRecordRouteContext> = {},
): CommonRecordRouteContext {
  return {
    appId: "photos",
    grants: () =>
      buildAccessGrants(
        grants.map((g) => ({ ...g, metadataWrite: g.metadataWrite ?? false })),
        { allAccess: false },
      ),
    declaredLabelKeys: () => new Set(["faces"]),
    database: db,
    records: adapterRecordStore(db, clock),
    clock,
    standards: () => DEFAULT_STAND_IN_STANDARDS,
    files: { has: async () => false, resolvePath: async () => null },
    onChange: (ids) => changed.push(ids),
    ...over,
  };
}

async function put(type = "image/jpeg"): Promise<DataRecord> {
  const hash = `hash-${n++}`;
  const record = createDataRecord(
    {
      type,
      originAppId: "photos",
      contentHash: hash,
      objectStorageKey: `common-data/${type.split("/")[0]}/aa/${hash}`,
      sizeBytes: 1024,
      originalFilename: `f-${n}`,
    },
    clock,
  );
  await db.put(record);
  return record;
}

function call(
  c: CommonRecordRouteContext,
  method: string,
  path: string,
  body?: unknown,
  search = "",
) {
  return answerCommonRecordRoute(c, {
    method,
    path,
    search,
    readBody: async () => (body === undefined ? "" : JSON.stringify(body)),
  });
}

const READ_IMAGES = [{ typeId: "image/jpeg", access: "read" as const }];

describe("common-record reads", () => {
  it("lists only the types the app may read, with the node's availability and path", async () => {
    const image = await put("image/jpeg");
    await put("text/markdown");
    const answer = await call(ctx(READ_IMAGES), "GET", "data/records");
    expect(answer?.status).toBe(200);
    const body = answer!.body as { records: Array<Record<string, unknown>>; hasMore: boolean };
    expect(body.records.map((r) => r.id)).toEqual([image.id]);
    expect(body.records[0]).toMatchObject({ availability: { state: "absent" }, path: null });
    expect(body.hasMore).toBe(false);
  });

  it("answers instant and the node's path where the bytes sit", async () => {
    const image = await put();
    const c = ctx(READ_IMAGES, {
      files: { has: async () => true, resolvePath: async (key) => `/disk/${key}` },
    });
    const body = (await call(c, "GET", "data/records"))!.body as {
      records: Array<Record<string, unknown>>;
    };
    expect(body.records[0]).toMatchObject({
      availability: { state: "instant" },
      path: `/disk/${image.objectStorageKey}`,
    });
  });

  it("refuses a parameter the route does not know", async () => {
    expect((await call(ctx(READ_IMAGES), "GET", "data/records", undefined, "nope=1"))?.status).toBe(
      400,
    );
  });

  it("answers one record, 403 for an ungranted type and 404 for none", async () => {
    const image = await put();
    const doc = await put("text/markdown");
    const c = ctx(READ_IMAGES);
    const one = await call(c, "GET", `data/records/${image.id}`);
    expect(one).toMatchObject({ status: 200, body: { record: { id: image.id, path: null } } });
    expect((await call(c, "GET", `data/records/${doc.id}`))?.status).toBe(403);
    expect((await call(c, "GET", "data/records/missing"))?.status).toBe(404);
  });

  it("reads metadata by the record's own type", async () => {
    const image = await put();
    await db.putMetadata("image/jpeg", { recordId: image.id, width: 640 });
    const answer = await call(ctx(READ_IMAGES), "GET", `data/records/${image.id}/metadata/video`);
    expect(answer).toMatchObject({ status: 200, body: { metadata: { width: 640 } } });
  });

  it("passes unknown routes back to the caller", async () => {
    expect(await call(ctx(READ_IMAGES), "GET", "data/files/x")).toBeNull();
    expect(await call(ctx(READ_IMAGES), "POST", "data/records/file-urls", {})).toBeNull();
  });
});

describe("common-record writes", () => {
  it("writes metadata with a metadataWrite grant, and moves the record's clock", async () => {
    const image = await put();
    const c = ctx([{ typeId: "image/jpeg", access: "read", metadataWrite: true }]);
    const answer = await call(c, "POST", `data/records/${image.id}/metadata`, {
      typeId: "image/jpeg",
      metadata: { width: 800 },
    });
    expect(answer).toEqual({ status: 200, body: { ok: true } });
    expect(await db.getMetadata("image/jpeg", image.id)).toMatchObject({ width: 800 });
    const after = await db.get(image.id);
    expect(after!.updatedAt).not.toEqual(image.updatedAt);
  });

  it("refuses metadata without the grant", async () => {
    const image = await put();
    const answer = await call(ctx(READ_IMAGES), "POST", `data/records/${image.id}/metadata`, {
      typeId: "image/jpeg",
      metadata: { width: 800 },
    });
    expect(answer?.status).toBe(403);
  });

  it("deletes with a readwrite grant and refuses with read alone", async () => {
    const image = await put();
    expect((await call(ctx(READ_IMAGES), "DELETE", `data/records/${image.id}`))?.status).toBe(403);
    const answer = await call(
      ctx([{ typeId: "image/jpeg", access: "readwrite" }]),
      "DELETE",
      `data/records/${image.id}`,
    );
    expect(answer).toEqual({ status: 200, body: { deleted: true, ids: [image.id] } });
    expect((await db.get(image.id))!.deletedAt).toBeTruthy();
    expect(changed).toEqual([[image.id]]);
  });

  it("adds, replaces and retracts labels under the app's declared keys", async () => {
    const image = await put();
    const c = ctx(READ_IMAGES);
    const label = (key: string, value: string) => ({ recordId: image.id, key, value });
    expect(await call(c, "POST", "data/labels", { labels: [label("faces", "Ann")] })).toEqual({
      status: 200,
      body: { written: 1 },
    });
    expect((await call(c, "POST", "data/labels", { labels: [label("tags", "x")] }))?.status).toBe(
      400,
    );
    expect(
      await call(c, "POST", "data/labels/values", {
        labels: [{ recordId: image.id, key: "faces", values: ["Bo", "Cy"] }],
      }),
    ).toEqual({ status: 200, body: { replaced: 1 } });
    const live = async () =>
      ((await db.getLabelsByRecordIds([image.id as StarkeepId])).get(image.id) ?? [])
        .filter((l) => !l.deletedAt)
        .map((l) => l.value)
        .sort();
    expect(await live()).toEqual(["Bo", "Cy"]);
    expect(
      await call(c, "POST", "data/labels/retract", {
        labels: [{ recordId: image.id, key: "faces", value: "Bo" }],
      }),
    ).toEqual({ status: 200, body: { retracted: 1 } });
    expect(await live()).toEqual(["Cy"]);

    const listed = await call(
      c,
      "GET",
      "data/labels",
      undefined,
      `where=${encodeURIComponent(JSON.stringify({ app_id: "photos", key: "faces" }))}`,
    );
    expect(listed?.status).toBe(200);
    expect((listed!.body as { rows: Array<{ value: string }> }).rows.map((r) => r.value)).toEqual([
      "Cy",
    ]);
    expect(changed).toHaveLength(3);
  });

  it("refuses a label on a record the app cannot read", async () => {
    const doc = await put("text/markdown");
    const answer = await call(ctx(READ_IMAGES), "POST", "data/labels", {
      labels: [{ recordId: doc.id, key: "faces", value: "Ann" }],
    });
    expect(answer?.status).toBeGreaterThanOrEqual(400);
  });
});
