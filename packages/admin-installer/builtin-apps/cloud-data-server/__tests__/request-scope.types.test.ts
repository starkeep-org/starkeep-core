/**
 * What the compiler refuses: code that opens a person's data without the
 * admission. `pnpm typecheck` runs this check: each `@ts-expect-error` line
 * fails the build when the line below it starts to compile.
 */
import { expect, it } from "vitest";
import type { BrokerSubject } from "../src/api-handler.js";
import { signDelegationToken, type NewDelegationToken } from "../src/delegation-tokens.js";
import type { DelegationSigningKey } from "../src/delegation-tokens.js";
import type { NoticeBatch } from "../src/notices.js";
import type { LibraryId, RequestScope } from "../src/request-scope.js";

/** Never called. Only the compiler reads these lines. */
function _unadmitted(
  key: DelegationSigningKey,
  token: NewDelegationToken,
  personId: string,
  libraryId: LibraryId,
  notices: NoticeBatch,
  scope: RequestScope,
): void {
  // @ts-expect-error A person's ID is not a library.
  const subject: BrokerSubject = { appId: "photos", libraryId: personId };
  // @ts-expect-error A scope written by hand is not a decision.
  signDelegationToken(key, { appId: "photos", personId, libraryId }, token);
  // @ts-expect-error A decided scope with another app or person is no decision.
  signDelegationToken(key, { ...scope, appId: "drive", personId }, token);
  // @ts-expect-error A token needs a scope.
  signDelegationToken(key, token);
  // @ts-expect-error A notice names a library, too.
  notices.add(personId, "photos", "rows", null, null);
  void subject;
}

it("refuses a plain ID, a scope written by hand and a missing scope, in the typecheck (APP-DEV-515)", () => {
  expect(_unadmitted).toBeTypeOf("function");
});
