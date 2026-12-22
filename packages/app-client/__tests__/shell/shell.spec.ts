/**
 * The shell service worker in real browsers (STA-95): the fixture app's pages
 * load with no network, a new build reaches the member, a window without
 * storage gets no worker, and a signed-out member reaches the sign-in page.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chromium,
  expect,
  firefox,
  test as base,
  webkit,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import startStandInCloud from "../browser/global-setup.js";
import { buildFixture, type FixtureBuilds } from "./build-fixture.js";
import { startFixtureServer, type FixtureServer } from "./server.js";

interface Env {
  builds: FixtureBuilds;
  server: FixtureServer;
  cloudPort: number;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

const test = base.extend<{ context: BrowserContext; page: Page }, { env: Env }>({
  env: [
    async ({}, use) => {
      const out = mkdtempSync(join(tmpdir(), "shell-fixture-"));
      const builds = await buildFixture(join(out, "builds"));
      const cloudPort = await freePort();
      process.env["STARKEEP_BROWSER_CLOUD_PORT"] = String(cloudPort);
      const stopCloud = await startStandInCloud();
      const server = await startFixtureServer({ assetsDir: builds.a.dir, cloudPort });
      await use({ builds, server, cloudPort });
      await server.close();
      await stopCloud();
      rmSync(out, { recursive: true, force: true });
    },
    { scope: "worker" },
  ],
  // A fresh profile per test, persistent because Playwright's ephemeral WebKit
  // context refuses the origin-private file system.
  context: async ({ browserName, env }, use) => {
    env.server.setAssets(env.builds.a.dir);
    env.server.setDown(false);
    env.server.setAddress(null);
    env.server.setDelay(null);
    env.server.authStarts.length = 0;
    await standIn(env, "refuse-exchanges", { refuse: false });
    await standIn(env, "fail-exchanges", { count: 0 });
    await standIn(env, "signed-in", { signedIn: true });
    const profile = mkdtempSync(join(tmpdir(), `shell-${browserName}-`));
    const engine = { chromium, firefox, webkit }[browserName];
    const context = await engine.launchPersistentContext(profile, { headless: true });
    await use(context);
    await context.close();
    rmSync(profile, { recursive: true, force: true });
  },
  page: async ({ context }, use, testInfo) => {
    const p = context.pages()[0] ?? (await context.newPage());
    // What the browser did, attached to a failed test's report.
    const events: string[] = [];
    const log = (line: string) => events.push(`${Date.now() - started}ms ${line}`);
    const started = Date.now();
    p.on("console", (m) => log(`console ${m.type()}: ${m.text()}`));
    p.on("pageerror", (e) => log(`page error: ${e.message}`));
    context.on("response", (r) => log(`${r.status()} ${r.request().method()} ${r.url()}`));
    context.on("requestfailed", (r) => log(`failed ${r.url()}: ${r.failure()?.errorText}`));
    await use(p);
    if (testInfo.status !== testInfo.expectedStatus) {
      if (process.env["SHELL_DEBUG"]) console.log(events.join("\n"));
      await testInfo.attach("browser events", {
        body: events.join("\n"),
        contentType: "text/plain",
      });
    }
  },
});

async function standIn(env: Env, route: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`http://127.0.0.1:${env.cloudPort}/__stand-in-cloud/${route}`, {
    method: body === undefined ? "GET" : "POST",
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return res.json();
}

/**
 * Cut or restore the network. The fixture server drops every connection, as a
 * stopped server does, in every engine. Firefox skips Playwright's
 * `setOffline`, which turns on its offline mode: that mode loads a page from
 * the HTTP cache and leaves a service worker's own fetches online (the step 13
 * probe, contingency C7), unlike a dropped network.
 */
async function network(context: BrowserContext, env: Env, on: boolean): Promise<void> {
  env.server.setDown(!on);
  if (engine !== "firefox") await context.setOffline(!on);
}

async function opened(page: Page): Promise<void> {
  await page.waitForSelector("body[data-ready=true]");
}

/** Wait until the page's copy is open; the client answers from the data proxy until then. */
async function copyOpen(page: Page): Promise<void> {
  await expect(page.locator("#status")).toHaveText("offline-ready", { timeout: 20_000 });
}

/** Wait until the shell worker controls the page, so the next load can come from its cache. */
async function controlled(page: Page): Promise<void> {
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
}

