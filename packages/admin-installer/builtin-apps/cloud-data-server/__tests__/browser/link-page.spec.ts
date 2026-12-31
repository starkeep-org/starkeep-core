/**
 * A public link's page in real browsers. The page opens at the address where
 * members are signed in, so a title that runs as a script could act as the
 * member. Two locks stand against that, and each one must hold alone: the
 * escaping, and the rule that runs script files of the page's own address alone.
 *
 * The server below stands in for CloudFront. It answers with the page and the
 * header that the cloud data server sends (`answerLinkPage`).
 */
import { expect, test, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  escapeHtml,
  LINK_PAGE_CONTENT_POLICY,
  withLinkPreview,
} from "../../src/link-preview-tags.js";
import { HOSTILE_TITLES, PAGE } from "../link-page-fixture.js";

const LINK = "/apps/photos/p/abcdefghijklmnopqrstuv";

let title = "";
let escaping = true;
let policy = true;
const servers: Server[] = [];
let cloud: string;
let elsewhere: string;

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test.beforeAll(async () => {
  elsewhere = await listen(
    createServer((_req, res) => {
      res.setHeader("content-type", "text/javascript");
      res.setHeader("access-control-allow-origin", "*");
      res.end("hacked()");
    }),
  );
  cloud = await listen(
    createServer((req, res) => {
      const files: Record<string, string> = {
        "/apps/photos/_immutable/index-1a2b.js": `
          const { viewer } = await import("./viewer-3c4d.js");
          document.getElementById("root").textContent = viewer(document.title);`,
        "/apps/photos/_immutable/viewer-3c4d.js": `export const viewer = (t) => "Album: " + t;`,
      };
      if (req.url === LINK) {
        res.setHeader("content-type", "text/html; charset=utf-8");
        if (policy) res.setHeader("content-security-policy", LINK_PAGE_CONTENT_POLICY);
        const preview = { title, appName: "Photos", url: cloud + LINK, picture: null };
        res.end(withLinkPreview(PAGE, preview, escaping ? escapeHtml : (text) => text));
      } else if (req.url && files[req.url]) {
        res.setHeader("content-type", "text/javascript");
        res.end(files[req.url]);
      } else {
        res.statusCode = 404;
        res.end();
      }
    }),
  );
});
test.afterAll(() => {
  for (const server of servers) server.close();
});
test.beforeEach(() => {
  escaping = true;
  policy = true;
});

/** Opens the link, and says whether the title ran as a script. */
async function open(page: Page, hostile: string): Promise<boolean> {
  title = hostile.replaceAll("__ELSEWHERE__", elsewhere);
  let hacked = false;
  await page.exposeFunction("hacked", () => void (hacked = true));
  await page.goto(cloud + LINK, { waitUntil: "load" });
  // Time for a frame, a picture that fails, or a script that arrives late.
  await page.waitForTimeout(300);
  return hacked;
}

test("runs the page's own files and its style block under the rule", async ({ page }) => {
  const refused: string[] = [];
  page.on("console", (m) => void (m.type() === "error" && refused.push(m.text())));
  await open(page, "Beach");
  await expect(page.locator("#root")).toHaveText("Album: Beach");
  expect(await page.evaluate("getComputedStyle(document.body).marginTop")).toBe("0px");
  expect(refused.filter((text) => /Content.Security.Policy/i.test(text))).toEqual([]);
});

for (const hostile of HOSTILE_TITLES) {
  test.describe(hostile, () => {
    test("shows as a text", async ({ page }) => {
      policy = false;
      expect(await open(page, hostile)).toBe(false);
      await expect(page).toHaveTitle(title);
      await expect(page.locator("#root")).toHaveText(`Album: ${title}`);
    });

    test("runs nothing without the escaping", async ({ page }) => {
      escaping = false;
      expect(await open(page, hostile)).toBe(false);
    });

    test("runs without both locks, so the two tests above prove something", async ({ page }) => {
      escaping = false;
      policy = false;
      expect(await open(page, hostile)).toBe(true);
    });
  });
}
