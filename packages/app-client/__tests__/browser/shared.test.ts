/**
 * The entries that the users of an app keep together, in the browser's copy
 * (STA-675): the worker on the SQLite WebAssembly build and the origin-private
 * file system, and the testkit's fake cloud behind the dev server's proxy. Several
 * clients in one page stand in for several tabs.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  drainRememberedCopy,
  openOfflineData,
  type OfflineData,
} from "../../src/browser/client.js";
import {
  addSharedEntry,
  changeSharedEntry,
  createGroup,
  listEntriesOfAllGroups,
  listGroups,
  listPeople,
  listRefusedChanges,
  listSharedEntries,
  removeRefusedChange,
  setGroupMember,
} from "../../src/browser/shared-data.js";
import { newGroupId } from "../../src/group-id.js";
import { rememberedMember, withStore } from "../../src/browser/store.js";
import type { OfflineManifest } from "../../src/browser/manifest.js";
import { LEAGUE_MANIFEST } from "./fixture.js";

const APP = LEAGUE_MANIFEST.id;
const SAM = "user-1";
const KIM = "user-2";
const workerUrl = new URL("../../src/browser/worker.ts", import.meta.url);
const fullDiskWorkerUrl = new URL("./full-disk-worker.ts", import.meta.url);
const refusedWorkerUrl = new URL("./storage-refused-worker.ts", import.meta.url);

let open: OfflineData[] = [];
/** The names of this test's entries start with it, because one cloud serves every test. */
let run = "";
const id = (name: string) => `${run}-${name}`;

const control = (what: string, body: unknown) =>
  fetch(`/__stand-in-cloud/${what}`, { method: "POST", body: JSON.stringify(body) });

/** Hold the lock of Sam's copy, as a tab that the browser suspended does. Answers how to end it. */
async function holdCopy(): Promise<() => void> {
  return new Promise((held) => {
    void navigator.locks.request(
      `starkeep-offline:${APP}:${SAM}`,
      () => new Promise<void>((free) => held(() => free())),
    );
  });
}

/** What a page without a network sees: no answer for the session and none of the data proxy. */
const noNetwork: typeof fetch = async (input, init) => {
  if (String(input).includes(`/apps/${APP}/`)) throw new TypeError("Failed to fetch");
  return fetch(input, init);
};

async function page(
  over: {
    manifest?: OfflineManifest;
    roundEveryMs?: number;
    workerUrl?: URL;
    fetch?: typeof fetch;
  } = {},
): Promise<OfflineData> {
  const client = await openOfflineData({
    manifest: LEAGUE_MANIFEST,
    basePath: `/apps/${APP}`,
    proxyPath: "api/local-data",
    workerUrl,
    ...over,
  });
  open.push(client);
  return client;
}

/** A page whose copy answers. */
async function readyPage(over: Parameters<typeof page>[0] = {}): Promise<OfflineData> {
  const client = await page(over);
  await client.ready;
  return client;
}

function shut(client: OfflineData): void {
  client.close();
  open = open.filter((one) => one !== client);
}

const games = async (copy: OfflineData): Promise<Record<string, unknown>[]> => {
  const where = { id: { prefix: `${run}-` } };
  const order = [{ col: "id" }];
  const answer = await listSharedEntries(APP, "games", { copy }, { where, order, limit: 100 });
  if (!answer.ok) throw new Error(`no entries: ${JSON.stringify(answer)}`);
  return answer.value.entries;
};
const titles = async (copy: OfflineData) => (await games(copy)).map(({ title }) => title);
const add = (copy: OfflineData, name: string, title: string) =>
  addSharedEntry(APP, "games", { id: id(name), title }, { copy });
const change = (copy: OfflineData, name: string, title: string) =>
  changeSharedEntry(APP, "games", { id: id(name) }, { title }, { copy });

/** What a person does in the cloud, as in another browser. */
const inCloud = (
  person: string,
  op: "add" | "change" | "remove",
  name: string,
  values?: Record<string, unknown>,
  table = "games",
  group?: string,
) => control("entries", { person, op, table, key: { id: id(name) }, values, group });
async function cloudTitles(): Promise<unknown[]> {
  const res = await fetch("/__stand-in-cloud/entries");
  const { entries } = (await res.json()) as { entries: Record<string, unknown>[] };
  return entries
    .filter((row) => String(row["id"]).startsWith(`${run}-`))
    .map((row) => row["title"]);
}

