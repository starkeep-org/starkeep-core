/**
 * Which apps an account may use (STA-351). The cloud operator's choice lives
 * in `platform.accounts` and `platform.app_entitlements`, and every branch of
 * the broker that serves an app's request asks here, after its data group
 * check. An account with no row may use every app, so an account that nobody
 * limited loses nothing.
 *
 * The broker reads the choice as Starkeep Drive on a session that names no
 * user. A read that fails is never a refusal: the caller answers 503, and the
 * next request asks again.
 */
import {
  ACCOUNT_APPS_UNAVAILABLE,
  ACCOUNT_APPS_UNAVAILABLE_MESSAGE,
  APP_NOT_ALLOWED,
  appNotAllowedMessage,
  CLOUD_TABLES,
} from "@starkeep/protocol-primitives";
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

/**
 * Whether the account may use the app. Throws {@link AccountAppsUnavailable}
 * when the cloud cannot tell.
 *
 * Starkeep Drive is always allowed. Drive's devices and outside clients
 * hold a member's whole library, and the data group decides about the library.
 */
export async function mayUseApp(
  userId: string,
  appId: string,
  openClient: OpenPlatformClient,
  { waitMs, confirmRefusal = false }: AccountAppCheckOptions = {},
): Promise<"allowed" | "refused"> {
  if (appId === USER_DATA_OWNER_APP_ID) return "allowed";
  const askedAt = Date.now();
  let cached = accountAppsCache.get(userId);
  if (!cached || askedAt >= cached.until || (confirmRefusal && !allows(cached.answer, appId))) {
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
  return allows(cached.answer, appId) ? "allowed" : "refused";
}

function allows(answer: AccountApps, appId: string): boolean {
  return answer.kind === "all" || answer.apps.has(appId);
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

/** What a branch answers for an account that may not use the app, or that nobody could check. */
export interface AccountAppRefusal {
  status: 403 | 503;
  message: string;
  code: typeof APP_NOT_ALLOWED | typeof ACCOUNT_APPS_UNAVAILABLE;
}

/** {@link mayUseApp} as the answer of a request, or null for an app the account may use. */
export async function refuseAccountApp(
  userId: string,
  appId: string,
  openClient: OpenPlatformClient,
  options: AccountAppCheckOptions = {},
): Promise<AccountAppRefusal | null> {
  try {
    if ((await mayUseApp(userId, appId, openClient, options)) === "allowed") return null;
  } catch (err) {
    if (!(err instanceof AccountAppsUnavailable)) throw err;
    return { status: 503, message: err.message, code: ACCOUNT_APPS_UNAVAILABLE };
  }
  return {
    status: 403,
    message: appNotAllowedMessage(await appNameOf(appId, openClient, options.waitMs)),
    code: APP_NOT_ALLOWED,
  };
}
