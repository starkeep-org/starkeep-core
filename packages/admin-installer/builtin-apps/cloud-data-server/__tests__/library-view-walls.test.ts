/**
 * The walls behind the decision about a view of another person's library
 * (STA-461). Each test switches the walls before it off, so one wall alone has to
 * hold. The decision itself stands in `request-scope.test.ts`, the closed list
 * in `library-views.test.ts`, the compiler's wall in `request-scope.types.test.ts`
 * and every route below a view in `every-route.test.ts`.
 *
 * The handler runs over its real database client and a stand-in `pg`, whose log
 * shows what each connection sends.
 */
import { generateKeyPairSync } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { S3Client } from "@aws-sdk/client-s3";
import {
  buildAccessGrants,
  canRead,
  canReadCategory,
  canWrite,
  canWriteCategory,
  EVERYONE_SET_ID,
  type AccessGrants,
} from "@starkeep/protocol-primitives";
import type { BrokerSubject } from "../src/api-handler.js";
import type { PlainRequest } from "../src/library-views.js";
import { appCall, context, setCloudEnv } from "./app-calls.js";
import { SYNC_HEADERS } from "./sync-headers.js";
import { testScope, testViewScope } from "./test-scope.js";
import { installUserTokenFixture, mintTestUserToken } from "./user-token.js";

const VIEW_ID = "22222222-2222-4222-8222-222222222222";
const HASH = "ab".repeat(32);

/** The stand-in database: each connection's session and statements, in order. */
const db = vi.hoisted(() => ({
  connections: [] as Array<{ session: string; sent: Array<string | { text: string }> }>,
  answer: (_text: string): Record<string, unknown>[] => [],
}));

vi.mock("@aws-sdk/dsql-signer", () => ({
  DsqlSigner: class {
    constructor(private readonly options: { credentials: { sessionToken: string } }) {}
    async getDbConnectAuthToken(): Promise<string> {
      return this.options.credentials.sessionToken;
    }
  },
}));
vi.mock("pg", async (importOriginal) => {
  const actual = await importOriginal<typeof import("pg")>();
  class Client {
    private readonly log: Array<string | { text: string }> = [];
    constructor(options: { password: string }) {
      db.connections.push({ session: options.password, sent: this.log });
    }
    on() {
      return this;
    }
    async connect() {}
    async query(statement: string | { text: string }) {
      this.log.push(statement);
      await new Promise((resolve) => setImmediate(resolve));
      const text = typeof statement === "string" ? statement : statement.text;
      return { rows: db.answer(text) };
    }
    async end() {}
  }
  return { ...actual, default: { ...actual.default, Client }, Client };
});

/** What the walls in front answer when a test switches them off. */
const off = vi.hoisted(() => ({
  closedList: null as PlainRequest | null,
  grants: null as AccessGrants | null,
}));
vi.mock("../src/library-views.js", async (original) => {
  const real = await original<typeof import("../src/library-views.js")>();
  const viewRead: typeof real.viewRead = (...args) =>
    off.closedList ? { kind: "records", query: {} } : real.viewRead(...args);
  const plainRequestOf: typeof real.plainRequestOf = (read) =>
    off.closedList ?? real.plainRequestOf(read);
  return { ...real, viewRead, plainRequestOf };
});
vi.mock("../src/access-enforcer.js", async (original) => {
  const real = await original<typeof import("../src/access-enforcer.js")>();
  const loadAccessGrants: typeof real.loadAccessGrants = async (...args) =>
    off.grants ?? (await real.loadAccessGrants(...args));
  return { ...real, loadAccessGrants };
});

const MANIFEST = JSON.stringify({
  infraRequirements: {
    fileAccess: [{ types: ["image/jpeg"], access: "readwrite" }],
    libraryViews: { labelKeys: [], tables: [] },
  },
});

const stsMock = mockClient(STSClient);
let mod: typeof import("../src/api-handler.js");
let access: typeof import("../src/access-enforcer.js");
let connection: typeof import("../src/database-connection.js");
/** Each session for the owner's library, and whether it carries a policy. */
const readsOnly = new Map<string, boolean>();
let step = 0;
/** New for each test, so nothing comes from the memory of another one. */
let owner = "";
let viewer = "";

