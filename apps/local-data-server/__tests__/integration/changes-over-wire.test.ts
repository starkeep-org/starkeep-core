/**
 * "Every change since this value", asked by an open page on one computer while
 * another computer sends old changes late.
 *
 * Two real local data servers share one fake cloud. The slow one keeps its
 * changes until a test syncs it, so they arrive below changes the page already
 * has. The page never reloads: it only asks with the value it holds.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  startFakeCloud,
  startLocalDataServer,
  type FakeCloud,
  type LocalDataServer,
} from "@starkeep/testkit";
import {
  builtinAppCreds,
  createRecordWithBytes,
  installApp,
  testAppManifest,
  type InstalledApp,
} from "../helpers.js";

interface Computer {
  server: LocalDataServer;
  drive: InstalledApp;
  photos: InstalledApp;
}

let cloud: FakeCloud;
let here: Computer;
let slow: Computer;

async function startComputer(): Promise<Computer> {
  const server = await startLocalDataServer({
    // Only `sync` moves anything.
    config: { apiGatewayUrl: cloud.url, pullIntervalMs: 600_000, pushDebounceMs: 600_000 },
  });
  return {
    server,
    drive: await builtinAppCreds(server, "starkeep-drive"),
    photos: await installApp(server, testAppManifest()),
  };
}

async function sync(...computers: Computer[]): Promise<void> {
  for (const { drive } of computers) {
    for (let round = 0; round < 10; round++) {
      const res = await drive.fetch("/sync/now", { method: "POST" });
      expect(res.status).toBe(200);
      const { applied, shipped } = (await res.json()) as { applied: number; shipped: number };
      if (!applied && !shipped) break;
    }
  }
}

const json = (body: unknown) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

interface Answer {
  records: Array<{ id: string }>;
  deleted: string[];
  hasMore: boolean;
  next: string;
}

async function ask(app: InstalledApp, body: Record<string, unknown>): Promise<Answer> {
  const res = await app.fetch("/data/records/changes", json(body));
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as Answer;
}

/** A page that read its list once and then only asks what changed. */
async function openPage(app: InstalledApp, limit = 100) {
  let { next } = await ask(app, { since: null });
  const list = await app.fetch("/data/records?limit=500");
  const shown = new Set(
    ((await list.json()) as { records: Array<{ id: string }> }).records.map((r) => r.id),
  );
  return {
    shown,
    /** Asks until nothing more waits, and returns the size of each answer. */
    async check(): Promise<number[]> {
      const sizes: number[] = [];
      for (let more = true; more; ) {
        const answer = await ask(app, { since: next, limit });
        for (const { id } of answer.records) shown.add(id);
        for (const id of answer.deleted) shown.delete(id);
        sizes.push(answer.records.length + answer.deleted.length);
        next = answer.next;
        more = answer.hasMore;
      }
      return sizes;
    },
    value: () => next,
  };
}

let photoCount = 0;
async function takePhoto(on: Computer): Promise<string> {
  const n = ++photoCount;
  const { record } = await createRecordWithBytes(on.photos, {
    bytes: `photo-${n}`,
    fileName: `photo-${n}.jpg`,
  });
  return record.id;
}

async function remove(on: Computer, id: string): Promise<void> {
  const res = await on.photos.fetch(`/data/records/${id}`, { method: "DELETE" });
  expect(res.status, await res.text()).toBe(200);
}

/** An automatic write: an app records what it measured in the file. */
async function measure(on: Computer, id: string): Promise<void> {
  const write = json({ typeId: "image/jpeg", metadata: { width: 1280, height: 960 } });
  const res = await on.photos.fetch(`/data/records/${id}/metadata`, write);
  expect(res.status, await res.text()).toBe(200);
}

async function restore(on: Computer, id: string): Promise<void> {
  const res = await on.drive.fetch(`/data/records/${id}/restore`, json({}));
  expect(res.status, await res.text()).toBe(200);
}

/** Whether each computer lists the photo, and whether the cloud holds it as live. */
async function listed(id: string): Promise<boolean[]> {
  const answers: boolean[] = [];
  for (const { photos } of [here, slow]) {
    const { records } = (await (await photos.fetch("/data/records?limit=500")).json()) as Answer;
    answers.push(records.some((r) => r.id === id));
  }
  const row = cloud.db
    .prepare("SELECT deleted_at FROM common_data_records WHERE id = ?")
    .get(id) as { deleted_at: string | null };
  return [...answers, row.deleted_at === null];
}

beforeAll(async () => {
  cloud = await startFakeCloud();
  here = await startComputer();
  slow = await startComputer();
}, 60_000);

afterAll(async () => {
  await here?.server.stop();
  await slow?.server.stop();
  await cloud?.close();
});

beforeEach(async () => {
  await sync(slow, here, slow);
});

