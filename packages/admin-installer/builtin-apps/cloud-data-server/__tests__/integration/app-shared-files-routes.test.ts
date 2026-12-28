/**
 * Shared files through the broker's routes (STA-463): the files that all users
 * of an app keep together. The installer's own statements make the tables, and
 * PGlite runs every statement of the broker.
 *
 * The stand-in for S3 below knows the sessions that the broker took. It refuses
 * a key outside the session's tag and policy, a link after its time, and a link
 * whose signature does not fit the request. So a refusal here comes from the
 * same walls as in AWS, and each refusal stands beside a request of the app's
 * server that gets the file.
 */
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import {
  DeleteObjectCommand,
  HeadObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { PGlite } from "@electric-sql/pglite";
import { signedFetch } from "@starkeep/app-client";
import type { AppSharedTable } from "@starkeep/admin-manifest";
import { EVERYONE_SET_ID, SHARED_FILES_MAX_BYTES } from "@starkeep/protocol-primitives";
import { DsqlSharedFiles } from "@starkeep/storage-aurora-dsql";
import { S3ObjectStorageAdapter } from "@starkeep/storage-s3";
import { dropAllUserSchemas } from "../../../../../storage-aurora-dsql/__tests__/pglite-reset.js";
import type { APIGatewayEvent, LambdaContext } from "../../src/handler-utils.js";
import { __resetAccountAppsForTests } from "../../src/account-apps.js";
import {
  answerFileRequest,
  fileRequestOf,
  sharedFileKey,
  type SharedFileBytes,
} from "../../src/app-shared-files.js";
import { installUserTokenFixture, mintTestUserToken } from "../user-token.js";
import { testSetScope } from "../test-scope.js";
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
const CLOUD = "https://cloud.execute-api.test";
const BUCKET = "fake-bucket";
const SET = `/app-data/sets/${EVERYONE_SET_ID}`;
const MB = 1024 * 1024;

type HandlerModule = typeof import("../../src/api-handler.js");
let mod: HandlerModule;
const tokens = new Map<string, string>();

// ---------------------------------------------------------------------------
// The stand-in for S3
// ---------------------------------------------------------------------------

const bucket = new Map<string, Uint8Array>();
/** What each session of the broker may reach, by its access key. */
const sessions = new Map<string, { prefix: string; policy: string | undefined }>();
/** Every key that a request of the broker or a link named, since the start of the test. */
const named: string[] = [];
/** How many minutes have passed since the start of the test, and at which one each link went out. */
let passed = 0;
const signedAt = new Map<string, number>();
const signatureOf = (link: URL) => link.searchParams.get("X-Amz-Signature")!;

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes);

/** What AWS answers for a key: the role's prefix with the session's tag, and the session's policy. */
function mayReach(accessKeyId: string, key: string): boolean {
  named.push(key);
  const session = sessions.get(accessKeyId);
  if (!session?.prefix || !key.startsWith(session.prefix)) return false;
  if (session.policy === undefined) return true;
  const { Statement } = JSON.parse(session.policy) as {
    Statement: { Action: string | string[]; Resource: string }[];
  };
  return Statement.some(
    ({ Action, Resource }) =>
      String(Action).includes("s3:") &&
      `arn:aws:s3:::${BUCKET}/${key}`.startsWith(Resource.replace(/\*$/, "")),
  );
}

const refusedByS3 = () =>
  Object.assign(new Error("Forbidden"), {
    name: "AccessDenied",
    $metadata: { httpStatusCode: 403 },
  });
const missingInS3 = () =>
  Object.assign(new Error("NotFound"), { name: "NotFound", $metadata: { httpStatusCode: 404 } });
async function checkSession(key: string, client: S3Client): Promise<void> {
  const config = client.config as unknown as { credentials(): Promise<{ accessKeyId: string }> };
  if (!mayReach((await config.credentials()).accessKeyId, key)) throw refusedByS3();
}

/** A browser follows a link of S3. */
async function followLink(url: URL, init: RequestInit = {}): Promise<Response> {
  const key = decodeURIComponent(url.pathname.slice(1));
  const q = url.searchParams;
  const [accessKeyId = ""] = (q.get("X-Amz-Credential") ?? "").split("/");
  const at = q
    .get("X-Amz-Date")!
    .replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z");
  const expiresIn = Number(q.get("X-Amz-Expires"));
  const since = passed - (signedAt.get(signatureOf(url)) ?? 0);
  if (Date.now() + since * 60_000 > Date.parse(at) + expiresIn * 1000) {
    return new Response("Request has expired", { status: 403 });
  }
  // Sign the same request again: S3 compares the signatures.
  const signer = new S3ObjectStorageAdapter({
    bucketName: BUCKET,
    region: "us-east-1",
    credentials: {
      accessKeyId,
      secretAccessKey: "fake-secret",
      sessionToken: q.get("X-Amz-Security-Token")!,
    },
  });
  const put = init.method === "PUT";
  const body = put ? new Uint8Array(init.body as Uint8Array) : new Uint8Array();
  const checksum = new Headers(init.headers).get("x-amz-checksum-sha256") ?? "";
  const type = q.get("response-content-type");
  const disposition = q.get("response-content-disposition");
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(at) });
  const again = await (
    put
      ? signer.getSignedPutUrl(key, {
          expiresIn,
          checksumSha256: checksum,
          contentLength: body.length,
        })
      : signer.getSignedUrl(key, {
          expiresIn,
          ...(type ? { responseContentType: type } : {}),
          ...(disposition ? { responseContentDisposition: disposition } : {}),
        })
  ).finally(() => vi.useRealTimers());
  if (signatureOf(new URL(again)) !== signatureOf(url) || !mayReach(accessKeyId, key)) {
    return new Response("SignatureDoesNotMatch", { status: 403 });
  }
  if (put) {
    if (sha256(body).digest("base64") !== checksum)
      return new Response("BadDigest", { status: 400 });
    bucket.set(key, body);
    return new Response(null, { status: 200 });
  }
  const bytes = bucket.get(key);
  if (!bytes) return new Response("NoSuchKey", { status: 404 });
  return new Response(Buffer.from(bytes), {
    status: 200,
    headers: { "Content-Type": type ?? "", "Content-Disposition": disposition ?? "" },
  });
}