/** The requests of the league's copy since `since`: its exchanges, registrations and tickets. */
async function requests(since: number): Promise<{ path: string; channel: string | null }[]> {
  const res = await fetch("/__stand-in-cloud/exchanges");
  const { seen } = (await res.json()) as {
    seen: { at: number; path: string; channel: string | null }[];
  };
  return seen.filter(({ at, path }) => at >= since && path.startsWith(`/apps/${APP}/`));
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out");
    await wait(50);
  }
}
const inStep = (copy: OfflineData) => until(() => copy.pendingChanges() === 0);

/** The bytes of every file below the person's folder of the copy. */
async function bytesOf(person: string): Promise<string> {
  let directory = await navigator.storage.getDirectory();
  for (const name of ["starkeep", APP, person]) {
    const next = await directory.getDirectoryHandle(name).catch(() => null);
    if (!next) return "";
    directory = next;
  }
  const texts: string[] = [];
  const read = async (folder: FileSystemDirectoryHandle): Promise<void> => {
    for await (const entry of (
      folder as unknown as { values(): AsyncIterable<FileSystemHandle> }
    ).values()) {
      if (entry.kind === "directory") await read(entry as FileSystemDirectoryHandle);
      else texts.push(await textOf(entry as FileSystemFileHandle));
    }
  };
  // The browser refuses a file that the worker changed after `getFile`.
  const textOf = async (file: FileSystemFileHandle): Promise<string> => {
    for (let tries = 0; ; tries += 1) {
      try {
        return await (await file.getFile()).text();
      } catch (error) {
        if ((error as Error).name !== "NotReadableError" || tries === 20) throw error;
        await wait(50);
      }
    }
  };
  await read(directory);
  return texts.join("");
}

beforeEach(() => {
  run = crypto.randomUUID().slice(0, 8);
});

afterEach(async () => {
  await control("hold-session", { ms: 0 });
  await control("hold-exchanges", { ms: 0 });
  await control("offline", { offline: false });
  await control("account-apps", { apps: "all" });
  await control("fail-exchanges", { count: 0 });
  await control("groups", { groups: [] });
  await control("sign-outs", {});
  await control("sign-in-silent", { silent: false });
  await control("signed-in", { signedIn: true });
  for (const client of open) client.close();
  open = [];
  // Each test starts without a copy of either person.
  for (const userId of [SAM, KIM]) {
    await control("member", { userId });
    await control("signed-in", { signedIn: true });
    const client = await page();
    await client.ready;
    await client.signOut({ discardPending: true });
    client.close();
  }
  open = [];
  await control("member", { userId: SAM });
  await control("signed-in", { signedIn: true });
});

describe("shared entries without a connection", () => {
  it("open, change and wait in the browser, and reach the cloud later (APP-DATA-1230, APP-DATA-1239)", async () => {
    await inCloud(KIM, "add", "g1", { title: "Final", place: "Park" });
    const first = await readyPage();
    expect(await titles(first)).toEqual(["Final"]);
    shut(first);

    await control("offline", { offline: true });
    const offline = await readyPage({ fetch: noNetwork });
    expect(await titles(offline)).toEqual(["Final"]);
    expect(await listPeople(APP, { copy: offline }, { ids: [KIM] })).toMatchObject({
      value: [{ id: KIM, name: "Kim" }],
    });
    await change(offline, "g1", "Big final");
    await change(offline, "g1", "Biggest final");
    await add(offline, "g2", "Semi-final");
    await until(() => offline.pendingChanges() === 2);
    shut(offline);

    await control("offline", { offline: false });
    const again = await readyPage();
    expect(await titles(again)).toEqual(["Biggest final", "Semi-final"]);
    await inStep(again);
    expect((await cloudTitles()).sort()).toEqual(["Biggest final", "Semi-final"]);
  });

  it("show a change in every tab without a reload (APP-DATA-1241)", async () => {
    const leader = await readyPage();
    const other = await readyPage();
    const told = { leader: 0, other: 0 };
    leader.onEntries(() => told.leader++);
    other.onEntries(() => told.other++);
    await add(other, "g1", "Final");
    await until(() => told.leader > 0 && told.other > 0);
    expect(await titles(leader)).toEqual(["Final"]);

    await inStep(leader);
    await inCloud(KIM, "change", "g1", { title: "Big final" });
    const before = { ...told };
    await leader.sync();
    await until(() => told.leader > before.leader && told.other > before.other);
    expect(await titles(other)).toEqual(["Big final"]);
  });

  it("count as kept only after the browser stored them (APP-DATA-1240)", async () => {
    const copy = await readyPage({ workerUrl: fullDiskWorkerUrl });
    await add(copy, "g1", "Final");
    await inStep(copy);
    new BroadcastChannel("full-disk").postMessage("full");
    const large = "x".repeat(15_000);
    let kept = 0;
    await until(async () => {
      const answer = await add(copy, `x${kept}`, large);
      if (answer.ok) kept++;
      return !answer.ok && !answer.cloudRequired && answer.reason === "not-stored";
    });
    expect(await games(copy)).toHaveLength(1 + kept);
    expect(copy.pendingChanges()).toBe(kept);
  });

  it("tell the person that a change came after a deletion (APP-DATA-1276)", async () => {
    await inCloud(SAM, "add", "g1", { title: "Final" });
    const copy = await readyPage();
    await control("offline", { offline: true });
    await change(copy, "g1", "Big final");
    await inCloud(KIM, "remove", "g1");
    await control("offline", { offline: false });
    await copy.sync();
    await inStep(copy);
    expect(await titles(copy)).toEqual([]);
    const listed = await listRefusedChanges(APP, { copy });
    expect(listed).toMatchObject({
      ok: true,
      value: expect.arrayContaining([
        expect.objectContaining({ key: { id: id("g1") }, code: "after-deletion" }),
      ]) as unknown,
    });
  });
});

