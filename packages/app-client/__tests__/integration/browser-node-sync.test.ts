/**
 * Two browser nodes of one member, offline, then synced through the testkit's
 * fake cloud (STA-95). The nodes run over Node's SQLite driver here; the
 * browser tests run the worker over the WebAssembly build.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createDataRecord,
  createHLCClock,
  deserializeHLC,
  LOCAL_TABLES,
  serializeHLC,
} from "@starkeep/protocol-primitives";
import { appSyncableTableName } from "@starkeep/storage-sqlite";
import { nodeSqliteDriver } from "@starkeep/storage-sqlite/node";
import { startFakeCloud, type FakeCloud } from "../../../testkit/src/index.js";
import { answerFromReplica } from "../../src/browser/handler.js";
import { withTablesOf } from "../../src/browser/manifest.js";
import {
  changesSent,
  createBrowserNode,
  syncBothChannels,
  type BrowserNode,
} from "../../src/browser/node.js";

const declaration = {
  tables: [
    {
      name: "scores",
      columns: [
        { name: "id", type: "text", primaryKey: true, notNull: true },
        { name: "player", type: "text" },
        { name: "points", type: "integer" },
      ],
    },
  ],
};

const manifest = {
  id: "dice",
  name: "Dice",
  version: "0.1.0",
  tier: "community",
  infraRequirements: { appSpecificSyncable: declaration, fileAccess: [] },
};

let cloud: FakeCloud;
const nodes: BrowserNode[] = [];

beforeEach(async () => {
  cloud = await startFakeCloud();
  cloud.installApp(manifest);
});

afterEach(async () => {
  for (const n of nodes.splice(0)) await n.close();
  await cloud.close();
});

async function browser(
  path = ":memory:",
  fetch: typeof globalThis.fetch = globalThis.fetch,
  tables: unknown = declaration,
): Promise<BrowserNode> {
  const signed: string[] = [];
  const n = await createBrowserNode({
    driver: nodeSqliteDriver,
    path,
    appId: "dice",
    declaration: tables as never,
    userId: "user-1",
    cloudOrigin: cloud.url,
    fetch,
    sign: async (channel) => {
      signed.push(channel);
      return channel === "dice" ? {} : { "X-Starkeep-Sync-Channel": channel };
    },
  });
  nodes.push(n);
  return n;
}

const patch = (n: BrowserNode, id: string, fields: Record<string, unknown>) =>
  answerFromReplica(n.view, {
    method: "PATCH",
    path: "app-data/db/scores",
    search: "",
    body: JSON.stringify({ where: { id }, patch: fields }),
  });

const write = (n: BrowserNode, row: Record<string, unknown>) =>
  answerFromReplica(n.view, {
    method: "POST",
    path: "app-data/db/scores",
    search: "",
    body: JSON.stringify({ row }),
  });

async function rows(n: BrowserNode, select = "id,points", table = "scores") {
  const answer = await answerFromReplica(n.view, {
    method: "GET",
    path: `app-data/db/${table}`,
    search: `select=${select}&order=id.asc`,
    body: "",
  });
  return (answer?.body as { rows: unknown[] }).rows;
}

async function round(n: BrowserNode) {
  await n.appEngine!.sync();
  await n.driveEngine!.sync();
}

describe("two browser nodes of one member", () => {
  it("write offline, sync, and converge on one merged result", async () => {
    const a = await browser();
    const b = await browser();
    await write(a, { id: "a1", points: 1 });
    await write(b, { id: "b1", points: 2 });
    // Both edit one row; the later write wins on both.
    await write(a, { id: "shared", points: 10 });
    await new Promise((r) => setTimeout(r, 5));
    await write(b, { id: "shared", points: 20 });
    await round(a);
    await round(b);
    await round(a);
    const want = [
      { id: "a1", points: 1 },
      { id: "b1", points: 2 },
      { id: "shared", points: 20 },
    ];
    expect(await rows(a)).toEqual(want);
    expect(await rows(b)).toEqual(want);
  });

  it("keep the changes that each made to another field of one row (SYNC-576)", async () => {
    const [offline, computer] = [await browser(), await browser()];
    await write(offline, { id: "s1", player: "Ada", points: 1 });
    await round(offline);
    await round(computer);
    await patch(offline, "s1", { player: "Grace" });
    await new Promise((r) => setTimeout(r, 5));
    await patch(computer, "s1", { points: 7 });
    await round(computer);
    await round(offline);
    await round(computer);
    for (const n of [offline, computer]) {
      expect(await rows(n, "id,player,points")).toEqual([{ id: "s1", player: "Grace", points: 7 }]);
    }
  });

  it("sends a change made after a reload when another computer's clock runs a day ahead (SYNC-582)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "browser-copy-"));
    try {
      const page = await browser(join(dir, "copy.db"));
      // A node's clock keeps the `Date.now` that it finds when it opens.
      const now = Date.now;
      Date.now = () => now() + 24 * 60 * 60 * 1000;
      const computer = await browser().finally(() => (Date.now = now));
      await write(page, { id: "s1", player: "Ada", points: 1 });
      await round(page);
      await round(computer);
      // Each changes another field, so the page merges the row under a time of its own.
      await patch(page, "s1", { player: "Grace" });
      await patch(computer, "s1", { points: 7 });
      await round(computer);
      await round(page);
      expect(page.nodeId).toBe(cloud.appRows("dice", "scores")[0]!["node_id"]);

      await nodes.splice(nodes.indexOf(page), 1)[0]!.close();
      const reloaded = await browser(join(dir, "copy.db"));
      await write(reloaded, { id: "s2", player: "Lin", points: 3 });
      expect((await patch(reloaded, "s1", { player: "Joan" }))?.status).toBe(200);
      await round(reloaded);
      await round(computer);
      expect(await rows(computer, "id,player,points")).toEqual([
        { id: "s1", player: "Joan", points: 7 },
        { id: "s2", player: "Lin", points: 3 },
      ]);
    } finally {
      for (const n of nodes.splice(0)) await n.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("[SYNC-748] keep their rows and a waiting change when the app's new version adds a field offline", async () => {
    const dir = await mkdtemp(join(tmpdir(), "browser-copy-"));
    const newer = structuredClone(declaration);
    newer.tables[0]!.columns.push({ name: "played_on", type: "text" });
    let online = true;
    const network: typeof globalThis.fetch = (...request) =>
      online ? globalThis.fetch(...request) : Promise.reject(new TypeError("no connection"));
    try {
      const older = await browser(join(dir, "copy.db"), network);
      await write(older, { id: "s1", player: "Ada", points: 1 });
      await round(older);
      await patch(older, "s1", { points: 2 });
      await nodes.splice(nodes.indexOf(older), 1)[0]!.close();

      online = false;
      const page = await browser(join(dir, "copy.db"), network, newer);
      const all = "id,points,played_on";
      expect(await rows(page, all)).toEqual([{ id: "s1", points: 2, played_on: null }]);
      expect((await patch(page, "s1", { played_on: "Friday" }))?.status).toBe(200);
      const played = [{ id: "s1", points: 2, played_on: "Friday" }];
      expect(await rows(page, all)).toEqual(played);
      expect(cloud.appRows("dice", "scores")).toMatchObject([{ id: "s1", points: 1 }]);

      cloud.installApp({ ...manifest, infraRequirements: { appSpecificSyncable: newer } });
      online = true;
      await round(page);
      expect(cloud.appRows("dice", "scores")).toMatchObject(played);
    } finally {
      for (const n of nodes.splice(0)) await n.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("takes a waiting row once an open copy gets the field and the table of a newer version", async () => {
    const newer = structuredClone(declaration);
    newer.tables[0]!.columns.push({ name: "played_on", type: "text" });
    newer.tables.push({
      name: "games",
      columns: [{ name: "id", type: "text", primaryKey: true, notNull: true }],
    });
    cloud.installApp({ ...manifest, infraRequirements: { appSpecificSyncable: newer } });
    const [older, computer] = [await browser(), await browser(":memory:", globalThis.fetch, newer)];
    await write(older, { id: "s0", points: 1 });
    await write(computer, { id: "s1", points: 2, played_on: "Friday" });
    await computer.view.insertRow("games", { id: "g1" });
    await round(computer);
    await round(older);
    expect(await rows(older)).toEqual([{ id: "s0", points: 1 }]);

    await older.addTables(newer as never);
    await round(older);
    expect(await rows(older, "id,played_on")).toEqual([
      { id: "s0", played_on: null },
      { id: "s1", played_on: "Friday" },
    ]);
    expect((await patch(older, "s0", { played_on: "Monday" }))?.status).toBe(200);
    expect(await rows(older, "id", "games")).toEqual([{ id: "g1" }]);
  });

  it("goes on saving in the older version beside a tab whose table has another key", async () => {
    const newer = structuredClone(declaration);
    newer.tables[0]!.columns.push({ name: "game", type: "text", primaryKey: true, notNull: true });
    const older = await browser();
    await older.addTables(withTablesOf(declaration as never, newer as never));
    expect((await write(older, { id: "s1", points: 1 }))?.status).toBe(200);
    expect((await patch(older, "s1", { points: 2 }))?.status).toBe(200);
    expect(await rows(older)).toEqual([{ id: "s1", points: 2 }]);
  });

  it("lifts its clock above the rows of a table that an open copy gets back", async () => {
    const dir = await mkdtemp(join(tmpdir(), "browser-copy-"));
    const newer = structuredClone(declaration);
    newer.tables.push({
      name: "games",
      columns: [{ name: "id", type: "text", primaryKey: true, notNull: true }],
    });
    try {
      const first = await browser(join(dir, "copy.db"), globalThis.fetch, newer);
      await first.view.insertRow("games", { id: "g1" });
      const ahead = { wallTime: Date.now() + 86_400_000, counter: 5, nodeId: first.nodeId };
      first.adapter
        .getRawDatabase()
        .prepare(`UPDATE "${appSyncableTableName("dice", "games")}" SET updated_at = ?`)
        .run(serializeHLC(ahead));
      await nodes.pop()!.close();

      const older = await browser(join(dir, "copy.db"));
      await older.addTables(newer as never);
      await write(older, { id: "s1" });
      const row = older.adapter
        .getRawDatabase()
        .prepare(`SELECT updated_at FROM "${appSyncableTableName("dice", "scores")}"`)
        .get() as { updated_at: string };
      expect(deserializeHLC(row.updated_at).wallTime).toBe(ahead.wallTime);
    } finally {
      for (const n of nodes.splice(0)) await n.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("starts its clock at the highest time in the copy, whichever table holds it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "browser-copy-"));
    const open = async () => {
      const n = await createBrowserNode({
        driver: nodeSqliteDriver,
        path: join(dir, "copy.db"),
        appId: "dice",
        declaration: { ...declaration, files: true } as never,
        userId: "user-1",
      });
      nodes.push(n);
      return n;
    };
    const scores = appSyncableTableName("dice", "scores");
    const files = appSyncableTableName("dice", "_starkeep_sync_records");
    try {
      let n = await open();
      await write(n, { id: "s1" });
      const photo = createDataRecord(
        {
          type: "image/jpeg",
          originAppId: "photos",
          contentHash: "h",
          objectStorageKey: "k",
          sizeBytes: 1,
        },
        createHLCClock({ nodeId: "cloud" }),
      );
      await n.adapter.put(photo);
      await n.adapter.putLabel({
        recordId: photo.id,
        appId: "dice",
        key: "faces",
        value: "Ann",
        recordType: photo.type,
        createdAt: photo.createdAt,
        updatedAt: photo.updatedAt,
        deletedAt: null,
      });
      n.adapter.getRawDatabase().exec(
        `INSERT INTO "${files}" (id, object_storage_key, content_hash, size_bytes, origin_app_id, created_at, updated_at, node_id)
           SELECT 'f1', 'k', 'h', 1, 'dice', updated_at, updated_at, node_id FROM "${scores}"`,
      );
      // Each table in turn holds the highest time, beside older ones of other devices.
      const tables = [scores, files, LOCAL_TABLES.records, LOCAL_TABLES.recordLabels];
      for (const [i, table] of tables.entries()) {
        const wallTime = Date.now() + (i + 1) * 24 * 60 * 60 * 1000;
        const highest = { wallTime, counter: 5, nodeId: `computer-${i}` };
        n.adapter
          .getRawDatabase()
          .prepare(`UPDATE "${table}" SET updated_at = ?, node_id = ?`)
          .run(serializeHLC(highest), highest.nodeId);
        await nodes.pop()!.close();
        n = await open();
        await write(n, { id: table });
        const row = n.adapter
          .getRawDatabase()
          .prepare(`SELECT updated_at FROM "${scores}" WHERE id = ?`)
          .get(table) as { updated_at: string };
        // One step above, because a clock that runs ahead has 65,536 steps in all.
        expect(deserializeHLC(row.updated_at), table).toEqual({
          wallTime,
          counter: 6,
          nodeId: n.nodeId,
        });
      }
    } finally {
      for (const n of nodes.splice(0)) await n.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sends each channel's exchange under the app's own path, Drive's with the channel header", async () => {
    const a = await browser();
    await write(a, { id: "a1", points: 1 });
    cloud.clearExchangeLog();
    await round(a);
    // A sync takes as many rounds as it needs; the app's rows go first.
    const channels = cloud.exchangeLog.map((e) => e.appId);
    expect([...new Set(channels)]).toEqual(["dice", "starkeep-drive"]);
    expect(channels.lastIndexOf("dice")).toBeLessThan(channels.indexOf("starkeep-drive"));
    const sent = (appId: string) =>
      cloud.exchangeLog.filter((e) => e.appId === appId).reduce((n, e) => n + e.inAppRows, 0);
    expect(sent("dice")).toBe(1);
    expect(sent("starkeep-drive")).toBe(0);
  });
});

describe("a round on both channels of a member without common data", () => {
  const post = async (n: BrowserNode, path: string, body: unknown) => {
    const answer = await answerFromReplica(
      n.view,
      { method: "POST", path, search: "", body: JSON.stringify(body) },
      n.commonRecords,
    );
    expect(answer?.status).toBe(200);
  };
  const label = (n: BrowserNode, recordId: string, value: string) =>
    post(n, "data/labels", { labels: [{ recordId, key: "faces", value }] });

  /** A node whose copy holds a photo of the cloud, before the member lost common data. */
  async function withPhoto(): Promise<{ n: BrowserNode; photoId: string }> {
    const photo = createDataRecord(
      {
        type: "image/jpeg",
        originAppId: "photos",
        contentHash: "h",
        objectStorageKey: "",
        sizeBytes: 0,
      },
      createHLCClock({ nodeId: "computer" }),
    );
    await cloud.adapter.put(photo);
    const n = await browser();
    n.setAccess({
      grants: [{ typeId: "image/jpeg", access: "readwrite" }],
      labelKeys: ["faces"],
    });
    expect(await syncBothChannels(n, 0)).toEqual({ sent: 0, complete: true });
    return { n, photoId: photo.id };
  }

  it("brings the app's rows to the member's other browser, and leaves none waiting (ACCESS-1250)", async () => {
    cloud.setCommonData(false);
    const [a, b] = [await browser(), await browser()];
    await write(a, { id: "a1", points: 1 });
    expect(await syncBothChannels(a, 1)).toEqual({ sent: 1, complete: true });
    expect(await syncBothChannels(b, 0)).toEqual({ sent: 0, complete: true });
    expect(await rows(b)).toEqual([{ id: "a1", points: 1 }]);
  });

  it("names the refusal while changes to common records wait, and counts them alone (ACCESS-512)", async () => {
    const { n, photoId } = await withPhoto();
    cloud.setCommonData(false);
    await label(n, photoId, "Ann");
    await post(n, `data/records/${photoId}/metadata`, {
      typeId: "image/jpeg",
      metadata: { width: 640 },
    });
    await write(n, { id: "a1", points: 1 });
    const refused = { complete: false, driveError: { cloudCode: "NO_COMMON_DATA" } };
    expect(await syncBothChannels(n, 3)).toMatchObject({ sent: 1, ...refused });
    expect(await syncBothChannels(n, 2)).toMatchObject({ sent: 0, ...refused });
    cloud.setCommonData(true);
    expect(await syncBothChannels(n, 2)).toEqual({ sent: 2, complete: true });
    expect((await cloud.adapter.getLabelsByRecordIds([photoId as never])).size).toBe(1);
  });

  it("still sends a waiting change after the app's access stopped naming common data", async () => {
    const { n, photoId } = await withPhoto();
    await label(n, photoId, "Ann");
    n.setAccess({ grants: [], labelKeys: [] });
    cloud.setCommonData(false);
    expect(await syncBothChannels(n, 1)).toMatchObject({
      sent: 0,
      driveError: { cloudCode: "NO_COMMON_DATA" },
    });
  });

  it("keeps every change counted while the app's own channel left a row behind (ACCESS-243)", async () => {
    const { n, photoId } = await withPhoto();
    // The cloud still runs the app version from before this table.
    await n.addTables({
      tables: [
        ...declaration.tables,
        { name: "games", columns: [{ name: "id", type: "text", primaryKey: true, notNull: true }] },
      ],
    } as never);
    await n.view.insertRow("games", { id: "g1" });
    await post(n, "data/labels", {
      labels: ["Ann", "Bob"].map((value) => ({ recordId: photoId, key: "faces", value })),
    });
    expect(await syncBothChannels(n, 2)).toMatchObject({ sent: 0, complete: false });
    expect(
      (await cloud.adapter.getLabelsByRecordIds([photoId as never])).get(photoId as never),
    ).toHaveLength(2);
  });

  it("counts a label that it takes back and a record that it deletes, whoever wrote them (ACCESS-512)", async () => {
    const { n, photoId } = await withPhoto();
    const other = await browser();
    other.setAccess({
      grants: [{ typeId: "image/jpeg", access: "readwrite" }],
      labelKeys: ["faces"],
    });
    await syncBothChannels(other, 0);
    await label(other, photoId, "Ann");
    await syncBothChannels(other, 1);
    await syncBothChannels(n, 0);
    expect(await n.waitingCommonChanges(9)).toBe(0);
    await post(n, "data/labels/retract", { labels: [{ recordId: photoId, key: "faces" }] });
    expect(await n.waitingCommonChanges(9)).toBe(1);
    await syncBothChannels(n, 1);
    expect(await n.waitingCommonChanges(9)).toBe(0);
    const deleted = await answerFromReplica(
      n.view,
      { method: "DELETE", path: `data/records/${photoId}`, search: "", body: "" },
      n.commonRecords,
    );
    expect(deleted?.status).toBe(200);
    expect(await n.waitingCommonChanges(9)).toBeGreaterThan(0);
  });

  it("names any other failure of Drive's channel, also with no change to a common record", async () => {
    const n = await browser(":memory:", (async (input: string, init: RequestInit) =>
      (init.headers as Record<string, string>)["X-Starkeep-Sync-Channel"]
        ? new Response(JSON.stringify({ error: "forbidden" }), { status: 403 })
        : globalThis.fetch(input, init)) as typeof globalThis.fetch);
    await write(n, { id: "a1", points: 1 });
    const result = await syncBothChannels(n, 1);
    expect(result).toMatchObject({ sent: 1, complete: false });
    expect(String(result.driveError)).toContain("403");
  });
});

