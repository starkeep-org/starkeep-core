/**
 * Two browser tabs with two versions of one app: the tab that holds the offline
 * copy runs the older one. The older version's tab is a browser tab of its own,
 * with its own page, and the test's page is the other one.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openOfflineData, type OfflineData } from "../../src/browser/client.js";
import { TODO, TODO_WITH_DUE_DATES } from "./fixture.js";
import "./tab.js";

const workerUrl = new URL("../../src/browser/worker.ts", import.meta.url).href;
const slowWorkerUrl = new URL("./slow-open-worker.ts", import.meta.url).href;
const clients: OfflineData[] = [];
const tabs: Window[] = [];
/** Unique to each test, because one stand-in cloud serves every engine. */
let run = "";

async function until(check: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Open one version of the app in `page`, which is this page or another tab. */
async function openIn(
  page: Pick<Window, "openOfflineData">,
  manifest: typeof TODO,
  worker = workerUrl,
): Promise<OfflineData> {
  const data = await page.openOfflineData!({
    manifest,
    basePath: "/apps/todo",
    proxyPath: "api/local-data",
    workerUrl: worker,
  });
  clients.push(data);
  return data;
}

async function newTab(): Promise<Window> {
  const tab = window.open("/apps/todo/tab");
  if (!tab) throw new Error("the browser opened no tab");
  tabs.push(tab);
  await until(() => tab.openOfflineData !== undefined);
  return tab;
}

const ready = (c: OfflineData) => until(() => c.status === "offline-ready");

const send = (c: OfflineData, method: string, body: unknown) =>
  c.fetch("app-data/db/tasks", { method, body: JSON.stringify(body) });
const add = (c: OfflineData, name: string, fields: Record<string, unknown>) =>
  send(c, "POST", { row: { id: `${run}-${name}`, ...fields } });
const change = (c: OfflineData, name: string, patch: Record<string, unknown>) =>
  send(c, "PATCH", { where: { id: `${run}-${name}` }, patch });

async function tasks(c: OfflineData, select: string): Promise<unknown> {
  const where = encodeURIComponent(JSON.stringify({ id: { prefix: `${run}-` } }));
  const res = await c.fetch(`app-data/db/tasks?select=${select}&order=title.asc&where=${where}`);
  return ((await res.json()) as { rows?: unknown }).rows;
}

async function cloudTasks(): Promise<Array<Record<string, unknown>>> {
  const res = await fetch("/__stand-in-cloud/tasks");
  const all = ((await res.json()) as { tasks: Array<Record<string, unknown>> }).tasks;
  return all.filter(({ id }) => String(id).startsWith(`${run}-`));
}

beforeEach(() => {
  run = crypto.randomUUID().slice(0, 8);
});

afterEach(async () => {
  await clients.find((c) => c.status === "offline-ready")?.signOut({ discardPending: true });
  await fetch("/__stand-in-cloud/signed-in", {
    method: "POST",
    body: JSON.stringify({ signedIn: true }),
  });
  for (const c of clients.splice(0)) c.close();
  for (const tab of tabs.splice(0)) tab.close();
});

describe("two versions of an app in one browser", () => {
  it("[SYNC-749] saves a new field in the second tab while the first tab runs the older version", async () => {
    const first = await openIn(await newTab(), TODO);
    await ready(first);
    expect((await add(first, "milk", { title: "Buy milk" })).status).toBe(200);
    expect((await change(first, "milk", { due: "2027-01-08" })).status).toBe(400);

    const second = await openIn(window, TODO_WITH_DUE_DATES);
    await ready(second);
    expect(await tasks(second, "title,due")).toEqual([{ title: "Buy milk", due: null }]);
    expect((await change(second, "milk", { due: "2027-01-08" })).status).toBe(200);
    expect(await tasks(second, "title,due")).toEqual([{ title: "Buy milk", due: "2027-01-08" }]);

    expect(await tasks(first, "title")).toEqual([{ title: "Buy milk" }]);
    expect((await change(first, "milk", { title: "Buy oat milk" })).status).toBe(200);
    expect((await add(first, "call", { title: "Call Alex" })).status).toBe(200);
    expect(await tasks(second, "title,due")).toEqual([
      { title: "Buy oat milk", due: "2027-01-08" },
      { title: "Call Alex", due: null },
    ]);
    // The first tab still holds the copy, so its rounds bring the due date to the cloud.
    expect(await second.sync()).toBe("not-leader");
    // A sync during a round answers with that round, which can miss the last writes.
    await until(async () => (await first.sync()) === "complete" && first.pendingChanges() === 0);
    expect(await cloudTasks()).toContainEqual(
      expect.objectContaining({ title: "Buy oat milk", due: "2027-01-08" }),
    );
  });

  it("shows a task that waited for the new field without a call from the app", async () => {
    const older = await openIn(window, TODO);
    await ready(older);
    await fetch("/__stand-in-cloud/tasks", {
      method: "POST",
      body: JSON.stringify({ id: `${run}-call`, title: "Call Alex", due: "2027-01-08" }),
    });
    // The round at the open can end before the task is in the cloud.
    await until(async () => (await older.sync()) === "partial");
    expect(await tasks(older, "title")).toEqual([]);

    const newer = await openIn(window, TODO_WITH_DUE_DATES);
    await ready(newer);
    // A timed round comes after a minute, and the wait here ends before it.
    await until(async () => ((await tasks(newer, "title,due")) as unknown[]).length === 1);
    expect(await tasks(newer, "title,due")).toEqual([{ title: "Call Alex", due: "2027-01-08" }]);
  });

  it("saves a new field from a tab that opened while the copy was still opening", async () => {
    const older = await openIn(window, TODO, slowWorkerUrl);
    const newer = await openIn(window, TODO_WITH_DUE_DATES);
    expect(older.status).toBe("online-only");
    await ready(newer);
    expect((await add(newer, "milk", { title: "Buy milk", due: "2027-01-08" })).status).toBe(200);
    expect(await newer.sync()).toBe("not-leader");
  });

  it("keeps the new field when a tab with the older version takes the copy over", async () => {
    const closing = await openIn(window, TODO_WITH_DUE_DATES);
    await ready(closing);
    const older = await openIn(window, TODO);
    const newer = await openIn(window, TODO_WITH_DUE_DATES);
    await ready(older);
    await ready(newer);
    closing.close();
    await until(async () => (await older.sync()) !== "not-leader");
    expect((await add(newer, "milk", { title: "Buy milk", due: "2027-01-08" })).status).toBe(200);
    expect(await tasks(newer, "title,due")).toEqual([{ title: "Buy milk", due: "2027-01-08" }]);
  });
});
