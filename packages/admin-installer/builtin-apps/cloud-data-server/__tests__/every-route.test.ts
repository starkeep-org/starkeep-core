/**
 * Every route of the cloud data server that acts for a person, through every
 * door that reaches the route, as six accounts.
 *
 * - An **account** is one entry of `ACCOUNTS`: its groups, its stored apps and
 *   what each route under `/apps/<appId>` answers it, for a request for the app
 *   and for one for common data.
 * - A **door** is one way for a caller to prove who asks, such as the app's
 *   server or a phone.
 * - A **route** is one entry of `ROUTES`. It states whether it asks for the
 *   app or for common data, and names the condition of `handleEvent` that it
 *   covers. The last test reads the conditions from the
 *   source and fails for one that no entry names (APP-DEV-516).
 *
 * The outcome of each route for a member stays with the route's own suite.
 * Here a member's request only has to pass the admission.
 */
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import {
  GetParameterCommand,
  GetParametersByPathCommand,
  ParameterNotFound,
  PutParameterCommand,
  SSMClient,
} from "@aws-sdk/client-ssm";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { signRequest } from "@starkeep/app-client";
import { sharedTableInfo } from "@starkeep/common-data-api";
import * as protocol from "@starkeep/protocol-primitives";
import {
  __resetAccountAppsForTests,
  type AccountAppCheckOptions,
  type OpenPlatformClient,
} from "../src/account-apps.js";
import { __resetLibraryViewsForTests } from "../src/library-views.js";
import type { PlainRequest } from "../src/library-views.js";
import { holdsCommonData, type Caller } from "../src/request-scope.js";
import { delegationSigningKeyFromPem, sealRefreshToken } from "../src/delegation-tokens.js";
import { delegatedMayCall, jobMayCall } from "../src/delegation-policy.js";
import { genuinePhone, type PhoneProof } from "../src/genuine-phone.js";
import type { APIGatewayEvent, LambdaContext } from "../src/handler-utils.js";
import { hashCode } from "../src/oauth-authorize.js";
import { isSignInRoute, pkceChallenge } from "../src/sign-in-routes.js";
import {
  TEST_CERT_DIGEST,
  TEST_PACKAGE,
  testAuthority,
  type TestAuthority,
} from "./attestation-chain.js";
import { makeDelegationKeyPem } from "./delegation-key.js";
import { ACCOUNT_APPS, FakeDsql, onlyApps, type LoggedQuery } from "./fake-dsql.js";
import { PUSH_ENV } from "./notice-harness.js";
import { pathUses, type PathUse } from "./route-conditions.js";
import { SYNC_HEADERS } from "./sync-headers.js";
import { SIGN_IN_PARAMETER, signInPage } from "./sign-in-page.js";
import { installUserTokenFixture, mintTestUserToken } from "./user-token.js";
import { signTestToken } from "./test-scope.js";

const proofs = vi.hoisted((): PhoneProof[] => []);
vi.mock("../src/phone-proofs.js", () => ({ PHONE_PROOFS: proofs }));

/** Whether every door claims that its request asks for the app alone. */
const every_door_asks_for_the_app = vi.hoisted(() => ({ now: false }));
/** Whether the decision gives every request the scope of the set, whatever its address is. */
const every_door_reaches_the_set = vi.hoisted(() => ({ now: false }));
/** What the decision gives every request instead, whatever its address is (STA-625). */
const every_door_reaches = vi.hoisted(() => ({ now: null as Caller["reaches"] | null }));
vi.mock("../src/request-scope.js", async (original) => {
  const real = await original<typeof import("../src/request-scope.js")>();
  const admit = (caller: Caller, ...rest: [OpenPlatformClient, AccountAppCheckOptions?]) => {
    const wrong = {
      ...caller,
      ...(every_door_asks_for_the_app.now ? { asks: "app" as const } : {}),
      ...(every_door_reaches_the_set.now
        ? { asks: "app" as const, reaches: { kind: "set" as const, id: "set-everyone" } }
        : {}),
      ...(every_door_reaches.now ? { asks: "app" as const, reaches: every_door_reaches.now } : {}),
    };
    return real.admit(wrong, ...rest);
  };
  return { ...real, admit };
});

/** The request that a view passes on unchecked, as with no closed list of reads. */
const without_closed_list = vi.hoisted(() => ({ passes: null as PlainRequest | null }));
vi.mock("../src/library-views.js", async (original) => {
  const real = await original<typeof import("../src/library-views.js")>();
  const viewRead: typeof real.viewRead = (...args) =>
    without_closed_list.passes ? { kind: "records", query: {} } : real.viewRead(...args);
  const plainRequestOf: typeof real.plainRequestOf = (read) =>
    without_closed_list.passes ?? real.plainRequestOf(read);
  return { ...real, viewRead, plainRequestOf };
});

// ---------------------------------------------------------------------------
// The accounts
// ---------------------------------------------------------------------------

const APP = "planner";
const DRIVE = "starkeep-drive";

const NO_COMMON_DATA = "This account has no common data on this cloud";
const NOT_ALLOWED = "This account cannot use Planner on this cloud.";
const UNREADABLE = "The cloud could not check this account's apps. Try again.";

interface Refusal {
  status: number;
  body: { error: string; code?: string };
}

interface Account {
  groups: string[];
  /** The stored choice of apps, as the read of the account's apps answers it. */
  apps: () => Record<string, unknown>[];
  /** What a request under `/apps/<appId>` for the app answers, or null when it passes. */
  app: Refusal | null;
  /** The same for a request for common data. */
  commonData: Refusal | null;
}

const refuses = (status: number, error: string, code?: string): Refusal => ({
  status,
  body: { error, ...(code ? { code } : {}) },
});

const WITHOUT_COMMON_DATA = refuses(403, NO_COMMON_DATA, "NO_COMMON_DATA");
const WITHOUT_THE_APP = refuses(403, NOT_ALLOWED, "APP_NOT_ALLOWED");
const WITHOUT_AN_ANSWER = refuses(503, UNREADABLE, "ACCOUNT_APPS_UNAVAILABLE");

const ACCOUNTS = {
  member: { groups: ["starkeep-users"], apps: () => onlyApps(APP), app: null, commonData: null },
  "without common data": {
    groups: ["starkeep-admins"],
    // Nobody chose its apps, which means every app only with common data.
    apps: () => [],
    app: WITHOUT_THE_APP,
    commonData: WITHOUT_COMMON_DATA,
  },
  "without common data, with the app": {
    groups: [],
    apps: () => onlyApps(APP),
    app: null,
    commonData: WITHOUT_COMMON_DATA,
  },
  "without the app": {
    groups: ["starkeep-users"],
    apps: () => onlyApps("photos"),
    app: WITHOUT_THE_APP,
    commonData: WITHOUT_THE_APP,
  },
  // ACCESS-513: the account hears about common data, and the answer names no app.
  "without common data and the app": {
    groups: [],
    apps: () => onlyApps("photos"),
    app: WITHOUT_THE_APP,
    commonData: WITHOUT_COMMON_DATA,
  },
  "with an unreadable list": {
    groups: ["starkeep-users"],
    apps: () => {
      throw new Error("too many connections");
    },
    app: WITHOUT_AN_ANSWER,
    commonData: WITHOUT_AN_ANSWER,
  },
} satisfies Record<string, Account>;

type AccountName = keyof typeof ACCOUNTS;
const ACCOUNT_NAMES = Object.keys(ACCOUNTS) as AccountName[];

// ---------------------------------------------------------------------------
// The cloud around the handler
// ---------------------------------------------------------------------------

const COGNITO = "teststack.auth.us-east-1.amazoncognito.com";
const GATEWAY = "abc123.execute-api.us-east-1.amazonaws.com";
const ORIGIN_SECRET = "o".repeat(40);
const CLIENTS = { device: "device-client", mobile: "mobile-client", connectors: "connectors" };
const DAY_MS = 86_400_000;

const MANIFEST = JSON.stringify({
  infraRequirements: {
    offline: { replica: true },
    compute: {
      enabled: true,
      handlers: [{ name: "web", routes: [{ route: "ANY /mcp", auth: "delegated" }] }],
    },
    jobs: [{ name: "digest", handler: "web", mode: "read" }],
  },
});

const context: LambdaContext = {
  invokedFunctionArn: "arn:aws:lambda:us-east-1:123456789012:function:teststack-cds",
};
const ssmMock = mockClient(SSMClient);
const stsMock = mockClient(STSClient);
const s3Mock = mockClient(S3Client);
const signingKey = delegationSigningKeyFromPem(makeDelegationKeyPem().privateKeyPem);
let authority: TestAuthority;

/** The clock's first read: the highest cloud timestamp of the person's own rows. */
const CLOCK_READ = /^select "updated_at" from "common_data"\."node_watermarks_(records|labels)"/;

type HandlerModule = typeof import("../src/api-handler.js");
let mod: HandlerModule;
let db: FakeDsql;
/** Whose requests the current step sends, and the person's ID, new for each request. */
let account: Account;
let person = "";
let people = 0;
/** The one view of the step, by the values that its lookup asks with, or no view. */
let view: Record<string, string> | null = null;
/** SSM parameters beside the apps' secrets, by name. */
let parameters: Map<string, string>;

beforeAll(async () => {
  Object.assign(process.env, {
    STACK_PREFIX: "teststack",
    AURORA_ENDPOINT: "fake.test",
    S3_BUCKET: "fake-bucket",
    HMAC_CACHE_TTL_MS: "0",
    STARKEEP_ORIGIN_SECRET: ORIGIN_SECRET,
    STARKEEP_COGNITO_DOMAIN: COGNITO,
    CLOUDFRONT_SIGNING_PARAM: "/teststack/platform/cloudfront-signing",
    ...PUSH_ENV,
    ...(signInPage() ? { SIGN_IN_ADDRESS_PARAM: SIGN_IN_PARAMETER } : {}),
  });
  for (const method of ["error", "warn", "log"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  await installUserTokenFixture();
  process.env.STARKEEP_DEVICE_USER_POOL_CLIENT_ID = CLIENTS.device;
  process.env.STARKEEP_MOBILE_USER_POOL_CLIENT_ID = CLIENTS.mobile;
  process.env.STARKEEP_CONNECTORS_USER_POOL_CLIENT_ID = CLIENTS.connectors;
  authority = testAuthority();
  proofs.push(genuinePhone([authority.rootPem]));

  const withKeys = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    if (url === `https://${COGNITO}/oauth2/revoke`) return new Response("", { status: 200 });
    if (url !== `https://${COGNITO}/oauth2/token`) return withKeys(input, init);
    // Cognito answers for the client that asks: the sign-in, or the pages and
    // the check of the person behind a delegation.
    const aud = new URLSearchParams(String(init?.body)).get("client_id")!;
    return new Response(
      JSON.stringify({ id_token: await idToken(aud), refresh_token: "refresh", expires_in: 900 }),
      { status: 200 },
    );
  });

  mod = await import("../src/api-handler.js");
  mod.__setDelegationSigningKeyForTests(signingKey);
  mod.__setRevokedSerialsForTests(new Set());
});

beforeEach(() => {
  ssmMock.reset();
  s3Mock.reset();
  stsMock.reset();
  stsMock.on(AssumeRoleCommand).resolves({
    Credentials: {
      AccessKeyId: "AKIAFAKE",
      SecretAccessKey: "fake-secret",
      SessionToken: "fake-token",
      Expiration: new Date(Date.now() + 900_000),
    },
  });
  parameters = new Map([
    [
      "/teststack/platform/cloudfront-signing",
      JSON.stringify({ keyPairId: "K1", domain: "cloud.example.com", privateKey: "unused" }),
    ],
  ]);
  if (signInPage()) {
    parameters.set(SIGN_IN_PARAMETER, JSON.stringify({ signInHost: signInPage() }));
  }
  ssmMock.on(GetParameterCommand).callsFake(async ({ Name }: { Name: string }) => {
    const secret = /^\/teststack\/app-creds\/([a-z-]+)$/.exec(Name)?.[1];
    const value = secret
      ? JSON.stringify({ hmacSecret: `${secret}-secret` })
      : parameters.get(Name);
    if (value === undefined) throw new ParameterNotFound({ message: "none", $metadata: {} });
    return { Parameter: { Value: value } };
  });
  ssmMock.on(GetParametersByPathCommand).resolves({ Parameters: [] });
  ssmMock.on(PutParameterCommand).resolves({});
});

