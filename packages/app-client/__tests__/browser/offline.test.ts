/**
 * The offline copy in a real browser (STA-95): the worker on the SQLite
 * WebAssembly build and the origin-private file system, two clients in one
 * page standing in for two tabs, and the testkit's fake cloud behind the dev
 * server's proxy.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openOfflineData, type OfflineData } from "../../src/browser/client.js";
import { DICE_DECLARATION } from "./fixture.js";

const workerUrl = new URL("../../src/browser/worker.ts", import.meta.url);
const open: OfflineData[] = [];

async function client(): Promise<OfflineData> {
  const c = await openOfflineData({
    appId: "dice",
    basePath: "/apps/dice",
    proxyPath: "api/local-data",
    declaration: DICE_DECLARATION as never,
    workerUrl,
  });
  open.push(c);
  return c;
}

async function until(check: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

const insert = (c: OfflineData, name: string, points: number) =>
  c.fetch("app-data/db/scores", {
    method: "POST",
    body: JSON.stringify({ row: { id: id(name), points } }),
  });

/**
 * Row ids unique to this test. One fake cloud serves every engine, and WebKit
 * keeps its profile between runs, so a copy may pull rows other tests wrote.
 */
let run = "";
const id = (name: string) => `${run}-${name}`;

/** This test's rows in the copy, by name. */
async function ids(c: OfflineData): Promise<string[]> {
  const res = await c.fetch("app-data/db/scores?select=id&order=id.asc");
  const body = (await res.json()) as { rows?: Array<{ id: string }> };
  if (!body.rows) throw new Error(`no rows: ${res.status} ${JSON.stringify(body)}`);
  return body.rows
    .map((r) => r.id)
    .filter((r) => r.startsWith(`${run}-`))
    .map((r) => r.slice(run.length + 1));
}

async function offline(value: boolean): Promise<void> {
  await fetch("/__stand-in-cloud/offline", {
    method: "POST",
    body: JSON.stringify({ offline: value }),
  });
}

async function signedIn(value: boolean): Promise<void> {
  await fetch("/__stand-in-cloud/signed-in", {
    method: "POST",
    body: JSON.stringify({ signedIn: value }),
  });
}

beforeEach(() => {
  run = crypto.randomUUID().slice(0, 8);
});

afterEach(async () => {
  await signedIn(true);
  await offline(false);
  for (const c of open.splice(0)) {
    try {
      if (c.status === "offline-ready") await c.signOut({ discardPending: true });
    } finally {
      c.close();
    }
  }
});

describe("the offline copy", () => {
  it("answers the row API from the copy, counts the write, and ships it to the cloud", async () => {
    const c = await client();
    await until(() => c.status === "offline-ready");
    expect((await insert(c, "a", 3)).status).toBe(200);
    expect(await ids(c)).toEqual(["a"]);
    expect(c.pendingChanges()).toBe(1);
    expect(await c.sync()).toBe("complete");
    await until(() => c.pendingChanges() === 0);
    const log = (await (await fetch("/__stand-in-cloud/exchanges")).json()) as {
      exchanges: Array<{ appId: string; inAppRows: number }>;
    };
    expect(log.exchanges.some((e) => e.appId === "dice" && e.inAppRows >= 1)).toBe(true);
  });

  it("relays a second tab's calls through the leader, and hands the copy over when the leader closes", async () => {
    const leader = await client();
    await until(() => leader.status === "offline-ready");
    await insert(leader, "a", 1);
    const follower = await client();
    await until(() => follower.status === "offline-ready");
    expect(await ids(follower)).toEqual(["a"]);
    await insert(follower, "b", 2);
    expect(await ids(leader)).toEqual(["a", "b"]);
    leader.close();
    // The follower takes the lock, opens the same file, and finds both rows.
    await until(async () => (await ids(follower).catch(() => [])).length === 2);
    expect(await ids(follower)).toEqual(["a", "b"]);
  });

  it("deletes the copy on sign-out, so the next open starts empty (ACCESS-243)", async () => {
    const c = await client();
    await until(() => c.status === "offline-ready");
    await insert(c, "gone", 1);
    expect(await c.signOut()).toEqual({ wiped: true, pending: 0 });
    c.close();
    open.splice(open.indexOf(c), 1);
    // The cloud still holds the row, so a fresh copy pulls it back; a second
    // member's copy would not. What sign-out promises is that this browser
    // keeps nothing: the pool's directory is gone until the next open.
    const root = await navigator.storage.getDirectory();
    const starkeep = await root.getDirectoryHandle("starkeep").catch(() => null);
    const dice = starkeep && (await starkeep.getDirectoryHandle("dice").catch(() => null));
    const member = dice && (await dice.getDirectoryHandle("user-1").catch(() => null));
    expect(member).toBeNull();
  });

  it("keeps the copy without a network while the cloud lacks a change, unless told to discard it (ACCESS-243)", async () => {
    const c = await client();
    await until(() => c.status === "offline-ready");
    await offline(true);
    await insert(c, "unsent", 1);
    expect(await c.signOut()).toEqual({ wiped: false, pending: 1 });
    expect(c.status).toBe("offline-ready");
    expect(await c.signOut({ discardPending: true })).toEqual({ wiped: true, pending: 1 });
  });

  it("stops syncing and says so when the member's session ends", async () => {
    const c = await client();
    await until(() => c.status === "offline-ready");
    await signedIn(false);
    expect(await c.sync()).toBe("signed-out");
    expect(c.status).toBe("signed-out");
  });

  it("stays online-only for a member who is not signed in", async () => {
    await signedIn(false);
    const c = await client();
    expect(c.status).toBe("online-only");
  });
});