describe("the browser's storage", () => {
  it("loads what the cloud holds after the browser deleted it (SYNC-1251)", async () => {
    const first = await readyPage();
    await add(first, "g1", "Final");
    await inStep(first);
    shut(first);
    await until(async () => {
      const root = await navigator.storage.getDirectory();
      return root.removeEntry("starkeep", { recursive: true }).then(
        () => true,
        () => false,
      );
    });
    await withStore("readwrite", (store) => store.clear());
    const again = await readyPage();
    expect(await titles(again)).toEqual(["Final"]);
    expect(again.pendingChanges()).toBe(0);
  });

  it("leaves every call to the data proxy when the browser refuses it (SYNC-1252)", async () => {
    const copy = await readyPage({ workerUrl: refusedWorkerUrl });
    expect(copy.status).toBe("storage-unavailable");
    expect((await copy.fetch("app-data/sets/set-everyone/db/games")).status).toBe(503);
  });
});

describe("what leaves the browser", () => {
  it("is every entry when the person may no longer use the app (ACCESS-1244)", async () => {
    await inCloud(KIM, "add", "g1", { title: `Secret ${run}` });
    const copy = await readyPage();
    await control("offline", { offline: true });
    await add(copy, "g2", "Waits");
    await control("offline", { offline: false });
    await control("account-apps", { apps: ["dice"] });
    await copy.sync();
    await until(() => copy.pendingChanges() === 0);
    await expect(titles(copy)).rejects.toThrow("no entries");
  });

  it("is every entry of other people once nobody is signed in (ACCESS-1245)", async () => {
    await inCloud(KIM, "add", "g1", { title: "Final" });
    const copy = await readyPage();
    await control("offline", { offline: true });
    await add(copy, "g2", "Waits");
    await control("offline", { offline: false });
    await control("signed-in", { signedIn: false });
    await copy.sync();
    expect(copy.status).toBe("signed-out");
    await expect(titles(copy)).rejects.toThrow("no entries");
    expect(copy.pendingChanges()).toBe(1);
    shut(copy);

    await control("signed-in", { signedIn: true });
    const again = await readyPage();
    await inStep(again);
    expect(await titles(again)).toEqual(["Final", "Waits"]);
  });

  it("is every entry of other people at the next contact, when the answer to a sign-out got lost (ACCESS-1278)", async () => {
    await inCloud(KIM, "add", "g1", { title: `Final ${run}` });
    const copy = await readyPage();
    await until(async () => (await bytesOf(SAM)).includes(`Final ${run}`));
    await control("sign-outs", { loseAnswer: true });
    expect(await copy.signOut()).toEqual({ wiped: false, pending: 0, refused: "no-connection" });
    expect(await titles(copy)).toEqual([`Final ${run}`]);
    await control("sign-outs", {});
    await copy.sync();
    expect(copy.status).toBe("signed-out");
    await expect(titles(copy)).rejects.toThrow("no entries");
    shut(copy);
    expect(await bytesOf(SAM)).not.toContain(run);
  });

  it("is every entry of the first person's copy when a second person opens the app (ACCESS-1246)", async () => {
    await inCloud(KIM, "add", "g1", { title: "Final" });
    const left = await readyPage();
    expect(await titles(left)).toEqual(["Final"]);
    await control("member", { userId: KIM });
    const second = await readyPage();
    expect(await titles(second)).toEqual(["Final"]);
    // The tab that the first person left open shows nothing either.
    await until(() => left.status === "signed-out");
    await expect(titles(left)).rejects.toThrow("no entries");
    expect((await rememberedMember(APP))?.userId).toBe(KIM);
  });

  it("is the whole copy when the disk is too full to remove an entry", async () => {
    await inCloud(KIM, "add", "g1", { title: "Final" });
    const copy = await readyPage({ workerUrl: fullDiskWorkerUrl });
    new BroadcastChannel("full-disk").postMessage("stuck");
    await control("signed-in", { signedIn: false });
    // The message to the worker and the round travel on two ways.
    await wait(200);
    await copy.sync();
    await until(() => copy.status === "signed-out");
    await expect(titles(copy)).rejects.toThrow("no entries");
    shut(copy);
    expect(await bytesOf(SAM)).not.toContain(run);
  });

  it("is the whole copy at a sign-out, after the waiting changes reached the cloud (ACCESS-1247)", async () => {
    await inCloud(KIM, "add", "g1", { title: `Final ${run}` });
    const copy = await readyPage();
    const other = await readyPage();
    await add(other, "g2", "Semi-final");
    expect(await copy.signOut()).toMatchObject({ wiped: true, pending: 0 });
    expect((await cloudTitles()).sort()).toEqual([`Final ${run}`, "Semi-final"]);
    for (const tab of [copy, other]) await expect(titles(tab)).rejects.toThrow("no entries");
    expect(await bytesOf(SAM)).not.toContain(run);
  });

  it("is nothing while a change that the cloud refused stands on the list (ACCESS-243, APP-DATA-1276)", async () => {
    for (const name of ["g1", "g2"]) await inCloud(SAM, "add", name, { title: "Final" });
    const leader = await readyPage();
    const follower = await readyPage();
    for (const [tab, name] of [
      [leader, "g1"],
      [follower, "g2"],
    ] as const) {
      await control("offline", { offline: true });
      await change(tab, name, "Big final");
      await inCloud(KIM, "remove", name);
      await control("offline", { offline: false });
      expect(await tab.signOut()).toEqual({ wiped: false, pending: 1 });
      const listed = await listRefusedChanges(APP, { copy: tab });
      if (!listed.ok) throw new Error(JSON.stringify(listed));
      expect(listed.value.map(({ key }) => key["id"])).toEqual([id(name)]);
      // The count stays until the person closes the line.
      expect(await tab.signOut()).toEqual({ wiped: false, pending: 1 });
      await removeRefusedChange(APP, listed.value[0]!.id, { copy: tab });
    }
    expect(await leader.signOut()).toMatchObject({ wiped: true, pending: 0 });
    await expect(titles(follower)).rejects.toThrow("no entries");
  });

  it("is the whole copy at a sign-out while the sign-in service is silent, unless a change waits (ACCESS-1247, ACCESS-1248)", async () => {
    const copy = await readyPage();
    await add(copy, "g1", "Final");
    await inStep(copy);
    await control("sign-in-silent", { silent: true });
    await change(copy, "g1", "Big final");
    // The app's server answers, so the app can ask the person about the change.
    const answer = await copy.signOut();
    expect(answer).toMatchObject({ wiped: false, pending: 1 });
    expect(answer.refused).toBeUndefined();
    expect(await titles(copy)).toEqual(["Big final"]);
    await control("sign-in-silent", { silent: false });
    await copy.sync();
    await inStep(copy);
    await control("sign-in-silent", { silent: true });
    // The app's server ends the session without the sign-in service.
    expect(await copy.signOut()).toMatchObject({ wiped: true, pending: 0 });
    expect(await bytesOf(SAM)).toBe("");
  });

  it("is the whole copy when the app moved, after the waiting changes reached the cloud (APP-LIFE-1256)", async () => {
    await inCloud(KIM, "add", "g1", { title: "Final" });
    const copy = await readyPage();
    await control("offline", { offline: true });
    await add(copy, "g2", "Semi-final");
    shut(copy);
    expect(await drainRememberedCopy(APP, false)).toMatchObject({ wiped: false, pending: 1 });
    await control("offline", { offline: false });
    expect(await drainRememberedCopy(APP, false)).toMatchObject({ wiped: true, pending: 0 });
    expect((await cloudTitles()).sort()).toEqual(["Final", "Semi-final"]);
    expect(await bytesOf(SAM)).not.toContain(run);
  });

  it("is every entry of a table that an update no longer marks (APP-LIFE-1257)", async () => {
    await inCloud(KIM, "add", "g1", { title: `Final ${run}` });
    shut(await readyPage());
    await until(async () => (await bytesOf(SAM)).includes(`Final ${run}`));
    const [games, messages] = LEAGUE_MANIFEST.infraRequirements.appSharedData.tables;
    const tables = [
      { ...games!, offline: false },
      { ...messages!, offline: true },
    ];
    const infraRequirements = { ...LEAGUE_MANIFEST.infraRequirements, appSharedData: { tables } };
    const copy = await readyPage({ manifest: { ...LEAGUE_MANIFEST, infraRequirements } });
    await copy.sync();
    // The app's page asks the cloud for such a table, which this test's data proxy does not answer.
    await expect(titles(copy)).rejects.toThrow("no entries");
    shut(copy);
    expect(await bytesOf(SAM)).not.toContain(`Final ${run}`);
  });

  it("is every entry when an update takes the last mark away from an app with own rows (APP-LIFE-1257)", async () => {
    await inCloud(KIM, "add", "g1", { title: `Final ${run}` });
    shut(await readyPage());
    await until(async () => (await bytesOf(SAM)).includes(`Final ${run}`));
    const { tables } = LEAGUE_MANIFEST.infraRequirements.appSharedData;
    const infraRequirements = {
      ...LEAGUE_MANIFEST.infraRequirements,
      appSpecificSyncable: {
        tables: [
          {
            name: "notes",
            columns: [{ name: "id", type: "text" as const, primaryKey: true, notNull: true }],
          },
        ],
      },
      appSharedData: { tables: tables.map((table) => ({ ...table, offline: false })) },
    };
    shut(await readyPage({ manifest: { ...LEAGUE_MANIFEST, infraRequirements } }));
    await until(async () => !(await bytesOf(SAM)).includes(`Final ${run}`));
  });

  it("never was an entry of a table without the mark (ACCESS-1249)", async () => {
    const secret = `Zucchini ${run}`;
    await inCloud(KIM, "add", "m1", { title: secret }, "messages");
    await inCloud(KIM, "add", "g1", { title: `Final ${run}` });
    const copy = await readyPage();
    await inStep(copy);
    expect((await copy.fetch("app-data/sets/set-everyone/db/messages")).status).toBe(503);
    shut(copy);
    await until(async () => (await bytesOf(SAM)).includes(`Final ${run}`));
    expect(await bytesOf(SAM)).not.toContain(secret);
  });
});