/** Wait for the open copy, then for a round that leaves no change waiting. */
async function synced(page: Page): Promise<void> {
  await copyOpen(page);
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const f = (
            globalThis as unknown as { fixture: { sync(): Promise<unknown>; pending(): number } }
          ).fixture;
          await f.sync();
          return f.pending();
        }),
      { timeout: 20_000 },
    )
    .toBe(0);
}

const insert = (page: Page, id: string) =>
  page.evaluate(
    (rowId) =>
      (
        globalThis as unknown as { fixture: { insert(id: string): Promise<number> } }
      ).fixture.insert(rowId),
    id,
  );

let rowId = "";
let engine = "";
test.beforeEach(({ browserName }, testInfo) => {
  engine = browserName;
  rowId = `${browserName}-${testInfo.title.slice(-9, -1)}-${Date.now()}`;
});

test("loads the app's pages with no network after one online visit, with the copy's rows (SYNC-064)", async ({
  page,
  context,
  env,
}) => {
  await page.goto(env.server.url);
  await opened(page);
  await copyOpen(page);
  expect(await insert(page, rowId)).toBe(200);
  await synced(page);
  await controlled(page);

  await network(context, env, false);
  await page.reload();
  await opened(page);
  await expect(page.locator("#rows")).toContainText(rowId);
  await expect(page.locator("#build")).toHaveText("A");
});

test("loads the cached build with no network, and a new build on the second visit after a deploy (APP-DEV-137)", async ({
  page,
  context,
  env,
}) => {
  await page.goto(env.server.url);
  await opened(page);
  await controlled(page);
  await network(context, env, false);
  await page.reload();
  await opened(page);
  await expect(page.locator("#build")).toHaveText("A");
  await network(context, env, true);

  env.server.setAssets(env.builds.b.dir);
  await page.goto(env.server.url);
  await opened(page);
  await expect(page.locator("#build")).toHaveText("A");
  // The first visit after the deploy gets build A from the cache, and the
  // browser's update check after it installs and activates build B.
  await expect
    .poll(
      () =>
        page.evaluate(async (cache) => {
          const registration = await navigator.serviceWorker.getRegistration();
          return (
            (await caches.keys()).includes(cache) &&
            registration?.installing === null &&
            registration?.waiting === null
          );
        }, `starkeep-shell:dice:${env.builds.b.buildId}`),
      { timeout: 30_000 },
    )
    .toBe(true);
  await page.goto(env.server.url);
  await opened(page);
  await expect(page.locator("#build")).toHaveText("B");
});

test("registers no worker in a window that refuses storage, so the app does not load with no network (SYNC-072)", async ({
  page,
  context,
  env,
}) => {
  await context.addInitScript(() => {
    navigator.storage.getDirectory = () =>
      Promise.reject(new DOMException("The browser refused storage.", "SecurityError"));
  });
  await page.goto(env.server.url);
  await opened(page);
  expect(
    await page.evaluate(
      () =>
        (globalThis as unknown as { fixture: { registered: Promise<boolean> } }).fixture.registered,
    ),
  ).toBe(false);
  expect(
    await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length),
  ).toBe(0);

  await network(context, env, false);
  const loaded = await page
    .reload({ timeout: 10_000 })
    .then(() => page.locator("body[data-ready=true]").count())
    .catch(() => 0);
  expect(loaded).toBe(0);
});

test("takes a signed-out member with a cached page to the sign-in page, and ships the waiting change after sign-in (ACCESS-240)", async ({
  page,
  context,
  env,
}) => {
  await page.goto(env.server.url);
  await opened(page);
  await copyOpen(page);
  await synced(page);
  await controlled(page);

  await standIn(env, "signed-in", { signedIn: false });
  await network(context, env, false);
  expect(await insert(page, rowId)).toBe(200);
  await expect(page.locator("#pending")).toHaveText("1");
  await network(context, env, true);

  // The page leaves for the sign-in page before its load event.
  await page.reload({ waitUntil: "commit" });
  await page.waitForURL(`${env.server.url}sign-in`, { timeout: 5_000 });
  await expect(page.locator("h1")).toHaveText("Sign in");

  await page.click("#sign-in");
  await page.waitForURL(env.server.url);
  await opened(page);
  await synced(page);
  const cloud = (await standIn(env, "rows?table=scores")) as { ids: string[] };
  expect(cloud.ids).toContain(rowId);
});

// F4: the app moves from origin A (127.0.0.1) to origin B (localhost).
const DAY = 24 * 60 * 60;
const origin = (url: string) => new URL(url).origin;
const moveTo = (env: Env) =>
  env.server.setAddress({
    address: origin(env.server.urlB),
    drainUntil: Math.floor(Date.now() / 1000) + 29 * DAY,
  });