const VIEW_LOOKUP = /^select .* from "platform"\."library_views" as "v"/;

/** Start one request as `name`: a new person, and an empty log of what the request reaches. */
function actAs(name: AccountName): void {
  account = ACCOUNTS[name];
  person = `person-${++people}`;
  view = null;
  __resetAccountAppsForTests();
  __resetLibraryViewsForTests();
  stsMock.resetHistory();
  ssmMock.resetHistory();
  s3Mock.resetHistory();
  db = new FakeDsql()
    .on(/^select "a"\."user_id", "a"\."display_name"/, [])
    .on(ACCOUNT_APPS, () => account.apps())
    .on(CLOCK_READ, [])
    .on(/^select "app_id" from "platform"\."app_mobile_identities"/, [{ app_id: APP }])
    .on(/^select "name" from "platform"\."app_registry"/, [{ name: "Planner" }])
    .on(/"link"\."page" from "platform"\."app_registry"/, [
      {
        name: "Planner",
        web_app: true,
        manifest: JSON.stringify({ infraRequirements: { publicLinkPage: "index.html" } }),
        page: "<head><title>The app's page</title></head>",
      },
    ])
    .on(/from "platform"\."app_registry"/, [
      { app_id: APP, name: "Planner", manifest: MANIFEST, web_app: true },
    ])
    .on(/select .*"android_package".* from "platform"\."app_mobile_identities"/, [
      {
        app_id: APP,
        android_package: TEST_PACKAGE,
        android_cert_digests: JSON.stringify([TEST_CERT_DIGEST]),
      },
    ]);
  db.on(VIEW_LOOKUP, ({ values }) =>
    view && [view.id, view.viewer_user_id, APP].every((v) => values.includes(v)) ? [view] : [],
  )
    .on(/ "platform"\."library_views"/, [])
    .on(/^(BEGIN|COMMIT)$/, []);
  // The one shared table of the app, with one entry, and the names of people.
  db.on(/^select "shared_tables_json" from/, [{ shared_tables_json: SHARED_TABLES }])
    .on(/from \(select 1\) as "one" left join "app_data"\."planner___starkeep_set_tasks"/, [ENTRY])
    .on(/^(update|insert into) "app_data"\."planner___starkeep_set_tasks"/, [{ written: 1 }])
    .on(/"app_data"\."planner___starkeep_(set_tasks|node_watermarks)"/, []);
  // One file of the set, whose bytes have arrived.
  db.on(/^select "shared_files_enabled" from/, [{ shared_files_enabled: true }])
    .on(/^select "user_id", sum\(/, [{ user_id: "set-everyone", bytes: "7" }])
    .on(/^select "user_id", "id" from "app_data"\."planner___starkeep_shared_files"/, [])
    .on(/^(select|insert into|update) .*"app_data"\."planner___starkeep_shared_files"/, [
      { id: FILE_ID, mime_type: "image/png", size_bytes: "7", content_hash: FILE_HASH },
    ]);
  s3Mock.on(HeadObjectCommand).resolves({
    ContentLength: 7,
    ChecksumSHA256: Buffer.from(FILE_HASH, "hex").toString("base64"),
  });
  mod.__setDatabaseClientFactoryForTests(db);
}

const SHARED_TABLES = JSON.stringify([
  sharedTableInfo({
    name: "tasks",
    changeBy: "everyone",
    columns: [
      { name: "id", type: "text", notNull: true, primaryKey: true },
      { name: "title", type: "text", notNull: false, primaryKey: false },
    ],
  }),
]);
const ENTRY = {
  id: "1",
  title: "ours",
  created_by: "somebody",
  updated_at: protocol.serializeHLC({ wallTime: 1, counter: 0, nodeId: "cloud-a" }),
  node_id: "cloud-a",
  deleted_at: null,
  _starkeep_field_hlcs: null,
};

const idToken = (aud?: string) =>
  mintTestUserToken({
    sub: person,
    email_verified: true,
    "cognito:groups": account.groups,
    ...(aud ? { aud } : {}),
  });

async function send(event: {
  method: string;
  path: string;
  headers?: Record<string, string>;
  cookies?: string[];
  query?: Record<string, string>;
  body?: string;
}) {
  return await mod.handler(
    {
      rawPath: event.path,
      requestContext: { http: { method: event.method }, domainName: GATEWAY },
      headers: event.headers ?? {},
      ...(event.cookies ? { cookies: event.cookies } : {}),
      ...(event.query ? { queryStringParameters: event.query } : {}),
      ...(event.body !== undefined ? { body: event.body } : {}),
    } as APIGatewayEvent,
    context,
  );
}

/** The sessions that name the person, by the app whose role each one took. */
const sessionsOfPerson = () =>
  stsMock
    .commandCalls(AssumeRoleCommand)
    .map((call) => call.args[0].input)
    .filter((input) => input.Tags?.some((tag) => tag.Value === person))
    .map((input) => /teststack-app-(.+)-role$/.exec(input.RoleArn!)![1]!);

/** The parameters the request read or wrote, without the doors' own keys and the cloud's address. */
const parametersOfPerson = () =>
  ssmMock
    .calls()
    .map((call) => {
      const input = call.args[0].input as { Name?: string; Path?: string };
      return input.Name ?? input.Path ?? "";
    })
    .filter(
      (name) =>
        !/^\/teststack\/(app-creds\/([a-z-]+|_sign-in-address)|platform\/(mobile-keys\/\w+|cloudfront-signing))$/.test(
          name,
        ),
    );

/** The reads that every refusal may cost: the account's apps and the app's name. */
const DECIDING = [ACCOUNT_APPS, /^select "name" from "platform"\."app_registry"/];

/** Nothing of the person was read or changed on the way to a refusal. */
function expectNothingReached(label: string, proof: readonly RegExp[]): void {
  const beyond = (q: LoggedQuery) => ![...DECIDING, ...proof].some((r) => r.test(q.text));
  expect(db.log.filter(beyond), label).toEqual([]);
  expect(sessionsOfPerson(), label).toEqual([]);
  expect(parametersOfPerson(), label).toEqual([]);
  expect(s3Mock.calls(), label).toHaveLength(0);
}

// ---------------------------------------------------------------------------
// The doors of /apps/<appId>
// ---------------------------------------------------------------------------

interface Request {
  method: string;
  subPath: string;
  body: string | undefined;
  /** Whether the app's own server code marks the request. */
  appServer?: boolean;
}

interface Door {
  /** Whether the door lets its caller name the route at all. */
  reaches(method: string, subPath: string): boolean;
  /** The app whose role a member's session takes. */
  channel(subPath: string): string;
  /** Whether every request of the door asks for common data. */
  always_common_data?: boolean;
  /** The statements of the door's own proof, each one a read. */
  proof: readonly RegExp[];
  send(request: Request): ReturnType<typeof send>;
}

const appHeaders = ({ method, subPath, body, appServer = false }: Request) =>
  signRequest({
    appServer,
    appId: APP,
    hmacSecret: `${APP}-secret`,
    method,
    path: subPath,
    ...(body !== undefined ? { body } : {}),
  });

const onApp = (appId: string, { method, subPath, body }: Request) => ({
  method,
  path: `/apps/${appId}${subPath}`,
  ...(body !== undefined ? { body } : {}),
});

function newKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const der = publicKey.export({ type: "spki", format: "der" });
  return {
    privateKey,
    spki: der.toString("base64"),
    keyId: createHash("sha256").update(der).digest("hex"),
  };
}

const delegationRow = (id: string) => ({
  id,
  user_id: person,
  app_id: APP,
  channel: "app",
  mode: "readwrite",
  client_name: "A program",
  cognito_refresh_ciphertext: sealRefreshToken(signingKey.refreshKey, id, "refresh"),
  created_at_ms: Date.now() - 1000,
  expires_at_ms: Date.now() + DAY_MS,
  revoked_at_ms: null,
  // Due for a new "last used" time, which a refused request must not write.
  last_used_at_ms: null,
  last_write_at_ms: null,
  client_id: "https://client.example/metadata.json",
  redirect_host: "client.example",
});

const jobRow = (id: string) => ({
  id,
  user_id: person,
  app_id: APP,
  job: "digest",
  mode: "readwrite",
  time_zone: "UTC",
  time_of_day: null,
  cognito_refresh_ciphertext: sealRefreshToken(signingKey.refreshKey, id, "refresh"),
  created_at_ms: Date.now() - 1000,
  updated_at_ms: Date.now() - 1000,
  revoked_at_ms: null,
  next_due_at_ms: null,
  lease_id: `run-of-${id}`,
  lease_until_ms: Date.now() + 60_000,
  last_started_at_ms: null,
  last_finished_at_ms: null,
  last_status: null,
  last_message: null,
  attention: null,
  failures: 0,
});

const ofDelegation = (id: string) => ({
  userId: person,
  appId: APP,
  delegationId: id,
  mode: "readwrite" as const,
  expiresAtMs: Date.now() + 60_000,
});

/** A phone app's request, on the channel that `channel` picks for the route. */
const phoneDoor = (channel: (subPath: string) => string): Door => ({
  reaches: (method, subPath) => mod.deviceMayCall(method, subPath),
  channel,
  proof: [],
  send: async (request) => {
    const key = newKey();
    const on = channel(request.subPath);
    parameters.set(
      `/teststack/platform/mobile-keys/${key.keyId}`,
      JSON.stringify({
        keyId: key.keyId,
        userId: person,
        appId: APP,
        publicKey: key.spki,
        registeredAt: new Date().toISOString(),
      }),
    );
    const ts = Date.now();
    const message = protocol.mobileSignedMessage(
      on,
      request.method,
      request.subPath,
      ts,
      Buffer.from(request.body ?? ""),
    );
    return send({
      ...onApp(on, request),
      headers: {
        ...SYNC_HEADERS,
        "X-Starkeep-User-Token": await idToken(CLIENTS.mobile),
        "X-Starkeep-Key-Id": key.keyId,
        "X-Starkeep-Key-Sig": sign("sha256", message, key.privateKey).toString("base64"),
        "X-Starkeep-App-Ts": String(ts),
      },
    });
  },
});

/** A browser copy's request on one channel, always under the app's own mount. */
const browserDoor = (channel: string): Door => ({
  reaches: (method, subPath) =>
    method === "POST" && (subPath === "/sync/exchange" || subPath === "/push/ticket"),
  channel: () => channel,
  proof: [/^select .* from "platform"\."browser_keys"/],
  send: async (request) => {
    const key = newKey();
    const now = Date.now();
    db.on(/^select .* from "platform"\."browser_keys"/, [
      {
        key_id: key.keyId,
        user_id: person,
        app_id: APP,
        public_key: key.spki,
        created_at_ms: now,
        // Due for a new idle time, which a refused request must not write.
        last_used_at_ms: now - DAY_MS,
      },
    ]).on(/^update "platform"\."browser_keys"/, []);
    const message = protocol.mobileSignedMessage(
      channel,
      request.method,
      request.subPath,
      now,
      Buffer.from(request.body ?? ""),
    );
    return send({
      ...onApp(APP, request),
      headers: {
        ...SYNC_HEADERS,
        "x-starkeep-origin": ORIGIN_SECRET,
        "x-starkeep-host-mode": "shared",
        "x-starkeep-browser-key-id": key.keyId,
        "x-starkeep-key-sig": sign("sha256", message, {
          key: key.privateKey,
          dsaEncoding: "ieee-p1363",
        }).toString("base64"),
        "x-starkeep-app-ts": String(now),
        ...(channel === DRIVE ? { "x-starkeep-sync-channel": DRIVE } : {}),
        "sec-fetch-site": "same-origin",
        "sec-fetch-mode": "cors",
      },
      cookies: [`sk_token=${await idToken()}`],
    });
  },
});

