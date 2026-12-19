/**
 * Tier-2 file links on the local data server (SHARED-440, SHARED-441): a
 * member who opens an app's file link in a browser tab sees a photo, a PDF
 * and a video as before, and no script in a stored web page or drawing runs.
 *
 * Runs in new headless Chromium (`channel: "chromium"`), because the headless
 * shell saves every PDF opened in a tab instead of showing it. Headless only.
 */

import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { createRecordWithBytes, driveCreds, solidPng } from "@starkeep/e2e";

test.use({ channel: "chromium", headless: true });

const ldsUrl = () => process.env.E2E_LDS_URL!;

const CLIP = readFileSync(new URL("./fixtures/clip.mp4", import.meta.url));

/** A one-page PDF that says "PDF SHOWS". */
const PDF = Buffer.from(
  [
    "%PDF-1.4",
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R " +
      "/Resources << /Font << /F1 5 0 R >> >> >> endobj",
    "4 0 obj << /Length 40 >> stream",
    "BT /F1 48 Tf 72 600 Td (PDF SHOWS) Tj ET",
    "endstream endobj",
    "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
    "trailer << /Root 1 0 R >>",
    "%%EOF",
  ].join("\n"),
);

/** A page and a drawing whose script, when it runs, marks the document. */
const PAGE =
  '<!doctype html><title>stored</title><h1>STORED PAGE</h1><script>document.title = "ran";</script>';
const DRAWING =
  '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="teal"/>' +
  '<script>document.documentElement.setAttribute("data-ran", "1");</script></svg>';

/** Store a file as an app would, and return the link an app gets for it. */
async function fileLink(options: {
  type: string;
  contentType: string;
  bytes: Buffer;
  fileName: string;
}): Promise<string> {
  const drive = await driveCreds(ldsUrl());
  const { record } = await createRecordWithBytes(drive, options);
  const res = await drive.fetch(`/data/records/${record.id}/file-url`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { url: string }).url;
}

/** Open a link in a new tab, and fail on a download instead of a view. */
async function openInTab(page: Page, url: string) {
  let downloaded = false;
  page.on("download", () => (downloaded = true));
  const res = await page.goto(url, { waitUntil: "load" });
  return { res, downloaded: () => downloaded };
}

test.describe("a file link opened in a browser tab", () => {
  test("shows a photo (SHARED-440)", async ({ page }) => {
    const url = await fileLink({
      type: "image/png",
      contentType: "image/png",
      bytes: solidPng([10, 200, 30], 24),
      fileName: "beach.png",
    });
    const { res, downloaded } = await openInTab(page, url);
    expect(res?.status()).toBe(200);
    await expect
      .poll(() => page.evaluate(() => document.querySelector("img")?.naturalWidth ?? 0))
      .toBe(24);
    expect(downloaded()).toBe(false);
  });

  // Coverage: the PDF viewer draws into a plugin frame the page cannot read,
  // so the test checks that the tab opened the PDF without saving it.
  test("shows a PDF in its viewer (SHARED-440)", async ({ page }) => {
    const url = await fileLink({
      type: "document/pdf",
      contentType: "application/pdf",
      bytes: PDF,
      fileName: "paper.pdf",
    });
    const { res, downloaded } = await openInTab(page, url);
    expect(res?.status()).toBe(200);
    expect(res?.headers()["content-type"]).toBe("application/pdf");
    await page.waitForTimeout(1000);
    expect(downloaded()).toBe(false);
  });

  test("plays a video in its player (SHARED-440)", async ({ page }) => {
    const url = await fileLink({
      type: "video/mp4",
      contentType: "video/mp4",
      bytes: CLIP,
      fileName: "clip.mp4",
    });
    const { res, downloaded } = await openInTab(page, url);
    expect(res?.status()).toBe(200);
    // HAVE_CURRENT_DATA or more: the player loaded the clip's frames.
    await expect
      .poll(() => page.evaluate(() => document.querySelector("video")?.readyState ?? -1), {
        timeout: 15_000,
      })
      .toBeGreaterThanOrEqual(2);
    expect(downloaded()).toBe(false);
  });

  test("runs no script in a web page, and still shows its text (SHARED-441)", async ({ page }) => {
    // Control: the same page served without the headers runs its script, so
    // the check below can see a script that runs.
    await page.route("http://control.test/page.html", (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: PAGE }),
    );
    await page.goto("http://control.test/page.html");
    await expect.poll(() => page.title()).toBe("ran");

    const url = await fileLink({
      type: "document/html",
      contentType: "text/html",
      bytes: Buffer.from(PAGE),
      fileName: "page.html",
    });
    const { res } = await openInTab(page, url);
    expect(res?.status()).toBe(200);
    await expect(page.getByRole("heading", { name: "STORED PAGE" })).toBeVisible();
    await page.waitForTimeout(500);
    expect(await page.title()).toBe("stored");
  });

  test("runs no script in a drawing (SHARED-441)", async ({ page }) => {
    const ran = () =>
      page.evaluate(() => document.documentElement.getAttribute("data-ran") === "1");
    await page.route("http://control.test/drawing.svg", (route) =>
      route.fulfill({ status: 200, contentType: "image/svg+xml", body: DRAWING }),
    );
    await page.goto("http://control.test/drawing.svg");
    await expect.poll(ran).toBe(true);

    const url = await fileLink({
      type: "image/svg",
      contentType: "image/svg+xml",
      bytes: Buffer.from(DRAWING),
      fileName: "drawing.svg",
    });
    const { res } = await openInTab(page, url);
    expect(res?.status()).toBe(200);
    expect(await page.evaluate(() => document.documentElement.localName)).toBe("svg");
    await page.waitForTimeout(500);
    expect(await ran()).toBe(false);
  });
});