/** Delete the cached shell, so the worker fetches the next page from the network. */
const dropCachedShell = (page: Page, env: Env) =>
  page.evaluate(async (root) => {
    for (const name of await caches.keys()) {
      if (name.startsWith("starkeep-shell:dice:")) await (await caches.open(name)).delete(root);
    }
  }, env.server.url);

/** The worker registrations and the app's caches that origin A still holds. */
async function heldOnA(
  context: BrowserContext,
  env: Env,
): Promise<{ workers: number; caches: string[] }> {
  const probe = await context.newPage();
  // A path the fixture proxies to the stand-in cloud, outside the worker's scope.
  await probe.goto(`${origin(env.server.url)}/__stand-in-cloud/proxied`);
  const held = await probe.evaluate(async () => ({
    workers: (await navigator.serviceWorker.getRegistrations()).length,
    caches: (await caches.keys()).filter((name) => name.includes(":dice")),
  }));
  await probe.close();
  return held;
}

test("lands a browser with no waiting changes on the new address, and keeps nothing on the old one (APP-LIFE-316)", async ({
  page,
  context,
  env,
}) => {
  await page.goto(env.server.url);
  await opened(page);
  await synced(page);
  await controlled(page);

  moveTo(env);
  // The worker learns of the move during this visit and reloads the page.
  await page.goto(`${env.server.url}notes/7?tab=2`, { waitUntil: "commit" });
  await page.waitForURL(`${env.server.urlB}notes/7?tab=2`, { timeout: 5_000 });
  await opened(page);
  expect(await heldOnA(context, env)).toEqual({ workers: 0, caches: [] });
});

test("lands on the page the member opened, not the page the member left, when the worker learns of the move during that navigation (APP-LIFE-316, STA-294)", async ({
  page,
  context,
  env,
}) => {
  await page.goto(env.server.url);
  await opened(page);
  await synced(page);
  await controlled(page);

  // A slow network: the edge answers the address route before the page the
  // member opens arrives, so the page the member leaves still shows when the
  // worker learns of the move. Without the cached shell, the worker fetches
  // the opened page from the network.
  await dropCachedShell(page, env);
  env.server.setDelay(new URL(`${env.server.url}notes/`).pathname, 1_500);
  moveTo(env);
  await page.goto(`${env.server.url}notes/7?tab=2`, { waitUntil: "commit" });
  await page.waitForURL(`${env.server.urlB}notes/7?tab=2`, { timeout: 10_000 });
  await opened(page);
  expect(await heldOnA(context, env)).toEqual({ workers: 0, caches: [] });
});

test("moves the changes waiting on the old address to the cloud, then lands on the same page at the new one (APP-LIFE-293)", async ({
  page,
  context,
  env,
}) => {
  await page.goto(env.server.url);
  await opened(page);
  await synced(page);
  await controlled(page);
  await network(context, env, false);
  expect(await insert(page, rowId)).toBe(200);
  await expect(page.locator("#pending")).toHaveText("1");

  moveTo(env);
  await network(context, env, true);
  await page.goto(`${env.server.url}notes/7?tab=2`, { waitUntil: "commit" });
  await page.waitForURL(`${env.server.urlB}notes/7?tab=2`, { timeout: 40_000 });
  const cloud = (await standIn(env, "rows?table=scores")) as { ids: string[] };
  expect(cloud.ids).toContain(rowId);
  // B's copy pulls the row from the cloud; the fixture lists rows at load.
  await opened(page);
  await synced(page);
  await page.reload();
  await opened(page);
  await copyOpen(page);
  await expect(page.locator("#rows")).toContainText(rowId);
  expect(await heldOnA(context, env)).toEqual({ workers: 0, caches: [] });
});

test("keeps the old address's pages and copy working with no network after the move (APP-LIFE-313)", async ({
  page,
  context,
  env,
}) => {
  await page.goto(env.server.url);
  await opened(page);
  await copyOpen(page);
  expect(await insert(page, rowId)).toBe(200);
  await synced(page);
  await controlled(page);
  // The worker's record of the move, as its check after a navigation writes it.
  await page.evaluate(
    async ({ scope, to }) => {
      const cache = await caches.open("starkeep-retired:dice");
      await cache.put(`${scope}_starkeep/retired`, new Response(JSON.stringify(to)));
    },
    { scope: env.server.url, to: { address: origin(env.server.urlB), drainUntil: null } },
  );

  await network(context, env, false);
  await page.reload();
  await opened(page);
  await expect(page.locator("#rows")).toContainText(rowId);
  expect(page.url()).toBe(env.server.url);
});

