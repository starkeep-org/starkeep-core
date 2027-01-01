/**
 * A cloud in this process, for tests that send whole requests: the installer's
 * own statements make the database on PGlite, and the broker's own `handler`
 * answers. Every statement runs with the rights of the role that the broker
 * signs in as, so a table without a grant refuses it.
 *
 * The file replaces the database client, the answers of STS and SSM, the keys of
 * the sign-in service, S3 (`fake-s3.ts`), and the network to {@link CLOUD}. PGlite
 * has one connection, so the cloud answers one request after the other.
 */
import { mockClient } from "aws-sdk-client-mock";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { IoTDataPlaneClient } from "@aws-sdk/client-iot-data-plane";
import { S3Client } from "@aws-sdk/client-s3";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { vi } from "vitest";
import { signedFetch, type SharedDataCaller } from "@starkeep/app-client";
import type { AppSharedTable, SyncableTable } from "@starkeep/admin-manifest";
import { dropAllUserSchemas } from "../../../../storage-aurora-dsql/__tests__/pglite-reset.js";
import { runAppInstallDdl, runAppUninstallDdl } from "../../../src/dsql-ddl.js";
import { initializeCloudSchema } from "../../../src/dsql-schema-init.js";
import { __resetAccountAppsForTests } from "../src/account-apps.js";
import type { APIGatewayEvent, LambdaContext } from "../src/handler-utils.js";
import { ORIGIN_SECRET, registerBrowser } from "./browser-key-fixture.js";
import { BUCKET, createFakeS3 } from "./fake-s3.js";
import { PUSH_ENV } from "./notice-harness.js";
import { SYNC_HEADERS } from "./sync-headers.js";
import { installUserTokenFixture, mintTestUserToken } from "./user-token.js";

export const CLOUD = "https://cloud.execute-api.test";
const CLUSTER = {
  hostname: "fake.dsql.us-east-1.on.aws",
  region: "us-east-1",
  stackPrefix: "teststack",
  accountId: "123456789012",
  credentials: { accessKeyId: "AKIA", secretAccessKey: "secret" },
};
const CONTEXT: LambdaContext = {
  invokedFunctionArn: "arn:aws:lambda:us-east-1:123456789012:function:teststack-cds",
};

export interface LocalPerson {
  readonly admin?: boolean;
  /** The name that an admin typed, or null for none. */
  readonly name: string | null;
  /** The apps of the account. Missing means all apps. */
  readonly apps?: readonly string[];
}

export interface LocalApp {
  readonly personal?: readonly SyncableTable[];
  readonly shared: readonly AppSharedTable[];
  /** Whether the app keeps files of all its users, and files in groups. */
  readonly files?: { readonly everyone?: boolean; readonly groups?: boolean };
}

export interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

export type LocalCloud<P extends string> = Awaited<ReturnType<typeof openLocalCloud<P>>>;

