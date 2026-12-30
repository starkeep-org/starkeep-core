/**
 * Carries the shared entries of an app beside its personal rows (STA-463).
 *
 * The engine knows nothing of them. The first exchange of a sync takes the
 * shared part along, so an app at rest sends no request more. While changes wait
 * or the cloud has more, further exchanges follow that ask for no personal row.
 */
import {
  APP_NOT_ALLOWED,
  type SharedExchangeAnswer,
  type SharedExchangeRequest,
} from "@starkeep/protocol-primitives";
import { SyncError, SyncRefusedError } from "../errors.js";
import type { SyncExchangeRequest, SyncExchangeResponse, SyncTransport } from "../types.js";

/** The computer's copy, as one app's sync sees it. `Sent` is what an answer needs again. */
export interface SharedEntriesPart<Sent = unknown> {
  /** The part of the next exchange, or null when the app or the person wants none. */
  request(): { readonly request: SharedExchangeRequest; readonly sent: Sent } | null;
  /** Lay an answer over the copy, whole or not at all. */
  take(
    sent: Sent,
    answer: SharedExchangeAnswer,
  ): { readonly moved: boolean; readonly more: boolean };
  /** The cloud refuses the app to the signed-in account. */
  refused(): void;
}

export interface SharedEntriesTransport extends SyncTransport {
  /**
   * Run one sync of the engine, and bring the shared entries along. It throws
   * after the personal rows are done when the shared part failed, so the caller
   * tries again.
   */
  sync<T>(personal: () => Promise<T>, signal: { readonly aborted: boolean }): Promise<T>;
}

type Outcome = ReturnType<SharedEntriesPart["take"]>;

/** What an exchange may hold beside the engine's fields. */
type WithShared<T, Part> = T & { readonly shared?: Part };

export function createSharedEntriesTransport<Sent>(
  inner: SyncTransport,
  part: SharedEntriesPart<Sent>,
): SharedEntriesTransport {
  /** Whether the next exchange takes the part along. */
  let due = false;
  /** What the part's exchange brought, or null while no answer has arrived. */
  let outcome: Outcome | null = null;
  let failure: string | null = null;
  let watermarks: SyncExchangeRequest["watermarks"] = {};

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
    watermarks = request.watermarks;
    const carries = due;
    // Once for each sync: when this exchange fails, the engine's next one goes alone.
    due = false;
    const built = carries ? guarded(() => part.request()) : null;
    const whole: WithShared<SyncExchangeRequest, SharedExchangeRequest> = built
      ? { ...request, shared: built.request }
      : request;
    let response: WithShared<SyncExchangeResponse, SharedExchangeAnswer>;
    try {
      response = await inner.exchange(whole);
    } catch (error) {
      if (error instanceof SyncRefusedError && error.cloudCode === APP_NOT_ALLOWED) {
        guarded(() => part.refused());
      }
      throw error;
    }
    if (!carries) return response;
    outcome = { moved: false, more: false };
    const { shared } = response;
    // A cloud from before shared entries on computers answers without the part.
    if (built === null || shared === undefined) return response;
    if ("error" in shared) failure = shared.error;
    else outcome = guarded(() => part.take(built.sent, shared)) ?? outcome;
    return response;
  }

  const arrived = (): Outcome | null => outcome;

  return {
    exchange,
    async sync(personal, signal) {
      due = true;
      outcome = null;
      failure = null;
      const result = await personal().finally(() => {
        due = false;
      });
      // The first exchange may have failed, or its answer was full of personal rows.
      let last = arrived();
      let again = last === null || last.more;
      while (again && failure === null && !signal.aborted) {
        due = true;
        // The position keeps the cloud's search short, and a limit of 0 asks for no row.
        await exchange({ watermarks, limit: 0 });
        last = arrived();
        again = last !== null && last.more && last.moved;
      }
      if (failure !== null)
        throw new SyncError(`The app's shared entries did not sync: ${failure}`);
      return result;
    },
  };
}
