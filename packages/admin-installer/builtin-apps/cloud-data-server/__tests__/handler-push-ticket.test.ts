/**
 * The notice ticket route on the device branch, and the settings' `push`
 * block (STA-353).
 *
 * A signed-in computer asks `POST /apps/starkeep-drive/push/ticket` with the
 * channels it syncs. The ticket names the requested channels that the device
 * branch's own per-channel check admits for a sync exchange (R18), and never
 * outlives the presented token (R19).
 *
 * Same harness convention as `handler-device-token.test.ts`: SSM and STS are
 * mocked, and AURORA_ENDPOINT points nowhere, so a route that reached the
 * database answers 500.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, GetParameterCommand, ParameterNotFound } from "@aws-sdk/client-ssm";
import { STSClient, AssumeRoleCommand } from "@aws-sdk/client-sts";
import {
  ACCOUNT_APPS_UNAVAILABLE,
  ACCOUNT_APPS_UNAVAILABLE_MESSAGE,
  DRIVE_CHANNEL_ID,
  MAX_TICKET_CHANNELS,
  noticeClientIdPrefix,
  verifyNoticeTicket,
  type PushTicketResponse,
} from "@starkeep/protocol-primitives";
import { signRequest } from "@starkeep/app-client";
import type { APIGatewayEvent, LambdaContext } from "../src/handler-utils.js";
import { installUserTokenFixture, mintTestUserToken } from "./user-token.js";
import { SYNC_HEADERS } from "./sync-headers.js";
import { ACCOUNT_APPS, FakeDsql, onlyApps } from "./fake-dsql.js";
import { ACCOUNT_APPS_WAIT_MS, __resetAccountAppsForTests } from "../src/account-apps.js";

const ssmMock = mockClient(SSMClient);
const stsMock = mockClient(STSClient);
const context: LambdaContext = {
  invokedFunctionArn: "arn:aws:lambda:us-east-1:123456789012:function:teststack-cds",
};
const DEVICE_CLIENT_ID = "test-device-client";
const SUB = "6b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8";
const KEY = "ticket-key";
const ENDPOINT = "a1b2c3-ats.iot.us-east-1.amazonaws.com";
/** Apps registered in the cloud: one with compute, one registered for its mobile surface alone. */
let installed: string[];

let handler: (typeof import("../src/api-handler.js"))["handler"];
let setDbFactory: (typeof import("../src/api-handler.js"))["__setDatabaseClientFactoryForTests"];
let db: FakeDsql;

function deviceToken(over: Record<string, unknown> = {}): Promise<string> {
  return mintTestUserToken({
    aud: DEVICE_CLIENT_ID,
    sub: SUB,
    "cognito:groups": ["starkeep-users"],
    ...over,
  });
}

function event(args: {
  method?: string;
  path?: string;
  token?: string;
  body?: string;
}): APIGatewayEvent {
  return {
    rawPath: args.path ?? "/apps/starkeep-drive/push/ticket",
    requestContext: { http: { method: args.method ?? "POST" } },
    headers: {
      ...SYNC_HEADERS,
      ...(args.token !== undefined ? { "X-Starkeep-User-Token": args.token } : {}),
    },
    ...(args.body !== undefined ? { body: args.body } : {}),
  };
}

async function ticketFor(channels: unknown, token?: string) {
  return handler(
    event({ token: token ?? (await deviceToken()), body: JSON.stringify({ channels }) }),
    context,
  );
}

function errorOf(res: { body: string }): string {
  return (JSON.parse(res.body) as { error: string }).error;
}

const PUSH_ENV = {
  STARKEEP_PUSH_ENDPOINT: ENDPOINT,
  STARKEEP_PUSH_AUTHORIZER: "teststack-push",
  STARKEEP_PUSH_TICKET_KEY: KEY,
};

beforeAll(async () => {
  process.env.STACK_PREFIX = "teststack";
  process.env.STARKEEP_STACK_PREFIX = "teststack";
  process.env.AURORA_ENDPOINT = "aurora.invalid";
  process.env.S3_BUCKET = "fake-bucket";
  process.env.HMAC_CACHE_TTL_MS = "0";
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await installUserTokenFixture();
  process.env.STARKEEP_DEVICE_USER_POOL_CLIENT_ID = DEVICE_CLIENT_ID;
  ({ handler, __setDatabaseClientFactoryForTests: setDbFactory } =
    await import("../src/api-handler.js"));
});