const DOORS = {
  "the app's server": {
    reaches: () => true,
    channel: () => APP,
    proof: [],
    send: async (request) => {
      // The person has no job on.
      db.on(/^select .* from "delegation"\."jobs"/, []);
      return send({
        ...onApp(APP, request),
        headers: {
          ...SYNC_HEADERS,
          ...appHeaders(request),
          "X-Starkeep-User-Token": await idToken(),
        },
      });
    },
  },
  "a computer": {
    reaches: (method, subPath) => mod.deviceMayCall(method, subPath),
    channel: () => APP,
    always_common_data: true,
    proof: [],
    send: async (request) =>
      send({
        ...onApp(APP, request),
        headers: { ...SYNC_HEADERS, "X-Starkeep-User-Token": await idToken(CLIENTS.device) },
      }),
  },
  // On Drive's channel the attested app counts, and not Drive. A phone app
  // manages its public links on its own channel alone.
  "a phone app": phoneDoor((subPath) => (subPath.startsWith("/data/public-shares") ? APP : DRIVE)),
  "a phone app on its own channel": phoneDoor(() => APP),
  "a browser copy": browserDoor(DRIVE),
  "a browser copy on its own channel": browserDoor(APP),
  "an outside program": {
    reaches: (method, subPath) => delegatedMayCall("readwrite", method, subPath),
    channel: () => APP,
    proof: [/^select .* from "delegation"\."grants"/],
    send: (request) => {
      const id = `grant-of-${person}`;
      db.on(/^select .* from "delegation"\."grants"/, [delegationRow(id)]).on(
        /^update "delegation"\."grants"/,
        [],
      );
      const token = signTestToken(signingKey, { ...ofDelegation(id), channel: "app" });
      return send({
        ...onApp(APP, request),
        headers: { ...SYNC_HEADERS, ...appHeaders(request), "X-Starkeep-Delegation": token },
      });
    },
  },
  "a job's run": {
    reaches: (method, subPath) => jobMayCall("readwrite", method, subPath),
    channel: () => APP,
    proof: [/^select .* from "delegation"\."jobs"/],
    send: (request) => {
      const id = `job-of-${person}`;
      db.on(/^select .* from "delegation"\."jobs"/, [jobRow(id)]);
      const token = signTestToken(signingKey, {
        ...ofDelegation(id),
        channel: "job",
        job: { name: "digest", runId: `run-of-${id}` },
      });
      return send({
        ...onApp(APP, request),
        headers: { ...SYNC_HEADERS, ...appHeaders(request), "X-Starkeep-Delegation": token },
      });
    },
  },
} satisfies Record<string, Door>;

type DoorName = keyof typeof DOORS;

// ---------------------------------------------------------------------------
// The routes of /apps/<appId>
// ---------------------------------------------------------------------------

/**
 * What a route asks for on an app's own channel. A file route names its key
 * only in the path or the body, so each one has an entry for either kind of key.
 * An account without common data passes the decision with a key of common data,
 * and the route refuses the key.
 */
type Asks = "app" | "common data" | "common data, by its key";

interface Route {
  method: string;
  /** `{person}` stands for the ID of the person who asks, here and in the body. */
  subPath: string;
  asks: Asks;
  /**
   * What the same request answers below the address of a view of another
   * person's library (STA-461): the read of the view, or nothing.
   */
  throughView: "read" | "not found";
  /**
   * What the same request answers below the address of the set of all users of
   * the app (STA-463), or at its own address when that one is of the set.
   */
  throughSet: "sets" | "rows" | "people" | "files" | "not found";
  body?: unknown;
  /** The conditions of `handleEvent` that the route meets, as the source writes them. */
  conditions: readonly string[];
  /**
   * The status a member gets, by door, on a route that the platform answers
   * without a session of the person. Without it, a member's request opens one.
   */
  platform?: Partial<Record<DoorName, number>>;
  /** Doors that reach the route and name no person there. */
  names_no_person?: readonly DoorName[];
}

const route = (
  method: string,
  subPath: string,
  asks: Asks,
  throughView: Route["throughView"],
  throughSet: Route["throughSet"],
  conditions: string | readonly string[],
  rest: Omit<
    Route,
    "method" | "subPath" | "asks" | "throughView" | "throughSet" | "conditions"
  > = {},
): Route => ({
  method,
  subPath,
  asks,
  throughView,
  throughSet,
  conditions: typeof conditions === "string" ? [conditions] : conditions,
  ...rest,
});

const is = (path: string) => `subPath === "${path}"`;
const like = (pattern: RegExp) => `subPath.match(${pattern.toString()})`;
const APP_DATA = `subPath.startsWith("/app-data/")`;

/** The addresses of the entries that all users of the app keep together (STA-463). */
const SETS = "/app-data/sets";
const SET_TASKS = `${SETS}/set-everyone/db/tasks`;
/** The files that they keep together, and one that the person started to upload. */
const SET_FILES = `${SETS}/set-everyone/files`;
const FILE_ID = "5b7a4d1e-0000-4000-8000-000000000001";
const FILE_HASH = "ab".repeat(32);

/** Every file route, for one key. */
const fileRoutes = (asks: Asks, key: string): Route[] => [
  route("POST", "/files/presign", asks, "not found", "not found", is("/files/presign"), {
    body: { key },
  }),
  route(
    "POST",
    "/files/presign-batch",
    asks,
    "not found",
    "not found",
    is("/files/presign-batch"),
    {
      body: { items: [{ key }] },
    },
  ),
  route(
    "POST",
    "/files/multipart/presign",
    asks,
    "not found",
    "not found",
    is("/files/multipart/presign"),
    {
      body: { key },
    },
  ),
  route(
    "POST",
    "/files/multipart/complete",
    asks,
    "not found",
    "not found",
    is("/files/multipart/complete"),
    {
      body: { key },
    },
  ),
  route(
    "GET",
    `/files/${key}/presign`,
    asks,
    "not found",
    "not found",
    like(/^\/files\/(.+)\/presign$/),
  ),
  route("GET", `/files/${key}/stat`, asks, "not found", "not found", like(/^\/files\/(.+)\/stat$/)),
  route("HEAD", `/files/${key}`, asks, "not found", "not found", like(/^\/files\/(.+)$/)),
  route("DELETE", `/files/${key}`, asks, "not found", "not found", like(/^\/files\/(.+)$/)),
];

const ROUTES: readonly Route[] = [
  // No list names the health check, so a device asks for common data with it.
  route("GET", "/health", "common data", "not found", "not found", is("/health"), {
    names_no_person: ["the app's server"],
    platform: { "a computer": 200, "a phone app": 200, "a phone app on its own channel": 200 },
  }),
  route(
    "GET",
    "/deployment/settings",
    "app",
    "not found",
    "not found",
    "subPath === DEPLOYMENT_SETTINGS_ROUTE",
    {
      // Only Drive's channel holds the settings, and only the phone asks there.
      platform: {
        "the app's server": 404,
        "a computer": 404,
        "a phone app": 200,
        "a phone app on its own channel": 404,
      },
    },
  ),
  route("POST", "/push/ticket", "app", "not found", "not found", "subPath === PUSH_TICKET_ROUTE", {
    body: { channels: [APP] },
    platform: {
      "the app's server": 403,
      "a computer": 200,
      "a phone app": 200,
      "a phone app on its own channel": 200,
      "a browser copy": 200,
      "a browser copy on its own channel": 200,
    },
  }),
  route("GET", "/jobs", "app", "not found", "not found", "jobRouteOf(method, subPath)", {
    platform: { "the app's server": 200 },
  }),
  route(
    "POST",
    "/jobs/digest/run",
    "app",
    "not found",
    "not found",
    "jobRouteOf(method, subPath)",
    {
      platform: { "the app's server": 409 },
    },
  ),
  route(
    "POST",
    "/browser/keys",
    "app",
    "not found",
    "not found",
    "subPath === BROWSER_KEYS_ROUTE",
    {
      platform: { "the app's server": 400 },
    },
  ),
  route("GET", "/vault", "app", "not found", "not found", "vaultRouteOf(method, subPath)", {
    platform: { "the app's server": 200 },
  }),
  route("GET", "/vault/feed", "app", "not found", "not found", "vaultRouteOf(method, subPath)", {
    platform: { "the app's server": 403, "a job's run": 404 },
  }),
  route("PUT", "/vault/feed", "app", "not found", "not found", "vaultRouteOf(method, subPath)", {
    body: { value: "secret" },
    platform: { "the app's server": 204, "a job's run": 204 },
  }),
  route("DELETE", "/vault/feed", "app", "not found", "not found", "vaultRouteOf(method, subPath)", {
    platform: { "the app's server": 204 },
  }),

  route(
    "GET",
    "/data/library-views",
    "common data",
    "not found",
    "not found",
    "libraryViewRouteOf(method, subPath)",
    { platform: { "the app's server": 200 } },
  ),
  // The manifest of this suite offers no views.
  route(
    "POST",
    "/data/library-views",
    "common data",
    "not found",
    "not found",
    "libraryViewRouteOf(method, subPath)",
    { platform: { "the app's server": 403 } },
  ),
  route(
    "POST",
    "/data/library-views/accept",
    "common data",
    "not found",
    "not found",
    "libraryViewRouteOf(method, subPath)",
    { platform: { "the app's server": 404 } },
  ),
  route(
    "DELETE",
    "/data/library-views/11111111-1111-4111-8111-111111111111",
    "common data",
    "not found",
    "not found",
    "libraryViewRouteOf(method, subPath)",
    { platform: { "the app's server": 200 } },
  ),

  route("POST", "/sync/exchange", "app", "not found", "not found", is("/sync/exchange")),

  route("GET", "/data/types", "common data", "not found", "not found", is("/data/types")),
  route("GET", "/data/access", "app", "not found", "not found", "subPath === APP_ACCESS_ROUTE"),
  route("GET", "/data/records", "common data", "read", "not found", is("/data/records")),
  route("POST", "/data/records", "common data", "not found", "not found", is("/data/records")),
  route("POST", "/data/files", "common data", "not found", "not found", is("/data/files")),
  route("GET", "/data/label-keys", "common data", "not found", "not found", is("/data/label-keys")),
  route("GET", "/data/labels", "common data", "not found", "not found", is("/data/labels")),
  route("POST", "/data/labels", "common data", "not found", "not found", is("/data/labels")),
  route(
    "POST",
    "/data/labels/values",
    "common data",
    "not found",
    "not found",
    is("/data/labels/values"),
  ),
  route(
    "POST",
    "/data/labels/retract",
    "common data",
    "not found",
    "not found",
    is("/data/labels/retract"),
  ),
  route(
    "GET",
    "/data/public-shares",
    "common data",
    "not found",
    "not found",
    is("/data/public-shares"),
  ),
  route(
    "POST",
    "/data/public-shares",
    "common data",
    "not found",
    "not found",
    is("/data/public-shares"),
  ),
  route(
    "PATCH",
    "/data/public-shares/s1",
    "common data",
    "not found",
    "not found",
    `subPath.startsWith("/data/public-shares/")`,
  ),
  route(
    "DELETE",
    "/data/public-shares/s1",
    "common data",
    "not found",
    "not found",
    `subPath.startsWith("/data/public-shares/")`,
  ),
  route(
    "POST",
    "/data/records/changes",
    "common data",
    "read",
    "not found",
    is("/data/records/changes"),
    {
      body: { since: null },
    },
  ),
  route(
    "POST",
    "/data/records/file-urls",
    "common data",
    "read",
    "not found",
    is("/data/records/file-urls"),
    {
      body: { ids: ["r1"] },
    },
  ),
  route(
    "GET",
    "/data/stand-ins/backlog",
    "common data",
    "not found",
    "not found",
    is("/data/stand-ins/backlog"),
  ),
  route("GET", "/data/trash", "common data", "not found", "not found", is("/data/trash")),
  route("POST", "/data/reap", "common data", "not found", "not found", is("/data/reap")),
  route(
    "GET",
    "/data/metadata/image",
    "common data",
    "not found",
    "not found",
    like(/^\/data\/metadata\/([^/]+)$/),
  ),
  route(
    "GET",
    "/data/records/r1",
    "common data",
    "not found",
    "not found",
    like(/^\/data\/records\/([^/]+)$/),
  ),
  route(
    "DELETE",
    "/data/records/r1",
    "common data",
    "not found",
    "not found",
    like(/^\/data\/records\/([^/]+)$/),
  ),
  route(
    "POST",
    "/data/records/r1/fidelity",
    "common data",
    "not found",
    "not found",
    like(/^\/data\/records\/([^/]+)\/fidelity$/),
  ),
  route(
    "POST",
    "/data/records/r1/metadata",
    "common data",
    "not found",
    "not found",
    like(/^\/data\/records\/([^/]+)\/metadata$/),
  ),
  route(
    "GET",
    "/data/records/r1/metadata/image",
    "common data",
    "not found",
    "not found",
    like(/^\/data\/records\/([^/]+)\/metadata\/([^/]+)$/),
  ),
  route(
    "POST",
    "/data/records/r1/restore",
    "common data",
    "not found",
    "not found",
    like(/^\/data\/records\/([^/]+)\/restore$/),
  ),
  route(
    "POST",
    "/data/records/r1/thaw-archive",
    "common data",
    "not found",
    "not found",
    like(/^\/data\/records\/([^/]+)\/thaw-archive$/),
  ),
  route(
    "GET",
    "/data/records/r1/content-url",
    "common data",
    "not found",
    "not found",
    like(/^\/data\/records\/([^/]+)\/content-url$/),
  ),
  route(
    "GET",
    "/data/records/r1/file-url",
    "common data",
    "not found",
    "not found",
    like(/^\/data\/records\/([^/]+)\/file-url$/),
  ),

  ...fileRoutes("app", `apps/${APP}/{person}/syncable/note`),
  ...fileRoutes("common data, by its key", `common-data/{person}/image/ab/${"ab".repeat(32)}`),

  route("GET", "/app-data/db/tasks", "app", "not found", "rows", [
    APP_DATA,
    like(/^\/app-data\/db\/([^/]+)$/),
  ]),
  route(
    "POST",
    "/app-data/db/tasks",
    "app",
    "not found",
    "rows",
    [APP_DATA, like(/^\/app-data\/db\/([^/]+)$/)],
    { body: { row: { id: "1" } } },
  ),
  route(
    "PATCH",
    "/app-data/db/tasks",
    "app",
    "not found",
    "rows",
    [APP_DATA, like(/^\/app-data\/db\/([^/]+)$/)],
    { body: { where: { id: "1" }, patch: { title: "x" } } },
  ),
  route(
    "DELETE",
    "/app-data/db/tasks",
    "app",
    "not found",
    "rows",
    [APP_DATA, like(/^\/app-data\/db\/([^/]+)$/)],
    { body: { where: { id: "1" } } },
  ),
  route("GET", SETS, "app", "not found", "sets", "answerSharedDataRequest({ subPath })", {
    platform: { "the app's server": 200 },
  }),
  route(
    "GET",
    `${SETS}/set-everyone/people`,
    "app",
    "not found",
    "people",
    "answerSharedDataRequest({ subPath })",
    {
      platform: { "the app's server": 200 },
    },
  ),
  route("GET", SET_TASKS, "app", "not found", "rows", "answerSharedDataRequest({ subPath })", {
    platform: { "the app's server": 200 },
  }),
  route("POST", SET_TASKS, "app", "not found", "rows", "answerSharedDataRequest({ subPath })", {
    platform: { "the app's server": 200 },
    body: { row: { id: "1" } },
  }),
  route("PATCH", SET_TASKS, "app", "not found", "rows", "answerSharedDataRequest({ subPath })", {
    platform: { "the app's server": 200 },
    body: { where: { id: "1" }, patch: { title: "x" } },
  }),
  route("DELETE", SET_TASKS, "app", "not found", "rows", "answerSharedDataRequest({ subPath })", {
    platform: { "the app's server": 200 },
    body: { where: { id: "1" } },
  }),
  // The app's server gets an answer with the mark alone, as the pass below the set sends it.
  ...(
    [
      ["POST", "", { mimeType: "image/png", sizeBytes: 7, contentHash: FILE_HASH }],
      ["POST", `/${FILE_ID}/keep`],
      ["POST", "/links", { files: [{ id: FILE_ID, name: "sketch.png" }] }],
      ["DELETE", `/${FILE_ID}`],
    ] as const
  ).map(([method, path, body]) =>
    route(
      method,
      `${SET_FILES}${path}`,
      "app",
      "not found",
      "files",
      "answerSharedDataRequest({ subPath })",
      { platform: { "the app's server": 403 }, body },
    ),
  ),
  route("GET", "/app-data/files", "app", "not found", "not found", is("/app-data/files")),
  route(
    "POST",
    "/app-data/files/presign",
    "app",
    "not found",
    "not found",
    is("/app-data/files/presign"),
  ),
  route("POST", "/app-data/file-urls", "app", "not found", "not found", is("/app-data/file-urls")),
  route(
    "POST",
    "/app-data/files/a/record",
    "app",
    "not found",
    "not found",
    like(/^\/app-data\/files\/(.+)\/record$/),
  ),
  route(
    "GET",
    "/app-data/files/a",
    "app",
    "not found",
    "not found",
    like(/^\/app-data\/files\/(.+)$/),
  ),
  route(
    "DELETE",
    "/app-data/files/a",
    "app",
    "not found",
    "not found",
    like(/^\/app-data\/files\/(.+)$/),
  ),
];