beforeAll(async () => {
  setCloudEnv();
  process.env.CLOUDFRONT_SIGNING_PARAM = "/teststack/signing";
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
  });
  mockClient(SSMClient)
    .on(GetParameterCommand)
    .callsFake(async ({ Name }: { Name: string }) => ({
      Parameter: {
        Value: JSON.stringify(
          Name === "/teststack/signing"
            ? { keyPairId: "K1", domain: "cloud.example.com", privateKey }
            : { hmacSecret: "test-app-secret" },
        ),
      },
    }));
  mockClient(S3Client);
  for (const method of ["error", "warn", "log"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  await installUserTokenFixture();
  mod = await import("../src/api-handler.js");
  access = await import("../src/access-enforcer.js");
  connection = await import("../src/database-connection.js");
});

beforeEach(() => {
  step += 1;
  owner = `owner-${step}`;
  viewer = `viewer-${step}`;
  off.closedList = null;
  off.grants = null;
  db.connections.length = 0;
  db.answer = (text) => {
    if (text.includes('"platform"."library_views"')) {
      return [
        {
          id: VIEW_ID,
          owner_user_id: owner,
          viewer_user_id: viewer,
          app_id: "photos",
          manifest: MANIFEST,
        },
      ];
    }
    if (text.includes('"platform"."access_grants"')) {
      return [{ type_id: "image/jpeg", access: "readwrite" }];
    }
    return [];
  };
  let sessions = 0;
  readsOnly.clear();
  stsMock.reset();
  stsMock.on(AssumeRoleCommand).callsFake(async ({ Tags, Policy }) => {
    const token = `session-${step}-${++sessions}`;
    if (Tags?.[0]?.Value === owner) readsOnly.set(token, Policy !== undefined);
    return {
      Credentials: {
        AccessKeyId: "AKIAFAKE",
        SecretAccessKey: "fake-secret",
        SessionToken: token,
        Expiration: new Date(Date.now() + 900_000),
      },
    };
  });
});

async function call(who: string, method: string, path: string, body?: object) {
  const token = await mintTestUserToken({ sub: who, "cognito:groups": ["starkeep-users"] });
  const event = appCall("photos", method, path, token, body);
  event.headers = { ...event.headers, ...SYNC_HEADERS };
  return mod.handler(event, context);
}

/** One request of the viewer that goes past the closed list as `plain`. */
async function passing(method: string, subPath: string, body: object = {}) {
  off.closedList = {
    method,
    subPath,
    query: {},
    body: JSON.stringify(body),
  } as unknown as PlainRequest;
  return call(viewer, "GET", `/data/library-views/${VIEW_ID}/records`);
}

/** The sessions for the owner's library, as STS got them. */
const sessionsOfOwner = () =>
  stsMock
    .commandCalls(AssumeRoleCommand)
    .map((c) => c.args[0].input)
    .filter((input) => input.Tags?.some((tag) => tag.Value === owner));

/** What the connections on the owner's session sent, one list per connection. */
const sentOnView = () => {
  const { Tags } = sessionsOfOwner().at(-1)!;
  expect(Tags).toEqual([{ Key: "starkeep:userId", Value: owner }]);
  // The platform's own connection asks about the view and the accounts.
  return db.connections
    .map((c) => c.sent)
    .filter((sent) => sent.some((s) => typeof s !== "string" || /^(BEGIN READ ONLY)$/.test(s)));
};

const records = `/data/library-views/${VIEW_ID}/records`;

