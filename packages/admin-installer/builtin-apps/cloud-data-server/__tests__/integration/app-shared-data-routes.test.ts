/**
 * App shared data through the broker's routes (STA-463): the entries that all
 * users of an app keep together, and the names of these people. The app client
 * sends each request as an app's server does. The installer's own statements
 * make the tables, and PGlite runs every statement of the broker.
 *
 * What two requests at the same moment do is in `app-shared-entries.test.ts` of
 * `storage-aurora-dsql`, because PGlite has one connection.
 */
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { S3Client } from "@aws-sdk/client-s3";
import { PGlite } from "@electric-sql/pglite";
import {
  addSharedEntry,
  changeSharedEntry,
  deleteSharedEntry,
  listPeople,
  listSharedEntries,
  putSharedEntry,
  signedFetch,
  type SharedDataCaller,
} from "@starkeep/app-client";
import type { AppSharedTable, SyncableTable } from "@starkeep/admin-manifest";
import {
  EVERYONE_SET_ID,
  SHARED_ENTRY_MAX_BYTES,
  deserializeHLC,
  mobileSignedMessage,
  serializeHLC,
  sharedEntryBytes,
  type SharedExchangeAnswer,
} from "@starkeep/protocol-primitives";
import { nodeSqliteDriver } from "@starkeep/storage-sqlite/node";
import {
  createBrowserNode,
  syncBothChannels,
  type BrowserNode,
} from "../../../../../app-client/src/browser/node.js";
import { dropAllUserSchemas } from "../../../../../storage-aurora-dsql/__tests__/pglite-reset.js";
import type { APIGatewayEvent, LambdaContext } from "../../src/handler-utils.js";
import { __resetAccountAppsForTests } from "../../src/account-apps.js";
import { installUserTokenFixture, mintTestUserToken } from "../user-token.js";
import { PUSH_ENV } from "../notice-harness.js";
import { SYNC_HEADERS } from "../sync-headers.js";

const state = vi.hoisted(() => ({
  pg: null as unknown as import("@electric-sql/pglite").PGlite,
  /** The role of the connection that sent the last statement, or null between requests. */
  role: null as string | null,
  /** What a connection of the broker does with a statement. */
  answer: async (_text: string, _values?: unknown[]): Promise<{ rows: unknown[] }> => ({
    rows: [],
  }),
}));
vi.mock("@aws-sdk/dsql-signer", () => ({
  DsqlSigner: class {
    getDbConnectAuthToken = async () => "fake-token";
    getDbConnectAdminAuthToken = async () => "fake-token";
  },
}));
// The installer's pool, on the same PGlite that the broker reads.
vi.mock("pg", async (original) => {
  async function query(config: string | { text: string }, values?: unknown[]) {
    const text = typeof config === "string" ? config : config.text;
    if (/AWS IAM|sys\.iam_pg_role_mappings/.test(text)) return { rows: [], rowCount: 0 };
    const result = await state.pg.query(text.replace(/\bINDEX ASYNC\b/g, "INDEX"), values);
    return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
  }
  class Pool {
    query = query;
    connect = async () => ({ query, release() {} });
    end = async () => {};
    on = () => this;
  }
  // The broker opens its own connections, so its real client factory runs here,
  // and each statement runs with the rights of the connection's role.
  class Client {
    constructor(private readonly options: { user: string }) {}
    on = () => this;
    connect = async () => {};
    end = async () => {};
    async query(statement: string | { text: string; values?: unknown[] }, values?: unknown[]) {
      if (state.role !== this.options.user) {
        await state.pg.exec(`SET ROLE "${this.options.user}"`);
        state.role = this.options.user;
      }
      return typeof statement === "string"
        ? state.answer(statement, values)
        : state.answer(statement.text, statement.values);
    }
  }
  const real = await original<{ default: object }>();
  return { ...real, default: { ...real.default, Pool, Client }, Pool, Client };
});

import { runAppInstallDdl } from "../../../../src/dsql-ddl";
import { initializeCloudSchema } from "../../../../src/dsql-schema-init";

const ssmMock = mockClient(SSMClient);
const stsMock = mockClient(STSClient);
const s3Mock = mockClient(S3Client);
const context: LambdaContext = {
  invokedFunctionArn: "arn:aws:lambda:us-east-1:123456789012:function:teststack-cds",
};
const cluster = {
  hostname: "fake.dsql.us-east-1.on.aws",
  region: "us-east-1",
  stackPrefix: "teststack",
  accountId: "123456789012",
  credentials: { accessKeyId: "AKIA", secretAccessKey: "secret" },
};

const APP = "league";
const DEVICE_CLIENT = "test-device-client";
const ORIGIN_SECRET = "o".repeat(40);
const CLOUD = "https://cloud.execute-api.test";
/** Sam and Kim use the app, and Ada administers the cloud and uses the app, too. */
const PEOPLE = {
  sam: { groups: ["starkeep-users"], name: "Sam" },
  kim: { groups: ["starkeep-users"], name: "Kim" },
  ada: { groups: ["starkeep-users", "starkeep-admins"], name: "Ada" },
  leo: { groups: ["starkeep-users"], name: "Leo" },
  // Neither uses the app: one has a name, and one has none.
  zoe: { groups: ["starkeep-users"], name: "Zoe" },
  max: { groups: [] as string[], name: null },
};
type PersonName = keyof typeof PEOPLE;

const text = (name: string, primaryKey = false) =>
  ({ name, type: "text", notNull: primaryKey, primaryKey }) as const;
const personal = (name: string): SyncableTable => ({
  name,
  columns: [text("id", true), text("title")],
  indexes: [],
});
const shared = (
  name: string,
  changeBy: AppSharedTable["changeBy"],
  offline?: boolean,
): AppSharedTable => ({
  name,
  columns: [
    text("id", true),
    { name: "title", type: "text", notNull: true, primaryKey: false },
    text("place"),
  ],
  indexes: [],
  changeBy,
  ...(offline === undefined ? {} : { offline }),
});

type HandlerModule = typeof import("../../src/api-handler.js");
let mod: HandlerModule;
const callers = {} as Record<PersonName, SharedDataCaller & { userToken: string }>;
/** Refuses a statement of the broker. Without a `failure`, the database is not there. */
let failing: RegExp | null = null;
let failure: Error | null = null;
/** How many bytes the database sent to the broker. */
let loaded = 0;
const sent: string[] = [];

const install = (appId: string, own: SyncableTable[], ours: AppSharedTable[], files = false) =>
  runAppInstallDdl(cluster, appId, [], false, own, files, [], false, ours);

/** The gateway: a request of the app client becomes the event of the function. */
async function gateway(url: URL, init: RequestInit = {}): Promise<Response> {
  // The gateway hands the cookies over beside the headers.
  const { cookie, ...headers } = Object.fromEntries(new Headers(init.headers));
  const answered = mod.handler(
    {
      rawPath: url.pathname,
      requestContext: {
        http: { method: init.method ?? "GET" },
        domainName: "cloud.execute-api.test",
      },
      headers: { ...SYNC_HEADERS, ...headers },
      ...(cookie ? { cookies: cookie.split("; ") } : {}),
      queryStringParameters: Object.fromEntries(url.searchParams),
      ...(init.body ? { body: String(init.body) } : {}),
    } as unknown as APIGatewayEvent,
    context,
  );
  const res = await answered.finally(async () => {
    await state.pg.exec("RESET ROLE");
    state.role = null;
  });
  return new Response(res.body, { status: res.statusCode, headers: res.headers });
}

