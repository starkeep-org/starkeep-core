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
import type {
  AccountScope,
  Caller,
  LibraryId,
  OwnCaller,
  OwnScope,
  RequestScope,
  SetScope,
  ViewScope,
} from "../src/request-scope.js";
import { registerBrowserKey } from "../src/browser-keys.js";
import { handleJobRoute } from "../src/job-routes.js";
import { loadAccessGrants } from "../src/access-enforcer.js";
import { answerSetRequest, sharedEntries } from "../src/app-shared-data.js";
import { answerFileRequest, sharedFileKey, type SharedFileBytes } from "../src/app-shared-files.js";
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

/** The set of all users of an app opens its shared entries alone (STA-463). Never called. */
function _throughASet(
  set: SetScope,
  own: OwnScope,
  either: RequestScope,
  subject: BrokerSubject,
  job: Parameters<typeof handleJobRoute>,
  vault: Parameters<typeof handleVaultRoute>,
  browser: Parameters<typeof registerBrowserKey>,
  mobile: Parameters<typeof storeMobileKey>,
  ticket: Parameters<typeof issueTicket>,
  managing: Parameters<typeof answerLibraryViewRoute>,
  token: Parameters<typeof signDelegationToken>,
  grants: Parameters<typeof loadAccessGrants>,
  entries: Parameters<typeof sharedEntries>,
  request: Parameters<typeof answerSetRequest>,
  view: ViewScope,
  file: Parameters<typeof answerFileRequest>,
  bytes: SharedFileBytes,
): void {
  // @ts-expect-error Jobs run for one person.
  void handleJobRoute(job[0], set, job[2]);
  // @ts-expect-error A vault belongs to one person.
  void handleVaultRoute(vault[0], vault[1], set, vault[3], vault[4]);
  // @ts-expect-error A browser's key signs one person in.
  void registerBrowserKey(browser[0], set, browser[2]);
  // @ts-expect-error A phone's key signs one person in.
  void storeMobileKey(set, mobile[1], mobile[2]);
  // @ts-expect-error A ticket would open notices for the set.
  void issueTicket(ticket[0], { ...ticket[1], scope: set });
  const { address } = managing[1];
  // @ts-expect-error A set shows nobody's library.
  const inviting: (typeof managing)[1] = { address, scope: set };
  void inviting;
  // @ts-expect-error A program gets no set.
  void signDelegationToken(token[0], set, token[2]);
  // @ts-expect-error A set reaches no common data, so it has no rights to it.
  void loadAccessGrants(grants[0], set);
  // @ts-expect-error A set reaches no file through the routes of files.
  const files: BrokerSubject = { ...subject, reaches: set.reaches };
  void files;
  // @ts-expect-error A person's own scope opens no shared entry.
  void sharedEntries(own, entries[1], entries[2], entries[3]);
  // @ts-expect-error Code has to ask first what a request reaches.
  void sharedEntries(either, entries[1], entries[2], entries[3]);
  // @ts-expect-error The addresses of a set take the scope of a set.
  void answerSetRequest(own, request[1], request[2]);
  // @ts-expect-error A person's own scope opens no shared file.
  void answerFileRequest(own, file[1], file[2], file[3]);
  // @ts-expect-error A view opens no shared file.
  void answerFileRequest(view, file[1], file[2], file[3]);
  // @ts-expect-error A person's own scope names no shared file.
  sharedFileKey(own, "a");
  // @ts-expect-error A view names no shared file.
  sharedFileKey(view, "a");
  // @ts-expect-error A key that no function checked reaches no bytes.
  void bytes.delete("apps/planner/set-everyone/syncable/a");
  // @ts-expect-error Nobody turns a set into the own library.
  const mine: OwnScope = set;
  void mine;
}

/** A scope about the account opens nothing (STA-634). Never called. */
function _aboutTheAccount(
  account: AccountScope,
  subject: BrokerSubject,
  caller: Caller,
  job: Parameters<typeof handleJobRoute>,
  vault: Parameters<typeof handleVaultRoute>,
  browser: Parameters<typeof registerBrowserKey>,
  mobile: Parameters<typeof storeMobileKey>,
  managing: Parameters<typeof answerLibraryViewRoute>,
  token: Parameters<typeof signDelegationToken>,
  grants: Parameters<typeof loadAccessGrants>,
  entries: Parameters<typeof sharedEntries>,
  request: Parameters<typeof answerSetRequest>,
  file: Parameters<typeof answerFileRequest>,
): void {
  // @ts-expect-error A job runs for an app.
  void handleJobRoute(job[0], account, job[2]);
  // @ts-expect-error A vault belongs to an app.
  void handleVaultRoute(vault[0], vault[1], account, vault[3], vault[4]);
  // @ts-expect-error A browser's key opens an app.
  void registerBrowserKey(browser[0], account, browser[2]);
  // @ts-expect-error A phone's key opens an app.
  void storeMobileKey(account, mobile[1], mobile[2]);
  const { address } = managing[1];
  // @ts-expect-error A view opens a library.
  const inviting: (typeof managing)[1] = { address, scope: account };
  void inviting;
  // @ts-expect-error A program acts for an app.
  void signDelegationToken(token[0], account, token[2]);
  // @ts-expect-error No rights to common data come from it.
  void loadAccessGrants(grants[0], account);
  // @ts-expect-error It reaches no file.
  const files: BrokerSubject = { ...subject, reaches: account.reaches };
  void files;
  // @ts-expect-error It names no library.
  void account.libraryId;
  // @ts-expect-error It opens no shared entry.
  void sharedEntries(account, entries[1], entries[2], entries[3]);
  // @ts-expect-error It opens no set.
  void answerSetRequest(account, request[1], request[2]);
  // @ts-expect-error It opens no shared file.
  void answerFileRequest(account, file[1], file[2], file[3]);
  // @ts-expect-error Nobody turns it into the own library.
  const own: OwnScope = account;
  void own;
  // @ts-expect-error A door for data does not ask about the account.
  const asking: OwnCaller = { ...caller, asks: "account", reaches: { kind: "own" } };
  void asking;
}

it("refuses a scope about the account wherever data opens, in the typecheck (ACCESS-1131)", () => {
  expect(_aboutTheAccount).toBeTypeOf("function");
});

it("refuses a set's scope for one person's data, and the reverse, in the typecheck (ACCESS-634)", () => {
  expect(_throughASet).toBeTypeOf("function");
});

it("refuses a view's scope where only the own library may stand, in the typecheck (ACCESS-595)", () => {
  expect(_throughAView).toBeTypeOf("function");
});

it("refuses a plain ID, a scope written by hand and a missing scope, in the typecheck (APP-DEV-515)", () => {
  expect(_unadmitted).toBeTypeOf("function");
});