// ---------------------------------------------------------------------------
// The app's server and its members
// ---------------------------------------------------------------------------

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
  const res = await answered.finally(asInstaller);
  for (const [, signature] of res.body.matchAll(/X-Amz-Signature=([0-9a-f]+)/g)) {
    signedAt.set(signature!, passed);
  }
  return new Response(res.body, { status: res.statusCode, headers: res.headers });
}

async function asInstaller(): Promise<void> {
  await state.pg.exec("RESET ROLE");
  state.role = null;
}

const credsOf = (appId: string) => ({
  appId,
  hmacSecret: `secret-${appId}`,
  dataServerUrl: `${CLOUD}/apps/${appId}`,
});

type Answer = { status: number; body: Record<string, unknown> };

/** One request of the app's server for a person. */
async function ask(
  id: string,
  method: string,
  path: string,
  body?: unknown,
  { app = APP, appServer = true } = {},
): Promise<Answer> {
  const res = await signedFetch(credsOf(app), path, {
    method,
    appServer,
    headers: { "X-Starkeep-User-Token": tokens.get(id)! },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const SKETCH = new TextEncoder().encode("the bytes of sketch.png");
const announce = (bytes: Uint8Array, mimeType = "image/png") => ({
  mimeType,
  sizeBytes: bytes.length,
  contentHash: sha256(bytes).digest("hex"),
});

interface Started {
  id: string;
  url: string;
  headers: Record<string, string>;
}
async function start(id: string, bytes = SKETCH, mimeType?: string, app = APP): Promise<Started> {
  const answer = await ask(id, "POST", `${SET}/files`, announce(bytes, mimeType), { app });
  expect(answer, JSON.stringify(answer.body)).toMatchObject({ status: 200 });
  return answer.body as unknown as Started;
}
const upload = ({ url, headers }: Started, bytes = SKETCH) =>
  fetch(url, { method: "PUT", headers, body: Buffer.from(bytes) });
const keep = (id: string, file: string, app = APP) =>
  ask(id, "POST", `${SET}/files/${file}/keep`, undefined, { app });
const remove = (id: string, file: string, app = APP) =>
  ask(id, "DELETE", `${SET}/files/${file}`, undefined, { app });

/** A member attaches a file, from the start to the confirmation. */
async function attach(id: string, bytes = SKETCH, mimeType?: string, app = APP): Promise<string> {
  const started = await start(id, bytes, mimeType, app);
  expect((await upload(started, bytes)).status).toBe(200);
  expect(await keep(id, started.id, app)).toMatchObject({ status: 200 });
  return started.id;
}

/** The links that the app gets for a member, by the file's ID. */
async function links(
  id: string,
  files: string[],
  { app = APP, name = "sketch.png" } = {},
): Promise<Record<string, string>> {
  const body = { files: files.map((file) => ({ id: file, name })) };
  const answer = await ask(id, "POST", `${SET}/files/links`, body, { app });
  expect(answer, JSON.stringify(answer.body)).toMatchObject({ status: 200 });
  const found = answer.body["links"] as { id: string; url: string }[];
  return Object.fromEntries(found.map((link) => [link.id, link.url]));
}

/** What a member sees of a file: its bytes, or null. */
async function open(id: string, file: string, app = APP): Promise<string | null> {
  const url = (await links(id, [file], { app }))[file];
  if (url === undefined) return null;
  const res = await fetch(url);
  return res.ok ? res.text() : null;
}
const SEEN = new TextDecoder().decode(SKETCH);

const FILES = "app_data.league___starkeep_shared_files";
/** Let time pass, for the links and for the rows. */
async function wait(minutes: number): Promise<void> {
  passed += minutes;
  await state.pg.exec(
    `UPDATE ${FILES} SET created_at = created_at - interval '${minutes} minutes',
       kept_at = kept_at - interval '${minutes} minutes',
       removed_at = removed_at - interval '${minutes} minutes'`,
  );
}

/** Everything that two states of the apps' files can differ in. */
async function everything(): Promise<unknown> {
  const tables: Record<string, unknown> = {};
  for (const table of [
    "league___starkeep_shared_files",
    "league___starkeep_sync_records",
    "planner___starkeep_shared_files",
  ]) {
    tables[table] = (await state.pg.query(`SELECT * FROM app_data.${table} ORDER BY 1, 2`)).rows;
  }
  return { tables, bucket: new Map(bucket) };
}

/** A member's own file of the app, as the app stores one today. */
async function addPersonal(id: string, name: string, bytes: Uint8Array): Promise<string> {
  const contentHash = sha256(bytes).digest("hex");
  const link = await ask(id, "POST", "/app-data/files/presign", { subKey: name, contentHash });
  expect(link, JSON.stringify(link.body)).toMatchObject({ status: 200 });
  const key = String(link.body["key"]);
  bucket.set(key, bytes);
  const facts = { contentHash, mimeType: "image/png", sizeBytes: bytes.length };
  const path = `/app-data/files/${encodeURIComponent(name)}/record`;
  expect(await ask(id, "POST", path, facts)).toMatchObject({ status: 200 });
  return key;
}

const TODOS: AppSharedTable = {
  name: "todos",
  columns: [{ name: "id", type: "text", notNull: true, primaryKey: true }],
  indexes: [],
  changeBy: "everyone",
};
const install = (appId: string, sharedFiles = true) =>
  runAppInstallDdl(cluster, appId, [], false, [], true, [], false, [TODOS], sharedFiles);

/** Give an account these apps and no other, as Starkeep Admin stores them. */
async function allow(id: string, apps: string[]): Promise<void> {
  await state.pg.query(`UPDATE platform.accounts SET all_apps = false WHERE user_id = $1`, [id]);
  await state.pg.query(`DELETE FROM platform.app_entitlements WHERE user_id = $1`, [id]);
  for (const app of apps) {
    await state.pg.query(`INSERT INTO platform.app_entitlements VALUES ($1, $2)`, [id, app]);
  }
  // Two minutes later, no container remembers the old choice.
  __resetAccountAppsForTests();
}

beforeAll(async () => {
  Object.assign(process.env, {
    STACK_PREFIX: "teststack",
    AURORA_ENDPOINT: "pglite.test",
    S3_BUCKET: BUCKET,
    AWS_REGION: "us-east-1",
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
    if (url.origin === CLOUD) return gateway(url, init);
    return url.host.startsWith(`${BUCKET}.s3.`) ? followLink(url, init) : withKeys(input, init);
  });
  for (const id of ["sam", "kim", "leo", "max"]) {
    // Max has no common data, and the others have all groups of a member.
    const groups = id === "max" ? [] : ["starkeep-users"];
    tokens.set(id, await mintTestUserToken({ sub: id, "cognito:groups": groups }));
  }
  state.pg = new PGlite();
  await state.pg.waitReady;
  state.answer = async (sql, values) => ({ rows: (await state.pg.query(sql, values)).rows });
});
afterAll(() => state.pg.close());

beforeEach(async () => {
  bucket.clear();
  named.length = 0;
  passed = 0;
  await dropAllUserSchemas(state.pg);
  const { rows } = await state.pg.query<{ r: string }>(
    `SELECT rolname AS r FROM pg_roles WHERE rolname LIKE 'teststack%'`,
  );
  for (const { r } of rows) await state.pg.exec(`DROP OWNED BY "${r}"; DROP ROLE "${r}"`);
  await initializeCloudSchema({ ...cluster, migrate: { allowBreaking: true } });
  await runAppInstallDdl(cluster, "starkeep-drive", [], true, [], false, [], false);
  await install(APP);
  await install("planner");
  for (const id of tokens.keys()) {
    await state.pg.query(
      `INSERT INTO platform.accounts (user_id, all_apps, display_name) VALUES ($1, true, $1)`,
      [id],
    );
  }
  await allow("max", [APP]);

  for (const mock of [ssmMock, stsMock, s3Mock]) mock.reset();
  ssmMock.on(GetParameterCommand).callsFake(async ({ Name }: { Name: string }) => ({
    Parameter: { Value: JSON.stringify({ hmacSecret: `secret-${Name.split("/").pop()!}` }) },
  }));
  stsMock.on(AssumeRoleCommand).callsFake(async (input: AssumeRoleCommand["input"]) => {
    const AccessKeyId = `AKIA${sessions.size}`;
    const app = /teststack-app-(.+)-role$/.exec(input.RoleArn!)?.[1];
    const tag = input.Tags?.[0]?.Value;
    sessions.set(AccessKeyId, {
      prefix: app && tag ? `apps/${app}/${tag}/` : "",
      policy: input.Policy,
    });
    return {
      Credentials: {
        AccessKeyId,
        SecretAccessKey: "fake-secret",
        SessionToken: `token-${AccessKeyId}`,
        Expiration: new Date(Date.now() + 900_000),
      },
      end: async () => {},
    };
  });
  s3Mock
    .on(HeadObjectCommand)
    .callsFake(async ({ Key }: { Key: string }, getClient: () => S3Client) => {
      await checkSession(Key, getClient());
      const bytes = bucket.get(Key);
      if (!bytes) throw missingInS3();
      return { ContentLength: bytes.length, ChecksumSHA256: sha256(bytes).digest("base64") };
    });
  s3Mock
    .on(DeleteObjectCommand)
    .callsFake(async ({ Key }: { Key: string }, getClient: () => S3Client) => {
      await checkSession(Key, getClient());
      bucket.delete(Key);
      return {};
    });
});

// ---------------------------------------------------------------------------

describe("a file that all users of an app keep together", () => {
  it("opens for another member with the bytes that the first one chose (APP-DATA-760)", async () => {
    const plan = new TextEncoder().encode("# Plan\n\n- Größe prüfen");
    const picture = await attach("sam");
    const text = await attach("sam", plan, "text/markdown");
    const found = await links("kim", [picture, text]);
    expect(Object.keys(found).sort()).toEqual([picture, text].sort());
    expect(await (await fetch(found[picture]!)).text()).toBe(SEEN);
    const page = await fetch(found[text]!);
    expect(await page.text()).toBe("# Plan\n\n- Größe prüfen");
    expect(page.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    // Every key on the way was one of the set.
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((key) => !key.startsWith("apps/league/set-everyone/syncable/"))).toEqual(
      [],
    );
  });

  it("shows nothing of an upload that stops halfway, and a second try works (APP-DATA-761)", async () => {
    // S3 stores a single upload whole or not at all.
    const broken = await start("sam");
    expect(await keep("sam", broken.id)).toMatchObject({
      status: 409,
      body: { code: "not-arrived" },
    });
    for (const id of ["sam", "kim"]) expect(await open(id, broken.id), id).toBeNull();
    const again = await attach("sam");
    for (const id of ["sam", "kim"]) expect(await open(id, again), id).toBe(SEEN);
  });

  it("gives back the room of an upload that nobody confirmed, and keeps every confirmed file (APP-DATA-762)", async () => {
    const kept = await attach("kim");
    await state.pg.query(
      `INSERT INTO ${FILES} (user_id, id, mime_type, size_bytes, content_hash, created_by, created_at, kept_at)
       VALUES ('set-everyone', $1, 'image/png', $2, 'h', 'kim', now(), now())`,
      [randomUUID(), SHARED_FILES_MAX_BYTES - 25 * MB],
    );
    const large = { ...announce(SKETCH), sizeBytes: 20 * MB };
    const left = await ask("sam", "POST", `${SET}/files`, large);
    expect(left.status).toBe(200);
    const key = `apps/league/set-everyone/syncable/${String(left.body["id"])}`;
    bucket.set(key, SKETCH);
    await wait(119);
    expect(await ask("kim", "POST", `${SET}/files`, large)).toMatchObject({
      status: 409,
      body: { code: "files-full" },
    });
    expect(bucket.has(key)).toBe(true);
    await wait(2);
    expect(await ask("kim", "POST", `${SET}/files`, large)).toMatchObject({ status: 200 });
    expect(bucket.has(key)).toBe(false);
    await wait(10_000);
    await start("kim");
    expect(await open("sam", kept)).toBe(SEEN);
  });

  it("cannot be confirmed without its bytes (APP-DATA-763)", async () => {
    const refused = { status: 409, body: { code: "not-arrived" } };
    const other = new TextEncoder().encode("the bytes of sketch.jpg");
    const longer = new Uint8Array([...SKETCH, 1]);
    const started = await start("sam");
    expect(await keep("sam", started.id)).toMatchObject(refused);
    // S3 refuses other bytes, with the announced hash and with their own one.
    for (const bytes of [other, longer]) {
      const own = { "x-amz-checksum-sha256": sha256(bytes).digest("base64") };
      expect((await upload(started, bytes)).ok).toBe(false);
      expect((await upload({ ...started, headers: own }, bytes)).ok).toBe(false);
      expect(await keep("sam", started.id)).toMatchObject(refused);
      // The confirmation compares by itself, too.
      bucket.set(`apps/league/set-everyone/syncable/${started.id}`, bytes);
      expect(await keep("sam", started.id)).toMatchObject(refused);
      expect(await open("sam", started.id)).toBeNull();
    }
    expect((await upload(started)).status).toBe(200);
    expect(await open("sam", started.id)).toBeNull();
    await wait(61);
    expect(await keep("sam", started.id)).toMatchObject({ status: 404 });
    expect(await open("sam", started.id)).toBeNull();
    expect(await open("sam", await attach("sam"))).toBe(SEEN);
  });

  it("can still be confirmed after 59 minutes, and stays confirmed", async () => {
    const started = await start("sam");
    await upload(started);
    await wait(59);
    expect(await keep("sam", started.id)).toMatchObject({ status: 200 });
    await wait(500);
    expect(await keep("sam", started.id)).toMatchObject({ status: 200 });
  });

  it("is confirmed for its uploader alone, before and after the first time (APP-DATA-764)", async () => {
    const started = await start("sam");
    await upload(started);
    const unknown = await keep("kim", randomUUID());
    expect(unknown.status).toBe(404);
    expect(await keep("kim", started.id)).toEqual(unknown);
    expect(await keep("sam", started.id)).toEqual({
      status: 200,
      body: { id: started.id, mimeType: "image/png", sizeBytes: SKETCH.length },
    });
    expect(await keep("kim", started.id)).toEqual(unknown);
  });

  it("closes its link after five minutes, and a new one opens (APP-DATA-766)", async () => {
    const file = await attach("sam");
    const { [file]: url } = await links("kim", [file]);
    await wait(4);
    expect((await fetch(url!)).status).toBe(200);
    await wait(2);
    expect((await fetch(url!)).status).toBe(403);
    expect(await open("kim", file)).toBe(SEEN);
  });

  it("comes with headers that neither the uploader nor the holder of the link picks (APP-DATA-767)", async () => {
    const page = new TextEncoder().encode("<script>alert(1)</script>");
    for (const [announced, served] of [
      ["image/png", "image/png"],
      ["text/markdown", "text/plain; charset=utf-8"],
      ["text/html", "application/octet-stream"],
      ["image/svg+xml", "application/octet-stream"],
      ["application/x-unknown", "application/octet-stream"],
      ["", "application/octet-stream"],
      ["IMAGE/PNG; charset=x", "image/png"],
    ] as const) {
      const file = await attach("sam", page, announced);
      const { [file]: url } = await links("kim", [file], { name: 'Pläne "neu"\ud800.html' });
      const res = await fetch(url!);
      expect(res.headers.get("Content-Type"), announced).toBe(served);
      expect(res.headers.get("Content-Disposition"), announced).toBe(
        `attachment; filename="Pl_ne _neu__.html"; filename*=UTF-8''Pl%C3%A4ne%20_neu__.html`,
      );
      for (const [header, value] of [
        ["response-content-type", "text/html"],
        ["response-content-disposition", "inline"],
      ] as const) {
        const changed = new URL(url!);
        changed.searchParams.set(header, value);
        expect((await fetch(changed)).status, header).toBe(403);
        changed.searchParams.delete(header);
        expect((await fetch(changed)).status, header).toBe(403);
      }
    }
  });

  it("goes for everybody when a member removes it, also for a link in use (APP-DATA-768)", async () => {
    const file = await attach("sam");
    const { [file]: url } = await links("leo", [file]);
    expect((await fetch(url!)).status).toBe(200);
    expect(await remove("kim", file)).toMatchObject({ status: 200 });
    for (const id of ["sam", "kim", "leo"]) expect(await open(id, file), id).toBeNull();
    expect((await fetch(url!)).status).toBe(404);
  });

  it("holds 25 MB at most (APP-DATA-769)", async () => {
    const size = (sizeBytes: number) =>
      ask("sam", "POST", `${SET}/files`, { ...announce(SKETCH), sizeBytes });
    expect(await size(25 * MB + 1)).toEqual({
      status: 400,
      body: { error: "A shared file may hold at most 25 MB", code: "file-too-large" },
    });
    const whole = new Uint8Array(25 * MB).fill(7);
    const file = await attach("sam", whole);
    const { [file]: url } = await links("kim", [file]);
    expect((await (await fetch(url!)).arrayBuffer()).byteLength).toBe(25 * MB);
  });

  it("starts only while the files of the app stay within 1 GB (APP-DATA-770)", async () => {
    const small = await attach("sam");
    const large = randomUUID();
    const room = SHARED_FILES_MAX_BYTES - 2 * SKETCH.length;
    await state.pg.query(
      `INSERT INTO ${FILES} (user_id, id, mime_type, size_bytes, content_hash, created_by, created_at, kept_at)
       VALUES ('set-everyone', $1, 'image/png', $2, 'h', 'kim', now(), now())`,
      [large, room + 1],
    );
    const body = announce(SKETCH);
    expect(await ask("sam", "POST", `${SET}/files`, body)).toMatchObject({
      status: 409,
      body: { code: "files-full", error: expect.stringContaining("1 GB") as string },
    });
    // Another app has a limit of its own.
    await start("sam", SKETCH, "image/png", "planner");
    expect(await open("kim", small)).toBe(SEEN);
    await remove("kim", large);
    expect(await ask("sam", "POST", `${SET}/files`, body)).toMatchObject({ status: 200 });
    // Exactly 1 GB fits.
    await state.pg.query(`DELETE FROM ${FILES} WHERE kept_at IS NULL`);
    await state.pg.query(
      `INSERT INTO ${FILES} (user_id, id, mime_type, size_bytes, content_hash, created_by, created_at, kept_at)
       VALUES ('set-everyone', $1, 'image/png', $2, 'h', 'kim', now(), now())`,
      [large, room],
    );
    expect(await ask("sam", "POST", `${SET}/files`, body)).toMatchObject({ status: 200 });
  });

  it("answers a repeated request as the first one (APP-DATA-771)", async () => {
    const started = await start("sam");
    await upload(started);
    const first = await keep("sam", started.id);
    expect(first.status).toBe(200);
    expect(await keep("sam", started.id)).toEqual(first);
    expect(await open("kim", started.id)).toBe(SEEN);
    const gone = await remove("kim", started.id);
    expect(gone.status).toBe(200);
    expect(await remove("kim", started.id)).toEqual(gone);
    expect(await open("kim", started.id)).toBeNull();
    // A confirmation that arrives late brings nothing back.
    expect((await keep("sam", started.id)).status).toBe(404);
  });

  it("comes with the links of a whole page, without the removed ones (APP-DATA-772)", async () => {
    const files: string[] = [];
    for (let i = 0; i < 30; i++) files.push(await attach("sam"));
    await remove("kim", files[7]!);
    const found = await links("leo", files);
    expect(Object.keys(found).sort()).toEqual(files.filter((_f, i) => i !== 7).sort());
    const many = Array.from({ length: 101 }, () => ({ id: files[0]!, name: "x" }));
    expect((await ask("leo", "POST", `${SET}/files/links`, { files: many })).status).toBe(400);
    expect((await ask("leo", "POST", `${SET}/files/links`, { files: many.slice(1) })).status).toBe(
      200,
    );
  });
});

describe("personal and shared files of one app", () => {
  it("never mix, also under one name (APP-DATA-773)", async () => {
    const shared = await attach("sam");
    const kims = await attach("kim", new TextEncoder().encode("Kim shares this"));
    const sharedKey = `apps/league/set-everyone/syncable/${shared}`;
    // Sam's personal file carries the ID of the shared one, and Kim's one another UUID.
    const own = new TextEncoder().encode("Sam's own");
    const twin = randomUUID();
    const samsKey = await addPersonal("sam", shared, own);
    const kimsKey = await addPersonal("kim", twin, new TextEncoder().encode("Kim's own"));
    expect(samsKey).toBe(`apps/league/sam/syncable/${shared}`);
    const before = await everything();

    // Each address shows its own file under the one name.
    expect(await open("sam", shared)).toBe(SEEN);
    const mine = await ask("sam", "POST", "/app-data/file-urls", { subKeys: [shared, kims] });
    const urls = mine.body["urls"] as Record<string, string>;
    expect(Object.keys(urls)).toEqual([shared]);
    expect(await (await fetch(urls[shared]!)).text()).toBe("Sam's own");
    expect(await open("sam", kims)).toBe("Kim shares this");

    const hash = sha256(SKETCH).digest("hex");
    for (const [method, path, body] of [
      ["GET", `/app-data/files/${kims}`],
      ["GET", `/app-data/files/${encodeURIComponent(sharedKey)}`],
      ["DELETE", `/app-data/files/${kims}`],
      ["GET", `/files/${sharedKey}/presign`],
      ["GET", `/files/${sharedKey}/stat`],
      ["DELETE", `/files/${sharedKey}`],
      ["POST", "/files/presign", { key: sharedKey, contentHash: hash }],
      ["POST", `${SET}/files/links`, { files: [{ id: twin, name: "x" }] }],
      ["POST", `${SET}/files/links`, { files: [{ id: samsKey, name: "x" }] }],
      [
        "POST",
        `${SET}/files/links`,
        { files: [{ id: `../../sam/syncable/${shared}`, name: "x" }] },
      ],
      ["POST", `${SET}/files/${twin}/keep`],
      ["DELETE", `${SET}/files/${twin}`],
      ["DELETE", `${SET}/files/${encodeURIComponent(kimsKey)}`],
      ["DELETE", `${SET}/files/${kimsKey}`],
    ] as const) {
      const answer = await ask("sam", method, path, body);
      const label = `${method} ${path}: ${JSON.stringify(answer)}`;
      expect(JSON.stringify(answer.body), label).not.toContain("X-Amz-Signature");
      if (answer.status === 200) {
        expect([{ links: [] }, { deleted: true }, { ok: true }], label).toContainEqual(answer.body);
      }
      expect(await everything(), label).toEqual(before);
    }
    const listed = await ask("sam", "GET", "/app-data/files");
    expect(JSON.stringify(listed.body)).toContain(shared);
    expect(JSON.stringify(listed.body)).not.toContain(kims);

    // Each removal takes its own file alone.
    expect((await remove("sam", shared)).status).toBe(200);
    expect(bucket.has(sharedKey)).toBe(false);
    expect(new TextDecoder().decode(bucket.get(samsKey))).toBe("Sam's own");
    expect((await ask("kim", "DELETE", `/app-data/files/${twin}`)).status).toBe(200);
    expect(bucket.has(kimsKey)).toBe(false);
    expect(await open("sam", kims)).toBe("Kim shares this");
  });
});

describe("the way to an app's shared files", () => {
  /** The four requests, and none of them may succeed. */
  async function refuses(
    id: string,
    file: string,
    statuses: number[],
    { app = APP, set = EVERYONE_SET_ID, appServer = true } = {},
  ): Promise<void> {
    const before = await everything();
    const below = `/app-data/sets/${set}/files`;
    for (const [method, path, body] of [
      ["POST", below, announce(SKETCH)],
      ["POST", `${below}/${file}/keep`],
      ["POST", `${below}/links`, { files: [{ id: file, name: "x" }] }],
      ["DELETE", `${below}/${file}`],
    ] as const) {
      const answer = await ask(id, method, path, body, { app, appServer });
      const label = `${method} ${path}: ${JSON.stringify(answer)}`;
      expect(statuses, label).toContain(answer.status);
      expect(JSON.stringify(answer.body), label).not.toContain("X-Amz-Signature");
    }
    expect(await everything()).toEqual(before);
  }

  it("needs the mark of the app's server (APP-DATA-765)", async () => {
    const file = await attach("sam");
    await refuses("sam", file, [403], { appServer: false });
    // A page that asks the cloud without the app's signature, also with the mark.
    for (const headers of [{}, { "X-Starkeep-App-Server": "1" }]) {
      const res = await fetch(`${CLOUD}/apps/${APP}${SET}/files/links`, {
        method: "POST",
        headers: { ...headers, "X-Starkeep-User-Token": tokens.get("sam")! },
        body: JSON.stringify({ files: [{ id: file, name: "x" }] }),
      });
      expect(res.status).toBe(401);
    }
    expect(await open("sam", file)).toBe(SEEN);
  });

  it("is not found where no such file exists for the app (ACCESS-776)", async () => {
    const file = await attach("sam");
    await refuses("sam", file, [404], { set: "set-other" });
    await refuses("sam", file, [404], { set: "sam" });
    await refuses("sam", file, [404], { set: "kim" });
    // An app with shared entries alone, whose table of files is still there.
    await install("planner", false);
    await refuses("sam", file, [404], { app: "planner" });
    for (const [method, path] of [
      ["GET", ""],
      ["GET", `/${file}`],
      ["PUT", `/${file}`],
      ["POST", `/${file}`],
      ["GET", "/links"],
      ["DELETE", ""],
      ["DELETE", `/${file}/keep`],
      ["POST", `/${file.toUpperCase()}/keep`],
      ["POST", `/${file}/keep/`],
    ] as const) {
      const answer = await ask(
        "sam",
        method,
        `${SET}/files${path}`,
        method === "GET" ? undefined : {},
      );
      expect(answer.status, `${method} ${path}`).toBe(404);
    }
    const started = await start("sam");
    await upload(started);
    expect(await open("sam", started.id)).toBeNull();
    expect(await open("sam", file)).toBe(SEEN);
    await remove("sam", file);
    expect(await open("sam", file)).toBeNull();
  });

  it("leads another app to its own files alone (ACCESS-776, ACCESS-777)", async () => {
    const file = await attach("sam");
    const before = await everything();
    expect(await open("sam", file, "planner")).toBeNull();
    expect((await keep("sam", file, "planner")).status).toBe(404);
    expect((await remove("sam", file, "planner")).status).toBe(404);
    expect(await everything()).toEqual(before);
    // The same ID in both apps names two files.
    await state.pg.query(
      `INSERT INTO app_data.planner___starkeep_shared_files SELECT * FROM ${FILES}`,
    );
    bucket.set(`apps/planner/set-everyone/syncable/${file}`, new TextEncoder().encode("planner's"));
    expect(await open("sam", file, "planner")).toBe("planner's");
    expect((await remove("sam", file, "planner")).status).toBe(200);
    expect(await open("sam", file, "planner")).toBeNull();
    expect(await open("sam", file)).toBe(SEEN);
  });

  it("opens exactly for a member who may use the app (ACCESS-778)", async () => {
    const sams = await attach("sam");
    // Max has no common data and gets the app by name.
    const maxs = await attach("max");
    expect(await open("max", sams)).toBe(SEEN);
    await allow("max", ["planner"]);
    await refuses("max", sams, [403]);
    expect(await open("sam", maxs)).toBe(SEEN);
  });

  it("stays open to the others after an account is deleted (ACCESS-779)", async () => {
    const file = await attach("leo");
    const own = await addPersonal("leo", "own", SKETCH);
    // What the script for a deleted account does, for this person's ID.
    const { rows } = await state.pg.query<{ t: string }>(
      `SELECT table_name AS t FROM information_schema.columns
       WHERE table_schema = 'app_data' AND column_name = 'user_id'`,
    );
    for (const { t } of rows) {
      await state.pg.query(`DELETE FROM app_data."${t}" WHERE user_id = 'leo'`);
    }
    for (const key of [...bucket.keys()]) {
      if (/^apps\/[^/]+\/leo\//.test(key)) bucket.delete(key);
    }
    await state.pg.query(`DELETE FROM platform.accounts WHERE user_id = 'leo'`);
    expect(bucket.has(own)).toBe(false);
    expect(await open("sam", file)).toBe(SEEN);
  });
});

describe("a request that no file fits", () => {
  it("says what is wrong with it", async () => {
    const good = announce(SKETCH);
    for (const [body, error] of [
      [{ ...good, mimeType: 7 }, /mimeType/],
      [{ ...good, mimeType: "png" }, /mimeType/],
      [{ ...good, sizeBytes: "7" }, /sizeBytes/],
      [{ ...good, sizeBytes: -1 }, /sizeBytes/],
      [{ ...good, sizeBytes: 1.5 }, /sizeBytes/],
      [{ ...good, contentHash: good.contentHash.toUpperCase() }, /contentHash/],
      [{ ...good, contentHash: undefined }, /contentHash/],
      [undefined, /mimeType/],
    ] as const) {
      const answer = await ask("sam", "POST", `${SET}/files`, body);
      expect(answer.status, JSON.stringify(body)).toBe(400);
      expect(answer.body["error"]).toMatch(error);
    }
    for (const body of [
      undefined,
      {},
      { files: "x" },
      { files: [null] },
      { files: [{ id: "x" }] },
    ]) {
      expect((await ask("sam", "POST", `${SET}/files/links`, body)).status).toBe(400);
    }
    expect(await links("sam", [])).toEqual({});
  });
});

describe("a request that the database keeps refusing", () => {
  it("asks for another try when too many changes meet", async () => {
    const started = await start("sam");
    await upload(started);
    const answer = state.answer;
    state.answer = async (text, values) => {
      if (/^update .*_starkeep_shared_files/.test(text)) {
        throw Object.assign(new Error("change conflicts with another transaction (OC000)"), {
          code: "40001",
        });
      }
      return answer(text, values);
    };
    const again = {
      status: 503,
      body: { error: "Too many changes met at the same moment. Try again." },
    };
    try {
      expect(await keep("sam", started.id)).toEqual(again);
      expect(await remove("sam", started.id)).toEqual(again);
    } finally {
      state.answer = answer;
    }
    // Nothing happened, so the next try succeeds.
    expect((await keep("sam", started.id)).status).toBe(200);
    expect(await open("sam", started.id)).toBe(SEEN);
  });
});

describe("the key of a shared file", () => {
  it("is one of the app's set or none, whatever the ID is", () => {
    const scope = testSetScope(APP, "sam");
    const pieces = [
      "..",
      ".",
      "/",
      "%2F",
      "%2e%2e",
      "sam",
      "set-everyone",
      "apps",
      "league",
      "syncable",
      "\0",
      "\n",
      " ",
      "*",
      "common-data",
      "a",
      "0",
      "-",
    ];
    const pick = <T>(from: readonly T[]) => from[Math.floor(Math.random() * from.length)]!;
    let keys = 0;
    for (let i = 0; i < 2000; i++) {
      const uuid = randomUUID();
      const junk = Array.from({ length: 1 + Math.floor(Math.random() * 6) }, () =>
        pick(pieces),
      ).join("");
      const id = pick([
        uuid,
        junk,
        `${uuid}${junk}`,
        `${junk}${uuid}`,
        `${uuid}\n`,
        uuid.toUpperCase(),
        `apps/planner/set-everyone/syncable/${uuid}`,
        `../../sam/syncable/${uuid}`,
      ]);
      const key = sharedFileKey(scope, id);
      if (id === uuid) {
        keys++;
        expect(key).toBe(`apps/league/set-everyone/syncable/${uuid}`);
      } else {
        expect(key, JSON.stringify(id)).toBeNull();
      }
      const path = fileRequestOf("DELETE", `/${id}`);
      expect(path === null, JSON.stringify(id)).toBe(id !== uuid);
    }
    expect(keys).toBeGreaterThan(100);
    // A scope that the decision never makes gives no key, either.
    expect(sharedFileKey(testSetScope(APP, "sam", "sam"), randomUUID())).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The cleanup, against a plain second version of the rule
// ---------------------------------------------------------------------------

describe("the cleanup of leftovers", () => {
  /** A seeded generator, so a failure names the order that failed. */
  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  it(
    "never takes a confirmed file, and leaves no bytes without a row, in 2,000 random orders",
    { timeout: 600_000 },
    async () => {
      const scope = testSetScope(APP, "sam");
      const store = new Set<string>();
      /** After how many more steps of the storage or the database the function stops. */
      let stepsLeft = Infinity;
      const step = () => {
        if (stepsLeft-- <= 0) throw new Error("the function stopped");
      };
      const bytes: SharedFileBytes = {
        getSignedPutUrl: async () => "link",
        getSignedUrl: async () => "link",
        stat: async (key) => {
          step();
          return store.has(key)
            ? {
                sizeBytes: SKETCH.length,
                checksumSha256: sha256(SKETCH).digest("base64"),
                storageClass: "STANDARD",
                availability: { state: "instant" as const },
              }
            : null;
        },
        delete: async (key) => {
          step();
          store.delete(key);
        },
      };
      const client = {
        query: async (text: string, values?: unknown[]) => {
          step();
          return { rows: (await state.pg.query(text, values)).rows as Record<string, unknown>[] };
        },
        end: async () => {},
      };
      const connections = { client, openFiles: async () => bytes };
      const rows = new DsqlSharedFiles(client, APP, EVERYONE_SET_ID);
      /** One request. True for a success, false for a refusal, null for a stop halfway. */
      const request = async (method: string, path: string, body = "", stops = Infinity) => {
        stepsLeft = stops;
        try {
          const answer = await answerFileRequest(
            scope,
            fileRequestOf(method, path)!,
            body,
            connections,
          );
          return {
            ok: answer.statusCode === 200,
            body: JSON.parse(answer.body) as { id?: string },
          };
        } catch {
          return null;
        } finally {
          stepsLeft = Infinity;
        }
      };
      const keyOf = (id: string) => sharedFileKey(scope, id)!;
      let confirmed = 0;
      let cleaned = 0;

      for (let order = 0; order < 2000; order++) {
        const next = random(order);
        const upTo = (n: number) => Math.floor(next() * n);
        await state.pg.exec(`TRUNCATE ${FILES}`);
        store.clear();
        const files: {
          id: string;
          age: number;
          kept: boolean;
          removed: boolean;
          unsure: boolean;
        }[] = [];
        for (let i = 0; i < 14; i++) {
          const file = files[upTo(files.length)];
          const stops = next() < 0.25 ? upTo(6) : Infinity;
          const what = [0, 1, 1, 2, 2, 3, 4][upTo(7)];
          if (what === 0 || !file) {
            const answer = await request("POST", "", JSON.stringify(announce(SKETCH)), stops);
            // A start that stopped halfway gave no link, so no bytes arrive for it.
            if (answer?.ok) {
              files.push({
                id: answer.body.id!,
                age: 0,
                kept: false,
                removed: false,
                unsure: false,
              });
            }
          } else if (what === 1) {
            // The link lives five minutes, and the bytes may arrive late.
            if (file.age < 110) store.add(keyOf(file.id));
          } else if (what === 2) {
            const arrived = store.has(keyOf(file.id));
            const answer = await request("POST", `/${file.id}/keep`, "", stops);
            const may = !file.removed && !file.unsure && (file.kept || (arrived && file.age <= 60));
            if (answer && !file.unsure) expect(answer.ok, `order ${order}`).toBe(may);
            if (answer?.ok) file.kept = true;
            // A stopped confirmation may have stored its row. The next one tells.
            if (!answer && may) file.unsure = true;
          } else if (what === 3) {
            const answer = await request("DELETE", `/${file.id}`, "", stops);
            if (answer?.ok || !answer) {
              // A stop may come before or after the row says so.
              const { rows: marks } = await state.pg.query(
                `SELECT 1 FROM ${FILES} WHERE id = $1 AND removed_at IS NULL`,
                [file.id],
              );
              if (marks.length === 0) {
                file.removed = true;
                file.kept = false;
              }
            }
          } else {
            const minutes = [7, 45, 61, 121][upTo(4)]!;
            await wait(minutes);
            for (const one of files) one.age += minutes;
          }
          if (file?.unsure) {
            file.kept = (await rows.keptTypes([file.id])).size > 0;
            file.unsure = false;
          }
          // No confirmed file ever loses its bytes or its row.
          const kept = files.filter((one) => one.kept).map(({ id }) => id);
          const found = [...(await rows.keptTypes(files.map(({ id }) => id))).keys()];
          expect(found.sort(), `order ${order}, step ${i}`).toEqual([...kept].sort());
          for (const id of kept)
            expect(store.has(keyOf(id)), `order ${order}, step ${i}`).toBe(true);
        }
        // After the last cleanup, only confirmed files are left.
        await wait(121);
        const before = store.size;
        expect((await request("POST", "", JSON.stringify(announce(SKETCH))))!.ok).toBe(true);
        const kept = files.filter((one) => one.kept).map(({ id }) => id);
        expect([...store].sort(), `order ${order}`).toEqual(kept.map(keyOf).sort());
        confirmed += kept.length;
        cleaned += before - store.size;
      }
      // The orders met both cases often.
      expect(confirmed).toBeGreaterThan(200);
      expect(cleaned).toBeGreaterThan(200);
    },
  );

  it("goes on after a failure of the storage, and the request succeeds", async () => {
    const left = await start("sam");
    await upload(left);
    await wait(121);
    const key = `apps/league/set-everyone/syncable/${left.id}`;
    s3Mock.on(DeleteObjectCommand).rejectsOnce(new Error("SlowDown"));
    await start("kim");
    expect(bucket.has(key)).toBe(true);
    s3Mock.on(DeleteObjectCommand).callsFake(async ({ Key }: { Key: string }) => {
      bucket.delete(Key);
      return {};
    });
    await start("kim");
    expect(bucket.has(key)).toBe(false);
    const { rows } = await state.pg.query(`SELECT 1 FROM ${FILES} WHERE id = $1`, [left.id]);
    expect(rows).toEqual([]);
  });

  it("also runs when a member removes a file", async () => {
    await upload(await start("sam"));
    const file = await attach("kim");
    await wait(121);
    expect(bucket.size).toBe(2);
    expect((await remove("kim", file)).status).toBe(200);
    expect([...bucket.keys()]).toEqual([]);
  });

  it("counts the two hours from the first removal, however often the app repeats it", async () => {
    const file = await attach("sam");
    for (let i = 0; i < 3; i++) {
      expect((await remove("sam", file)).status).toBe(200);
      await wait(50);
    }
    await start("kim");
    expect((await remove("sam", file)).status).toBe(404);
  });

  it("takes bytes that an old link brings back after the removal", async () => {
    const started = await start("sam");
    await upload(started);
    await keep("sam", started.id);
    await remove("sam", started.id);
    expect((await upload(started)).status).toBe(200);
    expect(await open("sam", started.id)).toBeNull();
    await wait(121);
    await start("kim");
    expect([...bucket.keys()]).toEqual([]);
  });

  it("leaves a file alone that a removal meets between the check and the confirmation", async () => {
    const started = await start("sam");
    await upload(started);
    s3Mock.on(HeadObjectCommand).callsFake(async () => {
      await asInstaller();
      await state.pg.query(`UPDATE ${FILES} SET removed_at = now() WHERE id = $1`, [started.id]);
      return { ContentLength: SKETCH.length, ChecksumSHA256: sha256(SKETCH).digest("base64") };
    });
    expect((await keep("sam", started.id)).status).toBe(404);
    expect(await open("sam", started.id)).toBeNull();
  });
});
