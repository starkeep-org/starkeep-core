/**
 * Which apps an account may use (STA-351). The cloud operator's choice lives
 * in `platform.accounts` and `platform.app_entitlements`. Only the decision in
 * `request-scope.ts` asks here, for every door of the broker. An account with
 * common data and no row may use every app, so an account that nobody limited
 * loses nothing. An account without common data may use the apps on its list
 * and no other.
 *
 * The broker reads the choice as Starkeep Drive on a session that names no
 * user. A read that fails is never a refusal: the caller answers 503, and the
 * next request asks again.
 *
 * {@link chosenCloudApps} tells a computer the same choice and decides nothing.
 */
import { ACCOUNT_APPS_UNAVAILABLE_MESSAGE, CLOUD_TABLES } from "@starkeep/protocol-primitives";
import { postgresCompiler, withOccRetry, type DatabaseClient } from "@starkeep/storage-aurora-dsql";
import { USER_DATA_OWNER_APP_ID } from "./access-enforcer.js";

/**
 * How long this container keeps one account's apps. A narrowed choice reaches
 * every request within this time, and a notice ticket issued just before it
 * ends keeps its channels for the ticket's own life.
 */
export const ACCOUNT_APPS_TTL_MS = 120_000;

/**
 * How long a caller that must answer soon, checked or not, waits for the
 * check, as `waitMs`. Opening a connection to the database can take two limits
 * of `CONNECT_LIMIT_MS`, and a statement has no limit of its own.
 */
export const ACCOUNT_APPS_WAIT_MS = 3_000;

/** The apps an account may use. */
export type AccountApps = { kind: "all" } | { kind: "list"; apps: ReadonlySet<string> };

/** The cloud could not read the account's apps, so it can neither serve nor refuse. */
export class AccountAppsUnavailable extends Error {
  constructor(cause: unknown) {
    super(ACCOUNT_APPS_UNAVAILABLE_MESSAGE, { cause });
    this.name = "AccountAppsUnavailable";
  }
}

/** Opens a client as Drive with no user. Called only when a container has no fresh answer. */
export type OpenPlatformClient = () => Promise<DatabaseClient>;

type Db = Record<string, Record<string, unknown>>;
const compiler = postgresCompiler as unknown as import("kysely").Kysely<Db>;

/**
 * One account's apps. One statement reads both tables, because a choice saved
 * between two reads could look like "no apps".
 */
export async function loadAccountApps(
  client: DatabaseClient,
  userId: string,
): Promise<AccountApps> {
  const { sql, parameters } = compiler
    .selectFrom(`${CLOUD_TABLES.accounts} as a`)
    .leftJoin(`${CLOUD_TABLES.appEntitlements} as e`, "e.user_id", "a.user_id")
    .select(["a.all_apps", "e.app_id"])
    .where("a.user_id", "=", userId)
    .compile();
  const { rows } = await withOccRetry("account-apps", () => client.query(sql, [...parameters]));
  if (rows.length === 0) return { kind: "all" };
  const all = rows[0]!.all_apps;
  // Neither "every app" nor "no app" is a safe guess for an answer that holds no choice.
  if (typeof all !== "boolean") throw new Error("platform.accounts answered without all_apps");
  if (all) return { kind: "all" };
  return {
    kind: "list",
    apps: new Set(rows.map((r) => r.app_id).filter((id): id is string => typeof id === "string")),
  };
}

const accountAppsCache = new Map<string, { answer: AccountApps; until: number }>();
const appNameCache = new Map<string, { name: string; until: number }>();

/** Test seam: forget every account's apps, as a new container does. */
export function __resetAccountAppsForTests(): void {
  accountAppsCache.clear();
  appNameCache.clear();
}

export interface AccountAppCheckOptions {
  /** Give up on each read of the database after this long. Without it, the check waits. */
  waitMs?: number;
  /**
   * Read the choice again before an answer of "refused" from memory. A caller
   * asks for it when its refusal ends something that the member must start
   * again, such as a job: an app that the cloud operator gave back a minute ago
   * must not cost the member that.
   */
  confirmRefusal?: boolean;
}