const doorsOf = ({ method, subPath, names_no_person }: Route): DoorName[] =>
  (Object.keys(DOORS) as DoorName[]).filter(
    (door) => DOORS[door].reaches(method, subPath) && !names_no_person?.includes(door),
  );

/** The routes that ask for the app on Drive's channel too. */
const APP_ON_ANY_CHANNEL = ["/deployment/settings", "/push/ticket"];

/** What the route asks for through one door. Drive's channel carries common data. */
function asksThrough(door: Door, r: Route): Asks {
  if (door.always_common_data) return "common data";
  return door.channel(r.subPath) === DRIVE && !APP_ON_ANY_CHANNEL.includes(r.subPath)
    ? "common data"
    : r.asks;
}

/** What a request of an account without common data may never reach. */
const OF_COMMON_DATA = /"common_data"|"public_sharing"|"access_grants"/;

/** The answer to a key of common data, in the form that the route gives it. */
function expectKeyRefused(label: string, r: Route, res: Awaited<ReturnType<typeof send>>): void {
  const refusal = WITHOUT_COMMON_DATA;
  if (r.subPath === "/files/presign-batch") {
    // A batch answers each of its files.
    const { answers } = JSON.parse(res.body) as { answers: unknown[] };
    expect(answers, label).toMatchObject([{ status: "error", ...refusal.body }]);
  } else {
    expect(res.statusCode, label).toBe(refusal.status);
    if (r.method !== "HEAD") expect(JSON.parse(res.body), label).toEqual(refusal.body);
  }
  expect(s3Mock.calls(), label).toHaveLength(0);
}

const ofPerson = (text: string) => text.replaceAll("{person}", person);

describe("a route of an app, through every door that reaches the route", () => {
  it.each(ROUTES.map((r) => [`${r.method} ${r.subPath} (${r.asks})`, r] as const))(
    "%s answers each account by what the route asks for (ACCESS-179, ACCESS-513, ACCESS-523)",
    async (_name, r) => {
      const { method } = r;
      const doors = doorsOf(r);
      expect(doors).not.toEqual([]);
      if (r.platform) expect(Object.keys(r.platform).sort()).toEqual([...doors].sort());
      for (const doorName of doors) {
        const door: Door = DOORS[doorName];
        for (const who of ACCOUNT_NAMES) {
          const label = `${who}, through ${doorName}`;
          actAs(who);
          const subPath = ofPerson(r.subPath);
          const body =
            method === "GET" || method === "HEAD"
              ? undefined
              : ofPerson(JSON.stringify(r.body ?? {}));
          const res = await door.send({ method, subPath, body });
          const asks = asksThrough(door, r);
          const refusal = asks === "common data" ? account.commonData : account.app;
          if (refusal) {
            expect(
              { status: res.statusCode, body: JSON.parse(res.body) as unknown },
              label,
            ).toEqual(refusal);
            expectNothingReached(label, door.proof);
            continue;
          }
          if (account.commonData) {
            const reached = db.log.filter((q) => OF_COMMON_DATA.test(q.text));
            expect(
              reached.filter((q) => !CLOCK_READ.test(q.text)),
              label,
            ).toEqual([]);
          }
          if (asks === "common data, by its key" && account.commonData) {
            expectKeyRefused(label, r, res);
          } else if (r.platform) {
            expect(res.statusCode, `${label}: ${res.body}`).toBe(r.platform[doorName]);
          } else {
            expect(sessionsOfPerson(), `${label}: ${res.body}`).toContain(door.channel(subPath));
          }
        }
      }
    },
  );
});

describe("the wall behind the decision", () => {
  beforeEach(() => {
    every_door_asks_for_the_app.now = true;
  });
  afterEach(() => {
    every_door_asks_for_the_app.now = false;
  });

  // The health check opens no one's data, so it needs no wall.
  const behind = ROUTES.filter((r) => r.subPath !== "/health");
  it.each(behind.map((r) => [`${r.method} ${r.subPath} (${r.asks})`, r] as const))(
    "%s reaches no common data when every door asks for the app (ACCESS-523)",
    async (_name, r) => {
      const { method } = r;
      for (const doorName of doorsOf(r)) {
        const door: Door = DOORS[doorName];
        actAs("without common data, with the app");
        const body =
          method === "GET" || method === "HEAD"
            ? undefined
            : ofPerson(JSON.stringify(r.body ?? {}));
        const res = await door.send({ method, subPath: ofPerson(r.subPath), body });
        const onDrive =
          door.channel(r.subPath) === DRIVE && !APP_ON_ANY_CHANNEL.includes(r.subPath);
        if (onDrive || r.asks === "common data") {
          expect(
            { status: res.statusCode, body: JSON.parse(res.body) as unknown },
            doorName,
          ).toEqual(WITHOUT_COMMON_DATA);
          expect(sessionsOfPerson(), doorName).toEqual([]);
        } else if (r.asks === "common data, by its key") {
          expectKeyRefused(doorName, r, res);
        }
        const reached = db.log.filter((q) => OF_COMMON_DATA.test(q.text));
        expect(
          reached.filter((q) => !CLOCK_READ.test(q.text)),
          doorName,
        ).toEqual([]);
      }
    },
  );
});

// ---------------------------------------------------------------------------
// The same routes through a view of another person's library (STA-461)
// ---------------------------------------------------------------------------

const VIEW_ID = "22222222-2222-4222-8222-222222222222";
/** The owner of the step's view, new for each request, so no session comes from memory. */
let owner = "";
const OFFERING = JSON.stringify({
  infraRequirements: {
    fileAccess: [{ types: ["image/jpeg"], access: "readwrite" }],
    libraryViews: { labelKeys: ["album"], tables: [{ name: "tasks", columns: ["id"] }] },
  },
});

/** One request of a member whose library no view opens, or who views the owner's library. */
function actAsViewer(holds: "the view" | "another view"): void {
  actAs("member");
  owner = `owner-of-${person}`;
  view = {
    id: VIEW_ID,
    owner_user_id: owner,
    viewer_user_id: holds === "the view" ? person : "somebody-else",
    app_id: APP,
    manifest: OFFERING,
  };
  db.on(/from "platform"\."access_grants"/, [{ type_id: "image/jpeg", access: "readwrite" }]);
  db.otherwise(/^select/i, []);
}

const bodyFor = (r: Route) =>
  r.method === "GET" || r.method === "HEAD" ? undefined : ofPerson(JSON.stringify(r.body ?? {}));

/** Below a view, the paths leave out `/data`. A path with it answers nothing, too. */
const belowView = (subPath: string) =>
  [...new Set([subPath.replace(/^\/data(?=\/)/, ""), subPath])].map(
    (path) => `/data/library-views/${VIEW_ID}${path}`,
  );