beforeEach(() => {
  db = new FakeDsql();
  setDbFactory(db);
  __resetAccountAppsForTests();
  Object.assign(process.env, PUSH_ENV);
  delete process.env.STARKEEP_PUSH_TICKET_SECONDS;
  installed = ["starkeep-drive", "photos", "notes-mobile"];
  ssmMock.reset();
  stsMock.reset();
  stsMock.on(AssumeRoleCommand).resolves({
    Credentials: {
      AccessKeyId: "AKIAFAKE",
      SecretAccessKey: "fake-secret",
      SessionToken: "fake-token",
      Expiration: new Date(Date.now() + 900_000),
    },
  });
  ssmMock.on(GetParameterCommand).callsFake(async (input: { Name: string }) => {
    const appId = input.Name.replace("/teststack/app-creds/", "");
    if (input.Name.startsWith("/teststack/app-creds/") && installed.includes(appId)) {
      return { Parameter: { Value: JSON.stringify({ hmacSecret: `${appId}-secret` }) } };
    }
    throw new ParameterNotFound({ message: "not found", $metadata: {} });
  });
});

afterEach(() => {
  for (const name of Object.keys(PUSH_ENV)) delete process.env[name];
});

describe("a computer's notice ticket (ACCESS-411)", () => {
  it("names Drive, an app with compute and a mobile-only app, of the member's own library", async () => {
    const res = await ticketFor([DRIVE_CHANNEL_ID, "photos", "notes-mobile"]);
    expect(res.statusCode, res.body).toBe(200);
    const answer = JSON.parse(res.body) as PushTicketResponse;
    expect(answer).toMatchObject({
      channels: [DRIVE_CHANNEL_ID, "photos", "notes-mobile"],
      endpoint: ENDPOINT,
      authorizer: "teststack-push",
      clientIdPrefix: noticeClientIdPrefix("teststack", SUB),
    });
    const check = verifyNoticeTicket(answer.ticket, KEY, {
      nowSeconds: Math.floor(Date.now() / 1000),
      prefix: "teststack",
    });
    expect(check).toEqual({
      ok: true,
      payload: {
        v: 1,
        p: "teststack",
        lib: SUB,
        ch: [DRIVE_CHANNEL_ID, "photos", "notes-mobile"],
        cid: noticeClientIdPrefix("teststack", SUB),
        exp: answer.exp,
      },
    });
  });

  it("names no channel the computer did not ask for", async () => {
    const res = await ticketFor([DRIVE_CHANNEL_ID]);
    expect((JSON.parse(res.body) as PushTicketResponse).channels).toEqual([DRIVE_CHANNEL_ID]);
  });

  it("leaves out an app the cloud does not hold, and an id no topic can carry, without refusing", async () => {
    const res = await ticketFor([DRIVE_CHANNEL_ID, "not-installed", "a/b", "#", 7, "photos"]);
    expect(res.statusCode, res.body).toBe(200);
    expect((JSON.parse(res.body) as PushTicketResponse).channels).toEqual([
      DRIVE_CHANNEL_ID,
      "photos",
    ]);
  });

  it("names each channel once and at most 49, in the computer's order", async () => {
    installed = ["starkeep-drive", ...Array.from({ length: 60 }, (_, i) => `app${i}`)];
    const asked = [DRIVE_CHANNEL_ID, DRIVE_CHANNEL_ID, ...installed.slice(1)];
    const res = await ticketFor(asked);
    const { channels } = JSON.parse(res.body) as PushTicketResponse;
    expect(channels).toHaveLength(MAX_TICKET_CHANNELS);
    expect(channels).toEqual(installed.slice(0, MAX_TICKET_CHANNELS));
  });

  it("checks at most 49 of the requested channels, however many the body names", async () => {
    const asked = [DRIVE_CHANNEL_ID, ...Array.from({ length: 500 }, (_, i) => `ghost${i}`)];
    const res = await ticketFor(asked);
    expect(res.statusCode, res.body).toBe(200);
    expect((JSON.parse(res.body) as PushTicketResponse).channels).toEqual([DRIVE_CHANNEL_ID]);
    const credentialReads = ssmMock
      .commandCalls(GetParameterCommand)
      .filter((call) => String(call.args[0].input.Name).startsWith("/teststack/app-creds/"));
    // The gate's own check of the path's app, then one per checked channel.
    expect(credentialReads.length).toBeLessThanOrEqual(1 + MAX_TICKET_CHANNELS);
  });

  it("refuses a body without a channel list", async () => {
    const token = await deviceToken();
    for (const body of [undefined, "not json", "{}", '{"channels":"photos"}']) {
      const res = await handler(event({ token, body }), context);
      expect(res.statusCode, String(body)).toBe(400);
    }
  });
});

