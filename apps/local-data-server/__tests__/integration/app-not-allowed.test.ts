/**
 * A cloud operator limits the apps a member's account may use (STA-351), and
 * the member's computers go on: two real local-data-servers over one fake
 * cloud. The refused app's changes wait on the computer that made them, every
 * other channel syncs, and the changes leave by themselves once the app is
 * back. No test calls `/sync/now`, because the promise is that a computer
 * recovers without its member.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  startFakeCloud,
  startLocalDataServer,
  type FakeCloud,
  type LocalDataServer,
} from "@starkeep/testkit";
import {
  builtinAppCreds,
  createRecordWithBytes,
  eventually,
  installApp,
  listRecords,
  testAppManifest,
  type InstalledApp,
} from "../helpers.js";

const PLANNER = testAppManifest({ id: "planner", name: "Planner" });
const PLANNER_EXCHANGE = "POST /apps/planner/sync/exchange";
const REFUSAL_LINE = "app=planner: the signed-in account may not use this app on the cloud";

let cloud: FakeCloud;
let serverA: LocalDataServer;
let serverB: LocalDataServer;
let driveA: InstalledApp;
let driveB: InstalledApp;
let plannerA: InstalledApp;
let plannerB: InstalledApp;

beforeAll(async () => {
  cloud = await startFakeCloud();
  cloud.installApp(PLANNER);
  // Short ticks: a refused channel doubles its wait from here, and the tests
  // wait for its own next try.
  const config = { apiGatewayUrl: cloud.url, pullIntervalMs: 300, pushDebounceMs: 50 };
  serverA = await startLocalDataServer({ config });
  serverB = await startLocalDataServer({ config });
  driveA = await builtinAppCreds(serverA, "starkeep-drive");
  driveB = await builtinAppCreds(serverB, "starkeep-drive");
  plannerA = await installApp(serverA, PLANNER);
  plannerB = await installApp(serverB, PLANNER);
}, 60_000);

afterEach(() => cloud.setAccountApps("all"));

afterAll(async () => {
  await serverA?.stop();
  await serverB?.stop();
  await cloud?.close();
});

async function addTask(app: InstalledApp, id: string): Promise<void> {
  const res = await app.fetch("/app-data/db/notes", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ row: { note_id: id, body: `task ${id}` } }),
  });
  expect(res.status, await res.clone().text()).toBeLessThan(300);
}

async function tasks(app: InstalledApp): Promise<string[]> {
  const res = await app.fetch("/app-data/db/notes");
  expect(res.status).toBe(200);
  const { rows } = (await res.json()) as { rows: Array<{ note_id: string }> };
  return rows.map((r) => r.note_id);
}

const cloudTasks = () => cloud.appRows("planner", "notes").map((r) => r["note_id"]);

const plannerAttempts = () => cloud.appRequestLog.filter((r) => r === PLANNER_EXCHANGE).length;

/** Add a file on the first computer and wait until the second one lists it. */
async function fileReachesTheOtherComputer(type: string, fileName: string): Promise<void> {
  const { record } = await createRecordWithBytes(driveA, {
    type,
    contentType: type === "document/pdf" ? "application/pdf" : type,
    bytes: `bytes of ${fileName}`,
    fileName,
  });
  await eventually(async () =>
    expect((await listRecords(driveB)).map((r) => r.id)).toContain(record.id),
  );
}

describe("a computer whose member may not use every app", () => {
  it(
    "[ACCESS-267] keeps the refused app's changes, syncs the rest, and delivers them once the app is back",
    { timeout: 60_000 },
    async () => {
      await addTask(plannerA, "before");
      await eventually(async () => expect(await tasks(plannerB)).toContain("before"));

      cloud.setAccountApps(["photos"]);
      await addTask(plannerA, "during");
      // Two more tries of both computers' channels, so the task had its chance.
      const tried = plannerAttempts();
      await eventually(() => expect(plannerAttempts()).toBeGreaterThanOrEqual(tried + 4));
      await fileReachesTheOtherComputer("image/jpeg", "during.jpg");

      expect(await tasks(plannerA)).toContain("during");
      expect(cloudTasks()).not.toContain("during");
      expect(await tasks(plannerB)).not.toContain("during");
      // One line for the whole refusal, however often the channel tried.
      expect(serverA.logs().split(REFUSAL_LINE)).toHaveLength(2);

      cloud.setAccountApps("all");
      await eventually(async () => expect(await tasks(plannerB)).toContain("during"), {
        timeoutMs: 40_000,
      });
    },
  );

  it(
    "[ACCESS-279] keeps syncing a file of a type that none of the member's apps handles",
    { timeout: 30_000 },
    async () => {
      cloud.setAccountApps(["photos"]);
      await fileReachesTheOtherComputer("document/pdf", "letter.pdf");
    },
  );
});
