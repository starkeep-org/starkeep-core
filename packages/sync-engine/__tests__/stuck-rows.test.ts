/**
 * An older cloud keeps a newer version of a pushed row to itself, so a device
 * that missed the edit offers its older version in every sync. The device stops
 * offering such a stuck row, and newer rows of the same writer still go out.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateId, serializeHLC, type StarkeepId } from "@starkeep/protocol-primitives";
import { createSyncEngine } from "../src/sync-engine.js";
import { createMemorySyncStateStore } from "./sync-test-harness/memory-sync-state.js";
import {
  APP_ID,
  PAGE,
  ROUND_LIMIT,
  settle,
  world as anyWorld,
  type Channel,
  type World,
} from "./sync-test-harness/repair-world.js";
import { buildSide } from "./sync-test-harness/side.js";
import { uploadAfterRound, uploaderClockFor } from "./sync-test-harness/uploader-clock.js";

const sync = (engine: ReturnType<World["start"]>) => engine.sync({ maxRounds: ROUND_LIMIT });

/** A device and a cloud that keeps the version that won to itself. */
async function world(channel: Channel): Promise<World> {
  const w = await anyWorld(channel);
  w.wire.olderCloud = true;
  return w;
}

/** Another device edits `id`, the cloud holds the edit, and this device misses it. */
async function missEdit(w: World, id: string): Promise<void> {
  const at = { ...w.cloud.clock.now(), nodeId: "P" };
  const record = await w.local.db.get(id as StarkeepId);
  if (record) await w.cloud.db.put({ ...record, updatedAt: at });
  else {
    const key = id.split("::").at(-1)!;
    await w.cloud.applier.apply({
      appId: APP_ID,
      table: "test_rows",
      op: "insert",
      where: { id: key },
      row: { id: key, value: "edited", updated_at: serializeHLC(at), deleted_at: null },
      timestamp: at,
    });
  }
  const marks = await w.syncState.getWatermarks();
  await w.syncState.setWatermarks({ ...marks, P: at });
}

/** Another device adds `count` rows to the cloud, which this device then downloads. */
async function cloudRows(w: World, count: number): Promise<void> {
  const row = (await w.local.db.query({})).records[0]!;
  for (let i = 0; i < count; i += 1) {
    const at = { ...w.cloud.clock.now(), nodeId: "P" };
    await w.cloud.db.put({ ...row, id: generateId() as StarkeepId, createdAt: at, updatedAt: at });
  }
}

