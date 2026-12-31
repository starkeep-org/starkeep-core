/**
 * The size of one request of a device. An app's long rows leave a device in as
 * many requests as they need, because the cloud's function takes at most 6 MB.
 *
 * PGlite stands in for Aurora DSQL, and a refusal with the status 413 for the
 * function. `e2e-aws/src/answer-size-steps.ts` sends the rows to a real cloud.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import type { HLCTimestamp } from "@starkeep/protocol-primitives";
import { MAX_REQUEST_BYTES } from "../../../sync-engine/src/answer-size.js";
import { SyncRefusedError } from "../../../sync-engine/src/index.js";
import {
  createWorld,
  replyBytes,
  type Device,
  type DeviceOptions,
  type World,
} from "../answer-size-world.js";

const pg = new PGlite();
afterAll(() => pg.close());

let w: World;
beforeEach(async () => {
  w = await createWorld(pg);
});
afterEach(() => vi.restoreAllMocks());

/** Whether two devices show the same rows. No diff of megabytes when a text differs. */
const expectSameRows = (one: Device, other: Device) => {
  for (const table of ["albums", "photos"] as const) {
    expect(other.rows(table).length).toBe(one.rows(table).length);
    expect(JSON.stringify(other.rows(table)) === JSON.stringify(one.rows(table))).toBe(true);
  }
};

/** Whether each request that carries more than one time keeps the limit. */
const expectWithinLimit = () => {
  for (const { rows, refused } of w.seen.requests) {
    expect(refused).toBe(false);
    if (new Set(rows.map((r) => JSON.stringify(r.timestamp))).size < 2) continue;
    expect(replyBytes(rows)).toBeLessThanOrEqual(MAX_REQUEST_BYTES);
  }
};

const LONG = "x".repeat(8_000);
const addMany = async (device: Device, count: number, text: string, prefix = "row") => {
  for (let i = 0; i < count; i += 1) await device.add(`${prefix}-${i}`, text);
};

describe("an app's long entries", () => {
  /** 1,000 entries of an import, each with a text of `letters(i)` letters, reach another computer. */
  const leave = async (letters: (i: number) => number): Promise<void> => {
    const laptop = await w.createDevice("laptop");
    for (let i = 0; i < 1_000; i += 1) await laptop.add(`row-${i}`, "x".repeat(letters(i)));

    expect(await laptop.engine.sync()).toMatchObject({ complete: true, stalled: false });

    const desktop = await w.createDevice("desktop");
    await desktop.engine.sync();
    expect(desktop.rows("albums")).toHaveLength(1_000);
    expectSameRows(laptop, desktop);
    expectWithinLimit();
  };

  it("[SYNC-1060] all leave a computer with 8,000 letters each", async () => {
    await leave(() => 8_000);
  }, 120_000);

  it("[SYNC-1060] all leave a computer with 60,000 letters each", async () => {
    await leave(() => 60_000);
  }, 120_000);

  it("[SYNC-1060] all leave a computer as short texts and very long ones", async () => {
    await leave((i) => (i % 100 === 0 ? 900_000 : 40));
  }, 120_000);

  /** 1,000 entries reach another computer, although the first two requests with entries fail. */
  const leaveAlthough = async (options: DeviceOptions): Promise<void> => {
    const laptop = await w.createDevice("laptop", options);
    await addMany(laptop, 1_000, LONG);
    for (let i = 0; i < 2; i += 1) {
      await expect(laptop.engine.sync()).rejects.toThrow("the connection broke");
      const stored = (await w.cloudRows("albums")).length;
      expect(stored).toBeGreaterThan(0);
      expect(stored).toBeLessThan(1_000);
    }

    expect(await laptop.engine.sync()).toMatchObject({ complete: true });

    const desktop = await w.createDevice("desktop");
    await desktop.engine.sync();
    expect(desktop.rows("albums")).toHaveLength(1_000);
    expectSameRows(laptop, desktop);
    expectWithinLimit();
  };

  it("[SYNC-1061] all leave a computer although two answers get lost", async () => {
    let sent = 0;
    await leaveAlthough({
      answer(_answer, { appSyncableRows }) {
        if (appSyncableRows && ++sent <= 2) throw new Error("the connection broke");
      },
    });
  }, 120_000);

  it("[SYNC-1061] all leave a computer although the cloud stops halfway twice", async () => {
    let sent = 0;
    await leaveAlthough({
      request: (request) =>
        request.appSyncableRows && ++sent <= 2
          ? { ...request, appSyncableRows: request.appSyncableRows.slice(0, 100) }
          : request,
      answer(_answer, { appSyncableRows }) {
        if (appSyncableRows && sent <= 2) throw new Error("the connection broke");
      },
    });
  }, 120_000);

  it("count as rows to upload in a check, not as missing, while they leave", async () => {
    const laptop = await w.createDevice("laptop");
    await addMany(laptop, 1_000, LONG);
    await laptop.engine.sync({ maxRounds: 2 });
    const stored = (await w.cloudRows("albums")).length;
    expect(stored).toBeGreaterThan(0);

    expect(await laptop.engine.verify()).toMatchObject({
      settled: false,
      pendingUpload: 1_000 - stored,
      missingAtPeer: 0,
      missingLocally: 0,
    });
  }, 120_000);

  it("leave again after the cloud lost them, also those of another computer", async () => {
    await w.fill(w.clockOf("phone"), 1_000, () => LONG);
    const laptop = await w.createDevice("laptop");
    await addMany(laptop, 1_000, LONG);
    await laptop.engine.sync();
    const [mine, theirs] = [laptop.rows("albums"), laptop.rows("photos")];
    await w.lose(
      "albums",
      mine.slice(100, 900).map((r) => r.id),
    );
    await w.lose(
      "photos",
      theirs.slice(100, 900).map((r) => r.id),
    );
    w.seen.requests.length = 0;

    expect(await laptop.engine.verify()).toMatchObject({ missingAtPeer: 1_600 });
    expect(await laptop.engine.sync()).toMatchObject({ complete: true });

    expect(JSON.stringify(await w.cloudRows("albums")) === JSON.stringify(mine)).toBe(true);
    expect(JSON.stringify(await w.cloudRows("photos")) === JSON.stringify(theirs)).toBe(true);
    expectWithinLimit();
  }, 120_000);
});

