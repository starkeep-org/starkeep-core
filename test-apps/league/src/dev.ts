/**
 * `pnpm dev`: League for three people, on stand-ins for the cloud. Each person has an
 * address of their own, so one browser keeps three copies. With `PORT=0`, the
 * computer chooses each port.
 */
import { fileURLToPath } from "node:url";
import { USER_TOKEN_HEADER, signedFetch } from "@starkeep/app-client";
import { serveLocal } from "@starkeep/app-client/local";
import { getFreePort, startFakeCloud } from "@starkeep/testkit";
import { createFakeSharedEntries } from "@starkeep/testkit/shared-entries";
import { Hono } from "hono";
import { buildPage } from "../build-page.mjs";
import manifest from "../starkeep.manifest.json" with { type: "json" };
import { APP_ID } from "./app.js";
import { ALEX, KIM, SAM, startStandIn, tables } from "./stand-in.js";

const assetsDir = fileURLToPath(new URL("../dist/dev", import.meta.url));
await buildPage(assetsDir, "/");

const entries = await createFakeSharedEntries();
await entries.install(APP_ID, tables);
const { cloud, leagueOf } = startStandIn(entries);
entries.names.people = [...cloud.people];
await cloud.serveFiles();
const network = globalThis.fetch;
globalThis.fetch = cloud.fetch as typeof fetch;

const anyPort = process.env.PORT === "0";

for (const [name, id, port] of [
  ["Sam", SAM, 4101],
  ["Kim", KIM, 4102],
  ["Alex, an admin", ALEX, 4103],
] as const) {
  const person = { id, admin: id === ALEX };
  const sync = await startFakeCloud({ person, sharedEntries: entries });
  sync.installApp({ ...manifest, infraRequirements: { appSpecificSyncable: { tables: [] } } });

  // The parts of a cloud that League's own server does not have.
  const app = new Hono();
  let signedIn = true;
  app.get("/api/session", (c) => c.json(signedIn ? { signedIn, userId: id } : { signedIn }));
  app.post("/api/session/sign-out", (c) => {
    signedIn = false;
    return c.json({ signedIn, signOutUrl: "/auth/sign-out" });
  });
  app.get("/auth/sign-out", (c) => c.redirect("/sign-in"));
  app.get("/auth/start", (c) => {
    signedIn = true;
    return c.redirect("/");
  });
  app.post("/api/session/browser-key", (c) => c.json({ keyId: id }));
  app.all(`/apps/${APP_ID}/*`, async (c) => {
    const { pathname, search } = new URL(c.req.url);
    const body = c.req.method === "GET" ? undefined : await c.req.arrayBuffer();
    return network(`${sync.url}${pathname}${search}`, {
      method: c.req.method,
      headers: c.req.raw.headers,
      body,
    });
  });
  app.all("/api/local-data/*", async (c) => {
    const { pathname, search } = new URL(c.req.url);
    const body = c.req.method === "GET" ? undefined : await c.req.text();
    return signedFetch(cloud.creds, `${pathname.slice("/api/local-data".length)}${search}`, {
      method: c.req.method,
      body,
      headers: { [USER_TOKEN_HEADER]: cloud.tokenOf(id) },
    });
  });
  app.route("/", leagueOf(id));

  serveLocal({
    app,
    port: anyPort ? await getFreePort() : port,
    static: {
      assetsDir,
      staticPaths: ["/_immutable/*", "/shell-worker.js"],
      immutablePaths: ["/_immutable/*"],
      shellPaths: ["/"],
    },
    onListen: ({ url }) => console.log(`${name}: ${url}`),
  });
}