describe("the AWS session of a view", () => {
  it("carries the owner's tag and a policy that leaves it reading", async () => {
    expect((await call(viewer, "GET", records)).statusCode).toBe(200);
    expect(sessionsOfOwner()).toHaveLength(1);
    expect(JSON.parse(sessionsOfOwner()[0]!.Policy!)).toEqual({
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Action: "dsql:DbConnect",
          Resource: "arn:aws:dsql:us-east-1:123456789012:cluster/aurora",
        },
        {
          Effect: "Allow",
          Action: "s3:GetObject",
          Resource: `arn:aws:s3:::fake-bucket/common-data/${owner}/*`,
        },
      ],
    });
  });

  it.each(["the owner", "the viewer"])(
    "never comes from the memory of the other kind, when %s asks first",
    async (first) => {
      const own = () => call(owner, "GET", "/data/records");
      const view = () => call(viewer, "GET", records);
      for (const ask of first === "the owner" ? [own, view, own, view] : [view, own, view, own]) {
        expect((await ask()).statusCode).toBe(200);
      }
      // One session of each kind, then the memory.
      const policies = sessionsOfOwner().map((input) => input.Policy !== undefined);
      expect(policies).toEqual(first === "the owner" ? [false, true] : [true, false]);
      const kinds = db.connections
        .filter(({ session }) => readsOnly.has(session))
        .map(({ session, sent }) => [readsOnly.get(session), sent.includes("BEGIN READ ONLY")]);
      expect(kinds.some(([view]) => view) && kinds.some(([view]) => !view)).toBe(true);
      for (const [ofView, inReadOnly] of kinds) expect(inReadOnly).toBe(ofView);
    },
  );
});