describe("the groups of a person", () => {
  let trip = "";
  let garden = "";
  const TRIP_TASK = "Book hotel";
  beforeEach(async () => {
    [trip, garden] = [newGroupId(), newGroupId()];
    await kimShares("write");
    await inCloud(KIM, "add", "1", { title: `${TRIP_TASK} ${run}` }, "tasks", trip);
    await inCloud(SAM, "add", "1", { title: "Buy seeds" }, "tasks", garden);
  });

  /** Kim's group, in which Sam has this right or none, and Sam's own one. */
  const kimShares = (can: "read" | "write" | null) =>
    control("groups", {
      groups: [
        { id: trip, owner: KIM, people: can === null ? [] : [{ id: SAM, can }] },
        { id: garden, owner: SAM, people: [] },
      ],
    });
  const tasks = async (copy: OfflineData, group: string) => {
    const answer = await listSharedEntries(APP, "tasks", { copy, group });
    return answer.ok ? answer.value.entries.map(({ title }) => title) : answer;
  };
  const rename = (copy: OfflineData, group: string, title: string) =>
    changeSharedEntry(APP, "tasks", { id: id("1") }, { title }, { copy, group });
  const tasksInCloud = async (group: string, person: string) => {
    await control("member", { userId: person });
    const res = await fetch(`/__stand-in-cloud/entries?table=tasks&group=${group}`);
    await control("member", { userId: SAM });
    return ((await res.json()) as { entries: { title: string }[] }).entries.map((e) => e.title);
  };

  it("open and change without a connection, with the rights and the names (APP-DATA-1236, APP-DATA-1237, APP-DATA-1238)", async () => {
    shut(await readyPage());
    await control("offline", { offline: true });
    const copy = await readyPage({ fetch: noNetwork });
    expect(await listGroups(APP, { copy })).toMatchObject({
      value: expect.arrayContaining([
        { id: trip, can: "write", owner: KIM, people: [{ id: SAM, can: "write" }] },
        { id: garden, can: "owner", owner: SAM, people: [] },
      ]) as unknown,
    });
    expect(await listPeople(APP, { copy, group: trip }, { ids: [KIM] })).toMatchObject({
      value: [{ id: KIM, name: "Kim" }],
    });
    const all = await listEntriesOfAllGroups(APP, "tasks", { copy });
    expect(all.ok && all.value.entries.map((e) => [e.group_id, e.created_by]).sort()).toEqual(
      [
        [trip, KIM],
        [garden, SAM],
      ].sort(),
    );
    expect(await rename(copy, trip, "Book a cabin")).toMatchObject({ ok: true });
    expect(await tasks(copy, garden)).toEqual(["Buy seeds"]);
    // A change of the group itself needs the cloud.
    await expect(setGroupMember(APP, garden, KIM, "read", { copy })).rejects.toThrow();
    await expect(createGroup(APP, newGroupId(), { copy })).rejects.toThrow();
    expect(copy.pendingChanges()).toBe(1);

    await control("offline", { offline: false });
    await copy.sync();
    await inStep(copy);
    expect(await tasksInCloud(trip, KIM)).toEqual(["Book a cabin"]);
  });

  it("leave the browser when the owner takes the person off, and no other group leaves (ACCESS-1242)", async () => {
    const copy = await readyPage();
    await until(async () => (await bytesOf(SAM)).includes(`${TRIP_TASK} ${run}`));
    await control("offline", { offline: true });
    await rename(copy, trip, "Lost");
    await rename(copy, garden, "Kept");
    await kimShares(null);
    await control("offline", { offline: false });
    await copy.sync();
    await inStep(copy);
    const groups = await listGroups(APP, { copy });
    expect(groups.ok && groups.value.map((group) => group.id)).toEqual([garden]);
    expect(await tasks(copy, trip)).toMatchObject({ ok: false });
    expect(await tasks(copy, garden)).toEqual(["Kept"]);
    expect(await tasksInCloud(trip, KIM)).toEqual([`${TRIP_TASK} ${run}`]);
    shut(copy);
    expect(await bytesOf(SAM)).not.toContain(TRIP_TASK);
  });

  it("stay at a sign-out whose own sync lost a change, also when a group with an older loss goes (ACCESS-243)", async () => {
    const copy = await readyPage();
    await control("offline", { offline: true });
    await rename(copy, trip, "Too late");
    await kimShares("read");
    await control("offline", { offline: false });
    await copy.sync();
    await inStep(copy);
    const lost = await listRefusedChanges(APP, { copy, group: trip });
    expect(lost.ok && lost.value).toHaveLength(1);

    await control("offline", { offline: true });
    await rename(copy, garden, "Buy bulbs");
    await inCloud(SAM, "remove", "1", undefined, "tasks", garden);
    await kimShares(null);
    await control("offline", { offline: false });
    expect(await copy.signOut()).toEqual({ wiped: false, pending: 1 });
    const listed = await listRefusedChanges(APP, { copy, group: garden });
    expect(listed.ok && listed.value).toHaveLength(1);
    expect(await copy.signOut({ discardPending: true })).toMatchObject({ wiped: true, pending: 1 });
  });

  it("cost one question for the session and one sync at an opening, however many there are", async () => {
    await control("groups", {
      groups: [trip, garden, newGroupId()].map((id) => ({ id, owner: SAM, people: [] })),
    });
    let asked = 0;
    const counting: typeof fetch = (input, init) => {
      if (String(input).includes("/api/session")) asked++;
      return fetch(input, init);
    };
    /** What an opening sends: questions for the session, and syncs. */
    const opening = async () => {
      asked = 0;
      const since = Date.now();
      const copy = await readyPage({ fetch: counting });
      await wait(1_500);
      const groups = await listGroups(APP, { copy });
      expect(groups.ok && groups.value).toHaveLength(3);
      shut(copy);
      const sent = (await requests(since)).map(({ path }) => path.replace(`/apps/${APP}/`, ""));
      return { asked, sent };
    };
    // A new browser learns of the groups with its first exchange, and loads them with the second.
    const exchange = "sync/exchange";
    const first = await opening();
    expect(first.asked).toBe(1);
    expect(first.sent.filter((path) => path === exchange)).toHaveLength(2);
    expect(await opening()).toEqual({ asked: 1, sent: [exchange] });
  });

  it("show several new groups after one sync in every tab", async () => {
    const leader = await readyPage();
    const copy = await readyPage();
    await inStep(leader);
    const since = Date.now();
    const added = [newGroupId(), newGroupId(), newGroupId()];
    for (const group of added) {
      expect(await createGroup(APP, group, { copy })).toMatchObject({ ok: true });
    }
    await until(async () => {
      const listed = await listGroups(APP, { copy: leader });
      return listed.ok && added.every((group) => listed.value.some((one) => one.id === group));
    });
    const syncs = (await requests(since)).filter(({ path }) => path.endsWith("/sync/exchange"));
    // The first exchange brings the list, and the second one the entries of the new groups.
    expect(syncs).toHaveLength(2);
  });
});

