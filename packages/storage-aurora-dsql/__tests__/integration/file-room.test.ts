/**
 * The room that the files of an app take, over the set of all its users and its
 * groups (STA-625): the sum behind the limit, and the leftovers. Random files meet
 * a second version of both rules that shares no code with the statements.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { EVERYONE_SET_ID } from "@starkeep/protocol-primitives";
import { DsqlFileRoom, type StoredFile } from "../../src/app-syncable/file-room.js";
import { DsqlSharedFiles } from "../../src/app-syncable/shared-files.js";
import { assertOwnerScoped } from "../../src/owner-scope.js";
import { guardedClient } from "../shared-entries-cloud.js";

let pg: PGlite;
const statements: string[] = [];
const client = () =>
  guardedClient(pg, (sql) => {
    assertOwnerScoped(sql);
    statements.push(sql);
  });

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  await pg.exec("CREATE SCHEMA app_data");
  for (const app of ["league", "planner"]) {
    await pg.exec(`CREATE TABLE app_data.${app}___starkeep_shared_files (
      user_id text NOT NULL, id text NOT NULL, mime_type text NOT NULL, size_bytes bigint NOT NULL,
      content_hash text NOT NULL, created_by text NOT NULL, created_at timestamptz NOT NULL,
      kept_at timestamptz, removed_at timestamptz, PRIMARY KEY (user_id, id))`);
  }
});
afterAll(() => pg.close());
beforeEach(async () => {
  statements.length = 0;
  await pg.exec("TRUNCATE app_data.league___starkeep_shared_files");
  await pg.exec("TRUNCATE app_data.planner___starkeep_shared_files");
});

/** Ages in minutes, or null for a time that is not set. */
interface File extends StoredFile {
  readonly bytes: number;
  readonly started: number;
  readonly kept: number | null;
  readonly removed: number | null;
}

async function store(app: string, { ownerId, id, bytes, started, kept, removed }: File) {
  await pg.query(
    `INSERT INTO app_data.${app}___starkeep_shared_files VALUES
       ($1, $2, 'image/png', $3, 'h', 'anna', now() - $4 * interval '1 minute',
        now() - $5::int * interval '1 minute', now() - $6::int * interval '1 minute')`,
    [ownerId, id, bytes, started, kept, removed],
  );
}

const names = (files: readonly StoredFile[]) => files.map((f) => `${f.ownerId}/${f.id}`).sort();
const isLeftover = ({ started, kept, removed }: File) =>
  kept === null && (removed === null ? started : removed) > 120;

/** Numbers that a failure can repeat (mulberry32). */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

it("counts and finds the same files as a plain list of rules, over random files in random groups", async () => {
  const met = { files: 0, leftovers: 0, sameId: 0 };
  for (let round = 0; round < 60; round++) {
    const next = random(round);
    const upTo = (n: number) => Math.floor(next() * n);
    await pg.exec("TRUNCATE app_data.league___starkeep_shared_files");
    const owners = [EVERYONE_SET_ID, `set-${randomUUID()}`, `set-${randomUUID()}`];
    const ids = Array.from({ length: 8 }, () => randomUUID());
    const files = new Map<string, File>();
    for (let i = 0; i < 20; i++) {
      const removed = next() < 0.3 ? [1, 119, 121, 900][upTo(4)]! : null;
      const file: File = {
        ownerId: owners[upTo(3)]!,
        id: ids[upTo(8)]!,
        bytes: upTo(1000) * 1_000_000,
        started: [2, 119, 121, 5000][upTo(4)]!,
        kept: removed === null && next() < 0.5 ? 1 : null,
        removed,
      };
      const name = names([file])[0]!;
      if (files.has(name)) continue;
      files.set(name, file);
      await store("league", file);
    }
    const all = [...files.values()];
    met.files += all.length;
    met.sameId += all.length - new Set(all.map(({ id }) => id)).size;
    // The files of another app count for nothing.
    await store("planner", { ...all[0]!, ownerId: owners[1]!, id: randomUUID(), started: 5000 });

    const room = new DsqlFileRoom(client(), "league");
    const sum = all.reduce((n, f) => (f.removed === null ? n + f.bytes : n), 0);
    expect(await room.totalBytes(), `round ${round}`).toBe(sum);
    const taking = new Set(all.filter((f) => f.removed === null).map((f) => f.ownerId));
    expect((await room.owners()).sort(), `round ${round}`).toEqual([...taking].sort());
    const old = all.filter(isLeftover);
    met.leftovers += old.length;
    expect(names(await room.leftovers(100)), `round ${round}`).toEqual(names(old));
    expect(await room.leftovers(2)).toHaveLength(Math.min(2, old.length));

    // A caller that names every file still deletes the leftovers alone.
    await room.forget(all);
    const { rows } = await pg.query<{ name: string }>(
      `SELECT user_id || '/' || id AS name FROM app_data.league___starkeep_shared_files ORDER BY 1`,
    );
    expect(
      rows.map((row) => row.name),
      `round ${round}`,
    ).toEqual(names(all.filter((file) => !isLeftover(file))));
  }
  for (const [what, times] of Object.entries(met)) expect(times, what).toBeGreaterThan(50);
});