describe("the ticket's life (ACCESS-419)", () => {
  it("lasts fifteen minutes", async () => {
    const now = Math.floor(Date.now() / 1000);
    const { exp } = JSON.parse((await ticketFor([DRIVE_CHANNEL_ID])).body) as PushTicketResponse;
    expect(exp - now).toBeGreaterThanOrEqual(899);
    expect(exp - now).toBeLessThanOrEqual(901);
  });

  it("names its issue time by the cloud's clock beside its end", async () => {
    const before = Math.floor(Date.now() / 1000);
    const { iat, exp } = JSON.parse(
      (await ticketFor([DRIVE_CHANNEL_ID])).body,
    ) as PushTicketResponse;
    expect(iat).toBeGreaterThanOrEqual(before);
    expect(iat).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    expect(exp - iat).toBe(900);
  });

  it("never outlives the token it came from", async () => {
    const tokenExp = Math.floor(Date.now() / 1000) + 600;
    const res = await ticketFor([DRIVE_CHANNEL_ID], await deviceToken({ exp: tokenExp }));
    expect((JSON.parse(res.body) as PushTicketResponse).exp).toBe(tokenExp);
  });

  it("is refused when the token ends in under five minutes, so the computer refreshes first", async () => {
    const tokenExp = Math.floor(Date.now() / 1000) + 200;
    const res = await ticketFor([DRIVE_CHANNEL_ID], await deviceToken({ exp: tokenExp }));
    expect(res.statusCode).toBe(401);
  });

  it("follows a shorter life the deployment sets, down to five minutes", async () => {
    const now = Math.floor(Date.now() / 1000);
    process.env.STARKEEP_PUSH_TICKET_SECONDS = "360";
    let { exp } = JSON.parse((await ticketFor([DRIVE_CHANNEL_ID])).body) as PushTicketResponse;
    expect(exp - now).toBeGreaterThanOrEqual(359);
    expect(exp - now).toBeLessThanOrEqual(361);
    process.env.STARKEEP_PUSH_TICKET_SECONDS = "20";
    ({ exp } = JSON.parse((await ticketFor([DRIVE_CHANNEL_ID])).body) as PushTicketResponse);
    expect(exp - now).toBeGreaterThanOrEqual(299);
    expect(exp - now).toBeLessThanOrEqual(301);
  });

  it("refuses an expired token, as the exchange does", async () => {
    const token = await deviceToken({ exp: Math.floor(Date.now() / 1000) - 10 });
    const ticket = await ticketFor([DRIVE_CHANNEL_ID], token);
    const exchange = await handler(
      event({ path: "/apps/starkeep-drive/sync/exchange", token, body: "{}" }),
      context,
    );
    expect(ticket.statusCode).toBe(401);
    expect(exchange.statusCode).toBe(401);
    expect(errorOf(ticket)).toBe(errorOf(exchange));
  });
});

describe("a ticket for a refused request (ACCESS-414, computer)", () => {
  it("is refused under an app the cloud does not hold, as the exchange is", async () => {
    const token = await deviceToken();
    const ticket = await handler(
      event({
        path: "/apps/not-installed/push/ticket",
        token,
        body: JSON.stringify({ channels: ["not-installed"] }),
      }),
      context,
    );
    const exchange = await handler(
      event({ path: "/apps/not-installed/sync/exchange", token, body: "{}" }),
      context,
    );
    expect(ticket.statusCode).toBe(401);
    expect(errorOf(ticket)).toBe(errorOf(exchange));
  });

  it("is refused for a token from another client, as the exchange is", async () => {
    const token = await deviceToken({ aud: "some-other-client" });
    const ticket = await ticketFor([DRIVE_CHANNEL_ID], token);
    const exchange = await handler(
      event({ path: "/apps/starkeep-drive/sync/exchange", token, body: "{}" }),
      context,
    );
    expect(ticket.statusCode).toBe(exchange.statusCode);
    expect(errorOf(ticket)).toBe(errorOf(exchange));
  });
});

