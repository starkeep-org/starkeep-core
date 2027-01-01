/**
 * The offline copy in a real browser (STA-95): the worker on the SQLite
 * WebAssembly build and the origin-private file system, two clients in one
 * page standing in for two tabs, and the testkit's fake cloud behind the dev
 * server's proxy.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SYNC_PROTOCOL_VERSION } from "@starkeep/protocol-primitives";
import { openOfflineData, type OfflineData } from "../../src/browser/client.js";
import { rememberedMember, withStore } from "../../src/browser/store.js";
import { DICE_INSTALLED_ACCESS, DICE_MANIFEST } from "./fixture.js";

const workerUrl = new URL("../../src/browser/worker.ts", import.meta.url);
const open: OfflineData[] = [];

/**
 * What each client and worker did during the current test, which a failed
 * test prints beside the stand-in cloud's log (follow-up 18): the commands
 * each worker got, its answers to opens, rounds and sign-outs, and each
 * client's status and pending count.
 */
let diary: Array<{ ms: number; who: string; what: unknown }> = [];
let testStart = Date.now();
const note = (who: string, what: unknown) => diary.push({ ms: Date.now() - testStart, who, what });
let workers = 0;

class DiaryWorker extends Worker {
  constructor(url: string | URL, options?: WorkerOptions) {
    super(url, options);
    const who = `worker ${++workers} (${String(url).split("/").pop()})`;
    this.addEventListener("message", (event: MessageEvent<{ type?: string }>) => {
      const type = event.data?.type;
      if (type === "opened" || type === "failed" || type === "synced" || type === "wiped") {
        note(who, event.data);
      }
    });
    const post = this.postMessage.bind(this);
    this.postMessage = ((message: { type?: string }) => {
      if (message?.type !== "request") note(who, `asked: ${message?.type}`);
      post(message);
    }) as Worker["postMessage"];
  }
}
globalThis.Worker = DiaryWorker;

