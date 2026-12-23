/**
 * `POST data/records/changes` as the shared routes answer it: what one answer
 * holds and which values it refuses. The late arrivals are tested over the
 * wire, in the local data server's and the cloud data server's own suites.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  buildAccessGrants,
  createDataRecord,
  createHLCClock,
  DEFAULT_STAND_IN_STANDARDS,
  type AccessGrants,
  type DataRecord,
} from "@starkeep/protocol-primitives";
import { MockDatabaseAdapter } from "@starkeep/storage-adapter";
import {
  adapterRecordStore,
  answerCommonRecordRoute,
  type CommonRecordRouteContext,
} from "../src/common-records/routes.js";

const clock = createHLCClock({ nodeId: "node-a" });
let db: MockDatabaseAdapter;
let grants: AccessGrants;
let n = 0;

const reading = (...types: string[]): AccessGrants =>
  buildAccessGrants(
    types.map((typeId) => ({ typeId, access: "read" as const, metadataWrite: false })),
    { allAccess: false },
  );

beforeEach(async () => {
  db = new MockDatabaseAdapter();
  await db.init();
  grants = reading("image/jpeg");
});

const context = (): CommonRecordRouteContext => ({
  appId: "photos",
  grants: () => grants,
  declaredLabelKeys: () => new Set(),
  database: db,
  records: adapterRecordStore(db, clock),
  clock,
  standards: () => DEFAULT_STAND_IN_STANDARDS,
  files: { has: async () => false, resolvePath: async () => null },
});

async function put(over: Partial<Parameters<typeof createDataRecord>[0]> = {}) {
  const hash = `hash-${n++}`;
  const record: DataRecord = createDataRecord(
    {
      type: "image/jpeg",
      originAppId: "photos",
      contentHash: hash,
      objectStorageKey: hash,
      sizeBytes: 1,
      originalFilename: hash,
      ...over,
    },
    clock,
  );
  await db.put(record);
  return record;
}

const post = (body: unknown) =>
  answerCommonRecordRoute(context(), {
    method: "POST",
    path: "data/records/changes",
    search: "",
    readBody: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  });

interface Answer {
  records: Array<Record<string, unknown>>;
  deleted: string[];
  hasMore: boolean;
  next: string;
}

async function ask(body: unknown): Promise<Answer> {
  const answer = await post(body);
  expect(answer?.status, JSON.stringify(answer?.body)).toBe(200);
  return answer!.body as Answer;
}

describe("the changes question", () => {
  it("answers null with the current value and no record", async () => {
    await put();
    const now = await ask({ since: null });
    expect(now).toMatchObject({ records: [], deleted: [], hasMore: false });
    expect(await ask({ since: now.next })).toEqual(now);
  });

  it("reports changed records and deletions once, in one answer", async () => {
    const kept = await put();
    const removed = await put();
    const { next } = await ask({ since: null });
    await db.put({ ...kept, updatedAt: clock.now() });
    await db.delete(removed.id, clock.now());
    const answer = await ask({ since: next });
    expect(answer.records.map((r) => r["id"])).toEqual([kept.id]);
    expect(answer.deleted).toEqual([removed.id]);
    expect(await ask({ since: answer.next })).toMatchObject({ records: [], deleted: [] });
  });

  it("leaves out stand-ins and records with the refused label, without shortening a page", async () => {
    const { next } = await ask({ since: null });
    const hidden = await put();
    await db.upsertLabels([
      {
        recordId: hidden.id,
        recordType: hidden.type,
        appId: "photos",
        key: "hidden",
        value: "",
        hlc: clock.now(),
      },
    ]);
    const first = await put();
    await put({ parentId: first.id, standInRole: "canonical", fidelity: 100 });
    const second = await put();
    const answer = await ask({ since: next, limit: 2, notLabel: "photos/hidden" });
    expect(answer.records.map((r) => r["id"])).toEqual([first.id, second.id]);
    expect(answer.hasMore).toBe(false);
  });

  it("adds metadata and labels when asked", async () => {
    const { next } = await ask({ since: null });
    const photo = await put();
    await db.putMetadata("image/jpeg", { recordId: photo.id, width: 640 });
    const bare = await ask({ since: next });
    expect(bare.records[0]).not.toHaveProperty("metadata");
    const full = await ask({ since: next, include: ["metadata", "labels"] });
    expect(full.records[0]).toMatchObject({ metadata: { width: 640 }, labels: [] });
  });

  it("refuses a value from before the app's access changed", async () => {
    await put({ type: "image/png" });
    const { next } = await ask({ since: null });
    grants = reading("image/jpeg", "image/png");
    expect(await post({ since: next })).toMatchObject({ status: 400 });
  });

  it("answers an app that may read nothing with nothing", async () => {
    grants = reading();
    await put();
    const { next } = await ask({ since: null });
    expect(await ask({ since: next })).toMatchObject({ records: [], deleted: [], hasMore: false });
  });

  it.each([
    ["not JSON", "{"],
    ["a list", []],
    ["null", null],
  ])("refuses %s", async (_what, body) => {
    expect(await post(body)).toMatchObject({ status: 400 });
  });
});
