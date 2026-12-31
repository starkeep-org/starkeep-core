/**
 * The fake cloud's answers to a signed-in computer (STA-634), by whether the
 * account holds common data and by its chosen apps. The real cloud's answers
 * stand in `handler-computer-account.test.ts` of the cloud data server.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  APP_NOT_ALLOWED,
  NO_COMMON_DATA,
  SYNC_PROTOCOL_VERSION,
  SYNC_VERSION_HEADER,
  USER_TOKEN_HEADER,
  createCognitoClient,
} from "@starkeep/protocol-primitives";
import {
  FAKE_CLOUD_ACCOUNT,
  FAKE_DEVICE_CLIENT_ID,
  FAKE_POOL_REGION,
  adminPasswordSignIn,
  startFakeCloud,
  type FakeCloud,
} from "../../src/index.js";

let cloud: FakeCloud;
let refreshToken: string;

beforeAll(async () => {
  cloud = await startFakeCloud();
  cloud.installApp({
    id: "planner",
    name: "Planner",
    version: "1.0.0",
    tier: "community",
    infraRequirements: { fileAccess: [] },
  });
  refreshToken = await adminPasswordSignIn(cloud.cognitoEndpoint, FAKE_CLOUD_ACCOUNT);
});
afterAll(() => cloud?.close());

async function token(): Promise<string> {
  const pool = createCognitoClient({
    region: FAKE_POOL_REGION,
    userPoolClientId: FAKE_DEVICE_CLIENT_ID,
    endpoint: cloud.cognitoEndpoint,
  });
  return (await pool.refresh(refreshToken)).idToken;
}

/** The status and the code of an answer, as "200" or "403 NO_COMMON_DATA". */
async function ask(method: string, path: string): Promise<string> {
  const res = await fetch(`${cloud.url}/apps/${path}`, {
    method,
    headers: {
      [USER_TOKEN_HEADER]: await token(),
      [SYNC_VERSION_HEADER]: String(SYNC_PROTOCOL_VERSION),
    },
    ...(method === "POST" ? { body: JSON.stringify({ watermarks: {} }) } : {}),
  });
  const { code } = (await res.json()) as { code?: string };
  return code ? `${res.status} ${code}` : String(res.status);
}

const account = async () => {
  const res = await fetch(`${cloud.url}/apps/starkeep-drive/account`, {
    headers: { [USER_TOKEN_HEADER]: await token() },
  });
  return { status: res.status, body: await res.json() };
};

describe("the fake cloud's answers to a computer", () => {
  it.each([
    [true, "all", "200", "200"],
    [true, [], "200", `403 ${APP_NOT_ALLOWED}`],
    [false, "all", `403 ${NO_COMMON_DATA}`, `403 ${NO_COMMON_DATA}`],
    [false, ["planner"], `403 ${NO_COMMON_DATA}`, "200"],
    [false, [], `403 ${NO_COMMON_DATA}`, `403 ${APP_NOT_ALLOWED}`],
  ] as const)(
    "common data %s and the apps %j: %s on Drive's channel, %s on the app's",
    async (holds, apps, drive, app) => {
      cloud.pool.setCommonData(FAKE_CLOUD_ACCOUNT.email, holds);
      cloud.setAccountApps(apps);
      expect(await ask("POST", "starkeep-drive/sync/exchange")).toBe(drive);
      expect(await ask("POST", "planner/sync/exchange")).toBe(app);
      expect(await ask("GET", "starkeep-drive/deployment/settings")).toBe("200");
      expect(await account()).toEqual({ status: 200, body: { commonData: holds, apps } });
    },
  );

  it("names no app that the cloud does not hold", async () => {
    cloud.setAccountApps(["gone", "planner"]);
    expect((await account()).body).toMatchObject({ apps: ["planner"] });
  });

  it("serves computers for common data alone as an older cloud", async () => {
    cloud.platform.computersNeedCommonData = true;
    cloud.setAccountApps(["planner"]);
    cloud.pool.setCommonData(FAKE_CLOUD_ACCOUNT.email, false);
    for (const [method, path] of [
      ["POST", "planner/sync/exchange"],
      ["GET", "starkeep-drive/deployment/settings"],
    ] as const) {
      expect(await ask(method, path)).toBe(`403 ${NO_COMMON_DATA}`);
    }
    expect((await account()).status).toBe(404);
  });
});
