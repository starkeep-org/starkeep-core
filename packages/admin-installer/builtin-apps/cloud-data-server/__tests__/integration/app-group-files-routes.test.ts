/**
 * Files in the groups of an app (STA-625), through whole requests to a cloud in
 * this process. The property that leads: Starkeep gives a link to a file of a group,
 * stores one there and removes one only for a person who stands on the group's list
 * with the needed right at the moment of the request.
 */
import { randomUUID } from "node:crypto";
import { DeleteObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  keepSharedFile,
  removeSharedFile,
  sharedFileLinks,
  startSharedFile,
} from "@starkeep/app-client";
import type { AppSharedTable } from "@starkeep/admin-manifest";
import { EVERYONE_SET_ID, SHARED_FILES_MAX_BYTES } from "@starkeep/protocol-primitives";
import { DsqlSharedFiles } from "@starkeep/storage-aurora-dsql";
import {
  COUNT_GROUPS_OF_ONE_PERSON,
  DELETED_GROUPS_OF_PERSON,
  DELETE_GROUPS_OF_ONE_PERSON,
  GROUPS_TO_EMPTY,
} from "../../../../src/groups-of-one-person.js";
import {
  countFilesOfPersonsGroups,
  removeFilesOfPersonsGroups,
} from "../../../../scripts/files-of-deleted-groups.js";
import { sharedFileKey } from "../../src/app-shared-files.js";
import { removeFilesOfDeletedGroups } from "../../src/deleted-group-files.js";
import { setFilesSessionPolicy } from "../../src/view-session.js";
import { sha256 } from "../fake-s3.js";
import { openLocalCloud, type Answer, type LocalCloud } from "../local-cloud.js";
import { testGroupScope, testSetScope } from "../test-scope.js";

