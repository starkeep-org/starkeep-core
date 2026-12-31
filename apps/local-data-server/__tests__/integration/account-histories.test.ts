/**
 * Random histories of an account whose rights come and go (STA-634), compared
 * with a plain list of rules.
 *
 * Two computers of one member work on a library, on the rows of two apps and on
 * the shared entries of one of them. In between, common data and the chosen apps
 * come and go, syncs overlap, the cloud drops exchanges, and a computer loses its
 * connection or restarts. The rules:
 *
 * 1. The library syncs while the account has common data. An app syncs while it
 *    is chosen, or while all apps count, which needs common data.
 * 2. What a computer adds or changes without the right does not reach the cloud
 *    before the right is back.
 * 3. A computer never loses what stands on it.
 * 4. At rest, the two computers and the cloud hold the same of everything that
 *    has the right, and the last edit of a row wins.
 *
 * A failed history names its seed. `STARKEEP_HISTORY_SEEDS=<first>-<last>` runs others.
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addSharedEntry, listSharedEntries, signedFetch } from "@starkeep/app-client";
import type { DeclaredSharedTable } from "@starkeep/common-data-api";
import { LOCAL_TABLES } from "@starkeep/protocol-primitives";
import {
  FAKE_CLOUD_ACCOUNT,
  FAKE_CLOUD_USER_ID,
  startFakeCloud,
  startLocalDataServer,
  type FakeCloud,
  type LocalDataServer,
} from "@starkeep/testkit";
import { createFakeSharedEntries, type FakeSharedEntries } from "@starkeep/testkit/shared-entries";
import {
  createRecordWithBytes,
  eventually,
  installApp,
  listRecords,
  testAppManifest,
} from "../helpers.js";

const STEPS = 30;
const [first = 1, last = 12] = process.env["STARKEEP_HISTORY_SEEDS"]?.split("-").map(Number) ?? [];
const SEEDS = Array.from({ length: last - first + 1 }, (_, i) => first + i);

const NOTES = "testapp";
const LEAGUE = "league";
const TODOS: DeclaredSharedTable[] = [
  {
    name: "todos",
    changeBy: "everyone",
    offline: true,
    columns: [
      { name: "id", type: "text", primaryKey: true, notNull: true },
      { name: "title", type: "text" },
    ],
  },
];
const base = testAppManifest({ targets: ["local", "cloud"] });
const MANIFESTS = [
  base,
  {
    ...base,
    id: LEAGUE,
    name: "League",
    protocolMinVersion: "1.7.0",
    infraRequirements: {
      ...(base["infraRequirements"] as Record<string, unknown>),
      appSharedData: { tables: TODOS },
    },
  },
];

/** The same numbers for the same seed (mulberry32). */
function numbers(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    below: (n: number) => Math.floor(next() * n),
    oneOf: <T>(all: readonly T[]): T => all[Math.floor(next() * all.length)]!,
  };
}

