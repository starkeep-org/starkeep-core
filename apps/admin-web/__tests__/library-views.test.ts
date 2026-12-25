/**
 * /api/users/views — who views whose library (STA-461). The cloud's database is a
 * stand-in here; `packages/operator/__tests__/integration/library-views.test.ts`
 * covers the read and the end on a real one.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FAKE_ADMIN_CREDENTIALS, signInFake, signOutFake } from "./fake-admin-session";
import { jsonRequest, makeDataDir } from "./helpers";

vi.mock("@starkeep/operator/admin-session", async (original) =>
  (await import("./fake-admin-session")).fakeAdminSessionModule(await original()),
);
const database = vi.hoisted(() => ({ read: vi.fn(), end: vi.fn() }));
vi.mock("@starkeep/operator/library-views", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/library-views")>()),
  readLibraryViews: database.read,
  endLibraryView: database.end,
}));

const VIEW = {
  id: "v1",
  ownerEmail: "ada@example.com",
  viewerEmail: "bob@example.com",
  app: { id: "photos", name: "Photos" },
};
const CLOUD = {
  hostname: "cluster.dsql.us-east-2.on.aws",
  stackPrefix: "sktest",
  region: "us-east-2",
  credentials: FAKE_ADMIN_CREDENTIALS,
};
let dir: string;
let route: typeof import("../src/routes/library-views");

const configure = (config: Record<string, unknown>) =>
  writeFileSync(join(dir, "config.json"), JSON.stringify(config));

beforeAll(async () => {
  dir = makeDataDir("adminweb-library-views-");
  process.env.STARKEEP_DIR = dir;
  route = await import("../src/routes/library-views");
});
beforeEach(() => {
  signInFake();
  configure({ stackPrefix: "sktest", auroraEndpoint: CLOUD.hostname });
  vi.spyOn(console, "error").mockImplementation(() => {});
  database.read.mockReset().mockResolvedValue([VIEW]);
  database.end.mockReset().mockResolvedValue(VIEW);
});

const post = async (act: (req: Request) => Promise<Response>, body: unknown = {}) => {
  const res = await act(jsonRequest("/api/users/views", body));
  return { status: res.status, body: (await res.json()) as unknown };
};

describe("the views between members", () => {
  it("are read as the signed-in admin", async () => {
    expect(await post(route.LIST)).toEqual({ status: 200, body: { views: [VIEW] } });
    expect(database.read).toHaveBeenCalledWith(CLOUD);
    expect(database.end).not.toHaveBeenCalled();
  });

  it("end by ID, and the answer lists those left", async () => {
    database.read.mockResolvedValue([]);
    expect(await post(route.END, { id: "v1" })).toEqual({ status: 200, body: { views: [] } });
    expect(database.end).toHaveBeenCalledWith(CLOUD, "v1");
    for (const body of [{}, { id: "" }, { id: 1 }])
      expect((await post(route.END, body)).status).toBe(400);
    expect(database.end).toHaveBeenCalledTimes(1);
  });

  it("need a signed-in admin", async () => {
    signOutFake();
    for (const act of [route.LIST, route.END])
      expect(await post(act, { id: "v1" })).toMatchObject({
        status: 401,
        body: { code: "NOT_SIGNED_IN" },
      });
    expect(database.read).not.toHaveBeenCalled();
    expect(database.end).not.toHaveBeenCalled();
  });

  it("answer 500 when the database does not, and none before the cloud has one", async () => {
    database.end.mockRejectedValue(new Error("connection lost"));
    expect(await post(route.END, { id: "v1" })).toEqual({
      status: 500,
      body: { error: "connection lost" },
    });
    configure({ stackPrefix: "sktest" });
    expect(await post(route.LIST)).toEqual({ status: 200, body: { views: [] } });
  });
});
