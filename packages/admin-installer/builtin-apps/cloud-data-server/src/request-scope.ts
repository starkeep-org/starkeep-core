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
 * 5. Which library does the request reach? It is the person's own, or the one
 *    of a view that another person gave (STA-461). A view opens only while its
 *    owner may use the app, too. A request can also reach the set of all users
 *    of the app (STA-463), which holds the app's shared entries and no library.
 *
 * The answer is a {@link RequestScope}. Every function that opens rows, files,
 * secrets, jobs or notices, or signs an access token, takes a scope or its
 * library, and only this file makes one. Three requests of a computer ask about
 * the account and reach no library. They get an {@link AccountScope} after
 * questions 1 to 3, and no such function takes it. Code that skips the decision
 * therefore does not compile. Neither does code that hands the scope of a view
 * or of a set to a function for the own library, which takes an {@link OwnScope}.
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
  DEVICE_ACCOUNT_ROUTE,
  EVERYONE_SET_ID,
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
import {
  findLibraryView,
  LIBRARY_VIEWS_UNAVAILABLE_MESSAGE,
  LibraryViewsUnavailable,
  NO_LIBRARY_VIEW,
  NO_LIBRARY_VIEW_MESSAGE,
  type LibraryView,
  type ViewOffer,
} from "./library-views.js";

declare const libraryBrand: unique symbol;

/**
 * The library whose rows and files a request reaches: the segment of its keys.
 * The ID of a set stands in its place for app shared data.
 */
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
  /** Whether {@link libraryId} is the person's own library, the one of a view, or a set. */
  readonly reaches: Reaches["kind"];
}

/** The person acts in the own library: `libraryId` is `personId`. */
export type OwnScope = DecidedScope & { readonly reaches: "own" };

/** The person looks at the library of another person, and changes nothing there. */
export type ViewScope = DecidedScope & {
  readonly reaches: "view";
  /** What the view opens, beyond which its reads answer nothing. */
  readonly opens: ViewOffer;
};

/** The person reads and changes the entries that all users of the app keep together. */
export type SetScope = DecidedScope & {
  readonly reaches: "set";
  /** An admin may delete an entry of another person, and may change none. */
  readonly mayDeleteAny: boolean;
};

/** A scope that opens nothing, in the types alone, as {@link DecidedScope} is. */
declare class DecidedAccount {
  private readonly decidedAccount: true;
  readonly personId: string;
  /** Whether the account holds common data. The scope itself opens none. */
  readonly commonData: boolean;
  readonly reaches: "account";
}

/**
 * The person asks about the own account, and reaches no app, no library and no
 * set. The type differs from every other scope, so no function that opens data
 * takes it.
 */
export type AccountScope = DecidedAccount;

export type RequestScope = OwnScope | ViewScope | SetScope | AccountScope;

/** Which library a request asks for. */
export type Reaches =
  | { readonly kind: "own" }
  /** The library behind a view, by the ID of its row. */
  | { readonly kind: "view"; readonly id: string }
  /** The people who share the app's entries, by the ID of their set. */
  | { readonly kind: "set"; readonly id: string };

/** Why a door refuses its caller, as the answer of the request. */
export interface CallerRefusal {
  readonly status: number;
  readonly message: string;
  readonly code?: string;
}

/**
 * What a request asks for: something of the app itself, such as its rows, its
 * files, its jobs and its secrets, or common data. A computer's sign-in names no
 * app, so three of its requests ask about the account ({@link computerAsksFor}).
 */
export type Asks = "app" | "common-data" | "account";
/** What opens data. Every door but the computer's asks for one of the two. */
type AsksForData = Exclude<Asks, "account">;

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
   * What the request asks for, by {@link asksFor} for a route of an app, and by
   * {@link computerAsksFor} for a computer. The door only states it, and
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
  /** Missing means the own library. */
  readonly reaches?: Reaches;
  /**
   * Whether the person's ID token names an admin. Only the doors of the app's
   * server and of a signed-in computer say so. Missing means no, also for an
   * admin's job or program.
   */
  readonly admin?: boolean;
  /**
   * Whether the caller deletes its copy of an app's shared entries, with the
   * changes that wait, on the answer {@link APP_NOT_ALLOWED}. A computer does.
   * The answer then has to mean that an admin's list lacks the app now. While
   * common data alone is missing, the caller hears that and keeps the copy
   * (ACCESS-1149).
   */
  readonly endsCopyWithoutApp?: boolean;
}

