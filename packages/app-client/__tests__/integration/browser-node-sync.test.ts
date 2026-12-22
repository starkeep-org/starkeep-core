/**
 * Two browser nodes of one member, offline, then synced through the testkit's
 * fake cloud (STA-95). The nodes run over Node's SQLite driver here; the
 * browser tests run the worker over the WebAssembly build.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nodeSqliteDriver } from "@starkeep/storage-sqlite/node";
import { startFakeCloud, type FakeCloud } from "../../../testkit/src/index.js";
import { answerFromReplica } from "../../src/browser/handler.js";
import { createBrowserNode, type BrowserNode } from "../../src/browser/node.js";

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

async function browser(): Promise<BrowserNode> {
  const n = await createBrowserNode({
    driver: nodeSqliteDriver,
    path: ":memory:",
    appId: "dice",
    declaration: declaration as never,
    userId: "user-1",
    cloudOrigin: cloud.url,
    channelFetch: (channel) => (input, init) => {
      const headers = new Headers(init?.headers);
      if (channel !== "dice") headers.set("X-Starkeep-Sync-Channel", channel);
      return fetch(input, { ...init, headers });
    },
  });
  nodes.push(n);
  return n;
}

const write = (n: BrowserNode, row: Record<string, unknown>) =>
  answerFromReplica(n.view, {
    method: "POST",
    path: "app-data/db/scores",
    search: "",
    body: JSON.stringify({ row }),
  });

async function rows(n: BrowserNode) {
  const answer = await answerFromReplica(n.view, {
    method: "GET",
    path: "app-data/db/scores",
    search: "select=id,points&order=id.asc",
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