describe("the opening", () => {
  it("shows the copy after one second when the session gets no answer (SYNC-1277)", async () => {
    await inCloud(KIM, "add", "g1", { title: "Final" });
    shut(await readyPage());
    await control("hold-session", { ms: 3_000 });
    const started = Date.now();
    const copy = await readyPage();
    expect(await titles(copy)).toEqual(["Final"]);
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(copy.userId).toBe(SAM);
    // The answer names the same person, so the page goes on.
    await wait(2_500);
    expect(copy.status).toBe("offline-ready");
    expect(await titles(copy)).toEqual(["Final"]);
  });

  it("opens the first copy of a browser when the session's answer comes after the wait", async () => {
    await inCloud(KIM, "add", "g1", { title: "Final" });
    await control("hold-session", { ms: 6_500 });
    const copy = await readyPage();
    expect(copy.status).toBe("online-only");
    expect(copy.userId).toBeNull();
    let told = 0;
    copy.onEntries(() => told++);
    await until(() => copy.status === "offline-ready" && told > 0);
    expect(copy.userId).toBe(SAM);
    expect(await titles(copy)).toEqual(["Final"]);
    await add(copy, "g2", "Semi-final");
    await inStep(copy);
    expect((await cloudTitles()).sort()).toEqual(["Final", "Semi-final"]);
  });

  it("closes the copy again when a late answer names another person (SYNC-1277)", async () => {
    await inCloud(KIM, "add", "g1", { title: "Final" });
    shut(await readyPage());
    await control("member", { userId: KIM });
    await control("hold-session", { ms: 2_500 });
    const copy = await readyPage();
    expect(copy.userId).toBe(SAM);
    expect(await titles(copy)).toEqual(["Final"]);
    let told = 0;
    copy.onEntries(() => told++);
    await until(() => copy.status === "signed-out");
    expect(told).toBeGreaterThan(0);
    // A round can learn of the end of the session before the answer comes.
    await until(() => copy.userId === null);
    await expect(titles(copy)).rejects.toThrow("no entries");
    shut(copy);
    // The next page shows the copy of the person who is signed in, also on a slow network.
    await until(async () => (await rememberedMember(APP))?.userId === KIM);
    expect((await readyPage()).userId).toBe(KIM);
  });
});

