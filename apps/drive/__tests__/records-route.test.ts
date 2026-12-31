/**
 * Tests for GET /api/records and POST /api/records/states: the rows of Drive's
 * library, and the sync state each one carries.
 *
 * The rows are the whole of Drive's product claim: one list covering data that
 * lives on this computer, in the cloud, or in both, with each row saying which.
 * `sync-status.test.ts` covers the decision per file. Here the real client and
 * routes run against the fake data server, so what is under test is what Drive
 * asks each side and what it makes of the answers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GET, STATES } from "../src/routes/records";
import {
  FakeLds,
  fakeRecord,
  installDriveRegistry,
  removeCloudConfig,
  removeDriveRegistry,
  writeCloudConfig,
  type FakeRecord,
} from "./fake-lds";

interface Row {
  id: string;
  sync_status: string;
  known_here: boolean;
  cloud_availability: string | null;
  has_stand_in: boolean;
}
interface Body {
  records: Row[];
  cloud: { configured: boolean; available: boolean; error: string | null };
  error?: string;
}

let lds: FakeLds;

beforeEach(() => {
  lds = new FakeLds();
  lds.cloud = "signed-in";
  installDriveRegistry();
  writeCloudConfig();
  vi.stubGlobal("fetch", (input: string, init?: RequestInit) => lds.handle(input, init));
});

afterEach(() => {
  removeDriveRegistry();
  removeCloudConfig();
  vi.unstubAllGlobals();
});

async function list(query = ""): Promise<Body> {
  const res = await GET(new Request(`http://drive.local/api/records${query}`));
  expect(res.status).toBe(200);
  return (await res.json()) as Body;
}

function states(body: unknown): Promise<Response> {
  return STATES(
    new Request("http://drive.local/api/records/states", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );
}

/** A file on this computer. */
function here(id: string, over: Partial<FakeRecord> = {}): FakeRecord {
  const record = fakeRecord({ id, ...over });
  lds.local.push(record);
  lds.bytesHere.add(id);
  return record;
}

/** A file whose entry the cloud lists. */
function there(id: string, over: Partial<FakeRecord> = {}): FakeRecord {
  const record = fakeRecord({ id, ...over });
  lds.cloudRecords.push(record);
  return record;
}

const statusOf = (body: Body) => Object.fromEntries(body.records.map((r) => [r.id, r.sync_status]));

describe("GET /api/records, the sync state of each row", () => {
  it("says synced only for a file the cloud found in its storage", async () => {
    for (const id of ["held", "uploading", "refused", "unlisted"]) here(id);
    for (const id of ["held", "uploading", "refused"]) there(id);
    lds.cloudFiles.set("uploading", "awaiting-upload");
    lds.cloudFiles.set("refused", "check-fails");

    expect(statusOf(await list())).toEqual({
      held: "synced",
      uploading: "local-only",
      refused: "unknown",
      unlisted: "local-only",
    });
  });

  it("tells a file in the cloud from one that another device still has to upload", async () => {
    there("held");
    there("on-the-phone");
    lds.cloudFiles.set("on-the-phone", "awaiting-upload");

    const body = await list();
    expect(statusOf(body)).toEqual({ held: "cloud-only", "on-the-phone": "not-in-cloud-yet" });
    expect(body.records.map((r) => r.known_here)).toEqual([false, false]);
  });

  it("does not list a file the member deleted here while the cloud still lists it", async () => {
    here("gone", { deleted_at: "2026-02-01T00:00:00.000Z" });
    there("gone");

    expect((await list()).records).toEqual([]);
  });

  it("asks the cloud for one list and for the states of the page's own files", async () => {
    for (let i = 0; i < 250; i++) {
      here(`f-${i}`);
      there(`f-${i}`);
    }
    const body = await list();
    expect(body.records).toHaveLength(100);
    expect(new Set(body.records.map((r) => r.sync_status))).toEqual(new Set(["synced"]));
    const [listing, states, ...others] = lds.cloudRequests;
    expect(others).toEqual([]);
    expect(listing!.searchParams.get("include")).toBeNull();
    expect(states!.searchParams.get("include")).toBe("stand-in-urls");
    const asked = JSON.parse(states!.searchParams.get("where")!) as { id: { in: string[] } };
    expect(asked.id.in).toEqual(body.records.map((r) => r.id));
  });

  it("carries the cloud's archive state", async () => {
    here("a");
    there("a");
    here("b");
    lds.cloudFiles.set("a", "archived");

    const rows = new Map((await list()).records.map((r) => [r.id, r]));
    expect(rows.get("a")).toMatchObject({ sync_status: "synced", cloud_availability: "archived" });
    expect(rows.get("b")).toMatchObject({ cloud_availability: null });
    expect(rows.get("a")).not.toHaveProperty("availability");
  });

  it("says whether the cloud holds a stand-in for the row", async () => {
    // Drive offers a stand-in link only when one exists. A size answered by
    // the original itself, or one with no record yet, is not a stand-in.
    const sizes = (...entries: Array<[string, string | null]>) =>
      ({
        stand_ins: { sizes: entries.map(([role, record_id]) => ({ role, record_id })) },
      }) as Partial<FakeRecord>;
    here("with");
    there("with", sizes(["original", "with"], ["smaller", "child-1"]));
    here("self");
    there("self", sizes(["original", "self"], ["canonical", "self"]));
    here("none");
    there("none", sizes(["smaller", null]));
    here("here");
    there("away", sizes(["canonical", "child-2"]));

    const rows = (await list()).records;
    expect(Object.fromEntries(rows.map((r) => [r.id, r.has_stand_in]))).toEqual({
      with: true,
      self: false,
      none: false,
      here: false,
      away: true,
    });
    expect(rows[0]).not.toHaveProperty("stand_ins");
  });

  it("orders the merged list newest first", async () => {
    here("old", { updated_at: "2026-01-01T00:00:00.000Z" });
    here("new", { updated_at: "2026-06-01T00:00:00.000Z" });
    there("middle", { updated_at: "2026-03-01T00:00:00.000Z" });

    expect((await list()).records.map((r) => r.id)).toEqual(["new", "middle", "old"]);
  });

  it("filters both sides by type", async () => {
    here("pic");
    here("doc", { type: "document/pdf" });
    there("away-pic");
    there("away-doc", { type: "document/pdf" });

    const ids = (await list("?type=document%2Fpdf")).records.map((r) => r.id);
    expect(ids.sort()).toEqual(["away-doc", "doc"]);
  });
});