test("keeps the waiting changes on the old address when the cloud refuses them, and moves them on Try again (APP-LIFE-314)", async ({
  page,
  context,
  env,
}) => {
  await page.goto(env.server.url);
  await opened(page);
  await synced(page);
  await controlled(page);
  await network(context, env, false);
  expect(await insert(page, rowId)).toBe(200);

  await standIn(env, "refuse-exchanges", { refuse: true });
  moveTo(env);
  await network(context, env, true);
  await page.goto(env.server.url, { waitUntil: "commit" });
  await expect(page.locator("#problem")).toHaveText("Your changes could not move yet.", {
    timeout: 40_000,
  });
  await expect(page.locator("h1")).toHaveText("Moving Dice to its new address");
  expect(page.url()).toBe(env.server.url);

  await standIn(env, "refuse-exchanges", { refuse: false });
  await page.getByRole("button", { name: "Try again" }).click();
  await page.waitForURL(env.server.urlB, { timeout: 40_000 });
  const cloud = (await standIn(env, "rows?table=scores")) as { ids: string[] };
  expect(cloud.ids).toContain(rowId);
});

test("moves the waiting changes while the cloud still takes them, though the browser's clock puts the move over 30 days ago (APP-LIFE-293)", async ({
  page,
  context,
  env,
}) => {
  await page.goto(env.server.url);
  await opened(page);
  await synced(page);
  await controlled(page);
  await network(context, env, false);
  expect(await insert(page, rowId)).toBe(200);

  // The address route's window ended a day ago by this browser's clock, while
  // the stand-in cloud, like an edge whose clock is right, still takes the
  // changes. The edge decides the window; the browser's clock must not.
  env.server.setAddress({
    address: origin(env.server.urlB),
    drainUntil: Math.floor(Date.now() / 1000) - DAY,
  });
  await network(context, env, true);
  await page.goto(env.server.url, { waitUntil: "commit" });
  await page.waitForURL(env.server.urlB, { timeout: 40_000 });
  const cloud = (await standIn(env, "rows?table=scores")) as { ids: string[] };
  expect(cloud.ids).toContain(rowId);
  expect(await heldOnA(context, env)).toEqual({ workers: 0, caches: [] });
});

test("moves the waiting changes after a round that fails once, though the browser's clock puts the move over 30 days ago (APP-LIFE-293)", async ({
  page,
  context,
  env,
}) => {
  await page.goto(env.server.url);
  await opened(page);
  await synced(page);
  await controlled(page);
  await network(context, env, false);
  expect(await insert(page, rowId)).toBe(200);

  // The edge's window is still open, and the cloud fails the drain's first
  // exchange for a moment. A browser whose clock runs ahead must not read
  // that failure as the window's end.
  const to = { address: origin(env.server.urlB), drainUntil: Math.floor(Date.now() / 1000) - DAY };
  // The worker's record of the move, so the next navigation answers with the
  // moving page at once.
  await page.evaluate(
    async ({ scope, to }) => {
      const cache = await caches.open("starkeep-retired:dice");
      await cache.put(`${scope}_starkeep/retired`, new Response(JSON.stringify(to)));
    },
    { scope: env.server.url, to },
  );
  // Close the app's page, so no page of the app syncs when the network returns.
  await page.goto("about:blank");
  await standIn(env, "fail-exchanges", { count: 1 });
  env.server.setAddress(to);
  await network(context, env, true);
  await page.goto(env.server.url, { waitUntil: "commit" });
  await page.waitForURL(env.server.urlB, { timeout: 40_000 });
  const cloud = (await standIn(env, "rows?table=scores")) as { ids: string[] };
  expect(cloud.ids).toContain(rowId);
  expect(await heldOnA(context, env)).toEqual({ workers: 0, caches: [] });
});

test("deletes the changes still waiting on the old address more than 30 days after the move, and lands on the new one (APP-LIFE-317)", async ({
  page,
  context,
  env,
}) => {
  await page.goto(env.server.url);
  await opened(page);
  await synced(page);
  await controlled(page);
  await network(context, env, false);
  expect(await insert(page, rowId)).toBe(200);

  // Past the window, the edge passes no drain, so the cloud takes nothing.
  await standIn(env, "refuse-exchanges", { refuse: true });
  env.server.setAddress({
    address: origin(env.server.urlB),
    drainUntil: Math.floor(Date.now() / 1000) - DAY,
  });
  await network(context, env, true);
  await page.goto(`${env.server.url}notes/7`, { waitUntil: "commit" });
  await page.waitForURL(`${env.server.urlB}notes/7`, { timeout: 40_000 });
  const cloud = (await standIn(env, "rows?table=scores")) as { ids: string[] };
  expect(cloud.ids).not.toContain(rowId);
  expect(await heldOnA(context, env)).toEqual({ workers: 0, caches: [] });
});

