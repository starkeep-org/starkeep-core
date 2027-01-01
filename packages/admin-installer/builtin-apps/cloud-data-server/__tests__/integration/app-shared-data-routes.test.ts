/**
 * App shared data through the broker's routes (STA-463): the entries that all
 * users of an app keep together, and the names of these people. The app client
 * sends each request as an app's server does. The installer's own statements
 * make the tables, and PGlite runs every statement of the broker.
 *
 * What two requests at the same moment do is in `app-shared-entries.test.ts` of
 * `storage-aurora-dsql`, because PGlite has one connection.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { IoTDataPlaneClient } from "@aws-sdk/client-iot-data-plane";
import { S3Client } from "@aws-sdk/client-s3";
import { PGlite } from "@electric-sql/pglite";
import {
  addSharedEntry,
  changeSharedEntry,
  createGroup,
  deleteSharedEntry,
  listPeople,
  listSharedEntries,
  newGroupId,
  putSharedEntry,
  signedFetch,
  type SharedDataCaller,
} from "@starkeep/app-client";
import type { AppSharedTable, SyncableTable } from "@starkeep/admin-manifest";
import { createAppSpecificFactory, sharedTableInfo } from "@starkeep/common-data-api";
import {
  LOCAL_MIGRATIONS,
  SqliteSharedEntryApplier,
  buildSharedRequest,
  createSharedCopyTables,
  getSharedNamespace,
  listSharedRefusals,
  migrateLocalStore,
  sharedCopyAccess,
  sharedCopyTableName,
  deleteAppSyncableNamespace,
  upsertAppSyncableNamespace,
} from "@starkeep/storage-sqlite";
import type { RawDatabase } from "@starkeep/storage-adapter";
import { nodeSqliteDriver } from "@starkeep/storage-sqlite/node";
import { createHttpSyncTransport, createSharedEntriesTransport } from "@starkeep/sync-engine";
import {
  EVERYONE_SET_ID,
  SHARED_ENTRY_MAX_BYTES,
  createHLCClock,
  deserializeHLC,
  serializeHLC,
  sharedEntryBytes,
  type SharedExchangeAnswer,
} from "@starkeep/protocol-primitives";
import { createSharedEntriesOf } from "../../../../../../apps/local-data-server/shared-entries.js";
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

import {
  runAppDataDeleteDdl,
  runAppInstallDdl,
  runAppUninstallDdl,
} from "../../../../src/dsql-ddl";
import { initializeCloudSchema } from "../../../../src/dsql-schema-init";

const ssmMock = mockClient(SSMClient);
const stsMock = mockClient(STSClient);
const s3Mock = mockClient(S3Client);
mockClient(IoTDataPlaneClient);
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
  const headers = Object.fromEntries(new Headers(init.headers));
  const answered = mod.handler(
    {
      rawPath: url.pathname,
      requestContext: {
        http: { method: init.method ?? "GET" },
        domainName: "cloud.execute-api.test",
      },
      headers: { ...SYNC_HEADERS, ...headers },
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

describe("the sync of a signed-in computer", () => {
  const at = (ms = 0) =>
    serializeHLC({ wallTime: Date.now() + ms, counter: 0, nodeId: "computer" });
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
    timestamp: { wallTime: Date.now(), counter: 0, nodeId: "computer" },
    row: {
      id: `draft-${id}`,
      title: "mine",
      updated_at: at(),
      node_id: "computer",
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

  /** One exchange, as a computer sends it, unless `headers` name another door. */
  async function sync(
    id: PersonName,
    sent: unknown,
    {
      headers = null as Record<string, string> | null,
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
    const res = await fetch(`${CLOUD}/apps/${appId}/sync/exchange`, {
      method: "POST",
      headers: headers ?? { "X-Starkeep-User-Token": await deviceToken(id) },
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

    it("and gets the ones that the browser shows (APP-DATA-991)", async () => {
      await add("leo", "todos", { id: "1", title: "Leo's" });
      await add("max", "todos", { id: "2", title: "Max's" });
      await allow("leo", ["planner"]);
      // Zoe never used the app, and the computer asks for her and for IDs of nobody.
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

  it("lets an admin delete another person's entry, and nobody else (APP-DATA-993)", async () => {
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

  it("opens for no other door, and for no person without the app (ACCESS-994)", async () => {
    await add("kim", "todos", { id: "1", title: "Buy milk" });
    const before = await everything();
    const sent = part(change("todos", "1", { title: "changed" }));
    // Zoe and Max may not use the app, and Max holds no common data either.
    for (const [id, over, status] of [
      ["zoe", {}, 403],
      ["max", {}, 403],
      ["sam", { "cognito:groups": [] }, 403],
      ["sam", { aud: "another-client" }, 401],
      ["sam", { exp: Math.floor(Date.now() / 1000) - 60 }, 401],
    ] as const) {
      const headers = { "X-Starkeep-User-Token": await deviceToken(id, over) };
      const answer = await sync(id, sent, { headers });
      expect(answer.status, JSON.stringify({ id, over })).toBe(status);
      expect(answer).not.toHaveProperty("shared");
    }
    expect((await sync("sam", sent, { headers: {} })).status).toBe(401);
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
    const drive = await sync("sam", sent, { appId: "starkeep-drive" });
    expect(drive.status).toBe(200);
    expect(drive).not.toHaveProperty("shared");
    // Another app that the person may use reaches its own tables alone.
    expect((await sync("sam", sent, { appId: "planner" })).shared).toEqual({
      member: [],
      sets: [],
    });
    expect(await everything()).toEqual(before);
  });

  it("keeps the personal rows when the shared part fails (ACCESS-998)", async () => {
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

  it("answers an error when the person loses the app between the two parts (ACCESS-998)", async () => {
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

  it("holds personal rows and shared entries below one limit, and brings both (SYNC-1016)", async () => {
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
        // The computer then asks for the shared entries alone.
        const alone = await sync("sam", part(...changes), { limit: 0 });
        expect(alone.appSyncableRows, what).toEqual([]);
        expect(alone.shared?.sets?.[0]?.answers.length, what).toBeGreaterThan(40);
        expect(replySize(alone), what).toBeLessThan(limit + largestEntry);
      }
    }
  });
});

/** The device client's token of a person. */
const deviceToken = (id: PersonName, over = {}) =>
  mintTestUserToken({
    sub: id,
    aud: DEVICE_CLIENT,
    "cognito:groups": PEOPLE[id].groups,
    ...over,
  });

/** The app with both shared tables marked for computers, unless `tables` say otherwise. */
const MARKED = [shared("results", "author", true), shared("todos", "everyone", true)];
const installMarked = (tables: AppSharedTable[] = MARKED) =>
  install(APP, [personal("drafts")], tables);

/**
 * A person's computer: the real copy and the real transports, as the local data
 * server puts them together. `minutesAhead` sets its clock. With `before`, it is
 * the same computer after a quick uninstall and reinstall of the app.
 */
function computerOf(
  id: PersonName,
  minutesAhead = 0,
  before?: { readonly db: RawDatabase; readonly signal: { aborted: boolean } },
) {
  const db = before?.db ?? nodeSqliteDriver.open(":memory:");
  if (before) {
    before.signal.aborted = true;
    deleteAppSyncableNamespace(db, APP);
  } else {
    migrateLocalStore(db, { migrations: LOCAL_MIGRATIONS });
  }
  const clock = createHLCClock({
    nodeId: `computer-of-${id}`,
    wallClockFunction: () => Date.now() + minutesAhead * 60_000,
  });
  /** What the installed version of the app declares here. */
  const installHere = (tables: AppSharedTable[]) => {
    createSharedCopyTables(db, APP, tables);
    upsertAppSyncableNamespace(db, APP, [], false, tables.map(sharedTableInfo));
  };
  installHere(MARKED);
  const mount = `${CLOUD}/apps/${APP}`;
  /** What the network does with a request and with its answer. */
  const network = {
    request: async (_body: { shared?: unknown }): Promise<Response | null> => null,
    answer: async (response: Response): Promise<Response> => response,
  };
  const transport = createSharedEntriesTransport(
    createHttpSyncTransport({
      baseUrl: mount,
      fetch: async (input, init) => {
        const early = await network.request(JSON.parse(String(init!.body)) as object);
        if (early) return early;
        const headers = { ...init!.headers, "X-Starkeep-User-Token": await deviceToken(id) };
        return network.answer(await fetch(input, { ...init, headers }));
      },
    }),
    createSharedEntriesOf({ db, personId: () => id, clock, onChange: () => {} })(APP),
  );
  const signal = { aborted: false };
  const owner = { appId: APP, setId: EVERYONE_SET_ID, personId: id };
  const entries = createAppSpecificFactory({
    namespace: { get: (appId) => getSharedNamespace(db, appId), list: () => [] },
    applier: new SqliteSharedEntryApplier(db, EVERYONE_SET_ID, { personId: id }, clock),
    clock,
    userId: () => EVERYONE_SET_ID,
  })({ subjectType: "app", subjectId: APP })!;
  return {
    db,
    entries,
    installHere,
    network,
    signal,
    sync: () => transport.sync(() => transport.exchange({ watermarks: {}, limit: 10 }), signal),
    refused: () => listSharedRefusals(db, owner),
    waits: () => buildSharedRequest(db, owner)?.sent.changes.length ?? 0,
    access: (table: string) => sharedCopyAccess(db, owner, table),
    async shows(table = "todos"): Promise<string[]> {
      const rows: Record<string, unknown>[] = [];
      let page_token: string | null = null;
      do {
        const page = await entries.query(table, {
          order: "id",
          ...(page_token ? { page_token } : {}),
        });
        if (page.mode !== "rows") throw new Error("no rows");
        rows.push(...page.rows);
        page_token = page.pageToken;
      } while (page_token !== null);
      return rows
        .filter((row) => row["deleted_at"] === null)
        .map(
          (row) => `${String(row["id"])} ${String(row["title"])} (${String(row["created_by"])})`,
        );
    },
  };
}

describe("the copy on a signed-in computer", () => {
  type Computer = ReturnType<typeof computerOf>;
  beforeEach(() => installMarked());

  const rename = (title: string) => (one: Computer) =>
    one.entries.updateRow("todos", { id: "1" }, { title });
  const move = (one: Computer) => one.entries.updateRow("todos", { id: "1" }, { place: "shop" });
  const remove = (one: Computer) => one.entries.deleteRow("todos", { id: "1" });
  const olderEntries = (table: string, count: number) =>
    state.pg.query(
      `INSERT INTO app_data.league___starkeep_set_${table} (user_id, id, title, created_by, updated_at, node_id)
       SELECT $1, lpad(n::text, 4, '0'), 'entry ' || n, 'kim', lpad(to_hex(n), 12, '0') || ':0000:c', 'c'
       FROM generate_series(1, $2::int) n`,
      [EVERYONE_SET_ID, count],
    );

  it.each([
    ["renames", rename("Bread"), "moves", move, ["1 Bread (ada)"], "shop"],
    ["renames", rename("Bread"), "renames differently", rename("Rice"), ["1 Rice (ada)"], null],
    ["deletes", remove, "renames", rename("Rice"), [], undefined],
    ["renames", rename("Bread"), "deletes", remove, [], undefined],
  ])(
    "ends alike when one member %s a todo and another one %s it a minute later (APP-DATA-981)",
    async (_first, first, _second, second, outcome, place) => {
      for (const later of [false, true]) {
        await state.pg.exec("DELETE FROM app_data.league___starkeep_set_todos");
        await add("ada", "todos", { id: "1", title: "Milk" });
        const [sam, kim] = [computerOf("sam"), computerOf("kim", 1)];
        for (const one of [sam, kim]) await one.sync();
        await first(sam);
        await second(kim);
        for (const one of later ? [kim, sam, kim] : [sam, kim, sam]) await one.sync();
        for (const one of [sam, kim]) {
          expect(await one.shows()).toEqual(outcome);
          expect([one.waits(), one.refused()]).toEqual([0, []]);
        }
        expect(await seen("ada", "todos")).toEqual(outcome);
        const page = await listSharedEntries(APP, "todos", callers.ada);
        expect(page.ok && page.value.entries[0]?.["place"]).toBe(place);
      }
    },
  );

  it("shows the true result again after a changed program altered it (APP-DATA-983)", async () => {
    await add("kim", "results", { id: "1", title: "42 points" });
    const [sam, kim] = [computerOf("sam"), computerOf("kim")];
    for (const one of [sam, kim]) await one.sync();
    // The changed program follows no rule.
    sam.installHere([shared("results", "everyone", true), MARKED[1]!]);
    await sam.entries.updateRow("results", { id: "1" }, { title: "7 points" });
    await sam.entries.insertRow("results", { id: "2", title: "3 points" });
    await sam.entries.insertRow("todos", { id: "1", title: "Milk" });
    for (const one of [sam, kim]) await one.sync();
    const results = ["1 42 points (kim)", "2 3 points (sam)"];
    expect(await sam.shows("results")).toEqual(results);
    expect(await kim.shows("results")).toEqual(results);
    expect(await seen("kim", "results")).toEqual(results);
    expect(await kim.shows()).toEqual(["1 Milk (sam)"]);
    expect(JSON.stringify(await everything())).not.toContain("7 points");
  });

  it("tells the app which change the cloud refused, and why (APP-DATA-984)", async () => {
    await add("kim", "todos", { id: "1", title: "Milk" });
    const sam = computerOf("sam");
    await sam.sync();
    await rename("Bread")(sam);
    await sam.entries.insertRow("results", { id: "r1", title: "3 points" });
    // An update changes the rule of the todos, and Kim takes the ID of Sam's result.
    await installMarked([MARKED[0]!, shared("todos", "author", true)]);
    await add("kim", "results", { id: "r1", title: "42 points" });
    await sam.sync();
    await sam.sync();
    const refused = sam.refused().sort((a, b) => (a.table < b.table ? -1 : 1));
    expect(refused).toMatchObject([
      { table: "results", key: { id: "r1" }, changes: { title: "3 points" }, code: "not-author" },
      { table: "todos", key: { id: "1" }, changes: { title: "Bread" }, code: "not-author" },
    ]);
    expect(sam.refused()[0]!.refusedAt).toMatch(/^20\d\d-.*Z$/);
    expect(await sam.shows()).toEqual(["1 Milk (kim)"]);
    expect(await sam.shows("results")).toEqual(["r1 42 points (kim)"]);
    expect(sam.waits()).toBe(0);
  });

  it("holds every older entry after the first sync (APP-DATA-986)", async () => {
    await olderEntries("todos", 2500);
    const sam = computerOf("sam");
    const during: number[] = [];
    sam.network.request = async () => {
      if (sam.access("todos") === "open") during.push((await sam.shows()).length);
      return null;
    };
    await sam.sync();
    expect(await sam.shows()).toHaveLength(2500);
    // The app shows what has arrived while the rest loads.
    expect(during).toEqual([1000, 2000]);
  });

  it("holds every older entry after a reinstall between two parts of the first sync (APP-LIFE-1017)", async () => {
    // The first table alone, so that the mark of the first part names no time of today.
    await olderEntries("results", 2500);
    /** The answer of the second request waits for `until`. */
    const holdSecond = (one: Computer, until: Promise<unknown>) => {
      let answers = 0;
      return new Promise<void>((arrived) => {
        one.network.answer = async (response) => {
          answers += 1;
          if (answers === 2) {
            arrived();
            await until;
          }
          return response;
        };
      });
    };
    let release = () => {};
    const old = computerOf("sam");
    const waits = holdSecond(old, new Promise<void>((resolve) => (release = resolve)));
    const late = old.sync();
    await waits;
    const sam = computerOf("sam", 0, old);
    // The first part is the same again, so the late answer fits, and overtakes the new one.
    const overtaken = holdSecond(sam, late);
    const synced = sam.sync();
    await overtaken;
    release();
    await synced;
    expect(await sam.shows("results")).toHaveLength(2500);
  });

  it("ends a sync although the app changes an entry during each request", async () => {
    await add("ada", "todos", { id: "1", title: "Milk" });
    const sam = computerOf("sam");
    await sam.sync();
    await rename("Bread")(sam);
    let requests = 0;
    sam.network.request = async () => {
      requests += 1;
      // Without an end of its own, the sync would go on for as long as the app writes.
      if (requests === 10) sam.signal.aborted = true;
      await rename(`Bread ${requests}`)(sam);
      return null;
    };
    await sam.sync();
    expect(requests).toBe(1);
    expect(sam.waits()).toBe(1);
    await sam.sync();
    expect(await seen("ada", "todos")).toEqual(["1 Bread 1 (ada)"]);
  });

  it("counts a change once although the answer got lost (APP-DATA-987)", async () => {
    await add("kim", "todos", { id: "1", title: "Milk", place: null });
    const sam = computerOf("sam");
    await sam.sync();
    await move(sam);
    sam.network.answer = async () => {
      throw new TypeError("terminated");
    };
    await expect(sam.sync()).rejects.toThrow("terminated");
    expect(sam.waits()).toBe(1);
    sam.network.answer = async (response) => response;
    const back = await changeSharedEntry(APP, "todos", { id: "1" }, { place: null }, callers.kim);
    expect(back.ok).toBe(true);
    await sam.sync();
    const page = await listSharedEntries(APP, "todos", callers.kim);
    expect(page.ok && page.value.entries).toMatchObject([{ title: "Milk", place: null }]);
    expect(
      sam.db.prepare(`SELECT place FROM "${sharedCopyTableName(APP, "todos")}"`).all(),
    ).toEqual([{ place: null }]);
    expect([sam.waits(), sam.refused()]).toEqual([0, []]);
  });

  it("keeps a change from a clock a day ahead, which wins no later conflict (APP-DATA-988)", async () => {
    await add("kim", "todos", { id: "1", title: "Milk" });
    // Kim's clock runs three minutes ahead, which the cloud follows.
    const [sam, kim] = [computerOf("sam", 24 * 60), computerOf("kim", 3)];
    await kim.sync();
    await rename("Cream")(kim);
    await kim.sync();
    await sam.sync();
    expect(await sam.shows()).toEqual(["1 Cream (kim)"]);
    await rename("Bread")(sam);
    await sam.sync();
    expect(await seen("kim", "todos")).toEqual(["1 Bread (kim)"]);
    expect(sam.waits()).toBe(0);
    await changeSharedEntry(APP, "todos", { id: "1" }, { title: "Rice" }, callers.kim);
    await sam.sync();
    expect(await sam.shows()).toEqual(["1 Rice (kim)"]);
    expect(await seen("kim", "todos")).toEqual(["1 Rice (kim)"]);
  });

  it("lets an admin delete another person's result without a connection (APP-DATA-993)", async () => {
    await add("kim", "results", { id: "1", title: "42 points" });
    await add("kim", "results", { id: "2", title: "7 points" });
    const [ada, sam] = [computerOf("ada"), computerOf("sam")];
    for (const one of [ada, sam]) await one.sync();
    const refused = { code: "not-author" };
    await expect(
      ada.entries.updateRow("results", { id: "2" }, { title: "0" }),
    ).rejects.toMatchObject(refused);
    await expect(sam.entries.deleteRow("results", { id: "1" })).rejects.toMatchObject(refused);
    await ada.entries.deleteRow("results", { id: "1" });
    for (const one of [ada, sam]) await one.sync();
    for (const one of [ada, sam]) expect(await one.shows("results")).toEqual(["2 7 points (kim)"]);
    expect(await seen("kim", "results")).toEqual(["2 7 points (kim)"]);
  });

  it("checks a condition against itself alone (APP-DATA-1009)", async () => {
    await add("kim", "todos", { id: "1", title: "Milk" });
    const sam = computerOf("sam", 4);
    await sam.sync();
    const read = await sam.entries.query("todos", {});
    const ifUpdatedAt = String(read.mode === "rows" && read.rows[0]!["updated_at"]);
    await changeSharedEntry(APP, "todos", { id: "1" }, { title: "Rice" }, callers.kim);
    const { changes } = await sam.entries.updateRow(
      "todos",
      { id: "1" },
      { title: "Bread" },
      { ifUpdatedAt },
    );
    expect(changes).toBe(1);
    await sam.sync();
    expect(await sam.shows()).toEqual(["1 Bread (kim)"]);
    expect(await seen("kim", "todos")).toEqual(["1 Bread (kim)"]);
  });

  it("leaves with the app, and reaches nobody with what still waited (ACCESS-994)", async () => {
    const sam = computerOf("sam");
    await sam.sync();
    await sam.entries.insertRow("todos", { id: "1", title: "Milk" });
    await sam.sync();
    await sam.entries.insertRow("todos", { id: "2", title: "Salt" });
    await allow("sam", ["planner"]);
    await expect(sam.sync()).rejects.toThrow("403");
    expect(sam.access("todos")).toBe("not-allowed");
    const copy = sam.db.prepare(`SELECT * FROM "${sharedCopyTableName(APP, "todos")}"`).all();
    expect(copy).toEqual([]);
    expect(await seen("kim", "todos")).toEqual(["1 Milk (sam)"]);
  });

  it("closes with a waiting change while the account has no common data, also without the app (ACCESS-1205)", async () => {
    await add("kim", "todos", { id: "1", title: "Milk" });
    const sam = computerOf("sam");
    await sam.sync();
    await rename("Bread")(sam);
    sam.network.request = async (body) => {
      const token = await deviceToken("sam", { "cognito:groups": [] });
      const response = await fetch(`${CLOUD}/apps/${APP}/sync/exchange`, {
        method: "POST",
        headers: { "X-Starkeep-User-Token": token },
        body: JSON.stringify(body),
      });
      expect(await response.clone().json()).toMatchObject({ code: "NO_COMMON_DATA" });
      return response;
    };
    // First with the choice "All apps", then with the app chosen by name, then without the app.
    for (const apps of [null, [APP], ["planner"]]) {
      if (apps) await allow("sam", apps);
      await expect(sam.sync(), String(apps)).rejects.toThrow("403");
      expect(sam.access("todos"), String(apps)).toBe("not-loaded");
      expect(sam.waits(), String(apps)).toBe(1);
    }
    expect(await seen("kim", "todos")).toEqual(["1 Milk (kim)"]);

    await allow("sam", [APP]);
    sam.network.request = async () => null;
    await sam.sync();
    expect(await sam.shows()).toEqual(["1 Bread (kim)"]);
    expect(await seen("kim", "todos")).toEqual(["1 Bread (kim)"]);
  });

  it("stays when the person has the app again, also while the cloud remembers the loss (ACCESS-1014)", async () => {
    const [here, elsewhere] = [computerOf("sam"), computerOf("sam")];
    await add("kim", "todos", { id: "1", title: "Buy milk" });
    await here.sync();
    await here.entries.updateRow("todos", { id: "1" }, { title: "Buy bread" });
    await allow("sam", ["planner"]);
    await expect(elsewhere.sync()).rejects.toThrow("APP_NOT_ALLOWED");
    await state.pg.query(`INSERT INTO platform.app_entitlements VALUES ($1, $2)`, ["sam", APP]);
    await here.sync();
    expect(await here.shows()).toEqual(["1 Buy bread (kim)"]);
    expect(await seen("kim", "todos")).toEqual(["1 Buy bread (kim)"]);
  });

  it("stays with every waiting change while the cloud cannot answer (ACCESS-998)", async () => {
    await add("kim", "todos", { id: "1", title: "Milk" });
    const sam = computerOf("sam");
    await sam.sync();
    await rename("Bread")(sam);
    const failures: [string, () => void][] = [
      [
        "too busy",
        () => {
          sam.network.request = async () => new Response("{}", { status: 429 });
        },
      ],
      [
        "no list of apps",
        () => {
          __resetAccountAppsForTests();
          failing = /platform"?\."?accounts/;
        },
      ],
      [
        "no shared entries",
        () => {
          failing = /league___starkeep_set_todos/;
        },
      ],
      [
        "half an answer",
        () => {
          sam.network.answer = async (response) =>
            new Response((await response.text()).slice(0, -40), { status: 200 });
        },
      ],
    ];
    for (const [what, fail] of failures) {
      fail();
      await expect(sam.sync(), what).rejects.toThrow();
      failing = null;
      sam.network.request = async () => null;
      sam.network.answer = async (response) => response;
      expect(await sam.shows(), what).toEqual(["1 Bread (kim)"]);
      expect(sam.waits(), what).toBe(1);
    }
    await sam.sync();
    expect(await seen("kim", "todos")).toEqual(["1 Bread (kim)"]);
  });

  it("stays with every waiting change while the cloud reinstalls the app (ACCESS-998)", async () => {
    await add("kim", "todos", { id: "1", title: "Milk" });
    const sam = computerOf("sam");
    await sam.sync();
    // An uninstall takes the row before the credential, and a reinstall writes it last.
    await state.pg.query("DELETE FROM platform.app_syncable_namespaces WHERE app_id = $1", [APP]);
    // The first request holds no change, and the next one holds the change made meanwhile.
    sam.network.answer = async (response) => {
      await rename("Bread")(sam);
      return response;
    };
    await sam.sync();
    sam.network.answer = async (response) => response;
    expect(await sam.shows()).toEqual(["1 Bread (kim)"]);
    await sam.sync();
    expect(await sam.shows()).toEqual(["1 Bread (kim)"]);
    expect([sam.waits(), sam.refused()]).toEqual([1, []]);
    await installMarked();
    await sam.sync();
    expect(await seen("kim", "todos")).toEqual(["1 Bread (kim)"]);
    expect(sam.waits()).toBe(0);
  });

  describe("after a cloud operator deleted the app's data and installed the app again", () => {
    const deleteData = async () => {
      await runAppUninstallDdl(cluster, APP, APP, [], false);
      await runAppDataDeleteDdl(cluster, APP);
      await installMarked();
    };
    const setUp = async () => {
      await add("ada", "todos", { id: "1", title: "Milk" });
      await add("ada", "todos", { id: "2", title: "Salt" });
      await add("ada", "results", { id: "r", title: "42 points" });
      const [sam, kim] = [computerOf("sam"), computerOf("kim")];
      for (const one of [sam, kim]) await one.sync();
      return { sam, kim };
    };

    it("shows the entries of the cloud alone (APP-LIFE-1011)", async () => {
      const { sam, kim } = await setUp();
      await deleteData();
      // A reinstall alone deletes nothing, and the entries stay without a contact.
      expect(await sam.shows()).toEqual(["1 Milk (ada)", "2 Salt (ada)"]);
      await add("ada", "todos", { id: "3", title: "Rice" });
      // An update of the app on Kim's computer comes before the contact.
      kim.installHere([MARKED[1]!, MARKED[0]!]);
      for (const one of [sam, kim, sam]) await one.sync();
      for (const one of [sam, kim]) {
        expect(await one.shows()).toEqual(["3 Rice (ada)"]);
        expect(await one.shows("results")).toEqual([]);
        expect(one.refused()).toEqual([]);
      }
      expect(await seen("ada", "todos")).toEqual(["3 Rice (ada)"]);
    });

    it("keeps an added entry, and lists a change of a deleted one (APP-LIFE-1202)", async () => {
      const { sam, kim } = await setUp();
      await sam.entries.insertRow("todos", { id: "9", title: "Eggs" });
      await rename("Bread")(sam);
      await deleteData();
      // The first answer gets lost on its way.
      sam.network.answer = () => Promise.reject(new Error("no connection"));
      await expect(sam.sync()).rejects.toThrow("no connection");
      sam.network.answer = async (response) => response;
      await sam.sync();
      await kim.sync();
      for (const shown of [await sam.shows(), await kim.shows(), await seen("ada", "todos")]) {
        expect(shown).toEqual(["9 Eggs (sam)"]);
      }
      expect(sam.refused()).toMatchObject([
        { table: "todos", key: { id: "1" }, changes: { title: "Bread" } },
      ]);
      expect(sam.waits()).toBe(0);
    });

    it("lists every change of a deleted entry, also more than one request holds", async () => {
      await olderEntries("todos", 150);
      const sam = computerOf("sam");
      await sam.sync();
      for (let n = 1; n <= 130; n += 1) {
        const id = String(n).padStart(4, "0");
        await sam.entries.updateRow("todos", { id }, { title: "changed" });
      }
      await deleteData();
      await sam.sync();
      expect(await sam.shows()).toEqual([]);
      expect(sam.refused()).toHaveLength(130);
      expect(await seen("ada", "todos")).toEqual([]);
    });
  });

  it("meets the person's rights of today after an uninstall and a reinstall (APP-LIFE-1013)", async () => {
    const waitingAfterReinstall = async () => {
      await add("kim", "todos", { id: "1", title: "Milk" });
      const sam = computerOf("sam");
      await sam.sync();
      await rename("Bread")(sam);
      deleteAppSyncableNamespace(sam.db, APP);
      return sam;
    };
    // The rule changed to "author" while the app was gone here.
    const ruled = await waitingAfterReinstall();
    const byAuthor = [MARKED[0]!, shared("todos", "author", true)];
    await installMarked(byAuthor);
    ruled.installHere(byAuthor);
    await ruled.sync();
    expect(await ruled.shows()).toEqual(["1 Milk (kim)"]);
    expect(ruled.refused()).toMatchObject([{ changes: { title: "Bread" }, code: "not-author" }]);

    await state.pg.exec("DELETE FROM app_data.league___starkeep_set_todos");
    await installMarked();
    const lost = await waitingAfterReinstall();
    await allow("sam", ["planner"]);
    lost.installHere(MARKED);
    await expect(lost.sync()).rejects.toThrow("403");
    expect(lost.access("todos")).toBe("not-allowed");
    const copy = lost.db.prepare(`SELECT * FROM "${sharedCopyTableName(APP, "todos")}"`).all();
    expect(copy).toEqual([]);
    expect(await seen("kim", "todos")).toEqual(["1 Milk (kim)"]);
  });

  describe("with versions of the app that differ", () => {
    const due = { ...MARKED[1]!, columns: [...MARKED[1]!.columns, text("due")] };
    const NEWER = [MARKED[0]!, due];
    const dueOf = async (one: Computer, id: string) => {
      const page = await one.entries.query("todos", { where: JSON.stringify({ id }) });
      return page.mode === "rows" ? page.rows[0]?.["due"] : undefined;
    };

    it("sends a newer field after the cloud's update, and holds back no other change (SYNC-1200)", async () => {
      await add("kim", "todos", { id: "1", title: "Milk" });
      const [sam, kim] = [computerOf("sam"), computerOf("kim")];
      sam.installHere(NEWER);
      await sam.sync();
      // More such entries than two requests hold wait before the rename.
      for (let n = 1; n <= 230; n += 1) {
        await sam.entries.insertRow("todos", { id: `c${n}`, title: "Call Alex", due: "Friday" });
      }
      await rename("Bread")(sam);
      const requests = vi.fn(async () => null);
      sam.network.request = requests;
      await sam.sync();
      // The third request brings the rename. The fourth one finds nothing new to try.
      expect(requests).toHaveBeenCalledTimes(4);
      expect(await seen("kim", "todos")).toEqual(["1 Bread (kim)"]);
      expect(sam.refused()).toEqual([]);
      expect(await sam.shows()).toHaveLength(231);
      expect(await dueOf(sam, "c1")).toBe("Friday");
      // The next sync tries them again, and a later change passes them as well.
      await rename("Rolls")(sam);
      await sam.sync();
      expect(await seen("kim", "todos")).toEqual(["1 Rolls (kim)"]);

      await installMarked(NEWER);
      await sam.sync();
      kim.installHere(NEWER);
      await kim.sync();
      expect(await kim.shows()).toHaveLength(231);
      expect(await dueOf(kim, "c230")).toBe("Friday");
      expect([sam.waits(), sam.refused()]).toEqual([0, []]);
    });

    it("shows a newer entry without the newer field until the computer's update (SYNC-1006)", async () => {
      await add("kim", "todos", { id: "1", title: "Milk" });
      const sam = computerOf("sam");
      await sam.sync();
      await installMarked(NEWER);
      await rename("Bread")(sam);
      await add("kim", "todos", { id: "2", title: "Call Alex", due: "Friday" });
      await sam.sync();
      expect(await sam.shows()).toEqual(["1 Bread (kim)", "2 Call Alex (kim)"]);
      expect(await dueOf(sam, "2")).toBeUndefined();
      // A change of the older version leaves the field that it does not know.
      await sam.entries.updateRow("todos", { id: "2" }, { title: "Call Alexa" });
      await sam.sync();
      const page = await listSharedEntries(APP, "todos", callers.kim, { where: { id: "2" } });
      expect(page).toMatchObject({ value: { entries: [{ title: "Call Alexa", due: "Friday" }] } });
      sam.installHere(NEWER);
      await sam.sync();
      expect(await dueOf(sam, "2")).toBe("Friday");
      expect(sam.refused()).toEqual([]);
    });

    it.each([
      [
        "of the app",
        () => installMarked([shared("results", "author"), shared("todos", "everyone")]),
      ],
      ["of Starkeep", () => Promise.resolve()],
    ])(
      "waits for the entries while the cloud has an earlier version %s (SYNC-1005)",
      async (of, older) => {
        await older();
        await add("kim", "todos", { id: "1", title: "Milk" });
        const sam = computerOf("sam");
        if (of === "of Starkeep") {
          sam.network.answer = async (response) => {
            const { shared: _shared, ...personal } = (await response.json()) as { shared: unknown };
            return Response.json(personal);
          };
        }
        // The personal rows sync meanwhile.
        await expect(sam.sync()).resolves.toMatchObject({ records: [] });
        expect(sam.access("todos")).toBe("not-loaded");
        const added = sam.entries.insertRow("todos", { id: "2", title: "Salt" });
        await expect(added).rejects.toThrow("not-loaded");

        await installMarked();
        sam.network.answer = async (response) => response;
        await sam.sync();
        expect(await sam.shows()).toEqual(["1 Milk (kim)"]);
      },
    );
  });

  it("gets nothing of a table without a mark, also with a changed program (ACCESS-1000)", async () => {
    await installMarked([MARKED[0]!, shared("todos", "everyone")]);
    await add("kim", "todos", { id: "1", title: "Milk" });
    const sam = computerOf("sam");
    // The changed program believes in a mark, and invents an earlier answer.
    await sam.sync();
    sam.db.prepare(`UPDATE platform_app_shared_copies SET loaded_json = '["todos"]'`).run();
    await sam.entries.insertRow("todos", { id: "1", title: "changed" });
    const answered: { shared: object }[] = [];
    sam.network.answer = async (response) => {
      answered.push((await response.clone().json()) as { shared: object });
      return response;
    };
    const before = await everything();
    await sam.sync();
    // The answer names what the computer sent, and says the same about a table that never was.
    expect(answered).toHaveLength(1);
    expect(answered[0]!.shared).toMatchObject({
      sets: [
        {
          tables: ["results"],
          news: [],
          answers: [
            { table: "todos", key: { id: "1" }, result: "refused", code: "no-copy", entry: null },
          ],
        },
      ],
    });
    expect(await everything()).toEqual(before);
    expect(sam.access("todos")).toBe("not-loaded");
  });

  it("carries nothing of a group, also for its owner and with a changed program (ACCESS-635)", async () => {
    const plans: AppSharedTable = { ...shared("plans", "everyone"), in: "groups" };
    await installMarked([...MARKED, plans]);
    await add("kim", "todos", { id: "1", title: "Milk" });
    const group = newGroupId();
    // Leo owns the group of a plan, and the set of all users holds no entry of Leo.
    for (const owner of ["sam", "leo"] as const) {
      const id = owner === "sam" ? group : newGroupId();
      expect(await createGroup(APP, id, callers[owner])).toMatchObject({ ok: true });
      const inGroup = { ...callers[owner], group: id };
      const plan = { id: `plan-${owner}`, title: "Surprise party" };
      expect(await addSharedEntry(APP, "plans", plan, inGroup)).toMatchObject({ ok: true });
    }
    await allow("leo", ["planner"]);
    const sam = computerOf("sam");
    sam.installHere([...MARKED, plans]);
    const passed: string[] = [];
    sam.network.answer = async (response) => {
      passed.push(await response.clone().text());
      return response;
    };
    /** Each value in each table of the computer's database. */
    const stored = () => {
      const tables = sam.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all();
      return JSON.stringify(
        tables.map((table) => {
          const name = String((table as { name: unknown }).name);
          return [name, sam.db.prepare(`SELECT * FROM "${name}"`).all()];
        }),
      );
    };
    await sam.sync();
    expect(await sam.shows()).toEqual(["1 Milk (kim)"]);
    expect(sam.access("plans")).toBe("cloud-required");
    await expect(sam.entries.query("plans", {})).rejects.toThrow();
    // No table of the computer could hold an entry of a group.
    const copies = sam.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%plans%'`)
      .all();
    expect(copies).toEqual([]);

    // A changed program sends a change of the plan, and asks for Leo's name.
    const inCloud = async () => ({
      ...(await everything()),
      plans: (await state.pg.query("SELECT * FROM app_data.league___starkeep_group_plans")).rows,
    });
    const before = await inCloud();
    expect(before.plans).toHaveLength(2);
    const at = serializeHLC({ wallTime: Date.now(), counter: 0, nodeId: "computer" });
    const fields = { title: { value: "changed", at } };
    for (const id of [EVERYONE_SET_ID, group]) {
      const changes = [{ table: "plans", key: { id: "plan-sam" }, added: false, fields }];
      const response = await fetch(`${CLOUD}/apps/${APP}/sync/exchange`, {
        method: "POST",
        headers: { "X-Starkeep-User-Token": await deviceToken("sam") },
        body: JSON.stringify({
          watermarks: {},
          limit: 0,
          appSyncableWatermarks: {},
          appSyncableRows: [],
          shared: { sets: [{ id, mark: null, changes, people: { ids: ["leo"] } }] },
        }),
      });
      const { shared: answer } = (await response.clone().json()) as { shared: object };
      passed.push(await response.text());
      expect(answer).toMatchObject(
        id === group
          ? { sets: [] }
          : {
              sets: [
                {
                  tables: ["results", "todos"],
                  answers: [{ result: "refused", code: "no-copy", entry: null }],
                  people: { authors: [{ id: "leo" }] },
                },
              ],
            },
      );
      expect(JSON.stringify(answer)).not.toContain('"Leo"');
    }
    expect(await inCloud()).toEqual(before);
    for (const text of [stored(), passed[0]!]) {
      expect(text).toContain("Milk");
      expect(text).not.toMatch(/Surprise|plan-|Leo/);
      expect(text).not.toContain(group);
    }
    expect(passed.join()).not.toMatch(/Surprise|plan-leo|"Leo"/);
  });

  it("loses a table whose mark an update took away (APP-LIFE-1003)", async () => {
    await add("kim", "todos", { id: "1", title: "Milk" });
    await add("kim", "results", { id: "1", title: "42 points" });
    const sam = computerOf("sam");
    await sam.sync();
    await sam.entries.insertRow("todos", { id: "2", title: "Salt" });
    await installMarked([MARKED[0]!, shared("todos", "everyone")]);
    await sam.sync();
    const copy = () => sam.db.prepare(`SELECT * FROM "${sharedCopyTableName(APP, "todos")}"`).all();
    expect(copy()).toEqual([]);
    expect(await sam.shows("results")).toEqual(["1 42 points (kim)"]);
    expect(await seen("kim", "todos")).toEqual(["1 Milk (kim)"]);
    // The update reaches the computer, too.
    sam.installHere([MARKED[0]!, shared("todos", "everyone")]);
    expect(sam.access("todos")).toBe("cloud-required");
    // An app without any mark keeps no copy at all.
    await installMarked([shared("results", "author"), shared("todos", "everyone")]);
    await sam.sync();
    expect(sam.access("results")).toBe("not-loaded");
    expect(sam.waits()).toBe(0);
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

// The last tests, because these computers push the clock that this cloud function
// keeps for the app, as they do for every later change of the next five minutes.
describe("computers whose clocks run minutes ahead", () => {
  beforeEach(() => installMarked());

  it("asks the cloud twice at most when the clocks of two members run ahead", async () => {
    await add("ada", "todos", { id: "1", title: "Milk" });
    const [sam, kim] = [computerOf("sam", 4.5), computerOf("kim", 6)];
    for (const one of [sam, kim]) await one.sync();
    await sam.entries.updateRow("todos", { id: "1" }, { title: "Bread" });
    await sam.sync();
    await kim.entries.updateRow("todos", { id: "1" }, { title: "Rice" });
    let requests = 0;
    kim.network.request = async () => {
      requests += 1;
      if (requests > 20) throw new Error("the computer asks without an end");
      return null;
    };
    await kim.sync();
    expect(requests).toBe(2);
    expect(kim.waits()).toBe(0);
    expect(await seen("ada", "todos")).toEqual(["1 Rice (ada)"]);
  });
});
