/**
 * The cloud of `local-cloud.ts` for an app's local try: the broker's own handler over
 * PGlite, in the process of the app's server. Each person holds this one app and no
 * common data. It also takes the requests of a browser's copy, as CloudFront hands
 * them on. Run it with `tsx`, without the test runner.
 */
import type { AppManifest } from "@starkeep/admin-manifest";
import type { SharedDataCaller } from "@starkeep/app-client";
import { openLocalCloud, type LocalPerson } from "./local-cloud.js";
import { currentPlatformState } from "./platform-state-fixtures.js";
import { mintTestUserToken, TEST_CLIENT_ID, TEST_POOL_ID } from "./user-token.js";
import { __setPlatformStateReaderForTests } from "../src/platform-state.js";

const ORIGIN_SECRET = "o".repeat(32);
const WEEK_S = 7 * 24 * 3600;

export interface TryPerson {
  readonly id: string;
  readonly name: string;
}

export async function openTryCloud(manifest: AppManifest, people: readonly TryPerson[]) {
  const appId = manifest.id;
  const tables = manifest.infraRequirements!.appSharedData!.tables.map((table) => ({
    ...table,
    indexes: table.indexes ?? [],
  }));
  const accounts = people.map(({ id, name }) => [id, { name, apps: [appId] }] as const);
  const cloud = await openLocalCloud(
    { [appId]: { shared: tables } },
    Object.fromEntries(accounts) as Record<string, LocalPerson>,
  );
  Object.assign(process.env, {
    STARKEEP_ORIGIN_SECRET: ORIGIN_SECRET,
    STARKEEP_CLOUD_DATA_BASE: "https://cloud.execute-api.test",
    STARKEEP_USER_POOL_ID: TEST_POOL_ID,
    STARKEEP_USER_POOL_CLIENT_ID: TEST_CLIENT_ID,
  });
  __setPlatformStateReaderForTests(async () => currentPlatformState());
  await cloud.reset();
  await cloud.database.query(
    `INSERT INTO platform.app_registry (app_id, version, name, web_app, manifest) VALUES ($1, $2, $3, true, $4)`,
    [appId, manifest.version, manifest.name, JSON.stringify(manifest)],
  );
  const tokens = new Map<string, string>();
  for (const { id, name } of people) {
    const exp = Math.floor(Date.now() / 1000) + WEEK_S;
    const email = `${name.toLowerCase()}@example.com`;
    tokens.set(id, await mintTestUserToken({ sub: id, email, exp, "cognito:groups": [] }));
  }
  const { creds } = cloud.caller(people[0]!.id, appId);

  return {
    database: cloud.database,
    /** The statements that the broker sent since the last {@link clearStatements}. */
    statements: cloud.sent,
    creds: creds!,
    caller: (person: string): SharedDataCaller => ({ userToken: tokens.get(person)!, creds }),
    /** The cookies of a signed-in person's browser. */
    cookieOf: (person: string) => `sk_token=${tokens.get(person)!}`,
    /** A request of a person's browser to an address that the broker answers itself. */
    async fromBrowser(person: string, request: Request): Promise<Response> {
      const url = new URL(request.url);
      const headers = new Headers(request.headers);
      headers.set("cookie", `sk_token=${tokens.get(person)!}`);
      headers.set("x-starkeep-origin", ORIGIN_SECRET);
      return fetch(`https://cloud.execute-api.test${url.pathname}${url.search}`, {
        method: request.method,
        headers,
        body: await request.text(),
      });
    },
  };
}

export type TryCloud = Awaited<ReturnType<typeof openTryCloud>>;
