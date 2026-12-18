/**
 * A file link from any file-url route expires within six hours, whatever
 * lifetime the app asks for (SHARED-443). A file link works for anyone who
 * holds it, so an unbounded lifetime would let a leaked link work for good.
 *
 * Read tokens round their expiry up to the next full hour, so a token lasts at
 * most an hour longer than the lifetime the answer states.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startLocalDataServer, type LocalDataServer } from "@starkeep/testkit";
import {
  installApp,
  putAppFile,
  testAppManifest,
  createRecordWithBytes,
  type InstalledApp,
} from "../helpers.js";

const SIX_HOURS = 6 * 60 * 60;
const TWO_DAYS = 2 * 24 * 60 * 60;

let server: LocalDataServer;
let app: InstalledApp;

beforeAll(async () => {
  server = await startLocalDataServer();
  app = await installApp(server, testAppManifest());
}, 60_000);

afterAll(async () => {
  await server.stop();
});

/** The expiry, in Unix seconds, signed into a local file link. */
function tokenExpiry(url: string): number {
  const token = url.slice(url.lastIndexOf("/") + 1);
  const payload = Buffer.from(token.slice(0, token.indexOf(".")), "base64url").toString();
  return Number(payload.split("|").at(-1));
}

function expectWithinSevenHours(url: string): void {
  expect(tokenExpiry(url)).toBeLessThanOrEqual(Date.now() / 1000 + 7 * 60 * 60);
}

const post = (path: string, body: unknown) =>
  app.fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

describe("file-url lifetimes", () => {
  it("clamps a common record's file URL asked for two days to six hours (SHARED-443)", async () => {
    const { record } = await createRecordWithBytes(app, { fileName: "first.jpg" });
    const res = await app.fetch(`/data/records/${record.id}/file-url?expiresIn=${TWO_DAYS}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { url: string; expiresIn: number };
    expect(body.expiresIn).toBe(SIX_HOURS);
    expectWithinSevenHours(body.url);
  });

  it("clamps a batch of common records' file URLs asked for two days to six hours (SHARED-443)", async () => {
    const { record: a } = await createRecordWithBytes(app, { fileName: "a.jpg" });
    const { record: b } = await createRecordWithBytes(app, { fileName: "b.jpg" });
    const res = await post("/data/records/file-urls", { ids: [a.id, b.id], expiresIn: TWO_DAYS });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { urls: Record<string, { url: string }>; expiresIn: number };
    expect(body.expiresIn).toBe(SIX_HOURS);
    expect(Object.keys(body.urls)).toHaveLength(2);
    for (const { url } of Object.values(body.urls)) expectWithinSevenHours(url);
  });

  it("clamps an app's own file URL and a batch of them asked for two days to six hours", async () => {
    await putAppFile(app, "clamp/one.bin", "one");
    const single = await app.fetch(`/app-data/files/clamp/one.bin?expiresIn=${TWO_DAYS}`);
    expect(single.status).toBe(200);
    const one = (await single.json()) as { url: string; expiresIn: number };
    expect(one.expiresIn).toBe(SIX_HOURS);
    expectWithinSevenHours(one.url);

    const batch = await post("/app-data/file-urls", {
      subKeys: ["clamp/one.bin"],
      expiresIn: TWO_DAYS,
    });
    const many = (await batch.json()) as { urls: Record<string, string>; expiresIn: number };
    expect(many.expiresIn).toBe(SIX_HOURS);
    expectWithinSevenHours(many.urls["clamp/one.bin"]!);
  });

  it("gives an hour to a request that names no lifetime or no number", async () => {
    const { record } = await createRecordWithBytes(app, { fileName: "default.jpg" });
    for (const query of ["", "?expiresIn=abc"]) {
      const res = await app.fetch(`/data/records/${record.id}/file-url${query}`);
      expect(((await res.json()) as { expiresIn: number }).expiresIn, query).toBe(3600);
    }
  });
});