async function client(
  over: {
    accessRefreshMs?: number;
    roundEveryMs?: number;
    noticeRandom?: number;
    workerUrl?: URL;
    fetch?: typeof globalThis.fetch;
  } = {},
): Promise<OfflineData> {
  const c = await openOfflineData({
    manifest: DICE_MANIFEST,
    basePath: "/apps/dice",
    proxyPath: "api/local-data",
    workerUrl,
    ...over,
  });
  const who = `client ${open.length + 1}`;
  note(who, { status: c.status });
  c.onChange(() => note(who, { status: c.status, pending: c.pendingChanges() }));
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

/**
 * This test's rows in the copy, by name. The query asks for this test's rows
 * alone, because the copy also pulls every other test's rows from the shared
 * fake cloud, and a page holds thirty rows unless asked for more.
 */
async function ids(c: OfflineData): Promise<string[]> {
  const where = encodeURIComponent(JSON.stringify({ id: { prefix: `${run}-` } }));
  const res = await c.fetch(`app-data/db/scores?select=id&order=id.asc&limit=500&where=${where}`);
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

/** Set the cloud's sync version; the copy's is `SYNC_PROTOCOL_VERSION`. */
async function cloudSyncVersion(version: number): Promise<void> {
  await fetch("/__stand-in-cloud/sync-version", {
    method: "POST",
    body: JSON.stringify({ version }),
  });
}

async function signedIn(value: boolean): Promise<void> {
  await fetch("/__stand-in-cloud/signed-in", {
    method: "POST",
    body: JSON.stringify({ signedIn: value }),
  });
}

/**
 * A fetch for a page loaded with no network: the session probe and the data
 * proxy fail as a browser offline fails them.
 */
const noNetwork: typeof fetch = async (input, init) => {
  if (String(input).includes("/apps/dice/")) throw new TypeError("Failed to fetch");
  return fetch(input, init);
};

/** Forget the member this browser remembers for the app, as a browser that never opened it. */
async function forgetRemembered(): Promise<void> {
  await withStore("readwrite", (s) => s.delete("member:dice"));
}

/** Which member the session probe names, as when another member signs in. */
async function member(userId: string): Promise<void> {
  await fetch("/__stand-in-cloud/member", { method: "POST", body: JSON.stringify({ userId }) });
}

/** The member whose session the app's server knows. */
async function sessionOf(): Promise<string | null> {
  const body = (await (await fetch("/apps/dice/api/session")).json()) as { userId?: string };
  return body.userId ?? null;
}

/** The cloud refuses every exchange, as an app's access forbids one. */
async function refuseExchanges(refuse: boolean): Promise<void> {
  await fetch("/__stand-in-cloud/refuse-exchanges", {
    method: "POST",
    body: JSON.stringify({ refuse }),
  });
}

/** `lose`: the connection goes before the app's server hears of a sign-out. */
async function signOuts(how: { lose?: boolean; holdMs?: number }): Promise<void> {
  await fetch("/__stand-in-cloud/sign-outs", { method: "POST", body: JSON.stringify(how) });
}

/** Forget every key, as the cloud forgets a key that no exchange used for 30 days. */
async function forgetKeys(): Promise<void> {
  await fetch("/__stand-in-cloud/forget-keys", { method: "POST" });
}

/** Whether the app's server is from before registrations named the copy's person. */
async function olderAppServer(older: boolean): Promise<void> {
  await fetch("/__stand-in-cloud/older-app-server", {
    method: "POST",
    body: JSON.stringify({ older }),
  });
}

beforeEach((context) => {
  run = crypto.randomUUID().slice(0, 8);
  diary = [];
  testStart = Date.now();
  const start = testStart;
  // Runs after the afterEach hooks, so the diary also shows the clean-up.
  context.onTestFailed(async () => {
    const res = await fetch("/__stand-in-cloud/exchanges").catch(() => null);
    const cloud = (await res?.json().catch(() => null)) as {
      exchanges?: Array<{ at: number }>;
      seen?: Array<{ at: number }>;
    } | null;
    const since = <T extends { at: number }>(list: T[] = []) =>
      list.filter((e) => e.at >= start).map((e) => ({ ...e, at: e.at - start }));
    const lines = (title: string, list: unknown[]) =>
      [title, ...list.map((entry) => `  ${JSON.stringify(entry)}`)].join("\n");
    console.error(
      [
        `Diagnostics for "${context.task.name}", in ms since the test started:`,
        lines("Clients and workers:", diary),
        lines("Stand-in cloud, exchanges and key registrations:", since(cloud?.seen)),
        lines("Fake cloud, exchanges served:", since(cloud?.exchanges)),
      ].join("\n"),
    );
  });
});

/** What the session probe answers as the app's installed access; null for none. */
async function installedAccess(access: unknown): Promise<void> {
  await fetch("/__stand-in-cloud/access", { method: "POST", body: JSON.stringify({ access }) });
}

/** This test's rows in the cloud, by name. */
async function cloudIds(): Promise<string[]> {
  const res = await fetch("/__stand-in-cloud/rows");
  const { ids: all } = (await res.json()) as { ids: string[] };
  return all.filter((r) => r.startsWith(`${run}-`)).map((r) => r.slice(run.length + 1));
}

/** Limit the apps the member's account may use, as a cloud operator does; `"all"` lifts the limit. */
async function accountApps(apps: "all" | string[]): Promise<void> {
  await fetch("/__stand-in-cloud/account-apps", {
    method: "POST",
    body: JSON.stringify({ apps }),
  });
}

/** Whether the member has common data, as the cloud operator's "Common data" box says. */
async function commonData(has: boolean): Promise<void> {
  await fetch("/__stand-in-cloud/common-data", { method: "POST", body: JSON.stringify({ has }) });
}

/** Whether Drive's channel refuses a push that carries a label, as the cloud refuses a forbidden one. */
async function refuseLabels(refuse: boolean): Promise<void> {
  await fetch("/__stand-in-cloud/refuse-labels", {
    method: "POST",
    body: JSON.stringify({ refuse }),
  });
}

/** How long the cloud holds each key registration before it answers; 0 answers at once. */
async function holdKeys(ms: number): Promise<void> {
  await fetch("/__stand-in-cloud/hold-keys", { method: "POST", body: JSON.stringify({ ms }) });
}

/** What the stand-in cloud saw since `since`: exchanges and key registrations, with answers. */
async function seen(since: number): Promise<
  Array<{
    at: number;
    path: string;
    channel: string | null;
    online: boolean;
    answer: number | string;
  }>
> {
  const res = await fetch("/__stand-in-cloud/exchanges");
  const body = (await res.json()) as {
    seen: Array<{
      at: number;
      path: string;
      channel: string | null;
      online: boolean;
      answer: number;
    }>;
  };
  return body.seen.filter((e) => e.at >= since);
}

/** How long the cloud holds each exchange before it answers; 0 answers at once. */
async function holdExchanges(ms: number): Promise<void> {
  await fetch("/__stand-in-cloud/hold-exchanges", { method: "POST", body: JSON.stringify({ ms }) });
}

afterEach(async () => {
  note("test", "ended; clean-up starts");
  await holdExchanges(0);
  await holdKeys(0);
  await refuseLabels(false);
  await refuseExchanges(false);
  await signOuts({});
  await accountApps("all");
  await commonData(true);
  await olderAppServer(false);
  await installedAccess(DICE_INSTALLED_ACCESS);
  await signedIn(true);
  await member("user-1");
  await offline(false);
  for (const c of open.splice(0)) {
    try {
      if (c.status === "offline-ready") await c.signOut({ discardPending: true });
    } finally {
      c.close();
    }
  }
  await signedIn(true);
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
    expect(await c.signOut()).toMatchObject({ wiped: true, pending: 0 });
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

  it("keeps the session and the copy without a network, also when told to discard the changes (ACCESS-1278)", async () => {
    const c = await client();
    await until(() => c.status === "offline-ready");
    const follower = await client();
    await until(() => follower.status === "offline-ready");
    await c.sync();
    await offline(true);
    const refused = { wiped: false, pending: 0, refused: "no-connection" };
    expect(await c.signOut()).toEqual(refused);
    await insert(c, "unsent", 1);
    for (const tab of [c, follower]) {
      expect(await tab.signOut()).toMatchObject({ wiped: false, pending: 1 });
      expect(await tab.signOut({ discardPending: true })).toEqual({ ...refused, pending: 1 });
      expect(tab.status).toBe("offline-ready");
      expect(await ids(tab)).toEqual(["unsent"]);
    }
    await offline(false);
    expect(await sessionOf()).toBe("user-1");
    expect(await follower.signOut()).toEqual({
      wiped: true,
      pending: 0,
      signOutUrl: "/auth/sign-out?app=dice",
    });
    expect(await sessionOf()).toBeNull();
  });

  it("takes no change from another tab while the session ends, so none counts as done and gets lost (ACCESS-243)", async () => {
    const leader = await client();
    await until(() => leader.status === "offline-ready");
    const follower = await client();
    await until(() => follower.status === "offline-ready");
    await leader.sync();
    await signOuts({ holdMs: 1_000 });
    const signingOut = leader.signOut();
    await until(async () => (await sessionOf()) === null);
    // The data proxy answers in place of the copy, as it does without a session.
    expect((await insert(follower, "late", 1)).status).toBe(503);
    expect(await signingOut).toMatchObject({ wiped: true, pending: 0 });
  });

  it("keeps the changes that the cloud refuses, unless told to discard them (ACCESS-243)", async () => {
    const c = await client();
    await until(() => c.status === "offline-ready");
    await c.sync();
    await insert(c, "refused", 1);
    await refuseExchanges(true);
    expect(await c.signOut()).toEqual({ wiped: false, pending: 1 });
    expect(await sessionOf()).toBe("user-1");
    expect(await c.signOut({ discardPending: true })).toMatchObject({ wiped: true, pending: 1 });
    expect(await sessionOf()).toBeNull();
  });

  it("keeps the session and the copy when the connection goes after the changes left (ACCESS-1278)", async () => {
    const c = await client();
    await until(() => c.status === "offline-ready");
    await insert(c, "sent", 1);
    await signOuts({ lose: true });
    expect(await c.signOut()).toEqual({ wiped: false, pending: 0, refused: "no-connection" });
    expect(await cloudIds()).toEqual(["sent"]);
    expect(await sessionOf()).toBe("user-1");
    expect(c.status).toBe("offline-ready");
    expect(await ids(c)).toEqual(["sent"]);
    await signOuts({});
    expect(await c.signOut()).toMatchObject({ wiped: true, pending: 0 });
  });

  it("ships a write made during the sign-out's round before it deletes the copy (ACCESS-243)", async () => {
    const c = await client();
    await until(() => c.status === "offline-ready");
    expect(await c.sync()).toBe("complete");
    // The sign-out's round is on the wire when the write lands, as when
    // another tab writes while this one signs out.
    await holdExchanges(500);
    const signingOut = c.signOut();
    await new Promise((r) => setTimeout(r, 100));
    expect((await insert(c, "late", 1)).status).toBe(200);
    expect(await signingOut).toMatchObject({ wiped: true, pending: 0 });
    c.close();
    open.splice(open.indexOf(c), 1);
    await holdExchanges(0);
    await signedIn(true);
    // The cloud took the write: a copy opened after the deletion pulls it back.
    const fresh = await client();
    await until(() => fresh.status === "offline-ready");
    await until(async () => (await ids(fresh)).includes("late"));
  });

  it("keeps one copy per member, so a second member in the same browser sees none of the first member's waiting changes (ACCESS-257)", async () => {
    const first = await client();
    await until(() => first.status === "offline-ready");
    await offline(true);
    await insert(first, "first", 1);
    first.close();
    open.splice(open.indexOf(first), 1);

    await offline(false);
    await member("user-2");
    const second = await client();
    await until(() => second.status === "offline-ready");
    expect(await ids(second)).toEqual([]);
    expect(second.pendingChanges()).toBe(0);
    await second.sync();
    await refuseExchanges(true);
    await insert(second, "second", 1);
    expect(await ids(second)).toEqual(["second"]);
    // The second member's sign-out deletes the second member's copy alone.
    expect(await second.signOut({ discardPending: true })).toMatchObject({
      wiped: true,
      pending: 1,
    });
    await signedIn(true);
    second.close();
    open.splice(open.indexOf(second), 1);

    await refuseExchanges(false);
    await member("user-1");
    const again = await client();
    await until(() => again.status === "offline-ready");
    expect(await ids(again)).toEqual(["first"]);
    expect(await again.sync()).toBe("complete");
    await until(() => again.pendingChanges() === 0);
    // The cloud holds the change: a copy opened after this one's deletion pulls it back.
    expect(await again.signOut()).toMatchObject({ wiped: true, pending: 0 });
    await signedIn(true);
    again.close();
    open.splice(open.indexOf(again), 1);
    const fresh = await client();
    await until(() => fresh.status === "offline-ready");
    await until(async () => (await ids(fresh)).includes("first"));
  });

  it("answers a sign-out whose rounds outlast the deadline with the waiting count, and deletes nothing afterwards (ACCESS-243)", async () => {
    const c = await client({ workerUrl: new URL("./slow-sign-out-worker.ts", import.meta.url) });
    await until(() => c.status === "offline-ready");
    await c.sync();
    await insert(c, "held", 1);
    await holdExchanges(4_000);
    const started = Date.now();
    expect(await c.signOut()).toEqual({ wiped: false, pending: 1 });
    expect(Date.now() - started).toBeLessThan(3_500);
    await holdExchanges(0);
    // The held round ends and sends the change, and the copy stays open.
    await until(() => c.pendingChanges() === 0, 15_000);
    expect(c.status).toBe("offline-ready");
    expect(await ids(c)).toEqual(["held"]);
  });

  it("deletes the copy at the deadline when told to discard waiting changes (ACCESS-243)", async () => {
    const c = await client({ workerUrl: new URL("./slow-sign-out-worker.ts", import.meta.url) });
    await until(() => c.status === "offline-ready");
    await c.sync();
    await insert(c, "dropped", 1);
    await holdExchanges(4_000);
    const started = Date.now();
    expect(await c.signOut({ discardPending: true })).toMatchObject({ wiped: true, pending: 1 });
    expect(Date.now() - started).toBeLessThan(3_500);
    expect(c.status).toBe("online-only");
    await holdExchanges(0);
  });

  it("answers a follower's sign-out at the leader's deadline, and keeps the copy (ACCESS-243)", async () => {
    const slow = new URL("./slow-sign-out-worker.ts", import.meta.url);
    const leader = await client({ workerUrl: slow });
    await until(() => leader.status === "offline-ready");
    const follower = await client({ workerUrl: slow });
    await until(() => follower.status === "offline-ready");
    await leader.sync();
    await insert(follower, "held", 1);
    await until(() => follower.pendingChanges() === 1);
    await holdExchanges(4_000);
    const started = Date.now();
    expect(await follower.signOut()).toEqual({ wiped: false, pending: 1 });
    expect(Date.now() - started).toBeLessThan(3_500);
    await holdExchanges(0);
    await until(() => leader.pendingChanges() === 0, 15_000);
    expect(leader.status).toBe("offline-ready");
    expect(await ids(follower)).toEqual(["held"]);
  });

  it("answers two followers' sign-outs at once with one deletion (ACCESS-243)", async () => {
    const leader = await client();
    await until(() => leader.status === "offline-ready");
    const first = await client();
    const second = await client();
    await until(() => first.status === "offline-ready" && second.status === "offline-ready");
    const answers = await Promise.all([first.signOut(), second.signOut()]);
    expect(answers).toMatchObject([
      { wiped: true, pending: 0 },
      { wiped: true, pending: 0 },
    ]);
    await until(() => [leader, first, second].every((c) => c.status === "online-only"));
  });

  it("signs out of the remembered member's copy with no tab leading it, from a signed-out page (ACCESS-243)", async () => {
    const c = await client();
    await until(() => c.status === "offline-ready");
    await offline(true);
    await insert(c, "waiting", 1);
    c.close();
    open.splice(open.indexOf(c), 1);
    await offline(false);
    await signedIn(false);
    const out = await client();
    expect(out.status).toBe("signed-out");
    // The rounds fail as signed out, so the waiting change keeps the copy.
    expect(await out.signOut()).toEqual({ wiped: false, pending: 1 });
    expect(await out.signOut({ discardPending: true })).toMatchObject({ wiped: true, pending: 1 });
    await signedIn(true);
    expect(out.status).toBe("online-only");
    expect(await rememberedMember("dice")).toBeNull();
    await signedIn(true);
    const fresh = await client();
    await until(() => fresh.status === "offline-ready");
    expect(await ids(fresh)).toEqual([]);
  });

  it("ends the session also when the browser refuses the deletion, and deletes the copy at the next sign-out (ACCESS-243)", async () => {
    const c = await client({
      workerUrl: new URL("./removal-refused-worker.ts", import.meta.url),
    });
    await until(() => c.status === "offline-ready");
    await insert(c, "kept", 1);
    expect(await c.signOut()).toEqual({ wiped: false, pending: 0 });
    expect(c.status).toBe("signed-out");
    expect(await sessionOf()).toBeNull();
    c.close();
    open.splice(open.indexOf(c), 1);
    await signedIn(true);
    // A worker whose browser deletes the pool deletes the same copy.
    const next = await client();
    await until(() => next.status === "offline-ready");
    expect(await next.signOut()).toMatchObject({ wiped: true, pending: 0 });
  });

  it("answers a tab opened with no network from the open copy (SYNC-069)", async () => {
    const leader = await client();
    await until(() => leader.status === "offline-ready");
    await insert(leader, "a", 1);
    expect(await leader.sync()).toBe("complete");
    await offline(true);
    const follower = await client();
    await until(() => follower.status === "offline-ready");
    expect(await ids(follower)).toEqual(["a"]);
    await until(() => follower.pendingChanges() === leader.pendingChanges());
  });

  it("leaves every tab off the copy after a follower's sign-out, and the next open opens it again (ACCESS-243)", async () => {
    const leader = await client();
    await until(() => leader.status === "offline-ready");
    const follower = await client();
    await until(() => follower.status === "offline-ready");
    expect(await follower.signOut()).toMatchObject({ wiped: true, pending: 0 });
    await signedIn(true);
    await until(() => leader.status === "online-only" && follower.status === "online-only");
    // Neither tab opens the copy again on its own; the next page load does.
    const next = await client();
    await until(() => next.status === "offline-ready");
  });

  it("registers its key again when the cloud no longer knows it, and syncs with no other step (ACCESS-245)", async () => {
    const c = await client();
    await until(() => c.status === "offline-ready");
    expect(await c.sync()).toBe("complete");
    await forgetKeys();
    await insert(c, "later", 1);
    expect(await c.sync()).toBe("complete");
    expect(c.status).toBe("offline-ready");
  });

  /** Two tabs of user-1's copy with a change that waits, and user-2's session in the browser. */
  async function copyBesideAnotherSession(): Promise<{ leader: OfflineData; other: OfflineData }> {
    const leader = await client();
    await until(() => leader.status === "offline-ready");
    expect(await leader.sync()).toBe("complete");
    const other = await client();
    await until(() => other.status === "offline-ready");
    await offline(true);
    expect((await insert(leader, "mine", 1)).status).toBe(200);
    await member("user-2");
    return { leader, other };
  }

  /** The copy gets no sync, asks for a sign-in in every tab, and goes on for its own person. */
  async function expectOwnPersonAlone(leader: OfflineData, other: OfflineData): Promise<void> {
    await offline(false);
    expect(await leader.sync()).toBe("signed-out");
    expect(leader.status).toBe("signed-out");
    await until(() => other.status === "signed-out");
    expect(await cloudIds()).toEqual([]);
    expect(leader.pendingChanges()).toBe(1);
    await member("user-1");
    expect(await leader.sync()).toBe("complete");
    await until(() => other.status === "offline-ready");
    expect(await cloudIds()).toEqual(["mine"]);
    expect(leader.pendingChanges()).toBe(0);
  }

  it("works with the session of its own person alone (ACCESS-1266)", async () => {
    const { leader, other } = await copyBesideAnotherSession();
    await expectOwnPersonAlone(leader, other);
  });

  it("registers its key for its own person alone (ACCESS-1266)", async () => {
    const { leader, other } = await copyBesideAnotherSession();
    await forgetKeys();
    await expectOwnPersonAlone(leader, other);
  });

  it("registers its key with an app server from before registrations named the person (ACCESS-245)", async () => {
    await olderAppServer(true);
    const c = await client();
    await until(() => c.status === "offline-ready");
    expect(await c.sync()).toBe("complete");
    await forgetKeys();
    expect((await insert(c, "later", 1)).status).toBe(200);
    expect(await c.sync()).toBe("complete");
    expect(await cloudIds()).toEqual(["later"]);
  });

  it("opens a new member's copy with no network, and registers its key in the first round with the network", async () => {
    // A member this browser has never seen has no key yet.
    await member(`new-${run}`);
    await offline(true);
    // The change notices need the key too. Start them ten seconds after the
    // open, so the round alone registers the key.
    const c = await client({ noticeRandom: 0.99 });
    await until(() => c.status === "offline-ready");
    expect(await c.sync()).toBe("offline");
    expect((await insert(c, "first", 1)).status).toBe(200);
    expect(c.status).toBe("offline-ready");
    const back = Date.now();
    await offline(false);
    expect(await c.sync()).toBe("complete");
    await until(() => c.pendingChanges() === 0);
    // Skip a request that arrived after `back` but before the network was on.
    const after = (await seen(back)).filter((e) => e.online);
    expect(after[0]).toMatchObject({ path: "/apps/dice/api/session/browser-key", answer: 200 });
    expect(after.some((e) => e.path.endsWith("/sync/exchange") && e.answer === 200)).toBe(true);
  });

  it("gives up on a key registration the cloud does not answer, as offline, and registers in a later round", async () => {
    await member(`new-${run}`);
    await holdKeys(5_000);
    const c = await client({ workerUrl: new URL("./slow-cloud-worker.ts", import.meta.url) });
    await until(() => c.status === "offline-ready");
    const started = Date.now();
    expect(await c.sync()).toBe("offline");
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(c.status).toBe("offline-ready");
    await holdKeys(0);
    expect(await c.sync()).toBe("complete");
  });

  it("reports signed-out when the cloud refuses the first round's key registration (ACCESS-240)", async () => {
    await member(`new-${run}`);
    // The registration reaches the cloud after the session ends.
    await holdKeys(1_000);
    const c = await client();
    await signedIn(false);
    await until(() => c.status === "offline-ready");
    expect(await c.sync()).toBe("signed-out");
    expect(c.status).toBe("signed-out");
    await signedIn(true);
    await holdKeys(0);
    expect(await c.sync()).toBe("complete");
    expect(c.status).toBe("offline-ready");
  });

  it("stops syncing and says so when the member's session ends, and syncs again after a sign-in (ACCESS-240)", async () => {
    const c = await client();
    await until(() => c.status === "offline-ready");
    // A sync joins a round under way, so the open's round ends first.
    await c.sync();
    await signedIn(false);
    expect(await c.sync()).toBe("signed-out");
    expect(c.status).toBe("signed-out");
    await signedIn(true);
    expect(await c.sync()).toBe("complete");
    expect(c.status).toBe("offline-ready");
  });

  it("keeps no copy and sends every call to the data proxy when the browser refuses the file system (APP-DEV-134, SYNC-072)", async () => {
    const lockName = "starkeep-offline:dice:user-1";
    const lockTaken = async () => {
      const locks = await navigator.locks.query();
      return [...(locks.held ?? []), ...(locks.pending ?? [])].some((l) => l.name === lockName);
    };
    const proxied = async () =>
      ((await (await fetch("/__stand-in-cloud/proxied")).json()) as { proxied: number }).proxied;
    const c = await client({
      workerUrl: new URL("./storage-refused-worker.ts", import.meta.url),
    });
    // The tab takes the lock, retries the refused pool, and gives the lock up.
    await until(lockTaken);
    await until(async () => !(await lockTaken()));
    expect(c.status).toBe("storage-unavailable");
    const before = await proxied();
    // The stand-in data proxy answers 503; what matters is that the call reached it.
    expect((await insert(c, "online", 1)).status).toBe(503);
    expect(await proxied()).toBe(before + 1);
    expect(c.pendingChanges()).toBe(0);
    expect(await c.sync()).toBe("not-leader");
    expect(await c.signOut()).toMatchObject({ wiped: true, pending: 0 });
  });

  it("says an update is required while the cloud runs a newer sync version, keeps the changes, and sends them after the reload (SYNC-085)", async () => {
    const c = await client();
    await until(() => c.status === "offline-ready");
    await c.sync();
    await cloudSyncVersion(SYNC_PROTOCOL_VERSION + 1);
    try {
      await insert(c, "held", 1);
      expect(await c.sync()).toBe("update-required");
      expect(c.status).toBe("update-required");
      expect(c.pendingChanges()).toBe(1);
      // The reload loads the app's version that matches the cloud; the
      // stand-in returns the cloud to the copy's version instead.
      await cloudSyncVersion(SYNC_PROTOCOL_VERSION);
      c.close();
      open.splice(open.indexOf(c), 1);
      const reloaded = await client();
      await until(() => reloaded.status === "offline-ready");
      await until(() => reloaded.pendingChanges() === 0);
      expect(await ids(reloaded)).toContain("held");
    } finally {
      await cloudSyncVersion(SYNC_PROTOCOL_VERSION);
    }
  });

  it("keeps offline changes across a close, and sends them at the next open with the network back (SYNC-066)", async () => {
    const c = await client();
    await until(() => c.status === "offline-ready");
    await offline(true);
    await insert(c, "kept", 1);
    expect(c.pendingChanges()).toBe(1);
    c.close();
    open.splice(open.indexOf(c), 1);
    await offline(false);
    const again = await client();
    await until(() => again.status === "offline-ready");
    expect(await ids(again)).toEqual(["kept"]);
    // The open's round sends the change without a call from the app.
    await until(() => again.pendingChanges() === 0);
    expect(await again.signOut()).toMatchObject({ wiped: true, pending: 0 });
    await signedIn(true);
    again.close();
    open.splice(open.indexOf(again), 1);
    const fresh = await client();
    await until(() => fresh.status === "offline-ready");
    await until(async () => (await ids(fresh)).includes("kept"));
  });

  it("gets the rows back from the cloud after the browser clears the copy (SYNC-071)", async () => {
    const c = await client();
    await until(() => c.status === "offline-ready");
    await insert(c, "synced", 1);
    expect(await c.sync()).toBe("complete");
    await until(() => c.pendingChanges() === 0);
    c.close();
    open.splice(open.indexOf(c), 1);
    // The browser deletes the app's stored data, as under storage pressure.
    // The closed worker releases its file handles after a moment.
    const root = await navigator.storage.getDirectory();
    await until(() =>
      root.removeEntry("starkeep", { recursive: true }).then(
        () => true,
        () => false,
      ),
    );
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.deleteDatabase("starkeep-offline");
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
    const again = await client();
    await until(() => again.status === "offline-ready");
    await until(async () => (await ids(again)).includes("synced"));
  });

  it("reports whether the browser agreed to keep the copy (APP-DEV-135)", async () => {
    const storage = navigator.storage as StorageManager & { persist: () => Promise<boolean> };
    try {
      for (const agreed of [true, false]) {
        let asked = 0;
        storage.persist = async () => {
          asked++;
          return agreed;
        };
        const c = await client();
        await until(() => asked === 1 && c.status === "offline-ready");
        expect(c.persisted).toBe(agreed);
        c.close();
        open.splice(open.indexOf(c), 1);
      }
    } finally {
      // The browser's own answer, from the prototype.
      delete (storage as { persist?: unknown }).persist;
    }
  });

  it("lets the next client open the copy after one closed while it was opening", async () => {
    const lockHeld = async () =>
      ((await navigator.locks.query()).held ?? []).some(
        (l) => l.name === "starkeep-offline:dice:user-1",
      );
    // The pool opens a second after the worker starts, so a close 300 ms
    // after the lock lands while the leader waits for its worker's open.
    const first = await client({ workerUrl: new URL("./slow-open-worker.ts", import.meta.url) });
    await until(lockHeld);
    await new Promise((r) => setTimeout(r, 300));
    first.close();
    open.splice(open.indexOf(first), 1);
    const next = await client();
    await until(() => next.status === "offline-ready");
    expect(first.status).toBe("online-only");
  });

  it("sends a call the copy does not answer to the data proxy with its body unread, as an upload", async () => {
    const proxied: Array<{ url: string; unread: boolean }> = [];
    const c = await client({
      fetch: async (input, init) => {
        const url = String(input);
        if (!url.includes("/api/local-data/")) return fetch(input, init);
        const body = init?.body;
        proxied.push({ url, unread: body instanceof ReadableStream && !body.locked });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    await until(() => c.status === "offline-ready");
    const bytes = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0xff, 0xd8, 0xff]));
        controller.close();
      },
    });
    const res = await c.fetch("data/files?type=image/jpeg", { method: "POST", body: bytes });
    expect(res.status).toBe(200);
    expect(proxied).toEqual([
      { url: "/apps/dice/api/local-data/data/files?type=image/jpeg", unread: true },
    ]);
  });

  it("has a visible follower tell the leader so every round, so a hidden leader keeps syncing (SYNC-068)", async () => {
    // The leader runs rounds only while it heard of a visible tab within a
    // round. A tab opened in front of the leader's tab fires no visibility
    // change, so only a repeated message keeps the leader's rounds going.
    const leader = await client({ roundEveryMs: 400 });
    await until(() => leader.status === "offline-ready");
    const follower = await client({ roundEveryMs: 400 });
    await until(() => follower.status === "offline-ready");
    const tabs = new BroadcastChannel("starkeep-offline:dice:user-1");
    let heard = 0;
    tabs.onmessage = (event: MessageEvent<{ kind?: string }>) => {
      if (event.data.kind === "visible") heard++;
    };
    try {
      await until(() => heard >= 2, 2_000);
    } finally {
      tabs.close();
    }
  });

  /** A round whose exchange the cloud holds past the worker's half-second limit. */
  async function exchangeTimesOut(workerUrl: URL): Promise<void> {
    const c = await client({ workerUrl });
    await until(() => c.status === "offline-ready");
    expect(await c.sync()).toBe("complete");
    await insert(c, "held", 1);
    // A network that drops mid-request answers nothing; the round must end.
    await holdExchanges(5_000);
    const started = Date.now();
    expect(await c.sync()).toBe("offline");
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(c.pendingChanges()).toBe(1);
    await holdExchanges(0);
    expect(await c.sync()).toBe("complete");
    await until(() => c.pendingChanges() === 0);
  }

  it("gives up on an exchange the cloud does not answer, and keeps the change for the next round", async () => {
    await exchangeTimesOut(new URL("./slow-cloud-worker.ts", import.meta.url));
  });

  it("reports an exchange the cloud does not answer as offline in an engine that rejects it with an error of its own", async () => {
    await exchangeTimesOut(new URL("./slow-cloud-own-abort-error-worker.ts", import.meta.url));
  });

  it("answers a call the worker had not answered when the client closes, from the data proxy", async () => {
    const c = await client();
    await until(() => c.status === "offline-ready");
    const call = c.fetch("app-data/db/scores?select=id");
    // The call reaches the worker after a few microtasks; the worker's
    // answer needs a message, which no microtask delivers.
    for (let i = 0; i < 10; i++) await Promise.resolve();
    c.close();
    open.splice(open.indexOf(c), 1);
    const answered = await Promise.race([
      call,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 3_000)),
    ]);
    // The stand-in data proxy answers 503.
    expect(answered?.status).toBe(503);
  });

  it("posts nothing to the other tabs after a leader closes with another tab's call waiting on its worker", async () => {
    const leader = await client();
    await until(() => leader.status === "offline-ready");
    const follower = await client();
    await until(() => follower.status === "offline-ready");
    const errors: unknown[] = [];
    const onRejection = (event: PromiseRejectionEvent) => {
      errors.push(event.reason);
      event.preventDefault();
    };
    window.addEventListener("unhandledrejection", onRejection);
    // A channel opened after the leader's hears the follower's call just
    // after the leader handed it to its worker, so the leader closes while
    // the worker holds the call.
    const tabs = new BroadcastChannel("starkeep-offline:dice:user-1");
    tabs.onmessage = (event: MessageEvent<{ kind?: string }>) => {
      if (event.data.kind === "request") leader.close();
    };
    try {
      const res = await follower.fetch("app-data/db/scores?select=id");
      // The new leader's copy, or the stand-in data proxy's 503.
      expect([200, 503]).toContain(res.status);
      await new Promise((r) => setTimeout(r, 100));
      expect(errors).toEqual([]);
    } finally {
      tabs.close();
      window.removeEventListener("unhandledrejection", onRejection);
    }
    open.splice(open.indexOf(leader), 1);
  });

  it("opens the last member's copy when the page loads with no network (SYNC-064)", async () => {
    const c = await client();
    await until(() => c.status === "offline-ready");
    await insert(c, "kept", 1);
    // A round under way when the write lands misses it; the next one sends it.
    await until(async () => (await c.sync()) === "complete" && c.pendingChanges() === 0);
    expect((await rememberedMember("dice"))?.userId).toBe("user-1");
    c.close();
    open.splice(open.indexOf(c), 1);
    await offline(true);
    const again = await client({ fetch: noNetwork });
    await until(() => again.status === "offline-ready");
    expect(await ids(again)).toEqual(["kept"]);
    expect((await insert(again, "offline", 2)).status).toBe(200);
    expect(await ids(again)).toEqual(["kept", "offline"]);
    expect(again.pendingChanges()).toBe(1);
  });

  it("stays online-only with no network when the browser remembers no member", async () => {
    await forgetRemembered();
    const c = await client({ fetch: noNetwork });
    expect(c.status).toBe("online-only");
  });

  it("remembers the last member the probe named, and forgets the member only at that member's sign-out", async () => {
    const first = await client();
    await until(() => first.status === "offline-ready");
    expect((await rememberedMember("dice"))?.userId).toBe("user-1");
    await member("user-2");
    const second = await client();
    await until(() => second.status === "offline-ready");
    expect(await rememberedMember("dice")).toMatchObject({
      userId: "user-2",
      manifest: { id: "dice", name: "Dice", infraRequirements: { offline: { replica: true } } },
      basePath: "/apps/dice",
      proxyPath: "api/local-data",
      workerUrl: workerUrl.href,
    });
    // The first member's sign-out leaves the second member remembered.
    expect(await first.signOut()).toMatchObject({ wiped: true, pending: 0 });
    expect(await sessionOf()).toBe("user-2");
    expect((await rememberedMember("dice"))?.userId).toBe("user-2");
    expect(await second.signOut()).toMatchObject({ wiped: true, pending: 0 });
    expect(await rememberedMember("dice")).toBeNull();
  });

  it("refuses a manifest that does not ask for an offline copy, before it touches any storage (APP-DEV-138)", async () => {
    const plain = {
      ...DICE_MANIFEST,
      id: "plain",
      infraRequirements: {
        appSpecificSyncable: DICE_MANIFEST.infraRequirements.appSpecificSyncable,
      },
    };
    await expect(
      openOfflineData({
        manifest: plain,
        basePath: "/apps/plain",
        proxyPath: "api/local-data",
        workerUrl,
      }),
    ).rejects.toThrow("plain's manifest does not set infraRequirements.offline.replica.");
    const root = await navigator.storage.getDirectory();
    const starkeep = await root.getDirectoryHandle("starkeep").catch(() => null);
    expect(await starkeep?.getDirectoryHandle("plain").catch(() => null)).toBeFalsy();
    expect(await withStore("readonly", (s) => s.get("plain:user-1"))).toBeUndefined();
    expect(await rememberedMember("plain")).toBeNull();
  });

  it("stays online-only for a member who is not signed in, in a browser that remembers no member", async () => {
    await forgetRemembered();
    await signedIn(false);
    const c = await client();
    expect(c.status).toBe("online-only");
  });

  it("reports signed-out when the session ended and the browser holds the member's copy, sends calls online, and keeps the copy (APP-DEV-140)", async () => {
    const proxied = async () =>
      ((await (await fetch("/__stand-in-cloud/proxied")).json()) as { proxied: number }).proxied;
    const c = await client();
    await until(() => c.status === "offline-ready");
    await offline(true);
    await insert(c, "waiting", 1);
    c.close();
    open.splice(open.indexOf(c), 1);
    await offline(false);
    await signedIn(false);
    const out = await client();
    expect(out.status).toBe("signed-out");
    const before = await proxied();
    // The stand-in data proxy answers 503; what matters is that the call reached it.
    expect((await insert(out, "online", 2)).status).toBe(503);
    expect(await proxied()).toBe(before + 1);
    expect(await out.sync()).toBe("not-leader");
    out.close();
    open.splice(open.indexOf(out), 1);
    await signedIn(true);
    const back = await client();
    await until(() => back.status === "offline-ready");
    expect(await ids(back)).toContain("waiting");
  });
});

