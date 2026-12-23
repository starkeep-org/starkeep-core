/**
 * @vitest-environment jsdom
 *
 * The library in pages: the browser's half of the list, Drive's real routes and
 * the fake data server, with the library changing between two pages.
 *
 * A page border is where a file gets lost or shown twice, and neither looks
 * like an error. So each case scrolls to the end and compares the whole list
 * with the whole library.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "../src/api";
import { LDS_URL } from "../src/lib/drive-client";
import { librarySource, type DriveRecord, type LibraryMore } from "../src/lists";
import type { ListState } from "../src/usePagedList";
import {
  FakeLds,
  fakeRecord,
  installDriveRegistry,
  removeCloudConfig,
  removeDriveRegistry,
  writeCloudConfig,
  type FakeRecord,
} from "./fake-lds";

type List = ListState<DriveRecord, LibraryMore>;

let lds: FakeLds;
let source = librarySource(null);

beforeEach(() => {
  lds = new FakeLds();
  lds.cloud = "signed-in";
  source = librarySource(null);
  installDriveRegistry();
  writeCloudConfig();
  vi.stubGlobal("fetch", (input: string, init?: RequestInit) =>
    input.startsWith(LDS_URL)
      ? lds.handle(input, init)
      : api.fetch(new Request(`http://drive.local${input}`, init)),
  );
});

afterEach(() => {
  removeDriveRegistry();
  removeCloudConfig();
  vi.unstubAllGlobals();
});

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1) + minute * 60_000).toISOString();

function file(id: string, minute: number, over: Partial<FakeRecord> = {}): FakeRecord {
  return fakeRecord({ id, updated_at: at(minute), ...over });
}

/** A file on this computer and in the cloud. */
function synced(id: string, minute: number): void {
  lds.local.push(file(id, minute));
  lds.cloudRecords.push(file(id, minute));
}

async function toTheEnd(list: List): Promise<List> {
  for (let i = 0; list.more.next !== null; i++) {
    expect(i, "the list never ends").toBeLessThan(200);
    list = await source.next(list);
  }
  return list;
}

const ids = (list: List) => list.rows.map((r) => r.id);

/** Every file of the library, the most recently changed first. */
function wholeLibrary(): string[] {
  const here = new Map(lds.local.map((r) => [r.id, r]));
  return [
    ...lds.local.filter((r) => !r.deleted_at),
    ...lds.cloudRecords.filter((r) => !here.has(r.id)),
  ]
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    .map((r) => r.id);
}

function expectWholeLibrary(list: List): void {
  const shown = ids(list);
  expect(new Set(shown).size, "a file is shown twice").toBe(shown.length);
  expect([...shown].sort()).toEqual(wholeLibrary().sort());
  const dates = list.rows.map((r) => r.updated_at!);
  expect(dates).toEqual([...dates].sort().reverse());
}

describe("a library that stays as it is", () => {
  it("reaches every file with one request per 100 files and one more per 500", async () => {
    for (let i = 0; i < 1_200; i++) synced(`f-${i}`, i);
    const first = await source.first();
    expect(ids(first)).toEqual(wholeLibrary().slice(0, 100));
    expect(lds.cloudRequests).toHaveLength(2);

    const list = await toTheEnd(first);
    expect(ids(list)).toEqual(wholeLibrary());
    expect(new Set(list.rows.map((r) => r.sync_status))).toEqual(new Set(["synced"]));
    expect(lds.cloudRequests).toHaveLength(12 + 3);
  });

  it("places a file that only the cloud lists at its date, and a known file at this computer's date", async () => {
    for (let i = 0; i < 300; i++) synced(`f-${i}`, i * 10);
    lds.cloudRecords.push(file("away-new", 2_995), file("away-old", 5));
    // The cloud has not heard of this file's latest change here.
    lds.local.find((r) => r.id === "f-10")!.updated_at = at(9_000);

    const list = await toTheEnd(await source.first());
    expectWholeLibrary(list);
    expect(ids(list).slice(0, 2)).toEqual(["f-10", "away-new"]);
    expect(ids(list).slice(-2)).toEqual(["away-old", "f-0"]);
    expect(list.rows.filter((r) => r.sync_status === "cloud-only").map((r) => r.id)).toEqual([
      "away-new",
      "away-old",
    ]);
  });

  it("pages through a cloud whose files this computer has not received yet", async () => {
    for (let i = 0; i < 1_150; i++) lds.cloudRecords.push(file(`away-${i}`, 100 + i));
    synced("oldest", 1);
    const first = await source.first();
    expect(first.rows).toHaveLength(100);
    expectWholeLibrary(await toTheEnd(first));
  });

  it("keeps every file of one moment that lies across a page border", async () => {
    for (let i = 0; i < 350; i++) synced(`same-${i}`, 7);
    expectWholeLibrary(await toTheEnd(await source.first()));
  });

  it("pages through one type", async () => {
    for (let i = 0; i < 400; i++) {
      synced(`f-${i}`, i);
      if (i % 2 === 0) lds.local.at(-1)!.type = lds.cloudRecords.at(-1)!.type = "document/pdf";
    }
    source = librarySource("document/pdf");
    const list = await toTheEnd(await source.first());
    expect(list.rows).toHaveLength(200);
    expect(new Set(list.rows.map((r) => r.type))).toEqual(new Set(["document/pdf"]));
  });
});

