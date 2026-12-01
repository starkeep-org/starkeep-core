/**
 * A public site in a real browser: what its pages may do, and what they may
 * not, beside a member's app on the same origin (SITES-003, 020, 022, 026, 027
 * and 028).
 *
 * The server below stands in for CloudFront and the app assets bucket. It runs
 * the real `/sites/*` functions on every request and serves the files the real
 * installer code collects from a bundle, with their types and cache headers.
 * Routing and what S3 itself answers belong to the tier-3 journey.
 */

import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { validateManifest } from "../../packages/admin-manifest/src/index";
import {
  SITE_HEADERS_FUNCTION_CODE,
  SITE_SANDBOX_METADATA,
  SITE_SANDBOX_OFF,
} from "../../packages/admin-installer/src/builtin-programs/site-headers-function";
import { SITE_PATHS_FUNCTION_CODE } from "../../packages/admin-installer/src/builtin-programs/site-paths-function";
import {
  collectStaticAssets,
  type StaticAsset,
} from "../../packages/admin-installer/src/static-assets";

type Headers = Record<string, { value: string }>;
type RequestFunction = (e: { request: { uri: string; querystring: object } }) => {
  uri: string;
  statusCode?: number;
  headers?: Headers;
};
type ResponseFunction = (e: { response: { statusCode: number; headers: Headers } }) => {
  headers: Headers;
};

const load = <T>(code: string): T => new Function(`${code}; return handler;`)() as T;
const onRequest = load<RequestFunction>(SITE_PATHS_FUNCTION_CODE);
const onResponse = load<ResponseFunction>(SITE_HEADERS_FUNCTION_CODE);

/** The script every attack page runs: what can it reach? */
const REACH = `
  window.reach = (async () => {
    let stored;
    try { stored = localStorage.getItem("member-data"); } catch (e) { stored = e.name; }
    let answer;
    try { answer = await (await fetch("/apps/photos/api/me", { credentials: "include" })).text(); }
    catch (e) { answer = e.name; }
    return { origin: self.origin, stored, answer };
  })();`;

const SITE: Record<string, string | Uint8Array> = {
  "index.html": `<!doctype html><title>Home</title><h1>Home</h1><script>${REACH}</script>`,
  "about/index.html": `<!doctype html><title>About</title><h1>About</h1><img id="star" src="star.svg">`,
  "about/star.svg": `<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>`,
  NOTICES: "licenses of the things we use",
  "parts/index.html": `<!doctype html><title>Parts</title>
    <p id="data"></p>
    <a id="out" target="_blank" href="__OTHER__/">Another website</a>
    <a id="save" href="files/report.zip" download>Download</a>
    <script type="module" src="app.js"></script>`,
  "parts/app.js": `import { word } from "./lib.js";
    const res = await fetch("data.json");
    document.querySelector("#data").textContent = word + " " + (await res.json()).value;`,
  "parts/lib.js": `export const word = "loaded";`,
  "parts/data.json": `{"value":"42"}`,
  "parts/files/report.zip": new Uint8Array([80, 75, 5, 6, 0, 0]),
  "storage/index.html": `<!doctype html><title>Storage</title><p id="before"></p><p id="write"></p>
    <script>
      const show = (id, text) => { document.getElementById(id).textContent = text; };
      try { show("before", localStorage.getItem("note") ?? "empty"); } catch (e) { show("before", e.name); }
      try { localStorage.setItem("note", "kept"); show("write", "written"); } catch (e) { show("write", e.name); }
    </script>
    <button onclick="this.textContent = 'worked'">Try</button>`,
};