/** An app with files of all users and in groups, one with files in groups alone, and one without. */
const [BOTH, GROUPS_ALONE, NO_FILES] = ["league", "planner", "notes"];
const SETS = "/app-data/sets";
const id = (n: number) => `set-00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [TRIP, GARDEN, DIARY, NOBODYS] = [id(1), id(2), id(3), id(9)];
const FILES = "app_data.league___starkeep_shared_files";

const table = (name: string, groups = true): AppSharedTable => ({
  name,
  columns: [{ name: "id", type: "text", notNull: true, primaryKey: true }],
  indexes: [],
  changeBy: "everyone",
  ...(groups ? { in: "groups" as const } : {}),
});

type Person = "olga" | "will" | "rita" | "nora" | "ada" | "kim";
let cloud: LocalCloud<Person>;

beforeAll(async () => {
  for (const method of ["error", "warn", "log"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  cloud = await openLocalCloud<Person>(
    {
      [BOTH]: {
        shared: [table("tasks"), table("labels", false)],
        files: { everyone: true, groups: true },
      },
      [GROUPS_ALONE]: { shared: [table("tasks")], files: { groups: true } },
      [NO_FILES]: { shared: [table("tasks")], files: { everyone: true } },
    },
    {
      olga: { name: "Olga" },
      will: { name: "Will" },
      rita: { name: "Rita" },
      nora: { name: "Nora" },
      kim: { name: "Kim" },
      ada: { name: "Ada", admin: true },
    },
  );
});
afterAll(() => cloud.close());

const ask = (who: Person, method: string, path: string, body?: unknown, app = BOTH) =>
  cloud.ask(who, app, method, `${SETS}${path}`, body, { appServer: true });
const done = (answer: Answer) => {
  expect(answer, JSON.stringify(answer.body)).toMatchObject({ status: 200 });
  return answer.body;
};
const right = (group: string, who: Person, can: string, app = BOTH) =>
  ask("olga", "PUT", `/${group}/members/${who}`, { can }, app).then(done);
const takeRight = (group: string, who: Person) =>
  ask("olga", "DELETE", `/${group}/members/${who}`).then(done);
const deleteGroup = (group: string, who: Person = "olga") =>
  ask(who, "DELETE", `/${group}`).then(done);
const NOT_FOUND = { status: 404, body: { error: "Not found" } };
const NO_FILE = { status: 404, body: { code: "no-such-file" } };
const READ_ONLY = { status: 403, body: { code: "read-only" } };

const bytesOf = (text: string) => new TextEncoder().encode(text);
const SKETCH = "the bytes of sketch.png";
const announce = (text = SKETCH) => ({
  mimeType: "image/png",
  sizeBytes: bytesOf(text).length,
  contentHash: sha256(bytesOf(text)).digest("hex"),
});
const linksBody = (...files: string[]) => ({ files: files.map((id) => ({ id, name: "x.png" })) });

interface Started {
  readonly id: string;
  readonly url: string;
  readonly headers: Record<string, string>;
}
const start = async (who: Person, group: string, text?: string, app = BOTH) =>
  done(await ask(who, "POST", `/${group}/files`, announce(text), app)) as unknown as Started;
const upload = ({ url, headers }: Started, text = SKETCH) =>
  fetch(url, { method: "PUT", headers, body: Buffer.from(bytesOf(text)) });
const keep = (who: Person, group: string, file: string, app = BOTH) =>
  ask(who, "POST", `/${group}/files/${file}/keep`, undefined, app);
const remove = (who: Person, group: string, file: string, app = BOTH) =>
  ask(who, "DELETE", `/${group}/files/${file}`, undefined, app);

/** A person attaches a file, from the start to the confirmation. */
async function attach(who: Person, group: string, text = SKETCH, app = BOTH): Promise<string> {
  const started = await start(who, group, text, app);
  expect((await upload(started, text)).status).toBe(200);
  done(await keep(who, group, started.id, app));
  return started.id;
}

/** What a person sees of a file through a group: its bytes, or null without a link. */
async function open(who: Person, group: string, file: string, app = BOTH): Promise<string | null> {
  const answer = await ask(who, "POST", `/${group}/files/links`, linksBody(file), app);
  if (answer.status !== 200) return null;
  const [link] = answer.body["links"] as { url: string }[];
  if (!link) return null;
  const res = await fetch(link.url);
  return res.ok ? res.text() : null;
}

/** The database, past the cloud data server. */
const client = {
  query: async (text: string, values?: unknown[]) => ({
    rows: (await cloud.database.query(text, values)).rows as Record<string, unknown>[],
  }),
  end: async () => {},
};

/** Every file row and all bytes of the cloud. */
const everything = async () => {
  const rows: Record<string, unknown> = {};
  for (const app of [BOTH, GROUPS_ALONE]) {
    const { rows: found } = await cloud.database.query(
      `SELECT * FROM app_data.${app}___starkeep_shared_files ORDER BY user_id, id`,
    );
    rows[app!] = found;
  }
  return { rows, bytes: new Map(cloud.s3.bucket) };
};

/** Let time pass, for the links and for the rows. */
async function wait(minutes: number): Promise<void> {
  cloud.s3.wait(minutes);
  await cloud.database.exec(
    `UPDATE ${FILES} SET created_at = created_at - interval '${minutes} minutes',
       kept_at = kept_at - interval '${minutes} minutes',
       removed_at = removed_at - interval '${minutes} minutes'`,
  );
}

/** A confirmed file of any size, without its bytes. */
async function fill(group: string, sizeBytes: number, by: Person = "olga"): Promise<string> {
  const file = randomUUID();
  await cloud.database.query(
    `INSERT INTO ${FILES} (user_id, id, mime_type, size_bytes, content_hash, created_by, created_at, kept_at)
     VALUES ($1, $2, 'image/png', $3, 'h', $4, now(), now())`,
    [group, file, sizeBytes, by],
  );
  return file;
}

/** Olga owns "Trip" and "Garden". Will writes and Rita reads in "Trip". */
beforeEach(async () => {
  await cloud.reset();
  for (const group of [TRIP, GARDEN]) done(await ask("olga", "POST", "/groups", { id: group }));
  await right(TRIP, "will", "write");
  await right(TRIP, "rita", "read");
});

describe("a file of a group", () => {
  it("opens for a person who may only read, also when it is older than the right (APP-DATA-1180)", async () => {
    const older = await attach("will", TRIP);
    expect(await open("nora", TRIP, older)).toBeNull();
    await right(TRIP, "nora", "read");
    expect(await open("nora", TRIP, older)).toBe(SKETCH);
    const later = await attach("olga", TRIP, "a later picture");
    expect(await open("nora", TRIP, later)).toBe("a later picture");
  });

  it.each([
    ["can write in the group", "will", "will"],
    ["owns the group", "olga", "will"],
  ] as const)(
    "is added and removed for a person who %s (APP-DATA-1181)",
    async (_right, who, uploader) => {
      const added = await attach(who, TRIP);
      const other = await attach(uploader, TRIP);
      for (const reader of ["olga", "will", "rita"] as const) {
        expect(await open(reader, TRIP, added), reader).toBe(SKETCH);
      }
      expect(await remove(who, TRIP, other)).toEqual({ status: 200, body: { id: other } });
      for (const reader of ["olga", "will", "rita"] as const) {
        expect(await open(reader, TRIP, other), reader).toBeNull();
        expect(await open(reader, TRIP, added), reader).toBe(SKETCH);
      }
    },
  );

  it("changes for nobody who may only read (APP-DATA-1182)", async () => {
    const others = await attach("olga", TRIP);
    const own = await attach("will", TRIP);
    const waiting = await start("will", TRIP);
    await upload(waiting);
    await right(TRIP, "will", "read");
    const before = await everything();
    for (const [what, answer] of [
      ["starts an upload", await ask("will", "POST", `/${TRIP}/files`, announce())],
      ["removes the file of another person", await remove("will", TRIP, others)],
      ["removes the own file", await remove("will", TRIP, own)],
      ["confirms the file whose bytes arrived", await keep("will", TRIP, waiting.id)],
    ] as const) {
      expect(answer, what).toMatchObject(READ_ONLY);
    }
    expect(await everything()).toEqual(before);
    for (const reader of ["olga", "will", "rita"] as const) {
      expect(await open(reader, TRIP, others), reader).toBe(SKETCH);
      expect(await open(reader, TRIP, own), reader).toBe(SKETCH);
      expect(await open(reader, TRIP, waiting.id), reader).toBeNull();
    }
    // The right comes back in time, and so does the upload.
    await right(TRIP, "will", "write");
    done(await keep("will", TRIP, waiting.id));
    expect(await open("rita", TRIP, waiting.id)).toBe(SKETCH);
  });

  it("closes with the next request for a person whom the owner takes off the list (APP-DATA-1183)", async () => {
    const own = await attach("will", TRIP);
    const others = await attach("olga", TRIP);
    await takeRight(TRIP, "will");
    const before = await everything();
    for (const answer of [
      await ask("will", "POST", `/${TRIP}/files/links`, linksBody(own, others)),
      await remove("will", TRIP, own),
      await ask("will", "POST", `/${TRIP}/files`, announce()),
    ]) {
      expect(answer).toEqual(NOT_FOUND);
    }
    expect(await everything()).toEqual(before);
    for (const file of [own, others]) expect(await open("rita", TRIP, file)).toBe(SKETCH);
  });

  it("is confirmed for its uploader alone, also in a group where others write", async () => {
    const started = await start("will", TRIP);
    await upload(started);
    expect(await keep("olga", TRIP, started.id)).toMatchObject(NO_FILE);
    done(await keep("will", TRIP, started.id));
  });

  it("goes when another person who can write removes it (APP-DATA-1189)", async () => {
    await right(TRIP, "nora", "write");
    const file = await attach("will", TRIP);
    done(await remove("nora", TRIP, file));
    for (const who of ["olga", "will", "rita", "nora"] as const) {
      expect(await open(who, TRIP, file), who).toBeNull();
    }
  });

  it("closes for everybody with its group, and other groups keep theirs (APP-DATA-1186)", async () => {
    await right(GARDEN, "will", "write");
    const inTrip = await attach("olga", TRIP);
    const inGarden = await attach("olga", GARDEN);
    const halfway = await start("will", TRIP);
    await deleteGroup(TRIP);
    await upload(halfway);
    for (const who of ["olga", "will"] as const) {
      expect(await open(who, TRIP, inTrip), who).toBeNull();
      expect(await keep(who, TRIP, halfway.id), who).toEqual(NOT_FOUND);
      expect(await open(who, GARDEN, inGarden), who).toBe(SKETCH);
    }
  });
});

describe("the files in groups of an app that comes back after an uninstall", () => {
  it("open for the same people as before, and for nobody else (APP-LIFE-1192)", async () => {
    const inTrip = await attach("will", TRIP);
    done(await ask("olga", "POST", "/groups", { id: DIARY }));
    const inDiary = await attach("olga", DIARY);
    await deleteGroup(DIARY);
    // An uninstall leaves every file, also of the deleted group.
    const before = await everything();
    await cloud.uninstall(BOTH!);
    expect(await everything()).toEqual(before);
    await cloud.install(BOTH!, {
      shared: [table("tasks"), table("labels", false)],
      files: { everyone: true, groups: true },
    });
    expect(await everything()).toEqual(before);
    for (const who of ["olga", "will", "rita"] as const) {
      expect(await open(who, TRIP, inTrip), who).toBe(SKETCH);
    }
    expect(await open("nora", TRIP, inTrip)).toBeNull();
    expect(await open("olga", DIARY, inDiary)).toBeNull();
  });
});

describe("the functions of the app client", () => {
  it("attach, open and remove a file of a group, and name each refusal", async () => {
    const who = (person: Person, group: string) => ({ ...cloud.caller(person, BOTH!), group });
    const started = await startSharedFile(BOTH!, announce(), who("will", TRIP));
    if (!started.ok) throw new Error(JSON.stringify(started));
    const { id: file, upload: to } = started.value;
    expect((await upload({ id: file, ...to })).status).toBe(200);
    expect(await keepSharedFile(BOTH!, file, who("will", TRIP))).toMatchObject({ ok: true });
    const asked = [{ id: file, name: "sketch.png" }];
    const links = await sharedFileLinks(BOTH!, asked, who("rita", TRIP));
    if (!links.ok) throw new Error(JSON.stringify(links));
    expect(await (await fetch(links.value[file]!)).text()).toBe(SKETCH);

    const refused = (reason: string) => ({ ok: false, cloudRequired: false, reason });
    expect(await removeSharedFile(BOTH!, file, who("rita", TRIP))).toMatchObject(
      refused("read-only"),
    );
    expect(await sharedFileLinks(BOTH!, asked, who("nora", TRIP))).toMatchObject(
      refused("no-group"),
    );
    expect(await removeSharedFile(BOTH!, file, who("olga", GARDEN))).toMatchObject(
      refused("missing"),
    );
    expect(await removeSharedFile(BOTH!, file, who("olga", TRIP))).toMatchObject({ ok: true });
  });
});

describe("the files of a person whose account is gone", () => {
  it("stay with the groups of other people, whose owners can remove them (ACCESS-1195)", async () => {
    const files = [await attach("will", TRIP), await attach("will", TRIP, "a second picture")];
    // What `clear-user-cloud-data.ts` and the deletion of the account leave.
    await cloud.database.query(`DELETE FROM platform.app_group_members WHERE user_id = 'will'`);
    await cloud.allow("will", []);
    await wait(60 * 24 * 30);
    await attach("olga", TRIP);
    for (const who of ["olga", "rita"] as const) {
      expect(await open(who, TRIP, files[0]!), who).toBe(SKETCH);
      expect(await open(who, TRIP, files[1]!), who).toBe("a second picture");
    }
    done(await remove("olga", TRIP, files[0]!));
    expect(await open("rita", TRIP, files[0]!)).toBeNull();
    expect(await open("rita", TRIP, files[1]!)).toBe("a second picture");
  });
});

describe("the groups of a person whose account is gone", () => {
  /** What `clear-user-cloud-data.ts` does with the groups, the lists and the files. */
  let marked = 0;
  async function clearAccount(who: Person) {
    const { rows } = await cloud.database.query<{ n: number }>(COUNT_GROUPS_OF_ONE_PERSON, [who]);
    await cloud.database.query(`DELETE FROM platform.app_group_members WHERE user_id = $1`, [who]);
    await cloud.database.query(DELETE_GROUPS_OF_ONE_PERSON, [who, Date.now()]);
    marked = await removeFilesOfPersonsGroups(client, who);
    await cloud.allow(who, []);
    return rows[0]!.n;
  }
  const living = async () =>
    (
      await cloud.database.query<{ id: string }>(
        `SELECT app_id || ' ' || id AS id FROM platform.app_groups WHERE deleted_at_ms IS NULL ORDER BY 1`,
      )
    ).rows.map((row) => row.id);

  it("leave the room when nobody else could open them, and the others stay (ACCESS-1190)", async () => {
    const inTrip = await attach("olga", TRIP);
    await fill(GARDEN, SHARED_FILES_MAX_BYTES - bytesOf(SKETCH).length);
    expect((await ask("will", "POST", `/${TRIP}/files`, announce())).status).toBe(409);
    expect(await clearAccount("olga")).toBe(1);
    const added = await attach("will", TRIP, "a new picture");
    for (const who of ["will", "rita"] as const) {
      expect(await open(who, TRIP, inTrip), who).toBe(SKETCH);
      expect(await open(who, TRIP, added), who).toBe("a new picture");
    }
  });

  /** The groups with files that take room, over both apps. */
  const withFiles = async () => {
    const { rows } = await everything();
    return Object.entries(rows)
      .flatMap(([app, files]) =>
        (files as { user_id: string; removed_at: unknown }[])
          .filter((file) => file.removed_at === null)
          .map((file) => `${app} ${file.user_id}`),
      )
      .sort();
  };

  it("lose their files to the app's next uploads, although the script may delete none (ACCESS-1190)", async () => {
    // Nora's deleted group still has a file, because the mark failed at its deletion.
    const noras = id(8);
    for (const group of [DIARY, noras]) done(await ask("nora", "POST", "/groups", { id: group }));
    done(await ask("nora", "POST", "/groups", { id: GARDEN }, GROUPS_ALONE));
    const inGarden = [await attach("olga", GARDEN), await attach("olga", GARDEN)];
    const unconfirmed = await start("olga", GARDEN);
    await upload(unconfirmed);
    const inTrip = await attach("olga", TRIP);
    const inDiary = await attach("nora", DIARY);
    const inOtherApp = await attach("nora", GARDEN, SKETCH, GROUPS_ALONE);
    await attach("nora", noras);
    await cloud.database.query(`UPDATE platform.app_groups SET deleted_at_ms = 1 WHERE id = $1`, [
      noras,
    ]);
    const before = new Map(cloud.s3.bucket);

    expect(await countFilesOfPersonsGroups(client, "olga")).toBe(3);
    expect(await clearAccount("olga")).toBe(1);
    expect(marked).toBe(3);
    expect(await withFiles()).toEqual(
      [
        `${BOTH} ${TRIP}`,
        `${BOTH} ${DIARY}`,
        `${BOTH} ${noras}`,
        `${GROUPS_ALONE} ${GARDEN}`,
      ].sort(),
    );
    // The storage refuses the script, so every byte is still there.
    expect(cloud.s3.bucket).toEqual(before);
    expect(await countFilesOfPersonsGroups(client, "olga")).toBe(0);

    await wait(121);
    await attach("will", TRIP, "a new picture");
    const keys = [...cloud.s3.bucket.keys()];
    expect(keys.filter((key) => key.startsWith(`apps/${BOTH}/${GARDEN}/`))).toEqual([]);
    for (const file of [...inGarden, unconfirmed.id]) expect(keys.join()).not.toContain(file);
    expect(await open("will", TRIP, inTrip)).toBe(SKETCH);
    expect(await open("nora", DIARY, inDiary)).toBe(SKETCH);
    expect(await open("nora", GARDEN, inOtherApp, GROUPS_ALONE)).toBe(SKETCH);
    expect(keys.filter((key) => key.includes(noras))).toHaveLength(1);
  });

  it("lose all files of a large group, and a second run finishes a first one", async () => {
    await cloud.database.query(
      `INSERT INTO ${FILES} (user_id, id, mime_type, size_bytes, content_hash, created_by, created_at, kept_at)
       SELECT $1, 'f' || n, 'image/png', 1, 'h', 'olga', now(), now() FROM generate_series(1, 12500) AS n`,
      [GARDEN],
    );
    // A group that is not deleted loses nothing, even when the list of the preview names it.
    expect(await countFilesOfPersonsGroups(client, "olga")).toBe(12500);
    expect(await removeFilesOfPersonsGroups(client, "olga")).toBe(0);
    let updates = 0;
    const stopping = {
      query: async (text: string, values?: unknown[]) => {
        if (/^update/i.test(text) && ++updates > 2) throw new Error("the connection is gone");
        return client.query(text, values);
      },
    };
    await cloud.database.query(DELETE_GROUPS_OF_ONE_PERSON, ["olga", Date.now()]);
    await expect(removeFilesOfPersonsGroups(stopping, "olga")).rejects.toThrow(
      "connection is gone",
    );
    expect(await countFilesOfPersonsGroups(client, "olga")).toBe(10500);
    expect(await removeFilesOfPersonsGroups(client, "olga")).toBe(10500);
    expect(await withFiles()).toEqual([]);
  });

  it("end the script with an error when the files of an app go at this moment", async () => {
    await attach("olga", GARDEN);
    // An app without a table of files may have groups, and stops nothing.
    await cloud.database.query(
      `INSERT INTO platform.app_groups (app_id, id, owner_user_id) VALUES ('entries-alone', $1, 'olga')`,
      [GARDEN],
    );
    await cloud.database.query(DELETE_GROUPS_OF_ONE_PERSON, ["olga", Date.now()]);
    const without = (table: RegExp) => ({
      query: async (text: string, values?: unknown[]) => {
        if (!table.test(text)) return client.query(text, values);
        throw Object.assign(new Error("relation does not exist"), { code: "42P01" });
      },
    });
    const noFiles = without(/_starkeep_shared_files/);
    await expect(removeFilesOfPersonsGroups(noFiles, "olga")).rejects.toThrow("does not exist");
    // A cloud from before the groups has nothing to mark.
    expect(await removeFilesOfPersonsGroups(without(/app_groups/), "olga")).toBe(0);
    expect(await removeFilesOfPersonsGroups(client, "olga")).toBe(1);
  });

  it("stay with their files when the last other person goes after the owner (ACCESS-1197)", async () => {
    await takeRight(TRIP, "rita");
    const file = await attach("will", TRIP);
    const before = new Map(cloud.s3.bucket);
    await clearAccount("olga");
    expect(await clearAccount("will")).toBe(0);
    for (const who of ["olga", "will", "rita", "ada"] as const) {
      expect(await open(who, TRIP, file), who).toBeNull();
    }
    expect(await living()).toEqual([`${BOTH} ${TRIP}`]);
    expect(await withFiles()).toEqual([`${BOTH} ${TRIP}`]);
    expect(cloud.s3.bucket).toEqual(before);
  });

  it("go for this person alone, whatever right somebody else has", async () => {
    const other = id(8);
    done(await ask("nora", "POST", "/groups", { id: DIARY }));
    done(await ask("olga", "POST", "/groups", { id: other }, GROUPS_ALONE));
    // A deleted group of somebody else is none of this person's.
    done(await ask("nora", "POST", "/groups", { id: id(9) }));
    done(await ask("nora", "DELETE", `/${id(9)}`));
    // A right that this code does not know still belongs to somebody.
    await cloud.database.query(
      `UPDATE platform.app_group_members SET can = 'admire' WHERE group_id = $1`,
      [TRIP],
    );
    // A place of the owner in the own group is nobody else, and neither is one in the
    // group of another app with the same ID.
    for (const [app, group, who] of [
      [BOTH, GARDEN, "olga"],
      [GROUPS_ALONE, GARDEN, "will"],
    ]) {
      await cloud.database.query(
        `INSERT INTO platform.app_group_members (app_id, group_id, user_id, can) VALUES ($1, $2, $3, 'write')`,
        [app, group, who],
      );
    }
    expect(await living()).toHaveLength(4);
    const named = async (statement: string) =>
      (await cloud.database.query<{ app_id: string; id: string }>(statement, ["olga"])).rows
        .map((row) => `${row.app_id} ${row.id}`)
        .sort();
    const own = [`${BOTH} ${GARDEN}`, `${GROUPS_ALONE} ${other}`].sort();
    expect(await named(DELETED_GROUPS_OF_PERSON)).toEqual([]);
    expect(await named(GROUPS_TO_EMPTY)).toEqual(own);
    expect(await clearAccount("olga")).toBe(2);
    expect(await named(DELETED_GROUPS_OF_PERSON)).toEqual(own);
    expect(await named(GROUPS_TO_EMPTY)).toEqual(own);
    expect(await living()).toEqual([`${BOTH} ${TRIP}`, `${BOTH} ${DIARY}`].sort());
    expect(await clearAccount("rita")).toBe(0);
    expect(await living()).toHaveLength(2);
  });
});

describe("a person outside a group's list", () => {
  it("learns nothing about its files, by the same answers as for an unknown group (ACCESS-1184)", async () => {
    const inTrip = await attach("will", TRIP);
    done(await ask("olga", "POST", "/groups", { id: DIARY }));
    const inDiary = await attach("olga", DIARY);
    await deleteGroup(DIARY);
    // A group of the other app, in which Will can write.
    const elsewhere = id(7);
    done(await ask("olga", "POST", "/groups", { id: elsewhere }, GROUPS_ALONE));
    await right(elsewhere, "will", "write", GROUPS_ALONE);
    const inElsewhere = await attach("will", elsewhere, SKETCH, GROUPS_ALONE);
    await right(TRIP, "kim", "write");
    await takeRight(TRIP, "kim");

    const before = await everything();
    for (const [what, who, group, file] of [
      ["never belonged", "nora", TRIP, inTrip],
      ["taken off the list", "kim", TRIP, inTrip],
      ["an admin without a place", "ada", TRIP, inTrip],
      ["a deleted group", "olga", DIARY, inDiary],
      ["a group of another app", "will", elsewhere, inElsewhere],
    ] as const) {
      const requests = (of: string) =>
        [
          ["POST", `/${of}/files`, announce()],
          ["POST", `/${of}/files/${file}/keep`],
          ["POST", `/${of}/files/links`, linksBody(file)],
          ["DELETE", `/${of}/files/${file}`],
        ] as const;
      for (const [i, [method, path, body]] of requests(group).entries()) {
        const answer = await ask(who, method, path, body);
        expect(answer, `${what}: ${method} ${path}`).toEqual(NOT_FOUND);
        const [m, unknown, b] = requests(NOBODYS)[i]!;
        expect(await ask(who, m, unknown, b), what).toEqual(answer);
      }
    }
    expect(await everything()).toEqual(before);
    expect(await open("rita", TRIP, inTrip)).toBe(SKETCH);
    expect(await open("will", elsewhere, inElsewhere, GROUPS_ALONE)).toBe(SKETCH);
  });

  it("gets no link and changes nothing while the cloud cannot read the lists", async () => {
    const file = await attach("will", TRIP);
    const before = await everything();
    cloud.s3.named.length = 0;
    await cloud.without(/"platform"\."app_groups"/, async () => {
      for (const [method, path, body] of [
        ["POST", `/${TRIP}/files`, announce()],
        ["POST", `/${TRIP}/files/${file}/keep`],
        ["POST", `/${TRIP}/files/links`, linksBody(file)],
        ["DELETE", `/${TRIP}/files/${file}`],
      ] as const) {
        expect((await ask("will", method, path, body)).status, `${method} ${path}`).toBe(503);
      }
    });
    expect(cloud.s3.named).toEqual([]);
    expect(await everything()).toEqual(before);
  });

  it("gets nothing for a right that this code does not know", async () => {
    const file = await attach("will", TRIP);
    await cloud.database.query(
      `UPDATE platform.app_group_members SET can = 'admire' WHERE user_id = 'will'`,
    );
    expect(await ask("will", "POST", `/${TRIP}/files/links`, linksBody(file))).toEqual(NOT_FOUND);
    expect(await remove("will", TRIP, file)).toEqual(NOT_FOUND);
  });
});

describe("a request that names another group than the file's own", () => {
  /** Will writes in "Garden" too, and knows the ID of every file. */
  beforeEach(() => right(GARDEN, "will", "write"));

  it("opens, confirms and removes nothing (APP-DATA-1185)", async () => {
    const inTrip = await attach("olga", TRIP);
    const wills = await attach("will", TRIP);
    const everyones = await attach("olga", EVERYONE_SET_ID);
    const waiting = await start("will", TRIP);
    await upload(waiting);
    const before = await everything();
    for (const [what, file, address] of [
      ["a file of a group in which the person writes", inTrip, GARDEN],
      ["the person's own file of another group", wills, GARDEN],
      ["a file of a group", inTrip, EVERYONE_SET_ID],
      ["the person's own file of a group", wills, EVERYONE_SET_ID],
      ["a file of all users", everyones, GARDEN],
      ["an upload that waits in another group", waiting.id, GARDEN],
      ["an upload that waits in a group", waiting.id, EVERYONE_SET_ID],
    ] as const) {
      const links = await ask("will", "POST", `/${address}/files/links`, linksBody(file));
      expect(links, what).toEqual({ status: 200, body: { links: [] } });
      expect(await keep("will", address, file), what).toMatchObject(NO_FILE);
      expect(await remove("will", address, file), what).toMatchObject(NO_FILE);
    }
    expect(await everything()).toEqual(before);
    // The same after the person lost the group of the own file.
    await takeRight(TRIP, "will");
    const links = await ask("will", "POST", `/${GARDEN}/files/links`, linksBody(wills));
    expect(links.body).toEqual({ links: [] });
    expect(await open("olga", TRIP, wills)).toBe(SKETCH);
    expect(await open("nora", EVERYONE_SET_ID, everyones)).toBe(SKETCH);
  });

  it("stops at the row, at the key and at the session, each without the others (APP-DATA-1185)", async () => {
    const file = await attach("olga", TRIP);
    const everyones = await attach("olga", EVERYONE_SET_ID);
    // The row.
    for (const [owner, id] of [
      [GARDEN, file],
      [EVERYONE_SET_ID, file],
      [GARDEN, everyones],
    ] as const) {
      const rows = new DsqlSharedFiles(client, BOTH!, owner);
      expect((await rows.keptTypes([id])).size).toBe(0);
      expect(await rows.startedBy("olga", id)).toBeNull();
      expect(await rows.remove(id)).toBe(false);
    }
    // The key.
    const keys = [
      sharedFileKey(testGroupScope(BOTH!, "will", TRIP), file),
      sharedFileKey(testGroupScope(BOTH!, "will", GARDEN), file),
      sharedFileKey(testSetScope(BOTH!, "will"), file),
    ];
    expect(keys).toEqual(
      [TRIP, GARDEN, EVERYONE_SET_ID].map((owner) => `apps/league/${owner}/syncable/${file}`),
    );
    // The session, with the key of the right file.
    const { sessions, mayReach } = cloud.s3;
    const policy = setFilesSessionPolicy({ bucket: "fake-bucket", appId: BOTH!, ownerId: GARDEN });
    sessions.set("of-garden", { prefix: `apps/league/${GARDEN}/`, policy });
    sessions.set("wrong-tag", { prefix: `apps/league/${TRIP}/`, policy });
    sessions.set("wrong-policy", { prefix: "apps/league/", policy });
    for (const action of ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]) {
      for (const session of ["of-garden", "wrong-tag", "wrong-policy"]) {
        expect(mayReach(session, action, keys[0]!), `${session} ${action}`).toBe(false);
        expect(mayReach(session, action, keys[2]!), `${session} ${action}`).toBe(false);
      }
      expect(mayReach("of-garden", action, keys[1]!), action).toBe(true);
    }
  });

  it("keeps two files with one ID apart, each with its own bytes", async () => {
    const file = await attach("will", TRIP, "a picture of the trip");
    const twin = await attach("will", GARDEN, "a picture of the garden");
    await cloud.database.query(`UPDATE ${FILES} SET id = $1 WHERE id = $2`, [file, twin]);
    const key = (group: string, id: string) => `apps/league/${group}/syncable/${id}`;
    cloud.s3.bucket.set(key(GARDEN, file), cloud.s3.bucket.get(key(GARDEN, twin))!);
    expect(await open("will", TRIP, file)).toBe("a picture of the trip");
    expect(await open("will", GARDEN, file)).toBe("a picture of the garden");
    done(await remove("will", TRIP, file));
    expect(await open("will", TRIP, file)).toBeNull();
    expect(await open("will", GARDEN, file)).toBe("a picture of the garden");
  });

  it("takes a session of its own after one of another group", async () => {
    const inTrip = await attach("will", TRIP, "trip");
    const inGarden = await attach("will", GARDEN, "garden");
    for (let round = 0; round < 2; round++) {
      expect(await open("will", TRIP, inTrip)).toBe("trip");
      expect(await open("will", GARDEN, inGarden)).toBe("garden");
    }
  });
});

describe("an app that keeps files in groups alone", () => {
  it("stores and opens no file for all users (APP-DATA-1194)", async () => {
    done(await ask("olga", "POST", "/groups", { id: TRIP }, GROUPS_ALONE));
    const file = await attach("olga", TRIP, SKETCH, GROUPS_ALONE);
    const before = await everything();
    for (const [what, method, path, body] of [
      ["starts an upload", "POST", "", announce()],
      ["asks for a link", "POST", "/links", linksBody(file)],
      ["confirms a file", "POST", `/${file}/keep`, undefined],
      ["removes a file", "DELETE", `/${file}`, undefined],
    ] as const) {
      const answer = await ask(
        "olga",
        method,
        `/${EVERYONE_SET_ID}/files${path}`,
        body,
        GROUPS_ALONE,
      );
      expect(answer.status, what).toBe(404);
      expect(answer.body, what).not.toHaveProperty("links");
    }
    expect(await everything()).toEqual(before);
    expect(await open("olga", TRIP, file, GROUPS_ALONE)).toBe(SKETCH);
  });

  it("differs from an app that keeps files for all users alone, whose groups have none", async () => {
    done(await ask("olga", "POST", "/groups", { id: TRIP }, NO_FILES));
    const file = await attach("olga", EVERYONE_SET_ID, SKETCH, NO_FILES);
    for (const [method, path, body] of [
      ["POST", "", announce()],
      ["POST", "/links", linksBody(file)],
      ["POST", `/${file}/keep`, undefined],
      ["DELETE", `/${file}`, undefined],
    ] as const) {
      const answer = await ask("olga", method, `/${TRIP}/files${path}`, body, NO_FILES);
      expect(answer, path).toEqual(NOT_FOUND);
    }
    expect(await open("nora", EVERYONE_SET_ID, file, NO_FILES)).toBe(SKETCH);
  });
});

describe("a request about files that nothing fits", () => {
  it("gets no link, or the 404 of an address that does not exist", async () => {
    const file = await attach("will", TRIP);
    const removed = await attach("will", TRIP);
    done(await remove("will", TRIP, removed));
    const waiting = await start("will", TRIP);
    const odd = [
      file.toUpperCase(),
      `../${GARDEN}/${file}`,
      `${file}/../${file}`,
      encodeURIComponent(`${file}/`),
      randomUUID(),
      removed,
      waiting.id,
      "",
    ];
    for (const one of odd) {
      const answer = await ask("will", "POST", `/${TRIP}/files/links`, linksBody(one));
      expect(answer, one).toEqual({ status: 200, body: { links: [] } });
    }
    const twice = await ask("will", "POST", `/${TRIP}/files/links`, linksBody(file, file));
    expect(twice.body["links"]).toHaveLength(2);
    for (const one of odd.filter((name) => name !== waiting.id && name !== removed)) {
      const answer = await remove("will", TRIP, encodeURIComponent(one));
      expect(answer.status, one).toBe(404);
    }
    expect(await open("rita", TRIP, file)).toBe(SKETCH);
  });

  it.each(["set-1", "SET-EVERYONE", "olga", "groups", TRIP.toUpperCase(), `${TRIP}%20`])(
    "opens nothing for %s in the place of a group",
    async (name) => {
      const file = await attach("olga", TRIP);
      const answer = await ask("olga", "POST", `/${name}/files/links`, linksBody(file));
      expect(answer).toEqual(NOT_FOUND);
    },
  );
});

/** So full that no file of a test fits. */
const FULL = SHARED_FILES_MAX_BYTES - 5;

describe("the files of a deleted group", () => {
  const removedRows = async (group: string) =>
    (
      await cloud.database.query(
        `SELECT 1 FROM ${FILES} WHERE user_id = $1 AND removed_at IS NOT NULL AND kept_at IS NULL`,
        [group],
      )
    ).rows.length;

  it("leave the room of the app for the files of other groups (APP-DATA-1187)", async () => {
    await right(GARDEN, "will", "write");
    const inGarden = await attach("olga", GARDEN);
    const everyones = await attach("olga", EVERYONE_SET_ID);
    await fill(TRIP, FULL - 2 * bytesOf(SKETCH).length);
    const refused = await ask("will", "POST", `/${GARDEN}/files`, announce());
    expect(refused).toMatchObject({ status: 409, body: { code: "files-full" } });
    await deleteGroup(TRIP);
    const added = await attach("will", GARDEN, "a new picture");
    expect(await open("olga", GARDEN, added)).toBe("a new picture");
    expect(await open("will", GARDEN, inGarden)).toBe(SKETCH);
    expect(await open("nora", EVERYONE_SET_ID, everyones)).toBe(SKETCH);
  });

  it("lose their bytes with the group, up to 200, and the others with the next cleanups", async () => {
    const mine = await attach("olga", GARDEN);
    await cloud.database.query(
      `INSERT INTO ${FILES} (user_id, id, mime_type, size_bytes, content_hash, created_by, created_at, kept_at)
       SELECT $1, gen_random_uuid()::text, 'image/png', 7, 'h', 'olga', now(), now() FROM generate_series(1, 230)`,
      [TRIP],
    );
    const { rows } = await cloud.database.query<{ id: string }>(
      `SELECT id FROM ${FILES} WHERE user_id = $1`,
      [TRIP],
    );
    for (const { id } of rows) {
      cloud.s3.bucket.set(`apps/league/${TRIP}/syncable/${id}`, bytesOf(SKETCH));
    }
    await deleteGroup(TRIP);
    expect(await removedRows(TRIP)).toBe(230);
    expect(cloud.s3.bucket.size).toBe(31);
    await wait(121);
    for (let i = 0; i < 12; i++) await start("olga", GARDEN);
    expect(await removedRows(TRIP)).toBe(0);
    expect([...cloud.s3.bucket.keys()]).toEqual([`apps/league/${GARDEN}/syncable/${mine}`]);
  });

  it.each([
    ["reading the lists again", /^select "app_id", "id", "deleted_at_ms"/],
    ["marking the files", /^update "app_data"/],
    ["reading the version of the app", /^select "group_files_enabled"/],
  ])("go later when %s fails, and the group is gone all the same", async (_what, statement) => {
    const file = await fill(TRIP, FULL);
    await cloud.without(statement, () => deleteGroup(TRIP));
    expect(await open("olga", TRIP, file)).toBeNull();
    expect(await removedRows(TRIP)).toBe(0);
    // While the lists stay unreadable, no file goes and the app stays full.
    await cloud.without(/^select "app_id", "id", "deleted_at_ms"/, async () => {
      expect((await ask("olga", "POST", `/${GARDEN}/files`, announce())).status).toBe(409);
    });
    expect(await removedRows(TRIP)).toBe(0);
    await attach("olga", GARDEN);
    expect(await removedRows(TRIP)).toBe(1);
  });

  it("go later when the storage deletes nothing, and the group is gone all the same", async () => {
    await attach("olga", TRIP);
    cloud.files.on(DeleteObjectCommand).rejects(new Error("SlowDown"));
    await deleteGroup(TRIP);
    expect(cloud.s3.bucket.size).toBe(1);
    cloud.s3.answer(cloud.files);
    await wait(121);
    await start("olga", GARDEN);
    expect(cloud.s3.bucket.size).toBe(0);
  });

  it("include one that its uploader confirms while the group goes", async () => {
    await right(GARDEN, "will", "write");
    const inGarden = await attach("will", GARDEN);
    const halfway = await start("will", TRIP);
    await upload(halfway);
    // The confirmation has passed the decision, and looks at the bytes now.
    cloud.files.on(HeadObjectCommand).callsFake(async () => {
      await cloud.database.exec("RESET ROLE");
      await cloud.database.query(
        `UPDATE platform.app_groups SET deleted_at_ms = 1790000000000 WHERE id = $1`,
        [TRIP],
      );
      const marked = await removeFilesOfDeletedGroups(
        { appId: BOTH!, candidate: TRIP },
        { client, openPlatform: async () => client },
      );
      expect(marked).toEqual([{ ownerId: TRIP, id: halfway.id }]);
      await cloud.database.exec(`SET ROLE "teststack_app_league"`);
      const bytes = bytesOf(SKETCH);
      return { ContentLength: bytes.length, ChecksumSHA256: sha256(bytes).digest("base64") };
    });
    expect(await keep("will", TRIP, halfway.id)).toMatchObject(NO_FILE);
    cloud.s3.answer(cloud.files);
    expect(await removedRows(TRIP)).toBe(1);
    await wait(121);
    await start("will", GARDEN);
    expect([...cloud.s3.bucket.keys()]).toEqual([`apps/league/${GARDEN}/syncable/${inGarden}`]);
  });

  it("stay when somebody else than the owner asks for the deletion", async () => {
    const file = await attach("will", TRIP);
    for (const who of ["will", "rita", "nora", "ada"] as const) {
      expect([403, 404]).toContain((await ask(who, "DELETE", `/${TRIP}`)).status);
    }
    expect(await open("rita", TRIP, file)).toBe(SKETCH);
  });

  it("cost an upload with enough room no read of the lists beyond the decision", async () => {
    await cloud.without(/^select "app_id", "id", "deleted_at_ms"/, () => attach("olga", GARDEN));
  });
});

describe("the room of an app's files", () => {
  it("counts the files of every group and of all users together (APP-DATA-1188)", async () => {
    const room = SHARED_FILES_MAX_BYTES - bytesOf(SKETCH).length;
    const large = await fill(TRIP, room - 10);
    const everyones = await fill(EVERYONE_SET_ID, 11);
    done(await ask("nora", "POST", "/groups", { id: DIARY }));
    const refused = await ask("nora", "POST", `/${DIARY}/files`, announce());
    expect(refused).toMatchObject({ status: 409, body: { code: "files-full" } });
    // The refusal names no group and no person.
    expect(JSON.stringify(refused.body)).not.toMatch(/set-|olga/);
    // So do the files of all users, and the member's own group.
    expect((await ask("nora", "POST", `/${EVERYONE_SET_ID}/files`, announce())).status).toBe(409);
    done(await remove("olga", EVERYONE_SET_ID, everyones));
    await attach("nora", DIARY);
    expect((await ask("nora", "POST", `/${DIARY}/files`, announce())).status).toBe(409);
    done(await remove("will", TRIP, large));
    const file = await attach("nora", DIARY);
    expect(await open("nora", DIARY, file)).toBe(SKETCH);
  });

  it("comes back from every group's unconfirmed uploads, and no confirmed file goes", async () => {
    await right(GARDEN, "will", "write");
    const kept = [
      [TRIP, await attach("will", TRIP)],
      [GARDEN, await attach("will", GARDEN)],
      [EVERYONE_SET_ID, await attach("will", EVERYONE_SET_ID)],
    ] as const;
    for (const group of [TRIP, GARDEN, EVERYONE_SET_ID]) await upload(await start("will", group));
    await wait(119);
    done(await ask("nora", "POST", "/groups", { id: DIARY }));
    const first = await start("nora", DIARY);
    expect(cloud.s3.bucket.size).toBe(6);
    await wait(2);
    // Any request that adds or removes a file cleans up for the whole app.
    done(await remove("nora", DIARY, first.id));
    expect([...cloud.s3.bucket.keys()].sort()).toEqual(
      kept.map(([group, file]) => `apps/league/${group}/syncable/${file}`).sort(),
    );
    for (const [group, file] of kept) expect(await open("will", group, file)).toBe(SKETCH);
  });

  it("is cleaned up through a session that only deletes in the folders of sets", async () => {
    await upload(await start("will", TRIP));
    await wait(121);
    await start("olga", GARDEN);
    expect(cloud.s3.bucket.size).toBe(0);
    const cleanups = [...cloud.s3.sessions].filter(([, { policy }]) => policy?.includes("set-*"));
    expect(cleanups).not.toEqual([]);
    for (const [key] of cleanups) {
      const reach = (action: string, name: string) => cloud.s3.mayReach(key, action, name);
      expect(reach("s3:DeleteObject", `apps/league/${TRIP}/syncable/a`)).toBe(true);
      for (const [action, name] of [
        ["s3:GetObject", `apps/league/${TRIP}/syncable/a`],
        ["s3:PutObject", `apps/league/${TRIP}/syncable/a`],
        ["s3:DeleteObject", "apps/league/olga/syncable/a"],
        ["s3:DeleteObject", `apps/planner/${TRIP}/syncable/a`],
        ["s3:DeleteObject", "common-data/olga/image/a"],
      ] as const) {
        expect(reach(action, name), `${action} ${name}`).toBe(false);
      }
    }
  });

  it("never deletes below another name than that of a set or a group", async () => {
    const file = await fill("olga", 7);
    await cloud.database.query(`UPDATE ${FILES} SET kept_at = NULL WHERE id = $1`, [file]);
    await wait(121);
    cloud.s3.named.length = 0;
    await start("olga", GARDEN);
    expect(cloud.s3.named).toEqual([]);
  });

  it("gets back a few files at a time, so a request ends soon", async () => {
    await cloud.database.query(
      `INSERT INTO ${FILES} (user_id, id, mime_type, size_bytes, content_hash, created_by, created_at)
       SELECT $1, gen_random_uuid()::text, 'image/png', 7, 'h', 'olga', now() - interval '3 hours'
         FROM generate_series(1, 30)`,
      [TRIP],
    );
    const left = async () =>
      (await cloud.database.query(`SELECT 1 FROM ${FILES} WHERE user_id = $1`, [TRIP])).rows.length;
    await start("olga", GARDEN);
    expect(await left()).toBe(10);
    await start("olga", GARDEN);
    expect(await left()).toBe(0);
  });

  it("costs an upload the same number of statements with 10 and with 2,000 groups", async () => {
    const statements = async () => {
      cloud.sent.length = 0;
      await start("olga", GARDEN);
      return cloud.sent.length;
    };
    const addGroups = async (from: number, to: number) => {
      const made = `SELECT 'set-00000000-0000-4000-9000-' || lpad(n::text, 12, '0') AS id
        FROM generate_series($1::int, $2::int) AS n`;
      await cloud.database.query(
        `INSERT INTO platform.app_groups (app_id, id, owner_user_id)
         SELECT 'league', id, 'olga' FROM (${made}) AS made`,
        [from, to],
      );
      await cloud.database.query(
        `INSERT INTO ${FILES} (user_id, id, mime_type, size_bytes, content_hash, created_by, created_at, kept_at)
         SELECT id, 'a', 'image/png', 7, 'h', 'olga', now(), now() FROM (${made}) AS made`,
        [from, to],
      );
    };
    await addGroups(1, 10);
    const few = await statements();
    await addGroups(11, 2000);
    expect(await statements()).toBe(few);
    // A full app reads the lists once for all groups, and a living group costs nothing more.
    await fill(TRIP, FULL);
    cloud.sent.length = 0;
    expect((await ask("olga", "POST", `/${GARDEN}/files`, announce())).status).toBe(409);
    expect(cloud.sent.length).toBeLessThanOrEqual(few + 1);
  });

  it("keeps the request alive when the cleanup fails", async () => {
    await upload(await start("will", TRIP));
    await wait(121);
    cloud.files.on(DeleteObjectCommand).rejects(new Error("SlowDown"));
    await start("olga", GARDEN);
    expect(cloud.s3.bucket.size).toBe(1);
    await start("olga", GARDEN);
    expect(cloud.s3.bucket.size).toBe(1);
    cloud.s3.answer(cloud.files);
    await start("olga", GARDEN);
    expect(cloud.s3.bucket.size).toBe(0);
  });
});
