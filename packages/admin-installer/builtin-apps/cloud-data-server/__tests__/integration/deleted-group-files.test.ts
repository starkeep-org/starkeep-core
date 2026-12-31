/**
 * The removal of the files of deleted groups (STA-625). The property that leads: a
 * confirmed file goes only when the group's own record says that the group is
 * deleted. Whatever else the lists answer, every file stays.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSharedTable } from "@starkeep/admin-manifest";
import { EVERYONE_SET_ID } from "@starkeep/protocol-primitives";
import type { DatabaseClient } from "@starkeep/storage-aurora-dsql";
import { removeFilesOfDeletedGroups } from "../../src/deleted-group-files.js";
import { openLocalCloud, type LocalCloud } from "../local-cloud.js";

const [APP, OTHER_APP] = ["league", "planner"];
const id = (n: number) => `set-00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [LIVING, DELETED, SECOND, UNKNOWN] = [id(1), id(2), id(3), id(9)];
const table: AppSharedTable = {
  name: "tasks",
  columns: [{ name: "id", type: "text", notNull: true, primaryKey: true }],
  indexes: [],
  changeBy: "everyone",
  in: "groups",
};

let cloud: LocalCloud<"olga">;
beforeAll(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const app = { shared: [table], files: { everyone: true, groups: true } };
  cloud = await openLocalCloud({ [APP]: app, [OTHER_APP]: app }, { olga: { name: "Olga" } });
});
afterAll(() => cloud.close());

const client: DatabaseClient = {
  query: async (text: string, values?: unknown[]) => ({
    rows: (await cloud.database.query(text, values)).rows as Record<string, unknown>[],
  }),
  end: async () => {},
};
const addGroup = (group: string, deleted: boolean, app = APP) =>
  cloud.database.query(
    `INSERT INTO platform.app_groups (app_id, id, owner_user_id, deleted_at_ms) VALUES ($1, $2, 'olga', $3)`,
    [app, group, deleted ? 1_790_000_000_000 : null],
  );
const addFiles = async (owner: string, count: number, app = APP) => {
  for (let i = 0; i < count; i++) {
    await cloud.database.query(
      `INSERT INTO app_data.${app}___starkeep_shared_files
         (user_id, id, mime_type, size_bytes, content_hash, created_by, created_at, kept_at)
       VALUES ($1, $2, 'image/png', 7, 'h', 'olga', now(), CASE WHEN $3 THEN now() END)`,
      [owner, randomUUID(), i % 3 !== 2],
    );
  }
};
/** How many files of each set and group take room, in both apps. */
const taking = async () => {
  const counts: Record<string, number> = {};
  for (const app of [APP, OTHER_APP]) {
    const { rows } = await cloud.database.query<{ user_id: string; n: number }>(
      `SELECT user_id, count(*)::int AS n FROM app_data.${app}___starkeep_shared_files
        WHERE removed_at IS NULL GROUP BY user_id`,
    );
    for (const { user_id, n } of rows) counts[`${app} ${user_id}`] = n;
  }
  return counts;
};

/** One living and one deleted group with files, beside files of all users. */
beforeEach(async () => {
  await cloud.reset();
  await addGroup(LIVING, false);
  await addGroup(DELETED, true);
  for (const owner of [LIVING, DELETED, EVERYONE_SET_ID]) await addFiles(owner, 3);
});

type Row = Record<string, unknown>;
/** Run the removal with a read of the lists that answers what `answer` makes of the true rows. */
const removeWith = (
  { appId = APP, candidate }: { appId?: string; candidate?: string } = {},
  answer: (rows: Row[]) => Row[] = (rows) => rows,
) =>
  removeFilesOfDeletedGroups(
    { appId, ...(candidate === undefined ? {} : { candidate }) },
    {
      client,
      openPlatform: async () => ({
        ...client,
        query: async (text: string, values?: unknown[]) => ({
          rows: answer((await client.query(text, values)).rows as Row[]),
        }),
      }),
    },
  );

