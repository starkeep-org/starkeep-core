/**
 * Entries of a group that hold files (STA-679), through whole requests to a cloud
 * in this process and through the copy of a person's browser. The browser's part is
 * the code that the worker of a page runs.
 */
import { DeleteObjectCommand } from "@aws-sdk/client-s3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSharedTable } from "@starkeep/admin-manifest";
import { nodeSqliteDriver } from "@starkeep/storage-sqlite/node";
import {
  createBrowserNode,
  syncBothChannels,
  type BrowserNode,
} from "../../../../../app-client/src/browser/node.js";
import { sha256 } from "../fake-s3.js";
import { CLOUD, openLocalCloud, type Answer, type LocalCloud } from "../local-cloud.js";

const APP = "league";
const SETS = "app-data/sets";
const id = (n: number) => `set-00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [TRIP, GARDEN] = [id(1), id(2)];
const FILES = "app_data.league___starkeep_shared_files";

const text = (name: string, primaryKey = false) =>
  ({ name, type: "text", notNull: primaryKey, primaryKey }) as const;
const table = (name: string, rest: Partial<AppSharedTable> = {}): AppSharedTable => ({
  name,
  columns: [text("id", true), text("task_id")],
  indexes: [],
  changeBy: "everyone",
  offline: true,
  in: "groups",
  ...rest,
});
const belongsTo = [{ table: "tasks", field: "task_id" }];
const SHARED = [
  table("tasks"),
  table("comments", { belongsTo }),
  table("attachments", { belongsTo, holdsFiles: true }),
];

type Person = "olga" | "will";
let cloud: LocalCloud<Person>;
const copies: BrowserNode[] = [];

beforeAll(async () => {
  for (const method of ["error", "warn", "log"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  cloud = await openLocalCloud<Person>(
    { [APP]: { shared: SHARED, files: { groups: true } } },
    { olga: { name: "Olga" }, will: { name: "Will" } },
  );
});
afterAll(() => cloud.close());
afterEach(async () => {
  for (const copy of copies.splice(0)) await copy.close();
});

const ask = (who: Person, method: string, path: string, body?: unknown) =>
  cloud.ask(who, APP, method, `/${SETS}${path}`, body, { appServer: true });
const done = (answer: Answer) => {
  expect(answer, JSON.stringify(answer.body)).toMatchObject({ status: 200 });
  return answer.body;
};
const add = async (who: Person, name: string, row: Record<string, unknown>, group = TRIP) =>
  done(await ask(who, "POST", `/${group}/db/${name}`, { row }));
const remove = async (who: Person, name: string, key: string) =>
  done(await ask(who, "DELETE", `/${TRIP}/db/${name}`, { where: { id: key } }));

/** A person uploads a file, and attaches it to a task. */
async function attach(who: Person, task: string, words: string, group = TRIP): Promise<string> {
  const bytes = new TextEncoder().encode(words);
  const started = done(
    await ask(who, "POST", `/${group}/files`, {
      mimeType: "image/png",
      sizeBytes: bytes.length,
      contentHash: sha256(bytes).digest("hex"),
    }),
  ) as { id: string; url: string; headers: Record<string, string> };
  const { url, headers } = started;
  expect((await fetch(url, { method: "PUT", headers, body: Buffer.from(bytes) })).status).toBe(200);
  done(await ask(who, "POST", `/${group}/files/${started.id}/keep`));
  await add(who, "attachments", { id: started.id, task_id: task }, group);
  return started.id;
}
const linkTo = async (file: string, group = TRIP) => {
  const files = [{ id: file, name: "x.png" }];
  const body = done(await ask("will", "POST", `/${group}/files/links`, { files }));
  return (body["links"] as { url: string }[])[0]?.url ?? null;
};
/** The files that count toward the room for the app's files. */
const counted = async () => {
  const { rows } = await cloud.database.query<{ id: string }>(
    `SELECT id FROM ${FILES} WHERE removed_at IS NULL ORDER BY id`,
  );
  return rows.map((row) => row.id);
};
const hasBytes = (file: string) => [...cloud.s3.bucket.keys()].some((key) => key.endsWith(file));

async function copyOf(who: Person): Promise<BrowserNode> {
  const browser = await cloud.browserOf(who, APP);
  const copy = await createBrowserNode({
    driver: nodeSqliteDriver,
    path: ":memory:",
    appId: APP,
    declaration: { tables: [], shared: SHARED },
    userId: who,
    cloudOrigin: CLOUD,
    sign: (channel, _path, body) => browser.headers(body, APP, channel),
  });
  copies.push(copy);
  await sync(copy);
  return copy;
}
async function sync(copy: BrowserNode): Promise<void> {
  const { sharedError, driveError } = await syncBothChannels(copy, 0);
  expect([sharedError, driveError].map(String)).toEqual(["undefined", "undefined"]);
}
const offline = (copy: BrowserNode, method: string, name: string, body: object) =>
  copy.shared!.answer({
    method,
    path: `${SETS}/${TRIP}/db/${name}`,
    search: "",
    body: JSON.stringify(body),
  });

/** Olga owns two groups, where Will writes. */
beforeEach(async () => {
  await cloud.reset();
  for (const group of [TRIP, GARDEN]) {
    done(await ask("olga", "POST", "/groups", { id: group }));
    done(await ask("olga", "PUT", `/${group}/members/will`, { can: "write" }));
    await add("olga", "tasks", { id: "t1" }, group);
  }
  await add("olga", "tasks", { id: "t2" });
});

/** The two ways on which a deletion reaches the cloud. */
const WAYS = [
  ["with a connection", (who: Person, name: string, key: string) => remove(who, name, key)],
  [
    "in a browser that connects later",
    async (who: Person, name: string, key: string) => {
      const copy = await copyOf(who);
      expect((await offline(copy, "DELETE", name, { where: { id: key } }))!.status).toBe(200);
      await sync(copy);
      expect(copy.shared!.waiting()).toBe(0);
    },
  ],
] as const;

describe.each(WAYS)("a deletion %s", (_way, deleted) => {
  it("of a task removes the files of its attachments (APP-DATA-1290)", async () => {
    const [own, other] = [await attach("will", "t1", "one"), await attach("will", "t2", "two")];
    const elsewhere = await attach("will", "t1", "three", GARDEN);
    const link = (await linkTo(own))!;
    await deleted("will", "tasks", "t1");
    expect(await linkTo(own)).toBeNull();
    expect((await fetch(link)).ok).toBe(false);
    expect(hasBytes(own)).toBe(false);
    expect(await counted()).toEqual([other, elsewhere].sort());
    for (const [file, group] of [
      [other, TRIP],
      [elsewhere, GARDEN],
    ] as const) {
      expect((await fetch((await linkTo(file, group))!)).ok).toBe(true);
    }
  });

  it("removes the files of other people too (APP-DATA-1302)", async () => {
    const ofOlga = await attach("olga", "t1", "one");
    await deleted("will", "tasks", "t1");
    expect(await linkTo(ofOlga)).toBeNull();
    expect([await counted(), hasBytes(ofOlga)]).toEqual([[], false]);
  });

  it("of an attachment removes its file alone (APP-DATA-1303)", async () => {
    const [one, two] = [await attach("will", "t1", "one"), await attach("will", "t1", "two")];
    await deleted("will", "attachments", one);
    expect([await linkTo(one), hasBytes(one)]).toEqual([null, false]);
    expect(await counted()).toEqual([two]);
  });

  it("succeeds while the storage fails, and the next cleanup takes the bytes", async () => {
    const file = await attach("will", "t1", "one");
    cloud.files.on(DeleteObjectCommand).rejects(new Error("SlowDown"));
    await deleted("will", "tasks", "t1");
    cloud.s3.answer(cloud.files);
    expect([await linkTo(file), hasBytes(file), await counted()]).toEqual([null, true, []]);
    await cloud.database.query(
      `UPDATE ${FILES} SET removed_at = removed_at - interval '121 minutes'`,
    );
    await attach("will", "t2", "two");
    expect(hasBytes(file)).toBe(false);
  });

  it("opens no session of the storage when no file goes", async () => {
    await attach("will", "t2", "two");
    cloud.files.resetHistory();
    await deleted("will", "tasks", "t1");
    expect(cloud.files.calls()).toHaveLength(0);
  });
});

it("a refused deletion removes no file", async () => {
  const file = await attach("will", "t1", "one");
  const copy = await copyOf("will");
  await offline(copy, "DELETE", "tasks", { where: { id: "t1" } });
  done(await ask("olga", "PUT", `/${TRIP}/members/will`, { can: "read" }));
  await sync(copy);
  expect(await counted()).toEqual([file]);
  expect(hasBytes(file)).toBe(true);
});
