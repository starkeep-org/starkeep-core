/**
 * Shared files through the app client, against testkit's stand-in for the
 * cloud's addresses.
 */
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeSharedData, type FakeSharedData } from "../../testkit/src/fake-shared-data";
import { createDataProxyHandler, type MinimalRequest } from "../src/data-proxy";
import { sharedFileHeaders } from "../src/content-disposition";
import {
  keepSharedFile,
  removeSharedFile,
  sharedFileLinks,
  startSharedFile,
  type SharedFileResult,
} from "../src/shared-files";

// The data proxy finds the person in the session and the app's secret on its server.
const session = vi.hoisted(() => ({ mintIdToken: vi.fn(), requireSession: vi.fn() }));
vi.mock("../src/auth/session", () => session);
const stored = vi.hoisted(() => ({
  loadAppCredentials: vi.fn(),
  clearAppCredentialsCache: vi.fn(),
}));
vi.mock("../src/credentials", () => stored);

const APP = "league";
const SAM = "11111111-1111-4111-8111-111111111111";
const KIM = "22222222-2222-4222-8222-222222222222";
const BYTES = Buffer.from("the bytes of sketch.png");
const FILE = {
  mimeType: "image/png",
  sizeBytes: BYTES.length,
  contentHash: createHash("sha256").update(BYTES).digest("hex"),
};

let cloud: FakeSharedData;
beforeEach(() => {
  cloud = createFakeSharedData({
    appId: APP,
    tables: [],
    files: true,
    people: [
      { id: SAM, name: "Sam", mayUseApp: true, admin: false },
      { id: KIM, name: "Kim", mayUseApp: true, admin: false },
    ],
  });
  vi.stubGlobal("fetch", cloud.fetch);
  vi.stubEnv("STARKEEP_APP_CLIENT_MODE", "cloud");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  cloud.close();
});

const as = (person: string) => ({ userToken: cloud.tokenOf(person), creds: cloud.creds });
function valueOf<T>(result: SharedFileResult<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result.value;
}

/** A member's page and the app's server attach a file together. */
async function attach(person = SAM): Promise<string> {
  const { id, upload } = valueOf(await startSharedFile(APP, FILE, as(person)));
  const { url, headers } = upload;
  expect((await fetch(url, { method: "PUT", headers, body: BYTES })).status).toBe(200);
  expect(valueOf(await keepSharedFile(APP, id, as(person)))).toEqual({
    id,
    mimeType: "image/png",
    sizeBytes: BYTES.length,
  });
  return id;
}

