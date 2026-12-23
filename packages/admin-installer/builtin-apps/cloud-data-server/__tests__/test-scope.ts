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
import type { RequestScope } from "../src/request-scope.js";

export function testScope(appId: string, personId: string, commonData = true): RequestScope {
  return { appId, personId, libraryId: personId, commonData } as unknown as RequestScope;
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
