import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDataRecord,
  serializeHLC,
  standInSlot,
  type DataRecord,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import type { RecordFacts } from "@starkeep/storage-adapter";
import { reapDeleted } from "../src/reaper.js";
import { slotOccupant } from "../src/stand-in-slots.js";
import {
  add,
  addAnother,
  automaticWrite,
  BLOBLESS,
  library,
  oldSizeReport,
  remove,
  restore,
  sentWhenSettled,
  states,
  sync,
  type Device,
  type Version,
} from "./sync-test-harness/deletion-library.js";
import { beforeBatch } from "./sync-test-harness/failure-injection.js";
import type { Side } from "./sync-test-harness/types.js";

/**
 * A deletion stands against every change that had not heard of it. Only a
 * restore, or adding the photo again after the deletion, brings the photo back.
 */

beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

const AUTOMATIC_WRITES: Record<string, RecordFacts> = {
  measurements: {},
  "the photo's size": { fidelity: 4_000 },
  "the threshold stamp": { canonicalThreshold: 2_560 },
  "the self-canonical mark": { selfCanonical: true },
};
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
    // The Trash shows when the member deleted the photo.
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

describe("actions on two computers that had not heard of each other", () => {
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

  it("[SYNC-613] keeps a deletion whose device missed an earlier deletion and its restore", async () => {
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

  it("keeps a restore made after a second deletion it had not heard of", async () => {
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

  it("[SYNC-611] keeps a restore, and the file, that syncs after the window of an unheard deletion", async () => {
    const bytes = new TextEncoder().encode("a photo");
    const contentHash = createHash("sha256").update(bytes).digest("hex");
    const objectStorageKey = `common-data/image/${contentHash}`;
    // The second time, the deletion also stands against measurements, so the
    // cloud gives its row a change time after the restore.
    for (const measured of [false, true]) {
      const { cloud, devices } = await library(["new", "new"], { files: true });
      const [laptop, desktop] = devices as [Device, Device];
      for (const { side } of devices) await side.storage.put(objectStorageKey, bytes);
      const sizeBytes = bytes.byteLength;
      const { id } = await add(laptop.side, { contentHash, objectStorageKey, sizeBytes });
      await sync(laptop, desktop);
      expect(await cloud.storage.has(objectStorageKey)).toBe(true);
      await remove(laptop.side, id);
      await sync(laptop, desktop);

      await restore(laptop.side, id);
      await sync(laptop);
      await remove(laptop.side, id);
      if (measured) await automaticWrite(cloud, id);
      await restore(desktop.side, id);
      await sync(laptop);
      const { reaped } = await reapDeleted(
        { databaseAdapter: cloud.db, objectStorage: cloud.storage },
        { retentionDays: 30, nowMs: cloud.clock.now().wallTime + 31 * 24 * 3_600_000 },
      );
      expect(reaped).toHaveLength(1);
      await sync(desktop, laptop);

      expect(await states(id, cloud, devices)).toEqual(everywhere("live"));
      for (const { storage } of [desktop.side, cloud])
        expect(await storage.has(objectStorageKey), `measured ${measured}`).toBe(true);
    }
  });

  it("[SYNC-612] keeps a photo added again before two unheard deletions sync", async () => {
    const { cloud, devices } = await library();
    const [laptop, desktop] = devices as [Device, Device];
    const { id } = await add(laptop.side);
    await sync(laptop, desktop);

    await remove(desktop.side, id);
    await remove(laptop.side, id);
    await add(laptop.side);
    await automaticWrite(cloud, id);
    await sync(laptop, desktop);

    expect(await states(id, cloud, devices)).toEqual(everywhere("live"));
  });

  it("[SYNC-614] keeps a restore of an older version when a device that holds the deletion updates later", async () => {
    const { cloud, devices } = await library();
    const [laptop, desktop] = devices as [Device, Device];
    const { id } = await add(laptop.side);
    await remove(laptop.side, id);
    await sync(laptop, desktop);
    await restore(laptop.side, id);
    await sync(laptop);
    // Every side stored these rows before the update, without the field.
    for (const { db } of [cloud, laptop.side, desktop.side]) {
      const { liveSince: _, ...row } = (await db.get(id))!;
      await db.put(row);
    }
    await sync(desktop, laptop);

    expect(await states(id, cloud, devices)).toEqual(everywhere("live"));
    expect(await sentWhenSettled(devices)).toBe(0);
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

  it("stay when the cloud refuses the deletion, also after restores it had not heard of", async () => {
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
  // A write of an older version does not say when the photo was restored, so it
  // counts as a restore, as it did in that version. No restored photo is lost.
  it("settle on the last action, except after a write of an older version", async () => {
    const versions = ["new", "old"] as const;
    for (const version of versions)
      for (const first of versions)
        for (const second of versions) {
          const name = `${version} cloud, ${first} device deletes, ${second} device writes`;
          const { cloud, devices } = await library([first, second], { cloud: version });
          const [deleter, writer] = devices as [Device, Device];
          const { id } = await add(deleter.side);
          await sync(...devices);

          await remove(deleter.side, id);
          await automaticWrite(writer.side, id);
          await sync(writer, deleter);
          const told = version === "new" && second === "new";
          expect(await states(id, cloud, devices), name).toEqual(
            everywhere(told ? "deleted" : "live"),
          );

          for (const { side } of devices) {
            await remove(side, id);
            await sync(...devices);
            expect(await states(id, cloud, devices), name).toEqual(everywhere("deleted"));
            await restore(side, id);
            await sync(...devices);
            expect(await states(id, cloud, devices), name).toEqual(everywhere("live"));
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
  /**
   * Run `meanwhile` once, right before the next write of `id` lands. A device
   * writes with `putSnapshot`, and the cloud with `batch`.
   */
  function overtake(side: Side, id: StarkeepId, meanwhile: () => Promise<void>) {
    let pending = true;
    const before = async (records: readonly DataRecord[]) => {
      if (!pending || !records.some((r) => r.id === id)) return;
      pending = false;
      await meanwhile();
    };
    const putSnapshot = side.db.putSnapshot.bind(side.db);
    side.db.putSnapshot = async (...args) => {
      await before([args[0]]);
      return putSnapshot(...args);
    };
    beforeBatch(side.db, ({ records }) => before(records));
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
      const { putSnapshot, batch } = side.db;
      let writes = 0;
      side.db.putSnapshot = async () => {
        writes += 1;
        return false;
      };
      side.db.batch = async () => {
        writes += 1;
        return { stored: false, labels: [] };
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
      side.db.batch = batch;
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
      beforeBatch(side.db, ({ records }) => void (count.putSnapshot += records.length));
      // The cloud reads the records of a page together.
      const query = side.db.query.bind(side.db);
      side.db.query = async (request) => {
        for (const { field, value } of request.filters ?? []) {
          if (field === "id" && Array.isArray(value)) count.get += value.length;
        }
        return query(request);
      };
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