describe("an opening in a second tab", () => {
  it("brings what others changed (APP-DATA-1232)", async () => {
    await inStep(await readyPage());
    // The cloud gets one sync for an opening and a return within the same second.
    await wait(1_500);
    await inCloud(KIM, "add", "g1", { title: "Final" });
    const second = await readyPage();
    await until(async () => (await titles(second)).length > 0);
    expect(await titles(second)).toEqual(["Final"]);
  });

  it("shows the entries again after a new sign-in, also in the first tab (ACCESS-1245)", async () => {
    await inCloud(KIM, "add", "g1", { title: "Final" });
    const first = await readyPage();
    await control("signed-in", { signedIn: false });
    await first.sync();
    expect(first.status).toBe("signed-out");
    await control("signed-in", { signedIn: true });
    await wait(1_500);
    const second = await readyPage();
    await until(() => first.status === "offline-ready" && second.status === "offline-ready");
    for (const copy of [first, second]) expect(await titles(copy)).toEqual(["Final"]);
  });

  it("is ready after a few seconds when the tab that holds the copy never answers", async () => {
    const free = await holdCopy();
    try {
      const copy = await page();
      const ready = copy.ready.then(() => true);
      expect(await Promise.race([ready, wait(10_000)])).toBe(true);
    } finally {
      free();
    }
  });
});