describe("a library that changes between two pages", () => {
  beforeEach(() => {
    for (let i = 0; i < 400; i++) synced(`f-${i}`, i);
  });

  it("neither skips nor repeats a file after a delete", async () => {
    let list = await source.next(await source.first());
    for (const id of ["f-399", "f-250", "f-100"]) {
      Object.assign(lds.local.find((r) => r.id === id)!, {
        deleted_at: at(5_000),
        updated_at: at(5_000),
      });
    }
    list = await source.refresh(list);
    expect(list.rows).toHaveLength(198);
    list = await toTheEnd(list);
    expect(list.rows).toHaveLength(397);
    expectWholeLibrary(list);
  });

  it("shows 250 new files at once, without a gap below them", async () => {
    let list = await source.first();
    for (let i = 0; i < 250; i++) synced(`new-${i}`, 1_000 + i);
    list = await source.refresh(list);
    expect(ids(list)).toEqual(wholeLibrary().slice(0, 350));
    expectWholeLibrary(await toTheEnd(list));
  });

  it("moves a changed file to the top, whether or not its old place was loaded", async () => {
    let list = await source.first();
    for (const id of ["f-350", "f-20"]) {
      Object.assign(lds.local.find((r) => r.id === id)!, { updated_at: at(2_000), version: 2 });
    }
    list = await source.refresh(list);
    expect(new Set(ids(list).slice(0, 2))).toEqual(new Set(["f-350", "f-20"]));
    expect(list.rows[0]!.sync_status).toBe("modified-locally");
    expectWholeLibrary(await toTheEnd(list));
  });

  it("puts a file that arrives with an old date in its place, loaded or not", async () => {
    let list = await source.first();
    lds.local.push(file("arrived-350", 350.5), file("arrived-20", 20.5));
    list = await source.refresh(list);
    expect(ids(list)).toContain("arrived-350");
    expect(ids(list)).not.toContain("arrived-20");
    expectWholeLibrary(await toTheEnd(list));
  });

  it("shows a file once that reached this computer after the cloud's list named it", async () => {
    lds.cloudRecords.push(file("late", 399.5));
    let list = await source.first();
    expect(list.rows.find((r) => r.id === "late")!.sync_status).toBe("cloud-only");
    lds.local.push(file("late", 399.5));
    list = await source.refresh(list);
    expect(list.rows.find((r) => r.id === "late")!.sync_status).toBe("synced");
    expectWholeLibrary(await toTheEnd(list));
  });

  it("drops a file that only the cloud listed once the cloud lists it no more", async () => {
    lds.cloudRecords.push(file("away", 399.5));
    let list = await source.first();
    expect(ids(list)).toContain("away");
    lds.cloudRecords = lds.cloudRecords.filter((r) => r.id !== "away");
    list = await source.refresh(list);
    expect(ids(list)).not.toContain("away");
  });

  it("drops a file on screen that the cloud deleted, below the cloud's newest 500 files", async () => {
    for (let i = 0; i < 600; i++) lds.cloudRecords.push(file(`away-${i}`, 1_000 + i));
    let list = await toTheEnd(await source.first());
    expect(ids(list)).toContain("away-5");
    lds.cloudRecords = lds.cloudRecords.filter((r) => r.id !== "away-5");
    document.body.innerHTML = '<table><tr data-record-id="away-5"></tr></table>';
    try {
      list = await source.refresh(list);
    } finally {
      document.body.innerHTML = "";
    }
    expect(ids(list)).not.toContain("away-5");
  });

  // The 150 files on screen take two requests, the first with away-0 and the second with away-149.
  it.each([
    ["/cloud/data/records", 503, "away-0"],
    ["/cloud/data/records", 503, "away-149"],
    ["/cloud/data/records", 403, "away-149"],
    ["/data/records", 500, "away-149"],
  ])("keeps every file on screen when %s answers %i about %s", async (path, status, asked) => {
    for (let i = 0; i < 700; i++) lds.cloudRecords.push(file(`away-${i}`, 1_000 + i));
    const list = await toTheEnd(await source.first());
    document.body.innerHTML = `<table>${Array.from({ length: 150 }, (_, i) => `<tr data-record-id="away-${i}"></tr>`).join("")}</table>`;
    const answer = lds.handle.bind(lds);
    let failed = 0;
    vi.spyOn(lds, "handle").mockImplementation(async (input, init) => {
      const url = new URL(input);
      if (url.pathname !== path || !url.searchParams.get("where")?.includes(`"${asked}"`)) {
        return answer(input, init);
      }
      failed++;
      return Response.json({ error: "no answer" }, { status });
    });
    try {
      // A refresh that fails as a whole leaves the list as it was.
      const after = await source.refresh(list).catch(() => list);
      expect(failed).toBeGreaterThan(0);
      expect(ids(after)).toEqual(ids(list));
    } finally {
      document.body.innerHTML = "";
    }
  });

  it("asks the cloud about nothing but its newest files when nothing changed", async () => {
    const list = await toTheEnd(await source.first());
    lds.cloudRequests = [];
    expect(await source.refresh(list)).toEqual(list);
    expect(lds.cloudRequests).toHaveLength(1);
  });
});

