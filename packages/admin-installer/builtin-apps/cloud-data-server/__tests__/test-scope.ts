/**
 * Scopes for the suites that call a function behind the admission directly.
 * Only `src/request-scope.ts` makes a scope in the product, so this helper
 * casts one, and `request-scope.source.test.ts` names it as the exception.
 */
import {
  signDelegationToken,
  type DelegationSigningKey,
  type NewDelegationToken,
} from "../src/delegation-tokens.js";
import type { ViewOffer } from "../src/library-views.js";
import type { GroupScope, OwnScope, SetScope, ViewScope } from "../src/request-scope.js";

export function testScope(appId: string, personId: string, commonData = true): OwnScope {
  const scope = { appId, personId, libraryId: personId, commonData, reaches: "own" };
  return scope as unknown as OwnScope;
}

/** The scope of a view, for the suites that ask what a wall does without the decision. */
export function testViewScope(
  appId: string,
  viewerId: string,
  ownerId: string,
  opens: Partial<ViewOffer> = {},
): ViewScope {
  return {
    appId,
    personId: viewerId,
    libraryId: ownerId,
    commonData: true,
    reaches: "view",
    opens: { categories: [], labelKeys: [], tables: [], ...opens },
  } as unknown as ViewScope;
}

/** The scope of the set of all users of an app, for a person who uses the app. */
export function testSetScope(appId: string, personId: string, setId = "set-everyone"): SetScope {
  const scope = {
    appId,
    personId,
    libraryId: setId,
    commonData: false,
    reaches: "set",
    mayWrite: true,
  };
  return scope as unknown as SetScope;
}

/** The scope of one group, for a person who may write in it unless `can` says less. */
export function testGroupScope(
  appId: string,
  personId: string,
  groupId: string,
  can: GroupScope["can"] = "write",
): GroupScope {
  return {
    appId,
    personId,
    libraryId: groupId,
    commonData: false,
    reaches: "group",
    can,
    mayWrite: can !== "read",
    mayDeleteAny: can === "owner",
  } as unknown as GroupScope;
}

export interface TestToken extends NewDelegationToken {
  userId: string;
  appId: string;
}

/** A token of any person for any app, also of one that the admission refuses. */
export function signTestToken(key: DelegationSigningKey, token: TestToken): string {
  const { userId, appId, ...rest } = token;
  return signDelegationToken(key, testScope(appId, userId), rest);
}