test("asks a member whose session on the old address ended to sign in there, then moves the changes (APP-LIFE-315)", async ({
  page,
  context,
  env,
}) => {
  await page.goto(env.server.url);
  await opened(page);
  await synced(page);
  await controlled(page);
  await network(context, env, false);
  expect(await insert(page, rowId)).toBe(200);

  await standIn(env, "signed-in", { signedIn: false });
  moveTo(env);
  await network(context, env, true);
  await page.goto(`${env.server.url}notes/7`, { waitUntil: "commit" });
  await expect(page.locator("#problem")).toHaveText("Sign in to move your changes.", {
    timeout: 40_000,
  });
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator("h1")).toHaveText("Sign in");
  const start = env.server.authStarts.at(-1)!;
  expect([start.get("app"), start.get("drain")]).toEqual(["dice", "1"]);
  expect(start.get("return")).toBe("/apps/dice/notes/7");

  await page.click("#sign-in");
  await page.waitForURL(`${env.server.urlB}notes/7`, { timeout: 40_000 });
  const cloud = (await standIn(env, "rows?table=scores")) as { ids: string[] };
  expect(cloud.ids).toContain(rowId);
  expect(await heldOnA(context, env)).toEqual({ workers: 0, caches: [] });
});

/** Sign in from the moving page; answers the path the sign-in returns to. */
async function signInToMove(page: Page, env: Env): Promise<string | null> {
  await expect(page.locator("#problem")).toHaveText("Sign in to move your changes.", {
    timeout: 40_000,
  });
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator("h1")).toHaveText("Sign in");
  const back = env.server.authStarts.at(-1)!.get("return");
  await page.click("#sign-in");
  return back;
}

test("returns a signed-out member to the page they opened, though that page went to the sign-in page before the worker learned of the move (APP-LIFE-315)", async ({
  page,
  context,
  env,
}) => {
  await page.goto(env.server.url);
  await opened(page);
  await synced(page);
  await controlled(page);
  await network(context, env, false);
  expect(await insert(page, rowId)).toBe(200);

  await standIn(env, "signed-in", { signedIn: false });
  // The opened page finds the session ended before the edge names the new address.
  env.server.setDelay(new URL(`${env.server.url}_starkeep/address`).pathname, 1_000);
  moveTo(env);
  await network(context, env, true);
  await page.goto(`${env.server.url}notes/7?tab=2`, { waitUntil: "commit" });
  expect(await signInToMove(page, env)).toBe("/apps/dice/notes/7?tab=2");
  await page.waitForURL(`${env.server.urlB}notes/7?tab=2`, { timeout: 40_000 });
  const cloud = (await standIn(env, "rows?table=scores")) as { ids: string[] };
  expect(cloud.ids).toContain(rowId);
});

test("lands a signed-out member on the page they opened, though the page they left learned that the session ended while the other page loaded (APP-LIFE-500)", async ({
  page,
  context,
  env,
}) => {
  await page.goto(env.server.url);
  await opened(page);
  await synced(page);
  await controlled(page);
  await network(context, env, false);
  expect(await insert(page, rowId)).toBe(200);

  await standIn(env, "signed-in", { signedIn: false });
  // The opened page arrives long after the old page's round has ended.
  await dropCachedShell(page, env);
  env.server.setDelay(new URL(`${env.server.url}notes/`).pathname, 3_000);
  moveTo(env);
  await network(context, env, true);
  await page.evaluate(() => {
    void (globalThis as unknown as { fixture: { sync(): Promise<unknown> } }).fixture.sync();
  });
  await page.goto(`${env.server.url}notes/7?tab=2`, { waitUntil: "commit" });
  expect(await signInToMove(page, env)).toBe("/apps/dice/notes/7?tab=2");
  await page.waitForURL(`${env.server.urlB}notes/7?tab=2`, { timeout: 40_000 });
  const cloud = (await standIn(env, "rows?table=scores")) as { ids: string[] };
  expect(cloud.ids).toContain(rowId);
});