async function computerOf(cloud: FakeCloud, name: string) {
  const env = { STARKEEP_COGNITO_ENDPOINT: cloud.cognitoEndpoint };
  let server: LocalDataServer = await startLocalDataServer({
    env,
    config: { apiGatewayUrl: cloud.url, pullIntervalMs: 700, pushDebounceMs: 20 },
  });
  const secrets = new Map<string, string>();
  for (const manifest of MANIFESTS) {
    const { appId, hmacSecret } = await installApp(server, manifest);
    secrets.set(appId, hmacSecret);
  }
  const credsOf = (appId: string) => ({
    appId,
    hmacSecret: secrets.get(appId)!,
    dataServerUrl: server.url,
  });
  const as = (appId: string) => ({
    ...credsOf(appId),
    fetch: (path: string, init?: Parameters<typeof signedFetch>[2]) =>
      signedFetch(credsOf(appId), path, init),
  });
  const caller = () => ({ userToken: null, creds: credsOf(LEAGUE) });
  const json = (method: string, body: unknown) => ({
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return {
    name,
    syncNow: async () => {
      const res = await as(NOTES).fetch("/sync/now", json("POST", {}));
      await res.arrayBuffer();
    },
    /** Asks the cloud for something that syncs nothing, which brings a new token. */
    renewToken: async () => {
      await (await as(NOTES).fetch("/cloud/data/types")).arrayBuffer();
    },
    /** Takes a photo's row away under the server, as a restored backup does. */
    losePhoto: (id: string) => {
      const db = new DatabaseSync(join(server.starkeepDir, "data.db"), { timeout: 5_000 });
      try {
        db.exec(`DELETE FROM "${LOCAL_TABLES.records}" WHERE id = '${id}'`);
      } finally {
        db.close();
      }
    },
    /** Whether a check found that the cloud or this computer lost something of the library. */
    checkFinds: async () => {
      for (let tries = 0; tries < 20; tries += 1) {
        const res = await as(NOTES).fetch("/sync/verify", json("POST", {}));
        const { channels } = (await res.json()) as {
          channels: Array<{
            appId: string;
            result: { missingAtPeer: number; missingLocally: number } | null;
          }>;
        };
        const library = channels.find((one) => one.appId === "starkeep-drive");
        if (library) {
          const { missingAtPeer = 0, missingLocally = 0 } = library.result ?? {};
          return missingAtPeer + missingLocally > 0;
        }
        // The next engine waits for the last round of the old one.
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return false;
    },
    addPhoto: async (label: string) =>
      (await createRecordWithBytes(as(NOTES), { bytes: label, fileName: `${label}.jpg` })).record
        .id,
    /** The photos whose file this computer opens. */
    photos: async () => {
      const ids: string[] = [];
      for (const { id } of await listRecords(as(NOTES), "?limit=500")) {
        const link = await as(NOTES).fetch(`/data/records/${id}/file-url`);
        if (link.ok) ids.push(id);
      }
      return new Set(ids);
    },
    writeNote: async (app: string, id: string, body: string, isNew: boolean) => {
      const res = isNew
        ? await as(app).fetch("/app-data/db/notes", json("POST", { row: { note_id: id, body } }))
        : await as(app).fetch(
            "/app-data/db/notes",
            json("PATCH", { where: { note_id: id }, patch: { body } }),
          );
      if (!res.ok) throw new Error(`note: ${res.status} ${await res.text()}`);
    },
    notes: async (app: string) => {
      const res = await as(app).fetch("/app-data/db/notes?limit=500");
      const { rows } = (await res.json()) as { rows: Array<{ note_id: string; body: string }> };
      return new Map(rows.map((row) => [row.note_id, row.body]));
    },
    addTodo: async (id: string) => {
      const added = await addSharedEntry(LEAGUE, "todos", { id, title: id }, caller());
      if (!added.ok) throw new Error(`todo: ${JSON.stringify(added)}`);
    },
    todos: async () => {
      const page = await listSharedEntries(LEAGUE, "todos", caller(), { limit: 500 });
      if (!page.ok) throw new Error(JSON.stringify(page));
      return new Set(page.value.entries.map((entry) => String(entry["id"])));
    },
    restart: async () => {
      await server.stopKeepData();
      server = await startLocalDataServer({ env, starkeepDir: server.starkeepDir });
    },
    logs: () => server.logs().slice(-6_000),
    close: async () => {
      await server.stop();
      await rm(server.starkeepDir, { recursive: true, force: true });
    },
  };
}
type Computer = Awaited<ReturnType<typeof computerOf>>;

describe("the rights of an account that come and go", () => {
  let shared: FakeSharedEntries;
  let cloud: FakeCloud;
  let computers: Computer[];

  // The rules' own view.
  let commonData = true;
  /** Null stands for all apps. */
  let chosen: readonly string[] | null = null;
  let reachable = true;
  const photos = new Map<string, Computer>();
  /** Each row by its app and its last body. */
  const notes = new Map<string, { app: string; body: string }>();
  const todos = new Map<string, Computer>();
  /** What no right let out yet. A row counts by its body, under its app. */
  const held = {
    photos: new Set<string>(),
    bodies: new Map<string, string>(),
    todos: new Set<string>(),
  };
  /** Photos that a computer lost, until a check brings them back. */
  const lostHere = new Set<string>();
  /** A photo got lost, and the check of a computer could not tell. */
  let unfound = false;
  const appSyncs = (app: string) => (chosen === null ? commonData : chosen.includes(app));

  beforeAll(async () => {
    shared = await createFakeSharedEntries();
    await shared.install(LEAGUE, TODOS);
    cloud = await startFakeCloud({ sharedEntries: shared });
    // The computers renew such a token at each request, so a right counts at once.
    cloud.pool.idTokenSeconds = 60;
    for (const manifest of MANIFESTS) cloud.installApp(manifest);
    computers = [await computerOf(cloud, "desk"), await computerOf(cloud, "laptop")];
  }, 120_000);
  afterAll(async () => {
    for (const one of computers ?? []) await one.close();
    await cloud?.close();
    await shared?.close();
  });

  function setRights(nextCommonData: boolean, nextChosen: readonly string[] | null): void {
    commonData = nextCommonData;
    chosen = nextChosen;
    cloud.pool.setCommonData(FAKE_CLOUD_ACCOUNT.email, commonData);
    cloud.setAccountApps(chosen ?? "all");
    if (commonData) held.photos.clear();
    if (appSyncs(LEAGUE)) held.todos.clear();
    for (const [body, app] of held.bodies) if (appSyncs(app)) held.bodies.delete(body);
  }
  const cloudBodies = () =>
    new Map(
      [NOTES, LEAGUE].flatMap((app) =>
        cloud.appRows(app, "notes").map((row) => [String(row["note_id"]), String(row["body"])]),
      ),
    );
  const cloudTodos = async () =>
    new Set(
      (
        await shared
          .as(LEAGUE, { personId: FAKE_CLOUD_USER_ID, mayDeleteAny: false })
          .list("todos", { limit: "500" })
      ).map((row) => String(row["id"])),
    );

  /** Rules 2 and 3, which hold at every moment. */
  async function checkAlways(): Promise<void> {
    const there = new Set((await cloud.commonRecords()).map((one) => one.id));
    expect(
      [...held.photos].filter((id) => there.has(id)),
      "a photo reached the cloud without common data",
    ).toEqual([]);
    const bodies = new Set(cloudBodies().values());
    expect(
      [...held.bodies.keys()].filter((body) => bodies.has(body)),
      "a row reached the cloud without the app",
    ).toEqual([]);
    const inCloud = await cloudTodos();
    expect(
      [...held.todos].filter((id) => inCloud.has(id)),
      "a shared entry reached the cloud without the app",
    ).toEqual([]);
    for (const computer of computers) {
      const own = await computer.photos();
      const mine = [...photos].filter(([, by]) => by === computer).map(([id]) => id);
      expect(
        mine.filter((id) => !own.has(id) && !lostHere.has(id)),
        `${computer.name} lost a photo`,
      ).toEqual([]);
      const todosHere = await computer.todos();
      const myTodos = [...todos].filter(([, by]) => by === computer).map(([id]) => id);
      expect(
        myTodos.filter((id) => !todosHere.has(id)),
        `${computer.name} lost a shared entry`,
      ).toEqual([]);
    }
  }

  /** Rule 4 for what has the right, once nothing moves any more. */
  async function checkAtRest(): Promise<void> {
    await eventually(
      async () => {
        for (const computer of computers) await computer.syncNow();
        for (const app of [NOTES, LEAGUE].filter(appSyncs)) {
          const wanted = new Map(
            [...notes].filter(([, n]) => n.app === app).map(([id, n]) => [id, n.body]),
          );
          const inCloud = new Map(
            cloud.appRows(app, "notes").map((row) => [String(row["note_id"]), String(row["body"])]),
          );
          expect(inCloud, `the cloud's rows of ${app}`).toEqual(wanted);
          for (const computer of computers) {
            expect(await computer.notes(app), `${app} on ${computer.name}`).toEqual(wanted);
          }
        }
        if (appSyncs(LEAGUE)) {
          const wanted = [...todos.keys()].sort();
          expect([...(await cloudTodos())].sort(), "the cloud's todos").toEqual(wanted);
          for (const computer of computers) {
            expect([...(await computer.todos())].sort(), `todos on ${computer.name}`).toEqual(
              wanted,
            );
          }
        }
        if (commonData) {
          if (unfound) for (const computer of computers) await computer.checkFinds();
          const wanted = [...photos.keys()].sort();
          const records = await cloud.commonRecords();
          expect(records.map((one) => one.id).sort(), "the cloud's photos").toEqual(wanted);
          for (const one of records) {
            expect(await cloud.hasBlob(one.objectStorageKey!), `the file of ${one.id}`).toBe(true);
          }
          for (const computer of computers) {
            expect([...(await computer.photos())].sort(), `photos on ${computer.name}`).toEqual(
              wanted,
            );
          }
        }
      },
      { timeoutMs: 45_000, intervalMs: 300 },
    );
    if (!commonData) return;
    unfound = false;
    lostHere.clear();
  }

  it.each(SEEDS)(
    "keep every change, send only what may go, and end alike (seed %i)",
    async (seed) => {
      const { below, oneOf } = numbers(seed);
      const history: string[] = [];
      const running: Promise<unknown>[] = [];
      let made = 0;
      /** The cloud loses a photo, which only a check of a computer finds. */
      const losesPhoto = async (): Promise<string | null> => {
        if (!commonData || !reachable) return null;
        for (const computer of computers) await computer.syncNow();
        // One that both computers hold. A computer that still lacks it would need
        // a check of its own, because the repair sends the row at its old time.
        let known = (await cloud.commonRecords()).map((one) => one.id);
        for (const computer of computers) {
          const here = await computer.photos();
          known = known.filter((id) => here.has(id));
        }
        if (known.length === 0) return null;
        const id = oneOf(known);
        cloud.db.exec(`DELETE FROM "${LOCAL_TABLES.records}" WHERE id = '${id}'`);
        return id;
      };
      const label = () => `s${seed}-${(made += 1)}`;

      const steps: Array<[weight: number, step: () => Promise<string>]> = [
        [
          6,
          async () => {
            const by = oneOf(computers);
            const id = await by.addPhoto(label());
            photos.set(id, by);
            if (!commonData) held.photos.add(id);
            return `${by.name} adds photo ${id}`;
          },
        ],
        [
          6,
          async () => {
            const by = oneOf(computers);
            const app = oneOf([NOTES, LEAGUE]);
            const body = label();
            const here = [...(await by.notes(app)).keys()];
            const known = here.length > 0 && below(2) === 0 ? oneOf(here) : null;
            const id = known ?? `n-${body}`;
            // Before the write, because the sync can take the row away at once.
            if (!appSyncs(app)) held.bodies.set(body, app);
            await by.writeNote(app, id, body, known === null);
            notes.set(id, { app, body });
            return `${by.name} writes ${id} of ${app} as ${body}`;
          },
        ],
        [
          4,
          async () => {
            const by = oneOf(computers);
            const id = `t-${label()}`;
            if (!appSyncs(LEAGUE)) held.todos.add(id);
            await by.addTodo(id);
            todos.set(id, by);
            return `${by.name} adds todo ${id}`;
          },
        ],
        [
          6,
          async () => {
            const next = below(3) > 0 ? !commonData : commonData;
            // The app with shared entries stays chosen: a chosen list without it
            // takes its copy away, with what waits in it (ACCESS-994).
            const list = oneOf([null, [NOTES, LEAGUE], [LEAGUE]]);
            setRights(next, list);
            return `common data ${next ? "on" : "off"}, apps ${list?.join("+") ?? "all"}`;
          },
        ],
        [
          5,
          async () => {
            const by = oneOf(computers);
            running.push(by.syncNow());
            return `${by.name} syncs beside the rest`;
          },
        ],
        [
          3,
          async () => {
            const by = oneOf(computers);
            await by.syncNow();
            return `${by.name} syncs`;
          },
        ],
        [
          2,
          async () => {
            reachable = !reachable;
            await cloud.setReachable(reachable);
            return reachable ? "online" : "offline";
          },
        ],
        [
          2,
          async () => {
            const times = 1 + below(3);
            const kind = oneOf(["exchanges", "blobPuts", "blobGets"] as const);
            cloud.failures[kind] += times;
            return `the cloud fails ${times} ${kind}`;
          },
        ],
        [
          3,
          async () => {
            const id = await losesPhoto();
            if (id === null) return "nothing to lose";
            const by = oneOf(computers);
            const found = await by.checkFinds();
            unfound ||= !found;
            return `the cloud loses photo ${id}, and ${by.name} ${found ? "finds" : "misses"} it`;
          },
        ],
        [
          4,
          async () => {
            // The next engine of the library meets the last round of the old one,
            // and what its check finds must outlive that round.
            const by = oneOf(computers);
            if (!commonData) setRights(true, chosen);
            await by.syncNow();
            const known = reachable ? [...(await by.photos())] : [];
            if (known.length === 0) return "nothing to lose";
            const id = oneOf(known);
            // An upload is on its way as well, and the next uploader offers the
            // same file beside it.
            cloud.latency.presignDelayMs = 150;
            photos.set(await by.addPhoto(label()), by);
            await new Promise((resolve) => setTimeout(resolve, below(120)));
            cloud.latency.exchangeDelayMs = 250;
            running.push(by.syncNow());
            await new Promise((resolve) => setTimeout(resolve, 20 + below(60)));
            // Only the round that is on its way stays slow.
            Object.assign(cloud.latency, { exchangeDelayMs: 0, presignDelayMs: 0 });
            for (const holds of [false, true]) {
              setRights(holds, chosen);
              await by.renewToken();
            }
            by.losePhoto(id);
            lostHere.add(id);
            const found = await by.checkFinds();
            unfound ||= !found;
            // Only what the check stored brings the photo back, once every round
            // of now has failed or ended.
            cloud.failures.exchangesOn.add("starkeep-drive");
            await Promise.all(running.splice(0));
            cloud.failures.exchangesOn.clear();
            return `common data goes and comes during a slow sync, ${by.name} loses photo ${id}, and ${found ? "finds" : "misses"} it`;
          },
        ],
        [
          1,
          async () => {
            const by = oneOf(computers);
            await Promise.all(running.splice(0)).catch(() => {});
            await by.restart();
            return `${by.name} restarts`;
          },
        ],
        [
          3,
          async () => {
            const ms = 10 + below(400);
            await new Promise((resolve) => setTimeout(resolve, ms));
            return `${ms} ms pass`;
          },
        ],
      ];
      const lots = steps.flatMap(([weight, step]) => Array<typeof step>(weight).fill(step));

      try {
        for (let i = 0; i < STEPS; i += 1) {
          history.push(await oneOf(lots)());
          if (i % 5 === 4) await checkAlways();
        }
        await Promise.all(running.splice(0));
        Object.assign(cloud.failures, { exchanges: 0, blobPuts: 0, blobGets: 0 });
        if (!reachable) await cloud.setReachable((reachable = true));
        await checkAtRest();
        await checkAlways();
        history.push("every right is back");
        setRights(true, null);
        await checkAtRest();
      } catch (err) {
        await Promise.allSettled(running.splice(0));
        throw new Error(
          `seed ${seed}: ${(err as Error).message}\n--- history ---\n${history.join("\n")}\n` +
            computers.map((one) => `--- ${one.name} ---\n${one.logs()}`).join("\n"),
          { cause: err },
        );
      }
    },
    150_000,
  );
});
