/**
 * `starkeep user views` through `main` (STA-461). The cloud's database is a
 * stand-in, and `packages/operator/__tests__/integration/library-views.test.ts`
 * covers the real one.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "cli-user-views-"));
process.env.STARKEEP_DIR = dir;
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const VIEWS = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    ownerEmail: "ada@example.com",
    viewerEmail: "bob@example.com",
    app: { id: "photos", name: "Photos" },
  },
];
const database = vi.hoisted(() => ({ views: [] as unknown[] }));
vi.mock("@starkeep/operator/library-views", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/library-views")>()),
  readLibraryViews: async () => database.views,
  endLibraryView: async (_cloud: unknown, id: string) => {
    const ended = database.views.find((v) => (v as { id: string }).id === id);
    database.views = database.views.filter((v) => v !== ended);
    return ended ? { ownerEmail: "ada@example.com", viewerEmail: "bob@example.com" } : null;
  },
}));
vi.mock("@starkeep/operator/admin-session", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/admin-session")>()),
  adminCredentials: async () => ({
    stsCredentials: {
      accessKeyId: "AKIA",
      secretAccessKey: "s",
      sessionToken: "t",
      expiration: "2030-01-01T00:00:00Z",
    },
    sub: "sub-admin",
    region: "us-east-2",
    email: "admin@example.com",
  }),
}));

const { main } = await import("../src/main");

beforeEach(() => {
  database.views = [...VIEWS];
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({ stackPrefix: "sk", auroraEndpoint: "cluster.dsql.us-east-2.on.aws" }),
  );
});

async function run(...argv: string[]) {
  let out = "";
  let err = "";
  const code = await main(argv, {
    cwd: dir,
    interactive: false,
    stdout: (t) => void (out += t),
    stderr: (t) => void (err += t),
  });
  return { code, out, err };
}

it("lists each view with its ID, both people and the app, and ends one (ACCESS-609)", async () => {
  const { code, out } = await run("user", "views");
  expect(code).toBe(0);
  expect(out.trim().split("\n")).toEqual([
    "ID                                    OWNER            VIEWER           APP",
    "11111111-1111-4111-8111-111111111111  ada@example.com  bob@example.com  photos",
  ]);
  const ended = await run("user", "views", "--end", VIEWS[0]!.id);
  expect(ended.code).toBe(0);
  expect(ended.out + ended.err).toContain(
    "Ended the view. bob@example.com loses the library of ada@example.com within two minutes.",
  );
  expect((await run("user", "views")).out).toBe("No views.\n");
});

it("prints the views as JSON for a program", async () => {
  const { out } = await run("user", "views", "--json");
  expect(out).toContain(JSON.stringify({ views: VIEWS }));
});

it("fails for an ID that no view has, and for a call that names none", async () => {
  const unknown = await run("user", "views", "--end", "nope");
  expect(unknown.code).toBe(1);
  expect(unknown.err).toContain("No view has the ID nope.");
  expect((await run("user", "views", VIEWS[0]!.id)).code).toBe(2);
  expect(database.views).toHaveLength(1);
});

it("says that a computer without a cloud needs one", async () => {
  writeFileSync(join(dir, "config.json"), "{}");
  const { code, err } = await run("user", "views");
  expect(code).toBe(1);
  expect(err).toContain("starkeep setup --cloud");
});