describe("GET /api/records, the cloud half is best-effort", () => {
  it("says unknown for every file while a set-up cloud cannot be reached", async () => {
    here("a");
    lds.cloud = "unreachable";

    const body = await list();
    expect(statusOf(body)).toEqual({ a: "unknown" });
    expect(body.cloud).toEqual({
      configured: true,
      filesStayHere: false,
      available: false,
      error: "cloud request failed: fetch failed",
    });
  });

  it("says local-only on a computer without a cloud", async () => {
    here("a");
    lds.cloud = "none";
    removeCloudConfig();

    const body = await list();
    expect(statusOf(body)).toEqual({ a: "local-only" });
    expect(body.cloud).toMatchObject({ configured: false, available: false });
  });

  it("keeps the rows a cloud listed when it stops answering in between", async () => {
    there("away");
    const handle = lds.handle.bind(lds);
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
      if (input.includes("include=stand-in-urls")) lds.cloud = "unreachable";
      return handle(input, init);
    });

    const body = await list();
    expect(statusOf(body)).toEqual({ away: "unknown" });
    expect(body.cloud.available).toBe(false);
  });
});

describe("GET /api/records, the local half is required", () => {
  it("answers 503 when Drive is not installed on this computer", async () => {
    removeDriveRegistry();
    const res = await GET(new Request("http://drive.local/api/records"));
    expect(res.status).toBe(503);
    expect(((await res.json()) as Body).error).toContain("not installed");
  });

  it("answers 502 when the data server does not answer", async () => {
    lds.running = false;
    const res = await GET(new Request("http://drive.local/api/records"));
    expect(res.status).toBe(502);
    expect(((await res.json()) as Body).error).toContain("fetch failed");
  });
});

describe("POST /api/records/states", () => {
  it("answers with the rows of the files as they are now", async () => {
    here("a");
    there("a");
    lds.cloudFiles.set("a", "awaiting-upload");
    expect(statusOf((await (await states({ ids: ["a"] })).json()) as Body)).toEqual({
      a: "local-only",
    });

    lds.cloudFiles.delete("a");
    expect(statusOf((await (await states({ ids: ["a"] })).json()) as Body)).toEqual({
      a: "synced",
    });
  });

  it("refuses more than 100 files, and anything that is not a list of IDs", async () => {
    const many = Array.from({ length: 101 }, (_, i) => `f-${i}`);
    for (const body of [{ ids: many }, { ids: "a" }, { ids: [1] }, {}, null]) {
      expect((await states(body)).status).toBe(400);
    }
    expect(lds.cloudRequests).toEqual([]);
  });
});
