/**
 * What a browser does with the link of a shared file (STA-463, APP-DATA-767). A
 * local server answers with the headers that the cloud signs into each link. An
 * opened tab saves the file and runs nothing, and a page still shows a picture and
 * reads a text.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFile } from "node:fs/promises";
import { expect, test as base } from "@playwright/test";
import { sharedFileHeaders } from "../../src/content-disposition.js";

const SCRIPT = `<script>fetch("/ran")</script>`;
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const FILES = {
  "plan.md": ["text/markdown", Buffer.from(`# Plan\n${SCRIPT}`)],
  "sketch.png": ["image/png", PNG],
  "page.png": ["image/png", Buffer.from(`<!doctype html><body>${SCRIPT}</body>`)],
  "page.html": ["text/html", Buffer.from(`<!doctype html><body>${SCRIPT}</body>`)],
  "drawing.svg": [
    "image/svg+xml",
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg">${SCRIPT}</svg>`),
  ],
  "notes.xyz": ["application/x-unknown", Buffer.from(`<!doctype html>${SCRIPT}`)],
} as const satisfies Record<string, readonly [type: string, bytes: Buffer]>;

interface Files {
  url: string;
  /** Whether a script of a file ran since the last look. */
  ran(): boolean;
}

const test = base.extend<object, { files: Files }>({
  files: [
    async ({}, use) => {
      let ran = false;
      const server: Server = createServer((req, res) => {
        const name = decodeURIComponent((req.url ?? "/").slice(1));
        if (name === "ran") ran = true;
        // The same files as a careless server would send them, to show that the test notices.
        const careless = name.startsWith("careless/");
        const file = FILES[name.replace("careless/", "") as keyof typeof FILES];
        if (!file) {
          res
            .writeHead(200, { "Content-Type": "text/html" })
            .end("<!doctype html><title>League</title>");
          return;
        }
        const [announced, bytes] = file;
        const { contentType, disposition } = sharedFileHeaders(announced, name);
        res
          .writeHead(
            200,
            careless
              ? { "Content-Type": announced }
              : { "Content-Type": contentType, "Content-Disposition": disposition },
          )
          .end(bytes);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      await use({
        url: `http://127.0.0.1:${port}`,
        ran: () => {
          const seen = ran;
          ran = false;
          return seen;
        },
      });
      await new Promise((resolve) => server.close(resolve));
    },
    { scope: "worker" },
  ],
});

test("notices a script that runs", async ({ page, files }) => {
  await page.goto(`${files.url}/careless/page.html`);
  await expect.poll(() => files.ran()).toBe(true);
});

for (const [name, [, bytes]] of Object.entries(FILES)) {
  test(`saves ${name} from a tab, and runs nothing (APP-DATA-767)`, async ({ page, files }) => {
    await page.goto(files.url);
    files.ran();
    const saved = page.waitForEvent("download");
    // A navigation that becomes a download ends with an error.
    await page.goto(`${files.url}/${name}`).catch(() => undefined);
    const download = await saved;
    expect(download.suggestedFilename()).toBe(name);
    expect(await readFile(await download.path())).toEqual(bytes);
    await page.waitForTimeout(200);
    expect(files.ran()).toBe(false);
    expect(await page.title()).toBe("League");
  });
}

test("a page shows a picture and reads a text (APP-DATA-760)", async ({ page, files }) => {
  await page.goto(files.url);
  const width = await page.evaluate(async (src) => {
    const img = new Image();
    img.src = src;
    await img.decode();
    return img.naturalWidth;
  }, `${files.url}/sketch.png`);
  expect(width).toBe(1);
  const text = await page.evaluate(
    async (url) => (await fetch(url)).text(),
    `${files.url}/plan.md`,
  );
  expect(text).toBe(`# Plan\n${SCRIPT}`);
  expect(files.ran()).toBe(false);
});