it("counts nothing without files, and forgets a file in its own group alone", async () => {
  const room = new DsqlFileRoom(client(), "league");
  expect(await room.totalBytes()).toBe(0);
  expect(await room.leftovers(20)).toEqual([]);
  await room.forget([]);

  const [trip, garden] = [`set-${randomUUID()}`, `set-${randomUUID()}`];
  const id = randomUUID();
  const old = { id, bytes: 5, started: 500, kept: null, removed: null };
  await store("league", { ...old, ownerId: trip });
  await store("league", { ...old, ownerId: garden });
  await room.forget([{ ownerId: trip, id }]);
  expect(await room.leftovers(20)).toEqual([{ ownerId: garden, id }]);
});

it("reads sizes, owners and IDs alone", async () => {
  const room = new DsqlFileRoom(client(), "league");
  await room.totalBytes();
  await room.leftovers(20);
  await room.owners();
  expect(statements).toHaveLength(3);
  for (const sql of statements) {
    expect(sql).not.toMatch(/mime_type|content_hash|created_by/);
  }
});

it("removes all files of one group in batches, and none of another", async () => {
  const [trip, garden] = [`set-${randomUUID()}`, `set-${randomUUID()}`];
  const ids = Array.from({ length: 5 }, () => randomUUID());
  for (const [i, id] of ids.entries()) {
    const file = { id, bytes: 5, started: 9, kept: i % 2 ? 3 : null, removed: null };
    for (const ownerId of [trip, garden]) await store("league", { ...file, ownerId });
  }
  const inTrip = new DsqlSharedFiles(client(), "league", trip);
  const removed = [await inTrip.removeAll(3), await inTrip.removeAll(3), await inTrip.removeAll(3)];
  expect(removed.map((batch) => batch.length)).toEqual([3, 2, 0]);
  expect(removed.flat().sort()).toEqual([...ids].sort());
  const room = new DsqlFileRoom(client(), "league");
  // Two hours later, the cleanup finds each one, confirmed before or not.
  await pg.exec(
    `UPDATE app_data.league___starkeep_shared_files SET removed_at = removed_at - interval '3 hours'`,
  );
  expect((await room.leftovers(20)).map(({ id }) => id).sort()).toEqual([...ids].sort());
  expect(await room.owners()).toEqual([garden]);
  expect(await room.totalBytes()).toBe(25);
  expect((await inTrip.keptTypes(ids)).size).toBe(0);
  expect((await new DsqlSharedFiles(client(), "league", garden).keptTypes(ids)).size).toBe(2);
});

it("names the removed files in the order of their IDs, whatever order the database answers", async () => {
  const trip = `set-${randomUUID()}`;
  const ids = Array.from({ length: 6 }, () => randomUUID());
  for (const id of ids) {
    await store("league", { ownerId: trip, id, bytes: 5, started: 9, kept: 3, removed: null });
  }
  const sql = client();
  const reversed = {
    query: async (text: string, values?: unknown[]) => {
      const { rows } = await sql.query(text, values);
      return { rows: /^update/.test(text) ? [...rows].reverse() : rows };
    },
    end: async () => {},
  };
  const removed = await new DsqlSharedFiles(reversed, "league", trip).removeAll(10);
  expect(removed).toEqual([...ids].sort());
});

it("reaches one group through its own class", async () => {
  const [trip, garden] = [`set-${randomUUID()}`, `set-${randomUUID()}`];
  const file = { mimeType: "image/png", sizeBytes: 5, contentHash: "h" };
  const id = randomUUID();
  const inTrip = new DsqlSharedFiles(client(), "league", trip);
  await inTrip.start(id, "anna", file);
  await inTrip.keep("anna", id);
  const inGarden = new DsqlSharedFiles(client(), "league", garden);
  expect(await inGarden.startedBy("anna", id)).toBeNull();
  expect(await inGarden.keep("anna", id)).toBe(false);
  expect(await inGarden.remove(id)).toBe(false);
  expect((await inGarden.keptTypes([id])).size).toBe(0);
  expect((await inTrip.keptTypes([id])).size).toBe(1);
});