// An app cannot save such an entry, and a device can hold one from an earlier version.
describe("an entry that is too large for every request", () => {
  /** 20 entries, one of 7 million letters, and 20 more, on a computer that then syncs. */
  const waiting = async () => {
    const laptop = await w.createDevice("laptop");
    await addMany(laptop, 20, "older", "older");
    await laptop.add("large", "x".repeat(7_000_000));
    await addMany(laptop, 20, "newer", "newer");
    await w.store(w.clockOf("phone").now(), [{ table: "photos", id: "other", title: "phone" }]);

    await expect(laptop.engine.sync()).rejects.toThrow(/413/);

    const desktop = await w.createDevice("desktop");
    await desktop.engine.sync();
    expect(desktop.rows("albums").map((r) => r.title)).toEqual(Array(20).fill("older"));
    expect(laptop.rows("albums").find((r) => r.id === "large")!.title).toHaveLength(7_000_000);
    expect(laptop.rows("photos").map((r) => r.id)).toEqual(["other"]);
    return { laptop, desktop };
  };

  it("[SYNC-1064] lets the older entries leave, and the newer ones once it is short", async () => {
    const { laptop, desktop } = await waiting();

    await laptop.change("large", "short");
    expect(await laptop.engine.sync()).toMatchObject({ complete: true });

    await desktop.engine.sync();
    expect(desktop.rows("albums")).toHaveLength(41);
    expectSameRows(laptop, desktop);
  });
});

describe("an entry that a request can carry and the cloud's database refuses", () => {
  // Aurora DSQL stores at most 1 MiB in one text. The second size is above the
  // limit of a request, so this entry travels alone.
  it.each([1_500_000, 3_500_000])(
    "holds back the newer entries alone, until it is short (%d letters)",
    async (letters) => {
      await pg.exec("ALTER TABLE app_data.app__albums ADD CHECK (octet_length(title) <= 1048576)");
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const laptop = await w.createDevice("laptop");
      await addMany(laptop, 20, "older", "older");
      await laptop.add("large", "x".repeat(letters));
      await addMany(laptop, 20, "newer", "newer");
      await w.store(w.clockOf("phone").now(), [{ table: "photos", id: "other", title: "phone" }]);

      for (let i = 0; i < 4; i += 1) {
        expect(await laptop.engine.sync()).toMatchObject({ complete: false, stalled: true });
        expect((await w.cloudRows("albums")).map((r) => r.title)).toEqual(Array(20).fill("older"));
      }
      expect(laptop.rows("photos").map((r) => r.id)).toEqual(["other"]);

      await laptop.change("large", "short");
      expect(await laptop.engine.sync()).toMatchObject({ complete: true });
      expect(await w.cloudRows("albums")).toEqual(laptop.rows("albums"));
    },
  );
});

describe("an entry that an app saves", () => {
  it("[SYNC-1163] leaves in one request at its largest, and holds back no other entry", async () => {
    // Aurora DSQL stores at most 1 MiB in one text and 2 MiB in one row.
    const limits = "octet_length(title) <= 1048576 AND octet_length(note) <= 1048576";
    await pg.exec(`ALTER TABLE app_data.app__albums ADD CHECK (${limits})`);
    const laptop = await w.createDevice("laptop");
    const largest = {
      letters: { title: "x".repeat(1_000_000), note: "x".repeat(999_000) },
      "letters of two bytes": { title: "é".repeat(500_000), note: "é".repeat(499_000) },
      "quotation marks": { title: '"'.repeat(599_000) },
    };
    for (const [id, texts] of Object.entries(largest)) {
      const larger = { ...texts, title: texts.title + texts.title.slice(0, 2_000) };
      await expect(laptop.save(id, larger)).rejects.toMatchObject({ code: "entry-too-large" });
      await laptop.save(id, texts);
    }
    await laptop.save("newer", { title: "short" });

    expect(await laptop.engine.sync()).toMatchObject({ complete: true, stalled: false });

    const cloud = await w.cloudRows("albums");
    expect(cloud).toHaveLength(4);
    expect(JSON.stringify(cloud) === JSON.stringify(laptop.rows("albums"))).toBe(true);
    for (const { rows } of w.seen.requests) {
      expect(replyBytes(rows)).toBeLessThanOrEqual(MAX_REQUEST_BYTES);
    }
  });
});

