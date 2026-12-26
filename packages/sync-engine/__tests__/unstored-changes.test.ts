/**
 * What a change that this node cannot store holds back, and what the node says
 * about it.
 */
import { describe, expect, it } from "vitest";
import {
  compareHLC,
  createDataRecord,
  generateId,
  type HLCTimestamp,
  type RecordLabel,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import { APP_ID, world, type Side, type World } from "./sync-test-harness/repair-world.js";

const PHONE = "phone";
const DISK_ERROR = "NOT NULL constraint failed: record_labels.value";

/** A minute passes before each sync, so each failure counts as a try of its own. */
function device(w: World, page = 100) {
  let now = 0;
  const engine = w.start(page, { monotonicNow: () => now });
  const sync = () => {
    now += 60_000;
    return engine.sync();
  };
  return { engine, sync };
}

/** A photo on one side, written by `author` when the side only relays it. */
async function photo(side: Side, author = side.nodeId, at?: HLCTimestamp): Promise<StarkeepId> {
  const record = createDataRecord(
    {
      type: "image/jpeg",
      originAppId: APP_ID,
      contentHash: `sha256:${generateId()}`,
      objectStorageKey: "",
      mimeType: "image/jpeg",
      sizeBytes: 0,
    },
    side.clock,
  );
  const updatedAt = at ?? { ...record.updatedAt, nodeId: author };
  await side.db.put({ ...record, createdAt: updatedAt, updatedAt });
  return record.id;
}

async function label(side: Side, recordId: StarkeepId, author: string): Promise<RecordLabel> {
  const at = { ...side.clock.now(), nodeId: author };
  const row: RecordLabel = {
    recordId,
    appId: APP_ID,
    key: "faces",
    value: "Sam",
    recordType: "image/jpeg",
    createdAt: at,
    updatedAt: at,
    nodeId: author,
    deletedAt: null,
  };
  await side.db.putLabel(row);
  return row;
}

/** Makes the device's table refuse every label, until the returned function runs. */
function refuseLabels(side: Side): () => void {
  const put = side.db.putLabel;
  side.db.putLabel = async () => {
    throw new Error(DISK_ERROR);
  };
  return () => void (side.db.putLabel = put);
}

const holds = async (side: Side, id: StarkeepId) => (await side.db.get(id)) !== null;

describe("a label that this node cannot store", () => {
  it("[SYNC-742] keeps no photo of this node from the cloud, and no other writer's photo from here", async () => {
    const w = await world("drive");
    const { sync } = device(w);
    await label(w.cloud, await photo(w.cloud, PHONE), PHONE);
    refuseLabels(w.local);
    const mine = await photo(w.local);
    const theirs = await photo(w.cloud, "tablet");

    const result = await sync();

    expect(await holds(w.cloud, mine)).toBe(true);
    expect(await holds(w.local, theirs)).toBe(true);
    // The sync still says that something did not arrive.
    expect(result.complete).toBe(false);
  });

  it("stays above its writer's position, also when a page holds nothing but newer rows of the writer", async () => {
    const w = await world("drive");
    const { sync } = device(w, 2);
    const first = await photo(w.cloud, PHONE);
    await sync();
    const refused = await label(w.cloud, first, PHONE);
    const later: StarkeepId[] = [];
    for (let i = 0; i < 6; i += 1) later.push(await photo(w.cloud, PHONE));
    const clear = refuseLabels(w.local);

    for (let i = 0; i < 5; i += 1) {
      await sync();
      const position = (await w.syncState.getWatermarks())[PHONE]!;
      expect(compareHLC(position, refused.updatedAt)).toBeLessThan(0);
    }

    clear();
    await sync();
    expect(await w.local.db.getLabel(first, APP_ID, "faces", "Sam")).not.toBeNull();
    for (const id of later) expect(await holds(w.local, id)).toBe(true);
  });

  it("holds back the photo that its writer changed at the same time", async () => {
    const w = await world("drive");
    const { sync } = device(w);
    const refused = await label(w.cloud, await photo(w.cloud, PHONE), PHONE);
    await photo(w.cloud, PHONE, refused.updatedAt);
    refuseLabels(w.local);

    await sync();

    const position = (await w.syncState.getWatermarks())[PHONE]!;
    expect(compareHLC(position, refused.updatedAt)).toBeLessThan(0);
  });

  it("stays above the start of a repair that asks for it again, until the repair gives up", async () => {
    const w = await world("drive");
    const { engine, sync } = device(w);
    const refused = await label(w.cloud, await photo(w.cloud, PHONE), PHONE);
    await photo(w.cloud, PHONE);
    await sync();
    const labels = (w.local.db as unknown as { labels: Map<string, unknown> }).labels;
    labels.clear();
    const clear = refuseLabels(w.local);

    expect(await engine.checkNow()).toMatchObject({ settled: true, missingLocally: 1 });
    for (let i = 0; i < 2; i += 1) {
      await sync();
      const floor = (await w.syncState.getInboundFloors())[PHONE]!;
      expect(compareHLC(floor, refused.updatedAt)).toBeLessThan(0);
    }
    await sync();
    expect(await w.syncState.getInboundFloors()).toEqual({});

    // The next check finds the label missing, and starts the repair again.
    clear();
    await engine.checkNow();
    await sync();
    expect(labels.size).toBe(1);
  });
});
