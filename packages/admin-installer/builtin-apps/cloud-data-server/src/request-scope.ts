/**
 * The one place that decides whether a request may reach a person's data
 * (STA-460). Each door proves who calls and for which app, and describes the
 * caller as a {@link Caller}. {@link decide} then asks, in this order:
 *
 * 1. Does the account hold common data, when the request asks for it?
 * 2. Does the person's ID have the form that a file key and a session tag need?
 * 3. Which app does the caller act as?
 * 4. May the account use the app? See `account-apps.ts`. Without common data,
 *    only an app on the account's list counts, and "every app" means none.
 * 5. Which library does the request reach? Today it is the person's own.
 *
 * The answer is a {@link RequestScope}. Every function that opens rows, files,
 * secrets, jobs or notices, or signs an access token, takes a scope or its
 * library, and only this file makes one. Code that skips the decision
 * therefore does not compile.
 */
import {
  ACCOUNT_APPS_UNAVAILABLE,
  ACCOUNT_APPS_UNAVAILABLE_MESSAGE,
  APP_ACCESS_ROUTE,
  APP_NOT_ALLOWED,
  appNotAllowedMessage,
  BROWSER_KEYS_ROUTE,
  DATA_GROUP,
  DEPLOYMENT_SETTINGS_ROUTE,
  NO_COMMON_DATA,
  NO_COMMON_DATA_MESSAGE,
  PUSH_TICKET_ROUTE,
  USER_SEGMENT_PATTERN,
  userIdFromObjectKey,
} from "@starkeep/protocol-primitives";
import {
  AccountAppsUnavailable,
  appNameOf,
  mayUseApp,
  type AccountAppCheckOptions,
  type OpenPlatformClient,
} from "./account-apps.js";
import { USER_DATA_OWNER_APP_ID } from "./access-enforcer.js";

declare const libraryBrand: unique symbol;

/** The library whose rows and files a request reaches: the segment of its keys. */
export type LibraryId = string & { readonly [libraryBrand]: true };

/**
 * The answer that opens data. A class in the types alone, because a copy such as
 * `{ ...scope, appId }` loses a private member, so an edited copy is no scope.
 * `Object.assign` keeps the member, so `request-scope.source.test.ts` looks for it.
 */
declare class DecidedScope {
  private readonly decided: true;
  /** The app whose rights count, also on Drive's channel. */
  readonly appId: string;
  readonly personId: string;
  readonly libraryId: LibraryId;
  /**
   * Whether the request may reach common data. False for an account that holds
   * none, and for a door that leaves the question unasked and asks for the app.
   */
  readonly commonData: boolean;
}
export type RequestScope = DecidedScope;

/** Why a door refuses its caller, as the answer of the request. */
export interface CallerRefusal {
  readonly status: number;
  readonly message: string;
  readonly code?: string;
}

/**
 * What a request asks for: something of the app itself, such as its rows, its
 * files, its jobs and its secrets, or common data.
 */
export type Asks = "app" | "common-data";

/** What a door proved about its caller. */
export interface Caller {
  readonly personId: string;
  /**
   * Whether the account holds common data, by {@link holdsCommonData}.
   * `"unchecked"` is for a door whose proof names no groups and which opens no
   * data itself, or opens a public link. A test lists these doors.
   */
  readonly commonData: boolean | "unchecked";
  /**
   * What the request asks for, by {@link asksFor} for a route of an app. A
   * computer always asks for common data. The door only states it, and
   * {@link decide} alone draws the conclusion.
   */
  readonly asks: Asks;
  /**
   * The app, or the rest of the proof when the proof names the app. A request
   * for common data by an account without it gets its answer before the rest of
   * the proof runs. A browser copy depends on this order, because an older
   * admin-web deletes the copy's key when it clears "Common data", and a refused
   * key would read as a sign-out.
   */
  readonly app: string | (() => Promise<string | CallerRefusal>);
}

export type Decision =
  | { readonly ok: true; readonly scope: RequestScope }
  | { readonly ok: false; readonly reason: "no-common-data" | "unavailable" }
  | { readonly ok: false; readonly reason: "app-not-allowed"; readonly appId: string }
  | { readonly ok: false; readonly reason: "caller"; readonly refusal: CallerRefusal };

export type RefusalReason = Exclude<Decision, { ok: true }>["reason"];

export type Admission =
  | { readonly ok: true; readonly scope: RequestScope }
  | ({ readonly ok: false; readonly reason: RefusalReason } & CallerRefusal);

/** {@link decide} and {@link admit} over the database connection of one request. */
export interface Decider {
  decide(caller: Caller, options?: AccountAppCheckOptions): Promise<Decision>;
  admit(caller: Caller, options?: AccountAppCheckOptions): Promise<Admission>;
}

/**
 * Whether an account holds common data: any account in the data group, admin
 * or not. The groups come from a verified token.
 */
export function holdsCommonData(groups: readonly string[]): boolean {
  return groups.includes(DATA_GROUP);
}

