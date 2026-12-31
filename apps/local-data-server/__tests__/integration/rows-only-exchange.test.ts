/**
 * `POST /sync/now?rows_only=1`: an app asks for the newest rows and waits for
 * no upload. Two computers of one member and a fake cloud, over real HTTP.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SYNC_PROTOCOL_VERSION } from "@starkeep/protocol-primitives";
import {
  startFakeCloud,
  startLocalDataServer,
  type FakeCloud,
  type LocalDataServer,
} from "@starkeep/testkit";
import {
  builtinAppCreds,
  createRecordWithBytes,
  eventually,
  installApp,
  listRecords,
  testAppManifest,
  type InstalledApp,
} from "../helpers.js";

const CHANNELS = ["starkeep-drive", "testapp"];
/** How long the cloud holds an upload, well above what an exchange of rows takes. */
const UPLOAD_MS = 3_000;

let cloud: FakeCloud;
const servers: LocalDataServer[] = [];
/** Drive on each computer, which may add documents. */
let here: InstalledApp;
let there: InstalledApp;
/** The app on the first computer that asks for the rows. */
let app: InstalledApp;

interface Answer {
  applied: number;
  shipped: number;
  complete?: boolean;
  perApp?: Array<{ appId: string; rowsComplete: boolean }>;
}

async function sync(on: InstalledApp, query = ""): Promise<Answer & { ms: number }> {
  const start = performance.now();
  const res = await on.fetch(`/sync/now${query}`, { method: "POST" });
  expect(res.status).toBe(200);
  return { ...((await res.json()) as Answer), ms: performance.now() - start };
}
const syncRows = () => sync(app, "?rows_only=1");

/** The channels whose rows are complete by an answer. */
const complete = ({ perApp }: Answer) =>
  perApp!.filter((channel) => channel.rowsComplete).map((channel) => channel.appId);

const addDocument = (on: InstalledApp, fileName: string) =>
  createRecordWithBytes(on, {
    type: "document/pdf",
    contentType: "application/pdf",
    fileName,
    bytes: fileName,
  });

beforeAll(async () => {
  cloud = await startFakeCloud();
  const manifest = testAppManifest();
  const other = testAppManifest({ id: "otherapp", name: "Other App" });
  const start = async () => {
    // The timer never fires, so each exchange has a cause that the test knows.
    const config = { apiGatewayUrl: cloud.url, pullIntervalMs: 600_000, pushDebounceMs: 50 };
    const server = await startLocalDataServer({ config });
    servers.push(server);
    await installApp(server, other);
    const installed = await installApp(server, manifest);
    app ??= installed;
    return builtinAppCreds(server, "starkeep-drive");
  };
  here = await start();
  there = await start();
  cloud.installApp(manifest);
  cloud.installApp(other);
  for (const each of [here, there]) {
    await eventually(async () => expect((await sync(each)).complete).toBe(true));
  }
}, 60_000);

afterEach(async () => {
  cloud.latency.presignDelayMs = 0;
  cloud.failures.exchangesOn.clear();
  cloud.platform.syncProtocolVersion = SYNC_PROTOCOL_VERSION;
  await here.fetch("/sync/resume", { method: "POST" });
  await eventually(async () => expect((await sync(here)).complete).toBe(true));
});

afterAll(async () => {
  for (const server of servers) await server.stop();
  await cloud?.close();
});

describe("an exchange of rows alone", () => {
  it("brings the other computer's change while a file of this one still uploads (SYNC-1124)", async () => {
    const theirs = await addDocument(there, "theirs.pdf");
    await eventually(async () => expect((await sync(there)).complete).toBe(true));
    cloud.latency.presignDelayMs = UPLOAD_MS;
    await addDocument(here, "mine.pdf");

    const answer = await syncRows();
    expect(answer.ms).toBeLessThan(UPLOAD_MS / 2);
    expect(complete(answer)).toEqual(CHANNELS);
    expect(answer, "an answer that says nothing about files").not.toHaveProperty("complete");
    expect((await listRecords(here)).map((r) => r.id)).toContain(theirs.record.id);
  }, 30_000);

  it("fetches the files of the received rows afterwards, without a timer", async () => {
    const theirs = await addDocument(there, "fetched-later.pdf");
    await eventually(async () => expect((await sync(there)).complete).toBe(true));
    await syncRows();
    // On the disk: a request for the file would fetch it by itself.
    const file = join(
      servers[0]!.starkeepDir,
      "objects",
      theirs.record.object_storage_key as string,
    );
    await eventually(() => expect(readFileSync(file, "utf8")).toBe("fetched-later.pdf"));
  }, 30_000);

  it("leaves a sync without the flag as it was: it waits for the upload", async () => {
    cloud.latency.presignDelayMs = UPLOAD_MS;
    await addDocument(here, "waited-for.pdf");
    const { ms, ...answer } = await sync(here);
    expect(ms).toBeGreaterThan(UPLOAD_MS / 2);
    expect(answer).toEqual({
      applied: expect.any(Number),
      shipped: expect.any(Number),
      complete: true,
    });
  }, 30_000);

  it("calls no channel complete while the sync is paused", async () => {
    await here.fetch("/sync/pause", { method: "POST" });
    expect(complete(await syncRows())).toEqual([]);
  });

  it("calls no channel complete while the cloud speaks another sync version", async () => {
    cloud.platform.syncProtocolVersion = SYNC_PROTOCOL_VERSION + 1;
    expect(complete(await syncRows())).toEqual([]);
  });

  it("asks the cloud nothing for another app's channel", async () => {
    const before = cloud.exchangeLog.length;
    const { perApp } = await syncRows();
    expect(perApp!.map((channel) => channel.appId)).toEqual(CHANNELS);
    expect(new Set(cloud.exchangeLog.slice(before).map((e) => e.appId))).toEqual(new Set(CHANNELS));
  });

  it("names the channel that failed, and the other one stays complete", async () => {
    cloud.failures.exchangesOn.add("testapp");
    expect(complete(await syncRows())).toEqual(["starkeep-drive"]);
  });
});