/** A device whose newest `missed` rows have an edit in the cloud that it does not know. */
async function stuck(channel: Channel, missed = 1) {
  const w = await world(channel);
  const add = () => (channel === "app" ? w.appRow() : w.record());
  await add();
  const ids: string[] = [];
  for (let i = 0; i < missed; i += 1) ids.push(await add());
  const engine = w.start();
  await settle(w, engine);
  for (const id of ids) await missEdit(w, id);
  w.wire.sent.length = 0;
  w.wire.exchanges = 0;
  return { w, engine, add, ids };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("after three finished syncs beside a missed edit", () => {
  it("[SYNC-712] a new photo reaches another device after both sync", async () => {
    const { w, engine } = await stuck("drive");
    for (let i = 0; i < 4; i += 1) await sync(engine);
    const photo = await w.record(undefined, true);
    let t = 0;
    const wallClock = () => t++;
    const phone = await buildSide({ role: "local", nodeId: "M", wallClock, appId: APP_ID });
    const phoneEngine = createSyncEngine({
      localDatabaseAdapter: phone.db,
      localObjectStorage: phone.storage,
      remoteObjectStorage: w.cloud.storage,
      transport: w.transport,
      clock: phone.clock,
      syncState: createMemorySyncStateStore(),
      uploaderTimers: uploaderClockFor(phone),
      maxItems: PAGE,
    });

    expect((await sync(engine)).complete).toBe(true);
    await uploadAfterRound(engine, uploaderClockFor(w.local));
    await sync(engine);
    await sync(phoneEngine);

    expect(await phone.db.get(photo)).not.toBeNull();
    expect(await phone.storage.has(`common-data/image/${photo}`)).toBe(true);
  });

  it.each(["label", "app row"] as const)(
    "a new %s of the same writer reaches the cloud in the next sync",
    async (kind) => {
      const { w, engine, add } = await stuck(kind === "app row" ? "app" : "drive");
      for (let i = 0; i < 4; i += 1) await sync(engine);

      if (kind === "label") {
        const [first] = (await w.local.db.query({})).records;
        const label = { recordId: first!.id, appId: APP_ID, key: "faces", value: "mine" };
        await w.local.db.upsertLabels([
          { ...label, recordType: "image/jpeg", hlc: w.local.clock.now() },
        ]);
      } else await add();
      expect(await w.missingInCloud()).toHaveLength(1);

      const result = await sync(engine);

      expect(await w.missingInCloud()).toEqual([]);
      expect(result).toMatchObject({ complete: true, stalled: false });
      expect(result.refusedAuthors).toBeUndefined();
    },
  );

  it.each(["drive", "app"] as const)("the unchanged row costs no request, %s", async (channel) => {
    const { w, engine } = await stuck(channel);
    const syncs: [number, boolean][] = [];
    for (let i = 0; i < 5; i += 1) {
      const { rounds, complete } = await sync(engine);
      syncs.push([rounds, complete]);
    }
    expect(syncs).toEqual([
      [1, true],
      [2, true],
      [2, true],
      [2, false],
      [1, false],
    ]);
    w.wire.sent.length = 0;
    w.wire.exchanges = 0;

    for (let i = 0; i < 4; i += 1) {
      const result = await sync(engine);
      expect(result).toMatchObject({ complete: false, refusedAuthors: ["L"] });
    }

    expect(w.wire.sent).toEqual([]);
    // One request for each sync, as when nothing at all is left to send.
    expect(w.wire.exchanges).toBe(4);
  });

  it("the device learns of the edit through a check, also once a newer row went out", async () => {
    const { w, engine, add, ids } = await stuck("drive");
    const id = ids[0] as StarkeepId;
    for (let i = 0; i < 4; i += 1) await sync(engine);
    await add();
    expect((await sync(engine)).complete).toBe(true);
    // The syncs read as finished, and the older version stays.
    expect((await sync(engine)).complete).toBe(true);
    expect((await w.local.db.get(id))!.updatedAt.nodeId).toBe("L");

    const found = await engine.verify();
    expect(found.settled).toBe(true);
    expect(found.missingAtPeer + found.missingLocally).toBeGreaterThan(0);
    await sync(engine);

    expect((await w.local.db.get(id))!.updatedAt.nodeId).toBe("P");
    expect(await engine.verify()).toMatchObject({
      settled: true,
      missingAtPeer: 0,
      missingLocally: 0,
    });
  });

  it("the state ends when a check brings the edit", async () => {
    const { w, engine, ids } = await stuck("drive");
    for (let i = 0; i < 4; i += 1) await sync(engine);
    await engine.verify();
    await sync(engine);
    expect((await w.local.db.get(ids[0] as StarkeepId))!.updatedAt.nodeId).toBe("P");
    const after = await sync(engine);
    expect(after).toMatchObject({ complete: true, stalled: false });
    expect(after.refusedAuthors).toBeUndefined();
  });

  it("the state ends when a later edit of the row arrives without a check", async () => {
    const { w, engine, ids } = await stuck("drive");
    for (let i = 0; i < 4; i += 1) await sync(engine);
    const row = (await w.cloud.db.get(ids[0] as StarkeepId))!;
    await w.cloud.db.put({ ...row, updatedAt: { ...w.cloud.clock.now(), nodeId: "P" } });
    await sync(engine);
    const after = await sync(engine);
    expect(after).toMatchObject({ complete: true, stalled: false });
    expect(after.refusedAuthors).toBeUndefined();
  });

  it("a restarted device offers the row in three more syncs, and sends a new one at once", async () => {
    const { w, engine, add } = await stuck("drive");
    for (let i = 0; i < 4; i += 1) await sync(engine);
    w.wire.sent.length = 0;
    const again = w.start();
    for (let i = 0; i < 5; i += 1) await sync(again);
    expect(w.wire.sent).toHaveLength(3);
    await add();
    await sync(again);
    expect(await w.missingInCloud()).toEqual([]);
  });
});

describe("the count of the syncs in vain", () => {
  it("stands still in a sync that could not read a table", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { w, engine } = await stuck("drive");
    // The first sync learns the cloud's position, and two send the row in vain.
    for (let i = 0; i < 3; i += 1) await sync(engine);
    const scan = vi.spyOn(w.local.db, "querySince").mockRejectedValue(new Error("busy"));
    await sync(engine);
    scan.mockRestore();
    w.wire.sent.length = 0;
    for (let i = 0; i < 3; i += 1) await sync(engine);
    expect(w.wire.sent).toHaveLength(1);
  });

  it("ends when the third sync brings the row to the cloud", async () => {
    const w = await world("drive");
    await w.record();
    let losingAll = true;
    const engine = losing(w, () => losingAll);
    for (let i = 0; i < 2; i += 1) await sync(engine);
    losingAll = false;
    const third = await sync(engine);
    expect(await w.missingInCloud()).toEqual([]);
    expect(third).toMatchObject({ complete: true });
    expect(third.refusedAuthors).toBeUndefined();
  });
});