beforeAll(async () => {
  Object.assign(process.env, {
    STACK_PREFIX: "teststack",
    AURORA_ENDPOINT: "pglite.test",
    S3_BUCKET: "fake-bucket",
    AWS_REGION: "us-east-1",
    STARKEEP_APP_CLIENT_MODE: "cloud",
    STARKEEP_DEVICE_USER_POOL_CLIENT_ID: DEVICE_CLIENT,
    STARKEEP_ORIGIN_SECRET: ORIGIN_SECRET,
    ...PUSH_ENV,
  });
  for (const method of ["error", "warn", "log"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  mod = await import("../../src/api-handler.js");
  await installUserTokenFixture();
  const withKeys = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return url.origin === CLOUD ? gateway(url, init) : withKeys(input, init);
  });
  for (const [id, { groups }] of Object.entries(PEOPLE)) {
    callers[id as PersonName] = {
      userToken: await mintTestUserToken({ sub: id, "cognito:groups": groups }),
      creds: credsOf(APP),
    };
  }
  state.pg = new PGlite();
  await state.pg.waitReady;
  state.answer = async (sql, values) => {
    sent.push(sql);
    if (failing?.test(sql)) throw failure ?? new Error("Connection terminated unexpectedly");
    const result = await state.pg.query(sql, values);
    const rows = result.rows as Record<string, unknown>[];
    for (const row of rows) loaded += sharedEntryBytes(Object.values(row));
    return { rows };
  };
});
afterAll(async () => {
  delete process.env.STARKEEP_APP_CLIENT_MODE;
  await state.pg.close();
});

const credsOf = (appId: string) => ({
  appId,
  hmacSecret: `secret-${appId}`,
  dataServerUrl: `${CLOUD}/apps/${appId}`,
});

beforeEach(async () => {
  failing = null;
  failure = null;
  sent.length = 0;
  await dropAllUserSchemas(state.pg);
  const { rows } = await state.pg.query<{ r: string }>(
    `SELECT rolname AS r FROM pg_roles WHERE rolname LIKE 'teststack%'`,
  );
  for (const { r } of rows) await state.pg.exec(`DROP OWNED BY "${r}"; DROP ROLE "${r}"`);
  await initializeCloudSchema({ ...cluster, migrate: { allowBreaking: true } });
  // Starkeep Drive reads the accounts and the names.
  await runAppInstallDdl(cluster, "starkeep-drive", [], true, [], false, [], false);
  await install(
    APP,
    [personal("drafts")],
    [shared("results", "author"), shared("todos", "everyone")],
  );
  await install("planner", [personal("todos")], []);
  for (const [id, { name }] of Object.entries(PEOPLE)) {
    const all = id !== "zoe" && id !== "max";
    await state.pg.query(
      `INSERT INTO platform.accounts (user_id, all_apps, display_name)
      VALUES ($1, $2, $3)`,
      [id, all, name],
    );
  }
  await allow("leo", [APP]);
  await allow("zoe", ["planner"]);

  for (const mock of [ssmMock, stsMock, s3Mock]) mock.reset();
  ssmMock.on(GetParameterCommand).callsFake(async ({ Name }: { Name: string }) => ({
    Parameter: { Value: JSON.stringify({ hmacSecret: `secret-${Name.split("/").pop()!}` }) },
  }));
  stsMock.on(AssumeRoleCommand).resolves({
    Credentials: {
      AccessKeyId: "AKIAFAKE",
      SecretAccessKey: "fake-secret",
      SessionToken: "fake-token",
      Expiration: new Date(Date.now() + 900_000),
    },
  });
});

afterEach(() => {
  // The deployed broker warns of two statements at once on one connection.
  const warned = vi.mocked(console.warn).mock.calls.map(([line]) => String(line));
  expect(warned.filter((line) => line.startsWith("[pg-overlap]"))).toEqual([]);
  // No request of this suite reaches a file.
  expect(s3Mock.calls()).toHaveLength(0);
});

/** Give an account these apps and no other, as Starkeep Admin stores them. */
async function allow(id: PersonName, apps: string[]): Promise<void> {
  await state.pg.query(`UPDATE platform.accounts SET all_apps = false WHERE user_id = $1`, [id]);
  await state.pg.query(`DELETE FROM platform.app_entitlements WHERE user_id = $1`, [id]);
  for (const app of apps) {
    await state.pg.query(`INSERT INTO platform.app_entitlements VALUES ($1, $2)`, [id, app]);
  }
  // Two minutes later, no container remembers the old choice.
  __resetAccountAppsForTests();
}