describe("an open page and a slow device", () => {
  it("[SHARED-540] shows photos that the slow device sends after a newer change", async () => {
    const page = await openPage(here.photos);
    const late = [await takePhoto(slow), await takePhoto(slow), await takePhoto(slow)];
    const newer = await takePhoto(here);
    await page.check();
    expect(page.shown).toContain(newer);

    await sync(slow, here);
    await page.check();
    for (const id of late) expect(page.shown).toContain(id);
  });

  it("[SHARED-541] drops a photo whose deletion the slow device sends late", async () => {
    const photo = await takePhoto(here);
    await sync(here, slow);
    const page = await openPage(here.photos);
    expect(page.shown).toContain(photo);

    await remove(slow, photo);
    await takePhoto(here);
    await page.check();
    expect(page.shown).toContain(photo);

    await sync(slow, here);
    await page.check();
    expect(page.shown).not.toContain(photo);
  });

  it("shows a photo again after the slow device's late restore", async () => {
    const photo = await takePhoto(here);
    await remove(here, photo);
    await sync(here, slow);
    const page = await openPage(here.photos);
    expect(page.shown).not.toContain(photo);

    const restored = await slow.drive.fetch(`/data/records/${photo}/restore`, json({}));
    expect(restored.status, await restored.text()).toBe(200);
    await takePhoto(here);
    await page.check();

    await sync(slow, here);
    await page.check();
    expect(page.shown).toContain(photo);
  });

  it("[SHARED-542] hears of every late photo once when the answers are short", async () => {
    const page = await openPage(here.photos, 2);
    const late: string[] = [];
    for (let i = 0; i < 5; i++) late.push(await takePhoto(slow));
    await takePhoto(here);
    await page.check();

    await sync(slow, here);
    expect(await page.check()).toEqual([2, 2, 1]);
    for (const id of late) expect(page.shown).toContain(id);
    expect(await page.check()).toEqual([0]);
  });

  it("hears of a device that never wrote before", async () => {
    const page = await openPage(here.photos);
    const added = await startComputer();
    try {
      const first = await takePhoto(added);
      await takePhoto(here);
      await page.check();
      await sync(added, here);
      await page.check();
      expect(page.shown).toContain(first);
    } finally {
      await added.server.stop();
    }
  });

  it("[SHARED-544] says nothing about files the app may not read", async () => {
    const page = await openPage(here.photos);
    const before = page.value();
    await createRecordWithBytes(here.drive, {
      type: "document/pdf",
      contentType: "application/pdf",
      bytes: "a document",
      fileName: "a.pdf",
    });
    expect(await page.check()).toEqual([0]);
    expect(page.value()).toBe(before);

    // The same computer also adds a photo, so its changes hold both.
    const photo = await takePhoto(here);
    const answer = await ask(here.photos, { since: before });
    expect(answer.records.map((r) => r.id)).toEqual([photo]);
  });
});

describe("a deletion and measurements from a computer that had not heard of it", () => {
  it("[SYNC-550] keeps the deletion that syncs after the measurements", async () => {
    const photo = await takePhoto(slow);
    await sync(slow, here);

    await remove(slow, photo);
    await measure(here, photo);
    await sync(here, slow, here);

    expect(await listed(photo)).toEqual([false, false, false]);
  });

  it("[SYNC-551] keeps the deletion that synced before the measurements", async () => {
    const photo = await takePhoto(here);
    await sync(here, slow);

    await remove(here, photo);
    await sync(here);
    await measure(slow, photo);
    await sync(slow, here, slow);

    expect(await listed(photo)).toEqual([false, false, false]);
  });

  it("[SYNC-555] gives way to a restore that syncs after the measurements", async () => {
    const photo = await takePhoto(here);
    await sync(here, slow);

    await remove(here, photo);
    await sync(here);
    await restore(here, photo);
    await measure(slow, photo);
    await sync(slow, here, slow);

    expect(await listed(photo)).toEqual([true, true, true]);
  });

  it("[SYNC-558] tells the app that recorded the measurements of the deletion", async () => {
    const photo = await takePhoto(here);
    await sync(here, slow);
    const page = await openPage(here.photos);

    await remove(slow, photo);
    await measure(here, photo);
    await page.check();
    expect(page.shown).toContain(photo);

    await sync(here, slow, here);
    await page.check();
    expect(page.shown).not.toContain(photo);
  });
});

describe("a body the server cannot answer", () => {
  it("[SHARED-543] refuses a value no server made, and a field or a limit it does not know", async () => {
    for (const body of [
      { limit: 10 },
      { since: "abc" },
      { since: 12 },
      { since: null, updated_after: "2026-12-23" },
      { since: null, include: ["everything"] },
      { since: null, limit: 0 },
      { since: null, notLabel: "photos" },
    ]) {
      const res = await here.photos.fetch("/data/records/changes", json(body));
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it("refuses another app's value when the two may read different types", async () => {
    const { next } = await ask(here.drive, { since: null });
    const res = await here.photos.fetch("/data/records/changes", json({ since: next }));
    expect(res.status).toBe(400);
  });
});
