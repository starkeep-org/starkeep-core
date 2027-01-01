/**
 * `pnpm dev:offline`: League on two computers, Sam's and Kim's, on this one
 * machine. Each person gets a local data server, a data folder and an address of
 * the cloud. The stand-in for the cloud judges every change with the cloud's own
 * code. Ctrl-C stops everything and deletes the folders.
 *
 * A bar above the page takes the person offline and connects again. Kim's bar
 * also changes Sam's result past every check, and takes League from Kim.
 */
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { signedFetch, type AppCredentials } from "@starkeep/app-client";
import { serveLocal } from "@starkeep/app-client/local";
import { appManifestSchema } from "@starkeep/admin-manifest";
import { serializeHLC } from "@starkeep/protocol-primitives";
import { startFakeCloud, startLocalDataServer } from "@starkeep/testkit";
import { createFakeSharedEntries, type FakeSharedEntries } from "@starkeep/testkit/shared-entries";
import { Hono } from "hono";
import manifest from "../starkeep.manifest.json" with { type: "json" };
import { APP_ID, createApp, personHere } from "./app.js";
import { KIM, SAM } from "./stand-in.js";
import { STATIC_FILES } from "./static-files.js";

const COMPUTERS = [
  { name: "Sam", id: SAM, ports: { league: 4111, server: 4121, cloud: 4131 } },
  { name: "Kim", id: KIM, ports: { league: 4112, server: 4122, cloud: 4132 } },
] as const;
type Computer = (typeof COMPUTERS)[number];

/** The port of the installed Starkeep. */
const INSTALLED_PORT = 9820;
/** Stands in for the notices of the cloud, which start a sync at once. */
const SYNC_EVERY_MS = 10_000;

/** What `stop` undoes, the last one first. */
const undo: (() => unknown)[] = [];

/** Throws before anything starts when the try could meet the installed Starkeep. */
async function refuseInstalled(): Promise<void> {
  const installed = join(homedir(), ".starkeep");
  if (`${realpathSync(tmpdir())}${sep}`.startsWith(`${installed}${sep}`)) {
    throw new Error(`The folder for temporary files lies below ${installed}. Set TMPDIR.`);
  }
  for (const port of COMPUTERS.flatMap(({ ports }) => Object.values<number>(ports))) {
    if (port === INSTALLED_PORT) throw new Error(`Port ${port} belongs to the installed Starkeep.`);
    await new Promise<void>((resolve, reject) => {
      const probe = createServer().once("error", reject);
      probe.listen(port, "127.0.0.1", () => probe.close(() => resolve()));
    });
  }
}

async function start(): Promise<void> {
  // A setting of the shell must not lead a server to another data folder or cloud.
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("STARKEEP_")) delete process.env[name];
  }
  await refuseInstalled();
  const shared = await createFakeSharedEntries();
  undo.push(() => shared.close());
  shared.names.people = COMPUTERS.map(({ id, name }) => ({ id, name, mayUseApp: true }));
  const { tables } = appManifestSchema.parse(manifest).infraRequirements.appSharedData!;
  await shared.install(APP_ID, tables);
  const as = (personId: string) => shared.as(APP_ID, { personId, mayDeleteAny: false });
  await as(SAM).add("results", { id: "r1", points: 42 });
  await as(KIM).add("results", { id: "r2", points: 50 });
  await as(SAM).add("todos", { id: "t1", title: "Buy stamps", done: false });
  await as(KIM).add("todos", { id: "t2", title: "Call the plumber", done: false });
  for (const computer of COMPUTERS) await startComputer(computer, shared);
  console.log("\nLeague runs on two computers. Press Ctrl-C to stop it and to delete its data.");
  for (const { name, ports } of COMPUTERS) {
    console.log(`  ${name}: http://127.0.0.1:${ports.league}`);
  }
}