describe("a computer that loses an app's channel (ACCESS-421, computer)", () => {
  it("gets its next ticket without the app a cloud operator uninstalled", async () => {
    const asked = [DRIVE_CHANNEL_ID, "photos"];
    expect((JSON.parse((await ticketFor(asked)).body) as PushTicketResponse).channels).toEqual(
      asked,
    );
    installed = ["starkeep-drive", "notes-mobile"];
    expect((JSON.parse((await ticketFor(asked)).body) as PushTicketResponse).channels).toEqual([
      DRIVE_CHANNEL_ID,
    ]);
  });
});

describe("a cloud without notices", () => {
  it("answers the ticket route with 404", async () => {
    for (const name of Object.keys(PUSH_ENV)) delete process.env[name];
    const res = await ticketFor([DRIVE_CHANNEL_ID]);
    expect(res.statusCode).toBe(404);
  });

  it("offers no notices in the deployment's settings", async () => {
    for (const name of Object.keys(PUSH_ENV)) delete process.env[name];
    const res = await handler(
      event({
        method: "GET",
        path: "/apps/starkeep-drive/deployment/settings",
        token: await deviceToken(),
      }),
      context,
    );
    expect(JSON.parse(res.body)).toEqual({ settings: null });
  });
});

describe("a cloud with notices", () => {
  it("offers them in the deployment's settings, from its infrastructure", async () => {
    const res = await handler(
      event({
        method: "GET",
        path: "/apps/starkeep-drive/deployment/settings",
        token: await deviceToken(),
      }),
      context,
    );
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      settings: null,
      push: {
        v: 1,
        endpoint: ENDPOINT,
        authorizer: "teststack-push",
        topicPrefix: "starkeep/teststack",
      },
    });
  });

  it("answers 503 with a retry hint when SSM throttles the channel check", async () => {
    const token = await deviceToken();
    ssmMock.on(GetParameterCommand).callsFake(async (input: { Name: string }) => {
      if (input.Name === "/teststack/app-creds/starkeep-drive") {
        return { Parameter: { Value: JSON.stringify({ hmacSecret: "starkeep-drive-secret" }) } };
      }
      throw Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" });
    });
    const res = await ticketFor([DRIVE_CHANNEL_ID, "photos"], token);
    expect(res.statusCode).toBe(503);
    expect(res.headers?.["Retry-After"]).toBeDefined();
  });

  it("issues no ticket to a cloud app's own server", async () => {
    const body = JSON.stringify({ channels: [DRIVE_CHANNEL_ID] });
    const headers = signRequest({
      appId: "photos",
      hmacSecret: "photos-secret",
      method: "POST",
      path: "/push/ticket",
      body,
    });
    const res = await handler(
      {
        rawPath: "/apps/photos/push/ticket",
        requestContext: { http: { method: "POST" } },
        headers: { ...headers, "X-Starkeep-User-Token": await mintTestUserToken() },
        body,
      },
      context,
    );
    expect(res.statusCode).toBe(403);
    expect(errorOf(res)).toMatch(/devices/);
  });
});

