/**
 * League's routes against testkit's stand-in for the cloud, and its manifest
 * against the installer's check.
 */
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateManifest } from "@starkeep/admin-manifest";
import { sharedFileLinks } from "@starkeep/app-client";
import type { FakeSharedData } from "@starkeep/testkit";
import manifest from "../starkeep.manifest.json" with { type: "json" };
import { createApp, personHere } from "../src/app.js";
import { ALEX, KIM, SAM, startStandIn } from "../src/stand-in.js";

let cloud: FakeSharedData;
let request: (person: string, method: string, path: string, body?: unknown) => Promise<Response>;

beforeEach(() => {
  const standIn = startStandIn();
  cloud = standIn.cloud;
  vi.stubGlobal("fetch", cloud.fetch);
  request = async (person, method, path, body) =>
    standIn.leagueOf(person).request(path, {
      method,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
});

afterEach(() => {
  vi.unstubAllGlobals();
  cloud.close();
});

interface Loaded {
  me: string;
  people: string[];
  names: Record<string, string>;
  results: { id: string; points: number; created_by: string; updated_at: string }[];
  todos: { id: string; title: string; done: boolean; created_by: string; file_id: string | null }[];
  links: Record<string, string>;
}

async function load(person: string): Promise<Loaded> {
  const res = await request(person, "GET", "/api/entries");
  expect(res.status).toBe(200);
  return ((await res.json()) as { value: Loaded }).value;
}

/** Sam sends the bytes of a file. No todo names the file yet. */
async function upload(text: string): Promise<string> {
  const bytes = Buffer.from(text);
  const started = await request(SAM, "POST", "/api/files", {
    mimeType: "image/png",
    sizeBytes: bytes.length,
    contentHash: createHash("sha256").update(bytes).digest("hex"),
  });
  const { value } = (await started.json()) as {
    value: { id: string; upload: { url: string; headers: Record<string, string> } };
  };
  const { url, headers } = value.upload;
  await fetch(url, { method: "PUT", headers, body: bytes });
  return value.id;
}

/** Whether Starkeep still gives a link for the file. */
async function opens(id: string): Promise<boolean> {
  const caller = { userToken: cloud.tokenOf(SAM), creds: cloud.creds };
  const links = await sharedFileLinks("league", [{ id, name: "x" }], caller);
  if (!links.ok) return false;
  // @ts-expect-error A file that is gone has no link, and the type says so.
  const link: string = links.value[id];
  return link !== undefined;
}

describe("League", () => {
  it("has a manifest that installs", () => {
    expect(validateManifest(manifest).errors).toEqual([]);
  });

  it("shows both lists to everyone, with the names of the authors", async () => {
    await request(SAM, "POST", "/api/results", { id: "r1", points: 42 });
    await request(KIM, "POST", "/api/results", { id: "r2", points: 50 });
    await request(KIM, "POST", "/api/todos", { id: "t1", title: "Buy stamps", done: false });
    const seen = await load(SAM);
    expect(seen.results.map((r) => [r.points, seen.names[r.created_by]])).toEqual([
      [50, "Kim"],
      [42, "Sam"],
    ]);
    expect(seen.todos).toMatchObject([{ title: "Buy stamps", created_by: KIM }]);
    expect(seen.people.map((id) => seen.names[id])).toEqual(["Sam", "Kim", "Alex"]);
    expect(await load(KIM)).toEqual({ ...seen, me: KIM });
  });

  it("names a person who no longer uses the app, and one without a name", async () => {
    await request(KIM, "POST", "/api/todos", { id: "t1", title: "Buy stamps", done: false });
    await request(ALEX, "POST", "/api/todos", { id: "t2", title: "Call Sam", done: false });
    cloud.people[1]!.mayUseApp = false;
    cloud.people[2]!.name = null;
    const seen = await load(SAM);
    expect(seen.people).toEqual([SAM]);
    expect(seen.names).toEqual({ [SAM]: "Sam", [KIM]: "Kim", [ALEX]: "No name" });
  });

  it("passes on the refusal of a change by another member, and lets an admin delete", async () => {
    await request(SAM, "POST", "/api/results", { id: "r1", points: 42 });
    for (const person of [KIM, ALEX]) {
      const refused = await request(person, "PATCH", "/api/results/r1", { points: 7 });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ reason: "not-author" });
    }
    expect((await load(KIM)).results).toMatchObject([{ points: 42 }]);
    expect((await request(ALEX, "DELETE", "/api/results/r1")).status).toBe(200);
    expect((await load(SAM)).results).toEqual([]);
  });

  it("lets every member change and delete a todo", async () => {
    await request(SAM, "POST", "/api/todos", { id: "t1", title: "Buy stamps", done: false });
    expect((await request(KIM, "PATCH", "/api/todos/t1", { done: true })).status).toBe(200);
    expect((await load(SAM)).todos).toMatchObject([{ title: "Buy stamps", done: true }]);
    expect((await request(KIM, "DELETE", "/api/todos/t1")).status).toBe(200);
    expect((await load(SAM)).todos).toEqual([]);
  });

  it("passes on that an entry changed or is gone", async () => {
    await request(SAM, "POST", "/api/results", { id: "r1", points: 42 });
    const [read] = (await load(SAM)).results;
    await request(SAM, "PATCH", "/api/results/r1", { points: 43 });
    const late = { points: 44, ifUpdatedAt: read!.updated_at };
    const changed = await request(SAM, "PATCH", "/api/results/r1", late);
    expect(changed.status).toBe(409);
    expect(await changed.json()).toMatchObject({ reason: "changed" });
    const missing = await request(SAM, "PATCH", "/api/results/r9", { points: 1 });
    expect(await missing.json()).toMatchObject({ reason: "missing" });
  });

  it("lets every member attach, open and remove the file of a todo (APP-DATA-760, APP-DATA-768)", async () => {
    await request(SAM, "POST", "/api/todos", { id: "t1", title: "Draw it", done: false });
    const bytes = Buffer.from("the bytes of sketch.png");
    const started = await request(SAM, "POST", "/api/files", {
      mimeType: "image/png",
      sizeBytes: bytes.length,
      contentHash: createHash("sha256").update(bytes).digest("hex"),
    });
    const { value } = (await started.json()) as {
      value: { id: string; upload: { url: string; headers: Record<string, string> } };
    };
    const attach = () =>
      request(SAM, "PUT", "/api/todos/t1/file", { fileId: value.id, name: "sketch.png" });
    // No todo names a file whose bytes are missing.
    expect(await (await attach()).json()).toMatchObject({ reason: "not-arrived" });
    expect((await load(KIM)).todos[0]!.file_id).toBeNull();
    const { url, headers } = value.upload;
    expect((await fetch(url, { method: "PUT", headers, body: bytes })).status).toBe(200);
    expect((await attach()).status).toBe(200);

    const link = (await load(KIM)).links[value.id]!;
    expect(await (await fetch(link)).text()).toBe("the bytes of sketch.png");
    expect((await request(KIM, "DELETE", "/api/todos/t1/file")).status).toBe(200);
    expect(await load(SAM)).toMatchObject({ todos: [{ file_id: null }], links: {} });
    expect((await fetch(link)).status).toBe(404);
  });

  it("removes the file of a todo that goes, that names another file, or that is gone already", async () => {
    // No call lists the files, so nobody could remove one that no todo names.
    await request(SAM, "POST", "/api/todos", { id: "t1", title: "Draw it", done: false });
    const attach = (fileId: string) =>
      request(SAM, "PUT", "/api/todos/t1/file", { fileId, name: "sketch.png" });

    const [first, second, late] = [
      await upload("first"),
      await upload("second"),
      await upload("late"),
    ];
    expect((await attach(first)).status).toBe(200);
    // A repeated request keeps the file that the todo names.
    expect((await attach(first)).status).toBe(200);
    expect(await opens(first)).toBe(true);
    expect((await attach(second)).status).toBe(200);
    expect([await opens(first), await opens(second)]).toEqual([false, true]);
    expect((await request(KIM, "DELETE", "/api/todos/t1")).status).toBe(200);
    expect(await opens(second)).toBe(false);
    expect(await (await attach(late)).json()).toMatchObject({ reason: "missing" });
    expect(await opens(late)).toBe(false);
  });

  it("removes a file that a todo has no room for, and keeps the one that the todo names", async () => {
    // An entry holds 16 KiB, so the ID and the name of the file no longer fit.
    const title = "a".repeat(16 * 1024 - 20);
    await request(SAM, "POST", "/api/todos", { id: "t1", title, done: false });
    const file = await upload("no room");
    const attach = (name: string) =>
      request(SAM, "PUT", "/api/todos/t1/file", { fileId: file, name });
    expect(await (await attach("sketch.png")).json()).toMatchObject({ reason: "too-large" });
    expect(await opens(file)).toBe(false);

    const named = await upload("named");
    await request(SAM, "POST", "/api/todos", { id: "t2", title: "Draw it", done: false });
    const rename = (name: string) =>
      request(SAM, "PUT", "/api/todos/t2/file", { fileId: named, name });
    expect((await rename("sketch.png")).status).toBe(200);
    expect((await rename("b".repeat(16 * 1024))).status).toBe(400);
    expect(await opens(named)).toBe(true);
  });

  it("keeps a file as long as any todo names it", async () => {
    // The uploader's page can send the ID again, for another todo or for none.
    for (const id of ["t1", "t2"]) {
      await request(KIM, "POST", "/api/todos", { id, title: "Draw it", done: false });
    }
    const file = await upload("sketch");
    const attachTo = (id: string, fileId: string) =>
      request(SAM, "PUT", `/api/todos/${id}/file`, { fileId, name: "sketch.png" });
    expect((await attachTo("t1", file)).status).toBe(200);
    expect(await (await attachTo("gone", file)).json()).toMatchObject({ reason: "missing" });
    expect(await opens(file)).toBe(true);
    expect((await attachTo("t2", file)).status).toBe(200);
    expect((await attachTo("t2", await upload("other"))).status).toBe(200);
    expect(await opens(file)).toBe(true);
    expect((await attachTo("t2", file)).status).toBe(200);
    expect((await request(KIM, "DELETE", "/api/todos/t2/file")).status).toBe(200);
    expect(await opens(file)).toBe(true);
    expect((await request(KIM, "DELETE", "/api/todos/t1")).status).toBe(200);
    expect(await opens(file)).toBe(false);
  });

  it("takes no file from a page that adds or changes a todo", async () => {
    const file = { file_id: "5b7a4d1e-0000-4000-8000-000000000001", file_name: "x" };
    await request(KIM, "POST", "/api/todos", { id: "t1", title: "a", done: false, ...file });
    expect((await load(KIM)).todos[0]!.file_id ?? null).toBeNull();
    await request(KIM, "PATCH", "/api/todos/t1", { title: "b", ...file });
    expect((await load(KIM)).todos).toMatchObject([{ title: "b", file_id: null }]);
  });

  it("shows the entries of a computer, with the last change that Starkeep took back", async () => {
    const creds = { appId: "league", hmacSecret: "s", dataServerUrl: "http://127.0.0.1:1" };
    const refusal = { table: "results", code: "not-author", refusedAt: "2026-12-29T19:36:00.000Z" };
    const answers: Record<string, unknown> = {
      "/app-data/sets": { sets: [], personId: SAM },
      "/app-data/sets/set-everyone/refused": {
        refused: [{ ...refusal, code: "missing" }, refusal],
      },
      "/app-data/sets/set-everyone/people": [{ id: SAM, name: "Sam" }],
    };
    const rows = { rows: [{ id: "x", created_by: SAM }], truncated: false, page_token: null };
    const asked = vi.fn(async (url: string | URL | Request) =>
      Response.json(answers[new URL(String(url)).pathname] ?? rows),
    );
    vi.stubGlobal("fetch", asked);
    const league = createApp(() => personHere(creds));
    const seen = (await (await league.request("/api/entries")).json()) as { value: unknown };
    expect(seen).toMatchObject({ onComputer: true, value: { me: SAM, refused: refusal } });
    expect(seen).toMatchObject({ value: { people: [SAM], names: { [SAM]: "Sam" } } });
    // Files need the cloud, so a computer asks for none.
    expect(asked.mock.calls.map(([url]) => String(url)).join()).not.toMatch(/files/);

    await league.request("/api/refused/r-1", { method: "DELETE" });
    const [url, init] = asked.mock.calls.at(-1)! as unknown as [string, RequestInit];
    expect(new URL(url).pathname).toBe("/app-data/sets/set-everyone/refused/r-1");
    expect(init.method).toBe("DELETE");

    const signIn = { error: "Sign this computer in", code: "sign-in" };
    vi.stubGlobal("fetch", async () => Response.json(signIn, { status: 401 }));
    const closed = await league.request("/api/entries");
    expect(closed.status).toBe(401);
    expect(await closed.json()).toMatchObject({ reason: "sign-in", onComputer: true });
  });

  it("answers 401 without a person, and asks the cloud nothing", async () => {
    const asked = vi.fn();
    vi.stubGlobal("fetch", asked);
    const res = await createApp(async () => null).request("/api/entries");
    expect(res.status).toBe(401);
    expect(asked).not.toHaveBeenCalled();
  });
});