describe("the files of a deleted group", () => {
  it.each([undefined, DELETED])(
    "go alone, whether a caller names it or not (%s)",
    async (candidate) => {
      const files = await removeWith({ ...(candidate ? { candidate } : {}) });
      expect(files).toHaveLength(3);
      expect(new Set(files.map((file) => file.ownerId))).toEqual(new Set([DELETED]));
      expect(await taking()).toEqual({ [`league ${LIVING}`]: 3, "league set-everyone": 3 });
      // A second time finds nothing.
      expect(await removeWith({ ...(candidate ? { candidate } : {}) })).toEqual([]);
    },
  );

  it("go from every deleted group of the app, over more than one batch", async () => {
    await addGroup(SECOND, true);
    await cloud.database.query(
      `INSERT INTO app_data.league___starkeep_shared_files
         (user_id, id, mime_type, size_bytes, content_hash, created_by, created_at, kept_at)
       SELECT $1, gen_random_uuid()::text, 'image/png', 7, 'h', 'olga', now(), now()
         FROM generate_series(1, 2100)`,
      [SECOND],
    );
    expect(await removeWith()).toHaveLength(2103);
    expect(await taking()).toEqual({ [`league ${LIVING}`]: 3, "league set-everyone": 3 });
  });

  it("stay marked at the time of their first removal", async () => {
    const files = "app_data.league___starkeep_shared_files";
    await cloud.database.query(
      `UPDATE ${files} SET kept_at = NULL, removed_at = now() - interval '3 days' WHERE user_id = $1`,
      [DELETED],
    );
    await addFiles(DELETED, 1);
    expect(await removeWith()).toHaveLength(1);
    const { rows } = await cloud.database.query(
      `SELECT 1 FROM ${files} WHERE user_id = $1 AND removed_at < now() - interval '2 days'`,
      [DELETED],
    );
    expect(rows).toHaveLength(3);
  });
});

describe("every file stays", () => {
  /** Nothing changed, whatever the caller asked for. */
  const staysWhole = async (work: () => Promise<unknown[]>) => {
    const before = await taking();
    expect(await work()).toEqual([]);
    expect(await taking()).toEqual(before);
  };

  it.each([
    ["a living group", LIVING],
    ["the set of all users", EVERYONE_SET_ID],
    ["a group without a record", UNKNOWN],
    ["a person", "olga"],
    ["a deleted group in capital letters", DELETED.toUpperCase()],
    ["nothing", ""],
  ])("when the caller names %s", async (_what, candidate) => {
    await addFiles(UNKNOWN, 2);
    await addFiles("olga", 2);
    await staysWhole(() => removeWith({ candidate }));
  });

  it("when a record of the set of all users says that it is deleted", async () => {
    await addGroup(EVERYONE_SET_ID, true);
    await staysWhole(() => removeWith({ candidate: EVERYONE_SET_ID }));
    await removeWith();
    expect(await taking()).toEqual({ [`league ${LIVING}`]: 3, "league set-everyone": 3 });
  });

  it("when only the group of another app with the same ID is deleted", async () => {
    await addGroup(SECOND, true, OTHER_APP);
    await addFiles(SECOND, 2);
    await addFiles(SECOND, 2, OTHER_APP);
    await staysWhole(() => removeWith({ candidate: SECOND }));
    await addGroup(SECOND, false);
    await staysWhole(() => removeWith({ candidate: SECOND }));
    // The other app finds its own deleted group, and only that one.
    expect(await removeWith({ appId: OTHER_APP })).toHaveLength(2);
    expect((await taking())[`league ${SECOND}`]).toBe(2);
  });

  const read: Record<string, (rows: Row[]) => Row[]> = {
    fails: () => {
      throw new Error("connection terminated");
    },
    "is empty": () => [],
    "misses the living group": (rows) => rows.filter((row) => row["id"] !== LIVING),
    "misses the deleted group": (rows) => rows.filter((row) => row["id"] !== DELETED),
    "names no time": (rows) => rows.map(({ app_id, id }) => ({ app_id, id })),
    "gives a time that is none": (rows) => rows.map((row) => ({ ...row, deleted_at_ms: "soon" })),
    "gives the time zero": (rows) => rows.map((row) => ({ ...row, deleted_at_ms: "0" })),
    "names another app": (rows) =>
      rows.map((row) => ({ ...row, app_id: OTHER_APP, deleted_at_ms: "5" })),
    "names other groups": (rows) =>
      rows.map((row) => ({ ...row, id: UNKNOWN, deleted_at_ms: "5" })),
  };
  it.each(Object.entries(read))("when the read of the lists %s", async (_what, answer) => {
    await staysWhole(() => removeWith({}, answer));
  });

  it("when no connection to the lists opens", async () => {
    await staysWhole(() =>
      removeFilesOfDeletedGroups(
        { appId: APP },
        { client, openPlatform: () => Promise.reject(new Error("refused")) },
      ),
    );
  });
});
