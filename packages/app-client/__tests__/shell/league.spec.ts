/**
 * League, the fixture app for app shared data, in a real browser (STA-675): its built
 * page and shell worker, on the stand-ins that its `dev` command starts. Sam and Kim
 * each have a browser of their own.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Browser, type Page } from "@playwright/test";

const LEAGUE = fileURLToPath(new URL("../../../../test-apps/league", import.meta.url));
let server: ChildProcess;
let output = "";

test.skip(
  ({ browserName }) => browserName === "webkit",
  "Playwright's ephemeral WebKit context refuses the browser's storage",
);

test.beforeAll(async () => {
  server = spawn(process.execPath, ["--import", "tsx", "src/dev.ts"], {
    cwd: LEAGUE,
    env: {
      ...process.env,
      PORT: "0",
      STARKEEP_DIR: mkdtempSync(join(tmpdir(), "league-")),
    },
  });
  for (const stream of [server.stdout!, server.stderr!]) {
    stream.on("data", (chunk: Buffer) => (output += chunk.toString()));
  }
  await expect.poll(() => output, { timeout: 50_000 }).toContain("Alex");
});
test.afterAll(() => {
  server?.kill();
});

async function pageOf(browser: Browser, person: "Sam" | "Kim") {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(new RegExp(`^${person}: (\\S+)`, "m").exec(output)![1]!);
  await expect(page.locator("#people")).toContainText("(you)");
  return { context, page };
}
const add = async (page: Page, title: string) => {
  await page.getByLabel("Todo", { exact: true }).fill(title);
  await page.getByRole("button", { name: "Add todo" }).click();
};
const todos = (page: Page) => page.locator("#todos li span");
const comeBack = (page: Page) => page.evaluate(() => void dispatchEvent(new Event("focus")));

test("opens and takes changes without a connection, and names what the cloud refused (APP-DATA-1230, APP-DATA-1276)", async ({
  browser,
}) => {
  const { page: sam } = await pageOf(browser, "Sam");
  const { page: kim, context: kimsBrowser } = await pageOf(browser, "Kim");
  await add(sam, "Buy stamps");
  await expect(todos(sam)).toHaveText(["Buy stamps (Sam)"]);
  await expect(sam.locator("#waiting")).toHaveText("");
  await comeBack(kim);
  await expect(todos(kim)).toHaveText(["Buy stamps (Sam)"]);
  await kim.evaluate(() => navigator.serviceWorker.ready.then(() => {}));

  await kimsBrowser.setOffline(true);
  await kim.reload();
  await expect(todos(kim)).toHaveText(["Buy stamps (Sam)"]);
  await kim.getByLabel("Done: Buy stamps").check();
  await add(kim, "Call Sam");
  // The page warns the person whose browser has not promised to keep its storage.
  const kept = await kim.evaluate(() => navigator.storage.persisted());
  const risk = kept ? "" : " Connect soon, because this browser may delete its storage.";
  await expect(kim.locator("#waiting")).toHaveText(`2 entries wait to sync.${risk}`);
  await sam
    .locator("#todos li", { hasText: "Buy stamps" })
    .getByRole("button", { name: "Delete" })
    .click();
  await expect(todos(sam)).toHaveCount(0);
  await expect(sam.locator("#waiting")).toHaveText("");

  await kimsBrowser.setOffline(false);
  await comeBack(kim);
  await expect(todos(kim)).toHaveText(["Call Sam (Kim)"]);
  await expect(kim.locator("#refused li")).toContainText("Starkeep did not keep a change.");
  await kim.locator("#refused button").click();
  await expect(kim.locator("#refused li")).toHaveCount(0);
  await comeBack(sam);
  await expect(todos(sam)).toHaveText(["Call Sam (Kim)"]);
});

test("signs out with a connection alone, and keeps a waiting change until then (ACCESS-1278, ACCESS-1247)", async ({
  browser,
}) => {
  const { page, context } = await pageOf(browser, "Sam");
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => {}));
  await add(page, "Water plants");
  const todo = (title: string) => todos(page).filter({ hasText: title });
  await expect(todo("Water plants")).toHaveCount(1);
  await expect(page.locator("#waiting")).toHaveText("");
  const signOut = page.getByRole("button", { name: "Sign out" });

  await context.setOffline(true);
  await add(page, "Lock up");
  await expect(todo("Lock up")).toHaveCount(1);
  await signOut.click();
  await expect(page.locator("#status")).toHaveText("You need a connection to sign out.");
  await page.reload();
  await expect(todo("Lock up")).toHaveCount(1);

  await context.setOffline(false);
  await signOut.click();
  await page.waitForURL("**/sign-in");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(todo("Lock up")).toHaveCount(1);
  await expect(page.locator("#waiting")).toHaveText("");
});

test("attaches a file to a todo through the app's server", async ({ browser }) => {
  const { page, context } = await pageOf(browser, "Sam");
  await add(page, "Draw it");
  await page.getByLabel("File for Draw it").setInputFiles({
    name: "sketch.png",
    mimeType: "image/png",
    buffer: Buffer.from("the bytes of sketch.png"),
  });
  const link = page.locator("#todos a", { hasText: "sketch.png" });
  await expect(link).toBeVisible();
  const address = new URL((await link.getAttribute("href"))!, page.url()).href;
  const opened = await context.request.get(address);
  expect(await opened.text()).toBe("the bytes of sketch.png");
});