/** The site's files as the installer would put them in the bucket. */
function installSite(otherWebsite: string, sandbox?: boolean): Map<string, StaticAsset> {
  const dir = mkdtempSync(join(tmpdir(), "public-site-"));
  try {
    for (const [name, body] of Object.entries(SITE)) {
      const path = join(dir, "site", name);
      mkdirSync(dirname(path), { recursive: true });
      const text = typeof body === "string" ? body.replace("__OTHER__", otherWebsite) : body;
      writeFileSync(path, text);
    }
    execFileSync("zip", ["-rq", "dist.zip", "site"], { cwd: dir });
    const { manifest, errors } = validateManifest({
      id: "blog",
      name: "Blog",
      version: "0.1.0",
      description: "A public site.",
      tier: "community",
      targets: ["cloud"],
      infraRequirements: {
        publicSite: { bundleDir: "site", ...(sandbox === undefined ? {} : { sandbox }) },
      },
    });
    if (!manifest) throw new Error(errors.join("\n"));
    const assets = collectStaticAssets(manifest, readFileSync(join(dir, "dist.zip")));
    return new Map(assets.map((a) => [`/apps/blog/${a.key}`, a]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Answer a `/sites/*` request as the distribution does. */
function serveSite(bucket: Map<string, StaticAsset>, url: URL, res: ServerResponse): void {
  const querystring = Object.fromEntries(
    [...url.searchParams].map(([key, value]) => [key, { value }]),
  );
  const routed = onRequest({ request: { uri: url.pathname, querystring } });
  if (routed.statusCode) {
    const headers = Object.entries(routed.headers ?? {}).map(([k, v]) => [k, v.value]);
    res.writeHead(routed.statusCode, Object.fromEntries(headers));
    res.end();
    return;
  }
  const asset = bucket.get(routed.uri);
  if (!asset) {
    res.writeHead(404);
    res.end();
    return;
  }
  const stored: Headers = {
    "content-type": { value: asset.contentType },
    "cache-control": { value: asset.cacheControl },
    ...(asset.unsandboxed
      ? { [`x-amz-meta-${SITE_SANDBOX_METADATA}`]: { value: SITE_SANDBOX_OFF } }
      : {}),
  };
  const { headers } = onResponse({ response: { statusCode: 200, headers: stored } });
  res.writeHead(200, Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, v.value])));
  res.end(asset.body);
}

const MEMBER_PAGE = `<!doctype html><title>Photos</title>
  <script>localStorage.setItem("member-data", "private")</script>`;

/** The deployment: the site, and a member's app that keeps a session and local data. */
function deployment(bucket: Map<string, StaticAsset>) {
  return (req: { url?: string; headers: { cookie?: string } }, res: ServerResponse): void => {
    const url = new URL(req.url ?? "/", "http://deployment");
    if (url.pathname === "/sites" || url.pathname.startsWith("/sites/")) {
      serveSite(bucket, url, res);
    } else if (url.pathname === "/apps/photos/") {
      res.writeHead(200, {
        "content-type": "text/html",
        "set-cookie": "sk_session=S; Path=/apps/photos; HttpOnly; SameSite=Lax",
      });
      res.end(MEMBER_PAGE);
    } else if (url.pathname === "/apps/photos/api/me") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end((req.headers.cookie ?? "").includes("sk_session") ? "member" : "anonymous");
    } else {
      res.writeHead(404);
      res.end();
    }
  };
}

const servers: Server[] = [];
async function listen(handler: Parameters<typeof createServer>[1], host: string): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `http://${host}:${(server.address() as AddressInfo).port}`;
}

let sandboxed: string;
let unsandboxed: string;

test.beforeAll(async () => {
  // Another host name, so the browser sees another site.
  const other = await listen((_req, res) => {
    res.writeHead(200, { "content-type": "text/html", "set-cookie": "visitor=1; SameSite=Lax" });
    res.end(`<!doctype html><title>Other</title>
      <script>localStorage.setItem("k", "v"); document.title = localStorage.getItem("k") + document.cookie;</script>`);
  }, "127.0.0.1");
  sandboxed = await listen(deployment(installSite(other)), "localhost");
  unsandboxed = await listen(deployment(installSite(other, false)), "localhost");
});

test.afterAll(() => {
  for (const server of servers) server.close();
});

/** Sign a member in to the deployment's Photos, then open a page. */
async function openAsMember(page: Page, base: string, path: string): Promise<void> {
  await page.goto(`${base}/apps/photos/`);
  expect(await page.evaluate(() => localStorage.getItem("member-data"))).toBe("private");
  expect(
    await page.evaluate(async () => (await fetch("/apps/photos/api/me")).text()),
    "the member is signed in",
  ).toBe("member");
  await page.goto(`${base}${path}`);
}

const reach = (page: Page) =>
  page.evaluate(() => (window as unknown as { reach: Promise<unknown> }).reach);

