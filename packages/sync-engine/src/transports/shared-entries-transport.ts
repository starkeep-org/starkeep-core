/**
 * Carries the shared entries of an app beside its personal rows (STA-463).
 *
 * The engine knows nothing of them. Each exchange of a sync that pushes no
 * personal row takes the shared part along. An app at rest thus sends no request
 * more, and a long sync of personal rows and files holds no shared entry back.
 * While the last answer leaves some of what waited, further exchanges follow that
 * ask for no personal row. A change made after the last question starts a sync of
 * its own.
 */
import {
  APP_NOT_ALLOWED,
  NO_COMMON_DATA,
  type SharedExchangeAnswer,
  type SharedExchangeRequest,
} from "@starkeep/protocol-primitives";
import { SyncError, SyncRefusedError } from "../errors.js";
import type { SyncExchangeRequest, SyncExchangeResponse, SyncTransport } from "../types.js";

/** The computer's copy, as one app's sync sees it. `Sent` is what an answer needs again. */
export interface SharedEntriesPart<Sent = unknown> {
  /**
   * The part of the next exchange, or null when the app or the person wants none.
   * `first` is true for the first one of a sync.
   */
  request(first: boolean): { readonly request: SharedExchangeRequest; readonly sent: Sent } | null;
  /**
   * Lay an answer over the copy, whole or not at all. `unanswered` stands for an
   * answer that tells the copy nothing. The next sync asks again.
   */
  take(
    sent: Sent,
    answer: SharedExchangeAnswer,
  ): { readonly moved: boolean; readonly more: boolean; readonly unanswered?: true };
  /** The cloud refuses the app, or every sync of a computer, to the signed-in account. */
  refused(code: typeof APP_NOT_ALLOWED | typeof NO_COMMON_DATA): void;
}

export interface SharedEntriesTransport extends SyncTransport {
  /**
   * Run one sync of the engine, and bring the shared entries along. It throws
   * after the personal rows are done when the shared part failed, so the caller
   * tries again.
   */
  sync<T>(personal: () => Promise<T>, signal: { readonly aborted: boolean }): Promise<T>;
  /**
   * Whether the last sync without a fault ended with an answer that leaves
   * nothing. It is false when the cloud puts a change off or says nothing about
   * the entries, and when the sync stopped before the last entry.
   */
  readonly inStep: boolean;
}

type Outcome = ReturnType<SharedEntriesPart["take"]>;

/** What an exchange may hold beside the engine's fields. */
type WithShared<T, Part> = T & { readonly shared?: Part };

export function createSharedEntriesTransport<Sent>(
  inner: SyncTransport,
  part: SharedEntriesPart<Sent>,
): SharedEntriesTransport {
  let syncing = false;
  /** Whether the sync has asked the part for a request. */
  let asked = false;
  /** What the part's last exchange brought, or null when no answer arrived. */
  let outcome: Outcome | null = null;
  let failure: string | null = null;
  let inStep = false;

  /** A fault of the shared part stops no personal row. */
  function guarded<T>(body: () => T): T | null {
    try {
      return body();
    } catch (error) {
      failure = (error as Error).message;
      return null;
    }
  }

  async function exchange(request: SyncExchangeRequest): Promise<SyncExchangeResponse> {
    // A row that the cloud refuses, or that makes the request large, holds no shared entry back.
    const pushes = (request.appSyncableRows?.length ?? 0) > 0;
    const carries = syncing && failure === null && !pushes;
    if (carries) outcome = null;
    const built = carries ? guarded(() => part.request(!asked)) : null;
    asked ||= carries;
    const whole: WithShared<SyncExchangeRequest, SharedExchangeRequest> = built
      ? { ...request, shared: built.request }
      : request;
    let response: WithShared<SyncExchangeResponse, SharedExchangeAnswer>;
    try {
      response = await inner.exchange(whole);
    } catch (error) {
      const code = error instanceof SyncRefusedError ? error.cloudCode : null;
      if (code === APP_NOT_ALLOWED || code === NO_COMMON_DATA) guarded(() => part.refused(code));
      throw error;
    }
    if (!carries) return response;
    outcome = { moved: false, more: false };
    const { shared } = response;
    if (built === null) return response;
    // A cloud from before shared entries on computers answers without the part.
    if (shared === undefined) outcome = { ...outcome, unanswered: true };
    else if ("error" in shared) failure = shared.error;
    else outcome = guarded(() => part.take(built.sent, shared)) ?? outcome;
    return response;
  }

  const arrived = (): Outcome | null => outcome;

  return {
    exchange,
    get inStep() {
      return inStep;
    },
    async sync(personal, signal) {
      syncing = true;
      asked = false;
      outcome = null;
      failure = null;
      try {
        const result = await personal();
        // The last exchange may have failed, or its answer was full of personal rows.
        let last = arrived();
        let again = last === null || last.more;
        while (again && failure === null && !signal.aborted) {
          // With a limit of 0, the cloud reads no personal row, whatever the position says.
          await exchange({ watermarks: {}, limit: 0 });
          last = arrived();
          again = last !== null && last.more && last.moved;
        }
        if (failure !== null)
          throw new SyncError(`The app's shared entries did not sync: ${failure}`);
        inStep = last !== null && !last.more && !last.unanswered;
        return result;
      } finally {
        syncing = false;
      }
    },
  };
}