describe("a browser node's repair of the cloud", () => {
  /** The cloud's answer to a push that its rules forbid, with how often it gave it. */
  function refusing(forbids: (push: Record<string, Array<Record<string, unknown>>>) => boolean) {
    const answers = { refused: 0 };
    const fetch = (async (input: string, init: RequestInit) => {
      if (forbids(JSON.parse(init.body as string))) {
        answers.refused += 1;
        return new Response(JSON.stringify({ error: "forbidden" }), { status: 403 });
      }
      return globalThis.fetch(input, init);
    }) as typeof globalThis.fetch;
    return { answers, fetch };
  }

  it("sends its own label back and leaves another app's label to the device that wrote it", async () => {
    const { answers, fetch } = refusing((push) =>
      (push["labels"] ?? []).some((label) => label["appId"] !== "dice"),
    );
    const n = await browser(":memory:", fetch);
    const clock = createHLCClock({ nodeId: "computer" });
    const photo = createDataRecord(
      {
        type: "image/jpeg",
        originAppId: "photos",
        contentHash: "h",
        objectStorageKey: "",
        sizeBytes: 0,
      },
      clock,
    );
    const label = (appId: string, value: string, at: ReturnType<typeof clock.now>) => ({
      recordId: photo.id,
      appId,
      key: "faces",
      value,
      recordType: photo.type,
      createdAt: at,
      updatedAt: at,
      deletedAt: null,
    });
    await cloud.adapter.put(photo);
    await cloud.adapter.putLabel(label("photos", "Ann", clock.now()));
    await cloud.adapter.putLabel(label("photos", "Bob", clock.now()));
    await round(n);
    const own = createHLCClock({ nodeId: n.nodeId });
    await n.adapter.putLabel(label("dice", "Ann", own.now()));
    await n.adapter.putLabel(label("dice", "Bob", own.now()));
    await round(n);
    const held = async () =>
      ((await cloud.adapter.getLabelsByRecordIds([photo.id])).get(photo.id) ?? []).map(
        (l) => `${l.appId} ${l.value}`,
      );
    expect(await held()).toHaveLength(4);

    // The later labels stay, so no ordinary sync sees the loss.
    cloud.db.exec(`DELETE FROM "${LOCAL_TABLES.recordLabels}" WHERE value = 'Ann'`);
    expect((await held()).sort()).toEqual(["dice Bob", "photos Bob"]);
    expect((await n.driveEngine!.verify()).missingAtPeer).toBe(2);
    expect((await n.driveEngine!.sync()).complete).toBe(true);
    expect((await held()).sort()).toEqual(["dice Ann", "dice Bob", "photos Bob"]);
    expect(answers.refused).toBe(0);
  });

  it("goes on sending new rows after the cloud refused a repaired one", async () => {
    let lost = "none";
    const { answers, fetch } = refusing((push) =>
      (push["appSyncableRows"] ?? []).some(
        (entry) => (entry["row"] as { id?: string } | undefined)?.id === lost,
      ),
    );
    const n = await browser(":memory:", fetch);
    await write(n, { id: "s1", points: 1 });
    await write(n, { id: "s2", points: 2 });
    await round(n);
    cloud.db.exec(`DELETE FROM "${appSyncableTableName("dice", "scores")}" WHERE id = 's1'`);
    lost = "s1";
    await n.appEngine!.verify();
    await write(n, { id: "s3", points: 3 });
    // The new row goes out at once. The sync names the repair it left behind,
    // which leaves no change of this copy unsent.
    const first = await n.appEngine!.sync();
    expect(first).toMatchObject({
      complete: false,
      repairError: expect.stringContaining("403"),
    });
    expect(changesSent(first)).toBe(true);
    expect(changesSent({ ...first, repairError: undefined })).toBe(false);
    // Rows that wait beside the repair are changes that the cloud lacks.
    expect(changesSent({ ...first, stalled: true })).toBe(false);
    expect(changesSent({ ...first, refusedAuthors: ["L"] })).toBe(false);
    const inCloud = () => cloud.appRows("dice", "scores").map((row) => row["id"]);
    expect(inCloud().sort()).toEqual(["s2", "s3"]);
    expect(answers.refused).toBe(1);

    await n.appEngine!.sync();
    expect((await n.appEngine!.sync()).complete).toBe(true);
    expect(answers.refused).toBe(3);

    // The third refusal ended the repair.
    await write(n, { id: "s4", points: 4 });
    expect((await n.appEngine!.sync()).complete).toBe(true);
    expect(inCloud().sort()).toEqual(["s2", "s3", "s4"]);
    expect(answers.refused).toBe(3);
  });
});
