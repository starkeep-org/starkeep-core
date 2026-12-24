import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDataRecord,
  serializeHLC,
  standInSlot,
  type DataRecord,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import {
  changeLiveRecord,
  deleteRecordMetadata,
  restoreRecordMetadata,
  type RecordFacts,
} from "@starkeep/storage-adapter";
import { createSyncEngine } from "../src/sync-engine.js";
import {
  createInProcessSyncTransport,
  type InProcessTransportOptions,
} from "../src/transports/in-process-transport.js";
import { slotOccupant } from "../src/stand-in-slots.js";
import type { SyncTransport } from "../src/types.js";
import { createMemorySyncStateStore } from "./sync-test-harness/memory-sync-state.js";
import {
  keepVersionOnDelete,
  oldCloudTransport,
  oldDevice,
} from "./sync-test-harness/newest-wins-peers.js";
import { buildSide } from "./sync-test-harness/side.js";
import type { Side } from "./sync-test-harness/types.js";

/**
 * A deletion stands against every change that had not heard of it. Only a
 * restore, or adding the photo again after the deletion, brings the photo back.
 */

let time = 0;
beforeEach(() => {
  time = 0;
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

interface Device {
  readonly side: Side;
  /** One round; answers how many records it sent. */
  readonly round: () => Promise<number>;
}
type Version = "new" | "old";

async function library(
  devices: readonly Version[] = ["new", "new"],
  options: { cloud?: Version; maxItems?: number; skews?: readonly number[] } & Pick<
    InProcessTransportOptions,
    "keepLiveOnTombstone"
  > = {},
) {
  const clockOf = (skew: number) => () => (time += 1_000) + skew;
  const cloud = await buildSide({
    role: "cloud",
    nodeId: "cloud",
    wallClock: clockOf(0),
    appId: "photos",
  });
  if (options.cloud === "old") keepVersionOnDelete(cloud);
  const transport: SyncTransport =
    options.cloud === "old"
      ? oldCloudTransport(cloud)
      : createInProcessSyncTransport({
          databaseAdapter: cloud.db,
          clock: cloud.clock,
          objectStorage: cloud.storage,
          ...(options.keepLiveOnTombstone
            ? { keepLiveOnTombstone: options.keepLiveOnTombstone }
            : {}),
        });
  const built: Device[] = [];
  for (const [i, version] of devices.entries()) {
    const nodeId = ["laptop", "desktop", "phone"][i]!;
    const side = await buildSide({
      role: "local",
      nodeId,
      wallClock: clockOf(options.skews?.[i] ?? 0),
      appId: "photos",
    });
    if (version === "old") {
      keepVersionOnDelete(side);
      built.push({ side, round: oldDevice(side, transport) });
      continue;
    }
    let sent = 0;
    const engine = createSyncEngine({
      localDatabaseAdapter: side.db,
      localObjectStorage: side.storage,
      remoteObjectStorage: cloud.storage,
      transport: {
        ...transport,
        exchange: (request) => {
          sent += request.records?.length ?? 0;
          return transport.exchange(request);
        },
      },
      clock: side.clock,
      syncState: createMemorySyncStateStore(),
      ...(options.maxItems ? { maxItems: options.maxItems } : {}),
    });
    built.push({
      side,
      round: async () => {
        sent = 0;
        await engine.exchange();
        return sent;
      },
    });
  }
  return { cloud, devices: built };
}

const sync = async (...devices: Device[]) => {
  for (let i = 0; i < 4; i += 1) for (const d of devices) await d.round();
};
/** Records sent in a full pass after everything settled. */
async function sentWhenSettled(devices: readonly Device[]): Promise<number> {
  await sync(...devices);
  let sent = 0;
  for (const d of devices) sent += await d.round();
  return sent;
}

let files = 0;
const PHOTO = "ab".repeat(32);
/** Blobless, so the tests are about rows and not transfers. */
const BLOBLESS = {
  type: "image/jpeg",
  originAppId: "photos",
  objectStorageKey: "",
  mimeType: "image/jpeg",
  sizeBytes: 0,
};
async function add(side: Side, over: Partial<Parameters<typeof createDataRecord>[0]> = {}) {
  const record = createDataRecord(
    { ...BLOBLESS, contentHash: PHOTO, originalFilename: "doomed.jpg", ...over },
    side.clock,
  );
  await side.db.put(record);
  return record;
}
const addAnother = (side: Side) =>
  add(side, { contentHash: String((files += 1)).padStart(64, "0") });

const AUTOMATIC_WRITES: Record<string, RecordFacts> = {
  measurements: {},
  "the photo's size": { fidelity: 4_000 },
  "the threshold stamp": { canonicalThreshold: 2_560 },
  "the self-canonical mark": { selfCanonical: true },
};
async function automaticWrite(side: Side, id: StarkeepId, facts: RecordFacts = {}) {
  const held = await side.db.get(id);
  if (!held || held.deletedAt) return;
  await side.db.putMetadata(held.type, { recordId: id, width: 10 });
  await changeLiveRecord(side.db, held, side.clock, () => facts);
}
/** A size report of a version before the rule, which raised the number. */
async function oldSizeReport(side: Side, id: StarkeepId, fidelity = 4_000) {
  const held = await side.db.get(id);
  if (!held || held.deletedAt) return;
  const version = held.version + 1;
  await side.db.put({ ...held, fidelity, version, updatedAt: side.clock.now() });
}
async function remove(side: Side, id: StarkeepId) {
  const held = await side.db.get(id);
  if (!held || held.deletedAt) return;
  const at = side.clock.now();
  await side.db.delete(id, at);
  await deleteRecordMetadata(side.db, held, at);
}
async function restore(side: Side, id: StarkeepId) {
  const held = await side.db.get(id);
  if (!held?.deletedAt) return;
  const version = held.version + 1;
  await side.db.put({ ...held, deletedAt: null, updatedAt: side.clock.now(), version });
  await restoreRecordMetadata(side.db, held);
}

async function states(id: StarkeepId, cloud: Side, devices: readonly Device[]) {
  const rows = await Promise.all([cloud, ...devices.map((d) => d.side)].map((s) => s.db.get(id)));
  return rows.map((r) => (r === null ? "absent" : r.deletedAt ? "deleted" : "live"));
}
const everywhere = (state: "deleted" | "live", count = 3) => Array<string>(count).fill(state);

describe("a deletion and a change that had not heard of it", () => {
  it("[SYNC-550] stands after another device recorded measurements before hearing of it", async () => {
    const { cloud, devices } = await library();
    const [laptop, desktop] = devices as [Device, Device];
    const { id } = await add(laptop.side);
    await sync(laptop, desktop);

    await remove(laptop.side, id);
    const { deletedAt } = (await laptop.side.db.get(id))!;
    await automaticWrite(cloud, id);
    await sync(laptop, desktop);

    expect(await states(id, cloud, devices)).toEqual(everywhere("deleted"));
    // The 30 days in the Trash count from the member's deletion.
    for (const side of [cloud, desktop.side])
      expect((await side.db.get(id))!.deletedAt).toEqual(deletedAt);
    expect(await sentWhenSettled(devices)).toBe(0);
  });

  it("[SYNC-551] stands after a computer that had not heard syncs any automatic write", async () => {
    for (const [name, facts] of Object.entries(AUTOMATIC_WRITES)) {
      const { cloud, devices } = await library();
      const [laptop, desktop] = devices as [Device, Device];
      const { id } = await add(laptop.side);
      await sync(laptop, desktop);

      await remove(laptop.side, id);
      await sync(laptop);
      await automaticWrite(desktop.side, id, facts);
      await sync(desktop, laptop);

      expect(await states(id, cloud, devices), name).toEqual(everywhere("deleted"));
      expect(await sentWhenSettled(devices), name).toBe(0);
    }
  });

  it("[SYNC-552] leaves a restored photo when a device that heard of neither records measurements", async () => {
    const { cloud, devices } = await library();
    const [laptop, desktop] = devices as [Device, Device];
    const { id } = await add(laptop.side);
    await sync(laptop, desktop);

    await remove(laptop.side, id);
    await sync(laptop);
    await restore(laptop.side, id);
    await sync(laptop);
    await automaticWrite(desktop.side, id);
    await sync(desktop, laptop);

    expect(await states(id, cloud, devices)).toEqual(everywhere("live"));
    expect(await sentWhenSettled(devices)).toBe(0);
  });

  it("[SYNC-553] stands after the member labelled the photo on another device", async () => {
    const { cloud, devices } = await library(["new"]);
    const [laptop] = devices as [Device];
    const { id } = await add(laptop.side);
    await sync(laptop);

    await remove(laptop.side, id);
    await cloud.db.upsertLabels([
      {
        recordId: id,
        appId: "photos",
        key: "favourite",
        value: "",
        recordType: "image/jpeg",
        hlc: cloud.clock.now(),
      },
    ]);
    await sync(laptop);

    expect(await states(id, cloud, devices)).toEqual(everywhere("deleted", 2));
  });

  it("[SYNC-554] gives way to the photo added again after it", async () => {
    const { cloud, devices } = await library();
    const [laptop, desktop] = devices as [Device, Device];
    const { id } = await add(laptop.side);
    await sync(laptop, desktop);
    await remove(laptop.side, id);
    await sync(laptop, desktop);

    expect((await add(desktop.side)).id).toBe(id);
    await sync(desktop, laptop);

    expect(await states(id, cloud, devices)).toEqual(everywhere("live"));
  });

  it("[SYNC-555] gives way to a restore, or a photo added again, that syncs last", async () => {
    for (const comeBack of [restore, (side: Side) => add(side)]) {
      const { cloud, devices } = await library();
      const [laptop, desktop] = devices as [Device, Device];
      const { id } = await add(laptop.side);
      await sync(laptop, desktop);

      await remove(laptop.side, id);
      await sync(laptop);
      await comeBack(laptop.side, id);
      await automaticWrite(desktop.side, id);
      await sync(desktop);
      await sync(laptop, desktop);

      expect(await states(id, cloud, devices)).toEqual(everywhere("live"));
      expect(await sentWhenSettled(devices)).toBe(0);
    }
  });

  it("[SYNC-556] and a restore on another computer settle on the later action", async () => {
    for (const later of ["restore", "deletion"] as const) {
      const { cloud, devices } = await library();
      const [laptop, desktop] = devices as [Device, Device];
      const { id } = await add(laptop.side);
      await sync(laptop, desktop);
      await remove(laptop.side, id);
      await sync(laptop);

      if (later === "restore") await remove(desktop.side, id);
      await restore(laptop.side, id);
      await sync(laptop);
      if (later === "deletion") await remove(desktop.side, id);
      await sync(desktop, laptop);

      const expected = later === "restore" ? "live" : "deleted";
      expect(await states(id, cloud, devices), later).toEqual(everywhere(expected));
    }
  });

  it("[SYNC-557] stands when the newer row arrives before the deletion leaves the device", async () => {
    const { cloud, devices } = await library(["new"], { maxItems: 2 });
    const [laptop] = devices as [Device];
    const { id } = await add(laptop.side);
    await sync(laptop);

    for (let i = 0; i < 6; i += 1) await addAnother(laptop.side);
    await remove(laptop.side, id);
    await automaticWrite(cloud, id);
    // The first round takes the newer row in and leaves the deletion waiting.
    await laptop.round();
    expect((await cloud.db.get(id))!.deletedAt).toBeNull();
    await sync(laptop);

    expect(await states(id, cloud, devices)).toEqual(everywhere("deleted", 2));
    expect(await sentWhenSettled(devices)).toBe(0);
  });

  it("[SYNC-559] stands when the member adds the photo where the deletion is unknown", async () => {
    const { cloud, devices } = await library();
    const [laptop, desktop] = devices as [Device, Device];
    const { id } = await add(laptop.side);
    await sync(laptop, desktop);
    await remove(laptop.side, id);
    await sync(laptop);

    // The desktop still holds the record, so adding the file writes nothing.
    expect((await desktop.side.db.get(id))!.deletedAt).toBeNull();
    await sync(desktop, laptop);

    expect(await states(id, cloud, devices)).toEqual(everywhere("deleted"));
  });
});

describe("a revision number that does not tell the whole story", () => {
  it("keeps a deletion that had not heard of an older version's size report", async () => {
    const { cloud, devices } = await library();
    const [laptop, desktop] = devices as [Device, Device];
    const { id } = await add(laptop.side);
    await sync(laptop, desktop);

    await oldSizeReport(desktop.side, id);
    await remove(laptop.side, id);
    await automaticWrite(desktop.side, id);
    await sync(laptop, desktop);

    expect(await states(id, cloud, devices)).toEqual(everywhere("deleted"));
  });

  it("keeps a restore that had not heard of an older version's size report", async () => {
    const { cloud, devices } = await library();
    const [laptop, desktop] = devices as [Device, Device];
    const { id } = await add(laptop.side);
    await sync(laptop, desktop);

    await oldSizeReport(desktop.side, id);
    await remove(laptop.side, id);
    await sync(laptop);
    await restore(laptop.side, id);
    await sync(desktop, laptop);
    await sync(desktop);

    expect(await states(id, cloud, devices)).toEqual(everywhere("live"));
  });

  // STA-515: a deletion and its restore raise the number twice, and the later
  // deletion raises it once from the number before them.
  it.fails("keeps a deletion whose device missed an earlier deletion and its restore", async () => {
    const { cloud, devices } = await library();
    const [laptop, desktop] = devices as [Device, Device];
    const { id } = await add(laptop.side);
    await sync(laptop, desktop);

    await remove(laptop.side, id);
    await restore(laptop.side, id);
    await remove(desktop.side, id);
    await automaticWrite(laptop.side, id);
    await sync(laptop, desktop);

    expect(await states(id, cloud, devices)).toEqual(everywhere("deleted"));
  });

  // STA-515: both copies count one restore, and nothing stores when it happened.
  it.fails("keeps a restore made after a second deletion it had not heard of", async () => {
    const { cloud, devices } = await library();
    const [laptop, desktop] = devices as [Device, Device];
    const { id } = await add(laptop.side);
    await remove(laptop.side, id);
    await sync(laptop, desktop);

    await restore(laptop.side, id);
    await remove(laptop.side, id);
    await sync(laptop);
    await restore(desktop.side, id);
    await sync(desktop, laptop);

    expect(await states(id, cloud, devices)).toEqual(everywhere("live"));
  });
});

describe("the stand-ins of a deleted photo", () => {
  it("go and come back with the original", async () => {
    const { cloud, devices } = await library();
    const [laptop, desktop] = devices as [Device, Device];
    const original = await add(laptop.side);
    const standIn = (standInRole: "canonical" | "smaller", fidelity: number) =>
      add(laptop.side, {
        parentId: original.id,
        contentHash: String(fidelity).padStart(64, "0"),
        standInRole,
        fidelity,
      });
    const all = [original, await standIn("canonical", 2_560), await standIn("smaller", 320)];
    await sync(laptop, desktop);

    for (const { id } of [...all].reverse()) await remove(laptop.side, id);
    await automaticWrite(cloud, original.id);
    await sync(laptop, desktop);
    for (const { id } of all)
      expect(await states(id, cloud, devices)).toEqual(everywhere("deleted"));

    for (const { id } of all) await restore(desktop.side, id);
    await sync(desktop, laptop);
    for (const { id } of all) expect(await states(id, cloud, devices)).toEqual(everywhere("live"));
  });

  it("stay when the cloud refuses the deletion, whatever number the deletion carries", async () => {
    for (const offlineRestores of [0, 2]) {
      const { cloud, devices } = await library(["new", "new"], {
        keepLiveOnTombstone: async () => true,
      });
      const [laptop] = devices as [Device, Device];
      const { id } = await add(laptop.side);
      await sync(...devices);
      for (let i = 0; i < offlineRestores; i += 1) {
        await remove(laptop.side, id);
        await restore(laptop.side, id);
      }
      await remove(laptop.side, id);
      await automaticWrite(cloud, id);
      await sync(...devices);

      expect(await states(id, cloud, devices)).toEqual(everywhere("live"));
      expect(await sentWhenSettled(devices)).toBe(0);
    }
  });
});

describe("devices and a cloud of different versions", () => {
  it("keep a deletion where one side knows the rule, and settle", async () => {
    // An old device sends its deletion with the time of the deletion.
    const newCloud = await library(["old", "old"]);
    const { id } = await add(newCloud.devices[0]!.side);
    await sync(...newCloud.devices);
    await remove(newCloud.devices[0]!.side, id);
    await automaticWrite(newCloud.devices[1]!.side, id);
    await sync(newCloud.devices[1]!, newCloud.devices[0]!);
    expect(await states(id, newCloud.cloud, newCloud.devices)).toEqual(everywhere("deleted"));
    expect(await sentWhenSettled(newCloud.devices)).toBe(0);

    // Under an old cloud, the device that deleted the photo keeps the deletion.
    const oldCloud = await library(["new", "new"], { cloud: "old" });
    const photo = await add(oldCloud.devices[0]!.side);
    await sync(...oldCloud.devices);
    await remove(oldCloud.devices[0]!.side, photo.id);
    await automaticWrite(oldCloud.cloud, photo.id);
    await sync(...oldCloud.devices);
    expect(await states(photo.id, oldCloud.cloud, oldCloud.devices)).toEqual(everywhere("deleted"));
    expect(await sentWhenSettled(oldCloud.devices)).toBe(0);
  });

  it("settle on the last action, whichever version deletes and restores", async () => {
    const versions = ["new", "old"] as const;
    for (const first of versions)
      for (const second of versions) {
        const name = `${first} device deletes, ${second} device writes`;
        const { cloud, devices } = await library([first, second]);
        const [deleter, writer] = devices as [Device, Device];
        const { id } = await add(deleter.side);
        await sync(...devices);

        await remove(deleter.side, id);
        await automaticWrite(writer.side, id);
        await sync(writer, deleter);
        expect(await states(id, cloud, devices), name).toEqual(everywhere("deleted"));

        for (const { side } of devices) {
          await restore(side, id);
          await sync(...devices);
          expect(await states(id, cloud, devices), name).toEqual(everywhere("live"));
          await remove(side, id);
          await sync(...devices);
          expect(await states(id, cloud, devices), name).toEqual(everywhere("deleted"));
        }
        expect(await sentWhenSettled(devices), name).toBe(0);
      }
  });

  it("agree after any history, and then send nothing", async () => {
    const mixes: Array<[Version, Version[]]> = [
      ["new", ["new", "new", "new"]],
      ["new", ["old", "new", "old"]],
      ["old", ["new", "old", "new"]],
      ["old", ["new", "new", "new"]],
    ];
    const HOUR = 3_600_000;
    for (const [version, versions] of mixes) {
      // The stubs of older versions know no stand-in slots and no refusals.
      const allNew = version === "new" && !versions.includes("old");
      for (let history = 1; history <= (allNew ? 150 : 50); history += 1) {
        const name = `cloud ${version}, devices ${versions.join(" ")}, history ${history}`;
        let seed = history;
        const pick = (n: number) => {
          seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
          return (seed >> 8) % n;
        };
        const { cloud, devices } = await library(versions, {
          cloud: version,
          maxItems: 1 + pick(3),
          skews: versions.map(() => (pick(3) - 1) * HOUR),
          ...(allNew && history % 2 === 0
            ? { keepLiveOnTombstone: async (held) => held.standInRole === "canonical" }
            : {}),
        });
        const sides = [cloud, ...devices.map((d) => d.side)];
        const original = await add(devices[0]!.side);
        await sync(...devices);

        const ids = [original.id];
        for (let step = 0; step < 16; step += 1) {
          const who = pick(4);
          const side = sides[who]!;
          const id = ids[pick(ids.length)]!;
          const held = await side.db.get(id);
          const action = pick(8);
          if (action === 0) await remove(side, id);
          else if (action === 1 && held?.deletedAt) {
            if (!(await slotOccupant(side.db, { ...held, deletedAt: null })))
              await restore(side, id);
          } else if (action === 2) await automaticWrite(side, id);
          else if (action === 3) await oldSizeReport(side, id, held?.fidelity ?? 4_000);
          else if (action === 4 && id === original.id && held?.deletedAt) await add(side);
          else if (action === 5 && allNew) {
            const standInRole = pick(2) === 0 ? "canonical" : "smaller";
            const fidelity = standInRole === "canonical" ? 2_560 : 320;
            const contentHash = `${history}${step}`.padStart(64, "f");
            const standIn = { parentId: original.id, standInRole, fidelity, contentHash } as const;
            const candidate = createDataRecord({ ...standIn, ...BLOBLESS }, side.clock);
            if (!(await slotOccupant(side.db, candidate))) ids.push((await add(side, standIn)).id);
          } else if (who > 0) await devices[who - 1]!.round();
        }
        for (let i = 0; i < 5; i += 1) await sync(...devices);

        expect(await sentWhenSettled(devices), name).toBe(0);
        for (const id of ids)
          expect(new Set(await states(id, cloud, devices)).size, `${name}, ${id}`).toBe(1);
        const { records } = await cloud.db.query({
          filters: [{ field: "deletedAt", operator: "isNull" }],
        });
        const slots = records.map(standInSlot).filter((slot) => slot !== null);
        expect(new Set(slots).size, name).toBe(slots.length);
      }
    }
  });
});

describe("a write that another write overtakes during an exchange", () => {
  /** Run `meanwhile` once, right before the next write of `id` lands. */
  function overtake(side: Side, id: StarkeepId, meanwhile: () => Promise<void>) {
    const putSnapshot = side.db.putSnapshot.bind(side.db);
    let pending = true;
    side.db.putSnapshot = async (...args) => {
      if (pending && args[0].id === id) {
        pending = false;
        await meanwhile();
      }
      return putSnapshot(...args);
    };
  }

  it("keeps an earlier deletion that lands between the read and the write", async () => {
    for (const where of ["cloud", "device"] as const) {
      const { cloud, devices } = await library();
      const [laptop, desktop] = devices as [Device, Device];
      const { id } = await add(laptop.side);
      await sync(laptop, desktop);

      const [receiver, writer] = where === "cloud" ? [cloud, desktop.side] : [laptop.side, cloud];
      const deletedAt = receiver.clock.now();
      await automaticWrite(writer, id);
      overtake(receiver, id, () => receiver.db.delete(id, deletedAt));
      await sync(desktop, laptop);

      expect(await states(id, cloud, devices), where).toEqual(everywhere("deleted"));
      expect(await sentWhenSettled(devices), where).toBe(0);
    }
  });

  it("keeps a deletion that arrives first while the cloud holds no row yet", async () => {
    // Both computers added the same file before either one synced.
    const { cloud, devices } = await library();
    const [laptop, desktop] = devices as [Device, Device];
    const { id } = await add(desktop.side);
    await add(laptop.side);
    await remove(laptop.side, id);
    await automaticWrite(desktop.side, id);

    overtake(cloud, id, async () => void (await laptop.round()));
    await sync(desktop, laptop);

    expect(await states(id, cloud, devices)).toEqual(everywhere("deleted"));
    expect(await sentWhenSettled(devices)).toBe(0);
  });

  it("stores a device's rows in the order of their change times", async () => {
    // Peers and open pages ask for "everything after this time", so a row that
    // lands below a later one of the same device is never heard of.
    const { cloud, devices } = await library(["new"], { maxItems: 2 });
    const [laptop] = devices as [Device];
    const original = await add(laptop.side);
    const { id } = await add(laptop.side, {
      parentId: original.id,
      contentHash: "cd".repeat(32),
      standInRole: "smaller",
      fidelity: 320,
    });
    await sync(laptop);

    // A restore that waits behind a queue meets newer measurements, and the
    // merged row takes a new time on the laptop.
    for (let i = 0; i < 4; i += 1) await addAnother(laptop.side);
    await remove(laptop.side, id);
    await restore(laptop.side, id);
    await automaticWrite(cloud, id);

    const stored: string[] = [];
    for (const name of ["put", "putSnapshot"] as const) {
      const write = laptop.side.db[name].bind(laptop.side.db) as (...a: unknown[]) => unknown;
      (laptop.side.db as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
        const { updatedAt } = args[0] as DataRecord;
        if (updatedAt.nodeId === "laptop") stored.push(serializeHLC(updatedAt));
        return write(...args);
      };
    }
    // The app adds a photo while the merge looks at the stand-in's slot.
    const query = laptop.side.db.query.bind(laptop.side.db);
    let added = false;
    laptop.side.db.query = async (q) => {
      const result = await query(q);
      if (!added) {
        added = true;
        await addAnother(laptop.side);
      }
      return result;
    };
    await laptop.round();

    expect(added).toBe(true);
    expect((await laptop.side.db.get(id))!.updatedAt.nodeId).toBe("laptop");
    expect(stored.length).toBeGreaterThan(1);
    expect(stored).toEqual([...stored].sort());
  });

  it("gives up after five refused writes and takes the record in a later round", async () => {
    for (const where of ["cloud", "device"] as const) {
      const { cloud, devices } = await library(["new"]);
      const [laptop] = devices as [Device];
      const { id } = await add(where === "cloud" ? laptop.side : cloud);
      const side = where === "cloud" ? cloud : laptop.side;
      const putSnapshot = side.db.putSnapshot.bind(side.db);
      let writes = 0;
      side.db.putSnapshot = async () => {
        writes += 1;
        return false;
      };
      // Another writer keeps the row changing, so there is always one to read.
      const get = side.db.get.bind(side.db);
      const row = (await (where === "cloud" ? laptop.side : cloud).db.get(id))! as DataRecord;
      let reads = 0;
      side.db.get = async () => ({
        ...row,
        updatedAt: { wallTime: (reads += 1), counter: 0, nodeId: "busy" },
      });

      await laptop.round().catch((err: Error) => {
        expect(where).toBe("cloud");
        expect(err.message).toMatch(/kept changing/);
      });
      expect(writes, where).toBe(5);

      side.db.putSnapshot = putSnapshot;
      side.db.get = get;
      await sync(laptop);
      expect(await states(id, cloud, devices), where).toEqual(everywhere("live", 2));
    }
  });
});

describe("the cost of an exchange", () => {
  it("reads and writes each record once on the side that receives it", async () => {
    const { cloud, devices } = await library(["new", "new"]);
    const [laptop, desktop] = devices as [Device, Device];
    const ids: StarkeepId[] = [];
    for (let i = 0; i < 1_000; i += 1) ids.push((await addAnother(laptop.side)).id);
    const counts = [cloud, desktop.side].map((side) => {
      const count = { get: 0, putSnapshot: 0 };
      for (const name of ["get", "putSnapshot"] as const) {
        const call = side.db[name].bind(side.db) as (...args: unknown[]) => unknown;
        (side.db as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
          count[name] += 1;
          return call(...args);
        };
      }
      return count;
    });
    // First as records the receiver lacks, then as changes to records it holds.
    for (const total of [1_000, 2_000]) {
      await laptop.round();
      await desktop.round();
      for (const count of counts) expect(count).toEqual({ get: total, putSnapshot: total });
      for (const id of ids) await automaticWrite(laptop.side, id);
    }
  });
});