describe("a shared file", () => {
  it("goes up, opens for another member, and goes for everybody", async () => {
    const id = await attach();
    const links = valueOf(await sharedFileLinks(APP, [{ id, name: "sketch.png" }], as(KIM)));
    const res = await fetch(links[id]!);
    expect(await res.text()).toBe(BYTES.toString());
    expect(res.headers.get("Content-Disposition")).toContain('attachment; filename="sketch.png"');
    expect(await removeSharedFile(APP, id, as(KIM))).toEqual({ ok: true, value: null });
    expect(await removeSharedFile(APP, id, as(KIM))).toEqual({ ok: true, value: null });
    expect(valueOf(await sharedFileLinks(APP, [{ id, name: "x" }], as(SAM)))).toEqual({});
    expect((await fetch(links[id]!)).status).toBe(404);
  });

  it("comes with the links of a page of more than 100 files", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 130; i++) ids.push(await attach());
    const asked = ids.map((id) => ({ id, name: "x" }));
    expect(Object.keys(valueOf(await sharedFileLinks(APP, asked, as(KIM)))).sort()).toEqual(
      ids.sort(),
    );
    expect(valueOf(await sharedFileLinks(APP, [], as(KIM)))).toEqual({});
  });

  it("is refused with a reason that the app can tell apart", async () => {
    const large = { ...FILE, sizeBytes: 25 * 1024 * 1024 + 1 };
    expect(await startSharedFile(APP, large, as(SAM))).toEqual({
      ok: false,
      cloudRequired: false,
      reason: "too-large",
      status: 400,
      error: "A shared file may hold at most 25 MB",
    });
    const { id, upload } = valueOf(await startSharedFile(APP, FILE, as(SAM)));
    const refused = { ok: false, cloudRequired: false };
    expect(await keepSharedFile(APP, id, as(SAM))).toMatchObject({
      ...refused,
      reason: "not-arrived",
      status: 409,
    });
    const { url, headers } = upload;
    expect((await fetch(url, { method: "PUT", headers, body: Buffer.from("other") })).ok).toBe(
      false,
    );
    await fetch(url, { method: "PUT", headers, body: BYTES });
    const missing = { ...refused, reason: "missing", status: 404 };
    expect(await keepSharedFile(APP, id, as(KIM))).toMatchObject(missing);
    expect(await keepSharedFile(APP, "../x", as(SAM))).toMatchObject({ ...refused, status: 404 });
    expect(await removeSharedFile(APP, crypto.randomUUID(), as(SAM))).toMatchObject(missing);
    expect(await keepSharedFile(APP, id, as(SAM))).toMatchObject({ ok: true });
  });

  it("has a link that ends after five minutes", async () => {
    const id = await attach();
    const links = valueOf(await sharedFileLinks(APP, [{ id, name: "x" }], as(KIM)));
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 4 * 60_000 });
    expect((await fetch(links[id]!)).status).toBe(200);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect((await fetch(links[id]!)).status).toBe(403);
  });

  it("stays closed to a page that asks through the data proxy (APP-DATA-765)", async () => {
    const id = await attach();
    const files = "/app-data/sets/set-everyone/files";
    stored.loadAppCredentials.mockResolvedValue(cloud.creds);
    session.mintIdToken.mockResolvedValue({ token: cloud.tokenOf(SAM), claims: { sub: SAM } });
    const proxy = createDataProxyHandler({
      appId: APP,
      endUserAuth: { auth: "session", verifySession: () => true },
    });
    for (const [method, path, body] of [
      ["POST", files, FILE],
      ["POST", `${files}/${id}/keep`],
      ["POST", `${files}/links`, { files: [{ id, name: "x" }] }],
      ["DELETE", `${files}/${id}`],
    ] as const) {
      for (const mark of [{}, { "X-Starkeep-App-Server": "1" }]) {
        const text = JSON.stringify(body ?? {});
        const headers = new Headers({ "Content-Type": "application/json", ...mark });
        const page: MinimalRequest = {
          method,
          url: `https://apps.test/api/data${path}`,
          headers,
          text: async () => text,
          arrayBuffer: async () => new TextEncoder().encode(text).buffer as ArrayBuffer,
        };
        const res = await proxy(page, {
          params: Promise.resolve({ path: path.split("/").filter(Boolean) }),
        });
        expect(res.status, `${method} ${path}`).toBe(403);
        expect(await res.json()).toMatchObject({ code: "app-server-only" });
      }
    }
    // The app's server still gets the file.
    expect(Object.keys(valueOf(await sharedFileLinks(APP, [{ id, name: "x" }], as(SAM))))).toEqual([
      id,
    ]);
  });
});

describe("shared files on a computer (APP-DATA-774)", () => {
  // 404 is a data server without the address, 401 one that does not know the mark of
  // the app's server, and 501 the answer of other parts that need the cloud.
  it.each([501, 404, 401])("need the cloud, for a data server that answers %i", async (status) => {
    vi.stubEnv("STARKEEP_APP_CLIENT_MODE", "");
    vi.stubGlobal("fetch", async () =>
      Response.json(
        { error: "no", ...(status === 501 ? { code: "cloud-required" } : {}) },
        { status },
      ),
    );
    const answer = { ok: false, cloudRequired: true };
    expect(await startSharedFile(APP, FILE, as(SAM))).toEqual(answer);
    expect(await keepSharedFile(APP, "a", as(SAM))).toEqual(answer);
    expect(await sharedFileLinks(APP, [{ id: "a", name: "x" }], as(SAM))).toEqual(answer);
    expect(await removeSharedFile(APP, "a", as(SAM))).toEqual(answer);
  });
});

describe("the headers of a shared file", () => {
  it("cut a long name between two characters, and take half of one", () => {
    const { disposition } = sharedFileHeaders("image/png", `${"😀".repeat(300)}.png`);
    expect(decodeURIComponent(disposition.split("UTF-8''")[1]!)).toBe("😀".repeat(255));
    expect(sharedFileHeaders("image/png", "a\ud800b").disposition).toContain('filename="a_b"');
  });
});