describe("the database connection of a view", () => {
  /** Every statement stands alone between BEGIN READ ONLY and COMMIT. */
  function expectReadOnly(sent: Array<string | { text: string }>): void {
    expect(sent.length % 3).toBe(0);
    for (let i = 0; i < sent.length; i += 3) {
      expect(sent[i]).toBe("BEGIN READ ONLY");
      expect(sent[i + 1]).toMatchObject({ queryMode: "extended" });
      expect((sent[i + 1] as { text: string }).text).toMatch(/^select /);
      expect(sent[i + 2]).toBe("COMMIT");
    }
  }

  it("runs each statement in a read-only transaction of its own", async () => {
    expect((await call(viewer, "GET", records)).statusCode).toBe(200);
    const connections = sentOnView();
    expect(connections.length).toBeGreaterThanOrEqual(2);
    connections.forEach(expectReadOnly);
  });

  it("keeps two reads at once in two transactions, one after the other", async () => {
    const log: string[] = [];
    const inTurn = connection.oneAfterTheOther();
    const client = {
      query: async (statement: string | { text: string }) => {
        log.push(typeof statement === "string" ? statement : statement.text);
        await new Promise((resolve) => setImmediate(resolve));
        if (log.at(-1) === "select fails") throw new Error("refused");
        return { rows: [] };
      },
    } as unknown as Parameters<typeof connection.queryReadOnly>[0];
    const read = (text: string) => inTurn(() => connection.queryReadOnly(client, text));
    const results = await Promise.allSettled([
      read("select 1"),
      read("select fails"),
      read("select 2"),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect(log).toEqual([
      ...["BEGIN READ ONLY", "select 1", "COMMIT"],
      ...["BEGIN READ ONLY", "select fails", "ROLLBACK"],
      ...["BEGIN READ ONLY", "select 2", "COMMIT"],
    ]);
  });

  it("sends no write, with the closed list and the types switched off", async () => {
    off.grants = buildAccessGrants([], { allAccess: true });
    db.answer = ((answer) => (text: string) =>
      /^select .* from "common_data"\."records"/.test(text) ? [recordRow()] : answer(text))(
      db.answer,
    );
    // The same requests change the owner's library for the owner.
    const writes: Array<[string, string, object?]> = [
      ["DELETE", "/data/records/r1"],
      ["POST", "/data/labels", { labels: [{ recordId: "r1", key: "album", value: "x" }] }],
    ];
    for (const [method, path, body] of writes) {
      db.connections.length = 0;
      const res = await passing(method, path, body);
      expect(res.statusCode, `${method} ${path}: ${res.body}`).toBeGreaterThanOrEqual(400);
      const everything = db.connections.flatMap((c) => c.sent.map((s) => JSON.stringify(s)));
      expect(everything.filter((s) => /insert |update "|delete from/i.test(s))).toEqual([]);
    }
  });

  it("holds for a kind of session that nobody named, too", () => {
    const kinds = [null, "own", "set", "view", "", "Own", "another"];
    expect(kinds.filter(connection.onlyReads)).toEqual(["view", "", "Own", "another"]);
  });

  it("refuses every text that does not start as a SELECT", () => {
    for (const text of [
      "INSERT INTO t VALUES (1)",
      "update t set a = 1",
      " DELETE FROM t",
      "WITH gone AS (DELETE FROM t RETURNING *) SELECT * FROM gone",
      "BEGIN",
      "COMMIT; DELETE FROM t",
      "/* select */ DELETE FROM t",
      "",
    ]) {
      expect(() => connection.assertViewReads(text), text).toThrow("a view only reads");
    }
    expect(() => connection.assertViewReads('select * from "t"')).not.toThrow();
  });
});

describe("the database connection of each kind of session", () => {
  const text = (name: string, primaryKey = false) => ({ name, type: "text", primaryKey });
  const columns = [text("id", true), text("title")];
  const TABLES = JSON.stringify([{ name: "todos", columns, pkColumns: ["id"] }]);
  const SHARED = JSON.stringify([
    { name: "todos", changeBy: "everyone", columns, pkColumns: ["id"] },
  ]);
  const row = { id: "1", title: "Buy milk" };
  const isInsert = (statement: string | { text: string }) =>
    typeof statement === "string" && /^insert into "app_data"\."photos__/.test(statement);

  beforeEach(() => {
    db.answer = ((answer) => (text: string) => {
      if (text.includes("app_syncable_namespaces")) {
        return [
          {
            app_id: "photos",
            tables_json: TABLES,
            files_enabled: false,
            shared_tables_json: SHARED,
          },
        ];
      }
      return isInsert(text) ? [{ written: 1 }] : answer(text);
    })(db.answer);
  });

  it.each([
    ["the entries that all users share", `/app-data/sets/${EVERYONE_SET_ID}/db/todos`],
    ["the person's own rows", "/app-data/db/todos"],
  ])("lets a write of %s go out as one transaction", async (_what, path) => {
    const res = await call(viewer, "POST", path, { row });
    expect(res, res.body).toMatchObject({ statusCode: 200 });
    const writing = db.connections.map(({ sent }) => sent).filter((sent) => sent.some(isInsert));
    expect(writing).toHaveLength(1);
    const sent = writing[0]!;
    const begin = sent.indexOf("BEGIN");
    const commit = sent.indexOf("COMMIT");
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(sent.findIndex(isInsert)).toBeGreaterThan(begin);
    expect(commit).toBeGreaterThan(sent.findIndex(isInsert));
    expect(sent).not.toContain("BEGIN READ ONLY");
  });

  it("refuses the same write through a view", async () => {
    const res = await passing("POST", "/app-data/db/todos", { row });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    const sent = db.connections.flatMap((c) => c.sent);
    expect(sent).not.toContain("BEGIN");
    expect(sent.filter(isInsert)).toEqual([]);
  });
});

function recordRow(): Record<string, unknown> {
  const at = "0190000000000:0000:a-computer";
  return {
    user_id: owner,
    id: "r1",
    type: "image/jpeg",
    created_at: at,
    updated_at: at,
    node_id: "a-computer",
    deleted_at: null,
    version: 1,
    content_hash: HASH,
    object_storage_key: `common-data/${owner}/image/ab/${HASH}`,
    mime_type: "image/jpeg",
    size_bytes: 3,
    original_filename: "a.jpg",
    origin_app_id: "photos",
    parent_id: null,
    stand_in_role: null,
    self_canonical: null,
  };
}

describe("the types of a view", () => {
  const client = (rows: Record<string, unknown>[]) => ({
    query: async () => ({ rows }),
    end: async () => {},
  });
  const rows = [
    { type_id: "image/jpeg", access: "readwrite" },
    { type_id: "video/mp4", access: "readwrite" },
    { type_id: "document/pdf", access: "read" },
  ];

  it("are for reading alone, and only of the categories that the view opens", async () => {
    const own = await access.loadAccessGrants(client(rows), testScope("photos", "ada"));
    expect(canWrite(own, "image/jpeg")).toBe(true);
    const scope = testViewScope("photos", "bob", "ada", { categories: ["image", "video"] });
    const grants = await access.loadAccessGrants(client(rows), scope);
    for (const type of ["image/jpeg", "video/mp4", "document/pdf"]) {
      expect(canRead(grants, type), type).toBe(type !== "document/pdf");
      expect(canWrite(grants, type), type).toBe(false);
    }
    for (const category of ["image", "video", "document", "other"]) {
      expect(canReadCategory(grants, category), category).toBe(/^(image|video)$/.test(category));
      expect(canWriteCategory(grants, category), category).toBe(false);
    }
  });

  it("are none for Drive, whose access to everything includes writing", async () => {
    const scope = testViewScope("starkeep-drive", "bob", "ada", { categories: ["image"] });
    const grants = await access.loadAccessGrants(client(rows), scope);
    expect(grants.allAccess).toBe(false);
    expect(canRead(grants, "image/jpeg")).toBe(false);
    expect(canWrite(grants, "image/jpeg")).toBe(false);
  });
});

describe("the file keys and links of a view", () => {
  const everything = buildAccessGrants([], { allAccess: true });
  const reached = (reaches: "own" | "view"): BrokerSubject => ({
    appId: "photos",
    libraryId: testScope("photos", "ada").libraryId,
    commonData: true,
    reaches,
  });
  const file = `common-data/ada/image/ab/${HASH}`;
  const appFile = "apps/photos/ada/syncable/cover";

  it("name common data for reading, whatever the app may do", () => {
    const allowed = (reaches: "own" | "view", key: string, mode: "read" | "write") =>
      mod.parseObjectKey(reached(reaches), key, everything, mode).ok;
    for (const [key, mode, view] of [
      [file, "read", true],
      [file, "write", false],
      [appFile, "read", false],
      [appFile, "write", false],
    ] as const) {
      expect(allowed("own", key, mode), key).toBe(true);
      expect(allowed("view", key, mode), `${mode} ${key}`).toBe(view);
    }
    expect(allowed("view", file.replace("ada", "bob"), "read")).toBe(false);
  });

  it("get no key for an upload, with the closed list and the types switched off", async () => {
    off.grants = everything;
    const key = file.replace("ada", owner);
    for (const [method, path] of [
      ["POST", "/files/presign"],
      ["POST", "/files/multipart/presign"],
      ["POST", "/files/multipart/complete"],
      ["DELETE", `/files/${key}`],
      ["DELETE", `/files/${appFile.replace("ada", owner)}`],
      ["GET", `/files/${appFile.replace("ada", owner)}/presign`],
    ] as const) {
      const res = await passing(method, path, { key, contentType: "image/jpeg", parts: [] });
      expect(res.statusCode, `${method} ${path}: ${res.body}`).toBe(403);
    }
    const batch = await passing("POST", "/files/presign-batch", { items: [{ key }] });
    expect(batch.body).not.toContain("X-Amz-Signature");
    expect(JSON.parse(batch.body)).toMatchObject({ answers: [{ status: "error" }] });
  });

  it.each([1, 60, 3_600, 3_601, 21_600, 1e12, Infinity, NaN])(
    "live an hour at most when %d seconds are asked for, and an own link as long as asked",
    async (asked) => {
      const lifeOf = async (reaches: "own" | "view") => {
        const signed = await mod.signCommonDataCloudFrontUrl(
          reached(reaches),
          file,
          everything,
          asked,
        );
        if (!signed.ok) throw new Error(signed.message);
        return Number(new URL(signed.url).searchParams.get("Expires")) - Date.now() / 1000;
      };
      const view = await lifeOf("view");
      expect(view).toBeGreaterThanOrEqual(-1);
      expect(view).toBeLessThanOrEqual(3_601);
      if (Number.isFinite(asked) && asked < 1e12) {
        expect(Math.abs((await lifeOf("own")) - asked)).toBeLessThanOrEqual(2);
        expect(Math.abs(view - Math.min(asked, 3_600))).toBeLessThanOrEqual(2);
      }
    },
  );
});
