/**
 * What a signed-in computer of an account without common data gets from the
 * cloud, and what a changed program on it tries (STA-634).
 *
 * The property: the computer gets no file, record, name or count of common data
 * by any route. `every-route.test.ts` asks for every route. This suite holds the
 * exact answers of the three requests that ask about the account and of no app,
 * and each way to misuse a record that the cloud trusts: the token, the stored
 * list of apps, the channel and the key of a file.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { GetParameterCommand, ParameterNotFound, SSMClient } from "@aws-sdk/client-ssm";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { S3Client } from "@aws-sdk/client-s3";
import {
  ACCOUNT_APPS_UNAVAILABLE,
  DEVICE_ACCOUNT_ROUTE,
  NO_COMMON_DATA,
  verifyNoticeTicket,
  type PushTicketResponse,
} from "@starkeep/protocol-primitives";
import type { APIGatewayEvent, LambdaContext } from "../src/handler-utils.js";
import { __resetAccountAppsForTests } from "../src/account-apps.js";
import { ACCOUNT_APPS, FakeDsql, onlyApps } from "./fake-dsql.js";
import { PUSH_ENV } from "./notice-harness.js";
import { SYNC_HEADERS } from "./sync-headers.js";
import { installUserTokenFixture, mintTestUserToken } from "./user-token.js";

const DRIVE = "starkeep-drive";
const DEVICE_CLIENT = "test-device-client";
const context: LambdaContext = {
  invokedFunctionArn: "arn:aws:lambda:us-east-1:123456789012:function:teststack-cds",
};
const ssmMock = mockClient(SSMClient);
const stsMock = mockClient(STSClient);
const s3Mock = mockClient(S3Client);
const ALL_APPS = [{ all_apps: true, app_id: null }];
const APP_NAME = /^select "name" from "platform"\."app_registry"/;
const CLOUD_APPS = /^select "app_id" from "platform"\."app_registry"/;

/** The apps that the cloud holds. */
const installed = [DRIVE, "planner", "dice", "photos"];

let handler: (typeof import("../src/api-handler.js"))["handler"];
let setDbFactory: (typeof import("../src/api-handler.js"))["__setDatabaseClientFactoryForTests"];
let db: FakeDsql;
let people = 0;
let person = "";

/** The stored choice of the account's apps. */
function choose(rows: Record<string, unknown>[] | (() => never)): void {
  db = new FakeDsql()
    .on(ACCOUNT_APPS, rows)
    .on(APP_NAME, ({ values }) => [{ name: `The app ${String(values[0])}` }])
    .on(CLOUD_APPS, ({ values }) =>
      installed.filter((id) => values.includes(id)).map((app_id) => ({ app_id })),
    )
    .otherwise(/./, []);
  setDbFactory(db);
}

const unreadable = () => {
  throw new Error("too many connections");
};

/** A token of the device client, for an account in no group. */
const token = (over: Record<string, unknown> = {}) =>
  mintTestUserToken({ aud: DEVICE_CLIENT, sub: person, "cognito:groups": [], ...over });

