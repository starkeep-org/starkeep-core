/**
 * A file link's response carries the security headers of
 * `fileResponseSecurityHeaders` (SHARED-441), so a web page or a drawing an
 * app stored never runs its script on the local data server's address, while
 * a video still plays in a tab (SHARED-440).
 *
 * The record's stored type is the uploader's word, so the test stores a page,
 * a drawing and a video under an image record type the app may write.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startLocalDataServer, type LocalDataServer } from "@starkeep/testkit";
import {
  installApp,
  testAppManifest,
  createRecordWithBytes,
  type InstalledApp,
} from "../helpers.js";

let server: LocalDataServer;
let app: InstalledApp;

beforeAll(async () => {
  server = await startLocalDataServer();
  app = await installApp(server, testAppManifest());
}, 60_000);

afterAll(async () => {
  await server.stop();
});

async function linkFor(contentType: string, bytes: string): Promise<string> {
  const { record } = await createRecordWithBytes(app, { bytes, contentType });
  const res = await app.fetch(`/data/records/${record.id}/file-url`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { url: string }).url;
}

describe("GET /data/files/:token — security headers", () => {
  it.each([
    ["text/html", "<script>document.title='ran'</script>"],
    ["image/svg+xml", '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>'],
    ["image/jpeg", "jpeg bytes"],
  ])("sends nosniff and a sandbox with a file stored as %s (SHARED-441)", async (type, bytes) => {
    const res = await fetch(await linkFor(type, bytes));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(type);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("sandbox");
  });

  it("sends nosniff and no sandbox with a video, so it plays in a tab (SHARED-440)", async () => {
    const url = await linkFor("video/mp4", "mp4 bytes, long enough to range over");
    const whole = await fetch(url);
    expect(whole.headers.get("x-content-type-options")).toBe("nosniff");
    expect(whole.headers.get("content-security-policy")).toBeNull();

    const ranged = await fetch(url, { headers: { Range: "bytes=0-3" } });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("x-content-type-options")).toBe("nosniff");
    expect(ranged.headers.get("content-security-policy")).toBeNull();
  });
});