describe("a single round", () => {
  it("counts each shipment as progress, and sends no stuck row", async () => {
    const { w, engine, add } = await stuck("drive");
    // The first round only learns the cloud's position.
    await engine.exchange();
    for (let i = 0; i < 3; i += 1) {
      expect(await engine.exchange()).toMatchObject({ shipped: 1, progressed: true });
    }
    for (let i = 0; i < 2; i += 1) await sync(engine);
    expect(await engine.exchange()).toMatchObject({ shipped: 1, progressed: true });
    for (let i = 0; i < 2; i += 1) await sync(engine);
    expect(await engine.exchange()).toMatchObject({ shipped: 0, blocked: true });
    await add();
    expect(await engine.exchange()).toMatchObject({ shipped: 2, progressed: true });
    expect(await w.missingInCloud()).toEqual([]);
  });

  it("is no part of an earlier sync that failed", async () => {
    const { w, engine } = await stuck("drive");
    await sync(engine);
    w.wire.busy = () => true;
    await expect(sync(engine)).rejects.toThrow("503");
    w.wire.busy = () => false;
    for (let i = 0; i < 4; i += 1) {
      expect(await engine.exchange()).toMatchObject({ shipped: 1, progressed: true });
    }
  });
});

describe("with more stuck rows than one page", () => {
  const MISSED = 2 * PAGE + 5;

  it("every sync ends after a few rounds, and the unchanged rows then cost no request", async () => {
    const { w, engine } = await stuck("drive", MISSED);
    for (let i = 0; i < 4; i += 1) {
      const result = await sync(engine);
      expect(result.rounds).toBeLessThan(8);
      // The first sync only learns the cloud's position.
      expect(result.complete).toBe(i === 0);
    }
    w.wire.sent.length = 0;
    w.wire.exchanges = 0;
    for (let i = 0; i < 4; i += 1) {
      expect((await sync(engine)).refusedAuthors).toEqual(["L"]);
    }
    expect(w.wire.sent).toEqual([]);
    expect(w.wire.exchanges).toBe(4);
  });
});

/** An engine over `w` whose cloud loses the rows of the pushes that `drops` names. */
function losing(w: World, drops: (push: number, ids: readonly string[]) => boolean) {
  let push = 0;
  return w.start(PAGE, {
    transport: {
      exchange(request) {
        const ids = (request.records ?? []).map((row) => row.id);
        if (ids.length > 0) push += 1;
        const lost = ids.length > 0 && drops(push, ids);
        return w.transport.exchange(lost ? { ...request, records: [] } : request);
      },
    },
  });
}

describe("a page that did not land yet is no stuck page", () => {
  it.each([2, 4])("so no later page hides it, when the cloud loses %i pushes", async (lost) => {
    const w = await world("drive");
    for (let i = 0; i < 2 * PAGE + 5; i += 1) await w.record();
    const engine = losing(w, (push) => push <= lost);

    for (let i = 0; i < 3; i += 1) await sync(engine);

    expect(await w.missingInCloud()).toEqual([]);
  });
});