/** A caller that asks for the own library, as every door but the app's server does. */
export type OwnCaller = Caller & {
  readonly asks: AsksForData;
  readonly reaches?: { readonly kind: "own" };
};

export type Decision<S extends RequestScope = RequestScope> =
  | { readonly ok: true; readonly scope: S }
  | {
      readonly ok: false;
      readonly reason:
        | "no-common-data"
        | "unavailable"
        | "no-view"
        | "views-unavailable"
        | "no-set";
    }
  | { readonly ok: false; readonly reason: "app-not-allowed"; readonly appId: string }
  | { readonly ok: false; readonly reason: "caller"; readonly refusal: CallerRefusal };

export type RefusalReason = Exclude<Decision, { ok: true }>["reason"];

export type Admission<S extends RequestScope = RequestScope> =
  | { readonly ok: true; readonly scope: S }
  | ({ readonly ok: false; readonly reason: RefusalReason } & CallerRefusal);

/** {@link decide} and {@link admit} over the database connection of one request. */
export interface Decider {
  decide(caller: OwnCaller, options?: AccountAppCheckOptions): Promise<Decision<OwnScope>>;
  admit(caller: OwnCaller, options?: AccountAppCheckOptions): Promise<Admission<OwnScope>>;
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
export function asksFor(channel: string, subPath: string): AsksForData {
  if (APP_ROUTES_ON_ANY_CHANNEL.has(subPath)) return "app";
  if (channel === USER_DATA_OWNER_APP_ID) return "common-data";
  return APP_ROUTES.has(subPath) || APP_ROUTE_PREFIXES.some((prefix) => subPath.startsWith(prefix))
    ? "app"
    : "common-data";
}

/** The routes on Drive's channel that ask about the account when a computer calls. */
const ACCOUNT_ROUTES: ReadonlySet<string> = new Set([
  DEPLOYMENT_SETTINGS_ROUTE,
  PUSH_TICKET_ROUTE,
  DEVICE_ACCOUNT_ROUTE,
]);

/**
 * What a computer's request asks for. The key of a phone or of a browser copy
 * names an app, whose right counts on Drive's channel, too. A computer's sign-in
 * names none, so the settings, the notice ticket and the account's rights belong
 * to the account alone. Everything else follows {@link asksFor}.
 */
export function computerAsksFor(channel: string, subPath: string): Asks {
  return channel === USER_DATA_OWNER_APP_ID && ACCOUNT_ROUTES.has(subPath)
    ? "account"
    : asksFor(channel, subPath);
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
export function decide(
  caller: OwnCaller,
  openClient: OpenPlatformClient,
  options?: AccountAppCheckOptions,
): Promise<Decision<OwnScope>>;
export function decide(
  caller: Caller,
  openClient: OpenPlatformClient,
  options?: AccountAppCheckOptions,
): Promise<Decision>;
export async function decide(
  caller: Caller,
  openClient: OpenPlatformClient,
  options: AccountAppCheckOptions = {},
): Promise<Decision> {
  // Only the known answers count for the caller, so a missing answer is a no,
  // and a missing question is one for common data.
  const mayHoldCommonData = caller.commonData === true || caller.commonData === "unchecked";
  if (!mayHoldCommonData && caller.asks !== "app" && caller.asks !== "account") {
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
  if (caller.asks === "account") return decideAccount(caller, app);
  try {
    const access = await mayUseApp(caller.personId, app, mayHoldCommonData, openClient, options);
    if (access === "needs-common-data" && caller.endsCopyWithoutApp) {
      return { ok: false, reason: "no-common-data" };
    }
    if (access !== "allowed") return { ok: false, reason: "app-not-allowed", appId: app };
  } catch (err) {
    if (!(err instanceof AccountAppsUnavailable)) throw err;
    return { ok: false, reason: "unavailable" };
  }
  const reaches = caller.reaches?.kind ?? "own";
  if (reaches === "set") return decideSet(caller, app);
  if (reaches !== "own") return decideView(caller, app, openClient, options);
  return {
    ok: true,
    scope: {
      appId: app,
      personId: caller.personId,
      libraryId: caller.personId as LibraryId,
      commonData:
        caller.commonData === true ||
        (caller.commonData === "unchecked" && caller.asks === "common-data"),
      reaches,
    } as OwnScope,
  };
}

/**
 * The answer for a caller that asks about the account. Drive's channel alone
 * carries this question, and no view or set does.
 */
function decideAccount({ reaches, personId, commonData }: Caller, channel: string): Decision {
  if (channel !== USER_DATA_OWNER_APP_ID || (reaches && reaches.kind !== "own")) {
    return { ok: false, reason: "no-set" };
  }
  return {
    ok: true,
    scope: { personId, commonData: commonData === true, reaches: "account" } as AccountScope,
  };
}

/**
 * Step 5 for a caller that asks for app shared data, after steps 1 to 4 for the
 * caller. Every user of the app belongs to the one set, so nothing is read. The
 * scope opens no common data, whatever the account holds.
 */
function decideSet({ reaches, personId, asks, admin }: Caller, appId: string): Decision {
  if (reaches?.kind !== "set" || reaches.id !== EVERYONE_SET_ID || asks !== "app") {
    return { ok: false, reason: "no-set" };
  }
  return {
    ok: true,
    scope: {
      appId,
      personId,
      libraryId: EVERYONE_SET_ID as string as LibraryId,
      commonData: false,
      reaches: "set",
      mayDeleteAny: admin === true,
    } as SetScope,
  };
}

/**
 * Step 5 for a caller that asks for another library, after steps 1 to 4 for the
 * caller. Every "no" gives the same answer, so nobody learns from it whether a
 * view exists.
 */
async function decideView(
  { reaches, personId, commonData, asks }: Caller,
  appId: string,
  openClient: OpenPlatformClient,
  options: AccountAppCheckOptions,
): Promise<Decision> {
  const noView = { ok: false, reason: "no-view" } as const;
  // A view shows common data, so its viewer must hold common data by the token.
  if (reaches?.kind !== "view" || commonData !== true || asks !== "common-data") return noView;
  let view: LibraryView | null;
  try {
    view = await findLibraryView(
      { viewId: reaches.id, viewerId: personId, appId },
      openClient,
      options,
    );
    if (!view || !USER_SEGMENT_PATTERN.test(view.ownerId)) return noView;
    // The owner's groups stand in no token here, so a view outlives the owner's
    // common data, as a public link does.
    if ((await mayUseApp(view.ownerId, appId, true, openClient, options)) !== "allowed") {
      return noView;
    }
  } catch (err) {
    if (err instanceof LibraryViewsUnavailable || err instanceof AccountAppsUnavailable) {
      return { ok: false, reason: "views-unavailable" };
    }
    throw err;
  }
  return {
    ok: true,
    scope: {
      appId,
      personId,
      libraryId: view.ownerId as LibraryId,
      commonData: true,
      reaches: "view",
      opens: view.opens,
    } as ViewScope,
  };
}

/** {@link decide}, with the refusal as the answer of a request. */
export function admit(
  caller: OwnCaller,
  openClient: OpenPlatformClient,
  options?: AccountAppCheckOptions,
): Promise<Admission<OwnScope>>;
export function admit(
  caller: Caller,
  openClient: OpenPlatformClient,
  options?: AccountAppCheckOptions,
): Promise<Admission>;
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
    case "no-view":
      return {
        ok: false,
        reason,
        status: 404,
        message: NO_LIBRARY_VIEW_MESSAGE,
        code: NO_LIBRARY_VIEW,
      };
    case "no-set":
      return { ok: false, reason, status: 404, message: "Not found" };
    case "views-unavailable":
      return {
        ok: false,
        reason,
        status: 503,
        message: LIBRARY_VIEWS_UNAVAILABLE_MESSAGE,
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