/** One request of the app's server for a person, past the functions of the client. */
async function ask(
  id: PersonName,
  method: string,
  path: string,
  body?: unknown,
  appId = APP,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await signedFetch(credsOf(appId), path, {
    method,
    headers: { "X-Starkeep-User-Token": callers[id].userToken },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const SET = `/app-data/sets/${EVERYONE_SET_ID}`;
const add = (id: PersonName, table: string, row: Record<string, unknown>) =>
  addSharedEntry(APP, table, row, callers[id]);
const seen = async (id: PersonName, table: string) => {
  const page = await listSharedEntries(APP, table, callers[id], { order: [{ col: "id" }] });
  if (!page.ok) throw new Error(JSON.stringify(page));
  return page.value.entries.map(
    (e) => `${String(e["id"])} ${String(e["title"])} (${e.created_by})`,
  );
};
const NOT_AUTHOR = { ok: false, reason: "not-author", status: 403 };
/** Every row of the app and of the other app, personal and shared. */
const everything = async () => {
  const rows: Record<string, unknown> = {};
  for (const table of [
    "league__drafts",
    "league___starkeep_set_todos",
    "league___starkeep_set_results",
    "planner__todos",
  ]) {
    rows[table] = (
      await state.pg.query(`SELECT * FROM app_data.${table} ORDER BY user_id, id`)
    ).rows;
  }
  return rows;
};

describe("entries that all users of an app read and change together", () => {
  it("show what another member added at the next load (APP-DATA-624)", async () => {
    expect(await add("sam", "todos", { id: "1", title: "Buy milk" })).toMatchObject({
      ok: true,
      value: { added: true },
    });
    await add("kim", "todos", { id: "2", title: "Buy stamps" });
    expect(await seen("sam", "todos")).toEqual(["1 Buy milk (sam)", "2 Buy stamps (kim)"]);
    expect(await seen("kim", "todos")).toEqual(await seen("sam", "todos"));
  });

  it("list the one set that the person belongs to", async () => {
    expect(await ask("sam", "GET", "/app-data/sets")).toEqual({
      status: 200,
      body: { sets: [{ id: EVERYONE_SET_ID, kind: "everyone" }] },
    });
  });

  it("never mix with personal rows, in either direction or through a join (APP-DATA-625)", async () => {
    for (const id of ["sam", "kim"] as const) {
      const row = { id: "1", title: `${id}'s` };
      expect((await ask(id, "POST", "/app-data/db/drafts", { row })).status).toBe(200);
      await add(id, "todos", { ...row, id: `t-${id}` });
    }
    const before = await everything();
    const row = { id: "1", title: "wrong place" };
    const where = { id: "1" };
    const joined = (table: string) =>
      new URLSearchParams({
        join: JSON.stringify([{ kind: "left", table, on: { id: "id" }, as: "other" }]),
      }).toString();
    for (const [method, path, body] of [
      ["GET", "/app-data/db/todos"],
      ["POST", "/app-data/db/todos", { row }],
      ["PATCH", "/app-data/db/todos", { where, patch: { title: "x" } }],
      ["DELETE", "/app-data/db/todos", { where }],
      ["GET", "/app-data/db/_starkeep_set_todos"],
      ["GET", `${SET}/db/drafts`],
      ["POST", `${SET}/db/drafts`, { row }],
      ["PATCH", `${SET}/db/drafts`, { where, patch: { title: "x" } }],
      ["DELETE", `${SET}/db/drafts`, { where }],
      ["GET", `${SET}/db/_starkeep_set_todos`],
    ] as const) {
      const answer = await ask("sam", method, path, body);
      expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.body)}`).toBe(400);
      expect(answer.body["error"], path).toMatch(/did not declare/);
    }
    for (const path of [
      `/app-data/db/drafts?${joined("todos")}`,
      `${SET}/db/todos?${joined("drafts")}`,
    ]) {
      const answer = await ask("sam", "GET", path);
      expect(answer.status, `${path}: ${JSON.stringify(answer.body)}`).toBe(400);
      expect(answer.body["error"], path).toMatch(/did not declare/);
    }
    expect(await everything()).toEqual(before);
    // The same person reads each kind at its own address.
    const own = await ask("sam", "GET", "/app-data/db/drafts");
    expect(own.body["rows"]).toMatchObject([{ id: "1", title: "sam's" }]);
    expect(await seen("sam", "todos")).toEqual(["t-kim kim's (kim)", "t-sam sam's (sam)"]);
  });

  it("take their times after the last ones of the set, and never move a personal row's time", async () => {
    // Another container, whose clock ran an hour ahead, wrote the last entry of the set.
    const ahead = Date.now() + 3_600_000;
    await install("fresh", [personal("drafts")], [shared("todos", "everyone")]);
    await state.pg.query(
      `INSERT INTO app_data.fresh___starkeep_node_watermarks (user_id, table_name, node_id, updated_at)
       VALUES ($1, '_starkeep_set_todos', 'cloud-other', $2)`,
      [EVERYONE_SET_ID, serializeHLC({ wallTime: ahead, counter: 0, nodeId: "cloud-other" })],
    );
    const row = { id: "1", title: "x" };
    const timeAt = async (path: string) => {
      expect((await ask("sam", "POST", path, { row }, "fresh")).status).toBe(200);
      const { body } = await ask("sam", "GET", path, undefined, "fresh");
      const [stored] = body["rows"] as { updated_at: string }[];
      return deserializeHLC(stored!.updated_at).wallTime;
    };
    expect(await timeAt(`${SET}/db/todos`)).toBeGreaterThanOrEqual(ahead);
    expect(await timeAt("/app-data/db/drafts")).toBeLessThan(ahead);
  });

  it("send no notice, and open a session of the set that reaches no file", async () => {
    await install("unopened", [], [shared("todos", "everyone")]);
    await addSharedEntry(
      "unopened",
      "todos",
      { id: "1", title: "x" },
      {
        ...callers.sam,
        creds: credsOf("unopened"),
      },
    );
    const sessions = stsMock
      .commandCalls(AssumeRoleCommand)
      .map((c) => c.args[0].input)
      .filter((input) => input.RoleArn!.endsWith("-app-unopened-role"));
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.Tags).toEqual([{ Key: "starkeep:userId", Value: EVERYONE_SET_ID }]);
    const { Statement } = JSON.parse(sessions[0]!.Policy!) as { Statement: { Action: string }[] };
    expect(Statement.map((s) => s.Action)).toEqual(["dsql:DbConnect"]);
  });
});

describe('a table with the rule "author"', () => {
  it("refuses every change of another member, also with a changed page (APP-DATA-626)", async () => {
    await add("kim", "results", { id: "1", title: "42 points" });
    await add("kim", "results", { id: "2", title: "deleted" });
    await deleteSharedEntry(APP, "results", { id: "2" }, callers.kim);
    const before = await everything();
    for (const attempt of [
      () => changeSharedEntry(APP, "results", { id: "1" }, { title: "7 points" }, callers.sam),
      () => deleteSharedEntry(APP, "results", { id: "1" }, callers.sam),
      () => putSharedEntry(APP, "results", { id: "1", title: "7", created_by: "sam" }, callers.sam),
      () => putSharedEntry(APP, "results", { id: "2", title: "7 points" }, callers.sam),
      () => add("sam", "results", { id: "1", title: "7 points" }),
    ]) {
      expect(await attempt()).toMatchObject(NOT_AUTHOR);
    }
    expect(await everything()).toEqual(before);
    expect(await seen("sam", "results")).toEqual(["1 42 points (kim)"]);
  });

  it("lets the author change, delete and add again (APP-DATA-627)", async () => {
    await add("sam", "results", { id: "1", title: "first" });
    for (const step of [
      () => changeSharedEntry(APP, "results", { id: "1" }, { title: "second" }, callers.sam),
      () => deleteSharedEntry(APP, "results", { id: "1" }, callers.sam),
      () => putSharedEntry(APP, "results", { id: "1", title: "third" }, callers.sam),
    ]) {
      expect(await step()).toMatchObject({ ok: true });
    }
    expect(await seen("kim", "results")).toEqual(["1 third (sam)"]);
  });

  it("lets an admin delete an entry and change none (APP-DATA-628)", async () => {
    await add("sam", "results", { id: "1", title: "one" });
    await add("sam", "results", { id: "2", title: "two" });
    expect(
      await changeSharedEntry(APP, "results", { id: "1" }, { title: "x" }, callers.ada),
    ).toMatchObject(NOT_AUTHOR);
    expect(await deleteSharedEntry(APP, "results", { id: "2" }, callers.ada)).toMatchObject({
      ok: true,
    });
    expect(await seen("kim", "results")).toEqual(["1 one (sam)"]);
  });

  it("follows a changed rule, and keeps entries and authors (APP-LIFE-641)", async () => {
    await add("sam", "todos", { id: "1", title: "Sam's" });
    await add("kim", "todos", { id: "2", title: "Kim's" });
    await install(
      APP,
      [personal("drafts")],
      [shared("results", "author"), shared("todos", "author")],
    );
    expect(await seen("sam", "todos")).toEqual(["1 Sam's (sam)", "2 Kim's (kim)"]);
    const change = (id: string) =>
      changeSharedEntry(APP, "todos", { id }, { title: "new" }, callers.sam);
    expect(await change("1")).toMatchObject({ ok: true });
    expect(await change("2")).toMatchObject(NOT_AUTHOR);
  });
});

describe('a table with the rule "everyone"', () => {
  it("lets each member change and delete another one's entries (APP-DATA-629)", async () => {
    await add("kim", "todos", { id: "1", title: "Buy milk" });
    await add("kim", "todos", { id: "2", title: "Buy stamps" });
    await changeSharedEntry(APP, "todos", { id: "1" }, { title: "Buy bread" }, callers.sam);
    await deleteSharedEntry(APP, "todos", { id: "2" }, callers.sam);
    for (const id of ["sam", "kim"] as const) {
      expect(await seen(id, "todos")).toEqual(["1 Buy bread (kim)"]);
    }
  });

  it("names the signed-in person as the author, whatever the request says (APP-DATA-630)", async () => {
    for (const forged of ["kim", 7, null]) {
      const id = `by ${String(forged)}`;
      await add("sam", "results", { id, title: "x", created_by: forged });
      await add("sam", "todos", { id, title: "x", created_by: forged });
      await changeSharedEntry(
        APP,
        "todos",
        { id },
        { title: "y", created_by: forged },
        callers.kim,
      );
      await putSharedEntry(APP, "todos", { id, title: "z", created_by: forged }, callers.kim);
    }
    const authors = async (table: string) =>
      (await seen("kim", table)).map((e) => /\((.*)\)$/.exec(e)![1]);
    expect(await authors("results")).toEqual(["sam", "sam", "sam"]);
    expect(await authors("todos")).toEqual(["sam", "sam", "sam"]);
    const { value } = (await listSharedEntries(APP, "todos", callers.kim, {
      where: { created_by: "sam" },
    })) as { value: { entries: Record<string, unknown>[] } };
    expect(value.entries).toHaveLength(3);
    // The platform's own column stays out of every answer.
    expect(Object.keys(value.entries[0]!)).not.toContain("_starkeep_field_hlcs");
  });

  it("answers a change against an older read with a conflict", async () => {
    await add("kim", "todos", { id: "1", title: "Buy milk" });
    const page = await listSharedEntries(APP, "todos", callers.sam);
    if (!page.ok) throw new Error("no page");
    const ifUpdatedAt = page.value.entries[0]!.updated_at;
    const rename = (id: PersonName, title: string) =>
      changeSharedEntry(APP, "todos", { id: "1" }, { title }, callers[id], { ifUpdatedAt });
    expect(await rename("sam", "Sam's")).toMatchObject({ ok: true });
    expect(await rename("kim", "Kim's")).toMatchObject({ ok: false, reason: "changed" });
    expect(await seen("kim", "todos")).toEqual(["1 Sam's (kim)"]);
  });
});

describe("the people of an app", () => {
  it("are those with a name who may use it, and the authors of its entries (APP-DATA-633)", async () => {
    await add("leo", "todos", { id: "1", title: "Leo's" });
    await allow("leo", ["planner"]);
    const ofPerson = (id: PersonName) => ({ id, name: PEOPLE[id].name });
    expect(await listPeople(APP, callers.sam)).toEqual({
      ok: true,
      value: [ofPerson("ada"), ofPerson("kim"), ofPerson("sam")],
    });
    expect(
      await listPeople(APP, callers.sam, { ids: ["leo", "kim", "zoe", "max", "nobody", "leo"] }),
    ).toEqual({
      ok: true,
      value: [
        ofPerson("leo"),
        ofPerson("kim"),
        // Zoe never used the app, so the app does not learn that she exists.
        { id: "zoe", name: null },
        { id: "max", name: null },
        { id: "nobody", name: null },
      ],
    });
    const { body } = await ask("sam", "GET", `${SET}/people?ids=leo`);
    expect(body).toEqual([{ id: "leo", name: "Leo" }]);
  });

  it("answer 503 while nobody can read the names, and the entries still open", async () => {
    await add("sam", "todos", { id: "1", title: "Buy milk" });
    failing = /"display_name"/;
    expect(await ask("sam", "GET", `${SET}/people`)).toEqual({
      status: 503,
      body: { error: "The cloud could not read the names. Try again." },
    });
    expect(await seen("sam", "todos")).toHaveLength(1);
  });

  it("refuse IDs that no person can have", async () => {
    expect((await ask("sam", "GET", `${SET}/people?ids=a%2Fb`)).status).toBe(400);
  });
});

describe("the way to an app's shared entries", () => {
  it("is not found for an app without them, another set and another address (ACCESS-634)", async () => {
    await add("kim", "todos", { id: "1", title: "Buy milk" });
    const before = await everything();
    for (const [path, appId] of [
      [`${SET}/db/todos`, "planner"],
      [`${SET}/people`, "planner"],
      ["/app-data/sets", "planner"],
      ["/app-data/sets/set-other/db/todos", APP],
      ["/app-data/sets/sam/db/todos", APP],
      ["/app-data/sets/kim/db/drafts", APP],
      ["/app-data/sets/kim/people", APP],
      [`${SET}/files`, APP],
      [`${SET}/files/a`, APP],
      [`${SET}/file-urls`, APP],
      [SET, APP],
      [`${SET}/db`, APP],
      [`${SET}/db/todos/1`, APP],
    ] as const) {
      for (const method of ["GET", "POST", "DELETE"]) {
        const body =
          method === "GET" ? undefined : { row: { id: "9", title: "x" }, where: { id: "1" } };
        const { status } = await ask("sam", method, path, body, appId);
        expect(status, `${method} ${path} of ${appId}`).toBe(404);
      }
    }
    // Each address knows its own methods alone.
    for (const [method, path] of [
      ["POST", "/app-data/sets"],
      ["POST", `${SET}/people`],
      ["DELETE", `${SET}/people`],
      ["PUT", `${SET}/db/todos`],
    ] as const) {
      const { status } = await ask("sam", method, path, { row: { id: "9", title: "x" } });
      expect(status, `${method} ${path}`).toBe(404);
    }
    expect(await everything()).toEqual(before);
  });

  it("leads another app to its own entries alone (ACCESS-635)", async () => {
    await install("planner", [personal("todos")], [shared("results", "everyone")]);
    await add("sam", "results", { id: "1", title: "42 points" });
    const before = await everything();
    // A page of another app cannot name League: the signature belongs to its own app.
    const forged = await signedFetch(
      { ...credsOf("planner"), dataServerUrl: `${CLOUD}/apps/${APP}` },
      `${SET}/db/results`,
      { headers: { "X-Starkeep-User-Token": callers.sam.userToken } },
    );
    expect([401, 403]).toContain(forged.status);
    expect((await ask("sam", "GET", `${SET}/db/results`, undefined, "planner")).body).toMatchObject(
      { rows: [] },
    );
    const add42 = { row: { id: "1", title: "planner's" } };
    expect((await ask("sam", "POST", `${SET}/db/results`, add42, "planner")).status).toBe(200);
    expect(await everything()).toEqual(before);
  });

  it("opens exactly for a member who may use the app (ACCESS-636)", async () => {
    // Sam may use all apps. Max has no common data and gets the app by name.
    await add("sam", "todos", { id: "1", title: "Sam's" });
    await allow("max", [APP]);
    expect(await add("max", "todos", { id: "2", title: "Max's" })).toMatchObject({ ok: true });
    expect(await seen("max", "todos")).toHaveLength(2);

    await allow("max", ["planner"]);
    for (const id of ["max", "zoe"] as const) {
      const refused = { ok: false, status: 403 };
      expect(await listSharedEntries(APP, "todos", callers[id])).toMatchObject(refused);
      expect(await add(id, "todos", { id: "3", title: "x" })).toMatchObject(refused);
      expect(await listPeople(APP, callers[id])).toMatchObject(refused);
    }
    expect(await seen("sam", "todos")).toEqual(["1 Sam's (sam)", "2 Max's (max)"]);
  });

  it("keeps the entries of a deleted account, without its name (ACCESS-643)", async () => {
    await add("leo", "results", { id: "1", title: "Leo's" });
    await add("leo", "todos", { id: "1", title: "Leo's" });
    await ask("leo", "POST", "/app-data/db/drafts", { row: { id: "1", title: "Leo's" } });
    // What the script for a deleted account runs, for this person's ID.
    const { rows } = await state.pg.query<{ t: string }>(
      `SELECT table_name AS t FROM information_schema.columns
       WHERE table_schema = 'app_data' AND column_name = 'user_id'`,
    );
    for (const { t } of rows) {
      await state.pg.query(`DELETE FROM app_data."${t}" WHERE user_id = 'leo'`);
    }
    await state.pg.query(`DELETE FROM platform.accounts WHERE user_id = 'leo'`);
    expect(await seen("sam", "results")).toEqual(["1 Leo's (leo)"]);
    expect(await seen("sam", "todos")).toEqual(["1 Leo's (leo)"]);
    expect(await listPeople(APP, callers.sam, { ids: ["leo"] })).toEqual({
      ok: true,
      value: [{ id: "leo", name: null }],
    });
    expect((await everything())["league__drafts"]).toEqual([]);
  });
});

/** The device client's token of a person. */
const deviceToken = (id: PersonName) =>
  mintTestUserToken({ sub: id, aud: DEVICE_CLIENT, "cognito:groups": PEOPLE[id].groups });

/** A person's browser, with its registered key for an app and the cookie of the session. */
async function browserOf(id: PersonName, app = APP) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const keyId = createHash("sha256").update(spki).digest("hex");
  const now = Date.now();
  await state.pg.query(
    `INSERT INTO platform.browser_keys (key_id, user_id, app_id, public_key, created_at_ms, last_used_at_ms)
     VALUES ($1, $2, $3, $4, $5, $5)`,
    [keyId, id, app, spki.toString("base64"), now],
  );
  return {
    async headers(body: string, appId: string, channel = appId): Promise<Record<string, string>> {
      const ts = Date.now();
      const message = mobileSignedMessage(channel, "POST", "/sync/exchange", ts, Buffer.from(body));
      return {
        "x-starkeep-browser-key-id": keyId,
        "x-starkeep-key-sig": sign("sha256", message, {
          key: privateKey,
          dsaEncoding: "ieee-p1363",
        }).toString("base64"),
        "x-starkeep-app-ts": String(ts),
        "x-starkeep-host-mode": "shared",
        "x-starkeep-origin": ORIGIN_SECRET,
        "sec-fetch-site": "same-origin",
        "sec-fetch-mode": "cors",
        cookie: `sk_token=${callers[id].userToken}`,
        ...(channel === appId ? {} : { "x-starkeep-sync-channel": channel }),
      };
    },
  };
}

/** The app with both shared tables marked for a browser's copy, unless `tables` say otherwise. */
const MARKED = [shared("results", "author", true), shared("todos", "everyone", true)];
const installMarked = (tables: AppSharedTable[] = MARKED) =>
  install(APP, [personal("drafts")], tables);

describe("the exchange of a browser's copy", () => {
  const at = (ms = 0) => serializeHLC({ wallTime: Date.now() + ms, counter: 0, nodeId: "browser" });
  const change = (table: string, id: string, fields: Record<string, unknown>, added = false) => ({
    table,
    key: { id },
    added,
    fields: Object.fromEntries(
      Object.entries(fields).map(([name, value]) => [name, { value, at: at() }]),
    ),
  });
  const draft = (id: PersonName) => ({
    appId: APP,
    table: "drafts",
    op: "insert",
    timestamp: { wallTime: Date.now(), counter: 0, nodeId: "browser" },
    row: {
      id: `draft-${id}`,
      title: "mine",
      updated_at: at(),
      node_id: "browser",
      deleted_at: null,
    },
  });
  const part = (...changes: unknown[]) => ({
    sets: [{ id: EVERYONE_SET_ID, mark: null, changes }],
  });
  type Answer = SharedExchangeAnswer & {
    error?: string;
    sets?: { answers: unknown[]; news: { row: object }[] }[];
  };

  /** One exchange of a person's own browser, unless `from` names another door. */
  async function sync(
    id: PersonName,
    sent: unknown,
    {
      from = null as ((body: string, appId: string) => Promise<Record<string, string>>) | null,
      appId = APP,
      rows = [] as unknown[],
      limit = 1000,
    } = {},
  ) {
    const body = JSON.stringify({
      watermarks: {},
      limit,
      appSyncableWatermarks: {},
      appSyncableRows: rows,
      ...(sent === undefined ? {} : { shared: sent }),
    });
    const headers = from ?? (await browserOf(id, appId)).headers;
    const res = await fetch(`${CLOUD}/apps/${appId}/sync/exchange`, {
      method: "POST",
      headers: await headers(body, appId),
      body,
    });
    const answer = (await res.json()) as Record<string, unknown> & {
      appSyncableRows?: unknown[];
      shared?: Answer;
    };
    return { status: res.status, ...answer };
  }
  const logged = () =>
    vi
      .mocked(console.log)
      .mock.calls.map(([line]) => String(line))
      .filter((line) => line.includes("sync-exchange"))
      .map((line) => JSON.parse(line) as { shared?: object });

  beforeEach(async () => {
    vi.mocked(console.log).mockClear();
    await installMarked();
  });

  it("takes changes and brings the entries of the other members", async () => {
    await add("kim", "todos", { id: "1", title: "Buy milk" });
    const { status, shared: answer } = await sync(
      "sam",
      part(change("todos", "2", { title: "Buy salt", place: null, deleted_at: null }, true)),
      { rows: [draft("sam")] },
    );
    expect(status).toBe(200);
    expect(answer).toMatchObject({
      member: [{ id: EVERYONE_SET_ID, kind: "everyone" }],
      sets: [{ tables: ["results", "todos"], answers: [{ result: "kept" }], more: false }],
    });
    expect(answer!.sets![0]!.news.map(({ row }) => row)).toMatchObject([
      { id: "1", created_by: "kim" },
      { id: "2", created_by: "sam" },
    ]);
    expect(await seen("kim", "todos")).toEqual(["1 Buy milk (kim)", "2 Buy salt (sam)"]);
    expect((await everything())["league__drafts"]).toMatchObject([{ user_id: "sam" }]);
    // The log counts, and names no entry.
    const [line] = logged();
    expect(line!.shared).toEqual({ kept: 1, refused: 0, waiting: 0, news: 2, more: false });
    expect(JSON.stringify(line)).not.toMatch(/Buy|todos|kim/);
  });

  it("gets no shared part that it did not ask for", async () => {
    await add("kim", "todos", { id: "1", title: "Buy milk" });
    const answer = await sync("sam", undefined);
    expect(answer.status).toBe(200);
    expect(answer).not.toHaveProperty("shared");
    expect(logged()[0]).not.toHaveProperty("shared");
  });

  describe("asks for the names", () => {
    const asking = (ids: unknown, ...changes: unknown[]) => ({
      sets: [{ ...part(...changes).sets[0]!, people: { ids } }],
    });
    const namesIn = (answer: Answer | undefined) =>
      (answer!.sets![0] as { people?: { users: object[]; authors: object[] } }).people;

    it("and gets the ones that the browser shows", async () => {
      await add("leo", "todos", { id: "1", title: "Leo's" });
      await add("max", "todos", { id: "2", title: "Max's" });
      await allow("leo", ["planner"]);
      // Zoe never used the app, and the browser asks for her and for IDs of nobody.
      const ids = ["leo", "kim", "zoe", "max", "nobody", "a/b", "", 7, null, "leo"];
      const names = namesIn((await sync("sam", asking(ids))).shared)!;
      const people = await listPeople(APP, callers.sam);
      expect(people.ok && people.value.length).toBe(3);
      expect(names.users).toEqual(people.ok && people.value);
      expect(names.authors).toEqual([
        { id: "leo", name: "Leo" },
        { id: "zoe" },
        { id: "max" },
        { id: "nobody" },
      ]);
      expect(JSON.stringify(names)).not.toMatch(/Zoe|email|@/);
      // The log counts the people, and names none.
      const line = logged().at(-1)!;
      expect(line.shared).toMatchObject({ people: 3 });
      expect(JSON.stringify(line)).not.toMatch(/Kim|Leo/);
    });

    it("in no other question, and about 100 authors at once", async () => {
      expect(namesIn((await sync("sam", part())).shared)).toBeUndefined();
      const many = Array.from({ length: 150 }, (_, n) => `person-${n}`);
      const names = namesIn((await sync("sam", asking(many))).shared)!;
      expect(names.authors).toHaveLength(100);
      for (const wrong of [undefined, "leo", { length: 3 }]) {
        expect(namesIn((await sync("sam", asking(wrong))).shared)).toMatchObject({ authors: [] });
      }
    });

    it("and keeps the entries and the changes when nobody can read them", async () => {
      await add("kim", "todos", { id: "1", title: "Buy milk" });
      failing = /"display_name"/;
      const added = change("todos", "2", { title: "Salt", place: null, deleted_at: null }, true);
      const { shared: answer } = await sync("sam", asking([], added));
      failing = null;
      expect(namesIn(answer)).toBeUndefined();
      expect(answer!.sets![0]).toMatchObject({ answers: [{ result: "kept" }] });
      expect(answer!.sets![0]!.news).toHaveLength(2);
      expect(await seen("kim", "todos")).toHaveLength(2);
    });
  });

  it("lets an admin delete another person's entry, and nobody else", async () => {
    await add("kim", "results", { id: "1", title: "42 points" });
    const deletes = part(change("results", "1", { deleted_at: at() }));
    expect((await sync("sam", deletes)).shared).toMatchObject({
      sets: [{ answers: [{ result: "refused", code: "not-author" }] }],
    });
    expect(await seen("kim", "results")).toHaveLength(1);
    expect((await sync("ada", deletes)).shared).toMatchObject({
      sets: [{ answers: [{ result: "kept" }] }],
    });
    expect(await seen("kim", "results")).toEqual([]);
  });

  it("opens by the right to use the app alone, with common data or without", async () => {
    await add("kim", "todos", { id: "1", title: "Buy milk" });
    await allow("max", [APP]);
    const answer = await sync("max", part(change("todos", "1", { title: "Buy bread" })));
    expect(answer.status).toBe(200);
    expect(answer.shared).toMatchObject({ sets: [{ answers: [{ result: "kept" }] }] });
    expect(await seen("kim", "todos")).toEqual(["1 Buy bread (kim)"]);
  });

  it("opens for no other door, and for no person without the app (ACCESS-635, ACCESS-1244)", async () => {
    await add("kim", "todos", { id: "1", title: "Buy milk" });
    const before = await everything();
    const sent = part(change("todos", "1", { title: "changed" }));
    // Zoe and Max may not use the app.
    for (const id of ["zoe", "max"] as const) {
      const answer = await sync(id, sent);
      expect(answer, id).toMatchObject({ status: 403, code: "APP_NOT_ALLOWED" });
      expect(answer).not.toHaveProperty("shared");
    }
    const [sam, kim] = [await browserOf("sam"), await browserOf("kim")];
    const other = async (body: string) => ({
      ...(await sam.headers(body, APP)),
      cookie: (await kim.headers(body, APP))["cookie"]!,
    });
    const altered = (body: string) => sam.headers(body + " ", APP);
    const signedOut = async (body: string) => ({ ...(await sam.headers(body, APP)), cookie: "" });
    for (const from of [other, altered, signedOut, async () => ({})]) {
      const answer = await sync("sam", sent, { from });
      expect(answer.status).toBe(401);
      expect(answer).not.toHaveProperty("shared");
    }
    // A computer's connection carries the person's own rows alone.
    const computer = async () => ({ "X-Starkeep-User-Token": await deviceToken("sam") });
    const personal = await sync("sam", sent, { from: computer });
    expect(personal.status).toBe(200);
    expect(personal).not.toHaveProperty("shared");
    // A personal row that names the table of the shared entries lands nowhere.
    for (const table of ["todos", "_starkeep_set_todos"]) {
      const row = { ...draft("sam"), table };
      expect(await sync("sam", undefined, { rows: [row] })).not.toHaveProperty("shared");
    }
    // The app's server signs a request of its own, and gets the personal part alone.
    const asServer = await signedFetch(credsOf(APP), "/sync/exchange", {
      method: "POST",
      headers: { "X-Starkeep-User-Token": callers.sam.userToken },
      body: JSON.stringify({ watermarks: {}, appSyncableWatermarks: {}, shared: sent }),
    });
    expect(asServer.status).toBe(200);
    expect(await asServer.json()).not.toHaveProperty("shared");
    // Drive's channel carries common data, and no app's entries.
    const onDrive = (body: string) => sam.headers(body, APP, "starkeep-drive");
    const drive = await sync("sam", sent, { from: onDrive });
    expect(drive.status).toBe(200);
    expect(drive).not.toHaveProperty("shared");
    // Another app that the person may use reaches its own tables alone.
    expect((await sync("sam", sent, { appId: "planner" })).shared).toEqual({
      member: [],
      sets: [],
    });
    expect(await everything()).toEqual(before);
  });

  it("asks the database again before a refusal, which ends the copy", async () => {
    await allow("sam", ["planner"]);
    expect((await sync("sam", part())).status).toBe(403);
    // The operator gives the app back, and a container remembers the old choice.
    await state.pg.query(`INSERT INTO platform.app_entitlements VALUES ('sam', $1)`, [APP]);
    expect((await sync("sam", part())).status).toBe(200);
  });

  it("keeps the personal rows when the shared part fails", async () => {
    await add("kim", "todos", { id: "1", title: "Buy milk" });
    const sent = part(change("todos", "1", { title: "Buy bread" }));
    for (const pattern of [
      /^select "shared_tables_json"/,
      /^select \* from "app_data"\."league___starkeep_set_todos".*"updated_at" >/,
    ]) {
      failing = pattern;
      const answer = await sync("sam", sent, { rows: [draft("sam")] });
      failing = null;
      expect(answer.status, String(pattern)).toBe(200);
      expect(answer.shared, String(pattern)).toEqual({ error: "unavailable" });
      expect((await everything())["league__drafts"], String(pattern)).toMatchObject([
        { id: "draft-sam" },
      ]);
    }
  });

  it("answers an error when the person loses the app between the two parts", async () => {
    await add("kim", "todos", { id: "1", title: "Buy milk" });
    const answers = state.answer;
    let gone = false;
    state.answer = async (sql, values) => {
      const result = await answers(sql, values);
      // The personal part has just written the person's row.
      if (!gone && /^insert into "app_data"\."league__drafts"/.test(sql)) {
        gone = true;
        await state.pg.exec("RESET ROLE");
        state.role = null;
        await allow("sam", ["planner"]);
      }
      return result;
    };
    try {
      const { status, shared: answer } = await sync(
        "sam",
        part(change("todos", "1", { title: "Buy bread" })),
        { rows: [draft("sam")] },
      );
      expect({ gone, status, answer }).toEqual({
        gone: true,
        status: 200,
        answer: { error: "app-not-allowed" },
      });
    } finally {
      state.answer = answers;
    }
    expect(await seen("kim", "todos")).toEqual(["1 Buy milk (kim)"]);
    // The next contact refuses the whole sync, with the code that ends the copy.
    expect(await sync("sam", part())).toMatchObject({ status: 403, code: "APP_NOT_ALLOWED" });
  });

  it("holds personal rows and shared entries below one limit, and brings both", async () => {
    // An entry has at most 16 KiB. Text such as JSON holds many quotation marks,
    // and each one takes four bytes in the reply.
    const limit = 3_000_000;
    const largestEntry = 70_000;
    for (const letter of ["x", '"']) {
      for (const drafts of [0, 100, 300]) {
        await state.pg.exec("DELETE FROM app_data.league___starkeep_set_todos");
        await state.pg.exec("DELETE FROM app_data.league__drafts");
        await state.pg.query(
          `INSERT INTO app_data.league___starkeep_set_todos (user_id, id, title, created_by, updated_at, node_id)
           SELECT $1, n::text, repeat($2, 16000), 'kim', lpad(to_hex(n), 12, '0') || ':0000:c', 'c'
           FROM generate_series(1, 200) n`,
          [EVERYONE_SET_ID, letter],
        );
        await state.pg.query(
          `INSERT INTO app_data.league__drafts (user_id, id, title, updated_at, node_id)
           SELECT 'sam', n::text, repeat('x', 16000), lpad(to_hex(n), 12, '0') || ':0000:c', 'c'
           FROM generate_series(1, $1::int) n`,
          [drafts],
        );
        await state.pg.query(
          `INSERT INTO app_data.league___starkeep_node_watermarks (user_id, table_name, node_id, updated_at)
           VALUES ('sam', 'drafts', 'c', $1) ON CONFLICT DO NOTHING`,
          [`${(300).toString(16).padStart(12, "0")}:0000:c`],
        );
        const what = `${drafts} drafts beside entries of ${letter}`;
        const changes = Array.from({ length: 100 }, (_, i) =>
          change("todos", String(i + 1), { place: "here" }),
        );
        const both = await sync("sam", part(...changes));
        const rows = both.appSyncableRows!;
        const answered = both.shared!.sets![0]!.answers.length;
        const replySize = (value: unknown) => JSON.stringify(JSON.stringify(value)).length;
        expect(replySize(both), what).toBeLessThan(limit + largestEntry);
        if (drafts < 300) {
          expect(rows.length, what).toBe(drafts);
          expect(answered, what).toBeGreaterThan(15);
        } else {
          // The personal rows leave room for one shared entry at most.
          expect(rows.length, what).toBeGreaterThan(150);
          expect(answered, what).toBeLessThan(2);
          expect(both.shared, what).toMatchObject({ sets: [{ news: [], more: true }] });
        }
        // The browser then asks for the shared entries alone.
        const alone = await sync("sam", part(...changes), { limit: 0 });
        expect(alone.appSyncableRows, what).toEqual([]);
        expect(alone.shared?.sets?.[0]?.answers.length, what).toBeGreaterThan(40);
        expect(replySize(alone), what).toBeLessThan(limit + largestEntry);
      }
    }
  });
});

describe("a write that the cloud cannot store", () => {
  it("says what is wrong with the request, and hides a failure of the server", async () => {
    const missing = await ask("sam", "POST", `${SET}/db/todos`, { row: { id: "1" } });
    expect(missing.status).toBe(400);
    const unknown = await ask("sam", "POST", `${SET}/db/todos`, {
      row: { id: "1", title: "x", colour: "red" },
    });
    expect(unknown.status).toBe(400);
    expect((await ask("sam", "POST", `${SET}/db/todos`, {})).body["error"]).toBe("row is required");
    failing = /^insert into "app_data"\."league___starkeep_set_todos"/;
    expect(await ask("sam", "POST", `${SET}/db/todos`, { row: { id: "1", title: "x" } })).toEqual({
      status: 500,
      body: { error: "Internal server error" },
    });
    failing = null;
    expect(await seen("sam", "todos")).toEqual([]);
  });

  it("says so when a text is too long for the database, as for a person's own row", async () => {
    // Aurora DSQL holds 1 MiB in a text and 1 KiB in a key. PGlite has no such limit.
    failure = Object.assign(new Error("maximum column size exceeded"), { code: "54000" });
    failing = /^insert into "app_data"/;
    for (const path of [`${SET}/db/todos`, "/app-data/db/drafts"]) {
      expect(await ask("sam", "POST", path, { row: { id: "1", title: "long" } }), path).toEqual({
        status: 400,
        body: { error: "maximum column size exceeded" },
      });
    }
  });

  it("names the limit of one entry, and the limit keeps a list of 500 entries small (APP-DATA-745)", async () => {
    const refused = { ok: false, cloudRequired: false, reason: "too-large", status: 400 };
    const title = "x".repeat(SHARED_ENTRY_MAX_BYTES);
    const answer = await add("sam", "todos", { id: "1", title });
    expect(answer).toEqual({ ...refused, error: "An entry may hold at most 16 KiB" });
    expect(await seen("sam", "todos")).toEqual([]);

    // The largest list that members can store: 500 entries at the limit.
    await state.pg.query(
      `INSERT INTO app_data.league___starkeep_set_todos (user_id, id, title, created_by, updated_at, node_id)
       SELECT $1, lpad(n::text, 4, '0'), repeat('x', $2::int - 4), 'kim', '000000000001:0000:c', 'c'
       FROM generate_series(1, 500) n`,
      [EVERYONE_SET_ID, SHARED_ENTRY_MAX_BYTES],
    );
    loaded = 0;
    const page = await ask("sam", "GET", `${SET}/db/todos?limit=500`);
    expect(page).toMatchObject({ status: 200, body: { truncated: true } });
    // The function has 256 MB, and the database sends all 500 entries for a page of about 270.
    // A text with one letter beyond Latin-1 takes twice this figure in memory.
    expect(loaded).toBeGreaterThan(7 * 1024 * 1024);
    expect(loaded).toBeLessThan(10 * 1024 * 1024);
  });

  it("answers 503 and stores nothing when the change meets others at every try", async () => {
    failure = Object.assign(new Error("change conflicts with another transaction (OC000)"), {
      code: "40001",
    });
    failing = /^COMMIT$/;
    expect(await add("sam", "todos", { id: "1", title: "Buy milk" })).toMatchObject({
      ok: false,
      status: 503,
      error: "Too many changes met at the same moment. Try again.",
    });
    failing = null;
    expect(await seen("sam", "todos")).toEqual([]);
  });

  it("answers 503 under a rule of a later installer, and reads go on", async () => {
    await add("sam", "todos", { id: "1", title: "Buy milk" });
    await state.pg.exec(`UPDATE platform.app_syncable_namespaces
      SET shared_tables_json = replace(shared_tables_json, '"everyone"', '"app"')`);
    expect(
      await changeSharedEntry(APP, "todos", { id: "1" }, { title: "x" }, callers.sam),
    ).toMatchObject({ ok: false, status: 503 });
    expect(await seen("sam", "todos")).toEqual(["1 Buy milk (sam)"]);
  });
});

describe("the copies of two people's browsers", () => {
  const SETS = "app-data/sets/set-everyone";
  const copies: BrowserNode[] = [];
  afterEach(async () => {
    for (const copy of copies.splice(0)) await copy.close();
  });

  /** A person's copy, as the worker of their page opens it. */
  async function copyOf(id: PersonName): Promise<BrowserNode> {
    const { headers } = await browserOf(id);
    const copy = await createBrowserNode({
      driver: nodeSqliteDriver,
      path: ":memory:",
      appId: APP,
      declaration: { tables: [], shared: MARKED },
      userId: id,
      cloudOrigin: CLOUD,
      sign: (channel, _path, body) => headers(body, APP, channel),
    });
    copies.push(copy);
    return copy;
  }
  const ask = (copy: BrowserNode, method: string, path: string, body: object = {}) =>
    copy.shared!.answer({
      method,
      path: `${SETS}/${path}`,
      search: "",
      body: JSON.stringify(body),
    });
  const titles = async (copy: BrowserNode) => {
    const answer = await ask(copy, "GET", "db/todos");
    return (answer!.body as { rows: { title: string }[] }).rows.map(({ title }) => title).sort();
  };
  const rename = (copy: BrowserNode, id: string, title: string) =>
    ask(copy, "PATCH", "db/todos", { where: { id }, patch: { title } });
  const round = async (copy: BrowserNode) => {
    const { complete, sharedError, driveError } = await syncBothChannels(copy, 0);
    expect({ complete, sharedError, driveError }).toMatchObject({ complete: true });
    expect([sharedError, driveError]).toEqual([undefined, undefined]);
  };

  beforeEach(() => installMarked());

  it("come to one result with the cloud after changes without a connection (APP-DATA-1231)", async () => {
    await add("sam", "todos", { id: "1", title: "Buy milk" });
    const [sam, kim] = [await copyOf("sam"), await copyOf("kim")];
    await round(sam);
    await round(kim);
    await rename(sam, "1", "Buy oat milk");
    await ask(kim, "POST", "db/todos", { row: { id: "2", title: "Buy salt" } });
    await ask(kim, "POST", "db/results", { row: { id: "3", title: "Kim's" } });
    await round(sam);
    await round(kim);
    await round(sam);

    expect(await titles(sam)).toEqual(["Buy oat milk", "Buy salt"]);
    expect(await titles(kim)).toEqual(["Buy oat milk", "Buy salt"]);
    expect(await seen("ada", "todos")).toEqual(["1 Buy oat milk (sam)", "2 Buy salt (kim)"]);
    expect([sam.shared!.waiting(), kim.shared!.waiting()]).toEqual([0, 0]);
    const people = await ask(sam, "GET", "people");
    expect(people!.body).toContainEqual({ id: "kim", name: "Kim" });
  });

  it("refuse a change of another person's result at once, and nothing waits (APP-DATA-1233)", async () => {
    await add("sam", "results", { id: "1", title: "42" });
    const kim = await copyOf("kim");
    await round(kim);
    const patch = { where: { id: "1" }, patch: { title: "7" } };
    for (const refused of [
      await ask(kim, "PATCH", "db/results", patch),
      await ask(kim, "DELETE", "db/results", { where: { id: "1" } }),
    ]) {
      expect(refused).toMatchObject({ status: 403, body: { code: "not-author" } });
    }
    expect(kim.shared!.waiting()).toBe(0);
    expect((await ask(kim, "GET", "db/results"))!.body).toMatchObject({ rows: [{ title: "42" }] });
  });

  it("name a change that the cloud refused, and show the cloud's entry again (APP-DATA-1276)", async () => {
    await add("sam", "todos", { id: "1", title: "Buy milk" });
    const kim = await copyOf("kim");
    await round(kim);
    await rename(kim, "1", "Buy oat milk");
    await deleteSharedEntry(APP, "todos", { id: "1" }, callers.sam);
    await round(kim);
    expect(await titles(kim)).toEqual([]);
    expect((await ask(kim, "GET", "refused"))!.body).toMatchObject({
      refused: [{ table: "todos", key: { id: "1" }, code: "after-deletion" }],
    });
  });

  it("lose every entry when the person may no longer use the app (ACCESS-1244)", async () => {
    await add("sam", "todos", { id: "1", title: "Buy milk" });
    const kim = await copyOf("kim");
    await round(kim);
    await rename(kim, "1", "Buy oat milk");
    await allow("kim", []);
    await expect(syncBothChannels(kim, 0)).rejects.toThrow();
    expect(await ask(kim, "GET", "db/todos")).toBeNull();
    expect(kim.shared!.waiting()).toBe(0);
    expect(await seen("sam", "todos")).toEqual(["1 Buy milk (sam)"]);
  });
});
