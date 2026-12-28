/**
 * An app that adds content must never write into a watched folder.
 *
 * The object store links a watched file instead of copying it. A write that
 * follows the link lands in the person's own file. These tests store content
 * as Photos does: presign, PUT the bytes, register the record.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  startFakeCloud,
  startLocalDataServer,
  type FakeCloud,
  type LocalDataServer,
} from "@starkeep/testkit";
import { FsObjectStorageAdapter } from "@starkeep/storage-fs";
import {
  builtinAppCreds,
  eventually,
  installApp,
  listRecords,
  testAppManifest,
  type InstalledApp,
} from "../helpers.js";

const EARLIER = "the earlier picture";
const EDITED = "the edited picture, which no cloud holds";

let cloud: FakeCloud;
let server: LocalDataServer;
let drive: InstalledApp;
let photos: InstalledApp;
let dir: string;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

beforeAll(async () => {
  cloud = await startFakeCloud();
  // The cloud takes no bytes, so the edited file exists only in the folder.
  cloud.failures.blobPuts = Number.MAX_SAFE_INTEGER;
  server = await startLocalDataServer({
    config: { apiGatewayUrl: cloud.url, pullIntervalMs: 600_000, pushDebounceMs: 50 },
  });
  drive = await builtinAppCreds(server, "starkeep-drive");
  photos = await installApp(server, testAppManifest());
  dir = await mkdtemp(join(tmpdir(), "starkeep-overwrite-"));
  const watched = await fetch(`${server.url}/watches`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ directoryPath: dir }),
  });
  expect(watched.status).toBe(200);
}, 60_000);

afterAll(async () => {
  await server?.stop();
  await cloud?.close();
  await rm(dir, { recursive: true, force: true });
});

interface Item {
  id: string;
  object_storage_key: string;
}

async function itemOf(name: string, content: string): Promise<Item> {
  return eventually(async () => {
    const found = (await listRecords(drive)).find(
      (r) => r.original_filename === name && r.content_hash === sha256(content),
    );
    expect(found, `an item for ${name}`).toBeDefined();
    return found as unknown as Item;
  });
}

async function open(id: string): Promise<string> {
  const url = await drive.fetch(`/data/records/${id}/file-url`);
  return (await fetch(((await url.json()) as { url: string }).url)).text();
}

/** What the "add a photo" button of Photos sends. */
async function addPhoto(fileName: string, content: string) {
  const contentHash = sha256(content);
  const contentType = "image/jpeg";
  const presign = await photos.fetch("/files/presign", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "image", contentHash, contentType }),
  });
  expect(presign.status).toBe(200);
  const { url, checksumSha256 } = (await presign.json()) as {
    url: string;
    checksumSha256: string;
  };
  const put = await fetch(url, {
    method: "PUT",
    headers: { "Content-Type": contentType, "x-amz-checksum-sha256": checksumSha256 },
    body: content,
  });
  const register = await photos.fetch("/data/records", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "image/jpeg",
      fileName,
      contentType,
      contentHash,
      sizeBytes: Buffer.byteLength(content),
    }),
  });
  const body = (await register.json()) as { deduped?: boolean };
  return { put: put.status, register: register.status, deduped: body.deduped === true };
}

describe("an app adds content that a watched file holds or held", () => {
  it("keeps the person's edit when the earlier picture is added again (LDS-814)", async () => {
    const file = join(dir, "beach.jpg");
    await writeFile(file, EARLIER);
    const earlier = await itemOf("beach.jpg", EARLIER);
    await writeFile(file, EDITED);
    const edited = await itemOf("beach.jpg", EDITED);

    const added = await addPhoto("beach.jpg", EARLIER);
    expect(added.put).toBe(204);
    expect(added.register).toBe(200);

    expect(await readFile(file, "utf8")).toBe(EDITED);
    expect(await open(edited.id)).toBe(EDITED);
    expect(await open(earlier.id)).toBe(EARLIER);
  });

  it("does not put a deleted file back into the folder (LDS-815)", async () => {
    const file = join(dir, "gone.jpg");
    await writeFile(file, "a picture that leaves");
    const { id } = await itemOf("gone.jpg", "a picture that leaves");
    await unlink(file);

    const added = await addPhoto("gone.jpg", "a picture that leaves");
    expect(added.put).toBe(204);
    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await open(id)).toBe("a picture that leaves");
  });

  it("leaves an unchanged file untouched", async () => {
    const file = join(dir, "same.jpg");
    await writeFile(file, "a picture that stays");
    await itemOf("same.jpg", "a picture that stays");
    const before = await stat(file);

    const added = await addPhoto("same.jpg", "a picture that stays");
    expect(added.put).toBe(204);
    expect((await stat(file)).mtimeMs).toBe(before.mtimeMs);
  });

  it("sends the earlier picture to the cloud from Starkeep's own copy", async () => {
    const file = join(dir, "lake.jpg");
    await writeFile(file, "the earlier lake");
    const earlier = await itemOf("lake.jpg", "the earlier lake");
    await writeFile(file, "the edited lake");
    const edited = await itemOf("lake.jpg", "the edited lake");
    await addPhoto("lake.jpg", "the earlier lake");

    cloud.failures.blobPuts = 0;
    const store = new FsObjectStorageAdapter({ basePath: join(cloud.dir, "objects") });
    for (const [item, content] of [
      [earlier, "the earlier lake"],
      [edited, "the edited lake"],
    ] as const) {
      const sent = await drive.fetch(`/data/records/${item.id}/re-upload`, { method: "POST" });
      expect(sent.status, await sent.clone().text()).toBe(200);
      expect((await store.get(item.object_storage_key))?.data.toString()).toBe(content);
    }
  });
});
