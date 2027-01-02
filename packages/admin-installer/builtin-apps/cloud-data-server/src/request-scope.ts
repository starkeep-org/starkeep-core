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
 *    of the app (STA-463), which holds the app's shared entries and no library,
 *    or one group of them (STA-625), whose list of people Starkeep reads for
 *    each request.
 *
 * The answer is a {@link RequestScope}. Every function that opens rows, files,
 * secrets, jobs or notices, or signs an access token, takes a scope or its
 * library, and only this file makes one. Code that skips the decision
 * therefore does not compile. Neither does code that hands the scope of a view,
 * of a set or of a group to a function for the own library, which takes an
 * {@link OwnScope}.
 */
import {
  ACCOUNT_APPS_UNAVAILABLE,
  ACCOUNT_APPS_UNAVAILABLE_MESSAGE,
  ALL_GROUPS_ID,
  APP_ACCESS_ROUTE,
  APP_NOT_ALLOWED,
  appNotAllowedMessage,
  BROWSER_KEYS_ROUTE,
  DATA_GROUP,
  DEPLOYMENT_SETTINGS_ROUTE,
  EVERYONE_SET_ID,
  NO_COMMON_DATA,
  NO_COMMON_DATA_MESSAGE,
  PUSH_TICKET_ROUTE,
  USER_SEGMENT_PATTERN,
  userIdFromObjectKey,
  type AppGroup,
} from "@starkeep/protocol-primitives";
import { writerInGroup } from "@starkeep/storage-adapter";
import {
  AccountAppsUnavailable,
  appNameOf,
  mayUseApp,
  type AccountAppCheckOptions,
  type OpenPlatformClient,
} from "./account-apps.js";
import { USER_DATA_OWNER_APP_ID } from "./access-enforcer.js";
import {
  findPlace,
  GROUPS_UNAVAILABLE_MESSAGE,
  GroupsUnavailable,
  isGroupIdTaken,
} from "./app-groups.js";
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
  /** What {@link libraryId} is: the person's own library, the one of a view, a set or a group. */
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
  readonly mayWrite: true;
  /** An admin may delete an entry of another person, and may change none. */
  readonly mayDeleteAny: boolean;
};

/**
 * The person reads the entries and the files of one group, and changes them with
 * the right to write. The type differs from {@link SetScope}, so code for the
 * addresses of all users refuses a group.
 */
export type GroupScope = DecidedScope & {
  readonly reaches: "group";
  /** What the group's list says about the person. */
  readonly can: AppGroup["can"];
  readonly mayWrite: boolean;
  /** The owner of the group may delete an entry of another person. An admin may not. */
  readonly mayDeleteAny: boolean;
};

/**
 * The person asks for the own groups, or creates one. `libraryId` names nothing,
 * so an entry comes only from the groups that the lists then name.
 */
export type GroupsScope = DecidedScope & { readonly reaches: "groups" };

export type RequestScope = OwnScope | ViewScope | SetScope | GroupScope | GroupsScope;

/**
 * What a session for the rows of shared data reaches. A group uses the session
 * of all users, which opens the database alone. The database does not see whose
 * session it is, so the owner filter keeps groups apart.
 */
export const SHARED_ROWS = {
  libraryId: EVERYONE_SET_ID as string as LibraryId,
  reaches: "set",
} as const;

/** Which library a request asks for. */
export type Reaches =
  | { readonly kind: "own" }
  /** The library behind a view, by the ID of its row. */
  | { readonly kind: "view"; readonly id: string }
  /** The people who share the app's entries, by the ID of their set. */
  | { readonly kind: "set"; readonly id: string }
  /** One group in the app's shared data, by its ID. */
  | { readonly kind: "group"; readonly id: string }
  /** The list of the person's groups, a new group, or a read over all of them. */
  | { readonly kind: "groups" };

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
  /** Missing means the own library. */
  readonly reaches?: Reaches;
  /**
   * Whether the person's ID token names an admin. Only the doors of the app's
   * server and of a browser's copy say so. Missing means no, also for an admin's job or program.
   */
  readonly admin?: boolean;
}

/** A caller that asks for the own library, as every door but the app's server does. */
export type OwnCaller = Caller & { readonly reaches?: { readonly kind: "own" } };

export type Decision<S extends RequestScope = RequestScope> =
  | { readonly ok: true; readonly scope: S }
  | {
      readonly ok: false;
      readonly reason:
        | "no-common-data"
        | "unavailable"
        | "no-view"
        | "views-unavailable"
        | "no-set"
        | "groups-unavailable";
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
  const reaches = caller.reaches?.kind ?? "own";
  if (reaches === "set") return decideSet(caller, app);
  if (reaches === "group") return decideGroup(caller, app, openClient, options);
  if (reaches === "groups") return decideGroups(caller, app);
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
      ...SHARED_ROWS,
      commonData: false,
      mayWrite: true,
      mayDeleteAny: admin === true,
    } as SetScope,
  };
}

/**
 * Step 5 for a caller that asks for one group, after steps 1 to 4 for the
 * caller. Every "no" gives the answer of a group that does not exist. The group's
 * list alone counts, so an admin gets no further right.
 */
async function decideGroup(
  { reaches, personId, asks }: Caller,
  appId: string,
  openClient: OpenPlatformClient,
  options: AccountAppCheckOptions,
): Promise<Decision> {
  const noGroup = { ok: false, reason: "no-set" } as const;
  if (reaches?.kind !== "group" || asks !== "app") return noGroup;
  const { id } = reaches;
  let can: AppGroup["can"] | null;
  try {
    can = await findPlace({ appId, groupId: id, personId }, openClient, options);
  } catch (err) {
    if (err instanceof GroupsUnavailable) return { ok: false, reason: "groups-unavailable" };
    throw err;
  }
  if (can === null) return noGroup;
  return { ok: true, scope: groupScope(appId, id, personId, can) };
}

/**
 * The place of a person in a group that the person is about to create, so that the
 * group's first entries are there before anybody can see the group. Null when a
 * group has the ID or had it, because its entries belong to other people.
 */
export async function decideNewGroup(
  { appId, personId }: GroupsScope,
  groupId: string,
  client: Awaited<ReturnType<OpenPlatformClient>>,
): Promise<GroupScope | null> {
  if (await isGroupIdTaken(client, { appId, groupId })) return null;
  return groupScope(appId, groupId, personId, "owner");
}

/** What the person may do in a group that the person's own list names, for an exchange. */
export const decideListedGroup = ({ appId, personId }: SetScope, group: AppGroup): GroupScope =>
  groupScope(appId, group.id, personId, group.can);

const groupScope = (appId: string, groupId: string, personId: string, can: AppGroup["can"]) =>
  ({
    appId,
    ...writerInGroup(personId, can),
    libraryId: groupId as LibraryId,
    commonData: false,
    reaches: "group",
    can,
  }) as GroupScope;

/** Step 5 for a caller that asks for the own groups, after steps 1 to 4 for the caller. */
function decideGroups({ personId, asks }: Caller, appId: string): Decision {
  if (asks !== "app") return { ok: false, reason: "no-set" };
  return {
    ok: true,
    scope: {
      appId,
      personId,
      libraryId: ALL_GROUPS_ID as string as LibraryId,
      commonData: false,
      reaches: "groups",
    } as GroupsScope,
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
    if ((await mayUseApp(view.ownerId, appId, true, openClient, options)) === "refused") {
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
    case "groups-unavailable":
      return { ok: false, reason, status: 503, message: GROUPS_UNAVAILABLE_MESSAGE };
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