async function startComputer({ name, id, ports }: Computer, shared: FakeSharedEntries) {
  const dir = await mkdtemp(join(tmpdir(), `starkeep-league-${name.toLowerCase()}-`));
  undo.push(() => rm(dir, { recursive: true, force: true }));
  const cloud = await startFakeCloud({ person: { id }, port: ports.cloud, sharedEntries: shared });
  undo.push(() => cloud.close());
  cloud.installApp(manifest);
  const url = `http://127.0.0.1:${ports.server}`;
  const server = await startLocalDataServer({
    port: ports.server,
    starkeepDir: dir,
    config: { apiGatewayUrl: cloud.url, pullIntervalMs: SYNC_EVERY_MS },
    env: { STARKEEP_ENV_DIR: dir, STARKEEP_LOCAL_DATA_SERVER_URL: url },
  });
  undo.push(() => server.stop());
  const installed = await fetch(`${url}/admin/apps/install`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ manifest }),
  });
  if (!installed.ok) throw new Error(`League did not install: ${await installed.text()}`);
  const { hmacSecret } = (await installed.json()) as { hmacSecret: string };
  const creds: AppCredentials = { appId: APP_ID, hmacSecret, dataServerUrl: url };

  const now = { offline: false, mayUse: true, said: "" };
  const sync = () => signedFetch(creds, "/sync/now", { method: "POST" });
  const actions: Record<string, () => unknown> = {
    offline: async () => {
      await cloud.setReachable(false);
      now.offline = true;
    },
    connect: async () => {
      await cloud.setReachable(true);
      now.offline = false;
      await sync();
    },
    change: () => {
      const changed = changePastTheCheck(join(dir, "data.db"));
      now.said = changed ? "The database file changed." : "No result of Sam is here.";
    },
    take: () => {
      cloud.setAccountApps([]);
      now.mayUse = false;
    },
    give: async () => {
      cloud.setAccountApps("all");
      now.mayUse = true;
      await sync();
    },
  };

  const league = createApp(() => personHere(creds));
  const app = new Hono();
  app.post("/try/:action", async (c) => {
    now.said = "";
    await actions[c.req.param("action")]?.();
    return c.redirect("/", 303);
  });
  app.get("/", async (c) => {
    const button = (action: string, label: string) =>
      `<form method="post" action="/try/${action}" style="display:inline"><button>${label}</button></form>`;
    const bar = [
      `<b>${name}'s computer is ${now.offline ? "offline" : "connected"}.</b>`,
      now.offline ? button("connect", "Connect") : button("offline", "Go offline"),
      ...(id === KIM
        ? [
            button("change", "Change Sam's result past the check"),
            now.mayUse
              ? button("take", "Take League from Kim")
              : button("give", "Give League back to Kim"),
          ]
        : []),
      now.said,
    ];
    const page = await (await league.fetch(c.req.raw)).text();
    return c.html(page.replace("<h1>", `<div id="try">${bar.join(" ")}</div><h1>`));
  });
  app.all("*", (c) => league.fetch(c.req.raw));
  const page = serveLocal({ app, port: ports.league, static: STATIC_FILES, onListen: () => {} });
  undo.push(
    () =>
      new Promise((resolve) => {
        page.close(resolve);
        if ("closeAllConnections" in page) page.closeAllConnections();
      }),
  );
}

/** Raise Sam's newest result in Kim's database file, as a changed program could. */
function changePastTheCheck(file: string): boolean {
  const at = serializeHLC({ wallTime: Date.now(), counter: 0, nodeId: "a-changed-program" });
  const db = new DatabaseSync(file, { timeout: 5_000 });
  try {
    const { changes } = db
      .prepare(
        `UPDATE "league_syncable__starkeep_set_results"
         SET points = points + 1000, _starkeep_waiting = ?
         WHERE id = (SELECT id FROM "league_syncable__starkeep_set_results"
                     WHERE created_by = ? AND deleted_at IS NULL
                     ORDER BY updated_at DESC LIMIT 1)`,
      )
      .run(JSON.stringify({ added: false, fields: { points: at } }), SAM);
    return changes > 0;
  } finally {
    db.close();
  }
}

let stopped: Promise<void> | undefined;
/** Stop what runs and delete the data folders, once. A step that fails stops no other one. */
function stop(code: number): Promise<void> {
  stopped ??= (async () => {
    for (const one of undo.reverse()) {
      try {
        await one();
      } catch (error) {
        console.error(error);
      }
    }
    console.log("League stopped, and its data is gone.");
    process.exit(code);
  })();
  return stopped;
}

const started = start();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  // A start under way ends first, so `undo` names everything that runs.
  process.on(signal, () => void started.catch(() => {}).then(() => stop(0)));
}
started.catch((error: unknown) => {
  console.error(error);
  return stop(1);
});
