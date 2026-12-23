/**
 * The one place that decides whether a request may reach a person's data
 * (STA-460). Each door proves who calls and for which app, and describes the
 * caller as a {@link Caller}. {@link decide} then asks, in this order:
 *
 * 1. Does the account hold common data?
 * 2. Does the person's ID have the form that a file key and a session tag need?
 * 3. Which app does the caller act as?
 * 4. May the account use the app? See `account-apps.ts`.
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
  APP_NOT_ALLOWED,
  appNotAllowedMessage,
  DATA_GROUP,
  NO_COMMON_DATA_MESSAGE,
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
}
export type RequestScope = DecidedScope;

/** Why a door refuses its caller, as the answer of the request. */
export interface CallerRefusal {
  readonly status: number;
  readonly message: string;
  readonly code?: string;
}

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
   * The app, or the rest of the proof when the proof names the app. An account
   * without common data gets its answer before the rest of the proof runs. A
   * browser copy depends on this order, because clearing "Common data" also
   * deletes the copy's key, and a refused key would read as a sign-out.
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

/**
 * The first question of {@link decide} alone, for a page that names no app.
 * Null for an account that holds common data.
 */
export function refuseWithoutCommonData(commonData: boolean): CallerRefusal | null {
  return commonData ? null : { status: 403, message: NO_COMMON_DATA_MESSAGE };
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
  // Only the two known answers pass, so a missing answer is a refusal.
  if (caller.commonData !== true && caller.commonData !== "unchecked") {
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
    const access = await mayUseApp(caller.personId, app, openClient, options);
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
      return { ok: false, reason, ...refuseWithoutCommonData(false)! };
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