describe("a sync that the app asks for", () => {
  it("ends after a change of a second tab reached the cloud", async () => {
    await inStep(await readyPage());
    const second = await readyPage();
    await add(second, "g1", "Final");
    expect(await second.sync()).toBe("complete");
    expect(await cloudTitles()).toEqual(["Final"]);
  });

  it("ends after a change that came during another sync reached the cloud", async () => {
    const copy = await readyPage();
    await copy.sync();
    await control("hold-exchanges", { ms: 800 });
    const first = copy.sync();
    await wait(300);
    await add(copy, "g1", "Final");
    expect(await copy.sync()).toBe("complete");
    expect(await cloudTitles()).toEqual(["Final"]);
    await first;
  });

  it("ends without an answer when the tab that holds the copy is silent", async () => {
    const free = await holdCopy();
    const silent = new BroadcastChannel(`starkeep-offline:${APP}:${SAM}`);
    try {
      const copy = await page();
      silent.postMessage({ kind: "status", status: "offline-ready" });
      await until(() => copy.status === "offline-ready");
      expect(await Promise.race([copy.sync(), wait(10_000)])).toBe("not-leader");
    } finally {
      silent.close();
      free();
    }
  });
});

describe("a page at rest", () => {
  it("asks the cloud once at an opening and once at a return", async () => {
    const before = await readyPage();
    // The first sync of a new copy asks one question more.
    await before.sync();
    shut(before);
    await wait(1_500);
    let asked = 0;
    const counting: typeof fetch = (input, init) => {
      if (String(input).includes("/api/session")) asked++;
      return fetch(input, init);
    };
    const opening = Date.now();
    await readyPage({ fetch: counting });
    await wait(1_500);
    expect(asked).toBe(1);
    expect(await requests(opening)).toMatchObject([{ path: `/apps/${APP}/sync/exchange` }]);
    const coming = Date.now();
    window.dispatchEvent(new Event("focus"));
    await wait(1_500);
    expect(asked).toBe(1);
    expect(await requests(coming)).toMatchObject([{ path: `/apps/${APP}/sync/exchange` }]);
  });

  it("sends nothing, and a return to any tab brings what others changed (APP-DATA-1232)", async () => {
    const leader = await readyPage({ roundEveryMs: 200 });
    const other = await readyPage({ roundEveryMs: 200 });
    await inStep(leader);
    await wait(1_200);
    const since = Date.now();
    await wait(1_500);
    expect(await requests(since)).toEqual([]);

    await inCloud(KIM, "add", "g1", { title: "Final" });
    other.onEntries(() => {});
    window.dispatchEvent(new Event("focus"));
    await until(async () => (await titles(other)).includes("Final"));
    await wait(1_000);
    // Both clients live in this page, so one return reaches both and still costs one exchange.
    expect(await requests(since)).toHaveLength(1);
  });

  it("brings what others changed when any tab asks for it", async () => {
    const leader = await readyPage();
    const other = await readyPage();
    await inStep(leader);
    await inCloud(KIM, "add", "g1", { title: "Final" });
    await other.sync();
    await until(async () => (await titles(other)).includes("Final"));
  });

  it("tries again while a change waits, and stops once the cloud has it", async () => {
    const copy = await readyPage({ roundEveryMs: 300 });
    await inStep(copy);
    await control("offline", { offline: true });
    await add(copy, "g1", "Final");
    await wait(1_500);
    expect(copy.pendingChanges()).toBe(1);
    await control("offline", { offline: false });
    await inStep(copy);
    expect(await cloudTitles()).toEqual(["Final"]);
    await wait(700);
    const since = Date.now();
    await wait(1_200);
    expect(await requests(since)).toEqual([]);
  });
});