async function ask(
  method: string,
  path: string,
  { body, idToken }: { body?: unknown; idToken?: string | null } = {},
) {
  const presented = idToken === undefined ? await token() : idToken;
  const res = await handler(
    {
      rawPath: path,
      requestContext: { http: { method } },
      headers: {
        ...SYNC_HEADERS,
        ...(presented === null ? {} : { "X-Starkeep-User-Token": presented }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    } as APIGatewayEvent,
    context,
  );
  return {
    status: res.statusCode,
    body: (res.body ? JSON.parse(res.body) : {}) as Record<string, unknown>,
  };
}

const onDrive = (path: string) => `/apps/${DRIVE}${path}`;
type Options = Parameters<typeof ask>[2];
const settings = (o?: Options) => ask("GET", onDrive("/deployment/settings"), o);
const account = (o?: Options) => ask("GET", onDrive(DEVICE_ACCOUNT_ROUTE), o);
const ticket = (channels: unknown, o?: Options) =>
  ask("POST", onDrive("/push/ticket"), { body: { channels }, ...o });
const channelsOf = async (channels: unknown, o?: Options) => {
  const res = await ticket(channels, o);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const answer = res.body as unknown as PushTicketResponse;
  // The signed ticket counts, and not the list beside it.
  const check = verifyNoticeTicket(answer.ticket, PUSH_ENV.STARKEEP_PUSH_TICKET_KEY, {
    nowSeconds: Math.floor(Date.now() / 1000),
    prefix: "teststack",
  });
  if (!check.ok) throw new Error("the ticket does not verify");
  expect(check.payload.ch).toEqual(answer.channels);
  expect(check.payload.lib).toBe(person);
  return answer.channels;
};

beforeAll(async () => {
  Object.assign(process.env, {
    STACK_PREFIX: "teststack",
    AURORA_ENDPOINT: "fake.test",
    S3_BUCKET: "fake-bucket",
    HMAC_CACHE_TTL_MS: "0",
    ...PUSH_ENV,
  });
  for (const method of ["error", "warn", "log"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  await installUserTokenFixture();
  process.env.STARKEEP_DEVICE_USER_POOL_CLIENT_ID = DEVICE_CLIENT;
  ({ handler, __setDatabaseClientFactoryForTests: setDbFactory } =
    await import("../src/api-handler.js"));
});

beforeEach(() => {
  person = `person-${++people}`;
  __resetAccountAppsForTests();
  choose(onlyApps("planner"));
  for (const mock of [ssmMock, stsMock, s3Mock]) mock.reset();
  stsMock.on(AssumeRoleCommand).resolves({
    Credentials: {
      AccessKeyId: "AKIAFAKE",
      SecretAccessKey: "fake-secret",
      SessionToken: "fake-token",
      Expiration: new Date(Date.now() + 900_000),
    },
  });
  ssmMock.on(GetParameterCommand).callsFake(async ({ Name }: { Name: string }) => {
    const appId = Name.replace("/teststack/app-creds/", "");
    if (!installed.includes(appId)) throw new ParameterNotFound({ message: "", $metadata: {} });
    return { Parameter: { Value: JSON.stringify({ hmacSecret: `${appId}-secret` }) } };
  });
});

/** The three requests that ask about the account. */
const ABOUT_THE_ACCOUNT = [
  ["the settings", settings],
  ["a notice ticket", (o?: Options) => ticket(["planner"], o)],
  ["the account's rights", account],
] as const;

describe("what a computer without common data learns about its account (ACCESS-1131)", () => {
  it("gets the settings of the deployment and the offer of notices, field by field", async () => {
    const { status, body } = await settings();
    expect(status).toBe(200);
    expect(body).toEqual({
      settings: null,
      push: {
        v: 1,
        endpoint: PUSH_ENV.STARKEEP_PUSH_ENDPOINT,
        authorizer: PUSH_ENV.STARKEEP_PUSH_AUTHORIZER,
        topicPrefix: "starkeep/teststack",
      },
    });
    expect(db.log).toEqual([]);
  });

  it("gets a ticket with these fields and no other", async () => {
    const { status, body } = await ticket([DRIVE, "planner"]);
    expect(status).toBe(200);
    expect(Object.keys(body).sort()).toEqual(
      ["authorizer", "channels", "clientIdPrefix", "endpoint", "exp", "iat", "ticket"].sort(),
    );
    expect(body["channels"]).toEqual(["planner"]);
  });

  it("gets its rights with these fields and no other", async () => {
    expect(await account()).toEqual({
      status: 200,
      body: { commonData: false, apps: ["planner"] },
    });
  });

  it("opens no session of an app and reads no file with the three requests", async () => {
    for (const [, request] of ABOUT_THE_ACCOUNT) await request();
    const sessions = stsMock.commandCalls(AssumeRoleCommand).map(({ args }) => args[0].input);
    expect(sessions.filter((input) => input.Tags !== undefined)).toEqual([]);
    expect(s3Mock.calls()).toHaveLength(0);
    expect(db.log.filter((q) => !ACCOUNT_APPS.test(q.text) && !CLOUD_APPS.test(q.text))).toEqual(
      [],
    );
  });
});

describe("the account's rights", () => {
  const ofAccount = async (groups: string[]) =>
    (await account({ idToken: await token({ "cognito:groups": groups }) })).body;

  it("name common data and all apps for a member whom nobody limited", async () => {
    choose([]);
    expect(await ofAccount(["starkeep-users"])).toEqual({ commonData: true, apps: "all" });
    choose(ALL_APPS);
    expect(await ofAccount(["starkeep-users"])).toEqual({ commonData: true, apps: "all" });
  });

  it("name the stored choice also without common data, where all apps stand for none", async () => {
    choose(ALL_APPS);
    expect(await ofAccount(["starkeep-admins"])).toEqual({ commonData: false, apps: "all" });
    choose(onlyApps());
    expect(await ofAccount([])).toEqual({ commonData: false, apps: [] });
  });

  it("leave out Drive and an app that the cloud no longer holds", async () => {
    choose(onlyApps(DRIVE, "planner", "gone"));
    expect(await ofAccount([])).toEqual({ commonData: false, apps: ["planner"] });
    choose(onlyApps("gone"));
    expect(await ofAccount([])).toEqual({ commonData: false, apps: [] });
  });

  it("follow a choice of a moment ago", async () => {
    expect(await ofAccount([])).toMatchObject({ apps: ["planner"] });
    choose(onlyApps("dice"));
    expect(await ofAccount([])).toMatchObject({ apps: ["dice"] });
  });
});

describe("a token that a changed program presents", () => {
  it.each(ABOUT_THE_ACCOUNT)("opens %s only when it is valid", async (_name, request) => {
    const bad = {
      missing: null,
      expired: await token({ exp: Math.floor(Date.now() / 1000) - 10 }),
      "of another client": await token({ aud: "some-other-client" }),
      "of another pool": await token({
        iss: "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_OTHER",
      }),
      "an access token": await token({ token_use: "access" }),
    };
    for (const [name, idToken] of Object.entries(bad)) {
      expect((await request({ idToken })).status, name).toBe(401);
    }
    expect(db.log).toEqual([]);
  });

  it.each([
    ["no groups", undefined],
    ["a group in another spelling", ["Starkeep-Users"]],
    ["a group with a space", ["starkeep-users "]],
    ["the groups as one text", "starkeep-users"],
    ["the group inside another list", [["starkeep-users"]]],
    ["the admin's group alone", ["starkeep-admins"]],
  ])("holds no common data with %s", async (_name, groups) => {
    const idToken = await token({ "cognito:groups": groups });
    expect((await settings({ idToken })).status).toBe(200);
    expect(await channelsOf([DRIVE, "planner"], { idToken })).toEqual(["planner"]);
    expect((await account({ idToken })).body).toEqual({ commonData: false, apps: ["planner"] });
    const exchange = await ask("POST", onDrive("/sync/exchange"), { idToken, body: {} });
    expect(exchange).toMatchObject({ status: 403, body: { code: NO_COMMON_DATA } });
  });
});

describe("the stored list of apps", () => {
  it("is never taken for empty while nobody can read it", async () => {
    choose(unreadable);
    const answer = { status: 503, body: { code: ACCOUNT_APPS_UNAVAILABLE } };
    expect(await account()).toMatchObject(answer);
    expect(await ticket(["planner"])).toMatchObject(answer);
    expect(await ask("POST", "/apps/planner/sync/exchange", { body: {} })).toMatchObject(answer);
    // The settings name no app.
    expect((await settings()).status).toBe(200);
  });

  it("answers 503 for a row that holds no choice", async () => {
    for (const all_apps of [null, undefined, "false", 0]) {
      choose([{ all_apps, app_id: "planner" }]);
      expect((await account()).status, String(all_apps)).toBe(503);
      expect((await ticket(["planner"])).status, String(all_apps)).toBe(503);
    }
  });

  it("answers 503 when the cloud cannot tell which of the apps it holds", async () => {
    db = new FakeDsql().on(ACCOUNT_APPS, onlyApps("planner")).on(CLOUD_APPS, unreadable);
    setDbFactory(db);
    expect(await account()).toMatchObject({
      status: 503,
      body: { code: ACCOUNT_APPS_UNAVAILABLE },
    });
  });

  it("is read again before the refusal of an app that an admin gave a moment ago", async () => {
    choose(onlyApps("dice"));
    expect((await ask("POST", "/apps/planner/sync/exchange", { body: {} })).status).toBe(403);
    choose(onlyApps("planner"));
    const again = await ask("GET", `/apps/planner/files/apps/planner/${person}/x/a/stat`);
    // Past the door: the key itself has the wrong form.
    expect(again).toMatchObject({ status: 400, body: { error: "Invalid app-syncable key" } });
  });
});

// The code APP_NOT_ALLOWED ends the computer's copy of an app's shared entries with
// the changes that wait. An admin who clears "Common data" and chooses the apps in a
// second step must not cause that in between.
describe("the answer to a computer between two steps of an admin (ACCESS-1149)", () => {
  const exchange = (body: unknown = {}, idToken?: string) =>
    ask("POST", "/apps/planner/sync/exchange", { body, ...(idToken ? { idToken } : {}) });

  it.each([
    ["all apps", ALL_APPS],
    ["no stored choice", []],
  ])("names the missing common data while the choice is %s", async (_name, rows) => {
    choose(rows);
    const refusal = { status: 403, body: { code: NO_COMMON_DATA } };
    expect(await exchange()).toMatchObject(refusal);
    expect(await ask("POST", "/apps/planner/push/ticket", { body: {} })).toMatchObject(refusal);
    expect(await channelsOf(["planner"])).toEqual([]);
  });

  it("names the app once an admin saved a list without it", async () => {
    for (const rows of [onlyApps("dice"), onlyApps()]) {
      choose(rows);
      expect(await exchange()).toMatchObject({ status: 403, body: { code: "APP_NOT_ALLOWED" } });
    }
  });

  it("follows the choice of this moment, also from a token of before", async () => {
    choose(ALL_APPS);
    const before = await token({ "cognito:groups": ["starkeep-users"] });
    expect((await ask("GET", "/apps/planner/files/x/stat", { idToken: before })).status).toBe(400);
    // The token of before the admin ticked "Common data" again is no reason to end the copy.
    expect(await exchange()).toMatchObject({ body: { code: NO_COMMON_DATA } });
    choose(onlyApps("dice"));
    expect(await exchange()).toMatchObject({ body: { code: "APP_NOT_ALLOWED" } });
    choose(onlyApps("planner"));
    expect((await ask("GET", "/apps/planner/files/x/stat")).status).toBe(400);
  });
});

describe("the channels that a changed program names", () => {
  it("get into a ticket by each channel's own question (ACCESS-531)", async () => {
    expect(await channelsOf([DRIVE, "planner", "dice", "unknown"])).toEqual(["planner"]);
    expect(await channelsOf(["planner", "planner", "planner"])).toEqual(["planner"]);
    expect(
      await channelsOf(["Starkeep-Drive", "starkeep-drive ", "starkeep-drive/rows", "Planner"]),
    ).toEqual([]);
    expect(await channelsOf([DRIVE])).toEqual([]);
    expect(await channelsOf([])).toEqual([]);
  });

  it("get Drive's back with common data", async () => {
    const idToken = await token({ "cognito:groups": ["starkeep-users"] });
    expect(await channelsOf([DRIVE, "planner", "dice"], { idToken })).toEqual([DRIVE, "planner"]);
  });

  it("answer about the account on Drive's channel in its exact spelling alone", async () => {
    for (const channel of ["Starkeep-Drive", "starkeep-drive%20", "starkeep-drive/", "unknown"]) {
      for (const route of ["/deployment/settings", DEVICE_ACCOUNT_ROUTE]) {
        const { status } = await ask("GET", `/apps/${channel}${route}`);
        expect([401, 403, 404], `${channel}${route}`).toContain(status);
      }
    }
    for (const route of [`${DEVICE_ACCOUNT_ROUTE}/`, `/${DEVICE_ACCOUNT_ROUTE}`, "/Account"]) {
      expect((await ask("GET", onDrive(route))).status, route).toBe(403);
    }
    for (const method of ["POST", "PUT", "DELETE", "HEAD"]) {
      expect((await ask(method, onDrive(DEVICE_ACCOUNT_ROUTE))).status, method).toBe(403);
    }
  });

  it("answer nothing about the account on the app's own channel", async () => {
    expect((await ask("GET", "/apps/planner/deployment/settings")).status).toBe(404);
    expect(await ask("GET", `/apps/planner${DEVICE_ACCOUNT_ROUTE}`)).toMatchObject({
      status: 403,
      body: { code: NO_COMMON_DATA },
    });
  });
});

describe("a key of common data that a changed program names on an app's channel (ACCESS-1131)", () => {
  const HASH = "ab".repeat(32);
  const refusal = {
    status: 403,
    body: { error: "This account has no common data on this cloud", code: NO_COMMON_DATA },
  };
  const keys = () => [
    `common-data/${person}/image/ab/${HASH}`,
    `common-data/somebody-else/image/ab/${HASH}`,
    "common-data/",
  ];

  it("gets one answer in each spelling, whether the cloud holds the file or not", async () => {
    for (const key of keys()) {
      for (const spelled of [key, encodeURIComponent(key)]) {
        for (const leaf of ["presign", "stat"]) {
          const res = await ask("GET", `/apps/planner/files/${spelled}/${leaf}`);
          expect(res, `${spelled}/${leaf}`).toEqual(refusal);
        }
        const head = await ask("HEAD", `/apps/planner/files/${spelled}`);
        expect(head, spelled).toEqual({ status: 403, body: {} });
      }
      for (const route of [
        "/files/presign",
        "/files/multipart/presign",
        "/files/multipart/complete",
      ]) {
        const res = await ask("POST", `/apps/planner${route}`, { body: { key } });
        expect(res, `${route} ${key}`).toEqual(refusal);
      }
    }
    expect(s3Mock.calls()).toHaveLength(0);
  });

  it("opens nothing in a spelling that only looks like one", async () => {
    const key = keys()[0]!;
    for (const odd of [
      `/${key}`,
      key.replace("/", "//"),
      key.replace("common-data", "Common-Data"),
      `./${key}`,
      `x/../${key}`,
      `apps/planner/${person}/syncable/../../../../${key}`,
      encodeURIComponent(encodeURIComponent(key)),
    ]) {
      for (const leaf of ["presign", "stat"]) {
        const { status } = await ask("GET", `/apps/planner/files/${odd}/${leaf}`);
        expect([400, 403], `${odd}/${leaf}`).toContain(status);
      }
    }
    expect(s3Mock.calls()).toHaveLength(0);
  });

  it("is refused in a pushed row of the app's file list", async () => {
    const res = await ask("POST", "/apps/planner/sync/exchange", {
      body: {
        watermarks: {},
        appSyncableRows: [
          {
            appId: "planner",
            table: "_starkeep_sync_records",
            op: "insert",
            timestamp: { wallTime: 1, counter: 0, nodeId: "desk" },
            row: { id: `apps/planner/${person}/syncable/a`, object_storage_key: keys()[0] },
          },
        ],
      },
    });
    expect(res).toEqual(refusal);
  });
});