describe("the common-record routes from the copy", () => {
  async function seeded(): Promise<string> {
    const res = await fetch("/__stand-in-cloud/record", { method: "POST" });
    return ((await res.json()) as { id: string }).id;
  }

  async function inCloud(recordId: string): Promise<{ deleted: boolean; labels: string[] }> {
    const res = await fetch(`/__stand-in-cloud/record?id=${recordId}`);
    return (await res.json()) as { deleted: boolean; labels: string[] };
  }

  async function proxied(): Promise<number> {
    return ((await (await fetch("/__stand-in-cloud/proxied")).json()) as { proxied: number })
      .proxied;
  }

  const post = (c: OfflineData, path: string, body: unknown) =>
    c.fetch(path, { method: "POST", body: JSON.stringify(body) });

  it("reads a common record offline, labels it, and ships the label to the cloud", async () => {
    const recordId = await seeded();
    const c = await client();
    await until(() => c.status === "offline-ready");
    expect(await c.sync()).toBe("complete");
    await offline(true);

    const one = await c.fetch(`data/records/${recordId}`);
    expect(one.status).toBe(200);
    expect(((await one.json()) as { record: { id: string } }).record.id).toBe(recordId);
    const list = await c.fetch(
      `data/records?where=${encodeURIComponent(JSON.stringify({ id: recordId }))}`,
    );
    expect(((await list.json()) as { records: unknown[] }).records).toMatchObject([
      { id: recordId, availability: { state: "absent" }, path: null },
    ]);

    const label = await post(c, "data/labels", {
      labels: [{ recordId, key: "faces", value: "Ann" }],
    });
    expect(label.status).toBe(200);
    const meta = await post(c, `data/records/${recordId}/metadata`, {
      typeId: "image/jpeg",
      metadata: { width: 640 },
    });
    expect(meta.status).toBe(200);
    const read = await c.fetch(`data/records/${recordId}/metadata/image`);
    expect(((await read.json()) as { metadata: { width: number } }).metadata.width).toBe(640);
    expect(c.pendingChanges()).toBe(2);

    await offline(false);
    expect(await c.sync()).toBe("complete");
    expect((await inCloud(recordId)).labels).toEqual(["faces=Ann"]);
  });

  it("[SHARED-545] answers what changed, and counts no change of its own as waiting", async () => {
    const c = await client();
    await until(() => c.status === "offline-ready");
    expect(await c.sync()).toBe("complete");
    const ask = async (since: string | null) => {
      const res = await post(c, "data/records/changes", { since, limit: 500 });
      expect(res.status).toBe(200);
      return (await res.json()) as { records: Array<{ id: string }>; next: string };
    };
    const { next } = await ask(null);
    const recordId = await seeded();
    expect(await c.sync()).toBe("complete");
    expect((await ask(next)).records.map((r) => r.id)).toContain(recordId);
    expect(c.pendingChanges()).toBe(0);
  });

  it("refuses a label key the app did not declare, without queueing it", async () => {
    const recordId = await seeded();
    const c = await client();
    await until(() => c.status === "offline-ready");
    expect(await c.sync()).toBe("complete");
    const res = await post(c, "data/labels", { labels: [{ recordId, key: "tags", value: "x" }] });
    expect(res.status).toBe(400);
    expect(c.pendingChanges()).toBe(0);
  });

  it("checks a write against the install's access, not the manifest the app bundles (ACCESS-251)", async () => {
    const recordId = await seeded();
    // The app's bundled manifest declares "faces"; the install has not granted it yet.
    await installedAccess({ grants: DICE_INSTALLED_ACCESS.grants, labelKeys: [] });
    const c = await client();
    await until(() => c.status === "offline-ready");
    expect(await c.sync()).toBe("complete");
    const res = await post(c, "data/labels", {
      labels: [{ recordId, key: "faces", value: "Ann" }],
    });
    expect(res.status).toBe(400);
    expect(c.pendingChanges()).toBe(0);
    // The other channel's writes still reach the cloud.
    expect((await insert(c, "row", 1)).status).toBe(200);
    expect(await c.sync()).toBe("complete");
    await until(() => c.pendingChanges() === 0);
  });

  it("sends common-record calls to the data proxy until it knows the install's access (ACCESS-252)", async () => {
    await installedAccess(null);
    const c = await client();
    await until(() => c.status === "offline-ready");
    const before = await proxied();
    const res = await post(c, "data/labels", { labels: [{ recordId: "r1", key: "faces" }] });
    expect(res.status).toBe(503);
    expect(await proxied()).toBe(before + 1);
    expect(c.pendingChanges()).toBe(0);
    // The app's own rows still answer from the copy.
    expect((await insert(c, "row", 1)).status).toBe(200);
    expect(await proxied()).toBe(before + 1);
  });

  it("keeps the access it learned for an open whose probe answers none (ACCESS-252)", async () => {
    const recordId = await seeded();
    const first = await client();
    await until(() => first.status === "offline-ready");
    expect(await first.sync()).toBe("complete");
    first.close();
    open.splice(open.indexOf(first), 1);
    await installedAccess(null);
    const c = await client();
    await until(() => c.status === "offline-ready");
    const res = await post(c, "data/labels", {
      labels: [{ recordId, key: "faces", value: "Ann" }],
    });
    expect(res.status).toBe(200);
  });

  it("refuses later writes the narrowed access forbids, and keeps the queued ones (ACCESS-253)", async () => {
    const recordId = await seeded();
    const c = await client({ accessRefreshMs: 0 });
    await until(() => c.status === "offline-ready");
    expect(await c.sync()).toBe("complete");
    await offline(true);
    const queued = await post(c, "data/labels", {
      labels: [{ recordId, key: "faces", value: "Ann" }],
    });
    expect(queued.status).toBe(200);
    await installedAccess({ grants: DICE_INSTALLED_ACCESS.grants, labelKeys: [] });
    // The round asks the probe first; the exchange itself fails offline.
    await c.sync();
    const later = await post(c, "data/labels", {
      labels: [{ recordId, key: "faces", value: "Bo" }],
    });
    expect(later.status).toBe(400);
    expect(c.pendingChanges()).toBe(1);
    const where = encodeURIComponent(JSON.stringify({ id: recordId }));
    const list = (await (await c.fetch(`data/records?where=${where}&include=labels`)).json()) as {
      records: Array<{ labels: Array<{ key: string; value: string }> }>;
    };
    expect(list.records[0]!.labels.map((l) => `${l.key}=${l.value}`)).toEqual(["faces=Ann"]);
  });

  it("tells every tab the cloud refused the copy's changes, not that the member signed out (ACCESS-253)", async () => {
    const recordId = await seeded();
    const c = await client();
    await until(() => c.status === "offline-ready");
    const other = await client();
    await until(() => other.status === "offline-ready");
    expect(await c.sync()).toBe("complete");
    await refuseLabels(true);
    const label = await post(c, "data/labels", {
      labels: [{ recordId, key: "faces", value: "Ann" }],
    });
    expect(label.status).toBe(200);
    expect(await c.sync()).toBe("refused");
    expect(c.status).toBe("refused");
    await until(() => other.status === "refused");
    // The change waits in the copy, which still answers both tabs.
    expect(c.pendingChanges()).toBe(1);
    expect((await insert(other, "row", 1)).status).toBe(200);
    await refuseLabels(false);
    expect(await c.sync()).toBe("complete");
    expect(c.status).toBe("offline-ready");
    await until(() => other.status === "offline-ready");
    expect((await inCloud(recordId)).labels).toEqual(["faces=Ann"]);
    other.close();
    open.splice(open.indexOf(other), 1);
  });

  it("keeps the app's own rows in step for a member without common data, and reports no refusal (ACCESS-1250)", async () => {
    await commonData(false);
    const c = await client();
    await until(() => c.status === "offline-ready");
    // A change made during the open's round would stay counted until the next one.
    expect(await c.sync()).toBe("complete");
    await offline(true);
    expect((await insert(c, "row", 1)).status).toBe(200);
    await offline(false);
    expect(await c.sync()).toBe("complete");
    expect(c.status).toBe("offline-ready");
    expect(c.pendingChanges()).toBe(0);
    expect(await cloudIds()).toEqual(["row"]);
    expect(await c.signOut()).toMatchObject({ wiped: true, pending: 0 });
  });

  it("brings common records once the member gets common data (ACCESS-1250)", async () => {
    await commonData(false);
    const recordId = await seeded();
    const c = await client();
    await until(() => c.status === "offline-ready");
    expect(await c.sync()).toBe("complete");
    expect((await c.fetch(`data/records/${recordId}`)).status).toBe(404);
    await commonData(true);
    expect(await c.sync()).toBe("complete");
    expect((await c.fetch(`data/records/${recordId}`)).status).toBe(200);
  });

  it("asks for no common record for an app whose access names none (ACCESS-1250)", async () => {
    await commonData(false);
    await installedAccess({ grants: [], labelKeys: [] });
    const since = Date.now();
    const c = await client();
    await until(() => c.status === "offline-ready");
    expect(await c.sync()).toBe("complete");
    expect((await insert(c, "row", 1)).status).toBe(200);
    expect(await c.sync()).toBe("complete");
    expect(c.pendingChanges()).toBe(0);
    const exchanges = (await seen(since)).filter((e) => e.path.endsWith("/sync/exchange"));
    expect(exchanges.length).toBeGreaterThan(0);
    expect(exchanges.filter((e) => e.channel === "starkeep-drive")).toEqual([]);
  });

  it("reports a refusal while a common record's change waits for a member who lost common data, and sends the app's rows (ACCESS-512)", async () => {
    const recordId = await seeded();
    const c = await client();
    await until(() => c.status === "offline-ready");
    expect(await c.sync()).toBe("complete");
    await offline(true);
    const label = await post(c, "data/labels", {
      labels: [{ recordId, key: "faces", value: "Ann" }],
    });
    expect(label.status).toBe(200);
    expect((await insert(c, "row", 1)).status).toBe(200);
    expect(c.pendingChanges()).toBe(2);
    await commonData(false);
    await offline(false);
    expect(await c.sync()).toBe("refused");
    expect(c.status).toBe("refused");
    expect(await cloudIds()).toEqual(["row"]);
    expect(c.pendingChanges()).toBe(1);
    expect(await c.signOut()).toEqual({ wiped: false, pending: 1 });
    await commonData(true);
    expect(await c.sync()).toBe("complete");
    expect(c.status).toBe("offline-ready");
    expect(c.pendingChanges()).toBe(0);
    expect((await inCloud(recordId)).labels).toEqual(["faces=Ann"]);
  });

  it("keeps an offline change while the account may not use the app, and sends it once the app is back, with no call from the app (ACCESS-269)", async () => {
    const c = await client({ roundEveryMs: 500 });
    await until(() => c.status === "offline-ready");
    expect(await c.sync()).toBe("complete");
    await offline(true);
    expect((await insert(c, "row", 1)).status).toBe(200);
    await accountApps([]);
    await offline(false);
    await until(() => c.status === "refused");
    // The copy keeps the change through another refused round, and answers it.
    expect(await c.sync()).toBe("refused");
    expect(c.pendingChanges()).toBe(1);
    expect(await ids(c)).toEqual(["row"]);
    expect(await cloudIds()).toEqual([]);
    await accountApps("all");
    await until(() => c.status === "offline-ready" && c.pendingChanges() === 0);
    expect(await cloudIds()).toEqual(["row"]);
  });

  it("shows a record another device added within a round, with no call from the app (SYNC-068)", async () => {
    const c = await client({ roundEveryMs: 500 });
    await until(() => c.status === "offline-ready");
    // The open's round is done, so only a later round can bring the record.
    expect(await c.sync()).toBe("complete");
    const recordId = await seeded();
    await until(async () => (await c.fetch(`data/records/${recordId}`)).status === 200, 5_000);
  });

  it("deletes a common record offline and the cloud takes the delete", async () => {
    const recordId = await seeded();
    const c = await client();
    await until(() => c.status === "offline-ready");
    expect(await c.sync()).toBe("complete");
    const res = await c.fetch(`data/records/${recordId}`, { method: "DELETE" });
    expect(res.status).toBe(200);
    expect((await c.fetch(`data/records/${recordId}`)).status).toBe(404);
    expect(await c.sync()).toBe("complete");
    expect((await inCloud(recordId)).deleted).toBe(true);
  });
});