describe("a route of an app, below the address of a view", () => {
  const byServer = DOORS["the app's server"];

  it.each(ROUTES.map((r) => [`${r.method} ${r.subPath} (${r.asks})`, r] as const))(
    "%s answers the viewer by the closed list, and a stranger nothing (ACCESS-594, ACCESS-596)",
    async (_name, r) => {
      for (const [i, path] of belowView(r.subPath).entries()) {
        actAsViewer("the view");
        const request = () => ({
          method: r.method,
          subPath: ofPerson(path),
          body: bodyFor(r),
        });
        const res = await byServer.send(request());
        const reads = r.throughView === "read" && i === 0;
        expect(res.statusCode, `${path}: ${res.body}`).toBe(reads ? 200 : 404);
        if (reads) {
          // The library is the owner's, on a session that may only read.
          const opened = stsMock.commandCalls(AssumeRoleCommand).map((c) => c.args[0].input);
          const tagged = opened.filter((input) => input.Tags);
          expect(tagged.map((input) => input.Tags![0]!.Value)).toEqual([owner]);
          expect(tagged[0]!.Policy).toContain(`/common-data/${owner}/*`);
        } else {
          expectNothingReached(path, [VIEW_LOOKUP]);
          expect(stsMock.commandCalls(AssumeRoleCommand).every((c) => !c.args[0].input.Tags)).toBe(
            true,
          );
        }

        actAsViewer("another view");
        const refused = await byServer.send(request());
        expect(refused.statusCode, path).toBe(404);
        if (r.method !== "HEAD") {
          expect(JSON.parse(refused.body), path).toMatchObject({ code: "NO_LIBRARY_VIEW" });
        }
        expectNothingReached(path, [VIEW_LOOKUP]);
      }
    },
  );

  it("knows exactly these reads of records", () => {
    const reads = ROUTES.filter((r) => r.throughView === "read");
    expect(reads.map((r) => `${r.method} ${r.subPath}`)).toEqual([
      "GET /data/records",
      "POST /data/records/changes",
      "POST /data/records/file-urls",
    ]);
  });

  it("answers no other door (ACCESS-603)", async () => {
    for (const [name, door] of Object.entries(DOORS) as [DoorName, Door][]) {
      if (name === "the app's server") continue;
      for (const [method, path] of [
        ["GET", "/data/library-views"],
        ["POST", "/data/library-views"],
        ["POST", "/data/library-views/accept"],
        ["DELETE", `/data/library-views/${VIEW_ID}`],
        ["GET", `/data/library-views/${VIEW_ID}/records`],
        ["POST", `/data/library-views/${VIEW_ID}/records/changes`],
        ["GET", `/data/library-views/${VIEW_ID}/app-rows/tasks`],
      ] as const) {
        expect(door.reaches(method, path), `${name}: ${method} ${path}`).toBe(false);
        actAsViewer("the view");
        const res = await door.send({ method, subPath: path, body: undefined });
        expect([401, 403, 404], `${name}: ${method} ${path}: ${res.body}`).toContain(
          res.statusCode,
        );
        expect(
          db.log.filter((q) => OF_COMMON_DATA.test(q.text)),
          name,
        ).toEqual([]);
      }
    }
  });
});

describe("the walls of a view, without its closed list of reads", () => {
  afterEach(() => {
    without_closed_list.passes = null;
  });

  /** The routes whose functions take the scope of the own library alone. */
  const OF_OWN_LIBRARY =
    /^\/(jobs|vault|browser|push|sync|app-data|data\/public-shares|data\/library-views)(\/|$)/;

  it.each(ROUTES.map((r) => [`${r.method} ${r.subPath} (${r.asks})`, r] as const))(
    "%s writes nothing, and opens nothing of the own library alone (ACCESS-595)",
    async (_name, r) => {
      actAsViewer("the view");
      const subPath = r.subPath.replaceAll("{person}", owner);
      without_closed_list.passes = {
        method: r.method,
        subPath,
        query: {},
        body: JSON.stringify(r.body ?? {}).replaceAll("{person}", owner),
      } as unknown as PlainRequest;
      const res = await DOORS["the app's server"].send({
        method: "GET",
        subPath: `/data/library-views/${VIEW_ID}/records`,
        body: undefined,
      });
      if (OF_OWN_LIBRARY.test(r.subPath)) {
        expect(res.statusCode, res.body).toBe(r.subPath === "/push/ticket" ? 403 : 404);
      }
      // Every statement reads, and every session with a library may only read it.
      expect(db.log.filter((q) => !/^select\b/i.test(q.text))).toEqual([]);
      for (const { args } of stsMock.commandCalls(AssumeRoleCommand)) {
        const { Tags, Policy } = args[0].input;
        expect(Tags === undefined).toBe(Policy === undefined);
      }
      // No key for a write leaves the server, and no file changes.
      expect(res.body ?? "").not.toMatch(/X-Amz-Signature|uploadId/);
      const files = s3Mock.calls().map((c) => c.args[0].constructor.name);
      expect(
        files.filter((name) => !/^(HeadObject|GetObject|HeadBucket)Command$/.test(name)),
      ).toEqual([]);
      expect(parametersOfPerson()).toEqual([]);
    },
  );
});

// ---------------------------------------------------------------------------
// The same routes through the set of all users of the app (STA-463)
// ---------------------------------------------------------------------------

/** Below the set, the paths leave out `/app-data`. A path with it answers nothing, too. */
const belowSet = (subPath: string) =>
  subPath.startsWith(SETS)
    ? [subPath]
    : [...new Set([subPath.replace(/^\/app-data(?=\/)/, ""), subPath])].map(
        (path) => `${SETS}/set-everyone${path}`,
      );
/** What a set must never touch: common data, and every table of the app but the shared one. */
const BEYOND_THE_SET =
  /"common_data"|"public_sharing"|"access_grants"|"planner__(?!_starkeep_set_|_starkeep_shared_files|_starkeep_node_watermarks)/;
const SET_READ = /"shared_tables_json"|"shared_files_enabled"/;
/** How a sync reads which tables have a copy in browsers. */
const ALL_LISTS = /^select \* from "platform"\."app_syncable_namespaces"/;
const OUR_FILES = "apps/planner/set-everyone/syncable/";

/**
 * Nothing of a person or of common data was touched. No session could open a
 * file, or, for a request about the set's files, any file but these.
 */
function expectOnlyTheSet(label: string, files = false): void {
  expect(
    db.log.filter((q) => BEYOND_THE_SET.test(q.text)),
    label,
  ).toEqual([]);
  const keys = s3Mock.calls().map(({ args }) => (args[0].input as { Key?: string }).Key ?? "");
  expect(
    keys.filter((key) => !files || !key.startsWith(OUR_FILES)),
    label,
  ).toEqual([]);
  expect(parametersOfPerson(), label).toEqual([]);
  for (const { args } of stsMock.commandCalls(AssumeRoleCommand)) {
    const { Tags, Policy } = args[0].input;
    if (!Tags) continue;
    expect(
      Tags.map((tag) => tag.Value),
      label,
    ).toEqual(["set-everyone"]);
    const { Statement } = JSON.parse(Policy!) as { Statement: { Resource: string }[] };
    const resources = Statement.map((s) => s.Resource);
    if (files && Policy!.includes("s3:")) {
      expect(resources, label).toEqual([`arn:aws:s3:::fake-bucket/${OUR_FILES}*`]);
    } else {
      expect(Policy, label).toContain("dsql:DbConnect");
      expect(Policy, label).not.toContain("s3:");
    }
  }
}