// ACCESS-275. The computer syncs every channel that its ticket leaves out by its timer.
describe("the apps that a computer's member may use", () => {
  const ASKED = [DRIVE_CHANNEL_ID, "photos", "notes-mobile"];
  const channelsOf = (res: { statusCode: number; body: string }) => {
    expect(res.statusCode).toBe(200);
    return (JSON.parse(res.body) as PushTicketResponse).channels;
  };
  const expectUnavailable = (res: { statusCode: number; body: string }) => {
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body)).toEqual({
      error: ACCOUNT_APPS_UNAVAILABLE_MESSAGE,
      code: ACCOUNT_APPS_UNAVAILABLE,
    });
  };

  it("leaves out the channel of an app whose exchange it refuses", async () => {
    db.on(ACCOUNT_APPS, onlyApps("notes-mobile")).on(/"app_registry"/, [{ name: "Photos" }]);
    const token = await deviceToken();
    const sync = await handler(
      event({ path: "/apps/photos/sync/exchange", token, body: "{}" }),
      context,
    );
    expect(sync.statusCode).toBe(403);
    expect(channelsOf(await ticketFor(ASKED, token))).toEqual([DRIVE_CHANNEL_ID, "notes-mobile"]);
  });

  it("names every installed app of a member whom nobody limited, after one read", async () => {
    expect(channelsOf(await ticketFor(ASKED))).toEqual(ASKED);
    expect(db.calls(ACCOUNT_APPS)).toHaveLength(1);
  });

  it("leaves Drive's channel and each app without a tick out for a member without common data (ACCESS-531)", async () => {
    db.on(ACCOUNT_APPS, onlyApps("photos"));
    const token = await deviceToken({ "cognito:groups": ["other"] });
    expect(channelsOf(await ticketFor([...ASKED, "not-installed"], token))).toEqual(["photos"]);
  });

  it("names no channel for an account that never had common data and has no chosen app (ACCESS-1150)", async () => {
    const token = await deviceToken({ "cognito:groups": [] });
    let rows: Record<string, unknown>[] = [];
    db.on(ACCOUNT_APPS, () => rows);
    // No stored choice, an empty list and "All apps".
    for (rows of [[], onlyApps(), [{ all_apps: true, app_id: null }]]) {
      __resetAccountAppsForTests();
      expect(channelsOf(await ticketFor(ASKED, token))).toEqual([]);
    }
  });

  /** The channels of a ticket before the member loses common data, and of the next one after it. */
  const beforeAndAfter = async (rows: Record<string, unknown>[]) => {
    db.on(ACCOUNT_APPS, rows);
    const first = await ticketFor(ASKED);
    const { iat, exp } = JSON.parse(first.body) as PushTicketResponse;
    expect(exp - iat).toBeLessThanOrEqual(15 * 60);
    const token = await deviceToken({ "cognito:groups": [] });
    return [channelsOf(first), channelsOf(await ticketFor(ASKED, token))];
  };

  it("leaves common data out of the next ticket after the member loses it, and keeps the chosen apps (ACCESS-419)", async () => {
    expect(await beforeAndAfter(onlyApps("photos"))).toEqual([
      [DRIVE_CHANNEL_ID, "photos"],
      ["photos"],
    ]);
  });

  it.each([
    ["an empty list", onlyApps(), [DRIVE_CHANNEL_ID]],
    ["all apps", [{ all_apps: true, app_id: null }], ASKED],
  ])(
    "names no channel after a member without a chosen app loses common data (ACCESS-1150): %s",
    async (_name, rows, before) => {
      expect(await beforeAndAfter(rows)).toEqual([before, []]);
    },
  );

  it("names Drive's channel for a member with no apps", async () => {
    db.on(ACCOUNT_APPS, onlyApps());
    expect(channelsOf(await ticketFor(["photos", DRIVE_CHANNEL_ID]))).toEqual([DRIVE_CHANNEL_ID]);
  });

  it("is asked to try again while the cloud cannot check, as a phone app and a browser copy are", async () => {
    let broken = true;
    db.on(ACCOUNT_APPS, () => {
      if (broken) throw new Error("too many connections");
      return [];
    });
    expectUnavailable(await ticketFor([DRIVE_CHANNEL_ID, "photos", "notes-mobile"]));
    expect(db.calls(ACCOUNT_APPS)).toHaveLength(1);
    // Drive's channel needs no check.
    expect(channelsOf(await ticketFor([DRIVE_CHANNEL_ID]))).toEqual([DRIVE_CHANNEL_ID]);
    broken = false;
    expect(channelsOf(await ticketFor(ASKED))).toEqual(ASKED);
  });

  it("waits a few seconds at most for a database that does not answer, and closes the late connection", async () => {
    const token = await deviceToken();
    let connect!: () => void;
    let ended = 0;
    setDbFactory({
      createClient: () =>
        new Promise((resolve) => {
          connect = () =>
            resolve({
              query: async () => ({ rows: [] }),
              end: async () => void (ended += 1),
            });
        }),
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = ticketFor(ASKED, token);
      await vi.waitFor(() => expect(connect).toBeDefined());
      await vi.advanceTimersByTimeAsync(ACCOUNT_APPS_WAIT_MS);
      expectUnavailable(await pending);
      expect(ended).toBe(0);
      connect();
      await vi.waitFor(() => expect(ended).toBe(1));
    } finally {
      vi.useRealTimers();
    }
  });
});
