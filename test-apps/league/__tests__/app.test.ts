/**
 * League's routes against testkit's stand-in for the cloud, and its manifest
 * against the installer's check.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateManifest } from "@starkeep/admin-manifest";
import type { FakeSharedData } from "@starkeep/testkit";
import manifest from "../starkeep.manifest.json" with { type: "json" };
import { createApp } from "../src/app.js";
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
  todos: { id: string; title: string; done: boolean; created_by: string }[];
}

async function load(person: string): Promise<Loaded> {
  const res = await request(person, "GET", "/api/entries");
  expect(res.status).toBe(200);
  return ((await res.json()) as { value: Loaded }).value;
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

  it("answers 401 without a person, and asks the cloud nothing", async () => {
    const asked = vi.fn();
    vi.stubGlobal("fetch", asked);
    const res = await createApp(async () => null).request("/api/entries");
    expect(res.status).toBe(401);
    expect(asked).not.toHaveBeenCalled();
  });
});