/** `work`, or an error once `waitMs` passed. The work itself goes on. */
export async function within<T>(work: Promise<T>, waitMs: number | undefined): Promise<T> {
  if (waitMs === undefined) return work;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${waitMs} ms`)), waitMs);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** `"needs-common-data"`: the stored choice is every app, which counts only with common data. */
export type AppAccess = "allowed" | "refused" | "needs-common-data";

/**
 * Whether the account may use the app. Throws {@link AccountAppsUnavailable}
 * when the cloud cannot tell.
 *
 * `everyAppCounts` says whether "every app" is a yes, which it is only for an
 * account with common data. The group comes with each token, so the cache keeps
 * the stored choice and not the verdict.
 *
 * Starkeep Drive holds a member's whole library, so common data alone decides
 * about Drive, and no list does.
 */
export async function mayUseApp(
  userId: string,
  appId: string,
  everyAppCounts: boolean,
  openClient: OpenPlatformClient,
  { waitMs, confirmRefusal = false }: AccountAppCheckOptions = {},
): Promise<AppAccess> {
  if (appId === USER_DATA_OWNER_APP_ID) return everyAppCounts ? "allowed" : "refused";
  const askedAt = Date.now();
  let cached = accountAppsCache.get(userId);
  if (
    !cached ||
    askedAt >= cached.until ||
    (confirmRefusal && !allows(cached.answer, appId, everyAppCounts))
  ) {
    try {
      const read = async () => loadAccountApps(await openClient(), userId);
      const answer = await within(read(), waitMs);
      // Counted from before the read, so a slow read never stretches the limit.
      cached = { answer, until: askedAt + ACCOUNT_APPS_TTL_MS };
    } catch (err) {
      console.error("[account-apps] reading an account's apps failed:", err);
      throw new AccountAppsUnavailable(err);
    }
    accountAppsCache.set(userId, cached);
  }
  if (allows(cached.answer, appId, everyAppCounts)) return "allowed";
  return cached.answer.kind === "all" ? "needs-common-data" : "refused";
}

function allows(answer: AccountApps, appId: string, everyAppCounts: boolean): boolean {
  return answer.kind === "all" ? everyAppCounts : answer.apps.has(appId);
}

/**
 * The stored choice of an account's apps for the account's own computer: "all",
 * or the chosen apps that the cloud holds, without Starkeep Drive. It reads the
 * tables afresh, so a choice that an admin made a moment before a sign-in counts.
 * Throws {@link AccountAppsUnavailable} when the cloud cannot tell.
 */
export async function chosenCloudApps(
  userId: string,
  openClient: OpenPlatformClient,
): Promise<"all" | string[]> {
  try {
    const client = await openClient();
    const choice = await loadAccountApps(client, userId);
    if (choice.kind === "all") return "all";
    const chosen = [...choice.apps].filter((id) => id !== USER_DATA_OWNER_APP_ID);
    if (chosen.length === 0) return [];
    const { sql, parameters } = compiler
      .selectFrom(CLOUD_TABLES.appRegistry)
      .select("app_id")
      .where("app_id", "in", chosen)
      .orderBy("app_id")
      .compile();
    const { rows } = await withOccRetry("chosen-apps", () => client.query(sql, [...parameters]));
    return rows.map((row) => String(row.app_id));
  } catch (err) {
    console.error("[account-apps] reading the apps for a computer failed:", err);
    throw new AccountAppsUnavailable(err);
  }
}

/** The app's name for a member, or its ID when the registry holds no name or does not answer. */
export async function appNameOf(
  appId: string,
  openClient: OpenPlatformClient,
  waitMs: number | undefined,
): Promise<string> {
  const now = Date.now();
  const cached = appNameCache.get(appId);
  if (cached && now < cached.until) return cached.name;
  try {
    const { sql, parameters } = compiler
      .selectFrom(CLOUD_TABLES.appRegistry)
      .select("name")
      .where("app_id", "=", appId)
      .compile();
    const read = async () => (await openClient()).query(sql, [...parameters]);
    const { rows } = await within(read(), waitMs);
    const name = typeof rows[0]?.name === "string" && rows[0].name !== "" ? rows[0].name : appId;
    appNameCache.set(appId, { name, until: now + ACCOUNT_APPS_TTL_MS });
    return name;
  } catch (err) {
    console.error(`[account-apps] reading the name of ${appId} failed:`, err);
    return appId;
  }
}