describe("a repair beside an entry that is too large for every request", () => {
  /**
   * A computer with a repair of `lost`, one of the 20 entries that it sent before,
   * and then a large entry. `sync` runs one sync a minute after the last one, and
   * returns the entries of each request.
   */
  const repairing = async (options: DeviceOptions & { end: boolean }) => {
    let minutes = 0;
    const laptop = await w.createDevice("laptop", {
      ...options,
      monotonicNow: () => minutes * 61_000,
    });
    const times: HLCTimestamp[] = [];
    for (let i = 0; i < 20; i += 1) {
      times.push(laptop.now());
      await laptop.add(i === 5 ? "lost" : `row-${i}`, "older", "albums", times[i]);
    }
    for (const [i, { id, title }] of laptop.rows("albums").entries())
      if (id !== "lost") await w.store(times[i]!, [{ table: "albums", id, title: title! }]);
    await laptop.syncState.setRepairFloors({
      laptop: { ...times[4]!, ...(options.end ? { end: times[6]! } : {}) },
    });
    await laptop.add("large", "x".repeat(7_000_000));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const sync = async (): Promise<number[]> => {
      minutes += 1;
      w.seen.requests.length = 0;
      await expect(laptop.engine.sync()).rejects.toThrow(/413/);
      return w.seen.requests.map(({ rows }) => rows.length);
    };
    const armed = async () => Object.keys(await laptop.syncState.getRepairFloors()).length > 0;
    return { laptop, sync, armed };
  };

  // A version before the stored end left such a repair.
  it("ends after three tries when it has no end, and brings the lost entry", async () => {
    const { sync, armed } = await repairing({ end: false });

    await sync();
    expect((await w.cloudRows("albums")).map((r) => r.id)).toContain("lost");
    // The large entry goes once with the repair and once without it.
    expect(await sync()).toEqual([0, 1, 1]);
    await sync();
    expect(await armed()).toBe(true);
    await sync();
    expect(await armed()).toBe(false);
    expect(await sync()).toEqual([0, 1]);
  });

  it("ends after six tries when the cloud never takes it", async () => {
    const { sync, armed } = await repairing({
      end: true,
      request(request) {
        if (request.appSyncableRows?.some((row) => row.row!["id"] === "lost"))
          throw new SyncRefusedError("the cloud refused the request");
        return request;
      },
    });

    for (let i = 0; i < 5; i += 1) await sync();
    expect(await armed()).toBe(true);
    await sync();
    expect(await armed()).toBe(false);
    expect(await sync()).toEqual([0, 1]);
  });
});

describe("a request", () => {
  it.each([
    ["quotation marks", '"'.repeat(4_000)],
    ["letters of two bytes", "é".repeat(4_000)],
    ["emoji", "🏔".repeat(2_000)],
  ])("keeps the limit with %s", async (_name, text) => {
    const laptop = await w.createDevice("laptop");
    await addMany(laptop, 1_000, text);

    await laptop.engine.sync();

    expect((await w.cloudRows("albums")).every((row) => row.title === text)).toBe(true);
    expect(await w.cloudRows("albums")).toHaveLength(1_000);
    expect(w.seen.requests.filter(({ rows }) => rows.length > 0).length).toBeGreaterThan(1);
    expectWithinLimit();
  });

  it("carries an entry above the limit alone, and the ones behind it follow", async () => {
    const laptop = await w.createDevice("laptop");
    await laptop.add("older", "short");
    await laptop.add("large", "x".repeat(MAX_REQUEST_BYTES + 1));
    await laptop.add("newer", "short");

    expect(await laptop.engine.sync()).toMatchObject({ complete: true });

    const sent = w.seen.requests.map(({ rows }) => rows.map((r) => r.row!["id"]));
    expect(sent.filter((ids) => ids.length > 0)).toEqual([["older"], ["large"], ["newer"]]);
  });

  it("is no more frequent for short entries than their number asks for", async () => {
    const laptop = await w.createDevice("laptop");
    const requests = async () => {
      w.seen.requests.length = 0;
      await laptop.engine.sync();
      return w.seen.requests.length;
    };
    await addMany(laptop, 2_500, "x".repeat(300));

    expect(await requests()).toBe(4);
    expect(await requests()).toBe(1);
    await laptop.add("one", "more");
    expect(await requests()).toBe(2);
  }, 120_000);
});
