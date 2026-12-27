/**
 * Two channels' sync state in one database (STA-95): the browser node runs
 * Drive's engine and the app's own engine against one replica.
 */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { RawDatabase } from "@starkeep/storage-adapter";
import { createChannelSyncStateStore, createSqliteSyncStateStore } from "../src/index.js";

const hlc = (wallTime: number) => ({ wallTime, counter: 0, nodeId: "N" });

describe("a channel's sync state", () => {
  it("keeps its own watermarks and floors apart from Drive's, and survives a reopen", async () => {
    const db = new DatabaseSync(":memory:") as unknown as RawDatabase;
    const drive = createSqliteSyncStateStore({ db });
    const app = createChannelSyncStateStore(db, drive, "dice");
    await drive.setWatermarks({ A: hlc(1) });
    await app.setWatermarks({ A: hlc(2) });
    await app.setPeerWatermarks({ B: hlc(3) });
    await app.setRepairFloors({ C: hlc(4) });
    await app.setByteWatermarks({ D: hlc(5) });
    expect(await drive.getWatermarks()).toEqual({ A: hlc(1) });
    expect(await drive.getPeerWatermarks()).toEqual({});
    expect(await drive.getByteWatermarks()).toBeNull();
    const again = createChannelSyncStateStore(db, drive, "dice");
    expect(await again.getWatermarks()).toEqual({ A: hlc(2) });
    expect(await again.getPeerWatermarks()).toEqual({ B: hlc(3) });
    expect(await again.getRepairFloors()).toEqual({ C: hlc(4) });
    expect(await again.getByteWatermarks()).toEqual({ D: hlc(5) });
    expect(await createChannelSyncStateStore(db, drive, "chess").getWatermarks()).toEqual({});
  });

  it("keeps a check's record of its own, and replaces only the one that was read", async () => {
    const db = new DatabaseSync(":memory:") as unknown as RawDatabase;
    const drive = createSqliteSyncStateStore({ db });
    const app = createChannelSyncStateStore(db, drive, "dice");
    for (const store of [drive, app]) {
      expect(await store.getCheckRecord!()).toBeNull();
      expect(await store.replaceCheckRecord!("other", "none")).toBe(false);
      expect(await store.replaceCheckRecord!(null, "one")).toBe(true);
      expect(await store.replaceCheckRecord!(null, "two")).toBe(false);
      expect(await store.replaceCheckRecord!("two", "three")).toBe(false);
      expect(await store.getCheckRecord!()).toBe("one");
    }
    expect(await app.replaceCheckRecord!("one", "two")).toBe(true);
    expect(await app.getCheckRecord!()).toBe("two");
    expect(await drive.getCheckRecord!()).toBe("one");
  });

  it("shares the node's one clock with Drive's channel", async () => {
    const db = new DatabaseSync(":memory:") as unknown as RawDatabase;
    const drive = createSqliteSyncStateStore({ db });
    const app = createChannelSyncStateStore(db, drive, "dice");
    await app.setHlcClockState({ wallTime: 9, counter: 1 });
    expect(await drive.getHlcClockState()).toEqual({ wallTime: 9, counter: 1 });
  });
});