describe("rows that the cloud lost go out again", () => {
  it("a new row beside a stuck one, in the next sync", async () => {
    const { w, add } = await stuck("drive");
    let added = "";
    let lost = 0;
    const engine = losing(w, (_push, ids) => ids.includes(added) && ++lost === 1);
    for (let i = 0; i < 4; i += 1) await sync(engine);
    added = await add();

    await sync(engine);
    expect(await w.missingInCloud()).toEqual([added]);
    await sync(engine);

    expect(await w.missingInCloud()).toEqual([]);
  });

  it("after a check, when three syncs sent them in vain", async () => {
    const w = await world("drive");
    const id = await w.record();
    let losingAll = true;
    const engine = losing(w, () => losingAll);
    for (let i = 0; i < 3; i += 1) await sync(engine);
    losingAll = false;
    await sync(engine);
    expect(await w.missingInCloud()).toEqual([id]);

    await engine.verify();
    await sync(engine);

    expect(await w.missingInCloud()).toEqual([]);
  });

  it("after three syncs that the limit of rounds stopped", async () => {
    const w = await world("drive");
    await w.record();
    let losingAll = true;
    const engine = losing(w, () => losingAll);
    for (let i = 0; i < 3; i += 1) {
      await cloudRows(w, 3 * PAGE);
      await engine.sync({ maxRounds: 2 });
    }
    losingAll = false;

    await sync(engine);

    expect(await w.missingInCloud()).toEqual([]);
  });
});

describe("beside the stuck rows of another writer", () => {
  it("every push ends, also when the rows of both writers fill a page", async () => {
    const w = await world("drive");
    const add = (nodeId: string) => w.record({ ...w.local.clock.now(), nodeId });
    for (const writer of ["L", "W"]) {
      for (let i = 0; i < PAGE; i += 1) await missEdit(w, await add(writer));
    }
    const engine = w.start();

    // The second writer gets a place only once the first one's rows wait.
    for (let i = 0; i < 6; i += 1) await sync(engine);
    w.wire.sent.length = 0;
    for (let i = 0; i < 3; i += 1) {
      const { refusedAuthors } = await sync(engine);
      expect([...refusedAuthors!].sort()).toEqual(["L", "W"]);
    }

    expect(w.wire.sent).toEqual([]);
  });
});

describe("rows that the cloud does not take in", () => {
  /** An engine whose cloud answers, but stores no push that holds one of the rows `at`. */
  function refusing(
    w: World,
    kind: "refuses them by name" | "cannot read its tables",
    at: { on: boolean; rows?: ReadonlySet<string> },
  ) {
    const offered: string[][] = [];
    const engine = w.start(PAGE, {
      transport: {
        async exchange(request) {
          const ids = (request.records ?? []).map((row) => row.id as string);
          if (ids.length > 0) offered.push(ids);
          if (!at.on || !ids.some((id) => at.rows?.has(id) ?? true)) {
            return w.transport.exchange(request);
          }
          const response = await w.transport.exchange({ ...request, records: [] });
          return kind === "refuses them by name"
            ? { ...response, haltedAuthors: ["L"] }
            : { ...response, responderWatermarks: {}, coverageComplete: false };
        },
      },
    });
    return { engine, offered };
  }
  const kinds = ["refuses them by name", "cannot read its tables"] as const;

  it.each(kinds)("are never passed when it %s, also during a download", async (kind) => {
    const w = await world("drive");
    const ids: string[] = [];
    for (let i = 0; i < 2 * PAGE + 5; i += 1) ids.push(await w.record());
    const at = { on: true };
    const { engine, offered } = refusing(w, kind, at);

    for (let i = 0; i < 6; i += 1) {
      await cloudRows(w, 5 * PAGE);
      expect(await sync(engine)).toMatchObject({ complete: false, stalled: true });
    }
    expect([...new Set(offered.flat())]).toEqual(ids.slice(0, PAGE));

    at.on = false;
    await sync(engine);
    expect(await w.missingInCloud()).toEqual([]);
  });

  it.each(kinds)("are never passed when it %s after two syncs in vain", async (kind) => {
    const { w, add, ids } = await stuck("drive", PAGE);
    const added = await add();
    const at = { on: false, rows: new Set(ids) };
    const { engine, offered } = refusing(w, kind, at);
    for (let i = 0; i < 2; i += 1) await sync(engine);
    at.on = true;
    await cloudRows(w, 5 * PAGE);

    await sync(engine);

    expect(offered.flat()).not.toContain(added);
  });

  it.each(kinds)("never count as stuck when it %s", async (kind) => {
    const w = await world("drive");
    await w.record();
    const at = { on: true };
    const { engine } = refusing(w, kind, at);
    // One round learns the cloud's position, and one sends the row.
    for (let i = 0; i < 5; i += 1) expect((await sync(engine)).rounds).toBe(2);
    at.on = false;

    await sync(engine);

    expect(await w.missingInCloud()).toEqual([]);
  });
});
