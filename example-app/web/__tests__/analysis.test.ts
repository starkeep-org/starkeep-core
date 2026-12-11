/**
 * Notes store UTC timestamps. The analysis route must count each note on the
 * day the user saw, not on the UTC day.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TABLES } from "@example-app/common";
import * as api from "../src/browser/api.js";
import { NOTES_BY_DAY, notesByDay } from "../src/server/analysis.js";

/** The notes the platform's snapshot holds, as `updated_on` values in UTC. */
const snapshot = vi.hoisted(() => ({ notes: [] as string[] }));

// The platform's snapshot helper, over an in-memory copy of `snapshot.notes`,
// so the page's request runs the route's own SQL.
vi.mock("@starkeep/app-client/snapshot", async (importOriginal) => {
  const { DatabaseSync: Db } = await import("node:sqlite");
  const { TABLES: tables } = await import("@example-app/common");
  return {
    ...(await importOriginal<typeof import("@starkeep/app-client/snapshot")>()),
    createSnapshotSql: () => ({
      query: async (_req: unknown, q: { sql: string; params?: unknown[] }) => {
        const db = new Db(":memory:");
        db.exec(
          `CREATE TABLE ${tables.notes} (record_id TEXT, note TEXT, pinned INTEGER, updated_on TEXT)`,
        );
        const insert = db.prepare(`INSERT INTO ${tables.notes} VALUES (?, 'n', 0, ?)`);
        snapshot.notes.forEach((at, i) => insert.run(`N${i}`, at));
        const rows = db.prepare(q.sql).all(...((q.params ?? []) as string[]));
        return { rows, loadedAt: 1 };
      },
      clear: () => {},
    }),
  };
});

function days(offset: string): unknown[] {
  const db = new DatabaseSync(":memory:");
  db.exec(
    `CREATE TABLE ${TABLES.notes} (record_id TEXT, note TEXT, pinned INTEGER, updated_on TEXT)`,
  );
  // 01:00 UTC on the 16th is 20:00 on the 15th in New York (UTC-5).
  db.prepare(
    `INSERT INTO ${TABLES.notes} VALUES ('A', 'late', 0, '2026-11-16T01:00:00.000Z')`,
  ).run();
  db.prepare(`INSERT INTO ${TABLES.notes} VALUES ('B', 'undated', 0, NULL)`).run();
  return db
    .prepare(NOTES_BY_DAY)
    .all(offset)
    .map((row) => row["day"]);
}

describe("NOTES_BY_DAY", () => {
  it("buckets a UTC timestamp by the caller's day", () => {
    expect(days("-300 minutes")).toEqual(["2026-11-15", null]);
    expect(days("0 minutes")).toEqual(["2026-11-16", null]);
  });
});

describe("notesByDay", () => {
  it.each(["abc", "1.5", "900"])("refuses utcOffset=%s", async (utcOffset) => {
    const res = await notesByDay(
      new Request(`http://localhost/api/notes-by-day?utcOffset=${utcOffset}`),
    );
    expect(res.status).toBe(400);
  });
});

describe("Notes per day on the page", () => {
  const zone = process.env.TZ;
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    snapshot.notes = [];
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });

  // STA-157: the page sends its current offset, so a note from before a
  // daylight-saving change shifts by an hour.
  it.fails(
    "counts a note from before a daylight-saving change on the day the member saved it (APP-DEV-129)",
    async () => {
      // New York moved its clocks forward on 2026-03-08. The member saved the
      // note at 23:30 on 2026-03-06, then UTC-5, and refreshes on 2026-03-12.
      process.env.TZ = "America/New_York";
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-12T15:00:00.000Z") });
      snapshot.notes = ["2026-03-07T04:30:00.000Z"];
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) =>
        notesByDay(new Request(new URL(url, "http://127.0.0.1:4100"), init)),
      );

      const { rows } = await api.notesByDay(Date.now());

      expect(rows.map((r) => [r.day, r.notes])).toEqual([["2026-03-06", 1]]);
    },
  );
});