// SITES-003
for (const [address, landsOn] of [
  ["/sites/blog", "/sites/blog/"],
  ["/sites/blog/about", "/sites/blog/about/"],
  ["/sites/blog?ref=mail", "/sites/blog/?ref=mail"],
  ["/sites/blog/about?ref=mail", "/sites/blog/about/?ref=mail"],
  ["/sites/blog/about#team", "/sites/blog/about/#team"],
]) {
  test(`a visitor who types ${address} lands on ${landsOn}`, async ({ page }) => {
    await page.goto(`${sandboxed}${address}`);
    await page.waitForURL(`${sandboxed}${landsOn}`);
    if (landsOn!.includes("about")) {
      await expect(page.getByRole("heading", { name: "About" })).toBeVisible();
      const width = () =>
        page.locator("#star").evaluate((img) => (img as HTMLImageElement).naturalWidth);
      await expect.poll(width).toBe(8);
    } else {
      await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
    }
  });
}

// SITES-003, for a browser that runs no script.
test.describe("with script turned off", () => {
  test.use({ javaScriptEnabled: false });
  test("a visitor who leaves off the slash still lands on the folder's page", async ({ page }) => {
    await page.goto(`${sandboxed}/sites/blog/about`);
    await page.waitForURL(`${sandboxed}/sites/blog/about/`);
    await expect(page.getByRole("heading", { name: "About" })).toBeVisible();
  });
});

// SITES-020
test("a visitor sees the contents of a file whose name has no extension", async ({ page }) => {
  let downloads = 0;
  page.on("download", () => downloads++);
  await page.goto(`${sandboxed}/sites/blog/NOTICES`);
  await expect(page.getByText("licenses of the things we use")).toBeVisible();
  expect(downloads).toBe(0);
});

// SITES-022
test("a site's script cannot act as the member who opens the site", async ({ page }) => {
  await openAsMember(page, sandboxed, "/sites/blog/");
  expect(await reach(page)).toEqual({
    origin: "null",
    stored: "SecurityError",
    // The browser refuses the script the answer.
    answer: "TypeError",
  });
});

// SITES-022
test("a site's background request carries no sign-in", async ({ page }) => {
  await openAsMember(page, sandboxed, "/sites/blog/");
  const sent = page.waitForRequest((r) => r.url().endsWith("/apps/photos/api/me"));
  await page.evaluate(() =>
    fetch("/apps/photos/api/me", { mode: "no-cors", credentials: "include" }).catch(() => {}),
  );
  expect((await (await sent).allHeaders())["cookie"]).toBeUndefined();
});

// SITES-026
test("a site's page loads its own module and data, opens a link and saves a download", async ({
  page,
  context,
}) => {
  await page.goto(`${sandboxed}/sites/blog/parts/`);
  await expect(page.locator("#data")).toHaveText("loaded 42");

  const [popup] = await Promise.all([context.waitForEvent("page"), page.click("#out")]);
  // The other website's own script wrote both, so it runs outside the sandbox.
  await expect(popup).toHaveTitle("vvisitor=1");

  const [download] = await Promise.all([page.waitForEvent("download"), page.click("#save")]);
  expect(download.suggestedFilename()).toBe("report.zip");
  expect(readFileSync(await download.path())).toEqual(
    Buffer.from(SITE["parts/files/report.zip"] as Uint8Array),
  );
});

// SITES-027
test("a site's page cannot keep anything in the browser, and the rest works", async ({ page }) => {
  await page.goto(`${sandboxed}/sites/blog/storage/`);
  await expect(page.locator("#write")).toHaveText("SecurityError");
  await page.getByRole("button", { name: "Try" }).click();
  await expect(page.getByRole("button", { name: "worked" })).toBeVisible();
});

// SITES-028
test("a site that turns the sandbox off keeps storage between visits", async ({ page }) => {
  await page.goto(`${unsandboxed}/sites/blog/storage/`);
  await expect(page.locator("#before")).toHaveText("empty");
  await expect(page.locator("#write")).toHaveText("written");
  await page.goto("about:blank");
  await page.goto(`${unsandboxed}/sites/blog/storage/`);
  await expect(page.locator("#before")).toHaveText("kept");
});

// SITES-028
test("a site that turns the sandbox off can call a member's app as the member", async ({
  page,
}) => {
  await openAsMember(page, unsandboxed, "/sites/blog/");
  expect(await reach(page)).toEqual({ origin: unsandboxed, stored: "private", answer: "member" });
});