describe("a route of an app, below the address of the set of all users", () => {
  const ANSWERS = {
    sets: { sets: [{ id: "set-everyone", kind: "everyone" }] },
    people: [],
  } as const;

  it.each(ROUTES.map((r) => [`${r.method} ${r.subPath} (${r.asks})`, r] as const))(
    "%s answers a user of the app by the closed list, and every other account its refusal (ACCESS-634, ACCESS-636)",
    async (_name, r) => {
      for (const [i, path] of belowSet(r.subPath).entries()) {
        for (const who of ACCOUNT_NAMES) {
          const label = `${who}: ${path}`;
          actAs(who);
          const res = await DOORS["the app's server"].send({
            method: r.method,
            subPath: ofPerson(path),
            body: bodyFor(r),
            appServer: true,
          });
          if (account.app) {
            expect(res.statusCode, label).toBe(account.app.status);
            expectNothingReached(label, []);
            continue;
          }
          const answers = i === 0 && r.throughSet !== "not found";
          expect(res.statusCode, `${label}: ${res.body}`).toBe(answers ? 200 : 404);
          expect(db.calls(SET_READ).length, label).toBe(answers ? 1 : 0);
          if (answers && (r.throughSet === "sets" || r.throughSet === "people")) {
            expect(JSON.parse(res.body), label).toEqual(ANSWERS[r.throughSet]);
          }
          const links = [...res.body.matchAll(/https:\/\/[^/"]+\/([^?"]+)\?/g)].map(
            ([, key]) => key!,
          );
          expect(
            links.filter((key) => !key.startsWith(OUR_FILES)),
            label,
          ).toEqual([]);
          if (/\/files(\/links)?$/.test(r.subPath) && r.throughSet === "files") {
            expect(links, label).toHaveLength(1);
          }
          expectOnlyTheSet(label, r.throughSet === "files");
        }
      }
    },
  );

  // The pass above shows that the same requests succeed with the mark.
  it("opens no shared file without the mark of the app's server (APP-DATA-765)", async () => {
    const files = ROUTES.filter((r) => r.throughSet === "files");
    expect(files).toHaveLength(4);
    for (const r of files) {
      actAs("member");
      const { method, subPath } = r;
      const res = await DOORS["the app's server"].send({ method, subPath, body: bodyFor(r) });
      expect(res.statusCode, subPath).toBe(403);
      expect(JSON.parse(res.body), subPath).toMatchObject({ code: "app-server-only" });
      expect(db.calls(/_starkeep_shared_files"/), subPath).toEqual([]);
      expect(s3Mock.calls(), subPath).toHaveLength(0);
      expectOnlyTheSet(subPath);
    }
  });

  it("answers no other door, also with the mark (ACCESS-635, ACCESS-777)", async () => {
    for (const r of ROUTES) {
      for (const [name, door] of Object.entries(DOORS) as [DoorName, Door][]) {
        if (name === "the app's server") continue;
        for (const path of belowSet(r.subPath)) {
          const label = `${name}: ${r.method} ${path}`;
          expect(door.reaches(r.method, path), label).toBe(false);
          actAs("member");
          const res = await door.send({
            method: r.method,
            subPath: ofPerson(path),
            body: bodyFor(r),
            appServer: true,
          });
          expect([401, 403, 404], `${label}: ${res.body}`).toContain(res.statusCode);
          expect(db.calls(SET_READ), label).toEqual([]);
        }
      }
    }
  });

  it("answers shared entries in a sync to a browser's copy alone (ACCESS-635, ACCESS-1273)", async () => {
    const body = JSON.stringify({
      watermarks: {},
      appSyncableWatermarks: {},
      shared: { sets: [{ id: "set-everyone", changes: [] }] },
    });
    for (const [name, door] of Object.entries(DOORS) as [DoorName, Door][]) {
      if (!door.reaches("POST", "/sync/exchange")) continue;
      actAs("member");
      // The person's own library is empty. Each door scripts its own proof.
      db.on(/^(?!.*"(browser_keys|jobs|grants)")/s, []);
      const [table] = JSON.parse(SHARED_TABLES) as object[];
      const marked = JSON.stringify([{ ...table, in: "groups", offline: true }]);
      db.on(ALL_LISTS, [{ shared_tables_json: "[]", group_tables_json: marked }]);
      const res = await door.send({ method: "POST", subPath: "/sync/exchange", body });
      expect(res.statusCode, `${name}: ${res.body}`).toBe(200);
      const opens = name === "a browser copy on its own channel";
      expect("shared" in (JSON.parse(res.body) as object), name).toBe(opens);
      for (const read of [ALL_LISTS, LISTS]) {
        expect(db.calls(read).length > 0, `${name}: ${read}`).toBe(opens);
      }
    }
  });

  it("knows no other set, and takes no person's ID for one (ACCESS-634)", async () => {
    for (const set of ["set-somebody", "", "SET-EVERYONE", "{person}", "person-1"]) {
      for (const [method, rest] of [
        ["GET", "db/tasks"],
        ["GET", "people"],
        ["POST", "files/links"],
        ["DELETE", `files/${FILE_ID}`],
      ] as const) {
        actAs("member");
        const subPath = ofPerson(`${SETS}/${set}/${rest}`);
        const res = await DOORS["the app's server"].send({
          method,
          subPath,
          body: undefined,
          appServer: true,
        });
        expect(res.statusCode, subPath).toBe(404);
        expectNothingReached(subPath, []);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// The same routes through a group (STA-625)
// ---------------------------------------------------------------------------

const GROUP = "set-00000000-0000-4000-8000-000000000001";
const LISTS = /"platform"\."app_group/;
/** Every request about groups, with the body that would work. */
const GROUP_REQUESTS = [
  ["GET", `${SETS}/groups`],
  ["POST", `${SETS}/groups`, { id: GROUP }],
  ["GET", `${SETS}/groups/db/tasks`],
  ["DELETE", `${SETS}/${GROUP}`],
  ["PUT", `${SETS}/${GROUP}/members/person-2`, { can: "write" }],
  ["DELETE", `${SETS}/${GROUP}/members/person-2`],
  ["GET", `${SETS}/${GROUP}/people?ids=person-2`],
  ["GET", `${SETS}/${GROUP}/db/tasks`],
  ["POST", `${SETS}/${GROUP}/db/tasks`, { row: { id: "t1" } }],
  ["PATCH", `${SETS}/${GROUP}/db/tasks`, { where: { id: "t1" }, patch: { title: "x" } }],
  ["DELETE", `${SETS}/${GROUP}/db/tasks`, { where: { id: "t1" } }],
  [
    "POST",
    `${SETS}/${GROUP}/files`,
    { mimeType: "image/png", sizeBytes: 7, contentHash: FILE_HASH },
  ],
  ["POST", `${SETS}/${GROUP}/files/${FILE_ID}/keep`],
  ["POST", `${SETS}/${GROUP}/files/links`, { files: [{ id: FILE_ID, name: "sketch.png" }] }],
  ["DELETE", `${SETS}/${GROUP}/files/${FILE_ID}`],
] as const;
/** The requests of a group about its files. */
const GROUP_FILE_REQUESTS = GROUP_REQUESTS.filter(([, subPath]) => subPath.includes("/files"));

describe("a group of an app", () => {
  it("answers no door but the app's server, also with the mark (ACCESS-635)", async () => {
    for (const [method, subPath, body] of GROUP_REQUESTS) {
      for (const [name, door] of Object.entries(DOORS) as [DoorName, Door][]) {
        if (name === "the app's server") continue;
        const label = `${name}: ${method} ${subPath}`;
        expect(door.reaches(method, subPath), label).toBe(false);
        actAs("member");
        const res = await door.send({
          method,
          subPath,
          body: body && JSON.stringify(body),
          appServer: true,
        });
        expect([401, 403, 404], `${label}: ${res.body}`).toContain(res.statusCode);
        expect(db.calls(LISTS), label).toEqual([]);
      }
    }
  });

  it("answers every account without the app its refusal, before a read of a list", async () => {
    for (const [method, subPath, body] of GROUP_REQUESTS) {
      for (const who of ACCOUNT_NAMES) {
        actAs(who);
        if (!account.app) continue;
        const label = `${who}: ${method} ${subPath}`;
        const res = await DOORS["the app's server"].send({
          method,
          subPath,
          body: body && JSON.stringify(body),
        });
        expect(res.statusCode, label).toBe(account.app.status);
        expectNothingReached(label, []);
      }
    }
  });
});

describe("the files of a group", () => {
  /** One request of the app's server for the owner of the group. */
  const askOwner = async (
    [method, subPath, body]: (typeof GROUP_FILE_REQUESTS)[number],
    { appServer = true, registry = { group_files_enabled: true as boolean | null } } = {},
  ) => {
    actAs("member");
    db.on(/^select .*"platform"\."app_groups"/s, ({ values }) => [
      { owner_user_id: values[0], can: null },
    ])
      .on(/^select "group_tables_json" from/, [{ group_tables_json: SHARED_TABLES }])
      .on(/^select "group_files_enabled" from/, [registry]);
    return DOORS["the app's server"].send({
      method,
      subPath,
      body: body && JSON.stringify(body),
      appServer,
    });
  };

  it("open through a session and keys of the group alone", async () => {
    expect(GROUP_FILE_REQUESTS).toHaveLength(4);
    for (const request of GROUP_FILE_REQUESTS) {
      const label = request.join(" ");
      const res = await askOwner(request);
      expect(res.statusCode, `${label}: ${res.body}`).toBe(200);
      const folder = `apps/planner/${GROUP}/syncable/`;
      const keys = s3Mock.calls().map(({ args }) => (args[0].input as { Key: string }).Key);
      const links = [...res.body.matchAll(/https:\/\/[^/"]+\/([^?"]+)\?/g)].map(([, key]) => key!);
      expect(
        [...keys, ...links].filter((key) => !key.startsWith(folder)),
        label,
      ).toEqual([]);
      const ofFiles = stsMock
        .commandCalls(AssumeRoleCommand)
        .map(({ args }) => args[0].input)
        .filter(({ Policy }) => Policy?.includes("s3:"));
      for (const { Tags, Policy } of ofFiles) {
        expect(Tags, label).toEqual([{ Key: "starkeep:userId", Value: GROUP }]);
        const { Statement } = JSON.parse(Policy!) as { Statement: { Resource: string }[] };
        expect(
          Statement.map((s) => s.Resource),
          label,
        ).toEqual([`arn:aws:s3:::fake-bucket/${folder}*`]);
      }
    }
  });

  // The pass above shows that the same requests succeed with the mark.
  it("stay shut without the mark of the app's server (APP-DATA-765)", async () => {
    for (const request of GROUP_FILE_REQUESTS) {
      const label = request.join(" ");
      const res = await askOwner(request, { appServer: false });
      expect(res.statusCode, label).toBe(403);
      expect(JSON.parse(res.body), label).toMatchObject({ code: "app-server-only" });
      expect(db.calls(/_starkeep_shared_files"/), label).toEqual([]);
      expect(s3Mock.calls(), label).toHaveLength(0);
    }
  });

  it("do not exist in an app that keeps none in groups, whatever else it keeps", async () => {
    for (const request of GROUP_FILE_REQUESTS) {
      for (const group_files_enabled of [false, null]) {
        const res = await askOwner(request, { registry: { group_files_enabled } });
        expect(res.statusCode, request.join(" ")).toBe(404);
        expect(JSON.parse(res.body)).toEqual({ error: "Not found" });
        expect(db.calls(/_starkeep_shared_files"/)).toEqual([]);
        expect(s3Mock.calls()).toHaveLength(0);
      }
    }
  });
});

describe.each([
  ["a group", { kind: "group", id: GROUP }],
  ["the list of groups", { kind: "groups" }],
] as const)(
  "the walls of %s, when the decision gives its scope to every address",
  (_n, reaches) => {
    beforeEach(() => {
      every_door_reaches.now = reaches;
    });
    afterEach(() => {
      every_door_reaches.now = null;
    });

    it.each(ROUTES.map((r) => [`${r.method} ${r.subPath} (${r.asks})`, r] as const))(
      "%s reads and writes nothing",
      async (_name, r) => {
        for (const doorName of doorsOf(r)) {
          actAs("member");
          db.on(/^select .*"platform"\."app_groups"/s, ({ values }) => [
            { owner_user_id: values[0], can: null },
          ]);
          const res = await DOORS[doorName].send({
            method: r.method,
            subPath: ofPerson(r.subPath),
            body: bodyFor(r),
          });
          expect(res.statusCode, `${doorName}: ${res.body}`).toBe(404);
          expectOnlyTheSet(doorName);
          expect(db.log.filter((q) => LISTS.test(q.text) && !/^select/i.test(q.text))).toEqual([]);
        }
      },
    );
  },
);

describe("the walls of the set, when the decision gives its scope to every address", () => {
  beforeEach(() => {
    every_door_reaches_the_set.now = true;
  });
  afterEach(() => {
    every_door_reaches_the_set.now = false;
  });

  const others = ROUTES.filter((r) => !r.subPath.startsWith(SETS));
  it.each(others.map((r) => [`${r.method} ${r.subPath} (${r.asks})`, r] as const))(
    "%s reads and writes nothing (ACCESS-634)",
    async (_name, r) => {
      for (const doorName of doorsOf(r)) {
        const door: Door = DOORS[doorName];
        actAs("member");
        const res = await door.send({
          method: r.method,
          subPath: ofPerson(r.subPath),
          body: bodyFor(r),
        });
        expect(res.statusCode, `${doorName}: ${res.body}`).toBe(404);
        expectOnlyTheSet(doorName);
      }
    },
  );
});

// ---------------------------------------------------------------------------
// The doors outside /apps/<appId>, and the phone's key registration
// ---------------------------------------------------------------------------

interface PageAnswer {
  status: number;
  /** Text the answer holds. */
  holds?: string;
  /** Text the answer must not hold. */
  lacks?: string;
}

interface DecidingRequest {
  /** The conditions of `handleEvent` that lead to the request's code. */
  conditions: readonly string[];
  send(): ReturnType<typeof send>;
  /** The statements before the decision, each one a read. */
  proof?: readonly RegExp[];
  answers: Record<AccountName, PageAnswer>;
  /**
   * The accounts whose request may go on past the decision. Every other
   * account's request must reach nothing of the person.
   */
  goesOn: readonly AccountName[];
}

const pendingCookie = (name: string, value: Record<string, unknown>) =>
  `${name}=${Buffer.from(JSON.stringify(value)).toString("base64url")}`;

const PENDING = { state: "the-state", verifier: "v".repeat(43) };

/** The return from the managed login page to the consent and connections pages. */
const connectCallback = (pending: Record<string, unknown>) => {
  db.on(/^insert into "delegation"\."authorizations"/, []);
  return send({
    method: "GET",
    path: "/connect/callback",
    query: { state: PENDING.state, code: "the-code" },
    cookies: [pendingCookie("__Host-sk_connect", { ...PENDING, ...pending })],
  });
};

const formPost = (path: string, form: Record<string, string>, cookies: string[] = []) =>
  send({
    method: "POST",
    path,
    headers: {
      "sec-fetch-site": "same-origin",
      "content-type": "application/x-www-form-urlencoded",
    },
    cookies,
    body: new URLSearchParams(form).toString(),
  });

const CSRF = "c".repeat(32);

const authorizationRow = (over: Record<string, unknown>) => {
  const id = `request-of-${person}`;
  return {
    id,
    user_id: person,
    user_email: "",
    app_id: APP,
    resource: `https://cloud.example.com/apps/${APP}/mcp`,
    client_id: "https://client.example/metadata.json",
    client_name: "A program",
    redirect_uri: "https://client.example/callback",
    state: "s",
    code_challenge: pkceChallenge(PENDING.verifier),
    requested_scope: "read",
    mode: null,
    days: null,
    cognito_refresh_ciphertext: sealRefreshToken(signingKey.refreshKey, id, "refresh"),
    code_hash: null,
    code_expires_at_ms: null,
    created_at_ms: Date.now(),
    expires_at_ms: Date.now() + 600_000,
    used_at_ms: null,
    ...over,
  };
};

/** Answer a consent form after the person's sign-in. */
const answerForm = (path: string, row: Record<string, unknown>, form: Record<string, string>) => {
  db.on(/^select .* from "delegation"\."authorizations"/, [row])
    .on(/^update "delegation"\."authorizations"/, [row])
    .on(/^delete from "delegation"\."authorizations"/, [row]);
  return formPost(path, { csrf: CSRF, authorization: String(row.id), ...form }, [
    `__Host-sk_connect_csrf=${CSRF}`,
    `__Host-sk_oauth_authz=${row.id}`,
  ]);
};

/** The sign-in for a token or a job, as the callback stores it. */
const signInRow = (resource: string) =>
  authorizationRow({
    resource,
    client_id: "",
    redirect_uri: "",
    requested_scope: holdsCommonData(account.groups) ? "common-data" : "",
  });

const linkToken = () => createHash("sha256").update(person).digest("base64url").slice(0, 22);

const openLink = (leaf: string) => askLink((token) => `/public-shares/${token}/${leaf}`);

const askLink = (pathOf: (token: string) => string) => () => {
  db.on(/from "public_sharing"\."public_shares"/, [
    {
      id: "s1",
      link_token: linkToken(),
      owner_user_id: person,
      app_id: APP,
      source_kind: "record",
      label_key: null,
      label_value: null,
      record_id: "r1",
      serves: "display",
      title: "A photo",
      item_id_salt: "ab",
      created_at_ms: Date.now(),
      expires_at_ms: null,
    },
  ]).on(/from "public_sharing"\."app_capabilities"/, [{ app_id: APP }]);
  const headers = { "x-starkeep-origin": ORIGIN_SECRET };
  return send({ method: "GET", path: pathOf(linkToken()), headers });
};

const PAGE_NOT_ALLOWED: PageAnswer = { status: 403, holds: NOT_ALLOWED };
const PAGE_UNREADABLE: PageAnswer = { status: 503, holds: "check this account&#39;s apps" };

/** The answers of a page or a form that names an app. */
const consentAnswers = (done: string): Record<AccountName, PageAnswer> => ({
  member: { status: 200, holds: done },
  "without common data": { ...PAGE_NOT_ALLOWED, lacks: "<textarea" },
  "without common data, with the app": { status: 200, holds: done },
  "without the app": PAGE_NOT_ALLOWED,
  "without common data and the app": PAGE_NOT_ALLOWED,
  "with an unreadable list": PAGE_UNREADABLE,
});

/** A sign-in redirects home, also when nobody could check the account's apps. */
const SIGNED_IN: PageAnswer = { status: 302 };
const CONNECT = [
  "isConnectPath(rawPath)",
  "isConnectRoute(method, rawPath)",
  "handleConnectRoute({ rawPath })",
];

/** A public link asks for no common data, because no token names the owner's groups. */
const LINK_ANSWERS: Record<AccountName, PageAnswer> = {
  // Past the decision, the database of this suite answers nothing more.
  member: { status: 500 },
  "without common data": { status: 500 },
  "without common data, with the app": { status: 500 },
  "without the app": { status: 404, holds: "This link does not exist or was turned off" },
  "without common data and the app": { status: 404 },
  "with an unreadable list": {
    status: 503,
    holds: "This link is unavailable right now. Try again",
  },
};
/** The address of a link's picture gives no reason. */
const PREVIEW_ANSWERS: Record<AccountName, PageAnswer> = {
  ...LINK_ANSWERS,
  "without the app": { status: 404, holds: "Not found" },
  "with an unreadable list": { status: 404, holds: "Not found" },
};
const LINK_PROOF = [/^select .* from "public_sharing"\."(public_shares|app_capabilities)"/];

/** A refusal of a consent form deletes the request, and only an unreadable list keeps it. */
const ANSWERED = ACCOUNT_NAMES.filter((who) => who !== "with an unreadable list");
const ANSWER_PROOF = [
  /^select .* from "delegation"\."authorizations"/,
  /from "platform"\."app_registry"/,
];

const DECIDING_REQUESTS: Record<string, DecidingRequest> = {
  "POST /apps/starkeep-drive/mobile/keys": {
    conditions: ["subPath === MOBILE_KEYS_ROUTE"],
    send: async () => {
      const token = await idToken(CLIENTS.mobile);
      const challenge = createHash("sha256").update(token).digest();
      const { chain } = authority.chain({ challenge });
      return send({
        method: "POST",
        path: `/apps/${DRIVE}/mobile/keys`,
        headers: { ...SYNC_HEADERS, "X-Starkeep-User-Token": token },
        body: JSON.stringify({ chain: chain.map((c) => c.toString("base64")) }),
      });
    },
    proof: [/^select .* from "platform"\."app_mobile_identities"/],
    answers: {
      member: { status: 200, holds: `"appId":"${APP}"` },
      "without common data": { status: 403, holds: `"code":"APP_NOT_ALLOWED"` },
      "without common data, with the app": { status: 200, holds: `"appId":"${APP}"` },
      "without the app": { status: 403, holds: `"code":"APP_NOT_ALLOWED"` },
      "without common data and the app": { status: 403, holds: `"code":"APP_NOT_ALLOWED"` },
      "with an unreadable list": { status: 503, holds: `"code":"ACCOUNT_APPS_UNAVAILABLE"` },
    },
    goesOn: ["member", "without common data, with the app"],
  },
  "GET /auth/callback": {
    conditions: ["isSignInRoute(method, rawPath)", "handleSignInRoute({ rawPath })"],
    send: () =>
      send({
        method: "GET",
        path: "/auth/callback",
        query: { state: PENDING.state, code: "the-code" },
        cookies: [pendingCookie("sk_sign_in", { ...PENDING, app: APP, return: `/apps/${APP}/` })],
      }),
    answers: {
      member: SIGNED_IN,
      "without common data": PAGE_NOT_ALLOWED,
      "without common data, with the app": SIGNED_IN,
      "without the app": PAGE_NOT_ALLOWED,
      "without common data and the app": PAGE_NOT_ALLOWED,
      "with an unreadable list": SIGNED_IN,
    },
    goesOn: [],
  },
  // The person picks the app on the page, so the form's answer decides.
  "GET /connect/callback, for a token": {
    conditions: CONNECT,
    send: () => connectCallback({ kind: "consent", app: APP, client: "x" }),
    answers: Object.fromEntries(
      ACCOUNT_NAMES.map((who) => [who, { status: 200, holds: "Signed in as", lacks: "<textarea" }]),
    ) as Record<AccountName, PageAnswer>,
    goesOn: ACCOUNT_NAMES,
  },
  "GET /connect/callback, for a job": {
    conditions: CONNECT,
    send: () =>
      connectCallback({
        kind: "job",
        app: APP,
        job: "digest",
        timeZone: "UTC",
        returnTo: `/apps/${APP}/`,
      }),
    proof: [/from "platform"\."app_registry"/],
    answers: consentAnswers("Signed in as"),
    goesOn: ["member", "without common data, with the app"],
  },
  "POST /connect/approve": {
    conditions: CONNECT,
    send: () => {
      db.on(/^insert into "delegation"\."grants"/, []);
      const path = "/connect/approve";
      const form = { app: APP, mode: "read", days: "90", client: "x" };
      return answerForm(path, signInRow(path), form);
    },
    answers: consentAnswers("Token created"),
    goesOn: ANSWERED,
    proof: ANSWER_PROOF,
  },
  "POST /connect/job/approve": {
    conditions: CONNECT,
    send: () => {
      db.on(/^select .* from "delegation"\."jobs"/, []).on(/^insert into "delegation"\."jobs"/, []);
      const path = "/connect/job/approve";
      return answerForm(path, signInRow(path), { app: APP, job: "digest", when: "manual" });
    },
    answers: consentAnswers("Background job on"),
    goesOn: ANSWERED,
    proof: ANSWER_PROOF,
  },
  // The page names no app and shows no data, so it opens for every account.
  "GET /connect/callback, for the connections page": {
    conditions: CONNECT,
    send: () => connectCallback({ kind: "list" }),
    answers: {
      member: { status: 302 },
      "without common data": { status: 302 },
      "without common data, with the app": { status: 302 },
      "without the app": { status: 302 },
      "without common data and the app": { status: 302 },
      "with an unreadable list": { status: 302 },
    },
    goesOn: [],
  },
  "POST /connect/authorize/approve": {
    conditions: CONNECT,
    send: () => {
      const form = { decision: "approve", mode: "read", days: "90" };
      return answerForm("/connect/authorize/approve", authorizationRow({}), form);
    },
    answers: {
      member: { status: 303 },
      "without common data": { status: 303 },
      "without common data, with the app": { status: 303 },
      "without the app": PAGE_NOT_ALLOWED,
      "without common data and the app": PAGE_NOT_ALLOWED,
      "with an unreadable list": PAGE_UNREADABLE,
    },
    goesOn: ANSWERED,
    proof: ANSWER_PROOF,
  },
  "POST /connect/token, with a code": {
    conditions: CONNECT,
    send: () => {
      const row = authorizationRow({
        mode: "read",
        days: 90,
        code_hash: hashCode(`code-of-${person}`),
        code_expires_at_ms: Date.now() + 60_000,
      });
      db.on(/^select .* from "delegation"\."authorizations"/, [row])
        .on(/^update "delegation"\."authorizations"/, [row])
        .on(/^insert into "delegation"\."(grants|refresh_tokens)"/, []);
      return formPost("/connect/token", {
        grant_type: "authorization_code",
        code: `code-of-${person}`,
        client_id: row.client_id,
        redirect_uri: row.redirect_uri,
        code_verifier: PENDING.verifier,
      });
    },
    proof: [
      /^select .* from "delegation"\."authorizations"/,
      /^select .* from "platform"\."app_registry"/,
    ],
    answers: {
      member: { status: 200, holds: "access_token" },
      "without common data": { status: 200, holds: "access_token" },
      "without common data, with the app": { status: 200, holds: "access_token" },
      "without the app": { status: 400, holds: "invalid_grant", lacks: "access_token" },
      "without common data and the app": { status: 400, holds: NOT_ALLOWED },
      "with an unreadable list": { status: 503, holds: "temporarily_unavailable" },
    },
    goesOn: ["member", "without common data", "without common data, with the app"],
  },
  "POST /connect/token, with a refresh token": {
    conditions: CONNECT,
    send: () => {
      const row = delegationRow(`oauth-of-${person}`);
      const token = {
        token_hash: "h",
        grant_id: row.id,
        app_id: APP,
        created_at_ms: Date.now(),
        expires_at_ms: row.expires_at_ms,
        rotated_at_ms: null,
      };
      db.on(/^select .* from "delegation"\."refresh_tokens"/, [token])
        .on(/^select .* from "delegation"\."grants"/, [row])
        .on(/^insert into "delegation"\."refresh_tokens"/, [])
        .on(/^update "delegation"\."refresh_tokens"/, [token]);
      return formPost("/connect/token", {
        grant_type: "refresh_token",
        refresh_token: "presented",
        client_id: row.client_id,
      });
    },
    proof: [/^select .* from "delegation"\."(refresh_tokens|grants)"/],
    answers: {
      member: { status: 200, holds: "access_token" },
      "without common data": { status: 400, holds: NOT_ALLOWED, lacks: "access_token" },
      "without common data, with the app": { status: 200, holds: "access_token" },
      "without the app": { status: 400, holds: NOT_ALLOWED },
      "without common data and the app": { status: 400, holds: NOT_ALLOWED },
      "with an unreadable list": { status: 503, holds: "temporarily_unavailable" },
    },
    goesOn: ["member", "without common data, with the app"],
  },
  // The page lists every token, also of an app that the account lost.
  "GET /connections": {
    conditions: CONNECT,
    send: async () => {
      db.on(/^select .* from "delegation"\."grants"/, [delegationRow("listed")]).on(
        /^select .* from "delegation"\."jobs"/,
        [],
      );
      return send({
        method: "GET",
        path: "/connections",
        cookies: [`__Host-sk_connections=${await idToken(CLIENTS.connectors)}`],
      });
    },
    answers: {
      member: { status: 200, holds: "<td>Active</td>" },
      "without common data": { status: 200, holds: "<td>No access</td>" },
      "without common data, with the app": { status: 200, holds: "<td>Active</td>" },
      "without the app": { status: 200, holds: "<td>No access</td>" },
      "without common data and the app": { status: 200, holds: "<td>No access</td>" },
      "with an unreadable list": { status: 200, holds: "<td>Active</td>" },
    },
    goesOn: ACCOUNT_NAMES,
  },
  // Everybody may end an access, as everybody may open the page.
  "POST /connections/<id>/revoke": {
    conditions: CONNECT,
    send: async () => {
      db.on(/^update "delegation"\."grants"/, [delegationRow("revoked")]).on(
        /^update "delegation"\."refresh_tokens"/,
        [],
      );
      return formPost("/connections/revoked/revoke", { csrf: CSRF }, [
        `__Host-sk_connect_csrf=${CSRF}`,
        `__Host-sk_connections=${await idToken(CLIENTS.connectors)}`,
      ]);
    },
    answers: {
      member: { status: 302 },
      "without common data": { status: 302 },
      "without common data, with the app": { status: 302 },
      "without the app": { status: 302 },
      "without common data and the app": { status: 302 },
      "with an unreadable list": { status: 302 },
    },
    goesOn: ACCOUNT_NAMES,
  },
  "POST /connections/jobs/<id>/revoke": {
    conditions: CONNECT,
    send: async () => {
      db.on(/^update "delegation"\."jobs"/, [jobRow("ended")]);
      return formPost("/connections/jobs/ended/revoke", { csrf: CSRF }, [
        `__Host-sk_connect_csrf=${CSRF}`,
        `__Host-sk_connections=${await idToken(CLIENTS.connectors)}`,
      ]);
    },
    answers: {
      member: { status: 302 },
      "without common data": { status: 302 },
      "without common data, with the app": { status: 302 },
      "without the app": { status: 302 },
      "without common data and the app": { status: 302 },
      "with an unreadable list": { status: 302 },
    },
    goesOn: ACCOUNT_NAMES,
  },
  // A new time for a job, which the dispatcher still refuses for a missing app.
  "POST /connections/jobs/<id>/schedule": {
    conditions: CONNECT,
    send: async () => {
      db.on(/^select .* from "delegation"\."jobs"/, [jobRow("moved")]).on(
        /^update "delegation"\."jobs"/,
        [],
      );
      return formPost(
        "/connections/jobs/moved/schedule",
        { csrf: CSRF, when: "daily", time: "08:00", tz: "UTC" },
        [
          `__Host-sk_connect_csrf=${CSRF}`,
          `__Host-sk_connections=${await idToken(CLIENTS.connectors)}`,
        ],
      );
    },
    answers: {
      member: { status: 302 },
      "without common data": { status: 302 },
      "without common data, with the app": { status: 302 },
      "without the app": { status: 302 },
      "without common data and the app": { status: 302 },
      "with an unreadable list": { status: 302 },
    },
    goesOn: ACCOUNT_NAMES,
  },
  "GET /public-shares/<token>/items": {
    conditions: ["publicItemsToken(rawPath)"],
    send: openLink("items"),
    proof: LINK_PROOF,
    answers: LINK_ANSWERS,
    goesOn: ["member", "without common data", "without common data, with the app"],
  },
  "GET /public-shares/<token>/file/<name>": {
    conditions: ["publicFileToken(rawPath)"],
    send: openLink("file/photo.jpg"),
    proof: LINK_PROOF,
    answers: LINK_ANSWERS,
    goesOn: ["member", "without common data", "without common data, with the app"],
  },
  "GET /public-shares/<token>/preview": {
    conditions: ["publicPreviewToken(rawPath)"],
    send: openLink("preview"),
    proof: LINK_PROOF,
    answers: PREVIEW_ANSWERS,
    goesOn: ["member", "without common data", "without common data, with the app"],
  },
  "GET /public-link-pages/apps/<app>/p/<token>": {
    conditions: ["isLinkPagePath(rawPath)", "answerLinkPage(…, rawPath, …)"],
    send: askLink((token) => `/public-link-pages/apps/${APP}/p/${token}`),
    proof: [...LINK_PROOF, /"link"\."page" from "platform"\."app_registry"/],
    answers: Object.fromEntries(
      ACCOUNT_NAMES.map((who) => [
        who,
        { status: 200, holds: "<title>The app's page</title>", lacks: "A photo" },
      ]),
    ) as Record<AccountName, PageAnswer>,
    goesOn: ["member", "without common data", "without common data, with the app"],
  },
};

describe("a request outside the apps' routes that decides about an account", () => {
  it.each(Object.entries(DECIDING_REQUESTS))(
    "%s answers each account as it must",
    async (_name, request) => {
      for (const who of ACCOUNT_NAMES) {
        actAs(who);
        const res = await request.send();
        const { status, holds, lacks } = request.answers[who];
        expect(res.statusCode, `${who}: ${res.body}`).toBe(status);
        if (holds) expect(res.body, who).toContain(holds);
        if (lacks) expect(res.body, who).not.toContain(lacks);
        if (request.goesOn.includes(who)) continue;
        expectNothingReached(who, request.proof ?? []);
      }
    },
  );
});

// ---------------------------------------------------------------------------
// Every route has an entry
// ---------------------------------------------------------------------------

/** Conditions of `handleEvent` whose routes decide nothing, with the reason. */
const DECIDES_NOTHING: Record<string, string> = {
  'rawPath === "/health"': "The cloud's health check names no person.",
  "rawPath === AUTH_CONFIG_ROUTE": "The answer is public and the same for everybody.",
  "isOAuthMetadataPath(rawPath)": "The answer is public and the same for everybody.",
  "handleOAuthMetadata(rawPath, …)": "The answer is public and the same for everybody.",
  'subPath === "/_starkeep"': "The path belongs to the platform and always answers 404.",
  'subPath.startsWith("/_starkeep/")': "The path belongs to the platform and always answers 404.",
};

/** Uses of the path that select no route, with what each one does. */
const OTHER_USES: Record<string, string> = {
  "isHealthRoute(method, rawPath)": "Lets the health checks answer during an update.",
  "parseAppPath(rawPath)": "Splits the path into the app and the route.",
  "isSyncClientRequest(…, subPath, syncVersion)": "Refuses a sync client of another version.",
  "verifyDelegation({ subPath })": "Proves an outside program or a job's run.",
  "verifyBrowserKey({ subPath })": "Proves a browser copy.",
  "verifyMobileSignature({ subPath })": "Proves a phone app.",
  "checkAppHmac(appId, method, subPath, normalizedHeaders, bodyBytes, hmacSecret)":
    "Proves an app's server.",
  "deviceMayCall(method, subPath)": "Refuses a route that a device may not call.",
  "asksFor(appId, subPath)": "Says whether the request asks for the app or for common data.",
  "sharedDataOf(subPath)": "Reads the ID of a set of users or of a group, for the decision.",
  "viewAddress(subPath)": "Reads the ID of a view, for the decision and for the closed list.",
  "subPath = plain.subPath": "Continues with a path from the closed list of a view.",
  "event = withPlainRequest(event, plain)": "Drops what the request itself asks for.",
  "withPlainRequest(event, plain)": "Drops what the request itself asks for.",
  "leadsToCommonData(appId, subPath)": "Refuses common data behind the decision.",
  "isPublicSharesPath(subPath)": "Keeps a phone app to its own public links.",
  "deviceWriteRefusal(method, subPath, bodyBytes)": "Refuses a device's write of platform files.",
  "appChannelPushRefusal(method, subPath, bodyBytes)": "Refuses common data on an app's channel.",
  "writeNoticeChannel(method, subPath, appId)": "Names the channel of a write's notice.",
  'subPath.slice("/data/public-shares/".length)': "Reads the ID from a path that matched.",
  "message with subPath": "Names the path in a message.",
  "event as unknown": "Tells an S3 event, which names a stored key and no path.",
  "signInCookieHeader(event)": "Reads the cookies.",
  "answersOnConnectAddress(method, rawPath)": "Refuses all but the consent pages on their domain.",
  "consentPlace({ rawPath })": "Forwards a consent page to its domain, or refuses the host.",
  "!parsed": "Refuses a path outside every app.",
};

/** The uses that `handleEvent` holds more than once: each door asks the first three for itself. */
const REPEATED: ReadonlySet<string> = new Set([
  "asksFor(appId, subPath)",
  "deviceMayCall(method, subPath)",
  "deviceWriteRefusal(method, subPath, bodyBytes)",
  "message with subPath",
  "event as unknown",
  "signInCookieHeader(event)",
  "viewAddress(subPath)",
  // The server's door lets the health check pass without a person.
  'subPath === "/health"',
]);

/** The routes outside `/apps` whose requests decide about no account, with the reason. */
const PAGES_WITHOUT_A_DECISION: ReadonlyArray<[method: string, path: string, reason: string]> = [
  ["GET", "/auth/start", "Nobody has signed in yet."],
  ["GET", "/auth/complete", "The callback decided before it stored the handoff."],
  ["GET", "/auth/sign-out", "Everybody may sign out."],
  ["GET", "/auth/signed-out", "Everybody may sign out."],
  ["GET", "/connect", "Nobody has signed in yet."],
  ["GET", "/connect/authorize", "Nobody has signed in yet."],
  ["GET", "/connect/job", "Nobody has signed in yet."],
  ["GET", "/connect/jwks.json", "The answer is public and the same for everybody."],
];

interface Named {
  condition: string;
  method?: string;
  path?: string;
}

const NAMED: readonly Named[] = [
  ...ROUTES.flatMap((r) =>
    r.conditions.map((condition) => ({ condition, method: r.method, path: r.subPath })),
  ),
  ...Object.values(DECIDING_REQUESTS).flatMap((r) =>
    r.conditions.map((condition) => ({ condition })),
  ),
  ...Object.keys({ ...DECIDES_NOTHING, ...OTHER_USES }).map((condition) => ({ condition })),
];

/** Whether an entry names the use, with a method and a path that meet the condition. */
const covers = (named: Named, use: PathUse) =>
  named.condition === use.text &&
  (!named.method || !use.method || named.method === use.method) &&
  (!named.path || !use.matches || use.matches(named.path));

/**
 * Whether another use asks the same and no method tells the two apart. Two
 * routes then share one condition, and a case may cover the wrong one.
 */
const isSecond = (use: PathUse, uses: readonly PathUse[]) =>
  !REPEATED.has(use.text) &&
  uses.some(
    (other) =>
      other !== use &&
      other.text === use.text &&
      (use.method === null || (other.method !== null && other.method === use.method)),
  );

const uncovered = (source: string) => {
  const uses = pathUses(source);
  return uses
    .filter((use) => !NAMED.some((named) => covers(named, use)) || isSecond(use, uses))
    .map((use) => `line ${use.line}: ${use.method ?? "any method"} ${use.text}`);
};

const SOURCE = readFileSync(new URL("../src/api-handler.ts", import.meta.url), "utf8");

describe("the list of routes (APP-DEV-516)", () => {
  it("names every condition on the path in handleEvent", () => {
    expect(uncovered(SOURCE)).toEqual([]);
  });

  it("names no condition that handleEvent lacks", () => {
    const uses = pathUses(SOURCE);
    const stale = NAMED.filter((named) => !uses.some((use) => covers(named, use)));
    expect(stale).toEqual([]);
  });

  it("fails for a new route, and names its condition", () => {
    const added = [
      ['method === "GET" && subPath === "/data/secrets"', 'GET subPath === "/data/secrets"'],
      // The same path with another method is another route.
      ['subPath === "/data/labels" && method === "PATCH"', 'PATCH subPath === "/data/labels"'],
      [
        "subPath.match(/^\\/data\\/albums\\/([^/]+)$/)",
        "any method subPath.match(/^\\/data\\/albums\\/([^/]+)$/)",
      ],
      ['rawPath.startsWith("/exports/")', 'any method rawPath.startsWith("/exports/")'],
      ["albumRouteOf(method, subPath)", "any method albumRouteOf(method, subPath)"],
      // The path under its other names, and the whole event.
      ['event.rawPath === "/exports"', 'any method event.rawPath === "/exports"'],
      ['event.rawPath.startsWith("/exports/")', 'event.rawPath.startsWith("/exports/")'],
      ['event["rawPath"] === "/exports"', 'event["rawPath"]'],
      ['event.requestContext.http.path === "/exports"', "event.requestContext.http.path ==="],
      ['parsed.subPath === "/data/x"', 'any method parsed.subPath === "/data/x"'],
      ["isAlbumRoute(event)", "any method isAlbumRoute(event)"],
      ["isAlbumRoute(parsed)", "any method isAlbumRoute(parsed)"],
      // The method and the path in one text.
      ['`${method} ${subPath}` === "GET /data/x"', '`${method} ${subPath}` === "GET /data/x"'],
      ["ROUTES[`${method} ${subPath}`]", "ROUTES[`${method} ${subPath}`]"],
      // A known path, with a method in another form or with none.
      [
        'method !== "GET" && subPath === "/data/labels"',
        'method !== "GET" subPath === "/data/labels"',
      ],
      ['WRITES.has(method) && subPath === "/data/labels"', "WRITES.has(method) subPath ==="],
      ['subPath === "/data/labels"', 'any method subPath === "/data/labels"'],
      ['isPublicSharesPath(subPath) && method === "PUT"', "any method isPublicSharesPath(subPath)"],
    ] as const;
    const anchor = 'if (method === "GET" && subPath === "/data/types") {';
    expect(SOURCE).toContain(anchor);
    for (const [condition, named] of added) {
      const source = SOURCE.replace(anchor, () => `if (${condition}) return ok({});\n${anchor}`);
      expect(uncovered(source), condition).toEqual([expect.stringMatching(/^line \d+: /)]);
      expect(uncovered(source)[0]).toContain(named);
    }
  });

  // A sign-in page has its path as a constant of the protocol package, and
  // the consent pages stand in the package's table.
  it("gives each sign-in and consent page a request or a reason", () => {
    const signIn = Object.entries(protocol)
      .filter(([name]) => /^AUTH_.*ROUTE$/.test(name))
      .map(([, path]) => String(path))
      .filter((path) => isSignInRoute("GET", path))
      .map((path) => `GET ${path}`);
    expect(signIn).toHaveLength(5);
    const pages = [
      ...signIn,
      ...protocol.CONSENT_ROUTES.map((r) => `${r.method} ${r.path.replace("{id}", "<id>")}`),
    ];
    const named = [
      ...Object.keys(DECIDING_REQUESTS).map((name) => name.split(", ")[0]!),
      ...PAGES_WITHOUT_A_DECISION.map(([method, path]) => `${method} ${path}`),
    ];
    expect(pages.filter((page) => !named.includes(page))).toEqual([]);
  });
});