/** The routes that ask for the app on the app's channel and on Drive's. */
const APP_ROUTES_ON_ANY_CHANNEL: ReadonlySet<string> = new Set([
  DEPLOYMENT_SETTINGS_ROUTE,
  PUSH_TICKET_ROUTE,
]);
/** The routes that ask for the app on the app's own channel. */
const APP_ROUTES: ReadonlySet<string> = new Set([
  "/sync/exchange",
  APP_ACCESS_ROUTE,
  BROWSER_KEYS_ROUTE,
  "/jobs",
  "/vault",
]);
/**
 * The same, for every route below a prefix. A file route names its key in the
 * path or the body, so `parseObjectKey` of `api-handler.ts` refuses a key of
 * common data.
 */
const APP_ROUTE_PREFIXES = ["/jobs/", "/vault/", "/app-data/", "/files/"] as const;

/**
 * What a request to `/apps/<channel><subPath>` asks for. Everything that these
 * lists do not name asks for common data, so a new route stays shut for an
 * account without common data until somebody adds the route here.
 */
export function asksFor(channel: string, subPath: string): Asks {
  if (APP_ROUTES_ON_ANY_CHANNEL.has(subPath)) return "app";
  if (channel === USER_DATA_OWNER_APP_ID) return "common-data";
  return APP_ROUTES.has(subPath) || APP_ROUTE_PREFIXES.some((prefix) => subPath.startsWith(prefix))
    ? "app"
    : "common-data";
}

/**
 * Whether the path leads to common data by its form alone. This is a wall
 * behind the decision: a wrong entry in the lists above, or a door that states
 * the wrong question, opens nothing under `/data/` and nothing on Drive's
 * channel. A file route names its key, so `parseObjectKey` judges it.
 */
export function leadsToCommonData(channel: string, subPath: string): boolean {
  return (
    channel === USER_DATA_OWNER_APP_ID ||
    (subPath.startsWith("/data/") && subPath !== APP_ACCESS_ROUTE)
  );
}

/**
 * Decide about one request. A refusal carries its reason and no text, so a door
 * that writes its own answer pays for no read of the app's name.
 */
export async function decide(
  caller: Caller,
  openClient: OpenPlatformClient,
  options: AccountAppCheckOptions = {},
): Promise<Decision> {
  // Only the known answers count for the caller, so a missing answer is a no,
  // and a missing question is one for common data.
  const mayHoldCommonData = caller.commonData === true || caller.commonData === "unchecked";
  if (!mayHoldCommonData && caller.asks !== "app") {
    return { ok: false, reason: "no-common-data" };
  }
  // Cognito issues only UUIDs, so a person's ID never fails this. The check
  // keeps an ID that could name another path out of file keys.
  if (!USER_SEGMENT_PATTERN.test(caller.personId)) {
    return {
      ok: false,
      reason: "caller",
      refusal: { status: 401, message: "This request names no user" },
    };
  }
  const app = typeof caller.app === "string" ? caller.app : await caller.app();
  if (typeof app !== "string") return { ok: false, reason: "caller", refusal: app };
  try {
    const access = await mayUseApp(caller.personId, app, mayHoldCommonData, openClient, options);
    if (access === "refused") return { ok: false, reason: "app-not-allowed", appId: app };
  } catch (err) {
    if (!(err instanceof AccountAppsUnavailable)) throw err;
    return { ok: false, reason: "unavailable" };
  }
  return {
    ok: true,
    scope: {
      appId: app,
      personId: caller.personId,
      libraryId: caller.personId as LibraryId,
      commonData:
        caller.commonData === true ||
        (caller.commonData === "unchecked" && caller.asks === "common-data"),
    } as RequestScope,
  };
}

/** {@link decide}, with the refusal as the answer of a request. */
export async function admit(
  caller: Caller,
  openClient: OpenPlatformClient,
  options: AccountAppCheckOptions = {},
): Promise<Admission> {
  const decision = await decide(caller, openClient, options);
  if (decision.ok) return decision;
  const { reason } = decision;
  switch (reason) {
    case "no-common-data":
      return {
        ok: false,
        reason,
        status: 403,
        message: NO_COMMON_DATA_MESSAGE,
        code: NO_COMMON_DATA,
      };
    case "caller":
      return { ok: false, reason, ...decision.refusal };
    case "unavailable":
      return {
        ok: false,
        reason,
        status: 503,
        message: ACCOUNT_APPS_UNAVAILABLE_MESSAGE,
        code: ACCOUNT_APPS_UNAVAILABLE,
      };
    case "app-not-allowed":
      return {
        ok: false,
        reason,
        status: 403,
        message: appNotAllowedMessage(await appNameOf(decision.appId, openClient, options.waitMs)),
        code: APP_NOT_ALLOWED,
      };
  }
}

/**
 * The library that a stored file key names, or null for a key of nobody. An S3
 * event acts for no person: it names a key that the cloud itself stored.
 */
export function libraryOfStoredKey(key: string): LibraryId | null {
  return userIdFromObjectKey(key) as LibraryId | null;
}