export async function openLocalCloud<P extends string>(
  apps: Readonly<Record<string, LocalApp>>,
  people: Readonly<Record<P, LocalPerson>>,
) {
  Object.assign(process.env, {
    STACK_PREFIX: CLUSTER.stackPrefix,
    AURORA_ENDPOINT: "pglite.test",
    S3_BUCKET: BUCKET,
    AWS_REGION: CLUSTER.region,
    AWS_ACCESS_KEY_ID: "AKIAFAKE",
    AWS_SECRET_ACCESS_KEY: "fake-secret",
    STARKEEP_APP_CLIENT_MODE: "cloud",
    STARKEEP_ORIGIN_SECRET: ORIGIN_SECRET,
    ...PUSH_ENV,
  });
  const database = new PGlite();
  await database.waitReady;
  /** The role of the connection that sent the last statement, or null between requests. */
  let role: string | null = null;
  /** Each statement of the broker, for the tests that count them. */
  const sent: string[] = [];
  /** The statements that the database refuses to answer. */
  let failing: RegExp | null = null;

  const original = { Client: pg.Client, Pool: pg.Pool };
  async function installer(config: string | { text: string }, values?: unknown[]) {
    const text = typeof config === "string" ? config : config.text;
    if (/AWS IAM|sys\.iam_pg_role_mappings/.test(text)) return { rows: [], rowCount: 0 };
    const result = await database.query(text.replace(/\bINDEX ASYNC\b/g, "INDEX"), values);
    return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
  }
  class Pool {
    query = installer;
    connect = async () => ({ query: installer, release() {} });
    end = async () => {};
    on = () => this;
  }
  class Client {
    constructor(private readonly options: { user: string }) {}
    on = () => this;
    connect = async () => {};
    end = async () => {};
    async query(statement: string | { text: string; values?: unknown[] }, listed?: unknown[]) {
      const [text, values] =
        typeof statement === "string" ? [statement, listed] : [statement.text, statement.values];
      if (role !== this.options.user) {
        await database.exec(`SET ROLE "${this.options.user}"`);
        role = this.options.user;
      }
      sent.push(text);
      if (failing?.test(text)) throw new Error("Connection terminated unexpectedly");
      return { rows: (await database.query(text, values)).rows };
    }
  }
  Object.assign(pg, { Client, Pool });

  const ssm = mockClient(SSMClient);
  ssm.on(GetParameterCommand).callsFake(async ({ Name }: { Name: string }) => ({
    Parameter: { Value: JSON.stringify({ hmacSecret: `secret-${Name.split("/").pop()!}` }) },
  }));
  const s3 = createFakeS3();
  const sts = mockClient(STSClient);
  sts
    .on(AssumeRoleCommand)
    .callsFake(async (input: AssumeRoleCommand["input"]) => s3.assume(input));
  const files = mockClient(S3Client);
  mockClient(IoTDataPlaneClient);

  const { handler } = await import("../src/api-handler.js");
  await installUserTokenFixture();
  const withKeys = globalThis.fetch;
  async function gateway(url: URL, init: RequestInit = {}): Promise<Response> {
    const event = {
      rawPath: url.pathname,
      requestContext: { http: { method: init.method ?? "GET" }, domainName: url.host },
      headers: { ...SYNC_HEADERS, ...Object.fromEntries(new Headers(init.headers)) },
      queryStringParameters: Object.fromEntries(url.searchParams),
      ...(init.body ? { body: String(init.body) } : {}),
    } as unknown as APIGatewayEvent;
    const res = await handler(event, CONTEXT).finally(async () => {
      await database.exec("RESET ROLE");
      role = null;
    });
    s3.noteLinks(res.body);
    return new Response(res.body, { status: res.statusCode, headers: res.headers });
  }
  let last: Promise<unknown> = Promise.resolve();
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === CLOUD) {
      const answer = last.then(() => gateway(url, init));
      last = answer.catch(() => {});
      return answer;
    }
    if (url.host.startsWith(`${BUCKET}.s3.`)) return s3.follow(url, init);
    if (url.pathname.endsWith("/.well-known/jwks.json")) return withKeys(input, init);
    throw new Error(`A test asked for ${url.origin}, which is not the local cloud`);
  });

  const credsOf = (appId: string) => ({
    appId,
    hmacSecret: `secret-${appId}`,
    dataServerUrl: `${CLOUD}/apps/${appId}`,
  });
  const tokens = {} as Record<P, string>;
  for (const [id, { admin }] of Object.entries(people) as [P, LocalPerson][]) {
    const groups = ["starkeep-users", ...(admin ? ["starkeep-admins"] : [])];
    tokens[id] = await mintTestUserToken({ sub: id, "cognito:groups": groups });
  }

  const install = (appId: string, { personal = [], shared, files: kept = {} }: LocalApp) =>
    runAppInstallDdl(
      CLUSTER,
      appId,
      [],
      false,
      [...personal],
      false,
      [],
      false,
      [...shared],
      kept.everyone,
      kept.groups,
    );

  /** Give an account these apps and no other, or all apps. No container remembers the old choice. */
  async function allow(id: P, only: readonly string[] | undefined): Promise<void> {
    await database.query(`UPDATE platform.accounts SET all_apps = $2 WHERE user_id = $1`, [
      id,
      only === undefined,
    ]);
    await database.query(`DELETE FROM platform.app_entitlements WHERE user_id = $1`, [id]);
    for (const app of only ?? []) {
      await database.query(`INSERT INTO platform.app_entitlements VALUES ($1, $2)`, [id, app]);
    }
    __resetAccountAppsForTests();
  }

  return {
    database,
    sent,
    files,
    s3,
    install,
    /** An uninstall that keeps the app's data. */
    uninstall: (appId: string) => runAppUninstallDdl(CLUSTER, appId, appId, [], false),
    allow,

    /** An empty cloud with the apps and the accounts. */
    async reset(): Promise<void> {
      failing = null;
      sent.length = 0;
      files.reset();
      s3.reset();
      s3.answer(files);
      await dropAllUserSchemas(database);
      const { rows } = await database.query<{ r: string }>(
        `SELECT rolname AS r FROM pg_roles WHERE rolname LIKE 'teststack%'`,
      );
      for (const { r } of rows) await database.exec(`DROP OWNED BY "${r}"; DROP ROLE "${r}"`);
      await initializeCloudSchema({ ...CLUSTER, migrate: { allowBreaking: true } });
      await runAppInstallDdl(CLUSTER, "starkeep-drive", [], true, [], false, [], false);
      for (const [appId, app] of Object.entries(apps)) await install(appId, app);
      for (const [id, { name, apps: only }] of Object.entries(people) as [P, LocalPerson][]) {
        await database.query(
          `INSERT INTO platform.accounts (user_id, all_apps, display_name) VALUES ($1, true, $2)`,
          [id, name],
        );
        await allow(id, only);
      }
    },

    /** While `during` runs, the database answers no statement that matches. */
    async without<T>(statements: RegExp, during: () => Promise<T>): Promise<T> {
      failing = statements;
      return during().finally(() => (failing = null));
    },

    /** How the functions of the app client act for a person. */
    caller: (id: P, appId: string): SharedDataCaller => ({
      userToken: tokens[id],
      creds: credsOf(appId),
    }),

    /** A new browser of a person, with its key for an app. */
    browserOf: (id: P, appId: string) =>
      registerBrowser(database, { personId: id, appId, token: tokens[id] }),

    /** One request of an app's server for a person, past the functions of the client. */
    async ask(
      id: P,
      appId: string,
      method: string,
      path: string,
      body?: unknown,
      { appServer = false } = {},
    ): Promise<Answer> {
      const res = await signedFetch(credsOf(appId), path, {
        method,
        appServer,
        headers: { "X-Starkeep-User-Token": tokens[id] },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    },

    async close(): Promise<void> {
      Object.assign(pg, original);
      delete process.env.STARKEEP_APP_CLIENT_MODE;
      delete process.env.STARKEEP_ORIGIN_SECRET;
      vi.unstubAllGlobals();
      await database.close();
    },
  };
}
