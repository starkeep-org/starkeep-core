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
import type { LibraryId, OwnScope, RequestScope, ViewScope } from "../src/request-scope.js";
import { registerBrowserKey } from "../src/browser-keys.js";
import { handleJobRoute } from "../src/job-routes.js";
import { answerLibraryViewRoute } from "../src/library-view-routes.js";
import { storeMobileKey } from "../src/mobile-keys.js";
import { issueTicket } from "../src/push-ticket.js";
import { handleVaultRoute } from "../src/vault-routes.js";

/** Never called. Only the compiler reads these lines. */
function _unadmitted(
  key: DelegationSigningKey,
  token: NewDelegationToken,
  personId: string,
  libraryId: LibraryId,
  notices: NoticeBatch,
  scope: OwnScope,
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

/** What belongs to the own library alone takes no scope of a view (STA-461). Never called. */
function _throughAView(
  view: ViewScope,
  either: RequestScope,
  job: Parameters<typeof handleJobRoute>,
  vault: Parameters<typeof handleVaultRoute>,
  browser: Parameters<typeof registerBrowserKey>,
  mobile: Parameters<typeof storeMobileKey>,
  ticket: Parameters<typeof issueTicket>,
  managing: Parameters<typeof answerLibraryViewRoute>,
  token: Parameters<typeof signDelegationToken>,
): void {
  // @ts-expect-error Jobs run for the person of the own library.
  void handleJobRoute(job[0], view, job[2]);
  // @ts-expect-error A vault belongs to one person.
  void handleVaultRoute(vault[0], vault[1], view, vault[3], vault[4]);
  // @ts-expect-error A browser's key signs its owner in.
  void registerBrowserKey(browser[0], view, browser[2]);
  // @ts-expect-error A phone's key signs its owner in.
  void storeMobileKey(view, mobile[1], mobile[2]);
  // @ts-expect-error A ticket would open the notices of the other library.
  void issueTicket(ticket[0], { ...ticket[1], scope: view });
  const { address } = managing[1];
  // @ts-expect-error A viewer invites nobody into the other library.
  const viewer: (typeof managing)[1] = { address, scope: view };
  void viewer;
  // @ts-expect-error A connected client gets no other library.
  void signDelegationToken(token[0], view, token[2]);
  // @ts-expect-error Code has to ask first whose library a request reaches.
  void handleJobRoute(job[0], either, job[2]);
  // @ts-expect-error Nobody turns a view into the own library.
  const own: OwnScope = view;
  void own;
}

it("refuses a view's scope where only the own library may stand, in the typecheck (ACCESS-595)", () => {
  expect(_throughAView).toBeTypeOf("function");
});

it("refuses a plain ID, a scope written by hand and a missing scope, in the typecheck (APP-DEV-515)", () => {
  expect(_unadmitted).toBeTypeOf("function");
});