describe("a cloud that stops answering", () => {
  it("keeps paging through this computer's files, and adds the cloud's once it answers", async () => {
    for (let i = 0; i < 250; i++) synced(`f-${i}`, i);
    lds.cloudRecords.push(file("away-new", 249.5), file("away-old", 0.5));
    lds.cloud = "unreachable";
    let list = await toTheEnd(await source.first());
    expect(list.rows).toHaveLength(250);
    expect(new Set(list.rows.map((r) => r.sync_status))).toEqual(new Set(["unknown"]));

    lds.cloud = "signed-in";
    list = await toTheEnd(await source.refresh(list));
    expectWholeLibrary(list);
  });

  it("continues where it was after one failed page", async () => {
    for (let i = 0; i < 1_100; i++) synced(`f-${i}`, i);
    lds.cloudRecords.push(file("away", 450.5));
    let list = await source.first();
    lds.cloud = "unreachable";
    for (let i = 0; i < 6; i++) list = await source.next(list);
    expect(list.more.cloud!.available).toBe(false);
    lds.cloud = "signed-in";
    expectWholeLibrary(await toTheEnd(list));
  });
});

/** A small generator with a seed, so that a failing library can be run again. */
function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("any library, with any change between any two pages", () => {
  it("shows every file once and in order at the end", async () => {
    for (let seed = 1; seed <= 60; seed++) {
      const next = random(seed);
      const upTo = (n: number) => Math.floor(next() * n);
      lds.local = [];
      lds.cloudRecords = [];
      // Few distinct moments, so that many files share one.
      const moments = 1 + upTo(400);
      const both = upTo(700);
      for (let i = 0; i < both; i++) synced(`both-${i}`, upTo(moments));
      const away = upTo(next() < 0.5 ? 20 : 900);
      for (let i = 0; i < away; i++) lds.cloudRecords.push(file(`away-${i}`, upTo(moments)));

      let clock = 1_000;
      const change = (n: number) => {
        const live = lds.local.filter((r) => !r.deleted_at);
        const any = live[upTo(live.length)];
        const here = new Set(lds.local.map((r) => r.id));
        const waiting = lds.cloudRecords.filter((r) => !here.has(r.id));
        const kind = upTo(5);
        if (kind === 0) synced(`new-${n}`, clock++);
        else if (kind === 1) synced(`arrived-${n}`, upTo(moments));
        else if (kind === 2 && any) {
          any.updated_at = any.deleted_at = at(clock++);
          if (next() < 0.5) lds.cloudRecords = lds.cloudRecords.filter((r) => r.id !== any.id);
        } else if (kind === 3 && any) {
          any.updated_at = at(clock++);
          any.version += 1;
        } else {
          for (const r of waiting.slice(0, upTo(300))) lds.local.push({ ...r });
        }
      };

      let list = await source.first();
      for (let n = 0; n < 400; n++) {
        if (next() < 0.4) {
          for (let i = upTo(4); i >= 0; i--) change(n * 10 + i);
          // The event reaches the page while the next page may already load.
          if (list.more.next !== null && next() < 0.5) list = await source.next(list);
          list = await source.refresh(list);
        }
        if (list.more.next === null) break;
        list = await source.next(list);
      }
      list = await toTheEnd(list);
      try {
        expectWholeLibrary(list);
      } catch (err) {
        throw new Error(`library of seed ${seed}: ${(err as Error).message}`);
      }
    }
  }, 60_000);
});
